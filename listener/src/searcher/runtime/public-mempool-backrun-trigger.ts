import {
  PRODUCTION_ORDERFLOW_SOURCE_REGISTRY,
  getEffectiveOrderflowSourceRegistry,
} from "../production-startup-package.mjs";
import { startPublicQuoteStream } from "./public-quote-stream.js";
import {
  backrunMinimumNet,
  resolveBackrunChannelConfig,
  type BackrunTargetBlockSpan,
} from "../execution/execution-core.js";
import { dirname, join } from "node:path";
import { ethers } from "ethers";
import type { BuilderEvidenceSink } from "../../shared/builder-observations.js";
import { resolveProfitMode } from "../../shared/profit-mode.js";
import { isLoopbackRpcUrl } from "../../shared/rpc/gzip-json-rpc-provider.js";
import {
  activateOrderflowListeners,
  startCatchupProgressHeartbeat,
  assertStartupBoundedLivePermit,
  prepareSynchronizedVictimRuntime,
  type ManagedOrderflowListener,
} from "./orderflow-listener-lifecycle.js";
import {
  type BuilderEndpoint,
} from "../../submitter.js";
import {
  scrubBackrunSecrets,
  type BackrunCollector,
  type BackrunPendingTxEvent,
} from "../backrun/types.js";
import {
  classifyEvaluationOutcome,
  isZeroPayloadStageDrop,
  STAGE_ID,
  STALL_CODE,
  type VictimFlightRecorder,
} from "../backrun/victim-flight-recorder.js";
import { createOrderflowObserver } from "../orderflow/orderflow-observer.js";
import {
  filterBucketBOverlaysForVictimSource,
  isCompliantMultiBuilderPammStream,
  type BackrunEvaluatedWave,
  type BackrunEvaluationOutcome,
  type BucketBDecisionReason,
  type PublicPammOverlaySnapshotView,
} from "../backrun/victim-evaluator.js";
export { filterBucketBOverlaysForVictimSource, isCompliantMultiBuilderPammStream };
import {
  BuilderBundleExecutor,
  DEFAULT_PROPAMM_BUILDER_HTTP_TIMEOUT_MS,
  resolveStreamBuilderEndpoints,
  resolveConfiguredBuilderEndpoints,
} from "../execution/builder-bundle-channel.js";
import { MevBlockerExecutor } from "../execution/mev-blocker-channel.js";
import { MevShareExecutor } from "../execution/mev-share-channel.js";
import { ServoExecutor } from "../execution/servo-channel.js";
import { MevBlockerWsCollector } from "../orderflow/mev-blocker-source.js";
import {
  decodeMevShareLogsToStateDiff,
  LiveMevShareFrameRecorder,
  MevShareSseCollector,
  type MevShareHintEvent,
} from "../orderflow/mev-share-source.js";
import { ServoWsCollector } from "../orderflow/servo-source.js";
import {
  ObservedOrderflowJournal,
  resolveOrderflowJournalDirFromContinuationDir,
} from "../orderflow/observed-orderflow-journal.js";
import {
  buildPublicMempoolTouchAddressSet,
  defaultIndirectCallersPath,
  IndirectCallerTracker,
  PublicMempoolAdmissionFilter,
  PublicMempoolWsCollector,
  serializeBackrunTxToRawHex,
} from "../orderflow/public-mempool-source.js";
import {
  backrunLatencyFields,
  createBackrunVictimRuntime,
  createPinnedOwnerStateReader,
  backrunSigningState,
  type BackrunVictimRuntime,
} from "./backrun-victim-runtime.js";
import type { assembleLiveBlockScanRuntime } from "./live-blockscan-runtime.js";
import type { ProductionRuntime } from "../production-runtime.js";
import {
  DEFAULT_TITAN_EU_STATE_STREAM_HTTP_TIMEOUT_MS,
  startBuilderStateStreamTrigger,
} from "./builder-state-stream-trigger.js";
import {
  startMevBlockerBackrunTrigger,
  type MevBlockerBackrunTrigger,
} from "./mev-blocker-backrun-trigger.js";

type LiveBlockScanRuntime = Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>;

export type BackrunTriggerMode =
  | "off"
  | "mev-blocker"
  | "public-mempool"
  | "builder-state-stream"
  | "servo"
  | "mev-blocker,public-mempool"
  | "mev-blocker,builder-state-stream"
  | "mev-blocker,servo"
  | "public-mempool,builder-state-stream"
  | "public-mempool,servo"
  | "builder-state-stream,servo"
  | "mev-blocker,public-mempool,builder-state-stream"
  | "mev-blocker,public-mempool,servo"
  | "mev-blocker,builder-state-stream,servo"
  | "public-mempool,builder-state-stream,servo"
  | "mev-blocker,public-mempool,builder-state-stream,servo"
  | (string & {});

export interface BackrunTriggerConfig {
  readonly mode: BackrunTriggerMode;
  readonly mevBlocker: boolean;
  readonly publicMempool: boolean;
  readonly builderStateStream: boolean;
  readonly servo: boolean;
  readonly mevShare: boolean;
}

/**
 * Parses `SEARCHER_BACKRUN_TRIGGER`.
 * Accepts `off` (or unset/empty), or any comma-separated combination of registered
 * orderflow sources from `getEffectiveOrderflowSourceRegistry()` (`S04`).
 */
export function parseBackrunTriggerConfig(raw: string | undefined): BackrunTriggerConfig {
  if (raw === undefined || raw.trim() === "" || raw.trim() === "off") {
    return Object.freeze({
      mode: "off",
      mevBlocker: false,
      publicMempool: false,
      builderStateStream: false,
      servo: false,
      mevShare: false,
    });
  }
  const tokens = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (tokens.length === 0) {
    return Object.freeze({
      mode: "off",
      mevBlocker: false,
      publicMempool: false,
      builderStateStream: false,
      servo: false,
      mevShare: false,
    });
  }
  const registry = getEffectiveOrderflowSourceRegistry();
  const registeredSpecs = Object.values(registry);
  const allowedTokens = new Set<string>(registeredSpecs.map((spec) => spec.triggerToken));
  const seen = new Set<string>();
  for (const tok of tokens) {
    if (!allowedTokens.has(tok)) {
      throw new Error(
        `SEARCHER_BACKRUN_TRIGGER must be off or a comma-separated subset of ${[...allowedTokens].join(", ")}`,
      );
    }
    if (seen.has(tok)) {
      throw new Error(`duplicate trigger source in SEARCHER_BACKRUN_TRIGGER: ${tok}`);
    }
    seen.add(tok);
  }
  const mevBlocker = seen.has("mev-blocker");
  const publicMempool = seen.has("public-mempool");
  const builderStateStream = seen.has("builder-state-stream");
  const servo = seen.has("servo");
  const mevShare = seen.has("mev-share");
  const ordered: string[] = [];
  for (const spec of registeredSpecs) {
    if (seen.has(spec.triggerToken) && !ordered.includes(spec.triggerToken)) {
      ordered.push(spec.triggerToken);
    }
  }
  const mode = ordered.join(",") as BackrunTriggerMode;
  return Object.freeze({
    mode,
    mevBlocker,
    publicMempool,
    builderStateStream,
    servo,
    mevShare,
  });
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`invalid positive integer: ${raw}`);
  return n;
}

export function resolvePublicMempoolWsUrl(
  env: NodeJS.ProcessEnv,
  rpcUrl: string,
  fallbackWsUrl?: string,
): string {
  const explicit = env.SEARCHER_PUBLIC_MEMPOOL_WS_URL?.trim();
  if (explicit) return explicit;
  // Only accept ws:// or wss:// from shared head-feed fallbacks so Unix IPC head-feed paths
  // (ipc:///... or /tmp/reth.ipc) cleanly fall through to the HTTP->WS rpcUrl derivation.
  const isWsUrl = (raw: string | undefined): string | undefined => {
    const t = raw?.trim();
    return t && /^wss?:\/\//i.test(t) ? t : undefined;
  };
  const fallback =
    isWsUrl(fallbackWsUrl) ||
    isWsUrl(env.SEARCHER_LIVE_WS_URL) ||
    isWsUrl(env.MAINNET_WS_URL);
  if (fallback) return fallback;
  return rpcUrl.replace(/^http(s?):\/\//, (_m, s) => (s ? "wss://" : "ws://"));
}

export type PublicMempoolPammOverlayMode = "off" | "shadow" | "live";

export function parsePublicMempoolPammOverlayMode(env: NodeJS.ProcessEnv): PublicMempoolPammOverlayMode {
  const modeRaw = env.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE?.trim().toLowerCase();
  const flagRaw = env.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM?.trim();
  if (
    modeRaw !== undefined &&
    modeRaw !== "" &&
    modeRaw !== "off" &&
    modeRaw !== "shadow" &&
    modeRaw !== "live"
  ) {
    throw new Error(
      `SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE must be off, shadow, or live (got ${modeRaw})`,
    );
  }
  if (flagRaw !== undefined && flagRaw !== "" && flagRaw !== "0" && flagRaw !== "1") {
    throw new Error(
      `SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM must be 0 or 1 (got ${flagRaw})`,
    );
  }
  if (modeRaw === "off") return "off";
  if (modeRaw === "shadow") return "shadow";
  if (modeRaw === "live") {
    return flagRaw === "1" ? "live" : "shadow";
  }
  if (flagRaw === "1") return "live";
  return "off";
}

export interface PublicMempoolTriggerEnvSettings {
  readonly wsUrl: string;
  readonly concurrency: number;
  readonly queueSize: number;
  readonly builders: readonly BuilderEndpoint[];
  readonly allowOurTxRevert: boolean;
  readonly targetBlockSpan: BackrunTargetBlockSpan;
  readonly minNetProfitWei: bigint;
  readonly shadowLogPath: string;
  readonly pammOverlayMode: PublicMempoolPammOverlayMode;
  readonly pammOverlayBuilders: readonly BuilderEndpoint[];
  readonly pammOverlayHttpTimeoutMs: number;
  readonly titanEuPammOverlayBuilders: readonly BuilderEndpoint[];
  readonly titanEuPammOverlayHttpTimeoutMs: number;
  readonly pammOverlayShadowLogPath: string;
  readonly indirectCallersSeedPath: string;
  readonly learnedCallersPath: string;
  readonly learnedCallersMaxEntries: number;
}

export function parsePublicMempoolTriggerEnv(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly rpcUrl: string;
  readonly fallbackWsUrl?: string;
  readonly cwd?: string;
}): PublicMempoolTriggerEnvSettings {
  const { env } = input;
  const defaultConcurrency = isLoopbackRpcUrl(input.rpcUrl) ? 16 : 6;
  const concurrency = positiveInt(
    env.SEARCHER_PUBLIC_MEMPOOL_CONCURRENCY ?? env.SEARCHER_BACKRUN_CONCURRENCY,
    defaultConcurrency,
  );
  const queueSize = positiveInt(
    env.SEARCHER_PUBLIC_MEMPOOL_QUEUE_SIZE,
    Math.max(256, concurrency * 32),
  );
  const builders = resolveConfiguredBuilderEndpoints(env.SEARCHER_PUBLIC_MEMPOOL_BUILDERS, undefined, env);
  const minNetProfitWei = backrunMinimumNet(env);
  const targetBlockSpan: BackrunTargetBlockSpan = resolveBackrunChannelConfig({
    env,
    channel: "public-mempool",
  }).targetBlockSpan;
  const allowOurTxRevert = env.SEARCHER_PUBLIC_MEMPOOL_ALLOW_OUR_REVERT === "1";

  const cwd = input.cwd ?? process.cwd();
  const explicitShadow =
    env.SEARCHER_PUBLIC_MEMPOOL_SHADOW_LOG?.trim() ||
    env.SEARCHER_BACKRUN_BUILDER_SHADOW_LOG?.trim();
  const shadowLogPath = explicitShadow
    ? explicitShadow
    : env.SEARCHER_BACKRUN_SHADOW_LOG?.trim()
      ? join(dirname(env.SEARCHER_BACKRUN_SHADOW_LOG.trim()), "backrun-builder-shadow.jsonl")
      : join(cwd, "logs", "backrun-builder-shadow.jsonl");
  const pammOverlayMode = parsePublicMempoolPammOverlayMode(env);
  const pammBuildersRaw =
    env.SEARCHER_PUBLIC_MEMPOOL_PAMM_BUILDERS?.trim() ||
    env.SEARCHER_STATE_STREAM_BUILDERS?.trim();
  const pammOverlayBuilders = resolveStreamBuilderEndpoints(pammBuildersRaw, false, env);
  const explicitHttpTimeout = env.SEARCHER_STATE_STREAM_HTTP_TIMEOUT_MS?.trim();
  const pammOverlayHttpTimeoutMs = positiveInt(
    explicitHttpTimeout,
    DEFAULT_PROPAMM_BUILDER_HTTP_TIMEOUT_MS,
  );
  const titanEuPammBuildersRaw =
    env.SEARCHER_PUBLIC_MEMPOOL_TITAN_EU_PAMM_BUILDERS?.trim() ||
    env.SEARCHER_STATE_STREAM_TITAN_EU_BUILDERS?.trim();
  const titanEuPammOverlayBuilders = resolveStreamBuilderEndpoints(titanEuPammBuildersRaw, true, env);
  const titanEuPammOverlayHttpTimeoutMs = positiveInt(
    env.SEARCHER_STATE_STREAM_TITAN_EU_HTTP_TIMEOUT_MS?.trim() || explicitHttpTimeout,
    DEFAULT_TITAN_EU_STATE_STREAM_HTTP_TIMEOUT_MS,
  );
  const pammOverlayShadowLogPath =
    env.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_SHADOW_LOG?.trim() ||
    join(dirname(shadowLogPath), "backrun-pamm-overlay-shadow.jsonl");
  const indirectCallersSeedPath =
    env.SEARCHER_PUBLIC_MEMPOOL_INDIRECT_CALLERS_PATH?.trim() || defaultIndirectCallersPath();
  const learnedCallersPath =
    env.SEARCHER_PUBLIC_MEMPOOL_LEARNED_CALLERS_PATH?.trim() ||
    (env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR?.trim()
      ? join(env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR.trim(), "backrun-learned-callers.json")
      : join(dirname(shadowLogPath), "backrun-learned-callers.json"));
  const learnedCallersMaxEntries = positiveInt(
    env.SEARCHER_PUBLIC_MEMPOOL_LEARNED_CALLERS_MAX,
    40_960,
  );

  return {
    wsUrl: resolvePublicMempoolWsUrl(env, input.rpcUrl, input.fallbackWsUrl),
    concurrency,
    queueSize,
    builders,
    allowOurTxRevert,
    targetBlockSpan,
    minNetProfitWei,
    shadowLogPath,
    pammOverlayMode,
    pammOverlayBuilders,
    pammOverlayHttpTimeoutMs,
    titanEuPammOverlayBuilders,
    titanEuPammOverlayHttpTimeoutMs,
    pammOverlayShadowLogPath,
    indirectCallersSeedPath,
    learnedCallersPath,
    learnedCallersMaxEntries,
  };
}

