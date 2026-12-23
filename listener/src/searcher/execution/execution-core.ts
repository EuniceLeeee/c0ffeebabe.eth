import {
  resolveBlockScanEarlyCoarseSubmit,
  resolveBlockScanSolverFinalSimTopN,
  resolveBlockScanSolverParallelCoarse,
  resolveBlockScanSolverTopKAfterP,
} from "../blockscan-solver-search-config.js";
import { readActivePermitMinimumBalanceWei } from "../../shared/submission-fees.js";
import {
  supportsBotVmNativeCoinbaseSweep,
  supportsBotVmV3FastOpcodes,
  supportsBotVmV4DynamicOpcodes,
  supportsBotVmV5DynamicSweep,
} from "../../shared/coinbase-bribe.js";
import { rawExecutionEntryEnabled, type BotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import { EthSimulateV1Simulator, executionSimulationOptions } from "../simulator/eth-simulate-v1.js";
import {
  PRODUCTION_EXECUTION_SETTINGS,
  PRODUCTION_STARTUP_PIPELINE_SETTINGS,
} from "../production-startup-package.mjs";
import { createBlockScanLiveAmountSelectorFactory } from "../simulator/blockscan-sim-amount-selector.js";
import type { BlockScanLiveStageSettings } from "../blockscan-live-stage-settings.js";
import type { BlockScanRuntimeLoopDependencies } from "../blockscan-runtime-loop.js";
import type { BlockScanAtomicPolicy } from "../runtime/live-blockscan-runtime.js";
import type { AdapterWorkControl } from "../adapter-work-intent.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";
import type { ReplayExecutionMode } from "../runtime/runtime-environment.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import {
  resolveExecutionLegOptimization,
  type ExecutionLegSessionHandle,
} from "./execution-leg-policy.js";
import { createExecutionLegSessionHandle } from "./execution-leg-session.js";
import {
  settleVerifiedExecution,
  type SettleVerifiedExecutionInput,
  type SettledExecutionDecision,
} from "./execution-settlement.js";
import { createSolverSearchSession } from "./solver-search-session.js";

type BlockScanExecution = Pick<Parameters<typeof createBlockScanLiveAmountSelectorFactory>[0],
  "record" | "simRejects" | "poolRevertAttributor"> & {
  readonly policy: BlockScanAtomicPolicy;
  readonly settings: Pick<BlockScanLiveStageSettings, "solverSearch" | "singleFunding">;
  readonly simulator?: EthSimulateV1Simulator;
  readonly diagnosticSelector?: "solver" | "sim";
  readonly trialConcurrencyCap?: number;
  readonly historicalReject?: BlockScanRuntimeLoopDependencies["isRouteSimRejected"];
};

export function backrunMinimumNet(env: NodeJS.ProcessEnv): bigint {
  const value = env.SEARCHER_BACKRUN_MIN_NET_WEI;
  if (!value) return 1_000_000_000_000n;
  if (!/^\d+$/.test(value)) throw new Error("invalid integer: SEARCHER_BACKRUN_MIN_NET_WEI");
  return BigInt(value);
}

export type BackrunChannelKind = "public-mempool" | "builder" | "mev-blocker" | "servo" | "mev-share" | "state-stream";
export type BackrunTargetBlockSpan = 1 | 2 | 3;

export const DEFAULT_VICTIM_BACKRUN_TARGET_BLOCK_SPAN: BackrunTargetBlockSpan = 3;

export function normalizeBackrunTargetBlockSpan(
  value: unknown,
  fallback: BackrunTargetBlockSpan = 1,
): BackrunTargetBlockSpan {
  if (value === 3) return 3;
  if (value === 2) return 2;
  if (value === 1) return 1;
  return fallback;
}

