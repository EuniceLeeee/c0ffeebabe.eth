import { dirname, join } from "node:path";
import { ethers } from "ethers";
import {
  assertPendingBoundedLiveSession,
  captureBoundedLiveSession,
} from "../../shared/bounded-live-session.js";
import type { BuilderEvidenceSink } from "../../shared/builder-observations.js";
import { resolveProfitMode } from "../../shared/profit-mode.js";
import {
  DEFAULT_STATE_STREAM_BUILDER_NAMES,
  DEFAULT_TITAN_EU_STREAM_BUILDER_NAMES,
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
  resolveConfiguredBuilderEndpoints,
  type BuilderBundleTransport,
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
  createBackrunVictimRuntime,
  createPinnedOwnerStateReader,
  type BackrunVictimRuntime,
  type PinnedOwnerStateReader,
} from "./backrun-victim-runtime.js";
import type { assembleLiveBlockScanRuntime } from "./live-blockscan-runtime.js";
import type { MevBlockerBackrunTrigger } from "./mev-blocker-backrun-trigger.js";

type LiveBlockScanRuntime = Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>;

export const DEFAULT_STATE_STREAM_EVAL_TIMEOUT_MS = 260;
export const DEFAULT_STATE_STREAM_MAX_PROBE_EDGES = 60;
export const DEFAULT_TITAN_EU_STATE_STREAM_HTTP_TIMEOUT_MS = 400;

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
  readonly minNetProfitWei: bigint;
  readonly minBidStepBps: number;
  readonly minBidStepWei: bigint;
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
  const builders = resolveConfiguredBuilderEndpoints(
    buildersRaw ? buildersRaw : DEFAULT_STATE_STREAM_BUILDER_NAMES,
  );
  const titanEuBuildersRaw = env.SEARCHER_STATE_STREAM_TITAN_EU_BUILDERS?.trim();
  const titanEuBuilders = resolveConfiguredBuilderEndpoints(
    titanEuBuildersRaw ? titanEuBuildersRaw : DEFAULT_TITAN_EU_STREAM_BUILDER_NAMES,
  );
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
  const minNetProfitWei = positiveBigInt(env.SEARCHER_BACKRUN_MIN_NET_WEI, 1_000_000_000_000n);
  const minBidStepBps = nonNegativeInt(env.SEARCHER_STATE_STREAM_MIN_BID_STEP_BPS, 500);
  const minBidStepWei = positiveBigInt(env.SEARCHER_STATE_STREAM_MIN_BID_STEP_WEI, 5_000_000_000_000n);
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
    minNetProfitWei,
    minBidStepBps,
    minBidStepWei,
    ...(feeRecipient !== undefined ? { feeRecipient } : {}),
    shadowLogPath,
  };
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
export class LatestWinsStateStreamRunner {
  private inFlight = false;
  private pendingSnapshot: BuilderStateStreamSnapshot | null = null;
  private deferredSnapshot: BuilderStateStreamSnapshot | null = null;
  private activeAbort: AbortController | null = null;
  private stopped = false;
  private lastEvaluatedKey = "";
  private readonly outcomeCounts = new Map<BackrunEvaluationOutcome, number>();
  private readonly evalMs: number[] = [];

  public snapshotsReceived = 0;
  public coalescedReplaced = 0;
  public noHeadDropped = 0;
  public blockMismatchDropped = 0;
  public deferredForCatchup = 0;
  public deferredWakeups = 0;
  public expiredDeferredDropped = 0;
  public staleTargetDropped = 0;
  public untrustedLiveDropped = 0;
  public staleBlockPostEvalDropped = 0;
  public evaluatedCount = 0;
  public wavesDispatched = 0;

