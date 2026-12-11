import type { AdapterRuntimeSnapshot } from "../adapter-runtime-coordinator.js";
import type { RawTokenRate } from "../blockscan-amount-reference.js";
import { createIncrementalBlockScanEthViewBuilder, effectiveEthPricing, publishedEffectiveEnumerationMids } from "../blockscan-eth-view.js";
import {
  effectiveAmountReferences,
  effectiveEnumerationMids,
  effectiveHistoricalRankingById,
  effectiveHistoricalRankingDeltaSince,
  effectiveHistoricalRankingHint,
  effectiveNativeChangesSince,
  effectiveRestoredPoolOrigins,
  isPartialFillQuote,
  type EffectiveEnumerationPricing,
  type EffectiveHistoricalRankingHint,
  type EffectiveMidRow,
  type EffectiveMidSnapshot,
} from "../blockscan-effective-mid.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { isBlockScanConversionEdge } from "../strategy-taxonomy.js";
import { isTrustedPublishedAtomicRuntimeSnapshot } from "../strict-current-runtime-coordinator.js";
import {
  blockScanEdgeKey,
  deterministicHash,
  exactSetHash,
  type VerifiedGraphView,
} from "../venues/blockscan-state-capability.js";
import {
  blockScanSelectionProvenance,
  scanBlockStateFromResolvedMids,
  type BlockScanCoreConfig,
  type BlockScanOutcome,
  type BlockScanScanTiming,
  type ResolvedBlockScanQuote,
  type NaturalBlockScanSelectionProvenance,
} from "./blockscan-scanner-core.js";

export interface ProductionBlockScanInput {
  /** Current-block blockscan lane with funded amount trials and independent final simulation only. */
  readonly allowHistoricalRankingHints?: boolean;
  /**
   * The only production state input. Graph, prices and funding were published
   * together by AdapterRuntimeCoordinator for one canonical generation.
   */
  readonly runtime: AdapterRuntimeSnapshot;
  readonly swapTouched: Set<string> | null;
  readonly cfg: BlockScanCoreConfig;
  readonly routeEligible?: (edges: readonly TokenEdge[]) => boolean;
  readonly rankedRouteEligible?: Parameters<typeof scanBlockStateFromResolvedMids>[0]["rankedRouteEligible"];
  readonly edgeEligible?: (edge: TokenEdge) => boolean;
  readonly poolRevertExcludedEdge?: (edge: TokenEdge) => boolean;
  /** Excludes conversion edges whose effective probe output is < 0.1% of referenceWethInput. */
  readonly excludeDepletedDustQuotes?: boolean;
  readonly captureCoarseEnumeration?: boolean;
  readonly onTiming?: (timing: ProductionBlockScanTiming) => void;
}

export interface ProductionBlockScanTiming {
  readonly sourceBlock: number;
  readonly validationMs: number;
  readonly pricingValidation: AtomicBlockScanPricingValidationTiming | null;
  readonly viewMs: number;
  readonly edgeSelectionMs: number;
  readonly scan: BlockScanScanTiming | null;
  readonly resultMs: number;
  readonly totalMs: number;
}

export interface ProductionBlockScanOutcome extends BlockScanOutcome {
  readonly historicalRankingEdgeIds?: ReadonlySet<string>;
  /** Current independently acquired input references, never ranking-hint amounts. */
  readonly historicalStartTrialAmounts?: ReadonlyMap<string,bigint>;
  readonly completeness: "complete" | "degraded";
  readonly incompleteFamilyIds: readonly string[];
  readonly selectionMode: "production";
  readonly forcedSelectionCount: number;
  readonly selectionProvenance: NaturalBlockScanSelectionProvenance;
}

export interface AtomicBlockScanPricingValidationTiming {
  readonly identity: number;
  readonly coverage: number;
  readonly indexes: number;
  readonly mids: number;
  readonly graphDigest: number;
  readonly total: number;
}

const screenQuoteCache = new WeakMap<object, WeakMap<TokenEdge, ResolvedBlockScanQuote>>();
const restoredOriginHintCache = new WeakMap<EffectiveMidRow, EffectiveHistoricalRankingHint>();
const buildIncrementalScreenEthView = createIncrementalBlockScanEthViewBuilder();

function restoredOriginHintForRow(
  effective: EffectiveMidSnapshot,
  edgeId: string,
  edge: TokenEdge,
  originRow: EffectiveMidRow,
): EffectiveHistoricalRankingHint | undefined {
  const curRow = effective.rows.get(edgeId);
  if (curRow && curRow.status !== "missing-valuation") return undefined;
  if (
    originRow.status !== "quoted" ||
    typeof originRow.amountIn !== "bigint" ||
    originRow.amountIn <= 0n ||
    typeof originRow.amountOut !== "bigint" ||
    originRow.amountOut <= 0n
  ) {
    return undefined;
  }
  if (Object.isFrozen(originRow)) {
    const cached = restoredOriginHintCache.get(originRow);
    if (cached) return cached;
  }
  const built: EffectiveHistoricalRankingHint = Object.freeze({
    kind: "historical-ranking-only",
    edgeId,
    instanceKey: originRow.instanceKey,
    tokenIn: originRow.tokenIn ?? edge.tokenIn.toLowerCase(),
    tokenOut: originRow.tokenOut ?? edge.tokenOut.toLowerCase(),
    amountIn: originRow.amountIn,
    amountOut: originRow.amountOut,
    ...(originRow.amountSpent === undefined ? {} : { amountSpent: originRow.amountSpent }),
    effectiveMid:
      originRow.effectiveMid ?? Number(originRow.amountOut) / Number(originRow.amountIn),
    quotedAt: originRow.quotedAt ?? effective.source,
    receiptHash: originRow.executionVerification?.receiptHash ?? "",
    variantId: originRow.executionVerification?.variantId ?? "",
  });
  if (Object.isFrozen(originRow)) restoredOriginHintCache.set(originRow, built);
  return built;
}
type ScannerEdgeMetaItem = {
  readonly edge: TokenEdge;
  readonly id: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly startupSim: boolean;
  readonly scannerConsumes: boolean;
  readonly isConversion: boolean;
};

type ScannerEdgeStaticIndex = {
  readonly indexById: ReadonlyMap<string, number>;
  readonly indicesByTokenOut: ReadonlyMap<string, readonly number[]>;
};

const scannerEdgeMetaCache = new WeakMap<readonly TokenEdge[], readonly ScannerEdgeMetaItem[]>();
const scannerEdgeStaticIndexCache = new WeakMap<readonly ScannerEdgeMetaItem[], ScannerEdgeStaticIndex>();
const ZERO_PRICING_VALIDATION_TIMING: AtomicBlockScanPricingValidationTiming = Object.freeze({
  identity: 0,
  coverage: 0,
  indexes: 0,
  mids: 0,
  graphDigest: 0,
  total: 0,
});

function getScannerEdgeMeta(edges: readonly TokenEdge[]): readonly ScannerEdgeMetaItem[] {
  const frozen = Object.isFrozen(edges);
  if (frozen) {
    const hit = scannerEdgeMetaCache.get(edges);
    if (hit) return hit;
  }
  const built = edges.map(edge => ({
    edge,
    id: blockScanEdgeKey(edge),
    tokenIn: edge.tokenIn.toLowerCase(),
    tokenOut: edge.tokenOut.toLowerCase(),
    startupSim: edge.executionVerification === "startup-simulation",
    scannerConsumes: scannerConsumesEdge(edge),
    isConversion: isBlockScanConversionEdge(edge),
  }));
  if (frozen && edges.every(e => Object.isFrozen(e))) scannerEdgeMetaCache.set(edges, built);
  return built;
}

function getScannerEdgeStaticIndex(meta: readonly ScannerEdgeMetaItem[]): ScannerEdgeStaticIndex {
  let cached = scannerEdgeStaticIndexCache.get(meta);
  if (cached) return cached;
  const indexById = new Map<string, number>();
  const indicesByTokenOut = new Map<string, number[]>();
  for (let i = 0; i < meta.length; i++) {
    const m = meta[i]!;
    if (!indexById.has(m.id)) indexById.set(m.id, i);
    let bucket = indicesByTokenOut.get(m.tokenOut);
    if (!bucket) {
      bucket = [];
      indicesByTokenOut.set(m.tokenOut, bucket);
    }
    bucket.push(i);
  }
  cached = { indexById, indicesByTokenOut };
  scannerEdgeStaticIndexCache.set(meta, cached);
  return cached;
}

function getHintScreenQuote(hint: EffectiveHistoricalRankingHint, edge: TokenEdge): ResolvedBlockScanQuote {
  if (Object.isFrozen(hint) && Object.isFrozen(edge)) {
    let byEdge = screenQuoteCache.get(hint);
    let quote = byEdge?.get(edge);
    if (!quote) {
      quote = Object.freeze({
        kind: "external-swap",
        pool: hint.instanceKey,
        edges: Object.freeze([edge]),
        mid: hint.effectiveMid,
        feeBps: 0,
        depthProxy: 0,
        quoteAmountIn: hint.amountIn,
        quoteAmountOut: hint.amountOut,
      });
      if (!byEdge) { byEdge = new WeakMap(); screenQuoteCache.set(hint, byEdge); }
      byEdge.set(edge, quote);
    }
    return quote;
  }
  return Object.freeze({
    kind: "external-swap",
    pool: hint.instanceKey,
    edges: Object.freeze([edge]),
    mid: hint.effectiveMid,
    feeBps: 0,
    depthProxy: 0,
    quoteAmountIn: hint.amountIn,
    quoteAmountOut: hint.amountOut,
  });
}

