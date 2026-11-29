import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ADDR } from "../../shared/constants/addresses.js";
import type { AdapterRuntimeSnapshot } from "../adapter-runtime-coordinator.js";
import type {
  BlockScanStateCoverage,
  BlockScanStateSnapshot,
} from "../blockscan-state-coordinator.js";
import {
  scanBlockStateFromResolvedMids,
  blockScanSelectionProvenance,
  type BlockScanCoreConfig,
} from "../detector/blockscan-scanner-core.js";
import { effectiveEnumerationMids } from "../blockscan-effective-mid.js";
import { edgeInstanceKey } from "../venues/route-instance-identity.js";
import {
  assertAtomicBlockScanPricingView,
  assertAtomicBlockScanRuntime,
  detectProductionBlockScanOpportunities,
  type ProductionBlockScanTiming,
} from "../detector/blockscan-scanner-production.js";
import {
  enumerateNMinusOneCoarseCandidates,
  promoteNMinusOneExactCandidates,
} from "../detector/blockscan-nminus1-fallback.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { PoolStateCache } from "../solver/pool-state-cache.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";
import {
  blockScanEdgeKey,
  createVerifiedGraphView,
  exactSetHash,
} from "../venues/blockscan-state-capability.js";
import {
  LegacyConcentratedLiquidityPrecisionUnsupportedError,
  readAnyWarmMid,
  type RouteVenueMid,
} from "../venues/mid-readers.js";

const block = 100;
const blockHash = `0x${"11".repeat(32)}`;
const token = "0x00000000000000000000000000000000000000a1";
const pool1 = "0x00000000000000000000000000000000000000b1";
const pool2 = "0x00000000000000000000000000000000000000b2";
const unit = 10n ** 18n;
const edges = [
  ...venueEdges(pool1),
  ...venueEdges(pool2),
];

const cfg: BlockScanCoreConfig = {
  maxHops: 3,
  minSpreadBps: 0,
  maxCandidates: 20,
  budgetMs: 10_000,
  pricedTokens: new Map([[ADDR.WETH.toLowerCase(), { maxBorrow: 10_000n * unit }]]),
};
const mids = buildMids();
const runtime = buildRuntime(edges, mids);
const runtimeEdges = [...runtime.graph.edges];

const core = scanBlockStateFromResolvedMids({
  edges: runtimeEdges,
  mids: effectiveEnumerationMids(runtime.pricing),
  sourceBlock: block,
  swapTouched: null,
  cfg,
});
const production = detectProductionBlockScanOpportunities({
  runtime,
  swapTouched: null,
  cfg,
});
assert(core.opportunities.length > 0, "fixture must exercise a real opportunity");
const {
  completeness: productionCompleteness,
  incompleteFamilyIds: productionIncompleteFamilies,
  selectionMode: productionSelectionMode,
  forcedSelectionCount: productionForcedSelectionCount,
  ...productionCore
} = production;
assert.equal(productionCompleteness, "complete");
assert.deepEqual(productionIncompleteFamilies, []);
assert.equal(productionSelectionMode, "production");
assert.equal(productionForcedSelectionCount, 0);
// Direct mids are already derived; the production wrapper also reports the
// work that derived them. Keep all semantic output comparisons unchanged.
assert.equal((core.enumeration as any).incremental.derivedRowsVisited, 0);
assert.equal((productionCore.enumeration as any).incremental.derivedRowsVisited, runtimeEdges.length);
assert.deepEqual(
  productionCore,
  { ...core, enumeration: { ...core.enumeration, incremental: {
    ...(core.enumeration as any).incremental,
    derivedRowsVisited: (productionCore.enumeration as any).incremental.derivedRowsVisited,
  } }, selectionProvenance: blockScanSelectionProvenance(core, cfg.maxCandidates) },
  "strict atomic wrapper must preserve the single scanner kernel output",
);
console.log("[blockscan-production-boundary] published effective/current-N kernel equivalence: PASS");

{
  let measured = 0;
  const measurements: ProductionBlockScanTiming[] = [];
  const observed = detectProductionBlockScanOpportunities({
    runtime, swapTouched: null, cfg,
    onTiming: timing => {
      measured++;
      measurements.push(timing);
    },
  });
  assert.equal(measured, 1);
  const timing = measurements[0]!;
  assert.equal(timing.sourceBlock, block);
  assert(timing.pricingValidation !== null && timing.scan !== null);
  assert(timing.totalMs >= 0 && timing.validationMs >= 0 && timing.viewMs >= 0);
  assert.deepEqual(observed, production, "timing must preserve production selection");
  assert.deepEqual(detectProductionBlockScanOpportunities({ runtime, swapTouched: null, cfg,
    onTiming: () => { throw new Error("diagnostic failure"); },
  }), production, "diagnostic failure cannot affect selection");
}
console.log("[blockscan-production-boundary] optional timing preserves selection: PASS");

