import { waitForWalletBalance } from "../../shared/pinned-wallet-balance.js";
import { ethers } from "ethers";
import {
  minPostRefundGasUnits,
  minimumPaymentGasOverhead,
  supportsBotVmNativeCoinbaseSweep,
  supportsBotVmV3FastOpcodes,
  supportsBotVmV5DynamicSweep,
  type WethSweepEncodingMode,
} from "../../shared/coinbase-bribe.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { supportsBotVmV4TrySubscripts } from "../../shared/executor/botvm-executor.js";
import { isBotVmV4CompactDynamicScript } from "../../shared/executor/botvm-v4-dynamic-compiler.js";
import { prepareGzipJsonRpcFetchInit } from "../../shared/rpc/gzip-json-rpc-provider.js";
import {
  encodeWethPayment,
  type WethPaymentPlan,
  type ExecutionPaymentInput,
} from "../../shared/submission-fees.js";
import {
  buildPackedMultiCyclePayload,
  evaluatePackedMultiCycleSettlement,
  isMultiCyclePackingEnabled,
  selectDisjointWethCycles,
  type PackableCycleCandidate,
} from "../execution/disjoint-cycle-packer.js";
import { settleVerifiedExecution } from "../execution/execution-settlement.js";
import { createSolverSearchSession } from "../execution/solver-search-session.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import {
  BlockScanSimRejectCache,
  isPRevert,
  type PRevertAmount,
} from "../blockscan-sim-reject-cache.js";
import { nextBlockBaseFee } from "../ev-evaluator.js";
import { evaluateStandingGuard } from "../standing-guard.js";
import type { SimulationResult } from "../simulator/botvm-simulator.js";
import { directRevertedRuntimeHop } from "../simulator/direct-revert-hop.js";
import {
  canonicalCycleRouteKeyNative,
  formatLogicalReplacementUuid,
  getConfiguredRustRevmStateBridge,
  selectR3aSeatsNative,
  type MdbxSimCallInput,
  type ProfitOrRfqHandoffEvent,
  type QuoteDependencyCheckRequest,
  type QuoteDependencyCheckResult,
  type RustRevmStateBridge,
  type WarmProfitableCandidatePayload,
} from "../simulator/rust-revm-state-bridge.js";
import {
  getPreRefundInnerGasUsed,
  getStaticLoweringReceipt,
  type EthSimulateV1PrefixCall,
  type EthSimulateV1SimulationResult,
  type EthSimulateV1Simulator,
  type ParametricCycleSimulationRequest,
  type StartupPrefixExecutionResult,
  type StaticLoweringSimReceipt,
} from "../simulator/eth-simulate-v1.js";
import {
  MIN_PHYSICAL_ARB_GAS_FLOOR,
  runFinalSimWithLowering,
} from "../simulator/final-sim-lowering.js";
import {
  buildSolverBatchItem,
  buildSolverBatchOwnerCode,
  decodeSolverBatchReturnData,
  encodeSolverBatchCalldata,
  SOLVER_BATCH_ITEM_GAS_CAP,
  SOLVER_BATCH_MAX_ITEMS_PER_CALL,
  solverBatchExecutionDedupKey,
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
import type {
  BackrunEdgeRecord,
  BackrunOverlayGraph,
  OverlayEnumTableEdgeFact,
  PublicOverlayQuote,
} from "./backrun-overlay-graph.js";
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

class ReplayCallError extends Error {
  constructor(readonly outcome: BackrunEvaluationOutcome) { super(outcome); }
}

export interface HistoricalTargetHeader {
  readonly timestamp?: number;
  readonly baseFeePerGas?: bigint;
  readonly gasLimit?: bigint;
  readonly feeRecipient?: string;
  readonly prevRandao?: string;
}

export interface HistoricalPredecessor extends BackrunPendingTxEvent {
  readonly transactionIndex: number;
  readonly receiptStatus: "0x0" | "0x1" | null;
  readonly receiptLogs?: readonly ObservedLogLike[];
}

export function checkHistoricalPrefix(
  calls: readonly { status?: string; logs?: readonly ObservedLogLike[] }[] | undefined,
  prefix: readonly HistoricalPredecessor[],
): "prefix_incomplete" | "prefix_diverged" | "rpc_error" | null {
  if (prefix.some((tx, i) => tx.transactionIndex !== i || tx.receiptStatus == null)) return "prefix_incomplete";
  if (!Array.isArray(calls) || calls.length < prefix.length) return "rpc_error";
  for (let i = 0; i < prefix.length; i++) {
    const status = calls[i]?.status;
    if (status !== "0x0" && status !== "0x1") return "rpc_error";
    if (status !== prefix[i]!.receiptStatus) return "prefix_diverged";
    // A successful predecessor can take a different route under an early overlay.
    // Compare ordered EVM logs only. Simulated tx hashes and log indexes may differ.
    const expected = prefix[i]!.receiptLogs;
    if (expected !== undefined) {
      const actual = calls[i]?.logs;
      if (!Array.isArray(actual)) return "rpc_error";
      if (expected.length !== actual.length) return "prefix_diverged";
      for (let j = 0; j < expected.length; ++j) {
        const a = actual[j] as ObservedLogLike | undefined;
        const b = expected[j];
        if (!a || !b || typeof a.address !== "string" || typeof b.address !== "string" ||
            typeof a.data !== "string" || typeof b.data !== "string" ||
            !Array.isArray(a.topics) || !Array.isArray(b.topics)) return "rpc_error";
        if (a.address.toLowerCase() !== b.address.toLowerCase() ||
            a.data.toLowerCase() !== b.data.toLowerCase() || a.topics.length !== b.topics.length ||
            b.topics.some((t, k) => typeof t !== "string" || typeof a.topics![k] !== "string" ||
              t.toLowerCase() !== a.topics![k]!.toLowerCase())) return "prefix_diverged";
      }
    }
  }
  return null;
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
  readonly dynamicShareSweepSupported?: boolean;
  readonly supportedFundingTokens?: readonly string[];
  readonly simulator?: EthSimulateV1Simulator & {
    isTwoStageMdbxR3aActive?(): boolean;
  };
  advanceHeadSource?(source: CanonicalSource): void;
  isEdgeFastReady?(edgeId: string): boolean;
  /** True only when `edgeId` (and any required WETH prefix) is already materialized in memory (`legSessions`). */
  isEdgePrepared?(edgeId: string): boolean;
  prepareEdges?(edgeIds: readonly string[], signal?: AbortSignal): Promise<void>;
  compileStartupPrefixInput?(edgeId: string): StartupPrefixInput | null;
  compileQuoteProbeItem?(edgeId: string): CompiledStartupBatchItem | null;
  resolveCycleFlashRotations?(
    edgeIds: readonly string[],
    maxRotations?: number,
    overrides?: ReadonlyMap<string, BackrunPostVictimEdgeQuote>,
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
    readonly knownMaxFlashAmount?: bigint;
    readonly knownMaxFlashAmountWeth?: bigint;
    readonly quoteOverrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>;
  }): {
    readonly executeCalldataHex: string;
    readonly profitToken: string;
    readonly tailConversionEdgeId?: string;
    readonly rotatedEdgeIds?: readonly string[];
    readonly maxFlashAmount?: bigint;
    readonly maxFlashAmountWeth?: bigint;
    readonly plan?: ResolvedPlan;
    readonly leavesStandingPosition?: boolean;
  } | null;
  compileCycleExecutionBatch?(input: {
    readonly edgeIds: readonly string[];
    readonly amounts: ReadonlyArray<{ readonly amountInWeth: bigint; readonly amountIn: bigint }>;
    readonly sourceBlock: number;
    readonly sourceBlockHash: string;
    readonly knownMaxFlashAmount?: bigint;
    readonly knownMaxFlashAmountWeth?: bigint;
    readonly quoteOverrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>;
  }): ReadonlyArray<{
    readonly amountInWeth: bigint;
    readonly amountIn: bigint;
    readonly executeCalldataHex: string;
    readonly profitToken: string;
    readonly tailConversionEdgeId?: string;
    readonly rotatedEdgeIds?: readonly string[];
    readonly maxFlashAmount?: bigint;
    readonly maxFlashAmountWeth?: bigint;
    readonly plan?: ResolvedPlan;
    readonly leavesStandingPosition?: boolean;
  }>;
}

export interface Round2ProbeMeasurement {
  readonly quotes: readonly BackrunPostVictimEdgeQuote[];
  readonly attemptedEdgeIds: readonly string[];
  readonly failedEdgeIds: readonly string[];
  readonly deferredEdgeIds: readonly string[];
  readonly cappedEdgeIds: readonly string[];
  readonly round2Ms: number;
  readonly witnessedSlotsByEdgeId?: ReadonlyMap<string, readonly (readonly [string, string])[]>;
  readonly unwitnessedEdgeIds?: readonly string[];
  readonly failureKindByEdgeId?: ReadonlyMap<string, string>;
  readonly touchedAccountsByEdgeId?: ReadonlyMap<string, readonly string[]>;
  /** Edges explicitly verified eligible for deterministic revert negative-caching (never zero_out/nearGasCap/Halt/OOG/fallback). */
  readonly revertWitnessEligibleEdgeIds?: ReadonlySet<string>;
}

export interface BackrunEvaluatedWave {
  readonly wave: 1 | 2;
  readonly victimTxHash: string;
  readonly targetBlock: number;
  readonly replacementUuid: string;
  /** Optional opaque replacement group key used for multi-block repricing without inspecting protocol names. */
  readonly replacementGroupKey?: string;
  readonly parentBlockHash?: string;
  readonly originHeadNumber?: number;
  readonly sourceGeneration?: number;
  readonly victimSource?: BackrunPendingTxEvent["source"] | "builder-state-stream" | "public-atomic";
  readonly checkQuoteValidity?: () => string | null;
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
  readonly wethPayment?: WethPaymentPlan;
  readonly tokenPaymentInput?: ExecutionPaymentInput;
  readonly nativeSweepSupported?: boolean;
  readonly dynamicShareSweepSupported?: boolean;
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
  /** Canonical rotation-invariant route key of the active incumbent on this block (if any). */
  readonly priorIncumbentRouteKey?: string;
  /** True when the active incumbent route was explicitly re-evaluated in R3a (or invalidated) in this frame. */
  readonly priorIncumbentReevaluated?: boolean;
  /** Number of disjoint cycles packed into this wave (`>= 2` for `0x16` multi-cycle packing). */
  readonly packedCycleCount?: number;
  /** Exact settlement opcode chosen by verified execution mode (`0x16` / `0x17` / `0x12` / `0x08` / `0x10`). */
  readonly settlementOpcode?: 0x16 | 0x17 | 0x12 | 0x08 | 0x10;
  /** Individual settled cycle edge-ID lists (length 1 for single cycle, >= 2 for `0x16`). */
  readonly settledRoutes?: readonly (readonly string[])[];
  /** Exact per-venue monotonic versions depended on by this wave's routes (`P0-02`, union across `0x16` cycles). */
  readonly pinnedVenueVersions?: ReadonlyArray<readonly [string, number]>;
  /** Exact shared-contract state versions depended on by this wave's routes (`P0-02`, union across `0x16` cycles). */
  readonly sharedStateVersions?: ReadonlyArray<readonly [string, number]>;
}

export type BackrunEvaluationOutcome =
  | "already_mined_or_replaced"
  | "known_block_revert_cached"
  | "max_fee_below_next_base_fee"
  | "queued_nonce_deferred"
  | "nonce_too_high"
  | "prefix_incomplete"
  | "prefix_diverged"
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

export type BackrunEvalErrorStage = "r1" | "r2" | "enum" | "r3a" | "r3b" | "eval";

const EVAL_ERROR_STAGE_PREFIX_RE = /^(?:r1|r2|enum|r3a|r3b|eval):/i;

/**
 * Formats an evaluation fault into a guaranteed non-empty structured error reason
 * carrying its evaluation stage prefix (`r1:` / `r2:` / `enum:` / `r3a:` / `r3b:` / `eval:`).
 */
export function formatStructuredEvalError(stage: BackrunEvalErrorStage, errOrMsg: unknown): string {
  const raw =
    errOrMsg instanceof Error
      ? errOrMsg.message || errOrMsg.name
      : typeof errOrMsg === "string"
        ? errOrMsg
        : String(errOrMsg ?? "");
  const normalized = raw.replace(/\s+/g, " ").trim();
  const body = normalized.length > 0 ? normalized.slice(0, 512) : "rpc_error_unspecified";
  if (EVAL_ERROR_STAGE_PREFIX_RE.test(body)) {
    return body.slice(0, 512);
  }
  return `${stage}:${body}`.slice(0, 512);
}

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
  /** Coarse amount counts after caps, dedup and compilation, in selected cycle order. */
  readonly coarseAmountsByCycle?: readonly number[];
  /** One-based position of the coarse winner in the original enumeration. */
  readonly coarseWinnerEnumRank?: number;
  readonly bestGrossWeth: bigint;
  readonly bestCoarseGrossWei?: bigint;
  readonly bestFinalSimGrossWei?: bigint;
  readonly finalSimSuccessCount?: number;
  readonly bestGasUsed: bigint;
  readonly flashToken?: string;
  readonly loweredMode?: string;
  readonly loweredSavedGas?: bigint;
  readonly sweepMode?: WethSweepEncodingMode;
  readonly rejectCacheSkippedPools?: number;
  readonly rejectCacheSkippedOverlayWatermark?: number;
  readonly round3aLocalExecMs?: number;
  readonly round3aTrialsRun?: number;
  readonly round3aL2Reads?: number;
  readonly actualCompiles?: number;
  readonly templateReuses?: number;
  readonly batchFallbacks?: number;
  readonly perCycleFallbacks?: number;
  readonly round2Funnel?: BackrunRound2FunnelStats;
}

export type BackrunAmountExecutionStatus = "ok" | "revert" | "not_run" | "unknown";

export interface BackrunR2QuoteFact {
  readonly edgeId: string;
  readonly source: "probed" | "cached" | "failed" | "deferred" | "capped";
  readonly amountIn?: bigint;
  readonly amountOut?: bigint;
  readonly witnessedSlotCount?: number;
  readonly unwitnessedAccountRead?: boolean;
  readonly reason?: string;
}

export interface BackrunEnumCandidateFact {
  readonly edgeIds: readonly string[];
  readonly hops: number;
  readonly inBucketRank: number;
  readonly mergedRank: number;
  readonly spreadBps: number;
  readonly selected: boolean;
  readonly filterReason?:
    | "duplicate_pool_set"
    | "reject_cache_pool"
    | "reject_cache_overlay_watermark"
    | "reject_cache_route"
    | "scan_cap"
    | "seat_cap"
    | "deadline_expired";
}

export interface BackrunCycleAmountFact {
  readonly amountInRaw: bigint;
  readonly status: BackrunAmountExecutionStatus;
  /** Present ONLY when `status === "ok"`. NEVER populated for `"not_run"`. */
  readonly grossProfitWeth?: bigint;
  /** Present ONLY when executed (`status === "ok" | "revert"`). */
  readonly gasUsed?: bigint;
  /** Present ONLY when `status === "ok"` and measurable. */
  readonly estNetWei?: bigint;
  readonly phase?: "coarse" | "fine" | "whale";
  readonly reason?: string;
}

export interface BackrunCycleExecutionFact {
  readonly cycleIndex: number;
  readonly routeId: string;
  readonly edgeIds: readonly string[];
  readonly flashToken: string;
  readonly profitToken: string;
  readonly mode: "parametric" | "non_parametric_fallback" | "direct_batch" | "not_run";
  readonly fundingGroupCount?: number;
  readonly amounts: readonly BackrunCycleAmountFact[];
}

export interface BackrunCompilationMetrics {
  readonly actualCompiles: number;
  readonly templateReuses: number;
  readonly batchFallbacks: number;
  readonly perCycleFallbacks: number;
}

export interface BackrunRecordingFacts {
  readonly r2Quotes: readonly BackrunR2QuoteFact[];
  readonly enumTable?: readonly OverlayEnumTableEdgeFact[];
  readonly enumCandidates: readonly BackrunEnumCandidateFact[];
  readonly cycleExecutions: readonly BackrunCycleExecutionFact[];
  readonly compilation: BackrunCompilationMetrics;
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
  /** Optional explicit allowlist of additional non-exclusive multi-builder PropAMM streams
   *  permitted for private orderflow channels (`mev-blocker`, `servo`). Never admits `titan-eu*`. */
  readonly compliantMultiBuilderStreams?: ReadonlySet<string>;
}

const TITAN_EU_EXCLUSIVE_STREAM_RE = /^titan-eu(?:-\d+)?$/i;
const COMPLIANT_BOMBORA_STREAM_RE = /^bombora(?:-\d+)?$/i;

/**
 * Fail-closed allowlist of multi-builder PropAMM state streams safe to overlay onto non-Titan
 * private orderflow channels (`mev-blocker`, `servo`).
 *
 * Hard invariant: Titan-EU-exclusive streams (`titan-eu`, `titan-eu-*`) and unknown/unwhitelisted
 * streams are NEVER permitted on `mev-blocker` or `servo`.
 */
export function isCompliantMultiBuilderPammStream(
  streamName: string | undefined,
  extraAllowlist?: ReadonlySet<string>,
): boolean {
  const norm = streamName?.trim().toLowerCase() ?? "";
  if (!norm || TITAN_EU_EXCLUSIVE_STREAM_RE.test(norm)) return false;
  if (COMPLIANT_BOMBORA_STREAM_RE.test(norm)) return true;
  return Boolean(extraAllowlist?.has(norm));
}

/**
 * Filters candidate PropAMM overlay snapshots by victim source channel policy:
 *  - `public-mempool`: permits all streams (each stream stays isolated and routes to its own builder executor).
 *  - `mev-blocker` / `servo`: permits ONLY compliant multi-builder streams (`isCompliantMultiBuilderPammStream`),
 *    strictly excluding Titan-EU-exclusive state.
 *  - all other sources: returns `[]`.
 */