function makeRefStartResolver(
  effective: EffectiveMidSnapshot,
  current: ReadonlyMap<string, ResolvedBlockScanQuote>,
): (tokenIn: string) => bigint | null {
  const references = effectiveAmountReferences(effective);
  const validRefTokens = new Map<string, bigint | null>();
  return (tokenIn: string): bigint | null => {
    const cached = validRefTokens.get(tokenIn);
    if (cached !== undefined) return cached;
    const ref = references?.get(tokenIn);
    let out: bigint | null = null;
    if (ref && ref.amountIn > 0n && (ref.path.length
        ? ref.path.at(-1)!.tokenOut === tokenIn && ref.path.at(-1)!.amountOut === ref.amountIn &&
          ref.path.every(row => {
            const q = current.get(row.edgeId), live = effective.rows.get(row.edgeId);
            return live && q && live.tokenIn === row.tokenIn && live.tokenOut === row.tokenOut &&
              live.quotedAt?.number === effective.source.number && live.quotedAt.generation === effective.source.generation &&
              live.quotedAt.hash.toLowerCase() === effective.source.hash.toLowerCase() &&
              row.quotedAt?.number === effective.source.number && row.quotedAt.generation === effective.source.generation &&
              row.quotedAt.hash.toLowerCase() === effective.source.hash.toLowerCase() &&
              q.quoteAmountIn === row.amountIn && q.quoteAmountOut === row.amountOut;
          })
        : ref.amountIn === effective.referenceWethInput)) {
      out = ref.amountIn;
    }
    validRefTokens.set(tokenIn, out);
    return out;
  };
}

let nextProductionScreenSeq = 0;

let recentProductionScreen: {
  screenSeq: number;
  edges: readonly TokenEdge[];
  sourceBlock: number;
  sourceBlockHash: string;
  generation: number;
  effectiveMids: EffectiveMidSnapshot;
  referenceWethInput: bigint | undefined;
  rankById: ReadonlyMap<string, { readonly hint: EffectiveHistoricalRankingHint; readonly edge: TokenEdge }>;
  byId: Map<string, { hint: EffectiveHistoricalRankingHint; tokenIn: string }>;
  currentQuotes: ReadonlyMap<string, ResolvedBlockScanQuote>;
  mids: Map<string, ResolvedBlockScanQuote>;
  hinted: Set<string>;
  partialFilled: Set<string>;
  startAmounts: Map<string, bigint>;
  hintedByToken: Map<string, Set<string>>;
  refStartByToken: Map<string, bigint | null>;
  activeRefTokens: Set<string>;
  hasRestoredOrigins: boolean;
} | undefined;

