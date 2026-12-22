import {
  AnvilStateBackend,
  StateCallAbortedError,
  type StateBackend,
  type StateCallControl,
} from "../shared/state/state-backend.js";
import {
  diffAlchemyRpcMeter,
  formatCumulativeAlchemyRpcMeter,
  snapshotAlchemyRpcMeter,
  type AlchemyRpcMeterSnapshot,
} from "../shared/state/alchemy-rpc-meter.js";
import {
  OnTouchMulticallFundingCache,
  type OnTouchFundingBlockBackend,
} from "./on-touch-funding-cache.js";
import { PinnedRethQuoteBackend } from "./pinned-reth-quote-backend.js";
import type { BlockScanStartupCache } from "./blockscan-startup-cache.js";
import { isRpcThrottleError, type LiveRpcThrottleObservation } from "./rpc-throttle-guard.js";
import { RevmFatalError, type RevmFatalReason } from "./revm-sim-client.js";
import { BlockActivityRangeInvalidatedError, MAX_ACTIVITY_TRANSITIONS } from "./blockscan-touched-state.js";
import type { AdapterWorkControl } from "./adapter-work-intent.js";
import {
  isPassScopedExactStateBackend,
  type PassScopedExactStateBackend,
} from "./pinned-reth-quote-backend.js";
import type {
  RethTransportScheduler,
  RethTransportLane,
  RethTransportLease,
} from "./reth-transport-scheduler.js";
import type { BlockScanOpportunity } from "./detector/detector.js";
import { detectProductionBlockScanOpportunities } from "./detector/blockscan-scanner-production.js";
import type {
  BlockScanCoreConfig,
  BlockScanOutcome,
} from "./detector/blockscan-scanner-core.js";
import {
  prepareBlockScanCandidatesWithoutExactRefinement,
  refineBlockScanCandidates,
  type BlockScanProbeDiagnostic,
} from "./detector/blockscan-candidate-refinement.js";
import {
  enumerateNMinusOneCoarseCandidates,
  promoteNMinusOneExactCandidates,
  type NMinusOneCoarseCandidate,
} from "./detector/blockscan-nminus1-fallback.js";
import { BlockScanFamilyStageBudget } from "./detector/blockscan-family-budget.js";
import { BlockScanPassTimeline } from "./blockscan-pass-timeline.js";
import { createStateLatencyDiagnostics, type StateLatencySample } from "./state-latency-diagnostics.js";
import { runOrderedBlockScanPipeline } from "./blockscan-ordered-pipeline.js";
import { SubmissionPreference, type DeferredSubmission } from "./execution/submission-preference.js";
import type { ProfitMode } from "../shared/profit-mode.js";
import {
  minimumPaymentGasOverhead,
  minPostRefundGasUnits,
  type BribePaymentMode,
} from "../shared/coinbase-bribe.js";
import { blockScanGrossProfitWeth } from "./blockscan-profit-priority.js";
import { BlockScanSeedWaveBarrier } from "./blockscan-seed-wave-barrier.js";
import { createScannedProfitTokenValuation } from "./scanned-profit-token-valuation.js";

function parseOptionalPositiveIntEnv(name: string, fallback: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${name} must be an integer in [1, ${max}] (got ${raw})`);
  }
  return parsed;
}
import type { ProfitTokenValuation } from "./profit-token-valuation.js";
import { effectiveEthPricing } from "./blockscan-eth-view.js";
import { ADDR } from "../shared/constants/addresses.js";
import { nextBlockBaseFee } from "./ev-evaluator.js";
import { assertHistoricalEffectivePricing, type HistoricalEffectivePricing } from "./blockscan-at-block-history.js";
import { scanBlockStateFromResolvedMids } from "./detector/blockscan-scanner-core.js";
import { effectiveHistoricalRankingHint, type EffectiveMidSnapshot, type EffectivePricingInput } from "./blockscan-effective-mid.js";
import { matchesHistoricalAmountTrial, selectedBlockScanAmountSimulation } from "./simulator/blockscan-sim-amount-selector.js";
import {blockScanEdgeKey} from "./venues/blockscan-state-capability.js";
import { edgeInstanceKey } from "./venues/route-instance-identity.js";
import { emitEvent, makeBlockScanOpportunityId } from "./events.js";
import type { CandidatePlan, TemplatePlanner } from "./planner/planner.js";
import { type TokenEdge } from "./planner/token-graph.js";
import {
  AnvilSolver,
  type Solver,
  type ResolvedPlan,
  type SolverProbe,
  type SolverTiming,
} from "./solver/solver.js";
import { createTrialLimiter, SimAmountNoOpportunityError, type TrialControl } from "./simulator/sim-amount-selector.js";
import type { StrictProductionRuntimeSession } from
  "./strict-production-runtime-session.js";
import type {
  StrictCanonicalActivityProof,
  StrictSessionProvider,
  StrictFundingPreparation,
  StrictFundingPreparationInput,
  PrepareStrictRuntimeInput,
} from
  "./strict-current-runtime-coordinator.js";
import type { CanonicalSource } from
  "./venues/adapter-request-program.js";
import type { StrictSimulationTransport } from "./strict-central-adapter-runtime.js";
import {
  BotVMSimulator,
  type SimulationResult,
} from "./simulator/botvm-simulator.js";
import {
  createBlockScanWorkerFinalSimulationRunner,
  createBotVmFinalSimulationPlanIdentity,
  createFinalSimulationWorkRuntime,
  type FinalSimulationRunnerInput,
  type FinalSimulationWorkRuntime,
} from "./final-simulation-work-runtime.js";
import { FLASH_LEND_SWAP_REPAY, FLASH_SWAP_REPAY } from "./templates/path-template.js";
import type {
  AdapterRuntimePrepareResult,
  AdapterRuntimeSnapshot,
  CurrentNExactExecutionContext,
  CurrentNExactExecutionContextResult,
  PrepareAdapterRuntimeInput,
  PrepareCurrentNExactExecutionContextInput,
} from "./adapter-runtime-coordinator.js";
import type {
  BlockScanLaggingTopologyRefreshMode,
  BlockScanFamilyTelemetry,
  BlockScanStateIssue,
  BlockScanStatePrepareResult,
  BlockScanStateSnapshot,
} from "./blockscan-state-coordinator.js";
import type { BlockScanAmountReference } from "./blockscan-amount-reference.js";
import type {
  BufferedBlockScanBackrunStatePublisher,
} from "./blockscan-backrun-state-bridge.js";
import {
  LatestHeadScheduler,
  type LatestHeadObservation,
} from "./latest-head-scheduler.js";
import {
  type CanonicalHeader,
} from "./canonical-header-journal.js";
import type { BlockScanObservedHeader } from "./blockscan-observed-header.js";
import { collectStartupActivity, type ActivityRangeControl } from "./blockscan-startup-catchup.js";
import type { VerifiedReorgActivity } from "./blockscan-reorg-activity.js";
import { requireFinalSimulationHeader, runBlockScanFinalWithAmountEvidence, type BlockScanDirectFinalSimulation } from "./blockscan-final-simulation-method.js";

type BlockScanSourceHeader = CanonicalHeader & Partial<Pick<BlockScanObservedHeader,
  "transactionHashes" | "passiveTouchedAddresses" | "timestamp" | "baseFeePerGas" | "gasUsed" | "gasLimit">>;
import type { LandedPoolDiscoveryCoverage } from "./venues/landed-pool-discovery.js";
import type { VerifiedGraphView } from "./venues/blockscan-state-capability.js";
import {
  blindCompatibilityCanonicalEdgeId,
  blindCompatibilityRouteStep,
} from "./blind-production-compatibility.js";
import {
  BLIND_PRODUCTION_RAW_PREFIX,
  blindProductionAuditHash,
  blindProductionCalldataSha256,
  blindProductionCanonicalJson,
  type BlindProductionOpportunityEvidence,
  type BlindProductionPrepareControl,
  type BlindProductionSourceHeadControl,
  type BlindProductionStageEvidence,
  type BlindProductionStageName,
  type BlindProductionStageSealInput,
} from "./blind-production-audit.js";
import {
  blindProductionArtifactReceipt,
  createBlindProductionArtifact,
  type BlindProductionArtifact,
} from "./blind-production-artifacts.js";
import {
  appendBlindProductionStageEvidence,
  blindGraphArtifactPayload,
  completeBlindProductionStageEvidence,
  createBlindProductionSemanticEvidence,
  createBlindProductionPassRecord,
  type BlindProductionPricingCoverageSource,
  type PreparedBlindProductionArtifacts,
} from "./blind-production-runtime.js";
import { hashTokenGraph } from "./strategy-views.js";
import type {
  ExecutionFamilyId,
  PendingExecutionEvidence,
} from "./venues/route-leg-adapter.js";
import {
  createBlockScanExecutionAvailability,
  validateBlockScanPendingEvidenceTrigger,
  type BlockScanExecutionPassMode,
  type BlockScanPendingEvidenceTrigger,
} from "./blockscan-pending-evidence.js";
import { awaitBlockScanDeadline } from "./blockscan-pass-deadline.js";
export type {
  BlockScanPendingEvidenceTrigger,
} from "./blockscan-pending-evidence.js";

const EMPTY_BLIND_PRICING_COVERAGE: BlindProductionPricingCoverageSource =
  Object.freeze({
    expectedStateKeys: Object.freeze([]),
    resolvedStateKeys: Object.freeze([]),
    expectedEdgeKeys: Object.freeze([]),
    resolvedEdgeKeys: Object.freeze([]),
  });

const MAX_PENDING_EVIDENCE_CONTEXTS_PER_HEAD = 32;

interface PendingEvidenceQueueItem {
  readonly key: string;
  readonly context: BlockScanPendingEvidenceTrigger;
}

type ScheduledExecutionRefresh =
  | {
      readonly kind: "evidence";
      readonly item: PendingEvidenceQueueItem;
    }
  | {
      readonly kind: "ordinary-retry";
    };

class PendingEvidencePriorityInterruption extends Error {
  constructor(readonly evidenceHead: number) {
    super(`pending evidence prioritized for head ${evidenceHead}`);
    this.name = "PendingEvidencePriorityInterruption";
  }
}

class BlockScanHeadSupersededInterruption extends Error {
  constructor(readonly newerHead: number) {
    super(`block-scan head superseded by ${newerHead}`);
    this.name = "BlockScanHeadSupersededInterruption";
  }
}

export function incompleteBlockScanFamilies(
  families: readonly BlockScanFamilyTelemetry[] | undefined,
): readonly BlockScanFamilyTelemetry[] {
  return Object.freeze(
    (families ?? []).filter((family) => family.status !== "complete"),
  );
}

function blockScanStateHasRecoveryBacklog(
  prepared: BlockScanStatePrepareResult,
): boolean {
  return (prepared.familyTelemetry ?? []).some(
    (family) => (family.recoveryRequiredStateKeys ?? 0) > 0,
  );
}

export interface BlockScanIssueCauseSummary {
  readonly familyId: string | null;
  readonly lane: string | null;
  readonly issueCount: number;
  readonly kinds: readonly {
    readonly kind: BlockScanStateIssue["kind"];
    readonly count: number;
    readonly samples: readonly {
      readonly sourceId: string | null;
      readonly stateKey: string | null;
      readonly edgeKey: string | null;
      readonly message: string;
    }[];
  }[];
}

/**
 * Bound and redact live failure evidence before it reaches stdout. A single
 * failed read batch can expand into thousands of state-key issues, so logging
 * raw issues would hide the scheduling cause and can expose an RPC URL.
 */
export function summarizeBlockScanIssueCauses(
  issues: readonly BlockScanStateIssue[],
  limits: {
    readonly families?: number;
    readonly kindsPerFamily?: number;
    readonly samplesPerKind?: number;
  } = {},
): readonly BlockScanIssueCauseSummary[] {
  const familyLimit = Math.max(1, limits.families ?? 24);
  const kindLimit = Math.max(1, limits.kindsPerFamily ?? 8);
  const sampleLimit = Math.max(1, limits.samplesPerKind ?? 2);
  const groups = new Map<string, {
    familyId: string | null;
    lane: string | null;
    issueCount: number;
    kinds: Map<BlockScanStateIssue["kind"], {
      count: number;
      samples: Array<{
        sourceId: string | null;
        stateKey: string | null;
        edgeKey: string | null;
        message: string;
      }>;
    }>;
  }>();
  for (const issue of issues) {
    const familyId = issue.familyId ?? null;
    const lane = issue.lane ?? null;
    const groupKey = `${familyId ?? "<global>"}\u0000${lane ?? "<none>"}`;
    let group = groups.get(groupKey);
    if (!group) {
      if (groups.size >= familyLimit) continue;
      group = {
        familyId,
        lane,
        issueCount: 0,
        kinds: new Map(),
      };
      groups.set(groupKey, group);
    }
    group.issueCount++;
    let kind = group.kinds.get(issue.kind);
    if (!kind) {
      if (group.kinds.size >= kindLimit) continue;
      kind = { count: 0, samples: [] };
      group.kinds.set(issue.kind, kind);
    }
    kind.count++;
    if (kind.samples.length < sampleLimit) {
      kind.samples.push({
        sourceId: boundedLogField(issue.sourceId),
        stateKey: boundedLogField(issue.stateKey),
        edgeKey: boundedLogField(issue.edgeKey),
        message: sanitizeBlockScanFailureMessage(issue.message),
      });
    }
  }
  return Object.freeze(
    [...groups.values()].map((group) =>
      Object.freeze({
        familyId: group.familyId,
        lane: group.lane,
        issueCount: group.issueCount,
        kinds: Object.freeze(
          [...group.kinds.entries()].map(([kind, summary]) =>
            Object.freeze({
              kind,
              count: summary.count,
              samples: Object.freeze(
                summary.samples.map((sample) => Object.freeze(sample)),
              ),
            })
          ),
        ),
      })
    ),
  );
}

/**
 * The coarse state producer for head N is registered the moment the graph
 * view is ready and starts immediately, so the N-1 state for the next head is
 * published as early as possible instead of waiting for this pass's
 * enumeration or exact pipeline. Exact work keeps transport priority through
 * the read-priority system (foreground reads preempt the producer's
 * background bulk reads; the producer's mutation proofs and the pass's exact
 * reads use separate transports), so starting production early does not delay
 * candidate processing. afterEnumeration is now only the exact-resource
 * admission decision; release() stays idempotent for the run-head finally
 * boundary so exception paths cannot leave an armed producer stranded.
 */
export class NMinusOneProducerGate {
  private deferred: (() => void) | null = null;

  arm(startNextProducer: () => void): void {
    if (this.deferred) {
      throw new Error("N-1 producer gate is already armed");
    }
    this.deferred = startNextProducer;
  }


  /** Start predecessor production immediately once the graph is ready. */
  start(): void {
    this.release();
  }

  afterEnumeration(candidateCount: number): boolean {
    return candidateCount > 0;
  }

  release(): void {
    const deferred = this.deferred;
    this.deferred = null;
    deferred?.();
  }
}

export function nMinusOneProducerCanServeLatestHead(
  sourceBlock: number,
  latestScheduledHead: number | null,
): boolean {
  return latestScheduledHead === null ||
    latestScheduledHead <= sourceBlock + 1;
}

export function blockScanCandidateFundingTokens(
  opportunities: readonly Pick<BlockScanOpportunity, "flashToken">[],
): readonly string[] {
  return Object.freeze(
    [...new Set(
      opportunities.map((opportunity) =>
        opportunity.flashToken.toLowerCase()
      ),
    )].sort(),
  );
}

function boundedLogField(value: string | undefined): string | null {
  return value ? value.replace(/\s+/g, " ").slice(0, 160) : null;
}

function sanitizeBlockScanFailureMessage(message: string): string {
  return message
    .replace(/(?:https?|wss?):\/\/[^\s"'`]+/gi, "<redacted-url>")
    .replace(/\s+/g, " ")
    .slice(0, 240);
}

export interface BlockScanAtomicResult {
  decision: string;
  submitted: boolean;
  /** Entered the submission boundary; outcome may be indeterminate. */
  submissionAttempted?: boolean;
  profitMode?: ProfitMode;
  /** An in-memory, source-bound final-sim result; no persisted submit authority. */
  deferredSubmission?: DeferredSubmission<BlockScanAtomicResult>;
  /** False only when another quote-ranked amount should still be tried. */
  terminalForQuoteSet: boolean;
  finalSimStatus: "not-run" | "succeeded" | "failed";
  audit: Pick<BlindProductionOpportunityEvidence, "simulation" | "ev"> | null;
  timing: {
    finalSimMs: number;
    evMs: number;
    finalSimStartedAtMs: number | null;
    finalSimFinishedAtMs: number | null;
    evStartedAtMs: number | null;
    evFinishedAtMs: number | null;
  };
}

export interface BlockScanExecutionWorker {
  readonly state: AnvilStateBackend;
  readonly solver: AnvilSolver;
  readonly simulator: BotVMSimulator;
  /** Optional generic fork-local infrastructure installation. */
  readonly prepareFork?: () => Promise<void>;
}

export async function prepareBlockScanExecutionWorkerFork(input: {
  readonly worker: BlockScanExecutionWorker;
  readonly sourceBlock: number;
  readonly sourceBlockHash: string;
  readonly deadlineAtMs: number;
  readonly signal: AbortSignal;
  readonly readBlockHash: (
    provider: AnvilStateBackend["provider"],
    blockNumber: number,
  ) => Promise<string>;
  readonly isShuttingDown?: () => boolean;
}): Promise<void> {
  const { worker } = input;
  const interrupted = (): boolean =>
    input.signal.aborted || input.isShuttingDown?.() === true;
  if (interrupted()) throw input.signal.reason;
  await worker.state.forkAt(input.sourceBlock, {
    deadlineAtMs: input.deadlineAtMs,
    signal: input.signal,
  });
  if (interrupted()) throw input.signal.reason;
  const forkHash = await awaitBlockScanDeadline(
    input.readBlockHash(worker.state.provider, input.sourceBlock),
    input.deadlineAtMs,
    "execution worker fork hash",
    () => worker.state.stop(),
    input.signal,
  );
  if (interrupted()) throw input.signal.reason;
  if (forkHash !== input.sourceBlockHash) {
    throw new Error(
      `worker fork hash mismatch ${forkHash} != ${input.sourceBlockHash}`,
    );
  }
  if (worker.prepareFork !== undefined) {
    await awaitBlockScanDeadline(
      worker.prepareFork(),
      input.deadlineAtMs,
      "execution worker fork preparation",
      () => worker.state.stop(),
      input.signal,
    );
    if (interrupted()) throw input.signal.reason;
  }
}

/** Pass-owned speculative work: quotes never wait; final sim must wait. */
export function startBlockScanBackgroundFork(input: {
  readonly signal: AbortSignal;
  readonly prepare: (signal: AbortSignal) => Promise<void>;
  readonly stopAndWait: () => Promise<void>;
}) {
  const controller = new AbortController();
  const detach = linkAbortController(input.signal, controller);
  // Pass cancellation prevents old work from using the fork; it does not by
  // itself damage an already prepared, idle resource. The final-sim owner
  // explicitly calls cancel() when interrupted execution retires the worker.
  let reusable = false;
  let closed = false;
  let closing: Promise<void> | undefined;
  // Install the rejection handler at launch, including for synchronous errors.
  const ready = Promise.resolve().then(() => {
    if (controller.signal.aborted) throw controller.signal.reason;
    return input.prepare(controller.signal);
  }).then(
    (): PromiseSettledResult<void> => {
      reusable = !controller.signal.aborted;
      return { status: "fulfilled", value: undefined };
    },
    (reason): PromiseSettledResult<void> =>
      ({ status: "rejected", reason }),
  );
  return {
    cancel(reason: unknown): void {
      reusable = false;
      controller.abort(reason);
    },
    async wait(signal: AbortSignal, deadlineAtMs: number): Promise<void> {
      const result = await awaitBlockScanDeadline(
        ready,
        deadlineAtMs,
        "final-sim fork preparation",
        () => controller.abort(signal.reason ?? new Error("fork wait expired")),
        signal,
      );
      if (closed || controller.signal.aborted) {
        throw controller.signal.reason ?? new Error("fork preparation closed");
      }
      if (signal.aborted) throw signal.reason;
      if (result.status === "rejected") throw result.reason;
    },
    close(reason: unknown): Promise<void> {
      if (closing !== undefined) return closing;
      closed = true;
      controller.abort(reason);
      closing = (async () => {
        try {
          await ready;
          // Read after joining preparation, so late completion after abort
          // cannot bless the resource. Retired simulations also still reap.
          // Retained processes must use forkAt/anvil_reset for the next source.
          if (!reusable) await input.stopAndWait();
        } finally {
          detach();
        }
      })();
      return closing;
    },
  };
}

export interface BlockScanAtomicExecutionInput {
  readonly profitTokenValuation: ProfitTokenValuation;
  readonly finalSimulationRuntime: FinalSimulationWorkRuntime<
    ResolvedPlan,
    SimulationResult
  >;
  readonly sourceGeneration: number;
  readonly opp: BlockScanOpportunity;
  readonly resolved: ResolvedPlan;
  readonly sourceBlock: number;
  readonly ring: string;
  readonly protoRing: boolean;
  readonly plans: number;
  readonly passDeadlineAtMs: number;
  readonly sourceBlockHash: string;
  readonly signal: AbortSignal;
  readonly onFinalSimStart?: (startedAtMs: number) => void;
}

interface PlannedBlockScanSolve {
  opp: BlockScanOpportunity;
  ring: string;
  protoRing: boolean;
  plan: CandidatePlan;
  planCount: number;
}

export interface BlockScanFrozenTopologyDependencies {
  /** Canonical current-head observation; never scans or publishes topology.
   * Supplied controls cancel physical I/O; settlement must include retirement. */
  observeHeader(blockNumber: number, control?: StateCallControl): Promise<BlockScanSourceHeader>;
  /** Hash/root of the startup-ready Graph/catalog generation. */
  readonly topologyKey: string;
}

export function bindFrozenTopologyToHeader(
  topology: BlockScanFrozenTopologyDependencies,
  header: CanonicalHeader,
): {
  readonly dexComplete: true;
  readonly protocolComplete: true;
  readonly sourceBlockHash: string;
} {
  if (topology.topologyKey.trim() === "") {
    throw new Error("frozen topology key is empty");
  }
  return Object.freeze({
    dexComplete: true,
    protocolComplete: true,
    sourceBlockHash: header.hash,
  });
}

interface BlockScanBlindDependencies {
  readonly enabled: boolean;
  activeSource(): BlindProductionSourceHeadControl | null;
  preparedBase(): BlindProductionPrepareControl | null;
  preparedArtifacts(): PreparedBlindProductionArtifacts | null;
  dynamicResetNonce(): string | null;
}

export interface BlockScanEnumerationSolverPass {
  recordEnumeration(
    opportunities: readonly BlockScanOpportunity[],
    coarseEnumeration?: readonly BlockScanOpportunity[],
    coarseSelectedCount?: number,
  ): void;
  recordExact(
    opportunity: BlockScanOpportunity,
    diagnostic: BlockScanProbeDiagnostic,
  ): void;
  recordPlanner(opportunity: BlockScanOpportunity): void;
  recordSolver(opportunity: BlockScanOpportunity): void;
  finish(input: {
    readonly sourceBlockHash: string | null;
    readonly midSourceBlock: number | null;
    readonly midSourceBlockHash: string | null;
    readonly pricingMode:
      | "source_n"
      | "n_minus_one_coarse_current_n_exact"
      | null;
    readonly passOutcome: string;
    readonly passReason: string | null;
  }): void;
}

export interface BlockScanEnumerationSolverTelemetrySink {
  beginPass(sourceBlock: number): BlockScanEnumerationSolverPass | null;
  recordNotStarted(input: {
    readonly sourceBlock: number;
    readonly sourceBlockHash: string | null;
    readonly pricingMode: null;
    readonly passOutcome: "not_started";
    readonly passReason: string;
  }): void;
}

export interface ExactQuoteStateFactoryInput {
  readonly sourceBlockHash: string;
  readonly signal: AbortSignal;
  readonly deadlineAtMs: number;
  readonly maxBatchSize: number;
  readonly maxConcurrentBatches: number;
  readonly transportScheduler?: Pick<RethTransportScheduler, "run">;
}

export interface SourceSimulationContext {
  readonly transport: StrictSimulationTransport;
  closeAndDrain(reason?: Error): Promise<void>;
}
export type SourceSimulationFactory = (input: {
  readonly source: CanonicalSource;
  readonly control: { readonly signal: AbortSignal; readonly deadlineAtMs: number };
  /** Optional pass-owned retirement policy; other callers retain fail-fast. */
  readonly onRpcThrottle?: (reason: Extract<RevmFatalReason, { kind: "rpc-throttle" }>) => void;
}) => SourceSimulationContext;

/** One existing pass/producer/hint slot; no scheduling or quote-time admission.
 * Failed creation is memoized too. A generation cannot be rebound or reopened.
 */
