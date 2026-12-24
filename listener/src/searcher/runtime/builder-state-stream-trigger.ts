import { backrunMinimumNet } from "../execution/execution-core.js";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ethers } from "ethers";
import type { BuilderEvidenceSink } from "../../shared/builder-observations.js";
import { resolveProfitMode } from "../../shared/profit-mode.js";
import {
  activateOrderflowListeners,
  assertStartupBoundedLivePermit,
  prepareSynchronizedVictimRuntime,
} from "./orderflow-listener-lifecycle.js";
import {
  type BuilderEndpoint,
} from "../../submitter.js";
import { scrubBackrunSecrets, type BackrunBlockHeader } from "../backrun/types.js";
import {
  classifyEvaluationOutcome,
  isZeroPayloadStageDrop,
  STAGE_ID,
  STALL_CODE,
  type VictimFlightRecorder,
} from "../backrun/victim-flight-recorder.js";
import type {
  BackrunEvaluatedWave,
  BackrunEvaluationOutcome,
  BackrunEvaluationReport,
} from "../backrun/victim-evaluator.js";
import {
  BuilderBundleExecutor,
  DEFAULT_PROPAMM_BUILDER_HTTP_TIMEOUT_MS,
  resolveStreamBuilderEndpoints,
  type BuilderBundleTransport,
  type StateStreamWaveDispositionEvent,
} from "../execution/builder-bundle-channel.js";
import {
  BuilderStateStreamSource,
  DEFAULT_BUILDER_STATE_STREAM_URL,
  DEFAULT_DUAL_BUILDER_STATE_STREAM_URLS,
  DEFAULT_STATE_STREAM_VENUE_TTL_MS,
  DEFAULT_TITAN_EU_STATE_STREAM_URL,
  deriveStreamName,
  type BuilderStateStreamSnapshot,
  type BuilderStateStreamWebSocketLike,
} from "../orderflow/builder-state-stream-source.js";
import {
  backrunLatencyFields,
  createBackrunVictimRuntime,
  createPinnedOwnerStateReader,
  backrunSigningState,
  type BackrunLatencyTimes,
  type BackrunVictimRuntime,
  type PinnedOwnerStateReader,
  type StateStreamSnapshotEvaluationReport,
} from "./backrun-victim-runtime.js";
import {
  normalizeOrderflowStateStreamName,
  ObservedOrderflowJournal,
  resolveOrderflowJournalDirFromContinuationDir,
  type OrderflowStateStreamAddressRole,
} from "../orderflow/observed-orderflow-journal.js";
import type { assembleLiveBlockScanRuntime } from "./live-blockscan-runtime.js";
import type { ProductionRuntime } from "../production-runtime.js";
import type {
  MevBlockerBackrunTrigger,
  StateStreamConnectionFlags,
} from "./mev-blocker-backrun-trigger.js";

type LiveBlockScanRuntime = Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>;

export const DEFAULT_STATE_STREAM_EVAL_TIMEOUT_MS = 280;
export const DEFAULT_STATE_STREAM_MAX_PROBE_EDGES = 400;
export const DEFAULT_TITAN_EU_STATE_STREAM_HTTP_TIMEOUT_MS = 400;
export const DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS = 3_500;
export const MAX_STATE_STREAM_SLOT_CUTOFF_GRACE_MS = 12_000;
export const DEFAULT_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK = 64;
export const LIVE_STATE_STREAM_FRAMES_SCHEMA = "state-stream-frames/v1" as const;
/** Default per-(stream, block) cap: 0 = unlimited (no 12-frames/block cap in Wave 5B). */
export const DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK = 0;
/** Default per-segment rotation threshold (32 MiB; rotates to `.0001.jsonl`, `.0002.jsonl`, ...). */
export const DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_STATE_STREAM_FRAMES_MAX_QUEUE = 256;
export const DEFAULT_STATE_STREAM_FRAMES_MAX_QUEUE_BYTES = 32 * 1024 * 1024;
const MAINNET_BEACON_GENESIS_TIME_SEC = 1_606_824_023;
const MAINNET_SLOT_DURATION_SEC = 12;
const FULL_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const MAX_RECORDER_DRAIN_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_RECORDED_GAPS_IN_MEMORY = 1_024;
const MAX_PENDING_GAP_MARKERS = 256;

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
 * Serializes evaluator `recordingFacts` (from `@w5-hot-js` `[report-schema]`) into JSON-safe
 * stringified records while strictly preserving `"ok" | "revert" | "not_run" | "unknown"` (never
 * writing `grossProfitWeth` / `gasUsed` / `estNetWei` for `"not_run"` or `"unknown"`, and never
 * coercing unrecognized statuses to `"not_run"`).
 */
