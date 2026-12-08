import type {
  AdapterGenerationFence,
  CentralScheduleDecision,
  CentralAdapterRuntime,
  CentralAdapterScheduler,
  AdapterWorkControl,
  CentralAdapterPolicyInput,
  CentralCallerAuthority,
} from "./adapter-work-intent.js";
import {
  normalizeTransactionOrigin,
  snapshotCentralCallerAuthority,
} from "./adapter-work-intent.js";
import {
  rethLaneForAdapterStage,
} from "./transport-schedule-policy.js";
import type { RethTransportScheduler } from "./reth-transport-scheduler.js";
import { createHash } from "node:crypto";
import { recordAdapterRequestCompletion } from "./adapter-request-observation.js";
import { ethers } from "ethers";
import { RevmStrictError } from "./revm-sim-client.js";
import { getEthersCallRpcError, isRpcThrottleError } from "./rpc-throttle-guard.js";
import {
  createBoundedRequestExecutor,
  physicalAdapterRequestFingerprint,
  type AdapterRequest,
  type AdapterRequestResult,
  type CanonicalSource,
} from "./venues/adapter-request-program.js";
import {
  hashCanonical,
  type CanonicalValue,
} from "./venues/canonical-value.js";
import type { StateBackend } from "../shared/state/state-backend.js";
import type { PinnedRethQuoteBackend } from "./pinned-reth-quote-backend.js";
import type { CompiledExactPrefix, ExactPrefixReadInput, ExactPrefixReadResult } from "./exact-prefix-context.js";

interface StrictProvider {
  call(
    tx: { readonly to: string; readonly data: string; readonly from?: string; readonly blockTag?: number },
    block?: number,
    control?: AdapterWorkControl,
  ): Promise<string>;
  getCode(
    address: string,
    block?: number,
    control?: AdapterWorkControl,
  ): Promise<string>;
  getStorage(
    address: string,
    slot: string,
    block?: number,
    control?: AdapterWorkControl,
  ): Promise<string>;
}

export interface StrictSimulationTransport {
  /** Trusted transport configuration, never supplied by a Family. */
  readonly executorProgramCodeHash?: string;
  readonly counterfactualExecutorCode?: Readonly<{ address: string; keccak256: string }>;
  /** Source-owner selection for a sealed caller role. The selected transport
   * owns its own bytecode provenance; requests cannot supply a transport. */
  forRequest?(input: Parameters<StrictSimulationTransport["simulate"]>[0]): Promise<StrictSimulationTransport>;
  /** Standalone execution, not an Exact quote or a profitable-plan verdict. */
  simulateStandalone?(input: {
    readonly source: CanonicalSource;
    readonly callerAuthority: CentralCallerAuthority;
    readonly control?: AdapterWorkControl;
    readonly scriptHex: string;
    readonly inputToken: string;
    readonly inputAmount: bigint;
  }): Promise<import("./simulator/eth-simulate-v1.js").StandaloneExecutionResult & {
    readonly inputPreparationMs: number; readonly simulationMs: number; readonly reusedInputFunding: boolean;
  }>;
  simulatePrefix?(input: ExactPrefixReadInput): Promise<ExactPrefixReadResult>;
  simulate(input: {
    readonly request: Extract<
      AdapterRequest,
      {
        readonly kind:
          | "state-override-simulation"
          | "effect-delta-simulation";
      }
    >;
    readonly source: CanonicalSource;
    /** Invocation-bound facts, never simulator-construction caller hints. */
    readonly callerAuthority: CentralCallerAuthority;
    readonly control?: AdapterWorkControl;
  }): Promise<{
    readonly data: string;
    readonly effects?: {
      readonly tokenDeltas?: readonly {
        readonly token: string;
        readonly account: string;
        readonly delta: bigint;
      }[];
      readonly nativeDeltas?: readonly {
        readonly account: string;
        readonly delta: bigint;
      }[];
      readonly totalSupplyDeltas?: readonly {
        readonly token: string;
        readonly delta: bigint;
      }[];
      readonly logs?: readonly {
        readonly address: string;
        readonly topics: readonly string[];
        readonly data: string;
      }[];
    };
  }>;
}

/**
 * Production-shaped strict central adapter runtime (Phase E pipeline
 * prerequisite). Identity/current-state reads (eth-call, get-code,
 * get-storage) execute against the JSON-RPC provider at the canonical
 * source block; simulation requests are fail-closed with
 * resource-limited until the revm-backed simulation transport lands. The
 * scheduler/budget/fence surfaces follow the central runtime contract so
 * `runStrictFamilyLifecycle` can run with this runtime in production.
 */