export class SourceSimulationWork {
  private readonly sources = new Map<number, {
    source: CanonicalSource; context?: SourceSimulationContext; error?: unknown;
    drain?: Promise<void>;
  }>();
  private closed = false;
  constructor(private readonly factory?: SourceSimulationFactory) {}
  transportFor(source: CanonicalSource, control: Parameters<SourceSimulationFactory>[0]["control"]): StrictSimulationTransport | undefined {
    if (this.closed) throw new Error("source simulation work closed");
    if (!this.factory) return undefined;
    const previous = this.sources.get(source.generation);
    if (previous) {
      if (previous.source.number !== source.number || previous.source.hash.toLowerCase() !== source.hash.toLowerCase()) {
        throw new Error("source simulation generation rebound");
      }
      if (previous.drain) throw new Error("source simulation generation retired");
      if (Object.hasOwn(previous, "error")) throw previous.error;
      return previous.context?.transport;
    }
    const entry: { source: CanonicalSource; context?: SourceSimulationContext; error?: unknown } = {
      source: Object.freeze({ ...source }),
    };
    this.sources.set(source.generation, entry);
    try {
      if (control.signal.aborted || Date.now() >= control.deadlineAtMs) throw new Error("source simulation control closed");
      entry.context = this.factory?.({ source: entry.source, control: Object.freeze({ ...control }) });
      return entry.context?.transport;
    } catch (error) { entry.error = error; throw error; }
  }
  async retire(source: CanonicalSource): Promise<void> {
    const entry = this.sources.get(source.generation);
    if (entry) await (entry.drain ??= Promise.resolve().then(() => entry.context?.closeAndDrain()));
  }
  async closeAndDrain(): Promise<void> {
    this.closed = true;
    const settled = await Promise.allSettled([...this.sources.values()].map(entry => this.retire(entry.source)));
    const failure = settled.find(result => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }
}

export interface BlockScanRuntimeLoopDependencies {
  readonly enabled: boolean;
  /** Lifecycle observation after pass work drains, including gas/revert writes.
   * Persistence uses the same hook in live and historical measurements. */
  readonly onPassSettled?: () => void;
  /** Marks whether a formal trading pass is actively executing so background persistence can wait for pass settlement. */
  readonly onHotPassActiveChange?: (active: boolean) => void;
  /** Cross-live data restore only. Prices catch up through this same runHead;
   * startup execution observations are renewed once, after reaching the head. */
  readonly liveContinuation?: {
    /** Initial fixed B→T union only; ordinary tail activity stays on RPC. */
    readInitialTouched?(number: number, header: BlockScanSourceHeader, range: ActivityRangeControl): Promise<ReadonlySet<string>>;
    revalidateStartup(pricing: BlockScanStateSnapshot, control: AdapterWorkControl): Promise<void>;
  };
  readonly readReorgActivity?: (number: number, header: BlockScanSourceHeader,
    range: ActivityRangeControl) => Promise<VerifiedReorgActivity>;
  /** Opt-in stage diagnostics, still dispatched by the ordinary head scheduler. */
  readonly diagnosticForHead?: (blockNumber: number) => NonNullable<Parameters<BlockScanRuntimeLoop["runHead"]>[2]> | undefined;
  readonly blockScanConfig: BlockScanCoreConfig | undefined;
  readonly executionWorkers: readonly BlockScanExecutionWorker[];
  /** Dedicated S5 resources; never used by exact refinement or solver work. */
  readonly finalSimulationWorkers: readonly BlockScanExecutionWorker[];
  /** Alternative stateless S5 capability. Uses the same reserved-slot runtime. */
  readonly directFinalSimulation?: BlockScanDirectFinalSimulation;
  readonly v4DynamicOpcodes?: boolean;
  /** Main installs execution-profit sizing; legacy callers may retain quote sizing.
   * The runtime supplies a source-bound trial capability, never S5 worker slots. */
  readonly amountSelectorFactory?: (context: {
    readonly source: CanonicalSource;
    readonly effectiveMids?: import("./blockscan-effective-mid.js").EffectiveMidSnapshot;
    readonly graphEdges?: readonly TokenEdge[];
    readonly workerIndex: number;
    readonly simulate: (plan: ResolvedPlan, control: TrialControl) => Promise<SimulationResult>;
    readonly simulateBatch?: (plans: readonly ResolvedPlan[], control: TrialControl) => Promise<readonly SimulationResult[]>;
  }) => Solver;
  readonly rpcUrl: string;
  /** Sole current-source Family/exact/execution/Funding authority. */
  readonly strictSession?: StrictSessionProvider;
  readonly sourceSimulationFactory?: SourceSimulationFactory;
  /**
   * Override the exact-probe quote backend. Production uses the source-hash
   * pinned reth micro-batch backend; harnesses inject a deterministic fake.
   */
  readonly exactQuoteStateFactory?: (
    input: ExactQuoteStateFactoryInput,
  ) => StateBackend;
  readonly rethTransportScheduler?: Pick<
    RethTransportScheduler,
    "run"
  > & Partial<Pick<RethTransportScheduler, "completeStartup">>;
  readonly runtimeAbort: AbortController;
  /** Ordinary live only; blind/offline callers keep their fatal policy. */
  readonly rpcThrottleObservation?: Pick<LiveRpcThrottleObservation, "observeError" | "observeFatal" | "observeRecovery">;
  readonly sharedPlanner: Pick<TemplatePlanner, "setFlashLiquidity">;
  readonly backrunStatePublisher: Pick<
    BufferedBlockScanBackrunStatePublisher,
    "publish"
  >;
  /** Funding liquidity holder addresses governed by selector-native directState pool-touch rules. */
  readonly directStateFundingHolders?: ReadonlySet<string>;
  /** Sole topology authority, frozen from readyGeneration before producer creation. */
  readonly frozenTopology: BlockScanFrozenTopologyDependencies;
  readonly blind: BlockScanBlindDependencies;
  /**
   * Hard wall-clock budget for one exact-refine stage. Exact probes are
   * optional work; a long probe tail in pass N can delay pass N+1 beyond the
   * head cadence even after enumeration has completed successfully.
   */
  readonly exactRefineHardBudgetMs?: number;
  /**
   * Independent pre-Solver Exact route probes. Undefined preserves legacy
   * runtime-call behavior for harnesses and non-main callers.
   */
  readonly exactRefineEnabled?: boolean;
  readonly routeTelemetry?: BlockScanEnumerationSolverTelemetrySink;
  /** Private post-Solver evidence; record before ordered consumption, source
   * freshness/revert gates or final sim. No additional quote/RPC is permitted. */
  readonly recordSolvedInput?: (input: {
    readonly source: CanonicalSource;
    readonly header: BlockScanObservedHeader;
    readonly opportunity: BlockScanOpportunity;
    readonly resolved: ResolvedPlan;
    readonly scriptHex: string;
    readonly solverIndex: number;
    readonly candidateIndex: number;
  }) => void;
  readonly largeGraphEdgeThreshold: number;
  readonly largeGraphPassBudgetMs: number;
  readonly passBudgetMs: number;
  /** Explicitly enabled only by the ordinary live runtime. */
  readonly startupWarmEnabled: boolean;
  /** One-time ordinary-live budget for the first current-head runtime snapshot. */
  readonly startupWarmBudgetMs: number;
  readonly startupWarmCache?: BlockScanStartupCache;
  /**
   * Explicit degraded availability mode. It never changes the normal
   * production scanner boundary and remains disabled for blind replay.
   */
  readonly nMinusOneFallbackEnabled?: boolean;
  /**
   * Independent wall-clock allowance for the background predecessor pricing
   * producer. This does not extend the current-head scanner pass deadline.
   */
  readonly nMinusOneStateBudgetMs?: number;
  /**
   * Family-local work window inside the N-1 producer. The remaining state
   * budget is reserved for abort drain, partial aggregation and canonical CAS.
   */
  readonly nMinusOneFamilySettleBudgetMs?: number;
  /**
   * Maximum age of the already-published discovery graph used by the N-1
   * consumer. Pricing and exact execution remain source-pinned; this bound
   * affects recall only and keeps current-head discovery I/O out of the
   * latency-critical consume path.
   */
  readonly nMinusOneMaxGraphLagBlocks?: number;
  /**
   * Ordinary-live per-family pricing cutoff. This is deliberately shorter
   * than the generation deadline so one slow family degrades locally instead
   * of letting the outer deadline erase every healthy sibling.
   */
  readonly hotPricingFamilyBudgetMs?: number;
  /**
   * Time reserved for canonical CAS/publication after pricing, funding and
   * execution preparation have all settled.
   */
  readonly runtimePublicationReserveMs?: number;
  readonly refineCandidates: number;
  readonly solveReserveMs: number;
  /** Block-scan-only amount search width; generic/offline solver defaults stay unchanged. */
  readonly solverGridHalfWidth: number;
  readonly solverAmountGrid?: "multiples" | "geometric";
  /** Optional quote/output tolerance. Final simulation and EV stay fail-closed. */
  readonly solverQuoteToleranceRawUnits?: bigint;
  readonly amountReference?: Pick<BlockScanAmountReference, "prepare">;
  /** Block-scan-only golden-section exact-evaluation cap. */
  readonly solverGssMaxTries: number;
  /** Optional finalist count per route for deferred final verification (1 for eth_simulateV1 sim-amount). */
  readonly solverFinalSimTopN?: number;
  /** Optional single-wave [P, 10P, 100P, 1000P] coarse grid in sim-amount-selector. */
  readonly solverParallelCoarseGrid?: boolean;
  /** Top-K routes promoted from Wave-1 `P` simulation to `[10P, 100P, 1000P]` + refine (`0` disables barrier). */
  readonly solverTopKAfterP?: number;
  /** Enable dual-track early coarse safety bundle + higher-EV replacement submission. */
  readonly earlyCoarseSubmit?: boolean;
  /** Optional run profit mode & haircut for fast-path dominated sub-gas rejection. */
  readonly profitMode?: ProfitMode;
  readonly profitHaircutBps?: number;
  readonly bribePaymentMode?: BribePaymentMode;
  readonly nativeCoinbaseSweep?: boolean;
  /**
   * Logical plan concurrency for quote-only Phase 1. These workers share the
   * source-pinned exact backend and do not allocate or fork Anvil resources.
   */
  readonly solverQuoteConcurrency: number;
  /**
   * Logical candidate fan-out for exact refinement. The source-pinned quote
   * backend still owns the much smaller physical HTTP batch/concurrency caps,
   * so this fills those batches without turning candidates into individual
   * transport requests.
  */
  readonly exactConcurrency: number;
  /** Per-candidate exact deadline inside the pass-wide exact deadline. */
  readonly exactProbeTimeoutMs: number;
  /** Maximum source-pinned eth_call items in one exact HTTP batch. */
  readonly exactRpcBatchSize?: number;
  /** Physical exact HTTP batches allowed alongside the producer reserve. */
  readonly exactRpcBatchConcurrency?: number;
  /** Physical steady-state RPC batches allowed for source-N producer reads. */
  readonly stateRpcBatchConcurrency?: number;
  /** BotVM execution contract supplied to generic route quote contexts. */
  readonly executorAddress: string;
  /**
   * Registry-derived execution requirement. Null means the edge is executable
   * in an ordinary periodic pass.
   */
  currentHeadEvidenceFamilyForEdge(
    edgeAdapterId: string,
  ): ExecutionFamilyId | null;
  currentHeadEvidenceScopeKeyForEdge(edge: TokenEdge): string | null;
  currentHeadEvidenceScopeKeys(
    evidence: PendingExecutionEvidence,
  ): readonly string[];
  isCurrentHeadEvidenceFamily(familyId: ExecutionFamilyId): boolean;
  isShuttingDown(): boolean;
  blockScanGraph(): readonly TokenEdge[] | undefined;
  blockScanPlanner(): TemplatePlanner | undefined;
  currentRuntimeCoordinator(): CurrentSourceRuntimeCoordinator | undefined;
  flashTokens(): readonly string[];
  buildGraphView(input: {
    readonly id: string;
    readonly generation: number;
    readonly sourceBlock: number;
    readonly sourceBlockHash: string;
    readonly edges: readonly TokenEdge[];
    readonly landedCoverage: readonly LandedPoolDiscoveryCoverage[];
    readonly topologyKey: string;
  }): VerifiedGraphView;
  readBlockHash(
    provider: AnvilStateBackend["provider"],
    blockNumber: number,
  ): Promise<string>;
  /**
   * Physical venue identities touched by the block's transactions (pool
   * address for pair venues, poolId for singleton-manager venues): the
   * scanner's touched filter and the strict session's current-pricing
   * refresh scope. Victim-independent: built from the block's logs and call
   * trace.
   */
  readBlockSwapTouched(blockNumber: number, header?: BlockScanSourceHeader, range?: {
    readonly previousSource: { readonly number: number; readonly hash: string };
    readonly signal?: AbortSignal;
    readonly deadlineAtMs?: number;
  }): Promise<ReadonlySet<string>>;
  /** Diagnostic callback only. Never affects the selected set or price publication. */
  reportPhysicalTouches?(at:{base:{number:number;hash:string},target:{number:number;hash:string},mode:"range"|"block"|"reorg"|"initial",rawKeys:number}):void;
  formatRouteKey(opportunity: Pick<BlockScanOpportunity, "seedEdges">): string;
  formatRing(
    opportunity: Pick<BlockScanOpportunity, "seedEdges" | "affectedTokens">,
  ): string;
  /** Existing process-local final-sim rejection policy; checked at Solver dispatch. */
  readonly isRouteSimRejected?: (opportunity: Pick<BlockScanOpportunity, "seedEdges">) => boolean;
  /** Optional run-local pool filter, applied before effective enumeration marks. */
  readonly isPoolSimRejected?: (edge: TokenEdge) => boolean;
  /** Diagnostics only: match submitAtomic's historical mode; omitted means next-block. */
  readonly historicalExecutionMode?: "source-block";
  /** Set only by non-submitting historical runners. */
  readonly historicalReadOnly?: true;
  submitAtomic(input: BlockScanAtomicExecutionInput): Promise<BlockScanAtomicResult>;
}

export interface CurrentSourceRuntimeCoordinator {
  latestPricingSnapshot(): BlockScanStateSnapshot | null;
  prepareCoarsePricing(input: {
    readonly graph: VerifiedGraphView;
    readonly simulationTransport?: StrictSimulationTransport;
    readonly deadlineAtMs: number;
    readonly familySettleDeadlineAtMs?: number;
    readonly laggingTopologyRefreshMode?:
      BlockScanLaggingTopologyRefreshMode;
    readonly signal?: AbortSignal;
    readonly touchedPools?: ReadonlySet<string>;
    readonly canonicalActivity?: StrictCanonicalActivityProof;
    /** Generation-scoped source-pinned producer transport. */
    readonly pricingCallBackend?: Pick<StateBackend, "call">;
  }): Promise<BlockScanStatePrepareResult>;
  resetDynamicStateForReplay(): Promise<void>;
  retirePricingForReorg?(source: { readonly number: number; readonly hash: string }): Promise<void>;
  startFundingPreparation?(
    input: StrictFundingPreparationInput,
  ): StrictFundingPreparation;
  prepare(
    input: PrepareStrictRuntimeInput,
  ): Promise<AdapterRuntimePrepareResult>;
  prepareCurrentNExactExecutionContext(
    input: PrepareCurrentNExactExecutionContextInput,
  ): Promise<CurrentNExactExecutionContextResult>;
}

/**
 * Owns the one-at-a-time current-head block-scan pass. Main supplies one
 * startup-ready frozen topology plus blind/runtime dependencies; this loop
 * owns scheduling, worker orchestration and the unchanged stage sequence.
 */
function routeLatestQuoteAnchor(
  effectiveMids: EffectiveMidSnapshot | undefined,
  edges: readonly TokenEdge[],
): { readonly number: number; readonly hash: string } | null {
  if (!effectiveMids?.complete || edges.length === 0) return null;
  let bestNumber = -1;
  let bestHash = "";
  for (const edge of edges) {
    const row = edge.canonicalEdgeId ? effectiveMids.rows.get(edge.canonicalEdgeId) : undefined;
    const quotedAt = row?.status === "quoted"
      ? row.quotedAt
      : effectiveHistoricalRankingHint(effectiveMids, edge)?.quotedAt;
    if (!quotedAt) return null;
    const h = quotedAt.hash.toLowerCase();
    if (quotedAt.number > bestNumber || (quotedAt.number === bestNumber && h > bestHash)) {
      bestNumber = quotedAt.number;
      bestHash = h;
    }
  }
  return bestNumber >= 0 ? { number: bestNumber, hash: bestHash } : null;
}

export class BlockScanRuntimeLoop {
  private readonly stateLatencyDiagnostics: ReturnType<typeof createStateLatencyDiagnostics>;
  private readonly onTouchFundingCache = new OnTouchMulticallFundingCache();
  private lastPassRpcMeterSnapshot: AlchemyRpcMeterSnapshot | null = null;
  private readonly untouchedSubGasRoutes = new Map<string, {
    readonly maxQuotedBlock: number;
    readonly maxQuotedHash: string;
    readonly peakGrossWeth: bigint;
    readonly measuredGasUsed: bigint;
  }>();
  private rememberUntouchedSubGasRoute(
    routeId: string,
    anchor: { readonly number: number; readonly hash: string } | null,
    peakGrossWeth: bigint,
    measuredGasUsed = 120_000n,
  ): void {
    if (!anchor) return;
    this.untouchedSubGasRoutes.delete(routeId);
    if (this.untouchedSubGasRoutes.size >= 4096) {
      const oldest = this.untouchedSubGasRoutes.keys().next().value;
      if (oldest !== undefined) this.untouchedSubGasRoutes.delete(oldest);
    }
    this.untouchedSubGasRoutes.set(routeId, {
      maxQuotedBlock: anchor.number,
      maxQuotedHash: anchor.hash,
      peakGrossWeth,
      measuredGasUsed: measuredGasUsed > 120_000n ? measuredGasUsed : 120_000n,
    });
  }
  private generation = 0;
  private pendingGeneration = 0;
  private producerCriticalActive = false;
  private startupWarmPending: boolean;
  private readonly scheduler: LatestHeadScheduler;
  private coarsePricingActive: Promise<void> | null = null;
  private coarsePricingActiveSourceBlock: number | null = null;
  private readonly completedCoarsePricingByBlock =
    new Map<number, BlockScanStateSnapshot>();
  private pendingCoarsePricing: {
    readonly coordinator: CurrentSourceRuntimeCoordinator;
    readonly graph: VerifiedGraphView;
  } | null = null;
  private latestScheduledHead: number | null = null;
  private evidenceRevision = 0;
  private readonly scheduledExecutionRefreshes = new Map<
    string,
    ScheduledExecutionRefresh
  >();
  private readonly pendingEvidenceByHead = new Map<
    number,
    PendingEvidenceQueueItem[]
  >();
  private readonly pendingEvidenceKeys = new Set<string>();
  private noiseStatsPasses = 0;
  private noiseStatsSolverEvaluated = 0;
  private noiseStatsSimPositive = 0;
  private noiseStatsSeedPrunedPositive = 0;
  private noiseStatsEvPositive = 0;
  private readonly evidenceDispatchScheduledHeads = new Set<number>();
  private readonly completedOrdinaryHeads = new Map<number, string>();
  /** Last pass stage for scheduler error diagnosis. */
  private passStageLabel = "start";
  private activePass: {
    readonly blockNumber: number;
    readonly mode: BlockScanExecutionPassMode;
    readonly startupWarm: boolean;
    readonly controller: AbortController;
    sourceNPreparation: boolean;
  } | null = null;
  private idleGcTimer: ReturnType<typeof setTimeout> | null = null;
  private externalAtLastIdleGc = 0;
  private arrayBuffersAtLastIdleGc = 0;

  constructor(
    private readonly deps: BlockScanRuntimeLoopDependencies,
  ) {
    if ("discovery" in deps) {
      throw new Error("block-scan rejects mutable discovery authority");
    }
    if ((deps.exactRefineEnabled ?? true) === false) {
      if (deps.nMinusOneFallbackEnabled === true) {
        throw new Error(
          "SEARCHER_BLOCKSCAN_EXACT_REFINE_ENABLED=0 is incompatible with N-minus-one fallback",
        );
      }
      if (deps.blind.enabled) {
        throw new Error(
          "SEARCHER_BLOCKSCAN_EXACT_REFINE_ENABLED=0 is incompatible with blind production audit",
        );
      }
    }
    if (deps.directFinalSimulation && (deps.finalSimulationWorkers.length !== 0 ||
        !Number.isSafeInteger(deps.directFinalSimulation.concurrency) ||
        deps.directFinalSimulation.concurrency < 1)) {
      throw new Error("select exactly one final simulation method with positive slot capacity");
    }
    this.startupWarmPending =
      deps.startupWarmEnabled && !deps.blind.enabled;
    this.scheduler = new LatestHeadScheduler(
      (number, observation) => this.runScheduledHead(number, observation),
      (blockNumber, error) => {
        console.log(
          `[searcher/blockscan-family] block=${blockNumber} error=` +
            `${error instanceof Error ? error.message : String(error)} ` +
            `stage=${this.passStageLabel} ` +
            `stack=${error instanceof Error ? error.stack : "n/a"} ` +
            `cause=${error instanceof Error && error.cause instanceof Error
              ? `${error.cause.message}@${error.cause.stack ?? "n/a"}`
              : "none"}`,
        );
      },
      (head) => {
        if (head.revision !== undefined) {
          const key = executionRefreshKey(
            head.blockNumber,
            head.revision,
          );
          const refresh = this.scheduledExecutionRefreshes.get(key);
          this.scheduledExecutionRefreshes.delete(key);
          if (refresh?.kind === "evidence") {
            this.pendingEvidenceKeys.delete(refresh.item.key);
            this.evidenceDispatchScheduledHeads.delete(head.blockNumber);
          }
        }
        this.deps.routeTelemetry?.recordNotStarted({
          sourceBlock: head.blockNumber,
          sourceBlockHash: null,
          pricingMode: null,
          passOutcome: "not_started",
          passReason: head.reason,
        });
      },
    );
    this.stateLatencyDiagnostics = createStateLatencyDiagnostics(
      deps.enabled && process.env.SEARCHER_STATE_LATENCY_DIAGNOSTICS === "1",
    );
  }

  private observeTopologyHeader(blockNumber: number): Promise<BlockScanSourceHeader> {
    return this.deps.frozenTopology.observeHeader(blockNumber);
  }

  private readonly hotPreparationDeadlines = new WeakSet<Error>();
  private lateHotHead: { anchor: BlockScanStateSnapshot; height: number } | null = null;
  private ordinaryPriceRecovery = false;
  private recoveryWithoutFormalSuccess = false;

  private async runScheduledHead(number: number, observation: LatestHeadObservation): Promise<void> {
    if (this.reorgCatchupPending) {
      this.dropReorgExecutionRefreshes();
      while (!this.deps.runtimeAbort.signal.aborted && !this.deps.isShuttingDown()) {
        const prior = this.deps.currentRuntimeCoordinator()?.latestPricingSnapshot();
        if (!prior?.effectiveMids?.complete) throw new Error("reorg recovery lost retained pricing data");
        const head = Math.max(number, this.latestScheduledHead ?? number);
        if (prior.sourceBlock >= head) {
          if (!this.reorgRecoveryPending) {
            this.reorgCatchupPending = false;
            this.priceCatchupCompletedThrough = prior.sourceBlock;
          }
          return;
        }
        // Repair the first forward height, even after a long outage; only then
        // use ordinary bounded activity catch-up. Growing lag cannot make the
        // fork-neighborhood proof exceed its retention bound forever.
        const target = this.reorgRecoveryPending ? prior.sourceBlock + 1
          : Math.min(head, prior.sourceBlock + MAX_ACTIVITY_TRANSITIONS);
        await this.runHead(target, {
          sourceHeadSeenAtMs: Date.now(), sourceHeadSeenAtMonotonicMs: performance.now() });
        const next = this.deps.currentRuntimeCoordinator()?.latestPricingSnapshot();
        if (!next?.effectiveMids?.complete || next.sourceBlock <= prior.sourceBlock) return;
      }
      return;
    }
    if (this.priceCatchupPending) {
      while (!this.deps.runtimeAbort.signal.aborted && !this.deps.isShuttingDown()) {
        const prior = this.deps.currentRuntimeCoordinator()?.latestPricingSnapshot();
        if (!prior?.effectiveMids?.complete) throw new Error("live continuation lost complete pricing");
        const head = Math.max(number, this.latestScheduledHead ?? number);
        if (prior.sourceBlock > head) throw new Error("live continuation source is ahead of head");
        if (prior.sourceBlock < head) {
          const target = this.priceCatchupInitialComplete
            ? Math.min(head, prior.sourceBlock + MAX_ACTIVITY_TRANSITIONS) : head;
          await this.runHead(target, { ...(this.ordinaryPriceRecovery ? {} : observation),
            sourceHeadSeenAtMs: Date.now(), sourceHeadSeenAtMonotonicMs: performance.now() });
          if (this.reorgCatchupPending) {
            this.dropReorgExecutionRefreshes();
            if (this.reorgRecoveryPending) {
              await this.runHead(prior.sourceBlock + 1, {
                sourceHeadSeenAtMs: Date.now(), sourceHeadSeenAtMonotonicMs: performance.now() });
            }
            if (!this.reorgRecoveryPending) {
              this.reorgCatchupPending = false;
            }
          }
          const next = this.deps.currentRuntimeCoordinator()?.latestPricingSnapshot();
          if (!next?.effectiveMids?.complete || next.sourceBlock <= prior.sourceBlock) {
            throw new Error("live continuation made no pricing progress; trading remains disabled");
          }
          this.priceCatchupInitialComplete = true;
          console.log(`[searcher/live-continuation] ${JSON.stringify({
            phase: this.ordinaryPriceRecovery ? "hot-prices-advanced" : "catching-up-prices",
            from: prior.sourceBlock, to: next.sourceBlock, head,
            startupSimulation: false, trading: false,
          })}`);
          continue;
        }
        if (!this.priceCatchupStartupChecked) {
          this.priceCatchupInitialComplete = true;
          await this.deps.liveContinuation!.revalidateStartup(prior, {
            signal: this.deps.runtimeAbort.signal,
            deadlineAtMs: Date.now() + this.deps.startupWarmBudgetMs,
          });
          this.priceCatchupStartupChecked = true;
          // Heads may have advanced during simulation. Price catch-up remains
          // mandatory, but startup simulation is not repeated for each head.
          continue;
        }
        this.priceCatchupPending = false;
        this.priceCatchupCompletedThrough = prior.sourceBlock;
        this.deps.rethTransportScheduler?.completeStartup?.();
        console.log(`[searcher/live-continuation] ${JSON.stringify({
          phase: this.ordinaryPriceRecovery ? "hot-prices-ready" : "caught-up",
          sourceBlock: prior.sourceBlock, head,
          nextHead: "full-production-pipeline",
        })}`);
        this.ordinaryPriceRecovery = false;
        this.maybeScheduleIdleGc(prior.sourceBlock, Date.now());
        return;
      }
      return;
    }
    const warming = this.startupWarmPending;
    // The existing latest-head scheduler may still hold the newest head that
    // arrived while continuation was processing its activity range.
    if (this.priceCatchupCompletedThrough !== null && number <= this.priceCatchupCompletedThrough) return;
    const cached = this.startupWarmPending && !this.deps.blind.enabled
      ? this.deps.startupWarmCache?.restore(number, this.topologyKey(), MAX_ACTIVITY_TRANSITIONS)
      : undefined;
    if (cached) {
      const header = await this.observeControlledHeader(cached.number,
        Date.now() + this.deps.startupWarmBudgetMs, this.deps.runtimeAbort.signal,
        "startup cache canonical source", number);
      if (header.number === cached.number && header.hash.toLowerCase() === cached.hash) {
        console.log(`[searcher/blockscan-startup-cache] ${JSON.stringify({
          status: "restoring", sourceBlock: cached.number, sourceBlockHash: cached.hash,
          observedHead: number, transitions: number - cached.number,
        })}`);
        // runHead's ordinary startup path revalidates before publication and
        // never enumerates this old source. The next head owns range catch-up.
        await this.runHead(cached.number, observation);
        this.beginFreshPriceCatchup();
        if (this.priceCatchupPending) {
          await this.runScheduledHead(number, observation);
          return;
        }
        if (!this.startupWarmPending && !this.deps.runtimeAbort.signal.aborted &&
            !this.deps.isShuttingDown() && cached.number < number && this.latestScheduledHead === number) {
          await this.runHead(number, observation, this.deps.diagnosticForHead?.(number));
        }
        return;
      }
      console.log(`[searcher/blockscan-startup-cache] ${JSON.stringify({
        status: "source_reorged", sourceBlock: cached.number, observedHead: number,
      })}`);
    }
    const diagnostic = this.deps.diagnosticForHead?.(number);
    const anchor = this.deps.currentRuntimeCoordinator()?.latestPricingSnapshot();
    try {
      await this.runHead(number, observation, diagnostic);
      this.lateHotHead = null;
    } catch (error) {
      // runHead has already retired/drained the old source and emitted its
      // failed FORMAL timing. Do not retry the expired trading window.
      if (!warming && !diagnostic && !this.recoveryWithoutFormalSuccess && !this.reorgCatchupPending &&
          !this.deps.blind.enabled && !this.deps.historicalReadOnly && !this.deps.nMinusOneFallbackEnabled &&
          !this.deps.runtimeAbort.signal.aborted && !this.deps.isShuttingDown() &&
          error instanceof Error && this.hotPreparationDeadlines.has(error) && anchor?.effectiveMids?.complete &&
          anchor === this.deps.currentRuntimeCoordinator()?.latestPricingSnapshot() && number > anchor.sourceBlock) {
        if (this.lateHotHead?.anchor === anchor && number > this.lateHotHead.height) {
          console.log(`[searcher/live-continuation] ${JSON.stringify({
            phase: "hot-prices-required", from: anchor.sourceBlock, failed: [this.lateHotHead.height, number],
            fromHash: anchor.sourceBlockHash, trading: false,
          })}`);
          this.lateHotHead = null;
          this.recoveryWithoutFormalSuccess = this.ordinaryPriceRecovery = true;
          this.dropReorgExecutionRefreshes("pending_evidence_hot_price_recovery");
          this.beginPriceCatchup(true);
          // Do not restart the first-restore/discovery window: the trusted
          // published table can advance in MAX_ACTIVITY_TRANSITIONS segments.
          this.priceCatchupInitialComplete = true;
        } else if (!this.lateHotHead || number > this.lateHotHead.height || this.lateHotHead.anchor !== anchor) {
          this.lateHotHead = { anchor, height: number };
        }
      } else this.lateHotHead = null;
      throw error;
    }
    if (warming) this.beginFreshPriceCatchup();
    if (this.priceCatchupPending) await this.runScheduledHead(number, observation);
  }

  private observeRpcThrottle(blockNumber: number, error: unknown, controller?: AbortController): void {
    if (!isRpcThrottleError(error)) return;
    controller?.abort(error);
    if (this.deps.rpcThrottleObservation) {
      this.deps.rpcThrottleObservation.observeError(blockNumber, error);
    } else if (!this.deps.runtimeAbort.signal.aborted) {
      this.deps.runtimeAbort.abort(error);
    }
  }

  private sourceSimulationWork(blockNumber: number, controller: AbortController): SourceSimulationWork {
    const factory = this.deps.sourceSimulationFactory;
    const observation = this.deps.rpcThrottleObservation;
    return new SourceSimulationWork(factory && observation ? input => factory({
      ...input,
      onRpcThrottle: reason => {
        controller.abort(new RevmFatalError(reason));
        observation.observeFatal(blockNumber, reason);
      },
    }) : factory);
  }

  private topologyKey(): string {
    return this.deps.frozenTopology.topologyKey;
  }

  private landedCoverage(): readonly LandedPoolDiscoveryCoverage[] {
    return Object.freeze([]);
  }

  schedule(
    blockNumber: number,
    observation?: LatestHeadObservation,
  ): void {
    if (this.deps.runtimeAbort.signal.aborted || this.deps.isShuttingDown()) return;
    this.advanceLatestHead(blockNumber);
    this.scheduler.schedule(blockNumber, observation);
    this.maybeStartProducerAtObservation(blockNumber);
  }

  /** Join scheduled work without shutting down the production runtime. */
  async waitForIdle(): Promise<void> {
    await this.scheduler.waitForIdle();
  }

  /**
   * Start the background N-1 producer as soon as a new head is observed,
   * before the pass runs its discovery gate. Under sustained exact-storm
   * load the pass for head N can start 20-60s late; arming the producer
   * only inside the pass delayed N-1 publication past the next head and
   * produced stale_state/ineligible passes even when every producer
   * generation itself was fast. The producer re-observes canonical headers
   * per generation, so the provisional hash here is only a placeholder.
   */
  private maybeStartProducerAtObservation(blockNumber: number): void {
    if (this.startupWarmPending || this.deps.blind.enabled) return;
    if (this.deps.nMinusOneFallbackEnabled !== true) return;
    const coordinator = this.deps.currentRuntimeCoordinator();
    const graph = this.deps.blockScanGraph();
    if (!coordinator || !graph) return;
    const producerView = this.producerGraphView({
      edges: Object.freeze([...graph]),
      topologyKey: this.topologyKey(),
      landedCoverage: this.landedCoverage(),
      generation: this.nextGeneration(),
      sourceBlock: blockNumber,
      sourceBlockHash: "",
    });
    if (this.coarsePricingActiveSourceBlock === blockNumber) return;
    if (this.pendingCoarsePricing?.graph.sourceBlock === blockNumber) return;
    if (
      !nMinusOneProducerCanServeLatestHead(
        blockNumber,
        this.latestScheduledHead,
      )
    ) {
      return;
    }
    this.enqueueCoarsePricing({
      coordinator,
      graph: producerView,
    });
  }

  /**
   * Bind the immutable ready topology to this producer source. The strict
   * GraphView coordinator rejects any changed edge object or topology key;
   * there is no adoption cache that could hide an unauthorized mutation.
   */
  private producerGraphView(input: {
    readonly edges: readonly TokenEdge[];
    readonly topologyKey: string;
    readonly landedCoverage: readonly LandedPoolDiscoveryCoverage[];
    readonly generation: number;
    readonly sourceBlock: number;
    readonly sourceBlockHash: string;
  }): VerifiedGraphView {
    return this.deps.buildGraphView({
      id: `blockscan:${input.topologyKey}`,
      generation: input.generation,
      sourceBlock: input.sourceBlock,
      sourceBlockHash: input.sourceBlockHash,
      edges: input.edges,
      landedCoverage: input.landedCoverage,
      topologyKey: input.topologyKey,
    });
  }

  private cancelIdleGc(): void {
    if (this.idleGcTimer !== null) {
      clearTimeout(this.idleGcTimer);
      this.idleGcTimer = null;
    }
  }

  private maybeScheduleIdleGc(
    blockNumber: number,
    passStartedAtMs: number,
    blockTimestampSec?: number,
  ): void {
    const gcFn = (globalThis as { gc?: () => void }).gc;
    if (
      typeof gcFn !== "function" ||
      process.env.SEARCHER_IDLE_GC === "0" ||
      this.deps.blind.enabled ||
      this.deps.isShuttingDown() ||
      this.deps.runtimeAbort.signal.aborted
    ) {
      return;
    }
    const readMb = (raw: string | undefined, fallback: number, min: number, max: number) =>
      raw !== undefined && /^\d+$/.test(raw) ? Math.max(min, Math.min(max, Number(raw))) : fallback;
    const delayMs = readMb(process.env.SEARCHER_IDLE_GC_DELAY_MS, 150, 0, 2000);
    const minHeadroomMs = readMb(process.env.SEARCHER_IDLE_GC_MIN_HEADROOM_MS, 4500, 0, 11_000);
    const floorBytes = readMb(process.env.SEARCHER_IDLE_GC_EXTERNAL_FLOOR_MB, 108, 1, 4096) * 1_048_576;
    const deltaBytes = readMb(process.env.SEARCHER_IDLE_GC_EXTERNAL_DELTA_MB, 20, 1, 1024) * 1_048_576;
    this.cancelIdleGc();
    const timer = setTimeout(() => {
      if (this.idleGcTimer === timer) this.idleGcTimer = null;
      if (
        this.activePass !== null ||
        this.deps.isShuttingDown() ||
        this.deps.runtimeAbort.signal.aborted ||
        (this.latestScheduledHead !== null && this.latestScheduledHead > blockNumber)
      ) {
        return;
      }
      const nowMs = Date.now();
      const headroomMs =
        typeof blockTimestampSec === "number" && Number.isFinite(blockTimestampSec) && blockTimestampSec > 0
          ? blockTimestampSec * 1_000 + 12_000 - nowMs
          : 12_000 - Math.max(0, nowMs - passStartedAtMs);
      if (headroomMs < minHeadroomMs) return;
      const before = process.memoryUsage();
      if (this.externalAtLastIdleGc > 0 && before.external < this.externalAtLastIdleGc) {
        this.externalAtLastIdleGc = before.external;
      }
      if (this.arrayBuffersAtLastIdleGc > 0 && before.arrayBuffers < this.arrayBuffersAtLastIdleGc) {
        this.arrayBuffersAtLastIdleGc = before.arrayBuffers;
      }
      const shouldGc = this.externalAtLastIdleGc === 0
        ? before.external >= floorBytes || before.arrayBuffers >= floorBytes
        : (before.external - this.externalAtLastIdleGc >= deltaBytes) ||
          (before.arrayBuffers - this.arrayBuffersAtLastIdleGc >= deltaBytes);
      if (!shouldGc) return;
      const t0 = performance.now();
      gcFn();
      const gcMs = performance.now() - t0;
      const after = process.memoryUsage();
      this.externalAtLastIdleGc = after.external;
      this.arrayBuffersAtLastIdleGc = after.arrayBuffers;
      console.log(`[searcher/idle-gc] ${JSON.stringify({
        block: blockNumber,
        gcMs: Math.round(gcMs),
        headroomMs: Math.round(headroomMs),
        externalBeforeMb: Math.round((before.external / 1_048_576) * 10) / 10,
        externalAfterMb: Math.round((after.external / 1_048_576) * 10) / 10,
        arrayBuffersBeforeMb: Math.round((before.arrayBuffers / 1_048_576) * 10) / 10,
        arrayBuffersAfterMb: Math.round((after.arrayBuffers / 1_048_576) * 10) / 10,
        heapUsedBeforeMb: Math.round((before.heapUsed / 1_048_576) * 10) / 10,
        heapUsedAfterMb: Math.round((after.heapUsed / 1_048_576) * 10) / 10,
      })}`);
    }, delayMs);
    timer.unref();
    this.idleGcTimer = timer;
  }

