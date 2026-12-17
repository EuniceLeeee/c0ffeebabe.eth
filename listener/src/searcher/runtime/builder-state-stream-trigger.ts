import { backrunMinimumNet } from "../execution/execution-core.js";
import { dirname, join } from "node:path";
import { ethers } from "ethers";
import {
  assertPendingBoundedLiveSession,
  captureBoundedLiveSession,
} from "../../shared/bounded-live-session.js";
import type { BuilderEvidenceSink } from "../../shared/builder-observations.js";
import { resolveProfitMode } from "../../shared/profit-mode.js";
import {
  type BuilderEndpoint,
} from "../../submitter.js";
import { scrubBackrunSecrets, type BackrunBlockHeader } from "../backrun/types.js";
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
const MAINNET_BEACON_GENESIS_TIME_SEC = 1_606_824_023;
const MAINNET_SLOT_DURATION_SEC = 12;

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
  const builders = resolveStreamBuilderEndpoints(buildersRaw);
  const titanEuBuildersRaw = env.SEARCHER_STATE_STREAM_TITAN_EU_BUILDERS?.trim();
  const titanEuBuilders = resolveStreamBuilderEndpoints(titanEuBuildersRaw, true);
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

  private readonly clock: () => number;

  constructor(
    private readonly opts: {
      readonly victimRuntime: StateStreamRunnerRuntimeLike;
      readonly evalTimeoutMs: number;
      readonly maxProbeEdges: number;
      readonly slotCutoffGraceMs?: number;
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
          readonly checkStillValid: () => string | null;
          readonly pinnedVenueKeys?: ReadonlySet<string>;
        },
      ) => Promise<void>;
      readonly onReport?: (snapshot: T, report: BackrunEvaluationReport,
        times: BackrunLatencyTimes) => void;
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
      this.opts.victimRuntime.clearPropAmmOverlay?.(snapshot.streamName);
      return;
    }
    this.queuedAt.set(snapshot, this.clock());
    if (this.inFlight) {
      if (this.pendingSnapshot !== null) {
        this.coalescedReplaced++;
      }
      this.pendingSnapshot = snapshot;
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
          if (drainStartMs >= deadlines.slotDeadlineMs && deadlines.slotDeadlineMs <= deadlines.quoteDeadlineMs) {
            this.slotDeadlineDropped++;
          }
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
          this.opts.onReport?.(currentSnap, report, {
            receivedAtMs: currentSnap.receivedAtMs,
            queuedAtMs: this.queuedAt.get(currentSnap) ?? drainStartMs,
            evalStartedAtMs: drainStartMs,
            ...(firstWaveReadyAtMs !== undefined ? { firstWaveReadyAtMs } : {}),
          });
        } catch (err) {
          this.opts.onLog?.(
            `eval error seq=${currentSnap.seq}: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          clearTimeout(evalTimer);
          if (this.activeAbort === evalCtrl) this.activeAbort = null;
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

  if (!victimRuntime) {
    victimRuntime = input.ensureBackrunRuntime
      ? await input.ensureBackrunRuntime({
          provider: input.provider,
          rpcUrl: input.rpcUrl,
          executorAddress: input.executorAddress,
          ownerAddress,
          dryRun: input.dryRun,
          minNetProfitWei: settings.minNetProfitWei,
          evalBudgetMs: settings.evalTimeoutMs,
          log,
        })
      : await createBackrunVictimRuntime({
          runtime: input.runtime,
          provider: input.provider,
          rpcUrl: input.rpcUrl,
          executorAddress: input.executorAddress,
          ownerAddress,
          dryRun: input.dryRun,
          minNetProfitWei: settings.minNetProfitWei,
          evalBudgetMs: settings.evalTimeoutMs,
          log,
        });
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
  const pipelines: ActiveStreamPipeline[] = settings.streams.map((streamCfg) => {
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
      evalTimeoutMs: settings.evalTimeoutMs,
      maxProbeEdges: settings.maxProbeEdges,
      slotCutoffGraceMs: settings.slotCutoffGraceMs,
      nowMs: () => Date.now(),
      requireTrustedMetadataForWave: !effectiveDryRun,
      checkQuoteSourceValid: (snap, _edgeIds, nowWall, owners) =>
        streamSource.checkSnapshotQuotesStillActive(snap, owners, nowWall),
      onWaveDropped: (wave, snap, reason) => {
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
      onReport: (snap, report, times) => {
        const d = report.diagnostics;
        const t = report.timingsMs;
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

    const unsubscribeStream = streamSource.onSnapshot((snap) => {
      recordSnapshotAddressesToJournal(snap);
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

  const initialHead = await victimRuntime.ready();
  if (!effectiveDryRun) {
    try {
      const startupSession = captureBoundedLiveSession({
        wallet: ownerAddress,
        executor: input.executorAddress,
        chainId: 1,
        targetBlock: initialHead.number + 1,
        mode: "backrun",
        profitMode,
      });
      if (!startupSession) {
        throw new Error("live builder-state-stream submission requires an active BoundedLiveSession permit");
      }
      startupSession.assertActive();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "bounded-live:inactive") {
        assertPendingBoundedLiveSession({
          wallet: ownerAddress,
          executor: input.executorAddress,
          profitMode,
          mode: "backrun",
        });
      } else {
        throw err;
      }
    }
  }

  let stopped = false;
  let lastHeadNumber = -1;
  let lastHeadHash = "";
  const onCanonicalHeadTransition = (headNumber: number, headHash: string): void => {
    const hashLower = headHash.toLowerCase();
    if (headNumber === lastHeadNumber && hashLower === lastHeadHash) return;
    lastHeadNumber = headNumber;
    lastHeadHash = hashLower;
    for (const p of pipelines) {
      p.streamSource.onCanonicalHeadAdvanced(headNumber);
      void p.builderExecutor.cancelExpiredBundles(headNumber, hashLower).catch(() => {});
      p.runner.notifyCanonicalHeadReady();
    }
  };
  const unsubscribeHeadResolved = victimRuntime.onHeadResolved((head) => {
    onCanonicalHeadTransition(head.number, head.hash);
  });
  const headTimer = setInterval(() => {
    const head = victimRuntime?.currentHead();
    if (head) {
      onCanonicalHeadTransition(head.number, head.hash);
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

  const primary = pipelines[0]!;
  const metrics = (): Record<string, unknown> => ({
    mode: "builder-state-stream",
    effectiveDryRun,
    head: victimRuntime?.currentHead()?.number ?? null,
    overlayBlock: victimRuntime?.graph.currentSourceBlock ?? null,
    timeline: victimRuntime?.timeline() ?? null,
    quoted: victimRuntime?.graph.quotedEdgeCount ?? 0,
    activeStreamCount: pipelines.length,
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
  });

  const statsTimer = setInterval(() => log(`metrics ${JSON.stringify(metrics())}`), 15_000);
  statsTimer.unref?.();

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

  await Promise.all(pipelines.map((p) => p.streamSource.start()));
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
  const unsubscribeOrderflowHead =
    shouldRecordHeads && typeof input.runtime?.onPricingPublished === "function"
      ? input.runtime.onPricingPublished((snap) => {
          if (!snap.effectiveMids?.complete) return;
          recordHeadForJournal(snap.sourceBlock, snap.sourceBlockHash);
        })
      : undefined;
  if (shouldRecordHeads) {
    const currentAfterStart = victimRuntime.currentHead();
    if (currentAfterStart) {
      recordHeadForJournal(currentAfterStart.number, currentAfterStart.hash);
    }
  }
  for (const p of pipelines) {
    log(
      `started stream=${p.streamSource.streamName} mode=${effectiveDryRun ? "dry-run" : "live"} ` +
        `timeoutMs=${settings.evalTimeoutMs} httpTimeoutMs=${p.config.httpTimeoutMs} ttlMs=${settings.venueTtlMs} ` +
        `feeRecipient=${p.streamSource.feeRecipient ?? "none"} ` +
        `builders=${p.config.builders.map((b) => b.name).join(",")} head=${initialHead.number}`,
    );
  }

  return {
    victimRuntime,
    getStateStreamConnectionFlags,
    metrics,
    async stop() {
      if (stopped) return;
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
      await Promise.allSettled(pipelines.map((p) => p.streamSource.stop()));
      if (ownsOrderflowJournal) {
        await orderflowJournal?.close().catch(() => {});
      }
      if (ownsVictimRuntime) {
        await victimRuntime?.shutdown().catch(() => {});
      }
      log(`stopped final_metrics=${JSON.stringify(metrics())}`);
    },
  };
}
