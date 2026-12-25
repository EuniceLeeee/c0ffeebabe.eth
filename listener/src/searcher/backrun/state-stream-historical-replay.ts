import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  DEFAULT_BOMBORA_FEE_RECIPIENT,
  DEFAULT_BUILDER_STATE_STREAM_URL,
  DEFAULT_STATE_STREAM_VENUE_TTL_MS,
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
  DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
  DEFAULT_STATE_STREAM_EVAL_TIMEOUT_MS,
  DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES,
  DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK,
  DEFAULT_STATE_STREAM_MAX_PROBE_EDGES,
  DEFAULT_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK,
  DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS,
  DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES,
  LIVE_STATE_STREAM_FRAMES_SCHEMA,
  resolveEndpointFeeRecipientSpec,
  serializeBackrunRecordingFacts,
  stateStreamFrameSegmentPath,
  wireNativeStateStreamCallbacks,
  type LiveStateStreamFrameRecorderMetrics,
  type RecordedAmountExecutionStatus,
  type RecordedCompilationMetrics,
  type RecordedCycleAmountFact,
  type RecordedCycleExecutionFact,
  type RecordedEnumCandidateFact,
  type RecordedEnumTableEdgeFact,
  type RecordedEvaluationFacts,
  type RecordedR2QuoteFact,
  type StateStreamFrameBusinessKey,
  type StateStreamFrameLifecycleOutcome,
  type StateStreamFrameRecorderPolicy,
  type StateStreamRecordingGapReason,
  type StateStreamRecordingGapRecord,
  type StateStreamRunnerRuntimeLike,
} from "../runtime/builder-state-stream-trigger.js";
import {
  BuilderBundleExecutor,
  resolveStreamBuilderEndpoints,
  type StateStreamWaveDispositionEvent,
} from "../execution/builder-bundle-channel.js";
import { isMultiCyclePackingEnabled } from "../execution/disjoint-cycle-packer.js";
import { backrunMinimumNet } from "../execution/execution-core.js";
import type { BackrunVictimRuntime } from "../runtime/backrun-victim-runtime.js";
import type { ReplayExecutionMode } from "../runtime/runtime-environment.js";
import {
  createNativeStateStreamRuntime,
  getConfiguredRustRevmStateBridge,
  replayBlockFramesBinNative,
  replayRecordedJsonlSegmentsNative,
  type NativeStateStreamRuntimeHandle,
} from "../simulator/rust-revm-state-bridge.js";
import {
  REBASED_WALL_1X_MAX_GAP_MS,
  type StateStreamRuntimeConfigV15,
} from "../simulator/state-stream-contracts.js";
import type { StandingGuardEdge } from "../standing-guard.js";
import type { BackrunEvaluatedWave, BackrunEvaluationReport } from "./victim-evaluator.js";

export {
  DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES,
  DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK,
  DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES,
  LIVE_STATE_STREAM_FRAMES_SCHEMA,
  serializeBackrunRecordingFacts,
  stateStreamFrameSegmentPath,
  type LiveStateStreamFrameRecorderMetrics,
  type RecordedAmountExecutionStatus,
  type RecordedCompilationMetrics,
  type RecordedCycleAmountFact,
  type RecordedCycleExecutionFact,
  type RecordedEnumCandidateFact,
  type RecordedEnumTableEdgeFact,
  type RecordedEvaluationFacts,
  type RecordedR2QuoteFact,
  type StateStreamFrameBusinessKey,
  type StateStreamFrameLifecycleOutcome,
  type StateStreamFrameRecorderPolicy,
  type StateStreamRecordingGapReason,
  type StateStreamRecordingGapRecord,
};

/** Combined read ceiling covering the 32 MiB sampled pool + 64 MiB submitted pool + 4 MiB policy/mark headroom. */
export const DEFAULT_STATE_STREAM_FRAMES_READ_MAX_BYTES =
  DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES +
  DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES +
  4 * 1024 * 1024;

export interface RecordedFrameLifecycleEvent {
  readonly runId?: string;
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly seq: number;
  readonly targetBlock?: number | null;
  readonly parentBlock?: number | null;
  readonly parentBlockHash?: string | null;
  readonly lifecycleOutcome: StateStreamFrameLifecycleOutcome;
  readonly recordedAtMs?: number;
  readonly receivedAtMs?: number;
  readonly reason?: string;
  readonly evalOutcome?: string;
  readonly evalMs?: number;
  readonly preemptedBySeq?: number;
  readonly coalescedBySeq?: number;
  readonly submissionId?: string;
  readonly signalId?: string;
  readonly wave?: number;
  readonly revision?: number | null;
  readonly disposition?: string;
  readonly winningWave?: Record<string, unknown> | null;
  readonly r2WitnessFunnel?: Record<string, unknown>;
  readonly enumBreakdown?: Record<string, unknown>;
  readonly recordingFacts?: RecordedEvaluationFacts;
  readonly builderResponse?: Record<string, unknown>;
}

export interface RecordedUnparentedFrame {
  readonly runId?: string;
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly seq: number;
  readonly targetBlock: number | null;
  readonly parentBlock: null;
  readonly parentBlockHash: null;
  readonly observedHeadBlock?: number;
  readonly observedHeadHash?: string;
  readonly unparentedReason: string;
  readonly frame: HistoricalStateStreamFrameInput;
}

export interface RecordedFrameKeepaliveEvent {
  readonly runId?: string;
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly targetBlock: number | null;
  readonly targetSlot: number | null;
  readonly receivedAtMs: number;
  readonly earliestExpiresAtMs: number;
  readonly venueExpiresAtMs?: Readonly<Record<string, number>>;
  readonly stateDiffDigest?: string;
  readonly venueInputDigests?: Readonly<Record<string, string>>;
}

export interface RecordedStreamConnectivityEvent {
  readonly runId?: string;
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly connected: boolean;
  readonly reason: string;
  readonly receivedAtMs: number;
  readonly targetBlock?: number | null;
  readonly targetSlot?: number | null;
}

export type StateStreamRecordingCompletenessStatus = "complete" | "incomplete_unknown";

export interface StateStreamReplayReconciliation {
  readonly expectedIngressKeys?: number;
  readonly readbackUniqueFrameKeys: number;
  readonly duplicateFrameKeysSkipped: number;
  readonly missingKeys: readonly string[];
  readonly missingLifecycleKeys: readonly string[];
  readonly missingLifecycleKeysCount: number;
  readonly unparentedFrames: number;
  readonly lifecycleEvents: number;
  readonly notRunAmountCount: number;
  readonly unknownAmountCount: number;
  readonly okAmountCount: number;
  readonly revertAmountCount: number;
  readonly completenessStatus: StateStreamRecordingCompletenessStatus;
  readonly incompleteRangesCount: number;
  readonly totalGapLostRecords: number;
}