export function serializeBackrunRecordingFacts(
  rawFacts: unknown,
  rawDiagnostics?: unknown,
): RecordedEvaluationFacts | undefined {
  const rec = rawFacts && typeof rawFacts === "object" && !Array.isArray(rawFacts)
    ? (rawFacts as Record<string, unknown>)
    : undefined;
  const dRec = rawDiagnostics && typeof rawDiagnostics === "object" && !Array.isArray(rawDiagnostics)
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
            // Strictly omit grossProfitWeth / gasUsed / estNetWei on not_run / unknown!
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

  if (
    r2Quotes.length === 0 &&
    enumTable.length === 0 &&
    enumCandidates.length === 0 &&
    cycleExecutions.length === 0 &&
    compilation === undefined
  ) {
    return undefined;
  }
  return {
    r2Quotes,
    ...(enumTable.length > 0 ? { enumTable } : {}),
    enumCandidates,
    cycleExecutions,
    ...(compilation ? { compilation } : {}),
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
  readonly closed: boolean;
}

interface RecorderStreamBlockState {
  framesRecorded: number;
  sawActiveFrame: boolean;
  withdrawalRecordedAfterActive: boolean;
  readonly emittedFrameKeys: Set<string>;
}

interface PendingFutureFrameBucket {
  readonly streamName: string;
  readonly targetBlock: number;
  readonly snaps: BuilderStateStreamSnapshot[];
  readonly seenKeys: Set<string>;
}

interface QueuedWriteItem {
  readonly segmentIndex: number;
  readonly payload: string;
  readonly byteLen: number;
  readonly key?: StateStreamFrameBusinessKey;
  readonly isGapMarker?: boolean;
  readonly isCloseMarker?: boolean;
}

/**
 * Non-blocking, fault-isolated, multi-segment rotating live State-Stream recorder.
 *
 * Writes per-stream policy lines, raw business frames keyed by `(runId, streamName, connectionEpoch, seq)`,
 * parent-hash bindings (and explicit unparented reasons such as `no_parent_head`), full lifecycle &
 * evaluation facts (`coalesced`, `preempted`, `withdrawn`, `aborted`, `deadline_exceeded`,
 * `unselected`, `unsubmitted`, `submitted`, builder disposition), and explicit `recording_gap` markers.
 *
 * Hot-path & fault-isolation guarantees:
 *   - Strictly async bounded write queue: evaluation and submission paths NEVER await disk I/O.
 *   - Unlimited frames per (stream, block) by default; rotates segments every `maxSegmentBytes`
 *     (default 32 MiB) to `state-stream-frames.0001.jsonl`, `.0002.jsonl`, ... past 100+ MiB.
 *   - Single frames > 256 KiB are written whole without truncation.
 *   - On queue full or disk write failure: never throws into trading path, emits explicit warnings,
 *     and records explicit `incompleteRanges` / `recording_gap` markers so offline replay marks
 *     affected frames as `incomplete / unknown` (never zero opportunity).
 *   - Omits `wsUrl` from persisted frames so WebSocket URLs/tokens are never logged.
 */
export class LiveStateStreamFrameRecorder {
  private readonly filePath: string;
  private readonly runId?: string;
  private readonly maxFramesPerBlock: number;
  private readonly rotateSegments: boolean;
  private readonly maxSegmentBytes: number;
  private readonly hardMaxTotalBytes: number;
  private readonly hardMaxSubmittedBytes: number;
  private readonly maxQueue: number;
  private readonly maxQueueBytes: number;
  private readonly onWarning?: (msg: string, gap?: StateStreamRecordingGapRecord) => void;
  private readonly onError?: (err: Error, gap?: StateStreamRecordingGapRecord) => void;
  private readonly writeSegmentChunk?: (segmentPath: string, chunk: string) => Promise<void>;

  private readonly policiesByStream = new Map<string, StateStreamFrameRecorderPolicy>();
  private readonly policyEmittedStreams = new Set<string>();
  private readonly blockStatesByStream = new Map<string, Map<number, RecorderStreamBlockState>>();
  private readonly emittedUnparentedKeys = new Set<string>();
  private readonly pendingFuture = new Map<string, PendingFutureFrameBucket>();
  private readonly queue: QueuedWriteItem[] = [];
  private readonly recordingGaps: StateStreamRecordingGapRecord[] = [];
  private readonly pendingGapMarkers: StateStreamRecordingGapRecord[] = [];

  private dirReady = false;
  private drainPromise: Promise<void> | null = null;
  private closed = false;
  private currentSegmentIndex = 0;
  private segmentsRotated = 0;
  private currentSegmentBytes = 0;
  private queuedBytes = 0;
  private lastWriteFailed = false;

  private recordedFrames = 0;
  private recordedUnparentedFrames = 0;
  private recordedSubmittedFrames = 0;
  private recordedSubmittedMarks = 0;
  private recordedLifecycleEvents = 0;
  private recordedPolicies = 0;
  private recordedGapMarkers = 0;
  private droppedDuplicate = 0;
  private droppedBlockCap = 0;
  private droppedByteCap = 0;
  private droppedSubmittedByteCap = 0;
  private droppedQueueFull = 0;
  private droppedInvalidParent = 0;
  private bytesQueuedOrWritten = 0;
  private submittedBytesQueuedOrWritten = 0;
  private bytesWritten = 0;
  private writeErrors = 0;
  private totalGapLostRecords = 0;

  constructor(opts: {
    readonly filePath: string;
    readonly runId?: string;
    readonly maxFramesPerBlock?: number;
    readonly maxTotalBytes?: number;
    readonly maxSegmentBytes?: number;
    readonly rotateSegments?: boolean;
    readonly maxSubmittedBytes?: number;
    readonly maxQueue?: number;
    readonly maxQueueBytes?: number;
    readonly onWarning?: (msg: string, gap?: StateStreamRecordingGapRecord) => void;
    readonly onError?: (err: Error, gap?: StateStreamRecordingGapRecord) => void;
    readonly writeSegmentChunk?: (segmentPath: string, chunk: string) => Promise<void>;
  }) {
    this.filePath = opts.filePath;
    this.runId = typeof opts.runId === "string" && opts.runId.trim() ? opts.runId.trim() : undefined;
    this.maxFramesPerBlock =
      opts.maxFramesPerBlock !== undefined &&
      Number.isFinite(opts.maxFramesPerBlock) &&
      opts.maxFramesPerBlock > 0
        ? Math.floor(opts.maxFramesPerBlock)
        : Number.POSITIVE_INFINITY;
    const isExplicitLegacyCap =
      opts.rotateSegments !== true &&
      opts.maxSegmentBytes === undefined &&
      opts.maxTotalBytes !== undefined &&
      Number.isFinite(opts.maxTotalBytes) &&
      opts.maxTotalBytes < DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES;
    this.rotateSegments = !isExplicitLegacyCap;
    const segCandidate =
      opts.maxSegmentBytes ??
      (opts.maxTotalBytes !== undefined && opts.maxTotalBytes >= DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES
        ? opts.maxTotalBytes
        : DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES);
    this.maxSegmentBytes = Math.max(1024, Math.floor(segCandidate));
    this.hardMaxTotalBytes = isExplicitLegacyCap
      ? Math.max(1024, Math.floor(opts.maxTotalBytes!))
      : Number.POSITIVE_INFINITY;
    this.hardMaxSubmittedBytes = isExplicitLegacyCap
      ? Math.max(1024, Math.floor(opts.maxSubmittedBytes ?? DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES))
      : Number.POSITIVE_INFINITY;
    this.maxQueue = Math.max(1, Math.floor(opts.maxQueue ?? DEFAULT_STATE_STREAM_FRAMES_MAX_QUEUE));
    this.maxQueueBytes = Math.max(
      4096,
      Math.floor(opts.maxQueueBytes ?? DEFAULT_STATE_STREAM_FRAMES_MAX_QUEUE_BYTES),
    );
    this.onWarning = opts.onWarning;
    this.onError = opts.onError;
    this.writeSegmentChunk = opts.writeSegmentChunk;
  }

  setStreamPolicy(streamName: string, policy: StateStreamFrameRecorderPolicy): void {
    const key = streamName.trim() || "bombora";
    this.policiesByStream.set(key, Object.freeze({ ...policy }));
  }

  private emitWarning(msg: string, gap?: StateStreamRecordingGapRecord): void {
    try {
      this.onWarning?.(msg, gap);
    } catch {
      // Never propagate observer/warning callback failures into the trading path.
    }
  }

  private recordGap(gap: StateStreamRecordingGapRecord): void {
    this.totalGapLostRecords += gap.lostCount;
    const prev = this.recordingGaps[this.recordingGaps.length - 1];
    if (
      prev &&
      prev.reason === gap.reason &&
      prev.streamName === gap.streamName &&
      prev.segmentIndex === gap.segmentIndex &&
      gap.reason === "queue_full" &&
      gap.timestampMs - prev.timestampMs <= 2_000
    ) {
      const merged: StateStreamRecordingGapRecord = Object.freeze({
        ...prev,
        lastKey: gap.lastKey ?? prev.lastKey,
        lostCount: prev.lostCount + gap.lostCount,
        timestampMs: gap.timestampMs,
      });
      this.recordingGaps[this.recordingGaps.length - 1] = merged;
      if (this.pendingGapMarkers.length > 0 && this.pendingGapMarkers[this.pendingGapMarkers.length - 1] === prev) {
        this.pendingGapMarkers[this.pendingGapMarkers.length - 1] = merged;
      } else if (this.pendingGapMarkers.length < MAX_PENDING_GAP_MARKERS) {
        this.pendingGapMarkers.push(merged);
      }
      return;
    }
    const frozenGap = Object.freeze({ ...gap });
    if (this.recordingGaps.length >= MAX_RECORDED_GAPS_IN_MEMORY) {
      this.recordingGaps.shift();
    }
    this.recordingGaps.push(frozenGap);
    if (this.pendingGapMarkers.length < MAX_PENDING_GAP_MARKERS) {
      this.pendingGapMarkers.push(frozenGap);
    }
  }

  private enqueueWrite(
    payload: string,
    opts: {
      readonly key?: StateStreamFrameBusinessKey;
      readonly isSubmitted?: boolean;
      readonly isGapMarker?: boolean;
      readonly isCloseMarker?: boolean;
    } = {},
  ): boolean {
    const byteLen = Buffer.byteLength(payload, "utf8");
    const isMetaMarker = opts.isGapMarker === true || opts.isCloseMarker === true;
    if (!this.rotateSegments && !isMetaMarker) {
      if (opts.isSubmitted) {
        if (this.submittedBytesQueuedOrWritten + byteLen > this.hardMaxSubmittedBytes) {
          this.droppedSubmittedByteCap++;
          return false;
        }
      } else if (this.bytesQueuedOrWritten + byteLen > this.hardMaxTotalBytes) {
        this.droppedByteCap++;
        return false;
      }
    }

    const queueLimit = opts.isSubmitted ? Math.max(this.maxQueue * 4, 1024) : this.maxQueue;
    const byteLimit = opts.isSubmitted ? Math.max(this.maxQueueBytes * 2, 64 * 1024 * 1024) : this.maxQueueBytes;
    const queueFull =
      !isMetaMarker &&
      (this.queue.length >= queueLimit || (this.queue.length > 0 && this.queuedBytes + byteLen > byteLimit));
    if (queueFull) {
      this.droppedQueueFull++;
      const gap: StateStreamRecordingGapRecord = {
        reason: "queue_full",
        ...(this.runId ? { runId: this.runId } : {}),
        ...(opts.key?.streamName ? { streamName: opts.key.streamName } : {}),
        segmentIndex: this.currentSegmentIndex,
        segmentPath: stateStreamFrameSegmentPath(this.filePath, this.currentSegmentIndex),
        ...(opts.key ? { firstKey: opts.key, lastKey: opts.key } : {}),
        lostCount: 1,
        timestampMs: Date.now(),
        errorMessage: `recording queue full (queued=${this.queue.length}/${queueLimit}, queuedBytes=${this.queuedBytes})`,
      };
      this.recordGap(gap);
      this.emitWarning(gap.errorMessage!, gap);
      this.scheduleDrain();
      return false;
    }

    let segmentIndex = this.currentSegmentIndex;
    if (this.rotateSegments && !opts.isCloseMarker) {
      if (this.currentSegmentBytes > 0 && this.currentSegmentBytes + byteLen > this.maxSegmentBytes) {
        this.currentSegmentIndex++;
        this.segmentsRotated++;
        this.currentSegmentBytes = 0;
        segmentIndex = this.currentSegmentIndex;
      }
      this.currentSegmentBytes += byteLen;
    } else if (this.rotateSegments && opts.isCloseMarker) {
      this.currentSegmentBytes += byteLen;
    }
    if (!isMetaMarker) {
      if (opts.isSubmitted) {
        this.submittedBytesQueuedOrWritten += byteLen;
      } else {
        this.bytesQueuedOrWritten += byteLen;
      }
    }
    this.queuedBytes += byteLen;
    this.queue.push({
      segmentIndex,
      payload,
      byteLen,
      ...(opts.key ? { key: opts.key } : {}),
      ...(opts.isGapMarker ? { isGapMarker: true } : {}),
      ...(opts.isCloseMarker ? { isCloseMarker: true } : {}),
    });
    this.scheduleDrain();
    return true;
  }

  recordCorrelationGap(input: {
    readonly streamName: string;
    readonly seq: number;
    readonly targetBlock?: number | null;
    readonly reason: string;
    readonly signalId?: string;
    readonly disposition?: string;
  }): void {
    const streamName = (input.streamName || "bombora").trim() || "bombora";
    const gap: StateStreamRecordingGapRecord = {
      reason: "missing_correlation_epoch",
      ...(this.runId ? { runId: this.runId } : {}),
      streamName,
      segmentIndex: this.currentSegmentIndex,
      segmentPath: stateStreamFrameSegmentPath(this.filePath, this.currentSegmentIndex),
      lostCount: 1,
      timestampMs: Date.now(),
      errorMessage:
        `missing connectionEpoch on ${input.disposition ?? "disposition"} ` +
        `stream=${streamName} seq=${input.seq}` +
        (input.signalId ? ` signal=${input.signalId.slice(0, 10)}` : "") +
        ` (${input.reason})`,
    };
    this.recordGap(gap);
    this.emitWarning(gap.errorMessage!, gap);
    if (!this.closed) {
      this.scheduleDrain();
    }
  }

  recordSnapshot(input: {
    readonly streamName: string;
    readonly snap: BuilderStateStreamSnapshot;
    readonly parentHead: BackrunBlockHeader | undefined;
  }): boolean {
    if (this.closed) return false;
    const { snap, parentHead } = input;
    const streamName = (input.streamName || snap.streamName || "bombora").trim() || "bombora";
    if (snap.targetBlock === null || !Number.isSafeInteger(snap.targetBlock) || snap.targetBlock < 1) {
      this.droppedInvalidParent++;
      if (!this.rotateSegments) return false;
      return this.enqueueUnparentedFrame(streamName, snap, parentHead, "missing_target_block");
    }
    if (!parentHead || !FULL_HASH_RE.test(parentHead.hash)) {
      this.droppedInvalidParent++;
      if (!this.rotateSegments) return false;
      return this.enqueueUnparentedFrame(streamName, snap, undefined, "no_parent_head");
    }
    if (parentHead.number === snap.targetBlock - 1) {
      return this.enqueueFrameWithParent(streamName, snap, parentHead);
    }
    if (snap.targetBlock === parentHead.number + 2) {
      this.pruneFutureBuckets(parentHead.number);
      const bucketKey = `${streamName}|${snap.targetBlock}`;
      let bucket = this.pendingFuture.get(bucketKey);
      if (!bucket) {
        bucket = {
          streamName,
          targetBlock: snap.targetBlock,
          snaps: [],
          seenKeys: new Set(),
        };
        this.pendingFuture.set(bucketKey, bucket);
      }
      const futureBizKey = `${snap.connectionEpoch}|${snap.seq}`;
      if (bucket.seenKeys.has(futureBizKey)) {
        this.droppedDuplicate++;
        return false;
      }
      const futureBucketCap = Number.isFinite(this.maxFramesPerBlock)
        ? this.maxFramesPerBlock + 1
        : 4096;
      if (bucket.snaps.length >= futureBucketCap) {
        this.droppedBlockCap++;
        return false;
      }
      bucket.seenKeys.add(futureBizKey);
      bucket.snaps.push(snap);
      return true;
    }
    this.droppedInvalidParent++;
    if (!this.rotateSegments) return false;
    const reason = snap.targetBlock <= parentHead.number ? "stale_target_block" : "future_block_mismatch";
    return this.enqueueUnparentedFrame(streamName, snap, parentHead, reason);
  }

  recordSubmittedSnapshot(input: {
    readonly streamName: string;
    readonly snap: BuilderStateStreamSnapshot;
    readonly parentHead: BackrunBlockHeader | undefined;
    readonly submissionId?: string;
    readonly wave?: 1 | 2;
  }): boolean {
    if (this.closed) return false;
    const { snap, parentHead, submissionId, wave } = input;
    const streamName = (input.streamName || snap.streamName || "bombora").trim() || "bombora";
    if (snap.targetBlock === null || !Number.isSafeInteger(snap.targetBlock) || snap.targetBlock < 1) {
      this.droppedInvalidParent++;
      return false;
    }
    if (!parentHead || !FULL_HASH_RE.test(parentHead.hash) || parentHead.number !== snap.targetBlock - 1) {
      this.droppedInvalidParent++;
      return false;
    }
    const targetBlock = snap.targetBlock;
    const parentHashLower = parentHead.hash.toLowerCase();
    const state = this.getBlockState(streamName, targetBlock);
    const emittedKey = `${snap.connectionEpoch}|${snap.seq}`;
    const cleanSubmissionId = typeof submissionId === "string" && submissionId.trim() ? submissionId.trim() : undefined;
    const bizKey: StateStreamFrameBusinessKey = {
      ...(this.runId ? { runId: this.runId } : {}),
      streamName,
      connectionEpoch: snap.connectionEpoch,
      seq: snap.seq,
      targetBlock,
    };

    if (state.emittedFrameKeys.has(emittedKey)) {
      const markLine =
        JSON.stringify({
          type: "frame_submitted_mark",
          schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
          ...(this.runId ? { runId: this.runId } : {}),
          streamName,
          connectionEpoch: snap.connectionEpoch,
          targetBlock,
          parentBlock: parentHead.number,
          parentBlockHash: parentHashLower,
          seq: snap.seq,
          submitted: true,
          ...(cleanSubmissionId ? { submissionId: cleanSubmissionId } : {}),
          ...(wave !== undefined ? { wave } : {}),
        }) + "\n";
      const ok = this.enqueueWrite(markLine, { key: bizKey, isSubmitted: true });
      if (ok) {
        this.recordedSubmittedMarks++;
      }
      return ok;
    }

    const { policyLine, emittingPolicy } = this.preparePolicyLine(streamName);
    const frameLine = this.serializeFrameLine(streamName, snap, parentHead, {
      submitted: true,
      ...(cleanSubmissionId ? { submissionId: cleanSubmissionId } : {}),
      ...(wave !== undefined ? { wave } : {}),
    });
    const payload = policyLine + frameLine;
    const ok = this.enqueueWrite(payload, { key: bizKey, isSubmitted: true });
    if (!ok) return false;
    if (emittingPolicy) {
      this.policyEmittedStreams.add(streamName);
      this.recordedPolicies++;
    }
    state.emittedFrameKeys.add(emittedKey);
    this.recordedFrames++;
    this.recordedSubmittedFrames++;
    return true;
  }

  recordFrameLifecycle(input: {
    readonly streamName: string;
    readonly connectionEpoch: number;
    readonly seq: number;
    readonly targetBlock?: number | null;
    readonly parentBlock?: number | null;
    readonly parentBlockHash?: string | null;
    readonly lifecycleOutcome: StateStreamFrameLifecycleOutcome;
    readonly reason?: string;
    readonly evalOutcome?: string;
    readonly receivedAtMs?: number;
    readonly recordedAtMs?: number;
    readonly evalMs?: number;
    readonly preemptedBySeq?: number;
    readonly coalescedBySeq?: number;
    readonly submissionId?: string;
    readonly signalId?: string;
    readonly wave?: number;
    readonly revision?: number | null;
    readonly disposition?: string;
    readonly winningWave?: {
      readonly wave: number;
      readonly replacementUuid?: string;
      readonly amountInWeth?: string;
      readonly grossProfitWei: string;
      readonly coinbaseBidWei: string;
      readonly expectedNetProfitWei: string;
      readonly gasUsed: string;
      readonly edgeIds: readonly string[];
    } | null;
    readonly r2WitnessFunnel?: Record<string, unknown>;
    readonly enumBreakdown?: Record<string, unknown>;
    readonly recordingFacts?: RecordedEvaluationFacts;
    readonly builderResponse?: Record<string, unknown>;
  }): boolean {
    if (this.closed) return false;
    // In legacy explicit hard-cap mode (small maxTotalBytes for C2 backward compat), do not consume
    // tight regular byte budgets with auxiliary lifecycle lines that legacy C2 tests didn't budget for.
    if (!this.rotateSegments) return false;
    const streamName = (input.streamName || "bombora").trim() || "bombora";
    const connectionEpoch = Number.isSafeInteger(input.connectionEpoch) ? input.connectionEpoch : 1;
    const bizKey: StateStreamFrameBusinessKey = {
      ...(this.runId ? { runId: this.runId } : {}),
      streamName,
      connectionEpoch,
      seq: input.seq,
      ...(input.targetBlock !== undefined ? { targetBlock: input.targetBlock } : {}),
    };
    const normalizedReason =
      typeof input.reason === "string" && input.reason.trim().length > 0
        ? input.reason.trim().slice(0, 512)
        : input.lifecycleOutcome === "eval_error" || input.evalOutcome === "rpc_error"
          ? "eval:rpc_error_unspecified"
          : undefined;
    const line =
      JSON.stringify({
        type: "frame_lifecycle",
        schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
        ...(this.runId ? { runId: this.runId } : {}),
        streamName,
        connectionEpoch,
        seq: input.seq,
        ...(input.targetBlock !== undefined ? { targetBlock: input.targetBlock } : {}),
        ...(input.parentBlock !== undefined ? { parentBlock: input.parentBlock } : {}),
        ...(input.parentBlockHash !== undefined
          ? { parentBlockHash: input.parentBlockHash ? input.parentBlockHash.toLowerCase() : null }
          : {}),
        lifecycleOutcome: input.lifecycleOutcome,
        recordedAtMs: input.recordedAtMs ?? Date.now(),
        ...(input.receivedAtMs !== undefined ? { receivedAtMs: input.receivedAtMs } : {}),
        ...(normalizedReason ? { reason: normalizedReason } : {}),
        ...(input.evalOutcome ? { evalOutcome: input.evalOutcome } : {}),
        ...(input.evalMs !== undefined && Number.isFinite(input.evalMs)
          ? { evalMs: Number(input.evalMs.toFixed(3)) }
          : {}),
        ...(input.preemptedBySeq !== undefined ? { preemptedBySeq: input.preemptedBySeq } : {}),
        ...(input.coalescedBySeq !== undefined ? { coalescedBySeq: input.coalescedBySeq } : {}),
        ...(input.submissionId ? { submissionId: input.submissionId } : {}),
        ...(input.signalId ? { signalId: input.signalId } : {}),
        ...(input.wave !== undefined ? { wave: input.wave } : {}),
        ...(input.revision !== undefined ? { revision: input.revision } : {}),
        ...(input.disposition ? { disposition: input.disposition } : {}),
        ...(input.winningWave !== undefined ? { winningWave: input.winningWave } : {}),
        ...(input.r2WitnessFunnel ? { r2WitnessFunnel: input.r2WitnessFunnel } : {}),
        ...(input.enumBreakdown ? { enumBreakdown: input.enumBreakdown } : {}),
        ...(input.recordingFacts ? { recordingFacts: input.recordingFacts } : {}),
        ...(input.builderResponse ? { builderResponse: input.builderResponse } : {}),
      }) + "\n";
    const ok = this.enqueueWrite(line, {
      key: bizKey,
      isSubmitted: input.lifecycleOutcome === "submitted" || input.lifecycleOutcome === "builder_response",
    });
    if (ok) {
      this.recordedLifecycleEvents++;
    }
    return ok;
  }

  onCanonicalHead(head: BackrunBlockHeader): void {
    if (this.closed || !FULL_HASH_RE.test(head.hash) || this.pendingFuture.size === 0) return;
    const readyBuckets: PendingFutureFrameBucket[] = [];
    const skippedBuckets: PendingFutureFrameBucket[] = [];
    for (const [key, bucket] of this.pendingFuture.entries()) {
      if (bucket.targetBlock <= head.number) {
        this.pendingFuture.delete(key);
        skippedBuckets.push(bucket);
      } else if (bucket.targetBlock === head.number + 1) {
        this.pendingFuture.delete(key);
        readyBuckets.push(bucket);
      }
    }
    for (const bucket of readyBuckets) {
      for (const snap of bucket.snaps) {
        this.enqueueFrameWithParent(bucket.streamName, snap, head);
      }
    }
    if (this.rotateSegments) {
      for (const bucket of skippedBuckets) {
        for (const snap of bucket.snaps) {
          this.enqueueUnparentedFrame(bucket.streamName, snap, head, "future_block_head_skipped");
        }
      }
    }
  }

  private pruneFutureBuckets(currentHeadNumber: number): void {
    for (const [key, bucket] of this.pendingFuture.entries()) {
      if (bucket.targetBlock <= currentHeadNumber) {
        this.pendingFuture.delete(key);
        if (this.rotateSegments) {
          for (const snap of bucket.snaps) {
            this.enqueueUnparentedFrame(bucket.streamName, snap, undefined, "future_block_head_skipped");
          }
        }
      }
    }
  }

  private getBlockState(streamName: string, targetBlock: number): RecorderStreamBlockState {
    let byBlock = this.blockStatesByStream.get(streamName);
    if (!byBlock) {
      byBlock = new Map();
      this.blockStatesByStream.set(streamName, byBlock);
    }
    let state = byBlock.get(targetBlock);
    if (!state) {
      state = {
        framesRecorded: 0,
        sawActiveFrame: false,
        withdrawalRecordedAfterActive: false,
        emittedFrameKeys: new Set(),
      };
      byBlock.set(targetBlock, state);
      if (byBlock.size > 16) {
        const oldest = byBlock.keys().next().value;
        if (oldest !== undefined) byBlock.delete(oldest);
      }
    }
    return state;
  }

  private preparePolicyLine(streamName: string): {
    readonly policyLine: string;
    readonly emittingPolicy: boolean;
  } {
    const streamPolicy = this.policiesByStream.get(streamName);
    if (streamPolicy && !this.policyEmittedStreams.has(streamName)) {
      return {
        policyLine:
          JSON.stringify({
            type: "policy",
            schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
            ...(this.runId ? { runId: this.runId } : {}),
            streamName,
            policy: streamPolicy,
          }) + "\n",
        emittingPolicy: true,
      };
    }
    return { policyLine: "", emittingPolicy: false };
  }

  private serializeFramePayload(
    snap: BuilderStateStreamSnapshot,
    submittedMeta?: {
      readonly submitted: true;
      readonly submissionId?: string;
      readonly wave?: 1 | 2;
    },
  ): Record<string, unknown> {
    return {
      streamName: snap.streamName,
      connectionEpoch: snap.connectionEpoch,
      seq: snap.seq,
      targetBlock: snap.targetBlock,
      targetSlot: snap.targetSlot,
      ...(snap.feeRecipient !== undefined ? { feeRecipient: snap.feeRecipient } : {}),
      hasTrustedMetadata: snap.hasTrustedMetadata,
      receivedAtMs: snap.receivedAtMs,
      earliestExpiresAtMs: snap.earliestExpiresAtMs,
      venues: snap.venues,
      pricedAddresses: snap.pricedAddresses,
      stateDiffAddresses: snap.stateDiffAddresses,
      withdrawnAddresses: snap.withdrawnAddresses,
      conflictingAddresses: snap.conflictingAddresses,
      mergedStateDiff: snap.mergedStateDiff,
      stateDiffDigest: snap.stateDiffDigest,
      ...(snap.venueInputDigests ? { venueInputDigests: snap.venueInputDigests } : {}),
      ...(submittedMeta?.submitted ? { submitted: true } : {}),
      ...(submittedMeta?.submissionId ? { submissionIds: [submittedMeta.submissionId] } : {}),
    };
  }

  private serializeFrameLine(
    streamName: string,
    snap: BuilderStateStreamSnapshot,
    parentHead: BackrunBlockHeader,
    submittedMeta?: {
      readonly submitted: true;
      readonly submissionId?: string;
      readonly wave?: 1 | 2;
    },
  ): string {
    return (
      JSON.stringify({
        type: "frame",
        schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
        ...(this.runId ? { runId: this.runId } : {}),
        parentBlock: parentHead.number,
        parentBlockHash: parentHead.hash.toLowerCase(),
        parentTimestampSec: parentHead.timestamp,
        streamName,
        connectionEpoch: snap.connectionEpoch,
        seq: snap.seq,
        ...(submittedMeta?.submitted ? { submitted: true } : {}),
        ...(submittedMeta?.submissionId ? { submissionId: submittedMeta.submissionId } : {}),
        ...(submittedMeta?.wave !== undefined ? { wave: submittedMeta.wave } : {}),
        frame: this.serializeFramePayload(snap, submittedMeta),
      }) + "\n"
    );
  }

  private enqueueUnparentedFrame(
    streamName: string,
    snap: BuilderStateStreamSnapshot,
    observedHead: BackrunBlockHeader | undefined,
    unparentedReason: string,
  ): boolean {
    const dedupKey = `${streamName}|${snap.connectionEpoch}|${snap.seq}`;
    if (this.emittedUnparentedKeys.has(dedupKey)) {
      this.droppedDuplicate++;
      return false;
    }
    const { policyLine, emittingPolicy } = this.preparePolicyLine(streamName);
    const frameLine =
      JSON.stringify({
        type: "frame",
        schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
        ...(this.runId ? { runId: this.runId } : {}),
        parentBlock: null,
        parentBlockHash: null,
        ...(observedHead
          ? {
              observedHeadBlock: observedHead.number,
              observedHeadHash: observedHead.hash.toLowerCase(),
            }
          : {}),
        unparentedReason,
        streamName,
        connectionEpoch: snap.connectionEpoch,
        seq: snap.seq,
        frame: this.serializeFramePayload(snap),
      }) + "\n";
    const bizKey: StateStreamFrameBusinessKey = {
      ...(this.runId ? { runId: this.runId } : {}),
      streamName,
      connectionEpoch: snap.connectionEpoch,
      seq: snap.seq,
      targetBlock: snap.targetBlock,
    };
    const ok = this.enqueueWrite(policyLine + frameLine, { key: bizKey });
    if (!ok) return false;
    if (this.emittedUnparentedKeys.size >= 8_192) {
      const oldest = this.emittedUnparentedKeys.values().next().value;
      if (oldest !== undefined) this.emittedUnparentedKeys.delete(oldest);
    }
    this.emittedUnparentedKeys.add(dedupKey);
    if (emittingPolicy) {
      this.policyEmittedStreams.add(streamName);
      this.recordedPolicies++;
    }
    this.recordedFrames++;
    this.recordedUnparentedFrames++;
    return true;
  }

  private enqueueFrameWithParent(
    streamName: string,
    snap: BuilderStateStreamSnapshot,
    parentHead: BackrunBlockHeader,
  ): boolean {
    const targetBlock = snap.targetBlock!;
    const state = this.getBlockState(streamName, targetBlock);
    // P0-08(A): Deduplicate strictly by business key `(streamName, connectionEpoch, seq)` —
    // never drop distinct frames solely because their merged stateDiffDigest matches a prior frame!
    const emittedKey = `${snap.connectionEpoch}|${snap.seq}`;
    if (state.emittedFrameKeys.has(emittedKey)) {
      this.droppedDuplicate++;
      return false;
    }
    const isWithdrawal = snap.activeVenueCount === 0 || snap.slotCount === 0;
    if (state.framesRecorded >= this.maxFramesPerBlock) {
      const allowExtraWithdrawal = isWithdrawal && state.sawActiveFrame && !state.withdrawalRecordedAfterActive;
      if (!allowExtraWithdrawal) {
        this.droppedBlockCap++;
        return false;
      }
    }

    const { policyLine, emittingPolicy } = this.preparePolicyLine(streamName);
    const frameLine = this.serializeFrameLine(streamName, snap, parentHead);
    const payload = policyLine + frameLine;
    const bizKey: StateStreamFrameBusinessKey = {
      ...(this.runId ? { runId: this.runId } : {}),
      streamName,
      connectionEpoch: snap.connectionEpoch,
      seq: snap.seq,
      targetBlock,
    };
    const ok = this.enqueueWrite(payload, { key: bizKey });
    if (!ok) return false;

    if (emittingPolicy) {
      this.policyEmittedStreams.add(streamName);
      this.recordedPolicies++;
    }
    state.emittedFrameKeys.add(emittedKey);
    state.framesRecorded++;
    if (!isWithdrawal) {
      state.sawActiveFrame = true;
    } else if (state.sawActiveFrame) {
      state.withdrawalRecordedAfterActive = true;
    }

    this.recordedFrames++;
    return true;
  }

  private scheduleDrain(): void {
    if (this.drainPromise) return;
    this.drainPromise = this.drainLoop().finally(() => {
      this.drainPromise = null;
      if (this.queue.length > 0 || (this.pendingGapMarkers.length > 0 && !this.lastWriteFailed)) {
        this.scheduleDrain();
      }
    });
  }

  private async drainLoop(): Promise<void> {
    while (this.queue.length > 0 || (this.pendingGapMarkers.length > 0 && !this.lastWriteFailed)) {
      if (this.queue.length === 0 && this.pendingGapMarkers.length > 0 && !this.lastWriteFailed) {
        const gapsToEmit = this.pendingGapMarkers.splice(0, this.pendingGapMarkers.length);
        for (const gap of gapsToEmit) {
          const gapLine =
            JSON.stringify({
              type: "recording_gap",
              schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
              ...gap,
            }) + "\n";
          this.enqueueWrite(gapLine, { isGapMarker: true });
        }
        if (this.queue.length === 0) break;
      }

      const first = this.queue[0]!;
      const segIdx = first.segmentIndex;
      const batchItems: QueuedWriteItem[] = [];
      let batchBytes = 0;
      while (this.queue.length > 0) {
        const next = this.queue[0]!;
        if (next.segmentIndex !== segIdx) break;
        if (batchItems.length > 0 && batchBytes + next.byteLen > MAX_RECORDER_DRAIN_BATCH_BYTES) break;
        batchItems.push(this.queue.shift()!);
        batchBytes += next.byteLen;
      }
      this.queuedBytes = Math.max(0, this.queuedBytes - batchBytes);
      const batchPayload =
        batchItems.length === 1 ? batchItems[0]!.payload : batchItems.map((it) => it.payload).join("");
      const segmentPath = stateStreamFrameSegmentPath(this.filePath, segIdx);

      try {
        if (this.writeSegmentChunk) {
          await this.writeSegmentChunk(segmentPath, batchPayload);
        } else {
          if (!this.dirReady) {
            await mkdir(dirname(segmentPath), { recursive: true, mode: 0o700 });
            this.dirReady = true;
          }
          await appendFile(segmentPath, batchPayload, { encoding: "utf8", mode: 0o600 });
        }
        this.bytesWritten += batchBytes;
        this.lastWriteFailed = false;
        for (const it of batchItems) {
          if (it.isGapMarker) this.recordedGapMarkers++;
        }
      } catch (err) {
        const errorObj = err instanceof Error ? err : new Error(String(err));
        this.writeErrors++;
        this.lastWriteFailed = true;
        const nonGapItems = batchItems.filter((it) => !it.isGapMarker && !it.isCloseMarker);
        let gap: StateStreamRecordingGapRecord | undefined;
        if (nonGapItems.length > 0) {
          let firstKey: StateStreamFrameBusinessKey | undefined;
          let lastKey: StateStreamFrameBusinessKey | undefined;
          for (const it of nonGapItems) {
            if (it.key) {
              if (!firstKey) firstKey = it.key;
              lastKey = it.key;
            }
          }
          gap = {
            reason: "write_error",
            ...(this.runId ? { runId: this.runId } : {}),
            ...(firstKey?.streamName ?? lastKey?.streamName
              ? { streamName: firstKey?.streamName ?? lastKey?.streamName }
              : {}),
            segmentIndex: segIdx,
            segmentPath,
            ...(firstKey ? { firstKey } : {}),
            ...(lastKey ? { lastKey } : {}),
            lostCount: nonGapItems.length,
            timestampMs: Date.now(),
            errorMessage: errorObj.message,
          };
          this.recordGap(gap);
          this.emitWarning(`frame recorder write error on ${segmentPath}: ${errorObj.message}`, gap);
        }
        try {
          this.onError?.(errorObj, gap);
        } catch {
          // Never propagate error callback exceptions out of background drain loop.
        }
      }
    }
  }

  async flush(): Promise<void> {
    while (this.drainPromise || this.queue.length > 0 || (this.pendingGapMarkers.length > 0 && !this.lastWriteFailed)) {
      if (!this.drainPromise && (this.queue.length > 0 || (this.pendingGapMarkers.length > 0 && !this.lastWriteFailed))) {
        this.scheduleDrain();
      }
      if (this.drainPromise) {
        await this.drainPromise;
      }
    }
  }

  async close(): Promise<void> {
    if (this.rotateSegments && this.pendingFuture.size > 0) {
      for (const bucket of this.pendingFuture.values()) {
        for (const snap of bucket.snaps) {
          this.enqueueUnparentedFrame(bucket.streamName, snap, undefined, "future_block_unmatched_on_close");
        }
      }
    }
    this.closed = true;
    this.pendingFuture.clear();
    await this.flush();

    // P0-10: Emit a clean `recorder_close` integrity marker ONLY when every write succeeded
    // with zero write errors, zero queue drops, and zero recording gaps (never when last write failed!).
    const wroteAnything =
      this.recordedFrames > 0 ||
      this.recordedLifecycleEvents > 0 ||
      this.recordedPolicies > 0 ||
      this.recordedSubmittedMarks > 0;
    const isClean =
      this.writeErrors === 0 &&
      !this.lastWriteFailed &&
      this.droppedQueueFull === 0 &&
      this.recordingGaps.length === 0;
    if (wroteAnything && isClean) {
      const closeLine =
        JSON.stringify({
          type: "recorder_close",
          schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
          ...(this.runId ? { runId: this.runId } : {}),
          finalSegmentIndex: this.currentSegmentIndex,
          recordedFrames: this.recordedFrames,
          recordedUnparentedFrames: this.recordedUnparentedFrames,
          recordedSubmittedFrames: this.recordedSubmittedFrames,
          recordedSubmittedMarks: this.recordedSubmittedMarks,
          recordedLifecycleEvents: this.recordedLifecycleEvents,
          writeErrors: this.writeErrors,
          queueDropped: this.droppedQueueFull,
          clean: true,
          closedAtMs: Date.now(),
        }) + "\n";
      this.enqueueWrite(closeLine, { isCloseMarker: true });
      await this.flush();
    }
  }

  metrics(): LiveStateStreamFrameRecorderMetrics {
    let bufferedFutureFrames = 0;
    for (const b of this.pendingFuture.values()) bufferedFutureFrames += b.snaps.length;
    return Object.freeze({
      filePath: this.filePath,
      ...(this.runId ? { runId: this.runId } : {}),
      currentSegmentIndex: this.currentSegmentIndex,
      segmentsRotated: this.segmentsRotated,
      recordedFrames: this.recordedFrames,
      recordedUnparentedFrames: this.recordedUnparentedFrames,
      recordedSubmittedFrames: this.recordedSubmittedFrames,
      recordedSubmittedMarks: this.recordedSubmittedMarks,
      recordedLifecycleEvents: this.recordedLifecycleEvents,
      recordedPolicies: this.recordedPolicies,
      recordedGapMarkers: this.recordedGapMarkers,
      bufferedFutureFrames,
      droppedDuplicate: this.droppedDuplicate,
      droppedBlockCap: this.droppedBlockCap,
      droppedByteCap: this.droppedByteCap,
      droppedSubmittedByteCap: this.droppedSubmittedByteCap,
      droppedQueueFull: this.droppedQueueFull,
      droppedInvalidParent: this.droppedInvalidParent,
      submittedBytesQueuedOrWritten: this.submittedBytesQueuedOrWritten,
      bytesWritten: this.bytesWritten,
      writeErrors: this.writeErrors,
      totalGapLostRecords: this.totalGapLostRecords,
      hasRecordingGaps: this.recordingGaps.length > 0,
      incompleteRanges: Object.freeze([...this.recordingGaps]),
      queuedItems: this.queue.length,
      queuedBytes: this.queuedBytes,
      closed: this.closed,
    });
  }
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
      // Use verified Mainnet beacon slot start when consistent with head timestamp (handles missed slots cleanly).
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
  readonly enableTitanBundleStatsObservation: boolean;
  readonly minNetProfitWei: bigint;
  readonly minBidStepBps: number;
  readonly minBidStepWei: bigint;
  readonly maxReplacementsPerBlock: number;
  readonly feeRecipient?: string | null;
  readonly shadowLogPath: string;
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
    enableTitanBundleStatsObservation,
    minNetProfitWei,
    minBidStepBps,
    minBidStepWei,
    maxReplacementsPerBlock,
    ...(feeRecipient !== undefined ? { feeRecipient } : {}),
    shadowLogPath,
    recordFrames,
    framesLogPath,
    framesMaxPerBlock,
    framesMaxBytes,
    submittedFramesMaxBytes,
  };
}

