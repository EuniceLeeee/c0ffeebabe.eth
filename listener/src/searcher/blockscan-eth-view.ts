import { ADDR } from "../shared/constants/addresses.js";
import { DirectedRateReferenceIndex, fastPositiveRatioFloat, type RawTokenRate } from "./blockscan-amount-reference.js";
import { visitEffectiveEnumerationQuotes, withEffectiveRowColumns, effectiveNativeChangesSince, effectiveEnumerationQuote,
  type EffectiveEnumerationPricing, type EffectiveMidSnapshot } from "./blockscan-effective-mid.js";
import type { ResolvedBlockScanQuote } from "./detector/blockscan-scanner-core.js";
import { aboveSpread, DEFAULT_ALLOW_REPEATED_POOLS, quotesShareResource, type DfsQuote, type DirectedPriceSignal } from "./detector/blockscan-paired-dfs.js";
import { seedDfsQuoteFloats } from "./detector/blockscan-hop-quotes.js";
import type { TokenEdge } from "./planner/token-graph.js";
import { blockScanEdgeKey } from "./venues/blockscan-state-capability.js";
import { edgeInstanceKey, explicitStateResourceKeys, stateResourceSetIdentity } from "./venues/route-instance-identity.js";
import { isBlockScanConversionEdge } from "./strategy-taxonomy.js";
import { BLOCKSCAN_ENUMERATION_DEFAULTS } from "./blockscan-enumeration-config.js";

const approxCache = new WeakMap<RawTokenRate, number>();
const approxRatio = (r: RawTokenRate): number => {
  let cached = approxCache.get(r);
  if (cached !== undefined) return cached;
  const res = fastPositiveRatioFloat(r.num, r.den);
  approxCache.set(r, res);
  return res;
};
const compare = (a: RawTokenRate, b: RawTokenRate): number => {
  if (a === b) return 0;
  const fa = approxRatio(a);
  const fb = approxRatio(b);
  if (Number.isFinite(fa) && Number.isFinite(fb)) {
    const diff = fa - fb;
    const tol = (fa + fb) * 1e-11;
    if (diff > tol) return 1;
    if (diff < -tol) return -1;
  }
  const delta = a.num * b.den - b.num * a.den;
  return delta < 0n ? -1 : delta > 0n ? 1 : 0;
};
const compareOfferPrice = (a: Offer, b: Offer): number => {
  if (a.price === b.price) return 0;
  const fa = a.priceFloat;
  const fb = b.priceFloat;
  if (fa > 0 && fb > 0 && Number.isFinite(fa) && Number.isFinite(fb)) {
    const diff = fa - fb;
    const tol = (fa + fb) * 1e-11;
    if (diff > tol) return 1;
    if (diff < -tol) return -1;
  }
  const delta = a.price.num * b.price.den - b.price.num * a.price.den;
  return delta < 0n ? -1 : delta > 0n ? 1 : 0;
};
const EMPTY_SIGNALS: readonly DirectedPriceSignal[] = Object.freeze([]);
// For canonical lowercase hex addresses (0x...) and candidate-edge IDs
// (candidate-edge:v1:<hex>), ASCII code-unit order matches ICU localeCompare
// ('0'..'9' < 'a'..'f'). Fall back to localeCompare for any other shape.
const LOWER_HEX_ID_RE = /^(?:0x[0-9a-f]+|candidate-edge:v1:[0-9a-f]+)$/;
const asciiLexCache = new Map<string, boolean>();
function isAsciiLexId(s: string): boolean {
  let cached = asciiLexCache.get(s);
  if (cached !== undefined) return cached;
  cached = LOWER_HEX_ID_RE.test(s);
  if (asciiLexCache.size >= 262_144) asciiLexCache.clear();
  asciiLexCache.set(s, cached);
  return cached;
}
function fastCompareId(a: string, b: string): number {
  if (a === b) return 0;
  if (a.charCodeAt(0) === b.charCodeAt(0) && isAsciiLexId(a) && isAsciiLexId(b)) {
    return a < b ? -1 : 1;
  }
  return a.localeCompare(b);
}
function pushTopK<T>(heap: T[], item: T, k: number, isBetter: (a: T, b: T) => boolean): void {
  // Max-heap with the WORST retained element at index 0 so rejections are O(1).
  if (heap.length < k) {
    let i = heap.length;
    heap.push(item);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (isBetter(heap[parent]!, item)) {
        heap[i] = heap[parent]!;
        i = parent;
      } else break;
    }
    heap[i] = item;
    return;
  }
  if (!isBetter(item, heap[0]!)) return;
  let i = 0;
  const len = heap.length;
  for (;;) {
    let worst = i * 2 + 1;
    if (worst >= len) break;
    if (worst + 1 < len && isBetter(heap[worst]!, heap[worst + 1]!)) worst++;
    if (isBetter(item, heap[worst]!)) {
      heap[i] = heap[worst]!;
      i = worst;
    } else break;
  }
  heap[i] = item;
}
export const DEFAULT_ETH_SIGNAL_PAIRS_PER_TOKEN: number = BLOCKSCAN_ENUMERATION_DEFAULTS.signalPairsPerToken;
export type EthReferenceTouchedMode = "direct" | "dependencies";
export function resolveEthReferenceTouchedMode(raw?: string): EthReferenceTouchedMode {
  // Preserve the existing reference-view semantics unless explicitly selected.
  if (raw === undefined || raw === "dependencies") return "dependencies";
  if (raw === "direct") return "direct";
  throw new Error("SEARCHER_BLOCKSCAN_ETH_REFERENCE_TOUCHED must be direct or dependencies");
}
export function resolveEthSignalPairsPerToken(raw?: string): number {
  const value = raw === undefined ? DEFAULT_ETH_SIGNAL_PAIRS_PER_TOKEN : Number(raw);
  if ((raw !== undefined && !/^[1-9]\d*$/.test(raw)) || !Number.isSafeInteger(value) || value < 1)
    throw new Error("SEARCHER_BLOCKSCAN_ETH_SIGNAL_PAIRS_PER_TOKEN must be a positive safe integer");
  return value;
}
function quoteRate(quote: ResolvedBlockScanQuote): RawTokenRate {
  return { num: quote.quoteAmountOut, den: quote.quoteAmountIn };
}