{
  const effectiveBefore = [...runtime.pricing.effectiveMids!.rows];
  const filtered = detectProductionBlockScanOpportunities({
    runtime, swapTouched: null, cfg, poolRevertExcludedEdge: edge => edge.target.toLowerCase() === pool2,
  });
  assert.equal(filtered.opportunities.length, 0);
  assert.deepEqual([...runtime.pricing.effectiveMids!.rows], effectiveBefore);
  assert.deepEqual(detectProductionBlockScanOpportunities({
    runtime, swapTouched: null, cfg, poolRevertExcludedEdge: () => false,
  }).opportunities, production.opportunities, "empty pool policy preserves production selection");
  const dustPool = "0x00000000000000000000000000000000000000b9";
  const dustEdge: TokenEdge = {
    adapterId: "univ2-swap", target: dustPool, tokenIn: token, tokenOut: ADDR.WETH.toLowerCase(),
    slotKind: "swap", ...deriveEdgeTaxonomy("swap"),
  };
  const dustEdges = [...edges, dustEdge];
  const dustMids = new Map(buildMids());
  dustMids.set(blockScanEdgeKey(dustEdge), { kind: "v2", pool: dustPool, edges: [dustEdge], mid: 10, feeBps: 0, depthProxy: 0 });
  const dustRuntimeBase = buildRuntime(dustEdges, dustMids);
  const dustEdgeKey = blockScanEdgeKey(dustRuntimeBase.graph.edges.at(-1)!);
  const dustRows = new Map(dustRuntimeBase.pricing.effectiveMids!.rows);
  dustRows.set(dustEdgeKey, {
    edgeId: dustEdgeKey, instanceKey: edgeInstanceKey(dustRuntimeBase.graph.edges.at(-1)!),
    tokenIn: token, tokenOut: ADDR.WETH.toLowerCase(), amountIn: 1n, amountOut: 2n,
    effectiveMid: 2, status: "quoted",
  });
  const dustStateKeys = [pool1.toLowerCase(), pool2.toLowerCase(), dustPool.toLowerCase()].sort();
  const dustReadKeys = dustStateKeys.map(k => `${k}\u001fstate`);
  const dustEdgeKeys = [...dustRuntimeBase.pricing.mids.keys()].sort();
  const dustRuntime: AdapterRuntimeSnapshot = {
    ...dustRuntimeBase,
    pricing: {
      ...dustRuntimeBase.pricing,
      effectiveMids: { ...dustRuntimeBase.pricing.effectiveMids!, rows: dustRows },
      coverage: coverageFor(dustStateKeys, dustStateKeys, [], dustReadKeys, dustReadKeys, [], dustEdgeKeys, dustEdgeKeys, []),
      coverageByReadKey: new Map(dustReadKeys.map(k => [k, { status: "resolved" as const }])),
      freshnessByReadKey: new Map(dustReadKeys.map(k => [k, dustRuntimeBase.pricing.freshnessByReadKey.values().next().value!])),
    },
  };
  const dustUnfiltered = detectProductionBlockScanOpportunities({ runtime: dustRuntime, swapTouched: null, cfg });
  assert(dustUnfiltered.opportunities.some(o => o.seedEdges.some(e => e.target.toLowerCase() === dustPool)),
    "without dust exclusion, 1-wei depleted mirage edge enters candidate set");
  const dustFiltered = detectProductionBlockScanOpportunities({
    runtime: dustRuntime, swapTouched: null, cfg, excludeDepletedDustQuotes: true,
  });
  assert(dustFiltered.opportunities.length > 0 &&
    dustFiltered.opportunities.every(o => o.seedEdges.every(e => e.target.toLowerCase() !== dustPool)),
    "excludeDepletedDustQuotes drops < 0.1% P dust edges while retaining liquid routes");
  assert.equal(dustRuntime.pricing.effectiveMids!.rows.get(dustEdgeKey)?.amountOut, 2n,
    "dust exclusion must not mutate published effectiveMids");
  const makeCustomRuntime = (rowOverride: { amountIn: bigint; amountOut: bigint; amountSpent?: bigint }) => {
    const rowsCopy = new Map(dustRuntimeBase.pricing.effectiveMids!.rows);
    rowsCopy.set(dustEdgeKey, {
      edgeId: dustEdgeKey, instanceKey: edgeInstanceKey(dustRuntimeBase.graph.edges.at(-1)!),
      tokenIn: token, tokenOut: ADDR.WETH.toLowerCase(),
      amountIn: rowOverride.amountIn, amountOut: rowOverride.amountOut,
      ...(rowOverride.amountSpent === undefined ? {} : { amountSpent: rowOverride.amountSpent }),
      effectiveMid: Number(rowOverride.amountOut) / Number(rowOverride.amountIn), status: "quoted",
    });
    return {
      ...dustRuntime,
      pricing: { ...dustRuntime.pricing, effectiveMids: { ...dustRuntime.pricing.effectiveMids!, rows: rowsCopy } },
    };
  };
  // Shrunk amountIn (< 50% P, e.g. 10% P) with non-dust amountOut (20% P) must be abandoned
  const shrunkInRuntime = makeCustomRuntime({ amountIn: unit / 10n, amountOut: unit / 5n, amountSpent: unit / 10n });
  assert(detectProductionBlockScanOpportunities({
    runtime: shrunkInRuntime, swapTouched: null, cfg, excludeDepletedDustQuotes: true,
  }).opportunities.every(o => o.seedEdges.every(e => e.target.toLowerCase() !== dustPool)),
    "shrunk amountIn (< 50% P) must be abandoned");
  // Partial fill (amountSpent = 50% < 99% of amountIn) must be abandoned
  const partialFillRuntime = makeCustomRuntime({ amountIn: unit, amountOut: 2n * unit, amountSpent: unit / 2n });
  assert(detectProductionBlockScanOpportunities({
    runtime: partialFillRuntime, swapTouched: null, cfg, excludeDepletedDustQuotes: true,
  }).opportunities.every(o => o.seedEdges.every(e => e.target.toLowerCase() !== dustPool)),
    "partial fill (< 99% spent) must be abandoned");
  // 1-wei rounding (amountSpent = unit - 1n) at full P must remain eligible
  const rounding1WeiRuntime = makeCustomRuntime({ amountIn: unit, amountOut: 2n * unit, amountSpent: unit - 1n });
  assert(detectProductionBlockScanOpportunities({
    runtime: rounding1WeiRuntime, swapTouched: null, cfg, excludeDepletedDustQuotes: true,
  }).opportunities.some(o => o.seedEdges.some(e => e.target.toLowerCase() === dustPool)),
    "1-wei rounding at full P must remain eligible");
}
console.log("[blockscan-production-boundary] pool filter preserves full effective publication: PASS");

