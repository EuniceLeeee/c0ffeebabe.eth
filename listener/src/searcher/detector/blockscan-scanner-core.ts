import { buildBlockScanEthView, ethViewStatistics, isEthViewBuiltFromEdges, type BlockScanEthView } from "../blockscan-eth-view.js";
import { DEFAULT_ALLOW_REPEATED_POOLS, resolvePairedEnumerationMethod, type PairedEnumerationMethod } from "./blockscan-paired-dfs.js";
import { enumeratePaired, resolvePairedEnumerationBackend, type PairedEnumerationBackend } from "./blockscan-paired-enumerator.js";
import { canonicalTokenRing, cycleFingerprint } from "./cycle-fingerprint.js";
import type { BlockScanOpportunity } from "./detector.js";
import { type TokenEdge, v4PoolId } from "../planner/token-graph.js";
import { pathLeavesStandingPosition, isBlockScanConversionEdge } from "../strategy-taxonomy.js";
import { blockScanEdgeKey } from "../venues/blockscan-state-capability.js";
import { edgeExecutionVariantKey, edgeInstanceKey, explicitStateResourceKeys } from "../venues/route-instance-identity.js";
import { edgeObservationIdentity } from "../venues/route-observation-identity.js";
import {
  validatedRouteImmutableBindingHash,
} from "../venues/route-immutable-binding.js";
import { getRejectedPoolKeysForPredicate, simRejectPoolKey } from "../blockscan-sim-reject-cache.js";

export interface BlockScanCoreConfig {
  enumerationBackend?: PairedEnumerationBackend;
  rustEnumerationThreads?: number;
  rustEnumerationScratchMb?: number;
  enumerationMethod?: PairedEnumerationMethod;
  /** Merge different execution starts of one directed cycle; defaults to false. */
  deduplicateRotations?: boolean;
  /** Allow a logical pool/instance on multiple legs; final sim remains mandatory. */
  allowRepeatedPools?: boolean;
  allowRepeatedTokens?: boolean;
  /** Enumerate repeated tokens, then admit only protocol-mediated repeats. */
  allowProtocolRepeats?: boolean;
  /** Optional reference-value floor: joint buy/sell prefixes for joint-dfs. */
  prefixPruningEnabled?: boolean;
  maxPrefixDrawdownBps?: number;
  /** Maximum compatible buy/sell signal pairs per token; defaults to 20. */
  ethSignalPairsPerToken?: number;
  /** Top N distinct neighbor tokens per direction; 0 disables the token cap. */
  hopTokensPerStep?: number;
  /** Top M distinct pools per ordered token pair; 0 disables the pool cap. */
  hopPoolsPerPair?: number;
  maxHops: number;
  minSpreadBps: number;
  /** Historical caller compatibility only; DFS always requires a paired ETH-value signal. */
  requireDislocatedPair?: boolean;
  /**
   * Coarse spread floor for exact-refine admission. Rings above minSpreadBps
   * are still enumerated (and counted in the funnel), but only rings above
   * this floor are returned as opportunities for the exact probe stage.
   * Defaults to minSpreadBps when omitted.
   */
  exactAdmissionSpreadBps?: number;
  /** Legacy configuration retained for refinement shadow telemetry only. */
  minCapitalFraction?: number;
  maxCandidates: number;
  budgetMs: number;
  pricedTokens: Map<string, { maxBorrow: bigint }>;
}

export interface BlockScanOutcome {
  outcome: "ran" | "budget_exceeded";
  stateBlock: number | null;
  scannedPairs: number;
  swapTouchedPools: number;
  opportunities: BlockScanOpportunity[];
  /** Telemetry-only pre-cap results; never an Exact admission input. */
  coarseEnumeration?: readonly BlockScanOpportunity[];
  /**
   * Produced by the actual selection branch, not filled in by the audit
   * recorder. This makes the blind producer's "no forced candidate" claim a
   * property of the executed scanner path.
   */
  selection: {
    readonly mode: "natural_ranked";
    readonly enumeratedCount: number;
    readonly admittedCount: number;
    readonly selectedCount: number;
    readonly forcedSelectionCount: number;
  };
  debug?: { skippedVenues: number; capitalRejected: number };
  enumeration?: { algorithm: "joint-dfs" | "paired-dfs" | "paired-layered"; backend: PairedEnumerationBackend } & ReturnType<typeof ethViewStatistics> & ReturnType<typeof enumeratePaired>;
}

export interface BlockScanScanTiming {
  readonly preprocessing: number;
  readonly pairs: number;
  readonly general: number;
  readonly finalization: number;
  readonly total: number;
}