function buildIncrementalProductionScreen(
  pricing: EffectiveEnumerationPricing | undefined,
  effective: EffectiveMidSnapshot | undefined,
  edges: readonly TokenEdge[],
  current: ReadonlyMap<string, ResolvedBlockScanQuote>,
): {
  mids: Map<string, ResolvedBlockScanQuote>;
  hinted: Set<string>;
  partialFilled: Set<string>;
  startAmounts: Map<string, bigint>;
  changes?: Map<string, RawTokenRate | undefined>;
  visited?: number;
  screenSeq?: number;
  prevScreenSeq?: number;
  dirtySelectionIds?: ReadonlySet<string>;
  incremental?: boolean;
} | undefined {
  if (!effective?.complete) return undefined;
  const rankById = Object.isFrozen(edges) ? effectiveHistoricalRankingById(effective, edges) : undefined;
  if (!rankById) return createBlockScanHistoricalScreen(effective, edges, current);
  const restoredOrigins = effectiveRestoredPoolOrigins(effective, edges);
  const hasRestoredOrigins = (restoredOrigins?.size ?? 0) > 0;
  const meta = hasRestoredOrigins ? getScannerEdgeMeta(edges) : undefined;
  const staticIndex = meta ? getScannerEdgeStaticIndex(meta) : undefined;
  const resolveEffectiveEntry = (
    id: string,
  ): { readonly hint: EffectiveHistoricalRankingHint; readonly edge: TokenEdge } | undefined => {
    const ranked = rankById.get(id);
    if (ranked) return ranked;
    if (!restoredOrigins || !meta || !staticIndex) return undefined;
    const originRow = restoredOrigins.get(id);
    if (!originRow) return undefined;
    const idx = staticIndex.indexById.get(id);
    if (idx === undefined) return undefined;
    const m = meta[idx]!;
    if (!m.startupSim) return undefined;
    const hint = restoredOriginHintForRow(effective, id, m.edge, originRow);
    return hint ? { hint, edge: m.edge } : undefined;
  };
  const resolveRefStart = makeRefStartResolver(effective, current);
  const prev = recentProductionScreen;
  const forward = prev !== undefined &&
    prev.edges === edges &&
    ((effective.source.number > prev.sourceBlock && effective.source.generation > prev.generation) ||
      (effective.source.number === prev.sourceBlock && effective.source.generation >= prev.generation &&
        effective.source.hash.toLowerCase() === prev.sourceBlockHash.toLowerCase()));

  if (forward && prev) {
    const prevScreenSeq = prev.screenSeq;
    const screenSeq = ++nextProductionScreenSeq;
    const {
      mids,
      hinted,
      partialFilled,
      startAmounts,
      byId,
      hintedByToken,
      refStartByToken,
      activeRefTokens,
    } = prev;
    const changes = new Map<string, RawTokenRate | undefined>();
    const dirtySelectionIds = new Set<string>();
    const maybeEmptyTokens = new Set<string>();
    let visited = 0;

    const applyMid = (id: string, nextQuote: ResolvedBlockScanQuote | undefined) => {
      const priorQuote = mids.get(id);
      if (priorQuote === nextQuote) return;
      visited++;
      dirtySelectionIds.add(id);
      if (!nextQuote) {
        mids.delete(id);
        changes.set(id, undefined);
      } else {
        mids.set(id, nextQuote);
        if (!priorQuote || priorQuote.quoteAmountIn !== nextQuote.quoteAmountIn || priorQuote.quoteAmountOut !== nextQuote.quoteAmountOut) {
          changes.set(id, { num: nextQuote.quoteAmountOut, den: nextQuote.quoteAmountIn });
        }
      }
    };

    const removeHint = (id: string, tokenIn: string) => {
      dirtySelectionIds.add(id);
      byId.delete(id);
      hinted.delete(id);
      partialFilled.delete(id);
      startAmounts.delete(id);
      const tokSet = hintedByToken.get(tokenIn);
      if (tokSet) {
        tokSet.delete(id);
        if (tokSet.size === 0) maybeEmptyTokens.add(tokenIn);
      }
    };

    const upsertHint = (id: string, entry: { readonly hint: EffectiveHistoricalRankingHint; readonly edge: TokenEdge }) => {
      const prior = byId.get(id);
      if (prior?.hint === entry.hint) return;
      dirtySelectionIds.add(id);
      const tokenIn = entry.hint.tokenIn.toLowerCase();
      if (prior && prior.tokenIn !== tokenIn) {
        const prevTokSet = hintedByToken.get(prior.tokenIn);
        if (prevTokSet) {
          prevTokSet.delete(id);
          if (prevTokSet.size === 0) maybeEmptyTokens.add(prior.tokenIn);
        }
      }
      byId.set(id, { hint: entry.hint, tokenIn });
      hinted.add(id);
      if (isPartialFillQuote(entry.hint.amountIn, entry.hint.amountSpent)) partialFilled.add(id);
      else partialFilled.delete(id);
      let tokSet = hintedByToken.get(tokenIn);
      if (!tokSet) { tokSet = new Set(); hintedByToken.set(tokenIn, tokSet); }
      tokSet.add(id);
      maybeEmptyTokens.delete(tokenIn);
      const rs = resolveRefStart(tokenIn);
      if (rs !== null) {
        activeRefTokens.add(tokenIn);
        startAmounts.set(id, rs);
      } else {
        startAmounts.delete(id);
      }
      applyMid(id, getHintScreenQuote(entry.hint, entry.edge));
    };

    const deltaIds = effectiveHistoricalRankingDeltaSince(effective, edges, prev.rankById);
    const nativeDelta =
      prev.currentQuotes !== current && pricing !== undefined
        ? effectiveNativeChangesSince(pricing, prev.effectiveMids)
        : undefined;

    if (prev.currentQuotes !== current) {
      if (nativeDelta !== undefined) {
        for (let i = 0; i < nativeDelta.removals.length; i++) {
          const id = nativeDelta.removals[i]!;
          if (current.has(id)) continue;
          const entry = resolveEffectiveEntry(id);
          if (entry && entry.edge.executionVerification === "startup-simulation") {
            upsertHint(id, entry);
          } else {
            const priorHint = byId.get(id);
            if (priorHint !== undefined) removeHint(id, priorHint.tokenIn);
            applyMid(id, undefined);
          }
        }
        for (let i = 0; i < nativeDelta.updates.length; i++) {
          const [id] = nativeDelta.updates[i]!;
          const quote = current.get(id);
          if (quote !== undefined) {
            const priorHint = byId.get(id);
            if (priorHint !== undefined) removeHint(id, priorHint.tokenIn);
            applyMid(id, quote);
          } else {
            const entry = resolveEffectiveEntry(id);
            if (entry && entry.edge.executionVerification === "startup-simulation") {
              upsertHint(id, entry);
            } else {
              const priorHint = byId.get(id);
              if (priorHint !== undefined) removeHint(id, priorHint.tokenIn);
              applyMid(id, undefined);
            }
          }
        }
      } else {
        for (const id of prev.currentQuotes.keys()) {
          if (!current.has(id)) {
            const entry = resolveEffectiveEntry(id);
            if (entry && entry.edge.executionVerification === "startup-simulation") {
              upsertHint(id, entry);
            } else {
              const priorHint = byId.get(id);
              if (priorHint !== undefined) removeHint(id, priorHint.tokenIn);
              applyMid(id, undefined);
            }
          }
        }
        for (const [id, quote] of current) {
          const priorHint = byId.get(id);
          if (priorHint !== undefined) removeHint(id, priorHint.tokenIn);
          applyMid(id, quote);
        }
      }
    }

    if (deltaIds !== undefined && !hasRestoredOrigins && !prev.hasRestoredOrigins) {
      for (let i = 0; i < deltaIds.length; i++) {
        const id = deltaIds[i]!;
        if (current.has(id)) continue;
        const entry = rankById.get(id);
        if (!entry || entry.edge.executionVerification !== "startup-simulation") {
          const priorHint = byId.get(id);
          if (priorHint !== undefined) removeHint(id, priorHint.tokenIn);
          applyMid(id, undefined);
        } else {
          upsertHint(id, entry);
        }
      }
    } else {
      for (const [id, priorHint] of [...byId.entries()]) {
        if (!resolveEffectiveEntry(id)) {
          removeHint(id, priorHint.tokenIn);
          if (!current.has(id)) applyMid(id, undefined);
        }
      }
      for (const [id, entry] of rankById) {
        if (current.has(id)) continue;
        if (entry.edge.executionVerification !== "startup-simulation") continue;
        upsertHint(id, entry);
      }
      if (restoredOrigins && hasRestoredOrigins) {
        for (const id of restoredOrigins.keys()) {
          if (current.has(id) || rankById.has(id)) continue;
          const entry = resolveEffectiveEntry(id);
          if (entry) upsertHint(id, entry);
        }
      }
    }
    for (const tokenIn of maybeEmptyTokens) {
      const ids = hintedByToken.get(tokenIn);
      if (!ids || ids.size === 0) {
        hintedByToken.delete(tokenIn);
        refStartByToken.delete(tokenIn);
        activeRefTokens.delete(tokenIn);
      }
    }
    const nextReferences = effectiveAmountReferences(effective);
    if (nativeDelta !== undefined && prev.referenceWethInput === effective.referenceWethInput && nextReferences !== undefined) {
      const tokensToRefresh = new Set<string>(activeRefTokens);
      for (const tokenIn of nextReferences.keys()) {
        if (hintedByToken.has(tokenIn)) tokensToRefresh.add(tokenIn);
      }
      for (const tokenIn of tokensToRefresh) {
        const ids = hintedByToken.get(tokenIn);
        if (!ids || ids.size === 0) {
          hintedByToken.delete(tokenIn);
          refStartByToken.delete(tokenIn);
          activeRefTokens.delete(tokenIn);
          continue;
        }
        const nextRef = resolveRefStart(tokenIn);
        if (nextRef !== refStartByToken.get(tokenIn)) {
          refStartByToken.set(tokenIn, nextRef);
          if (nextRef !== null) {
            activeRefTokens.add(tokenIn);
            for (const id of ids) startAmounts.set(id, nextRef);
          } else {
            activeRefTokens.delete(tokenIn);
            for (const id of ids) startAmounts.delete(id);
          }
        }
      }
    } else {
      for (const [tokenIn, ids] of hintedByToken) {
        if (ids.size === 0) {
          hintedByToken.delete(tokenIn);
          refStartByToken.delete(tokenIn);
          activeRefTokens.delete(tokenIn);
          continue;
        }
        const nextRef = resolveRefStart(tokenIn);
        if (nextRef !== refStartByToken.get(tokenIn)) {
          refStartByToken.set(tokenIn, nextRef);
          if (nextRef !== null) {
            activeRefTokens.add(tokenIn);
            for (const id of ids) startAmounts.set(id, nextRef);
          } else {
            activeRefTokens.delete(tokenIn);
            for (const id of ids) startAmounts.delete(id);
          }
        }
      }
    }

    recentProductionScreen = {
      screenSeq,
      edges,
      sourceBlock: effective.source.number,
      sourceBlockHash: effective.source.hash,
      generation: effective.source.generation,
      effectiveMids: effective,
      referenceWethInput: effective.referenceWethInput,
      rankById,
      byId,
      currentQuotes: current,
      mids,
      hinted,
      partialFilled,
      startAmounts,
      hintedByToken,
      refStartByToken,
      activeRefTokens,
      hasRestoredOrigins,
    };
    return hinted.size > 0
      ? {
          mids,
          hinted,
          partialFilled,
          startAmounts,
          changes,
          visited,
          screenSeq,
          prevScreenSeq,
          dirtySelectionIds,
          incremental: true,
        }
      : undefined;
  }

  // Initial full build from rankById (only ~64.7k hinted entries rather than all 125.9k edges)
  const screenSeq = ++nextProductionScreenSeq;
  const byId = new Map<string, { hint: EffectiveHistoricalRankingHint; tokenIn: string }>();
  const mids = new Map<string, ResolvedBlockScanQuote>(current);
  const hinted = new Set<string>();
  const partialFilled = new Set<string>();
  const startAmounts = new Map<string, bigint>();
  const hintedByToken = new Map<string, Set<string>>();
  const refStartByToken = new Map<string, bigint | null>();
  const activeRefTokens = new Set<string>();

  const addInitialHint = (id: string, hint: EffectiveHistoricalRankingHint, edge: TokenEdge) => {
    const tokenIn = hint.tokenIn.toLowerCase();
    byId.set(id, { hint, tokenIn });
    hinted.add(id);
    if (isPartialFillQuote(hint.amountIn, hint.amountSpent)) partialFilled.add(id);
    let tokSet = hintedByToken.get(tokenIn);
    if (!tokSet) { tokSet = new Set(); hintedByToken.set(tokenIn, tokSet); }
    tokSet.add(id);
    const rs = resolveRefStart(tokenIn);
    refStartByToken.set(tokenIn, rs);
    if (rs !== null) {
      activeRefTokens.add(tokenIn);
      startAmounts.set(id, rs);
    }
    mids.set(id, getHintScreenQuote(hint, edge));
  };

  for (const [id, entry] of rankById) {
    if (current.has(id) || entry.edge.executionVerification !== "startup-simulation") continue;
    addInitialHint(id, entry.hint, entry.edge);
  }
  if (restoredOrigins && hasRestoredOrigins && meta && staticIndex) {
    for (const [id, originRow] of restoredOrigins) {
      if (current.has(id) || byId.has(id)) continue;
      const idx = staticIndex.indexById.get(id);
      if (idx === undefined) continue;
      const m = meta[idx]!;
      if (!m.startupSim) continue;
      const hint = restoredOriginHintForRow(effective, id, m.edge, originRow);
      if (!hint) continue;
      addInitialHint(id, hint, m.edge);
    }
  }

  recentProductionScreen = {
    screenSeq,
    edges,
    sourceBlock: effective.source.number,
    sourceBlockHash: effective.source.hash,
    generation: effective.source.generation,
    effectiveMids: effective,
    referenceWethInput: effective.referenceWethInput,
    rankById,
    byId,
    currentQuotes: current,
    mids,
    hinted,
    partialFilled,
    startAmounts,
    hintedByToken,
    refStartByToken,
    activeRefTokens,
    hasRestoredOrigins,
  };
  return hinted.size > 0 ? { mids, hinted, partialFilled, startAmounts, screenSeq, incremental: false } : undefined;
}

