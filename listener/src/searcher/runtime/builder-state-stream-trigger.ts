import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ethers } from "ethers";
import type { BuilderEvidenceSink } from "../../shared/builder-observations.js";
import { resolveProfitMode } from "../../shared/profit-mode.js";
import type { BuilderEndpoint } from "../../submitter.js";
import { backrunMinimumNet } from "../execution/execution-core.js";
import { isMultiCyclePackingEnabled } from "../execution/disjoint-cycle-packer.js";
import {
  BuilderBundleExecutor,
  DEFAULT_PROPAMM_BUILDER_HTTP_TIMEOUT_MS,
  encodeBuilderWireReplacementUuid,
  resolveStreamBuilderEndpoints,
  type BuilderBundleTransport,
  type StateStreamWaveDispositionEvent,
} from "../execution/builder-bundle-channel.js";
import {
  DEFAULT_BOMBORA_FEE_RECIPIENT,
  DEFAULT_BUILDER_STATE_STREAM_URL,
  DEFAULT_DUAL_BUILDER_STATE_STREAM_URLS,
  DEFAULT_STATE_STREAM_VENUE_TTL_MS,
  DEFAULT_TITAN_EU_STATE_STREAM_URL,
  DEFAULT_TITAN_FEE_RECIPIENT,
  type BuilderStateStreamSnapshot,
} from "../orderflow/builder-state-stream-source.js";
import {
  normalizeOrderflowStateStreamName,
  ObservedOrderflowJournal,
  resolveOrderflowJournalDirFromContinuationDir,
  type OrderflowStateStreamAddressRole,
} from "../orderflow/observed-orderflow-journal.js";
import { scrubBackrunSecrets, type BackrunBlockHeader } from "../backrun/types.js";
import {
  settleFusedHotPipelineCandidates,
  type BackrunEvaluatedWave,
  type BackrunEvaluationReport,
} from "../backrun/victim-evaluator.js";
import {
  STAGE_ID,
  STALL_CODE,
  type VictimFlightRecorder,
} from "../backrun/victim-flight-recorder.js";
import type { ProductionRuntime } from "../production-runtime.js";
import { isPrecompileOrZeroAddress } from "../simulator/state-diff-override.js";
import {
  createNativeStateStreamRuntime,
  getConfiguredRustRevmStateBridge,
  type NativeStateStreamRuntimeHandle,
} from "../simulator/rust-revm-state-bridge.js";
import {
  formatLogicalReplacementUuid,
  type ColdCompileEvent,
  type FeeRecipientSpecWire,
  type JournalRunIdentityWire,
  type ObservedAddressRecord,
  type ProfitOrRfqHandoffEvent,
  type QuoteDependencyCheckRequest,
  type RecordSubmittedSnapshotRequest,
  type RestoreActiveSubmittedRequest,
  type RevokeBundleEvent,
  type StateStreamEndpointConfig,
  type StateStreamRuntimeConfigV15,
  type WarmProfitableCandidatePayload,
} from "../simulator/state-stream-contracts.js";
import {
  backrunLatencyFields,
  backrunSigningState,
  createBackrunVictimRuntime,
  createPinnedOwnerStateReader,
  type BackrunLatencyTimes,
  type BackrunVictimRuntime,
  type PinnedOwnerStateReader,
  type StateStreamSnapshotEvaluationReport,
} from "./backrun-victim-runtime.js";
import type { assembleLiveBlockScanRuntime } from "./live-blockscan-runtime.js";
import type {
  MevBlockerBackrunTrigger,
  StateStreamConnectionFlags,
} from "./mev-blocker-backrun-trigger.js";
import {
  activateOrderflowListeners,
  assertStartupBoundedLivePermit,
  prepareSynchronizedVictimRuntime,
} from "./orderflow-listener-lifecycle.js";

type LiveBlockScanRuntime = Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>;

export const DEFAULT_STATE_STREAM_EVAL_TIMEOUT_MS = 280;
export const DEFAULT_STATE_STREAM_MAX_PROBE_EDGES = 400;
export const DEFAULT_TITAN_EU_STATE_STREAM_HTTP_TIMEOUT_MS = 400;
export const DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS = 3_500;
export const MAX_STATE_STREAM_SLOT_CUTOFF_GRACE_MS = 12_000;
export const DEFAULT_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK = 64;
export const LIVE_STATE_STREAM_FRAMES_SCHEMA = "state-stream-frames/v1" as const;
/** Default per-(stream, block) cap: 0 = unlimited. */
export const DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK = 0;
/** Default per-segment rotation threshold (32 MiB; rotates to `.0001.jsonl`, `.0002.jsonl`, ...). */
export const DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_STATE_STREAM_FRAMES_MAX_QUEUE = 256;
export const DEFAULT_STATE_STREAM_FRAMES_MAX_QUEUE_BYTES = 32 * 1024 * 1024;
/** Canonical 6-point log-spaced coarse sizing grid (`[0.01, 0.06, 0.35, 2, 11, 64]` WETH, `P0-B3`). */
export const DEFAULT_STATE_STREAM_COARSE_GRID_WETH: readonly string[] = Object.freeze([
  "10000000000000000",
  "60000000000000000",
  "350000000000000000",
  "2000000000000000000",
  "11000000000000000000",
  "64000000000000000000",
]);

const MAINNET_BEACON_GENESIS_TIME_SEC = 1_606_824_023;
const MAINNET_SLOT_DURATION_SEC = 12;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** Pure config-label helper mapping a builder state-stream WS URL to a canonical stream name. */
export function deriveStreamName(wsUrl: string): string {
  try {
    const host = new URL(wsUrl).hostname.toLowerCase();
    if (host.includes("bombora")) return "bombora";
    if (host.includes("titan")) {
      if (host.startsWith("eu.")) return "titan-eu";
      if (host.startsWith("us.")) return "titan-us";
      if (host.startsWith("ap.")) return "titan-ap";
      return "titan";
    }
    if (host.includes("buildernet")) return "buildernet";
    if (host.includes("quasar")) return "quasar";
    if (host.includes("eureka")) return "eureka";
    return host.replace(/[^a-z0-9.-]/g, "_").slice(0, 40) || "builder-stream";
  } catch {
    return "builder-stream";
  }
}

/** Resolves 3-state `feeRecipient` wire specification (`P0-A7`, fail-closed on invalid addresses). */
export function resolveEndpointFeeRecipientSpec(
  feeRecipient: string | null | undefined,
): FeeRecipientSpecWire {
  if (feeRecipient === undefined) {
    return { kind: "default_coinbase" };
  }
  if (feeRecipient === null) {
    return { kind: "disabled" };
  }
  const trimmed = feeRecipient.trim().toLowerCase();
  if (!ADDRESS_RE.test(trimmed) || isPrecompileOrZeroAddress(trimmed)) {
    throw new Error(`invalid state-stream feeRecipient: ${feeRecipient}`);
  }
  return { kind: "address", address: trimmed };
}

/** Resolves a display feeRecipient address string from `FeeRecipientSpecWire` + stream name. */
export function resolveFeeRecipientAddressFromSpec(
  spec: FeeRecipientSpecWire | undefined,
  streamName: string,
): string | undefined {
  if (!spec || spec.kind === "disabled") return undefined;
  if (spec.kind === "address") return spec.address.toLowerCase();
  const lower = streamName.trim().toLowerCase();
  if (lower === "bombora" || lower.startsWith("bombora-")) return DEFAULT_BOMBORA_FEE_RECIPIENT;
  if (lower === "titan" || lower.startsWith("titan-")) return DEFAULT_TITAN_FEE_RECIPIENT;
  return undefined;
}

/** Resolves the file path for segment `segmentIndex` (`0` = base file, `>=1` = `.0001.jsonl`, `.0002.jsonl`, ...). */
export function stateStreamFrameSegmentPath(basePath: string, segmentIndex: number): string {
  if (!Number.isSafeInteger(segmentIndex) || segmentIndex <= 0) return basePath;
  const suffix = String(segmentIndex).padStart(4, "0");
  if (basePath.endsWith(".jsonl")) {
    return `${basePath.slice(0, -6)}.${suffix}.jsonl`;
  }
  return `${basePath}.${suffix}`;
}

export interface StateStreamFrameBusinessKey {
  readonly runId?: string;
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly seq: number;
  readonly targetBlock?: number | null;
}

export type StateStreamFrameLifecycleOutcome =
  | "coalesced"
  | "preempted"
  | "withdrawn"
  | "aborted"
  | "deadline_exceeded"
  | "no_parent_head"
  | "stale_target_block"
  | "unselected"
  | "unsubmitted"
  | "submitted"
  | "builder_response"
  | "eval_error";

export type RecordedAmountExecutionStatus = "ok" | "revert" | "not_run" | "unknown";

export interface RecordedR2QuoteFact {
  readonly edgeId: string;
  readonly source: "probed" | "cached" | "failed" | "deferred" | "capped";
  readonly amountIn?: string;
  readonly amountOut?: string;
  readonly witnessedSlotCount?: number;
  readonly unwitnessedAccountRead?: boolean;
  readonly reason?: string;
}

export interface RecordedEnumCandidateFact {
  readonly edgeIds: readonly string[];
  readonly hops: number;
  readonly inBucketRank: number;
  readonly mergedRank: number;
  readonly spreadBps: number;
  readonly selected: boolean;
  readonly filterReason?: string;
}

export interface RecordedCycleAmountFact {
  readonly amountInRaw: string;
  readonly status: RecordedAmountExecutionStatus;
  /** Strictly omitted when `status === "not_run"` — never conflated with `"0"`. */
  readonly grossProfitWeth?: string;
  readonly gasUsed?: string;
  readonly estNetWei?: string;
  readonly phase?: "coarse" | "fine" | "whale";
  readonly reason?: string;
}

export interface RecordedCycleExecutionFact {
  readonly cycleIndex: number;
  readonly routeId: string;
  readonly edgeIds: readonly string[];
  readonly flashToken: string;
  readonly profitToken: string;
  readonly mode: "parametric" | "non_parametric_fallback" | "direct_batch" | "not_run";
  readonly fundingGroupCount?: number;
  readonly amounts: readonly RecordedCycleAmountFact[];
}

export interface RecordedCompilationMetrics {
  readonly actualCompiles: number;
  readonly templateReuses: number;
  readonly batchFallbacks: number;
  readonly perCycleFallbacks: number;
}

export interface RecordedEnumTableEdgeFact {
  readonly edgeId: string;
  readonly role: "active" | "passive";
  readonly status:
    | "admitted"
    | "dropped_disabled"
    | "dropped_no_slot"
    | "dropped_unvalued"
    | "dropped_conflict_active"
    | "dropped_zero_quote";
  readonly improved?: boolean;
}

export interface RecordedEvaluationFacts {
  readonly r2Quotes: readonly RecordedR2QuoteFact[];
  readonly enumTable?: readonly RecordedEnumTableEdgeFact[];
  readonly enumCandidates: readonly RecordedEnumCandidateFact[];
  readonly cycleExecutions: readonly RecordedCycleExecutionFact[];
  readonly compilation?: RecordedCompilationMetrics;
  readonly selfHeal?: Readonly<Record<string, unknown>>;
}

export type StateStreamRecordingGapReason =
  | "queue_full"
  | "write_error"
  | "truncated_tail"
  | "malformed_record"
  | "missing_segment"
  | "missing_close_marker"
  | "unclean_close"
  | "count_mismatch"
  | "missing_lifecycle"
  | "missing_correlation_epoch";

export interface StateStreamRecordingGapRecord {
  readonly reason: StateStreamRecordingGapReason;
  readonly runId?: string;
  readonly streamName?: string;
  readonly segmentIndex?: number;
  readonly segmentPath?: string;
  readonly firstKey?: StateStreamFrameBusinessKey;
  readonly lastKey?: StateStreamFrameBusinessKey;
  readonly lostCount: number;
  readonly timestampMs: number;
  readonly errorMessage?: string;
}

function toOptionalBigIntString(v: unknown): string | undefined {
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v).toString();
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return v.trim();
  return undefined;
}

function toFiniteNonNegInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : undefined;
}

/**
 * Serializes evaluator `recordingFacts` into JSON-safe stringified records while strictly
 * preserving `"ok" | "revert" | "not_run" | "unknown"` (omitting `grossProfitWeth` / `gasUsed` /
 * `estNetWei` on `"not_run"` / `"unknown"`, `P0-D2`).
 */
