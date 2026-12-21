import assert from "node:assert/strict";
import test from "node:test";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  BackrunOverlayGraph,
  type NativeJointGraphSession,
} from "../backrun/backrun-overlay-graph.js";
import type { CompetitorTriageRecord } from "../competitor-triage.js";
import type { DfsQuote } from "../detector/blockscan-paired-dfs.js";
import { enumeratePaired } from "../detector/blockscan-paired-enumerator.js";
import {
  computeLossless2PoolCore,
  type TwoPoolCoreEdgeLike,
} from "../detector/lossless-2pool-core.js";
import {
  attributeCompetitorRecordFunnel,
  attributeReplayThreeLayerFunnel,
} from "../live-dryrun-replay-cli.js";
import type { EffectiveMidRow } from "../blockscan-effective-mid.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";

interface LocalTestEdgeSpec {
  readonly edgeId: string;
  readonly poolAddress: string;
  readonly instanceKey?: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly adapterId?: string;
  readonly slotKind?: "swap" | "lend" | "protocol";
  readonly resources?: readonly string[];
  readonly quote?: { readonly amountIn: bigint; readonly amountOut: bigint };
}

function makeLocalPricing(
  specs: readonly LocalTestEdgeSpec[],
  opts: { readonly block?: number; readonly generation?: number; readonly edges?: readonly TokenEdge[] } = {},
): BlockScanStateSnapshot {
  const edges =
    opts.edges ??
    Object.freeze(
      specs.map((spec) => {
        const slotKind = spec.slotKind ?? "swap";
        const protocolAction = slotKind === "protocol" ? ("redeem" as const) : undefined;
        return {
          adapterId: spec.adapterId ?? "test:swap",
          target: spec.poolAddress.toLowerCase(),
          instanceKey: spec.instanceKey ?? spec.poolAddress.toLowerCase(),
          tokenIn: spec.tokenIn.toLowerCase(),
          tokenOut: spec.tokenOut.toLowerCase(),
          canonicalEdgeId: spec.edgeId,
          slotKind,
          ...(protocolAction ? { protocolAction } : {}),
          ...(spec.resources ? { stateResourceKeys: spec.resources } : {}),
          ...deriveEdgeTaxonomy(slotKind, protocolAction),
        } as unknown as TokenEdge;
      }),
    );
  const block = opts.block ?? 26_700_000;
  const hash = `0x${block.toString(16).padStart(64, "0")}`;
  const generation = opts.generation ?? 1;
  const rows = new Map<string, EffectiveMidRow>();
  specs.forEach((spec, idx) => {
    if (!spec.quote) return;
    const edge = edges[idx]!;
    rows.set(spec.edgeId, {
      edgeId: spec.edgeId,
      status: "quoted",
      effectiveMid: Number(spec.quote.amountOut) / Number(spec.quote.amountIn),
      amountIn: spec.quote.amountIn,
      amountOut: spec.quote.amountOut,
      instanceKey: (edge as { instanceKey?: string }).instanceKey ?? edge.target.toLowerCase(),
      tokenIn: edge.tokenIn,
      tokenOut: edge.tokenOut,
    } as EffectiveMidRow);
  });
  return {
    graph: { edges },
    sourceBlock: block,
    sourceBlockHash: hash,
    generation,
    effectiveMids: {
      source: { number: block, hash, generation },
      reference: "default",
      referenceWethInput: 1n,
      complete: true,
      wallMs: 0,
      rows,
    },
  } as unknown as BlockScanStateSnapshot;
}

const E18 = 10n ** 18n;
const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();
const addr = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;