export interface NaturalBlockScanSelectionProvenance {
  readonly kind: "natural_coarse_ranked";
  readonly selectionMode: "production";
  readonly forcedSelectionCount: number;
  readonly eligibleCandidateCount: number;
  readonly selectedCandidateCount: number;
  readonly maxCandidates: number;
}

export function blockScanSelectionProvenance(
  outcome: Pick<BlockScanOutcome, "selection">,
  maxCandidates: number,
): NaturalBlockScanSelectionProvenance {
  return Object.freeze({
    kind: "natural_coarse_ranked",
    selectionMode: "production",
    forcedSelectionCount: outcome.selection.forcedSelectionCount,
    eligibleCandidateCount: outcome.selection.enumeratedCount,
    selectedCandidateCount: outcome.selection.selectedCount,
    maxCandidates,
  });
}

/**
 * Minimal scanner projection of a family-owned current-block mid.
 * The state coordinator's published mid is structurally compatible without
 * coupling this pure kernel to any legacy cache reader.
 */
export interface ResolvedBlockScanMid {
  readonly kind: string;
  readonly pool: string;
  readonly edges: readonly TokenEdge[];
  readonly mid: number;
  readonly quoteAmountIn?: bigint;
  readonly quoteAmountOut?: bigint;
  readonly feeBps: number;
  readonly reserveA?: bigint;
  readonly reserveB?: bigint;
  readonly sqrtABX96?: bigint;
  readonly liquidity?: bigint;
  readonly depthProxy: number;
}

/** Amount-bearing rows admitted by the effective-price boundary. Raw mids are
 * deliberately not assignable to the enumeration input. */
export interface ResolvedBlockScanQuote extends ResolvedBlockScanMid {
  readonly quoteAmountIn: bigint;
  readonly quoteAmountOut: bigint;
}

export type ResolvedRingScoreRejection =
  | "empty_route"
  | "not_closed_continuous"
  | "missing_mid"
  | "fee_out_of_range"
  | "invalid_adjusted_mid"
  | "missing_or_nonpositive_input_depth"
  | "invalid_cumulative_mid"
  | "invalid_start_depth"
  | "nonpositive_log_return"
  | "invalid_spread";

export interface ResolvedRingEdgeScoreDiagnostic {
  readonly edgeIndex: number;
  readonly edgeKey: string;
  readonly mid: number | null;
  readonly feeBps: number | null;
  readonly adjustedMid: number | null;
  readonly reserveA: string | null;
  readonly reserveB: string | null;
  readonly liquidity: string | null;
  readonly depthProxy: number | null;
  readonly inputDepth: string | null;
  readonly cumulativeMidBefore: number;
  readonly startDepth: number | null;
}

export type ResolvedRingScoreDiagnosis =
  | {
      readonly status: "accepted";
      readonly estSpreadBps: number;
      readonly maxStartDepth: number;
      readonly edges: readonly ResolvedRingEdgeScoreDiagnostic[];
    }
  | {
      readonly status: "rejected";
      readonly reason: ResolvedRingScoreRejection;
      readonly edgeIndex: number | null;
      readonly edgeKey: string | null;
      readonly edges: readonly ResolvedRingEdgeScoreDiagnostic[];
    };

type VenueMid = ResolvedBlockScanMid;

interface RankedOpportunity {
  key: string;
  opportunity: BlockScanOpportunity;
  rotationRank: number;
  estSpreadBps: number;
}

interface CachedConversionIndex {
  readonly allConversion: readonly TokenEdge[];
  readonly keys: readonly string[];
  readonly byId: ReadonlyMap<string, TokenEdge>;
  readonly keysByPoolKey: ReadonlyMap<string, readonly string[]>;
}
const frozenConversionIndexCache = new WeakMap<readonly TokenEdge[], CachedConversionIndex>();

function getCachedConversionIndex(edges: readonly TokenEdge[]): CachedConversionIndex | undefined {
  if (!Object.isFrozen(edges)) return undefined;
  let cached = frozenConversionIndexCache.get(edges);
  if (cached !== undefined) return cached;
  const allConversion: TokenEdge[] = [];
  const keys: string[] = [];
  const byId = new Map<string, TokenEdge>();
  const keysByPoolKey = new Map<string, string[]>();
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i]!;
    if (!isBlockScanConversionEdge(edge)) continue;
    const key = blockScanEdgeKey(edge);
    allConversion.push(edge);
    keys.push(key);
    byId.set(key, edge);
    const pk = simRejectPoolKey(edge);
    let bucket = keysByPoolKey.get(pk);
    if (bucket === undefined) {
      bucket = [key];
      keysByPoolKey.set(pk, bucket);
    } else {
      bucket.push(key);
    }
  }
  cached = { allConversion, keys, byId, keysByPoolKey };
  frozenConversionIndexCache.set(edges, cached);
  return cached;
}