export interface HistoricalStateStreamFrameInput {
  readonly runId?: string;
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
  readonly lifecycleOutcomes?: readonly RecordedFrameLifecycleEvent[];
  readonly evaluationFacts?: RecordedEvaluationFacts;
  readonly evalOutcome?: string;
  readonly r2WitnessFunnel?: Record<string, unknown>;
  readonly enumBreakdown?: Record<string, unknown>;
  readonly unparentedReason?: string;
  readonly simulatedEvalAdvanceMs?: number;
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

export type StateStreamReplayTimingMode = "wall-1x" | "wall-clock-1x" | "event-overlap" | "sequential";

export interface HistoricalStateStreamReplayBundle {
  readonly schema: "state-stream-replay-bundle/v1";
  readonly parentBlock: number;
  readonly parentBlockHash: string;
  readonly parentTimestampSec?: number;
  readonly streamName: string;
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
 * Normalizes a recorded historical state-stream frame into a canonical `BuilderStateStreamSnapshot`.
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
    Object.freeze(Object.fromEntries(venues.map((v) => [v.venueKey, v.inputDigest])));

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
    if (obj.type === "frame" && obj.frame && typeof obj.frame === "object" && !Array.isArray(obj.frame)) {
      const fObj = obj.frame as Record<string, unknown>;
      if (typeof fObj.seq === "number" && typeof fObj.targetBlock === "number") {
        frames.push(fObj as unknown as HistoricalStateStreamFrameInput);
      }
    } else if (typeof obj.seq === "number" && typeof obj.targetBlock === "number") {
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

export interface RecorderCloseMarker {
  readonly runId?: string;
  readonly finalSegmentIndex: number;
  readonly recordedFrames: number;
  readonly recordedUnparentedFrames: number;
  readonly recordedSubmittedFrames: number;
  readonly recordedSubmittedMarks: number;
  readonly recordedLifecycleEvents: number;
  readonly writeErrors: number;
  readonly queueDropped: number;
  readonly clean: boolean;
  readonly closedAtMs?: number;
}

export interface ParsedRecordedLiveStateStreamFrames {
  readonly bundles: readonly HistoricalStateStreamReplayBundle[];
  readonly bundlesByBlock: ReadonlyMap<number, readonly HistoricalStateStreamReplayBundle[]>;
  readonly unparentedFrames: readonly RecordedUnparentedFrame[];
  readonly lifecycleByKey: ReadonlyMap<string, readonly RecordedFrameLifecycleEvent[]>;
  readonly keepaliveEvents?: readonly RecordedFrameKeepaliveEvent[];
  readonly connectivityEvents?: readonly RecordedStreamConnectivityEvent[];
  readonly missingLifecycleKeys: readonly string[];
  readonly closeMarker?: RecorderCloseMarker;
  readonly recordingGaps: readonly StateStreamRecordingGapRecord[];
  readonly incompleteRanges: readonly StateStreamRecordingGapRecord[];
  readonly hasIncompleteData: boolean;
  readonly completenessStatus: StateStreamRecordingCompletenessStatus;
  readonly truncated: boolean;
  readonly segmentFilesRead?: readonly string[];
  readonly stats: {
    readonly totalLines: number;
    readonly policyLines: number;
    readonly parsedFrames: number;
    readonly unparentedFrames: number;
    readonly lifecycleLines: number;
    readonly keepaliveLines?: number;
    readonly connectivityLines?: number;
    readonly gapMarkerLines: number;
    readonly malformedLines: number;
    readonly truncatedTailLines: number;
    readonly duplicateFramesSkipped: number;
    readonly missingLifecycleFrames: number;
    readonly skippedOutOfFilter: number;
    readonly blocksCovered: number;
    readonly streamsCovered: readonly string[];
  };
}

export interface ParseRecordedLiveStateStreamFramesOptions {
  readonly targetBlocks?: ReadonlySet<number>;
  readonly fromBlock?: number;
  readonly toBlock?: number;
  readonly maxFramesPerBundle?: number;
  readonly maxBytes?: number;
  readonly requireCloseMarker?: boolean;
  readonly requireLifecycleCoverage?: boolean;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface IndexedStateStreamSegmentFile {
  readonly index: number;
  readonly path: string;
}

/**
 * Discovers `state-stream-frames.jsonl` (segment 0) and all rotated sibling segments
 * (`state-stream-frames.0001.jsonl`, `state-stream-frames.0002.jsonl`, ...) with their
 * exact numeric segment indices in ascending order.
 */
export function listStateStreamFrameSegmentsWithIndices(
  basePath: string,
): readonly IndexedStateStreamSegmentFile[] {
  const resolved = resolve(basePath);
  const dir = dirname(resolved);
  const baseName = basename(resolved);
  if (!existsSync(dir)) return Object.freeze([]);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return Object.freeze([]);
  }
  const hasJsonl = baseName.endsWith(".jsonl");
  const stem = hasJsonl ? baseName.slice(0, -6) : baseName;
  const segRe = hasJsonl
    ? new RegExp(`^${escapeRegExp(stem)}\\.(\\d{4,})\\.jsonl$`)
    : new RegExp(`^${escapeRegExp(baseName)}\\.(\\d{4,})$`);

  const found: IndexedStateStreamSegmentFile[] = [];
  for (const name of entries) {
    let index = -1;
    if (name === baseName) {
      index = 0;
    } else {
      const m = segRe.exec(name);
      if (!m) continue;
      const parsed = Number.parseInt(m[1]!, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 1) continue;
      index = parsed;
    }
    const full = join(dir, name);
    try {
      const st = lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
    } catch {
      continue;
    }
    found.push(Object.freeze({ index, path: full }));
  }
  found.sort((a, b) => a.index - b.index || a.path.localeCompare(b.path));
  return Object.freeze(found);
}

/**
 * Discovers `state-stream-frames.jsonl` (segment 0) and all rotated sibling segments
 * (`state-stream-frames.0001.jsonl`, `state-stream-frames.0002.jsonl`, ...) in numeric order.
 */
export function listStateStreamFrameSegmentFiles(basePath: string): readonly string[] {
  return Object.freeze(listStateStreamFrameSegmentsWithIndices(basePath).map((f) => f.path));
}

function inferSegmentIndexFromPath(segPath: string, fallbackIndex: number): number {
  const name = basename(segPath);
  const m = /\.(\d{4,})(?:\.jsonl)?$/.exec(name);
  if (m) {
    const parsed = Number.parseInt(m[1]!, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed;
  }
  return fallbackIndex;
}

function normalizeConnectionEpoch(raw: unknown): number {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : 1;
}

function makeFrameBusinessKeyString(streamName: string, connectionEpoch: number, seq: number): string {
  return `${streamName}|${connectionEpoch}|${seq}`;
}

function makeBucketFrameKey(connectionEpoch: number, seq: number): string {
  return `${connectionEpoch}|${seq}`;
}

function parseBusinessKeyObj(raw: unknown): StateStreamFrameBusinessKey | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.streamName !== "string" || typeof o.seq !== "number" || !Number.isSafeInteger(o.seq)) {
    return undefined;
  }
  return Object.freeze({
    ...(typeof o.runId === "string" && o.runId ? { runId: o.runId } : {}),
    streamName: o.streamName,
    connectionEpoch: normalizeConnectionEpoch(o.connectionEpoch),
    seq: o.seq,
    ...(typeof o.targetBlock === "number" || o.targetBlock === null
      ? { targetBlock: o.targetBlock as number | null }
      : {}),
  });
}

function sanitizeParsedEvaluationFacts(raw: unknown): RecordedEvaluationFacts | undefined {
  return serializeBackrunRecordingFacts(raw);
}

interface MutableFrameEntry {
  runId?: string;
  baseFrame: HistoricalStateStreamFrameInput;
  connectionEpoch: number;
  submitted: boolean;
  readonly submissionIds: Set<string>;
}

interface RawBucket {
  readonly targetBlock: number;
  readonly parentBlock: number;
  readonly parentBlockHash: string;
  readonly parentTimestampSec?: number;
  readonly streamName: string;
  readonly framesByKey: Map<string, MutableFrameEntry>;
  readonly pendingMarksByKey: Map<string, Set<string>>;
  maxReceivedAtMs: number;
}

/**
 * Streaming, bounded-memory parser for `state-stream-frames/v1` JSONL segments (`G6`, `G9`, `C06`).
 * Handles ALL record types (`policy`, `stream_connectivity`, `frame_keepalive`, `frame`,
 * `frame_lifecycle`, `frame_submitted_mark`, `recording_gap`, `recorder_close`) without false
 * fallthrough errors or missing-segment blind spots.
 */
export class StateStreamFramesStreamParser {
  private readonly opts: ParseRecordedLiveStateStreamFramesOptions;
  private readonly policiesByStream = new Map<string, StateStreamRecordedReplayPolicy>();
  private readonly buckets = new Map<string, RawBucket>();
  private readonly unparentedByKey = new Map<string, RecordedUnparentedFrame>();
  private readonly lifecycleByKey = new Map<string, RecordedFrameLifecycleEvent[]>();
  private readonly keepaliveEvents: RecordedFrameKeepaliveEvent[] = [];
  private readonly connectivityEvents: RecordedStreamConnectivityEvent[] = [];
  private readonly recordingGaps: StateStreamRecordingGapRecord[] = [];
  private readonly streamsSeen = new Set<string>();
  private readonly segmentFilesRead: string[] = [];

  private totalLines = 0;
  private policyLines = 0;
  private parsedFrames = 0;
  private lifecycleLines = 0;
  private keepaliveLines = 0;
  private connectivityLines = 0;
  private gapMarkerLines = 0;
  private malformedLines = 0;
  private truncatedTailLines = 0;
  private duplicateFramesSkipped = 0;
  private skippedOutOfFilter = 0;
  private truncated = false;
  private sawV2FrameEnvelope = false;
  private maxObservedSegmentIndex = -1;
  private closeMarker: RecorderCloseMarker | undefined;

  private lastLineWasMalformedGapIdx = -1;
  private lastValidKeyInSegment: StateStreamFrameBusinessKey | undefined;
  private activeSegmentMeta: { readonly segmentPath?: string; readonly segmentIndex?: number } = {};
  private activeCarryParts: Buffer[] = [];
  private activeCarryBytes = 0;

  constructor(opts: ParseRecordedLiveStateStreamFramesOptions = {}) {
    this.opts = opts;
  }

  checkSegmentContinuity(segments: ReadonlyArray<{ readonly index: number; readonly path?: string }>): void {
    if (segments.length === 0) return;
    const sorted = [...segments].sort((a, b) => a.index - b.index);
    let expected = 0;
    for (const seg of sorted) {
      if (seg.index > expected) {
        for (let missingIdx = expected; missingIdx < seg.index; missingIdx++) {
          this.recordingGaps.push(
            Object.freeze({
              reason: "missing_segment",
              segmentIndex: missingIdx,
              ...(seg.path ? { segmentPath: seg.path } : {}),
              lostCount: 1,
              timestampMs: Date.now(),
              errorMessage: `missing rotated segment index ${missingIdx} before segment ${seg.index}`,
            }),
          );
        }
      }
      if (seg.index > this.maxObservedSegmentIndex) {
        this.maxObservedSegmentIndex = seg.index;
      }
      expected = Math.max(expected, seg.index + 1);
    }
  }

  beginSegment(meta: { readonly segmentPath?: string; readonly segmentIndex?: number } = {}): void {
    this.activeSegmentMeta = meta;
    this.activeCarryParts = [];
    this.activeCarryBytes = 0;
    this.lastLineWasMalformedGapIdx = -1;
    this.lastValidKeyInSegment = undefined;
    if (meta.segmentPath) {
      this.segmentFilesRead.push(meta.segmentPath);
    }
    if (meta.segmentIndex !== undefined && meta.segmentIndex > this.maxObservedSegmentIndex) {
      this.maxObservedSegmentIndex = meta.segmentIndex;
    }
  }

  feedBufferChunk(
    chunk: Buffer,
    maxBytesRemaining = Number.POSITIVE_INFINITY,
  ): { readonly bytesConsumed: number; readonly truncated: boolean } {
    if (chunk.length === 0) return { bytesConsumed: 0, truncated: false };
    let truncated = false;
    let slice = chunk;
    if (Number.isFinite(maxBytesRemaining) && chunk.length > maxBytesRemaining) {
      slice = chunk.subarray(0, Math.max(0, Math.floor(maxBytesRemaining)));
      truncated = true;
    }
    const n = slice.length;
    let pos = 0;
    while (pos < n) {
      const nlIdx = slice.indexOf(0x0a, pos);
      if (nlIdx === -1 || nlIdx >= n) {
        const tail = Buffer.from(slice.subarray(pos, n));
        this.activeCarryParts.push(tail);
        this.activeCarryBytes += tail.length;
        break;
      }
      const lineChunk = slice.subarray(pos, nlIdx);
      let lineStr: string;
      if (this.activeCarryBytes === 0) {
        lineStr = lineChunk.toString("utf8");
      } else {
        this.activeCarryParts.push(Buffer.from(lineChunk));
        lineStr = Buffer.concat(this.activeCarryParts, this.activeCarryBytes + lineChunk.length).toString("utf8");
        this.activeCarryParts = [];
        this.activeCarryBytes = 0;
      }
      this.feedLine(lineStr, { ...this.activeSegmentMeta, isLastLineOfSegment: false });
      pos = nlIdx + 1;
    }
    return { bytesConsumed: n, truncated };
  }