/** Private to opportunity screening: never write into the shared current quote map. */
export function createBlockScanHistoricalScreen(effective:EffectiveMidSnapshot|undefined,
  edges:readonly TokenEdge[],current:ReadonlyMap<string,ResolvedBlockScanQuote>){
  let mids:Map<string,ResolvedBlockScanQuote>|undefined;
  const hinted=new Set<string>();
  const partialFilled=new Set<string>();
  const startAmounts=new Map<string,bigint>();
  const references=effective&&effectiveAmountReferences(effective);
  if(effective?.complete) {
    const meta = getScannerEdgeMeta(edges);
    const validRefTokens = new Map<string, bigint | null>();
    const resolveRefStart = (tokenIn: string): bigint | null => {
      const cached = validRefTokens.get(tokenIn);
      if (cached !== undefined) return cached;
      const ref = references?.get(tokenIn);
      let out: bigint | null = null;
      if (ref && ref.amountIn > 0n && (ref.path.length
          ? ref.path.at(-1)!.tokenOut === tokenIn && ref.path.at(-1)!.amountOut === ref.amountIn &&
            ref.path.every(row => {
              const q = current.get(row.edgeId), live = effective.rows.get(row.edgeId);
              return live && q && live.tokenIn === row.tokenIn && live.tokenOut === row.tokenOut &&
                live.quotedAt?.number === effective.source.number && live.quotedAt.generation === effective.source.generation &&
                live.quotedAt.hash.toLowerCase() === effective.source.hash.toLowerCase() &&
                row.quotedAt?.number === effective.source.number && row.quotedAt.generation === effective.source.generation &&
                row.quotedAt.hash.toLowerCase() === effective.source.hash.toLowerCase() &&
                q.quoteAmountIn === row.amountIn && q.quoteAmountOut === row.amountOut;
            })
          : ref.amountIn === effective.referenceWethInput)) {
        out = ref.amountIn;
      }
      validRefTokens.set(tokenIn, out);
      return out;
    };
    const restoredOrigins = effectiveRestoredPoolOrigins(effective, edges);
    for (let i = 0; i < meta.length; i++) {
      const { edge, id, tokenIn, startupSim } = meta[i]!;
      if(!startupSim || current.has(id))continue;
      let hint=effectiveHistoricalRankingHint(effective,edge);
      if(!hint && restoredOrigins){
        const originRow=restoredOrigins.get(id);
        if(originRow)hint=restoredOriginHintForRow(effective,id,edge,originRow);
      }
      if(!hint)continue;
      if(isPartialFillQuote(hint.amountIn,hint.amountSpent))partialFilled.add(id);
      let quote:ResolvedBlockScanQuote|undefined;
      if(Object.isFrozen(hint)&&Object.isFrozen(edge)){
        let byEdge=screenQuoteCache.get(hint);
        quote=byEdge?.get(edge);
        if(!quote){
          quote=Object.freeze({kind:"external-swap",pool:hint.instanceKey,
            edges:Object.freeze([edge]),mid:hint.effectiveMid,feeBps:0,depthProxy:0,
            quoteAmountIn:hint.amountIn,quoteAmountOut:hint.amountOut});
          if(!byEdge){byEdge=new WeakMap();screenQuoteCache.set(hint,byEdge);}
          byEdge.set(edge,quote);
        }
      } else {
        quote=Object.freeze({kind:"external-swap",pool:hint.instanceKey,
          edges:Object.freeze([edge]),mid:hint.effectiveMid,feeBps:0,depthProxy:0,
          quoteAmountIn:hint.amountIn,quoteAmountOut:hint.amountOut});
      }
      (mids??=new Map(current)).set(id,quote);
      hinted.add(id);
      const refStart = resolveRefStart(tokenIn);
      if (refStart !== null) startAmounts.set(id, refStart);
    }
  }
  return mids?{mids,hinted,partialFilled,startAmounts}:undefined;
}

let recentEdgeSelection: {
  graphEdges: readonly TokenEdge[];
  sourceBlock: number;
  sourceBlockHash: string;
  generation: number;
  screenSeq: number | undefined;
  hasMarks: boolean;
  minOutEthWei: bigint;
  resolvedEdgeKeys: readonly string[];
  marks: Map<string, RawTokenRate>;
  includedMask: Uint8Array;
  notIncludedSet: Set<string>;
  dustExcludedSet: Set<string>;
  excludedConversionSet: Set<string>;
} | undefined;

/**
 * Strict production boundary: callers cannot independently supply a graph,
 * cache, block number or partial mid map.
 */
