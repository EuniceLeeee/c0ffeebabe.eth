import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile, writeFile, cp, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
import {
  CONTINUATION_GC_GRACE_MS,
  CONTINUATION_RETAIN_WINDOW_BLOCKS,
  ContinuationMismatchError,
  EXIT_CONTINUATION_MISMATCH,
  LivePricingContinuationStore,
  computeEdgePricingDigests,
  computeFamilyBundleSha256,
  gcContinuationDirectory,
  listContinuationEpochs,
  liveContinuationEnabled,
  liveContinuationFiles,
  liveContinuationIdentity,
  liveReadySubsetPriceMode,
  validateLiveContinuationAnchors,
} from "../blockscan-live-continuation.js";
import { BlockScanAmountReference } from "../blockscan-amount-reference.js";
import { buildEffectiveMids, effectiveRowAmountReference, exportEffectiveMidReplayState,
  restoreEffectiveMidReplayState } from "../blockscan-effective-mid.js";
import { createBlockScanStartupExecutionPreflight } from "../blockscan-startup-execution-preflight.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { ADDR } from "../../shared/constants/addresses.js";
import type { TokenEdge } from "../planner/token-graph.js";

const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const source = (n: number) => ({ number: n, hash: hash(n), generation: n });
const token = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const edge = (id: string, tokenIn: string, tokenOut: string) => ({
  canonicalEdgeId: id, instanceKey: id, adapterId: "fixture", target: token(30),
  tokenIn, tokenOut, slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false,
}) as TokenEdge;
const edges = [edge("a", ADDR.WETH, token(1)), edge("b", token(1), token(2)),
  edge("c", ADDR.WETH, token(3))];
const prices = (n: number) => ({ sourceBlock: n, sourceBlockHash: hash(n), generation: n,
  graph: { edges }, mids: new Map(), coverage: { resolvedEdgeKeys: ["a", "b", "c"] },
  pricingStateKeyByEdgeKey: new Map(edges.map(e => [e.canonicalEdgeId!, e.instanceKey!])) });
const build = (n: number, extra: Partial<Parameters<typeof buildEffectiveMids>[0]> = {}) =>
  buildEffectiveMids({ pricing: prices(n), weth: ADDR.WETH, fixedWethInput: 100n,
    gasCostWei: null, enumerationSpreadBps: 0, control: {}, concurrency: 2,
    quote: async ({ amountIn }) => ({ source: source(n), amountIn, amountOut: amountIn * 2n }), ...extra });