export function parseBackrunTargetBlockSpanEnv(
  raw: string | undefined,
  envName: string,
  defaultSpan: BackrunTargetBlockSpan = DEFAULT_VICTIM_BACKRUN_TARGET_BLOCK_SPAN,
): BackrunTargetBlockSpan {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return defaultSpan;
  if (trimmed === "1") return 1;
  if (trimmed === "2") return 2;
  if (trimmed === "3") return 3;
  const channelLabel =
    envName === "SEARCHER_PUBLIC_MEMPOOL_TARGET_BLOCK_SPAN"
      ? "public-mempool "
      : envName === "SEARCHER_MEV_BLOCKER_TARGET_BLOCK_SPAN"
        ? "mev-blocker "
        : envName === "SEARCHER_SERVO_TARGET_BLOCK_SPAN"
          ? "servo "
          : envName === "SEARCHER_MEV_SHARE_TARGET_BLOCK_SPAN"
            ? "mev-share "
            : "";
  throw new Error(
    `invalid backrun ${channelLabel}target block span: ${envName} (expected 1, 2, or 3, got ${JSON.stringify(trimmed)})`,
  );
}

export function backrunPolicy(env: NodeJS.ProcessEnv) {
  const bribeBps = Number((env.SEARCHER_BACKRUN_BRIBE_BPS ?? env.SEARCHER_BRIBE_BPS) || PRODUCTION_EXECUTION_SETTINGS.SEARCHER_BRIBE_BPS);
  const evalBudgetMs = Number(env.SEARCHER_BACKRUN_EVAL_BUDGET_MS || "450");
  if (!Number.isSafeInteger(bribeBps) || bribeBps < 0 || bribeBps > 9999) throw new Error("invalid backrun bribe bps");
  if (!Number.isSafeInteger(evalBudgetMs) || evalBudgetMs <= 0) throw new Error("invalid backrun evaluation budget");
  const defaultTargetBlockSpan = parseBackrunTargetBlockSpanEnv(
    env.SEARCHER_BACKRUN_TARGET_BLOCK_SPAN,
    "SEARCHER_BACKRUN_TARGET_BLOCK_SPAN",
    DEFAULT_VICTIM_BACKRUN_TARGET_BLOCK_SPAN,
  );
  const publicMempoolTargetBlockSpan = parseBackrunTargetBlockSpanEnv(
    env.SEARCHER_PUBLIC_MEMPOOL_TARGET_BLOCK_SPAN,
    "SEARCHER_PUBLIC_MEMPOOL_TARGET_BLOCK_SPAN",
    defaultTargetBlockSpan,
  );
  const mevBlockerTargetBlockSpan = parseBackrunTargetBlockSpanEnv(
    env.SEARCHER_MEV_BLOCKER_TARGET_BLOCK_SPAN,
    "SEARCHER_MEV_BLOCKER_TARGET_BLOCK_SPAN",
    defaultTargetBlockSpan,
  );
  const servoTargetBlockSpan = parseBackrunTargetBlockSpanEnv(
    env.SEARCHER_SERVO_TARGET_BLOCK_SPAN,
    "SEARCHER_SERVO_TARGET_BLOCK_SPAN",
    defaultTargetBlockSpan,
  );
  const mevShareTargetBlockSpan = parseBackrunTargetBlockSpanEnv(
    env.SEARCHER_MEV_SHARE_TARGET_BLOCK_SPAN,
    "SEARCHER_MEV_SHARE_TARGET_BLOCK_SPAN",
    defaultTargetBlockSpan,
  );
  const rawMaxCycles = env.SEARCHER_BACKRUN_MAX_CYCLES?.trim();
  const maxCyclesToEvaluate = rawMaxCycles
    ? Number(rawMaxCycles)
    : Number(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BACKRUN_MAX_CYCLES);
  if (!Number.isSafeInteger(maxCyclesToEvaluate) || maxCyclesToEvaluate < 1 || maxCyclesToEvaluate > 12) {
    throw new Error("invalid backrun max cycles: SEARCHER_BACKRUN_MAX_CYCLES");
  }
  const rawStateStreamMaxCycles = env.SEARCHER_STATE_STREAM_MAX_CYCLES?.trim();
  const stateStreamMaxCyclesToEvaluate = rawStateStreamMaxCycles
    ? Number(rawStateStreamMaxCycles)
    : Number(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STATE_STREAM_MAX_CYCLES);
  if (
    !Number.isSafeInteger(stateStreamMaxCyclesToEvaluate) ||
    stateStreamMaxCyclesToEvaluate < 1 ||
    stateStreamMaxCyclesToEvaluate > 6
  ) {
    throw new Error("invalid state-stream max cycles: SEARCHER_STATE_STREAM_MAX_CYCLES");
  }
  return Object.freeze({
    bribeBps,
    minNetProfitWei: backrunMinimumNet(env),
    evalBudgetMs,
    maxCyclesToEvaluate,
    stateStreamMaxCyclesToEvaluate,
    publicMempoolTargetBlockSpan,
    mevBlockerTargetBlockSpan,
    servoTargetBlockSpan,
    mevShareTargetBlockSpan,
  });
}