{
  const uncapped = detectProductionBlockScanOpportunities({ runtime, swapTouched: null, cfg });
  const cappedCfg = { ...cfg, maxCandidates: 0 };
  const disabled = detectProductionBlockScanOpportunities({
    runtime, swapTouched: null, cfg: cappedCfg,
  });
  const captured = detectProductionBlockScanOpportunities({
    runtime, swapTouched: null, cfg: cappedCfg, captureCoarseEnumeration: true,
  });
  const { coarseEnumeration, ...unchanged } = captured;
  assert.deepEqual(unchanged, disabled, "capture must not change ranking, caps or admission");
  assert.equal(disabled.coarseEnumeration, undefined);
  assert.equal(captured.opportunities.length, 0);
  assert.equal(coarseEnumeration?.length, captured.selection.enumeratedCount);
  assert.deepEqual(coarseEnumeration, uncapped.opportunities);
}
console.log("[blockscan-production-boundary] optional pre-cap evidence preserves selection: PASS");

{
  const graphHashBefore = runtime.graph.orderedEdgeHash;
  const eligibleFixtureEdges = runtime.graph.edges.filter(
    (edge) => edge.target.toLowerCase() !== pool2,
  );
  assert.equal(
    eligibleFixtureEdges.length,
    2,
    `fixture predicate retained unexpected targets: ${eligibleFixtureEdges
      .map((edge) => edge.target)
      .join(",")}`,
  );
  const unavailable = detectProductionBlockScanOpportunities({
    runtime,
    swapTouched: null,
    cfg: { ...cfg, maxCandidates: 1 },
    edgeEligible: (edge) => edge.target.toLowerCase() !== pool2,
    routeEligible: () => true,
  });
  assert.equal(
    unavailable.opportunities.length,
    0,
    "an unavailable venue must be removed before it can consume ranking",
  );
  assert.equal(
    runtime.graph.orderedEdgeHash,
    graphHashBefore,
    "per-pass execution availability must not mutate the frozen graph",
  );
  const routeRejected = detectProductionBlockScanOpportunities({
    runtime,
    swapTouched: null,
    cfg: { ...cfg, maxCandidates: 1 },
    edgeEligible: () => true,
    routeEligible: () => false,
  });
  assert.equal(
    routeRejected.selection.enumeratedCount,
    0,
    "route availability must apply before candidate selection",
  );
}
console.log("[blockscan-production-boundary] execution availability before ranking: PASS");

{
  const precisionPool = "0x00000000000000000000000000000000000000c1";
  const precisionCache = new PoolStateCache();
  precisionCache.seedV3Ticks({
    pool: precisionPool,
    token0: token,
    token1: ADDR.WETH,
    fee: 100n,
    tickSpacing: 1,
    tickBitmap: new Map(),
    ticks: new Map(),
    blockNumber: block,
  });
  precisionCache.seedV3Live({
    pool: precisionPool,
    sqrtPriceX96: 1n << 120n,
    tick: 0,
    liquidity: 1n,
    blockNumber: block,
  });
  const precisionEdge: TokenEdge = {
    adapterId: "univ3-swap",
    target: precisionPool,
    tokenIn: token,
    tokenOut: ADDR.WETH,
    poolToken0: token,
    poolToken1: ADDR.WETH,
    v3Fee: 100,
    slotKind: "swap",
    ...deriveEdgeTaxonomy("swap"),
  };
  assert.throws(
    () =>
      readAnyWarmMid({
        edges: [precisionEdge],
        cache: precisionCache,
        sourceBlock: block,
        a: precisionEdge.tokenIn.toLowerCase(),
        b: precisionEdge.tokenOut.toLowerCase(),
        pool: precisionPool,
      }),
    (error) =>
      error instanceof LegacyConcentratedLiquidityPrecisionUnsupportedError &&
      error.code === "LEGACY_CONCENTRATED_LIQUIDITY_PRECISION_UNSUPPORTED" &&
      /production pricing-state precision path/.test(error.message),
    "legacy raw-mid diagnostic reader must surface unsupported precision, not skip the venue",
  );
}
console.log("[blockscan-production-boundary] raw-mid diagnostic precision rejection: PASS");

