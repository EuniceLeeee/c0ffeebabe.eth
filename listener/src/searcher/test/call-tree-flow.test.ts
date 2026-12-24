import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  filterSubsumedNestedConversionEdges,
  classifyBlockTopStrategyForTx,
  scanBlockWindowTransactions,
  classifyWinnerPools,
  foldCallTreeWrappersAndSubcalls,
} from "../competitor-triage.js";
import {
  PIPELINE_STAGE_VERDICTS,
  buildLiveRunGapReport,
  formatLiveRunGapReport,
} from "../live-run-gap-report.js";
import { EMPTY_FAMILY_CALL_FOLDING_POLICY } from "../venues/selector-family-call-folding.js";

const addr = (n: number) => "0x" + (100000 + n).toString(16).padStart(40, "0");
const [A, B, R, V, D, X, H, Y, I, U, J, P, Q, M] = Array.from({ length: 14 }, (_, i) => addr(i + 1));
const W = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const C = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const T = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
const SEL = "0x9908fc8b",
  SUB = "0x7c6c84af",
  SW = "0x128acb08";
const PAY = 5000000000000000n,
  ONE = 10n ** 18n;
const id = "0x" + "cd".repeat(32);
const miner = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";
const word = (n: bigint | string) =>
  typeof n === "bigint" ? n.toString(16).padStart(64, "0") : n.slice(2).padStart(64, "0");