export interface BlockScanEthView {
  readonly quotes: readonly DfsQuote[];
  /** Top compatible buy/sell pairs per token, ranked by reference spread. */
  readonly signals: readonly DirectedPriceSignal[];
  readonly signalPairsPerToken: number;
  readonly allowRepeatedPools: boolean;
  /** WETH wei per token raw unit, without a USD anchor or extra decimal scaling. */
  readonly referenceEthPerRaw: ReadonlyMap<string, RawTokenRate>;
  readonly comparableTokens: number;
  readonly missingBuyReference: number;
  readonly missingSellReference: number;
}

type Offer = { quote: DfsQuote; price: RawTokenRate; priceFloat: number };
export interface EffectiveEthColumns {
  quote: DfsQuote;
  markIn: RawTokenRate | undefined;
  markOut: RawTokenRate | undefined;
  buy?: Offer;
  sell?: Offer;
}
interface EthViewWork {
  edges: readonly TokenEdge[];
  allImmutable: boolean;
  topology: readonly { edge: TokenEdge; id: string; instance: string; resources?: readonly string[]; tokenIn: string; tokenOut: string; order: number;
    conversion: boolean; leavesStandingPosition: boolean; immutable: boolean }[];
  references: DirectedRateReferenceIndex;
  /** Alias of the published effective table; never a separately maintained row map. */
  effective: EffectiveMidSnapshot | undefined;
  activeByToken: Map<string, Set<string>>;
  byId: Map<string, EthViewWork["topology"][number]>;
  buy: Map<string, Map<string, Offer>>;
  sell: Map<string, Map<string, Offer>>;
  pairs: Map<string, { signals: readonly DirectedPriceSignal[]; comparable: boolean }>;
  cols: Map<string, EffectiveEthColumns>;
  mids: ReadonlyMap<string, ResolvedBlockScanQuote>;
  output?: BlockScanEthView;
  quotePositions: Map<string, number>;
  rowOrder?: Map<string, number>;
}
function builtRowOrder(work: EthViewWork, effective: EffectiveMidSnapshot): Map<string, number> {
  if (!work.rowOrder || work.rowOrder.size !== effective.rows.size) {
    const m = new Map<string, number>();
    let idx = 0;
    for (const k of effective.rows.keys()) m.set(k, idx++);
    work.rowOrder = m;
  }
  return work.rowOrder;
}
// Compare the representation too: preserving exact integer numerators and
// denominators preserves every tie and the published diagnostic surface.
const sameRate = (a: RawTokenRate | undefined, b: RawTokenRate | undefined) =>
  a === b || (a !== undefined && b !== undefined && a.num === b.num && a.den === b.den);
const workStats = new WeakMap<BlockScanEthView, { touchedMode: EthReferenceTouchedMode; fullBuild: boolean;
  changedDirections: number; updatedQuotes: number; recomputedPairs: number; recomputedTokens: number; rankedTokens: number;
  nativeDelta: boolean; projectionRowsVisited: number; derivedRowsVisited: number; quoteMembershipChanged: boolean }>();
const ethViewSourceEdges = new WeakMap<BlockScanEthView, readonly TokenEdge[]>();

/** True when `view` was built directly from the exact frozen `edges` array reference. */
export function isEthViewBuiltFromEdges(view: BlockScanEthView, edges: readonly TokenEdge[]): boolean {
  return ethViewSourceEdges.get(view) === edges;
}

function sameTopology(work: EthViewWork, edges: readonly TokenEdge[]): boolean {
  if (work.edges === edges && work.allImmutable && Object.isFrozen(edges)) return true;
  const topo = work.topology;
  const len = topo.length;
  if (len !== edges.length) return false;
  for (let i = 0; i < len; i++) {
    const old = topo[i]!;
    const edge = edges[i]!;
    if (old.immutable && edge === old.edge) continue;
    if (
      old.id !== blockScanEdgeKey(edge) ||
      old.instance !== edgeResourceIdentity(edge) ||
      old.tokenIn !== edge.tokenIn.toLowerCase() ||
      old.tokenOut !== edge.tokenOut.toLowerCase() ||
      old.conversion !== isBlockScanConversionEdge(edge) ||
      old.leavesStandingPosition !== edge.leavesStandingPosition
    ) {
      return false;
    }
  }
  return true;
}

function edgeResourceIdentity(edge: TokenEdge): string {
  const resources = explicitStateResourceKeys(edge);
  return resources === undefined ? edgeInstanceKey(edge) : stateResourceSetIdentity(resources);
}

/** One local ETH-reference view of published effective amounts, not another producer.
 * These marks are never final EV or a promise of capacity along a whole path. */
export function buildBlockScanEthView(
  edges: readonly TokenEdge[], mids: ReadonlyMap<string, ResolvedBlockScanQuote>,
  signalPairsPerToken = DEFAULT_ETH_SIGNAL_PAIRS_PER_TOKEN,
  allowRepeatedPools = DEFAULT_ALLOW_REPEATED_POOLS,
  /** A narrowed topology rebuild keeps the originating view's policy. */
  policyView?: BlockScanEthView,
): BlockScanEthView {
  return buildEthView(edges, mids, signalPairsPerToken, allowRepeatedPools, undefined,
    (policyView && workStats.get(policyView)?.touchedMode) ??
      resolveEthReferenceTouchedMode(process.env.SEARCHER_BLOCKSCAN_ETH_REFERENCE_TOUCHED)).view;
}

/** Private consumer-local incremental ETH-reference builder for screening mids,
 * isolated from published effective pricing/valuation caches. */