export interface PublicQuoteSnapshot extends Pick<BuilderStateStreamSnapshot,
  "seq" | "targetBlock" | "receivedAtMs" | "earliestExpiresAtMs"> {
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
  evaluateStateStreamSnapshot?: BackrunVictimRuntime["evaluateStateStreamSnapshot"];
  clearPropAmmOverlay?: BackrunVictimRuntime["clearPropAmmOverlay"];
  resolvePropAmmVenueKeysForEdges?: BackrunVictimRuntime["resolvePropAmmVenueKeysForEdges"];
}

/**
 * Single-stream Latest-Wins serial evaluator with graph-catchup rescheduling:
 *   - While an evaluation is in flight, newer snapshots overwrite a single pending slot
 *     (dropping superseded intermediate frames rather than queueing stale work).
 *   - If a next-block snapshot arrives before local `head` or `graph` catches up, stores it in
 *     `deferredSnapshot` (Latest-Wins) and wakes on `notifyCanonicalHeadReady()` as soon as the
 *     matching head+graph is published, skipping expired frames (`nowMs >= earliestExpiresAtMs`).
 *   - Enforces head-vs-overlay block/hash consistency and drops stale/reorged waves pre-submit.
 */
export class LatestWinsStateStreamRunner<T extends BuilderStateStreamSnapshot | PublicQuoteSnapshot = BuilderStateStreamSnapshot> {
  private readonly queuedAt = new WeakMap<T, number>();
  private readonly deferredWakeAt = new WeakMap<T, number>();
  private inFlight = false;
  private pendingSnapshot: T | null = null;
  private deferredSnapshot: T | null = null;
  private activeAbort: AbortController | null = null;
  private activeSnapshot: T | null = null;
  private activeEvalStartedAtMs = 0;
  private activeWaveProduced = false;
  private drainTask: Promise<void> | null = null;
  private consecutiveBurstPreemptions = 0;
  private stopped = false;
  private lastEvaluatedKey = "";
  private readonly outcomeCounts = new Map<BackrunEvaluationOutcome, number>();
  private readonly waveDropCounts = new Map<string, number>();
  private readonly evalMs: number[] = [];