const transfer = (token: string, from: string, to: string, n = 1000000n) => ({
  address: token,
  topics: [
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
    "0x" + word(from),
    "0x" + word(to),
  ],
  data: "0x" + word(n),
});
const call = (from: string, to: string, input: string, calls: any[] = [], type = "CALL") => ({
  type,
  from,
  to,
  input,
  calls,
});
const pay = { from: B, to: miner, input: "0x", type: "CALL", value: "0x" + PAY.toString(16) };
const trace = (...children: any[]) => call(A, B, "0x01020304", [...children, pay]);
const pull = (src: string, dst: string, n = 1000000n) => "0x23b872dd" + word(src) + word(dst) + word(n);
const flow = (a: string, b: string, v: string) => [transfer(a, B, v), transfer(b, v, B)];
const actors = new Set([A, B]);
const policy = {
  ...EMPTY_FAMILY_CALL_FOLDING_POLICY,
  wrapperTargets: new Set([X, Y]),
  statelessRouters: new Set([J]),
  wrapperTargetsByAddress: new Map([
    [X, new Set([SEL])],
    [Y, new Set([SEL])],
  ]),
  internalSubSelectorsByFamily: new Map([[SEL, new Set([SUB])]]),
  allInternalSubSelectors: new Set([SUB]),
};
const known = new Set([R, P, U]);
type Fixture = { trace: any; logs: any[]; tx?: string };
const leg = (pool: string, tin: string, tout: string) => [pool, tin, tout].join("/");
const directions = (legs: readonly any[]) => legs.map((x) => leg(x.poolAddress, x.tokenIn, x.tokenOut)).sort();
function assertLegs(legs: readonly any[], expected: string[], folded: string[] = []) {
  assert.ok(Array.isArray(legs), "directionalLegs missing");
  for (const l of legs)
    assert.ok(!folded.includes(l.poolAddress), "folded child leaked into directionalLegs " + l.poolAddress);
  assert.deepEqual(directions(legs), [...expected].sort(), "missing, duplicated, crossed or reversed direction");
}
function rpc(f: Fixture) {
  const hash = f.tx ?? id,
    from = f.trace?.from ?? A,
    to = f.trace?.to ?? B;
  const blockMiner = f.trace?.calls?.at(-1)?.to ?? miner;
  return async (method: string, params: unknown[]) => {
    if (method === "eth_getBlockByNumber")
      return {
        number: params[0],
        timestamp: "0x69400000",
        miner: blockMiner,
        extraData: "0x",
        baseFeePerGas: "0x3b9aca00",
        transactions: [{ hash, from, to }],
      };
    if (method === "eth_getBlockReceipts")
      return [
        {
          transactionHash: hash,
          transactionIndex: "0x0",
          from,
          to,
          status: "0x1",
          gasUsed: "0x30d40",
          effectiveGasPrice: "0x3b9aca00",
          logs: f.logs,
        },
      ];
    if (method === "debug_traceBlockByNumber") return [{ txHash: hash, result: f.trace }];
    if (method === "eth_simulateV1") return [{ calls: [{ status: "0x0", gasUsed: "0x5208", logs: [] }] }];
    throw Error("Unexpected RPC: " + method);
  };
}
async function scan(f: Fixture, catalog = known) {
  const r = await scanBlockWindowTransactions({
    blockNumbers: [201],
    rpcUrl: "",
    rpcCall: rpc(f),
    blockCache: new Map(),
    knownCatalogAddresses: catalog,
    foldingPolicy: policy,
  });
  const tx = r.txByHash.get(f.tx ?? id);
  assert.ok(tx, "scanner dropped the transaction");
  const poolRows = classifyWinnerPools({
    poolAddresses: tx.nonTokenPools,
    callTrace: tx.callTrace,
    callSelectorsByAddr: tx.callSelectorsByAddr,
    knownCatalogAddresses: catalog,
    foldingPolicy: policy,
    actors: new Set([tx.from, tx.to!]),
  });
  return { tx, poolRows };
}
function fold(root: any, fallback: string[] = [], catalog = known) {
  return foldCallTreeWrappersAndSubcalls({
    callTrace: root,
    actors,
    isKnownPool: (a) => catalog.has(a),
    fallbackPoolAddresses: fallback,
    foldingPolicy: policy,
  });
}
function canonicalInvariant(rows: readonly any[], legs: readonly any[]) {
  const children = new Set(rows.flatMap((r) => [...(r.foldedChildren ?? []), ...(r.foldedWrappers ?? [])]));
  const canonical = new Set(rows.map((r) => r.address));
  for (const r of rows) assert.ok(!children.has(r.address), "folded child classified independently");
  for (const l of legs) {
    assert.ok(canonical.has(l.poolAddress), "leg without canonical pool " + l.poolAddress);
    assert.ok(!children.has(l.poolAddress), "child used as swap pool");
  }
}
const real: Fixture = JSON.parse(readFileSync(new URL("./ct-26697525-52.json", import.meta.url), "utf8"));
const G = "0x4367985a63063fc970b009c6e599e9225181f551";
const GV = "0x93bf01ce743579f928d30d05695824886bd5f37a";
const UNI = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
test("S07a | real 26697525 #52 callback, Goliath zero net, exact 2 legs", async () => {
  const { tx, poolRows } = await scan(real, new Set([G, UNI]));
  assert.deepEqual(poolRows.map((x) => x.address).sort(), [G, UNI].sort());
  assertLegs(tx.directionalLegs!, [leg(G, C, W), leg(UNI, W, C)], [GV]);
  canonicalInvariant(poolRows, tx.directionalLegs!);
});
test("S07b | retain raw evidence separately from folded addresses (real #52)", async () => {
  const { tx } = await scan(real, new Set([G, UNI]));
  assert.ok(Array.isArray(tx.nonTokenPools), "preserve nonTokenPools");
  const raw = (tx as any).rawNonTokenPools;
  assert.ok(Array.isArray(raw) && raw.includes(GV), "rawNonTokenPools must retain the actual sub-vault");
  const canon = (tx as any).canonicalPools.map((x: any) => x.address ?? x);
  assert.ok(canon.includes(G) && canon.includes(UNI) && !canon.includes(GV));
});
test("S08a | actor callback resets the outer pool, wrapper chain resolves downward", async () => {
  const root = trace(
    call(B, U, "0x48c89491", [
      call(U, B, "0x05208eb9", [
        call(B, X, "0x10101010", [
          call(X, J, "0x20202020", [call(J, Y, "0x30303030", [call(Y, R, SEL, [call(R, V, SUB)])])]),
        ]),
        call(B, Q, "0x89898989"),
      ]),
    ]),
  );
  const map = fold(root);
  for (const h of [X, J, Y, V]) assert.equal(map.get(h), R, "wrong subtree owner " + h);
  for (const addr of [U, B, R, Q]) assert.ok(!map.has(addr), "actor or sibling swallowed " + addr);
  const { tx } = await scan({
    trace: root,
    logs: [transfer(W, B, X), transfer(W, X, R), transfer(W, R, V), transfer(C, V, B)],
  });
  assertLegs(tx.directionalLegs!, [leg(R, W, C)], [X, Y, J, V]);
});
test("S08b | ignore reverted and static subtrees, recurse through delegate without taking its implementation", () => {
  const root = trace(
    call(B, R, SEL, [
      { ...call(R, H, SUB, [call(H, Y, SUB)]), error: "reverted" },
      call(R, I, SUB, [call(I, D, SUB)], "STATICCALL"),
      call(R, M, SEL, [call(R, V, SUB)], "DELEGATECALL"),
      call(R, P, SW),
    ]),
  );
  const map = fold(root);
  assert.equal(map.get(V), R);
  for (const a of [H, Y, I, D, M, P]) assert.ok(!map.has(a), "invalid child " + a);
});
test("S08c | declared wrapper with two different known descendants must not choose the first by order", () => {
  for (const xs of [
    [P, R],
    [R, P],
  ]) {
    const m = fold(
      trace(
        call(
          B,
          X,
          "0x1234abcd",
          xs.map((p) => call(X, p, SEL)),
        ),
      ),
      [X, ...xs],
    );
    assert.ok(!m.has(X), "ambiguous wrapper silently assigned to " + m.get(X));
  }
});
test("S08d | missing trace with two known pools cannot invent a wrapper parent", () => {
  for (const xs of [
    [P, R],
    [R, P],
  ])
    assert.ok(!fold(null, [X, ...xs]).has(X));
});
test("S08e | family child collapses only below its enclosing call, never across actor re-entry", () => {
  const edge = (callPath: string, selector: string) => ({
    callPath,
    selector,
    source: "unclassified",
    selectorLiveStatus: "unseen",
  });
  const edges = [edge("1", SEL), edge("1,0", SUB), edge("1,1,0", SUB), edge("10,0", SUB)];
  const frames = [{ path: [1, 1], target: B, ok: true }];
  const remaining = filterSubsumedNestedConversionEdges(edges, frames, actors, policy);
  assert.deepEqual(remaining, [edges[0], edges[2], edges[3]]);
  assert.deepEqual(
    filterSubsumedNestedConversionEdges(edges, frames, actors, EMPTY_FAMILY_CALL_FOLDING_POLICY),
    edges,
  );
});
test("S09a | independent vaults keep the intermediate token under the same router, either call order", async () => {
  for (const reverse of [false, true]) {
    const children = [call(R, V, SUB), call(R, D, SUB)];
    const { tx, poolRows } = await scan({
      trace: trace(call(B, R, SEL, reverse ? children.reverse() : children)),
      logs: [...flow(W, C, V), ...flow(C, T, D)],
    });
    assertLegs(tx.directionalLegs!, [leg(R, W, C), leg(R, C, T)], [V, D]);
    canonicalInvariant(poolRows, tx.directionalLegs!);
  }
});
test("S09b | direct router flow must not suppress a second complete child pair", async () => {
  const { tx, poolRows } = await scan({
    trace: trace(call(B, R, SEL, [call(R, V, SUB)])),
    logs: [...flow(W, C, R), ...flow(C, T, V)],
  });
  assertLegs(tx.directionalLegs!, [leg(R, W, C), leg(R, C, T)], [V]);
  canonicalInvariant(poolRows, tx.directionalLegs!);
});
test("S09c | distinct sub-vault pairs must not produce a Cartesian product", async () => {
  const token4 = addr(91);
  const { tx } = await scan({
    trace: trace(call(B, R, SEL, [call(R, V, SUB), call(R, D, SUB)])),
    logs: [...flow(W, C, V), ...flow(T, token4, D)],
  });
  assertLegs(tx.directionalLegs!, [leg(R, W, C), leg(R, T, token4)], [V, D]);
});
test("S10a | split custody through two nested non-catalog helpers", async () => {
  const root = trace(call(B, R, SEL, [call(R, H, SUB, [call(H, V, SUB)])]));
  const map = fold(root);
  assert.equal(map.get(H), R);
  assert.equal(map.get(V), R);
  const { tx } = await scan({ trace: root, logs: [transfer(W, B, H), transfer(C, V, B)] });
  assertLegs(tx.directionalLegs!, [leg(R, W, C)], [H, V]);
});
test("S10b | transferFrom custody without a CALL to the vault", async () => {
  const root = trace(call(B, R, SEL, [call(R, C, pull(V, B))]));
  const { tx } = await scan({ trace: root, logs: [transfer(W, B, R), transfer(C, V, B)] });
  assertLegs(tx.directionalLegs!, [leg(R, W, C)], [V]);
});
test("S10c | custody excludes bot, EOA, token, another pool, bad calldata and reverted branches", () => {
  const xs = [
    ...[A, B, C, P].map((x) => call(R, C, pull(x, B))),
    call(R, C, pull(D, B).slice(0, 74)),
    { ...call(R, C, pull(H, B)), error: "reverted" },
    call(R, C, pull(I, B), [], "STATICCALL"),
  ];
  const map = fold(trace(call(B, R, SEL, xs)));
  for (const addr of [A, B, C, P, D, H, I]) assert.ok(!map.has(addr), "incorrect custody owner for " + addr);
});
test("S10d | opposite-direction legs from separate vaults must not cancel", async () => {
  const { tx } = await scan({
    trace: trace(call(B, R, SEL, [call(R, V, SUB), call(R, D, SUB)])),
    logs: [...flow(W, C, V), ...flow(C, W, D)],
  });
  assertLegs(tx.directionalLegs!, [leg(R, W, C), leg(R, C, W)], [V, D]);
});

