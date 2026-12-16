import assert from "node:assert/strict";
import { fastKeccak256Utf8 } from "./fast-keccak.js";
import { ADDR } from "../shared/constants/addresses.js";
import { gasReferenceInput } from "./blockscan-amount-reference.js";
import type { StrictProductionRuntimeSession } from "./strict-production-runtime-session.js";
import type { CanonicalSource } from "./venues/adapter-request-program.js";
import { blockScanEdgeKey, type VerifiedGraphView } from "./venues/blockscan-state-capability.js";
import { edgeInstanceKey, explicitStateResourceKeys } from "./venues/route-instance-identity.js";
import type { AdapterWorkControl } from "./adapter-work-intent.js";
import type { BlockScanStateSnapshot } from "./blockscan-state-coordinator.js";
import type { ResolvedBlockScanQuote } from "./detector/blockscan-scanner-core.js";
import { deltaMap, scannerConsumesEdge } from "./blockscan-pricing-delta.js";
import type { TokenEdge } from "./planner/token-graph.js";
import { observeAdapterRequests } from "./adapter-request-observation.js";
import { startupFailedFundingEdge } from "./startup-prefix-failure.js";
import type { EffectiveEthColumns } from "./blockscan-eth-view.js";
import { DEFAULT_EFFECTIVE_INPUT_PATH_HOPS, NATIVE_ETH_ENTRY_TOKEN, effectiveInputPathHops, formalInputPathHops,
  hasPreparatoryFlashSeed, normalizeEffectiveEntryTokens, resolveEffectiveInputPathHops } from "./effective-input-path-policy.js";
export { NATIVE_ETH_ENTRY_TOKEN, effectiveInputPathHops, formalInputPathHops, hasPreparatoryFlashSeed,
  normalizeEffectiveEntryTokens, resolveEffectiveInputPathHops } from "./effective-input-path-policy.js";

export type EffectivePricingInput = Pick<BlockScanStateSnapshot,
  "sourceBlock" | "sourceBlockHash" | "generation" | "pricingStateKeyByEdgeKey"> & {
  readonly graph: { readonly edges: BlockScanStateSnapshot["graph"]["edges"] };
  /** Structural compatibility only; neither field participates in sampling. */
  readonly mids: ReadonlyMap<string, { mid: number; feeBps: number }>;
  readonly coverage: { readonly resolvedEdgeKeys: readonly string[] };
};
/** Single global default P (0.002 WETH); a positive spread floor and available gas select G instead.
 * Exact reuses the resulting row amount and hands that same input to Solver. */
export const DEFAULT_EFFECTIVE_WETH_INPUT = 2_000_000_000_000_000n;
/** Maximum successful forward quotes used to derive an input amount. */
export const MAX_EFFECTIVE_INPUT_PATH_HOPS = DEFAULT_EFFECTIVE_INPUT_PATH_HOPS;

export interface EffectiveMidRow {
  readonly edgeId: string;
  readonly instanceKey: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly amountIn: bigint | null;
  readonly amountOut: bigint | null;
  /** The input budget remains amountIn, as in Exact. A simulation also records
   * its actual debit, which may be smaller when the program returns change. */
  readonly amountSpent?: bigint;
  readonly pricingMethod?: "startup-simulation" | "exact";
  /** The same funded transaction that supplied these amounts. The binding
   * commits to this row and its existing amount lineage, without a second copy
   * of all receipts. A pricing-method label alone grants no execution status. */
  readonly executionVerification?: EffectiveExecutionVerification;
  /** Output raw units / input raw units. Fee already included in amountOut. */
  readonly effectiveMid: number | null;
  readonly status: "quoted" | "missing-valuation" | "unsupported" |
    "quote-failed" | "no-output" | "cancelled" | "disabled-for-run";
  /** Original chain observation, not a current-block Exact handle. */
  readonly quotedAt?: CanonicalSource;
  /** Legacy serialized flag; current carry is derived from quotedAt + snapshot.source. */
  readonly carried?: true;
  /** A failed quote observed at least one fenced EVM revert; not a claim that
   * the revert was its sole cause. Successful revert-encoded quotes omit it. */
  readonly failureEvidence?: "evm-revert-observed";
  /** Derived enumeration columns on this same immutable effective row. */
  readonly eth?: EffectiveEthColumns;
  /** Compatibility quote index points here; no separately owned price row. */
  readonly enumeration?: ResolvedBlockScanQuote;
}

export interface EffectiveExecutionVerification {
  readonly kind: "startup-simulation";
  /** Private encoding that produced the receipt; never a graph or price key. */
  readonly variantId?: string;
  readonly targetBlock: number;
  readonly scriptHash: string;
  readonly receiptHash: string;
}

export interface EffectiveMidProgress {
  readonly sourceBlock: number;
  readonly sourceBlockHash: string;
  readonly generation: number;
  readonly phase: "preparing" | "quoting" | "completed" | "interrupted";
  readonly totalDirections: number;
  readonly processedDirections: number;
  readonly pendingDirections: number;
  readonly cancelledDirections: number;
  readonly successfulDirections: number;
  readonly failedWithRevertEvidence: number;
  readonly otherQuoteFailures: number;
  readonly reusedDirections: number;
  readonly quoteCallsStarted: number;
  readonly quoteCallsSettled: number;
  /** Layer visits, not the number of rows retained in the complete table. */
  readonly frontierDirections: number;
  readonly inFlight: number;
  readonly byStatus: Readonly<Record<string, number>>;
  readonly elapsedMs: number;
  readonly observedAtMs: number;
}

export interface EffectiveMidSnapshot {
  readonly source: CanonicalSource;
  /** Omitted only by legacy snapshots, whose input-path policy was four. */
  readonly maxInputPathHops?: number;
  /** Lowercased flash-loanable entry tokens eligible for preparatory Step-0 WETH seeding. */
  readonly entryTokens?: readonly string[];
  readonly reference: "gas" | "default" | "fixed";
  /** Reference for newly quoted rows. Carried rows retain their original amounts. */
  readonly referenceWethInput: bigint;
  readonly rows: ReadonlyMap<string, EffectiveMidRow>;
  readonly complete: boolean;
  readonly wallMs: number;
}

export interface EffectiveAmountReference {
  readonly amountIn: bigint;
  /** Successful forward quotes from WETH, retaining their original observations.
   * With cascading off, the path may originate at an older WETH notional. */
  readonly path: readonly EffectiveMidRow[];
}

// Process-local policy identity and dependencies. Serialized legacy snapshots
// cannot prove that their inputs were derived without raw mids, so cannot carry.
const amountReferenceState = new WeakMap<EffectiveMidSnapshot, {
  readonly source: CanonicalSource;
  readonly weth: string;
  readonly entrySet?: ReadonlySet<string>;
  readonly references: ReadonlyMap<string, EffectiveAmountReference>;
  /** Original authenticated samples admitted by this producer's existing
   * complete-activity/untouched carry path. The row's quotedAt never changes. */
  readonly verifiedExecutions: ReadonlySet<string>;
}>();
const rowAmountReferences = new WeakMap<EffectiveMidRow, EffectiveAmountReference>();
/** An original funded sample for ranking only. Not an EffectiveMidRow or an
 * execution capability; never serialized, fed into WETH prefixes or admitted to verifiedExecutions. */
export interface EffectiveHistoricalRankingHint {
  readonly kind:"historical-ranking-only"; readonly edgeId:string; readonly instanceKey:string;
  readonly tokenIn:string; readonly tokenOut:string; readonly amountIn:bigint; readonly amountOut:bigint;
  readonly amountSpent?:bigint;
  readonly effectiveMid:number; readonly quotedAt:CanonicalSource; readonly receiptHash:string; readonly variantId:string;
}

/** Rejects partial fills (< 99% of budget spent) while tolerating 1-wei rounding. */
export function isPartialFillQuote(amountIn: bigint | null | undefined, amountSpent: bigint | undefined): boolean {
  return amountSpent !== undefined && amountIn !== null && amountIn !== undefined && amountIn > 0n &&
    amountSpent + 1n < amountIn && amountSpent * 100n < amountIn * 99n;
}
type RankingCause="prefixOnly"|"executionSubscriptionOnly"|"both"|"poolUnchanged";
interface RankingEntry { readonly hint:EffectiveHistoricalRankingHint; readonly prefix:readonly string[]; readonly edge:TokenEdge; readonly cause:RankingCause }
const OVERLAY_COMPACT_THRESHOLD = 4096;

/** Immutable Base + Delta ReadonlyMap overlay. Old snapshots remain 100% immutable
 * across reorg/abort/concurrent reads; compacts to a flat Map once deltas exceed threshold. */
class OverlayReadonlyMap<K, V> implements ReadonlyMap<K, V> {
  readonly #base: ReadonlyMap<K, V>;
  readonly #sets: ReadonlyMap<K, V>;
  readonly #deletes: ReadonlySet<K>;
  readonly size: number;

  private constructor(
    base: ReadonlyMap<K, V>,
    sets: ReadonlyMap<K, V>,
    deletes: ReadonlySet<K>,
    size: number,
  ) {
    this.#base = base;
    this.#sets = sets;
    this.#deletes = deletes;
    this.size = size;
    Object.freeze(this);
  }

  static from<K, V>(source?: ReadonlyMap<K, V>): ReadonlyMap<K, V> {
    if (!source) return new OverlayReadonlyMap(new Map(), new Map(), new Set(), 0);
    if (source instanceof OverlayReadonlyMap) return source;
    return new OverlayReadonlyMap(source, new Map(), new Set(), source.size);
  }