  private advanceLatestHead(blockNumber: number): void {
    if (
      this.latestScheduledHead === null ||
      blockNumber > this.latestScheduledHead
    ) {
      this.cancelIdleGc();
      this.latestScheduledHead = blockNumber;
      this.pruneEvidenceContexts(blockNumber);
      const active = this.activePass;
      // Let periodic Source-N preparation settle within its existing budget
      // so the next head can inherit its pricing baseline. Only head changes
      // are deferred; the preparation/search fence discards superseded work.
      // The one-time periodic startup warm retains its existing exemption.
      if (
        active !== null &&
        active.blockNumber < blockNumber &&
        !(active.mode === "periodic" && active.startupWarm) &&
        !active.sourceNPreparation &&
        !active.controller.signal.aborted
      ) {
        active.controller.abort(
          new BlockScanHeadSupersededInterruption(blockNumber),
        );
      }
    }
  }

  schedulePendingEvidence(
    trigger: BlockScanPendingEvidenceTrigger,
  ): boolean {
    return this.enqueuePendingEvidence(trigger, false);
  }

  private enqueuePendingEvidence(
    trigger: BlockScanPendingEvidenceTrigger,
    resumeInterruptedContext: boolean,
  ): boolean {
    if (this.deps.runtimeAbort.signal.aborted || this.deps.isShuttingDown()) return false;
    validateBlockScanPendingEvidenceTrigger(trigger);
    if (this.reorgCatchupPending || this.ordinaryPriceRecovery) {
      this.recordPendingEvidenceNotStarted(trigger, this.reorgCatchupPending ?
        "pending_evidence_reorg_recovery" : "pending_evidence_hot_price_recovery");
      return false;
    }
    const evidence = Object.freeze(trigger.evidence.filter((item) =>
      this.deps.isCurrentHeadEvidenceFamily(item.familyId)
    ));
    if (evidence.length === 0) return false;
    if (
      this.latestScheduledHead !== null &&
      trigger.head.number < this.latestScheduledHead
    ) {
      return false;
    }
    if (
      this.latestScheduledHead === null ||
      trigger.head.number > this.latestScheduledHead
    ) {
      this.advanceLatestHead(trigger.head.number);
    }
    const context = Object.freeze({ ...trigger, evidence });
    if (Date.now() >= this.pendingEvidenceDeadlineAtMs(context)) {
      this.recordPendingEvidenceNotStarted(
        context,
        "pending_evidence_deadline_before_schedule",
      );
      return false;
    }
    const item = Object.freeze({
      key: pendingEvidenceContextKey(context),
      context,
    });
    if (this.pendingEvidenceKeys.has(item.key)) return false;
    const pendingForHead = this.pendingEvidenceCount(
      trigger.head.number,
    );
    if (pendingForHead >= MAX_PENDING_EVIDENCE_CONTEXTS_PER_HEAD) {
      this.recordPendingEvidenceNotStarted(
        context,
        "pending_evidence_queue_full",
      );
      return false;
    }
    this.pendingEvidenceKeys.add(item.key);
    const queue = this.pendingEvidenceByHead.get(trigger.head.number);
    if (queue) {
      if (resumeInterruptedContext) queue.unshift(item);
      else queue.push(item);
    }
    else this.pendingEvidenceByHead.set(trigger.head.number, [item]);
    this.dispatchNextPendingEvidence(trigger.head.number);
    const active = this.activePass;
    if (
      active?.mode === "periodic" &&
      active.blockNumber <= trigger.head.number &&
      !active.controller.signal.aborted
    ) {
      active.controller.abort(
        new PendingEvidencePriorityInterruption(trigger.head.number),
      );
    }
    return true;
  }

  private dispatchNextPendingEvidence(blockNumber: number): void {
    if (this.reorgCatchupPending) return;
    if (this.evidenceDispatchScheduledHeads.has(blockNumber)) return;
    const queue = this.pendingEvidenceByHead.get(blockNumber);
    const item = queue?.shift();
    if (!item) {
      this.pendingEvidenceByHead.delete(blockNumber);
      return;
    }
    if (queue!.length === 0) this.pendingEvidenceByHead.delete(blockNumber);
    const revision = ++this.evidenceRevision;
    const key = executionRefreshKey(blockNumber, revision);
    this.scheduledExecutionRefreshes.set(
      key,
      Object.freeze({ kind: "evidence", item }),
    );
    this.evidenceDispatchScheduledHeads.add(blockNumber);
    const admitted = this.scheduler.scheduleRevision(
      blockNumber,
      revision,
      {
        sourceHeadSeenAtMs: item.context.observedAtMs,
        sourceHeadSeenAtMonotonicMs:
          item.context.observedAtMonotonicMs,
      },
    );
    if (!admitted) {
      this.scheduledExecutionRefreshes.delete(key);
      this.evidenceDispatchScheduledHeads.delete(blockNumber);
      this.pendingEvidenceKeys.delete(item.key);
      this.recordPendingEvidenceNotStarted(
        item.context,
        "pending_evidence_scheduler_rejected",
      );
    }
  }

  private scheduleOrdinaryRetry(
    blockNumber: number,
    observation: LatestHeadObservation,
  ): void {
    const revision = ++this.evidenceRevision;
    const key = executionRefreshKey(blockNumber, revision);
    this.scheduledExecutionRefreshes.set(
      key,
      Object.freeze({ kind: "ordinary-retry" }),
    );
    if (!this.scheduler.scheduleRevision(blockNumber, revision, observation)) {
      this.scheduledExecutionRefreshes.delete(key);
    }
  }

  private pendingEvidenceCount(blockNumber: number): number {
    let count = this.pendingEvidenceByHead.get(blockNumber)?.length ?? 0;
    for (const refresh of this.scheduledExecutionRefreshes.values()) {
      if (
        refresh.kind === "evidence" &&
        refresh.item.context.head.number === blockNumber
      ) {
        count++;
      }
    }
    if (
      this.activePass?.mode !== "periodic" &&
      this.activePass?.blockNumber === blockNumber
    ) {
      count++;
    }
    return count;
  }

  private pendingEvidenceDeadlineAtMs(
    trigger: BlockScanPendingEvidenceTrigger,
  ): number {
    const graphSize = this.deps.blockScanGraph()?.length ?? 0;
    const budgetMs = graphSize >= this.deps.largeGraphEdgeThreshold
      ? this.deps.largeGraphPassBudgetMs
      : this.deps.passBudgetMs;
    return trigger.observedAtMs + Math.max(1, budgetMs);
  }

  private recordPendingEvidenceNotStarted(
    trigger: BlockScanPendingEvidenceTrigger,
    reason: string,
  ): void {
    this.deps.routeTelemetry?.recordNotStarted({
      sourceBlock: trigger.head.number,
      sourceBlockHash: trigger.head.hash,
      pricingMode: null,
      passOutcome: "not_started",
      passReason: reason,
    });
    console.log(
      `[searcher/blockscan-pending-evidence] ${JSON.stringify({
        block: trigger.head.number,
        tx: trigger.txHash.toLowerCase(),
        status: "not_started",
        reason,
      })}`,
    );
  }

  nextGeneration(): number {
    return ++this.generation;
  }

  currentGeneration(): number {
    return this.generation;
  }

  isStartupWarmPending(): boolean {
    return this.startupWarmPending;
  }

  private enqueueCoarsePricing(input: {
    readonly coordinator: CurrentSourceRuntimeCoordinator;
    readonly graph: VerifiedGraphView;
  }): void {
    if (this.deps.runtimeAbort.signal.aborted || this.deps.isShuttingDown()) return;
    if (this.coarsePricingActive) {
      if (
        !this.pendingCoarsePricing ||
        input.graph.sourceBlock >= this.pendingCoarsePricing.graph.sourceBlock
      ) {
        this.pendingCoarsePricing = input;
      }
      return;
    }
    this.startCoarsePricing(input);
  }

  private startCoarsePricing(input: {
    readonly coordinator: CurrentSourceRuntimeCoordinator;
    readonly graph: VerifiedGraphView;
  }): void {
    const startedAtMs = Date.now();
    const ordinaryStateBudgetMs = Math.max(
      1,
      this.deps.nMinusOneStateBudgetMs ?? 20_000,
    );
    /*
     * Startup warm owns the long bootstrap budget in the foreground pass.
     * A periodic recovery backlog stays inside this hot budget and is drained
     * by the coordinator's bounded family-local current-N reads.
     */
    const stateBudgetMs = ordinaryStateBudgetMs;
    const publicationReserveMs = Math.min(
      stateBudgetMs,
      Math.max(1, this.deps.runtimePublicationReserveMs ?? 1_500),
    );
    const familySettleBudgetMs = Math.min(
      stateBudgetMs,
      Math.max(
        1,
        this.deps.nMinusOneFamilySettleBudgetMs ??
          Math.min(12_000, stateBudgetMs),
      ),
    );
    const deadlineAtMs = startedAtMs + stateBudgetMs;
    const familySettleDeadlineAtMs = Math.min(
      startedAtMs + familySettleBudgetMs,
      Math.max(
        startedAtMs,
        deadlineAtMs - publicationReserveMs,
      ),
    );
    let result: BlockScanStatePrepareResult | null = null;
    /*
     * The coarse producer must NOT hold the shared reth foreground lease for
     * its whole generation. Live evidence (generations 506-523, b406d13)
     * showed the producer running back-to-back for ~12s each, so the
     * exclusive lease starved the DEX discovery backfill: every 8-block chunk
     * exceeded its 120s budget and failed, the per-source coverage watermark
     * fell ~500 blocks behind, the graph became incomplete, mutation ranges
     * became ineligible, proof-scoped recovery was capped at 16 keys per
     * family, and every coarse state published priced=0/35682.
     *
     * The producer's critical work keeps priority through the backend's own
     * transport: mutation proofs run stateTransportPriority foreground plus
     * the shared critical tail, and bulk family reads are background on a
     * dedicated transport. Only the outer exclusive lease is dropped, so the
     * retry-safe discovery backfill can finally make progress and the graph
     * can complete, which is what makes mutation proofs eligible again.
     */
    /*
     * Sequential catch-up chain: the producer fills every missing predecessor
     * from the last published coarse source up to the armed head, one
     * canonical block at a time. Each generation is a 1-block activity range,
     * so it stays fast, and a strict N-1 consumer always finds the exactly
     * adjacent state once the chain reaches it (the old producer jumped
     * straight to the newest head and skipped the intermediate blocks, so
     * coalesced heads permanently lacked their predecessor state).
     */
    const task = (async () => {
      const targetBlock = input.graph.sourceBlock;
      let nextBlock = input.coordinator.latestPricingSnapshot() === null
        ? targetBlock
        : input.coordinator.latestPricingSnapshot()!.sourceBlock + 1;
      let catchupIndex = 0;
      for (;;) {
        if (this.deps.runtimeAbort.signal.aborted) break;
        if (nextBlock > targetBlock) break;
        // Each chain generation receives a fresh independent budget; the
        // absolute per-arm deadline above would shrink to zero for later
        // blocks in a catch-up gap and abort every family instantly.
        const generationStartedAtMs = Date.now();
        const generationDeadlineAtMs =
          generationStartedAtMs + stateBudgetMs;
        const generationFamilySettleDeadlineAtMs = Math.min(
          generationStartedAtMs + familySettleBudgetMs,
          Math.max(
            generationStartedAtMs,
            generationDeadlineAtMs - publicationReserveMs,
          ),
        );
        /*
         * No per-arm generation cap: the producer must keep filling the chain
         * to the newest armed head. Breaking early left the single-flight
         * producer idle while every strict N-1 pass waited on it, and the
         * pass-gate restart only fired after a pass deadline expired -> a
         * self-sustaining 10-22s stale cascade. finally() still hands off to
         * the newest pending head without an idle gap.
         */
        /*
         * The producer-critical gate must cover the canonical header read as
         * well as state preparation. Otherwise exact/discovery traffic can
         * enter while observeHeader is queued and make the N-1 publication
         * miss the next head even though the state work itself is healthy.
         */
        this.producerCriticalActive = true;
        const clearProducerCriticalOnAbort = (): void => {
          this.producerCriticalActive = false;
        };
        this.deps.runtimeAbort.signal.addEventListener(
          "abort",
          clearProducerCriticalOnAbort,
          { once: true },
        );
        let header;
        const observeHeaderStartedAtMs = Date.now();
        try {
          header = await this.observeTopologyHeader(nextBlock);
        } catch (error) {
          this.observeRpcThrottle(input.graph.sourceBlock, error);
          this.producerCriticalActive = false;
          break;
        } finally {
          this.deps.runtimeAbort.signal.removeEventListener(
            "abort",
            clearProducerCriticalOnAbort,
          );
        }
        const observeHeaderMs = Math.max(
          0,
          Date.now() - observeHeaderStartedAtMs,
        );
        if (this.deps.runtimeAbort.signal.aborted) {
          this.producerCriticalActive = false;
          break;
        }
        let generation = this.nextGeneration();
        let anchoredGraph: VerifiedGraphView = Object.freeze({
          ...input.graph,
          id: `blockscan-coarse-${nextBlock}-${generation}`,
          generation,
          sourceBlock: nextBlock,
          sourceBlockHash: header.hash,
        });
        let prepared: BlockScanStatePrepareResult;
        let bootstrapEscalated = false;
        const producerTouched = await this.deps.readBlockSwapTouched(nextBlock, header);
        let producerActivity: StrictCanonicalActivityProof = Object.freeze({
          parentHash: header.parentHash,
          source: Object.freeze({
            number: anchoredGraph.sourceBlock,
            hash: anchoredGraph.sourceBlockHash,
            generation: anchoredGraph.generation,
          }),
          touchedStateKeys: producerTouched,
          complete: true,
        });
        const producerController = new AbortController();
        const detachProducerAbort = linkAbortController(this.deps.runtimeAbort.signal, producerController);
        const simulationWork = this.sourceSimulationWork(input.graph.sourceBlock, producerController);
        const producerPricingBackend = new PinnedRethQuoteBackend(
          this.deps.rpcUrl,
          anchoredGraph.sourceBlockHash,
          {
            signal: producerController.signal,
            onSourceUnavailable: (error) => producerController.abort(error),
            onRpcThrottle: (error) => this.observeRpcThrottle(input.graph.sourceBlock, error, producerController),
            maxBatchSize: 128,
            maxConcurrentBatches: 4,
            retryRpcThrottle: true,
            transportLane: "producer-bulk",
            scopeLabel: `block-scan producer generation ${generation}`,
            allowSingleCallFallback: false,
            ...(this.deps.rethTransportScheduler === undefined
              ? {}
              : { transportScheduler: this.deps.rethTransportScheduler }),
          },
        );
        try {
          const simulationTransport = simulationWork.transportFor(producerActivity.source, {
            signal: producerController.signal, deadlineAtMs: generationDeadlineAtMs,
          });
          prepared = await input.coordinator.prepareCoarsePricing({
            graph: anchoredGraph,
            simulationTransport,
            touchedPools: producerTouched,
            canonicalActivity: producerActivity,
            deadlineAtMs: generationDeadlineAtMs,
            /*
             * Family-local deadlines must settle before the generation
             * deadline; the outer abort wins the same instant as a slow family.
             */
            familySettleDeadlineAtMs: generationFamilySettleDeadlineAtMs,
            laggingTopologyRefreshMode: "proof-scoped",
            pricingCallBackend: producerPricingBackend,
            signal: producerController.signal,
          });
          if (prepared.status === "incomplete") {
            /*
             * A topology change (e.g. the overnight universe reindex) invalidates
             * every family's compiled static schema. The hot 80s budget cannot
             * finish the full recompile + bootstrap direct read, so the chain
             * retries the same block forever with 0 resolved keys. Escalate once
             * to the startup-warm budget and bootstrap mode, which commits the
             * rebuilt schema and lets the hot chain resume from this block.
             */
            // The old source lifetime is terminal, not extensible. Join every
            // old simulation before revalidating the pin and issuing fresh
            // bootstrap authority; even a late fatal during drain bars retry.
            await simulationWork.retire(producerActivity.source);
            await producerPricingBackend.drain();
            producerController.signal.throwIfAborted();
            const bootstrapBudgetMs = Math.max(
              stateBudgetMs,
              this.deps.startupWarmBudgetMs ?? 300_000,
            );
            const bootstrapDeadlineAtMs = Date.now() + bootstrapBudgetMs;
            const bootstrapHeader = await this.observeControlledHeader(
              nextBlock, bootstrapDeadlineAtMs, producerController.signal,
              "producer bootstrap canonical header",
            );
            producerController.signal.throwIfAborted();
            if (bootstrapHeader.number !== anchoredGraph.sourceBlock ||
                bootstrapHeader.hash.toLowerCase() !== anchoredGraph.sourceBlockHash.toLowerCase()) {
              throw new Error("producer bootstrap canonical source changed");
            }
            generation = this.nextGeneration();
            anchoredGraph = Object.freeze({ ...anchoredGraph,
              id: `blockscan-coarse-${nextBlock}-${generation}`, generation,
            });
            const bootstrapSource = Object.freeze({ number: anchoredGraph.sourceBlock,
              hash: anchoredGraph.sourceBlockHash, generation });
            producerActivity = Object.freeze({ ...producerActivity, source: bootstrapSource,
            });
            const bootstrapSimulationTransport = simulationWork.transportFor(bootstrapSource, {
              signal: producerController.signal, deadlineAtMs: bootstrapDeadlineAtMs,
            });
            const bootstrapFamilySettleDeadlineAtMs = Math.min(
              bootstrapDeadlineAtMs,
              Math.max(
                Date.now(),
                bootstrapDeadlineAtMs - publicationReserveMs,
              ),
            );
            console.log(
              `[searcher/blockscan-nminus1-state] ${JSON.stringify({
                sourceBlock: nextBlock,
                generation,
                status: "bootstrap-escalated",
                budgetMs: bootstrapBudgetMs,
                wallMs: Math.max(0, Date.now() - generationStartedAtMs),
                armWallMs: Math.max(0, Date.now() - startedAtMs),
              })}`,
            );
            prepared = await input.coordinator.prepareCoarsePricing({
              graph: anchoredGraph,
              simulationTransport: bootstrapSimulationTransport,
              pricingCallBackend: producerPricingBackend,
              deadlineAtMs: bootstrapDeadlineAtMs,
              familySettleDeadlineAtMs: bootstrapFamilySettleDeadlineAtMs,
              laggingTopologyRefreshMode: "startup-bootstrap",
              canonicalActivity: producerActivity,
              signal: producerController.signal,
            });
            bootstrapEscalated = true;
          }
          producerController.signal.throwIfAborted();
          result = prepared;
        } finally {
          try {
            try {
              await producerPricingBackend.closeAndDrain(
                this.deps.runtimeAbort.signal.reason ??
                  new Error(`block-scan producer generation ${generation} completed`),
              );
            } finally {
              console.log(
                `[searcher/blockscan-producer-call-stats] ${JSON.stringify({
                  sourceBlock: anchoredGraph.sourceBlock,
                  sourceBlockHash: anchoredGraph.sourceBlockHash,
                  generation,
                  wallMs: Math.max(0, Date.now() - generationStartedAtMs),
                  ...producerPricingBackend.stats(),
                })}`,
              );
            }
          } finally {
            try { await simulationWork.closeAndDrain(); }
            finally { detachProducerAbort(); this.producerCriticalActive = false; }
          }
        }
        const recoveryPending = blockScanStateHasRecoveryBacklog(
          prepared,
        );
        console.log(
          `[searcher/blockscan-nminus1-state] ${JSON.stringify({
            sourceBlock: prepared.sourceBlock,
            generation: prepared.generation,
            status: prepared.status,
            priced: prepared.coverage.resolvedEdgeKeys.length,
            expected: prepared.coverage.expectedEdgeKeys.length,
            issueCount: prepared.issues.length,
            // Both per-generation and arm-cumulative walls are reported:
            // generationWallMs measures one producer generation end to end
            // (observeHeader -> prepareCoarsePricing -> publication), while
            // armWallMs is the whole catch-up arm and only for scheduling
            // diagnosis. Incomplete generations are logged too so a slow
            // failed generation cannot hide from performance analysis.
            generationWallMs: Math.max(
              0,
              Date.now() - generationStartedAtMs,
            ),
            observeHeaderMs,
            armWallMs: Math.max(0, Date.now() - startedAtMs),
            catchupIndex,
            targetBlock,
            budgetMs: stateBudgetMs,
            familySettleBudgetMs,
            publicationReserveMs,
            recoveryBootstrap: false,
            ...(bootstrapEscalated
              ? { bootstrapEscalated: true as const }
              : {}),
            recoveryPending,
            families: prepared.familyTelemetry ?? [],
            lanes: prepared.laneTelemetry,
            causes: summarizeBlockScanIssueCauses(prepared.issues),
          })}`,
        );
        catchupIndex++;
        if (prepared.status !== "incomplete") {
          this.completedCoarsePricingByBlock.set(
            prepared.snapshot.sourceBlock,
            prepared.snapshot,
          );
          for (const sourceBlock of
            this.completedCoarsePricingByBlock.keys()) {
            if (sourceBlock < prepared.snapshot.sourceBlock - 2) {
              this.completedCoarsePricingByBlock.delete(sourceBlock);
            }
          }
        } else {
          // The chain cannot advance past an unpublished block; the next arm
          // retries from the same point.
          break;
        }
        const published = input.coordinator.latestPricingSnapshot();
        nextBlock = published === null
          ? nextBlock + 1
          : published.sourceBlock + 1;
      }
      if (!this.deps.runtimeAbort.signal.aborted && result !== null &&
          result.status !== "incomplete" && result.sourceBlock === targetBlock) {
        this.deps.rpcThrottleObservation?.observeRecovery(targetBlock);
      }
    })();
    task.catch((error) => {
      this.observeRpcThrottle(input.graph.sourceBlock, error);
      console.log(
        `[searcher/blockscan-nminus1-state] ${JSON.stringify({
          sourceBlock: input.graph.sourceBlock,
          generation: input.graph.generation,
          status: "failed",
          error: blockScanErrorMessage(error),
          wallMs: Math.max(0, Date.now() - startedAtMs),
          budgetMs: stateBudgetMs,
          recoveryBootstrap: false,
        })}`,
      );
    }).finally(() => {
      if (this.coarsePricingActive !== task) return;
      this.coarsePricingActive = null;
      this.coarsePricingActiveSourceBlock = null;
      const pending = this.pendingCoarsePricing;
      this.pendingCoarsePricing = null;
      if (
        pending &&
        !this.deps.runtimeAbort.signal.aborted &&
        pending.graph.sourceBlock >
          (result?.sourceBlock ?? input.graph.sourceBlock)
      ) {
        this.startCoarsePricing(pending);
      }
    });
    this.coarsePricingActive = task;
    this.coarsePricingActiveSourceBlock = input.graph.sourceBlock;
  }

  private completedCoarsePricing(
    coordinator: CurrentSourceRuntimeCoordinator,
    sourceBlock: number,
  ): BlockScanStateSnapshot | null {
    const tracked = this.completedCoarsePricingByBlock.get(sourceBlock);
    if (tracked) return tracked;
    const coordinatorLatest = coordinator.latestPricingSnapshot();
    return coordinatorLatest?.sourceBlock === sourceBlock
      ? coordinatorLatest
      : null;
  }

  private async waitForAdjacentCoarsePricing(
    coordinator: CurrentSourceRuntimeCoordinator,
    expectedSourceBlock: number,
    deadlineAtMs: number,
    signal: AbortSignal,
  ): Promise<BlockScanStateSnapshot | null> {
    /*
     * Strict N-1: a pass may only join the exactly adjacent coarse state.
     * Any older published state would silently drop routes that never got
     * enumerated (exact current-N refinement cannot resurrect them), so the
     * fallback to arbitrary preceding states is intentionally removed. The
     * producer fills the chain sequentially (published+1 -> armed head), so
     * walk the producer queue: wait for whatever is active, re-check, and
     * continue with the next pending producer until the exactly adjacent
     * state is published or the deadline expires.
     */
    for (;;) {
      if (this.deps.runtimeAbort.signal.aborted || signal.aborted) {
        throw signal.reason ??
          this.deps.runtimeAbort.signal.reason ??
          new Error("searcher shutdown");
      }
      const completed = this.completedCoarsePricing(
        coordinator,
        expectedSourceBlock,
      );
      if (completed) return completed;
      const active = this.coarsePricingActive;
      if (!active) return null;
      const finished = await waitForTaskUntil(
        active,
        deadlineAtMs,
        signal,
      );
      if (!finished || this.deps.runtimeAbort.signal.aborted) return null;
      // The settled producer's finally starts the next pending producer,
      // which continues the chain from published+1; loop until the needed
      // predecessor is published or the deadline expires.
    }
  }

  stopExecutionWorkers(): void {
    if (!this.deps.runtimeAbort.signal.aborted) {
      this.deps.runtimeAbort.abort(new Error("searcher shutdown"));
    }
    this.pendingCoarsePricing = null;
    this.pendingEvidenceByHead.clear();
    this.pendingEvidenceKeys.clear();
    this.scheduledExecutionRefreshes.clear();
    this.evidenceDispatchScheduledHeads.clear();
    for (const worker of [
      ...this.deps.executionWorkers,
      ...this.deps.finalSimulationWorkers,
    ]) {
      worker.state.stop();
    }
  }

  async shutdown(): Promise<void> {
    this.cancelIdleGc();
    // scheduler.shutdown() synchronously closes admission and drops the pending
    // head before yielding on the active pass. Abort its I/O, then drain it so
    // the caller can flush persistence only after publication has quiesced.
    const drained = this.scheduler.shutdown();
    let stopError: unknown;
    try {
      this.stopExecutionWorkers();
    } catch (error) {
      stopError = error;
    }
    try {
      await drained;
      if (this.coarsePricingActive) {
        await this.coarsePricingActive;
      }
      if (stopError !== undefined) throw stopError;
    } finally {
      this.stateLatencyDiagnostics?.close();
    }
  }

  private async observeControlledHeader(
    number: number, deadlineAtMs: number, signal: AbortSignal,
    stage = "startup canonical header",
    observationBlock = number,
  ): Promise<BlockScanSourceHeader> {
    const controller = new AbortController();
    const detach = linkAbortController(signal, controller);
    const pending = Promise.resolve().then(() => {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (Date.now() >= deadlineAtMs) throw new StateCallAbortedError("startup header deadline", "deadline");
      return this.deps.frozenTopology.observeHeader(number, { deadlineAtMs, signal: controller.signal });
    }).catch(error => {
      // The controlled raw observer sees the first HTTP response, without a
      // provider's internal throttle retry. Observe even retirement-time errors.
      if (!this.deps.rpcThrottleObservation && isRpcThrottleError(error) &&
          !this.deps.runtimeAbort.signal.aborted) {
        console.warn("[searcher/blockscan-startup-warm] HTTP 429 during canonical header observation");
      }
      this.observeRpcThrottle(observationBlock, error, controller);
      throw error;
    });
    try {
      return await awaitBlockScanDeadline(pending, deadlineAtMs, stage,
        () => controller.abort(new StateCallAbortedError("startup header retired", "signal")), signal);
    } finally {
      controller.abort(new Error("startup header settled"));
      // Do not detach this join behind another deadline wrapper: a successor
      // head/shutdown must not finish while the retired header read still runs.
      await pending.catch(() => {});
      detach();
    }
  }

  /** One worker, one physical source, fresh authority/controls on every retry. */
  private async prepareStartupWarm(
    coordinator: CurrentSourceRuntimeCoordinator,
    input: PrepareStrictRuntimeInput,
    readyEdges: readonly TokenEdge[],
    backend: PinnedRethQuoteBackend,
    passController: AbortController,
    simulationWork: SourceSimulationWork,
  ): Promise<{ runtime: AdapterRuntimePrepareResult; graph: VerifiedGraphView }> {
    const pin = Object.freeze({ number: input.graph.sourceBlock,
      hash: input.graph.sourceBlockHash.toLowerCase(), topologyKey: this.topologyKey() });
    let graph = input.graph;
    let deadlineAtMs = input.deadlineAtMs;
    const reserveMs = input.deadlineAtMs - input.preparationSettleDeadlineAtMs!;
    let attempt = 0;
    const assertOpen = (): void => {
      if (passController.signal.aborted) throw passController.signal.reason;
      if (this.deps.runtimeAbort.signal.aborted) throw this.deps.runtimeAbort.signal.reason;
      if (this.deps.isShuttingDown()) throw new Error("startup warm shutdown");
    };
    const validate = async (stage: string, signal: AbortSignal): Promise<void> => {
      try {
        assertOpen();
        const header = await this.observeControlledHeader(pin.number, deadlineAtMs, signal, stage);
        assertOpen();
        if (header.number !== pin.number || header.hash.toLowerCase() !== pin.hash ||
            this.topologyKey() !== pin.topologyKey ||
            this.deps.currentRuntimeCoordinator() !== coordinator) {
          throw new Error("startup warm canonical source or runtime changed");
        }
      } catch (error) {
        // Failure to revalidate is fatal for this pin, not a pricing retry.
        passController.abort(error);
        backend.abort(error);
        throw error;
      }
    };
    for (;;) {
      assertOpen();
      const controller = new AbortController();
      const detach = linkAbortController(passController.signal, controller);
      const settleDeadlineAtMs = deadlineAtMs - reserveMs;
      const admittedAtMs = Date.now();
      const deadlineError = new StateCallAbortedError("startup warm attempt deadline reached", "deadline");
      const timer = setTimeout(() => controller.abort(deadlineError),
        Math.max(0, deadlineAtMs - Date.now()));
      // This facade also fences callers which omit their own work controls.
      // Only successful bytes survive; no session or issued handle is retained.
      const calls: Pick<StateBackend, "call"> = Object.freeze({
        call: (request, control = {}) => backend.call(request, {
          deadlineAtMs: Math.min(settleDeadlineAtMs, control.deadlineAtMs ?? Infinity),
          signal: control.signal === undefined ? controller.signal
            : AbortSignal.any([controller.signal, control.signal]),
        }),
      });
      let retry = false;
      try {
        if (attempt++ > 0) {
          await validate("startup warm retry canonical header", controller.signal);
          graph = this.deps.buildGraphView({
            id: input.graph.id, generation: this.nextGeneration(),
            sourceBlock: pin.number, sourceBlockHash: pin.hash,
            // Rebind the original Ready authority, not the GraphView's copies.
            edges: readyEdges, landedCoverage: this.landedCoverage(),
            topologyKey: pin.topologyKey,
          });
        }
        assertOpen();
        const source = Object.freeze({ number: pin.number, hash: pin.hash, generation: graph.generation });
        const request: PrepareStrictRuntimeInput = {
          ...input, graph, deadlineAtMs,
          preparationSettleDeadlineAtMs: settleDeadlineAtMs,
          pricingFamilySettleDeadlineAtMs: settleDeadlineAtMs,
          signal: controller.signal, pricingCallBackend: calls,
          simulationTransport: simulationWork.transportFor(source, { signal: passController.signal, deadlineAtMs }),
          canonicalActivity: input.canonicalActivity === undefined ? undefined : {
            ...input.canonicalActivity, source,
          },
          validateBeforePublish: () => validate("startup warm publication canonical header", controller.signal),
        };
        const runtime = await coordinator.prepare(request);
        assertOpen();
        if (runtime.status === "incomplete" && Date.now() >= settleDeadlineAtMs) throw deadlineError;
        return { runtime, graph };
      } catch (error) {
        // Do not retry arbitrary failures merely because a clock also expired.
        retry = !passController.signal.aborted && !this.deps.runtimeAbort.signal.aborted &&
          !this.deps.isShuttingDown() && admittedAtMs < settleDeadlineAtMs &&
          Date.now() >= settleDeadlineAtMs && (
            controller.signal.reason === deadlineError ||
            (error instanceof StateCallAbortedError && error.kind === "deadline") ||
            (error instanceof Error && error.message === "strict current runtime deadline expired")
          );
        if (!retry) throw error;
      } finally {
        clearTimeout(timer);
        controller.abort(new Error("startup warm attempt settled"));
        detach();
        // prepare joins its workers; caller cancellation removes queued work
        // before drain (which would otherwise dispatch it). Keep the memo open.
        try { await backend.drain(); }
        finally {
          if (retry || passController.signal.aborted) await simulationWork.retire({
            number: pin.number, hash: pin.hash, generation: graph.generation,
          });
        }
      }
      if (retry) {
        await backend.checkpoint();
        console.log(`[searcher/blockscan-startup-warm-resume] ${JSON.stringify({
          sourceBlock: pin.number, sourceBlockHash: pin.hash,
          generation: graph.generation, attempt, ...backend.stats(),
          processMemory: process.memoryUsage(),
        })}`);
        // Yield even for a tiny configured budget; shutdown/evidence retain
        // their ordinary opportunity to interrupt this single worker.
        await new Promise<void>(resolve => setImmediate(resolve));
        deadlineAtMs = Date.now() + Math.max(1, this.deps.startupWarmBudgetMs);
      }
    }
  }

