import { createRequire } from "node:module";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  DirectedRateReferenceIndex,
  fastPositiveRatioFloat,
  type RawTokenRate,
} from "../blockscan-amount-reference.js";
import {
  effectiveEnumerationMids,
  type EffectiveMidSnapshot,
  type EffectiveEnumerationPricing,
} from "../blockscan-effective-mid.js";
import { createBlockScanHistoricalScreen, searchPriceChangesSince } from "../detector/blockscan-scanner-production.js";
import { protocolRepeatEligible, type ResolvedBlockScanQuote } from "../detector/blockscan-scanner-core.js";
import {
  RUST_ENUMERATOR_API_VERSION,
  RUST_ENUMERATOR_BINARY,
  verifyRustEnumerationArtifact,
} from "../detector/blockscan-rust-artifact.js";
import { computeLossless2PoolCore, type TwoPoolCoreEdgeLike } from "../detector/lossless-2pool-core.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { isBlockScanConversionEdge } from "../strategy-taxonomy.js";
import { blockScanEdgeKey } from "../venues/blockscan-state-capability.js";
import {
  edgeInstanceKey,
  explicitStateResourceKeys,
  stateResourceSetIdentity,
} from "../venues/route-instance-identity.js";
import type { BackrunOverlayCycleCandidate, BackrunPostVictimEdgeQuote } from "./types.js";

/**
 * Backrun overlay graph.
 *
 * A read-only projection of the BlockScan runtime's published effective pricing:
 * the same screen BlockScan's production scanner enumerates, i.e. current-N
 * quoted rows plus the historical ranking hints of untouched edges
 * (`createBlockScanHistoricalScreen`). It owns
 * only consumer-local search state: the ETH reference marks, per-token offer books
 * and one Rust `JointGraphSession` initialised with the backrun hop policy.
 *
 * Prices are never fetched here. `applyPricing` is driven by each complete
 * BlockScan pricing publication, so the backrun trigger and BlockScan observe the
 * same current-N table, catch-up and reorg handling.
 */

const WETH_LOWER = ADDR.WETH.toLowerCase();
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const SLOT_ORDER_STEP = 268_435_456; // 2^28, matches Rust SLOT_ORDER_STEP
const MAX_DYNAMIC_CLOSURE_HUBS = 96;
const MAX_PRIORITY_CLOSURE_HUBS = MAX_DYNAMIC_CLOSURE_HUBS - 1;
const AUTO_CORE_HUB_LIMIT = 16;

export interface BackrunEdgeRecord {
  readonly edgeId: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  /** Physical pool identity: the same resource identity BlockScan's ETH view uses. */
  readonly instanceKey: string;
  /** Physical state resources used for dirty/related edge expansion. */
  readonly resources: readonly string[];
  /** Cycle-enumeration conflict identity (splits #lp-mint vs #lp-burn on multi-coin LP pools). */
  readonly conflictKey: string;
  /** Cycle-enumeration conflict resources passed to Rust DFS and signal pairing. */
  readonly conflictResources: readonly string[];
  readonly leavesStandingPosition: boolean;
  /** Searchable cash-flow leg under the shared BlockScan taxonomy (credit included). */
  readonly conversion: boolean;
  readonly tokenEdge: TokenEdge;
}

/** Immutable, short-lived public liquidity. Its executable quote is scoped to one
 * overlay evaluation and is never installed in the base price or valuation tables. */
export interface PublicOverlayQuote extends BackrunPostVictimEdgeQuote {
  readonly edge: BackrunEdgeRecord;
  readonly maxInput: bigint;
  readonly program: string;
  readonly executor: string;
  readonly expiresAtMs: number;
}

export interface BackrunEdgeQuote {
  readonly amountIn: bigint;
  readonly amountOut: bigint;
  readonly variantId?: string;
  /** Historical ranking hint (edge untouched since its quote), not a current-N quote. */
  readonly historical?: true;
}

export interface OverlayEnumerateOptions {
  readonly maxHops?: number;
  readonly minSpreadBps?: number;
  readonly maxPrefixDrawdownBps?: number;
  readonly allowRepeatedPools?: boolean;
  readonly allowRepeatedTokens?: boolean;
  /** Allow protocol-edge token re-entry (e.g. ERC-4626 redeem -> underlying), matching BlockScan `allowProtocolRepeats` (default true). */
  readonly allowProtocolRepeats?: boolean;
  readonly prefixPruningEnabled?: boolean;
  readonly fundingTokens?: readonly string[];
  readonly signalPairsPerSide?: number;
  /** Existing current-N spreads whose open ends touch a victim token. 0 disables. */
  readonly endpointSignalsPerToken?: number;
  readonly maxCandidates?: number;
  readonly onlyImprovedSignals?: boolean;
  /** Emit only cycles traversing at least one active victim-updated edge (default true). */
  readonly requireOverlayEdge?: boolean;
  /**
   * Optional passive overlay quotes (e.g. same-block PropAMM stream quotes in Bucket B).
   * Unlike `updates`, passive quotes do NOT generate victim seeds/victimTokens on their own,
   * and if an edgeId is present in both `updates` and `passiveOverlayQuotes`, `updates` wins
   * and counts strictly as an active victim edge.
   */
  readonly passiveOverlayQuotes?: readonly BackrunPostVictimEdgeQuote[];
  /** When true, emitted cycles must ALSO traverse at least one passive overlay edge. */
  readonly requirePassiveEdge?: boolean;
  /**
   * Explicit edge IDs (and automatically their reverse/sibling/shared-resource edges) that must
   * be masked out of BOTH JS offer books and Rust middle-hop adjacency so stale base-graph quotes
   * cannot leak back in after a PropAMM withdrawal, conflict, or failed probe.
   */
  readonly disabledOverlayEdgeIds?: Iterable<string>;
  readonly deadlineAtMs?: number;
  /** When true, never extend Rust budget past `deadlineAtMs` (used by low-priority Bucket B). */
  readonly strictDeadline?: boolean;
  /** Minimum DFS time left after seeding, so a slow seed phase never starves Rust (default 10). */
  readonly minRustBudgetMs?: number;
  /**
   * When true and async `prewarmEndpointSignals` is actively warming the current block in the
   * background, skip cold synchronous endpoint-pair scans on uncached hub tokens so hot real-time
   * frames never stall the event loop waiting for a full-hub scan.
   */
  readonly skipColdEndpointScan?: boolean;
  /**
   * Optional override for the P0-6 Frozen Base-Graph Closure fast path:
   * - `undefined` (default): automatically engages native frozen closure when available,
   *   `requireOverlayEdge` is true, `maxHops <= 6`, `!allowRepeatedTokens`, `!onlyImprovedSignals`,
   *   `endpointSignalsPerToken !== 0`, and all active+passive overlay endpoints belong to the
   *   dynamic closure hub set `H` (registered PropAMM/overlay hubs + funding + Top-16 auto core hubs).
   * - `true`: explicitly build/expand the frozen closure for overlay endpoints and execute it
   *   (falling back gracefully only if the native closure binding is absent or options exceed
   *   the closure envelope).
   * - `false`: force the legacy Joint-DFS `enumerateWithOverlay` path (e.g. A/B parity testing).
   */
  readonly useFrozenClosure?: boolean;
  readonly threads?: number;
  readonly memoryLimitBytes?: number;
}

export interface FrozenClosureBuildStats {
  readonly baseRevision: number;
  readonly hubCount: number;
  readonly bucketCount: number;
  readonly totalPaths: number;
  readonly buildMs: number;
}

export interface RankedBackrunOverlayCycleCandidate extends BackrunOverlayCycleCandidate {
  /** 1-based rank within its hop bucket (`<=2`, `3`, `4`, `>=5`) ordered by spread descending. */
  readonly inBucketRank?: number;
  /** 1-based post-merge rank across all selected candidates ordered by spread descending. */
  readonly mergedRank?: number;
}

export type OverlayEnumTableEdgeStatus =
  | "admitted"
  | "dropped_disabled"
  | "dropped_no_slot"
  | "dropped_unvalued"
  | "dropped_conflict_active"
  | "dropped_zero_quote";

export interface OverlayEnumTableEdgeFact {
  readonly edgeId: string;
  readonly role: "active" | "passive";
  readonly status: OverlayEnumTableEdgeStatus;
  readonly improved?: boolean;
}

export interface OverlayEnumerateResult {
  readonly candidates: readonly RankedBackrunOverlayCycleCandidate[];
  readonly signalPairs: number;
  readonly endpointSignalPairs: number;
  readonly rejectedResourceCollisions: number;
  readonly rejectedWithoutOverlayEdge: number;
  readonly rejectedWithoutPassiveEdge: number;
  readonly rustCapReached: boolean;
  readonly elapsedMs: number;
  readonly seedMs: number;
  readonly seedDetail: {
    readonly localMs: number;
    readonly endpointMs: number;
    readonly endpointTokens: number;
    readonly endpointCacheMisses: number;
    readonly endpointCached: boolean;
  };
  readonly rustMs: number;
  readonly usedFrozenClosure?: boolean;
  /** Time spent waiting on frozen-closure table build (excluded from `rustMs`). */
  readonly closureWaitMs?: number;
  /** True when `strictDeadline` avoided blocking on a cold closure and fell back to non-blocking DFS. */
  readonly closureFallbackNonBlocking?: boolean;
  /** Per-overlay-edge disposition through the enumeration gate (raw facts for offline audit). */
  readonly enumTableFacts?: readonly OverlayEnumTableEdgeFact[];
}

export interface ApplyPricingResult {
  readonly mode: "initial" | "rebuild" | "delta" | "unchanged";
  readonly applied: number;
  readonly removed: number;
  readonly sourceBlock: number;
}

interface Offer {
  readonly edgeId: string;
  readonly slot: number;
  readonly instanceKey: string;
  readonly priceNum: bigint;
  readonly priceDen: bigint;
  readonly priceFloat: number;
}

interface EndpointPair {
  readonly b: Offer;
  readonly s: Offer;
  readonly spread: number;
}

const ENDPOINT_PAIRS_CACHE_LIMIT = 64;
const PREWARM_EDGE_CHUNK = 1_500;

/** The default funding set always contains WETH, so compare ignoring a missing WETH. */
function sameFundingSetModuloWeth(tokens: readonly string[], defaults: ReadonlySet<string>): boolean {
  const given = new Set(tokens.map((t) => t.toLowerCase()));
  given.add(WETH_LOWER);
  if (given.size !== defaults.size) return false;
  for (const t of given) if (!defaults.has(t)) return false;
  return true;
}

export interface NativeAsyncOverlayCycle {
  readonly indices: readonly number[];
  readonly num: bigint;
  readonly den: bigint;
}

export interface NativeAsyncOverlayResult {
  readonly stats: unknown;
  readonly cycles: readonly NativeAsyncOverlayCycle[];
}

export interface NativePrewarmEndpointTokenPairs {
  readonly tokenId: number;
  readonly buySlots: Uint32Array | readonly number[];
  readonly sellSlots: Uint32Array | readonly number[];
  readonly spreads?: Float64Array | readonly number[];
}

export interface NativePrewarmEndpointSignalsResult {
  readonly tokens?: readonly NativePrewarmEndpointTokenPairs[];
  readonly tokenIds?: Uint32Array | readonly number[];
  readonly pairOffsets?: Uint32Array | readonly number[];
  readonly buySlots?: Uint32Array | readonly number[];
  readonly sellSlots?: Uint32Array | readonly number[];
  readonly spreads?: Float64Array | readonly number[];
  readonly warmedTokens?: number;
}

export interface NativeEndpointPrewarmRequest {
  readonly session: NativeJointGraphSession;
  readonly hubTokenIds: Uint32Array;
  readonly hubTokens: readonly string[];
  readonly fundingTokenIds: Uint32Array;
  readonly maxPairsPerToken: number;
  readonly generation: number;
  readonly sourceBlock: number;
}

export type NativeEndpointPrewarmDelegate = (
  request: NativeEndpointPrewarmRequest,
) =>
  | NativePrewarmEndpointSignalsResult
  | number
  | null
  | undefined
  | Promise<NativePrewarmEndpointSignalsResult | number | null | undefined>;

export interface NativeJointGraphSession {
  resetSlots?(input: Record<string, unknown>): void;
  updateSlots?(input: Record<string, unknown>): boolean | void;
  resetAndEnumerate(input: Record<string, unknown>, onCycle: (indices: number[], num: bigint, den: bigint) => void): unknown;
  updateAndEnumerate(input: Record<string, unknown>, onCycle: (indices: number[], num: bigint, den: bigint) => void): unknown;
  enumerateWithOverlay(input: Record<string, unknown>, onCycle: (indices: number[], num: bigint, den: bigint) => void): unknown;
  enumerateWithOverlayAsync?(input: Record<string, unknown>): Promise<NativeAsyncOverlayResult>;
  buildFrozenClosure?(hubTokens: Uint32Array, allowProtocolRepeats?: boolean, maxBaseHops?: number): FrozenClosureBuildStats;
  buildFrozenClosureAsync?(hubTokens: Uint32Array, allowProtocolRepeats?: boolean, maxBaseHops?: number): Promise<FrozenClosureBuildStats>;
  getClosureCorePools?(maxPools?: number): Uint32Array | readonly number[];
  enumerateWithFrozenClosure?(input: Record<string, unknown>, onCycle: (indices: number[], num: bigint, den: bigint) => void): unknown;
  enumerateWithFrozenClosureAsync?(input: Record<string, unknown>): Promise<NativeAsyncOverlayResult>;
  prewarmEndpointSignals?(
    input: Record<string, unknown>,
  ): NativePrewarmEndpointSignalsResult | number | null | undefined;
  prewarmEndpointSignalsAsync?(
    input: Record<string, unknown>,
  ): Promise<NativePrewarmEndpointSignalsResult | number | null | undefined>;
}

interface NativeAddon {
  apiVersion(): number;
  JointGraphSession: new () => NativeJointGraphSession;
}

let cachedNativeAddon: NativeAddon | undefined;
const require = createRequire(import.meta.url);

function loadNativeAddon(): NativeAddon {
  if (cachedNativeAddon) return cachedNativeAddon;
  verifyRustEnumerationArtifact();
  const loaded = require(RUST_ENUMERATOR_BINARY) as NativeAddon;
  if (loaded.apiVersion() !== RUST_ENUMERATOR_API_VERSION || typeof loaded.JointGraphSession !== "function") {
    throw new Error("incompatible Rust enumerator native addon");
  }
  const probe = new loaded.JointGraphSession();
  if (typeof probe.enumerateWithOverlay !== "function") {
    throw new Error("Rust JointGraphSession missing enumerateWithOverlay; run npm run build:enumerator");
  }
  cachedNativeAddon = loaded;
  return loaded;
}

const IS_LITTLE_ENDIAN = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;
const BIGINT_SCRATCH_U64 = new BigUint64Array(1);
const BIGINT_SCRATCH_U32 = new Uint32Array(BIGINT_SCRATCH_U64.buffer);

function pushBigUintWords(out: number[], value: bigint): void {
  let v = value;
  if (IS_LITTLE_ENDIAN) {
    while (v > 0xffffffffn) {
      BIGINT_SCRATCH_U64[0] = v;
      out.push(BIGINT_SCRATCH_U32[0]!);
      out.push(BIGINT_SCRATCH_U32[1]!);
      v >>= 64n;
    }
  } else {
    while (v > 0xffffffffn) {
      const low64 = v & 0xffffffffffffffffn;
      out.push(Number(low64 & 0xffffffffn));
      out.push(Number(low64 >> 32n));
      v >>= 64n;
    }
  }
  if (v > 0n) out.push(Number(v));
}

/** Flat typed writer for N-API bigint word buffers (avoids intermediate boxed JS number[] + Uint32Array.from). */
class BigUintWordWriter {
  private buf: Uint32Array;
  private count = 0;
  constructor(initialWords: number) {
    this.buf = new Uint32Array(Math.max(32, initialWords));
  }
  get length(): number {
    return this.count;
  }
  push(value: bigint): void {
    let v = value;
    if (IS_LITTLE_ENDIAN) {
      while (v > 0xffffffffn) {
        if (this.count + 2 > this.buf.length) this.grow(this.count + 2);
        BIGINT_SCRATCH_U64[0] = v;
        this.buf[this.count++] = BIGINT_SCRATCH_U32[0]!;
        this.buf[this.count++] = BIGINT_SCRATCH_U32[1]!;
        v >>= 64n;
      }
    } else {
      while (v > 0xffffffffn) {
        if (this.count + 2 > this.buf.length) this.grow(this.count + 2);
        const low64 = v & 0xffffffffffffffffn;
        this.buf[this.count++] = Number(low64 & 0xffffffffn);
        this.buf[this.count++] = Number(low64 >> 32n);
        v >>= 64n;
      }
    }
    if (v > 0n) {
      if (this.count + 1 > this.buf.length) this.grow(this.count + 1);
      this.buf[this.count++] = Number(v);
    }
  }
  private grow(needed: number): void {
    let nextCap = this.buf.length * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint32Array(nextCap);
    next.set(this.buf.subarray(0, this.count));
    this.buf = next;
  }
  finish(): Uint32Array {
    return this.buf.subarray(0, this.count);
  }
}

function compareOfferPrice(a: Offer, b: Offer): number {
  const fa = a.priceFloat;
  const fb = b.priceFloat;
  if (fa > 0 && fb > 0 && Number.isFinite(fa) && Number.isFinite(fb)) {
    const diff = fa - fb;
    const tol = (fa + fb) * 1e-11;
    if (diff > tol) return 1;
    if (diff < -tol) return -1;
  }
  const delta = a.priceNum * b.priceDen - b.priceNum * a.priceDen;
  return delta < 0n ? -1 : delta > 0n ? 1 : 0;
}

function resourceKeysOf(edge: TokenEdge): readonly string[] {
  const explicit = explicitStateResourceKeys(edge);
  return explicit === undefined ? [edgeInstanceKey(edge)] : explicit;
}

function resourceIdentityOf(edge: TokenEdge): string {
  const explicit = explicitStateResourceKeys(edge);
  return explicit === undefined ? edgeInstanceKey(edge) : stateResourceSetIdentity(explicit);
}

export function backrunEdgeRecord(edge: TokenEdge): BackrunEdgeRecord {
  const instanceKey = resourceIdentityOf(edge);
  const resources = Object.freeze([...resourceKeysOf(edge)]);
  return Object.freeze({
    edgeId: blockScanEdgeKey(edge),
    tokenIn: edge.tokenIn.toLowerCase(),
    tokenOut: edge.tokenOut.toLowerCase(),
    instanceKey,
    resources,
    conflictKey: instanceKey,
    conflictResources: resources,
    leavesStandingPosition: edge.leavesStandingPosition,
    conversion: isBlockScanConversionEdge(edge),
    tokenEdge: edge,
  });
}

/**
 * Refines cycle-conflict resource keys on multi-coin LP pools (e.g. Curve pools where
 * distinct `add_liquidity` and `remove_liquidity_one_coin` adapters mint and burn an LP token
 * across >= 2 distinct underlying coins). Splitting `P` into `P#lp-mint` (for mint edges),
 * `P#lp-burn` (for burn edges), and `[P#lp-mint, P#lp-burn]` (for direct swap edges on `P`)
 * unlocks `coin_i -> LP -> coin_j` fee-bypass hops under `allowRepeatedPools = false` while
 * still blocking `swap <-> swap`, `swap <-> mint/burn`, `mint <-> mint`, `burn <-> burn`,
 * and single-asset ERC4626/PSM round-trips.
 */
function refineMultiCoinLpConflictRecords(records: readonly BackrunEdgeRecord[]): readonly BackrunEdgeRecord[] {
  const primaryPoolKeyOf = (r: BackrunEdgeRecord): string =>
    r.tokenEdge.stateResourceKey ?? r.resources[0] ?? r.instanceKey;
  const byPool = new Map<string, BackrunEdgeRecord[]>();
  for (const r of records) {
    if (!r.conversion || r.leavesStandingPosition) continue;
    const poolKey = primaryPoolKeyOf(r);
    let list = byPool.get(poolKey);
    if (!list) byPool.set(poolKey, (list = []));
    list.push(r);
  }
  const overrides = new Map<string, { readonly conflictKey: string; readonly conflictResources: readonly string[] }>();
  for (const [poolKey, poolEdges] of byPool) {
    if (poolEdges.length < 2) continue;
    const byAdapter = new Map<string, BackrunEdgeRecord[]>();
    for (const e of poolEdges) {
      const aid = e.tokenEdge.adapterId;
      let list = byAdapter.get(aid);
      if (!list) byAdapter.set(aid, (list = []));
      list.push(e);
    }
    if (byAdapter.size < 2) continue;
    const pureMintAdaptersByLp = new Map<string, Set<string>>();
    const pureBurnAdaptersByLp = new Map<string, Set<string>>();
    for (const [aid, aEdges] of byAdapter) {
      const firstOut = aEdges[0]!.tokenOut;
      if (aEdges.every((e) => e.tokenOut === firstOut && e.tokenIn !== firstOut)) {
        let s = pureMintAdaptersByLp.get(firstOut);
        if (!s) pureMintAdaptersByLp.set(firstOut, (s = new Set()));
        s.add(aid);
      }
      const firstIn = aEdges[0]!.tokenIn;
      if (aEdges.every((e) => e.tokenIn === firstIn && e.tokenOut !== firstIn)) {
        let s = pureBurnAdaptersByLp.get(firstIn);
        if (!s) pureBurnAdaptersByLp.set(firstIn, (s = new Set()));
        s.add(aid);
      }
    }
    let chosenLp: string | undefined;
    let mintAdapters: Set<string> | undefined;
    let burnAdapters: Set<string> | undefined;
    for (const [lp, mSet] of pureMintAdaptersByLp) {
      const bSet = pureBurnAdaptersByLp.get(lp);
      if (!bSet) continue;
      const disjointMint = new Set([...mSet].filter((a) => !bSet.has(a)));
      const disjointBurn = new Set([...bSet].filter((a) => !mSet.has(a)));
      if (disjointMint.size === 0 || disjointBurn.size === 0) continue;
      const underlying = new Set<string>();
      for (const e of poolEdges) {
        if (disjointMint.has(e.tokenEdge.adapterId)) underlying.add(e.tokenIn);
        if (disjointBurn.has(e.tokenEdge.adapterId)) underlying.add(e.tokenOut);
      }
      underlying.delete(lp);
      if (underlying.size >= 2) {
        chosenLp = lp;
        mintAdapters = disjointMint;
        burnAdapters = disjointBurn;
        break;
      }
    }
    if (!chosenLp || !mintAdapters || !burnAdapters) continue;
    const mintPoolKey = `${poolKey}#lp-mint`;
    const burnPoolKey = `${poolKey}#lp-burn`;
    for (const e of poolEdges) {
      const aid = e.tokenEdge.adapterId;
      const hasPrimary = e.resources.includes(poolKey);
      if (mintAdapters.has(aid)) {
        const conflictResources = Object.freeze(
          hasPrimary
            ? e.resources.map((rk) => (rk === poolKey ? mintPoolKey : rk))
            : e.resources.map((rk) => `${rk}#lp-mint`),
        );
        overrides.set(e.edgeId, {
          conflictKey: conflictResources.length === 1 ? conflictResources[0]! : `${e.instanceKey}#lp-mint`,
          conflictResources,
        });
      } else if (burnAdapters.has(aid)) {
        const conflictResources = Object.freeze(
          hasPrimary
            ? e.resources.map((rk) => (rk === poolKey ? burnPoolKey : rk))
            : e.resources.map((rk) => `${rk}#lp-burn`),
        );
        overrides.set(e.edgeId, {
          conflictKey: conflictResources.length === 1 ? conflictResources[0]! : `${e.instanceKey}#lp-burn`,
          conflictResources,
        });
      } else {
        const conflictResources = Object.freeze(
          hasPrimary
            ? e.resources.flatMap((rk) => (rk === poolKey ? [mintPoolKey, burnPoolKey] : [rk]))
            : e.resources.flatMap((rk) => [`${rk}#lp-mint`, `${rk}#lp-burn`]),
        );
        overrides.set(e.edgeId, {
          conflictKey: e.instanceKey,
          conflictResources,
        });
      }
    }
  }
  if (overrides.size === 0) return records;
  return records.map((r) => {
    const ov = overrides.get(r.edgeId);
    return ov ? Object.freeze({ ...r, conflictKey: ov.conflictKey, conflictResources: ov.conflictResources }) : r;
  });
}