test("C3 lossless 2-pool-core: peels multi-step 1-pool dead-ends while preserving LP mint/burn splits and input immutability", () => {
  const mid = addr(0x401);
  const edges: readonly TwoPoolCoreEdgeLike[] = Object.freeze([
    Object.freeze({ id: "mint", tokenIn: WETH.toUpperCase(), tokenOut: mid, resources: Object.freeze(["lp#lp-mint"]) }),
    Object.freeze({ id: "burn", tokenIn: mid.toUpperCase(), tokenOut: WETH, resources: Object.freeze(["lp#lp-burn"]) }),
    Object.freeze({ id: "leaf1", tokenIn: WETH, tokenOut: addr(7100), resources: Object.freeze(["one"]) }),
    Object.freeze({ id: "leaf2", tokenIn: addr(7100), tokenOut: WETH, resources: Object.freeze(["one"]) }),
    Object.freeze({ id: "chain", tokenIn: addr(7100), tokenOut: addr(7200), resources: Object.freeze(["tail"]) }),
    // Self-loop trap on a dead-end vertex must never falsely satisfy degree >= 2
    Object.freeze({ id: "self_trap_in", tokenIn: WETH, tokenOut: addr(7300), resources: Object.freeze(["trap_a"]) }),
    Object.freeze({ id: "self_trap_loop", tokenIn: addr(7300), tokenOut: addr(7300), resources: Object.freeze(["trap_b"]) }),
  ]);

  const core = computeLossless2PoolCore(edges);
  assert.equal(edges.length, 7);
  assert.equal(core.edgesBefore, 7);
  assert.equal(core.edgesAfter, 2);
  assert.equal(core.tokensBefore, 5);
  assert.equal(core.tokensAfter, 2);
  assert.deepEqual([...core.keptEdgeIds].sort(), ["burn", "mint"]);
  assert.deepEqual([...core.keptTokens].sort(), [mid, WETH].sort());
  assert.ok(core.iterations >= 2);

  // Under allowRepeatedPools = true, bidirectional 1-pool leaf1/leaf2 and self-loop survive, while sink 7200 peels.
  const withRepeats = computeLossless2PoolCore(edges, { allowRepeatedPools: true });
  assert.ok(withRepeats.keptEdgeIds.has("leaf1") && withRepeats.keptEdgeIds.has("leaf2"));
  assert.ok(!withRepeats.keptEdgeIds.has("chain"));
});

test("C3 lossless 2-pool-core: multi-resource composite overlap fallback and protocol figure-8 lossless guarantee", () => {
  const lp = addr(0x501);
  const sUsdc = addr(0x502);
  const deadComposite = addr(0x503);

  const edges: TwoPoolCoreEdgeLike[] = [
    // Multi-resource Curve mint [pool#lp-mint, controller] vs burn [pool#lp-burn] -> disjoint sets -> SURVIVES
    { id: "crv:mint", tokenIn: WETH, tokenOut: lp, resources: ["pool#lp-mint", "controller:1"] },
    { id: "crv:burn", tokenIn: lp, tokenOut: USDC, resources: ["pool#lp-burn"] },
    // Protocol figure-8 re-entry: USDC -> sUsdc (vault_dep) -> USDC (vault_red#proto) -> WETH (univ3) -> SURVIVES
    { id: "v:dep", tokenIn: USDC, tokenOut: sUsdc, resources: ["vault_dep"] },
    { id: "v:red", tokenIn: sUsdc, tokenOut: USDC, resources: ["vault_red"] },
    { id: "u3:usdc->weth", tokenIn: USDC, tokenOut: WETH, resources: ["univ3_wu"] },
    // Composite dead-end leaf sharing overlapping resource "shared_vault" on both in and out -> PEELED
    { id: "dead:in", tokenIn: WETH, tokenOut: deadComposite, resources: ["router:a", "shared_vault"] },
    { id: "dead:out", tokenIn: deadComposite, tokenOut: WETH, resources: ["shared_vault", "router:b"] },
  ];

  const core = computeLossless2PoolCore(edges, { allowRepeatedPools: false });
  assert.deepEqual(
    [...core.keptEdgeIds].sort(),
    ["crv:burn", "crv:mint", "u3:usdc->weth", "v:dep", "v:red"],
  );
  assert.equal(core.keptTokens.has(deadComposite), false);
});