export function scanBlockStateFromResolvedMids(input: {
  edges: readonly TokenEdge[];
  sourceBlock: number;
  swapTouched: Set<string> | null;
  cfg: BlockScanCoreConfig;
  mids: ReadonlyMap<string, ResolvedBlockScanQuote>;
  /** Optional precomputed view of these same edges and effective amounts. */
  ethView?: BlockScanEthView;
  /** Ranking-only first-leg samples must not set the funded trial notional. */
  firstEdgeTrialAmount?: (edge: TokenEdge, quotedInput: bigint) => bigint | null;
  routeEligible?: (edges: readonly TokenEdge[]) => boolean;
  /** Optional complete-route exclusion after choosing the ordinary funding
   * representative, before candidate caps. Rejected routes cannot switch to a
   * different funded rotation merely to refill their own ranked slot. */
  rankedRouteEligible?: (edges: readonly TokenEdge[], opportunity: BlockScanOpportunity) => boolean;
  edgeEligible?: (edge: TokenEdge) => boolean;
  /** Optional precomputed set of excluded edge keys (avoids re-hashing blockScanEdgeKey per edge). */
  excludedEdgeKeys?: ReadonlySet<string>;
  /** True when every key in `excludedEdgeKeys` is guaranteed to be a conversion edge in `edges`. */
  excludedEdgeKeysAreConversionOnly?: boolean;
  /** Optional subset of excluded keys that are not selected into the scan topology. */
  notIncludedEdgeKeys?: ReadonlySet<string>;
  /** Excludes run-local reverted instances from both effective marks and routes. */
  poolRevertExcludedEdge?: (edge: TokenEdge) => boolean;
  captureCoarseEnumeration?: boolean;
  onTiming?: (timing: BlockScanScanTiming) => void;
}): BlockScanOutcome {
  const started = Date.now(), deadlineAtMs = started + input.cfg.budgetMs;
  const allowRepeatedPools = input.cfg.allowRepeatedPools ?? DEFAULT_ALLOW_REPEATED_POOLS;
  const allowProtocolRepeats = input.cfg.allowProtocolRepeats === true;
  let protocolRepeatRejected = 0;
  const cachedConversion = getCachedConversionIndex(input.edges);
  let poolRevertExcludedPriced = false;
  let eligibleCount = 0;
  let edgesById: { has(id: string): boolean; get(id: string): TokenEdge | undefined };
  let view: BlockScanEthView;
  let quotes: readonly import("./blockscan-paired-dfs.js").DfsQuote[];

  if (cachedConversion !== undefined) {
    const { allConversion, keys, byId, keysByPoolKey } = cachedConversion;
    const hasPoolRevertFilter = input.poolRevertExcludedEdge !== undefined;
    const rejectedPoolKeys = getRejectedPoolKeysForPredicate(input.poolRevertExcludedEdge);
    const hasEdgeEligibleFilter = input.edgeEligible !== undefined;
    const preExcluded = input.excludedEdgeKeys;
    const notIncluded = input.notIncludedEdgeKeys;
    let poolRevertExcludedIds: Set<string> | undefined;
    let baseExcluded: ReadonlySet<string> | undefined;
    let excludedCount = 0;
    let isExcluded: ((id: string) => boolean) | undefined;

    if ((!hasPoolRevertFilter || rejectedPoolKeys !== undefined) && !hasEdgeEligibleFilter) {
      if (rejectedPoolKeys !== undefined && rejectedPoolKeys.size > 0) {
        for (const pk of rejectedPoolKeys) {
          const bucket = keysByPoolKey.get(pk);
          if (bucket === undefined) continue;
          for (let j = 0; j < bucket.length; j++) {
            const key = bucket[j]!;
            if (notIncluded !== undefined && notIncluded.has(key)) continue;
            if (input.mids.has(key)) poolRevertExcludedPriced = true;
            (poolRevertExcludedIds ??= new Set()).add(key);
          }
        }
      }
      if (preExcluded !== undefined && preExcluded.size > 0) {
        if (input.excludedEdgeKeysAreConversionOnly === true) {
          baseExcluded = preExcluded;
        } else {
          let filtered: Set<string> | undefined;
          for (const key of preExcluded) {
            if (byId.has(key)) (filtered ??= new Set()).add(key);
          }
          baseExcluded = filtered;
        }
      }
      if (baseExcluded !== undefined && poolRevertExcludedIds !== undefined) {
        let extra = 0;
        for (const key of poolRevertExcludedIds) {
          if (!baseExcluded.has(key)) extra++;
        }
        excludedCount = baseExcluded.size + extra;
        const b = baseExcluded, r = poolRevertExcludedIds;
        isExcluded = (id: string) => b.has(id) || r.has(id);
      } else if (baseExcluded !== undefined) {
        excludedCount = baseExcluded.size;
        const b = baseExcluded;
        isExcluded = (id: string) => b.has(id);
      } else if (poolRevertExcludedIds !== undefined) {
        excludedCount = poolRevertExcludedIds.size;
        const r = poolRevertExcludedIds;
        isExcluded = (id: string) => r.has(id);
      }
    } else {
      let excludedIds: Set<string> | undefined;
      const checkRevert = input.poolRevertExcludedEdge;
      const checkEligible = input.edgeEligible;
      for (let i = 0; i < allConversion.length; i++) {
        const edge = allConversion[i]!;
        const key = keys[i]!;
        if (notIncluded !== undefined && notIncluded.has(key)) {
          (excludedIds ??= new Set()).add(key);
          continue;
        }
        if (checkRevert !== undefined && checkRevert(edge)) {
          if (input.mids.has(key)) poolRevertExcludedPriced = true;
          (poolRevertExcludedIds ??= new Set()).add(key);
          (excludedIds ??= new Set()).add(key);
          continue;
        }
        if (
          (preExcluded !== undefined && preExcluded.has(key)) ||
          (checkEligible !== undefined && !checkEligible(edge))
        ) {
          (excludedIds ??= new Set()).add(key);
        }
      }
      excludedCount = excludedIds?.size ?? 0;
      if (excludedIds !== undefined) {
        const ex = excludedIds;
        isExcluded = (id: string) => ex.has(id);
      }
    }

    eligibleCount = allConversion.length - excludedCount;
    edgesById = excludedCount === 0
      ? byId
      : {
          has: (id: string) => !isExcluded!(id) && byId.has(id),
          get: (id: string) => (isExcluded!(id) ? undefined : byId.get(id)),
        };
    if (poolRevertExcludedPriced) {
      const poolViewEdges = poolRevertExcludedIds === undefined && notIncluded === undefined
        ? allConversion
        : allConversion.filter((_, i) => {
            const k = keys[i]!;
            return (poolRevertExcludedIds === undefined || !poolRevertExcludedIds.has(k)) &&
              (notIncluded === undefined || !notIncluded.has(k));
          });
      view = buildBlockScanEthView(poolViewEdges, input.mids, input.cfg.ethSignalPairsPerToken, allowRepeatedPools, input.ethView);
    } else if (input.ethView?.allowRepeatedPools === allowRepeatedPools) {
      view = input.ethView;
    } else {
      const eligibleEdges = isExcluded === undefined
        ? allConversion
        : allConversion.filter((_, i) => !isExcluded!(keys[i]!));
      view = buildBlockScanEthView(eligibleEdges, input.mids, input.cfg.ethSignalPairsPerToken, allowRepeatedPools, input.ethView);
    }
    if (excludedCount === 0 && isEthViewBuiltFromEdges(view, input.edges)) {
      quotes = view.quotes;
    } else if (isExcluded !== undefined && isEthViewBuiltFromEdges(view, input.edges)) {
      quotes = view.quotes.filter(q => !isExcluded!(q.id));
    } else {
      quotes = view.quotes.filter(q => edgesById.has(q.id));
    }
  } else {
    const eligibleEdges: TokenEdge[] = [];
    const poolViewEdges: TokenEdge[] = [];
    for (const edge of input.edges) {
      if (!isBlockScanConversionEdge(edge)) continue;
      if (input.poolRevertExcludedEdge?.(edge)) {
        // Effective publication already removes most run-excluded prices. Only
        // a newly excluded priced edge requires rebuilding conversion references.
        if (input.mids.has(blockScanEdgeKey(edge))) poolRevertExcludedPriced = true;
        continue;
      }
      poolViewEdges.push(edge);
      if (
        (!input.excludedEdgeKeys || !input.excludedEdgeKeys.has(blockScanEdgeKey(edge))) &&
        (!input.edgeEligible || input.edgeEligible(edge))
      ) {
        eligibleEdges.push(edge);
      }
    }
    eligibleCount = eligibleEdges.length;
    edgesById = new Map(eligibleEdges.map(edge => [blockScanEdgeKey(edge), edge]));
    view = poolRevertExcludedPriced
      ? buildBlockScanEthView(poolViewEdges, input.mids, input.cfg.ethSignalPairsPerToken, allowRepeatedPools, input.ethView)
      : input.ethView?.allowRepeatedPools === allowRepeatedPools ? input.ethView
      : buildBlockScanEthView(eligibleEdges, input.mids, input.cfg.ethSignalPairsPerToken, allowRepeatedPools, input.ethView);
    quotes = view.quotes.filter(q => edgesById.has(q.id));
  }
  const ranked = new Map<string, RankedOpportunity>();
  let capitalRejected = 0;
  const preprocessingFinished = Date.now();
  const method = input.cfg.enumerationMethod ?? resolvePairedEnumerationMethod();
  const backend = input.cfg.enumerationBackend ?? resolvePairedEnumerationBackend();
  const dfs = enumeratePaired({
    quotes, signals: view.signals, minSpreadBps: input.cfg.minSpreadBps,
    maxHops: input.cfg.maxHops, deadlineAtMs, allowRepeatedPools,
    // Protocol-mediated repeats need the enumerator to emit repeats at all.
    allowRepeatedTokens: input.cfg.allowRepeatedTokens === true || allowProtocolRepeats,
    hopTokensPerStep: input.cfg.hopTokensPerStep,
    hopPoolsPerPair: input.cfg.hopPoolsPerPair,
    prefixPruningEnabled: input.cfg.prefixPruningEnabled,
    maxPrefixDrawdownBps: input.cfg.maxPrefixDrawdownBps,
    rustThreads: input.cfg.rustEnumerationThreads,
    rustScratchMb: input.cfg.rustEnumerationScratchMb,
    funding: [...input.cfg.pricedTokens].filter(([, value]) => value.maxBorrow > 0n).map(([token]) => token),
    onCycle(path, estSpreadBps) {
      const seedEdges = path.map(q => edgesById.get(q.id)!);
      // Graph metadata owns state resources even when a caller supplied an
      // older ETH projection whose quote rows did not carry the plural set.
      if (!allowRepeatedPools) {
        const resources = new Set<string>();
        for (const edge of seedEdges) {
          const current = explicitStateResourceKeys(edge) ?? [edgeInstanceKey(edge)];
          if (current.some(key => resources.has(key))) return;
          current.forEach(key => resources.add(key));
        }
      }
      // The enumerator joins from the signal token using whole-cycle profit,
      // then rotates the completed cycle to this funded execution start.
      if (input.routeEligible && !input.routeEligible(seedEdges)) return;
      if (allowProtocolRepeats && !protocolRepeatEligible(seedEdges)) { protocolRepeatRejected++; return; }
      // All enumerator backends emit closed, continuous, funded cycles from
      // the supplied quotes. Only the numeric conversion may still overflow.
      if (!Number.isFinite(estSpreadBps)) return;
      const flashToken = seedEdges[0]!.tokenIn.toLowerCase();
      const maxBorrow = input.cfg.pricedTokens.get(flashToken)!.maxBorrow;
      // The published effective quote owns P. Pool-depth proxies must not
      // recalculate or cap it; actual funding and amount quotes constrain execution.
      const searchCenter = input.firstEdgeTrialAmount
        ? input.firstEdgeTrialAmount(seedEdges[0]!,path[0]!.den) : path[0]!.den;
      if (searchCenter === null || searchCenter <= 0n || searchCenter > maxBorrow) { capitalRejected++; return; }
      const ringTokens = seedEdges.map(edge => edge.tokenIn.toLowerCase());
      const canonicalRing = canonicalTokenRing(ringTokens);
      const opportunity: BlockScanOpportunity = {
        kind: "block-scan-arb", sourceBlock: input.sourceBlock, stateBlock: input.sourceBlock,
        cycleId: canonicalRing.join("|"), cycleFingerprint: cycleFingerprint(input.sourceBlock, ringTokens),
        seedEdges, flashToken, coarseSpreadBps: estSpreadBps, coarseMaxInput: maxBorrow,
        searchSeed: { startToken: flashToken, searchCenter, maxInput: maxBorrow },
        leavesStandingPosition: pathLeavesStandingPosition(seedEdges), affectedPools: uniqueLowercase(seedEdges.map(edgeVenueIdentity)),
        affectedTokens: canonicalRing,
      };
      const key = directedRouteFingerprint(seedEdges, input.cfg.deduplicateRotations === true);
      // Preserve the existing funding-start representative when rotations are
      // merged. This score must not influence ordering between distinct cycles.
      const entry = { key, opportunity, rotationRank: fundingRotationRank(estSpreadBps, searchCenter, maxBorrow), estSpreadBps };
      const previous = ranked.get(key);
      if (!previous || entry.rotationRank > previous.rotationRank) ranked.set(key, entry);
    },
  }, method, backend);
  const finalizing = Date.now();
  let ordered = [...ranked.values()].sort((a, b) => b.estSpreadBps - a.estSpreadBps ||
    a.key.localeCompare(b.key));
  if (input.rankedRouteEligible) ordered = ordered.filter(entry =>
    input.rankedRouteEligible!(entry.opportunity.seedEdges, entry.opportunity));
  const opportunities = ordered.slice(0, input.cfg.maxCandidates).map(entry => entry.opportunity);
  const result: BlockScanOutcome = {
    outcome: dfs.deadlineHit ? "budget_exceeded" : "ran", stateBlock: input.sourceBlock,
    // Retained contract field; the DFS debug record names its new token-signal meaning.
    scannedPairs: view.comparableTokens, swapTouchedPools: input.swapTouched?.size ?? 0,
    opportunities,
    ...(input.captureCoarseEnumeration ? { coarseEnumeration: ordered.map(entry => entry.opportunity) } : {}),
    selection: { mode: "natural_ranked", enumeratedCount: ordered.length,
      admittedCount: ordered.filter(entry => entry.estSpreadBps >
        (input.cfg.exactAdmissionSpreadBps ?? input.cfg.minSpreadBps)).length,
      selectedCount: opportunities.length, forcedSelectionCount: 0 },
    debug: { skippedVenues: eligibleCount - quotes.length, capitalRejected,
      ...(allowProtocolRepeats ? { protocolRepeatRejected } : {}) },
    enumeration: { algorithm: method === "joint-dfs" ? "joint-dfs" : method === "dfs" ? "paired-dfs" : "paired-layered", backend,
      ...ethViewStatistics(view, input.cfg.minSpreadBps), ...dfs },
  };
  input.onTiming?.({ preprocessing: preprocessingFinished - started, pairs: 0,
    general: finalizing - preprocessingFinished, finalization: Date.now() - finalizing, total: Date.now() - started });
  return result;
}