export function createIncrementalBlockScanEthViewBuilder() {
  let recentScreen: {
    sourceBlock: number;
    sourceBlockHash: string;
    generation: number;
    signalPairsPerToken: number;
    allowRepeatedPools: boolean;
    touchedMode: EthReferenceTouchedMode;
    work: EthViewWork;
  } | undefined;
  return (
    source: { readonly number: number; readonly hash: string; readonly generation: number },
    edges: readonly TokenEdge[],
    mids: ReadonlyMap<string, ResolvedBlockScanQuote>,
    signalPairsPerToken = DEFAULT_ETH_SIGNAL_PAIRS_PER_TOKEN,
    allowRepeatedPools = DEFAULT_ALLOW_REPEATED_POOLS,
    policyView?: BlockScanEthView,
    precomputedChanges?: ReadonlyMap<string, RawTokenRate | undefined>,
    precomputedVisited?: number,
  ): BlockScanEthView => {
    const touchedMode =
      (policyView && workStats.get(policyView)?.touchedMode) ??
      resolveEthReferenceTouchedMode(process.env.SEARCHER_BLOCKSCAN_ETH_REFERENCE_TOUCHED);
    const old = recentScreen;
    const forward = old && (
      (source.number > old.sourceBlock && source.generation > old.generation) ||
      (source.number === old.sourceBlock && source.generation >= old.generation &&
        source.hash.toLowerCase() === old.sourceBlockHash.toLowerCase())
    );
    const advance = !old || forward || (source.number === old.sourceBlock && source.generation > old.generation);
    const previous = forward &&
      old.signalPairsPerToken === signalPairsPerToken &&
      old.allowRepeatedPools === allowRepeatedPools &&
      old.touchedMode === touchedMode &&
      (old.work.edges === edges || sameTopology(old.work, edges))
        ? old.work
        : undefined;
    let changes: ReadonlyMap<string, RawTokenRate | undefined> | undefined;
    let visited = mids.size;
    if (previous) {
      if (precomputedChanges !== undefined) {
        changes = precomputedChanges;
        visited = precomputedVisited ?? precomputedChanges.size;
      } else {
        const diff = new Map<string, RawTokenRate | undefined>();
        visited = 0;
        for (const [id, quote] of mids) {
          const prior = previous.mids.get(id);
          if (prior === quote) continue;
          visited++;
          if (!prior || prior.quoteAmountIn !== quote.quoteAmountIn || prior.quoteAmountOut !== quote.quoteAmountOut) {
            diff.set(id, quoteRate(quote));
          }
        }
        for (const id of previous.mids.keys()) {
          if (!mids.has(id)) {
            visited++;
            diff.set(id, undefined);
          }
        }
        changes = diff;
      }
    }
    const built = buildEthView(
      edges,
      mids,
      signalPairsPerToken,
      allowRepeatedPools,
      previous,
      touchedMode,
      changes,
      undefined,
      undefined,
      visited,
    );
    if (advance) {
      recentScreen = {
        sourceBlock: source.number,
        sourceBlockHash: source.hash,
        generation: source.generation,
        signalPairsPerToken,
        allowRepeatedPools,
        touchedMode,
        work: built.work,
      };
    }
    return built.view;
  };
}