  endSegment(truncatedByReadLimit = false): void {
    if (truncatedByReadLimit) {
      this.truncated = true;
      this.truncatedTailLines++;
      this.recordParseGap("truncated_tail", {
        ...this.activeSegmentMeta,
        errorMessage: "read_max_bytes_limit_reached",
      });
    } else if (this.activeCarryBytes > 0) {
      const tailStr = Buffer.concat(this.activeCarryParts, this.activeCarryBytes).toString("utf8");
      this.feedLine(tailStr, { ...this.activeSegmentMeta, isLastLineOfSegment: true });
    }
    this.activeCarryParts = [];
    this.activeCarryBytes = 0;
    this.finishSegment(this.activeSegmentMeta);
  }

  private matchesBlockFilter(targetBlock: number): boolean {
    if (this.opts.targetBlocks && !this.opts.targetBlocks.has(targetBlock)) return false;
    if (this.opts.fromBlock !== undefined && targetBlock < this.opts.fromBlock) return false;
    if (this.opts.toBlock !== undefined && targetBlock > this.opts.toBlock) return false;
    return true;
  }

  private collectSubmissionIds(target: Set<string>, ...sources: unknown[]): void {
    for (const src of sources) {
      if (typeof src === "string" && src.trim()) {
        target.add(src.trim());
      } else if (Array.isArray(src)) {
        for (const item of src) {
          if (typeof item === "string" && item.trim()) target.add(item.trim());
        }
      }
    }
  }

  private getOrCreateBucket(
    targetBlock: number,
    parentBlock: number,
    hashLower: string,
    streamName: string,
    parentTimestampSec: number | undefined,
    initialReceivedAtMs: number,
  ): RawBucket {
    const bucketKey = `${targetBlock}|${streamName}|${hashLower}`;
    let bucket = this.buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        targetBlock,
        parentBlock,
        parentBlockHash: hashLower,
        ...(parentTimestampSec !== undefined ? { parentTimestampSec } : {}),
        streamName,
        framesByKey: new Map(),
        pendingMarksByKey: new Map(),
        maxReceivedAtMs: initialReceivedAtMs,
      };
      this.buckets.set(bucketKey, bucket);
    }
    return bucket;
  }

  private recordParseGap(
    reason: StateStreamRecordingGapReason,
    meta: { readonly segmentPath?: string; readonly segmentIndex?: number; readonly errorMessage?: string },
  ): number {
    const gap: StateStreamRecordingGapRecord = Object.freeze({
      reason,
      ...(meta.segmentIndex !== undefined ? { segmentIndex: meta.segmentIndex } : {}),
      ...(meta.segmentPath ? { segmentPath: meta.segmentPath } : {}),
      ...(this.lastValidKeyInSegment ? { firstKey: this.lastValidKeyInSegment } : {}),
      lostCount: 1,
      timestampMs: Date.now(),
      ...(meta.errorMessage ? { errorMessage: meta.errorMessage } : {}),
    });
    this.recordingGaps.push(gap);
    return this.recordingGaps.length - 1;
  }

  feedLine(
    rawLine: string,
    meta: {
      readonly segmentPath?: string;
      readonly segmentIndex?: number;
      readonly isLastLineOfSegment?: boolean;
    } = {},
  ): void {
    const line = rawLine.trim();
    if (!line) return;
    this.totalLines++;
    this.lastLineWasMalformedGapIdx = -1;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      this.malformedLines++;
      const isTail = meta.isLastLineOfSegment === true;
      if (isTail) this.truncatedTailLines++;
      const idx = this.recordParseGap(isTail ? "truncated_tail" : "malformed_record", {
        ...meta,
        errorMessage: err instanceof Error ? err.message : "json_parse_error",
      });
      this.lastLineWasMalformedGapIdx = idx;
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.malformedLines++;
      const isTail = meta.isLastLineOfSegment === true;
      if (isTail) this.truncatedTailLines++;
      const idx = this.recordParseGap(isTail ? "truncated_tail" : "malformed_record", {
        ...meta,
        errorMessage: "non_object_jsonl_line",
      });
      this.lastLineWasMalformedGapIdx = idx;
      return;
    }
    const obj = parsed as Record<string, unknown>;
    const runId = typeof obj.runId === "string" && obj.runId.trim() ? obj.runId.trim() : undefined;

    if (obj.type === "policy") {
      const sName = typeof obj.streamName === "string" && obj.streamName.trim() ? obj.streamName.trim() : "bombora";
      if (obj.policy && typeof obj.policy === "object" && !Array.isArray(obj.policy)) {
        this.policiesByStream.set(sName, Object.freeze({ ...(obj.policy as StateStreamRecordedReplayPolicy) }));
        this.policyLines++;
      } else {
        this.malformedLines++;
        this.lastLineWasMalformedGapIdx = this.recordParseGap("malformed_record", {
          ...meta,
          errorMessage: "invalid_policy_record",
        });
      }
      return;
    }

    // Explicitly handle `frame_keepalive` without falling through into the `frame` parser (`G6`, `G9`).
    if (obj.type === "frame_keepalive") {
      const streamName =
        (typeof obj.streamName === "string" && obj.streamName.trim()) || "bombora";
      const connectionEpoch = normalizeConnectionEpoch(obj.connectionEpoch);
      const receivedAtMs =
        typeof obj.receivedAtMs === "number" && Number.isFinite(obj.receivedAtMs) ? obj.receivedAtMs : 0;
      const earliestExpiresAtMs =
        typeof obj.earliestExpiresAtMs === "number" && Number.isFinite(obj.earliestExpiresAtMs)
          ? obj.earliestExpiresAtMs
          : receivedAtMs;
      const targetBlock =
        typeof obj.targetBlock === "number" && Number.isSafeInteger(obj.targetBlock)
          ? obj.targetBlock
          : null;
      const targetSlot =
        typeof obj.targetSlot === "number" && Number.isSafeInteger(obj.targetSlot)
          ? obj.targetSlot
          : null;
      if (targetBlock !== null && !this.matchesBlockFilter(targetBlock)) {
        this.skippedOutOfFilter++;
        return;
      }
      this.keepaliveEvents.push(
        Object.freeze({
          ...(runId ? { runId } : {}),
          streamName,
          connectionEpoch,
          targetBlock,
          targetSlot,
          receivedAtMs,
          earliestExpiresAtMs,
          ...(obj.venueExpiresAtMs && typeof obj.venueExpiresAtMs === "object" && !Array.isArray(obj.venueExpiresAtMs)
            ? { venueExpiresAtMs: Object.freeze({ ...(obj.venueExpiresAtMs as Record<string, number>) }) }
            : {}),
          ...(typeof obj.stateDiffDigest === "string" ? { stateDiffDigest: obj.stateDiffDigest } : {}),
          ...(obj.venueInputDigests && typeof obj.venueInputDigests === "object" && !Array.isArray(obj.venueInputDigests)
            ? { venueInputDigests: Object.freeze({ ...(obj.venueInputDigests as Record<string, string>) }) }
            : {}),
        }),
      );
      this.keepaliveLines++;
      this.streamsSeen.add(streamName);
      return;
    }

    // Explicitly handle `stream_connectivity` without falling through into the `frame` parser (`G6`, `G9`).
    if (obj.type === "stream_connectivity") {
      const streamName =
        (typeof obj.streamName === "string" && obj.streamName.trim()) || "bombora";
      const connectionEpoch = normalizeConnectionEpoch(obj.connectionEpoch);
      const targetBlock =
        typeof obj.targetBlock === "number" && Number.isSafeInteger(obj.targetBlock)
          ? obj.targetBlock
          : null;
      const targetSlot =
        typeof obj.targetSlot === "number" && Number.isSafeInteger(obj.targetSlot)
          ? obj.targetSlot
          : null;
      this.connectivityEvents.push(
        Object.freeze({
          ...(runId ? { runId } : {}),
          streamName,
          connectionEpoch,
          connected: obj.connected === true,
          reason: typeof obj.reason === "string" ? obj.reason : "",
          receivedAtMs:
            typeof obj.receivedAtMs === "number" && Number.isFinite(obj.receivedAtMs) ? obj.receivedAtMs : 0,
          targetBlock,
          targetSlot,
        }),
      );
      this.connectivityLines++;
      this.streamsSeen.add(streamName);
      return;
    }

    if (obj.type === "recorder_close") {
      const finalSegmentIndex =
        typeof obj.finalSegmentIndex === "number" && Number.isSafeInteger(obj.finalSegmentIndex) && obj.finalSegmentIndex >= 0
          ? obj.finalSegmentIndex
          : 0;
      const recordedFrames =
        typeof obj.recordedFrames === "number" && Number.isSafeInteger(obj.recordedFrames) && obj.recordedFrames >= 0
          ? obj.recordedFrames
          : 0;
      const recordedUnparentedFrames =
        typeof obj.recordedUnparentedFrames === "number" && Number.isSafeInteger(obj.recordedUnparentedFrames) && obj.recordedUnparentedFrames >= 0
          ? obj.recordedUnparentedFrames
          : 0;
      const recordedSubmittedFrames =
        typeof obj.recordedSubmittedFrames === "number" && Number.isSafeInteger(obj.recordedSubmittedFrames) && obj.recordedSubmittedFrames >= 0
          ? obj.recordedSubmittedFrames
          : 0;
      const recordedSubmittedMarks =
        typeof obj.recordedSubmittedMarks === "number" && Number.isSafeInteger(obj.recordedSubmittedMarks) && obj.recordedSubmittedMarks >= 0
          ? obj.recordedSubmittedMarks
          : 0;
      const recordedLifecycleEvents =
        typeof obj.recordedLifecycleEvents === "number" && Number.isSafeInteger(obj.recordedLifecycleEvents) && obj.recordedLifecycleEvents >= 0
          ? obj.recordedLifecycleEvents
          : 0;
      const writeErrors =
        typeof obj.writeErrors === "number" && Number.isSafeInteger(obj.writeErrors) && obj.writeErrors >= 0
          ? obj.writeErrors
          : 0;
      const queueDropped =
        typeof obj.queueDropped === "number" && Number.isSafeInteger(obj.queueDropped) && obj.queueDropped >= 0
          ? obj.queueDropped
          : 0;
      this.closeMarker = Object.freeze({
        ...(runId ? { runId } : {}),
        finalSegmentIndex,
        recordedFrames,
        recordedUnparentedFrames,
        recordedSubmittedFrames,
        recordedSubmittedMarks,
        recordedLifecycleEvents,
        writeErrors,
        queueDropped,
        clean: obj.clean === true,
        ...(typeof obj.closedAtMs === "number" && Number.isFinite(obj.closedAtMs) ? { closedAtMs: obj.closedAtMs } : {}),
      });
      return;
    }

