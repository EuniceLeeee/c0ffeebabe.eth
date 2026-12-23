import { StateCallAbortedError } from "../shared/state/state-backend.js";
import { isLoopbackRpcUrl } from "../shared/rpc/gzip-json-rpc-provider.js";
import { readBlockScanObservedHeader, type BlockScanObservedHeader } from "./blockscan-observed-header.js";
import { RethTransportScheduler, type RethTransportLoad, type RethTransportAttempt,
  type RethTransportRetryState } from "./reth-transport-scheduler.js";
import { isRpcQuotaExhaustedError } from "./rpc-throttle-guard.js";
import { EthSimulateV1Simulator, type StartupPrefixExecutionResult } from "./simulator/eth-simulate-v1.js";
import type { StartupPrefixInput } from "./simulator/startup-prefix-program.js";
import type { BotVmRuntimeCode } from "../shared/executor/botvm-executor.js";
import type { AdapterWorkControl, CentralCallerAuthority } from "./adapter-work-intent.js";
import type { CanonicalSource } from "./venues/adapter-request-program.js";

export type StartupNodeInvocation = StartupPrefixInput & {
  source: CanonicalSource; control: AdapterWorkControl; callerAuthority: CentralCallerAuthority;
  /** Batching hint: Family each-block refreshes coalesce into their own smaller envelopes. */
  lane?: "each-block";
  /** True during steady-state incremental block refreshes; false/omitted during cold prewarm. */
  steadyState?: boolean;
};
export type StartupNodeSimulation = ((input: StartupNodeInvocation) => Promise<StartupPrefixExecutionResult & {
  simulationMs: number; nodeQueueMs: number;
}>) & { stats(): Readonly<{ requests: number; retries: number; simulations: number; headers: number; maxCuIn1000Ms: number }> };

function pause(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", aborted); };
    const aborted = () => { cleanup(); reject(signal.reason); };
    const timer = setTimeout(() => { cleanup(); resolve(); }, Math.max(0, ms));
    signal.addEventListener("abort", aborted, { once: true });
  });
}

// Single-listener fan-out per parent AbortSignal: avoids Node's AbortSignal.any()
// O(dead * alive) FinalizationRegistry sweeps when thousands of per-item timers
// share one block-level AbortSignal.
const parentAbortHub = new WeakMap<AbortSignal, {
  readonly subs: Set<AbortController>;
  readonly onAbort: () => void;
}>();

function subscribeParentAbort(parentSignal: AbortSignal, child: AbortController): () => void {
  if (parentSignal.aborted) {
    if (!child.signal.aborted) child.abort(parentSignal.reason);
    return () => {};
  }
  let entry = parentAbortHub.get(parentSignal);
  if (!entry) {
    const subs = new Set<AbortController>();
    const onAbort = () => {
      parentAbortHub.delete(parentSignal);
      const reason = parentSignal.reason;
      for (const sub of subs) {
        if (!sub.signal.aborted) sub.abort(reason);
      }
      subs.clear();
    };
    entry = { subs, onAbort };
    parentAbortHub.set(parentSignal, entry);
    parentSignal.addEventListener("abort", onAbort, { once: true });
  }
  entry.subs.add(child);
  const activeEntry = entry;
  return () => {
    activeEntry.subs.delete(child);
    if (activeEntry.subs.size === 0 && parentAbortHub.get(parentSignal) === activeEntry) {
      parentAbortHub.delete(parentSignal);
      parentSignal.removeEventListener("abort", activeEntry.onAbort);
    }
  };
}

/** Production node sim only. All headers, simulations and retries share the
 * existing transport scheduler and one paced outlet, at most 200 requests/s.
 * 40 CU per simulation gives this task an 8,000 CU/s ceiling, with headroom for
 * other work. This is not an account-wide limiter for unrelated processes. */