  private priceCatchupPending = false;
  private reorgRecoveryPending = false;
  private reorgCatchupPending = false;
  private priceCatchupInitialComplete = false;
  private priceCatchupStartupChecked = false;
  private priceCatchupCompletedThrough: number | null = null;

  // Both fresh and restored complete prices must reach the head before trading.
  // Fresh warm already ran startup execution checks; restored data must renew them.
  private beginPriceCatchup(startupChecked: boolean): void {
    this.priceCatchupPending = true;
    this.priceCatchupInitialComplete = false;
    this.priceCatchupStartupChecked = startupChecked;
  }

  private beginFreshPriceCatchup(): void {
    if (!this.startupWarmPending && !this.deps.blind.enabled && !this.deps.historicalReadOnly &&
        !this.deps.nMinusOneFallbackEnabled &&
        this.deps.currentRuntimeCoordinator()?.latestPricingSnapshot()?.effectiveMids?.complete) {
      this.beginPriceCatchup(true);
    }
  }

  restoreLiveContinuation(): void {
    const baseline = this.deps.currentRuntimeCoordinator()?.latestPricingSnapshot();
    if (!this.deps.liveContinuation || this.deps.blind.enabled || this.deps.nMinusOneFallbackEnabled ||
        this.activePass !== null || this.generation !== 0 || !baseline?.effectiveMids?.complete) {
      throw new Error("live continuation requires a fresh source-N loop and complete pricing");
    }
    this.generation = baseline.generation;
    this.startupWarmPending = false;
    this.beginPriceCatchup(false);
  }

  /** Resume data-only pricing in a new historical loop, never a live startup.
   * Funding and source-bound execution authority are reacquired by runHead. */
  restoreHistoricalBaseline(): void {
    const baseline = this.deps.currentRuntimeCoordinator()?.latestPricingSnapshot();
    if (this.deps.historicalReadOnly !== true || this.deps.blind.enabled || this.deps.nMinusOneFallbackEnabled ||
        this.activePass !== null || this.generation !== 0 || !baseline?.effectiveMids?.complete) {
      throw new Error("historical baseline requires a new read-only loop and complete pricing");
    }
    this.generation = baseline.generation;
    this.startupWarmPending = false;
    this.deps.rethTransportScheduler?.completeStartup?.();
  }