export function serializeBackrunRecordingFacts(
  rawFacts: unknown,
  rawDiagnostics?: unknown,
): RecordedEvaluationFacts | undefined {
  const rec =
    rawFacts && typeof rawFacts === "object" && !Array.isArray(rawFacts)
      ? (rawFacts as Record<string, unknown>)
      : undefined;
  const dRec =
    rawDiagnostics && typeof rawDiagnostics === "object" && !Array.isArray(rawDiagnostics)
      ? (rawDiagnostics as Record<string, unknown>)
      : undefined;
  if (!rec && !dRec) return undefined;

  const r2Quotes: RecordedR2QuoteFact[] = [];
  if (Array.isArray(rec?.r2Quotes)) {
    for (const item of rec.r2Quotes) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const q = item as Record<string, unknown>;
      if (typeof q.edgeId !== "string" || !q.edgeId) continue;
      const src = q.source;
      const source: RecordedR2QuoteFact["source"] =
        src === "probed" || src === "cached" || src === "failed" || src === "deferred" || src === "capped"
          ? src
          : "probed";
      const amountIn = toOptionalBigIntString(q.amountIn);
      const amountOut = toOptionalBigIntString(q.amountOut);
      const witnessedSlotCount = toFiniteNonNegInt(q.witnessedSlotCount);
      r2Quotes.push({
        edgeId: q.edgeId,
        source,
        ...(amountIn !== undefined ? { amountIn } : {}),
        ...(amountOut !== undefined ? { amountOut } : {}),
        ...(witnessedSlotCount !== undefined ? { witnessedSlotCount } : {}),
        ...(typeof q.unwitnessedAccountRead === "boolean"
          ? { unwitnessedAccountRead: q.unwitnessedAccountRead }
          : {}),
        ...(typeof q.reason === "string" && q.reason ? { reason: q.reason } : {}),
      });
    }
  }

  const enumTable: RecordedEnumTableEdgeFact[] = [];
  if (Array.isArray(rec?.enumTable)) {
    for (const item of rec.enumTable) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const e = item as Record<string, unknown>;
      if (typeof e.edgeId !== "string" || !e.edgeId) continue;
      const role: RecordedEnumTableEdgeFact["role"] = e.role === "passive" ? "passive" : "active";
      const st = e.status;
      const status: RecordedEnumTableEdgeFact["status"] =
        st === "admitted" ||
        st === "dropped_disabled" ||
        st === "dropped_no_slot" ||
        st === "dropped_unvalued" ||
        st === "dropped_conflict_active" ||
        st === "dropped_zero_quote"
          ? st
          : "admitted";
      enumTable.push({
        edgeId: e.edgeId,
        role,
        status,
        ...(typeof e.improved === "boolean" ? { improved: e.improved } : {}),
      });
    }
  }

  const enumCandidates: RecordedEnumCandidateFact[] = [];
  if (Array.isArray(rec?.enumCandidates)) {
    for (const item of rec.enumCandidates) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const c = item as Record<string, unknown>;
      const edgeIds = Array.isArray(c.edgeIds) ? c.edgeIds.filter((e): e is string => typeof e === "string") : [];
      const hops = toFiniteNonNegInt(c.hops) ?? edgeIds.length;
      const inBucketRank = toFiniteNonNegInt(c.inBucketRank) ?? 0;
      const mergedRank = toFiniteNonNegInt(c.mergedRank) ?? 0;
      const spreadBps = typeof c.spreadBps === "number" && Number.isFinite(c.spreadBps) ? c.spreadBps : 0;
      enumCandidates.push({
        edgeIds,
        hops,
        inBucketRank,
        mergedRank,
        spreadBps,
        selected: c.selected === true,
        ...(typeof c.filterReason === "string" && c.filterReason ? { filterReason: c.filterReason } : {}),
      });
    }
  }

  const cycleExecutions: RecordedCycleExecutionFact[] = [];
  if (Array.isArray(rec?.cycleExecutions)) {
    for (const item of rec.cycleExecutions) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const cyc = item as Record<string, unknown>;
      const edgeIds = Array.isArray(cyc.edgeIds) ? cyc.edgeIds.filter((e): e is string => typeof e === "string") : [];
      const modeRaw = cyc.mode;
      const mode: RecordedCycleExecutionFact["mode"] =
        modeRaw === "parametric" ||
        modeRaw === "non_parametric_fallback" ||
        modeRaw === "direct_batch" ||
        modeRaw === "not_run"
          ? modeRaw
          : "not_run";
      const amounts: RecordedCycleAmountFact[] = [];
      if (Array.isArray(cyc.amounts)) {
        for (const aItem of cyc.amounts) {
          if (!aItem || typeof aItem !== "object" || Array.isArray(aItem)) continue;
          const a = aItem as Record<string, unknown>;
          const amountInRaw = toOptionalBigIntString(a.amountInRaw) ?? "0";
          const stRaw = a.status;
          const status: RecordedAmountExecutionStatus =
            stRaw === "ok" || stRaw === "revert" || stRaw === "not_run" || stRaw === "unknown"
              ? stRaw
              : "unknown";
          const phase = a.phase === "coarse" || a.phase === "fine" || a.phase === "whale" ? a.phase : undefined;
          const reason = typeof a.reason === "string" && a.reason ? a.reason : undefined;
          if (status === "not_run" || status === "unknown") {
            amounts.push({
              amountInRaw,
              status,
              ...(phase ? { phase } : {}),
              ...(reason ? { reason } : {}),
            });
          } else {
            const grossProfitWeth = toOptionalBigIntString(a.grossProfitWeth);
            const gasUsed = toOptionalBigIntString(a.gasUsed);
            const estNetWei = toOptionalBigIntString(a.estNetWei);
            amounts.push({
              amountInRaw,
              status,
              ...(grossProfitWeth !== undefined ? { grossProfitWeth } : {}),
              ...(gasUsed !== undefined ? { gasUsed } : {}),
              ...(estNetWei !== undefined ? { estNetWei } : {}),
              ...(phase ? { phase } : {}),
              ...(reason ? { reason } : {}),
            });
          }
        }
      }
      const fundingGroupCount = toFiniteNonNegInt(cyc.fundingGroupCount);
      cycleExecutions.push({
        cycleIndex: toFiniteNonNegInt(cyc.cycleIndex) ?? cycleExecutions.length,
        routeId: typeof cyc.routeId === "string" ? cyc.routeId : edgeIds.join("->"),
        edgeIds,
        flashToken: typeof cyc.flashToken === "string" ? cyc.flashToken : "",
        profitToken: typeof cyc.profitToken === "string" ? cyc.profitToken : "",
        mode,
        ...(fundingGroupCount !== undefined ? { fundingGroupCount } : {}),
        amounts,
      });
    }
  }

  const compRaw =
    rec?.compilation && typeof rec.compilation === "object" && !Array.isArray(rec.compilation)
      ? (rec.compilation as Record<string, unknown>)
      : dRec;
  const actualCompiles = toFiniteNonNegInt(compRaw?.actualCompiles);
  const templateReuses = toFiniteNonNegInt(compRaw?.templateReuses);
  const batchFallbacks = toFiniteNonNegInt(compRaw?.batchFallbacks);
  const perCycleFallbacks = toFiniteNonNegInt(compRaw?.perCycleFallbacks);
  const compilation: RecordedCompilationMetrics | undefined =
    actualCompiles !== undefined ||
    templateReuses !== undefined ||
    batchFallbacks !== undefined ||
    perCycleFallbacks !== undefined
      ? {
          actualCompiles: actualCompiles ?? 0,
          templateReuses: templateReuses ?? 0,
          batchFallbacks: batchFallbacks ?? 0,
          perCycleFallbacks: perCycleFallbacks ?? 0,
        }
      : undefined;

  const selfHeal =
    rec?.selfHeal && typeof rec.selfHeal === "object" && !Array.isArray(rec.selfHeal)
      ? (rec.selfHeal as Readonly<Record<string, unknown>>)
      : undefined;

  if (
    r2Quotes.length === 0 &&
    enumTable.length === 0 &&
    enumCandidates.length === 0 &&
    cycleExecutions.length === 0 &&
    compilation === undefined &&
    selfHeal === undefined
  ) {
    return undefined;
  }
  return {
    r2Quotes,
    ...(enumTable.length > 0 ? { enumTable } : {}),
    enumCandidates,
    cycleExecutions,
    ...(compilation ? { compilation } : {}),
    ...(selfHeal ? { selfHeal } : {}),
  };
}

export interface StateStreamFrameRecorderPolicy {
  readonly evalTimeoutMs: number;
  readonly maxProbeEdges: number;
  readonly slotCutoffGraceMs: number;
  readonly minNetProfitWei: string;
  readonly minBidStepBps: number;
  readonly minBidStepWei: string;
  readonly maxReplacementsPerBlock: number;
  readonly maxSameSnapshotUpgrades: number;
  readonly requireTrustedMetadataForWave: boolean;
}

export interface LiveStateStreamFrameRecorderMetrics {
  readonly filePath: string;
  readonly runId?: string;
  readonly currentSegmentIndex: number;
  readonly segmentsRotated: number;
  readonly recordedFrames: number;
  readonly recordedUnparentedFrames: number;
  readonly recordedSubmittedFrames: number;
  readonly recordedSubmittedMarks: number;
  readonly recordedLifecycleEvents: number;
  readonly recordedPolicies: number;
  readonly recordedGapMarkers: number;
  readonly bufferedFutureFrames: number;
  readonly droppedDuplicate: number;
  readonly droppedBlockCap: number;
  readonly droppedByteCap: number;
  readonly droppedSubmittedByteCap: number;
  readonly droppedQueueFull: number;
  readonly droppedInvalidParent: number;
  readonly submittedBytesQueuedOrWritten: number;
  readonly bytesWritten: number;
  readonly writeErrors: number;
  readonly totalGapLostRecords: number;
  readonly hasRecordingGaps: boolean;
  readonly incompleteRanges: readonly StateStreamRecordingGapRecord[];
  readonly queuedItems: number;
  readonly queuedBytes: number;
  readonly ordinaryQueued?: number;
  readonly ordinaryQueuedBytes?: number;
  readonly submittedQueued?: number;
  readonly submittedQueuedBytes?: number;
  readonly submittedDropped?: number;
  readonly closed: boolean;
}

export function computeStateStreamEffectiveDeadlineMs(input: {
  readonly earliestExpiresAtMs?: number;
  readonly headTimestampSec?: number;
  readonly targetSlot?: number | null;
  readonly slotCutoffGraceMs?: number;
}): {
  readonly effectiveDeadlineMs: number;
  readonly quoteDeadlineMs: number;
  readonly slotDeadlineMs: number;
} {
  const quoteDeadlineMs =
    input.earliestExpiresAtMs !== undefined && Number.isFinite(input.earliestExpiresAtMs)
      ? input.earliestExpiresAtMs
      : Number.POSITIVE_INFINITY;
  let slotDeadlineMs = Number.POSITIVE_INFINITY;
  if (
    input.slotCutoffGraceMs !== undefined &&
    input.headTimestampSec !== undefined &&
    Number.isFinite(input.headTimestampSec) &&
    input.headTimestampSec > 0
  ) {
    const boundedGraceMs = Math.min(
      MAX_STATE_STREAM_SLOT_CUTOFF_GRACE_MS,
      Math.max(0, Math.floor(input.slotCutoffGraceMs)),
    );
    let expectedTargetSlotStartSec = input.headTimestampSec + MAINNET_SLOT_DURATION_SEC;
    if (typeof input.targetSlot === "number" && Number.isSafeInteger(input.targetSlot) && input.targetSlot > 0) {
      const beaconSlotSec = MAINNET_BEACON_GENESIS_TIME_SEC + input.targetSlot * MAINNET_SLOT_DURATION_SEC;
      if (
        beaconSlotSec >= input.headTimestampSec + MAINNET_SLOT_DURATION_SEC &&
        beaconSlotSec <= input.headTimestampSec + 32 * MAINNET_SLOT_DURATION_SEC
      ) {
        expectedTargetSlotStartSec = beaconSlotSec;
      }
    }
    slotDeadlineMs = expectedTargetSlotStartSec * 1_000 + boundedGraceMs;
  }
  return {
    effectiveDeadlineMs: Math.min(quoteDeadlineMs, slotDeadlineMs),
    quoteDeadlineMs,
    slotDeadlineMs,
  };
}

export interface BuilderStateStreamInstanceConfig {
  readonly streamName: string;
  readonly wsUrl: string;
  readonly builders: readonly BuilderEndpoint[];
  readonly httpTimeoutMs: number;
  readonly feeRecipient?: string | null;
  readonly wsHeaders?: Readonly<Record<string, string>>;
}

export interface BuilderStateStreamTriggerEnvSettings {
  readonly wsUrl: string;
  readonly wsUrls: readonly string[];
  readonly builders: readonly BuilderEndpoint[];
  readonly streams: readonly BuilderStateStreamInstanceConfig[];
  readonly liveRequested: boolean;
  readonly evalTimeoutMs: number;
  readonly httpTimeoutMs: number;
  readonly venueTtlMs: number;
  readonly maxProbeEdges: number;
  readonly slotCutoffGraceMs: number;
  readonly watchdogTimeoutMs: number;
  readonly multiCyclePackingEnabled: boolean;
  readonly fineTopK: number;
  readonly emitLiveCandidateLogs: boolean;
  readonly enableTitanBundleStatsObservation: boolean;
  readonly minNetProfitWei: bigint;
  readonly minBidStepBps: number;
  readonly minBidStepWei: bigint;
  readonly maxReplacementsPerBlock: number;
  readonly feeRecipient?: string | null;
  readonly shadowLogPath: string;
  readonly authorizedRunDir?: string;
  readonly recordFrames: boolean;
  readonly framesLogPath: string | null;
  readonly framesMaxPerBlock: number;
  readonly framesMaxBytes: number;
  readonly submittedFramesMaxBytes: number;
}

function positiveBigInt(raw: string | undefined, fallback: bigint): bigint {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`invalid integer: ${raw}`);
  return BigInt(raw);
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`invalid positive integer: ${raw}`);
  return n;
}

function nonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`invalid non-negative integer: ${raw}`);
  return n;
}

function parseConfiguredStateStreamWsUrls(env: NodeJS.ProcessEnv): readonly string[] {
  const rawList =
    env.SEARCHER_BUILDER_STATE_STREAM_URLS?.trim() ||
    env.SEARCHER_BUILDER_STATE_STREAM_URL?.trim();
  if (!rawList) {
    return DEFAULT_DUAL_BUILDER_STATE_STREAM_URLS;
  }
  const tokens = rawList
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    return DEFAULT_DUAL_BUILDER_STATE_STREAM_URLS;
  }
  const resolved: string[] = [];
  const seenLower = new Set<string>();
  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    const url =
      lower === "bombora"
        ? DEFAULT_BUILDER_STATE_STREAM_URL
        : lower === "titan-eu"
          ? DEFAULT_TITAN_EU_STATE_STREAM_URL
          : tok;
    if (!/^wss?:\/\//i.test(url)) {
      throw new Error(`invalid state-stream WebSocket URL (expected ws:// or wss://): ${tok}`);
    }
    const normKey = url.toLowerCase();
    if (seenLower.has(normKey)) {
      throw new Error(`duplicate state-stream WebSocket URL: ${url}`);
    }
    seenLower.add(normKey);
    resolved.push(url);
  }
  return Object.freeze(resolved);
}

export function parseBuilderStateStreamTriggerEnv(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
}): BuilderStateStreamTriggerEnvSettings {
  const { env } = input;
  const wsUrls = parseConfiguredStateStreamWsUrls(env);
  const wsUrl = wsUrls[0]!;
  const buildersRaw = env.SEARCHER_STATE_STREAM_BUILDERS?.trim();
  const builders = resolveStreamBuilderEndpoints(buildersRaw, false, env);
  const titanEuBuildersRaw = env.SEARCHER_STATE_STREAM_TITAN_EU_BUILDERS?.trim();
  const titanEuBuilders = resolveStreamBuilderEndpoints(titanEuBuildersRaw, true, env);
  const liveRequested = env.SEARCHER_BUILDER_STATE_STREAM_LIVE === "1";
  const evalTimeoutMs = positiveInt(
    env.SEARCHER_STATE_STREAM_EVAL_TIMEOUT_MS,
    DEFAULT_STATE_STREAM_EVAL_TIMEOUT_MS,
  );
  const explicitHttpTimeout = env.SEARCHER_STATE_STREAM_HTTP_TIMEOUT_MS?.trim();
  const httpTimeoutMs = positiveInt(
    explicitHttpTimeout,
    DEFAULT_PROPAMM_BUILDER_HTTP_TIMEOUT_MS,
  );
  const titanEuHttpTimeoutMs = positiveInt(
    env.SEARCHER_STATE_STREAM_TITAN_EU_HTTP_TIMEOUT_MS?.trim() || explicitHttpTimeout,
    DEFAULT_TITAN_EU_STATE_STREAM_HTTP_TIMEOUT_MS,
  );
  const venueTtlMs = positiveInt(env.SEARCHER_STATE_STREAM_VENUE_TTL_MS, DEFAULT_STATE_STREAM_VENUE_TTL_MS);
  const maxProbeEdges = positiveInt(
    env.SEARCHER_STATE_STREAM_MAX_PROBE_EDGES,
    DEFAULT_STATE_STREAM_MAX_PROBE_EDGES,
  );
  const rawSlotGrace = nonNegativeInt(
    env.SEARCHER_STATE_STREAM_SLOT_CUTOFF_GRACE_MS?.trim(),
    DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS,
  );
  if (rawSlotGrace > MAX_STATE_STREAM_SLOT_CUTOFF_GRACE_MS) {
    throw new Error(
      `SEARCHER_STATE_STREAM_SLOT_CUTOFF_GRACE_MS (${rawSlotGrace}) exceeds bounded max ${MAX_STATE_STREAM_SLOT_CUTOFF_GRACE_MS}`,
    );
  }
  const slotCutoffGraceMs = rawSlotGrace;
  const watchdogTimeoutMs = nonNegativeInt(env.SEARCHER_STATE_STREAM_WATCHDOG_TIMEOUT_MS?.trim(), 30_000);
  const multiCyclePackingEnabled = isMultiCyclePackingEnabled(env.SEARCHER_MULTI_CYCLE_PACKING);
  const fineTopK = multiCyclePackingEnabled ? 28 : 3;
  const emitLiveCandidateLogs = env.SEARCHER_STATE_STREAM_EMIT_CANDIDATE_LOGS?.trim() !== "0";
  const enableTitanBundleStatsObservation = env.SEARCHER_STATE_STREAM_OBSERVE_TITAN_STATS === "1";
  const minNetProfitWei = backrunMinimumNet(env);
  const minBidStepBps = nonNegativeInt(env.SEARCHER_STATE_STREAM_MIN_BID_STEP_BPS, 500);
  const minBidStepWei = positiveBigInt(env.SEARCHER_STATE_STREAM_MIN_BID_STEP_WEI, 5_000_000_000_000n);
  const maxReplacementsPerBlock = positiveInt(
    env.SEARCHER_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK,
    DEFAULT_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK,
  );
  const feeRecipientRaw = env.SEARCHER_STATE_STREAM_FEE_RECIPIENT?.trim();
  const feeRecipient =
    feeRecipientRaw === undefined || feeRecipientRaw === ""
      ? undefined
      : /^(?:none|off|0|false)$/i.test(feeRecipientRaw)
        ? null
        : feeRecipientRaw.toLowerCase();

  // Fail-closed feeRecipient validation (`P0-A7`).
  resolveEndpointFeeRecipientSpec(feeRecipient);

  const bomboraApiKey = env.SEARCHER_BOMBORA_STATE_STREAM_API_KEY?.trim();
  const titanApiKey = env.SEARCHER_TITAN_STATE_STREAM_API_KEY?.trim();

  const usedStreamNames = new Set<string>();
  const streams: BuilderStateStreamInstanceConfig[] = wsUrls.map((itemUrl) => {
    const baseName = deriveStreamName(itemUrl);
    let streamName = baseName;
    let suffix = 2;
    while (usedStreamNames.has(streamName)) {
      streamName = `${baseName}-${suffix++}`;
    }
    usedStreamNames.add(streamName);
    const isTitanEu = streamName === "titan-eu" || baseName === "titan-eu";
    const apiKey = baseName === "bombora" ? bomboraApiKey : baseName.startsWith("titan") ? titanApiKey : undefined;
    return Object.freeze({
      streamName,
      wsUrl: itemUrl,
      builders: isTitanEu ? titanEuBuilders : builders,
      httpTimeoutMs: isTitanEu ? titanEuHttpTimeoutMs : httpTimeoutMs,
      ...(feeRecipient !== undefined ? { feeRecipient } : {}),
      ...(apiKey ? { wsHeaders: Object.freeze({ Authorization: apiKey }) } : {}),
    });
  });

  const cwd = input.cwd ?? process.cwd();
  const explicitShadow = env.SEARCHER_STATE_STREAM_SHADOW_LOG?.trim();
  const shadowLogPath = explicitShadow
    ? explicitShadow
    : env.SEARCHER_BACKRUN_SHADOW_LOG?.trim()
      ? join(dirname(env.SEARCHER_BACKRUN_SHADOW_LOG.trim()), "state-stream-shadow.jsonl")
      : join(cwd, "logs", "state-stream-shadow.jsonl");
  const authorizedRunDir = env.SEARCHER_AUTHORIZED_RUN_DIR?.trim() || undefined;
  const recordFramesRaw = env.SEARCHER_STATE_STREAM_RECORD_FRAMES?.trim();
  const recordFrames =
    recordFramesRaw === undefined || recordFramesRaw === ""
      ? true
      : !/^(?:0|false|off|no)$/i.test(recordFramesRaw);
  const explicitFramesLog = env.SEARCHER_STATE_STREAM_FRAMES_LOG?.trim();
  const framesLogPath = recordFrames
    ? explicitFramesLog || join(dirname(shadowLogPath), "state-stream-frames.jsonl")
    : null;
  const framesMaxPerBlock = nonNegativeInt(
    env.SEARCHER_STATE_STREAM_FRAMES_MAX_PER_BLOCK,
    DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK,
  );
  const framesMaxBytes = positiveInt(
    env.SEARCHER_STATE_STREAM_FRAMES_SEGMENT_BYTES ?? env.SEARCHER_STATE_STREAM_FRAMES_MAX_BYTES,
    DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES,
  );
  const submittedFramesMaxBytes = positiveInt(
    env.SEARCHER_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES,
    DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES,
  );

  return {
    wsUrl,
    wsUrls,
    builders,
    streams: Object.freeze(streams),
    liveRequested,
    evalTimeoutMs,
    httpTimeoutMs,
    venueTtlMs,
    maxProbeEdges,
    slotCutoffGraceMs,
    watchdogTimeoutMs,
    multiCyclePackingEnabled,
    fineTopK,
    emitLiveCandidateLogs,
    enableTitanBundleStatsObservation,
    minNetProfitWei,
    minBidStepBps,
    minBidStepWei,
    maxReplacementsPerBlock,
    ...(feeRecipient !== undefined ? { feeRecipient } : {}),
    shadowLogPath,
    ...(authorizedRunDir ? { authorizedRunDir } : {}),
    recordFrames,
    framesLogPath,
    framesMaxPerBlock,
    framesMaxBytes,
    submittedFramesMaxBytes,
  };
}

