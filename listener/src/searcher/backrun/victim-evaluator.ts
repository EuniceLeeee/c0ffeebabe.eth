import { readFileSync } from "node:fs";
import { ethers } from "ethers";
import {
  buildOptimalWethSweepCalldata,
  buildWethProfitGuardCalldata,
  canUseFastV3WethSweep,
  minPostRefundGasUnits,
  resolveCoinbaseSweepGasOverhead,
  supportsBotVmNativeCoinbaseSweep,
  supportsBotVmV3FastOpcodes,
  type WethSweepEncodingMode,
} from "../../shared/coinbase-bribe.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { prepareGzipJsonRpcFetchInit } from "../../shared/rpc/gzip-json-rpc-provider.js";
import { computeSubmissionFees, selectOptimalWethBribeMode } from "../../shared/submission-fees.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { nextBlockBaseFee } from "../ev-evaluator.js";
import { evaluateStandingGuard } from "../standing-guard.js";
import type { SimulationResult } from "../simulator/botvm-simulator.js";
import {
  getStaticLoweringReceipt,
  type EthSimulateV1PrefixCall,
  type EthSimulateV1Simulator,
  type StaticLoweringSimReceipt,
} from "../simulator/eth-simulate-v1.js";
import {
  MIN_PHYSICAL_ARB_GAS_FLOOR,
  runFinalSimWithLowering,
} from "../simulator/final-sim-lowering.js";
import { selectParabolicGuidedProbes, type ParabolicAmountSample } from "../simulator/sim-amount-search.js";
import {
  buildSolverBatchItem,
  buildSolverBatchOwnerCode,
  decodeSolverBatchReturnData,
  encodeSolverBatchCalldata,
  SOLVER_BATCH_ITEM_GAS_CAP,
  SOLVER_BATCH_MAX_ITEMS_PER_CALL,
  type CompiledSolverBatchItem,
} from "../simulator/solver-batch-probe.js";
import {
  buildBatchProbeOwnerCode,
  buildBatchRecorderCode,
  decodeStartupBatchReturnData,
  encodeStartupBatchCalldata,
  STARTUP_BATCH_ITEM_GAS_CAP,
  STARTUP_BATCH_MAX_ITEMS_PER_CALL,
  type CompiledStartupBatchItem,
} from "../simulator/startup-prefix-batch-probe.js";
import type { StartupPrefixInput } from "../simulator/startup-prefix-program.js";
import type { ResolvedPlan } from "../solver/solver.js";
import {
  isNonEmptyStateDiffOverrides,
  mergeExternalStateDiffWithInternal,
  type SanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { CycleFlashRotationCandidate } from "./backrun-route-compiler.js";
import type { BackrunOverlayGraph } from "./backrun-overlay-graph.js";
import type { ObservedLogLike, VictimLogImpact } from "./victim-touch.js";
import {
  parseHexQuantity,
  toHexQuantity,
  type BackrunBlockHeader,
  type BackrunCollector,
  type BackrunOverlayCycleCandidate,
  type BackrunPendingTxEvent,
  type BackrunPostVictimEdgeQuote,
} from "./types.js";

const WETH_LOWER = ADDR.WETH.toLowerCase();
const OWNER_SIM_BALANCE_HEX = toHexQuantity(10_000n * 10n ** 18n);
const DEFAULT_BOT_TX_GAS = 0x1000000n;
const DEFAULT_BATCH_TX_GAS = 0xf00000n;
const VIRTUAL_DRYRUN_WALLET_BALANCE_WEI = 100n * 10n ** 18n;
const DEFAULT_ROUND3B_TAIL_BUDGET_MS = 350;

/**
 * Non-zero, code-free sentinel feeRecipient used inside mock/fallback Round 3b eth_simulateV1
 * so `block.coinbase` (opcode 0x41) resolves cleanly without aliasing zero address or any participant.
 */
export const BACKRUN_COINBASE_SENTINEL = "0x000000000000000000000000000000000000c01b";

const BALANCE_PAIR_OBSERVER = "0x000000000000000000000000000000000000b0b5";
const BALANCE_PAIR_SENDER = "0x000000000000000000000000000000000000b0b6";

function buildBalancePairObserverCode(owner: string, coinbase: string): string {
  const o = owner.toLowerCase().replace(/^0x/, "");
  const c = coinbase.toLowerCase().replace(/^0x/, "");
  if (o.length !== 40 || c.length !== 40) throw new Error("invalid observer addresses");
  return `0x73${o}315f5273${c}3160205260405ff3`;
}

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly method: string;
  readonly params: readonly unknown[];
}

export interface JsonRpcResponse {
  readonly jsonrpc?: string;
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string; readonly data?: unknown };
}

export interface BackrunRpcTransport {
  postBatch(requests: readonly JsonRpcRequest[], signal?: AbortSignal): Promise<readonly JsonRpcResponse[]>;
  postSingle(request: JsonRpcRequest, signal?: AbortSignal): Promise<JsonRpcResponse>;
}

/** Lightweight HTTP JSON-RPC transport with bounded concurrency semaphore + gzip payload support. */
export function createHttpBackrunRpcTransport(rpcUrl: string, maxConcurrency = 16): BackrunRpcTransport {
  let inFlight = 0;
  const queue: Array<() => void> = [];
  const acquire = async (signal?: AbortSignal): Promise<void> => {
    signal?.throwIfAborted();
    if (inFlight < maxConcurrency) {
      inFlight++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = queue.indexOf(grant);
        if (idx !== -1) queue.splice(idx, 1);
        reject(signal?.reason ?? new Error("RPC acquire aborted"));
      };
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        inFlight++;
        resolve();
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(grant);
    });
  };
  const release = () => {
    inFlight--;
    queue.shift()?.();
  };

  const post = async (payload: unknown, signal?: AbortSignal): Promise<unknown> => {
    await acquire(signal);
    try {
      const prepared = prepareGzipJsonRpcFetchInit(rpcUrl, JSON.stringify(payload));
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: prepared.headers,
        body: prepared.body as unknown as BodyInit,
        signal,
      });
      if (!res.ok) {
        throw new Error(`RPC HTTP ${res.status}`);
      }
      return await res.json();
    } finally {
      release();
    }
  };

  return {
    async postSingle(request, signal) {
      return (await post(request, signal)) as JsonRpcResponse;
    },
    async postBatch(requests, signal) {
      const raw = await post(requests, signal);
      if (!Array.isArray(raw)) throw new Error("RPC batch response is not an array");
      const byId = new Map<number, JsonRpcResponse>();
      for (const item of raw as JsonRpcResponse[]) {
        if (typeof item.id === "number") byId.set(item.id, item);
      }
      return requests.map((req) => byId.get(req.id) ?? { id: req.id, error: { code: -32000, message: "missing batch item" } });
    },
  };
}

/**
 * Pluggable route compiler backed in production by `StrictProductionRuntimeRoot` +
 * `EthSimulateV1Simulator` + BotVM v3 static lowering & multi-start deepest flashloan rotation.
 */
export interface BackrunRouteCompiler {
  readonly executorAddress: string;
  readonly ownerAddress: string;
  readonly executorRuntimeCode?: string;
  readonly preferRawEntry?: boolean;
  readonly nativeCoinbaseSweepSupported?: boolean;
  readonly fastV3SweepSupported?: boolean;
  readonly supportedFundingTokens?: readonly string[];
  readonly simulator?: EthSimulateV1Simulator;
  advanceHeadSource?(source: CanonicalSource): void;
  isEdgeFastReady?(edgeId: string): boolean;
  prepareEdges?(edgeIds: readonly string[], signal?: AbortSignal): Promise<void>;
  compileStartupPrefixInput?(edgeId: string): StartupPrefixInput | null;
  compileQuoteProbeItem?(edgeId: string): CompiledStartupBatchItem | null;
  resolveCycleFlashRotations?(
    edgeIds: readonly string[],
    maxRotations?: number,
  ): readonly CycleFlashRotationCandidate[];
  resolveCycleFlashRotation?(
    edgeIds: readonly string[],
  ): {
    readonly rotatedEdgeIds: readonly string[];
    readonly flashToken: string;
    readonly maxFlashAmount?: bigint;
    readonly maxFlashAmountWeth?: bigint;
  } | null;
  compileCycleExecution(input: {
    readonly edgeIds: readonly string[];
    readonly amountInWeth: bigint;
    readonly amountIn?: bigint;
    readonly sourceBlock: number;
    readonly sourceBlockHash: string;
    readonly alreadyRotated?: boolean;
    readonly quoteOverrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>;
  }): {
    readonly executeCalldataHex: string;
    readonly profitToken: string;
    readonly rotatedEdgeIds?: readonly string[];
    readonly maxFlashAmount?: bigint;
    readonly maxFlashAmountWeth?: bigint;
    readonly plan?: ResolvedPlan;
    readonly leavesStandingPosition?: boolean;
  } | null;
}

export interface Round2ProbeMeasurement {
  readonly quotes: readonly BackrunPostVictimEdgeQuote[];
  readonly attemptedEdgeIds: readonly string[];
  readonly failedEdgeIds: readonly string[];
  readonly deferredEdgeIds: readonly string[];
  readonly cappedEdgeIds: readonly string[];
  readonly round2Ms: number;
}

export interface BackrunEvaluatedWave {
  readonly wave: 1 | 2;
  readonly victimTxHash: string;
  readonly targetBlock: number;
  readonly replacementUuid: string;
  readonly parentBlockHash?: string;
  readonly originHeadNumber?: number;
  readonly sourceGeneration?: number;
  readonly victimSource?: BackrunPendingTxEvent["source"] | "builder-state-stream";
  readonly prefixTxCount?: number;
  readonly chainedPriorNonce?: bigint;
  readonly decisionId?: string;
  readonly bucket?: "public-a" | "public-b-pamm" | "mev-blocker" | "state-stream";
  readonly edgeIds: readonly string[];
  readonly amountInWeth: bigint;
  readonly profitToken?: string;
  readonly expectedGrossProfitRaw?: bigint;
  readonly bribeMode?: "coinbase-transfer" | "gas-priority-fee";
  readonly maxPriorityFeePerGas?: bigint;
  readonly fastV3SweepSupported?: boolean;
  readonly preWethBalance?: bigint;
  readonly sweepMode?: WethSweepEncodingMode;
  readonly loweredMode?: string;
  readonly loweredSavedGas?: bigint;
  readonly executeCalldataHex: string;
  readonly sweepCalldataHex: string;
  readonly expectedGrossProfitWeth: bigint;
  readonly expectedBaseGasCostWei: bigint;
  readonly coinbaseBidWei: bigint;
  readonly expectedNetProfitWei: bigint;
  readonly gasUsed: bigint;
  readonly nextBaseFeePerGas: bigint;
  readonly evalMs: number;
}

export type BackrunEvaluationOutcome =
  | "already_mined_or_replaced"
  | "known_block_revert_cached"
  | "max_fee_below_next_base_fee"
  | "queued_nonce_deferred"
  | "nonce_too_high"
  | "victim_reverted"
  | "no_impacted_pools"
  | "impacted_pools_observed_no_compiler"
  | "no_probeable_edges"
  | "no_overlay_cycles"
  | "no_profitable_amount"
  | "final_verification_failed"
  | "net_profit_below_threshold"
  | "profitable_opportunity"
  | "standing_position_unauthorized"
  | "deadline_or_aborted"
  | "rpc_error";

export interface BackrunRound2FunnelStats {
  readonly resolved: number;
  readonly eligible: number;
  readonly deduplicated: number;
  readonly cached: number;
  readonly capped: number;
  readonly compiled: number;
  readonly simulated: number;
  readonly positive: number;
  readonly enumerated: number;
  readonly finalSim: number;
  readonly submitted: number;
}

export interface BackrunEvaluationDiagnostics {
  readonly cyclesTested: number;
  readonly trialsSimulated: number;
  readonly bestGrossWeth: bigint;
  readonly bestGasUsed: bigint;
  readonly flashToken?: string;
  readonly loweredMode?: string;
  readonly loweredSavedGas?: bigint;
  readonly sweepMode?: WethSweepEncodingMode;
  readonly round2Funnel?: BackrunRound2FunnelStats;
}

export interface PublicPammOverlaySnapshotView {
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly snapshotSeq: number;
  readonly headNumber: number;
  readonly headHash: string;
  readonly targetBlock: number;
  readonly targetSlot: number | null;
  readonly graphGeneration: number;
  readonly feeRecipient?: string;
  readonly hasTrustedMetadata: boolean;
  readonly stateDiffDigest: string;
  readonly mergedStateDiff: SanitizedStateDiffOverrides;
  readonly quotes: readonly BackrunPostVictimEdgeQuote[];
  readonly disabledEdgeIds: readonly string[];
  readonly publishedAtMs: number;
  readonly earliestExpiresAtMs: number;
}

export type BucketBDecisionReason =
  | "submitted_dual_dominant"
  | "submitted_a_no_solution"
  | "skipped_not_public_mempool"
  | "skipped_multi_tx_prefix"
  | "skipped_concurrency_busy"
  | "skipped_no_fresh_overlay"
  | "skipped_victim_state_diff_order_conflict"
  | "skipped_no_unconflicted_passive_quotes"
  | "no_dual_role_cycles"
  | "no_profitable_b_wave"
  | "dropped_a_timeout_or_unresolved"
  | "dropped_not_strictly_dominant_over_a"
  | "dropped_overlay_expired_or_stale_head";

export interface BucketBEvaluationSummary {
  readonly attempted: boolean;
  readonly decision: BucketBDecisionReason;
  readonly decisionId: string;
  readonly passiveQuotesCount: number;
  readonly overlayCandidatesCount: number;
  readonly bestAWave?: { readonly coinbaseBidWei: bigint; readonly expectedNetProfitWei: bigint };
  readonly bestBWave?: BackrunEvaluatedWave;
  readonly submittedBWave?: BackrunEvaluatedWave;
  readonly enqueueAccepted?: boolean;
  readonly timingsMs: {
    readonly enumerate?: number;
    readonly total: number;
  };
}

export interface PublicBucketBOptions {
  readonly getFreshOverlay: (head: BackrunBlockHeader) => PublicPammOverlaySnapshotView | null;
  /**
   * Optional multi-stream accessor returning independent per-stream fresh overlays
   * (e.g. `bombora` and `titan-eu`). Evaluated in strict per-stream isolation —
   * NEVER merged across streams! Falls back to `[getFreshOverlay(head)]` when omitted.
   */
  readonly getFreshOverlays?: (head: BackrunBlockHeader) => readonly PublicPammOverlaySnapshotView[];
  readonly onBucketBWaveReady: (
    wave: BackrunEvaluatedWave,
    context: {
      readonly overlay: PublicPammOverlaySnapshotView;
      readonly checkOverlayStillValid: () => string | null;
    },
  ) => Promise<unknown> | unknown;
  readonly maxConcurrentBucketB?: number;
}

export interface BackrunEvaluationReport {
  readonly victimTxHash: string;
  readonly outcome: BackrunEvaluationOutcome;
  readonly targetBlock: number;
  readonly chainedPriorNonce?: bigint;
  readonly onChainNonce?: bigint;
  readonly impact?: VictimLogImpact;
  readonly probedEdgesCount?: number;
  readonly overlayCandidatesCount?: number;
  readonly topCandidates?: readonly BackrunOverlayCycleCandidate[];
  readonly winningWave?: BackrunEvaluatedWave;
  readonly diagnostics?: BackrunEvaluationDiagnostics;
  readonly round2Funnel?: BackrunRound2FunnelStats;
  readonly bucketB?: BucketBEvaluationSummary;
  readonly timingsMs: {
    readonly total: number;
    readonly round1?: number;
    readonly round2?: number;
    readonly enumerate?: number;
    /** TS seed-pair phase / Rust DFS phase of `enumerate`. */
    readonly enumerateSeed?: number;
    readonly enumerateRust?: number;
    readonly enumerateSeedLocal?: number;
    readonly enumerateSeedEndpoint?: number;
    readonly round3a?: number;
    readonly round3b?: number;
  };
  readonly errorMessage?: string;
}

export interface VictimOverlayEvaluatorOptions {
  readonly rpc: BackrunRpcTransport;
  readonly graph: BackrunOverlayGraph;
  /** Shared BlockScan log-to-edge interpretation applied to victim-simulation logs. */
  readonly classifyVictimLogs: (
    logs: readonly ObservedLogLike[],
    source: { readonly number: number; readonly hash: string },
  ) => VictimLogImpact;
  /** Credit-live marker; cycles leaving a standing position are admitted only when present. */
  readonly standingMarkerPath: string;
  readonly collector?: Pick<BackrunCollector, "recordBlockRevert" | "isKnownBlockRevert" | "getPendingSenderTx">;
  readonly routeCompiler?: BackrunRouteCompiler;
  readonly simRejectCache?: BlockScanSimRejectCache;
  readonly bribeBps?: number;
  readonly minNetProfitWei?: bigint;
  readonly maxHops?: number;
  readonly minSpreadBps?: number;
  readonly maxCyclesToEvaluate?: number;
  readonly coarseGridWeth?: readonly bigint[];
  readonly evalBudgetMs?: number;
  readonly round3bTailBudgetMs?: number;
  readonly enableWave2Refine?: boolean;
  /** When true (default), Builder HTTP channels (`builder-state-stream`, `public-mempool`)
   *  verify Tier-1 static lowering BEFORE dispatching Wave 1 (`single-lowered`, ~15–25ms local
   *  Reth sim) so we never clog builder HTTP lanes with bloated unlowered raw BotVM bundles.
   *  Falls back cleanly to `unloweredSim` if lowering fails or hits its sub-timeout. */
  readonly builderChannelLowerFirst?: boolean;
  readonly getOwnerAvailableEthWei?: () => bigint | null;
  readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<unknown> | unknown;
  readonly publicBucketB?: PublicBucketBOptions;
  /** Optional post-victim claim check hook (automatically active whenever any Claim selector family is enabled). */
  readonly onVictimLogsClaimCheck?: (input: {
    readonly victimTx: BackrunPendingTxEvent;
    readonly head: BackrunBlockHeader;
    readonly nextBaseFee: bigint;
    readonly victimLogs: readonly ObservedLogLike[];
    readonly prefixVictimCalls: readonly EthSimulateV1PrefixCall[];
    readonly ethPrefixCalls: readonly EthSimulateV1PrefixCall[];
    readonly emitWave: (wave: BackrunEvaluatedWave) => Promise<void>;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
  }) => Promise<BackrunEvaluatedWave | null>;
}