function readEdgeVenueMid(
  edge: TokenEdge,
  mids: ReadonlyMap<string, ResolvedBlockScanMid>,
): VenueMid | null {
  return mids.get(blockScanEdgeKey(edge)) ?? null;
}

function edgeVenueIdentity(edge: TokenEdge): string {
  if (edge.observationTarget !== undefined || edge.observationPoolId !== undefined) return edgeObservationIdentity(edge);
  if (edge.poolId) return edge.poolId.toLowerCase();
  if (edge.v4PoolKey) return v4PoolId(edge.v4PoolKey).toLowerCase();
  return edge.target.toLowerCase();
}

function scoreRing(
  edges: TokenEdge[],
  mids: ReadonlyMap<string, ResolvedBlockScanMid>,
  trace?: MutableResolvedRingScoreTrace,
): { estSpreadBps: number; maxStartDepth: number } | null {
  if (edges.length === 0) {
    if (trace) rejectResolvedRingScore(trace, "empty_route");
    return null;
  }
  if (!isClosedContinuousRing(edges)) {
    if (trace) rejectResolvedRingScore(trace, "not_closed_continuous");
    return null;
  }
  let logSum = 0;
  let cumulativeMid = 1;
  let maxStartDepth = Infinity;
  for (let edgeIndex = 0; edgeIndex < edges.length; edgeIndex++) {
    const edge = edges[edgeIndex];
    const venue = readEdgeVenueMid(edge, mids);
    if (!venue) {
      if (trace) {
        recordResolvedRingEdge(trace, edge, edgeIndex, cumulativeMid, null);
        rejectResolvedRingScore(trace, "missing_mid", edge, edgeIndex);
      }
      return null;
    }
    if (venue.feeBps >= 10_000) {
      if (trace) {
        recordResolvedRingEdge(trace, edge, edgeIndex, cumulativeMid, venue);
        rejectResolvedRingScore(trace, "fee_out_of_range", edge, edgeIndex);
      }
      return null;
    }
    const adjustedMid = venue.mid * (1 - venue.feeBps / 10_000);
    if (!Number.isFinite(adjustedMid) || adjustedMid <= 0) {
      if (trace) {
        recordResolvedRingEdge(
          trace,
          edge,
          edgeIndex,
          cumulativeMid,
          venue,
          adjustedMid,
        );
        rejectResolvedRingScore(
          trace,
          "invalid_adjusted_mid",
          edge,
          edgeIndex,
        );
      }
      return null;
    }
    const inputDepth = venue.reserveA ?? venue.liquidity;
    if (inputDepth === undefined || inputDepth <= 0n) {
      if (trace) {
        recordResolvedRingEdge(
          trace,
          edge,
          edgeIndex,
          cumulativeMid,
          venue,
          adjustedMid,
          inputDepth,
        );
        rejectResolvedRingScore(
          trace,
          "missing_or_nonpositive_input_depth",
          edge,
          edgeIndex,
        );
      }
      return null;
    }
    if (!Number.isFinite(cumulativeMid) || cumulativeMid <= 0) {
      if (trace) {
        recordResolvedRingEdge(
          trace,
          edge,
          edgeIndex,
          cumulativeMid,
          venue,
          adjustedMid,
          inputDepth,
        );
        rejectResolvedRingScore(
          trace,
          "invalid_cumulative_mid",
          edge,
          edgeIndex,
        );
      }
      return null;
    }
    const startDepth = Number(inputDepth) / cumulativeMid;
    if (trace) {
      recordResolvedRingEdge(
        trace,
        edge,
        edgeIndex,
        cumulativeMid,
        venue,
        adjustedMid,
        inputDepth,
        startDepth,
      );
    }
    if (!Number.isFinite(startDepth) || startDepth <= 0) {
      if (trace) {
        rejectResolvedRingScore(
          trace,
          "invalid_start_depth",
          edge,
          edgeIndex,
        );
      }
      return null;
    }
    maxStartDepth = Math.min(maxStartDepth, startDepth);
    logSum += Math.log(adjustedMid);
    cumulativeMid *= adjustedMid;
  }
  if (!Number.isFinite(logSum) || logSum <= 0) {
    if (trace) rejectResolvedRingScore(trace, "nonpositive_log_return");
    return null;
  }
  if (!Number.isFinite(maxStartDepth)) {
    if (trace) rejectResolvedRingScore(trace, "invalid_start_depth");
    return null;
  }
  const estSpreadBps = (Math.exp(logSum) - 1) * 10_000;
  if (!Number.isFinite(estSpreadBps) || estSpreadBps <= 0) {
    if (trace) rejectResolvedRingScore(trace, "invalid_spread");
    return null;
  }
  return { estSpreadBps, maxStartDepth };
}

