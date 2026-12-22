import {
  assertPendingBoundedLiveSession,
  captureBoundedLiveSession,
} from "../../shared/bounded-live-session.js";
import type { ProfitMode } from "../../shared/profit-mode.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import { parseHexQuantity, type BackrunBlockHeader } from "../backrun/types.js";
import type { BackrunVictimRuntime } from "./backrun-victim-runtime.js";

export interface CanonicalHeadAnchor {
  readonly number: number;
  readonly hash: string;
}

export interface InitialCatchupTracker {
  readonly isReady: () => boolean;
  readonly noteRestoredContinuation: () => void;
  readonly onCompleteStartup: () => void;
  readonly onPricingRecorded: (snapshot: BlockScanStateSnapshot) => void;
  readonly markReady: () => void;
  readonly waitForInitialPriceCatchup: (signal?: AbortSignal) => Promise<void>;
}

/**
 * Tracks initial BlockScan startup warm / cross-live continuation catch-up and
 * startup revalidation outside `blockscan-runtime-loop.ts` so L0 pricing-kernel
 * identity never shifts when orderflow startup coordination evolves.
 */
export function createInitialCatchupTracker(input: {
  readonly enabled: boolean;
  readonly runtimeAbortSignal: AbortSignal;
  readonly nMinusOneFallbackEnabled?: boolean;
  readonly blindEnabled?: boolean;
  readonly historicalReadOnly?: boolean;
  readonly startupWarmEnabled?: boolean;
  readonly isRestoredContinuation?: () => boolean;
  readonly latestPricingSnapshot: () => BlockScanStateSnapshot | null;
}): InitialCatchupTracker {
  const bypass =
    !input.enabled ||
    Boolean(input.nMinusOneFallbackEnabled) ||
    Boolean(input.blindEnabled) ||
    Boolean(input.historicalReadOnly);

  let ready = bypass;
  let restored = Boolean(input.isRestoredContinuation?.());
  let startupCompletions = 0;
  let awaitingPostDegradedCompleteSnapshot = false;
  let releaseWaiters!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseWaiters = resolve;
  });
  if (ready) {
    releaseWaiters();
  }

  const markReady = (): void => {
    if (ready) return;
    ready = true;
    awaitingPostDegradedCompleteSnapshot = false;
    releaseWaiters();
  };

  const isRestored = (): boolean => restored || Boolean(input.isRestoredContinuation?.());

  return {
    isReady: () => ready,
    noteRestoredContinuation: () => {
      restored = true;
    },
    markReady,
    onCompleteStartup: () => {
      if (ready) return;
      startupCompletions++;
      if (isRestored()) {
        // Cross-live continuation calls `completeStartup()` only once, after
        // `catching-up-prices` AND `revalidateStartup` reach the latest head (`caught-up`).
        markReady();
        return;
      }
      if (startupCompletions >= 2) {
        // Cold start: 1st call finishes `startup_warm`; 2nd call finishes
        // `beginFreshPriceCatchup()` at the latest head (`caught-up`).
        markReady();
        return;
      }
      const snap = input.latestPricingSnapshot();
      if (!snap?.effectiveMids?.complete) {
        // Degraded cold-start warm does not enter `beginFreshPriceCatchup()`;
        // release as soon as the next steady-state head publishes complete mids.
        awaitingPostDegradedCompleteSnapshot = true;
      }
    },
    onPricingRecorded: (snapshot: BlockScanStateSnapshot) => {
      if (ready) return;
      if (!snapshot.effectiveMids?.complete) return;
      if (input.startupWarmEnabled === false && !isRestored()) {
        markReady();
        return;
      }
      if (awaitingPostDegradedCompleteSnapshot) {
        markReady();
      }
    },
    async waitForInitialPriceCatchup(signal?: AbortSignal): Promise<void> {
      const effectiveSignal = signal ?? input.runtimeAbortSignal;
      effectiveSignal.throwIfAborted();
      input.runtimeAbortSignal.throwIfAborted();
      if (ready) return;
      await abortableWait(gate, effectiveSignal, input.runtimeAbortSignal);
    },
  };
}