  public snapshotsReceived = 0;
  public coalescedReplaced = 0;
  public noHeadDropped = 0;
  public blockMismatchDropped = 0;
  public deferredForCatchup = 0;
  public deferredWakeups = 0;
  public expiredDeferredDropped = 0;
  public preEvalExpiredDropped = 0;
  public budgetExpiredPreEvalDropped = 0;
  public slotDeadlineDropped = 0;
  public quoteWithdrawnDropped = 0;
  public staleTargetDropped = 0;
  public untrustedLiveDropped = 0;
  public staleBlockPostEvalDropped = 0;
  public evaluatedCount = 0;
  public wavesDispatched = 0;
  public preemptedInFlight = 0;

  private readonly clock: () => number;

  constructor(
    private readonly opts: {
      readonly victimRuntime: StateStreamRunnerRuntimeLike;
      readonly evalTimeoutMs: number;
      readonly maxProbeEdges: number;
      readonly slotCutoffGraceMs?: number;
      /**
       * Optional micro-burst preemption window (ms). When > 0, if a newer snapshot for the same
       * targetBlock arrives within `[0, preemptMicroBurstMs]` after an evaluation started (and
       * before any wave was emitted), the incomplete early burst frame is aborted once so the
       * complete coalesced burst snapshot runs without waiting ~150ms in queue.
       */
      readonly preemptMicroBurstMs?: number;
      readonly nowMs?: () => number;
      readonly requireTrustedMetadataForWave?: boolean;
      readonly getIncumbentRouteEdgeIds?: (targetBlock: number) => readonly string[] | undefined;
      readonly checkQuoteSourceValid?: (
        snapshot: T,
        edgeIds?: readonly string[],
        nowMs?: number,
        requiredVenueKeys?: ReadonlySet<string>,
      ) => string | null;
      readonly onWaveDropped?: (
        wave: BackrunEvaluatedWave,
        snapshot: T,
        reason: string,
      ) => void;
      readonly onLifecycle?: (ev: {
        readonly snapshot: T;
        readonly outcome: StateStreamFrameLifecycleOutcome;
        readonly reason?: string;
        readonly parentHead?: BackrunBlockHeader;
        readonly preemptedBySeq?: number;
        readonly coalescedBySeq?: number;
      }) => void;
      readonly onWave: (
        wave: BackrunEvaluatedWave,
        context: {
          readonly snapshot: T;
          readonly evalHead: BackrunBlockHeader;
          readonly checkStillValid: () => string | null;
          readonly pinnedVenueKeys?: ReadonlySet<string>;
          readonly signal?: AbortSignal;
          readonly frameDeadlineAtMs?: number;
        },
      ) => Promise<void>;
      readonly onReport?: (
        snapshot: T,
        report: BackrunEvaluationReport,
        times: BackrunLatencyTimes & {
          readonly traceId?: number;
          readonly evalHead?: BackrunBlockHeader;
          readonly evalOverlayEpoch?: number;
          readonly abortedByPreemption?: boolean;
          readonly abortReason?: string;
        },
      ) => void;
      readonly flightRecorder?: VictimFlightRecorder;
      readonly getOrCreateTraceId?: (streamName: string, seq: number, connectionEpoch?: number) => number;
      readonly onLog?: (msg: string) => void;
    },
  ) {
    this.clock = opts.nowMs ?? Date.now;
  }

  enqueue(snapshot: T): void {
    if (this.stopped) return;
    this.snapshotsReceived++;
    if (!("publicQuotes" in snapshot) && (snapshot.activeVenueCount === 0 || snapshot.slotCount === 0)) {
      if (this.deferredSnapshot) {
        this.opts.onLifecycle?.({
          snapshot: this.deferredSnapshot,
          outcome: "withdrawn",
          reason: "quotes_cleared_while_deferred",
        });
      }
      this.deferredSnapshot = null;
      if (this.pendingSnapshot && (snapshot.targetBlock === null || this.pendingSnapshot.targetBlock === snapshot.targetBlock)) {
        this.opts.onLifecycle?.({
          snapshot: this.pendingSnapshot,
          outcome: "withdrawn",
          reason: "quotes_cleared_while_pending",
        });
        this.pendingSnapshot = null;
      }
      if (
        this.inFlight &&
        this.activeSnapshot &&
        !this.activeWaveProduced &&
        (snapshot.targetBlock === null || this.activeSnapshot.targetBlock === snapshot.targetBlock)
      ) {
        this.preemptedInFlight++;
        this.activeAbort?.abort(new Error("state-stream quotes cleared"));
        this.opts.onLifecycle?.({
          snapshot: this.activeSnapshot,
          outcome: "preempted",
          reason: "quotes_cleared",
          preemptedBySeq: snapshot.seq,
        });
      }
      this.opts.onLifecycle?.({
        snapshot,
        outcome: "withdrawn",
        reason: "empty_active_venues_or_slots",
      });
      this.opts.victimRuntime.clearPropAmmOverlay?.(snapshot.streamName);
      return;
    }
    const now = this.clock();
    this.queuedAt.set(snapshot, now);
    if (this.inFlight) {
      if (this.pendingSnapshot !== null) {
        const replaced = this.pendingSnapshot;
        this.coalescedReplaced++;
        this.opts.onLifecycle?.({
          snapshot: replaced,
          outcome: "coalesced",
          reason: "pending_slot_overwritten",
          coalescedBySeq: snapshot.seq,
        });
      }
      this.pendingSnapshot = snapshot;
      const active = this.activeSnapshot;
      if (active && !this.activeWaveProduced && this.activeAbort && !this.activeAbort.signal.aborted) {
        const blockAdvanced =
          snapshot.targetBlock !== null &&
          active.targetBlock !== null &&
          snapshot.targetBlock > active.targetBlock;
        const activeInvalidated =
          (this.opts.checkQuoteSourceValid?.(active, undefined, now) ?? null) !== null;
        const burstWindowMs = this.opts.preemptMicroBurstMs ?? 0;
        const sameBlockMicroBurst =
          burstWindowMs > 0 &&
          this.consecutiveBurstPreemptions < 1 &&
          snapshot.targetBlock === active.targetBlock &&
          snapshot.seq > active.seq &&
          now >= this.activeEvalStartedAtMs &&
          now - this.activeEvalStartedAtMs <= burstWindowMs;
        if (blockAdvanced || activeInvalidated || sameBlockMicroBurst) {
          this.preemptedInFlight++;
          if (sameBlockMicroBurst && !blockAdvanced && !activeInvalidated) {
            this.consecutiveBurstPreemptions++;
          }
          // Abort stale evaluation FIRST so telemetry never delays or skips preemption.
          this.activeAbort.abort(new Error("state-stream frame superseded"));
          this.opts.onLifecycle?.({
            snapshot: active,
            outcome: "preempted",
            reason: blockAdvanced
              ? "block_advanced"
              : activeInvalidated
                ? "quote_invalidated"
                : "micro_burst_superseded",
            preemptedBySeq: snapshot.seq,
          });
          const streamName = "streamName" in active ? active.streamName : "public-atomic";
          const connEpoch = "connectionEpoch" in active ? active.connectionEpoch : undefined;
          const traceId = this.opts.getOrCreateTraceId?.(streamName, active.seq, connEpoch);
          this.opts.flightRecorder?.recordStateStreamEvent({
            traceId,
            streamName,
            seq: active.seq,
            targetBlock: active.targetBlock ?? 0,
            stageId: STAGE_ID.S8_PREEMPT,
            stallCode: blockAdvanced
              ? STALL_CODE.ABORT_NEW_HEAD_ARRIVED
              : STALL_CODE.ABORT_PREEMPTED_BY_NEWER_FRAME,
            terminal: true,
            elapsedUs: Math.max(0, Math.round((now - this.activeEvalStartedAtMs) * 1000)),
            receivedAtMs: active.receivedAtMs,
            payload: {
              ...(connEpoch !== undefined ? { connectionEpoch: connEpoch } : {}),
              preemptedBySeq: snapshot.seq,
              blockAdvanced,
              activeInvalidated,
              sameBlockMicroBurst,
            },
          });
        }
      }
      return;
    }
    this.startDrain(snapshot);
  }

  private startDrain(snapshot: T): void {
    const task = this.drain(snapshot).finally(() => {
      if (this.drainTask === task) {
        this.drainTask = null;
      }
    });
    this.drainTask = task;
  }

  /**
   * Wakes any deferred next-block snapshot once `head` and `graph` catch up to `targetBlock - 1`.
   * Expired frames (`nowMs >= earliestExpiresAtMs`) are dropped rather than replayed late.
   */
  notifyCanonicalHeadReady(nowMs = this.clock()): void {
    if (this.stopped || !this.deferredSnapshot) return;
    const head = this.opts.victimRuntime.currentHead();
    if (!head || this.opts.victimRuntime.graph.currentSourceBlock !== head.number) {
      return;
    }
    const snap = this.deferredSnapshot;
    if (snap.targetBlock !== null && snap.targetBlock <= head.number) {
      this.deferredSnapshot = null;
      this.staleTargetDropped++;
      this.opts.onLifecycle?.({
        snapshot: snap,
        outcome: "stale_target_block",
        reason: "stale_deferred_target_block",
        parentHead: head,
      });
      return;
    }
    if (snap.targetBlock !== null && snap.targetBlock > head.number + 1) {
      return;
    }
    this.deferredSnapshot = null;
    const deadlines = computeStateStreamEffectiveDeadlineMs({
      earliestExpiresAtMs: snap.earliestExpiresAtMs,
      headTimestampSec: head.timestamp,
      targetSlot: "targetSlot" in snap ? snap.targetSlot : null,
      slotCutoffGraceMs: this.opts.slotCutoffGraceMs,
    });
    if (nowMs >= deadlines.effectiveDeadlineMs) {
      this.expiredDeferredDropped++;
      const isSlotDrop = nowMs >= deadlines.slotDeadlineMs && deadlines.slotDeadlineMs < deadlines.quoteDeadlineMs;
      if (isSlotDrop) {
        this.slotDeadlineDropped++;
      }
      this.opts.onLifecycle?.({
        snapshot: snap,
        outcome: "deadline_exceeded",
        reason: isSlotDrop ? "deferred_slot_deadline_exceeded" : "deferred_quote_expired",
        parentHead: head,
      });
      return;
    }
    const sourceErr = this.opts.checkQuoteSourceValid?.(snap, undefined, nowMs) ?? null;
    if (sourceErr !== null) {
      this.expiredDeferredDropped++;
      if (sourceErr === "quote_withdrawn" || sourceErr === "quote_superseded") {
        this.quoteWithdrawnDropped++;
      }
      this.opts.onLifecycle?.({
        snapshot: snap,
        outcome: "withdrawn",
        reason: sourceErr,
        parentHead: head,
      });
      return;
    }
    this.deferredWakeAt.set(snap, nowMs);
    this.deferredWakeups++;
    if (this.inFlight) {
      if (this.pendingSnapshot !== null) {
        this.opts.onLifecycle?.({
          snapshot: this.pendingSnapshot,
          outcome: "coalesced",
          reason: "pending_overwritten_by_deferred_wakeup",
          coalescedBySeq: snap.seq,
        });
      }
      this.pendingSnapshot = snap;
      return;
    }
    this.startDrain(snap);
  }

  stop(): void {
    this.stopped = true;
    const clearedPending = this.pendingSnapshot;
    const clearedDeferred = this.deferredSnapshot;
    this.pendingSnapshot = null;
    this.deferredSnapshot = null;
    if (clearedPending) {
      this.opts.onLifecycle?.({
        snapshot: clearedPending,
        outcome: "aborted",
        reason: "runner_stopped_pending",
      });
    }
    if (clearedDeferred) {
      this.opts.onLifecycle?.({
        snapshot: clearedDeferred,
        outcome: "aborted",
        reason: "runner_stopped_deferred",
      });
    }
    this.activeAbort?.abort(new Error("state-stream trigger stopped"));
  }