    if (obj.type === "recording_gap" || obj.type === "correlation_gap") {
      const rawReason = obj.reason;
      const reason: StateStreamRecordingGapReason =
        rawReason === "queue_full" ||
        rawReason === "write_error" ||
        rawReason === "truncated_tail" ||
        rawReason === "malformed_record" ||
        rawReason === "missing_segment" ||
        rawReason === "missing_close_marker" ||
        rawReason === "unclean_close" ||
        rawReason === "count_mismatch" ||
        rawReason === "missing_lifecycle" ||
        rawReason === "missing_correlation_epoch"
          ? rawReason
          : obj.type === "correlation_gap"
            ? "missing_correlation_epoch"
            : "write_error";
      const lostCount =
        typeof obj.lostCount === "number" && Number.isFinite(obj.lostCount) && obj.lostCount >= 0
          ? Math.trunc(obj.lostCount)
          : 1;
      const firstKey = parseBusinessKeyObj(obj.firstKey);
      const lastKey = parseBusinessKeyObj(obj.lastKey);
      this.recordingGaps.push(
        Object.freeze({
          reason,
          ...(runId ? { runId } : {}),
          ...(typeof obj.streamName === "string" && obj.streamName ? { streamName: obj.streamName } : {}),
          ...(typeof obj.segmentIndex === "number" && Number.isSafeInteger(obj.segmentIndex)
            ? { segmentIndex: obj.segmentIndex }
            : meta.segmentIndex !== undefined
              ? { segmentIndex: meta.segmentIndex }
              : {}),
          ...(typeof obj.segmentPath === "string" && obj.segmentPath
            ? { segmentPath: obj.segmentPath }
            : meta.segmentPath
              ? { segmentPath: meta.segmentPath }
              : {}),
          ...(firstKey ? { firstKey } : {}),
          ...(lastKey ? { lastKey } : {}),
          lostCount,
          timestampMs: typeof obj.timestampMs === "number" && Number.isFinite(obj.timestampMs) ? obj.timestampMs : 0,
          ...(typeof obj.errorMessage === "string" && obj.errorMessage ? { errorMessage: obj.errorMessage } : {}),
        }),
      );
      this.gapMarkerLines++;
      return;
    }