/** Coarse spread estimate over one already-resolved state snapshot. */
export function estimateResolvedRingSpreadBps(
  edges: TokenEdge[],
  mids: ReadonlyMap<string, ResolvedBlockScanMid>,
): number | null {
  return scoreRing(edges, mids)?.estSpreadBps ?? null;
}

/**
 * Explain one already-resolved ring without changing scanner enumeration or
 * selection. This legacy depth diagnostic is not a sizing/admission gate for
 * production effective-price enumeration.
 */
export function diagnoseResolvedRingScore(
  edges: TokenEdge[],
  mids: ReadonlyMap<string, ResolvedBlockScanMid>,
): ResolvedRingScoreDiagnosis {
  const trace: MutableResolvedRingScoreTrace = { edges: [] };
  const score = scoreRing(edges, mids, trace);
  if (score) {
    return Object.freeze({
      status: "accepted" as const,
      ...score,
      edges: Object.freeze(trace.edges),
    });
  }
  const rejection = trace.rejection ?? {
    reason: "invalid_spread" as const,
    edgeIndex: null,
    edgeKey: null,
  };
  return Object.freeze({
    status: "rejected" as const,
    ...rejection,
    edges: Object.freeze(trace.edges),
  });
}

interface MutableResolvedRingScoreTrace {
  readonly edges: ResolvedRingEdgeScoreDiagnostic[];
  rejection?: {
    readonly reason: ResolvedRingScoreRejection;
    readonly edgeIndex: number | null;
    readonly edgeKey: string | null;
  };
}