export function createStrictCentralAdapterRuntime(input: {
  /** Internal Exact view: requests cannot fall back to source-only transports. */
  readonly exactPrefixContext?: { readonly prefix: CompiledExactPrefix; readonly source: CanonicalSource };
  readonly exactQuoteCache?: import("./adapter-family-exact-quote-cache.js").AdapterFamilyExactQuoteCache;
  readonly provider: Pick<
    StrictProvider,
    "call" | "getCode" | "getStorage"
  >;
  readonly simulator?: StrictSimulationTransport;
  readonly generationFence: AdapterGenerationFence;
  /**
   * Family-declared verified-actor evidence map (evidence id -> probe
   * actor). Families whose identity/active proof uses
   * `caller: "verified-actor"` bind through this authority; omitting an
   * actor keeps that family fail-closed at caller-authority instead of
   * pretending the capability exists.
   */
  readonly verifiedActors?: Readonly<Record<string, string>>;
  /**
   * Sender sealed by the current candidate's canonical observation evidence.
   * This is deliberately independent from `executor`: a production BotVM must
   * never impersonate the sender of an observed protocol interaction.
   */
  readonly observedSender?: string;
  /**
   * Central executor address. Families whose programs declare
   * caller: "executor" (e.g. univ3 exact through the swap router) bind
   * through this authority; omitting it keeps those families fail-closed
   * at caller-authority.
   */
  readonly executor?: string;
  /** Trusted outer transaction sender; never inferred from another caller role. */
  readonly transactionOrigin?: string;
  /**
   * Pass-scoped source-pinned exact caller.  It owns only batching/transport
   * for ordinary eth_call requests; authority, decoding and execution remain
   * in this central runtime.  The backend is intentionally opaque to Family
   * code and is never used for pricing/identity work.
   */
  readonly exactCallBackend?: Pick<StateBackend, "call">;
  /**
   * Optional source-pinned batch transport for producer pricing eth_call
   * work. It changes only physical transport; the central runtime retains
   * scheduling, decoding, publication and generation authority.
   */
  readonly producerCallBackend?: Pick<StateBackend, "call">;
  /**
   * Successful same-source bytes for producer/Funding and ordinary Exact.
   * Misses retain their original transport; no handles/authority are reused.
   */
  readonly producerCallCache?: Pick<PinnedRethQuoteBackend, "callCached">;
  /** Upper bound on requests admitted per work batch; default 512. */
  readonly maxRequestsPerBatch?: number;
  /**
   * Shared physical-transport permit scheduler. When supplied, every
   * reth-bound request (eth-call/get-code/get-storage) executes inside
   * scheduler.run(schedule.rethLane, ...) so producer lanes keep their
   * reserved capacity and exact/discovery share the residual. Simulation
   * requests bypass the scheduler (they hit the revm-sim daemon, not reth).
   */
  readonly transportScheduler?: Pick<RethTransportScheduler, "run">;
}): CentralAdapterRuntime {
  let now = Date.now();
  const maxRequestsPerBatch = input.maxRequestsPerBatch ?? 512;
  const sharedSourceReads = createSharedSourceReadCache();
  const verifiedActors = Object.freeze({ ...(input.verifiedActors ?? {}) });
  // Cache only the pure address conversion, never the caller authority. Exact
  // rebinds at every fence and must still observe changes to the input values.
  // One validated string per role bounds retention; invalid inputs are not kept.
  const executorAddress = lastValidatedAddress();
  const observedSenderAddress = lastValidatedAddress();
  const transactionOrigin = input.transactionOrigin === undefined
    ? undefined
    : normalizeTransactionOrigin(input.transactionOrigin);
  const scheduler: CentralAdapterScheduler = Object.freeze({
    issueExecutor(
      issueInput: Parameters<CentralAdapterScheduler["issueExecutor"]>[0],
    ) {
      const issuedAtMs = Date.now();
      const callerAuthority = snapshotCentralCallerAuthority(issueInput.callerAuthority ?? {});
      const control = issueInput.control === undefined ? undefined
        : Object.freeze({ ...issueInput.control });
      // Direct executor harnesses may omit issuance metadata; they still bind
      // a detached execution source and receive the same generation fences.
      const issuedSource = issueInput.source === undefined ? undefined
        : Object.freeze({ ...issueInput.source });
      const issuedGeneration = issueInput.generation;
      // Snapshot diagnostic identifiers at issuance, including for queued work.
      // Direct executor harnesses may omit subject metadata.
      const diagnosticSubject = Object.freeze({
        subjectKey: issueInput.subjectKey ?? null,
        instanceKey: issueInput.subject?.instanceKey,
        routeKey: issueInput.subject?.routeKey,
      });
      let transportWallMs = 0;
      const executor = createBoundedRequestExecutor({
        assertSupported: (requirements) => {
          void issueInput;
          void requirements;
        },
        assertCallerBinding() {},
        assertWithinBudget: (_familyId, requests) => {
          // A declared Exact program may need no reads. It still traverses
          // central admission, execution/source fences and trusted decode;
          // only physical transport is empty. Never require a dummy RPC.
          if (!Array.isArray(requests)) {
            throw new Error("strict central runtime requires a request batch");
          }
        },
        execute: async (execution) => {
          const startedAtMs = Date.now();
          const source = Object.freeze({ ...execution.source });
          if (issuedSource !== undefined && (
            source.number !== issuedSource.number ||
            source.hash.toLowerCase() !== issuedSource.hash.toLowerCase() ||
            source.generation !== issuedSource.generation
          )) throw new Error("strict execution escaped its issued source");
          const assertCurrent = (): void => {
            try {
              assertTransportControl(control);
              input.generationFence.assertCurrent(issuedGeneration ?? source.generation, source);
              const prefixSource = input.exactPrefixContext?.source;
              if (prefixSource !== undefined && (prefixSource.number !== source.number ||
                  prefixSource.hash.toLowerCase() !== source.hash.toLowerCase() ||
                  prefixSource.generation !== source.generation)) {
                throw new Error("exact prefix escaped its source");
              }
              assertTransportControl(control);
            } catch (error) {
              sharedSourceReads.retire(source, control);
              throw error;
            }
          };
          assertCurrent();
          // issueExecutor is the central contract entry; direct harness calls may
          // omit schedule entirely, so resolve the lane defensively.
          const rethLane = (issueInput.schedule as
            Partial<CentralScheduleDecision> | undefined)?.rethLane ?? "exact";
          const producerCallBackend =
            rethLane === "producer-bulk" || rethLane === "producer-critical"
              ? input.producerCallBackend
              : undefined;
          const callBackend = rethLane === "exact"
            ? input.exactCallBackend
            : producerCallBackend;
          const sourceReads = new Map<AdapterRequest, SharedSourceRead>();
          /*
           * Simulation requests hit the revm-sim daemon (not reth) and must
           * NOT consume a reth transport permit; only eth-call / get-code /
           * get-storage are reth-bound. The shared permit scheduler (when
           * wired) keeps the producer lanes' reserved capacity intact while
           * exact/discovery share the residual — the same physical-transport
           * contract the legacy runtime used.
           */
          const runRequest = async (
            request: AdapterRequest,
          ): Promise<AdapterRequestResult> => {
            assertCurrent();
            const requestStartedAtMs = Date.now();
            let requestStatus = "failed";
            let requestOutcome = "failed";
            const logEthCall = (phase: "submitted" | "completed"): void => {
              try {
                if (process.env.SEARCHER_STRICT_ETH_CALL_TIMING !== "1" || request.kind !== "eth-call") return;
                const caller = request.caller;
                const from = caller?.kind === "executor" ? callerAuthority.executor
                  : caller?.kind === "transaction-origin" ? callerAuthority.transactionOrigin
                  : caller?.kind === "observed-sender" ? callerAuthority.observedSender
                  : caller?.kind === "verified-actor" ? callerAuthority.verifiedActors?.[caller.evidenceId]
                  : undefined;
                const atMs = Date.now();
                console.log(`[strict-eth-call-timing] ${JSON.stringify({
                  phase, atMs, startedAtMs: requestStartedAtMs,
                  wallMs: Math.max(0, atMs - requestStartedAtMs),
                  sourceBlock: source.number, sourceBlockHash: source.hash.toLowerCase(), generation: source.generation,
                  familyId: execution.familyId, requestId: request.id, to: request.to.toLowerCase(),
                  ...diagnosticSubject,
                  from: from?.toLowerCase() ?? null,
                  // Hash calldata bytes, never emit payloads or transport URLs.
                  calldataSha256: createHash("sha256").update(Buffer.from(request.data.slice(2), "hex")).digest("hex"),
                  outcome: phase === "submitted" ? "pending" : requestOutcome,
                  aborted: control?.signal?.aborted === true,
                })}`);
              } catch { /* Diagnostics cannot affect transport or its fences. */ }
            };
            try {
              logEthCall("submitted");
              const result = await executeRequest(
                input.provider,
                input.simulator,
                request,
                source,
                assertCurrent,
                callerAuthority,
                control,
                callBackend,
                rethLane === "producer-bulk" ||
                  rethLane === "producer-critical" || rethLane === "exact"
                  ? input.producerCallCache
                  : undefined,
                sourceReads.get(request)?.promise,
                input.exactPrefixContext?.prefix,
              );
              requestStatus = result.ok ? "returned" : "not-ok";
              requestOutcome = result.ok ? result.completion : result.failure;
              return result;
            } finally {
              try {
                if (process.env.SEARCHER_VERBOSE_QUOTE_LOGS === "1" &&
                    (request.kind === "state-override-simulation" || request.kind === "effect-delta-simulation")) {
                  console.log(`[strict-simulation-timing] ${JSON.stringify({
                    sourceBlock: source.number, sourceBlockHash: source.hash, generation: source.generation,
                    familyId: execution.familyId, requestId: request.id, kind: request.kind,
                    startedAtMs: requestStartedAtMs, wallMs: Date.now() - requestStartedAtMs,
                    status: requestStatus, aborted: control?.signal?.aborted === true,
                  })}`);
                }
              } catch { /* Diagnostics cannot bypass the source fence below. */ }
              // Outside request/domain error conversion, including direct
              // executor use without executeAdapterWork's outer fence.
              try {
                assertCurrent();
                recordAdapterRequestCompletion(requestOutcome);
              } catch (error) {
                requestOutcome = "fenced";
                throw error;
              } finally {
                logEthCall("completed");
              }
            }
          };
          const rethBound = execution.requests.filter((request) =>
            input.exactPrefixContext === undefined &&
            request.kind !== "state-override-simulation" &&
            request.kind !== "effect-delta-simulation"
          );
          const simulated = execution.requests.filter((request) =>
            input.exactPrefixContext !== undefined ||
            request.kind === "state-override-simulation" ||
            request.kind === "effect-delta-simulation"
          );
          const transportScheduler = input.transportScheduler;
          const rethStartedAtMs = Date.now();
          let queueWaitMs = 0;
          /*
           * Producer-internal work (the session's own instance pricing refresh
           * and funding liquidity reads) must NOT route through the shared
           * permit scheduler: it is the producer itself, and permit-limiting
           * it made the 1706-instance refresh queue ~145ms per batch behind
           * itself (7-8s producer generations) while the pass's funding
           * queued ~1s per call (13-15s exact_refine). Only the pass's exact
           * traffic (exact-refine lane) competes with the producer and needs
           * the permit reservation. Producer-bulk / producer-critical /
           * discovery work is the producer's own pipeline: bypass.
           */
          const producerInternal =
            rethLane === "producer-bulk" ||
            rethLane === "producer-critical" ||
            rethLane === "discovery";
          /*
           * A pass-scoped exact backend already batches its eth_call items and
           * owns the exact transport permit.  Do not wrap those calls in a
           * second scheduler permit: nested acquisition serializes the batch
           * behind the same residual slot and defeats the batching path.
           * Code/storage reads still use the ordinary central permit.
           */
          const callBatchOwned = callBackend !== undefined;
          const codeBatchOwned =
            callBatchOwned &&
            typeof (callBackend as { getCode?: unknown }).getCode === "function";
          const batchedCalls = callBatchOwned
            ? rethBound.filter(
                (request) =>
                  request.kind === "eth-call" ||
                  (codeBatchOwned && request.kind === "get-code"),
              )
            : [];
          const directReth = callBatchOwned
            ? rethBound.filter(
                (request) =>
                  request.kind !== "eth-call" &&
                  !(codeBatchOwned && request.kind === "get-code"),
              )
            : rethBound;
          // Reserve raw source reads before queueing the physical group. Only
          // misses belong to its permit; hits/joiners issue their own results.
          for (const request of directReth) {
            if (request.kind !== "get-code" && request.kind !== "get-storage") continue;
            // Production declarations are frozen; direct executor harnesses
            // can still mutate their request while this physical read queues.
            const read = Object.freeze({ ...request });
            const shared = sharedSourceReads.reserve(source, rethLane, read, control, async () => {
              assertCurrent();
              const data = await withRpcRetry(() => read.kind === "get-code"
                ? input.provider.getCode(read.address, source.number, control)
                : input.provider.getStorage(read.address, read.slot, source.number, control), control);
              assertCurrent();
              return data;
            });
            if (shared !== undefined) sourceReads.set(request, shared);
          }
          const physicalRequests = directReth.filter(request =>
            !sourceReads.has(request) || sourceReads.get(request)!.owner !== undefined);
          const runPhysicalRequests = async (): Promise<AdapterRequestResult[]> =>
            (await awaitAllDrained(physicalRequests.map(async request => {
              const owner = sourceReads.get(request)?.owner;
              if (owner !== undefined) { await owner.run(); return []; }
              return [await runRequest(request)];
            }))).flat();
          // Requests in this execution are independent. Enqueue batched calls
          // while direct reads wait for their permit or response; dependent
          // programs still wait for this complete, fenced result set.
          const directWork = async (): Promise<AdapterRequestResult[]> => {
            try {
              if (physicalRequests.length === 0) return [];
              // Preserve one permit for this execution's physical direct
              // group. Never hold it while waiting on another group's read.
              return transportScheduler === undefined || producerInternal
                ? await runPhysicalRequests()
                : await transportScheduler.run(
                  rethLane,
                  control?.signal ??
                    new AbortController().signal,
                  (lease) => {
                    queueWaitMs = Math.max(0, lease.queueWaitMs);
                    return runPhysicalRequests();
                  },
                );
            } catch (error) {
              for (const shared of sourceReads.values()) shared.owner?.reject(error);
              throw error;
            }
          };
          const [directResults, sharedResults, batchedResults] = await awaitAllDrained([
            directWork(),
            awaitAllDrained([...sourceReads.keys()].map(runRequest)),
            awaitAllDrained(batchedCalls.map(runRequest)),
          ]);
          const rethResults = [...directResults, ...sharedResults, ...batchedResults];
          if (rethBound.length > 0) {
            const elapsedMs = Date.now() - rethStartedAtMs;
            if (elapsedMs > 200) {
              console.log(
                "[strict-exec] lane=" + rethLane +
                  " rethCalls=" + rethBound.length +
                  " simCalls=" + simulated.length +
                  " wallMs=" + elapsedMs +
                  " queueWaitMs=" + queueWaitMs +
                  " family=" + execution.familyId,
              );
            }
          }
          const simResults = simulated.length === 0
            ? []
            : await awaitAllDrained(simulated.map(runRequest));
          const results = execution.requests.map((request) => {
            const found = [...rethResults, ...simResults].find(
              (result) => result.id === request.id,
            );
            if (found === undefined) {
              throw new Error(
                `strict central runtime lost result for ${request.id}`,
              );
            }
            return found;
          });
          assertCurrent();
          transportWallMs = Date.now() - startedAtMs;
          return results;
        },
        sealStaticEvidenceReuseProof: (proofInput) => ({
          proofHash: createHash("sha256")
            .update(JSON.stringify({
              reusePolicy: proofInput.reusePolicy,
              source: proofInput.source,
              requests: proofInput.requests.map((request) => ({
                id: request.id,
                kind: request.kind,
                to: "to" in request ? request.to : undefined,
                address: "address" in request ? request.address : undefined,
                data: "data" in request ? request.data : undefined,
              })),
              resultsFingerprint: proofInput.trustedResultsFingerprint,
            }))
            .digest("hex"),
        }),
      });
      return Object.freeze({
        executor,
        timing: () => ({
          queueWaitMs: Math.max(0, Date.now() - issuedAtMs),
          transportWallMs,
          attempts: 1,
        }),
      });
    },
  });
  return Object.freeze({
    get executorProgramCodeHash() { return input.simulator?.executorProgramCodeHash; },
    ...(input.simulator?.simulatePrefix === undefined ? {} : {
      withExactPrefix(prefix: CompiledExactPrefix, source: CanonicalSource) {
        input.generationFence.assertCurrent(source.generation, source);
        return createStrictCentralAdapterRuntime({ ...input,
          exactQuoteCache: undefined, producerCallCache: undefined,
          exactPrefixContext: Object.freeze({ prefix: Object.freeze({ ...prefix }),
            source: Object.freeze({ ...source }) }),
        });
      },
    }),
    ...(input.exactQuoteCache === undefined ? {} : { exactQuoteCache: input.exactQuoteCache }),
    clock: { nowMs: () => now++ },
    generationFence: input.generationFence,
    callerAuthority: {
      bind: (bindingInput: { readonly callerRole?: string }) => Object.freeze({
        ...(transactionOrigin === undefined ? {} : { transactionOrigin }),
        ...(input.executor === undefined
          ? {}
          : { executor: executorAddress(input.executor) }),
        // Generic observed-sender binding: production supplies the sender
        // sealed by candidate observation evidence. Never derive it from the
        // executor/BotVM address.
        ...(input.observedSender !== undefined &&
            bindingInput.callerRole === "observed-sender"
          ? {
              observedSender: observedSenderAddress(input.observedSender),
            }
          : {}),
        ...(Object.keys(verifiedActors).length === 0
          ? {}
          : { verifiedActors }),
      }),
    },
    policy: {
      bind: (policyInput: CentralAdapterPolicyInput) => ({
        lane: policyInput.stage === "identity"
          ? "critical-proof" as const
          : "background" as const,
        deadlineAtMs: 100_000,
        maxAttempts: 1,
        transportPool: "state-read" as const,
        fairnessKey: policyInput.subjectKey,
        // Architecture-neutral step scheduling: the policy maps the stage to
        // the shared transport lane so the runtime below can execute physical
        // reth I/O through the shared permit scheduler.
        rethLane: rethLaneForAdapterStage(policyInput.stage),
      }),
    },
    budgets: {
      assertAdmitted(
        schedule: CentralScheduleDecision,
        requests: readonly AdapterRequest[],
      ) {
        if (
          !Number.isSafeInteger(schedule.deadlineAtMs) ||
          schedule.deadlineAtMs <= 0
        ) {
          throw new Error(
            "strict central budget requires a positive deadline",
          );
        }
        if (requests.length > maxRequestsPerBatch) {
          throw new Error(
            `strict central budget exceeds batch cap: ` +
              `${requests.length} > ${maxRequestsPerBatch}`,
          );
        }
      },
    },
    scheduler,
  });
}