function buildEthView(
  edges: readonly TokenEdge[], mids: ReadonlyMap<string, ResolvedBlockScanQuote>,
  signalPairsPerToken: number, allowRepeatedPools: boolean, previous?: EthViewWork,
  touchedMode: EthReferenceTouchedMode = "dependencies",
  validatedChanges?: ReadonlyMap<string, RawTokenRate | undefined>,
  effective?: EffectiveMidSnapshot,
  nativeChangedIds?: ReadonlySet<string>,
  projectionRowsVisited = effective?.rows.size ?? mids.size,
): { view: BlockScanEthView; work: EthViewWork; effective?: EffectiveMidSnapshot } {
  if (!Number.isSafeInteger(signalPairsPerToken) || signalPairsPerToken < 1)
    throw new Error("ETH signal pairs per token must be a positive safe integer");
  const reusable = previous && ((nativeChangedIds !== undefined && previous.edges === edges) || sameTopology(previous, edges));
  const work: EthViewWork = reusable ? previous : (() => {
    let allImmutable = true;
    const topology = edges.map((edge, order) => {
      const immutable = Boolean(edge.canonicalEdgeId) && Object.isFrozen(edge) &&
        (edge.stateResourceKeys === undefined || Object.isFrozen(edge.stateResourceKeys)) &&
        (edge.routeBinding === undefined || Object.isFrozen(edge.routeBinding));
      if (!immutable) allImmutable = false;
      return { edge, order, id: blockScanEdgeKey(edge), instance: edgeResourceIdentity(edge),
        ...(explicitStateResourceKeys(edge) === undefined ? {} : { resources: explicitStateResourceKeys(edge) }),
        tokenIn: edge.tokenIn.toLowerCase(), tokenOut: edge.tokenOut.toLowerCase(),
        conversion: isBlockScanConversionEdge(edge), leavesStandingPosition: edge.leavesStandingPosition,
        immutable };
    });
    return {
      edges, allImmutable, topology,
      references: new DirectedRateReferenceIndex(edges, key => {
        const mid = mids.get(key); return mid && quoteRate(mid);
      }, ADDR.WETH), effective: undefined, activeByToken: new Map(), byId: new Map(),
      pairs: new Map(), cols: new Map(), buy: new Map(), sell: new Map(), mids, quotePositions: new Map(),
    };
  })();
  const priorOutput = reusable ? work.output : undefined;
  const priorRows = reusable ? work.effective?.rows : undefined;
  // A private change draft, discarded after publishing columns on effective.
  // Standalone narrowed-view callers use the same calculation, without retaining
  // a second source table or changing the caller's effective publication.
  const columns = new Map<string, EffectiveEthColumns | undefined>();
  const changes = new Map(reusable ? validatedChanges : undefined);
  if (!reusable || !validatedChanges) for (const item of work.topology) {
    const mid = mids.get(item.id);
    if (effective) {
      const prior = priorRows?.get(item.id);
      if (!mid) {
        if (prior) changes.set(item.id, undefined);
      } else if (!prior || prior.amountOut !== mid.quoteAmountOut || prior.amountIn !== mid.quoteAmountIn) {
        changes.set(item.id, quoteRate(mid));
      }
    } else {
      const priorMid = reusable ? work.mids.get(item.id) : undefined;
      if (!mid) {
        if (priorMid) changes.set(item.id, undefined);
      } else if (!priorMid || priorMid.quoteAmountOut !== mid.quoteAmountOut || priorMid.quoteAmountIn !== mid.quoteAmountIn) {
        changes.set(item.id, quoteRate(mid));
      }
    }
    if (!reusable && !work.byId.has(item.id)) {
      work.byId.set(item.id, item);
    }
  }
  const referenceUpdate = reusable ? work.references.update(changes, touchedMode) : undefined;
  const marks = work.references.marks, affected = new Set(changes.keys());
  for (const token of referenceUpdate?.changedTokens ?? [])
    for (const id of work.activeByToken.get(token) ?? []) affected.add(id);
  const dirtyTokens = new Set<string>();
  const quoteEdits = new Map<string, DfsQuote | undefined>();
  let missingBuyReference = priorOutput?.missingBuyReference ?? 0;
  let missingSellReference = priorOutput?.missingSellReference ?? 0;
  let comparableTokens = priorOutput?.comparableTokens ?? 0;
  const replaceContribution = (id: string, old: EffectiveEthColumns | undefined, next: EffectiveEthColumns | undefined) => {
    missingBuyReference += Number(next !== undefined && !next.buy) - Number(old !== undefined && !old.buy);
    missingSellReference += Number(next !== undefined && !next.sell) - Number(old !== undefined && !old.sell);
    if (old?.quote !== next?.quote) quoteEdits.set(id, next?.quote);
  };
  let updatedQuotes = 0;
  // Only affected quotes and token groups are rebuilt. Flattening the output
  // arrays below is still required by the existing enumeration contract.
  for (const id of affected) {
    const { instance, resources, tokenIn, tokenOut, conversion } = work.byId.get(id)!;
    if (!conversion) continue;
    const mid = mids.get(id), old = effective ? priorRows?.get(id)?.eth : (reusable ? work.cols.get(id) : undefined);
    const rate = mid && quoteRate(mid);
    const mIn = marks.get(tokenIn), mOut = marks.get(tokenOut);
    if (!rate) {
      const inSet = work.activeByToken.get(tokenIn);
      if (inSet) { inSet.delete(id); if (inSet.size === 0) work.activeByToken.delete(tokenIn); }
      const outSet = work.activeByToken.get(tokenOut);
      if (outSet) { outSet.delete(id); if (outSet.size === 0) work.activeByToken.delete(tokenOut); }
      columns.set(id, undefined);
      if (!effective) work.cols.delete(id);
      replaceContribution(id, old, undefined);
      if (old) {
        work.buy.get(tokenOut)?.delete(id); work.sell.get(tokenIn)?.delete(id);
        dirtyTokens.add(tokenIn); dirtyTokens.add(tokenOut); updatedQuotes++;
      }
      continue;
    }
    let inSet = work.activeByToken.get(tokenIn);
    if (!inSet) { inSet = new Set(); work.activeByToken.set(tokenIn, inSet); }
    inSet.add(id);
    let outSet = work.activeByToken.get(tokenOut);
    if (!outSet) { outSet = new Set(); work.activeByToken.set(tokenOut, outSet); }
    outSet.add(id);
    const sameQuoteCore = Boolean(
      old && old.quote.instance === instance && old.quote.tokenIn === tokenIn &&
      old.quote.tokenOut === tokenOut && sameRate(old.quote, rate),
    );
    const sameMarkIn = sameQuoteCore && sameRate(old!.markIn, mIn);
    const sameMarkOut = sameQuoteCore && sameRate(old!.markOut, mOut);
    const reusableCol = sameMarkIn && sameMarkOut;
    let q: DfsQuote;
    let buyOffer: Offer | undefined;
    let sellOffer: Offer | undefined;
    if (reusableCol) {
      q = old!.quote;
      buyOffer = old!.buy;
      sellOffer = old!.sell;
    } else {
      const rateFloat = fastPositiveRatioFloat(rate.num, rate.den);
      const mInFloat = mIn ? approxRatio(mIn) : NaN;
      const mOutFloat = mOut ? approxRatio(mOut) : NaN;
      q = { id, instance, ...(resources === undefined ? {} : { resources }), tokenIn, tokenOut, ...rate,
        value: mIn && mOut ? { num: rate.num * mOut.num * mIn.den,
          den: rate.den * mOut.den * mIn.num } : null };
      const valFloat = mIn && mOut ? (rateFloat * mOutFloat) / mInFloat : NaN;
      seedDfsQuoteFloats(q, rateFloat, valFloat);
      if (sameMarkIn) {
        buyOffer = old!.buy;
      } else if (mIn) {
        const price = { num: q.den * mIn.num, den: q.num * mIn.den };
        const pf = mInFloat / rateFloat;
        const priceFloat = pf > 0 && Number.isFinite(pf) ? pf : fastPositiveRatioFloat(price.num, price.den);
        buyOffer = { quote: q, price, priceFloat };
      }
      if (sameMarkOut) {
        sellOffer = old!.sell;
      } else if (mOut) {
        const price = { num: q.num * mOut.num, den: q.den * mOut.den };
        const pf = rateFloat * mOutFloat;
        const priceFloat = pf > 0 && Number.isFinite(pf) ? pf : fastPositiveRatioFloat(price.num, price.den);
        sellOffer = { quote: q, price, priceFloat };
      }
    }
    const rawEntry: EffectiveEthColumns = reusableCol ? old! : { quote: q, markIn: mIn, markOut: mOut,
      buy: buyOffer, sell: sellOffer };
    const entry: EffectiveEthColumns = reusableCol || !effective ? rawEntry : Object.freeze(rawEntry);
    columns.set(id, entry);
    if (!effective) work.cols.set(id, entry);
    replaceContribution(id, old, entry);
    if (reusableCol) continue;
    updatedQuotes++;
    if (!sameMarkIn) {
      dirtyTokens.add(tokenOut);
      if (entry.buy) {
        let list = work.buy.get(tokenOut);
        if (!list) { list = new Map(); work.buy.set(tokenOut, list); }
        list.set(id, entry.buy);
      } else work.buy.get(tokenOut)?.delete(id);
    }
    if (!sameMarkOut) {
      dirtyTokens.add(tokenIn);
      if (entry.sell) {
        let list = work.sell.get(tokenIn);
        if (!list) { list = new Map(); work.sell.set(tokenIn, list); }
        list.set(id, entry.sell);
      } else work.sell.get(tokenIn)?.delete(id);
    }
  }
  // Native rows already identify same-amount new observations, disables and
  // recoveries. Do not rediscover them by scanning the completed table.
  const rowIds = nativeChangedIds ?? effective?.rows.keys() ?? [];
  let derivedRowsVisited = 0;
  if (effective) for (const id of rowIds) {
    derivedRowsVisited++;
    const row = effective.rows.get(id);
    if (!row) continue;
    if (columns.has(id)) continue;
    const eth = row.status === "quoted" && work.byId.get(id)?.conversion
      ? priorRows?.get(id)?.eth : undefined;
    // A fresh same-amount observation inherits only derived fields, never an
    // older amount/source/lineage. A failed row cannot retain a valid ETH price.
    if (row.eth !== eth || row.enumeration !== mids.get(id)) columns.set(id, eth);
  }
  const cmpBuy = (a: Offer, b: Offer): number => compareOfferPrice(a, b) || fastCompareId(a.quote.id, b.quote.id);
  const cmpSell = (a: Offer, b: Offer): number => compareOfferPrice(b, a) || fastCompareId(a.quote.id, b.quote.id);
  const betterBuyOffer = (a: Offer, b: Offer): boolean => cmpBuy(a, b) < 0;
  const betterSellOffer = (a: Offer, b: Offer): boolean => cmpSell(a, b) < 0;
  const changedSignals: DirectedPriceSignal[] = [];
  for (const token of dirtyTokens) {
    if (work.pairs.get(token)?.comparable) comparableTokens--;
    const buyMap = work.buy.get(token);
    const sellMap = work.sell.get(token);
    if (!buyMap || buyMap.size === 0 || !sellMap || sellMap.size === 0) { work.pairs.delete(token); continue; }
    let composite = false;
    let topBuy: Offer | undefined;
    for (const b of buyMap.values()) {
      if (!allowRepeatedPools && !composite && (b.quote.resources?.length ?? 1) > 1) composite = true;
      if (topBuy === undefined || betterBuyOffer(b, topBuy)) topBuy = b;
    }
    let topSell: Offer | undefined;
    for (const s of sellMap.values()) {
      if (!allowRepeatedPools && !composite && (s.quote.resources?.length ?? 1) > 1) composite = true;
      if (topSell === undefined || betterSellOffer(s, topSell)) topSell = s;
    }
    // Fast lossless short-circuit: when max sell price <= min buy price, no pair can
    // produce a positive spread (signal.num > signal.den). Skip array copies, sorting,
    // heap construction, and 512-bit BigInt products; compute only exact `comparable`.
    if (compareOfferPrice(topSell!, topBuy!) <= 0) {
      let comparable = allowRepeatedPools;
      if (!comparable) {
        if (!composite) {
          const inst0 = topSell!.quote.instance;
          for (const b of buyMap.values()) {
            if (b.quote.instance !== inst0) { comparable = true; break; }
          }
          if (!comparable) {
            for (const s of sellMap.values()) {
              if (s.quote.instance !== inst0) { comparable = true; break; }
            }
          }
        } else {
          outer: for (const b of buyMap.values()) {
            for (const s of sellMap.values()) {
              if (!quotesShareResource(b.quote, s.quote)) { comparable = true; break outer; }
            }
          }
        }
      }
      work.pairs.set(token, { comparable, signals: EMPTY_SIGNALS });
      if (comparable) comparableTokens++;
      continue;
    }
    const signals: DirectedPriceSignal[] = [];
    let buys: Offer[];
    let sells: Offer[];
    const pruneThreshold = signalPairsPerToken * 4;
    if (allowRepeatedPools) {
      if (buyMap.size > pruneThreshold) {
        buys = [];
        for (const b of buyMap.values()) pushTopK(buys, b, signalPairsPerToken, betterBuyOffer);
      } else {
        buys = [...buyMap.values()];
      }
      if (sellMap.size > pruneThreshold) {
        sells = [];
        for (const s of sellMap.values()) pushTopK(sells, s, signalPairsPerToken, betterSellOffer);
      } else {
        sells = [...sellMap.values()];
      }
      buys.sort(cmpBuy);
      sells.sort(cmpSell);
    } else if (buyMap.size > pruneThreshold || sellMap.size > pruneThreshold) {
      // Lossless exact Top-K pruning (also valid for composite multi-resource edges):
      // At most K buys compatible with topSell can ever appear in Top-K (each beats
      // any (K+1)-th compatible buy paired with any sell), and we retain all buys
      // that conflict with topSell (typically 1-10 edges). Symmetrically for sells.
      const topSellQuote = topSell!.quote;
      const topBuyQuote = topBuy!.quote;
      if (buyMap.size > pruneThreshold) {
        const conflictBuys: Offer[] = [];
        const compatBuys: Offer[] = [];
        if (composite) {
          for (const b of buyMap.values()) {
            if (quotesShareResource(b.quote, topSellQuote)) conflictBuys.push(b);
            else pushTopK(compatBuys, b, signalPairsPerToken, betterBuyOffer);
          }
        } else {
          const topSellInst = topSellQuote.instance;
          for (const b of buyMap.values()) {
            if (b.quote.instance === topSellInst) pushTopK(conflictBuys, b, signalPairsPerToken, betterBuyOffer);
            else pushTopK(compatBuys, b, signalPairsPerToken, betterBuyOffer);
          }
        }
        buys = conflictBuys.length === 0 ? compatBuys : compatBuys.length === 0 ? conflictBuys : conflictBuys.concat(compatBuys);
      } else {
        buys = [...buyMap.values()];
      }
      if (sellMap.size > pruneThreshold) {
        const conflictSells: Offer[] = [];
        const compatSells: Offer[] = [];
        if (composite) {
          for (const s of sellMap.values()) {
            if (quotesShareResource(s.quote, topBuyQuote)) conflictSells.push(s);
            else pushTopK(compatSells, s, signalPairsPerToken, betterSellOffer);
          }
        } else {
          const topBuyInst = topBuyQuote.instance;
          for (const s of sellMap.values()) {
            if (s.quote.instance === topBuyInst) pushTopK(conflictSells, s, signalPairsPerToken, betterSellOffer);
            else pushTopK(compatSells, s, signalPairsPerToken, betterSellOffer);
          }
        }
        sells = conflictSells.length === 0 ? compatSells : compatSells.length === 0 ? conflictSells : conflictSells.concat(compatSells);
      } else {
        sells = [...sellMap.values()];
      }
      buys.sort(cmpBuy);
      sells.sort(cmpSell);
    } else {
      buys = [...buyMap.values()];
      sells = [...sellMap.values()];
      buys.sort(cmpBuy);
      sells.sort(cmpSell);
    }
    // Each buy is a descending row of sell/buy spreads. Merge row heads to
    // obtain exact top-K without materializing the full buy × sell product.
    // Buy/sell index tie-breaks also preserve the original K=1 choice.
    type Pair = { buy: number; sell: number; signal: DirectedPriceSignal; spreadFloat: number };
    const heap: Pair[] = [];
    const better = (a: Pair, b: Pair) => {
      const fa = a.spreadFloat;
      const fb = b.spreadFloat;
      if (fa > 0 && fb > 0 && Number.isFinite(fa) && Number.isFinite(fb)) {
        const diff = fa - fb;
        const tol = (fa + fb) * 1e-11;
        if (diff > tol) return true;
        if (diff < -tol) return false;
      }
      const order = compare(a.signal, b.signal);
      return order > 0 || (order === 0 && (a.buy < b.buy || (a.buy === b.buy && a.sell < b.sell)));
    };
    const push = (bi: number, si: number) => {
      const b = buys[bi]!;
      while (!allowRepeatedPools && si < sells.length && quotesShareResource(sells[si]!.quote, b.quote)) si++;
      if (si === sells.length) return;
      const s = sells[si]!;
      const signal: DirectedPriceSignal = { token, buy: b.quote.id, sell: s.quote.id,
        num: s.price.num * b.price.den, den: s.price.den * b.price.num };
      const sf = s.priceFloat / b.priceFloat;
      const spreadFloat = sf > 0 && Number.isFinite(sf) ? sf : approxRatio(signal);
      const item: Pair = { buy: bi, sell: si, signal, spreadFloat };
      let i = heap.length; heap.push(item);
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (!better(item, heap[parent]!)) break;
        heap[i] = heap[parent]!; i = parent;
      }
      heap[i] = item;
    };
    const pop = (): Pair => {
      const first = heap[0]!, last = heap.pop()!;
      if (heap.length > 0) {
        let i = 0;
        while (i * 2 + 1 < heap.length) {
          let child = i * 2 + 1;
          if (child + 1 < heap.length && better(heap[child + 1]!, heap[child]!)) child++;
          if (!better(heap[child]!, last)) break;
          heap[i] = heap[child]!; i = child;
        }
        heap[i] = last;
      }
      return first;
    };
    const firstOtherPool = allowRepeatedPools || composite ? 0 : sells.findIndex(s => s.quote.instance !== sells[0]!.quote.instance);
    // With repeated pools allowed, every sorted buy row starts at sells[0].
    // Its seed dominates every later item in that row. The first K seeds
    // therefore dominate all omitted rows, including the existing index ties.
    // Pool exclusion changes each row's first sell: keep all seeds in that case.
    const seedLimit = allowRepeatedPools ? Math.min(signalPairsPerToken, buys.length) : buys.length;
    const topSellOffer = sells[0]!;
    for (let bi = 0; bi < seedLimit; bi++) {
      // Since sells is sorted descending and buys ascending, once topSellOffer <= buys[bi],
      // no row >= bi can ever produce signal.num > signal.den (which line below breaks on).
      if (heap.length > 0 && compareOfferPrice(topSellOffer, buys[bi]!) <= 0) break;
      const si = !allowRepeatedPools && !composite && buys[bi]!.quote.instance === sells[0]!.quote.instance ? firstOtherPool : 0;
      if (si >= 0) push(bi, si);
    }
    const comparable = heap.length > 0;
    for (let count = 0; count < signalPairsPerToken && heap.length > 0; count++) {
      const best = pop();
      if (best.signal.num <= best.signal.den) break;
      if (best.spreadFloat > 0 && Number.isFinite(best.spreadFloat)) {
        approxCache.set(best.signal, best.spreadFloat);
      }
      signals.push(best.signal);
      push(best.buy, best.sell + 1);
    }
    work.pairs.set(token, { comparable, signals });
    if (comparable) comparableTokens++;
    changedSignals.push(...signals);
  }
  const enriched = effective && withEffectiveRowColumns(effective, columns);
  // Output arrays remain native immutable-by-ownership arrays. Copy references
  // once when needed, but never traverse every effective row to reconstruct them.
  let quotes = priorOutput?.quotes ?? [];
  let quoteMembershipChanged = false;
  if (quoteEdits.size) {
    const next = quotes.slice(), additions: DfsQuote[] = [], removals = new Set<string>();
    for (const [id, quote] of quoteEdits) {
      const position = work.quotePositions.get(id);
      if (position !== undefined && quote) next[position] = quote;
      else if (quote) additions.push(quote);
      else if (position !== undefined) removals.add(id);
    }
    quoteMembershipChanged = additions.length > 0 || removals.size > 0;
    if (quoteMembershipChanged) {
      let minTouchedPos = next.length;
      for (const id of removals) {
        const pos = work.quotePositions.get(id);
        if (pos !== undefined && pos < minTouchedPos) minTouchedPos = pos;
        work.quotePositions.delete(id);
      }
      const retained = removals.size ? next.filter(quote => !removals.has(quote.id)) : next;
      if (additions.length > 0) {
        const order = (quote: DfsQuote) => work.byId.get(quote.id)!.order;
        additions.sort((a, b) => order(a) - order(b));
        const firstAddOrder = order(additions[0]!);
        // Binary search insertion point of the earliest addition to bound quotePositions updates.
        let lo = 0, hi = retained.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (order(retained[mid]!) < firstAddOrder) lo = mid + 1;
          else hi = mid;
        }
        if (lo < minTouchedPos) minTouchedPos = lo;
        const merged: DfsQuote[] = new Array(retained.length + additions.length);
        let a = 0, b = 0, outIdx = 0;
        while (a < retained.length && b < additions.length) {
          if (order(retained[a]!) < order(additions[b]!)) merged[outIdx++] = retained[a++]!;
          else merged[outIdx++] = additions[b++]!;
        }
        while (a < retained.length) merged[outIdx++] = retained[a++]!;
        while (b < additions.length) merged[outIdx++] = additions[b++]!;
        quotes = merged;
      } else {
        quotes = retained;
      }
      for (let i = minTouchedPos; i < quotes.length; i++) {
        work.quotePositions.set(quotes[i]!.id, i);
      }
    } else quotes = next;
  }
  const signalOrder = (a: DirectedPriceSignal, b: DirectedPriceSignal) => compare(b, a) || fastCompareId(a.token, b.token);
  let signals = priorOutput?.signals ?? [];
  if (dirtyTokens.size) {
    const retained = signals.filter(signal => !dirtyTokens.has(signal.token));
    changedSignals.sort(signalOrder);
    const retLen = retained.length, chgLen = changedSignals.length;
    const merged = new Array<DirectedPriceSignal>(retLen + chgLen);
    let a = 0, b = 0, out = 0;
    while (a < retLen && b < chgLen) {
      if (signalOrder(retained[a]!, changedSignals[b]!) <= 0) merged[out++] = retained[a++]!;
      else merged[out++] = changedSignals[b++]!;
    }
    while (a < retLen) merged[out++] = retained[a++]!;
    while (b < chgLen) merged[out++] = changedSignals[b++]!;
    signals = merged;
  }
  const view = { quotes, signals, signalPairsPerToken, allowRepeatedPools, referenceEthPerRaw: marks,
    comparableTokens, missingBuyReference, missingSellReference };
  ethViewSourceEdges.set(view, edges);
  workStats.set(view, { touchedMode, fullBuild: !reusable, changedDirections: changes.size, updatedQuotes,
    recomputedPairs: referenceUpdate?.recomputedPairs ?? 0, recomputedTokens: referenceUpdate?.recomputedTokens ?? 0,
    rankedTokens: dirtyTokens.size, nativeDelta: nativeChangedIds !== undefined,
    projectionRowsVisited, derivedRowsVisited, quoteMembershipChanged });
  work.effective = enriched;
  work.edges = edges;
  work.mids = mids; work.output = view;
  return { view, work, effective: enriched };
}