function abortableWait<T>(
  promise: Promise<T>,
  primarySignal?: AbortSignal,
  secondarySignal?: AbortSignal,
): Promise<T> {
  primarySignal?.throwIfAborted();
  secondarySignal?.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => {
      primarySignal?.removeEventListener("abort", onPrimaryAbort);
      secondarySignal?.removeEventListener("abort", onSecondaryAbort);
    };
    const onPrimaryAbort = (): void => {
      cleanup();
      reject(primarySignal!.reason ?? new Error("aborted"));
    };
    const onSecondaryAbort = (): void => {
      cleanup();
      reject(secondarySignal!.reason ?? new Error("aborted"));
    };
    primarySignal?.addEventListener("abort", onPrimaryAbort, { once: true });
    secondarySignal?.addEventListener("abort", onSecondaryAbort, { once: true });
    promise.then(
      (val) => {
        cleanup();
        try {
          primarySignal?.throwIfAborted();
          secondarySignal?.throwIfAborted();
          resolve(val);
        } catch (err) {
          reject(err);
        }
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}

export async function readCanonicalHeadFromProvider(provider: {
  readonly send?: (method: string, params: unknown[]) => Promise<unknown>;
}): Promise<CanonicalHeadAnchor | null> {
  if (!provider || typeof provider.send !== "function") return null;
  const raw = await provider.send("eth_getBlockByNumber", ["latest", false]);
  if (!raw || typeof raw !== "object") {
    throw new Error("eth_getBlockByNumber(latest) returned invalid block payload");
  }
  const rec = raw as Record<string, unknown>;
  const numQty = parseHexQuantity(typeof rec.number === "string" ? rec.number : undefined);
  const hash = typeof rec.hash === "string" ? rec.hash.toLowerCase() : "";
  if (numQty === null || !/^0x[0-9a-f]{64}$/.test(hash)) {
    throw new Error("eth_getBlockByNumber(latest) missing canonical number or hash");
  }
  return { number: Number(numQty), hash };
}

export interface OrderflowCatchupRuntimeHooks {
  readonly waitForInitialPriceCatchup?: (signal?: AbortSignal) => Promise<void>;
  readonly readCanonicalLatestHead?: (signal?: AbortSignal) => Promise<CanonicalHeadAnchor | null>;
  readonly advanceToCanonicalHead?: (
    target: CanonicalHeadAnchor,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly reorgPollIntervalMs?: number;
}

/**
 * Unified startup Phase 1 + Phase 2:
 *  1. Wait for initial BlockScan price catch-up & startup revalidation (0 stale prewarm, 0 WS open).
 *  2. Create/obtain `BackrunVictimRuntime`, wait for initial overlay + authority/leg prewarm (`ready` + `settled`).
 *  3. Re-confirm canonical latest block `(number, hash)`:
 *     - If canonical height advanced during prewarm, incrementally advance (`overlay delta`, no duplicate full prewarm)
 *       and re-confirm.
 *     - If same-height hash changed (reorg), refuse to open listeners on the orphaned hash and wait until
 *       canonical `(number, hash)` is matched by both `victimRuntime.currentHead()` and `graph`.
 *  Steady-state cost after return: 0 timers, 0 listeners, 0 extra RPCs.
 */
export async function prepareSynchronizedVictimRuntime(input: {
  readonly runtime?: OrderflowCatchupRuntimeHooks;
  readonly createVictimRuntime: () => Promise<BackrunVictimRuntime>;
  readonly signal?: AbortSignal;
  readonly skipStartupSync?: boolean;
}): Promise<{
  readonly victimRuntime: BackrunVictimRuntime;
  readonly syncedHead: BackrunBlockHeader;
}> {
  const { signal } = input;
  signal?.throwIfAborted();

  if (!input.skipStartupSync) {
    await input.runtime?.waitForInitialPriceCatchup?.(signal);
    signal?.throwIfAborted();
  }

  const victimRuntime = await input.createVictimRuntime();
  signal?.throwIfAborted();

  let curHead = await abortableWait(victimRuntime.ready(), signal);
  if (typeof victimRuntime.settled === "function") {
    await abortableWait(victimRuntime.settled(), signal);
  }
  curHead = victimRuntime.currentHead() ?? curHead;

  if (input.skipStartupSync || typeof input.runtime?.readCanonicalLatestHead !== "function") {
    return { victimRuntime, syncedHead: curHead };
  }

  const pollMs = Math.max(10, input.runtime.reorgPollIntervalMs ?? 200);
  while (true) {
    signal?.throwIfAborted();
    const canonical = await abortableWait(input.runtime.readCanonicalLatestHead(signal), signal);
    if (!canonical) {
      return { victimRuntime, syncedHead: victimRuntime.currentHead() ?? curHead };
    }
    const headNow = victimRuntime.currentHead();
    const graphBlock = victimRuntime.graph?.currentSourceBlock;
    const graphHash =
      typeof victimRuntime.graph?.currentSourceBlockHash === "string"
        ? victimRuntime.graph.currentSourceBlockHash.toLowerCase()
        : headNow?.hash.toLowerCase();
    const canonicalHash = canonical.hash.toLowerCase();

    if (
      headNow &&
      headNow.number === canonical.number &&
      headNow.hash.toLowerCase() === canonicalHash &&
      (graphBlock === undefined || graphBlock === canonical.number) &&
      (!graphHash || graphHash === canonicalHash)
    ) {
      return { victimRuntime, syncedHead: headNow };
    }

    if (!headNow || canonical.number > headNow.number) {
      if (typeof input.runtime.advanceToCanonicalHead === "function") {
        const waitNextHead = waitForVictimHeadAtLeast(
          victimRuntime,
          canonical.number,
          pollMs * 4,
          signal,
        );
        await abortableWait(input.runtime.advanceToCanonicalHead(canonical, signal), signal);
        await waitNextHead;
      } else {
        await waitForNextHeadOrPoll(victimRuntime, pollMs, signal);
      }
      if (typeof victimRuntime.settled === "function") {
        await abortableWait(victimRuntime.settled(), signal);
      }
      continue;
    }

    // Same-height hash mismatch (or local head temporarily ahead of reorged canonical tip):
    // never open orderflow listeners against orphaned state; wait for next head publication or poll.
    await waitForNextHeadOrPoll(victimRuntime, pollMs, signal);
    if (typeof victimRuntime.settled === "function") {
      await abortableWait(victimRuntime.settled(), signal);
    }
  }
}

function waitForVictimHeadAtLeast(
  victimRuntime: BackrunVictimRuntime,
  minBlockNumber: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const existing = victimRuntime.currentHead();
  if (existing && existing.number >= minBlockNumber) return Promise.resolve();
  if (typeof victimRuntime.onHeadResolved !== "function") return Promise.resolve();
  const waiter = new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsub = victimRuntime.onHeadResolved((h) => {
      if (h.number >= minBlockNumber) {
        if (timer !== undefined) clearTimeout(timer);
        unsub();
        resolve();
      }
    });
    const recheck = victimRuntime.currentHead();
    if (recheck && recheck.number >= minBlockNumber) {
      unsub();
      resolve();
      return;
    }
    timer = setTimeout(() => {
      unsub();
      resolve();
    }, timeoutMs);
    timer.unref?.();
  });
  return abortableWait(waiter, signal);
}

function waitForNextHeadOrPoll(
  victimRuntime: BackrunVictimRuntime,
  pollMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const waiter = new Promise<void>((resolve) => {
    let unsub: (() => void) | undefined;
    const timer = setTimeout(() => {
      unsub?.();
      resolve();
    }, pollMs);
    timer.unref?.();
    if (typeof victimRuntime.onHeadResolved === "function") {
      unsub = victimRuntime.onHeadResolved(() => {
        clearTimeout(timer);
        unsub?.();
        resolve();
      });
    }
  });
  return abortableWait(waiter, signal);
}

/**
 * Unified startup Phase 3: validates `BoundedLiveSession` `permit.json` against the
 * synchronized live head (`syncedHead.number + 1`) right before opening listeners.
 */
export function assertStartupBoundedLivePermit(input: {
  readonly effectiveDryRun: boolean;
  readonly ownerAddress: string;
  readonly executorAddress: string;
  readonly targetBlock: number;
  readonly profitMode: ProfitMode;
  readonly label: string;
}): void {
  if (input.effectiveDryRun) return;
  const checkActive = (targetBlock: number): void => {
    const startupSession = captureBoundedLiveSession({
      wallet: input.ownerAddress,
      executor: input.executorAddress,
      chainId: 1,
      targetBlock,
      mode: "backrun",
      profitMode: input.profitMode,
    });
    if (!startupSession) {
      throw new Error(`live ${input.label} submission requires an active BoundedLiveSession permit`);
    }
    startupSession.assertActive();
  };
  try {
    checkActive(input.targetBlock);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === "bounded-live:inactive") {
      assertPendingBoundedLiveSession({
        wallet: input.ownerAddress,
        executor: input.executorAddress,
        profitMode: input.profitMode,
        mode: "backrun",
      });
    } else if (msg === "bounded-live:target-outside-window") {
      // Fast local Reth confirms head N and activates permit.json with firstTargetBlock = N + 2
      // (authorizing source N + 1 -> target N + 2) while listener startup is still finishing
      // prewarm on head N (targetBlock = N + 1). Allow ONLY that exact 1-block pre-activation
      // boundary; expired windows (targetBlock > lastTargetBlock) and >1-block gaps still fail closed.
      checkActive(input.targetBlock + 1);
    } else {
      throw err;
    }
  }
}