function rejectResolvedRingScore(
  trace: MutableResolvedRingScoreTrace | undefined,
  reason: ResolvedRingScoreRejection,
  edge?: TokenEdge,
  edgeIndex?: number,
): null {
  if (trace) {
    trace.rejection = Object.freeze({
      reason,
      edgeIndex: edgeIndex ?? null,
      edgeKey: edge ? blockScanEdgeKey(edge) : null,
    });
  }
  return null;
}

function recordResolvedRingEdge(
  trace: MutableResolvedRingScoreTrace | undefined,
  edge: TokenEdge,
  edgeIndex: number,
  cumulativeMidBefore: number,
  venue: VenueMid | null,
  adjustedMid: number | null = null,
  inputDepth?: bigint,
  startDepth: number | null = null,
): void {
  if (!trace) return;
  trace.edges.push(Object.freeze({
    edgeIndex,
    edgeKey: blockScanEdgeKey(edge),
    mid: venue?.mid ?? null,
    feeBps: venue?.feeBps ?? null,
    adjustedMid,
    reserveA: venue?.reserveA?.toString() ?? null,
    reserveB: venue?.reserveB?.toString() ?? null,
    liquidity: venue?.liquidity?.toString() ?? null,
    depthProxy: venue?.depthProxy ?? null,
    inputDepth: inputDepth?.toString() ?? null,
    cumulativeMidBefore,
    startDepth,
  }));
}

