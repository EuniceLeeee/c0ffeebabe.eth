import { backrunMinimumNet } from "../execution/execution-core.js";
import { mkdirSync } from "node:fs";
import { appendFile } from "node:fs/promises";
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
export const DEFAULT_STATE_STREAM_MAX_PROBE_EDGES = 60;
export const DEFAULT_TITAN_EU_STATE_STREAM_HTTP_TIMEOUT_MS = 400;
export const DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS = 1_200;
export const MAX_STATE_STREAM_SLOT_CUTOFF_GRACE_MS = 12_000;
export const LIVE_STATE_STREAM_FRAMES_SCHEMA = "state-stream-frames/v1" as const;
export const DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK = 12;
export const DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_STATE_STREAM_FRAMES_MAX_QUEUE = 256;
const MAINNET_BEACON_GENESIS_TIME_SEC = 1_606_824_023;
const MAINNET_SLOT_DURATION_SEC = 12;
const FULL_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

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
  readonly recordedFrames: number;
  readonly recordedSubmittedFrames: number;
  readonly recordedSubmittedMarks: number;
  readonly recordedPolicies: number;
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
  readonly closed: boolean;
}

interface RecorderStreamBlockState {
  framesRecorded: number;
  lastDigest: string | null;
  lastWasWithdrawal: boolean;
  sawActiveFrame: boolean;
  withdrawalRecordedAfterActive: boolean;
  readonly emittedFrameKeys: Set<string>;
}

interface PendingFutureFrameBucket {
  readonly streamName: string;
  readonly targetBlock: number;
  readonly snaps: BuilderStateStreamSnapshot[];
  lastDigest: string | null;
  lastWasWithdrawal: boolean;
}

/**
 * Lightweight, bounded, non-blocking live State-Stream raw frame recorder.
 *
 * Writes per-stream policy lines (lazily before the first frame of each stream) and
 * deduplicated `state-stream-frames/v1` JSONL frame records paired with the exact
 * canonical `parentBlock` (`targetBlock - 1`) and `parentBlockHash` so post-run
 * `--live-run` and batch historical replay can faithfully execute `replayHistoricalStateStream`
 * without manual `--state-stream-replay-file` flags.
 *
 * Hot-path safety:
 *   - Lazy directory/file creation (creates nothing if no frames are recorded).
 *   - Never throws on enqueue or disk errors; enforces per-(stream, block) frame cap,
 *     total file byte cap, and bounded async write queue.
 *   - Omits `wsUrl` from persisted frames so WebSocket URLs/tokens are never logged.
 */
export class LiveStateStreamFrameRecorder {
  private readonly filePath: string;
  private readonly maxFramesPerBlock: number;
  private readonly maxTotalBytes: number;
  private readonly maxSubmittedBytes: number;
  private readonly maxQueue: number;
  private readonly onError?: (err: Error) => void;

  private readonly policiesByStream = new Map<string, StateStreamFrameRecorderPolicy>();
  private readonly policyEmittedStreams = new Set<string>();
  private readonly blockStatesByStream = new Map<string, Map<number, RecorderStreamBlockState>>();
  private readonly pendingFuture = new Map<string, PendingFutureFrameBucket>();
  private readonly queue: string[] = [];

  private dirReady = false;
  private drainPromise: Promise<void> | null = null;
  private closed = false;

  private recordedFrames = 0;
  private recordedSubmittedFrames = 0;
  private recordedSubmittedMarks = 0;
  private recordedPolicies = 0;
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

  constructor(opts: {
    readonly filePath: string;
    readonly maxFramesPerBlock?: number;
    readonly maxTotalBytes?: number;
    readonly maxSubmittedBytes?: number;
    readonly maxQueue?: number;
    readonly onError?: (err: Error) => void;
  }) {
    this.filePath = opts.filePath;
    this.maxFramesPerBlock = Math.max(1, Math.floor(opts.maxFramesPerBlock ?? DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK));
    this.maxTotalBytes = Math.max(1024, Math.floor(opts.maxTotalBytes ?? DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES));
    this.maxSubmittedBytes = Math.max(
      1024,
      Math.floor(opts.maxSubmittedBytes ?? DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES),
    );
    this.maxQueue = Math.max(4, Math.floor(opts.maxQueue ?? DEFAULT_STATE_STREAM_FRAMES_MAX_QUEUE));
    this.onError = opts.onError;
  }