    if (obj.type === "frame_lifecycle") {
      const streamName =
        (typeof obj.streamName === "string" && obj.streamName.trim()) || "bombora";
      const seq = obj.seq;
      const lifecycleOutcome = obj.lifecycleOutcome;
      if (
        typeof seq !== "number" ||
        !Number.isSafeInteger(seq) ||
        typeof lifecycleOutcome !== "string" ||
        !lifecycleOutcome
      ) {
        this.malformedLines++;
        this.lastLineWasMalformedGapIdx = this.recordParseGap("malformed_record", {
          ...meta,
          errorMessage: "invalid_frame_lifecycle_record",
        });
        return;
      }
      const targetBlock =
        typeof obj.targetBlock === "number" && Number.isSafeInteger(obj.targetBlock)
          ? obj.targetBlock
          : obj.targetBlock === null
            ? null
            : undefined;
      if (typeof targetBlock === "number" && !this.matchesBlockFilter(targetBlock)) {
        this.skippedOutOfFilter++;
        return;
      }
      const connectionEpoch = normalizeConnectionEpoch(obj.connectionEpoch);
      const key = makeFrameBusinessKeyString(streamName, connectionEpoch, seq);
      const recordingFacts = sanitizeParsedEvaluationFacts(obj.recordingFacts ?? obj.evaluationFacts);
      const ev: RecordedFrameLifecycleEvent = Object.freeze({
        ...(runId ? { runId } : {}),
        streamName,
        connectionEpoch,
        seq,
        ...(targetBlock !== undefined ? { targetBlock } : {}),
        ...(typeof obj.parentBlock === "number" || obj.parentBlock === null
          ? { parentBlock: obj.parentBlock as number | null }
          : {}),
        ...(typeof obj.parentBlockHash === "string"
          ? { parentBlockHash: obj.parentBlockHash.toLowerCase() }
          : obj.parentBlockHash === null
            ? { parentBlockHash: null }
            : {}),
        lifecycleOutcome: lifecycleOutcome as StateStreamFrameLifecycleOutcome,
        ...(typeof obj.recordedAtMs === "number" ? { recordedAtMs: obj.recordedAtMs } : {}),
        ...(typeof obj.receivedAtMs === "number" ? { receivedAtMs: obj.receivedAtMs } : {}),
        ...(typeof obj.reason === "string" ? { reason: obj.reason } : {}),
        ...(typeof obj.evalOutcome === "string" ? { evalOutcome: obj.evalOutcome } : {}),
        ...(typeof obj.evalMs === "number" ? { evalMs: obj.evalMs } : {}),
        ...(typeof obj.preemptedBySeq === "number" ? { preemptedBySeq: obj.preemptedBySeq } : {}),
        ...(typeof obj.coalescedBySeq === "number" ? { coalescedBySeq: obj.coalescedBySeq } : {}),
        ...(typeof obj.submissionId === "string" ? { submissionId: obj.submissionId } : {}),
        ...(typeof obj.signalId === "string" ? { signalId: obj.signalId } : {}),
        ...(typeof obj.wave === "number" ? { wave: obj.wave } : {}),
        ...(typeof obj.revision === "number" || obj.revision === null
          ? { revision: obj.revision as number | null }
          : {}),
        ...(typeof obj.disposition === "string" ? { disposition: obj.disposition } : {}),
        ...(obj.winningWave !== undefined && typeof obj.winningWave === "object"
          ? { winningWave: obj.winningWave as Record<string, unknown> | null }
          : {}),
        ...(obj.r2WitnessFunnel && typeof obj.r2WitnessFunnel === "object" && !Array.isArray(obj.r2WitnessFunnel)
          ? { r2WitnessFunnel: obj.r2WitnessFunnel as Record<string, unknown> }
          : {}),
        ...(obj.enumBreakdown && typeof obj.enumBreakdown === "object" && !Array.isArray(obj.enumBreakdown)
          ? { enumBreakdown: obj.enumBreakdown as Record<string, unknown> }
          : {}),
        ...(recordingFacts ? { recordingFacts } : {}),
        ...(obj.builderResponse && typeof obj.builderResponse === "object" && !Array.isArray(obj.builderResponse)
          ? { builderResponse: obj.builderResponse as Record<string, unknown> }
          : {}),
      });
      let list = this.lifecycleByKey.get(key);
      if (!list) {
        list = [];
        this.lifecycleByKey.set(key, list);
      }
      list.push(ev);
      this.lifecycleLines++;
      this.streamsSeen.add(streamName);
      this.lastValidKeyInSegment = {
        ...(runId ? { runId } : {}),
        streamName,
        connectionEpoch,
        seq,
        ...(targetBlock !== undefined ? { targetBlock } : {}),
      };
      return;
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
        this.malformedLines++;
        this.lastLineWasMalformedGapIdx = this.recordParseGap("malformed_record", {
          ...meta,
          errorMessage: "invalid_frame_submitted_mark",
        });
        return;
      }
      if (!this.matchesBlockFilter(targetBlock)) {
        this.skippedOutOfFilter++;
        return;
      }
      const streamName =
        (typeof obj.streamName === "string" && obj.streamName.trim()) || "bombora";
      const hasExplicitEpoch = typeof obj.connectionEpoch === "number" && Number.isSafeInteger(obj.connectionEpoch);
      const connectionEpoch = normalizeConnectionEpoch(obj.connectionEpoch);
      const frameKey = makeBucketFrameKey(connectionEpoch, seq);
      const hashLower = parentBlockHash.toLowerCase();
      const bucket = this.getOrCreateBucket(targetBlock, parentBlock, hashLower, streamName, undefined, -Infinity);
      let existingEntry = bucket.framesByKey.get(frameKey);
      if (!existingEntry && !hasExplicitEpoch) {
        for (const entry of bucket.framesByKey.values()) {
          if (entry.baseFrame.seq === seq) {
            existingEntry = entry;
            break;
          }
        }
      }
      if (existingEntry) {
        existingEntry.submitted = true;
        this.collectSubmissionIds(existingEntry.submissionIds, obj.submissionId, obj.submissionIds);
      } else {
        let pendingIds = bucket.pendingMarksByKey.get(frameKey);
        if (!pendingIds) {
          pendingIds = new Set();
          bucket.pendingMarksByKey.set(frameKey, pendingIds);
        }
        this.collectSubmissionIds(pendingIds, obj.submissionId, obj.submissionIds);
      }
      this.streamsSeen.add(streamName);
      this.lastValidKeyInSegment = {
        ...(runId ? { runId } : {}),
        streamName,
        connectionEpoch,
        seq,
        targetBlock,
      };
      return;
    }

    const frameObj =
      obj.type === "frame" && obj.frame && typeof obj.frame === "object" && !Array.isArray(obj.frame)
        ? (obj.frame as Record<string, unknown>)
        : obj;
    if (obj.type === "frame" && typeof obj.connectionEpoch === "number" && typeof obj.seq === "number") {
      this.sawV2FrameEnvelope = true;
    }
    const streamName =
      (typeof obj.streamName === "string" && obj.streamName.trim()) ||
      (typeof frameObj.streamName === "string" && frameObj.streamName.trim()) ||
      "bombora";
    const connectionEpoch = normalizeConnectionEpoch(obj.connectionEpoch ?? frameObj.connectionEpoch);
    const seq = frameObj.seq ?? obj.seq;
    const receivedAtMs = frameObj.receivedAtMs;
    const earliestExpiresAtMs = frameObj.earliestExpiresAtMs;
    const targetBlock = frameObj.targetBlock;
    const parentBlock = obj.parentBlock;
    const parentBlockHash = obj.parentBlockHash;
    const unparentedReason =
      typeof obj.unparentedReason === "string" && obj.unparentedReason.trim()
        ? obj.unparentedReason.trim()
        : undefined;

    if (
      unparentedReason !== undefined &&
      typeof seq === "number" &&
      Number.isSafeInteger(seq) &&
      typeof receivedAtMs === "number" &&
      Number.isFinite(receivedAtMs)
    ) {
      const tb = typeof targetBlock === "number" && Number.isSafeInteger(targetBlock) ? targetBlock : null;
      if (tb !== null && !this.matchesBlockFilter(tb)) {
        this.skippedOutOfFilter++;
        return;
      }
      const key = makeFrameBusinessKeyString(streamName, connectionEpoch, seq);
      if (!this.unparentedByKey.has(key)) {
        this.unparentedByKey.set(
          key,
          Object.freeze({
            ...(runId ? { runId } : {}),
            streamName,
            connectionEpoch,
            seq,
            targetBlock: tb,
            parentBlock: null,
            parentBlockHash: null,
            ...(typeof obj.observedHeadBlock === "number" ? { observedHeadBlock: obj.observedHeadBlock } : {}),
            ...(typeof obj.observedHeadHash === "string"
              ? { observedHeadHash: obj.observedHeadHash.toLowerCase() }
              : {}),
            unparentedReason,
            frame: Object.freeze({
              ...(frameObj as unknown as HistoricalStateStreamFrameInput),
              ...(runId ? { runId } : {}),
              connectionEpoch,
              unparentedReason,
            }),
          }),
        );
      } else {
        this.duplicateFramesSkipped++;
      }
      this.streamsSeen.add(streamName);
      this.lastValidKeyInSegment = {
        ...(runId ? { runId } : {}),
        streamName,
        connectionEpoch,
        seq,
        targetBlock: tb,
      };
      return;
    }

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
      this.malformedLines++;
      const isTail = meta.isLastLineOfSegment === true;
      if (isTail) this.truncatedTailLines++;
      this.lastLineWasMalformedGapIdx = this.recordParseGap(isTail ? "truncated_tail" : "malformed_record", {
        ...meta,
        errorMessage: "invalid_frame_record_fields",
      });
      return;
    }
    if (!this.matchesBlockFilter(targetBlock)) {
      this.skippedOutOfFilter++;
      return;
    }
    const hashLower = parentBlockHash.toLowerCase();
    const parentTs =
      typeof obj.parentTimestampSec === "number" && Number.isSafeInteger(obj.parentTimestampSec)
        ? obj.parentTimestampSec
        : undefined;
    const bucket = this.getOrCreateBucket(targetBlock, parentBlock, hashLower, streamName, parentTs, receivedAtMs);
    const isSubmitted = obj.submitted === true || frameObj.submitted === true;
    const frameKey = makeBucketFrameKey(connectionEpoch, seq);
    const existingEntry = bucket.framesByKey.get(frameKey);
    if (existingEntry) {
      this.duplicateFramesSkipped++;
      if (isSubmitted) existingEntry.submitted = true;
      this.collectSubmissionIds(
        existingEntry.submissionIds,
        obj.submissionId,
        obj.submissionIds,
        frameObj.submissionId,
        frameObj.submissionIds,
      );
    } else {
      const submissionIds = new Set<string>();
      this.collectSubmissionIds(
        submissionIds,
        obj.submissionId,
        obj.submissionIds,
        frameObj.submissionId,
        frameObj.submissionIds,
      );
      const pendingMarkIds = bucket.pendingMarksByKey.get(frameKey);
      if (pendingMarkIds) {
        for (const id of pendingMarkIds) submissionIds.add(id);
        bucket.pendingMarksByKey.delete(frameKey);
      }
      const baseFrameObj =
        frameObj.connectionEpoch === connectionEpoch && (!runId || frameObj.runId === runId)
          ? (frameObj as unknown as HistoricalStateStreamFrameInput)
          : ({
              ...(frameObj as unknown as HistoricalStateStreamFrameInput),
              connectionEpoch,
              ...(runId ? { runId } : {}),
            } as HistoricalStateStreamFrameInput);
      bucket.framesByKey.set(frameKey, {
        ...(runId ? { runId } : {}),
        baseFrame: baseFrameObj,
        connectionEpoch,
        submitted: isSubmitted || pendingMarkIds !== undefined,
        submissionIds,
      });
      this.parsedFrames++;
    }
    if (receivedAtMs > bucket.maxReceivedAtMs) bucket.maxReceivedAtMs = receivedAtMs;
    this.streamsSeen.add(streamName);
    this.lastValidKeyInSegment = {
      ...(runId ? { runId } : {}),
      streamName,
      connectionEpoch,
      seq,
      targetBlock,
    };
  }

  finishSegment(meta: { readonly segmentPath?: string; readonly segmentIndex?: number } = {}): void {
    if (this.lastLineWasMalformedGapIdx >= 0) {
      const g = this.recordingGaps[this.lastLineWasMalformedGapIdx];
      if (g && g.reason === "malformed_record") {
        this.recordingGaps[this.lastLineWasMalformedGapIdx] = Object.freeze({
          ...g,
          reason: "truncated_tail",
          ...(meta.segmentPath && !g.segmentPath ? { segmentPath: meta.segmentPath } : {}),
          ...(meta.segmentIndex !== undefined && g.segmentIndex === undefined ? { segmentIndex: meta.segmentIndex } : {}),
        });
        this.truncatedTailLines++;
      }
    }
    this.lastLineWasMalformedGapIdx = -1;
    this.lastValidKeyInSegment = undefined;
  }

  feedString(raw: string, meta: { readonly segmentPath?: string; readonly segmentIndex?: number } = {}): void {
    const segIdx = meta.segmentIndex ?? 0;
    if (segIdx > this.maxObservedSegmentIndex) {
      this.maxObservedSegmentIndex = segIdx;
    }
    let start = 0;
    const len = raw.length;
    while (start < len) {
      const nl = raw.indexOf("\n", start);
      if (nl === -1) {
        this.feedLine(raw.slice(start), { ...meta, segmentIndex: segIdx, isLastLineOfSegment: true });
        break;
      }
      this.feedLine(raw.slice(start, nl), { ...meta, segmentIndex: segIdx, isLastLineOfSegment: false });
      start = nl + 1;
    }
    this.finishSegment({ ...meta, segmentIndex: segIdx });
  }

  feedFileSync(
    filePath: string,
    opts: {
      readonly segmentIndex?: number;
      readonly maxBytesRemaining?: number;
    } = {},
  ): { readonly bytesRead: number; readonly truncated: boolean } {
    const resolved = resolve(filePath);
    const segIdx = opts.segmentIndex ?? inferSegmentIndexFromPath(resolved, 0);
    this.beginSegment({ segmentPath: resolved, segmentIndex: segIdx });
    const maxBytesRemaining = opts.maxBytesRemaining ?? Number.POSITIVE_INFINITY;
    const chunkSize = 1024 * 1024;
    const buf = Buffer.allocUnsafe(chunkSize);
    const fd = openSync(resolved, "r");
    let bytesReadTotal = 0;
    let fileTruncated = false;

    try {
      while (true) {
        const remaining = maxBytesRemaining - bytesReadTotal;
        if (remaining <= 0) {
          const probe = readSync(fd, buf, 0, 1, null);
          if (probe > 0) {
            fileTruncated = true;
          }
          break;
        }
        const toRead = Math.min(chunkSize, remaining);
        const n = readSync(fd, buf, 0, toRead, null);
        if (n <= 0) break;
        bytesReadTotal += n;
        this.feedBufferChunk(buf.subarray(0, n));
      }
    } finally {
      closeSync(fd);
    }

    this.endSegment(fileTruncated);
    return { bytesRead: bytesReadTotal, truncated: fileTruncated };
  }

  finalize(): ParsedRecordedLiveStateStreamFrames {
    const canonicalByBlockStream = new Map<string, RawBucket>();
    for (const bucket of this.buckets.values()) {
      if (bucket.framesByKey.size === 0) continue;
      const key = `${bucket.targetBlock}|${bucket.streamName}`;
      const existing = canonicalByBlockStream.get(key);
      if (
        !existing ||
        bucket.maxReceivedAtMs > existing.maxReceivedAtMs ||
        (bucket.maxReceivedAtMs === existing.maxReceivedAtMs && bucket.framesByKey.size > existing.framesByKey.size)
      ) {
        canonicalByBlockStream.set(key, bucket);
      }
    }

    const maxPerBundle =
      this.opts.maxFramesPerBundle !== undefined &&
      Number.isSafeInteger(this.opts.maxFramesPerBundle) &&
      this.opts.maxFramesPerBundle > 0
        ? this.opts.maxFramesPerBundle
        : Infinity;

    const frozenLifecycleByKey = new Map<string, readonly RecordedFrameLifecycleEvent[]>();
    for (const [k, list] of this.lifecycleByKey.entries()) {
      frozenLifecycleByKey.set(k, Object.freeze([...list]));
    }

    const bundles: HistoricalStateStreamReplayBundle[] = [...canonicalByBlockStream.values()]
      .sort((a, b) => a.targetBlock - b.targetBlock || a.streamName.localeCompare(b.streamName))
      .map((bucket) => {
        const materialized: HistoricalStateStreamFrameInput[] = [];
        for (const entry of bucket.framesByKey.values()) {
          const ids = [...entry.submissionIds];
          const bizKey = makeFrameBusinessKeyString(bucket.streamName, entry.connectionEpoch, entry.baseFrame.seq);
          const lifecycles = frozenLifecycleByKey.get(bizKey);
          let evaluationFacts: RecordedEvaluationFacts | undefined;
          let evalOutcome: string | undefined;
          let r2WitnessFunnel: Record<string, unknown> | undefined;
          let enumBreakdown: Record<string, unknown> | undefined;
          let lifecycleSubmitted = false;
          if (lifecycles && lifecycles.length > 0) {
            for (const lc of lifecycles) {
              if (lc.recordingFacts) evaluationFacts = lc.recordingFacts;
              if (lc.evalOutcome) evalOutcome = lc.evalOutcome;
              if (lc.r2WitnessFunnel) r2WitnessFunnel = lc.r2WitnessFunnel;
              if (lc.enumBreakdown) enumBreakdown = lc.enumBreakdown;
              if (lc.lifecycleOutcome === "submitted") lifecycleSubmitted = true;
              if (lc.submissionId && !entry.submissionIds.has(lc.submissionId)) {
                entry.submissionIds.add(lc.submissionId);
                ids.push(lc.submissionId);
              }
            }
          }
          const isSub = entry.submitted || lifecycleSubmitted;
          if (
            isSub ||
            ids.length > 0 ||
            lifecycles !== undefined ||
            evaluationFacts !== undefined ||
            entry.runId !== undefined
          ) {
            materialized.push(
              Object.freeze({
                ...entry.baseFrame,
                ...(entry.runId ? { runId: entry.runId } : {}),
                connectionEpoch: entry.connectionEpoch,
                ...(isSub ? { submitted: true } : {}),
                ...(ids.length > 0 ? { submissionIds: Object.freeze(ids) } : {}),
                ...(lifecycles ? { lifecycleOutcomes: lifecycles } : {}),
                ...(evaluationFacts ? { evaluationFacts } : {}),
                ...(evalOutcome ? { evalOutcome } : {}),
                ...(r2WitnessFunnel ? { r2WitnessFunnel } : {}),
                ...(enumBreakdown ? { enumBreakdown } : {}),
              }),
            );
          } else {
            materialized.push(entry.baseFrame);
          }
        }
        const chronological = materialized.sort(
          (a, b) =>
            a.receivedAtMs - b.receivedAtMs ||
            (a.connectionEpoch ?? 1) - (b.connectionEpoch ?? 1) ||
            a.seq - b.seq,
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
              (a, b) =>
                a.receivedAtMs - b.receivedAtMs ||
                (a.connectionEpoch ?? 1) - (b.connectionEpoch ?? 1) ||
                a.seq - b.seq,
            );
          }
        }
        const policy = this.policiesByStream.get(bucket.streamName);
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

    const unparentedList = Object.freeze([...this.unparentedByKey.values()]);
    const allGaps: StateStreamRecordingGapRecord[] = [...this.recordingGaps];

    const missingLifecycleKeys: string[] = [];
    const lifecycleCoverageActive =
      this.opts.requireLifecycleCoverage === true ||
      this.lifecycleLines > 0 ||
      (this.closeMarker !== undefined && this.closeMarker.recordedLifecycleEvents > 0);
    if (lifecycleCoverageActive) {
      const inputKeys = new Map<string, StateStreamFrameBusinessKey>();
      for (const bucket of canonicalByBlockStream.values()) {
        for (const entry of bucket.framesByKey.values()) {
          const k = makeFrameBusinessKeyString(bucket.streamName, entry.connectionEpoch, entry.baseFrame.seq);
          if (!inputKeys.has(k)) {
            inputKeys.set(k, {
              ...(entry.runId ? { runId: entry.runId } : {}),
              streamName: bucket.streamName,
              connectionEpoch: entry.connectionEpoch,
              seq: entry.baseFrame.seq,
              targetBlock: bucket.targetBlock,
            });
          }
        }
      }
      for (const up of unparentedList) {
        const k = makeFrameBusinessKeyString(up.streamName, up.connectionEpoch, up.seq);
        if (!inputKeys.has(k)) {
          inputKeys.set(k, {
            ...(up.runId ? { runId: up.runId } : {}),
            streamName: up.streamName,
            connectionEpoch: up.connectionEpoch,
            seq: up.seq,
            targetBlock: up.targetBlock,
          });
        }
      }
      let firstMissingKey: StateStreamFrameBusinessKey | undefined;
      let lastMissingKey: StateStreamFrameBusinessKey | undefined;
      for (const [k, bizKey] of inputKeys.entries()) {
        if (!this.lifecycleByKey.has(k)) {
          missingLifecycleKeys.push(k);
          if (!firstMissingKey) firstMissingKey = bizKey;
          lastMissingKey = bizKey;
        }
      }
      if (missingLifecycleKeys.length > 0) {
        allGaps.push(
          Object.freeze({
            reason: "missing_lifecycle",
            ...(firstMissingKey?.streamName ? { streamName: firstMissingKey.streamName } : {}),
            ...(firstMissingKey ? { firstKey: firstMissingKey } : {}),
            ...(lastMissingKey ? { lastKey: lastMissingKey } : {}),
            lostCount: missingLifecycleKeys.length,
            timestampMs: Date.now(),
            errorMessage: `${missingLifecycleKeys.length} recorded input frame(s) missing lifecycle records`,
          }),
        );
      }
    }

    const hasBlockFilter = Boolean(
      this.opts.targetBlocks || this.opts.fromBlock !== undefined || this.opts.toBlock !== undefined,
    );
    const totalInputFramesRead = this.parsedFrames + unparentedList.length;
    const isV2Recording =
      this.opts.requireCloseMarker === true ||
      this.closeMarker !== undefined ||
      this.lifecycleLines > 0 ||
      this.maxObservedSegmentIndex > 0 ||
      this.sawV2FrameEnvelope;
    if (this.closeMarker) {
      if (!this.closeMarker.clean || this.closeMarker.writeErrors > 0 || this.closeMarker.queueDropped > 0) {
        allGaps.push(
          Object.freeze({
            reason: "unclean_close",
            ...(this.closeMarker.runId ? { runId: this.closeMarker.runId } : {}),
            segmentIndex: this.closeMarker.finalSegmentIndex,
            lostCount: Math.max(1, this.closeMarker.writeErrors + this.closeMarker.queueDropped),
            timestampMs: this.closeMarker.closedAtMs ?? Date.now(),
            errorMessage: `recorder closed uncleanly (clean=${this.closeMarker.clean}, writeErrors=${this.closeMarker.writeErrors}, queueDropped=${this.closeMarker.queueDropped})`,
          }),
        );
      }
      if (this.maxObservedSegmentIndex >= 0 && this.closeMarker.finalSegmentIndex !== this.maxObservedSegmentIndex) {
        allGaps.push(
          Object.freeze({
            reason: "missing_segment",
            ...(this.closeMarker.runId ? { runId: this.closeMarker.runId } : {}),
            segmentIndex: this.closeMarker.finalSegmentIndex,
            lostCount: Math.max(1, Math.abs(this.closeMarker.finalSegmentIndex - this.maxObservedSegmentIndex)),
            timestampMs: this.closeMarker.closedAtMs ?? Date.now(),
            errorMessage: `recorder_close finalSegmentIndex=${this.closeMarker.finalSegmentIndex} mismatches max observed segment index=${this.maxObservedSegmentIndex}`,
          }),
        );
      }
      if (!hasBlockFilter) {
        if (totalInputFramesRead < this.closeMarker.recordedFrames) {
          allGaps.push(
            Object.freeze({
              reason: "count_mismatch",
              ...(this.closeMarker.runId ? { runId: this.closeMarker.runId } : {}),
              lostCount: this.closeMarker.recordedFrames - totalInputFramesRead,
              timestampMs: this.closeMarker.closedAtMs ?? Date.now(),
              errorMessage: `readback frames=${totalInputFramesRead} < recorder_close recordedFrames=${this.closeMarker.recordedFrames}`,
            }),
          );
        }
        if (this.lifecycleLines < this.closeMarker.recordedLifecycleEvents) {
          allGaps.push(
            Object.freeze({
              reason: "count_mismatch",
              ...(this.closeMarker.runId ? { runId: this.closeMarker.runId } : {}),
              lostCount: this.closeMarker.recordedLifecycleEvents - this.lifecycleLines,
              timestampMs: this.closeMarker.closedAtMs ?? Date.now(),
              errorMessage: `readback lifecycleEvents=${this.lifecycleLines} < recorder_close recordedLifecycleEvents=${this.closeMarker.recordedLifecycleEvents}`,
            }),
          );
        }
      }
    } else if (isV2Recording && (totalInputFramesRead > 0 || this.lifecycleLines > 0)) {
      allGaps.push(
        Object.freeze({
          reason: "missing_close_marker",
          ...(this.maxObservedSegmentIndex >= 0 ? { segmentIndex: this.maxObservedSegmentIndex } : {}),
          lostCount: 1,
          timestampMs: Date.now(),
          errorMessage: "missing clean recorder_close integrity marker (possible final write failure or crash)",
        }),
      );
    }

    const frozenGaps = Object.freeze(allGaps);
    const hasIncompleteData = this.truncated || frozenGaps.length > 0;
    const completenessStatus: StateStreamRecordingCompletenessStatus = hasIncompleteData
      ? "incomplete_unknown"
      : "complete";

    return Object.freeze({
      bundles: Object.freeze(bundles),
      bundlesByBlock: frozenByBlock,
      unparentedFrames: unparentedList,
      lifecycleByKey: frozenLifecycleByKey,
      keepaliveEvents: Object.freeze([...this.keepaliveEvents]),
      connectivityEvents: Object.freeze([...this.connectivityEvents]),
      missingLifecycleKeys: Object.freeze(missingLifecycleKeys),
      ...(this.closeMarker ? { closeMarker: this.closeMarker } : {}),
      recordingGaps: frozenGaps,
      incompleteRanges: frozenGaps,
      hasIncompleteData,
      completenessStatus,
      truncated: this.truncated,
      ...(this.segmentFilesRead.length > 0 ? { segmentFilesRead: Object.freeze([...this.segmentFilesRead]) } : {}),
      stats: Object.freeze({
        totalLines: this.totalLines,
        policyLines: this.policyLines,
        parsedFrames: this.parsedFrames,
        unparentedFrames: unparentedList.length,
        lifecycleLines: this.lifecycleLines,
        keepaliveLines: this.keepaliveLines,
        connectivityLines: this.connectivityLines,
        gapMarkerLines: this.gapMarkerLines,
        malformedLines: this.malformedLines,
        truncatedTailLines: this.truncatedTailLines,
        duplicateFramesSkipped: this.duplicateFramesSkipped,
        missingLifecycleFrames: missingLifecycleKeys.length,
        skippedOutOfFilter: this.skippedOutOfFilter,
        blocksCovered: frozenByBlock.size,
        streamsCovered: Object.freeze([...this.streamsSeen].sort()),
      }),
    });
  }
}

