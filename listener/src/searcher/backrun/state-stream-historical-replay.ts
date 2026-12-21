import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  DEFAULT_BOMBORA_FEE_RECIPIENT,
  DEFAULT_BUILDER_STATE_STREAM_URL,
  DEFAULT_TITAN_EU_STATE_STREAM_URL,
  DEFAULT_TITAN_FEE_RECIPIENT,
  type BuilderStateStreamSnapshot,
  type BuilderStateStreamVenueSnapshot,
} from "../orderflow/builder-state-stream-source.js";
import {
  computeStateDiffDigest,
  sanitizeExternalStateOverrides,
  type SanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";
import {
  DEFAULT_STATE_STREAM_EVAL_TIMEOUT_MS,
  DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES,
  DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK,
  DEFAULT_STATE_STREAM_MAX_PROBE_EDGES,
  DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS,
  DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES,
  LatestWinsStateStreamRunner,
  LIVE_STATE_STREAM_FRAMES_SCHEMA,
  LiveStateStreamFrameRecorder,
  type LiveStateStreamFrameRecorderMetrics,
  type StateStreamFrameRecorderPolicy,
  type StateStreamRunnerRuntimeLike,
} from "../runtime/builder-state-stream-trigger.js";
export {
  DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES,
  DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK,
  DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES,
  LIVE_STATE_STREAM_FRAMES_SCHEMA,
  LiveStateStreamFrameRecorder,
  type LiveStateStreamFrameRecorderMetrics,
  type StateStreamFrameRecorderPolicy,
};

/** Combined read ceiling covering the 32 MiB sampled pool + 64 MiB submitted pool + 4 MiB policy/mark headroom. */
export const DEFAULT_STATE_STREAM_FRAMES_READ_MAX_BYTES =
  DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES +
  DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES +
  4 * 1024 * 1024;
import {
  BuilderBundleExecutor,
  resolveStreamBuilderEndpoints,
  type StateStreamWaveDispositionEvent,
} from "../execution/builder-bundle-channel.js";
import { backrunMinimumNet } from "../execution/execution-core.js";
import type { ReplayExecutionMode } from "../runtime/runtime-environment.js";
import type { StandingGuardEdge } from "../standing-guard.js";
import type { BackrunEvaluatedWave, BackrunEvaluationReport } from "./victim-evaluator.js";

export interface HistoricalStateStreamFrameInput {
  readonly streamName?: string;
  readonly wsUrl?: string;
  readonly connectionEpoch?: number;
  readonly seq: number;
  readonly targetBlock: number;
  readonly targetSlot?: number | null;
  readonly feeRecipient?: string;
  readonly hasTrustedMetadata?: boolean;
  readonly receivedAtMs: number;
  readonly earliestExpiresAtMs: number;
  readonly venues?: readonly BuilderStateStreamVenueSnapshot[];
  readonly pricedAddresses?: readonly string[];
  readonly stateDiffAddresses?: readonly string[];
  readonly withdrawnAddresses?: readonly string[];
  readonly conflictingAddresses?: readonly string[];
  readonly mergedStateDiff?: SanitizedStateDiffOverrides | Record<string, unknown>;
  readonly stateDiff?: SanitizedStateDiffOverrides | Record<string, unknown>;
  readonly stateDiffDigest?: string;
  readonly venueInputDigests?: Readonly<Record<string, string>>;
  readonly submitted?: boolean;
  readonly submissionIds?: readonly string[];
  /** Optional simulated evaluation clock delta (ms) applied before wave dispatch check. */
  readonly simulatedEvalAdvanceMs?: number;
  /** Optional wait before enqueueing next frame (if <= 0, coalesces back-to-back into Latest-Wins). */
  readonly waitForDrain?: boolean;
}

export interface StateStreamRecordedReplayPolicy {
  readonly evalTimeoutMs?: number;
  readonly maxProbeEdges?: number;
  readonly slotCutoffGraceMs?: number;
  readonly minNetProfitWei?: string | bigint;
  readonly minBidStepBps?: number;
  readonly minBidStepWei?: string | bigint;
  readonly maxReplacementsPerBlock?: number;
  readonly maxSameSnapshotUpgrades?: number;
  readonly requireTrustedMetadataForWave?: boolean;
}

export type StateStreamPolicySource = "recorded-bundle" | "explicit-caller" | "production-defaults";

export interface StateStreamEffectiveReplayPolicy {
  readonly policySource: StateStreamPolicySource;
  readonly policyFieldSources: Readonly<Record<keyof StateStreamRecordedReplayPolicy, StateStreamPolicySource>>;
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

export type StateStreamReplayTimingMode = "event-overlap" | "sequential";

export interface HistoricalStateStreamReplayBundle {
  readonly schema: "state-stream-replay-bundle/v1";
  readonly parentBlock: number;
  readonly parentBlockHash: string;
  readonly parentTimestampSec?: number;
  readonly streamName: string;
  /** Optional effective live run policy recorded with this snapshot capture for faithful replay. */
  readonly policy?: StateStreamRecordedReplayPolicy;
  readonly frames: readonly HistoricalStateStreamFrameInput[];
}

export interface StateStreamHistoricalWaveRecord {
  readonly seq: number;
  readonly wave: number;
  readonly targetBlock: number;
  readonly grossProfitWei: string;
  readonly coinbaseBidWei: string;
  readonly netProfitWei: string;
  readonly gasUsed: string;
  readonly paymentMode: string;
  readonly edgeIds: readonly string[];
  readonly loweredMode?: string | null;
  readonly loweredSavedGas?: string | null;
  readonly evalMs?: number;
  readonly profitToken?: string | null;
}

export interface StateStreamHistoricalReplayResult {
  readonly schema: "state-stream-historical-replay-summary/v1";
  readonly replayable: boolean;
  readonly refusalReason: string | null;
  readonly streamName: string;
  readonly parentBlock: number;
  readonly targetBlock: number;
  readonly framesInput: number;
  readonly framesEvaluated: number;
  readonly withdrawnFrameCount: number;
  readonly overlappingFramesEnqueued: number;
  readonly eventOrderingMode: StateStreamReplayTimingMode;
  readonly effectivePolicy: StateStreamEffectiveReplayPolicy;
  readonly scope: {
    readonly singleBlockTargetOnly: true;
    readonly targetBlockSpan: 1;
  };
  readonly wavesDispatched: number;
  readonly wavesDropped: readonly { readonly seq: number; readonly reason: string }[];
  readonly waveDispositions: readonly StateStreamWaveDispositionEvent[];
  readonly waves: readonly StateStreamHistoricalWaveRecord[];
  readonly reports: readonly {
    readonly seq: number;
    readonly outcome: BackrunEvaluationReport["outcome"];
    readonly overlayCandidates: number;
    readonly probedEdges: number;
    readonly bestGrossWeth: string;
  }[];
  readonly bestGrossWei: string;
  readonly bestNetWei: string;
  readonly bestBidWei?: string;
  readonly bestGasUsed?: string;
  readonly bestLoweredMode?: string | null;
  readonly loweredWaveCount?: number;
  readonly maxWaveEvalMs?: number;
  /** Separate historical event clock bounds vs monotonic wall-clock execution duration. */
  readonly virtualEventTimeRange: {
    readonly firstReceivedAtMs: number | null;
    readonly lastEventAtMs: number | null;
  };
  readonly wallElapsedMs: number;
  readonly runnerMetrics: Record<string, unknown>;
}

function normalizeRawStateDiffInput(
  rawDiff: SanitizedStateDiffOverrides | Record<string, unknown>,
  protectedAddresses?: readonly string[],
): { readonly stateDiff: SanitizedStateDiffOverrides; readonly slotCount: number } {
  const entries = Object.entries(rawDiff as Record<string, unknown>);
  if (entries.length === 0) {
    return { stateDiff: Object.freeze({}), slotCount: 0 };
  }
  const wrapped: Record<string, { readonly stateDiff: Record<string, unknown> }> = {};
  for (const [addr, val] of entries) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const rec = val as Record<string, unknown>;
    if (rec.stateDiff && typeof rec.stateDiff === "object" && !Array.isArray(rec.stateDiff)) {
      wrapped[addr] = { stateDiff: rec.stateDiff as Record<string, unknown> };
    } else {
      wrapped[addr] = { stateDiff: rec };
    }
  }
  const sanitized = sanitizeExternalStateOverrides(wrapped, protectedAddresses);
  return { stateDiff: sanitized.stateDiff, slotCount: sanitized.slotCount };
}

/**
 * Normalizes a recorded historical state-stream frame into an exact `BuilderStateStreamSnapshot`
 * accepted by the production `LatestWinsStateStreamRunner`.
 */
export function normalizeHistoricalStateStreamSnapshot(
  frame: HistoricalStateStreamFrameInput,
  defaults: {
    readonly streamName: string;
    readonly protectedAddresses?: readonly string[];
  },
): BuilderStateStreamSnapshot {
  const streamName = (frame.streamName ?? defaults.streamName).trim() || "bombora";
  const wsUrl =
    frame.wsUrl ??
    (streamName.startsWith("titan") ? DEFAULT_TITAN_EU_STATE_STREAM_URL : DEFAULT_BUILDER_STATE_STREAM_URL);
  const feeRecipient =
    frame.feeRecipient ??
    (streamName.startsWith("titan") ? DEFAULT_TITAN_FEE_RECIPIENT : DEFAULT_BOMBORA_FEE_RECIPIENT);
  const rawDiff = frame.mergedStateDiff ?? frame.stateDiff ?? {};
  const { stateDiff: mergedStateDiff, slotCount } = normalizeRawStateDiffInput(
    rawDiff,
    defaults.protectedAddresses,
  );
  const stateDiffAddresses = Object.freeze(
    (frame.stateDiffAddresses && frame.stateDiffAddresses.length > 0
      ? frame.stateDiffAddresses
      : Object.keys(mergedStateDiff)
    ).map((a) => a.toLowerCase()),
  );
  const pricedAddresses = Object.freeze(
    (frame.pricedAddresses && frame.pricedAddresses.length > 0
      ? frame.pricedAddresses
      : stateDiffAddresses
    ).map((a) => a.toLowerCase()),
  );
  const withdrawnAddresses = Object.freeze((frame.withdrawnAddresses ?? []).map((a) => a.toLowerCase()));
  const conflictingAddresses = Object.freeze((frame.conflictingAddresses ?? []).map((a) => a.toLowerCase()));
  const stateDiffDigest = frame.stateDiffDigest ?? computeStateDiffDigest(mergedStateDiff);

  const venues: readonly BuilderStateStreamVenueSnapshot[] =
    frame.venues && frame.venues.length > 0
      ? frame.venues
      : slotCount > 0
        ? [
            Object.freeze({
              venueKey: `${streamName}:historical-venue`,
              quoteAddress: pricedAddresses[0] ?? stateDiffAddresses[0] ?? null,
              maker: "historical-recorded",
              pricedAddresses,
              stateDiffAddresses,
              stateDiff: mergedStateDiff,
              inputDigest: stateDiffDigest,
              updatedAtMs: frame.receivedAtMs,
              expiresAtMs: frame.earliestExpiresAtMs,
            }),
          ]
        : [];

  const venueInputDigests: Readonly<Record<string, string>> =
    frame.venueInputDigests ??
    Object.freeze(
      Object.fromEntries(venues.map((v) => [v.venueKey, v.inputDigest])),
    );

  return Object.freeze({
    streamName,
    wsUrl,
    connectionEpoch: frame.connectionEpoch ?? 1,
    seq: frame.seq,
    targetBlock: frame.targetBlock,
    targetSlot: frame.targetSlot ?? null,
    feeRecipient,
    hasTrustedMetadata: frame.hasTrustedMetadata ?? (venues.length > 0 && slotCount > 0),
    receivedAtMs: frame.receivedAtMs,
    earliestExpiresAtMs: frame.earliestExpiresAtMs,
    activeVenueCount: venues.length,
    venues,
    pricedAddresses,
    stateDiffAddresses,
    withdrawnAddresses,
    conflictingAddresses,
    mergedStateDiff,
    stateDiffDigest,
    slotCount,
    venueInputDigests,
  });
}

/**
 * Loads a recorded State-Stream snapshot replay file (single JSON bundle or multi-line JSONL).
 * Distinguishes JSON bundle vs JSONL structurally (never by first character alone) and reports
 * exact 1-based line numbers on corrupted JSONL frames.
 */
export function parseHistoricalStateStreamReplayFile(filePath: string): HistoricalStateStreamReplayBundle {
  const resolved = resolve(filePath);
  assert(existsSync(resolved), `State-Stream replay file not found: ${resolved}`);
  const raw = readFileSync(resolved, "utf8").trim();
  assert(raw.length > 0, `State-Stream replay file is empty: ${resolved}`);

  let singleParsed: unknown = undefined;
  let parsedAsSingleJson = false;
  try {
    singleParsed = JSON.parse(raw);
    parsedAsSingleJson = true;
  } catch {
    parsedAsSingleJson = false;
  }

  if (parsedAsSingleJson && singleParsed && typeof singleParsed === "object" && !Array.isArray(singleParsed)) {
    const obj = singleParsed as Partial<HistoricalStateStreamReplayBundle> & Record<string, unknown>;
    if (Array.isArray(obj.frames)) {
      assert(
        Number.isSafeInteger(obj.parentBlock) && (obj.parentBlock as number) > 0,
        `State-Stream replay bundle missing valid parentBlock: ${resolved}`,
      );
      assert(
        typeof obj.parentBlockHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(obj.parentBlockHash),
        `State-Stream replay bundle missing valid parentBlockHash: ${resolved}`,
      );
      return Object.freeze({
        schema: "state-stream-replay-bundle/v1",
        parentBlock: obj.parentBlock as number,
        parentBlockHash: obj.parentBlockHash.toLowerCase(),
        ...(obj.parentTimestampSec !== undefined ? { parentTimestampSec: obj.parentTimestampSec } : {}),
        streamName: typeof obj.streamName === "string" && obj.streamName.trim() ? obj.streamName.trim() : "bombora",
        ...(obj.policy && typeof obj.policy === "object" && !Array.isArray(obj.policy)
          ? { policy: Object.freeze({ ...(obj.policy as StateStreamRecordedReplayPolicy) }) }
          : {}),
        frames: Object.freeze(obj.frames),
      });
    }
  }

  const rawLines = raw.split(/\r?\n/);
  const frames: HistoricalStateStreamFrameInput[] = [];
  let parentBlock = 0;
  let parentBlockHash = "";
  let parentTimestampSec: number | undefined;
  let streamName = "bombora";
  let recordedPolicy: StateStreamRecordedReplayPolicy | undefined;
  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx]!.trim();
    if (!line) continue;
    let parsedLine: unknown;
    try {
      parsedLine = JSON.parse(line);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`State-Stream JSONL syntax error at ${resolved}:${idx + 1}: ${msg}`);
    }
    assert(
      parsedLine && typeof parsedLine === "object" && !Array.isArray(parsedLine),
      `State-Stream JSONL line ${idx + 1} must be a JSON object: ${resolved}`,
    );
    const obj = parsedLine as Record<string, unknown>;
    if (typeof obj.parentBlock === "number" && parentBlock === 0) parentBlock = obj.parentBlock;
    if (typeof obj.parentBlockHash === "string" && !parentBlockHash) parentBlockHash = obj.parentBlockHash.toLowerCase();
    if (typeof obj.parentTimestampSec === "number" && parentTimestampSec === undefined) {
      parentTimestampSec = obj.parentTimestampSec;
    }
    if (typeof obj.streamName === "string" && obj.streamName.trim()) streamName = obj.streamName.trim();
    if (
      recordedPolicy === undefined &&
      obj.policy &&
      typeof obj.policy === "object" &&
      !Array.isArray(obj.policy)
    ) {
      recordedPolicy = Object.freeze({ ...(obj.policy as StateStreamRecordedReplayPolicy) });
    }
    if (typeof obj.seq === "number" && typeof obj.targetBlock === "number") {
      frames.push(obj as unknown as HistoricalStateStreamFrameInput);
    }
  }
  assert(
    parentBlock > 0 && /^0x[0-9a-fA-F]{64}$/.test(parentBlockHash),
    `State-Stream JSONL missing parentBlock/parentBlockHash: ${resolved}`,
  );
  return Object.freeze({
    schema: "state-stream-replay-bundle/v1",
    parentBlock,
    parentBlockHash,
    ...(parentTimestampSec !== undefined ? { parentTimestampSec } : {}),
    streamName,
    ...(recordedPolicy ? { policy: recordedPolicy } : {}),
    frames: Object.freeze(frames),
  });
}

