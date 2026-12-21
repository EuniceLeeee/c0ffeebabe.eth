import { createExecutionCore } from "./execution/execution-core.js";
import { resolveExecutionLegOptimization } from "./execution/execution-leg-policy.js";
import { compileProductionCandidateLegs } from "./execution/production-leg-compiler.js";
import {
  buildSettledBundleSubmission,
  buildSettledEvaluatedWave,
  settleVerifiedExecution,
} from "./execution/execution-settlement.js";
import { runFinalSimWithLowering } from "./simulator/final-sim-lowering.js";
import {
  coarseAmounts,
  searchSimAmounts,
  selectRefinementBatch,
} from "./simulator/sim-amount-search.js";
import {
  parseHistoricalStateStreamReplayFile,
  replayHistoricalStateStream,
  type HistoricalStateStreamReplayBundle,
  type StateStreamHistoricalReplayResult,
  type StateStreamRecordedReplayPolicy,
  type StateStreamReplayTimingMode,
} from "./backrun/state-stream-historical-replay.js";
import {
  assembleLiveBlockScanRuntime,
  type AssembleLiveBlockScanRuntimeInput,
} from "./runtime/live-blockscan-runtime.js";
import {
  createBackrunVictimRuntime,
  type BackrunVictimRuntime,
  type BackrunVictimRuntimeOptions,
} from "./runtime/backrun-victim-runtime.js";
import { parseStateStreamR2LocalMode, parseStateStreamR3aLocalMode } from "./simulator/r2-local.js";
import {
  ObservedOrderflowJournal,
  persistOrderflowJournalCloseReceipt,
  type OrderflowJournalCloseReceipt,
} from "./orderflow/observed-orderflow-journal.js";
import {
  SYSTEM_RUNTIME_CLOCK,
  createAcceptanceRuntimeEnvironment,
  createBenchmarkRuntimeEnvironment,
  createLiveRuntimeEnvironment,
  createReplayRuntimeEnvironment,
  createRuntimeEnvironment,
  negotiateReleaseCliArgs,
  resolveRuntimeCodeRoot,
  type ReplayExecutionMode,
  type RuntimeEnvironment,
  type RuntimeProvenance,
} from "./runtime/runtime-environment.js";

export {
  createAcceptanceRuntimeEnvironment,
  createBenchmarkRuntimeEnvironment,
  createLiveRuntimeEnvironment,
  createReplayRuntimeEnvironment,
  createRuntimeEnvironment,
  negotiateReleaseCliArgs,
  resolveRuntimeCodeRoot,
  type ReplayExecutionMode,
  type RuntimeEnvironment,
  type RuntimeProvenance,
};

export interface ProductionModules {
  readonly environment: RuntimeEnvironment;
  readonly provenance: RuntimeProvenance;
  readonly executionCore: ReturnType<typeof createExecutionCore>;
  readonly compiler: {
    readonly resolveLegOptimization: typeof resolveExecutionLegOptimization;
    readonly compileCandidateLegs: typeof compileProductionCandidateLegs;
    readonly createExecutionLegAuthority: ReturnType<typeof createExecutionCore>["createExecutionLegAuthority"];
  };
  readonly solver: {
    readonly openSolverSearchSession: ReturnType<typeof createExecutionCore>["openSolverSearchSession"];
    readonly coarseAmounts: typeof coarseAmounts;
    readonly selectRefinementBatch: typeof selectRefinementBatch;
    readonly searchSimAmounts: typeof searchSimAmounts;
  };
  readonly simulation: {
    readonly runFinalSimWithLowering: typeof runFinalSimWithLowering;
    readonly createSimulator: ReturnType<typeof createExecutionCore>["createSimulator"];
  };
  readonly settlement: {
    readonly settleExecution: ReturnType<typeof createExecutionCore>["settleExecution"];
    readonly settleVerifiedExecution: typeof settleVerifiedExecution;
    readonly buildSettledBundleSubmission: typeof buildSettledBundleSubmission;
    readonly buildSettledEvaluatedWave: typeof buildSettledEvaluatedWave;
  };
  readonly stateStreamReplay: {
    readonly parseReplayFile: typeof parseHistoricalStateStreamReplayFile;
    readonly replayFrames: typeof replayHistoricalStateStream;
  };
}