export function createStartupNodeSimulation(input: {
  rpcUrl: string; chainId: bigint; executor: string; transactionOrigin: string;
  executorRuntimeCode?: BotVmRuntimeCode; rawExecutionEntry?: boolean;
  scheduler: RethTransportScheduler; requestsPerSecond?: number;
  /** Optional reuse of an already hash-verified header observed in this runtime pass. */
  getVerifiedHeader?: (source: CanonicalSource) => BlockScanObservedHeader | undefined;
  /** A bounded historical caller can account for every physical attempt, including retries. */
  beforeRpc?: (method: "eth_getBlockByNumber" | "eth_simulateV1") => void;
}): StartupNodeSimulation {
  const rate = input.requestsPerSecond ?? 200;
  if (!Number.isSafeInteger(rate) || rate < 1 || rate > 200) throw new Error("invalid startup node request rate");
  const isLoopback = isLoopbackRpcUrl(input.rpcUrl);
  const loopbackTuningEnabled =
    isLoopback &&
    input.beforeRpc === undefined &&
    process.env.SEARCHER_STARTUP_BATCH_LOOPBACK_TUNING !== "0";
  // Local Reth on loopback incurs $0 CU and no 200 req/s remote cloud cap; keep
  // strict CU pacing whenever an explicit requestsPerSecond or beforeRpc hook is supplied.
  const bypassCloudCuPacer =
    loopbackTuningEnabled && input.requestsPerSecond === undefined;
  const simulator = new EthSimulateV1Simulator(input.rpcUrl, input.executor, input.transactionOrigin,
    input.executorRuntimeCode, input.rawExecutionEntry);
  let admission = Promise.resolve();
  let headerKey = "", header: Promise<Awaited<ReturnType<typeof readBlockScanObservedHeader>>> | undefined;
  const stats = { requests: 0, retries: 0, simulations: 0, headers: 0, maxCuIn1000Ms: 0 };
  const window: { time: number; cu: number }[] = [];
  const maxCuInWindow = rate * 40;
  let windowCu = 0;
  const pruneWindow = (now: number) => {
    while (window[0] && window[0].time <= now - 1000) {
      windowCu -= window.shift()!.cu;
    }
  };
  const pace = (signal: AbortSignal, method: "header" | "simulate") => {
    if (bypassCloudCuPacer) {
      signal.throwIfAborted();
      stats.requests++;
      if (method === "header") stats.headers++;
      else stats.simulations++;
      return Promise.resolve();
    }
    const itemCu = method === "header" ? 20 : 40;
    const next = admission.then(async () => {
      for (;;) {
        signal.throwIfAborted();
        const now = performance.now();
        pruneWindow(now);
        if (window.length < rate && windowCu + itemCu <= maxCuInWindow) {
          input.beforeRpc?.(method === "header" ? "eth_getBlockByNumber" : "eth_simulateV1");
          stats.requests++; if (method === "header") stats.headers++; else stats.simulations++;
          window.push({ time: now, cu: itemCu });
          windowCu += itemCu;
          if (windowCu > stats.maxCuIn1000Ms) stats.maxCuIn1000Ms = windowCu;
          return;
        }
        const oldest = window[0]!;
        await pause(Math.max(1, oldest.time + 1000 - now + 0.5), signal);
      }
    });
    admission = next.catch(() => {}); return next;
  };
  const boundedEnvInt = (raw: string | undefined, fallback: number, min: number, max: number) =>
    raw !== undefined && /^[1-9]\d*$/.test(raw) ? Math.max(min, Math.min(max, Number(raw))) : fallback;
  // Bound simultaneous in-flight eth_simulateV1 calls against local Reth so 48-96 remote-tuned
  // worker slots do not thrash local CPU/MDBX during new-block pricing. Acquired only around the
  // leaf RPC attempt (released before bisect recursion) so bisection can never deadlock.
  const loopbackSimConcurrency = loopbackTuningEnabled
    ? boundedEnvInt(process.env.SEARCHER_LOOPBACK_STARTUP_SIM_CONCURRENCY, 12, 2, 48)
    : 0;
  let loopbackSimInFlight = 0;
  const loopbackSimWaiters: Array<() => void> = [];
  async function withLoopbackSimSlot<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    if (loopbackSimConcurrency <= 0) return fn();
    signal.throwIfAborted();
    if (loopbackSimInFlight >= loopbackSimConcurrency) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = loopbackSimWaiters.indexOf(wake);
          if (idx >= 0) loopbackSimWaiters.splice(idx, 1);
          reject(signal.reason);
        };
        const wake = () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        loopbackSimWaiters.push(wake);
      });
      // Slot ownership was transferred directly by the releasing holder (loopbackSimInFlight already accounts for us).
    } else {
      loopbackSimInFlight++;
    }
    try {
      signal.throwIfAborted();
      return await fn();
    } finally {
      const next = loopbackSimWaiters.shift();
      if (next) next();
      else loopbackSimInFlight--;
    }
  }
  // When direct in-process Read-Only Reth MDBX pricing is available, coalesce up to 128 items
  // per N-API call and cap concurrent bulk MDBX envelopes at 2 (instead of 12x 16-item HTTP
  // slots) so 6-core Rust MDBX saturates cleanly with ~8x fewer N-API round-trips.
  const mdbxBulkItems = boundedEnvInt(process.env.SEARCHER_MDBX_STARTUP_BULK_ITEMS, 128, 16, 256);
  const mdbxBulkConcurrency = boundedEnvInt(process.env.SEARCHER_MDBX_STARTUP_BULK_CONCURRENCY, 2, 1, 4);
  const mdbxBulkCoalesceMs = boundedEnvInt(process.env.SEARCHER_MDBX_STARTUP_BULK_COALESCE_MS, 5, 1, 50);
  let mdbxBulkSimInFlight = 0;
  const mdbxBulkSimWaiters: Array<() => void> = [];
  async function withMdbxBulkSimSlot<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (mdbxBulkSimInFlight >= mdbxBulkConcurrency) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = mdbxBulkSimWaiters.indexOf(wake);
          if (idx >= 0) mdbxBulkSimWaiters.splice(idx, 1);
          reject(signal.reason);
        };
        const wake = () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        mdbxBulkSimWaiters.push(wake);
      });
    } else {
      mdbxBulkSimInFlight++;
    }
    try {
      signal.throwIfAborted();
      return await fn();
    } finally {
      const next = mdbxBulkSimWaiters.shift();
      if (next) next();
      else mdbxBulkSimInFlight--;
    }
  }
  async function dispatch<T>(
    signal: AbortSignal,
    method: "header" | "simulate",
    operation: () => Promise<T>,
    useMdbxBulkSlot = false,
  ): Promise<T> {
    const retry: RethTransportRetryState = {};
    for (;;) {
      let load: RethTransportLoad | undefined, attempt: RethTransportAttempt | undefined;
      try {
        const runAttempt = () =>
          input.scheduler.run("producer-bulk", signal, async lease => {
            load = lease.load; attempt = load?.limits(1, 1, [retry]);
            await pace(signal, method); return operation();
          });
        return method === "simulate" && useMdbxBulkSlot
          ? await withMdbxBulkSimSlot(signal, runAttempt)
          : method === "simulate" && loopbackSimConcurrency > 0
            ? await withLoopbackSimSlot(signal, runAttempt)
            : await runAttempt();
      } catch (error) {
        signal.throwIfAborted();
        if (!load || !attempt || !load.retry(error, [retry], attempt)) throw error;
        stats.retries++; await pause(load.retryDelayMs([retry]), signal);
      }
    }
  }
  const batchProbeEnabled =
    input.beforeRpc === undefined &&
    process.env.SEARCHER_STARTUP_BATCH_PROBE !== "0";

  type PendingBatchItem = {
    readonly invocation: StartupNodeInvocation;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
    readonly startedAt: number;
    settled: boolean;
    readonly resolve: (value: StartupPrefixExecutionResult & { simulationMs: number; nodeQueueMs: number }) => void;
    readonly reject: (reason: unknown) => void;
  };
  type CoalescedGroup = {
    readonly source: CanonicalSource;
    readonly observed: Awaited<ReturnType<typeof readBlockScanObservedHeader>>;
    readonly items: PendingBatchItem[];
    scheduled: boolean;
    timer?: ReturnType<typeof setTimeout>;
  };
  const coalescedByKey = new Map<string, CoalescedGroup>();
  const bulkBatchMode = process.env.SEARCHER_STARTUP_BATCH_BULK_MODE === "1";
  const MAX_ENVELOPE_ITEMS = bulkBatchMode ? 120 : 90;

  const hotItemsPerCall = boundedEnvInt(process.env.SEARCHER_STARTUP_BATCH_HOT_ITEMS_PER_CALL, 12, 2, 30);
  const hotCallsPerSim = boundedEnvInt(process.env.SEARCHER_STARTUP_BATCH_HOT_CALLS_PER_SIM, 2, 1, 3);
  const hotMaxItems = boundedEnvInt(process.env.SEARCHER_STARTUP_BATCH_HOT_MAX_ITEMS, 2048, 64, 8192);
  const hotTargetEnvelopes = boundedEnvInt(process.env.SEARCHER_STARTUP_BATCH_HOT_TARGET_ENVELOPES, 88, 8, 256);
  const hotMaxItemsPerCall = Math.max(hotItemsPerCall, boundedEnvInt(process.env.SEARCHER_STARTUP_BATCH_HOT_MAX_ITEMS_PER_CALL, 12, 2, 30));
  const loopbackHotItemsPerCall = boundedEnvInt(
    process.env.SEARCHER_LOOPBACK_STARTUP_BATCH_HOT_ITEMS_PER_CALL,
    20,
    4,
    30,
  );
  const loopbackHotTargetEnvelopes = boundedEnvInt(
    process.env.SEARCHER_LOOPBACK_STARTUP_BATCH_HOT_TARGET_ENVELOPES,
    12,
    4,
    64,
  );
  const loopbackEachBlockItemsPerCall = boundedEnvInt(
    process.env.SEARCHER_LOOPBACK_EACH_BLOCK_BATCH_ITEMS_PER_CALL,
    16,
    4,
    30,
  );
  const coldItemsPerCall = boundedEnvInt(
    process.env.SEARCHER_STARTUP_BATCH_COLD_ITEMS_PER_CALL,
    bulkBatchMode ? 40 : 30,
    2,
    bulkBatchMode ? 48 : 30,
  );
  const coldCallsPerSim = boundedEnvInt(
    process.env.SEARCHER_STARTUP_BATCH_COLD_CALLS_PER_SIM,
    3,
    1,
    3,
  );
  const bulkCoalesceDelayMs = boundedEnvInt(process.env.SEARCHER_STARTUP_BATCH_BULK_COALESCE_MS, 15, 1, 100);
  let bisectLogCount = 0;
  // Family each-block refreshes: own coalescing group, smaller envelopes so the
  // fixed per-block set fans out across parallel eth_simulateV1 requests.
  const eachBlockItemsPerCall = boundedEnvInt(process.env.SEARCHER_EACH_BLOCK_BATCH_ITEMS_PER_CALL, 5, 2, 30);
  const eachBlockCallsPerSim = boundedEnvInt(process.env.SEARCHER_EACH_BLOCK_BATCH_CALLS_PER_SIM, 1, 1, 3);
  const envelopeDiagnostics = process.env.SEARCHER_STATE_LATENCY_DIAGNOSTICS === "1";
  const logEnvelope = (lane: string, source: CanonicalSource, items: readonly PendingBatchItem[],
    perCall: number | undefined, simMs: number, finishedAt: number, ok: boolean) => {
    if (!envelopeDiagnostics) return;
    try {
      let firstStartedAt = Infinity;
      for (const it of items) if (it.startedAt < firstStartedAt) firstStartedAt = it.startedAt;
      console.log(`[searcher/startup-batch-envelope] ${JSON.stringify({
        sourceBlock: source.number, lane, items: items.length,
        itemsPerCall: perCall ?? null, ok,
        simulationMs: Math.round(simMs),
        maxQueueMs: Math.round(Math.max(0, finishedAt - firstStartedAt - simMs)),
      })}`);
    } catch { /* Diagnostics never affect simulation results. */ }
  };

  const runEnvelope = async (
    source: CanonicalSource,
    observed: Awaited<ReturnType<typeof readBlockScanObservedHeader>>,
    items: readonly PendingBatchItem[],
    itemsPerCallOverride?: number,
    lane = "default",
    useMdbxBulkSlot = false,
  ): Promise<void> => {
    const live = items.filter((it) => !it.settled && !it.signal.aborted);
    if (live.length === 0) return;
    if (live.length === 1) {
      const single = live[0]!;
      let simMs = 0;
      try {
        const res = await dispatch(
          single.signal,
          "simulate",
          async () => {
            const t0 = performance.now();
            try {
              return await simulator.simulateStartupPrefix(
                {
                  source,
                  header: observed,
                  amount: single.invocation.amount,
                  legs: single.invocation.legs,
                  maxInputPathHops: single.invocation.maxInputPathHops,
                  ...(single.invocation.preparatorySeedLeg === true ? { preparatorySeedLeg: true } : {}),
                },
                { signal: single.signal, deadlineAtMs: single.deadlineAtMs },
              );
            } finally {
              simMs += performance.now() - t0;
            }
          },
          useMdbxBulkSlot,
        );
        single.settled = true;
        single.resolve({
          ...res,
          simulationMs: simMs,
          nodeQueueMs: Math.max(0, performance.now() - single.startedAt - simMs),
        });
        logEnvelope(lane, source, live, undefined, simMs, performance.now(), true);
      } catch (err) {
        logEnvelope(lane, source, live, undefined, simMs, performance.now(), false);
        if (!single.settled) {
          single.settled = true;
          single.reject(err);
        }
      }
      return;
    }

    const envController = new AbortController();
    let activeCount = live.length;
    const detachFns: Array<() => void> = [];
    for (const item of live) {
      const onItemAbort = () => {
        if (!item.settled) {
          item.settled = true;
          item.reject(item.signal.reason);
        }
        activeCount--;
        if (activeCount <= 0 && !envController.signal.aborted) {
          envController.abort(item.signal.reason);
        }
      };
      item.signal.addEventListener("abort", onItemAbort, { once: true });
      detachFns.push(() => item.signal.removeEventListener("abort", onItemAbort));
    }
    const maxDeadline = Math.max(...live.map((it) => it.deadlineAtMs));
    let simMs = 0;
    let envelopeErr: unknown;
    let envelopeFailed = false;
    try {
      const inputs: StartupPrefixInput[] = live.map((it) => ({
        amount: it.invocation.amount,
        legs: it.invocation.legs,
        maxInputPathHops: it.invocation.maxInputPathHops,
        ...(it.invocation.preparatorySeedLeg === true ? { preparatorySeedLeg: true } : {}),
      }));
      const batchResults = await dispatch(
        envController.signal,
        "simulate",
        async () => {
          const t0 = performance.now();
          try {
            return await simulator.simulateStartupPrefixBatch(
              inputs,
              { source, header: observed },
              { signal: envController.signal, deadlineAtMs: maxDeadline },
              itemsPerCallOverride,
            );
          } finally {
            simMs += performance.now() - t0;
          }
        },
        useMdbxBulkSlot,
      );
      const finishedAt = performance.now();
      for (let i = 0; i < live.length; i++) {
        const item = live[i]!;
        if (item.settled) continue;
        item.settled = true;
        item.resolve({
          ...batchResults[i]!,
          simulationMs: simMs,
          nodeQueueMs: Math.max(0, finishedAt - item.startedAt - simMs),
        });
      }
      logEnvelope(lane, source, live, itemsPerCallOverride, simMs, finishedAt, true);
    } catch (err) {
      logEnvelope(lane, source, live, itemsPerCallOverride, simMs, performance.now(), false);
      envelopeFailed = true;
      envelopeErr = err;
    } finally {
      for (const detach of detachFns) detach();
    }
    if (!envelopeFailed) return;

    const isCallerAbortOrDeadline =
      envController.signal.aborted ||
      (envelopeErr instanceof StateCallAbortedError &&
        (envelopeErr.kind === "signal" || envelopeErr.kind === "deadline"));
    const remaining = live.filter((it) => !it.settled && !it.signal.aborted);
    // Isolate slow / poison items via deterministic bisection instead of failing up to 120 innocent
    // peers in the same coalesced envelope into permanent `otherQuoteFailures`.
    if (
      remaining.length > 1 &&
      !isCallerAbortOrDeadline &&
      !isRpcQuotaExhaustedError(envelopeErr)
    ) {
      if (bisectLogCount < 25) {
        bisectLogCount++;
        const rawMsg = envelopeErr instanceof Error ? envelopeErr.message : String(envelopeErr);
        const safeMsg = rawMsg.replace(/https?:\/\/\S+/gi, "[REDACTED]").slice(0, 180);
        console.log(
          `[searcher/startup-batch-bisect] sourceBlock=${source.number} lane=${lane} items=${remaining.length} reason=${safeMsg}`,
        );
      }
      const mid = Math.ceil(remaining.length / 2);
      const nextPerCall =
        itemsPerCallOverride === undefined
          ? undefined
          : Math.max(2, Math.min(itemsPerCallOverride, mid));
      const nextMdbxBulkSlot = useMdbxBulkSlot && simulator.isMdbxDirectPricingAvailable();
      await Promise.all([
        runEnvelope(source, observed, remaining.slice(0, mid), nextPerCall, lane, nextMdbxBulkSlot),
        runEnvelope(source, observed, remaining.slice(mid), nextPerCall, lane, nextMdbxBulkSlot),
      ]);
      return;
    }

    for (const item of live) {
      if (item.settled) continue;
      item.settled = true;
      item.reject(item.signal.aborted ? item.signal.reason : envelopeErr);
    }
  };

  const enqueueCoalesced = (
    key: string,
    source: CanonicalSource,
    observed: Awaited<ReturnType<typeof readBlockScanObservedHeader>>,
    invocation: StartupNodeInvocation,
    signal: AbortSignal,
    deadlineAtMs: number,
    startedAt: number,
  ): Promise<StartupPrefixExecutionResult & { simulationMs: number; nodeQueueMs: number }> =>
    new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const eachBlock = invocation.lane === "each-block";
      const groupKey = eachBlock ? `${key}:each-block` : key;
      let group = coalescedByKey.get(groupKey);
      if (!group) {
        group = { source, observed, items: [], scheduled: false };
        coalescedByKey.set(groupKey, group);
      }
      const entry: PendingBatchItem = {
        invocation,
        signal,
        deadlineAtMs,
        startedAt,
        settled: false,
        resolve,
        reject,
      };
      group.items.push(entry);
      const flushGroup = () => {
        if (coalescedByKey.get(groupKey) !== group) return;
        coalescedByKey.delete(groupKey);
        if (group!.timer !== undefined) {
          clearTimeout(group!.timer);
          group!.timer = undefined;
        }
        const all = group!.items;
        const mdbxDirectBulk =
          input.beforeRpc === undefined &&
          !eachBlock &&
          simulator.isMdbxDirectPricingAvailable();
        let perCall: number;
        let envCap: number;
        let isHotBatch = false;
        if (mdbxDirectBulk) {
          // Direct MDBX pricing evaluates the entire coalesced envelope in one parallel Rust N-API
          // call; `perCall` only governs safe HTTP fallback chunking if MDBX falls back on stale_tip.
          perCall = coldItemsPerCall;
          envCap = mdbxBulkItems;
        } else {
          const gasCalls = Math.max(1, Math.min(3, Number(group!.observed.gasLimit / 16_777_216n)));
          isHotBatch =
            !bulkBatchMode &&
            !eachBlock &&
            all.some((it) => it.invocation.steadyState === true) &&
            all.length <= hotMaxItems;
          let callsPerSim = eachBlock
            ? Math.min(gasCalls, eachBlockCallsPerSim)
            : isHotBatch
              ? Math.min(gasCalls, hotCallsPerSim)
              : Math.min(gasCalls, coldCallsPerSim);
          perCall = eachBlock
            ? (loopbackTuningEnabled ? Math.max(eachBlockItemsPerCall, loopbackEachBlockItemsPerCall) : eachBlockItemsPerCall)
            : isHotBatch
              ? (loopbackTuningEnabled ? Math.max(hotItemsPerCall, loopbackHotItemsPerCall) : hotItemsPerCall)
              : coldItemsPerCall;
          if (loopbackTuningEnabled && isHotBatch) {
            // On local loopback Reth, packing 20 items/call (and 2 calls/sim above 12 parallel
            // envelopes) avoids 5-10x redundant 48 KiB BotVM stateOverride parsing and CacheDB
            // cold loads while keeping parallelism matched to local CPU cores.
            if (all.length > perCall * callsPerSim * loopbackHotTargetEnvelopes) {
              callsPerSim = Math.min(gasCalls, Math.max(callsPerSim, 2));
              perCall = Math.min(
                30,
                Math.max(perCall, Math.ceil(all.length / (callsPerSim * loopbackHotTargetEnvelopes))),
              );
            }
          } else if (isHotBatch && all.length > perCall * callsPerSim * hotTargetEnvelopes) {
            // On large steady-state blocks against remote Alchemy, first scale items/call smoothly up
            // to min(hotMaxItemsPerCall, 10) while keeping callsPerSim = 1 so every eth_simulateV1
            // runs on its own parallel worker without 2-call serialization; only bump callsPerSim to
            // 2 when even 10 items/call would exceed hotTargetEnvelopes (88 -> >880 items).
            const singleCallCap = Math.min(hotMaxItemsPerCall, 10);
            if (callsPerSim === 1 && singleCallCap > perCall) {
              perCall = Math.min(
                singleCallCap,
                Math.ceil(all.length / hotTargetEnvelopes),
              );
            }
            if (all.length > perCall * callsPerSim * hotTargetEnvelopes) {
              callsPerSim = Math.min(gasCalls, Math.max(callsPerSim, 2));
              perCall = Math.min(
                hotMaxItemsPerCall,
                Math.max(hotItemsPerCall, Math.ceil(all.length / (callsPerSim * hotTargetEnvelopes))),
              );
            }
          }
          envCap = Math.min(MAX_ENVELOPE_ITEMS, callsPerSim * perCall);
        }
        const envelopes: PendingBatchItem[][] = [];
        const envelopeCount = Math.ceil(all.length / envCap);
        if (isHotBatch && envelopeCount > 1) {
          // Balance prefix hop lengths across envelopes (snake draft) so
          // slow 4-hop prefixes never cluster into a single straggler RPC.
          const ordered = all.slice().sort((a, b) => b.invocation.legs.length - a.invocation.legs.length);
          for (let e = 0; e < envelopeCount; e++) envelopes.push([]);
          for (let i = 0; i < ordered.length; i++) {
            const row = Math.floor(i / envelopeCount);
            const col = i % envelopeCount;
            const slot = (row & 1) === 0 ? col : envelopeCount - 1 - col;
            envelopes[slot]!.push(ordered[i]!);
          }
        } else {
          for (let i = 0; i < all.length; i += envCap) {
            envelopes.push(all.slice(i, i + envCap));
          }
        }
        const laneLabel = eachBlock ? "each-block" : mdbxDirectBulk ? "mdbx-bulk" : "default";
        const DISPATCH_SLICE = loopbackTuningEnabled ? 24 : 6;
        if (envelopes.length <= DISPATCH_SLICE) {
          for (const env of envelopes) {
            void runEnvelope(group!.source, group!.observed, env, perCall, laneLabel, mdbxDirectBulk);
          }
        } else {
          // Yield between small slices of envelopes so compilation/JSON serialization
          // finishes socket writes promptly without starving concurrent funding or timers.
          let offset = 0;
          const dispatchNextSlice = () => {
            const end = Math.min(offset + DISPATCH_SLICE, envelopes.length);
            for (; offset < end; offset++) {
              void runEnvelope(group!.source, group!.observed, envelopes[offset]!, perCall, laneLabel, mdbxDirectBulk);
            }
            if (offset < envelopes.length) setImmediate(dispatchNextSlice);
          };
          dispatchNextSlice();
        }
      };
      const mdbxDirectBulk =
        input.beforeRpc === undefined &&
        !eachBlock &&
        simulator.isMdbxDirectPricingAvailable();
      if (mdbxDirectBulk) {
        if (group.items.length >= mdbxBulkItems) {
          flushGroup();
        } else if (!group.scheduled) {
          group.scheduled = true;
          if (invocation.steadyState === true) {
            setImmediate(flushGroup);
          } else {
            group.timer = setTimeout(flushGroup, mdbxBulkCoalesceMs);
          }
        }
      } else if (bulkBatchMode && !eachBlock) {
        const bulkGasCalls = Math.max(1, Math.min(3, Number(observed.gasLimit / 16_777_216n)));
        const bulkTarget = Math.min(MAX_ENVELOPE_ITEMS, Math.min(bulkGasCalls, coldCallsPerSim) * coldItemsPerCall);
        if (group.items.length >= bulkTarget) {
          flushGroup();
        } else if (!group.scheduled) {
          group.scheduled = true;
          group.timer = setTimeout(flushGroup, bulkCoalesceDelayMs);
        }
      } else if (!group.scheduled) {
        group.scheduled = true;
        setImmediate(flushGroup);
      }
    });

  const run = async (invocation: StartupNodeInvocation) => {
    const { source, control, callerAuthority } = invocation;
    if (!control.signal || !Number.isSafeInteger(control.deadlineAtMs) ||
      callerAuthority.executor?.toLowerCase() !== input.executor.toLowerCase() ||
      callerAuthority.transactionOrigin?.toLowerCase() !== input.transactionOrigin.toLowerCase()) {
      throw new Error("invalid startup node simulation authority or control");
    }
    const remaining = control.deadlineAtMs! - Date.now();
    if (remaining <= 0) throw new StateCallAbortedError("startup node simulation deadline", "deadline");
    const deadline = new AbortController();
    const detachParent = subscribeParentAbort(control.signal, deadline);
    const timer = setTimeout(() => {
      if (!deadline.signal.aborted) {
        deadline.abort(new StateCallAbortedError("startup node simulation deadline", "deadline"));
      }
    }, Math.min(remaining, 2_147_483_647));
    const signal = deadline.signal;
    const started = performance.now(); let simulationMs = 0;
    try {
      signal.throwIfAborted();
      const key = `${source.number}:${source.hash.toLowerCase()}:${source.generation}`;
      if (headerKey !== key || !header) {
        headerKey = key;
        const preverified = input.getVerifiedHeader?.(source);
        if (
          preverified !== undefined &&
          preverified.number === source.number &&
          preverified.hash.toLowerCase() === source.hash.toLowerCase()
        ) {
          header = Promise.resolve(preverified);
        } else {
          const current = dispatch(signal, "header", () => readBlockScanObservedHeader(input.rpcUrl, input.chainId, source.number,
            { signal, deadlineAtMs: control.deadlineAtMs! }));
          header = current;
          void current.catch(() => { if (header === current) header = undefined; });
        }
      }
      const observed = await header;
      if (observed.hash.toLowerCase() !== source.hash.toLowerCase()) throw new Error("startup node source header mismatch");
      if (batchProbeEnabled) {
        return await enqueueCoalesced(key, source, observed, invocation, signal, control.deadlineAtMs!, started);
      }
      const result = await dispatch(signal, "simulate", async () => {
        const dispatched = performance.now();
        try { return await simulator.simulateStartupPrefix({ source, header: observed, amount: invocation.amount,
          legs: invocation.legs, maxInputPathHops: invocation.maxInputPathHops,
          ...(invocation.preparatorySeedLeg === true ? { preparatorySeedLeg: true } : {}) },
          { signal, deadlineAtMs: control.deadlineAtMs! }); }
        finally { simulationMs += performance.now() - dispatched; }
      });
      return { ...result, simulationMs, nodeQueueMs: Math.max(0, performance.now() - started - simulationMs) };
    } finally {
      clearTimeout(timer);
      detachParent();
    }
  };
  return Object.assign(run, { stats: () => Object.freeze({ ...stats }) });
}