export interface ParsedRecordedLiveStateStreamFrames {
  readonly bundles: readonly HistoricalStateStreamReplayBundle[];
  readonly bundlesByBlock: ReadonlyMap<number, readonly HistoricalStateStreamReplayBundle[]>;
  readonly stats: {
    readonly totalLines: number;
    readonly policyLines: number;
    readonly parsedFrames: number;
    readonly malformedLines: number;
    readonly skippedOutOfFilter: number;
    readonly blocksCovered: number;
    readonly streamsCovered: readonly string[];
  };
}

/**
 * Parses multi-block `state-stream-frames.jsonl` (`state-stream-frames/v1`) written by
 * `LiveStateStreamFrameRecorder` into per-`(targetBlock, streamName)` single-block
 * `HistoricalStateStreamReplayBundle` objects ready for `replayHistoricalStateStream`.
 *
 * Tolerates malformed or partially written trailing lines without throwing.
 */
export function parseRecordedLiveStateStreamFramesJsonl(
  raw: string,
  opts?: {
    readonly targetBlocks?: ReadonlySet<number>;
    readonly fromBlock?: number;
    readonly toBlock?: number;
    readonly maxFramesPerBundle?: number;
  },
): ParsedRecordedLiveStateStreamFrames {
  const lines = raw.split(/\r?\n/);
  const policiesByStream = new Map<string, StateStreamRecordedReplayPolicy>();
  interface MutableFrameEntry {
    baseFrame: HistoricalStateStreamFrameInput;
    submitted: boolean;
    readonly submissionIds: Set<string>;
  }
  interface RawBucket {
    readonly targetBlock: number;
    readonly parentBlock: number;
    readonly parentBlockHash: string;
    readonly parentTimestampSec?: number;
    readonly streamName: string;
    readonly framesBySeq: Map<number, MutableFrameEntry>;
    readonly pendingMarksBySeq: Map<number, Set<string>>;
    maxReceivedAtMs: number;
  }
  const collectSubmissionIds = (target: Set<string>, ...sources: unknown[]): void => {
    for (const src of sources) {
      if (typeof src === "string" && src.trim()) {
        target.add(src.trim());
      } else if (Array.isArray(src)) {
        for (const item of src) {
          if (typeof item === "string" && item.trim()) target.add(item.trim());
        }
      }
    }
  };
  const getOrCreateBucket = (
    targetBlock: number,
    parentBlock: number,
    hashLower: string,
    streamName: string,
    parentTimestampSec: number | undefined,
    initialReceivedAtMs: number,
  ): RawBucket => {
    const bucketKey = `${targetBlock}|${streamName}|${hashLower}`;
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        targetBlock,
        parentBlock,
        parentBlockHash: hashLower,
        ...(parentTimestampSec !== undefined ? { parentTimestampSec } : {}),
        streamName,
        framesBySeq: new Map(),
        pendingMarksBySeq: new Map(),
        maxReceivedAtMs: initialReceivedAtMs,
      };
      buckets.set(bucketKey, bucket);
    }
    return bucket;
  };
  const buckets = new Map<string, RawBucket>();
  const streamsSeen = new Set<string>();
  let totalLines = 0;
  let policyLines = 0;
  let parsedFrames = 0;
  let malformedLines = 0;
  let skippedOutOfFilter = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    totalLines++;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLines++;
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      malformedLines++;
      continue;
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.type === "policy") {
      const sName = typeof obj.streamName === "string" && obj.streamName.trim() ? obj.streamName.trim() : "bombora";
      if (obj.policy && typeof obj.policy === "object" && !Array.isArray(obj.policy)) {
        policiesByStream.set(sName, Object.freeze({ ...(obj.policy as StateStreamRecordedReplayPolicy) }));
        policyLines++;
      } else {
        malformedLines++;
      }
      continue;
    }

    if (obj.type === "frame_submitted_mark") {
      const targetBlock = obj.targetBlock;
      const parentBlock = obj.parentBlock;
      const parentBlockHash = obj.parentBlockHash;
      const seq = obj.seq;
      if (
        typeof targetBlock !== "number" ||
        !Number.isSafeInteger(targetBlock) ||
        targetBlock < 1 ||
        typeof parentBlock !== "number" ||
        parentBlock !== targetBlock - 1 ||
        typeof parentBlockHash !== "string" ||
        !/^0x[0-9a-fA-F]{64}$/.test(parentBlockHash) ||
        typeof seq !== "number" ||
        !Number.isSafeInteger(seq)
      ) {
        malformedLines++;
        continue;
      }
      if (opts?.targetBlocks && !opts.targetBlocks.has(targetBlock)) {
        skippedOutOfFilter++;
        continue;
      }
      if (opts?.fromBlock !== undefined && targetBlock < opts.fromBlock) {
        skippedOutOfFilter++;
        continue;
      }
      if (opts?.toBlock !== undefined && targetBlock > opts.toBlock) {
        skippedOutOfFilter++;
        continue;
      }
      const streamName =
        (typeof obj.streamName === "string" && obj.streamName.trim()) || "bombora";
      const hashLower = parentBlockHash.toLowerCase();
      const bucket = getOrCreateBucket(targetBlock, parentBlock, hashLower, streamName, undefined, -Infinity);
      const existingEntry = bucket.framesBySeq.get(seq);
      if (existingEntry) {
        existingEntry.submitted = true;
        collectSubmissionIds(existingEntry.submissionIds, obj.submissionId, obj.submissionIds);
      } else {
        let pendingIds = bucket.pendingMarksBySeq.get(seq);
        if (!pendingIds) {
          pendingIds = new Set();
          bucket.pendingMarksBySeq.set(seq, pendingIds);
        }
        collectSubmissionIds(pendingIds, obj.submissionId, obj.submissionIds);
      }
      streamsSeen.add(streamName);
      continue;
    }

    const frameObj =
      obj.type === "frame" && obj.frame && typeof obj.frame === "object" && !Array.isArray(obj.frame)
        ? (obj.frame as Record<string, unknown>)
        : obj;
    const targetBlock = frameObj.targetBlock;
    const seq = frameObj.seq;
    const receivedAtMs = frameObj.receivedAtMs;
    const earliestExpiresAtMs = frameObj.earliestExpiresAtMs;
    const parentBlock = obj.parentBlock;
    const parentBlockHash = obj.parentBlockHash;
    if (
      typeof targetBlock !== "number" ||
      !Number.isSafeInteger(targetBlock) ||
      targetBlock < 1 ||
      typeof parentBlock !== "number" ||
      parentBlock !== targetBlock - 1 ||
      typeof parentBlockHash !== "string" ||
      !/^0x[0-9a-fA-F]{64}$/.test(parentBlockHash) ||
      typeof seq !== "number" ||
      !Number.isSafeInteger(seq) ||
      typeof receivedAtMs !== "number" ||
      !Number.isFinite(receivedAtMs) ||
      typeof earliestExpiresAtMs !== "number" ||
      !Number.isFinite(earliestExpiresAtMs)
    ) {
      malformedLines++;
      continue;
    }
    if (opts?.targetBlocks && !opts.targetBlocks.has(targetBlock)) {
      skippedOutOfFilter++;
      continue;
    }
    if (opts?.fromBlock !== undefined && targetBlock < opts.fromBlock) {
      skippedOutOfFilter++;
      continue;
    }
    if (opts?.toBlock !== undefined && targetBlock > opts.toBlock) {
      skippedOutOfFilter++;
      continue;
    }
    const streamName =
      (typeof obj.streamName === "string" && obj.streamName.trim()) ||
      (typeof frameObj.streamName === "string" && frameObj.streamName.trim()) ||
      "bombora";
    const hashLower = parentBlockHash.toLowerCase();
    const parentTs =
      typeof obj.parentTimestampSec === "number" && Number.isSafeInteger(obj.parentTimestampSec)
        ? obj.parentTimestampSec
        : undefined;
    const bucket = getOrCreateBucket(targetBlock, parentBlock, hashLower, streamName, parentTs, receivedAtMs);
    const isSubmitted = obj.submitted === true || frameObj.submitted === true;
    const existingEntry = bucket.framesBySeq.get(seq);
    if (existingEntry) {
      if (isSubmitted) existingEntry.submitted = true;
      collectSubmissionIds(
        existingEntry.submissionIds,
        obj.submissionId,
        obj.submissionIds,
        frameObj.submissionId,
        frameObj.submissionIds,
      );
    } else {
      const submissionIds = new Set<string>();
      collectSubmissionIds(
        submissionIds,
        obj.submissionId,
        obj.submissionIds,
        frameObj.submissionId,
        frameObj.submissionIds,
      );
      const pendingMarkIds = bucket.pendingMarksBySeq.get(seq);
      if (pendingMarkIds) {
        for (const id of pendingMarkIds) submissionIds.add(id);
        bucket.pendingMarksBySeq.delete(seq);
      }
      bucket.framesBySeq.set(seq, {
        baseFrame: frameObj as unknown as HistoricalStateStreamFrameInput,
        submitted: isSubmitted || pendingMarkIds !== undefined,
        submissionIds,
      });
      parsedFrames++;
    }
    if (receivedAtMs > bucket.maxReceivedAtMs) bucket.maxReceivedAtMs = receivedAtMs;
    streamsSeen.add(streamName);
  }

  // If a reorg produced two parentBlockHashes for the same (targetBlock, streamName),
  // pick the bucket with the latest receivedAtMs (tie-break by frame count).
  const canonicalByBlockStream = new Map<string, RawBucket>();
  for (const bucket of buckets.values()) {
    if (bucket.framesBySeq.size === 0) continue;
    const key = `${bucket.targetBlock}|${bucket.streamName}`;
    const existing = canonicalByBlockStream.get(key);
    if (
      !existing ||
      bucket.maxReceivedAtMs > existing.maxReceivedAtMs ||
      (bucket.maxReceivedAtMs === existing.maxReceivedAtMs && bucket.framesBySeq.size > existing.framesBySeq.size)
    ) {
      canonicalByBlockStream.set(key, bucket);
    }
  }

  const maxPerBundle =
    opts?.maxFramesPerBundle !== undefined && Number.isSafeInteger(opts.maxFramesPerBundle) && opts.maxFramesPerBundle > 0
      ? opts.maxFramesPerBundle
      : Infinity;

  const bundles: HistoricalStateStreamReplayBundle[] = [...canonicalByBlockStream.values()]
    .sort((a, b) => a.targetBlock - b.targetBlock || a.streamName.localeCompare(b.streamName))
    .map((bucket) => {
      const materialized: HistoricalStateStreamFrameInput[] = [];
      for (const entry of bucket.framesBySeq.values()) {
        const ids = [...entry.submissionIds];
        if (entry.submitted || ids.length > 0) {
          materialized.push(
            Object.freeze({
              ...entry.baseFrame,
              ...(entry.submitted ? { submitted: true } : {}),
              ...(ids.length > 0 ? { submissionIds: Object.freeze(ids) } : {}),
            }),
          );
        } else {
          materialized.push(entry.baseFrame);
        }
      }
      const chronological = materialized.sort(
        (a, b) => a.receivedAtMs - b.receivedAtMs || a.seq - b.seq,
      );
      let retainedFrames: HistoricalStateStreamFrameInput[];
      if (!Number.isFinite(maxPerBundle) || chronological.length <= maxPerBundle) {
        retainedFrames = chronological;
      } else {
        const submittedFrames = chronological.filter((f) => f.submitted === true);
        if (submittedFrames.length >= maxPerBundle) {
          retainedFrames = submittedFrames.slice(0, maxPerBundle);
        } else {
          const remaining = maxPerBundle - submittedFrames.length;
          const nonSubmitted = chronological.filter((f) => f.submitted !== true).slice(0, remaining);
          retainedFrames = [...submittedFrames, ...nonSubmitted].sort(
            (a, b) => a.receivedAtMs - b.receivedAtMs || a.seq - b.seq,
          );
        }
      }
      const policy = policiesByStream.get(bucket.streamName);
      return Object.freeze({
        schema: "state-stream-replay-bundle/v1" as const,
        parentBlock: bucket.parentBlock,
        parentBlockHash: bucket.parentBlockHash,
        ...(bucket.parentTimestampSec !== undefined ? { parentTimestampSec: bucket.parentTimestampSec } : {}),
        streamName: bucket.streamName,
        ...(policy ? { policy } : {}),
        frames: Object.freeze(retainedFrames),
      });
    });

  const bundlesByBlock = new Map<number, HistoricalStateStreamReplayBundle[]>();
  for (const b of bundles) {
    const targetBlock = b.parentBlock + 1;
    let list = bundlesByBlock.get(targetBlock);
    if (!list) {
      list = [];
      bundlesByBlock.set(targetBlock, list);
    }
    list.push(b);
  }
  const frozenByBlock = new Map<number, readonly HistoricalStateStreamReplayBundle[]>();
  for (const [blk, list] of bundlesByBlock.entries()) {
    frozenByBlock.set(blk, Object.freeze(list));
  }

  return Object.freeze({
    bundles: Object.freeze(bundles),
    bundlesByBlock: frozenByBlock,
    stats: Object.freeze({
      totalLines,
      policyLines,
      parsedFrames,
      malformedLines,
      skippedOutOfFilter,
      blocksCovered: frozenByBlock.size,
      streamsCovered: Object.freeze([...streamsSeen].sort()),
    }),
  });
}