export interface PublicQuoteSnapshot
  extends Pick<BuilderStateStreamSnapshot, "seq" | "targetBlock" | "receivedAtMs" | "earliestExpiresAtMs"> {
  readonly publicQuotes: readonly import("../backrun/backrun-overlay-graph.js").PublicOverlayQuote[];
}

export interface StateStreamRunnerRuntimeLike {
  currentHead(): BackrunBlockHeader | undefined;
  readonly graph: {
    readonly currentSourceBlock: number;
    readonly currentSourceBlockHash?: string;
    readonly currentSourceGeneration?: number;
    readonly quotedEdgeCount: number;
    readonly standbyEdgeCount: number;
  };
  resolveStateStreamEdges: BackrunVictimRuntime["resolveStateStreamEdges"];
  evaluateStateOverride: BackrunVictimRuntime["evaluateStateOverride"];
  clearPropAmmOverlay?: BackrunVictimRuntime["clearPropAmmOverlay"];
  resolvePropAmmVenueKeysForEdges?: BackrunVictimRuntime["resolvePropAmmVenueKeysForEdges"];
}

export function formatStateStreamReportLogLine(
  snap: Pick<BuilderStateStreamSnapshot, "streamName" | "seq" | "activeVenueCount" | "slotCount">,
  report: StateStreamSnapshotEvaluationReport,
  times: BackrunLatencyTimes,
): string {
  const d = report.diagnostics;
  const t = report.timingsMs;
  const tRec = t as unknown as Record<string, unknown>;
  const closureWaitMs =
    report.enumBreakdown?.closureWaitMs ??
    (typeof tRec.enumerateClosureWaitMs === "number" && Number.isFinite(tRec.enumerateClosureWaitMs)
      ? tRec.enumerateClosureWaitMs
      : undefined);
  const closureFb =
    report.enumBreakdown?.closureFallbackNonBlocking === true ||
    tRec.enumerateClosureFallbackNonBlocking === true;
  const funnel = report.r2WitnessFunnel;
  const r2Funnel = report.round2Funnel ?? d?.round2Funnel;
  const r2CacheHit = funnel?.cacheHits ?? r2Funnel?.cached;
  const r2WitHit = funnel?.witnessHits;
  const r2Dirty = funnel?.dirtyProbes ?? r2Funnel?.simulated;
  const r2Cap = funnel?.cappedEdges ?? r2Funnel?.capped;
  const r2Unwit = funnel?.unwitnessedEdges;

  return (
    `stream=${snap.streamName} seq=${snap.seq} target=${report.targetBlock} outcome=${report.outcome} ` +
    `venues=${snap.activeVenueCount} slots=${snap.slotCount} ` +
    `probed=${report.probedEdgesCount ?? 0} cycles=${report.overlayCandidatesCount ?? 0} ` +
    `total=${t.total.toFixed(1)}ms` +
    (t.round2 !== undefined ? ` r2=${t.round2.toFixed(1)}ms` : "") +
    (r2CacheHit !== undefined ? ` r2CacheHit=${r2CacheHit}` : "") +
    (r2WitHit !== undefined ? ` r2WitHit=${r2WitHit}` : "") +
    (r2Dirty !== undefined ? ` r2Dirty=${r2Dirty}` : "") +
    (r2Cap !== undefined ? ` r2Cap=${r2Cap}` : "") +
    (r2Unwit !== undefined && r2Unwit > 0 ? ` r2Unwit=${r2Unwit}` : "") +
    (t.enumerate !== undefined
      ? ` enum=${t.enumerate.toFixed(1)}ms(seed=${(t.enumerateSeed ?? 0).toFixed(1)},rust=${(t.enumerateRust ?? 0).toFixed(1)})`
      : "") +
    (closureWaitMs !== undefined ? ` closureWait=${closureWaitMs.toFixed(1)}ms` : "") +
    (closureFb ? " closureFb=1" : "") +
    (t.round3a !== undefined ? ` r3a=${t.round3a.toFixed(1)}ms` : "") +
    (t.round3b !== undefined ? ` r3b=${t.round3b.toFixed(1)}ms` : "") +
    (d && d.bestGrossWeth > 0n ? ` bestGross=${d.bestGrossWeth} gas=${d.bestGasUsed}` : "") +
    (d?.loweredMode ? ` lowered=${d.loweredMode} savedGas=${d.loweredSavedGas ?? 0n}` : "") +
    backrunLatencyFields(report, times)
  );
}

export function resolveFrameLifecycleReason(input: {
  readonly lifecycleOutcome: StateStreamFrameLifecycleOutcome;
  readonly stoppedAbort: boolean;
  readonly evalOutcome: string;
  readonly errorMessage?: string;
  readonly abortReason?: string;
  readonly timingsMs?: {
    readonly round2?: number;
    readonly round3a?: number;
    readonly round3b?: number;
  };
}): string | undefined {
  if (input.stoppedAbort) return "runner_stopped_inflight";
  const cleanError =
    typeof input.errorMessage === "string"
      ? input.errorMessage.replace(/\s+/g, " ").trim().slice(0, 512)
      : "";
  const cleanAbort =
    typeof input.abortReason === "string"
      ? input.abortReason.replace(/\s+/g, " ").trim().slice(0, 512)
      : "";
  if (input.lifecycleOutcome === "eval_error" || input.evalOutcome === "rpc_error") {
    if (cleanError.length > 0) return cleanError;
    if (cleanAbort.length > 0) return cleanAbort;
    const stage =
      input.timingsMs?.round3b !== undefined
        ? "r3b"
        : input.timingsMs?.round3a !== undefined
          ? "r3a"
          : input.timingsMs?.round2 !== undefined
            ? "r2"
            : "eval";
    return `${stage}:rpc_error_unspecified`;
  }
  if (input.lifecycleOutcome === "deadline_exceeded") {
    if (cleanAbort.length > 0) return cleanAbort;
    if (cleanError.length > 0) return cleanError;
  }
  if (input.lifecycleOutcome === "preempted" && cleanAbort.length > 0) {
    return cleanAbort;
  }
  return undefined;
}

/**
 * Synchronously drains Rust-collected 3-role observed addresses (`priced`, `stateDiff`, `withdrawn`)
 * preserving exact original `firstSeenAtMs` into `ObservedOrderflowJournal` BEFORE
 * `recordHeadObserved(H)` seals the prior block (`P0-01`, zero `record_integrity_mismatch`).
 */
export function drainObservedAddressesToOrderflowJournal(
  records: readonly ObservedAddressRecord[] | undefined | null,
  orderflowJournal: Pick<ObservedOrderflowJournal, "recordStateStreamAddress"> | undefined,
): number {
  if (!orderflowJournal || !Array.isArray(records) || records.length === 0) return 0;
  let written = 0;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    if (!Number.isSafeInteger(rec.targetBlock) || rec.targetBlock < 1) continue;
    if (typeof rec.address !== "string" || !ADDRESS_RE.test(rec.address)) continue;
    const rawRole = String(rec.role);
    const role: OrderflowStateStreamAddressRole =
      rawRole === "stateDiff" || rawRole === "state_diff"
        ? "stateDiff"
        : rawRole === "withdrawn"
          ? "withdrawn"
          : "priced";
    orderflowJournal.recordStateStreamAddress({
      targetBlock: rec.targetBlock,
      stream: normalizeOrderflowStateStreamName(rec.stream),
      role,
      address: rec.address.toLowerCase(),
      seenAtMs: Number.isFinite(rec.firstSeenAtMs) ? rec.firstSeenAtMs : Date.now(),
    });
    written++;
  }
  return written;
}

function unionCandidateDependencies(
  candidates: readonly WarmProfitableCandidatePayload[],
  selectedEdgeIds?: readonly string[],
): {
  readonly pinnedVenueVersions: ReadonlyArray<readonly [string, number]>;
  readonly sharedStateVersions: ReadonlyArray<readonly [string, number]>;
} {
  const venueMap = new Map<string, number>();
  const sharedMap = new Map<string, number>();
  const edgeSet = selectedEdgeIds && selectedEdgeIds.length > 0 ? new Set(selectedEdgeIds) : null;
  let matchedAny = false;
  const addFrom = (cand: WarmProfitableCandidatePayload): void => {
    for (const [vk, ver] of cand.pinnedVenueVersions) {
      const prev = venueMap.get(vk);
      if (prev === undefined || ver > prev) venueMap.set(vk, ver);
    }
    for (const [addr, ver] of cand.sharedStateVersions) {
      const lower = addr.toLowerCase();
      const prev = sharedMap.get(lower);
      if (prev === undefined || ver > prev) sharedMap.set(lower, ver);
    }
  };
  if (edgeSet) {
    for (const cand of candidates) {
      if (cand.edgeIds.length > 0 && cand.edgeIds.every((id) => edgeSet.has(id))) {
        addFrom(cand);
        matchedAny = true;
      }
    }
  } else {
    for (const cand of candidates) {
      addFrom(cand);
    }
  }
  if (edgeSet && !matchedAny) {
    return {
      pinnedVenueVersions: Object.freeze([]),
      sharedStateVersions: Object.freeze([]),
    };
  }
  return {
    pinnedVenueVersions: [...venueMap.entries()].sort((a, b) => a[0].localeCompare(b[0])),
    sharedStateVersions: [...sharedMap.entries()].sort((a, b) => a[0].localeCompare(b[0])),
  };
}

function formatProfitHandoffLogLine(
  ev: ProfitOrRfqHandoffEvent,
  winningWave: BackrunEvaluatedWave | undefined,
  firstWaveReadyAtMs: number | undefined,
  evalOutcome: BackrunEvaluationReport["outcome"] = "profitable_opportunity",
): string {
  const rawFacts = ev.recordingFacts as Record<string, unknown> | undefined;
  const r2Quotes = Array.isArray(rawFacts?.r2Quotes)
    ? (rawFacts!.r2Quotes as Array<{ source?: string }>)
    : [];
  let r2Cached = 0;
  let r2Dirty = 0;
  let r2Capped = 0;
  for (const q of r2Quotes) {
    if (q?.source === "cached") r2Cached++;
    else if (q?.source === "probed") r2Dirty++;
    else if (q?.source === "capped") r2Capped++;
  }
  const fakeReport: StateStreamSnapshotEvaluationReport = {
    victimTxHash: winningWave?.victimTxHash ?? `${ev.streamName}:${ev.snapshotSeq}`,
    targetBlock: ev.targetBlock,
    outcome: evalOutcome,
    probedEdgesCount: ev.probedEdgesCount,
    overlayCandidatesCount: ev.overlayCandidatesCount,
    ...(winningWave ? { winningWave } : {}),
    r2WitnessFunnel: {
      cacheHits: r2Cached,
      witnessHits: 0,
      dirtyProbes: r2Dirty,
      cappedEdges: r2Capped,
      unwitnessedEdges: 0,
    },
    timingsMs: {
      total: ev.timingsMs.total,
      round2: ev.timingsMs.round2,
      enumerate: ev.timingsMs.enumerate,
      enumerateSeed: 0,
      enumerateRust: ev.timingsMs.enumerate,
      round3a: ev.timingsMs.round3a,
    },
    diagnostics: {
      cyclesTested: ev.overlayCandidatesCount,
      trialsSimulated: 0,
      bestGrossWeth: winningWave?.expectedGrossProfitWeth ?? 0n,
      bestGasUsed: winningWave?.gasUsed ?? 0n,
      ...(winningWave?.loweredMode ? { loweredMode: winningWave.loweredMode } : {}),
      ...(winningWave?.loweredSavedGas !== undefined ? { loweredSavedGas: winningWave.loweredSavedGas } : {}),
    },
  } as StateStreamSnapshotEvaluationReport;

  return formatStateStreamReportLogLine(
    {
      streamName: ev.streamName,
      seq: ev.snapshotSeq,
      activeVenueCount: ev.activeVenueCount,
      slotCount: ev.slotCount,
    },
    fakeReport,
    {
      receivedAtMs: ev.receivedAtMs,
      queuedAtMs: ev.receivedAtMs,
      evalStartedAtMs: ev.evalStartedAtMs,
      ...(firstWaveReadyAtMs !== undefined ? { firstWaveReadyAtMs } : {}),
    },
  );
}