  constructor(
    private readonly opts: {
      readonly victimRuntime: StateStreamRunnerRuntimeLike;
      readonly evalTimeoutMs: number;
      readonly maxProbeEdges: number;
      readonly requireTrustedMetadataForWave?: boolean;
      readonly onWave: (
        wave: BackrunEvaluatedWave,
        context: {
          readonly snapshot: BuilderStateStreamSnapshot;
          readonly checkStillValid: () => string | null;
        },
      ) => Promise<void>;
      readonly onReport?: (snapshot: BuilderStateStreamSnapshot, report: BackrunEvaluationReport) => void;
      readonly onLog?: (msg: string) => void;
    },
  ) {}

  enqueue(snapshot: BuilderStateStreamSnapshot): void {
    if (this.stopped) return;
    this.snapshotsReceived++;
    if (snapshot.activeVenueCount === 0 || snapshot.slotCount === 0) {
      this.deferredSnapshot = null;
      if (this.pendingSnapshot && (snapshot.targetBlock === null || this.pendingSnapshot.targetBlock === snapshot.targetBlock)) {
        this.pendingSnapshot = null;
      }
      this.opts.victimRuntime.clearPropAmmOverlay?.(snapshot.streamName);
      return;
    }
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
  notifyCanonicalHeadReady(nowMs = Date.now()): void {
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
    if (snap.earliestExpiresAtMs !== undefined && nowMs >= snap.earliestExpiresAtMs) {
      this.expiredDeferredDropped++;
      return;
    }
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
      staleTargetDropped: this.staleTargetDropped,
      untrustedLiveDropped: this.untrustedLiveDropped,
      staleBlockPostEvalDropped: this.staleBlockPostEvalDropped,
      evaluatedCount: this.evaluatedCount,
      wavesDispatched: this.wavesDispatched,
      standbyEdges: this.opts.victimRuntime.graph.standbyEdgeCount,
      evalP50Ms: sorted.length ? Math.round(sorted[Math.floor(sorted.length * 0.5)]!) : null,
      evalP90Ms: sorted.length ? Math.round(sorted[Math.floor(sorted.length * 0.9)]!) : null,
      outcomes: Object.fromEntries(this.outcomeCounts),
    };
  }