  readonly runHead = async (
    blockNumber: number,
    sourceHead: LatestHeadObservation,
    diagnostic?: {
      readonly through: "prices" | "enumerate" | "solver" | "ev";
      /** Trusted historical CLI data, not an atomic pricing/Funding runtime.
       * Only bypasses price preparation; all downstream live stages stay shared. */
      readonly effectivePricing?: HistoricalEffectivePricing;
      /** Opt-in benchmark only: independent budget starting at planner_solver. */
      readonly sizingBudgetMs?: number;
      readonly onSnapshot: (snapshot: AdapterRuntimeSnapshot) => void;
      readonly onEnumeration: (result: BlockScanOutcome) => void;
      /** Optional stage diagnostics; observe the live dispatcher, never replace it. */
      readonly onSizingStart?: () => void;
      readonly onSolver?: (result: {
        solverIndex: number; opportunity: BlockScanOpportunity;
        maxFlashAmount: bigint | undefined; wallMs: number; timing: SolverTiming;
        outcome: string; positiveCandidates: number;
      }) => void;
      readonly onComplete: (result: {
        outcome: string; reason: string | undefined; timing: typeof BlockScanPassTimeline.prototype.timing;
        totalMs: number; planned: number; quotePositive: number; atomicResults: readonly BlockScanAtomicResult[];
        detail?: {
          stages: typeof BlockScanPassTimeline.prototype.boundaries;
          plannerBuildMs: number; solverWallMs: number; solverPlans: number;
          solverQuoteWorkers: number; solverAmountPoints: number; solverGssPoints: number;
          solverHopExactCalls: number; exactTransportDrainMs: number;
        };
      }) => void;
    },
  ): Promise<void> => {
    const sizingBudgetMs = diagnostic?.sizingBudgetMs;
    const replayPricing = diagnostic?.effectivePricing;
    if (replayPricing && (this.deps.historicalReadOnly !== true || diagnostic?.through === "prices" || this.deps.blind.enabled ||
        this.deps.nMinusOneFallbackEnabled || this.startupWarmPending)) {
      throw new Error("historical effective continuation requires a single non-warm source pass");
    }
    if (sizingBudgetMs !== undefined && (diagnostic?.through !== "solver" ||
        !Number.isFinite(sizingBudgetMs) || sizingBudgetMs <= 0 || sizingBudgetMs > 3_600_000)) {
      throw new Error("sizingBudgetMs requires a solver diagnostic and must be in (0, 3600000]");
    }
    // Runtime abort is independently authoritative; a standalone caller need
    // not have advanced its external shutdown flag before the next head drains.
    if (this.deps.runtimeAbort.signal.aborted) return;
    const revision = sourceHead.revision ?? 0;
    const refresh = revision === 0
      ? null
      : this.scheduledExecutionRefreshes.get(
        executionRefreshKey(blockNumber, revision),
      ) ?? null;
    if (revision > 0) {
      this.scheduledExecutionRefreshes.delete(
        executionRefreshKey(blockNumber, revision),
      );
      if (!refresh) return;
    }
    const activeEvidenceItem = refresh?.kind === "evidence"
      ? refresh.item
      : null;
    const executionContext = activeEvidenceItem?.context ?? null;
    const completedOrdinaryHash =
      this.completedOrdinaryHeads.get(blockNumber);
    const ordinaryAlreadyCompleted =
      completedOrdinaryHash !== undefined &&
      (
        executionContext === null ||
        completedOrdinaryHash.toLowerCase() ===
          executionContext.head.hash.toLowerCase()
      );
    const passMode = executionContext === null
      ? "periodic"
      : ordinaryAlreadyCompleted
        ? "evidence-only"
        : "combined";
    const executionEvidence = executionContext?.evidence ?? Object.freeze([]);
    let requeueExecutionContext = false;
    let retryOrdinaryAfterEvidenceReorg = false;
    const { edgeEligible, routeEligible } =
      createBlockScanExecutionAvailability({
        mode: passMode,
        evidence: executionEvidence,
        familyForEdge: (edgeAdapterId) =>
          this.deps.currentHeadEvidenceFamilyForEdge(edgeAdapterId),
        edgeScopeKey: (edge) =>
          this.deps.currentHeadEvidenceScopeKeyForEdge(edge),
        evidenceScopeKeys: (evidence) =>
          this.deps.currentHeadEvidenceScopeKeys(evidence),
      });
    let routeTelemetryPass: BlockScanEnumerationSolverPass | null = null;
    try {
      routeTelemetryPass =
        this.deps.routeTelemetry?.beginPass(blockNumber) ?? null;
    } catch {
      // Route evidence is fail-open and cannot suppress a production pass.
    }
    const recordEnumeration = (
      opportunities: readonly BlockScanOpportunity[],
      coarseEnumeration?: readonly BlockScanOpportunity[],
      coarseSelectedCount?: number,
    ): void => {
      try {
        routeTelemetryPass?.recordEnumeration(
          opportunities, coarseEnumeration, coarseSelectedCount,
        );
      } catch {
        // Route evidence is fail-open and cannot alter enumeration.
      }
    };
    const recordSolver = (opportunity: BlockScanOpportunity): void => {
      try {
        routeTelemetryPass?.recordSolver(opportunity);
      } catch {
        // Route evidence is fail-open and cannot alter solver admission.
      }
    };
    const recordExact = (
      opportunity: BlockScanOpportunity,
      diagnostic: BlockScanProbeDiagnostic,
    ): void => {
      try {
        routeTelemetryPass?.recordExact(opportunity, diagnostic);
      } catch {
        // Route evidence is fail-open and cannot alter exact refinement.
      }
    };
    const recordPlanner = (opportunity: BlockScanOpportunity): void => {
      try {
        routeTelemetryPass?.recordPlanner(opportunity);
      } catch {
        // Route evidence is fail-open and cannot alter planner admission.
      }
    };
    const blockScanGraph = this.deps.blockScanGraph();
    const blockScanCfg = this.deps.blockScanConfig;
    const blockScanPlanner = this.deps.blockScanPlanner();
    const currentRuntimeCoordinator = this.deps.currentRuntimeCoordinator();
    const blockScanExecutionWorkers = this.deps.executionWorkers;
    const blockScanFinalSimulationWorkers = this.deps.finalSimulationWorkers;
    const directFinalSimulation = this.deps.directFinalSimulation;
    console.log(
      `[searcher/blockscan-debug] runHead enter block=${blockNumber} ` +
        `enabled=${this.deps.enabled} graph=${blockScanGraph?.length ?? "none"} ` +
        `cfg=${blockScanCfg ? "yes" : "no"} planner=${blockScanPlanner ? "yes" : "no"} ` +
        `coord=${currentRuntimeCoordinator ? "yes" : "no"} ` +
        `workers=${blockScanExecutionWorkers.length} ` +
        `finalSimWorkers=${directFinalSimulation?.concurrency ?? blockScanFinalSimulationWorkers.length} ` +
        `shutdown=${this.deps.isShuttingDown()}`,
    );
    if (
      this.deps.isShuttingDown() ||
      !this.deps.enabled ||
      !blockScanGraph ||
      !blockScanCfg ||
      !blockScanPlanner ||
      !currentRuntimeCoordinator ||
      blockScanExecutionWorkers.length === 0 ||
      (directFinalSimulation === undefined && blockScanFinalSimulationWorkers.length === 0)
    ) {
      try {
        routeTelemetryPass?.finish({
          sourceBlockHash: null,
          midSourceBlock: null,
          midSourceBlockHash: null,
          pricingMode: null,
          passOutcome: "disabled",
          passReason: this.deps.isShuttingDown()
            ? "shutdown"
            : "runtime_dependencies_unavailable",
        });
      } catch {
        // Route evidence is fail-open and cannot suppress a production pass.
      }
      if (activeEvidenceItem) {
        this.pendingEvidenceKeys.delete(activeEvidenceItem.key);
        this.evidenceDispatchScheduledHeads.delete(blockNumber);
        console.log(
          `[searcher/blockscan-pending-evidence] ${JSON.stringify({
            block: executionContext!.head.number,
            tx: executionContext!.txHash.toLowerCase(),
            status: "not_started",
            reason: this.deps.isShuttingDown()
              ? "shutdown"
              : "runtime_dependencies_unavailable",
          })}`,
        );
        if (!this.deps.isShuttingDown()) {
          this.dispatchNextPendingEvidence(blockNumber);
        }
      }
      return;
    }
    const startupWarmAttempt =
      this.startupWarmPending && !this.deps.blind.enabled;
    const reorgRecoveryAttempt = this.reorgRecoveryPending;
    const reorgCatchupAttempt = this.reorgCatchupPending;
    if (sizingBudgetMs !== undefined && startupWarmAttempt) {
      throw new Error("sizingBudgetMs is not applicable to startup setup");
    }
    const passController = new AbortController();
    const detachRuntimeAbort = linkAbortController(
      this.deps.runtimeAbort.signal,
      passController,
    );
    const passSignal = passController.signal;
    const simulationWork = this.sourceSimulationWork(blockNumber, passController);
    this.cancelIdleGc();
    const activePass = this.activePass = {
      blockNumber,
      mode: passMode,
      startupWarm: startupWarmAttempt && passMode === "periodic",
      controller: passController,
      sourceNPreparation: !startupWarmAttempt && passMode === "periodic" &&
        !this.deps.blind.enabled && this.deps.nMinusOneFallbackEnabled !== true,
    };

    // Strict latency begins when the production block listener observed the
    // head, not when this single-worker scheduler eventually began running.
    // Pending time therefore remains visible and consumes the same pass
    // deadline instead of becoming an unreported source of fake speed.
    const passStarted = sourceHead.sourceHeadSeenAtMonotonicMs;
    const passStartedAtMs = sourceHead.sourceHeadSeenAtMs;
    const passStartRpcSnapshot = snapshotAlchemyRpcMeter();
    const passWorkerStartedAtMs = Date.now();
    const passTimeline = new BlockScanPassTimeline(passStartedAtMs);
    const timing = passTimeline.timing;
    const stageBoundaries = passTimeline.boundaries;
    const beginStage = passTimeline.begin.bind(passTimeline);
    let stateLatencySample: StateLatencySample | undefined;
    const finishStage: typeof passTimeline.finish = (name, status) => {
      passTimeline.finish(name, status);
      if (name === "state") stateLatencySample?.finish(status ?? "ran", observedSourceBlockHash);
    };
    const mergeAtomicStage = passTimeline.mergeAtomic.bind(passTimeline);
    const hotPassDeadlineAtMs = passStartedAtMs + (
      blockScanGraph.length >= this.deps.largeGraphEdgeThreshold
        ? this.deps.largeGraphPassBudgetMs
        : this.deps.passBudgetMs
    );
    let passDeadlineAtMs = reorgCatchupAttempt
      ? Math.max(hotPassDeadlineAtMs, passWorkerStartedAtMs + Math.min(60_000, Math.max(1, this.deps.startupWarmBudgetMs)))
      : startupWarmAttempt || this.priceCatchupPending
      ? Math.max(
          hotPassDeadlineAtMs,
          passWorkerStartedAtMs + Math.max(1, this.deps.startupWarmBudgetMs),
        )
      : hotPassDeadlineAtMs;
    // Diagnostic phases share source authority and drain ownership. Immutable
    // transport scopes cover their bounded combined lifetime; request controls
    // and this timer enforce the active phase's (possibly earlier) deadline.
    // Ordinary live passes retain their existing shared deadline and timers.
    const transportDeadlineAtMs = (deadline: number): number => deadline + (sizingBudgetMs ?? 0);
    let diagnosticDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const armDiagnosticDeadline = (): void => {
      if (sizingBudgetMs === undefined) return;
      clearTimeout(diagnosticDeadlineTimer);
      diagnosticDeadlineTimer = setTimeout(() => passController.abort(
        new StateCallAbortedError("diagnostic stage deadline reached", "deadline"),
      ), Math.max(0, passDeadlineAtMs - Date.now()));
    };
    armDiagnosticDeadline();
    const useNMinusOneFallback =
      this.deps.nMinusOneFallbackEnabled === true &&
      !startupWarmAttempt &&
      !this.deps.blind.enabled;
    const nMinusOneMaxGraphLagBlocks = Math.max(
      1,
      Math.floor(this.deps.nMinusOneMaxGraphLagBlocks ?? 10),
    );
    let outcome:
      | "ran"
      | "startup_warm"
      | "degraded"
      | "skipped_busy"
      | "stale_state"
      | "budget_exceeded"
      | "disabled"
      | "breaker_open" = "ran";
    let skippedReason: string | undefined;
    let runtimeSourceBlock: number | null = null;
    let pricingMode: "source_n" | "n_minus_one_coarse_current_n_exact" =
      "source_n";
    let coarseSourceBlock: number | null = null;
    let coarseSourceBlockHash: string | null = null;
    let exactSourceBlockHash: string | null = null;
    let exactSourceGeneration: number | null = null;
    let observedSourceBlockHash: string | null = null;
    let observedSourceBlockTimestampSec: number | undefined;
    let fullCoverage = true;
    let degradedRecallReasons: readonly string[] = Object.freeze([]);
    let scannedPairs = 0;
    let candidates = 0;
    let plannedCount = 0;
    let quotePositive = 0;
    let bestNet: bigint | null = null;
    let plannerBuildMs = 0;
    let solverWallMs = 0;
    let solverQuoteMs = 0;
    let solverPlanBuildMs = 0;
    let solverPlans = 0;
    let directFinalReused = 0;
    let directFinalFresh = 0;
    let solverQuoteWorkers = 0;
    let solverAmountPoints = 0;
    let solverHopExactCalls = 0;
    let solverGssPoints = 0;
    let firstFinalSimStartedAtMs: number | null = null;
    let firstSolverStartedAtMs: number | null = null;
    let firstEvFinishedAtMs: number | null = null;
    let enumerationFinished = false;
    const atomicResults: BlockScanAtomicResult[] = [];
    const simPositiveSolverIndexes = new Set<number>();
    const seedPrunedPositiveSolverIndexes = new Set<number>();
    const evPositiveSolverIndexes = new Set<number>();
    const workerResetTimings: Array<{
      readonly worker: number;
      readonly wallMs: number;
      readonly status: "complete" | "failed";
    }> = [];
    const backgroundFinalSimForks = new Map<
      BlockScanExecutionWorker,
      ReturnType<typeof startBlockScanBackgroundFork>
    >();
    let finalSimForkWaitMs = 0;
    let finalSimForkCleanupMs = 0;
    let auditRuntime: AdapterRuntimeSnapshot | null = null;
    let auditGraphView: VerifiedGraphView | null = null;
    let auditPricingCoverage: BlindProductionPricingCoverageSource | null =
      null;
    let auditSourceDeltaArtifact:
      BlindProductionArtifact<"source-delta"> | null = null;
    let auditSelectionMode: "production" = "production";
    let auditForcedSelectionCount = 0;
    let auditStages: readonly BlindProductionStageEvidence[] = [];
    let auditStableSemanticEvidence:
      BlindProductionStageSealInput | null = null;
    const auditOpportunities = this.deps.blind.enabled
      ? new Map<string, BlindProductionOpportunityEvidence>()
      : null;
    const currentAuditSemanticEvidence =
      (): BlindProductionStageSealInput | null => {
        if (!auditGraphView || !auditPricingCoverage || !auditOpportunities) {
          return null;
        }
        return createBlindProductionSemanticEvidence({
          graph: auditGraphView,
          pricingCoverage: auditPricingCoverage,
          opportunities: [...auditOpportunities.values()],
        });
      };
    const sealAuditBoundary = (
      name: BlindProductionStageName,
      physical:
        | "state"
        | "enumeration"
        | "exact_refine"
        | "planner_solver"
        | "final_sim"
        | "ev",
    ): void => {
      if (!this.deps.blind.enabled) return;
      const semanticEvidence = currentAuditSemanticEvidence() ??
        auditStableSemanticEvidence;
      if (!semanticEvidence) return;
      auditStages = appendBlindProductionStageEvidence({
        stages: auditStages,
        name,
        boundary: stageBoundaries[physical],
        semanticEvidence,
      });
      auditStableSemanticEvidence = semanticEvidence;
    };
    const completeAuditStages = (): void => {
      if (!this.deps.blind.enabled) return;
      const stageDefinitions = [
        ["state_ready", "state"],
        ["enumeration_done", "enumeration"],
        ["exact_refine_done", "exact_refine"],
        ["planner_solver_done", "planner_solver"],
        ["final_sim_done", "final_sim"],
        ["ev_decision", "ev"],
      ] as const;
      while (auditStages.length < stageDefinitions.length) {
        const [name, physical] = stageDefinitions[auditStages.length]!;
        if (stageBoundaries[physical].status === "not-run") break;
        sealAuditBoundary(name, physical);
      }
      if (auditStages.length === stageDefinitions.length) return;
      const semanticEvidence = auditStableSemanticEvidence ??
        currentAuditSemanticEvidence();
      if (!semanticEvidence) return;
      auditStages = completeBlindProductionStageEvidence({
        stages: auditStages,
        completionCumulativeMs: Math.max(
          0,
          Date.now() - passStartedAtMs,
        ),
        semanticEvidence,
      });
      auditStableSemanticEvidence = semanticEvidence;
    };

    const recordPass = (): void => {
      const totalMs = Math.max(0, performance.now() - passStarted);
      diagnostic?.onComplete({ outcome, reason: skippedReason, timing: { ...timing }, totalMs,
        planned: plannedCount, quotePositive, atomicResults,
        detail: { stages: stageBoundaries, plannerBuildMs, solverWallMs, solverPlans,
          solverQuoteWorkers, solverAmountPoints, solverGssPoints, solverHopExactCalls,
          exactTransportDrainMs } });
      const preSimMs = firstFinalSimStartedAtMs === null
        ? null
        : Math.max(0, firstFinalSimStartedAtMs - passStartedAtMs);
      const passDecision = atomicResults.at(-1)?.decision ??
        skippedReason ??
        (quotePositive > 0
          ? "positive_quote_without_atomic_decision"
          : "no_positive_quote");
      const endRpcSnapshot = snapshotAlchemyRpcMeter();
      const windowRpc = diffAlchemyRpcMeter(
        this.lastPassRpcMeterSnapshot ?? passStartRpcSnapshot,
        endRpcSnapshot,
      );
      const passRpc = diffAlchemyRpcMeter(passStartRpcSnapshot, endRpcSnapshot);
      this.lastPassRpcMeterSnapshot = endRpcSnapshot;
      const structuredFields = {
        startup_warm: startupWarmAttempt || this.priceCatchupPending,
        source_head_seen_at_ms: passStartedAtMs,
        scheduler_queue_ms: Math.max(
          0,
          passWorkerStartedAtMs - passStartedAtMs,
        ),
        stage_timing_model: "ordered_solver_final_sim_overlap",
        direct_final_execution: { reused_amount_results: directFinalReused, fresh_simulator_calls: directFinalFresh },
        first_solver_started_at_ms: firstSolverStartedAtMs,
        first_ev_finished_at_ms: firstEvFinishedAtMs,
        state_preparation_detail: {
          activity_started_at_ms: activityStartedAtMs,
          activity_finished_at_ms: activityFinishedAtMs,
          funding_started_at_ms: fundingStartedAtMs,
          funding_finished_at_ms: fundingFinishedAtMs,
          funding_cache: onTouchFundingBackend?.stats() ?? null,
        },
        alchemy_rpc: {
          window: windowRpc,
          pass: passRpc,
          cumulative: formatCumulativeAlchemyRpcMeter(endRpcSnapshot),
        },
        stage_timing_ms: {
          state: stageBoundaries.state.stage_ms,
          enumeration: stageBoundaries.enumeration.stage_ms,
          exact_refine: stageBoundaries.exact_refine.stage_ms,
          planner_solver: stageBoundaries.planner_solver.stage_ms,
          final_sim: stageBoundaries.final_sim.stage_ms,
          ev: stageBoundaries.ev.stage_ms,
        },
        stages: stageBoundaries,
        decision: passDecision,
        pass_mode: passMode,
        execution_evidence_tx:
          executionContext?.txHash.toLowerCase() ?? null,
        evidence_ready_at_ms:
          executionContext?.evidenceReadyAtMs ?? null,
        evidence_observation_ms: executionContext
          ? Math.max(
              0,
              executionContext.evidenceReadyAtMs -
                executionContext.observedAtMs,
            )
          : null,
        pricing_mode: pricingMode,
        coarse_source_block: coarseSourceBlock,
        coarse_source_block_hash: coarseSourceBlockHash,
        exact_source_block_hash: exactSourceBlockHash,
        full_coverage: fullCoverage,
        degraded_recall_reasons: degradedRecallReasons,
        atomic_decisions: atomicResults.map((result) => ({
          decision: result.decision,
          submitted: result.submitted,
        })),
        exact_transport_drain_ms: exactTransportDrainMs,
        execution_fork_detail: {
          backgroundWorkers: backgroundFinalSimForks.size,
          waitMs: finalSimForkWaitMs,
          cleanupMs: finalSimForkCleanupMs,
          workerResets: [...workerResetTimings].sort((a, b) => a.worker - b.worker),
        },
        planner_solver_detail: {
          plannerBuildMs,
          solverWallMs,
          solverQuoteMs,
          solverPlanBuildMs,
          solverPlans,
          solverQuoteConcurrency: this.deps.solverQuoteConcurrency,
          solverQuoteWorkers,
          solverAmountPoints,
          solverHopExactCalls,
          solverGssPoints,
          preSimMs,
          finalSimMs: stageBoundaries.final_sim.stage_ms,
          totalMs,
        },
        total_ms: totalMs,
      };
      emitEvent({
        type: "block_scan_result",
        source_block: blockNumber,
        state_block: runtimeSourceBlock,
        outcome,
        scanned_pairs: scannedPairs,
        swap_touched_pools: 0,
        candidates,
        scan_ms: Math.round(stageBoundaries.enumeration.stage_ms),
        skipped_reason: skippedReason,
        ...structuredFields,
      });
      if (!structuredFields.startup_warm && (outcome === "ran" || outcome === "degraded")) {
        const blockSimPositive = simPositiveSolverIndexes.size;
        const blockSeedPrunedPositive = seedPrunedPositiveSolverIndexes.size;
        const blockEvPositive = evPositiveSolverIndexes.size;
        const blockNoise = Math.max(0, solverPlans - blockSimPositive);
        const blockTrueNonpositive = Math.max(0, solverPlans - blockSimPositive - blockSeedPrunedPositive);
        this.noiseStatsPasses++;
        this.noiseStatsSolverEvaluated += solverPlans;
        this.noiseStatsSimPositive += blockSimPositive;
        this.noiseStatsSeedPrunedPositive += blockSeedPrunedPositive;
        this.noiseStatsEvPositive += blockEvPositive;
        const cumulativeNoise = Math.max(0, this.noiseStatsSolverEvaluated - this.noiseStatsSimPositive);
        const cumulativeTrueNonpositive = Math.max(
          0,
          this.noiseStatsSolverEvaluated - this.noiseStatsSimPositive - this.noiseStatsSeedPrunedPositive,
        );
        console.log(
          `[searcher/enumeration-noise] ${JSON.stringify({
            source_block: blockNumber,
            outcome,
            block: {
              solver_evaluated: solverPlans,
              sim_positive: blockSimPositive,
              seed_pruned_positive: blockSeedPrunedPositive,
              true_nonpositive: blockTrueNonpositive,
              noise: blockNoise,
              noise_rate_pct: solverPlans > 0
                ? Math.round((blockNoise / solverPlans) * 10000) / 100
                : null,
              true_nonpositive_rate_pct: solverPlans > 0
                ? Math.round((blockTrueNonpositive / solverPlans) * 10000) / 100
                : null,
              ev_positive: blockEvPositive,
            },
            cumulative: {
              passes: this.noiseStatsPasses,
              solver_evaluated: this.noiseStatsSolverEvaluated,
              sim_positive: this.noiseStatsSimPositive,
              seed_pruned_positive: this.noiseStatsSeedPrunedPositive,
              true_nonpositive: cumulativeTrueNonpositive,
              noise: cumulativeNoise,
              noise_rate_pct: this.noiseStatsSolverEvaluated > 0
                ? Math.round((cumulativeNoise / this.noiseStatsSolverEvaluated) * 10000) / 100
                : null,
              true_nonpositive_rate_pct: this.noiseStatsSolverEvaluated > 0
                ? Math.round((cumulativeTrueNonpositive / this.noiseStatsSolverEvaluated) * 10000) / 100
                : null,
              signal_rate_pct: this.noiseStatsSolverEvaluated > 0
                ? Math.round((this.noiseStatsSimPositive / this.noiseStatsSolverEvaluated) * 10000) / 100
                : null,
              ev_positive: this.noiseStatsEvPositive,
            },
          })}`,
        );
      }
      console.log(
        `[searcher/blockscan-family] ${JSON.stringify({
          type: "block_scan_timing",
          source_block: blockNumber,
          outcome,
          candidates,
          planned: plannedCount,
          quote_positive: quotePositive,
          best_net: bestNet?.toString() ?? null,
          ...structuredFields,
        })}`,
      );
      try {
        routeTelemetryPass?.finish({
          sourceBlockHash: observedSourceBlockHash,
          midSourceBlock: coarseSourceBlock ?? runtimeSourceBlock,
          midSourceBlockHash: coarseSourceBlockHash ??
            (pricingMode === "source_n" ? exactSourceBlockHash : null),
          pricingMode,
          passOutcome: outcome,
          passReason: skippedReason ?? null,
        });
      } catch {
        // Route evidence is fail-open and cannot alter the pass decision.
      }
      const blindSource = this.deps.blind.activeSource();
      const blindBase = this.deps.blind.preparedBase();
      if (
        this.deps.blind.enabled &&
        blindSource &&
        blindBase &&
        blindSource.attemptNonce === blindBase.attemptNonce
      ) {
        const preparedBlindArtifacts = this.deps.blind.preparedArtifacts();
        if (!preparedBlindArtifacts || !auditSourceDeltaArtifact) {
          throw new Error(
            "blind production pass is missing actual frozen artifacts",
          );
        }
        const record = createBlindProductionPassRecord({
          source: blindSource,
          base: blindBase,
          preparedArtifacts: preparedBlindArtifacts,
          sourceDeltaArtifact: auditSourceDeltaArtifact,
          runtime: auditRuntime,
          generationFallback: this.generation,
          dynamicResetNonce: this.deps.blind.dynamicResetNonce(),
          selectionMode: auditSelectionMode,
          forcedSelectionCount: auditForcedSelectionCount,
          stages: auditStages,
        });
        process.stdout.write(
          `${BLIND_PRODUCTION_RAW_PREFIX}` +
            `${blindProductionCanonicalJson(record)}\n`,
        );
      }
    };

    const nMinusOneProducerGate = new NMinusOneProducerGate();
    const observeCanonicalHeader = (
      canonicalBlock: number,
      stage: string,
    ): Promise<BlockScanSourceHeader> =>
      this.observeControlledHeader(canonicalBlock, passDeadlineAtMs, passSignal, stage, blockNumber);
    stateLatencySample = this.stateLatencyDiagnostics?.begin(blockNumber, passStartedAtMs);
    const hotTradingPersistenceDefer = !startupWarmAttempt && !this.priceCatchupPending && !reorgRecoveryAttempt;
    if (hotTradingPersistenceDefer) this.deps.onHotPassActiveChange?.(true);
    beginStage("state", {
      atMs: passStartedAtMs,
      atPerf: passStarted,
    });
    let exactQuoteState: StateBackend | null = null;
    let sourcePricingCalls: {
      readonly source: CanonicalSource;
      readonly backend: PinnedRethQuoteBackend;
    } | null = null;
    let exactTransportDrainMs = 0;
    let fundingPreparation: StrictFundingPreparation | undefined;
    let fundingCallBackend: PinnedRethQuoteBackend | undefined;
    let onTouchFundingBackend: OnTouchFundingBlockBackend | undefined;
    let fundingSettlement: Promise<void> | undefined;
    const activityStartedAtMs = Date.now();
    // Source-N must cover every transition since the last published price
    // table, not merely the newest block after startup/coalescing/cancellation.
    // The reader retains completed block observations across interrupted ranges.
    // N-1's separate sequential producer keeps its existing one-block scope.
    const activityBasis = useNMinusOneFallback || startupWarmAttempt
      ? null : currentRuntimeCoordinator.latestPricingSnapshot();
    const initialPriceCatchup = this.priceCatchupPending && !this.priceCatchupInitialComplete;
    const activityPreviousSource = activityBasis !== null &&
        blockNumber > activityBasis.sourceBlock &&
        (reorgRecoveryAttempt || initialPriceCatchup || blockNumber - activityBasis.sourceBlock <= MAX_ACTIVITY_TRANSITIONS)
      ? Object.freeze({ number: activityBasis.sourceBlock, hash: activityBasis.sourceBlockHash })
      : undefined;
    let activityCanonicalBaseHash: string | null = null;
    let reorgActivity: VerifiedReorgActivity | undefined;
    let activityFinishedAtMs: number | null = null;
    let fundingStartedAtMs: number | null = null;
    let fundingFinishedAtMs: number | null = null;
    const sourceHeaderRead = Promise.resolve().then(() =>
      observeCanonicalHeader(blockNumber, "source canonical header")).then(
      (value): PromiseSettledResult<BlockScanSourceHeader> => ({ status: "fulfilled", value }),
      (reason): PromiseSettledResult<BlockScanSourceHeader> => ({ status: "rejected", reason }),
    );
    // Activity determines pricing refresh, never exact candidate membership.
    // Capture rejection immediately and join even if header preparation fails.
    const activity = Promise.resolve()
      .then(async () => {
        const header = await sourceHeaderRead;
        if (header.status === "rejected") throw header.reason;
        try {
          if (reorgRecoveryAttempt) {
            if (!activityPreviousSource || !this.deps.readReorgActivity) throw new Error("reorg recovery requires complete two-branch activity reader");
            reorgActivity = await this.deps.readReorgActivity(blockNumber, header.value, {
              previousSource: activityPreviousSource, signal: passSignal, deadlineAtMs: passDeadlineAtMs,
            });
            return reorgActivity.touchedStateKeys;
          }
          if (initialPriceCatchup && activityPreviousSource !== undefined) {
            const range = { previousSource: activityPreviousSource, signal: passSignal, deadlineAtMs: passDeadlineAtMs };
            if (this.deps.liveContinuation?.readInitialTouched) {
              return await this.deps.liveContinuation.readInitialTouched(blockNumber, header.value, range);
            }
            return await collectStartupActivity({ target: header.value, range,
              readHeader: number => observeCanonicalHeader(number, "startup activity chunk header"),
              readRange: (number, anchor, chunk) => this.deps.readBlockSwapTouched(number, anchor, chunk),
            });
          }
          return await this.deps.readBlockSwapTouched(blockNumber, header.value,
            activityPreviousSource === undefined ? undefined : {
              previousSource: activityPreviousSource, signal: passSignal,
              deadlineAtMs: passDeadlineAtMs,
            });
        } catch (error) {
          if (error instanceof BlockActivityRangeInvalidatedError &&
              activityPreviousSource !== undefined && !this.deps.blind.enabled) {
            // A stale cached child or inconsistent provider response may break
            // the range without orphaning our publication. Independently check
            // its canonical anchor before retiring any pricing authority.
            passSignal.throwIfAborted();
            if (Date.now() >= passDeadlineAtMs) throw new Error("activity published anchor recheck deadline exceeded");
            const canonicalBase = await observeCanonicalHeader(
              activityPreviousSource.number, "activity published anchor recheck");
            if (!passSignal.aborted && canonicalBase.number === activityPreviousSource.number &&
                canonicalBase.hash.toLowerCase() !== activityPreviousSource.hash.toLowerCase()) {
              activityCanonicalBaseHash = canonicalBase.hash.toLowerCase();
            }
          }
          throw error; // This pass never publishes or carries an invalid range.
        }
      })
      .catch(error => {
        this.observeRpcThrottle(blockNumber, error, passController);
        throw error;
      })
      .then(
        (value): PromiseSettledResult<ReadonlySet<string>> => {
          activityFinishedAtMs = Date.now();
          if (activityPreviousSource !== undefined) {
            console.log(`[searcher/blockscan-activity-range] ${JSON.stringify({
              previousSourceBlock: activityPreviousSource.number,
              sourceBlock: blockNumber,
              transitions: blockNumber - activityPreviousSource.number,
              touchedStateKeys: value.size,
              wallMs: activityFinishedAtMs - activityStartedAtMs,
              aborted: passSignal.aborted,
            })}`);
          }
          return { status: "fulfilled", value };
        },
        (reason): PromiseSettledResult<ReadonlySet<string>> => {
          activityFinishedAtMs = Date.now();
          if(this.deps.reportPhysicalTouches)try{
            console.log(`[searcher/sql-pool-touch-counts] ${JSON.stringify({sourceBlock:blockNumber,sourceBlockHash:observedSourceBlockHash,
              previousSource:activityPreviousSource??null,coverage:"unavailable",reason:"activity_read_not_completed"})}`);
          }catch{/* No partial counts on failed or cancelled reads. */}
          return { status: "rejected", reason };
        },
      );
    const awaitActivity = async (): Promise<ReadonlySet<string>> => {
      const result = await activity;
      if (result.status === "rejected") throw result.reason;
      if (passSignal.aborted) throw passSignal.reason;
      return result.value;
    };
    try {
      // The startup-ready topology is immutable for the lifetime of this
      // producer. Only the current canonical header and state are observed
      // here; discovery, backfill and topology publication do not exist in
      // this loop.
      const headerResult = await sourceHeaderRead;
      if (headerResult.status === "rejected") throw headerResult.reason;
      const sourceHeader = headerResult.value;
      this.passStageLabel = "state:header";
      observedSourceBlockHash = sourceHeader.hash;
      observedSourceBlockTimestampSec = sourceHeader.timestamp;
      if (
        executionContext &&
        sourceHeader.hash.toLowerCase() !==
          executionContext.head.hash.toLowerCase()
      ) {
        outcome = "stale_state";
        skippedReason = "pending_evidence_head_reorged";
        retryOrdinaryAfterEvidenceReorg = !ordinaryAlreadyCompleted;
        finishStage("state", "failed");
        return;
      }
      // readyGeneration is the only topology authority for this process.
      // Current-head work observes the canonical header and binds the exact
      // immutable edge set to pricing/exact; it cannot scan, backfill,
      // advance a topology cursor, or publish a Graph generation.
      const frozen = bindFrozenTopologyToHeader(
        this.deps.frozenTopology,
        sourceHeader,
      );
      const discoveryPass = Object.freeze({
        ...frozen,
        landedCoverage: Object.freeze([]),
      });
      const sourceBlockHash = discoveryPass.sourceBlockHash;
      const currentGraph = this.deps.blockScanGraph();
      if (!currentGraph) {
        throw new Error("block-scan strict ready graph disappeared");
      }
      const graphEdges = Object.freeze([...currentGraph]);
      if (replayPricing) {
        if (executionContext) throw new Error("historical effective input cannot mix pending execution evidence");
        assertHistoricalEffectivePricing(replayPricing, { number: blockNumber, hash: sourceBlockHash }, graphEdges);
      }
      let generation = replayPricing?.generation ?? (executionContext === null ? this.nextGeneration() : ++this.pendingGeneration);
      let graphView = this.deps.buildGraphView({
        id: `blockscan:${this.topologyKey()}`,
        generation,
        sourceBlock: blockNumber,
        sourceBlockHash,
        edges: graphEdges,
        landedCoverage: discoveryPass.landedCoverage,
        topologyKey: this.topologyKey(),
      });
      if (useNMinusOneFallback) {
        // Register current-N production before any predecessor wait or
        // enumeration. The producer starts only after this pass's N-1 wait
        // resolves (below), so arming this head can never evict the pending
        // predecessor producer this pass is about to wait on. A newer head
        // may cancel this pass at either boundary; the outer finally release
        // stays idempotent and starts the producer on failure paths too.
        nMinusOneProducerGate.arm(() => {
          if (
            !nMinusOneProducerCanServeLatestHead(
              graphView.sourceBlock,
              this.latestScheduledHead,
            )
          ) {
            console.log(
              `[searcher/blockscan-nminus1-producer] ${JSON.stringify({
                sourceBlock: graphView.sourceBlock,
                latestScheduledHead: this.latestScheduledHead,
                status: "skipped_obsolete",
              })}`,
            );
            return;
          }
          if (
            this.coarsePricingActiveSourceBlock === graphView.sourceBlock ||
            this.pendingCoarsePricing?.graph.sourceBlock ===
              graphView.sourceBlock
          ) {
            // Observation-time scheduling already started (or queued) this
            // head's producer; do not enqueue a redundant duplicate.
            return;
          }
          this.enqueueCoarsePricing({
            coordinator: currentRuntimeCoordinator,
            graph: this.producerGraphView({
              edges: graphEdges,
              topologyKey: this.topologyKey(),
              landedCoverage: discoveryPass.landedCoverage,
              generation,
              sourceBlock: blockNumber,
              sourceBlockHash,
            }),
          });
        });
      }
      if (this.deps.blind.enabled) {
        auditGraphView = graphView;
        auditPricingCoverage = EMPTY_BLIND_PRICING_COVERAGE;
      }
      if (this.deps.blind.enabled) {
        const prepared = this.deps.blind.preparedArtifacts();
        if (!prepared) {
          throw new Error(
            "blind source head has no prepared base graph artifact",
          );
        }
        const sourceOrderedEdgeIds = graphView.edges.map(
          blindCompatibilityCanonicalEdgeId,
        );
        const baseSet = new Set(prepared.baseOrderedEdgeIds);
        const sourceSet = new Set(sourceOrderedEdgeIds);
        auditSourceDeltaArtifact = createBlindProductionArtifact(
          "source-delta",
          {
            ...blindGraphArtifactPayload(graphView, prepared.baseAnchor),
            baseGraphViewSha256:
              blindProductionArtifactReceipt(prepared.baseGraph).sha256,
            addedEdgeCount:
              sourceOrderedEdgeIds.filter((edge) => !baseSet.has(edge)).length,
            addedEdgeHash: blindProductionAuditHash(
              sourceOrderedEdgeIds.filter((edge) => !baseSet.has(edge)).sort(),
            ),
            removedEdgeCount:
              prepared.baseOrderedEdgeIds.filter((edge) =>
                !sourceSet.has(edge)
              ).length,
            removedEdgeHash: blindProductionAuditHash(
              prepared.baseOrderedEdgeIds.filter((edge) =>
                !sourceSet.has(edge)
              ).sort(),
            ),
          },
        );
      }
      /*
       * Startup discovery and the first current-N state snapshot are two
       * independently bounded phases. A distant canonical catch-up may spend
       * most of the discovery budget without making the 20k+ edge state read
       * any less necessary. Reusing that depleted deadline makes every cold
       * attempt abort before publication, so no incremental predecessor can
       * ever exist. Hot passes retain the single end-to-end deadline.
       */
      // Keep bootstrap's full post-activity initialization budget and the
      // N-1 path unchanged. Only steady Source-N starts Funding speculatively.
      if (startupWarmAttempt || useNMinusOneFallback) await awaitActivity();
      const runtimeDeadlineAtMs = startupWarmAttempt
        ? Math.max(
            passDeadlineAtMs,
            Date.now() + Math.max(1, this.deps.startupWarmBudgetMs),
          )
        : passDeadlineAtMs;
      const preparationSettleDeadlineAtMs =
        runtimeDeadlineAtMs -
        Math.max(1, this.deps.runtimePublicationReserveMs ?? 1_500);
      const fundingTokens = [...new Set(this.deps.flashTokens())];
      const sourcePricingStartedAtMs = Date.now();
      const resumableStartupWarm = startupWarmAttempt && passMode === "periodic";
      const simulationTransport = resumableStartupWarm ? undefined : simulationWork.transportFor({
        number: graphView.sourceBlock, hash: graphView.sourceBlockHash, generation: graphView.generation,
      }, { signal: passSignal, deadlineAtMs: transportDeadlineAtMs(runtimeDeadlineAtMs) });
      if (!useNMinusOneFallback && !replayPricing) {
        const backend = new PinnedRethQuoteBackend(
          this.deps.rpcUrl,
          graphView.sourceBlockHash,
          {
            ...(resumableStartupWarm
              ? { signal: this.deps.runtimeAbort.signal }
              : { signal: passSignal, deadlineAtMs: transportDeadlineAtMs(runtimeDeadlineAtMs) }),
            // Startup warm uses bounded batches with throttle auto-backoff.
            // Steady source-N pricing uses wider batches within the provider's 1,000-item cap.
            maxBatchSize: startupWarmAttempt
              ? parseOptionalPositiveIntEnv("SEARCHER_BLOCKSCAN_STARTUP_RPC_BATCH_SIZE", 64, 1000)
              : 1000,
            // Bootstrap state preparation re-reads the full Ready surface; run at the
            // full 8-batch baseline (matching steady source-N), or a caller-configured cap
            // bounded by the shared transport scheduler and throttle auto-backoff.
            maxConcurrentBatches: startupWarmAttempt
              ? parseOptionalPositiveIntEnv("SEARCHER_BLOCKSCAN_STARTUP_RPC_BATCH_CONCURRENCY", 8, 32)
              : this.deps.stateRpcBatchConcurrency ?? 8,
            ...(resumableStartupWarm && this.deps.startupWarmCache !== undefined ? {
              persistentEthCallCachePath: this.deps.startupWarmCache.begin({
                number: graphView.sourceBlock, hash: graphView.sourceBlockHash.toLowerCase(),
              }, this.topologyKey()),
              onPersistentCacheError: (error: Error) => this.deps.runtimeAbort.abort(error),
            } : {}),
            retryRpcThrottle: true,
            transportLane: "producer-bulk",
            scopeLabel:
              `block-scan source-N pricing block ${blockNumber} ` +
              `generation ${generation}`,
            onSourceUnavailable: (error) => passController.abort(error),
            onRpcThrottle: (error) => this.observeRpcThrottle(blockNumber, error, passController),
            allowSingleCallFallback: false,
            ...(this.deps.rethTransportScheduler === undefined
              ? {} : { transportScheduler: this.deps.rethTransportScheduler }),
          },
        );
        sourcePricingCalls = {
          source: Object.freeze({
            number: graphView.sourceBlock,
            hash: graphView.sourceBlockHash,
            generation: graphView.generation,
          }),
          backend,
        };
      }
      const passTouchedPools = await awaitActivity();
      if(this.deps.reportPhysicalTouches&&!passSignal.aborted){
        try{this.deps.reportPhysicalTouches({base:activityPreviousSource??{number:blockNumber-1,hash:sourceHeader.parentHash},
          target:{number:blockNumber,hash:sourceHeader.hash},mode:reorgRecoveryAttempt?"reorg":
          initialPriceCatchup&&this.deps.liveContinuation?.readInitialTouched?"initial":activityPreviousSource?"range":"block",
          rawKeys:passTouchedPools.size});}catch{/* Evidence cannot influence preparation. */}
      }
      const pricingFamilySettleDeadlineAtMs = startupWarmAttempt || this.priceCatchupPending
        ? preparationSettleDeadlineAtMs
        : Math.min(
            preparationSettleDeadlineAtMs,
            Date.now() +
              Math.max(1, this.deps.hotPricingFamilyBudgetMs ?? 5_000),
          );
      const allExecutionWorkers = Object.freeze([
        ...blockScanExecutionWorkers,
        ...blockScanFinalSimulationWorkers,
      ]);
      const forkExecutionWorker = async (
        worker: BlockScanExecutionWorker,
        workerIndex: number,
        input: {
          readonly sourceBlock: number;
          readonly sourceBlockHash: string;
          readonly deadlineAtMs: number;
          readonly signal: AbortSignal;
        },
      ): Promise<void> => {
        const resetStartedAtMs = Date.now();
        let status: "complete" | "failed" = "failed";
        try {
          await prepareBlockScanExecutionWorkerFork({
            worker,
            sourceBlock: input.sourceBlock,
            sourceBlockHash: input.sourceBlockHash,
            deadlineAtMs: input.deadlineAtMs,
            signal: input.signal,
            readBlockHash: this.deps.readBlockHash,
            isShuttingDown: this.deps.isShuttingDown,
          });
          status = "complete";
        } finally {
          workerResetTimings.push(Object.freeze({
            worker: workerIndex,
            wallMs: Math.max(0, Date.now() - resetStartedAtMs),
            status,
          }));
        }
      };
      let coarse: BlockScanOutcome;
      let historicalRankingEdgeIds:ReadonlySet<string>|undefined;
      let historicalStartTrialAmounts:ReadonlyMap<string,bigint>|undefined;
      let amountPricingSnapshot: (EffectivePricingInput & Pick<BlockScanStateSnapshot, "effectiveMids">) | null = null;
      let fallbackEnvelopes: readonly NMinusOneCoarseCandidate[] | null = null;
      let exactRefineStarted = false;
      let exactFundingTokens: readonly string[] = [];
      let enumerationSimRejected = 0;
      const rankedRouteEligible = (_edges: readonly TokenEdge[], opportunity: BlockScanOpportunity): boolean => {
        if (!this.deps.isRouteSimRejected?.(opportunity)) return true;
        enumerationSimRejected++;
        emitEvent({
          type: "pipeline_dropped",
          opportunity_id: makeBlockScanOpportunityId({
            sourceBlock: blockNumber, cycleId: opportunity.cycleId,
            startToken: opportunity.flashToken,
            seedPools: opportunity.seedEdges.map(edge => edge.target),
          }),
          route_id: this.deps.formatRouteKey(opportunity), source_block: blockNumber,
          target_block: blockNumber + (this.deps.historicalExecutionMode === "source-block" ? 0 : 1),
          opportunity_kind: "block-scan-arb", cycle_id: opportunity.cycleId,
          cycle_fingerprint: opportunity.cycleFingerprint, strategy_view_used: "blockscan",
          stage: "enumeration", reason: "sim_revert_seen_this_live", plans: 0,
        });
        return false;
      };
      if (replayPricing) {
        // Recompute reference marks, top-K and natural ranks from effective.
        // Nothing here asserts pricing-state authority or manufactures funding.
        amountPricingSnapshot = replayPricing;
        runtimeSourceBlock = blockNumber;
        exactSourceBlockHash = sourceBlockHash;
        finishStage("state", "ran"); timing.stateMs = stageBoundaries.state.stage_ms;
        beginStage("enumeration");
        const eth = effectiveEthPricing(replayPricing, blockScanCfg.ethSignalPairsPerToken, blockScanCfg.allowRepeatedPools);
        coarse = scanBlockStateFromResolvedMids({ edges: [...graphEdges], sourceBlock: blockNumber,
          swapTouched: null, cfg: { ...blockScanCfg, maxCandidates: this.deps.refineCandidates },
          mids: eth.mids, ethView: eth.view, routeEligible, rankedRouteEligible, edgeEligible,
          poolRevertExcludedEdge: this.deps.isPoolSimRejected,
          captureCoarseEnumeration: true });
        recordEnumeration(coarse.opportunities, coarse.coarseEnumeration, coarse.selection.selectedCount);
      } else if (!useNMinusOneFallback) {
        this.passStageLabel = "state:prepare";
        if (!startupWarmAttempt && !this.priceCatchupPending && !reorgCatchupAttempt) {
          for (const worker of blockScanFinalSimulationWorkers) {
            backgroundFinalSimForks.set(worker, startBlockScanBackgroundFork({
              signal: passSignal,
              prepare: (signal) => forkExecutionWorker(
                worker,
                allExecutionWorkers.indexOf(worker),
                {
                  sourceBlock: graphView.sourceBlock,
                  sourceBlockHash: graphView.sourceBlockHash,
                  deadlineAtMs: preparationSettleDeadlineAtMs,
                  signal,
                },
              ),
              stopAndWait: () => worker.state.stopAndWait(),
            }));
          }
        }
        const touchedPools = passTouchedPools;
        const canonicalActivity: StrictCanonicalActivityProof = Object.freeze({
          parentHash: sourceHeader.parentHash,
          ...(activityPreviousSource === undefined ? {} : { previousSource: activityPreviousSource }),
          ...(reorgActivity === undefined ? {} : { reorg: reorgActivity }),
          source: Object.freeze({
            number: graphView.sourceBlock,
            hash: graphView.sourceBlockHash,
            generation: graphView.generation,
          }),
          touchedStateKeys: touchedPools,
          complete: true,
        });
        if (!startupWarmAttempt && !this.priceCatchupPending && !reorgCatchupAttempt && sourcePricingCalls !== null) {
          // Launch on-touch incremental Multicall3 funding immediately after eth_getLogs
          // resolves so dirty-only reads run in parallel with effective pricing / StartupPrefixBatchProbe.
          fundingCallBackend = currentRuntimeCoordinator.startFundingPreparation === undefined
            ? undefined : sourcePricingCalls.backend.criticalCalls();
          onTouchFundingBackend = fundingCallBackend === undefined
            ? undefined
            : this.onTouchFundingCache.createBlockBackend({
                source: sourcePricingCalls.source,
                canonicalActivity,
                underlying: fundingCallBackend,
                seedTarget: sourcePricingCalls.backend,
                ...(this.deps.directStateFundingHolders === undefined
                  ? {}
                  : { directStateHolders: this.deps.directStateFundingHolders }),
              });
          fundingStartedAtMs = currentRuntimeCoordinator.startFundingPreparation === undefined
            ? null : Date.now();
          fundingPreparation = currentRuntimeCoordinator.startFundingPreparation?.({
            graph: graphView,
            simulationTransport,
            fundingTokens,
            deadlineAtMs: runtimeDeadlineAtMs,
            preparationSettleDeadlineAtMs,
            signal: passSignal,
            pricingCallBackend: onTouchFundingBackend,
          });
          fundingSettlement = fundingPreparation?.settle().then(() => {
            fundingFinishedAtMs = Date.now();
          });
        }
        /*
         * Source-N is also a producer generation. Keep its pricing calls on
         * the same source-hash-pinned producer-bulk transport as N-1; without
         * this pass-scoped backend the central runtime falls back to one RPC
         * request per logical quote even though the N-1 path is batched.
         * Funding and pricing preparation share this backend, so the backend
         * is drained at the preparation-settle boundary, then reused by the
         * same-source exact session for Funding and ordinary Exact reads. Only successful call
         * bytes are memoized; the new session still issues its own authority.
         * The backend keeps its producer lane and closes with this pass.
         */
        const sourcePricingBackend = sourcePricingCalls!.backend;
        let runtime: AdapterRuntimePrepareResult;
        // This phase re-reads the whole Ready surface and can run for minutes
        // under upstream throttling. Report it on its own channel so a stalled
        // bootstrap is visible before effective quote progress exists.
        const prepareStartedAtMs = Date.now();
        const prepareHeartbeat = setInterval(() => {
          try {
            console.log(
              `[searcher/state-prepare-progress] ${JSON.stringify({
                sourceBlock: graphView.sourceBlock,
                generation,
                elapsedMs: Math.max(0, Date.now() - prepareStartedAtMs),
                startupWarm: startupWarmAttempt,
                ...sourcePricingBackend.stats(),
              })}`,
            );
          } catch { /* diagnostics never gate the pass */ }
        }, 5000);
        // Never hold the process open only to report progress.
        prepareHeartbeat.unref?.();
        try {
          if (this.priceCatchupPending || reorgCatchupAttempt) {
            const pricing = await currentRuntimeCoordinator.prepareCoarsePricing({
              graph: graphView, simulationTransport, deadlineAtMs: runtimeDeadlineAtMs,
              familySettleDeadlineAtMs: preparationSettleDeadlineAtMs,
              signal: passSignal, touchedPools, canonicalActivity, pricingCallBackend: sourcePricingBackend,
            });
            // Price-only publication: advance the Funding view with the same proof.
            this.onTouchFundingCache.advanceWithActivity(canonicalActivity.source, canonicalActivity);
            finishStage("state", pricing.status === "incomplete" ? "failed" : "ran");
            timing.stateMs = stageBoundaries.state.stage_ms;
            if (reorgRecoveryAttempt && pricing.status !== "incomplete") {
              this.reorgRecoveryPending = false;
              console.log(`[searcher/blockscan-reorg-recovered] ${JSON.stringify({
                previousSourceBlock: activityPreviousSource!.number, sourceBlock: blockNumber,
                ancestor: reorgActivity!.commonAncestor.number, oldDepth: reorgActivity!.oldDepth,
                touchedStateKeys: reorgActivity!.touchedStateKeys.size, fullWarmup: false, trading: false,
              })}`);
            }
            outcome = reorgCatchupAttempt ? "stale_state" : "startup_warm";
            skippedReason = reorgCatchupAttempt ? "reorg_recovery_prices_only" : "live_continuation_prices_only";
            return; // No Funding, enumeration, Solver, final-sim, EV or submit.
          }
          const request: PrepareStrictRuntimeInput = {
            graph: graphView,
            simulationTransport,
            // The funding surface is the solidified funding-token universe
            // (provider support surface, chain-truth enumerated), never the
            // graph token set: balanceOf reads for every graph token blew the
            // block budget and tripped the generation fence.
            fundingTokens,
            ...(fundingPreparation === undefined ? {} : { fundingPreparation }),
            deadlineAtMs: runtimeDeadlineAtMs,
            preparationSettleDeadlineAtMs,
            pricingFamilySettleDeadlineAtMs,
            pricingLaggingTopologyRefreshMode: startupWarmAttempt
              ? "startup-bootstrap"
              : "proof-scoped",
            cacheMode: startupWarmAttempt ? "warm" : "hot",
            signal: passSignal,
            touchedPools,
            canonicalActivity,
            pricingCallBackend: sourcePricingBackend,
          };
          if (resumableStartupWarm) {
            const prepared = await this.prepareStartupWarm(
              currentRuntimeCoordinator, request, graphEdges, sourcePricingBackend, passController, simulationWork,
            );
            runtime = prepared.runtime;
            graphView = prepared.graph;
            generation = graphView.generation;
            sourcePricingCalls = { backend: sourcePricingBackend, source: Object.freeze({
              number: graphView.sourceBlock, hash: graphView.sourceBlockHash, generation,
            }) };
          } else {
            try { runtime = await currentRuntimeCoordinator.prepare(request); }
            catch (error) {
              if (passMode === "periodic" && !startupWarmAttempt && !passSignal.aborted &&
                  error instanceof Error && error.message === "strict current runtime deadline expired") {
                this.hotPreparationDeadlines.add(error);
              }
              throw error;
            }
            // prepare() just published pricing for this source and joined the
            // Funding session. Commit the source-hash-bound Funding reads at the
            // same point, so a later supersede/abort keeps Funding and pricing on
            // one source and the next block carries both over the same activity range.
            onTouchFundingBackend?.commitIfComplete();
          }
        } catch (error) {
          sourcePricingBackend.abort(error);
          throw error;
        } finally {
          clearInterval(prepareHeartbeat);
          try {
            await sourcePricingBackend.drain();
          } finally {
            console.log(
              `[searcher/blockscan-source-n-call-stats] ${JSON.stringify({
                sourceBlock: graphView.sourceBlock,
                sourceBlockHash: graphView.sourceBlockHash,
                generation,
                wallMs: Math.max(0, Date.now() - sourcePricingStartedAtMs),
                ...sourcePricingBackend.stats(),
              })}`,
            );
          }
        }
        passSignal.throwIfAborted();
        finishStage(
          "state",
          runtime.status === "incomplete" ? "failed" : "ran",
        );
        timing.stateMs = stageBoundaries.state.stage_ms;
        if (this.deps.blind.enabled) {
          auditPricingCoverage = runtime.pricing.coverage;
          sealAuditBoundary("state_ready", "state");
        }
        console.log(
          `[searcher/blockscan-family-telemetry] ${JSON.stringify({
            block: blockNumber,
            sourceBlock: runtime.pricing.sourceBlock,
            generation: runtime.pricing.generation,
            status: runtime.pricing.status,
            issueCount: runtime.pricing.issues.length,
            families: runtime.pricing.familyTelemetry ?? [],
            lanes: runtime.pricing.laneTelemetry,
            runtime: runtime.timing,
            workerResets: [...workerResetTimings].sort(
              (a, b) => a.worker - b.worker,
            ),
          })}`,
        );
        const familyFailures = incompleteBlockScanFamilies(
          runtime.pricing.familyTelemetry,
        );
        const pricingIssueSet = new Set(runtime.pricing.issues);
        const downstreamIssues = runtime.issues.filter(
          (issue) => !pricingIssueSet.has(issue),
        );
        if (familyFailures.length > 0) {
          console.warn(
            `[searcher/blockscan-family-local-failures] ${JSON.stringify({
              block: blockNumber,
              sourceBlock: runtime.pricing.sourceBlock,
              failed: familyFailures.length,
              total: runtime.pricing.familyTelemetry?.length ?? 0,
              families: familyFailures.map((family) => ({
                familyId: family.familyId,
                lane: family.lane,
                status: family.status,
                wallMs: family.wallMs,
                issueCount: family.issueCount,
                fullFallbackReason: family.fullFallbackReason,
                fullFallbackDetail: family.fullFallbackDetail,
                recoveryRequiredStateKeys:
                  family.recoveryRequiredStateKeys,
              })),
              causes: summarizeBlockScanIssueCauses(runtime.pricing.issues),
            })}`,
          );
        }
        if (downstreamIssues.length > 0) {
          console.warn(
            `[searcher/blockscan-runtime-failure-causes] ${JSON.stringify({
              block: blockNumber,
              sourceBlock: runtime.pricing.sourceBlock,
              causes: summarizeBlockScanIssueCauses(downstreamIssues),
            })}`,
          );
        }
        if (runtime.status === "incomplete") {
          outcome = Date.now() >= passDeadlineAtMs
            ? "budget_exceeded"
            : "stale_state";
          skippedReason = runtime.issues[0]?.message ??
            `funding unresolved=${runtime.fundingCoverage.unresolvedKeys.length}`;
          console.log(
            `[searcher/blockscan-family] block=${blockNumber} state_incomplete ` +
              `priced=${runtime.pricing.coverage.resolvedEdgeKeys.length}/` +
              `${runtime.pricing.coverage.expectedEdgeKeys.length} ` +
              `funding=${runtime.fundingCoverage.resolvedKeys.length}/` +
              `${runtime.fundingCoverage.expectedKeys.length} ` +
              `reason=${skippedReason}`,
          );
          if (executionContext) requeueExecutionContext = true;
          return;
        }
        if (runtime.status === "degraded") {
          outcome = "degraded";
          console.warn(
            `[searcher/blockscan-family] block=${blockNumber} degraded ` +
              `families=${runtime.snapshot.pricing.incompleteFamilyIds.join(",") || "unknown"} ` +
              `priced=${runtime.pricing.coverage.resolvedEdgeKeys.length}/` +
              `${runtime.pricing.coverage.expectedEdgeKeys.length}`,
          );
        }
        if (this.deps.isShuttingDown()) {
          outcome = "disabled";
          skippedReason = "shutdown";
          return;
        }

        if (activePass.sourceNPreparation) {
          activePass.sourceNPreparation = false;
          passSignal.throwIfAborted();
          // prepare() has published the source-pinned pricing baseline and
          // its backend has drained. Keep that baseline, but never hand an
          // obsolete runtime to diagnostics, backrun, planners or enumeration.
          if (this.latestScheduledHead !== null && this.latestScheduledHead > blockNumber) {
            passController.abort(new BlockScanHeadSupersededInterruption(this.latestScheduledHead));
            passSignal.throwIfAborted();
          }
        }

        const snapshot = runtime.snapshot;
        diagnostic?.onSnapshot(snapshot);
        if (diagnostic?.through === "prices") {
          runtimeSourceBlock = snapshot.sourceBlock;
          exactSourceBlockHash = snapshot.sourceBlockHash;
          exactSourceGeneration = snapshot.generation;
          // A bounded historical window reuses this same live loop. A complete
          // first price publication must not leave every successor in bootstrap,
          // and live backrun supervisors require warm/hash publications to arm permits.
          if (startupWarmAttempt) {
            this.startupWarmPending = false;
            outcome = "startup_warm";
            skippedReason = `startup_warm_${runtime.status}`;
            console.log(
              `[searcher/blockscan-nminus1-state] ${JSON.stringify({
                sourceBlock: snapshot.sourceBlock,
                sourceBlockHash: snapshot.sourceBlockHash,
                generation: snapshot.generation,
                status: runtime.status,
                priced: runtime.pricing.coverage.resolvedEdgeKeys.length,
                expected: runtime.pricing.coverage.expectedEdgeKeys.length,
                issueCount: runtime.issues.length,
                wallMs: Math.max(0, Date.now() - passWorkerStartedAtMs),
                warm: true,
              })}`,
            );
            console.log(
              `[searcher/blockscan-startup-warm] ${JSON.stringify({
                sourceBlock: snapshot.sourceBlock,
                generation: snapshot.generation,
                status: runtime.status,
                wallMs: Math.max(0, Date.now() - passWorkerStartedAtMs),
                issueCount: runtime.issues.length,
              })}`,
            );
          }
          return;
        }
        amountPricingSnapshot = snapshot.pricing;
        this.deps.backrunStatePublisher.publish(snapshot.pricing);
        if (this.deps.blind.enabled) auditRuntime = snapshot;
        runtimeSourceBlock = snapshot.sourceBlock;
        exactSourceBlockHash = snapshot.sourceBlockHash;
        exactSourceGeneration = snapshot.generation;
        blockScanPlanner.setFlashLiquidity(snapshot.funding);
        this.deps.sharedPlanner.setFlashLiquidity(snapshot.funding);
        if (startupWarmAttempt) {
          // A current-head complete/degraded publication is a valid incremental
          // predecessor for the healthy state keys. Do not enumerate this
          // one-time, non-steady-state head; the latest-head scheduler retains
          // any newer head that arrived while preparation was running.
          this.startupWarmPending = false;
          outcome = "startup_warm";
          skippedReason = `startup_warm_${runtime.status}`;
          /*
           * Emit the same state record as the N-1 producer so the KPI join
           * can bind subsequent passes to the warm's coarse snapshot (the
           * relaxed N-delta join uses the latest preceding published state,
           * which is often this warm publication).
           */
          console.log(
            `[searcher/blockscan-nminus1-state] ${JSON.stringify({
              sourceBlock: snapshot.sourceBlock,
              sourceBlockHash: snapshot.sourceBlockHash,
              generation: snapshot.generation,
              status: runtime.status,
              priced: runtime.pricing.coverage.resolvedEdgeKeys.length,
              expected: runtime.pricing.coverage.expectedEdgeKeys.length,
              issueCount: runtime.issues.length,
              wallMs: Math.max(0, Date.now() - passWorkerStartedAtMs),
              warm: true,
            })}`,
          );
          console.log(
            `[searcher/blockscan-startup-warm] ${JSON.stringify({
              sourceBlock: snapshot.sourceBlock,
              generation: snapshot.generation,
              status: runtime.status,
              wallMs: Math.max(0, Date.now() - passWorkerStartedAtMs),
              issueCount: runtime.issues.length,
            })}`,
          );
          if (executionContext) requeueExecutionContext = true;
          return;
        }

        this.passStageLabel = "enumeration";
        beginStage("enumeration");
        const productionCoarse = detectProductionBlockScanOpportunities({
          runtime: snapshot,
          allowHistoricalRankingHints:this.deps.amountSelectorFactory!==undefined && !this.deps.blind.enabled,
          // Touched state controls refresh work only; the dense snapshot is
          // the complete candidate input after safe carry-forward.
          swapTouched: null,
          cfg: {
            ...blockScanCfg,
            maxCandidates: this.deps.refineCandidates,
          },
          routeEligible,
          rankedRouteEligible,
          edgeEligible,
          poolRevertExcludedEdge: this.deps.isPoolSimRejected,
          excludeDepletedDustQuotes: !this.deps.blind.enabled && this.deps.isPoolSimRejected !== undefined,
          captureCoarseEnumeration: routeTelemetryPass !== null,
        });
        coarse = productionCoarse;
        historicalRankingEdgeIds=productionCoarse.historicalRankingEdgeIds;
        historicalStartTrialAmounts=productionCoarse.historicalStartTrialAmounts;
        recordEnumeration(
          coarse.opportunities, coarse.coarseEnumeration, coarse.selection.selectedCount,
        );
        auditSelectionMode = productionCoarse.selectionMode;
        auditForcedSelectionCount = productionCoarse.forcedSelectionCount;
        console.log(
          `[searcher/blockscan-enumeration] ${JSON.stringify({
            block: blockNumber,
            outcome: productionCoarse.outcome,
            simRejected: enumerationSimRejected,
            enumeratedCount:
              productionCoarse.selection.enumeratedCount,
            admittedCount: productionCoarse.selection.admittedCount,
            selectedCount: productionCoarse.selection.selectedCount,
            admissionSpreadBps:
              blockScanCfg.exactAdmissionSpreadBps ??
              blockScanCfg.minSpreadBps,
            minCapitalFraction:
              blockScanCfg.minCapitalFraction ?? 0,
            capitalRejected:
              productionCoarse.debug?.capitalRejected ?? 0,
            scannedPairs: productionCoarse.scannedPairs,
            enumeration: productionCoarse.enumeration,
          })}`,
        );
      } else {
        this.passStageLabel = "state:wait-adjacent";
        const expectedCoarseBlock = blockNumber - 1;
        const predecessorPricing = await this.waitForAdjacentCoarsePricing(
          currentRuntimeCoordinator,
          expectedCoarseBlock,
          passDeadlineAtMs - Math.max(1, this.deps.solveReserveMs),
          passSignal,
        );
        if (
          !predecessorPricing ||
          predecessorPricing.sourceBlock !== expectedCoarseBlock
        ) {
          finishStage("state", "failed");
          timing.stateMs = stageBoundaries.state.stage_ms;
          outcome = "degraded";
          skippedReason = "no_adjacent_precompleted_coarse";
          fullCoverage = false;
          degradedRecallReasons = Object.freeze([
            ...degradedRecallReasons,
            "current_n_mutation_anchors_unavailable",
            "off_event_dependencies_uncovered",
          ]);
          console.log(
            `[searcher/blockscan-nminus1] ${JSON.stringify({
              block: blockNumber,
              status: "ineligible",
              reason: skippedReason,
              latestCoarseBlock: predecessorPricing?.sourceBlock ?? null,
            })}`,
          );
          return;
        }
        const predecessorHeader = await observeCanonicalHeader(
          expectedCoarseBlock,
          "predecessor canonical header",
        );
        amountPricingSnapshot = predecessorPricing;
        /*
         * The N-1 state this pass needs is guaranteed (or abandoned). Start
         * current-N production now so the N+1 head finds it ready, and a
         * candidate-bearing exact pipeline no longer delays predecessor
         * production (the exact join started below keeps transport priority
         * through the read-priority system).
         */
        nMinusOneProducerGate.start();
        finishStage("state", "ran");
        timing.stateMs = stageBoundaries.state.stage_ms;
        pricingMode = "n_minus_one_coarse_current_n_exact";
        coarseSourceBlock = predecessorPricing.sourceBlock;
        coarseSourceBlockHash = predecessorPricing.sourceBlockHash;
        runtimeSourceBlock = predecessorPricing.sourceBlock;
        exactSourceBlockHash = graphView.sourceBlockHash;
        fullCoverage = false;
        degradedRecallReasons = Object.freeze([
          ...degradedRecallReasons,
          "current_n_mutation_anchors_unavailable",
          "off_event_dependencies_uncovered",
        ]);
        beginStage("enumeration");
        const fallbackCoarse = enumerateNMinusOneCoarseCandidates({
          coarsePricing: predecessorPricing,
          canonicalPredecessorHash: predecessorHeader.hash,
          exactGraph: graphView,
          cfg: {
            ...blockScanCfg,
            maxCandidates: this.deps.refineCandidates,
          },
          routeEligible,
          rankedRouteEligible,
          edgeEligible,
          poolRevertExcludedEdge: this.deps.isPoolSimRejected,
          captureCoarseEnumeration: routeTelemetryPass !== null,
        });
        fallbackEnvelopes = fallbackCoarse.candidates;
        coarse = Object.freeze({
          ...fallbackCoarse.scan,
          opportunities: fallbackCoarse.candidates.map(
            (candidate) => candidate.exactProbeOpportunity,
          ),
        });
        recordEnumeration(
          coarse.opportunities, coarse.coarseEnumeration, coarse.selection.selectedCount,
        );
        console.log(
          `[searcher/blockscan-nminus1] ${JSON.stringify({
            block: blockNumber,
            status: "coarse-enumerated",
            simRejected: enumerationSimRejected,
            pricingMode: fallbackCoarse.pricingMode,
            coarseSourceBlock: fallbackCoarse.coarseSourceBlock,
            coarseSourceBlockHash: fallbackCoarse.coarseSourceBlockHash,
            exactSourceBlock: fallbackCoarse.requiredExactSourceBlock,
            exactSourceBlockHash: fallbackCoarse.requiredExactSourceBlockHash,
            candidates: fallbackCoarse.candidates.length,
            rejectedRouteCount: fallbackCoarse.rejectedRouteCount,
            scanOutcome: fallbackCoarse.scan.outcome,
            admissionSpreadBps:
              blockScanCfg.exactAdmissionSpreadBps ??
              blockScanCfg.minSpreadBps,
            minCapitalFraction:
              blockScanCfg.minCapitalFraction ?? 0,
            capitalRejected:
              fallbackCoarse.scan.debug?.capitalRejected ?? 0,
            naturallyEnumeratedRoutes:
              fallbackCoarse.scan.selection.enumeratedCount,
            admittedRoutes:
              fallbackCoarse.scan.selection.admittedCount,
            selectedRoutes: fallbackCoarse.scan.selection.selectedCount,
            scanBudgetMs: blockScanCfg.budgetMs,
            scanTimingMs: fallbackCoarse.scanTimingMs,
            atomicValidationTimingMs:
              fallbackCoarse.atomicValidationTimingMs,
            wrapperTimingMs: fallbackCoarse.wrapperTimingMs,
            recallMode: fallbackCoarse.recallMode,
            fullCoverage: fallbackCoarse.fullCoverage,
            degradedRecallReasons: fallbackCoarse.degradedRecallReasons,
            graphCompleteThrough: blockNumber,
            graphLagBlocks: 0,
            stateReadyHeadAgeMs: Math.max(
              0,
              Date.now() - passStartedAtMs,
            ),
            exactContextTiming: null,
          })}`,
        );
        finishStage("enumeration");
        enumerationFinished = true;
        timing.enumerationMs = stageBoundaries.enumeration.stage_ms;
        scannedPairs = coarse.scannedPairs;
        candidates = coarse.opportunities.length;
        if (
          candidates > 0 &&
          Date.now() >=
            passDeadlineAtMs - Math.max(1, this.deps.solveReserveMs)
        ) {
          outcome = "budget_exceeded";
          skippedReason = "nminus1_exact_reserve_exhausted";
          console.log(
            `[searcher/blockscan-nminus1] ${JSON.stringify({
              block: blockNumber,
              status: "exact-deferred-stale-head",
              reason: skippedReason,
              candidates,
              headAgeMs: Math.max(0, Date.now() - passStartedAtMs),
              exactReserveMs: Math.max(1, this.deps.solveReserveMs),
            })}`,
          );
          return;
        }
        const requiresExact = nMinusOneProducerGate.afterEnumeration(
          coarse.opportunities.length,
        );
        if (!requiresExact) {
          // Zero candidates cannot consume funding or execution state.
          return;
        }
        exactFundingTokens = blockScanCandidateFundingTokens(
          coarse.opportunities,
        );
        /*
         * Exact probes are current-N view reads against reth; they do not
         * need the Anvil execution context. Keep the Anvil re-fork (the
         * dominant 10-13s fixed cost) out of the pre-probe critical path and
         * prepare funding/CAS only after refinement, right before the solver
         * actually admits a route.
         */
        runtimeSourceBlock = graphView.sourceBlock;
        exactSourceBlockHash = graphView.sourceBlockHash;
      }
      if (auditOpportunities) {
        for (let index = 0; index < coarse.opportunities.length; index++) {
          const opportunity = coarse.opportunities[index]!;
          auditOpportunities.set(
            blindOpportunityEvidenceKey(opportunity),
            blindOpportunityEvidence(opportunity, index + 1),
          );
        }
      }
      if (!enumerationFinished) {
        finishStage("enumeration");
        enumerationFinished = true;
        timing.enumerationMs = stageBoundaries.enumeration.stage_ms;
      }
      sealAuditBoundary("enumeration_done", "enumeration");
      scannedPairs = coarse.scannedPairs;
      candidates = coarse.opportunities.length;
      diagnostic?.onEnumeration(coarse);
      if (diagnostic?.through === "enumerate") return;
      if (Date.now() >= passDeadlineAtMs) {
        outcome = "budget_exceeded";
        skippedReason = "scanner_deadline";
        return;
      }

      const exactRefineEnabled = this.deps.exactRefineEnabled ?? true;
      const refinementReserveMs = exactRefineEnabled
        ? Math.min(
            Math.max(0, this.deps.solveReserveMs),
            Math.max(1, Math.floor((passDeadlineAtMs - Date.now()) / 3)),
          )
        : 0;
      const refineDeadline = exactRefineEnabled
        ? resolveExactRefineDeadline({
            nowMs: Date.now(),
            passDeadlineAtMs,
            refinementReserveMs,
            ...(this.deps.exactRefineHardBudgetMs === undefined
              ? {}
              : { hardBudgetMs: this.deps.exactRefineHardBudgetMs }),
          })
        : passDeadlineAtMs;
      if (exactRefineEnabled && !exactRefineStarted) {
        beginStage("exact_refine");
      }
      /* Exact scope is the complete edge closure emitted by coarse
       * enumeration. Touched state is a refresh input only and cannot remove
       * a clean closing leg from exact. */
      /*
       * Exact probes read current-N view state only. Batch them directly to
       * local reth (source-hash pinned) instead of serializing every quote
       * through one Anvil fork; Anvil stays reserved for solver/final-sim.
       */
      if (exactSourceBlockHash === null) {
        throw new Error("exact quote source hash is unavailable");
      }
      if (runtimeSourceBlock === null) {
        throw new Error("strict exact source block is unavailable");
      }
      if (this.deps.strictSession === undefined) {
        throw new Error("block-scan requires a strict current-source session");
      }
      // Bind the snapshot actually selected by this pass, never a concurrently
      // advancing latest publication. N-1 coarse/current-N exact deliberately
      // uses the current graph's generation when the selected pricing pin differs.
      const producerSnapshot = amountPricingSnapshot;
      const exactSource = producerSnapshot !== null &&
          producerSnapshot.sourceBlock === runtimeSourceBlock &&
          producerSnapshot.sourceBlockHash?.toLowerCase() ===
            exactSourceBlockHash?.toLowerCase()
        ? Object.freeze({
            number: producerSnapshot.sourceBlock,
            hash: producerSnapshot.sourceBlockHash,
            generation: producerSnapshot.generation,
          })
        : Object.freeze({
            number: runtimeSourceBlock,
            hash: exactSourceBlockHash,
            generation: exactSourceGeneration ?? generation,
          });
      console.log(
        "[exact-source] producer=" +
          (producerSnapshot === null
            ? "none"
            : producerSnapshot.sourceBlock + ":" + producerSnapshot.generation) +
          " runtime=" + runtimeSourceBlock +
          " hash=" + (exactSourceBlockHash ?? "null").slice(0, 10) +
          " -> source=" + exactSource.number + ":" +
          exactSource.generation,
      );
      let probeAmountsByOpportunity = this.deps.amountReference?.prepare({
        pricing: amountPricingSnapshot,
        opportunities: coarse.opportunities,
      });
      if(probeAmountsByOpportunity && historicalStartTrialAmounts?.size &&
          amountPricingSnapshot?.sourceBlock===exactSource.number && amountPricingSnapshot.generation===exactSource.generation &&
          amountPricingSnapshot.sourceBlockHash.toLowerCase()===exactSource.hash.toLowerCase()){
        const amounts=new Map(probeAmountsByOpportunity);
        for(const o of coarse.opportunities){
          const edge=o.seedEdges[0];if(!edge||edge.tokenIn.toLowerCase()!==o.flashToken.toLowerCase())continue;
          const input=historicalStartTrialAmounts.get(blockScanEdgeKey(edge));
          if(input && input===o.searchSeed.searchCenter && input<=o.searchSeed.maxInput)amounts.set(o,input);
        }
        probeAmountsByOpportunity=amounts;
      }
      console.log(`[searcher/blockscan-amount-reference] ${JSON.stringify({
        block: blockNumber, sourceBlock: exactSource.number,
        enumerationSpreadBps: blockScanCfg.minSpreadBps,
        candidates: coarse.opportunities.length,
        reference: "effective-first-edge",
        referenceSourceBlock: amountPricingSnapshot?.sourceBlock ?? null,
        effectiveReferences: probeAmountsByOpportunity?.size ?? 0,
        missingReferences: coarse.opportunities.length - (probeAmountsByOpportunity?.size ?? 0),
      })}`);
      // Recheck before the downstream cap: in-flight work may have recorded a
      // revert since enumeration. Earlier reverts were excluded before its cap.
      // New simulations still respect this pass's candidate and time budgets.
      const rawCandidateOpportunities = coarse.opportunities.filter(opportunity => {
        if (!this.deps.isRouteSimRejected?.(opportunity)) return true;
        const reason = "sim_revert_seen_this_live";
        const routeId = this.deps.formatRouteKey(opportunity);
        const targetBlock = blockNumber + (this.deps.historicalExecutionMode === "source-block" ? 0 : 1);
        const evidenceKey = blindOpportunityEvidenceKey(opportunity);
        const evidence = auditOpportunities?.get(evidenceKey);
        if (evidence) auditOpportunities!.set(evidenceKey, {
          ...evidence, ev: { executionStatus: "not_run", decision: "reject", reason },
        });
        emitEvent({
          type: "pipeline_dropped",
          opportunity_id: makeBlockScanOpportunityId({
            sourceBlock: blockNumber, cycleId: opportunity.cycleId,
            startToken: opportunity.flashToken,
            seedPools: opportunity.seedEdges.map(edge => edge.target),
          }),
          route_id: routeId, source_block: blockNumber, target_block: targetBlock,
          opportunity_kind: "block-scan-arb", cycle_id: opportunity.cycleId,
          cycle_fingerprint: opportunity.cycleFingerprint, strategy_view_used: "blockscan",
          stage: "planner_solver", reason, plans: 0,
        });
        return false;
      });
      const minNextBaseFee = sourceHeader ? nextBlockBaseFee(sourceHeader) : null;
      const minSubGasFloorWei = minNextBaseFee !== null && minNextBaseFee > 0n
        ? minNextBaseFee * 120_000n
        : 0n;
      const effectiveMidsForFilter = amountPricingSnapshot?.effectiveMids;
      let untouchedSubGasSkipped = 0;
      const candidateOpportunities: BlockScanOpportunity[] = (() => {
        if (
          this.deps.blind.enabled ||
          useNMinusOneFallback ||
          replayPricing ||
          !effectiveMidsForFilter?.complete ||
          minSubGasFloorWei <= 0n ||
          process.env.SEARCHER_BLOCKSCAN_SKIP_UNTOUCHED_SUB_GAS === "0"
        ) {
          return rawCandidateOpportunities;
        }
        // Keep enumeration rank when admitting the Solver's top candidates.
        const eligible: BlockScanOpportunity[] = [];
        let bestUntouchedSubGas: { opp: BlockScanOpportunity; gross: bigint; rank: number } | null = null;
        for (const opp of rawCandidateOpportunities) {
          const anchor = routeLatestQuoteAnchor(effectiveMidsForFilter, opp.seedEdges);
          if (anchor === null || anchor.number >= exactSource.number) {
            eligible.push(opp);
            continue;
          }
          const routeId = this.deps.formatRouteKey(opp);
          const cached = this.untouchedSubGasRoutes.get(routeId);
          const cachedGasFloor = cached === undefined
            ? 0n
            : cached.measuredGasUsed + (
                minimumPaymentGasOverhead(this.deps.bribePaymentMode, opp.flashToken)
              );
          if (
            cached !== undefined &&
            cached.maxQuotedBlock === anchor.number &&
            cached.maxQuotedHash === anchor.hash &&
            minNextBaseFee !== null &&
            cached.peakGrossWeth <= cachedGasFloor * minNextBaseFee
          ) {
            if (cached.peakGrossWeth > 0n && this.deps.profitMode !== "positive-ev") {
              if (bestUntouchedSubGas === null || cached.peakGrossWeth > bestUntouchedSubGas.gross) {
                if (bestUntouchedSubGas !== null) untouchedSubGasSkipped++;
                bestUntouchedSubGas = { opp, gross: cached.peakGrossWeth, rank: eligible.length };
              } else {
                untouchedSubGasSkipped++;
              }
            } else {
              untouchedSubGasSkipped++;
            }
            continue;
          }
          eligible.push(opp);
        }
        if (bestUntouchedSubGas !== null) {
          eligible.splice(bestUntouchedSubGas.rank, 0, bestUntouchedSubGas.opp);
        }
        return eligible;
      })();
      console.log(`[searcher/blockscan-candidate-filter] ${JSON.stringify({
        block: blockNumber, coarseCandidates: coarse.opportunities.length,
        enumerationSimRejected,
        simRejected: enumerationSimRejected + coarse.opportunities.length - rawCandidateOpportunities.length,
        untouchedSubGasSkipped,
        eligibleCandidates: candidateOpportunities.length, maxCandidates: blockScanCfg.maxCandidates,
      })}`);
      let preselectedExactOpportunities: readonly BlockScanOpportunity[] | null = null;
      if (!exactRefineEnabled) {
        const prepared =
          prepareBlockScanCandidatesWithoutExactRefinement(
            candidateOpportunities,
            blockScanCfg.maxCandidates,
            {
              probeAmountsByOpportunity,
              admissionSpreadBps:
                blockScanCfg.exactAdmissionSpreadBps ??
                blockScanCfg.minSpreadBps,
              concurrency: this.deps.exactConcurrency,
            },
          );
        candidates = prepared.opportunities.length;
        console.log(
          `[searcher/blockscan-exact-refine-skip] ${JSON.stringify({
            block: blockNumber,
            enabled: false,
            amountSource: prepared.disabled.amountSource,
            coarseCandidates: coarse.opportunities.length,
            selected: prepared.disabled.selected,
            rejectedMissing: prepared.disabled.rejectedMissing,
            rejectedOverCap: prepared.disabled.rejectedOverCap,
            rejectedAdmission: prepared.disabled.rejectedAdmission,
            eligibleNotSelected: prepared.disabled.eligibleNotSelected,
            maxCandidates: blockScanCfg.maxCandidates,
            sourceBlock: exactSource.number,
            sourceBlockHash: exactSource.hash,
          })}`,
        );
        preselectedExactOpportunities = prepared.opportunities;
      }
      const sessionOpportunities = exactRefineEnabled
        ? coarse.opportunities
        : preselectedExactOpportunities!;
      const requiredEdgeIds = requiredCanonicalEdgeIds(sessionOpportunities);
      // The exact/solver session only needs Funding authority for the
      // surviving candidate start tokens. Passing this bounded set avoids
      // materializing routes for unselected coarse rings when exactRefine is off.
      exactFundingTokens = blockScanCandidateFundingTokens(
        sessionOpportunities,
      );
      /*
       * Exact rides the shared source-pinned transport scheduler. Its physical
       * slots are independent from logical candidate fan-out, while the
       * scheduler permanently reserves producer capacity and drains producer
       * lanes first. Exact may therefore use all configured residual slots
       * without a second producer-lag throttle serializing its batches.
       */
      const exactTransportScheduler: Pick<
        RethTransportScheduler,
        "run"
      > | undefined = this.deps.rethTransportScheduler
        ? Object.freeze({
            run: async <T>(
              lane: RethTransportLane,
              signal: AbortSignal,
              work: (lease: RethTransportLease) => Promise<T>,
            ): Promise<T> => {
              return this.deps.rethTransportScheduler!.run(
                lane,
                signal,
                work,
              );
            },
          })
        : undefined;
      const exactFactoryInput: ExactQuoteStateFactoryInput = {
        sourceBlockHash: exactSourceBlockHash,
        signal: passSignal,
        deadlineAtMs: transportDeadlineAtMs(passDeadlineAtMs),
        maxBatchSize: this.deps.exactRpcBatchSize ?? 64,
        maxConcurrentBatches:
          this.deps.exactRpcBatchConcurrency ?? 16,
        transportScheduler: exactTransportScheduler,
      };
      exactQuoteState = this.deps.exactQuoteStateFactory
        ? this.deps.exactQuoteStateFactory(exactFactoryInput)
        : new PinnedRethQuoteBackend(
            this.deps.rpcUrl,
            exactSourceBlockHash,
            {
              signal: passSignal,
              deadlineAtMs: exactFactoryInput.deadlineAtMs,
              onSourceUnavailable: (error) => passController.abort(error),
              onRpcThrottle: (error) => this.observeRpcThrottle(blockNumber, error, passController),
              maxBatchSize: exactFactoryInput.maxBatchSize,
              retryRpcThrottle: true,
              maxConcurrentBatches:
                exactFactoryInput.maxConcurrentBatches,
              transportScheduler: exactTransportScheduler,
            },
          );
      if (exactQuoteState === null) {
        throw new Error("exact quote state not initialized");
      }
      /*
       * Exact must re-issue source-bound route handles instead of refreshing
       * the producer's pricing session.  The pass-scoped quote backend is
       * created first so every exact eth_call issued by this session uses the
       * same source-pinned batch transport; the producer session remains the
       * only pricing authority. Funding and ordinary Exact can reuse successful
       * bytes from that producer transport (same upstream/chain), never a prior
       * block or a different generation. Current Exact still issues authority.
       */
      if (sourcePricingCalls !== null && (
        sourcePricingCalls.source.number !== exactSource.number ||
        sourcePricingCalls.source.hash.toLowerCase() !== exactSource.hash.toLowerCase() ||
        sourcePricingCalls.source.generation !== exactSource.generation
      )) {
        throw new Error("exact Funding source differs from the pass pricing source");
      }
      const strictSession = await this.deps.strictSession({
        purpose: "exact-execution",
        source: exactSource,
        simulationTransport: simulationWork.transportFor(exactSource, {
          signal: passSignal, deadlineAtMs: transportDeadlineAtMs(runtimeDeadlineAtMs),
        }),
        control: Object.freeze({
          deadlineAtMs: exactRefineEnabled ? refineDeadline : passDeadlineAtMs,
          signal: passSignal,
        }),
        fundingAssets: exactFundingTokens,
        exactCallBackend: exactQuoteState,
        ...(sourcePricingCalls === null
          ? {}
          : { pricingCallCache: sourcePricingCalls.backend }),
        requiredEdgeIds,
      });
      const runtimeEvidence = strictSession
        .runtimeEvidenceFromPendingExecution(executionEvidence);
      const exactQuoteStateRef: StateBackend = exactQuoteState;
      const onRefinementDiagnostic =
        routeTelemetryPass !== null || this.deps.blind.enabled
          ? (diagnostic: BlockScanProbeDiagnostic) => {
              const opportunity = candidateOpportunities[diagnostic.index];
              if (!opportunity) return;
              recordExact(opportunity, {
                ...diagnostic, index: coarse.opportunities.indexOf(opportunity),
              });
              if (!this.deps.blind.enabled) return;
              const key = blindOpportunityEvidenceKey(opportunity);
              const evidence = auditOpportunities?.get(key);
              if (!evidence) return;
              auditOpportunities!.set(key, {
                ...evidence,
                refined: diagnostic.status === "positive",
                ev: diagnostic.status === "positive"
                  ? evidence.ev
                  : {
                      executionStatus: "not_run",
                      decision: "reject",
                      reason: `exact_refine_${diagnostic.status}`,
                    },
              });
            }
          : undefined;
      let exactOpportunities: readonly BlockScanOpportunity[] | null;
      if (exactRefineEnabled) {
        const refinement = await refineBlockScanCandidates(
          exactQuoteStateRef,
          candidateOpportunities,
          blockScanCfg.maxCandidates,
          refineDeadline,
          blockScanCfg.pricedTokens,
          onRefinementDiagnostic,
          this.deps.exactConcurrency,
          {
            probeAmountsByOpportunity,
            executor: this.deps.executorAddress,
            strictSession,
            runtimeEvidence,
            signal: passSignal,
            admissionSpreadBps:
              blockScanCfg.exactAdmissionSpreadBps ??
              blockScanCfg.minSpreadBps,
            minCapitalFraction:
              blockScanCfg.minCapitalFraction ?? 0,
            probeTimeoutMs: this.deps.exactProbeTimeoutMs,
            deferProbeTimingLog: routeTelemetryPass !== null,
          },
        );
        if (refinement.shadow) {
          console.log(
            `[searcher/blockscan-refine-shadow] ${JSON.stringify({
              block: blockNumber,
              exactNotAdmitted: refinement.shadow.notAdmitted.total,
              ...refinement.shadow,
            })}`,
          );
        }
        if (exactQuoteState instanceof PinnedRethQuoteBackend) {
          console.log(
            `[searcher/blockscan-exact-quote-stats] ${JSON.stringify({
              block: blockNumber,
              logicalConcurrency: this.deps.exactConcurrency,
              activeConcurrencyLimit: refinement.concurrencyLimit,
              peakConcurrentProbes: refinement.peakConcurrentProbes,
              ...exactQuoteState.stats(),
            })}`,
          );
        }
        finishStage(
          "exact_refine",
          refinement.deadlineHit ? "failed" : "ran",
        );
        timing.exactRefineMs = stageBoundaries.exact_refine.stage_ms;
        sealAuditBoundary("exact_refine_done", "exact_refine");
        candidates = refinement.opportunities.length;
        if (refinement.deadlineHit || Date.now() >= passDeadlineAtMs) {
          outcome = "budget_exceeded";
          skippedReason = refinement.deadlineHit
            ? "exact_refinement_deadline"
            : "post_refinement_deadline";
          exactOpportunities = null;
        } else {
          exactOpportunities = fallbackEnvelopes
            ? promoteNMinusOneExactCandidates(
                fallbackEnvelopes,
                refinement.opportunities,
              )
            : refinement.opportunities;
        }
      } else {
        exactOpportunities = preselectedExactOpportunities;
      }
      if (exactOpportunities === null) return;
      if (!exactRefineEnabled) {
        if (passSignal.aborted) throw passSignal.reason;
        if (Date.now() >= passDeadlineAtMs) {
          outcome = "budget_exceeded";
          skippedReason = "post_refinement_deadline";
          return;
        }
      }

      beginStage("planner_solver");
      if (sizingBudgetMs !== undefined) {
        passSignal.throwIfAborted();
        passDeadlineAtMs = Date.now() + sizingBudgetMs;
        armDiagnosticDeadline();
      }
      try { diagnostic?.onSizingStart?.(); }
      catch { /* Diagnostics cannot alter the live stage. */ }
      if ((useNMinusOneFallback || replayPricing) && exactOpportunities.length > 0) {
        if (passSignal.aborted) throw passSignal.reason;
        /*
         * Deferred exact context: probes have already finished. Now prepare
         * funding + canonical CAS for the surviving routes only; Anvil worker
         * forks remain lazy until the solver actually starts on a worker.
         */
        const exactContext: CurrentNExactExecutionContextResult =
          await currentRuntimeCoordinator
            .prepareCurrentNExactExecutionContext({
              graph: graphView,
              simulationTransport: simulationWork.transportFor({ number: graphView.sourceBlock,
                hash: graphView.sourceBlockHash, generation: graphView.generation },
                { signal: passSignal, deadlineAtMs: sizingBudgetMs === undefined ? runtimeDeadlineAtMs : passDeadlineAtMs }),
              fundingTokens: exactFundingTokens,
              deadlineAtMs: sizingBudgetMs === undefined ? runtimeDeadlineAtMs : passDeadlineAtMs,
              preparationSettleDeadlineAtMs: sizingBudgetMs === undefined ? preparationSettleDeadlineAtMs : passDeadlineAtMs,
              signal: passSignal,
              requiredEdgeIds,
            });
        if (exactContext.status === "incomplete") {
          finishStage("planner_solver", "failed");
          outcome = Date.now() >= passDeadlineAtMs
            ? "budget_exceeded"
            : "stale_state";
          skippedReason = exactContext.issues[0]?.message ??
            "current-N exact execution context incomplete";
          console.log(
            `[searcher/blockscan-nminus1] ${JSON.stringify({
              block: blockNumber,
              status: "exact-context-incomplete",
              reason: skippedReason,
              timing: exactContext.timing,
              requestedFundingTokens: exactFundingTokens.length,
              funding: exactContext.fundingCoverage,
              causes: summarizeBlockScanIssueCauses(exactContext.issues),
            })}`,
          );
          return;
        }
        assertExactContextMatchesGraph(exactContext.context, graphView);
        runtimeSourceBlock = exactContext.context.sourceBlock;
        exactSourceBlockHash = exactContext.context.sourceBlockHash;
        blockScanPlanner.setFlashLiquidity(exactContext.context.funding);
        console.log(
          `[searcher/blockscan-nminus1-exact-join] ${JSON.stringify({
            block: blockNumber,
            sourceBlock: exactContext.context.sourceBlock,
            sourceBlockHash: exactContext.context.sourceBlockHash,
            graphId: exactContext.context.graph.id,
            status: exactContext.status,
            timing: exactContext.timing,
            requestedFundingTokens: exactFundingTokens.length,
            funding: exactContext.fundingCoverage,
          })}`,
        );
      }
      const planned: PlannedBlockScanSolve[] = [];
      const plannerFamilyBudget = new BlockScanFamilyStageBudget();
      const plannerQueue = exactOpportunities;
      const plannerStartedAt = performance.now();
      for (const opp of plannerQueue) {
        if (planned.length >= blockScanCfg.maxCandidates) break;
        if (plannerFamilyBudget.blocks(opp.seedEdges)) continue;
        if (passSignal.aborted || Date.now() >= passDeadlineAtMs) {
          if (passSignal.aborted) throw passSignal.reason;
          outcome = "budget_exceeded";
          skippedReason = "planner_deadline";
          break;
        }
        const ring = this.deps.formatRing(opp);
        const protoRing = opp.seedEdges.some(
          (edge) => edge.slotKind === "protocol",
        );
        try {
          blockScanPlanner.setGraph(opp.seedEdges);
          recordPlanner(opp);
          const plans = await blockScanPlanner.planBlockScanFromSeedEdges(
            opp,
            [FLASH_LEND_SWAP_REPAY, FLASH_SWAP_REPAY],
          );
          plannerFamilyBudget.recordSuccess(opp.seedEdges);
          if (plans[0]) {
            planned.push({
              opp,
              ring,
              protoRing,
              plan: plans[0],
              planCount: plans.length,
            });
            const evidence = auditOpportunities?.get(
              blindOpportunityEvidenceKey(opp),
            );
            if (evidence) {
              auditOpportunities!.set(blindOpportunityEvidenceKey(opp), {
                ...evidence,
                planCount: plans.length,
              });
            }
          } else {
            const evidence = auditOpportunities?.get(
              blindOpportunityEvidenceKey(opp),
            );
            if (evidence) {
              auditOpportunities!.set(blindOpportunityEvidenceKey(opp), {
                ...evidence,
                ev: {
                  executionStatus: "not_run",
                  decision: "reject",
                  reason: "no_plans",
                },
              });
            }
          }
        } catch (error) {
          plannerFamilyBudget.recordFailure(opp.seedEdges, error);
          const evidence = auditOpportunities?.get(
            blindOpportunityEvidenceKey(opp),
          );
          if (evidence) {
            auditOpportunities!.set(blindOpportunityEvidenceKey(opp), {
              ...evidence,
              ev: {
                executionStatus: "not_run",
                decision: "reject",
                reason: `planner_error:${blockScanErrorMessage(error)}`,
              },
            });
          }
          console.log(
            `[searcher/blockscan-family] block=${blockNumber} planner_failed ` +
              `ring=${ring} error=${blockScanErrorMessage(error)}`,
          );
        }
      }
      plannerBuildMs = Math.max(0, performance.now() - plannerStartedAt);
      plannedCount = planned.length;

      const solverFamilyBudget = new BlockScanFamilyStageBudget();
      const solverQueue = planned.map((item, index) => ({ item, index }));
      // Use the already-published reference view only for cross-token queue
      // priority. Exact execution and final EV retain their original sources.
      const profitReferences = amountPricingSnapshot === null ? new Map() : effectiveEthPricing(
        amountPricingSnapshot, blockScanCfg.ethSignalPairsPerToken, blockScanCfg.allowRepeatedPools,
      ).view.referenceEthPerRaw;
      // Freeze the pass's existing price publication. Later producer deltas
      // cannot change the value used by an in-flight final simulation/EV.
      const profitTokenValuation = createScannedProfitTokenValuation(amountPricingSnapshot, exactSource);
      let solvePipelineSignal = passSignal;
      let preferredSubmissionSeen = false;
      let bestBlockGrossWeth = 0n;
      const finalSimulationPlanCommitments = new WeakMap<ResolvedPlan, string>();
      const finalSimulationPlanIdentity = createBotVmFinalSimulationPlanIdentity({
        executor: this.deps.executorAddress,
        v4DynamicOpcodes: this.deps.v4DynamicOpcodes,
        expectedSha256: (plan) => {
          const commitment = finalSimulationPlanCommitments.get(plan);
          if (commitment === undefined) {
            throw new Error("resolved plan has no sealed Step 4 execution commitment");
          }
          return commitment;
        },
      });
      type QuotedBlockScanPlan = {
        index: number;
        candidateIndex: number;
        quoteGrossProfitWeth: bigint | null;
        quoteNetProfitWeth: bigint | null;
        item: PlannedBlockScanSolve;
        resolved: ResolvedPlan;
      };
      const quoteOnlyProbe: SolverProbe = Object.freeze({
        executor: this.deps.executorAddress,
        async simulate() {
          throw new Error(
            "quote-only block-scan solver must not invoke phase-2 simulation",
          );
        },
      });
      const solverTopKAfterP = this.deps.solverTopKAfterP ?? 32;
      const useSeedWaveBarrier =
        Boolean(this.deps.amountSelectorFactory) &&
        !this.deps.blind.enabled &&
        solverTopKAfterP > 0 &&
        solverQueue.length > solverTopKAfterP;
      // When the Wave-1 barrier is active, allocate one lightweight solver
      // closure per queued route so P-passed workers cannot starve later indices;
      // `limitAmountTrials` continues to bound physical RPC concurrency.
      solverQuoteWorkers = useSeedWaveBarrier
        ? solverQueue.length
        : Math.min(
            solverQueue.length,
            Math.max(1, Math.floor(this.deps.solverQuoteConcurrency)),
          );
      const seedWaveBarrier = useSeedWaveBarrier
        ? new BlockScanSeedWaveBarrier({
            expectedCount: solverQueue.length,
            topK: solverTopKAfterP,
            parallelUpperCoarse: true,
            fastTrackTier1: true,
            flushWaitMs: Math.max(
              50,
              Math.min(1_200, Math.floor((passDeadlineAtMs - Date.now()) * 0.45)),
            ),
            signal: passSignal,
          })
        : null;
      const estimateQuoteGasWei = (plan: ResolvedPlan): bigint | null => {
        if (minNextBaseFee === null || minNextBaseFee <= 0n) return null;
        const reusedSim = selectedBlockScanAmountSimulation(plan);
        const gasUnits = reusedSim?.success && reusedSim.gasUsed > 120_000n
          ? minPostRefundGasUnits(reusedSim.gasUsed)
          : 220_000n;
        const sweepGas = minimumPaymentGasOverhead(this.deps.bribePaymentMode, plan.profitToken);
        return (gasUnits + sweepGas) * minNextBaseFee;
      };
      const computeQuoteNetProfitWeth = (
        plan: ResolvedPlan,
        grossWeth: bigint | null,
      ): bigint | null => {
        if (grossWeth === null) return null;
        const estGasWei = estimateQuoteGasWei(plan);
        return estGasWei !== null ? grossWeth - estGasWei : grossWeth;
      };
      const quoteSolvers = Array.from(
        { length: solverQuoteWorkers },
        (_, workerIndex) => this.deps.amountSelectorFactory
          ? this.deps.amountSelectorFactory({ source: exactSource, workerIndex, effectiveMids: amountPricingSnapshot?.effectiveMids,
              graphEdges: amountPricingSnapshot?.graph.edges,
              simulate: (plan, control) => simulateAmount(plan, control),
              ...(directFinalSimulation?.simulateBatch
                ? { simulateBatch: (plans, control) => simulateAmountBatch(plans, control) }
                : {}) })
          : new AnvilSolver(),
      );
      const ensureExecutionWorkerForked = async (
        worker: BlockScanExecutionWorker,
        signal: AbortSignal,
      ): Promise<void> => {
        if (runtimeSourceBlock === null || exactSourceBlockHash === null) {
          throw new Error(
            "execution worker fork missing exact source pin",
          );
        }
        let preparation = backgroundFinalSimForks.get(worker);
        if (preparation === undefined) {
          const sourceBlock = runtimeSourceBlock;
          const sourceBlockHash = exactSourceBlockHash;
          preparation = startBlockScanBackgroundFork({
            // A prepared fork belongs to this source pass, not to whichever
            // amount search first leased it. Each lease owns its wait/retire.
            signal: passSignal,
            prepare: (preparationSignal) => forkExecutionWorker(
              worker,
              allExecutionWorkers.indexOf(worker),
              {
                sourceBlock,
                sourceBlockHash,
                deadlineAtMs: passDeadlineAtMs,
                signal: preparationSignal,
              },
            ),
            stopAndWait: () => worker.state.stopAndWait(),
          });
          // Lazy N-1 preparations share source-N's cancellation/drain owner.
          backgroundFinalSimForks.set(worker, preparation);
        }
        await preparation.wait(signal, passDeadlineAtMs);
      };
      // Stateless calls may run in parallel; stateful trials exclusively lease
      // the existing pre-final workers. Final simulation keeps its own slots.
      const amountWorkers = [...blockScanExecutionWorkers];
      const limitAmountTrials = createTrialLimiter(directFinalSimulation
        ? Math.max(1, Math.floor(this.deps.solverQuoteConcurrency)) : amountWorkers.length);
      const simulateAmountBatch = (plans: readonly ResolvedPlan[], control: TrialControl): Promise<readonly SimulationResult[]> => {
        if (plans.length === 0) return Promise.resolve([]);
        if (plans.length === 1 || !directFinalSimulation?.simulateBatch) {
          return Promise.all(plans.map((p) => simulateAmount(p, control)));
        }
        const queuedAt = performance.now();
        return limitAmountTrials(control, async () => {
          try { control.onSimulationTiming?.({ phase: "simulation-queue", wallMs: performance.now() - queuedAt }); } catch { /* diagnostics */ }
          control.signal.throwIfAborted();
          if (this.deps.isShuttingDown()) throw new Error("block-scan shutdown");
          return directFinalSimulation.simulateBatch!(plans, {
            source: exactSource,
            header: requireFinalSimulationHeader(sourceHeader),
            ...control,
            captureAmountEvidence: true,
          });
        });
      };
      const simulateAmount = (plan: ResolvedPlan, control: TrialControl): Promise<SimulationResult> => {
        const queuedAt = performance.now();
        return limitAmountTrials(control, async () => {
          try { control.onSimulationTiming?.({ phase: "simulation-queue", wallMs: performance.now() - queuedAt }); } catch { /* diagnostics */ }
          control.signal.throwIfAborted();
          if (this.deps.isShuttingDown()) throw new Error("block-scan shutdown");
          if (directFinalSimulation) {
            // This capability is stateless: each request starts at the same
            // source. Do not create a different backend/environment for sizing.
            return directFinalSimulation.simulate(plan, {
              source: exactSource, header: requireFinalSimulationHeader(sourceHeader), ...control, captureAmountEvidence: true,
            });
          }
          const worker = amountWorkers.pop();
          if (!worker) throw new Error("missing isolated amount simulation worker");
          let retired = false;
          const retire = () => {
            retired = true;
            backgroundFinalSimForks.get(worker)?.cancel(control.signal.reason);
            worker.state.stop();
          };
          control.signal.addEventListener("abort", retire, { once: true });
          try {
            if (control.signal.aborted) { retire(); control.signal.throwIfAborted(); }
            await ensureExecutionWorkerForked(worker, control.signal);
            const result = await worker.simulator.simulate(plan, control.signal);
            control.signal.throwIfAborted();
            if (result.failure) retire();
            return result;
          } catch (error) {
            retire();
            throw error;
          } finally {
            control.signal.removeEventListener("abort", retire);
            // Never return a fork slot while an interrupted request can still
            // mutate it. The awaited simulate has settled before this cleanup.
            if (retired) {
              await backgroundFinalSimForks.get(worker)?.close(control.signal.reason);
              await worker.state.stopAndWait();
              backgroundFinalSimForks.delete(worker);
            }
            amountWorkers.push(worker);
          }
        });
      };
      let refinedRoutesCount = 0;
      let bestBlockSurplusWeth = 0n;
      const dualTrackEarlySubmit =
        (this.deps.earlyCoarseSubmit ?? true) &&
        !this.deps.blind.enabled &&
        this.deps.historicalExecutionMode !== "source-block" &&
        Boolean(this.deps.amountSelectorFactory) &&
        diagnostic?.through !== "solver";
      let bestEarlySurplusWeth = 0n;
      const earlySubmissionsByPlan = new Map<ResolvedPlan, Promise<BlockScanAtomicResult>>();
      const pendingEarlySubmissions: Array<{
        readonly quoted: QuotedBlockScanPlan;
        readonly promise: Promise<BlockScanAtomicResult>;
        consumed: boolean;
      }> = [];
      const launchEarlyCoarseSubmission = (
        index: number,
        item: PlannedBlockScanSolve,
        winnerPlan: ResolvedPlan,
        wethGross: bigint,
        signal: AbortSignal,
      ): void => {
        if (winnerPlan.netProfit <= 0n || earlySubmissionsByPlan.has(winnerPlan)) return;
        const planBytes = finalSimulationPlanIdentity.bytesHex(winnerPlan);
        if (
          historicalRankingEdgeIds?.size &&
          [...item.plan.tokenPath.edges, ...item.opp.seedEdges].some((edge) =>
            historicalRankingEdgeIds!.has(blockScanEdgeKey(edge)),
          ) &&
          !matchesHistoricalAmountTrial(winnerPlan, exactSource, planBytes)
        ) {
          return;
        }
        finalSimulationPlanCommitments.set(winnerPlan, blindProductionCalldataSha256(planBytes));
        const earlyQuoted: QuotedBlockScanPlan = {
          index,
          candidateIndex: 0,
          quoteGrossProfitWeth: wethGross,
          quoteNetProfitWeth: computeQuoteNetProfitWeth(winnerPlan, wethGross),
          item,
          resolved: winnerPlan,
        };
        const earlyPromise = this.deps.submitAtomic({
          profitTokenValuation,
          finalSimulationRuntime,
          sourceGeneration: generation,
          opp: item.opp,
          resolved: winnerPlan,
          sourceBlock: blockNumber,
          ring: item.ring,
          protoRing: item.protoRing,
          plans: item.planCount,
          passDeadlineAtMs,
          sourceBlockHash,
          signal: AbortSignal.any([signal, passSignal]),
          onFinalSimStart: (startedAtMs) => {
            if (
              firstFinalSimStartedAtMs === null ||
              startedAtMs < firstFinalSimStartedAtMs
            ) {
              firstFinalSimStartedAtMs = startedAtMs;
            }
          },
        });
        // Prevent Node unhandledRejection before end-of-pass drain if passSignal aborts early.
        void earlyPromise.catch(() => {});
        earlySubmissionsByPlan.set(winnerPlan, earlyPromise);
        pendingEarlySubmissions.push({
          quoted: earlyQuoted,
          promise: earlyPromise,
          consumed: false,
        });
      };
      const solvePlan = async (
        index: number,
        solver: Solver,
        signal: AbortSignal,
      ): Promise<readonly QuotedBlockScanPlan[]> => {
        solvePipelineSignal = signal;
        const completed: QuotedBlockScanPlan[] = [];
        let settledSeedWaveBarrier = false;
        const settleBarrierWithoutExpansion = () => {
          if (seedWaveBarrier && !settledSeedWaveBarrier) {
            settledSeedWaveBarrier = true;
            seedWaveBarrier.markSettledWithoutExpansion(index);
          }
        };
        try {
        if (this.deps.isShuttingDown()) throw new Error("block-scan shutdown");
        const { item } = solverQueue[index]!;
        if (solverFamilyBudget.blocks(item.opp.seedEdges)) {
          settleBarrierWithoutExpansion();
          return [];
        }
        // Read at worker dispatch: another route may have reverted while this
        // plan was queued. The late final-sim guard still owns in-flight races.
        if (this.deps.isRouteSimRejected?.(item.opp)) {
          settleBarrierWithoutExpansion();
          const reason = "sim_revert_seen_this_live";
          const routeId = this.deps.formatRouteKey(item.opp);
          const targetBlock = blockNumber + (this.deps.historicalExecutionMode === "source-block" ? 0 : 1);
          const evidenceKey = blindOpportunityEvidenceKey(item.opp);
          const evidence = auditOpportunities?.get(evidenceKey);
          if (evidence) {
            auditOpportunities!.set(evidenceKey, {
              ...evidence,
              ev: { executionStatus: "not_run", decision: "reject", reason },
            });
          }
          console.log(`[searcher/blockscan-solver-skip] ${JSON.stringify({
            block: blockNumber, sourceBlockHash, targetBlock, solverIndex: index,
            routeId, stage: "planner_solver", reason,
          })}`);
          emitEvent({
            type: "pipeline_dropped",
            opportunity_id: makeBlockScanOpportunityId({
              sourceBlock: blockNumber, cycleId: item.opp.cycleId,
              startToken: item.opp.flashToken,
              seedPools: item.opp.seedEdges.map(edge => edge.target),
            }),
            route_id: routeId, source_block: blockNumber, target_block: targetBlock,
            opportunity_kind: "block-scan-arb", cycle_id: item.opp.cycleId,
            cycle_fingerprint: item.opp.cycleFingerprint, strategy_view_used: "blockscan",
            stage: "planner_solver", reason, plans: item.planCount,
          });
          return [];
        }
        const solveStartedAtMs = Date.now();
        const solveStartedAt = performance.now();
        let solveOutcome = "failed";
        const solverTiming: SolverTiming = {
          quoteMs: 0,
          planBuildMs: 0,
          simMs: 0,
          amountPoints: 0,
          gssPoints: 0,
          hopExactCalls: 0,
        };
        try {
          let deferredCandidates: readonly ResolvedPlan[] = [];
          firstSolverStartedAtMs ??= Date.now();
          recordSolver(item.opp);
          solverPlans++;
          const solved = await solver.solve(
            item.plan,
            // Quotes remain source-pinned transaction construction. The live
            // selector ranks actual trial profit; final sim stays independent.
            exactQuoteStateRef,
            quoteOnlyProbe,
            {
              deadlineMs: Math.max(1, passDeadlineAtMs - Date.now()),
              deadlineAtMs: passDeadlineAtMs,
              deferPhase2Sim: true,
              finalSimTopN: this.deps.solverFinalSimTopN ?? 3,
              ...(seedWaveBarrier === null && this.deps.solverParallelCoarseGrid ? { parallelCoarseGrid: true } : {}),
              ...(seedWaveBarrier === null ? {} : {
                afterSeedSimTrial: async (seedPlan: ResolvedPlan) => {
                  if (settledSeedWaveBarrier) {
                    return { expandCoarse: true, parallelUpperCoarse: true };
                  }
                  settledSeedWaveBarrier = true;
                  const pRaw = item.opp.searchSeed.searchCenter > 0n
                    ? item.opp.searchSeed.searchCenter
                    : seedPlan.flashAmount;
                  const capRaw = item.plan.maxFlashAmount !== undefined && item.plan.maxFlashAmount > 0n
                    ? item.plan.maxFlashAmount
                    : pRaw;
                  const pWethConverted = blockScanGrossProfitWeth(item.opp.flashToken, pRaw, profitReferences);
                  const pWeth = pWethConverted ?? pRaw;
                  const capWeth = pWethConverted !== null
                    ? (blockScanGrossProfitWeth(item.opp.flashToken, capRaw, profitReferences) ?? capRaw)
                    : capRaw;
                  const grossWethConverted = blockScanGrossProfitWeth(
                    seedPlan.profitToken,
                    seedPlan.netProfit,
                    profitReferences,
                  );
                  const grossWeth = grossWethConverted ?? (
                    seedPlan.profitToken.toLowerCase() === item.opp.flashToken.toLowerCase() &&
                    pWethConverted === null
                      ? seedPlan.netProfit
                      : 0n
                  );
                  const estimatedGasWei = grossWethConverted !== null && pWethConverted !== null
                    ? estimateQuoteGasWei(seedPlan)
                    : null;
                  return seedWaveBarrier.waitForWave1Decision({
                    index,
                    candidateIndex: index,
                    pWeth,
                    capWeth,
                    grossWeth,
                    estimatedGasWei,
                  });
                },
              }),
              gridHalfWidth: this.deps.solverGridHalfWidth,
              blockScanAmountGrid: this.deps.solverAmountGrid,
              gssMaxTries: this.deps.solverGssMaxTries,
              ...(minNextBaseFee !== null && minNextBaseFee > 0n ? {
                shouldRefineSimWinner: (winnerPlan: ResolvedPlan) => {
                  const wethGross = blockScanGrossProfitWeth(
                    winnerPlan.profitToken,
                    winnerPlan.netProfit,
                    profitReferences,
                  );
                  if (wethGross === null) return this.deps.profitMode !== "positive-ev";
                  if (wethGross > bestBlockGrossWeth) bestBlockGrossWeth = wethGross;
                  const reusedSim = selectedBlockScanAmountSimulation(winnerPlan);
                  const gasUnits = reusedSim?.success && reusedSim.gasUsed > 120_000n
                    ? minPostRefundGasUnits(reusedSim.gasUsed)
                    : 220_000n;
                  const estGasWei = gasUnits * minNextBaseFee;
                  const estSurplus = wethGross > estGasWei ? wethGross - estGasWei : 0n;
                  if (estSurplus > bestBlockSurplusWeth) bestBlockSurplusWeth = estSurplus;
                  if (estSurplus > 0n) {
                    if (
                      dualTrackEarlySubmit &&
                      estSurplus > bestEarlySurplusWeth &&
                      !signal.aborted &&
                      !passSignal.aborted &&
                      Date.now() < passDeadlineAtMs
                    ) {
                      bestEarlySurplusWeth = estSurplus;
                      launchEarlyCoarseSubmission(index, item, winnerPlan, wethGross, signal);
                    }
                    refinedRoutesCount++;
                    return true;
                  }
                  if (blockScanGridWinnerPassesRefinementGasFloor(wethGross, estGasWei)) {
                    if (
                      refinedRoutesCount >= 4 &&
                      bestBlockSurplusWeth === 0n &&
                      wethGross * 10n < bestBlockGrossWeth * 9n
                    ) {
                      return false;
                    }
                    if (refinedRoutesCount >= 4 && bestBlockSurplusWeth > 0n) {
                      return false;
                    }
                    refinedRoutesCount++;
                    return true;
                  }
                  if (this.deps.profitMode === "positive-ev" || preferredSubmissionSeen) return false;
                  if (wethGross * 2n >= bestBlockGrossWeth) {
                    refinedRoutesCount++;
                    return true;
                  }
                  return false;
                },
              } : this.deps.profitMode === "positive-ev" ? {
                shouldRefineSimWinner: () => false,
              } : {}),
              quoteProfitFloorBps: 0n,
              quoteToleranceRawUnits: this.deps.solverQuoteToleranceRawUnits ?? 0n,
              strictSession,
              runtimeEvidence,
              signal,
              timing: solverTiming,
              onDeferredCandidates: (resolved) => {
                deferredCandidates = resolved;
              },
            },
          );
          solverFamilyBudget.recordSuccess(item.opp.seedEdges);
          solveOutcome = "completed";
          const resolvedCandidates = deferredCandidates.length > 0
            ? deferredCandidates
            : [solved];
          let positiveCandidate = false;
          for (
            let candidateIndex = 0;
            candidateIndex < resolvedCandidates.length;
            candidateIndex++
          ) {
            const candidate = resolvedCandidates[candidateIndex];
            if (bestNet === null || candidate.netProfit > bestNet) {
              bestNet = candidate.netProfit;
            }
            if (candidate.netProfit <= 0n) continue;
            const planBytes = finalSimulationPlanIdentity.bytesHex(candidate);
            if(historicalRankingEdgeIds?.size && [...item.plan.tokenPath.edges,...item.opp.seedEdges].some(e=>historicalRankingEdgeIds!.has(blockScanEdgeKey(e))) &&
               !matchesHistoricalAmountTrial(candidate,exactSource,planBytes)){
              throw Error("historical screen did not yield a matching positive current-source amount trial");
            }
            positiveCandidate = true;
            quotePositive++;
            finalSimulationPlanCommitments.set(
              candidate,
              blindProductionCalldataSha256(planBytes),
            );
            this.deps.recordSolvedInput?.({
              source: { number: blockNumber, hash: sourceBlockHash, generation },
              header: requireFinalSimulationHeader(sourceHeader),
              opportunity: item.opp, resolved: candidate, scriptHex: planBytes,
              solverIndex: index, candidateIndex,
            });
            const quoteGrossProfitWeth = blockScanGrossProfitWeth(
              candidate.profitToken,
              candidate.netProfit,
              profitReferences,
            );
            completed.push({
              index,
              candidateIndex,
              quoteGrossProfitWeth,
              quoteNetProfitWeth: computeQuoteNetProfitWeth(candidate, quoteGrossProfitWeth),
              item,
              resolved: candidate,
            });
          }
          if (!positiveCandidate) {
            const evidence = auditOpportunities?.get(
              blindOpportunityEvidenceKey(item.opp),
            );
            if (evidence) {
              auditOpportunities!.set(
                blindOpportunityEvidenceKey(item.opp),
                {
                  ...evidence,
                  ev: {
                    executionStatus: "not_run",
                    decision: "reject",
                    reason: "non_positive_solved_quote",
                  },
                },
              );
            }
          }
          if (!this.deps.blind.enabled && !useNMinusOneFallback && !replayPricing && effectiveMidsForFilter?.complete &&
              minNextBaseFee !== null && minNextBaseFee > 0n && !signal.aborted && Date.now() < passDeadlineAtMs) {
            const anchor = routeLatestQuoteAnchor(effectiveMidsForFilter, item.opp.seedEdges);
            let peakGross: bigint | null = completed.length === 0 ? 0n : -1n;
            let peakGasUsed = 120_000n;
            for (const q of completed) {
              if (q.quoteGrossProfitWeth === null) { peakGross = null; break; }
              if (q.quoteGrossProfitWeth > bestBlockGrossWeth) bestBlockGrossWeth = q.quoteGrossProfitWeth;
              if (peakGross === null || q.quoteGrossProfitWeth > peakGross) {
                peakGross = q.quoteGrossProfitWeth;
                const reused = selectedBlockScanAmountSimulation(q.resolved);
                const postRefundFloor = reused?.success ? minPostRefundGasUnits(reused.gasUsed) : 0n;
                peakGasUsed = postRefundFloor > 120_000n ? postRefundFloor : 120_000n;
              }
            }
            if (peakGross !== null && peakGross >= 0n && peakGross <= peakGasUsed * minNextBaseFee) {
              this.rememberUntouchedSubGasRoute(this.deps.formatRouteKey(item.opp), anchor, peakGross, peakGasUsed);
            }
          }
        } catch (error) {
          const noOpportunity = error instanceof SimAmountNoOpportunityError && error.status !== "deadline";
          const prunedByWaveBarrier = error instanceof SimAmountNoOpportunityError && error.status === "seed-pruned";
          if (prunedByWaveBarrier) seedPrunedPositiveSolverIndexes.add(index);
          solveOutcome = signal.aborted ? "aborted" : noOpportunity ? "no_opportunity" : "failed";
          if (noOpportunity && !prunedByWaveBarrier && !this.deps.blind.enabled && !useNMinusOneFallback && !replayPricing &&
              effectiveMidsForFilter?.complete && minSubGasFloorWei > 0n) {
            this.rememberUntouchedSubGasRoute(
              this.deps.formatRouteKey(item.opp),
              routeLatestQuoteAnchor(effectiveMidsForFilter, item.opp.seedEdges),
              0n,
            );
          }
          if (noOpportunity) solverFamilyBudget.recordSuccess(item.opp.seedEdges);
          else solverFamilyBudget.recordFailure(item.opp.seedEdges, error);
          const evidence = auditOpportunities?.get(
            blindOpportunityEvidenceKey(item.opp),
          );
          if (evidence) {
            auditOpportunities!.set(blindOpportunityEvidenceKey(item.opp), {
              ...evidence,
              ev: {
                executionStatus: "not_run",
                decision: "reject",
                reason: noOpportunity ? "non_positive_sim_amount" : `solver_error:${blockScanErrorMessage(error)}`,
              },
            });
          }
          console.log(
            `[searcher/blockscan-family] block=${blockNumber} ${noOpportunity ? "sim_amount_no_opportunity" : "solve_failed"} ` +
              `ring=${item.ring} error=${blockScanErrorMessage(error)}`,
          );
        } finally {
          solverQuoteMs += solverTiming.quoteMs;
          solverPlanBuildMs += solverTiming.planBuildMs;
          solverAmountPoints += solverTiming.amountPoints;
          solverHopExactCalls += solverTiming.hopExactCalls;
          solverGssPoints += solverTiming.gssPoints;
          try {
            diagnostic?.onSolver?.({ solverIndex: index, opportunity: item.opp,
              maxFlashAmount: item.plan.maxFlashAmount, wallMs: performance.now() - solveStartedAt,
              timing: { ...solverTiming }, outcome: solveOutcome, positiveCandidates: completed.length });
          } catch { /* Diagnostics cannot alter scheduling, results or draining. */ }
          if (process.env.SEARCHER_STATE_LATENCY_DIAGNOSTICS === "1") {
            try {
              const instances = item.plan.tokenPath.edges.map(edgeInstanceKey);
              console.log(`[searcher/solver-route-timing] ${JSON.stringify({
                sourceBlock: blockNumber, solverIndex: index,
                quoteMode: new Set(instances).size < instances.length
                  ? "ordered-prefix" : "source-state",
                instances, hops: instances.length,
                startedAtMs: solveStartedAtMs, wallMs: performance.now() - solveStartedAt,
                ...solverTiming, outcome: solveOutcome, aborted: signal.aborted,
                positiveCandidates: completed.length,
              })}`);
            } catch { /* Observability cannot change Solver results or draining. */ }
          }
        }
        } finally {
          settleBarrierWithoutExpansion();
        }
        return completed;
      };
      if (
        runtimeSourceBlock !== blockNumber ||
        exactSourceBlockHash !== sourceBlockHash
      ) {
        throw new Error(
          "final simulation source differs from the exact current-N anchor",
        );
      }
      const blockScanWorkerRunner =
        createBlockScanWorkerFinalSimulationRunner<BlockScanExecutionWorker>();
      const assertFinalSimulationSource = (
        candidateGeneration: number,
        candidateSource: CanonicalSource,
      ): void => {
        if (
          candidateGeneration !== generation ||
          candidateSource.generation !== generation ||
          candidateSource.number !== blockNumber ||
          candidateSource.hash.toLowerCase() !== sourceBlockHash ||
          solvePipelineSignal.aborted ||
          this.deps.isShuttingDown()
        ) {
          throw solvePipelineSignal.reason ??
            new Error("block-scan final simulation generation is stale");
        }
      };
      const finalSimulationResources = directFinalSimulation
        ? Array.from({ length: directFinalSimulation.concurrency }, (_, index) => Object.freeze({
            id: `blockscan-final-sim-${index}`,
            value: null as BlockScanExecutionWorker | null,
          }))
        : blockScanFinalSimulationWorkers.map(
          (worker, index) => Object.freeze({
            id: `blockscan-final-sim-${index}`,
            value: worker as BlockScanExecutionWorker | null,
          }),
        );
      const finalSimulationRuntime = createFinalSimulationWorkRuntime({
        reservedResources: finalSimulationResources,
        runner: Object.freeze({
          async simulate(input: FinalSimulationRunnerInput<
            BlockScanExecutionWorker | null,
            ResolvedPlan
          >) {
            if (input.resource === null) {
              assertFinalSimulationSource(input.generation, input.source);
              if (!directFinalSimulation) throw new Error("missing direct final simulation method");
              return runBlockScanFinalWithAmountEvidence({
                simulator: directFinalSimulation, plan: input.resolvedPlan,
                context: { source: input.source, header: requireFinalSimulationHeader(sourceHeader),
                  deadlineAtMs: input.schedule.deadlineAtMs, signal: input.signal },
                onDisposition: value => { if (value === "reused") directFinalReused++; else directFinalFresh++; },
              });
            }
            if (useNMinusOneFallback || replayPricing) {
              await ensureExecutionWorkerForked(input.resource, input.signal);
            } else {
              const preparation = backgroundFinalSimForks.get(input.resource);
              if (preparation === undefined) {
                throw new Error("final simulation worker has no source-N preparation");
              }
              const waitStartedAtMs = Date.now();
              try {
                await preparation.wait(input.signal, input.schedule.deadlineAtMs);
              } finally {
                finalSimForkWaitMs += Math.max(0, Date.now() - waitStartedAtMs);
              }
            }
            // Waiting is asynchronous: recheck the fence before any execution,
            // not only after the final-sim runtime receives the eventual result.
            assertFinalSimulationSource(input.generation, input.source);
            if (input.signal.aborted) throw input.signal.reason;
            if (Date.now() >= input.schedule.deadlineAtMs) {
              throw new Error("final simulation deadline elapsed during fork preparation");
            }
            return blockScanWorkerRunner.simulate({ ...input, resource: input.resource });
          },
          terminate(input: { readonly resource: BlockScanExecutionWorker | null;
            readonly reason: Parameters<NonNullable<typeof blockScanWorkerRunner.terminate>>[0]["reason"] }) {
            // Direct I/O is owned by the runtime's abort signal; there is no fork to retire.
            if (input.resource === null) return;
            backgroundFinalSimForks.get(input.resource)?.cancel(input.reason);
            blockScanWorkerRunner.terminate?.({ ...input, resource: input.resource });
          },
        }),
        generationFence: {
          assertCurrent: assertFinalSimulationSource,
        },
        planIdentity: finalSimulationPlanIdentity,
        timeoutMs: Math.max(1, passDeadlineAtMs - Date.now()),
        deadlineAtMsForIntent: () => passDeadlineAtMs,
        maxQueued: 0,
        signalForIntent: () => solvePipelineSignal,
      });
      const finalSimFamilyBudget = new BlockScanFamilyStageBudget();
      const terminalQuoteSets = new Set<number>();
      const submissionPreference = new SubmissionPreference<BlockScanAtomicResult>({ signal: passSignal, deadlineAtMs: passDeadlineAtMs });
      const deferredOwners = new Map<DeferredSubmission<BlockScanAtomicResult>, QuotedBlockScanPlan>();
      const submittedAuditOpportunities = new Set<string>();
      const recordAtomicResult = (quoted: QuotedBlockScanPlan, atomic: BlockScanAtomicResult): void => {
        atomicResults.push(atomic);
        if (atomic.finalSimStatus === "succeeded") {
          simPositiveSolverIndexes.add(quoted.index);
          if (atomic.submitted || atomic.decision === "blockscan_submit_disabled" || atomic.decision === "dry_run") {
            evPositiveSolverIndexes.add(quoted.index);
          }
        }
        if (!auditOpportunities) return;
        const key = blindOpportunityEvidenceKey(quoted.item.opp);
        const attempted = atomic.submitted || atomic.submissionAttempted === true;
        // Discarding an earlier amount must not erase the same opportunity's
        // actual submission evidence (including an indeterminate outcome).
        if (submittedAuditOpportunities.has(key) && !attempted) return;
        if (attempted) submittedAuditOpportunities.add(key);
        const auditEvidence = auditOpportunities.get(key);
        if (auditEvidence && atomic.audit) auditOpportunities.set(key, {
          ...auditEvidence, simulation: atomic.audit.simulation, ev: atomic.audit.ev,
        });
      };
      const recordDeferredResult = (entry: DeferredSubmission<BlockScanAtomicResult>, atomic: BlockScanAtomicResult): void => {
        const quoted = deferredOwners.get(entry);
        if (!quoted) throw new Error("deferred submission lost its source-pass owner");
        deferredOwners.delete(entry);
        recordAtomicResult(quoted, atomic);
      };
      let bestDeferredWethExact: bigint | null = null;
      const consumePlan = async (
        _index: number,
        quotes: readonly QuotedBlockScanPlan[],
        signal: AbortSignal,
      ): Promise<void> => {
        solvePipelineSignal = signal;
        if (diagnostic?.through === "solver") return;
        for (const quoted of quotes) {
          if (terminalQuoteSets.has(quoted.index)) continue;
          if (finalSimFamilyBudget.blocks(quoted.item.opp.seedEdges)) continue;
          if (
            Date.now() >= passDeadlineAtMs ||
            signal.aborted ||
            this.deps.isShuttingDown()
          ) {
            if (signal.aborted) throw signal.reason;
            outcome = this.deps.isShuttingDown()
              ? "disabled"
              : "budget_exceeded";
            skippedReason = this.deps.isShuttingDown()
              ? "shutdown"
              : "final_sim_deadline";
            break;
          }
          if (
            !this.deps.blind.enabled &&
            this.deps.profitMode !== undefined &&
            minNextBaseFee !== null &&
            minNextBaseFee > 0n &&
            quoted.resolved.profitToken.toLowerCase() === ADDR.WETH.toLowerCase()
          ) {
            const reusedSim = selectedBlockScanAmountSimulation(quoted.resolved);
            if (reusedSim?.success && reusedSim.netProfit > 0n && reusedSim.gasUsed > 0n) {
              const sweepGas = minimumPaymentGasOverhead(this.deps.bribePaymentMode, quoted.resolved.profitToken);
              const postRefundGasFloor = minPostRefundGasUnits(reusedSim.gasUsed);
              const exactGasWei = (postRefundGasFloor + sweepGas) * minNextBaseFee;
              const haircutBps = BigInt(Math.max(0, Math.min(10_000, Math.floor(this.deps.profitHaircutBps ?? 0))));
              const effectiveProfitWei = this.deps.profitMode === "positive-ev"
                ? (reusedSim.netProfit * (10_000n - haircutBps)) / 10_000n
                : reusedSim.netProfit;
              if (effectiveProfitWei <= exactGasWei) {
                const fastSkipReason = this.deps.profitMode === "positive-ev"
                  ? "below_ev_gate"
                  : preferredSubmissionSeen
                    ? "positive_ev_preferred"
                    : bestDeferredWethExact !== null && reusedSim.netProfit <= bestDeferredWethExact
                      ? "gross_profit_fallback_superseded"
                      : null;
                if (fastSkipReason !== null) {
                  const targetBlock = blockNumber + (this.deps.historicalExecutionMode === "source-block" ? 0 : 1);
                  const routeId = this.deps.formatRouteKey(quoted.item.opp);
                  emitEvent({
                    type: "pipeline_dropped",
                    opportunity_id: makeBlockScanOpportunityId({
                      sourceBlock: blockNumber,
                      cycleId: quoted.item.opp.cycleId,
                      startToken: quoted.item.opp.flashToken,
                      seedPools: quoted.item.opp.seedEdges.map(edge => edge.target),
                    }),
                    route_id: routeId,
                    source_block: blockNumber,
                    target_block: targetBlock,
                    opportunity_kind: "block-scan-arb",
                    cycle_id: quoted.item.opp.cycleId,
                    cycle_fingerprint: quoted.item.opp.cycleFingerprint,
                    strategy_view_used: "blockscan",
                    stage: "submit_gate",
                    reason: fastSkipReason,
                    plans: quoted.item.planCount,
                    profit_mode: fastSkipReason === "below_ev_gate" ? "positive-ev" : "positive-gross-profit",
                  });
                  recordAtomicResult(quoted, {
                    decision: fastSkipReason,
                    submitted: false,
                    submissionAttempted: false,
                    profitMode: fastSkipReason === "below_ev_gate" ? "positive-ev" : "positive-gross-profit",
                    terminalForQuoteSet: true,
                    finalSimStatus: "succeeded",
                    audit: null,
                    timing: {
                      finalSimMs: 0,
                      evMs: 0,
                      finalSimStartedAtMs: null,
                      finalSimFinishedAtMs: null,
                      evStartedAtMs: null,
                      evFinishedAtMs: null,
                    },
                  });
                  finalSimFamilyBudget.recordSuccess(quoted.item.opp.seedEdges);
                  terminalQuoteSets.add(quoted.index);
                  continue;
                }
              }
            }
          }
          console.log(`[searcher/blockscan-sim-priority] ${JSON.stringify({
            block: blockNumber, mode: "ready-quote-gross-weth", solverIndex: quoted.index,
            candidateIndex: quoted.candidateIndex, quoteProfitRaw: quoted.resolved.netProfit.toString(),
            profitToken: quoted.resolved.profitToken, quoteGrossProfitWeth: quoted.quoteGrossProfitWeth?.toString() ?? null,
            referenceSourceBlock: amountPricingSnapshot?.sourceBlock ?? null,
            calldataSha256: finalSimulationPlanCommitments.get(quoted.resolved),
          })}`);
          const existingEarly = earlySubmissionsByPlan.get(quoted.resolved);
          let atomic: BlockScanAtomicResult;
          if (existingEarly !== undefined) {
            const earlyEntry = pendingEarlySubmissions.find((entry) => entry.promise === existingEarly);
            if (earlyEntry) earlyEntry.consumed = true;
            atomic = await existingEarly;
          } else {
            atomic = await this.deps.submitAtomic({
              profitTokenValuation,
              finalSimulationRuntime,
              sourceGeneration: generation,
              opp: quoted.item.opp,
              resolved: quoted.resolved,
              sourceBlock: blockNumber,
              ring: quoted.item.ring,
              protoRing: quoted.item.protoRing,
              plans: quoted.item.planCount,
              passDeadlineAtMs,
              sourceBlockHash,
              // The ordered pipeline detaches its own controller after draining.
              // Deferred sends must still observe the source pass's cancellation.
              signal: AbortSignal.any([signal, passSignal]),
              onFinalSimStart: (startedAtMs) => {
                if (
                  firstFinalSimStartedAtMs === null ||
                  startedAtMs < firstFinalSimStartedAtMs
                ) {
                  firstFinalSimStartedAtMs = startedAtMs;
                }
              },
            });
          }
          if (atomic.deferredSubmission) {
            deferredOwners.set(atomic.deferredSubmission, quoted);
            submissionPreference.defer(atomic.deferredSubmission);
            if (selectedBlockScanAmountSimulation(quoted.resolved) !== undefined) {
              terminalQuoteSets.add(quoted.index);
            }
            if (
              quoted.resolved.profitToken.toLowerCase() === ADDR.WETH.toLowerCase() &&
              (bestDeferredWethExact === null || quoted.resolved.netProfit > bestDeferredWethExact)
            ) {
              bestDeferredWethExact = quoted.resolved.netProfit;
            }
          } else {
            recordAtomicResult(quoted, atomic);
            if ((atomic.submitted || atomic.submissionAttempted) && atomic.profitMode === "positive-ev") {
              preferredSubmissionSeen = true;
              submissionPreference.notePreferredSubmission();
            }
          }
          if (atomic.timing.evFinishedAtMs !== null) {
            firstEvFinishedAtMs = firstEvFinishedAtMs === null
              ? atomic.timing.evFinishedAtMs
              : Math.min(firstEvFinishedAtMs, atomic.timing.evFinishedAtMs);
          }
          if (atomic.finalSimStatus === "succeeded") {
            finalSimFamilyBudget.recordSuccess(quoted.item.opp.seedEdges);
          } else if (atomic.finalSimStatus === "failed") {
            // A whole-route simulator rejection has no typed leg owner.
            finalSimFamilyBudget.recordFailure(quoted.item.opp.seedEdges);
          }
          if (atomic.terminalForQuoteSet) terminalQuoteSets.add(quoted.index);
          mergeAtomicStage(
            "final_sim",
            atomic.timing.finalSimStartedAtMs,
            atomic.timing.finalSimFinishedAtMs,
            atomic.timing.finalSimMs,
          );
          mergeAtomicStage(
            "ev",
            atomic.timing.evStartedAtMs,
            atomic.timing.evFinishedAtMs,
            atomic.timing.evMs,
          );
        }
      };
      const solverStartedAt = performance.now();
      try {
        await runOrderedBlockScanPipeline({
          count: solverQueue.length,
          workers: quoteSolvers,
          signal: passSignal,
          deadlineAtMs: passDeadlineAtMs,
          produce: solvePlan,
          // Rank completed route quote sets by net-of-gas value (falling back
          // to gross when gas/basefee is unavailable).
          priority: quotes => quotes.reduce<bigint | null>((best, quote) => {
            const metric = quote.quoteNetProfitWeth ?? quote.quoteGrossProfitWeth;
            return metric !== null && (best === null || metric > best) ? metric : best;
          }, null),
          consumerConcurrency: this.deps.blind.enabled ? 1 : Math.min(4, Math.max(1, finalSimulationResources.length)),
          consume: consumePlan,
          onProducersSettled: (completed) => {
            solverWallMs = Math.max(0, performance.now() - solverStartedAt);
            finishStage("planner_solver", completed ? "ran" : "failed");
            timing.plannerSolverMs = stageBoundaries.planner_solver.stage_ms;
            sealAuditBoundary("planner_solver_done", "planner_solver");
          },
        });
        solvePipelineSignal = passSignal;
        const unconsumedEarly = pendingEarlySubmissions.filter((entry) => !entry.consumed);
        if (unconsumedEarly.length > 0) {
          const settledEarly = await Promise.allSettled(unconsumedEarly.map((entry) => entry.promise));
          for (let i = 0; i < unconsumedEarly.length; i += 1) {
            const entry = unconsumedEarly[i]!;
            entry.consumed = true;
            const settled = settledEarly[i]!;
            if (settled.status !== "fulfilled") continue;
            const atomic = settled.value;
            if (atomic.deferredSubmission) {
              deferredOwners.set(atomic.deferredSubmission, entry.quoted);
              submissionPreference.defer(atomic.deferredSubmission);
            } else {
              const key = blindOpportunityEvidenceKey(entry.quoted.item.opp);
              if (submittedAuditOpportunities.has(key) && atomic.audit) {
                recordAtomicResult(entry.quoted, { ...atomic, audit: null });
              } else {
                recordAtomicResult(entry.quoted, atomic);
              }
              if ((atomic.submitted || atomic.submissionAttempted) && atomic.profitMode === "positive-ev") {
                preferredSubmissionSeen = true;
                submissionPreference.notePreferredSubmission();
              }
            }
            if (atomic.timing.evFinishedAtMs !== null) {
              firstEvFinishedAtMs = firstEvFinishedAtMs === null
                ? atomic.timing.evFinishedAtMs
                : Math.min(firstEvFinishedAtMs, atomic.timing.evFinishedAtMs);
            }
            if (atomic.finalSimStatus === "succeeded") {
              finalSimFamilyBudget.recordSuccess(entry.quoted.item.opp.seedEdges);
            } else if (atomic.finalSimStatus === "failed") {
              finalSimFamilyBudget.recordFailure(entry.quoted.item.opp.seedEdges);
            }
            mergeAtomicStage(
              "final_sim",
              atomic.timing.finalSimStartedAtMs,
              atomic.timing.finalSimFinishedAtMs,
              atomic.timing.finalSimMs,
            );
            mergeAtomicStage(
              "ev",
              atomic.timing.evStartedAtMs,
              atomic.timing.evFinishedAtMs,
              atomic.timing.evMs,
            );
          }
        }
        await submissionPreference.flush(recordDeferredResult);
      } finally {
        seedWaveBarrier?.dispose();
        try { submissionPreference.cancel(recordDeferredResult); }
        finally {
          finalSimulationRuntime.close(
            new Error(`block-scan final simulation generation ${generation} ended`),
          );
        }
      }
      if (Date.now() >= passDeadlineAtMs && atomicResults.length === 0) {
        outcome = "budget_exceeded";
        skippedReason ??= "solve_deadline";
      }
    } catch (error) {
      this.observeRpcThrottle(blockNumber, error, passController);
      if (
        passSignal.aborted &&
        passSignal.reason instanceof PendingEvidencePriorityInterruption
      ) {
        outcome = "skipped_busy";
        skippedReason = "pending_evidence_priority";
        return;
      }
      if (
        passSignal.aborted &&
        passSignal.reason instanceof BlockScanHeadSupersededInterruption
      ) {
        outcome = "stale_state";
        skippedReason = "source_head_superseded";
        return;
      }
      if (error instanceof BlockActivityRangeInvalidatedError && activityCanonicalBaseHash !== null) {
        // A separately confirmed reorg retires this pass, not the runtime.
        // No invalid activity reaches pricing; finally still drains all work
        // before discarding the orphaned publication and requesting warmup.
        outcome = "stale_state";
        skippedReason = "activity_published_source_reorg";
        return;
      }
      if (reorgCatchupAttempt && !isRpcThrottleError(error)) {
        outcome = Date.now() >= passDeadlineAtMs ? "budget_exceeded" : "stale_state";
        skippedReason = "reorg_recovery_incomplete";
        console.log(`[searcher/blockscan-reorg-recovery-pending] ${JSON.stringify({
          sourceBlock: blockNumber, fullWarmup: false, trading: false,
          reason: blockScanErrorMessage(error),
        })}`);
        return;
      }
      outcome = Date.now() >= passDeadlineAtMs
        ? "budget_exceeded"
        : "stale_state";
      skippedReason = `runtime_error:${blockScanErrorMessage(error)}`;
      throw error;
    } finally {
      activePass.sourceNPreparation = false;
      try {
        try {
          const cleanupStartedAtMs = Date.now();
          const settled = await Promise.allSettled(
            [...backgroundFinalSimForks.values()].map((preparation) =>
              preparation.close(passSignal.reason ??
                new Error(`block-scan pass ${blockNumber} completed`)),
            ),
          );
          finalSimForkCleanupMs = Math.max(0, Date.now() - cleanupStartedAtMs);
          const failure = settled.find(
            (result): result is PromiseRejectedResult => result.status === "rejected",
          );
          if (failure) throw failure.reason;
        } finally {
          try {
            if (isPassScopedExactStateBackend(exactQuoteState)) {
              exactTransportDrainMs = await exactQuoteState.closeAndDrain(
                passSignal.reason ??
                  new Error(`block-scan pass ${blockNumber} completed`),
              );
            }
          } finally {
            try {
              if (sourcePricingCalls !== null) {
                await sourcePricingCalls.backend.closeAndDrain(
                  passSignal.reason ?? new Error(`block-scan pass ${blockNumber} completed`),
                );
                console.log(
                  `[searcher/blockscan-source-n-call-stats-final] ${JSON.stringify({
                    sourceBlock: sourcePricingCalls.source.number,
                    generation: sourcePricingCalls.source.generation,
                    ...sourcePricingCalls.backend.stats(),
                  })}`,
                );
                if (fundingCallBackend) console.log(
                  `[searcher/blockscan-funding-call-stats-final] ${JSON.stringify({
                    sourceBlock: sourcePricingCalls.source.number,
                    generation: sourcePricingCalls.source.generation,
                    ...fundingCallBackend.stats(),
                    ...(onTouchFundingBackend ? { onTouchCache: onTouchFundingBackend.stats() } : {}),
                  })}`,
                );
              }
            } finally {
              // Existing activity I/O has no cancel API: join it even when
              // resource cleanup fails. Funding uses the drained backend.
              try { await simulationWork.closeAndDrain(); }
              finally {
                await Promise.all([activity, fundingSettlement]);
                if (activityCanonicalBaseHash !== null &&
                    currentRuntimeCoordinator.latestPricingSnapshot() === activityBasis) {
                  // Retire authority only after old work drains. Keep price DATA
                  // for a two-branch invalidation proof, never silently warm all.
                  this.reorgRecoveryPending = true;
                  this.reorgCatchupPending = true;
                  if (this.ordinaryPriceRecovery) {
                    this.ordinaryPriceRecovery = this.priceCatchupPending = false;
                  }
                  this.dropReorgExecutionRefreshes();
                  if (!currentRuntimeCoordinator.retirePricingForReorg) throw new Error("coordinator lacks guarded reorg recovery");
                  await currentRuntimeCoordinator.retirePricingForReorg(activityPreviousSource!);
                  console.log(`[searcher/blockscan-activity-anchor-retired] ${JSON.stringify({
                    previousSourceBlock: activityPreviousSource!.number,
                    previousSourceHash: activityPreviousSource!.hash,
                    canonicalSourceHash: activityCanonicalBaseHash,
                    sourceBlock: blockNumber,
                    startupWarmPending: this.startupWarmPending,
                    recovery: "two-branch-incremental", trading: false,
                  })}`);
                }
              }
            }
          }
        }
        if (outcome === "startup_warm" && startupWarmAttempt &&
            !passSignal.aborted && !this.deps.runtimeAbort.signal.aborted &&
            !this.deps.isShuttingDown() &&
            this.deps.rethTransportScheduler?.completeStartup?.()) {
          console.log("[searcher/blockscan-transport-steady] startup drained; restored configured transport limits");
        }
        if (exactQuoteState instanceof PinnedRethQuoteBackend) {
          console.log(
            `[searcher/blockscan-exact-quote-stats-final] ${JSON.stringify({
              block: blockNumber,
              ...exactQuoteState.stats(),
            })}`,
          );
        }
        /*
         * Active stage ends only after drain, so stage/total_ms never show
         * "Promise returned but old RPC still running" fake speed.
         */
        const activeStage = passTimeline.activeStage();
        if (activeStage) finishStage(activeStage, "failed");
        if (sizingBudgetMs !== undefined && passSignal.reason instanceof StateCallAbortedError &&
            passSignal.reason.kind === "deadline") {
          outcome = "budget_exceeded";
          skippedReason ??= "diagnostic_stage_deadline";
        }
        completeAuditStages();
        if (!passSignal.aborted && !this.deps.runtimeAbort.signal.aborted &&
            stageBoundaries.state.status === "ran" &&
            (outcome === "ran" || outcome === "degraded" || outcome === "startup_warm")) {
          this.deps.rpcThrottleObservation?.observeRecovery(blockNumber);
        }
        recordPass();
        if (hotTradingPersistenceDefer) this.deps.onHotPassActiveChange?.(false);
        this.deps.onPassSettled?.();
        if (passMode === "periodic" && !startupWarmAttempt && !this.priceCatchupPending && !reorgCatchupAttempt &&
            !diagnostic && !passSignal.aborted && stageBoundaries.state.status === "ran" &&
            (outcome === "ran" || outcome === "degraded")) this.recoveryWithoutFormalSuccess = false;
      } finally {
        stateLatencySample?.finish("failed", observedSourceBlockHash);
        if (
          passMode !== "evidence-only" &&
          enumerationFinished &&
          observedSourceBlockHash !== null &&
          !passSignal.aborted &&
          outcome !== "stale_state" &&
          outcome !== "disabled" &&
          outcome !== "skipped_busy" &&
          outcome !== "budget_exceeded"
        ) {
          this.completedOrdinaryHeads.set(
            blockNumber,
            observedSourceBlockHash,
          );
          for (const completed of this.completedOrdinaryHeads.keys()) {
            if (completed < blockNumber - 1) {
              this.completedOrdinaryHeads.delete(completed);
            }
          }
        }
        if (this.activePass?.controller === passController) {
          this.activePass = null;
        }
        if (
          passMode === "periodic" &&
          !this.priceCatchupPending &&
          !this.reorgCatchupPending &&
          !reorgRecoveryAttempt &&
          !passSignal.aborted &&
          (
            (!startupWarmAttempt && (outcome === "ran" || outcome === "degraded")) ||
            (startupWarmAttempt && outcome === "startup_warm")
          )
        ) {
          this.maybeScheduleIdleGc(
            blockNumber,
            startupWarmAttempt ? Date.now() : passStartedAtMs,
            observedSourceBlockTimestampSec,
          );
        }
        clearTimeout(diagnosticDeadlineTimer);
        detachRuntimeAbort();
        if (activeEvidenceItem) {
          this.pendingEvidenceKeys.delete(activeEvidenceItem.key);
          this.evidenceDispatchScheduledHeads.delete(blockNumber);
        }
        nMinusOneProducerGate.release();
        if (
          requeueExecutionContext &&
          executionContext &&
          !this.deps.isShuttingDown()
        ) {
          this.enqueuePendingEvidence(executionContext, true);
        } else if (
          retryOrdinaryAfterEvidenceReorg &&
          !this.deps.isShuttingDown() &&
          !this.evidenceDispatchScheduledHeads.has(blockNumber) &&
          (this.pendingEvidenceByHead.get(blockNumber)?.length ?? 0) === 0
        ) {
          this.scheduleOrdinaryRetry(blockNumber, sourceHead);
        }
        if (
          activeEvidenceItem &&
          !this.deps.isShuttingDown() &&
          (
            !retryOrdinaryAfterEvidenceReorg ||
            (this.pendingEvidenceByHead.get(blockNumber)?.length ?? 0) > 0
          )
        ) {
          this.dispatchNextPendingEvidence(blockNumber);
        }
      }
    }
  };