test("C3 lossless 2-pool-core: 100% zero-false-negative invariant across embedded cycles + 95k-edge speed", () => {
  // 1. Deterministic pseudo-random graph with planted 2..6-hop simple & figure-8 cycles + 1-pool trees
  let seed = 0x9e3779b9;
  const nextRand = (): number => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };

  const edges: TwoPoolCoreEdgeLike[] = [];
  const plantedCycleEdgeIds: string[][] = [];
  let poolSeq = 1;

  for (let c = 0; c < 25; c++) {
    const hops = 2 + (c % 5); // 2..=6 hops
    const cycTokens = Array.from({ length: hops }, (_, k) =>
      // Every 5th cycle is a figure-8 repeating token 0 midway!
      c % 5 === 4 && k === 2 ? `tok_${c}_0` : `tok_${c}_${k}`,
    );
    const ids: string[] = [];
    for (let k = 0; k < hops; k++) {
      const id = `cyc_${c}_${k}`;
      const res = `pool_${poolSeq++}`;
      edges.push({
        id,
        tokenIn: cycTokens[k]!,
        tokenOut: cycTokens[(k + 1) % hops]!,
        resources: k % 3 === 0 ? [res, `aux_${poolSeq++}`] : [res],
      });
      ids.push(id);
    }
    plantedCycleEdgeIds.push(ids);

    // Attach a 3-level 1-pool tendril tree off `tok_${c}_0`
    let parent = `tok_${c}_0`;
    for (let d = 0; d < 3; d++) {
      const leaf = `tendril_${c}_${d}`;
      const sharedPool = `leaf_pool_${poolSeq++}`;
      edges.push({ id: `t_in_${c}_${d}`, tokenIn: parent, tokenOut: leaf, resources: [sharedPool] });
      edges.push({ id: `t_out_${c}_${d}`, tokenIn: leaf, tokenOut: parent, resources: [sharedPool] });
      parent = leaf;
    }
  }

  const core = computeLossless2PoolCore(edges, { allowRepeatedPools: false });
  for (const cycleIds of plantedCycleEdgeIds) {
    for (const id of cycleIds) {
      assert.ok(core.keptEdgeIds.has(id), `planted cycle edge ${id} must never be pruned`);
    }
  }
  for (let c = 0; c < 25; c++) {
    for (let d = 0; d < 3; d++) {
      assert.equal(core.keptEdgeIds.has(`t_in_${c}_${d}`), false);
      assert.equal(core.keptEdgeIds.has(`t_out_${c}_${d}`), false);
    }
  }

  // 2. Scale benchmark: 95,000 edges (35,000 core + 60,000 1-pool leaf edges)
  const scaleEdges: TwoPoolCoreEdgeLike[] = [];
  const coreHubs = Array.from({ length: 500 }, (_, i) => `hub_${i}`);
  for (let i = 0; i < 35_000; i++) {
    const u = coreHubs[nextRand() % coreHubs.length]!;
    let v = coreHubs[nextRand() % coreHubs.length]!;
    if (u === v) v = coreHubs[(i + 1) % coreHubs.length]!;
    scaleEdges.push({ id: `ce_${i}`, tokenIn: u, tokenOut: v, resources: [`cp_${i % 8_000}`] });
  }
  for (let i = 0; i < 30_000; i++) {
    const hub = coreHubs[i % coreHubs.length]!;
    const leaf = `leaf_${i}`;
    const onePool = `lp_only_${i}`;
    scaleEdges.push({ id: `le_a_${i}`, tokenIn: hub, tokenOut: leaf, resources: [onePool] });
    scaleEdges.push({ id: `le_b_${i}`, tokenIn: leaf, tokenOut: hub, resources: [onePool] });
  }
  const scaleRes = computeLossless2PoolCore(scaleEdges);
  assert.equal(scaleRes.edgesBefore, 95_000);
  assert.equal(scaleRes.edgesAfter, 35_000);
  assert.ok(scaleRes.elapsedMs < 250, `expected fast fixed-point peel on 95k edges, took ${scaleRes.elapsedMs.toFixed(1)}ms`);

  // 3. Astra P0-3 regression: 60,002-edge single-hub WETH star topology (30,000 1-pool leaves all attached to WETH)
  const starEdges: TwoPoolCoreEdgeLike[] = [
    { id: "core_a", tokenIn: WETH, tokenOut: "usdc", resources: ["core_pool_1"] },
    { id: "core_b", tokenIn: "usdc", tokenOut: WETH, resources: ["core_pool_2"] },
  ];
  for (let i = 0; i < 30_000; i++) {
    const leaf = `weth_leaf_${i}`;
    const p = `weth_leaf_pool_${i}`;
    starEdges.push({ id: `ws_a_${i}`, tokenIn: WETH, tokenOut: leaf, resources: [p] });
    starEdges.push({ id: `ws_b_${i}`, tokenIn: leaf, tokenOut: WETH, resources: [p] });
  }
  const starRes = computeLossless2PoolCore(starEdges);
  assert.equal(starRes.edgesBefore, 60_002);
  assert.equal(starRes.edgesAfter, 2);
  assert.ok(starRes.elapsedMs < 120, `expected O(M) WETH star peel < 120ms, took ${starRes.elapsedMs.toFixed(1)}ms`);
});