export function createProductionModulesFromExecutionCore(
  executionCore: ReturnType<typeof createExecutionCore>,
  environment: RuntimeEnvironment,
): ProductionModules {
  return Object.freeze({
    environment,
    provenance: environment.provenance,
    executionCore,
    compiler: Object.freeze({
      resolveLegOptimization: executionCore.resolveLegOptimization,
      compileCandidateLegs: compileProductionCandidateLegs,
      createExecutionLegAuthority: executionCore.createExecutionLegAuthority,
    }),
    solver: Object.freeze({
      openSolverSearchSession: executionCore.openSolverSearchSession,
      coarseAmounts,
      selectRefinementBatch,
      searchSimAmounts,
    }),
    simulation: Object.freeze({
      runFinalSimWithLowering,
      createSimulator: executionCore.createSimulator,
    }),
    settlement: Object.freeze({
      settleExecution: executionCore.settleExecution,
      settleVerifiedExecution,
      buildSettledBundleSubmission,
      buildSettledEvaluatedWave,
    }),
    stateStreamReplay: Object.freeze({
      parseReplayFile: parseHistoricalStateStreamReplayFile,
      replayFrames: replayHistoricalStateStream,
    }),
  });
}

/**
 * Thin unified factory for production capability modules.
 * Live, Acceptance, Historical Replay, and Benchmark hosts all construct independent
 * module instances from explicit `RuntimeEnvironment` inputs without sharing mutable caches.
 */
export function createProductionModules(environment: RuntimeEnvironment): ProductionModules {
  const executionCore = createExecutionCore({
    env: environment.env as NodeJS.ProcessEnv,
    dryRun: environment.dryRun,
    rpcUrl: environment.rpcUrl,
    executor: environment.executor,
    owner: environment.owner,
    executorCode: environment.executorCode,
    ...(environment.override ? { override: environment.override } : {}),
    ...(environment.chainDiagnostics ? { chainDiagnostics: environment.chainDiagnostics } : {}),
  });
  return createProductionModulesFromExecutionCore(executionCore, environment);
}

export type ProductionOrderflowJournalConfig =
  | ObservedOrderflowJournal
  | {
      readonly directory: string;
      readonly retainBlocks?: number;
      readonly gcGraceMs?: number;
      readonly onError?: (err: Error) => void;
      readonly onCloseReceipt?: (
        receipt: OrderflowJournalCloseReceipt,
        persisted: ReturnType<typeof persistOrderflowJournalCloseReceipt>,
      ) => void;
    };

export function assertCompatibleBackrunOverrides(
  initialized: BackrunVictimRuntimeOptions,
  overrides?: Partial<Omit<BackrunVictimRuntimeOptions, "runtime">>,
): void {
  if (!overrides) return;
  if (overrides.rpcUrl !== undefined && overrides.rpcUrl !== initialized.rpcUrl) {
    throw new Error(
      `ensureBackrunRuntime config conflict on rpcUrl: initialized vs override differ`,
    );
  }
  if (
    overrides.executorAddress !== undefined &&
    overrides.executorAddress.toLowerCase() !== initialized.executorAddress.toLowerCase()
  ) {
    throw new Error(
      `ensureBackrunRuntime config conflict on executorAddress: ${initialized.executorAddress} vs ${overrides.executorAddress}`,
    );
  }
  if (
    overrides.ownerAddress !== undefined &&
    overrides.ownerAddress.toLowerCase() !== initialized.ownerAddress.toLowerCase()
  ) {
    throw new Error(
      `ensureBackrunRuntime config conflict on ownerAddress: ${initialized.ownerAddress} vs ${overrides.ownerAddress}`,
    );
  }
  const scalarFields = [
    "dryRun",
    "rpcConcurrency",
    "standingMarkerPath",
    "bribeBps",
    "minNetProfitWei",
    "minSpreadBps",
    "evalBudgetMs",
    "round3bTailBudgetMs",
    "lazyPropAmmPrewarm",
    "stateStreamR2LocalMode",
    "stateStreamR3aLocalMode",
  ] as const;
  for (const field of scalarFields) {
    if (overrides[field] !== undefined && overrides[field] !== initialized[field]) {
      throw new Error(
        `ensureBackrunRuntime config conflict on ${field}: ${String(initialized[field])} vs ${String(overrides[field])}`,
      );
    }
  }
  if (overrides.collector !== undefined && overrides.collector !== initialized.collector) {
    throw new Error("ensureBackrunRuntime config conflict on collector: already initialized with a different collector");
  }
  if (overrides.onWaveReady !== undefined && overrides.onWaveReady !== initialized.onWaveReady) {
    throw new Error("ensureBackrunRuntime config conflict on onWaveReady: already initialized with a different handler");
  }
  if (overrides.historicalReplay !== undefined) {
    const a = initialized.historicalReplay;
    const b = overrides.historicalReplay;
    if (
      !a ||
      a.simulatorUrl !== b.simulatorUrl ||
      a.victimHash.toLowerCase() !== b.victimHash.toLowerCase() ||
      a.prefix.length !== b.prefix.length
    ) {
      throw new Error("ensureBackrunRuntime config conflict on historicalReplay");
    }
  }
}

