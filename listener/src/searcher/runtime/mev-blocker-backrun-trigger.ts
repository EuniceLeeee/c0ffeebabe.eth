import { backrunMinimumNet, resolveBackrunChannelConfig } from "../execution/execution-core.js";
import { join } from "node:path";
import { ethers } from "ethers";
import { resolveProfitMode } from "../../shared/profit-mode.js";
import {
  activateOrderflowListeners,
  startCatchupProgressHeartbeat,
  assertStartupBoundedLivePermit,
  prepareSynchronizedVictimRuntime,
} from "./orderflow-listener-lifecycle.js";
import { MevBlockerExecutor } from "../execution/mev-blocker-channel.js";
import { MevBlockerWsCollector } from "../orderflow/mev-blocker-source.js";
import {
  ObservedOrderflowJournal,
  resolveOrderflowJournalDirFromContinuationDir,
} from "../orderflow/observed-orderflow-journal.js";
import type { BackrunPendingTxEvent } from "../backrun/types.js";
import { scrubBackrunSecrets } from "../backrun/types.js";
import {
  filterBucketBOverlaysForVictimSource,
  isCompliantMultiBuilderPammStream,
  type BackrunEvaluationOutcome,
} from "../backrun/victim-evaluator.js";
import {
  STAGE_ID,
  STALL_CODE,
  classifyEvaluationOutcome,
  isZeroPayloadStageDrop,
  type VictimFlightRecorder,
} from "../backrun/victim-flight-recorder.js";
import { createOrderflowObserver } from "../orderflow/orderflow-observer.js";
import {
  createBackrunVictimRuntime,
  createPinnedOwnerStateReader,
  backrunSigningState,
  type BackrunVictimRuntime,
} from "./backrun-victim-runtime.js";
import type { assembleLiveBlockScanRuntime } from "./live-blockscan-runtime.js";
import type { ProductionRuntime } from "../production-runtime.js";

type LiveBlockScanRuntime = Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>;

export type BackrunTriggerSource = "off" | "mev-blocker";

/** Strategy selector. BlockScan and the victim trigger never run in one process. */
export function resolveBackrunTriggerSource(raw: string | undefined): BackrunTriggerSource {
  if (raw === undefined || raw === "" || raw === "off") return "off";
  if (raw === "mev-blocker") return "mev-blocker";
  throw new Error("SEARCHER_BACKRUN_TRIGGER must be off or mev-blocker");
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`invalid positive integer: ${raw}`);
  return n;
}

export interface StateStreamConnectionFlags {
  readonly bomboraConnected: boolean;
  readonly titanEuConnected: boolean;
  readonly otherConnected: boolean;
}

export interface MevBlockerBackrunTrigger {
  readonly victimRuntime: BackrunVictimRuntime;
  readonly isConnected?: () => boolean;
  readonly getStateStreamConnectionFlags?: () => StateStreamConnectionFlags;
  metrics(): Record<string, unknown>;
  stop(): Promise<void>;
}

/**
 * Live victim trigger: MEV Blocker private order flow -> BlockScan-runtime overlay
 * evaluation -> MEV Blocker bundle channel. Prices are advanced by the BlockScan
 * runtime loop (prices-only heads); this module never refreshes prices itself.
 */