assertRejectsRuntime(
  {
    ...runtime,
    generation: runtime.generation + 1,
  },
  /generation mismatch/,
);
assertRejectsRuntime(
  {
    ...runtime,
    funding: {
      ...runtime.funding,
      sourceBlock: runtime.sourceBlock + 1,
      borrowable: runtime.funding.borrowable.bind(runtime.funding),
      source: runtime.funding.source.bind(runtime.funding),
    },
  },
  /source block mismatch/,
);
assertRejectsRuntime(
  {
    ...runtime,
    pricing: {
      ...runtime.pricing,
      sourceBlockHash: `0x${"22".repeat(32)}`,
    },
  },
  /source block hash mismatch/,
);
console.log("[blockscan-production-boundary] generation/block/hash pinning: PASS");

{
  const missingKey = runtime.pricing.coverage.expectedEdgeKeys[0];
  const resolved = runtime.pricing.coverage.expectedEdgeKeys.slice(1);
  const coverage = coverageFor(
    runtime.pricing.coverage.expectedStateKeys,
    runtime.pricing.coverage.expectedStateKeys,
    [],
    runtime.pricing.coverage.expectedReadKeys,
    runtime.pricing.coverage.expectedReadKeys,
    [],
    runtime.pricing.coverage.expectedEdgeKeys,
    resolved,
    [missingKey],
  );
  assertRejectsRuntime(
    {
      ...runtime,
      pricing: { ...runtime.pricing, coverage },
    },
    /non-exact atomic mid coverage|incomplete edge (?:keys|availability) coverage/,
  );
}
{
  const missing = new Map(runtime.pricing.mids);
  missing.delete(runtime.pricing.coverage.expectedEdgeKeys[0]);
  assertRejectsRuntime(
    {
      ...runtime,
      pricing: { ...runtime.pricing, mids: missing },
    },
    /non-exact atomic mid coverage/,
  );
}
{
  const extra = new Map(runtime.pricing.mids);
  extra.set("unexpected-edge", runtime.pricing.mids.values().next().value!);
  assertRejectsRuntime(
    {
      ...runtime,
      pricing: { ...runtime.pricing, mids: extra },
    },
    /non-exact atomic mid coverage/,
  );
}
{
  const omittedKey = runtime.pricing.coverage.expectedEdgeKeys[0];
  const expected = runtime.pricing.coverage.expectedEdgeKeys.slice(1);
  const omitted = new Map(runtime.pricing.mids);
  omitted.delete(omittedKey);
  const coverage = coverageFor(
    runtime.pricing.coverage.expectedStateKeys,
    runtime.pricing.coverage.expectedStateKeys,
    [],
    runtime.pricing.coverage.expectedReadKeys,
    runtime.pricing.coverage.expectedReadKeys,
    [],
    expected,
    expected,
    [],
  );
  assertRejectsRuntime(
    {
      ...runtime,
      pricing: {
        ...runtime.pricing,
        coverage,
        mids: omitted,
        coverageByEdgeKey: new Map(expected.map((edgeKey) => [
          edgeKey,
          { status: "resolved" as const },
        ])),
      },
    },
    /missing current-N mid/,
  );
}
{
  const unavailableKey = runtime.pricing.coverage.expectedEdgeKeys[0];
  const resolved = runtime.pricing.coverage.expectedEdgeKeys.filter(
    (edgeKey) => edgeKey !== unavailableKey,
  );
  const availableMids = new Map(runtime.pricing.mids);
  availableMids.delete(unavailableKey);
  const coverage = coverageFor(
    runtime.pricing.coverage.expectedStateKeys,
    runtime.pricing.coverage.expectedStateKeys,
    [],
    runtime.pricing.coverage.expectedReadKeys,
    runtime.pricing.coverage.expectedReadKeys,
    [],
    runtime.pricing.coverage.expectedEdgeKeys,
    resolved,
    [],
    [unavailableKey],
  );
  const unavailableRuntime = {
    ...runtime,
    pricing: {
      ...runtime.pricing,
      mids: availableMids,
      effectiveMids: {
        ...runtime.pricing.effectiveMids!,
        rows: new Map([...runtime.pricing.effectiveMids!.rows].filter(([key]) => key !== unavailableKey)),
      },
      coverage,
      coverageByEdgeKey: new Map(
        runtime.pricing.coverage.expectedEdgeKeys.map((edgeKey) => [
          edgeKey,
          edgeKey === unavailableKey
            ? {
                status: "rejected" as const,
                reason: "pinned balance proves no behavior-safe atomic input",
              }
            : { status: "resolved" as const },
        ]),
      ),
    },
  };
  assert.doesNotThrow(() =>
    detectProductionBlockScanOpportunities({
      runtime: unavailableRuntime,
      swapTouched: null,
      cfg,
    })
  );
}
console.log("[blockscan-production-boundary] exact edge/mid coverage: PASS");