function lastValidatedAddress(): (value: string) => string {
  let previous: string | undefined;
  let normalized: string | undefined;
  return value => {
    if (typeof value === "string" && value === previous) return normalized!;
    const next = ethers.getAddress(value).toLowerCase();
    previous = value;
    normalized = next;
    return next;
  };
}

/** Preserve the first rejection without releasing ownership of running work. */
async function awaitAllDrained<T>(work: readonly Promise<T>[]): Promise<T[]> {
  try {
    return await Promise.all(work);
  } catch (error) {
    await Promise.allSettled(work);
    throw error;
  }
}

interface SharedSourceRead {
  readonly promise: Promise<string>;
  readonly owner?: { run(): Promise<void>; reject(error: unknown): void };
}

/** Runtime-local raw bytes: 256 combined entries, code <=32 KiB or one storage word. */
function createSharedSourceReadCache() {
  const entries = new Map<string, {
    sourceKey: string; signal: AbortSignal; deadlineAtMs: number;
    settled: boolean; promise: Promise<string>;
  }>();
  const signalIds = new WeakMap<AbortSignal, number>();
  let nextSignalId = 0;
  const sourceKey = (source: CanonicalSource) =>
    JSON.stringify([source.number, source.hash.toLowerCase(), source.generation]);
  return {
    retire(source: CanonicalSource, control: AdapterWorkControl | undefined): void {
      const key = sourceKey(source);
      for (const [id, entry] of entries) {
        if (entry.sourceKey === key && entry.signal === control?.signal && entry.deadlineAtMs === control?.deadlineAtMs) {
          // Drop reuse, not the transport or existing waiters' ownership.
          entries.delete(id);
        }
      }
    },
    reserve(source: CanonicalSource, lane: string,
      request: Extract<AdapterRequest, { kind: "get-code" | "get-storage" }>,
      control: AdapterWorkControl | undefined, load: () => Promise<string>): SharedSourceRead | undefined {
      // A shared AbortSignal plus a finite deadline is an explicit lifetime.
      // Uncontrolled or partially controlled harnesses retain the old path.
      const signal = control?.signal;
      const deadlineAtMs = control?.deadlineAtMs;
      if (signal === undefined || deadlineAtMs === undefined || !Number.isSafeInteger(deadlineAtMs)) return undefined;
      let signalId = signalIds.get(signal);
      if (signalId === undefined) signalIds.set(signal, signalId = ++nextSignalId);
      const pin = sourceKey(source);
      const key = JSON.stringify([pin, lane, request.kind, request.address.toLowerCase(),
        request.kind === "get-storage" ? request.slot.toLowerCase() : null, signalId, deadlineAtMs]);
      const existing = entries.get(key);
      if (existing !== undefined) {
        entries.delete(key); entries.set(key, existing);
        return { promise: existing.promise };
      }
      if (entries.size >= 256) {
        for (const [id, entry] of entries) {
          if (entry.settled || entry.signal.aborted || Date.now() >= entry.deadlineAtMs) {
            entries.delete(id);
            break;
          }
        }
      }
      let resolve!: (data: string) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
      // A synchronous scheduler rejection can precede waiter attachment.
      void promise.catch(() => {});
      const entry = { sourceKey: pin, signal, deadlineAtMs, settled: false, promise };
      // All slots in flight: execute overflow normally without evicting or
      // cancelling any owner. Its completion must not repopulate this cache.
      if (entries.size < 256) entries.set(key, entry);
      const forget = () => { if (entries.get(key) === entry) entries.delete(key); };
      const fail = (error: unknown) => { forget(); entry.settled = true; reject(error); };
      return { promise, owner: {
        reject: fail,
        async run() {
          try {
            const data = await load();
            entry.settled = true;
            if (signal.aborted || Date.now() >= deadlineAtMs || typeof data !== "string" ||
                (request.kind === "get-storage" ? !/^0x[0-9a-fA-F]{64}$/.test(data)
                  : data.length > 2 + 2 * 32_768 || !/^0x(?:[0-9a-fA-F]{2})*$/.test(data))) forget();
            resolve(data);
          } catch (error) { fail(error); }
        },
      } };
    },
  };
}