export function detectProductionBlockScanOpportunities(
  input: ProductionBlockScanInput,
): ProductionBlockScanOutcome {
  const started = performance.now();
  let pricingValidation: AtomicBlockScanPricingValidationTiming | null = null;
  let scanTiming: BlockScanScanTiming | null = null;
  if (isTrustedPublishedAtomicRuntimeSnapshot(input.runtime)) {
    assertTrustedPublishedAtomicRuntime(input.runtime);
    pricingValidation = ZERO_PRICING_VALIDATION_TIMING;
  } else {
    assertAtomicRuntime(input.runtime, timing => { pricingValidation = timing; });
  }
  const validated = performance.now();
  const current = effectiveEthPricing(input.runtime.pricing, input.cfg.ethSignalPairsPerToken, input.cfg.allowRepeatedPools);
  const screen=input.allowHistoricalRankingHints
    ?buildIncrementalProductionScreen(input.runtime.pricing,input.runtime.pricing.effectiveMids,input.runtime.graph.edges,current.mids):undefined;
  // Never publish this working view into effective pricing/valuation caches.
  const eth=screen?{mids:screen.mids,view:buildIncrementalScreenEthView(
    {number:input.runtime.sourceBlock,hash:input.runtime.sourceBlockHash,generation:input.runtime.generation},
    input.runtime.graph.edges,screen.mids,
    input.cfg.ethSignalPairsPerToken,input.cfg.allowRepeatedPools,current.view,
    screen.changes,screen.visited)}:current;
  const viewed = performance.now();
  const resolvedEdgeKeysArray = input.runtime.pricing.coverage.resolvedEdgeKeys;
  const resolvedEdgeKeys = getFrozenArraySet(resolvedEdgeKeysArray);
  const graphEdges = input.runtime.graph.edges;
  const edgeMeta = getScannerEdgeMeta(graphEdges);
  const effectiveMids = input.excludeDepletedDustQuotes
    ? input.runtime.pricing.effectiveMids
    : undefined;
  const refWeth = effectiveMids?.referenceWethInput;
  const checkDust = refWeth !== undefined && refWeth > 0n;
  const minOutEthWei = checkDust ? refWeth / 1000n : 0n;
  const marks = checkDust ? eth.view.referenceEthPerRaw : undefined;
  const rows = effectiveMids?.rows;

  let edges: readonly TokenEdge[];
  let excludedEdgeKeys: ReadonlySet<string> | undefined;
  let excludedEdgeKeysAreConversionOnly = false;
  let notIncludedEdgeKeys: ReadonlySet<string> | undefined;

  const frozenGraphEdges = Object.isFrozen(graphEdges) && edgeMeta.length === graphEdges.length;
  const prevSel = recentEdgeSelection;
  const canIncrementalSelect =
    frozenGraphEdges &&
    prevSel !== undefined &&
    prevSel.graphEdges === graphEdges &&
    ((input.runtime.sourceBlock > prevSel.sourceBlock && input.runtime.generation > prevSel.generation) ||
      (input.runtime.sourceBlock === prevSel.sourceBlock &&
        input.runtime.generation >= prevSel.generation &&
        input.runtime.sourceBlockHash.toLowerCase() === prevSel.sourceBlockHash.toLowerCase())) &&
    prevSel.hasMarks === (marks !== undefined) &&
    prevSel.minOutEthWei === minOutEthWei &&
    (screen === undefined
      ? prevSel.screenSeq === undefined
      : screen.incremental === true &&
        screen.screenSeq !== undefined &&
        screen.prevScreenSeq !== undefined &&
        screen.prevScreenSeq === prevSel.screenSeq) &&
    prevSel.resolvedEdgeKeys.length + resolvedEdgeKeysArray.length <= 32_768;

  if (canIncrementalSelect && prevSel !== undefined) {
    const staticIndex = getScannerEdgeStaticIndex(edgeMeta);
    const { indexById, indicesByTokenOut } = staticIndex;
    const dirtySeen = new Uint8Array(edgeMeta.length);
    const dirtyIndices: number[] = [];
    const markDirty = (idx: number | undefined) => {
      if (idx !== undefined && dirtySeen[idx] === 0) {
        dirtySeen[idx] = 1;
        dirtyIndices.push(idx);
      }
    };

    for (let i = 0; i < prevSel.resolvedEdgeKeys.length; i++) {
      markDirty(indexById.get(prevSel.resolvedEdgeKeys[i]!));
    }
    for (let i = 0; i < resolvedEdgeKeysArray.length; i++) {
      markDirty(indexById.get(resolvedEdgeKeysArray[i]!));
    }
    if (screen?.dirtySelectionIds !== undefined) {
      for (const id of screen.dirtySelectionIds) {
        markDirty(indexById.get(id));
      }
    }
    if (marks !== undefined) {
      const changedMarkTokens: string[] = [];
      for (const [tok, prevRate] of prevSel.marks) {
        const nextRate = marks.get(tok);
        if (nextRate === undefined) {
          prevSel.marks.delete(tok);
          changedMarkTokens.push(tok);
        } else if (prevRate.num !== nextRate.num || prevRate.den !== nextRate.den) {
          prevSel.marks.set(tok, nextRate);
          changedMarkTokens.push(tok);
        }
      }
      for (const [tok, nextRate] of marks) {
        if (!prevSel.marks.has(tok)) {
          prevSel.marks.set(tok, nextRate);
          changedMarkTokens.push(tok);
        }
      }
      if (minOutEthWei > 0n) {
        for (let t = 0; t < changedMarkTokens.length; t++) {
          const bucket = indicesByTokenOut.get(changedMarkTokens[t]!);
          if (bucket !== undefined) {
            for (let k = 0; k < bucket.length; k++) markDirty(bucket[k]);
          }
        }
      }
    }

    const { includedMask, notIncludedSet, dustExcludedSet, excludedConversionSet } = prevSel;
    for (let d = 0; d < dirtyIndices.length; d++) {
      const idx = dirtyIndices[d]!;
      const m = edgeMeta[idx]!;
      const isHinted = screen?.hinted.has(m.id) === true;
      const nextIncluded = (!m.scannerConsumes || isHinted || resolvedEdgeKeys.has(m.id)) ? 1 : 0;
      if (includedMask[idx] !== nextIncluded) {
        includedMask[idx] = nextIncluded;
        if (nextIncluded === 0) notIncludedSet.add(m.id);
        else notIncludedSet.delete(m.id);
      }
      let nextDust = false;
      if (nextIncluded === 1 && marks !== undefined) {
        const quote = eth.mids.get(m.id);
        if (quote !== undefined) {
          const partialFill = isHinted
            ? screen!.partialFilled.has(m.id)
            : isPartialFillQuote(quote.quoteAmountIn, rows?.get(m.id)?.amountSpent);
          let dustOutput = quote.quoteAmountOut <= 0n;
          if (!dustOutput && minOutEthWei > 0n) {
            const markOut = marks.get(m.tokenOut);
            if (markOut !== undefined && markOut.num > 0n && markOut.den > 0n) {
              dustOutput = quote.quoteAmountOut * markOut.num < minOutEthWei * markOut.den;
            }
          }
          nextDust = partialFill || dustOutput;
        }
      }
      if (nextDust) dustExcludedSet.add(m.id);
      else dustExcludedSet.delete(m.id);
      if (m.isConversion) {
        if (nextIncluded === 0 || nextDust) excludedConversionSet.add(m.id);
        else excludedConversionSet.delete(m.id);
      }
    }

    // Pass frozen graphEdges directly so frozenConversionIndexCache and
    // isEthViewBuiltFromEdges(view, graphEdges) stay hot even when edge inclusion flips.
    edges = graphEdges;
    excludedEdgeKeys = excludedConversionSet.size > 0 ? excludedConversionSet : undefined;
    excludedEdgeKeysAreConversionOnly = true;
    notIncludedEdgeKeys = notIncludedSet.size > 0 ? notIncludedSet : undefined;
    recentEdgeSelection = {
      graphEdges,
      sourceBlock: input.runtime.sourceBlock,
      sourceBlockHash: input.runtime.sourceBlockHash,
      generation: input.runtime.generation,
      screenSeq: screen?.screenSeq,
      hasMarks: marks !== undefined,
      minOutEthWei,
      resolvedEdgeKeys: resolvedEdgeKeysArray,
      marks: prevSel.marks,
      includedMask,
      notIncludedSet,
      dustExcludedSet,
      excludedConversionSet,
    };
  } else if (frozenGraphEdges) {
    const includedMask = new Uint8Array(edgeMeta.length);
    const notIncludedSet = new Set<string>();
    const dustExcludedSet = new Set<string>();
    const excludedConversionSet = new Set<string>();
    for (let i = 0; i < edgeMeta.length; i++) {
      const m = edgeMeta[i]!;
      const isHinted = screen?.hinted.has(m.id) === true;
      if (m.scannerConsumes && !isHinted && !resolvedEdgeKeys.has(m.id)) {
        notIncludedSet.add(m.id);
        if (m.isConversion) excludedConversionSet.add(m.id);
        continue;
      }
      includedMask[i] = 1;
      let isDust = false;
      if (marks !== undefined) {
        const quote = eth.mids.get(m.id);
        if (quote) {
          const partialFill = isHinted
            ? screen!.partialFilled.has(m.id)
            : isPartialFillQuote(quote.quoteAmountIn, rows?.get(m.id)?.amountSpent);
          let dustOutput = quote.quoteAmountOut <= 0n;
          if (!dustOutput && minOutEthWei > 0n) {
            const markOut = marks.get(m.tokenOut);
            if (markOut !== undefined && markOut.num > 0n && markOut.den > 0n) {
              dustOutput = quote.quoteAmountOut * markOut.num < minOutEthWei * markOut.den;
            }
          }
          isDust = partialFill || dustOutput;
        }
      }
      if (isDust) {
        dustExcludedSet.add(m.id);
        if (m.isConversion) excludedConversionSet.add(m.id);
      }
    }
    edges = graphEdges;
    excludedEdgeKeys = excludedConversionSet.size > 0 ? excludedConversionSet : undefined;
    excludedEdgeKeysAreConversionOnly = true;
    notIncludedEdgeKeys = notIncludedSet.size > 0 ? notIncludedSet : undefined;
    if (screen === undefined || screen.screenSeq !== undefined) {
      recentEdgeSelection = {
        graphEdges,
        sourceBlock: input.runtime.sourceBlock,
        sourceBlockHash: input.runtime.sourceBlockHash,
        generation: input.runtime.generation,
        screenSeq: screen?.screenSeq,
        hasMarks: marks !== undefined,
        minOutEthWei,
        resolvedEdgeKeys: resolvedEdgeKeysArray,
        marks: marks !== undefined ? new Map(marks) : new Map(),
        includedMask,
        notIncludedSet,
        dustExcludedSet,
        excludedConversionSet,
      };
    } else {
      recentEdgeSelection = undefined;
    }
  } else {
    const selectedMutable: TokenEdge[] = [];
    const dustExcludedSet = new Set<string>();
    for (let i = 0; i < edgeMeta.length; i++) {
      const m = edgeMeta[i]!;
      const isHinted = screen?.hinted.has(m.id) === true;
      if (m.scannerConsumes && !isHinted && !resolvedEdgeKeys.has(m.id)) continue;
      selectedMutable.push(m.edge);
      if (marks !== undefined) {
        const quote = eth.mids.get(m.id);
        if (!quote) continue;
        const partialFill = isHinted
          ? screen!.partialFilled.has(m.id)
          : isPartialFillQuote(quote.quoteAmountIn, rows?.get(m.id)?.amountSpent);
        let dustOutput = quote.quoteAmountOut <= 0n;
        if (!dustOutput && minOutEthWei > 0n) {
          const markOut = marks.get(m.tokenOut);
          if (markOut !== undefined && markOut.num > 0n && markOut.den > 0n) {
            dustOutput = quote.quoteAmountOut * markOut.num < minOutEthWei * markOut.den;
          }
        }
        if (partialFill || dustOutput) {
          dustExcludedSet.add(m.id);
        }
      }
    }
    edges = Object.freeze(selectedMutable);
    excludedEdgeKeys = dustExcludedSet.size > 0 ? dustExcludedSet : undefined;
    recentEdgeSelection = undefined;
  }
  const selected = performance.now();
  const outcome = scanBlockStateFromResolvedMids({
    edges,
    sourceBlock: input.runtime.sourceBlock,
    swapTouched: input.swapTouched,
    cfg: input.cfg,
    mids: eth.mids,
    ethView: eth.view,
    ...(screen?{firstEdgeTrialAmount:(edge:TokenEdge,quoted:bigint)=>{
      const id=blockScanEdgeKey(edge);
      return screen.hinted.has(id)?(screen.startAmounts.get(id)??null):quoted;
    }}:{}),
    routeEligible: input.routeEligible,
    rankedRouteEligible: input.rankedRouteEligible,
    edgeEligible: input.edgeEligible,
    ...(excludedEdgeKeys ? { excludedEdgeKeys } : {}),
    ...(excludedEdgeKeysAreConversionOnly ? { excludedEdgeKeysAreConversionOnly: true } : {}),
    ...(notIncludedEdgeKeys ? { notIncludedEdgeKeys } : {}),
    poolRevertExcludedEdge: input.poolRevertExcludedEdge,
    captureCoarseEnumeration: input.captureCoarseEnumeration,
    onTiming: timing => { scanTiming = timing; },
  });
  const scanned = performance.now();
  const result = Object.freeze({
    ...outcome,
    ...(screen?{historicalRankingEdgeIds:screen.hinted,historicalStartTrialAmounts:screen.startAmounts}:{}),
    completeness: input.runtime.completeness,
    incompleteFamilyIds: input.runtime.pricing.incompleteFamilyIds,
    selectionMode: "production" as const,
    forcedSelectionCount: outcome.selection.forcedSelectionCount,
    selectionProvenance: blockScanSelectionProvenance(
      outcome,
      input.cfg.maxCandidates,
    ),
  });
  const finished = performance.now();
  const timing: ProductionBlockScanTiming = {
    sourceBlock: input.runtime.sourceBlock,
    validationMs: validated - started, pricingValidation,
    viewMs: viewed - validated, edgeSelectionMs: selected - viewed,
    scan: scanTiming, resultMs: finished - scanned, totalMs: finished - started,
  };
  try {
    input.onTiming?.(timing);
    if (process.env.SEARCHER_STATE_LATENCY_DIAGNOSTICS === "1") {
      console.log(`[searcher/blockscan-enumeration-timing] ${JSON.stringify(timing)}`);
    }
  } catch { /* Observability must not affect candidate selection. */ }
  return result;
}

export function assertAtomicBlockScanRuntime(
  runtime: AdapterRuntimeSnapshot,
): void {
  assertAtomicRuntime(runtime);
}