{
  const rawMidSource = { number: block - 1, hash: `0x${"22".repeat(32)}`, generation: 6 };
  const separated = { ...runtime, pricing: { ...runtime.pricing, rawMidSource, mids: new Map() } };
  const result = detectProductionBlockScanOpportunities({ runtime: separated, swapTouched: null, cfg });
  assert.deepEqual(result.opportunities, production.opportunities,
    "current effective quotes need no row or metadata from the startup raw table");
  for (const source of [
    { ...rawMidSource, number: block + 1 },
    { ...rawMidSource, generation: runtime.generation + 1 },
    { ...rawMidSource, number: block },
    { ...rawMidSource, hash: "not-a-block-hash" },
  ]) assert.throws(() => assertAtomicBlockScanRuntime({ ...separated,
    pricing: { ...separated.pricing, rawMidSource: source } }), /startup raw reference source/);
  assert.throws(() => assertAtomicBlockScanRuntime({ ...separated,
    pricing: { ...separated.pricing, effectiveMids: undefined } }), /effective/);
  const rows = new Map(runtime.pricing.effectiveMids!.rows);
  rows.delete(runtime.pricing.coverage.resolvedEdgeKeys[0]!);
  assert.throws(() => assertAtomicBlockScanRuntime({ ...runtime,
    pricing: { ...runtime.pricing, rawMidSource,
      effectiveMids: { ...runtime.pricing.effectiveMids!, rows } } }), /non-exact atomic mid coverage/,
    "raw entries cannot fill a missing effective quote claimed by current coverage");
}
console.log("[blockscan-production-boundary] startup raw/current effective separation: PASS");

{
  const readKeys = Array.from(
    { length: 20_000 },
    (_, index) => `large-read-key-${index.toString().padStart(5, "0")}`,
  );
  const coverage = coverageFor(
    runtime.pricing.coverage.expectedStateKeys,
    runtime.pricing.coverage.resolvedStateKeys,
    runtime.pricing.coverage.unresolvedStateKeys,
    readKeys,
    readKeys,
    [],
    runtime.pricing.coverage.expectedEdgeKeys,
    runtime.pricing.coverage.resolvedEdgeKeys,
    runtime.pricing.coverage.unresolvedEdgeKeys,
  );
  const freshness = runtime.pricing.freshnessByReadKey.values().next().value!;
  const pricing = {
    ...runtime.pricing,
    coverage,
    coverageByReadKey: new Map(readKeys.map((key) => [
      key,
      { status: "resolved" as const },
    ])),
    freshnessByReadKey: new Map(readKeys.map((key) => [key, freshness])),
  };
  const startedAtMs = performance.now();
  assert.doesNotThrow(() =>
    assertAtomicBlockScanPricingView(pricing.graph, pricing)
  );
  const wallMs = performance.now() - startedAtMs;
  assert.ok(
    wallMs < 2_000,
    `atomic pricing validation must remain linear at 20k read keys; wallMs=${wallMs}`,
  );
}
console.log("[blockscan-production-boundary] large coverage validation: PASS");

{
  const verifyEdges = (changed: typeof runtime.graph.edges) => {
    const graph = { ...runtime.graph, edges: changed };
    assertAtomicBlockScanPricingView(graph, { ...runtime.pricing, graph });
  };
  assert.doesNotThrow(() => verifyEdges([...runtime.graph.edges].reverse()), "set equality accepts reordering");
  assert.throws(() => verifyEdges([runtime.graph.edges[0]!, runtime.graph.edges[0]!, ...runtime.graph.edges.slice(2)]),
    /does not exactly match/, "duplicate plus missing key cannot masquerade as equal cardinality");
  assert.throws(() => verifyEdges(runtime.graph.edges.slice(1)), /does not exactly match/);
  const wrongHeader = { ...runtime.graph, scannerEdgeKeyHash: exactSetHash([]) };
  assert.throws(() => assertAtomicBlockScanPricingView(wrongHeader, { ...runtime.pricing, graph: wrongHeader }),
    /does not exactly match/, "validated coverage cannot excuse a forged scanner hash");
  // Pricing can include a standing-position edge which the scanner must omit.
  // Its edge identity stays the same, so coverage remains valid but scanner
  // hashing must use the strict subset, not borrow the whole pricing hash.
  const changedEdges = runtime.graph.edges.map((edge, i) => i === 0
    ? { ...edge, slotKind: "protocol" as const, leavesStandingPosition: true } : edge);
  const scannerKeys = changedEdges.slice(1).map(blockScanEdgeKey);
  const graph = { ...runtime.graph, edges: changedEdges, scannerEdgeCount: scannerKeys.length,
    scannerEdgeKeyHash: exactSetHash(scannerKeys) };
  const pricing = { ...runtime.pricing, graph,
    pricingStateKeyByEdgeKey: new Map(changedEdges.map(edge => [blockScanEdgeKey(edge), "state"])) };
  assert.doesNotThrow(() => assertAtomicBlockScanPricingView(graph, pricing));
  assert.throws(() => assertAtomicBlockScanPricingView({ ...graph, scannerEdgeKeyHash: pricing.coverage.expectedEdgeKeyHash }, pricing),
    /does not exactly match/, "mixed graph retains independent scanner subset validation");
}
console.log("[blockscan-production-boundary] exact graph-set optimization mutation guards: PASS");