async function executeRequest(
  provider: Pick<StrictProvider, "call" | "getCode" | "getStorage">,
  simulator: StrictSimulationTransport | undefined,
  request: AdapterRequest,
  source: CanonicalSource,
  assertCurrent: () => void,
  callerAuthority: CentralCallerAuthority,
  control?: AdapterWorkControl,
  exactCallBackend?: Pick<StateBackend, "call">,
  producerCallCache?: Pick<PinnedRethQuoteBackend, "callCached">,
  sharedSourceRead?: Promise<string>,
  prefix?: CompiledExactPrefix,
): Promise<AdapterRequestResult> {
  assertTransportControl(control);
  try {
    if (prefix === undefined && simulator?.forRequest &&
        (request.kind === "effect-delta-simulation" || request.kind === "state-override-simulation")) {
      try {
        simulator = await simulator.forRequest({ request, source, callerAuthority,
          ...(control === undefined ? {} : { control }) });
        assertCurrent(); assertTransportControl(control);
        if (simulator.forRequest) throw new RevmStrictError("validation", "recursive strict simulation selection");
      } catch (error) {
        assertCurrent();
        if (!(error instanceof RevmStrictError)) throw error;
        // Selection precedes execution. It cannot prove a protocol revert or
        // a resource shortage; retain existing cancellation/deadline meanings.
        // Only the finite error kind is logged, never provider error text.
        console.warn(`[strict-runtime] strict simulation caller selection failed: ${error.kind}`);
        const failure = transportControlFailure(control, error);
        return Object.freeze({ id: request.id, ok: false as const, source: Object.freeze(source),
          failure: failure === "rpc" ? "aborted" as const : failure });
      }
    }
    const executorProgram = (request.kind === "effect-delta-simulation" || request.kind === "state-override-simulation") &&
      request.call.executionMode === "executor-program";
    const executorProgramCodeHash = executorProgram ? simulator?.executorProgramCodeHash : undefined;
    const counterfactualExecutorCode = prefix !== undefined ||
      (request.kind === "effect-delta-simulation" || request.kind === "state-override-simulation") &&
      request.call.executionMode === "impersonated-call-frame" ? simulator?.counterfactualExecutorCode : undefined;
    if (executorProgram && (executorProgramCodeHash === undefined || !/^0x[0-9a-f]{64}$/.test(executorProgramCodeHash))) {
      // Capability gap, not an RPC failure: no trusted executor program code is
      // bound in this transport (e.g. a dry-run Ready probe without the
      // BotVM code override). Surface it as a resource gap so the family
      // decode reports the real cause instead of "rpc".
      console.warn(`[strict-runtime] executor program trusted code unavailable: ${request.id}`);
      return Object.freeze({
        id: request.id,
        ok: false as const,
        source: Object.freeze(source),
        failure: "resource-limited" as const,
      });
    }
    if (prefix !== undefined) {
      if (simulator?.simulatePrefix === undefined) throw new Error("exact prefix transport unavailable");
      const result = await simulator.simulatePrefix({ request, prefix, source, callerAuthority,
        ...(control === undefined ? {} : { control }) });
      assertCurrent();
      return Object.freeze({ id: request.id, ok: true as const, source: Object.freeze({ ...source }),
        data: result.data, completion: result.completion,
        provenance: Object.freeze({ kind: "strict-exact-prefix-transport", fingerprint: hashCanonical({
          prefix: { ...prefix }, source: { ...source }, requestFingerprint: physicalAdapterRequestFingerprint(request),
          ...(executorProgramCodeHash === undefined ? {} : { executorProgramCodeHash }),
          ...(counterfactualExecutorCode === undefined ? {} : { counterfactualExecutorCode }),
          callerAuthority: { ...callerAuthority } as unknown as CanonicalValue, completion: result.completion,
        }) }),
        ...(result.effects === undefined ? {} : { effects: Object.freeze(result.effects) }),
      });
    }
    if (request.kind === "eth-call") {
      const caller = request.caller;
      const needsCaller = caller !== undefined && caller.kind !== "none";
      const from = caller?.kind === "executor" ? callerAuthority?.executor
        : caller?.kind === "transaction-origin" ? callerAuthority?.transactionOrigin
        : caller?.kind === "observed-sender" ? callerAuthority?.observedSender
        : caller?.kind === "verified-actor" ? callerAuthority?.verifiedActors?.[caller.evidenceId]
        : undefined;
      if (needsCaller && !from) throw new Error("eth_call caller authority is absent");
      const tx = { to: request.to, data: request.data,
        ...(from === undefined ? {} : { from: ethers.getAddress(from).toLowerCase() }) };
      const outcome = await withRpcRetry(async () => {
        try {
          const cached = producerCallCache?.callCached(tx, control, source.hash);
          const data = cached !== undefined
            ? await cached
            : exactCallBackend === undefined
            // ethers v6 reads blockTag from the transaction, not argument two.
            // Keep the legacy argument for controlled provider implementations.
            ? await provider.call({ ...tx, blockTag: source.number }, source.number, control)
            : await exactCallBackend.call(tx, control);
          return { completion: "returned" as const, data };
        } catch (error) {
          // An execution-layer revert is chain-proven negative evidence at
          // the fixed cutoff, not a transport failure, whether the request
          // declared revert tolerance or not: the callee deterministically
          // reverts at this block, and retrying cannot change that. Surface
          // it as reverted-as-declared so the family decode can reject or
          // accept on its own semantics. Transport failures without a revert
          // shape (deadline, node errors, rate limits) stay unresolved/rpc.
          // An ethers wrapper alone is not proof of EVM execution. Keep the
          // original provider failure in the bounded transport retry path.
          if (getEthersCallRpcError(error) !== undefined && !isCallException(error)) throw error;
          const revertData = extractStrictRevertData(error);
          if (revertData !== null || isCallException(error)) {
            return {
              completion: "reverted-as-declared" as const,
              data: revertData ?? "0x",
            };
          }
          throw error;
        }
      }, control);
      return issueResult({
        id: request.id,
        source,
        completion: outcome.completion,
        data: outcome.data,
        provenanceKind: "provider-eth-call",
        request,
      });
    }
    if (request.kind === "get-code") {
      const backendGetCode =
        exactCallBackend !== undefined &&
        typeof (exactCallBackend as { getCode?: unknown }).getCode === "function"
          ? (
              exactCallBackend as unknown as {
                getCode(address: string, control?: AdapterWorkControl): Promise<string>;
              }
            ).getCode.bind(exactCallBackend)
          : undefined;
      const data = await (sharedSourceRead ?? withRpcRetry(
        () =>
          backendGetCode !== undefined
            ? backendGetCode(request.address, control)
            : provider.getCode(request.address, source.number, control),
        control,
      ));
      return issueResult({
        id: request.id,
        source,
        completion: "returned" as const,
        data,
        provenanceKind: "provider-get-code",
        request,
      });
    }
    if (request.kind === "get-storage") {
      const data = await (sharedSourceRead ?? withRpcRetry(() => provider.getStorage(
        request.address,
        request.slot,
        source.number,
        control,
      ), control));
      return issueResult({
        id: request.id,
        source,
        completion: "returned" as const,
        data,
        provenanceKind: "provider-get-storage",
        request,
      });
    }
    if (
      request.kind === "state-override-simulation" ||
      request.kind === "effect-delta-simulation"
    ) {
      // Origin authority is forwarded, but the simulation role remains
      // unsupported until the transport implements its distinct semantics.
      if (request.call.caller.kind === "transaction-origin" ||
          request.overrideIntent.caller?.kind === "transaction-origin" ||
          request.preCalls?.some(call => call.caller.kind === "transaction-origin") ||
          request.observeTokenBalances?.some(item => typeof item.account !== "string" &&
            item.account.kind === "transaction-origin")) {
        return Object.freeze({ id: request.id, ok: false as const,
          source: Object.freeze(source), failure: "resource-limited" as const });
      }
      if (simulator === undefined) {
        console.warn(
          `[strict-runtime] strict simulation has no simulator: ` +
            `${request.id}`,
        );
        return Object.freeze({
          id: request.id,
          ok: false as const,
          source: Object.freeze(source),
          failure: "resource-limited" as const,
        });
      }
      const requestFingerprint = physicalAdapterRequestFingerprint(request);
      // The symbolic request and the concrete authorities it uses are both
      // provenance inputs. Literal observation accounts are already in the
      // request fingerprint; unrelated authority entries do not affect it.
      const callerAddresses = [
        request.call.caller,
        request.overrideIntent.caller,
        ...(request.preCalls ?? []).map(call => call.caller),
        ...(request.observeTokenBalances ?? []).flatMap(item =>
          typeof item.account === "string" ? [] : [item.account]
        ),
      ].map(caller => {
        const address = caller.kind === "executor" ? callerAuthority?.executor
          : caller.kind === "observed-sender" ? callerAuthority?.observedSender
          : caller.kind === "verified-actor" ? callerAuthority?.verifiedActors?.[caller.evidenceId]
          : undefined;
        return address?.toLowerCase() ?? null;
      });
      const simulationProvenance = (completion: "returned" | "reverted-as-declared") => Object.freeze({
        kind: "strict-simulation-transport",
        fingerprint: hashCanonical({
          id: request.id,
          requestFingerprint,
          ...(executorProgramCodeHash === undefined ? {} : { executorProgramCodeHash }),
          ...(counterfactualExecutorCode === undefined ? {} : { counterfactualExecutorCode }),
          callerAddresses,
          // Inner ORIGIN is distinct from the symbolic caller. Bind only the
          // sealed authority; never infer it from the executor or another role.
          ...(request.call.executionMode === "impersonated-call-frame" || request.call.executionMode === "executor-program"
            ? { transactionOrigin: callerAuthority.transactionOrigin?.toLowerCase() ?? null }
            : {}),
          completion,
          source: { number: source.number, hash: source.hash.toLowerCase(), generation: source.generation },
        }),
      });
      try {
        const simulated = await simulator.simulate({
          request,
          source,
          callerAuthority,
          ...(control === undefined ? {} : { control }),
        });
        assertCurrent();
        return Object.freeze({
          id: request.id,
          ok: true as const,
          source: Object.freeze(source),
          provenance: simulationProvenance("returned"),
          completion: "returned" as const,
          data: simulated.data,
          ...(simulated.effects === undefined
            ? {}
            : { effects: Object.freeze(simulated.effects) }),
        });
      } catch (error) {
        // Cancellation may itself carry CALL_EXCEPTION. Fence before any
        // returned/reverted evidence conversion, never classify it as a revert.
        assertCurrent();
        // A simulated revert is chain-proven negative evidence at the fixed
        // cutoff (the revm transport marks it CALL_EXCEPTION + revert
        // payload); surface it as reverted-as-declared so family decode can
        // reject deterministically. Any other simulation failure is a
        // capability gap or resource issue, never a chain RPC failure;
        // keep the failure code honest and surface the reason.
        if (isCallException(error)) {
          return Object.freeze({
            id: request.id,
            ok: true as const,
            source: Object.freeze(source),
            provenance: simulationProvenance("reverted-as-declared"),
            completion: "reverted-as-declared" as const,
            data: extractStrictRevertData(error) ?? "0x",
            // A revert produces no state effects; provide exactly the
            // declared observation collections as empty so the
            // request-program validator sees them fulfilled, and leave
            // undeclared kinds absent.
            effects: Object.freeze({
              ...(request.observe.includes("token-delta")
                ? { tokenDeltas: Object.freeze([]) }
                : {}),
              ...(request.observe.includes("native-delta")
                ? { nativeDeltas: Object.freeze([]) }
                : {}),
              ...(request.observe.includes("total-supply-delta")
                ? { totalSupplyDeltas: Object.freeze([]) }
                : {}),
              ...(request.observe.includes("logs")
                ? { logs: Object.freeze([]) }
                : {}),
            }),
          });
        }
        // A non-revert simulation failure is a caller-mode / transport-
        // contract gap, never a resource shortage: classify it as
        // "aborted" (typed) so the probe surfaces a caller-mode reason
        // instead of an unbounded resource-limited retry loop.
        const message = error instanceof Error ? error.message : String(error);
        const callerModeGap = /RejectCallerWithCode|EIP-3607|sender has deployed code|is not EOA/i
          .test(message);
        const controlFailure = transportControlFailure(control, error);
        console.warn(
          `[strict-runtime] strict simulation fail-closed: ` + message,
        );
        return Object.freeze({
          id: request.id,
          ok: false as const,
          source: Object.freeze(source),
          // An incomplete/invalid execution observation includes unproven
          // reverts in trace-free mode. It must never unlock quote fallback.
          failure:
            controlFailure === "deadline"
              ? ("deadline" as const)
              : callerModeGap || error instanceof RevmStrictError
                ? ("aborted" as const)
                : ("resource-limited" as const),
        });
      }
    }
    console.warn(
      `[strict-runtime] strict simulation unsupported request kind: ` +
        `${request.kind} (${request.id})`,
    );
    return Object.freeze({
      id: request.id,
      ok: false as const,
      source: Object.freeze(source),
      failure: "resource-limited" as const,
    });
  } catch (error) {
    assertCurrent();
    const failure = transportControlFailure(control, error);
    return Object.freeze({
      id: request.id,
      ok: false as const,
      source: Object.freeze(source),
      failure,
    });
  }
}

