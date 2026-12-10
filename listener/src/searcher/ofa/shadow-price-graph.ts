import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { deserialize } from "node:v8";
import { createGunzip, gunzipSync, gzipSync } from "node:zlib";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  DirectedRateReferenceIndex,
  fastPositiveRatioFloat,
  type RawTokenRate,
} from "../blockscan-amount-reference.js";
import {
  RUST_ENUMERATOR_API_VERSION,
  RUST_ENUMERATOR_BINARY,
  verifyRustEnumerationArtifact,
} from "../detector/blockscan-rust-artifact.js";
import type { TokenEdge } from "../planner/token-graph.js";
import {
  observePoolLegRefresh,
  PoolLegRefreshIndex,
  touchedPoolKey,
  type PoolActivityRule,
  type PoolLogScopes,
} from "../pool-leg-refresh.js";
import {
  ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
  resolveUnifiedAcceptanceRuntimeInputs,
} from "../protocol-acceptance-receipt.js";
import { resolveVerifiedTouchBindingsFromEnvOrReceipt } from "../sql-live-intake.js";
import {
  KNOWN_SCOPED_SINGLETON_ADDRESSES,
  productionPoolLogScopes,
} from "../venues/production-pool-log-scopes.js";

export type LogClassificationMode = "block-advance" | "victim-sim";

export interface ExtraPoolTouchBinding {
  readonly poolAddress: string;
  readonly poolId: string | null;
  readonly poolNamespace?: string | null;
  readonly activity?: PoolActivityRule;
}

export interface ShadowBlockHistoryEntry {
  readonly blockNumber: number;
  readonly blockHash: string;
  readonly parentHash: string;
  readonly dirtyEdgeIds: readonly string[];
}

export interface ObservedLogLike {
  readonly address: string;
  readonly topics?: readonly string[];
  readonly data?: string;
}
import type {
  OfaOverlayCycleCandidate,
  OfaPostVictimEdgeQuote,
  OfaPriceDeltaMessage,
} from "./types.js";

const WETH_LOWER = ADDR.WETH.toLowerCase();
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const SLOT_ORDER_STEP = 268_435_456; // 2^28, matches Rust SLOT_ORDER_STEP

/**
 * Exact physical pool addresses that execute a strictly constant 1:1 conversion
 * with zero price impact. They remain in the routing graph for 2-4 hop cycles
 * (e.g. ETH <-> WETH), but must NEVER act as standalone victim triggers.
 * Note: We exclude ONLY canonical WETH9 by address — never selector 0x2e1a7d4d
 * as a whole, which also covers 598 real vault/Sett withdraw(uint256) edges.
 */
export const NON_PRICE_IMPACT_TRIGGER_POOLS: ReadonlySet<string> = new Set([WETH_LOWER]);

export interface ShadowEdgeRecord {
  readonly edgeId: string;
  readonly selector: string;
  readonly poolAddress: string;
  readonly poolId: string | null;
  readonly poolNamespace: string | null;
  readonly instanceKey: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly leavesStandingPosition: boolean;
  readonly variantId?: string;
  readonly tokenEdge?: TokenEdge;
}

export interface ShadowEdgeQuote {
  readonly amountIn: bigint;
  readonly amountOut: bigint;
  readonly variantId?: string;
  readonly prefixEdgeIds?: readonly string[];
}

export interface ShadowGraphInitEdge {
  readonly edge: ShadowEdgeRecord;
  readonly quote?: ShadowEdgeQuote;
}

export interface VictimLogImpact {
  readonly triggeredEdgeIds: readonly string[];
  readonly directPhysicalEdgeIds?: readonly string[];
  readonly directTriggeredEdgeIds?: readonly string[];
  readonly triggeredPoolKeys: readonly string[];
  readonly skippedNonImpactPools: readonly string[];
  readonly oracleTriggeredEdgeIds: readonly string[];
  readonly hadFallbackManagers: boolean;
}

export interface OverlayEnumerateOptions {
  readonly maxHops?: number;
  readonly minSpreadBps?: number;
  readonly maxPrefixDrawdownBps?: number;
  readonly allowRepeatedPools?: boolean;
  readonly allowRepeatedTokens?: boolean;
  readonly prefixPruningEnabled?: boolean;
  readonly fundingTokens?: readonly string[];
  readonly signalPairsPerSide?: number;
  readonly maxCandidates?: number;
  readonly onlyImprovedSignals?: boolean;
  readonly deadlineAtMs?: number;
  readonly threads?: number;
  readonly memoryLimitBytes?: number;
}

interface Offer {
  readonly edgeId: string;
  readonly slot: number;
  readonly instanceKey: string;
  readonly priceNum: bigint;
  readonly priceDen: bigint;
  readonly priceFloat: number;
}

interface NativeCompactJointInput {
  from: Uint32Array;
  to: Uint32Array;
  pool: Uint32Array;
  hasValue: Uint8Array;
  valFloat: Float64Array;
  quoteFloat: Float64Array;
  bigintWords: Uint32Array;
  bigintOffsets: Uint32Array;
  tokenNames: string[];
  poolsLen: number;
  signalBuys: Uint32Array;
  signalSells: Uint32Array;
  fundingTokens: Uint32Array;
  fundingEmpty: boolean;
  minSpreadBps: number;
  maxHops: number;
  allowRepeatedPools: boolean;
  allowRepeatedTokens: boolean;
  prefixPruningEnabled: boolean;
  maxPrefixDrawdownBps: number;
  hopTokensPerStep: number;
  deadlineAtMs: number;
  threads: number;
  memoryLimitBytes: number;
  maxResults?: number;
}

interface NativeCompactJointDeltaInput {
  indices: Uint32Array;
  from: Uint32Array;
  to: Uint32Array;
  pool: Uint32Array;
  hasValue: Uint8Array;
  valFloat: Float64Array;
  quoteFloat: Float64Array;
  bigintWords: Uint32Array;
  bigintOffsets: Uint32Array;
  newTokenNames: string[];
  poolsLen: number;
  signalBuys: Uint32Array;
  signalSells: Uint32Array;
  fundingTokens: Uint32Array;
  fundingEmpty: boolean;
  minSpreadBps: number;
  maxHops: number;
  allowRepeatedPools: boolean;
  allowRepeatedTokens: boolean;
  prefixPruningEnabled: boolean;
  maxPrefixDrawdownBps: number;
  hopTokensPerStep: number;
  deadlineAtMs: number;
  threads: number;
  memoryLimitBytes: number;
  removedIndices?: Uint32Array;
  valueOnly?: Uint8Array;
  slotOrders?: Float64Array;
  slotsLen?: number;
}

interface NativeCompactJointOverlayInput {
  indices: Uint32Array;
  hasValue: Uint8Array;
  valFloat: Float64Array;
  quoteFloat: Float64Array;
  bigintWords: Uint32Array;
  bigintOffsets: Uint32Array;
  signalBuys: Uint32Array;
  signalSells: Uint32Array;
  fundingTokens: Uint32Array;
  fundingEmpty: boolean;
  minSpreadBps: number;
  maxHops: number;
  allowRepeatedPools: boolean;
  allowRepeatedTokens: boolean;
  prefixPruningEnabled: boolean;
  maxPrefixDrawdownBps: number;
  hopTokensPerStep: number;
  deadlineAtMs: number;
  threads: number;
  memoryLimitBytes: number;
  maxResults?: number;
}