/** 6-point log-spaced coarse grid spanning 0.01 WETH (micro swaps) through 64 WETH (whale trades). */
export const DEFAULT_COARSE_GRID_WETH: readonly bigint[] = [
  10_000_000_000_000_000n,     // 0.01 WETH
  60_000_000_000_000_000n,     // 0.06 WETH
  350_000_000_000_000_000n,    // 0.35 WETH
  2_000_000_000_000_000_000n,  // 2.0 WETH
  11_000_000_000_000_000_000n, // 11.0 WETH
  64_000_000_000_000_000_000n, // 64.0 WETH
];

/** Computes exact EIP-1559 effective gas price `min(maxFeePerGas, nextBaseFee + maxPriorityFeePerGas)`. */
export function computeVictimEffectiveGasPrice(tx: BackrunPendingTxEvent, nextBaseFee: bigint): bigint {
  const maxFee = parseHexQuantity(tx.maxFeePerGas ?? tx.gasPrice);
  const maxPrio = parseHexQuantity(tx.maxPriorityFeePerGas) ?? 0n;
  if (maxFee === null || maxFee <= 0n) return nextBaseFee;
  const candidate = nextBaseFee + maxPrio;
  return maxFee < candidate ? maxFee : candidate;
}

/** Builds an `eth_simulateV1` call object preserving EIP-7702 `authorizationList` & `accessList`. */
export function buildVictimSimCall(
  tx: BackrunPendingTxEvent,
  options?: { readonly gasPriceHex?: string },
): Record<string, unknown> {
  const call: Record<string, unknown> = {
    from: tx.from,
    to: tx.to,
    data: tx.data,
    value: tx.value || "0x0",
    gas: tx.gas || "0x1000000",
    gasPrice: options?.gasPriceHex ?? "0x0",
  };
  if (tx.type) call.type = tx.type;
  if (tx.accessList && tx.accessList.length > 0) {
    call.accessList = tx.accessList;
  }
  if (tx.authorizationList && tx.authorizationList.length > 0) {
    call.authorizationList = tx.authorizationList;
  }
  if (tx.blobVersionedHashes && tx.blobVersionedHashes.length > 0) {
    call.blobVersionedHashes = tx.blobVersionedHashes;
  }
  return call;
}

/** Builds a canonical `EthSimulateV1PrefixCall` for `EthSimulateV1Simulator` Victim-Overlay mode. */
export function buildVictimPrefixCall(tx: BackrunPendingTxEvent, nextBaseFee: bigint): EthSimulateV1PrefixCall {
  const effGasPrice = computeVictimEffectiveGasPrice(tx, nextBaseFee);
  return {
    from: tx.from,
    to: tx.to ?? "0x0000000000000000000000000000000000000000",
    data: tx.data,
    value: tx.value || "0x0",
    gas: tx.gas || "0x1000000",
    gasPrice: toHexQuantity(effGasPrice),
    ...(tx.type ? { type: tx.type } : {}),
    ...(tx.accessList && tx.accessList.length > 0
      ? { accessList: tx.accessList }
      : {}),
    ...(tx.authorizationList && tx.authorizationList.length > 0
      ? { authorizationList: tx.authorizationList as unknown as readonly Record<string, unknown>[] }
      : {}),
    ...(tx.blobVersionedHashes && tx.blobVersionedHashes.length > 0
      ? { blobVersionedHashes: tx.blobVersionedHashes }
      : {}),
  };
}

function decodeBalancePair(returnData: string): { ownerBal: bigint; coinbaseBal: bigint } | null {
  if (typeof returnData !== "string" || !/^0x[0-9a-fA-F]{128}$/.test(returnData)) return null;
  return {
    ownerBal: BigInt(`0x${returnData.slice(2, 66)}`),
    coinbaseBal: BigInt(`0x${returnData.slice(66, 130)}`),
  };
}

interface SolverTrial {
  readonly cycleIndex: number;
  readonly routeId: string;
  readonly edgeIds: readonly string[];
  readonly profitToken: string;
  readonly amountInRaw: bigint;
  readonly amountInWeth: bigint;
  readonly seedAmountRaw: bigint;
  readonly maxFlashAmount: bigint;
  readonly executeCalldataHex: string;
  readonly plan?: ResolvedPlan;
  readonly item?: CompiledSolverBatchItem;
}

interface CoarseWinner {
  readonly trial: SolverTrial;
  readonly grossProfitRaw: bigint;
  readonly grossProfitWeth: bigint;
  readonly preProfitTokenBalance?: bigint;
  readonly gasUsed: bigint;
  readonly estNetWei: bigint;
}

export class VictimOverlayEvaluator {
  private readonly bribeBps: bigint;
  private readonly minNetProfitWei: bigint;
  private readonly maxHops: number;
  private readonly minSpreadBps: number;
  private readonly maxCyclesToEvaluate: number;
  private readonly coarseGridWeth: readonly bigint[];
  private readonly evalBudgetMs: number;
  private readonly round3bTailBudgetMs: number;
  private readonly enableWave2Refine: boolean;
  private readonly builderChannelLowerFirst: boolean;
  private readonly simRejectCache: BlockScanSimRejectCache;
  private lastRejectCacheBlock = -1;
  private lastRejectCacheHash = "";
  private activeBucketBCount = 0;

  private computeCappedBribeWei(distributable: bigint): bigint {
    if (distributable <= this.minNetProfitWei) return 0n;
    const maxAllowed = distributable - this.minNetProfitWei;
    const rawBid = (distributable * this.bribeBps) / 10_000n;
    return rawBid > maxAllowed ? maxAllowed : rawBid;
  }

  constructor(private readonly opts: VictimOverlayEvaluatorOptions) {
    const bps = opts.bribeBps ?? 9900;
    if (!Number.isInteger(bps) || bps < 0 || bps > 9999) {
      throw new Error(`backrun bribeBps must be an integer in [0, 9999], got ${bps}`);
    }
    this.bribeBps = BigInt(bps);
    this.minNetProfitWei = opts.minNetProfitWei ?? 1_000_000_000_000n; // 0.000001 ETH (+EV floor aligned with BlockScan)
    this.maxHops = opts.maxHops ?? 4;
    this.minSpreadBps = opts.minSpreadBps ?? 2;
    this.maxCyclesToEvaluate = Math.max(1, Math.min(6, opts.maxCyclesToEvaluate ?? 4));
    this.coarseGridWeth = opts.coarseGridWeth ?? DEFAULT_COARSE_GRID_WETH;
    this.evalBudgetMs = opts.evalBudgetMs ?? 450;
    this.round3bTailBudgetMs = Math.max(100, opts.round3bTailBudgetMs ?? DEFAULT_ROUND3B_TAIL_BUDGET_MS);
    this.enableWave2Refine = opts.enableWave2Refine ?? true;
    this.builderChannelLowerFirst =
      opts.builderChannelLowerFirst ?? (process.env.SEARCHER_BACKRUN_WAVE1_LOWER_FIRST !== "0");
    this.simRejectCache = opts.simRejectCache ?? new BlockScanSimRejectCache();
  }