function isCallException(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { readonly code?: unknown }).code;
  if (code === -32000 || code === -32003 || code === -32015) {
    const raw = error as { readonly message?: unknown; readonly cause?: unknown; readonly status?: unknown; readonly statusCode?: unknown };
    return !raw.cause && !(Number(raw.status) >= 400) && !(Number(raw.statusCode) >= 400) &&
      typeof raw.message === "string" && (
        /^EVM error:\s+[A-Za-z][A-Za-z0-9_]*$/.test(raw.message) ||
        /^(?:execution reverted|invalid opcode|invalid jump destination|stack (?:underflow|overflow)|out of gas)\b/i.test(raw.message)
      );
  }
  if (code !== "CALL_EXCEPTION") return false;
  const rpc = getEthersCallRpcError(error);
  // In-process simulator reverts retain their existing explicit contract.
  if (rpc === undefined) return true;
  return !isRpcThrottleError(rpc) && (rpc.code === 3 ||
    typeof rpc.message === "string" && (
      /\bexecution revert(?:ed)?\b/i.test(rpc.message) ||
      /^EVM error:\s+[A-Za-z][A-Za-z0-9_]*$/.test(rpc.message) ||
      /\b(?:invalid opcode|invalid jump destination|stack (?:underflow|overflow)|out of gas)\b/i.test(rpc.message)
    ));
}