// One consumer-owned working index, never source-bound execution authority.
// All current amounts are validated before diffing; only derived calculations
// are incremental. Topology/configuration changes and backwards sources rebuild.
// Direct mode deliberately retains indirect marks on ordinary price changes;
// exclusions/removals always propagate. Published arrays/maps are never mutated.
let recent: { pricing: EffectiveEnumerationPricing; work: EthViewWork; signalPairsPerToken: number;
  allowRepeatedPools: boolean; touchedMode: EthReferenceTouchedMode } | undefined;
const published = new WeakMap<EffectiveEnumerationPricing, {
  mids: ReadonlyMap<string, ResolvedBlockScanQuote>; view: BlockScanEthView;
}>();
/** Producer seam: publish native amounts and ETH columns as one effective table.
 * All later consumers use indexes referencing those same row columns. */
export function organizeEffectiveTable(pricing: EffectiveEnumerationPricing,
  signalPairsPerToken = DEFAULT_ETH_SIGNAL_PAIRS_PER_TOKEN, allowRepeatedPools = DEFAULT_ALLOW_REPEATED_POOLS,
  touchedMode: EthReferenceTouchedMode = resolveEthReferenceTouchedMode(process.env.SEARCHER_BLOCKSCAN_ETH_REFERENCE_TOUCHED),
): { effective: EffectiveMidSnapshot; view: BlockScanEthView } {
  const result = effectiveEthPricing(pricing, signalPairsPerToken, allowRepeatedPools, touchedMode);
  const effective = organizedTables.get(pricing);
  if (!effective) throw new Error("effective table organization missing");
  return { effective, view: result.view };
}
const organizedTables = new WeakMap<EffectiveEnumerationPricing, EffectiveMidSnapshot>();
/** Called only at the coordinator's successful synchronous publication seam. */
export function organizeEffectivePricing<T extends EffectiveEnumerationPricing>(pricing: T,
  signalPairsPerToken = DEFAULT_ETH_SIGNAL_PAIRS_PER_TOKEN, allowRepeatedPools = DEFAULT_ALLOW_REPEATED_POOLS,
  touchedMode: EthReferenceTouchedMode = resolveEthReferenceTouchedMode(process.env.SEARCHER_BLOCKSCAN_ETH_REFERENCE_TOUCHED),
): T {
  const { effective } = organizeEffectiveTable(pricing, signalPairsPerToken, allowRepeatedPools, touchedMode);
  const next = Object.freeze({ ...pricing, effectiveMids: effective });
  // Only this exact published object inherits the validated indexes. A different
  // wrapper (including mutable diagnostic inputs) crosses validation again.
  published.set(next, published.get(pricing)!);
  organizedTables.set(next, effective);
  return next;
}
export function effectiveEthPricing(pricing: EffectiveEnumerationPricing, signalPairsPerToken = DEFAULT_ETH_SIGNAL_PAIRS_PER_TOKEN,
  allowRepeatedPools = DEFAULT_ALLOW_REPEATED_POOLS,
  touchedMode: EthReferenceTouchedMode = resolveEthReferenceTouchedMode(process.env.SEARCHER_BLOCKSCAN_ETH_REFERENCE_TOUCHED)) {
  let result = published.get(pricing);
  const effective = pricing.effectiveMids;
  if (!result || result.view.signalPairsPerToken !== signalPairsPerToken || result.view.allowRepeatedPools !== allowRepeatedPools ||
      workStats.get(result.view)?.touchedMode !== touchedMode) {
    const old = recent;
    const forward = old && (pricing.sourceBlock > old.pricing.sourceBlock && pricing.generation > old.pricing.generation ||
      pricing.sourceBlock === old.pricing.sourceBlock && pricing.generation >= old.pricing.generation &&
      pricing.sourceBlockHash.toLowerCase() === old.pricing.sourceBlockHash.toLowerCase());
    const advance = !old || forward || (pricing.sourceBlock === old.pricing.sourceBlock &&
      pricing.generation > old.pricing.generation);
    const previous = forward && old?.signalPairsPerToken === signalPairsPerToken &&
      old.allowRepeatedPools === allowRepeatedPools && old.touchedMode === touchedMode
      ? old.work : undefined;
    // Validate and organize effective quantities together. All drafts remain
    // private until every row passes; only then may the working index advance.
    const native = previous?.effective && previous.edges === pricing.graph.edges
      ? effectiveNativeChangesSince(pricing, previous.effective) : undefined;
    let mids: ReadonlyMap<string, ResolvedBlockScanQuote>;
    const changes = new Map<string, RawTokenRate | undefined>();
    let nativeIds: Set<string> | undefined;
    if (native && previous) {
      nativeIds = new Set(native.removals);
      // Validate ALL changed rows before mutating the reference/ranking work.
      const updated = native.updates.map(([id, row]) => [id, effectiveEnumerationQuote(pricing, id, row)] as const);
      let added = false;
      const pendingEdits = new Map<string, ResolvedBlockScanQuote | undefined>();
      const edit = (id: string, quote: ResolvedBlockScanQuote | undefined) => {
        nativeIds!.add(id);
        const prior = previous.mids.get(id);
        if (prior === quote) return;
        pendingEdits.set(id, quote);
        if (quote && !prior) added = true;
        if (!quote || !prior || prior.quoteAmountIn !== quote.quoteAmountIn || prior.quoteAmountOut !== quote.quoteAmountOut)
          changes.set(id, quote && quoteRate(quote));
      };
      for (const [id, quote] of updated) edit(id, quote);
      for (const id of native.removals) edit(id, undefined);
      if (pendingEdits.size === 0) {
        mids = previous.mids;
      } else if (added) {
        // Map.set appends a recovered direction; restore native table order only
        // on membership additions, without revalidating/repricing unchanged rows.
        const sameRowSet =
          previous.effective !== undefined &&
          effective !== undefined &&
          previous.effective.rows.size === effective.rows.size &&
          previous.mids.size * 8 < effective.rows.size &&
          native.updates.every(([id]) => previous.effective!.rows.has(id));
        if (sameRowSet) {
          const draft = new Map(previous.mids);
          for (const [id, quote] of pendingEdits) {
            if (quote) draft.set(id, quote);
            else draft.delete(id);
          }
          const orderMap = builtRowOrder(previous, effective!);
          mids = new Map([...draft.entries()].sort((a, b) => (orderMap.get(a[0]) ?? 0) - (orderMap.get(b[0]) ?? 0)));
        } else {
          const ordered = new Map<string, ResolvedBlockScanQuote>();
          for (const id of effective!.rows.keys()) {
            const quote = pendingEdits.has(id) ? pendingEdits.get(id) : previous.mids.get(id);
            if (quote) ordered.set(id, quote);
          }
          mids = ordered;
        }
      } else {
        const draft = new Map(previous.mids);
        for (const [id, quote] of pendingEdits) {
          if (quote) draft.set(id, quote);
          else draft.delete(id);
        }
        mids = draft;
      }
    } else {
      const full = new Map<string, ResolvedBlockScanQuote>();
      visitEffectiveEnumerationQuotes(pricing, (id, quote) => {
        full.set(id, quote);
        const prior = previous?.effective?.rows.get(id);
        if (!prior || prior.status !== "quoted" || prior.amountIn !== quote.quoteAmountIn || prior.amountOut !== quote.quoteAmountOut)
          changes.set(id, quoteRate(quote));
      });
      if (previous?.effective) for (const [id, row] of previous.effective.rows)
        if (row.status === "quoted" && !full.has(id)) changes.set(id, undefined);
      mids = full;
    }
    const built = buildEthView(pricing.graph.edges, mids, signalPairsPerToken, allowRepeatedPools, previous,
      touchedMode, changes, effective, nativeIds, native ? native.updates.length + native.removals.length : effective?.rows.size);
    // Historical/overlapping readers may build their own view, but must never
    // replace the current working history (especially in non-propagating mode).
    if (advance) recent = { pricing: { ...pricing, effectiveMids: built.effective }, work: built.work,
      signalPairsPerToken, allowRepeatedPools, touchedMode };
    result = { mids, view: built.view };
    published.set(pricing, result);
    if (built.effective) {
      organizedTables.set(pricing, built.effective);
    }
  }
  return result;
}