export function parseRecordedLiveStateStreamFramesJsonl(
  raw: string,
  opts?: ParseRecordedLiveStateStreamFramesOptions,
): ParsedRecordedLiveStateStreamFrames {
  const parser = new StateStreamFramesStreamParser(opts);
  parser.feedString(raw);
  return parser.finalize();
}

export function parseRecordedLiveStateStreamFramesFiles(
  basePathOrSegments: string | readonly string[],
  opts?: ParseRecordedLiveStateStreamFramesOptions,
): ParsedRecordedLiveStateStreamFrames {
  const indexedSegments: readonly IndexedStateStreamSegmentFile[] =
    typeof basePathOrSegments === "string"
      ? listStateStreamFrameSegmentsWithIndices(basePathOrSegments)
      : basePathOrSegments.map((p, i) => ({ index: inferSegmentIndexFromPath(p, i), path: resolve(p) }));
  const parser = new StateStreamFramesStreamParser(opts);
  parser.checkSegmentContinuity(indexedSegments);
  let remainingBytes =
    opts?.maxBytes !== undefined && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? opts.maxBytes
      : Number.POSITIVE_INFINITY;
  for (let i = 0; i < indexedSegments.length; i++) {
    const seg = indexedSegments[i]!;
    if (!existsSync(seg.path)) continue;
    const res = parser.feedFileSync(seg.path, {
      segmentIndex: seg.index,
      maxBytesRemaining: remainingBytes,
    });
    if (Number.isFinite(remainingBytes)) {
      remainingBytes = Math.max(0, remainingBytes - res.bytesRead);
      if (res.truncated) break;
    }
  }
  return parser.finalize();
}