/**
 * One bounded retry for transport-level RPC failures (timeouts, node
 * overload, rate limits). Declared reverts never retry: they are evidence.
 * A genuine execution revert on a return-data request is not retried either;
 * ethers-wrapped provider errors retain their original transport semantics.
 */
async function withRpcRetry<T>(
  work: () => Promise<T>,
  control?: AdapterWorkControl,
): Promise<T> {
  try {
    assertTransportControl(control);
    return await work();
  } catch (error) {
    if (isCallException(error)) throw error;
    assertTransportControl(control);
    await waitForRetry(25, control);
    assertTransportControl(control);
    return await work();
  }
}

function assertTransportControl(control: AdapterWorkControl | undefined): void {
  if (control?.signal?.aborted) {
    throw control.signal.reason ?? new Error("strict transport aborted");
  }
  if (
    control?.deadlineAtMs !== undefined &&
    Date.now() >= control.deadlineAtMs
  ) {
    throw new Error("strict transport deadline reached");
  }
}

function transportControlFailure(
  control: AdapterWorkControl | undefined,
  error: unknown,
): "aborted" | "deadline" | "rpc" {
  if (control?.signal?.aborted) return "aborted";
  if (
    control?.deadlineAtMs !== undefined &&
    Date.now() >= control.deadlineAtMs
  ) return "deadline";
  return error instanceof Error && /\b(?:abort(?:ed)?|cancelled)\b/i.test(error.message)
    ? "aborted"
    : error instanceof Error && /\b(?:deadline|timed?\s*out|timeout)\b/i.test(error.message)
      ? "deadline"
      : "rpc";
}