export interface CreateProductionRuntimeInput {
  readonly provenance: RuntimeProvenance;
  readonly blockScan: AssembleLiveBlockScanRuntimeInput;
  readonly backrun?: Omit<BackrunVictimRuntimeOptions, "runtime">;
  readonly orderflowJournal?: ProductionOrderflowJournalConfig;
}

export interface ProductionRuntime {
  readonly provenance: RuntimeProvenance;
  readonly modules: ProductionModules;
  readonly blockScanRuntime: Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>;
  readonly executionCore: Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>["executionCore"];
  readonly orderflowJournal?: ObservedOrderflowJournal;
  readonly warm: Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>["warm"];
  readonly stepBlock: Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>["stepBlock"];
  readonly openExecutionLegSession: Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>["openExecutionLegSession"];
  ensureBackrunRuntime(
    overrides?: Partial<Omit<BackrunVictimRuntimeOptions, "runtime">>,
  ): Promise<BackrunVictimRuntime>;
  closeOrderflowJournal(): Promise<OrderflowJournalCloseReceipt | null>;
  replayStateStream(input: {
    readonly bundle: HistoricalStateStreamReplayBundle | null | undefined;
    readonly replayMode?: ReplayExecutionMode;
    readonly timingMode?: StateStreamReplayTimingMode;
    readonly policy?: StateStreamRecordedReplayPolicy;
    readonly diagnosticOverrides?: StateStreamRecordedReplayPolicy;
    readonly evalTimeoutMs?: number;
    readonly maxProbeEdges?: number;
    readonly slotCutoffGraceMs?: number;
    readonly minNetProfitWei?: bigint;
    readonly minBidStepBps?: number;
    readonly minBidStepWei?: bigint;
    readonly maxReplacementsPerBlock?: number;
    readonly maxSameSnapshotUpgrades?: number;
    readonly requireTrustedMetadataForWave?: boolean;
    readonly shadowLogPath?: string;
    readonly onLog?: (msg: string) => void;
  }): Promise<StateStreamHistoricalReplayResult>;
  shutdown(): Promise<void>;
}

/**
 * Thin unified Production Runtime entry assembling BlockScan + lazy Backrun/State-Stream
 * over the exact same `ExecutionCore` and host provenance without relocating existing files.
 * Concurrent calls to `ensureBackrunRuntime` validate option compatibility and coalesce on
 * one initialization promise so no caller can silently swallow another's configuration.
 */