/** Routes evaluated waves strictly to the channel corresponding to the victim's orderflow source. */
export async function routeBackrunWaveBySource(input: {
  readonly tx: Omit<BackrunPendingTxEvent, "source"> & { readonly source: BackrunPendingTxEvent["source"] | (string & {}) };
  readonly wave: BackrunEvaluatedWave;
  readonly mevBlockerExecutor?: Pick<MevBlockerExecutor, "submitEvaluatedWave"> &
    Partial<Pick<MevBlockerExecutor, "enqueueEvaluatedWave">>;
  readonly servoExecutor?: Pick<ServoExecutor, "submitEvaluatedWave">;
  readonly mevShareExecutor?: Pick<MevShareExecutor, "submitEvaluatedWave">;
  readonly builderExecutor?: Pick<BuilderBundleExecutor, "submitEvaluatedWave"> &
    Partial<Pick<BuilderBundleExecutor, "enqueueEvaluatedWave">>;
  readonly executors?: ReadonlyMap<
    string,
    {
      readonly submitEvaluatedWave: (wave: BackrunEvaluatedWave, ...args: any[]) => Promise<unknown>;
      readonly enqueueEvaluatedWave?: (wave: BackrunEvaluatedWave, ...args: any[]) => Promise<unknown>;
    }
  >;
}): Promise<void> {
  if (input.tx.source === "mev-blocker") {
    const mevExec = input.mevBlockerExecutor ?? input.executors?.get("mev-blocker");
    if (!mevExec) {
      throw new Error("MEV Blocker wave produced without MEV Blocker executor");
    }
    if (typeof mevExec.enqueueEvaluatedWave === "function") {
      await mevExec.enqueueEvaluatedWave(input.wave);
    } else {
      await mevExec.submitEvaluatedWave(input.wave);
    }
    return;
  }
  if (input.tx.source === "servo") {
    const servoExec = input.servoExecutor ?? input.executors?.get("servo");
    if (!servoExec) {
      throw new Error("SERVO wave produced without SERVO executor");
    }
    await servoExec.submitEvaluatedWave(input.wave, input.tx.bundleTxHashes);
    return;
  }
  if (input.tx.source === "mev-share") {
    const msExec = input.mevShareExecutor ?? input.executors?.get("mev-share");
    if (!msExec) {
      throw new Error("MEV-Share wave produced without MEV-Share executor");
    }
    await msExec.submitEvaluatedWave(input.wave, input.tx.bundleTxHashes);
    return;
  }
  if (input.tx.source === "public-mempool") {
    if (!input.builderExecutor) {
      throw new Error("Public mempool wave produced without builder executor");
    }
    if (
      input.wave.chainedPriorNonce !== undefined ||
      (input.wave.prefixTxCount !== undefined && input.wave.prefixTxCount !== 1) ||
      (input.wave.victimSource !== undefined && input.wave.victimSource !== "public-mempool")
    ) {
      return;
    }
    const rawTx = (input.tx as BackrunPendingTxEvent).rawSignedTx ?? serializeBackrunTxToRawHex(input.tx as BackrunPendingTxEvent) ?? undefined;
    if (!rawTx) {
      return;
    }
    if (typeof input.builderExecutor.enqueueEvaluatedWave === "function") {
      await input.builderExecutor.enqueueEvaluatedWave(input.wave, rawTx);
    } else {
      await input.builderExecutor.submitEvaluatedWave(input.wave, rawTx);
    }
    return;
  }
  const src = String(input.tx.source ?? "");
  const registry = getEffectiveOrderflowSourceRegistry();
  const registeredSpec =
    registry[src] ??
    Object.values(registry).find((spec) => spec.triggerToken === src);
  if (registeredSpec && registeredSpec.id !== "builder-state-stream") {
    const extExec =
      input.executors?.get(src) ??
      input.executors?.get(registeredSpec.id) ??
      registeredSpec.adapter ??
      undefined;
    if (!extExec || typeof extExec.submitEvaluatedWave !== "function") {
      throw new Error(`${src} wave produced without registered executor`);
    }
    if (
      input.wave.victimSource !== undefined &&
      input.wave.victimSource !== src &&
      input.wave.victimSource !== registeredSpec.id
    ) {
      throw new Error(
        `Cross-source wave routing rejected: tx.source=${src} wave.victimSource=${input.wave.victimSource}`,
      );
    }
    await extExec.submitEvaluatedWave(input.wave, input.tx.bundleTxHashes);
    return;
  }
  throw new Error(`Unsupported live backrun tx source for channel routing: ${input.tx.source}`);
}

/**
 * Channel-isolated Bucket B (Victim + PropAMM Overlay) wave dispatcher.
 *
 * Hard channel isolation invariants:
 *  1. `mev-blocker` Bucket B dispatches ONLY to `mevBlockerExecutor` (NEVER external builders or `servoExecutor`),
 *     ONLY for compliant multi-builder PropAMM streams (NEVER `titan-eu*`), strictly N+1 via `checkQuoteValidity`,
 *     with bundle `[victimHash, backrunTx]` (NEVER any private feeder tx).
 *  2. `servo` Bucket B dispatches ONLY to `servoExecutor` (NEVER external builders or `mevBlockerExecutor`),
 *     ONLY for compliant multi-builder PropAMM streams (NEVER `titan-eu*`), strictly N+1 via `checkQuoteValidity`,
 *     with bundle `[...victimTxHashes, backrunTx]` (NEVER any private feeder tx).
 *  3. `public-mempool` Bucket B dispatches ONLY to `titanEuPammOverlayBuilderExecutor` (for `titan-eu*`)
 *     or `pammOverlayBuilderExecutor` (for non-Titan-EU streams), NEVER to `mevBlockerExecutor` or `servoExecutor`.
 */
export async function routeBucketBWaveBySource(input: {
  readonly tx: Pick<BackrunPendingTxEvent, "source" | "hash" | "bundleTxHashes"> &
    Partial<BackrunPendingTxEvent>;
  readonly wave: BackrunEvaluatedWave;
  readonly overlay: Pick<PublicPammOverlaySnapshotView, "streamName">;
  readonly checkOverlayStillValid: () => string | null;
  readonly pammOverlayDryRun?: boolean;
  readonly compliantMultiBuilderStreams?: ReadonlySet<string>;
  readonly mevBlockerExecutor?: Pick<
    MevBlockerExecutor,
    "dryRun" | "submitEvaluatedWave" | "enqueueEvaluatedWave"
  >;
  readonly servoExecutor?: Pick<ServoExecutor, "dryRun" | "submitEvaluatedWave">;
  readonly pammOverlayBuilderExecutor?: Pick<BuilderBundleExecutor, "enqueueEvaluatedWave">;
  readonly titanEuPammOverlayBuilderExecutor?: Pick<BuilderBundleExecutor, "enqueueEvaluatedWave">;
}): Promise<boolean> {
  if (input.tx.source === "mev-blocker") {
    if (
      !isCompliantMultiBuilderPammStream(
        input.overlay.streamName,
        input.compliantMultiBuilderStreams,
      )
    ) {
      return false;
    }
    if (input.wave.victimSource !== undefined && input.wave.victimSource !== "mev-blocker") {
      throw new Error(
        `MEV Blocker Bucket B channel isolation violation: refused wave source=${input.wave.victimSource}`,
      );
    }
    const mevExec = input.mevBlockerExecutor;
    if (!mevExec) {
      throw new Error("MEV Blocker Bucket B wave produced without MEV Blocker executor");
    }
    // Shadow mode (`SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE=shadow`) must never live-submit Bucket B.
    if (input.pammOverlayDryRun && !mevExec.dryRun) {
      return false;
    }
    const priorCheck = input.wave.checkQuoteValidity;
    // Disjoint replacement key so Bombora-only Bucket B never replaces universally-valid Bucket A.
    const isolatedWave: BackrunEvaluatedWave = {
      ...input.wave,
      victimSource: "mev-blocker",
      replacementUuid: `${input.wave.replacementUuid}:b-pamm`,
      ...(input.wave.replacementGroupKey
        ? { replacementGroupKey: `${input.wave.replacementGroupKey}:b-pamm` }
        : {}),
      checkQuoteValidity: () => priorCheck?.() ?? input.checkOverlayStillValid(),
    };
    const subRes =
      typeof mevExec.enqueueEvaluatedWave === "function"
        ? await mevExec.enqueueEvaluatedWave(isolatedWave)
        : await mevExec.submitEvaluatedWave(isolatedWave);
    return Boolean(subRes.accepted || subRes.dispatchStatus === "ws_sent");
  }

  if (input.tx.source === "servo") {
    if (
      !isCompliantMultiBuilderPammStream(
        input.overlay.streamName,
        input.compliantMultiBuilderStreams,
      )
    ) {
      return false;
    }
    if (input.wave.victimSource !== undefined && input.wave.victimSource !== "servo") {
      throw new Error(
        `SERVO Bucket B channel isolation violation: refused wave source=${input.wave.victimSource}`,
      );
    }
    const servoExec = input.servoExecutor;
    if (!servoExec) {
      throw new Error("SERVO Bucket B wave produced without SERVO executor");
    }
    if (input.pammOverlayDryRun && !servoExec.dryRun) {
      return false;
    }
    const priorCheck = input.wave.checkQuoteValidity;
    // Disjoint replacement key so Bombora-only Bucket B never replaces universally-valid Bucket A.
    const isolatedWave: BackrunEvaluatedWave = {
      ...input.wave,
      victimSource: "servo",
      replacementUuid: `${input.wave.replacementUuid}:b-pamm`,
      ...(input.wave.replacementGroupKey
        ? { replacementGroupKey: `${input.wave.replacementGroupKey}:b-pamm` }
        : {}),
      checkQuoteValidity: () => priorCheck?.() ?? input.checkOverlayStillValid(),
    };
    const subRes = await servoExec.submitEvaluatedWave(isolatedWave, input.tx.bundleTxHashes);
    return Boolean(subRes.accepted);
  }

  if (input.tx.source === "public-mempool") {
    if (input.wave.victimSource !== undefined && input.wave.victimSource !== "public-mempool") {
      throw new Error(
        `Public mempool Bucket B channel isolation violation: refused wave source=${input.wave.victimSource}`,
      );
    }
    const rawTx =
      (input.tx as BackrunPendingTxEvent).rawSignedTx ??
      serializeBackrunTxToRawHex(input.tx as BackrunPendingTxEvent) ??
      undefined;
    if (!rawTx) return false;
    const targetExec = /^titan-eu(?:-\d+)?$/i.test(input.overlay.streamName)
      ? input.titanEuPammOverlayBuilderExecutor
      : input.pammOverlayBuilderExecutor;
    if (!targetExec) return false;
    const subRes = await targetExec.enqueueEvaluatedWave(input.wave, rawTx, {
      dequeueGuard: input.checkOverlayStillValid,
    });
    return Boolean(subRes.accepted);
  }

  return false;
}