  private dropReorgExecutionRefreshes(reason = "pending_evidence_reorg_recovery"): void {
    this.pruneEvidenceContexts(Infinity, reason);
    // Ordinary retry revisions also refer to the retired execution authority.
    // A queued scheduler notification may still wake recovery, without revision.
    this.scheduledExecutionRefreshes.clear();
    this.pendingEvidenceKeys.clear();
    this.evidenceDispatchScheduledHeads.clear();
  }

  private pruneEvidenceContexts(minimumHead: number, reason = "pending_evidence_head_superseded"): void {
    for (const [head, queue] of this.pendingEvidenceByHead) {
      if (head >= minimumHead) continue;
      this.pendingEvidenceByHead.delete(head);
      for (const item of queue) {
        this.pendingEvidenceKeys.delete(item.key);
        this.recordPendingEvidenceNotStarted(
          item.context,
          reason,
        );
      }
    }
    for (const [key, refresh] of this.scheduledExecutionRefreshes) {
      if (
        refresh.kind !== "evidence" ||
        refresh.item.context.head.number >= minimumHead
      ) {
        continue;
      }
      this.scheduledExecutionRefreshes.delete(key);
      this.pendingEvidenceKeys.delete(refresh.item.key);
      this.evidenceDispatchScheduledHeads.delete(
        refresh.item.context.head.number,
      );
      this.recordPendingEvidenceNotStarted(
        refresh.item.context,
        reason,
      );
    }
  }
}

function executionRefreshKey(blockNumber: number, revision: number): string {
  return `${blockNumber}:${revision}`;
}

function pendingEvidenceContextKey(
  context: BlockScanPendingEvidenceTrigger,
): string {
  return [
    context.head.number,
    context.head.hash.toLowerCase(),
    context.txHash.toLowerCase(),
    ...context.evidence
      .map((item) => item.evidenceHash.toLowerCase())
      .sort(),
  ].join(":");
}

function blindOpportunityEvidence(
  opportunity: BlockScanOpportunity,
  rank: number,
): BlindProductionOpportunityEvidence {
  return {
    rank,
    route: blindOpportunityRoute(opportunity),
    refined: false,
    planCount: 0,
    simulation: {
      executed: false,
      success: false,
      profitRaw: "0",
      gasUsed: "0",
      calldataSha256: blindProductionCalldataSha256("0x"),
      standingPosition: opportunity.leavesStandingPosition,
    },
    ev: {
      executionStatus: "not_run",
      decision: "reject",
      reason: "not_evaluated",
    },
  };
}

function blindOpportunityEvidenceKey(
  opportunity: Pick<BlockScanOpportunity, "seedEdges">,
): string {
  return blindProductionAuditHash(blindOpportunityRoute(opportunity));
}

function blindOpportunityRoute(
  opportunity: Pick<BlockScanOpportunity, "seedEdges">,
): BlindProductionOpportunityEvidence["route"] {
  return opportunity.seedEdges.map(blindCompatibilityRouteStep);
}

function blockScanErrorMessage(error: unknown): string {
  return sanitizeBlockScanFailureMessage(
    error instanceof Error ? error.message : String(error),
  ).slice(0, 200);
}

export function assertExactContextMatchesGraph(
  context: CurrentNExactExecutionContext,
  graph: VerifiedGraphView,
): void {
  const numberFields = [
    ["generation", context.generation, graph.generation],
    ["source block", context.sourceBlock, graph.sourceBlock],
  ] as const;
  for (const [label, actual, expected] of numberFields) {
    if (actual !== expected) {
      throw new Error(
        `N-1 exact join rejected mixed ${label}: ${actual} != ${expected}`,
      );
    }
  }
  const stringFields = [
    ["source block hash", context.sourceBlockHash, graph.sourceBlockHash],
    ["graph id", context.graph.id, graph.id],
    ["edge hash", context.graph.orderedEdgeHash, graph.orderedEdgeHash],
    ["metadata hash", context.graph.metadataHash, graph.metadataHash],
    ["ownership hash", context.graph.ownershipHash, graph.ownershipHash],
  ] as const;
  for (const [label, actual, expected] of stringFields) {
    if (actual.toLowerCase() !== expected.toLowerCase()) {
      throw new Error(
        `N-1 exact join rejected mixed ${label}: ${actual} != ${expected}`,
      );
    }
  }
}

function linkAbortController(
  source: AbortSignal,
  target: AbortController,
): () => void {
  if (source.aborted) {
    target.abort(source.reason);
    return () => {};
  }
  const abort = (): void => target.abort(source.reason);
  source.addEventListener("abort", abort, { once: true });
  return () => source.removeEventListener("abort", abort);
}

async function waitForTaskUntil(
  task: Promise<void>,
  deadlineAtMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) {
    throw signal.reason ?? new Error("searcher shutdown");
  }
  const remainingMs = deadlineAtMs - Date.now();
  if (remainingMs <= 0) return false;
  return await new Promise<boolean>((resolve, reject) => {
    let finished = false;
    const finish = (value?: boolean, error?: unknown): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (error !== undefined) reject(error);
      else resolve(value ?? false);
    };
    const onAbort = (): void => {
      finish(undefined, signal.reason ?? new Error("searcher shutdown"));
    };
    const timer = setTimeout(() => finish(false), remainingMs);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    void task.then(
      () => finish(true),
      (error) => finish(undefined, error),
    );
  });
}