{
  const invalidFunding = {
    ...runtime.funding,
    borrowable: runtime.funding.borrowable.bind(runtime.funding),
    source: runtime.funding.source.bind(runtime.funding),
    coverage: {
      ...runtime.funding.coverage,
      unresolvedKeys: ["missing-funding"],
      unresolvedHash: exactSetHash(["missing-funding"]),
    },
  };
  assertRejectsRuntime(
    { ...runtime, funding: invalidFunding },
    /non-partitioned funding keys coverage/,
  );
}
console.log("[blockscan-production-boundary] atomic funding coverage: PASS");

{
  const exactBlockHash = `0x${"33".repeat(32)}`;
  const exactGraph = createVerifiedGraphView({
    id: "production-boundary-exact-n",
    generation: runtime.generation + 1,
    sourceBlock: block + 1,
    sourceBlockHash: exactBlockHash,
    completenessWatermark: block + 1,
    perSourceCoverage: [{
      familyId: "fixture",
      sourceId: "fixture",
      sourceFingerprint: "fixture-v1",
      completeThroughBlock: block + 1,
      completeThroughHash: exactBlockHash,
    }],
    edges: runtime.graph.edges,
  });
  const fallback = enumerateNMinusOneCoarseCandidates({
    coarsePricing: runtime.pricing,
    canonicalPredecessorHash: blockHash,
    exactGraph,
    cfg,
  });
  assert(fallback.candidates.length > 0);
  const excludedFallback = enumerateNMinusOneCoarseCandidates({
    coarsePricing: runtime.pricing, canonicalPredecessorHash: blockHash, exactGraph, cfg,
    poolRevertExcludedEdge: e => e.target.toLowerCase() === pool2,
  });
  assert.equal(excludedFallback.candidates.length, 0, "N-1 must apply the same pool exclusion");
  assert.equal(fallback.fullCoverage, false);
  assert.equal(fallback.recallMode, "stale-positive-only");
  assert(
    fallback.candidates.every(
      (candidate) =>
        candidate.exactProbeOpportunity.sourceBlock === block + 1 &&
        candidate.exactProbeOpportunity.seedEdges.every(
          (edge) => exactGraph.edges.includes(edge),
        ),
    ),
  );
  const promoted = promoteNMinusOneExactCandidates(
    fallback.candidates,
    [fallback.candidates[0]!.exactProbeOpportunity],
  );
  assert.equal(promoted[0]!.sourceBlock, block + 1);
  // The refiner re-anchors exact-positive searchCenter into a new object
  // (341e0cdf), so promotion matches by route content, not object identity.
  // A re-anchored lookalike of the same route must still promote.
  const anchored = {
    ...fallback.candidates[0]!.exactProbeOpportunity,
    searchSeed: {
      ...fallback.candidates[0]!.exactProbeOpportunity.searchSeed,
      searchCenter: 1n,
    },
  };
  const anchoredPromoted = promoteNMinusOneExactCandidates(
    fallback.candidates,
    [anchored],
  );
  assert.equal(anchoredPromoted[0]!.sourceBlock, block + 1);
  // A lookalike whose route (seed-edge set) differs must be rejected.
  assert.throws(
    () =>
      promoteNMinusOneExactCandidates(
        fallback.candidates,
        [{
          ...fallback.candidates[0]!.exactProbeOpportunity,
          seedEdges: [
            fallback.candidates[0]!.exactProbeOpportunity.seedEdges[0]!,
          ],
        }],
      ),
    /outside the exact probe set/,
  );
  assert.throws(
    () =>
      enumerateNMinusOneCoarseCandidates({
        coarsePricing: runtime.pricing,
        canonicalPredecessorHash: `0x${"44".repeat(32)}`,
        exactGraph,
        cfg,
      }),
    /no longer canonical/,
  );
  const nPlusTwoGraph = createVerifiedGraphView({
    ...exactGraph,
    id: "production-boundary-n-plus-two",
    generation: exactGraph.generation + 1,
    sourceBlock: block + 2,
    sourceBlockHash: `0x${"55".repeat(32)}`,
    completenessWatermark: block + 2,
    perSourceCoverage: [{
      familyId: "fixture",
      sourceId: "fixture",
      sourceFingerprint: "fixture-v1",
      completeThroughBlock: block + 2,
      completeThroughHash: `0x${"55".repeat(32)}`,
    }],
  });
  assert.throws(
    () =>
      enumerateNMinusOneCoarseCandidates({
        coarsePricing: runtime.pricing,
        canonicalPredecessorHash: blockHash,
        exactGraph: nPlusTwoGraph,
        cfg,
      }),
    /exactly N-1/,
    "a non-adjacent coarse source must be rejected",
  );
  const sameBlockGraph = createVerifiedGraphView({
    ...exactGraph,
    id: "production-boundary-same-block",
    generation: exactGraph.generation,
    sourceBlock: block,
    sourceBlockHash: blockHash,
    completenessWatermark: block,
    perSourceCoverage: [{
      familyId: "fixture",
      sourceId: "fixture",
      sourceFingerprint: "fixture-v1",
      completeThroughBlock: block,
      completeThroughHash: blockHash,
    }],
  });
  assert.throws(
    () =>
      enumerateNMinusOneCoarseCandidates({
        coarsePricing: runtime.pricing,
        canonicalPredecessorHash: blockHash,
        exactGraph: sameBlockGraph,
        cfg,
      }),
    /exactly N-1/,
  );
  const changedEdges = exactGraph.edges.map((edgeValue) => ({
    ...edgeValue,
    v2FeeBps: 31n,
  }));
  const changedGraph = createVerifiedGraphView({
    id: "production-boundary-changed-edge",
    generation: exactGraph.generation,
    sourceBlock: exactGraph.sourceBlock,
    sourceBlockHash: exactGraph.sourceBlockHash,
    completenessWatermark: exactGraph.sourceBlock,
    perSourceCoverage: exactGraph.perSourceCoverage,
    edges: changedEdges,
  });
  const changed = enumerateNMinusOneCoarseCandidates({
    coarsePricing: runtime.pricing,
    canonicalPredecessorHash: blockHash,
    exactGraph: changedGraph,
    cfg,
    captureCoarseEnumeration: true,
  });
  assert(changed.rejectedRouteCount > 0);
  assert.equal(changed.candidates.length, 0);
  assert.deepEqual(changed.scan.coarseEnumeration, changed.scan.opportunities,
    "pre-rebase selected routes must survive in evidence even if current edges are incompatible");
  const taxonomyChangedGraph = createVerifiedGraphView({
    id: "production-boundary-changed-taxonomy",
    generation: exactGraph.generation,
    sourceBlock: exactGraph.sourceBlock,
    sourceBlockHash: exactGraph.sourceBlockHash,
    completenessWatermark: exactGraph.sourceBlock,
    perSourceCoverage: exactGraph.perSourceCoverage,
    edges: exactGraph.edges.map((edgeValue) => ({
      ...edgeValue,
      leavesStandingPosition: !edgeValue.leavesStandingPosition,
    })),
  });
  const taxonomyChanged = enumerateNMinusOneCoarseCandidates({
    coarsePricing: runtime.pricing,
    canonicalPredecessorHash: blockHash,
    exactGraph: taxonomyChangedGraph,
    cfg,
  });
  assert(
    taxonomyChanged.rejectedRouteCount > 0,
    "taxonomy/ownership metadata changes must reject a stale route",
  );
}
console.log("[blockscan-production-boundary] N-1 coarse isolation: PASS");