  setStreamPolicy(streamName: string, policy: StateStreamFrameRecorderPolicy): void {
    const key = streamName.trim() || "bombora";
    this.policiesByStream.set(key, Object.freeze({ ...policy }));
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
      return false;
    }
    if (!parentHead || !FULL_HASH_RE.test(parentHead.hash)) {
      this.droppedInvalidParent++;
      return false;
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
          lastDigest: null,
          lastWasWithdrawal: false,
        };
        this.pendingFuture.set(bucketKey, bucket);
      }
      const isWithdrawal = snap.activeVenueCount === 0 || snap.slotCount === 0;
      if (bucket.lastDigest === snap.stateDiffDigest && bucket.lastWasWithdrawal === isWithdrawal) {
        this.droppedDuplicate++;
        return false;
      }
      if (bucket.snaps.length >= this.maxFramesPerBlock + 1) {
        this.droppedBlockCap++;
        return false;
      }
      bucket.snaps.push(snap);
      bucket.lastDigest = snap.stateDiffDigest;
      bucket.lastWasWithdrawal = isWithdrawal;
      return true;
    }
    this.droppedInvalidParent++;
    return false;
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
    if (this.queue.length >= Math.max(this.maxQueue * 4, 1024)) {
      this.droppedQueueFull++;
      return false;
    }
    const targetBlock = snap.targetBlock;
    const parentHashLower = parentHead.hash.toLowerCase();
    const state = this.getBlockState(streamName, targetBlock);
    const emittedKey = `${parentHashLower}|${snap.seq}`;
    const cleanSubmissionId = typeof submissionId === "string" && submissionId.trim() ? submissionId.trim() : undefined;

    if (state.emittedFrameKeys.has(emittedKey)) {
      const markLine =
        JSON.stringify({
          type: "frame_submitted_mark",
          schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
          streamName,
          targetBlock,
          parentBlock: parentHead.number,
          parentBlockHash: parentHashLower,
          seq: snap.seq,
          submitted: true,
          ...(cleanSubmissionId ? { submissionId: cleanSubmissionId } : {}),
          ...(wave !== undefined ? { wave } : {}),
        }) + "\n";
      const byteLen = Buffer.byteLength(markLine, "utf8");
      if (this.submittedBytesQueuedOrWritten + byteLen > this.maxSubmittedBytes) {
        this.droppedSubmittedByteCap++;
        return false;
      }
      this.submittedBytesQueuedOrWritten += byteLen;
      this.recordedSubmittedMarks++;
      this.queue.push(markLine);
      this.scheduleDrain();
      return true;
    }

    const { policyLine, emittingPolicy } = this.preparePolicyLine(streamName);
    const frameLine = this.serializeFrameLine(streamName, snap, parentHead, {
      submitted: true,
      ...(cleanSubmissionId ? { submissionId: cleanSubmissionId } : {}),
      ...(wave !== undefined ? { wave } : {}),
    });
    const payload = policyLine + frameLine;
    const byteLen = Buffer.byteLength(payload, "utf8");
    if (this.submittedBytesQueuedOrWritten + byteLen > this.maxSubmittedBytes) {
      this.droppedSubmittedByteCap++;
      return false;
    }
    if (emittingPolicy) {
      this.policyEmittedStreams.add(streamName);
      this.recordedPolicies++;
    }
    state.emittedFrameKeys.add(emittedKey);
    this.submittedBytesQueuedOrWritten += byteLen;
    this.recordedFrames++;
    this.recordedSubmittedFrames++;
    this.queue.push(payload);
    this.scheduleDrain();
    return true;
  }

  onCanonicalHead(head: BackrunBlockHeader): void {
    if (this.closed || !FULL_HASH_RE.test(head.hash) || this.pendingFuture.size === 0) return;
    const readyBuckets: PendingFutureFrameBucket[] = [];
    for (const [key, bucket] of this.pendingFuture.entries()) {
      if (bucket.targetBlock <= head.number) {
        this.pendingFuture.delete(key);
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
  }

  private pruneFutureBuckets(currentHeadNumber: number): void {
    for (const [key, bucket] of this.pendingFuture.entries()) {
      if (bucket.targetBlock <= currentHeadNumber) {
        this.pendingFuture.delete(key);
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
        lastDigest: null,
        lastWasWithdrawal: false,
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
            streamName,
            policy: streamPolicy,
          }) + "\n",
        emittingPolicy: true,
      };
    }
    return { policyLine: "", emittingPolicy: false };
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
    const targetBlock = snap.targetBlock!;
    return (
      JSON.stringify({
        type: "frame",
        schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
        parentBlock: parentHead.number,
        parentBlockHash: parentHead.hash.toLowerCase(),
        parentTimestampSec: parentHead.timestamp,
        streamName,
        ...(submittedMeta?.submitted ? { submitted: true } : {}),
        ...(submittedMeta?.submissionId ? { submissionId: submittedMeta.submissionId } : {}),
        ...(submittedMeta?.wave !== undefined ? { wave: submittedMeta.wave } : {}),
        frame: {
          streamName: snap.streamName,
          connectionEpoch: snap.connectionEpoch,
          seq: snap.seq,
          targetBlock,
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
        },
      }) + "\n"
    );
  }

  private enqueueFrameWithParent(
    streamName: string,
    snap: BuilderStateStreamSnapshot,
    parentHead: BackrunBlockHeader,
  ): boolean {
    const targetBlock = snap.targetBlock!;
    const parentHashLower = parentHead.hash.toLowerCase();
    const state = this.getBlockState(streamName, targetBlock);
    const emittedKey = `${parentHashLower}|${snap.seq}`;
    if (state.emittedFrameKeys.has(emittedKey)) {
      this.droppedDuplicate++;
      return false;
    }
    const isWithdrawal = snap.activeVenueCount === 0 || snap.slotCount === 0;
    if (state.lastDigest === snap.stateDiffDigest && state.lastWasWithdrawal === isWithdrawal) {
      this.droppedDuplicate++;
      return false;
    }
    if (state.framesRecorded >= this.maxFramesPerBlock) {
      const allowExtraWithdrawal = isWithdrawal && state.sawActiveFrame && !state.withdrawalRecordedAfterActive;
      if (!allowExtraWithdrawal) {
        this.droppedBlockCap++;
        return false;
      }
    }
    if (this.queue.length >= this.maxQueue) {
      this.droppedQueueFull++;
      return false;
    }

    const { policyLine, emittingPolicy } = this.preparePolicyLine(streamName);
    const frameLine = this.serializeFrameLine(streamName, snap, parentHead);

    const payload = policyLine + frameLine;
    const byteLen = Buffer.byteLength(payload, "utf8");
    if (this.bytesQueuedOrWritten + byteLen > this.maxTotalBytes) {
      this.droppedByteCap++;
      return false;
    }

    if (emittingPolicy) {
      this.policyEmittedStreams.add(streamName);
      this.recordedPolicies++;
    }
    state.emittedFrameKeys.add(emittedKey);
    state.framesRecorded++;
    state.lastDigest = snap.stateDiffDigest;
    state.lastWasWithdrawal = isWithdrawal;
    if (!isWithdrawal) {
      state.sawActiveFrame = true;
    } else if (state.sawActiveFrame) {
      state.withdrawalRecordedAfterActive = true;
    }

    this.bytesQueuedOrWritten += byteLen;
    this.recordedFrames++;
    this.queue.push(payload);
    this.scheduleDrain();
    return true;
  }

  private scheduleDrain(): void {
    if (this.drainPromise) return;
    this.drainPromise = this.drainLoop().finally(() => {
      this.drainPromise = null;
      if (this.queue.length > 0) {
        this.scheduleDrain();
      }
    });
  }

  private async drainLoop(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.queue.length).join("");
      const bytes = Buffer.byteLength(batch, "utf8");
      try {
        if (!this.dirReady) {
          mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
          this.dirReady = true;
        }
        await appendFile(this.filePath, batch, { encoding: "utf8", mode: 0o600 });
        this.bytesWritten += bytes;
      } catch (err) {
        this.writeErrors++;
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  async flush(): Promise<void> {
    while (this.drainPromise || this.queue.length > 0) {
      if (!this.drainPromise && this.queue.length > 0) {
        this.scheduleDrain();
      }
      if (this.drainPromise) {
        await this.drainPromise;
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.pendingFuture.clear();
    await this.flush();
  }

  metrics(): LiveStateStreamFrameRecorderMetrics {
    let bufferedFutureFrames = 0;
    for (const b of this.pendingFuture.values()) bufferedFutureFrames += b.snaps.length;
    return Object.freeze({
      filePath: this.filePath,
      recordedFrames: this.recordedFrames,
      recordedSubmittedFrames: this.recordedSubmittedFrames,
      recordedSubmittedMarks: this.recordedSubmittedMarks,
      recordedPolicies: this.recordedPolicies,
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
  const maxReplacementsPerBlock = positiveInt(env.SEARCHER_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK, 24);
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
  const framesMaxPerBlock = positiveInt(
    env.SEARCHER_STATE_STREAM_FRAMES_MAX_PER_BLOCK,
    DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK,
  );
  const framesMaxBytes = positiveInt(
    env.SEARCHER_STATE_STREAM_FRAMES_MAX_BYTES,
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
      readonly onWave: (
        wave: BackrunEvaluatedWave,
        context: {
          readonly snapshot: T;
          readonly evalHead: BackrunBlockHeader;
          readonly checkStillValid: () => string | null;
          readonly pinnedVenueKeys?: ReadonlySet<string>;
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
        },
      ) => void;
      readonly flightRecorder?: VictimFlightRecorder;
      readonly getOrCreateTraceId?: (streamName: string, seq: number) => number;
      readonly onLog?: (msg: string) => void;
    },
  ) {
    this.clock = opts.nowMs ?? Date.now;
  }

  enqueue(snapshot: T): void {
    if (this.stopped) return;
    this.snapshotsReceived++;
    if (!("publicQuotes" in snapshot) && (snapshot.activeVenueCount === 0 || snapshot.slotCount === 0)) {
      this.deferredSnapshot = null;
      if (this.pendingSnapshot && (snapshot.targetBlock === null || this.pendingSnapshot.targetBlock === snapshot.targetBlock)) {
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
      }
      this.opts.victimRuntime.clearPropAmmOverlay?.(snapshot.streamName);
      return;
    }
    const now = this.clock();
    this.queuedAt.set(snapshot, now);
    if (this.inFlight) {
      if (this.pendingSnapshot !== null) {
        this.coalescedReplaced++;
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
          const streamName = "streamName" in active ? active.streamName : "public-atomic";
          const traceId = this.opts.getOrCreateTraceId?.(streamName, active.seq);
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
    void this.drain(snapshot);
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
      if (nowMs >= deadlines.slotDeadlineMs && deadlines.slotDeadlineMs < deadlines.quoteDeadlineMs) {
        this.slotDeadlineDropped++;
      }
      return;
    }
    const sourceErr = this.opts.checkQuoteSourceValid?.(snap, undefined, nowMs) ?? null;
    if (sourceErr !== null) {
      this.expiredDeferredDropped++;
      if (sourceErr === "quote_withdrawn" || sourceErr === "quote_superseded") {
        this.quoteWithdrawnDropped++;
      }
      return;
    }
    this.deferredWakeAt.set(snap, nowMs);
    this.deferredWakeups++;
    if (this.inFlight) {
      this.pendingSnapshot = snap;
      return;
    }
    void this.drain(snap);
  }

  stop(): void {
    this.stopped = true;
    this.pendingSnapshot = null;
    this.deferredSnapshot = null;
    this.activeAbort?.abort(new Error("state-stream trigger stopped"));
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
          this.deferredSnapshot = snap;
          snap = this.pendingSnapshot;
          this.pendingSnapshot = null;
          continue;
        }
        if (snap.targetBlock !== null && snap.targetBlock <= head.number) {
          this.staleTargetDropped++;
          this.blockMismatchDropped++;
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
          if (drainStartMs >= evalHardDeadlineMs && evalHardDeadlineMs < deadlines.effectiveDeadlineMs) {
            this.budgetExpiredPreEvalDropped++;
          }
          const isSlotDrop =
            drainStartMs >= deadlines.slotDeadlineMs && deadlines.slotDeadlineMs <= deadlines.quoteDeadlineMs;
          if (isSlotDrop) {
            this.slotDeadlineDropped++;
          }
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
            this.activeWaveProduced = true;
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
            this.wavesDispatched++;
            await this.opts.onWave(wave, {
              snapshot: currentSnap,
              evalHead: head,
              checkStillValid,
              ...(owners ? { pinnedVenueKeys: owners } : {}),
            });
          };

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
                signal: evalCtrl.signal,
                onWaveReady,
              });
          this.outcomeCounts.set(report.outcome, (this.outcomeCounts.get(report.outcome) ?? 0) + 1);
          this.evalMs.push(report.timingsMs.total);
          if (this.evalMs.length > 1000) this.evalMs.shift();
          const streamNameForTrace = "streamName" in currentSnap ? currentSnap.streamName : "public-atomic";
          const traceIdForReport = this.opts.getOrCreateTraceId?.(streamNameForTrace, currentSnap.seq);
          const abortedByPreemption =
            evalCtrl.signal.aborted && String(evalCtrl.signal.reason ?? "").includes("superseded");
          this.opts.onReport?.(currentSnap, report, {
            receivedAtMs: currentSnap.receivedAtMs,
            queuedAtMs: this.queuedAt.get(currentSnap) ?? drainStartMs,
            evalStartedAtMs: drainStartMs,
            ...(firstWaveReadyAtMs !== undefined ? { firstWaveReadyAtMs } : {}),
            ...(traceIdForReport !== undefined ? { traceId: traceIdForReport } : {}),
            evalHead: head,
            evalOverlayEpoch: expectedGraphGen,
            abortedByPreemption,
          });
        } catch (err) {
          this.opts.onLog?.(
            `eval error seq=${currentSnap.seq}: ${err instanceof Error ? err.message : String(err)}`,
          );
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
  const effectiveRecordFrames = input.recordFrames ?? settings.recordFrames;
  const effectiveFramesLogPath = effectiveRecordFrames
    ? input.framesLogPath !== undefined
      ? input.framesLogPath
      : settings.framesLogPath
    : null;
  const frameRecorder = effectiveFramesLogPath
    ? new LiveStateStreamFrameRecorder({
        filePath: effectiveFramesLogPath,
        maxFramesPerBlock: settings.framesMaxPerBlock,
        maxTotalBytes: settings.framesMaxBytes,
        maxSubmittedBytes: settings.submittedFramesMaxBytes,
        onError: (err) => log(`frame recorder error: ${err.message}`),
      })
    : null;
  const traceIdByStreamSeq = new Map<string, number>();
  const getOrCreateStreamTraceId = (streamName: string, seq: number): number => {
    if (!input.flightRecorder) return 0;
    const key = `${streamName}:${seq}`;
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
        input.flightRecorder?.recordStateStreamEvent({
          traceId: getOrCreateStreamTraceId(sName, sSeq),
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
            signalId: ev.signalId,
            revision: ev.revision ?? null,
            disposition: ev.disposition,
            reason: ev.reason ?? null,
          },
        });
        if (ev.disposition !== "submitted_ack" && ev.disposition !== "dry_run_logged") {
          log(
            `wave_disposition stream=${ev.streamName ?? streamCfg.streamName} seq=${ev.snapshotSeq ?? "na"} ` +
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
      checkQuoteSourceValid: (snap, _edgeIds, nowWall, owners) =>
        streamSource.checkSnapshotQuotesStillActive(snap, owners, nowWall),
      onWaveDropped: (wave, snap, reason) => {
        input.flightRecorder?.recordStateStreamEvent({
          traceId: getOrCreateStreamTraceId(snap.streamName, snap.seq),
          streamName: snap.streamName,
          seq: snap.seq,
          targetBlock: wave.targetBlock,
          stageId: STAGE_ID.S9_SIGN_WIRE,
          stallCode: STALL_CODE.DROP_WAVE_PRE_ENQUEUE,
          terminal: true,
          receivedAtMs: snap.receivedAtMs,
          payload: {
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
        log(
          `wave_disposition stream=${snap.streamName} seq=${snap.seq} target=${wave.targetBlock} ` +
            `signal=${wave.victimTxHash.slice(0, 10)} rev=pre_enqueue disposition=dropped_pre_enqueue reason=${reason}`,
        );
      },
      onWave: async (wave, ctx) => {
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
        const d = report.diagnostics;
        const t = report.timingsMs;
        if (input.flightRecorder) {
          const { stageId, stallCode } = classifyEvaluationOutcome(report.outcome, {
            abortedByPreemption: times.abortedByPreemption === true,
            hasR2Timing: t.round2 !== undefined,
            hasR3aTiming: t.round3a !== undefined,
          });
          if (isZeroPayloadStageDrop(stageId, stallCode)) {
            input.flightRecorder.recordDroppedStage({
              traceId: times.traceId ?? getOrCreateStreamTraceId(snap.streamName, snap.seq),
              targetBlock: report.targetBlock,
              stageId,
              source: snap.streamName,
              stallCode,
              terminal: true,
              elapsedUs: Math.round(t.total * 1000),
              timestampNs: BigInt(Math.max(0, Math.trunc(times.receivedAtMs))) * 1_000_000n,
              victimKey: `${snap.streamName}:${snap.seq}`,
            });
          } else {
            const head = times.evalHead ?? activeRuntime.currentHead();
            const anchorHeadNum = report.winningWave?.originHeadNumber ?? head?.number ?? report.targetBlock - 1;
            const anchorHeadHash = report.winningWave?.parentBlockHash ?? head?.hash ?? null;
            input.flightRecorder.recordStateStreamEvent({
              traceId: times.traceId ?? getOrCreateStreamTraceId(snap.streamName, snap.seq),
              streamName: snap.streamName,
              seq: snap.seq,
              targetBlock: report.targetBlock,
              stageId,
              stallCode,
              terminal: report.outcome !== "profitable_opportunity",
              elapsedUs: Math.round(t.total * 1000),
              receivedAtMs: times.receivedAtMs,
              payload: {
                outcome: report.outcome,
                venues: snap.activeVenueCount,
                slots: snap.slotCount,
                probedEdgesCount: report.probedEdgesCount ?? 0,
                overlayCandidatesCount: report.overlayCandidatesCount ?? 0,
                timingsMs: {
                  queue: Math.max(0, times.evalStartedAtMs - times.queuedAtMs),
                  total: Number(t.total.toFixed(3)),
                  ...(t.round2 !== undefined ? { r2: Number(t.round2.toFixed(3)) } : {}),
                  ...(t.round2LocalExecMs !== undefined ? { r2LocMs: Number(t.round2LocalExecMs.toFixed(3)) } : {}),
                  ...(t.round2RpcCriticalPathMs !== undefined ? { r2RpcCrit: Number(t.round2RpcCriticalPathMs.toFixed(3)) } : {}),
                  ...(t.enumerate !== undefined ? { enum: Number(t.enumerate.toFixed(3)) } : {}),
                  ...(t.round3a !== undefined ? { r3a: Number(t.round3a.toFixed(3)) } : {}),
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
                  parentBlockNumber: anchorHeadNum,
                  parentBlockHash: anchorHeadHash,
                  overlayEpochId: times.evalOverlayEpoch ?? head?.number ?? null,
                  stateStreamRef: {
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
          log(
            `stream=${snap.streamName} seq=${snap.seq} target=${report.targetBlock} outcome=${report.outcome} ` +
              `venues=${snap.activeVenueCount} slots=${snap.slotCount} ` +
              `probed=${report.probedEdgesCount ?? 0} cycles=${report.overlayCandidatesCount ?? 0} ` +
              `total=${t.total.toFixed(1)}ms` +
              (t.round2 !== undefined ? ` r2=${t.round2.toFixed(1)}ms` : "") +
              (t.enumerate !== undefined
                ? ` enum=${t.enumerate.toFixed(1)}ms(seed=${(t.enumerateSeed ?? 0).toFixed(1)},rust=${(t.enumerateRust ?? 0).toFixed(1)})`
                : "") +
              (t.round3a !== undefined ? ` r3a=${t.round3a.toFixed(1)}ms` : "") +
              (t.round3b !== undefined ? ` r3b=${t.round3b.toFixed(1)}ms` : "") +
              (d && d.bestGrossWeth > 0n ? ` bestGross=${d.bestGrossWeth} gas=${d.bestGasUsed}` : "") +
              (d?.loweredMode ? ` lowered=${d.loweredMode} savedGas=${d.loweredSavedGas ?? 0n}` : "") +
              backrunLatencyFields(report, times),
          );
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
  const metrics = (): Record<string, unknown> => {
    const ssFlags = getStateStreamConnectionFlags();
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
      streams: Object.fromEntries(
        pipelines.map((p) => [
          p.config.streamName,
          {
            builders: p.config.builders.map((b) => b.name),
            httpTimeoutMs: p.config.httpTimeoutMs,
            stream: p.streamSource.metrics(),
            runner: p.runner.metrics(),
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
    for (const p of pipelines) {
      p.unsubscribeKeepalive();
      p.unsubscribeStream();
      p.runner.stop();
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