export class BackrunOverlayGraph {
  readonly hopTokensPerStep: number;
  private readonly sessionFactory?: () => NativeJointGraphSession;
  private nativeEndpointPrewarmDelegate?: NativeEndpointPrewarmDelegate;

  private session: NativeJointGraphSession | undefined;
  private stagingSession: NativeJointGraphSession | undefined;
  private readonly pendingStagingOps: Array<(session: NativeJointGraphSession) => void> = [];
  private stagingFlushScheduled = false;
  private stagingEpoch = 0;
  private slotRecycleRevision = 0;
  private graphEdges: readonly TokenEdge[] | undefined;
  private readonly edgesById = new Map<string, BackrunEdgeRecord>();
  private readonly edgesByResource = new Map<string, string[]>();
  private readonly quotesById = new Map<string, BackrunEdgeQuote>();
  private readonly quoteFloatById = new Map<string, number>();
  private readonly outgoingEdgesByToken = new Map<string, string[]>();
  private readonly incomingEdgesByToken = new Map<string, string[]>();
  private readonly valuationPathCache = new Map<string, readonly { readonly amountIn: bigint; readonly amountOut: bigint }[] | null>();
  private refIndex: DirectedRateReferenceIndex | undefined;

  private readonly tokenIdByAddr = new Map<string, number>();
  private readonly tokenNames: string[] = [];
  private readonly poolIdByInstance = new Map<string, number>();
  private readonly poolAddressByPoolId = new Map<number, string>();
  private readonly slotByEdgeId = new Map<string, number>();
  private readonly edgeIdBySlot: Array<string | undefined> = [];
  private readonly slotOrder: number[] = [];
  private readonly freeSlots: number[] = [];
  private readonly standbyEdgeIds = new Set<string>();
  private readonly requestedStandbyEdgeIds = new Set<string>();
  private readonly coreRoutableEdgeIds = new Set<string>();
  private readonly publicPromotedEdgeIds = new Set<string>();
  private readonly coreKeptTokens = new Set<string>();
  private baseCoreInput: readonly TwoPoolCoreEdgeLike[] = [];
  private autoCoreHubTokens: readonly string[] = [];
  // High-priority live overlay / State-Stream hub tokens (never evicted by zero-log call-target seeds).
  private readonly priorityClosureHubTokens = new Set<string>();
  // Dynamic PropAMM / overlay hub tokens registered on the current block (never hardcoded).
  private readonly registeredClosureHubTokens = new Set<string>();
  // Standby edge IDs explicitly excluded from auto-registering into `registeredClosureHubTokens`.
  private readonly closureHubExcludedStandbyEdgeIds = new Set<string>();
  private closureHubRegistryRevision = 0;
  private closureBaseRevision = 0;
  private closureBuiltSession: NativeJointGraphSession | undefined;
  private closureBuiltRevision = -1;
  private closureBuiltAllowProtocolRepeats = true;
  private closureBuiltMaxBaseHops = 0;
  private readonly closureBuiltHubTokenIds = new Set<number>();
  private closureBuildInFlight: Promise<FrozenClosureBuildStats | undefined> | undefined;
  private closureBuildInFlightMeta:
    | {
        readonly session: NativeJointGraphSession;
        readonly rev: number;
        readonly hubKey: string;
        readonly allowProtocolRepeats: boolean;
        readonly maxBaseHops: number;
        readonly hubIds: ReadonlySet<number>;
        readonly promise: Promise<FrozenClosureBuildStats | undefined>;
      }
    | undefined;
  private lastClosureCorePoolAddresses: readonly string[] = [];
  private sortedTokensByDegree: readonly string[] = [];
  private cachedFallbackCorePools?: {
    readonly rev: number;
    readonly regRev: number;
    readonly cap: number;
    readonly addrs: readonly string[];
  };
  private lastApplyPricingElapsedMs = 0;
  private readonly enumerateObservers = new Set<(res: OverlayEnumerateResult) => void>();

  private readonly buyOffersByToken = new Map<string, Map<string, Offer>>();
  private readonly sellOffersByToken = new Map<string, Map<string, Offer>>();
  private readonly topBuyOffersCache = new Map<string, { readonly direct: readonly Offer[]; readonly general: readonly Offer[] }>();
  private readonly topSellOffersCache = new Map<string, { readonly direct: readonly Offer[]; readonly general: readonly Offer[] }>();
  // Extreme offer price per token (lowest buy / highest sell), used as an O(1)
  // prefilter so endpoint seeding does not build a sorted book for every
  // neighbor of a hub token. Non-finite floats map to the permissive bound.
  private readonly bestBuyFloatCache = new Map<string, number>();
  private readonly bestSellFloatCache = new Map<string, number>();
  // Existing current-N endpoint spreads per token (base book, default funding,
  // strict resource compatibility), cleared on every pricing change.
  private readonly endpointPairsCache = new Map<string, readonly EndpointPair[]>();
  private prewarmInProgress = false;
  private defaultFundingSet: ReadonlySet<string> = new Set([WETH_LOWER]);
  private defaultFundingTokens: readonly string[] = [WETH_LOWER];
  private cachedMappedClosureHubs?: {
    readonly rev: number;
    readonly regRev: number;
    readonly fundingRef: readonly string[];
    readonly hubsRef: readonly string[];
    readonly addrs: ReadonlySet<string>;
  };
  private cachedSlotSnapshot?: readonly (string | undefined)[];

  private historicalQuoteCount = 0;
  private appliedPricing?: EffectiveMidSnapshot;
  private sourceBlock = 0;
  private sourceBlockHash = "";
  private sourceGeneration = 0;

  constructor(
    input: {
      readonly hopTokensPerStep?: number;
      readonly sessionFactory?: () => NativeJointGraphSession;
      readonly nativeEndpointPrewarmDelegate?: NativeEndpointPrewarmDelegate;
    } = {},
  ) {
    // Backrun seeds only a handful of victim-local signals, so it keeps every
    // neighbor (0 = no top-K eviction) for full recall. This is the backrun
    // enumeration policy, not a property of the shared pricing table.
    this.hopTokensPerStep = input.hopTokensPerStep ?? 0;
    this.sessionFactory = input.sessionFactory;
    this.nativeEndpointPrewarmDelegate = input.nativeEndpointPrewarmDelegate;
  }

  /** Optional hook to delegate `prewarmEndpointSignals` to Rust `JointGraphSession`. */
  setNativeEndpointPrewarmDelegate(delegate: NativeEndpointPrewarmDelegate | undefined): void {
    this.nativeEndpointPrewarmDelegate = delegate;
  }

  /** Whether a Rust `prewarmEndpointSignals` method or explicit native delegate is wired. */
  get supportsNativeEndpointPrewarm(): boolean {
    return (
      this.nativeEndpointPrewarmDelegate !== undefined ||
      (this.session !== undefined &&
        (typeof this.session.prewarmEndpointSignalsAsync === "function" ||
          typeof this.session.prewarmEndpointSignals === "function"))
    );
  }

  /** Last `applyPricing` wall duration in milliseconds. */
  get lastApplyPricingMs(): number {
    return this.lastApplyPricingElapsedMs;
  }

  get edgeCount(): number {
    return this.edgesById.size;
  }

  get quotedEdgeCount(): number {
    return this.quotesById.size;
  }

  /** Number of conversion edges pinned with dormant/active standby slots for state-stream overlay wakeup. */
  get standbyEdgeCount(): number {
    return this.standbyEdgeIds.size;
  }

  /** Of `quotedEdgeCount`, edges carried as historical ranking hints. */
  get historicalEdgeCount(): number {
    return this.historicalQuoteCount;
  }

  get currentSourceBlock(): number {
    return this.sourceBlock;
  }

  get currentSourceBlockHash(): string {
    return this.sourceBlockHash;
  }

  get currentSourceGeneration(): number {
    return this.sourceGeneration;
  }

  get ready(): boolean {
    return this.session !== undefined;
  }

  /** Whether the loaded native addon exposes the P0-6 Frozen Base-Graph Closure engine. */
  get supportsNativeFrozenClosure(): boolean {
    return (
      this.session !== undefined &&
      typeof this.session.buildFrozenClosure === "function" &&
      (typeof this.session.enumerateWithFrozenClosure === "function" ||
        typeof this.session.enumerateWithFrozenClosureAsync === "function")
    );
  }

  /** Subscribe to completed overlay enumeration results (used for concurrency-safe telemetry capture). */
  onEnumerateComplete(listener: (res: OverlayEnumerateResult) => void): () => void {
    this.enumerateObservers.add(listener);
    return () => {
      this.enumerateObservers.delete(listener);
    };
  }

  private emitEnumerateResult(res: OverlayEnumerateResult): OverlayEnumerateResult {
    if (this.enumerateObservers.size > 0) {
      for (const listener of this.enumerateObservers) {
        try {
          listener(res);
        } catch {
          // Isolate observer exceptions from the enumeration path.
        }
      }
    }
    return res;
  }

  private invalidateClosureCache(): void {
    this.closureBaseRevision++;
    this.closureBuiltSession = undefined;
    this.closureBuiltRevision = -1;
    this.closureBuiltMaxBaseHops = 0;
    this.closureBuiltHubTokenIds.clear();
    this.closureBuildInFlight = undefined;
    this.closureBuildInFlightMeta = undefined;
  }

  private runResetSlots(session: NativeJointGraphSession, payload: Record<string, unknown>): void {
    if (typeof session.resetSlots === "function") {
      session.resetSlots(payload);
    } else {
      session.resetAndEnumerate(payload, () => {});
    }
  }

  private runUpdateSlots(session: NativeJointGraphSession, payload: Record<string, unknown>): boolean {
    if (typeof session.updateSlots === "function") {
      const mutated = session.updateSlots(payload);
      return mutated !== false;
    }
    session.updateAndEnumerate(payload, () => {});
    return true;
  }

  private flushPendingStagingOps(): void {
    this.stagingFlushScheduled = false;
    if (!this.stagingSession || this.pendingStagingOps.length === 0) {
      this.pendingStagingOps.length = 0;
      return;
    }
    const ops = this.pendingStagingOps.splice(0, this.pendingStagingOps.length);
    for (const op of ops) {
      op(this.stagingSession);
    }
  }

  private queueStagingOp(op: (session: NativeJointGraphSession) => void): void {
    if (!this.stagingSession) return;
    this.pendingStagingOps.push(op);
    if (!this.stagingFlushScheduled) {
      this.stagingFlushScheduled = true;
      const epoch = this.stagingEpoch;
      setImmediate(() => {
        if (this.stagingEpoch !== epoch) return;
        this.flushPendingStagingOps();
      });
    }
  }

  /**
   * Apply a valued base-graph delta (`applyChanges` / `activatePromotedQuotedEdges`) lock-free
   * across block transitions: when double-buffered (`stagingSession !== undefined`), mutate the
   * idle staging session first (0 active worker readers -> 0ms `RwLock::write()` wait), atomically
   * swap `this.session`, and mirror the delta onto the retired session off the critical path.
   */
  private applyBaseDeltaSlots(payload: Record<string, unknown>): void {
    if (this.stagingSession) {
      this.flushPendingStagingOps();
      this.runUpdateSlots(this.stagingSession, payload);
      const prevActive = this.session;
      this.session = this.stagingSession;
      this.stagingSession = prevActive;
      this.queueStagingOp((s) => {
        this.runUpdateSlots(s, payload);
      });
    } else if (this.session) {
      this.runUpdateSlots(this.session, payload);
    }
  }