const coreSource = readFileSync(
  new URL("../detector/blockscan-scanner-core.ts", import.meta.url),
  "utf8",
);
const productionSource = readFileSync(
  new URL("../detector/blockscan-scanner-production.ts", import.meta.url),
  "utf8",
);
for (const [name, source] of [
  ["core", coreSource],
  ["production", productionSource],
] as const) {
  assert.doesNotMatch(
    source,
    /PoolStateCache|protocolMids|PRODUCTION_ADAPTER_FAMILIES|\breadMid\b|WarmSpec|mid-readers|adapterId\s*[!=]==?|family\.id\s*[!=]==?/,
    `${name} scanner must have no legacy fallback dependency`,
  );
}
assert.match(
  productionSource,
  /runtime:\s*AdapterRuntimeSnapshot/,
  "production API must accept the atomic runtime as one value",
);
console.log("[blockscan-production-boundary] structural no-fallback contract: PASS");

console.log("blockscan-scanner-production-boundary PASS");

function venueEdges(pool: string): TokenEdge[] {
  return [
    edge(pool, token, ADDR.WETH),
    edge(pool, ADDR.WETH, token),
  ];
}

function edge(pool: string, tokenIn: string, tokenOut: string): TokenEdge {
  return {
    adapterId: "univ2-swap",
    target: pool,
    tokenIn,
    tokenOut,
    slotKind: "swap",
    ...deriveEdgeTaxonomy("swap"),
  };
}

function buildMids(): ReadonlyMap<string, RouteVenueMid> {
  const out = new Map<string, RouteVenueMid>();
  // Explicit synthetic amount quotes test the boundary, not protocol pricing math.
  for (const [i, edgeValue] of edges.entries()) out.set(blockScanEdgeKey(edgeValue), {
    kind: "v2", pool: edgeValue.target, edges: [edgeValue], mid: [1, 1, 1.1, 0.9][i]!,
    feeBps: 0, depthProxy: 0,
  });
  return out;
}