  static apply<K, V>(
    prior: ReadonlyMap<K, V> | undefined,
    localSets: ReadonlyMap<K, V>,
    localDeletes: ReadonlySet<K>,
  ): ReadonlyMap<K, V> {
    if (!prior) {
      if (localSets.size === 0) return new OverlayReadonlyMap(new Map(), new Map(), new Set(), 0);
      const flat = new Map(localSets);
      return new OverlayReadonlyMap(flat, new Map(), new Set(), flat.size);
    }
    if (localSets.size === 0 && localDeletes.size === 0) return prior;
    const base = prior instanceof OverlayReadonlyMap ? prior.#base : prior;
    const mergedSets = new Map<K, V>(prior instanceof OverlayReadonlyMap ? prior.#sets : undefined);
    const mergedDeletes = new Set<K>(prior instanceof OverlayReadonlyMap ? prior.#deletes : undefined);
    let nextSize = prior.size;
    for (const k of localDeletes) {
      const existed = mergedSets.has(k) || (!mergedDeletes.has(k) && base.has(k));
      mergedSets.delete(k);
      if (base.has(k)) mergedDeletes.add(k);
      else mergedDeletes.delete(k);
      if (existed) nextSize--;
    }
    for (const [k, v] of localSets) {
      const existed = mergedSets.has(k) || (!mergedDeletes.has(k) && base.has(k));
      mergedDeletes.delete(k);
      mergedSets.set(k, v);
      if (!existed) nextSize++;
    }
    if (mergedSets.size + mergedDeletes.size > OVERLAY_COMPACT_THRESHOLD) {
      const flat = new Map(base);
      for (const k of mergedDeletes) flat.delete(k);
      for (const [k, v] of mergedSets) flat.set(k, v);
      return new OverlayReadonlyMap(flat, new Map(), new Set(), flat.size);
    }
    return new OverlayReadonlyMap(base, mergedSets, mergedDeletes, nextSize);
  }

  has(key: K): boolean {
    if (this.#sets.has(key)) return true;
    if (this.#deletes.has(key)) return false;
    return this.#base.has(key);
  }

  get(key: K): V | undefined {
    if (this.#sets.has(key)) return this.#sets.get(key);
    if (this.#deletes.has(key)) return undefined;
    return this.#base.get(key);
  }

  *entries(): MapIterator<[K, V]> {
    for (const [k, v] of this.#base) {
      if (this.#deletes.has(k) || this.#sets.has(k)) continue;
      yield [k, v];
    }
    for (const entry of this.#sets) yield entry;
  }

  *keys(): MapIterator<K> {
    for (const [k] of this.entries()) yield k;
  }

  *values(): MapIterator<V> {
    for (const [, v] of this.entries()) yield v;
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries();
  }

  forEach(callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown): void {
    for (const [k, v] of this.entries()) callbackfn.call(thisArg, v, k, this);
  }
}

/** Immutable Base + Sparse-Override steady row vector. */
class SteadyRowVector {
  readonly #base: readonly EffectiveMidRow[];
  readonly #overrides: ReadonlyMap<number, EffectiveMidRow>;
  readonly length: number;

  private constructor(base: readonly EffectiveMidRow[], overrides: ReadonlyMap<number, EffectiveMidRow>) {
    this.#base = base;
    this.#overrides = overrides;
    this.length = base.length;
    Object.freeze(this);
  }

  static fromArray(rows: readonly EffectiveMidRow[]): SteadyRowVector {
    return new SteadyRowVector(rows.slice(), new Map());
  }

  get(index: number): EffectiveMidRow {
    return this.#overrides.get(index) ?? this.#base[index]!;
  }

  withOverrides(updates: ReadonlyMap<number, EffectiveMidRow>): SteadyRowVector {
    if (updates.size === 0) return this;
    if (this.#overrides.size + updates.size > OVERLAY_COMPACT_THRESHOLD) {
      const flat = this.#base.slice();
      for (const [idx, row] of this.#overrides) flat[idx] = row;
      for (const [idx, row] of updates) flat[idx] = row;
      return new SteadyRowVector(flat, new Map());
    }
    const merged = new Map(this.#overrides);
    for (const [idx, row] of updates) {
      if (this.#base[idx] === row) merged.delete(idx);
      else merged.set(idx, row);
    }
    return new SteadyRowVector(this.#base, merged);
  }
}

interface RankingState { readonly edges:readonly TokenEdge[]; readonly byId:ReadonlyMap<string,RankingEntry>;
  readonly previousById?:WeakRef<ReadonlyMap<string,RankingEntry>>;
  readonly inspectedEdgeIds?:readonly string[];
  /** One anchored SQL native read only. Never registered in the generic locally issued receipt set. */
  readonly restoredPoolOrigins?:ReadonlyMap<string,EffectiveMidRow>;
  /** Last authenticated samples used ONLY to request an entire prefix at another source. Never current lineage. */
  readonly requestedOrigins?:ReadonlyMap<string,EffectiveMidRow>;
  /** Steady-state row vector matching snapshot.rows for O(dirty) carry on subsequent blocks. */
  readonly steadyRows?:SteadyRowVector;
  readonly steadyByStatus?:Readonly<Record<string,number>>;
  readonly steadyFailedWithRevert?:number;
  readonly activeIndices?:readonly number[];
  readonly prevDisabled?:ReadonlySet<string>;
  readonly indexByEdgeId?:ReadonlyMap<string,number>;
  readonly planOwner?:object }
const rankingState=new WeakMap<EffectiveMidSnapshot,RankingState>();

interface OriginsTokenLookup {
  valuesForToken(token: string): Iterable<EffectiveMidRow>;
  applyDelta(
    sets: ReadonlyMap<string, EffectiveMidRow>,
    deletes: ReadonlyMap<string, EffectiveMidRow>,
    nextOrigins: ReadonlyMap<string, EffectiveMidRow>,
  ): OriginsTokenLookup;
}

class FlatOriginsTokenIndex implements OriginsTokenLookup {
  readonly buckets: Map<string, Map<string, EffectiveMidRow>>;
  constructor(buckets?: Map<string, Map<string, EffectiveMidRow>>) {
    this.buckets = buckets ?? new Map();
  }
  add(edgeId: string, row: EffectiveMidRow): void {
    let inMap = this.buckets.get(row.tokenIn);
    if (!inMap) { inMap = new Map(); this.buckets.set(row.tokenIn, inMap); }
    inMap.set(edgeId, row);
    if (row.tokenOut !== row.tokenIn) {
      let outMap = this.buckets.get(row.tokenOut);
      if (!outMap) { outMap = new Map(); this.buckets.set(row.tokenOut, outMap); }
      outMap.set(edgeId, row);
    }
  }
  valuesForToken(token: string): Iterable<EffectiveMidRow> {
    return this.buckets.get(token)?.values() ?? [];
  }
  applyDelta(
    sets: ReadonlyMap<string, EffectiveMidRow>,
    deletes: ReadonlyMap<string, EffectiveMidRow>,
    nextOrigins: ReadonlyMap<string, EffectiveMidRow>,
  ): OriginsTokenLookup {
    if (sets.size === 0 && deletes.size === 0) return this;
    return OverlayOriginsTokenIndex.fromBase(this, sets, deletes, nextOrigins);
  }
}

class OverlayOriginsTokenIndex implements OriginsTokenLookup {
  readonly #base: FlatOriginsTokenIndex;
  readonly #tokenSets: ReadonlyMap<string, ReadonlyMap<string, EffectiveMidRow>>;
  readonly #tokenDeletes: ReadonlyMap<string, ReadonlySet<string>>;
  readonly #deltaCount: number;

  private constructor(
    base: FlatOriginsTokenIndex,
    tokenSets: ReadonlyMap<string, ReadonlyMap<string, EffectiveMidRow>>,
    tokenDeletes: ReadonlyMap<string, ReadonlySet<string>>,
    deltaCount: number,
  ) {
    this.#base = base;
    this.#tokenSets = tokenSets;
    this.#tokenDeletes = tokenDeletes;
    this.#deltaCount = deltaCount;
  }

  static fromBase(
    prior: FlatOriginsTokenIndex | OverlayOriginsTokenIndex,
    sets: ReadonlyMap<string, EffectiveMidRow>,
    deletes: ReadonlyMap<string, EffectiveMidRow>,
    nextOrigins: ReadonlyMap<string, EffectiveMidRow>,
  ): OriginsTokenLookup {
    const base = prior instanceof OverlayOriginsTokenIndex ? prior.#base : prior;
    const prevCount = prior instanceof OverlayOriginsTokenIndex ? prior.#deltaCount : 0;
    const nextCount = prevCount + sets.size + deletes.size;
    if (nextCount > OVERLAY_COMPACT_THRESHOLD) {
      const rebuilt = new FlatOriginsTokenIndex();
      for (const [edgeId, row] of nextOrigins) rebuilt.add(edgeId, row);
      return rebuilt;
    }
    const nextSets = new Map<string, Map<string, EffectiveMidRow>>();
    const nextDeletes = new Map<string, Set<string>>();
    if (prior instanceof OverlayOriginsTokenIndex) {
      for (const [t, m] of prior.#tokenSets) nextSets.set(t, new Map(m));
      for (const [t, s] of prior.#tokenDeletes) nextDeletes.set(t, new Set(s));
    }
    const delToken = (token: string, edgeId: string) => {
      nextSets.get(token)?.delete(edgeId);
      if (base.buckets.get(token)?.has(edgeId)) {
        let d = nextDeletes.get(token);
        if (!d) { d = new Set(); nextDeletes.set(token, d); }
        d.add(edgeId);
      }
    };
    const setToken = (token: string, edgeId: string, row: EffectiveMidRow) => {
      nextDeletes.get(token)?.delete(edgeId);
      let s = nextSets.get(token);
      if (!s) { s = new Map(); nextSets.set(token, s); }
      s.set(edgeId, row);
    };
    for (const [edgeId, oldRow] of deletes) {
      delToken(oldRow.tokenIn, edgeId);
      if (oldRow.tokenOut !== oldRow.tokenIn) delToken(oldRow.tokenOut, edgeId);
    }
    for (const [edgeId, newRow] of sets) {
      setToken(newRow.tokenIn, edgeId, newRow);
      if (newRow.tokenOut !== newRow.tokenIn) setToken(newRow.tokenOut, edgeId, newRow);
    }
    return new OverlayOriginsTokenIndex(base, nextSets, nextDeletes, nextCount);
  }

  *valuesForToken(token: string): Iterable<EffectiveMidRow> {
    const baseBucket = this.#base.buckets.get(token);
    const dels = this.#tokenDeletes.get(token);
    const sets = this.#tokenSets.get(token);
    if (baseBucket) {
      for (const [edgeId, row] of baseBucket) {
        if (dels?.has(edgeId) || sets?.has(edgeId)) continue;
        yield row;
      }
    }
    if (sets) {
      for (const row of sets.values()) yield row;
    }
  }

  applyDelta(
    sets: ReadonlyMap<string, EffectiveMidRow>,
    deletes: ReadonlyMap<string, EffectiveMidRow>,
    nextOrigins: ReadonlyMap<string, EffectiveMidRow>,
  ): OriginsTokenLookup {
    if (sets.size === 0 && deletes.size === 0) return this;
    return OverlayOriginsTokenIndex.fromBase(this, sets, deletes, nextOrigins);
  }
}

const originsTokenIndexes = new WeakMap<ReadonlyMap<string, EffectiveMidRow>, OriginsTokenLookup>();
function getOriginsTokenIndex(origins: ReadonlyMap<string, EffectiveMidRow>): OriginsTokenLookup {
  let idx = originsTokenIndexes.get(origins);
  if (idx) return idx;
  const flat = new FlatOriginsTokenIndex();
  for (const [edgeId, row] of origins) flat.add(edgeId, row);
  originsTokenIndexes.set(origins, flat);
  return flat;
}
const issuedRankingReceipts=new WeakSet<EffectiveExecutionVerification>();
// The general replay reader can record what it validated, but cannot enable SQL pool pricing.
const anchoredReplayGraphs=new WeakMap<EffectiveMidSnapshot,readonly TokenEdge[]>();
const restoredReplayPoolOrigins=new WeakMap<EffectiveMidSnapshot,ReadonlyMap<string,EffectiveMidRow>>();
const reconciledFromAnchored=new WeakMap<EffectiveMidSnapshot,EffectiveMidSnapshot>();
export function isReconciledFromAnchoredEffectiveTable(anchored:EffectiveMidSnapshot|undefined,table:EffectiveMidSnapshot):boolean {
  return anchored!==undefined && reconciledFromAnchored.get(table)===anchored;
}
export function effectiveHistoricalRankingHint(snapshot:EffectiveMidSnapshot,edge:TokenEdge):EffectiveHistoricalRankingHint|undefined {
  const entry=rankingState.get(snapshot)?.byId.get(blockScanEdgeKey(edge));
  return entry?.edge===edge ? entry.hint : undefined;
}
export function effectiveHistoricalRankingById(
  snapshot: EffectiveMidSnapshot,
  edges: readonly TokenEdge[],
): ReadonlyMap<string, { readonly hint: EffectiveHistoricalRankingHint; readonly edge: TokenEdge }> | undefined {
  const state = rankingState.get(snapshot);
  return state?.edges === edges ? state.byId : undefined;
}
export function effectiveHistoricalRankingDeltaSince(
  snapshot: EffectiveMidSnapshot,
  edges: readonly TokenEdge[],
  previousRankById: ReadonlyMap<string, { readonly hint: EffectiveHistoricalRankingHint; readonly edge: TokenEdge }>,
): readonly string[] | undefined {
  const state = rankingState.get(snapshot);
  return state?.edges === edges && state.previousById?.deref() === previousRankById
    ? state.inspectedEdgeIds
    : undefined;
}
export function effectiveRestoredPoolOrigins(
  snapshot: EffectiveMidSnapshot,
  edges: readonly TokenEdge[],
): ReadonlyMap<string, EffectiveMidRow> | undefined {
  const state = rankingState.get(snapshot);
  if (state?.edges === edges) return state.restoredPoolOrigins;
  return anchoredReplayGraphs.get(snapshot) === edges
    ? restoredReplayPoolOrigins.get(snapshot)
    : undefined;
}

/** Pricing for discovery. Ranking-only quotes never authorize execution or funding. */
export function effectiveSearchPriceIds(
  snapshot: EffectiveMidSnapshot,
  edges: readonly TokenEdge[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!snapshot.complete) return ids;
  const ranked = effectiveHistoricalRankingById(snapshot, edges);
  const restored = effectiveRestoredPoolOrigins(snapshot, edges);
  for (const [id, row] of snapshot.rows) {
    if (row.status === "quoted") {
      if (positiveAmounts(row)) ids.add(id);
    } else if (row.status === "missing-valuation") {
      const origin = restored?.get(id);
      if (positiveAmounts(ranked?.get(id)?.hint) || (origin?.status === "quoted" && positiveAmounts(origin))) {
        ids.add(id);
      }
    }
  }
  return ids;
}

function positiveAmounts(row: Pick<EffectiveMidRow, "amountIn" | "amountOut"> | undefined): boolean {
  return typeof row?.amountIn === "bigint" && row.amountIn > 0n &&
    typeof row.amountOut === "bigint" && row.amountOut > 0n;
}

export function countEffectiveUsableQuotes(
  snapshot: EffectiveMidSnapshot,
  edges: readonly TokenEdge[],
): number {
  return effectiveSearchPriceIds(snapshot, edges).size;
}

// Native changes belong to the effective producer, not to a second table scan.
// Weak previous ownership avoids retaining every historical publication.
interface EffectiveNativeChanges {
  readonly previous: WeakRef<EffectiveMidSnapshot>;
  readonly edges: readonly TokenEdge[];
  readonly updates: readonly (readonly [string, EffectiveMidRow])[];
  readonly removals: readonly string[];
  readonly dirtyUnfunded?: readonly string[];
}
const nativeChanges = new WeakMap<EffectiveMidSnapshot, EffectiveNativeChanges>();
const ownedRows = new WeakSet<ReadonlyMap<string, EffectiveMidRow>>();
function ownRows(rows: ReadonlyMap<string, EffectiveMidRow>, exclusive = false): ReadonlyMap<string, EffectiveMidRow> {
  if (ownedRows.has(rows)) return rows;
  // Native Maps remain compatible with history structuredClone. Only this
  // module's private copy is guarded; never change a caller/restore-owned Map.
  const copy = exclusive ? rows as Map<string, EffectiveMidRow> : new Map(rows);
  const reject = () => { throw new Error("effective rows are readonly"); };
  Object.defineProperties(copy, {
    set: { value: reject }, delete: { value: reject }, clear: { value: reject },
  });
  Object.freeze(copy); ownedRows.add(copy);
  return copy;
}

/** Only a producer-owned consecutive delta over the same immutable graph may
 * skip full validation. Serialized/foreign/mutable inputs take the full path. */
export function effectiveNativeChangesSince(pricing: EffectiveEnumerationPricing,
  previous: EffectiveMidSnapshot): EffectiveNativeChanges | undefined {
  const snapshot = pricing.effectiveMids;
  if (!snapshot) return undefined;
  assertEffectiveEnumerationSource(pricing);
  const changes = nativeChanges.get(snapshot);
  return changes?.previous.deref() === previous && changes.edges === pricing.graph.edges &&
    graphEdgeIndexes.has(changes.edges) && ownedRows.has(previous.rows) && ownedRows.has(snapshot.rows)
    ? changes : undefined;
}

// Ready publications retain the same immutable edge array across source blocks.
// Never cache a mutable fixture/input or any source-bound pricing-state mapping.
const graphEdgeIndexes = new WeakMap<readonly TokenEdge[], ReadonlyMap<string, TokenEdge>>();
function graphEdgeIndex(edges: readonly TokenEdge[]): ReadonlyMap<string, TokenEdge> {
  const cached = graphEdgeIndexes.get(edges);
  if (cached) return cached;
  const index = new Map(edges.map(edge => [blockScanEdgeKey(edge), edge]));
  if (Object.isFrozen(edges) && edges.every(edge => Object.isFrozen(edge) && edge.canonicalEdgeId &&
      (edge.routeBinding === undefined || Object.isFrozen(edge.routeBinding)))) graphEdgeIndexes.set(edges, index);
  return index;
}

export function effectiveAmountReferences(snapshot: EffectiveMidSnapshot):
ReadonlyMap<string, EffectiveAmountReference> | undefined {
  return amountReferenceState.get(snapshot)?.references;
}

/** A carried row keeps the path that actually supplied its recorded amountIn. */
export function effectiveRowAmountReference(row: EffectiveMidRow): EffectiveAmountReference | undefined {
  return rowAmountReferences.get(row);
}

/** Is this exact published row backed by its producer's verified SIM? A fresh
 * startup cannot use a deserialized proof in place of a local simulation. */
export function effectiveOwnsLocalExecutionReceipt(snapshot:EffectiveMidSnapshot,row:EffectiveMidRow):boolean {
  const proof=row.executionVerification;
  return !!proof&&snapshot.rows.get(row.edgeId)===row&&amountReferenceState.get(snapshot)?.verifiedExecutions.has(proof.receiptHash)===true&&
    issuedRankingReceipts.has(proof);
}

const executionReceiptFields = (row: EffectiveMidRow) => [row.edgeId, row.instanceKey,
  row.tokenIn, row.tokenOut,
  row.amountIn === null ? null : row.amountIn.toString(),
  row.amountSpent === undefined ? undefined : row.amountSpent.toString(),
  row.amountOut === null ? null : row.amountOut.toString(),
  row.quotedAt && [row.quotedAt.number, row.quotedAt.hash.toLowerCase(), row.quotedAt.generation]];

/** A data binding issued by the existing authenticated startup receipt path.
 * This digest is not an independent EVM authenticator. Replay still requires
 * its original source, graph and complete amount lineage. */
export function effectiveExecutionReceiptHash(row: EffectiveMidRow, reference: EffectiveAmountReference,
  maxInputPathHops: number, targetBlock: number, scriptHash: string, variantId = row.executionVerification?.variantId): string {
  return fastKeccak256Utf8(JSON.stringify({ kind: "startup-simulation", targetBlock, scriptHash,
    ...(variantId === undefined ? {} : {variantId}),
    ...(reference.path.some(step=>step.executionVerification?.variantId!==undefined)
      ? {prefixVariants:reference.path.map(step=>step.executionVerification?.variantId??null)} : {}),
    maxInputPathHops, row: executionReceiptFields(row), path: reference.path.map(executionReceiptFields) }));
}

const verifiedStepHashMemo = new WeakMap<EffectiveMidRow, Map<number, boolean>>();
interface VerifiedMultiHopStepEntry {
  readonly policy: number;
  readonly targetBlock: number;
  readonly scriptHash: string;
  readonly prefixPath: readonly EffectiveMidRow[];
  readonly ok: boolean;
}
const verifiedMultiHopStepMemo = new WeakMap<EffectiveMidRow, VerifiedMultiHopStepEntry>();

function sameRowSequence(a: readonly EffectiveMidRow[], b: readonly EffectiveMidRow[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function stepProofMatchesReceiptHash(
  step: EffectiveMidRow,
  prefixPath: readonly EffectiveMidRow[],
  policy: number,
  targetBlock: number,
  scriptHash: string,
): boolean {
  const proof = step.executionVerification;
  if (!proof) return false;
  const canMemo = Object.isFrozen(step) && Object.isFrozen(proof) && prefixPath.every(p => Object.isFrozen(p) && Object.isFrozen(p.executionVerification));
  if (canMemo && proof.targetBlock === targetBlock && proof.scriptHash === scriptHash) {
    if (prefixPath.length === 0) {
      const hit = verifiedStepHashMemo.get(step)?.get(policy);
      if (hit !== undefined) return hit;
    } else {
      const hit = verifiedMultiHopStepMemo.get(step);
      if (hit && hit.policy === policy && hit.targetBlock === targetBlock && hit.scriptHash === scriptHash &&
          sameRowSequence(hit.prefixPath, prefixPath)) {
        return hit.ok;
      }
    }
  }
  const ok = proof.receiptHash === effectiveExecutionReceiptHash(
    step,
    { amountIn: step.amountIn!, path: prefixPath },
    policy,
    proof.targetBlock,
    proof.scriptHash,
  );
  if (canMemo && proof.targetBlock === targetBlock && proof.scriptHash === scriptHash) {
    if (prefixPath.length === 0) {
      let byPolicy = verifiedStepHashMemo.get(step);
      if (!byPolicy) {
        byPolicy = new Map();
        verifiedStepHashMemo.set(step, byPolicy);
      }
      byPolicy.set(policy, ok);
    } else {
      verifiedMultiHopStepMemo.set(step, {
        policy,
        targetBlock,
        scriptHash,
        prefixPath: Object.isFrozen(prefixPath) ? prefixPath : prefixPath.slice(),
        ok,
      });
    }
  }
  return ok;
}

const moduleEdgeExplicitResCache = new WeakMap<TokenEdge, readonly string[] | null>();
const moduleEdgeActionSelectorCache = new WeakMap<TokenEdge, string>();
const ACTION_SELECTOR_RE = /^execution:(0x[0-9a-f]{8}):/i;

function cachedEdgeExplicitRes(e: TokenEdge): readonly string[] | null {
  let r = moduleEdgeExplicitResCache.get(e);
  if (r !== undefined) return r;
  r = explicitStateResourceKeys(e) ?? null;
  if (Object.isFrozen(e)) moduleEdgeExplicitResCache.set(e, r);
  return r;
}

function cachedEdgeActionSelector(e: TokenEdge): string {
  const hit = moduleEdgeActionSelectorCache.get(e);
  if (hit !== undefined) return hit;
  const m = ACTION_SELECTOR_RE.exec(e.adapterId);
  const sel = m ? m[1]!.toLowerCase() : e.adapterId.toLowerCase();
  if (Object.isFrozen(e)) moduleEdgeActionSelectorCache.set(e, sel);
  return sel;
}

/** Positive execution evidence belongs to the current price publication: a
 * fresh SIM or an original SIM carried through the producer's verified activity
 * boundary. Moving a table to another source cannot manufacture that authority. */
export function effectiveRowExecutionVerified(
  snapshot: Pick<EffectiveMidSnapshot, "source" | "maxInputPathHops" | "entryTokens"> & {
    readonly weth?: string;
    readonly entrySet?: ReadonlySet<string>;
  },
  row: EffectiveMidRow, edge: TokenEdge,
  reference: EffectiveAmountReference | undefined = rowAmountReferences.get(row)): boolean {
  const observed = row.quotedAt;
  const evidence = row.executionVerification;
  if (!reference || reference.amountIn !== row.amountIn || !observed || !evidence) return false;
  const { source } = snapshot, policy = effectiveInputPathHops(snapshot.maxInputPathHops);
  const authority = amountReferenceState.get(snapshot as EffectiveMidSnapshot);
  if (authority && (authority.source.number !== source.number || authority.source.hash.toLowerCase() !== source.hash.toLowerCase() ||
      authority.source.generation !== source.generation)) return false;
  if ((observed.number !== source.number || observed.generation !== source.generation ||
       observed.hash.toLowerCase() !== source.hash.toLowerCase()) &&
      !authority?.verifiedExecutions.has(evidence.receiptHash)) return false;
  const weth = (authority?.weth ?? snapshot.weth ?? ADDR.WETH).toLowerCase();
  const normalizedEntries = authority?.entrySet ? undefined : normalizeEffectiveEntryTokens(snapshot.entryTokens, weth);
  const entrySet = authority?.entrySet ?? snapshot.entrySet ??
    (normalizedEntries ? new Set(normalizedEntries) : undefined);
  if (formalInputPathHops(reference.path, weth, entrySet) > policy ||
      row.edgeId !== blockScanEdgeKey(edge) || row.instanceKey !== edgeInstanceKey(edge) ||
      row.tokenIn !== edge.tokenIn.toLowerCase() || row.tokenOut !== edge.tokenOut.toLowerCase() ||
      typeof observed.hash !== "string" || observed.number > source.number || observed.generation > source.generation ||
      (observed.number === source.number && observed.hash.toLowerCase() !== source.hash.toLowerCase()) ||
      evidence.kind !== "startup-simulation" || evidence.targetBlock !== observed.number + 1 ||
      !/^0x[0-9a-f]{64}$/i.test(evidence.scriptHash)) return false;
  const steps = [...reference.path, row];
  for (const [i, step] of steps.entries()) {
    const proof = step.executionVerification, at = step.quotedAt;
    if (step.status !== "quoted" || step.pricingMethod !== "startup-simulation" ||
        !at || at.number !== observed.number || typeof at.hash !== "string" || at.hash.toLowerCase() !== observed.hash.toLowerCase() ||
        at.generation !== observed.generation || typeof step.amountIn !== "bigint" || step.amountIn <= 0n ||
        typeof step.amountOut !== "bigint" || step.amountOut <= 0n || typeof step.amountSpent !== "bigint" ||
        step.amountSpent < 0n || step.amountSpent > step.amountIn ||
        step.effectiveMid !== Number(step.amountOut) / Number(step.amountIn) ||
        (i > 0 && (step.tokenIn !== steps[i - 1]!.tokenOut || step.amountIn !== steps[i - 1]!.amountOut)) ||
        !proof || proof.kind !== "startup-simulation" || proof.targetBlock !== evidence.targetBlock ||
        proof.scriptHash !== evidence.scriptHash ||
        !stepProofMatchesReceiptHash(step, i === reference.path.length ? reference.path : reference.path.slice(0, i), policy, evidence.targetBlock, evidence.scriptHash)) return false;
  }
  return true;
}

function freezeExecutionVerification(row: EffectiveMidRow): void {
  if (row.executionVerification) Object.freeze(row.executionVerification);
  if (row.quotedAt) Object.freeze(row.quotedAt);
}

/** Data-only historical checkpoint. No session, request result or Exact authority
 * crosses the process boundary. Original paths must survive carried samples. */
export interface EffectiveMidReplayState {
  readonly version: 1;
  /** Binds persisted lineage/carry authorization to its publication envelope. */
  readonly source?: CanonicalSource;
  readonly weth: string;
  readonly maxInputPathHops?: number;
  readonly entryTokens?: readonly string[];
  readonly references: readonly EffectiveAmountReference[];
  readonly byToken: readonly (readonly [string, number])[];
  readonly byRow: readonly (readonly [string, number])[];
  readonly poolOrigins?: readonly (readonly [string, EffectiveMidRow, number])[];
}

export function exportEffectiveMidReplayState(snapshot: EffectiveMidSnapshot): EffectiveMidReplayState {
  const state = amountReferenceState.get(snapshot);
  assert(snapshot.complete && state, "complete forward-quote lineage required for benchmark baseline");
  const references: EffectiveAmountReference[] = [], ids = new Map<EffectiveAmountReference, number>();
  const id = (reference: EffectiveAmountReference) => {
    let value = ids.get(reference);
    if (value === undefined) { value = references.length; ids.set(reference, value); references.push(reference); }
    return value;
  };
  const ranking = rankingState.get(snapshot);
  const originsSource = ranking?.requestedOrigins ?? ranking?.restoredPoolOrigins;
  const poolOrigins = originsSource
    ? [...originsSource].flatMap(([key, originRow]) => {
        if (snapshot.rows.get(key)?.status !== "missing-valuation" || originRow.status !== "quoted") return [];
        const ref = rowAmountReferences.get(originRow);
        return ref ? [[key, originRow, id(ref)] as const] : [];
      })
    : [];
  return { version: 1, source: state.source, weth: state.weth, maxInputPathHops: effectiveInputPathHops(snapshot.maxInputPathHops),
    ...(snapshot.entryTokens?.length ? { entryTokens: snapshot.entryTokens } : {}),
    references,
    byToken: [...state.references].map(([token, reference]) => [token, id(reference)] as const),
    byRow: [...snapshot.rows].flatMap(([key, row]) => {
      const reference = rowAmountReferences.get(row);
      return reference ? [[key, id(reference)] as const] : [];
    }),
    ...(poolOrigins.length ? { poolOrigins } : {}) };
}

export interface EffectiveMidReplayDelta {
  readonly source: CanonicalSource;
  readonly maxInputPathHops?: number;
  readonly entryTokens?: readonly string[];
  readonly reference: EffectiveMidSnapshot["reference"];
  readonly referenceWethInput: bigint;
  readonly wallMs: number;
  readonly updates: readonly (readonly [string, EffectiveMidRow, EffectiveAmountReference | null])[];
  readonly removals: readonly string[];
  readonly tokenUpdates: readonly (readonly [string, EffectiveAmountReference])[];
  readonly tokenRemovals: readonly string[];
  readonly dirtyUnfunded?: readonly string[];
}

/** Persistence consumes the producer's native edits, never a full row diff.
 * Token lineage is small and distinct from the price table; only changed
 * references are emitted. No derived ETH/index columns cross the boundary. */
export function exportEffectiveMidReplayDelta(snapshot: EffectiveMidSnapshot,
  previous: EffectiveMidSnapshot): EffectiveMidReplayDelta {
  const changes = nativeChanges.get(snapshot);
  const current = amountReferenceState.get(snapshot), prior = amountReferenceState.get(previous);
  assert(snapshot.complete && changes?.previous.deref() === previous && current && prior && current.weth === prior.weth,
    "continuation requires consecutive native effective publications");
  const same = (a: EffectiveAmountReference, b: EffectiveAmountReference | undefined) => a === b ||
    b !== undefined && a.amountIn === b.amountIn && a.path.length === b.path.length && a.path.every((row, i) => {
      const old = b.path[i]!;
      return row === old || row.edgeId === old.edgeId && row.instanceKey === old.instanceKey &&
        row.tokenIn === old.tokenIn && row.tokenOut === old.tokenOut && row.amountIn === old.amountIn &&
        row.amountOut === old.amountOut && row.amountSpent === old.amountSpent && row.pricingMethod === old.pricingMethod &&
        row.executionVerification?.kind === old.executionVerification?.kind &&
        row.executionVerification?.targetBlock === old.executionVerification?.targetBlock &&
        row.executionVerification?.scriptHash === old.executionVerification?.scriptHash &&
        row.executionVerification?.receiptHash === old.executionVerification?.receiptHash &&
        row.status === old.status && row.effectiveMid === old.effectiveMid &&
        row.quotedAt?.number === old.quotedAt?.number && row.quotedAt?.hash === old.quotedAt?.hash &&
        row.quotedAt?.generation === old.quotedAt?.generation;
    });
  return { source: snapshot.source, maxInputPathHops: effectiveInputPathHops(snapshot.maxInputPathHops),
    ...(snapshot.entryTokens?.length ? { entryTokens: snapshot.entryTokens } : {}),
    reference: snapshot.reference, referenceWethInput: snapshot.referenceWethInput,
    wallMs: snapshot.wallMs, removals: changes.removals,
    updates: changes.updates.map(([id, row]) => [id, row, rowAmountReferences.get(row) ?? null] as const),
    tokenUpdates: [...current.references].filter(([token, ref]) => !same(ref, prior.references.get(token))),
    tokenRemovals: [...prior.references.keys()].filter(token => !current.references.has(token)),
    ...(changes.dirtyUnfunded?.length ? { dirtyUnfunded: changes.dirtyUnfunded } : {}) };
}

export function restoreEffectiveMidReplayState(snapshot: EffectiveMidSnapshot,
  state: EffectiveMidReplayState, edges: readonly TokenEdge[], weth: string): void {
  // Replay never confers locally observed ranking provenance, even when a
  // caller passes the same object rather than a structured clone.
  rankingState.delete(snapshot);
  anchoredReplayGraphs.delete(snapshot);
  restoredReplayPoolOrigins.delete(snapshot);
  assert(snapshot.complete && state.version === 1 && state.weth === weth.toLowerCase(), "incompatible effective baseline");
  const maxInputPathHops = effectiveInputPathHops(snapshot.maxInputPathHops);
  assert(effectiveInputPathHops(state.maxInputPathHops) === maxInputPathHops, "effective input-path policy changed");
  const anchored = state.source?.number === snapshot.source.number && state.source.hash.toLowerCase() === snapshot.source.hash.toLowerCase() &&
    state.source.generation === snapshot.source.generation;
  assert(state.source === undefined || anchored, "effective replay source anchor changed");
  const mergedEntryTokens = normalizeEffectiveEntryTokens(
    [...(snapshot.entryTokens ?? []), ...(state.entryTokens ?? [])],
    state.weth,
  ) ?? [];
  const entrySet = mergedEntryTokens.length > 0 ? new Set(mergedEntryTokens) : undefined;
  const verifiedExecutions = new Set<string>();
  const verifyOriginalExecution = (row: EffectiveMidRow, edge: TokenEdge, reference: EffectiveAmountReference) => {
    if (!row.quotedAt || (!anchored && (row.quotedAt.number !== snapshot.source.number ||
        row.quotedAt.hash.toLowerCase() !== snapshot.source.hash.toLowerCase() || row.quotedAt.generation !== snapshot.source.generation))) return false;
    if (!effectiveRowExecutionVerified({
      source: row.quotedAt, maxInputPathHops, weth: state.weth,
      ...(mergedEntryTokens.length ? { entryTokens: mergedEntryTokens } : {}),
    }, row, edge, reference)) return false;
    for (const step of [...reference.path, row]) verifiedExecutions.add(step.executionVerification!.receiptHash);
    return true;
  };
  const graph = graphEdgeIndex(edges);
  const references = state.references.map(reference => {
    assert(typeof reference.amountIn === "bigint" && reference.amountIn > 0n &&
      Array.isArray(reference.path) &&
      formalInputPathHops(reference.path, state.weth, entrySet) <= maxInputPathHops, "invalid amount lineage");
    let token = state.weth, output: bigint | undefined;
    const visited = new Set([token]);
    for (const [i, step] of reference.path.entries()) {
      const edge = graph.get(step.edgeId);
      assert(edge && !edge.leavesStandingPosition && step.status === "quoted" &&
        step.instanceKey === edgeInstanceKey(edge) && step.tokenIn === token &&
        step.tokenIn === edge.tokenIn.toLowerCase() && step.tokenOut === edge.tokenOut.toLowerCase() &&
        typeof step.amountIn === "bigint" && step.amountIn > 0n &&
        typeof step.amountOut === "bigint" && step.amountOut > 0n &&
        (output === undefined || step.amountIn === output) && step.quotedAt &&
        step.quotedAt.number <= snapshot.source.number && step.quotedAt.generation <= snapshot.source.generation &&
        (step.quotedAt.number !== snapshot.source.number || step.quotedAt.hash.toLowerCase() === snapshot.source.hash.toLowerCase()),
      "invalid historical forward-quote path");
      assert(edge.executionVerification !== "startup-simulation" || verifyOriginalExecution(
        step, edge, { amountIn: step.amountIn, path: reference.path.slice(0, i) }),
      "historical forward-quote path lacks current execution verification");
      assert(!visited.has(step.tokenOut), "cyclic historical forward-quote path");
      token = step.tokenOut; visited.add(token); output = step.amountOut;
    }
    assert(output === undefined || output === reference.amountIn, "lineage output differs from input amount");
    return { reference: Object.freeze({ ...reference, path: Object.freeze(reference.path.map(row => {
      freezeExecutionVerification(row);
      return Object.freeze({ ...row });
    })) }), token };
  });
  const tokens = new Map<string, EffectiveAmountReference>();
  for (const [token, id] of state.byToken) {
    assert(Number.isSafeInteger(id) && references[id]?.token === token && !tokens.has(token), "invalid token lineage index");
    tokens.set(token, references[id]!.reference);
  }
  assert(tokens.get(state.weth)?.amountIn === snapshot.referenceWethInput, "WETH baseline amount changed");
  const rows = new Map<EffectiveMidRow, EffectiveAmountReference>();
  for (const [key, id] of state.byRow) {
    const row = snapshot.rows.get(key), reference = references[id];
    assert(row && !rows.has(row) && Number.isSafeInteger(id) && reference &&
      reference.token === row.tokenIn && reference.reference.amountIn === row.amountIn, "invalid row lineage index");
    rows.set(row, reference.reference);
  }
  for (const [key, row] of snapshot.rows) {
    const edge = graph.get(row.edgeId);
    assert(edge && key === row.edgeId && row.instanceKey === edgeInstanceKey(edge) && row.tokenIn === edge.tokenIn.toLowerCase() &&
      row.tokenOut === edge.tokenOut.toLowerCase() &&
      ["quoted", "missing-valuation", "unsupported", "quote-failed", "no-output", "disabled-for-run"].includes(row.status),
    "baseline row differs from Ready");
    assert(row.amountIn === null || rows.has(row), "baseline omitted amount lineage");
    if (row.status === "quoted") {
      assert(typeof row.amountIn === "bigint" && row.amountIn > 0n && typeof row.amountOut === "bigint" && row.amountOut > 0n &&
        row.effectiveMid !== null && Number.isFinite(row.effectiveMid) && row.effectiveMid > 0 && row.quotedAt &&
        row.quotedAt.number <= snapshot.source.number && row.quotedAt.generation <= snapshot.source.generation &&
        (row.quotedAt.number !== snapshot.source.number || row.quotedAt.hash.toLowerCase() === snapshot.source.hash.toLowerCase()),
      "invalid historical quote observation");
      const verified = rows.has(row) && verifyOriginalExecution(row, edge, rows.get(row)!);
      assert(edge.executionVerification !== "startup-simulation" || verified,
        "historical quote lacks current execution verification");
    } else assert((row.status === "no-output" ? row.amountOut === 0n : row.amountOut === null) &&
      row.effectiveMid === null, "unavailable row cannot supply a quote");
  }
  // Serialization drops frozen descriptors, including on unquoted carried rows.
  // Restore their producer invariant only after the entire input has validated;
  // this does not issue a native delta or bypass source/graph/ownership checks.
  for (const row of snapshot.rows.values()) {
    freezeExecutionVerification(row);
    Object.freeze(row);
  }
  for (const [row, reference] of rows) rowAmountReferences.set(row, reference);
  const replayOrigins = new Map<string, EffectiveMidRow>();
  for (const [key, rawOrigin, id] of state.poolOrigins ?? []) {
    const edge = graph.get(key), currentRow = snapshot.rows.get(key), reference = references[id];
    assert(edge && currentRow?.status === "missing-valuation" && !replayOrigins.has(key) &&
      rawOrigin.edgeId === key && rawOrigin.instanceKey === edgeInstanceKey(edge) &&
      rawOrigin.tokenIn === edge.tokenIn.toLowerCase() && rawOrigin.tokenOut === edge.tokenOut.toLowerCase() &&
      rawOrigin.status === "quoted" && Number.isSafeInteger(id) && reference &&
      reference.token === rawOrigin.tokenIn && reference.reference.amountIn === rawOrigin.amountIn &&
      typeof rawOrigin.amountIn === "bigint" && rawOrigin.amountIn > 0n &&
      typeof rawOrigin.amountOut === "bigint" && rawOrigin.amountOut > 0n &&
      rawOrigin.effectiveMid !== null && Number.isFinite(rawOrigin.effectiveMid) && rawOrigin.effectiveMid > 0 &&
      rawOrigin.quotedAt && rawOrigin.quotedAt.number <= snapshot.source.number &&
      rawOrigin.quotedAt.generation <= snapshot.source.generation &&
      (rawOrigin.quotedAt.number !== snapshot.source.number || rawOrigin.quotedAt.hash.toLowerCase() === snapshot.source.hash.toLowerCase()),
    "invalid historical pool origin");
    const verified = verifyOriginalExecution(rawOrigin, edge, reference.reference);
    assert(edge.executionVerification !== "startup-simulation" || verified,
      "historical pool origin lacks current execution verification");
    freezeExecutionVerification(rawOrigin);
    Object.freeze(rawOrigin);
    rowAmountReferences.set(rawOrigin, reference.reference);
    replayOrigins.set(key, rawOrigin);
  }
  amountReferenceState.set(snapshot, { source: Object.freeze({ ...snapshot.source }), weth: state.weth,
    ...(entrySet ? { entrySet } : {}), references: tokens, verifiedExecutions });
  if(anchored){
    anchoredReplayGraphs.set(snapshot,edges);
    if(replayOrigins.size>0)restoredReplayPoolOrigins.set(snapshot,replayOrigins);
  }
}

/** One-cut Ready reconciliation for cross-live continuation when Ready changes
 * (added/removed edges, updated discover.mjs, or updated program.json).
 * Every compatible edge whose own quote/poolOrigin and full prefix retain valid
 * paid-variant ownership stays bound (0 RPC); all other edges in the new Ready
 * graph reset to "missing-valuation" and enter `unboundEdgeIds` for fresh quoting. */
export function reconcileEffectiveMidSnapshotToReady(input: {
  readonly priorSnapshot: EffectiveMidSnapshot;
  readonly priorLineage: EffectiveMidReplayState;
  readonly priorEdges: readonly TokenEdge[];
  readonly nextEdges: readonly TokenEdge[];
  readonly nextPricingStateKeyByEdgeKey?: ReadonlyMap<string, string>;
  readonly priorEdgePricingDigests?: ReadonlyMap<string, string>;
  readonly nextEdgePricingDigests?: ReadonlyMap<string, string>;
  readonly weth: string;
  readonly entryTokens?: ReadonlySet<string>;
  readonly ownsPaidVariant: (edge: TokenEdge, variantId: string) => boolean;
  readonly retainUnquotedUnchangedEdge?: (edge: TokenEdge) => boolean;
}): {
  readonly snapshot: EffectiveMidSnapshot;
  readonly retainedBoundEdgeIds: ReadonlySet<string>;
  readonly unboundEdgeIds: ReadonlySet<string>;
  readonly unsupportedEdgeIds: ReadonlySet<string>;
  readonly priorConsumedDirections: number;
  readonly nextConsumedDirections: number;
  readonly addedDirections: number;
  readonly removedDirections: number;
} {
  restoreEffectiveMidReplayState(input.priorSnapshot, input.priorLineage, input.priorEdges, input.weth);
  const priorState = amountReferenceState.get(input.priorSnapshot)!;
  const priorReplayOrigins = restoredReplayPoolOrigins.get(input.priorSnapshot);
  anchoredReplayGraphs.delete(input.priorSnapshot);
  restoredReplayPoolOrigins.delete(input.priorSnapshot);
  const priorIndex = (input.retainUnquotedUnchangedEdge || input.nextEdgePricingDigests) ? graphEdgeIndex(input.priorEdges) : undefined;
  const nextIndex = graphEdgeIndex(input.nextEdges);
  const edgeDigestMatches = (id: string): boolean => {
    if (!input.nextEdgePricingDigests) return true;
    const nextDigest = input.nextEdgePricingDigests.get(id);
    if (!nextDigest) return false;
    const priorDigest = input.priorEdgePricingDigests?.get(id);
    return priorDigest !== undefined && priorDigest === nextDigest;
  };
  const maxInputPathHops = effectiveInputPathHops(input.priorSnapshot.maxInputPathHops);
  const entryList = normalizeEffectiveEntryTokens([
    ...(input.entryTokens ? [...input.entryTokens] : []),
    ...(input.priorSnapshot.entryTokens ?? []),
    ...(input.priorLineage.entryTokens ?? []),
  ], priorState.weth) ?? [];
  const entrySet = entryList.length > 0 ? new Set(entryList) : undefined;
  const stepRemainsBound = (step: EffectiveMidRow): boolean => {
    const bound = nextIndex.get(step.edgeId);
    const variant = step.executionVerification?.variantId;
    return !!bound && !bound.leavesStandingPosition &&
      bound.executionVerification === "startup-simulation" &&
      (scannerConsumesEdge(bound) || !!input.nextPricingStateKeyByEdgeKey?.has(step.edgeId)) &&
      edgeDigestMatches(step.edgeId) &&
      step.instanceKey === edgeInstanceKey(bound) &&
      step.tokenIn === bound.tokenIn.toLowerCase() &&
      step.tokenOut === bound.tokenOut.toLowerCase() &&
      !!variant && priorState.verifiedExecutions.has(step.executionVerification!.receiptHash) &&
      input.ownsPaidVariant(bound, variant);
  };
  const nextRows = new Map<string, EffectiveMidRow>();
  const nextReplayOrigins = new Map<string, EffectiveMidRow>();
  const nextVerifiedExecutions = new Set<string>();
  const retainedBoundEdgeIds = new Set<string>();
  const unboundEdgeIds = new Set<string>();
  const unsupportedEdgeIds = new Set<string>();
  const wethRoot = priorState.references.get(priorState.weth) ??
    Object.freeze({ amountIn: input.priorSnapshot.referenceWethInput, path: Object.freeze([]) });
  const nextTokens = new Map<string, EffectiveAmountReference>([[priorState.weth, wethRoot]]);
  for (const [token, ref] of priorState.references) {
    if (token === priorState.weth) continue;
    if (ref.path.length > 0 &&
        formalInputPathHops(ref.path, priorState.weth, entrySet) <= maxInputPathHops &&
        ref.path.every(stepRemainsBound)) {
      nextTokens.set(token, ref);
      for (const step of ref.path) nextVerifiedExecutions.add(step.executionVerification!.receiptHash);
    }
  }
  const changedOrAddedOutputTokens = new Set<string>();
  const retainUnquotedCheck = input.retainUnquotedUnchangedEdge ?? (input.nextEdgePricingDigests ? (() => true) : undefined);
  if (retainUnquotedCheck !== undefined && priorIndex !== undefined) {
    for (const [id, edge] of nextIndex) {
      if (!scannerConsumesEdge(edge) && !input.nextPricingStateKeyByEdgeKey?.has(id)) continue;
      const priorEdge = priorIndex.get(id);
      const rawRow = input.priorSnapshot.rows.get(id);
      const tokenIn = edge.tokenIn.toLowerCase();
      const tokenOut = edge.tokenOut.toLowerCase();
      const unchangedMeta =
        priorEdge !== undefined &&
        priorEdge.adapterId === edge.adapterId &&
        edgeInstanceKey(priorEdge) === edgeInstanceKey(edge) &&
        priorEdge.tokenIn.toLowerCase() === tokenIn &&
        priorEdge.tokenOut.toLowerCase() === tokenOut &&
        priorEdge.stateResourceKey === edge.stateResourceKey &&
        Boolean(priorEdge.leavesStandingPosition) === Boolean(edge.leavesStandingPosition) &&
        priorEdge.executionVerification === edge.executionVerification &&
        edgeDigestMatches(id) &&
        retainUnquotedCheck(edge);
      const priorCandidate = rawRow?.status === "quoted" ? rawRow : priorReplayOrigins?.get(id);
      if (!unchangedMeta || (priorCandidate?.status === "quoted" && !stepRemainsBound(priorCandidate))) {
        changedOrAddedOutputTokens.add(tokenOut);
      }
    }
  }
  const nextConsumedKeys = new Set<string>();
  for (const [id, edge] of nextIndex) {
    if (!scannerConsumesEdge(edge) && !input.nextPricingStateKeyByEdgeKey?.has(id)) continue;
    nextConsumedKeys.add(id);
    const instanceKey = edgeInstanceKey(edge);
    const tokenIn = edge.tokenIn.toLowerCase();
    const tokenOut = edge.tokenOut.toLowerCase();
    if (edge.leavesStandingPosition && !input.nextPricingStateKeyByEdgeKey?.has(id)) {
      unsupportedEdgeIds.add(id);
      nextRows.set(id, Object.freeze({ edgeId: id, instanceKey, tokenIn, tokenOut,
        amountIn: null, amountOut: null, effectiveMid: null, status: "unsupported" }));
      continue;
    }
    const rawRow = input.priorSnapshot.rows.get(id);
    const candidate = rawRow?.status === "quoted" ? rawRow : priorReplayOrigins?.get(id);
    const ref = candidate ? rowAmountReferences.get(candidate) : undefined;
    const boundOk = !!candidate && candidate.status === "quoted" && !!ref &&
      stepRemainsBound(candidate) && ref.path.every(stepRemainsBound) &&
      effectiveRowExecutionVerified({
        source: candidate.quotedAt!, maxInputPathHops, weth: priorState.weth,
        ...(entryList.length ? { entryTokens: entryList } : {}),
      }, candidate, edge, ref);
    if (boundOk) {
      retainedBoundEdgeIds.add(id);
      for (const step of [...ref!.path, candidate!]) {
        nextVerifiedExecutions.add(step.executionVerification!.receiptHash);
      }
      if (rawRow?.status === "quoted") {
        nextRows.set(id, rawRow);
      } else {
        nextRows.set(id, Object.freeze({ edgeId: id, instanceKey, tokenIn, tokenOut,
          amountIn: null, amountOut: null, effectiveMid: null, status: "missing-valuation" }));
        nextReplayOrigins.set(id, candidate!);
      }
    } else {
      const priorEdge = priorIndex?.get(id);
      const tokenInValuationPathChanged =
        (priorState.references.has(tokenIn) && !nextTokens.has(tokenIn)) ||
        (!priorState.references.has(tokenIn) && changedOrAddedOutputTokens.has(tokenIn));
      const wasPriorQuoted = candidate?.status === "quoted";
      const keepUnquotedUnchanged =
        retainUnquotedCheck !== undefined &&
        !tokenInValuationPathChanged &&
        !wasPriorQuoted &&
        rawRow !== undefined &&
        rawRow.status !== "quoted" &&
        priorEdge !== undefined &&
        priorEdge.adapterId === edge.adapterId &&
        edgeInstanceKey(priorEdge) === instanceKey &&
        priorEdge.tokenIn.toLowerCase() === tokenIn &&
        priorEdge.tokenOut.toLowerCase() === tokenOut &&
        priorEdge.stateResourceKey === edge.stateResourceKey &&
        Boolean(priorEdge.leavesStandingPosition) === Boolean(edge.leavesStandingPosition) &&
        priorEdge.executionVerification === edge.executionVerification &&
        edgeDigestMatches(id) &&
        retainUnquotedCheck(edge);
      if (keepUnquotedUnchanged) {
        retainedBoundEdgeIds.add(id);
        nextRows.set(id, rawRow);
      } else {
        unboundEdgeIds.add(id);
        nextRows.set(id, Object.freeze({ edgeId: id, instanceKey, tokenIn, tokenOut,
          amountIn: null, amountOut: null, effectiveMid: null, status: "missing-valuation" }));
      }
    }
  }
  const priorConsumedDirections = input.priorSnapshot.rows.size;
  const nextConsumedDirections = nextConsumedKeys.size;
  let addedDirections = 0;
  for (const id of nextConsumedKeys) {
    if (!input.priorSnapshot.rows.has(id)) addedDirections++;
  }
  let removedDirections = 0;
  for (const id of input.priorSnapshot.rows.keys()) {
    if (!nextConsumedKeys.has(id)) removedDirections++;
  }
  assert.equal(
    retainedBoundEdgeIds.size + unboundEdgeIds.size + unsupportedEdgeIds.size,
    nextConsumedDirections,
    "ready reconciliation partition does not conserve nextConsumedDirections",
  );
  assert.equal(
    priorConsumedDirections - removedDirections + addedDirections,
    nextConsumedDirections,
    "ready reconciliation delta does not conserve consumed directions",
  );
  const snapshot: EffectiveMidSnapshot = Object.freeze({
    source: Object.freeze({ ...input.priorSnapshot.source }),
    maxInputPathHops,
    ...(entryList.length ? { entryTokens: Object.freeze(entryList) } : {}),
    reference: input.priorSnapshot.reference,
    referenceWethInput: input.priorSnapshot.referenceWethInput,
    rows: ownRows(nextRows, true),
    complete: true,
    wallMs: input.priorSnapshot.wallMs,
  });
  amountReferenceState.set(snapshot, { source: snapshot.source, weth: priorState.weth,
    ...(entrySet ? { entrySet } : {}), references: nextTokens, verifiedExecutions: nextVerifiedExecutions });
  anchoredReplayGraphs.set(snapshot, input.nextEdges);
  if (nextReplayOrigins.size > 0) restoredReplayPoolOrigins.set(snapshot, nextReplayOrigins);
  reconciledFromAnchored.set(snapshot, input.priorSnapshot);
  return {
    snapshot,
    retainedBoundEdgeIds,
    unboundEdgeIds,
    unsupportedEdgeIds,
    priorConsumedDirections,
    nextConsumedDirections,
    addedDirections,
    removedDirections,
  };
}

/** SQL native-store caller only, AFTER its exact read/anchor/producer checks and strict
 * coordinator graph/index verification, BEFORE projecting columns. Does not add execution
 * authority, modify native rows, reconstruct discarded hints, or alter ordinary replay. */
export function bindVerifiedSqlNativePoolRestore(snapshot:EffectiveMidSnapshot,edges:readonly TokenEdge[],source:CanonicalSource,
  ownsPaidVariant:(edge:TokenEdge,variantId:string)=>boolean,
  onBoundOrigin?:(edgeId:string,row:EffectiveMidRow)=>void):number {
  const state=amountReferenceState.get(snapshot),index=graphEdgeIndex(edges);
  assert(snapshot.complete&&state&&anchoredReplayGraphs.get(snapshot)===edges&&graphEdgeIndexes.has(edges)&&
    snapshot.source.number===source.number&&snapshot.source.hash.toLowerCase()===source.hash.toLowerCase()&&snapshot.source.generation===source.generation&&
    state.source.number===source.number&&state.source.hash.toLowerCase()===source.hash.toLowerCase()&&state.source.generation===source.generation&&
    snapshot.rows.size===index.size&&[...snapshot.rows.keys()].every(id=>index.has(id)),"SQL pool restore requires the exact anchored native replay/immutable graph");
  const replayOrigins=restoredReplayPoolOrigins.get(snapshot);
  const origins=new Map<string,EffectiveMidRow>();
  for(const[id,rawRow]of snapshot.rows){
    const row=rawRow.status==="quoted"?rawRow:replayOrigins?.get(id);
    if(!row||row.status!=="quoted")continue;
    const edge=index.get(id)!,ref=rowAmountReferences.get(row),proof=row.executionVerification;
    if(edge.leavesStandingPosition||edge.executionVerification!=="startup-simulation"||!Object.isFrozen(row)||!proof?.variantId||
      !ref||!state.verifiedExecutions.has(proof.receiptHash)||!effectiveRowExecutionVerified(snapshot,row,edge,ref))continue;
    if(![...ref.path,row].every(step=>{const bound=index.get(step.edgeId),variant=step.executionVerification?.variantId;
      return !!bound&&!bound.leavesStandingPosition&&bound.executionVerification==="startup-simulation"&&step.instanceKey===edgeInstanceKey(bound)&&
        step.tokenIn===bound.tokenIn.toLowerCase()&&step.tokenOut===bound.tokenOut.toLowerCase()&&!!variant&&ownsPaidVariant(bound,variant);} ))continue;
    origins.set(id,row);
    onBoundOrigin?.(id,row);
  }
  rankingState.set(snapshot,{edges,byId:new Map(),restoredPoolOrigins:origins});
  anchoredReplayGraphs.delete(snapshot); // this successful native-restore promotion is one-shot
  restoredReplayPoolOrigins.delete(snapshot);
  return origins.size;
}

export function resolveEffectiveAmountCascade(raw?: string): boolean {
  if (raw === undefined || raw === "0") return false;
  if (raw === "1") return true;
  throw new Error("SEARCHER_BLOCKSCAN_EFFECTIVE_AMOUNT_CASCADE_ENABLED must be 0 or 1");
}

export function effectiveMidRowCarried(snapshot: EffectiveMidSnapshot, row: EffectiveMidRow): boolean {
  const at = row.quotedAt;
  return at === undefined ? row.carried === true : at.number !== snapshot.source.number ||
    at.hash.toLowerCase() !== snapshot.source.hash.toLowerCase() || at.generation !== snapshot.source.generation;
}

/** Consumer-only projection of current effective amounts and graph identity.
 * Raw mids provide neither amount sizing nor enumeration fallback. */
export type EffectiveEnumerationPricing = Pick<BlockScanStateSnapshot,
  "sourceBlock" | "sourceBlockHash" | "generation" | "effectiveMids"> & {
  readonly graph: { readonly edges: readonly TokenEdge[] };
  readonly mids?: EffectivePricingInput["mids"];
};
const projectedRows = new WeakMap<EffectiveMidRow, { edge: TokenEdge; quote: ResolvedBlockScanQuote }>();

/** Add derived columns without changing observed amounts, lineage or an older
 * publication. The returned map is the effective table, not an ETH row table. */
export function withEffectiveRowColumns(snapshot: EffectiveMidSnapshot,
  columns: ReadonlyMap<string, EffectiveEthColumns | undefined>): EffectiveMidSnapshot {
  const updates: (readonly [string, EffectiveMidRow])[] = [];
  for (const [id, eth] of columns) {
    const row = snapshot.rows.get(id);
    if (!row) continue;
    const enumeration = row.status === "quoted" ? projectedRows.get(row)?.quote : undefined;
    if (row.eth === eth && row.enumeration === enumeration) continue;
    const { eth: _old, enumeration: _projection, ...amounts } = row;
    // Derived indexes are process-local. History workers/old baseline files
    // retain the native amount format and must not clone graph/ETH indexes on
    // every publication. Direct row access still owns the only derived copy.
    const next: EffectiveMidRow = Object.freeze(Object.defineProperties(amounts, {
      ...(eth === undefined ? {} : { eth: { value: eth, enumerable: false } }),
      ...(enumeration === undefined ? {} : { enumeration: { value: enumeration, enumerable: false } }),
    }));
    const reference = rowAmountReferences.get(row);
    if (reference) rowAmountReferences.set(next, reference);
    const projected = projectedRows.get(row);
    if (projected) projectedRows.set(next, projected);
    updates.push([id, next]);
  }
  if (updates.length === 0) return snapshot;
  const next = Object.freeze({ ...snapshot, rows: ownRows(deltaMap(snapshot.rows, updates, []), true) });
  const references = amountReferenceState.get(snapshot);
  if (references) amountReferenceState.set(next, references);
  const ranking=rankingState.get(snapshot);
  if(ranking){
    if(ranking.steadyRows&&ranking.indexByEdgeId){
      const overrides=new Map<number,EffectiveMidRow>();
      for(const [id,row] of updates){
        const idx=ranking.indexByEdgeId.get(id);
        if(idx!==undefined)overrides.set(idx,row);
      }
      rankingState.set(next,{...ranking,steadyRows:ranking.steadyRows.withOverrides(overrides)});
    }else rankingState.set(next,ranking);
  }
  const changes = nativeChanges.get(snapshot);
  if (changes) nativeChanges.set(next, changes);
  const statusCounts = cachedStatusCounts.get(snapshot);
  if (statusCounts) cachedStatusCounts.set(next, statusCounts);
  return next;
}
export function effectiveEnumerationMids(pricing: EffectiveEnumerationPricing): ReadonlyMap<string, ResolvedBlockScanQuote> {
  const mids = new Map<string, ResolvedBlockScanQuote>();
  visitEffectiveEnumerationQuotes(pricing, (key, quote) => mids.set(key, quote));
  return mids;
}

/** The publication consumer can organize its derived columns during the same
 * validation pass. A visitor must keep its draft private until this returns:
 * a later invalid row still rejects the entire publication. */
export function visitEffectiveEnumerationQuotes(pricing: EffectiveEnumerationPricing,
  visit: (key: string, quote: ResolvedBlockScanQuote) => void): void {
  const effective = assertEffectiveEnumerationSource(pricing);
  const edges = graphEdgeIndex(pricing.graph.edges);
  for (const [key, row] of effective.rows) {
    const quote = enumerationQuote(edges, key, row, effective);
    if (quote) visit(key, quote);
  }
}

function assertEffectiveEnumerationSource(pricing: EffectiveEnumerationPricing): EffectiveMidSnapshot {
  const effective = pricing.effectiveMids;
  if (effective === undefined) throw new Error("enumeration effective pricing missing");
  if (!effective.complete || effective.source.number !== pricing.sourceBlock ||
      effective.source.hash.toLowerCase() !== pricing.sourceBlockHash.toLowerCase() ||
      effective.source.generation !== pricing.generation) {
    throw new Error("enumeration effective pricing incomplete or mismatched source");
  }
  return effective;
}

/** Same validation for a full initial table and for each native changed row. */
export function effectiveEnumerationQuote(pricing: EffectiveEnumerationPricing, key: string,
  row: EffectiveMidRow): ResolvedBlockScanQuote | undefined {
  return enumerationQuote(graphEdgeIndex(pricing.graph.edges), key, row, assertEffectiveEnumerationSource(pricing));
}
function enumerationQuote(edges: ReadonlyMap<string, TokenEdge>, key: string,
  row: EffectiveMidRow, snapshot: EffectiveMidSnapshot): ResolvedBlockScanQuote | undefined {
  if (row.status !== "quoted") return undefined;
  const edge = edges.get(key);
  const instance = edge && edgeInstanceKey(edge);
  if (!edge || row.edgeId !== key || row.instanceKey !== instance ||
      row.tokenIn.toLowerCase() !== edge.tokenIn.toLowerCase() ||
      row.tokenOut.toLowerCase() !== edge.tokenOut.toLowerCase() || row.effectiveMid === null ||
      !Number.isFinite(row.effectiveMid) || row.effectiveMid <= 0 ||
      typeof row.amountIn !== "bigint" || typeof row.amountOut !== "bigint" || row.amountIn <= 0n || row.amountOut <= 0n) {
    throw new Error("invalid effective enumeration row");
  }
  if (edge.executionVerification === "startup-simulation" && !effectiveRowExecutionVerified(snapshot, row, edge)) return undefined;
  const cached = projectedRows.get(row);
  if (cached && cached.edge === edge && cached.quote.pool === instance &&
      cached.quote.mid === row.effectiveMid && cached.quote.quoteAmountIn === row.amountIn &&
      cached.quote.quoteAmountOut === row.amountOut) {
    return cached.quote;
  }
  const quote: ResolvedBlockScanQuote = Object.freeze({ kind: "external-swap", pool: instance!, edges: Object.freeze([edge]),
    mid: row.effectiveMid, feeBps: 0, depthProxy: 0,
    quoteAmountIn: row.amountIn, quoteAmountOut: row.amountOut });
  // Reuse allocation, not validation/authority: all source, identity and
  // amount checks still run, including for mutable diagnostic inputs.
  projectedRows.set(row, { edge, quote });
  return quote;
}

// A bound use of the existing quote entry, not a second Family/central API.
// The caller supplies executor/evidence through its source-bound session closure.
type ExactCall = StrictProductionRuntimeSession["issueExact"];
type RouteExactResult = Extract<Awaited<ReturnType<ExactCall>>, { readonly amountIn: bigint }>;
export type EffectiveMidQuoteRequest = Pick<Parameters<ExactCall>[0],
  "edge" | "amountIn" | "control"> & {
  readonly source: CanonicalSource;
  readonly reference: EffectiveAmountReference;
  readonly maxInputPathHops: number;
  /** Transport batching hint only: Family each-block refreshes are coalesced
   * into their own smaller simulation envelopes. Never changes the quote. */
  readonly lane?: "each-block";
};
export type EffectiveMidQuoteResult = Pick<RouteExactResult, "source" | "amountIn" | "amountOut"> & {
  /** The same simulated prefix can refresh historical quantities. Its route
   * topology and native seed must remain those requested by this build. */
  readonly inputReference?: EffectiveAmountReference;
  readonly amountSpent?: bigint;
  readonly pricingMethod?: "startup-simulation" | "exact";
  readonly executionVerification?: EffectiveExecutionVerification;
};
export type EffectiveMidQuote = (input: EffectiveMidQuoteRequest) => Promise<EffectiveMidQuoteResult>;

/** One effective build only. A selected instance may bind several directions;
 * keep those source-bound sessions for later layers instead of reissuing them.
 * This is not cross-source quote caching or the Solver's ordered-prefix session. */
export function createEffectiveQuoteSessions(
  prepare: (requiredEdgeIds: ReadonlySet<string>) => Promise<StrictProductionRuntimeSession>,
) {
  const byEdge = new Map<string, StrictProductionRuntimeSession>();
  let pendingIds: Set<string> | undefined;
  let pendingBatch: Promise<void> | undefined;
  const prepareQuote = async (requiredEdgeIds: ReadonlySet<string>): Promise<void> => {
    let hasMissing = false;
    for (const id of requiredEdgeIds) {
      if (!byEdge.has(id)) {
        hasMissing = true;
        break;
      }
    }
    if (!hasMissing) return;
    if (!pendingIds) {
      pendingIds = new Set<string>();
      const batchIds = pendingIds;
      pendingBatch = new Promise<void>((resolve, reject) => {
        queueMicrotask(() => {
          pendingIds = undefined;
          pendingBatch = undefined;
          const missing = new Set<string>();
          for (const id of batchIds) if (!byEdge.has(id)) missing.add(id);
          if (missing.size === 0) {
            resolve();
            return;
          }
          prepare(missing).then(
            (session) => {
              for (const edge of session.edges) byEdge.set(blockScanEdgeKey(edge), session);
              resolve();
            },
            reject,
          );
        });
      });
    }
    for (const id of requiredEdgeIds) {
      if (!byEdge.has(id)) pendingIds.add(id);
    }
    await pendingBatch!;
  };
  return {
    prepareQuote,
    prepareInnerQuote(requiredEdgeIds: ReadonlySet<string>): Promise<void> | void {
      for (const id of requiredEdgeIds) {
        if (!byEdge.has(id)) return prepareQuote(requiredEdgeIds);
      }
    },
    sessionFor(edge: TokenEdge): StrictProductionRuntimeSession {
      const session = byEdge.get(blockScanEdgeKey(edge));
      if (!session) throw new Error("effective quote session was not prepared");
      return session;
    },
  };
}

interface GraphWorkEdgeMeta {
  readonly edgeId: string;
  readonly edge: TokenEdge;
  readonly instanceKey: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
}

interface GraphWorkSpec {
  readonly keys: readonly string[];
  readonly presentKeysSet: ReadonlySet<string>;
  readonly indexByEdgeId: ReadonlyMap<string, number>;
  readonly nonSimOrStandingIndices: readonly number[];
  readonly edgeMeta: readonly GraphWorkEdgeMeta[];
}

const cachedGraphWorkSpecs = new WeakMap<readonly TokenEdge[], {
  base?: GraphWorkSpec;
  byMapRef: WeakMap<ReadonlyMap<string, string>, GraphWorkSpec>;
  byExtraSig: Map<string, GraphWorkSpec>;
}>();

function buildGraphWorkSpec(
  edges: ReadonlyMap<string, TokenEdge>,
  stateKeyMap?: ReadonlyMap<string, string>,
): GraphWorkSpec {
  const keys: string[] = [];
  const indexByEdgeId = new Map<string, number>();
  const nonSimOrStandingIndices: number[] = [];
  const edgeMeta: GraphWorkEdgeMeta[] = [];
  for (const [key, edge] of edges) {
    if (!scannerConsumesEdge(edge) && !stateKeyMap?.has(key)) continue;
    const idx = keys.length;
    keys.push(key);
    indexByEdgeId.set(key, idx);
    if (edge.leavesStandingPosition || edge.executionVerification !== "startup-simulation") {
      nonSimOrStandingIndices.push(idx);
    }
    edgeMeta.push(Object.freeze({
      edgeId: key,
      edge,
      instanceKey: edgeInstanceKey(edge),
      tokenIn: edge.tokenIn.toLowerCase(),
      tokenOut: edge.tokenOut.toLowerCase(),
    }));
  }
  return Object.freeze({
    keys: Object.freeze(keys),
    presentKeysSet: new Set(keys),
    indexByEdgeId,
    nonSimOrStandingIndices: Object.freeze(nonSimOrStandingIndices),
    edgeMeta: Object.freeze(edgeMeta),
  });
}

function getGraphWorkSpec(
  graphEdges: readonly TokenEdge[],
  edges: ReadonlyMap<string, TokenEdge>,
  stateKeyMap?: ReadonlyMap<string, string>,
): { readonly spec: GraphWorkSpec; readonly cacheable: boolean } {
  const canCacheGraph = graphEdgeIndexes.has(graphEdges);
  if (!canCacheGraph) {
    return { spec: buildGraphWorkSpec(edges, stateKeyMap), cacheable: false };
  }
  let slot = cachedGraphWorkSpecs.get(graphEdges);
  if (!slot) {
    slot = { byMapRef: new WeakMap(), byExtraSig: new Map() };
    cachedGraphWorkSpecs.set(graphEdges, slot);
  }
  if (!stateKeyMap || stateKeyMap.size === 0) {
    slot.base ??= buildGraphWorkSpec(edges);
    return { spec: slot.base, cacheable: true };
  }
  const refHit = Object.isFrozen(stateKeyMap) ? slot.byMapRef.get(stateKeyMap) : undefined;
  if (refHit) return { spec: refHit, cacheable: true };
  slot.base ??= buildGraphWorkSpec(edges);
  const basePresent = slot.base.presentKeysSet;
  const extras: string[] = [];
  for (const k of stateKeyMap.keys()) {
    if (!basePresent.has(k) && edges.has(k)) extras.push(k);
  }
  if (extras.length === 0) {
    if (Object.isFrozen(stateKeyMap)) slot.byMapRef.set(stateKeyMap, slot.base);
    return { spec: slot.base, cacheable: true };
  }
  extras.sort();
  const sig = extras.join("\u0000");
  let spec = slot.byExtraSig.get(sig);
  if (!spec) {
    spec = buildGraphWorkSpec(edges, stateKeyMap);
    if (slot.byExtraSig.size >= 8) {
      const oldest = slot.byExtraSig.keys().next().value;
      if (oldest !== undefined) slot.byExtraSig.delete(oldest);
    }
    slot.byExtraSig.set(sig, spec);
  }
  if (Object.isFrozen(stateKeyMap)) slot.byMapRef.set(stateKeyMap, spec);
  return { spec, cacheable: true };
}

/** Forward effective sampling: shortest successful WETH paths first, then the
 * greatest output at that depth. Tokens at the configured maximum depth still
 * quote outgoing edges; those outputs cannot seed another input reference. */
export async function buildEffectiveMids(input: {
  /** Verified pricing-state identity; raw mids are deliberately not consumed. */
  readonly pricing: EffectivePricingInput;
  readonly quoteGraph?: VerifiedGraphView;
  readonly weth: string;
  /** Shared with startup input preparation; omitted uses the one process setting. */
  readonly maxInputPathHops?: number;
  /** Flash-loanable entry tokens eligible for preparatory Step-0 WETH seeding (`0` formal hops)
   * and Formal Hop-1 multi-entry selection (`WETH -> A` vs `F -> A`). */
  readonly entryTokens?: ReadonlySet<string>;
  readonly gasCostWei: bigint | null;
  /** Explicit diagnostic notional. Omitted by live callers. */
  readonly fixedWethInput?: bigint;
  readonly enumerationSpreadBps: number;
  /** Requote clean rows only when their forward input quantity changes.
   * Off preserves each clean row's original amount pair and input lineage. */
  readonly cascadeAmountChanges?: boolean;
  readonly quote: EffectiveMidQuote;
  /** Called once per nonempty fresh layer, after its input amounts are known.
   * All quotes from the previous layer have settled before new bindings are
   * prepared. Simulation samples consume their explicit funding lineage. */
  readonly prepareQuote?: (requiredEdgeIds: ReadonlySet<string>) => Promise<void>;
  readonly control: AdapterWorkControl;
  readonly concurrency: number;
  readonly previous?: EffectiveMidSnapshot;
  /** Run-local policy exclusions, not Ready/admission rejections. Apply before
   * carry and quote preparation, including each-block and full refreshes. */
  readonly disabledEdgeIds?: ReadonlySet<string>;
  /** The complete pricing-state touched set. Undefined is
   * bootstrap/full refresh, not an empty block. Pricing references only: no
   * per-method reuse declaration. Amount-change invalidation is opt-in above. */
  readonly touchedStateKeys?: ReadonlySet<string>;
  /** Family each-block pricing state keys (already included in touchedStateKeys).
   * Used only to tag their quote requests for separate transport batching. */
  readonly perBlockRefreshStateKeys?: ReadonlySet<string>;
  /** Issued by the caller only for complete forward canonical activity and
   * on-touch reusable receipts with independently clean target dependencies. */
  readonly historicalRankingPolicy?: {
    readonly isCleanOnTouchReceipt:(edge:TokenEdge,stateKey:string,variantId:string)=>boolean;
  };
  readonly poolPriceRefreshPlan?: {
    readonly planOwner?: object;
    readonly shouldRefresh:(edge:TokenEdge,priorVerifiedVariantId?:string)=>boolean;
    readonly candidateRefreshEdgeIds?:(graphEdges:readonly TokenEdge[])=>ReadonlySet<string>|undefined;
  };
  readonly reorgCommonAncestorNumber?: number;
  /** Quote these exact public directions using the ordinary funded execution
   * path even when otherwise reusable. Does not touch their pool or siblings. */
  readonly requireFreshEdgeIds?:ReadonlySet<string>;
  /** A complete, forward-only activity union, before the coordinator adds static each-block
   * policies. For logical routes only, a verified funded receipt may identify an on-touch
   * private encoding despite another encoding adding the same public key every block. */
  readonly forcedRefresh?: {
    readonly actualTouched: ReadonlySet<string>;
    readonly isOnTouchVariant: (edge: TokenEdge, stateKey: string, variantId: string) => boolean;
  };
  /** Bounded periodic telemetry. Observer errors cannot change quote results. */
  readonly onProgress?: (progress: EffectiveMidProgress) => void;
}): Promise<EffectiveMidSnapshot> {
  const started = Date.now();
  // Wall intervals only: a quote wave includes I/O, JS processing and any GC.
  // Keep this outside the snapshot/replay contract and never trace per row.
  const diagnostic = process.env.SEARCHER_STATE_LATENCY_DIAGNOSTICS === "1" ? {
    startedAt: performance.now(), setupMs: 0, progressCallbackMs: 0, assemblyMs: 0,
    prefixTouchedRejections: new Set<number>(),
    waves: [] as { depth: number; directions: number; fresh: number;
      planningMs: number; sessionPrepareMs: number; quoteWorkMs: number; propagationMs: number }[],
  } : undefined;
  const { pricing, control } = input;
  const maxInputPathHops = effectiveInputPathHops(input.maxInputPathHops ?? resolveEffectiveInputPathHops());
  if (!Number.isSafeInteger(input.concurrency) || input.concurrency < 1 ||
      !Number.isFinite(input.enumerationSpreadBps) || input.enumerationSpreadBps < 0) {
    throw new Error("invalid effective-mid work or spread policy");
  }
  if (input.gasCostWei !== null && input.gasCostWei <= 0n) throw new Error("invalid gas cost");
  if (input.fixedWethInput !== undefined && input.fixedWethInput <= 0n) throw new Error("invalid fixed effective input");
  const target = input.quoteGraph ?? pricing;
  const source = Object.freeze({
    number: target.sourceBlock, hash: target.sourceBlockHash.toLowerCase(), generation: target.generation,
  });
  // A strictly-positive opportunity filter may have a zero threshold. There
  // is no finite gas-cover notional at 0%; use the same global fallback P,
  // without changing the enumeration threshold or pretending this covers gas.
  const gasCostWei = input.fixedWethInput !== undefined || input.enumerationSpreadBps === 0 ? null : input.gasCostWei;
  const defaultInput = input.fixedWethInput ?? DEFAULT_EFFECTIVE_WETH_INPUT;
  const referenceWethInput = gasCostWei === null ? defaultInput :
    gasReferenceInput(gasCostWei, { num: 1n, den: 1n }, input.enumerationSpreadBps)!;
  const weth = input.weth.toLowerCase();
  const entryList = normalizeEffectiveEntryTokens(
    input.entryTokens ?? input.previous?.entryTokens,
    weth,
  );
  const entrySet = entryList && entryList.length > 0 ? new Set(entryList) : undefined;
  const verifyContext = {
    source,
    maxInputPathHops,
    weth,
    ...(entryList?.length ? { entryTokens: entryList } : {}),
    ...(entrySet ? { entrySet } : {}),
  };
  const rawGraphEdges = (input.quoteGraph ?? pricing.graph).edges;
  const edges = graphEdgeIndex(rawGraphEdges);
  // A simple token path cannot use more distinct steps than the graph has
  // edges. This allocation bound follows topology, not another funding policy.
  const samplingDepthLimit = Math.min(maxInputPathHops, edges.size);
  const stateKeyFor = (edgeId: string, edge: (typeof pricing.graph.edges)[number]) =>
    (pricing.pricingStateKeyByEdgeKey?.get(edgeId) ?? edgeInstanceKey(edge)).toLowerCase();
  // Membership comes from the verified graph, never the availability of a raw
  // mid. In particular, a successful Exact can recover an unpriced direction.
  const { spec: cachedSpec, cacheable: specCacheable } = getGraphWorkSpec(
    rawGraphEdges,
    edges,
    pricing.pricingStateKeyByEdgeKey,
  );
  const keys = cachedSpec.keys;
  const presentKeysSet = cachedSpec.presentKeysSet;
  const totalDirections = cachedSpec.edgeMeta.length;
  const metaAt = (index: number): GraphWorkEdgeMeta => cachedSpec.edgeMeta[index]!;
  const amountInByIndex = new Map<number, bigint>();
  const refByIndex = new Map<number, EffectiveAmountReference>();
  const getAmountIn = (index: number): bigint | null => amountInByIndex.get(index) ?? null;
  const setAmountIn = (index: number, value: bigint | null) => {
    if (value === null) amountInByIndex.delete(index);
    else amountInByIndex.set(index, value);
  };
  const getRef = (index: number): EffectiveAmountReference | undefined => refByIndex.get(index);
  const setRef = (index: number, value: EffectiveAmountReference | undefined) => {
    if (value === undefined) refByIndex.delete(index);
    else refByIndex.set(index, value);
  };

  let steadyBase: SteadyRowVector | undefined;
  let fullRows: (EffectiveMidRow | undefined)[] | undefined;
  const sparseRows = new Map<number, EffectiveMidRow | undefined>();
  const rowAt = (index: number): EffectiveMidRow | undefined =>
    steadyBase !== undefined
      ? (sparseRows.has(index) ? sparseRows.get(index) : steadyBase.get(index))
      : fullRows![index];
  const setRowSlot = (index: number, row: EffectiveMidRow | undefined) => {
    if (steadyBase !== undefined) sparseRows.set(index, row);
    else fullRows![index] = row;
  };

  const byStatus: Record<string, number> = {};
  const reusedIndices = new Set<number>();
  let settledDirections = 0, failedWithRevertEvidence = 0;
  let quoteCallsStarted = 0, quoteCallsSettled = 0;
  let frontierDirections = 0;
  let lastProgressAt = Date.now();
  let phase: EffectiveMidProgress["phase"] = "preparing";
  const storeRow = (index: number, row: EffectiveMidRow, reused = false) => {
    const prior = rowAt(index);
    if (prior) {
      const nextCount = byStatus[prior.status]! - 1;
      if (nextCount === 0) delete byStatus[prior.status];
      else byStatus[prior.status] = nextCount;
      if (prior.failureEvidence === "evm-revert-observed") failedWithRevertEvidence--;
    } else settledDirections++;
    setRowSlot(index, row);
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
    if (row.failureEvidence === "evm-revert-observed") failedWithRevertEvidence++;
    if (reused) reusedIndices.add(index); else reusedIndices.delete(index);
  };
  const report = () => {
    if (!input.onProgress) return;
    const reportStartedAt = diagnostic ? performance.now() : 0;
    const now = Date.now(), cancelled = byStatus.cancelled ?? 0;
    lastProgressAt = now;
    try { input.onProgress(Object.freeze({
      sourceBlock: source.number, sourceBlockHash: source.hash, generation: source.generation, phase,
      totalDirections, processedDirections: settledDirections - cancelled,
      pendingDirections: totalDirections - settledDirections, cancelledDirections: cancelled,
      successfulDirections: byStatus.quoted ?? 0, failedWithRevertEvidence,
      otherQuoteFailures: (byStatus["quote-failed"] ?? 0) - failedWithRevertEvidence,
      reusedDirections: reusedIndices.size, quoteCallsStarted, quoteCallsSettled, frontierDirections,
      inFlight: quoteCallsStarted - quoteCallsSettled, byStatus: Object.freeze({ ...byStatus }),
      elapsedMs: Math.max(0, now - started), observedAtMs: now,
    })); } catch { /* Telemetry has no effect on pricing. */ }
    finally { if (diagnostic) diagnostic.progressCallbackMs += Math.max(0, performance.now() - reportStartedAt); }
  };
  const closed = () => control.signal?.aborted === true ||
    (control.deadlineAtMs !== undefined && Date.now() >= control.deadlineAtMs);
  const writeRow = (index: number, result: Pick<EffectiveMidRow,
    "status" | "amountOut" | "effectiveMid" | "quotedAt" | "carried" | "failureEvidence" | "amountSpent" | "pricingMethod" |
    "executionVerification">) => {
    const { edgeId, instanceKey, tokenIn, tokenOut } = metaAt(index);
    const amountIn = getAmountIn(index);
    const created = Object.freeze({ edgeId, instanceKey, tokenIn, tokenOut, amountIn, ...result });
    storeRow(index, created);
    const reference = getRef(index);
    if (reference) rowAmountReferences.set(created, reference);
  };
  const unavailable = (index: number, status: EffectiveMidRow["status"]) =>
    writeRow(index, { status, amountOut: null, effectiveMid: null });
  const failed = (index: number, error: unknown, revertedResults: number) => {
    const status = closed() ? "cancelled" :
      (error as { code?: unknown })?.code === "CHAIN_AMOUNT_QUOTE_UNAVAILABLE" ? "unsupported" : "quote-failed";
    writeRow(index, { status, amountOut: null, effectiveMid: null,
      ...(status === "quote-failed" && (revertedResults > 0 || (error as { code?: unknown })?.code === "STARTUP_EXECUTION_REVERT")
        ? { failureEvidence: "evm-revert-observed" as const } : {}) });
  };
  const accept = (index: number, result: Awaited<ReturnType<EffectiveMidQuote>>) => {
    if (closed()) { unavailable(index, "cancelled"); return; }
    const item = metaAt(index);
    if (result.inputReference !== undefined) {
      const prior = getRef(index), actual = result.inputReference;
      if (!prior || result.pricingMethod !== "startup-simulation" ||
          actual.path.length !== prior.path.length ||
          formalInputPathHops(actual.path, weth, entrySet) > maxInputPathHops ||
          typeof actual.amountIn !== "bigint" || actual.amountIn <= 0n) {
        throw new Error("simulation changed the requested input lineage");
      }
      let token = weth, amount = prior.path[0]?.amountIn ?? prior.amountIn;
      const path: EffectiveMidRow[] = [];
      for (let i = 0; i < actual.path.length; i++) {
        const row = actual.path[i]!;
        const requested = prior.path[i]!, edge = edges.get(row.edgeId);
        if (!edge || row.edgeId !== requested.edgeId || row.instanceKey !== edgeInstanceKey(edge) ||
            row.instanceKey !== requested.instanceKey || row.tokenIn !== token ||
            row.tokenIn !== edge.tokenIn.toLowerCase() || row.tokenOut !== edge.tokenOut.toLowerCase() ||
            row.status !== "quoted" || row.amountIn !== amount ||
            typeof row.amountOut !== "bigint" || row.amountOut <= 0n ||
            row.quotedAt?.number !== source.number || row.quotedAt.hash.toLowerCase() !== source.hash ||
            row.quotedAt.generation !== source.generation || input.disabledEdgeIds?.has(row.edgeId) ||
            row.amountSpent !== undefined && (row.amountSpent < 0n || row.amountSpent > row.amountIn)) {
          throw new Error("simulation input lineage does not match the requested route/source");
        }
        const rate = Number(row.amountOut) / Number(row.amountIn);
        if (!Number.isFinite(rate) || rate <= 0 || row.effectiveMid !== rate) {
          throw new Error("simulation input lineage has an invalid rate");
        }
        const frozenRow: EffectiveMidRow = Object.freeze({
          ...row,
          ...(row.executionVerification === undefined
            ? {}
            : {
                executionVerification: Object.isFrozen(row.executionVerification) &&
                    Object.getPrototypeOf(row.executionVerification) === Object.prototype
                  ? row.executionVerification
                  : Object.freeze({ ...row.executionVerification }),
              }),
          quotedAt: source,
        });
        if (edge.executionVerification === "startup-simulation" && !effectiveRowExecutionVerified(verifyContext,
          frozenRow, edge, { amountIn: frozenRow.amountIn!, path: Object.freeze(path.slice()) })) {
          throw new Error("simulation input lineage lacks current execution verification");
        }
        token = frozenRow.tokenOut; amount = frozenRow.amountOut!;
        path.push(frozenRow);
      }
      if (token !== item.edge.tokenIn.toLowerCase() || actual.amountIn !== amount || result.amountIn !== amount) {
        throw new Error("simulation target budget differs from the prefix output");
      }
      setRef(index, Object.freeze({ amountIn: actual.amountIn, path: Object.freeze(path) }));
      setAmountIn(index, actual.amountIn);
    }
    const amountIn = getAmountIn(index);
    if (amountIn === null || result.source.number !== source.number || result.source.hash.toLowerCase() !== source.hash ||
        result.source.generation !== source.generation || result.amountIn !== amountIn) {
      throw new Error("effective quote changed source or amount");
    }
    const amountOut = result.amountOut;
    const rate = Number(amountOut) / Number(amountIn);
    if (amountOut < 0n || !Number.isFinite(rate) || (amountOut > 0n && rate <= 0) ||
        result.amountSpent !== undefined && (typeof result.amountSpent !== "bigint" ||
          result.amountSpent < 0n || result.amountSpent > amountIn)) {
      throw new Error("invalid quote output");
    }
    const status = amountOut > 0n ? "quoted" : "no-output";
    const frozenVerification = result.executionVerification === undefined
      ? undefined
      : Object.freeze({ ...result.executionVerification });
    const created: EffectiveMidRow = Object.freeze({
      edgeId: item.edgeId,
      instanceKey: item.instanceKey,
      tokenIn: item.tokenIn,
      tokenOut: item.tokenOut,
      amountIn,
      status,
      amountOut,
      effectiveMid: amountOut > 0n ? rate : null,
      ...(result.amountSpent === undefined ? {} : { amountSpent: result.amountSpent }),
      ...(result.pricingMethod === undefined ? {} : { pricingMethod: result.pricingMethod }),
      ...(frozenVerification === undefined ? {} : { executionVerification: frozenVerification }),
      ...(status === "quoted" ? { quotedAt: source } : {}),
    });
    if (status === "quoted" && item.edge.executionVerification === "startup-simulation" &&
        !effectiveRowExecutionVerified(verifyContext, created, item.edge, getRef(index))) {
      throw new Error("effective quote lacks current execution verification");
    }
    if (closed()) { unavailable(index, "cancelled"); return; }
    storeRow(index, created);
    const reference = getRef(index);
    if (reference) rowAmountReferences.set(created, reference);
    if(status==="quoted"&&item.edge.executionVerification==="startup-simulation"&&frozenVerification?.variantId)
      issuedRankingReceipts.add(frozenVerification);
  };

  // Classify carry before any quote can yield. Only snapshots built with this
  // policy in this process may carry; deserialized raw-mid-era amounts cannot.
  const previous = input.previous;
  const previousState = previous && amountReferenceState.get(previous);
  const canReuse = previous !== undefined && previousState?.weth === weth && input.touchedStateKeys !== undefined &&
    effectiveInputPathHops(previous.maxInputPathHops) === maxInputPathHops &&
    ((input.fixedWethInput === undefined && previous.reference !== "fixed") ||
      (previous.reference === "fixed" && previous.referenceWethInput === input.fixedWethInput)) &&
    ((source.number > previous.source.number && source.generation > previous.source.generation) ||
      (source.number === previous.source.number && source.generation >= previous.source.generation &&
        source.hash === previous.source.hash.toLowerCase()));
  const reusable = new Map<number, EffectiveMidRow>();
  const graphEdges=(input.quoteGraph??pricing.graph).edges;
  const oldRanking=previous&&rankingState.get(previous);
  const rankingPolicy=canReuse && previous?.complete && source.number>previous.source.number &&
    !input.cascadeAmountChanges && oldRanking?.edges===graphEdges && graphEdgeIndexes.has(graphEdges)
    ? input.historicalRankingPolicy:undefined;
  const poolPlan=canReuse && previous.complete && source.number>previous.source.number && !input.cascadeAmountChanges &&
    oldRanking?.edges===graphEdges && graphEdgeIndexes.has(graphEdges) ? input.poolPriceRefreshPlan : undefined;
  const baseRequestedOrigins: ReadonlyMap<string, EffectiveMidRow> | undefined = poolPlan
    ? (oldRanking?.requestedOrigins ?? OverlayReadonlyMap.from<string, EffectiveMidRow>())
    : undefined;
  const originSets = new Map<string, EffectiveMidRow>();
  const originDeletedRows = new Map<string, EffectiveMidRow>();
  const originDeletes = new Set<string>();
  const getRequestedOrigin = (edgeId: string): EffectiveMidRow | undefined => {
    if (originSets.has(edgeId)) return originSets.get(edgeId);
    if (originDeletes.has(edgeId)) return undefined;
    return baseRequestedOrigins?.get(edgeId);
  };
  const setRequestedOrigin = (edgeId: string, sourceRow: EffectiveMidRow) => {
    const prevBase = baseRequestedOrigins?.get(edgeId);
    originDeletes.delete(edgeId);
    if (prevBase === sourceRow) {
      originSets.delete(edgeId);
      originDeletedRows.delete(edgeId);
      return;
    }
    if (prevBase !== undefined) originDeletedRows.set(edgeId, prevBase);
    originSets.set(edgeId, sourceRow);
  };
  const deleteRequestedOrigin = (edgeId: string) => {
    const prevBase = baseRequestedOrigins?.get(edgeId);
    originSets.delete(edgeId);
    if (prevBase !== undefined) {
      originDeletes.add(edgeId);
      originDeletedRows.set(edgeId, prevBase);
    }
  };
  const poolClean=new Set<number>(),poolDirty=new Set<number>();let poolDispatches=0;
  const rankingCandidates=new Map<number,RankingEntry>();
  const forcedRefresh = canReuse && previous?.complete && source.number > previous.source.number
    ? input.forcedRefresh : undefined;
  // Eligibility only: the owning caller must still pass the normal previous-source
  // receipt verification for the target AND each embedded step, including script/amount
  // lineage. A prefix's variant can differ from the separately published row for that edge.
  const stateRejectsReceipt = (key: string, row: EffectiveMidRow, edge: TokenEdge) => {
    if (!input.touchedStateKeys!.has(key)) return false;
    const rule = forcedRefresh, variant = row.executionVerification?.variantId;
    return !rule || rule.actualTouched.has(key) || edge.executionVerification !== "startup-simulation" ||
      row.status !== "quoted" || row.pricingMethod !== "startup-simulation" || !variant ||
      !rule.isOnTouchVariant(edge, key, variant);
  };
  const referenceCanCarry = (
    reference: EffectiveAmountReference | undefined,
    requireExecution: boolean,
    diagnosticIndex?: number,
    allowHistoricalPrefix = false,
  ) => {
    if (!reference) return !requireExecution;
    const required =
      requireExecution ||
      (!allowHistoricalPrefix &&
        reference.path.some(row => edges.get(row.edgeId)?.executionVerification === "startup-simulation"));
    return reference.path.every((row, i) => {
      const bound = edges.get(row.edgeId);
      if (!bound || ((forcedRefresh || allowHistoricalPrefix) && input.disabledEdgeIds?.has(row.edgeId))) return false;
      if (!required) return true;
      if (!previous) return false;
      if (stateRejectsReceipt(stateKeyFor(row.edgeId, bound), row, bound)) {
        if (diagnostic && diagnosticIndex !== undefined) diagnostic.prefixTouchedRejections.add(diagnosticIndex);
        return false;
      }
      return effectiveRowExecutionVerified(previous, row, bound, { amountIn: row.amountIn!, path: reference.path.slice(0, i) });
    });
  };
  const enabled = (index: number) => {
    const { edgeId, edge } = metaAt(index);
    return !input.disabledEdgeIds?.has(edgeId) &&
      (!edge.leavesStandingPosition || pricing.pricingStateKeyByEdgeKey?.has(edgeId));
  };
  const reuseEmptyTombstone = (
    index: number,
    prior: EffectiveMidRow | undefined,
    item: GraphWorkEdgeMeta,
    status: "disabled-for-run" | "missing-valuation" | "unsupported",
  ): boolean => {
    if (
      prior?.status === status && Object.isFrozen(prior) &&
      prior.edgeId === item.edgeId && prior.instanceKey === item.instanceKey &&
      prior.tokenIn === item.tokenIn && prior.tokenOut === item.tokenOut &&
      prior.amountIn === null && prior.amountOut === null && prior.effectiveMid === null &&
      prior.quotedAt === undefined && prior.carried === undefined && prior.failureEvidence === undefined &&
      prior.eth === undefined && prior.enumeration === undefined && !rowAmountReferences.has(prior)
    ) {
      storeRow(index, prior);
      return true;
    }
    return false;
  };
  const previousRowsMap = canReuse ? previous.rows : undefined;
  const hasDisabledEdges = (input.disabledEdgeIds?.size ?? 0) > 0;
  const hasRequireFreshEdges = (input.requireFreshEdgeIds?.size ?? 0) > 0;

  const classifyIndex = (index: number) => {
    const item = metaAt(index);
    const { edgeId, edge } = item;
    if (hasDisabledEdges && input.disabledEdgeIds!.has(edgeId)) {
      const prior = previousRowsMap?.get(edgeId);
      if (!reuseEmptyTombstone(index, prior, item, "disabled-for-run")) {
        unavailable(index, "disabled-for-run");
      }
    } else if (edge.leavesStandingPosition && !pricing.pricingStateKeyByEdgeKey?.has(edgeId)) {
      const prior = previousRowsMap?.get(edgeId);
      if (!reuseEmptyTombstone(index, prior, item, "unsupported")) {
        unavailable(index, "unsupported");
      }
    } else if (closed()) {
      unavailable(index, "cancelled");
    } else {
      const prior = previousRowsMap?.get(edgeId);
      if (poolPlan && previous && edge.executionVerification === "startup-simulation" && !edge.leavesStandingPosition) {
        const old = oldRanking!.byId.get(edgeId);
        const sourceRow = prior?.status === "quoted" ? prior : oldRanking!.restoredPoolOrigins?.get(edgeId);
        const proof = sourceRow?.executionVerification;
        const verified = sourceRow?.status === "quoted" && proof?.variantId && sourceRow.quotedAt && typeof sourceRow.amountIn === "bigint" &&
          typeof sourceRow.amountOut === "bigint" && sourceRow.effectiveMid !== null && (issuedRankingReceipts.has(proof) ||
            oldRanking!.restoredPoolOrigins?.get(edgeId)?.executionVerification === proof) &&
          previousState!.verifiedExecutions.has(proof.receiptHash) && rowAmountReferences.has(sourceRow);
        const fromOrphanedBranch = input.reorgCommonAncestorNumber !== undefined &&
          sourceRow?.quotedAt !== undefined &&
          sourceRow.quotedAt.number > input.reorgCommonAncestorNumber;
        if (verified && !fromOrphanedBranch && getRequestedOrigin(edgeId) !== sourceRow) {
          setRequestedOrigin(edgeId, sourceRow);
        }
        const existing = old?.edge === edge ? old : undefined;
        if ((hasRequireFreshEdges && input.requireFreshEdgeIds!.has(edgeId)) || poolPlan.shouldRefresh(edge, verified ? proof!.variantId : existing?.hint.variantId)) {
          poolDirty.add(index);
        } else {
          poolClean.add(index);
          if (existing) rankingCandidates.set(index, existing);
          else if (verified) rankingCandidates.set(index, {
            edge, cause: "poolUnchanged",
            prefix: Object.freeze(rowAmountReferences.get(sourceRow!)!.path.map(s => s.edgeId)),
            hint: Object.freeze({
              kind: "historical-ranking-only", edgeId, instanceKey: sourceRow!.instanceKey, tokenIn: sourceRow!.tokenIn, tokenOut: sourceRow!.tokenOut,
              amountIn: sourceRow!.amountIn!, amountOut: sourceRow!.amountOut!,
              ...(sourceRow!.amountSpent === undefined ? {} : { amountSpent: sourceRow!.amountSpent }),
              effectiveMid: sourceRow!.effectiveMid!, quotedAt: sourceRow!.quotedAt!,
              receiptHash: proof!.receiptHash, variantId: proof!.variantId!,
            }),
          });
          if (!reuseEmptyTombstone(index, prior, item, "missing-valuation")) {
            unavailable(index, "missing-valuation");
          }
        }
        return;
      }
      if (hasRequireFreshEdges && input.requireFreshEdgeIds!.has(edgeId)) return;
      const stateKey = stateKeyFor(edgeId, edge);
      const fromOrphanedBranch =
        input.reorgCommonAncestorNumber !== undefined &&
        prior?.quotedAt !== undefined &&
        prior.quotedAt.number > input.reorgCommonAncestorNumber;
      const allowStandingHistoricalPrefix =
        edge.leavesStandingPosition &&
        edge.executionVerification !== "startup-simulation" &&
        !input.cascadeAmountChanges;
      if (prior && !fromOrphanedBranch && (prior.status === "quoted" || (previous!.complete && prior.status !== "cancelled")) && prior.edgeId === edgeId &&
          prior.instanceKey === item.instanceKey &&
          prior.tokenIn === item.tokenIn && prior.tokenOut === item.tokenOut &&
          !stateRejectsReceipt(stateKey, prior, edge) &&
          referenceCanCarry(
            rowAmountReferences.get(prior),
            edge.executionVerification === "startup-simulation",
            index,
            allowStandingHistoricalPrefix,
          ) &&
          (edge.executionVerification !== "startup-simulation" ||
            effectiveRowExecutionVerified(previous!, prior, edge))) {
        reusable.set(index, prior);
        if (!input.cascadeAmountChanges) storeRow(index, prior, true);
      } else if (rankingPolicy && previous && edge.executionVerification === "startup-simulation" && !edge.leavesStandingPosition) {
        const old = oldRanking!.byId.get(edgeId);
        if (old && old.edge === edge && old.prefix.every(id => !input.disabledEdgeIds?.has(id)) &&
          rankingPolicy.isCleanOnTouchReceipt(edge, stateKey, old.hint.variantId)) {
          rankingCandidates.set(index, old);
        } else if (!old && prior?.status === "quoted" && prior.quotedAt && prior.executionVerification?.variantId &&
          issuedRankingReceipts.has(prior.executionVerification) && typeof prior.amountIn === "bigint" && typeof prior.amountOut === "bigint" &&
          prior.effectiveMid !== null && effectiveRowExecutionVerified(previous, prior, edge) &&
          rankingPolicy.isCleanOnTouchReceipt(edge, stateKey, prior.executionVerification.variantId)) {
          const prefix = rowAmountReferences.get(prior)?.path;
          if (prefix && prefix.every(s => edges.has(s.edgeId) && !input.disabledEdgeIds?.has(s.edgeId))) {
            const dirtyPrefix = prefix.some(s => stateRejectsReceipt(stateKeyFor(s.edgeId, edges.get(s.edgeId)!), s, edges.get(s.edgeId)!));
            const dirtyExecutionSubscription = stateRejectsReceipt(stateKey, prior, edge);
            if (!dirtyPrefix && !dirtyExecutionSubscription) return;
            const hint: EffectiveHistoricalRankingHint = Object.freeze({
              kind: "historical-ranking-only", edgeId,
              instanceKey: prior.instanceKey, tokenIn: prior.tokenIn, tokenOut: prior.tokenOut,
              amountIn: prior.amountIn, amountOut: prior.amountOut,
              ...(prior.amountSpent === undefined ? {} : { amountSpent: prior.amountSpent }),
              effectiveMid: prior.effectiveMid,
              quotedAt: Object.freeze({ ...prior.quotedAt }), receiptHash: prior.executionVerification.receiptHash,
              variantId: prior.executionVerification.variantId,
            });
            rankingCandidates.set(index, {
              edge, hint, prefix: Object.freeze(prefix.map(s => s.edgeId)),
              cause: dirtyPrefix ? (dirtyExecutionSubscription ? "both" : "prefixOnly") : "executionSubscriptionOnly",
            });
          }
        }
      }
    }
  };

  const candidateRefreshIds =
    canReuse &&
    poolPlan &&
    specCacheable &&
    !closed() &&
    oldRanking !== undefined &&
    !oldRanking.restoredPoolOrigins &&
    input.reorgCommonAncestorNumber === undefined &&
    oldRanking.steadyRows?.length === totalDirections &&
    oldRanking.steadyByStatus !== undefined &&
    poolPlan.planOwner !== undefined &&
    oldRanking.planOwner === poolPlan.planOwner
      ? poolPlan.candidateRefreshEdgeIds?.(rawGraphEdges)
      : undefined;

  let fastPoolCarryIndices: readonly number[] | undefined;
  let fastDeletedFromRankOnly = 0;
  if (candidateRefreshIds !== undefined && oldRanking !== undefined) {
    const inspectSet = new Set<number>(cachedSpec.nonSimOrStandingIndices);
    for (const idx of oldRanking.activeIndices ?? []) inspectSet.add(idx);
    for (const id of candidateRefreshIds) {
      const idx = cachedSpec.indexByEdgeId.get(id);
      if (idx !== undefined) inspectSet.add(idx);
    }
    if (hasRequireFreshEdges) {
      for (const id of input.requireFreshEdgeIds!) {
        const idx = cachedSpec.indexByEdgeId.get(id);
        if (idx !== undefined) inspectSet.add(idx);
      }
    }
    const prevDisabled = oldRanking.prevDisabled;
    const curDisabled = input.disabledEdgeIds;
    if (prevDisabled !== curDisabled) {
      for (const id of prevDisabled ?? []) {
        if (!curDisabled?.has(id)) {
          const idx = cachedSpec.indexByEdgeId.get(id);
          if (idx !== undefined) inspectSet.add(idx);
        }
      }
      for (const id of curDisabled ?? []) {
        if (!prevDisabled?.has(id)) {
          const idx = cachedSpec.indexByEdgeId.get(id);
          if (idx !== undefined) inspectSet.add(idx);
        }
      }
    }
    const sortedInspect = [...inspectSet].sort((a, b) => a - b);
    fastPoolCarryIndices = sortedInspect;
    steadyBase = oldRanking.steadyRows!;
    Object.assign(byStatus, oldRanking.steadyByStatus!);
    settledDirections = totalDirections;
    failedWithRevertEvidence = oldRanking.steadyFailedWithRevert ?? 0;
    for (const index of sortedInspect) {
      const priorRow = steadyBase.get(index);
      if (priorRow) {
        const nextCount = byStatus[priorRow.status]! - 1;
        if (nextCount === 0) delete byStatus[priorRow.status];
        else byStatus[priorRow.status] = nextCount;
        if (priorRow.failureEvidence === "evm-revert-observed") failedWithRevertEvidence--;
        settledDirections--;
        sparseRows.set(index, undefined);
      }
      classifyIndex(index);
    }
  } else {
    fullRows = new Array<EffectiveMidRow | undefined>(totalDirections);
    for (let index = 0; index < totalDirections; index++) {
      classifyIndex(index);
    }
  }

  const edgeExplicitRes = cachedEdgeExplicitRes;
  const edgeActionSelector = cachedEdgeActionSelector;
  const referenceSharesExplicitResource = (ref: EffectiveAmountReference | undefined, targetEdge: TokenEdge): boolean => {
    if (!ref || ref.path.length === 0) return false;
    const targetRes = edgeExplicitRes(targetEdge);
    if (!targetRes || targetRes.length === 0) return false;
    for (let i = 0; i < ref.path.length; i++) {
      const stepEdge = edges.get(ref.path[i]!.edgeId);
      if (!stepEdge) continue;
      const stepRes = edgeExplicitRes(stepEdge);
      if (!stepRes) continue;
      for (let j = 0; j < stepRes.length; j++) {
        if (targetRes.includes(stepRes[j]!)) return true;
      }
    }
    return false;
  };
  const referenceSharesSameSelectorResource = (ref: EffectiveAmountReference | undefined, targetEdge: TokenEdge): boolean => {
    if (!ref || ref.path.length === 0) return false;
    const targetRes = edgeExplicitRes(targetEdge);
    if (!targetRes || targetRes.length === 0) return false;
    const targetSel = edgeActionSelector(targetEdge);
    for (let i = 0; i < ref.path.length; i++) {
      const stepEdge = edges.get(ref.path[i]!.edgeId);
      if (!stepEdge || edgeActionSelector(stepEdge) !== targetSel) continue;
      const stepRes = edgeExplicitRes(stepEdge);
      if (!stepRes) continue;
      for (let j = 0; j < stepRes.length; j++) {
        if (targetRes.includes(stepRes[j]!)) return true;
      }
    }
    return false;
  };
  const references = new Map<string, EffectiveAmountReference>([[weth,
    Object.freeze({ amountIn: referenceWethInput, path: Object.freeze([]) })]]);
  const pending = Array.from({ length: samplingDepthLimit + 1 }, () => new Map<string, EffectiveAmountReference>());
  const sameWaveCandidates = Array.from(
    { length: samplingDepthLimit + 1 },
    () => new Map<string, EffectiveAmountReference[]>(),
  );
  const sameWaveFallbacks = new Map<string, readonly EffectiveAmountReference[]>();
  const deferredFallbacks = new Map<string, EffectiveAmountReference[]>();
  const diffSelectorFallbacks = new Map<string, EffectiveAmountReference[]>();
  const pendingDeferred = Array.from(
    { length: samplingDepthLimit + 1 },
    () => new Map<string, EffectiveAmountReference[]>(),
  );
  const deferredSelfResource = new Map<string, number[]>();
  const allowReferenceUpgrade = !canReuse || input.cascadeAmountChanges === true;
  let upgradedTokens = 0, upgradedDirections = 0, pinnedOwnReferences = 0;
  const betterReference = (a: EffectiveAmountReference, b: EffectiveAmountReference): boolean =>
    a.amountIn > b.amountIn || (a.amountIn === b.amountIn &&
      a.path.map(row => row.edgeId).join("\n") < b.path.map(row => row.edgeId).join("\n"));
  const compareFallbackReference = (a: EffectiveAmountReference, b: EffectiveAmountReference): number => {
    if (a === b) return 0;
    if (a.amountIn !== b.amountIn) return b.amountIn > a.amountIn ? 1 : -1;
    const dh = formalInputPathHops(a.path, weth, entrySet) - formalInputPathHops(b.path, weth, entrySet);
    return dh !== 0 ? dh : betterReference(a, b) ? -1 : 1;
  };
  const referenceResourceSig = (ref: EffectiveAmountReference): string => {
    const resSet = new Set<string>();
    for (let i = 0; i < ref.path.length; i++) {
      const stepEdge = edges.get(ref.path[i]!.edgeId);
      const stepRes = stepEdge ? edgeExplicitRes(stepEdge) : null;
      if (stepRes) for (const r of stepRes) resSet.add(r);
      else resSet.add(ref.path[i]!.instanceKey);
    }
    return [...resSet].sort().join("\0");
  };
  const referenceResourceSelectorSig = (ref: EffectiveAmountReference): string => {
    const sigSet = new Set<string>();
    for (let i = 0; i < ref.path.length; i++) {
      const step = ref.path[i]!;
      const stepEdge = edges.get(step.edgeId);
      const sel = stepEdge ? edgeActionSelector(stepEdge) : "";
      const stepRes = stepEdge ? edgeExplicitRes(stepEdge) : null;
      if (stepRes) for (const r of stepRes) sigSet.add(`${r}\u0001${sel}`);
      else sigSet.add(`${step.instanceKey}\u0001${sel}`);
    }
    return [...sigSet].sort().join("\0");
  };
  const recordDisjointCandidate = (
    bucket: Map<string, EffectiveAmountReference[]>,
    token: string,
    reference: EffectiveAmountReference,
    maxDistinct = 8,
  ) => {
    let list = bucket.get(token);
    if (!list) {
      list = [reference];
      bucket.set(token, list);
      return;
    }
    const sig = referenceResourceSig(reference);
    const sameSigIdx = list.findIndex(existing => referenceResourceSig(existing) === sig);
    if (sameSigIdx >= 0) {
      if (betterReference(reference, list[sameSigIdx]!)) list[sameSigIdx] = reference;
      return;
    }
    list.push(reference);
    if (list.length > maxDistinct) {
      list.sort((a, b) => (betterReference(a, b) ? -1 : 1));
      list.length = maxDistinct;
    }
  };
  const recordDiffSelectorCandidate = (
    token: string,
    reference: EffectiveAmountReference,
    maxDistinct = 8,
  ) => {
    let list = diffSelectorFallbacks.get(token);
    if (!list) {
      diffSelectorFallbacks.set(token, [reference]);
      return;
    }
    const sig = referenceResourceSelectorSig(reference);
    const sameSigIdx = list.findIndex(existing => referenceResourceSelectorSig(existing) === sig);
    if (sameSigIdx >= 0) {
      if (compareFallbackReference(reference, list[sameSigIdx]!) < 0) list[sameSigIdx] = reference;
      return;
    }
    list.push(reference);
    if (list.length > maxDistinct) {
      list.sort(compareFallbackReference);
      list.length = maxDistinct;
    }
  };
  const offer = (token: string, reference: EffectiveAmountReference) => {
    if (reference.path.length === 0) return;
    const hops = formalInputPathHops(reference.path, weth, entrySet);
    if (hops > samplingDepthLimit) return;
    if (token !== weth) recordDiffSelectorCandidate(token, reference);
    const primary = references.get(token);
    const primaryHops = primary ? formalInputPathHops(primary.path, weth, entrySet) : Infinity;
    if (!primary || (allowReferenceUpgrade && token !== weth && hops > primaryHops && reference.amountIn > primary.amountIn)) {
      const candidates = pending[hops]!;
      const prior = candidates.get(token);
      // Equal outputs use the complete edge path, independent of graph ordering
      // and asynchronous quote completion.
      if (!prior || betterReference(reference, prior)) {
        candidates.set(token, reference);
      }
      recordDisjointCandidate(sameWaveCandidates[hops]!, token, reference);
      if (!primary) return;
    }
    const waiting = deferredSelfResource.get(token);
    if (waiting && waiting.length > 0 && hops > primaryHops) {
      if (waiting.some(idx => !referenceSharesExplicitResource(reference, metaAt(idx).edge))) {
        recordDisjointCandidate(pendingDeferred[hops]!, token, reference);
      }
    }
  };
  const offerOutput = (row: EffectiveMidRow, reference: EffectiveAmountReference) => {
    if (row.status !== "quoted" || isPartialFillQuote(row.amountIn, row.amountSpent) ||
        edges.get(row.edgeId)!.leavesStandingPosition ||
        formalInputPathHops(reference.path, weth, entrySet) >= maxInputPathHops || row.tokenOut === weth ||
        row.tokenOut === row.tokenIn || reference.path.some(step => step.tokenIn === row.tokenOut || step.tokenOut === row.tokenOut)) return;
    offer(row.tokenOut, Object.freeze({ amountIn: row.amountOut!,
      path: Object.freeze([...reference.path, row]) }));
  };
  const seededClean = new Set<number>(poolClean);
  // Limit bridge work to the intersection of two bounded frontiers: reachable
  // from WETH and able to fund an actually dirty target input. Keeping only
  // yesterday's winning path would starve the target if that route is disabled
  // or its current quote fails. The existing forward pass still chooses the
  // shortest successful depth and the best *current* output at that depth.
  const bridges=new Set<string>();
  if(!poolPlan && rankingCandidates.size && samplingDepthLimit>0){
    const demanded=new Set<string>();
    for(let i=0;i<totalDirections;i++){
      const w=metaAt(i);
      const t=w.edge.tokenIn.toLowerCase();
      if(t!==weth&&enabled(i)&&!reusable.has(i)&&!rankingCandidates.has(i)&&(input.requireFreshEdgeIds?.has(w.edgeId)||input.touchedStateKeys!.has(stateKeyFor(w.edgeId,w.edge))))
        demanded.add(t);
    }
    if(demanded.size){
      const forward=new Map<string,Set<string>>(),back=new Map<string,Set<string>>(),neighbors=new Map<string,Set<string>>();
      const link=(map:Map<string,Set<string>>,a:string,b:string)=>{
        const list=map.get(a);if(list)list.add(b);else map.set(a,new Set([b]));
      };
      for(let i=0;i<totalDirections;i++){
        const {edge}=metaAt(i);
        if(!enabled(i)||edge.leavesStandingPosition)continue;
        const a=edge.tokenIn.toLowerCase(),b=edge.tokenOut.toLowerCase();if(a===b||b===weth)continue;
        link(forward,a,b);link(back,b,a);link(neighbors,a,b);link(neighbors,b,a);
      }
      // A dangling non-terminal token can only take a round trip through
      // the same neighbor. The funded forward sampler forbids such cycles.
      const removed=new Set<string>(),leaves=[...neighbors].filter(([,n])=>n.size<2).map(([t])=>t);
      for(const t of leaves){
        if(t===weth||demanded.has(t)||removed.has(t))continue;
        removed.add(t);
        for(const neighbor of neighbors.get(t)??[]){
          const n=neighbors.get(neighbor)!;n.delete(t);if(n.size<2)leaves.push(neighbor);
        }
      }
      const bridgeDepthLimit=samplingDepthLimit+(entrySet?1:0);
      function depths(start:Set<string>,adj:Map<string,Set<string>>,stop?:string){
        const distance=new Map<string,number>();
        let layer=start;for(let d=0;layer.size&&d<bridgeDepthLimit;d++){
          const next=new Set<string>();
          for(const t of layer){if(distance.has(t))continue;distance.set(t,d);
            if(t===stop||d+1>=bridgeDepthLimit)continue;
            for(const neighbor of adj.get(t)??[])if(!removed.has(neighbor)&&!distance.has(neighbor))next.add(neighbor);
          }layer=next;
        }return distance;
      }
      const soleDemand=demanded.size===1?demanded.values().next().value:undefined;
      const fromWeth=depths(new Set([weth]),forward,soleDemand),toDemand=depths(demanded,back,weth);
      for(const r of rankingCandidates.values()){
        const t=r.hint.tokenIn,o=r.hint.tokenOut;
        if(t!==o&&o!==weth&&t!==soleDemand&&!removed.has(t)&&!removed.has(o)&&
          (fromWeth.get(t)??Infinity)+1+(toDemand.get(o)??Infinity)<=bridgeDepthLimit)
          bridges.add(r.hint.edgeId);
      }
    }
  }
  const rankBase = fastPoolCarryIndices !== undefined && oldRanking !== undefined
    ? oldRanking.byId
    : undefined;
  const rankSets = new Map<string, RankingEntry>();
  const rankDeletes = new Set<string>();
  const setRankOnly = (edgeId: string, entry: RankingEntry) => {
    rankDeletes.delete(edgeId);
    rankSets.set(edgeId, entry);
  };
  if (fastPoolCarryIndices !== undefined && oldRanking !== undefined) {
    for (const index of fastPoolCarryIndices) {
      const id = metaAt(index).edgeId;
      if (rankBase!.has(id) && !rankDeletes.has(id)) {
        rankDeletes.add(id);
        fastDeletedFromRankOnly++;
      }
    }
  }
  for(const [i,entry] of rankingCandidates){
    if(bridges.has(entry.hint.edgeId))continue;
    if(!poolClean.has(i)){
      const prior = previousRowsMap?.get(entry.hint.edgeId);
      if (!reuseEmptyTombstone(i, prior, metaAt(i), "missing-valuation")) {
        unavailable(i,"missing-valuation");
      }
    }
    seededClean.add(i);setRankOnly(entry.hint.edgeId,entry);
  }
  // Proposals do not enter `references`, `pending`, or verifiedExecutions. Only the normal
  // current-source funded prefix+target simulation can turn them into an observed amount.
  const proposals=new Map<string,EffectiveAmountReference>(),proposedAt:number[][]=Array.from({length:samplingDepthLimit+1},()=>[]);
  const proposedRefByIndex=new Map<number,EffectiveAmountReference>();
  const unproposedDirtyTokens=new Set<string>();
  const exhaustedProposalOnly=new Set<number>();
  const paidChoices=new Map<string,Map<string,EffectiveAmountReference>>();
  let ensureTokenProposals: (token: string) => void = () => {};
  const hasAnyTokenProposal = (token: string): boolean => {
    if (proposals.has(token)) return true;
    ensureTokenProposals(token);
    return proposals.has(token);
  };
  // Same target/source and same WETH seed, ordered edges and private encodings produce the
  // same replay. A shared downstream pool reached through another prefix is NOT the same trial.
  const planKey=(r:EffectiveAmountReference,hops=r.path.length)=>{
    let out = String(r.path[0]?.amountIn ?? r.amountIn);
    const limit = Math.min(hops, r.path.length);
    for (let i = 0; i < limit; i++) {
      const s = r.path[i]!;
      out += "\u001f" + s.edgeId + "\u001e" + (s.executionVerification?.variantId ?? "");
    }
    return out;
  };
  let midOrigins: ReadonlyMap<string, EffectiveMidRow> | undefined;
  let midOriginsIdx: OriginsTokenLookup | undefined;
  const wanted = new Set<string>();
  const dirtyStanding: number[] = [];
  if (poolPlan) {
    for (const i of cachedSpec.nonSimOrStandingIndices) {
      const m = metaAt(i);
      if (
        m.edge.leavesStandingPosition &&
        m.edge.executionVerification !== "startup-simulation" &&
        m.tokenIn !== weth &&
        enabled(i) &&
        rowAt(i) === undefined &&
        !reusable.has(i)
      ) {
        dirtyStanding.push(i);
      }
    }
  }
  if(poolPlan&&(poolDirty.size||dirtyStanding.length)){
    for (const i of poolDirty) wanted.add(metaAt(i).edge.tokenIn.toLowerCase());
    for (const i of dirtyStanding) wanted.add(metaAt(i).tokenIn);
    const hasSimpleTokens=(path:readonly EffectiveMidRow[]):boolean=>{
      for(let i=0;i<path.length;i++){
        const t=path[i]!.tokenOut;
        if(t===weth)return false;
        for(let j=0;j<i;j++)if(path[j]!.tokenOut===t)return false;
      }
      return true;
    };
    const propose=(token:string,ref:EffectiveAmountReference)=>{
      const refHops=formalInputPathHops(ref.path,weth,entrySet);
      if(token===weth||!wanted.has(token)||!ref.path.length||refHops>samplingDepthLimit||
        ref.path[0]!.tokenIn!==weth||ref.path[0]!.amountIn!==referenceWethInput||ref.path[ref.path.length-1]!.tokenOut!==token||
        ref.path.some(s=>!edges.has(s.edgeId)||input.disabledEdgeIds?.has(s.edgeId)||edges.get(s.edgeId)!.leavesStandingPosition)||
        !hasSimpleTokens(ref.path))return;
      const prior=proposals.get(token);
      const priorHops=prior?formalInputPathHops(prior.path,weth,entrySet):Infinity;
      if(!prior||ref.amountIn>prior.amountIn||(ref.amountIn===prior.amountIn&&(refHops<priorHops||(refHops===priorHops&&betterReference(ref,prior)))))proposals.set(token,ref);
      const choices=paidChoices.get(token)??new Map<string,EffectiveAmountReference>();paidChoices.set(token,choices);
      const key=planKey(ref),same=choices.get(key);if(!same||ref.amountIn>same.amountIn)choices.set(key,ref);
    };
    if(!oldRanking?.restoredPoolOrigins)for(const [t,ref]of previousState!.references)propose(t,ref);
    midOrigins = OverlayReadonlyMap.apply(baseRequestedOrigins, originSets, originDeletes);
    const baseIdx = baseRequestedOrigins ? getOriginsTokenIndex(baseRequestedOrigins) : undefined;
    midOriginsIdx = baseIdx
      ? baseIdx.applyDelta(originSets, originDeletedRows, midOrigins)
      : getOriginsTokenIndex(midOrigins);
    originsTokenIndexes.set(midOrigins, midOriginsIdx);
    const restoredIdx = oldRanking?.restoredPoolOrigins ? getOriginsTokenIndex(oldRanking.restoredPoolOrigins) : undefined;
    const populatedProposalTokens = new Set<string>();
    const currentMidOrigins = midOrigins;
    const currentMidOriginsIdx = midOriginsIdx;
    ensureTokenProposals = (token: string) => {
      if (populatedProposalTokens.has(token) || !wanted.has(token)) return;
      populatedProposalTokens.add(token);
      for (const r of currentMidOriginsIdx.valuesForToken(token)) {
        const ref = rowAmountReferences.get(r)!;
        if (r.tokenIn === token) propose(token, ref);
        if (r.tokenOut === token && r.amountOut !== null && formalInputPathHops(ref.path, weth, entrySet) < samplingDepthLimit)
          propose(token, { amountIn: r.amountOut, path: [...ref.path, r] });
      }
      if (restoredIdx) {
        for (const r of restoredIdx.valuesForToken(token)) {
          if (currentMidOrigins.has(r.edgeId)) continue;
          const ref = rowAmountReferences.get(r);
          if (!ref) continue;
          if (r.tokenIn === token) propose(token, ref);
          if (r.tokenOut === token && r.amountOut !== null && formalInputPathHops(ref.path, weth, entrySet) < samplingDepthLimit)
            propose(token, { amountIn: r.amountOut, path: [...ref.path, r] });
        }
      }
    };
    const assignDirtyProposal = (i: number) => {
      const meta = metaAt(i);
      const token = meta.tokenIn;
      // Fixed route: a dirty direction keeps the input path it was last quoted
      // with (the startup choice, including multi-hop upgrades), persisted across
      // quiet blocks in requestedOrigins / restoredPoolOrigins.
      const prevRow=previousRowsMap?.get(meta.edgeId);
      const originRow=(prevRow?.status==="quoted"?prevRow:undefined)??getRequestedOrigin(meta.edgeId)??oldRanking?.restoredPoolOrigins?.get(meta.edgeId);
      const own=originRow?.status==="quoted"?rowAmountReferences.get(originRow):undefined;
      const ownStructurallyValid=!!own&&token!==weth&&own.path.length>0&&formalInputPathHops(own.path,weth,entrySet)<=samplingDepthLimit&&
        own.path[0]!.tokenIn===weth&&own.path[0]!.amountIn===referenceWethInput&&own.path[own.path.length-1]!.tokenOut===token&&
        own.path.every(s=>edges.has(s.edgeId)&&!input.disabledEdgeIds?.has(s.edgeId)&&!edges.get(s.edgeId)!.leavesStandingPosition)&&
        hasSimpleTokens(own.path);
      if(ownStructurallyValid&&!referenceSharesExplicitResource(own,meta.edge)){
        const choices=paidChoices.get(token)??new Map<string,EffectiveAmountReference>();paidChoices.set(token,choices);
        const key=planKey(own),same=choices.get(key);if(!same||own.amountIn>same.amountIn)choices.set(key,own);
        proposedRefByIndex.set(i,own);proposedAt[0]!.push(i);pinnedOwnReferences++;
        return;
      }
      ensureTokenProposals(token);
      let p=proposals.get(token);
      if(p&&referenceSharesExplicitResource(p,meta.edge)){
        p=[...(paidChoices.get(token)?.values()??[])]
          .filter(r=>!referenceSharesExplicitResource(r,meta.edge))
          .sort(compareFallbackReference)[0];
      }
      // Fallback only when no disjoint-resource producer exists: allow same-pool
      // funding exclusively across different selectors (e.g. add_liquidity ->
      // remove_liquidity_one_coin, deposit -> redeem), still blocking symmetric
      // same-pool same-selector swaps.
      if(!p){
        if(ownStructurallyValid&&!referenceSharesSameSelectorResource(own,meta.edge)){
          const choices=paidChoices.get(token)??new Map<string,EffectiveAmountReference>();paidChoices.set(token,choices);
          const key=planKey(own),same=choices.get(key);if(!same||own.amountIn>same.amountIn)choices.set(key,own);
          proposedRefByIndex.set(i,own);proposedAt[0]!.push(i);pinnedOwnReferences++;
          return;
        }
        p=[...(paidChoices.get(token)?.values()??[])]
          .filter(r=>!referenceSharesSameSelectorResource(r,meta.edge))
          .sort(compareFallbackReference)[0];
      }
      if(p){proposedRefByIndex.set(i,p);proposedAt[0]!.push(i);}
      else if(token!==weth)unproposedDirtyTokens.add(token);
    };
    for (const i of poolDirty) assignDirtyProposal(i);
    for (const i of dirtyStanding) assignDirtyProposal(i);
  }
  if (!input.cascadeAmountChanges) {
    // With cascading off, clean tuples remain historical samples. Their
    // ORIGINAL lineage can seed quantities even if an upstream pool changed;
    // never attach a new prefix to an old, differently sized output. All such
    // candidates are seeded before layers run, so their actual path depth,
    // rather than the current frontier depth, determines shortest-path rank.
    for (const [index, row] of reusable) {
      const reference = rowAmountReferences.get(row);
      const meta = metaAt(index);
      if (!reference || referenceSharesSameSelectorResource(reference, meta.edge) || !reference.path.every(step => {
        const edge = edges.get(step.edgeId);
        return edge && !edge.leavesStandingPosition && !input.disabledEdgeIds?.has(step.edgeId) &&
          step.instanceKey === edgeInstanceKey(edge) &&
          step.tokenIn === edge.tokenIn.toLowerCase() && step.tokenOut === edge.tokenOut.toLowerCase();
      })) continue;
      offer(meta.edge.tokenIn.toLowerCase(), reference);
      offerOutput(row, reference);
      // Its original input/output candidates are already seeded. Visiting this
      // row in a layer would only store the identical row and offer them again.
      if (row.amountIn !== null) seededClean.add(index);
    }
  }

  // Quote frontiers are indexed by input token, not repeated full-table scans.
  // Null-input clean rows stay here: a newly successful upstream quote may make
  // them reachable, even when their own state key was untouched.
  const workByToken = new Map<string, number[]>();
  const unseededNonStandingOutputs = !allowReferenceUpgrade && samplingDepthLimit > 0 ? new Set<string>() : undefined;
  if (fastPoolCarryIndices !== undefined) {
    for (const index of fastPoolCarryIndices) {
      if (seededClean.has(index) || !enabled(index)) continue;
      const m = metaAt(index);
      const token = m.edge.tokenIn.toLowerCase();
      const indices = workByToken.get(token);
      if (indices) indices.push(index); else workByToken.set(token, [index]);
      if (unseededNonStandingOutputs && !m.edge.leavesStandingPosition) {
        unseededNonStandingOutputs.add(m.tokenOut);
      }
    }
  } else {
    for (let index = 0; index < totalDirections; index++) {
      if (seededClean.has(index) || !enabled(index)) continue;
      const m = metaAt(index);
      const token = m.edge.tokenIn.toLowerCase();
      const indices = workByToken.get(token);
      if (indices) indices.push(index); else workByToken.set(token, [index]);
      if (unseededNonStandingOutputs && !m.edge.leavesStandingPosition) {
        unseededNonStandingOutputs.add(m.tokenOut);
      }
    }
  }
  if (unseededNonStandingOutputs) {
    // When allowReferenceUpgrade is false and no unseeded non-standing edge outputs `token`,
    // zero new `offer(token, ...)` calls can occur during the wave loop. Promoting its
    // shortest carried `pending[h]` reference directly into `pending[0]` executes dependent
    // standing/dirty edges in wave[0] instead of waiting for sequential wave[2]/wave[4],
    // while producing the exact same final reference and disjoint fallbacks.
    for (const token of workByToken.keys()) {
      if (token === weth || unseededNonStandingOutputs.has(token) || pending[0]!.has(token)) continue;
      let minHop = -1;
      for (let h = 1; h <= samplingDepthLimit; h++) {
        if (pending[h]!.has(token)) {
          minHop = h;
          break;
        }
      }
      if (minHop < 1) continue;
      pending[0]!.set(token, pending[minHop]!.get(token)!);
      pending[minHop]!.delete(token);
      const sameCands = sameWaveCandidates[minHop]!.get(token);
      if (sameCands) {
        sameWaveCandidates[0]!.set(token, sameCands);
        sameWaveCandidates[minHop]!.delete(token);
      }
      for (let h = minHop + 1; h <= samplingDepthLimit; h++) {
        pending[h]!.delete(token);
        const higherSame = sameWaveCandidates[h]!.get(token);
        if (higherSame) {
          for (const cand of higherSame) recordDisjointCandidate(pendingDeferred[0]!, token, cand);
          sameWaveCandidates[h]!.delete(token);
        }
        const higherDef = pendingDeferred[h]!.get(token);
        if (higherDef) {
          for (const cand of higherDef) recordDisjointCandidate(pendingDeferred[0]!, token, cand);
          pendingDeferred[h]!.delete(token);
        }
      }
    }
  }

  const wethAll = workByToken.get(weth) ?? [];
  const wethPrepIndices: number[] = [];
  const wethNonPrepIndices: number[] = [];
  if (entrySet && samplingDepthLimit > 0) {
    for (const idx of wethAll) {
      const meta = metaAt(idx);
      if (entrySet.has(meta.tokenOut) && !meta.edge.leavesStandingPosition) {
        wethPrepIndices.push(idx);
      } else {
        wethNonPrepIndices.push(idx);
      }
    }
  }
  const usePrepStep = wethPrepIndices.length > 0 && (
    !poolPlan || wethPrepIndices.some(idx => {
      if (rowAt(idx) !== undefined) return false;
      const out = metaAt(idx).tokenOut;
      return wanted.has(out) && (!hasAnyTokenProposal(out) || unproposedDirtyTokens.has(out));
    })
  );
  const startWave = usePrepStep ? -1 : 0;
  let earlyProposedWaveNeg1: number[] | undefined;
  let deferredProposedWave0: number[] | undefined;
  if (poolPlan && usePrepStep) {
    const prepOutputs = new Set<string>();
    for (const idx of wethPrepIndices) {
      if (rowAt(idx) === undefined) prepOutputs.add(metaAt(idx).tokenOut);
    }
    earlyProposedWaveNeg1 = [];
    deferredProposedWave0 = [];
    for (const idx of proposedAt[0]!) {
      if (prepOutputs.has(metaAt(idx).tokenIn)) deferredProposedWave0.push(idx);
      else earlyProposedWaveNeg1.push(idx);
    }
  }

  if (diagnostic) diagnostic.setupMs = Math.max(0, performance.now() - diagnostic.startedAt);
  report();
  const progressTimer = input.onProgress ? setInterval(report, 5000) : undefined;
  progressTimer?.unref();
  let finalRankOnly: ReadonlyMap<string, RankingEntry> | undefined;
  const runQuoteWave = async (
    depth: number,
    activeLayer: readonly number[],
    fresh: readonly number[],
    planningStartedAt: number,
    propagateOutputs: boolean,
  ) => {
    const wave = diagnostic ? { depth, directions: activeLayer.length, fresh: fresh.length,
      planningMs: Math.max(0, performance.now() - planningStartedAt),
      sessionPrepareMs: 0, quoteWorkMs: 0, propagationMs: 0 } : undefined;
    if (wave) diagnostic!.waves.push(wave);
    // Structural reachability is not a quote demand: failed upstream samples
    // and clean carried rows need no new authority. Batch only this frontier;
    // successful outputs below will determine the next one, without capping it.
    if (input.prepareQuote && fresh.length > 0 && !closed()) {
      phase = "preparing";
      report();
      const prepareStartedAt = wave ? performance.now() : 0;
      const prepareReportMs = diagnostic?.progressCallbackMs ?? 0;
      try { await input.prepareQuote(new Set(fresh.map(index => metaAt(index).edgeId))); }
      finally { if (wave) wave.sessionPrepareMs = Math.max(0, performance.now() - prepareStartedAt -
        (diagnostic!.progressCallbackMs - prepareReportMs)); }
    }
    if (phase !== "quoting") {
      phase = "quoting";
      report();
    }
    const quoteStartedAt = wave ? performance.now() : 0;
    const quoteReportMs = diagnostic?.progressCallbackMs ?? 0;
    let next = 0;
    const worker = async () => {
      for (;;) {
        const index = fresh[next++];
        if (index === undefined) return;
        if (closed()) { unavailable(index, "cancelled"); continue; }
        const item=metaAt(index),focused=!!poolPlan&&poolDirty.has(index);
        if(focused)poolDispatches++;
        let alternatives:EffectiveAmountReference[]|undefined,blocked:Set<string>|undefined;
        for(;;){
          const curAmountIn = getAmountIn(index)!;
          const curRef = getRef(index)!;
          const request:EffectiveMidQuoteRequest={edge:item.edge,amountIn:curAmountIn,reference:curRef,control,source,maxInputPathHops,
            ...(input.perBlockRefreshStateKeys?.has(stateKeyFor(item.edgeId,item.edge))?{lane:"each-block" as const}:{})};
          const observation={revertedResults:0};quoteCallsStarted++;
          try {
            const result=await observeAdapterRequests(observation,()=>input.quote(request));
            if(focused&&item.edge.executionVerification==="startup-simulation"&&request.reference.path.length&&!result.inputReference)throw new Error("pool refresh lacks current-source prefix receipts");
            accept(index,result);break;
          } catch(error){
            const id=focused&&!closed()&&startupFailedFundingEdge(error,request);
            const hop=id?request.reference.path.findIndex(step=>step.edgeId===id):-1;
            if(hop<0){failed(index,error,observation.revertedResults);break;}
            (blocked??=new Set()).add(planKey(request.reference,hop+1));
            if (!alternatives) {
              ensureTokenProposals(item.tokenIn);
              alternatives = [...(paidChoices.get(item.tokenIn)?.values() ?? [])]
                .filter(r => !referenceSharesSameSelectorResource(r, item.edge))
                .sort((a, b) => {
                  // Pop from tail: disjoint alternatives must be tried before any
                  // different-selector same-pool fallback, best candidate last.
                  const daSelf = referenceSharesExplicitResource(a, item.edge) ? 0 : 1;
                  const dbSelf = referenceSharesExplicitResource(b, item.edge) ? 0 : 1;
                  if (daSelf !== dbSelf) return daSelf - dbSelf;
                  if (a.amountIn !== b.amountIn) return a.amountIn > b.amountIn ? 1 : -1;
                  const da = formalInputPathHops(a.path, weth, entrySet), db = formalInputPathHops(b.path, weth, entrySet);
                  return db - da || (a === b ? 0 : betterReference(a, b) ? 1 : -1);
                });
            }
            let alt:EffectiveAmountReference|undefined;
            while(alternatives.length&&!closed()){
              const candidate=alternatives.pop()!;
              if(!candidate.path.some((_,i)=>blocked!.has(planKey(candidate,i+1)))){alt=candidate;break;}
            }
            if(!alt){ // The target never ran; do not persist a paid-looking budget or trigger a target failure exclusion.
              setRef(index,undefined);setAmountIn(index,null);exhaustedProposalOnly.add(index);unavailable(index,closed()?"cancelled":"missing-valuation");break;
            }
            setRef(index,alt);setAmountIn(index,alt.amountIn);
          } finally {
            quoteCallsSettled++;
            if(Date.now()-lastProgressAt>=5000)report();
          }
          if(closed()){unavailable(index,"cancelled");break;}
        }
      }
    };
    try { await Promise.all(Array.from({ length: Math.min(input.concurrency, fresh.length) }, worker)); }
    finally { if (wave) wave.quoteWorkMs = Math.max(0, performance.now() - quoteStartedAt -
      (diagnostic!.progressCallbackMs - quoteReportMs)); }
    if (propagateOutputs) {
      const propagationStartedAt = wave ? performance.now() : 0;
      for (const index of activeLayer) {
        const row = rowAt(index)!;
        const reference = input.cascadeAmountChanges ? getRef(index) : rowAmountReferences.get(row);
        if (reference) offerOutput(row, reference);
      }
      if (wave) wave.propagationMs = Math.max(0, performance.now() - propagationStartedAt);
    }
  };
  try {
  for (let depth = startWave; depth <= samplingDepthLimit; depth++) {
    const planningStartedAt = diagnostic ? performance.now() : 0;
    let layer: number[];
    let layerHasUpgrades = false;
    if (depth < 0) {
      if (poolPlan) {
        layer = [...new Set([...wethPrepIndices, ...wethNonPrepIndices, ...(earlyProposedWaveNeg1 ?? [])])]
          .filter(i => rowAt(i) === undefined);
      } else {
        layer = [...wethPrepIndices];
      }
    } else {
      layer = depth === 0 ? (usePrepStep ? (poolPlan ? [] : [...wethNonPrepIndices]) : [...wethAll]) : [];
      for (const [token, reference] of pending[depth]!) {
        const current = references.get(token);
        if (!current) {
          references.set(token, reference);
          for (const index of workByToken.get(token) ?? []) layer.push(index);
        } else if (allowReferenceUpgrade && token !== weth && reference.amountIn > current.amountIn) {
          recordDisjointCandidate(pendingDeferred[depth]!, token, current);
          for (const alt of sameWaveFallbacks.get(token) ?? []) {
            recordDisjointCandidate(pendingDeferred[depth]!, token, alt);
          }
          sameWaveFallbacks.delete(token);
          references.set(token, reference);
          upgradedTokens++;
          layerHasUpgrades = true;
          for (const index of workByToken.get(token) ?? []) layer.push(index);
        }
      }
      for (const [token, cands] of sameWaveCandidates[depth]!) {
        const primary = references.get(token);
        if (primary && formalInputPathHops(primary.path, weth, entrySet) < depth) {
          const waiting = deferredSelfResource.get(token);
          if (waiting && waiting.length > 0) {
            for (const cand of cands) {
              if (waiting.some(idx => !referenceSharesExplicitResource(cand, metaAt(idx).edge))) {
                recordDisjointCandidate(pendingDeferred[depth]!, token, cand);
              }
            }
          }
          continue;
        }
        if (cands.length > 1) {
          const sorted = [...cands].sort((a, b) => (betterReference(a, b) ? -1 : 1));
          const alts = sorted.filter(c => c !== primary);
          if (alts.length > 0) sameWaveFallbacks.set(token, alts);
        }
      }
      for (const [token, crossCands] of pendingDeferred[depth]!) {
        const sortedCross = [...crossCands].sort((a, b) => (betterReference(a, b) ? -1 : 1));
        const mergedCross = deferredFallbacks.get(token) ?? [];
        for (const cand of sortedCross) {
          if (!mergedCross.includes(cand)) mergedCross.push(cand);
        }
        mergedCross.sort((a, b) => (betterReference(a, b) ? -1 : 1));
        deferredFallbacks.set(token, mergedCross);
        const waiting = deferredSelfResource.get(token);
        if (waiting && waiting.length > 0) {
          const stillWaiting: number[] = [];
          for (const idx of waiting) {
            if (mergedCross.some(crossRef => !referenceSharesExplicitResource(crossRef, metaAt(idx).edge))) {
              layer.push(idx);
            } else {
              stillWaiting.push(idx);
            }
          }
          if (stillWaiting.length > 0) deferredSelfResource.set(token, stillWaiting);
          else deferredSelfResource.delete(token);
        }
      }
      if (poolPlan) {
        const depthProposed = depth === 0 && usePrepStep ? deferredProposedWave0! : proposedAt[depth]!;
        layer = [...new Set([...layer, ...depthProposed])].filter(
          i => rowAt(i) === undefined || (exhaustedProposalOnly.has(i) && references.has(metaAt(i).tokenIn)),
        );
      }
    }
    // Preserve graph order within a layer, including preparation/dispatch order.
    if (layerHasUpgrades) layer = [...new Set(layer)];
    layer.sort((a, b) => a - b);
    const activeLayer: number[] = [];
    const fresh: number[] = [];
    for (const index of layer) {
      exhaustedProposalOnly.delete(index);
      const item = metaAt(index);
      const token = item.tokenIn;
      let reference: EffectiveAmountReference | undefined = references.get(token) ?? proposedRefByIndex.get(index);
      if (!reference && poolPlan) {
        ensureTokenProposals(token);
        reference = proposals.get(token);
      }
      if (!reference || referenceSharesExplicitResource(reference, item.edge)) {
        const sameWaveAlt = reference
          ? sameWaveFallbacks.get(token)?.find(cand => !referenceSharesExplicitResource(cand, item.edge))
          : undefined;
        const crossHopAlt = deferredFallbacks.get(token)?.find(
          crossRef =>
            crossRef !== reference &&
            !referenceSharesExplicitResource(crossRef, item.edge),
        );
        if (!sameWaveAlt && !crossHopAlt && poolPlan) ensureTokenProposals(token);
        const validCrossHop = sameWaveAlt ??
          crossHopAlt ??
          (poolPlan
            ? [...(paidChoices.get(token)?.values() ?? [])]
                .filter(r => !referenceSharesExplicitResource(r, item.edge))
                .sort(compareFallbackReference)[0]
            : undefined);
        if (validCrossHop) {
          reference = validCrossHop;
        } else if (poolPlan) {
          const proposedRef = rowAt(index) === undefined ? proposedRefByIndex.get(index) : undefined;
          const diffSelAlt =
            proposedRef && !referenceSharesSameSelectorResource(proposedRef, item.edge)
              ? proposedRef
              : reference && !referenceSharesSameSelectorResource(reference, item.edge)
                ? reference
                : [...(paidChoices.get(token)?.values() ?? [])]
                    .filter(r => !referenceSharesSameSelectorResource(r, item.edge))
                    .sort(compareFallbackReference)[0];
          if (diffSelAlt && (proposedRef !== undefined || !unproposedDirtyTokens.has(token))) {
            reference = diffSelAlt;
          } else {
            if (rowAt(index) !== undefined) continue;
            if (reference || diffSelAlt) {
              const waiting = deferredSelfResource.get(token);
              if (!waiting) deferredSelfResource.set(token, [index]);
              else if (!waiting.includes(index)) waiting.push(index);
            } else {
              frontierDirections++;
              unavailable(index, "missing-valuation");
            }
            continue;
          }
        } else {
          if (rowAt(index) !== undefined) continue;
          if (reference) {
            const waiting = deferredSelfResource.get(token);
            if (!waiting) deferredSelfResource.set(token, [index]);
            else if (!waiting.includes(index)) waiting.push(index);
          } else {
            frontierDirections++;
            unavailable(index, "missing-valuation");
          }
          continue;
        }
      }
      const existingRef = getRef(index);
      if (rowAt(index) !== undefined) {
        if (existingRef && reference.amountIn <= existingRef.amountIn) continue;
        upgradedDirections++;
      } else {
        frontierDirections++;
      }
      activeLayer.push(index);
      const bridge = bridges.has(item.edgeId) ? rankingCandidates.get(index) : undefined;
      if (bridge && !closed()) {
        // Only a market-clean ranking sample reserved for funding can use this.
        // The existing offer()/offerOutput() would discard its paid output,
        // even if settlement succeeded. All references at this depth are final;
        // pending references at the NEXT depth still compete on actual output.
        const out = item.edge.tokenOut.toLowerCase();
        if (references.has(out) || formalInputPathHops(reference.path, weth, entrySet) >= samplingDepthLimit ||
            reference.path.some(step => step.tokenIn === out || step.tokenOut === out)) {
          setRankOnly(item.edgeId, bridge);
          unavailable(index, "missing-valuation");
          continue; // No current amount, lineage or receipt on a ranking-only row.
        }
      }
      setRef(index, reference);
      setAmountIn(index, reference.amountIn);
      const prior = reusable.get(index);
      const priorRef = prior ? rowAmountReferences.get(prior) : undefined;
      const priorResourceCompatible =
        !referenceSharesSameSelectorResource(priorRef, item.edge) &&
        (!referenceSharesExplicitResource(priorRef, item.edge) || referenceSharesExplicitResource(reference, item.edge));
      if (prior && prior.amountIn !== null && priorResourceCompatible &&
          (!input.cascadeAmountChanges || prior.amountIn === reference.amountIn)) storeRow(index, prior, true);
      else if (closed()) unavailable(index, "cancelled");
      else fresh.push(index);
    }
    await runQuoteWave(depth, activeLayer, fresh, planningStartedAt, true);
  }
  if (deferredSelfResource.size > 0 && !closed()) {
    // Terminal fallback wave for directions that found no disjoint-resource
    // producer at any depth: allow same-pool funding exclusively across
    // different selectors (e.g. LP add_liquidity -> remove_liquidity_one_coin,
    // vault deposit -> redeem), ranking candidates with the existing best-output
    // comparator while continuing to block same-pool same-selector swaps.
    const planningStartedAt = diagnostic ? performance.now() : 0;
    const fallbackIndices = [...new Set([...deferredSelfResource.values()].flat())]
      .filter(index => rowAt(index) === undefined)
      .sort((a, b) => a - b);
    const activeLayer: number[] = [];
    const fresh: number[] = [];
    for (const index of fallbackIndices) {
      const item = metaAt(index);
      const token = item.tokenIn;
      const candidates = new Set<EffectiveAmountReference>();
      const primary = references.get(token);
      if (primary) candidates.add(primary);
      for (const cand of sameWaveFallbacks.get(token) ?? []) candidates.add(cand);
      for (const cand of deferredFallbacks.get(token) ?? []) candidates.add(cand);
      for (const cand of diffSelectorFallbacks.get(token) ?? []) candidates.add(cand);
      if (poolPlan) {
        ensureTokenProposals(token);
        for (const cand of paidChoices.get(token)?.values() ?? []) candidates.add(cand);
      }
      const fallbackRef = [...candidates]
        .filter(cand => !referenceSharesSameSelectorResource(cand, item.edge))
        .sort(compareFallbackReference)[0];
      if (!fallbackRef) {
        frontierDirections++;
        unavailable(index, "missing-valuation");
        continue;
      }
      frontierDirections++;
      activeLayer.push(index);
      const bridge = bridges.has(item.edgeId) ? rankingCandidates.get(index) : undefined;
      if (bridge && !closed()) {
        const out = item.edge.tokenOut.toLowerCase();
        if (references.has(out) || formalInputPathHops(fallbackRef.path, weth, entrySet) >= samplingDepthLimit ||
            fallbackRef.path.some(step => step.tokenIn === out || step.tokenOut === out)) {
          setRankOnly(item.edgeId, bridge);
          unavailable(index, "missing-valuation");
          continue;
        }
      }
      setRef(index, fallbackRef);
      setAmountIn(index, fallbackRef.amountIn);
      const prior = reusable.get(index);
      const priorRef = prior ? rowAmountReferences.get(prior) : undefined;
      if (prior && prior.amountIn !== null && !referenceSharesSameSelectorResource(priorRef, item.edge) &&
          (!input.cascadeAmountChanges || prior.amountIn === fallbackRef.amountIn)) {
        storeRow(index, prior, true);
      } else if (closed()) {
        unavailable(index, "cancelled");
      } else {
        fresh.push(index);
      }
    }
    if (activeLayer.length > 0) {
      await runQuoteWave(samplingDepthLimit + 1, activeLayer, fresh, planningStartedAt, false);
    }
  }
  const assemblyStartedAt = diagnostic ? performance.now() : 0;
  if (fastPoolCarryIndices !== undefined) {
    for (const index of fastPoolCarryIndices) {
      if (rowAt(index) === undefined) unavailable(index, closed() ? "cancelled" : "missing-valuation");
    }
  } else {
    for (let index = 0; index < totalDirections; index++) {
      if (rowAt(index) === undefined) unavailable(index, closed() ? "cancelled" : "missing-valuation");
    }
  }
  const previousRows = canReuse ? previous.rows : new Map<string, EffectiveMidRow>();
  let immutableRows = true;
  const updates: (readonly [string, EffectiveMidRow])[] = [];
  if (fastPoolCarryIndices !== undefined) {
    for (const index of fastPoolCarryIndices) {
      const row = rowAt(index)!;
      immutableRows &&= Object.isFrozen(row);
      if (previousRows.get(row.edgeId) !== row) updates.push(Object.freeze([row.edgeId, row] as const));
    }
  } else {
    for (let index = 0; index < totalDirections; index++) {
      const row = rowAt(index)!;
      immutableRows &&= Object.isFrozen(row);
      if (previousRows.get(row.edgeId) !== row) updates.push(Object.freeze([row.edgeId, row] as const));
    }
  }
  const removals = canReuse && oldRanking?.edges === graphEdges && previousRows.size === keys.length
    ? []
    : [...previousRows.keys()].filter(key => !presentKeysSet.has(key));
  const noCancelledRows = fastPoolCarryIndices !== undefined
    ? fastPoolCarryIndices.every(i => rowAt(i)!.status !== "cancelled")
    : fullRows!.every(row => row!.status !== "cancelled");
  const snapshot: EffectiveMidSnapshot = Object.freeze({ source, maxInputPathHops,
    ...(entryList?.length ? { entryTokens: Object.freeze(entryList) } : {}),
    reference: input.fixedWethInput !== undefined ? "fixed" : gasCostWei === null ? "default" : "gas",
    referenceWethInput, rows: ownRows(deltaMap(previousRows, updates, removals),
      updates.length > 0 || removals.length > 0 || !canReuse),
    complete: !closed() && noCancelledRows, wallMs: Date.now() - started });
  const verifiedExecutions = new Set<string>();
  const previousAuthority = previous !== undefined ? amountReferenceState.get(previous) : undefined;
  const verifyRowAtIndex = (index: number) => {
    const row = rowAt(index)!;
    if (row.status !== "quoted") return;
    const reference = rowAmountReferences.get(row), meta = metaAt(index), edge = meta.edge;
    let verified = false;
    if (reusedIndices.has(index) && previous !== undefined && previousAuthority !== undefined &&
        immutableRows && previous.rows.get(row.edgeId) === row &&
        row.executionVerification && previousAuthority.verifiedExecutions.has(row.executionVerification.receiptHash) &&
        reference !== undefined && Object.isFrozen(reference) && Object.isFrozen(reference.path) &&
        row.edgeId === meta.edgeId && row.instanceKey === meta.instanceKey &&
        row.tokenIn === meta.tokenIn && row.tokenOut === meta.tokenOut &&
        referenceCanCarry(reference, true)) {
      verified = true;
    } else {
      verified = effectiveRowExecutionVerified(verifyContext, row, edge, reference) ||
        reusedIndices.has(index) && previous !== undefined && referenceCanCarry(reference, true) &&
          effectiveRowExecutionVerified(previous, row, edge, reference);
    }
    if (verified) {
      const path = reference!.path;
      for (let i = 0; i < path.length; i++) verifiedExecutions.add(path[i]!.executionVerification!.receiptHash);
      verifiedExecutions.add(row.executionVerification!.receiptHash);
    }
  };
  if (fastPoolCarryIndices !== undefined) {
    for (const index of fastPoolCarryIndices) verifyRowAtIndex(index);
  } else {
    for (let index = 0; index < totalDirections; index++) verifyRowAtIndex(index);
  }
  // A same-block rebuild (e.g. Ready reconciliation, targeted refresh, or startup
  // preflight invalidation before the first forward pool-plan block) carries
  // unchanged restored rows without re-simulating them into issuedRankingReceipts.
  // Preserve their verified restoredPoolOrigins so the next forward block keeps
  // them as historical-ranking-only hints instead of dropping them to missing-valuation.
  let carriedRestoredPoolOrigins: ReadonlyMap<string, EffectiveMidRow> | undefined;
  if (
    !poolPlan &&
    canReuse &&
    snapshot.complete &&
    previous !== undefined &&
    previousAuthority !== undefined &&
    graphEdgeIndexes.has(graphEdges) &&
    oldRanking?.edges === graphEdges &&
    oldRanking.restoredPoolOrigins?.size &&
    source.number === previous.source.number &&
    source.hash === previous.source.hash.toLowerCase() &&
    !input.cascadeAmountChanges
  ) {
    const kept = new Map<string, EffectiveMidRow>();
    for (const [edgeId, originRow] of oldRanking.restoredPoolOrigins) {
      const idx = cachedSpec.indexByEdgeId.get(edgeId);
      if (idx === undefined) continue;
      const cur = rowAt(idx);
      const proof = originRow.executionVerification;
      const ref = rowAmountReferences.get(originRow);
      if (!cur || !proof?.variantId || !ref || originRow.status !== "quoted") continue;
      if (
        cur === originRow &&
        cur.status === "quoted" &&
        reusedIndices.has(idx) &&
        verifiedExecutions.has(proof.receiptHash)
      ) {
        kept.set(edgeId, originRow);
      } else if (
        cur.status === "missing-valuation" &&
        previous.rows.get(edgeId)?.status === "missing-valuation" &&
        !input.disabledEdgeIds?.has(edgeId) &&
        !input.requireFreshEdgeIds?.has(edgeId) &&
        previousAuthority.verifiedExecutions.has(proof.receiptHash) &&
        !stateRejectsReceipt(stateKeyFor(edgeId, metaAt(idx).edge), originRow, metaAt(idx).edge) &&
        referenceCanCarry(ref, true)
      ) {
        kept.set(edgeId, originRow);
        for (const step of [...ref.path, originRow]) {
          if (step.executionVerification) verifiedExecutions.add(step.executionVerification.receiptHash);
        }
      }
    }
    if (kept.size > 0) carriedRestoredPoolOrigins = kept;
  }
  amountReferenceState.set(snapshot, { source, weth, ...(entrySet ? { entrySet } : {}), references, verifiedExecutions });
  const dirtyUnfunded = canReuse && immutableRows && poolPlan
    ? [...poolDirty].filter(i => rowAt(i)?.status === "missing-valuation").map(i => metaAt(i).edgeId)
    : [];
  if (dirtyUnfunded.length && baseRequestedOrigins !== undefined) {
    for (const key of dirtyUnfunded) deleteRequestedOrigin(key);
  }
  finalRankOnly = OverlayReadonlyMap.apply(rankBase, rankSets, rankDeletes);
  let publishedOrigins: ReadonlyMap<string, EffectiveMidRow> | undefined;
  if (baseRequestedOrigins !== undefined) {
    if (midOrigins !== undefined && dirtyUnfunded.length === 0) {
      publishedOrigins = midOrigins;
    } else {
      publishedOrigins = OverlayReadonlyMap.apply(baseRequestedOrigins, originSets, originDeletes);
      const baseIdx = originsTokenIndexes.get(baseRequestedOrigins);
      if (baseIdx) {
        originsTokenIndexes.set(
          publishedOrigins,
          baseIdx.applyDelta(originSets, originDeletedRows, publishedOrigins),
        );
      }
    }
  }
  if (snapshot.complete && graphEdgeIndexes.has(graphEdges)) {
    let steadyFields: Partial<RankingState> | undefined;
    if (poolPlan && specCacheable) {
      const active: number[] = [];
      let nextSteady: SteadyRowVector;
      if (fastPoolCarryIndices !== undefined && steadyBase !== undefined) {
        const resolvedSparse = new Map<number, EffectiveMidRow>();
        for (const index of fastPoolCarryIndices) {
          const row = rowAt(index)!;
          resolvedSparse.set(index, row);
          const st = row.status;
          if (st !== "missing-valuation" && st !== "disabled-for-run" && st !== "unsupported") active.push(index);
        }
        nextSteady = steadyBase.withOverrides(resolvedSparse);
      } else {
        const finalized = fullRows as EffectiveMidRow[];
        for (let index = 0; index < totalDirections; index++) {
          const st = finalized[index]!.status;
          if (st !== "missing-valuation" && st !== "disabled-for-run" && st !== "unsupported") active.push(index);
        }
        nextSteady = SteadyRowVector.fromArray(finalized);
      }
      steadyFields = {
        steadyRows: nextSteady,
        steadyByStatus: { ...byStatus },
        steadyFailedWithRevert: failedWithRevertEvidence,
        activeIndices: active,
        prevDisabled: input.disabledEdgeIds,
        indexByEdgeId: cachedSpec.indexByEdgeId,
        ...(poolPlan.planOwner ? { planOwner: poolPlan.planOwner } : {}),
      };
    }
    rankingState.set(snapshot, {
      edges: graphEdges,
      byId: finalRankOnly,
      ...(fastPoolCarryIndices !== undefined && oldRanking !== undefined
        ? {
            previousById: new WeakRef(oldRanking.byId),
            inspectedEdgeIds: Object.freeze(fastPoolCarryIndices.map(i => metaAt(i).edgeId)),
          }
        : {}),
      ...(publishedOrigins ? { requestedOrigins: publishedOrigins } : {}),
      ...(carriedRestoredPoolOrigins ? { restoredPoolOrigins: carriedRestoredPoolOrigins } : {}),
      ...steadyFields,
    });
  }
  if (canReuse && immutableRows) {
    nativeChanges.set(snapshot, Object.freeze({
      previous: new WeakRef(previous), edges: (input.quoteGraph ?? pricing.graph).edges,
      updates: Object.freeze(updates), removals: Object.freeze(removals),
      ...(dirtyUnfunded.length ? { dirtyUnfunded: Object.freeze(dirtyUnfunded) } : {}),
    }));
  }
  phase = snapshot.complete ? "completed" : "interrupted";
  if (diagnostic) diagnostic.assemblyMs = Math.max(0, performance.now() - assemblyStartedAt);
  return snapshot;
  } finally {
    clearInterval(progressTimer);
    if (phase !== "completed") phase = "interrupted";
    report();
    if (diagnostic) {
      try {
        const diagRankOnly = finalRankOnly ?? OverlayReadonlyMap.apply(rankBase, rankSets, rankDeletes);
        const wallMs = Math.max(0, performance.now() - diagnostic.startedAt);
        const measuredMs = diagnostic.setupMs + diagnostic.progressCallbackMs + diagnostic.assemblyMs +
          diagnostic.waves.reduce((sum, wave) => sum + wave.planningMs + wave.sessionPrepareMs +
            wave.quoteWorkMs + wave.propagationMs, 0);
        // Partition previous *quoted* rows, not raw activity addresses, all Graph directions,
        // or this block's successful quotes. Keep diagnostics out of publication/replay and
        // use the actual eligibility/winner decisions without rerunning receipt verification.
        const carry = { priorQuoted: 0, carried: 0, ownStateTouched: 0, prefixOnlyTouched: 0,
          failedVerification: 0, noCompatibleBase: 0, disabled: 0, cancelled: 0, interrupted: 0,
          graphOrIdentityChanged: 0, unsupported: 0, cascadeAmountChanged: 0, eligibleNotUsed: 0 };
        const recordPriorQuoted = (key: string, prior: EffectiveMidRow, i: number | undefined) => {
          carry.priorQuoted++;
          if (i === undefined) { carry.graphOrIdentityChanged++; return; }
          const item = metaAt(i), edge = item.edge;
          const curRow = rowAt(i);
          if (curRow?.status === "disabled-for-run") carry.disabled++;
          else if (curRow?.status === "cancelled") carry.cancelled++;
          else if (!curRow) carry.interrupted++;
          else if (edge.leavesStandingPosition && !pricing.pricingStateKeyByEdgeKey?.has(key)) carry.unsupported++;
          else if (!canReuse) carry.noCompatibleBase++;
          else if (reusedIndices.has(i)) carry.carried++;
          else if (reusable.has(i)) {
            const curAmt = getAmountIn(i);
            if (input.cascadeAmountChanges && curAmt !== null && prior.amountIn !== curAmt) carry.cascadeAmountChanged++;
            else carry.eligibleNotUsed++;
          } else if (prior.edgeId !== key || prior.instanceKey !== edgeInstanceKey(edge) ||
              prior.tokenIn !== edge.tokenIn.toLowerCase() || prior.tokenOut !== edge.tokenOut.toLowerCase()) carry.graphOrIdentityChanged++;
          // The coordinator includes Family each-block keys in the supplied state set.
          // Own takes precedence over prefix when both were touched.
          else if (stateRejectsReceipt(stateKeyFor(key, edge), prior, edge)) carry.ownStateTouched++;
          else if (diagnostic.prefixTouchedRejections.has(i)) carry.prefixOnlyTouched++;
          else carry.failedVerification++;
        };
        if (previous) {
          if (fastPoolCarryIndices !== undefined && oldRanking !== undefined) {
            for (const i of fastPoolCarryIndices) {
              const key = metaAt(i).edgeId;
              const prior = previous.rows.get(key);
              if (prior?.status === "quoted") recordPriorQuoted(key, prior, i);
            }
          } else {
            const positions = cachedSpec.indexByEdgeId;
            for (const [key, prior] of previous.rows) {
              if (prior.status !== "quoted") continue;
              recordPriorQuoted(key, prior, positions.get(key));
            }
          }
        }
        const rankCauses={prefixOnly:0,executionSubscriptionOnly:0,both:0,poolUnchanged:0,retainedHistorical:0};
        if (fastPoolCarryIndices !== undefined && oldRanking !== undefined) {
          rankCauses.retainedHistorical = oldRanking.byId.size - fastDeletedFromRankOnly;
          for (const index of fastPoolCarryIndices) {
            const id = metaAt(index).edgeId;
            const r = diagRankOnly.get(id);
            if (!r) continue;
            if (oldRanking.byId.get(id) === r) rankCauses.retainedHistorical++;
            else rankCauses[r.cause]++;
          }
        } else {
          for(const [id,r] of diagRankOnly){
            if(oldRanking?.byId.get(id)===r)rankCauses.retainedHistorical++;
            else rankCauses[r.cause]++;
          }
        }
        console.log(`[searcher/effective-phase-timing] ${JSON.stringify({
          sourceBlock: source.number, sourceBlockHash: source.hash, generation: source.generation,
          status: phase, timingModel: "nonoverlapping-wall-includes-io-cpu-gc",
          ...(poolPlan?{poolRefresh:{eligible:poolDirty.size,dispatched:poolDispatches,
            unfunded:[...poolDirty].filter(i=>rowAt(i)?.status==="missing-valuation").length}}:{}),
          wallMs, setupMs: diagnostic.setupMs, progressCallbackMs: diagnostic.progressCallbackMs,
          assemblyMs: diagnostic.assemblyMs, unattributedMs: Math.max(0, wallMs - measuredMs),
          referenceUpgrades: { tokens: upgradedTokens, directions: upgradedDirections, pinnedOwn: pinnedOwnReferences },
          waves: diagnostic.waves, carry,
          historicalRanking:{only:diagRankOnly.size,...rankCauses,protectedBridges:fastPoolCarryIndices!==undefined?0:rankingCandidates.size-diagRankOnly.size},
        })}`);
      } catch { /* Diagnostic output must not alter an effective-price result. */ }
    }
  }
}

const cachedStatusCounts = new WeakMap<
  EffectiveMidSnapshot,
  { readonly directions: number; readonly quoted: number; readonly byStatus: Readonly<Record<string, number>> }
>();

/** O(dirty) status count summary for steady-state telemetry without O(N) pair sorting. */
export function effectiveMidStatusCounts(snapshot: EffectiveMidSnapshot): {
  directions: number;
  quoted: number;
  byStatus: Readonly<Record<string, number>>;
} {
  const existing = cachedStatusCounts.get(snapshot);
  if (existing) return existing;
  const changes = nativeChanges.get(snapshot);
  const priorSnapshot = changes?.previous.deref();
  const priorCounts = priorSnapshot ? cachedStatusCounts.get(priorSnapshot) : undefined;
  if (changes && priorSnapshot && priorCounts && ownedRows.has(priorSnapshot.rows) && ownedRows.has(snapshot.rows)) {
    const byStatus: Record<string, number> = { ...priorCounts.byStatus };
    let directions = priorCounts.directions;
    for (let i = 0; i < changes.updates.length; i++) {
      const [id, nextRow] = changes.updates[i]!;
      const prevRow = priorSnapshot.rows.get(id);
      if (prevRow) {
        if (prevRow.status === nextRow.status) continue;
        const nextOldCount = (byStatus[prevRow.status] ?? 1) - 1;
        if (nextOldCount > 0) byStatus[prevRow.status] = nextOldCount;
        else delete byStatus[prevRow.status];
      } else {
        directions++;
      }
      byStatus[nextRow.status] = (byStatus[nextRow.status] ?? 0) + 1;
    }
    for (let i = 0; i < changes.removals.length; i++) {
      const id = changes.removals[i]!;
      const prevRow = priorSnapshot.rows.get(id);
      if (!prevRow) continue;
      directions--;
      const nextOldCount = (byStatus[prevRow.status] ?? 1) - 1;
      if (nextOldCount > 0) byStatus[prevRow.status] = nextOldCount;
      else delete byStatus[prevRow.status];
    }
    const frozenByStatus = Object.freeze(byStatus);
    const computed = Object.freeze({
      directions,
      quoted: frozenByStatus.quoted ?? 0,
      byStatus: frozenByStatus,
    });
    cachedStatusCounts.set(snapshot, computed);
    return computed;
  }
  const byStatus: Record<string, number> = {};
  for (const row of snapshot.rows.values()) {
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
  }
  const frozenByStatus = Object.freeze(byStatus);
  const computed = Object.freeze({
    directions: snapshot.rows.size,
    quoted: frozenByStatus.quoted ?? 0,
    byStatus: frozenByStatus,
  });
  cachedStatusCounts.set(snapshot, computed);
  return computed;
}

/** O(dirty) quoted-status membership delta between two consecutive owned snapshots. */
export function effectiveQuotedMembershipChanges(
  snapshot: EffectiveMidSnapshot,
  previous: EffectiveMidSnapshot,
): { readonly added: readonly string[]; readonly removed: readonly string[] } | undefined {
  const changes = nativeChanges.get(snapshot);
  if (!changes || changes.previous.deref() !== previous || !ownedRows.has(previous.rows) || !ownedRows.has(snapshot.rows)) {
    return undefined;
  }
  const added: string[] = [];
  const removed: string[] = [];
  for (let i = 0; i < changes.updates.length; i++) {
    const [id, nextRow] = changes.updates[i]!;
    const wasQuoted = previous.rows.get(id)?.status === "quoted";
    const isQuoted = nextRow.status === "quoted";
    if (!wasQuoted && isQuoted) added.push(id);
    else if (wasQuoted && !isQuoted) removed.push(id);
  }
  for (let i = 0; i < changes.removals.length; i++) {
    const id = changes.removals[i]!;
    if (previous.rows.get(id)?.status === "quoted") removed.push(id);
  }
  return { added, removed };
}

/** Both ledgers must belong to the same consecutive producer snapshots. In
 * particular a dirty, unfunded hint can disappear with no change to its row. */
export function effectiveSearchPriceDelta(
  snapshot: EffectiveMidSnapshot,
  previous: EffectiveMidSnapshot,
  edges: readonly TokenEdge[],
) {
  const changes = nativeChanges.get(snapshot);
  if (!changes || changes.previous.deref() !== previous || changes.edges !== edges ||
      !snapshot.complete || !previous.complete || !Object.isFrozen(edges) ||
      !graphEdgeIndexes.has(edges) || !ownedRows.has(previous.rows) || !ownedRows.has(snapshot.rows) ||
      effectiveRestoredPoolOrigins(previous, edges)?.size || effectiveRestoredPoolOrigins(snapshot, edges)?.size) {
    return undefined;
  }
  const prior = effectiveHistoricalRankingById(previous, edges);
  const ranked = effectiveHistoricalRankingById(snapshot, edges);
  const inspected = prior && effectiveHistoricalRankingDeltaSince(snapshot, edges, prior);
  if (!prior || !ranked || !inspected) return undefined;
  const ids = new Set(inspected);
  for (const [id] of changes.updates) ids.add(id);
  for (const id of changes.removals) ids.add(id);
  return { ids, prior, ranked };
}

/** Radar follows the complete search table, including ranking-only transitions. */
export function effectiveSearchPriceMembershipChanges(
  snapshot: EffectiveMidSnapshot,
  previous: EffectiveMidSnapshot,
  edges: readonly TokenEdge[],
): { readonly added: readonly string[]; readonly removed: readonly string[] } | undefined {
  const delta = effectiveSearchPriceDelta(snapshot, previous, edges);
  if (!delta) return undefined;
  const added: string[] = [];
  const removed: string[] = [];
  for (const id of delta.ids) {
    const before = previous.rows.get(id);
    const after = snapshot.rows.get(id);
    const wasQuoted = before?.status === "quoted" ? positiveAmounts(before)
      : before?.status === "missing-valuation" && positiveAmounts(delta.prior.get(id)?.hint);
    const isQuoted = after?.status === "quoted" ? positiveAmounts(after)
      : after?.status === "missing-valuation" && positiveAmounts(delta.ranked.get(id)?.hint);
    if (!wasQuoted && isQuoted) added.push(id);
    else if (wasQuoted && !isQuoted) removed.push(id);
  }
  return { added, removed };
}

/** Best two-venue indication at each row's recorded reference amount. Carried
 * rows may use older notionals; this is not a matched-quantity loop or sim/EV. */
export function effectiveMidPairStatistics(snapshot: EffectiveMidSnapshot, thresholdBps = 100): {
  directions: number; quoted: number; byStatus: Record<string, number>;
  comparablePairs: number; pairsAboveThreshold: number; thresholdBps: number;
} {
  if (!Number.isSafeInteger(thresholdBps) || thresholdBps < 0) throw new Error("invalid pair threshold");
  const pairs = new Map<string, [EffectiveMidRow[], EffectiveMidRow[]]>();
  const byStatus: Record<string, number> = {};
  for (const row of snapshot.rows.values()) {
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
    if (row.status !== "quoted" || row.tokenIn === row.tokenOut) continue;
    const forward = row.tokenIn < row.tokenOut;
    const key = forward ? row.tokenIn + "|" + row.tokenOut : row.tokenOut + "|" + row.tokenIn;
    const sides = pairs.get(key) ?? [[], []];
    sides[forward ? 0 : 1].push(row);
    pairs.set(key, sides);
  }
  let comparablePairs = 0, pairsAboveThreshold = 0;
  for (const sides of pairs.values()) {
    const best = sides.map(side => {
      side.sort((a, b) => {
        const d = a.amountOut! * b.amountIn! - b.amountOut! * a.amountIn!;
        return d > 0n ? -1 : d < 0n ? 1 : 0;
      });
      const seen = new Set<string>();
      return side.filter(row => {
        if (seen.has(row.instanceKey)) return false;
        seen.add(row.instanceKey);
        return true;
      }).slice(0, 2);
    });
    let comparable = false, above = false;
    for (const a of best[0]!) for (const b of best[1]!) {
      if (a.instanceKey === b.instanceKey) continue;
      comparable = true;
      if (a.amountOut! * b.amountOut! * 10_000n >
          a.amountIn! * b.amountIn! * BigInt(10_000 + thresholdBps)) above = true;
    }
    if (comparable) comparablePairs++;
    if (above) pairsAboveThreshold++;
  }
  return { directions: snapshot.rows.size, quoted: byStatus.quoted ?? 0, byStatus,
    comparablePairs, pairsAboveThreshold, thresholdBps };
}
