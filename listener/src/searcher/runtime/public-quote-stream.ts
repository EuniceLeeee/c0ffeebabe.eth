import { DEFAULT_BUILDER_ENDPOINTS, getDefaultBuilderEndpoints, parseBuilderRegion } from "../../submitter.js";
import type { PublicOverlayQuote } from "../backrun/backrun-overlay-graph.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import { BuilderBundleExecutor, type BuilderBundleExecutorOptions } from "../execution/builder-bundle-channel.js";
import { DsloSource } from "../orderflow/kyberswap-dslo-source.js";
import type { BackrunVictimRuntime } from "./backrun-victim-runtime.js";
import {
  computeStateStreamEffectiveDeadlineMs,
  DEFAULT_STATE_STREAM_EVAL_TIMEOUT_MS,
  DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS,
  type PublicQuoteSnapshot,
} from "./builder-state-stream-trigger.js";

/**
 * Minimal single-slot latest-wins scheduler exclusively for public KyberSwap DSLO
 * quotes (`runtime.evaluateStateOverride`), completely decoupled from the Rust
 * PropAMM state-stream engine.
 */
class PublicQuoteLatestWinsScheduler {
  private pending: PublicQuoteSnapshot | null = null;
  private deferred: PublicQuoteSnapshot | null = null;
  private inFlight = false;
  private activeController: AbortController | null = null;
  private activeSnapshot: PublicQuoteSnapshot | null = null;
  private activeWaveProduced = false;
  private stopped = false;
  private snapshotsReceived = 0;
  private coalescedReplaced = 0;
  private evaluatedCount = 0;
  private wavesDispatched = 0;

  constructor(
    private readonly opts: {
      readonly victimRuntime: BackrunVictimRuntime;
      readonly evalTimeoutMs: number;
      readonly slotCutoffGraceMs: number;
      readonly onWave: (
        wave: BackrunEvaluatedWave,
        ctx: { readonly snapshot: PublicQuoteSnapshot; readonly checkStillValid: () => string | null },
      ) => Promise<void>;
      readonly onLog?: (msg: string) => void;
    },
  ) {}

  enqueue(snapshot: PublicQuoteSnapshot): void {
    if (this.stopped) return;
    this.snapshotsReceived++;
    if (this.inFlight) {
      if (this.pending !== null) this.coalescedReplaced++;
      this.pending = snapshot;
      if (
        this.activeController &&
        !this.activeWaveProduced &&
        this.activeSnapshot &&
        snapshot.targetBlock !== null &&
        this.activeSnapshot.targetBlock !== null &&
        snapshot.targetBlock > this.activeSnapshot.targetBlock
      ) {
        this.activeController.abort(new Error("superseded_by_newer_public_quote_block"));
      }
      return;
    }
    this.startDrain(snapshot);
  }

  notifyCanonicalHeadReady(): void {
    if (this.stopped || !this.deferred) return;
    const head = this.opts.victimRuntime.currentHead();
    if (!head || this.opts.victimRuntime.graph.currentSourceBlock !== head.number) return;
    const snap = this.deferred;
    if (snap.targetBlock !== null && snap.targetBlock <= head.number) {
      this.deferred = null;
      return;
    }
    if (snap.targetBlock !== null && snap.targetBlock > head.number + 1) {
      return;
    }
    this.deferred = null;
    const now = Date.now();
    const deadlines = computeStateStreamEffectiveDeadlineMs({
      earliestExpiresAtMs: snap.earliestExpiresAtMs,
      headTimestampSec: head.timestamp,
      slotCutoffGraceMs: this.opts.slotCutoffGraceMs,
    });
    if (now >= deadlines.effectiveDeadlineMs) return;
    if (this.inFlight) {
      if (this.pending !== null) this.coalescedReplaced++;
      this.pending = snap;
      return;
    }
    this.startDrain(snap);
  }

  stop(): void {
    this.stopped = true;
    this.pending = null;
    this.deferred = null;
    this.activeController?.abort(new Error("public_quote_scheduler_stopped"));
  }

  metrics(): Record<string, unknown> {
    return {
      inFlight: this.inFlight,
      hasPending: this.pending !== null,
      hasDeferred: this.deferred !== null,
      snapshotsReceived: this.snapshotsReceived,
      coalescedReplaced: this.coalescedReplaced,
      evaluatedCount: this.evaluatedCount,
      wavesDispatched: this.wavesDispatched,
    };
  }

  private startDrain(initial: PublicQuoteSnapshot): void {
    if (this.inFlight || this.stopped) return;
    this.inFlight = true;
    queueMicrotask(() => {
      void this.drainLoop(initial);
    });
  }