  /**
   * P0-08(B): Cleanly stops the runner, records explicit `"aborted"` lifecycle events for
   * cleared pending/deferred snapshots, and waits boundedly for any in-flight evaluation to
   * emit its terminal lifecycle record before the caller closes `LiveStateStreamFrameRecorder`.
   */
  async stopAndDrain(timeoutMs = 1_000): Promise<void> {
    const inflightSnap = this.activeSnapshot;
    this.stop();
    const task = this.drainTask;
    if (!task) return;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      task
        .then(() => {
          settled = true;
        })
        .catch(() => {
          settled = true;
        }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(10, Math.floor(timeoutMs)));
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!settled && inflightSnap && this.activeSnapshot === inflightSnap) {
      this.opts.onLifecycle?.({
        snapshot: inflightSnap,
        outcome: "aborted",
        reason: "runner_stopped_inflight_timeout",
      });
    }
  }

  metrics(): Record<string, unknown> {
    const sorted = [...this.evalMs].sort((a, b) => a - b);
    return {
      inFlight: this.inFlight,
      hasPending: this.pendingSnapshot !== null,
      hasDeferred: this.deferredSnapshot !== null,
      snapshotsReceived: this.snapshotsReceived,
      coalescedReplaced: this.coalescedReplaced,
      noHeadDropped: this.noHeadDropped,
      blockMismatchDropped: this.blockMismatchDropped,
      deferredForCatchup: this.deferredForCatchup,
      deferredWakeups: this.deferredWakeups,
      expiredDeferredDropped: this.expiredDeferredDropped,
      preEvalExpiredDropped: this.preEvalExpiredDropped,
      budgetExpiredPreEvalDropped: this.budgetExpiredPreEvalDropped,
      slotDeadlineDropped: this.slotDeadlineDropped,
      quoteWithdrawnDropped: this.quoteWithdrawnDropped,
      staleTargetDropped: this.staleTargetDropped,
      untrustedLiveDropped: this.untrustedLiveDropped,
      staleBlockPostEvalDropped: this.staleBlockPostEvalDropped,
      evaluatedCount: this.evaluatedCount,
      wavesDispatched: this.wavesDispatched,
      preemptedInFlight: this.preemptedInFlight,
      waveDrops: Object.fromEntries(this.waveDropCounts),
      standbyEdges: this.opts.victimRuntime.graph.standbyEdgeCount,
      evalP50Ms: sorted.length ? Math.round(sorted[Math.floor(sorted.length * 0.5)]!) : null,
      evalP90Ms: sorted.length ? Math.round(sorted[Math.floor(sorted.length * 0.9)]!) : null,
      outcomes: Object.fromEntries(this.outcomeCounts),
    };
  }

  private async drain(initial: T): Promise<void> {
    this.inFlight = true;
    let snap: T | null = initial;
    try {
      while (snap && !this.stopped) {
        const head = this.opts.victimRuntime.currentHead();
        if (!head) {
          this.noHeadDropped++;
          this.deferredForCatchup++;
          this.opts.onLifecycle?.({
            snapshot: snap,
            outcome: "no_parent_head",
            reason: "canonical_head_not_ready",
          });
          this.deferredSnapshot = snap;
          snap = this.pendingSnapshot;
          this.pendingSnapshot = null;
          continue;
        }
        if (snap.targetBlock !== null && snap.targetBlock <= head.number) {
          this.staleTargetDropped++;
          this.blockMismatchDropped++;
          this.opts.onLifecycle?.({
            snapshot: snap,
            outcome: "stale_target_block",
            reason: "target_block_at_or_behind_head",
            parentHead: head,
          });
          snap = this.pendingSnapshot;
          this.pendingSnapshot = null;
          continue;
        }
        if (
          this.opts.victimRuntime.graph.currentSourceBlock !== head.number ||
          (snap.targetBlock !== null && snap.targetBlock > head.number + 1)
        ) {
          this.blockMismatchDropped++;
          this.deferredForCatchup++;
          this.opts.onLifecycle?.({
            snapshot: snap,
            outcome: "no_parent_head",
            reason:
              this.opts.victimRuntime.graph.currentSourceBlock !== head.number
                ? "graph_not_caught_up_to_head"
                : "future_target_block_deferred",
            parentHead: head,
          });
          this.deferredSnapshot = snap;
          snap = this.pendingSnapshot;
          this.pendingSnapshot = null;
          continue;
        }
        const evalDedupKey = [
          snap.seq,
          "connectionEpoch" in snap ? snap.connectionEpoch : 0,
          head.number,
          head.hash.toLowerCase(),
          this.opts.victimRuntime.graph.currentSourceGeneration ?? head.number,
        ].join("|");
        if (evalDedupKey === this.lastEvaluatedKey) {
          this.opts.onLifecycle?.({
            snapshot: snap,
            outcome: "coalesced",
            reason: "duplicate_eval_key",
            parentHead: head,
          });
          snap = this.pendingSnapshot;
          this.pendingSnapshot = null;
          continue;
        }

        let resolvedPriced: readonly string[] = [];
        let resolvedDiff: readonly string[] = [];
        if (!("publicQuotes" in snap) && !this.opts.victimRuntime.evaluateStateStreamSnapshot) {
          const resolved = this.opts.victimRuntime.resolveStateStreamEdges({
            pricedAddresses: snap.pricedAddresses,
            stateDiffAddresses: snap.stateDiffAddresses,
            head,
          });
          if (resolved.skippedBlockMismatch) {
            this.blockMismatchDropped++;
            this.deferredForCatchup++;
            this.opts.onLifecycle?.({
              snapshot: snap,
              outcome: "no_parent_head",
              reason: "resolve_edges_block_mismatch",
              parentHead: head,
            });
            this.deferredSnapshot = snap;
            snap = this.pendingSnapshot;
            this.pendingSnapshot = null;
            continue;
          }
          if (resolved.pricedEdgeIds.length === 0 && resolved.stateDiffEdgeIds.length === 0) {
            this.outcomeCounts.set(
              "no_impacted_pools",
              (this.outcomeCounts.get("no_impacted_pools") ?? 0) + 1,
            );
            this.opts.onLifecycle?.({
              snapshot: snap,
              outcome: "unselected",
              reason: "no_impacted_pools",
              parentHead: head,
            });
            this.opts.flightRecorder?.recordStateStreamEvent({
              streamName: snap.streamName,
              seq: snap.seq,
              targetBlock: snap.targetBlock ?? head.number + 1,
              stageId: STAGE_ID.S3_R1_VICTIM,
              stallCode: STALL_CODE.DROP_R1_NO_IMPACTED_POOLS,
              terminal: true,
              receivedAtMs: snap.receivedAtMs,
              payload: { activeVenues: snap.activeVenueCount, slotCount: snap.slotCount, parentBlockHash: head.hash },
            });
            snap = this.pendingSnapshot;
            this.pendingSnapshot = null;
            continue;
          }
          resolvedPriced = resolved.pricedEdgeIds;
          resolvedDiff = resolved.stateDiffEdgeIds;
        }

        const currentSnap = snap;
        const drainStartMs = this.clock();
        const deadlines = computeStateStreamEffectiveDeadlineMs({
          earliestExpiresAtMs: currentSnap.earliestExpiresAtMs,
          headTimestampSec: head.timestamp,
          targetSlot: "targetSlot" in currentSnap ? currentSnap.targetSlot : null,
          slotCutoffGraceMs: this.opts.slotCutoffGraceMs,
        });
        // Anchor the hard frame deadline strictly to `receivedAtMs` (or head-catchup wake time
        // for next-block frames arriving before local head caught up) so queue wait eats into
        // `evalTimeoutMs` (default 280ms, leaving 120ms for Builder HTTP delivery <= 400ms SLA).
        const rawBudgetAnchorMs = this.deferredWakeAt.get(currentSnap) ?? currentSnap.receivedAtMs;
        const budgetAnchorMs =
          Number.isFinite(rawBudgetAnchorMs) && rawBudgetAnchorMs <= drainStartMs
            ? rawBudgetAnchorMs
            : drainStartMs;
        const evalHardDeadlineMs = budgetAnchorMs + this.opts.evalTimeoutMs;
        const effectiveHardDeadlineMs = Math.min(deadlines.effectiveDeadlineMs, evalHardDeadlineMs);
        if (drainStartMs >= effectiveHardDeadlineMs) {
          this.preEvalExpiredDropped++;
          const isBudgetDrop = drainStartMs >= evalHardDeadlineMs && evalHardDeadlineMs < deadlines.effectiveDeadlineMs;
          if (isBudgetDrop) {
            this.budgetExpiredPreEvalDropped++;
          }
          const isSlotDrop =
            drainStartMs >= deadlines.slotDeadlineMs && deadlines.slotDeadlineMs <= deadlines.quoteDeadlineMs;
          if (isSlotDrop) {
            this.slotDeadlineDropped++;
          }
          this.opts.onLifecycle?.({
            snapshot: currentSnap,
            outcome: "deadline_exceeded",
            reason: isSlotDrop
              ? "slot_deadline_exceeded_pre_eval"
              : isBudgetDrop
                ? "eval_budget_exceeded_pre_eval"
                : "quote_expired_pre_eval",
            parentHead: head,
          });
          const streamName = "streamName" in currentSnap ? currentSnap.streamName : "public-atomic";
          this.opts.flightRecorder?.recordDroppedStage({
            targetBlock: currentSnap.targetBlock ?? head.number + 1,
            stageId: STAGE_ID.S2_QUEUE,
            source: streamName,
            stallCode: isSlotDrop
              ? STALL_CODE.DROP_SLOT_DEADLINE_BEFORE_START
              : STALL_CODE.DROP_PRE_EVAL_EXPIRED,
            terminal: true,
            elapsedUs: Math.max(0, Math.round((drainStartMs - currentSnap.receivedAtMs) * 1000)),
            timestampNs: BigInt(Math.max(0, Math.trunc(currentSnap.receivedAtMs))) * 1_000_000n,
            victimKey: `${streamName}:${currentSnap.seq}`,
          });
          snap = this.pendingSnapshot;
          this.pendingSnapshot = null;
          continue;
        }
        const preEvalSourceErr = this.opts.checkQuoteSourceValid?.(currentSnap, undefined, drainStartMs) ?? null;
        if (preEvalSourceErr !== null) {
          this.preEvalExpiredDropped++;
          if (preEvalSourceErr === "quote_withdrawn" || preEvalSourceErr === "quote_superseded") {
            this.quoteWithdrawnDropped++;
          }
          this.opts.onLifecycle?.({
            snapshot: currentSnap,
            outcome: "withdrawn",
            reason: preEvalSourceErr,
            parentHead: head,
          });
          const streamName = "streamName" in currentSnap ? currentSnap.streamName : "public-atomic";
          this.opts.flightRecorder?.recordDroppedStage({
            targetBlock: currentSnap.targetBlock ?? head.number + 1,
            stageId: STAGE_ID.S2_QUEUE,
            source: streamName,
            stallCode: STALL_CODE.DROP_QUOTE_WITHDRAWN,
            terminal: true,
            elapsedUs: Math.max(0, Math.round((drainStartMs - currentSnap.receivedAtMs) * 1000)),
            timestampNs: BigInt(Math.max(0, Math.trunc(currentSnap.receivedAtMs))) * 1_000_000n,
            victimKey: `${streamName}:${currentSnap.seq}`,
          });
          snap = this.pendingSnapshot;
          this.pendingSnapshot = null;
          continue;
        }

        // Retire a deferred frame only once its replacement passes the time
        // and source checks. A late head notification must not replay it.
        const deferred = this.deferredSnapshot;
        if (deferred && currentSnap.seq > deferred.seq &&
            currentSnap.targetBlock === deferred.targetBlock && ("publicQuotes" in currentSnap ||
            ("connectionEpoch" in deferred && currentSnap.connectionEpoch === deferred.connectionEpoch &&
              (!this.opts.requireTrustedMetadataForWave || currentSnap.hasTrustedMetadata)))) {
          this.deferredSnapshot = null;
          this.coalescedReplaced++;
          this.opts.onLifecycle?.({
            snapshot: deferred,
            outcome: "coalesced",
            reason: "deferred_superseded_by_newer_frame",
            coalescedBySeq: currentSnap.seq,
            parentHead: head,
          });
        }

        const remainingUntilDeadlineMs = Number.isFinite(deadlines.effectiveDeadlineMs)
          ? Math.max(1, deadlines.effectiveDeadlineMs - drainStartMs)
          : Number.POSITIVE_INFINITY;
        const effectiveEvalBudgetMs = Math.max(1, Math.floor(effectiveHardDeadlineMs - drainStartMs));

        const evalCtrl = new AbortController();
        this.activeAbort = evalCtrl;
        this.activeSnapshot = currentSnap;
        this.activeEvalStartedAtMs = drainStartMs;
        this.activeWaveProduced = false;
        // Strict outer hard cutoff anchored at `receivedAtMs + evalTimeoutMs` (NO +350ms Round 3b
        // tail-budget inflation), keeping only a 15ms timer jitter margin (never exceeding quote/slot
        // deadline) so stale frames abort promptly instead of blocking fresher frames behind them.
        const outerHardTimeoutMs = Math.min(remainingUntilDeadlineMs, effectiveEvalBudgetMs + 15);
        const evalTimer = setTimeout(
          () => evalCtrl.abort(new Error("state-stream frame timeout")),
          outerHardTimeoutMs,
        );
        try {
          this.evaluatedCount++;
          this.lastEvaluatedKey = evalDedupKey;
          const expectedGraphGen = this.opts.victimRuntime.graph.currentSourceGeneration ?? head.number;
          const checkWaveStillValid = (wave: BackrunEvaluatedWave, owners?: ReadonlySet<string>): string | null => {
            if (this.stopped) return "runner_stopped";
            if (evalCtrl.signal.aborted) return "frame_aborted";
            if (this.opts.requireTrustedMetadataForWave && !("publicQuotes" in currentSnap) && !currentSnap.hasTrustedMetadata) {
              return "untrusted_live_metadata";
            }
            const nowWall = this.clock();
            if (nowWall >= deadlines.slotDeadlineMs) {
              return "slot_deadline_exceeded";
            }
            if (nowWall >= deadlines.quoteDeadlineMs) {
              return "quote_expired";
            }
            // P0-01: Single hard frame deadline gate shared across enqueue, dequeueGuard, pre-sign, post-sign, and send!
            if (nowWall >= effectiveHardDeadlineMs) {
              return "frame_deadline_exceeded";
            }
            const liveHead = this.opts.victimRuntime.currentHead();
            if (
              !liveHead ||
              liveHead.number !== head.number ||
              liveHead.hash.toLowerCase() !== head.hash.toLowerCase()
            ) {
              return "stale_canonical_head";
            }
            const curGen = this.opts.victimRuntime.graph.currentSourceGeneration ?? liveHead.number;
            if (curGen !== (wave.sourceGeneration ?? expectedGraphGen)) {
              return "stale_graph_generation";
            }
            return this.opts.checkQuoteSourceValid?.(currentSnap, wave.edgeIds, nowWall, owners) ?? null;
          };
          let firstWaveReadyAtMs: number | undefined;
          const onWaveReady = async (wave: BackrunEvaluatedWave): Promise<void> => {
            if (this.stopped) return;
            firstWaveReadyAtMs ??= this.clock();
            // Pin the measured owners. The overlay may be replaced or cleared before dequeue.
            const owners = "publicQuotes" in currentSnap ? undefined : this.opts.victimRuntime.resolvePropAmmVenueKeysForEdges?.(
              currentSnap.streamName, wave.edgeIds,
            );
            const checkStillValid = () => checkWaveStillValid(wave, owners);
            const err = checkStillValid();
            if (err !== null) {
              this.waveDropCounts.set(err, (this.waveDropCounts.get(err) ?? 0) + 1);
              if (err === "untrusted_live_metadata") {
                this.untrustedLiveDropped++;
              } else {
                this.staleBlockPostEvalDropped++;
                if (err === "slot_deadline_exceeded") this.slotDeadlineDropped++;
                if (err === "quote_withdrawn" || err === "quote_superseded") this.quoteWithdrawnDropped++;
              }
              this.opts.onWaveDropped?.(wave, currentSnap, err);
              return;
            }
            this.activeWaveProduced = true;
            this.wavesDispatched++;
            await this.opts.onWave(wave, {
              snapshot: currentSnap,
              evalHead: head,
              checkStillValid,
              signal: evalCtrl.signal,
              frameDeadlineAtMs: effectiveHardDeadlineMs,
              ...(owners ? { pinnedVenueKeys: owners } : {}),
            });
          };

          const incumbentRouteEdgeIds =
            "publicQuotes" in currentSnap ? undefined : this.opts.getIncumbentRouteEdgeIds?.(head.number + 1);
          const report = "publicQuotes" in currentSnap
            ? await this.opts.victimRuntime.evaluateStateOverride({
                head, streamName: "public-atomic", snapshotSeq: currentSnap.seq,
                stateDiff: {}, pricedEdgeIds: [], publicQuotes: currentSnap.publicQuotes,
                evalBudgetMs: effectiveEvalBudgetMs, signal: evalCtrl.signal, onWaveReady,
              })
            : this.opts.victimRuntime.evaluateStateStreamSnapshot
            ? await this.opts.victimRuntime.evaluateStateStreamSnapshot({
                snapshot: currentSnap,
                head,
                evalBudgetMs: effectiveEvalBudgetMs,
                maxProbeEdges: this.opts.maxProbeEdges,
                ...(incumbentRouteEdgeIds ? { incumbentRouteEdgeIds } : {}),
                signal: evalCtrl.signal,
                onWaveReady,
              })
            : await this.opts.victimRuntime.evaluateStateOverride({
                streamName: currentSnap.streamName,
                snapshotSeq: currentSnap.seq,
                head,
                stateDiff: currentSnap.mergedStateDiff,
                pricedEdgeIds: resolvedPriced,
                stateDiffEdgeIds: resolvedDiff,
                ...(currentSnap.feeRecipient ? { blockFeeRecipient: currentSnap.feeRecipient } : {}),
                evalBudgetMs: effectiveEvalBudgetMs,
                maxProbeEdges: this.opts.maxProbeEdges,
                ...(incumbentRouteEdgeIds ? { incumbentRouteEdgeIds } : {}),
                signal: evalCtrl.signal,
                onWaveReady,
              });
          this.outcomeCounts.set(report.outcome, (this.outcomeCounts.get(report.outcome) ?? 0) + 1);
          this.evalMs.push(report.timingsMs.total);
          if (this.evalMs.length > 1000) this.evalMs.shift();
          const streamNameForTrace = "streamName" in currentSnap ? currentSnap.streamName : "public-atomic";
          const connEpochForTrace = "connectionEpoch" in currentSnap ? currentSnap.connectionEpoch : undefined;
          const traceIdForReport = this.opts.getOrCreateTraceId?.(streamNameForTrace, currentSnap.seq, connEpochForTrace);
          const abortReason = evalCtrl.signal.aborted
            ? String(evalCtrl.signal.reason instanceof Error ? evalCtrl.signal.reason.message : (evalCtrl.signal.reason ?? "aborted"))
            : undefined;
          const abortedByPreemption =
            evalCtrl.signal.aborted && String(abortReason ?? "").includes("superseded");
          this.opts.onReport?.(currentSnap, report, {
            receivedAtMs: currentSnap.receivedAtMs,
            queuedAtMs: this.queuedAt.get(currentSnap) ?? drainStartMs,
            evalStartedAtMs: drainStartMs,
            ...(firstWaveReadyAtMs !== undefined ? { firstWaveReadyAtMs } : {}),
            ...(traceIdForReport !== undefined ? { traceId: traceIdForReport } : {}),
            evalHead: head,
            evalOverlayEpoch: expectedGraphGen,
            abortedByPreemption,
            ...(abortReason !== undefined ? { abortReason } : {}),
          });
        } catch (err) {
          const rawReason = err instanceof Error ? err.message || err.name : String(err ?? "");
          const normalizedReason =
            rawReason.replace(/\s+/g, " ").trim().slice(0, 512) || "eval:unhandled_exception";
          this.opts.onLifecycle?.({
            snapshot: currentSnap,
            outcome: "eval_error",
            reason: normalizedReason,
            parentHead: head,
          });
          this.opts.onLog?.(`eval error seq=${currentSnap.seq}: ${normalizedReason}`);
        } finally {
          clearTimeout(evalTimer);
          const wasSuperseded =
            evalCtrl.signal.aborted && String(evalCtrl.signal.reason ?? "").includes("superseded");
          if (this.activeAbort === evalCtrl) {
            this.activeAbort = null;
            this.activeSnapshot = null;
          }
          if (!wasSuperseded) {
            this.consecutiveBurstPreemptions = 0;
          }
        }

        snap = this.pendingSnapshot;
        this.pendingSnapshot = null;
      }
      // P0-08(B): If stop() occurred after pulling `pendingSnapshot` into `snap` and before loop entry,
      // emit explicit `"aborted"` lifecycle so that snapshot is never left without a terminal record!
      if (snap && this.stopped) {
        this.opts.onLifecycle?.({
          snapshot: snap,
          outcome: "aborted",
          reason: "runner_stopped_pending",
        });
      }
    } finally {
      this.inFlight = false;
    }
  }
}

