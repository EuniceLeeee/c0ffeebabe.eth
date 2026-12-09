import assert from "node:assert/strict";
import test from "node:test";
import { collectStartupActivity, collectIndexedStartupActivity, startupCatchupSource, StartupActivityCollector } from "../blockscan-startup-catchup.js";
import { BlockActivityRangeInvalidatedError, MAX_ACTIVITY_TRANSITIONS, readBlockTouchedStateKeys } from "../blockscan-touched-state.js";

const hash = (number: number) => `0x${number.toString(16).padStart(64, "0")}`;
const header = (number: number) => ({ number, hash: hash(number) });
const base = { number: 100, hash: hash(100) };
const C1 = 100 + MAX_ACTIVITY_TRANSITIONS;
const C2 = 100 + MAX_ACTIVITY_TRANSITIONS * 2;
const C3 = 100 + MAX_ACTIVITY_TRANSITIONS * 3;
const T2 = C2 + 1;
const T3 = C3 + 1;
const T1MID = C1 + 44;

test("RPC is the sole startup catchup source and BigQuery is prohibited project-wide", () => {
  assert.equal(startupCatchupSource(undefined), "rpc");
  assert.equal(startupCatchupSource("rpc"), "rpc");
  assert.throws(() => startupCatchupSource("bigquery"), /BIGQUERY_PROHIBITED/);
  assert.throws(() => startupCatchupSource("bogus"));
});

test("RPC startup collects all chunks, deduplicates, and stays at its fixed target", async () => {
  const ranges: unknown[] = [];
  const result = await collectStartupActivity({ target: header(T2), range: { previousSource: base },
    readHeader: async number => header(number),
    readRange: async (number, anchor, range) => {
      ranges.push([range.previousSource.number, number]);
      assert.equal(range.previousSource.hash, hash(range.previousSource.number));
      assert.equal(anchor.hash, hash(number));
      return new Set(["SAME", `key-${number}`]);
    },
  });
  assert.deepEqual(ranges, [[100, C1], [C1, C2], [C2, T2]]);
  assert.deepEqual([...result], ["same", `key-${C1}`, `key-${C2}`, `key-${T2}`]);
});

test("partial range failure or cancellation cannot return the already collected union", async () => {
  for (const failure of ["missing", "abort", "deadline"] as const) {
    const controller = new AbortController();
    let count = 0;
    const range = { previousSource: base, signal: controller.signal, deadlineAtMs: Date.now() + 60_000 };
    await assert.rejects(collectStartupActivity({ target: header(T2), range,
      readHeader: async number => header(number),
      readRange: async () => {
        count++;
        if (count === 2) {
          if (failure === "missing") throw new Error("missing activity chunk");
          if (failure === "abort") controller.abort(new Error("abort activity"));
          if (failure === "deadline") range.deadlineAtMs = 0;
        }
        return new Set(["first-chunk"]);
      },
    }));
    assert.equal(count, 2);
  }
});

test("same-height identity and malformed chunk anchors fail closed", async () => {
  let calls = 0;
  const readRange = async () => { calls++; return new Set<string>(); };
  assert.equal((await collectStartupActivity({ target: header(100), range: { previousSource: base },
    readHeader: async number => header(number), readRange })).size, 0);
  await assert.rejects(collectStartupActivity({ target: { number: 100, hash: hash(101) },
    range: { previousSource: base }, readHeader: async number => header(number), readRange }), /mismatch/);
  await assert.rejects(collectStartupActivity({ target: header(T2), range: { previousSource: base },
    readHeader: async number => header(number + 1), readRange }), /height mismatch/);
  assert.equal(calls, 0);
});

