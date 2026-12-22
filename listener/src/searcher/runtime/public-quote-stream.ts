import { DEFAULT_BUILDER_ENDPOINTS, getDefaultBuilderEndpoints, parseBuilderRegion } from "../../submitter.js";
import type { PublicOverlayQuote } from "../backrun/backrun-overlay-graph.js";
import { BuilderBundleExecutor, type BuilderBundleExecutorOptions } from "../execution/builder-bundle-channel.js";
import { DsloSource } from "../orderflow/kyberswap-dslo-source.js";
import type { BackrunVictimRuntime } from "./backrun-victim-runtime.js";
import {
  DEFAULT_STATE_STREAM_EVAL_TIMEOUT_MS, DEFAULT_STATE_STREAM_SLOT_CUTOFF_GRACE_MS,
  LatestWinsStateStreamRunner, type PublicQuoteSnapshot,
} from "./builder-state-stream-trigger.js";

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
    DEFAULT_BUILDER_ENDPOINTS.some(d => b.name === d.name && b.url === d.url));
  if (!builders.length) return;
  const executor = new BuilderBundleExecutor({
    ...options, builders, bundleMode: "public-atomic", allowOurTxRevert: false, targetBlockSpan: 1,
    ...(options.shadowLogPath ? { shadowLogPath: options.shadowLogPath + ".atomic" } : {}),
  });
  const { graph } = runtime;
  const runner = new LatestWinsStateStreamRunner<PublicQuoteSnapshot>({
    victimRuntime: runtime, evalTimeoutMs: DEFAULT_STATE_STREAM_EVAL_TIMEOUT_MS, maxProbeEdges: 0,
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