/** Read already-published counters without rebuilding or scanning the view. */
export function publishedEffectiveIncrementalStatistics(pricing: EffectiveEnumerationPricing) {
  const view = published.get(pricing)?.view;
  const stats = view && workStats.get(view);
  return stats ? { ...stats } : undefined;
}

/** Read already-validated enumeration mids for a published pricing snapshot if present. */
export function publishedEffectiveEnumerationMids(
  pricing: EffectiveEnumerationPricing,
): ReadonlyMap<string, ResolvedBlockScanQuote> | undefined {
  return published.get(pricing)?.mids;
}

export function ethViewStatistics(view: BlockScanEthView, thresholdBps: number) {
  let signalPairsAboveThreshold = 0;
  const tokensAbove = new Set<string>();
  for (let i = 0; i < view.signals.length; i++) {
    const s = view.signals[i]!;
    if (aboveSpread(s.num, s.den, thresholdBps)) {
      signalPairsAboveThreshold++;
      tokensAbove.add(s.token);
    }
  }
  return { quotedDirections: view.quotes.length, referenceEthTokens: view.referenceEthPerRaw.size,
    incremental: workStats.get(view),
    comparableTokens: view.comparableTokens,
    tokensAboveThreshold: tokensAbove.size,
    signalPairsPerToken: view.signalPairsPerToken, allowRepeatedPools: view.allowRepeatedPools, signalPairsAboveThreshold,
    thresholdBps, missingBuyReference: view.missingBuyReference, missingSellReference: view.missingSellReference };
}