export interface ResolvedBackrunChannelConfig {
  readonly channel: BackrunChannelKind;
  readonly minNetProfitWei: bigint;
  readonly targetBlockSpan: BackrunTargetBlockSpan;
  readonly policySource: "production-env" | "recorded-bundle" | "diagnostic-override";
  readonly diagnosticOverridesApplied: readonly string[];
}

/**
 * Single authoritative Backrun/State-Stream channel policy resolver shared by Live triggers
 * and Historical Replay (R02/R03). Eliminates hardcoded `1_000_000_000_000n` floors and fixed
 * `targetBlockSpan: 1` mismatches between Live and Replay.
 */
export function resolveBackrunChannelConfig(input: {
  readonly channel: BackrunChannelKind;
  readonly env: NodeJS.ProcessEnv;
  readonly replayMode?: ReplayExecutionMode | "diagnostic-override";
  readonly claimEnabled?: boolean;
  readonly recordedMinNetProfitWei?: bigint;
  readonly recordedTargetBlockSpan?: BackrunTargetBlockSpan;
  readonly diagnosticOverrides?: {
    readonly minNetProfitWei?: bigint;
    readonly targetBlockSpan?: BackrunTargetBlockSpan;
  };
}): ResolvedBackrunChannelConfig {
  const base = backrunPolicy(input.env);
  const baseSpan: BackrunTargetBlockSpan =
    input.channel === "state-stream"
      ? 1
      : input.channel === "servo"
        ? base.servoTargetBlockSpan
        : input.channel === "mev-share"
          ? base.mevShareTargetBlockSpan
          : input.channel === "mev-blocker"
            ? base.mevBlockerTargetBlockSpan
            : base.publicMempoolTargetBlockSpan;

  let minNetProfitWei = input.recordedMinNetProfitWei ?? base.minNetProfitWei;
  let targetBlockSpan: BackrunTargetBlockSpan =
    input.channel === "state-stream"
      ? 1
      : input.recordedTargetBlockSpan !== undefined
        ? normalizeBackrunTargetBlockSpan(input.recordedTargetBlockSpan, baseSpan)
        : baseSpan;

  let policySource: ResolvedBackrunChannelConfig["policySource"] =
    input.recordedMinNetProfitWei !== undefined || input.recordedTargetBlockSpan !== undefined
      ? "recorded-bundle"
      : "production-env";
  const diagnosticOverridesApplied: string[] = [];

  if (input.replayMode === "diagnostic" || input.replayMode === "diagnostic-override") {
    if (input.diagnosticOverrides?.minNetProfitWei !== undefined) {
      minNetProfitWei = input.diagnosticOverrides.minNetProfitWei;
      diagnosticOverridesApplied.push("minNetProfitWei");
      policySource = "diagnostic-override";
    } else if (input.claimEnabled && input.recordedMinNetProfitWei === undefined && !input.env.SEARCHER_BACKRUN_MIN_NET_WEI) {
      minNetProfitWei = 1n;
      diagnosticOverridesApplied.push("minNetProfitWei(claim-diagnostic)");
      policySource = "diagnostic-override";
    }
    if (
      input.diagnosticOverrides?.targetBlockSpan !== undefined &&
      input.channel !== "state-stream"
    ) {
      targetBlockSpan = normalizeBackrunTargetBlockSpan(
        input.diagnosticOverrides.targetBlockSpan,
        targetBlockSpan,
      );
      diagnosticOverridesApplied.push("targetBlockSpan");
      policySource = "diagnostic-override";
    }
  }

  return Object.freeze({
    channel: input.channel,
    minNetProfitWei,
    targetBlockSpan,
    policySource,
    diagnosticOverridesApplied: Object.freeze(diagnosticOverridesApplied),
  });
}

/** One verified execution identity and profile per runtime. Independent simulator
 * instances keep mutable caches, pending batches and prefix state lane-local. */