function isClosedContinuousRing(edges: TokenEdge[]): boolean {
  if (edges.length === 0) return false;
  for (let i = 1; i < edges.length; i++) {
    if (edges[i - 1].tokenOut.toLowerCase() !== edges[i].tokenIn.toLowerCase()) return false;
  }
  return edges[edges.length - 1].tokenOut.toLowerCase() === edges[0].tokenIn.toLowerCase();
}

function uniqueLowercase(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function directedRouteFingerprint(edges: TokenEdge[], deduplicateRotations: boolean): string {
  const parts = edges.map((edge) => {
    if (explicitStateResourceKeys(edge) !== undefined) {
      return JSON.stringify([
        edge.adapterId, edge.target.toLowerCase(), edge.tokenIn.toLowerCase(), edge.tokenOut.toLowerCase(),
        explicitStateResourceKeys(edge), edgeInstanceKey(edge), edgeExecutionVariantKey(edge),
      ]);
    }
    const legacy =
      `${edge.adapterId.toLowerCase()}|${edgeVenueIdentity(edge)}|` +
      `${edge.tokenIn.toLowerCase()}>${edge.tokenOut.toLowerCase()}`;
    const bindingHash =
      validatedRouteImmutableBindingHash(edge.routeBinding);
    return bindingHash === null
      ? legacy
      : `${legacy}|${edgeInstanceKey(edge)}|${bindingHash}`;
  });
  // Ordered identity still suppresses exact duplicates without conflating
  // funding starts, which can have different availability and amount quotes.
  if (!deduplicateRotations || parts.length <= 1) return parts.join(";");
  let canonical = parts.join(";");
  for (let i = 1; i < parts.length; i++) {
    const rotated = [...parts.slice(i), ...parts.slice(0, i)].join(";");
    if (rotated < canonical) canonical = rotated;
  }
  return canonical;
}

function fundingRotationRank(estSpreadBps: number, searchCenter: bigint, maxBorrow: bigint): number {
  // Effective input is positive and funding admission has already checked P <= cap.
  return estSpreadBps * (Number(searchCenter) / Number(maxBorrow));
}

/** Admission policy for SEARCHER_BLOCKSCAN_ALLOW_PROTOCOL_REPEATS_ENABLED.
 *
 * A token may repeat mid-cycle only when a protocol edge (redeem/withdraw/
 * convert) re-introduces it after a pure swap consumed it: `asset -> share`
 * then `share -> asset` is a legitimate redemption close, while `A -> B -> A`
 * swap round-trips stay pruned. Each token may appear at most twice (the
 * closing return to the start is exempt), and a protocol instance already used
 * in the same cycle cannot re-introduce the token (no deposit/redeem wash). */
export function protocolRepeatEligible(edges: readonly TokenEdge[]): boolean {
  if (edges.length === 0) return false;
  const tokens = [...edges.map(edge => edge.tokenIn.toLowerCase()), edges.at(-1)!.tokenOut.toLowerCase()];
  const closing = tokens.length - 1;
  const counts = new Map<string, number>();
  for (let i = 0; i < closing; i++) {
    const token = tokens[i]!;
    const count = (counts.get(token) ?? 0) + 1;
    if (count > 2) return false;
    counts.set(token, count);
  }
  const seen = new Set<string>([tokens[0]!]);
  const instances = new Set<string>();
  for (let i = 1; i < closing; i++) {
    const entering = edges[i - 1]!;
    const resources = explicitStateResourceKeys(entering) ?? [entering.instanceKey ?? ""];
    if (seen.has(tokens[i]!)) {
      if (entering.slotKind !== "protocol") return false;
      if (resources.some(resource => !resource || instances.has(resource))) return false;
    }
    seen.add(tokens[i]!);
    resources.forEach(resource => instances.add(resource));
  }
  return true;
}