test("S10e | transferFrom calldata alone cannot manufacture a custody leg without a matching transfer", async () => {
  const { tx } = await scan({
    trace: trace(call(B, R, SEL, [call(R, C, pull(V, B))])),
    logs: [transfer(W, B, R), transfer(C, D, B)],
  });
  assert.ok(!tx.directionalLegs?.some((x) => x.poolAddress === R), "unrelated transfer completes a fake trade");
});
test("S11 | scanner consumes explicit unambiguous vault binding when trace is absent", async () => {
  const f = { trace: null, logs: flow(W, C, V) };
  const run = async (entries: [string, string][]) => {
    const args = {
      blockNumbers: [201],
      rpcUrl: "",
      rpcCall: rpc(f),
      blockCache: new Map(),
      knownCatalogAddresses: known,
      foldingPolicy: policy,
      staticSubVaultToPool: new Map(entries),
    };
    const tx = (await scanBlockWindowTransactions(args)).txByHash.get(id);
    assert.ok(tx, "scanner must retain the transaction when trace is missing");
    assert.ok(!tx.callTrace);
    return tx;
  };
  const bare = await run([]);
  assert.ok(!bare.directionalLegs?.some((x) => x.poolAddress === R), "unproven ownership");
  const bound = await run([[V, R]]);
  assertLegs(bound.directionalLegs!, [leg(R, W, C)], [V]);
});