export function reconcileRecordedStateStreamFrames(
  parsed: ParsedRecordedLiveStateStreamFrames,
  expectedIngressKeys?: ReadonlySet<string>,
): StateStreamReplayReconciliation {
  const presentKeys = new Set<string>();
  let notRunAmountCount = 0;
  let unknownAmountCount = 0;
  let okAmountCount = 0;
  let revertAmountCount = 0;

  const countFacts = (facts: RecordedEvaluationFacts | undefined): void => {
    if (!facts) return;
    for (const cyc of facts.cycleExecutions) {
      for (const amt of cyc.amounts) {
        if (amt.status === "not_run") notRunAmountCount++;
        else if (amt.status === "unknown") unknownAmountCount++;
        else if (amt.status === "ok") okAmountCount++;
        else if (amt.status === "revert") revertAmountCount++;
      }
    }
  };

  for (const bundle of parsed.bundles) {
    for (const frame of bundle.frames) {
      const k = makeFrameBusinessKeyString(
        frame.streamName ?? bundle.streamName,
        normalizeConnectionEpoch(frame.connectionEpoch),
        frame.seq,
      );
      presentKeys.add(k);
      countFacts(frame.evaluationFacts);
    }
  }
  for (const up of parsed.unparentedFrames) {
    presentKeys.add(makeFrameBusinessKeyString(up.streamName, up.connectionEpoch, up.seq));
  }

  const missingKeys: string[] = [];
  if (expectedIngressKeys) {
    for (const key of expectedIngressKeys) {
      if (!presentKeys.has(key)) missingKeys.push(key);
    }
  }
  let totalGapLostRecords = 0;
  for (const g of parsed.recordingGaps) {
    totalGapLostRecords += g.lostCount;
  }

  return Object.freeze({
    ...(expectedIngressKeys ? { expectedIngressKeys: expectedIngressKeys.size } : {}),
    readbackUniqueFrameKeys: presentKeys.size,
    duplicateFrameKeysSkipped: parsed.stats.duplicateFramesSkipped,
    missingKeys: Object.freeze(missingKeys),
    missingLifecycleKeys: parsed.missingLifecycleKeys,
    missingLifecycleKeysCount: parsed.missingLifecycleKeys.length,
    unparentedFrames: parsed.unparentedFrames.length,
    lifecycleEvents: parsed.stats.lifecycleLines,
    notRunAmountCount,
    unknownAmountCount,
    okAmountCount,
    revertAmountCount,
    completenessStatus: parsed.completenessStatus,
    incompleteRangesCount: parsed.incompleteRanges.length,
    totalGapLostRecords,
  });
}

/**
 * Unified native Rust JSONL segment replay (`ARCH-06`, `C01–C03`, `G5`, `tsFrameCalls === 0`).
 * Drives the EXACT same Rust `StateStreamRuntimeCore` + `HotPipelineEngine` as live WS intake.
 */
export function replayRecordedJsonlSegments(input: {
  readonly firstSegmentPath: string;
  readonly runtime?: NativeStateStreamRuntimeHandle | null;
  readonly timingMode?: StateStreamReplayTimingMode;
  readonly maxGapMs?: number;
  readonly evaluate?: boolean;
  readonly startSeq?: number;
  readonly endSeq?: number;
  readonly streamFilter?: string;
  readonly options?: Record<string, unknown>;
}): Record<string, unknown> {
  const absPath = resolve(input.firstSegmentPath);
  const rawMode =
    input.timingMode ??
    (input.options?.wallClock1x === true
      ? "wall-1x"
      : typeof input.options?.timingMode === "string"
        ? (input.options.timingMode as StateStreamReplayTimingMode)
        : "sequential");
  const rustTimingMode = rawMode === "wall-clock-1x" ? "wall-1x" : rawMode;
  if (input.runtime) {
    const res = input.runtime.replayFramesFromJournal({
      firstSegmentPath: absPath,
      timingMode: rustTimingMode,
      maxGapMs: input.maxGapMs ?? REBASED_WALL_1X_MAX_GAP_MS,
      evaluate: input.evaluate ?? (input.options?.evaluate !== false),
      ...(input.startSeq !== undefined ? { startSeq: input.startSeq } : {}),
      ...(input.endSeq !== undefined ? { endSeq: input.endSeq } : {}),
      ...(input.streamFilter ? { streamFilter: [input.streamFilter] } : {}),
    });
    return Object.freeze({
      ...(res as unknown as Record<string, unknown>),
      tsFrameCalls: 0,
    });
  }
  const res = replayRecordedJsonlSegmentsNative(absPath, {
    timingMode: rustTimingMode,
    maxGapMs: input.maxGapMs ?? REBASED_WALL_1X_MAX_GAP_MS,
    evaluate: input.evaluate ?? (input.options?.evaluate !== false),
    ...(input.options ?? {}),
  });
  return Object.freeze({
    ...(res as Record<string, unknown>),
    tsFrameCalls: 0,
  });
}

/**
 * Unified native Rust raw-frame binary (`SSFB`) replay (`C01–C03`, `G5`, `tsFrameCalls === 0`).
 */
export function replayBlockFramesBin(input: {
  readonly payload: Buffer;
  readonly runtime?: NativeStateStreamRuntimeHandle | null;
}): Record<string, unknown> {
  if (input.runtime) {
    const res = input.runtime.replayBlockFramesBin(input.payload);
    return Object.freeze({
      ...(res as Record<string, unknown>),
      tsFrameCalls: 0,
    });
  }
  const res = replayBlockFramesBinNative(input.payload);
  return Object.freeze({
    ...(res as Record<string, unknown>),
    tsFrameCalls: 0,
  });
}

function parseOptionalPolicyBigInt(raw: string | bigint | undefined, fallback: bigint): bigint {
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) return BigInt(raw.trim());
  return fallback;
}

function serializeBundleToTempReplayJsonl(
  bundle: HistoricalStateStreamReplayBundle,
  effectivePolicy: StateStreamEffectiveReplayPolicy,
  protectedAddresses?: readonly string[],
): string {
  const lines: string[] = [];
  lines.push(
    JSON.stringify({
      type: "policy",
      schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
      streamName: bundle.streamName,
      policy: {
        evalTimeoutMs: effectivePolicy.evalTimeoutMs,
        maxProbeEdges: effectivePolicy.maxProbeEdges,
        slotCutoffGraceMs: effectivePolicy.slotCutoffGraceMs,
        minNetProfitWei: effectivePolicy.minNetProfitWei,
        minBidStepBps: effectivePolicy.minBidStepBps,
        minBidStepWei: effectivePolicy.minBidStepWei,
        maxReplacementsPerBlock: effectivePolicy.maxReplacementsPerBlock,
        maxSameSnapshotUpgrades: effectivePolicy.maxSameSnapshotUpgrades,
        requireTrustedMetadataForWave: effectivePolicy.requireTrustedMetadataForWave,
      },
    }),
  );
  for (const rawFrame of bundle.frames) {
    const snap = normalizeHistoricalStateStreamSnapshot(rawFrame, {
      streamName: bundle.streamName,
      protectedAddresses,
    });
    lines.push(
      JSON.stringify({
        type: "frame",
        schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
        parentBlock: bundle.parentBlock,
        parentBlockHash: bundle.parentBlockHash.toLowerCase(),
        ...(bundle.parentTimestampSec !== undefined ? { parentTimestampSec: bundle.parentTimestampSec } : {}),
        streamName: snap.streamName,
        connectionEpoch: snap.connectionEpoch,
        seq: snap.seq,
        frame: {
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
        },
      }),
    );
  }
  return lines.join("\n") + "\n";
}

/**
 * Unified single-line historical State-Stream replay (`ARCH-06`): routes directly through the
 * EXACT same Rust `NativeStateStreamRuntime.replayFramesFromJournal(...)` (`RebasedWall1xClock`
 * with 12s clamp + real `LatestWins` preemption + `Arc<AtomicBool>` cancel for `"wall-1x"` /
 * `"wall-clock-1x"`, or `VirtualClock` for `"event-overlap"` / `"sequential"`) and real
 * `BuilderBundleExecutor` dry-run.
 *
 * ZERO parallel TS state-stream replay loop and ZERO anonymous `mockDrainLoop`.
 */