for (const cutoff of [null, C1, T2]) test(`indexed prefix ${cutoff} plus RPC suffix forms one complete fixed union`, async () => {
  const ranges: number[][] = [];
  let sqlReads = 0;
  const result = await collectIndexedStartupActivity({ target: header(T2), range: { previousSource: base },
    readHeader: async number => header(number), readCutoff: async (first, last) => {
      assert.equal(first.number, 101); assert.equal(last.number, T2); return cutoff;
    }, readIndexed: async (first, last) => {
      sqlReads++; assert.equal(first.number, 101); assert.equal(last.number, cutoff); return new Set(["shared", "sql"]);
    }, readRange: async (n, _header, range) => {
      ranges.push([range.previousSource.number, n]); return new Set(["shared", "rpc"]);
    },
  });
  assert.equal(sqlReads, cutoff === null ? 0 : 1);
  assert.deepEqual(ranges, cutoff === null ? [[100, C1], [C1, C2], [C2, T2]] : cutoff === C1 ? [[C1, C2], [C2, T2]] : []);
  assert.deepEqual([...result].sort(), cutoff === null ? ["rpc", "shared"] : cutoff === T2 ? ["shared", "sql"] : ["rpc", "shared", "sql"]);
});

test("indexed read errors never silently fall back to RPC or publish a partial union", async () => {
  for (const cutoff of [99, T2 + 1, C1]) {
    let rpcReads = 0;
    await assert.rejects(collectIndexedStartupActivity({ target: header(T2), range: { previousSource: base },
      readHeader: async number => header(number), readCutoff: async () => cutoff,
      readIndexed: async () => { throw new Error("missing indexed block"); },
      readRange: async () => { rpcReads++; return new Set<string>(); },
    }));
    assert.equal(rpcReads, 0);
  }
});

test("retained chunks survive an RPC failure without exposing a partial union", async () => {
  const ranges: number[][] = [], headers: number[] = [];
  let fail = true, delivered = false;
  const collector = new StartupActivityCollector({ readHeader: async number => { headers.push(number); return header(number); },
    readRange: async (number, _header, range) => {
      ranges.push([range.previousSource.number, number]);
      if (number === C3 && fail) { fail = false; throw new Error("RPC Internal error"); }
      return new Set(["SHARED", `chunk-${number}`]);
    } });
  await assert.rejects(collector.collect({ target: header(T3), range: { previousSource: base } })
    .then(value => { delivered = true; return value; }), /Internal error/);
  assert.equal(delivered, false);
  headers.length = 0;
  const result = await collector.collect({ target: header(T3), range: { previousSource: base } });
  assert.deepEqual(ranges, [[100, C1], [C1, C2], [C2, C3], [C2, C3], [C3, T3]]);
  assert.deepEqual(headers.slice(0, 2), [100, C2]);
  assert.deepEqual([...result], ["shared", `chunk-${C1}`, `chunk-${C2}`, `chunk-${C3}`, `chunk-${T3}`]);
  (result as Set<string>).clear();
  const next = await collector.collect({ target: header(T3 + 1), range: { previousSource: base } });
  assert.deepEqual(ranges.at(-1), [T3, T3 + 1]);
  assert.equal(next.size, 6, "caller mutation cannot erase the retained prefix");
});

test("same injected failure repeats prefixes before the change, skips them after, and preserves the complete union", async () => {
  const compare = async (resumable: boolean) => {
    const calls: number[][] = [];
    let fail = true;
    const readHeader = async (number: number) => header(number);
    const readRange = async (number: number, _header: ReturnType<typeof header>, range: { previousSource: typeof base }) => {
      calls.push([range.previousSource.number, number]);
      if (number === C3 && fail) { fail = false; throw new Error("same RPC Internal error"); }
      return new Set(["same", `chunk-${number}`]);
    };
    const collector = new StartupActivityCollector({ readHeader, readRange });
    const input = { target: header(T3), range: { previousSource: base } };
    const collect = () => resumable ? collector.collect(input) : collectStartupActivity({ ...input, readHeader, readRange });
    await assert.rejects(collect(), /same RPC Internal error/);
    const result = await collect();
    return { calls, result: [...result] };
  };
  const before = await compare(false), after = await compare(true);
  assert.deepEqual(before.calls, [[100, C1], [C1, C2], [C2, C3], [100, C1], [C1, C2], [C2, C3], [C3, T3]]);
  assert.deepEqual(after.calls, [[100, C1], [C1, C2], [C2, C3], [C2, C3], [C3, T3]]);
  assert.deepEqual(after.result, before.result);
  assert.equal(before.calls.filter(([from]) => from === 100 || from === C1).length, 4);
  assert.equal(after.calls.filter(([from]) => from === 100 || from === C1).length, 2);
});