export function filterBucketBOverlaysForVictimSource<T extends { readonly streamName?: string }>(
  victimSource: BackrunEvaluatedWave["victimSource"] | undefined,
  overlays: readonly (T | null | undefined)[],
  extraAllowlist?: ReadonlySet<string>,
): T[] {
  const out: T[] = [];
  if (victimSource === "public-mempool") {
    for (const ov of overlays) {
      if (ov) out.push(ov);
    }
    return out;
  }
  if (victimSource === "mev-blocker" || victimSource === "servo") {
    for (const ov of overlays) {
      if (ov && isCompliantMultiBuilderPammStream(ov.streamName, extraAllowlist)) {
        out.push(ov);
      }
    }
  }
  return out;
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
  readonly recordingFacts?: BackrunRecordingFacts;
  readonly bucketB?: BucketBEvaluationSummary;
  readonly timingsMs: {
    readonly total: number;
    readonly round1?: number;
    readonly round2?: number;
    readonly round2MaxRpc?: number;
    readonly round2PrepareMs?: number;
    readonly round2RpcWaves?: number;
    readonly round2RetryTail?: number;
    readonly round2Standalone?: number;
    readonly round2RpcCriticalPathMs?: number;
    readonly round2LocalHitEnvelopes?: number;
    readonly round2LocalMissEnvelopes?: number;
    readonly round2LocalFallbackEnvelopes?: number;
    readonly round2LocalExecMs?: number;
    readonly enumerate?: number;
    /** TS seed-pair phase / Rust DFS phase of `enumerate`. */
    readonly enumerateSeed?: number;
    readonly enumerateRust?: number;
    readonly enumerateSeedLocal?: number;
    readonly enumerateSeedEndpoint?: number;
    readonly round3a?: number;
    readonly round3aMaxRpc?: number;
    readonly round3aPrepareMs?: number;
    readonly round3aBuildMs?: number;
    readonly round3aCompileMs?: number;
    readonly round3aTemplateMs?: number;
    readonly round3aRpcWaves?: number;
    readonly round3aRetryTail?: number;
    readonly round3aFallbackCount?: number;
    readonly round3aRpcCriticalPathMs?: number;
    readonly round3aDecodeMs?: number;
    readonly round3aLocalExecMs?: number;
    readonly round3aTrialsRun?: number;
    readonly round3aL2Reads?: number;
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
    meta?: { readonly callTarget?: string | null; readonly sender?: string | null },
  ) => VictimLogImpact;
  /** Credit-live marker; cycles leaving a standing position are admitted only when present. */
  readonly standingMarkerPath: string;
  readonly collector?: Pick<BackrunCollector, "recordBlockRevert" | "isKnownBlockRevert" | "getPendingSenderTx">;
  readonly routeCompiler?: BackrunRouteCompiler;
  /** Shared solver-search session factory injected from `ExecutionCore.openSolverSearchSession`. */
  readonly openSolverSearchSession?: typeof createSolverSearchSession;
  readonly simRejectCache?: BlockScanSimRejectCache;
  readonly bribeBps?: number;
  readonly minNetProfitWei?: bigint;
  readonly maxHops?: number;
  readonly minSpreadBps?: number;
  readonly maxPrefixDrawdownBps?: number;
  readonly allowRepeatedPools?: boolean;
  readonly allowRepeatedTokens?: boolean;
  readonly allowProtocolRepeats?: boolean;
  readonly maxCyclesToEvaluate?: number;
  readonly stateStreamMaxCyclesToEvaluate?: number;
  readonly stateStreamTwoStageMaxCyclesToEvaluate?: number;
  readonly stateStreamEnumMaxCandidates?: number;
  readonly coarseGridWeth?: readonly bigint[];
  readonly evalBudgetMs?: number;
  readonly round3bTailBudgetMs?: number;
  readonly enableWave2Refine?: boolean;
  /** When true (default), Builder HTTP channels (`builder-state-stream`, `public-mempool`)
   *  verify Tier-1 static lowering BEFORE dispatching Wave 1 (`single-lowered`, ~15–25ms local
   *  Reth sim) so we never clog builder HTTP lanes with bloated unlowered raw BotVM bundles.
   *  Falls back cleanly to `unloweredSim` if lowering fails or hits its sub-timeout. */
  readonly builderChannelLowerFirst?: boolean;
  readonly walletFloorWei?: bigint;
  readonly getOwnerAvailableEthWei: (headHash: string) => bigint | null | Promise<bigint>;
  readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<unknown> | unknown;
  readonly publicBucketB?: PublicBucketBOptions;
  /** Optional Phase 2 read-only Reth MDBX state bridge for in-process R1 victim simulation. */
  readonly mdbxBridge?: RustRevmStateBridge | null;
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

/** Minimum remaining hard budget (ms) required before `builder-state-stream` runs optional Round 3b work. */
export const STATE_STREAM_MIN_R3B_REMAINING_MS = 90;

/**
 * Converts a `simulateBatch` gas estimate (`innerCallGas + 21_000`) into a conservative standalone
 * L1 transaction gas estimate by adding EIP-2028 calldata intrinsic gas + cold-executor access
 * delta and enforcing the EIP-7623 calldata gas floor.
 */
export function conservativeStandaloneGasFromBatch(batchGasUsed: bigint, calldataHex: string): bigint {
  const clean = calldataHex.startsWith("0x") ? calldataHex.slice(2) : calldataHex;
  const byteLen = Math.floor(clean.length / 2);
  let zeroBytes = 0;
  let nonZeroBytes = 0;
  for (let i = 0; i < byteLen; i++) {
    if (clean[i * 2] === "0" && clean[i * 2 + 1] === "0") zeroBytes++;
    else nonZeroBytes++;
  }
  const calldataStdGas = BigInt(zeroBytes * 4 + nonZeroBytes * 16);
  const eip7623FloorGas = 21_000n + BigInt(zeroBytes * 10 + nonZeroBytes * 40);
  const coldDeltaGas = 6_000n;
  const standardTotal = batchGasUsed + calldataStdGas + coldDeltaGas;
  return standardTotal > eip7623FloorGas ? standardTotal : eip7623FloorGas;
}

/** Computes exact EIP-1559 effective gas price `min(maxFeePerGas, nextBaseFee + maxPriorityFeePerGas)`. */
export function computeVictimEffectiveGasPrice(tx: BackrunPendingTxEvent, nextBaseFee: bigint): bigint {
  const maxFee = parseHexQuantity(tx.maxFeePerGas ?? tx.gasPrice);
  if (tx.maxFeePerGas === undefined && maxFee !== null) return maxFee;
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
  if (tx.source === "historical-replay") {
    if (tx.to === null) delete call.to;
    if (tx.maxFeePerBlobGas) call.maxFeePerBlobGas = tx.maxFeePerBlobGas;
  }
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

/**
 * Rotation-invariant canonical key for a cyclic route (`[a, b, c]` == `[b, c, a]` == `[c, a, b]`).
 * Used to pin a block's active winning route into R3a Seat #1 and guard cross-route downward reprices.
 */
export function canonicalCycleRouteKey(edgeIds: readonly string[]): string {
  if (edgeIds.length === 0) return "";
  if (edgeIds.length === 1) return edgeIds[0]!;
  return canonicalCycleRouteKeyNative(edgeIds);
}

/**
 * Reserves hard guaranteed R3a evaluation seats via the single authoritative Rust
 * `closure::select_r3a_seats` implementation (`G10.a`).
 */
export function selectShortProtectedR3aCycles(
  distinctPoolCandidates: readonly BackrunOverlayCycleCandidate[],
  maxCycles: number,
  options?: {
    readonly getCycleCapacityWeth?: (cand: BackrunOverlayCycleCandidate) => bigint;
    readonly incumbentRouteKeys?: ReadonlySet<string>;
  },
): BackrunOverlayCycleCandidate[] {
  if (maxCycles <= 0 || distinctPoolCandidates.length === 0) return [];
  const capacityFn = options?.getCycleCapacityWeth;
  const out = selectR3aSeatsNative({
    candidates: distinctPoolCandidates.map((c, idx) => ({
      edgeIds: c.edgeIds,
      poolSetKey: String(idx),
      spreadBps: c.spreadBps,
      ...(capacityFn ? { capacityWeth: capacityFn(c).toString() } : {}),
    })),
    maxCycles,
    hasCapacity: capacityFn !== undefined,
    ...(options?.incumbentRouteKeys && options.incumbentRouteKeys.size > 0
      ? { incumbentRouteKeys: [...options.incumbentRouteKeys] }
      : {}),
  });
  return out.selectedIndices
    .filter((idx) => idx >= 0 && idx < distinctPoolCandidates.length)
    .map((idx) => distinctPoolCandidates[idx]!);
}

interface SolverTrial {
  readonly cycleIndex: number;
  readonly routeId: string;
  readonly edgeIds: readonly string[];
  readonly flashToken?: string;
  readonly profitToken: string;
  readonly tailConversionEdgeId?: string;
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
  readonly preRefundInnerGasUsed?: bigint;
  readonly gasUsed: bigint;
  readonly estNetWei: bigint;
  readonly simResult?: EthSimulateV1SimulationResult;
}

export interface SingleOverlayBasePathMatch {
  readonly basePathKey: string;
  readonly overlayEdgeId: string;
  readonly overlayAmountIn: bigint;
  readonly overlayAmountOut: bigint;
  readonly staticBaseEdgeIds: readonly string[];
}

const ETH_ADDR_IN_RESOURCE_RE = /(?<![0-9a-fA-F])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
const CANONICAL_ADDR_40_RE = /^0x[0-9a-f]{40}$/;
const edgeRelevantAddressCache = new WeakMap<BackrunEdgeRecord, ReadonlySet<string>>();

function getEdgeRelevantAddresses(edgeRec: BackrunEdgeRecord): ReadonlySet<string> {
  if (Object.isFrozen(edgeRec)) {
    const cached = edgeRelevantAddressCache.get(edgeRec);
    if (cached) return cached;
  }
  const addrs = new Set<string>();
  const addExact = (raw: string | undefined): void => {
    if (!raw || raw.length !== 42) return;
    const low = raw.toLowerCase();
    if (CANONICAL_ADDR_40_RE.test(low)) addrs.add(low);
  };
  const addExtracted = (raw: string | undefined): void => {
    if (!raw || !raw.includes("0x")) return;
    for (const m of raw.matchAll(ETH_ADDR_IN_RESOURCE_RE)) {
      addrs.add(m[0].toLowerCase());
    }
  };
  const te = edgeRec.tokenEdge;
  addExact(te.target);
  addExact(te.observationTarget);
  addExact(te.factory);
  addExact(te.v4PoolKey?.hooks);
  addExact(edgeRec.tokenIn);
  addExact(edgeRec.tokenOut);
  addExtracted(edgeRec.instanceKey);
  addExtracted(te.stateResourceKey);
  for (const r of edgeRec.resources) addExtracted(r);
  for (const r of edgeRec.conflictResources) addExtracted(r);
  const depAddresses =
    (edgeRec as { readonly depAddresses?: readonly string[] }).depAddresses ??
    (te as { readonly depAddresses?: readonly string[] }).depAddresses;
  if (Array.isArray(depAddresses)) {
    for (const dep of depAddresses) addExact(dep);
  }
  if (Object.isFrozen(edgeRec)) {
    edgeRelevantAddressCache.set(edgeRec, addrs);
  }
  return addrs;
}

function edgeTouchesAddressSet(
  edgeRec: BackrunEdgeRecord,
  addresses: ReadonlySet<string>,
): boolean {
  if (addresses.size === 0) return false;
  const edgeAddrs = getEdgeRelevantAddresses(edgeRec);
  for (const addr of edgeAddrs) {
    if (addresses.has(addr)) return true;
  }
  return false;
}

/**
 * Pure Level 1 cycle classifier: identifies cycles where:
 *  1. `prefixLen === 0` (no victim tx prefix);
 *  2. Exactly ONE edge in `edgeIds` is a dynamic overlay edge (present in `overlayQuotes` and not an
 *     unprobed signed `PublicOverlayQuote`);
 *  3. Every OTHER edge in `edgeIds` is strictly an untouched static base edge whose `instanceKey` is
 *     not in `impactedInstances`, does not alias the overlay edge's `instanceKey`, and whose pool /
 *     dependency addresses do not intersect `stateDiffAddresses`.
 *
 * Returns a rotation-invariant `basePathKey` encoding `(overlayTokenIn -> overlayTokenOut)` plus the
 * canonical ordered static base edges from `overlayTokenOut` back to `overlayTokenIn`, or `null` (fail-open).
 */
export function extractSingleOverlayBasePath(input: {
  readonly edgeIds: readonly string[];
  readonly prefixLen: number;
  readonly overlayQuotes: ReadonlyMap<string, BackrunPostVictimEdgeQuote>;
  readonly stateDiffAddresses: ReadonlySet<string>;
  readonly impactedInstances: ReadonlySet<string>;
  readonly feeRecipient?: string;
  readonly getEdge: (edgeId: string) => BackrunEdgeRecord | undefined;
}): SingleOverlayBasePathMatch | null {
  if (input.prefixLen !== 0 || input.edgeIds.length < 2) return null;
  let ovIdx = -1;
  let ovQuote: BackrunPostVictimEdgeQuote | undefined;
  for (let i = 0; i < input.edgeIds.length; i++) {
    const eid = input.edgeIds[i]!;
    const q = input.overlayQuotes.get(eid);
    if (q !== undefined) {
      if (ovIdx !== -1) return null;
      ovIdx = i;
      ovQuote = q;
    }
  }
  if (ovIdx === -1 || !ovQuote || ovQuote.amountIn <= 0n || ovQuote.amountOut <= 0n) {
    return null;
  }
  if ("program" in ovQuote) {
    return null;
  }
  const overlayEdgeId = input.edgeIds[ovIdx]!;
  const ovEdgeRec = input.getEdge(overlayEdgeId);
  if (!ovEdgeRec) return null;

  const k = input.edgeIds.length;
  const staticBaseEdgeIds: string[] = [];
  for (let step = 1; step < k; step++) {
    const eid = input.edgeIds[(ovIdx + step) % k]!;
    const edgeRec = input.getEdge(eid);
    if (!edgeRec) return null;
    if (edgeRec.instanceKey === ovEdgeRec.instanceKey) return null;
    if (input.impactedInstances.has(edgeRec.instanceKey) || input.impactedInstances.has(eid)) {
      return null;
    }
    if (edgeTouchesAddressSet(edgeRec, input.stateDiffAddresses)) {
      return null;
    }
    staticBaseEdgeIds.push(eid);
  }
  if (staticBaseEdgeIds.length === 0) return null;
  const normFeeRecipient = input.feeRecipient?.trim().toLowerCase() ?? "";
  const basePathKey = `${normFeeRecipient}|${ovEdgeRec.tokenIn}->${ovEdgeRec.tokenOut}|${staticBaseEdgeIds.join("->")}`;
  return {
    basePathKey,
    overlayEdgeId,
    overlayAmountIn: ovQuote.amountIn,
    overlayAmountOut: ovQuote.amountOut,
    staticBaseEdgeIds,
  };
}

function isAuthenticEvmSeedFailure(
  sim: SimulationResult | undefined,
  input: PRevertAmount,
): boolean {
  if (!sim || input.p <= 0n || input.amount !== input.p) return false;
  if (isPRevert(sim, input)) return true;
  if (sim.failure !== undefined) return false;
  if (sim.revertReason !== undefined) return false;
  return sim.grossProfit <= 0n && (sim.success || sim.preProfitTokenBalance !== undefined);
}

export class VictimOverlayEvaluator {
  private readonly bribeBps: bigint;
  private readonly minNetProfitWei: bigint;
  private readonly maxHops: number;
  private readonly minSpreadBps: number;
  private readonly maxPrefixDrawdownBps: number;
  private readonly allowRepeatedPools: boolean;
  private readonly allowRepeatedTokens: boolean;
  private readonly allowProtocolRepeats: boolean;
  private readonly maxCyclesToEvaluate: number;
  private readonly stateStreamMaxCyclesToEvaluate: number;
  private readonly stateStreamTwoStageMaxCyclesToEvaluate: number;
  private readonly stateStreamEnumMaxCandidates: number;
  private readonly coarseGridWeth: readonly bigint[];
  private readonly evalBudgetMs: number;
  private readonly round3bTailBudgetMs: number;
  private readonly enableWave2Refine: boolean;
  private readonly builderChannelLowerFirst: boolean;
  private readonly simRejectCache: BlockScanSimRejectCache;
  private lastRejectCacheBlock = -1;
  private lastRejectCacheHash = "";
  private activeBucketBCount = 0;

  constructor(private readonly opts: VictimOverlayEvaluatorOptions) {
    const bps = opts.bribeBps ?? 9900;
    if (!Number.isInteger(bps) || bps < 0 || bps > 9999) {
      throw new Error(`backrun bribeBps must be an integer in [0, 9999], got ${bps}`);
    }
    this.bribeBps = BigInt(bps);
    this.minNetProfitWei = opts.minNetProfitWei ?? 1_000_000_000_000n; // 0.000001 ETH (+EV floor aligned with BlockScan)
    this.maxHops = opts.maxHops ?? 4;
    this.minSpreadBps = opts.minSpreadBps ?? 2;
    this.maxPrefixDrawdownBps = opts.maxPrefixDrawdownBps ?? 100;
    this.allowRepeatedPools = opts.allowRepeatedPools ?? false;
    this.allowRepeatedTokens = opts.allowRepeatedTokens ?? false;
    this.allowProtocolRepeats = opts.allowProtocolRepeats ?? true;
    this.maxCyclesToEvaluate = Math.max(1, Math.min(12, opts.maxCyclesToEvaluate ?? 10));
    this.stateStreamMaxCyclesToEvaluate = Math.max(
      1,
      Math.min(6, opts.stateStreamMaxCyclesToEvaluate ?? 5),
    );
    const envTwoStageRaw = process.env.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES?.trim();
    const envTwoStageParsed =
      envTwoStageRaw && /^[1-9]\d*$/.test(envTwoStageRaw) ? Number(envTwoStageRaw) : undefined;
    this.stateStreamTwoStageMaxCyclesToEvaluate = Math.max(
      1,
      Math.min(32, opts.stateStreamTwoStageMaxCyclesToEvaluate ?? envTwoStageParsed ?? 28),
    );
    const envEnumCandRaw = process.env.SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES?.trim();
    const envEnumCandParsed =
      envEnumCandRaw && /^[1-9]\d*$/.test(envEnumCandRaw) ? Number(envEnumCandRaw) : undefined;
    this.stateStreamEnumMaxCandidates = Math.max(
      1,
      Math.min(256, opts.stateStreamEnumMaxCandidates ?? envEnumCandParsed ?? 112),
    );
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
    /** Legacy success-only prefix. Mined replay uses receipt-bearing historicalPrefix below. */
    readonly blockPrefixTxs?: readonly BackrunPendingTxEvent[];
    readonly targetBlockOverrides?: HistoricalTargetHeader;
    readonly historicalPrefix?: readonly HistoricalPredecessor[];
    readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<unknown> | unknown;
    readonly publicBucketB?: PublicBucketBOptions;
    readonly signal?: AbortSignal;
  }): Promise<BackrunEvaluationReport> {
    const startedAt = performance.now();
    const { tx, head } = input;
    const targetBlock = head.number + 1;
    const historical = tx.source === "historical-replay";
    const target = historical ? input.targetBlockOverrides : undefined;
    const nextBaseFee = target?.baseFeePerGas ?? nextBlockBaseFee(head) ?? head.baseFeePerGas;

    const headHashLower = head.hash.toLowerCase();
    if (head.number !== this.lastRejectCacheBlock || headHashLower !== this.lastRejectCacheHash) {
      this.simRejectCache.advanceBlock(headHashLower);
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
      // The shared simulator derives its target as time + 12 and nextBlockBaseFee.
      // Project the recorded target into those inputs for replay only. Keep the
      // real parent hash and the original head for all state and nonce reads.
      timestamp: target?.timestamp !== undefined ? target.timestamp - 12 : head.timestamp,
      baseFeePerGas: target?.baseFeePerGas ?? head.baseFeePerGas,
      gasUsed: target?.baseFeePerGas !== undefined ? (target.gasLimit ?? head.gasLimit) / 2n : head.gasUsed,
      gasLimit: target?.gasLimit ?? head.gasLimit,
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
      const historicalPrefix = historical ? input.historicalPrefix : undefined;
      const blockPrefix = historicalPrefix ?? input.blockPrefixTxs ?? [];
      if (historicalPrefix?.some((p, i) => p.receiptStatus == null || p.transactionIndex !== i)) {
        return { victimTxHash: tx.hash, outcome: "prefix_incomplete", targetBlock, timingsMs: { total: performance.now() - startedAt } };
      }
      let pendingTxsInChain: BackrunPendingTxEvent[] = [...blockPrefix, tx];
      const simCall = (ptx: BackrunPendingTxEvent) => target
        ? buildVictimSimCall(ptx, { gasPriceHex: toHexQuantity(computeVictimEffectiveGasPrice(ptx, nextBaseFee)) })
        : buildVictimSimCall(ptx);
      let prefixVictimCalls = pendingTxsInChain.map(simCall);
      let chainedPriorNonce: bigint | undefined;

      const activeMdbxBridge =
        historical
          ? null
          : this.opts.mdbxBridge !== undefined
            ? this.opts.mdbxBridge
            : getConfiguredRustRevmStateBridge();
      const runRound1 = async (calls: Record<string, unknown>[], fetchNonce: boolean) => {
        const targetTime = target?.timestamp ?? head.timestamp + 12;
        const targetFeeRecipient = target?.feeRecipient;
        const targetPrevRandao = target?.prevRandao;
        if (activeMdbxBridge?.available && !controller.signal.aborted) {
          const mdbxR1 = await activeMdbxBridge.trySimulateVictimR1({
            chainId: 1,
            parentNumber: head.number,
            parentHash: head.hash,
            targetEnv: {
              number: targetBlock,
              timestamp: targetTime,
              gasLimit: Number(target?.gasLimit ?? head.gasLimit),
              baseFeePerGas: target ? Number(nextBaseFee) : 0,
              feeRecipient: (targetFeeRecipient ?? "0x0000000000000000000000000000000000000000").toLowerCase(),
              ...(targetPrevRandao ? { prevrandao: targetPrevRandao } : {}),
              excessBlobGas: 0,
            },
            calls: calls as unknown as readonly MdbxSimCallInput[],
            ...(fetchNonce ? { fetchSenderNonceFor: tx.from } : {}),
            emitStateDiff: false,
            validation: false,
          });
          if (controller.signal.aborted) {
            throw controller.signal.reason instanceof Error
              ? controller.signal.reason
              : new Error("backrun eval aborted");
          }
          if (mdbxR1.kind === "executed") {
            const simBlockOut: JsonRpcResponse[] = [
              {
                jsonrpc: "2.0",
                id: 1,
                result: [{ calls: mdbxR1.calls }],
              },
            ];
            if (fetchNonce) {
              simBlockOut.push({
                jsonrpc: "2.0",
                id: 2,
                result: mdbxR1.onChainNonce ?? "0x0",
              });
            }
            return simBlockOut;
          }
        }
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
                      time: toHexQuantity(targetTime),
                      baseFeePerGas: target ? toHexQuantity(nextBaseFee) : "0x0",
                      ...(target?.gasLimit ? { gasLimit: toHexQuantity(target.gasLimit) } : {}),
                      ...(targetFeeRecipient ? { feeRecipient: targetFeeRecipient } : {}),
                      ...(targetPrevRandao ? { prevRandao: targetPrevRandao } : {}),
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
          errorMessage: formatStructuredEvalError(
            "r1",
            simRes?.error?.message ?? nonceRes?.error?.message ?? "round1 rpc error",
          ),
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
          prefixVictimCalls = pendingTxsInChain.map(simCall);
          r1Res = await runRound1(prefixVictimCalls, false);
          if (r1Res[0]?.error) {
            return {
              victimTxHash: tx.hash,
              outcome: "rpc_error",
              targetBlock,
              onChainNonce,
              chainedPriorNonce,
              timingsMs: { total: performance.now() - startedAt, round1: performance.now() - r1Start },
              errorMessage: formatStructuredEvalError("r1", r1Res[0].error.message),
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
      const hasValidCallList = Array.isArray(simCalls) && simCalls.length === prefixVictimCalls.length;
      const victimSimCall = hasValidCallList ? simCalls.at(-1) : undefined;
      const round1Ms = performance.now() - r1Start;
      const failure = (outcome: BackrunEvaluationOutcome, errMsg?: string): BackrunEvaluationReport => ({
        victimTxHash: tx.hash, outcome, targetBlock, onChainNonce: onChainNonce ?? undefined,
        chainedPriorNonce, timingsMs: { total: performance.now() - startedAt, round1: round1Ms },
        ...(outcome === "rpc_error"
          ? { errorMessage: formatStructuredEvalError("r1", errMsg ?? "round1_invalid_call_list") }
          : errMsg
            ? { errorMessage: errMsg }
            : {}),
      });
      if (!hasValidCallList || !victimSimCall || simCalls.some(c => c?.status !== "0x0" && c?.status !== "0x1")) {
        return failure("rpc_error", "round1_invalid_call_list");
      }
      if (historicalPrefix) {
        const problem = checkHistoricalPrefix(simCalls, historicalPrefix);
        if (problem) return failure(problem);
      } else if (simCalls.slice(0, -1).some(c => c.status !== "0x1")) {
        return failure(blockPrefix.length > 0 ? "prefix_diverged" : "victim_reverted");
      }
      if (victimSimCall.status !== "0x1") {
        if (!historical && chainedPriorNonce === undefined && blockPrefix.length === 0) {
          this.opts.collector?.recordBlockRevert?.(head.number, tx);
        }
        return failure("victim_reverted");
      }

      const victimLogs = Array.isArray(victimSimCall.logs) ? victimSimCall.logs : [];
      // The isolated replay transport prepends and verifies mined predecessors
      // on each shared simulation. The simulator itself still verifies the victim.
      const ethPrefixCalls: readonly EthSimulateV1PrefixCall[] = (historicalPrefix ? [tx] : pendingTxsInChain).map((ptx) =>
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
              head: target ? { ...head, timestamp: simHeader.timestamp, gasLimit: simHeader.gasLimit, gasUsed: simHeader.gasUsed, baseFeePerGas: simHeader.baseFeePerGas! } : head,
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

      const impact = this.opts.classifyVictimLogs(
        victimLogs,
        { number: head.number, hash: head.hash },
        { callTarget: tx.to, sender: tx.from },
      );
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

      const hasUnquotedTriggeredEdge = impact.triggeredEdgeIds.some(
        (eid) => this.opts.graph.getQuote(eid) === undefined,
      );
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
        ...(impact.invalidatedEdgeIds && impact.invalidatedEdgeIds.length > 0
          ? { disabledOverlayEdgeIds: impact.invalidatedEdgeIds }
          : {}),
        ...(hasUnquotedTriggeredEdge ? { ensureStandbyBeforeEnumerate: true } : {}),
        ...(target ? { historicalTarget: target } : {}),
        ...(historicalPrefix ? { historicalPrefix } : {}),
        ...(target?.feeRecipient
          ? { blockFeeRecipient: target.feeRecipient }
          : {}),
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
        errorMessage: formatStructuredEvalError("eval", err),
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
   * Evaluates a zero-prefix stream update. Public executable quotes enter directly at
   * enumeration and carry neither state overrides nor a builder-specific fee recipient.
   *
   * Skips Round 1 entirely, probes only `pricedEdgeIds` (priority) + `stateDiffEdgeIds` via Round 2 with
   * `extraStateDiffOverrides`, allocates dormant standby slots (`ensureStandbySlots`) so same-block oracle
   * pools wake up lock-free in Rust `enumerateWithPostVictimOverlay`, and runs the exact shared Round 3
   * solver + final sim + BotVM v3 static lowering pipeline (with no Claim hook).
   */
  async evaluateStateOverride(input: {
    readonly streamName: string;
    readonly snapshotSeq: number;
    readonly publicQuotes?: readonly PublicOverlayQuote[];
    readonly head: BackrunBlockHeader;
    readonly stateDiff: SanitizedStateDiffOverrides;
    readonly pricedEdgeIds: readonly string[];
    readonly stateDiffEdgeIds?: readonly string[];
    readonly preCachedQuotes?: readonly BackrunPostVictimEdgeQuote[];
    readonly disabledOverlayEdgeIds?: readonly string[];
    readonly blockFeeRecipient?: string;
    readonly victimTxHashOverride?: string;
    readonly replacementUuidOverride?: string;
    readonly victimSourceOverride?: BackrunEvaluatedWave["victimSource"];
    readonly evalBudgetMs?: number;
    readonly maxProbeEdges?: number;
    readonly incumbentRouteEdgeIds?: readonly string[];
    readonly onRound2Measured?: (measured: Round2ProbeMeasurement) => void;
    readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<void> | void;
    readonly signal?: AbortSignal;
  }): Promise<BackrunEvaluationReport> {
    const startedAt = performance.now();
    const { head } = input;
    const targetBlock = head.number + 1;
    const nextBaseFee = nextBlockBaseFee(head) ?? head.baseFeePerGas;
    const defaultReplacementUuid = input.publicQuotes ? `public-atomic:${targetBlock}` : `state-stream:${input.streamName}:${targetBlock}`;
    const replacementUuid = input.replacementUuidOverride ?? defaultReplacementUuid;
    const evalTxHash = input.victimTxHashOverride?.toLowerCase() ?? ethers.id(`${defaultReplacementUuid}:${input.snapshotSeq}`);

    const headHashLower = head.hash.toLowerCase();
    if (head.number !== this.lastRejectCacheBlock || headHashLower !== this.lastRejectCacheHash) {
      this.simRejectCache.advanceBlock(headHashLower);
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
      const isPublic = input.publicQuotes !== undefined;
      const hasDiff = isNonEmptyStateDiffOverrides(input.stateDiff);
      if (isPublic ? (hasDiff || input.blockFeeRecipient || input.pricedEdgeIds.length || input.stateDiffEdgeIds?.length ||
          input.preCachedQuotes || !input.publicQuotes?.length || !this.opts.routeCompiler?.simulator ||
          head.number !== this.opts.graph.currentSourceBlock || head.hash.toLowerCase() !== this.opts.graph.currentSourceBlockHash ||
          input.publicQuotes.some(q => this.opts.graph.getPublicQuote(q.edgeId) !== q ||
            q.expiresAtMs <= Math.max(Date.now(), (head.timestamp + 12) * 1000))) : !hasDiff) {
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
      const cached = input.publicQuotes ?? input.preCachedQuotes;
      const hasPreCached = Boolean(cached?.length);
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
        victimSource: input.victimSourceOverride ?? (isPublic ? "public-atomic" : "builder-state-stream"),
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
        ...(hasDiff ? { extraStateDiffOverrides: input.stateDiff } : {}),
        ...(input.blockFeeRecipient ? { blockFeeRecipient: input.blockFeeRecipient } : {}),
        ...(cached ? { preCachedQuotes: cached } : {}),
        ...(input.disabledOverlayEdgeIds ? { disabledOverlayEdgeIds: input.disabledOverlayEdgeIds } : {}),
        ...(input.incumbentRouteEdgeIds ? { incumbentRouteEdgeIds: input.incumbentRouteEdgeIds } : {}),
        ...(input.onRound2Measured ? { onRound2Measured: input.onRound2Measured } : {}),
        ensureStandbyBeforeEnumerate: true,
        onlyImprovedSignals: false,
        maxRound2EdgesOverride: input.maxProbeEdges ?? 400,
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
        errorMessage: formatStructuredEvalError("eval", err),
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
    readonly victimSource?: BackrunPendingTxEvent["source"] | "builder-state-stream" | "public-atomic";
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
    readonly historicalTarget?: HistoricalTargetHeader;
    readonly historicalPrefix?: readonly HistoricalPredecessor[];
    readonly prefixVictimCalls: readonly Record<string, unknown>[];
    readonly ethPrefixCalls: readonly EthSimulateV1PrefixCall[];
    readonly effectivePrefixRawCalls: readonly Record<string, unknown>[];
    readonly extraStateDiffOverrides?: SanitizedStateDiffOverrides;
    readonly blockFeeRecipient?: string;
    readonly preCachedQuotes?: readonly BackrunPostVictimEdgeQuote[];
    readonly disabledOverlayEdgeIds?: readonly string[];
    readonly incumbentRouteEdgeIds?: readonly string[];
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
    const replayFields = {
      ...(ctx.historicalTarget?.prevRandao ? { prevRandao: ctx.historicalTarget.prevRandao } : {}),
      ...(ctx.historicalTarget?.gasLimit ? { gasLimit: toHexQuantity(ctx.historicalTarget.gasLimit) } : {}),
    };
    const probeGasPrice = ctx.historicalTarget ? toHexQuantity(nextBaseFee) : "0x0";
    const checkReplayCalls = (calls: readonly { status?: string }[] | undefined): BackrunEvaluationOutcome | null => {
      if (!Array.isArray(calls) || calls.length < prefixVictimCalls.length) return "rpc_error";
      if (ctx.historicalPrefix) {
        const issue = checkHistoricalPrefix(calls, ctx.historicalPrefix);
        if (issue) return issue;
      }
      for (let i = ctx.historicalPrefix?.length ?? 0; i < prefixVictimCalls.length; i++) {
        if (calls[i]?.status === "0x0") return i + 1 < prefixVictimCalls.length ? "prefix_diverged" : "victim_reverted";
        if (calls[i]?.status !== "0x1") return "rpc_error";
      }
      return null;
    };
    const headHashLower = head.hash.toLowerCase();
    const waveOriginMeta = {
      parentBlockHash: headHashLower,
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
      let round2MaxRpc: number | undefined;
      let round2PrepareMs: number | undefined;
      let round2RpcWaves: number | undefined;
      let round2RetryTail: number | undefined;
      let round2Standalone: number | undefined;
      let round2RpcCriticalPathMs: number | undefined;
      let round2LocalHitEnvelopes: number | undefined;
      let round2LocalMissEnvelopes: number | undefined;
      let round2LocalFallbackEnvelopes: number | undefined;
      let round2LocalExecMs: number | undefined;
      const maxRound2Edges =
        maxRound2EdgesOverride ??
        (hasSharedSimProbe
          ? STARTUP_BATCH_MAX_ITEMS_PER_CALL * 3 // 90 edges = 3 parallel batches in 1 RTT
          : STARTUP_BATCH_MAX_ITEMS_PER_CALL);
      const callTargets = new Set(impact.callTargetEdgeIds);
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
          } else if ((!callTargets.has(prev.eid) || callTargets.has(eid)) && out * prev.inp > prev.out * inp) {
            bestByKey.set(key, { eid, out, inp });
          }
        }
        return order.map((k) => bestByKey.get(k)!.eid);
      };

      const directPhysical = dedupByPoolDir(impact.directPhysicalEdgeIds);
      const directPhysicalSet = new Set<string>(directPhysical);
      // Explicit victim calls are bounded dependencies. Prioritize them over incidental
      // log dependencies, including when a different pool already has a ready quote.
      const indirectEdges = dedupByPoolDir([
        ...callTargets,
        ...impact.dependencyEdgeIds.filter(id => !directPhysicalSet.has(id) && !callTargets.has(id)),
      ]);
      const allDedupCandidates = [...directPhysical, ...indirectEdges];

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
      const indirectCap = allowFullDependencyProbe
        ? maxRound2Edges
        : Math.min(maxRound2Edges, fastTargetSlice.length + 12);
      for (const eid of indirectEdges) {
        if (fastTargetSlice.length >= indirectCap) {
          cappedEdgeIds.push(eid);
          continue;
        }
        if (callTargets.has(eid) || allowFullDependencyProbe || compiler.isEdgeFastReady?.(eid) !== false) {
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
          : allDedupCandidates.slice(0, Math.min(maxRound2Edges, 8, STARTUP_BATCH_MAX_ITEMS_PER_CALL));
      // A cold-only fallback is actually probed. Do not disable its successful quotes.
      if (!fastTargetSlice.length && targetSlice.length) {
        const probed = new Set(targetSlice);
        for (const list of [coldIndirectWarmQueue, cappedEdgeIds]) {
          for (let i = list.length - 1; i >= 0; --i) if (probed.has(list[i]!)) list.splice(i, 1);
        }
      }
      for (const eid of coldIndirectWarmQueue) deferredBackgroundWarmEdges.add(eid);
      if (targetSlice.length > 0 && compiler.prepareEdges) {
        // Check actual in-memory materialization (`isEdgePrepared`, backed by `legSessions`) when
        // provided so fast-hint edges (e.g. Metric 0xe24f0884 / Goliath / UniV4) that have
        // `isEdgeFastReady === true` but are not yet in `legSessions` are materialized before R2,
        // while already-materialized warm edges still skip `prepareEdges` with zero async overhead.
        const checkReady = compiler.isEdgePrepared
          ? (eid: string) => compiler.isEdgePrepared!(eid)
          : compiler.isEdgeFastReady
            ? (eid: string) => compiler.isEdgeFastReady!(eid)
            : undefined;
        const needsPrep = checkReady ? targetSlice.filter((eid) => !checkReady(eid)) : targetSlice;
        if (needsPrep.length > 0) {
          const r2PrepStart = performance.now();
          try {
            await compiler.prepareEdges(needsPrep, controller.signal);
          } catch (err) {
            throw new Error(formatStructuredEvalError("r2", err), { cause: err });
          }
          round2PrepareMs = performance.now() - r2PrepStart;
        }
      }

      const newlyProbedQuotes: BackrunPostVictimEdgeQuote[] = [];
      const attemptedEdgeIds: string[] = [];
      const failedEdgeIds: string[] = [];
      const r2FailReasonByEdgeId = new Map<string, string>();
      const recordR2Failure = (eid: string, reason: string): void => {
        failedEdgeIds.push(eid);
        r2FailReasonByEdgeId.set(eid, reason);
      };
      const witnessedSlotsByEdgeId = new Map<string, readonly (readonly [string, string])[]>();
      const unwitnessedEdgeIds: string[] = [];
      const failureKindByEdgeId = new Map<string, string>();
      const touchedAccountsByEdgeId = new Map<string, readonly string[]>();
      const revertWitnessEligibleEdgeIds = new Set<string>();
      const recordR2FailureWithKind = (eid: string, reason: string, failureKind: string): void => {
        recordR2Failure(eid, reason);
        failureKindByEdgeId.set(eid, failureKind);
      };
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
              recordR2FailureWithKind(edgeId, "compile_null", "compile_null");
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
              ...(witnessedSlotsByEdgeId.size > 0 ? { witnessedSlotsByEdgeId } : {}),
              ...(unwitnessedEdgeIds.length > 0 ? { unwitnessedEdgeIds } : {}),
              ...(failureKindByEdgeId.size > 0 ? { failureKindByEdgeId } : {}),
              ...(touchedAccountsByEdgeId.size > 0 ? { touchedAccountsByEdgeId } : {}),
              revertWitnessEligibleEdgeIds,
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
            // Pack 12 probes per 12M-gas call (3 calls = 36 probes per eth_simulateV1 envelope)
            // so ~450k-gas probes never hit the 1.6M gasleft loop guard and trigger a 2nd serial RTT.
            const BACKRUN_R2_ITEMS_PER_CALL = 12;
            const settledIndices = new Set<number>();
            const ingestProbeResult = (idx: number, res: StartupPrefixExecutionResult): void => {
              if (settledIndices.has(idx)) return;
              settledIndices.add(idx);
              const eid = probeEdgeIds[idx]!;
              attemptedEdgeIds.push(eid);
              const witnessRes = res as {
                readonly witnessedSlots?: readonly (readonly [string, string])[];
                readonly touchedAccounts?: readonly string[];
                readonly unwitnessedAccountRead?: boolean;
                readonly revertWitnessEligible?: boolean;
              };
              const hasWitnessedSlots =
                Array.isArray(witnessRes.witnessedSlots) && witnessRes.witnessedSlots.length > 0;
              const hasTouchedAccounts =
                Array.isArray(witnessRes.touchedAccounts) && witnessRes.touchedAccounts.length > 0;
              if (witnessRes.unwitnessedAccountRead === true) {
                unwitnessedEdgeIds.push(eid);
              } else if ((res.kind === "success" || res.kind === "revert") && hasWitnessedSlots) {
                witnessedSlotsByEdgeId.set(eid, witnessRes.witnessedSlots!);
                if (hasTouchedAccounts) {
                  touchedAccountsByEdgeId.set(eid, witnessRes.touchedAccounts!);
                }
                if (res.kind === "revert" && witnessRes.revertWitnessEligible === true && hasTouchedAccounts) {
                  revertWitnessEligibleEdgeIds.add(eid);
                }
              }
              if (res.kind !== "success" || res.receipts.length === 0) {
                recordR2FailureWithKind(eid, "sim_revert", res.kind === "revert" ? "revert" : "halt");
                return;
              }
              const last = res.receipts[res.receipts.length - 1]!;
              if (last.amountIn > 0n && last.amountOut > 0n) {
                newlyProbedQuotes.push({
                  edgeId: eid,
                  amountIn: last.amountIn,
                  amountOut: last.amountOut,
                });
              } else {
                recordR2FailureWithKind(eid, "zero_out", "zero_out");
              }
            };
            let simResults: readonly StartupPrefixExecutionResult[];
            try {
              simResults = await compiler.simulator!.simulateStartupPrefixBatch(
                probeInputs,
                {
                  source: simSource,
                  header: simHeader,
                  prefixCalls: ethPrefixCalls,
                  ...(hasExtraStateDiff ? { extraStateDiffOverrides } : {}),
                  ...(blockFeeRecipient ? { blockFeeRecipient } : {}),
                },
                {
                  signal: controller.signal,
                  deadlineAtMs,
                  onSimulationTiming: (timing) => {
                    if (timing.phase === "rpc") round2MaxRpc = Math.max(round2MaxRpc ?? 0, timing.wallMs);
                  },
                  onBatchMetrics: (m) => {
                    round2RpcWaves = m.rpcWaves;
                    round2RetryTail = m.retryTailCount;
                    round2Standalone = m.standaloneCount;
                    round2RpcCriticalPathMs = m.rpcCriticalPathMs;
                    if (m.localHitEnvelopes !== undefined) round2LocalHitEnvelopes = m.localHitEnvelopes;
                    if (m.localMissEnvelopes !== undefined) round2LocalMissEnvelopes = m.localMissEnvelopes;
                    if (m.localFallbackEnvelopes !== undefined) round2LocalFallbackEnvelopes = m.localFallbackEnvelopes;
                    if (m.localExecMs !== undefined) round2LocalExecMs = m.localExecMs;
                  },
                  onItemResult: ingestProbeResult,
                },
                BACKRUN_R2_ITEMS_PER_CALL,
              );
            } catch (err) {
              // Salvage any completed parallel envelope quotes via callback before rethrowing
              // so an aborted/preempted frame warms quote state instead of discarding completed probes.
              if (attemptedEdgeIds.length > 0 && onRound2Measured) {
                const unfinished = probeEdgeIds.filter((_, idx) => !settledIndices.has(idx));
                onRound2Measured({
                  quotes: newlyProbedQuotes,
                  attemptedEdgeIds,
                  failedEdgeIds,
                  deferredEdgeIds: [...coldIndirectWarmQueue, ...unfinished],
                  cappedEdgeIds,
                  round2Ms: performance.now() - r2Start,
                  ...(witnessedSlotsByEdgeId.size > 0 ? { witnessedSlotsByEdgeId } : {}),
                  ...(unwitnessedEdgeIds.length > 0 ? { unwitnessedEdgeIds } : {}),
                  ...(failureKindByEdgeId.size > 0 ? { failureKindByEdgeId } : {}),
                  ...(touchedAccountsByEdgeId.size > 0 ? { touchedAccountsByEdgeId } : {}),
                  revertWitnessEligibleEdgeIds,
                });
              }
              throw new Error(formatStructuredEvalError("r2", err), { cause: err });
            }
            for (let i = 0; i < simResults.length; i++) {
              ingestProbeResult(i, simResults[i]!);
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
              recordR2FailureWithKind(edgeId, "compile_null", "compile_null");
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
              ...(witnessedSlotsByEdgeId.size > 0 ? { witnessedSlotsByEdgeId } : {}),
              ...(unwitnessedEdgeIds.length > 0 ? { unwitnessedEdgeIds } : {}),
              ...(failureKindByEdgeId.size > 0 ? { failureKindByEdgeId } : {}),
              ...(touchedAccountsByEdgeId.size > 0 ? { touchedAccountsByEdgeId } : {}),
              revertWitnessEligibleEdgeIds,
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
            let r2Resp: Awaited<ReturnType<BackrunRpcTransport["postSingle"]>>;
            try {
              r2Resp = await this.opts.rpc.postSingle(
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
                            time: toHexQuantity(simHeader.timestamp + 12),
                            ...replayFields,
                            baseFeePerGas: probeGasPrice,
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
                              gasPrice: probeGasPrice,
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
            } catch (err) {
              throw new Error(formatStructuredEvalError("r2", err), { cause: err });
            }
            if (r2Resp.error) {
              return finalizeWithClaim({
                victimTxHash: tx.hash,
                outcome: "rpc_error",
                targetBlock,
                impact,
                timingsMs: { total: performance.now() - startedAt, round1: round1Ms, round2: performance.now() - r2Start },
                errorMessage: formatStructuredEvalError(
                  "r2",
                  r2Resp.error.message || `rpc_code_${String(r2Resp.error.code ?? "unknown")}`,
                ),
              });
            }
            const r2Calls = (r2Resp.result as Array<{ calls?: Array<{ status?: string; returnData?: string }> }>)?.[0]?.calls;
            const issue = checkReplayCalls(r2Calls);
            if (issue) {
              return {
                victimTxHash: tx.hash,
                outcome: issue,
                targetBlock,
                impact,
                timingsMs: { total: performance.now() - startedAt, round1: round1Ms, round2: performance.now() - r2Start },
                ...(issue === "rpc_error"
                  ? { errorMessage: formatStructuredEvalError("r2", "replay_prefix_call_invalid") }
                  : {}),
              };
            }
            const r2BatchCall = r2Calls?.[r2Calls.length - 1];
            if (!r2BatchCall || r2BatchCall.status !== "0x1" || typeof r2BatchCall.returnData !== "string") {
              for (const p of probeItems) recordR2Failure(p.edgeId, "batch_fail");
              if (!preCachedQuotes || preCachedQuotes.length === 0) {
                onRound2Measured?.({
                  quotes: [],
                  attemptedEdgeIds,
                  failedEdgeIds,
                  deferredEdgeIds: [...coldIndirectWarmQueue],
                  cappedEdgeIds,
                  round2Ms: performance.now() - r2Start,
                  ...(witnessedSlotsByEdgeId.size > 0 ? { witnessedSlotsByEdgeId } : {}),
                  ...(unwitnessedEdgeIds.length > 0 ? { unwitnessedEdgeIds } : {}),
                  ...(failureKindByEdgeId.size > 0 ? { failureKindByEdgeId } : {}),
                  ...(touchedAccountsByEdgeId.size > 0 ? { touchedAccountsByEdgeId } : {}),
                  revertWitnessEligibleEdgeIds,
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
                  recordR2Failure(eid, "sim_revert");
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
                  recordR2Failure(eid, "zero_out");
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
        ...(witnessedSlotsByEdgeId.size > 0 ? { witnessedSlotsByEdgeId } : {}),
        ...(unwitnessedEdgeIds.length > 0 ? { unwitnessedEdgeIds } : {}),
        ...(failureKindByEdgeId.size > 0 ? { failureKindByEdgeId } : {}),
        ...(touchedAccountsByEdgeId.size > 0 ? { touchedAccountsByEdgeId } : {}),
        revertWitnessEligibleEdgeIds,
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
      const postVictimQuotedIds = new Set<string>(postVictimQuotes.map((q) => q.edgeId));
      const effectiveDisabledIds = new Set<string>([
        ...(disabledOverlayEdgeIds ?? []),
        ...failedEdgeIds,
        ...cappedEdgeIds,
        ...allDedupCandidates.filter((eid) => !postVictimQuotedIds.has(eid)),
      ]);
      for (const eid of postVictimQuotedIds) {
        effectiveDisabledIds.delete(eid);
      }
      if (ensureStandbyBeforeEnumerate && postVictimQuotes.length > 0) {
        this.opts.graph.ensureStandbySlots(
          postVictimQuotes.map((q) => q.edgeId),
          { priorityClosureHubs: ctx.victimSource === "builder-state-stream" },
        );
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
      const v5DynamicSweep =
        nativeSweep &&
        (compiler.dynamicShareSweepSupported ?? supportsBotVmV5DynamicSweep(compiler.executorRuntimeCode));
      const v4TrySubscripts = compiler.executorRuntimeCode
        ? supportsBotVmV4TrySubscripts(compiler.executorRuntimeCode)
        : v5DynamicSweep;
      const multiCyclePackingEnabled = isMultiCyclePackingEnabled(
        process.env.SEARCHER_MULTI_CYCLE_PACKING,
      );

      type BucketPipelineResult = {
        readonly outcome: BackrunEvaluationOutcome;
        readonly enumRes: ReturnType<BackrunOverlayGraph["enumerateWithPostVictimOverlay"]>;
        readonly distinctCycles: readonly BackrunOverlayCycleCandidate[];
        readonly winningWave?: BackrunEvaluatedWave;
        readonly diagnostics?: BackrunEvaluationDiagnostics;
        readonly standingBlocked: boolean;
        readonly standingAllowedWinning: boolean;
        readonly abortedOrFailed: boolean;
        readonly errorMessage?: string;
        readonly round3aMs?: number;
        readonly round3bMs?: number;
      };

      // Only primary-bucket measurements belong in the report alongside resA.
      let coarseAmountsByCycle: number[] | undefined;
      let coarseWinnerEnumRank: number | undefined;
      let round3aMaxRpc: number | undefined;
      let round3aPrepareMs: number | undefined;
      let round3aBuildMs: number | undefined;
      let round3aCompileMs: number | undefined;
      let round3aTemplateMs: number | undefined;
      let round3aRpcWaves: number | undefined;
      let round3aRetryTail: number | undefined;
      let round3aFallbackCount: number | undefined;
      let round3aRpcCriticalPathMs: number | undefined;
      let round3aDecodeMs: number | undefined;
      let round3aLocalExecMs: number | undefined;
      let round3aTrialsRun: number | undefined;
      let round3aL2Reads: number | undefined;
      let primaryEnumCandidateFacts: readonly BackrunEnumCandidateFact[] = [];
      let primaryCycleExecutionFacts: readonly BackrunCycleExecutionFact[] = [];
      let primaryCompilationMetrics: BackrunCompilationMetrics = {
        actualCompiles: 0,
        templateReuses: 0,
        batchFallbacks: 0,
        perCycleFallbacks: 0,
      };
      const buildR2QuoteFacts = (): readonly BackrunR2QuoteFact[] => {
        const facts: BackrunR2QuoteFact[] = [];
        const unwitSet = new Set(unwitnessedEdgeIds);
        for (const q of newlyProbedQuotes) {
          const wit = witnessedSlotsByEdgeId.get(q.edgeId);
          facts.push({
            edgeId: q.edgeId,
            source: "probed",
            amountIn: q.amountIn,
            amountOut: q.amountOut,
            ...(wit !== undefined ? { witnessedSlotCount: wit.length } : {}),
            ...(unwitSet.has(q.edgeId) ? { unwitnessedAccountRead: true } : {}),
          });
        }
        if (preCachedQuotes) {
          for (const q of preCachedQuotes) {
            facts.push({
              edgeId: q.edgeId,
              source: "cached",
              amountIn: q.amountIn,
              amountOut: q.amountOut,
              reason: "quote_cache_hit",
            });
          }
        }
        for (const eid of failedEdgeIds) {
          facts.push({
            edgeId: eid,
            source: "failed",
            ...(unwitSet.has(eid) ? { unwitnessedAccountRead: true } : {}),
            reason: r2FailReasonByEdgeId.get(eid) ?? "probe_failed",
          });
        }
        for (const eid of coldIndirectWarmQueue) {
          facts.push({
            edgeId: eid,
            source: "deferred",
            reason: "cold_indirect_deferred",
          });
        }
        for (const eid of cappedEdgeIds) {
          if (coldIndirectWarmQueue.includes(eid)) continue;
          facts.push({
            edgeId: eid,
            source: "capped",
            reason: "r2_edge_cap",
          });
        }
        return facts;
      };
      const r2QuoteFacts = buildR2QuoteFacts();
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
        readonly enumMaxCandidates?: number;
        readonly strictEnumDeadline: boolean;
        readonly enumDeadlineAtMs: number;
        readonly solverSignal: AbortSignal;
        readonly solverDeadlineAtMs: number;
        readonly allowTailBudget: boolean;
        readonly incumbentRouteEdgeIds?: readonly string[];
        readonly onQualifiedWave: (wave: BackrunEvaluatedWave) => Promise<void>;
      }): Promise<BucketPipelineResult> => {
        const isBucketExpired = (): boolean =>
          bucketCfg.solverSignal.aborted || Date.now() >= bucketCfg.solverDeadlineAtMs;
        const makeExpiredResult = (
          enumRes: BucketPipelineResult["enumRes"],
          distinctCycles: readonly BackrunOverlayCycleCandidate[],
          extra?: {
            readonly cyclesTested?: number;
            readonly rejectCacheSkippedPools?: number;
            readonly rejectCacheSkippedOverlayWatermark?: number;
            readonly round3aMs?: number;
          },
        ): BucketPipelineResult => ({
          outcome: "deadline_or_aborted",
          enumRes,
          distinctCycles,
          ...(extra
            ? {
                diagnostics: {
                  cyclesTested: extra.cyclesTested ?? 0,
                  trialsSimulated: 0,
                  bestGrossWeth: 0n,
                  bestGasUsed: 0n,
                  ...(extra.rejectCacheSkippedPools ? { rejectCacheSkippedPools: extra.rejectCacheSkippedPools } : {}),
                  ...(extra.rejectCacheSkippedOverlayWatermark
                    ? { rejectCacheSkippedOverlayWatermark: extra.rejectCacheSkippedOverlayWatermark }
                    : {}),
                },
              }
            : {}),
          standingBlocked: false,
          standingAllowedWinning: true,
          abortedOrFailed: true,
          ...(extra?.round3aMs !== undefined ? { round3aMs: extra.round3aMs } : {}),
        });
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

        const effectiveEnumMaxCandidates =
          bucketCfg.enumMaxCandidates !== undefined
            ? Math.max(bucketCfg.maxCycles, bucketCfg.enumMaxCandidates)
            : Math.max(16, bucketCfg.maxCycles * 4);
        const enumOpts = {
          fundingTokens,
          maxHops: this.maxHops,
          minSpreadBps: this.minSpreadBps,
          maxPrefixDrawdownBps: this.maxPrefixDrawdownBps,
          allowRepeatedPools: this.allowRepeatedPools,
          allowRepeatedTokens: this.allowRepeatedTokens,
          allowProtocolRepeats: this.allowProtocolRepeats,
          maxCandidates: effectiveEnumMaxCandidates,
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
        const hopBucketKey = (hops: number): number => (hops <= 2 ? 2 : hops >= 5 ? 5 : hops);
        const buildEnumCandidateFacts = (
          candidates: readonly BackrunOverlayCycleCandidate[],
          filterReasons: ReadonlyMap<number, BackrunEnumCandidateFact["filterReason"]>,
          selectedSet: ReadonlySet<BackrunOverlayCycleCandidate>,
        ): BackrunEnumCandidateFact[] => {
          const bucketCounts = new Map<number, number>();
          return candidates.map((cand, idx) => {
            const bk = hopBucketKey(cand.hops);
            const fallbackBucketRank = (bucketCounts.get(bk) ?? 0) + 1;
            bucketCounts.set(bk, fallbackBucketRank);
            const ranked = cand as BackrunOverlayCycleCandidate & {
              readonly inBucketRank?: number;
              readonly mergedRank?: number;
            };
            const selected = selectedSet.has(cand);
            const reason = selected ? undefined : filterReasons.get(idx);
            return {
              edgeIds: cand.edgeIds,
              hops: cand.hops,
              inBucketRank:
                typeof ranked.inBucketRank === "number" && ranked.inBucketRank > 0
                  ? ranked.inBucketRank
                  : fallbackBucketRank,
              mergedRank:
                typeof ranked.mergedRank === "number" && ranked.mergedRank > 0
                  ? ranked.mergedRank
                  : idx + 1,
              spreadBps: cand.spreadBps,
              selected,
              ...(reason !== undefined ? { filterReason: reason } : {}),
            };
          });
        };
        if (enumRes.candidates.length === 0) {
          const expiredAfterEnum =
            isBucketExpired() ||
            enumRes.deadlineHit === true ||
            enumRes.stats?.deadlineHit === true;
          return {
            outcome: expiredAfterEnum ? "deadline_or_aborted" : "no_overlay_cycles",
            enumRes,
            distinctCycles: [],
            standingBlocked: false,
            standingAllowedWinning: true,
            abortedOrFailed: expiredAfterEnum,
          };
        }
        // Checkpoint (a): hard abort immediately after Enum BEFORE candidate filtering, watermark checks & selection.
        if (isBucketExpired()) {
          if (!bucketCfg.requirePassiveEdge) {
            const expiredReasons = new Map<number, BackrunEnumCandidateFact["filterReason"]>();
            for (let i = 0; i < enumRes.candidates.length; i++) {
              expiredReasons.set(i, "deadline_expired");
            }
            primaryEnumCandidateFacts = buildEnumCandidateFacts(
              enumRes.candidates,
              expiredReasons,
              new Set(),
            );
          }
          return makeExpiredResult(enumRes, []);
        }

        const stateDiffAddresses = new Set<string>();
        if (bucketCfg.extraStateDiff) {
          for (const addr of Object.keys(bucketCfg.extraStateDiff)) {
            stateDiffAddresses.add(addr.toLowerCase());
          }
        }
        const effectiveTouchedInstances = new Set<string>(impactedInstances);
        for (const qEdgeId of mergedQuoteMap.keys()) {
          const qRec = this.opts.graph.getEdge(qEdgeId);
          if (qRec) effectiveTouchedInstances.add(qRec.instanceKey);
          effectiveTouchedInstances.add(qEdgeId);
        }
        if (prefixVictimCalls.length > 0 && impact.rawTouchedPoolKeys) {
          for (const k of impact.rawTouchedPoolKeys) effectiveTouchedInstances.add(k);
        }
        if (prefixVictimCalls.length > 0 && impact.rawTouchedEdgeIds) {
          for (const id of impact.rawTouchedEdgeIds) {
            effectiveTouchedInstances.add(this.opts.graph.getEdge(id)?.instanceKey ?? id);
          }
        }
        const effectiveTouchedAddresses = new Set<string>(stateDiffAddresses);
        if (prefixVictimCalls.length > 0) {
          if (impact.rawTouchedAddresses) {
            for (const a of impact.rawTouchedAddresses) effectiveTouchedAddresses.add(a.toLowerCase());
          }
          if (ctx.victimTarget) {
            effectiveTouchedAddresses.add(ctx.victimTarget.toLowerCase());
          }
        }

        const distinctPoolCandidates: BackrunOverlayCycleCandidate[] = [];
        const enumFilterReasons = new Map<number, BackrunEnumCandidateFact["filterReason"]>();
        const seenPoolSets = new Set<string>();
        const distinctScanCap = effectiveEnumMaxCandidates;
        let rejectCacheSkippedPools = 0;
        let rejectCacheSkippedOverlayWatermark = 0;
        for (let candIdx = 0; candIdx < enumRes.candidates.length; candIdx++) {
          const cand = enumRes.candidates[candIdx]!;
          if (distinctPoolCandidates.length >= distinctScanCap) {
            enumFilterReasons.set(candIdx, "scan_cap");
            continue;
          }
          const poolSetKey = cand.edgeIds
            .map((id) => this.opts.graph.getEdge(id)?.instanceKey ?? id)
            .sort()
            .join("|");
          if (seenPoolSets.has(poolSetKey)) {
            enumFilterReasons.set(candIdx, "duplicate_pool_set");
            continue;
          }
          seenPoolSets.add(poolSetKey);

          // O(1) Pre-Selection Reject Cache Filtering BEFORE selectShortProtectedR3aCycles:
          // 1. Drop any candidate whose untouched static base edge hits persistent simRejectCache.hasPool.
          let skippedByPool = false;
          for (let i = 0; i < cand.edgeIds.length; i++) {
            const eid = cand.edgeIds[i]!;
            if (mergedQuoteMap.has(eid)) continue;
            const edgeRec = this.opts.graph.getEdge(eid);
            if (!edgeRec) continue;
            if (
              effectiveTouchedInstances.has(edgeRec.instanceKey) ||
              effectiveTouchedInstances.has(eid) ||
              edgeTouchesAddressSet(edgeRec, effectiveTouchedAddresses)
            ) {
              continue;
            }
            if (this.simRejectCache.hasPool(edgeRec.tokenEdge)) {
              skippedByPool = true;
              break;
            }
          }
          if (skippedByPool) {
            rejectCacheSkippedPools++;
            enumFilterReasons.set(candIdx, "reject_cache_pool");
            continue;
          }

          // 2. Level 1: Drop single-overlay static-base cycles whose quote rate <= failed watermark in this block.
          if (prefixVictimCalls.length === 0 && ctx.victimSource !== "public-atomic") {
            const ovMatch = extractSingleOverlayBasePath({
              edgeIds: cand.edgeIds,
              prefixLen: prefixVictimCalls.length,
              overlayQuotes: mergedQuoteMap,
              stateDiffAddresses,
              impactedInstances: effectiveTouchedInstances,
              ...(bucketCfg.feeRecipient ? { feeRecipient: bucketCfg.feeRecipient } : {}),
              getEdge: (id) => this.opts.graph.getEdge(id),
            });
            if (
              ovMatch &&
              this.simRejectCache.isOverlayBasePathWatermarked({
                headHash: headHashLower,
                basePathKey: ovMatch.basePathKey,
                overlayEdgeId: ovMatch.overlayEdgeId,
                overlayAmountOut: ovMatch.overlayAmountOut,
                overlayAmountIn: ovMatch.overlayAmountIn,
              })
            ) {
              rejectCacheSkippedOverlayWatermark++;
              enumFilterReasons.set(candIdx, "reject_cache_overlay_watermark");
              continue;
            }
          }

          // 3. Ephemeral + persistent route reject check for non-stateDiff / non-public-atomic / non-impacted candidates.
          if (ctx.victimSource !== "public-atomic" && !bucketHasStateDiff) {
            const touchesImpacted = cand.edgeIds.some((id) =>
              effectiveTouchedInstances.has(this.opts.graph.getEdge(id)?.instanceKey ?? id),
            );
            if (!touchesImpacted) {
              const candRouteId = cand.edgeIds.join("->");
              if (
                this.simRejectCache.hasEphemeralRoute(headHashLower, candRouteId) ||
                this.simRejectCache.has(candRouteId)
              ) {
                enumFilterReasons.set(candIdx, "reject_cache_route");
                continue;
              }
            }
          }

          distinctPoolCandidates.push(cand);
        }
        const estimateCycleCapacityWeth = (cand: BackrunOverlayCycleCandidate): bigint => {
          let bottleneck = 0n;
          let minPositiveScore = 0;
          for (const eid of cand.edgeIds) {
            const edgeRec = this.opts.graph.getEdge(eid);
            const q = mergedQuoteMap.get(eid) ?? this.opts.graph.getQuote(eid);
            if (!edgeRec || !q || q.amountIn <= 0n) continue;
            const inWeth =
              edgeRec.tokenIn.toLowerCase() === WETH_LOWER
                ? q.amountIn
                : (this.opts.graph.valueTokenInWeth(edgeRec.tokenIn, q.amountIn) ?? 0n);
            if (inWeth <= 0n) continue;
            if (bottleneck === 0n || inWeth < bottleneck) {
              bottleneck = inWeth;
            }
            const score = edgeRec.tokenEdge?.score;
            if (typeof score === "number" && Number.isFinite(score) && score > 0) {
              if (minPositiveScore === 0 || score < minPositiveScore) {
                minPositiveScore = score;
              }
            }
          }
          if (bottleneck <= 0n) return 0n;
          // Startup/R2 probes use uniform 0.02 WETH sizing; incorporate catalog liquidity/activity score
          // so deep public pools (UniV3/UniV4/Curve) strictly outrank thin dust pools in depth scoring.
          const depthMultiplier =
            minPositiveScore > 0 ? BigInt(Math.max(1, Math.min(100_000, Math.trunc(minPositiveScore)))) : 1n;
          return bottleneck * depthMultiplier;
        };
        const bucketDisabledSet = bucketCfg.disabledIds ? new Set<string>(bucketCfg.disabledIds) : undefined;
        const incumbentEdges =
          bucketCfg.incumbentRouteEdgeIds && bucketCfg.incumbentRouteEdgeIds.length >= 2
            ? bucketCfg.incumbentRouteEdgeIds
            : undefined;
        const incumbentRouteKey = incumbentEdges ? canonicalCycleRouteKey(incumbentEdges) : undefined;
        let incumbentExplicitlyInvalidated = false;
        if (incumbentEdges && incumbentRouteKey !== undefined) {
          let canSynthesize = true;
          let prodNum = 1n;
          let prodDen = 1n;
          for (const eid of incumbentEdges) {
            const edgeRec = this.opts.graph.getEdge(eid);
            if (!edgeRec || bucketDisabledSet?.has(eid)) {
              incumbentExplicitlyInvalidated = true;
              canSynthesize = false;
              break;
            }
            if (
              !mergedQuoteMap.has(eid) &&
              !effectiveTouchedInstances.has(edgeRec.instanceKey) &&
              !effectiveTouchedInstances.has(eid) &&
              !edgeTouchesAddressSet(edgeRec, effectiveTouchedAddresses) &&
              this.simRejectCache.hasPool(edgeRec.tokenEdge)
            ) {
              incumbentExplicitlyInvalidated = true;
              canSynthesize = false;
              break;
            }
            const q = mergedQuoteMap.get(eid) ?? this.opts.graph.getQuote(eid);
            if (!q || q.amountIn <= 0n || q.amountOut <= 0n) {
              canSynthesize = false;
              break;
            }
            prodNum *= q.amountOut;
            prodDen *= q.amountIn;
          }
          const alreadyInDistinct = distinctPoolCandidates.some(
            (c) => canonicalCycleRouteKey(c.edgeIds) === incumbentRouteKey,
          );
          if (canSynthesize && !alreadyInDistinct && prodDen > 0n) {
            const spotBps = Number(((prodNum - prodDen) * 10_000n) / prodDen);
            distinctPoolCandidates.unshift({
              edgeIds: [...incumbentEdges],
              spreadNum: prodNum,
              spreadDen: prodDen,
              hops: incumbentEdges.length,
              spreadBps: Number.isFinite(spotBps) && spotBps > 0 ? spotBps : 1,
            });
          }
        }
        const distinctCycles: BackrunOverlayCycleCandidate[] = selectShortProtectedR3aCycles(
          distinctPoolCandidates,
          bucketCfg.maxCycles,
          {
            getCycleCapacityWeth: estimateCycleCapacityWeth,
            ...(incumbentRouteKey !== undefined
              ? { incumbentRouteKeys: new Set<string>([incumbentRouteKey]) }
              : {}),
          },
        );
        if (!bucketCfg.requirePassiveEdge) {
          const selectedSet = new Set<BackrunOverlayCycleCandidate>(distinctCycles);
          for (let candIdx = 0; candIdx < enumRes.candidates.length; candIdx++) {
            const cand = enumRes.candidates[candIdx]!;
            if (!selectedSet.has(cand) && !enumFilterReasons.has(candIdx)) {
              enumFilterReasons.set(candIdx, "seat_cap");
            }
          }
          primaryEnumCandidateFacts = buildEnumCandidateFacts(
            enumRes.candidates,
            enumFilterReasons,
            selectedSet,
          );
        }

        const r3aStart = performance.now();
        const coarseTrials: SolverTrial[] = [];
        const solverSearchInput = {
          coarseGridWeth: this.coarseGridWeth,
          maxBatchItems: SOLVER_BATCH_MAX_ITEMS_PER_CALL,
        };
        const solverSearch = this.opts.openSolverSearchSession
          ? this.opts.openSolverSearchSession(solverSearchInput)
          : createSolverSearchSession(solverSearchInput);
        let cyclesTested = 0;
        const simCompileStart = compiler.simulator?.getCompileTelemetryCounters?.();
        let localPerCycleFallbacks = 0;
        let localBatchFallbacks = 0;
        let localTemplateExtraReuses = 0;
        let r3aCoarseDispatched = false;
        const recordPrimaryCompilationMetrics = (): void => {
          if (bucketCfg.requirePassiveEdge) return;
          const simCompileEnd = compiler.simulator?.getCompileTelemetryCounters?.();
          const actualCompiles =
            simCompileStart && simCompileEnd
              ? Math.max(0, simCompileEnd.actualCompiles - simCompileStart.actualCompiles)
              : coarseTrials.length;
          const templateReuses =
            simCompileStart && simCompileEnd
              ? Math.max(
                  0,
                  simCompileEnd.seededTemplateReuses -
                    simCompileStart.seededTemplateReuses +
                    (simCompileEnd.parametricTemplateCacheHits -
                      simCompileStart.parametricTemplateCacheHits),
                ) + localTemplateExtraReuses
              : localTemplateExtraReuses;
          primaryCompilationMetrics = {
            actualCompiles,
            templateReuses,
            batchFallbacks: localBatchFallbacks,
            perCycleFallbacks: localPerCycleFallbacks,
          };
        };
        const cycleMetaMap = new Map<
          number,
          {
            readonly routeId: string;
            readonly edgeIds: readonly string[];
            readonly flashToken: string;
            readonly profitToken: string;
            readonly plannedAmounts: readonly bigint[];
          }
        >();
        const populateUnfinishedPrimaryCycleFacts = (inFlight: boolean, reason: string): void => {
          if (bucketCfg.requirePassiveEdge || distinctCycles.length === 0) return;
          recordPrimaryCompilationMetrics();
          const existingByIndex = new Map<number, BackrunCycleExecutionFact>();
          for (const fact of primaryCycleExecutionFacts) {
            existingByIndex.set(fact.cycleIndex, fact);
          }
          if (existingByIndex.size >= distinctCycles.length) return;
          const merged: BackrunCycleExecutionFact[] = [];
          for (let cIdx = 0; cIdx < distinctCycles.length; cIdx++) {
            const existing = existingByIndex.get(cIdx);
            if (existing) {
              merged.push(existing);
              continue;
            }
            const cand = distinctCycles[cIdx]!;
            const meta = cycleMetaMap.get(cIdx);
            const routeId = meta?.routeId ?? cand.edgeIds.join("->");
            const edgeIds = meta?.edgeIds ?? cand.edgeIds;
            const flashToken =
              meta?.flashToken ?? this.opts.graph.getEdge(edgeIds[0]!)?.tokenIn ?? ADDR.WETH;
            const profitToken = meta?.profitToken ?? flashToken;
            const plannedAmounts =
              meta?.plannedAmounts ??
              solverSearch
                .buildCoarseSchedule({
                  cycleIndex: cIdx,
                  flashToken,
                  maxFlashAmount: 0n,
                  convertWethToToken: (amount) => this.opts.graph.wethToTokenAmount(flashToken, amount) ?? 0n,
                  valueTokenInWeth: (amountRaw) => this.opts.graph.valueTokenInWeth(flashToken, amountRaw),
                })
                .map((g) => g.amountInRaw);
            const tierStatus: BackrunAmountExecutionStatus =
              inFlight && meta !== undefined ? "unknown" : "not_run";
            const tierReason = inFlight && meta !== undefined ? reason : "deadline_expired";
            merged.push({
              cycleIndex: cIdx,
              routeId,
              edgeIds,
              flashToken,
              profitToken,
              mode: "not_run",
              amounts: plannedAmounts.map((amt) => ({
                amountInRaw: amt,
                status: tierStatus,
                phase: "coarse" as const,
                reason: tierReason,
              })),
            });
          }
          primaryCycleExecutionFacts = merged;
        };

        let bucketStage: "r3a" | "r3b" = "r3a";
        let r3aElapsedMs: number | undefined;
        let r3bStartMs: number | undefined;
        try {
          // Checkpoint (b1): hard abort before R3a prepareEdges.
          if (isBucketExpired()) {
            populateUnfinishedPrimaryCycleFacts(false, "deadline_expired");
            return makeExpiredResult(enumRes, distinctCycles, {
              rejectCacheSkippedPools,
              rejectCacheSkippedOverlayWatermark,
              round3aMs: performance.now() - r3aStart,
            });
          }
          if (compiler.prepareEdges && distinctCycles.length > 0) {
            const allCycleEdges = new Set<string>();
            for (const c of distinctCycles) {
              for (const eid of c.edgeIds) allCycleEdges.add(eid);
            }
            const prepStart = performance.now();
            await compiler.prepareEdges([...allCycleEdges], bucketCfg.solverSignal);
            if (!bucketCfg.requirePassiveEdge) {
              round3aPrepareMs = performance.now() - prepStart;
            }
            // Checkpoint (b2): hard abort immediately after R3a prepareEdges.
            if (isBucketExpired()) {
              populateUnfinishedPrimaryCycleFacts(false, "deadline_expired");
              return makeExpiredResult(enumRes, distinctCycles, {
                rejectCacheSkippedPools,
                rejectCacheSkippedOverlayWatermark,
                round3aMs: performance.now() - r3aStart,
              });
            }
          }

          const buildStart = performance.now();
          for (let cIdx = 0; cIdx < distinctCycles.length; cIdx++) {
            // Checkpoint (c): hard abort before building each candidate cycle's coarse plans.
            if (isBucketExpired()) {
              if (!bucketCfg.requirePassiveEdge) {
                round3aBuildMs = performance.now() - buildStart;
              }
              populateUnfinishedPrimaryCycleFacts(false, "deadline_expired");
              return makeExpiredResult(enumRes, distinctCycles, {
                cyclesTested,
                rejectCacheSkippedPools,
                rejectCacheSkippedOverlayWatermark,
                round3aMs: performance.now() - r3aStart,
              });
            }
            const candidateCycle = distinctCycles[cIdx]!;
            const rotations = compiler.resolveCycleFlashRotations
              ? compiler.resolveCycleFlashRotations(candidateCycle.edgeIds, 2, mergedQuoteMap)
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
              effectiveTouchedInstances.has(this.opts.graph.getEdge(id)?.instanceKey ?? id),
            );
            if (
              ctx.victimSource !== "public-atomic" &&
              !bucketHasStateDiff &&
              !touchesImpactedPool &&
              (this.simRejectCache.hasEphemeralRoute(headHashLower, routeId) || this.simRejectCache.has(routeId))
            ) {
              continue;
            }

            const grid = solverSearch.buildCoarseSchedule({
              cycleIndex: cIdx,
              flashToken,
              maxFlashAmount: primaryRot.maxFlashAmount,
              convertWethToToken: (amount) => this.opts.graph.wethToTokenAmount(flashToken, amount) ?? 0n,
              valueTokenInWeth: (amountRaw) => this.opts.graph.valueTokenInWeth(flashToken, amountRaw),
            });
            const knownMaxFlash = primaryRot.maxFlashAmount > 0n ? primaryRot.maxFlashAmount : undefined;
            const knownMaxFlashWeth = primaryRot.maxFlashAmountWeth > 0n ? primaryRot.maxFlashAmountWeth : undefined;
            // Reuse `compileCycleExecutionBatch` across all grid amounts so funding-source, capacity,
            // and execution-variant grouping is 100% preserved per tier (amounts crossing a funding
            // cap split into their own group instead of assuming a single 2-seed template fits all).
            const cycleTrials: SolverTrial[] = [];
            if (grid.length > 0) {
              if (compiler.compileCycleExecutionBatch && Boolean(compiler.resolveCycleFlashRotations)) {
                const compiledBatch = compiler.compileCycleExecutionBatch({
                  edgeIds: cycleEdgeIds,
                  amounts: grid.map(({ amountInRaw, effectiveWethAmount }) => ({
                    amountInWeth: effectiveWethAmount,
                    amountIn: amountInRaw,
                  })),
                  sourceBlock: head.number,
                  sourceBlockHash: head.hash,
                  ...(knownMaxFlash !== undefined ? { knownMaxFlashAmount: knownMaxFlash } : {}),
                  ...(knownMaxFlashWeth !== undefined ? { knownMaxFlashAmountWeth: knownMaxFlashWeth } : {}),
                  quoteOverrides: mergedQuoteMap,
                });
                const compiledAmounts = new Set<bigint>();
                for (const compiled of compiledBatch) {
                  compiledAmounts.add(compiled.amountIn);
                  const item = compiler.simulator
                    ? undefined
                    : (buildSolverBatchItem(compiled.profitToken, compiled.executeCalldataHex) ?? undefined);
                  if (!compiler.simulator && !item) continue;
                  cycleTrials.push({
                    cycleIndex: cIdx,
                    routeId,
                    edgeIds: compiled.rotatedEdgeIds ?? cycleEdgeIds,
                    flashToken,
                    profitToken: compiled.profitToken,
                    ...(compiled.tailConversionEdgeId !== undefined
                      ? { tailConversionEdgeId: compiled.tailConversionEdgeId }
                      : {}),
                    amountInRaw: compiled.amountIn,
                    amountInWeth: compiled.amountInWeth,
                    seedAmountRaw: 0n,
                    maxFlashAmount: compiled.maxFlashAmount ?? primaryRot.maxFlashAmount,
                    executeCalldataHex: compiled.executeCalldataHex,
                    ...(compiled.plan ? { plan: compiled.plan } : {}),
                    ...(item ? { item } : {}),
                  });
                }
                // Defense-in-depth (P0-07): if any grid amount within `maxFlashAmount` was omitted by
                // `compileCycleExecutionBatch`, fall back ONLY for those missing amounts without
                // re-compiling the rest of the batch.
                if (compiledBatch.length < grid.length) {
                  const maxAllowed = primaryRot.maxFlashAmount;
                  for (const { amountInRaw, effectiveWethAmount: effectiveWethAmt } of grid) {
                    if (compiledAmounts.has(amountInRaw)) continue;
                    if (amountInRaw <= 0n || (maxAllowed > 0n && amountInRaw > maxAllowed)) continue;
                    const singleCompiled = compiler.compileCycleExecution({
                      edgeIds: cycleEdgeIds,
                      amountInWeth: effectiveWethAmt,
                      amountIn: amountInRaw,
                      sourceBlock: head.number,
                      sourceBlockHash: head.hash,
                      alreadyRotated: true,
                      ...(knownMaxFlash !== undefined ? { knownMaxFlashAmount: knownMaxFlash } : {}),
                      ...(knownMaxFlashWeth !== undefined ? { knownMaxFlashAmountWeth: knownMaxFlashWeth } : {}),
                      quoteOverrides: mergedQuoteMap,
                    });
                    if (!singleCompiled) continue;
                    const item = compiler.simulator
                      ? undefined
                      : (buildSolverBatchItem(singleCompiled.profitToken, singleCompiled.executeCalldataHex) ?? undefined);
                    if (!compiler.simulator && !item) continue;
                    cycleTrials.push({
                      cycleIndex: cIdx,
                      routeId,
                      edgeIds: singleCompiled.rotatedEdgeIds ?? cycleEdgeIds,
                      flashToken,
                      profitToken: singleCompiled.profitToken,
                      ...(singleCompiled.tailConversionEdgeId !== undefined
                        ? { tailConversionEdgeId: singleCompiled.tailConversionEdgeId }
                        : {}),
                      amountInRaw,
                      amountInWeth: effectiveWethAmt,
                      seedAmountRaw: 0n,
                      maxFlashAmount: singleCompiled.maxFlashAmount ?? primaryRot.maxFlashAmount,
                      executeCalldataHex: singleCompiled.executeCalldataHex,
                      ...(singleCompiled.plan ? { plan: singleCompiled.plan } : {}),
                      ...(item ? { item } : {}),
                    });
                  }
                  cycleTrials.sort((a, b) =>
                    a.amountInRaw < b.amountInRaw ? -1 : a.amountInRaw > b.amountInRaw ? 1 : 0,
                  );
                }
              } else {
                for (const { amountInRaw, effectiveWethAmount: effectiveWethAmt } of grid) {
                  const compiled = compiler.compileCycleExecution({
                    edgeIds: cycleEdgeIds,
                    amountInWeth: effectiveWethAmt,
                    amountIn: amountInRaw,
                    sourceBlock: head.number,
                    sourceBlockHash: head.hash,
                    alreadyRotated: Boolean(compiler.resolveCycleFlashRotations),
                    ...(knownMaxFlash !== undefined ? { knownMaxFlashAmount: knownMaxFlash } : {}),
                    ...(knownMaxFlashWeth !== undefined ? { knownMaxFlashAmountWeth: knownMaxFlashWeth } : {}),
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
                    flashToken,
                    profitToken: compiled.profitToken,
                    ...(compiled.tailConversionEdgeId !== undefined
                      ? { tailConversionEdgeId: compiled.tailConversionEdgeId }
                      : {}),
                    amountInRaw,
                    amountInWeth: effectiveWethAmt,
                    seedAmountRaw: 0n,
                    maxFlashAmount: compiled.maxFlashAmount ?? primaryRot.maxFlashAmount,
                    executeCalldataHex: compiled.executeCalldataHex,
                    ...(compiled.plan ? { plan: compiled.plan } : {}),
                    ...(item ? { item } : {}),
                  });
                }
              }
            }

            if (cycleTrials.length > 0) {
              cyclesTested++;
              const { seedAmountRaw: seedRaw, sortedRawAmounts } = solverSearch.recordEvaluatedCoarseGrid(
                cIdx,
                cycleTrials.map((t) => t.amountInRaw),
              );
              cycleMetaMap.set(cIdx, {
                routeId,
                edgeIds: cycleTrials[0]!.edgeIds,
                flashToken,
                profitToken: cycleTrials[0]!.profitToken,
                plannedAmounts: sortedRawAmounts,
              });
              for (const ct of cycleTrials) {
                coarseTrials.push({ ...ct, seedAmountRaw: seedRaw });
              }
            }
          }
          if (!bucketCfg.requirePassiveEdge) {
            round3aBuildMs = performance.now() - buildStart;
          }

          if (!bucketCfg.requirePassiveEdge) {
            coarseAmountsByCycle = distinctCycles.map((_, i) => solverSearch.getEvaluatedCoarseGrid(i)?.length ?? 0);
          }
          if (coarseTrials.length === 0) {
            populateUnfinishedPrimaryCycleFacts(false, "compile_empty");
            return {
              outcome: "no_profitable_amount",
              enumRes,
              distinctCycles,
              diagnostics: {
                cyclesTested,
                trialsSimulated: 0,
                bestGrossWeth: 0n,
                bestGasUsed: 0n,
                ...(rejectCacheSkippedPools > 0 ? { rejectCacheSkippedPools } : {}),
                ...(rejectCacheSkippedOverlayWatermark > 0 ? { rejectCacheSkippedOverlayWatermark } : {}),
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
            readonly simulatedTrialCount: number;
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
              simForRejectCache?: EthSimulateV1SimulationResult,
              explicitPreRefundInnerGasUsed?: bigint,
              skipRejectFeedback = false,
              explicitSeedAmountRaw?: bigint,
            ) => {
              const effectiveSeedRaw = explicitSeedAmountRaw ?? trial.seedAmountRaw;
              if (
                !skipRejectFeedback &&
                effectiveSeedRaw > 0n &&
                trial.amountInRaw === effectiveSeedRaw &&
                grossRaw <= 0n
              ) {
                const seedAmountInput: PRevertAmount = {
                  amount: trial.amountInRaw,
                  p: effectiveSeedRaw,
                };
                const isAuthenticRevert =
                  simForRejectCache !== undefined && isPRevert(simForRejectCache, seedAmountInput);
                const isAuthenticNonPositive =
                  !isAuthenticRevert &&
                  (isAuthenticEvmSeedFailure(simForRejectCache, seedAmountInput) ||
                    (simForRejectCache === undefined && preBalance !== undefined));

                // Block-scoped ephemeral route reject for non-stateDiff / non-public-atomic / non-impacted cycles.
                if (
                  isAuthenticRevert &&
                  !bucketHasStateDiff &&
                  ctx.victimSource !== "public-atomic"
                ) {
                  const touchesVictim = trial.edgeIds.some((id) =>
                    effectiveTouchedInstances.has(this.opts.graph.getEdge(id)?.instanceKey ?? id),
                  );
                  if (!touchesVictim) {
                    this.simRejectCache.recordEphemeralRoute(
                      headHashLower,
                      trial.routeId,
                      simForRejectCache!,
                      seedAmountInput,
                    );
                  }
                }

                // Level 1: Single-overlay static-base exact rational rate watermark (prefixLen === 0).
                // Requires tailConversionEdgeId === undefined, active head match, and overlay quote scale >= seed p.
                // Executed gross <= 0n promotes cross-overlay immediately (1-strike); unattributed reverts use 2-strike corroboration.
                if (
                  (isAuthenticRevert || isAuthenticNonPositive) &&
                  prefixVictimCalls.length === 0 &&
                  ctx.victimSource !== "public-atomic" &&
                  headHashLower === this.lastRejectCacheHash &&
                  trial.tailConversionEdgeId === undefined
                ) {
                  const ovMatch = extractSingleOverlayBasePath({
                    edgeIds: trial.edgeIds,
                    prefixLen: prefixVictimCalls.length,
                    overlayQuotes: mergedQuoteMap,
                    stateDiffAddresses,
                    impactedInstances: effectiveTouchedInstances,
                    ...(bucketCfg.feeRecipient ? { feeRecipient: bucketCfg.feeRecipient } : {}),
                    getEdge: (id) => this.opts.graph.getEdge(id),
                  });
                  if (ovMatch) {
                    const ovEdgeRec = this.opts.graph.getEdge(ovMatch.overlayEdgeId);
                    const flashTokLower = (trial.flashToken ?? trial.profitToken).toLowerCase();
                    const overlayCoversSeed =
                      ovEdgeRec !== undefined &&
                      (ovEdgeRec.tokenIn === flashTokLower
                        ? ovMatch.overlayAmountIn >= trial.amountInRaw
                        : trial.amountInWeth > 0n &&
                          (ovEdgeRec.tokenIn === WETH_LOWER
                            ? ovMatch.overlayAmountIn
                            : (this.opts.graph.valueTokenInWeth(ovEdgeRec.tokenIn, ovMatch.overlayAmountIn) ?? 0n)) >=
                            trial.amountInWeth);
                    if (overlayCoversSeed) {
                      this.simRejectCache.recordOverlayBasePathFailure({
                        headHash: headHashLower,
                        basePathKey: ovMatch.basePathKey,
                        overlayEdgeId: ovMatch.overlayEdgeId,
                        overlayAmountOut: ovMatch.overlayAmountOut,
                        overlayAmountIn: ovMatch.overlayAmountIn,
                        unattributedRevert: isAuthenticRevert,
                      });
                    }
                  }
                }

                // Level 2: Authenticated unique hop attribution -> persistent `revertedPools`
                // ONLY on canonical prefixLen === 0 authentic `TRANSACTION_REVERTED` reverts with
                // verified `DirectRevertEvidence` uniquely attributed to an untouched static base hop
                // with ZERO upstream dynamic/overlay/stateDiff-touched hops and matching active head.
                // Fast-skip BEFORE touching `simForRejectCache?.revertEvidence` (which triggers lazy
                // executionInput construction) whenever hop 0 is itself dynamic/overlay/stateDiff-touched,
                // because every hop would then have an upstream dynamic hop and could never be attributed.
                const hop0Id = trial.edgeIds[0];
                const hop0Rec = hop0Id !== undefined ? this.opts.graph.getEdge(hop0Id) : undefined;
                const hop0IsDynamic =
                  hop0Id !== undefined &&
                  (mergedQuoteMap.has(hop0Id) ||
                    (hop0Rec !== undefined &&
                      (effectiveTouchedInstances.has(hop0Rec.instanceKey) ||
                        effectiveTouchedInstances.has(hop0Id) ||
                        edgeTouchesAddressSet(hop0Rec, stateDiffAddresses))));
                if (
                  isAuthenticRevert &&
                  !hop0IsDynamic &&
                  prefixVictimCalls.length === 0 &&
                  headHashLower === this.lastRejectCacheHash &&
                  process.env.SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER !== "0" &&
                  trial.plan !== undefined &&
                  simForRejectCache?.revertEvidence !== undefined
                ) {
                  const saved = simForRejectCache.revertEvidence;
                  if (
                    saved.executionInput.source.number === simSource.number &&
                    saved.executionInput.source.hash.toLowerCase() === simSource.hash.toLowerCase() &&
                    saved.executionInput.source.generation === simSource.generation &&
                    saved.executionInput.calldata.toLowerCase() === simForRejectCache.calldata.toLowerCase()
                  ) {
                    const resolvedRecs: BackrunEdgeRecord[] = [];
                    let allResolved = true;
                    for (const eid of trial.edgeIds) {
                      const rec = this.opts.graph.getEdge(eid);
                      if (!rec) {
                        allResolved = false;
                        break;
                      }
                      resolvedRecs.push(rec);
                    }
                    if (allResolved && resolvedRecs.length === trial.edgeIds.length) {
                      const attr = directRevertedRuntimeHop(
                        trial.plan,
                        resolvedRecs.map((r) => r.tokenEdge),
                        saved,
                      );
                      if (attr !== null && attr.hopIndex >= 0 && attr.hopIndex < resolvedRecs.length) {
                        const failedEdgeId = trial.edgeIds[attr.hopIndex]!;
                        const failedRec = resolvedRecs[attr.hopIndex]!;
                        let hasUpstreamDynamicHop = false;
                        for (let idx = 0; idx < attr.hopIndex; idx++) {
                          const upId = trial.edgeIds[idx]!;
                          const upRec = resolvedRecs[idx]!;
                          if (
                            mergedQuoteMap.has(upId) ||
                            effectiveTouchedInstances.has(upRec.instanceKey) ||
                            effectiveTouchedInstances.has(upId) ||
                            edgeTouchesAddressSet(upRec, stateDiffAddresses)
                          ) {
                            hasUpstreamDynamicHop = true;
                            break;
                          }
                        }
                        const sharesInstanceWithDynamic = resolvedRecs.some(
                          (r, idx) =>
                            r.instanceKey === failedRec.instanceKey &&
                            (mergedQuoteMap.has(trial.edgeIds[idx]!) ||
                              effectiveTouchedInstances.has(r.instanceKey) ||
                              effectiveTouchedInstances.has(trial.edgeIds[idx]!) ||
                              edgeTouchesAddressSet(r, stateDiffAddresses)),
                        );
                        if (
                          !hasUpstreamDynamicHop &&
                          !mergedQuoteMap.has(failedEdgeId) &&
                          !effectiveTouchedInstances.has(failedRec.instanceKey) &&
                          !effectiveTouchedInstances.has(failedEdgeId) &&
                          !edgeTouchesAddressSet(failedRec, stateDiffAddresses) &&
                          !sharesInstanceWithDynamic
                        ) {
                          this.simRejectCache.recordPool(
                            failedRec.tokenEdge,
                            simForRejectCache,
                            seedAmountInput,
                          );
                        }
                      }
                    }
                  }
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
              const sweepGas = minimumPaymentGasOverhead("coinbase-transfer", trial.profitToken);
              const gasLowerBound = minPostRefundGasUnits(gasUsed) + sweepGas;
              const estNet = grossWeth - gasLowerBound * nextBaseFee;
              const preRefundInnerGasUsed =
                explicitPreRefundInnerGasUsed ?? getPreRefundInnerGasUsed(simForRejectCache);
              winners.push({
                trial,
                grossProfitRaw: grossRaw,
                grossProfitWeth: grossWeth,
                ...(preBalance !== undefined ? { preProfitTokenBalance: preBalance } : {}),
                ...(preRefundInnerGasUsed !== undefined && preRefundInnerGasUsed > 0n
                  ? { preRefundInnerGasUsed }
                  : {}),
                gasUsed,
                estNetWei: estNet,
                ...(simForRejectCache ? { simResult: simForRejectCache } : {}),
              });
            };

            const hasSimulatorParametric = Boolean(
              compiler.simulator &&
                trials === coarseTrials &&
                typeof compiler.simulator.simulateParametricCycles === "function",
            );
            const trialExecutionVariantInfo = (t: SolverTrial): { readonly key: string; readonly isV4: boolean } => {
              const root = t.plan?.root;
              const isV4 = isBotVmV4CompactDynamicScript(t.executeCalldataHex);
              return {
                isV4,
                key: [
                  isV4 ? "v4" : "legacy",
                  root?.adapterId ?? "",
                  (root?.target ?? "").toLowerCase(),
                  t.profitToken.toLowerCase(),
                  t.tailConversionEdgeId ?? "",
                  t.plan?.templateName ?? "",
                  t.executeCalldataHex.length,
                ].join("|"),
              };
            };

            // Checkpoint (d): hard abort right before dispatching simulateParametricCycles / simulateBatch / RPC.
            if (control.signal.aborted || Date.now() >= control.deadlineAtMs) {
              throw new Error("solver trial deadline aborted");
            }

            let simulatedTrialCount = trials.length;

            // Per-cycle & per-funding-variant split:
            // Eliminates the all-or-nothing `trials.every(...)` cliff so 1 special/non-parametric
            // route (or 1 amount crossing a funding cap into a different flashloan adapter) NEVER
            // forces parametric routes to fall back or re-compile. Both lanes run concurrently and
            // merge back in exact original candidate order.
            const cycleOrder: number[] = [];
            const groupsByCycle = new Map<number, SolverTrial[]>();
            for (const t of trials) {
              let g = groupsByCycle.get(t.cycleIndex);
              if (!g) {
                g = [];
                groupsByCycle.set(t.cycleIndex, g);
                cycleOrder.push(t.cycleIndex);
              }
              g.push(t);
            }

            interface ParametricSubRequestEntry {
              readonly cycleIndex: number;
              readonly reqIndex: number;
              readonly metaByAmount: ReadonlyMap<bigint, SolverTrial>;
              readonly first: SolverTrial;
            }
            const parametricReqs: ParametricCycleSimulationRequest<SolverTrial>[] = [];
            const parametricEntries: ParametricSubRequestEntry[] = [];
            const directTrials: SolverTrial[] = [];
            const cycleFundingGroupCount = new Map<number, number>();
            const cycleHasParametricGroup = new Map<number, boolean>();
            const cycleHasDirectGroup = new Map<number, boolean>();

            const canDirectBatch = Boolean(
              compiler.simulator && typeof compiler.simulator.simulateBatch === "function",
            );
            for (const cIdx of cycleOrder) {
              const groupTrials = groupsByCycle.get(cIdx)!;
              const variantMap = new Map<string, { readonly isV4: boolean; readonly trials: SolverTrial[] }>();
              for (const gt of groupTrials) {
                const { key: vk, isV4 } = trialExecutionVariantInfo(gt);
                let bucket = variantMap.get(vk);
                if (!bucket) {
                  bucket = { isV4, trials: [] };
                  variantMap.set(vk, bucket);
                }
                bucket.trials.push(gt);
              }
              const variantGroups = [...variantMap.values()].map((entry) => ({
                isV4: entry.isV4,
                trials: entry.trials
                  .slice()
                  .sort((a, b) => (a.amountInRaw < b.amountInRaw ? -1 : a.amountInRaw > b.amountInRaw ? 1 : 0)),
              }));
              cycleFundingGroupCount.set(cIdx, variantGroups.length);

              let hadParametric = false;
              let hadDirect = false;
              for (const vgEntry of variantGroups) {
                const vg = vgEntry.trials;
                const canVgUseParametric =
                  hasSimulatorParametric &&
                  vgEntry.isV4 &&
                  (variantGroups.length === 1 || vg.length >= 2 || !canDirectBatch) &&
                  vg.every((t) => t.plan !== undefined);
                if (canVgUseParametric) {
                  hadParametric = true;
                  const vgFirst = vg[0]!;
                  const vgMaxAmt = vg[vg.length - 1]!.amountInRaw;
                  const hasHigherVariant =
                    variantGroups.length > 1 &&
                    variantGroups.some((other) => other !== vgEntry && other.trials[0]!.amountInRaw > vgMaxAmt);
                  const vgMaxAmountIn = hasHigherVariant ? vgMaxAmt : vgFirst.maxFlashAmount;
                  const metaByAmount = new Map<bigint, SolverTrial>();
                  for (const gt of vg) {
                    if (!metaByAmount.has(gt.amountInRaw)) metaByAmount.set(gt.amountInRaw, gt);
                  }
                  const reqIndex = parametricReqs.length;
                  parametricEntries.push({ cycleIndex: cIdx, reqIndex, metaByAmount, first: vgFirst });
                  parametricReqs.push({
                    profitToken: vgFirst.profitToken,
                    maxAmountIn: vgMaxAmountIn,
                    fineCount: this.enableWave2Refine ? SOLVER_BATCH_MAX_ITEMS_PER_CALL : 0,
                    coarsePlans: vg.map((gt) => gt.plan!),
                    coarseMetaByAmount: metaByAmount,
                    materializePlanAtAmount: (amtRaw) => {
                      const existing = metaByAmount.get(amtRaw);
                      if (existing?.plan) return { plan: existing.plan, meta: existing };
                      const borrowTok = vgFirst.flashToken ?? vgFirst.profitToken;
                      const amtWeth =
                        borrowTok.toLowerCase() === WETH_LOWER
                          ? amtRaw
                          : (this.opts.graph.valueTokenInWeth(borrowTok, amtRaw) ?? vgFirst.amountInWeth);
                      const compiled = compiler.compileCycleExecution({
                        edgeIds: vgFirst.edgeIds,
                        amountInWeth: amtWeth,
                        amountIn: amtRaw,
                        sourceBlock: head.number,
                        sourceBlockHash: head.hash,
                        alreadyRotated: true,
                        ...(vgMaxAmountIn > 0n ? { knownMaxFlashAmount: vgMaxAmountIn } : {}),
                        quoteOverrides: mergedQuoteMap,
                      });
                      if (!compiled?.plan) return null;
                      const refTrial: SolverTrial = {
                        cycleIndex: vgFirst.cycleIndex,
                        routeId: vgFirst.routeId,
                        edgeIds: compiled.rotatedEdgeIds ?? vgFirst.edgeIds,
                        ...(vgFirst.flashToken !== undefined ? { flashToken: vgFirst.flashToken } : {}),
                        profitToken: compiled.profitToken,
                        ...(compiled.tailConversionEdgeId !== undefined
                          ? { tailConversionEdgeId: compiled.tailConversionEdgeId }
                          : {}),
                        amountInRaw: amtRaw,
                        amountInWeth: amtWeth,
                        seedAmountRaw: vgFirst.seedAmountRaw,
                        maxFlashAmount: compiled.maxFlashAmount ?? vgFirst.maxFlashAmount,
                        executeCalldataHex: compiled.executeCalldataHex,
                        plan: compiled.plan,
                      };
                      return { plan: compiled.plan, meta: refTrial };
                    },
                  });
                } else {
                  hadDirect = true;
                  for (const gt of vg) directTrials.push(gt);
                }
              }
              cycleHasParametricGroup.set(cIdx, hadParametric);
              cycleHasDirectGroup.set(cIdx, hadDirect);
              if (hasSimulatorParametric && !hadParametric && hadDirect) {
                localPerCycleFallbacks++;
              }
            }

            if (parametricReqs.length > 0) {
              const directCanUseSharedBatch = Boolean(
                directTrials.length > 0 && canDirectBatch && directTrials.every((t) => t.plan !== undefined),
              );
              const runDirectLane = async (): Promise<readonly EthSimulateV1SimulationResult[] | null> => {
                if (directTrials.length === 0) return [];
                if (directCanUseSharedBatch) {
                  return compiler.simulator!.simulateBatch(
                    directTrials.map((t) => t.plan!),
                    {
                      source: simSource,
                      header: simHeader,
                      captureAmountEvidence: true,
                      prefixCalls: ethPrefixCalls,
                      ...(bucketHasStateDiff ? { extraStateDiffOverrides: bucketCfg.extraStateDiff } : {}),
                      ...(bucketCfg.feeRecipient ? { blockFeeRecipient: bucketCfg.feeRecipient } : {}),
                      signal: control.signal,
                      deadlineAtMs: control.deadlineAtMs,
                      ...(!bucketCfg.requirePassiveEdge && trials === coarseTrials
                        ? {
                            onSimulationTiming: (timing) => {
                              if (timing.phase === "rpc") round3aMaxRpc = Math.max(round3aMaxRpc ?? 0, timing.wallMs);
                            },
                          }
                        : {}),
                    },
                  );
                }
                return null;
              };

              const [cycleOutcomes, directBatchResults] = await Promise.all([
                compiler.simulator!.simulateParametricCycles(parametricReqs, {
                  source: simSource,
                  header: simHeader,
                  captureAmountEvidence: true,
                  minNetProfitWei: this.minNetProfitWei,
                  prefixCalls: ethPrefixCalls,
                  ...(bucketHasStateDiff ? { extraStateDiffOverrides: bucketCfg.extraStateDiff } : {}),
                  ...(bucketCfg.feeRecipient ? { blockFeeRecipient: bucketCfg.feeRecipient } : {}),
                  signal: control.signal,
                  deadlineAtMs: control.deadlineAtMs,
                  ...(!bucketCfg.requirePassiveEdge
                    ? {
                        onSimulationTiming: (timing) => {
                          if (timing.phase === "rpc") round3aMaxRpc = Math.max(round3aMaxRpc ?? 0, timing.wallMs);
                        },
                        onParametricMetrics: (m) => {
                          round3aCompileMs = m.compileMs;
                          round3aTemplateMs = m.templateMs;
                          round3aRpcWaves = m.rpcWaves;
                          round3aRetryTail = m.retryTailCount;
                          round3aFallbackCount = m.upfrontFallbackCount + m.runtimeFallbackCount;
                          round3aRpcCriticalPathMs = m.rpcCriticalPathMs;
                          round3aDecodeMs = m.decodeMs;
                          if (m.localExecMs !== undefined) round3aLocalExecMs = m.localExecMs;
                          if (m.trialsRun !== undefined) round3aTrialsRun = m.trialsRun;
                          if (m.l2MdbxReads !== undefined) round3aL2Reads = m.l2MdbxReads;
                          localPerCycleFallbacks += m.upfrontFallbackCount + m.runtimeFallbackCount;
                          if (m.batchFallbacks !== undefined) localBatchFallbacks += m.batchFallbacks;
                        },
                      }
                    : {}),
                }),
                runDirectLane(),
              ]);

              // Index outcomes by cycleIndex to merge cleanly in exact original candidate order.
              const paramByCycle = new Map<
                number,
                Array<{
                  readonly entry: ParametricSubRequestEntry;
                  readonly out: (typeof cycleOutcomes)[number];
                }>
              >();
              simulatedTrialCount = 0;
              for (let c = 0; c < cycleOutcomes.length; c++) {
                const out = cycleOutcomes[c]!;
                const entry = parametricEntries[c]!;
                simulatedTrialCount += out.trialsRun;
                if (out.fineProbes.length > 0) {
                  localTemplateExtraReuses += out.fineProbes.length;
                }
                let list = paramByCycle.get(entry.cycleIndex);
                if (!list) {
                  list = [];
                  paramByCycle.set(entry.cycleIndex, list);
                }
                list.push({ entry, out });
              }

              const directByCycle = new Map<
                number,
                Array<{ readonly trial: SolverTrial; readonly res: EthSimulateV1SimulationResult }>
              >();
              if (directBatchResults && directBatchResults.length === directTrials.length) {
                simulatedTrialCount += directBatchResults.length;
                for (let i = 0; i < directTrials.length; i++) {
                  const dt = directTrials[i]!;
                  const dr = directBatchResults[i]!;
                  let list = directByCycle.get(dt.cycleIndex);
                  if (!list) {
                    list = [];
                    directByCycle.set(dt.cycleIndex, list);
                  }
                  list.push({ trial: dt, res: dr });
                }
              }

              const cycleFacts: BackrunCycleExecutionFact[] = [];
              for (const cIdx of cycleOrder) {
                const pList = paramByCycle.get(cIdx) ?? [];
                const dList = directByCycle.get(cIdx) ?? [];
                const cyclePositive =
                  pList.some(({ out }) => out.bestResult.success && out.bestResult.grossProfit > 0n) ||
                  dList.some(({ res }) => res.success && res.grossProfit > 0n);

                const amountFacts: BackrunCycleAmountFact[] = [];
                const toSignedGrossWeth = (profitToken: string, grossRaw: bigint): bigint | undefined => {
                  if (profitToken.toLowerCase() === WETH_LOWER) return grossRaw;
                  if (grossRaw === 0n) return 0n;
                  const absRaw = grossRaw < 0n ? -grossRaw : grossRaw;
                  const absWeth = this.opts.graph.valueTokenInWeth(profitToken, absRaw);
                  if (absWeth === null) return undefined;
                  return grossRaw < 0n ? -absWeth : absWeth;
                };
                const toEstNetWei = (profitToken: string, grossWeth: bigint, gasUsed: bigint): bigint => {
                  const sweepGas = minimumPaymentGasOverhead("coinbase-transfer", profitToken);
                  const gasLowerBound = minPostRefundGasUnits(gasUsed) + sweepGas;
                  return grossWeth - gasLowerBound * nextBaseFee;
                };

                for (const { entry, out } of pList) {
                  const skipCycleRejectFeedback = cyclePositive || out.trialsRun <= 0;
                  if (out.seedRevertResult) {
                    const seedTrial = entry.metaByAmount.get(out.seedAmount);
                    if (seedTrial) {
                      scoreSimOutcome(
                        seedTrial,
                        0n,
                        0n,
                        undefined,
                        out.seedRevertResult,
                        undefined,
                        skipCycleRejectFeedback,
                        out.seedAmount,
                      );
                    }
                  }
                  const winnerTrial = out.bestMeta ?? entry.metaByAmount.get(out.bestAmount);
                  if (
                    winnerTrial &&
                    !(out.seedRevertResult && !out.bestResult.success && winnerTrial.amountInRaw === out.seedAmount)
                  ) {
                    scoreSimOutcome(
                      winnerTrial,
                      out.bestResult.success ? out.bestResult.grossProfit : 0n,
                      out.bestResult.gasUsed,
                      out.bestResult.preProfitTokenBalance,
                      out.bestResult,
                      undefined,
                      skipCycleRejectFeedback,
                      out.seedAmount,
                    );
                  }
                  if (out.trialFacts) {
                    for (const tf of out.trialFacts) {
                      if (tf.status === "not_run" || tf.status === "unknown") {
                        amountFacts.push({
                          amountInRaw: tf.amountInRaw,
                          status: tf.status,
                          ...(tf.phase ? { phase: tf.phase } : {}),
                          ...(tf.reason ? { reason: tf.reason } : {}),
                        });
                      } else if (tf.status === "revert") {
                        amountFacts.push({
                          amountInRaw: tf.amountInRaw,
                          status: "revert",
                          ...(tf.gasUsed !== undefined ? { gasUsed: tf.gasUsed } : {}),
                          ...(tf.phase ? { phase: tf.phase } : {}),
                          ...(tf.reason ? { reason: tf.reason } : {}),
                        });
                      } else {
                        const grossWeth =
                          tf.grossProfitRaw !== undefined
                            ? toSignedGrossWeth(entry.first.profitToken, tf.grossProfitRaw)
                            : undefined;
                        const estNet =
                          grossWeth !== undefined && tf.gasUsed !== undefined && tf.gasUsed > 0n
                            ? toEstNetWei(entry.first.profitToken, grossWeth, tf.gasUsed)
                            : undefined;
                        amountFacts.push({
                          amountInRaw: tf.amountInRaw,
                          status: "ok",
                          ...(grossWeth !== undefined ? { grossProfitWeth: grossWeth } : {}),
                          ...(tf.gasUsed !== undefined ? { gasUsed: tf.gasUsed } : {}),
                          ...(estNet !== undefined ? { estNetWei: estNet } : {}),
                          ...(tf.phase ? { phase: tf.phase } : {}),
                        });
                      }
                    }
                  }
                }

                for (const { trial, res } of dList) {
                  scoreSimOutcome(
                    trial,
                    res.success ? res.grossProfit : 0n,
                    res.gasUsed,
                    res.preProfitTokenBalance,
                    res,
                    undefined,
                    cyclePositive,
                  );
                  const executedNonRevert =
                    res.success ||
                    (!res.failure && !res.revertReason && res.preProfitTokenBalance !== undefined);
                  if (executedNonRevert) {
                    const grossWeth = toSignedGrossWeth(trial.profitToken, res.grossProfit);
                    const estNet =
                      grossWeth !== undefined && res.gasUsed > 0n
                        ? toEstNetWei(trial.profitToken, grossWeth, res.gasUsed)
                        : undefined;
                    amountFacts.push({
                      amountInRaw: trial.amountInRaw,
                      status: "ok",
                      ...(grossWeth !== undefined ? { grossProfitWeth: grossWeth } : {}),
                      gasUsed: res.gasUsed,
                      ...(estNet !== undefined ? { estNetWei: estNet } : {}),
                      phase: "coarse",
                    });
                  } else {
                    amountFacts.push({
                      amountInRaw: trial.amountInRaw,
                      status: "revert",
                      gasUsed: res.gasUsed,
                      phase: "coarse",
                      reason: res.revertReason ?? (res.failure?.code !== undefined ? String(res.failure.code) : "revert"),
                    });
                  }
                }

                amountFacts.sort((a, b) =>
                  a.amountInRaw < b.amountInRaw ? -1 : a.amountInRaw > b.amountInRaw ? 1 : 0,
                );
                const meta = cycleMetaMap.get(cIdx);
                if (meta && trials === coarseTrials) {
                  const hadParam = cycleHasParametricGroup.get(cIdx) === true;
                  const hadFallbackParam = pList.some(
                    ({ out }) => out.executionMode === "upfront_fallback" || out.executionMode === "runtime_fallback",
                  );
                  cycleFacts.push({
                    cycleIndex: cIdx,
                    routeId: meta.routeId,
                    edgeIds: meta.edgeIds,
                    flashToken: meta.flashToken,
                    profitToken: meta.profitToken,
                    mode: !hadParam
                      ? "non_parametric_fallback"
                      : hadFallbackParam
                        ? "non_parametric_fallback"
                        : "parametric",
                    fundingGroupCount: cycleFundingGroupCount.get(cIdx) ?? 1,
                    amounts: amountFacts,
                  });
                }
              }

              if (!bucketCfg.requirePassiveEdge && trials === coarseTrials) {
                primaryCycleExecutionFacts = cycleFacts;
                recordPrimaryCompilationMetrics();
              }
            } else if (Boolean(canDirectBatch && trials.every((t) => t.plan !== undefined))) {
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
                  ...(!bucketCfg.requirePassiveEdge && trials === coarseTrials
                    ? {
                        onSimulationTiming: (timing) => {
                          // A single RPC can be reported for multiple amounts in an envelope.
                          if (timing.phase === "rpc") round3aMaxRpc = Math.max(round3aMaxRpc ?? 0, timing.wallMs);
                        },
                      }
                    : {}),
                },
              );
              const positiveCycles = new Set<number>();
              for (let i = 0; i < simResults.length; i++) {
                const r = simResults[i]!;
                if (r.success && r.grossProfit > 0n) {
                  positiveCycles.add(trials[i]!.cycleIndex);
                }
              }
              const factsByCycle = new Map<number, BackrunCycleAmountFact[]>();
              for (let i = 0; i < simResults.length; i++) {
                const r = simResults[i]!;
                const trial = trials[i]!;
                scoreSimOutcome(
                  trial,
                  r.success ? r.grossProfit : 0n,
                  r.gasUsed,
                  r.preProfitTokenBalance,
                  r,
                  undefined,
                  positiveCycles.has(trial.cycleIndex),
                );
                if (trials === coarseTrials) {
                  let list = factsByCycle.get(trial.cycleIndex);
                  if (!list) {
                    list = [];
                    factsByCycle.set(trial.cycleIndex, list);
                  }
                  const executedNonRevert =
                    r.success || (!r.failure && !r.revertReason && r.preProfitTokenBalance !== undefined);
                  if (executedNonRevert) {
                    const absGross = r.grossProfit < 0n ? -r.grossProfit : r.grossProfit;
                    const absWeth =
                      trial.profitToken.toLowerCase() === WETH_LOWER
                        ? absGross
                        : absGross === 0n
                          ? 0n
                          : this.opts.graph.valueTokenInWeth(trial.profitToken, absGross);
                    const grossWeth =
                      absWeth === null ? undefined : r.grossProfit < 0n ? -absWeth : absWeth;
                    const sweepGas = minimumPaymentGasOverhead("coinbase-transfer", trial.profitToken);
                    const estNet =
                      grossWeth !== undefined && r.gasUsed > 0n
                        ? grossWeth - (minPostRefundGasUnits(r.gasUsed) + sweepGas) * nextBaseFee
                        : undefined;
                    list.push({
                      amountInRaw: trial.amountInRaw,
                      status: "ok",
                      ...(grossWeth !== undefined ? { grossProfitWeth: grossWeth } : {}),
                      gasUsed: r.gasUsed,
                      ...(estNet !== undefined ? { estNetWei: estNet } : {}),
                      phase: "coarse",
                    });
                  } else {
                    list.push({
                      amountInRaw: trial.amountInRaw,
                      status: "revert",
                      gasUsed: r.gasUsed,
                      phase: "coarse",
                      reason: r.revertReason ?? (r.failure?.code !== undefined ? String(r.failure.code) : "revert"),
                    });
                  }
                }
              }
              if (!bucketCfg.requirePassiveEdge && trials === coarseTrials) {
                const cycleFacts: BackrunCycleExecutionFact[] = [];
                for (const cIdx of cycleOrder) {
                  const meta = cycleMetaMap.get(cIdx);
                  if (!meta) continue;
                  cycleFacts.push({
                    cycleIndex: cIdx,
                    routeId: meta.routeId,
                    edgeIds: meta.edgeIds,
                    flashToken: meta.flashToken,
                    profitToken: meta.profitToken,
                    mode: hasSimulatorParametric ? "non_parametric_fallback" : "direct_batch",
                    fundingGroupCount: cycleFundingGroupCount.get(cIdx) ?? 1,
                    amounts: factsByCycle.get(cIdx) ?? [],
                  });
                }
                primaryCycleExecutionFacts = cycleFacts;
                recordPrimaryCompilationMetrics();
              }
            } else {
              const dedup = solverSearch.deduplicateBatch(trials, (t) =>
                solverBatchExecutionDedupKey(t.profitToken, t.amountInRaw, t.executeCalldataHex),
              );
              const uniqueWithGroups = dedup.uniqueItems.map((leader, uIdx) => ({
                leader,
                members: dedup.groupsByUnique[uIdx]!.map((origIdx) => trials[origIdx]!),
              }));
              const chunks: Array<typeof uniqueWithGroups> = [];
              for (let i = 0; i < uniqueWithGroups.length; i += SOLVER_BATCH_MAX_ITEMS_PER_CALL) {
                chunks.push(uniqueWithGroups.slice(i, i + SOLVER_BATCH_MAX_ITEMS_PER_CALL));
              }
              await Promise.all(
                chunks.map(async (chunk) => {
                  if (control.signal.aborted || Date.now() >= control.deadlineAtMs) {
                    throw new Error("solver trial deadline aborted");
                  }
                  const batchCalldata = encodeSolverBatchCalldata(
                    chunk.map((entry) => entry.leader.item!),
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
                                time: toHexQuantity(simHeader.timestamp + 12),
                                ...replayFields,
                                baseFeePerGas: probeGasPrice,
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
                                  gasPrice: probeGasPrice,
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
                  const issue = checkReplayCalls(calls);
                  if (issue) throw new ReplayCallError(issue);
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
                    for (const member of chunk[i]!.members) {
                      scoreSimOutcome(member, grossRaw, d.gasUsed, d.preBalance, undefined, d.gasUsed);
                    }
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
            return { winners, highestGrossWeth, highestGrossGasUsed, highestGrossToken, simulatedTrialCount };
          };

          // Checkpoint (d): hard abort before dispatching coarse R3a simulation or balance read.
          if (isBucketExpired()) {
            populateUnfinishedPrimaryCycleFacts(false, "deadline_expired");
            return makeExpiredResult(enumRes, distinctCycles, {
              cyclesTested,
              rejectCacheSkippedPools,
              rejectCacheSkippedOverlayWatermark,
              round3aMs: performance.now() - r3aStart,
            });
          }
          // Overlap any cold balance read with the coarse batch. Observe errors even on early exits.
          const balanceRead = Promise.resolve(this.opts.getOwnerAvailableEthWei(head.hash)).catch(() => null);
          r3aCoarseDispatched = true;
          const coarseBatchRes = await runSolverTrials(coarseTrials);
          const round3aMs = performance.now() - r3aStart;
          r3aElapsedMs = round3aMs;
          const incumbentCycleIdx =
            incumbentRouteKey !== undefined
              ? distinctCycles.findIndex((c) => canonicalCycleRouteKey(c.edgeIds) === incumbentRouteKey)
              : -1;
          const incumbentTestedInR3a =
            incumbentCycleIdx >= 0 &&
            cycleMetaMap.has(incumbentCycleIdx) &&
            !bucketCfg.solverSignal.aborted;
          const priorIncumbentWaveMeta =
            incumbentRouteKey !== undefined
              ? {
                  priorIncumbentRouteKey: incumbentRouteKey,
                  priorIncumbentReevaluated: incumbentTestedInR3a || incumbentExplicitlyInvalidated,
                }
              : {};
          const bestCoarse = coarseBatchRes.winners[0];
          if (bestCoarse && !bucketCfg.requirePassiveEdge) {
            coarseWinnerEnumRank = enumRes.candidates.indexOf(distinctCycles[bestCoarse.trial.cycleIndex]!) + 1;
          }

          const physicalGasFloorWei = MIN_PHYSICAL_ARB_GAS_FLOOR * nextBaseFee;
          if (!bestCoarse || bestCoarse.grossProfitWeth <= physicalGasFloorWei) {
            return {
              outcome: "no_profitable_amount",
              enumRes,
              distinctCycles,
              diagnostics: {
                cyclesTested,
                trialsSimulated: coarseBatchRes.simulatedTrialCount,
                bestGrossWeth: coarseBatchRes.highestGrossWeth,
                bestGasUsed: coarseBatchRes.highestGrossGasUsed,
                ...(coarseBatchRes.highestGrossToken ? { flashToken: coarseBatchRes.highestGrossToken } : {}),
                ...(rejectCacheSkippedPools > 0 ? { rejectCacheSkippedPools } : {}),
                ...(rejectCacheSkippedOverlayWatermark > 0 ? { rejectCacheSkippedOverlayWatermark } : {}),
              },
              standingBlocked: false,
              standingAllowedWinning: true,
              abortedOrFailed: bucketCfg.solverSignal.aborted,
              round3aMs,
            };
          }

          const refinementPoints = (trial: SolverTrial): readonly bigint[] => {
            const samples = coarseBatchRes.winners
              .filter((w) => w.trial.cycleIndex === trial.cycleIndex)
              .map((w) => ({ amount: w.trial.amountInRaw, profit: w.grossProfitWeth }));
            return solverSearch.selectRefinementPoints({
              cycleIndex: trial.cycleIndex,
              bestAmountInRaw: trial.amountInRaw,
              maxFlashAmount: trial.maxFlashAmount,
              samples,
              count: SOLVER_BATCH_MAX_ITEMS_PER_CALL,
            });
          };

          const r3bStart = performance.now();
          r3bStartMs = r3bStart;
          bucketStage = "r3b";
          const effectiveWalletBalance = await waitForWalletBalance(balanceRead, bucketCfg.solverSignal) ?? 0n;

          let finalSimSuccessCount = 0;
          let bestFinalSimGrossWei = 0n;
          const recordFinalGross = (gross: bigint) => {
            finalSimSuccessCount++;
            if (gross > bestFinalSimGrossWei) bestFinalSimGrossWei = gross;
          };
          const pinnedQuotes = (ids: readonly string[]) => ids.map(id => mergedQuoteMap.get(id))
            .filter((q): q is PublicOverlayQuote => !!q && "program" in q);
          const quoteGuard = (ids: readonly string[]) => {
            const pinned = pinnedQuotes(ids);
            if (!pinned.length) return {};
            return { checkQuoteValidity: () => {
              const graph = this.opts.graph;
              if (graph.currentSourceBlockHash !== head.hash.toLowerCase() ||
                  graph.currentSourceGeneration !== simSource.generation) return "stale_public_overlay";
              return pinned.some(q => graph.getPublicQuote(q.edgeId) !== q ||
                q.expiresAtMs <= Math.max(Date.now(), (head.timestamp + 12) * 1000)) ? "quote_withdrawn" : null;
            } };
          };
          const buildEvaluatedWaveFromSimResult = (
            trial: SolverTrial,
            sim: EthSimulateV1SimulationResult,
            waveNum: 1 | 2,
            loweringReceipt?: StaticLoweringSimReceipt,
            candidatePreRefundInnerGasUsed?: bigint,
          ): BackrunEvaluatedWave | { readonly failedOutcome: BackrunEvaluationOutcome } => {
            const executedEdgeIds =
              trial.tailConversionEdgeId !== undefined
                ? [...trial.edgeIds, trial.tailConversionEdgeId]
                : trial.edgeIds;
            const guard = quoteGuard(executedEdgeIds);
            if (guard.checkQuoteValidity?.() || !sim.success || sim.grossProfit <= 0n || sim.gasUsed <= 0n) {
              return { failedOutcome: "final_verification_failed" };
            }
            const profitToken = trial.profitToken;
            const isWethProfit = profitToken.toLowerCase() === WETH_LOWER;

            const grossWeth = isWethProfit
              ? sim.grossProfit : this.opts.graph.valueTokenInWeth(profitToken, sim.grossProfit);
            if (grossWeth === null || grossWeth <= 0n) {
              return { failedOutcome: "final_verification_failed" };
            }
            recordFinalGross(grossWeth);
            const simPreRefund = getPreRefundInnerGasUsed(sim);
            let resolvedPreRefundInnerGasUsed: bigint | undefined;
            if (loweringReceipt) {
              if (simPreRefund !== undefined) {
                resolvedPreRefundInnerGasUsed = simPreRefund;
              } else if (candidatePreRefundInnerGasUsed !== undefined && candidatePreRefundInnerGasUsed > 0n) {
                const loweredUpper = (sim.gasUsed * 5n + 3n) / 4n;
                resolvedPreRefundInnerGasUsed =
                  candidatePreRefundInnerGasUsed < loweredUpper
                    ? candidatePreRefundInnerGasUsed
                    : loweredUpper;
              }
            } else {
              resolvedPreRefundInnerGasUsed = candidatePreRefundInnerGasUsed ?? simPreRefund;
            }
            const paymentInput = {
              profitToken, rawSwapGasUsed: sim.gasUsed, nextBaseFee, grossProfitWeth: grossWeth,
              minNetProfitWei: this.minNetProfitWei, walletBalance: effectiveWalletBalance,
              preWethBalance: sim.preProfitTokenBalance, executeCalldataHex: sim.calldata,
              nativeSweepSupported: nativeSweep, fastV3SweepSupported: fastV3Sweep,
              dynamicShareSweepSupported: v5DynamicSweep,
              preferDynamicShareSweep: v5DynamicSweep,
              ...(resolvedPreRefundInnerGasUsed !== undefined
                ? { preRefundInnerGasUsed: resolvedPreRefundInnerGasUsed }
                : {}),
              bribeBps: this.bribeBps, walletFloorWei: this.opts.walletFloorWei,
            };
            const selected = settleVerifiedExecution(paymentInput);
            if (!selected) return { failedOutcome: "net_profit_below_threshold" };
            const sweep = selected.wethPayment
              ? encodeWethPayment(selected.wethPayment, compiler.executorAddress, compiler.ownerAddress)
              : undefined;
            return {
              wave: waveNum, victimTxHash: tx.hash, targetBlock, replacementUuid, ...bucketWaveMeta,
              ...priorIncumbentWaveMeta,
              ...guard,
              edgeIds: executedEdgeIds, amountInWeth: trial.amountInWeth, profitToken,
              expectedGrossProfitRaw: sim.grossProfit, expectedGrossProfitWeth: grossWeth,
              ...(selected.wethPayment ? { wethPayment: selected.wethPayment }
                : { tokenPaymentInput: Object.freeze(paymentInput) }),
              bribeMode: selected.bribeMode,
              maxPriorityFeePerGas: selected.maxPriorityFeePerGas,
              nativeSweepSupported: nativeSweep,
              fastV3SweepSupported: fastV3Sweep,
              dynamicShareSweepSupported: v5DynamicSweep,
              preWethBalance: selected.wethPayment?.input.preWethBalance,
              ...(loweringReceipt
                ? { loweredMode: loweringReceipt.mode, loweredSavedGas: loweringReceipt.savedGas }
                : {}),
              executeCalldataHex: sim.calldata, sweepCalldataHex: sweep?.calldataHex ?? sim.calldata,
              sweepMode: sweep?.mode,
              ...(resolveSettlementOpcode(sweep?.mode, 1, selected.bribeMode) !== undefined
                ? { settlementOpcode: resolveSettlementOpcode(sweep?.mode, 1, selected.bribeMode) }
                : {}),
              settledRoutes: Object.freeze([executedEdgeIds]),
              expectedBaseGasCostWei: selected.baseGasCostWei,
              coinbaseBidWei: selected.coinbaseBidWei, expectedNetProfitWei: selected.expectedNetProfitWei,
              gasUsed: selected.totalGasUsed, nextBaseFeePerGas: nextBaseFee,
              evalMs: performance.now() - startedAt,
            };
          };

          const verifyMockFallbackWave = async (
            candidate: CoarseWinner,
            wave: 1 | 2,
          ): Promise<BackrunEvaluatedWave | { readonly failedOutcome: BackrunEvaluationOutcome }> => {
            const profitToken = candidate.trial.profitToken;
            const isWethProfit = profitToken.toLowerCase() === WETH_LOWER;
            // The balance-pair observer verifies a direct coinbase delta. It cannot
            // attest a retained WETH profit, so restrict only this proof to transfer.
            const paymentInput = {
              profitToken, nextBaseFee, walletBalance: effectiveWalletBalance,
              walletFloorWei: this.opts.walletFloorWei, minNetProfitWei: this.minNetProfitWei,
              bribeBps: this.bribeBps, nativeSweepSupported: nativeSweep, fastV3SweepSupported: fastV3Sweep,
              dynamicShareSweepSupported: v5DynamicSweep,
              preferDynamicShareSweep: v5DynamicSweep,
              ...(candidate.preRefundInnerGasUsed !== undefined
                ? { preRefundInnerGasUsed: candidate.preRefundInnerGasUsed }
                : {}),
              executeCalldataHex: candidate.trial.executeCalldataHex, preWethBalance: candidate.preProfitTokenBalance,
              allowPriorityFeeAutoSelect: false, useRawEntry: compiler.preferRawEntry,
            };
            const estimated = settleVerifiedExecution({
              ...paymentInput, rawSwapGasUsed: candidate.gasUsed + 21_000n, grossProfitWeth: candidate.grossProfitWeth,
            });
            if (!estimated) return { failedOutcome: "net_profit_below_threshold" };
            const { coinbaseBidWei } = estimated;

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
              const sweep = encodeWethPayment(estimated.wethPayment!, compiler.executorAddress, compiler.ownerAddress);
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
                            time: toHexQuantity(simHeader.timestamp + 12),
                            ...replayFields,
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
              const issue = checkReplayCalls(fCalls);
              if (issue) return { failedOutcome: issue };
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
              const isDynamicSweep = sweep.mode === "v5-dynamic-0x17";
              if (isDynamicSweep ? actualCoinbaseDelta < 0n : actualCoinbaseDelta !== coinbaseBidWei) {
                return { failedOutcome: "final_verification_failed" };
              }
              const actualBaseGasCost = actualGasUsed * nextBaseFee;
              const actualOwnerNetDelta = postBal.ownerBal - preBal.ownerBal;
              const actualBidWei = isDynamicSweep ? actualCoinbaseDelta : coinbaseBidWei;
              recordFinalGross(actualOwnerNetDelta + actualBidWei + actualBaseGasCost);
              const expectedOwnerNet = candidate.grossProfitWeth - coinbaseBidWei - actualBaseGasCost;
              if (
                actualOwnerNetDelta < this.minNetProfitWei ||
                (!isDynamicSweep && actualOwnerNetDelta < expectedOwnerNet)
              ) {
                return { failedOutcome: "net_profit_below_threshold" };
              }
              return {
                wave,
                victimTxHash: tx.hash,
                targetBlock,
                replacementUuid,
                ...bucketWaveMeta,
                ...priorIncumbentWaveMeta,
                edgeIds: candidate.trial.edgeIds,
                amountInWeth: candidate.trial.amountInWeth,
                profitToken: ADDR.WETH,
                expectedGrossProfitRaw: candidate.grossProfitRaw,
                bribeMode: "coinbase-transfer", nativeSweepSupported: nativeSweep,
                maxPriorityFeePerGas: 0n,
                fastV3SweepSupported: fastV3Sweep,
                dynamicShareSweepSupported: v5DynamicSweep,
                ...(candidate.preProfitTokenBalance !== undefined
                  ? { preWethBalance: candidate.preProfitTokenBalance }
                  : {}),
                sweepMode: sweep.mode,
                executeCalldataHex: candidate.trial.executeCalldataHex,
                sweepCalldataHex: sweep.calldataHex,
                expectedGrossProfitWeth: candidate.grossProfitWeth,
                expectedBaseGasCostWei: actualBaseGasCost,
                coinbaseBidWei: actualBidWei,
                expectedNetProfitWei: actualOwnerNetDelta,
                gasUsed: actualGasUsed,
                nextBaseFeePerGas: nextBaseFee,
                evalMs: performance.now() - startedAt,
              };
            }

            const priorityFeePerGas = estimated.maxPriorityFeePerGas;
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
                          time: toHexQuantity(simHeader.timestamp + 12),
                          ...replayFields,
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
            const issue = checkReplayCalls(fCalls);
            if (issue) return { failedOutcome: issue };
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
            recordFinalGross(actualGrossWeth);
            if (actualGrossWeth <= actualBaseGasCost + this.minNetProfitWei) {
              return { failedOutcome: "net_profit_below_threshold" };
            }
            const tokenPaymentInput = Object.freeze({
              ...paymentInput, rawSwapGasUsed: actualGasUsed, grossProfitWeth: actualGrossWeth,
            });
            const actualPayment = settleVerifiedExecution(tokenPaymentInput);
            if (!actualPayment) return { failedOutcome: "net_profit_below_threshold" };
            const { coinbaseBidWei: appliedBid, expectedNetProfitWei: actualNetWeth } = actualPayment;
            return {
              wave,
              victimTxHash: tx.hash,
              targetBlock,
              replacementUuid,
              ...bucketWaveMeta,
              ...priorIncumbentWaveMeta,
              edgeIds: candidate.trial.edgeIds,
              amountInWeth: candidate.trial.amountInWeth,
              profitToken,
              expectedGrossProfitRaw: actualTokenProfit, tokenPaymentInput,
              bribeMode: "gas-priority-fee",
              maxPriorityFeePerGas: actualPayment.maxPriorityFeePerGas,
              fastV3SweepSupported: fastV3Sweep,
              dynamicShareSweepSupported: v5DynamicSweep,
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
            if (!wave.checkQuoteValidity?.()) await bucketCfg.onQualifiedWave(wave);
          };

          let winningWave: BackrunEvaluatedWave | undefined;
          let terminalFailedOutcome: BackrunEvaluationOutcome = "final_verification_failed";
          let totalTrialsSimulated = coarseBatchRes.simulatedTrialCount;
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
              // Start guards and enqueue before synchronous refine work. Keep
              // the asynchronous completion joined below, including on error.
              const p = emitWave(wave)
                .then(
                  () => undefined,
                  () => undefined,
                );
              pendingDispatches.push(p);
              return p;
            };

            const tryUpgradeWaveWithDisjointPacking = async (
              primaryWave: BackrunEvaluatedWave,
              waveNum: 1 | 2,
            ): Promise<BackrunEvaluatedWave> => {
              if (
                !multiCyclePackingEnabled ||
                !v5DynamicSweep ||
                !v4TrySubscripts ||
                coarseBatchRes.winners.length < 2 ||
                primaryWave.profitToken?.toLowerCase() !== WETH_LOWER ||
                r3bController.signal.aborted ||
                Date.now() >= r3bDeadlineAtMs
              ) {
                return primaryWave;
              }

              const packCandidates: PackableCycleCandidate<CoarseWinner>[] = [];
              for (const w of coarseBatchRes.winners) {
                const conflictEdgeIds =
                  w.trial.tailConversionEdgeId !== undefined
                    ? [...w.trial.edgeIds, w.trial.tailConversionEdgeId]
                    : w.trial.edgeIds;
                if (
                  w.trial.profitToken.toLowerCase() !== WETH_LOWER ||
                  w.grossProfitWeth <= 0n ||
                  w.estNetWei <= 0n ||
                  !standingAllowed(conflictEdgeIds) ||
                  quoteGuard(conflictEdgeIds).checkQuoteValidity?.()
                ) {
                  continue;
                }
                const resSet = new Set<string>();
                for (const eid of conflictEdgeIds) {
                  const edgeRec = this.opts.graph.getEdge(eid);
                  if (edgeRec) {
                    resSet.add(edgeRec.instanceKey);
                    for (const r of edgeRec.resources) resSet.add(r);
                    for (const cr of edgeRec.conflictResources) resSet.add(cr);
                  } else {
                    resSet.add(eid);
                  }
                }
                packCandidates.push({
                  cycleIndex: w.trial.cycleIndex,
                  edgeIds: conflictEdgeIds,
                  conflictResources: [...resSet],
                  profitToken: w.trial.profitToken,
                  amountInWeth: w.trial.amountInWeth,
                  grossProfitWeth: w.grossProfitWeth,
                  estNetWei: w.estNetWei,
                  gasUsed: w.simResult?.gasUsed ?? w.gasUsed,
                  ...(w.preRefundInnerGasUsed !== undefined
                    ? { preRefundInnerGasUsed: w.preRefundInnerGasUsed }
                    : {}),
                  ...(w.simResult?.standaloneTxGasMeasured
                    ? { standaloneTxGasMeasured: true }
                    : {}),
                  executeCalldataHex: w.simResult?.calldata ?? w.trial.executeCalldataHex,
                  meta: w,
                });
              }

              const selected = selectDisjointWethCycles({
                multiCyclePackingEnabled,
                v5DynamicSweep,
                v4TrySubscripts,
                candidates: packCandidates,
                primaryCycleIndex: bestCoarse.trial.cycleIndex,
              });
              if (!selected) return primaryWave;

              try {
                const packedPayload = buildPackedMultiCyclePayload(
                  selected,
                  compiler.preferRawEntry ?? true,
                );
                const mergedGuard = quoteGuard(packedPayload.mergedEdgeIds);
                if (
                  mergedGuard.checkQuoteValidity?.() ||
                  !standingAllowed(packedPayload.mergedEdgeIds)
                ) {
                  return primaryWave;
                }

                const packedSim = await compiler.simulator!.simulateScriptExecution(
                  {
                    profitToken: ADDR.WETH,
                    scriptHex: packedPayload.packedScriptHex,
                  },
                  {
                    source: simSource,
                    header: simHeader,
                    captureAmountEvidence: false,
                    prefixCalls: ethPrefixCalls,
                    ...(bucketHasStateDiff ? { extraStateDiffOverrides: bucketCfg.extraStateDiff } : {}),
                    ...(bucketCfg.feeRecipient ? { blockFeeRecipient: bucketCfg.feeRecipient } : {}),
                    signal: r3bController.signal,
                    deadlineAtMs: r3bDeadlineAtMs,
                  },
                );
                totalTrialsSimulated++;
                if (!packedSim.success || packedSim.grossProfit <= 0n || packedSim.gasUsed <= 0n) {
                  return primaryWave;
                }

                const packedEval = evaluatePackedMultiCycleSettlement({
                  payload: packedPayload,
                  packedGrossWeth: packedSim.grossProfit,
                  packedBilledTxGas: packedSim.gasUsed,
                  packedPreRefundInnerGas: getPreRefundInnerGasUsed(packedSim),
                  preWethBalance: packedSim.preProfitTokenBalance ?? primaryWave.preWethBalance,
                  primarySingleBidWei: primaryWave.coinbaseBidWei,
                  primarySingleNetWei: primaryWave.expectedNetProfitWei,
                  ...(primaryWave.wethPayment?.input !== undefined
                    ? { primarySingleInput: primaryWave.wethPayment.input }
                    : {}),
                  nextBaseFee,
                  minNetProfitWei: this.minNetProfitWei,
                  bribeBps: this.bribeBps,
                  walletBalance: effectiveWalletBalance,
                  ...(this.opts.walletFloorWei !== undefined
                    ? { walletFloorWei: this.opts.walletFloorWei }
                    : {}),
                  executorAddress: compiler.executorAddress,
                  ownerAddress: compiler.ownerAddress,
                  nativeSweepSupported: nativeSweep,
                  fastV3SweepSupported: fastV3Sweep,
                  ...(compiler.preferRawEntry !== undefined
                    ? { useRawEntry: compiler.preferRawEntry }
                    : {}),
                });
                if (!packedEval || mergedGuard.checkQuoteValidity?.()) {
                  return primaryWave;
                }

                recordFinalGross(packedSim.grossProfit);
                return {
                  wave: waveNum,
                  victimTxHash: tx.hash,
                  targetBlock,
                  replacementUuid,
                  ...bucketWaveMeta,
                  ...mergedGuard,
                  edgeIds: packedPayload.mergedEdgeIds,
                  amountInWeth: packedPayload.totalAmountInWeth,
                  profitToken: ADDR.WETH,
                  expectedGrossProfitRaw: packedSim.grossProfit,
                  expectedGrossProfitWeth: packedSim.grossProfit,
                  wethPayment: packedEval.wethPayment,
                  bribeMode: packedEval.decision.bribeMode,
                  maxPriorityFeePerGas: packedEval.decision.maxPriorityFeePerGas,
                  nativeSweepSupported: nativeSweep,
                  fastV3SweepSupported: fastV3Sweep,
                  dynamicShareSweepSupported: true,
                  preWethBalance: packedEval.wethPayment.input.preWethBalance,
                  executeCalldataHex: packedPayload.packedExecuteCalldataHex,
                  sweepCalldataHex: packedEval.sweepCalldataHex,
                  sweepMode: packedEval.sweepMode,
                  expectedBaseGasCostWei: packedEval.decision.baseGasCostWei,
                  coinbaseBidWei: packedEval.decision.coinbaseBidWei,
                  expectedNetProfitWei: packedEval.decision.expectedNetProfitWei,
                  gasUsed: packedEval.decision.totalGasUsed,
                  nextBaseFeePerGas: nextBaseFee,
                  evalMs: performance.now() - startedAt,
                  packedCycleCount: selected.length,
                  settlementOpcode: 0x16,
                  settledRoutes: Object.freeze(selected.map((s) => s.edgeIds)),
                  ...priorIncumbentWaveMeta,
                };
              } catch {
                return primaryWave;
              }
            };

            try {
              const isV4CompactWave1 = isBotVmV4CompactDynamicScript(
                bestCoarse.simResult?.scriptHex ?? bestCoarse.trial.executeCalldataHex,
              );
              const isStateStreamFast = ctx.victimSource === "builder-state-stream" && bestCoarse.simResult !== undefined;
              if (isStateStreamFast) {
                // 1-RTT State-Stream Wave 1: dispatch immediately from `simulateBatch` (0 extra serial RPCs).
                // When C1 local standalone gas verification measured exact tx gas (`standaloneTxGasMeasured`),
                // use `gasUsed` directly without conservative batch padding.
                const batchWaveSim: EthSimulateV1SimulationResult = {
                  ...bestCoarse.simResult!,
                  ...(bestCoarse.simResult!.preProfitTokenBalance !== undefined
                    ? { preProfitTokenBalance: bestCoarse.simResult!.preProfitTokenBalance }
                    : bestCoarse.preProfitTokenBalance !== undefined
                      ? { preProfitTokenBalance: bestCoarse.preProfitTokenBalance }
                      : {}),
                  ...(bestCoarse.preRefundInnerGasUsed !== undefined
                    ? { preRefundInnerGasUsed: bestCoarse.preRefundInnerGasUsed }
                    : {}),
                  gasUsed: bestCoarse.simResult!.standaloneTxGasMeasured
                    ? bestCoarse.simResult!.gasUsed
                    : conservativeStandaloneGasFromBatch(
                        bestCoarse.simResult!.gasUsed,
                        bestCoarse.simResult!.calldata,
                      ),
                };
                const batchWave1 = buildEvaluatedWaveFromSimResult(
                  bestCoarse.trial,
                  batchWaveSim,
                  1,
                  undefined,
                  bestCoarse.preRefundInnerGasUsed,
                );
                if (!("failedOutcome" in batchWave1)) {
                  const chosenWave1 = await tryUpgradeWaveWithDisjointPacking(batchWave1, 1);
                  diagSweepMode = chosenWave1.sweepMode;
                  diagBestGasUsed =
                    chosenWave1.wethPayment?.input.rawSwapGasUsed ?? batchWaveSim.gasUsed;
                  if (chosenWave1.expectedGrossProfitWeth > diagBestGrossWeth) {
                    diagBestGrossWeth = chosenWave1.expectedGrossProfitWeth;
                  }
                  dispatchWaveAsync(chosenWave1);
                  winningWave = chosenWave1;
                } else {
                  terminalFailedOutcome = batchWave1.failedOutcome;
                }

                // On BotVM v4, Wave 1 already runs the final low-Gas dynamic script and completes all
                // sizing search inside Wave 1's 1-RTT batch probe: retire Wave 2 completely (no static
                // lowering, no last-hop flash-swap, and no Wave 2 refineBatch replacement wave).
                const lowerProfitableSimulation =
                  isV4CompactWave1 || pinnedQuotes(bestCoarse.trial.edgeIds).length
                    ? undefined
                    : compiler.simulator.tryLowerProfitablePlan?.bind(compiler.simulator);
                if (
                  !isV4CompactWave1 &&
                  !r3bController.signal.aborted &&
                  Date.now() + STATE_STREAM_MIN_R3B_REMAINING_MS <= r3bDeadlineAtMs
                ) {
                  if (!winningWave) {
                    // Thin-margin rescue: raw batch gas missed threshold; if >= 90ms remain inside the
                    // hard budget, try standalone + Tier-1 lowering without extending deadline.
                    if (lowerProfitableSimulation) {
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
                      if (
                        unloweredSim.success &&
                        unloweredSim.grossProfit > 0n &&
                        !r3bController.signal.aborted &&
                        Date.now() < r3bDeadlineAtMs
                      ) {
                        const gWeth =
                          bestCoarse.trial.profitToken.toLowerCase() === WETH_LOWER
                            ? unloweredSim.grossProfit
                            : (this.opts.graph.valueTokenInWeth(bestCoarse.trial.profitToken, unloweredSim.grossProfit) ?? 0n);
                        if (gWeth >= diagBestGrossWeth) diagBestGrossWeth = gWeth;
                        diagBestGasUsed = unloweredSim.gasUsed;
                        const loweringOutcome = await runFinalSimWithLowering<BackrunEvaluatedWave>({
                          mode: "single-lowered",
                          plan: bestCoarse.trial.plan,
                          unloweredSim,
                          grossProfitWeth: gWeth,
                          nextBaseFee,
                          lowerProfitableSimulation,
                          signal: r3bController.signal,
                          loweringDeadlineAtMs: r3bDeadlineAtMs,
                        });
                        const receipt = loweringOutcome.lowered
                          ? (loweringOutcome.loweringReceipt ?? getStaticLoweringReceipt(loweringOutcome.finalSim))
                          : undefined;
                        if (receipt) diagLoweredReceipt = receipt;
                        diagBestGasUsed = loweringOutcome.finalSim.gasUsed;
                        const rescuedWave = buildEvaluatedWaveFromSimResult(
                          bestCoarse.trial,
                          loweringOutcome.finalSim,
                          1,
                          receipt,
                          bestCoarse.preRefundInnerGasUsed,
                        );
                        if (!("failedOutcome" in rescuedWave)) {
                          diagSweepMode = rescuedWave.sweepMode;
                          dispatchWaveAsync(rescuedWave);
                          winningWave = rescuedWave;
                        } else {
                          terminalFailedOutcome = rescuedWave.failedOutcome;
                        }
                      }
                    }
                  } else {
                    // Wave 1 already dispatched in 1 RTT; guard optional Wave 2 upgrades so an abort
                    // at the 280ms hard cutoff can never clobber the already-dispatched Wave 1.
                    // Prioritize coarse standalone + Tier-1 lowering FIRST (typically 439k -> 204k gas
                    // in ~85ms) so Wave 2 lowering is never starved behind refineBatch. Run optional
                    // sizing refine only if coarse lowering did not already dispatch a Wave 2 AND
                    // >= 90ms still remain inside the hard `receivedAtMs + 280ms` deadline.
                    try {
                      let wave2Dispatched = false;
                      if (
                        lowerProfitableSimulation &&
                        bestCoarse.trial.plan &&
                        !r3bController.signal.aborted &&
                        Date.now() + STATE_STREAM_MIN_R3B_REMAINING_MS <= r3bDeadlineAtMs
                      ) {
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
                        if (
                          unloweredSim.success &&
                          unloweredSim.grossProfit > 0n &&
                          !r3bController.signal.aborted &&
                          Date.now() < r3bDeadlineAtMs
                        ) {
                          const gWeth =
                            bestCoarse.trial.profitToken.toLowerCase() === WETH_LOWER
                              ? unloweredSim.grossProfit
                              : (this.opts.graph.valueTokenInWeth(bestCoarse.trial.profitToken, unloweredSim.grossProfit) ?? 0n);
                          if (gWeth >= diagBestGrossWeth) diagBestGrossWeth = gWeth;
                          const loweringOutcome = await runFinalSimWithLowering<BackrunEvaluatedWave>({
                            mode: "single-lowered",
                            plan: bestCoarse.trial.plan,
                            unloweredSim,
                            grossProfitWeth: gWeth,
                            nextBaseFee,
                            lowerProfitableSimulation,
                            signal: r3bController.signal,
                            loweringDeadlineAtMs: r3bDeadlineAtMs,
                          });
                          if (loweringOutcome.lowered) {
                            const receipt =
                              loweringOutcome.loweringReceipt ?? getStaticLoweringReceipt(loweringOutcome.finalSim);
                            if (receipt) diagLoweredReceipt = receipt;
                            diagBestGasUsed = loweringOutcome.finalSim.gasUsed;
                            const loweredWave = buildEvaluatedWaveFromSimResult(
                              bestCoarse.trial,
                              loweringOutcome.finalSim,
                              2,
                              receipt,
                              bestCoarse.preRefundInnerGasUsed,
                            );
                            if (
                              !("failedOutcome" in loweredWave) &&
                              (loweredWave.coinbaseBidWei > winningWave.coinbaseBidWei ||
                                (loweredWave.coinbaseBidWei === winningWave.coinbaseBidWei &&
                                  loweredWave.gasUsed < winningWave.gasUsed))
                            ) {
                              diagSweepMode = loweredWave.sweepMode ?? diagSweepMode;
                              dispatchWaveAsync(loweredWave);
                              winningWave = loweredWave;
                              wave2Dispatched = true;
                            }
                          }
                        }
                      }

                      if (
                        !wave2Dispatched &&
                        this.enableWave2Refine &&
                        !r3bController.signal.aborted &&
                        Date.now() + STATE_STREAM_MIN_R3B_REMAINING_MS <= r3bDeadlineAtMs
                      ) {
                        const bestTrial = bestCoarse.trial;
                        const probeAmountsRaw = refinementPoints(bestTrial);
                        const refineTrials: SolverTrial[] = [];
                        for (const amtRaw of probeAmountsRaw) {
                          if (amtRaw <= 0n) continue;
                          const borrowTok = bestTrial.flashToken ?? bestTrial.profitToken;
                          const amtWeth =
                            borrowTok.toLowerCase() === WETH_LOWER
                              ? amtRaw
                              : (this.opts.graph.valueTokenInWeth(borrowTok, amtRaw) ?? bestTrial.amountInWeth);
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
                            ...(bestTrial.flashToken !== undefined ? { flashToken: bestTrial.flashToken } : {}),
                            profitToken: compiled.profitToken,
                            ...(compiled.tailConversionEdgeId !== undefined
                              ? { tailConversionEdgeId: compiled.tailConversionEdgeId }
                              : {}),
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
                          if (bestRefine?.simResult && bestRefine.grossProfitWeth > winningWave.expectedGrossProfitWeth) {
                            const refBatchSim: EthSimulateV1SimulationResult = {
                              ...bestRefine.simResult,
                              ...(bestRefine.simResult.preProfitTokenBalance !== undefined
                                ? { preProfitTokenBalance: bestRefine.simResult.preProfitTokenBalance }
                                : bestRefine.preProfitTokenBalance !== undefined
                                  ? { preProfitTokenBalance: bestRefine.preProfitTokenBalance }
                                  : {}),
                              ...(bestRefine.preRefundInnerGasUsed !== undefined
                                ? { preRefundInnerGasUsed: bestRefine.preRefundInnerGasUsed }
                                : {}),
                              gasUsed: bestRefine.simResult.standaloneTxGasMeasured
                                ? bestRefine.simResult.gasUsed
                                : conservativeStandaloneGasFromBatch(
                                    bestRefine.simResult.gasUsed,
                                    bestRefine.simResult.calldata,
                                  ),
                            };
                            const refWave = buildEvaluatedWaveFromSimResult(
                              bestRefine.trial,
                              refBatchSim,
                              2,
                              undefined,
                              bestRefine.preRefundInnerGasUsed,
                            );
                            if (!("failedOutcome" in refWave) && refWave.coinbaseBidWei > winningWave.coinbaseBidWei) {
                              diagSweepMode = refWave.sweepMode ?? diagSweepMode;
                              diagBestGasUsed = refBatchSim.gasUsed;
                              dispatchWaveAsync(refWave);
                              winningWave = refWave;
                              wave2Dispatched = true;
                            }
                          }
                        }
                      }
                    } catch {
                      // Optional Wave 2 upgrade aborted/timed out at hard deadline; Wave 1 already dispatched.
                    }
                  }
                }
              } else {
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

                  // Static lowering & Wave 2 are retired when Wave 1 already compiled to BotVM v4 compact dynamic bytecode.
                  const lowerProfitableSimulation =
                    isV4CompactWave1 || pinnedQuotes(bestCoarse.trial.edgeIds).length
                      ? undefined
                      : compiler.simulator.tryLowerProfitablePlan?.bind(compiler.simulator);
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
                      lowerProfitableSimulation,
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
                      bestCoarse.preRefundInnerGasUsed,
                    );
                    if (!("failedOutcome" in wave1)) {
                      const chosenWave1 = await tryUpgradeWaveWithDisjointPacking(wave1, 1);
                      diagSweepMode = chosenWave1.sweepMode;
                      diagBestGasUsed =
                        chosenWave1.wethPayment?.input.rawSwapGasUsed ?? loweringOutcome.finalSim.gasUsed;
                      if (chosenWave1.expectedGrossProfitWeth > diagBestGrossWeth) {
                        diagBestGrossWeth = chosenWave1.expectedGrossProfitWeth;
                      }
                      dispatchWaveAsync(chosenWave1);
                      winningWave = chosenWave1;
                    } else {
                      terminalFailedOutcome = wave1.failedOutcome;
                    }
                  } else if (!lowerProfitableSimulation && multiCyclePackingEnabled && v5DynamicSweep && v4TrySubscripts) {
                    const wave1Candidate = buildEvaluatedWaveFromSimResult(
                      bestCoarse.trial,
                      unloweredSim,
                      1,
                      undefined,
                      bestCoarse.preRefundInnerGasUsed,
                    );
                    if (!("failedOutcome" in wave1Candidate)) {
                      const chosenWave1 = await tryUpgradeWaveWithDisjointPacking(wave1Candidate, 1);
                      diagSweepMode = chosenWave1.sweepMode;
                      diagBestGasUsed =
                        chosenWave1.wethPayment?.input.rawSwapGasUsed ?? unloweredSim.gasUsed;
                      if (chosenWave1.expectedGrossProfitWeth > diagBestGrossWeth) {
                        diagBestGrossWeth = chosenWave1.expectedGrossProfitWeth;
                      }
                      dispatchWaveAsync(chosenWave1);
                      winningWave = chosenWave1;
                    } else {
                      terminalFailedOutcome = wave1Candidate.failedOutcome;
                    }
                  } else {
                    const loweringOutcome = await runFinalSimWithLowering<BackrunEvaluatedWave>({
                      mode: "early-wave1-plus-lowered",
                      plan: bestCoarse.trial.plan,
                      unloweredSim,
                      grossProfitWeth: gWeth,
                      nextBaseFee,
                      lowerProfitableSimulation,
                      signal: r3bController.signal,
                      loweringDeadlineAtMs: r3bDeadlineAtMs,
                      buildEarlyWave: (sim) => {
                        const wave1Candidate = buildEvaluatedWaveFromSimResult(
                          bestCoarse.trial,
                          sim,
                          1,
                          undefined,
                          bestCoarse.preRefundInnerGasUsed,
                        );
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
                        bestCoarse.preRefundInnerGasUsed,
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
                    !isV4CompactWave1 &&
                    this.enableWave2Refine &&
                    winningWave &&
                    !r3bController.signal.aborted &&
                    Date.now() + 70 < r3bDeadlineAtMs
                  ) {
                    const bestTrial = bestCoarse.trial;
                    const probeAmountsRaw = refinementPoints(bestTrial);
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
                          lowerProfitableSimulation,
                          signal: r3bController.signal,
                          loweringDeadlineAtMs: r3bDeadlineAtMs,
                        });
                        const refSim = refLowered.finalSim;
                        const refReceipt = refLowered.loweringReceipt ?? getStaticLoweringReceipt(refSim);
                        if (refReceipt) diagLoweredReceipt = refReceipt;
                        const refWave = buildEvaluatedWaveFromSimResult(
                          bestRefine.trial,
                          refSim,
                          2,
                          refReceipt,
                          bestRefine.preRefundInnerGasUsed,
                        );
                        if (!("failedOutcome" in refWave) && refWave.coinbaseBidWei > winningWave.coinbaseBidWei) {
                          diagSweepMode = refWave.sweepMode ?? diagSweepMode;
                          dispatchWaveAsync(refWave);
                          winningWave = refWave;
                        }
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
                const probeAmountsRaw = refinementPoints(bestTrial);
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
            bestCoarseGrossWei: coarseBatchRes.highestGrossWeth,
            bestFinalSimGrossWei,
            finalSimSuccessCount,
            bestGasUsed: winningWave?.gasUsed ?? diagBestGasUsed,
            flashToken: winningWave?.profitToken ?? bestCoarse.trial.profitToken,
            ...(diagLoweredReceipt
              ? { loweredMode: diagLoweredReceipt.mode, loweredSavedGas: diagLoweredReceipt.savedGas }
              : {}),
            ...(diagSweepMode ? { sweepMode: diagSweepMode } : {}),
            ...(rejectCacheSkippedPools > 0 ? { rejectCacheSkippedPools } : {}),
            ...(rejectCacheSkippedOverlayWatermark > 0 ? { rejectCacheSkippedOverlayWatermark } : {}),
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
          const isAbort = isBucketExpired() || /abort|budget/i.test(msg);
          const structuredError = formatStructuredEvalError(bucketStage, err);
          populateUnfinishedPrimaryCycleFacts(
            r3aCoarseDispatched,
            r3aCoarseDispatched
              ? isAbort
                ? `${bucketStage}_inflight_aborted`
                : `${bucketStage}_inflight_error`
              : "deadline_expired",
          );
          return {
            outcome: err instanceof ReplayCallError ? err.outcome : isAbort ? "deadline_or_aborted" : "rpc_error",
            enumRes,
            distinctCycles,
            standingBlocked: false,
            standingAllowedWinning: true,
            abortedOrFailed: true,
            errorMessage: structuredError,
            round3aMs: r3aElapsedMs ?? performance.now() - r3aStart,
            ...(r3bStartMs !== undefined ? { round3bMs: performance.now() - r3bStartMs } : {}),
          };
        }
      };

      const bucketBCfg =
        ctx.victimSource === "public-mempool" ||
        ctx.victimSource === "mev-blocker" ||
        ctx.victimSource === "servo"
          ? ctx.publicBucketB
          : undefined;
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
          if (
            res &&
            typeof res === "object" &&
            "accepted" in res &&
            (res as { accepted?: unknown }).accepted === false &&
            (res as { dispatchStatus?: unknown }).dispatchStatus !== "ws_sent"
          ) {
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
      const isStateStreamSource = ctx.victimSource === "builder-state-stream";
      const isTwoStageStateStreamActive =
        isStateStreamSource &&
        prefixVictimCalls.length === 0 &&
        process.env.SEARCHER_R3A_TWO_STAGE?.trim() !== "0" &&
        compiler.simulator?.isTwoStageMdbxR3aActive?.() === true;
      const promiseA = executeOverlayBucket({
        ...(bucketBCfg ? { bucketTag: "public-a" as const } : {}),
        includeDecisionMeta: Boolean(bucketBCfg),
        activeQuotes: postVictimQuotes,
        ...((ctx.victimSource === "public-mempool" || ctx.victimSource === "mev-blocker") && compiler.simulator
          ? { passiveQuotes: this.opts.graph.freshPublicQuotes?.(head.timestamp + 12) } : {}),
        requirePassiveEdge: false,
        disabledIds: primaryDisabled,
        ...(hasExtraStateDiff ? { extraStateDiff: extraStateDiffOverrides } : {}),
        ...(blockFeeRecipient ? { feeRecipient: blockFeeRecipient } : {}),
        maxCycles: isStateStreamSource
          ? isTwoStageStateStreamActive
            ? this.stateStreamTwoStageMaxCyclesToEvaluate
            : Math.min(this.maxCyclesToEvaluate, this.stateStreamMaxCyclesToEvaluate)
          : this.maxCyclesToEvaluate,
        ...(isStateStreamSource ? { enumMaxCandidates: this.stateStreamEnumMaxCandidates } : {}),
        strictEnumDeadline: isStateStreamSource,
        enumDeadlineAtMs: Math.min(deadlineAtMs, Date.now() + enumBudgetMs),
        solverSignal: controller.signal,
        solverDeadlineAtMs: deadlineAtMs,
        allowTailBudget: !isStateStreamSource,
        ...(ctx.incumbentRouteEdgeIds ? { incumbentRouteEdgeIds: ctx.incumbentRouteEdgeIds } : {}),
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
            const channelCompliantOverlays = filterBucketBOverlaysForVictimSource(
              ctx.victimSource,
              rawOverlays,
              bucketBCfg.compliantMultiBuilderStreams,
            );
            const freshOverlays = channelCompliantOverlays.filter(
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
                        maxCycles: Math.min(this.stateStreamMaxCyclesToEvaluate, this.maxCyclesToEvaluate),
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
                      const list = bucketBCfg.getFreshOverlays
                        ? filterBucketBOverlaysForVictimSource(
                            ctx.victimSource,
                            bucketBCfg.getFreshOverlays(head),
                            bucketBCfg.compliantMultiBuilderStreams,
                          )
                        : filterBucketBOverlaysForVictimSource(
                            ctx.victimSource,
                            [bucketBCfg.getFreshOverlay(head)],
                            bucketBCfg.compliantMultiBuilderStreams,
                          );
                      return list.find((ov) => ov.streamName === winningOverlay.streamName) ?? null;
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
                            ? Boolean((callbackRes as { accepted?: unknown }).accepted) ||
                              (callbackRes as { dispatchStatus?: unknown }).dispatchStatus === "ws_sent"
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
        ...(round2MaxRpc !== undefined ? { round2MaxRpc } : {}),
        ...(round2PrepareMs !== undefined ? { round2PrepareMs } : {}),
        ...(round2RpcWaves !== undefined ? { round2RpcWaves } : {}),
        ...(round2RetryTail !== undefined ? { round2RetryTail } : {}),
        ...(round2Standalone !== undefined ? { round2Standalone } : {}),
        ...(round2RpcCriticalPathMs !== undefined ? { round2RpcCriticalPathMs } : {}),
        ...(round2LocalHitEnvelopes !== undefined ? { round2LocalHitEnvelopes } : {}),
        ...(round2LocalMissEnvelopes !== undefined ? { round2LocalMissEnvelopes } : {}),
        ...(round2LocalFallbackEnvelopes !== undefined ? { round2LocalFallbackEnvelopes } : {}),
        ...(round2LocalExecMs !== undefined ? { round2LocalExecMs } : {}),
        ...(round3aMaxRpc !== undefined ? { round3aMaxRpc } : {}),
        ...(round3aPrepareMs !== undefined ? { round3aPrepareMs } : {}),
        ...(round3aBuildMs !== undefined ? { round3aBuildMs } : {}),
        ...(round3aCompileMs !== undefined ? { round3aCompileMs } : {}),
        ...(round3aTemplateMs !== undefined ? { round3aTemplateMs } : {}),
        ...(round3aRpcWaves !== undefined ? { round3aRpcWaves } : {}),
        ...(round3aRetryTail !== undefined ? { round3aRetryTail } : {}),
        ...(round3aFallbackCount !== undefined ? { round3aFallbackCount } : {}),
        ...(round3aRpcCriticalPathMs !== undefined ? { round3aRpcCriticalPathMs } : {}),
        ...(round3aDecodeMs !== undefined ? { round3aDecodeMs } : {}),
        ...(round3aLocalExecMs !== undefined ? { round3aLocalExecMs } : {}),
        ...(round3aTrialsRun !== undefined ? { round3aTrialsRun } : {}),
        ...(round3aL2Reads !== undefined ? { round3aL2Reads } : {}),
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
        finalSim: resA.diagnostics?.finalSimSuccessCount ?? 0,
        submitted: winningWave ? 1 : 0,
      });
      const enrichedDiagnostics: BackrunEvaluationDiagnostics = {
        ...(resA.diagnostics ?? {
          cyclesTested: resA.distinctCycles.length,
          trialsSimulated: 0,
          bestGrossWeth: 0n,
          bestGasUsed: 0n,
        }),
        ...(coarseAmountsByCycle ? { coarseAmountsByCycle } : {}),
        ...(coarseWinnerEnumRank !== undefined ? { coarseWinnerEnumRank } : {}),
        ...(round3aLocalExecMs !== undefined ? { round3aLocalExecMs } : {}),
        ...(round3aTrialsRun !== undefined ? { round3aTrialsRun } : {}),
        ...(round3aL2Reads !== undefined ? { round3aL2Reads } : {}),
        actualCompiles: primaryCompilationMetrics.actualCompiles,
        templateReuses: primaryCompilationMetrics.templateReuses,
        batchFallbacks: primaryCompilationMetrics.batchFallbacks,
        perCycleFallbacks: primaryCompilationMetrics.perCycleFallbacks,
        round2Funnel,
      };
      const recordingFacts: BackrunRecordingFacts = Object.freeze({
        r2Quotes: r2QuoteFacts,
        ...(resA.enumRes.enumTableFacts && resA.enumRes.enumTableFacts.length > 0
          ? { enumTable: resA.enumRes.enumTableFacts }
          : {}),
        enumCandidates: primaryEnumCandidateFacts,
        cycleExecutions: primaryCycleExecutionFacts,
        compilation: primaryCompilationMetrics,
      });

      if (!winningWave) {
        const finalErrorMessage =
          resA.errorMessage ??
          (resA.outcome === "rpc_error"
            ? formatStructuredEvalError(resA.round3bMs !== undefined ? "r3b" : "r3a", "rpc_error_unspecified")
            : undefined);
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
          recordingFacts,
          ...(bucketBSummary ? { bucketB: bucketBSummary } : {}),
          ...(finalErrorMessage ? { errorMessage: finalErrorMessage } : {}),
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
        recordingFacts,
        ...(bucketBSummary ? { bucketB: bucketBSummary } : {}),
        timingsMs: baseTimings,
      };
  }
}

export function formatEthWei(wei: bigint): string {
  return ethers.formatEther(wei);
}

export type SettlementOpcode = 0x16 | 0x17 | 0x12 | 0x08 | 0x10;

/**
 * Derives the exact on-chain settlement opcode from the actual verified execution mode (`P0-D6`).
 */
export function resolveSettlementOpcode(
  sweepMode: WethSweepEncodingMode | undefined,
  packedCycleCount = 1,
  bribeMode?: "coinbase-transfer" | "gas-priority-fee",
): SettlementOpcode | undefined {
  if (packedCycleCount >= 2) return 0x16;
  if (sweepMode === "v5-dynamic-0x17") return 0x17;
  if (sweepMode === "v3-fast-0x12") return 0x12;
  if (sweepMode === "priority-fee-0x08") return 0x08;
  if (sweepMode === "v2-native-0x10") return 0x10;
  if (bribeMode === "gas-priority-fee") return 0x08;
  return undefined;
}

/**
 * Merges per-route `(key, version)` pairs into a deterministic deduplicated union (`P0-02`),
 * retaining the highest monotonic version observed for any shared key across packed `0x16` cycles.
 */
export function mergeQuoteDependencyVersions(
  lists: ReadonlyArray<ReadonlyArray<readonly [string, number]> | undefined>,
): ReadonlyArray<readonly [string, number]> {
  const byKey = new Map<string, number>();
  for (const list of lists) {
    if (!list) continue;
    for (const [rawKey, rawVer] of list) {
      if (typeof rawKey !== "string" || rawKey.length === 0) continue;
      if (typeof rawVer !== "number" || !Number.isFinite(rawVer)) continue;
      const prev = byKey.get(rawKey);
      if (prev === undefined || rawVer > prev) {
        byKey.set(rawKey, rawVer);
      }
    }
  }
  return Object.freeze(
    [...byKey.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([k, v]) => Object.freeze([k, v] as const)),
  );
}

export interface HotEngineProfitableCandidate {
  readonly cycleIndex: number;
  readonly edgeIds: readonly string[];
  readonly conflictResources?: readonly string[];
  readonly profitToken: string;
  readonly flashToken?: string;
  readonly tailConversionEdgeId?: string;
  readonly amountInWeth: string | bigint;
  readonly amountInRaw?: string | bigint;
  readonly grossProfitWeth: string | bigint;
  readonly grossProfitRaw?: string | bigint;
  readonly estNetWei?: string | bigint;
  readonly gasUsed: string | bigint;
  readonly preRefundInnerGasUsed?: string | bigint;
  readonly standaloneTxGasMeasured?: boolean;
  readonly preProfitTokenBalance?: string | bigint;
  readonly executeCalldataHex: string;
  readonly pinnedVenueVersions?: ReadonlyArray<readonly [string, number]>;
  readonly sharedStateVersions?: ReadonlyArray<readonly [string, number]>;
  /** Optional plan/sim attached by TS RFQ or cold fallback lane for static gas lowering (`P0-D6`). */
  readonly resolvedPlan?: ResolvedPlan;
  readonly simResult?: EthSimulateV1SimulationResult;
}

export interface VictimRuntimeSettlementContext {
  readonly executorAddress: string;
  readonly ownerAddress: string;
  readonly executorRuntimeCode?: string;
  readonly preferRawEntry?: boolean;
  readonly bribeBps: bigint;
  readonly minNetProfitWei: bigint;
  readonly walletFloorWei?: bigint;
  readonly standingMarkerPath: string;
  readonly simulator?: Pick<
    EthSimulateV1Simulator,
    "simulateScriptExecution"
  > &
    Partial<Pick<EthSimulateV1Simulator, "tryLowerProfitablePlan">>;
}

export interface SettleFusedHotPipelineCandidatesVictimRuntimeLike {
  readonly graph: Pick<BackrunOverlayGraph, "getEdge" | "valueTokenInWeth"> &
    Partial<
      Pick<
        BackrunOverlayGraph,
        | "getPublicQuote"
        | "wethToTokenAmount"
        | "currentSourceBlockHash"
        | "currentSourceGeneration"
        | "graphGeneration"
      >
    >;
  readonly settlementContext?: VictimRuntimeSettlementContext;
}

export interface SettleFusedHotPipelineCandidatesInput {
  readonly candidates: readonly (WarmProfitableCandidatePayload | HotEngineProfitableCandidate)[];
  readonly head: BackrunBlockHeader;
  /** Optional 1-way Rust handoff event supplying stream/block/baseFee/balance/stateDiff defaults. */
  readonly event?: ProfitOrRfqHandoffEvent;
  /** Optional runtime handle supplying graph, simulator, executor, bribeBps, walletFloorWei, and standingMarkerPath. */
  readonly victimRuntime?: SettleFusedHotPipelineCandidatesVictimRuntimeLike;
  readonly targetBlock?: number;
  readonly nextBaseFee?: bigint;
  readonly streamName?: string;
  readonly snapshotSeq?: number;
  readonly sourceGeneration?: number;
  readonly wave?: 1 | 2;
  readonly cancelGen?: number;
  readonly replacementUuid?: string;
  readonly logicalReplacementUuid?: string;
  readonly victimTxHash?: string;
  readonly walletBalance?: bigint;
  readonly walletFloorWei?: bigint;
  readonly minNetProfitWei?: bigint;
  readonly bribeBps?: bigint;
  readonly executorAddress?: string;
  readonly ownerAddress?: string;
  readonly executorRuntimeCode?: string;
  readonly preferRawEntry?: boolean;
  readonly multiCyclePackingEnabled?: boolean;
  readonly standingMarkerPath?: string;
  readonly graph?: Pick<
    BackrunOverlayGraph,
    "getEdge" | "valueTokenInWeth"
  > &
    Partial<
      Pick<
        BackrunOverlayGraph,
        | "getPublicQuote"
        | "wethToTokenAmount"
        | "currentSourceBlockHash"
        | "currentSourceGeneration"
        | "graphGeneration"
      >
    >;
  readonly simulator?: Pick<
    EthSimulateV1Simulator,
    "simulateScriptExecution"
  > &
    Partial<Pick<EthSimulateV1Simulator, "tryLowerProfitablePlan">>;
  readonly extraStateDiff?: SanitizedStateDiffOverrides;
  readonly feeRecipient?: string;
  readonly evalMs?: number;
  readonly allowSyntheticPackedSettlement?: boolean;
  /** Optional public quote map for dynamic RFQ / public overlay `quoteGuard` checks (`P0-D6`). */
  readonly publicQuoteMap?: ReadonlyMap<string, PublicOverlayQuote>;
  /** Optional Rust authoritative quote-dependency freshness checker (`P0-02`). */
  readonly validateQuoteDependencies?: (
    req: QuoteDependencyCheckRequest,
  ) => QuoteDependencyCheckResult;
  readonly connectionEpoch?: number;
  readonly quoteExpiryMs?: number;
  readonly frameDeadlineMs?: number;
  /** Simple 0-arg quote freshness guard (e.g. from `builder-state-stream-trigger.ts`). */
  readonly quoteGuard?: () => string | null;
  /** Optional custom per-route freshness guard invoked alongside public quote + Rust version checks. */
  readonly checkQuoteValidity?: (
    edgeIds: readonly string[],
    pinnedVenueVersions: ReadonlyArray<readonly [string, number]>,
    sharedStateVersions: ReadonlyArray<readonly [string, number]>,
  ) => string | null;
  /** Active incumbent route metadata for Seat #1 / `priorIncumbentReevaluated` accounting (`P0-B7`). */
  readonly priorIncumbent?: {
    readonly routeKey?: string;
    readonly edgeIds?: readonly string[];
  } | null;
  readonly priorIncumbentRouteKey?: string;
  readonly incumbentRouteEdgeIds?: readonly string[];
  readonly priorIncumbentReevaluated?: boolean;
  readonly signal?: AbortSignal;
  readonly deadlineAtMs?: number;
}

export interface SettleFusedHotPipelineCandidatesResult {
  readonly outcome: BackrunEvaluationOutcome;
  readonly winningWave?: BackrunEvaluatedWave;
  readonly settlementOpcode?: SettlementOpcode;
  readonly routes: readonly (readonly string[])[];
  readonly pinnedVenueVersions: ReadonlyArray<readonly [string, number]>;
  readonly sharedStateVersions: ReadonlyArray<readonly [string, number]>;
  readonly standingBlocked: boolean;
  readonly bestGrossWeth: bigint;
  readonly bestGasUsed: bigint;
}

function parseHotCandidateBigInt(
  raw: string | bigint | number | undefined,
  fallback = 0n,
): bigint {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return BigInt(Math.trunc(raw));
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^-?\d+$/.test(trimmed) || /^0x[0-9a-f]+$/i.test(trimmed)) {
      try {
        return BigInt(trimmed);
      } catch {
        return fallback;
      }
    }
  }
  return fallback;
}

function isBetterSettledWave(
  candidate: BackrunEvaluatedWave,
  currentBest: BackrunEvaluatedWave | undefined,
): boolean {
  if (!currentBest) return true;
  if (candidate.coinbaseBidWei !== currentBest.coinbaseBidWei) {
    return candidate.coinbaseBidWei > currentBest.coinbaseBidWei;
  }
  if (candidate.expectedNetProfitWei !== currentBest.expectedNetProfitWei) {
    return candidate.expectedNetProfitWei > currentBest.expectedNetProfitWei;
  }
  if (candidate.gasUsed !== currentBest.gasUsed) {
    return candidate.gasUsed < currentBest.gasUsed;
  }
  return candidate.expectedGrossProfitWeth > currentBest.expectedGrossProfitWeth;
}

/**
 * Unified 1-way TS settlement lane (`ARCH-03`, `P0-02`, `P0-B4`, `P0-B7`, `P0-D6`) supporting:
 *   - Wave 1 immediate warm candidates from Rust `ProfitOrRfqHandoffEvent`;
 *   - Wave 2 combined warm + dynamic RFQ candidates packed cleanly into `0x16` (`A+B+C`)
 *     with exact union of `(pinnedVenueVersions, sharedStateVersions)`.
 *
 * Enforces all `P0-D6` invariants:
 *   1. `conservativeStandaloneGasFromBatch` whenever `!standaloneTxGasMeasured`;
 *   2. Compares ALL settled candidates by `coinbaseBidWei` (never early-breaks on first `estNetWei`);
 *   3. Derives accurate `settlementOpcode` (`0x16`/`0x17`/`0x12`/`0x08`/`0x10`) from actual sweep mode;
 *   4. Applies `quoteGuard` (public quotes + Rust `validateQuoteDependencies`), `walletFloorWei`,
 *      and `runFinalSimWithLowering` / `tryLowerProfitablePlan` static gas lowering when eligible;
 *   5. Preserves `preProfitTokenBalance` (`P0-B4`) and populates `priorIncumbentReevaluated` (`P0-B7`).
 */
export async function settleFusedHotPipelineCandidates(
  input: SettleFusedHotPipelineCandidatesInput,
): Promise<SettleFusedHotPipelineCandidatesResult> {
  if (input.candidates.length === 0) {
    return {
      outcome: "no_profitable_amount",
      routes: [],
      pinnedVenueVersions: Object.freeze([]),
      sharedStateVersions: Object.freeze([]),
      standingBlocked: false,
      bestGrossWeth: 0n,
      bestGasUsed: 0n,
    };
  }

  const ev = input.event;
  const ctx = input.victimRuntime?.settlementContext;
  const resolvedGraph = input.graph ?? input.victimRuntime?.graph;
  if (!resolvedGraph) {
    throw new Error("settleFusedHotPipelineCandidates requires graph or victimRuntime");
  }
  const resolvedStreamName = input.streamName ?? ev?.streamName ?? "state-stream";
  const resolvedTargetBlock = input.targetBlock ?? ev?.targetBlock ?? input.head.number + 1;
  const resolvedSnapshotSeq = input.snapshotSeq ?? ev?.snapshotSeq ?? 0;
  const resolvedSourceGeneration =
    input.sourceGeneration ??
    ev?.graphGeneration ??
    resolvedGraph.graphGeneration ??
    resolvedGraph.currentSourceGeneration ??
    input.head.number;
  const resolvedNextBaseFee =
    input.nextBaseFee ??
    (ev?.nextBaseFeeWei !== undefined
      ? parseHotCandidateBigInt(ev.nextBaseFeeWei, input.head.baseFeePerGas)
      : (nextBlockBaseFee(input.head) ?? input.head.baseFeePerGas));
  const resolvedWalletBalance =
    input.walletBalance ??
    (ev?.ownerEthBalanceWei !== undefined ? parseHotCandidateBigInt(ev.ownerEthBalanceWei, 0n) : 0n);
  const resolvedWalletFloorWei = input.walletFloorWei ?? ctx?.walletFloorWei;
  const resolvedMinNetProfitWei = input.minNetProfitWei ?? ctx?.minNetProfitWei ?? 0n;
  const resolvedBribeBps = input.bribeBps ?? ctx?.bribeBps ?? 9_000n;
  const resolvedExecutorAddress = input.executorAddress ?? ctx?.executorAddress ?? ADDR.WETH;
  const resolvedOwnerAddress = input.ownerAddress ?? ctx?.ownerAddress ?? resolvedExecutorAddress;
  const resolvedExecutorRuntimeCode = input.executorRuntimeCode ?? ctx?.executorRuntimeCode;
  const resolvedStandingMarkerPath = input.standingMarkerPath ?? ctx?.standingMarkerPath ?? "";
  const resolvedSimulator = input.simulator ?? ctx?.simulator;
  const resolvedExtraStateDiff =
    input.extraStateDiff ?? (ev?.mergedStateDiff as SanitizedStateDiffOverrides | undefined);
  const resolvedEvalMs = input.evalMs ?? ev?.evalMs ?? 0;
  const resolvedConnectionEpoch = input.connectionEpoch ?? ev?.connectionEpoch;
  const resolvedQuoteExpiryMs = input.quoteExpiryMs ?? ev?.quoteExpiryMs;
  const resolvedFrameDeadlineMs = input.frameDeadlineMs ?? ev?.frameDeadlineMs;
  const resolvedDeadlineAtMs =
    input.deadlineAtMs ??
    (resolvedFrameDeadlineMs !== undefined && resolvedQuoteExpiryMs !== undefined
      ? Math.min(resolvedFrameDeadlineMs, resolvedQuoteExpiryMs)
      : (resolvedFrameDeadlineMs ?? resolvedQuoteExpiryMs));

  const nativeSweep = supportsBotVmNativeCoinbaseSweep(resolvedExecutorRuntimeCode);
  const fastV3Sweep = supportsBotVmV3FastOpcodes(resolvedExecutorRuntimeCode);
  const v5DynamicSweep = supportsBotVmV5DynamicSweep(resolvedExecutorRuntimeCode);
  const v4TrySubscripts = supportsBotVmV4TrySubscripts(resolvedExecutorRuntimeCode);
  const preferRawEntry = input.preferRawEntry ?? ctx?.preferRawEntry ?? true;
  const waveNum: 1 | 2 = input.wave ?? 1;
  const headHashLower = input.head.hash.toLowerCase();
  const replacementUuid =
    input.replacementUuid ??
    input.logicalReplacementUuid ??
    ev?.logicalReplacementUuid ??
    formatLogicalReplacementUuid(resolvedStreamName, resolvedTargetBlock, input.cancelGen ?? 0);
  const victimTxHash =
    input.victimTxHash ?? ethers.id(`${replacementUuid}:${resolvedSnapshotSeq}`);

  const resolvedIncumbentEdgeIds =
    input.incumbentRouteEdgeIds ?? input.priorIncumbent?.edgeIds;
  const resolvedIncumbentRouteKey =
    input.priorIncumbentRouteKey ??
    input.priorIncumbent?.routeKey ??
    (resolvedIncumbentEdgeIds && resolvedIncumbentEdgeIds.length > 0
      ? canonicalCycleRouteKey(resolvedIncumbentEdgeIds)
      : undefined);

  const standingAllowed = (edgeIds: readonly string[]): boolean =>
    evaluateStandingGuard(
      edgeIds.map((id) => {
        const te = resolvedGraph.getEdge(id)?.tokenEdge;
        return te
          ? {
              leavesStandingPosition: te.leavesStandingPosition,
              slotKind: te.slotKind,
              protocolAction: te.protocolAction,
            }
          : { leavesStandingPosition: true };
      }),
      resolvedStandingMarkerPath,
    ).allowed;

  const resolvePinnedPublicQuotes = (edgeIds: readonly string[]): readonly PublicOverlayQuote[] => {
    const out: PublicOverlayQuote[] = [];
    for (const eid of edgeIds) {
      const fromMap = input.publicQuoteMap?.get(eid);
      const fromGraph = fromMap ?? resolvedGraph.getPublicQuote?.(eid);
      if (fromGraph && "program" in fromGraph) {
        out.push(fromGraph);
      }
    }
    return out;
  };

  const buildQuoteGuard = (
    edgeIds: readonly string[],
    pinnedVenueVersions: ReadonlyArray<readonly [string, number]>,
    sharedStateVersions: ReadonlyArray<readonly [string, number]>,
  ): { readonly checkQuoteValidity?: () => string | null } => {
    const pinnedPublic = resolvePinnedPublicQuotes(edgeIds);
    // `P0-08B`: validate every single candidate (or packed `0x16` wave) strictly against its OWN
    // `(pinnedVenueVersions, sharedStateVersions)` plus frame-level checks — NEVER a global union!
    const hasRustDepValidator =
      input.validateQuoteDependencies !== undefined &&
      resolvedConnectionEpoch !== undefined;
    const hasFrameQuoteGuard = input.quoteGuard !== undefined;
    const hasCustomCheck = input.checkQuoteValidity !== undefined;
    if (pinnedPublic.length === 0 && !hasRustDepValidator && !hasFrameQuoteGuard && !hasCustomCheck) {
      return {};
    }
    return {
      checkQuoteValidity: () => {
        if (pinnedPublic.length > 0) {
          const curHash = resolvedGraph.currentSourceBlockHash;
          const curGen = resolvedGraph.currentSourceGeneration;
          if (
            (curHash !== undefined && curHash !== "" && curHash !== headHashLower) ||
            (curGen !== undefined && curGen > 0 && curGen !== resolvedSourceGeneration)
          ) {
            return "stale_public_overlay";
          }
          const minExpiryCutoff = Math.max(Date.now(), (input.head.timestamp + 12) * 1000);
          for (const q of pinnedPublic) {
            if (resolvedGraph.getPublicQuote && resolvedGraph.getPublicQuote(q.edgeId) !== q) {
              return "quote_withdrawn";
            }
            if (q.expiresAtMs <= minExpiryCutoff) {
              return "quote_withdrawn";
            }
          }
        }
        if (hasRustDepValidator) {
          const depRes = input.validateQuoteDependencies!({
            streamName: resolvedStreamName,
            targetBlock: resolvedTargetBlock,
            headHash: headHashLower,
            graphGeneration: ev?.graphGeneration ?? resolvedSourceGeneration,
            connectionEpoch: resolvedConnectionEpoch!,
            pinnedVenueVersions,
            sharedStateVersions,
            quoteExpiryMs: resolvedQuoteExpiryMs ?? Number.MAX_SAFE_INTEGER,
            frameDeadlineMs: resolvedFrameDeadlineMs ?? Number.MAX_SAFE_INTEGER,
          });
          if (!depRes.valid) {
            return depRes.reason ?? "quote_dependency_stale";
          }
        }
        if (hasFrameQuoteGuard) {
          const frameReason = input.quoteGuard!();
          if (frameReason) return frameReason;
        }
        if (hasCustomCheck) {
          const customReason = input.checkQuoteValidity!(
            edgeIds,
            pinnedVenueVersions,
            sharedStateVersions,
          );
          if (customReason) return customReason;
        }
        return null;
      },
    };
  };

  interface ParsedHotCandidate {
    readonly raw: HotEngineProfitableCandidate;
    readonly cycleIndex: number;
    readonly edgeIds: readonly string[];
    readonly conflictResources: readonly string[];
    readonly profitToken: string;
    readonly amountInWeth: bigint;
    readonly grossProfitWeth: bigint;
    readonly grossProfitRaw: bigint;
    readonly estNetWei: bigint;
    readonly gasUsed: bigint;
    readonly preRefundInnerGasUsed?: bigint;
    readonly preProfitTokenBalance?: bigint;
    readonly standaloneTxGasMeasured: boolean;
    readonly executeCalldataHex: string;
    readonly pinnedVenueVersions: ReadonlyArray<readonly [string, number]>;
    readonly sharedStateVersions: ReadonlyArray<readonly [string, number]>;
    readonly resolvedPlan?: ResolvedPlan;
    readonly simResult?: EthSimulateV1SimulationResult;
  }

  let bestGrossWeth = 0n;
  let bestGasUsed = 0n;
  let standingBlocked = false;
  let quoteGuardRejectedAny = false;
  const parsed: ParsedHotCandidate[] = [];

  for (const rawCand of input.candidates) {
    const cand = rawCand as HotEngineProfitableCandidate;
    const profitTokenLower = cand.profitToken.toLowerCase();
    const isWethProfit = profitTokenLower === WETH_LOWER;
    let grossProfitWeth = parseHotCandidateBigInt(cand.grossProfitWeth);
    let grossProfitRaw: bigint;
    if (isWethProfit) {
      grossProfitRaw =
        cand.grossProfitRaw !== undefined
          ? parseHotCandidateBigInt(cand.grossProfitRaw)
          : grossProfitWeth;
    } else if (cand.grossProfitRaw !== undefined) {
      grossProfitRaw = parseHotCandidateBigInt(cand.grossProfitRaw);
      const valuedFromRaw =
        grossProfitRaw > 0n
          ? resolvedGraph.valueTokenInWeth?.(profitTokenLower, grossProfitRaw)
          : undefined;
      if (valuedFromRaw != null && valuedFromRaw > 0n) {
        grossProfitWeth = valuedFromRaw;
      } else if (grossProfitWeth <= 0n || grossProfitWeth === grossProfitRaw) {
        // Fail closed: raw non-WETH token units MUST NEVER be treated as WETH wei.
        continue;
      }
    } else {
      // Native Rust `WarmProfitableCandidatePayload` already converts non-WETH profit to WETH wei
      // in `cand.grossProfitWeth` and omits `cand.grossProfitRaw`; NEVER re-value `grossProfitWeth`.
      if (grossProfitWeth <= 0n) continue;
      grossProfitRaw = resolvedGraph.wethToTokenAmount?.(profitTokenLower, grossProfitWeth) ?? 0n;
    }
    const executedEdgeIds =
      cand.tailConversionEdgeId !== undefined
        ? [...cand.edgeIds, cand.tailConversionEdgeId]
        : [...cand.edgeIds];
    const firstEdge = executedEdgeIds.length > 0 ? resolvedGraph.getEdge(executedEdgeIds[0]!) : undefined;
    const explicitFlashToken = cand.flashToken ?? firstEdge?.tokenIn;
    const flashTokenLower = (explicitFlashToken ?? cand.profitToken).toLowerCase();
    const amountInRaw =
      cand.amountInRaw !== undefined ? parseHotCandidateBigInt(cand.amountInRaw) : 0n;
    let amountInWeth = parseHotCandidateBigInt(cand.amountInWeth);
    if (
      flashTokenLower !== WETH_LOWER &&
      cand.amountInRaw !== undefined &&
      amountInRaw > 0n &&
      (explicitFlashToken !== undefined || amountInWeth <= 0n)
    ) {
      const valuedIn = resolvedGraph.valueTokenInWeth?.(flashTokenLower, amountInRaw);
      if (valuedIn != null && valuedIn > 0n) {
        amountInWeth = valuedIn;
      }
    }
    const rawGasUsed = parseHotCandidateBigInt(cand.gasUsed);
    const standaloneTxGasMeasured = cand.standaloneTxGasMeasured === true;
    const effectiveGasUsed =
      rawGasUsed > 0n
        ? standaloneTxGasMeasured
          ? rawGasUsed
          : conservativeStandaloneGasFromBatch(rawGasUsed, cand.executeCalldataHex)
        : 0n;

    if (grossProfitWeth > bestGrossWeth) {
      bestGrossWeth = grossProfitWeth;
      bestGasUsed = effectiveGasUsed;
    }
    if (executedEdgeIds.length === 0 || grossProfitWeth <= 0n || effectiveGasUsed <= 0n) continue;
    if (!standingAllowed(executedEdgeIds)) {
      standingBlocked = true;
      continue;
    }

    const pinnedVenueVersions = mergeQuoteDependencyVersions([cand.pinnedVenueVersions]);
    const sharedStateVersions = mergeQuoteDependencyVersions([cand.sharedStateVersions]);
    const guard = buildQuoteGuard(executedEdgeIds, pinnedVenueVersions, sharedStateVersions);
    if (guard.checkQuoteValidity?.()) {
      quoteGuardRejectedAny = true;
      continue;
    }

    const baseGasCost = effectiveGasUsed * resolvedNextBaseFee;
    const rawEstNet =
      isWethProfit && cand.estNetWei !== undefined && standaloneTxGasMeasured
        ? parseHotCandidateBigInt(cand.estNetWei)
        : grossProfitWeth - baseGasCost;
    const preRefundInnerGasUsed =
      cand.preRefundInnerGasUsed !== undefined
        ? parseHotCandidateBigInt(cand.preRefundInnerGasUsed)
        : undefined;
    const preProfitTokenBalance =
      cand.preProfitTokenBalance !== undefined
        ? parseHotCandidateBigInt(cand.preProfitTokenBalance)
        : undefined;
    const resSet = new Set<string>();
    if (Array.isArray(cand.conflictResources)) {
      for (const r of cand.conflictResources) {
        if (typeof r === "string" && r.length > 0) resSet.add(r.toLowerCase());
      }
    }
    for (const eid of executedEdgeIds) {
      const edgeRec = resolvedGraph.getEdge(eid);
      if (edgeRec) {
        resSet.add(edgeRec.instanceKey.toLowerCase());
        for (const r of edgeRec.resources) resSet.add(r.toLowerCase());
        for (const cr of edgeRec.conflictResources) resSet.add(cr.toLowerCase());
      } else if (resSet.size === 0) {
        resSet.add(eid.toLowerCase());
      }
    }
    parsed.push({
      raw: cand,
      cycleIndex: cand.cycleIndex,
      edgeIds: Object.freeze(executedEdgeIds),
      conflictResources: Object.freeze([...resSet]),
      profitToken: cand.profitToken,
      amountInWeth,
      grossProfitWeth,
      grossProfitRaw,
      estNetWei: rawEstNet,
      gasUsed: effectiveGasUsed,
      ...(preRefundInnerGasUsed !== undefined ? { preRefundInnerGasUsed } : {}),
      ...(preProfitTokenBalance !== undefined ? { preProfitTokenBalance } : {}),
      standaloneTxGasMeasured,
      executeCalldataHex: cand.executeCalldataHex,
      pinnedVenueVersions,
      sharedStateVersions,
      ...(cand.resolvedPlan ? { resolvedPlan: cand.resolvedPlan } : {}),
      ...(cand.simResult ? { simResult: cand.simResult } : {}),
    });
  }

  if (parsed.length === 0) {
    return {
      outcome: standingBlocked
        ? "standing_position_unauthorized"
        : quoteGuardRejectedAny
          ? "final_verification_failed"
          : "no_profitable_amount",
      routes: [],
      pinnedVenueVersions: Object.freeze([]),
      sharedStateVersions: Object.freeze([]),
      standingBlocked,
      bestGrossWeth,
      bestGasUsed,
    };
  }

  const priorIncumbentWaveMeta =
    resolvedIncumbentRouteKey !== undefined
      ? {
          priorIncumbentRouteKey: resolvedIncumbentRouteKey,
          priorIncumbentReevaluated:
            input.priorIncumbentReevaluated ??
            parsed.some((c) => canonicalCycleRouteKey(c.edgeIds) === resolvedIncumbentRouteKey),
        }
      : input.priorIncumbentReevaluated !== undefined
        ? { priorIncumbentReevaluated: input.priorIncumbentReevaluated }
        : {};

  // Pre-sort deterministically by exact BigInt `estNetWei` desc (safe > MAX_SAFE_INTEGER),
  // then evaluate ALL surviving candidates and choose strictly by highest `coinbaseBidWei` (`P0-D6`).
  parsed.sort((a, b) => {
    if (b.estNetWei !== a.estNetWei) return b.estNetWei > a.estNetWei ? 1 : -1;
    if (b.grossProfitWeth !== a.grossProfitWeth) return b.grossProfitWeth > a.grossProfitWeth ? 1 : -1;
    return a.cycleIndex - b.cycleIndex;
  });

  const buildSingleCycleWave = (
    cand: ParsedHotCandidate,
    overrides?: {
      readonly executeCalldataHex?: string;
      readonly gasUsed?: bigint;
      readonly preRefundInnerGasUsed?: bigint;
      readonly preProfitTokenBalance?: bigint;
      readonly grossProfitWeth?: bigint;
      readonly grossProfitRaw?: bigint;
      readonly loweringReceipt?: StaticLoweringSimReceipt;
    },
  ): BackrunEvaluatedWave | null => {
    const calldataHex = overrides?.executeCalldataHex ?? cand.executeCalldataHex;
    const rawSwapGasUsed = overrides?.gasUsed ?? cand.gasUsed;
    const grossWeth = overrides?.grossProfitWeth ?? cand.grossProfitWeth;
    const grossRaw = overrides?.grossProfitRaw ?? cand.grossProfitRaw;
    const preWethBal = overrides?.preProfitTokenBalance ?? cand.preProfitTokenBalance;
    const preRefundInner = overrides?.preRefundInnerGasUsed ?? cand.preRefundInnerGasUsed;
    const paymentInput = {
      profitToken: cand.profitToken,
      rawSwapGasUsed,
      nextBaseFee: resolvedNextBaseFee,
      grossProfitWeth: grossWeth,
      minNetProfitWei: resolvedMinNetProfitWei,
      bribeBps: resolvedBribeBps,
      walletBalance: resolvedWalletBalance,
      ...(resolvedWalletFloorWei !== undefined ? { walletFloorWei: resolvedWalletFloorWei } : {}),
      ...(preWethBal !== undefined ? { preWethBalance: preWethBal } : {}),
      executeCalldataHex: calldataHex,
      nativeSweepSupported: nativeSweep,
      fastV3SweepSupported: fastV3Sweep,
      dynamicShareSweepSupported: v5DynamicSweep,
      preferDynamicShareSweep: v5DynamicSweep,
      useRawEntry: preferRawEntry,
      ...(preRefundInner !== undefined ? { preRefundInnerGasUsed: preRefundInner } : {}),
    };
    const decision = settleVerifiedExecution(paymentInput);
    if (!decision) return null;
    const sweep = decision.wethPayment
      ? encodeWethPayment(decision.wethPayment, resolvedExecutorAddress, resolvedOwnerAddress)
      : undefined;
    const opcode = resolveSettlementOpcode(sweep?.mode, 1, decision.bribeMode);
    const guard = buildQuoteGuard(
      cand.edgeIds,
      cand.pinnedVenueVersions,
      cand.sharedStateVersions,
    );
    if (guard.checkQuoteValidity?.()) return null;
    return {
      wave: waveNum,
      victimTxHash,
      targetBlock: resolvedTargetBlock,
      replacementUuid,
      parentBlockHash: headHashLower,
      originHeadNumber: input.head.number,
      sourceGeneration: resolvedSourceGeneration,
      victimSource: "builder-state-stream",
      bucket: "state-stream",
      ...priorIncumbentWaveMeta,
      ...guard,
      edgeIds: cand.edgeIds,
      amountInWeth: cand.amountInWeth,
      profitToken: cand.profitToken,
      expectedGrossProfitRaw: grossRaw,
      expectedGrossProfitWeth: grossWeth,
      ...(decision.wethPayment
        ? { wethPayment: decision.wethPayment }
        : { tokenPaymentInput: Object.freeze(paymentInput) }),
      bribeMode: decision.bribeMode,
      maxPriorityFeePerGas: decision.maxPriorityFeePerGas,
      nativeSweepSupported: nativeSweep,
      fastV3SweepSupported: fastV3Sweep,
      dynamicShareSweepSupported: v5DynamicSweep,
      ...(decision.wethPayment?.input.preWethBalance !== undefined
        ? { preWethBalance: decision.wethPayment.input.preWethBalance }
        : preWethBal !== undefined
          ? { preWethBalance: preWethBal }
          : {}),
      ...(overrides?.loweringReceipt
        ? {
            loweredMode: overrides.loweringReceipt.mode,
            loweredSavedGas: overrides.loweringReceipt.savedGas,
          }
        : {}),
      executeCalldataHex: calldataHex,
      sweepCalldataHex: sweep?.calldataHex ?? calldataHex,
      ...(sweep ? { sweepMode: sweep.mode } : {}),
      ...(opcode !== undefined ? { settlementOpcode: opcode } : {}),
      settledRoutes: Object.freeze([cand.edgeIds]),
      ...(cand.pinnedVenueVersions.length > 0
        ? { pinnedVenueVersions: cand.pinnedVenueVersions }
        : {}),
      ...(cand.sharedStateVersions.length > 0
        ? { sharedStateVersions: cand.sharedStateVersions }
        : {}),
      expectedBaseGasCostWei: decision.baseGasCostWei,
      coinbaseBidWei: decision.coinbaseBidWei,
      expectedNetProfitWei: decision.expectedNetProfitWei,
      gasUsed: decision.totalGasUsed,
      nextBaseFeePerGas: resolvedNextBaseFee,
      evalMs: resolvedEvalMs,
    };
  };

  let primaryCandidate: ParsedHotCandidate | undefined;
  let primaryWave: BackrunEvaluatedWave | undefined;

  for (const cand of parsed) {
    const wave = buildSingleCycleWave(cand);
    if (!wave) continue;
    if (isBetterSettledWave(wave, primaryWave)) {
      primaryCandidate = cand;
      primaryWave = wave;
    }
  }

  // Optional static gas lowering (`P0-D6`) via `runFinalSimWithLowering` / `tryLowerProfitablePlan`
  // when a non-v4-compact dynamic/cold candidate carries a `ResolvedPlan` and budget permits.
  if (
    primaryCandidate &&
    primaryWave &&
    primaryCandidate.resolvedPlan &&
    primaryCandidate.simResult &&
    !isBotVmV4CompactDynamicScript(primaryCandidate.executeCalldataHex) &&
    resolvePinnedPublicQuotes(primaryCandidate.edgeIds).length === 0 &&
    resolvedSimulator?.tryLowerProfitablePlan &&
    !input.signal?.aborted &&
    (resolvedDeadlineAtMs === undefined || Date.now() + 90 <= resolvedDeadlineAtMs)
  ) {
    try {
      const lowerDeadlineMs =
        resolvedDeadlineAtMs !== undefined
          ? Math.min(resolvedDeadlineAtMs, Date.now() + 180)
          : Date.now() + 180;
      const loweredOutcome = await runFinalSimWithLowering<BackrunEvaluatedWave>({
        mode: "single-lowered",
        plan: primaryCandidate.resolvedPlan,
        unloweredSim: primaryCandidate.simResult,
        grossProfitWeth: primaryCandidate.grossProfitWeth,
        nextBaseFee: resolvedNextBaseFee,
        lowerProfitableSimulation: resolvedSimulator.tryLowerProfitablePlan.bind(resolvedSimulator),
        signal: input.signal ?? new AbortController().signal,
        loweringDeadlineAtMs: lowerDeadlineMs,
      });
      if (loweredOutcome.lowered && loweredOutcome.finalSim.success && loweredOutcome.finalSim.gasUsed > 0n) {
        const finalSim = loweredOutcome.finalSim as EthSimulateV1SimulationResult;
        const loweredGrossRaw = finalSim.grossProfit > 0n ? finalSim.grossProfit : primaryCandidate.grossProfitRaw;
        const loweredGrossWeth =
          primaryCandidate.profitToken.toLowerCase() === WETH_LOWER
            ? loweredGrossRaw
            : (resolvedGraph.valueTokenInWeth?.(primaryCandidate.profitToken.toLowerCase(), loweredGrossRaw) ??
                primaryCandidate.grossProfitWeth);
        const receipt = loweredOutcome.loweringReceipt ?? getStaticLoweringReceipt(finalSim);
        const simPreRefund = getPreRefundInnerGasUsed(finalSim);
        const loweredWave = buildSingleCycleWave(primaryCandidate, {
          executeCalldataHex: finalSim.calldata,
          gasUsed: finalSim.gasUsed,
          grossProfitWeth: loweredGrossWeth,
          grossProfitRaw: loweredGrossRaw,
          ...(simPreRefund !== undefined ? { preRefundInnerGasUsed: simPreRefund } : {}),
          ...(finalSim.preProfitTokenBalance !== undefined
            ? { preProfitTokenBalance: finalSim.preProfitTokenBalance }
            : {}),
          ...(receipt ? { loweringReceipt: receipt } : {}),
        });
        if (loweredWave && isBetterSettledWave(loweredWave, primaryWave)) {
          primaryWave = loweredWave;
        }
      }
    } catch {
      // Lowering timeout/failure falls back cleanly to already-verified `primaryWave`.
    }
  }

  if (!primaryWave || !primaryCandidate) {
    return {
      outcome: "net_profit_below_threshold",
      routes: [],
      pinnedVenueVersions: Object.freeze([]),
      sharedStateVersions: Object.freeze([]),
      standingBlocked,
      bestGrossWeth,
      bestGasUsed,
    };
  }

  // B06 / ARCH-03: Unified `0x16` (`A+B+C`) disjoint multi-cycle WETH packing across ALL
  // surviving candidates (warm Wave 1 OR combined warm + dynamic RFQ Wave 2) with exact union
  // of `(pinnedVenueVersions, sharedStateVersions)` (`P0-02`).
  if (
    input.multiCyclePackingEnabled &&
    v5DynamicSweep &&
    v4TrySubscripts &&
    primaryWave.profitToken?.toLowerCase() === WETH_LOWER &&
    parsed.length >= 2 &&
    !input.signal?.aborted
  ) {
    // `P0-08B`: Re-verify each candidate's OWN dependencies right before `0x16` selection so a
    // mid-settlement change to an unrelated candidate excludes ONLY that stale candidate rather
    // than poisoning fresh disjoint cycles, then union ONLY the cycles actually selected into `0x16`.
    const packCandidates: PackableCycleCandidate<ParsedHotCandidate>[] = parsed
      .filter((c) => {
        if (c.profitToken.toLowerCase() !== WETH_LOWER || c.grossProfitWeth <= 0n || c.estNetWei <= 0n) {
          return false;
        }
        const candGuard = buildQuoteGuard(
          c.edgeIds,
          c.pinnedVenueVersions,
          c.sharedStateVersions,
        );
        return !candGuard.checkQuoteValidity?.();
      })
      .map((c) => ({
        cycleIndex: c.cycleIndex,
        edgeIds: c.edgeIds,
        conflictResources: c.conflictResources,
        profitToken: c.profitToken,
        amountInWeth: c.amountInWeth,
        grossProfitWeth: c.grossProfitWeth,
        estNetWei: c.estNetWei,
        gasUsed: c.gasUsed,
        ...(c.preRefundInnerGasUsed !== undefined
          ? { preRefundInnerGasUsed: c.preRefundInnerGasUsed }
          : {}),
        ...(c.standaloneTxGasMeasured ? { standaloneTxGasMeasured: true } : {}),
        executeCalldataHex: c.executeCalldataHex,
        meta: c,
      }));
    const selected = selectDisjointWethCycles({
      multiCyclePackingEnabled: true,
      v5DynamicSweep: true,
      v4TrySubscripts: true,
      candidates: packCandidates,
      primaryCycleIndex: primaryCandidate.cycleIndex,
    });
    if (selected && selected.length >= 2) {
      try {
        const packedPayload = buildPackedMultiCyclePayload(selected, preferRawEntry);
        const mergedPinnedVenueVersions = mergeQuoteDependencyVersions(
          selected.map((s) => s.meta?.pinnedVenueVersions),
        );
        const mergedSharedStateVersions = mergeQuoteDependencyVersions(
          selected.map((s) => s.meta?.sharedStateVersions),
        );
        const mergedGuard = buildQuoteGuard(
          packedPayload.mergedEdgeIds,
          mergedPinnedVenueVersions,
          mergedSharedStateVersions,
        );
        if (standingAllowed(packedPayload.mergedEdgeIds) && !mergedGuard.checkQuoteValidity?.()) {
          let packedGrossWeth = 0n;
          let packedBilledTxGas = 0n;
          let packedPreRefundInnerGas: bigint | undefined;
          let packedPreWethBalance: bigint | undefined = primaryWave.preWethBalance;
          let packedSimOk = false;

          if (resolvedSimulator) {
            const simSource: CanonicalSource = {
              number: input.head.number,
              hash: input.head.hash,
              generation: resolvedSourceGeneration,
            };
            const simHeader: BlockScanObservedHeader = {
              number: input.head.number,
              hash: input.head.hash,
              parentHash: input.head.parentHash,
              timestamp: input.head.timestamp,
              baseFeePerGas: input.head.baseFeePerGas,
              gasUsed: input.head.gasUsed,
              gasLimit: input.head.gasLimit,
              transactionHashes: [],
            };
            const packedSim = await resolvedSimulator.simulateScriptExecution(
              {
                profitToken: ADDR.WETH,
                scriptHex: packedPayload.packedScriptHex,
              },
              {
                source: simSource,
                header: simHeader,
                captureAmountEvidence: false,
                prefixCalls: [],
                ...(isNonEmptyStateDiffOverrides(resolvedExtraStateDiff)
                  ? { extraStateDiffOverrides: resolvedExtraStateDiff }
                  : {}),
                ...(input.feeRecipient ? { blockFeeRecipient: input.feeRecipient } : {}),
                signal: input.signal ?? new AbortController().signal,
                deadlineAtMs: resolvedDeadlineAtMs ?? Date.now() + 250,
              },
            );
            if (packedSim.success && packedSim.grossProfit > 0n && packedSim.gasUsed > 0n) {
              packedGrossWeth = packedSim.grossProfit;
              packedBilledTxGas = packedSim.gasUsed;
              packedPreRefundInnerGas = getPreRefundInnerGasUsed(packedSim);
              packedPreWethBalance = packedSim.preProfitTokenBalance ?? primaryWave.preWethBalance;
              packedSimOk = true;
            }
          } else if (input.allowSyntheticPackedSettlement) {
            for (const s of selected) {
              packedGrossWeth += s.grossProfitWeth;
              packedBilledTxGas += s.gasUsed > 21_000n ? s.gasUsed - 21_000n : s.gasUsed;
            }
            packedBilledTxGas += 21_000n + BigInt(selected.length) * 8_000n;
            packedSimOk = packedGrossWeth > 0n && packedBilledTxGas > 0n;
          }

          if (packedSimOk) {
            const packedEval = evaluatePackedMultiCycleSettlement({
              payload: packedPayload,
              packedGrossWeth,
              packedBilledTxGas,
              ...(packedPreRefundInnerGas !== undefined ? { packedPreRefundInnerGas } : {}),
              ...(packedPreWethBalance !== undefined ? { preWethBalance: packedPreWethBalance } : {}),
              primarySingleBidWei: primaryWave.coinbaseBidWei,
              primarySingleNetWei: primaryWave.expectedNetProfitWei,
              ...(primaryWave.wethPayment?.input !== undefined
                ? { primarySingleInput: primaryWave.wethPayment.input }
                : {}),
              nextBaseFee: resolvedNextBaseFee,
              minNetProfitWei: resolvedMinNetProfitWei,
              bribeBps: resolvedBribeBps,
              walletBalance: resolvedWalletBalance,
              ...(resolvedWalletFloorWei !== undefined ? { walletFloorWei: resolvedWalletFloorWei } : {}),
              executorAddress: resolvedExecutorAddress,
              ownerAddress: resolvedOwnerAddress,
              nativeSweepSupported: nativeSweep,
              fastV3SweepSupported: fastV3Sweep,
              useRawEntry: preferRawEntry,
            });
            if (packedEval && !mergedGuard.checkQuoteValidity?.()) {
              const packedRoutes = Object.freeze(selected.map((s) => s.edgeIds));
              const packedWave: BackrunEvaluatedWave = {
                wave: waveNum,
                victimTxHash,
                targetBlock: resolvedTargetBlock,
                replacementUuid,
                parentBlockHash: headHashLower,
                originHeadNumber: input.head.number,
                sourceGeneration: resolvedSourceGeneration,
                victimSource: "builder-state-stream",
                bucket: "state-stream",
                ...priorIncumbentWaveMeta,
                ...mergedGuard,
                edgeIds: packedPayload.mergedEdgeIds,
                amountInWeth: packedPayload.totalAmountInWeth,
                profitToken: ADDR.WETH,
                expectedGrossProfitRaw: packedGrossWeth,
                expectedGrossProfitWeth: packedGrossWeth,
                wethPayment: packedEval.wethPayment,
                bribeMode: packedEval.decision.bribeMode,
                maxPriorityFeePerGas: packedEval.decision.maxPriorityFeePerGas,
                nativeSweepSupported: nativeSweep,
                fastV3SweepSupported: fastV3Sweep,
                dynamicShareSweepSupported: true,
                preWethBalance: packedEval.wethPayment.input.preWethBalance,
                executeCalldataHex: packedPayload.packedExecuteCalldataHex,
                sweepCalldataHex: packedEval.sweepCalldataHex,
                sweepMode: packedEval.sweepMode,
                expectedBaseGasCostWei: packedEval.decision.baseGasCostWei,
                coinbaseBidWei: packedEval.decision.coinbaseBidWei,
                expectedNetProfitWei: packedEval.decision.expectedNetProfitWei,
                gasUsed: packedEval.decision.totalGasUsed,
                nextBaseFeePerGas: resolvedNextBaseFee,
                evalMs: resolvedEvalMs,
                packedCycleCount: selected.length,
                settlementOpcode: 0x16,
                settledRoutes: packedRoutes,
                ...(mergedPinnedVenueVersions.length > 0
                  ? { pinnedVenueVersions: mergedPinnedVenueVersions }
                  : {}),
                ...(mergedSharedStateVersions.length > 0
                  ? { sharedStateVersions: mergedSharedStateVersions }
                  : {}),
              };
              return {
                outcome: "profitable_opportunity",
                winningWave: packedWave,
                settlementOpcode: 0x16,
                routes: packedRoutes,
                pinnedVenueVersions: mergedPinnedVenueVersions,
                sharedStateVersions: mergedSharedStateVersions,
                standingBlocked,
                bestGrossWeth: packedGrossWeth > bestGrossWeth ? packedGrossWeth : bestGrossWeth,
                bestGasUsed: packedEval.decision.totalGasUsed,
              };
            }
          }
        }
      } catch {
        // Fall through safely to verified single-cycle `primaryWave`.
      }
    }
  }

  return {
    outcome: "profitable_opportunity",
    winningWave: primaryWave,
    ...(primaryWave.settlementOpcode !== undefined
      ? { settlementOpcode: primaryWave.settlementOpcode }
      : {}),
    routes: Object.freeze([primaryCandidate.edgeIds]),
    pinnedVenueVersions: primaryCandidate.pinnedVenueVersions,
    sharedStateVersions: primaryCandidate.sharedStateVersions,
    standingBlocked,
    bestGrossWeth,
    bestGasUsed,
  };
}