  private async drain(initial: BuilderStateStreamSnapshot): Promise<void> {
    this.inFlight = true;
    let snap: BuilderStateStreamSnapshot | null = initial;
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
          snap.connectionEpoch ?? 0,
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
        if (!this.opts.victimRuntime.evaluateStateStreamSnapshot) {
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

        const evalCtrl = new AbortController();
        this.activeAbort = evalCtrl;
        // Keep `evalBudgetMs = evalTimeoutMs` strictly bounding Round 2 + Enum + Round 3a inside the
        // evaluator, while giving the outer runner failsafe enough headroom for Round 3b's tail
        // budget so a profitable candidate found near the end of Round 3a isn't killed mid-submit.
        const outerHardTimeoutMs =
          this.opts.evalTimeoutMs + Math.min(350, Math.max(150, this.opts.evalTimeoutMs));
        const evalTimer = setTimeout(
          () => evalCtrl.abort(new Error("state-stream frame timeout")),
          outerHardTimeoutMs,
        );
        const currentSnap = snap;
        const drainWallStartMs = Date.now();
        const usesRealWallClock = Math.abs(drainWallStartMs - currentSnap.receivedAtMs) < 60_000;
        try {
          this.evaluatedCount++;
          this.lastEvaluatedKey = evalDedupKey;
          const expectedGraphGen = this.opts.victimRuntime.graph.currentSourceGeneration ?? head.number;
          const checkWaveStillValid = (waveGen?: number): string | null => {
            if (this.stopped) return "runner_stopped";
            if (this.opts.requireTrustedMetadataForWave && !currentSnap.hasTrustedMetadata) {
              return "untrusted_live_metadata";
            }
            if (currentSnap.earliestExpiresAtMs !== undefined) {
              const nowWall = Date.now();
              const expired = usesRealWallClock
                ? nowWall >= currentSnap.earliestExpiresAtMs
                : nowWall - drainWallStartMs >= Math.max(0, currentSnap.earliestExpiresAtMs - currentSnap.receivedAtMs);
              if (expired) {
                return "quote_expired";
              }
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
            if (curGen !== (waveGen ?? expectedGraphGen)) {
              return "stale_graph_generation";
            }
            return null;
          };
          const onWaveReady = async (wave: BackrunEvaluatedWave): Promise<void> => {
            if (this.stopped) return;
            const err = checkWaveStillValid(wave.sourceGeneration);
            if (err === "untrusted_live_metadata") {
              this.untrustedLiveDropped++;
              return;
            }
            if (err !== null) {
              this.staleBlockPostEvalDropped++;
              return;
            }
            this.wavesDispatched++;
            await this.opts.onWave(wave, {
              snapshot: currentSnap,
              checkStillValid: () => checkWaveStillValid(wave.sourceGeneration),
            });
          };

          const report = this.opts.victimRuntime.evaluateStateStreamSnapshot
            ? await this.opts.victimRuntime.evaluateStateStreamSnapshot({
                snapshot: currentSnap,
                head,
                evalBudgetMs: this.opts.evalTimeoutMs,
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
                evalBudgetMs: this.opts.evalTimeoutMs,
                maxProbeEdges: this.opts.maxProbeEdges,
                signal: evalCtrl.signal,
                onWaveReady,
              });
          this.outcomeCounts.set(report.outcome, (this.outcomeCounts.get(report.outcome) ?? 0) + 1);
          this.evalMs.push(report.timingsMs.total);
          if (this.evalMs.length > 1000) this.evalMs.shift();
          this.opts.onReport?.(currentSnap, report);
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

  let victimRuntime: BackrunVictimRuntime | undefined = input.sharedVictimRuntime;
  const ownsVictimRuntime = !input.sharedVictimRuntime;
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
    victimRuntime = await createBackrunVictimRuntime({
      runtime: input.runtime,
      provider: input.provider,
      rpcUrl: input.rpcUrl,
      executorAddress: input.executorAddress,
      ownerAddress,
      dryRun: input.dryRun,
      minNetProfitWei: settings.minNetProfitWei,
      ...(env.SEARCHER_BACKRUN_BRIBE_BPS ? { bribeBps: positiveInt(env.SEARCHER_BACKRUN_BRIBE_BPS, 9500) } : {}),
      evalBudgetMs: settings.evalTimeoutMs,
      getOwnerAvailableEthWei: () => ownerStateReader.latestCachedBalanceWei(),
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
      getOwnerBalanceWei: async (_addr, headHash) => (await ownerStateReader.read(headHash)).balanceWei,
      getOwnerNonce: async (_addr, headHash) => (await ownerStateReader.read(headHash)).nonce,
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
      requireTrustedMetadataForWave: !effectiveDryRun,
      onWave: async (wave, ctx) => {
        await builderExecutor.enqueueStateStreamWave(wave, {
          dequeueGuard: () => {
            if (!streamSource.isConnected()) return "stream_disconnected";
            if (streamSource.currentConnectionEpoch() !== ctx.snapshot.connectionEpoch) {
              return "stale_connection_epoch";
            }
            return ctx.checkStillValid();
          },
        });
      },
      onReport: (snap, report) => {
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
              (d && d.bestGrossWeth > 0n ? ` bestGross=${d.bestGrossWeth} gas=${d.bestGasUsed}` : ""),
          );
        }
      },
      onLog: (msg) => log(`[${streamCfg.streamName}] ${msg}`),
    });

    const unsubscribeStream = streamSource.onSnapshot((snap) => runner.enqueue(snap));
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
    if (!head) return;
    onCanonicalHeadTransition(head.number, head.hash);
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

  await Promise.all(pipelines.map((p) => p.streamSource.start()));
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
    metrics,
    async stop() {
      if (stopped) return;
      stopped = true;
      unsubscribeHeadResolved();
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
      if (ownsVictimRuntime) {
        await victimRuntime?.shutdown().catch(() => {});
      }
      log(`stopped final_metrics=${JSON.stringify(metrics())}`);
    },
  };
}