interface NativeJointGraphSession {
  resetAndEnumerate(
    input: NativeCompactJointInput,
    onCycle: (indices: number[], num: bigint, den: bigint) => void,
  ): { closed: number; deadlineHit: boolean; phase: string };
  updateAndEnumerate(
    delta: NativeCompactJointDeltaInput,
    onCycle: (indices: number[], num: bigint, den: bigint) => void,
  ): { closed: number; deadlineHit: boolean; phase: string };
  enumerateWithOverlay(
    overlay: NativeCompactJointOverlayInput,
    onCycle: (indices: number[], num: bigint, den: bigint) => void,
  ): { closed: number; deadlineHit: boolean; phase: string };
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

function pushBigUintWords(out: number[], value: bigint): void {
  let v = value;
  while (v > 0xffffffffn) {
    const low64 = v & 0xffffffffffffffffn;
    out.push(Number(low64 & 0xffffffffn));
    out.push(Number(low64 >> 32n));
    v >>= 64n;
  }
  if (v > 0n) {
    out.push(Number(v));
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

function makeSyntheticTokenEdge(edge: ShadowEdgeRecord): TokenEdge {
  return {
    tokenIn: edge.tokenIn,
    tokenOut: edge.tokenOut,
    adapterId: `ofa:${edge.selector}`,
    target: edge.poolAddress,
    instanceKey: edge.instanceKey,
    executionVariantKey: edge.variantId ?? "default",
    canonicalEdgeId: edge.edgeId as TokenEdge["canonicalEdgeId"],
    slotKind: "swap",
    edgeKind: "swap",
    leavesStandingPosition: edge.leavesStandingPosition,
  };
}

export interface OfaPriceCheckpointV1 {
  readonly version: 1;
  readonly savedAtIso: string;
  readonly acceptanceAnchorBlock: number;
  readonly sqlInputSha256: string;
  readonly sourceBlock: number;
  readonly sourceBlockHash: string;
  readonly quotes: ReadonlyArray<
    readonly [string, string, string] | readonly [string, string, string, string]
  >;
}

export class ShadowPriceGraph {
  readonly hopTokensPerStep: number;
  readonly logScopes: PoolLogScopes | undefined;
  readonly perBlockRefreshEdgeIds: readonly string[];

  private readonly session: NativeJointGraphSession;
  private readonly edgesById = new Map<string, ShadowEdgeRecord>();
  private readonly quotesById = new Map<string, ShadowEdgeQuote>();
  private readonly outgoingEdgesByToken = new Map<string, string[]>();
  private readonly valuationPathCache = new Map<string, readonly { readonly amountIn: bigint; readonly amountOut: bigint }[] | null>();
  private readonly basePoolBindings: Array<{
    poolAddress: string;
    poolId: string | null;
    poolNamespace: string | null;
    legId: string;
    stateKey: string;
  }> = [];
  private readonly extraPoolBindingDedup = new Set<string>();
  private readonly extraPoolBindings: Array<{
    poolAddress: string;
    poolId: string | null;
    poolNamespace: string | null;
    legId: string;
    stateKey: string;
    activity?: PoolActivityRule;
  }> = [];
  private readonly refIndex: DirectedRateReferenceIndex;
  private poolRefreshIndex: PoolLegRefreshIndex;
  private baseOnlyRefreshIndex: PoolLegRefreshIndex;
  private readonly oracleTouchToEdges = new Map<string, Set<string>>();
  private readonly blockHistory: ShadowBlockHistoryEntry[] = [];

  // Rust session slot mappings (owned privately by this ShadowPriceGraph instance)
  private readonly tokenIdByAddr = new Map<string, number>();
  private readonly tokenNames: string[] = [];
  private readonly poolIdByInstance = new Map<string, number>();
  private readonly slotByEdgeId = new Map<string, number>();
  private readonly edgeIdBySlot: Array<string | undefined> = [];
  private readonly slotOrder: number[] = [];
  private readonly freeSlots: number[] = [];

  // Per-token offer maps + lazy O(K) pre-sorted top-offer buckets for <0.1ms local DirectedPriceSignal generation
  private readonly buyOffersByToken = new Map<string, Map<string, Offer>>();
  private readonly sellOffersByToken = new Map<string, Map<string, Offer>>();
  private readonly topBuyOffersCache = new Map<string, { readonly direct: readonly Offer[]; readonly general: readonly Offer[] }>();
  private readonly topSellOffersCache = new Map<string, { readonly direct: readonly Offer[]; readonly general: readonly Offer[] }>();
  private defaultFundingSet: ReadonlySet<string> = new Set([WETH_LOWER]);

  private sourceBlock = 0;
  private sourceBlockHash = "";
  private defaultFundingTokens: readonly string[] = [WETH_LOWER];

  constructor(input: {
    readonly items: readonly ShadowGraphInitEdge[];
    readonly logScopes?: PoolLogScopes;
    readonly oracleTouchToEdges?: ReadonlyMap<string, ReadonlySet<string>>;
    readonly perBlockRefreshEdgeIds?: readonly string[];
    readonly hopTokensPerStep?: number;
    readonly sourceBlock?: number;
    readonly sourceBlockHash?: string;
  }) {
    // Default hopTokensPerStep = 0 (no top-K neighbor eviction) for OFA-Backrun:
    // on the full 86k-edge mainnet graph, WETH/USDC have thousands of neighbors and
    // noisy microcap edges would otherwise evict major pairs from top-12. Because OFA
    // seeds only 1-4 victim pools (~10-20 local signals), hopTokensPerStep=0 achieves
    // 100% recall across all 76 families in ~15-50 ms.
    this.hopTokensPerStep = input.hopTokensPerStep ?? 0;
    this.logScopes = input.logScopes;
    this.perBlockRefreshEdgeIds = input.perBlockRefreshEdgeIds ? [...new Set(input.perBlockRefreshEdgeIds)] : [];
    this.sourceBlock = input.sourceBlock ?? 0;
    this.sourceBlockHash = input.sourceBlockHash ?? "";

    const addon = loadNativeAddon();
    this.session = new addon.JointGraphSession();

    const syntheticEdges: TokenEdge[] = [];
    const poolBindings: Array<{
      poolAddress: string;
      poolId: string | null;
      poolNamespace: string | null;
      legId: string;
      stateKey: string;
    }> = [];

    for (const item of input.items) {
      const e: ShadowEdgeRecord = {
        ...item.edge,
        selector: item.edge.selector.toLowerCase(),
        poolAddress: item.edge.poolAddress.toLowerCase(),
        poolId: item.edge.poolId ? item.edge.poolId.toLowerCase() : null,
        poolNamespace: item.edge.poolNamespace ? item.edge.poolNamespace.toLowerCase() : null,
        tokenIn: item.edge.tokenIn.toLowerCase(),
        tokenOut: item.edge.tokenOut.toLowerCase(),
      };
      if (this.edgesById.has(e.edgeId)) continue;
      this.edgesById.set(e.edgeId, e);
      if (!e.leavesStandingPosition) {
        let outList = this.outgoingEdgesByToken.get(e.tokenIn);
        if (!outList) {
          outList = [];
          this.outgoingEdgesByToken.set(e.tokenIn, outList);
        }
        outList.push(e.edgeId);
      }
      syntheticEdges.push(e.tokenEdge ?? makeSyntheticTokenEdge(e));
      if (/^0x[0-9a-f]{40}$/.test(e.poolAddress) && e.poolAddress !== ZERO_ADDR) {
        const binding = {
          poolAddress: e.poolAddress,
          poolId: e.poolId,
          poolNamespace: e.poolNamespace,
          legId: e.edgeId,
          stateKey: e.edgeId,
        };
        poolBindings.push(binding);
        this.basePoolBindings.push(binding);
      }
      if (item.quote && item.quote.amountIn > 0n && item.quote.amountOut > 0n) {
        this.quotesById.set(e.edgeId, item.quote);
      }
    }

    if (input.oracleTouchToEdges) {
      for (const [touchAddr, edgeIds] of input.oracleTouchToEdges) {
        this.oracleTouchToEdges.set(touchAddr.toLowerCase(), new Set(edgeIds));
      }
    }

    this.poolRefreshIndex = new PoolLegRefreshIndex(poolBindings);
    this.baseOnlyRefreshIndex = this.poolRefreshIndex;
    this.refIndex = new DirectedRateReferenceIndex(
      syntheticEdges,
      (key) => {
        const q = this.quotesById.get(key);
        return q ? { num: q.amountOut, den: q.amountIn } : undefined;
      },
      ADDR.WETH,
    );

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

  private computeValuation(
    edge: ShadowEdgeRecord,
    amountIn: bigint,
    amountOut: bigint,
  ): {
    hasValue: boolean;
    valNum: bigint;
    valDen: bigint;
    valFloat: number;
    quoteFloat: number;
    mIn?: RawTokenRate;
    mOut?: RawTokenRate;
  } {
    const quoteFloat = fastPositiveRatioFloat(amountOut, amountIn);
    const mIn = this.refIndex.marks.get(edge.tokenIn);
    const mOut = this.refIndex.marks.get(edge.tokenOut);
    if (mIn && mOut) {
      const valNum = amountOut * mOut.num * mIn.den;
      const valDen = amountIn * mOut.den * mIn.num;
      const mInF = fastPositiveRatioFloat(mIn.num, mIn.den);
      const mOutF = fastPositiveRatioFloat(mOut.num, mOut.den);
      const vfRaw = (quoteFloat * mOutF) / mInF;
      const valFloat =
        vfRaw > 0 && Number.isFinite(vfRaw) ? vfRaw : fastPositiveRatioFloat(valNum, valDen);
      return { hasValue: true, valNum, valDen, valFloat, quoteFloat, mIn, mOut };
    }
    return { hasValue: false, valNum: 0n, valDen: 0n, valFloat: 1.0, quoteFloat, mIn, mOut };
  }

  private upsertOffersForSlot(
    slot: number,
    edge: ShadowEdgeRecord,
    amountIn: bigint,
    amountOut: bigint,
    mIn: RawTokenRate | undefined,
    mOut: RawTokenRate | undefined,
  ): void {
    const rateFloat = fastPositiveRatioFloat(amountOut, amountIn);
    if (mIn) {
      const mInFloat = fastPositiveRatioFloat(mIn.num, mIn.den);
      const priceNum = amountIn * mIn.num;
      const priceDen = amountOut * mIn.den;
      const pf = mInFloat / rateFloat;
      const priceFloat =
        pf > 0 && Number.isFinite(pf) ? pf : fastPositiveRatioFloat(priceNum, priceDen);
      let map = this.buyOffersByToken.get(edge.tokenOut);
      if (!map) {
        map = new Map();
        this.buyOffersByToken.set(edge.tokenOut, map);
      }
      map.set(edge.edgeId, {
        edgeId: edge.edgeId,
        slot,
        instanceKey: edge.instanceKey,
        priceNum,
        priceDen,
        priceFloat,
      });
    } else {
      this.buyOffersByToken.get(edge.tokenOut)?.delete(edge.edgeId);
    }
    this.topBuyOffersCache.delete(edge.tokenOut);

    if (mOut) {
      const mOutFloat = fastPositiveRatioFloat(mOut.num, mOut.den);
      const priceNum = amountOut * mOut.num;
      const priceDen = amountIn * mOut.den;
      const pf = rateFloat * mOutFloat;
      const priceFloat =
        pf > 0 && Number.isFinite(pf) ? pf : fastPositiveRatioFloat(priceNum, priceDen);
      let map = this.sellOffersByToken.get(edge.tokenIn);
      if (!map) {
        map = new Map();
        this.sellOffersByToken.set(edge.tokenIn, map);
      }
      map.set(edge.edgeId, {
        edgeId: edge.edgeId,
        slot,
        instanceKey: edge.instanceKey,
        priceNum,
        priceDen,
        priceFloat,
      });
    } else {
      this.sellOffersByToken.get(edge.tokenIn)?.delete(edge.edgeId);
    }
    this.topSellOffersCache.delete(edge.tokenIn);
  }

  private removeOffers(edge: ShadowEdgeRecord): void {
    this.buyOffersByToken.get(edge.tokenOut)?.delete(edge.edgeId);
    this.sellOffersByToken.get(edge.tokenIn)?.delete(edge.edgeId);
    this.topBuyOffersCache.delete(edge.tokenOut);
    this.topSellOffersCache.delete(edge.tokenIn);
  }

  private initializeRustSessionAndOffers(): void {
    // Ensure WETH is always registered as a token ID.
    this.getOrAddTokenId(WETH_LOWER);

    const activeIds: string[] = [];
    for (const [edgeId, edge] of this.edgesById) {
      if (edge.leavesStandingPosition) continue;
      if (this.quotesById.has(edgeId)) activeIds.push(edgeId);
    }
    const n = activeIds.length;
    const fromArr = new Uint32Array(n);
    const toArr = new Uint32Array(n);
    const poolArr = new Uint32Array(n);
    const hasValArr = new Uint8Array(n);
    const valFloatArr = new Float64Array(n);
    const quoteFloatArr = new Float64Array(n);
    const offsets = new Uint32Array(n * 4 + 1);
    const words: number[] = [];

    for (let i = 0; i < n; i++) {
      const edgeId = activeIds[i]!;
      const edge = this.edgesById.get(edgeId)!;
      const q = this.quotesById.get(edgeId)!;
      const fromId = this.getOrAddTokenId(edge.tokenIn);
      const toId = this.getOrAddTokenId(edge.tokenOut);
      const poolId = this.getOrAddPoolId(edge.instanceKey);

      this.slotByEdgeId.set(edgeId, i);
      this.edgeIdBySlot.push(edgeId);
      this.slotOrder.push((i + 1) * SLOT_ORDER_STEP);

      fromArr[i] = fromId;
      toArr[i] = toId;
      poolArr[i] = poolId;

      const v = this.computeValuation(edge, q.amountIn, q.amountOut);
      hasValArr[i] = v.hasValue ? 1 : 0;
      valFloatArr[i] = v.valFloat;
      quoteFloatArr[i] = v.quoteFloat;

      const base = i * 4;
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

      this.upsertOffersForSlot(i, edge, q.amountIn, q.amountOut, v.mIn, v.mOut);
    }
    offsets[n * 4] = words.length;

    const emptyU32 = new Uint32Array(0);
    this.session.resetAndEnumerate(
      {
        from: fromArr,
        to: toArr,
        pool: poolArr,
        hasValue: hasValArr,
        valFloat: valFloatArr,
        quoteFloat: quoteFloatArr,
        bigintWords: Uint32Array.from(words),
        bigintOffsets: offsets,
        tokenNames: [...this.tokenNames],
        poolsLen: Math.max(1, this.poolIdByInstance.size),
        signalBuys: emptyU32,
        signalSells: emptyU32,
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
      },
      () => {},
    );
  }

  get edgeCount(): number {
    return this.edgesById.size;
  }

  get quotedEdgeCount(): number {
    return this.quotesById.size;
  }

  get currentSourceBlock(): number {
    return this.sourceBlock;
  }

  get currentSourceBlockHash(): string {
    return this.sourceBlockHash;
  }

  get extraTouchBindingsCount(): number {
    return this.extraPoolBindingDedup.size;
  }

  getEdge(edgeId: string): ShadowEdgeRecord | undefined {
    return this.edgesById.get(edgeId);
  }

  getQuote(edgeId: string): ShadowEdgeQuote | undefined {
    return this.quotesById.get(edgeId);
  }

  /**
   * Atomically persists a gzip-compressed cross-live price checkpoint (all active quotes +
   * canonical sourceBlock/sourceBlockHash + sqlInputSha256 fingerprint) so restarts skip
   * re-scanning already-synced blocks and resume directly at the latest block price state.
   */
  savePriceCheckpoint(input: {
    readonly filePath: string;
    readonly acceptanceAnchorBlock: number;
    readonly sqlInputSha256: string;
  }): { readonly savedQuotes: number; readonly bytes: number; readonly sourceBlock: number } {
    if (this.sourceBlock <= 0 || !/^0x[0-9a-f]{64}$/i.test(this.sourceBlockHash)) {
      throw new Error("cannot save OFA price checkpoint without valid sourceBlock and sourceBlockHash");
    }
    const quotes: Array<[string, string, string] | [string, string, string, string]> = [];
    for (const [edgeId, q] of this.quotesById) {
      if (q.amountIn <= 0n || q.amountOut <= 0n) continue;
      if (q.variantId) {
        quotes.push([edgeId, q.amountIn.toString(), q.amountOut.toString(), q.variantId]);
      } else {
        quotes.push([edgeId, q.amountIn.toString(), q.amountOut.toString()]);
      }
    }
    const payload: OfaPriceCheckpointV1 = {
      version: 1,
      savedAtIso: new Date().toISOString(),
      acceptanceAnchorBlock: input.acceptanceAnchorBlock,
      sqlInputSha256: input.sqlInputSha256,
      sourceBlock: this.sourceBlock,
      sourceBlockHash: this.sourceBlockHash.toLowerCase(),
      quotes,
    };
    const compressed = gzipSync(Buffer.from(JSON.stringify(payload), "utf8"), { level: 3 });
    mkdirSync(dirname(input.filePath), { recursive: true });
    const tmpPath = `${input.filePath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, compressed);
    renameSync(tmpPath, input.filePath);
    return { savedQuotes: quotes.length, bytes: compressed.length, sourceBlock: this.sourceBlock };
  }

  static readPriceCheckpoint(filePath: string): OfaPriceCheckpointV1 | null {
    if (!existsSync(filePath)) return null;
    try {
      const raw = readFileSync(filePath);
      const text = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b
        ? gunzipSync(raw).toString("utf8")
        : raw.toString("utf8");
      const parsed = JSON.parse(text) as Partial<OfaPriceCheckpointV1>;
      if (
        parsed.version !== 1 ||
        typeof parsed.sqlInputSha256 !== "string" ||
        !Number.isSafeInteger(parsed.sourceBlock) ||
        (parsed.sourceBlock ?? 0) <= 0 ||
        typeof parsed.sourceBlockHash !== "string" ||
        !/^0x[0-9a-f]{64}$/i.test(parsed.sourceBlockHash) ||
        !Array.isArray(parsed.quotes)
      ) {
        return null;
      }
      return parsed as OfaPriceCheckpointV1;
    } catch {
      return null;
    }
  }

  /** Set default flashloanable start tokens (e.g. all 212 funding.json assets) for overlay enumeration. */
  setDefaultFundingTokens(tokens: readonly string[]): void {
    const uniq = new Set<string>([WETH_LOWER]);
    for (const t of tokens) {
      if (typeof t === "string" && /^0x[0-9a-f]{40}$/i.test(t)) {
        uniq.add(t.toLowerCase());
      }
    }
    this.defaultFundingTokens = [...uniq];
    this.defaultFundingSet = uniq;
    this.topBuyOffersCache.clear();
    this.topSellOffersCache.clear();
  }

  private getTopSellOffersBucket(
    token: string,
    fundingSet: ReadonlySet<string>,
    useDefaultCache: boolean,
  ): { readonly direct: readonly Offer[]; readonly general: readonly Offer[] } {
    if (useDefaultCache) {
      const cached = this.topSellOffersCache.get(token);
      if (cached) return cached;
    }
    const baseSells = this.sellOffersByToken.get(token);
    if (!baseSells || baseSells.size === 0) {
      const empty = { direct: [], general: [] };
      if (useDefaultCache) this.topSellOffersCache.set(token, empty);
      return empty;
    }
    const directAll: Offer[] = [];
    const generalAll: Offer[] = [];
    for (const s of baseSells.values()) {
      const e = this.edgesById.get(s.edgeId);
      if (e && fundingSet.has(e.tokenOut)) directAll.push(s);
      else generalAll.push(s);
    }
    directAll.sort((x, y) => compareOfferPrice(y, x));
    generalAll.sort((x, y) => compareOfferPrice(y, x));
    const direct = directAll.slice(0, 32);
    const general: Offer[] = [];
    const perNeighbor = new Map<string, number>();
    for (const s of generalAll) {
      if (general.length >= 48) break;
      const nextTok = this.edgesById.get(s.edgeId)?.tokenOut ?? "";
      const cnt = perNeighbor.get(nextTok) ?? 0;
      if (cnt >= 3) continue;
      perNeighbor.set(nextTok, cnt + 1);
      general.push(s);
    }
    const bucket = { direct, general };
    if (useDefaultCache) this.topSellOffersCache.set(token, bucket);
    return bucket;
  }

  private getTopBuyOffersBucket(
    token: string,
    fundingSet: ReadonlySet<string>,
    useDefaultCache: boolean,
  ): { readonly direct: readonly Offer[]; readonly general: readonly Offer[] } {
    if (useDefaultCache) {
      const cached = this.topBuyOffersCache.get(token);
      if (cached) return cached;
    }
    const baseBuys = this.buyOffersByToken.get(token);
    if (!baseBuys || baseBuys.size === 0) {
      const empty = { direct: [], general: [] };
      if (useDefaultCache) this.topBuyOffersCache.set(token, empty);
      return empty;
    }
    const directAll: Offer[] = [];
    const generalAll: Offer[] = [];
    for (const b of baseBuys.values()) {
      const e = this.edgesById.get(b.edgeId);
      if (e && fundingSet.has(e.tokenIn)) directAll.push(b);
      else generalAll.push(b);
    }
    directAll.sort((x, y) => compareOfferPrice(x, y));
    generalAll.sort((x, y) => compareOfferPrice(x, y));
    const direct = directAll.slice(0, 32);
    const general: Offer[] = [];
    const perNeighbor = new Map<string, number>();
    for (const b of generalAll) {
      if (general.length >= 48) break;
      const prevTok = this.edgesById.get(b.edgeId)?.tokenIn ?? "";
      const cnt = perNeighbor.get(prevTok) ?? 0;
      if (cnt >= 3) continue;
      perNeighbor.set(prevTok, cnt + 1);
      general.push(b);
    }
    const bucket = { direct, general };
    if (useDefaultCache) this.topBuyOffersCache.set(token, bucket);
    return bucket;
  }

  getDefaultFundingTokens(): readonly string[] {
    return this.defaultFundingTokens;
  }

  /**
   * Registers verified extra pool/oracle/hook touch bindings (from `protocol-acceptance-receipt.json`
   * `touchBindings` or `StrictProductionRuntimeRoot.sqlExtraPoolTouches`) so Chainlink/oracle feeds,
   * Fluid Liquidity singleton touches, and UniV4 Hook underlying contracts trigger exact edge refreshes
   * identically across BlockScan and OFA-Backrun.
   */
  registerExtraPoolTouches(
    extraTouches: ReadonlyMap<string, readonly ExtraPoolTouchBinding[]>,
  ): number {
    let addedBindings = 0;
    for (const [edgeId, touches] of extraTouches) {
      const edge = this.edgesById.get(edgeId);
      if (!edge || edge.leavesStandingPosition) continue;
      for (const touch of touches) {
        const poolAddress = typeof touch.poolAddress === "string" ? touch.poolAddress.toLowerCase() : "";
        if (!/^0x[0-9a-f]{40}$/.test(poolAddress) || poolAddress === ZERO_ADDR) continue;
        const poolId = touch.poolId ? touch.poolId.toLowerCase() : null;
        const poolNamespace = touch.poolNamespace ? touch.poolNamespace.toLowerCase() : null;
        const isExtraAssetScoped =
          poolId === null &&
          touch.activity?.on.includes("asset-scoped-pool") === true &&
          touch.activity.assets.length > 0;
        if (KNOWN_SCOPED_SINGLETON_ADDRESSES.has(poolAddress) && poolId === null && !isExtraAssetScoped) {
          continue;
        }
        // Skip pure ERC-20 token addresses with unscoped activity so Transfer logs on WETH/USDC never explode false-positive touches!
        if (
          poolId === null &&
          !touch.activity &&
          this.tokenIdByAddr.has(poolAddress)
        ) {
          continue;
        }
        const effectiveActivity: PoolActivityRule | undefined =
          poolId !== null
            ? (touch.activity ?? { on: ["pool-id-event"], assets: [] })
            : touch.activity;
        const actSig = effectiveActivity
          ? `${effectiveActivity.on.join(",")}:${effectiveActivity.assets.join(",")}`
          : "";
        const dedupKey = `${edgeId}|${poolAddress}|${poolId ?? ""}|${poolNamespace ?? ""}|${actSig}`;
        if (!this.extraPoolBindingDedup.has(dedupKey)) {
          this.extraPoolBindingDedup.add(dedupKey);
          this.extraPoolBindings.push({
            poolAddress,
            poolId,
            poolNamespace,
            legId: edgeId,
            stateKey: edgeId,
            ...(effectiveActivity ? { activity: effectiveActivity } : {}),
          });
          addedBindings++;
        }
        const isPureOracleEmitter =
          poolId === null &&
          !KNOWN_SCOPED_SINGLETON_ADDRESSES.has(poolAddress) &&
          !this.tokenIdByAddr.has(poolAddress) &&
          (!touch.activity ||
            (touch.activity.on.includes("log-emitter") &&
              !touch.activity.on.includes("asset-transfer-endpoint") &&
              !touch.activity.on.includes("asset-scoped-pool")));
        if (isPureOracleEmitter) {
          let set = this.oracleTouchToEdges.get(poolAddress);
          if (!set) {
            set = new Set<string>();
            this.oracleTouchToEdges.set(poolAddress, set);
          }
          set.add(edgeId);
        }
      }
    }
    if (addedBindings > 0) {
      this.poolRefreshIndex = new PoolLegRefreshIndex([
        ...this.basePoolBindings,
        ...this.extraPoolBindings,
      ]);
    }
    return addedBindings;
  }

  private resolveValuationPathToWeth(
    tok: string,
  ): readonly { readonly amountIn: bigint; readonly amountOut: bigint }[] | null {
    if (tok === WETH_LOWER || tok === ZERO_ADDR) return [];
    const cached = this.valuationPathCache.get(tok);
    if (cached !== undefined) return cached;

    const bestDirectQuote = (fromTok: string, toTok: string): ShadowEdgeQuote | null => {
      const eids = this.outgoingEdgesByToken.get(fromTok);
      if (!eids) return null;
      let best: ShadowEdgeQuote | null = null;
      for (const eid of eids) {
        const e = this.edgesById.get(eid);
        if (!e || (e.tokenOut !== toTok && !(toTok === WETH_LOWER && e.tokenOut === ZERO_ADDR))) continue;
        const q = this.quotesById.get(eid);
        if (!q || q.amountIn <= 0n || q.amountOut <= 0n) continue;
        if (!best || q.amountOut * best.amountIn > best.amountOut * q.amountIn) {
          best = q;
        }
      }
      return best;
    };

    // 1-hop shortest path wins (identical priority to scanned-profit-token-valuation.ts)
    const hop1 = bestDirectQuote(tok, WETH_LOWER);
    if (hop1) {
      const path = [{ amountIn: hop1.amountIn, amountOut: hop1.amountOut }];
      this.valuationPathCache.set(tok, path);
      return path;
    }

    // 2-hop shortest path
    const out1 = this.outgoingEdgesByToken.get(tok) ?? [];
    let best2: { path: readonly [{ amountIn: bigint; amountOut: bigint }, { amountIn: bigint; amountOut: bigint }]; num: bigint; den: bigint } | null = null;
    const seenMid = new Set<string>();
    for (const eid1 of out1) {
      const e1 = this.edgesById.get(eid1);
      const q1 = this.quotesById.get(eid1);
      if (!e1 || !q1 || q1.amountIn <= 0n || q1.amountOut <= 0n) continue;
      const mid = e1.tokenOut;
      if (mid === tok || seenMid.has(mid)) continue;
      // Pick best tok -> mid first
      const bestTokToMid = bestDirectQuote(tok, mid);
      seenMid.add(mid);
      if (!bestTokToMid) continue;
      const midToWeth = bestDirectQuote(mid, WETH_LOWER);
      if (!midToWeth) continue;
      const num = bestTokToMid.amountOut * midToWeth.amountOut;
      const den = bestTokToMid.amountIn * midToWeth.amountIn;
      if (!best2 || num * best2.den > best2.num * den) {
        best2 = {
          path: [
            { amountIn: bestTokToMid.amountIn, amountOut: bestTokToMid.amountOut },
            { amountIn: midToWeth.amountIn, amountOut: midToWeth.amountOut },
          ],
          num,
          den,
        };
      }
    }
    if (best2) {
      this.valuationPathCache.set(tok, best2.path);
      return best2.path;
    }

    // 3-hop fallback via refIndex mark
    const mark = this.refIndex.marks.get(tok);
    if (mark && mark.den > 0n && mark.num > 0n) {
      const fallbackPath = [{ amountIn: mark.den, amountOut: mark.num }];
      this.valuationPathCache.set(tok, fallbackPath);
      return fallbackPath;
    }
    this.valuationPathCache.set(tok, null);
    return null;
  }

  /**
   * Convert raw units of `tokenAddr` into WETH wei using hop-by-hop integer floor division
   * along the shortest highest-rate quoted path (aligned with `scanned-profit-token-valuation.ts`).
   */
  valueTokenInWeth(tokenAddr: string, rawAmount: bigint): bigint | null {
    if (rawAmount <= 0n) return 0n;
    const tok = tokenAddr.toLowerCase();
    if (tok === WETH_LOWER || tok === ZERO_ADDR) return rawAmount;
    const path = this.resolveValuationPathToWeth(tok);
    if (!path) return null;
    let value = rawAmount;
    for (const step of path) {
      value = (value * step.amountOut) / step.amountIn;
    }
    return value;
  }

  /** Convert a WETH wei notional into raw units of `tokenAddr` using the live DirectedRateReferenceIndex. */
  wethToTokenAmount(tokenAddr: string, wethWei: bigint): bigint | null {
    if (wethWei <= 0n) return 0n;
    const tok = tokenAddr.toLowerCase();
    if (tok === WETH_LOWER) return wethWei;
    const mark = this.refIndex.marks.get(tok);
    if (!mark || mark.num <= 0n || mark.den <= 0n) return null;
    const raw = (wethWei * mark.den) / mark.num;
    return raw > 0n ? raw : null;
  }

  getTokenMark(token: string): RawTokenRate | undefined {
    return this.refIndex.marks.get(token.toLowerCase());
  }

  /**
   * Unified single-implementation log/oracle/V4-Hook classifier switching between
   * `logMode = "block-advance"` (per-block / catch-up log stream) and `logMode = "victim-sim"`
   * (post-victim simulation logs).
   */
  classifyTouchedEdgesFromLogs(
    logs: readonly ObservedLogLike[],
    logMode: LogClassificationMode = "victim-sim",
  ): VictimLogImpact {
    const triggeredEdgeSet = new Set<string>();
    const directPhysicalSet = new Set<string>();
    const triggeredPoolKeys = new Set<string>();
    const skippedNonImpact = new Set<string>();
    const oracleEdgeSet = new Set<string>();
    let hadFallbackManagers = false;

    for (const rawLog of logs) {
      const address = typeof rawLog.address === "string" ? rawLog.address.toLowerCase() : "";
      if (!address) continue;
      const topics = Array.isArray(rawLog.topics) ? rawLog.topics.map((t) => String(t).toLowerCase()) : [];
      const data = typeof rawLog.data === "string" ? rawLog.data.toLowerCase() : "0x";
      const logEvent = { kind: "log" as const, address, topics, data };

      const requireQuoted = logMode === "victim-sim";

      if (this.extraPoolBindings.length > 0) {
        const directObs = observePoolLegRefresh(this.baseOnlyRefreshIndex, logEvent, this.logScopes);
        for (const legId of directObs.directLegIds) {
          const edge = this.edgesById.get(legId);
          if (!edge || edge.leavesStandingPosition || NON_PRICE_IMPACT_TRIGGER_POOLS.has(edge.poolAddress)) continue;
          if (requireQuoted && !this.quotesById.has(legId)) continue;
          directPhysicalSet.add(legId);
        }
      }

      const observed = observePoolLegRefresh(
        this.poolRefreshIndex,
        logEvent,
        this.logScopes,
      );
      if (observed.fallbackManagers.length > 0) {
        hadFallbackManagers = true;
      }
      for (const legId of observed.directLegIds) {
        const edge = this.edgesById.get(legId);
        if (!edge || edge.leavesStandingPosition) continue;
        if (NON_PRICE_IMPACT_TRIGGER_POOLS.has(edge.poolAddress)) {
          if (logMode === "victim-sim") skippedNonImpact.add(edge.poolAddress);
          continue;
        }
        if (requireQuoted && !this.quotesById.has(legId)) continue;
        if (this.extraPoolBindings.length === 0) directPhysicalSet.add(legId);
        triggeredEdgeSet.add(legId);
        triggeredPoolKeys.add(touchedPoolKey(edge.poolAddress, edge.poolId));
      }

      // Also include oracle-dependent & extra-touch edges (e.g. Chainlink feeds affecting Tectonic 0x2d59d767).
      const deps = this.oracleTouchToEdges.get(address);
      if (deps) {
        for (const legId of deps) {
          const edge = this.edgesById.get(legId);
          if (!edge || edge.leavesStandingPosition) continue;
          if (requireQuoted && !this.quotesById.has(legId)) continue;
          if (NON_PRICE_IMPACT_TRIGGER_POOLS.has(edge.poolAddress)) continue;
          oracleEdgeSet.add(legId);
          triggeredEdgeSet.add(legId);
          triggeredPoolKeys.add(touchedPoolKey(edge.poolAddress, edge.poolId));
        }
      }
    }

    // Strict priority order:
    //   1. Direct physical swap/sync pool edges (`directPhysicalSet`)
    //   2. Oracle-dependent vault/feed edges (`oracleEdgeSet`, excluding physical)
    //   3. Indirect router-wrapper extra-touch fan-out (`triggeredEdgeSet` remainder)
    const oracleOnly = [...oracleEdgeSet].filter((id) => !directPhysicalSet.has(id));
    const directAndOracle = [...directPhysicalSet, ...oracleOnly];
    const directAndOracleSet = new Set<string>(directAndOracle);
    const orderedTriggered = [
      ...directAndOracle,
      ...[...triggeredEdgeSet].filter((id) => !directAndOracleSet.has(id)),
    ];

    return {
      triggeredEdgeIds: orderedTriggered,
      directPhysicalEdgeIds: [...directPhysicalSet],
      directTriggeredEdgeIds: directAndOracle,
      triggeredPoolKeys: [...triggeredPoolKeys],
      skippedNonImpactPools: [...skippedNonImpact],
      oracleTriggeredEdgeIds: [...oracleEdgeSet],
      hadFallbackManagers,
    };
  }

  matchVictimLogs(logs: readonly ObservedLogLike[]): VictimLogImpact {
    return this.classifyTouchedEdgesFromLogs(logs, "victim-sim");
  }

  getBlockHistoryEntry(blockNumber: number): ShadowBlockHistoryEntry | undefined {
    for (let i = this.blockHistory.length - 1; i >= 0; i--) {
      if (this.blockHistory[i]!.blockNumber === blockNumber) return this.blockHistory[i]!;
    }
    return undefined;
  }

  /**
   * Collects all dirty edge IDs modified on orphaned blocks strictly after `commonAncestorBlock`,
   * aligned with `blockscan-reorg-activity.ts` so pools modified on an orphaned branch that are
   * NOT traded on the canonical replacement branch are still re-probed and never stuck at orphan prices.
   */
  collectOrphanedDirtyEdges(commonAncestorBlock: number): readonly string[] {
    const out = new Set<string>();
    for (const entry of this.blockHistory) {
      if (entry.blockNumber > commonAncestorBlock) {
        for (const eid of entry.dirtyEdgeIds) out.add(eid);
      }
    }
    return [...out];
  }

  /**
   * Applies a per-block dirty-edge price delta received from Process 1 (BlockScan)
   * over Unix Domain Socket IPC, updating base quotes, reference marks, offers,
   * and the Rust JointGraphSession in-place with zero search overhead.
   */
  applyBlockPriceDelta(
    delta: OfaPriceDeltaMessage,
    meta?: {
      readonly parentHash?: string;
      readonly dirtyEdgeIds?: readonly string[];
      readonly rewindToAncestorBlock?: number;
    },
  ): { applied: number; removed: number } {
    const rateChanges = new Map<string, RawTokenRate | undefined>();
    const removedSlots: number[] = [];
    const updatedEdgeIds = new Set<string>();
    let applied = 0;
    let removed = 0;

    for (const entry of delta.entries) {
      const edge = this.edgesById.get(entry.edgeId);
      if (!edge || edge.leavesStandingPosition) continue;
      if (entry.status === "removed" || entry.amountIn === null || entry.amountOut === null) {
        if (this.quotesById.delete(entry.edgeId)) {
          rateChanges.set(entry.edgeId, undefined);
          this.removeOffers(edge);
          const slot = this.slotByEdgeId.get(entry.edgeId);
          if (slot !== undefined) {
            removedSlots.push(slot);
            this.slotByEdgeId.delete(entry.edgeId);
            this.edgeIdBySlot[slot] = undefined;
            this.freeSlots.push(slot);
          }
          removed++;
        }
        continue;
      }
      const amountIn = BigInt(entry.amountIn);
      const amountOut = BigInt(entry.amountOut);
      if (amountIn <= 0n || amountOut <= 0n) continue;
      const prev = this.quotesById.get(entry.edgeId);
      this.quotesById.set(entry.edgeId, {
        amountIn,
        amountOut,
        ...(prev?.variantId ? { variantId: prev.variantId } : {}),
        ...(prev?.prefixEdgeIds ? { prefixEdgeIds: prev.prefixEdgeIds } : {}),
      });
      rateChanges.set(entry.edgeId, { num: amountOut, den: amountIn });
      updatedEdgeIds.add(entry.edgeId);
      applied++;
    }

    this.sourceBlock = delta.sourceBlock;
    this.sourceBlockHash = delta.sourceBlockHash;

    const cutoff = meta?.rewindToAncestorBlock !== undefined
      ? meta.rewindToAncestorBlock
      : delta.sourceBlock - 1;
    for (let i = this.blockHistory.length - 1; i >= 0; i--) {
      if (this.blockHistory[i]!.blockNumber > cutoff) {
        this.blockHistory.splice(i, 1);
      }
    }
    const recordedDirty = new Set<string>(meta?.dirtyEdgeIds ?? []);
    for (const eid of updatedEdgeIds) recordedDirty.add(eid);
    for (const entry of delta.entries) recordedDirty.add(entry.edgeId);
    this.blockHistory.push({
      blockNumber: delta.sourceBlock,
      blockHash: delta.sourceBlockHash.toLowerCase(),
      parentHash: (meta?.parentHash ?? "").toLowerCase(),
      dirtyEdgeIds: [...recordedDirty],
    });
    while (this.blockHistory.length > 16) {
      this.blockHistory.shift();
    }

    if (rateChanges.size === 0) return { applied: 0, removed: 0 };
    this.valuationPathCache.clear();

    const refUpdate = this.refIndex.update(rateChanges, "dependencies");
    const valueOnlyEdgeIds = new Set<string>();
    for (const tok of refUpdate.changedTokens) {
      const buys = this.buyOffersByToken.get(tok);
      if (buys) {
        for (const eid of buys.keys()) {
          if (!updatedEdgeIds.has(eid) && this.slotByEdgeId.has(eid)) valueOnlyEdgeIds.add(eid);
        }
      }
      const sells = this.sellOffersByToken.get(tok);
      if (sells) {
        for (const eid of sells.keys()) {
          if (!updatedEdgeIds.has(eid) && this.slotByEdgeId.has(eid)) valueOnlyEdgeIds.add(eid);
        }
      }
    }

    const prevTokenCount = this.tokenNames.length;
    const allDeltaIds = [...updatedEdgeIds, ...valueOnlyEdgeIds];
    const m = allDeltaIds.length;
    const indices = new Uint32Array(m);
    const fromArr = new Uint32Array(m);
    const toArr = new Uint32Array(m);
    const poolArr = new Uint32Array(m);
    const hasValArr = new Uint8Array(m);
    const valFloatArr = new Float64Array(m);
    const quoteFloatArr = new Float64Array(m);
    const valueOnlyArr = new Uint8Array(m);
    const slotOrdersArr = new Float64Array(m);
    const offsets = new Uint32Array(m * 4 + 1);
    const words: number[] = [];

    for (let i = 0; i < m; i++) {
      const edgeId = allDeltaIds[i]!;
      const edge = this.edgesById.get(edgeId)!;
      const q = this.quotesById.get(edgeId)!;
      const isValOnly = !updatedEdgeIds.has(edgeId);
      let slot = this.slotByEdgeId.get(edgeId);
      if (slot === undefined) {
        slot = this.freeSlots.length > 0 ? this.freeSlots.pop()! : this.edgeIdBySlot.length;
        this.slotByEdgeId.set(edgeId, slot);
        if (slot === this.edgeIdBySlot.length) {
          this.edgeIdBySlot.push(edgeId);
          const nextOrder = (this.slotOrder.length + 1) * SLOT_ORDER_STEP;
          this.slotOrder.push(nextOrder);
        } else {
          this.edgeIdBySlot[slot] = edgeId;
        }
      }

      const fromId = this.getOrAddTokenId(edge.tokenIn);
      const toId = this.getOrAddTokenId(edge.tokenOut);
      const poolId = this.getOrAddPoolId(edge.instanceKey);
      const v = this.computeValuation(edge, q.amountIn, q.amountOut);

      indices[i] = slot;
      fromArr[i] = fromId;
      toArr[i] = toId;
      poolArr[i] = poolId;
      hasValArr[i] = v.hasValue ? 1 : 0;
      valFloatArr[i] = v.valFloat;
      quoteFloatArr[i] = v.quoteFloat;
      valueOnlyArr[i] = isValOnly ? 1 : 0;
      slotOrdersArr[i] = this.slotOrder[slot]!;

      const base = i * 4;
      offsets[base] = words.length;
      if (!isValOnly) pushBigUintWords(words, q.amountOut);
      offsets[base + 1] = words.length;
      if (!isValOnly) pushBigUintWords(words, q.amountIn);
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
    offsets[m * 4] = words.length;

    const newTokenNames = this.tokenNames.slice(prevTokenCount);
    const emptyU32 = new Uint32Array(0);
    this.session.updateAndEnumerate(
      {
        indices,
        from: fromArr,
        to: toArr,
        pool: poolArr,
        hasValue: hasValArr,
        valFloat: valFloatArr,
        quoteFloat: quoteFloatArr,
        bigintWords: Uint32Array.from(words),
        bigintOffsets: offsets,
        newTokenNames,
        poolsLen: Math.max(1, this.poolIdByInstance.size),
        signalBuys: emptyU32,
        signalSells: emptyU32,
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
        ...(removedSlots.length > 0 ? { removedIndices: Uint32Array.from(removedSlots) } : {}),
        valueOnly: valueOnlyArr,
        slotOrders: slotOrdersArr,
        slotsLen: this.edgeIdBySlot.length,
      },
      () => {},
    );

    return { applied, removed };
  }

  /**
   * Lock-free, read-only post-victim enumeration via Rust `enumerate_with_overlay(&self)`.
   * Generates bidirectional local DirectedPriceSignals on BOTH `edge.tokenOut` (buy side)
   * and `edge.tokenIn` (sell side) for every post-victim updated edge without mutating
   * the base price graph or Rust CSR state.
   */
  enumerateWithPostVictimOverlay(
    updates: readonly OfaPostVictimEdgeQuote[],
    options: OverlayEnumerateOptions = {},
  ): {
    readonly candidates: readonly OfaOverlayCycleCandidate[];
    readonly signalPairs: number;
    readonly elapsedMs: number;
  } {
    const t0 = performance.now();
    const maxHops = options.maxHops ?? 4;
    const minSpreadBps = options.minSpreadBps ?? 1;
    const maxPrefixDrawdownBps = options.maxPrefixDrawdownBps ?? 0;
    const allowRepeatedPools = options.allowRepeatedPools ?? false;
    const allowRepeatedTokens = options.allowRepeatedTokens ?? false;
    const prefixPruningEnabled = options.prefixPruningEnabled ?? true;
    const signalPairsPerSide = options.signalPairsPerSide ?? 12;
    const directClosePerSide = 10;
    const maxCandidates = options.maxCandidates ?? 8;
    // Keep all positive-spread overlaid edges by default so combined "block-N existing skew + victim impact"
    // opportunities are never dropped (compareOfferPrice naturally skips zero-spread degraded edges in O(1)).
    const onlyImprovedSignals = options.onlyImprovedSignals ?? false;
    const deadlineAtMs = options.deadlineAtMs ?? Date.now() + 250;
    const threads = options.threads ?? 4;
    const memoryLimitBytes = options.memoryLimitBytes ?? 128 * 1024 * 1024;
    const useDefaultFundingCache =
      !options.fundingTokens ||
      options.fundingTokens.length === 0 ||
      options.fundingTokens === this.defaultFundingTokens ||
      (options.fundingTokens.length === this.defaultFundingTokens.length &&
        options.fundingTokens.every((t) => this.defaultFundingSet.has(t.toLowerCase())));
    const fundingAddrs = options.fundingTokens && options.fundingTokens.length > 0
      ? options.fundingTokens
      : this.defaultFundingTokens;
    const fundingSet = useDefaultFundingCache
      ? this.defaultFundingSet
      : new Set(fundingAddrs.map((t) => t.toLowerCase()));

    const activeUpdates: Array<{
      slot: number;
      edge: ShadowEdgeRecord;
      amountIn: bigint;
      amountOut: bigint;
      improved: boolean;
      val: ReturnType<ShadowPriceGraph["computeValuation"]>;
      buyOffer?: Offer;
      sellOffer?: Offer;
    }> = [];

    const overlaidByEdgeId = new Map<string, (typeof activeUpdates)[number]>();
    for (const u of updates) {
      if (u.amountIn <= 0n || u.amountOut <= 0n) continue;
      const edge = this.edgesById.get(u.edgeId);
      const slot = this.slotByEdgeId.get(u.edgeId);
      if (!edge || slot === undefined || edge.leavesStandingPosition) continue;
      const baseQ = this.quotesById.get(u.edgeId);
      const improved = !baseQ || u.amountOut * baseQ.amountIn > baseQ.amountOut * u.amountIn;
      const val = this.computeValuation(edge, u.amountIn, u.amountOut);
      let buyOffer: Offer | undefined;
      let sellOffer: Offer | undefined;
      if (val.mIn) {
        const mInFloat = fastPositiveRatioFloat(val.mIn.num, val.mIn.den);
        const priceNum = u.amountIn * val.mIn.num;
        const priceDen = u.amountOut * val.mIn.den;
        const pf = mInFloat / val.quoteFloat;
        buyOffer = {
          edgeId: edge.edgeId,
          slot,
          instanceKey: edge.instanceKey,
          priceNum,
          priceDen,
          priceFloat: pf > 0 && Number.isFinite(pf) ? pf : fastPositiveRatioFloat(priceNum, priceDen),
        };
      }
      if (val.mOut) {
        const mOutFloat = fastPositiveRatioFloat(val.mOut.num, val.mOut.den);
        const priceNum = u.amountOut * val.mOut.num;
        const priceDen = u.amountIn * val.mOut.den;
        const pf = val.quoteFloat * mOutFloat;
        sellOffer = {
          edgeId: edge.edgeId,
          slot,
          instanceKey: edge.instanceKey,
          priceNum,
          priceDen,
          priceFloat: pf > 0 && Number.isFinite(pf) ? pf : fastPositiveRatioFloat(priceNum, priceDen),
        };
      }
      const rec = { slot, edge, amountIn: u.amountIn, amountOut: u.amountOut, improved, val, buyOffer, sellOffer };
      activeUpdates.push(rec);
      overlaidByEdgeId.set(edge.edgeId, rec);
    }

    if (activeUpdates.length === 0) {
      return { candidates: [], signalPairs: 0, elapsedMs: performance.now() - t0 };
    }

    // Build bidirectional local DirectedPriceSignals ONLY around improved overlaid edges (lossless 2x pruning!),
    // while ALL overlaid edges (improved & degraded) remain in overlay_edges so Rust never reads stale base rates.
    const signalBuys: number[] = [];
    const signalSells: number[] = [];
    const seenPairs = new Set<string>();
    const addSignalPair = (buySlot: number, sellSlot: number) => {
      const k = `${buySlot}:${sellSlot}`;
      if (seenPairs.has(k)) return;
      seenPairs.add(k);
      signalBuys.push(buySlot);
      signalSells.push(sellSlot);
    };

    for (const item of activeUpdates) {
      if (onlyImprovedSignals && !item.improved) continue;

      // Side A: overlaid edge is BUY of `edge.tokenOut` (lower buyPrice is better) -> pair with pre-sorted O(K) SELL offers
      if (item.buyOffer) {
        const b = item.buyOffer;
        const directSells: Offer[] = [];
        const generalSells: Offer[] = [];
        const seenSellIds = new Set<string>();
        const considerSell = (effectiveSell: Offer) => {
          if (seenSellIds.has(effectiveSell.edgeId)) return;
          seenSellIds.add(effectiveSell.edgeId);
          if (!allowRepeatedPools && effectiveSell.instanceKey === b.instanceKey) return;
          if (compareOfferPrice(effectiveSell, b) <= 0) return;
          const sellEdge = this.edgesById.get(effectiveSell.edgeId);
          if (sellEdge && fundingSet.has(sellEdge.tokenOut)) {
            directSells.push(effectiveSell);
          } else {
            generalSells.push(effectiveSell);
          }
        };
        const bucket = this.getTopSellOffersBucket(item.edge.tokenOut, fundingSet, useDefaultFundingCache);
        for (const s of bucket.direct) {
          const ov = overlaidByEdgeId.get(s.edgeId);
          const effectiveSell = ov ? ov.sellOffer : s;
          if (effectiveSell) considerSell(effectiveSell);
        }
        for (const s of bucket.general) {
          const ov = overlaidByEdgeId.get(s.edgeId);
          const effectiveSell = ov ? ov.sellOffer : s;
          if (effectiveSell) considerSell(effectiveSell);
        }
        for (const other of activeUpdates) {
          if (other.edge.tokenIn !== item.edge.tokenOut || !other.sellOffer) continue;
          considerSell(other.sellOffer);
        }
        directSells.sort((x, y) => compareOfferPrice(y, x));
        for (const s of directSells.slice(0, directClosePerSide)) {
          addSignalPair(b.slot, s.slot);
        }
        generalSells.sort((x, y) => compareOfferPrice(y, x));
        const perNeighbor = new Map<string, number>();
        let added = 0;
        for (const s of generalSells) {
          if (added >= signalPairsPerSide) break;
          const nextTok = this.edgesById.get(s.edgeId)?.tokenOut ?? "";
          const cnt = perNeighbor.get(nextTok) ?? 0;
          if (cnt >= 2) continue;
          perNeighbor.set(nextTok, cnt + 1);
          addSignalPair(b.slot, s.slot);
          added++;
        }
      }

      // Side B: overlaid edge is SELL of `edge.tokenIn` (higher sellPrice is better) -> pair with pre-sorted O(K) BUY offers
      if (item.sellOffer) {
        const s = item.sellOffer;
        const directBuys: Offer[] = [];
        const generalBuys: Offer[] = [];
        const seenBuyIds = new Set<string>();
        const considerBuy = (effectiveBuy: Offer) => {
          if (seenBuyIds.has(effectiveBuy.edgeId)) return;
          seenBuyIds.add(effectiveBuy.edgeId);
          if (!allowRepeatedPools && effectiveBuy.instanceKey === s.instanceKey) return;
          if (compareOfferPrice(s, effectiveBuy) <= 0) return;
          const buyEdge = this.edgesById.get(effectiveBuy.edgeId);
          if (buyEdge && fundingSet.has(buyEdge.tokenIn)) {
            directBuys.push(effectiveBuy);
          } else {
            generalBuys.push(effectiveBuy);
          }
        };
        const bucket = this.getTopBuyOffersBucket(item.edge.tokenIn, fundingSet, useDefaultFundingCache);
        for (const b of bucket.direct) {
          const ov = overlaidByEdgeId.get(b.edgeId);
          const effectiveBuy = ov ? ov.buyOffer : b;
          if (effectiveBuy) considerBuy(effectiveBuy);
        }
        for (const b of bucket.general) {
          const ov = overlaidByEdgeId.get(b.edgeId);
          const effectiveBuy = ov ? ov.buyOffer : b;
          if (effectiveBuy) considerBuy(effectiveBuy);
        }
        for (const other of activeUpdates) {
          if (other.edge.tokenOut !== item.edge.tokenIn || !other.buyOffer) continue;
          considerBuy(other.buyOffer);
        }
        directBuys.sort((x, y) => compareOfferPrice(x, y));
        for (const b of directBuys.slice(0, directClosePerSide)) {
          addSignalPair(b.slot, s.slot);
        }
        generalBuys.sort((x, y) => compareOfferPrice(x, y));
        const perNeighbor = new Map<string, number>();
        let added = 0;
        for (const b of generalBuys) {
          if (added >= signalPairsPerSide) break;
          const prevTok = this.edgesById.get(b.edgeId)?.tokenIn ?? "";
          const cnt = perNeighbor.get(prevTok) ?? 0;
          if (cnt >= 2) continue;
          perNeighbor.set(prevTok, cnt + 1);
          addSignalPair(b.slot, s.slot);
          added++;
        }
      }
    }

    if (signalBuys.length === 0) {
      return { candidates: [], signalPairs: 0, elapsedMs: performance.now() - t0 };
    }

    // Pack overlaid edges into Rust CompactJointOverlayInput.
    const k = activeUpdates.length;
    const indices = new Uint32Array(k);
    const hasValue = new Uint8Array(k);
    const valFloat = new Float64Array(k);
    const quoteFloat = new Float64Array(k);
    const bigintOffsets = new Uint32Array(k * 4 + 1);
    const words: number[] = [];

    for (let i = 0; i < k; i++) {
      const item = activeUpdates[i]!;
      indices[i] = item.slot;
      hasValue[i] = item.val.hasValue ? 1 : 0;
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
    bigintOffsets[k * 4] = words.length;

    const fundingIds: number[] = [];
    for (const addr of fundingAddrs) {
      const tid = this.tokenIdByAddr.get(addr.toLowerCase());
      if (tid !== undefined) fundingIds.push(tid);
    }

    const dedup = new Map<string, OfaOverlayCycleCandidate>();
    this.session.enumerateWithOverlay(
      {
        indices,
        hasValue,
        valFloat,
        quoteFloat,
        bigintWords: Uint32Array.from(words),
        bigintOffsets,
        signalBuys: Uint32Array.from(signalBuys),
        signalSells: Uint32Array.from(signalSells),
        fundingTokens: Uint32Array.from(fundingIds),
        fundingEmpty: fundingIds.length === 0,
        minSpreadBps,
        maxHops,
        allowRepeatedPools,
        allowRepeatedTokens,
        prefixPruningEnabled,
        maxPrefixDrawdownBps,
        hopTokensPerStep: this.hopTokensPerStep,
        deadlineAtMs,
        threads,
        memoryLimitBytes,
        maxResults: Math.max(32, maxCandidates * 4),
      },
      (slotPath, num, den) => {
        const edgeIds: string[] = [];
        for (const s of slotPath) {
          const eid = this.edgeIdBySlot[s];
          if (!eid) return;
          edgeIds.push(eid);
        }
        const key = edgeIds.join("->");
        if (dedup.has(key)) return;
        const ratio = fastPositiveRatioFloat(num, den);
        const spreadBps = Number.isFinite(ratio) ? (ratio - 1) * 10_000 : 0;
        dedup.set(key, {
          edgeIds,
          spreadNum: num,
          spreadDen: den,
          spreadBps,
          hops: edgeIds.length,
        });
      },
    );

    const sorted = [...dedup.values()]
      .sort((a, b) => {
        const diff = b.spreadNum * a.spreadDen - a.spreadNum * b.spreadDen;
        if (diff !== 0n) return diff > 0n ? 1 : -1;
        return a.hops - b.hops;
      })
      .slice(0, maxCandidates);

    return {
      candidates: sorted,
      signalPairs: signalBuys.length,
      elapsedMs: performance.now() - t0,
    };
  }

  /**
   * Loads the production ShadowPriceGraph directly from the unified acceptance
   * root (0 RPC calls, ~2s cold start): reads `protocol-acceptance-receipt.json`,
   * streams `candidate-instances.ndjson.gz` for active `enforce` families, and
   * hydrates quoted edges from the latest `LivePricingContinuationStore` checkpoint.
   */
  static async loadFromAcceptanceRoot(input: {
    readonly acceptanceRoot: string;
    readonly venuesRoot: string;
    readonly currentHead: number;
    readonly maxAgeBlocks?: number;
    readonly enforcement?: "enforce" | "advisory";
    readonly hopTokensPerStep?: number;
    readonly oracleTouchToEdges?: ReadonlyMap<string, ReadonlySet<string>>;
    readonly priceCheckpointPath?: string;
    /** Optional canonical hash verifier for recent checkpoints (e.g. within 64 blocks of head). */
    readonly verifyCheckpointCanonicalHash?: (blockNumber: number, blockHash: string) => Promise<boolean>;
  }): Promise<{
    readonly graph: ShadowPriceGraph;
    readonly activeSelectors: readonly string[];
    readonly creditSelectors: readonly string[];
    readonly anchorBlock: number;
    readonly ageBlocks: number;
    readonly launchGatePassed: boolean;
    readonly violations: readonly string[];
    readonly sqlInputPath: string;
    readonly sqlInputSha256: string;
    readonly loadedFromCheckpoint: boolean;
    readonly checkpointSourceBlock?: number;
  }> {
    const resolved = resolveUnifiedAcceptanceRuntimeInputs({
      acceptanceRoot: input.acceptanceRoot,
      venuesRoot: input.venuesRoot,
      currentHead: input.currentHead,
      maxAgeBlocks: input.maxAgeBlocks ?? 100_000,
      enforcement: input.enforcement ?? "enforce",
    });

    // Apply active family env flags before building productionPoolLogScopes.
    Object.assign(process.env, resolved.familyEnv);
    const logScopes = productionPoolLogScopes();
    const creditSelectorSet = new Set<string>(
      resolved.creditSelectors.map((s) => s.toLowerCase()),
    );
    const activeSelectorSet = new Set<string>([
      ...resolved.activeSelectors.map((s) => s.toLowerCase()),
      ...creditSelectorSet,
    ]);

    // Load baseline effective mids + perBlockRefreshStateKeys from continuation directory (0 RPC).
    const contDir = join(input.acceptanceRoot, "tables/prices/live-state/continuation");
    const curPath = join(contDir, "current.bin");
    const quotesByEdgeId = new Map<string, ShadowEdgeQuote>();
    const perBlockRefreshEdgeIds: string[] = [];
    let sourceBlock = resolved.tableAnchorBlock;
    let sourceBlockHash = resolved.tableAnchorBlockHash;

    if (existsSync(curPath)) {
      const curRaw = readFileSync(curPath);
      const curObj = deserialize(curRaw.subarray(curRaw.indexOf(0x0a) + 1)) as {
        pointer?: { baseline?: { file?: string } };
      };
      const baseFile = curObj.pointer?.baseline?.file;
      if (baseFile && existsSync(join(contDir, baseFile))) {
        const baseRaw = readFileSync(join(contDir, baseFile));
        const baseObj = deserialize(baseRaw.subarray(baseRaw.indexOf(0x0a) + 1)) as {
          pricing?: {
            pricing?: {
              perBlockRefreshStateKeys?: readonly string[];
              pricingStateKeyByEdgeKey?: Map<string, string>;
              effectiveMids?: {
                source?: { number?: number; hash?: string };
                rows?: Map<
                  string,
                  {
                    status: string;
                    amountIn: bigint | null;
                    amountOut: bigint | null;
                    executionVerification?: { variantId?: string };
                  }
                >;
              };
            };
          };
        };
        const pricingObj = baseObj.pricing?.pricing;
        if (Array.isArray(pricingObj?.perBlockRefreshStateKeys) && pricingObj.perBlockRefreshStateKeys.length > 0) {
          const perBlockKeySet = new Set(pricingObj.perBlockRefreshStateKeys);
          if (pricingObj.pricingStateKeyByEdgeKey instanceof Map) {
            for (const [edgeId, stateKey] of pricingObj.pricingStateKeyByEdgeKey) {
              if (perBlockKeySet.has(stateKey) || perBlockKeySet.has(edgeId)) {
                perBlockRefreshEdgeIds.push(edgeId);
              }
            }
          } else {
            for (const k of perBlockKeySet) perBlockRefreshEdgeIds.push(k);
          }
        }
        const effMids = pricingObj?.effectiveMids;
        if (effMids?.source?.number) sourceBlock = effMids.source.number;
        if (effMids?.source?.hash) sourceBlockHash = effMids.source.hash;
        if (effMids?.rows) {
          for (const [edgeId, row] of effMids.rows) {
            if (
              row.status === "quoted" &&
              typeof row.amountIn === "bigint" &&
              typeof row.amountOut === "bigint" &&
              row.amountIn > 0n &&
              row.amountOut > 0n
            ) {
              quotesByEdgeId.set(edgeId, {
                amountIn: row.amountIn,
                amountOut: row.amountOut,
                ...(row.executionVerification?.variantId
                  ? { variantId: row.executionVerification.variantId }
                  : {}),
              });
            }
          }
        }
      }
    }

    // Cross-live OFA price checkpoint overlay: if a verified, strictly newer checkpoint exists
    // for the exact same `sqlInputSha256` topology and <= currentHead, resume directly from it!
    let loadedFromCheckpoint = false;
    let checkpointSourceBlock: number | undefined;
    if (input.priceCheckpointPath) {
      const ckpt = ShadowPriceGraph.readPriceCheckpoint(input.priceCheckpointPath);
      const minExpectedQuotes = Math.floor(quotesByEdgeId.size * 0.5);
      if (
        ckpt &&
        ckpt.sqlInputSha256 === resolved.sqlInputSha256 &&
        ckpt.sourceBlock > sourceBlock &&
        ckpt.sourceBlock <= input.currentHead &&
        ckpt.quotes.length >= minExpectedQuotes
      ) {
        let canonicalOk = true;
        if (input.verifyCheckpointCanonicalHash) {
          canonicalOk = await input
            .verifyCheckpointCanonicalHash(ckpt.sourceBlock, ckpt.sourceBlockHash)
            .catch(() => false);
        }
        if (canonicalOk) {
          const ckptQuotes = new Map<string, ShadowEdgeQuote>();
          for (const tuple of ckpt.quotes) {
            if (!Array.isArray(tuple) || tuple.length < 3) continue;
            const [edgeId, inStr, outStr, variantId] = tuple;
            try {
              const amountIn = BigInt(inStr);
              const amountOut = BigInt(outStr);
              if (amountIn > 0n && amountOut > 0n) {
                ckptQuotes.set(edgeId, {
                  amountIn,
                  amountOut,
                  ...(typeof variantId === "string" && variantId ? { variantId } : {}),
                });
              }
            } catch {
              // Skip malformed numeric entry
            }
          }
          if (ckptQuotes.size >= minExpectedQuotes) {
            quotesByEdgeId.clear();
            for (const [k, v] of ckptQuotes) quotesByEdgeId.set(k, v);
            sourceBlock = ckpt.sourceBlock;
            sourceBlockHash = ckpt.sourceBlockHash.toLowerCase();
            loadedFromCheckpoint = true;
            checkpointSourceBlock = ckpt.sourceBlock;
          }
        }
      }
    }

    const items: ShadowGraphInitEdge[] = [];
    const candPath = join(input.acceptanceRoot, "tables/edges/candidate-instances.ndjson.gz");
    const rl = createInterface({
      input: createReadStream(candPath).pipe(createGunzip()),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      if (!line) continue;
      const row = JSON.parse(line) as {
        candidateInstanceKey: string;
        chainId: number;
        selector: string;
        poolAddress: string;
        poolId?: string | null;
        poolNamespace?: string | null;
        tokenIn: string;
        tokenOut: string;
        leavesStandingPosition?: boolean;
      };
      const sel = row.selector.toLowerCase();
      if (!activeSelectorSet.has(sel)) continue;
      if (row.chainId !== 1) continue;
      const poolAddress = row.poolAddress.toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(poolAddress) || poolAddress === ZERO_ADDR) continue;
      const poolId = row.poolId ? row.poolId.toLowerCase() : null;
      const poolNamespace = row.poolNamespace ? row.poolNamespace.toLowerCase() : null;
      const instanceKey = poolId ? `${poolAddress}:${poolId}` : poolAddress;
      const quote = quotesByEdgeId.get(row.candidateInstanceKey);
      items.push({
        edge: {
          edgeId: row.candidateInstanceKey,
          selector: sel,
          poolAddress,
          poolId,
          poolNamespace,
          instanceKey,
          tokenIn: row.tokenIn.toLowerCase(),
          tokenOut: row.tokenOut.toLowerCase(),
          leavesStandingPosition: Boolean(row.leavesStandingPosition) || creditSelectorSet.has(sel),
          ...(quote?.variantId ? { variantId: quote.variantId } : {}),
        },
        ...(quote ? { quote } : {}),
      });
    }

    const graph = new ShadowPriceGraph({
      items,
      logScopes,
      oracleTouchToEdges: input.oracleTouchToEdges,
      perBlockRefreshEdgeIds,
      hopTokensPerStep: input.hopTokensPerStep ?? 0,
      sourceBlock,
      sourceBlockHash,
    });

    try {
      const touchBindings = resolveVerifiedTouchBindingsFromEnvOrReceipt({
        receiptPath: join(input.acceptanceRoot, "protocol-acceptance-receipt.json"),
      });
      if (touchBindings?.sqlExtraPoolTouches.size) {
        graph.registerExtraPoolTouches(touchBindings.sqlExtraPoolTouches);
      }
    } catch {
      // Optional in synthetic unit fixtures lacking a touchBindings sidecar.
    }

    return {
      graph,
      activeSelectors: resolved.activeSelectors,
      creditSelectors: resolved.creditSelectors,
      anchorBlock: resolved.tableAnchorBlock,
      ageBlocks: resolved.ageBlocks,
      launchGatePassed:
        resolved.ageBlocks <= (input.maxAgeBlocks ?? ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS) &&
        resolved.acceptanceViolations.length === 0,
      violations: resolved.acceptanceViolations,
      sqlInputPath: resolved.sqlInputPath,
      sqlInputSha256: resolved.sqlInputSha256,
      loadedFromCheckpoint,
      ...(checkpointSourceBlock !== undefined ? { checkpointSourceBlock } : {}),
    };
  }
}