test("real touched reader retries a failed block without repeating completed chunks", async () => {
  const traces = new Map<number, number>(), ranges: number[][] = [];
  const fullHeader = (number: number) => ({ ...header(number), parentHash: hash(number - 1), transactionHashes: [] as string[] });
  const failBlock = C1 + 144;
  let fail = true;
  const provider = {
    getLogs: async (filter: any) => [{ address: "0x" + BigInt(filter.blockHash).toString(16).padStart(40, "0"),
      blockHash: filter.blockHash, topics: [], data: "0x" }],
    send: async (_method: string, params: unknown[]) => {
      const number = Number(BigInt(params[0] as string));
      traces.set(number, (traces.get(number) ?? 0) + 1);
      if (number === failBlock && fail) { fail = false; throw new Error("RPC Internal error"); }
      return [];
    },
  };
  const collector = new StartupActivityCollector({ readHeader: async number => fullHeader(number),
    readRange: async (number, anchor, range) => {
      ranges.push([range.previousSource.number, number]);
      return readBlockTouchedStateKeys(provider, number, `0x${"ff".repeat(20)}`, anchor,
        { ...range, readHeader: async number => fullHeader(number) });
    } });
  await assert.rejects(collector.collect({ target: fullHeader(T2), range: { previousSource: base } }), /Internal error/);
  const result = await collector.collect({ target: fullHeader(T2), range: { previousSource: base } });
  assert.deepEqual(ranges, [[100, C1], [C1, C2], [C1, C2], [C2, T2]]);
  assert.equal(result.size, T2 - 100);
  for (let number = 101; number <= T2; number++) assert.equal(traces.get(number), number === failBlock ? 2 : 1);
});

for (const changed of [100, C1]) test(`canonical mismatch at ${changed} invalidates a retained prefix`, async () => {
  const ranges: number[][] = [];
  let fail = true, reorg = false;
  const collector = new StartupActivityCollector({ readHeader: async number => ({ number,
    hash: reorg && number === changed ? hash(number + 10_000) : hash(number) }),
    readRange: async (number, _header, range) => {
      ranges.push([range.previousSource.number, number]);
      if (number === C2 && fail) { fail = false; throw new Error("RPC failure"); }
      return new Set([`chunk-${number}`]);
    } });
  const input = { target: header(T2), range: { previousSource: base } };
  await assert.rejects(collector.collect(input), /RPC failure/);
  reorg = true;
  await assert.rejects(collector.collect(input), BlockActivityRangeInvalidatedError);
  reorg = false;
  await collector.collect(input);
  assert.deepEqual(ranges, [[100, C1], [C1, C2], [100, C1], [C1, C2], [C2, T2]]);
});

test("target shrink and a changed price base discard the old union", async () => {
  const ranges: number[][] = [];
  const collector = new StartupActivityCollector({ readHeader: async number => header(number),
    readRange: async (number, _header, range) => { ranges.push([range.previousSource.number, number]); return new Set([`chunk-${number}`]); } });
  await collector.collect({ target: header(T2), range: { previousSource: base } });
  assert.deepEqual([...await collector.collect({ target: header(T1MID), range: { previousSource: base } })], [`chunk-${C1}`, `chunk-${T1MID}`]);
  assert.deepEqual([...await collector.collect({ target: header(C2 + 38), range: { previousSource: header(C2 - 12) } })], [`chunk-${C2 + 38}`]);
  assert.deepEqual(ranges, [[100, C1], [C1, C2], [C2, T2], [100, C1], [C1, T1MID], [C2 - 12, C2 + 38]]);
});