test("C3 BlockScan enumeratePaired: exposes core reduction stats, prunes dead branches before top-M cap, and leaves input immutable", () => {
  const mid = addr(0x601);
  const mkQuote = (id: string, tokenIn: string, tokenOut: string, resource: string): DfsQuote => ({
    id,
    tokenIn,
    tokenOut,
    instance: resource,
    resources: [resource],
    num: 105n,
    den: 100n,
    value: { num: 105n, den: 100n },
  });
  const quotes: DfsQuote[] = [
    mkQuote("mint", WETH, mid, "lp#lp-mint"),
    mkQuote("burn", mid, WETH, "lp#lp-burn"),
    mkQuote("leaf1", WETH, addr(7100), "one"),
    mkQuote("leaf2", addr(7100), WETH, "one"),
    mkQuote("chain", addr(7100), addr(7200), "tail"),
  ];

  for (const method of ["joint-dfs", "dfs", "layered"] as const) {
    const found: string[] = [];
    const stats = enumeratePaired(
      {
        quotes,
        funding: [WETH],
        signals: [
          { token: mid, buy: "mint", sell: "burn", num: 110n, den: 100n },
          { token: addr(7100), buy: "leaf1", sell: "leaf2", num: 110n, den: 100n },
        ],
        maxHops: 6,
        minSpreadBps: 0,
        prefixPruningEnabled: false,
        allowRepeatedPools: false,
        deadlineAtMs: Date.now() + 5_000,
        onCycle: (path) => {
          found.push(path.map((q) => q.id).join("/"));
        },
      },
      method,
      "typescript",
    );
    assert.deepEqual(found, ["mint/burn"]);
    assert.equal(quotes.length, 5);
    assert.equal(stats.coreQuotesBefore, 5);
    assert.equal(stats.coreQuotesAfter, 2);
    assert.equal(stats.coreTokensBefore, 4);
    assert.equal(stats.coreTokensAfter, 2);
    assert.equal(stats.hopQuotesSelected, 2);
    assert.equal(stats.hopQuotesPruned, 3);
    assert.equal(stats.hopSignalPairsAfterBestPool, 1);
  }
});