/** The coarse winner must earn strictly more than 80% of its estimated gas. */
export function blockScanGridWinnerPassesRefinementGasFloor(
  grossWethWei: bigint,
  estimatedGasWei: bigint,
): boolean {
  return estimatedGasWei > 0n && grossWethWei * 5n > estimatedGasWei * 4n;
}

/** Resolve the exact-stage deadline without extending the outer pass budget. */
export function resolveExactRefineDeadline(input: {
  readonly nowMs: number;
  readonly passDeadlineAtMs: number;
  readonly refinementReserveMs: number;
  readonly hardBudgetMs?: number;
}): number {
  const hardBudgetMs = Math.max(1_000, input.hardBudgetMs ?? 4_000);
  return Math.min(
    Math.max(
      input.nowMs,
      input.passDeadlineAtMs - input.refinementReserveMs,
    ),
    input.nowMs + hardBudgetMs,
  );
}

function requiredCanonicalEdgeIds(
  opportunities: readonly BlockScanOpportunity[],
): ReadonlySet<string> {
  const required = new Set<string>();
  for (const opportunity of opportunities) {
    for (const edge of opportunity.seedEdges) {
      if (
        typeof edge.canonicalEdgeId !== "string" ||
        edge.canonicalEdgeId.length === 0
      ) {
        throw new Error("coarse candidate seed edge lacks canonicalEdgeId");
      }
      required.add(edge.canonicalEdgeId);
    }
  }
  return required;
}