for (const failure of ["abort", "deadline"] as const) test(`${failure} cannot commit a late chunk or race a successor`, async () => {
  let release!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const controller = new AbortController(), ranges: number[][] = [];
  const range = { previousSource: base, signal: controller.signal, deadlineAtMs: Date.now() + 60_000 };
  let block = true;
  const collector = new StartupActivityCollector({ readHeader: async number => header(number),
    readRange: async (number, _header, chunk) => {
      ranges.push([chunk.previousSource.number, number]);
      if (number === C2 && block) { block = false; entered(); await blocked; }
      return new Set([`chunk-${number}`]);
    } });
  const pending = collector.collect({ target: header(T2), range });
  await started;
  if (failure === "abort") controller.abort(new Error("cancelled owner"));
  else range.deadlineAtMs = 0;
  await assert.rejects(collector.collect({ target: header(T2 + 87), range: { previousSource: base } }), /already active/);
  const rejected = assert.rejects(pending, failure === "abort" ? /cancelled owner/ : /deadline/);
  release(); await rejected;
  const result = await collector.collect({ target: header(T2), range: { previousSource: base } });
  assert.deepEqual(ranges, [[100, C1], [C1, C2], [C1, C2], [C2, T2]]);
  assert.deepEqual([...result], [`chunk-${C1}`, `chunk-${C2}`, `chunk-${T2}`]);
});

test("a final target recheck failure retains data but cannot publish until rechecked", async () => {
  const ranges: number[][] = [];
  let failure: "rpc" | "reorg" | null = "rpc";
  const collector = new StartupActivityCollector({ readHeader: async number => {
    if (number === T1MID && failure === "rpc") throw new Error("header unavailable");
    return number === T1MID && failure === "reorg" ? { number, hash: hash(T1MID + 1) } : header(number);
  }, readRange: async (number, _header, range) => { ranges.push([range.previousSource.number, number]); return new Set([`chunk-${number}`]); } });
  const input = { target: header(T1MID), range: { previousSource: base } };
  await assert.rejects(collector.collect(input), /unavailable/);
  failure = null;
  assert.equal((await collector.collect(input)).size, 2);
  assert.deepEqual(ranges, [[100, C1], [C1, T1MID]], "canonical recheck does not reread completed activity");
  failure = "reorg";
  await assert.rejects(collector.collect(input), BlockActivityRangeInvalidatedError);
  failure = null;
  await collector.collect(input);
  assert.deepEqual(ranges.slice(2), [[100, C1], [C1, T1MID]]);
});

test("typed chain invalidation clears all retained prefix; malformed chunk keys cannot be partially committed", async () => {
  for (const failure of ["chain", "keys"] as const) {
    let fail = true;
    const ranges: number[][] = [];
    const collector = new StartupActivityCollector({ readHeader: async number => header(number),
      readRange: async (number, _header, range) => {
        ranges.push([range.previousSource.number, number]);
        if (number === C2 && fail) {
          fail = false;
          if (failure === "chain") throw new BlockActivityRangeInvalidatedError("chain changed");
          return new Set(["must-not-leak", ""]);
        }
        return new Set([`chunk-${number}`]);
      } });
    const input = { target: header(T2), range: { previousSource: base } };
    await assert.rejects(collector.collect(input), failure === "chain" ? /chain changed/ : /invalid.*state key/);
    const result = await collector.collect(input);
    assert.equal(result.has("must-not-leak"), false);
    assert.deepEqual(ranges.slice(2), failure === "chain" ? [[100, C1], [C1, C2], [C2, T2]] : [[C1, C2], [C2, T2]]);
  }
});