async function waitForRunnerIdle(runner: LatestWinsStateStreamRunner, maxSpins = 200): Promise<void> {
  for (let i = 0; i < maxSpins; i++) {
    const m = runner.metrics();
    if (!m.inFlight && !m.hasPending) return;
    await new Promise((r) => setTimeout(r, 2));
  }
}

function parseOptionalPolicyBigInt(raw: string | bigint | undefined, fallback: bigint): bigint {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return BigInt(raw.trim());
  return fallback;
}

/**
 * Deterministic historical replay of recorded State-Stream snapshots through the EXACT production
 * `LatestWinsStateStreamRunner`, `StateStreamRunnerRuntimeLike`, and `BuilderBundleExecutor` (dryRun).
 *
 * Refuses (fails closed with `replayable: false`) whenever snapshot evidence is missing or does
 * not match the warmed parent block. Restores recorded bundle policy (when present) and supports
 * natural overlapping frame coalescing/preemption via virtual event timestamps (`event-overlap`).
 */
export async function replayHistoricalStateStream(input: {
  readonly bundle: HistoricalStateStreamReplayBundle | null | undefined;
  readonly victimRuntime: StateStreamRunnerRuntimeLike;
  readonly env?: NodeJS.ProcessEnv;
  readonly defaultMinNetProfitWei?: bigint;
  readonly replayMode?: ReplayExecutionMode;
  readonly timingMode?: StateStreamReplayTimingMode;
  readonly policy?: StateStreamRecordedReplayPolicy;
  readonly diagnosticOverrides?: StateStreamRecordedReplayPolicy;
  readonly evalTimeoutMs?: number;
  readonly maxProbeEdges?: number;
  readonly slotCutoffGraceMs?: number;
  readonly minNetProfitWei?: bigint;
  readonly minBidStepBps?: number;
  readonly minBidStepWei?: bigint;
  readonly maxReplacementsPerBlock?: number;
  readonly maxSameSnapshotUpgrades?: number;
  readonly requireTrustedMetadataForWave?: boolean;
  readonly protectedAddresses?: readonly string[];
  readonly resolveEdgeForStandingGuard?: (edgeId: string) => StandingGuardEdge | undefined;
  readonly shadowLogPath?: string;
  readonly onLog?: (msg: string) => void;
}): Promise<StateStreamHistoricalReplayResult> {
  const wallStartMs = performance.now();
  const head = input.victimRuntime.currentHead();
  const baseStreamName = input.bundle?.streamName ?? "bombora";
  const parentBlock = input.bundle?.parentBlock ?? head?.number ?? 0;
  const targetBlock = parentBlock > 0 ? parentBlock + 1 : 0;
  const eventOrderingMode: StateStreamReplayTimingMode = input.timingMode ?? "event-overlap";

  const recPolicy = input.bundle?.policy;
  const callerPolicy = input.policy;
  const diagPolicy = input.replayMode === "diagnostic" ? input.diagnosticOverrides : undefined;
  const envMinNetExplicit =
    typeof input.env?.SEARCHER_BACKRUN_MIN_NET_WEI === "string" &&
    input.env.SEARCHER_BACKRUN_MIN_NET_WEI.trim().length > 0;
  const envOrDefaultMinNet =
    input.defaultMinNetProfitWei ??
    (input.env ? backrunMinimumNet(input.env) : backrunMinimumNet({}));
  const resolveSource = (
    hasDiag: boolean,
    hasRecorded: boolean,
    hasExplicit: boolean,
  ): StateStreamPolicySource =>
    hasDiag
      ? "explicit-caller"
      : hasRecorded
        ? "recorded-bundle"
        : hasExplicit
          ? "explicit-caller"
          : "production-defaults";

  const callerEvalTimeoutMs = diagPolicy?.evalTimeoutMs ?? input.evalTimeoutMs ?? callerPolicy?.evalTimeoutMs;
  const callerMaxProbeEdges = diagPolicy?.maxProbeEdges ?? input.maxProbeEdges ?? callerPolicy?.maxProbeEdges;
  const callerSlotCutoffGraceMs =
    diagPolicy?.slotCutoffGraceMs ?? input.slotCutoffGraceMs ?? callerPolicy?.slotCutoffGraceMs;
  const callerMinNetRaw =
    diagPolicy?.minNetProfitWei ??
    input.minNetProfitWei ??
    callerPolicy?.minNetProfitWei ??
    (envMinNetExplicit ? backrunMinimumNet(input.env!) : undefined);
  const callerMinBidStepBps =
    diagPolicy?.minBidStepBps ?? input.minBidStepBps ?? callerPolicy?.minBidStepBps;
  const callerMinBidStepWeiRaw =
    diagPolicy?.minBidStepWei ?? input.minBidStepWei ?? callerPolicy?.minBidStepWei;
  const callerMaxReplacements =
    diagPolicy?.maxReplacementsPerBlock ??
    input.maxReplacementsPerBlock ??
    callerPolicy?.maxReplacementsPerBlock;
  const callerMaxSameSnapshotUpgrades =
    diagPolicy?.maxSameSnapshotUpgrades ??
    input.maxSameSnapshotUpgrades ??
    callerPolicy?.maxSameSnapshotUpgrades;
  const callerRequireTrusted =
    diagPolicy?.requireTrustedMetadataForWave ??
    input.requireTrustedMetadataForWave ??
    callerPolicy?.requireTrustedMetadataForWave;

  const hasRecMinNet =
    recPolicy?.minNetProfitWei !== undefined &&
    (typeof recPolicy.minNetProfitWei === "bigint" || /^\d+$/.test(recPolicy.minNetProfitWei.trim()));
  const hasCallerMinNet =
    callerMinNetRaw !== undefined &&
    (typeof callerMinNetRaw === "bigint" || /^\d+$/.test(callerMinNetRaw.trim()));
  const hasRecMinBidStepWei =
    recPolicy?.minBidStepWei !== undefined &&
    (typeof recPolicy.minBidStepWei === "bigint" || /^\d+$/.test(recPolicy.minBidStepWei.trim()));
  const hasCallerMinBidStepWei =
    callerMinBidStepWeiRaw !== undefined &&
    (typeof callerMinBidStepWeiRaw === "bigint" || /^\d+$/.test(callerMinBidStepWeiRaw.trim()));

  const policyFieldSources: Readonly<Record<keyof StateStreamRecordedReplayPolicy, StateStreamPolicySource>> =
    Object.freeze({
      evalTimeoutMs: resolveSource(
        diagPolicy?.evalTimeoutMs !== undefined,
        recPolicy?.evalTimeoutMs !== undefined,
        callerEvalTimeoutMs !== undefined,
      ),
      maxProbeEdges: resolveSource(
        diagPolicy?.maxProbeEdges !== undefined,
        recPolicy?.maxProbeEdges !== undefined,
        callerMaxProbeEdges !== undefined,
      ),
      slotCutoffGraceMs: resolveSource(
        diagPolicy?.slotCutoffGraceMs !== undefined,
        recPolicy?.slotCutoffGraceMs !== undefined,
        callerSlotCutoffGraceMs !== undefined,
      ),
      minNetProfitWei: resolveSource(
        diagPolicy?.minNetProfitWei !== undefined,
        hasRecMinNet,
        hasCallerMinNet,
      ),
      minBidStepBps: resolveSource(
        diagPolicy?.minBidStepBps !== undefined,
        recPolicy?.minBidStepBps !== undefined,
        callerMinBidStepBps !== undefined,
      ),
      minBidStepWei: resolveSource(
        diagPolicy?.minBidStepWei !== undefined,
        hasRecMinBidStepWei,
        hasCallerMinBidStepWei,
      ),
      maxReplacementsPerBlock: resolveSource(
        diagPolicy?.maxReplacementsPerBlock !== undefined,
        recPolicy?.maxReplacementsPerBlock !== undefined,
        callerMaxReplacements !== undefined,
      ),
      maxSameSnapshotUpgrades: resolveSource(
        diagPolicy?.maxSameSnapshotUpgrades !== undefined,
        recPolicy?.maxSameSnapshotUpgrades !== undefined,
        callerMaxSameSnapshotUpgrades !== undefined,
      ),
      requireTrustedMetadataForWave: resolveSource(
        diagPolicy?.requireTrustedMetadataForWave !== undefined,
        recPolicy?.requireTrustedMetadataForWave !== undefined,
        callerRequireTrusted !== undefined,
      ),
    });

  const hasRecordedPolicy = Object.values(policyFieldSources).some((s) => s === "recorded-bundle");
  const hasExplicitCallerPolicy = Object.values(policyFieldSources).some((s) => s === "explicit-caller");
  const evalTimeoutMs =
    diagPolicy?.evalTimeoutMs ?? recPolicy?.evalTimeoutMs ?? callerEvalTimeoutMs ?? DEFAULT_STATE_STREAM_EVAL_TIMEOUT_MS;
  const maxProbeEdges =
    diagPolicy?.maxProbeEdges ?? recPolicy?.maxProbeEdges ?? callerMaxProbeEdges ?? DEFAULT_STATE_STREAM_MAX_PROBE_EDGES;
  const slotCutoffGraceMs =
    diagPolicy?.slotCutoffGraceMs ??
    recPolicy?.slotCutoffGraceMs ??
    callerSlotCutoffGraceMs ??
    DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS;
  const minNetProfitWei = parseOptionalPolicyBigInt(
    diagPolicy?.minNetProfitWei ?? recPolicy?.minNetProfitWei,
    parseOptionalPolicyBigInt(callerMinNetRaw, envOrDefaultMinNet),
  );
  const minBidStepBps = diagPolicy?.minBidStepBps ?? recPolicy?.minBidStepBps ?? callerMinBidStepBps ?? 500;
  const minBidStepWei = parseOptionalPolicyBigInt(
    diagPolicy?.minBidStepWei ?? recPolicy?.minBidStepWei,
    parseOptionalPolicyBigInt(callerMinBidStepWeiRaw, 5_000_000_000_000n),
  );
  const maxReplacementsPerBlock =
    diagPolicy?.maxReplacementsPerBlock ?? recPolicy?.maxReplacementsPerBlock ?? callerMaxReplacements ?? 24;
  const maxSameSnapshotUpgrades =
    diagPolicy?.maxSameSnapshotUpgrades ?? recPolicy?.maxSameSnapshotUpgrades ?? callerMaxSameSnapshotUpgrades ?? 1;
  const requireTrustedMetadata =
    diagPolicy?.requireTrustedMetadataForWave ??
    recPolicy?.requireTrustedMetadataForWave ??
    callerRequireTrusted ??
    (input.replayMode === "production");

  const effectivePolicy: StateStreamEffectiveReplayPolicy = Object.freeze({
    policySource: hasRecordedPolicy
      ? "recorded-bundle"
      : hasExplicitCallerPolicy
        ? "explicit-caller"
        : "production-defaults",
    policyFieldSources,
    evalTimeoutMs,
    maxProbeEdges,
    slotCutoffGraceMs,
    minNetProfitWei: minNetProfitWei.toString(),
    minBidStepBps,
    minBidStepWei: minBidStepWei.toString(),
    maxReplacementsPerBlock,
    maxSameSnapshotUpgrades,
    requireTrustedMetadataForWave: requireTrustedMetadata,
  });
  const scope = Object.freeze({
    singleBlockTargetOnly: true as const,
    targetBlockSpan: 1 as const,
  });

  const emptyRefusal = (reason: string): StateStreamHistoricalReplayResult =>
    Object.freeze({
      schema: "state-stream-historical-replay-summary/v1",
      replayable: false,
      refusalReason: reason,
      streamName: baseStreamName,
      parentBlock,
      targetBlock,
      framesInput: input.bundle?.frames.length ?? 0,
      framesEvaluated: 0,
      withdrawnFrameCount: 0,
      overlappingFramesEnqueued: 0,
      eventOrderingMode,
      effectivePolicy,
      scope,
      wavesDispatched: 0,
      wavesDropped: [],
      waveDispositions: [],
      waves: [],
      reports: [],
      bestGrossWei: "0",
      bestNetWei: "0",
      bestBidWei: "0",
      bestGasUsed: "0",
      bestLoweredMode: null,
      loweredWaveCount: 0,
      maxWaveEvalMs: 0,
      virtualEventTimeRange: Object.freeze({ firstReceivedAtMs: null, lastEventAtMs: null }),
      wallElapsedMs: Math.round(performance.now() - wallStartMs),
      runnerMetrics: {},
    });

  if (!input.bundle || !Array.isArray(input.bundle.frames) || input.bundle.frames.length === 0) {
    return emptyRefusal("missing_state_stream_snapshots");
  }
  if (!head) {
    return emptyRefusal("runtime_head_unavailable");
  }
  if (
    head.number !== input.bundle.parentBlock ||
    head.hash.toLowerCase() !== input.bundle.parentBlockHash.toLowerCase()
  ) {
    return emptyRefusal(
      `parent_block_mismatch(expected=${input.bundle.parentBlock}:${input.bundle.parentBlockHash.slice(0, 10)},actual=${head.number}:${head.hash.slice(0, 10)})`,
    );
  }

  const firstReceivedAtMs = input.bundle.frames[0]!.receivedAtMs;
  let virtualNowMs = firstReceivedAtMs;
  const latestVenueDigests = new Map<string, { readonly digest: string; readonly expiresAtMs: number }>();
  let latestActiveSeq = -1;
  let latestWithdrawn = false;

  const wavesDropped: Array<{ readonly seq: number; readonly reason: string }> = [];
  const waveDispositions: StateStreamWaveDispositionEvent[] = [];
  const waves: StateStreamHistoricalWaveRecord[] = [];
  const reports: Array<{
    readonly seq: number;
    readonly outcome: BackrunEvaluationReport["outcome"];
    readonly overlayCandidates: number;
    readonly probedEdges: number;
    readonly bestGrossWeth: string;
  }> = [];

  const isTitanEuStream = baseStreamName === "titan-eu" || baseStreamName.startsWith("titan-eu-");
  const builderExecutor = new BuilderBundleExecutor({
    bundleMode: "state-stream-atomic",
    builders: resolveStreamBuilderEndpoints(undefined, isTitanEuStream),
    dryRun: true,
    allowLiveSubmission: false,
    allowOurTxRevert: false,
    minNetProfitWei,
    stateStreamMinBidStepBps: minBidStepBps,
    stateStreamMinBidStepWei: minBidStepWei,
    stateStreamMaxReplacementsPerBlock: maxReplacementsPerBlock,
    stateStreamMaxSameSnapshotUpgrades: maxSameSnapshotUpgrades,
    ...(input.shadowLogPath ? { shadowLogPath: input.shadowLogPath } : {}),
    resolveEdgeForStandingGuard:
      input.resolveEdgeForStandingGuard ?? (() => ({ leavesStandingPosition: false })),
    getCurrentHead: () => input.victimRuntime.currentHead(),
    onWaveDisposition: (ev) => {
      waveDispositions.push(ev);
    },
    onLog: (_lvl, msg) => input.onLog?.(msg),
  });

  const checkQuoteSourceValid = (
    snap: BuilderStateStreamSnapshot,
    _edgeIds?: readonly string[],
    nowWall = virtualNowMs,
    owners?: ReadonlySet<string>,
  ): string | null => {
    if (latestWithdrawn || latestVenueDigests.size === 0) return "quote_withdrawn";
    if (nowWall >= snap.earliestExpiresAtMs) return "quote_expired";
    if (owners && owners.size > 0 && snap.venueInputDigests) {
      for (const vk of owners) {
        const expected = snap.venueInputDigests[vk];
        const live = latestVenueDigests.get(vk);
        if (!live) return "quote_withdrawn";
        if (nowWall >= live.expiresAtMs) return "quote_expired";
        if (expected !== undefined && live.digest !== expected) return "quote_superseded";
      }
    } else if (snap.venueInputDigests) {
      for (const [vk, expected] of Object.entries(snap.venueInputDigests)) {
        const live = latestVenueDigests.get(vk);
        if (!live) return "quote_withdrawn";
        if (nowWall >= live.expiresAtMs) return "quote_expired";
        if (live.digest !== expected && latestActiveSeq > snap.seq) return "quote_superseded";
      }
    }
    return null;
  };

  let bestGrossWei = 0n;
  let bestNetWei = 0n;
  let bestBidWei = 0n;
  let bestGasUsed = 0n;
  let bestLoweredMode: string | null = null;
  let hasBestWave = false;
  let loweredWaveCount = 0;
  let maxWaveEvalMs = 0;

  const runner = new LatestWinsStateStreamRunner({
    victimRuntime: input.victimRuntime,
    evalTimeoutMs,
    maxProbeEdges,
    slotCutoffGraceMs,
    nowMs: () => virtualNowMs,
    requireTrustedMetadataForWave: requireTrustedMetadata,
    checkQuoteSourceValid,
    onWaveDropped: (_wave, snap, reason) => {
      wavesDropped.push({ seq: snap.seq, reason });
    },
    onWave: async (wave: BackrunEvaluatedWave, ctx) => {
      if (wave.expectedGrossProfitWeth > bestGrossWei) bestGrossWei = wave.expectedGrossProfitWeth;
      if (wave.expectedNetProfitWei > bestNetWei) bestNetWei = wave.expectedNetProfitWei;
      const loweredMode = typeof wave.loweredMode === "string" && wave.loweredMode.length > 0 ? wave.loweredMode : null;
      if (loweredMode !== null) loweredWaveCount++;
      if (typeof wave.evalMs === "number" && Number.isFinite(wave.evalMs) && wave.evalMs > maxWaveEvalMs) {
        maxWaveEvalMs = Math.round(wave.evalMs * 10) / 10;
      }
      if (
        !hasBestWave ||
        wave.coinbaseBidWei > bestBidWei ||
        (wave.coinbaseBidWei === bestBidWei &&
          ((loweredMode !== null && bestLoweredMode === null) ||
            (wave.gasUsed > 0n && (bestGasUsed === 0n || wave.gasUsed < bestGasUsed))))
      ) {
        hasBestWave = true;
        bestBidWei = wave.coinbaseBidWei;
        bestGasUsed = wave.gasUsed;
        bestLoweredMode = loweredMode;
      }
      waves.push({
        seq: ctx.snapshot.seq,
        wave: wave.wave,
        targetBlock: wave.targetBlock,
        grossProfitWei: wave.expectedGrossProfitWeth.toString(),
        coinbaseBidWei: wave.coinbaseBidWei.toString(),
        netProfitWei: wave.expectedNetProfitWei.toString(),
        gasUsed: wave.gasUsed.toString(),
        paymentMode: wave.bribeMode ?? "coinbase-transfer",
        edgeIds: wave.edgeIds,
        loweredMode,
        loweredSavedGas: wave.loweredSavedGas !== undefined ? wave.loweredSavedGas.toString() : null,
        evalMs: typeof wave.evalMs === "number" && Number.isFinite(wave.evalMs) ? Math.round(wave.evalMs * 10) / 10 : 0,
        profitToken: wave.profitToken ?? null,
      });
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
      await builderExecutor.enqueueStateStreamWave(wave, {
        streamName: ctx.snapshot.streamName,
        connectionEpoch: ctx.snapshot.connectionEpoch,
        snapshotSeq: ctx.snapshot.seq,
        earliestExpiresAtMs: ctx.snapshot.earliestExpiresAtMs,
        ...(pinnedVenueDigests ? { pinnedVenueDigests: Object.freeze(pinnedVenueDigests) } : {}),
        ...(currentVenueDigests ? { currentVenueDigests } : {}),
        dequeueGuard: () => ctx.checkStillValid(),
      });
    },
    onReport: (snap, report) => {
      reports.push({
        seq: snap.seq,
        outcome: report.outcome,
        overlayCandidates: report.overlayCandidatesCount ?? 0,
        probedEdges: report.probedEdgesCount ?? 0,
        bestGrossWeth: (report.diagnostics?.bestGrossWeth ?? 0n).toString(),
      });
    },
    onLog: input.onLog,
  });

  let withdrawnFrameCount = 0;
  let overlappingFramesEnqueued = 0;
  let evalBusyUntilVirtualMs = firstReceivedAtMs;
  try {
    const allFrames = input.bundle.frames;
    for (let idx = 0; idx < allFrames.length; idx++) {
      const rawFrame = allFrames[idx]!;
      const snap = normalizeHistoricalStateStreamSnapshot(rawFrame, {
        streamName: baseStreamName,
        protectedAddresses: input.protectedAddresses,
      });

      const overlapsInFlight =
        eventOrderingMode === "event-overlap" &&
        rawFrame.waitForDrain !== true &&
        snap.receivedAtMs < evalBusyUntilVirtualMs;
      if (overlapsInFlight) {
        overlappingFramesEnqueued++;
      }

      virtualNowMs = Math.max(virtualNowMs, snap.receivedAtMs);
      latestActiveSeq = snap.seq;

      if (snap.activeVenueCount === 0 || snap.slotCount === 0) {
        withdrawnFrameCount++;
        latestWithdrawn = true;
        latestVenueDigests.clear();
        await builderExecutor.invalidateActiveStateStreamBundleIfNeeded(() => "quote_withdrawn");
      } else {
        latestWithdrawn = false;
        latestVenueDigests.clear();
        for (const v of snap.venues) {
          latestVenueDigests.set(v.venueKey, { digest: v.inputDigest, expiresAtMs: v.expiresAtMs });
        }
        await builderExecutor.invalidateActiveStateStreamBundleIfNeeded((active) => {
          if (active.connectionEpoch !== undefined && snap.connectionEpoch > active.connectionEpoch) {
            return "stale_connection_epoch";
          }
          if (snap.targetBlock !== null && snap.targetBlock !== active.targetBlock) {
            return "stale_target_block";
          }
          if (active.pinnedVenueDigests) {
            const curDigests = snap.venueInputDigests ?? {};
            for (const vk of Object.keys(active.pinnedVenueDigests)) {
              if (curDigests[vk] === undefined) return "quote_withdrawn";
            }
          }
          return null;
        });
      }

      const simAdvanceMs =
        rawFrame.simulatedEvalAdvanceMs && rawFrame.simulatedEvalAdvanceMs > 0
          ? rawFrame.simulatedEvalAdvanceMs
          : 0;
      const frameEndVirtualMs = snap.receivedAtMs + simAdvanceMs;
      if (frameEndVirtualMs > evalBusyUntilVirtualMs) {
        evalBusyUntilVirtualMs = frameEndVirtualMs;
      }

      runner.enqueue(snap);

      const nextFrame = allFrames[idx + 1];
      const nextOverlapsCurrent =
        nextFrame !== undefined &&
        eventOrderingMode === "event-overlap" &&
        rawFrame.waitForDrain !== true &&
        nextFrame.waitForDrain !== true &&
        nextFrame.receivedAtMs < evalBusyUntilVirtualMs;

      if (rawFrame.waitForDrain === false || nextOverlapsCurrent) {
        // Keep virtual clock anchored to arrival order so the next overlapping frame
        // genuinely exercises Latest-Wins coalescing & preemption!
        continue;
      }

      if (simAdvanceMs > 0) {
        virtualNowMs = Math.max(virtualNowMs, frameEndVirtualMs);
      }
      await waitForRunnerIdle(runner, Math.max(200, Math.ceil((evalTimeoutMs + 1500) / 2)));
    }
    if (evalBusyUntilVirtualMs > virtualNowMs) {
      virtualNowMs = evalBusyUntilVirtualMs;
    }
    await waitForRunnerIdle(runner, Math.max(200, Math.ceil((evalTimeoutMs + 1500) / 2)));
    await builderExecutor.flushDeliveries();
  } finally {
    runner.stop();
    builderExecutor.close();
  }

  return Object.freeze({
    schema: "state-stream-historical-replay-summary/v1",
    replayable: true,
    refusalReason: null,
    streamName: baseStreamName,
    parentBlock,
    targetBlock,
    framesInput: input.bundle.frames.length,
    framesEvaluated: runner.evaluatedCount,
    withdrawnFrameCount,
    overlappingFramesEnqueued,
    eventOrderingMode,
    effectivePolicy,
    scope,
    wavesDispatched: runner.wavesDispatched,
    wavesDropped: Object.freeze(wavesDropped),
    waveDispositions: Object.freeze(waveDispositions),
    waves: Object.freeze(waves),
    reports: Object.freeze(reports),
    bestGrossWei: bestGrossWei.toString(),
    bestNetWei: bestNetWei.toString(),
    bestBidWei: bestBidWei.toString(),
    bestGasUsed: bestGasUsed.toString(),
    bestLoweredMode,
    loweredWaveCount,
    maxWaveEvalMs,
    virtualEventTimeRange: Object.freeze({
      firstReceivedAtMs,
      lastEventAtMs: virtualNowMs,
    }),
    wallElapsedMs: Math.round(performance.now() - wallStartMs),
    runnerMetrics: runner.metrics(),
  });
}