  async evaluate(input: {
    readonly tx: BackrunPendingTxEvent;
    readonly head: BackrunBlockHeader;
    readonly minedTxHashes?: ReadonlySet<string>;
    readonly skipSenderNonceCheck?: boolean;
    /** Historical replay only: successful transactions mined before the victim in its block. */
    readonly blockPrefixTxs?: readonly BackrunPendingTxEvent[];
    readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<unknown> | unknown;
    readonly publicBucketB?: PublicBucketBOptions;
    readonly signal?: AbortSignal;
  }): Promise<BackrunEvaluationReport> {
    const startedAt = performance.now();
    const { tx, head } = input;
    const targetBlock = head.number + 1;
    const nextBaseFee = nextBlockBaseFee(head) ?? head.baseFeePerGas;

    const headHashLower = head.hash.toLowerCase();
    if (head.number !== this.lastRejectCacheBlock || headHashLower !== this.lastRejectCacheHash) {
      this.simRejectCache.clear();
      this.lastRejectCacheBlock = head.number;
      this.lastRejectCacheHash = headHashLower;
    }

    const deadlineAtMs = Date.now() + this.evalBudgetMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("backrun eval budget exceeded")), this.evalBudgetMs);
    const onExternalAbort = () => controller.abort(input.signal?.reason ?? new Error("external abort"));
    input.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const graphGen =
      this.opts.graph.currentSourceBlock === head.number && this.opts.graph.currentSourceGeneration > 0
        ? this.opts.graph.currentSourceGeneration
        : head.number;
    const simSource: CanonicalSource = {
      number: head.number,
      hash: head.hash,
      generation: graphGen,
    };
    const simHeader: BlockScanObservedHeader = {
      number: head.number,
      hash: head.hash,
      parentHash: head.parentHash,
      timestamp: head.timestamp,
      baseFeePerGas: head.baseFeePerGas,
      gasUsed: head.gasUsed,
      gasLimit: head.gasLimit,
      transactionHashes: [],
    };

    const deferredBackgroundWarmEdges = new Set<string>();
    try {
      // 0. Instant 0-RPC guards
      if (!tx.to) {
        return {
          victimTxHash: tx.hash,
          outcome: "no_impacted_pools",
          targetBlock,
          timingsMs: { total: performance.now() - startedAt },
        };
      }
      if (input.minedTxHashes?.has(tx.hash)) {
        return {
          victimTxHash: tx.hash,
          outcome: "already_mined_or_replaced",
          targetBlock,
          timingsMs: { total: performance.now() - startedAt },
        };
      }
      if (this.opts.collector?.isKnownBlockRevert?.(head.number, tx)) {
        return {
          victimTxHash: tx.hash,
          outcome: "known_block_revert_cached",
          targetBlock,
          timingsMs: { total: performance.now() - startedAt },
        };
      }
      const victimMaxFee = parseHexQuantity(tx.maxFeePerGas ?? tx.gasPrice);
      if (victimMaxFee !== null && victimMaxFee < nextBaseFee) {
        return {
          victimTxHash: tx.hash,
          outcome: "max_fee_below_next_base_fee",
          targetBlock,
          timingsMs: { total: performance.now() - startedAt },
        };
      }
      if (this.opts.routeCompiler) {
        const ownerLow = this.opts.routeCompiler.ownerAddress.toLowerCase();
        if (tx.from === ownerLow || tx.to === ownerLow) {
          return {
            victimTxHash: tx.hash,
            outcome: "no_impacted_pools",
            targetBlock,
            timingsMs: { total: performance.now() - startedAt },
          };
        }
      }

      // 1. Round 1: Single HTTP Batch [eth_simulateV1(victim), eth_getTransactionCount(from, head.hash)]
      const r1Start = performance.now();
      const txNonce = parseHexQuantity(tx.nonce) ?? 0n;
      const blockPrefix = input.blockPrefixTxs ?? [];
      let pendingTxsInChain: BackrunPendingTxEvent[] = [...blockPrefix, tx];
      let prefixVictimCalls: Record<string, unknown>[] = pendingTxsInChain.map((ptx) => buildVictimSimCall(ptx));
      let chainedPriorNonce: bigint | undefined;

      const runRound1 = async (calls: Record<string, unknown>[], fetchNonce: boolean) => {
        const reqs: JsonRpcRequest[] = [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "eth_simulateV1",
            params: [
              {
                blockStateCalls: [
                  {
                    blockOverrides: {
                      number: toHexQuantity(targetBlock),
                      time: toHexQuantity(head.timestamp + 12),
                      baseFeePerGas: "0x0",
                    },
                    calls,
                  },
                ],
                validation: false,
                traceTransfers: false,
              },
              { blockHash: head.hash, requireCanonical: true },
            ],
          },
        ];
        if (fetchNonce) {
          reqs.push({
            jsonrpc: "2.0",
            id: 2,
            method: "eth_getTransactionCount",
            params: [tx.from, head.hash],
          });
        }
        return this.opts.rpc.postBatch(reqs, controller.signal);
      };

      const fetchSenderNonce = input.skipSenderNonceCheck !== true;
      let r1Res = await runRound1(prefixVictimCalls, fetchSenderNonce);
      const simRes = r1Res[0];
      const nonceRes = fetchSenderNonce ? r1Res[1] : undefined;
      if (simRes?.error || nonceRes?.error) {
        return {
          victimTxHash: tx.hash,
          outcome: "rpc_error",
          targetBlock,
          timingsMs: { total: performance.now() - startedAt, round1: performance.now() - r1Start },
          errorMessage: simRes?.error?.message ?? nonceRes?.error?.message ?? "round1 rpc error",
        };
      }

      const onChainNonce = fetchSenderNonce
        ? parseHexQuantity(typeof nonceRes?.result === "string" ? nonceRes.result : undefined)
        : null;
      if (onChainNonce !== null) {
        if (txNonce < onChainNonce) {
          return {
            victimTxHash: tx.hash,
            outcome: "already_mined_or_replaced",
            targetBlock,
            onChainNonce,
            timingsMs: { total: performance.now() - startedAt, round1: performance.now() - r1Start },
          };
        }
        if (txNonce === onChainNonce + 1n) {
          // Public 2-tx builder bundles only package [victim, ours] and cannot carry an unmined prior tx.
          if (tx.source === "public-mempool") {
            return {
              victimTxHash: tx.hash,
              outcome: "queued_nonce_deferred",
              targetBlock,
              onChainNonce,
              timingsMs: { total: performance.now() - startedAt, round1: performance.now() - r1Start },
            };
          }
          const prior = this.opts.collector?.getPendingSenderTx?.(tx.from, onChainNonce, tx.source);
          if (!prior || !prior.to || prior.source !== tx.source) {
            return {
              victimTxHash: tx.hash,
              outcome: "queued_nonce_deferred",
              targetBlock,
              onChainNonce,
              timingsMs: { total: performance.now() - startedAt, round1: performance.now() - r1Start },
            };
          }
          chainedPriorNonce = onChainNonce;
          pendingTxsInChain = [...blockPrefix, prior, tx];
          prefixVictimCalls = pendingTxsInChain.map((ptx) => buildVictimSimCall(ptx));
          r1Res = await runRound1(prefixVictimCalls, false);
          if (r1Res[0]?.error) {
            return {
              victimTxHash: tx.hash,
              outcome: "rpc_error",
              targetBlock,
              onChainNonce,
              chainedPriorNonce,
              timingsMs: { total: performance.now() - startedAt, round1: performance.now() - r1Start },
              errorMessage: r1Res[0].error.message,
            };
          }
        } else if (txNonce > onChainNonce + 1n) {
          return {
            victimTxHash: tx.hash,
            outcome: "nonce_too_high",
            targetBlock,
            onChainNonce,
            timingsMs: { total: performance.now() - startedAt, round1: performance.now() - r1Start },
          };
        }
      }

      const simBlocks = r1Res[0]?.result as Array<{ calls?: Array<{ status?: string; logs?: ObservedLogLike[] }> }> | undefined;
      const simCalls = simBlocks?.[0]?.calls;
      const allVictimCallsSucceeded =
        Array.isArray(simCalls) &&
        simCalls.length === prefixVictimCalls.length &&
        simCalls.every((c) => c?.status === "0x1");
      const victimSimCall = simCalls?.[simCalls.length - 1];
      const round1Ms = performance.now() - r1Start;

      if (!allVictimCallsSucceeded || !victimSimCall) {
        if (chainedPriorNonce === undefined) {
          this.opts.collector?.recordBlockRevert?.(head.number, tx);
        }
        return {
          victimTxHash: tx.hash,
          outcome: "victim_reverted",
          targetBlock,
          onChainNonce: onChainNonce ?? undefined,
          chainedPriorNonce,
          timingsMs: { total: performance.now() - startedAt, round1: round1Ms },
        };
      }

      const victimLogs = Array.isArray(victimSimCall.logs) ? victimSimCall.logs : [];
      const ethPrefixCalls: readonly EthSimulateV1PrefixCall[] = pendingTxsInChain.map((ptx) =>
        buildVictimPrefixCall(ptx, nextBaseFee),
      );
      const effectivePrefixRawCalls: Record<string, unknown>[] = pendingTxsInChain.map((ptx) =>
        buildVictimSimCall(ptx, { gasPriceHex: toHexQuantity(computeVictimEffectiveGasPrice(ptx, nextBaseFee)) }),
      );

      const dispatchWaveReady = input.onWaveReady ?? this.opts.onWaveReady;
      const emitClaimWave = async (wave: BackrunEvaluatedWave): Promise<void> => {
        const enriched: BackrunEvaluatedWave = {
          ...wave,
          parentBlockHash: wave.parentBlockHash ?? head.hash.toLowerCase(),
          originHeadNumber: wave.originHeadNumber ?? head.number,
          sourceGeneration: wave.sourceGeneration ?? simSource.generation,
          ...(wave.victimSource ? {} : tx.source ? { victimSource: tx.source } : {}),
          prefixTxCount: wave.prefixTxCount ?? prefixVictimCalls.length,
          ...(chainedPriorNonce !== undefined && wave.chainedPriorNonce === undefined
            ? { chainedPriorNonce }
            : {}),
        };
        await dispatchWaveReady?.(enriched);
      };
      const claimPromise = this.opts.onVictimLogsClaimCheck
        ? this.opts
            .onVictimLogsClaimCheck({
              victimTx: tx,
              head,
              nextBaseFee,
              victimLogs,
              prefixVictimCalls: prefixVictimCalls as unknown as readonly EthSimulateV1PrefixCall[],
              ethPrefixCalls,
              emitWave: emitClaimWave,
              signal: controller.signal,
              deadlineAtMs,
            })
            .catch(() => null)
        : undefined;
      const finalizeWithClaim = async (report: BackrunEvaluationReport): Promise<BackrunEvaluationReport> => {
        const claimWinner = claimPromise ? await claimPromise : null;
        if (claimWinner) {
          return {
            ...report,
            outcome: "profitable_opportunity",
            winningWave: claimWinner,
          };
        }
        return report;
      };

      const impact = this.opts.classifyVictimLogs(victimLogs, { number: head.number, hash: head.hash });
      if (impact.triggeredEdgeIds.length === 0) {
        const claimWinner = claimPromise ? await claimPromise : null;
        if (claimWinner) {
          return {
            victimTxHash: tx.hash,
            outcome: "profitable_opportunity",
            targetBlock,
            onChainNonce: onChainNonce ?? undefined,
            chainedPriorNonce,
            impact,
            winningWave: claimWinner,
            timingsMs: { total: performance.now() - startedAt, round1: round1Ms },
          };
        }
        return {
          victimTxHash: tx.hash,
          outcome: "no_impacted_pools",
          targetBlock,
          onChainNonce: onChainNonce ?? undefined,
          chainedPriorNonce,
          impact,
          timingsMs: { total: performance.now() - startedAt, round1: round1Ms },
        };
      }

      return await this.evaluateFromImpact({
        evalTxHash: tx.hash,
        replacementUuid: `${tx.hash}:${targetBlock}`,
        victimSource: tx.source,
        ...(tx.to ? { victimTarget: tx.to.toLowerCase() } : {}),
        head,
        targetBlock,
        nextBaseFee,
        simSource,
        simHeader,
        startedAt,
        round1Ms,
        evalBudgetMs: this.evalBudgetMs,
        deadlineAtMs,
        controller,
        externalSignal: input.signal,
        onChainNonce,
        chainedPriorNonce,
        impact,
        prefixVictimCalls,
        ethPrefixCalls,
        effectivePrefixRawCalls,
        dispatchWaveReady,
        publicBucketB: input.publicBucketB ?? this.opts.publicBucketB,
        claimPromise,
        deferredBackgroundWarmEdges,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const aborted = controller.signal.aborted || /abort|budget/i.test(msg);
      return {
        victimTxHash: tx.hash,
        outcome: aborted ? "deadline_or_aborted" : "rpc_error",
        targetBlock,
        timingsMs: { total: performance.now() - startedAt },
        errorMessage: msg,
      };
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onExternalAbort);
      const compiler = this.opts.routeCompiler;
      if (deferredBackgroundWarmEdges.size > 0 && compiler?.prepareEdges) {
        const bgEdges = [...deferredBackgroundWarmEdges];
        setImmediate(() => {
          void compiler.prepareEdges!(bgEdges).catch(() => {});
        });
      }
    }
  }

  /**
   * Evaluates a 0-victim builder state-stream update (`prefixCalls = []`, `extraStateDiffOverrides = stateDiff`).
   *
   * Skips Round 1 entirely, probes only `pricedEdgeIds` (priority) + `stateDiffEdgeIds` via Round 2 with
   * `extraStateDiffOverrides`, allocates dormant standby slots (`ensureStandbySlots`) so same-block oracle
   * pools wake up lock-free in Rust `enumerateWithPostVictimOverlay`, and runs the exact shared Round 3
   * solver + final sim + BotVM v3 static lowering pipeline (with no Claim hook).
   */
  async evaluateStateOverride(input: {
    readonly streamName: string;
    readonly snapshotSeq: number;
    readonly head: BackrunBlockHeader;
    readonly stateDiff: SanitizedStateDiffOverrides;
    readonly pricedEdgeIds: readonly string[];
    readonly stateDiffEdgeIds?: readonly string[];
    readonly preCachedQuotes?: readonly BackrunPostVictimEdgeQuote[];
    readonly disabledOverlayEdgeIds?: readonly string[];
    readonly blockFeeRecipient?: string;
    readonly evalBudgetMs?: number;
    readonly maxProbeEdges?: number;
    readonly onRound2Measured?: (measured: Round2ProbeMeasurement) => void;
    readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<void> | void;
    readonly signal?: AbortSignal;
  }): Promise<BackrunEvaluationReport> {
    const startedAt = performance.now();
    const { head } = input;
    const targetBlock = head.number + 1;
    const nextBaseFee = nextBlockBaseFee(head) ?? head.baseFeePerGas;
    const evalTxHash = ethers.id(`state-stream:${input.streamName}:${targetBlock}:${input.snapshotSeq}`);
    const replacementUuid = `state-stream:${input.streamName}:${targetBlock}`;

    const headHashLower = head.hash.toLowerCase();
    if (head.number !== this.lastRejectCacheBlock || headHashLower !== this.lastRejectCacheHash) {
      this.simRejectCache.clear();
      this.lastRejectCacheBlock = head.number;
      this.lastRejectCacheHash = headHashLower;
    }

    const budgetMs = input.evalBudgetMs ?? this.evalBudgetMs;
    const deadlineAtMs = Date.now() + budgetMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("state-stream eval budget exceeded")), budgetMs);
    const onExternalAbort = () => controller.abort(input.signal?.reason ?? new Error("external abort"));
    input.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const graphGen =
      this.opts.graph.currentSourceBlock === head.number && this.opts.graph.currentSourceGeneration > 0
        ? this.opts.graph.currentSourceGeneration
        : head.number;
    const simSource: CanonicalSource = {
      number: head.number,
      hash: head.hash,
      generation: graphGen,
    };
    const simHeader: BlockScanObservedHeader = {
      number: head.number,
      hash: head.hash,
      parentHash: head.parentHash,
      timestamp: head.timestamp,
      baseFeePerGas: head.baseFeePerGas,
      gasUsed: head.gasUsed,
      gasLimit: head.gasLimit,
      transactionHashes: [],
    };
    const deferredBackgroundWarmEdges = new Set<string>();

    try {
      if (!isNonEmptyStateDiffOverrides(input.stateDiff)) {
        return {
          victimTxHash: evalTxHash,
          outcome: "no_impacted_pools",
          targetBlock,
          timingsMs: { total: performance.now() - startedAt, round1: 0 },
        };
      }

      const direct = new Set<string>();
      for (const id of input.pricedEdgeIds) direct.add(id);
      const dependency = new Set<string>();
      for (const id of input.stateDiffEdgeIds ?? []) {
        if (!direct.has(id)) dependency.add(id);
      }
      const directPhysicalEdgeIds = [...direct];
      const dependencyEdgeIds = [...dependency];
      const impact: VictimLogImpact = {
        triggeredEdgeIds: [...directPhysicalEdgeIds, ...dependencyEdgeIds],
        directPhysicalEdgeIds,
        dependencyEdgeIds,
      };
      const hasPreCached = Boolean(input.preCachedQuotes && input.preCachedQuotes.length > 0);
      if (impact.triggeredEdgeIds.length === 0 && !hasPreCached) {
        return {
          victimTxHash: evalTxHash,
          outcome: "no_impacted_pools",
          targetBlock,
          impact,
          timingsMs: { total: performance.now() - startedAt, round1: 0 },
        };
      }

      return await this.evaluateFromImpact({
        evalTxHash,
        replacementUuid,
        victimSource: "builder-state-stream",
        head,
        targetBlock,
        nextBaseFee,
        simSource,
        simHeader,
        startedAt,
        round1Ms: 0,
        evalBudgetMs: budgetMs,
        deadlineAtMs,
        controller,
        externalSignal: input.signal,
        onChainNonce: null,
        chainedPriorNonce: undefined,
        impact,
        prefixVictimCalls: [],
        ethPrefixCalls: [],
        effectivePrefixRawCalls: [],
        extraStateDiffOverrides: input.stateDiff,
        ...(input.blockFeeRecipient ? { blockFeeRecipient: input.blockFeeRecipient } : {}),
        ...(input.preCachedQuotes ? { preCachedQuotes: input.preCachedQuotes } : {}),
        ...(input.disabledOverlayEdgeIds ? { disabledOverlayEdgeIds: input.disabledOverlayEdgeIds } : {}),
        ...(input.onRound2Measured ? { onRound2Measured: input.onRound2Measured } : {}),
        ensureStandbyBeforeEnumerate: true,
        onlyImprovedSignals: false,
        maxRound2EdgesOverride: input.maxProbeEdges ?? 60,
        allowFullDependencyProbe: true,
        dispatchWaveReady: input.onWaveReady ?? this.opts.onWaveReady,
        claimPromise: undefined,
        deferredBackgroundWarmEdges,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const aborted = controller.signal.aborted || /abort|budget/i.test(msg);
      return {
        victimTxHash: evalTxHash,
        outcome: aborted ? "deadline_or_aborted" : "rpc_error",
        targetBlock,
        timingsMs: { total: performance.now() - startedAt, round1: 0 },
        errorMessage: msg,
      };
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onExternalAbort);
      const compiler = this.opts.routeCompiler;
      if (deferredBackgroundWarmEdges.size > 0 && compiler?.prepareEdges) {
        const bgEdges = [...deferredBackgroundWarmEdges];
        setImmediate(() => {
          void compiler.prepareEdges!(bgEdges).catch(() => {});
        });
      }
    }
  }

  private async evaluateFromImpact(ctx: {
    readonly evalTxHash: string;
    readonly replacementUuid: string;
    readonly victimSource?: BackrunPendingTxEvent["source"] | "builder-state-stream";
    readonly victimTarget?: string;
    readonly head: BackrunBlockHeader;
    readonly targetBlock: number;
    readonly nextBaseFee: bigint;
    readonly simSource: CanonicalSource;
    readonly simHeader: BlockScanObservedHeader;
    readonly startedAt: number;
    readonly round1Ms: number;
    readonly evalBudgetMs: number;
    readonly deadlineAtMs: number;
    readonly controller: AbortController;
    readonly externalSignal?: AbortSignal;
    readonly onChainNonce: bigint | null;
    readonly chainedPriorNonce?: bigint;
    readonly impact: VictimLogImpact;
    readonly prefixVictimCalls: readonly Record<string, unknown>[];
    readonly ethPrefixCalls: readonly EthSimulateV1PrefixCall[];
    readonly effectivePrefixRawCalls: readonly Record<string, unknown>[];
    readonly extraStateDiffOverrides?: SanitizedStateDiffOverrides;
    readonly blockFeeRecipient?: string;
    readonly preCachedQuotes?: readonly BackrunPostVictimEdgeQuote[];
    readonly disabledOverlayEdgeIds?: readonly string[];
    readonly onRound2Measured?: (measured: Round2ProbeMeasurement) => void;
    readonly ensureStandbyBeforeEnumerate?: boolean;
    readonly onlyImprovedSignals?: boolean;
    readonly maxRound2EdgesOverride?: number;
    readonly allowFullDependencyProbe?: boolean;
    readonly dispatchWaveReady?: (wave: BackrunEvaluatedWave) => Promise<unknown> | unknown;
    readonly publicBucketB?: PublicBucketBOptions;
    readonly claimPromise?: Promise<BackrunEvaluatedWave | null>;
    readonly deferredBackgroundWarmEdges: Set<string>;
  }): Promise<BackrunEvaluationReport> {
    const {
      evalTxHash,
      replacementUuid,
      head,
      targetBlock,
      nextBaseFee,
      simSource,
      simHeader,
      startedAt,
      round1Ms,
      evalBudgetMs,
      deadlineAtMs,
      controller,
      externalSignal,
      onChainNonce,
      chainedPriorNonce,
      impact,
      prefixVictimCalls,
      ethPrefixCalls,
      effectivePrefixRawCalls,
      extraStateDiffOverrides,
      blockFeeRecipient,
      preCachedQuotes,
      disabledOverlayEdgeIds,
      onRound2Measured,
      ensureStandbyBeforeEnumerate,
      onlyImprovedSignals,
      maxRound2EdgesOverride,
      allowFullDependencyProbe,
      dispatchWaveReady,
      claimPromise,
      deferredBackgroundWarmEdges,
    } = ctx;
    const tx = { hash: evalTxHash };
    const waveOriginMeta = {
      parentBlockHash: head.hash.toLowerCase(),
      originHeadNumber: head.number,
      sourceGeneration: simSource.generation,
      ...(ctx.victimSource ? { victimSource: ctx.victimSource } : {}),
      prefixTxCount: prefixVictimCalls.length,
      ...(chainedPriorNonce !== undefined ? { chainedPriorNonce } : {}),
    };
    const hasExtraStateDiff = isNonEmptyStateDiffOverrides(extraStateDiffOverrides);
    const finalizeWithClaim = async (report: BackrunEvaluationReport): Promise<BackrunEvaluationReport> => {
      const claimWinner = claimPromise ? await claimPromise : null;
      if (claimWinner) {
        return {
          ...report,
          outcome: "profitable_opportunity",
          winningWave: claimWinner,
        };
      }
      return report;
    };

      const compiler = this.opts.routeCompiler;
      const hasSharedSimProbe = Boolean(compiler?.simulator && compiler?.compileStartupPrefixInput);
      if (!compiler || (!hasSharedSimProbe && !compiler.compileQuoteProbeItem)) {
        const claimWinner = claimPromise ? await claimPromise : null;
        if (claimWinner) {
          return {
            victimTxHash: tx.hash,
            outcome: "profitable_opportunity",
            targetBlock,
            onChainNonce: onChainNonce ?? undefined,
            chainedPriorNonce,
            impact,
            winningWave: claimWinner,
            timingsMs: { total: performance.now() - startedAt, round1: round1Ms },
          };
        }
        return {
          victimTxHash: tx.hash,
          outcome: "impacted_pools_observed_no_compiler",
          targetBlock,
          onChainNonce: onChainNonce ?? undefined,
          chainedPriorNonce,
          impact,
          timingsMs: { total: performance.now() - startedAt, round1: round1Ms },
        };
      }

      // 2. Round 2: Post-victim edge quote probing via shared EthSimulateV1Simulator.simulateStartupPrefixBatch.
      //    Deduplicate by (poolAddress, poolId, tokenIn, tokenOut) so multi-selector Curve pools (8 selectors on 1 pool)
      //    never consume 14 slots, prioritize direct physical swap pools BEFORE oracle fan-out, and probe up to 90 edges
      //    in parallel batches within a single RTT while deferring cold slow router-wrappers asynchronously.
      const r2Start = performance.now();
      const maxRound2Edges =
        maxRound2EdgesOverride ??
        (hasSharedSimProbe
          ? STARTUP_BATCH_MAX_ITEMS_PER_CALL * 3 // 90 edges = 3 parallel batches in 1 RTT
          : STARTUP_BATCH_MAX_ITEMS_PER_CALL);
      const dedupByPoolDir = (edgeIds: readonly string[]): string[] => {
        const bestByKey = new Map<string, { eid: string; out: bigint; inp: bigint }>();
        const order: string[] = [];
        for (const eid of edgeIds) {
          const e = this.opts.graph.getEdge(eid);
          const q = this.opts.graph.getQuote(eid);
          if (!e) {
            if (!bestByKey.has(eid)) {
              bestByKey.set(eid, { eid, out: 1n, inp: 1n });
              order.push(eid);
            }
            continue;
          }
          const key = `${e.instanceKey}:${e.tokenIn}:${e.tokenOut}`;
          const out = q?.amountOut ?? 1n;
          const inp = q?.amountIn ?? 1n;
          const prev = bestByKey.get(key);
          if (!prev) {
            bestByKey.set(key, { eid, out, inp });
            order.push(key);
          } else if (out * prev.inp > prev.out * inp) {
            bestByKey.set(key, { eid, out, inp });
          }
        }
        return order.map((k) => bestByKey.get(k)!.eid);
      };

      const directPhysical = dedupByPoolDir(impact.directPhysicalEdgeIds);
      const directPhysicalSet = new Set<string>(directPhysical);
      const oracleEdges: string[] = [];
      const indirectEdges = dedupByPoolDir(impact.dependencyEdgeIds.filter((id) => !directPhysicalSet.has(id)));
      const allDedupCandidates = [...directPhysical, ...oracleEdges, ...indirectEdges];

      const fastTargetSlice: string[] = [];
      const coldIndirectWarmQueue: string[] = [];
      const cappedEdgeIds: string[] = [];
      for (const eid of directPhysical) {
        if (fastTargetSlice.length >= maxRound2Edges) {
          cappedEdgeIds.push(eid);
          continue;
        }
        fastTargetSlice.push(eid);
      }
      for (const eid of oracleEdges) {
        if (fastTargetSlice.length >= maxRound2Edges) {
          cappedEdgeIds.push(eid);
          continue;
        }
        fastTargetSlice.push(eid);
      }
      const indirectCap = allowFullDependencyProbe
        ? maxRound2Edges
        : Math.min(maxRound2Edges, fastTargetSlice.length + 12);
      for (const eid of indirectEdges) {
        if (fastTargetSlice.length >= indirectCap) {
          cappedEdgeIds.push(eid);
          continue;
        }
        if (compiler.isEdgeFastReady?.(eid) !== false) {
          fastTargetSlice.push(eid);
        } else {
          if (coldIndirectWarmQueue.length < 8) {
            coldIndirectWarmQueue.push(eid);
          }
          cappedEdgeIds.push(eid);
        }
      }
      const targetSlice =
        fastTargetSlice.length > 0
          ? fastTargetSlice
          : impact.triggeredEdgeIds.length > 0
            ? impact.triggeredEdgeIds.slice(0, Math.min(maxRound2Edges, 8, STARTUP_BATCH_MAX_ITEMS_PER_CALL))
            : [];
      for (const eid of coldIndirectWarmQueue) {
        deferredBackgroundWarmEdges.add(eid);
      }
      if (targetSlice.length > 0 && compiler.prepareEdges) {
        await compiler.prepareEdges(targetSlice, controller.signal);
      }

      const newlyProbedQuotes: BackrunPostVictimEdgeQuote[] = [];
      const attemptedEdgeIds: string[] = [];
      const failedEdgeIds: string[] = [];
      let compiledProbeCount = 0;
      const buildEarlyRound2Funnel = (): BackrunRound2FunnelStats =>
        Object.freeze({
          resolved: impact.triggeredEdgeIds.length,
          eligible: impact.directPhysicalEdgeIds.length + impact.dependencyEdgeIds.length,
          deduplicated: allDedupCandidates.length,
          cached: preCachedQuotes?.length ?? 0,
          capped: cappedEdgeIds.length,
          compiled: compiledProbeCount,
          simulated: attemptedEdgeIds.length,
          positive: newlyProbedQuotes.length,
          enumerated: 0,
          finalSim: 0,
          submitted: 0,
        });

      if (targetSlice.length > 0) {
        if (hasSharedSimProbe) {
          const probeEdgeIds: string[] = [];
          const probeInputs: StartupPrefixInput[] = [];
          for (const edgeId of targetSlice) {
            const pInput = compiler.compileStartupPrefixInput!(edgeId);
            if (pInput) {
              probeEdgeIds.push(edgeId);
              probeInputs.push(pInput);
            } else {
              failedEdgeIds.push(edgeId);
            }
          }
          compiledProbeCount = probeInputs.length;
          if (probeInputs.length === 0 && (!preCachedQuotes || preCachedQuotes.length === 0)) {
            onRound2Measured?.({
              quotes: [],
              attemptedEdgeIds: targetSlice,
              failedEdgeIds,
              deferredEdgeIds: [...coldIndirectWarmQueue],
              cappedEdgeIds,
              round2Ms: performance.now() - r2Start,
            });
            const earlyFunnel = buildEarlyRound2Funnel();
            const claimWinner = claimPromise ? await claimPromise : null;
            if (claimWinner) {
              return {
                victimTxHash: tx.hash,
                outcome: "profitable_opportunity",
                targetBlock,
                onChainNonce: onChainNonce ?? undefined,
                chainedPriorNonce,
                impact,
                winningWave: claimWinner,
                round2Funnel: earlyFunnel,
                timingsMs: { total: performance.now() - startedAt, round1: round1Ms, round2: performance.now() - r2Start },
              };
            }
            return {
              victimTxHash: tx.hash,
              outcome: "no_probeable_edges",
              targetBlock,
              onChainNonce: onChainNonce ?? undefined,
              chainedPriorNonce,
              impact,
              round2Funnel: earlyFunnel,
              timingsMs: { total: performance.now() - startedAt, round1: round1Ms, round2: performance.now() - r2Start },
            };
          }
          if (probeInputs.length > 0) {
            attemptedEdgeIds.push(...probeEdgeIds);
            const simResults = await compiler.simulator!.simulateStartupPrefixBatch(
              probeInputs,
              {
                source: simSource,
                header: simHeader,
                prefixCalls: ethPrefixCalls,
                ...(hasExtraStateDiff ? { extraStateDiffOverrides } : {}),
                ...(blockFeeRecipient ? { blockFeeRecipient } : {}),
              },
              { signal: controller.signal, deadlineAtMs },
            );
            for (let i = 0; i < simResults.length; i++) {
              const res = simResults[i]!;
              const eid = probeEdgeIds[i]!;
              if (res.kind !== "success" || res.receipts.length === 0) {
                failedEdgeIds.push(eid);
                continue;
              }
              const last = res.receipts[res.receipts.length - 1]!;
              if (last.amountIn > 0n && last.amountOut > 0n) {
                newlyProbedQuotes.push({
                  edgeId: eid,
                  amountIn: last.amountIn,
                  amountOut: last.amountOut,
                });
              } else {
                failedEdgeIds.push(eid);
              }
            }
          }
        } else {
          // Fallback path for lightweight mock unit-test compilers
          const probeItems: Array<{ edgeId: string; item: CompiledStartupBatchItem }> = [];
          for (const edgeId of targetSlice) {
            const compiled = compiler.compileQuoteProbeItem!(edgeId);
            if (compiled) {
              probeItems.push({ edgeId, item: compiled });
            } else {
              failedEdgeIds.push(edgeId);
            }
          }
          compiledProbeCount = probeItems.length;
          if (probeItems.length === 0 && (!preCachedQuotes || preCachedQuotes.length === 0)) {
            onRound2Measured?.({
              quotes: [],
              attemptedEdgeIds: targetSlice,
              failedEdgeIds,
              deferredEdgeIds: [...coldIndirectWarmQueue],
              cappedEdgeIds,
              round2Ms: performance.now() - r2Start,
            });
            return finalizeWithClaim({
              victimTxHash: tx.hash,
              outcome: "no_probeable_edges",
              targetBlock,
              onChainNonce: onChainNonce ?? undefined,
              chainedPriorNonce,
              impact,
              round2Funnel: buildEarlyRound2Funnel(),
              timingsMs: { total: performance.now() - startedAt, round1: round1Ms, round2: performance.now() - r2Start },
            });
          }
          if (probeItems.length > 0) {
            for (const p of probeItems) attemptedEdgeIds.push(p.edgeId);
            const startupBatchCalldata = encodeStartupBatchCalldata(
              probeItems.map((p) => p.item),
              STARTUP_BATCH_ITEM_GAS_CAP,
            );
            const batchRecorderCode = buildBatchRecorderCode(compiler.executorAddress, compiler.ownerAddress);
            const internalR2Overrides: Record<string, unknown> = {
              [compiler.ownerAddress]: {
                balance: OWNER_SIM_BALANCE_HEX,
                code: buildBatchProbeOwnerCode(compiler.executorAddress),
              },
              ...(compiler.executorRuntimeCode ? { [compiler.executorAddress]: { code: compiler.executorRuntimeCode } } : {}),
            };
            const r2Protected: string[] = [compiler.ownerAddress, compiler.executorAddress];
            for (const p of probeItems) {
              internalR2Overrides[p.item.compiled.recorder] = { code: batchRecorderCode };
              r2Protected.push(p.item.compiled.recorder);
            }
            const r2StateOverrides = hasExtraStateDiff
              ? mergeExternalStateDiffWithInternal(extraStateDiffOverrides, internalR2Overrides, r2Protected)
              : internalR2Overrides;
            const r2Resp = await this.opts.rpc.postSingle(
              {
                jsonrpc: "2.0",
                id: 1,
                method: "eth_simulateV1",
                params: [
                  {
                    blockStateCalls: [
                      {
                        blockOverrides: {
                          number: toHexQuantity(targetBlock),
                          time: toHexQuantity(head.timestamp + 12),
                          baseFeePerGas: "0x0",
                          ...(blockFeeRecipient ? { feeRecipient: blockFeeRecipient } : {}),
                        },
                        stateOverrides: r2StateOverrides,
                        calls: [
                          ...prefixVictimCalls,
                          {
                            from: compiler.ownerAddress,
                            to: compiler.ownerAddress,
                            value: "0x0",
                            data: startupBatchCalldata,
                            gas: toHexQuantity(DEFAULT_BATCH_TX_GAS),
                            gasPrice: "0x0",
                          },
                        ],
                      },
                    ],
                    validation: false,
                    traceTransfers: false,
                  },
                  { blockHash: head.hash, requireCanonical: true },
                ],
              },
              controller.signal,
            );
            if (r2Resp.error) {
              return finalizeWithClaim({
                victimTxHash: tx.hash,
                outcome: "rpc_error",
                targetBlock,
                impact,
                timingsMs: { total: performance.now() - startedAt, round1: round1Ms, round2: performance.now() - r2Start },
                errorMessage: r2Resp.error.message,
              });
            }
            const r2Calls = (r2Resp.result as Array<{ calls?: Array<{ status?: string; returnData?: string }> }>)?.[0]?.calls;
            const r2BatchCall = r2Calls?.[r2Calls.length - 1];
            if (!r2BatchCall || r2BatchCall.status !== "0x1" || typeof r2BatchCall.returnData !== "string") {
              for (const p of probeItems) failedEdgeIds.push(p.edgeId);
              if (!preCachedQuotes || preCachedQuotes.length === 0) {
                onRound2Measured?.({
                  quotes: [],
                  attemptedEdgeIds,
                  failedEdgeIds,
                  deferredEdgeIds: [...coldIndirectWarmQueue],
                  cappedEdgeIds,
                  round2Ms: performance.now() - r2Start,
                });
                return finalizeWithClaim({
                  victimTxHash: tx.hash,
                  outcome: "no_probeable_edges",
                  targetBlock,
                  impact,
                  round2Funnel: buildEarlyRound2Funnel(),
                  timingsMs: { total: performance.now() - startedAt, round1: round1Ms, round2: performance.now() - r2Start },
                });
              }
            } else {
              const decodedProbes = decodeStartupBatchReturnData(
                r2BatchCall.returnData,
                probeItems.map((p) => p.item),
                "0x0000000000000000000000000000000000000000000000000000000000000001",
                STARTUP_BATCH_ITEM_GAS_CAP,
              );
              for (let i = 0; i < decodedProbes.length; i++) {
                const outcome = decodedProbes[i]!;
                const eid = probeItems[i]!.edgeId;
                if (!outcome.ok || outcome.receipts.length === 0) {
                  failedEdgeIds.push(eid);
                  continue;
                }
                const last = outcome.receipts[outcome.receipts.length - 1]!;
                if (last.amountIn > 0n && last.amountOut > 0n) {
                  newlyProbedQuotes.push({
                    edgeId: eid,
                    amountIn: last.amountIn,
                    amountOut: last.amountOut,
                  });
                } else {
                  failedEdgeIds.push(eid);
                }
              }
            }
          }
        }
      }
      const round2Ms = performance.now() - r2Start;
      onRound2Measured?.({
        quotes: newlyProbedQuotes,
        attemptedEdgeIds,
        failedEdgeIds,
        deferredEdgeIds: [...coldIndirectWarmQueue],
        cappedEdgeIds,
        round2Ms,
      });

      const attemptedOrFailedSet = new Set<string>([...attemptedEdgeIds, ...failedEdgeIds, ...(disabledOverlayEdgeIds ?? [])]);
      const postVictimQuotes: BackrunPostVictimEdgeQuote[] = [...newlyProbedQuotes];
      if (preCachedQuotes && preCachedQuotes.length > 0) {
        for (const cachedQ of preCachedQuotes) {
          if (!attemptedOrFailedSet.has(cachedQ.edgeId)) {
            postVictimQuotes.push(cachedQ);
          }
        }
      }
      const effectiveDisabledIds = new Set<string>([
        ...(disabledOverlayEdgeIds ?? []),
        ...failedEdgeIds,
        ...cappedEdgeIds,
        ...allDedupCandidates.filter((eid) => !postVictimQuotes.some((q) => q.edgeId === eid)),
      ]);
      if (ensureStandbyBeforeEnumerate && postVictimQuotes.length > 0) {
        this.opts.graph.ensureStandbySlots(postVictimQuotes.map((q) => q.edgeId));
      }

      const fundingTokens =
        compiler.supportedFundingTokens && compiler.supportedFundingTokens.length > 0
          ? compiler.supportedFundingTokens
          : this.opts.graph.getDefaultFundingTokens();
      const remainingBeforeEnumMs = Math.max(15, evalBudgetMs - (performance.now() - startedAt));
      const enumBudgetCapMs = ctx.victimSource === "builder-state-stream" ? 28 : 50;
      const enumBudgetFloorMs = ctx.victimSource === "builder-state-stream" ? 15 : 20;
      const enumBudgetMs = Math.min(enumBudgetCapMs, Math.max(enumBudgetFloorMs, Math.floor(remainingBeforeEnumMs / 4)));
      const decisionId = `${evalTxHash.toLowerCase()}:${targetBlock}:${head.hash.slice(0, 10).toLowerCase()}`;
      const impactedInstances = new Set<string>(
        impact.triggeredEdgeIds.map((id) => this.opts.graph.getEdge(id)?.instanceKey ?? id),
      );
      const nativeSweep =
        compiler.nativeCoinbaseSweepSupported ?? supportsBotVmNativeCoinbaseSweep(compiler.executorRuntimeCode);
      const fastV3Sweep =
        compiler.fastV3SweepSupported ?? supportsBotVmV3FastOpcodes(compiler.executorRuntimeCode);

      type BucketPipelineResult = {
        readonly outcome: BackrunEvaluationOutcome;
        readonly enumRes: ReturnType<BackrunOverlayGraph["enumerateWithPostVictimOverlay"]>;
        readonly distinctCycles: readonly BackrunOverlayCycleCandidate[];
        readonly winningWave?: BackrunEvaluatedWave;
        readonly diagnostics?: BackrunEvaluationDiagnostics;
        readonly standingBlocked: boolean;
        readonly standingAllowedWinning: boolean;
        readonly abortedOrFailed: boolean;
        readonly round3aMs?: number;
        readonly round3bMs?: number;
      };

      const executeOverlayBucket = async (bucketCfg: {
        readonly bucketTag?: "public-a" | "public-b-pamm" | "mev-blocker" | "state-stream";
        readonly includeDecisionMeta: boolean;
        readonly activeQuotes: readonly BackrunPostVictimEdgeQuote[];
        readonly passiveQuotes?: readonly BackrunPostVictimEdgeQuote[];
        readonly requirePassiveEdge: boolean;
        readonly disabledIds?: Iterable<string>;
        readonly extraStateDiff?: SanitizedStateDiffOverrides;
        readonly feeRecipient?: string;
        readonly maxCycles: number;
        readonly strictEnumDeadline: boolean;
        readonly enumDeadlineAtMs: number;
        readonly solverSignal: AbortSignal;
        readonly solverDeadlineAtMs: number;
        readonly allowTailBudget: boolean;
        readonly onQualifiedWave: (wave: BackrunEvaluatedWave) => Promise<void>;
      }): Promise<BucketPipelineResult> => {
        const bucketHasStateDiff = isNonEmptyStateDiffOverrides(bucketCfg.extraStateDiff);
        const bucketWaveMeta = {
          ...waveOriginMeta,
          ...(bucketCfg.includeDecisionMeta
            ? {
                decisionId,
                ...(bucketCfg.bucketTag ? { bucket: bucketCfg.bucketTag } : {}),
              }
            : {}),
        };
        const mergedQuoteMap = new Map<string, BackrunPostVictimEdgeQuote>();
        if (bucketCfg.passiveQuotes) {
          for (const pq of bucketCfg.passiveQuotes) mergedQuoteMap.set(pq.edgeId, pq);
        }
        // Measured active victim quotes always override passive cached quotes.
        for (const aq of bucketCfg.activeQuotes) mergedQuoteMap.set(aq.edgeId, aq);

        const enumOpts = {
          fundingTokens,
          maxHops: this.maxHops,
          minSpreadBps: this.minSpreadBps,
          maxCandidates: Math.max(8, bucketCfg.maxCycles * 2),
          deadlineAtMs: bucketCfg.enumDeadlineAtMs,
          skipColdEndpointScan: true,
          ...(bucketCfg.strictEnumDeadline ? { strictDeadline: true } : {}),
          ...(onlyImprovedSignals ? { onlyImprovedSignals: true } : {}),
          ...(bucketCfg.passiveQuotes && bucketCfg.passiveQuotes.length > 0
            ? { passiveOverlayQuotes: bucketCfg.passiveQuotes }
            : {}),
          ...(bucketCfg.requirePassiveEdge ? { requirePassiveEdge: true } : {}),
          ...(bucketCfg.disabledIds ? { disabledOverlayEdgeIds: bucketCfg.disabledIds } : {}),
          requireOverlayEdge: true,
        };
        const enumRes =
          typeof this.opts.graph.enumerateWithPostVictimOverlayAsync === "function"
            ? await this.opts.graph.enumerateWithPostVictimOverlayAsync(bucketCfg.activeQuotes, enumOpts)
            : this.opts.graph.enumerateWithPostVictimOverlay(bucketCfg.activeQuotes, enumOpts);
        if (enumRes.candidates.length === 0) {
          return {
            outcome: bucketCfg.solverSignal.aborted ? "deadline_or_aborted" : "no_overlay_cycles",
            enumRes,
            distinctCycles: [],
            standingBlocked: false,
            standingAllowedWinning: true,
            abortedOrFailed: bucketCfg.solverSignal.aborted,
          };
        }

        const fastDistinctCycles: BackrunOverlayCycleCandidate[] = [];
        const slowWrapperCycles: BackrunOverlayCycleCandidate[] = [];
        const seenPoolSets = new Set<string>();
        for (const cand of enumRes.candidates) {
          const poolSetKey = cand.edgeIds
            .map((id) => this.opts.graph.getEdge(id)?.instanceKey ?? id)
            .sort()
            .join("|");
          if (seenPoolSets.has(poolSetKey)) continue;
          seenPoolSets.add(poolSetKey);
          const allFast =
            !compiler.isEdgeFastReady || cand.edgeIds.every((eid) => compiler.isEdgeFastReady!(eid));
          if (allFast) {
            fastDistinctCycles.push(cand);
          } else {
            slowWrapperCycles.push(cand);
          }
          if (fastDistinctCycles.length >= bucketCfg.maxCycles) break;
        }
        for (const c of slowWrapperCycles.slice(0, 2)) {
          for (const eid of c.edgeIds) deferredBackgroundWarmEdges.add(eid);
        }
        const distinctCycles: BackrunOverlayCycleCandidate[] = (
          fastDistinctCycles.length > 0 ? fastDistinctCycles : slowWrapperCycles
        ).slice(0, bucketCfg.maxCycles);

        const r3aStart = performance.now();
        const coarseTrials: SolverTrial[] = [];
        const cycleRawGridByIndex = new Map<number, bigint[]>();
        let cyclesTested = 0;

        try {
          if (compiler.prepareEdges) {
            const allCycleEdges = new Set<string>();
            for (const c of distinctCycles) {
              for (const eid of c.edgeIds) allCycleEdges.add(eid);
            }
            await compiler.prepareEdges([...allCycleEdges], bucketCfg.solverSignal);
          }

          for (let cIdx = 0; cIdx < distinctCycles.length; cIdx++) {
            const candidateCycle = distinctCycles[cIdx]!;
            const rotations = compiler.resolveCycleFlashRotations
              ? compiler.resolveCycleFlashRotations(candidateCycle.edgeIds, 2)
              : (() => {
                  const single = compiler.resolveCycleFlashRotation?.(candidateCycle.edgeIds);
                  return single
                    ? [
                        {
                          rotatedEdgeIds: single.rotatedEdgeIds,
                          flashToken: single.flashToken,
                          maxFlashAmount: single.maxFlashAmount ?? 0n,
                          maxFlashAmountWeth: single.maxFlashAmountWeth ?? 0n,
                        },
                      ]
                    : [
                        {
                          rotatedEdgeIds: candidateCycle.edgeIds,
                          flashToken: ADDR.WETH,
                          maxFlashAmount: 0n,
                          maxFlashAmountWeth: 0n,
                        },
                      ];
                })();
            if (rotations.length === 0) continue;

            const primaryRot = rotations[0]!;
            const cycleEdgeIds = primaryRot.rotatedEdgeIds;
            const flashToken = primaryRot.flashToken;
            const routeId = cycleEdgeIds.join("->");
            const touchesImpactedPool = cycleEdgeIds.some((id) =>
              impactedInstances.has(this.opts.graph.getEdge(id)?.instanceKey ?? id),
            );
            if (!bucketHasStateDiff && !touchesImpactedPool && this.simRejectCache.has(routeId)) {
              continue;
            }

            const seenAmountsRaw = new Set<bigint>();
            const cycleTrials: SolverTrial[] = [];
            for (const wethAmt of this.coarseGridWeth) {
              let amountInRaw =
                flashToken.toLowerCase() === WETH_LOWER
                  ? wethAmt
                  : (this.opts.graph.wethToTokenAmount(flashToken, wethAmt) ?? 0n);
              if (amountInRaw <= 0n) continue;
              if (primaryRot.maxFlashAmount > 0n && amountInRaw > primaryRot.maxFlashAmount) {
                amountInRaw = primaryRot.maxFlashAmount;
              }
              if (seenAmountsRaw.has(amountInRaw)) continue;
              seenAmountsRaw.add(amountInRaw);

              const effectiveWethAmt =
                flashToken.toLowerCase() === WETH_LOWER
                  ? amountInRaw
                  : (this.opts.graph.valueTokenInWeth(flashToken, amountInRaw) ?? wethAmt);

              const compiled = compiler.compileCycleExecution({
                edgeIds: cycleEdgeIds,
                amountInWeth: effectiveWethAmt,
                amountIn: amountInRaw,
                sourceBlock: head.number,
                sourceBlockHash: head.hash,
                alreadyRotated: Boolean(compiler.resolveCycleFlashRotations),
                quoteOverrides: mergedQuoteMap,
              });
              if (!compiled) continue;

              const item = compiler.simulator
                ? undefined
                : (buildSolverBatchItem(compiled.profitToken, compiled.executeCalldataHex) ?? undefined);
              if (!compiler.simulator && !item) continue;

              cycleTrials.push({
                cycleIndex: cIdx,
                routeId,
                edgeIds: compiled.rotatedEdgeIds ?? cycleEdgeIds,
                profitToken: compiled.profitToken,
                amountInRaw,
                amountInWeth: effectiveWethAmt,
                seedAmountRaw: 0n,
                maxFlashAmount: compiled.maxFlashAmount ?? primaryRot.maxFlashAmount,
                executeCalldataHex: compiled.executeCalldataHex,
                ...(compiled.plan ? { plan: compiled.plan } : {}),
                ...(item ? { item } : {}),
              });
            }

            if (cycleTrials.length > 0) {
              cyclesTested++;
              const sortedRaw = cycleTrials.map((t) => t.amountInRaw).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
              const seedRaw = sortedRaw[0]!;
              cycleRawGridByIndex.set(cIdx, sortedRaw);
              for (const ct of cycleTrials) {
                coarseTrials.push({ ...ct, seedAmountRaw: seedRaw });
              }
            }
          }

          if (coarseTrials.length === 0) {
            return {
              outcome: "no_profitable_amount",
              enumRes,
              distinctCycles,
              diagnostics: {
                cyclesTested,
                trialsSimulated: 0,
                bestGrossWeth: 0n,
                bestGasUsed: 0n,
              },
              standingBlocked: false,
              standingAllowedWinning: true,
              abortedOrFailed: bucketCfg.solverSignal.aborted,
              round3aMs: performance.now() - r3aStart,
            };
          }

          const runSolverTrials = async (
            trials: readonly SolverTrial[],
            control: { readonly signal: AbortSignal; readonly deadlineAtMs: number } = {
              signal: bucketCfg.solverSignal,
              deadlineAtMs: bucketCfg.solverDeadlineAtMs,
            },
          ): Promise<{
            readonly winners: CoarseWinner[];
            readonly highestGrossWeth: bigint;
            readonly highestGrossGasUsed: bigint;
            readonly highestGrossToken?: string;
          }> => {
            const winners: CoarseWinner[] = [];
            let highestGrossWeth = 0n;
            let highestGrossGasUsed = 0n;
            let highestGrossToken: string | undefined;

            const scoreSimOutcome = (
              trial: SolverTrial,
              grossRaw: bigint,
              gasUsed: bigint,
              preBalance?: bigint,
              simForRejectCache?: SimulationResult,
            ) => {
              if (
                !bucketHasStateDiff &&
                simForRejectCache &&
                trial.seedAmountRaw > 0n &&
                trial.amountInRaw === trial.seedAmountRaw
              ) {
                const touchesVictim = trial.edgeIds.some((id) =>
                  impactedInstances.has(this.opts.graph.getEdge(id)?.instanceKey ?? id),
                );
                if (!touchesVictim) {
                  this.simRejectCache.record(trial.routeId, simForRejectCache, {
                    amount: trial.amountInRaw,
                    p: trial.seedAmountRaw,
                  });
                }
              }
              if (grossRaw <= 0n) return;
              const isWeth = trial.profitToken.toLowerCase() === WETH_LOWER;
              const grossWeth = isWeth
                ? grossRaw
                : this.opts.graph.valueTokenInWeth(trial.profitToken, grossRaw);
              if (grossWeth === null || grossWeth <= 0n) return;
              if (grossWeth > highestGrossWeth) {
                highestGrossWeth = grossWeth;
                highestGrossGasUsed = gasUsed;
                highestGrossToken = trial.profitToken;
              }
              const useFast = isWeth && canUseFastV3WethSweep(fastV3Sweep, preBalance, grossWeth);
              const sweepGas = isWeth ? resolveCoinbaseSweepGasOverhead(nativeSweep, useFast) : 0n;
              const gasLowerBound = minPostRefundGasUnits(gasUsed) + sweepGas;
              const estNet = grossWeth - gasLowerBound * nextBaseFee;
              winners.push({
                trial,
                grossProfitRaw: grossRaw,
                grossProfitWeth: grossWeth,
                ...(preBalance !== undefined ? { preProfitTokenBalance: preBalance } : {}),
                gasUsed,
                estNetWei: estNet,
              });
            };

            const canUseSharedBatch = Boolean(compiler.simulator && trials.every((t) => t.plan !== undefined));
            if (canUseSharedBatch) {
              const simResults = await compiler.simulator!.simulateBatch(
                trials.map((t) => t.plan!),
                {
                  source: simSource,
                  header: simHeader,
                  captureAmountEvidence: true,
                  prefixCalls: ethPrefixCalls,
                  ...(bucketHasStateDiff ? { extraStateDiffOverrides: bucketCfg.extraStateDiff } : {}),
                  ...(bucketCfg.feeRecipient ? { blockFeeRecipient: bucketCfg.feeRecipient } : {}),
                  signal: control.signal,
                  deadlineAtMs: control.deadlineAtMs,
                },
              );
              for (let i = 0; i < simResults.length; i++) {
                const r = simResults[i]!;
                const trial = trials[i]!;
                scoreSimOutcome(
                  trial,
                  r.success ? r.grossProfit : 0n,
                  r.gasUsed,
                  r.preProfitTokenBalance,
                  r,
                );
              }
            } else {
              const chunks: SolverTrial[][] = [];
              for (let i = 0; i < trials.length; i += SOLVER_BATCH_MAX_ITEMS_PER_CALL) {
                chunks.push(trials.slice(i, i + SOLVER_BATCH_MAX_ITEMS_PER_CALL));
              }
              await Promise.all(
                chunks.map(async (chunk) => {
                  const batchCalldata = encodeSolverBatchCalldata(
                    chunk.map((t) => t.item!),
                    SOLVER_BATCH_ITEM_GAS_CAP,
                  );
                  const resp = await this.opts.rpc.postSingle(
                    {
                      jsonrpc: "2.0",
                      id: 1,
                      method: "eth_simulateV1",
                      params: [
                        {
                          blockStateCalls: [
                            {
                              blockOverrides: {
                                number: toHexQuantity(targetBlock),
                                time: toHexQuantity(head.timestamp + 12),
                                baseFeePerGas: "0x0",
                                feeRecipient: bucketCfg.feeRecipient ?? BACKRUN_COINBASE_SENTINEL,
                              },
                              stateOverrides: bucketHasStateDiff
                                ? mergeExternalStateDiffWithInternal(
                                    bucketCfg.extraStateDiff,
                                    {
                                      [compiler.ownerAddress]: {
                                        balance: OWNER_SIM_BALANCE_HEX,
                                        code: buildSolverBatchOwnerCode(compiler.executorAddress),
                                      },
                                      ...(compiler.executorRuntimeCode
                                        ? { [compiler.executorAddress]: { code: compiler.executorRuntimeCode } }
                                        : {}),
                                    },
                                    [compiler.ownerAddress, compiler.executorAddress],
                                  )
                                : {
                                    [compiler.ownerAddress]: {
                                      balance: OWNER_SIM_BALANCE_HEX,
                                      code: buildSolverBatchOwnerCode(compiler.executorAddress),
                                    },
                                    ...(compiler.executorRuntimeCode
                                      ? { [compiler.executorAddress]: { code: compiler.executorRuntimeCode } }
                                      : {}),
                                  },
                              calls: [
                                ...prefixVictimCalls,
                                {
                                  from: compiler.ownerAddress,
                                  to: compiler.ownerAddress,
                                  value: "0x0",
                                  data: batchCalldata,
                                  gas: toHexQuantity(DEFAULT_BATCH_TX_GAS),
                                  gasPrice: "0x0",
                                },
                              ],
                            },
                          ],
                          validation: false,
                          traceTransfers: false,
                        },
                        { blockHash: head.hash, requireCanonical: true },
                      ],
                    },
                    control.signal,
                  );
                  if (resp.error) throw new Error(resp.error.message ?? "solver batch rpc error");
                  const calls = (resp.result as Array<{ calls?: Array<{ status?: string; returnData?: string }> }>)?.[0]?.calls;
                  if (!calls || calls.length < prefixVictimCalls.length + 1) return;
                  for (let p = 0; p < prefixVictimCalls.length; p++) {
                    if (calls[p]?.status !== "0x1") return;
                  }
                  const batchCall = calls[calls.length - 1];
                  if (!batchCall || batchCall.status !== "0x1" || typeof batchCall.returnData !== "string") return;
                  const decoded = decodeSolverBatchReturnData(
                    batchCall.returnData,
                    chunk.length,
                    SOLVER_BATCH_ITEM_GAS_CAP,
                  );
                  for (let i = 0; i < decoded.length; i++) {
                    const d = decoded[i]!;
                    if (d.status !== "success") continue;
                    const grossRaw = d.postBalance > d.preBalance ? d.postBalance - d.preBalance : 0n;
                    scoreSimOutcome(chunk[i]!, grossRaw, d.gasUsed, d.preBalance);
                  }
                }),
              );
            }

            winners.sort((a, b) => {
              const aPos = a.estNetWei > 0n;
              const bPos = b.estNetWei > 0n;
              if (aPos !== bPos) return aPos ? -1 : 1;
              if (aPos) {
                if (b.estNetWei !== a.estNetWei) return b.estNetWei > a.estNetWei ? 1 : -1;
                return b.grossProfitWeth > a.grossProfitWeth ? 1 : b.grossProfitWeth < a.grossProfitWeth ? -1 : 0;
              }
              if (b.grossProfitWeth !== a.grossProfitWeth) return b.grossProfitWeth > a.grossProfitWeth ? 1 : -1;
              return b.estNetWei > a.estNetWei ? 1 : b.estNetWei < a.estNetWei ? -1 : 0;
            });
            return { winners, highestGrossWeth, highestGrossGasUsed, highestGrossToken };
          };

          const coarseBatchRes = await runSolverTrials(coarseTrials);
          const round3aMs = performance.now() - r3aStart;
          const bestCoarse = coarseBatchRes.winners[0];

          const physicalGasFloorWei = MIN_PHYSICAL_ARB_GAS_FLOOR * nextBaseFee;
          if (!bestCoarse || bestCoarse.grossProfitWeth <= physicalGasFloorWei) {
            return {
              outcome: "no_profitable_amount",
              enumRes,
              distinctCycles,
              diagnostics: {
                cyclesTested,
                trialsSimulated: coarseTrials.length,
                bestGrossWeth: coarseBatchRes.highestGrossWeth,
                bestGasUsed: coarseBatchRes.highestGrossGasUsed,
                ...(coarseBatchRes.highestGrossToken ? { flashToken: coarseBatchRes.highestGrossToken } : {}),
              },
              standingBlocked: false,
              standingAllowedWinning: true,
              abortedOrFailed: bucketCfg.solverSignal.aborted,
              round3aMs,
            };
          }

          const r3bStart = performance.now();
          const effectiveWalletBalance =
            this.opts.getOwnerAvailableEthWei?.() ?? VIRTUAL_DRYRUN_WALLET_BALANCE_WEI;
          const livePermitMinBalanceWei = (() => {
            const p = process.env.SEARCHER_LIVE_SESSION_PATH;
            if (!p) return undefined;
            try {
              const raw = JSON.parse(readFileSync(p, "utf8")) as { minimumBalanceWei?: unknown };
              if (typeof raw?.minimumBalanceWei === "string" && /^\d+$/.test(raw.minimumBalanceWei)) {
                return BigInt(raw.minimumBalanceWei);
              }
            } catch {
              // ignore unreadable permit; fallback uses BRIBE_WALLET_RESERVE
            }
            return undefined;
          })();

          const buildEvaluatedWaveFromSimResult = (
            trial: SolverTrial,
            sim: SimulationResult,
            waveNum: 1 | 2,
            loweringReceipt?: StaticLoweringSimReceipt,
          ): BackrunEvaluatedWave | { readonly failedOutcome: BackrunEvaluationOutcome } => {
            if (!sim.success || sim.grossProfit <= 0n || sim.gasUsed <= 0n) {
              return { failedOutcome: "final_verification_failed" };
            }
            const profitToken = trial.profitToken;
            const isWethProfit = profitToken.toLowerCase() === WETH_LOWER;

            if (isWethProfit) {
              const grossWeth = sim.grossProfit;
              const selected = selectOptimalWethBribeMode({
                rawSwapGasUsed: sim.gasUsed,
                nextBaseFee,
                grossProfitWeth: grossWeth,
                minNetProfitWei: this.minNetProfitWei,
                walletBalance: effectiveWalletBalance,
                preWethBalance: sim.preProfitTokenBalance,
                executeCalldataHex: sim.calldata,
                nativeSweepSupported: nativeSweep,
                fastV3SweepSupported: fastV3Sweep,
                computeBribeWei: (dist) => this.computeCappedBribeWei(dist),
                ...(livePermitMinBalanceWei !== undefined ? { walletFloorWei: livePermitMinBalanceWei } : {}),
              });
              if (!selected) {
                return { failedOutcome: "net_profit_below_threshold" };
              }
              if (selected.bribeMode === "gas-priority-fee") {
                const guarded = buildWethProfitGuardCalldata({
                  executeCalldataHex: sim.calldata,
                  preWethBalance: sim.preProfitTokenBalance!,
                  minProfitWeth: selected.minGuardProfitWeth!,
                });
                return {
                  wave: waveNum,
                  victimTxHash: tx.hash,
                  targetBlock,
                  replacementUuid,
                  ...bucketWaveMeta,
                  edgeIds: trial.edgeIds,
                  amountInWeth: trial.amountInWeth,
                  profitToken: ADDR.WETH,
                  expectedGrossProfitRaw: grossWeth,
                  bribeMode: "gas-priority-fee",
                  maxPriorityFeePerGas: selected.maxPriorityFeePerGas,
                  fastV3SweepSupported: fastV3Sweep,
                  ...(sim.preProfitTokenBalance !== undefined ? { preWethBalance: sim.preProfitTokenBalance } : {}),
                  sweepMode: guarded.mode,
                  ...(loweringReceipt
                    ? { loweredMode: loweringReceipt.mode, loweredSavedGas: loweringReceipt.savedGas }
                    : {}),
                  executeCalldataHex: sim.calldata,
                  sweepCalldataHex: guarded.calldataHex,
                  expectedGrossProfitWeth: grossWeth,
                  expectedBaseGasCostWei: selected.baseGasCostWei,
                  coinbaseBidWei: selected.coinbaseBidWei,
                  expectedNetProfitWei: selected.expectedNetProfitWei,
                  gasUsed: selected.totalGasUsed,
                  nextBaseFeePerGas: nextBaseFee,
                  evalMs: performance.now() - startedAt,
                };
              }
              const optimalSweep = buildOptimalWethSweepCalldata({
                executeCalldataHex: sim.calldata,
                botvmAddress: compiler.executorAddress,
                ownerAddress: compiler.ownerAddress,
                grossProfitWeth: grossWeth,
                bribeWei: selected.coinbaseBidWei,
                preWethBalance: sim.preProfitTokenBalance,
                nativeSweepSupported: nativeSweep,
                fastV3SweepSupported: fastV3Sweep,
              });
              return {
                wave: waveNum,
                victimTxHash: tx.hash,
                targetBlock,
                replacementUuid,
                ...bucketWaveMeta,
                edgeIds: trial.edgeIds,
                amountInWeth: trial.amountInWeth,
                profitToken: ADDR.WETH,
                expectedGrossProfitRaw: grossWeth,
                bribeMode: "coinbase-transfer",
                maxPriorityFeePerGas: 0n,
                fastV3SweepSupported: fastV3Sweep,
                ...(sim.preProfitTokenBalance !== undefined ? { preWethBalance: sim.preProfitTokenBalance } : {}),
                sweepMode: optimalSweep.mode,
                ...(loweringReceipt
                  ? { loweredMode: loweringReceipt.mode, loweredSavedGas: loweringReceipt.savedGas }
                  : {}),
                executeCalldataHex: sim.calldata,
                sweepCalldataHex: optimalSweep.calldataHex,
                expectedGrossProfitWeth: grossWeth,
                expectedBaseGasCostWei: selected.baseGasCostWei,
                coinbaseBidWei: selected.coinbaseBidWei,
                expectedNetProfitWei: selected.expectedNetProfitWei,
                gasUsed: selected.totalGasUsed,
                nextBaseFeePerGas: nextBaseFee,
                evalMs: performance.now() - startedAt,
              };
            }

            const grossWeth = this.opts.graph.valueTokenInWeth(profitToken, sim.grossProfit);
            if (grossWeth === null || grossWeth <= 0n) {
              return { failedOutcome: "final_verification_failed" };
            }
            const totalGasUsed = sim.gasUsed;
            const baseGasCost = totalGasUsed * nextBaseFee;
            if (grossWeth <= baseGasCost + this.minNetProfitWei) {
              return { failedOutcome: "net_profit_below_threshold" };
            }
            const distributable = grossWeth - baseGasCost;
            const desiredBidWei = this.computeCappedBribeWei(distributable);
            let fees: ReturnType<typeof computeSubmissionFees>;
            try {
              fees = computeSubmissionFees({
                measuredGasUsed: totalGasUsed,
                targetBaseFee: nextBaseFee,
                bribeWei: desiredBidWei,
                walletBalance: effectiveWalletBalance,
                basis: "measured-gas",
                paymentMode: "gas-priority-fee",
                expectedProfitEth: grossWeth,
              });
            } catch {
              return { failedOutcome: "net_profit_below_threshold" };
            }
            const coinbaseBidWei = fees.estimatedBribeWei;
            const netProfitWei = grossWeth - baseGasCost - coinbaseBidWei;
            if (coinbaseBidWei <= 0n || netProfitWei < this.minNetProfitWei) {
              return { failedOutcome: "net_profit_below_threshold" };
            }
            return {
              wave: waveNum,
              victimTxHash: tx.hash,
              targetBlock,
              replacementUuid,
              ...bucketWaveMeta,
              edgeIds: trial.edgeIds,
              amountInWeth: trial.amountInWeth,
              profitToken,
              expectedGrossProfitRaw: sim.grossProfit,
              bribeMode: "gas-priority-fee",
              maxPriorityFeePerGas: fees.priorityFee,
              fastV3SweepSupported: fastV3Sweep,
              ...(loweringReceipt
                ? { loweredMode: loweringReceipt.mode, loweredSavedGas: loweringReceipt.savedGas }
                : {}),
              executeCalldataHex: sim.calldata,
              sweepCalldataHex: sim.calldata,
              expectedGrossProfitWeth: grossWeth,
              expectedBaseGasCostWei: baseGasCost,
              coinbaseBidWei,
              expectedNetProfitWei: netProfitWei,
              gasUsed: totalGasUsed,
              nextBaseFeePerGas: nextBaseFee,
              evalMs: performance.now() - startedAt,
            };
          };

          const verifyMockFallbackWave = async (
            candidate: CoarseWinner,
            wave: 1 | 2,
          ): Promise<BackrunEvaluatedWave | { readonly failedOutcome: BackrunEvaluationOutcome }> => {
            const profitToken = candidate.trial.profitToken;
            const isWethProfit = profitToken.toLowerCase() === WETH_LOWER;
            const useFast0x12 =
              isWethProfit &&
              canUseFastV3WethSweep(fastV3Sweep, candidate.preProfitTokenBalance, candidate.grossProfitWeth);
            const sweepGasOverhead = isWethProfit
              ? resolveCoinbaseSweepGasOverhead(nativeSweep, useFast0x12)
              : 0n;
            const estGasUnits = candidate.gasUsed + sweepGasOverhead + 21_000n;
            const estBaseCost = estGasUnits * nextBaseFee;
            if (candidate.grossProfitWeth <= estBaseCost + this.minNetProfitWei) {
              return { failedOutcome: "net_profit_below_threshold" };
            }
            const distributable = candidate.grossProfitWeth - estBaseCost;
            let coinbaseBidWei = this.computeCappedBribeWei(distributable);

            const mockCoinbase = bucketCfg.feeRecipient ?? BACKRUN_COINBASE_SENTINEL;
            const observerCode = buildBalancePairObserverCode(compiler.ownerAddress, mockCoinbase);
            const obsCall = {
              from: BALANCE_PAIR_SENDER,
              to: BALANCE_PAIR_OBSERVER,
              value: "0x0",
              data: "0x",
              gas: "0x30000",
              gasPrice: "0x0",
            };

            if (isWethProfit) {
              const sweep = buildOptimalWethSweepCalldata({
                executeCalldataHex: candidate.trial.executeCalldataHex,
                botvmAddress: compiler.executorAddress,
                ownerAddress: compiler.ownerAddress,
                grossProfitWeth: candidate.grossProfitWeth,
                bribeWei: coinbaseBidWei,
                preWethBalance: candidate.preProfitTokenBalance,
                nativeSweepSupported: nativeSweep,
                fastV3SweepSupported: fastV3Sweep,
                useRawEntry: compiler.preferRawEntry,
              });
              const finalResp = await this.opts.rpc.postSingle(
                {
                  jsonrpc: "2.0",
                  id: 1,
                  method: "eth_simulateV1",
                  params: [
                    {
                      blockStateCalls: [
                        {
                          blockOverrides: {
                            number: toHexQuantity(targetBlock),
                            time: toHexQuantity(head.timestamp + 12),
                            baseFeePerGas: toHexQuantity(nextBaseFee),
                            feeRecipient: mockCoinbase,
                          },
                          stateOverrides: bucketHasStateDiff
                            ? mergeExternalStateDiffWithInternal(
                                bucketCfg.extraStateDiff,
                                {
                                  [compiler.ownerAddress]: { balance: OWNER_SIM_BALANCE_HEX },
                                  [BALANCE_PAIR_OBSERVER]: { code: observerCode },
                                  ...(compiler.executorRuntimeCode
                                    ? { [compiler.executorAddress]: { code: compiler.executorRuntimeCode } }
                                    : {}),
                                },
                                [compiler.ownerAddress, compiler.executorAddress, BALANCE_PAIR_OBSERVER, BALANCE_PAIR_SENDER],
                              )
                            : {
                                [compiler.ownerAddress]: { balance: OWNER_SIM_BALANCE_HEX },
                                [BALANCE_PAIR_OBSERVER]: { code: observerCode },
                                ...(compiler.executorRuntimeCode
                                  ? { [compiler.executorAddress]: { code: compiler.executorRuntimeCode } }
                                  : {}),
                              },
                          calls: [
                            ...effectivePrefixRawCalls,
                            obsCall,
                            {
                              from: compiler.ownerAddress,
                              to: compiler.executorAddress,
                              value: "0x0",
                              data: sweep.calldataHex,
                              gas: toHexQuantity(DEFAULT_BOT_TX_GAS),
                              gasPrice: toHexQuantity(nextBaseFee),
                            },
                            obsCall,
                          ],
                        },
                      ],
                      validation: false,
                      traceTransfers: false,
                    },
                    { blockHash: head.hash, requireCanonical: true },
                  ],
                },
                bucketCfg.solverSignal,
              );
              if (finalResp.error) return { failedOutcome: "final_verification_failed" };
              const fCalls = (
                finalResp.result as Array<{ calls?: Array<{ status?: string; returnData?: string; gasUsed?: string }> }>
              )?.[0]?.calls;
              if (!fCalls || fCalls.length < effectivePrefixRawCalls.length + 3) {
                return { failedOutcome: "final_verification_failed" };
              }
              for (let p = 0; p < effectivePrefixRawCalls.length; p++) {
                if (fCalls[p]?.status !== "0x1") return { failedOutcome: "final_verification_failed" };
              }
              const preCall = fCalls[effectivePrefixRawCalls.length]!;
              const botCall = fCalls[effectivePrefixRawCalls.length + 1]!;
              const postCall = fCalls[effectivePrefixRawCalls.length + 2]!;
              if (preCall.status !== "0x1" || botCall.status !== "0x1" || postCall.status !== "0x1") {
                return { failedOutcome: "final_verification_failed" };
              }
              const preBal = decodeBalancePair(preCall.returnData ?? "");
              const postBal = decodeBalancePair(postCall.returnData ?? "");
              const actualGasUsed = parseHexQuantity(botCall.gasUsed);
              if (!preBal || !postBal || actualGasUsed === null || actualGasUsed <= 0n) {
                return { failedOutcome: "final_verification_failed" };
              }
              const actualCoinbaseDelta = postBal.coinbaseBal - preBal.coinbaseBal;
              if (actualCoinbaseDelta !== coinbaseBidWei) {
                return { failedOutcome: "final_verification_failed" };
              }
              const actualBaseGasCost = actualGasUsed * nextBaseFee;
              const actualOwnerNetDelta = postBal.ownerBal - preBal.ownerBal;
              const expectedOwnerNet = candidate.grossProfitWeth - coinbaseBidWei - actualBaseGasCost;
              if (actualOwnerNetDelta < expectedOwnerNet || actualOwnerNetDelta < this.minNetProfitWei) {
                return { failedOutcome: "net_profit_below_threshold" };
              }
              return {
                wave,
                victimTxHash: tx.hash,
                targetBlock,
                replacementUuid,
                ...bucketWaveMeta,
                edgeIds: candidate.trial.edgeIds,
                amountInWeth: candidate.trial.amountInWeth,
                profitToken: ADDR.WETH,
                expectedGrossProfitRaw: candidate.grossProfitRaw,
                bribeMode: "coinbase-transfer",
                maxPriorityFeePerGas: 0n,
                fastV3SweepSupported: fastV3Sweep,
                ...(candidate.preProfitTokenBalance !== undefined
                  ? { preWethBalance: candidate.preProfitTokenBalance }
                  : {}),
                sweepMode: sweep.mode,
                executeCalldataHex: candidate.trial.executeCalldataHex,
                sweepCalldataHex: sweep.calldataHex,
                expectedGrossProfitWeth: candidate.grossProfitWeth,
                expectedBaseGasCostWei: actualBaseGasCost,
                coinbaseBidWei,
                expectedNetProfitWei: actualOwnerNetDelta,
                gasUsed: actualGasUsed,
                nextBaseFeePerGas: nextBaseFee,
                evalMs: performance.now() - startedAt,
              };
            }

            let fees: ReturnType<typeof computeSubmissionFees>;
            try {
              fees = computeSubmissionFees({
                measuredGasUsed: estGasUnits,
                targetBaseFee: nextBaseFee,
                bribeWei: coinbaseBidWei,
                walletBalance: effectiveWalletBalance,
                basis: "measured-gas",
                paymentMode: "gas-priority-fee",
                expectedProfitEth: candidate.grossProfitWeth,
              });
            } catch {
              return { failedOutcome: "net_profit_below_threshold" };
            }
            coinbaseBidWei = fees.estimatedBribeWei;
            const priorityFeePerGas = fees.priorityFee;
            if (priorityFeePerGas <= 0n) {
              return { failedOutcome: "net_profit_below_threshold" };
            }
            const balOfCalldata =
              "0x70a08231" + compiler.executorAddress.toLowerCase().replace(/^0x/, "").padStart(64, "0");
            const tokBalCall = {
              from: BALANCE_PAIR_SENDER,
              to: profitToken,
              value: "0x0",
              data: balOfCalldata,
              gas: "0x30000",
              gasPrice: "0x0",
            };
            const finalResp = await this.opts.rpc.postSingle(
              {
                jsonrpc: "2.0",
                id: 1,
                method: "eth_simulateV1",
                params: [
                  {
                    blockStateCalls: [
                      {
                        blockOverrides: {
                          number: toHexQuantity(targetBlock),
                          time: toHexQuantity(head.timestamp + 12),
                          baseFeePerGas: toHexQuantity(nextBaseFee),
                          feeRecipient: mockCoinbase,
                        },
                        stateOverrides: bucketHasStateDiff
                          ? mergeExternalStateDiffWithInternal(
                              bucketCfg.extraStateDiff,
                              {
                                [compiler.ownerAddress]: { balance: OWNER_SIM_BALANCE_HEX },
                                [BALANCE_PAIR_OBSERVER]: { code: observerCode },
                                ...(compiler.executorRuntimeCode
                                  ? { [compiler.executorAddress]: { code: compiler.executorRuntimeCode } }
                                  : {}),
                              },
                              [compiler.ownerAddress, compiler.executorAddress, BALANCE_PAIR_OBSERVER, BALANCE_PAIR_SENDER],
                            )
                          : {
                              [compiler.ownerAddress]: { balance: OWNER_SIM_BALANCE_HEX },
                              [BALANCE_PAIR_OBSERVER]: { code: observerCode },
                              ...(compiler.executorRuntimeCode
                                ? { [compiler.executorAddress]: { code: compiler.executorRuntimeCode } }
                                : {}),
                            },
                        calls: [
                          ...effectivePrefixRawCalls,
                          obsCall,
                          tokBalCall,
                          {
                            from: compiler.ownerAddress,
                            to: compiler.executorAddress,
                            value: "0x0",
                            data: candidate.trial.executeCalldataHex,
                            gas: toHexQuantity(DEFAULT_BOT_TX_GAS),
                            maxFeePerGas: toHexQuantity(nextBaseFee + priorityFeePerGas),
                            maxPriorityFeePerGas: toHexQuantity(priorityFeePerGas),
                          },
                          obsCall,
                          tokBalCall,
                        ],
                      },
                    ],
                    validation: false,
                    traceTransfers: false,
                  },
                  { blockHash: head.hash, requireCanonical: true },
                ],
              },
              bucketCfg.solverSignal,
            );
            if (finalResp.error) return { failedOutcome: "final_verification_failed" };
            const fCalls = (
              finalResp.result as Array<{ calls?: Array<{ status?: string; returnData?: string; gasUsed?: string }> }>
            )?.[0]?.calls;
            if (!fCalls || fCalls.length < effectivePrefixRawCalls.length + 5) {
              return { failedOutcome: "final_verification_failed" };
            }
            for (let p = 0; p < effectivePrefixRawCalls.length; p++) {
              if (fCalls[p]?.status !== "0x1") return { failedOutcome: "final_verification_failed" };
            }
            const preObs = fCalls[effectivePrefixRawCalls.length]!;
            const preTok = fCalls[effectivePrefixRawCalls.length + 1]!;
            const botCall = fCalls[effectivePrefixRawCalls.length + 2]!;
            const postObs = fCalls[effectivePrefixRawCalls.length + 3]!;
            const postTok = fCalls[effectivePrefixRawCalls.length + 4]!;
            if (
              preObs.status !== "0x1" ||
              preTok.status !== "0x1" ||
              botCall.status !== "0x1" ||
              postObs.status !== "0x1" ||
              postTok.status !== "0x1"
            ) {
              return { failedOutcome: "final_verification_failed" };
            }
            const preBal = decodeBalancePair(preObs.returnData ?? "");
            const postBal = decodeBalancePair(postObs.returnData ?? "");
            const preTokBal = parseHexQuantity(preTok.returnData);
            const postTokBal = parseHexQuantity(postTok.returnData);
            const actualGasUsed = parseHexQuantity(botCall.gasUsed);
            if (
              !preBal ||
              !postBal ||
              preTokBal === null ||
              postTokBal === null ||
              actualGasUsed === null ||
              actualGasUsed <= 0n
            ) {
              return { failedOutcome: "final_verification_failed" };
            }
            const actualTokenProfit = postTokBal > preTokBal ? postTokBal - preTokBal : 0n;
            if (actualTokenProfit <= 0n || actualTokenProfit < candidate.grossProfitRaw) {
              return { failedOutcome: "final_verification_failed" };
            }
            const actualGrossWeth =
              this.opts.graph.valueTokenInWeth(profitToken, actualTokenProfit) ?? candidate.grossProfitWeth;
            const actualBaseGasCost = actualGasUsed * nextBaseFee;
            if (actualGrossWeth <= actualBaseGasCost + this.minNetProfitWei) {
              return { failedOutcome: "net_profit_below_threshold" };
            }
            let actualFees: ReturnType<typeof computeSubmissionFees>;
            try {
              actualFees = computeSubmissionFees({
                measuredGasUsed: actualGasUsed,
                targetBaseFee: nextBaseFee,
                bribeWei: this.computeCappedBribeWei(actualGrossWeth - actualBaseGasCost),
                walletBalance: effectiveWalletBalance,
                basis: "measured-gas",
                paymentMode: "gas-priority-fee",
                expectedProfitEth: actualGrossWeth,
              });
            } catch {
              return { failedOutcome: "net_profit_below_threshold" };
            }
            const appliedBid = actualFees.estimatedBribeWei;
            const actualNetWeth = actualGrossWeth - actualBaseGasCost - appliedBid;
            if (appliedBid <= 0n || actualNetWeth < this.minNetProfitWei) {
              return { failedOutcome: "net_profit_below_threshold" };
            }
            return {
              wave,
              victimTxHash: tx.hash,
              targetBlock,
              replacementUuid,
              ...bucketWaveMeta,
              edgeIds: candidate.trial.edgeIds,
              amountInWeth: candidate.trial.amountInWeth,
              profitToken,
              expectedGrossProfitRaw: actualTokenProfit,
              bribeMode: "gas-priority-fee",
              maxPriorityFeePerGas: actualFees.priorityFee,
              fastV3SweepSupported: fastV3Sweep,
              executeCalldataHex: candidate.trial.executeCalldataHex,
              sweepCalldataHex: candidate.trial.executeCalldataHex,
              expectedGrossProfitWeth: actualGrossWeth,
              expectedBaseGasCostWei: actualBaseGasCost,
              coinbaseBidWei: appliedBid,
              expectedNetProfitWei: actualNetWeth,
              gasUsed: actualGasUsed,
              nextBaseFeePerGas: nextBaseFee,
              evalMs: performance.now() - startedAt,
            };
          };

          let standingBlocked = false;
          const standingAllowed = (edgeIds: readonly string[]): boolean =>
            evaluateStandingGuard(
              edgeIds.map((id) => {
                const te = this.opts.graph.getEdge(id)?.tokenEdge;
                return te
                  ? {
                      leavesStandingPosition: te.leavesStandingPosition,
                      slotKind: te.slotKind,
                      protocolAction: te.protocolAction,
                    }
                  : { leavesStandingPosition: true };
              }),
              this.opts.standingMarkerPath,
            ).allowed;
          const emitWave = async (wave: BackrunEvaluatedWave): Promise<void> => {
            if (!standingAllowed(wave.edgeIds)) {
              standingBlocked = true;
              return;
            }
            await bucketCfg.onQualifiedWave(wave);
          };

          let winningWave: BackrunEvaluatedWave | undefined;
          let terminalFailedOutcome: BackrunEvaluationOutcome = "final_verification_failed";
          let totalTrialsSimulated = coarseTrials.length;
          let diagBestGrossWeth = bestCoarse.grossProfitWeth;
          let diagBestGasUsed = bestCoarse.gasUsed;
          let diagLoweredReceipt: StaticLoweringSimReceipt | undefined;
          let diagSweepMode: WethSweepEncodingMode | undefined;

          if (compiler.simulator && bestCoarse.trial.plan) {
            const r3bDeadlineAtMs = bucketCfg.allowTailBudget
              ? Math.max(bucketCfg.solverDeadlineAtMs, Date.now() + this.round3bTailBudgetMs)
              : bucketCfg.solverDeadlineAtMs;
            const r3bController = new AbortController();
            const r3bTimeoutMs = Math.max(1, r3bDeadlineAtMs - Date.now());
            const r3bTimer = setTimeout(
              () => r3bController.abort(new Error("backrun Round 3b tail budget exceeded")),
              r3bTimeoutMs,
            );
            const parentAbortSignal = bucketCfg.allowTailBudget ? externalSignal : bucketCfg.solverSignal;
            const onR3bExternalAbort = () =>
              r3bController.abort(parentAbortSignal?.reason ?? new Error("external abort"));
            if (parentAbortSignal?.aborted) onR3bExternalAbort();
            else parentAbortSignal?.addEventListener("abort", onR3bExternalAbort, { once: true });

            const pendingDispatches: Promise<void>[] = [];
            const dispatchWaveAsync = (wave: BackrunEvaluatedWave): Promise<void> => {
              const p = Promise.resolve()
                .then(() => emitWave(wave))
                .then(
                  () => undefined,
                  () => undefined,
                );
              pendingDispatches.push(p);
              return p;
            };

            try {
              const unloweredSim = await compiler.simulator.simulate(bestCoarse.trial.plan, {
                source: simSource,
                header: simHeader,
                captureAmountEvidence: false,
                prefixCalls: ethPrefixCalls,
                ...(bucketHasStateDiff ? { extraStateDiffOverrides: bucketCfg.extraStateDiff } : {}),
                ...(bucketCfg.feeRecipient ? { blockFeeRecipient: bucketCfg.feeRecipient } : {}),
                signal: r3bController.signal,
                deadlineAtMs: r3bDeadlineAtMs,
              });
              totalTrialsSimulated++;

              if (unloweredSim.success && unloweredSim.grossProfit > 0n) {
                const gWeth =
                  bestCoarse.trial.profitToken.toLowerCase() === WETH_LOWER
                    ? unloweredSim.grossProfit
                    : (this.opts.graph.valueTokenInWeth(bestCoarse.trial.profitToken, unloweredSim.grossProfit) ?? 0n);
                if (gWeth >= diagBestGrossWeth) {
                  diagBestGrossWeth = gWeth;
                }
                diagBestGasUsed = unloweredSim.gasUsed;

                const useLowerFirst =
                  this.builderChannelLowerFirst &&
                  (ctx.victimSource === "builder-state-stream" || ctx.victimSource === "public-mempool");

                if (useLowerFirst) {
                  // Lower-first on Builder HTTP channels: pay ~15–25ms local Reth verification
                  // once (capped to 180ms sub-budget with automatic fallback to unloweredSim) and
                  // dispatch a single compact, max-bid lowered Wave 1 without clogging builder lanes.
                  const loweringSubDeadlineMs = Math.min(r3bDeadlineAtMs, Date.now() + 180);
                  const loweringOutcome = await runFinalSimWithLowering<BackrunEvaluatedWave>({
                    mode: "single-lowered",
                    plan: bestCoarse.trial.plan,
                    unloweredSim,
                    grossProfitWeth: gWeth,
                    nextBaseFee,
                    lowerProfitableSimulation: (plan, sim, ctrl) =>
                      compiler.simulator!.tryLowerProfitablePlan(plan, sim, ctrl),
                    signal: r3bController.signal,
                    loweringDeadlineAtMs: loweringSubDeadlineMs,
                  });
                  const receipt = loweringOutcome.lowered
                    ? (loweringOutcome.loweringReceipt ?? getStaticLoweringReceipt(loweringOutcome.finalSim))
                    : undefined;
                  if (receipt) diagLoweredReceipt = receipt;
                  diagBestGasUsed = loweringOutcome.finalSim.gasUsed;
                  const wave1 = buildEvaluatedWaveFromSimResult(
                    bestCoarse.trial,
                    loweringOutcome.finalSim,
                    1,
                    receipt,
                  );
                  if (!("failedOutcome" in wave1)) {
                    diagSweepMode = wave1.sweepMode;
                    dispatchWaveAsync(wave1);
                    winningWave = wave1;
                  } else {
                    terminalFailedOutcome = wave1.failedOutcome;
                  }
                } else {
                  const loweringOutcome = await runFinalSimWithLowering<BackrunEvaluatedWave>({
                    mode: "early-wave1-plus-lowered",
                    plan: bestCoarse.trial.plan,
                    unloweredSim,
                    grossProfitWeth: gWeth,
                    nextBaseFee,
                    lowerProfitableSimulation: (plan, sim, ctrl) =>
                      compiler.simulator!.tryLowerProfitablePlan(plan, sim, ctrl),
                    signal: r3bController.signal,
                    loweringDeadlineAtMs: r3bDeadlineAtMs,
                    buildEarlyWave: (sim) => {
                      const wave1Candidate = buildEvaluatedWaveFromSimResult(bestCoarse.trial, sim, 1);
                      if ("failedOutcome" in wave1Candidate) {
                        terminalFailedOutcome = wave1Candidate.failedOutcome;
                        return null;
                      }
                      diagSweepMode = wave1Candidate.sweepMode;
                      return wave1Candidate;
                    },
                    dispatchEarlyWaveAsync: (wave1) => dispatchWaveAsync(wave1),
                  });

                  if (loweringOutcome.earlyWave) {
                    winningWave = loweringOutcome.earlyWave;
                  }

                  if (loweringOutcome.lowered) {
                    const receipt = loweringOutcome.loweringReceipt ?? getStaticLoweringReceipt(loweringOutcome.finalSim);
                    diagLoweredReceipt = receipt;
                    diagBestGasUsed = loweringOutcome.finalSim.gasUsed;
                    const loweredWave = buildEvaluatedWaveFromSimResult(
                      bestCoarse.trial,
                      loweringOutcome.finalSim,
                      winningWave ? 2 : 1,
                      receipt,
                    );
                    if (!("failedOutcome" in loweredWave)) {
                      diagSweepMode = loweredWave.sweepMode ?? diagSweepMode;
                      if (!winningWave || loweredWave.coinbaseBidWei > winningWave.coinbaseBidWei) {
                        dispatchWaveAsync(loweredWave);
                        winningWave = loweredWave;
                      }
                    } else if (!winningWave) {
                      terminalFailedOutcome = loweredWave.failedOutcome;
                    }
                  }
                }

                if (
                  this.enableWave2Refine &&
                  winningWave &&
                  !r3bController.signal.aborted &&
                  Date.now() + 70 < r3bDeadlineAtMs
                ) {
                  const bestTrial = bestCoarse.trial;
                  const cycleRawGrid = cycleRawGridByIndex.get(bestTrial.cycleIndex) ?? [bestTrial.amountInRaw];
                  const evaluatedSet = new Set<bigint>(cycleRawGrid);
                  const pos = cycleRawGrid.indexOf(bestTrial.amountInRaw);
                  const curLo = pos > 0 ? cycleRawGrid[pos - 1]! : bestTrial.amountInRaw / 3n;
                  const rawUpper = bestTrial.amountInRaw * 3n;
                  const maxCap = bestTrial.maxFlashAmount > 0n ? bestTrial.maxFlashAmount : rawUpper;
                  const curHi =
                    pos >= 0 && pos + 1 < cycleRawGrid.length
                      ? cycleRawGrid[pos + 1]!
                      : rawUpper < maxCap
                        ? rawUpper
                        : maxCap;

                  const winnerProfitByAmt = new Map<bigint, bigint>();
                  for (const w of coarseBatchRes.winners) {
                    if (w.trial.cycleIndex === bestTrial.cycleIndex) {
                      const prev = winnerProfitByAmt.get(w.trial.amountInRaw);
                      if (prev === undefined || w.grossProfitWeth > prev) {
                        winnerProfitByAmt.set(w.trial.amountInRaw, w.grossProfitWeth);
                      }
                    }
                  }
                  const parabolicSamples: ParabolicAmountSample[] = cycleRawGrid.map((amt) => ({
                    amount: amt,
                    profit: winnerProfitByAmt.get(amt) ?? 0n,
                  }));
                  const probeAmountsRaw = selectParabolicGuidedProbes({
                    curLo,
                    curHi,
                    curBest: bestTrial.amountInRaw,
                    count: 4,
                    evaluated: evaluatedSet,
                    samples: parabolicSamples,
                  });
                  const refineTrials: SolverTrial[] = [];
                  for (const amtRaw of probeAmountsRaw) {
                    if (amtRaw <= 0n) continue;
                    const amtWeth =
                      bestTrial.profitToken.toLowerCase() === WETH_LOWER
                        ? amtRaw
                        : (this.opts.graph.valueTokenInWeth(bestTrial.profitToken, amtRaw) ?? bestTrial.amountInWeth);
                    const compiled = compiler.compileCycleExecution({
                      edgeIds: bestTrial.edgeIds,
                      amountInWeth: amtWeth,
                      amountIn: amtRaw,
                      sourceBlock: head.number,
                      sourceBlockHash: head.hash,
                      alreadyRotated: true,
                      quoteOverrides: mergedQuoteMap,
                    });
                    if (!compiled || !compiled.plan) continue;
                    refineTrials.push({
                      cycleIndex: bestTrial.cycleIndex,
                      routeId: bestTrial.routeId,
                      edgeIds: compiled.rotatedEdgeIds ?? bestTrial.edgeIds,
                      profitToken: compiled.profitToken,
                      amountInRaw: amtRaw,
                      amountInWeth: amtWeth,
                      seedAmountRaw: 0n,
                      maxFlashAmount: compiled.maxFlashAmount ?? bestTrial.maxFlashAmount,
                      executeCalldataHex: compiled.executeCalldataHex,
                      plan: compiled.plan,
                    });
                  }

                  if (refineTrials.length > 0) {
                    totalTrialsSimulated += refineTrials.length;
                    const refineBatchRes = await runSolverTrials(refineTrials, {
                      signal: r3bController.signal,
                      deadlineAtMs: r3bDeadlineAtMs,
                    });
                    const bestRefine = refineBatchRes.winners[0];
                    if (bestRefine && bestRefine.grossProfitWeth > winningWave.expectedGrossProfitWeth) {
                      const refSim0 = await compiler.simulator.simulate(bestRefine.trial.plan!, {
                        source: simSource,
                        header: simHeader,
                        captureAmountEvidence: false,
                        prefixCalls: ethPrefixCalls,
                        ...(bucketHasStateDiff ? { extraStateDiffOverrides: bucketCfg.extraStateDiff } : {}),
                        ...(bucketCfg.feeRecipient ? { blockFeeRecipient: bucketCfg.feeRecipient } : {}),
                        signal: r3bController.signal,
                        deadlineAtMs: r3bDeadlineAtMs,
                      });
                      const refLowered = await runFinalSimWithLowering({
                        mode: "single-lowered",
                        plan: bestRefine.trial.plan!,
                        unloweredSim: refSim0,
                        grossProfitWeth: bestRefine.grossProfitWeth,
                        nextBaseFee,
                        lowerProfitableSimulation: (plan, sim, ctrl) =>
                          compiler.simulator!.tryLowerProfitablePlan(plan, sim, ctrl),
                        signal: r3bController.signal,
                        loweringDeadlineAtMs: r3bDeadlineAtMs,
                      });
                      const refSim = refLowered.finalSim;
                      const refReceipt = refLowered.loweringReceipt ?? getStaticLoweringReceipt(refSim);
                      if (refReceipt) diagLoweredReceipt = refReceipt;
                      const refWave = buildEvaluatedWaveFromSimResult(bestRefine.trial, refSim, 2, refReceipt);
                      if (!("failedOutcome" in refWave) && refWave.coinbaseBidWei > winningWave.coinbaseBidWei) {
                        diagSweepMode = refWave.sweepMode ?? diagSweepMode;
                        dispatchWaveAsync(refWave);
                        winningWave = refWave;
                      }
                    }
                  }
                }
              }
            } finally {
              clearTimeout(r3bTimer);
              parentAbortSignal?.removeEventListener("abort", onR3bExternalAbort);
              if (pendingDispatches.length > 0) {
                await Promise.allSettled(pendingDispatches);
              }
            }
          } else {
            const wave1Res = await verifyMockFallbackWave(bestCoarse, 1);
            if ("failedOutcome" in wave1Res) {
              terminalFailedOutcome = wave1Res.failedOutcome;
            } else {
              diagSweepMode = wave1Res.sweepMode;
              await emitWave(wave1Res);
              winningWave = wave1Res;

              if (
                this.enableWave2Refine &&
                !bucketCfg.solverSignal.aborted &&
                Date.now() + 80 < bucketCfg.solverDeadlineAtMs
              ) {
                const bestTrial = bestCoarse.trial;
                const cycleRawGrid = cycleRawGridByIndex.get(bestTrial.cycleIndex) ?? [bestTrial.amountInRaw];
                const evaluatedSet = new Set<bigint>(cycleRawGrid);
                const pos = cycleRawGrid.indexOf(bestTrial.amountInRaw);
                const curLo = pos > 0 ? cycleRawGrid[pos - 1]! : bestTrial.amountInRaw / 3n;
                const curHi =
                  pos >= 0 && pos + 1 < cycleRawGrid.length ? cycleRawGrid[pos + 1]! : bestTrial.amountInRaw * 3n;
                const winnerProfitByAmt = new Map<bigint, bigint>();
                for (const w of coarseBatchRes.winners) {
                  if (w.trial.cycleIndex === bestTrial.cycleIndex) {
                    const prev = winnerProfitByAmt.get(w.trial.amountInRaw);
                    if (prev === undefined || w.grossProfitWeth > prev) {
                      winnerProfitByAmt.set(w.trial.amountInRaw, w.grossProfitWeth);
                    }
                  }
                }
                const parabolicSamples: ParabolicAmountSample[] = cycleRawGrid.map((amt) => ({
                  amount: amt,
                  profit: winnerProfitByAmt.get(amt) ?? 0n,
                }));
                const probeAmountsRaw = selectParabolicGuidedProbes({
                  curLo,
                  curHi,
                  curBest: bestTrial.amountInRaw,
                  count: 4,
                  evaluated: evaluatedSet,
                  samples: parabolicSamples,
                });
                const refineTrials: SolverTrial[] = [];
                for (const amtRaw of probeAmountsRaw) {
                  const amtWeth = (bestTrial.amountInWeth * amtRaw) / (bestTrial.amountInRaw || 1n);
                  if (amtRaw <= 0n) continue;
                  const compiled = compiler.compileCycleExecution({
                    edgeIds: bestTrial.edgeIds,
                    amountInWeth: amtWeth,
                    amountIn: amtRaw,
                    sourceBlock: head.number,
                    sourceBlockHash: head.hash,
                    quoteOverrides: mergedQuoteMap,
                  });
                  if (!compiled) continue;
                  const item = buildSolverBatchItem(compiled.profitToken, compiled.executeCalldataHex);
                  if (item) {
                    refineTrials.push({
                      cycleIndex: bestTrial.cycleIndex,
                      routeId: bestTrial.routeId,
                      edgeIds: compiled.rotatedEdgeIds ?? bestTrial.edgeIds,
                      profitToken: compiled.profitToken,
                      amountInRaw: amtRaw,
                      amountInWeth: amtWeth,
                      seedAmountRaw: 0n,
                      maxFlashAmount: bestTrial.maxFlashAmount,
                      executeCalldataHex: compiled.executeCalldataHex,
                      item,
                    });
                  }
                }
                if (refineTrials.length > 0) {
                  totalTrialsSimulated += refineTrials.length;
                  const refineBatchRes = await runSolverTrials(refineTrials);
                  const bestRefine = refineBatchRes.winners[0];
                  if (bestRefine && bestRefine.grossProfitWeth > winningWave.expectedGrossProfitWeth) {
                    const wave2Res = await verifyMockFallbackWave(bestRefine, 2);
                    if (!("failedOutcome" in wave2Res) && wave2Res.coinbaseBidWei > winningWave.coinbaseBidWei) {
                      await emitWave(wave2Res);
                      winningWave = wave2Res;
                    }
                  }
                }
              }
            }
          }

          const diagnostics: BackrunEvaluationDiagnostics = {
            cyclesTested,
            trialsSimulated: totalTrialsSimulated,
            bestGrossWeth: winningWave?.expectedGrossProfitWeth ?? diagBestGrossWeth,
            bestGasUsed: winningWave?.gasUsed ?? diagBestGasUsed,
            flashToken: winningWave?.profitToken ?? bestCoarse.trial.profitToken,
            ...(diagLoweredReceipt
              ? { loweredMode: diagLoweredReceipt.mode, loweredSavedGas: diagLoweredReceipt.savedGas }
              : {}),
            ...(diagSweepMode ? { sweepMode: diagSweepMode } : {}),
          };
          const abortedNow = !winningWave && bucketCfg.solverSignal.aborted;
          return {
            outcome: winningWave
              ? standingBlocked && !standingAllowed(winningWave.edgeIds)
                ? "standing_position_unauthorized"
                : "profitable_opportunity"
              : abortedNow
                ? "deadline_or_aborted"
                : terminalFailedOutcome,
            enumRes,
            distinctCycles,
            winningWave,
            diagnostics,
            standingBlocked,
            standingAllowedWinning: winningWave ? standingAllowed(winningWave.edgeIds) : true,
            abortedOrFailed: abortedNow,
            round3aMs,
            round3bMs: performance.now() - r3bStart,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isAbort = bucketCfg.solverSignal.aborted || /abort|budget/i.test(msg);
          return {
            outcome: isAbort ? "deadline_or_aborted" : "rpc_error",
            enumRes,
            distinctCycles,
            standingBlocked: false,
            standingAllowedWinning: true,
            abortedOrFailed: true,
          };
        }
      };

      const bucketBCfg = ctx.victimSource === "public-mempool" ? ctx.publicBucketB : undefined;
      let aQualifiedSwapCount = 0;
      let aBestBidWei = 0n;
      let aBestNetWei = 0n;
      let aDispatchFailed = false;

      const onQualifiedWaveA = async (wave: BackrunEvaluatedWave): Promise<void> => {
        if (!dispatchWaveReady) {
          aQualifiedSwapCount++;
          if (wave.coinbaseBidWei > aBestBidWei) aBestBidWei = wave.coinbaseBidWei;
          if (wave.expectedNetProfitWei > aBestNetWei) aBestNetWei = wave.expectedNetProfitWei;
          return;
        }
        try {
          const res = await dispatchWaveReady(wave);
          if (res && typeof res === "object" && "accepted" in res && (res as { accepted?: unknown }).accepted === false) {
            const reason = String((res as { rejectedReason?: unknown }).rejectedReason ?? "");
            if (reason === "all_builders_rejected") {
              aDispatchFailed = true;
            }
            return;
          }
          aQualifiedSwapCount++;
          if (wave.coinbaseBidWei > aBestBidWei) aBestBidWei = wave.coinbaseBidWei;
          if (wave.expectedNetProfitWei > aBestNetWei) aBestNetWei = wave.expectedNetProfitWei;
        } catch {
          aDispatchFailed = true;
        }
      };

      // Priority start Bucket A FIRST: A enumerates and queues its R3 RPCs before B touches overlay cache,
      // and A dispatches qualifying waves immediately without waiting for B!
      const primaryDisabled =
        hasExtraStateDiff && effectiveDisabledIds.size > 0
          ? effectiveDisabledIds
          : disabledOverlayEdgeIds && disabledOverlayEdgeIds.length > 0
            ? disabledOverlayEdgeIds
            : undefined;
      const promiseA = executeOverlayBucket({
        ...(bucketBCfg ? { bucketTag: "public-a" as const } : {}),
        includeDecisionMeta: Boolean(bucketBCfg),
        activeQuotes: postVictimQuotes,
        requirePassiveEdge: false,
        disabledIds: primaryDisabled,
        ...(hasExtraStateDiff ? { extraStateDiff: extraStateDiffOverrides } : {}),
        ...(blockFeeRecipient ? { feeRecipient: blockFeeRecipient } : {}),
        maxCycles: this.maxCyclesToEvaluate,
        strictEnumDeadline: false,
        enumDeadlineAtMs: Date.now() + enumBudgetMs,
        solverSignal: controller.signal,
        solverDeadlineAtMs: deadlineAtMs,
        allowTailBudget: true,
        onQualifiedWave: onQualifiedWaveA,
      });

      // Fork Bucket B BEFORE inspecting whether Bucket A had 0 cycles ("先分叉，后判空")!
      let bucketBSummary: BucketBEvaluationSummary | undefined;
      if (bucketBCfg) {
        const bStart = performance.now();
        const maxConcurrentB = Math.max(1, bucketBCfg.maxConcurrentBucketB ?? 2);
        if (chainedPriorNonce !== undefined || prefixVictimCalls.length !== 1) {
          bucketBSummary = {
            attempted: false,
            decision: "skipped_multi_tx_prefix",
            decisionId,
            passiveQuotesCount: 0,
            overlayCandidatesCount: 0,
            timingsMs: { total: performance.now() - bStart },
          };
        } else if (postVictimQuotes.length === 0) {
          bucketBSummary = {
            attempted: false,
            decision: "no_dual_role_cycles",
            decisionId,
            passiveQuotesCount: 0,
            overlayCandidatesCount: 0,
            timingsMs: { total: performance.now() - bStart },
          };
        } else if (this.activeBucketBCount >= maxConcurrentB) {
          bucketBSummary = {
            attempted: false,
            decision: "skipped_concurrency_busy",
            decisionId,
            passiveQuotesCount: 0,
            overlayCandidatesCount: 0,
            timingsMs: { total: performance.now() - bStart },
          };
        } else {
          this.activeBucketBCount++;
          try {
            const rawOverlays = bucketBCfg.getFreshOverlays
              ? bucketBCfg.getFreshOverlays(head)
              : (() => {
                  const single = bucketBCfg.getFreshOverlay(head);
                  return single ? [single] : [];
                })();
            const freshOverlays = rawOverlays.filter(
              (ov): ov is PublicPammOverlaySnapshotView => Boolean(ov && ov.quotes.length > 0),
            );
            if (freshOverlays.length === 0) {
              bucketBSummary = {
                attempted: false,
                decision: "skipped_no_fresh_overlay",
                decisionId,
                passiveQuotesCount: 0,
                overlayCandidatesCount: 0,
                timingsMs: { total: performance.now() - bStart },
              };
            } else {
              const rawVictimAddresses = new Set<string>(impact.rawTouchedAddresses ?? []);
              if (ctx.victimTarget) rawVictimAddresses.add(ctx.victimTarget);
              const measuredPostVictimIds = new Set<string>(postVictimQuotes.map((q) => q.edgeId));
              const victimConflictEdges = this.opts.graph.expandRelatedEdgeIds([
                ...(impact.rawTouchedEdgeIds ?? []),
                ...impact.triggeredEdgeIds,
                ...attemptedEdgeIds,
                ...failedEdgeIds,
                ...cappedEdgeIds,
              ]);
              const victimRawPools = new Set<string>(impact.rawTouchedPoolKeys ?? []);

              interface PreparedSingleStreamBucketB {
                readonly overlay: PublicPammOverlaySnapshotView;
                readonly cleanPassiveQuotes: readonly BackrunPostVictimEdgeQuote[];
                readonly bucketBDisabled: ReadonlySet<string>;
              }

              const preparedStreams: PreparedSingleStreamBucketB[] = [];
              let sawNoUnconflictedPassive = false;
              for (const overlay of freshOverlays) {
                const stateDiffOrderConflict = Object.keys(overlay.mergedStateDiff).some((addr) =>
                  rawVictimAddresses.has(addr.toLowerCase()),
                );
                if (stateDiffOrderConflict) {
                  continue;
                }
                const passiveConflictEdges = new Set<string>([
                  ...effectiveDisabledIds,
                  ...overlay.disabledEdgeIds,
                  ...victimConflictEdges,
                ]);
                const bucketBDisabled = new Set<string>([
                  ...effectiveDisabledIds,
                  ...overlay.disabledEdgeIds,
                ]);
                const cleanPassiveQuotes: BackrunPostVictimEdgeQuote[] = [];
                for (const pq of overlay.quotes) {
                  const e = this.opts.graph.getEdge(pq.edgeId);
                  if (
                    passiveConflictEdges.has(pq.edgeId) ||
                    !e ||
                    victimRawPools.has(e.instanceKey) ||
                    rawVictimAddresses.has(e.tokenEdge.target.toLowerCase())
                  ) {
                    for (const rel of this.opts.graph.expandRelatedEdgeIds([pq.edgeId])) {
                      if (!measuredPostVictimIds.has(rel)) {
                        bucketBDisabled.add(rel);
                      }
                    }
                    continue;
                  }
                  cleanPassiveQuotes.push(pq);
                }
                for (const measuredId of measuredPostVictimIds) {
                  bucketBDisabled.delete(measuredId);
                }
                if (cleanPassiveQuotes.length === 0) {
                  sawNoUnconflictedPassive = true;
                  continue;
                }
                preparedStreams.push({
                  overlay,
                  cleanPassiveQuotes,
                  bucketBDisabled,
                });
              }

              if (preparedStreams.length === 0) {
                bucketBSummary = {
                  attempted: false,
                  decision: sawNoUnconflictedPassive
                    ? "skipped_no_unconflicted_passive_quotes"
                    : "skipped_victim_state_diff_order_conflict",
                  decisionId,
                  passiveQuotesCount: 0,
                  overlayCandidatesCount: 0,
                  timingsMs: { total: performance.now() - bStart },
                };
              } else {
                // Evaluate each stream's PropAMM overlay in strict per-stream isolation — NEVER merging stateDiff across streams!
                for (const ps of preparedStreams) {
                  this.opts.graph.ensureStandbySlots(ps.cleanPassiveQuotes.map((q) => q.edgeId));
                }
                const perStreamOutcomes = await Promise.all(
                  preparedStreams.map(async (ps) => {
                    const streamHardDeadlineAtMs = Math.min(deadlineAtMs, ps.overlay.earliestExpiresAtMs);
                    const streamEnumDeadlineAtMs = Math.min(
                      streamHardDeadlineAtMs,
                      Date.now() + Math.min(40, enumBudgetMs),
                    );
                    const bController = new AbortController();
                    const bRemainMs = streamHardDeadlineAtMs - Date.now();
                    const bTimer =
                      bRemainMs > 0
                        ? setTimeout(() => bController.abort(new Error("Bucket B deadline exceeded")), bRemainMs)
                        : null;
                    if (bRemainMs <= 0 || controller.signal.aborted) {
                      bController.abort(new Error("Bucket B expired before start"));
                    }
                    const onParentAbort = () =>
                      bController.abort(controller.signal.reason ?? new Error("parent eval aborted"));
                    controller.signal.addEventListener("abort", onParentAbort, { once: true });

                    const bCandidates: BackrunEvaluatedWave[] = [];
                    let resB: BucketPipelineResult;
                    try {
                      resB = await executeOverlayBucket({
                        bucketTag: "public-b-pamm",
                        includeDecisionMeta: true,
                        activeQuotes: postVictimQuotes,
                        passiveQuotes: ps.cleanPassiveQuotes,
                        requirePassiveEdge: true,
                        disabledIds: ps.bucketBDisabled,
                        extraStateDiff: ps.overlay.mergedStateDiff,
                        ...(ps.overlay.feeRecipient ? { feeRecipient: ps.overlay.feeRecipient } : {}),
                        maxCycles: Math.min(4, this.maxCyclesToEvaluate),
                        strictEnumDeadline: true,
                        enumDeadlineAtMs: streamEnumDeadlineAtMs,
                        solverSignal: bController.signal,
                        solverDeadlineAtMs: streamHardDeadlineAtMs,
                        allowTailBudget: false,
                        onQualifiedWave: async (w) => {
                          bCandidates.push(w);
                        },
                      });
                    } finally {
                      if (bTimer) clearTimeout(bTimer);
                      controller.signal.removeEventListener("abort", onParentAbort);
                    }

                    let streamBest: BackrunEvaluatedWave | undefined;
                    for (const cand of bCandidates) {
                      if (
                        !streamBest ||
                        cand.coinbaseBidWei > streamBest.coinbaseBidWei ||
                        (cand.coinbaseBidWei === streamBest.coinbaseBidWei &&
                          cand.expectedNetProfitWei > streamBest.expectedNetProfitWei)
                      ) {
                        streamBest = cand;
                      }
                    }
                    return {
                      ps,
                      resB,
                      streamBest,
                      streamHardDeadlineAtMs,
                    };
                  }),
                );

                const totalPassiveQuotes = preparedStreams.reduce(
                  (sum, ps) => sum + ps.cleanPassiveQuotes.length,
                  0,
                );
                const totalOverlayCandidates = perStreamOutcomes.reduce(
                  (sum, r) => sum + r.resB.enumRes.candidates.length,
                  0,
                );
                const maxEnumMs = perStreamOutcomes.reduce(
                  (mx, r) => Math.max(mx, r.resB.enumRes.elapsedMs),
                  0,
                );

                let winnerEntry: (typeof perStreamOutcomes)[number] | undefined;
                for (const entry of perStreamOutcomes) {
                  if (!entry.streamBest) continue;
                  if (
                    !winnerEntry ||
                    !winnerEntry.streamBest ||
                    entry.streamBest.coinbaseBidWei > winnerEntry.streamBest.coinbaseBidWei ||
                    (entry.streamBest.coinbaseBidWei === winnerEntry.streamBest.coinbaseBidWei &&
                      entry.streamBest.expectedNetProfitWei > winnerEntry.streamBest.expectedNetProfitWei)
                  ) {
                    winnerEntry = entry;
                  }
                }

                if (!winnerEntry || !winnerEntry.streamBest) {
                  bucketBSummary = {
                    attempted: true,
                    decision: totalOverlayCandidates === 0 ? "no_dual_role_cycles" : "no_profitable_b_wave",
                    decisionId,
                    passiveQuotesCount: totalPassiveQuotes,
                    overlayCandidatesCount: totalOverlayCandidates,
                    timingsMs: { enumerate: maxEnumMs, total: performance.now() - bStart },
                  };
                } else {
                  const bestB = winnerEntry.streamBest;
                  const winningOverlay = winnerEntry.ps.overlay;
                  const winningPassiveCount = winnerEntry.ps.cleanPassiveQuotes.length;
                  const winningCandidatesCount = winnerEntry.resB.enumRes.candidates.length;
                  const winningEnumMs = winnerEntry.resB.enumRes.elapsedMs;
                  const bHardDeadlineAtMs = winnerEntry.streamHardDeadlineAtMs;

                  // Wait for Bucket A to finish candidate updates, bounded strictly by winning B's quote expiry / deadline!
                  const waitLeftMs = Math.max(0, bHardDeadlineAtMs - Date.now());
                  let aWaitTimer: ReturnType<typeof setTimeout> | null = null;
                  const racedA =
                    waitLeftMs > 0
                      ? await Promise.race([
                          promiseA.then((r) => ({ settled: true as const, resA: r })),
                          new Promise<{ readonly settled: false }>((resolve) => {
                            aWaitTimer = setTimeout(() => resolve({ settled: false }), waitLeftMs);
                          }),
                        ])
                      : { settled: false as const };
                  if (aWaitTimer) clearTimeout(aWaitTimer);

                  if (
                    !racedA.settled ||
                    racedA.resA.abortedOrFailed ||
                    aDispatchFailed ||
                    controller.signal.aborted
                  ) {
                    bucketBSummary = {
                      attempted: true,
                      decision: "dropped_a_timeout_or_unresolved",
                      decisionId,
                      passiveQuotesCount: winningPassiveCount,
                      overlayCandidatesCount: winningCandidatesCount,
                      bestBWave: bestB,
                      timingsMs: { enumerate: winningEnumMs, total: performance.now() - bStart },
                    };
                  } else {
                    const bestASnapshot =
                      aQualifiedSwapCount > 0
                        ? { coinbaseBidWei: aBestBidWei, expectedNetProfitWei: aBestNetWei }
                        : undefined;
                    const readFreshWinningStreamOverlay = (): PublicPammOverlaySnapshotView | null => {
                      if (bucketBCfg.getFreshOverlays) {
                        const list = bucketBCfg.getFreshOverlays(head);
                        return list.find((ov) => ov.streamName === winningOverlay.streamName) ?? null;
                      }
                      const cur = bucketBCfg.getFreshOverlay(head);
                      return cur && cur.streamName === winningOverlay.streamName ? cur : null;
                    };
                    const checkOverlayStillValid = (): string | null => {
                      const cur = readFreshWinningStreamOverlay();
                      if (!cur) return "propamm_overlay_expired";
                      if (
                        cur.headNumber !== winningOverlay.headNumber ||
                        cur.headHash !== winningOverlay.headHash ||
                        cur.graphGeneration !== winningOverlay.graphGeneration ||
                        cur.stateDiffDigest !== winningOverlay.stateDiffDigest ||
                        Date.now() >= cur.earliestExpiresAtMs
                      ) {
                        return "propamm_overlay_version_changed";
                      }
                      return null;
                    };
                    const freshErr = checkOverlayStillValid();
                    if (freshErr !== null) {
                      bucketBSummary = {
                        attempted: true,
                        decision: "dropped_overlay_expired_or_stale_head",
                        decisionId,
                        passiveQuotesCount: winningPassiveCount,
                        overlayCandidatesCount: winningCandidatesCount,
                        ...(bestASnapshot ? { bestAWave: bestASnapshot } : {}),
                        bestBWave: bestB,
                        timingsMs: { enumerate: winningEnumMs, total: performance.now() - bStart },
                      };
                    } else if (
                      aQualifiedSwapCount > 0 &&
                      !(bestB.coinbaseBidWei > aBestBidWei && bestB.expectedNetProfitWei > aBestNetWei)
                    ) {
                      bucketBSummary = {
                        attempted: true,
                        decision: "dropped_not_strictly_dominant_over_a",
                        decisionId,
                        passiveQuotesCount: winningPassiveCount,
                        overlayCandidatesCount: winningCandidatesCount,
                        ...(bestASnapshot ? { bestAWave: bestASnapshot } : {}),
                        bestBWave: bestB,
                        timingsMs: { enumerate: winningEnumMs, total: performance.now() - bStart },
                      };
                    } else {
                      const decision: BucketBDecisionReason =
                        aQualifiedSwapCount > 0 ? "submitted_dual_dominant" : "submitted_a_no_solution";
                      const latestOverlay = readFreshWinningStreamOverlay() ?? winningOverlay;
                      const callbackRes = await bucketBCfg.onBucketBWaveReady(bestB, {
                        overlay: latestOverlay,
                        checkOverlayStillValid,
                      });
                      const enqueueAccepted =
                        typeof callbackRes === "boolean"
                          ? callbackRes
                          : callbackRes && typeof callbackRes === "object" && "accepted" in callbackRes
                            ? Boolean((callbackRes as { accepted?: unknown }).accepted)
                            : true;
                      bucketBSummary = {
                        attempted: true,
                        decision,
                        decisionId,
                        passiveQuotesCount: winningPassiveCount,
                        overlayCandidatesCount: winningCandidatesCount,
                        ...(bestASnapshot ? { bestAWave: bestASnapshot } : {}),
                        bestBWave: bestB,
                        ...(enqueueAccepted ? { submittedBWave: bestB } : {}),
                        enqueueAccepted,
                        timingsMs: { enumerate: winningEnumMs, total: performance.now() - bStart },
                      };
                    }
                  }
                }
              }
            }
          } finally {
            this.activeBucketBCount--;
          }
        }
      }

      const resA = await promiseA;
      let winningWave = resA.winningWave;
      const claimWinner = claimPromise ? await claimPromise : null;
      if (
        claimWinner &&
        (!winningWave || claimWinner.expectedNetProfitWei > winningWave.expectedNetProfitWei)
      ) {
        winningWave = claimWinner;
      }

      const baseTimings = {
        total: performance.now() - startedAt,
        round1: round1Ms,
        round2: round2Ms,
        enumerate: resA.enumRes.elapsedMs,
        enumerateSeed: resA.enumRes.seedMs,
        enumerateRust: resA.enumRes.rustMs,
        enumerateSeedLocal: resA.enumRes.seedDetail.localMs,
        enumerateSeedEndpoint: resA.enumRes.seedDetail.endpointMs,
        ...(resA.round3aMs !== undefined ? { round3a: resA.round3aMs } : {}),
        ...(resA.round3bMs !== undefined ? { round3b: resA.round3bMs } : {}),
      };

      const usedClaimWinner = claimWinner !== null && winningWave === claimWinner;
      const round2Funnel: BackrunRound2FunnelStats = Object.freeze({
        resolved: impact.triggeredEdgeIds.length,
        eligible: impact.directPhysicalEdgeIds.length + impact.dependencyEdgeIds.length,
        deduplicated: allDedupCandidates.length,
        cached: preCachedQuotes?.length ?? 0,
        capped: cappedEdgeIds.length,
        compiled: compiledProbeCount,
        simulated: attemptedEdgeIds.length,
        positive: newlyProbedQuotes.length,
        enumerated: resA.enumRes.candidates.length,
        finalSim: resA.diagnostics?.trialsSimulated ?? 0,
        submitted: winningWave ? 1 : 0,
      });
      const enrichedDiagnostics: BackrunEvaluationDiagnostics | undefined = resA.diagnostics
        ? { ...resA.diagnostics, round2Funnel }
        : {
            cyclesTested: resA.distinctCycles.length,
            trialsSimulated: 0,
            bestGrossWeth: 0n,
            bestGasUsed: 0n,
            round2Funnel,
          };

      if (!winningWave) {
        return {
          victimTxHash: tx.hash,
          outcome: resA.outcome,
          targetBlock,
          onChainNonce: onChainNonce ?? undefined,
          chainedPriorNonce,
          impact,
          probedEdgesCount: postVictimQuotes.length,
          overlayCandidatesCount: resA.enumRes.candidates.length,
          ...(resA.distinctCycles.length > 0 ? { topCandidates: resA.distinctCycles } : {}),
          diagnostics: enrichedDiagnostics,
          round2Funnel,
          ...(bucketBSummary ? { bucketB: bucketBSummary } : {}),
          timingsMs: baseTimings,
        };
      }

      return {
        victimTxHash: tx.hash,
        outcome:
          !usedClaimWinner && resA.standingBlocked && !resA.standingAllowedWinning
            ? "standing_position_unauthorized"
            : "profitable_opportunity",
        targetBlock,
        onChainNonce: onChainNonce ?? undefined,
        chainedPriorNonce,
        impact,
        probedEdgesCount: postVictimQuotes.length,
        overlayCandidatesCount: resA.enumRes.candidates.length,
        ...(resA.distinctCycles.length > 0 ? { topCandidates: resA.distinctCycles } : {}),
        winningWave,
        diagnostics: enrichedDiagnostics,
        round2Funnel,
        ...(bucketBSummary ? { bucketB: bucketBSummary } : {}),
        timingsMs: baseTimings,
      };
  }
}

export function formatEthWei(wei: bigint): string {
  return ethers.formatEther(wei);
}