function waitForRetry(
  delayMs: number,
  control: AdapterWorkControl | undefined,
): Promise<void> {
  if (control?.signal === undefined) {
    return new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  const signal = control.signal;
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delayMs);
    const abort = (): void => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("strict transport aborted"));
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

function extractStrictRevertData(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const record = error as Record<string, unknown>;
  for (const key of ["data", "returnData", "revert"]) {
    const value = record[key];
    if (
      typeof value === "string" &&
      /^0x(?:[0-9a-fA-F]{2})*$/.test(value)
    ) {
      return value;
    }
  }
  return null;
}

const resultFingerprintCache = new Map<string, string>();
const MAX_RESULT_FINGERPRINT_CACHE = 4096;

function issueResult(input: {
  readonly id: string;
  readonly source: CanonicalSource;
  readonly completion: "returned" | "reverted-as-declared";
  readonly data: string;
  readonly provenanceKind: string;
  readonly request: AdapterRequest;
}) {
  const to = "to" in input.request ? input.request.to : undefined;
  const cacheKey = input.data.length <= 258
    ? `${input.provenanceKind}\0${input.id}\0${to ?? ""}\0${input.data}`
    : undefined;
  let fingerprint = cacheKey === undefined ? undefined : resultFingerprintCache.get(cacheKey);
  if (fingerprint === undefined) {
    fingerprint = hashCanonical({
      id: input.id,
      kind: input.provenanceKind,
      ...(to !== undefined ? { to } : {}),
      data: input.data,
    } as unknown as CanonicalValue);
    if (cacheKey !== undefined) {
      if (resultFingerprintCache.size >= MAX_RESULT_FINGERPRINT_CACHE) {
        resultFingerprintCache.clear();
      }
      resultFingerprintCache.set(cacheKey, fingerprint);
    }
  }
  return Object.freeze({
    id: input.id,
    ok: true as const,
    source: Object.freeze(input.source),
    provenance: Object.freeze({
      kind: input.provenanceKind,
      fingerprint,
    }),
    completion: input.completion,
    data: input.data,
  });
}
