import { createExecutionCore } from "./execution/execution-core.js";
import { resolveExecutionLegOptimization } from "./execution/execution-leg-policy.js";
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
import {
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
    readonly createExecutionLegAuthority: ReturnType<typeof createExecutionCore>["createExecutionLegAuthority"];
  };
  readonly solver: {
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

  return Object.freeze({
    environment,
    provenance: environment.provenance,
    executionCore,
    compiler: Object.freeze({
      resolveLegOptimization: executionCore.resolveLegOptimization,
      createExecutionLegAuthority: executionCore.createExecutionLegAuthority,
    }),
    solver: Object.freeze({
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

export interface CreateProductionRuntimeInput {
  readonly provenance: RuntimeProvenance;
  readonly blockScan: AssembleLiveBlockScanRuntimeInput;
  readonly backrun?: Omit<BackrunVictimRuntimeOptions, "runtime">;
}

export interface ProductionRuntime {
  readonly provenance: RuntimeProvenance;
  readonly blockScanRuntime: Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>;
  readonly executionCore: Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>["executionCore"];
  readonly warm: Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>["warm"];
  readonly stepBlock: Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>["stepBlock"];
  readonly openExecutionLegSession: Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>["openExecutionLegSession"];
  ensureBackrunRuntime(
    overrides?: Partial<Omit<BackrunVictimRuntimeOptions, "runtime">>,
  ): Promise<BackrunVictimRuntime>;
  replayStateStream(input: {
    readonly bundle: HistoricalStateStreamReplayBundle | null | undefined;
    readonly replayMode?: ReplayExecutionMode;
    readonly timingMode?: StateStreamReplayTimingMode;
    readonly policy?: StateStreamRecordedReplayPolicy;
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
 * Concurrent calls to `ensureBackrunRuntime` coalesce on one initialization promise.
 */
export async function createProductionRuntime(
  input: CreateProductionRuntimeInput,
): Promise<ProductionRuntime> {
  const blockScanRuntime = await assembleLiveBlockScanRuntime(input.blockScan);
  let victimRuntime: BackrunVictimRuntime | undefined;
  let backrunInitInFlight: Promise<BackrunVictimRuntime> | undefined;

  const ensureBackrunRuntime = async (
    overrides?: Partial<Omit<BackrunVictimRuntimeOptions, "runtime">>,
  ): Promise<BackrunVictimRuntime> => {
    if (victimRuntime) return victimRuntime;
    if (backrunInitInFlight) return backrunInitInFlight;
    const base = input.backrun;
    const opts: BackrunVictimRuntimeOptions = {
      runtime: blockScanRuntime,
      provider: overrides?.provider ?? base?.provider ?? input.blockScan.provider,
      rpcUrl: overrides?.rpcUrl ?? base?.rpcUrl ?? input.blockScan.rpcUrl,
      executorAddress: overrides?.executorAddress ?? base?.executorAddress ?? input.blockScan.botvmAddress,
      ownerAddress: overrides?.ownerAddress ?? base?.ownerAddress ?? input.blockScan.walletAddress,
      dryRun: overrides?.dryRun ?? base?.dryRun ?? Boolean(input.blockScan.dryRunRecordOnly),
      ...(base ?? {}),
      ...(overrides ?? {}),
    };
    backrunInitInFlight = createBackrunVictimRuntime(opts)
      .then((vr) => {
        victimRuntime = vr;
        return vr;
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
    blockScanRuntime,
    executionCore: blockScanRuntime.executionCore,
    warm: blockScanRuntime.warm,
    stepBlock: blockScanRuntime.stepBlock,
    openExecutionLegSession: blockScanRuntime.openExecutionLegSession,
    ensureBackrunRuntime,
    async replayStateStream(replayInput: Parameters<ProductionRuntime["replayStateStream"]>[0]) {
      const vr = await ensureBackrunRuntime();
      await vr.ready();
      await vr.settled();
      const effectiveMode = replayInput.replayMode ?? input.provenance.replayMode;
      return replayHistoricalStateStream({
        bundle: replayInput.bundle,
        victimRuntime: vr,
        ...(effectiveMode ? { replayMode: effectiveMode } : {}),
        ...(replayInput.timingMode ? { timingMode: replayInput.timingMode } : {}),
        ...(replayInput.policy ? { policy: replayInput.policy } : {}),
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
        await vr.shutdown();
      }
      await blockScanRuntime.shutdown();
    },
  });
}