export async function createProductionRuntime(
  input: CreateProductionRuntimeInput,
): Promise<ProductionRuntime> {
  const blockScanRuntime = await assembleLiveBlockScanRuntime(input.blockScan);
  const environment: RuntimeEnvironment = Object.freeze({
    hostKind: input.provenance.hostKind,
    provenance: input.provenance,
    env: Object.freeze({ ...input.blockScan.env }),
    clock: SYSTEM_RUNTIME_CLOCK,
    dryRun: Boolean(input.blockScan.atomicPolicy.dryRun || input.blockScan.dryRunRecordOnly),
    rpcUrl: input.blockScan.rpcUrl,
    executor: blockScanRuntime.executionCore.executor,
    owner: blockScanRuntime.executionCore.owner,
    executorCode: blockScanRuntime.executionCore.code,
  });
  const modules = createProductionModulesFromExecutionCore(blockScanRuntime.executionCore, environment);

  const ownsOrderflowJournal = Boolean(
    input.orderflowJournal && !(input.orderflowJournal instanceof ObservedOrderflowJournal),
  );
  const orderflowJournalOnClose =
    input.orderflowJournal && !(input.orderflowJournal instanceof ObservedOrderflowJournal)
      ? input.orderflowJournal.onCloseReceipt
      : undefined;
  const orderflowJournal: ObservedOrderflowJournal | undefined = input.orderflowJournal
    ? input.orderflowJournal instanceof ObservedOrderflowJournal
      ? input.orderflowJournal
      : new ObservedOrderflowJournal({
          directory: input.orderflowJournal.directory,
          ...(input.orderflowJournal.retainBlocks !== undefined
            ? { retainBlocks: input.orderflowJournal.retainBlocks }
            : {}),
          ...(input.orderflowJournal.gcGraceMs !== undefined
            ? { gcGraceMs: input.orderflowJournal.gcGraceMs }
            : {}),
          ...(input.orderflowJournal.onError ? { onError: input.orderflowJournal.onError } : {}),
        })
    : undefined;
  let orderflowJournalClosePromise: Promise<OrderflowJournalCloseReceipt | null> | undefined;
  const closeOrderflowJournal = async (): Promise<OrderflowJournalCloseReceipt | null> => {
    if (!orderflowJournal || !ownsOrderflowJournal) return null;
    if (orderflowJournalClosePromise) return orderflowJournalClosePromise;
    orderflowJournalClosePromise = (async () => {
      const receipt = await orderflowJournal.close();
      const persisted = persistOrderflowJournalCloseReceipt(receipt);
      orderflowJournalOnClose?.(receipt, persisted);
      return receipt;
    })();
    return orderflowJournalClosePromise;
  };

  let victimRuntime: BackrunVictimRuntime | undefined;
  let initializedBackrunOpts: BackrunVictimRuntimeOptions | undefined;
  let backrunInitInFlight: Promise<BackrunVictimRuntime> | undefined;

  const ensureBackrunRuntime = async (
    overrides?: Partial<Omit<BackrunVictimRuntimeOptions, "runtime">>,
  ): Promise<BackrunVictimRuntime> => {
    if (initializedBackrunOpts) {
      assertCompatibleBackrunOverrides(initializedBackrunOpts, overrides);
      if (victimRuntime) return victimRuntime;
      if (backrunInitInFlight) return backrunInitInFlight;
    }
    const base = input.backrun;
    const opts: BackrunVictimRuntimeOptions = {
      ...(base ?? {}),
      ...(overrides ?? {}),
      runtime: blockScanRuntime,
      provider: overrides?.provider ?? base?.provider ?? input.blockScan.provider,
      rpcUrl: overrides?.rpcUrl ?? base?.rpcUrl ?? input.blockScan.rpcUrl,
      executorAddress: overrides?.executorAddress ?? base?.executorAddress ?? input.blockScan.botvmAddress,
      ownerAddress: overrides?.ownerAddress ?? base?.ownerAddress ?? input.blockScan.walletAddress,
      dryRun: overrides?.dryRun ?? base?.dryRun ?? Boolean(input.blockScan.dryRunRecordOnly),
      stateStreamR2LocalMode:
        overrides?.stateStreamR2LocalMode ??
        base?.stateStreamR2LocalMode ??
        parseStateStreamR2LocalMode(environment.env.SEARCHER_STATE_STREAM_R2_LOCAL),
      stateStreamR3aLocalMode:
        overrides?.stateStreamR3aLocalMode ??
        base?.stateStreamR3aLocalMode ??
        parseStateStreamR3aLocalMode(environment.env.SEARCHER_STATE_STREAM_R3A_LOCAL),
    };
    initializedBackrunOpts = opts;
    backrunInitInFlight = createBackrunVictimRuntime(opts)
      .then((vr) => {
        victimRuntime = vr;
        return vr;
      })
      .catch((err) => {
        initializedBackrunOpts = undefined;
        throw err;
      })
      .finally(() => {
        backrunInitInFlight = undefined;
      });
    return backrunInitInFlight;
  };

  if (input.backrun) {
    await ensureBackrunRuntime();
  }

  return Object.freeze({
    provenance: input.provenance,
    modules,
    blockScanRuntime,
    executionCore: blockScanRuntime.executionCore,
    ...(orderflowJournal ? { orderflowJournal } : {}),
    warm: blockScanRuntime.warm,
    stepBlock: blockScanRuntime.stepBlock,
    openExecutionLegSession: blockScanRuntime.openExecutionLegSession,
    ensureBackrunRuntime,
    closeOrderflowJournal,
    async replayStateStream(replayInput: Parameters<ProductionRuntime["replayStateStream"]>[0]) {
      const vr = await ensureBackrunRuntime();
      await vr.ready();
      await vr.settled();
      const effectiveMode = replayInput.replayMode ?? input.provenance.replayMode;
      return replayHistoricalStateStream({
        bundle: replayInput.bundle,
        victimRuntime: vr,
        env: environment.env,
        defaultMinNetProfitWei: blockScanRuntime.executionCore.backrun.minNetProfitWei,
        ...(effectiveMode ? { replayMode: effectiveMode } : {}),
        ...(replayInput.timingMode ? { timingMode: replayInput.timingMode } : {}),
        ...(replayInput.policy ? { policy: replayInput.policy } : {}),
        ...(replayInput.diagnosticOverrides ? { diagnosticOverrides: replayInput.diagnosticOverrides } : {}),
        ...(replayInput.evalTimeoutMs !== undefined ? { evalTimeoutMs: replayInput.evalTimeoutMs } : {}),
        ...(replayInput.maxProbeEdges !== undefined ? { maxProbeEdges: replayInput.maxProbeEdges } : {}),
        ...(replayInput.slotCutoffGraceMs !== undefined ? { slotCutoffGraceMs: replayInput.slotCutoffGraceMs } : {}),
        ...(replayInput.minNetProfitWei !== undefined ? { minNetProfitWei: replayInput.minNetProfitWei } : {}),
        ...(replayInput.minBidStepBps !== undefined ? { minBidStepBps: replayInput.minBidStepBps } : {}),
        ...(replayInput.minBidStepWei !== undefined ? { minBidStepWei: replayInput.minBidStepWei } : {}),
        ...(replayInput.maxReplacementsPerBlock !== undefined
          ? { maxReplacementsPerBlock: replayInput.maxReplacementsPerBlock }
          : {}),
        ...(replayInput.maxSameSnapshotUpgrades !== undefined
          ? { maxSameSnapshotUpgrades: replayInput.maxSameSnapshotUpgrades }
          : {}),
        ...(replayInput.requireTrustedMetadataForWave !== undefined
          ? { requireTrustedMetadataForWave: replayInput.requireTrustedMetadataForWave }
          : {}),
        protectedAddresses: [blockScanRuntime.executionCore.owner, blockScanRuntime.executionCore.executor],
        resolveEdgeForStandingGuard: (id) => {
          const te = vr.graph.getEdge(id)?.tokenEdge;
          return te
            ? {
                leavesStandingPosition: te.leavesStandingPosition,
                slotKind: te.slotKind,
                protocolAction: te.protocolAction,
              }
            : { leavesStandingPosition: true };
        },
        ...(replayInput.shadowLogPath ? { shadowLogPath: replayInput.shadowLogPath } : {}),
        ...(replayInput.onLog ? { onLog: replayInput.onLog } : {}),
      });
    },
    async shutdown() {
      if (backrunInitInFlight) {
        await backrunInitInFlight.catch(() => {});
      }
      if (victimRuntime) {
        const vr = victimRuntime;
        victimRuntime = undefined;
        initializedBackrunOpts = undefined;
        await vr.shutdown();
      }
      await blockScanRuntime.shutdown();
      await closeOrderflowJournal().catch(() => {});
    },
  });
}