export async function startMevBlockerBackrunTrigger(input: {
  readonly runtime: LiveBlockScanRuntime;
  readonly ensureBackrunRuntime?: ProductionRuntime["ensureBackrunRuntime"];
  readonly provider: ethers.JsonRpcProvider;
  readonly rpcUrl: string;
  readonly executorAddress: string;
  readonly ownerAddress: string;
  /** Required only for live submission. */
  readonly signerPrivateKey?: string;
  readonly dryRun: boolean;
  readonly env: NodeJS.ProcessEnv;
  /** Optional shared unified orderflow journal injected by top-level runtime coordinator. */
  readonly sharedOrderflowJournal?: ObservedOrderflowJournal;
  /** Optional shared Phase 0 Flight Recorder for zero-payload admission/pre-eval drop capture. */
  readonly flightRecorder?: VictimFlightRecorder;
  /** Optional companion builder state-stream connectivity reader for unified head_observed flags. */
  readonly getStateStreamConnectionFlags?: () => StateStreamConnectionFlags | undefined;
  readonly pammOverlayMode?: "off" | "shadow" | "live";
  readonly signal?: AbortSignal;
  readonly skipStartupSync?: boolean;
}): Promise<MevBlockerBackrunTrigger> {
  const { env } = input;
  const apiKey = env.MEV_BLOCKER_KEY?.trim();
  if (!apiKey) throw new Error("SEARCHER_BACKRUN_TRIGGER=mev-blocker requires MEV_BLOCKER_KEY");
  const allowLive = env.SEARCHER_BACKRUN_ALLOW_LIVE === "1";
  if (!input.dryRun) {
    // Same bounded-live envelope as BlockScan: a dated permit and explicit opt-in.
    if (!env.SEARCHER_LIVE_SESSION_PATH?.trim() || !env.SEARCHER_LIVE_SESSION_ID?.trim()) {
      throw new Error(
        "live backrun submission requires SEARCHER_LIVE_SESSION_PATH and SEARCHER_LIVE_SESSION_ID (bounded-live permit)",
      );
    }
    if (!allowLive) throw new Error("live backrun submission requires SEARCHER_BACKRUN_ALLOW_LIVE=1");
  }
  if (!input.dryRun && !input.signerPrivateKey) throw new Error("live backrun submission requires a signer key");
  const secrets = { apiKey, rpcUrl: input.rpcUrl, ...(input.signerPrivateKey ? { privateKey: input.signerPrivateKey } : {}) };
  const safe = (msg: string) => scrubBackrunSecrets(msg, secrets);
  const log = (line: string) => console.log(`[searcher/backrun] ${safe(line)}`);

  const concurrency = positiveInt(env.SEARCHER_BACKRUN_CONCURRENCY, 6);
  const minNetProfitWei = backrunMinimumNet(env);
  const ownerAddress = input.ownerAddress.toLowerCase();

  const targetBlockSpan: 1 | 2 | 3 = resolveBackrunChannelConfig({
    env,
    channel: "mev-blocker",
  }).targetBlockSpan;
  const pammOverlayMode = input.pammOverlayMode ?? "off";
  const pammOverlayEffectiveDryRun = input.dryRun || pammOverlayMode !== "live";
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

  let victimRuntime: BackrunVictimRuntime | undefined;
  const ownerStateReader = createPinnedOwnerStateReader({
    provider: input.provider,
    ownerAddress,
    getCurrentHead: () => victimRuntime?.currentHead(),
  });

  input.flightRecorder?.setRedactor(safe);

  const orderflowObserver = createOrderflowObserver({
    orderflowJournal,
    flightRecorder: input.flightRecorder,
    getCurrentHeadBlock: () => victimRuntime?.currentHead()?.number ?? 0,
  });

  const collector = new MevBlockerWsCollector({
    ...(env.MEV_BLOCKER_WS_URL ? { wsUrl: env.MEV_BLOCKER_WS_URL } : {}),
    apiKey,
    onOrderflowObserved: orderflowObserver.onOrderflowObserved,
    onLog: (level, msg) => {
      const line = `[searcher/backrun-source] ${safe(msg)}`;
      if (level === "error") console.error(line);
      else if (level === "warn") console.warn(line);
      else console.log(line);
    },
  });

  const profitMode = resolveProfitMode(env.SEARCHER_BLOCKSCAN_PROFIT_MODE ?? env.SEARCHER_PROFIT_MODE);
  const executor = new MevBlockerExecutor({
    transport: {
      endpointUrl: collector.wsUrl,
      isConnected: () => collector.isConnected(),
      sendBundleOverWs: (p) => collector.sendBundleOverWs(p),
      cancelBundleOverWs: (u) => collector.cancelBundleOverWs(u),
    },
    dryRun: input.dryRun,
    allowLiveSubmission: !input.dryRun && allowLive,
    targetBlockSpan,
    minNetProfitWei,
    profitMode,
    shadowLogPath: env.SEARCHER_BACKRUN_SHADOW_LOG ?? join(process.cwd(), "logs", "backrun-shadow.jsonl"),
    ...(input.dryRun || !input.signerPrivateKey ? {} : { signerPrivateKey: input.signerPrivateKey }),
    executorAddress: input.executorAddress,
    redactionSecrets: secrets,
    ...(env.SEARCHER_CREDIT_LIVE_MARKER_PATH
      ? { creditLiveMarkerPath: env.SEARCHER_CREDIT_LIVE_MARKER_PATH }
      : {}),
    resolveEdgeForStandingGuard: (id) => {
      const te = victimRuntime?.graph.getEdge(id)?.tokenEdge;
      return te
        ? {
            leavesStandingPosition: te.leavesStandingPosition,
            slotKind: te.slotKind,
            protocolAction: te.protocolAction,
          }
        : { leavesStandingPosition: true };
    },
    getCurrentHead: () => victimRuntime?.currentHead(),
    ...backrunSigningState(input.provider, ownerStateReader),
    onLog: (level, msg) => {
      const line = `[searcher/backrun-channel] ${safe(msg)}`;
      if (level === "error") console.error(line);
      else if (level === "warn") console.warn(line);
      else console.log(line);
    },
  });

  const ownsVictimRuntime = !input.ensureBackrunRuntime;
  let initialHead;
  const stopCatchupProgress = startCatchupProgressHeartbeat({ log, mode: "mev-blocker" });
  try {
    const synced = await prepareSynchronizedVictimRuntime({
      runtime: input.runtime,
      signal: input.signal,
      skipStartupSync: input.skipStartupSync,
      createVictimRuntime: () =>
        input.ensureBackrunRuntime
          ? input.ensureBackrunRuntime({
              provider: input.provider,
              rpcUrl: input.rpcUrl,
              executorAddress: input.executorAddress,
              ownerAddress,
              dryRun: input.dryRun,
              collector,
              minNetProfitWei,
              onWaveReady: async (wave) => {
                await executor.enqueueEvaluatedWave(wave);
              },
              log,
            })
          : createBackrunVictimRuntime({
              runtime: input.runtime,
              provider: input.provider,
              rpcUrl: input.rpcUrl,
              executorAddress: input.executorAddress,
              ownerAddress,
              dryRun: input.dryRun,
              collector,
              minNetProfitWei,
              onWaveReady: async (wave) => {
                await executor.enqueueEvaluatedWave(wave);
              },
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
    if (ownsVictimRuntime) {
      await victimRuntime?.shutdown().catch(() => {});
    }
    throw err;
  } finally {
    stopCatchupProgress();
  }

  const outcomeCounts = new Map<BackrunEvaluationOutcome, number>();
  const evalMs: number[] = [];
  const queue: Array<{ readonly tx: BackrunPendingTxEvent; readonly queuedAtMs: number }> = [];
  let active = 0;
  let dropped = 0;
  let stopped = false;
  let lastHeadNumber = -1;
  let lastHeadHash = "";

  const drain = (): void => {
    while (!stopped && active < concurrency && queue.length > 0) {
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
          onWaveReady: async (wave) => {
            firstWaveReadyAtMs ??= Date.now();
            try {
              await executor.enqueueEvaluatedWave(wave);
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
          ...(pammOverlayMode !== "off"
            ? {
                publicBucketB: {
                  getFreshOverlay: (h) => {
                    const list = filterBucketBOverlaysForVictimSource(
                      "mev-blocker",
                      victimRuntime!.getFreshBlockPropAmmOverlays(h, {
                        requireTrustedMetadata: !pammOverlayEffectiveDryRun,
                      }),
                    );
                    return list[0] ?? null;
                  },
                  getFreshOverlays: (h) =>
                    filterBucketBOverlaysForVictimSource(
                      "mev-blocker",
                      victimRuntime!.getFreshBlockPropAmmOverlays(h, {
                        requireTrustedMetadata: !pammOverlayEffectiveDryRun,
                      }),
                    ),
                  onBucketBWaveReady: async (wave, ctx) => {
                    if (!isCompliantMultiBuilderPammStream(ctx.overlay.streamName)) return false;
                    if (pammOverlayEffectiveDryRun && !executor.dryRun) return false;
                    const priorCheck = wave.checkQuoteValidity;
                    // Disjoint replacement key so Bombora-only Bucket B never replaces universally-valid Bucket A.
                    const res = await executor.enqueueEvaluatedWave({
                      ...wave,
                      victimSource: "mev-blocker",
                      replacementUuid: `${wave.replacementUuid}:b-pamm`,
                      ...(wave.replacementGroupKey
                        ? { replacementGroupKey: `${wave.replacementGroupKey}:b-pamm` }
                        : {}),
                      checkQuoteValidity: () => priorCheck?.() ?? ctx.checkOverlayStillValid(),
                    });
                    return Boolean(res.accepted || res.dispatchStatus === "ws_sent");
                  },
                },
              }
            : {}),
        })
        .then((report) => {
          outcomeCounts.set(report.outcome, (outcomeCounts.get(report.outcome) ?? 0) + 1);
          evalMs.push(report.timingsMs.total);
          if (evalMs.length > 2000) evalMs.shift();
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
                    minNetProfitWei: minNetProfitWei.toString(),
                  },
                },
              });
            }
          }
          if (report.impact && report.impact.triggeredEdgeIds.length > 0) {
            const d = report.diagnostics;
            log(
              `victim=${tx.hash.slice(0, 14)} outcome=${report.outcome} edges=${report.impact.triggeredEdgeIds.length} ` +
                `probed=${report.probedEdgesCount ?? 0} cycles=${report.overlayCandidatesCount ?? 0} ` +
                `total=${report.timingsMs.total.toFixed(1)}ms` +
                (d && d.bestGrossWeth > 0n ? ` bestGross=${d.bestGrossWeth} gas=${d.bestGasUsed}` : ""),
            );
          }
        })
        .catch((error) => log(`eval error: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => {
          active--;
          drain();
        });
    }
  };

  collector.onPendingTx((tx) => {
    if (stopped) {
      orderflowObserver.recordPreQueueDrop({
        txHash: tx.hash,
        source: tx.source,
        reason: "shutting_down",
        receivedAtMs: tx.receivedAtMs,
      });
      return;
    }
    const head = victimRuntime?.currentHead();
    if (!head) {
      dropped++;
      orderflowObserver.recordPreQueueDrop({
        txHash: tx.hash,
        source: tx.source,
        targetBlock: 0,
        reason: "no_head",
        receivedAtMs: tx.receivedAtMs,
      });
      return;
    }
    if (queue.length >= concurrency * 8) {
      dropped++;
      orderflowObserver.recordPreQueueDrop({
        txHash: tx.hash,
        source: tx.source,
        targetBlock: head.number + 1,
        reason: "queue_full",
        receivedAtMs: tx.receivedAtMs,
      });
      return;
    }
    queue.push({ tx, queuedAtMs: Date.now() });
    drain();
  });

  const onCanonicalHeadTransition = (headNumber: number, headHash: string): void => {
    const hashLower = headHash.toLowerCase();
    if (headNumber === lastHeadNumber && hashLower === lastHeadHash) return;
    lastHeadNumber = headNumber;
    lastHeadHash = hashLower;
    void executor.cancelExpiredBundles(headNumber, hashLower).catch(() => {});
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
    return {
      mode: "mev-blocker",
      phase: listenersActive ? "active" : "starting-listeners",
      head: victimRuntime?.currentHead()?.number ?? null,
      overlayBlock: victimRuntime?.graph.currentSourceBlock ?? null,
      quoted: victimRuntime?.graph.quotedEdgeCount ?? 0,
      wsConnected: collector.isConnected(),
      txReceived: collector.txEventsReceived,
      dropped,
      dryRunLogged: executor.dryRunLoggedCount,
      liveSubmitted: executor.submittedCount,
      evalP50Ms: sorted.length ? Math.round(sorted[Math.floor(sorted.length * 0.5)]!) : null,
      evalP90Ms: sorted.length ? Math.round(sorted[Math.floor(sorted.length * 0.9)]!) : null,
      outcomes: Object.fromEntries(outcomeCounts),
    };
  };
  const statsTimer = setInterval(() => log(`metrics ${JSON.stringify(metrics())}`), 15_000);
  statsTimer.unref?.();

  const recordHeadForJournal = (blockNumber: number, blockHash: string): void => {
    const ssFlags = input.getStateStreamConnectionFlags?.();
    orderflowJournal?.recordHeadObserved({
      headBlock: blockNumber,
      blockHash,
      flags: {
        mevBlockerConnected: collector.isConnected(),
        publicMempoolConnected: false,
        publicMempoolSpan2: false,
        mevBlockerSpan2: targetBlockSpan >= 2,
        stateStreamBomboraConnected: ssFlags?.bomboraConnected ?? false,
        stateStreamTitanEuConnected: ssFlags?.titanEuConnected ?? false,
        stateStreamOtherConnected: ssFlags?.otherConnected ?? false,
      },
    });
  };
  let unsubscribeOrderflowHead: (() => void) | undefined;
  const cleanupLocalResources = async (): Promise<void> => {
    stopped = true;
    unsubscribeHeadResolved();
    unsubscribeOrderflowHead?.();
    clearInterval(headTimer);
    clearInterval(statsTimer);
    await executor.flushDeliveries().catch(() => {});
    if (ownsOrderflowJournal) {
      await orderflowJournal?.close().catch(() => {});
    }
    if (ownsVictimRuntime) {
      await victimRuntime?.shutdown().catch(() => {});
    }
  };
  // Catch-up finished: one immediate metrics line (phase=starting-listeners, head set) before the
  // credentialed listeners connect; phase=active follows once every listener has started.
  log(`metrics ${JSON.stringify(metrics())}`);
  const { stopListeners } = await activateOrderflowListeners({
    listeners: [
      {
        id: "mev-blocker",
        start: () => collector.start(),
        stop: () => collector.stop(),
        isConnected: () => collector.isConnected(),
      },
    ],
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
  log(`started mode=${input.dryRun ? "dry-run" : "live"} concurrency=${concurrency} head=${victimRuntime.currentHead()?.number}`);

  return {
    victimRuntime,
    isConnected: () => collector.isConnected(),
    metrics,
    async stop() {
      if (stopped) return;
      stopped = true;
      await stopListeners();
      await cleanupLocalResources();
      log(`stopped final_metrics=${JSON.stringify(metrics())}`);
    },
  };
}