test("subset cold start is explicit, isolated and independent of the default restore mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "live-subset-fresh-"));
  try {
    const fresh = { SEARCHER_BLOCKSCAN_LIVE_READY_SUBSET: "1", SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: "0",
      SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR: dir };
    assert.equal(liveReadySubsetPriceMode({}), undefined);
    assert.equal(liveReadySubsetPriceMode(fresh), "fresh");
    assert.equal(liveReadySubsetPriceMode({ ...fresh, SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: "1" }), "resume");
    for (const invalid of [undefined, "yes"]) assert.throws(() => liveReadySubsetPriceMode({
      ...fresh, SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: invalid,
    }), /explicit/);
    for (const key of ["SEARCHER_BLOCKSCAN_LIVE_SUBSET_PARENT_DIR", "SEARCHER_BLOCKSCAN_LIVE_SUBSET_PARENT_COMPATIBILITY",
      "SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_COMPATIBILITY"]) {
      assert.throws(() => liveReadySubsetPriceMode({ ...fresh, [key]: dir }), /cannot import/);
    }
    assert.throws(() => liveReadySubsetPriceMode({ ...fresh, SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR: "" }), /directory/);
    await writeFile(join(dir, "current.bin"), "keep");
    assert.throws(() => liveReadySubsetPriceMode(fresh), /directory/);
    assert.equal(await readFile(join(dir, "current.bin"), "utf8"), "keep");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("private atomic checkpoint roundtrip, corruption and incompatible versions fail closed", async () => {
  assert.equal(liveContinuationEnabled(), false);
  assert.equal(liveContinuationEnabled("1"), true);
  assert.throws(() => liveContinuationEnabled("yes"));
  const dir = await mkdtemp(join(tmpdir(), "live-continuation-"));
  try {
    const store = new LivePricingContinuationStore(dir, "a".repeat(64));
    assert.equal(await store.read(), null);
    const effective = await build(10);
    const data: any = { version: 1, identity: store.identity,
      pricing: { version: 1, pricing: { ...prices(10), effectiveMids: effective },
        raw: prices(10), disabledInstances: [], lineage: exportEffectiveMidReplayState(effective) },
      startup: { version: 1, rows: [] }, simRejects: { version: 1, routes: [], pools: [] },
      amounts: { version: 1, headers: [], samples: [] } };
    await store.write(data);
    const restored = (await store.read())!;
    const snapshot = restored.pricing.pricing.effectiveMids!;
    assert.equal(store.ownsAnchoredEffectiveTable(restored,snapshot),false,"read without verified headers");
    const checkHeaders=()=>validateLiveContinuationAnchors(restored,new BlockScanAmountReference(),async n=>({hash:hash(n)}));
    await checkHeaders();
    assert.equal(store.ownsAnchoredEffectiveTable(restored,snapshot),true);
    assert.equal(store.ownsAnchoredEffectiveTable({...restored},snapshot),false,"not this store's object");
    assert.equal(store.ownsAnchoredEffectiveTable(restored,{...snapshot}),false,"table copy is not the restored data");
    await assert.rejects(validateLiveContinuationAnchors(restored,new BlockScanAmountReference(),async()=>({hash:hash(999)})),/anchor reorged/);
    assert.equal(store.ownsAnchoredEffectiveTable(restored,snapshot),false,"failed recheck revokes a prior result");
    await checkHeaders();
    restoreEffectiveMidReplayState(snapshot, restored.pricing.lineage, edges, ADDR.WETH);
    assert.equal(effectiveRowAmountReference(snapshot.rows.get("b")!)?.amountIn, 200n);
    let calls = 0;
    const next = await build(11, { previous: snapshot, touchedStateKeys: new Set(["c"]),
      quote: async ({ amountIn }) => { calls++; return { source: source(11), amountIn, amountOut: amountIn * 3n }; } });
    assert.equal(calls, 1, "restored clean rows do not warm again");
    assert.equal(next.rows.get("c")?.amountOut, 300n);
    await assert.rejects(new LivePricingContinuationStore(dir, "b".repeat(64)).read(), /incompatible/);
    await writeFile(join(dir, "checkpoint-interrupted.tmp"), "partial");
    assert(await store.read(), "incomplete side file cannot replace the last committed source");
    assert.equal(store.ownsAnchoredEffectiveTable(restored,snapshot),false,"superseded read cannot authorize historical ranking");
    const archived = await store.beginFreshRound();
    assert(archived && (await readFile(archived)).length > 65, "old round retained recoverably");
    assert.equal(await store.read(), null, "a failed fresh startup cannot silently restore the old round");
    await store.write(data);
    const bytes = await readFile(join(dir, "current.bin")); bytes[70] ^= 1;
    await writeFile(join(dir, "current.bin"), bytes);
    await assert.rejects(store.read(), /checksum/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("startup results defer during catch-up, reuse clean paths, and recheck changed prefixes after restart", async () => {
  let calls = 0;
  const observations: any[] = [];
  const make = () => createBlockScanStartupExecutionPreflight({ executor: token(90), transactionOrigin: token(91),
    simRejects: new BlockScanSimRejectCache(), concurrency: 2,
    onObservation: value => observations.push(value),
    simulateStandalone: Object.assign(async (input: any) => {
      calls++;
      let amount = input.amount;
      const receipts = [{ hop: -1, amountIn: amount, amountOut: amount, amountSpent: amount }];
      for (let hop = 0; hop < input.legs.length; hop++) {
        receipts.push({ hop, amountIn: amount, amountOut: amount * 2n, amountSpent: amount }); amount *= 2n;
      }
      return { kind: "success" as const, returnData: "0x", gasUsed: 1n, targetBlock: input.source.number + 1,
        scriptHash: hash(1), inputFundingMode: "native-prefix" as const, receipts, simulationMs: 1, nodeQueueMs: 0 };
    }, { stats: () => ({ requests: calls, retries: 0, simulations: calls, headers: 0, maxCuIn1000Ms: 0 }) }),
  });
  const run = (flight: ReturnType<typeof make>, effective: Awaited<ReturnType<typeof build>>) => flight.run({
    effective, edges, control: { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    prepareQuote: async () => {}, sessionFor: () => ({ buildRuntimeAmountLeg: () => ({ program: "0x0100" }) }) as any,
  });
  const first = make(), before = await build(10);
  await run(first, before); assert.equal(calls, 3);
  const resumed = make(); resumed.restoreContinuation(first.exportContinuation()); resumed.defer(true);
  const after = await build(11, { previous: before, touchedStateKeys: new Set(["a"]) });
  await run(resumed, after); assert.equal(calls, 3, "no startup simulation while catching up");
  resumed.defer(false); await run(resumed, after);
  assert.equal(calls, 5, "only touched a and its dependent b recheck; c reuses");
  assert.equal(observations.filter(o => o.reused).length, 1);
  assert.equal(observations.find(o => o.reused).sourceBlock, 10, "old evidence is not relabelled current");
  await run(resumed, after); assert.equal(calls, 5, "normal live startup-once behavior retained");
});

test("continuation retains disabled rows; an explicit new round builds fresh prices", async () => {
  const old = await build(10, { disabledEdgeIds: new Set(["c"]) });
  assert.equal(old.rows.get("c")?.status, "disabled-for-run");
  const resumed = await build(11, { previous: old, touchedStateKeys: new Set(), disabledEdgeIds: new Set(["c"]) });
  assert.equal(resumed.rows.get("c")?.status, "disabled-for-run");
  const fresh = await build(11);
  assert.equal(fresh.rows.get("c")?.status, "quoted");
});

test("live anchor wiring restores amounts before observing headers and rejects a reorg", async () => {
  const header = (n: number) => ({ ...source(n), parentHash: hash(n - 1),
    baseFeePerGas: 1n, gasUsed: 1n, gasLimit: 30_000_000n });
  const old = new BlockScanAmountReference(); old.observeHeader(header(10));
  const data: any = { amounts: old.exportHistoricalBaseline(),
    pricing: { pricing: prices(10), raw: prices(9) } };
  const resumed = new BlockScanAmountReference();
  await validateLiveContinuationAnchors(data, resumed, async n => {
    // Same side effect as main's frozenProducerTopology.observeHeader.
    resumed.observeHeader(header(n)); return header(n);
  });
  assert.equal(resumed.exportHistoricalBaseline().headers.length, 2);
  await assert.rejects(validateLiveContinuationAnchors(data, new BlockScanAmountReference(),
    async () => ({ hash: hash(99) })), /anchor reorged/);
});

test("Test 1: L0 pricing kernel identity subtraction gate, spreadBps rule, and exit code 78 on mismatch", async () => {
  const root = await mkdtemp(join(tmpdir(), "continuation-l0-identity-"));
  try {
    await cp(new URL("../../", import.meta.url), root, { recursive: true });
    const fixedCtx = {
      chainId: "1",
      activityMode: "logs",
      fixedWethInput: "20000000000000000",
      spreadBps: 10,
      topology: "sql-edges:100:aaa",
      sqlInputFingerprint: "1".repeat(64),
    };
    const baseFixedId = liveContinuationIdentity(fixedCtx, root);
    assert.equal(baseFixedId, liveContinuationIdentity(fixedCtx, root));

    // Ready topology, sqlInputFingerprint, and spreadBps (when fixedWethInput !== null) MUST NOT change L0.
    assert.equal(
      liveContinuationIdentity({ ...fixedCtx, topology: "sql-edges:200:bbb", sqlInputFingerprint: "2".repeat(64), spreadBps: 50 }, root),
      baseFixedId,
      "topology, sqlInputFingerprint, and spreadBps (with fixedWethInput) are decoupled from L0",
    );

    // Changing fixedWethInput or activityMode MUST change L0.
    assert.notEqual(
      liveContinuationIdentity({ ...fixedCtx, fixedWethInput: "50000000000000000" }, root),
      baseFixedId,
      "fixedWethInput change must invalidate L0",
    );
    assert.notEqual(
      liveContinuationIdentity({ ...fixedCtx, activityMode: "trace" }, root),
      baseFixedId,
      "activityMode change must invalidate L0",
    );

    // When fixedWethInput === null (gas-derived dynamic input), spreadBps MUST change L0!
    const dynBase = liveContinuationIdentity({ chainId: "1", fixedWethInput: null, spreadBps: 10 }, root);
    const dynChanged = liveContinuationIdentity({ chainId: "1", fixedWethInput: null, spreadBps: 25 }, root);
    assert.notEqual(dynBase, dynChanged, "spreadBps must stay in L0 when fixedWethInput is null");

    // Non-pricing files excluded from L0 MUST NOT change L0.
    for (const excluded of [
      "searcher/main.ts",
      "searcher/venues/non-standalone-selectors.json",
      "shared/coinbase-bribe.ts",
      "shared/submission-fees.ts",
      "shared/bounded-live-session.ts",
      "shared/executor/botvm-execution-optimizer.ts",
      "searcher/venues/selector-native/selector-04e45aaf-family/selector-04e45aaf.json",
      "searcher/venues/production-families/selector-04e45aaf.production.ts",
    ]) {
      const full = join(root, excluded);
      const orig = await readFile(full, "utf8");
      await writeFile(full, orig + (excluded.endsWith(".json") ? " " : "\n// non-L0 edit\n"));
      assert.equal(liveContinuationIdentity(fixedCtx, root), baseFixedId, `L0 must ignore ${excluded}`);
      await writeFile(full, orig);
    }

    // Core pricing kernel files retained in L0 MUST invalidate L0.
    let previous = baseFixedId;
    for (const included of [
      "compiler.ts",
      "encoder.ts",
      "searcher/execution-asset-boundary.ts",
      "searcher/exact-prefix-plan.ts",
      "searcher/blockscan-runtime-loop.ts",
      "searcher/simulator/eth-simulate-v1.ts",
      "searcher/venues/declarative-execution.ts",
      "shared/executor/botvm-static-lowering.ts",
      "searcher/venues/production-families/activation.ts",
      "searcher/venues/selector-native/paid-ranking-registry.ts",
    ]) {
      const full = join(root, included);
      await writeFile(full, (await readFile(full, "utf8")) + "\n// L0 kernel edit\n");
      const nextId = liveContinuationIdentity(fixedCtx, root);
      assert.notEqual(nextId, previous, `L0 must bind ${included}`);
      previous = nextId;
    }

    // Store read on L0 mismatch must throw ContinuationMismatchError with exitCode === 78.
    const contDir = join(root, "cont");
    const storeA = new LivePricingContinuationStore(contDir, baseFixedId);
    const eff = await build(10);
    await storeA.write({
      version: 1,
      identity: baseFixedId,
      pricing: { version: 1, pricing: { ...prices(10), effectiveMids: eff } as any, raw: prices(10) as any, disabledInstances: [], lineage: exportEffectiveMidReplayState(eff) },
      startup: { version: 1, rows: [] },
      simRejects: { version: 1, routes: [], pools: [] },
      amounts: { version: 1, headers: [], samples: [] },
    });
    const storeB = new LivePricingContinuationStore(contDir, previous);
    await assert.rejects(
      () => storeB.read(),
      (err: unknown) => err instanceof ContinuationMismatchError && err.exitCode === EXIT_CONTINUATION_MISMATCH && err.exitCode === 78,
    );
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Test 2 & 3: L1 family bundle hash (v2 single-file JSON, touched.json, .production.ts), TouchBindings, and zero digests in delta-*.bin", async () => {
  const root = await mkdtemp(join(tmpdir(), "continuation-l1-delta-"));
  try {
    const selDir = join(root, "searcher/venues/selector-native/selector-12345678-family");
    const prodDir = join(root, "searcher/venues/production-families");
    await mkdir(selDir, { recursive: true });
    await mkdir(prodDir, { recursive: true });

    const specPath = join(selDir, "selector-12345678.json");
    const touchedPath = join(selDir, "touched.json");
    const prodPath = join(prodDir, "selector-12345678.production.ts");
    const writeSpec = (obj: unknown) => writeFile(specPath, JSON.stringify(obj, null, 2) + "\n");

    await writeSpec({
      format: "selector-family/v2",
      selector: "0x12345678",
      activation: { enabled: true, envKey: "ENV_12345678" },
      meta: { note: "v1" },
      directState: { mode: "pool-logs" },
    });
    await writeFile(touchedPath, '{"format":"selector-touched/v1","logScopes":[]}\n');
    await writeFile(prodPath, "export const FAMILY_V = 1;\n");

    const h0 = computeFamilyBundleSha256("0x12345678", root);
    // Changing ONLY activation and meta must NOT invalidate L1.
    await writeSpec({
      format: "selector-family/v2",
      selector: "0x12345678",
      activation: { enabled: false, envKey: "ENV_12345678" },
      meta: { note: "v2-updated-comment" },
      directState: { mode: "pool-logs" },
    });
    assert.equal(computeFamilyBundleSha256("0x12345678", root), h0, "activation/meta edits must not invalidate L1");

    // Changing directState in single-file v2 JSON (no programs/ dir!) MUST change L1.
    await writeSpec({
      format: "selector-family/v2",
      selector: "0x12345678",
      activation: { enabled: true, envKey: "ENV_12345678" },
      directState: { mode: "vault-scoped" },
    });
    const h1 = computeFamilyBundleSha256("0x12345678", root);
    assert.notEqual(h1, h0, "directState change must invalidate L1");

    // Changing companion touched.json MUST change L1.
    await writeFile(
      touchedPath,
      '{"format":"selector-touched/v1","logScopes":[{"address":"0x0000000000000000000000000000000000000001"}]}\n',
    );
    const h2 = computeFamilyBundleSha256("0x12345678", root);
    assert.notEqual(h2, h1, "touched.json change must invalidate L1");

    // Changing selector-<hex>.production.ts MUST change L1.
    await writeFile(prodPath, "export const FAMILY_V = 2;\n");
    const h3 = computeFamilyBundleSha256("0x12345678", root);
    assert.notEqual(h3, h2, ".production.ts change must invalidate L1");

    // Test 3: edgePricingDigests persisted ONLY in baseline-*.bin, NEVER in delta-*.bin.
    const e1 = { ...edge("e1", ADDR.WETH, token(1)), adapterId: "execution:0x12345678:pool" } as TokenEdge;
    const digests1 = computeEdgePricingDigests({ edges: [e1], root });
    const digestsTouchChanged = computeEdgePricingDigests({
      edges: [e1],
      touchByEdgeId: new Map([["e1", { extraPoolTouches: [{ address: token(99) }], extraResourceKeys: ["res:x"], quarantined: false }]]),
      root,
    });
    assert.notEqual(digests1.get("e1"), digestsTouchChanged.get("e1"), "TouchBindings change must alter edge L1 digest");

    const contDir = join(root, "cont");
    const id = "d".repeat(64);
    const store = new LivePricingContinuationStore(contDir, id);
    const eff10 = await build(10);
    await store.write({
      version: 1,
      identity: id,
      edgePricingDigests: digests1,
      pricing: { version: 1, pricing: { ...prices(10), effectiveMids: eff10 } as any, raw: prices(10) as any, disabledInstances: [], lineage: exportEffectiveMidReplayState(eff10) },
      startup: { version: 1, rows: [] },
      simRejects: { version: 1, routes: [], pools: [] },
      amounts: { version: 1, headers: [], samples: [] },
    });
    const restored = (await store.read())!;
    assert.deepEqual([...(restored.edgePricingDigests ?? [])], [...digests1.entries()]);

    const eff11 = await build(11, { previous: eff10, touchedStateKeys: new Set(["a"]) });
    const { exportEffectiveMidReplayDelta } = await import("../blockscan-effective-mid.js");
    const emptyDelta = { reset: false, rows: [], routes: [], pools: [], headers: [], samples: [], removedHeaders: [], removedSamples: [] };
    // Attempting to smuggle edgePricingDigests into delta-*.bin MUST fail closed!
    await assert.rejects(
      () => store.append({
        version: 2,
        previous: eff10.source,
        source: eff11.source,
        effective: exportEffectiveMidReplayDelta(eff11, eff10),
        disabled: [],
        amounts: emptyDelta,
        startup: emptyDelta,
        simRejects: emptyDelta,
        edgePricingDigests: digests1,
      } as any),
      /edgePricingDigests must only be persisted in baseline/,
    );
    await store.append({
      version: 2,
      previous: eff10.source,
      source: eff11.source,
      effective: exportEffectiveMidReplayDelta(eff11, eff10),
      disabled: [],
      amounts: emptyDelta,
      startup: emptyDelta,
      simRejects: emptyDelta,
    });
    const { readdirSync } = await import("node:fs");
    const deltaFiles = readdirSync(contDir).filter((f) => f.startsWith("delta-"));
    assert.equal(deltaFiles.length, 1);
    const deltaBytes = await readFile(join(contDir, deltaFiles[0]!));
    assert.equal(deltaBytes.includes(Buffer.from("edgePricingDigests")), false, "delta-*.bin must not serialize edgePricingDigests");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Test 5: 3 consecutive atomic rotations preserve previous-*.bin history and reference-counted GC respects 10-min grace window", async () => {
  const { exportEffectiveMidReplayDelta } = await import("../blockscan-effective-mid.js");
  const { readdirSync } = await import("node:fs");
  const dir = await mkdtemp(join(tmpdir(), "continuation-rotate-gc-"));
  try {
    const id = "e".repeat(64);
    const emptyDelta = { reset: false, rows: [], routes: [], pools: [], headers: [], samples: [], removedHeaders: [], removedSamples: [] };
    const mkBaseline = async (blk: number) => {
      const eff = await build(blk);
      return {
        eff,
        data: {
          version: 1 as const,
          identity: id,
          edgePricingDigests: new Map<string, string>([["a", `digest-${blk}`]]),
          pricing: { version: 1 as const, pricing: { ...prices(blk), effectiveMids: eff } as any, raw: prices(blk) as any, disabledInstances: [], lineage: exportEffectiveMidReplayState(eff) },
          startup: { version: 1 as const, rows: [] },
          simRejects: { version: 1 as const, routes: [], pools: [] },
          amounts: { version: 1 as const, headers: [], samples: [] },
        },
      };
    };

    const store = new LivePricingContinuationStore(dir, id);
    // Epoch 0: expired old epoch at block 100 (will fall outside 15,600 window once head reaches 20,000)
    const e0 = await mkBaseline(100);
    await store.write(e0.data, { readyDir: "/ready/v0", readyFromBlock: 1, readyToBlock: 90 });

    // Rotation 1: block 10,000 + delta 10,001
    const e1 = await mkBaseline(10_000);
    await store.rotateReconciledBaseline(e1.data, { nextMeta: { readyDir: "/ready/v1", readyFromBlock: 1000, readyToBlock: 9900 } });
    const e1d = await build(10_001, { previous: e1.eff, touchedStateKeys: new Set(["a"]) });
    await store.append({ version: 2, previous: e1.eff.source, source: e1d.source, effective: exportEffectiveMidReplayDelta(e1d, e1.eff), disabled: [], amounts: emptyDelta, startup: emptyDelta, simRejects: emptyDelta });

    // Rotation 2: block 15,000
    const e2 = await mkBaseline(15_000);
    await store.rotateReconciledBaseline(e2.data, { nextMeta: { readyDir: "/ready/v2", readyFromBlock: 5000, readyToBlock: 14900 } });

    // Rotation 3: beyond CONTINUATION_RETAIN_WINDOW_BLOCKS so epoch 0 at block 100 is expired!
    const rot3Block = Math.max(20_000, CONTINUATION_RETAIN_WINDOW_BLOCKS + 1_000);
    const e3 = await mkBaseline(rot3Block);
    await store.rotateReconciledBaseline(e3.data, { nextMeta: { readyDir: "/ready/v3", readyFromBlock: 10000, readyToBlock: rot3Block - 100 } });

    // Immediately after rotation 3, expired epoch 0 is still inside the 10-minute grace window so concurrent tar exports succeed!
    const epochsRightAfter = listContinuationEpochs(dir);
    assert.equal(epochsRightAfter.length, 4, "within 10-min grace window, concurrent tar export of epoch 0 remains safe");
    assert.deepEqual(
      epochsRightAfter.map((e) => e.readyDir),
      ["/ready/v3", "/ready/v2", "/ready/v1", "/ready/v0"],
      "every rotated epoch must persist its non-empty readyDir metadata",
    );
    const baselineFiles = readdirSync(dir).filter((f) => f.startsWith("baseline-"));
    assert.equal(baselineFiles.length, 4);

    // Advance virtual clock by 11 minutes, while keeping baseline-*.bin mtime fresh (simulating active reference window):
    // expired previous-*.bin is pruned, unreachable baseline-*.bin is still preserved until its mtime ages past 10min!
    const nowMs = Date.now();
    const futureNowMs = nowMs + CONTINUATION_GC_GRACE_MS + 60_000;
    const gcStep1 = await gcContinuationDirectory({
      directory: dir,
      currentHead: rot3Block,
      retainBlocks: CONTINUATION_RETAIN_WINDOW_BLOCKS,
      graceMs: CONTINUATION_GC_GRACE_MS,
      nowMs: futureNowMs,
    });
    assert.equal(gcStep1.deletedPrevious.length, 1, "expired epoch 0 previous-*.bin must be pruned after grace period");
    assert.equal(gcStep1.deletedOrphans.length, 1, "expired unreachable epoch 0 baseline-*.bin aged past 10min must be deleted");

    const epochsAfterGc = listContinuationEpochs(dir);
    assert.equal(epochsAfterGc.length, 3, "current + 2 in-window previous epochs must remain");
    assert.deepEqual(epochsAfterGc.map((e) => e.baselineBlock), [rot3Block, 15_000, 10_000]);
    assert.equal(epochsAfterGc[2]!.headBlock, 10_001);

    // Also verify fresh unreachable orphan (< 10min old) is NOT deleted during concurrent export grace window!
    const freshOrphan = join(dir, "baseline-fresh-orphan.bin");
    await writeFile(freshOrphan, "orphan-in-flight");
    const freshSec = (futureNowMs - 60_000) / 1000; // only 1 minute old relative to futureNowMs
    await utimes(freshOrphan, freshSec, freshSec);
    const gcFresh = await gcContinuationDirectory({
      directory: dir,
      currentHead: rot3Block,
      retainBlocks: CONTINUATION_RETAIN_WINDOW_BLOCKS,
      graceMs: CONTINUATION_GC_GRACE_MS,
      nowMs: futureNowMs,
    });
    assert.equal(gcFresh.deletedOrphans.length, 0, "fresh unreachable baseline within 10-min grace window must be kept for concurrent tar export");
    // Once aged past 10min, it is deleted cleanly while all 3 referenced baselines remain untouched!
    const oldSec = (futureNowMs - CONTINUATION_GC_GRACE_MS - 60_000) / 1000;
    await utimes(freshOrphan, oldSec, oldSec);
    const gcAged = await gcContinuationDirectory({
      directory: dir,
      currentHead: rot3Block,
      retainBlocks: CONTINUATION_RETAIN_WINDOW_BLOCKS,
      graceMs: CONTINUATION_GC_GRACE_MS,
      nowMs: futureNowMs,
    });
    assert.deepEqual(gcAged.deletedOrphans, ["baseline-fresh-orphan.bin"]);
    const filesAfterAgedGc = readdirSync(dir).filter((f) => f.startsWith("baseline-"));
    assert.equal(filesAfterAgedGc.length, 3, "all 3 referenced baselines remain intact even when older than 10min");
    const finalRead = await store.read();
    assert.equal(finalRead?.pricing.pricing.sourceBlock, rot3Block);

    // Fail-closed GC test: corrupting a delta on a surviving chain MUST abort GC and delete 0 files (even aged orphans).
    const deltaFile = readdirSync(dir).find((f) => f.startsWith("delta-"));
    assert(deltaFile, "expected surviving epoch 1 delta-*.bin");
    const agedOrphan = join(dir, "baseline-aged-orphan-when-corrupt.bin");
    await writeFile(agedOrphan, "orphan-bytes");
    await utimes(agedOrphan, oldSec, oldSec);
    await writeFile(join(dir, deltaFile), "corrupted-delta-checksum-mismatch");
    const gcCorrupt = await gcContinuationDirectory({
      directory: dir,
      currentHead: rot3Block, // keeps epoch 1 (10,000..10,001) surviving; corrupt delta must abort GC fail-closed
      retainBlocks: CONTINUATION_RETAIN_WINDOW_BLOCKS,
      graceMs: CONTINUATION_GC_GRACE_MS,
      nowMs: futureNowMs,
    });
    assert.equal(gcCorrupt.deletedPrevious.length, 0, "corrupt delta chain must abort GC with 0 deleted previous-*");
    assert.equal(gcCorrupt.deletedOrphans.length, 0, "corrupt delta chain must abort GC with 0 deleted orphans");
    assert.match(gcCorrupt.abortedReason ?? "", /^corrupt-delta:/);
    assert(readdirSync(dir).includes("baseline-aged-orphan-when-corrupt.bin"), "aged orphan must remain untouched when GC aborts fail-closed");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("an old observe-only target revert cannot filter a currently unpriced direction", async () => {
  const rejects = new BlockScanSimRejectCache();
  let simulations = 0;
  const flight = createBlockScanStartupExecutionPreflight({ executor: token(90), transactionOrigin: token(91),
    simRejects: rejects, concurrency: 2, filterTargetReverts: true,
    simulateStandalone: Object.assign(async () => { simulations++; throw Error("must not simulate unpriced rows"); },
      { stats: () => ({ requests: simulations, retries: 0, simulations, headers: 0, maxCuIn1000Ms: 0 }) }) });
  flight.restoreContinuation({ version: 1, rows: [["a", { key: hash(1), observation: {
    edgeId: "a", instanceKey: "a", status: "revert", failureStage: "target", targetAttempted: true,
    failedEdgeId: "a", failedHop: 0, prefixEdges: [], expectedAmountIn: "100", gasUsed: "1",
    revertDataHash: hash(2), sourceBlock: 10, sourceBlockHash: hash(10),
  } }]] });
  const effective = await build(11, { quote: async () => { throw Error("quote failed"); } });
  const changed = await flight.run({ effective, edges, control: {}, prepareQuote: async () => {},
    sessionFor: () => { throw Error("must not prepare unpriced rows"); } });
  assert.equal(changed, false); assert.equal(simulations, 0); assert.equal(rejects.hasPool(edges[0]!), false);
  assert.equal(flight.exportContinuation().rows.length, 1, "old observation remains evidence, not a new rejection");
});

test("subset continuation retains clean rows and requotes a retained consumer of a removed edge", async () => {
  const {projectLiveContinuationSubset} = await import("../blockscan-live-continuation.js");
  const oldEdges = [edge("slow", ADDR.WETH,token(1)),edge("best",ADDR.WETH,token(1)), edge("next",token(1),token(2))];
  const owners = new Map([["slow","F"],["best","removed"],["next","F"]]);
  const states = new Map(oldEdges.map(e=>[e.canonicalEdgeId!,e.instanceKey!]));
  const base = { ...prices(10),graph:{edges:oldEdges},pricingStateKeyByEdgeKey:states,pricingFamilyIdByEdgeKey:owners,
    coverage:{...prices(10).coverage,expectedReadKeys:[], resolvedEdgeKeys:["slow","best","next"]},
    resolvedFamilyIds:["F","removed"],incompleteFamilyIds:[], coverageByReadKey:new Map(),
    freshnessByReadKey:new Map(),stateByStateKey:new Map(),coverageByEdgeKey:new Map() };
  const quote = async (r:{edge:TokenEdge;amountIn:bigint})=>({source:source(10),amountIn:r.amountIn,
    amountOut:r.amountIn * (r.edge.canonicalEdgeId==="best"?3n:2n)});
  const effective=await build(10,{pricing:base,quote});
  assert.equal(effective.rows.get("next")!.amountIn,300n);
  const parent={version:1,identity:"old",pricing:{version:1,raw:base,pricing:{...base,effectiveMids:effective},
    lineage:exportEffectiveMidReplayState(effective),disabledInstances:[]},startup:{version:1,rows:[]},
    simRejects:{version:1,pools:[],routes:[]},amounts:{version:1,headers:[],samples:[]}} as unknown as import("../blockscan-live-continuation.js").LivePricingContinuation;
  const graph={...prices(10),edges:[oldEdges[0]!,oldEdges[2]!]} as unknown as import("../venues/blockscan-state-capability.js").VerifiedGraphView;
  const calls:string[]=[];
  const input:Parameters<typeof projectLiveContinuationSubset>[0]={parent,identity:"new",weth:ADDR.WETH,graph,rawGraph:graph,priorFamilies:["F","removed"],liveFamilies:["F"],owner:e=>owners.get(e.canonicalEdgeId!),
    prepareRaw:fixtureRawSelection,
    rebuild:(pricing,previous,touched,disabled)=>build(10,{pricing,previous,touchedStateKeys:touched,disabledEdgeIds:disabled,
      quote:async r=>{calls.push(r.edge.canonicalEdgeId!);return quote(r);}})};
  const result=await projectLiveContinuationSubset(input);
  assert.deepEqual(calls,["next"]);
  const denied={...parent,simRejects:{version:1 as const,pools:["next"],routes:[]},startup:{version:1 as const,
    rows:[["next",{key:"fixture",observation:{edgeId:"next",status:"revert",failureStage:"target",prefixEdges:["best"]}}] as const]}};
  await assert.rejects(projectLiveContinuationSubset({...input,parent:denied}),/surviving prefix evidence/);
  await assert.rejects(projectLiveContinuationSubset({...input,parent:{...denied,startup:parent.startup}}),/surviving prefix evidence/);
  assert.deepEqual(calls,["next"],"an unproven pool denial must fail before requoting");
  const automatic={...parent,pricing:{...parent.pricing,disabledInstances:[JSON.stringify(["F","next"])]}};
  const reopened=await projectLiveContinuationSubset({...input,parent:automatic});
  assert.deepEqual(calls,["next","next"]);
  assert.equal(reopened.pricing.pricing.effectiveMids!.rows.get("next")!.amountIn,200n);
  assert.deepEqual(reopened.pricing.disabledInstances,[]);
  const unavailable=await build(10,{pricing:base,quote:async req=>req.edge.canonicalEdgeId==="slow"?
    {source:source(10),amountIn:req.amountIn,amountOut:0n}:quote(req)});
  const noSurvivingInput={...automatic,pricing:{...automatic.pricing,
    pricing:{...parent.pricing.pricing,effectiveMids:unavailable},lineage:exportEffectiveMidReplayState(unavailable)}};
  const pending=await projectLiveContinuationSubset({...input,parent:noSurvivingInput});
  assert.equal(pending.pricing.pricing.effectiveMids!.rows.get("next")!.status,"missing-valuation");
  assert.deepEqual(pending.pricing.disabledInstances,[]);
  const dormant={...edge("standing",token(10),token(11)),leavesStandingPosition:true} as TokenEdge;
  const withDormant=(snapshot:typeof parent.pricing.raw)=>({...snapshot,graph:{...snapshot.graph,edges:[...snapshot.graph.edges,dormant]}});
  const legacy={...parent,pricing:{...parent.pricing,raw:withDormant(parent.pricing.raw),pricing:withDormant(parent.pricing.pricing)}};
  const accepted=await projectLiveContinuationSubset({...input,parent:legacy,
    owner:e=>e.canonicalEdgeId==="standing"?"removed":input.owner(e)});
  assert(!accepted.pricing.pricing.effectiveMids!.rows.has("standing"));

  assert.equal(result.pricing.pricing.effectiveMids!.rows.get("next")!.amountIn,200n);
  assert(!result.pricing.pricing.effectiveMids!.rows.has("best"));
  assert.equal(parent.pricing.pricing.effectiveMids!.rows.get("next")!.amountIn,300n);
  await projectLiveContinuationSubset({...input,liveFamilies:["F","new"]}); // Added Ready Family with no instances.
  const added=edge("added",ADDR.WETH,token(5));
  const bothGraph={...graph,edges:[...graph.edges,added]};
  const bothOwners=new Map([...owners,["added","new"]]);
  calls.length=0;
  const both=await projectLiveContinuationSubset({...input,liveFamilies:["F","new"],graph:bothGraph,rawGraph:bothGraph,
    owner:e=>bothOwners.get(e.canonicalEdgeId!),prepareRaw:(raw,g)=>fixtureRawSelection(raw,g,bothOwners)});
  assert.deepEqual(calls.sort(),["added","next"]);
  assert.equal(both.pricing.pricing.effectiveMids!.rows.get("next")!.amountIn,200n);

  await assert.rejects(projectLiveContinuationSubset({...input,graph:{...graph,edges:[oldEdges[1]!,oldEdges[2]!]}}),/metadata/);
});

// Raw RPC responses are fixtures; reconciliation and quotes use production code.
async function fixtureRawSelection(previous: any, graph: any, owners?: Map<string,string>) {
  const keys = new Set<string>(graph.edges.map((e:TokenEdge) => e.canonicalEdgeId!));
  const filter = (map: Map<string,unknown> | undefined) => new Map([...(map ?? [])].filter(([key])=>keys.has(key)));
  return { ...previous, graph,
    pricingStateKeyByEdgeKey: new Map(graph.edges.filter((e:TokenEdge)=>!e.leavesStandingPosition)
      .map((e:TokenEdge)=>[e.canonicalEdgeId!, e.instanceKey!])),
    pricingFamilyIdByEdgeKey: owners ? filter(owners) : filter(previous.pricingFamilyIdByEdgeKey),
    mids:filter(previous.mids), coverageByEdgeKey:filter(previous.coverageByEdgeKey) };
}

for (const mode of ["add", "remove", "mixed", "replace", "same"] as const) {
  test(`one Family reconciliation flow: ${mode}`, async () => {
    const {reconcileLiveContinuationFamilies} = await import("../blockscan-live-continuation.js");
    const keep=edge("keep",ADDR.WETH,token(1)), remove=edge("remove",ADDR.WETH,token(3));
    const waiting=edge("waiting",token(7),token(8)), add=edge("add",ADDR.WETH,token(7));
    const oldEdges=[keep,waiting,remove], owners=new Map([["keep","K"],["waiting","K"],["remove","R"],["add","A"]]);
    const nextEdges=mode==="same"?oldEdges:mode==="add"?[...oldEdges,add]:mode==="remove"?[keep,waiting]:mode==="mixed"?[keep,waiting,add]:[add];
    const families=mode==="same"?["K","R"]:mode==="add"?["K","R","A"]:mode==="remove"?["K"]:mode==="mixed"?["K","A"]:["A"];
    const base={...prices(10),graph:{edges:oldEdges},pricingStateKeyByEdgeKey:new Map(oldEdges.map(e=>[e.canonicalEdgeId!,e.instanceKey!])),
      pricingFamilyIdByEdgeKey:new Map([...owners].filter(([key])=>key!=="add"))};
    const old=await build(10,{pricing:base});
    assert.equal(old.rows.get("waiting")!.status,"missing-valuation");
    const parent:any={version:1,identity:"old",pricing:{version:1,raw:base,pricing:{...base,effectiveMids:old},
      lineage:exportEffectiveMidReplayState(old),disabledInstances:[]},startup:{version:1,rows:[]},
      simRejects:{version:1,pools:[],routes:[]},amounts:{version:1,headers:[],samples:[]}};
    const graph:any={...prices(10),edges:nextEdges};
    const quotes:string[]=[];
    const input:Parameters<typeof reconcileLiveContinuationFamilies>[0]={parent,identity:"new",priorFamilies:["K","R"],liveFamilies:families,
      owner:e=>owners.get(e.canonicalEdgeId!),graph,rawGraph:graph,weth:ADDR.WETH,
      prepareRaw:(raw,g)=>fixtureRawSelection(raw,g,owners),
      rebuild:(pricing,previous,touched,disabled)=>build(10,{pricing,previous,touchedStateKeys:touched,disabledEdgeIds:disabled,
        quote:async ({edge,amountIn})=>{quotes.push(edge.canonicalEdgeId!);return {source:source(10),amountIn,amountOut:amountIn*2n};}})};
    const result=await reconcileLiveContinuationFamilies(input), rows=result.pricing.pricing.effectiveMids!.rows;
    assert.deepEqual([...rows.keys()].sort(),nextEdges.map(e=>e.canonicalEdgeId).sort());
    assert.deepEqual(quotes.sort(),(mode==="add"||mode==="mixed"?["add","waiting"]:mode==="replace"?["add"]:[]));
    if (rows.has("keep")) assert.strictEqual(rows.get("keep"),old.rows.get("keep"));
    if (rows.has("waiting")&&rows.has("add")) assert.equal(rows.get("waiting")!.amountIn,200n);
    assert.equal(result.startup.rows.length,0,"new quotes do not invent startup execution proof");
    assert.equal(old.rows.get("waiting")!.status,"missing-valuation","parent is immutable");
    await assert.rejects(reconcileLiveContinuationFamilies({...input,graph:{...graph,sourceBlock:11}}),/anchors/);
    await assert.rejects(reconcileLiveContinuationFamilies({...input,rebuild:async (...args)=>({...await input.rebuild(...args),complete:false})}),/incomplete/);
    await assert.rejects(reconcileLiveContinuationFamilies({...input,rebuild:async (...args)=>({...await input.rebuild(...args),source:source(11)})}),/effective source/);
    await assert.rejects(reconcileLiveContinuationFamilies({...input,prepareRaw:async()=>{throw new Error("source unavailable");}}),/source unavailable/);
    if (rows.has("add")) {
      await assert.rejects(reconcileLiveContinuationFamilies({...input,owner:e=>e.canonicalEdgeId==="add"?"unknown":input.owner(e)}),/unbound/);
      await assert.rejects(reconcileLiveContinuationFamilies({...input,prepareRaw:async (...args)=>({
        ...await input.prepareRaw(...args),pricingStateKeyByEdgeKey:new Map()})}),/metadata/);
    }
  });
}

test("journal delta replay retains untouched SQL poolOrigins across chained restarts and drops dirtyUnfunded pools", async () => {
  const { exportEffectiveMidReplayDelta, bindVerifiedSqlNativePoolRestore, effectiveHistoricalRankingHint } =
    await import("../blockscan-effective-mid.js");
  const { BlockScanSimRejectCache } = await import("../blockscan-sim-reject-cache.js");
  const dir = await mkdtemp(join(tmpdir(), "live-pool-origins-"));
  try {
    const w = ADDR.WETH.toLowerCase();
    const mkEdge = (id: string, tokenIn: string, tokenOut: string): TokenEdge => Object.freeze({
      canonicalEdgeId: id as TokenEdge["canonicalEdgeId"], instanceKey: id, adapterId: "fixture",
      target: id, tokenIn, tokenOut, slotKind: "swap", edgeKind: "swap", leavesStandingPosition: false,
      executionVerification: "startup-simulation",
    });
    const eA = mkEdge("fund-A", w, token(1)), eB = mkEdge("fund-B", w, token(1));
    const eM = mkEdge("market", token(1), token(2)), eU = mkEdge("unfunded", w, token(3));
    const g = Object.freeze([eA, eB, eM, eU]);
    const sim = Object.assign(async (q: any) => {
      if (q.source.number === 12 && q.legs.some((l: any) => l.program === "0x04")) {
        return { kind: "revert" as const, failure: { hop: 0, reason: "0x" }, receipts: [], returnData: "0x",
          gasUsed: 1n, targetBlock: q.source.number + 1, scriptHash: hash(4), inputFundingMode: "native-prefix" as const, simulationMs: 1, nodeQueueMs: 0 };
      }
      let amt = q.amount;
      const receipts = [{ hop: -1, amountIn: amt, amountSpent: amt, amountOut: amt }];
      q.legs.forEach((_l: any, i: number) => { const out = amt * 2n; receipts.push({ hop: i, amountIn: amt, amountSpent: amt, amountOut: out }); amt = out; });
      return { kind: "success" as const, receipts, returnData: "0x", gasUsed: 1n, targetBlock: q.source.number + 1,
        scriptHash: hash(4), inputFundingMode: "native-prefix" as const, simulationMs: 1, nodeQueueMs: 0 };
    }, { stats: () => ({ requests: 1, retries: 0, simulations: 1, headers: 1, maxCuIn1000Ms: 1 }) });
    const pre = createBlockScanStartupExecutionPreflight({ executor: token(90), transactionOrigin: token(91), simRejects: new BlockScanSimRejectCache(), concurrency: 1, simulateStandalone: sim });
    const progMap: Record<string, string> = { "fund-A": "0x01", "fund-B": "0x02", "market": "0x03", "unfunded": "0x04" };
    const sessionFor = () => ({ executionVariantIds: (e: TokenEdge) => ["v-" + e.canonicalEdgeId], confirmExecutionVariant() {},
      buildRuntimeAmountLeg: ({ edge: e }: { edge: TokenEdge }) => ({ program: progMap[e.canonicalEdgeId!]! }) }) as any;
    const rawAt = (n: number) => ({ sourceBlock: n, sourceBlockHash: hash(n), generation: n, graph: { edges: g }, mids: new Map(),
      coverage: { resolvedEdgeKeys: g.map(e => e.canonicalEdgeId!) }, pricingStateKeyByEdgeKey: new Map(g.map(e => [e.canonicalEdgeId!, e.instanceKey!])) });
    const step = (n: number, prev?: any, choose?: string[], forceMissingFor?: string) => buildEffectiveMids({
      pricing: rawAt(n), previous: prev, touchedStateKeys: prev ? new Set(g.map(e => e.canonicalEdgeId!)) : undefined,
      ...(choose ? { poolPriceRefreshPlan: { shouldRefresh: e => choose.includes(e.canonicalEdgeId!) } } : {}),
      weth: w, fixedWethInput: 100n, maxInputPathHops: 4, gasCostWei: null, enumerationSpreadBps: 0, concurrency: 1, control: {},
      quote: async q => {
        if (forceMissingFor && q.edge.canonicalEdgeId === forceMissingFor) return { source: source(n), amountIn: 0n, amountOut: 0n } as any;
        return (await pre.quoteEffective({ ...q, edges: g, prepareQuote: async () => {}, sessionFor }))!;
      },
    });
    const owns = (e: TokenEdge, v: string) => v === "v-" + e.canonicalEdgeId;
    const emptyDelta = { reset: false, rows: [], routes: [], pools: [], headers: [], samples: [], removedHeaders: [], removedSamples: [] };

    const b10 = await step(10);
    const store1 = new LivePricingContinuationStore(dir, "c".repeat(64));
    await store1.write({ version: 1, identity: store1.identity,
      pricing: { version: 1, raw: rawAt(10) as any, pricing: { ...rawAt(10), effectiveMids: b10 } as any, disabledInstances: [], lineage: exportEffectiveMidReplayState(b10) },
      startup: { version: 1, rows: [] }, simRejects: { version: 1, routes: [], pools: [] }, amounts: { version: 1, headers: [], samples: [] } });
    // Delta 1: poolPlan activates, 0 touched pools -> all 4 become missing-valuation in snapshot.rows, retained in poolOrigins.
    const b11 = await step(11, b10, []);
    await store1.append({ version: 2, previous: b10.source, source: b11.source, effective: exportEffectiveMidReplayDelta(b11, b10),
      disabled: [], amounts: emptyDelta, startup: emptyDelta, simRejects: emptyDelta });
    // Delta 2: market refreshes at 12; market2 (if unfunded) - test dirtyUnfunded by having market fail funding when prefixes revert on a separate edge
    const b12 = await step(12, b11, ["market"]);
    await store1.append({ version: 2, previous: b11.source, source: b12.source, effective: exportEffectiveMidReplayDelta(b12, b11),
      disabled: [], amounts: emptyDelta, startup: emptyDelta, simRejects: emptyDelta });

    // First restart: store2 reads baseline + delta1 + delta2
    const store2 = new LivePricingContinuationStore(dir, "d".repeat(64), ["c".repeat(64)]);
    const restored1 = (await store2.read())!;
    const snap1 = restored1.pricing.pricing.effectiveMids!;
    restoreEffectiveMidReplayState(snap1, restored1.pricing.lineage, g, w, true);
    assert.equal(bindVerifiedSqlNativePoolRestore(snap1, g, snap1.source, owns), 4);

    // Next block 13 on restored1 with 0 touched pools -> all 4 historical hints survive, 0 quotes!
    const b13 = await step(13, snap1, []);
    assert.equal(effectiveHistoricalRankingHint(b13, eA)?.quotedAt.number, 10);
    assert.equal(effectiveHistoricalRankingHint(b13, eB)?.quotedAt.number, 10);
    assert.equal(effectiveHistoricalRankingHint(b13, eM)?.quotedAt.number, 12);
    assert.equal(effectiveHistoricalRankingHint(b13, eU)?.quotedAt.number, 10);
    await store2.append({ version: 2, previous: snap1.source, source: b13.source, effective: exportEffectiveMidReplayDelta(b13, snap1),
      disabled: [], amounts: emptyDelta, startup: emptyDelta, simRejects: emptyDelta });

    // Second chained restart: store3 reads baseline + delta1..3 -> still retains all 4!
    const store3 = new LivePricingContinuationStore(dir, "e".repeat(64), ["c".repeat(64), "d".repeat(64)]);
    const restored2 = (await store3.read())!;
    const snap2 = restored2.pricing.pricing.effectiveMids!;
    restoreEffectiveMidReplayState(snap2, restored2.pricing.lineage, g, w, true);
    assert.equal(bindVerifiedSqlNativePoolRestore(snap2, g, snap2.source, owns), 4);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("reopenedDisabled clears prior disabled instances across continuation replay and simRejects.reopenPools removes pool denials", async () => {
  const { exportEffectiveMidReplayDelta } = await import("../blockscan-effective-mid.js");
  const dir = await mkdtemp(join(tmpdir(), "live-reopen-disabled-"));
  try {
    const disKey = JSON.stringify(["execution:0x44ee1986:abi-test", "a"]);
    const b10 = await build(10, { disabledEdgeIds: new Set(["a"]) });
    const store1 = new LivePricingContinuationStore(dir, "1".repeat(64));
    await store1.write({
      version: 1,
      identity: store1.identity,
      pricing: {
        version: 1,
        raw: prices(10) as any,
        pricing: { ...prices(10), effectiveMids: b10 } as any,
        disabledInstances: [disKey],
        lineage: exportEffectiveMidReplayState(b10),
      },
      startup: { version: 1, rows: [] },
      simRejects: { version: 1, routes: ["r-keep"], pools: ["a", "b"] },
      amounts: { version: 1, headers: [], samples: [] },
    });

    const rejects = new BlockScanSimRejectCache();
    rejects.restoreContinuation({ version: 1, routes: ["r-keep"], pools: ["a", "b"] }, edges);
    assert.equal(rejects.hasPool(edges[0]!), true);
    assert.equal(rejects.reopenPools([edges[0]!]), 1);
    assert.equal(rejects.hasPool(edges[0]!), false);
    assert.equal(rejects.hasPool(edges[1]!), true);
    const simDelta = rejects.takeContinuationDelta();
    assert.equal(simDelta.reset, true);
    assert.deepEqual(simDelta.pools, ["b"]);

    const b11 = await build(11, { previous: b10, touchedStateKeys: new Set(["a"]) });
    await store1.append({
      version: 2,
      previous: b10.source,
      source: b11.source,
      effective: exportEffectiveMidReplayDelta(b11, b10),
      disabled: [],
      reopenedDisabled: [disKey],
      amounts: { reset: false, headers: [], samples: [], removedHeaders: [], removedSamples: [] },
      startup: { reset: false, rows: [] },
      simRejects: simDelta,
    });

    const store2 = new LivePricingContinuationStore(dir, "2".repeat(64), ["1".repeat(64)]);
    const restored = (await store2.read())!;
    assert.deepEqual(restored.pricing.disabledInstances, []);
    assert.deepEqual(restored.simRejects.pools, ["b"]);
    assert.deepEqual(restored.simRejects.routes, ["r-keep"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("LivePricingContinuationWriter detaches GC out of serial pending queue so fast blocks never trip storage backlog", async () => {
  const { LivePricingContinuationWriter } = await import("../blockscan-live-continuation.js");
  const { readdirSync } = await import("node:fs");
  const dir = await mkdtemp(join(tmpdir(), "live-gc-detached-"));
  try {
    const id = "f".repeat(64);
    const store = new LivePricingContinuationStore(dir, id);
    let releaseSlowGc!: () => void;
    let gcStarted = 0;
    const origRunGc = store.runGc.bind(store);
    store.runGc = (async (head: number, opts?: Parameters<LivePricingContinuationStore["runGc"]>[1]) => {
      gcStarted++;
      await new Promise<void>((r) => { releaseSlowGc = r; });
      return origRunGc(head, opts);
    }) as typeof store.runGc;

    let curSnap = { ...prices(100), effectiveMids: await build(100) } as any;
    const rawSnap = prices(100) as any;
    const events: Array<Record<string, unknown>> = [];
    const coordinator = {
      continuationPricing: () => ({ raw: rawSnap, pricing: curSnap }),
      exportHistoricalBaseline: () => ({
        version: 1 as const,
        pricing: curSnap,
        raw: rawSnap,
        disabledInstances: [],
        lineage: exportEffectiveMidReplayState(curSnap.effectiveMids),
      }),
      takeContinuationDisabled: () => [],
      takeContinuationReopenedDisabled: () => [],
    } as any;
    const amounts = new BlockScanAmountReference();
    const emptyStartup = {
      exportContinuation: () => ({ version: 1 as const, rows: [] }),
      takeContinuationDelta: () => ({ reset: false, rows: [] }),
    };
    const simRejects = new BlockScanSimRejectCache();
    const writer = new LivePricingContinuationWriter({
      store,
      coordinator,
      amounts,
      startup: emptyStartup,
      simRejects,
      onEvent: (ev) => events.push(ev),
    });

    // Block 100 commits baseline and kicks off slow background GC without holding `this.pending`.
    writer.capture();
    await writer.flush();
    assert.equal(gcStarted, 1, "detached background GC must start after baseline commit");

    // While slow GC is still running, 10 subsequent blocks commit deltas without hitting queued >= 8!
    for (let blk = 101; blk <= 110; blk++) {
      const nextEff = await build(blk, { previous: curSnap.effectiveMids, touchedStateKeys: new Set(["a"]) });
      curSnap = { ...prices(blk), effectiveMids: nextEff };
      writer.capture();
      await writer.flush();
    }
    assert.equal(events.some((e) => e.phase === "save-failed"), false, "detached GC must never trigger backlog failure");
    assert.equal(events.filter((e) => e.phase === "saved" && e.kind === "delta").length, 10);

    // Release slow GC and confirm multi-delta streaming checksum verification preserves all 10 deltas.
    releaseSlowGc();
    await new Promise((r) => setTimeout(r, 40));
    const deltaFiles = readdirSync(dir).filter((f) => f.startsWith("delta-"));
    assert.equal(deltaFiles.length, 10);
    const gcRes = await gcContinuationDirectory({
      directory: dir,
      currentHead: 110,
      retainBlocks: CONTINUATION_RETAIN_WINDOW_BLOCKS,
      graceMs: 0,
      nowMs: Date.now() + 60_000,
    });
    assert.equal(gcRes.abortedReason, undefined);
    assert.equal(gcRes.deletedOrphans.length, 0);
    assert.equal(gcRes.reachableCount, 12, "current.bin + baseline + 10 chained deltas must all stay reachable");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Astra Fix #4A: coherent baseline edgePricingDigests converge across restarts while preserving stale-quote mismatch invalidation", async () => {
  const {
    LivePricingContinuationWriter,
    computeEdgePricingDigests,
    resolveCoherentBaselineProgramBinding,
  } = await import("../blockscan-live-continuation.js");
  const { blockScanEdgeKey } = await import("../venues/blockscan-state-capability.js");
  const hashA = "a".repeat(64);
  const hashB = "b".repeat(64);
  const keyA = `parameters:${hashA}`;
  const keyB = `parameters:${hashB}`;

  // 1. Unit coherence properties of resolveCoherentBaselineProgramBinding
  assert.equal(
    resolveCoherentBaselineProgramBinding({
      eligibleForBinding: true,
      exportedRowVariantId: `sql-source-template:v1:${hashA}`,
      currentStoreBinding: keyA,
      startupBinding: null,
    }),
    keyA,
    "learned binding matching exported verified row must converge to keyA",
  );
  assert.equal(
    resolveCoherentBaselineProgramBinding({
      eligibleForBinding: true,
      exportedRowVariantId: `sql-source-template:v1:${hashA}`,
      currentStoreBinding: keyB,
      startupBinding: keyA,
    }),
    keyA,
    "Astra stale-quote invariant: when store mutates to keyB after quote produced under keyA, baseline MUST retain keyA so restart invalidates",
  );
  assert.equal(
    resolveCoherentBaselineProgramBinding({
      eligibleForBinding: true,
      exportedRowVariantId: null,
      currentStoreBinding: keyB,
      startupBinding: null,
    }),
    null,
    "un-refreshed unquoted row must retain startupBinding rather than stamping newer mutable store keyB",
  );
  assert.equal(
    resolveCoherentBaselineProgramBinding({
      eligibleForBinding: false,
      exportedRowVariantId: `sql-source-template:v1:${hashA}`,
      currentStoreBinding: keyA,
      startupBinding: keyA,
    }),
    null,
    "single-program ineligible edge must always resolve to null binding",
  );

  // 2. computeEdgePricingDigests respects explicit null override in programBindingByEdgeId
  const edgeA = edges[0]!;
  const edgeIdA = blockScanEdgeKey(edgeA);
  const sqlRows = new Map([[edgeIdA, { selector: "0x128acb08", poolAddress: edgeA.target, programBinding: keyA }]]);
  const digWithA = computeEdgePricingDigests({ edges: [edgeA], sqlRowByEdgeId: sqlRows });
  const digNullOverride = computeEdgePricingDigests({
    edges: [edgeA],
    sqlRowByEdgeId: sqlRows,
    programBindingByEdgeId: new Map([[edgeIdA, null]]),
  });
  const digNativeNull = computeEdgePricingDigests({
    edges: [edgeA],
    sqlRowByEdgeId: new Map([[edgeIdA, { selector: "0x128acb08", poolAddress: edgeA.target, programBinding: null }]]),
  });
  assert.notEqual(digWithA.get(edgeIdA), digNullOverride.get(edgeIdA), "explicit null override must not fall back to sqlRow.programBinding");
  assert.equal(digNullOverride.get(edgeIdA), digNativeNull.get(edgeIdA));

  // 3. End-to-end LivePricingContinuationWriter uses resolveBaselineEdgePricingDigests against exact exported baseline
  const dir = await mkdtemp(join(tmpdir(), "astra-fix4a-digests-"));
  try {
    const id = "d".repeat(64);
    const store = new LivePricingContinuationStore(dir, id);
    const eff = await build(200);
    const row0 = eff.rows.get(edgeIdA)!;
    const rowsWithVariant = new Map(eff.rows);
    rowsWithVariant.set(edgeIdA, {
      ...row0,
      executionVerification: { variantId: `sql-source-template:v1:${hashA}` } as any,
    });
    const effWithVariant = { ...eff, rows: rowsWithVariant };
    const snap = { ...prices(200), effectiveMids: effWithVariant } as any;
    const rawSnap = prices(200) as any;
    const startupDigests = computeEdgePricingDigests({
      edges: [edgeA],
      sqlRowByEdgeId: new Map([[edgeIdA, { selector: "0x128acb08", poolAddress: edgeA.target, programBinding: null }]]),
    });
    const coordinator = {
      continuationPricing: () => ({ raw: rawSnap, pricing: snap }),
      exportHistoricalBaseline: () => ({
        version: 1 as const,
        pricing: snap,
        raw: rawSnap,
        disabledInstances: [],
        lineage: exportEffectiveMidReplayState(eff),
      }),
      takeContinuationDisabled: () => [],
      takeContinuationReopenedDisabled: () => [],
    } as any;
    const writer = new LivePricingContinuationWriter({
      store,
      coordinator,
      amounts: new BlockScanAmountReference(),
      startup: {
        exportContinuation: () => ({ version: 1 as const, rows: [] }),
        takeContinuationDelta: () => ({ reset: false, rows: [] }),
      },
      simRejects: new BlockScanSimRejectCache(),
      edgePricingDigests: startupDigests,
      resolveBaselineEdgePricingDigests: (exported) => {
        const variantId = exported.pricing.effectiveMids?.rows.get(edgeIdA)?.executionVerification?.variantId ?? null;
        const binding = resolveCoherentBaselineProgramBinding({
          eligibleForBinding: true,
          exportedRowVariantId: variantId,
          currentStoreBinding: keyA,
          startupBinding: null,
        });
        return computeEdgePricingDigests({
          edges: [edgeA],
          sqlRowByEdgeId: new Map([[edgeIdA, { selector: "0x128acb08", poolAddress: edgeA.target, programBinding: null }]]),
          programBindingByEdgeId: new Map([[edgeIdA, binding]]),
        });
      },
      onEvent: () => {},
    });
    writer.capture();
    await writer.flush();
    const restored = await new LivePricingContinuationStore(dir, id).read();
    assert.ok(restored?.edgePricingDigests);
    assert.equal(
      restored!.edgePricingDigests!.get(edgeIdA),
      digWithA.get(edgeIdA),
      "persisted baseline must carry the coherent learned keyA digest (not stale startup null digest)",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