test("C3 BackrunOverlayGraph: prunes 1-pool native slots while preserving full valuation, standby wakeups, auto Top-16 hubs, and maxHops<=6 closure envelope", async () => {
  let buildClosureCalls = 0;
  let enumClosureCalls = 0;
  let lastBuiltHubs: number[] = [];

  const mockSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => ({}),
    enumerateWithOverlayAsync: async () => ({ stats: {}, cycles: [] }),
    buildFrozenClosureAsync: async (hubs) => {
      buildClosureCalls++;
      lastBuiltHubs = [...hubs];
      return { baseRevision: 1, hubCount: hubs.length, bucketCount: 2, totalPaths: 4, buildMs: 0.2 };
    },
    buildFrozenClosure: (hubs) => {
      buildClosureCalls++;
      lastBuiltHubs = [...hubs];
      return { baseRevision: 1, hubCount: hubs.length, bucketCount: 2, totalPaths: 4, buildMs: 0.2 };
    },
    enumerateWithFrozenClosureAsync: async () => {
      enumClosureCalls++;
      return { stats: {}, cycles: [{ indices: [0, 2], num: 110n, den: 100n }] };
    },
    enumerateWithFrozenClosure: (_input, onCycle) => {
      enumClosureCalls++;
      onCycle([0, 2], 110n, 100n);
      return {};
    },
  };

  const mid = addr(0x701);
  const leaf = addr(0x7600);
  const poolA = addr(0x8001);
  const poolB = addr(0x8002);
  const poolC = addr(0x8003);
  const quote = { amountIn: E18, amountOut: E18 };

  const baseSpecs = [
    { edgeId: "in", tokenIn: WETH, tokenOut: mid, poolAddress: poolA, quote },
    { edgeId: "reverse", tokenIn: mid, tokenOut: WETH, poolAddress: poolA, quote },
    { edgeId: "standby", tokenIn: mid, tokenOut: WETH, poolAddress: poolB },
    { edgeId: "value", tokenIn: leaf, tokenOut: WETH, poolAddress: poolC, quote },
    { edgeId: "dead", tokenIn: WETH, tokenOut: leaf, poolAddress: poolC, quote },
  ];
  const pub1 = makeLocalPricing(baseSpecs, { block: 200, generation: 1 });

  const g = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
  g.applyPricing(pub1);

  // 1. Auto core hubs promote WETH and mid without manual registerClosureHubTokens, excluding 1-pool leaf!
  assert.deepEqual([...g.getClosureHubTokens()].sort(), [WETH, mid].sort());
  assert.equal(g.valueTokenInWeth(leaf, E18), E18);
  assert.ok(g.getQuote("value") && g.getQuote("dead"));
  assert.equal(g["slotByEdgeId"].has("dead"), false);
  assert.equal(g["slotByEdgeId"].has("value"), false);

  // 2. Standby slot on pool B survives 2-pool-core even while unquoted, wakes up, and hits 6-hop frozen closure!
  assert.equal(g.ensureStandbySlots(["standby", "dead"]), 1);
  assert.equal(g["slotByEdgeId"].has("standby"), true);
  assert.equal(g["slotByEdgeId"].has("dead"), false);

  const out6 = await g.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "standby", amountIn: E18, amountOut: (11n * E18) / 10n }],
    { fundingTokens: [WETH], maxHops: 6, minSpreadBps: 1, requireOverlayEdge: true },
  );
  assert.equal(out6.usedFrozenClosure, true);
  assert.equal(enumClosureCalls, 1);
  assert.equal(lastBuiltHubs.length, 2);
  assert.ok(out6.candidates.some((c) => c.edgeIds.join("/") === "in/standby"));

  // 3. Delta update on 1-pool leaf updates live valuation without allocating native slots or invalidating closure!
  const updatedLeafSpecs = baseSpecs.map((s) =>
    s.edgeId === "value" ? { ...s, quote: { amountIn: E18, amountOut: 2n * E18 } } : s,
  );
  const deltaRes = g.applyPricing(
    makeLocalPricing(updatedLeafSpecs, { block: 201, generation: 2, edges: pub1.graph.edges }),
  );
  assert.equal(deltaRes.mode, "delta");
  assert.equal(g.valueTokenInWeth(leaf, E18), 2n * E18);
  assert.equal(g["slotByEdgeId"].has("value"), false);
  const prevBuilds = buildClosureCalls;
  await g.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "standby", amountIn: E18, amountOut: (11n * E18) / 10n }],
    { fundingTokens: [WETH], maxHops: 6, minSpreadBps: 1, requireOverlayEdge: true },
  );
  assert.equal(buildClosureCalls, prevBuilds, "1-pool leaf delta must not invalidate cached frozen closure");

  // 4. maxHops = 7 (> 6) falls back cleanly to Joint-DFS
  const out7 = await g.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "standby", amountIn: E18, amountOut: (11n * E18) / 10n }],
    { fundingTokens: [WETH], maxHops: 7, minSpreadBps: 1, requireOverlayEdge: true },
  );
  assert.equal(out7.usedFrozenClosure, false);
});