export interface ManagedOrderflowListener {
  readonly id: string;
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
  readonly isConnected: () => boolean;
}

/**
 * Unified startup Phase 4: starts all configured orderflow listeners once with
 * single-flight duplicate-subscription protection. If any listener fails or
 * shutdown/abort arrives mid-startup:
 *  1. Records the actual per-listener confirmed subscription flags into the journal;
 *  2. Stops every listener (both succeeded and failed, cancelling reconnect timers)
 *     and runs `onCleanupResources` so zero sockets/timers leak.
 */
export async function activateOrderflowListeners(input: {
  readonly listeners: readonly ManagedOrderflowListener[];
  readonly signal?: AbortSignal;
  readonly isStopped?: () => boolean;
  readonly recordCurrentHeadFlags?: () => void;
  readonly onCleanupResources?: () => Promise<void> | void;
}): Promise<{
  readonly stopListeners: () => Promise<void>;
}> {
  let active = false;
  let stoppingPromise: Promise<void> | null = null;
  const startedIds = new Set<string>();

  const stopListeners = (): Promise<void> => {
    if (stoppingPromise) return stoppingPromise;
    active = false;
    stoppingPromise = (async () => {
      await Promise.allSettled(
        [...input.listeners].reverse().map(async (listener) => {
          await listener.stop().catch(() => {});
        }),
      );
    })();
    return stoppingPromise;
  };

  const abortedOrStopped = (): boolean =>
    Boolean(input.signal?.aborted) || Boolean(input.isStopped?.());

  if (abortedOrStopped()) {
    input.recordCurrentHeadFlags?.();
    await stopListeners();
    await input.onCleanupResources?.();
    input.signal?.throwIfAborted();
    throw new Error("orderflow listener startup aborted because trigger is stopped");
  }

  const results = await Promise.allSettled(
    input.listeners.map(async (listener) => {
      if (startedIds.has(listener.id)) {
        throw new Error(`duplicate orderflow listener id in startup lifecycle: ${listener.id}`);
      }
      startedIds.add(listener.id);
      if (abortedOrStopped()) {
        input.signal?.throwIfAborted();
        throw new Error(`orderflow listener ${listener.id} skipped because startup aborted`);
      }
      await listener.start();
    }),
  );

  const firstRejection = results.find(
    (r): r is PromiseRejectedResult => r.status === "rejected",
  );
  if (firstRejection || abortedOrStopped()) {
    // Record honest real-time subscription flags (confirmed=true, failed/unstarted=false)
    // before tearing down all listeners and timers.
    try {
      input.recordCurrentHeadFlags?.();
    } catch {
      // Never mask startup failure with journal error.
    }
    await stopListeners();
    await input.onCleanupResources?.();
    if (firstRejection) {
      throw firstRejection.reason;
    }
    input.signal?.throwIfAborted();
    throw new Error("orderflow listener startup aborted during listener activation");
  }

  active = true;
  input.recordCurrentHeadFlags?.();
  if (!active) {
    await stopListeners();
  }
  return { stopListeners };
}

/**
 * Startup progress heartbeat shared by backrun triggers. Emitted while the victim runtime is still
 * catching up (before any orderflow listener is started) so supervisors can tell "still working"
 * from "hung". It is deliberately a `progress` line, never a `metrics` line: readiness checks must
 * require the post-activation `metrics {"phase":"active"}` evidence instead.
 */
export function startCatchupProgressHeartbeat(input: {
  readonly log: (msg: string) => void;
  readonly mode: string;
  readonly intervalMs?: number;
  readonly now?: () => number;
}): () => void {
  const now = input.now ?? Date.now;
  const startedAt = now();
  const emit = (): void =>
    input.log(`progress ${JSON.stringify({ mode: input.mode, phase: "waiting-for-catchup", elapsedMs: now() - startedAt })}`);
  emit();
  const timer = setInterval(emit, input.intervalMs ?? 15_000);
  timer.unref?.();
  return () => clearInterval(timer);
}