function assertTrustedPublishedAtomicRuntime(runtime: AdapterRuntimeSnapshot): void {
  const { graph, pricing, funding } = runtime;
  assertEqualNumber("generation", [
    runtime.generation,
    graph.generation,
    pricing.generation,
    pricing.graph.generation,
    funding.generation,
  ]);
  assertEqualNumber("source block", [
    runtime.sourceBlock,
    graph.sourceBlock,
    pricing.sourceBlock,
    pricing.graph.sourceBlock,
    funding.sourceBlock,
  ]);
  assertEqualString("source block hash", [
    runtime.sourceBlockHash,
    graph.sourceBlockHash,
    pricing.sourceBlockHash,
    pricing.graph.sourceBlockHash,
    funding.sourceBlockHash,
  ]);
  assertEqualString("graph id", [graph.id, pricing.graph.id]);
  assertEqualString("graph edge hash", [graph.orderedEdgeHash, pricing.graph.orderedEdgeHash]);
  assertEqualString("graph metadata hash", [graph.metadataHash, pricing.graph.metadataHash]);
  assertEqualString("graph ownership hash", [graph.ownershipHash, pricing.graph.ownershipHash]);

  const rawSource = pricing.rawMidSource;
  if (
    rawSource !== undefined &&
    (!Number.isSafeInteger(rawSource.number) ||
      rawSource.number < 0 ||
      !Number.isSafeInteger(rawSource.generation) ||
      rawSource.generation < 0 ||
      !/^0x[0-9a-f]{64}$/i.test(rawSource.hash) ||
      rawSource.number > pricing.sourceBlock ||
      rawSource.generation > pricing.generation ||
      (rawSource.number === pricing.sourceBlock &&
        rawSource.hash.toLowerCase() !== pricing.sourceBlockHash.toLowerCase()))
  ) {
    throw new Error("production scanner rejected invalid startup raw reference source");
  }

  const coverage = pricing.coverage;
  if (
    coverage.expectedStateKeys.length !== coverage.resolvedStateKeys.length + coverage.unresolvedStateKeys.length ||
    coverage.expectedReadKeys.length !== coverage.resolvedReadKeys.length + coverage.unresolvedReadKeys.length ||
    coverage.expectedEdgeKeys.length !==
      coverage.resolvedEdgeKeys.length + coverage.unresolvedEdgeKeys.length + coverage.unavailableEdgeKeys.length
  ) {
    throw new Error("production scanner rejected non-partitioned pricing coverage");
  }
  if (
    pricing.coverageByReadKey.size !== coverage.expectedReadKeys.length ||
    pricing.freshnessByReadKey.size !== coverage.resolvedReadKeys.length
  ) {
    throw new Error("production scanner rejected incomplete read-key coverage/freshness");
  }
  if (pricing.coverageByEdgeKey.size !== coverage.expectedEdgeKeys.length) {
    throw new Error("production scanner rejected incomplete edge availability coverage");
  }
  const currentEnumMids = rawSource === undefined
    ? pricing.mids
    : (publishedEffectiveEnumerationMids(pricing) ?? effectiveEnumerationMids(pricing));
  if (currentEnumMids.size !== coverage.resolvedEdgeKeys.length) {
    throw new Error("production scanner rejected non-exact atomic mid coverage");
  }

  const fundingCoverage = funding.coverage;
  if (
    fundingCoverage.expectedKeys.length !== fundingCoverage.resolvedKeys.length + fundingCoverage.unresolvedKeys.length ||
    funding.coverageByFundingId.size !== fundingCoverage.expectedKeys.length ||
    funding.freshnessByFundingId.size !== fundingCoverage.resolvedKeys.length ||
    funding.sources.size > fundingCoverage.resolvedKeys.length
  ) {
    throw new Error("production scanner rejected funding coverage/freshness");
  }

  if (runtime.completeness === "complete") {
    assertCompleteCoverage("state keys", coverage.unresolvedStateKeys);
    assertCompleteCoverage("read keys", coverage.unresolvedReadKeys);
    assertCompleteCoverage("edge keys", coverage.unresolvedEdgeKeys);
    assertCompleteCoverage("funding keys", fundingCoverage.unresolvedKeys);
    if (pricing.incompleteFamilyIds.length > 0) {
      throw new Error("complete runtime contains incomplete pricing families");
    }
  } else if (
    pricing.incompleteFamilyIds.length === 0 &&
    fundingCoverage.unresolvedKeys.length === 0
  ) {
    throw new Error("degraded runtime has no incomplete pricing family");
  }
}

function assertAtomicRuntime(runtime: AdapterRuntimeSnapshot,
  onPricingTiming?: (timing: AtomicBlockScanPricingValidationTiming) => void): void {
  const { graph, pricing, funding } = runtime;
  assertAtomicBlockScanPricingView(graph, pricing, onPricingTiming);
  assertEqualNumber("generation", [
    runtime.generation,
    graph.generation,
    funding.generation,
  ]);
  assertEqualNumber("source block", [
    runtime.sourceBlock,
    graph.sourceBlock,
    funding.sourceBlock,
  ]);
  assertEqualString("source block hash", [
    runtime.sourceBlockHash,
    graph.sourceBlockHash,
    funding.sourceBlockHash,
  ]);
  if (runtime.completeness === "complete") {
    assertCompleteCoverage("state keys", pricing.coverage.unresolvedStateKeys);
    assertCompleteCoverage("read keys", pricing.coverage.unresolvedReadKeys);
    assertCompleteCoverage("edge keys", pricing.coverage.unresolvedEdgeKeys);
    if (pricing.incompleteFamilyIds.length > 0) {
      throw new Error("complete runtime contains incomplete pricing families");
    }
  } else if (
    pricing.incompleteFamilyIds.length === 0 &&
    funding.coverage.unresolvedKeys.length === 0
  ) {
    throw new Error("degraded runtime has no incomplete pricing family");
  }

  const fundingCoverage = funding.coverage;
  assertCoverageIntegrity(
    "funding keys",
    fundingCoverage.expectedKeys,
    fundingCoverage.resolvedKeys,
    fundingCoverage.unresolvedKeys,
    fundingCoverage.expectedHash,
    fundingCoverage.resolvedHash,
    fundingCoverage.unresolvedHash,
  );
  if (
    funding.coverageByFundingId.size !== fundingCoverage.expectedKeys.length ||
    funding.freshnessByFundingId.size !== fundingCoverage.resolvedKeys.length ||
    fundingCoverage.expectedKeys.some((fundingId) => {
      const expectedStatus = fundingCoverage.resolvedKeys.includes(fundingId)
        ? "resolved"
        : "unresolved";
      return funding.coverageByFundingId.get(fundingId)?.status !== expectedStatus;
    }) ||
    fundingCoverage.resolvedKeys.some(
      (fundingId) => !funding.freshnessByFundingId.has(fundingId),
    )
  ) {
    throw new Error("production scanner rejected funding coverage/freshness");
  }
  for (const source of funding.sources.values()) {
    if (
      !source.fundingId ||
      !fundingCoverage.resolvedKeys.includes(source.fundingId)
    ) {
      throw new Error("production scanner rejected unresolved funding source");
    }
  }
  if (runtime.completeness === "complete") {
    assertCompleteCoverage("funding keys", fundingCoverage.unresolvedKeys);
  }
}

/**
 * Shared strict boundary for normal source-N production and the branded
 * N-1 coarse-only lane. It validates graph/pricing atomicity without
 * accepting or constructing a mixed-source funding snapshot.
 */