  private async drainLoop(initial: PublicQuoteSnapshot): Promise<void> {
    let snapshot: PublicQuoteSnapshot | null = initial;
    try {
      while (!this.stopped && snapshot) {
        const head = this.opts.victimRuntime.currentHead();
        if (!head) {
          this.deferred = snapshot;
          snapshot = this.pending;
          this.pending = null;
          continue;
        }
        const expectedTarget = head.number + 1;
        if (snapshot.targetBlock === null || snapshot.targetBlock < expectedTarget) {
          snapshot = this.pending;
          this.pending = null;
          continue;
        }
        if (
          this.opts.victimRuntime.graph.currentSourceBlock !== head.number ||
          snapshot.targetBlock > expectedTarget
        ) {
          this.deferred = snapshot;
          snapshot = this.pending;
          this.pending = null;
          continue;
        }
        const drainStartMs = Date.now();
        const deadlines = computeStateStreamEffectiveDeadlineMs({
          earliestExpiresAtMs: snapshot.earliestExpiresAtMs,
          headTimestampSec: head.timestamp,
          slotCutoffGraceMs: this.opts.slotCutoffGraceMs,
        });
        const anchorMs =
          Number.isFinite(snapshot.receivedAtMs) && snapshot.receivedAtMs <= drainStartMs
            ? snapshot.receivedAtMs
            : drainStartMs;
        const effectiveHardDeadlineMs = Math.min(
          deadlines.effectiveDeadlineMs,
          anchorMs + this.opts.evalTimeoutMs,
        );
        if (drainStartMs >= effectiveHardDeadlineMs) {
          snapshot = this.pending;
          this.pending = null;
          continue;
        }

        const evalBudgetMs = Math.max(1, Math.floor(effectiveHardDeadlineMs - drainStartMs));
        const expectedGraphGen = this.opts.victimRuntime.graph.currentSourceGeneration ?? head.number;
        const controller = new AbortController();
        this.activeController = controller;
        this.activeSnapshot = snapshot;
        this.activeWaveProduced = false;
        const outerTimeoutMs = Math.min(
          Number.isFinite(deadlines.effectiveDeadlineMs)
            ? Math.max(1, deadlines.effectiveDeadlineMs - drainStartMs)
            : Number.POSITIVE_INFINITY,
          evalBudgetMs + 15,
        );
        const timer = setTimeout(() => {
          controller.abort(new Error("public_quote_eval_timeout"));
        }, outerTimeoutMs);
        timer.unref?.();

        const currentSnap = snapshot;
        const checkStillValid = (wave: BackrunEvaluatedWave): string | null => {
          if (this.stopped) return "scheduler_stopped";
          if (controller.signal.aborted) return "frame_aborted";
          const curNow = Date.now();
          if (curNow >= deadlines.slotDeadlineMs) return "slot_deadline_exceeded";
          if (curNow >= deadlines.quoteDeadlineMs) return "quote_expired";
          if (curNow >= effectiveHardDeadlineMs) return "frame_deadline_exceeded";
          const curHead = this.opts.victimRuntime.currentHead();
          if (
            !curHead ||
            curHead.number !== head.number ||
            curHead.hash.toLowerCase() !== head.hash.toLowerCase()
          ) {
            return "stale_canonical_head";
          }
          const curGen = this.opts.victimRuntime.graph.currentSourceGeneration ?? curHead.number;
          if (curGen !== (wave.sourceGeneration ?? expectedGraphGen)) {
            return "stale_graph_generation";
          }
          return null;
        };

        try {
          this.evaluatedCount++;
          await this.opts.victimRuntime.evaluateStateOverride({
            head,
            streamName: "public-atomic",
            snapshotSeq: currentSnap.seq,
            stateDiff: {},
            pricedEdgeIds: [],
            publicQuotes: currentSnap.publicQuotes,
            evalBudgetMs,
            signal: controller.signal,
            onWaveReady: async (wave) => {
              if (this.stopped) return;
              const guard = () => checkStillValid(wave);
              if (guard() !== null) return;
              this.activeWaveProduced = true;
              this.wavesDispatched++;
              await this.opts.onWave(wave, { snapshot: currentSnap, checkStillValid: guard });
            },
          });
        } catch (err) {
          this.opts.onLog?.(
            `public-quote eval error seq=${currentSnap.seq}: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          clearTimeout(timer);
          if (this.activeController === controller) {
            this.activeController = null;
            this.activeSnapshot = null;
          }
        }

        snapshot = this.pending;
        this.pending = null;
      }
    } finally {
      this.inFlight = false;
    }
  }
}

/** Public orderflow shares the canonical head, victim overlay and signing reader.
 * Its zero-prefix waves have an independent replacement domain and no regional state. */
export function startPublicQuoteStream(
  runtime: BackrunVictimRuntime, options: BuilderBundleExecutorOptions, env: NodeJS.ProcessEnv,
  request?: typeof fetch,
) {
  const enabled = env.SEARCHER_KYBERSWAP_DSLO_ENABLED ?? (options.dryRun === false ? "1" : "0");
  if (enabled !== "1" || !options.executorAddress) return;
  const regionalDefaults = getDefaultBuilderEndpoints(parseBuilderRegion(env.SEARCHER_BUILDER_REGION));
  const builders = (options.builders ?? regionalDefaults).filter(b =>
    regionalDefaults.some(d => b.name === d.name && b.url === d.url) ||
    DEFAULT_BUILDER_ENDPOINTS.some(d => d.name === d.name && d.url === d.url));
  if (!builders.length) return;
  const executor = new BuilderBundleExecutor({
    ...options, builders, bundleMode: "public-atomic", allowOurTxRevert: false, targetBlockSpan: 1,
    ...(options.shadowLogPath ? { shadowLogPath: options.shadowLogPath + ".atomic" } : {}),
  });
  const { graph } = runtime;
  const runner = new PublicQuoteLatestWinsScheduler({
    victimRuntime: runtime, evalTimeoutMs: DEFAULT_STATE_STREAM_EVAL_TIMEOUT_MS,
    slotCutoffGraceMs: DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS,
    onWave: async (wave, ctx) => {
      await executor.enqueueStateStreamWave(wave, {
        snapshotSeq: ctx.snapshot.seq, dequeueGuard: ctx.checkStillValid,
      });
    },
    onLog: msg => options.onLog?.("warn", msg),
  });
  let seq = 0;
  let lastHead = "";
  let previous = new Map<string, PublicOverlayQuote>();
  const publish = (quotes: readonly PublicOverlayQuote[]) => {
    const head = runtime.currentHead();
    if (!head || head.hash.toLowerCase() !== graph.currentSourceBlockHash || head.number !== graph.currentSourceBlock) return;
    const key = head.hash + ":" + graph.currentSourceGeneration;
    const next = new Map<string, PublicOverlayQuote>();
    let changed = key !== lastHead;
    for (const q of quotes) {
      const mark = graph.getTokenMark(q.edge.tokenIn);
      if (mark && q.maxInput * mark.num < 1_000_000_000_000n * mark.den) continue; // < 0.000001 WETH
      const old = previous.get(q.edgeId);
      if (!old || old.maxInput !== q.maxInput || old.amountOut !== q.amountOut ||
          old.expiresAtMs <= Math.max(Date.now(), (head.timestamp + 12) * 1000)) changed = true;
      next.set(q.edgeId, q);
    }
    graph.replacePublicQuotes([...next.values()]);
    const fresh = graph.freshPublicQuotes(head.timestamp + 12);
    if ([...previous.keys()].some(id => !next.has(id))) {
      void executor.cancelStateStreamBundle().catch(() => {});
      changed = true;
    }
    previous = next;
    lastHead = key;
    if (fresh.length && changed) runner.enqueue({
      seq: ++seq, targetBlock: head.number + 1, receivedAtMs: Date.now(),
      earliestExpiresAtMs: Math.min(...fresh.map(q => q.expiresAtMs)), publicQuotes: fresh,
    });
  };
  const source = new DsloSource({
    executor: options.executorAddress, clientId: env.SEARCHER_KYBERSWAP_DSLO_CLIENT_ID,
    pairs: env.SEARCHER_KYBERSWAP_DSLO_PAIRS, fetch: request,
    targetTime: () => {
      const head = runtime.currentHead();
      return head && head.timestamp + 12;
    },
    publish,
  });
  let unsubscribe: (() => void) | undefined;
  let hubIndex = 0;
  const onHead = () => {
    const head = runtime.currentHead();
    if (!head) return;
    void executor.cancelExpiredBundles(head.number, head.hash).catch(() => {});
    const hubs = graph.publicPairHubs;
    if (hubs.length > 1) {
      const other = hubs[1 + hubIndex++ % (hubs.length - 1)]!;
      source.prioritize(hubs[0]!, other);
      source.prioritize(other, hubs[0]!);
    }
    publish(source.snapshot());
    runner.notifyCanonicalHeadReady();
  };
  return {
    start() {
      if (unsubscribe) return;
      unsubscribe = runtime.onHeadResolved(onHead);
      onHead();
      source.start();
    },
    learn(ids: readonly string[]) {
      // Only public victim pairs reach the polling queue. No private flow or transaction data.
      for (const id of ids.slice(0, 4)) {
        const edge = graph.getEdge(id);
        if (edge?.conversion) source.prioritize(edge.tokenOut, edge.tokenIn);
      }
    },
    metrics: () => ({ ...source.metrics(), ...runner.metrics(), dryRunLogged: executor.dryRunLoggedCount,
      submitted: executor.submittedCount, rejected: executor.rejectedCount, wireSent: executor.wireSentCount }),
    async stop() {
      unsubscribe?.();
      runner.stop();
      executor.close();
      await source.stop();
      graph.replacePublicQuotes([]);
      await executor.flushDeliveries().catch(() => {});
    },
  };
}