export async function replayHistoricalStateStream(input: {
  readonly bundle: HistoricalStateStreamReplayBundle | null | undefined;
  readonly victimRuntime: StateStreamRunnerRuntimeLike;
  readonly nativeRuntime?: NativeStateStreamRuntimeHandle | null;
  readonly firstSegmentPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly defaultMinNetProfitWei?: bigint;
  readonly replayMode?: ReplayExecutionMode;
  readonly timingMode?: StateStreamReplayTimingMode;
  readonly maxGapMs?: number;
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
  const rustTimingMode: "wall-1x" | "event-overlap" | "sequential" =
    eventOrderingMode === "wall-clock-1x" || eventOrderingMode === "wall-1x"
      ? "wall-1x"
      : eventOrderingMode === "sequential"
        ? "sequential"
        : "event-overlap";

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
    diagPolicy?.maxReplacementsPerBlock ??
    recPolicy?.maxReplacementsPerBlock ??
    callerMaxReplacements ??
    DEFAULT_STATE_STREAM_MAX_REPLACEMENTS_PER_BLOCK;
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
  const lastReceivedAtMs = input.bundle.frames[input.bundle.frames.length - 1]!.receivedAtMs;
  let withdrawnFrameCount = 0;
  for (const f of input.bundle.frames) {
    const snap = normalizeHistoricalStateStreamSnapshot(f, {
      streamName: baseStreamName,
      protectedAddresses: input.protectedAddresses,
    });
    if (snap.activeVenueCount === 0 || snap.slotCount === 0) {
      withdrawnFrameCount++;
    }
  }

  const isTitanEuStream = baseStreamName === "titan-eu" || baseStreamName.startsWith("titan-eu-");
  const multiCyclePackingEnabled = isMultiCyclePackingEnabled(input.env?.SEARCHER_MULTI_CYCLE_PACKING);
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

  let bestGrossWei = 0n;
  let bestNetWei = 0n;
  let bestBidWei = 0n;
  let bestGasUsed = 0n;
  let bestLoweredMode: string | null = null;
  let hasBestWave = false;
  let loweredWaveCount = 0;
  let maxWaveEvalMs = 0;
  let wavesDispatched = 0;

  const replayWallOriginMs = Date.now();
  const readReplayClockMs = (): number =>
    rustTimingMode === "wall-1x"
      ? firstReceivedAtMs + Math.max(0, Date.now() - replayWallOriginMs)
      : lastReceivedAtMs;

  const tempDir = input.firstSegmentPath ? null : mkdtempSync(join(tmpdir(), "ss-replay-"));
  const ownsRuntime = !input.nativeRuntime;
  let nativeRuntime: NativeStateStreamRuntimeHandle | null = input.nativeRuntime ?? null;
  let detachVictimAttachment: (() => void) | undefined;

  try {
    const replayInputPath =
      input.firstSegmentPath ??
      (() => {
        // Temporary replay input file (NOT `state-stream-frames*.jsonl`, which belongs exclusively to Rust).
        const p = join(tempDir!, "historical-replay-input.jsonl");
        writeFileSync(
          p,
          serializeBundleToTempReplayJsonl(input.bundle!, effectivePolicy, input.protectedAddresses),
          { encoding: "utf8", mode: 0o600 },
        );
        return p;
      })();

    if (!nativeRuntime) {
      const wsUrl = isTitanEuStream ? DEFAULT_TITAN_EU_STATE_STREAM_URL : DEFAULT_BUILDER_STATE_STREAM_URL;
      const runtimeConfig: StateStreamRuntimeConfigV15 = Object.freeze({
        runId: `replay-${parentBlock}`,
        chainId: Number.parseInt(input.env?.SEARCHER_CHAIN_ID ?? "1", 10) || 1,
        enableNetwork: false,
        streams: Object.freeze([
          Object.freeze({
            streamName: baseStreamName,
            wsUrl,
            wsHeaders: Object.freeze({}),
            feeRecipientSpec: resolveEndpointFeeRecipientSpec(undefined),
            venueTtlMs: DEFAULT_STATE_STREAM_VENUE_TTL_MS,
            strictWireProtocol: false,
          }),
        ]),
        multiCyclePackingEnabled,
        coarseGridWeth: DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
        requireTrustedMetadataForWave: requireTrustedMetadata,
        slotCutoffGraceMs,
        evalTimeoutMs,
        minNetProfitWei: minNetProfitWei.toString(),
        authorizedRunDir: tempDir ?? dirname(resolve(replayInputPath)),
        maxProbeEdges,
        fineTopK: multiCyclePackingEnabled ? 28 : 3,
        watchdogTimeoutMs: 0,
        emitLiveCandidateLogs: false,
        reconnectBaseMs: 500,
        reconnectMaxMs: 15_000,
        handshakeTimeoutMs: 10_000,
        ttlSweepIntervalMs: 500,
        protectedAddresses: Object.freeze((input.protectedAddresses ?? []).map((a) => a.toLowerCase())),
      });
      const mdbxBridge = getConfiguredRustRevmStateBridge();
      nativeRuntime = createNativeStateStreamRuntime(runtimeConfig, {
        ...(mdbxBridge ? { revmBridge: mdbxBridge } : {}),
      });
    }

    const fullVictimRuntime = input.victimRuntime as BackrunVictimRuntime;
    if (typeof fullVictimRuntime.attachStateStreamRuntime === "function") {
      detachVictimAttachment = fullVictimRuntime.attachStateStreamRuntime(nativeRuntime);
    }

    const executorsByStream = new Map<string, BuilderBundleExecutor>([[baseStreamName, builderExecutor]]);
    const wired = wireNativeStateStreamCallbacks({
      nativeRuntime,
      victimRuntime: fullVictimRuntime,
      builderExecutorsByStream: executorsByStream,
      requireTrustedMetadataForWave: requireTrustedMetadata,
      multiCyclePackingEnabled,
      minNetProfitWei,
      nowMs: readReplayClockMs,
      onWaveSettled: ({ event, winningWave, droppedReason }) => {
        if (droppedReason) {
          wavesDropped.push({ seq: event.snapshotSeq, reason: droppedReason });
        }
        wavesDispatched++;
        if (winningWave.expectedGrossProfitWeth > bestGrossWei) {
          bestGrossWei = winningWave.expectedGrossProfitWeth;
        }
        if (winningWave.expectedNetProfitWei > bestNetWei) {
          bestNetWei = winningWave.expectedNetProfitWei;
        }
        const loweredMode =
          typeof winningWave.loweredMode === "string" && winningWave.loweredMode.length > 0
            ? winningWave.loweredMode
            : null;
        if (loweredMode !== null) loweredWaveCount++;
        const evalMs =
          typeof winningWave.evalMs === "number" && Number.isFinite(winningWave.evalMs)
            ? Math.round(winningWave.evalMs * 10) / 10
            : Math.round(event.evalMs * 10) / 10;
        if (evalMs > maxWaveEvalMs) maxWaveEvalMs = evalMs;

        if (
          !hasBestWave ||
          winningWave.coinbaseBidWei > bestBidWei ||
          (winningWave.coinbaseBidWei === bestBidWei &&
            ((loweredMode !== null && bestLoweredMode === null) ||
              (winningWave.gasUsed > 0n && (bestGasUsed === 0n || winningWave.gasUsed < bestGasUsed))))
        ) {
          hasBestWave = true;
          bestBidWei = winningWave.coinbaseBidWei;
          bestGasUsed = winningWave.gasUsed;
          bestLoweredMode = loweredMode;
        }

        waves.push({
          seq: event.snapshotSeq,
          wave: winningWave.wave,
          targetBlock: winningWave.targetBlock,
          grossProfitWei: winningWave.expectedGrossProfitWeth.toString(),
          coinbaseBidWei: winningWave.coinbaseBidWei.toString(),
          netProfitWei: winningWave.expectedNetProfitWei.toString(),
          gasUsed: winningWave.gasUsed.toString(),
          paymentMode: winningWave.bribeMode ?? "coinbase-transfer",
          edgeIds: winningWave.edgeIds,
          loweredMode,
          loweredSavedGas:
            winningWave.loweredSavedGas !== undefined ? winningWave.loweredSavedGas.toString() : null,
          evalMs,
          profitToken: winningWave.profitToken ?? null,
        });
        reports.push({
          seq: event.snapshotSeq,
          outcome: "profitable_opportunity",
          overlayCandidates: event.overlayCandidatesCount,
          probedEdges: event.probedEdgesCount,
          bestGrossWeth: winningWave.expectedGrossProfitWeth.toString(),
        });
      },
      log: input.onLog,
    });

    const nativeSummary = nativeRuntime.replayFramesFromJournal({
      firstSegmentPath: replayInputPath,
      timingMode: rustTimingMode,
      maxGapMs: input.maxGapMs ?? REBASED_WALL_1X_MAX_GAP_MS,
      evaluate: true,
      streamFilter: [baseStreamName],
    }) as unknown as Record<string, unknown>;

    await wired.flushPendingCallbacks();
    await builderExecutor.flushDeliveries();

    const evaluatedFrames =
      typeof nativeSummary.evaluatedFrames === "number" ? nativeSummary.evaluatedFrames : 0;
    const coalescedFrames =
      typeof nativeSummary.coalescedFrames === "number" ? nativeSummary.coalescedFrames : 0;
    const preemptedFrames =
      typeof nativeSummary.preemptedFrames === "number" ? nativeSummary.preemptedFrames : 0;

    return Object.freeze({
      schema: "state-stream-historical-replay-summary/v1",
      replayable: true,
      refusalReason: null,
      streamName: baseStreamName,
      parentBlock,
      targetBlock,
      framesInput: input.bundle.frames.length,
      framesEvaluated: evaluatedFrames,
      withdrawnFrameCount,
      overlappingFramesEnqueued: coalescedFrames + preemptedFrames,
      eventOrderingMode,
      effectivePolicy,
      scope,
      wavesDispatched,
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
        lastEventAtMs: lastReceivedAtMs,
      }),
      wallElapsedMs: Math.round(performance.now() - wallStartMs),
      runnerMetrics: nativeSummary,
    });
  } finally {
    detachVictimAttachment?.();
    if (ownsRuntime && nativeRuntime) {
      try {
        nativeRuntime.stop();
      } catch {
        // ignore teardown errors
      }
    }
    builderExecutor.close();
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
  }
}