export function assertAtomicBlockScanPricingView(
  graph: VerifiedGraphView,
  pricing: BlockScanStateSnapshot,
  onTiming?: (timing: AtomicBlockScanPricingValidationTiming) => void,
): void {
  const startedAtMs = Date.now();
  assertEqualNumber("generation", [
    graph.generation,
    pricing.generation,
    pricing.graph.generation,
  ]);
  assertEqualNumber("source block", [
    graph.sourceBlock,
    pricing.sourceBlock,
    pricing.graph.sourceBlock,
  ]);
  assertEqualString("source block hash", [
    graph.sourceBlockHash,
    pricing.sourceBlockHash,
    pricing.graph.sourceBlockHash,
  ]);
  assertEqualString("graph id", [graph.id, pricing.graph.id]);
  assertEqualString("graph edge hash", [
    graph.orderedEdgeHash,
    pricing.graph.orderedEdgeHash,
  ]);
  assertEqualString("graph metadata hash", [
    graph.metadataHash,
    pricing.graph.metadataHash,
  ]);
  assertEqualString("graph ownership hash", [
    graph.ownershipHash,
    pricing.graph.ownershipHash,
  ]);
  const identityFinishedAtMs = Date.now();

  const coverage = pricing.coverage;
  const cachedCoverage = getVerifiedFrozenCoverage(coverage);
  let readSets: { resolved: ReadonlySet<string> };
  let edgeSets: { resolved: ReadonlySet<string>; unavailable: ReadonlySet<string> };
  if (cachedCoverage) {
    readSets = { resolved: cachedCoverage.readResolved };
    edgeSets = {
      resolved: cachedCoverage.edgeResolved,
      unavailable: cachedCoverage.edgeUnavailable,
    };
  } else {
    assertCoverageIntegrity(
      "state keys",
      coverage.expectedStateKeys,
      coverage.resolvedStateKeys,
      coverage.unresolvedStateKeys,
      coverage.expectedStateKeyHash,
      coverage.resolvedStateKeyHash,
      coverage.unresolvedStateKeyHash,
      [],
      exactSetHash([]),
      false,
    );
    const computedReads = assertCoverageIntegrity(
      "read keys",
      coverage.expectedReadKeys,
      coverage.resolvedReadKeys,
      coverage.unresolvedReadKeys,
      coverage.expectedReadKeyHash,
      coverage.resolvedReadKeyHash,
      coverage.unresolvedReadKeyHash,
    );
    const computedEdges = assertCoverageIntegrity(
      "edge keys",
      coverage.expectedEdgeKeys,
      coverage.resolvedEdgeKeys,
      coverage.unresolvedEdgeKeys,
      coverage.expectedEdgeKeyHash,
      coverage.resolvedEdgeKeyHash,
      coverage.unresolvedEdgeKeyHash,
      coverage.unavailableEdgeKeys,
      coverage.unavailableEdgeKeyHash,
    );
    rememberVerifiedFrozenCoverage(coverage, computedReads.resolved, computedEdges.resolved, computedEdges.unavailable);
    readSets = computedReads;
    edgeSets = computedEdges;
  }
  const coverageFinishedAtMs = Date.now();

  const resolvedReadSet = readSets.resolved;
  const resolvedEdgeSet = edgeSets.resolved;
  const unavailableEdgeSet = edgeSets.unavailable;
  const readSorted = isCanonicalSortedArray(coverage.expectedReadKeys) && isCanonicalSortedArray(coverage.resolvedReadKeys);
  let readCoverageMismatch =
    pricing.coverageByReadKey.size !== coverage.expectedReadKeys.length ||
    pricing.freshnessByReadKey.size !== coverage.resolvedReadKeys.length;
  if (!readCoverageMismatch) {
    if (readSorted) {
      let r = 0;
      const rKeys = coverage.resolvedReadKeys;
      const rLen = rKeys.length;
      for (let i = 0; i < coverage.expectedReadKeys.length; i++) {
        const readKey = coverage.expectedReadKeys[i]!;
        const isResolved = r < rLen && rKeys[r] === readKey;
        if (isResolved) {
          r++;
          if (!pricing.freshnessByReadKey.has(readKey)) { readCoverageMismatch = true; break; }
        }
        if (pricing.coverageByReadKey.get(readKey)?.status !== (isResolved ? "resolved" : "unresolved")) {
          readCoverageMismatch = true;
          break;
        }
      }
    } else {
      readCoverageMismatch =
        coverage.expectedReadKeys.some((readKey) => {
          const expectedStatus = resolvedReadSet.has(readKey) ? "resolved" : "unresolved";
          return pricing.coverageByReadKey.get(readKey)?.status !== expectedStatus;
        }) ||
        coverage.resolvedReadKeys.some((readKey) => !pricing.freshnessByReadKey.has(readKey));
    }
  }
  if (readCoverageMismatch) {
    throw new Error(
      "production scanner rejected incomplete read-key coverage/freshness",
    );
  }
  const edgeSorted =
    isCanonicalSortedArray(coverage.expectedEdgeKeys) &&
    isCanonicalSortedArray(coverage.resolvedEdgeKeys) &&
    isCanonicalSortedArray(coverage.unavailableEdgeKeys);
  let edgeCoverageMismatch = pricing.coverageByEdgeKey.size !== coverage.expectedEdgeKeys.length;
  if (!edgeCoverageMismatch) {
    if (edgeSorted) {
      let r = 0, x = 0;
      const rKeys = coverage.resolvedEdgeKeys, rLen = rKeys.length;
      const xKeys = coverage.unavailableEdgeKeys, xLen = xKeys.length;
      for (let i = 0; i < coverage.expectedEdgeKeys.length; i++) {
        const edgeKey = coverage.expectedEdgeKeys[i]!;
        let expectedStatus: "resolved" | "rejected" | "unresolved";
        if (r < rLen && rKeys[r] === edgeKey) { r++; expectedStatus = "resolved"; }
        else if (x < xLen && xKeys[x] === edgeKey) { x++; expectedStatus = "rejected"; }
        else expectedStatus = "unresolved";
        const actual = pricing.coverageByEdgeKey.get(edgeKey);
        if (
          actual?.status !== expectedStatus ||
          (expectedStatus === "rejected" && (actual?.status !== "rejected" || actual.reason.trim().length === 0))
        ) {
          edgeCoverageMismatch = true;
          break;
        }
      }
    } else {
      edgeCoverageMismatch = coverage.expectedEdgeKeys.some((edgeKey) => {
        const expectedStatus = resolvedEdgeSet.has(edgeKey)
          ? "resolved"
          : unavailableEdgeSet.has(edgeKey)
          ? "rejected"
          : "unresolved";
        const actual = pricing.coverageByEdgeKey.get(edgeKey);
        return actual?.status !== expectedStatus ||
          expectedStatus === "rejected" &&
            (actual?.status !== "rejected" || actual.reason.trim().length === 0);
      });
    }
  }
  if (edgeCoverageMismatch) {
    throw new Error(
      "production scanner rejected incomplete edge availability coverage",
    );
  }
  const indexesFinishedAtMs = Date.now();
  const rawSource = pricing.rawMidSource;
  if (rawSource !== undefined && (
    !Number.isSafeInteger(rawSource.number) || rawSource.number < 0 ||
    !Number.isSafeInteger(rawSource.generation) || rawSource.generation < 0 ||
    !/^0x[0-9a-f]{64}$/i.test(rawSource.hash) ||
    rawSource.number > pricing.sourceBlock || rawSource.generation > pricing.generation ||
    (rawSource.number === pricing.sourceBlock &&
      rawSource.hash.toLowerCase() !== pricing.sourceBlockHash.toLowerCase())
  )) throw new Error("production scanner rejected invalid startup raw reference source");
  // New publications explicitly separate old sizing marks from current amounts.
  // Validate current coverage against effective quotes, never the startup map.
  const currentEnumMids = rawSource === undefined
    ? pricing.mids
    : (publishedEffectiveEnumerationMids(pricing) ?? effectiveEnumerationMids(pricing));
  let midCoverageMismatch = currentEnumMids.size !== resolvedEdgeSet.size;
  if (!midCoverageMismatch) {
    for (const edgeKey of currentEnumMids.keys()) {
      if (!resolvedEdgeSet.has(edgeKey)) {
        midCoverageMismatch = true;
        break;
      }
    }
  }
  if (midCoverageMismatch) {
    throw new Error(
      "production scanner rejected non-exact atomic mid coverage",
    );
  }
  const midsFinishedAtMs = Date.now();
  const cachedDigest = Object.isFrozen(graph.edges) ? verifiedGraphDigestCache.get(graph.edges) : undefined;
  if (
    cachedDigest &&
    cachedDigest.stateKeyMap === pricing.pricingStateKeyByEdgeKey &&
    cachedDigest.expectedEdgeKeyHash === coverage.expectedEdgeKeyHash &&
    cachedDigest.scannerEdgeCount === graph.scannerEdgeCount &&
    cachedDigest.scannerEdgeKeyHash === graph.scannerEdgeKeyHash
  ) {
    // Static frozen graph topology & pricing state key index already proved exact set equality.
  } else {
    // Coverage's expected hash has already been verified above. Prove exact set
    // equality against the actual graph, including duplicate rejection, instead
    // of sorting/hashing that same set again. Never trust the graph header alone.
    const mutableExpected = new Set(coverage.expectedEdgeKeys);
    let pricingEdgeCount = 0;
    const scannerEdgeKeys: string[] = [];
    let invalidPricingEdge = false;
    for (const edge of graph.edges) {
      const scanner = scannerConsumesEdge(edge);
      const key = blockScanEdgeKey(edge);
      if (scanner) scannerEdgeKeys.push(key);
      if (!scanner && !pricing.pricingStateKeyByEdgeKey?.has(key)) continue;
      // Consume only this invocation's validation set, never snapshot data.
      // Missing membership also detects a duplicate after its first occurrence.
      if (!mutableExpected.delete(key)) invalidPricingEdge = true;
      pricingEdgeCount++;
    }
    const exactPricingGraph = !invalidPricingEdge && mutableExpected.size === 0;
    // Scanner keys are a subset of pricing keys. Equal cardinality after exact
    // set validation proves equality; mixed graphs retain their own scanner hash.
    const scannerHash = exactPricingGraph && scannerEdgeKeys.length === pricingEdgeCount
      ? coverage.expectedEdgeKeyHash : exactSetHash(scannerEdgeKeys);
    if (
      !exactPricingGraph ||
      scannerEdgeKeys.length !== graph.scannerEdgeCount ||
      scannerHash !== graph.scannerEdgeKeyHash
    ) {
      throw new Error(
        "production scanner missing current-N mid or pricing coverage does not exactly match its graph",
      );
    }
    if (Object.isFrozen(graph.edges)) {
      verifiedGraphDigestCache.set(graph.edges, {
        stateKeyMap: pricing.pricingStateKeyByEdgeKey,
        expectedEdgeKeyHash: coverage.expectedEdgeKeyHash,
        scannerEdgeCount: graph.scannerEdgeCount,
        scannerEdgeKeyHash: graph.scannerEdgeKeyHash,
      });
    }
  }
  const finishedAtMs = Date.now();
  onTiming?.(Object.freeze({
    identity: Math.max(0, identityFinishedAtMs - startedAtMs),
    coverage: Math.max(0, coverageFinishedAtMs - identityFinishedAtMs),
    indexes: Math.max(0, indexesFinishedAtMs - coverageFinishedAtMs),
    mids: Math.max(0, midsFinishedAtMs - indexesFinishedAtMs),
    graphDigest: Math.max(0, finishedAtMs - midsFinishedAtMs),
    total: Math.max(0, finishedAtMs - startedAtMs),
  }));
}

