import {
  resolveBlockScanEarlyCoarseSubmit,
  resolveBlockScanSolverFinalSimTopN,
  resolveBlockScanSolverParallelCoarse,
  resolveBlockScanSolverTopKAfterP,
} from "../blockscan-solver-search-config.js";
import { readActivePermitMinimumBalanceWei } from "../../shared/submission-fees.js";
import { supportsBotVmNativeCoinbaseSweep, supportsBotVmV3FastOpcodes } from "../../shared/coinbase-bribe.js";
import { rawExecutionEntryEnabled, type BotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import { EthSimulateV1Simulator, executionSimulationOptions } from "../simulator/eth-simulate-v1.js";
import { PRODUCTION_EXECUTION_SETTINGS } from "../production-startup-package.mjs";
import { createBlockScanLiveAmountSelectorFactory } from "../simulator/blockscan-sim-amount-selector.js";
import type { BlockScanLiveStageSettings } from "../blockscan-live-stage-settings.js";
import type { BlockScanRuntimeLoopDependencies } from "../blockscan-runtime-loop.js";
import type { BlockScanAtomicPolicy } from "../runtime/live-blockscan-runtime.js";
import type { AdapterWorkControl } from "../adapter-work-intent.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";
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

export function backrunPolicy(env: NodeJS.ProcessEnv) {
  const bribeBps = Number((env.SEARCHER_BACKRUN_BRIBE_BPS ?? env.SEARCHER_BRIBE_BPS) || PRODUCTION_EXECUTION_SETTINGS.SEARCHER_BRIBE_BPS);
  const evalBudgetMs = Number(env.SEARCHER_BACKRUN_EVAL_BUDGET_MS || "450");
  if (!Number.isSafeInteger(bribeBps) || bribeBps < 0 || bribeBps > 9999) throw new Error("invalid backrun bribe bps");
  if (!Number.isSafeInteger(evalBudgetMs) || evalBudgetMs <= 0) throw new Error("invalid backrun evaluation budget");
  return Object.freeze({ bribeBps, minNetProfitWei: backrunMinimumNet(env), evalBudgetMs });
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
  // Immutable for this startup generation. The signer still checks the active permit independently.
  const walletFloorWei = input.dryRun ? undefined : readActivePermitMinimumBalanceWei(env.SEARCHER_LIVE_SESSION_PATH);
  // A BlockScan-only session must not validate dormant trigger settings.
  const backrunEnv = {
    SEARCHER_BACKRUN_BRIBE_BPS: env.SEARCHER_BACKRUN_BRIBE_BPS, SEARCHER_BRIBE_BPS: env.SEARCHER_BRIBE_BPS,
    SEARCHER_BACKRUN_EVAL_BUDGET_MS: env.SEARCHER_BACKRUN_EVAL_BUDGET_MS,
    SEARCHER_BACKRUN_MIN_NET_WEI: env.SEARCHER_BACKRUN_MIN_NET_WEI,
  };
  let backrun: ReturnType<typeof backrunPolicy> & { readonly walletFloorWei: typeof walletFloorWei } | undefined;
  return Object.freeze({
    executor, owner, code, rawEntry, options,
    walletFloorWei, nativeCoinbaseSweep, fastV3Sweep,
    resolveLegOptimization: resolveExecutionLegOptimization,
    openSolverSearchSession(params: Parameters<typeof createSolverSearchSession>[0]) {
      return createSolverSearchSession(params);
    },
    settleExecution(
      params: Omit<
        SettleVerifiedExecutionInput,
        "walletFloorWei" | "nativeSweepSupported" | "fastV3SweepSupported" | "useRawEntry"
      > & {
        readonly walletFloorWei?: bigint;
        readonly nativeSweepSupported?: boolean;
        readonly fastV3SweepSupported?: boolean;
        readonly useRawEntry?: boolean;
      },
    ): SettledExecutionDecision | null {
      return settleVerifiedExecution({
        ...params,
        walletFloorWei: params.walletFloorWei ?? walletFloorWei,
        nativeSweepSupported: params.nativeSweepSupported ?? nativeCoinbaseSweep,
        fastV3SweepSupported: params.fastV3SweepSupported ?? fastV3Sweep,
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
      return new EthSimulateV1Simulator(replayUrl ?? rpcUrl, executor, owner, override, rawEntry, chainDiagnostics, options);
    },
    blockScan(params: BlockScanExecution) {
      const { policy, settings, simulator, simRejects, poolRevertAttributor, record, historicalReject } = params;
      const search = settings.solverSearch;
      const config = { ...policy, nativeCoinbaseSweep, fastV3Sweep };
      const simTrialConcurrency = Math.min(search.quoteConcurrency, params.trialConcurrencyCap ?? Infinity);
      const isRouteSimRejected = historicalReject === undefined ? simRejects.rejectsOpportunity
        : (opp: Parameters<typeof historicalReject>[0]) => historicalReject(opp) || simRejects.rejectsOpportunity(opp);
      return {
        simTrialConcurrency,
        loop: {
          isRouteSimRejected,
          isPoolSimRejected: simRejects.poolPredicate(),
          ...(params.diagnosticSelector === "solver" ? {} : {
            amountSelectorFactory: createBlockScanLiveAmountSelectorFactory({
              executor, quoteConcurrency: simTrialConcurrency, singleFunding: settings.singleFunding,
              simRejects, poolRevertAttributor, record,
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