export function createExecutionCore(input: {
  env: NodeJS.ProcessEnv;
  dryRun: boolean;
  rpcUrl: string;
  executor: string;
  owner: string;
  executorCode: string;
  override?: BotVmRuntimeCode;
  chainDiagnostics?: BotVmRuntimeCode;
}) {
  const { env, rpcUrl, executor, owner, executorCode, override, chainDiagnostics } = input;
  const rawEntry = rawExecutionEntryEnabled(env.SEARCHER_BOTVM_RAW_ENTRY);
  const options = executionSimulationOptions(env);
  const code = override?.code ?? executorCode;
  const nativeCoinbaseSweep = supportsBotVmNativeCoinbaseSweep(code);
  const fastV3Sweep = nativeCoinbaseSweep && supportsBotVmV3FastOpcodes(code);
  const v4DynamicOpcodes = supportsBotVmV4DynamicOpcodes(code);
  const v5DynamicSweep = nativeCoinbaseSweep && supportsBotVmV5DynamicSweep(code);
  // Immutable for this startup generation. The signer still checks the active permit independently.
  const walletFloorWei = input.dryRun ? undefined : readActivePermitMinimumBalanceWei(env.SEARCHER_LIVE_SESSION_PATH);
  // A BlockScan-only session must not validate dormant trigger settings.
  const backrunEnv = {
    SEARCHER_BACKRUN_BRIBE_BPS: env.SEARCHER_BACKRUN_BRIBE_BPS, SEARCHER_BRIBE_BPS: env.SEARCHER_BRIBE_BPS,
    SEARCHER_BACKRUN_EVAL_BUDGET_MS: env.SEARCHER_BACKRUN_EVAL_BUDGET_MS,
    SEARCHER_BACKRUN_MIN_NET_WEI: env.SEARCHER_BACKRUN_MIN_NET_WEI,
    SEARCHER_PUBLIC_MEMPOOL_TARGET_BLOCK_SPAN: env.SEARCHER_PUBLIC_MEMPOOL_TARGET_BLOCK_SPAN,
    SEARCHER_MEV_BLOCKER_TARGET_BLOCK_SPAN: env.SEARCHER_MEV_BLOCKER_TARGET_BLOCK_SPAN,
    SEARCHER_BACKRUN_TARGET_BLOCK_SPAN: env.SEARCHER_BACKRUN_TARGET_BLOCK_SPAN,
    SEARCHER_SERVO_TARGET_BLOCK_SPAN: env.SEARCHER_SERVO_TARGET_BLOCK_SPAN,
    SEARCHER_MEV_SHARE_TARGET_BLOCK_SPAN: env.SEARCHER_MEV_SHARE_TARGET_BLOCK_SPAN,
    SEARCHER_BACKRUN_MAX_CYCLES: env.SEARCHER_BACKRUN_MAX_CYCLES,
    SEARCHER_STATE_STREAM_MAX_CYCLES: env.SEARCHER_STATE_STREAM_MAX_CYCLES,
  };
  let backrun: ReturnType<typeof backrunPolicy> & { readonly walletFloorWei: typeof walletFloorWei } | undefined;
  return Object.freeze({
    executor, owner, code, rawEntry, options,
    walletFloorWei, nativeCoinbaseSweep, fastV3Sweep, v4DynamicOpcodes, v5DynamicSweep,
    resolveLegOptimization: resolveExecutionLegOptimization,
    openSolverSearchSession(params: Parameters<typeof createSolverSearchSession>[0]) {
      return createSolverSearchSession(params);
    },
    settleExecution(
      params: Omit<
        SettleVerifiedExecutionInput,
        "walletFloorWei" | "nativeSweepSupported" | "fastV3SweepSupported" | "dynamicShareSweepSupported" | "preferDynamicShareSweep" | "useRawEntry"
      > & {
        readonly walletFloorWei?: bigint;
        readonly nativeSweepSupported?: boolean;
        readonly fastV3SweepSupported?: boolean;
        readonly dynamicShareSweepSupported?: boolean;
        readonly preferDynamicShareSweep?: boolean;
        readonly useRawEntry?: boolean;
      },
    ): SettledExecutionDecision | null {
      const dynamicShareSweepSupported = params.dynamicShareSweepSupported ?? v5DynamicSweep;
      return settleVerifiedExecution({
        ...params,
        walletFloorWei: params.walletFloorWei ?? walletFloorWei,
        nativeSweepSupported: params.nativeSweepSupported ?? nativeCoinbaseSweep,
        fastV3SweepSupported: params.fastV3SweepSupported ?? fastV3Sweep,
        dynamicShareSweepSupported,
        preferDynamicShareSweep: params.preferDynamicShareSweep ?? dynamicShareSweepSupported,
        useRawEntry: params.useRawEntry ?? rawEntry,
      });
    },
    get backrun() {
      return backrun ??= Object.freeze({ ...backrunPolicy(backrunEnv), walletFloorWei });
    },
    createExecutionLegAuthority(deps: {
      readonly createSessionBackends: (
        source: CanonicalSource,
        control?: AdapterWorkControl,
      ) => {
        readonly openExactSession: (
          requiredEdgeIds: ReadonlySet<string>,
        ) => Promise<StrictProductionRuntimeSession>;
        readonly close: () => Promise<void>;
      };
    }) {
      return (source: CanonicalSource, control?: AdapterWorkControl): ExecutionLegSessionHandle => {
        const backends = deps.createSessionBackends(source, control);
        return createExecutionLegSessionHandle({
          source,
          executor,
          openExactSession: backends.openExactSession,
          onClose: backends.close,
        });
      };
    },
    createSimulator(replayUrl?: string) {
      if (replayUrl !== undefined && (!input.dryRun || new URL(replayUrl).hostname !== "127.0.0.1")) {
        throw new Error("historical simulation transport requires isolated loopback dry-run");
      }
      return new EthSimulateV1Simulator(
        replayUrl ?? rpcUrl,
        executor,
        owner,
        override,
        rawEntry,
        chainDiagnostics,
        { ...options, v4DynamicOpcodes },
      );
    },
    blockScan(params: BlockScanExecution) {
      const { policy, settings, simulator, simRejects, poolRevertAttributor, record, historicalReject } = params;
      const search = settings.solverSearch;
      const config = { ...policy, nativeCoinbaseSweep, fastV3Sweep, v5DynamicSweep };
      const simTrialConcurrency = Math.min(search.quoteConcurrency, params.trialConcurrencyCap ?? Infinity);
      const isRouteSimRejected = historicalReject === undefined ? simRejects.rejectsOpportunity
        : (opp: Parameters<typeof historicalReject>[0]) => historicalReject(opp) || simRejects.rejectsOpportunity(opp);
      return {
        simTrialConcurrency,
        loop: {
          v4DynamicOpcodes,
          isRouteSimRejected,
          isPoolSimRejected: simRejects.poolPredicate(),
          ...(params.diagnosticSelector === "solver" ? {} : {
            amountSelectorFactory: createBlockScanLiveAmountSelectorFactory({
              executor, quoteConcurrency: simTrialConcurrency, singleFunding: settings.singleFunding,
              simRejects, poolRevertAttributor, record,
              convertNonWethProfitToWeth: v4DynamicOpcodes && nativeCoinbaseSweep,
            }),
          }),
          solverGridHalfWidth: search.gridHalfWidth,
          solverAmountGrid: search.amountGrid,
          solverQuoteToleranceRawUnits: search.quoteToleranceRawUnits,
          solverGssMaxTries: search.gssMaxTries,
          solverQuoteConcurrency: search.quoteConcurrency,
          solverFinalSimTopN: resolveBlockScanSolverFinalSimTopN(env),
          solverParallelCoarseGrid: resolveBlockScanSolverParallelCoarse(env),
          solverTopKAfterP: resolveBlockScanSolverTopKAfterP(env),
          earlyCoarseSubmit: resolveBlockScanEarlyCoarseSubmit(env),
          profitMode: config.blockScanProfitMode, profitHaircutBps: config.profitHaircutBps,
          bribePaymentMode: config.bribePaymentMode, nativeCoinbaseSweep,
        },
        atomic: {
          config, walletAddress: owner, walletFloorWei, simRejects, poolRevertAttributor,
          lowerProfitableSimulation: simulator?.tryLowerProfitablePlan.bind(simulator),
        },
      };
    },
  });
}