function scannerConsumesEdge(edge: {
  readonly slotKind: string;
  readonly leavesStandingPosition: boolean;
}): boolean {
  return edge.slotKind === "swap" ||
    (edge.slotKind === "protocol" && !edge.leavesStandingPosition);
}

function assertCoverageIntegrity(
  label: string,
  expected: readonly string[],
  resolved: readonly string[],
  unresolved: readonly string[],
  expectedHash: string,
  resolvedHash: string,
  unresolvedHash: string,
  unavailable: readonly string[] = [],
  unavailableHash: string = exactSetHash([]),
  buildSets = true,
): { resolved: ReadonlySet<string>; unavailable: ReadonlySet<string> } {
  const expMeta = canonicalSetHashWithOrder(label, expected);
  const resMeta = canonicalSetHashWithOrder(label, resolved);
  const unrMeta = canonicalSetHashWithOrder(label, unresolved);
  const unavMeta = canonicalSetHashWithOrder(label, unavailable);
  if (
    expMeta.digest !== expectedHash ||
    resMeta.digest !== resolvedHash ||
    unrMeta.digest !== unresolvedHash ||
    unavMeta.digest !== unavailableHash
  ) {
    throw new Error(`production scanner rejected invalid ${label} coverage hash`);
  }
  if (expMeta.canonicalSorted && resMeta.canonicalSorted && unrMeta.canonicalSorted && unavMeta.canonicalSorted) {
    const rLen = resolved.length, uLen = unresolved.length, xLen = unavailable.length;
    if (rLen + uLen + xLen !== expected.length) {
      throw new Error(`production scanner rejected non-partitioned ${label} coverage`);
    }
    let r = 0, u = 0, x = 0;
    for (let i = 0; i < expected.length; i++) {
      const k = expected[i]!;
      if (r < rLen && resolved[r] === k) r++;
      else if (u < uLen && unresolved[u] === k) u++;
      else if (x < xLen && unavailable[x] === k) x++;
      else throw new Error(`production scanner rejected non-partitioned ${label} coverage`);
    }
    if (r !== rLen || u !== uLen || x !== xLen) {
      throw new Error(`production scanner rejected non-partitioned ${label} coverage`);
    }
    if (!buildSets) return { resolved: emptyReadonlySet, unavailable: emptyReadonlySet };
    return {
      resolved: getFrozenArraySet(resolved),
      unavailable: unavailable.length === 0 ? emptyReadonlySet : getFrozenArraySet(unavailable),
    };
  }
  const expectedSet = getFrozenArraySet(expected);
  const resolvedSet = getFrozenArraySet(resolved);
  const unresolvedSet = new Set(unresolved);
  const unavailableSet = unavailable.length === 0 ? emptyReadonlySet : getFrozenArraySet(unavailable);
  if (
    resolved.some(
      (key) => unresolvedSet.has(key) || unavailableSet.has(key),
    ) ||
    unresolved.some((key) => unavailableSet.has(key)) ||
    (resolvedSet.size + unresolvedSet.size + unavailableSet.size !== expectedSet.size &&
      expected.some(
        (key) =>
          !resolvedSet.has(key) &&
          !unresolvedSet.has(key) &&
          !unavailableSet.has(key),
      )) ||
    resolved.some((key) => !expectedSet.has(key)) ||
    unresolved.some((key) => !expectedSet.has(key)) ||
    unavailable.some((key) => !expectedSet.has(key))
  ) {
    throw new Error(`production scanner rejected non-partitioned ${label} coverage`);
  }
  return { resolved: resolvedSet, unavailable: unavailableSet };
}

const emptyReadonlySet: ReadonlySet<string> = Object.freeze(new Set<string>());
const frozenArraySetCache = new WeakMap<readonly string[], ReadonlySet<string>>();
function getFrozenArraySet(values: readonly string[]): ReadonlySet<string> {
  if (values.length === 0) return emptyReadonlySet;
  if (!Object.isFrozen(values)) return new Set(values);
  let cached = frozenArraySetCache.get(values);
  if (!cached) {
    cached = new Set(values);
    frozenArraySetCache.set(values, cached);
  }
  return cached;
}

const verifiedGraphDigestCache = new WeakMap<readonly TokenEdge[], {
  readonly stateKeyMap: BlockScanStateSnapshot["pricingStateKeyByEdgeKey"];
  readonly expectedEdgeKeyHash: string;
  readonly scannerEdgeCount: number;
  readonly scannerEdgeKeyHash: string;
}>();
const frozenSetHashCache = new WeakMap<readonly string[], { digest: string; canonicalSorted: boolean }>();
const verifiedCoverageCache = new WeakMap<object, {
  seal: string;
  readResolved: ReadonlySet<string>;
  edgeResolved: ReadonlySet<string>;
  edgeUnavailable: ReadonlySet<string>;
}>();

function isCanonicalSortedArray(values: readonly string[]): boolean {
  if (values.length <= 1) return true;
  const cached = Object.isFrozen(values) ? frozenSetHashCache.get(values) : undefined;
  if (cached !== undefined) return cached.canonicalSorted;
  for (let i = 1; i < values.length; i++) {
    if (values[i - 1]! >= values[i]!) return false;
  }
  return true;
}

function coverageSeal(c: BlockScanStateSnapshot["coverage"]): string | undefined {
  if (
    !Object.isFrozen(c) ||
    !Object.isFrozen(c.expectedStateKeys) || !Object.isFrozen(c.resolvedStateKeys) || !Object.isFrozen(c.unresolvedStateKeys) ||
    !Object.isFrozen(c.expectedReadKeys) || !Object.isFrozen(c.resolvedReadKeys) || !Object.isFrozen(c.unresolvedReadKeys) ||
    !Object.isFrozen(c.expectedEdgeKeys) || !Object.isFrozen(c.resolvedEdgeKeys) || !Object.isFrozen(c.unresolvedEdgeKeys) ||
    !Object.isFrozen(c.unavailableEdgeKeys)
  ) {
    return undefined;
  }
  return `${c.expectedStateKeyHash}:${c.resolvedStateKeyHash}:${c.unresolvedStateKeyHash}:` +
    `${c.expectedReadKeyHash}:${c.resolvedReadKeyHash}:${c.unresolvedReadKeyHash}:` +
    `${c.expectedEdgeKeyHash}:${c.resolvedEdgeKeyHash}:${c.unresolvedEdgeKeyHash}:${c.unavailableEdgeKeyHash}`;
}

function getVerifiedFrozenCoverage(c: BlockScanStateSnapshot["coverage"]) {
  const seal = coverageSeal(c);
  if (!seal) return undefined;
  const hit = verifiedCoverageCache.get(c);
  return hit?.seal === seal ? hit : undefined;
}

function rememberVerifiedFrozenCoverage(
  c: BlockScanStateSnapshot["coverage"],
  readResolved: ReadonlySet<string>,
  edgeResolved: ReadonlySet<string>,
  edgeUnavailable: ReadonlySet<string>,
): void {
  const seal = coverageSeal(c);
  if (!seal) return;
  verifiedCoverageCache.set(c, { seal, readResolved, edgeResolved, edgeUnavailable });
}

/**
 * Coordinator coverage is already frozen in canonical sort order. Hash it in
 * one pass after proving that order. Legacy/fixture inputs retain exact set
 * semantics through the original sort/dedupe hash path.
 */
function canonicalSetHashWithOrder(label: string, values: readonly string[]): { digest: string; canonicalSorted: boolean } {
  const frozen = Object.isFrozen(values);
  if (frozen) {
    const cached = frozenSetHashCache.get(values);
    if (cached !== undefined) return cached;
  }
  let canonical = true;
  for (let index = 1; index < values.length; index++) {
    const previous = values[index - 1]!;
    const current = values[index]!;
    if (previous === current) {
      throw new Error(`production scanner rejected duplicate ${label} coverage`);
    }
    if (previous > current) canonical = false;
  }
  if (canonical) {
    const out = { digest: deterministicHash(values), canonicalSorted: true };
    if (frozen) frozenSetHashCache.set(values, out);
    return out;
  }
  if (values.length !== new Set(values).size) {
    throw new Error(`production scanner rejected duplicate ${label} coverage`);
  }
  const out = { digest: exactSetHash(values), canonicalSorted: false };
  if (frozen) frozenSetHashCache.set(values, out);
  return out;
}

function assertCompleteCoverage(
  label: string,
  unresolved: readonly string[],
): void {
  if (unresolved.length > 0) {
    throw new Error(`production scanner rejected incomplete ${label} coverage`);
  }
}

function assertEqualNumber(label: string, values: readonly number[]): void {
  if (values.some((value) => value !== values[0])) {
    throw new Error(`production scanner ${label} mismatch: ${values.join(",")}`);
  }
}

function assertEqualString(label: string, values: readonly string[]): void {
  const normalized = values.map((value) => value.toLowerCase());
  if (normalized.some((value) => value !== normalized[0])) {
    throw new Error(`production scanner ${label} mismatch: ${values.join(",")}`);
  }
}