test("C3 Replay 3-layer funnel attribution: distinguishes price-table, 2-pool-core, and frontier stages", () => {
  const tokCore = addr(0x901);
  const tokLeaf = addr(0x902);
  const priceTable = [
    { id: "c1", tokenIn: WETH, tokenOut: tokCore, resources: ["p1"], quoted: true },
    { id: "c2", tokenIn: tokCore, tokenOut: WETH, resources: ["p2"], quoted: true },
    { id: "c2_slow", tokenIn: tokCore, tokenOut: WETH, resources: ["p3"], quoted: true },
    { id: "l1", tokenIn: WETH, tokenOut: tokLeaf, resources: ["p_leaf"], quoted: true },
    { id: "l2", tokenIn: tokLeaf, tokenOut: WETH, resources: ["p_leaf"], quoted: true },
    { id: "unquoted", tokenIn: WETH, tokenOut: tokCore, resources: ["p4"], quoted: false },
  ];
  const frontier = new Set(["c1", "c2"]);

  // Stage 1 miss: unquoted / absent from full price table
  const s1 = attributeReplayThreeLayerFunnel({
    priceTableEdges: priceTable,
    targetEdgeIds: ["c1", "unquoted"],
    frontierEdgeIds: frontier,
  });
  assert.equal(s1.inFullPriceTable, false);
  assert.equal(s1.inLossless2PoolCore, false);
  assert.equal(s1.inEnumerationFrontier, false);
  assert.equal(s1.funnelStage, "NOT_IN_FULL_PRICE_TABLE");

  // Stage 2 miss: quoted in full price table, but pruned by lossless 2-pool-core
  const s2 = attributeReplayThreeLayerFunnel({
    priceTableEdges: priceTable,
    targetEdgeIds: ["l1", "l2"],
    frontierEdgeIds: frontier,
  });
  assert.equal(s2.inFullPriceTable, true);
  assert.equal(s2.inLossless2PoolCore, false);
  assert.equal(s2.inEnumerationFrontier, false);
  assert.equal(s2.funnelStage, "PRUNED_BY_LOSSLESS_2POOL_CORE");

  // Stage 3 miss: survives 2-pool-core, but dropped by top-K / hop frontier cap
  const s3 = attributeReplayThreeLayerFunnel({
    priceTableEdges: priceTable,
    targetEdgeIds: ["c1", "c2_slow"],
    frontierEdgeIds: frontier,
  });
  assert.equal(s3.inFullPriceTable, true);
  assert.equal(s3.inLossless2PoolCore, true);
  assert.equal(s3.inEnumerationFrontier, false);
  assert.equal(s3.funnelStage, "PRUNED_BY_ENUMERATION_FRONTIER");

  // Full pass: inside enumeration frontier
  const s4 = attributeReplayThreeLayerFunnel({
    priceTableEdges: priceTable,
    targetEdgeIds: ["c1", "c2"],
    frontierEdgeIds: frontier,
  });
  assert.equal(s4.inFullPriceTable, true);
  assert.equal(s4.inLossless2PoolCore, true);
  assert.equal(s4.inEnumerationFrontier, true);
  assert.equal(s4.funnelStage, "IN_ENUMERATION_FRONTIER");

  // Competitor triage record attribution helper
  const baseRec = {
    schema: "competitor-triage/v1",
    txHash: `0x${"11".repeat(32)}`,
    blockNumber: 26_700_000,
    txIndex: 1,
    txFrom: addr(1),
    txTo: addr(2),
    strategyKind: "BLOCKSCAN",
    backrunSubkind: null,
    exclusionReason: null,
    exclusionDetail: null,
    victimTxHash: null,
    victimTxIndex: null,
    victimTxTo: null,
    causalMethod: "top-of-block",
    replayTargetBlock: 26_700_000,
    prefixThroughIndex: null,
    prefixTxIndices: null,
    prefixMode: "none",
    ethWethGrossWei: "10000000000000000",
    coinbaseInternalBribeWei: "0",
    gasUsed: "150000",
    baseFeeCostWei: "1000000000000",
    priorityFeeCostWei: "0",
    profitMode: "ETH_WETH",
    cycleClosed: true,
    uncapturedCalls: [],
    legs: [
      { pool: addr(0xaa1), selector: "0x128acb08", tokenIn: WETH, tokenOut: tokCore },
      { pool: addr(0xaa2), selector: "0x128acb08", tokenIn: tokCore, tokenOut: WETH },
    ],
    coverage: {
      routeVerdict: "ALL_COVERED",
      flashAssetSupported: true,
      readyFromBlock: 26_692_800,
      readyToBlock: 26_700_000,
      continuationBaselineBlock: 26_699_998,
      continuationSourceBlock: 26_699_999,
      legs: [
        { pool: addr(0xaa1), selector: "0x128acb08", tokenIn: WETH, tokenOut: tokCore, status: "ADAPTED_QUOTED", matchedEdgeIds: ["c1"] },
        { pool: addr(0xaa2), selector: "0x128acb08", tokenIn: tokCore, tokenOut: WETH, status: "ADAPTED_QUOTED", matchedEdgeIds: ["c2"] },
      ],
    },
  } as unknown as CompetitorTriageRecord;

  const capturedAttr = attributeCompetitorRecordFunnel({
    rec: baseRec,
    coreVerdict: "POSITIVE_EV_CAPTURED",
    replayExecuted: true,
  });
  assert.equal(capturedAttr.funnelStage, "IN_ENUMERATION_FRONTIER");

  const frontierMissAttr = attributeCompetitorRecordFunnel({
    rec: baseRec,
    coreVerdict: "GAP_ENUM_OR_SOLVER",
    replayExecuted: true,
  });
  assert.equal(frontierMissAttr.inFullPriceTable, true);
  assert.equal(frontierMissAttr.inLossless2PoolCore, true);
  assert.equal(frontierMissAttr.inEnumerationFrontier, false);
  assert.equal(frontierMissAttr.funnelStage, "PRUNED_BY_ENUMERATION_FRONTIER");
});