export function resolveJournalRunIdentityFromEnvAndDirs(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly executorAddress: string;
  readonly probeDirs: readonly (string | undefined)[];
}): JournalRunIdentityWire | undefined {
  let releaseJson: Record<string, unknown> | undefined;
  let profileJson: Record<string, unknown> | undefined;
  const seen = new Set<string>();
  for (const rawDir of input.probeDirs) {
    const dir = rawDir?.trim();
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    if (!releaseJson) {
      try {
        releaseJson = JSON.parse(readFileSync(join(dir, "release.json"), "utf8")) as Record<string, unknown>;
      } catch { /* probe next candidate dir */ }
    }
    if (!profileJson) {
      try {
        profileJson = JSON.parse(readFileSync(join(dir, "profile.json"), "utf8")) as Record<string, unknown>;
      } catch { /* probe next candidate dir */ }
    }
    if (releaseJson && profileJson) break;
  }
  const ready24 = (releaseJson?.ready24 ?? undefined) as Record<string, unknown> | undefined;
  const releaseCommit =
    input.env.SEARCHER_RUNTIME_COMMIT?.trim() ||
    input.env.SEARCHER_RELEASE_COMMIT?.trim() ||
    (typeof releaseJson?.head === "string" ? releaseJson.head.trim() : "");
  const l0PricingKernelId =
    input.env.SEARCHER_L0_PRICING_KERNEL_ID?.trim() ||
    (typeof releaseJson?.continuationIdentity === "string" ? releaseJson.continuationIdentity.trim() : "");
  const l1FamilyFingerprint =
    input.env.SEARCHER_L1_FAMILY_FINGERPRINT?.trim() ||
    (typeof releaseJson?.sourceBundleSha256 === "string" ? releaseJson.sourceBundleSha256.trim() : "");
  const runtimeInputEdgeSha256 =
    input.env.SEARCHER_RUNTIME_INPUT_EDGE_SHA256?.trim().toLowerCase() ||
    (typeof ready24?.inputSha256 === "string" ? ready24.inputSha256.trim().toLowerCase() : "");
  const botvmAddress = input.executorAddress.toLowerCase();
  const botvmCodeHash =
    input.env.SEARCHER_BOTVM_CODE_HASH?.trim().toLowerCase() ||
    (typeof profileJson?.executorCodeHash === "string" ? profileJson.executorCodeHash.trim().toLowerCase() : "");
  if (
    /^[a-f0-9]{7,64}$/i.test(releaseCommit) &&
    l0PricingKernelId.length > 0 &&
    l1FamilyFingerprint.length > 0 &&
    /^(0x)?[0-9a-f]{64}$/i.test(runtimeInputEdgeSha256) &&
    /^0x[0-9a-f]{40}$/i.test(botvmAddress) &&
    /^(0x)?[0-9a-f]{64}$/i.test(botvmCodeHash)
  ) {
    return Object.freeze({
      releaseCommit,
      l0PricingKernelId,
      l1FamilyFingerprint,
      runtimeInputEdgeSha256,
      botvmAddress,
      botvmCodeHash,
    });
  }
  return undefined;
}

export interface NativeStateStreamCallbackObservation {
  readonly kind: "profit" | "compile" | "revoke";
  readonly replacementUuid?: string;
  readonly callbackEmitToTsEnterMs?: number;
  readonly firstWaveReadyAtMs?: number;
  readonly event: ProfitOrRfqHandoffEvent | ColdCompileEvent | RevokeBundleEvent;
}

/**
 * Wires strictly the 3 frozen 1-way Rust callbacks (`onProfitOrRfqHandoff`, `onCompileColdRoutes`,
 * `onRevoke`) onto a `NativeStateStreamRuntimeHandle` (`ARCH-02`, `ARCH-03`, `P0-02`, `P0-A4`,
 * `P0-B7`, `P0-B8`, `P0-D1`, `P0-D2`, `P0-D3`).
 *
 * Ordinary unprofitable warm frames NEVER invoke any JS callback (`callbacks === 0`, `bytesToJs === 0`).
 */