function buildRuntime(
  graphEdges: readonly TokenEdge[],
  stateMids: ReadonlyMap<string, RouteVenueMid>,
): AdapterRuntimeSnapshot {
  const graph = createVerifiedGraphView({
    id: "production-boundary-fixture",
    generation: 7,
    sourceBlock: block,
    sourceBlockHash: blockHash,
    completenessWatermark: block,
    perSourceCoverage: [{
      familyId: "fixture",
      sourceId: "fixture",
      sourceFingerprint: "fixture-v1",
      completeThroughBlock: block,
      completeThroughHash: blockHash,
    }],
    edges: graphEdges,
  });
  const canonicalMids = new Map<string, RouteVenueMid>(
    graph.edges.map((edgeValue, index): [string, RouteVenueMid] => {
    const priorKey = blockScanEdgeKey(graphEdges[index]);
    const mid = stateMids.get(priorKey);
    if (!mid) throw new Error(`missing fixture mid ${priorKey}`);
    return [blockScanEdgeKey(edgeValue), {
      ...mid,
      edges: [edgeValue],
    }];
  }));
  const edgeKeys = [...canonicalMids.keys()].sort();
  const stateKeys = [pool1.toLowerCase(), pool2.toLowerCase()].sort();
  const readKeys = stateKeys.map((stateKey) => `${stateKey}\u001fstate`);
  const coverage = coverageFor(
    stateKeys,
    stateKeys,
    [],
    readKeys,
    readKeys,
    [],
    edgeKeys,
    edgeKeys,
    [],
  );
  const pricing: BlockScanStateSnapshot = {
    generation: graph.generation,
    sourceBlock: graph.sourceBlock,
    sourceBlockHash: graph.sourceBlockHash,
    graph,
    mids: canonicalMids,
    effectiveMids: {
      source: { number: graph.sourceBlock, hash: graph.sourceBlockHash, generation: graph.generation },
      reference: "default", referenceWethInput: unit, complete: true, wallMs: 0,
      rows: new Map(graph.edges.map((edgeValue, i) => {
        const key = blockScanEdgeKey(edgeValue), amountOut = [unit, unit, 11n * unit / 10n, 9n * unit / 10n][i] ?? 2n;
        return [key, { edgeId: key, instanceKey: edgeInstanceKey(edgeValue),
          tokenIn: edgeValue.tokenIn, tokenOut: edgeValue.tokenOut, amountIn: unit, amountOut,
          effectiveMid: Number(amountOut) / Number(unit), status: "quoted" as const }];
      })),
    },
    coverageByReadKey: new Map(readKeys.map((readKey) => [
      readKey,
      { status: "resolved" as const },
    ])),
    coverageByEdgeKey: new Map(edgeKeys.map((edgeKey) => [
      edgeKey,
      { status: "resolved" as const },
    ])),
    freshnessByReadKey: new Map(readKeys.map((readKey) => [
      readKey,
      {
        kind: "direct-read" as const,
        source: {
          number: graph.sourceBlock,
          hash: graph.sourceBlockHash,
          generation: graph.generation,
        },
        provenance: {
          kind: "eip1898" as const,
          source: {
            number: graph.sourceBlock,
            hash: graph.sourceBlockHash,
            generation: graph.generation,
          },
          requireCanonical: true as const,
        },
      },
    ])),
    stateByStateKey: new Map(),
    resolvedFamilyIds: ["univ2-swap"],
    incompleteFamilyIds: [],
    coverage,
    laneTelemetry: [],
  };
  const emptyHash = exactSetHash([]);
  return {
    completeness: "complete",
    generation: graph.generation,
    sourceBlock: graph.sourceBlock,
    sourceBlockHash: graph.sourceBlockHash,
    graph,
    pricing,
    funding: {
      generation: graph.generation,
      sourceBlock: graph.sourceBlock,
      sourceBlockHash: graph.sourceBlockHash,
      coverage: {
        expectedKeys: [],
        resolvedKeys: [],
        unresolvedKeys: [],
        expectedHash: emptyHash,
        resolvedHash: emptyHash,
        unresolvedHash: emptyHash,
      },
      coverageByFundingId: new Map(),
      freshnessByFundingId: new Map(),
      sources: new Map(),
      borrowable: () => 0n,
      source: () => null,
    },
  };
}

function coverageFor(
  expectedStateKeys: readonly string[],
  resolvedStateKeys: readonly string[],
  unresolvedStateKeys: readonly string[],
  expectedReadKeys: readonly string[],
  resolvedReadKeys: readonly string[],
  unresolvedReadKeys: readonly string[],
  expectedEdgeKeys: readonly string[],
  resolvedEdgeKeys: readonly string[],
  unresolvedEdgeKeys: readonly string[],
  unavailableEdgeKeys: readonly string[] = [],
): BlockScanStateCoverage {
  return {
    expectedStateKeys,
    resolvedStateKeys,
    unresolvedStateKeys,
    expectedReadKeys,
    resolvedReadKeys,
    unresolvedReadKeys,
    expectedEdgeKeys,
    resolvedEdgeKeys,
    unavailableEdgeKeys,
    unresolvedEdgeKeys,
    expectedStateKeyHash: exactSetHash(expectedStateKeys),
    resolvedStateKeyHash: exactSetHash(resolvedStateKeys),
    unresolvedStateKeyHash: exactSetHash(unresolvedStateKeys),
    expectedReadKeyHash: exactSetHash(expectedReadKeys),
    resolvedReadKeyHash: exactSetHash(resolvedReadKeys),
    unresolvedReadKeyHash: exactSetHash(unresolvedReadKeys),
    expectedEdgeKeyHash: exactSetHash(expectedEdgeKeys),
    resolvedEdgeKeyHash: exactSetHash(resolvedEdgeKeys),
    unavailableEdgeKeyHash: exactSetHash(unavailableEdgeKeys),
    unresolvedEdgeKeyHash: exactSetHash(unresolvedEdgeKeys),
  };
}

function assertRejectsRuntime(
  candidate: AdapterRuntimeSnapshot,
  expected: RegExp,
): void {
  assert.throws(() => assertAtomicBlockScanRuntime(candidate), expected);
}