/**
 * Bounded queue that retains recently admitted large-swap victims across up to `maxDeltaBlocks`
 * (default `dH = 2`) new canonical heads (`N-1 -> N -> N+1`) so delayed-inclusion victims
 * (e.g. pending across block boundaries) are re-evaluated against fresh block `N` state.
 *
 * Hard safety invariants:
 *  - Strictly pruned against canonical block `N` mined tx hashes (`pruneMined` / `collectDueForHead`).
 *  - Strictly capped at `dH <= maxDeltaBlocks` from `originHeadNumber` (never drifts indefinitely).
 *  - Strictly deduped per `(txHash, headNumber)` so no victim is ever re-evaluated twice on the same head.
 *  - Strictly bounded (`maxPerBlock` / `maxTotal`), prioritizing larger-EV / higher-impact swaps.
 */
export interface PendingVictimReevalEntry {
  readonly tx: BackrunPendingTxEvent;
  readonly originHeadNumber: number;
  readonly impactedEdgeCount: number;
  readonly bestGrossWeth: bigint;
  readonly evaluatedHeads: Set<number>;
}

const NON_REEVAL_TERMINAL_OUTCOMES = new Set<string>([
  "stale_head",
  "sender_nonce_too_low",
  "victim_reverted",
]);

export class PendingVictimReevalQueue {
  private readonly maxPerBlock: number;
  private readonly maxTotal: number;
  private readonly maxDeltaBlocks: number;
  private readonly entries = new Map<string, PendingVictimReevalEntry>();

  constructor(opts?: {
    readonly maxPerBlock?: number;
    readonly maxTotal?: number;
    readonly maxDeltaBlocks?: number;
  }) {
    this.maxPerBlock = Math.max(1, Math.min(32, opts?.maxPerBlock ?? 10));
    this.maxTotal = Math.max(this.maxPerBlock, Math.min(64, opts?.maxTotal ?? 20));
    this.maxDeltaBlocks = Math.max(1, Math.min(3, opts?.maxDeltaBlocks ?? 2));
  }

  get size(): number {
    return this.entries.size;
  }

  recordEvaluatedVictim(input: {
    readonly tx: BackrunPendingTxEvent;
    readonly originHeadNumber: number;
    readonly impactedEdgeCount: number;
    readonly bestGrossWeth?: bigint;
    readonly outcome?: BackrunEvaluationOutcome | string;
  }): boolean {
    const src = input.tx.source;
    if (src !== "public-mempool" && src !== "mev-blocker" && src !== "servo") return false;
    if (!Number.isSafeInteger(input.originHeadNumber) || input.originHeadNumber <= 0) return false;
    const hashLower = input.tx.hash.toLowerCase();
    if (input.outcome && NON_REEVAL_TERMINAL_OUTCOMES.has(input.outcome)) {
      this.entries.delete(hashLower);
      return false;
    }
    if (input.impactedEdgeCount <= 0) return false;
    const bestGross = input.bestGrossWeth ?? 0n;
    const existing = this.entries.get(hashLower);
    if (existing) {
      existing.evaluatedHeads.add(input.originHeadNumber);
      const nextBestGross = bestGross > existing.bestGrossWeth ? bestGross : existing.bestGrossWeth;
      const nextImpacted = Math.max(existing.impactedEdgeCount, input.impactedEdgeCount);
      this.entries.set(hashLower, {
        tx: input.tx,
        originHeadNumber: Math.min(existing.originHeadNumber, input.originHeadNumber),
        impactedEdgeCount: nextImpacted,
        bestGrossWeth: nextBestGross,
        evaluatedHeads: existing.evaluatedHeads,
      });
      return true;
    }
    this.entries.set(hashLower, {
      tx: input.tx,
      originHeadNumber: input.originHeadNumber,
      impactedEdgeCount: input.impactedEdgeCount,
      bestGrossWeth: bestGross,
      evaluatedHeads: new Set<number>([input.originHeadNumber]),
    });
    this.trimToBounds();
    return this.entries.has(hashLower);
  }

  pruneMined(minedTxHashes: Iterable<string>): number {
    let pruned = 0;
    for (const raw of minedTxHashes) {
      if (this.entries.delete(raw.toLowerCase())) {
        pruned++;
      }
    }
    return pruned;
  }

  collectDueForHead(
    newHeadNumber: number,
    minedTxHashes?: Iterable<string>,
  ): BackrunPendingTxEvent[] {
    if (minedTxHashes) {
      this.pruneMined(minedTxHashes);
    }
    const candidates: PendingVictimReevalEntry[] = [];
    for (const [hash, entry] of [...this.entries.entries()]) {
      const delta = newHeadNumber - entry.originHeadNumber;
      if (delta > this.maxDeltaBlocks) {
        this.entries.delete(hash);
        continue;
      }
      if (delta <= 0 || entry.evaluatedHeads.has(newHeadNumber)) {
        continue;
      }
      candidates.push(entry);
    }
    candidates.sort((a, b) => {
      if (b.bestGrossWeth !== a.bestGrossWeth) return b.bestGrossWeth > a.bestGrossWeth ? 1 : -1;
      if (b.impactedEdgeCount !== a.impactedEdgeCount) return b.impactedEdgeCount - a.impactedEdgeCount;
      return b.tx.receivedAtMs - a.tx.receivedAtMs;
    });
    const due = candidates.slice(0, this.maxPerBlock);
    for (const entry of due) {
      entry.evaluatedHeads.add(newHeadNumber);
    }
    return due.map((e) => e.tx);
  }

  private trimToBounds(): void {
    if (this.entries.size <= this.maxTotal) return;
    const ranked = [...this.entries.entries()].sort(([, a], [, b]) => {
      if (b.bestGrossWeth !== a.bestGrossWeth) return b.bestGrossWeth > a.bestGrossWeth ? 1 : -1;
      if (b.impactedEdgeCount !== a.impactedEdgeCount) return b.impactedEdgeCount - a.impactedEdgeCount;
      return b.tx.receivedAtMs - a.tx.receivedAtMs;
    });
    for (let i = this.maxTotal; i < ranked.length; i++) {
      this.entries.delete(ranked[i]![0]);
    }
  }
}

/**
 * Starts the configured backrun trigger(s) (`mev-blocker`, `public-mempool`, or both in one
 * process sharing a single `BackrunVictimRuntime` and routing each victim to its own channel).
 */