// Gap fixtures exercise scan -> stage classification -> aggregation with real I/O formats.
type GapOpts = {
  broken?: boolean;
  partial?: boolean;
  booked?: "same" | "other";
  seat?: boolean;
  quarantine?: boolean;
  real?: boolean;
  noLogs?: boolean;
  dropFrame?: boolean;
  unpriced?: boolean;
};
const code = "DIRECTION_LEG_UNRESOLVED";
async function fixture(o: GapOpts) {
  const temp = mkdtempSync(join(tmpdir(), "ct-fold-")),
    run = join(temp, "live-2026-12-24T00-00-00-000Z-accf0001");
  try {
    const ready = join(temp, "ready");
    mkdirSync(run);
    mkdirSync(ready);
    const save = (path: string, data: any) => writeFileSync(path, JSON.stringify(data));
    const key = (n: number) => "candidate-edge:v1:" + n.toString(16).padStart(64, "0");
    const a = o.real ? G : R,
      b = o.real ? UNI : P;
    const cs = [
      [a, SEL, o.real ? C : W, o.real ? W : C],
      [b, SW, o.real ? W : C, o.real ? C : W],
      [a, SEL, W, T],
      [Q, SW, T, W],
      [U, SEL, W, T],
    ];
    const candidates = cs.map(([poolAddress, selector, tokenIn, tokenOut], i) => ({
      candidateInstanceKey: key(i + 1),
      poolAddress,
      selector,
      tokenIn,
      tokenOut,
      ...(o.quarantine && poolAddress === a ? { quarantined: true } : {}),
    }));
    writeFileSync(
      join(ready, "candidate-instances.ndjson.gz"),
      gzipSync(candidates.map((x) => JSON.stringify(x)).join("\n") + "\n"),
    );
    save(join(ready, "live-input.manifest.json"), { schemaVersion: 1 });
    save(join(run, "config.json"), { SEARCHER_SQL_LIVE_INPUT_PATH: join(ready, "live-input.manifest.json") });
    save(join(run, "permit.json"), {
      status: "stopped",
      mode: "backrun",
      firstTargetBlock: 201,
      lastTargetBlock: 201,
    });
    save(join(run, "window.json"), { activated: true, from: 200, to: 200 });
    save(join(run, "request.json"), { strategy: "backrun" });
    const booked = o.booked === "same" ? [key(1), key(2)] : [key(3), key(4)];
    if (o.booked)
      save(join(run, "state-stream-shadow.jsonl"), {
        streamName: "titan-eu",
        targetBlock: 201,
        signalId: "fixture-201",
        builderResults: [{ builder: "titan-eu", accepted: true }],
        coinbaseBidWei: "500000000000000",
        grossProfitWeth: "550000000000000",
        gasUsed: "250000",
        edgeIds: booked,
        builders: ["titan-eu"],
      });
    const priced = o.unpriced ? [Q] : o.partial ? [a, U] : [a];
    const raw = {
      type: "frame",
      streamName: "titan-eu",
      targetBlock: 201,
      pricedAddresses: priced,
      stateDiff: Object.fromEntries(priced.map((p) => [p, {}])),
    };
    const ev = {
      type: "frame_lifecycle",
      streamName: "titan-eu",
      targetBlock: 201,
      recordingFacts: {
        r2Quotes: [
          o.seat
            ? { edgeId: key(1), source: "probed", amountIn: String(ONE), amountOut: "1000000" }
            : { edgeId: key(1), source: "failed", reason: "compile_null" },
        ],
        enumTable: o.seat ? [{ edgeId: key(1), role: "active", status: "admitted", improved: true }] : [],
        enumCandidates: o.seat
          ? [
              {
                edgeIds: [key(1), key(2)],
                hops: 2,
                inBucketRank: 8,
                mergedRank: 16,
                selected: false,
                filterReason: "seat_cap",
                spreadBps: 20,
              },
            ]
          : [],
        cycleExecutions: [],
      },
    };
    writeFileSync(
      join(run, "state-stream-frames.0001.jsonl"),
      (o.dropFrame ? [raw] : [raw, ev]).map((x) => JSON.stringify(x)).join("\n") + "\n",
    );
    const first = o.broken
      ? [transfer(W, B, R, ONE), transfer(C, A, B)]
      : [transfer(W, B, R, ONE), transfer(W, R, V, ONE), transfer(C, V, B)];
    const f = o.real
      ? real
      : {
          trace: trace(
            call(B, R, SEL, o.broken ? [] : [call(R, V, SUB)]),
            call(B, P, SW),
            ...(o.partial ? [call(B, U, SEL)] : []),
          ),
          logs: [
            ...first,
            ...(o.noLogs
              ? [transfer(C, B, A), transfer(W, A, B, ONE + 2n * PAY)]
              : [transfer(C, B, P), transfer(W, P, B, ONE + 2n * PAY)]),
            ...(o.partial ? [transfer(W, B, U, 1000n)] : []),
          ],
        };
    // For deliberately incomplete transfers isolate downstream Gap attribution from strict admission.
    // No pre-populated pools, legs, route, or attribution are supplied.
    const pre = o.broken
      ? new Map([[id, { strategyKind: "BACKRUN", ethWethGrossWei: String(2n * PAY) } as any]])
      : undefined;
    const report = await buildLiveRunGapReport({
      spec: run,
      rpcCall: rpc(f),
      foldingPolicy: policy,
      preTriagedByTxHash: pre,
    });
    if (o.booked)
      assert.ok(
        report.opportunities.some((x) => x.submitted),
        "no submitted clue was read",
      );
    const opp = report.opportunities.find((z) => z.txHash === (f.tx ?? id));
    assert.ok(opp, "missing tx is never equivalent to zero bad attributions");
    assert.equal(opp.isStrictClosedLoopAtomic, true, "fixture must be a strict atomic opportunity");
    assert.ok(
      opp.pools.some((p) => p.address === a),
      "fixture must match the priced canonical pool",
    );
    return { report, opp };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
function checkUnresolved({ report, opp }: Awaited<ReturnType<typeof fixture>>, missing: string) {
  assert.ok(
    opp.pools.some((p) => p.address === missing),
    "missing required pool in fixture",
  );
  assert.ok(!opp.directionalLegs?.some((x) => x.poolAddress === missing), "fixture unexpectedly resolved");
  assert.ok(
    opp.pipelineStageDetail?.includes(code),
    "expected " +
      code +
      " for " +
      missing +
      "; got " +
      opp.pipelineStageVerdict +
      " / " +
      opp.pipelineStageDetail,
  );
  assert.ok(!opp.pipelineStageVerdict, "unresolved must stay outside the stage counts");
  assert.ok(BigInt(opp.totalBuilderPaymentWei) > 0n, "zero payment makes the conservation check vacuous");
  assert.equal(opp.submitted, false, "missing direction cannot authorize address-only submission linkage");
  const diag = (report as any).directionLegDiagnostics;
  assert.equal(diag?.count, 1, "separate unresolved opportunity counter");
  assert.equal(
    diag?.totalPaymentWei,
    opp.totalBuilderPaymentWei,
    "diagnostic amount must be conserved exactly once",
  );
  const stages = Object.values(report.byPipelineStage);
  assert.equal(stages.reduce((n, x) => n + x.count, 0) + diag.count, report.opportunities.length);
  assert.equal(
    stages.reduce((n, x) => n + BigInt(x.totalPaymentWei), 0n) + BigInt(diag.totalPaymentWei),
    report.opportunities.reduce((n, x) => n + BigInt(x.totalBuilderPaymentWei), 0n),
  );
  assert.equal(report.byPipelineStage.R2_NO_VALID_QUOTE.count, 0);
  assert.ok(formatLiveRunGapReport(report).includes(code), "diagnostics must also appear in formatted reports");
}
test("F01 | real #52 yields the correct direction in the Gap table and no child entry", async () => {
  const { opp, report } = await fixture({ real: true, seat: true });
  assertLegs(opp.directionalLegs!, [leg(G, C, W), leg(UNI, W, C)], [GV]);
  canonicalInvariant(opp.pools, opp.directionalLegs!);
  assert.ok(!opp.pools.some((x) => x.address === GV));
  const rows = report.byPropAmmDirection;
  assert.equal(
    rows.find((x) => x.poolAddress === G && x.tokenIn === C && x.tokenOut === W)?.onChainAtomicCount,
    1,
  );
  assert.ok(!rows.some((x) => x.poolAddress === GV));
  assert.equal(opp.pipelineStageVerdict, "SEAT_CAP_FILTERED");
});
test("F02 | real quote failure stays R2 and is not an unresolved leg", async () => {
  const { opp, report } = await fixture({});
  assert.equal(opp.pipelineStageVerdict, "R2_NO_VALID_QUOTE");
  assert.match(opp.pipelineStageDetail!, /compile_null/);
  assert.equal(report.byPipelineStage.R2_NO_VALID_QUOTE.count, 1);
  assertLegs(opp.directionalLegs!, [leg(R, W, C), leg(P, C, W)], [V]);
});
test("F03 | quoted seat loss is not R2 or a false cross-pair submission", async () => {
  const { opp } = await fixture({ seat: true, booked: "other" });
  assert.equal(opp.submitted, false);
  assert.equal(opp.pipelineStageVerdict, "SEAT_CAP_FILTERED");
  canonicalInvariant(opp.pools, opp.directionalLegs!);
});
test("F04 | exact matching direction can still link a real submission", async () => {
  const { opp } = await fixture({ seat: true, booked: "same" });
  assert.equal(opp.submitted, true);
  assert.equal(opp.pipelineStageVerdict, "SUBMITTED_NOT_LANDED");
});
test("F05 | quarantine survives a folded child", async () => {
  const { opp } = await fixture({ quarantine: true, seat: true });
  assertLegs(opp.directionalLegs!, [leg(R, W, C), leg(P, C, W)], [V]);
  canonicalInvariant(opp.pools, opp.directionalLegs!);
  assert.equal(opp.pools.find((x) => x.address === R)?.status, "quarantined");
  assert.equal(opp.pipelineStageVerdict, "MISSING_OR_QUARANTINED_DIRECTION");
});
test("F06 | valid trace must have zero unresolved units and zero unresolved payment", async () => {
  const { report } = await fixture({ seat: true });
  const d = (report as any).directionLegDiagnostics;
  assert.equal(d?.count, 0);
  assert.equal(d?.totalPaymentWei, "0");
});
test("F07 | one surviving public leg cannot hide a missing PropAMM direction", async () => {
  const r = await fixture({ broken: true });
  assert.ok(r.opp.directionalLegs?.some((x) => x.poolAddress === P));
  checkUnresolved(r, R);
});
test("F08 | a second priced PropAMM may be absent even when the first is quoted", async () => {
  const r = await fixture({ partial: true, seat: true });
  assert.ok(r.opp.directionalLegs?.some((x) => x.poolAddress === R));
  checkUnresolved(r, U);
});
test("F09 | no directions plus same router, different submitted pair cannot falsely link", async () => {
  const r = await fixture({ broken: true, noLogs: true, booked: "other" });
  assert.equal(r.opp.directionalLegs?.length ?? 0, 0);
  assert.equal(r.opp.submitted, false);
  checkUnresolved(r, R);
});
test("F10 | zero legs cannot silently become an R2 failure without frame facts", async () => {
  const r = await fixture({ broken: true, noLogs: true, dropFrame: true });
  assert.equal(r.opp.directionalLegs?.length ?? 0, 0);
  checkUnresolved(r, R);
});

test("F11 | R2 success for an address cannot replace a missing direction", async () => {
  const r = await fixture({ broken: true, noLogs: true, seat: true });
  assert.equal(r.opp.directionalLegs?.length ?? 0, 0);
  checkUnresolved(r, R);
});
test("A09 | one real transaction through scan and Gap uses exactly one authoritative resolution", async () => {
  const count = (name: string) => Number((globalThis as any)[Symbol.for(name)] ?? 0);
  const a = count("ct.scan"),
    b = count("ct.resolve");
  const { opp } = await fixture({ real: true, seat: true });
  assert.ok(opp.pools.some((p) => p.address === G));
  assert.equal(
    count("ct.scan") - a,
    1,
    "probe control failed; run with --import ./ct-counter.mjs after --import tsx",
  );
  assert.equal(
    count("ct.resolve") - b,
    1,
    "zero means owner bypassed, two or more means downstream re-resolved the same tx",
  );
});

test("F12 | raw sub-vault evidence survives a missing trace in predecessor attribution", async () => {
  const { tx } = await scan(real, new Set([G, UNI]));
  const hash = "0x" + "ab".repeat(32);
  const pred = { hash, from: X, to: Q };
  const subject = {
    ...tx,
    txIndex: 1,
    callTrace: null,
    nonTokenPools: [G, UNI],
    canonicalPools: [G, UNI],
    rawNonTokenPools: [G, UNI, GV],
  };
  for (const [vault, expected] of [
    [GV, hash],
    [V, null],
  ] as const) {
    const verdict = await classifyBlockTopStrategyForTx({
      block: { number: "0xc9", transactions: [pred, tx.txObj], miner: tx.blockMiner },
      receipts: [
        {
          transactionIndex: 0,
          transactionHash: hash,
          from: X,
          to: Q,
          status: "0x1",
          logs: [transfer(C, X, vault)],
        },
        {
          transactionIndex: 1,
          from: tx.from,
          to: tx.to,
          transactionHash: tx.txHash,
          status: "0x1",
          logs: tx.logs,
        },
      ],
      tx: subject,
      isStrictAtomic: true,
      rpcCall: rpc(real),
    });
    assert.equal(verdict.strategyKind, "BACKRUN");
    assert.equal(
      verdict.victimTxHash,
      expected,
      "only the prior transfer touching the raw vault should be linked",
    );
  }
});
test("F13 | unresolved is a quality diagnostic outside the existing stage vocabulary", () => {
  assert.deepEqual(
    [...PIPELINE_STAGE_VERDICTS].sort(),
    [
      "WE_WON",
      "MISSING_OR_QUARANTINED_DIRECTION",
      "R2_NO_VALID_QUOTE",
      "ENUM_TABLE_DROPPED",
      "ENUM_CANDIDATE_DIRECTION_MISS",
      "ENUM_ROUTE_INCOMPLETE",
      "SEAT_CAP_FILTERED",
      "SIMULATED_NOT_PROFITABLE",
      "SUBMITTED_NOT_LANDED",
      "BLOCKSCAN_NOT_RUN",
    ].sort(),
  );
});

test("F14 | unrelated push is insufficient to raise a missing PropAMM direction", async () => {
  const { opp } = await fixture({ broken: true, noLogs: true, unpriced: true, dropFrame: true });
  assert.equal(opp.directionalLegs?.length ?? 0, 0);
  assert.ok(!opp.pools.some((p) => p.address === Q));
  assert.ok(!opp.pipelineStageDetail?.includes(code));
});
test("F15 | two missing pushed directions in one transaction count as one payment", async () => {
  const r = await fixture({ broken: true, noLogs: true, partial: true, seat: true });
  assert.ok(r.opp.pools.some((p) => p.address === U));
  assert.ok(!r.opp.directionalLegs?.some((l) => l.poolAddress === U));
  checkUnresolved(r, R);
});

// Captured mainnet topology; no new family metadata. Do not select one arbitrary
// owner for a fan-out router. The classification and the actual directions matter.
test("S410 | 26697545 #410: 3 real pools, no fabricated owner, no false uncovered wrapper", async () => {
  const sample = JSON.parse(readFileSync(new URL("./ct-26697545-410.json", import.meta.url), "utf8"));
  assert.equal(sample.tx, "0xb3bf035e951be96d50dd788e19719e7d2dd5383484e63d462c035738635907e5");
  assert.equal(sample.logs.length, 8);
  const usdt = "0xdac17f958d2ee523a2206206994597c13d831ec7";
  const metric = "0xaef2ad7abb651945e6d24276715f25bded0ad41e";
  const last = "0xba9abfdfb7c28e232d853d85c619e4248971aa31";
  const router = "0x6131b5fae19ea4f9d964eac0408e4408b66337b5";
  const feeder = "0x99ab7c1c5eab47801f7937075998527a550fba8a";
  const catalog = new Set([UNI, metric, last]);
  const { loadProductionFamilyCallFoldingPolicy } = await import("../venues/selector-family-call-folding.js");
  const foldingPolicy = await loadProductionFamilyCallFoldingPolicy();
  assert.ok(!foldingPolicy.wrapperTargets.has(router), "04 must remain suspended");
  const r = await scanBlockWindowTransactions({
    blockNumbers: [201],
    rpcUrl: "",
    rpcCall: rpc(sample),
    blockCache: new Map(),
    knownCatalogAddresses: catalog,
    foldingPolicy,
  });
  const tx = r.txByHash.get(sample.tx);
  assert.ok(tx);
  assert.ok(Array.isArray(tx.nonTokenPools), "missing legacy nonTokenPools");
  assert.ok(Array.isArray((tx as any).canonicalPools), "missing explicit canonicalPools");
  assert.ok(Array.isArray((tx as any).rawNonTokenPools), "missing raw pool evidence");
  const p = (tx as any).canonicalPools;
  const ids = p.map((v: any) => v.address ?? v);
  assertLegs(tx.directionalLegs!, [leg(UNI, W, C), leg(metric, C, usdt), leg(last, usdt, W)], [router, feeder]);
  assert.deepEqual([...ids].sort(), [...catalog].sort());
  const unrelated = addr(7777);
  const rows = classifyWinnerPools({
    poolAddresses: [...ids, unrelated],
    callTrace: tx.callTrace,
    actors: new Set([tx.from, tx.to!]),
    callSelectorsByAddr: tx.callSelectorsByAddr,
    knownCatalogAddresses: catalog,
    catalogPoolStatus: new Map([[metric, { address: metric, quarantined: true, selectors: ["0xe24f0884"] }]]),
    foldingPolicy,
  });
  assert.deepEqual(
    rows.filter((v) => v.status === "uncovered").map((v) => v.address),
    [unrelated],
  );
  assert.equal(rows.find((v) => v.address === metric)?.status, "quarantined");
  canonicalInvariant(rows, tx.directionalLegs!);
});