/**
 * Starts the independent Trigger 3 (`builder-state-stream`) on top of the shared `BackrunVictimRuntime`.
 *
 * Defaults to `dryRun = true` unless BOTH `input.dryRun === false` AND `SEARCHER_BUILDER_STATE_STREAM_LIVE=1`
 * AND a valid active/pending `BoundedLiveSession` permit is verified before opening the WS stream.
 */
/**
 * Per-(streamName, targetBlock) deduplicated `pricedAddresses` tracker for `VictimFlightRecorder`.
 * Emits at most 1 compact `S0_INGRESS` (`STALL_CODE.OK`) event per newly observed pool-address
 * batch in a block (~1-2 tiny events/block/stream, <50 KB per 100 blocks, zero 32 MiB byte cap),
 * making `VictimFlightRecorder` a 100%-coverage Single Source of Truth for state-stream pool pushes
 * while preserving zero-payload fast drops for all non-OK S0/S1/S2 frames.
 */
export function createStateStreamFlightRecorderPricedAddressTracker(opts: {
  readonly streamName: string;
  readonly flightRecorder?: VictimFlightRecorder;
}): (
  snap: Pick<
    BuilderStateStreamSnapshot,
    "streamName" | "seq" | "targetBlock" | "pricedAddresses" | "receivedAtMs"
  >,
) => readonly string[] {
  const byTargetBlock = new Map<number, Set<string>>();
  let maxTargetBlockSeen = -1;
  return (snap) => {
    const fr = opts.flightRecorder;
    if (!fr) return [];
    const targetBlock = snap.targetBlock;
    if (targetBlock === null || !Number.isSafeInteger(targetBlock) || targetBlock < 1) return [];
    if (!Array.isArray(snap.pricedAddresses) || snap.pricedAddresses.length === 0) return [];
    if (targetBlock > maxTargetBlockSeen) {
      maxTargetBlockSeen = targetBlock;
      for (const blk of byTargetBlock.keys()) {
        if (blk < maxTargetBlockSeen - 1) byTargetBlock.delete(blk);
      }
    }
    let seen = byTargetBlock.get(targetBlock);
    if (!seen) {
      seen = new Set<string>();
      byTargetBlock.set(targetBlock, seen);
    }
    const delta: string[] = [];
    for (let i = 0; i < snap.pricedAddresses.length; i++) {
      const addr = snap.pricedAddresses[i]!.toLowerCase();
      if (seen.has(addr)) continue;
      seen.add(addr);
      delta.push(addr);
    }
    if (delta.length === 0) return [];
    const streamName = (opts.streamName || snap.streamName || "bombora").trim() || "bombora";
    fr.recordStateStreamEvent({
      streamName,
      seq: snap.seq,
      targetBlock,
      stageId: STAGE_ID.S0_INGRESS,
      stallCode: STALL_CODE.OK,
      terminal: true,
      elapsedUs: 0,
      receivedAtMs: snap.receivedAtMs,
      payload: {
        event: "state_stream_priced_addresses",
        pricedAddresses: delta,
      },
    });
    return delta;
  };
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

export function recordStateStreamEvaluationReportLifecycle(input: {
  readonly frameRecorder: LiveStateStreamFrameRecorder;
  readonly snap: Pick<BuilderStateStreamSnapshot, "streamName" | "connectionEpoch" | "seq">;
  readonly report: BackrunEvaluationReport;
  readonly times: {
    readonly receivedAtMs: number;
    readonly abortedByPreemption?: boolean;
    readonly abortReason?: string;
  };
  readonly anchorHeadNum: number;
  readonly anchorHeadHash: string | null;
  readonly recordingFacts?: RecordedEvaluationFacts;
}): boolean {
  const ssReport = input.report as StateStreamSnapshotEvaluationReport;
  const stoppedAbort =
    typeof input.times.abortReason === "string" && input.times.abortReason.includes("stopped");
  const lifecycleOutcome: StateStreamFrameLifecycleOutcome =
    input.times.abortedByPreemption === true
      ? "preempted"
      : stoppedAbort
        ? "aborted"
        : input.report.outcome === "deadline_or_aborted"
          ? "deadline_exceeded"
          : input.report.outcome === "rpc_error"
            ? "eval_error"
            : input.report.winningWave
              ? "unsubmitted"
              : (input.report.overlayCandidatesCount ?? 0) === 0
                ? "unselected"
                : "unsubmitted";
  const lifecycleReason = resolveFrameLifecycleReason({
    lifecycleOutcome,
    stoppedAbort,
    evalOutcome: input.report.outcome,
    errorMessage: input.report.errorMessage,
    abortReason: input.times.abortReason,
    timingsMs: input.report.timingsMs,
  });
  return input.frameRecorder.recordFrameLifecycle({
    streamName: input.snap.streamName,
    connectionEpoch: input.snap.connectionEpoch,
    seq: input.snap.seq,
    targetBlock: input.report.targetBlock,
    parentBlock: input.anchorHeadNum,
    parentBlockHash: input.anchorHeadHash,
    lifecycleOutcome,
    ...(lifecycleReason ? { reason: lifecycleReason } : {}),
    evalOutcome: input.report.outcome,
    receivedAtMs: input.times.receivedAtMs,
    evalMs: input.report.timingsMs.total,
    ...(ssReport.r2WitnessFunnel
      ? { r2WitnessFunnel: ssReport.r2WitnessFunnel as unknown as Record<string, unknown> }
      : {}),
    ...(ssReport.enumBreakdown
      ? { enumBreakdown: ssReport.enumBreakdown as unknown as Record<string, unknown> }
      : {}),
    ...(input.report.winningWave
      ? {
          winningWave: {
            wave: input.report.winningWave.wave,
            replacementUuid: input.report.winningWave.replacementUuid,
            amountInWeth: input.report.winningWave.amountInWeth.toString(),
            grossProfitWei: input.report.winningWave.expectedGrossProfitWeth.toString(),
            coinbaseBidWei: input.report.winningWave.coinbaseBidWei.toString(),
            expectedNetProfitWei: input.report.winningWave.expectedNetProfitWei.toString(),
            gasUsed: input.report.winningWave.gasUsed.toString(),
            edgeIds: input.report.winningWave.edgeIds,
          },
        }
      : {}),
    ...(input.recordingFacts ? { recordingFacts: input.recordingFacts } : {}),
  });
}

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
  /** Optional shared BackrunVictimRuntime when composed with mev-blocker / public-mempool in one process. */
  readonly sharedVictimRuntime?: BackrunVictimRuntime;
  /** Optional shared PinnedOwnerStateReader when composed in one process. */
  readonly sharedOwnerStateReader?: PinnedOwnerStateReader;
  /** Optional shared unified ObservedOrderflowJournal injected by top-level runtime coordinator. */
  readonly sharedOrderflowJournal?: ObservedOrderflowJournal;
  /**
   * When false, the parent coordinator (public-mempool / mev-blocker trigger) owns `head_observed`
   * recording and reads live state-stream flags via `getStateStreamConnectionFlags()`.
   * Defaults to true when running standalone.
   */
  readonly recordHeadInOrderflowJournal?: boolean;
  readonly webSocketFactory?: (url: string) => BuilderStateStreamWebSocketLike;
  /** Optional custom builder bundle transport (used by deterministic multi-stream unit tests). */
  readonly builderTransport?: BuilderBundleTransport;
  /** Override default-ON raw state-stream frame recording (`state-stream-frames.jsonl`). */
  readonly recordFrames?: boolean;
  /** Override raw state-stream frames JSONL destination path (defaults sibling to `shadowLogPath`). */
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

  // Spawn 1 strictly isolated (BuilderStateStreamSource, LatestWinsStateStreamRunner, BuilderBundleExecutor)
  // pipeline per configured stream (e.g. Bombora US + Titan EU), sharing ONLY the canonical base graph
  // and frozen (owner, headHash) nonce — zero cross-stream stateDiff or quote mixing!
  interface ActiveStreamPipeline {
    readonly config: BuilderStateStreamInstanceConfig;
    readonly streamSource: BuilderStateStreamSource;
    readonly runner: LatestWinsStateStreamRunner;
    readonly builderExecutor: BuilderBundleExecutor;
    readonly unsubscribeStream: () => void;
    readonly unsubscribeKeepalive: () => void;
  }

  const activeRuntime = victimRuntime;
  const runId = env.SEARCHER_LIVE_SESSION_ID?.trim() || undefined;
  const effectiveRecordFrames = input.recordFrames ?? settings.recordFrames;
  const effectiveFramesLogPath = effectiveRecordFrames
    ? input.framesLogPath !== undefined
      ? input.framesLogPath
      : settings.framesLogPath
    : null;
  const useLegacyFrameCap =
    env.SEARCHER_STATE_STREAM_FRAMES_SEGMENT_BYTES === undefined &&
    env.SEARCHER_STATE_STREAM_FRAMES_MAX_BYTES !== undefined &&
    settings.framesMaxBytes < DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES;
  const frameRecorder = effectiveFramesLogPath
    ? new LiveStateStreamFrameRecorder({
        filePath: effectiveFramesLogPath,
        ...(runId ? { runId } : {}),
        maxFramesPerBlock: settings.framesMaxPerBlock,
        ...(useLegacyFrameCap
          ? { maxTotalBytes: settings.framesMaxBytes }
          : { maxSegmentBytes: settings.framesMaxBytes, rotateSegments: true }),
        maxSubmittedBytes: settings.submittedFramesMaxBytes,
        onWarning: (msg) => console.warn(`[searcher/state-stream] frame recorder warning: ${safe(msg)}`),
        onError: (err) => console.error(`[searcher/state-stream] frame recorder error: ${safe(err.message)}`),
      })
    : null;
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

  const pipelines: ActiveStreamPipeline[] = settings.streams.map((streamCfg) => {
    frameRecorder?.setStreamPolicy(streamCfg.streamName, {
      evalTimeoutMs: settings.evalTimeoutMs,
      maxProbeEdges: settings.maxProbeEdges,
      slotCutoffGraceMs: settings.slotCutoffGraceMs,
      minNetProfitWei: settings.minNetProfitWei.toString(),
      minBidStepBps: settings.minBidStepBps,
      minBidStepWei: settings.minBidStepWei.toString(),
      maxReplacementsPerBlock: settings.maxReplacementsPerBlock,
      maxSameSnapshotUpgrades: 1,
      requireTrustedMetadataForWave: !effectiveDryRun,
    });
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
        const sSeq = ev.snapshotSeq ?? 0;
        // P0-09: Use exact `ev.connectionEpoch` propagated from the enqueued request — NEVER
        // look up an overwritten `stream:seq` map or guess epoch 1!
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
            ...(runId ? { runId } : {}),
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
          frameRecorder?.recordFrameLifecycle({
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
        } else {
          frameRecorder?.recordCorrelationGap({
            streamName: sName,
            seq: sSeq,
            targetBlock: ev.targetBlock,
            reason: "builder_disposition_missing_connection_epoch",
            signalId: ev.signalId,
            disposition: ev.disposition,
          });
        }
        if (ev.disposition !== "submitted_ack" && ev.disposition !== "dry_run_logged") {
          log(
            `wave_disposition stream=${ev.streamName ?? streamCfg.streamName} seq=${ev.snapshotSeq ?? "na"} ` +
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

    const streamSource = new BuilderStateStreamSource({
      wsUrl: streamCfg.wsUrl,
      streamName: streamCfg.streamName,
      venueTtlMs: settings.venueTtlMs,
      strictWireProtocol: true,
      ...(streamCfg.feeRecipient !== undefined ? { feeRecipient: streamCfg.feeRecipient } : {}),
      ...(streamCfg.wsHeaders ? { wsHeaders: streamCfg.wsHeaders } : {}),
      protectedAddresses: [ownerAddress, executorAddress],
      ...(input.webSocketFactory ? { webSocketFactory: input.webSocketFactory } : {}),
      onLog: (level, msg) => {
        const line = `[searcher/state-stream-source:${streamCfg.streamName}] ${safe(msg)}`;
        if (level === "error") console.error(line);
        else if (level === "warn") console.warn(line);
        else console.log(line);
      },
    });

    const runner = new LatestWinsStateStreamRunner({
      victimRuntime: activeRuntime,
      flightRecorder: input.flightRecorder,
      getOrCreateTraceId: getOrCreateStreamTraceId,
      evalTimeoutMs: settings.evalTimeoutMs,
      maxProbeEdges: settings.maxProbeEdges,
      slotCutoffGraceMs: settings.slotCutoffGraceMs,
      preemptMicroBurstMs: 25,
      nowMs: () => Date.now(),
      requireTrustedMetadataForWave: !effectiveDryRun,
      getIncumbentRouteEdgeIds: (targetBlock) =>
        builderExecutor.getActiveStateStreamIncumbent(targetBlock)?.edgeIds,
      checkQuoteSourceValid: (snap, _edgeIds, nowWall, owners) =>
        streamSource.checkSnapshotQuotesStillActive(snap, owners, nowWall),
      onLifecycle: (ev) => {
        frameRecorder?.recordFrameLifecycle({
          streamName: ev.snapshot.streamName,
          connectionEpoch: ev.snapshot.connectionEpoch,
          seq: ev.snapshot.seq,
          targetBlock: ev.snapshot.targetBlock,
          ...(ev.parentHead
            ? { parentBlock: ev.parentHead.number, parentBlockHash: ev.parentHead.hash }
            : {}),
          lifecycleOutcome: ev.outcome,
          receivedAtMs: ev.snapshot.receivedAtMs,
          ...(ev.reason ? { reason: ev.reason } : {}),
          ...(ev.preemptedBySeq !== undefined ? { preemptedBySeq: ev.preemptedBySeq } : {}),
          ...(ev.coalescedBySeq !== undefined ? { coalescedBySeq: ev.coalescedBySeq } : {}),
        });
      },
      onWaveDropped: (wave, snap, reason) => {
        input.flightRecorder?.recordStateStreamEvent({
          traceId: getOrCreateStreamTraceId(snap.streamName, snap.seq, snap.connectionEpoch),
          streamName: snap.streamName,
          seq: snap.seq,
          targetBlock: wave.targetBlock,
          stageId: STAGE_ID.S9_SIGN_WIRE,
          stallCode: STALL_CODE.DROP_WAVE_PRE_ENQUEUE,
          terminal: true,
          receivedAtMs: snap.receivedAtMs,
          payload: {
            ...(runId ? { runId } : {}),
            connectionEpoch: snap.connectionEpoch,
            reason,
            winningWave: {
              wave: wave.wave,
              replacementUuid: wave.replacementUuid,
              grossProfitWei: wave.expectedGrossProfitWeth.toString(),
              coinbaseBidWei: wave.coinbaseBidWei.toString(),
              expectedNetProfitWei: wave.expectedNetProfitWei.toString(),
            },
          },
        });
        frameRecorder?.recordFrameLifecycle({
          streamName: snap.streamName,
          connectionEpoch: snap.connectionEpoch,
          seq: snap.seq,
          targetBlock: wave.targetBlock,
          ...(wave.originHeadNumber !== undefined ? { parentBlock: wave.originHeadNumber } : {}),
          ...(wave.parentBlockHash !== undefined ? { parentBlockHash: wave.parentBlockHash } : {}),
          lifecycleOutcome:
            reason === "frame_aborted"
              ? "aborted"
              : reason === "frame_deadline_exceeded" || reason === "slot_deadline_exceeded" || reason === "quote_expired"
                ? "deadline_exceeded"
                : reason === "quote_withdrawn" || reason === "quote_superseded"
                  ? "withdrawn"
                  : "unsubmitted",
          reason,
          receivedAtMs: snap.receivedAtMs,
          wave: wave.wave,
          winningWave: {
            wave: wave.wave,
            replacementUuid: wave.replacementUuid,
            amountInWeth: wave.amountInWeth.toString(),
            grossProfitWei: wave.expectedGrossProfitWeth.toString(),
            coinbaseBidWei: wave.coinbaseBidWei.toString(),
            expectedNetProfitWei: wave.expectedNetProfitWei.toString(),
            gasUsed: wave.gasUsed.toString(),
            edgeIds: wave.edgeIds,
          },
        });
        log(
          `wave_disposition stream=${snap.streamName} seq=${snap.seq} target=${wave.targetBlock} ` +
            `signal=${wave.victimTxHash.slice(0, 10)} rev=pre_enqueue disposition=dropped_pre_enqueue reason=${reason}`,
        );
      },
      onWave: async (wave, ctx) => {
        // Wave 5B Item 1 (`迟到结果不发送`): final abort & deadline re-check immediately before builder dispatch.
        if (ctx.signal?.aborted || (ctx.frameDeadlineAtMs !== undefined && Date.now() >= ctx.frameDeadlineAtMs)) {
          const lateReason = ctx.signal?.aborted ? "frame_aborted" : "frame_deadline_exceeded";
          input.flightRecorder?.recordStateStreamEvent({
            traceId: getOrCreateStreamTraceId(ctx.snapshot.streamName, ctx.snapshot.seq, ctx.snapshot.connectionEpoch),
            streamName: ctx.snapshot.streamName,
            seq: ctx.snapshot.seq,
            targetBlock: wave.targetBlock,
            stageId: STAGE_ID.S9_SIGN_WIRE,
            stallCode: STALL_CODE.DROP_WAVE_PRE_ENQUEUE,
            terminal: true,
            receivedAtMs: ctx.snapshot.receivedAtMs,
            payload: {
              ...(runId ? { runId } : {}),
              connectionEpoch: ctx.snapshot.connectionEpoch,
              reason: lateReason,
            },
          });
          frameRecorder?.recordFrameLifecycle({
            streamName: ctx.snapshot.streamName,
            connectionEpoch: ctx.snapshot.connectionEpoch,
            seq: ctx.snapshot.seq,
            targetBlock: wave.targetBlock,
            parentBlock: ctx.evalHead.number,
            parentBlockHash: ctx.evalHead.hash,
            lifecycleOutcome: lateReason === "frame_aborted" ? "aborted" : "deadline_exceeded",
            reason: lateReason,
            receivedAtMs: ctx.snapshot.receivedAtMs,
            wave: wave.wave,
          });
          log(
            `wave_disposition stream=${ctx.snapshot.streamName} seq=${ctx.snapshot.seq} target=${wave.targetBlock} ` +
              `signal=${wave.victimTxHash.slice(0, 10)} rev=pre_enqueue disposition=dropped_pre_enqueue reason=${lateReason}`,
          );
          return;
        }
        const currentVenueDigests = ctx.snapshot.venueInputDigests;
        let pinnedVenueDigests: Record<string, string> | undefined;
        if (ctx.pinnedVenueKeys && ctx.pinnedVenueKeys.size > 0 && currentVenueDigests) {
          pinnedVenueDigests = {};
          for (const vk of ctx.pinnedVenueKeys) {
            const digest = currentVenueDigests[vk];
            if (digest !== undefined) pinnedVenueDigests[vk] = digest;
          }
          if (Object.keys(pinnedVenueDigests).length === 0) pinnedVenueDigests = undefined;
        }
        const submitRes = await builderExecutor.enqueueStateStreamWave(wave, {
          streamName: ctx.snapshot.streamName,
          connectionEpoch: ctx.snapshot.connectionEpoch,
          snapshotSeq: ctx.snapshot.seq,
          earliestExpiresAtMs: ctx.snapshot.earliestExpiresAtMs,
          ...(pinnedVenueDigests ? { pinnedVenueDigests: Object.freeze(pinnedVenueDigests) } : {}),
          ...(currentVenueDigests ? { currentVenueDigests } : {}),
          dequeueGuard: () => ctx.checkStillValid(),
        });
        if (submitRes.accepted && frameRecorder) {
          const originNum = wave.originHeadNumber ?? ctx.evalHead.number;
          const originHash = wave.parentBlockHash ?? ctx.evalHead.hash;
          if (
            originNum === ctx.evalHead.number &&
            originHash.toLowerCase() === ctx.evalHead.hash.toLowerCase()
          ) {
            const evalParentHead: BackrunBlockHeader =
              wave.originHeadNumber === undefined && wave.parentBlockHash === undefined
                ? ctx.evalHead
                : {
                    ...ctx.evalHead,
                    number: originNum,
                    hash: originHash,
                  };
            // Strictly non-blocking in-memory enqueue — submission path NEVER awaits disk I/O!
            frameRecorder.recordSubmittedSnapshot({
              streamName: streamCfg.streamName,
              snap: ctx.snapshot,
              parentHead: evalParentHead,
              ...(submitRes.submissionId ? { submissionId: submitRes.submissionId } : {}),
              wave: wave.wave,
            });
          }
        }
      },
      onReport: (snap, report, times) => {
        const ssReport = report as StateStreamSnapshotEvaluationReport;
        const d = report.diagnostics;
        const t = report.timingsMs;
        const tRec = t as unknown as Record<string, unknown>;
        const dRec = d as unknown as Record<string, unknown> | undefined;
        const reportRec = report as unknown as Record<string, unknown>;
        const readFiniteNum = (a: unknown, b: unknown): number | undefined =>
          typeof a === "number" && Number.isFinite(a)
            ? a
            : typeof b === "number" && Number.isFinite(b)
              ? b
              : undefined;
        const closureWaitMs =
          ssReport.enumBreakdown?.closureWaitMs ??
          readFiniteNum(tRec.enumerateClosureWaitMs, undefined);
        const closureFb =
          ssReport.enumBreakdown?.closureFallbackNonBlocking === true ||
          tRec.enumerateClosureFallbackNonBlocking === true;
        const r3aRustMs = readFiniteNum(tRec.round3aLocalExecMs, dRec?.round3aLocalExecMs);
        const r3aTrials = readFiniteNum(tRec.round3aTrialsRun, dRec?.round3aTrialsRun);
        const r3aL2 = readFiniteNum(tRec.round3aL2Reads, dRec?.round3aL2Reads);
        const recordingFacts = serializeBackrunRecordingFacts(reportRec.recordingFacts, dRec);
        const head = times.evalHead ?? activeRuntime.currentHead();
        const anchorHeadNum = report.winningWave?.originHeadNumber ?? head?.number ?? report.targetBlock - 1;
        const anchorHeadHash = report.winningWave?.parentBlockHash ?? head?.hash ?? null;

        if (frameRecorder) {
          recordStateStreamEvaluationReportLifecycle({
            frameRecorder,
            snap,
            report,
            times,
            anchorHeadNum,
            anchorHeadHash,
            ...(recordingFacts ? { recordingFacts } : {}),
          });
        }

        if (input.flightRecorder) {
          const { stageId, stallCode } = classifyEvaluationOutcome(report.outcome, {
            abortedByPreemption: times.abortedByPreemption === true,
            hasR2Timing: t.round2 !== undefined,
            hasR3aTiming: t.round3a !== undefined,
          });
          if (isZeroPayloadStageDrop(stageId, stallCode)) {
            input.flightRecorder.recordDroppedStage({
              traceId: times.traceId ?? getOrCreateStreamTraceId(snap.streamName, snap.seq, snap.connectionEpoch),
              targetBlock: report.targetBlock,
              stageId,
              source: snap.streamName,
              stallCode,
              terminal: true,
              elapsedUs: Math.round(t.total * 1000),
              timestampNs: BigInt(Math.max(0, Math.trunc(times.receivedAtMs))) * 1_000_000n,
              victimKey: `${snap.streamName}:${snap.connectionEpoch}:${snap.seq}`,
            });
          } else {
            // Keep VictimFlightRecorder Rust event compact (< 4 KiB, well under 256 KiB cap) and
            // correlated by (runId, streamName, connectionEpoch, seq) — large raw snapshots and full
            // per-cycle recordingFacts live in rotated `state-stream-frames*.jsonl` files!
            input.flightRecorder.recordStateStreamEvent({
              traceId: times.traceId ?? getOrCreateStreamTraceId(snap.streamName, snap.seq, snap.connectionEpoch),
              streamName: snap.streamName,
              seq: snap.seq,
              targetBlock: report.targetBlock,
              stageId,
              stallCode,
              terminal: report.outcome !== "profitable_opportunity",
              elapsedUs: Math.round(t.total * 1000),
              receivedAtMs: times.receivedAtMs,
              payload: {
                ...(runId ? { runId } : {}),
                connectionEpoch: snap.connectionEpoch,
                outcome: report.outcome,
                ...(report.errorMessage ? { errorMessage: report.errorMessage.slice(0, 512) } : {}),
                venues: snap.activeVenueCount,
                slots: snap.slotCount,
                probedEdgesCount: report.probedEdgesCount ?? 0,
                overlayCandidatesCount: report.overlayCandidatesCount ?? 0,
                ...(ssReport.r2WitnessFunnel ? { r2WitnessFunnel: ssReport.r2WitnessFunnel } : {}),
                ...(recordingFacts?.compilation ? { compilation: recordingFacts.compilation } : {}),
                timingsMs: {
                  queue: Math.max(0, times.evalStartedAtMs - times.queuedAtMs),
                  total: Number(t.total.toFixed(3)),
                  ...(t.round2 !== undefined ? { r2: Number(t.round2.toFixed(3)) } : {}),
                  ...(t.round2LocalExecMs !== undefined ? { r2LocMs: Number(t.round2LocalExecMs.toFixed(3)) } : {}),
                  ...(t.round2RpcCriticalPathMs !== undefined ? { r2RpcCrit: Number(t.round2RpcCriticalPathMs.toFixed(3)) } : {}),
                  ...(t.enumerate !== undefined ? { enum: Number(t.enumerate.toFixed(3)) } : {}),
                  ...(closureWaitMs !== undefined ? { closureWait: Number(closureWaitMs.toFixed(3)) } : {}),
                  ...(closureFb ? { closureFb: 1 } : {}),
                  ...(t.round3a !== undefined ? { r3a: Number(t.round3a.toFixed(3)) } : {}),
                  ...(r3aRustMs !== undefined ? { r3aRustMs: Number(r3aRustMs.toFixed(3)) } : {}),
                  ...(r3aTrials !== undefined ? { r3aTrials } : {}),
                  ...(r3aL2 !== undefined ? { r3aL2 } : {}),
                  ...(t.round3aRpcCriticalPathMs !== undefined ? { r3aRpcCrit: Number(t.round3aRpcCriticalPathMs.toFixed(3)) } : {}),
                  ...(t.round3aFallbackCount !== undefined ? { r3aFb: t.round3aFallbackCount } : {}),
                  ...(t.round3b !== undefined ? { r3b: Number(t.round3b.toFixed(3)) } : {}),
                },
                diagnostics: d
                  ? {
                      cyclesTested: d.cyclesTested,
                      trialsSimulated: d.trialsSimulated,
                      bestGrossWeth: d.bestGrossWeth.toString(),
                      bestGasUsed: d.bestGasUsed.toString(),
                    }
                  : null,
                winningWave: report.winningWave
                  ? {
                      wave: report.winningWave.wave,
                      replacementUuid: report.winningWave.replacementUuid,
                      grossProfitWei: report.winningWave.expectedGrossProfitWeth.toString(),
                      coinbaseBidWei: report.winningWave.coinbaseBidWei.toString(),
                      expectedNetProfitWei: report.winningWave.expectedNetProfitWei.toString(),
                      gasUsed: report.winningWave.gasUsed.toString(),
                      edgeIds: report.winningWave.edgeIds,
                    }
                  : null,
                anchors: {
                  ...(runId ? { runId } : {}),
                  parentBlockNumber: anchorHeadNum,
                  parentBlockHash: anchorHeadHash,
                  overlayEpochId: times.evalOverlayEpoch ?? head?.number ?? null,
                  stateStreamRef: {
                    ...(runId ? { runId } : {}),
                    streamName: snap.streamName,
                    seq: snap.seq,
                    connectionEpoch: snap.connectionEpoch,
                    targetSlot: snap.targetSlot,
                    activeVenues: snap.activeVenueCount,
                    slotCount: snap.slotCount,
                  },
                },
              },
            });
          }
        }
        if (report.winningWave || (report.overlayCandidatesCount ?? 0) > 0) {
          log(formatStateStreamReportLogLine(snap, ssReport, times));
        }
      },
      onLog: (msg) => log(`[${streamCfg.streamName}] ${msg}`),
    });

    const streamJournalName = normalizeOrderflowStateStreamName(streamCfg.streamName);
    let dedupTargetBlock = -1;
    const dedupObservedKeys = new Set<string>();
    const recordSnapshotAddressesToJournal = (snap: BuilderStateStreamSnapshot): void => {
      if (!orderflowJournal) return;
      // Do not guess targetBlock from canonical head when snapshot metadata omits targetBlock.
      if (snap.targetBlock === null || !Number.isSafeInteger(snap.targetBlock) || snap.targetBlock < 1) return;
      const targetBlock = snap.targetBlock;
      if (targetBlock !== dedupTargetBlock) {
        dedupTargetBlock = targetBlock;
        dedupObservedKeys.clear();
      }
      const emitRole = (role: OrderflowStateStreamAddressRole, addrs: readonly string[]): void => {
        for (let i = 0; i < addrs.length; i++) {
          const addr = addrs[i]!.toLowerCase();
          const key = `${role}:${addr}`;
          if (dedupObservedKeys.has(key)) continue;
          dedupObservedKeys.add(key);
          orderflowJournal.recordStateStreamAddress({
            targetBlock,
            stream: streamJournalName,
            role,
            address: addr,
            seenAtMs: snap.receivedAtMs,
          });
        }
      };
      emitRole("priced", snap.pricedAddresses);
      emitRole("stateDiff", snap.stateDiffAddresses);
      if (snap.withdrawnAddresses.length > 0) {
        const activeNow = new Set<string>();
        for (let i = 0; i < snap.pricedAddresses.length; i++) activeNow.add(snap.pricedAddresses[i]!.toLowerCase());
        for (let i = 0; i < snap.stateDiffAddresses.length; i++) activeNow.add(snap.stateDiffAddresses[i]!.toLowerCase());
        const trulyWithdrawn = snap.withdrawnAddresses.filter((a) => !activeNow.has(a.toLowerCase()));
        if (trulyWithdrawn.length > 0) emitRole("withdrawn", trulyWithdrawn);
      }
    };

    const recordSnapshotPricedAddressesToFlightRecorder =
      createStateStreamFlightRecorderPricedAddressTracker({
        streamName: streamCfg.streamName,
        flightRecorder: input.flightRecorder,
      });

    const unsubscribeStream = streamSource.onSnapshot((snap) => {
      recordSnapshotAddressesToJournal(snap);
      recordSnapshotPricedAddressesToFlightRecorder(snap);
      frameRecorder?.recordSnapshot({
        streamName: streamCfg.streamName,
        snap,
        parentHead: activeRuntime.currentHead(),
      });
      void builderExecutor
        .invalidateActiveStateStreamBundleIfNeeded((active) => {
          if (active.connectionEpoch !== undefined && snap.connectionEpoch > active.connectionEpoch) {
            return "stale_connection_epoch";
          }
          if (snap.activeVenueCount === 0 || snap.slotCount === 0) {
            return "quote_withdrawn";
          }
          if (snap.targetBlock !== null && snap.targetBlock !== active.targetBlock) {
            return "stale_target_block";
          }
          if (active.pinnedVenueDigests) {
            const curDigests = snap.venueInputDigests ?? {};
            for (const vk of Object.keys(active.pinnedVenueDigests)) {
              if (curDigests[vk] === undefined) {
                return "quote_withdrawn";
              }
            }
          }
          return null;
        })
        .catch(() => {});
      runner.enqueue(snap);
    });
    const unsubscribeKeepalive = streamSource.onKeepalive((ev) => {
      activeRuntime.applyPropAmmKeepalive(ev);
    });

    return {
      config: streamCfg,
      streamSource,
      runner,
      builderExecutor,
      unsubscribeStream,
      unsubscribeKeepalive,
    };
  });

  let stopped = false;
  let lastHeadNumber = -1;
  let lastHeadHash = "";
  const onCanonicalHeadTransition = (head: BackrunBlockHeader): void => {
    const headNumber = head.number;
    const hashLower = head.hash.toLowerCase();
    if (headNumber === lastHeadNumber && hashLower === lastHeadHash) return;
    lastHeadNumber = headNumber;
    lastHeadHash = hashLower;
    frameRecorder?.onCanonicalHead(head);
    for (const p of pipelines) {
      p.streamSource.onCanonicalHeadAdvanced(headNumber);
      void p.builderExecutor.cancelExpiredBundles(headNumber, hashLower).catch(() => {});
      p.runner.notifyCanonicalHeadReady();
    }
  };
  const unsubscribeHeadResolved = victimRuntime.onHeadResolved((head) => {
    onCanonicalHeadTransition(head);
  });
  const headTimer = setInterval(() => {
    const head = victimRuntime?.currentHead();
    if (head) {
      onCanonicalHeadTransition(head);
    }
    const nowMs = Date.now();
    for (const p of pipelines) {
      void p.builderExecutor
        .invalidateActiveStateStreamBundleIfNeeded((active) =>
          p.streamSource.checkSubmittedVenuesStillActive(
            {
              ...(active.connectionEpoch !== undefined ? { connectionEpoch: active.connectionEpoch } : {}),
              ...(active.snapshotSeq !== undefined ? { snapshotSeq: active.snapshotSeq } : {}),
              targetBlock: active.targetBlock,
              ...(active.pinnedVenueDigests
                ? { pinnedVenueKeys: Object.keys(active.pinnedVenueDigests) }
                : {}),
            },
            nowMs,
          ),
        )
        .catch(() => {});
    }
  }, 500);
  headTimer.unref?.();

  const getStateStreamConnectionFlags = (): StateStreamConnectionFlags => {
    let bomboraConnected = false;
    let titanEuConnected = false;
    let otherConnected = false;
    for (const p of pipelines) {
      if (!p.streamSource.isConnected()) continue;
      const streamKey = normalizeOrderflowStateStreamName(p.streamSource.streamName);
      if (streamKey === "bombora") bomboraConnected = true;
      else if (streamKey === "titan-eu") titanEuConnected = true;
      else otherConnected = true;
    }
    return Object.freeze({ bomboraConnected, titanEuConnected, otherConnected });
  };

  let listenersActivated = false;
  const primary = pipelines[0]!;
  const readStreamCacheStats = (streamName: string) => {
    const cache = victimRuntime?.getPropAmmCacheForStream?.(streamName);
    if (!cache) return null;
    if (typeof cache.stats === "function") return cache.stats();
    return {
      witnessCacheHits: cache.witnessCacheHits ?? 0,
      cacheHits: cache.cacheHits ?? 0,
      dirtyProbes: cache.cacheDirtyProbes ?? 0,
      invalidations: cache.cacheInvalidations ?? 0,
      unwitnessedFallbacks: cache.unwitnessedFallbacks ?? 0,
      keepaliveRenewals: cache.keepaliveRenewals ?? 0,
    };
  };
  const metrics = (): Record<string, unknown> => {
    const ssFlags = getStateStreamConnectionFlags();
    const propAmmQuoteCacheStats = Object.fromEntries(
      pipelines.map((p) => [p.config.streamName, readStreamCacheStats(p.config.streamName)]),
    );
    return {
      mode: "builder-state-stream",
      phase: listenersActivated ? "active" : "starting-listeners",
      effectiveDryRun,
      head: victimRuntime?.currentHead()?.number ?? null,
      overlayBlock: victimRuntime?.graph.currentSourceBlock ?? null,
      timeline: victimRuntime?.timeline() ?? null,
      quoted: victimRuntime?.graph.quotedEdgeCount ?? 0,
      activeStreamCount: pipelines.length,
      stateStreamBomboraConnected: ssFlags.bomboraConnected,
      stateStreamTitanEuConnected: ssFlags.titanEuConnected,
      stateStreamOtherConnected: ssFlags.otherConnected,
      stream: primary.streamSource.metrics(),
      runner: primary.runner.metrics(),
      propAmmQuoteCacheStats,
      streams: Object.fromEntries(
        pipelines.map((p) => [
          p.config.streamName,
          {
            builders: p.config.builders.map((b) => b.name),
            httpTimeoutMs: p.config.httpTimeoutMs,
            stream: p.streamSource.metrics(),
            runner: p.runner.metrics(),
            propAmmQuoteCacheStats: propAmmQuoteCacheStats[p.config.streamName] ?? null,
            builderDryRunLogged: p.builderExecutor.dryRunLoggedCount,
            builderLiveSubmitted: p.builderExecutor.submittedCount,
            builderRejected: p.builderExecutor.rejectedCount,
            builderPendingDeliveries: p.builderExecutor.pendingDeliveryCount,
            builderCoalescedPending: p.builderExecutor.coalescedPendingCount,
            builderRemoteOrderUnknown: p.builderExecutor.remoteOrderUnknownCount,
            waveDispositions: Object.fromEntries(p.builderExecutor.waveDispositionCounts),
          },
        ]),
      ),
      builderDryRunLogged: pipelines.reduce((sum, p) => sum + p.builderExecutor.dryRunLoggedCount, 0),
      builderLiveSubmitted: pipelines.reduce((sum, p) => sum + p.builderExecutor.submittedCount, 0),
      builderRejected: pipelines.reduce((sum, p) => sum + p.builderExecutor.rejectedCount, 0),
      builderPendingDeliveries: pipelines.reduce((sum, p) => sum + p.builderExecutor.pendingDeliveryCount, 0),
      builderCoalescedPending: pipelines.reduce((sum, p) => sum + p.builderExecutor.coalescedPendingCount, 0),
      builderRemoteOrderUnknown: pipelines.reduce((sum, p) => sum + p.builderExecutor.remoteOrderUnknownCount, 0),
      frameRecorder: frameRecorder?.metrics() ?? null,
    };
  };

  const statsTimer = setInterval(() => log(`metrics ${JSON.stringify(metrics())}`), 15_000);
  statsTimer.unref?.();

  const shouldRecordHeads = Boolean(orderflowJournal && input.recordHeadInOrderflowJournal !== false);
  const recordHeadForJournal = (blockNumber: number, blockHash: string): void => {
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
  const cleanupPipelineResources = async (): Promise<void> => {
    stopped = true;
    unsubscribeHeadResolved();
    unsubscribeOrderflowHead?.();
    clearInterval(headTimer);
    clearInterval(statsTimer);
    // P0-08(B): Unsubscribe snapshot ingress FIRST, then drain runners (writing terminal
    // lifecycle records for pending, deferred, and in-flight frames) BEFORE closing frameRecorder!
    for (const p of pipelines) {
      p.unsubscribeKeepalive();
      p.unsubscribeStream();
    }
    await Promise.allSettled(pipelines.map((p) => p.runner.stopAndDrain(1_200)));
    for (const p of pipelines) {
      p.builderExecutor.close();
    }
    await Promise.allSettled(pipelines.map((p) => p.builderExecutor.flushDeliveries()));
    await frameRecorder?.close().catch(() => {});
    if (ownsOrderflowJournal) {
      await orderflowJournal?.close().catch(() => {});
    }
    if (ownsVictimRuntime) {
      await victimRuntime?.shutdown().catch(() => {});
    }
  };
  const { stopListeners } = await activateOrderflowListeners({
    listeners: pipelines.map((p) => ({
      id: `state-stream:${p.streamSource.streamName}`,
      start: () => p.streamSource.start(),
      stop: () => p.streamSource.stop(),
      isConnected: () => p.streamSource.isConnected(),
    })),
    signal: input.signal,
    isStopped: () => stopped,
    recordCurrentHeadFlags: () => {
      const flags = getStateStreamConnectionFlags();
      input.onBeforeFailureCleanup?.(flags);
      if (shouldRecordHeads) {
        const cur = victimRuntime?.currentHead() ?? initialHead;
        if (cur) recordHeadForJournal(cur.number, cur.hash);
      }
    },
    onCleanupResources: cleanupPipelineResources,
  });
  listenersActivated = true;
  unsubscribeOrderflowHead =
    shouldRecordHeads && typeof input.runtime?.onPricingPublished === "function"
      ? input.runtime.onPricingPublished((snap) => {
          if (!snap.effectiveMids?.complete) return;
          recordHeadForJournal(snap.sourceBlock, snap.sourceBlockHash);
        })
      : undefined;
  for (const p of pipelines) {
    log(
      `started stream=${p.streamSource.streamName} mode=${effectiveDryRun ? "dry-run" : "live"} ` +
        `timeoutMs=${settings.evalTimeoutMs} httpTimeoutMs=${p.config.httpTimeoutMs} ttlMs=${settings.venueTtlMs} ` +
        `feeRecipient=${p.streamSource.feeRecipient ?? "none"} ` +
        `builders=${p.config.builders.map((b) => b.name).join(",")} head=${initialHead.number}`,
    );
  }
  log(`metrics ${JSON.stringify(metrics())}`);

  return {
    victimRuntime,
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