export function wireNativeStateStreamCallbacks(input: {
  readonly nativeRuntime: NativeStateStreamRuntimeHandle;
  readonly victimRuntime: BackrunVictimRuntime;
  readonly builderExecutorsByStream: ReadonlyMap<string, BuilderBundleExecutor>;
  readonly requireTrustedMetadataForWave: boolean;
  readonly multiCyclePackingEnabled?: boolean;
  readonly minNetProfitWei?: bigint;
  readonly runId?: string;
  readonly flightRecorder?: VictimFlightRecorder;
  readonly getOrCreateTraceId?: (streamName: string, seq: number, connectionEpoch?: number) => number;
  readonly nowMs?: () => number;
  readonly onCallbackObserved?: (obs: NativeStateStreamCallbackObservation) => void;
  readonly onWaveSettled?: (info: {
    readonly event: ProfitOrRfqHandoffEvent;
    readonly winningWave: BackrunEvaluatedWave;
    readonly firstWaveReadyAtMs: number;
    readonly accepted: boolean;
    readonly droppedReason?: string;
  }) => void;
  readonly log?: (line: string) => void;
}): {
  readonly flushPendingCallbacks: (opts?: { readonly timeoutMs?: number }) => Promise<void>;
  readonly handleWaveDisposition: (ev: StateStreamWaveDispositionEvent) => void;
  readonly revokedDedupKeys: ReadonlySet<string>;
} {
  const clock = input.nowMs ?? Date.now;
  const pendingAsyncTasks = new Set<Promise<void>>();
  const revokedDedupKeys = new Set<string>();
  interface TrackedSubmittedEntry {
    readonly revision: number;
    readonly cancelGen: number;
    readonly request: RecordSubmittedSnapshotRequest;
    readonly confirmed: boolean;
  }
  const activeSubmissionStackByKey = new Map<string, TrackedSubmittedEntry[]>();
  const cancelGenByLogicalKey = new Map<string, number>();
  let fallbackRevisionCounter = 0;

  const streamBlockKey = (streamName: string, targetBlock: number): string =>
    `${streamName.toLowerCase()}:${targetBlock}`;

  const resolveSubmitCancelGen = (
    logicalKey: string,
    wireReplacementUuid: string | undefined,
  ): number => {
    const known = cancelGenByLogicalKey.get(logicalKey) ?? 0;
    if (!wireReplacementUuid) return known;
    const expectedFor = (gen: number): string =>
      encodeBuilderWireReplacementUuid(
        gen > 0 ? `${logicalKey}#c${gen}` : logicalKey,
        "state-stream",
      );
    if (expectedFor(known) === wireReplacementUuid) return known;
    for (let g = known + 1; g <= known + 64; g++) {
      if (expectedFor(g) === wireReplacementUuid) {
        cancelGenByLogicalKey.set(logicalKey, g);
        return g;
      }
    }
    for (let g = 0; g < known; g++) {
      if (expectedFor(g) === wireReplacementUuid) {
        cancelGenByLogicalKey.set(logicalKey, g);
        return g;
      }
    }
    return known;
  };

  const restoreOrClearActiveSubmittedSafe = (
    streamName: string,
    targetBlock: number,
    active: RecordSubmittedSnapshotRequest | null,
  ): void => {
    try {
      const rt = input.nativeRuntime as NativeStateStreamRuntimeHandle & {
        readonly restoreOrClearActiveSubmitted?: (req: RestoreActiveSubmittedRequest) => boolean;
      };
      if (typeof rt.restoreOrClearActiveSubmitted === "function") {
        rt.restoreOrClearActiveSubmitted({
          streamName,
          targetBlock,
          active,
        });
      } else if (active === null) {
        input.nativeRuntime.clearActiveSubmittedBundle(streamName, targetBlock);
      } else {
        input.nativeRuntime.recordSubmittedSnapshot(active);
      }
    } catch {
      // Never propagate active-state restore errors into trading hot path.
    }
  };

  const mergeSubmittedDependencyProtection = (
    primary: RecordSubmittedSnapshotRequest,
    prior: RecordSubmittedSnapshotRequest,
  ): { readonly merged: RecordSubmittedSnapshotRequest; readonly expanded: boolean } => {
    const venueMap = new Map<string, number>();
    for (const [vk, ver] of prior.pinnedVenueVersions ?? []) {
      venueMap.set(vk, ver);
    }
    for (const [vk, ver] of primary.pinnedVenueVersions ?? []) {
      const prev = venueMap.get(vk);
      if (prev === undefined || ver >= prev) venueMap.set(vk, ver);
    }
    const sharedMap = new Map<string, number>();
    for (const [addr, ver] of prior.sharedStateVersions ?? []) {
      sharedMap.set(addr.toLowerCase(), ver);
    }
    for (const [addr, ver] of primary.sharedStateVersions ?? []) {
      const lower = addr.toLowerCase();
      const prev = sharedMap.get(lower);
      if (prev === undefined || ver >= prev) sharedMap.set(lower, ver);
    }
    const pinnedKeys = new Set<string>(primary.pinnedVenueKeys);
    let expanded = false;
    for (const vk of prior.pinnedVenueKeys) {
      if (!pinnedKeys.has(vk)) {
        pinnedKeys.add(vk);
        expanded = true;
      }
    }
    const edgeIds = new Set<string>(primary.edgeIds);
    for (const eid of prior.edgeIds) {
      if (!edgeIds.has(eid)) {
        edgeIds.add(eid);
        expanded = true;
      }
    }
    if (venueMap.size > (primary.pinnedVenueVersions?.length ?? 0)) expanded = true;
    if (sharedMap.size > (primary.sharedStateVersions?.length ?? 0)) expanded = true;
    const minExpiry = Math.min(primary.quoteExpiryMs, prior.quoteExpiryMs);
    if (minExpiry < primary.quoteExpiryMs) expanded = true;
    return {
      expanded,
      merged: {
        ...primary,
        pinnedVenueKeys: [...pinnedKeys],
        pinnedVenueVersions: [...venueMap.entries()].sort((a, b) => a[0].localeCompare(b[0])),
        sharedStateVersions: [...sharedMap.entries()].sort((a, b) => a[0].localeCompare(b[0])),
        edgeIds: [...edgeIds],
        quoteExpiryMs: minExpiry,
      },
    };
  };

  const handleWaveDisposition = (ev: StateStreamWaveDispositionEvent): void => {
    const streamName = ev.streamName;
    if (!streamName || typeof ev.revision !== "number" || !Number.isSafeInteger(ev.revision)) {
      return;
    }
    const key = streamBlockKey(streamName, ev.targetBlock);
    const stack = activeSubmissionStackByKey.get(key);
    if (!stack || stack.length === 0) return;
    const idx = stack.findIndex((e) => e.revision === ev.revision);
    if (ev.disposition === "submitted_ack" || ev.disposition === "dry_run_logged") {
      if (idx >= 0) {
        stack[idx] = { ...stack[idx]!, confirmed: true };
      }
      return;
    }
    if (ev.disposition !== "rejected_unconfirmed" && ev.disposition !== "superseded_in_queue") {
      return;
    }
    if (idx < 0) return;
    const wasTop = idx === stack.length - 1;
    // `P0-10` Gap 3: When remote builder order is unknown (e.g. HTTP timeout after wire send),
    // the builder may STILL hold Wave 2 (`A+B`) OR Wave 1 (`A`). NEVER roll Rust back to Wave 1
    // alone or clear active protection! Keep Wave 2 active (unioning prior same-cancelGen deps
    // if Wave 2 omitted any prior dependency) so withdrawing any potentially live quote revokes!
    if (ev.remoteOrderUnknown === true) {
      if (!wasTop) return;
      const current = stack[idx]!;
      let protectedReq = current.request;
      let expanded = false;
      for (let i = idx - 1; i >= 0; i--) {
        const prior = stack[i]!;
        if (prior.cancelGen !== current.cancelGen) break;
        const res = mergeSubmittedDependencyProtection(protectedReq, prior.request);
        if (res.expanded) {
          protectedReq = res.merged;
          expanded = true;
        }
      }
      if (expanded) {
        stack[idx] = { ...current, request: protectedReq };
        restoreOrClearActiveSubmittedSafe(streamName, ev.targetBlock, protectedReq);
      }
      return;
    }
    const removed = stack.splice(idx, 1)[0]!;
    if (!wasTop) {
      // A newer revision already superseded this one in Rust; leave newer active state untouched.
      return;
    }
    const executor = resolveExecutor(streamName);
    const incumbent = executor?.getActiveStateStreamIncumbent(ev.targetBlock);
    if (incumbent && stack.length > 0) {
      // Match the exact incumbent BuilderBundleExecutor rolled back to (same cancelGen & edgeIds).
      const incumbentKey = incumbent.edgeIds.join(",");
      let restored: TrackedSubmittedEntry | undefined;
      for (let i = stack.length - 1; i >= 0; i--) {
        const cand = stack[i]!;
        if (cand.cancelGen === removed.cancelGen && cand.request.edgeIds.join(",") === incumbentKey) {
          restored = cand;
          stack.length = i + 1;
          break;
        }
      }
      if (!restored) {
        for (let i = stack.length - 1; i >= 0; i--) {
          const cand = stack[i]!;
          if (cand.cancelGen === removed.cancelGen) {
            restored = cand;
            stack.length = i + 1;
            break;
          }
        }
      }
      if (restored) {
        restoreOrClearActiveSubmittedSafe(streamName, ev.targetBlock, restored.request);
        return;
      }
    }
    stack.length = 0;
    activeSubmissionStackByKey.delete(key);
    restoreOrClearActiveSubmittedSafe(streamName, ev.targetBlock, null);
  };

  const trackTask = (p: Promise<void>): void => {
    const wrapped = p.finally(() => {
      pendingAsyncTasks.delete(wrapped);
    });
    pendingAsyncTasks.add(wrapped);
  };

  const resolveExecutor = (streamName: string): BuilderBundleExecutor | undefined =>
    input.builderExecutorsByStream.get(streamName) ??
    input.builderExecutorsByStream.get(streamName.toLowerCase());

  const recordDispositionSafe = (payload: Record<string, unknown>): void => {
    try {
      input.nativeRuntime.recordFrameDisposition(payload as never);
    } catch {
      // Never propagate journal telemetry failure into trading hot path.
    }
  };

  const buildQuoteDependencyGuard = (
    ev: ProfitOrRfqHandoffEvent,
    pinnedVenueVersions: ReadonlyArray<readonly [string, number]>,
    sharedStateVersions: ReadonlyArray<readonly [string, number]>,
  ): (() => string | null) => {
    return () => {
      if (input.requireTrustedMetadataForWave && !ev.hasTrustedMetadata) {
        return "untrusted_live_metadata";
      }
      const liveHead = input.victimRuntime.currentHead();
      if (
        !liveHead ||
        liveHead.number !== ev.parentBlock ||
        liveHead.hash.toLowerCase() !== ev.headHash.toLowerCase()
      ) {
        return "stale_canonical_head";
      }
      const req: QuoteDependencyCheckRequest = {
        streamName: ev.streamName,
        targetBlock: ev.targetBlock,
        headHash: ev.headHash,
        graphGeneration: ev.graphGeneration,
        connectionEpoch: ev.connectionEpoch,
        pinnedVenueVersions,
        sharedStateVersions,
        quoteExpiryMs: ev.quoteExpiryMs,
        frameDeadlineMs: ev.frameDeadlineMs,
        nowMs: clock(),
      };
      const res = input.nativeRuntime.validateQuoteDependencies(req);
      return res.valid ? null : res.reason || "quote_dependency_stale";
    };
  };

  const handleProfitOrRfqHandoff = async (ev: ProfitOrRfqHandoffEvent): Promise<void> => {
    const tsEnterMs = clock();
    const callbackEmitToTsEnterMs = Math.max(0, tsEnterMs - ev.callbackEmittedAtMs);
    const logicalReplacementUuid = formatLogicalReplacementUuid(ev.streamName, ev.targetBlock, 0);
    input.onCallbackObserved?.({
      kind: "profit",
      replacementUuid: logicalReplacementUuid,
      callbackEmitToTsEnterMs,
      event: ev,
    });

    const executor = resolveExecutor(ev.streamName);
    let wave1Winner: BackrunEvaluatedWave | null = null;
    let loggedCandidateLine = false;
    let submittedMarkRecorded = false;
    let dispositionRecorded = false;
    let fallbackOutcome: BackrunEvaluationReport["outcome"] =
      ev.warmProfitableCandidates.length > 0 ? "net_profit_below_threshold" : "no_profitable_amount";

    const serializeWinningWave = (w: BackrunEvaluatedWave, waveNum: 1 | 2) => ({
      wave: waveNum,
      replacementUuid: logicalReplacementUuid,
      edgeIds: [...w.edgeIds],
      amountInWeth: w.amountInWeth.toString(),
      grossProfitWei: w.expectedGrossProfitWeth.toString(),
      coinbaseBidWei: w.coinbaseBidWei.toString(),
      gasUsed: w.gasUsed.toString(),
      expectedNetProfitWei: w.expectedNetProfitWei.toString(),
    });

    try {
      if (!executor) {
        fallbackOutcome = "deadline_or_aborted";
        dispositionRecorded = true;
        recordDispositionSafe({
          streamName: ev.streamName,
          connectionEpoch: ev.connectionEpoch,
          seq: ev.snapshotSeq,
          targetBlock: ev.targetBlock,
          parentBlock: ev.parentBlock,
          parentBlockHash: ev.headHash,
          lifecycleOutcome: "unsubmitted",
          evalOutcome: fallbackOutcome,
          evalMs: ev.evalMs,
          receivedAtMs: ev.receivedAtMs,
          callbackEmitToTsEnterMs,
          reason: "no_executor_for_stream",
        });
        return;
      }

      // Fail-closed trusted metadata double-check (`P0-A4`): NEVER hardcode `hasTrustedMetadata: true`!
      if (input.requireTrustedMetadataForWave && !ev.hasTrustedMetadata) {
        fallbackOutcome = "deadline_or_aborted";
        dispositionRecorded = true;
        recordDispositionSafe({
          streamName: ev.streamName,
          connectionEpoch: ev.connectionEpoch,
          seq: ev.snapshotSeq,
          targetBlock: ev.targetBlock,
          parentBlock: ev.parentBlock,
          parentBlockHash: ev.headHash,
          lifecycleOutcome: "unsubmitted",
          evalOutcome: fallbackOutcome,
          evalMs: ev.evalMs,
          receivedAtMs: ev.receivedAtMs,
          callbackEmitToTsEnterMs,
          reason: "untrusted_live_metadata",
        });
        return;
      }

      const head = input.victimRuntime.currentHead();
      if (!head || head.number !== ev.parentBlock || head.hash.toLowerCase() !== ev.headHash.toLowerCase()) {
        fallbackOutcome = "deadline_or_aborted";
        dispositionRecorded = true;
        recordDispositionSafe({
          streamName: ev.streamName,
          connectionEpoch: ev.connectionEpoch,
          seq: ev.snapshotSeq,
          targetBlock: ev.targetBlock,
          parentBlock: ev.parentBlock,
          parentBlockHash: ev.headHash,
          lifecycleOutcome: "stale_target_block",
          evalOutcome: fallbackOutcome,
          evalMs: ev.evalMs,
          receivedAtMs: ev.receivedAtMs,
          callbackEmitToTsEnterMs,
          reason: "stale_canonical_head",
        });
        return;
      }

      const nowAtStart = clock();
      if (nowAtStart >= ev.frameDeadlineMs || nowAtStart >= ev.quoteExpiryMs) {
        fallbackOutcome = "deadline_or_aborted";
        dispositionRecorded = true;
        recordDispositionSafe({
          streamName: ev.streamName,
          connectionEpoch: ev.connectionEpoch,
          seq: ev.snapshotSeq,
          targetBlock: ev.targetBlock,
          parentBlock: ev.parentBlock,
          parentBlockHash: ev.headHash,
          lifecycleOutcome: "deadline_exceeded",
          evalOutcome: fallbackOutcome,
          evalMs: ev.evalMs,
          receivedAtMs: ev.receivedAtMs,
          callbackEmitToTsEnterMs,
          reason: nowAtStart >= ev.quoteExpiryMs ? "quote_expired" : "frame_deadline_exceeded",
        });
        return;
      }

      const priorIncumbent = executor.getActiveStateStreamIncumbent(ev.targetBlock);
      const feeRecipient = resolveFeeRecipientAddressFromSpec(ev.feeRecipient, ev.streamName);

      const submitSettledWave = async (
      winningWave: BackrunEvaluatedWave,
      allCandidates: readonly WarmProfitableCandidatePayload[],
      settledDeps: {
        readonly pinnedVenueVersions?: ReadonlyArray<readonly [string, number]>;
        readonly sharedStateVersions?: ReadonlyArray<readonly [string, number]>;
      } | undefined,
      waveNum: 1 | 2,
    ): Promise<boolean> => {
      // Capture `firstWaveReadyAtMs` ONLY AFTER settlement produced a real sendable wave (`P0-D3`)!
      const readyAtMs = clock();
      const deps =
        settledDeps?.pinnedVenueVersions !== undefined ||
        settledDeps?.sharedStateVersions !== undefined
          ? {
              pinnedVenueVersions: settledDeps.pinnedVenueVersions ?? [],
              sharedStateVersions: settledDeps.sharedStateVersions ?? [],
            }
          : unionCandidateDependencies(allCandidates, winningWave.edgeIds);

      // Reuse the winning wave's exact per-wave dependency guard (`P0-08B`) from settlement to final send!
      const dequeueGuard =
        winningWave.checkQuoteValidity ??
        buildQuoteDependencyGuard(
          ev,
          deps.pinnedVenueVersions,
          deps.sharedStateVersions,
        );
      const preEnqueueErr = dequeueGuard();
      if (preEnqueueErr !== null) {
        input.onWaveSettled?.({
          event: ev,
          winningWave,
          firstWaveReadyAtMs: readyAtMs,
          accepted: false,
          droppedReason: preEnqueueErr,
        });
        const isPreEnqueueDeadline =
          preEnqueueErr === "quote_expired" ||
          preEnqueueErr === "frame_deadline_exceeded" ||
          preEnqueueErr === "slot_deadline_exceeded";
        if (isPreEnqueueDeadline || preEnqueueErr === "quote_withdrawn" || preEnqueueErr === "venue_version_changed") {
          fallbackOutcome = "deadline_or_aborted";
        }
        const firstDisp = !dispositionRecorded;
        dispositionRecorded = true;
        recordDispositionSafe({
          streamName: ev.streamName,
          connectionEpoch: ev.connectionEpoch,
          seq: ev.snapshotSeq,
          targetBlock: ev.targetBlock,
          parentBlock: ev.parentBlock,
          parentBlockHash: ev.headHash,
          lifecycleOutcome: isPreEnqueueDeadline
            ? "deadline_exceeded"
            : preEnqueueErr === "quote_withdrawn" || preEnqueueErr === "venue_version_changed"
              ? "withdrawn"
              : "unsubmitted",
          ...(firstDisp ? { evalOutcome: fallbackOutcome, evalMs: ev.evalMs, receivedAtMs: ev.receivedAtMs } : {}),
          callbackEmitToTsEnterMs,
          reason: preEnqueueErr,
          wave: waveNum,
          firstWaveReadyAtMs: readyAtMs,
        });
        return false;
      }

      // Deterministic logical replacementUuid (`ARCH-02`): identical across Wave 1 & Wave 2!
      const waveWithDeterministicUuid: BackrunEvaluatedWave = {
        ...winningWave,
        wave: waveNum,
        replacementUuid: logicalReplacementUuid,
      };
      const pinnedVenueDigests =
        deps.pinnedVenueVersions.length > 0
          ? Object.freeze(
              Object.fromEntries(deps.pinnedVenueVersions.map(([vk, ver]) => [vk, `v${ver}`])),
            )
          : undefined;
      const currentVenueDigests =
        ev.warmProfitableCandidates.length > 0 || deps.pinnedVenueVersions.length > 0
          ? Object.freeze(
              Object.fromEntries(
                unionCandidateDependencies(allCandidates).pinnedVenueVersions.map(([vk, ver]) => [vk, `v${ver}`]),
              ),
            )
          : undefined;

      const submitRes = await executor.enqueueStateStreamWave(waveWithDeterministicUuid, {
        streamName: ev.streamName,
        connectionEpoch: ev.connectionEpoch,
        snapshotSeq: ev.snapshotSeq,
        earliestExpiresAtMs: ev.quoteExpiryMs,
        ...(pinnedVenueDigests ? { pinnedVenueDigests } : {}),
        ...(currentVenueDigests ? { currentVenueDigests } : {}),
        dequeueGuard,
      });

      if (!loggedCandidateLine) {
        loggedCandidateLine = true;
        input.log?.(formatProfitHandoffLogLine(ev, waveWithDeterministicUuid, readyAtMs));
      }

      input.onWaveSettled?.({
        event: ev,
        winningWave: waveWithDeterministicUuid,
        firstWaveReadyAtMs: readyAtMs,
        accepted: submitRes.accepted,
        ...(submitRes.rejectedReason ? { droppedReason: submitRes.rejectedReason } : {}),
      });

      if (submitRes.accepted) {
        submittedMarkRecorded = true;
        const revision =
          typeof submitRes.revision === "number" &&
          Number.isSafeInteger(submitRes.revision) &&
          submitRes.revision > 0
            ? submitRes.revision
            : ++fallbackRevisionCounter;
        const cancelGen = resolveSubmitCancelGen(
          logicalReplacementUuid,
          submitRes.wireReplacementUuid,
        );
        const submittedReq: RecordSubmittedSnapshotRequest = {
          streamName: ev.streamName,
          connectionEpoch: ev.connectionEpoch,
          seq: ev.snapshotSeq,
          targetBlock: ev.targetBlock,
          parentBlock: ev.parentBlock,
          parentBlockHash: ev.headHash,
          logicalReplacementUuid,
          cancelGen,
          revision,
          quoteExpiryMs: ev.quoteExpiryMs,
          pinnedVenueKeys: deps.pinnedVenueVersions.map(([vk]) => vk),
          pinnedVenueVersions: deps.pinnedVenueVersions,
          sharedStateVersions: deps.sharedStateVersions,
          edgeIds: waveWithDeterministicUuid.edgeIds,
          ...(submitRes.submissionId ? { submissionId: submitRes.submissionId } : {}),
          wave: waveNum,
        };
        const key = streamBlockKey(ev.streamName, ev.targetBlock);
        // Bound history maps across blocks so long-running processes stay O(1) memory.
        for (const k of activeSubmissionStackByKey.keys()) {
          const blkSep = k.lastIndexOf(":");
          const blkNum = blkSep >= 0 ? Number(k.slice(blkSep + 1)) : 0;
          if (blkNum > 0 && blkNum < ev.targetBlock - 4) {
            activeSubmissionStackByKey.delete(k);
          }
        }
        if (cancelGenByLogicalKey.size > 128) {
          for (const k of cancelGenByLogicalKey.keys()) {
            const blkSep = k.lastIndexOf(":");
            const blkNum = blkSep >= 0 ? Number(k.slice(blkSep + 1)) : 0;
            if (blkNum > 0 && blkNum < ev.targetBlock - 4) {
              cancelGenByLogicalKey.delete(k);
            }
          }
        }
        let stack = activeSubmissionStackByKey.get(key);
        if (!stack) {
          stack = [];
          activeSubmissionStackByKey.set(key, stack);
        }
        if (stack.length > 0 && stack[stack.length - 1]!.cancelGen !== cancelGen) {
          stack.length = 0;
        }
        const entry: TrackedSubmittedEntry = {
          revision,
          cancelGen,
          request: submittedReq,
          confirmed: submitRes.mode === "dry-run" || submitRes.queued !== true,
        };
        const existingIdx = stack.findIndex((e) => e.revision === revision);
        if (existingIdx >= 0) {
          stack[existingIdx] = entry;
        } else {
          stack.push(entry);
          if (stack.length > 16) stack.splice(0, stack.length - 16);
        }
        // ALWAYS update Rust `active_submitted` for BOTH Wave 1 AND Wave 2 (`P0-10`, `P0-B7`)!
        // Rust `JournalActor` deduplicates `frame_submitted_mark` independently by `(stream, ep, seq, submissionId)`.
        input.nativeRuntime.recordSubmittedSnapshot(submittedReq);
        dispositionRecorded = true;
        recordDispositionSafe({
          streamName: ev.streamName,
          connectionEpoch: ev.connectionEpoch,
          seq: ev.snapshotSeq,
          targetBlock: ev.targetBlock,
          parentBlock: ev.parentBlock,
          parentBlockHash: ev.headHash,
          lifecycleOutcome: "submitted",
          evalOutcome: "profitable_opportunity",
          evalMs: ev.evalMs,
          receivedAtMs: ev.receivedAtMs,
          firstWaveReadyAtMs: readyAtMs,
          callbackEmitToTsEnterMs,
          winningWave: serializeWinningWave(waveWithDeterministicUuid, waveNum),
          wave: waveNum,
          revision,
          ...(submitRes.submissionId ? { submissionId: submitRes.submissionId } : {}),
        });
        return true;
      }
      if (!dispositionRecorded) {
        dispositionRecorded = true;
        recordDispositionSafe({
          streamName: ev.streamName,
          connectionEpoch: ev.connectionEpoch,
          seq: ev.snapshotSeq,
          targetBlock: ev.targetBlock,
          parentBlock: ev.parentBlock,
          parentBlockHash: ev.headHash,
          lifecycleOutcome: "unsubmitted",
          evalOutcome: "profitable_opportunity",
          evalMs: ev.evalMs,
          receivedAtMs: ev.receivedAtMs,
          firstWaveReadyAtMs: readyAtMs,
          callbackEmitToTsEnterMs,
          winningWave: serializeWinningWave(waveWithDeterministicUuid, waveNum),
          reason: submitRes.rejectedReason ?? "enqueue_rejected",
          wave: waveNum,
        });
      }
      return false;
    };

    // Frame-level non-candidate guard ONLY (`P0-08B`): NEVER union unrelated candidate venue/shared deps!
    const frameContextGuard = (): string | null => {
      if (input.requireTrustedMetadataForWave && !ev.hasTrustedMetadata) {
        return "untrusted_live_metadata";
      }
      const liveHead = input.victimRuntime.currentHead();
      if (
        !liveHead ||
        liveHead.number !== ev.parentBlock ||
        liveHead.hash.toLowerCase() !== ev.headHash.toLowerCase()
      ) {
        return "stale_canonical_head";
      }
      return null;
    };
    const validatePerCandidateDeps = (req: QuoteDependencyCheckRequest) =>
      input.nativeRuntime.validateQuoteDependencies({
        ...req,
        nowMs: req.nowMs ?? clock(),
      });

      // -----------------------------------------------------------------------
      // Wave 1: Immediate warm settlement & submission (0 wait for RFQ/cold!)
      // -----------------------------------------------------------------------
      if (ev.warmProfitableCandidates.length > 0) {
        const settled1 = await settleFusedHotPipelineCandidates({
          event: ev,
          candidates: ev.warmProfitableCandidates,
          victimRuntime: input.victimRuntime,
          head,
          logicalReplacementUuid,
          wave: 1,
          feeRecipient,
          priorIncumbent,
          multiCyclePackingEnabled: input.multiCyclePackingEnabled,
          minNetProfitWei: input.minNetProfitWei,
          validateQuoteDependencies: validatePerCandidateDeps,
          quoteGuard: frameContextGuard,
        });
        if (settled1.winningWave) {
          wave1Winner = settled1.winningWave;
          await submitSettledWave(
            settled1.winningWave,
            ev.warmProfitableCandidates,
            settled1,
            1,
          );
        }
      }

      // -----------------------------------------------------------------------
      // Wave 2: Dynamic RFQ / cold routes evaluated in TS, merged with warm into
      // unified `0x16` (`A+B+C`) packing & atomically replacing Wave 1 using the
      // SAME deterministic logical `replacementUuid` (`ARCH-02`, `ARCH-03`)!
      // -----------------------------------------------------------------------
      if (ev.rfqOrColdRoutes.length > 0 && clock() < ev.frameDeadlineMs && clock() < ev.quoteExpiryMs) {
        const rfqEval = await input.victimRuntime.evaluateRfqOrColdRoutesHandoff(ev, {
          head,
          feeRecipient,
          remainingBudgetMs: Math.max(1, ev.frameDeadlineMs - clock()),
        });
        const mergedCandidates: WarmProfitableCandidatePayload[] = [
          ...ev.warmProfitableCandidates,
          ...(rfqEval.candidates ?? []),
        ];
        if (
          (rfqEval.candidates?.length ?? 0) > 0 &&
          (!input.requireTrustedMetadataForWave || ev.hasTrustedMetadata) &&
          clock() < ev.frameDeadlineMs &&
          clock() < ev.quoteExpiryMs
        ) {
          const waveNum: 1 | 2 = wave1Winner ? 2 : 1;
          const settled2 = await settleFusedHotPipelineCandidates({
            event: ev,
            candidates: mergedCandidates,
            victimRuntime: input.victimRuntime,
            head,
            logicalReplacementUuid,
            wave: waveNum,
            feeRecipient,
            priorIncumbent: executor.getActiveStateStreamIncumbent(ev.targetBlock) ?? priorIncumbent,
            multiCyclePackingEnabled: input.multiCyclePackingEnabled,
            minNetProfitWei: input.minNetProfitWei,
            validateQuoteDependencies: validatePerCandidateDeps,
            quoteGuard: frameContextGuard,
          });
          const w2 = settled2.winningWave;
          const beatsWave1 =
            w2 !== undefined &&
            (wave1Winner === null ||
              w2.coinbaseBidWei > wave1Winner.coinbaseBidWei ||
              (w2.coinbaseBidWei === wave1Winner.coinbaseBidWei &&
                w2.expectedNetProfitWei > wave1Winner.expectedNetProfitWei));
          if (w2 && beatsWave1) {
            await submitSettledWave(w2, mergedCandidates, settled2, waveNum);
          }
        }
        // Merge dynamic RFQ execution facts into the SAME `frame_lifecycle` (`P0-D2`).
        if (rfqEval.cycleExecutions && rfqEval.cycleExecutions.length > 0) {
          const serializedRfq = serializeBackrunRecordingFacts({
            cycleExecutions: rfqEval.cycleExecutions,
          });
          if (serializedRfq && serializedRfq.cycleExecutions.length > 0) {
            recordDispositionSafe({
              streamName: ev.streamName,
              connectionEpoch: ev.connectionEpoch,
              seq: ev.snapshotSeq,
              targetBlock: ev.targetBlock,
              parentBlock: ev.parentBlock,
              parentBlockHash: ev.headHash,
              lifecycleOutcome: submittedMarkRecorded ? "submitted" : "unsubmitted",
              dynamicRfqCycleExecutions: serializedRfq.cycleExecutions as unknown as readonly Readonly<Record<string, unknown>>[],
            });
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      fallbackOutcome = "deadline_or_aborted";
      input.log?.(
        `profit handoff error stream=${ev.streamName} seq=${ev.snapshotSeq}: ${msg}`,
      );
      // `P0-D1`: never drop `handleProfitOrRfqHandoff` exceptions silently!
      const firstDisp = !dispositionRecorded;
      dispositionRecorded = true;
      recordDispositionSafe({
        streamName: ev.streamName,
        connectionEpoch: ev.connectionEpoch,
        seq: ev.snapshotSeq,
        targetBlock: ev.targetBlock,
        parentBlock: ev.parentBlock,
        parentBlockHash: ev.headHash,
        lifecycleOutcome: "eval_error",
        ...(firstDisp ? { evalOutcome: fallbackOutcome, evalMs: ev.evalMs, receivedAtMs: ev.receivedAtMs } : {}),
        callbackEmitToTsEnterMs,
        reason: msg.replace(/\s+/g, " ").trim().slice(0, 512) || "ts_handoff_error",
      });
    } finally {
      if (!dispositionRecorded) {
        dispositionRecorded = true;
        recordDispositionSafe({
          streamName: ev.streamName,
          connectionEpoch: ev.connectionEpoch,
          seq: ev.snapshotSeq,
          targetBlock: ev.targetBlock,
          parentBlock: ev.parentBlock,
          parentBlockHash: ev.headHash,
          lifecycleOutcome: fallbackOutcome,
          evalOutcome: fallbackOutcome,
          evalMs: ev.evalMs,
          receivedAtMs: ev.receivedAtMs,
          callbackEmitToTsEnterMs,
        });
      }
      if (!loggedCandidateLine && ev.overlayCandidatesCount > 0) {
        loggedCandidateLine = true;
        input.log?.(formatProfitHandoffLogLine(ev, undefined, undefined, fallbackOutcome));
      }
    }
  };

  input.nativeRuntime.setCallbacks({
    onProfitOrRfqHandoff: (ev: ProfitOrRfqHandoffEvent) => {
      trackTask(handleProfitOrRfqHandoff(ev));
    },
    onCompileColdRoutes: (ev: ColdCompileEvent) => {
      input.onCallbackObserved?.({
        kind: "compile",
        callbackEmitToTsEnterMs: Math.max(0, clock() - ev.callbackEmittedAtMs),
        event: ev,
      });
      // Strictly 1-way async compile for NEXT frame (~10ms later), NEVER blocking current frame (`ARCH-03`)!
      trackTask(
        input.victimRuntime
          .compileColdRoutesToNativeTemplates(ev)
          .then(() => {})
          .catch((err) => {
            input.log?.(
              `cold-compile error stream=${ev.streamName} seq=${ev.snapshotSeq}: ` +
                `${err instanceof Error ? err.message : String(err)}`,
            );
          }),
      );
    },
    onRevoke: (ev: RevokeBundleEvent) => {
      const logicalKey =
        ev.logicalReplacementUuid ||
        formatLogicalReplacementUuid(ev.streamName, ev.targetBlock, 0);
      // Deduplicate revokes strictly by `(logicalKey, connectionEpoch, snapshotSeq, cancelGen)` (`ARCH-02`)!
      const dedupKey = `${logicalKey}|${ev.connectionEpoch}|${ev.snapshotSeq}|${ev.cancelGen}`;
      if (revokedDedupKeys.has(dedupKey)) return;
      if (revokedDedupKeys.size >= 4096) {
        const oldest = revokedDedupKeys.values().next().value;
        if (oldest !== undefined) revokedDedupKeys.delete(oldest);
      }
      revokedDedupKeys.add(dedupKey);

      input.onCallbackObserved?.({
        kind: "revoke",
        replacementUuid: logicalKey,
        callbackEmitToTsEnterMs: Math.max(0, clock() - ev.callbackEmittedAtMs),
        event: ev,
      });

      const executor = resolveExecutor(ev.streamName);
      if (!executor) return;
      // Preserve cancel history & `maxReplacementsPerBlock` via `invalidateActiveStateStreamBundleIfNeeded` (`P0-B8`)!
      trackTask(
        executor
          .invalidateActiveStateStreamBundleIfNeeded((active) => {
            if (active.targetBlock !== ev.targetBlock) return null;
            if (active.connectionEpoch !== undefined && ev.connectionEpoch < active.connectionEpoch) {
              return null;
            }
            if (
              active.connectionEpoch !== undefined &&
              ev.connectionEpoch === active.connectionEpoch &&
              active.snapshotSeq !== undefined &&
              ev.snapshotSeq < active.snapshotSeq
            ) {
              return null;
            }
            const reason = ev.reason || "quote_withdrawn";
            // Update tracked cancelGen & prune invalidated cancelGen entries synchronously BEFORE
            // any async builder cancel await so a concurrent cancelGen+1 submission is never clobbered (`P0-10`).
            const nextGen = Math.max(
              (cancelGenByLogicalKey.get(logicalKey) ?? 0) + 1,
              ev.cancelGen + 1,
            );
            cancelGenByLogicalKey.set(logicalKey, nextGen);
            const sbKey = streamBlockKey(ev.streamName, ev.targetBlock);
            const stack = activeSubmissionStackByKey.get(sbKey);
            if (stack) {
              const surviving = stack.filter((e) => e.cancelGen > ev.cancelGen);
              if (surviving.length > 0) activeSubmissionStackByKey.set(sbKey, surviving);
              else activeSubmissionStackByKey.delete(sbKey);
            }
            return reason;
          })
          .then(() => {})
          .catch((err) => {
            input.log?.(
              `revoke invalidation error stream=${ev.streamName} uuid=${logicalKey}: ` +
                `${err instanceof Error ? err.message : String(err)}`,
            );
          }),
      );
    },
  });

  const readPendingTsfnCallbacks = (): number => {
    try {
      const rt = input.nativeRuntime as NativeStateStreamRuntimeHandle & {
        readonly pendingTsfnCallbacks?: () => number;
      };
      if (typeof rt.pendingTsfnCallbacks !== "function") return 0;
      const n = rt.pendingTsfnCallbacks();
      return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
    } catch {
      return 0;
    }
  };

  const recordShutdownDrainGapSafe = (droppedCount: number, reason: string): void => {
    if (droppedCount <= 0) return;
    try {
      const rt = input.nativeRuntime as NativeStateStreamRuntimeHandle & {
        readonly recordShutdownDrainGap?: (droppedCount: number, reason: string) => void;
      };
      rt.recordShutdownDrainGap?.(droppedCount, reason);
    } catch {
      // Never propagate shutdown telemetry errors during teardown.
    }
  };

  return {
    async flushPendingCallbacks(opts?: { readonly timeoutMs?: number }): Promise<void> {
      const timeoutMs =
        typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 0
          ? opts.timeoutMs
          : 5_000;
      const deadlineMs = Date.now() + timeoutMs;
      let idleYields = 0;

      while (true) {
        while (pendingAsyncTasks.size > 0) {
          idleYields = 0;
          const remainingMs = deadlineMs - Date.now();
          if (remainingMs <= 0) break;
          const batch = Promise.allSettled([...pendingAsyncTasks]);
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timedOut = await Promise.race([
            batch.then(() => false),
            new Promise<boolean>((resolveTimeout) => {
              timer = setTimeout(() => resolveTimeout(true), remainingMs);
            }),
          ]);
          if (timer !== undefined) clearTimeout(timer);
          if (timedOut) break;
        }

        const pendingTsfn = readPendingTsfnCallbacks();
        if (pendingTsfn === 0 && pendingAsyncTasks.size === 0) {
          return;
        }

        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          const totalPending = pendingTsfn + pendingAsyncTasks.size;
          recordShutdownDrainGapSafe(totalPending, "shutdown_tsfn_drain_timeout");
          return;
        }

        // `P0-15` Gap 4: yield via `setImmediate` so queued N-API TSFN callbacks enter JS main thread.
        if (idleYields < 16) {
          idleYields++;
          await new Promise<void>((resolveYield) => {
            setImmediate(resolveYield);
          });
        } else {
          await new Promise<void>((resolveWait) => {
            setTimeout(resolveWait, Math.min(5, remainingMs));
          });
        }
      }
    },
    handleWaveDisposition,
    revokedDedupKeys,
  };
}

function mergeRustJournalMetrics(
  nativeRuntime: NativeStateStreamRuntimeHandle,
  filePath: string | null,
  runId?: string,
): LiveStateStreamFrameRecorderMetrics | null {
  if (!filePath) return null;
  const raw = nativeRuntime.getJournalMetrics() as Record<string, unknown> | null | undefined;
  if (!raw || typeof raw !== "object") return null;
  const num = (k: string): number => {
    const v = raw[k];
    return typeof v === "number" && Number.isFinite(v) ? v : 0;
  };
  const dropped = num("dropped");
  const outerDropped = num("outerDropped");
  const effectiveQueueDropped = Math.max(dropped, outerDropped);
  const submittedDropped = num("submittedDropped");
  const writeErrors = num("writeErrors");
  const outerGapRanges = Array.isArray(raw.outerGapRanges)
    ? (raw.outerGapRanges as StateStreamRecordingGapRecord[])
    : [];
  const hasAnyGap =
    raw.hasAnyGap === true ||
    effectiveQueueDropped > 0 ||
    submittedDropped > 0 ||
    writeErrors > 0 ||
    outerGapRanges.length > 0;
  return Object.freeze({
    filePath: typeof raw.filePath === "string" && raw.filePath ? raw.filePath : filePath,
    ...(runId ? { runId } : {}),
    currentSegmentIndex: num("currentSegmentIndex"),
    segmentsRotated: num("segmentsRotated"),
    recordedFrames: num("recordedFrames"),
    recordedUnparentedFrames: num("recordedUnparentedFrames"),
    recordedSubmittedFrames: num("recordedSubmittedFrames"),
    recordedSubmittedMarks: num("recordedSubmittedMarks"),
    recordedLifecycleEvents: num("recordedLifecycleEvents"),
    recordedPolicies: num("recordedPolicies"),
    recordedGapMarkers: num("recordedGapMarkers"),
    bufferedFutureFrames: 0,
    droppedDuplicate: 0,
    droppedBlockCap: 0,
    droppedByteCap: 0,
    droppedSubmittedByteCap: submittedDropped,
    droppedQueueFull: effectiveQueueDropped,
    droppedInvalidParent: 0,
    submittedBytesQueuedOrWritten: num("submittedQueuedBytes"),
    bytesWritten: num("bytesWritten"),
    writeErrors,
    totalGapLostRecords: effectiveQueueDropped + submittedDropped + writeErrors,
    hasRecordingGaps: hasAnyGap,
    incompleteRanges: Object.freeze([...outerGapRanges]),
    queuedItems: num("queued"),
    queuedBytes: num("queuedBytes"),
    ordinaryQueued: num("ordinaryQueued"),
    ordinaryQueuedBytes: num("ordinaryQueuedBytes"),
    submittedQueued: num("submittedQueued"),
    submittedQueuedBytes: num("submittedQueuedBytes"),
    submittedDropped,
    closed: raw.closed === true,
  });
}

function readConnectionFlagsFromNative(
  nativeRuntime: NativeStateStreamRuntimeHandle,
  configuredStreams: readonly BuilderStateStreamInstanceConfig[],
): StateStreamConnectionFlags {
  try {
    const raw = nativeRuntime.getConnectionFlags() as Record<string, unknown> | null | undefined;
    if (raw && typeof raw === "object") {
      let bomboraConnected = raw.bomboraConnected === true;
      let titanEuConnected = raw.titanEuConnected === true || raw.titanConnected === true;
      let otherConnected = raw.otherConnected === true;
      const streamsMap =
        raw.streams && typeof raw.streams === "object"
          ? (raw.streams as Record<string, unknown>)
          : undefined;
      if (streamsMap) {
        bomboraConnected = false;
        titanEuConnected = false;
        otherConnected = false;
        for (const [name, entry] of Object.entries(streamsMap)) {
          const isConn =
            entry === true ||
            (entry !== null && typeof entry === "object" && (entry as Record<string, unknown>).connected === true);
          if (!isConn) continue;
          const norm = normalizeOrderflowStateStreamName(name);
          if (norm === "bombora") bomboraConnected = true;
          else if (norm === "titan-eu") titanEuConnected = true;
          else otherConnected = true;
        }
      } else if (raw.connected === true && !bomboraConnected && !titanEuConnected && !otherConnected) {
        for (const cfg of configuredStreams) {
          const norm = normalizeOrderflowStateStreamName(cfg.streamName);
          if (norm === "bombora") bomboraConnected = true;
          else if (norm === "titan-eu") titanEuConnected = true;
          else otherConnected = true;
        }
      }
      return Object.freeze({ bomboraConnected, titanEuConnected, otherConnected });
    }
  } catch {
    // ignore transient native status read errors
  }
  return Object.freeze({
    bomboraConnected: false,
    titanEuConnected: false,
    otherConnected: false,
  });
}

/**
 * Starts Trigger 3 (`builder-state-stream`) on top of the shared `BackrunVictimRuntime`
 * and unified single-line Rust `NativeStateStreamRuntime` (Tokio WS + `HotPipelineEngine` +
 * `JournalDiskWriter`).
 *
 * Defaults to `dryRun = true` unless BOTH `input.dryRun === false` AND
 * `SEARCHER_BUILDER_STATE_STREAM_LIVE=1` AND a valid active/pending `BoundedLiveSession`
 * permit + `SEARCHER_AUTHORIZED_RUN_DIR` (`P0-D5`) are verified before opening WS streams.
 */
export async function startBuilderStateStreamTrigger(input: {
  readonly runtime: LiveBlockScanRuntime;
  readonly ensureBackrunRuntime?: ProductionRuntime["ensureBackrunRuntime"];
  readonly provider: ethers.JsonRpcProvider;
  readonly rpcUrl: string;
  readonly executorAddress: string;
  readonly ownerAddress: string;
  readonly signerPrivateKey?: string;
  readonly dryRun: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly evidence?: BuilderEvidenceSink;
  readonly sharedVictimRuntime?: BackrunVictimRuntime;
  readonly sharedOwnerStateReader?: PinnedOwnerStateReader;
  readonly sharedOrderflowJournal?: ObservedOrderflowJournal;
  readonly recordHeadInOrderflowJournal?: boolean;
  readonly nativeStateStreamRuntime?: NativeStateStreamRuntimeHandle;
  readonly builderTransport?: BuilderBundleTransport;
  readonly recordFrames?: boolean;
  readonly framesLogPath?: string | null;
  readonly signal?: AbortSignal;
  readonly skipStartupSync?: boolean;
  readonly onBeforeFailureCleanup?: (flags: StateStreamConnectionFlags) => void;
  readonly flightRecorder?: VictimFlightRecorder;
}): Promise<MevBlockerBackrunTrigger> {
  const { env } = input;
  const settings = parseBuilderStateStreamTriggerEnv({ env });
  const effectiveDryRun = input.dryRun || !settings.liveRequested;
  const backrunAllowLive = env.SEARCHER_BACKRUN_ALLOW_LIVE === "1";
  const allowLive = !effectiveDryRun && backrunAllowLive;

  if (!effectiveDryRun) {
    if (!env.SEARCHER_LIVE_SESSION_PATH?.trim() || !env.SEARCHER_LIVE_SESSION_ID?.trim()) {
      throw new Error(
        "live builder-state-stream submission requires SEARCHER_LIVE_SESSION_PATH and SEARCHER_LIVE_SESSION_ID (bounded-live permit)",
      );
    }
    if (!backrunAllowLive) {
      throw new Error("live builder-state-stream submission requires SEARCHER_BACKRUN_ALLOW_LIVE=1");
    }
    if (!input.signerPrivateKey) {
      throw new Error("live builder-state-stream submission requires a signer key");
    }
    if (!settings.authorizedRunDir) {
      throw new Error(
        "live builder-state-stream requires SEARCHER_AUTHORIZED_RUN_DIR (P0-D5: live mode refuses self-authorized dirname)",
      );
    }
  }

  const primarySecrets = {
    rpcUrl: settings.wsUrl,
    ...(input.signerPrivateKey ? { privateKey: input.signerPrivateKey } : {}),
  };
  const safe = (msg: string): string => {
    let out = scrubBackrunSecrets(msg, { rpcUrl: input.rpcUrl });
    out = scrubBackrunSecrets(out, primarySecrets);
    for (const s of settings.streams) {
      out = scrubBackrunSecrets(out, { rpcUrl: s.wsUrl });
      if (s.wsHeaders) {
        for (const val of Object.values(s.wsHeaders)) {
          if (val && val.length >= 4) out = out.replaceAll(val, "[WS_HEADER_REDACTED]");
        }
      }
    }
    return out;
  };
  const log = (line: string) => console.log(`[searcher/state-stream] ${safe(line)}`);
  const ownerAddress = input.ownerAddress.toLowerCase();
  const executorAddress = input.executorAddress.toLowerCase();

  const orderflowJournalDir = input.sharedOrderflowJournal
    ? null
    : resolveOrderflowJournalDirFromContinuationDir(
        env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR,
      );
  const ownsOrderflowJournal = !input.sharedOrderflowJournal && Boolean(orderflowJournalDir);
  const orderflowJournal =
    input.sharedOrderflowJournal ??
    (orderflowJournalDir
      ? new ObservedOrderflowJournal({
          directory: orderflowJournalDir,
          onError: (err) => log(`orderflow journal error: ${err.message}`),
        })
      : undefined);

  let victimRuntime: BackrunVictimRuntime | undefined = input.sharedVictimRuntime;
  const ownsVictimRuntime = !input.sharedVictimRuntime && !input.ensureBackrunRuntime;
  const ownerStateReader =
    input.sharedOwnerStateReader ??
    createPinnedOwnerStateReader({
      provider: input.provider,
      ownerAddress,
      getCurrentHead: () => victimRuntime?.currentHead(),
    });

  const profitMode = resolveProfitMode(env.SEARCHER_BLOCKSCAN_PROFIT_MODE ?? env.SEARCHER_PROFIT_MODE);
  const resolveEdgeForStandingGuard = (id: string) => {
    const te = victimRuntime?.graph.getEdge(id)?.tokenEdge;
    return te
      ? {
          leavesStandingPosition: te.leavesStandingPosition,
          slotKind: te.slotKind,
          protocolAction: te.protocolAction,
        }
      : { leavesStandingPosition: true };
  };

  let initialHead: BackrunBlockHeader;
  try {
    const synced = await prepareSynchronizedVictimRuntime({
      runtime: input.runtime,
      signal: input.signal,
      skipStartupSync: input.skipStartupSync,
      createVictimRuntime: async () =>
        victimRuntime ??
        (input.ensureBackrunRuntime
          ? input.ensureBackrunRuntime({
              provider: input.provider,
              rpcUrl: input.rpcUrl,
              executorAddress: input.executorAddress,
              ownerAddress,
              dryRun: input.dryRun,
              minNetProfitWei: settings.minNetProfitWei,
              evalBudgetMs: settings.evalTimeoutMs,
              log,
            })
          : createBackrunVictimRuntime({
              runtime: input.runtime,
              provider: input.provider,
              rpcUrl: input.rpcUrl,
              executorAddress: input.executorAddress,
              ownerAddress,
              dryRun: input.dryRun,
              minNetProfitWei: settings.minNetProfitWei,
              evalBudgetMs: settings.evalTimeoutMs,
              log,
            })),
    });
    victimRuntime = synced.victimRuntime;
    initialHead = synced.syncedHead;
    assertStartupBoundedLivePermit({
      effectiveDryRun,
      ownerAddress,
      executorAddress: input.executorAddress,
      targetBlock: initialHead.number + 1,
      profitMode,
      label: "builder-state-stream",
    });
  } catch (err) {
    if (ownsOrderflowJournal) {
      await orderflowJournal?.close().catch(() => {});
    }
    if (ownsVictimRuntime) {
      await victimRuntime?.shutdown().catch(() => {});
    }
    throw err;
  }

  const activeRuntime = victimRuntime;
  const runId = env.SEARCHER_LIVE_SESSION_ID?.trim() || "dry-run";
  const effectiveRecordFrames = input.recordFrames ?? settings.recordFrames;
  const effectiveFramesLogPath = effectiveRecordFrames
    ? input.framesLogPath !== undefined
      ? input.framesLogPath
      : settings.framesLogPath
    : null;
  const authorizedRunDir =
    settings.authorizedRunDir ??
    (effectiveFramesLogPath ? dirname(effectiveFramesLogPath) : dirname(settings.shadowLogPath));

  const traceIdByStreamSeq = new Map<string, number>();
  const getOrCreateStreamTraceId = (streamName: string, seq: number, connectionEpoch?: number): number => {
    if (!input.flightRecorder) return 0;
    const effEpoch = connectionEpoch ?? -1;
    const key = `${streamName}:${effEpoch}:${seq}`;
    const existing = traceIdByStreamSeq.get(key);
    if (existing !== undefined) return existing;
    const allocated = input.flightRecorder.allocateTraceId();
    if (traceIdByStreamSeq.size >= 4096) {
      const oldest = traceIdByStreamSeq.keys().next().value;
      if (oldest !== undefined) traceIdByStreamSeq.delete(oldest);
    }
    traceIdByStreamSeq.set(key, allocated);
    return allocated;
  };
  input.flightRecorder?.setRedactor(safe);

  // Build required non-`Option` v1.5 `StateStreamRuntimeConfigV15` for Rust single-line runtime.
  const endpointConfigs: StateStreamEndpointConfig[] = settings.streams.map((s) =>
    Object.freeze({
      streamName: s.streamName,
      wsUrl: s.wsUrl,
      wsHeaders: s.wsHeaders ?? Object.freeze({}),
      feeRecipientSpec: resolveEndpointFeeRecipientSpec(s.feeRecipient),
      venueTtlMs: settings.venueTtlMs,
      strictWireProtocol: true,
    }),
  );
  // Resolve canonical 6-field journal run identity for seg-0 `policy` (`C08` `verifyIdentity`).
  const journalIdentity = resolveJournalRunIdentityFromEnvAndDirs({
    env,
    executorAddress,
    probeDirs: [
      env.SEARCHER_DELEGATED_RELEASE_DIR?.trim(),
      process.cwd(),
      dirname(dirname(process.execPath)),
    ],
  });

  const runtimeConfig: StateStreamRuntimeConfigV15 = Object.freeze({
    runId,
    chainId: Number.parseInt(env.SEARCHER_CHAIN_ID ?? "1", 10) || 1,
    enableNetwork: true,
    streams: Object.freeze(endpointConfigs),
    multiCyclePackingEnabled: settings.multiCyclePackingEnabled,
    coarseGridWeth: DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
    requireTrustedMetadataForWave: !effectiveDryRun,
    slotCutoffGraceMs: settings.slotCutoffGraceMs,
    evalTimeoutMs: settings.evalTimeoutMs,
    minNetProfitWei: settings.minNetProfitWei.toString(),
    authorizedRunDir,
    maxProbeEdges: settings.maxProbeEdges,
    fineTopK: settings.fineTopK,
    watchdogTimeoutMs: settings.watchdogTimeoutMs,
    emitLiveCandidateLogs: settings.emitLiveCandidateLogs,
    reconnectBaseMs: 500,
    reconnectMaxMs: 15_000,
    handshakeTimeoutMs: 10_000,
    ttlSweepIntervalMs: 500,
    protectedAddresses: Object.freeze([ownerAddress, executorAddress]),
    ...(effectiveFramesLogPath ? { journalBasePath: effectiveFramesLogPath } : {}),
    ...(env.SEARCHER_FLIGHT_RECORDER_DIR?.trim()
      ? { flightRecorderDir: env.SEARCHER_FLIGHT_RECORDER_DIR.trim() }
      : {}),
    ...(journalIdentity ? { journalIdentity } : {}),
  });

  const mdbxBridge = getConfiguredRustRevmStateBridge();
  const nativeRuntime =
    input.nativeStateStreamRuntime ??
    createNativeStateStreamRuntime(runtimeConfig, {
      ...(mdbxBridge ? { revmBridge: mdbxBridge } : {}),
      ...(input.flightRecorder ? { flightRecorder: input.flightRecorder } : {}),
    });

  // Spawn 1 isolated `BuilderBundleExecutor` per configured stream sharing canonical signing state.
  let syncWaveDispositionToRust: ((ev: StateStreamWaveDispositionEvent) => void) | undefined;
  const builderExecutorsByStream = new Map<string, BuilderBundleExecutor>();
  for (const streamCfg of settings.streams) {
    const streamSecrets = {
      rpcUrl: streamCfg.wsUrl,
      ...(input.signerPrivateKey ? { privateKey: input.signerPrivateKey } : {}),
    };
    const builderExecutor = new BuilderBundleExecutor({
      bundleMode: "state-stream-atomic",
      builders: streamCfg.builders,
      httpTimeoutMs: streamCfg.httpTimeoutMs,
      ...(input.builderTransport ? { transport: input.builderTransport } : {}),
      evidence: input.evidence,
      dryRun: effectiveDryRun,
      allowLiveSubmission: allowLive,
      allowOurTxRevert: false,
      minNetProfitWei: settings.minNetProfitWei,
      stateStreamMinBidStepBps: settings.minBidStepBps,
      stateStreamMinBidStepWei: settings.minBidStepWei,
      stateStreamMaxReplacementsPerBlock: settings.maxReplacementsPerBlock,
      stateStreamMaxSameSnapshotUpgrades: 1,
      profitMode,
      shadowLogPath: settings.shadowLogPath,
      ...(effectiveDryRun || !input.signerPrivateKey ? {} : { signerPrivateKey: input.signerPrivateKey }),
      executorAddress: input.executorAddress,
      redactionSecrets: streamSecrets,
      ...(env.SEARCHER_CREDIT_LIVE_MARKER_PATH
        ? { creditLiveMarkerPath: env.SEARCHER_CREDIT_LIVE_MARKER_PATH }
        : {}),
      resolveEdgeForStandingGuard,
      getCurrentHead: () => activeRuntime.currentHead(),
      ...backrunSigningState(input.provider, ownerStateReader),
      enableTitanBundleStatsObservation: settings.enableTitanBundleStatsObservation,
      onWaveDisposition: (ev: StateStreamWaveDispositionEvent) => {
        const sName = ev.streamName ?? streamCfg.streamName;
        // `P0-10`: Synchronize async Builder delivery confirmation / failure rollback with Rust `active_submitted`.
        syncWaveDispositionToRust?.({
          ...ev,
          streamName: sName,
        });
        const sSeq = ev.snapshotSeq ?? 0;
        const hasExactEpoch =
          typeof ev.connectionEpoch === "number" &&
          Number.isSafeInteger(ev.connectionEpoch) &&
          ev.connectionEpoch >= 0;
        const connEpoch = hasExactEpoch ? ev.connectionEpoch! : undefined;
        input.flightRecorder?.recordStateStreamEvent({
          traceId: getOrCreateStreamTraceId(sName, sSeq, connEpoch),
          streamName: sName,
          seq: sSeq,
          targetBlock: ev.targetBlock,
          stageId: STAGE_ID.S9_SIGN_WIRE,
          stallCode:
            ev.disposition === "submitted_ack" || ev.disposition === "dry_run_logged"
              ? STALL_CODE.SUBMITTED_TO_BUILDER
              : ev.disposition === "rejected_unconfirmed"
                ? STALL_CODE.REJECT_BUILDER_SIM_FAILED
                : STALL_CODE.DROP_WAVE_PRE_ENQUEUE,
          terminal: true,
          receivedAtMs: Date.now(),
          payload: {
            runId,
            connectionEpoch: connEpoch ?? null,
            ...(!hasExactEpoch ? { correlationUnknown: true } : {}),
            signalId: ev.signalId,
            ...(ev.submissionId ? { submissionId: ev.submissionId } : {}),
            revision: ev.revision ?? null,
            disposition: ev.disposition,
            reason: ev.reason ?? null,
            ...(ev.acceptedBuilders !== undefined ? { acceptedBuilders: ev.acceptedBuilders } : {}),
            ...(ev.totalBuilders !== undefined ? { totalBuilders: ev.totalBuilders } : {}),
          },
        });
        if (hasExactEpoch) {
          try {
            nativeRuntime.recordFrameDisposition({
              streamName: sName,
              connectionEpoch: connEpoch!,
              seq: sSeq,
              targetBlock: ev.targetBlock,
              lifecycleOutcome:
                ev.disposition === "submitted_ack" || ev.disposition === "dry_run_logged"
                  ? "submitted"
                  : "builder_response",
              ...(ev.submissionId ? { submissionId: ev.submissionId } : {}),
              signalId: ev.signalId,
              wave: ev.wave,
              revision: ev.revision ?? null,
              disposition: ev.disposition,
              ...(ev.reason ? { reason: ev.reason } : {}),
              builderResponse: {
                disposition: ev.disposition,
                replacementUuid: ev.replacementUuid,
                ...(ev.acceptedBuilders !== undefined ? { acceptedBuilders: ev.acceptedBuilders } : {}),
                ...(ev.totalBuilders !== undefined ? { totalBuilders: ev.totalBuilders } : {}),
                ...(ev.reason ? { reason: ev.reason } : {}),
              },
            });
          } catch {
            // Never let telemetry throw into bundle channel.
          }
        }
        if (ev.disposition !== "submitted_ack" && ev.disposition !== "dry_run_logged") {
          log(
            `wave_disposition stream=${sName} seq=${ev.snapshotSeq ?? "na"} ` +
              `epoch=${connEpoch ?? "unknown"} ` +
              `target=${ev.targetBlock} signal=${ev.signalId.slice(0, 10)} rev=${ev.revision ?? "na"} ` +
              `disposition=${ev.disposition}` +
              (ev.reason ? ` reason=${ev.reason}` : ""),
          );
        }
      },
      onLog: (level, msg) => {
        const line = `[searcher/state-stream-channel:${streamCfg.streamName}] ${safe(msg)}`;
        if (level === "error") console.error(line);
        else if (level === "warn") console.warn(line);
        else console.log(line);
      },
    });
    builderExecutorsByStream.set(streamCfg.streamName, builderExecutor);
  }

  const wiredCallbacks = wireNativeStateStreamCallbacks({
    nativeRuntime,
    victimRuntime: activeRuntime,
    builderExecutorsByStream,
    requireTrustedMetadataForWave: !effectiveDryRun,
    multiCyclePackingEnabled: settings.multiCyclePackingEnabled,
    minNetProfitWei: settings.minNetProfitWei,
    runId,
    flightRecorder: input.flightRecorder,
    getOrCreateTraceId: getOrCreateStreamTraceId,
    log,
  });
  syncWaveDispositionToRust = wiredCallbacks.handleWaveDisposition;

  let stopped = false;
  let lastCommittedHeadKey = "";
  let lastExpiredCancelHeadKey = "";
  const cancelExpiredForHead = (headNumber: number, headHash: string): void => {
    const hashLower = headHash.toLowerCase();
    const key = `${headNumber}:${hashLower}`;
    if (key === lastExpiredCancelHeadKey) return;
    lastExpiredCancelHeadKey = key;
    for (const [streamName, executor] of builderExecutorsByStream) {
      nativeRuntime.clearActiveSubmittedBundle(streamName, headNumber);
      void executor.cancelExpiredBundles(headNumber, hashLower).catch(() => {});
    }
  };

  // Prewarm passive-address topology asynchronously in chunked ticks BEFORE initial commit so sibling
  // WS listeners (e.g. SERVO 5s handshake timer) never experience event-loop starvation on cold start.
  await activeRuntime.prewarmStateStreamTopology?.();
  await new Promise<void>((resolve) => setImmediate(resolve));

  // Attach native runtime to `BackrunVictimRuntime` (`P0-01` unified cut-block + Bucket B overlay).
  const detachVictimAttachment = activeRuntime.attachStateStreamRuntime(nativeRuntime, {
    onObservedAddresses: (records) => {
      drainObservedAddressesToOrderflowJournal(records, orderflowJournal);
    },
    onCommitBlockState: (res) => {
      lastCommittedHeadKey = `${res.activeHeadNumber}:${res.activeHeadHash.toLowerCase()}`;
    },
  });

  const ensureHeadInvalidatedBeforeJournalSeal = (
    headNumber: number,
    headHash: string,
    headTimestampSec: number,
  ): void => {
    const hashLower = headHash.toLowerCase();
    const key = `${headNumber}:${hashLower}`;
    cancelExpiredForHead(headNumber, hashLower);
    // If block `H` was already committed (after Step 1 invalidation drained `H-1` addresses, or on
    // startup `initialHead`), NEVER re-invalidate `H` or `H+1` evaluation would stay locked!
    if (key === lastCommittedHeadKey) return;
    // `P0-01` Step 1 fallback: synchronously invalidate `H-1` execution context AND drain ALL
    // prior-block 3-role observed addresses to `orderflowJournal.recordStateStreamAddress(...)`
    // BEFORE `orderflowJournal.recordHeadObserved(H)` seals the prior block!
    activeRuntime.invalidateStateStreamHead({
      newHeadNumber: headNumber,
      newHeadHash: hashLower,
      newHeadTimestampSec: headTimestampSec,
      nowMs: Date.now(),
    });
  };

  const unsubscribeObservedHead =
    input.runtime.onObservedHead?.((observed) => {
      cancelExpiredForHead(observed.number, observed.hash);
    }) ?? (() => {});

  const unsubscribeHeadResolved = activeRuntime.onHeadResolved((head) => {
    cancelExpiredForHead(head.number, head.hash);
  });

  const getStateStreamConnectionFlags = (): StateStreamConnectionFlags =>
    readConnectionFlagsFromNative(nativeRuntime, settings.streams);

  let listenersActivated = false;
  const metrics = (): Record<string, unknown> => {
    const ssFlags = getStateStreamConnectionFlags();
    let rawConnStreams: Record<string, unknown> | undefined;
    try {
      const rawConn = nativeRuntime.getConnectionFlags() as unknown as Record<string, unknown> | null | undefined;
      if (rawConn && typeof rawConn.streams === "object" && rawConn.streams !== null) {
        rawConnStreams = rawConn.streams as Record<string, unknown>;
      }
    } catch {
      rawConnStreams = undefined;
    }
    const isStreamConnected = (streamName: string): boolean => {
      if (rawConnStreams && Object.prototype.hasOwnProperty.call(rawConnStreams, streamName)) {
        const entry = rawConnStreams[streamName];
        if (typeof entry === "boolean") return entry;
        if (entry !== null && typeof entry === "object") {
          return (entry as Record<string, unknown>).connected === true;
        }
      }
      const norm = normalizeOrderflowStateStreamName(streamName);
      if (norm === "bombora") return ssFlags.bomboraConnected;
      if (norm === "titan-eu") return ssFlags.titanEuConnected;
      return ssFlags.otherConnected;
    };
    const journalMetrics = mergeRustJournalMetrics(nativeRuntime, effectiveFramesLogPath, runId);
    let runtimeStats: Record<string, unknown> | null = null;
    try {
      runtimeStats = (nativeRuntime.runtimeStats() as Record<string, unknown>) ?? null;
    } catch {
      runtimeStats = null;
    }
    const executors = [...builderExecutorsByStream.entries()];
    const primaryStreamName = executors[0]?.[0] ?? settings.streams[0]?.streamName ?? "bombora";
    return {
      mode: "builder-state-stream",
      phase: listenersActivated ? "active" : "starting-listeners",
      effectiveDryRun,
      head: activeRuntime.currentHead()?.number ?? null,
      overlayBlock: activeRuntime.graph.currentSourceBlock ?? null,
      timeline: activeRuntime.timeline() ?? null,
      quoted: activeRuntime.graph.quotedEdgeCount ?? 0,
      activeStreamCount: settings.streams.length,
      stateStreamBomboraConnected: ssFlags.bomboraConnected,
      stateStreamTitanEuConnected: ssFlags.titanEuConnected,
      stateStreamOtherConnected: ssFlags.otherConnected,
      stream: {
        streamName: primaryStreamName,
        connected: isStreamConnected(primaryStreamName),
      },
      runtimeStats,
      streams: Object.fromEntries(
        executors.map(([streamName, executor]) => {
          const cfg = settings.streams.find((s) => s.streamName === streamName);
          return [
            streamName,
            {
              builders: cfg?.builders.map((b) => b.name) ?? [],
              httpTimeoutMs: cfg?.httpTimeoutMs ?? settings.httpTimeoutMs,
              stream: {
                streamName,
                connected: isStreamConnected(streamName),
              },
              builderDryRunLogged: executor.dryRunLoggedCount,
              builderLiveSubmitted: executor.submittedCount,
              builderRejected: executor.rejectedCount,
              builderPendingDeliveries: executor.pendingDeliveryCount,
              builderCoalescedPending: executor.coalescedPendingCount,
              builderRemoteOrderUnknown: executor.remoteOrderUnknownCount,
              waveDispositions: Object.fromEntries(executor.waveDispositionCounts),
            },
          ];
        }),
      ),
      builderDryRunLogged: executors.reduce((sum, [, ex]) => sum + ex.dryRunLoggedCount, 0),
      builderLiveSubmitted: executors.reduce((sum, [, ex]) => sum + ex.submittedCount, 0),
      builderRejected: executors.reduce((sum, [, ex]) => sum + ex.rejectedCount, 0),
      builderPendingDeliveries: executors.reduce((sum, [, ex]) => sum + ex.pendingDeliveryCount, 0),
      builderCoalescedPending: executors.reduce((sum, [, ex]) => sum + ex.coalescedPendingCount, 0),
      builderRemoteOrderUnknown: executors.reduce((sum, [, ex]) => sum + ex.remoteOrderUnknownCount, 0),
      frameRecorder: journalMetrics,
    };
  };

  const statsTimer = setInterval(() => log(`metrics ${JSON.stringify(metrics())}`), 15_000);
  statsTimer.unref?.();

  const shouldRecordHeads = Boolean(orderflowJournal && input.recordHeadInOrderflowJournal !== false);
  const recordHeadForJournal = (blockNumber: number, blockHash: string, timestampSec?: number): void => {
    const curHead = activeRuntime.currentHead();
    const effTs = timestampSec ?? curHead?.timestamp ?? Math.floor(Date.now() / 1000);
    // Strict `P0-01` ordering: ensure prior-block 3-role observedAddresses are drained BEFORE `recordHeadObserved(H)`!
    ensureHeadInvalidatedBeforeJournalSeal(blockNumber, blockHash, effTs);
    const ss = getStateStreamConnectionFlags();
    orderflowJournal?.recordHeadObserved({
      headBlock: blockNumber,
      blockHash,
      flags: {
        mevBlockerConnected: false,
        publicMempoolConnected: false,
        publicMempoolSpan2: false,
        mevBlockerSpan2: false,
        stateStreamBomboraConnected: ss.bomboraConnected,
        stateStreamTitanEuConnected: ss.titanEuConnected,
        stateStreamOtherConnected: ss.otherConnected,
      },
    });
  };

  let unsubscribeOrderflowHead: (() => void) | undefined;
  let nativeIngestionStopped = false;
  let nativeJournalClosed = false;
  const stopNativeIngestionOnce = (): void => {
    if (nativeIngestionStopped) return;
    nativeIngestionStopped = true;
    try {
      const rt = nativeRuntime as NativeStateStreamRuntimeHandle & {
        readonly stopIngestion?: () => { readonly observedAddresses?: readonly ObservedAddressRecord[] };
      };
      const stopRes =
        typeof rt.stopIngestion === "function"
          ? rt.stopIngestion()
          : (() => {
              nativeJournalClosed = true;
              return nativeRuntime.stop();
            })();
      if (stopRes && typeof stopRes === "object" && Array.isArray(stopRes.observedAddresses)) {
        drainObservedAddressesToOrderflowJournal(stopRes.observedAddresses, orderflowJournal);
      }
    } catch {
      // ignore ingestion stop errors during teardown
    }
  };
  const closeNativeJournalOnce = (): void => {
    if (nativeJournalClosed) return;
    nativeJournalClosed = true;
    try {
      const rt = nativeRuntime as NativeStateStreamRuntimeHandle & {
        readonly closeJournal?: () => unknown;
      };
      if (typeof rt.closeJournal === "function") {
        rt.closeJournal();
      } else if (!nativeIngestionStopped) {
        nativeIngestionStopped = true;
        const stopRes = nativeRuntime.stop();
        if (stopRes && typeof stopRes === "object" && Array.isArray(stopRes.observedAddresses)) {
          drainObservedAddressesToOrderflowJournal(stopRes.observedAddresses, orderflowJournal);
        }
      }
    } catch {
      // ignore journal close errors during teardown
    }
  };

  const cleanupPipelineResources = async (): Promise<void> => {
    stopped = true;
    unsubscribeObservedHead();
    unsubscribeHeadResolved();
    unsubscribeOrderflowHead?.();
    detachVictimAttachment();
    clearInterval(statsTimer);
    // `P0-15` strict ordered shutdown:
    // 1. Stop WS ingestion & drain in-flight Rust jobs while keeping Rust journal OPEN.
    stopNativeIngestionOnce();
    // 2. Drain all in-flight JS profit/RFQ/compile/revoke callbacks while journal stays OPEN.
    await wiredCallbacks.flushPendingCallbacks();
    // 3. Close Builder executors & flush in-flight HTTP deliveries/dispositions while journal stays OPEN.
    for (const executor of builderExecutorsByStream.values()) {
      executor.close();
    }
    await Promise.allSettled([...builderExecutorsByStream.values()].map((ex) => ex.flushDeliveries()));
    await wiredCallbacks.flushPendingCallbacks();
    // 4. Finally close Rust journal (`recorder_close`) & stdout logger after all late records are persisted.
    closeNativeJournalOnce();
    if (ownsOrderflowJournal) {
      await orderflowJournal?.close().catch(() => {});
    }
    if (ownsVictimRuntime) {
      await victimRuntime?.shutdown().catch(() => {});
    }
  };

  const { stopListeners } = await activateOrderflowListeners({
    listeners: [
      {
        id: "state-stream:native-rust",
        start: async () => {
          nativeRuntime.start();
        },
        stop: async () => {
          stopNativeIngestionOnce();
        },
        isConnected: () => {
          const flags = getStateStreamConnectionFlags();
          return flags.bomboraConnected || flags.titanEuConnected || flags.otherConnected;
        },
      },
    ],
    signal: input.signal,
    isStopped: () => stopped,
    recordCurrentHeadFlags: () => {
      const flags = getStateStreamConnectionFlags();
      input.onBeforeFailureCleanup?.(flags);
      if (shouldRecordHeads) {
        const cur = activeRuntime.currentHead() ?? initialHead;
        if (cur) recordHeadForJournal(cur.number, cur.hash, cur.timestamp);
      }
    },
    onCleanupResources: cleanupPipelineResources,
  });
  listenersActivated = true;
  unsubscribeOrderflowHead =
    shouldRecordHeads && typeof input.runtime?.onPricingPublished === "function"
      ? input.runtime.onPricingPublished((snap) => {
          if (!snap.effectiveMids?.complete) return;
          recordHeadForJournal(
            snap.sourceBlock,
            snap.sourceBlockHash,
            activeRuntime.currentHead()?.timestamp,
          );
        })
      : undefined;

  for (const cfg of settings.streams) {
    const resolvedFeeRecipient = resolveFeeRecipientAddressFromSpec(
      resolveEndpointFeeRecipientSpec(cfg.feeRecipient),
      cfg.streamName,
    );
    log(
      `started stream=${cfg.streamName} mode=${effectiveDryRun ? "dry-run" : "live"} ` +
        `timeoutMs=${settings.evalTimeoutMs} httpTimeoutMs=${cfg.httpTimeoutMs} ttlMs=${settings.venueTtlMs} ` +
        `feeRecipient=${resolvedFeeRecipient ?? "none"} ` +
        `builders=${cfg.builders.map((b) => b.name).join(",")} head=${initialHead.number}`,
    );
  }
  log(`metrics ${JSON.stringify(metrics())}`);

  return {
    victimRuntime: activeRuntime,
    getStateStreamConnectionFlags,
    metrics,
    async stop() {
      if (stopped) return;
      stopped = true;
      await stopListeners();
      await cleanupPipelineResources();
      log(`stopped final_metrics=${JSON.stringify(metrics())}`);
    },
  };
}