export async function startPublicMempoolBackrunTrigger(input: {
  readonly runtime: LiveBlockScanRuntime;
  readonly ensureBackrunRuntime?: ProductionRuntime["ensureBackrunRuntime"];
  readonly provider: ethers.JsonRpcProvider;
  readonly rpcUrl: string;
  readonly wsUrl?: string;
  readonly executorAddress: string;
  readonly ownerAddress: string;
  /** Required only for live submission. */
  readonly signerPrivateKey?: string;
  readonly dryRun: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly evidence?: BuilderEvidenceSink;
  /** Optional shared unified ObservedOrderflowJournal injected by top-level runtime coordinator. */
  readonly sharedOrderflowJournal?: ObservedOrderflowJournal;
  /** Optional shared zero-blocking Rust Flight Recorder injected by top-level runtime coordinator. */
  readonly flightRecorder?: VictimFlightRecorder;
  readonly signal?: AbortSignal;
}): Promise<MevBlockerBackrunTrigger> {
  const { env } = input;
  const triggerConfig = parseBackrunTriggerConfig(env.SEARCHER_BACKRUN_TRIGGER);
  if (triggerConfig.mode === "off") {
    throw new Error("startPublicMempoolBackrunTrigger called with SEARCHER_BACKRUN_TRIGGER=off");
  }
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
          onError: (err) => console.log(`[searcher/orderflow-journal] error: ${err.message}`),
        })
      : undefined);

  const hasExtensionTriggers =
    triggerConfig.mode !== "off" &&
    triggerConfig.mode
      .split(",")
      .some(
        (tok) =>
          tok !== "mev-blocker" &&
          tok !== "public-mempool" &&
          tok !== "builder-state-stream" &&
          tok !== "servo" &&
          tok !== "mev-share",
      );
  if (
    triggerConfig.builderStateStream &&
    !triggerConfig.mevBlocker &&
    !triggerConfig.publicMempool &&
    !triggerConfig.servo &&
    !triggerConfig.mevShare &&
    !hasExtensionTriggers
  ) {
    const ssHandle = await startBuilderStateStreamTrigger({
      ...input,
      sharedOrderflowJournal: orderflowJournal,
      recordHeadInOrderflowJournal: true,
    });
    return {
      victimRuntime: ssHandle.victimRuntime,
      getStateStreamConnectionFlags: ssHandle.getStateStreamConnectionFlags,
      metrics: () => ssHandle.metrics(),
      async stop() {
        await ssHandle.stop().catch(() => {});
        if (ownsOrderflowJournal) {
          await orderflowJournal?.close().catch(() => {});
        }
      },
    };
  }
  if (triggerConfig.mevBlocker && !triggerConfig.publicMempool && !triggerConfig.servo && !triggerConfig.mevShare && !hasExtensionTriggers) {
    let stateStreamHandle: MevBlockerBackrunTrigger | undefined;
    let failureSsFlags: ReturnType<NonNullable<MevBlockerBackrunTrigger["getStateStreamConnectionFlags"]>> | undefined;
    const mevHandle = await startMevBlockerBackrunTrigger({
      ...input,
      sharedOrderflowJournal: orderflowJournal,
      pammOverlayMode: triggerConfig.builderStateStream
        ? parsePublicMempoolPammOverlayMode(env)
        : "off",
      getStateStreamConnectionFlags: () =>
        stateStreamHandle?.getStateStreamConnectionFlags?.() ?? failureSsFlags,
    });
    if (!triggerConfig.builderStateStream) {
      return {
        victimRuntime: mevHandle.victimRuntime,
        isConnected: mevHandle.isConnected,
        metrics: () => mevHandle.metrics(),
        async stop() {
          await mevHandle.stop().catch(() => {});
          if (ownsOrderflowJournal) {
            await orderflowJournal?.close().catch(() => {});
          }
        },
      };
    }
    const recordMevAndSsFlags = (): void => {
      const currentHead = mevHandle.victimRuntime.currentHead();
      if (!currentHead || !orderflowJournal) return;
      const ssFlags = stateStreamHandle?.getStateStreamConnectionFlags?.() ?? failureSsFlags;
      const mevSpan2 =
        resolveBackrunChannelConfig({ env, channel: "mev-blocker" }).targetBlockSpan >= 2;
      orderflowJournal.recordHeadObserved({
        headBlock: currentHead.number,
        blockHash: currentHead.hash,
        flags: {
          mevBlockerConnected: mevHandle.isConnected?.() ?? false,
          publicMempoolConnected: false,
          publicMempoolSpan2: false,
          mevBlockerSpan2: mevSpan2,
          stateStreamBomboraConnected: ssFlags?.bomboraConnected ?? false,
          stateStreamTitanEuConnected: ssFlags?.titanEuConnected ?? false,
          stateStreamOtherConnected: ssFlags?.otherConnected ?? false,
        },
      });
    };
    try {
      stateStreamHandle = await startBuilderStateStreamTrigger({
        ...input,
        sharedVictimRuntime: mevHandle.victimRuntime,
        sharedOrderflowJournal: orderflowJournal,
        recordHeadInOrderflowJournal: false,
        skipStartupSync: true,
        onBeforeFailureCleanup: (flags) => {
          failureSsFlags = flags;
        },
      });
    } catch (err) {
      try {
        recordMevAndSsFlags();
      } catch {
        // Ignore journal failure during startup teardown.
      }
      await mevHandle.stop().catch(() => {});
      if (ownsOrderflowJournal) {
        await orderflowJournal?.close().catch(() => {});
      }
      throw err;
    }
    recordMevAndSsFlags();
    return {
      victimRuntime: mevHandle.victimRuntime,
      isConnected: mevHandle.isConnected,
      getStateStreamConnectionFlags: stateStreamHandle.getStateStreamConnectionFlags,
      metrics: () => ({
        ...mevHandle.metrics(),
        mode: triggerConfig.mode,
        builderStateStream: stateStreamHandle!.metrics(),
      }),
      async stop() {
        await stateStreamHandle?.stop().catch(() => {});
        await mevHandle.stop().catch(() => {});
        if (ownsOrderflowJournal) {
          await orderflowJournal?.close().catch(() => {});
        }
      },
    };
  }

  const allowLive = env.SEARCHER_BACKRUN_ALLOW_LIVE === "1";
  if (!input.dryRun) {
    if (!env.SEARCHER_LIVE_SESSION_PATH?.trim() || !env.SEARCHER_LIVE_SESSION_ID?.trim()) {
      throw new Error(
        "live backrun submission requires SEARCHER_LIVE_SESSION_PATH and SEARCHER_LIVE_SESSION_ID (bounded-live permit)",
      );
    }
    if (!allowLive) {
      throw new Error("live backrun submission requires SEARCHER_BACKRUN_ALLOW_LIVE=1");
    }
    if (!input.signerPrivateKey) {
      throw new Error("live backrun submission requires a signer key");
    }
  }

  const apiKey = triggerConfig.mevBlocker ? env.MEV_BLOCKER_KEY?.trim() : undefined;
  if (triggerConfig.mevBlocker && !apiKey) {
    throw new Error("SEARCHER_BACKRUN_TRIGGER with mev-blocker requires MEV_BLOCKER_KEY");
  }
  const servoApiKey = triggerConfig.servo ? env.SERVO_API_KEY?.trim() : undefined;
  if (triggerConfig.servo && !servoApiKey) {
    throw new Error("SEARCHER_BACKRUN_TRIGGER with servo requires SERVO_API_KEY");
  }

  const settings = parsePublicMempoolTriggerEnv({
    env,
    rpcUrl: input.rpcUrl,
    fallbackWsUrl: input.wsUrl,
  });
  if (
    triggerConfig.publicMempool &&
    settings.pammOverlayMode === "live" &&
    !triggerConfig.builderStateStream
  ) {
    throw new Error(
      "SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM=1 requires builder-state-stream in SEARCHER_BACKRUN_TRIGGER",
    );
  }

  const secrets = {
    ...(apiKey ? { apiKey } : {}),
    ...(servoApiKey ? { servoApiKey } : {}),
    rpcUrl: settings.wsUrl,
    ...(input.signerPrivateKey ? { privateKey: input.signerPrivateKey } : {}),
  };
  const safe = (msg: string) =>
    scrubBackrunSecrets(scrubBackrunSecrets(msg, { rpcUrl: input.rpcUrl }), secrets);
  const log = (line: string) => console.log(`[searcher/backrun-mempool] ${safe(line)}`);
  const ownerAddress = input.ownerAddress.toLowerCase();

  let indirectCallerTracker: IndirectCallerTracker | undefined;
  let admissionFilter: PublicMempoolAdmissionFilter | undefined;
  let unsubscribeCanonicalLogs: (() => void) | undefined;
  const pendingReevalQueue = new PendingVictimReevalQueue({ maxPerBlock: 10, maxTotal: 20, maxDeltaBlocks: 2 });
  const recentMinedTxHashesByBlock = new Map<number, ReadonlySet<string>>();
  let pendingVictimReevalEnqueued = 0;
  if (triggerConfig.publicMempool) {
    const touchSet = buildPublicMempoolTouchAddressSet({
      runtimeRoot: input.runtime.strictRuntimeRoot(),
      claimRegistry: input.runtime.claimRegistry,
    });
    indirectCallerTracker = new IndirectCallerTracker({
      triggerAddresses: touchSet.learnTriggerAddresses,
      directAddresses: touchSet.addresses,
      maxEntries: settings.learnedCallersMaxEntries,
      seedPath: settings.indirectCallersSeedPath,
      persistPath: settings.learnedCallersPath,
      persistMinIntervalMs: 15_000,
      onLog: (level, msg) => {
        const line = `[searcher/indirect-callers] ${safe(msg)}`;
        if (level === "error") console.error(line);
        else if (level === "warn") console.warn(line);
        else console.log(line);
      },
    });
    admissionFilter = new PublicMempoolAdmissionFilter({
      addresses: touchSet.addresses,
      breakdown: touchSet.breakdown,
      indirectCallerTracker,
    });
    input.flightRecorder?.setKnownCatalogAddresses(admissionFilter.touchAddresses);
    input.flightRecorder?.setRedactor(safe);
    log(
      `admission prefilter ready touchAddresses=${admissionFilter.touchAddresses.size} ` +
        `poolsAndDeps=${admissionFilter.breakdown.poolAndDependencyCount} ` +
        `claimDeps=${admissionFilter.breakdown.claimDependencyCount} ` +
        `intake=${admissionFilter.breakdown.canonicalIntakeCount} ` +
        `routers=${admissionFilter.breakdown.forceIncludeRouterCount} ` +
        `learnedCallers=${indirectCallerTracker.size} seededCallers=${indirectCallerTracker.seededCount}`,
    );
  }
  unsubscribeCanonicalLogs = input.runtime.onCanonicalBlockLogs((event) => {
    indirectCallerTracker?.observeCanonicalBlock({
      blockNumber: event.blockNumber,
      logs: event.logs,
      txTargetsByHash: event.txTargetsByHash,
    });
    const minedSet = new Set<string>();
    if (event.txTargetsByHash) {
      for (const h of event.txTargetsByHash.keys()) {
        minedSet.add(h.toLowerCase());
      }
    }
    for (const entry of event.logs) {
      if (entry.transactionHash) {
        minedSet.add(entry.transactionHash.toLowerCase());
      }
    }
    if (minedSet.size > 0) {
      recentMinedTxHashesByBlock.set(event.blockNumber, minedSet);
      for (const blk of recentMinedTxHashesByBlock.keys()) {
        if (blk < event.blockNumber - 6) recentMinedTxHashesByBlock.delete(blk);
      }
      pendingReevalQueue.pruneMined(minedSet);
    }
  });

  const mevTargetBlockSpan: BackrunTargetBlockSpan = resolveBackrunChannelConfig({
    env,
    channel: "mev-blocker",
  }).targetBlockSpan;
  const servoTargetBlockSpan: BackrunTargetBlockSpan = resolveBackrunChannelConfig({
    env,
    channel: "servo",
  }).targetBlockSpan;
  const mevShareTargetBlockSpan: BackrunTargetBlockSpan = resolveBackrunChannelConfig({
    env,
    channel: "mev-share",
  }).targetBlockSpan;

  let victimRuntime: BackrunVictimRuntime | undefined;
  const ownerStateReader = createPinnedOwnerStateReader({
    provider: input.provider,
    ownerAddress,
    getCurrentHead: () => victimRuntime?.currentHead(),
  });

  const orderflowObserver = createOrderflowObserver({
    orderflowJournal,
    flightRecorder: input.flightRecorder,
    getCurrentHeadBlock: () => victimRuntime?.currentHead()?.number ?? 0,
  });

  const publicCollector = triggerConfig.publicMempool
    ? new PublicMempoolWsCollector({
        wsUrl: settings.wsUrl,
        httpRpcUrl: input.rpcUrl,
        admissionFilter: admissionFilter!,
        requireRawSignedTx: !input.dryRun,
        maxDispatchQueueSize: settings.queueSize,
        onOrderflowObserved: orderflowObserver.onOrderflowObserved,
        onLog: (level, msg) => {
          const line = `[searcher/public-mempool-source] ${safe(msg)}`;
          if (level === "error") console.error(line);
          else if (level === "warn") console.warn(line);
          else console.log(line);
        },
      })
    : undefined;

  const mevCollector = triggerConfig.mevBlocker
    ? new MevBlockerWsCollector({
        ...(env.MEV_BLOCKER_WS_URL ? { wsUrl: env.MEV_BLOCKER_WS_URL } : {}),
        apiKey: apiKey!,
        onOrderflowObserved: orderflowObserver.onOrderflowObserved,
        onLog: (level, msg) => {
          const line = `[searcher/backrun-source] ${safe(msg)}`;
          if (level === "error") console.error(line);
          else if (level === "warn") console.warn(line);
          else console.log(line);
        },
      })
    : undefined;

  const servoCollector = triggerConfig.servo
    ? new ServoWsCollector({
        ...(env.SERVO_WS_URL ? { wsUrl: env.SERVO_WS_URL } : {}),
        ...(env.SERVO_HTTP_URL ? { httpUrl: env.SERVO_HTTP_URL } : {}),
        apiKey: servoApiKey!,
        onOrderflowObserved: orderflowObserver.onOrderflowObserved,
        onLog: (level, msg) => {
          const line = `[searcher/servo-source] ${safe(msg)}`;
          if (level === "error") console.error(line);
          else if (level === "warn") console.warn(line);
          else console.log(line);
        },
      })
    : undefined;

  const mevShareCollector = triggerConfig.mevShare
    ? new MevShareSseCollector({
        ...(env.MEV_SHARE_SSE_URL ? { sseUrl: env.MEV_SHARE_SSE_URL } : {}),
        onOrderflowObserved: orderflowObserver.onOrderflowObserved,
        onLog: (level, msg) => {
          const line = `[searcher/mev-share-source] ${safe(msg)}`;
          if (level === "error") console.error(line);
          else if (level === "warn") console.warn(line);
          else console.log(line);
        },
      })
    : undefined;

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

  const publicBuilderOptions = triggerConfig.publicMempool
    ? ({
        builders: settings.builders,
        evidence: input.evidence,
        dryRun: input.dryRun,
        allowLiveSubmission: !input.dryRun && allowLive,
        allowOurTxRevert: settings.allowOurTxRevert,
        targetBlockSpan: settings.targetBlockSpan,
        minNetProfitWei: settings.minNetProfitWei,
        profitMode,
        shadowLogPath: settings.shadowLogPath,
        ...(input.dryRun || !input.signerPrivateKey ? {} : { signerPrivateKey: input.signerPrivateKey }),
        executorAddress: input.executorAddress,
        redactionSecrets: secrets,
        ...(env.SEARCHER_CREDIT_LIVE_MARKER_PATH
          ? { creditLiveMarkerPath: env.SEARCHER_CREDIT_LIVE_MARKER_PATH }
          : {}),
        resolveEdgeForStandingGuard,
        getCurrentHead: () => victimRuntime?.currentHead(),
        ...backrunSigningState(input.provider, ownerStateReader),
        onLog: (level, msg) => {
          const line = `[searcher/builder-channel] ${safe(msg)}`;
          if (level === "error") console.error(line);
          else if (level === "warn") console.warn(line);
          else console.log(line);
        },
      } satisfies ConstructorParameters<typeof BuilderBundleExecutor>[0])
    : undefined;
  const builderExecutor = publicBuilderOptions
    ? new BuilderBundleExecutor({ ...publicBuilderOptions, replacementDomain: "public-a" })
    : undefined;

  const pammOverlayEffectiveDryRun = input.dryRun || settings.pammOverlayMode !== "live";
  const pammOverlayBuilderExecutor =
    triggerConfig.publicMempool && settings.pammOverlayMode !== "off"
      ? new BuilderBundleExecutor({
          bundleMode: "victim-backrun",
          replacementDomain: "public-b-pamm",
          builders: settings.pammOverlayBuilders,
          httpTimeoutMs: settings.pammOverlayHttpTimeoutMs,
          evidence: input.evidence,
          dryRun: pammOverlayEffectiveDryRun,
          allowLiveSubmission: !pammOverlayEffectiveDryRun && allowLive,
          // Hard-locked safety invariants for Bucket B: N+1 only (span=1), 0 revertingTxHashes!
          allowOurTxRevert: false,
          targetBlockSpan: 1,
          minNetProfitWei: settings.minNetProfitWei,
          profitMode,
          shadowLogPath: settings.pammOverlayShadowLogPath,
          ...(pammOverlayEffectiveDryRun || !input.signerPrivateKey
            ? {}
            : { signerPrivateKey: input.signerPrivateKey }),
          executorAddress: input.executorAddress,
          redactionSecrets: secrets,
          ...(env.SEARCHER_CREDIT_LIVE_MARKER_PATH
            ? { creditLiveMarkerPath: env.SEARCHER_CREDIT_LIVE_MARKER_PATH }
            : {}),
          resolveEdgeForStandingGuard,
          getCurrentHead: () => victimRuntime?.currentHead(),
          ...backrunSigningState(input.provider, ownerStateReader),
          onLog: (level, msg) => {
            const line = `[searcher/pamm-overlay-channel] ${safe(msg)}`;
            if (level === "error") console.error(line);
            else if (level === "warn") console.warn(line);
            else console.log(line);
          },
        })
      : undefined;

  const titanEuPammOverlayBuilderExecutor =
    triggerConfig.publicMempool && settings.pammOverlayMode !== "off"
      ? new BuilderBundleExecutor({
          bundleMode: "victim-backrun",
          replacementDomain: "public-b-pamm:titan-eu",
          builders: settings.titanEuPammOverlayBuilders,
          httpTimeoutMs: settings.titanEuPammOverlayHttpTimeoutMs,
          evidence: input.evidence,
          dryRun: pammOverlayEffectiveDryRun,
          allowLiveSubmission: !pammOverlayEffectiveDryRun && allowLive,
          // Hard-locked safety invariants for Bucket B: N+1 only (span=1), 0 revertingTxHashes!
          allowOurTxRevert: false,
          targetBlockSpan: 1,
          minNetProfitWei: settings.minNetProfitWei,
          profitMode,
          shadowLogPath: settings.pammOverlayShadowLogPath,
          ...(pammOverlayEffectiveDryRun || !input.signerPrivateKey
            ? {}
            : { signerPrivateKey: input.signerPrivateKey }),
          executorAddress: input.executorAddress,
          redactionSecrets: secrets,
          ...(env.SEARCHER_CREDIT_LIVE_MARKER_PATH
            ? { creditLiveMarkerPath: env.SEARCHER_CREDIT_LIVE_MARKER_PATH }
            : {}),
          resolveEdgeForStandingGuard,
          getCurrentHead: () => victimRuntime?.currentHead(),
          ...backrunSigningState(input.provider, ownerStateReader),
          onLog: (level, msg) => {
            const line = `[searcher/pamm-overlay-channel:titan-eu] ${safe(msg)}`;
            if (level === "error") console.error(line);
            else if (level === "warn") console.warn(line);
            else console.log(line);
          },
        })
      : undefined;

  const mevExecutor = mevCollector
    ? new MevBlockerExecutor({
        transport: {
          endpointUrl: mevCollector.wsUrl,
          isConnected: () => mevCollector.isConnected(),
          sendBundleOverWs: (p) => mevCollector.sendBundleOverWs(p),
          cancelBundleOverWs: (u) => mevCollector.cancelBundleOverWs(u),
        },
        dryRun: input.dryRun,
        allowLiveSubmission: !input.dryRun && allowLive,
        targetBlockSpan: mevTargetBlockSpan,
        minNetProfitWei: settings.minNetProfitWei,
        profitMode,
        shadowLogPath: env.SEARCHER_BACKRUN_SHADOW_LOG ?? join(process.cwd(), "logs", "backrun-shadow.jsonl"),
        ...(input.dryRun || !input.signerPrivateKey ? {} : { signerPrivateKey: input.signerPrivateKey }),
        executorAddress: input.executorAddress,
        redactionSecrets: secrets,
        ...(env.SEARCHER_CREDIT_LIVE_MARKER_PATH
          ? { creditLiveMarkerPath: env.SEARCHER_CREDIT_LIVE_MARKER_PATH }
          : {}),
        resolveEdgeForStandingGuard,
        getCurrentHead: () => victimRuntime?.currentHead(),
        ...backrunSigningState(input.provider, ownerStateReader),
        onLog: (level, msg) => {
          const line = `[searcher/backrun-channel] ${safe(msg)}`;
          if (level === "error") console.error(line);
          else if (level === "warn") console.warn(line);
          else console.log(line);
        },
      })
    : undefined;

  const defaultServoShadowFile = PRODUCTION_ORDERFLOW_SOURCE_REGISTRY.servo.shadowLogFile;
  if (!defaultServoShadowFile) {
    throw new Error("missing servo shadowLogFile in PRODUCTION_ORDERFLOW_SOURCE_REGISTRY");
  }
  const servoShadowLogPath =
    env.SEARCHER_SERVO_SHADOW_LOG?.trim() ||
    (env.SEARCHER_BACKRUN_SHADOW_LOG?.trim()
      ? join(dirname(env.SEARCHER_BACKRUN_SHADOW_LOG.trim()), defaultServoShadowFile)
      : join(process.cwd(), "logs", defaultServoShadowFile));
  const servoExecutor = servoCollector
    ? new ServoExecutor({
        transport: {
          endpointUrl: servoCollector.wsUrl,
          sendBundle: (p) => servoCollector.sendBundleOverWs(p),
        },
        dryRun: input.dryRun,
        allowLiveSubmission: !input.dryRun && allowLive,
        targetBlockSpan: servoTargetBlockSpan,
        minNetProfitWei: settings.minNetProfitWei,
        profitMode,
        shadowLogPath: servoShadowLogPath,
        ...(input.dryRun || !input.signerPrivateKey ? {} : { signerPrivateKey: input.signerPrivateKey }),
        executorAddress: input.executorAddress,
        redactionSecrets: secrets,
        ...(env.SEARCHER_CREDIT_LIVE_MARKER_PATH
          ? { creditLiveMarkerPath: env.SEARCHER_CREDIT_LIVE_MARKER_PATH }
          : {}),
        resolveEdgeForStandingGuard,
        getCurrentHead: () => victimRuntime?.currentHead(),
        ...backrunSigningState(input.provider, ownerStateReader),
        onLog: (level, msg) => {
          const line = `[searcher/servo-channel] ${safe(msg)}`;
          if (level === "error") console.error(line);
          else if (level === "warn") console.warn(line);
          else console.log(line);
        },
      })
    : undefined;

  const defaultMevShareShadowFile = PRODUCTION_ORDERFLOW_SOURCE_REGISTRY["mev-share"].shadowLogFile;
  if (!defaultMevShareShadowFile) {
    throw new Error("missing mev-share shadowLogFile in PRODUCTION_ORDERFLOW_SOURCE_REGISTRY");
  }
  const mevShareShadowLogPath =
    env.SEARCHER_MEV_SHARE_SHADOW_LOG?.trim() ||
    (env.SEARCHER_BACKRUN_SHADOW_LOG?.trim()
      ? join(dirname(env.SEARCHER_BACKRUN_SHADOW_LOG.trim()), defaultMevShareShadowFile)
      : join(process.cwd(), "logs", defaultMevShareShadowFile));
  const mevShareRecordFramesEnabled = env.SEARCHER_MEV_SHARE_RECORD_FRAMES?.trim() !== "0";
  const mevShareFramesLogPath =
    env.SEARCHER_MEV_SHARE_FRAMES_LOG?.trim() ||
    join(dirname(mevShareShadowLogPath), "mev-share-frames.jsonl");
  const mevShareFramesRecorder =
    mevShareCollector && mevShareRecordFramesEnabled
      ? new LiveMevShareFrameRecorder({ filePath: mevShareFramesLogPath })
      : undefined;
  const mevShareExecutor = mevShareCollector
    ? new MevShareExecutor({
        ...(env.MEV_SHARE_RELAY_URL ? { relayUrl: env.MEV_SHARE_RELAY_URL } : {}),
        evidence: input.evidence,
        dryRun: input.dryRun,
        allowLiveSubmission: !input.dryRun && allowLive,
        targetBlockSpan: mevShareTargetBlockSpan,
        minNetProfitWei: settings.minNetProfitWei,
        profitMode,
        shadowLogPath: mevShareShadowLogPath,
        ...(input.dryRun || !input.signerPrivateKey ? {} : { signerPrivateKey: input.signerPrivateKey }),
        executorAddress: input.executorAddress,
        redactionSecrets: secrets,
        ...(env.SEARCHER_CREDIT_LIVE_MARKER_PATH
          ? { creditLiveMarkerPath: env.SEARCHER_CREDIT_LIVE_MARKER_PATH }
          : {}),
        resolveEdgeForStandingGuard,
        getCurrentHead: () => victimRuntime?.currentHead(),
        ...backrunSigningState(input.provider, ownerStateReader),
        onLog: (level, msg) => {
          const line = `[searcher/mev-share-channel] ${safe(msg)}`;
          if (level === "error") console.error(line);
          else if (level === "warn") console.warn(line);
          else console.log(line);
        },
      })
    : undefined;

  const sharedCollectorView: Pick<
    BackrunCollector,
    "recordBlockRevert" | "isKnownBlockRevert" | "getPendingSenderTx"
  > = {
    recordBlockRevert(blockNumber, tx) {
      publicCollector?.recordBlockRevert(blockNumber, tx);
      mevCollector?.recordBlockRevert(blockNumber, tx);
      servoCollector?.recordBlockRevert(blockNumber, tx);
    },
    isKnownBlockRevert(blockNumber, tx) {
      return (
        (publicCollector?.isKnownBlockRevert(blockNumber, tx) ?? false) ||
        (mevCollector?.isKnownBlockRevert(blockNumber, tx) ?? false) ||
        (servoCollector?.isKnownBlockRevert(blockNumber, tx) ?? false)
      );
    },
    getPendingSenderTx(from, nonce, source) {
      if (source === "public-mempool") {
        return publicCollector?.getPendingSenderTx(from, nonce);
      }
      if (source === "mev-blocker") {
        return mevCollector?.getPendingSenderTx(from, nonce);
      }
      if (source === "servo") {
        return servoCollector?.getPendingSenderTx(from, nonce);
      }
      return undefined;
    },
  };

  const ownsVictimRuntime = !input.ensureBackrunRuntime;
  let initialHead;
  const stopCatchupProgress = startCatchupProgressHeartbeat({ log, mode: triggerConfig.mode });
  try {
    const synced = await prepareSynchronizedVictimRuntime({
      runtime: input.runtime,
      signal: input.signal,
      createVictimRuntime: () =>
        input.ensureBackrunRuntime
          ? input.ensureBackrunRuntime({
              provider: input.provider,
              rpcUrl: input.rpcUrl,
              executorAddress: input.executorAddress,
              ownerAddress,
              dryRun: input.dryRun,
              collector: sharedCollectorView,
              minNetProfitWei: settings.minNetProfitWei,
              log,
            })
          : createBackrunVictimRuntime({
              runtime: input.runtime,
              provider: input.provider,
              rpcUrl: input.rpcUrl,
              executorAddress: input.executorAddress,
              ownerAddress,
              dryRun: input.dryRun,
              collector: sharedCollectorView,
              minNetProfitWei: settings.minNetProfitWei,
              log,
            }),
    });
    victimRuntime = synced.victimRuntime;
    initialHead = synced.syncedHead;
    assertStartupBoundedLivePermit({
      effectiveDryRun: input.dryRun,
      ownerAddress,
      executorAddress: input.executorAddress,
      targetBlock: initialHead.number + 1,
      profitMode,
      label: "backrun",
    });
  } catch (err) {
    if (ownsOrderflowJournal) {
      await orderflowJournal?.close().catch(() => {});
    }
    indirectCallerTracker?.flush();
    if (ownsVictimRuntime) {
      await victimRuntime?.shutdown().catch(() => {});
    }
    throw err;
  } finally {
    stopCatchupProgress();
  }

  const publicQuotes = publicBuilderOptions
    ? startPublicQuoteStream(victimRuntime, publicBuilderOptions, env)
    : undefined;
  const outcomeCounts = new Map<BackrunEvaluationOutcome, number>();
  const bucketBDecisionCounts = new Map<BucketBDecisionReason, number>();
  const bucketBFunnel = {
    eligibleVictims: 0,
    freshOverlay: 0,
    victimEdgeMatched: 0,
    passiveEdgeMatched: 0,
    cycles: 0,
    simulationPassed: 0,
    abDominance: 0,
    enqueueAccepted: 0,
  };
  const evalMs: number[] = [];
  const queue: { tx: BackrunPendingTxEvent; queuedAtMs: number }[] = [];
  const mevShareQueue: {
    event: MevShareHintEvent;
    stateDiff: ReturnType<typeof decodeMevShareLogsToStateDiff>["stateDiff"];
    triggeredEdgeIds: readonly string[];
    disabledOverlayEdgeIds?: readonly string[];
    queuedAtMs: number;
  }[] = [];
  let mevShareSeq = 0;
  let mevShareAdmittedCount = 0;
  let mevShareFilteredCount = 0;
  let active = 0;
  let noHeadDropped = 0;
  let queueDroppedOldest = 0;
  let stopped = false;
  let lastHeadNumber = -1;
  let lastHeadHash = "";

  const drain = (): void => {
    while (!stopped && active < settings.concurrency && queue.length > 0) {
      const { tx, queuedAtMs } = queue.shift()!;
      const evalStartedAtMs = Date.now();
      let firstWaveReadyAtMs: number | undefined;
      const traceId = input.flightRecorder?.allocateTraceId() ?? 0;
      const preEvalHead = victimRuntime?.currentHead();
      const preEvalOverlayEpoch = victimRuntime?.graph.currentSourceGeneration ?? preEvalHead?.number;
      active++;
      void victimRuntime!
        .evaluate({
          tx,
          ...(tx.bundlePrefixTxs && tx.bundlePrefixTxs.length > 0
            ? {
                blockPrefixTxs: tx.bundlePrefixTxs,
                skipSenderNonceCheck: true,
              }
            : {}),
          onWaveReady: async (wave) => {
            firstWaveReadyAtMs ??= Date.now();
            try {
              await routeBackrunWaveBySource({
                tx,
                wave,
                mevBlockerExecutor: mevExecutor,
                servoExecutor,
                builderExecutor,
              });
              // Record S9 AFTER wire dispatch so telemetry never delays or aborts live submission.
              input.flightRecorder?.record({
                traceId,
                targetBlock: wave.targetBlock,
                stageId: STAGE_ID.S9_SIGN_WIRE,
                source: tx.source,
                stallCode: STALL_CODE.SUBMITTED_TO_BUILDER,
                terminal: true,
                elapsedUs: Math.max(0, Math.round((firstWaveReadyAtMs - tx.receivedAtMs) * 1000)),
                victimKey: tx.hash,
                payload: {
                  victimTxHash: tx.hash.toLowerCase(),
                  winningWave: {
                    wave: wave.wave,
                    replacementUuid: wave.replacementUuid,
                    grossProfitWei: wave.expectedGrossProfitWeth.toString(),
                    coinbaseBidWei: wave.coinbaseBidWei.toString(),
                    expectedNetProfitWei: wave.expectedNetProfitWei.toString(),
                    gasUsed: wave.gasUsed.toString(),
                    edgeIds: wave.edgeIds,
                  },
                },
              });
            } catch (wireErr) {
              input.flightRecorder?.record({
                traceId,
                targetBlock: wave.targetBlock,
                stageId: STAGE_ID.S9_SIGN_WIRE,
                source: tx.source,
                stallCode: STALL_CODE.FAIL_BUILDER_CONN_RESET,
                terminal: true,
                elapsedUs: Math.max(0, Math.round((Date.now() - tx.receivedAtMs) * 1000)),
                victimKey: tx.hash,
                payload: {
                  victimTxHash: tx.hash.toLowerCase(),
                  errorMessage: safe(wireErr instanceof Error ? wireErr.message : String(wireErr)),
                },
              });
              throw wireErr;
            }
          },
          ...((tx.source === "public-mempool" && pammOverlayBuilderExecutor) ||
          (tx.source === "mev-blocker" &&
            mevExecutor &&
            settings.pammOverlayMode !== "off" &&
            triggerConfig.builderStateStream) ||
          (tx.source === "servo" &&
            servoExecutor &&
            settings.pammOverlayMode !== "off" &&
            triggerConfig.builderStateStream)
            ? {
                publicBucketB: {
                  getFreshOverlay: (h) => {
                    const list = filterBucketBOverlaysForVictimSource(
                      tx.source,
                      victimRuntime!.getFreshBlockPropAmmOverlays(h, {
                        requireTrustedMetadata: !pammOverlayEffectiveDryRun,
                      }),
                    );
                    return list[0] ?? null;
                  },
                  getFreshOverlays: (h) =>
                    filterBucketBOverlaysForVictimSource(
                      tx.source,
                      victimRuntime!.getFreshBlockPropAmmOverlays(h, {
                        requireTrustedMetadata: !pammOverlayEffectiveDryRun,
                      }),
                    ),
                  onBucketBWaveReady: async (wave, ctx) =>
                    routeBucketBWaveBySource({
                      tx,
                      wave,
                      overlay: ctx.overlay,
                      checkOverlayStillValid: ctx.checkOverlayStillValid,
                      pammOverlayDryRun: pammOverlayEffectiveDryRun,
                      mevBlockerExecutor: mevExecutor,
                      servoExecutor,
                      pammOverlayBuilderExecutor,
                      titanEuPammOverlayBuilderExecutor,
                    }),
                },
              }
            : {}),
        })
        .then((report) => {
          outcomeCounts.set(report.outcome, (outcomeCounts.get(report.outcome) ?? 0) + 1);
          if (input.flightRecorder) {
            const { stageId, stallCode } = classifyEvaluationOutcome(report.outcome, {
              hasR2Timing: report.timingsMs.round2 !== undefined,
              hasR3aTiming: report.timingsMs.round3a !== undefined,
            });
            if (isZeroPayloadStageDrop(stageId, stallCode)) {
              input.flightRecorder.recordDroppedStage({
                traceId,
                timestampNs: BigInt(Math.max(0, Math.trunc(tx.receivedAtMs))) * 1_000_000n,
                elapsedUs: Math.max(0, Math.round(report.timingsMs.total * 1000)),
                targetBlock: report.targetBlock,
                stageId,
                source: tx.source,
                stallCode,
                terminal: true,
                victimKey: tx.hash,
              });
            } else {
              const anchorHeadNum = report.winningWave?.originHeadNumber ?? preEvalHead?.number;
              const anchorHeadHash = report.winningWave?.parentBlockHash ?? preEvalHead?.hash;
              input.flightRecorder.recordVictimEvaluation({
                traceId,
                source: tx.source,
                txHash: tx.hash,
                from: tx.from,
                to: tx.to,
                selector: tx.data && tx.data.length >= 10 ? tx.data.slice(0, 10).toLowerCase() : "0x",
                report,
                receivedAtMs: tx.receivedAtMs,
                queuedAtMs,
                evalStartedAtMs,
                firstWaveReadyAtMs,
                anchors: {
                  ...(tx.rawSignedTx ? { rawTxHex: tx.rawSignedTx } : {}),
                  ...(anchorHeadNum !== undefined ? { parentBlockNumber: anchorHeadNum } : {}),
                  ...(anchorHeadHash ? { parentBlockHash: anchorHeadHash } : {}),
                  ...(preEvalHead ? { targetBlockTimestamp: preEvalHead.timestamp + 12 } : {}),
                  ...(preEvalOverlayEpoch !== undefined ? { overlayEpochId: preEvalOverlayEpoch } : {}),
                  runtimeParams: {
                    minNetProfitWei: settings.minNetProfitWei.toString(),
                  },
                },
              });
            }
          }
          if (
            (tx.source === "public-mempool" || tx.source === "mev-blocker" || tx.source === "servo") &&
            report.impact &&
            report.impact.triggeredEdgeIds.length > 0
          ) {
            if (tx.source === "public-mempool") {
              publicQuotes?.learn(report.impact.triggeredEdgeIds);
            }
            bucketBFunnel.eligibleVictims++;
            if ((report.probedEdgesCount ?? 0) > 0) {
              bucketBFunnel.victimEdgeMatched++;
            }
          }
          if (report.bucketB) {
            const b = report.bucketB;
            bucketBDecisionCounts.set(
              b.decision,
              (bucketBDecisionCounts.get(b.decision) ?? 0) + 1,
            );
            if (b.decision !== "skipped_no_fresh_overlay" && b.decision !== "skipped_not_public_mempool" && b.decision !== "skipped_multi_tx_prefix" && b.decision !== "skipped_concurrency_busy") {
              bucketBFunnel.freshOverlay++;
            }
            if (b.passiveQuotesCount > 0) {
              bucketBFunnel.passiveEdgeMatched++;
            }
            if (b.overlayCandidatesCount > 0) {
              bucketBFunnel.cycles++;
            }
            if (b.bestBWave !== undefined) {
              bucketBFunnel.simulationPassed++;
            }
            if (b.decision === "submitted_dual_dominant" || b.decision === "submitted_a_no_solution") {
              bucketBFunnel.abDominance++;
            }
            if (b.enqueueAccepted) {
              bucketBFunnel.enqueueAccepted++;
            }
          }
          evalMs.push(report.timingsMs.total);
          if (evalMs.length > 2000) evalMs.shift();
          if (report.onChainNonce !== undefined) {
            if (tx.source === "public-mempool") {
              publicCollector?.pruneSenderNoncesBelow(tx.from, report.onChainNonce);
            } else if (tx.source === "mev-blocker") {
              mevCollector?.pruneSenderNoncesBelow(tx.from, report.onChainNonce);
            } else if (tx.source === "servo") {
              servoCollector?.pruneSenderNoncesBelow(tx.from, report.onChainNonce);
            }
          }
          if (preEvalHead) {
            pendingReevalQueue.recordEvaluatedVictim({
              tx,
              originHeadNumber: preEvalHead.number,
              impactedEdgeCount: report.impact?.triggeredEdgeIds.length ?? 0,
              bestGrossWeth: report.diagnostics?.bestGrossWeth ?? 0n,
              outcome: report.outcome,
            });
          }
          if (report.impact && report.impact.triggeredEdgeIds.length > 0) {
            const d = report.diagnostics;
            log(
              `source=${tx.source} victim=${tx.hash.slice(0, 14)} outcome=${report.outcome} ` +
                `edges=${report.impact.triggeredEdgeIds.length} probed=${report.probedEdgesCount ?? 0} ` +
                `cycles=${report.overlayCandidatesCount ?? 0} total=${report.timingsMs.total.toFixed(1)}ms` +
                (d && d.bestGrossWeth > 0n ? ` bestGross=${d.bestGrossWeth} gas=${d.bestGasUsed}` : "") +
                backrunLatencyFields(report, { receivedAtMs: tx.receivedAtMs, queuedAtMs, evalStartedAtMs, firstWaveReadyAtMs }),
            );
          }
        })
        .catch((error) => log(`eval error: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => {
          active--;
          drain();
        });
    }
    while (!stopped && active < settings.concurrency && mevShareQueue.length > 0) {
      const item = mevShareQueue.shift()!;
      const evalStartedAtMs = Date.now();
      let firstWaveReadyAtMs: number | undefined;
      const head = victimRuntime?.currentHead();
      if (!head) {
        noHeadDropped++;
        orderflowObserver.recordPreQueueDrop({
          txHash: item.event.hash,
          source: "mev-share",
          targetBlock: 0,
          reason: "no_head",
          receivedAtMs: item.event.receivedAtMs,
        });
        continue;
      }
      const msTraceId = input.flightRecorder?.allocateTraceId() ?? 0;
      const msOverlayEpoch = victimRuntime?.graph.currentSourceGeneration ?? head.number;
      active++;
      void victimRuntime!
        .evaluateStateOverride({
          streamName: "mev-share",
          snapshotSeq: ++mevShareSeq,
          head,
          stateDiff: item.stateDiff,
          pricedEdgeIds: item.triggeredEdgeIds,
          ...(item.disabledOverlayEdgeIds && item.disabledOverlayEdgeIds.length > 0
            ? { disabledOverlayEdgeIds: item.disabledOverlayEdgeIds }
            : {}),
          victimTxHashOverride: item.event.hash,
          replacementUuidOverride: `${item.event.hash}:${head.number + 1}`,
          victimSourceOverride: "mev-share",
          onWaveReady: async (wave) => {
            firstWaveReadyAtMs ??= Date.now();
            await mevShareExecutor!.submitEvaluatedWave(wave);
            input.flightRecorder?.record({
              traceId: msTraceId,
              targetBlock: wave.targetBlock,
              stageId: STAGE_ID.S9_SIGN_WIRE,
              source: "mev-share",
              stallCode: STALL_CODE.SUBMITTED_TO_BUILDER,
              terminal: true,
              elapsedUs: Math.max(0, Math.round((firstWaveReadyAtMs - item.event.receivedAtMs) * 1000)),
              victimKey: item.event.hash,
              payload: {
                victimTxHash: item.event.hash.toLowerCase(),
                winningWave: {
                  wave: wave.wave,
                  replacementUuid: wave.replacementUuid,
                  grossProfitWei: wave.expectedGrossProfitWeth.toString(),
                  coinbaseBidWei: wave.coinbaseBidWei.toString(),
                  expectedNetProfitWei: wave.expectedNetProfitWei.toString(),
                  gasUsed: wave.gasUsed.toString(),
                  edgeIds: wave.edgeIds,
                },
              },
            });
          },
        })
        .then((report) => {
          outcomeCounts.set(report.outcome, (outcomeCounts.get(report.outcome) ?? 0) + 1);
          if (input.flightRecorder) {
            input.flightRecorder.recordVictimEvaluation({
              traceId: msTraceId,
              source: "mev-share",
              txHash: item.event.hash,
              report,
              receivedAtMs: item.event.receivedAtMs,
              queuedAtMs: item.queuedAtMs,
              evalStartedAtMs,
              firstWaveReadyAtMs,
              anchors: {
                parentBlockNumber: head.number,
                parentBlockHash: head.hash,
                overlayEpochId: msOverlayEpoch,
              },
            });
          }
          evalMs.push(report.timingsMs.total);
          if (evalMs.length > 2000) evalMs.shift();
          const d = report.diagnostics;
          log(
            `source=mev-share victim=${item.event.hash.slice(0, 14)} outcome=${report.outcome} ` +
              `edges=${item.triggeredEdgeIds.length} probed=${report.probedEdgesCount ?? 0} ` +
              `cycles=${report.overlayCandidatesCount ?? 0} total=${report.timingsMs.total.toFixed(1)}ms` +
              (d && d.bestGrossWeth > 0n ? ` bestGross=${d.bestGrossWeth} gas=${d.bestGasUsed}` : "") +
              backrunLatencyFields(report, {
                receivedAtMs: item.event.receivedAtMs,
                queuedAtMs: item.queuedAtMs,
                evalStartedAtMs,
                firstWaveReadyAtMs,
              }),
          );
        })
        .catch((error) => log(`mev-share eval error: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => {
          active--;
          drain();
        });
    }
  };

  const enqueueTx = (tx: BackrunPendingTxEvent): void => {
    if (stopped) {
      orderflowObserver.recordPreQueueDrop({
        txHash: tx.hash,
        source: tx.source,
        reason: "shutting_down",
        receivedAtMs: tx.receivedAtMs,
      });
      return;
    }
    if (!victimRuntime?.currentHead()) {
      noHeadDropped++;
      orderflowObserver.recordPreQueueDrop({
        txHash: tx.hash,
        source: tx.source,
        targetBlock: 0,
        reason: "no_head",
        receivedAtMs: tx.receivedAtMs,
      });
      return;
    }
    while (queue.length >= settings.queueSize) {
      const evicted = queue.shift();
      queueDroppedOldest++;
      if (evicted) {
        orderflowObserver.recordPreQueueDrop({
          txHash: evicted.tx.hash,
          source: evicted.tx.source,
          reason: "queue_full",
          receivedAtMs: evicted.tx.receivedAtMs,
          elapsedUs: Math.max(0, Math.round((Date.now() - evicted.tx.receivedAtMs) * 1000)),
        });
      }
    }
    queue.push({ tx, queuedAtMs: Date.now() });
    drain();
  };

  publicCollector?.onPendingTx(enqueueTx);
  mevCollector?.onPendingTx(enqueueTx);
  servoCollector?.onPendingTx(enqueueTx);
  mevShareCollector?.onHint((ev) => {
    if (stopped) {
      orderflowObserver.recordPreQueueDrop({
        txHash: ev.hash,
        source: "mev-share",
        reason: "shutting_down",
        receivedAtMs: ev.receivedAtMs,
      });
      return;
    }
    const head = victimRuntime?.currentHead();
    if (!head) {
      noHeadDropped++;
      orderflowObserver.recordPreQueueDrop({
        txHash: ev.hash,
        source: "mev-share",
        targetBlock: 0,
        reason: "no_head",
        receivedAtMs: ev.receivedAtMs,
      });
      return;
    }
    const decoded = decodeMevShareLogsToStateDiff(ev.logs, [ownerAddress, input.executorAddress]);
    const impact =
      decoded.slotCount > 0 ? (victimRuntime?.classifyHintLogs?.(ev.logs, head) ?? null) : null;
    if (!impact || impact.triggeredEdgeIds.length === 0 || decoded.slotCount === 0) {
      mevShareFilteredCount++;
      mevShareCollector.recordOrderflowDecision(ev, false, "unmatched_address");
      return;
    }
    mevShareAdmittedCount++;
    mevShareCollector.recordOrderflowDecision(ev, true, "none");
    mevShareFramesRecorder?.recordFrame({
      targetBlock: head.number + 1,
      parentBlockHash: head.hash,
      event: ev,
      triggeredEdgeIds: impact.triggeredEdgeIds,
    });
    while (mevShareQueue.length >= settings.queueSize) {
      const evictedMs = mevShareQueue.shift();
      queueDroppedOldest++;
      if (evictedMs) {
        orderflowObserver.recordPreQueueDrop({
          txHash: evictedMs.event.hash,
          source: "mev-share",
          targetBlock: head.number + 1,
          reason: "queue_full",
          receivedAtMs: evictedMs.event.receivedAtMs,
          elapsedUs: Math.max(0, Math.round((Date.now() - evictedMs.event.receivedAtMs) * 1000)),
        });
      }
    }
    mevShareQueue.push({
      event: ev,
      stateDiff: decoded.stateDiff,
      triggeredEdgeIds: impact.triggeredEdgeIds,
      ...(impact.invalidatedEdgeIds && impact.invalidatedEdgeIds.length > 0
        ? { disabledOverlayEdgeIds: impact.invalidatedEdgeIds }
        : {}),
      queuedAtMs: Date.now(),
    });
    drain();
  });

  const onCanonicalHeadTransition = (headNumber: number, headHash: string): void => {
    const hashLower = headHash.toLowerCase();
    if (headNumber === lastHeadNumber && hashLower === lastHeadHash) return;
    lastHeadNumber = headNumber;
    lastHeadHash = hashLower;
    // Public, MEV Blocker, SERVO, and both state streams share this reader and the same parent.
    if (!input.dryRun) ownerStateReader.prefetch(hashLower);
    if (builderExecutor) {
      void builderExecutor.cancelExpiredBundles(headNumber, hashLower).catch(() => {});
    }
    if (pammOverlayBuilderExecutor) {
      void pammOverlayBuilderExecutor.cancelExpiredBundles(headNumber, hashLower).catch(() => {});
    }
    if (titanEuPammOverlayBuilderExecutor) {
      void titanEuPammOverlayBuilderExecutor.cancelExpiredBundles(headNumber, hashLower).catch(() => {});
    }
    if (mevExecutor) {
      void mevExecutor.cancelExpiredBundles(headNumber, hashLower).catch(() => {});
    }
    if (servoExecutor) {
      servoExecutor.evictExpiredBundles(headNumber, hashLower);
    }
    if (mevShareExecutor) {
      mevShareExecutor.evictExpiredBundles(headNumber, hashLower);
    }
    // Re-evaluate still-pending large-swap victims (bounded max dH = 2) against fresh head N,
    // strictly pruned against canonical mined tx hashes and deduped per (txHash, headNumber).
    const recentMined = new Set<string>();
    for (const [blk, set] of recentMinedTxHashesByBlock) {
      if (blk >= headNumber - 2 && blk <= headNumber) {
        for (const h of set) recentMined.add(h);
      }
    }
    const dueReevals = pendingReevalQueue.collectDueForHead(headNumber, recentMined);
    for (const pendingTx of dueReevals) {
      pendingVictimReevalEnqueued++;
      enqueueTx(pendingTx);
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

  let listenersActive = false;
  const metrics = (): Record<string, unknown> => {
    const sorted = [...evalMs].sort((a, b) => a - b);
    const ssFlags = stateStreamHandle?.getStateStreamConnectionFlags?.() ?? failureStateStreamFlags;
    return {
      mode: triggerConfig.mode,
      // "active" only after every enabled orderflow listener started (activateOrderflowListeners resolved).
      phase: listenersActive ? "active" : "starting-listeners",
      head: victimRuntime?.currentHead()?.number ?? null,
      overlayBlock: victimRuntime?.graph.currentSourceBlock ?? null,
      quoted: victimRuntime?.graph.quotedEdgeCount ?? 0,
      ...(publicCollector ? { publicWsConnected: publicCollector.isConnected() } : {}),
      ...(mevCollector ? { mevBlockerWsConnected: mevCollector.isConnected() } : {}),
      ...(servoCollector ? { servoWsConnected: servoCollector.isConnected() } : {}),
      ...(mevShareCollector ? { mevShareSseConnected: mevShareCollector.isConnected() } : {}),
      ...(triggerConfig.builderStateStream
        ? {
            ...(stateStreamHandle ? { builderStateStream: stateStreamHandle.metrics() } : {}),
            stateStreamBomboraConnected: ssFlags?.bomboraConnected ?? false,
            stateStreamTitanEuConnected: ssFlags?.titanEuConnected ?? false,
            ...(ssFlags?.otherConnected !== undefined
              ? { stateStreamOtherConnected: ssFlags.otherConnected }
              : {}),
          }
        : {}),
      ...(admissionFilter
        ? {
            admittedByDirect: admissionFilter.admittedByDirectCount,
            admittedByLearned: admissionFilter.admittedByLearnedCount,
            dropped: admissionFilter.droppedCount,
          }
        : {}),
      ...(indirectCallerTracker
        ? {
            learnedCallerCount: indirectCallerTracker.size,
            indirectCallerTracker: indirectCallerTracker.metrics(),
          }
        : {}),
      ...(publicCollector ? { publicMempool: publicCollector.metrics() } : {}),
      ...(publicQuotes ? { publicQuotes: publicQuotes.metrics() } : {}),
      ...(mevCollector ? { mevBlockerTxReceived: mevCollector.txEventsReceived } : {}),
      ...(servoCollector
        ? {
            servoTxReceived: servoCollector.txEventsReceived,
            servoBundleReceived: servoCollector.bundleEventsReceived,
          }
        : {}),
      ...(mevShareCollector
        ? {
            mevShareHintsReceived: mevShareCollector.hintsReceived,
            mevShareAdmitted: mevShareAdmittedCount,
            mevShareFilteredOut: mevShareFilteredCount,
            ...(mevShareFramesRecorder ? { mevShareFramesRecorder: mevShareFramesRecorder.metrics() } : {}),
          }
        : {}),
      evalQueueDepth: queue.length + mevShareQueue.length,
      evalQueueDroppedOldest: queueDroppedOldest,
      pendingVictimReevalDepth: pendingReevalQueue.size,
      pendingVictimReevalEnqueued,
      noHeadDropped,
      ...(builderExecutor
        ? {
            builderTargetBlockSpan: builderExecutor.targetBlockSpan,
            builderDryRunLogged: builderExecutor.dryRunLoggedCount,
            builderLiveSubmitted: builderExecutor.submittedCount,
            builderRejected: builderExecutor.rejectedCount,
          }
        : {}),
      pammOverlayMode: settings.pammOverlayMode,
      ...(pammOverlayBuilderExecutor
        ? {
            pammOverlayDryRunLogged:
              pammOverlayBuilderExecutor.dryRunLoggedCount +
              (titanEuPammOverlayBuilderExecutor?.dryRunLoggedCount ?? 0),
            pammOverlayLiveSubmitted:
              pammOverlayBuilderExecutor.submittedCount +
              (titanEuPammOverlayBuilderExecutor?.submittedCount ?? 0),
            pammOverlayRejected:
              pammOverlayBuilderExecutor.rejectedCount +
              (titanEuPammOverlayBuilderExecutor?.rejectedCount ?? 0),
            pammOverlayTitanEuLiveSubmitted: titanEuPammOverlayBuilderExecutor?.submittedCount ?? 0,
            pammOverlayDecisions: Object.fromEntries(bucketBDecisionCounts),
            pammOverlayFunnel: {
              mode: settings.pammOverlayMode,
              ...bucketBFunnel,
              wireSent:
                pammOverlayBuilderExecutor.wireSentCount +
                (titanEuPammOverlayBuilderExecutor?.wireSentCount ?? 0),
              rpcAcknowledged:
                pammOverlayBuilderExecutor.submittedCount +
                (titanEuPammOverlayBuilderExecutor?.submittedCount ?? 0),
            },
          }
        : {
            pammOverlayFunnel: {
              mode: settings.pammOverlayMode,
              ...bucketBFunnel,
              wireSent: 0,
              rpcAcknowledged: 0,
            },
          }),
      ...(mevExecutor
        ? {
            mevBlockerTargetBlockSpan: mevExecutor.targetBlockSpan,
            mevBlockerDryRunLogged: mevExecutor.dryRunLoggedCount,
            mevBlockerLiveSubmitted: mevExecutor.submittedCount,
          }
        : {}),
      ...(servoExecutor
        ? {
            servoTargetBlockSpan: servoExecutor.targetBlockSpan,
            servoDryRunLogged: servoExecutor.dryRunLoggedCount,
            servoLiveSubmitted: servoExecutor.submittedCount,
            servoRejected: servoExecutor.rejectedCount,
          }
        : {}),
      ...(mevShareExecutor
        ? {
            mevShareTargetBlockSpan: mevShareExecutor.targetBlockSpan,
            mevShareDryRunLogged: mevShareExecutor.dryRunLoggedCount,
            mevShareLiveSubmitted: mevShareExecutor.submittedCount,
            mevShareRejected: mevShareExecutor.rejectedCount,
          }
        : {}),
      evalP50Ms: sorted.length ? Math.round(sorted[Math.floor(sorted.length * 0.5)]!) : null,
      evalP90Ms: sorted.length ? Math.round(sorted[Math.floor(sorted.length * 0.9)]!) : null,
      outcomes: Object.fromEntries(outcomeCounts),
    };
  };
  const statsTimer = setInterval(() => log(`metrics ${JSON.stringify(metrics())}`), 15_000);
  statsTimer.unref?.();

  let stateStreamHandle: MevBlockerBackrunTrigger | undefined;
  let failureStateStreamFlags:
    | ReturnType<NonNullable<MevBlockerBackrunTrigger["getStateStreamConnectionFlags"]>>
    | undefined;
  const recordHeadForJournal = (blockNumber: number, blockHash: string): void => {
    const ssFlags = stateStreamHandle?.getStateStreamConnectionFlags?.() ?? failureStateStreamFlags;
    orderflowJournal?.recordHeadObserved({
      headBlock: blockNumber,
      blockHash,
      flags: {
        mevBlockerConnected: mevCollector?.isConnected() ?? false,
        publicMempoolConnected: publicCollector?.isConnected() ?? false,
        publicMempoolSpan2: triggerConfig.publicMempool && settings.targetBlockSpan >= 2,
        mevBlockerSpan2: triggerConfig.mevBlocker && mevTargetBlockSpan >= 2,
        stateStreamBomboraConnected: ssFlags?.bomboraConnected ?? false,
        stateStreamTitanEuConnected: ssFlags?.titanEuConnected ?? false,
        stateStreamOtherConnected: ssFlags?.otherConnected ?? false,
        servoConnected: servoCollector?.isConnected() ?? false,
        servoSpan2: triggerConfig.servo && servoTargetBlockSpan >= 2,
        mevShareConnected: mevShareCollector?.isConnected() ?? false,
        mevShareSpan2: triggerConfig.mevShare && mevShareTargetBlockSpan >= 2,
      },
    });
  };
  let unsubscribeOrderflowHead: (() => void) | undefined;
  const cleanupLocalResources = async (): Promise<void> => {
    stopped = true;
    unsubscribeHeadResolved();
    unsubscribeCanonicalLogs?.();
    unsubscribeOrderflowHead?.();
    clearInterval(headTimer);
    clearInterval(statsTimer);
    if (mevExecutor) {
      await mevExecutor.flushDeliveries().catch(() => {});
    }
    if (builderExecutor) {
      builderExecutor.close();
      await builderExecutor.flushDeliveries().catch(() => {});
    }
    if (pammOverlayBuilderExecutor) {
      pammOverlayBuilderExecutor.close();
      await pammOverlayBuilderExecutor.flushDeliveries().catch(() => {});
    }
    if (titanEuPammOverlayBuilderExecutor) {
      titanEuPammOverlayBuilderExecutor.close();
      await titanEuPammOverlayBuilderExecutor.flushDeliveries().catch(() => {});
    }
    if (ownsOrderflowJournal) {
      await orderflowJournal?.close().catch(() => {});
    }
    indirectCallerTracker?.flush();
    if (ownsVictimRuntime) {
      await victimRuntime?.shutdown().catch(() => {});
    }
  };

  const managedListeners: ManagedOrderflowListener[] = [
    ...(publicCollector
      ? [
          {
            id: "public-mempool",
            start: () => publicCollector.start(),
            stop: () => publicCollector.stop(),
            isConnected: () => publicCollector.isConnected(),
          },
        ]
      : []),
    ...(mevCollector
      ? [
          {
            id: "mev-blocker",
            start: () => mevCollector.start(),
            stop: () => mevCollector.stop(),
            isConnected: () => mevCollector.isConnected(),
          },
        ]
      : []),
    ...(servoCollector
      ? [
          {
            id: "servo",
            start: () => servoCollector.start(),
            stop: () => servoCollector.stop(),
            isConnected: () => servoCollector.isConnected(),
          },
        ]
      : []),
    ...(mevShareCollector
      ? [
          {
            id: "mev-share",
            start: () => mevShareCollector.start(),
            stop: () => mevShareCollector.stop(),
            isConnected: () => mevShareCollector.isConnected(),
          },
        ]
      : []),
    ...(triggerConfig.builderStateStream
      ? [
          {
            id: "builder-state-stream",
            start: async () => {
              stateStreamHandle = await startBuilderStateStreamTrigger({
                ...input,
                sharedVictimRuntime: victimRuntime,
                sharedOwnerStateReader: ownerStateReader,
                sharedOrderflowJournal: orderflowJournal,
                recordHeadInOrderflowJournal: false,
                skipStartupSync: true,
                onBeforeFailureCleanup: (flags) => {
                  failureStateStreamFlags = flags;
                },
              });
            },
            stop: async () => {
              await stateStreamHandle?.stop();
            },
            isConnected: () => {
              const f = stateStreamHandle?.getStateStreamConnectionFlags?.();
              return Boolean(f?.bomboraConnected || f?.titanEuConnected || f?.otherConnected);
            },
          },
        ]
      : []),
    ...(publicQuotes
      ? [
          {
            id: "public-quotes",
            start: async () => {
              publicQuotes.start();
            },
            stop: async () => {
              await publicQuotes.stop();
            },
            isConnected: () => true,
          },
        ]
      : []),
  ];

  // Catch-up finished: one immediate metrics line (phase=starting-listeners, head set) before the
  // credentialed listeners connect; phase=active follows once every listener has started.
  log(`metrics ${JSON.stringify(metrics())}`);
  const { stopListeners } = await activateOrderflowListeners({
    listeners: managedListeners,
    signal: input.signal,
    isStopped: () => stopped,
    recordCurrentHeadFlags: () => {
      const cur = victimRuntime?.currentHead() ?? initialHead;
      if (cur) recordHeadForJournal(cur.number, cur.hash);
    },
    onCleanupResources: cleanupLocalResources,
  });
  listenersActive = true;
  log(`metrics ${JSON.stringify(metrics())}`);

  unsubscribeOrderflowHead = orderflowJournal
    ? input.runtime.onPricingPublished((snap) => {
        if (!snap.effectiveMids?.complete) return;
        recordHeadForJournal(snap.sourceBlock, snap.sourceBlockHash);
      })
    : undefined;
  const currentAfterStart = victimRuntime.currentHead();
  if (currentAfterStart) {
    onCanonicalHeadTransition(currentAfterStart.number, currentAfterStart.hash);
  }
  log(
    `started trigger=${triggerConfig.mode} mode=${input.dryRun ? "dry-run" : "live"} ` +
      `concurrency=${settings.concurrency} queueSize=${settings.queueSize} ` +
      `builders=${triggerConfig.publicMempool ? `${settings.builders.map((b) => b.name).join(",")}(span=${settings.targetBlockSpan})` : "none"} ` +
      `mevBlocker=${triggerConfig.mevBlocker ? `on(span=${mevTargetBlockSpan})` : "off"} ` +
      `servo=${triggerConfig.servo ? `on(span=${servoTargetBlockSpan})` : "off"} ` +
      `mevShare=${triggerConfig.mevShare ? `on(span=${mevShareTargetBlockSpan})` : "off"} ` +
      `head=${victimRuntime.currentHead()?.number}`,
  );

  return {
    victimRuntime,
    ...(stateStreamHandle?.getStateStreamConnectionFlags
      ? { getStateStreamConnectionFlags: stateStreamHandle.getStateStreamConnectionFlags }
      : {}),
    metrics: () => metrics(),
    async stop() {
      if (stopped) return;
      stopped = true;
      await stopListeners();
      await cleanupLocalResources();
      log(`stopped final_metrics=${JSON.stringify(metrics())}`);
    },
  };
}