  private touchPriorityClosureHubToken(rawAddr: string): boolean {
    const addr = rawAddr.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(addr) || addr === WETH_LOWER) return false;
    if (this.priorityClosureHubTokens.has(addr)) {
      if (this.priorityClosureHubTokens.size >= MAX_PRIORITY_CLOSURE_HUBS) {
        this.priorityClosureHubTokens.delete(addr);
        this.priorityClosureHubTokens.add(addr);
      }
      return false;
    }
    while (this.priorityClosureHubTokens.size >= MAX_PRIORITY_CLOSURE_HUBS) {
      const oldest = this.priorityClosureHubTokens.values().next();
      if (oldest.done) break;
      this.priorityClosureHubTokens.delete(oldest.value);
    }
    this.priorityClosureHubTokens.add(addr);
    return true;
  }

  /**
   * Dynamically register high-priority live overlay hub token addresses (e.g. active State-Stream
   * PropAMM endpoints) so static zero-log call-target seeds can never evict live stream tokens.
   */
  registerPriorityClosureHubTokens(tokens: Iterable<string>): number {
    let added = 0;
    for (const raw of tokens) {
      if (typeof raw !== "string") continue;
      if (this.touchPriorityClosureHubToken(raw)) {
        added++;
      }
    }
    if (added > 0) this.closureHubRegistryRevision++;
    return added;
  }

  /**
   * Dynamically register `tokenIn` / `tokenOut` endpoints of active live overlay conversion edges
   * into the high-priority closure hub set ahead of background prewarm seeds.
   */
  registerPriorityClosureHubEdges(edgeIds: Iterable<string>): number {
    let added = 0;
    for (const eid of edgeIds) {
      const edge = this.edgesById.get(eid);
      if (!edge || !edge.conversion) continue;
      if (this.touchPriorityClosureHubToken(edge.tokenIn)) added++;
      if (this.touchPriorityClosureHubToken(edge.tokenOut)) added++;
    }
    if (added > 0) this.closureHubRegistryRevision++;
    return added;
  }

  /**
   * Dynamically register hub token addresses (e.g. PropAMM / overlay endpoints) into the
   * frozen base-graph closure hub set `H` for the current block.
   */
  registerClosureHubTokens(tokens: Iterable<string>): number {
    let added = 0;
    for (const raw of tokens) {
      if (typeof raw !== "string") continue;
      const addr = raw.toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(addr)) continue;
      if (!this.registeredClosureHubTokens.has(addr)) {
        this.registeredClosureHubTokens.add(addr);
        added++;
      }
    }
    if (added > 0) this.closureHubRegistryRevision++;
    return added;
  }

  /**
   * Dynamically register all `tokenIn` / `tokenOut` endpoints of the given conversion edge IDs
   * into the frozen base-graph closure hub set `H`.
   */
  registerClosureHubEdges(edgeIds: Iterable<string>): number {
    let added = 0;
    for (const eid of edgeIds) {
      const edge = this.edgesById.get(eid);
      if (!edge || !edge.conversion) continue;
      if (!this.registeredClosureHubTokens.has(edge.tokenIn)) {
        this.registeredClosureHubTokens.add(edge.tokenIn);
        added++;
      }
      if (!this.registeredClosureHubTokens.has(edge.tokenOut)) {
        this.registeredClosureHubTokens.add(edge.tokenOut);
        added++;
      }
    }
    if (added > 0) this.closureHubRegistryRevision++;
    return added;
  }

  /** Current dynamic closure hub token set `H` (priority live overlay endpoints + Top-16 auto core hubs + registered PropAMM endpoints + core funding, capped at 96). */
  getClosureHubTokens(): readonly string[] {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const add = (raw: string): void => {
      const addr = raw.toLowerCase();
      if (seen.has(addr) || ordered.length >= MAX_DYNAMIC_CLOSURE_HUBS) return;
      seen.add(addr);
      ordered.push(addr);
    };
    if (this.defaultFundingSet.has(WETH_LOWER)) add(WETH_LOWER);
    // Prioritize active live State-Stream overlay endpoints FIRST, then Top-16 2-Pool-Core hubs & bounded PropAMM seeds
    // so neither 400+ static zero-log call-targets nor long-tail mempool victims can starve active overlay or core hubs.
    for (const t of this.priorityClosureHubTokens) add(t);
    for (const t of this.autoCoreHubTokens) add(t);
    for (const t of this.registeredClosureHubTokens) add(t);
    for (const t of this.liquidityHubs) {
      if (this.coreKeptTokens.has(t)) add(t);
    }
    const coreFunding = this.defaultFundingTokens
      .filter((t) => this.coreKeptTokens.has(t.toLowerCase()))
      .sort((a, b) => this.tokenDegree(b.toLowerCase()) - this.tokenDegree(a.toLowerCase()));
    for (const t of coreFunding) add(t);
    for (const t of this.defaultFundingTokens) {
      if (ordered.length >= 2 && this.coreKeptTokens.size > 0 && !this.coreKeptTokens.has(t.toLowerCase())) {
        continue;
      }
      add(t);
    }
    return Object.freeze(ordered.sort());
  }

  private tokenDegree(addrLower: string): number {
    return (
      (this.outgoingEdgesByToken.get(addrLower)?.length ?? 0) +
      (this.incomingEdgesByToken.get(addrLower)?.length ?? 0)
    );
  }

  private collectClosureHubTokenIds(extraTokens?: Iterable<string>): number[] {
    const ids = new Set<number>();
    const addAddr = (addr: string): void => {
      const tid = this.tokenIdByAddr.get(addr.toLowerCase());
      if (tid === undefined) return;
      if (!ids.has(tid) && ids.size >= MAX_DYNAMIC_CLOSURE_HUBS) return;
      ids.add(tid);
    };
    if (this.defaultFundingSet.has(WETH_LOWER)) addAddr(WETH_LOWER);
    if (extraTokens) {
      for (const t of extraTokens) addAddr(t);
    }
    for (const t of this.priorityClosureHubTokens) addAddr(t);
    for (const t of this.autoCoreHubTokens) addAddr(t);
    for (const t of this.registeredClosureHubTokens) addAddr(t);
    for (const t of this.liquidityHubs) {
      if (this.coreKeptTokens.has(t)) addAddr(t);
    }
    const coreFunding = this.defaultFundingTokens
      .filter((t) => this.coreKeptTokens.has(t.toLowerCase()))
      .sort((a, b) => this.tokenDegree(b.toLowerCase()) - this.tokenDegree(a.toLowerCase()));
    for (const t of coreFunding) addAddr(t);
    for (const t of this.defaultFundingTokens) {
      if (ids.size >= 2 && this.coreKeptTokens.size > 0 && !this.coreKeptTokens.has(t.toLowerCase())) {
        continue;
      }
      addAddr(t);
    }
    return [...ids].sort((a, b) => a - b);
  }

  private getMappedClosureHubAddrs(): ReadonlySet<string> {
    const cached = this.cachedMappedClosureHubs;
    if (
      cached &&
      cached.rev === this.closureBaseRevision &&
      cached.regRev === this.closureHubRegistryRevision &&
      cached.fundingRef === this.defaultFundingTokens &&
      cached.hubsRef === this.liquidityHubs
    ) {
      return cached.addrs;
    }
    const mapped = new Set<string>();
    for (const tid of this.collectClosureHubTokenIds()) {
      const addr = this.tokenNames[tid];
      if (addr) mapped.add(addr);
    }
    this.cachedMappedClosureHubs = {
      rev: this.closureBaseRevision,
      regRev: this.closureHubRegistryRevision,
      fundingRef: this.defaultFundingTokens,
      hubsRef: this.liquidityHubs,
      addrs: mapped,
    };
    return mapped;
  }

  private isNativeRoutableEdge(edgeId: string): boolean {
    return (
      this.coreRoutableEdgeIds.has(edgeId) ||
      this.publicPromotedEdgeIds.has(edgeId) ||
      this.publicQuotes.has(edgeId)
    );
  }

  /**
   * Synchronously build (or reuse if cached for this base-graph revision) the native frozen
   * base-graph closure table over the dynamic hub set `H`. Returns `undefined` if the native
   * closure binding is unavailable or fewer than 2 hubs exist in the graph.
   */
  buildFrozenClosure(options: {
    readonly extraHubTokens?: Iterable<string>;
    readonly allowProtocolRepeats?: boolean;
    readonly maxBaseHops?: number;
  } = {}): FrozenClosureBuildStats | undefined {
    const startSession = this.session;
    if (!startSession || typeof startSession.buildFrozenClosure !== "function") return undefined;
    const hubIds = this.collectClosureHubTokenIds(options.extraHubTokens);
    if (hubIds.length < 2) return undefined;
    const allowProtocolRepeats = options.allowProtocolRepeats ?? true;
    const maxBaseHops = Math.max(1, Math.min(5, Math.trunc(options.maxBaseHops ?? 5)));
    const rev = this.closureBaseRevision;
    const stats =
      options.maxBaseHops !== undefined
        ? startSession.buildFrozenClosure(Uint32Array.from(hubIds), allowProtocolRepeats, maxBaseHops)
        : startSession.buildFrozenClosure(Uint32Array.from(hubIds), allowProtocolRepeats);
    if (this.session === startSession && this.closureBaseRevision === rev) {
      this.closureBuiltSession = startSession;
      this.closureBuiltRevision = rev;
      this.closureBuiltAllowProtocolRepeats = allowProtocolRepeats;
      this.closureBuiltMaxBaseHops = Math.max(
        this.closureBuiltRevision === rev ? this.closureBuiltMaxBaseHops : 0,
        maxBaseHops,
      );
      this.closureBuiltHubTokenIds.clear();
      for (const id of hubIds) this.closureBuiltHubTokenIds.add(id);
      this.refreshCachedClosureCorePools();
    }
    return stats;
  }

  private refreshCachedClosureCorePools(): void {
    if (!this.session || typeof this.session.getClosureCorePools !== "function") return;
    const rawPoolIds = this.session.getClosureCorePools(256);
    const addrs: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < rawPoolIds.length; i++) {
      const addr = this.poolAddressByPoolId.get(rawPoolIds[i]!);
      if (!addr || seen.has(addr)) continue;
      seen.add(addr);
      addrs.push(addr);
    }
    if (addrs.length > 0) {
      this.lastClosureCorePoolAddresses = Object.freeze(addrs);
    }
  }

  /**
   * Asynchronously build (or reuse) the native frozen base-graph closure table on a worker
   * thread when `buildFrozenClosureAsync` is exposed, falling back to `buildFrozenClosure`.
   */
  async buildFrozenClosureAsync(options: {
    readonly extraHubTokens?: Iterable<string>;
    readonly allowProtocolRepeats?: boolean;
    readonly maxBaseHops?: number;
  } = {}): Promise<FrozenClosureBuildStats | undefined> {
    const startSession = this.session;
    if (!startSession) return undefined;
    let hubIds = this.collectClosureHubTokenIds(options.extraHubTokens);
    if (hubIds.length < 2) return undefined;
    const rev = this.closureBaseRevision;
    const allowProtocolRepeats = options.allowProtocolRepeats ?? true;
    let maxBaseHops = Math.max(1, Math.min(5, Math.trunc(options.maxBaseHops ?? 5)));
    if (
      this.closureBuiltSession === startSession &&
      this.closureBuiltRevision === rev &&
      (this.closureBuiltAllowProtocolRepeats || !allowProtocolRepeats) &&
      this.closureBuiltMaxBaseHops >= maxBaseHops &&
      hubIds.every((id) => this.closureBuiltHubTokenIds.has(id))
    ) {
      return undefined;
    }
    const hubKey = hubIds.join(",");
    const inFlightMeta = this.closureBuildInFlightMeta;
    if (
      this.closureBuildInFlight !== undefined &&
      inFlightMeta?.promise === this.closureBuildInFlight &&
      inFlightMeta.session === startSession &&
      inFlightMeta.rev === rev &&
      (inFlightMeta.allowProtocolRepeats || !allowProtocolRepeats) &&
      inFlightMeta.maxBaseHops >= maxBaseHops &&
      (inFlightMeta.hubKey === hubKey || hubIds.every((id) => inFlightMeta.hubIds.has(id)))
    ) {
      return this.closureBuildInFlight;
    }
    // If another build is already in flight on the same (session, rev) with a narrower hub set or
    // hop depth, merge its hubs/hops into the new build (up to MAX_DYNAMIC_CLOSURE_HUBS) so the
    // replacement build strictly supersedes it for all concurrent waiters.
    if (
      inFlightMeta &&
      inFlightMeta.promise === this.closureBuildInFlight &&
      inFlightMeta.session === startSession &&
      inFlightMeta.rev === rev
    ) {
      if (inFlightMeta.maxBaseHops > maxBaseHops) {
        maxBaseHops = inFlightMeta.maxBaseHops;
      }
      if (hubIds.length < MAX_DYNAMIC_CLOSURE_HUBS) {
        const merged = new Set<number>(hubIds);
        for (const id of inFlightMeta.hubIds) {
          if (merged.size >= MAX_DYNAMIC_CLOSURE_HUBS) break;
          merged.add(id);
        }
        if (merged.size !== hubIds.length) {
          hubIds = [...merged].sort((a, b) => a - b);
        }
      }
    }
    const effectiveAllowProtocolRepeats =
      allowProtocolRepeats ||
      (inFlightMeta !== undefined &&
        inFlightMeta.promise === this.closureBuildInFlight &&
        inFlightMeta.session === startSession &&
        inFlightMeta.rev === rev &&
        inFlightMeta.allowProtocolRepeats);
    const effectiveHubKey = hubIds.join(",");
    if (typeof startSession.buildFrozenClosureAsync === "function") {
      const rawPending =
        options.maxBaseHops !== undefined || maxBaseHops !== 5
          ? startSession.buildFrozenClosureAsync(
              Uint32Array.from(hubIds),
              effectiveAllowProtocolRepeats,
              maxBaseHops,
            )
          : startSession.buildFrozenClosureAsync(
              Uint32Array.from(hubIds),
              effectiveAllowProtocolRepeats,
            );
      const tracked: Promise<FrozenClosureBuildStats | undefined> = rawPending.then(
        (stats) => {
          if (this.session === startSession && this.closureBaseRevision === rev) {
            this.closureBuiltSession = startSession;
            this.closureBuiltRevision = rev;
            this.closureBuiltAllowProtocolRepeats = effectiveAllowProtocolRepeats;
            this.closureBuiltMaxBaseHops = maxBaseHops;
            this.closureBuiltHubTokenIds.clear();
            for (const id of hubIds) this.closureBuiltHubTokenIds.add(id);
            this.refreshCachedClosureCorePools();
          }
          if (this.closureBuildInFlight === tracked) {
            this.closureBuildInFlight = undefined;
            this.closureBuildInFlightMeta = undefined;
          }
          return stats;
        },
        (err) => {
          if (this.closureBuildInFlight === tracked) {
            this.closureBuildInFlight = undefined;
            this.closureBuildInFlightMeta = undefined;
          }
          throw err;
        },
      );
      this.closureBuildInFlight = tracked;
      this.closureBuildInFlightMeta = {
        session: startSession,
        rev,
        hubKey: effectiveHubKey,
        allowProtocolRepeats: effectiveAllowProtocolRepeats,
        maxBaseHops,
        hubIds: new Set(hubIds),
        promise: tracked,
      };
      return tracked;
    }
    return this.buildFrozenClosure(options);
  }

  /**
   * Non-blocking off-thread prewarm of the frozen base-graph closure table (intended for
   * block/graph pricing updates outside live frame evaluation). Never runs synchronously on the
   * Node.js main thread if the session lacks `buildFrozenClosureAsync`.
   */
  async prewarmClosureAsync(options: {
    readonly extraHubTokens?: Iterable<string>;
    readonly allowProtocolRepeats?: boolean;
    readonly maxBaseHops?: number;
    readonly maxHops?: number;
  } = {}): Promise<FrozenClosureBuildStats | undefined> {
    if (!this.session || typeof this.session.buildFrozenClosureAsync !== "function") {
      return undefined;
    }
    const maxBaseHops =
      options.maxBaseHops ??
      (options.maxHops !== undefined ? Math.max(1, Math.min(5, Math.trunc(options.maxHops) - 1)) : 3);
    return this.buildFrozenClosureAsync({
      ...(options.extraHubTokens ? { extraHubTokens: options.extraHubTokens } : {}),
      allowProtocolRepeats: options.allowProtocolRepeats ?? true,
      maxBaseHops,
    });
  }

  /**
   * Returns up to `limit` deduplicated counterparty Ethereum pool addresses referenced by the
   * top-K frozen base paths across all `(src, dst) in H x H` closure buckets (for Step 3
   * block-start prewarm). Falls back deterministically to base-graph hub counterparty pools if
   * the native closure symbol is not yet present in the binary.
   */
  getClosureCorePools(limit = 80): readonly string[] {
    const cap = Math.max(0, Math.floor(limit));
    if (cap === 0 || !this.session) return Object.freeze([]);

    if (typeof this.session.getClosureCorePools === "function") {
      // Never block the Node.js event loop building closure synchronously on live full-scale graphs
      // (>5,000 edges) or while an async closure build is already in flight!
      if (
        this.closureBuiltRevision !== this.closureBaseRevision &&
        typeof this.session.buildFrozenClosure === "function" &&
        this.edgesById.size <= 5_000 &&
        this.closureBuildInFlight === undefined
      ) {
        const hubIds = this.collectClosureHubTokenIds();
        if (hubIds.length >= 2) {
          this.buildFrozenClosure({ allowProtocolRepeats: true, maxBaseHops: 3 });
        }
      }
      if (this.closureBuiltRevision === this.closureBaseRevision) {
        const rawPoolIds = this.session.getClosureCorePools(Math.max(cap * 2, cap + 32));
        const addrs: string[] = [];
        const seen = new Set<string>();
        for (let i = 0; i < rawPoolIds.length; i++) {
          const pid = rawPoolIds[i]!;
          const addr = this.poolAddressByPoolId.get(pid);
          if (!addr || seen.has(addr)) continue;
          seen.add(addr);
          addrs.push(addr);
          if (addrs.length >= cap) break;
        }
        if (addrs.length > 0) {
          return Object.freeze(addrs);
        }
      } else if (this.lastClosureCorePoolAddresses.length > 0) {
        return Object.freeze(this.lastClosureCorePoolAddresses.slice(0, cap));
      }
    }

    // Graceful fallback when native closure binding is absent or closure has <2 hubs:
    // rank quoted base-graph pools connecting dynamic hub tokens (or top-degree tokens).
    const cachedFallback = this.cachedFallbackCorePools;
    if (
      cachedFallback &&
      cachedFallback.rev === this.closureBaseRevision &&
      cachedFallback.regRev === this.closureHubRegistryRevision &&
      cachedFallback.cap >= cap
    ) {
      return cachedFallback.addrs.length <= cap
        ? cachedFallback.addrs
        : Object.freeze(cachedFallback.addrs.slice(0, cap));
    }
    const hubSet = new Set<string>(this.getClosureHubTokens());
    if (hubSet.size < 2) {
      const topLimit = Math.min(8, this.sortedTokensByDegree.length);
      for (let i = 0; i < topLimit; i++) {
        hubSet.add(this.sortedTokensByDegree[i]!);
      }
    }
    const scores = new Map<string, number>();
    for (const eid of this.quotesById.keys()) {
      const edge = this.edgesById.get(eid);
      if (!edge || !edge.conversion) continue;
      const inHub = hubSet.has(edge.tokenIn);
      const outHub = hubSet.has(edge.tokenOut);
      if (!inHub && !outHub) continue;
      const addr = edge.tokenEdge.target.toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(addr)) continue;
      const weight = inHub && outHub ? 4 : 1;
      scores.set(addr, (scores.get(addr) ?? 0) + weight);
    }
    const ranked = Object.freeze(
      [...scores.entries()]
        .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
        .slice(0, cap)
        .map(([addr]) => addr),
    );
    this.cachedFallbackCorePools = {
      rev: this.closureBaseRevision,
      regRev: this.closureHubRegistryRevision,
      cap,
      addrs: ranked,
    };
    return ranked;
  }

  private liquidityHubs: readonly string[] = [];

  get publicPairHubs(): readonly string[] {
    return this.liquidityHubs;
  }

  private readonly publicQuotes = new Map<string, PublicOverlayQuote>();

  getPublicQuote(id: string): PublicOverlayQuote | undefined {
    return this.publicQuotes.get(id);
  }

  freshPublicQuotes(targetTimestamp: number): PublicOverlayQuote[] {
    const cutoff = Math.max(Date.now(), targetTimestamp * 1000);
    return Array.from(this.publicQuotes.values()).filter(q => q.expiresAtMs > cutoff);
  }

  /** Only allocate dormant adjacency. Recycle withdrawn slots on the same native update. */
  replacePublicQuotes(quotes: readonly PublicOverlayQuote[]): void {
    if (!this.session) return;
    const hasBaseToken = (t: string): boolean =>
      t === WETH_LOWER ||
      this.tokenIdByAddr.has(t) ||
      this.outgoingEdgesByToken.has(t) ||
      this.incomingEdgesByToken.has(t);
    const next = new Map<string, PublicOverlayQuote>();
    for (const q of quotes) {
      if (q.edgeId !== q.edge.edgeId || !q.edge.conversion || q.edge.leavesStandingPosition ||
          q.amountIn <= 0n || q.amountIn > q.maxInput || q.amountOut <= 0n ||
          !hasBaseToken(q.edge.tokenIn) || !hasBaseToken(q.edge.tokenOut) ||
          (this.edgesById.has(q.edgeId) && !this.publicQuotes.has(q.edgeId))) continue;
      next.set(q.edgeId, q);
    }
    const retired: number[] = [];
    this.cachedSlotSnapshot = undefined;
    for (const [id, old] of this.publicQuotes) {
      const replacement = next.get(id);
      if (replacement && replacement.edge.tokenIn === old.edge.tokenIn &&
          replacement.edge.tokenOut === old.edge.tokenOut && replacement.edge.instanceKey === old.edge.instanceKey) continue;
      this.edgesById.delete(id);
      this.standbyEdgeIds.delete(id);
      const slot = this.slotByEdgeId.get(id);
      if (slot !== undefined) {
        retired.push(slot);
        this.slotByEdgeId.delete(id);
        this.edgeIdBySlot[slot] = undefined;
        this.freeSlots.push(slot);
      }
    }
    this.publicQuotes.clear();
    for (const [id, quote] of next) {
      this.publicQuotes.set(id, quote);
      this.edgesById.set(id, quote.edge);
    }

    // Dynamically promote/demote any 1-pool base-graph edges that now close a 2-pool cycle
    // alongside an active PublicOverlayQuote (e.g. KyberSwap DSLO order on a 1-pool token).
    let needsPromotionSync = this.publicPromotedEdgeIds.size > 0;
    if (!needsPromotionSync) {
      for (const q of next.values()) {
        if (!this.coreKeptTokens.has(q.edge.tokenIn) || !this.coreKeptTokens.has(q.edge.tokenOut)) {
          needsPromotionSync = true;
          break;
        }
      }
    }
    const newlyPromotedQuotedIds: string[] = [];
    const standbyIdsToSync: string[] = [...next.keys()];
    let hadDemotion = false;
    if (needsPromotionSync) {
      const desiredPromoted = new Set<string>();
      if (next.size > 0) {
        const combined: TwoPoolCoreEdgeLike[] = this.baseCoreInput.slice();
        for (const q of next.values()) {
          combined.push({
            id: q.edgeId,
            tokenIn: q.edge.tokenIn,
            tokenOut: q.edge.tokenOut,
            resources: [`public-overlay:${q.edgeId}`],
          });
        }
        const core = computeLossless2PoolCore(combined, { allowRepeatedPools: false });
        for (const eid of core.keptEdgeIds) {
          if (!this.coreRoutableEdgeIds.has(eid) && !next.has(eid) && this.edgesById.has(eid)) {
            desiredPromoted.add(eid);
          }
        }
      }
      for (const eid of [...this.publicPromotedEdgeIds]) {
        if (!desiredPromoted.has(eid)) {
          this.publicPromotedEdgeIds.delete(eid);
          hadDemotion = true;
          const edge = this.edgesById.get(eid);
          if (edge) this.removeOffers(edge);
          this.standbyEdgeIds.delete(eid);
          const slot = this.slotByEdgeId.get(eid);
          if (slot !== undefined) {
            retired.push(slot);
            this.slotByEdgeId.delete(eid);
            this.edgeIdBySlot[slot] = undefined;
            this.freeSlots.push(slot);
          }
        }
      }
      for (const eid of desiredPromoted) {
        if (!this.publicPromotedEdgeIds.has(eid)) {
          this.publicPromotedEdgeIds.add(eid);
          if (this.quotesById.has(eid)) {
            newlyPromotedQuotedIds.push(eid);
          } else if (this.requestedStandbyEdgeIds.has(eid)) {
            standbyIdsToSync.push(eid);
          }
        }
      }
    }
    if (hadDemotion || newlyPromotedQuotedIds.length > 0) {
      this.endpointPairsCache.clear();
    }
    if (newlyPromotedQuotedIds.length > 0) {
      this.activatePromotedQuotedEdges(
        newlyPromotedQuotedIds,
        standbyIdsToSync.length === 0 ? retired : [],
      );
      this.updateStandbySlots(standbyIdsToSync, []);
    } else {
      this.updateStandbySlots(standbyIdsToSync, retired);
    }
  }

  private activatePromotedQuotedEdges(edgeIds: readonly string[], retired: readonly number[]): void {
    if (!this.session || edgeIds.length === 0) return;
    const prevTokenCount = this.tokenNames.length;
    const m = edgeIds.length;
    const indices = new Uint32Array(m);
    const fromArr = new Uint32Array(m);
    const toArr = new Uint32Array(m);
    const poolArr = new Uint32Array(m);
    const extraResourceOffsets = new Uint32Array(m + 1);
    const extraResourcePoolsList: number[] = [];
    const hasValArr = new Uint8Array(m);
    const isProtocolArr = new Uint8Array(m);
    const valFloatArr = new Float64Array(m);
    const quoteFloatArr = new Float64Array(m);
    const valueOnlyArr = new Uint8Array(m);
    const slotOrdersArr = new Float64Array(m);
    const offsets = new Uint32Array(m * 4 + 1);
    const words: number[] = [];

    let recycledAnySlot = false;
    for (let i = 0; i < m; i++) {
      this.cachedSlotSnapshot = undefined;
      const edgeId = edgeIds[i]!;
      const edge = this.edgesById.get(edgeId)!;
      const q = this.quotesById.get(edgeId)!;
      let slot = this.slotByEdgeId.get(edgeId);
      if (slot === undefined) {
        if (this.freeSlots.length > 0) {
          slot = this.freeSlots.pop()!;
          recycledAnySlot = true;
        } else {
          slot = this.edgeIdBySlot.length;
        }
        this.slotByEdgeId.set(edgeId, slot);
        if (slot === this.edgeIdBySlot.length) {
          this.edgeIdBySlot.push(edgeId);
          this.slotOrder.push((this.slotOrder.length + 1) * SLOT_ORDER_STEP);
        } else {
          this.edgeIdBySlot[slot] = edgeId;
        }
      }
      indices[i] = slot;
      fromArr[i] = this.getOrAddTokenId(edge.tokenIn);
      toArr[i] = this.getOrAddTokenId(edge.tokenOut);
      const { primaryPoolId, extraPoolIds } = this.resolveEdgePoolIds(edge);
      poolArr[i] = primaryPoolId;
      extraResourceOffsets[i] = extraResourcePoolsList.length;
      for (const ep of extraPoolIds) extraResourcePoolsList.push(ep);
      isProtocolArr[i] = edge.tokenEdge.slotKind === "protocol" ? 1 : 0;
      valueOnlyArr[i] = 0;
      slotOrdersArr[i] = this.slotOrder[slot]!;
      const base = i * 4;
      const v = this.computeValuation(edge, q.amountIn, q.amountOut);
      hasValArr[i] = v.hasValue ? 1 : 0;
      valFloatArr[i] = v.valFloat;
      quoteFloatArr[i] = v.quoteFloat;
      offsets[base] = words.length;
      pushBigUintWords(words, q.amountOut);
      offsets[base + 1] = words.length;
      pushBigUintWords(words, q.amountIn);
      offsets[base + 2] = words.length;
      if (v.hasValue) {
        pushBigUintWords(words, v.valNum);
        offsets[base + 3] = words.length;
        pushBigUintWords(words, v.valDen);
      } else {
        offsets[base + 3] = words.length;
      }
      offsets[base + 4] = words.length;
      this.upsertOffersForSlot(slot, edge, q.amountIn, q.amountOut, v.mIn, v.mOut);
    }
    extraResourceOffsets[m] = extraResourcePoolsList.length;
    offsets[m * 4] = words.length;
    const removed = retired.filter((slot) => this.edgeIdBySlot[slot] === undefined);
    if (removed.length > 0 || recycledAnySlot) {
      this.slotRecycleRevision++;
    }
    const deltaPayload: Record<string, unknown> = {
      ...(removed.length ? { removedIndices: Uint32Array.from(removed) } : {}),
      indices,
      from: fromArr,
      to: toArr,
      pool: poolArr,
      extraResourceOffsets,
      extraResourcePools: Uint32Array.from(extraResourcePoolsList),
      isProtocol: isProtocolArr,
      hasValue: hasValArr,
      valFloat: valFloatArr,
      quoteFloat: quoteFloatArr,
      bigintWords: Uint32Array.from(words),
      bigintOffsets: offsets,
      newTokenNames: this.tokenNames.slice(prevTokenCount),
      poolsLen: Math.max(1, this.poolIdByInstance.size),
      ...this.sessionOptions(),
      valueOnly: valueOnlyArr,
      slotOrders: slotOrdersArr,
      slotsLen: this.edgeIdBySlot.length,
    };
    this.applyBaseDeltaSlots(deltaPayload);
    this.invalidateClosureCache();
  }

  getEdge(edgeId: string): BackrunEdgeRecord | undefined {
    return this.edgesById.get(edgeId);
  }

  getQuote(edgeId: string): BackrunEdgeQuote | undefined {
    return this.quotesById.get(edgeId);
  }

  /**
   * Expands a set of edge IDs to include all conversion edges sharing the same `instanceKey`
   * (reverse direction / sibling pairs) or declared `resources` (shared vault / state).
   * When `includeExecutionResources` is false, shared read-only `execution-resource:` oracle keys
   * are excluded so a capped/failed edge on one pool cannot cross-disable unrelated pools.
   */
  expandRelatedEdgeIds(
    edgeIds: Iterable<string>,
    options?: { readonly includeExecutionResources?: boolean },
  ): Set<string> {
    const includeExecutionResources = options?.includeExecutionResources ?? true;
    const out = new Set<string>();
    for (const rawId of edgeIds) {
      const rec = this.edgesById.get(rawId);
      if (!rec) {
        out.add(rawId);
        continue;
      }
      out.add(rec.edgeId);
      for (const sibling of this.edgesByResource.get(rec.instanceKey) ?? []) {
        out.add(sibling);
      }
      for (const resKey of rec.resources) {
        if (!includeExecutionResources && resKey.startsWith("execution-resource:")) {
          continue;
        }
        for (const sibling of this.edgesByResource.get(resKey) ?? []) {
          out.add(sibling);
        }
      }
    }
    return out;
  }

  /** Edge id -> TokenEdge for every projected graph edge. */
  tokenEdgeIndex(): ReadonlyMap<string, TokenEdge> {
    const index = new Map<string, TokenEdge>();
    for (const [id, record] of this.edgesById) if (!this.publicQuotes.has(id)) index.set(id, record.tokenEdge);
    return index;
  }

  getTokenMark(token: string): RawTokenRate | undefined {
    return this.refIndex?.marks.get(token.toLowerCase());
  }

  /** Default flash-loanable start tokens (the runtime's Funding assets). */
  setDefaultFundingTokens(tokens: readonly string[]): void {
    const uniq = new Set<string>([WETH_LOWER]);
    for (const t of tokens) {
      if (typeof t === "string" && /^0x[0-9a-f]{40}$/i.test(t)) uniq.add(t.toLowerCase());
    }
    this.defaultFundingTokens = [...uniq];
    this.defaultFundingSet = uniq;
    this.topBuyOffersCache.clear();
    this.topSellOffersCache.clear();
    this.endpointPairsCache.clear();
  }

  getDefaultFundingTokens(): readonly string[] {
    return this.defaultFundingTokens;
  }

  /**
   * Project one complete BlockScan pricing publication. The first call (or a
   * topology change) rebuilds the session; later calls push only changed rows.
   */
  applyPricing(pricing: EffectiveEnumerationPricing): ApplyPricingResult {
    const startedMs = performance.now();
    try {
    const edges = pricing.graph.edges;
    const rebuild = this.session === undefined || this.graphEdges !== edges;
    const mode: ApplyPricingResult["mode"] = this.session === undefined ? "initial" : rebuild ? "rebuild" : "delta";
    const delta = !rebuild && this.appliedPricing
      ? searchPriceChangesSince(pricing, this.appliedPricing)
      : undefined;
    // Validate the full source or both producer deltas before touching the live graph.
    const current = delta ? undefined : effectiveEnumerationMids(pricing);
    const screen = current && createBlockScanHistoricalScreen(pricing.effectiveMids, edges, current);
    const mids = delta?.mids ?? screen?.mids ?? current!;
    const hinted = delta?.hinted ?? screen?.hinted;
    const project = (id: string, q: ResolvedBlockScanQuote): BackrunEdgeQuote => {
      const historical = hinted?.has(id);
      const variantId = historical ? undefined : pricing.effectiveMids?.rows.get(id)?.executionVerification?.variantId;
      return Object.freeze({
        amountIn: q.quoteAmountIn, amountOut: q.quoteAmountOut,
        ...(historical ? { historical: true as const } : {}),
        ...(variantId ? { variantId } : {}),
      });
    };
    // Only a successful application can be the parent of the next delta.
    this.appliedPricing = undefined;
    let applied = 0, removed = 0;
    if (rebuild) {
      const quotes = new Map<string, BackrunEdgeQuote>();
      for (const [id, q] of mids) if (q) quotes.set(id, project(id, q));
      this.rebuild(edges, quotes);
      applied = this.quotesById.size;
    } else {
      const changes: Array<{ edgeId: string; quote: BackrunEdgeQuote | undefined }> = [];
      for (const [edgeId, q] of mids) {
        const prev = this.quotesById.get(edgeId);
        if (!q) {
          if (prev) changes.push({ edgeId, quote: undefined });
          continue;
        }
        const historical = hinted?.has(edgeId) ? (true as const) : undefined;
        const variantId = historical ? undefined : pricing.effectiveMids?.rows.get(edgeId)?.executionVerification?.variantId;
        if (
          prev &&
          prev.amountIn === q.quoteAmountIn &&
          prev.amountOut === q.quoteAmountOut &&
          prev.historical === historical &&
          prev.variantId === variantId
        ) {
          continue;
        }
        changes.push({ edgeId, quote: project(edgeId, q) });
      }
      if (!delta) {
        for (const edgeId of this.quotesById.keys()) {
          if (!mids.has(edgeId)) changes.push({ edgeId, quote: undefined });
        }
      }
      if (changes.length) ({ applied, removed } = this.applyChanges(changes));
    }
    this.sourceBlock = pricing.sourceBlock;
    this.sourceBlockHash = pricing.sourceBlockHash.toLowerCase();
    this.sourceGeneration = pricing.generation;
    this.appliedPricing = pricing.effectiveMids;
    return { mode: !rebuild && !applied && !removed ? "unchanged" : mode, applied, removed, sourceBlock: this.sourceBlock };
    } finally {
      this.lastApplyPricingElapsedMs = performance.now() - startedMs;
    }
  }

  private resetState(): void {
    this.stagingEpoch++;
    this.pendingStagingOps.length = 0;
    this.stagingFlushScheduled = false;
    this.slotRecycleRevision++;
    this.publicQuotes.clear();
    this.liquidityHubs = [];
    this.sortedTokensByDegree = [];
    this.cachedFallbackCorePools = undefined;
    this.edgesById.clear();
    this.edgesByResource.clear();
    this.quotesById.clear();
    this.quoteFloatById.clear();
    this.historicalQuoteCount = 0;
    this.outgoingEdgesByToken.clear();
    this.incomingEdgesByToken.clear();
    this.valuationPathCache.clear();
    this.tokenIdByAddr.clear();
    this.tokenNames.length = 0;
    this.poolIdByInstance.clear();
    this.poolAddressByPoolId.clear();
    this.slotByEdgeId.clear();
    this.edgeIdBySlot.length = 0;
    this.cachedSlotSnapshot = undefined;
    this.slotOrder.length = 0;
    this.freeSlots.length = 0;
    this.coreRoutableEdgeIds.clear();
    this.publicPromotedEdgeIds.clear();
    this.coreKeptTokens.clear();
    this.baseCoreInput = [];
    this.autoCoreHubTokens = [];
    this.invalidateClosureCache();
    this.buyOffersByToken.clear();
    this.sellOffersByToken.clear();
    this.topBuyOffersCache.clear();
    this.topSellOffersCache.clear();
    this.bestBuyFloatCache.clear();
    this.bestSellFloatCache.clear();
    this.endpointPairsCache.clear();
  }

  private rebuild(edges: readonly TokenEdge[], quotes: ReadonlyMap<string, BackrunEdgeQuote>): void {
    this.resetState();
    const rawRecords: BackrunEdgeRecord[] = [];
    const seenIds = new Set<string>();
    for (const edge of edges) {
      const record = backrunEdgeRecord(edge);
      if (seenIds.has(record.edgeId)) continue;
      seenIds.add(record.edgeId);
      rawRecords.push(record);
    }
    const refinedRecords = refineMultiCoinLpConflictRecords(rawRecords);
    const coreInput: TwoPoolCoreEdgeLike[] = [];
    for (const record of refinedRecords) {
      if (!record.conversion) continue;
      coreInput.push({
        id: record.edgeId,
        tokenIn: record.tokenIn,
        tokenOut: record.tokenOut,
        resources:
          record.conflictResources.length > 0
            ? record.conflictResources
            : [record.instanceKey, ...record.resources],
      });
    }
    this.baseCoreInput = coreInput;
    const core = computeLossless2PoolCore(coreInput, { allowRepeatedPools: false });
    for (const eid of core.keptEdgeIds) this.coreRoutableEdgeIds.add(eid);
    for (const tok of core.keptTokens) this.coreKeptTokens.add(tok);

    const incidentResourcesByToken = new Map<string, Set<string>>();
    const recordTokenResources = (tok: string, resKeys: readonly string[]): void => {
      let s = incidentResourcesByToken.get(tok);
      if (!s) incidentResourcesByToken.set(tok, (s = new Set()));
      for (const rk of resKeys) s.add(rk);
    };
    for (const record of refinedRecords) {
      if (!record.conversion || !this.coreRoutableEdgeIds.has(record.edgeId)) continue;
      const resKeys =
        record.conflictResources.length > 0
          ? record.conflictResources
          : [record.instanceKey, ...record.resources];
      recordTokenResources(record.tokenIn, resKeys);
      recordTokenResources(record.tokenOut, resKeys);
    }
    this.autoCoreHubTokens = Object.freeze(
      [...core.keptTokens]
        .sort((a, b) => {
          const diff = (incidentResourcesByToken.get(b)?.size ?? 0) - (incidentResourcesByToken.get(a)?.size ?? 0);
          return diff !== 0 ? diff : a < b ? -1 : a > b ? 1 : 0;
        })
        .slice(0, AUTO_CORE_HUB_LIMIT),
    );

    const routable: TokenEdge[] = [];
    for (const record of refinedRecords) {
      this.edgesById.set(record.edgeId, record);
      if (!record.conversion) continue;
      const addRes = (rk: string) => {
        let list = this.edgesByResource.get(rk);
        if (!list) this.edgesByResource.set(rk, (list = []));
        if (!list.includes(record.edgeId)) list.push(record.edgeId);
      };
      addRes(record.instanceKey);
      for (const rk of record.resources) addRes(rk);
      routable.push(record.tokenEdge);
      let out = this.outgoingEdgesByToken.get(record.tokenIn);
      if (!out) this.outgoingEdgesByToken.set(record.tokenIn, out = []);
      out.push(record.edgeId);
      let inc = this.incomingEdgesByToken.get(record.tokenOut);
      if (!inc) this.incomingEdgesByToken.set(record.tokenOut, inc = []);
      inc.push(record.edgeId);
      const quote = quotes.get(record.edgeId);
      if (quote && quote.amountIn > 0n && quote.amountOut > 0n) {
        this.quotesById.set(record.edgeId, quote);
        if (quote.historical) this.historicalQuoteCount++;
      }
    }
    for (const eid of [...this.requestedStandbyEdgeIds]) {
      const e = this.edgesById.get(eid);
      if (!e || !e.conversion) {
        this.requestedStandbyEdgeIds.delete(eid);
      }
    }
    for (const eid of [...this.standbyEdgeIds]) {
      const e = this.edgesById.get(eid);
      if (!e || !e.conversion || !this.isNativeRoutableEdge(eid)) {
        this.standbyEdgeIds.delete(eid);
        this.closureHubExcludedStandbyEdgeIds.delete(eid);
      } else if (!this.closureHubExcludedStandbyEdgeIds.has(eid)) {
        const prevSize = this.registeredClosureHubTokens.size;
        this.registeredClosureHubTokens.add(e.tokenIn);
        this.registeredClosureHubTokens.add(e.tokenOut);
        if (this.registeredClosureHubTokens.size !== prevSize) {
          this.closureHubRegistryRevision++;
        }
      }
    }
    const degreeByToken = new Map<string, number>();
    for (const [t, out] of this.outgoingEdgesByToken) degreeByToken.set(t, out.length);
    for (const [t, inc] of this.incomingEdgesByToken) {
      degreeByToken.set(t, (degreeByToken.get(t) ?? 0) + inc.length);
    }
    this.sortedTokensByDegree = Object.freeze(
      [...degreeByToken]
        .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([t]) => t),
    );
    this.graphEdges = edges;
    this.refIndex = new DirectedRateReferenceIndex(
      routable,
      (key) => {
        const q = this.quotesById.get(key);
        return q ? { num: q.amountOut, den: q.amountIn } : undefined;
      },
      ADDR.WETH,
    );
    if (this.sessionFactory) {
      this.session = this.sessionFactory();
      this.stagingSession = undefined;
    } else {
      const AddonSession = loadNativeAddon().JointGraphSession;
      this.session = new AddonSession();
      this.stagingSession = new AddonSession();
    }
    this.initializeRustSessionAndOffers();
  }

  private getOrAddTokenId(addr: string): number {
    const existing = this.tokenIdByAddr.get(addr);
    if (existing !== undefined) return existing;
    const id = this.tokenNames.length;
    this.tokenIdByAddr.set(addr, id);
    this.tokenNames.push(addr);
    return id;
  }

  private getOrAddPoolId(instanceKey: string): number {
    const existing = this.poolIdByInstance.get(instanceKey);
    if (existing !== undefined) return existing;
    const id = this.poolIdByInstance.size;
    this.poolIdByInstance.set(instanceKey, id);
    return id;
  }

  private resolveEdgePoolIds(edge: BackrunEdgeRecord): {
    readonly primaryPoolId: number;
    readonly extraPoolIds: readonly number[];
  } {
    const targetAddr = (edge.tokenEdge.target ?? (edge.tokenEdge as { readonly pool?: string }).pool ?? "").toLowerCase();
    const validTarget = /^0x[0-9a-f]{40}$/.test(targetAddr) ? targetAddr : undefined;
    const primaryKey = edge.conflictResources[0] ?? edge.conflictKey;
    const primaryPoolId = this.getOrAddPoolId(primaryKey);
    if (validTarget && !this.poolAddressByPoolId.has(primaryPoolId)) {
      this.poolAddressByPoolId.set(primaryPoolId, validTarget);
    }
    if (edge.conflictResources.length <= 1) {
      return { primaryPoolId, extraPoolIds: [] };
    }
    const extraPoolIds: number[] = [];
    for (let k = 1; k < edge.conflictResources.length; k++) {
      const rawKey = edge.conflictResources[k]!;
      const pid = this.getOrAddPoolId(rawKey);
      if (!this.poolAddressByPoolId.has(pid)) {
        const match = rawKey.toLowerCase().match(/0x[0-9a-f]{40}/);
        const mapped = match ? match[0] : validTarget;
        if (mapped) this.poolAddressByPoolId.set(pid, mapped);
      }
      if (pid !== primaryPoolId && !extraPoolIds.includes(pid)) {
        extraPoolIds.push(pid);
      }
    }
    return { primaryPoolId, extraPoolIds };
  }

  private computeValuation(
    edge: BackrunEdgeRecord,
    amountIn: bigint,
    amountOut: bigint,
    extraMarks?: ReadonlyMap<string, RawTokenRate>,
    markFloatCache?: Map<string, number>,
    cachedQuoteFloat?: number,
  ): {
    hasValue: boolean; valNum: bigint; valDen: bigint; valFloat: number; quoteFloat: number;
    mIn?: RawTokenRate; mOut?: RawTokenRate; mInFloat?: number; mOutFloat?: number;
  } {
    const quoteFloat = cachedQuoteFloat ?? fastPositiveRatioFloat(amountOut, amountIn);
    const mIn = this.refIndex?.marks.get(edge.tokenIn) ?? extraMarks?.get(edge.tokenIn);
    const mOut = this.refIndex?.marks.get(edge.tokenOut) ?? extraMarks?.get(edge.tokenOut);
    let mInFloat: number | undefined;
    let mOutFloat: number | undefined;
    if (mIn) {
      if (markFloatCache && !extraMarks?.has(edge.tokenIn)) {
        mInFloat = markFloatCache.get(edge.tokenIn);
        if (mInFloat === undefined) {
          mInFloat = fastPositiveRatioFloat(mIn.num, mIn.den);
          markFloatCache.set(edge.tokenIn, mInFloat);
        }
      } else {
        mInFloat = fastPositiveRatioFloat(mIn.num, mIn.den);
      }
    }
    if (mOut) {
      if (markFloatCache && !extraMarks?.has(edge.tokenOut)) {
        mOutFloat = markFloatCache.get(edge.tokenOut);
        if (mOutFloat === undefined) {
          mOutFloat = fastPositiveRatioFloat(mOut.num, mOut.den);
          markFloatCache.set(edge.tokenOut, mOutFloat);
        }
      } else {
        mOutFloat = fastPositiveRatioFloat(mOut.num, mOut.den);
      }
    }
    if (mIn && mOut) {
      let valNum = amountOut;
      if (mOut.num !== 1n) valNum *= mOut.num;
      if (mIn.den !== 1n) valNum *= mIn.den;
      let valDen = amountIn;
      if (mOut.den !== 1n) valDen *= mOut.den;
      if (mIn.num !== 1n) valDen *= mIn.num;
      const vfRaw = (quoteFloat * mOutFloat!) / mInFloat!;
      const valFloat = vfRaw > 0 && Number.isFinite(vfRaw) ? vfRaw : fastPositiveRatioFloat(valNum, valDen);
      return { hasValue: true, valNum, valDen, valFloat, quoteFloat, mIn, mOut, mInFloat, mOutFloat };
    }
    return { hasValue: false, valNum: 0n, valDen: 0n, valFloat: 1.0, quoteFloat, mIn, mOut, mInFloat, mOutFloat };
  }

  private buyOfferFor(
    edge: BackrunEdgeRecord,
    slot: number,
    amountIn: bigint,
    amountOut: bigint,
    mIn: RawTokenRate,
    quoteFloat?: number,
    mInFloat?: number,
  ): Offer {
    const priceNum = amountIn * mIn.num;
    const priceDen = amountOut * mIn.den;
    const qf = quoteFloat ?? fastPositiveRatioFloat(amountOut, amountIn);
    const mf = mInFloat ?? fastPositiveRatioFloat(mIn.num, mIn.den);
    const pf = mf / qf;
    return {
      edgeId: edge.edgeId, slot, instanceKey: edge.conflictKey, priceNum, priceDen,
      priceFloat: pf > 0 && Number.isFinite(pf) ? pf : fastPositiveRatioFloat(priceNum, priceDen),
    };
  }

  private sellOfferFor(
    edge: BackrunEdgeRecord,
    slot: number,
    amountIn: bigint,
    amountOut: bigint,
    mOut: RawTokenRate,
    quoteFloat?: number,
    mOutFloat?: number,
  ): Offer {
    const priceNum = amountOut * mOut.num;
    const priceDen = amountIn * mOut.den;
    const qf = quoteFloat ?? fastPositiveRatioFloat(amountOut, amountIn);
    const mf = mOutFloat ?? fastPositiveRatioFloat(mOut.num, mOut.den);
    const pf = qf * mf;
    return {
      edgeId: edge.edgeId, slot, instanceKey: edge.conflictKey, priceNum, priceDen,
      priceFloat: pf > 0 && Number.isFinite(pf) ? pf : fastPositiveRatioFloat(priceNum, priceDen),
    };
  }

  private upsertOffersForSlot(
    slot: number,
    edge: BackrunEdgeRecord,
    amountIn: bigint,
    amountOut: bigint,
    mIn: RawTokenRate | undefined,
    mOut: RawTokenRate | undefined,
    quoteFloat?: number,
    mInFloat?: number,
    mOutFloat?: number,
    updateBuy = true,
    updateSell = true,
  ): void {
    if (updateBuy) {
      if (mIn) {
        let map = this.buyOffersByToken.get(edge.tokenOut);
        if (!map) this.buyOffersByToken.set(edge.tokenOut, map = new Map());
        map.set(edge.edgeId, this.buyOfferFor(edge, slot, amountIn, amountOut, mIn, quoteFloat, mInFloat));
      } else {
        this.buyOffersByToken.get(edge.tokenOut)?.delete(edge.edgeId);
      }
      this.topBuyOffersCache.delete(edge.tokenOut);
      this.bestBuyFloatCache.delete(edge.tokenOut);
    }
    if (updateSell) {
      if (mOut) {
        let map = this.sellOffersByToken.get(edge.tokenIn);
        if (!map) this.sellOffersByToken.set(edge.tokenIn, map = new Map());
        map.set(edge.edgeId, this.sellOfferFor(edge, slot, amountIn, amountOut, mOut, quoteFloat, mOutFloat));
      } else {
        this.sellOffersByToken.get(edge.tokenIn)?.delete(edge.edgeId);
      }
      this.topSellOffersCache.delete(edge.tokenIn);
      this.bestSellFloatCache.delete(edge.tokenIn);
    }
  }

  private removeOffers(edge: BackrunEdgeRecord): void {
    this.buyOffersByToken.get(edge.tokenOut)?.delete(edge.edgeId);
    this.sellOffersByToken.get(edge.tokenIn)?.delete(edge.edgeId);
    this.topBuyOffersCache.delete(edge.tokenOut);
    this.topSellOffersCache.delete(edge.tokenIn);
    this.bestBuyFloatCache.delete(edge.tokenOut);
    this.bestSellFloatCache.delete(edge.tokenIn);
  }

  /** Existing positive spreads whose open start or end is `token`, best first. */
  private scanEndpointPairs(token: string, ctx: {
    readonly fundingSet: ReadonlySet<string>;
    readonly useDefaultFundingCache: boolean;
    readonly compatible: (a: Offer, b: Offer) => boolean;
    readonly effectiveBuy: (o: Offer) => Offer | undefined;
    readonly effectiveSell: (o: Offer) => Offer | undefined;
    readonly overlayBestBuy?: ReadonlyMap<string, number>;
    readonly overlayBestSell?: ReadonlyMap<string, number>;
  }): EndpointPair[] {
    const { fundingSet, useDefaultFundingCache, compatible, effectiveBuy, effectiveSell } = ctx;
    const SLACK = 1e-9;
    const pairs: EndpointPair[] = [];
    // (b: T->C, s: C->Y): an existing spread at C whose open start is T.
    for (const eid of this.outgoingEdgesByToken.get(token) ?? []) {
      if (!this.quotesById.has(eid)) continue;
      const e = this.edgesById.get(eid)!;
      const raw = this.buyOffersByToken.get(e.tokenOut)?.get(eid);
      const b = raw && effectiveBuy(raw);
      if (!b) continue;
      // No sell on C can beat this buy: skip without building C's sorted book.
      const sellBound = Math.max(
        this.bestOfferFloat("sell", e.tokenOut),
        ctx.overlayBestSell?.get(e.tokenOut) ?? Number.NEGATIVE_INFINITY,
      );
      if (b.priceFloat > 0 && Number.isFinite(b.priceFloat) && sellBound < b.priceFloat * (1 - SLACK)) continue;
      const bucket = this.topOffersBucket("sell", e.tokenOut, fundingSet, useDefaultFundingCache);
      const pick = (list: readonly Offer[]): boolean | undefined => {
        for (const rawSell of list) {
          const s = effectiveSell(rawSell);
          if (!s || s.edgeId === b.edgeId || !compatible(s, b)) continue;
          if (compareOfferPrice(s, b) <= 0) return false;
          pairs.push({ b, s, spread: s.priceFloat / b.priceFloat });
          return true;
        }
        return undefined;
      };
      if (pick(bucket.direct) === undefined) pick(bucket.general);
    }
    // (b: X->C, s: C->T): an existing spread at C whose open end is T.
    for (const eid of this.incomingEdgesByToken.get(token) ?? []) {
      if (!this.quotesById.has(eid)) continue;
      const e = this.edgesById.get(eid)!;
      const raw = this.sellOffersByToken.get(e.tokenIn)?.get(eid);
      const s = raw && effectiveSell(raw);
      if (!s) continue;
      const buyBound = Math.min(
        this.bestOfferFloat("buy", e.tokenIn),
        ctx.overlayBestBuy?.get(e.tokenIn) ?? Number.POSITIVE_INFINITY,
      );
      if (s.priceFloat > 0 && Number.isFinite(s.priceFloat) && buyBound > s.priceFloat * (1 + SLACK)) continue;
      const bucket = this.topOffersBucket("buy", e.tokenIn, fundingSet, useDefaultFundingCache);
      const pick = (list: readonly Offer[]): boolean | undefined => {
        for (const rawBuy of list) {
          const b = effectiveBuy(rawBuy);
          if (!b || s.edgeId === b.edgeId || !compatible(s, b)) continue;
          if (compareOfferPrice(s, b) <= 0) return false;
          pairs.push({ b, s, spread: s.priceFloat / b.priceFloat });
          return true;
        }
        return undefined;
      };
      if (pick(bucket.direct) === undefined) pick(bucket.general);
    }
    pairs.sort((x, y) => y.spread - x.spread);
    return pairs;
  }

  private cachedEndpointPairs(token: string): readonly EndpointPair[] {
    const cached = this.endpointPairsCache.get(token);
    if (cached) return cached;
    const identity = (o: Offer) => o;
    const pairs = this.scanEndpointPairs(token, {
      fundingSet: this.defaultFundingSet,
      useDefaultFundingCache: true,
      compatible: (a, b) => a.instanceKey !== b.instanceKey && !this.sharesResource(a.edgeId, b.edgeId),
      effectiveBuy: identity,
      effectiveSell: identity,
    });
    const frozen = Object.freeze(pairs.slice(0, ENDPOINT_PAIRS_CACHE_LIMIT));
    this.endpointPairsCache.set(token, frozen);
    return frozen;
  }

  /**
   * Chunked async version of `cachedEndpointPairs` for background hub prewarming: yields to the
   * event loop every `PREWARM_EDGE_CHUNK` edges so scanning high-degree hubs like WETH (86k edges)
   * never stalls incoming WebSocket frames or RPC callbacks for > ~5ms.
   */
  private async warmEndpointPairsAsync(token: string, generation: number, block: number): Promise<boolean> {
    if (this.endpointPairsCache.has(token)) return false;
    const fundingSet = this.defaultFundingSet;
    const SLACK = 1e-9;
    const compatible = (a: Offer, b: Offer) => a.instanceKey !== b.instanceKey && !this.sharesResource(a.edgeId, b.edgeId);
    const pairs: EndpointPair[] = [];
    let processed = 0;

    const outgoing = this.outgoingEdgesByToken.get(token) ?? [];
    for (let i = 0; i < outgoing.length; i++) {
      if (processed > 0 && processed % PREWARM_EDGE_CHUNK === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (this.sourceGeneration !== generation || this.sourceBlock !== block) return false;
        if (this.endpointPairsCache.has(token)) return false;
      }
      processed++;
      const eid = outgoing[i]!;
      if (!this.quotesById.has(eid)) continue;
      const e = this.edgesById.get(eid)!;
      const b = this.buyOffersByToken.get(e.tokenOut)?.get(eid);
      if (!b) continue;
      const sellBound = this.bestOfferFloat("sell", e.tokenOut);
      if (b.priceFloat > 0 && Number.isFinite(b.priceFloat) && sellBound < b.priceFloat * (1 - SLACK)) continue;
      const bucket = this.topOffersBucket("sell", e.tokenOut, fundingSet, true);
      const pick = (list: readonly Offer[]): boolean | undefined => {
        for (const s of list) {
          if (s.edgeId === b.edgeId || !compatible(s, b)) continue;
          if (compareOfferPrice(s, b) <= 0) return false;
          pairs.push({ b, s, spread: s.priceFloat / b.priceFloat });
          return true;
        }
        return undefined;
      };
      if (pick(bucket.direct) === undefined) pick(bucket.general);
    }

    const incoming = this.incomingEdgesByToken.get(token) ?? [];
    for (let i = 0; i < incoming.length; i++) {
      if (processed > 0 && processed % PREWARM_EDGE_CHUNK === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (this.sourceGeneration !== generation || this.sourceBlock !== block) return false;
        if (this.endpointPairsCache.has(token)) return false;
      }
      processed++;
      const eid = incoming[i]!;
      if (!this.quotesById.has(eid)) continue;
      const e = this.edgesById.get(eid)!;
      const s = this.sellOffersByToken.get(e.tokenIn)?.get(eid);
      if (!s) continue;
      const buyBound = this.bestOfferFloat("buy", e.tokenIn);
      if (s.priceFloat > 0 && Number.isFinite(s.priceFloat) && buyBound > s.priceFloat * (1 + SLACK)) continue;
      const bucket = this.topOffersBucket("buy", e.tokenIn, fundingSet, true);
      const pick = (list: readonly Offer[]): boolean | undefined => {
        for (const b of list) {
          if (s.edgeId === b.edgeId || !compatible(s, b)) continue;
          if (compareOfferPrice(s, b) <= 0) return false;
          pairs.push({ b, s, spread: s.priceFloat / b.priceFloat });
          return true;
        }
        return undefined;
      };
      if (pick(bucket.direct) === undefined) pick(bucket.general);
    }

    if (this.sourceGeneration !== generation || this.sourceBlock !== block) return false;
    if (this.endpointPairsCache.has(token)) return false;
    pairs.sort((x, y) => y.spread - x.spread);
    this.endpointPairsCache.set(token, Object.freeze(pairs.slice(0, ENDPOINT_PAIRS_CACHE_LIMIT)));
    return true;
  }

  /**
   * Hydrates JS `endpointPairsCache` from a native Rust `prewarmEndpointSignals` response.
   * Returns `{ handled, hydratedTokens }` where `handled` is true iff the native call
   * fulfilled prewarming (either by hydrating explicit per-token pairs or reporting an
   * internal native warm count).
   */
  private hydrateEndpointPairsFromNative(
    raw: NativePrewarmEndpointSignalsResult | number | null | undefined,
  ): { readonly handled: boolean; readonly hydratedTokens: number } {
    if (raw === null || raw === undefined) return { handled: false, hydratedTokens: 0 };
    if (typeof raw === "number") {
      return Number.isFinite(raw) && raw >= 0
        ? { handled: true, hydratedTokens: Math.trunc(raw) }
        : { handled: false, hydratedTokens: 0 };
    }
    const hydrateToken = (
      tokenId: number,
      buySlots: Uint32Array | readonly number[],
      sellSlots: Uint32Array | readonly number[],
      spreads?: Float64Array | readonly number[],
      startIdx = 0,
      endIdx = Math.min(buySlots.length, sellSlots.length),
    ): boolean => {
      const tokenAddr = this.tokenNames[tokenId];
      if (!tokenAddr) return false;
      const pairs: EndpointPair[] = [];
      const limit = Math.min(endIdx, startIdx + ENDPOINT_PAIRS_CACHE_LIMIT);
      for (let j = startIdx; j < limit; j++) {
        const bSlot = buySlots[j]!;
        const sSlot = sellSlots[j]!;
        const bEdgeId = this.edgeIdBySlot[bSlot];
        const sEdgeId = this.edgeIdBySlot[sSlot];
        if (!bEdgeId || !sEdgeId || bEdgeId === sEdgeId) continue;
        const bEdge = this.edgesById.get(bEdgeId);
        const sEdge = this.edgesById.get(sEdgeId);
        if (!bEdge || !sEdge) continue;
        const bOffer = this.buyOffersByToken.get(bEdge.tokenOut)?.get(bEdgeId);
        const sOffer = this.sellOffersByToken.get(sEdge.tokenIn)?.get(sEdgeId);
        if (!bOffer || !sOffer) continue;
        const rawSpread = spreads !== undefined ? spreads[j] : undefined;
        const spread =
          rawSpread !== undefined && Number.isFinite(rawSpread) && rawSpread > 0
            ? rawSpread
            : sOffer.priceFloat / bOffer.priceFloat;
        pairs.push({ b: bOffer, s: sOffer, spread });
      }
      this.endpointPairsCache.set(tokenAddr, Object.freeze(pairs));
      return true;
    };

    if (Array.isArray(raw.tokens)) {
      let hydratedTokens = 0;
      for (let i = 0; i < raw.tokens.length; i++) {
        const entry = raw.tokens[i]!;
        if (hydrateToken(entry.tokenId, entry.buySlots, entry.sellSlots, entry.spreads)) {
          hydratedTokens++;
        }
      }
      return { handled: true, hydratedTokens };
    }
    if (
      raw.tokenIds !== undefined &&
      raw.pairOffsets !== undefined &&
      raw.buySlots !== undefined &&
      raw.sellSlots !== undefined
    ) {
      let hydratedTokens = 0;
      const count = Math.min(raw.tokenIds.length, Math.max(0, raw.pairOffsets.length - 1));
      for (let i = 0; i < count; i++) {
        const start = raw.pairOffsets[i]!;
        const end = raw.pairOffsets[i + 1]!;
        if (hydrateToken(raw.tokenIds[i]!, raw.buySlots, raw.sellSlots, raw.spreads, start, end)) {
          hydratedTokens++;
        }
      }
      return { handled: true, hydratedTokens };
    }
    if (typeof raw.warmedTokens === "number" && Number.isFinite(raw.warmedTokens) && raw.warmedTokens >= 0) {
      return { handled: true, hydratedTokens: Math.trunc(raw.warmedTokens) };
    }
    return { handled: false, hydratedTokens: 0 };
  }

  /**
   * Precompute endpoint spreads for the highest-degree tokens of the current
   * pricing generation (the block path, off the per-victim path). Uses cached
   * degree order from `rebuild()`, delegates to Rust `JointGraphSession` when
   * wired, and yields between tokens and edge chunks when falling back to JS.
   */
  async prewarmEndpointSignals(maxTokens = 8): Promise<number> {
    const generation = this.sourceGeneration;
    const block = this.sourceBlock;
    const startSession = this.session;
    const startSlotRecycleRev = this.slotRecycleRevision;
    const hubLimit = Math.max(0, Math.trunc(maxTokens));
    this.liquidityHubs = this.sortedTokensByDegree.slice(0, Math.max(8, hubLimit));
    const hubs = this.sortedTokensByDegree.slice(0, hubLimit);
    let warmed = 0;
    this.prewarmInProgress = true;
    try {
      // Build the frozen base-graph closure table first (off-thread when async binding is present)
      // so both the closure fast path and `getClosureCorePools()` are immediately ready at block start.
      if (
        this.session &&
        (typeof this.session.buildFrozenClosureAsync === "function" ||
          typeof this.session.buildFrozenClosure === "function")
      ) {
        try {
          await this.buildFrozenClosureAsync({ allowProtocolRepeats: true, maxBaseHops: 3 });
        } catch {
          // Never fail endpoint prewarm if native closure build encounters an unexpected state.
        }
      }
      if (this.sourceGeneration !== generation || this.sourceBlock !== block) return warmed;

      const activeSession = this.session;
      const uncachedHubs = hubs.filter((t) => !this.endpointPairsCache.has(t));
      if (
        uncachedHubs.length > 0 &&
        activeSession &&
        activeSession === startSession &&
        (this.nativeEndpointPrewarmDelegate !== undefined ||
          typeof activeSession.prewarmEndpointSignalsAsync === "function" ||
          typeof activeSession.prewarmEndpointSignals === "function")
      ) {
        const hubIdsList: number[] = [];
        const mappedHubAddrs: string[] = [];
        for (const t of uncachedHubs) {
          const tid = this.tokenIdByAddr.get(t);
          if (tid !== undefined) {
            hubIdsList.push(tid);
            mappedHubAddrs.push(t);
          }
        }
        const fundingIdsList: number[] = [];
        for (const t of this.defaultFundingTokens) {
          const tid = this.tokenIdByAddr.get(t);
          if (tid !== undefined) fundingIdsList.push(tid);
        }
        if (hubIdsList.length > 0) {
          const hubTokenIds = Uint32Array.from(hubIdsList);
          const fundingTokenIds = Uint32Array.from(fundingIdsList);
          try {
            let nativeRes: NativePrewarmEndpointSignalsResult | number | null | undefined;
            if (this.nativeEndpointPrewarmDelegate !== undefined) {
              nativeRes = await this.nativeEndpointPrewarmDelegate({
                session: activeSession,
                hubTokenIds,
                hubTokens: Object.freeze(mappedHubAddrs),
                fundingTokenIds,
                maxPairsPerToken: ENDPOINT_PAIRS_CACHE_LIMIT,
                generation,
                sourceBlock: block,
              });
            } else if (typeof activeSession.prewarmEndpointSignalsAsync === "function") {
              nativeRes = await activeSession.prewarmEndpointSignalsAsync({
                hubTokenIds,
                fundingTokenIds,
                maxPairsPerToken: ENDPOINT_PAIRS_CACHE_LIMIT,
              });
            } else if (typeof activeSession.prewarmEndpointSignals === "function") {
              nativeRes = activeSession.prewarmEndpointSignals({
                hubTokenIds,
                fundingTokenIds,
                maxPairsPerToken: ENDPOINT_PAIRS_CACHE_LIMIT,
              });
            }
            if (
              this.sourceGeneration !== generation ||
              this.sourceBlock !== block ||
              this.session !== startSession ||
              this.slotRecycleRevision !== startSlotRecycleRev
            ) {
              return warmed;
            }
            const hydrated = this.hydrateEndpointPairsFromNative(nativeRes);
            if (hydrated.handled) {
              warmed += hydrated.hydratedTokens;
              if (
                typeof nativeRes === "number" ||
                (nativeRes !== null &&
                  typeof nativeRes === "object" &&
                  nativeRes.tokens === undefined &&
                  nativeRes.tokenIds === undefined &&
                  nativeRes.warmedTokens !== undefined)
              ) {
                return warmed;
              }
            }
          } catch {
            // Fall through cleanly to chunked JS endpoint prewarm on native hook error.
          }
        }
      }

      for (const t of hubs) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (this.sourceGeneration !== generation || this.sourceBlock !== block) break;
        if (!this.endpointPairsCache.has(t)) {
          if (await this.warmEndpointPairsAsync(t, generation, block)) {
            warmed++;
          }
        }
      }
      return warmed;
    } finally {
      this.prewarmInProgress = false;
    }
  }

  /** Lowest buy price (side "buy") or highest sell price (side "sell") on `token`. */
  private bestOfferFloat(side: "buy" | "sell", token: string): number {
    const cache = side === "buy" ? this.bestBuyFloatCache : this.bestSellFloatCache;
    const cached = cache.get(token);
    if (cached !== undefined) return cached;
    const book = (side === "buy" ? this.buyOffersByToken : this.sellOffersByToken).get(token);
    let best = side === "buy" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
    if (book) {
      for (const o of book.values()) {
        const f = o.priceFloat;
        if (!(f > 0) || !Number.isFinite(f)) {
          best = side === "buy" ? 0 : Number.POSITIVE_INFINITY;
          break;
        }
        if (side === "buy" ? f < best : f > best) best = f;
      }
    }
    cache.set(token, best);
    return best;
  }

  private sessionOptions(): Record<string, unknown> {
    return {
      signalBuys: new Uint32Array(0),
      signalSells: new Uint32Array(0),
      fundingTokens: Uint32Array.of(this.tokenIdByAddr.get(WETH_LOWER)!),
      fundingEmpty: false,
      minSpreadBps: 0,
      maxHops: 4,
      allowRepeatedPools: false,
      allowRepeatedTokens: false,
      prefixPruningEnabled: true,
      maxPrefixDrawdownBps: 0,
      hopTokensPerStep: this.hopTokensPerStep,
      deadlineAtMs: Number.POSITIVE_INFINITY,
      threads: 1,
      memoryLimitBytes: 256 * 1024 * 1024,
    };
  }

  /**
   * Allocates dormant Rust slots (`slot_active = true, has_value = 0`) for base-unquoted
   * conversion edges (e.g. same-block oracle PropAMM pools) so lock-free `enumerateWithPostVictimOverlay`
   * can wake them up (`has_value = 1`) without rebuilding the base graph or touching base DFS offers.
   */
  ensureStandbySlots(
    edgeIds: readonly string[],
    options?: { readonly registerClosureHubs?: boolean; readonly priorityClosureHubs?: boolean },
  ): number {
    const registerHubs = options?.registerClosureHubs !== false;
    const explicitRegisterHubs = options?.registerClosureHubs === true;
    const priorityHubs = options?.priorityClosureHubs === true;
    for (const eid of edgeIds) {
      if (!this.publicQuotes.has(eid) && this.edgesById.get(eid)?.conversion) {
        this.requestedStandbyEdgeIds.add(eid);
        if (priorityHubs || explicitRegisterHubs) {
          this.closureHubExcludedStandbyEdgeIds.delete(eid);
        } else if (options?.registerClosureHubs === false) {
          this.closureHubExcludedStandbyEdgeIds.add(eid);
        }
      }
    }
    return this.updateStandbySlots(edgeIds, [], { registerHubs, explicitRegisterHubs, priorityHubs });
  }

  private updateStandbySlots(
    edgeIds: readonly string[],
    retired: readonly number[],
    hubOpts?: {
      readonly registerHubs?: boolean;
      readonly explicitRegisterHubs?: boolean;
      readonly priorityHubs?: boolean;
    },
  ): number {
    if (!this.session || (!edgeIds.length && !retired.length)) return 0;
    const registerHubs = hubOpts?.registerHubs !== false;
    const explicitRegisterHubs = hubOpts?.explicitRegisterHubs === true;
    const priorityHubs = hubOpts?.priorityHubs === true;
    const toAllocate: string[] = [];
    const seen = new Set<string>();
    let hubRegistryMutated = false;
    for (const edgeId of edgeIds) {
      const allowAutoRegister =
        registerHubs && (explicitRegisterHubs || !this.closureHubExcludedStandbyEdgeIds.has(edgeId));
      if (!priorityHubs && this.standbyEdgeIds.has(edgeId) && this.slotByEdgeId.has(edgeId)) {
        if (!allowAutoRegister) continue;
        const fastEdge = this.edgesById.get(edgeId);
        if (
          fastEdge &&
          this.registeredClosureHubTokens.has(fastEdge.tokenIn) &&
          this.registeredClosureHubTokens.has(fastEdge.tokenOut)
        ) {
          continue;
        }
      }
      if (seen.has(edgeId)) continue;
      seen.add(edgeId);
      const edge = this.edgesById.get(edgeId);
      if (!edge || !edge.conversion || !this.isNativeRoutableEdge(edgeId)) continue;
      this.standbyEdgeIds.add(edgeId);
      if (priorityHubs) {
        if (this.touchPriorityClosureHubToken(edge.tokenIn)) hubRegistryMutated = true;
        if (this.touchPriorityClosureHubToken(edge.tokenOut)) hubRegistryMutated = true;
      } else if (allowAutoRegister) {
        if (!this.registeredClosureHubTokens.has(edge.tokenIn)) {
          this.registeredClosureHubTokens.add(edge.tokenIn);
          hubRegistryMutated = true;
        }
        if (!this.registeredClosureHubTokens.has(edge.tokenOut)) {
          this.registeredClosureHubTokens.add(edge.tokenOut);
          hubRegistryMutated = true;
        }
      }
      if (!this.slotByEdgeId.has(edgeId)) {
        toAllocate.push(edgeId);
      }
    }
    if (hubRegistryMutated) this.closureHubRegistryRevision++;
    if (!toAllocate.length && !retired.length) return 0;

    const prevTokenCount = this.tokenNames.length;
    const m = toAllocate.length;
    const indices = new Uint32Array(m);
    const fromArr = new Uint32Array(m);
    const toArr = new Uint32Array(m);
    const poolArr = new Uint32Array(m);
    const extraResourceOffsets = new Uint32Array(m + 1);
    const extraResourcePoolsList: number[] = [];
    const hasValArr = new Uint8Array(m);
    const isProtocolArr = new Uint8Array(m);
    const valFloatArr = new Float64Array(m);
    const quoteFloatArr = new Float64Array(m);
    const valueOnlyArr = new Uint8Array(m);
    const slotOrdersArr = new Float64Array(m);
    const offsets = new Uint32Array(m * 4 + 1);
    const words: number[] = [];

    let recycledAnySlot = false;
    for (let i = 0; i < m; i++) {
      this.cachedSlotSnapshot = undefined;
      const edgeId = toAllocate[i]!;
      const edge = this.edgesById.get(edgeId)!;
      // When `retired.length === 0` (pure `ensureStandbySlots`), always append at the tail so
      // no retired slot ID is ever recycled mid-block while async overlay enumerations are running.
      let slot: number;
      if (retired.length > 0 && this.freeSlots.length > 0) {
        slot = this.freeSlots.pop()!;
        recycledAnySlot = true;
      } else {
        slot = this.edgeIdBySlot.length;
      }
      this.slotByEdgeId.set(edgeId, slot);
      if (slot === this.edgeIdBySlot.length) {
        this.edgeIdBySlot.push(edgeId);
        this.slotOrder.push((this.slotOrder.length + 1) * SLOT_ORDER_STEP);
      } else {
        this.edgeIdBySlot[slot] = edgeId;
      }
      indices[i] = slot;
      fromArr[i] = this.getOrAddTokenId(edge.tokenIn);
      toArr[i] = this.getOrAddTokenId(edge.tokenOut);
      // Each public order has its own slot. Intern the native conflict ID by slot
      // so a long-running order book cannot grow the pool dictionary on every fill.
      const { primaryPoolId, extraPoolIds } = this.publicQuotes.has(edgeId)
        ? { primaryPoolId: this.getOrAddPoolId(`public-overlay-slot:${slot}`), extraPoolIds: [] }
        : this.resolveEdgePoolIds(edge);
      poolArr[i] = primaryPoolId;
      extraResourceOffsets[i] = extraResourcePoolsList.length;
      for (const ep of extraPoolIds) extraResourcePoolsList.push(ep);
      hasValArr[i] = 0;
      isProtocolArr[i] = edge.tokenEdge.slotKind === "protocol" ? 1 : 0;
      valFloatArr[i] = 1.0;
      quoteFloatArr[i] = 1.0;
      valueOnlyArr[i] = 0;
      slotOrdersArr[i] = this.slotOrder[slot]!;
      const base = i * 4;
      offsets[base] = words.length;
      pushBigUintWords(words, 1n);
      offsets[base + 1] = words.length;
      pushBigUintWords(words, 1n);
      offsets[base + 2] = words.length;
      offsets[base + 3] = words.length;
      offsets[base + 4] = words.length;
    }
    extraResourceOffsets[m] = extraResourcePoolsList.length;
    offsets[m * 4] = words.length;
    const removed = retired.filter(slot => this.edgeIdBySlot[slot] === undefined);
    if (removed.length > 0 || recycledAnySlot) {
      this.slotRecycleRevision++;
    }
    const standbyPayload: Record<string, unknown> = {
      ...(removed.length ? { removedIndices: Uint32Array.from(removed) } : {}),
      indices,
      from: fromArr,
      to: toArr,
      pool: poolArr,
      extraResourceOffsets,
      extraResourcePools: Uint32Array.from(extraResourcePoolsList),
      isProtocol: isProtocolArr,
      hasValue: hasValArr,
      valFloat: valFloatArr,
      quoteFloat: quoteFloatArr,
      bigintWords: Uint32Array.from(words),
      bigintOffsets: offsets,
      newTokenNames: this.tokenNames.slice(prevTokenCount),
      poolsLen: Math.max(1, this.poolIdByInstance.size),
      ...this.sessionOptions(),
      valueOnly: valueOnlyArr,
      slotOrders: slotOrdersArr,
      slotsLen: this.edgeIdBySlot.length,
    };
    const mutatedBase = this.runUpdateSlots(this.session, standbyPayload);
    if (this.stagingSession) {
      this.queueStagingOp((s) => {
        this.runUpdateSlots(s, standbyPayload);
      });
    }
    if ((m > 0 || removed.length > 0) && mutatedBase) {
      // Only invalidate JS closure cache when the session mutated valued base edges or used legacy
      // `updateAndEnumerate` (which clears Rust `frozen_closure = None`). Pure dormant `hasValue = 0`
      // `updateSlots` preserves Rust `frozen_closure` and `base_revision` without mid-block `closureFb=1`.
      this.invalidateClosureCache();
    }
    return m;
  }

  private initializeRustSessionAndOffers(): void {
    this.getOrAddTokenId(WETH_LOWER);
    const activeIds: string[] = [];
    for (const [edgeId, edge] of this.edgesById) {
      if (
        edge.conversion &&
        this.isNativeRoutableEdge(edgeId) &&
        (this.quotesById.has(edgeId) || this.standbyEdgeIds.has(edgeId))
      ) {
        activeIds.push(edgeId);
      }
    }
    const n = activeIds.length;
    this.cachedSlotSnapshot = undefined;
    const fromArr = new Uint32Array(n);
    const toArr = new Uint32Array(n);
    const poolArr = new Uint32Array(n);
    const extraResourceOffsets = new Uint32Array(n + 1);
    const extraResourcePoolsList: number[] = [];
    const hasValArr = new Uint8Array(n);
    const isProtocolArr = new Uint8Array(n);
    const valFloatArr = new Float64Array(n);
    const quoteFloatArr = new Float64Array(n);
    const offsets = new Uint32Array(n * 4 + 1);
    const words = new BigUintWordWriter(n * 10);
    const markFloatCache = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      const edgeId = activeIds[i]!;
      const edge = this.edgesById.get(edgeId)!;
      const q = this.quotesById.get(edgeId);
      this.slotByEdgeId.set(edgeId, i);
      this.edgeIdBySlot.push(edgeId);
      this.slotOrder.push((i + 1) * SLOT_ORDER_STEP);
      fromArr[i] = this.getOrAddTokenId(edge.tokenIn);
      toArr[i] = this.getOrAddTokenId(edge.tokenOut);
      const { primaryPoolId, extraPoolIds } = this.resolveEdgePoolIds(edge);
      poolArr[i] = primaryPoolId;
      extraResourceOffsets[i] = extraResourcePoolsList.length;
      for (const ep of extraPoolIds) extraResourcePoolsList.push(ep);
      isProtocolArr[i] = edge.tokenEdge.slotKind === "protocol" ? 1 : 0;
      const base = i * 4;
      if (q) {
        const v = this.computeValuation(edge, q.amountIn, q.amountOut, undefined, markFloatCache);
        this.quoteFloatById.set(edgeId, v.quoteFloat);
        hasValArr[i] = v.hasValue ? 1 : 0;
        valFloatArr[i] = v.valFloat;
        quoteFloatArr[i] = v.quoteFloat;
        offsets[base] = words.length;
        words.push(q.amountOut);
        offsets[base + 1] = words.length;
        words.push(q.amountIn);
        offsets[base + 2] = words.length;
        if (v.hasValue) {
          words.push(v.valNum);
          offsets[base + 3] = words.length;
          words.push(v.valDen);
        } else {
          offsets[base + 3] = words.length;
        }
        offsets[base + 4] = words.length;
        this.upsertOffersForSlot(
          i,
          edge,
          q.amountIn,
          q.amountOut,
          v.mIn,
          v.mOut,
          v.quoteFloat,
          v.mInFloat,
          v.mOutFloat,
          true,
          true,
        );
      } else {
        hasValArr[i] = 0;
        valFloatArr[i] = 1.0;
        quoteFloatArr[i] = 1.0;
        offsets[base] = words.length;
        words.push(1n);
        offsets[base + 1] = words.length;
        words.push(1n);
        offsets[base + 2] = words.length;
        offsets[base + 3] = words.length;
        offsets[base + 4] = words.length;
      }
    }
    extraResourceOffsets[n] = extraResourcePoolsList.length;
    offsets[n * 4] = words.length;
    const resetPayload: Record<string, unknown> = {
      from: fromArr,
      to: toArr,
      pool: poolArr,
      extraResourceOffsets,
      extraResourcePools: Uint32Array.from(extraResourcePoolsList),
      isProtocol: isProtocolArr,
      hasValue: hasValArr,
      valFloat: valFloatArr,
      quoteFloat: quoteFloatArr,
      bigintWords: words.finish(),
      bigintOffsets: offsets,
      tokenNames: [...this.tokenNames],
      poolsLen: Math.max(1, this.poolIdByInstance.size),
      ...this.sessionOptions(),
    };
    this.runResetSlots(this.session!, resetPayload);
    if (this.stagingSession) {
      this.runResetSlots(this.stagingSession, resetPayload);
    }
  }

  private applyChanges(changes: ReadonlyArray<{ edgeId: string; quote: BackrunEdgeQuote | undefined }>): {
    applied: number; removed: number;
  } {
    const rateChanges = new Map<string, RawTokenRate | undefined>();
    const removedSlots: number[] = [];
    const updatedEdgeIds = new Set<string>();
    const demotedStandbyEdgeIds = new Set<string>();
    let applied = 0;
    let removed = 0;
    for (const { edgeId, quote } of changes) {
      const edge = this.edgesById.get(edgeId);
      if (!edge || !edge.conversion) continue;
      const routableSlot = this.isNativeRoutableEdge(edgeId);
      const previous = this.quotesById.get(edgeId);
      if (quote === undefined) {
        if (this.quotesById.delete(edgeId)) {
          this.quoteFloatById.delete(edgeId);
          if (previous?.historical) this.historicalQuoteCount--;
          rateChanges.set(edgeId, undefined);
          if (routableSlot || this.slotByEdgeId.has(edgeId)) {
            this.removeOffers(edge);
            const slot = this.slotByEdgeId.get(edgeId);
            if (slot !== undefined) {
              if (this.standbyEdgeIds.has(edgeId) && routableSlot) {
                demotedStandbyEdgeIds.add(edgeId);
              } else {
                removedSlots.push(slot);
                this.slotByEdgeId.delete(edgeId);
                this.edgeIdBySlot[slot] = undefined;
                this.cachedSlotSnapshot = undefined;
                this.freeSlots.push(slot);
              }
            }
            updatedEdgeIds.delete(edgeId);
          }
          removed++;
        }
        continue;
      }
      if (quote.amountIn <= 0n || quote.amountOut <= 0n) continue;
      this.quotesById.set(edgeId, quote);
      this.historicalQuoteCount += Number(!!quote.historical) - Number(!!previous?.historical);
      // A provenance-only change must not churn Rust slots, token marks or offer caches.
      if (previous?.amountIn === quote.amountIn && previous.amountOut === quote.amountOut) continue;
      this.quoteFloatById.set(edgeId, fastPositiveRatioFloat(quote.amountOut, quote.amountIn));
      rateChanges.set(edgeId, { num: quote.amountOut, den: quote.amountIn });
      if (routableSlot) {
        demotedStandbyEdgeIds.delete(edgeId);
        updatedEdgeIds.add(edgeId);
      }
      applied++;
    }
    if (rateChanges.size === 0) return { applied: 0, removed: 0 };
    this.valuationPathCache.clear();

    const refUpdate = this.refIndex!.update(rateChanges, "dependencies");
    const changedTokens = refUpdate.changedTokens;
    const valueOnlyEdgeIds = new Set<string>();
    const hasDemoted = demotedStandbyEdgeIds.size > 0;
    // Scan incident topology arrays (not just current offer books) so edges
    // whose endpoint tokens lost marks earlier and later regain marks (e.g.
    // bridge deletion + restoration) are re-valued in both JS offer books and Rust.
    for (const tok of changedTokens) {
      const outgoing = this.outgoingEdgesByToken.get(tok);
      if (outgoing) {
        for (let i = 0; i < outgoing.length; i++) {
          const eid = outgoing[i]!;
          if (
            !updatedEdgeIds.has(eid) &&
            (!hasDemoted || !demotedStandbyEdgeIds.has(eid)) &&
            this.slotByEdgeId.has(eid) &&
            this.quotesById.has(eid)
          ) {
            valueOnlyEdgeIds.add(eid);
          }
        }
      }
      const incoming = this.incomingEdgesByToken.get(tok);
      if (incoming) {
        for (let i = 0; i < incoming.length; i++) {
          const eid = incoming[i]!;
          if (
            !updatedEdgeIds.has(eid) &&
            (!hasDemoted || !demotedStandbyEdgeIds.has(eid)) &&
            this.slotByEdgeId.has(eid) &&
            this.quotesById.has(eid)
          ) {
            valueOnlyEdgeIds.add(eid);
          }
        }
      }
    }

    const updatedCount = updatedEdgeIds.size;
    const valOnlyEnd = updatedCount + valueOnlyEdgeIds.size;
    const m = valOnlyEnd + demotedStandbyEdgeIds.size;
    if (m === 0 && removedSlots.length === 0) {
      return { applied, removed };
    }
    const allDeltaIds = new Array<string>(m);
    let writeIdx = 0;
    for (const eid of updatedEdgeIds) allDeltaIds[writeIdx++] = eid;
    for (const eid of valueOnlyEdgeIds) allDeltaIds[writeIdx++] = eid;
    for (const eid of demotedStandbyEdgeIds) allDeltaIds[writeIdx++] = eid;
    this.endpointPairsCache.clear();
    this.cachedSlotSnapshot = undefined;
    this.invalidateClosureCache();

    const prevTokenCount = this.tokenNames.length;
    const indices = new Uint32Array(m);
    const fromArr = new Uint32Array(m);
    const toArr = new Uint32Array(m);
    const poolArr = new Uint32Array(m);
    const extraResourceOffsets = new Uint32Array(m + 1);
    const extraResourcePoolsList: number[] = [];
    const hasValArr = new Uint8Array(m);
    const isProtocolArr = new Uint8Array(m);
    const valFloatArr = new Float64Array(m);
    const quoteFloatArr = new Float64Array(m);
    const valueOnlyArr = new Uint8Array(m);
    const slotOrdersArr = new Float64Array(m);
    const offsets = new Uint32Array(m * 4 + 1);
    const words = new BigUintWordWriter(m * 10);
    const markFloatCache = new Map<string, number>();
    let recycledAnySlot = false;
    for (let i = 0; i < m; i++) {
      const edgeId = allDeltaIds[i]!;
      const edge = this.edgesById.get(edgeId)!;
      const isValOnly = i >= updatedCount && i < valOnlyEnd;
      const isDemotedStandby = i >= valOnlyEnd;
      const q = isDemotedStandby ? undefined : this.quotesById.get(edgeId);
      let slot = this.slotByEdgeId.get(edgeId);
      if (slot === undefined) {
        if (this.freeSlots.length > 0) {
          slot = this.freeSlots.pop()!;
          recycledAnySlot = true;
        } else {
          slot = this.edgeIdBySlot.length;
        }
        this.slotByEdgeId.set(edgeId, slot);
        if (slot === this.edgeIdBySlot.length) {
          this.edgeIdBySlot.push(edgeId);
          this.slotOrder.push((this.slotOrder.length + 1) * SLOT_ORDER_STEP);
        } else {
          this.edgeIdBySlot[slot] = edgeId;
        }
      }
      indices[i] = slot;
      extraResourceOffsets[i] = extraResourcePoolsList.length;
      if (!isValOnly) {
        fromArr[i] = this.getOrAddTokenId(edge.tokenIn);
        toArr[i] = this.getOrAddTokenId(edge.tokenOut);
        const { primaryPoolId, extraPoolIds } = this.resolveEdgePoolIds(edge);
        poolArr[i] = primaryPoolId;
        for (const ep of extraPoolIds) extraResourcePoolsList.push(ep);
        isProtocolArr[i] = edge.tokenEdge.slotKind === "protocol" ? 1 : 0;
        slotOrdersArr[i] = this.slotOrder[slot]!;
      }
      valueOnlyArr[i] = isValOnly ? 1 : 0;
      const base = i * 4;
      if (q) {
        const cachedQf = this.quoteFloatById.get(edgeId);
        const v = this.computeValuation(edge, q.amountIn, q.amountOut, undefined, markFloatCache, cachedQf);
        if (cachedQf === undefined) this.quoteFloatById.set(edgeId, v.quoteFloat);
        hasValArr[i] = v.hasValue ? 1 : 0;
        valFloatArr[i] = v.valFloat;
        quoteFloatArr[i] = v.quoteFloat;
        offsets[base] = words.length;
        if (!isValOnly) words.push(q.amountOut);
        offsets[base + 1] = words.length;
        if (!isValOnly) words.push(q.amountIn);
        offsets[base + 2] = words.length;
        if (v.hasValue) {
          words.push(v.valNum);
          offsets[base + 3] = words.length;
          words.push(v.valDen);
        } else {
          offsets[base + 3] = words.length;
        }
        offsets[base + 4] = words.length;
        this.upsertOffersForSlot(
          slot,
          edge,
          q.amountIn,
          q.amountOut,
          v.mIn,
          v.mOut,
          v.quoteFloat,
          v.mInFloat,
          v.mOutFloat,
          !isValOnly || changedTokens.has(edge.tokenIn),
          !isValOnly || changedTokens.has(edge.tokenOut),
        );
      } else {
        hasValArr[i] = 0;
        valFloatArr[i] = 1.0;
        quoteFloatArr[i] = 1.0;
        offsets[base] = words.length;
        words.push(1n);
        offsets[base + 1] = words.length;
        words.push(1n);
        offsets[base + 2] = words.length;
        offsets[base + 3] = words.length;
        offsets[base + 4] = words.length;
      }
    }
    extraResourceOffsets[m] = extraResourcePoolsList.length;
    offsets[m * 4] = words.length;
    if (removedSlots.length > 0 || recycledAnySlot) {
      this.slotRecycleRevision++;
    }
    const deltaPayload: Record<string, unknown> = {
      indices,
      from: fromArr,
      to: toArr,
      pool: poolArr,
      extraResourceOffsets,
      extraResourcePools: Uint32Array.from(extraResourcePoolsList),
      isProtocol: isProtocolArr,
      hasValue: hasValArr,
      valFloat: valFloatArr,
      quoteFloat: quoteFloatArr,
      bigintWords: words.finish(),
      bigintOffsets: offsets,
      newTokenNames: this.tokenNames.slice(prevTokenCount),
      poolsLen: Math.max(1, this.poolIdByInstance.size),
      ...this.sessionOptions(),
      ...(removedSlots.length > 0 ? { removedIndices: Uint32Array.from(removedSlots) } : {}),
      valueOnly: valueOnlyArr,
      slotOrders: slotOrdersArr,
      slotsLen: this.edgeIdBySlot.length,
    };
    this.applyBaseDeltaSlots(deltaPayload);
    return { applied, removed };
  }

  private topOffersBucket(
    side: "buy" | "sell",
    token: string,
    fundingSet: ReadonlySet<string>,
    useDefaultCache: boolean,
  ): { readonly direct: readonly Offer[]; readonly general: readonly Offer[] } {
    const cache = side === "buy" ? this.topBuyOffersCache : this.topSellOffersCache;
    if (useDefaultCache) {
      const cached = cache.get(token);
      if (cached) return cached;
    }
    const book = (side === "buy" ? this.buyOffersByToken : this.sellOffersByToken).get(token);
    if (!book || book.size === 0) {
      const empty = { direct: [], general: [] };
      if (useDefaultCache) cache.set(token, empty);
      return empty;
    }
    // Buy offers on `token` are edges X->token (lower price is better, the open end is X);
    // sell offers are edges token->Y (higher price is better, the open end is Y).
    const directAll: Offer[] = [];
    const generalAll: Offer[] = [];
    for (const o of book.values()) {
      const e = this.edgesById.get(o.edgeId);
      const openEnd = side === "buy" ? e?.tokenIn : e?.tokenOut;
      if (openEnd !== undefined && fundingSet.has(openEnd)) directAll.push(o);
      else generalAll.push(o);
    }
    const order = side === "buy"
      ? (x: Offer, y: Offer) => compareOfferPrice(x, y)
      : (x: Offer, y: Offer) => compareOfferPrice(y, x);
    directAll.sort(order);
    generalAll.sort(order);
    const direct = directAll.slice(0, 32);
    const general: Offer[] = [];
    const perNeighbor = new Map<string, number>();
    for (const o of generalAll) {
      if (general.length >= 48) break;
      const e = this.edgesById.get(o.edgeId);
      const neighbor = (side === "buy" ? e?.tokenIn : e?.tokenOut) ?? "";
      const cnt = perNeighbor.get(neighbor) ?? 0;
      if (cnt >= 3) continue;
      perNeighbor.set(neighbor, cnt + 1);
      general.push(o);
    }
    const bucket = { direct, general };
    if (useDefaultCache) cache.set(token, bucket);
    return bucket;
  }

  private sharesPhysicalResource(a: string, b: string): boolean {
    const ea = this.edgesById.get(a);
    const eb = this.edgesById.get(b);
    if (!ea || !eb) return false;
    if (ea.instanceKey === eb.instanceKey) return true;
    for (const r of ea.resources) if (eb.resources.includes(r)) return true;
    return false;
  }

  private sharesResource(a: string, b: string): boolean {
    const ea = this.edgesById.get(a);
    const eb = this.edgesById.get(b);
    if (!ea || !eb) return false;
    if (ea.conflictKey === eb.conflictKey) return true;
    for (const r of ea.conflictResources) if (eb.conflictResources.includes(r)) return true;
    return false;
  }

  private cycleHasResourceCollision(edgeIds: readonly string[]): boolean {
    const seen = new Set<string>();
    for (const id of edgeIds) {
      const e = this.edgesById.get(id);
      if (!e) return true;
      for (const r of e.conflictResources) {
        if (seen.has(r)) return true;
      }
      for (const r of e.conflictResources) seen.add(r);
    }
    return false;
  }

  /**
   * Lock-free read-only post-victim enumeration through Rust `enumerate_with_overlay`.
   *
   * Seeds:
   *  1. Victim-local pairs: every overlaid edge paired against the opposite offer
   *     book on its tokens (including non-improved edges, so an existing spread that
   *     closes through the victim pool is kept).
   *  2. Endpoint pairs: existing current-N positive spreads whose open ends touch a
   *     victim token, so a 3-4 hop cycle whose inversion sits away from the victim
   *     edge can still close through it.
   * Output always traverses at least one overlaid edge unless disabled, so a cycle
   * that does not depend on the victim is never returned to the backrun stage.
   */
  private closureCoversOverlayTokens(
    overlayHubTokens: readonly string[],
    allowProtocolRepeats: boolean,
    neededBaseHops: number,
  ): boolean {
    if (!this.session || this.closureBuiltSession !== this.session) return false;
    if (this.closureBuiltRevision !== this.closureBaseRevision) return false;
    if (allowProtocolRepeats && !this.closureBuiltAllowProtocolRepeats) return false;
    if (this.closureBuiltMaxBaseHops < neededBaseHops) return false;
    for (const tok of overlayHubTokens) {
      const tid = this.tokenIdByAddr.get(tok.toLowerCase());
      if (tid !== undefined && !this.closureBuiltHubTokenIds.has(tid)) return false;
    }
    return true;
  }

  /**
   * Non-blocking O(hubs) readiness check: returns true iff a built frozen closure matching the
   * active `(session, closureBaseRevision, overlayHubTokens, allowProtocolRepeats, maxHops)` is
   * already resident and ready to query with 0ms build wait.
   */
  hasReadyClosure(
    overlayHubTokens: readonly string[],
    allowProtocolRepeats = true,
    maxHops = 4,
  ): boolean {
    if (!this.session) return false;
    const neededBaseHops = Math.max(1, Math.min(5, Math.trunc(maxHops) - 1));
    return this.closureCoversOverlayTokens(overlayHubTokens, allowProtocolRepeats, neededBaseHops);
  }

  private triggerBackgroundClosureBuild(
    overlayHubTokens: readonly string[],
    allowProtocolRepeats: boolean,
    maxHops: number,
  ): void {
    const startSession = this.session;
    if (!startSession) return;
    if (typeof startSession.buildFrozenClosureAsync === "function") {
      void this.ensureClosureReadyAsync(overlayHubTokens, allowProtocolRepeats, maxHops).catch(() => {});
    } else if (typeof startSession.buildFrozenClosure === "function") {
      const startRev = this.closureBaseRevision;
      setImmediate(() => {
        if (this.session !== startSession || this.closureBaseRevision !== startRev) return;
        this.ensureClosureReadySync(overlayHubTokens, allowProtocolRepeats, maxHops);
      });
    }
  }

  private ensureClosureReadySync(
    overlayHubTokens: readonly string[],
    allowProtocolRepeats: boolean,
    maxHops: number,
  ): void {
    const neededBaseHops = Math.max(1, Math.min(5, Math.trunc(maxHops) - 1));
    if (this.closureCoversOverlayTokens(overlayHubTokens, allowProtocolRepeats, neededBaseHops)) return;
    if (typeof this.session?.buildFrozenClosure === "function") {
      const sameBuiltRev =
        this.closureBuiltSession === this.session && this.closureBuiltRevision === this.closureBaseRevision;
      this.buildFrozenClosure({
        extraHubTokens: overlayHubTokens,
        allowProtocolRepeats: allowProtocolRepeats || (sameBuiltRev && this.closureBuiltAllowProtocolRepeats),
        maxBaseHops: Math.max(neededBaseHops, sameBuiltRev ? this.closureBuiltMaxBaseHops : 0),
      });
    }
  }

  private async ensureClosureReadyAsync(
    overlayHubTokens: readonly string[],
    allowProtocolRepeats: boolean,
    maxHops: number,
  ): Promise<void> {
    const neededBaseHops = Math.max(1, Math.min(5, Math.trunc(maxHops) - 1));
    if (this.closureCoversOverlayTokens(overlayHubTokens, allowProtocolRepeats, neededBaseHops)) return;
    if (
      typeof this.session?.buildFrozenClosureAsync === "function" ||
      typeof this.session?.buildFrozenClosure === "function"
    ) {
      const sameBuiltRev =
        this.closureBuiltSession === this.session && this.closureBuiltRevision === this.closureBaseRevision;
      await this.buildFrozenClosureAsync({
        extraHubTokens: overlayHubTokens,
        allowProtocolRepeats: allowProtocolRepeats || (sameBuiltRev && this.closureBuiltAllowProtocolRepeats),
        maxBaseHops: Math.max(neededBaseHops, sameBuiltRev ? this.closureBuiltMaxBaseHops : 0),
      });
    }
  }

  enumerateWithPostVictimOverlay(
    updates: readonly BackrunPostVictimEdgeQuote[],
    options: OverlayEnumerateOptions = {},
  ): OverlayEnumerateResult {
    const prepared = this.prepareOverlayEnumerate(updates, options, false);
    if ("early" in prepared) return this.emitEnumerateResult(prepared.early);
    const startSession = this.session;
    const collected = this.createOverlayCycleCollector(prepared, this.edgeIdBySlot, startSession);
    if (prepared.mode === "closure" && typeof this.session!.enumerateWithFrozenClosure === "function") {
      const maxHops = Number(prepared.rustInput.maxHops ?? 4);
      let closureWaitMs = 0;
      if (!this.hasReadyClosure(prepared.overlayHubTokens, prepared.allowProtocolRepeats, maxHops)) {
        const tWait = performance.now();
        this.ensureClosureReadySync(prepared.overlayHubTokens, prepared.allowProtocolRepeats, maxHops);
        closureWaitMs = performance.now() - tWait;
      }
      if (options.strictDeadline && Date.now() >= Number(prepared.rustInput.deadlineAtMs ?? Number.POSITIVE_INFINITY)) {
        return this.emitEnumerateResult(collected.finalize(0, true, closureWaitMs, false));
      }
      const tRust = performance.now();
      this.session!.enumerateWithFrozenClosure(prepared.rustInput, collected.onCycle);
      return this.emitEnumerateResult(collected.finalize(performance.now() - tRust, true, closureWaitMs, false));
    }
    if (options.strictDeadline && Date.now() >= Number(prepared.rustInput.deadlineAtMs ?? Number.POSITIVE_INFINITY)) {
      return this.emitEnumerateResult(collected.finalize(0, false, 0, prepared.closureFallbackNonBlocking));
    }
    const tRust = performance.now();
    this.session!.enumerateWithOverlay(prepared.rustInput, collected.onCycle);
    return this.emitEnumerateResult(
      collected.finalize(performance.now() - tRust, false, 0, prepared.closureFallbackNonBlocking),
    );
  }

  /**
   * Non-blocking variant of `enumerateWithPostVictimOverlay`: runs native Frozen Base-Graph
   * Closure (`enumerateWithFrozenClosureAsync`) when available and eligible, or falls back
   * gracefully to Rust joint-DFS (`enumerateWithOverlayAsync` / `enumerateWithOverlay`) on a
   * libuv worker thread with 0ms Node.js main-thread blocking.
   */
  private getSlotSnapshot(): readonly (string | undefined)[] {
    if (this.cachedSlotSnapshot === undefined) {
      this.cachedSlotSnapshot = [...this.edgeIdBySlot];
    }
    return this.cachedSlotSnapshot;
  }

  async enumerateWithPostVictimOverlayAsync(
    updates: readonly BackrunPostVictimEdgeQuote[],
    options: OverlayEnumerateOptions = {},
  ): Promise<OverlayEnumerateResult> {
    const prepared = this.prepareOverlayEnumerate(updates, options, true);
    if ("early" in prepared) return this.emitEnumerateResult(prepared.early);
    const startSession = this.session;
    const startRev = this.closureBaseRevision;
    const startSlotRecycleRev = this.slotRecycleRevision;
    const slotSnapshot = this.getSlotSnapshot();
    const collected = this.createOverlayCycleCollector(prepared, slotSnapshot, startSession);
    if (
      prepared.mode === "closure" &&
      (typeof startSession!.enumerateWithFrozenClosureAsync === "function" ||
        typeof startSession!.enumerateWithFrozenClosure === "function")
    ) {
      const maxHops = Number(prepared.rustInput.maxHops ?? 4);
      let closureWaitMs = 0;
      if (!this.hasReadyClosure(prepared.overlayHubTokens, prepared.allowProtocolRepeats, maxHops)) {
        if (options.strictDeadline) {
          // Defensive non-blocking guard (normally handled before closure payload packing in
          // `prepareOverlayEnumerate` so Joint-DFS receives real seeded signals).
          this.triggerBackgroundClosureBuild(prepared.overlayHubTokens, prepared.allowProtocolRepeats, maxHops);
          const deadlineMs = Number(prepared.rustInput.deadlineAtMs ?? Number.POSITIVE_INFINITY);
          if (Date.now() >= deadlineMs) {
            return this.emitEnumerateResult(collected.finalize(0, false, 0, true));
          }
          const fallbackPrepared = this.prepareOverlayEnumerate(
            updates,
            { ...options, useFrozenClosure: false, deadlineAtMs: deadlineMs },
            true,
          );
          if ("early" in fallbackPrepared) {
            return this.emitEnumerateResult({
              ...fallbackPrepared.early,
              closureWaitMs: 0,
              closureFallbackNonBlocking: true,
            });
          }
          if (Date.now() >= Number(fallbackPrepared.rustInput.deadlineAtMs ?? Number.POSITIVE_INFINITY)) {
            return this.emitEnumerateResult(collected.finalize(0, false, 0, true));
          }
          const fbCollected = this.createOverlayCycleCollector(fallbackPrepared, this.getSlotSnapshot(), this.session);
          const tFbRust = performance.now();
          if (typeof startSession!.enumerateWithOverlayAsync === "function") {
            const asyncRes = await startSession!.enumerateWithOverlayAsync(fallbackPrepared.rustInput);
            if (this.session !== startSession) {
              return this.emitEnumerateResult(fbCollected.finalize(performance.now() - tFbRust, false, 0, true));
            }
            for (const cycle of asyncRes.cycles) {
              fbCollected.onCycle(cycle.indices, cycle.num, cycle.den);
            }
          } else {
            startSession!.enumerateWithOverlay(fallbackPrepared.rustInput, fbCollected.onCycle);
          }
          return this.emitEnumerateResult(fbCollected.finalize(performance.now() - tFbRust, false, 0, true));
        }
        const tWait = performance.now();
        await this.ensureClosureReadyAsync(
          prepared.overlayHubTokens,
          prepared.allowProtocolRepeats,
          maxHops,
        );
        closureWaitMs = performance.now() - tWait;
      }
      if (
        this.session !== startSession ||
        this.closureBaseRevision !== startRev ||
        this.slotRecycleRevision !== startSlotRecycleRev
      ) {
        // Base graph slots/session mutated while building closure; fail closed rather than feeding
        // stale `prepared.rustInput` slot indices into mutated Rust state.
        return this.emitEnumerateResult(collected.finalize(0, true, closureWaitMs, false));
      }
      if (options.strictDeadline && Date.now() >= Number(prepared.rustInput.deadlineAtMs ?? Number.POSITIVE_INFINITY)) {
        return this.emitEnumerateResult(collected.finalize(0, true, closureWaitMs, false));
      }
      const postBuildRustInput = options.strictDeadline
        ? prepared.rustInput
        : {
            ...prepared.rustInput,
            deadlineAtMs: Math.max(
              Number(prepared.rustInput.deadlineAtMs ?? 0),
              Date.now() + Math.max(10, options.minRustBudgetMs ?? 10),
            ),
          };
      const tRust = performance.now();
      if (typeof startSession!.enumerateWithFrozenClosureAsync === "function") {
        const asyncRes = await startSession!.enumerateWithFrozenClosureAsync(postBuildRustInput);
        if (this.session !== startSession) {
          return this.emitEnumerateResult(collected.finalize(performance.now() - tRust, true, closureWaitMs, false));
        }
        for (const cycle of asyncRes.cycles) {
          collected.onCycle(cycle.indices, cycle.num, cycle.den);
        }
      } else {
        startSession!.enumerateWithFrozenClosure!(postBuildRustInput, collected.onCycle);
      }
      return this.emitEnumerateResult(collected.finalize(performance.now() - tRust, true, closureWaitMs, false));
    }
    if (options.strictDeadline && Date.now() >= Number(prepared.rustInput.deadlineAtMs ?? Number.POSITIVE_INFINITY)) {
      return this.emitEnumerateResult(collected.finalize(0, false, 0, prepared.closureFallbackNonBlocking));
    }
    const tRust = performance.now();
    if (typeof startSession!.enumerateWithOverlayAsync === "function") {
      const asyncRes = await startSession!.enumerateWithOverlayAsync(prepared.rustInput);
      if (this.session !== startSession) {
        return this.emitEnumerateResult(
          collected.finalize(performance.now() - tRust, false, 0, prepared.closureFallbackNonBlocking),
        );
      }
      for (const cycle of asyncRes.cycles) {
        collected.onCycle(cycle.indices, cycle.num, cycle.den);
      }
    } else {
      startSession!.enumerateWithOverlay(prepared.rustInput, collected.onCycle);
    }
    return this.emitEnumerateResult(
      collected.finalize(performance.now() - tRust, false, 0, prepared.closureFallbackNonBlocking),
    );
  }

  private createOverlayCycleCollector(prepared: {
    readonly t0: number;
    readonly seedMs: number;
    readonly seedDetail: OverlayEnumerateResult["seedDetail"];
    readonly signalPairs: number;
    readonly endpointSignalPairs: number;
    readonly maxCandidates: number;
    readonly maxResultsCap: number;
    readonly allowRepeatedPools: boolean;
    readonly allowRepeatedTokens: boolean;
    readonly allowProtocolRepeats: boolean;
    readonly requireOverlayEdge: boolean;
    readonly requirePassiveEdge: boolean;
    readonly activeByEdgeId: ReadonlyMap<string, unknown>;
    readonly passiveByEdgeId: ReadonlyMap<string, unknown>;
    readonly disabledEdgeSet: ReadonlySet<string>;
    readonly enumTableFacts: readonly OverlayEnumTableEdgeFact[];
  }, slotSnapshot: readonly (string | undefined)[], startSession: NativeJointGraphSession | undefined) {
    // Native results contain slot numbers. A pricing/standby refresh may retire and reuse ANY slot
    // (regular base-graph OR public/standby) while an async search is in flight. Validate EVERY
    // slot against its pre-await snapshot and active session so recycled slots are never misread.
    const pinnedSlots = new Map<number, string>();
    for (const id of this.publicQuotes.keys()) {
      const slot = this.slotByEdgeId.get(id);
      if (slot !== undefined) pinnedSlots.set(slot, id);
    }
    const dedup = new Map<string, BackrunOverlayCycleCandidate>();
    let rejectedResourceCollisions = 0;
    let rejectedWithoutOverlayEdge = 0;
    let rejectedWithoutPassiveEdge = 0;
    let rawEmittedFromRust = 0;
    const onCycle = (slotPath: readonly number[], num: bigint, den: bigint): void => {
      rawEmittedFromRust++;
      if (this.session !== startSession) return;
      const edgeIds: string[] = [];
      for (const s of slotPath) {
        const eid = slotSnapshot[s];
        if (!eid || this.edgeIdBySlot[s] !== eid) return;
        if (prepared.disabledEdgeSet.has(eid)) return;
        if (pinnedSlots.get(s) !== (this.publicQuotes.has(eid) ? eid : undefined)) return;
        if (this.publicQuotes.has(eid) && !prepared.activeByEdgeId.has(eid) && !prepared.passiveByEdgeId.has(eid)) return;
        edgeIds.push(eid);
      }
      const key = edgeIds.join("->");
      if (dedup.has(key)) return;
      if (prepared.requireOverlayEdge && !edgeIds.some((id) => prepared.activeByEdgeId.has(id))) {
        rejectedWithoutOverlayEdge++;
        return;
      }
      if (prepared.requirePassiveEdge && !edgeIds.some((id) => prepared.passiveByEdgeId.has(id))) {
        rejectedWithoutPassiveEdge++;
        return;
      }
      if (!prepared.allowRepeatedPools && this.cycleHasResourceCollision(edgeIds)) {
        rejectedResourceCollisions++;
        return;
      }
      if (prepared.allowProtocolRepeats && !prepared.allowRepeatedTokens) {
        const seedEdges: TokenEdge[] = [];
        for (const id of edgeIds) {
          const te = this.edgesById.get(id)?.tokenEdge;
          if (!te) return;
          seedEdges.push(te);
        }
        if (!protocolRepeatEligible(seedEdges)) {
          return;
        }
      }
      const ratio = fastPositiveRatioFloat(num, den);
      dedup.set(key, {
        edgeIds,
        spreadNum: num,
        spreadDen: den,
        spreadBps: Number.isFinite(ratio) ? (ratio - 1) * 10_000 : 0,
        hops: edgeIds.length,
      });
    };
    const finalize = (
      rustMs: number,
      usedFrozenClosure = false,
      closureWaitMs = 0,
      closureFallbackNonBlocking = false,
    ): OverlayEnumerateResult => {
      const cmpSpreadDesc = (a: BackrunOverlayCycleCandidate, b: BackrunOverlayCycleCandidate): number => {
        const diff = b.spreadNum * a.spreadDen - a.spreadNum * b.spreadDen;
        if (diff !== 0n) return diff > 0n ? 1 : -1;
        return a.hops - b.hops;
      };
      const allDeduped = [...dedup.values()];
      // Always bucket by hop count (2-hop, 3-hop, 4-hop, 5..=6-hop) sorted by spread descending
      // so every emitted candidate carries exact 1-based `inBucketRank` and `mergedRank`, and
      // high-ratio 5..=6-hop cycles can never evict 2-hop / 3-hop short cycles under `maxCandidates`.
      const buckets: [
        BackrunOverlayCycleCandidate[],
        BackrunOverlayCycleCandidate[],
        BackrunOverlayCycleCandidate[],
        BackrunOverlayCycleCandidate[],
      ] = [[], [], [], []];
      for (const c of allDeduped) {
        const bIdx = c.hops <= 2 ? 0 : c.hops === 3 ? 1 : c.hops === 4 ? 2 : 3;
        buckets[bIdx]!.push(c);
      }
      const rankedBuckets: RankedBackrunOverlayCycleCandidate[][] = buckets.map((b) => {
        b.sort(cmpSpreadDesc);
        return b.map((c, idx) => ({ ...c, inBucketRank: idx + 1 }));
      });
      let selected: RankedBackrunOverlayCycleCandidate[];
      if (allDeduped.length <= prepared.maxCandidates) {
        selected = rankedBuckets.flat().sort(cmpSpreadDesc);
      } else {
        selected = [];
        let rank = 0;
        while (selected.length < prepared.maxCandidates) {
          let progressed = false;
          for (const b of rankedBuckets) {
            if (rank < b.length) {
              selected.push(b[rank]!);
              progressed = true;
              if (selected.length >= prepared.maxCandidates) break;
            }
          }
          if (!progressed) break;
          rank++;
        }
        selected.sort(cmpSpreadDesc);
      }
      const candidates: RankedBackrunOverlayCycleCandidate[] = selected.map((c, idx) => ({
        ...c,
        mergedRank: idx + 1,
      }));
      return {
        candidates,
        signalPairs: prepared.signalPairs,
        endpointSignalPairs: prepared.endpointSignalPairs,
        rejectedResourceCollisions,
        rejectedWithoutOverlayEdge,
        rejectedWithoutPassiveEdge,
        rustCapReached: rawEmittedFromRust >= prepared.maxResultsCap,
        elapsedMs: performance.now() - prepared.t0,
        seedMs: prepared.seedMs,
        seedDetail: prepared.seedDetail,
        rustMs,
        usedFrozenClosure,
        closureWaitMs,
        closureFallbackNonBlocking,
        ...(prepared.enumTableFacts.length > 0 ? { enumTableFacts: prepared.enumTableFacts } : {}),
      };
    };
    return { onCycle, finalize };
  }

  private prepareOverlayEnumerate(
    updates: readonly BackrunPostVictimEdgeQuote[],
    options: OverlayEnumerateOptions = {},
    preferAsyncClosure = false,
  ):
    | { readonly early: OverlayEnumerateResult }
    | {
        readonly mode: "closure" | "dfs";
        readonly overlayHubTokens: readonly string[];
        readonly closureFallbackNonBlocking: boolean;
        readonly t0: number;
        readonly seedMs: number;
        readonly seedDetail: OverlayEnumerateResult["seedDetail"];
        readonly signalPairs: number;
        readonly endpointSignalPairs: number;
        readonly maxCandidates: number;
        readonly maxResultsCap: number;
        readonly allowRepeatedPools: boolean;
        readonly allowRepeatedTokens: boolean;
        readonly allowProtocolRepeats: boolean;
        readonly requireOverlayEdge: boolean;
        readonly requirePassiveEdge: boolean;
        readonly activeByEdgeId: ReadonlyMap<string, unknown>;
        readonly passiveByEdgeId: ReadonlyMap<string, unknown>;
        readonly disabledEdgeSet: ReadonlySet<string>;
        readonly enumTableFacts: readonly OverlayEnumTableEdgeFact[];
        readonly rustInput: Record<string, unknown>;
      } {
    const t0 = performance.now();
    const enumTableFacts: OverlayEnumTableEdgeFact[] = [];
    const empty = (
      endpointSignalPairs = 0,
      closureFallbackNonBlocking = false,
    ): { readonly early: OverlayEnumerateResult } => ({
      early: {
        candidates: [], signalPairs: 0, endpointSignalPairs, rejectedResourceCollisions: 0,
        rejectedWithoutOverlayEdge: 0, rejectedWithoutPassiveEdge: 0, rustCapReached: false,
        elapsedMs: performance.now() - t0,
        seedMs: performance.now() - t0, rustMs: 0,
        seedDetail: { localMs: 0, endpointMs: 0, endpointTokens: 0, endpointCacheMisses: 0, endpointCached: false },
        usedFrozenClosure: false,
        closureWaitMs: 0,
        closureFallbackNonBlocking,
        ...(enumTableFacts.length > 0 ? { enumTableFacts } : {}),
      },
    });
    if (!this.session) return empty();
    const deadlineAtMs = options.deadlineAtMs ?? Date.now() + 250;
    if (options.strictDeadline && Date.now() >= deadlineAtMs) return empty();
    const maxHops = options.maxHops ?? 4;
    const minSpreadBps = options.minSpreadBps ?? 1;
    const maxPrefixDrawdownBps = options.maxPrefixDrawdownBps ?? 100;
    const allowRepeatedPools = options.allowRepeatedPools ?? false;
    const allowRepeatedTokens = options.allowRepeatedTokens ?? false;
    const allowProtocolRepeats = (options.allowProtocolRepeats ?? true) && !allowRepeatedTokens;
    const prefixPruningEnabled = options.prefixPruningEnabled ?? true;
    const signalPairsPerSide = options.signalPairsPerSide ?? 12;
    const endpointSignalsPerToken = options.endpointSignalsPerToken ?? 16;
    const directClosePerSide = 10;
    const maxCandidates = options.maxCandidates ?? 8;
    const onlyImprovedSignals = options.onlyImprovedSignals ?? false;
    const requireOverlayEdge = options.requireOverlayEdge ?? true;
    const requirePassiveEdge = options.requirePassiveEdge ?? false;
    const threads = options.threads ?? 1;
    const memoryLimitBytes = options.memoryLimitBytes ?? 128 * 1024 * 1024;
    const useDefaultFundingCache =
      !options.fundingTokens ||
      options.fundingTokens.length === 0 ||
      options.fundingTokens === this.defaultFundingTokens ||
      sameFundingSetModuloWeth(options.fundingTokens, this.defaultFundingSet);
    const fundingAddrs = options.fundingTokens && options.fundingTokens.length > 0
      ? options.fundingTokens
      : this.defaultFundingTokens;
    const fundingSet = useDefaultFundingCache
      ? this.defaultFundingSet
      : new Set(fundingAddrs.map((t) => t.toLowerCase()));

    type Active = {
      slot: number;
      edge: BackrunEdgeRecord;
      amountIn: bigint;
      amountOut: bigint;
      improved: boolean;
      role: 1 | 2; // 1 = active/victim, 2 = passive/PropAMM
      val: ReturnType<BackrunOverlayGraph["computeValuation"]>;
      buyOffer?: Offer;
      sellOffer?: Offer;
    };
    const rawDisabledEdgeSet = options.disabledOverlayEdgeIds
      ? new Set<string>(options.disabledOverlayEdgeIds)
      : new Set<string>();
    const disabledEdgeSet =
      rawDisabledEdgeSet.size > 0
        ? this.expandRelatedEdgeIds(rawDisabledEdgeSet, { includeExecutionResources: false })
        : new Set<string>();
    // Never let sibling/shared-resource expansion clobber an edge that has an explicit fresh
    // positive quote in `updates` or `passiveOverlayQuotes` (unless that exact edgeId itself
    // was explicitly listed in `rawDisabledEdgeSet`).
    if (disabledEdgeSet.size > 0) {
      for (const u of updates) {
        if (u.amountIn > 0n && u.amountOut > 0n && !rawDisabledEdgeSet.has(u.edgeId)) {
          disabledEdgeSet.delete(u.edgeId);
        }
      }
      if (options.passiveOverlayQuotes) {
        for (const p of options.passiveOverlayQuotes) {
          if (p.amountIn > 0n && p.amountOut > 0n && !rawDisabledEdgeSet.has(p.edgeId)) {
            disabledEdgeSet.delete(p.edgeId);
          }
        }
      }
    }

    const activeUpdates: Active[] = [];
    const activeByEdgeId = new Map<string, Active>();
    const passiveUpdates: Active[] = [];
    const passiveByEdgeId = new Map<string, Active>();
    const mergedOverlaidByEdgeId = new Map<string, Active>();

    // Fast check: only derive transient marks when an overlay quote touches a token lacking a base-graph mark,
    // and strictly require bidirectional (marked -> T and T -> marked) liquidity so 1-sided unquoted tokens stay unvalued.
    let extraMarks: Map<string, RawTokenRate> | undefined;
    const baseMarks = this.refIndex?.marks;
    if (baseMarks) {
      const unmarkedTokens = new Set<string>();
      const collectUnmarked = (list: readonly BackrunPostVictimEdgeQuote[] | undefined) => {
        if (!list) return;
        for (const q of list) {
          if (q.amountIn <= 0n || q.amountOut <= 0n || disabledEdgeSet.has(q.edgeId)) continue;
          const e = this.edgesById.get(q.edgeId);
          if (!e || !e.conversion) continue;
          if (!baseMarks.has(e.tokenIn)) unmarkedTokens.add(e.tokenIn);
          if (!baseMarks.has(e.tokenOut)) unmarkedTokens.add(e.tokenOut);
        }
      };
      collectUnmarked(updates);
      collectUnmarked(options.passiveOverlayQuotes);
      if (unmarkedTokens.size > 0) {
        const overlayQuoteById = new Map<string, BackrunPostVictimEdgeQuote>();
        if (options.passiveOverlayQuotes) {
          for (const pq of options.passiveOverlayQuotes) {
            if (pq.amountIn > 0n && pq.amountOut > 0n && !disabledEdgeSet.has(pq.edgeId)) {
              overlayQuoteById.set(pq.edgeId, pq);
            }
          }
        }
        for (const uq of updates) {
          if (uq.amountIn > 0n && uq.amountOut > 0n && !disabledEdgeSet.has(uq.edgeId)) {
            overlayQuoteById.set(uq.edgeId, uq);
          }
        }
        const getMark = (tok: string): RawTokenRate | undefined =>
          baseMarks.get(tok) ?? extraMarks?.get(tok);
        const effQuote = (eid: string): BackrunEdgeQuote | undefined => {
          if (disabledEdgeSet.has(eid)) return undefined;
          return overlayQuoteById.get(eid) ?? this.quotesById.get(eid);
        };
        for (let pass = 0; pass < 2 && unmarkedTokens.size > 0; pass++) {
          let progressed = false;
          for (const tok of [...unmarkedTokens]) {
            let hasInFromMarked = false;
            for (const eid of this.incomingEdgesByToken.get(tok) ?? []) {
              const e = this.edgesById.get(eid);
              const q = effQuote(eid);
              if (e && e.conversion && !e.leavesStandingPosition && q && q.amountIn > 0n && q.amountOut > 0n && getMark(e.tokenIn)) {
                hasInFromMarked = true;
                break;
              }
            }
            if (!hasInFromMarked) continue;
            let bestMark: RawTokenRate | undefined;
            for (const eid of this.outgoingEdgesByToken.get(tok) ?? []) {
              const e = this.edgesById.get(eid);
              const q = effQuote(eid);
              const mOut = e ? getMark(e.tokenOut) : undefined;
              if (!e || !e.conversion || e.leavesStandingPosition || !q || q.amountIn <= 0n || q.amountOut <= 0n || !mOut) continue;
              const num = q.amountOut * mOut.num;
              const den = q.amountIn * mOut.den;
              if (num <= 0n || den <= 0n) continue;
              if (!bestMark || num * bestMark.den > bestMark.num * den) {
                bestMark = { num, den };
              }
            }
            if (bestMark) {
              if (!extraMarks) extraMarks = new Map();
              extraMarks.set(tok, bestMark);
              unmarkedTokens.delete(tok);
              progressed = true;
            }
          }
          if (!progressed) break;
        }
      }
    }

    for (const u of updates) {
      if (u.amountIn <= 0n || u.amountOut <= 0n) {
        enumTableFacts.push({ edgeId: u.edgeId, role: "active", status: "dropped_zero_quote" });
        continue;
      }
      if (disabledEdgeSet.has(u.edgeId)) {
        enumTableFacts.push({ edgeId: u.edgeId, role: "active", status: "dropped_disabled" });
        continue;
      }
      const edge = this.edgesById.get(u.edgeId);
      const slot = this.slotByEdgeId.get(u.edgeId);
      if (!edge || slot === undefined || !edge.conversion) {
        enumTableFacts.push({ edgeId: u.edgeId, role: "active", status: "dropped_no_slot" });
        continue;
      }
      const baseQ = this.quotesById.get(u.edgeId);
      const improved = !baseQ || u.amountOut * baseQ.amountIn > baseQ.amountOut * u.amountIn;
      const val = this.computeValuation(edge, u.amountIn, u.amountOut, extraMarks);
      if (!val.hasValue) {
        enumTableFacts.push({ edgeId: u.edgeId, role: "active", status: "dropped_unvalued", improved });
        continue;
      }
      enumTableFacts.push({ edgeId: u.edgeId, role: "active", status: "admitted", improved });
      const rec: Active = {
        slot,
        edge,
        amountIn: u.amountIn,
        amountOut: u.amountOut,
        improved,
        role: 1,
        val,
        ...(val.mIn ? { buyOffer: this.buyOfferFor(edge, slot, u.amountIn, u.amountOut, val.mIn) } : {}),
        ...(val.mOut ? { sellOffer: this.sellOfferFor(edge, slot, u.amountIn, u.amountOut, val.mOut) } : {}),
      };
      activeUpdates.push(rec);
      activeByEdgeId.set(edge.edgeId, rec);
      mergedOverlaidByEdgeId.set(edge.edgeId, rec);
    }
    if (activeUpdates.length === 0) return empty();

    if (options.passiveOverlayQuotes && options.passiveOverlayQuotes.length > 0) {
      for (const p of options.passiveOverlayQuotes) {
        if (p.amountIn <= 0n || p.amountOut <= 0n) {
          enumTableFacts.push({ edgeId: p.edgeId, role: "passive", status: "dropped_zero_quote" });
          continue;
        }
        // Measured active victim quote overrides passive cache and counts strictly as active role.
        if (activeByEdgeId.has(p.edgeId)) continue;
        if (disabledEdgeSet.has(p.edgeId)) {
          enumTableFacts.push({ edgeId: p.edgeId, role: "passive", status: "dropped_disabled" });
          continue;
        }
        // Also skip any passive edge sharing pool/state resources with an active victim edge.
        let conflictsWithActive = false;
        for (const actId of activeByEdgeId.keys()) {
          if (this.sharesPhysicalResource(p.edgeId, actId)) {
            conflictsWithActive = true;
            disabledEdgeSet.add(p.edgeId);
            break;
          }
        }
        if (conflictsWithActive) {
          enumTableFacts.push({ edgeId: p.edgeId, role: "passive", status: "dropped_conflict_active" });
          continue;
        }
        const edge = this.edgesById.get(p.edgeId);
        const slot = this.slotByEdgeId.get(p.edgeId);
        if (!edge || slot === undefined || !edge.conversion) {
          enumTableFacts.push({ edgeId: p.edgeId, role: "passive", status: "dropped_no_slot" });
          continue;
        }
        const baseQ = this.quotesById.get(p.edgeId);
        const improved = !baseQ || p.amountOut * baseQ.amountIn > baseQ.amountOut * p.amountIn;
        const val = this.computeValuation(edge, p.amountIn, p.amountOut, extraMarks);
        // Never force hasValue=1 without a reliable valuation mark.
        if (!val.hasValue) {
          enumTableFacts.push({ edgeId: p.edgeId, role: "passive", status: "dropped_unvalued", improved });
          continue;
        }
        enumTableFacts.push({ edgeId: p.edgeId, role: "passive", status: "admitted", improved });
        const rec: Active = {
          slot,
          edge,
          amountIn: p.amountIn,
          amountOut: p.amountOut,
          improved,
          role: 2,
          val,
          ...(val.mIn ? { buyOffer: this.buyOfferFor(edge, slot, p.amountIn, p.amountOut, val.mIn) } : {}),
          ...(val.mOut ? { sellOffer: this.sellOfferFor(edge, slot, p.amountIn, p.amountOut, val.mOut) } : {}),
        };
        passiveUpdates.push(rec);
        passiveByEdgeId.set(edge.edgeId, rec);
        mergedOverlaidByEdgeId.set(edge.edgeId, rec);
      }
    }
    if (requirePassiveEdge && passiveUpdates.length === 0) return empty();

    const allPositiveOverlays: readonly Active[] =
      passiveUpdates.length > 0 ? [...activeUpdates, ...passiveUpdates] : activeUpdates;

    const fundingIds: number[] = [];
    for (const addr of fundingAddrs) {
      const tid = this.tokenIdByAddr.get(addr.toLowerCase());
      if (tid !== undefined) fundingIds.push(tid);
    }
    if (fundingIds.length === 0) return empty();

    const packOverlayPayload = (
      signalBuysArr: Uint32Array,
      signalSellsArr: Uint32Array,
      seedDetail: OverlayEnumerateResult["seedDetail"],
      endpointSignalPairs: number,
      mode: "closure" | "dfs",
      overlayHubTokens: readonly string[],
    ) => {
      // Pack positive overlays + disabled active slots (`hasValue = 0` masks stale base-graph quotes out of Rust!)
      const disabledSlots: number[] = [];
      for (const disabledId of disabledEdgeSet) {
        if (mergedOverlaidByEdgeId.has(disabledId)) continue;
        const slot = this.slotByEdgeId.get(disabledId);
        if (slot !== undefined) disabledSlots.push(slot);
      }
      const posCount = allPositiveOverlays.length;
      const k = posCount + disabledSlots.length;
      const indices = new Uint32Array(k);
      const hasValue = new Uint8Array(k);
      const roleMask = new Uint8Array(k);
      const valFloat = new Float64Array(k);
      const quoteFloat = new Float64Array(k);
      const bigintOffsets = new Uint32Array(k * 4 + 1);
      const words: number[] = [];
      for (let i = 0; i < posCount; i++) {
        const item = allPositiveOverlays[i]!;
        indices[i] = item.slot;
        hasValue[i] = item.val.hasValue ? 1 : 0;
        roleMask[i] = item.role;
        valFloat[i] = item.val.valFloat;
        quoteFloat[i] = item.val.quoteFloat;
        const base = i * 4;
        bigintOffsets[base] = words.length;
        pushBigUintWords(words, item.amountOut);
        bigintOffsets[base + 1] = words.length;
        pushBigUintWords(words, item.amountIn);
        bigintOffsets[base + 2] = words.length;
        if (item.val.hasValue) {
          pushBigUintWords(words, item.val.valNum);
          bigintOffsets[base + 3] = words.length;
          pushBigUintWords(words, item.val.valDen);
        } else {
          bigintOffsets[base + 3] = words.length;
        }
        bigintOffsets[base + 4] = words.length;
      }
      for (let d = 0; d < disabledSlots.length; d++) {
        const i = posCount + d;
        indices[i] = disabledSlots[d]!;
        hasValue[i] = 0;
        roleMask[i] = 0;
        valFloat[i] = 0;
        quoteFloat[i] = 0;
        const base = i * 4;
        bigintOffsets[base] = words.length;
        pushBigUintWords(words, 0n);
        bigintOffsets[base + 1] = words.length;
        pushBigUintWords(words, 1n);
        bigintOffsets[base + 2] = words.length;
        bigintOffsets[base + 3] = words.length;
        bigintOffsets[base + 4] = words.length;
      }
      bigintOffsets[k * 4] = words.length;

      const seedMs = performance.now() - t0;
      if (options.strictDeadline && Date.now() >= deadlineAtMs) {
        return {
          early: {
            candidates: [],
            signalPairs: signalBuysArr.length,
            endpointSignalPairs,
            rejectedResourceCollisions: 0,
            rejectedWithoutOverlayEdge: 0,
            rejectedWithoutPassiveEdge: 0,
            rustCapReached: false,
            elapsedMs: performance.now() - t0,
            seedMs,
            seedDetail,
            rustMs: 0,
            usedFrozenClosure: false,
            closureWaitMs: 0,
            closureFallbackNonBlocking,
            ...(enumTableFacts.length > 0 ? { enumTableFacts } : {}),
          },
        };
      }
      const effectiveDeadlineAtMs = options.strictDeadline
        ? deadlineAtMs
        : Math.max(deadlineAtMs, Date.now() + Math.max(0, options.minRustBudgetMs ?? 10));
      const maxResultsCap = Math.max(32, maxCandidates * 2);
      const requiredRoleBits = (requireOverlayEdge ? 1 : 0) | (requirePassiveEdge ? 2 : 0);
      const emitRoleMask = passiveUpdates.length > 0 || requiredRoleBits > 1;

      return {
        mode,
        overlayHubTokens,
        closureFallbackNonBlocking,
        t0,
        seedMs,
        seedDetail,
        signalPairs: signalBuysArr.length,
        endpointSignalPairs,
        maxCandidates,
        maxResultsCap,
        allowRepeatedPools,
        allowRepeatedTokens,
        allowProtocolRepeats,
        requireOverlayEdge,
        requirePassiveEdge,
        activeByEdgeId,
        passiveByEdgeId,
        disabledEdgeSet,
        enumTableFacts,
        rustInput: {
          indices,
          hasValue,
          valFloat,
          quoteFloat,
          bigintWords: Uint32Array.from(words),
          bigintOffsets,
          signalBuys: signalBuysArr,
          signalSells: signalSellsArr,
          fundingTokens: Uint32Array.from(fundingIds),
          fundingEmpty: false,
          minSpreadBps,
          maxHops,
          allowRepeatedPools,
          allowRepeatedTokens,
          allowProtocolRepeats,
          prefixPruningEnabled,
          maxPrefixDrawdownBps,
          hopTokensPerStep: this.hopTokensPerStep,
          deadlineAtMs: effectiveDeadlineAtMs,
          threads,
          memoryLimitBytes,
          requireOverlayEdge,
          ...(emitRoleMask ? { overlayRoleMask: roleMask, requiredRoleMask: requiredRoleBits } : {}),
          // Native engine prunes shared extra_resources and non-overlay cycles inline; keep modest headroom above maxCandidates.
          maxResults: maxResultsCap,
        },
      };
    };

    // P0-6 Frozen Base-Graph Closure fast path: bypass JS offer-book & endpoint seeding completely
    // when the native closure binding is available and this call falls inside the closure envelope.
    let closureFallbackNonBlocking = false;
    const hasNativeClosure = preferAsyncClosure
      ? typeof this.session.enumerateWithFrozenClosureAsync === "function" ||
        typeof this.session.enumerateWithFrozenClosure === "function"
      : typeof this.session.enumerateWithFrozenClosure === "function";
    const closureEnvelopeOk =
      hasNativeClosure &&
      options.useFrozenClosure !== false &&
      requireOverlayEdge &&
      maxHops <= 6 &&
      !allowRepeatedTokens &&
      !onlyImprovedSignals &&
      (options.useFrozenClosure === true || options.endpointSignalsPerToken !== 0);
    if (closureEnvelopeOk) {
      const overlayHubSet = new Set<string>();
      for (const item of allPositiveOverlays) {
        overlayHubSet.add(item.edge.tokenIn);
        overlayHubSet.add(item.edge.tokenOut);
      }
      let closureEligible =
        options.useFrozenClosure === true && overlayHubSet.size <= MAX_DYNAMIC_CLOSURE_HUBS;
      if (!closureEligible && options.useFrozenClosure === undefined) {
        const mappedHubAddrs = this.getMappedClosureHubAddrs();
        if (mappedHubAddrs.size >= 2) {
          closureEligible = true;
          for (const tok of overlayHubSet) {
            if (!mappedHubAddrs.has(tok)) {
              closureEligible = false;
              break;
            }
          }
        }
      }
      if (closureEligible) {
        const overlayHubTokens = [...overlayHubSet];
        if (
          preferAsyncClosure &&
          options.strictDeadline &&
          !this.hasReadyClosure(overlayHubTokens, allowProtocolRepeats, maxHops)
        ) {
          // Non-blocking strict-deadline fallback: kick off ONE deduplicated background closure
          // build for subsequent frames and immediately fall through to Joint-DFS under the same
          // strict deadline (0ms closure stall on the live critical path).
          this.triggerBackgroundClosureBuild(overlayHubTokens, allowProtocolRepeats, maxHops);
          closureFallbackNonBlocking = true;
          if (Date.now() >= deadlineAtMs) {
            return empty(0, true);
          }
        } else {
          return packOverlayPayload(
            new Uint32Array(0),
            new Uint32Array(0),
            { localMs: 0, endpointMs: 0, endpointTokens: 0, endpointCacheMisses: 0, endpointCached: true },
            0,
            "closure",
            overlayHubTokens,
          );
        }
      }
    }

    const effectiveBuy = (o: Offer): Offer | undefined => {
      if (disabledEdgeSet.has(o.edgeId)) return undefined;
      const ov = mergedOverlaidByEdgeId.get(o.edgeId);
      return ov ? ov.buyOffer : o;
    };
    const effectiveSell = (o: Offer): Offer | undefined => {
      if (disabledEdgeSet.has(o.edgeId)) return undefined;
      const ov = mergedOverlaidByEdgeId.get(o.edgeId);
      return ov ? ov.sellOffer : o;
    };

    const signalBuys: number[] = [];
    const signalSells: number[] = [];
    const seenPairs = new Set<string>();
    const addSignalPair = (buySlot: number, sellSlot: number): boolean => {
      const k = `${buySlot}:${sellSlot}`;
      if (seenPairs.has(k)) return false;
      seenPairs.add(k);
      signalBuys.push(buySlot);
      signalSells.push(sellSlot);
      return true;
    };
    const compatible = (a: Offer, b: Offer): boolean =>
      allowRepeatedPools || (a.instanceKey !== b.instanceKey && !this.sharesResource(a.edgeId, b.edgeId));

    // 1. Victim-local pairs.
    const tLocal = performance.now();
    for (const item of activeUpdates) {
      if (onlyImprovedSignals && !item.improved) continue;
      if (item.buyOffer) {
        const b = item.buyOffer;
        const direct: Offer[] = [];
        const general: Offer[] = [];
        const seen = new Set<string>();
        const consider = (s: Offer | undefined) => {
          if (!s || seen.has(s.edgeId)) return;
          seen.add(s.edgeId);
          if (!compatible(s, b) || compareOfferPrice(s, b) <= 0) return;
          const e = this.edgesById.get(s.edgeId);
          if (e && fundingSet.has(e.tokenOut)) direct.push(s); else general.push(s);
        };
        const bucket = this.topOffersBucket("sell", item.edge.tokenOut, fundingSet, useDefaultFundingCache);
        for (const s of bucket.direct) consider(effectiveSell(s));
        for (const s of bucket.general) consider(effectiveSell(s));
        for (const other of allPositiveOverlays) if (other.edge.tokenIn === item.edge.tokenOut) consider(other.sellOffer);
        direct.sort((x, y) => compareOfferPrice(y, x));
        for (const s of direct.slice(0, directClosePerSide)) addSignalPair(b.slot, s.slot);
        if (passiveByEdgeId.size > 0) {
          let passiveDirect = 0;
          for (const s of direct) {
            if (passiveDirect >= directClosePerSide) break;
            if (!passiveByEdgeId.has(s.edgeId)) continue;
            addSignalPair(b.slot, s.slot);
            passiveDirect++;
          }
        }
        general.sort((x, y) => compareOfferPrice(y, x));
        const perNeighbor = new Map<string, number>();
        let added = 0;
        for (const s of general) {
          if (added >= signalPairsPerSide) break;
          const next = this.edgesById.get(s.edgeId)?.tokenOut ?? "";
          const cnt = perNeighbor.get(next) ?? 0;
          if (cnt >= 2) continue;
          perNeighbor.set(next, cnt + 1);
          addSignalPair(b.slot, s.slot);
          added++;
        }
        if (passiveByEdgeId.size > 0) {
          const passivePerNeighbor = new Map<string, number>();
          let passiveAdded = 0;
          for (const s of general) {
            if (passiveAdded >= signalPairsPerSide) break;
            if (!passiveByEdgeId.has(s.edgeId)) continue;
            const next = this.edgesById.get(s.edgeId)?.tokenOut ?? "";
            const cnt = passivePerNeighbor.get(next) ?? 0;
            if (cnt >= 2) continue;
            passivePerNeighbor.set(next, cnt + 1);
            addSignalPair(b.slot, s.slot);
            passiveAdded++;
          }
        }
      }
      if (item.sellOffer) {
        const s = item.sellOffer;
        const direct: Offer[] = [];
        const general: Offer[] = [];
        const seen = new Set<string>();
        const consider = (b: Offer | undefined) => {
          if (!b || seen.has(b.edgeId)) return;
          seen.add(b.edgeId);
          if (!compatible(s, b) || compareOfferPrice(s, b) <= 0) return;
          const e = this.edgesById.get(b.edgeId);
          if (e && fundingSet.has(e.tokenIn)) direct.push(b); else general.push(b);
        };
        const bucket = this.topOffersBucket("buy", item.edge.tokenIn, fundingSet, useDefaultFundingCache);
        for (const b of bucket.direct) consider(effectiveBuy(b));
        for (const b of bucket.general) consider(effectiveBuy(b));
        for (const other of allPositiveOverlays) if (other.edge.tokenOut === item.edge.tokenIn) consider(other.buyOffer);
        direct.sort((x, y) => compareOfferPrice(x, y));
        for (const b of direct.slice(0, directClosePerSide)) addSignalPair(b.slot, s.slot);
        if (passiveByEdgeId.size > 0) {
          let passiveDirect = 0;
          for (const b of direct) {
            if (passiveDirect >= directClosePerSide) break;
            if (!passiveByEdgeId.has(b.edgeId)) continue;
            addSignalPair(b.slot, s.slot);
            passiveDirect++;
          }
        }
        general.sort((x, y) => compareOfferPrice(x, y));
        const perNeighbor = new Map<string, number>();
        let added = 0;
        for (const b of general) {
          if (added >= signalPairsPerSide) break;
          const prev = this.edgesById.get(b.edgeId)?.tokenIn ?? "";
          const cnt = perNeighbor.get(prev) ?? 0;
          if (cnt >= 2) continue;
          perNeighbor.set(prev, cnt + 1);
          addSignalPair(b.slot, s.slot);
          added++;
        }
        if (passiveByEdgeId.size > 0) {
          const passivePerNeighbor = new Map<string, number>();
          let passiveAdded = 0;
          for (const b of general) {
            if (passiveAdded >= signalPairsPerSide) break;
            if (!passiveByEdgeId.has(b.edgeId)) continue;
            const prev = this.edgesById.get(b.edgeId)?.tokenIn ?? "";
            const cnt = passivePerNeighbor.get(prev) ?? 0;
            if (cnt >= 2) continue;
            passivePerNeighbor.set(prev, cnt + 1);
            addSignalPair(b.slot, s.slot);
            passiveAdded++;
          }
        }
      }
    }

    const localMs = performance.now() - tLocal;
    const tEndpoint = performance.now();
    let endpointTokens = 0;
    let endpointCacheMisses = 0;
    const endpointCached = useDefaultFundingCache && !allowRepeatedPools;
    // 2. Endpoint pairs: existing spreads (b: T->C, s: C->Y) or (b: X->C, s: C->T)
    //    whose open end is a victim token T.
    let endpointSignalPairs = 0;
    if (endpointSignalsPerToken > 0) {
      const victimTokens = new Set<string>();
      for (const item of activeUpdates) {
        victimTokens.add(item.edge.tokenIn);
        victimTokens.add(item.edge.tokenOut);
      }
      const useEndpointCache = endpointCached;
      // Overlay offers can beat the book extremes, so the uncached prefilter
      // bound is max/min(book extreme, overlaid offers on that token).
      const overlayBestSell = new Map<string, number>();
      const overlayBestBuy = new Map<string, number>();
      if (!useEndpointCache) {
        for (const item of allPositiveOverlays) {
          if (item.sellOffer) {
            const f = item.sellOffer.priceFloat;
            const v = f > 0 && Number.isFinite(f) ? f : Number.POSITIVE_INFINITY;
            overlayBestSell.set(item.edge.tokenIn, Math.max(overlayBestSell.get(item.edge.tokenIn) ?? Number.NEGATIVE_INFINITY, v));
          }
          if (item.buyOffer) {
            const f = item.buyOffer.priceFloat;
            const v = f > 0 && Number.isFinite(f) ? f : 0;
            overlayBestBuy.set(item.edge.tokenOut, Math.min(overlayBestBuy.get(item.edge.tokenOut) ?? Number.POSITIVE_INFINITY, v));
          }
        }
      }
      // Index passive overlay offers by token so cachedEndpointPairs (which only covers base-book
      // pairs) is supplemented with new endpoint pairs involving dormant standby PropAMM edges.
      const passiveByTokenIn = new Map<string, Active[]>();
      const passiveByTokenOut = new Map<string, Active[]>();
      if (passiveUpdates.length > 0) {
        for (const p of passiveUpdates) {
          let byIn = passiveByTokenIn.get(p.edge.tokenIn);
          if (!byIn) passiveByTokenIn.set(p.edge.tokenIn, (byIn = []));
          byIn.push(p);
          let byOut = passiveByTokenOut.get(p.edge.tokenOut);
          if (!byOut) passiveByTokenOut.set(p.edge.tokenOut, (byOut = []));
          byOut.push(p);
        }
      }
      for (const token of victimTokens) {
        if (options.strictDeadline && Date.now() >= deadlineAtMs) {
          break;
        }
        let pairs: EndpointPair[];
        if (useEndpointCache) {
          // Base-book spreads are cached per pricing generation; re-evaluate them
          // against the post-victim offers. Pairs created by an overlaid edge are
          // seeded by the victim-local stage above.
          pairs = [];
          endpointTokens++;
          const cached = this.endpointPairsCache.get(token);
          if (!cached) {
            endpointCacheMisses++;
            if (
              closureFallbackNonBlocking ||
              (options.skipColdEndpointScan && (this.prewarmInProgress || options.strictDeadline))
            ) {
              continue;
            }
          }
          for (const p of cached ?? this.cachedEndpointPairs(token)) {
            const b = effectiveBuy(p.b);
            const s = effectiveSell(p.s);
            if (!b || !s || compareOfferPrice(s, b) <= 0) continue;
            pairs.push(b === p.b && s === p.s ? p : { b, s, spread: s.priceFloat / b.priceFloat });
          }
        } else {
          pairs = this.scanEndpointPairs(token, {
            fundingSet, useDefaultFundingCache, compatible, effectiveBuy, effectiveSell, overlayBestBuy, overlayBestSell,
          });
        }
        if (passiveUpdates.length > 0) {
          // Supplement 1: passive edge is (b: token -> C), pair with best (s: C -> Y)
          for (const p of passiveByTokenIn.get(token) ?? []) {
            const b = p.buyOffer;
            if (!b) continue;
            const bucket = this.topOffersBucket("sell", p.edge.tokenOut, fundingSet, useDefaultFundingCache);
            for (const list of [bucket.direct, bucket.general]) {
              for (const rawSell of list) {
                const s = effectiveSell(rawSell);
                if (!s || s.edgeId === b.edgeId || !compatible(s, b)) continue;
                if (compareOfferPrice(s, b) > 0) pairs.push({ b, s, spread: s.priceFloat / b.priceFloat });
                break;
              }
            }
            for (const ov of allPositiveOverlays) {
              if (ov.edge.tokenIn !== p.edge.tokenOut || !ov.sellOffer) continue;
              const s = ov.sellOffer;
              if (s.edgeId !== b.edgeId && compatible(s, b) && compareOfferPrice(s, b) > 0) {
                pairs.push({ b, s, spread: s.priceFloat / b.priceFloat });
              }
            }
          }
          // Supplement 2: passive edge is (s: C -> Y), pair with any (b: token -> C)
          for (const eid of this.outgoingEdgesByToken.get(token) ?? []) {
            const e = this.edgesById.get(eid)!;
            const pasSells = passiveByTokenIn.get(e.tokenOut);
            if (!pasSells || pasSells.length === 0) continue;
            const rawBuy = mergedOverlaidByEdgeId.get(eid)?.buyOffer ?? this.buyOffersByToken.get(e.tokenOut)?.get(eid);
            const b = rawBuy && effectiveBuy(rawBuy);
            if (!b) continue;
            for (const p of pasSells) {
              const s = p.sellOffer;
              if (s && s.edgeId !== b.edgeId && compatible(s, b) && compareOfferPrice(s, b) > 0) {
                pairs.push({ b, s, spread: s.priceFloat / b.priceFloat });
              }
            }
          }
          // Supplement 3: passive edge is (s: C -> token), pair with best (b: X -> C)
          for (const p of passiveByTokenOut.get(token) ?? []) {
            const s = p.sellOffer;
            if (!s) continue;
            const bucket = this.topOffersBucket("buy", p.edge.tokenIn, fundingSet, useDefaultFundingCache);
            for (const list of [bucket.direct, bucket.general]) {
              for (const rawBuy of list) {
                const b = effectiveBuy(rawBuy);
                if (!b || s.edgeId === b.edgeId || !compatible(s, b)) continue;
                if (compareOfferPrice(s, b) > 0) pairs.push({ b, s, spread: s.priceFloat / b.priceFloat });
                break;
              }
            }
            for (const ov of allPositiveOverlays) {
              if (ov.edge.tokenOut !== p.edge.tokenIn || !ov.buyOffer) continue;
              const b = ov.buyOffer;
              if (s.edgeId !== b.edgeId && compatible(s, b) && compareOfferPrice(s, b) > 0) {
                pairs.push({ b, s, spread: s.priceFloat / b.priceFloat });
              }
            }
          }
          // Supplement 4: passive edge is (b: X -> C), pair with any (s: C -> token)
          for (const eid of this.incomingEdgesByToken.get(token) ?? []) {
            const e = this.edgesById.get(eid)!;
            const pasBuys = passiveByTokenOut.get(e.tokenIn);
            if (!pasBuys || pasBuys.length === 0) continue;
            const rawSell = mergedOverlaidByEdgeId.get(eid)?.sellOffer ?? this.sellOffersByToken.get(e.tokenIn)?.get(eid);
            const s = rawSell && effectiveSell(rawSell);
            if (!s) continue;
            for (const p of pasBuys) {
              const b = p.buyOffer;
              if (b && s.edgeId !== b.edgeId && compatible(s, b) && compareOfferPrice(s, b) > 0) {
                pairs.push({ b, s, spread: s.priceFloat / b.priceFloat });
              }
            }
          }
        }
        pairs.sort((x, y) => y.spread - x.spread);
        let taken = 0;
        for (const p of pairs) {
          if (taken >= endpointSignalsPerToken) break;
          if (addSignalPair(p.b.slot, p.s.slot)) {
            endpointSignalPairs++;
            taken++;
          }
        }
        if (passiveByEdgeId.size > 0) {
          const passiveEndpointQuota = Math.min(8, endpointSignalsPerToken);
          let passiveTaken = 0;
          for (const p of pairs) {
            if (passiveTaken >= passiveEndpointQuota) break;
            if (!passiveByEdgeId.has(p.b.edgeId) && !passiveByEdgeId.has(p.s.edgeId)) continue;
            if (addSignalPair(p.b.slot, p.s.slot)) {
              endpointSignalPairs++;
              passiveTaken++;
            }
          }
        }
      }
    }

    if (signalBuys.length === 0) return empty(endpointSignalPairs, closureFallbackNonBlocking);

    const seedDetail = { localMs, endpointMs: performance.now() - tEndpoint, endpointTokens, endpointCacheMisses, endpointCached };
    return packOverlayPayload(
      Uint32Array.from(signalBuys),
      Uint32Array.from(signalSells),
      seedDetail,
      endpointSignalPairs,
      "dfs",
      [],
    );
  }

  private resolveValuationPathToWeth(tok: string): readonly { readonly amountIn: bigint; readonly amountOut: bigint }[] | null {
    if (tok === WETH_LOWER || tok === ZERO_ADDR) return [];
    const cached = this.valuationPathCache.get(tok);
    if (cached !== undefined) return cached;
    const bestDirectQuote = (fromTok: string, toTok: string): BackrunEdgeQuote | null => {
      let best: BackrunEdgeQuote | null = null;
      for (const eid of this.outgoingEdgesByToken.get(fromTok) ?? []) {
        const e = this.edgesById.get(eid);
        if (!e || e.leavesStandingPosition ||
            (e.tokenOut !== toTok && !(toTok === WETH_LOWER && e.tokenOut === ZERO_ADDR))) continue;
        const q = this.quotesById.get(eid);
        if (!q || q.amountIn <= 0n || q.amountOut <= 0n) continue;
        if (!best || q.amountOut * best.amountIn > best.amountOut * q.amountIn) best = q;
      }
      return best;
    };
    const hop1 = bestDirectQuote(tok, WETH_LOWER);
    if (hop1) {
      const path = [{ amountIn: hop1.amountIn, amountOut: hop1.amountOut }];
      this.valuationPathCache.set(tok, path);
      return path;
    }
    let best2: { path: readonly { amountIn: bigint; amountOut: bigint }[]; num: bigint; den: bigint } | null = null;
    const seenMid = new Set<string>();
    for (const eid of this.outgoingEdgesByToken.get(tok) ?? []) {
      const e1 = this.edgesById.get(eid);
      if (!e1 || e1.leavesStandingPosition) continue;
      const mid = e1.tokenOut;
      if (mid === tok || seenMid.has(mid)) continue;
      seenMid.add(mid);
      const a = bestDirectQuote(tok, mid);
      const b = a && bestDirectQuote(mid, WETH_LOWER);
      if (!a || !b) continue;
      const num = a.amountOut * b.amountOut;
      const den = a.amountIn * b.amountIn;
      if (!best2 || num * best2.den > best2.num * den) {
        best2 = { path: [{ amountIn: a.amountIn, amountOut: a.amountOut }, { amountIn: b.amountIn, amountOut: b.amountOut }], num, den };
      }
    }
    if (best2) {
      this.valuationPathCache.set(tok, best2.path);
      return best2.path;
    }
    const mark = this.refIndex?.marks.get(tok);
    if (mark && mark.den > 0n && mark.num > 0n) {
      const fallbackPath = [{ amountIn: mark.den, amountOut: mark.num }];
      this.valuationPathCache.set(tok, fallbackPath);
      return fallbackPath;
    }
    this.valuationPathCache.set(tok, null);
    return null;
  }

  /** Raw units of `tokenAddr` in WETH wei, hop-by-hop floor division (conservative). */
  valueTokenInWeth(tokenAddr: string, rawAmount: bigint): bigint | null {
    if (rawAmount <= 0n) return 0n;
    const tok = tokenAddr.toLowerCase();
    if (tok === WETH_LOWER || tok === ZERO_ADDR) return rawAmount;
    const path = this.resolveValuationPathToWeth(tok);
    if (!path) return null;
    let value = rawAmount;
    for (const step of path) value = (value * step.amountOut) / step.amountIn;
    return value;
  }

  /** WETH wei notional in raw units of `tokenAddr` via the live reference marks. */
  wethToTokenAmount(tokenAddr: string, wethWei: bigint): bigint | null {
    if (wethWei <= 0n) return 0n;
    const tok = tokenAddr.toLowerCase();
    if (tok === WETH_LOWER) return wethWei;
    const mark = this.refIndex?.marks.get(tok);
    if (!mark || mark.num <= 0n || mark.den <= 0n) return null;
    const raw = (wethWei * mark.den) / mark.num;
    return raw > 0n ? raw : null;
  }
}
