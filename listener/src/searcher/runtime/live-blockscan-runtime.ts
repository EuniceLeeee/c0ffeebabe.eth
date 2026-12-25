import type { ExecutionLegSessionHandle } from "../execution/execution-leg-policy.js";
import { createExecutionCore } from "../execution/execution-core.js";
import { readPinnedWalletBalance } from "../../shared/pinned-wallet-balance.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deserialize } from "node:v8";
import { ethers } from "ethers";
import "../../shared/adapters/index.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  canPayBribeViaCoinbase,
  canUseFastV3WethSweep,
  resolveBribePaymentMode,
  resolveCoinbaseSweepGasOverhead,
  type BribePaymentMode,
} from "../../shared/coinbase-bribe.js";
import {
  canUseRawExecuteCalldata,
  dryRunBotVmCodeOverrideEnabled,
  installForkBotVm,
  loadBotVmRuntimeCode,
  rawExecutionEntryEnabled,
} from "../../shared/executor/botvm-executor.js";
import {
  evaluateVerifiedSettlement,
} from "../execution/execution-settlement.js";
import {
  resolveProfitMode,
  validatePositiveGrossProfitMode,
  type ProfitMode,
} from "../../shared/profit-mode.js";
import {
  AnvilStateBackend,
  StateCallAbortedError,
  type StateCallControl,
} from "../../shared/state/state-backend.js";
import { isLoopbackRpcUrl } from "../../shared/rpc/gzip-json-rpc-provider.js";
import { SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP } from "../simulator/state-stream-contracts.js";
import type { ResolvedPlanNode } from "../../shared/types/plan.js";
import { createAdapterFamilyExactQuoteCache } from "../adapter-family-exact-quote-cache.js";
import {
  executeFinalSimulationWork,
  normalizeTransactionOrigin,
  type AdapterWorkControl,
} from "../adapter-work-intent.js";
import { resolveBlockScanActivitySettings } from "../blockscan-activity-mode.js";
import { BlockScanActivityPrefetch } from "../blockscan-activity-prefetch.js";
import { createBlockScanActivityTransport } from "../blockscan-activity-transport.js";
import { BlockScanAmountReference } from "../blockscan-amount-reference.js";
import type { BufferedBlockScanBackrunStatePublisher } from "../blockscan-backrun-state-bridge.js";
import {
  bindVerifiedSqlNativePoolRestore,
  buildEffectiveMids,
  countEffectiveUsableQuotes,
  createEffectiveQuoteSessions,
  effectiveMidPairStatistics,
  effectiveMidRowCarried,
  effectiveMidStatusCounts,
  effectiveSearchPriceMembershipChanges,
  effectiveSearchPriceIds,
  resolveEffectiveAmountCascade,
  resolveEffectiveInputPathHops,
  type EffectiveMidSnapshot,
} from "../blockscan-effective-mid.js";
import {
  BLOCKSCAN_ENUMERATION_DEFAULTS,
  resolveHopPoolsPerPair,
  resolveHopTokensPerStep,
} from "../blockscan-enumeration-config.js";
import { initBlockScanEnumerationSolverTelemetry } from "../blockscan-enumeration-solver-telemetry.js";
import {
  effectiveEthPricing,
  ethViewStatistics,
  organizeEffectivePricing,
  publishedEffectiveIncrementalStatistics,
  resolveEthSignalPairsPerToken,
} from "../blockscan-eth-view.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import { resolveBlockScanFinalSimulationMethod } from "../blockscan-final-simulation-method.js";
import {
  CONTINUATION_RETAIN_WINDOW_BLOCKS,
  ContinuationMismatchError,
  LIVE_AUTO_CONTINUATION_MAX_LAG_BLOCKS,
  LivePricingContinuationStore,
  LivePricingContinuationWriter,
  computeEdgePricingDigests,
  liveContinuationEnabled,
  liveContinuationIdentity,
  reconcileContinuationAuxiliaryToReady,
  resolveCoherentBaselineProgramBinding,
  validateLiveContinuationAnchors,
  type EdgePricingDescriptorInput,
  type EdgePricingTouchInput,
} from "../blockscan-live-continuation.js";
import {
  resolveBlockScanLiveStageSettings,
  type BlockScanLiveStageSettings,
} from "../blockscan-live-stage-settings.js";
import {
  observedBlockStateRoot,
  observedBlockTopLevelTargets,
  observedBlockTxTargets,
  parseBlockScanObservedHeader,
  readBlockScanObservedHeader,
  type BlockScanObservedHeader,
  type ObservedBlockTxTarget,
} from "../blockscan-observed-header.js";
import {
  createInitialCatchupTracker,
  readCanonicalHeadFromProvider,
  type CanonicalHeadAnchor,
} from "./orderflow-listener-lifecycle.js";
import {
  awaitBlockScanDeadline,
  BlockScanPassDeadlineError,
} from "../blockscan-pass-deadline.js";
import {
  BlockScanPoolRevertAttributor,
  poolRevertFilterEnabled,
} from "../blockscan-pool-revert.js";
import { resolveBlockScanPricingSourceMode } from "../blockscan-pricing-source-mode.js";
import { collectReorgActivity } from "../blockscan-reorg-activity.js";
import {
  blockScanRouteId,
  blockScanRouteLocator,
} from "../blockscan-route-identity.js";
import {
  BlockScanRuntimeLoop,
  SourceSimulationWork,
  type BlockScanAtomicResult,
  type BlockScanExecutionWorker,
  type BlockScanFrozenTopologyDependencies,
  type BlockScanRuntimeLoopDependencies,
  type SourceSimulationFactory,
} from "../blockscan-runtime-loop.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import {
  BlockScanStartupCache,
  startupCacheNamespace,
} from "../blockscan-startup-cache.js";
import {
  StartupActivityCollector,
  startupCatchupSource,
  type ActivityRangeControl,
} from "../blockscan-startup-catchup.js";
import {
  createBlockScanStartupExecutionPreflight,
  type StartupExecutionPreflight,
} from "../blockscan-startup-execution-preflight.js";
import { createStartupNodeSimulation } from "../blockscan-startup-node-simulation.js";
import { JsonRpcBlockScanStateReadBackend } from "../blockscan-state-read-backend.js";
import {
  readBlockTouchedStateKeys,
  readRetainedBlockTouchedStateKeys,
  type BlockTouchedLog,
  type BlockTouchedProvider,
  type BlockTouchedReadOptions,
  type BlockTouchedStateKeyResolver,
} from "../blockscan-touched-state.js";
import { classifyVictimLogs, type ObservedLogLike } from "../backrun/victim-touch.js";
import { BlockScanTraceShadow } from "../blockscan-trace-shadow.js";
import {
  createWorkerBlockScanShadowTraceReader,
  resolveShadowTraceProjection,
} from "../blockscan-trace-shadow-worker.js";
import {
  blindProductionCalldataSha256,
  type BlindProductionOpportunityEvidence,
  type BlindProductionPrepareControl,
  type BlindProductionSourceHeadControl,
} from "../blind-production-audit.js";
import type { PreparedBlindProductionArtifacts } from "../blind-production-runtime.js";
import type { BlockScanCoreConfig } from "../detector/blockscan-scanner-core.js";
import { ClaimRegistry, loadRegisteredClaimFamiliesFromCatalog } from "../claim/claim-registry.js";
import { evaluateClaimOpportunities, type ClaimEvaluationReport } from "../claim/claim-candidate-source.js";
import { compileClaimExitRuntimeLeg } from "../claim/claim-exit-planner.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import type { EthSimulateV1PrefixCall } from "../simulator/eth-simulate-v1.js";
import {
  parseHotEngineMode,
  shouldDisableZombieR2LocalLoops,
  type HotEngineMode,
} from "../simulator/r2-local.js";
import {
  resolvePairedEnumerationBackend,
  resolveRustEnumerationScratchMb,
  resolveRustEnumerationThreads,
} from "../detector/blockscan-paired-enumerator.js";
import {
  resolveAllowProtocolRepeats,
  resolveAllowRepeatedPools,
  resolveAllowRepeatedTokens,
  resolvePairedEnumerationMethod,
} from "../detector/blockscan-paired-dfs.js";
import type { BlockScanOpportunity } from "../detector/detector.js";
import { writeEffectiveMidProgress } from "../effective-mid-progress-file.js";
import {
  evaluateEv,
  prepareEvEvaluation,
  selectBlockScanProfitEvaluation,
  snapshotEvBlockObservation,
  type EvBlockObservation,
} from "../ev-evaluator.js";
import {
  emitEvent,
  makeBlockScanOpportunityId,
  type SearcherEventContext,
} from "../events.js";
import {
  DryRunBundleRouter,
  dryRunSubmissionId,
  type BundleRouter,
  type BundleSubmission,
} from "../execution/bundle-router.js";
import { trackInclusion } from "../execution/inclusion-tracker.js";
import type { SubmissionCoordinator } from "../execution/submission-coordinator.js";
import {
  FinalSimulationWorkRuntimeError,
  type FinalSimulationWorkRuntime,
} from "../final-simulation-work-runtime.js";
import { DEFAULT_BRIBE_BPS } from "../live-envelope.js";
import { LiveRethReadPriority } from "../live-reth-read-priority.js";
import { liveDryRunEnabled } from "../live-signer.js";
import {
  buildMultiCreditProgramAliases,
  createLiveStartupExecutionPreflight,
  isBatchProbeCreditEdge,
  quoteLiveEffectiveDirection,
  resolveLiveSqlInputPathHops,
} from "../live-sql-pricing-admission.js";
import { createNodeStrictSourceSimulation } from "../node-strict-source-simulation.js";
import { PinnedRethQuoteBackend } from "../pinned-reth-quote-backend.js";
import { TemplatePlanner } from "../planner/planner.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { ProfitTokenValuation } from "../profit-token-valuation.js";
import {
  assertProtocolAcceptanceLaunchReady,
  resolveAcceptanceGateMode,
} from "../protocol-acceptance-receipt.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import { RevmFatalError, type RevmFatalReason } from "../revm-sim-client.js";
import { createRevmStrictSourceSimulation } from "../revm-strict-source-simulation.js";
import {
  isRpcQuotaExhaustedError,
  isRpcThrottleError,
  LiveRpcThrottleObservation,
} from "../rpc-throttle-guard.js";
import {
  selectedBlockScanAmountSimulation,
} from "../simulator/blockscan-sim-amount-selector.js";
import {
  BotVMSimulator,
  type SimulationResult,
} from "../simulator/botvm-simulator.js";
import {
  buildEthSimulateV1ExecutionInput,
  EthSimulateV1Simulator,
  ethSimulateV1AmountFeeBasis,
  getPreRefundInnerGasUsed,
  type EthSimulateV1SimulationResult,
} from "../simulator/eth-simulate-v1.js";
import { runFinalSimWithLowering } from "../simulator/final-sim-lowering.js";
import {
  createNodeFundingCache,
  loadNodeFundingCacheFromFile,
  saveNodeFundingCacheToFile,
  type NodeFundingCache,
} from "../simulator/node-input-funding.js";
import { NodeStrictClient, NodeStrictSharedCache } from "../simulator/node-strict-client.js";
export { createBlockScanLiveAmountSelectorFactory } from "../simulator/blockscan-sim-amount-selector.js";
import {
  defaultFinalVerifyFloorBps,
  shouldRunFinalVerify,
} from "../solver/final-verify-gate.js";
import { AnvilSolver, type ResolvedPlan } from "../solver/solver.js";
import { createSolverExecutionInputRecorder } from "../solver-execution-input-recorder.js";
import {
  collectActiveSqlTouchEdgeIds,
  initializeSqlLiveProducer,
  resolveVerifiedTouchBindingsFromEnvOrReceipt,
  scopeLoadedTouchBindingsToEdges,
} from "../sql-live-intake.js";
import {
  verifyDynamicTouchBindingChecks,
  type LoadedTouchBindingsTable,
} from "../parquet-edge-touch-bindings.js";
import { buildSqlPoolLegResolver } from "../sql-pool-leg-resolver.js";
import { isCapableSqlSourceTemplateLeg, isEnabledSqlExecutionLeg } from "../sql-execution-selectors.js";
import { buildSqlEdgeLiveProducer, sqlSelectorModules } from "../sql-edge-live-producer.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import { loadLiveSqlTables } from "../sql-live-tables.js";
import { createSqlSelectedAuthority, guardSqlSelectedAuthority } from "../sql-live-selected-authority.js";
import { prepareSqlSourceStartupInputs } from "../sql-startup-price-input.js";
import {
  priceCarryOutcomes,
  reportOptionalEffectiveCounts,
} from "../sql-pool-touch-counts.js";
import { assertSqlSourcePricePublication } from "../sql-selector-startup-check.js";
import {
  startupPriceSessions,
  type SqlStartupPriceTrials,
} from "../sql-startup-price-sessions.js";
import {
  DEFAULT_CREDIT_LIVE_MARKER_PATH,
  evaluateStandingGuard,
} from "../standing-guard.js";
import { buildSqlStrategyIntakeView } from "../strategy-views.js";
import { createStrictCentralAdapterRuntime } from "../strict-central-adapter-runtime.js";
import {
  StrictCurrentRuntimeCoordinator,
  type StrictSessionProvider,
  type StrictSessionRequest,
} from "../strict-current-runtime-coordinator.js";
import { PRODUCTION_STRICT_FAMILY_DECLARATIONS } from "../strict-production-family-declarations.js";
import {
  createStrictSourceFundingCache,
  type StrictProductionRuntimeRoot,
  type StrictProductionRuntimeSession,
  type StrictReadyFundingAsset,
  type StrictSourceFundingCache,
} from "../strict-production-runtime-session.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import { blockScanEdgeKey } from "../venues/blockscan-state-capability.js";
import { PRODUCTION_STRICT_VERIFIED_ACTORS } from "../venues/production-verified-actors.js";
import { defaultProgramBindingStore } from "../venues/selector-program-bindings.js";
import {
  buildSqlReadyPackage,
  type BuildSqlReadyInput,
  type ReadyPackageRef,
} from "./sql-ready-builder.js";

const DEFAULT_BLOCKSCAN_MAX_HOPS = BLOCKSCAN_ENUMERATION_DEFAULTS.maxHops;
const DEFAULT_BLOCKSCAN_CANDIDATES = BLOCKSCAN_ENUMERATION_DEFAULTS.maxCandidates;

export interface IsolatedRuntimeDirs {
  readonly readyDir: string;
  readonly logsDir: string;
  readonly stateDir: string;
}

export function assertIsolatedRuntimeDirs(dirs: IsolatedRuntimeDirs): IsolatedRuntimeDirs {
  const readyDir = resolve(dirs.readyDir);
  const logsDir = resolve(dirs.logsDir);
  const stateDir = resolve(dirs.stateDir);
  assert(isAbsolute(dirs.readyDir), "readyDir must be an absolute path");
  assert(isAbsolute(dirs.logsDir), "logsDir must be an absolute path");
  assert(isAbsolute(dirs.stateDir), "stateDir must be an absolute path");
  const list = [
    ["readyDir", readyDir],
    ["logsDir", logsDir],
    ["stateDir", stateDir],
  ] as const;
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const [labelA, pathA] = list[i]!;
      const [labelB, pathB] = list[j]!;
      assert(
        pathA !== pathB &&
          !pathA.startsWith(pathB + "/") &&
          !pathB.startsWith(pathA + "/"),
        `Isolated runtime directories ${labelA} (${pathA}) and ${labelB} (${pathB}) must not overlap`,
      );
    }
  }
  return Object.freeze({ readyDir, logsDir, stateDir });
}

export function serializeBigIntJson(value: unknown, space?: number): string {
  return JSON.stringify(
    value,
    (_key, item) => (typeof item === "bigint" ? item.toString() : item),
    space,
  );
}

export interface SerializedDryRunSubmission {
  readonly submissionId: string;
  readonly targetBlock: number;
  readonly mode: string | null;
  readonly profitMode: string;
  readonly profitToken: string | null;
  readonly expectedProfit: string;
  readonly expectedProfitEth: string | null;
  readonly bribeBps: number | null;
  readonly bribeWei: string | null;
  readonly bribePaymentMode?: BribePaymentMode;
  readonly minGuardProfitWeth?: string;
  readonly maxBaseFeePerGas: string | null;
  readonly gasUsed: string | null;
  readonly calldataSha256: string;
  readonly backrunCalldata: string;
  readonly safety: { readonly leavesStandingPosition: boolean; readonly authorized: boolean } | null;
}

export function serializeDryRunSubmission(
  bundle: BundleSubmission,
  botvmAddress?: string,
  defaultGasUsed = 12_000_000,
): SerializedDryRunSubmission {
  return Object.freeze({
    submissionId: dryRunSubmissionId(bundle, botvmAddress, defaultGasUsed),
    targetBlock: bundle.targetBlock,
    mode: bundle.mode ?? null,
    profitMode: resolveProfitMode(bundle.profitMode),
    profitToken: bundle.profitToken ?? null,
    expectedProfit: bundle.expectedProfit.toString(),
    expectedProfitEth: bundle.expectedProfitEth?.toString() ?? null,
    bribeBps: bundle.bribeBps ?? null,
    bribeWei: bundle.bribeWei?.toString() ?? null,
    bribePaymentMode: bundle.bribePaymentMode,
    minGuardProfitWeth: bundle.wethPayment?.minGuardProfitWeth?.toString(),
    maxBaseFeePerGas: bundle.maxBaseFeePerGas?.toString() ?? null,
    gasUsed: bundle.gasUsed === undefined ? null : bundle.gasUsed.toString(),
    calldataSha256: createHash("sha256")
      .update(Buffer.from(ethers.getBytes(bundle.backrunCalldata)))
      .digest("hex"),
    backrunCalldata: bundle.backrunCalldata,
    safety: bundle.safety ? { ...bundle.safety } : null,
  });
}

export async function readBlockHash(
  provider: ethers.JsonRpcProvider,
  blockNumber: number,
): Promise<string> {
  const block = await provider.getBlock(blockNumber);
  if (block?.hash !== null && block?.hash !== undefined) {
    return block.hash.toLowerCase();
  }
  const header = (await provider
    .send("eth_getHeaderByNumber", ["0x" + blockNumber.toString(16)])
    .catch(() => null)) as { hash?: unknown } | null;
  if (typeof header?.hash === "string" && header.hash.length > 0) {
    return header.hash.toLowerCase();
  }
  throw new Error(`missing canonical hash for block ${blockNumber}`);
}

export function buildBlockScanPricedTokens(): BlockScanCoreConfig["pricedTokens"] {
  return new Map([
    [ADDR.WETH.toLowerCase(), { maxBorrow: 2_000n * 10n ** 18n }],
    [ADDR.WBTC.toLowerCase(), { maxBorrow: 50n * 10n ** 8n }],
    [ADDR.USDC.toLowerCase(), { maxBorrow: 5_000_000n * 10n ** 6n }],
    [ADDR.USDT.toLowerCase(), { maxBorrow: 5_000_000n * 10n ** 6n }],
    [ADDR.DAI.toLowerCase(), { maxBorrow: 5_000_000n * 10n ** 18n }],
  ]);
}

export function formatBlockScanRing(opp: {
  affectedTokens?: string[];
  seedEdges: TokenEdge[];
}): string {
  return (opp.affectedTokens ?? opp.seedEdges.map((edge) => edge.tokenIn)).join("->");
}

export function formatBlockScanRouteKey(opp: { seedEdges: TokenEdge[] }): string {
  return blockScanRouteId(opp.seedEdges);
}

export function resolvedRouteSummary(root: ResolvedPlanNode): string {
  const route: string[] = [];
  const visit = (node: ResolvedPlanNode): void => {
    if (
      !node.adapterId.endsWith("-flash") &&
      node.adapterId !== "erc20-approve" &&
      node.adapterId !== "erc20-transfer" &&
      node.adapterId !== "assert-balance"
    ) {
      route.push(
        `${node.tokenIn.slice(0, 6)}->${node.tokenOut.slice(0, 6)}@${node.adapterId}`,
      );
    }
    for (const child of node.children) visit(child);
  };
  visit(root);
  return route.join(">");
}

function booleanEnvFlag(
  name: string,
  value: string | undefined,
  defaultValue: boolean,
): boolean {
  if (value === undefined) return defaultValue;
  if (value === "0") return false;
  if (value === "1") return true;
  throw new Error(`${name} must be 0 or 1`);
}

export function resolveBlockScanCoreConfig(
  env: NodeJS.ProcessEnv = process.env,
  maxHops = Number(env.SEARCHER_BLOCKSCAN_MAX_HOPS ?? DEFAULT_BLOCKSCAN_MAX_HOPS),
): BlockScanCoreConfig {
  const blockScanMaxHops = maxHops;
  const blockScanMinSpreadBps = Number(
    env.SEARCHER_BLOCKSCAN_MIN_SPREAD_BPS ?? BLOCKSCAN_ENUMERATION_DEFAULTS.minSpreadBps,
  );
  const deduplicateRotations =
    env.SEARCHER_BLOCKSCAN_DEDUP_ROTATIONS_ENABLED ??
    (BLOCKSCAN_ENUMERATION_DEFAULTS.deduplicateRotations ? "1" : "0");
  if (deduplicateRotations !== "0" && deduplicateRotations !== "1") {
    throw new Error("SEARCHER_BLOCKSCAN_DEDUP_ROTATIONS_ENABLED must be 0 or 1");
  }
  const prefixPruning =
    env.SEARCHER_BLOCKSCAN_PREFIX_PRUNING_ENABLED ??
    (BLOCKSCAN_ENUMERATION_DEFAULTS.prefixPruningEnabled ? "1" : "0");
  if (prefixPruning !== "0" && prefixPruning !== "1") {
    throw new Error("SEARCHER_BLOCKSCAN_PREFIX_PRUNING_ENABLED must be 0 or 1");
  }
  const rawDrawdown = env.SEARCHER_BLOCKSCAN_MAX_PREFIX_DRAWDOWN_BPS;
  const maxPrefixDrawdownBps = Number(
    rawDrawdown ?? BLOCKSCAN_ENUMERATION_DEFAULTS.maxPrefixDrawdownBps,
  );
  if (
    (rawDrawdown !== undefined && !/^\d+$/.test(rawDrawdown)) ||
    !Number.isSafeInteger(maxPrefixDrawdownBps) ||
    maxPrefixDrawdownBps < 0 ||
    maxPrefixDrawdownBps > 10_000
  ) {
    throw new Error("SEARCHER_BLOCKSCAN_MAX_PREFIX_DRAWDOWN_BPS must be an integer from 0 to 10000");
  }
  const enumerationMethod = resolvePairedEnumerationMethod(
    env.SEARCHER_BLOCKSCAN_ENUMERATION_METHOD,
  );
  const enumerationBackend = resolvePairedEnumerationBackend(
    env.SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND,
    env,
  );
  return {
    maxHops: blockScanMaxHops,
    deduplicateRotations: deduplicateRotations === "1",
    allowRepeatedPools: resolveAllowRepeatedPools(
      env.SEARCHER_BLOCKSCAN_ALLOW_REPEATED_POOLS_ENABLED,
    ),
    allowRepeatedTokens: resolveAllowRepeatedTokens(
      env.SEARCHER_BLOCKSCAN_ALLOW_REPEATED_TOKENS_ENABLED,
    ),
    allowProtocolRepeats: resolveAllowProtocolRepeats(
      env.SEARCHER_BLOCKSCAN_ALLOW_PROTOCOL_REPEATS_ENABLED,
    ),
    prefixPruningEnabled: prefixPruning === "1",
    maxPrefixDrawdownBps,
    enumerationMethod,
    enumerationBackend,
    rustEnumerationThreads:
      enumerationBackend === "rust"
        ? resolveRustEnumerationThreads(env.SEARCHER_BLOCKSCAN_RUST_THREADS)
        : 1,
    rustEnumerationScratchMb:
      enumerationBackend === "rust"
        ? resolveRustEnumerationScratchMb(env.SEARCHER_BLOCKSCAN_RUST_SCRATCH_MB)
        : BLOCKSCAN_ENUMERATION_DEFAULTS.rustScratchMb,
    ethSignalPairsPerToken: resolveEthSignalPairsPerToken(
      env.SEARCHER_BLOCKSCAN_ETH_SIGNAL_PAIRS_PER_TOKEN ??
        env.SEARCHER_BLOCKSCAN_USD_SIGNAL_PAIRS_PER_TOKEN,
    ),
    hopTokensPerStep: resolveHopTokensPerStep(env.SEARCHER_BLOCKSCAN_HOP_TOKENS_PER_STEP),
    hopPoolsPerPair: resolveHopPoolsPerPair(env.SEARCHER_BLOCKSCAN_HOP_POOLS_PER_PAIR),
    minSpreadBps: blockScanMinSpreadBps,
    requireDislocatedPair: true,
    exactAdmissionSpreadBps: Number(
      env.SEARCHER_BLOCKSCAN_EXACT_ADMISSION_SPREAD_BPS ??
        BLOCKSCAN_ENUMERATION_DEFAULTS.exactAdmissionSpreadBps,
    ),
    minCapitalFraction: Number(
      env.SEARCHER_BLOCKSCAN_MIN_CAPITAL_FRACTION ??
        BLOCKSCAN_ENUMERATION_DEFAULTS.minCapitalFraction,
    ),
    maxCandidates: Number(
      env.SEARCHER_BLOCKSCAN_MAX_CANDIDATES ?? DEFAULT_BLOCKSCAN_CANDIDATES,
    ),
    budgetMs: Number(
      env.SEARCHER_BLOCKSCAN_SCAN_BUDGET_MS ?? BLOCKSCAN_ENUMERATION_DEFAULTS.budgetMs,
    ),
    pricedTokens: buildBlockScanPricedTokens(),
  };
}

type BlockScanAmountSelectorFactory = NonNullable<
  BlockScanRuntimeLoopDependencies["amountSelectorFactory"]
>;

export function logBlockScanAmountEvent({
  source,
  workerIndex,
  event,
}: {
  source: Parameters<BlockScanAmountSelectorFactory>[0]["source"];
  workerIndex: number;
  event: Record<string, unknown>;
}): void {
  const t = event.type;
  if (
    process.env.SEARCHER_SIM_AMOUNT_VERBOSE !== "1" &&
    t !== "amount_search" &&
    t !== "p_revert_recorded" &&
    t !== "sim_amount_failure"
  ) {
    return;
  }
  try {
    console.log(
      `[searcher/sim-amount] ${JSON.stringify(
        {
          ...event,
          sourceBlock: source.number,
          generation: source.generation,
          workerIndex,
        },
        (_key, value) => (typeof value === "bigint" ? value.toString() : value),
      )}`,
    );
  } catch {
    /* Telemetry cannot alter amount selection. */
  }
}

export interface BlockScanAtomicPolicy {
  finalVerifyFloorBps: bigint;
  maxProfitBpsOfFlash: bigint;
  profitHaircutBps: number;
  bribeBps: number;
  bribeAllAboveGas: boolean;
  bribePaymentMode?: BribePaymentMode;
  nativeCoinbaseSweep?: boolean;
  fastV3Sweep?: boolean;
  v5DynamicSweep?: boolean;
  evGate: boolean;
  minNetEth: bigint;
  blockScanSubmit: boolean;
  inclusionWatchBlocks: number;
  dryRun: boolean;
  blockScanProfitMode: ProfitMode;
}

export function resolveBlockScanAtomicPolicy(
  env: NodeJS.ProcessEnv = process.env,
  finalVerifyMaxHops = Number(env.SEARCHER_BLOCKSCAN_MAX_HOPS ?? DEFAULT_BLOCKSCAN_MAX_HOPS),
): BlockScanAtomicPolicy {
  const quoteSafetyBps = BigInt(env.SEARCHER_QUOTE_SAFETY_BPS ?? "9999");
  const policy: BlockScanAtomicPolicy = {
    blockScanProfitMode: resolveProfitMode(env.SEARCHER_BLOCKSCAN_PROFIT_MODE),
    bribePaymentMode: resolveBribePaymentMode(env.SEARCHER_BRIBE_MODE),
    dryRun: liveDryRunEnabled(env),
    finalVerifyFloorBps: BigInt(
      env.SEARCHER_FINAL_VERIFY_FLOOR_BPS ??
        defaultFinalVerifyFloorBps(quoteSafetyBps, finalVerifyMaxHops).toString(),
    ),
    maxProfitBpsOfFlash: BigInt(env.SEARCHER_MAX_PROFIT_BPS_OF_FLASH ?? "10000"),
    profitHaircutBps: Number(env.SEARCHER_PROFIT_HAIRCUT_BPS ?? "0"),
    bribeBps: Number(env.SEARCHER_BRIBE_BPS ?? DEFAULT_BRIBE_BPS.toString()),
    bribeAllAboveGas: env.SEARCHER_BRIBE_ALL_ABOVE_GAS === "1",
    evGate: env.SEARCHER_EV_GATE === "1",
    minNetEth: BigInt(env.SEARCHER_MIN_NET_ETH ?? "0"),
    blockScanSubmit: env.SEARCHER_BLOCKSCAN_SUBMIT === "1",
    inclusionWatchBlocks: Number(env.SEARCHER_INCLUSION_WATCH_BLOCKS ?? "3"),
  };
  validatePositiveGrossProfitMode({ ...policy, profitMode: policy.blockScanProfitMode });
  return policy;
}

export function createLiveRuntimeStop({
  runtimeAbort,
  emitFatal,
  exit,
}: {
  runtimeAbort: AbortController;
  emitFatal: (kind: RevmFatalReason["kind"]) => void;
  exit: (code: number) => void;
}) {
  let drain: (() => Promise<void>) | undefined;
  let requestedCode: 0 | 1 | undefined;
  let started = false;
  let fatal = false;
  const request = (code: 0 | 1): void => {
    requestedCode = requestedCode === 1 || code === 1 ? 1 : 0;
    if (started || drain === undefined) return;
    started = true;
    void Promise.resolve()
      .then(drain)
      .then(
        () => exit(requestedCode!),
        () => exit(1),
      )
      .catch(() => {});
  };
  return Object.freeze({
    fatal(reason: RevmFatalReason): void {
      if (fatal) return;
      fatal = true;
      requestedCode = 1;
      if (!runtimeAbort.signal.aborted) runtimeAbort.abort(new RevmFatalError(reason));
      try {
        emitFatal(reason.kind);
      } catch {
        /* Reporting cannot prevent shutdown. */
      }
      request(1);
    },
    installDrain(value: () => Promise<void>): void {
      if (drain !== undefined) return;
      drain = value;
      if (requestedCode !== undefined) request(requestedCode);
    },
    shutdown: () => request(0),
    fail(error: Error): void {
      try {
        console.error(`[searcher/live] fatal: ${error instanceof Error ? error.message : String(error)}`);
      } catch {
        /* Reporting cannot prevent shutdown. */
      }
      if (!runtimeAbort.signal.aborted) runtimeAbort.abort(error);
      request(1);
    },
  });
}

export function createLiveSourceSimulationFactory(input: {
  readonly tracePolicy?: "allow" | "forbid";
  readonly simulationMethod?: "debug_traceCall" | "eth_simulateV1";
  readonly rpcUrl: string;
  readonly chainId: number;
  readonly allowExecutorCodeOverride?: boolean;
  readonly executablePath?: string;
  readonly scheduler?: Pick<RethTransportScheduler, "run">;
  readonly executor?: string;
  readonly timeoutMs: number;
  readonly runtimeAbort: AbortController;
  readonly onFatal: (reason: RevmFatalReason) => void;
  readonly sharedCache?: NodeStrictSharedCache;
  readonly fundingCache?: NodeFundingCache;
  readonly createClient?: Parameters<typeof createRevmStrictSourceSimulation>[0]["createClient"];
  readonly executorRuntimeCode?: Parameters<
    typeof createRevmStrictSourceSimulation
  >[0]["executorRuntimeCode"];
}): SourceSimulationFactory {
  const { rpcUrl, chainId, timeoutMs, runtimeAbort, onFatal, createClient } = input;
  const configuredTracePolicy = input.tracePolicy ?? process.env.SEARCHER_SIMULATION_TRACE_POLICY;
  if (
    configuredTracePolicy !== undefined &&
    configuredTracePolicy !== "allow" &&
    configuredTracePolicy !== "forbid"
  ) {
    throw new Error("SEARCHER_SIMULATION_TRACE_POLICY must be allow or forbid");
  }
  const fundingCache =
    input.fundingCache ??
    createNodeFundingCache({
      reuseBindingsAcrossBlocks: process.env.SEARCHER_NODE_FUNDING_PROCESS_SLOT_CACHE !== "0",
    });
  const sharedCache = input.sharedCache ?? new NodeStrictSharedCache();
  if (
    !Number.isSafeInteger(chainId) ||
    chainId <= 0 ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    throw new Error("invalid strict simulation chain or timeout");
  }
  return ({ source, control, onRpcThrottle }) => {
    if (runtimeAbort.signal.aborted) throw runtimeAbort.signal.reason;
    return createRevmStrictSourceSimulation({
      identity: { source, chainId, rpcUrl },
      preserveExecutorCode: !input.allowExecutorCodeOverride,
      ...(input.executorRuntimeCode === undefined
        ? {}
        : { executorRuntimeCode: input.executorRuntimeCode }),
      ...(input.allowExecutorCodeOverride &&
      input.executor &&
      input.executorRuntimeCode !== undefined
        ? { provisionedExecutor: input.executor }
        : {}),
      control: { ...control, signal: AbortSignal.any([runtimeAbort.signal, control.signal]) },
      executionGasLimit: 0x1000000,
      createClient:
        createClient ??
        (() =>
          new NodeStrictClient({
            timeoutMs,
            scheduler: input.scheduler,
            executor: input.executor,
            executorRuntimeCode: input.executorRuntimeCode,
            allowExecutorCodeOverride: input.allowExecutorCodeOverride,
            ...(input.simulationMethod === undefined
              ? {}
              : { simulationMethod: input.simulationMethod }),
            tracePolicy: configuredTracePolicy ?? "forbid",
            fundingCache,
            sharedCache,
            batchTopLevelV1: process.env.SEARCHER_NODE_TOP_LEVEL_V1_BATCH !== "0",
          })),
      onFatal(reason) {
        if (reason.kind === "rpc-throttle" && onRpcThrottle !== undefined) {
          onRpcThrottle(reason);
          return;
        }
        if (!runtimeAbort.signal.aborted) runtimeAbort.abort(new RevmFatalError(reason));
        onFatal(reason);
      },
    });
  };
}

export function createBlockScanPriceRuntime(input: {
  fixedEffectiveWethInput?: bigint;
  entryTokens?: ReadonlySet<string>;
  provider: ethers.JsonRpcProvider;
  rpcUrl: string;
  executor: string;
  transactionOrigin: string;
  strictRuntimeRoot: StrictProductionRuntimeRoot;
  sqlStartupTrials?: SqlStartupPriceTrials;
  checkStartupPrices?: (effective: EffectiveMidSnapshot, edges: readonly TokenEdge[]) => void;
  requireFreshStartupDirections?: () => ReadonlySet<string> | undefined;
  extraTouchedStateKeys?: () => ReadonlySet<string> | undefined;
  /** Production read-only pre-pricing force-refresh edge IDs (e.g. Rust SingleLegSelfHealer, cap 2,048). */
  getDynamicForceRefreshEdgeIds?: () => readonly string[];
  /** Captures pure on-chain block touched state keys BEFORE merging dynamic force-refresh keys. */
  onOnChainTouchedStateKeysObserved?: (keys: ReadonlySet<string>) => void;
  selectedAuthority?: (req: {
    purpose: StrictSessionRequest["purpose"];
    source: CanonicalSource;
    requiredEdgeIds: ReadonlySet<string>;
    control?: AdapterWorkControl;
    simulationTransport?: StrictSessionRequest["simulationTransport"];
  }) => Promise<StrictProductionRuntimeRoot | undefined>;
  blockScanRuntimeAbort: AbortController;
  blockScanRethTransportScheduler?: RethTransportScheduler;
  stateRpcBatchConcurrency?: number;
  blockScanCfg: BlockScanCoreConfig | undefined;
  skipEffectiveEthView?: boolean;
  isPoolSimRejected: (edge: TokenEdge) => boolean;
  /** Edges permanently excluded from static BlockScan pricing & routing (e.g. quarantined State-Stream standby edges). */
  staticDisabledEdgeIds?: ReadonlySet<string>;
  poolSimRejectVersion?: () => number;
  startupExecutionPreflight?: Pick<StartupExecutionPreflight, "run" | "reset"> &
    Partial<Pick<StartupExecutionPreflight, "quoteEffective">>;
  recordPricing: (
    publication: import("../strict-current-runtime-coordinator.js").StrictPricingPublication,
  ) => void;
  onPublicationObserverTiming?: (timing: {
    readonly sourceBlock: number;
    readonly sourceBlockHash: string;
    readonly generation: number;
    readonly kind: "baseline" | "delta";
    readonly recordPricingMs: number;
  }) => void;
}) {
  const {
    provider,
    strictRuntimeRoot,
    blockScanRuntimeAbort,
    blockScanRethTransportScheduler,
    blockScanCfg,
  } = input;
  const config = { rpcUrl: input.rpcUrl, botvmAddress: input.executor };
  const executionIdentity = {
    executor: input.executor,
    transactionOrigin: input.transactionOrigin,
  };
  const cascadeAmountChanges = resolveEffectiveAmountCascade(
    process.env.SEARCHER_BLOCKSCAN_EFFECTIVE_AMOUNT_CASCADE_ENABLED,
  );
  const blockScanRouteTelemetry = { recordPricing: input.recordPricing };
  const strictSessionCache = new Map<string, Promise<StrictProductionRuntimeSession>>();
  const sourceFundingCaches = new Map<string, StrictSourceFundingCache>();
  const strictExactQuoteCache = createAdapterFamilyExactQuoteCache();
  const getSourceFundingCache = (source: CanonicalSource): StrictSourceFundingCache => {
    const cacheKey = `${source.number}:${source.hash.toLowerCase()}:${source.generation}`;
    let cache = sourceFundingCaches.get(cacheKey);
    if (cache === undefined) {
      cache = createStrictSourceFundingCache(source);
      sourceFundingCaches.set(cacheKey, cache);
      while (sourceFundingCaches.size > 2) {
        const oldest = sourceFundingCaches.keys().next().value;
        if (oldest === undefined) break;
        sourceFundingCaches.delete(oldest);
      }
    }
    return cache;
  };
  const strictSessionFor: StrictSessionProvider = (
    request: StrictSessionRequest,
  ): Promise<StrictProductionRuntimeSession> => {
    if (blockScanRuntimeAbort.signal.aborted) throw blockScanRuntimeAbort.signal.reason;
    if (request.purpose === "coarse-pricing" && request.fundingAssets.length !== 0) {
      throw new Error("coarse-pricing strict session must not request Funding assets");
    }
    if (request.purpose === "exact-execution" && request.requiredEdgeIds === undefined) {
      throw new Error("exact-execution strict session requires requiredEdgeIds");
    }
    if (request.purpose === "exact-execution" && request.touchedPools !== undefined) {
      throw new Error("exact-execution strict session cannot use touchedPools as scope");
    }
    const source = request.source;
    if (
      request.purpose === "startup-price" &&
      (request.requiredEdgeIds === undefined ||
        request.fundingAssets.length ||
        request.touchedPools !== undefined)
    ) {
      throw Error(
        "startup-price session requires explicit leg scope and no funding or touched scope",
      );
    }
    const kind =
      request.purpose === "exact-execution" || request.purpose === "startup-price"
        ? "exact"
        : "pricing";
    const fundingAssets = request.fundingAssets;
    const fundingKey = [...new Set(fundingAssets.map((token) => token.toLowerCase()))]
      .sort()
      .join(",");
    const fundingFingerprint = createHash("sha256")
      .update(fundingKey)
      .digest("hex")
      .slice(0, 16);
    const touchedFingerprint =
      request.touchedPools === undefined
        ? "all"
        : createHash("sha256")
            .update([...request.touchedPools].sort().join(","))
            .digest("hex")
            .slice(0, 16);
    const requiredEdgeFingerprint =
      request.requiredEdgeIds === undefined
        ? "all-edges"
        : createHash("sha256")
            .update([...request.requiredEdgeIds].sort().join(","))
            .digest("hex")
            .slice(0, 16);
    const key =
      `${request.purpose}:${source.number}:${source.hash.toLowerCase()}:` +
      `${source.generation}:${fundingFingerprint}:${touchedFingerprint}:` +
      `${requiredEdgeFingerprint}`;
    const cacheable =
      request.exactCallBackend === undefined &&
      request.pricingCallBackend === undefined &&
      request.pricingCallCache === undefined &&
      request.simulationTransport === undefined;
    const incumbent = cacheable ? strictSessionCache.get(key) : undefined;
    if (incumbent !== undefined) {
      console.log("[strict-session-cache] hit key=" + key + " size=" + strictSessionCache.size);
      return incumbent;
    }
    console.log("[strict-session-cache] MISS key=" + key + " size=" + strictSessionCache.size);
    const runtime = createStrictCentralAdapterRuntime({
      provider,
      exactQuoteCache: strictExactQuoteCache,
      ...(request.simulationTransport === undefined
        ? {}
        : { simulator: request.simulationTransport }),
      generationFence: Object.freeze({
        assertCurrent(generation: number, candidate: CanonicalSource) {
          if (blockScanRuntimeAbort.signal.aborted) throw blockScanRuntimeAbort.signal.reason;
          if (
            generation !== source.generation ||
            candidate.number !== source.number ||
            candidate.hash.toLowerCase() !== source.hash.toLowerCase() ||
            candidate.generation !== source.generation
          ) {
            throw new Error("strict current-source generation is stale");
          }
        },
      }),
      verifiedActors: PRODUCTION_STRICT_VERIFIED_ACTORS,
      ...executionIdentity,
      ...(request.exactCallBackend === undefined
        ? {}
        : { exactCallBackend: request.exactCallBackend }),
      ...(request.pricingCallBackend === undefined
        ? {}
        : { producerCallBackend: request.pricingCallBackend }),
      ...(request.pricingCallCache === undefined
        ? {}
        : { producerCallCache: request.pricingCallCache }),
      ...(blockScanRethTransportScheduler === undefined
        ? {}
        : { transportScheduler: blockScanRethTransportScheduler }),
    });
    const createStartedAtMs = Date.now();
    const selectRoot =
      (request.purpose === "exact-execution" ||
        request.purpose === "source-n-runtime" ||
        request.purpose === "startup-price") &&
      request.requiredEdgeIds?.size &&
      input.selectedAuthority
        ? input.selectedAuthority({
            purpose: request.purpose,
            source,
            requiredEdgeIds: request.requiredEdgeIds,
            control: request.control,
            ...(request.simulationTransport === undefined
              ? {}
              : { simulationTransport: request.simulationTransport }),
          })
        : undefined;
    const sourceFundingCache =
      request.purpose === "exact-execution" && fundingAssets.length > 0
        ? getSourceFundingCache(source)
        : undefined;
    const created = Promise.resolve(selectRoot)
      .then((root) =>
        (root ?? strictRuntimeRoot).createSession({
          source,
          runtime,
          fundingAssets,
          kind,
          ...(request.control === undefined ? {} : { control: request.control }),
          ...(request.touchedPools === undefined
            ? {}
            : { touchedPools: request.touchedPools }),
          ...(request.requiredEdgeIds === undefined
            ? {}
            : { requiredEdgeIds: request.requiredEdgeIds }),
          ...(sourceFundingCache === undefined ? {} : { sourceFundingCache }),
        }),
      )
      .then(
        (session) => {
          console.log(
            `[searcher/strict-session-timing] ${JSON.stringify({
              purpose: request.purpose,
              status: "complete",
              sourceBlock: source.number,
              generation: source.generation,
              requestedFundingAssets: new Set(fundingAssets.map((token) => token.toLowerCase()))
                .size,
              ...session.creationTiming,
            })}`,
          );
          return session;
        },
        (error: unknown) => {
          console.log(
            `[searcher/strict-session-timing] ${JSON.stringify({
              purpose: request.purpose,
              status: "failed",
              sourceBlock: source.number,
              generation: source.generation,
              requestedFundingAssets: new Set(fundingAssets.map((token) => token.toLowerCase()))
                .size,
              totalMs: Math.max(0, Date.now() - createStartedAtMs),
              error: (error instanceof Error ? error.message : String(error))
                .replace(/\s+/g, " ")
                .slice(0, 160),
            })}`,
          );
          throw error;
        },
      );
    if (!cacheable) return created;
    let pending: Promise<StrictProductionRuntimeSession>;
    pending = created.finally(() => {
      if (strictSessionCache.get(key) === pending) {
        strictSessionCache.delete(key);
      }
    });
    strictSessionCache.set(key, pending);
    return pending;
  };
  const blockScanAmountReference = new BlockScanAmountReference();
  const multiCreditProgramAliases = buildMultiCreditProgramAliases();
  let cachedDisabledEdgesRef: readonly TokenEdge[] | undefined;
  let cachedReuseDisabledRef: ReadonlySet<string> | undefined;
  let cachedPoolRejectVersion: number | undefined;
  let cachedDisabledResult: ReadonlySet<string> | undefined;
  let cachedCreditEdgesSourceRef: readonly TokenEdge[] | undefined;
  let cachedCreditEdgesList: readonly TokenEdge[] = [];
  const getCreditEdges = (edges: readonly TokenEdge[]): readonly TokenEdge[] => {
    if (cachedCreditEdgesSourceRef === edges) return cachedCreditEdgesList;
    const filtered = edges.filter((e) => e.leavesStandingPosition && !isBatchProbeCreditEdge(e));
    if (Object.isFrozen(edges)) {
      cachedCreditEdgesSourceRef = edges;
      cachedCreditEdgesList = filtered;
    }
    return filtered;
  };
  const currentRuntimeCoordinator = new StrictCurrentRuntimeCoordinator(
    strictSessionFor,
    () => strictSessionCache.clear(),
    (publication) => {
      const observerStartedAt = performance.now();
      blockScanRouteTelemetry.recordPricing(publication);
      const recordPricingMs = performance.now() - observerStartedAt;
      input.onPublicationObserverTiming?.({
        sourceBlock: publication.snapshot.sourceBlock,
        sourceBlockHash: publication.snapshot.sourceBlockHash,
        generation: publication.snapshot.generation,
        kind: publication.kind,
        recordPricingMs,
      });
    },
    blockScanCfg === undefined
      ? undefined
      : async (pricing, control, pricingBackend, reuse, simulationTransport) => {
          const controller = new AbortController();
          const effectiveControl = {
            ...control,
            signal:
              control.signal === undefined
                ? controller.signal
                : AbortSignal.any([control.signal, controller.signal]),
          };
          const quoteTarget = reuse?.quoteGraph ?? pricing;
          const quoteEdges = reuse?.quoteGraph?.edges ?? pricing.graph.edges;
          const disabledEdgeIds = () => {
            const ver = input.poolSimRejectVersion?.();
            if (
              ver !== undefined &&
              Object.isFrozen(quoteEdges) &&
              cachedDisabledEdgesRef === quoteEdges &&
              cachedReuseDisabledRef === reuse?.disabledEdgeIds &&
              cachedPoolRejectVersion === ver
            ) {
              return cachedDisabledResult;
            }
            let poolDisabledEdgeIds: Set<string> | undefined;
            if (input.staticDisabledEdgeIds && input.staticDisabledEdgeIds.size > 0) {
              poolDisabledEdgeIds = new Set(reuse?.disabledEdgeIds);
              for (const id of input.staticDisabledEdgeIds) {
                poolDisabledEdgeIds.add(id);
              }
            }
            if (ver === undefined || ver > 0) {
              for (const edge of quoteEdges) {
                if (input.isPoolSimRejected(edge)) {
                  poolDisabledEdgeIds ??= new Set(reuse?.disabledEdgeIds);
                  poolDisabledEdgeIds.add(blockScanEdgeKey(edge));
                }
              }
            }
            const resolved = poolDisabledEdgeIds ?? reuse?.disabledEdgeIds;
            if (ver !== undefined && Object.isFrozen(quoteEdges)) {
              cachedDisabledEdgesRef = quoteEdges;
              cachedReuseDisabledRef = reuse?.disabledEdgeIds;
              cachedPoolRejectVersion = ver;
              cachedDisabledResult = resolved;
            }
            return resolved;
          };
          const source = Object.freeze({
            number: quoteTarget.sourceBlock,
            hash: quoteTarget.sourceBlockHash,
            generation: quoteTarget.generation,
          });
          const ownedBackend =
            pricingBackend === undefined
              ? new PinnedRethQuoteBackend(config.rpcUrl, source.hash, {
                  ...effectiveControl,
                  transportLane: "producer-bulk",
                  onSourceUnavailable: (error) => controller.abort(error),
                  onRpcThrottle: (error) => blockScanRuntimeAbort.abort(error),
                  scopeLabel: "effective mid",
                  allowSingleCallFallback: false,
                  maxBatchSize: process.env.SEARCHER_STARTUP_BATCH_BULK_MODE === "1" ? 256 : 64,
                  maxConcurrentBatches: input.stateRpcBatchConcurrency ?? 8,
                  retryRpcThrottle: true,
                  transportScheduler: blockScanRethTransportScheduler,
                })
              : undefined;
          try {
            const effectiveCallBackend = pricingBackend ?? ownedBackend!;
            const strictQuotes = createEffectiveQuoteSessions((requiredEdgeIds) =>
              strictSessionFor({
                purpose: input.startupExecutionPreflight?.quoteEffective
                  ? "startup-price"
                  : "exact-execution",
                source,
                simulationTransport,
                control: effectiveControl,
                fundingAssets: [],
                requiredEdgeIds,
                exactCallBackend: effectiveCallBackend,
                pricingCallBackend: effectiveCallBackend,
              }),
            );
            const sessions = startupPriceSessions({
              strict: strictQuotes,
              trials: input.sqlStartupTrials,
              source,
              executor: input.executor,
            });
            const maxInputPathHops = input.sqlStartupTrials
              ? resolveLiveSqlInputPathHops()
              : resolveEffectiveInputPathHops();
            console.log(
              `[searcher/effective-mid-start] sourceBlock=${source.number} samplingSource=effective-forward maxInputPathHops=${maxInputPathHops} cascadeAmountChanges=${cascadeAmountChanges}`,
            );
            const attemptedLegs = new Set<string>();
            let quoteAttempts = 0;
            let unkeyedAttempts = 0;
            let simulatedReturns = 0;
            let exactReturns = 0;
            let attemptsComplete = true;
            const build = (
              previous: EffectiveMidSnapshot | undefined,
              touchedStateKeys: ReadonlySet<string> | undefined,
            ) => {
              const pureOnChainTouched = reuse?.actualTouchedBeforeForcedRefresh ?? touchedStateKeys;
              if (pureOnChainTouched) {
                input.onOnChainTouchedStateKeysObserved?.(new Set<string>(pureOnChainTouched));
              }
              const extraTouched =
                previous && previous === reuse?.previous
                  ? input.extraTouchedStateKeys?.()
                  : undefined;
              const dynamicForceRefreshRaw =
                previous && previous === reuse?.previous && input.getDynamicForceRefreshEdgeIds
                  ? readBoundedDynamicForceRefreshEdgeIds(input.getDynamicForceRefreshEdgeIds)
                  : undefined;
              const dynamicForceRefresh =
                dynamicForceRefreshRaw && dynamicForceRefreshRaw.length > 0
                  ? resolveDynamicForceRefreshInputs(
                      dynamicForceRefreshRaw,
                      quoteEdges,
                      pricing.pricingStateKeyByEdgeKey,
                      SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP,
                    )
                  : undefined;
              const baseTouchedWithExtra =
                extraTouched && extraTouched.size > 0
                  ? new Set([...(touchedStateKeys ?? []), ...extraTouched])
                  : touchedStateKeys;
              const effectiveTouchedStateKeys =
                dynamicForceRefresh && dynamicForceRefresh.touchedStateKeys.size > 0
                  ? new Set([
                      ...(baseTouchedWithExtra ?? []),
                      ...dynamicForceRefresh.touchedStateKeys,
                    ])
                  : baseTouchedWithExtra;
              const staticRequireFresh =
                previous && previous === reuse?.previous
                  ? input.requireFreshStartupDirections?.()
                  : undefined;
              const effectiveRequireFreshEdgeIds =
                dynamicForceRefresh && dynamicForceRefresh.edgeIds.size > 0
                  ? staticRequireFresh && staticRequireFresh.size > 0
                    ? new Set([...staticRequireFresh, ...dynamicForceRefresh.edgeIds])
                    : dynamicForceRefresh.edgeIds
                  : staticRequireFresh;
              return buildEffectiveMids({
                pricing,
                quoteGraph: reuse?.quoteGraph,
                weth: ADDR.WETH,
                maxInputPathHops,
                entryTokens: input.entryTokens,
                fixedWethInput: input.fixedEffectiveWethInput,
                cascadeAmountChanges,
                previous,
                touchedStateKeys: effectiveTouchedStateKeys,
                disabledEdgeIds: disabledEdgeIds(),
                ...(reuse?.perBlockRefreshStateKeys
                  ? { perBlockRefreshStateKeys: reuse.perBlockRefreshStateKeys }
                  : {}),
                requireFreshEdgeIds: effectiveRequireFreshEdgeIds,
                ...(() => {
                  const observed = reuse?.actualTouchedBeforeForcedRefresh;
                  if (
                    !observed ||
                    !previous ||
                    previous !== reuse.previous ||
                    baseTouchedWithExtra !== reuse.touchedStateKeys
                  ) {
                    return {};
                  }
                  const plan =
                    previous.complete && !cascadeAmountChanges
                      ? strictRuntimeRoot.sqlPoolPriceRefreshPlan(observed, previous.source, source)
                      : undefined;
                  if (plan) {
                    const prewarmFn = (
                      simulationTransport as
                        | {
                            prewarmInputFunding?: (inv: {
                              readonly source: CanonicalSource;
                              readonly control?: AdapterWorkControl;
                              readonly callerAuthority: {
                                readonly executor: string;
                                readonly transactionOrigin: string;
                              };
                              readonly inputToken: string;
                            }) => Promise<void>;
                          }
                        | undefined
                    )?.prewarmInputFunding;
                    if (typeof prewarmFn === "function") {
                      const dirtyCreditTokens = new Set<string>();
                      for (const creditEdge of getCreditEdges(quoteEdges)) {
                        const cid = creditEdge.canonicalEdgeId;
                        if (cid) {
                          const priorStatus = previous.rows.get(cid)?.status;
                          if (
                            priorStatus === "missing-valuation" ||
                            priorStatus === "disabled-for-run" ||
                            priorStatus === "unsupported"
                          ) {
                            continue;
                          }
                        }
                        if (!plan.shouldRefresh(creditEdge)) continue;
                        const tok = creditEdge.tokenIn.toLowerCase();
                        if (/^0x[0-9a-f]{40}$/.test(tok) && !/^0x0{40}$/.test(tok)) {
                          dirtyCreditTokens.add(tok);
                        }
                      }
                      for (const inputToken of dirtyCreditTokens) {
                        void prewarmFn
                          .call(simulationTransport, {
                            source,
                            control: effectiveControl,
                            callerAuthority: executionIdentity,
                            inputToken,
                          })
                          .catch(() => {});
                      }
                    }
                    return {
                      poolPriceRefreshPlan: plan,
                      ...(reuse.reorgCommonAncestorNumber === undefined
                        ? {}
                        : { reorgCommonAncestorNumber: reuse.reorgCommonAncestorNumber }),
                    };
                  }
                  if (reuse.reorgCommonAncestorNumber !== undefined) return {};
                  return {
                    historicalRankingPolicy: strictRuntimeRoot.historicalRankingPolicy(
                      observed,
                      previous.source,
                      source,
                    ),
                    forcedRefresh: {
                      actualTouched: observed,
                      isOnTouchVariant: (edge: TokenEdge, key: string, variantId: string) =>
                        strictRuntimeRoot.isOnTouchReceiptVariant(edge, key, variantId),
                    },
                  };
                })(),
                gasCostWei: blockScanAmountReference.estimateGasCost(source),
                enumerationSpreadBps: blockScanCfg.minSpreadBps,
                control: effectiveControl,
                concurrency: 1024,
                onProgress:
                  reuse?.previous !== undefined
                    ? undefined
                    : (progress) => {
                        try {
                          writeEffectiveMidProgress(
                            process.env.SEARCHER_EVENTS_PATH ?? "",
                            progress,
                          );
                        } catch {
                          console.error("[searcher/effective-mid-progress] snapshot_write_failed");
                        }
                        console.log(
                          `[searcher/effective-mid-progress] ${JSON.stringify(progress)}`,
                        );
                      },
                prepareQuote: sessions.prepareQuote,
                quote: async (request) => {
                  if (attemptsComplete) {
                    try {
                      quoteAttempts++;
                      const id = request.edge.canonicalEdgeId;
                      if (id) attemptedLegs.add(id);
                      else unkeyedAttempts++;
                    } catch {
                      attemptsComplete = false;
                    }
                  }
                  const startedAtMs = Date.now();
                  let status = "failed";
                  try {
                    return await quoteLiveEffectiveDirection({
                      request,
                      source,
                      maxInputPathHops,
                      entryTokens: input.entryTokens,
                      quoteEdges,
                      control: effectiveControl,
                      executor: config.botvmAddress,
                      steadyState:
                        process.env.SEARCHER_STARTUP_BATCH_BULK_MODE === "1"
                          ? false
                          : reuse?.previous !== undefined,
                      startupExecutionPreflight: input.startupExecutionPreflight,
                      sessions,
                      strictQuotes,
                      multiCreditProgramAliases,
                      onResultKind: (kind) => {
                        if (kind === "simulated") {
                          status = "simulated";
                          simulatedReturns++;
                        } else {
                          status = "returned";
                          exactReturns++;
                        }
                      },
                    });
                  } finally {
                    try {
                      if (
                        process.env.SEARCHER_VERBOSE_QUOTE_LOGS === "1" &&
                        reuse?.previous !== undefined
                      ) {
                        console.log(
                          `[searcher/effective-quote-timing] ${JSON.stringify({
                            sourceBlock: source.number,
                            sourceBlockHash: source.hash,
                            generation: source.generation,
                            edgeId: blockScanEdgeKey(request.edge),
                            adapterId: request.edge.adapterId,
                            startedAtMs,
                            wallMs: Date.now() - startedAtMs,
                            status,
                            aborted: effectiveControl.signal.aborted,
                          })}`,
                        );
                      }
                    } catch {
                      /* Diagnostics cannot change a quote result or cancellation. */
                    }
                  }
                },
              });
            };
            const runBuildWithBindingFlush = (
              previous: EffectiveMidSnapshot | undefined,
              touchedStateKeys: ReadonlySet<string> | undefined,
            ) =>
              previous !== undefined
                ? defaultProgramBindingStore.withBackgroundDeferredFlush(() =>
                    build(previous, touchedStateKeys),
                  )
                : defaultProgramBindingStore.withDeferredFlush(() =>
                    build(previous, touchedStateKeys),
                  );
            let effective = await runBuildWithBindingFlush(reuse?.previous, reuse?.touchedStateKeys);
            let effectiveBuildWallMs = effective.wallMs;
            const preflightStarted = Date.now();
            if (
              input.startupExecutionPreflight &&
              (await input.startupExecutionPreflight.run({
                effective,
                edges: quoteEdges,
                control: effectiveControl,
                prepareQuote: sessions.prepareQuote,
                sessionFor: sessions.sessionFor,
              }))
            ) {
              effective = await runBuildWithBindingFlush(effective, new Set());
              effectiveBuildWallMs += effective.wallMs;
            }
            if (effective.complete) input.checkStartupPrices?.(effective, quoteEdges);
            const verboseEffectiveDiagnostics =
              reuse?.previous === undefined || process.env.SEARCHER_VERBOSE_QUOTE_LOGS === "1";
            reportOptionalEffectiveCounts(
              () => ({
                sourceBlock: source.number,
                sourceBlockHash: source.hash,
                generation: source.generation,
                samplingSource: "effective-forward",
                maxInputPathHops: effective.maxInputPathHops,
                reference: effective.reference,
                referenceWethInput: effective.referenceWethInput.toString(),
                complete: effective.complete,
                wallMs: effectiveBuildWallMs,
                startupExecutionAndInvalidationMs: Date.now() - preflightStarted,
                cascadeAmountChanges,
                localQuoteCache: strictExactQuoteCache.snapshot(),
                ...(verboseEffectiveDiagnostics
                  ? priceCarryOutcomes(effective.rows, reuse?.previous?.rows, (row) =>
                      effectiveMidRowCarried(effective, row),
                    )
                  : {}),
                previousEffectiveSource: reuse?.previous?.source ?? null,
                quoteWork: attemptsComplete
                  ? {
                      attemptedPublicLegs: attemptedLegs.size,
                      logicalAttempts: quoteAttempts,
                      unkeyedAttempts,
                      simulatedReturns,
                      exactReturns,
                      failedAttempts: quoteAttempts - exactReturns - simulatedReturns,
                    }
                  : { coverage: "unavailable" },
                ...(verboseEffectiveDiagnostics
                  ? effectiveMidPairStatistics(effective)
                  : effectiveMidStatusCounts(effective)),
              }),
              (line) => console.log(line),
            );
            return effective;
          } finally {
            await ownedBackend?.closeAndDrain();
          }
        },
    strictExactQuoteCache,
    blockScanCfg === undefined || input.skipEffectiveEthView === true
      ? undefined
      : (pricing) => {
          const start = Date.now();
          const organized = organizeEffectivePricing(
            pricing,
            blockScanCfg.ethSignalPairsPerToken,
            blockScanCfg.allowRepeatedPools,
          );
          const { view } = effectiveEthPricing(
            organized,
            blockScanCfg.ethSignalPairsPerToken,
            blockScanCfg.allowRepeatedPools,
          );
          try {
            const incStats = publishedEffectiveIncrementalStatistics(organized);
            const verboseViewDiagnostics =
              incStats?.fullBuild !== false || process.env.SEARCHER_VERBOSE_QUOTE_LOGS === "1";
            console.log(
              `[searcher/effective-eth-view] ${JSON.stringify({
                sourceBlock: organized.sourceBlock,
                sourceBlockHash: organized.sourceBlockHash,
                generation: organized.generation,
                algorithm:
                  blockScanCfg.enumerationMethod === "joint-dfs"
                    ? "joint-dfs"
                    : blockScanCfg.enumerationMethod === "layered"
                      ? "paired-layered"
                      : "paired-dfs",
                reference: "WETH wei per token raw unit; effective-only <=3-hop valuation",
                ...(verboseViewDiagnostics
                  ? ethViewStatistics(view, blockScanCfg.minSpreadBps)
                  : {
                      quotedDirections: view.quotes.length,
                      referenceEthTokens: view.referenceEthPerRaw.size,
                      incremental: incStats,
                      comparableTokens: view.comparableTokens,
                      signalPairsPerToken: view.signalPairsPerToken,
                      allowRepeatedPools: view.allowRepeatedPools,
                      thresholdBps: blockScanCfg.minSpreadBps,
                      missingBuyReference: view.missingBuyReference,
                      missingSellReference: view.missingSellReference,
                    }),
                wallMs: Date.now() - start,
              })}`,
            );
          } catch {
            /* Diagnostics cannot invalidate an organized publication. */
          }
          return organized;
        },
  );
  return { strictSessionFor, currentRuntimeCoordinator, blockScanAmountReference };
}

const inFlightUncachedHeadReads = new WeakMap<
  ethers.JsonRpcProvider,
  Map<string, Promise<{ number: number; hash: string; feeObservation?: EvBlockObservation }>>
>();

export async function readUncachedLatestBlock(
  provider: ethers.JsonRpcProvider,
  blockTag: "latest" | number = "latest",
): Promise<{ number: number; hash: string; feeObservation?: EvBlockObservation }> {
  const key = blockTag === "latest" ? "latest" : ethers.toQuantity(blockTag);
  let byTag = inFlightUncachedHeadReads.get(provider);
  const existing = byTag?.get(key);
  if (existing !== undefined) return existing;
  const pending = (async () => {
    const block = (await provider.send("eth_getBlockByNumber", [key, false])) as {
      number?: unknown;
      hash?: unknown;
      timestamp?: unknown;
      baseFeePerGas?: unknown;
      gasUsed?: unknown;
      gasLimit?: unknown;
    } | null;
    if (
      typeof block?.number !== "string" ||
      typeof block.hash !== "string" ||
      !ethers.isHexString(block.hash, 32)
    ) {
      throw new Error("latest block response missing a valid number/hash");
    }
    const number = ethers.toNumber(block.number);
    const hash = block.hash.toLowerCase();
    const quantity = (value: unknown): bigint | undefined =>
      typeof value === "string" && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(value)
        ? BigInt(value)
        : undefined;
    const timestamp = quantity(block.timestamp);
    const feeObservation = snapshotEvBlockObservation(
      {
        number,
        hash,
        timestamp: timestamp === undefined ? undefined : Number(timestamp),
        baseFeePerGas: quantity(block.baseFeePerGas),
        gasUsed: quantity(block.gasUsed),
        gasLimit: quantity(block.gasLimit),
      },
      number,
      hash,
    );
    return { number, hash, ...(feeObservation === undefined ? {} : { feeObservation }) };
  })().finally(() => {
    const current = inFlightUncachedHeadReads.get(provider);
    if (current?.get(key) === pending) {
      current.delete(key);
    }
  });
  if (!byTag) {
    byTag = new Map();
    inFlightUncachedHeadReads.set(provider, byTag);
  }
  byTag.set(key, pending);
  return pending;
}

export interface BlockScanFinalSimEvTelemetry {
  readonly sourceBlock: number;
  readonly sourceBlockHash: string;
  readonly sourceGeneration: number;
  readonly simWallMs: number;
  readonly prepWallMs: number;
  readonly joinWallMs: number;
  readonly pipelineWallMs: number;
  readonly overlapMs: number;
  readonly remainingEVWaitMs: number;
  readonly canonicalCheckMs: number;
  readonly initialHeaderReused: boolean;
  readonly simulationFeeBasisUsed: boolean;
  readonly oraclePrefetched: boolean;
  readonly finalCanonicalCheckPerformed: boolean;
}

const inFlightDecisionHeadReads = new WeakMap<
  object,
  Map<string, Promise<Awaited<ReturnType<typeof readUncachedLatestBlock>>>>
>();

function coalescedReadUncachedDecisionHead(
  provider: Parameters<typeof readUncachedLatestBlock>[0],
  target: Parameters<typeof readUncachedLatestBlock>[1],
): Promise<Awaited<ReturnType<typeof readUncachedLatestBlock>>> {
  let perProvider = inFlightDecisionHeadReads.get(provider);
  if (!perProvider) {
    perProvider = new Map();
    inFlightDecisionHeadReads.set(provider, perProvider);
  }
  const key = String(target);
  const existing = perProvider.get(key);
  if (existing) return existing;
  const pending = readUncachedLatestBlock(provider, target).finally(() => {
    if (perProvider?.get(key) === pending) {
      perProvider.delete(key);
    }
  });
  perProvider.set(key, pending);
  return pending;
}

export async function maybeSubmitBlockScanAtomic(params: {
  historicalReadOnly?: boolean;
  historicalExecutionMode?: "source-block";
  observedSourceHeader?: BlockScanObservedHeader;
  /** Explicit dry-run replay recording mode: keeps submission disabled while executing full standing-guard, submissionCoordinator, and DryRunBundleRouter adjudication. */
  dryRunRecordOnly?: boolean;
  onHistoricalEv?: (input: {
    bribePaymentMode: BribePaymentMode;
    minGuardProfitWeth?: bigint;
    paymentUnavailable: boolean;
    evaluation: Awaited<ReturnType<typeof evaluateEv>>;
    calldata: string;
  }) => void;
  config: BlockScanAtomicPolicy;
  provider: ethers.JsonRpcProvider;
  walletAddress?: string;
  walletFloorWei?: bigint;
  finalSimulationRuntime: FinalSimulationWorkRuntime<ResolvedPlan, SimulationResult>;
  lowerProfitableSimulation?: (
    plan: ResolvedPlan,
    sim: SimulationResult,
    control: { signal: AbortSignal; deadlineAtMs: number },
  ) => Promise<SimulationResult>;
  sourceGeneration: number;
  bundleRouter: Pick<BundleRouter, "submit">;
  submissionCoordinator: Pick<SubmissionCoordinator, "offer">;
  opp: BlockScanOpportunity;
  resolved: ResolvedPlan;
  sourceBlock: number;
  ring: string;
  protoRing: boolean;
  plans: number;
  passDeadlineAtMs: number;
  simRejects: BlockScanSimRejectCache;
  poolRevertAttributor?: BlockScanPoolRevertAttributor;
  onSuccessfulSimulation?: (
    sample: Parameters<BlockScanAmountReference["recordSimulation"]>[0],
  ) => void;
  profitTokenValuation: ProfitTokenValuation;
  sourceBlockHash: string;
  signal: AbortSignal;
  onFinalSimStart?: (startedAtMs: number) => void;
  onFinalSimEvTelemetry?: (event: BlockScanFinalSimEvTelemetry) => void;
  collectBlindAudit: boolean;
  strategyVersions: {
    strategy_view_version: string;
    blockscan_view_hash: string;
  };
}): Promise<BlockScanAtomicResult> {
  if (
    params.historicalExecutionMode !== undefined &&
    (params.historicalExecutionMode !== "source-block" || !params.historicalReadOnly)
  ) {
    throw new Error("source-block execution requires historical read-only mode");
  }
  if (params.historicalReadOnly && (!params.config.dryRun || params.config.blockScanSubmit)) {
    throw new Error("historical block-scan requires dry-run with submission disabled");
  }
  if (
    params.dryRunRecordOnly &&
    (!params.config.dryRun ||
      params.config.blockScanSubmit ||
      !(params.bundleRouter instanceof DryRunBundleRouter))
  ) {
    throw new Error(
      "dry-run record-only mode requires DryRunBundleRouter with submission disabled",
    );
  }
  const timing = {
    finalSimMs: 0,
    evMs: 0,
    finalSimStartedAtMs: null as number | null,
    finalSimFinishedAtMs: null as number | null,
    evStartedAtMs: null as number | null,
    evFinishedAtMs: null as number | null,
  };
  let evStartedAt: number | null = null;
  let pipelineStartedAt: number | null = null;
  let simStartedAt: number | null = null;
  let simFinishedAt: number | null = null;
  let prepStartedAt: number | null = null;
  let prepFinishedAt: number | null = null;
  let joinedAt: number | null = null;
  let evPreparedAt: number | null = null;
  let canonicalCheckMs = 0;
  let initialHeaderReused = false;
  let simulationFeeBasisUsed = false;
  let oraclePrefetched = false;
  let finalCanonicalCheckPerformed = false;
  let finalSimStatus: BlockScanAtomicResult["finalSimStatus"] = "not-run";
  let selectedProfitMode = params.config.blockScanProfitMode;
  let submissionAttempted = false;
  let auditSimulation: BlindProductionOpportunityEvidence["simulation"] | null =
    params.collectBlindAudit
      ? {
          executed: false,
          success: false,
          profitRaw: "0",
          gasUsed: "0",
          calldataSha256: blindProductionCalldataSha256("0x"),
          standingPosition: params.opp.leavesStandingPosition,
        }
      : null;
  let auditEv: BlindProductionOpportunityEvidence["ev"] | null = params.collectBlindAudit
    ? {
        executionStatus: "not_run",
        decision: "reject",
        reason: "not_reached",
      }
    : null;
  const recordAuditEv = (value: BlindProductionOpportunityEvidence["ev"]): void => {
    if (params.collectBlindAudit) auditEv = value;
  };
  const closeEvTiming = (): void => {
    if (evStartedAt === null) return;
    timing.evMs += Math.max(0, performance.now() - evStartedAt);
    timing.evFinishedAtMs = Date.now();
    evStartedAt = null;
  };
  const finish = (
    decision: string,
    submitted = false,
    terminalForQuoteSet = true,
  ): BlockScanAtomicResult => {
    closeEvTiming();
    const terminalAuditEv =
      auditEv?.reason === "not_reached" ? { ...auditEv, reason: decision } : auditEv;
    return {
      decision,
      submitted,
      submissionAttempted,
      profitMode: selectedProfitMode,
      terminalForQuoteSet,
      finalSimStatus,
      audit:
        auditSimulation && terminalAuditEv
          ? {
              simulation: auditSimulation,
              ev: terminalAuditEv,
            }
          : null,
      timing: { ...timing },
    };
  };
  const {
    config,
    provider,
    finalSimulationRuntime,
    sourceGeneration,
    bundleRouter,
    submissionCoordinator,
    opp,
    resolved,
    sourceBlock,
    ring,
    protoRing,
    plans,
    passDeadlineAtMs,
    simRejects,
    profitTokenValuation,
    sourceBlockHash,
    signal,
    collectBlindAudit,
    strategyVersions,
  } = params;
  if (signal.aborted) {
    throw signal.reason ?? new Error("block-scan atomic execution aborted");
  }
  const route = resolvedRouteSummary(resolved.root);
  const routeId = blockScanRouteId(opp.seedEdges);
  const opportunityId = makeBlockScanOpportunityId({
    sourceBlock,
    cycleId: opp.cycleId,
    startToken: opp.flashToken,
    seedPools: opp.seedEdges.map((edge) => edge.target),
  });
  const eventBase = (targetBlock: number) => ({
    profit_mode: selectedProfitMode,
    opportunity_id: opportunityId,
    route_id: routeId,
    target_block: targetBlock,
    opportunity_kind: "block-scan-arb" as const,
    source_block: sourceBlock,
    cycle_id: opp.cycleId,
    cycle_fingerprint: opp.cycleFingerprint,
    strategy_view_used: "blockscan" as const,
    strategy_view_version: strategyVersions.strategy_view_version,
    blockscan_view_hash: strategyVersions.blockscan_view_hash,
    seed_venues: opp.seedEdges.map((edge) => edge.adapterId),
    path_id: route,
    template_id: resolved.templateName,
  });
  const drop = (
    targetBlock: number,
    stage: string,
    reason: string,
    error?: string,
    ev?: {
      expected_profit_eth: string;
      gas_cost_eth: string;
      bid_eth: string;
      net_ev_wei: string;
      eth_usd: number | null;
      eth_usd_round_id: string | null;
      eth_usd_updated_at: string | null;
      max_base_fee_per_gas: string;
      decision_parent_hash: string | null;
    },
  ): void => {
    emitEvent({
      type: "pipeline_dropped",
      ...eventBase(targetBlock),
      stage,
      reason,
      error,
      plans,
      ...ev,
    });
  };

  const flashBasisForProfitBps =
    resolved.flashAmountWeth !== undefined && resolved.flashAmountWeth > 0n
      ? resolved.flashAmountWeth
      : resolved.flashAmount;
  if (!shouldRunFinalVerify(resolved.netProfit, flashBasisForProfitBps, config.finalVerifyFloorBps)) {
    const error =
      `quoteProfit ${resolved.netProfit} below final verify floor ` +
      `${config.finalVerifyFloorBps}bps`;
    console.log(`[searcher/blockscan] block=${sourceBlock} final verify skipped ring=${ring}: ${error}`);
    drop(sourceBlock + 1, "final_verify", "below_final_verify_floor", error);
    return finish("below_final_verify_floor");
  }

  const targetOffset = params.historicalExecutionMode === "source-block" ? 0 : 1;
  const targetBlock = sourceBlock + targetOffset;
  const handleAtomicError = (err: unknown): BlockScanAtomicResult => {
    if (err instanceof RevmFatalError) throw err;
    if (signal.aborted) throw signal.reason ?? err;
    if (err instanceof BlockScanPassDeadlineError) {
      const reason =
        err.stage === "final simulation" ? "final_sim_deadline" : "ev_or_submit_deadline";
      recordAuditEv({ executionStatus: "not_run", decision: "reject", reason });
      drop(targetBlock, "deadline", reason, err.message);
      return finish(reason);
    }
    if (err instanceof FinalSimulationWorkRuntimeError) {
      const reason =
        err.failureCode === "timeout" ? "final_sim_deadline" : "final_sim_unresolved";
      recordAuditEv({ executionStatus: "not_run", decision: "reject", reason });
      drop(targetBlock, "final_verify", reason, err.message);
      return finish(reason);
    }
    const error = err instanceof Error ? err.message : String(err);
    console.log(`[searcher/blockscan] block=${sourceBlock} submit error ring=${ring}: ${error}`);
    drop(targetBlock, "submit", "blockscan_submit_error", error);
    return finish("blockscan_submit_error");
  };
  const unusedPreparation = new Error("final simulation no longer needs EV preparation");
  let preparationUseful = true;
  const checkEvActive = (): void => {
    signal.throwIfAborted();
    if (Date.now() >= passDeadlineAtMs) throw new BlockScanPassDeadlineError("EV preparation");
    if (!preparationUseful) throw unusedPreparation;
  };
  const ownEvRead = async <T>(work: Promise<T>, stage: string): Promise<T> => {
    try {
      return await awaitBlockScanDeadline(work, passDeadlineAtMs, stage, undefined, signal);
    } catch (error) {
      try {
        await work;
      } catch (lateError) {
        if (lateError instanceof RevmFatalError) throw lateError;
      }
      throw error;
    }
  };
  try {
    const selectedAmountSim = selectedBlockScanAmountSimulation(resolved);
    const feeBasis =
      !params.historicalReadOnly &&
      (config.evGate || config.bribeAllAboveGas || profitTokenValuation.source !== undefined)
        ? ethSimulateV1AmountFeeBasis(selectedAmountSim, {
            number: sourceBlock,
            hash: sourceBlockHash,
            generation: sourceGeneration,
          })
        : null;
    const verifiedHistoricalHeader =
      params.historicalReadOnly &&
      params.observedSourceHeader &&
      params.observedSourceHeader.number === sourceBlock &&
      params.observedSourceHeader.hash.toLowerCase() === sourceBlockHash.toLowerCase()
        ? params.observedSourceHeader
        : undefined;
    let feeParent: EvBlockObservation | undefined;
    if (feeBasis) {
      feeParent = feeBasis.parent;
      simulationFeeBasisUsed = true;
    } else if (verifiedHistoricalHeader) {
      feeParent = snapshotEvBlockObservation(
        {
          number: verifiedHistoricalHeader.number,
          hash: verifiedHistoricalHeader.hash.toLowerCase(),
          timestamp: verifiedHistoricalHeader.timestamp,
          baseFeePerGas: verifiedHistoricalHeader.baseFeePerGas,
          gasUsed: verifiedHistoricalHeader.gasUsed,
          gasLimit: verifiedHistoricalHeader.gasLimit,
        },
        sourceBlock,
        sourceBlockHash.toLowerCase(),
      );
      initialHeaderReused = true;
    } else {
      const head = await awaitBlockScanDeadline(
        readUncachedLatestBlock(provider, params.historicalReadOnly ? sourceBlock : "latest"),
        passDeadlineAtMs,
        "source-head verification",
        undefined,
        signal,
      );
      if (head.number !== sourceBlock || head.hash !== sourceBlockHash.toLowerCase()) {
        const error = `stale source block ${sourceBlock} head=${head.number} forkHash=${sourceBlockHash} canonicalHash=${head.hash}`;
        console.log(`[searcher/blockscan] block=${sourceBlock} stale source ring=${ring}: ${error}`);
        drop(targetBlock, "final_verify", "blockscan_stale_state", error);
        return finish("blockscan_stale_state");
      }
      feeParent = head.feeObservation;
    }
    if (simRejects.has(routeId) || opp.seedEdges.some((edge) => simRejects.hasPool(edge))) {
      drop(targetBlock, "final_verify", "sim_revert_seen_this_live");
      return finish("sim_revert_seen_this_live");
    }
    pipelineStartedAt = performance.now();
    prepStartedAt = performance.now();
    const evPreparation = prepareEvEvaluation({
      provider: {
        getBlock: async (tag) => {
          checkEvActive();
          if (tag !== sourceBlock) throw new Error("prepared EV escaped its source");
          if (verifiedHistoricalHeader) {
            return verifiedHistoricalHeader;
          }
          return ownEvRead(
            params.historicalExecutionMode === "source-block"
              ? provider
                  .send("eth_getBlockByNumber", [ethers.toQuantity(sourceBlock), false])
                  .then((raw) =>
                    raw ? parseBlockScanObservedHeader(raw, sourceBlock, 1n) : null,
                  )
              : provider.getBlock(tag),
            "EV source header preparation",
          );
        },
        ...(typeof provider.call !== "function" &&
        params.historicalExecutionMode !== "source-block"
          ? {}
          : {
              call: async (tx: { to: string; data: string; blockTag?: number }) => {
                checkEvActive();
                if (tx.blockTag !== sourceBlock) {
                  throw new Error("prepared valuation escaped its source");
                }
                return ownEvRead(
                  params.historicalExecutionMode === "source-block"
                    ? provider.send("eth_call", [
                        { to: tx.to, data: tx.data },
                        { blockHash: sourceBlockHash, requireCanonical: true },
                      ])
                    : provider.call(tx),
                  "EV oracle preparation",
                );
              },
            }),
      },
      profitToken: resolved.profitToken,
      profitHint: resolved.netProfit,
      policy: { ...config, profitMode: config.blockScanProfitMode },
      valuation: profitTokenValuation,
      sourceBlock,
      sourceBlockHash,
      feeEnvironment:
        params.historicalExecutionMode === "source-block"
          ? { mode: "source-block", sourceBlockHash }
          : undefined,
      initialParent: feeParent,
      checkActive: checkEvActive,
      onReadError: (error) => {
        if (error instanceof RevmFatalError || error instanceof BlockScanPassDeadlineError) {
          throw error;
        }
        checkEvActive();
      },
    }).finally(() => {
      prepFinishedAt = performance.now();
    });
    const simulation = (async () => {
      timing.finalSimStartedAtMs = Date.now();
      params.onFinalSimStart?.(timing.finalSimStartedAtMs);
      finalSimStatus = "failed";
      const finalSimStarted = performance.now();
      simStartedAt = finalSimStarted;
      try {
        return await executeFinalSimulationWork({
          intent: Object.freeze({
            stage: "fork-final-sim" as const,
            source: Object.freeze({
              number: sourceBlock,
              hash: sourceBlockHash,
              generation: sourceGeneration,
            }),
            generation: sourceGeneration,
            resolvedPlan: resolved,
          }),
          runtime: finalSimulationRuntime,
        });
      } finally {
        simFinishedAt = performance.now();
        timing.finalSimMs += Math.max(0, simFinishedAt - finalSimStarted);
        timing.finalSimFinishedAtMs = Date.now();
      }
    })().then(
      (sim) => {
        if (!sim.success || sim.netProfit <= 0n) preparationUseful = false;
        return sim;
      },
      (error) => {
        preparationUseful = false;
        throw error;
      },
    );
    // Start the shared read in parallel. Failed simulations never join it, and
    // abandoning this pass must not drain another lane's in-flight RPC.
    const walletBalPromise = params.walletAddress && !config.bribeAllAboveGas
      ? readPinnedWalletBalance(provider, params.walletAddress, sourceBlockHash).catch(() => undefined)
      : undefined;
    const [simulationResult, preparationResult] = await Promise.allSettled([simulation, evPreparation]);
    joinedAt = performance.now();
    for (const result of [simulationResult, preparationResult]) {
      if (result.status === "rejected" && result.reason instanceof RevmFatalError) {
        throw result.reason;
      }
    }
    signal.throwIfAborted();
    if (simulationResult.status === "rejected") throw simulationResult.reason;
    if (
      preparationResult.status === "rejected" &&
      preparationResult.reason instanceof BlockScanPassDeadlineError
    ) {
      throw preparationResult.reason;
    }
    const loweringOutcome = await runFinalSimWithLowering({
      mode: "single-lowered",
      plan: resolved,
      unloweredSim: simulationResult.value,
      lowerProfitableSimulation:
        params.historicalExecutionMode !== "source-block" ? params.lowerProfitableSimulation : undefined,
      signal,
      loweringDeadlineAtMs: passDeadlineAtMs,
    });
    let sim: EthSimulateV1SimulationResult = loweringOutcome.finalSim;
    if (preparationResult.status === "fulfilled") {
      initialHeaderReused = preparationResult.value.initialHeaderReused;
      oraclePrefetched = preparationResult.value.oraclePrefetched;
    }
    let evaluatedEv: Awaited<ReturnType<typeof evaluateEv>> | undefined;
    if (params.historicalExecutionMode === "source-block" && sim.success) {
      const evidence = (
        sim as import("../simulator/source-block.js").SourceBlockSimulationResult
      ).sourceBlockEvidence;
      if (
        !evidence ||
        evidence.executionMode !== "source-block" ||
        evidence.source.number !== sourceBlock ||
        evidence.source.hash !== sourceBlockHash.toLowerCase() ||
        evidence.source.generation !== sourceGeneration ||
        !evidence.repaymentVerified ||
        !evidence.conservationVerified
      ) {
        throw new Error("source-block final simulation evidence missing or mismatched");
      }
      finalSimStatus = "succeeded";
    }
    if (collectBlindAudit) {
      auditSimulation = {
        executed: true,
        success: sim.success,
        profitRaw: sim.netProfit.toString(),
        gasUsed: sim.gasUsed.toString(),
        calldataSha256: blindProductionCalldataSha256(sim.calldata),
        standingPosition: opp.leavesStandingPosition,
      };
    }
    let latestAfterSim: Awaited<ReturnType<typeof readUncachedLatestBlock>> | undefined;
    const readDecisionHead = async () => {
      const started = performance.now();
      try {
        signal.throwIfAborted();
        if (verifiedHistoricalHeader) {
          latestAfterSim = {
            number: sourceBlock,
            hash: sourceBlockHash.toLowerCase(),
            ...(feeParent === undefined ? {} : { feeObservation: feeParent }),
          };
          finalCanonicalCheckPerformed = true;
          return latestAfterSim;
        }
        latestAfterSim = await ownEvRead(
          coalescedReadUncachedDecisionHead(
            provider,
            params.historicalReadOnly ? sourceBlock : "latest",
          ),
          "post-simulation and EV source-head verification",
        );
        signal.throwIfAborted();
        finalCanonicalCheckPerformed = true;
        return latestAfterSim;
      } finally {
        canonicalCheckMs += Math.max(0, performance.now() - started);
      }
    };
    const profitableSim = sim.success && sim.netProfit > 0n;
    const walletBalanceWei = profitableSim && walletBalPromise
      ? await awaitBlockScanDeadline(walletBalPromise, passDeadlineAtMs, "wallet balance", undefined, signal)
      : undefined;
    const useFastV3Sweep = profitableSim && resolved.profitToken.toLowerCase() === ADDR.WETH.toLowerCase() &&
      canUseFastV3WethSweep(config.fastV3Sweep, sim.preProfitTokenBalance, sim.netProfit);
    const useDynamicV5Sweep = profitableSim && Boolean(config.v5DynamicSweep) &&
      resolved.profitToken.toLowerCase() === ADDR.WETH.toLowerCase() &&
      config.bribeBps > 0;
    if (profitableSim) {
      if (preparationResult.status === "rejected") throw preparationResult.reason;
      timing.evStartedAtMs = timing.finalSimFinishedAtMs ?? Date.now();
      evStartedAt = simFinishedAt ?? performance.now();
      const atomicEvGasUsed =
        sim.gasUsed > 0n && canPayBribeViaCoinbase(config.bribePaymentMode, resolved.profitToken)
          ? sim.gasUsed + resolveCoinbaseSweepGasOverhead(config.nativeCoinbaseSweep, useFastV3Sweep, useDynamicV5Sweep)
          : sim.gasUsed;
      evaluatedEv = await preparationResult.value
        .evaluate(sim.netProfit, atomicEvGasUsed, readDecisionHead)
        .finally(() => {
          evPreparedAt = performance.now();
        });
    } else if (feeBasis) {
      await readDecisionHead();
    }
    if (profitableSim || feeBasis) {
      if (!latestAfterSim) throw new Error("missing post-simulation head verification");
      if (
        latestAfterSim.number !== sourceBlock ||
        latestAfterSim.hash !== sourceBlockHash.toLowerCase()
      ) {
        const error =
          `source advanced during final simulation or EV preparation ` +
          `${sourceBlock}/${sourceBlockHash} -> ` +
          `${latestAfterSim.number}/${latestAfterSim.hash}`;
        recordAuditEv({
          executionStatus: "not_run",
          decision: "reject",
          reason: "blockscan_stale_after_sim",
        });
        drop(targetBlock, "final_verify", "blockscan_stale_after_sim", error);
        return finish("blockscan_stale_after_sim");
      }
      if (feeBasis) {
        const parent = latestAfterSim.feeObservation;
        const pinned = feeBasis.parent;
        if (
          !parent ||
          parent.timestamp !== pinned.timestamp ||
          parent.baseFeePerGas !== pinned.baseFeePerGas ||
          parent.gasUsed !== pinned.gasUsed ||
          parent.gasLimit !== pinned.gasLimit ||
          feeBasis.targetBlock !== targetBlock ||
          (evaluatedEv &&
            (!evaluatedEv.feeStateAvailable ||
              evaluatedEv.maxBaseFeePerGas !== feeBasis.targetBaseFeePerGas))
        ) {
          const reason = "blockscan_sim_fee_mismatch";
          drop(
            targetBlock,
            "final_verify",
            reason,
            "simulated fee basis disagrees with canonical source or EV target",
          );
          return finish(reason);
        }
      }
    }
    if (profitableSim) {
      finalSimStatus = "succeeded";
      params.onSuccessfulSimulation?.({
        opportunity: opp,
        source: { number: sourceBlock, hash: sourceBlockHash, generation: sourceGeneration },
        gasUsed: sim.gasUsed,
        success: sim.success,
      });
    }
    emitEvent({
      type: "simulation_result",
      ...eventBase(targetBlock),
      ok: sim.success && sim.netProfit > 0n,
      simulated_profit: sim.netProfit.toString(),
      profit_token: resolved.profitToken,
      gas_estimate: sim.gasUsed.toString(),
      calldata_hash: ethers.keccak256(sim.calldata),
      flash_amount: resolved.flashAmount.toString(),
      failure_reason: sim.success ? undefined : sim.revertReason,
    });

    if (!sim.success) {
      const error = sim.revertReason ?? "no-positive-profit";
      recordAuditEv({
        executionStatus: "not_run",
        decision: "reject",
        reason: "sim_revert",
      });
      const p = opp.searchSeed.searchCenter;
      const rememberedRevert = simRejects.record(routeId, sim, {
        amount: resolved.flashAmount,
        p,
      });
      if (rememberedRevert) {
        await params.poolRevertAttributor?.record({
          source: { number: sourceBlock, hash: sourceBlockHash, generation: sourceGeneration },
          edges: opp.seedEdges,
          p,
          trials: [{ plan: resolved, sim }],
          signal,
          deadlineAtMs: passDeadlineAtMs,
        });
      }
      console.log(
        `[searcher/blockscan] block=${sourceBlock} final sim rejected ring=${ring} route=${route} ` +
          `quoteProfit=${resolved.netProfit} finalProfit=${sim.netProfit} reason=${error}`,
      );
      drop(targetBlock, "final_verify", "sim_revert", error);
      return finish("sim_revert", false, rememberedRevert);
    }
    if (sim.netProfit <= 0n) {
      const error = `non-positive final profit ${sim.netProfit}`;
      recordAuditEv({
        executionStatus: "not_run",
        decision: "reject",
        reason: "final_verify_failed",
      });
      console.log(`[searcher/blockscan] block=${sourceBlock} final verify failed ring=${ring}: ${error}`);
      drop(targetBlock, "final_verify", "final_verify_failed", error);
      return finish("final_verify_failed", false, false);
    }

    if (
      flashBasisForProfitBps > 0n &&
      sim.netProfit * 10000n > flashBasisForProfitBps * config.maxProfitBpsOfFlash
    ) {
      const error =
        `phantom profit ${sim.netProfit} > ${config.maxProfitBpsOfFlash}bps of ` +
        `flash ${resolved.flashAmount} route=${route}`;
      recordAuditEv({
        executionStatus: "not_run",
        decision: "reject",
        reason: "phantom_profit",
      });
      console.log(`[searcher/blockscan] block=${sourceBlock} reject phantom ring=${ring}: ${error}`);
      drop(targetBlock, "submit_gate", "phantom_profit", error);
      return finish("phantom_profit");
    }

    if (evaluatedEv === undefined) {
      throw new Error("positive final simulation has no prepared EV result");
    }
    const selected = selectBlockScanProfitEvaluation(
      evaluatedEv,
      { ...config, profitMode: config.blockScanProfitMode },
      config.minNetEth,
    );
    selectedProfitMode = selected.profitMode;
    const initial = selected.evaluation;
    const defaultPaymentMode = canPayBribeViaCoinbase(config.bribePaymentMode, resolved.profitToken)
      ? "coinbase-transfer" : "gas-priority-fee";
    // Even a gross-mode session must first try positive EV with both payments.
    const comparePayments = !config.bribeAllAboveGas &&
      initial.feeStateAvailable && initial.gasMeasurementAvailable && initial.valuationAvailable &&
      initial.expectedProfitEth > 0n && initial.maxBaseFeePerGas > 0n && sim.gasUsed > 0n &&
      (!!params.walletAddress || !config.dryRun);
    const preRefundInnerGasUsed =
      getPreRefundInnerGasUsed(sim) ??
      (loweringOutcome.lowered
        ? (() => {
            const unloweredPre = getPreRefundInnerGasUsed(selectedAmountSim);
            if (unloweredPre === undefined) return undefined;
            const loweredUpper = (sim.gasUsed * 5n + 3n) / 4n;
            return unloweredPre < loweredUpper ? unloweredPre : loweredUpper;
          })()
        : getPreRefundInnerGasUsed(selectedAmountSim));
    const settlementOutcome = comparePayments
      ? evaluateVerifiedSettlement({
          profitToken: resolved.profitToken,
          simulatedProfitWeth: sim.netProfit,
          rawSwapGasUsed: sim.gasUsed,
          nextBaseFee: initial.maxBaseFeePerGas,
          grossProfitWeth: initial.expectedProfitEth,
          // BlockScan accepts only strictly greater than the configured floor.
          minNetProfitWei: config.minNetEth + 1n,
          walletBalance: walletBalanceWei,
          walletFloorWei: params.walletFloorWei,
          preWethBalance: sim.preProfitTokenBalance,
          executeCalldataHex: sim.calldata,
          nativeSweepSupported: Boolean(config.nativeCoinbaseSweep),
          fastV3SweepSupported: useFastV3Sweep,
          dynamicShareSweepSupported: Boolean(config.v5DynamicSweep),
          preferDynamicShareSweep: Boolean(config.v5DynamicSweep),
          ...(preRefundInnerGasUsed !== undefined ? { preRefundInnerGasUsed } : {}),
          bribeBps: BigInt(config.bribeBps),
        })
      : null;
    const payment = settlementOutcome?.ok ? settlementOutcome.decision : null;
    const wethPayment = payment?.wethPayment;
    if (payment) selectedProfitMode = "positive-ev";
    const paymentUnavailable = comparePayments && !payment &&
      (walletBalanceWei === undefined || selectedProfitMode === "positive-ev");
    const paymentUnavailableDetail =
      settlementOutcome && !settlementOutcome.ok && settlementOutcome.reason === "wallet_balance_unavailable"
        ? "pinned wallet balance unavailable"
        : "no affordable payment";
    const effectiveBribeMode = payment?.bribeMode ?? defaultPaymentMode;
    const ev = payment ? {
      ...initial,
      gasUnits: payment.totalGasUsed,
      gasCostEth: payment.baseGasCostWei,
      bidEth: payment.coinbaseBidWei,
      netEvWei: payment.expectedNetProfitWei,
    } : initial;
    if (
      params.historicalExecutionMode === "source-block" &&
      ev.feeStateAvailable &&
      ev.maxBaseFeePerGas.toString() !==
        (sim as import("../simulator/source-block.js").SourceBlockSimulationResult)
          .sourceBlockEvidence.baseFeePerGas
    ) {
      throw new Error("source-block EV and execution fee disagree");
    }
    if (params.historicalReadOnly) {
      params.onHistoricalEv?.({
        evaluation: ev, calldata: sim.calldata, bribePaymentMode: effectiveBribeMode,
        minGuardProfitWeth: wethPayment?.minGuardProfitWeth, paymentUnavailable,
      });
    }
    const {
      valuationAvailable,
      gasMeasurementAvailable,
      feeStateAvailable,
      sourceBlockHash: evSourceBlockHash,
      ethUsd,
      ethUsdRoundId,
      ethUsdUpdatedAt,
      expectedProfitEth,
      maxBaseFeePerGas,
    } = ev;
    const { gasUnits, gasCostEth, bidEth, netEvWei } = ev;
    if (paymentUnavailable) {
      recordAuditEv({ executionStatus: "pass", decision: "reject", reason: "below_ev_gate" });
      drop(targetBlock, "submit_gate", "below_ev_gate", paymentUnavailableDetail);
      return finish("below_ev_gate");
    }
    recordAuditEv({
      executionStatus: "pass",
      decision: "allow",
      reason: config.evGate
        ? selectedProfitMode === "positive-gross-profit"
          ? "positive_gross_profit_gate_pass"
          : "ev_gate_pass"
        : "ev_gate_disabled",
    });
    const evEvent = {
      profit_mode: selectedProfitMode,
      expected_profit_eth: expectedProfitEth.toString(),
      gas_cost_eth: gasCostEth.toString(),
      bid_eth: bidEth.toString(),
      net_ev_wei: netEvWei.toString(),
      eth_usd: ethUsd,
      eth_usd_round_id: ethUsdRoundId?.toString() ?? null,
      eth_usd_updated_at: ethUsdUpdatedAt?.toString() ?? null,
      max_base_fee_per_gas: maxBaseFeePerGas.toString(),
      decision_parent_hash: evSourceBlockHash,
    };

    if (config.evGate && !valuationAvailable) {
      const error = `unpriceable profit token ${resolved.profitToken}`;
      recordAuditEv({
        executionStatus: "pass",
        decision: "reject",
        reason: "unpriceable_profit_token",
      });
      console.log(`[searcher/blockscan] block=${sourceBlock} skip unpriceable ring=${ring}: ${error}`);
      drop(targetBlock, "submit_gate", "unpriceable_profit_token", error, evEvent);
      return finish("unpriceable_profit_token");
    }
    if (config.evGate && !gasMeasurementAvailable) {
      const error = "EV gate: final simulation did not measure gas";
      recordAuditEv({
        executionStatus: "pass",
        decision: "reject",
        reason: "missing_gas_estimate",
      });
      drop(targetBlock, "submit_gate", "missing_gas_estimate", error, evEvent);
      return finish("missing_gas_estimate");
    }
    if (config.evGate && !feeStateAvailable) {
      const error = `EV gate: source block ${sourceBlock} fee state unavailable`;
      recordAuditEv({
        executionStatus: "pass",
        decision: "reject",
        reason: "stale_ev_state",
      });
      drop(targetBlock, "submit_gate", "stale_ev_state", error, evEvent);
      return finish("stale_ev_state");
    }
    if (
      config.evGate &&
      (evSourceBlockHash === null || evSourceBlockHash !== sourceBlockHash.toLowerCase())
    ) {
      const error =
        `EV gate: source block ${sourceBlock} hash changed during evaluation ` +
        `forkHash=${sourceBlockHash} evHash=${evSourceBlockHash ?? "missing"}`;
      recordAuditEv({
        executionStatus: "pass",
        decision: "reject",
        reason: "missing_fee_state",
      });
      drop(targetBlock, "submit_gate", "missing_fee_state", error, evEvent);
      return finish("missing_fee_state");
    }

    const creditLiveMarkerPath =
      process.env.SEARCHER_CREDIT_LIVE_MARKER_PATH ?? DEFAULT_CREDIT_LIVE_MARKER_PATH;
    const standingGuard = evaluateStandingGuard(opp.seedEdges, creditLiveMarkerPath);
    const containsStandingPosition = standingGuard.containsStandingPosition;
    if (collectBlindAudit && auditSimulation) {
      auditSimulation = {
        ...auditSimulation,
        standingPosition: containsStandingPosition,
      };
    }
    if (config.blockScanProfitMode === "positive-gross-profit" && containsStandingPosition) {
      recordAuditEv({
        executionStatus: "pass",
        decision: "reject",
        reason: "standing_position_unauthorized",
      });
      drop(
        targetBlock,
        "submit_gate",
        "standing_position_unauthorized",
        "gross-profit requires an atomic route",
      );
      return finish("standing_position_unauthorized");
    }
    if (
      !standingGuard.allowed &&
      !(
        params.historicalReadOnly &&
        !params.dryRunRecordOnly &&
        params.historicalExecutionMode !== "source-block" &&
        standingGuard.reason === "standing_position_unauthorized"
      )
    ) {
      const error =
        standingGuard.reason === "edge_taxonomy_inconsistent"
          ? "standing guard: edge taxonomy inconsistent"
          : `standing position unauthorized: marker missing ${creditLiveMarkerPath}`;
      recordAuditEv({
        executionStatus: "pass",
        decision: "reject",
        reason: standingGuard.reason,
      });
      console.log(
        `[searcher/blockscan] block=${sourceBlock} reject standing-position ring=${ring}: ${error}`,
      );
      drop(targetBlock, "submit_gate", standingGuard.reason, error);
      return finish(standingGuard.reason);
    }

    if (config.evGate) {
      const positiveGrossProfit = selectedProfitMode === "positive-gross-profit";
      if (positiveGrossProfit ? expectedProfitEth <= 0n : netEvWei <= config.minNetEth) {
        const reason = positiveGrossProfit
          ? "non_positive_gross_profit_eth"
          : "below_ev_gate";
        const error =
          (positiveGrossProfit
            ? `positive-gross-profit gate: profitEth ${expectedProfitEth} <= 0 `
            : `positive-ev gate: net ${netEvWei} <= ${config.minNetEth} `) +
          `(profitEth=${expectedProfitEth} gas=${gasCostEth} bribe=${bidEth} ` +
          `token=${resolved.profitToken.slice(0, 10)})`;
        recordAuditEv({
          executionStatus: "pass",
          decision: "reject",
          reason,
        });
        console.log(
          `[searcher/blockscan] block=${sourceBlock} profit gate rejected mode=${selectedProfitMode} ring=${ring}: ${error}`,
        );
        drop(targetBlock, "submit_gate", reason, error, evEvent);
        return finish(reason);
      }
      console.log(
        `[searcher/blockscan] block=${sourceBlock} ${positiveGrossProfit ? "positive-gross-profit approved (gas loss accepted)" : "EV ok"}: net=${ethers.formatEther(netEvWei)} ETH ` +
          `profitMode=${selectedProfitMode} runProfitMode=${config.blockScanProfitMode} ` +
          `profitEth=${ethers.formatEther(expectedProfitEth)} ` +
          `gas=${ethers.formatEther(gasCostEth)} bribe=${ethers.formatEther(bidEth)} ` +
          `ethUsd=${ethUsd ?? "n/a"} targetBaseFee=${maxBaseFeePerGas}`,
      );
    }

    const dryRunRecordable =
      params.dryRunRecordOnly === true &&
      config.dryRun &&
      !config.blockScanSubmit &&
      bundleRouter instanceof DryRunBundleRouter;

    if (!config.blockScanSubmit && !dryRunRecordable) {
      const reason = "SEARCHER_BLOCKSCAN_SUBMIT!=1";
      console.log(
        `[searcher/blockscan] block=${sourceBlock} EV decision complete; ` +
          `submission gated-off ring=${ring} route=${route} ` +
          `net=${sim.netProfit} reason=${reason} protoRing=${protoRing}`,
      );
      drop(targetBlock, "submit_gate", "blockscan_submit_disabled", reason);
      return finish("blockscan_submit_disabled");
    }

    closeEvTiming();
    const submit = async (): Promise<BlockScanAtomicResult> => {
      try {
        signal.throwIfAborted();
        if (Date.now() >= passDeadlineAtMs) throw new BlockScanPassDeadlineError("submission");
        if (simRejects.has(routeId) || opp.seedEdges.some((edge) => simRejects.hasPool(edge))) {
          drop(targetBlock, "submit_gate", "sim_revert_seen_this_live");
          return finish("sim_revert_seen_this_live");
        }

        const decision = submissionCoordinator.offer({
          strategy: "block-scan",
          opportunityId,
          targetBlock,
          netEvWei,
          deadlineAtMs: passDeadlineAtMs,
        });
        if (!decision.admit) {
          console.log(
            `[searcher/blockscan] block=${sourceBlock} submit gated ring=${ring} targetBlock=${targetBlock} ` +
              `reason=${decision.reason}`,
          );
          drop(targetBlock, "submit_gate", decision.reason);
          return finish(decision.reason);
        }

        if (signal.aborted) {
          throw signal.reason ?? new Error("block-scan atomic execution aborted");
        }
        submissionAttempted = true;
        const results = await bundleRouter.submit({
          victimTxHash: "",
          mode: "standalone",
          profitMode: selectedProfitMode,
          profitToken: resolved.profitToken,
          backrunCalldata: sim.calldata,
          targetBlock,
          expectedProfit: sim.netProfit,
          expectedProfitEth,
          bribeBps: config.bribeBps,
          bribeWei: bidEth,
          bribePaymentMode: effectiveBribeMode,
          ...(wethPayment ? { wethPayment } : {}),
          maxBaseFeePerGas,
          gasUsed: gasUnits,
          ...(sim.preProfitTokenBalance !== undefined
            ? {
                ...(useFastV3Sweep ? { fastV3SweepSupported: true } : {}),
                preWethBalance: sim.preProfitTokenBalance,
              }
            : {}),
          safety: {
            leavesStandingPosition: containsStandingPosition,
            authorized: standingGuard.allowed,
          },
        });
        const bundleHash = results.find((r) => r.bundleHash)?.bundleHash;
        const backrunTxHash = results.find((r) => r.backrunTxHash)?.backrunTxHash;
        const accepted = results.filter((r) => r.accepted).length;
        if (!backrunTxHash) {
          const error = results.find((r) => r.error)?.error ?? "missing backrun tx hash";
          console.log(`[searcher/blockscan] block=${sourceBlock} submit failed ring=${ring}: ${error}`);
          drop(targetBlock, "submit", "bundle_router_rejected", error);
          return finish("bundle_router_rejected");
        }

        console.log(
          `[searcher/blockscan] block=${sourceBlock} ${config.dryRun ? "dry-run queued" : "submitted"} ` +
            `atomic via eth_sendBundle targetBlock=${targetBlock} profit=${sim.netProfit} ` +
            `route=${route}${bundleHash ? ` bundleHash=${bundleHash}` : ""}`,
        );
        emitEvent({
          type: "bundle_submitted",
          ...eventBase(targetBlock),
          submission_target_block: targetBlock,
          mode: "eth_sendBundle",
          simulated_profit: sim.netProfit.toString(),
          simulated_profit_eth: expectedProfitEth.toString(),
          bid: bidEth.toString(),
          gas_cost_eth: gasCostEth.toString(),
          net_ev_wei: netEvWei.toString(),
          eth_usd: ethUsd,
          eth_usd_round_id: ethUsdRoundId?.toString() ?? null,
          eth_usd_updated_at: ethUsdUpdatedAt?.toString() ?? null,
          max_base_fee_per_gas: maxBaseFeePerGas.toString(),
          decision_parent_hash: evSourceBlockHash,
          tx_hash: backrunTxHash,
          calldata_hash: ethers.keccak256(sim.calldata),
          builders_sent: results.map((r) => r.builder),
          bundle_hash: bundleHash,
          accepted,
        });
        if (dryRunRecordable) {
          return finish("dry_run", false);
        }
        if (results.some((r) => r.accepted)) {
          trackInclusion({
            provider,
            backrunTxHash,
            opportunityId,
            targetBlock,
            watchBlocks: config.inclusionWatchBlocks,
            emit: emitEvent,
          });
        }
        return finish(
          results.some((result) => result.accepted)
            ? "bundle_submitted_accepted"
            : "bundle_submitted_unaccepted",
          true,
        );
      } catch (err) {
        return handleAtomicError(err);
      }
    };
    if (selectedProfitMode === "positive-gross-profit") {
      console.log(
        `[searcher/blockscan-profit-selection] ${JSON.stringify({
          sourceBlock,
          targetBlock,
          profitMode: selectedProfitMode,
          decision: "deferred-until-positive-ev-pass-completes",
          netEvWei: netEvWei.toString(),
        })}`,
      );
      return {
        ...finish("gross_profit_fallback_deferred", false, false),
        deferredSubmission: {
          netEvWei,
          submit,
          discard(reason) {
            const decision =
              reason === "preferred_submitted"
                ? "positive_ev_preferred"
                : reason === "fallback_superseded"
                  ? "gross_profit_fallback_superseded"
                  : "gross_profit_fallback_cancelled";
            recordAuditEv({ executionStatus: "pass", decision: "reject", reason: decision });
            drop(targetBlock, "submit_gate", decision);
            return finish(decision);
          },
        },
      };
    }
    return await submit();
  } catch (err) {
    return handleAtomicError(err);
  } finally {
    if (pipelineStartedAt !== null && prepStartedAt !== null) {
      const end = evPreparedAt ?? joinedAt ?? performance.now();
      const event: BlockScanFinalSimEvTelemetry = Object.freeze({
        sourceBlock,
        sourceBlockHash: sourceBlockHash.toLowerCase(),
        sourceGeneration,
        simWallMs: timing.finalSimMs,
        prepWallMs: Math.max(0, (prepFinishedAt ?? end) - prepStartedAt),
        joinWallMs: Math.max(0, (joinedAt ?? end) - pipelineStartedAt),
        pipelineWallMs: Math.max(0, end - pipelineStartedAt),
        overlapMs:
          simStartedAt === null || simFinishedAt === null || prepFinishedAt === null
            ? 0
            : Math.max(
                0,
                Math.min(simFinishedAt, prepFinishedAt) -
                  Math.max(simStartedAt, prepStartedAt),
              ),
        remainingEVWaitMs: simFinishedAt === null ? 0 : Math.max(0, end - simFinishedAt),
        canonicalCheckMs,
        initialHeaderReused,
        simulationFeeBasisUsed,
        oraclePrefetched,
        finalCanonicalCheckPerformed,
      });
      try {
        console.log(`[searcher/final-sim-ev-pipeline] ${JSON.stringify(event)}`);
      } catch {
        /* Observation only. */
      }
      try {
        params.onFinalSimEvTelemetry?.(event);
      } catch {
        /* Observation only. */
      }
    }
  }
}

export interface WarmBlockResult {
  readonly anchorBlock: number;
  readonly anchorBlockHash: string;
  readonly complete: boolean;
  readonly pricedEdges: number;
  readonly wallMs: number;
  readonly effectiveSnapshot: EffectiveMidSnapshot;
}

export interface StageBProbeSession {
  readonly unavailable: readonly { readonly sqlEdgeKey: string; readonly reason: string }[];
  readonly graph: readonly TokenEdge[];
  readonly strictQuotes: ReturnType<typeof createEffectiveQuoteSessions>;
  readonly sessions: ReturnType<typeof startupPriceSessions>;
  close(): Promise<void>;
}

/**
 * Open a Stage B unquoted-edge probe session using Live's exact nomination,
 * `createSqlSelectedAuthority`, and `createStrictCentralAdapterRuntime` pipeline.
 * Used when cached price tables were loaded offline without booting a full warm pass.
 */
export async function openStandaloneStageBProbeSession(input: {
  readonly edges: readonly SqlPriceEdge[];
  readonly fundingAssets: readonly StrictReadyFundingAsset[];
  readonly fundingTableSha256: string;
  readonly swapTableSha256?: string;
  readonly source: CanonicalSource;
  readonly rpcUrl: string;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly rpcConcurrency?: number;
  readonly signal?: AbortSignal;
  readonly admitCandidateSelectors?: boolean;
  readonly providerRead: {
    getCode: (addr: string) => Promise<string>;
    getStorage: (addr: string, slot: string) => Promise<string>;
    call: (tx: { to: string; data: string }) => Promise<string>;
  };
}): Promise<StageBProbeSession> {
  const authSignal = input.signal ?? new AbortController().signal;
  const execId = {
    chainId: 1,
    executor: input.executor.toLowerCase(),
    transactionOrigin: input.transactionOrigin.toLowerCase(),
  };
  const swapSha = input.swapTableSha256 ?? "a".repeat(64);
  const prep = await prepareSqlSourceStartupInputs({
    edges: input.edges,
    source: input.source,
    executor: execId.executor,
    transactionOrigin: execId.transactionOrigin,
    signal: authSignal,
    concurrency: 64,
    admitCandidateSelectors: input.admitCandidateSelectors,
  });
  const prod = buildSqlEdgeLiveProducer({
    source: input.source,
    edges: input.edges,
    swapTableSha256: swapSha,
    fundingAssets: input.fundingAssets,
    fundingTableSha256: input.fundingTableSha256,
    currentHead: input.source.number,
    materialized: prep.materialized,
    unavailable: prep.unavailable,
    trialMarkets: prep.markets,
    admitCandidateSelectors: input.admitCandidateSelectors,
  });
  const scheduler = new RethTransportScheduler({
    capacity: Math.max(2, input.rpcConcurrency ?? 16),
    producerReserved: 1,
  });
  const hasCredit = input.edges.some(
    (e) => sqlSelectorModules.get(e.selector.toLowerCase())?.definition.domain === "credit",
  );
  const exactBackend = new PinnedRethQuoteBackend(input.rpcUrl, input.source.hash, {
    transportScheduler: scheduler,
    transportLane: "producer-bulk",
    allowSingleCallFallback: false,
    maxBatchSize: 64,
    maxConcurrentBatches: 16,
    retryRpcThrottle: true,
  });
  const creditSimulator = hasCredit
    ? createNodeStrictSourceSimulation({
        identity: { source: input.source, chainId: 1, rpcUrl: input.rpcUrl },
        control: { signal: authSignal },
        executionGasLimit: 0x1000000,
        timeoutMs: 30_000,
        scheduler,
        executor: execId.executor,
        executorRuntimeCode: loadBotVmRuntimeCode(execId.transactionOrigin),
        allowExecutorCodeOverride: true,
        simulationMethod: "eth_simulateV1",
        tracePolicy: "forbid",
        fundingCache: createNodeFundingCache({
          reuseBindingsAcrossBlocks: process.env.SEARCHER_NODE_FUNDING_PROCESS_SLOT_CACHE !== "0",
        }),
        onFatal() {},
      })
    : undefined;
  const selectedAuthority = createSqlSelectedAuthority({
    edges: input.edges,
    fundingAssets: input.fundingAssets,
    swapTableSha256: swapSha,
    fundingTableSha256: input.fundingTableSha256,
    executionIdentity: execId,
    rpcUrl: input.rpcUrl,
    scheduler,
    signal: authSignal,
    candidateMarkets: prep.markets,
    admitCandidateSelectors: input.admitCandidateSelectors,
    ...(creditSimulator ? { creditSimulator: creditSimulator.transport } : {}),
  });
  const exactQuoteCache = createAdapterFamilyExactQuoteCache();
  const strictQuotes = createEffectiveQuoteSessions(async (requiredEdgeIds) => {
    const root = await selectedAuthority({
      purpose: "startup-price",
      source: input.source,
      requiredEdgeIds,
      ...(creditSimulator ? { simulationTransport: creditSimulator.transport } : {}),
    });
    return (root ?? prod.runtimeRoot).createSession({
      source: input.source,
      kind: "exact",
      requiredEdgeIds,
      fundingAssets: [],
      runtime: createStrictCentralAdapterRuntime({
        ...execId,
        verifiedActors: PRODUCTION_STRICT_VERIFIED_ACTORS,
        exactQuoteCache,
        generationFence: { assertCurrent() {} },
        exactCallBackend: exactBackend,
        transportScheduler: scheduler,
        ...(creditSimulator ? { simulator: creditSimulator.transport } : {}),
        provider: input.providerRead,
      }),
    });
  });
  const sessions = startupPriceSessions({
    source: input.source,
    executor: execId.executor,
    trials: prep.trials,
    strict: strictQuotes,
  });
  return {
    unavailable: prep.unavailable,
    graph: prod.graph,
    strictQuotes,
    sessions,
    async close(): Promise<void> {
      await creditSimulator?.closeAndDrain().catch(() => {});
      await exactBackend.closeAndDrain().catch(() => {});
    },
  };
}

export interface StepBlockResult {
  readonly sourceBlock: number;
  readonly sourceBlockHash: string;
  readonly targetBlock: number;
  readonly outcome: string;
  readonly reason: string | null;
  readonly wallMs: number;
  readonly enumeratedOpportunities: number;
  readonly planned: number;
  readonly quotePositive: number;
  readonly atomicDecisions: readonly {
    readonly decision: string;
    readonly submitted: boolean;
    readonly submissionAttempted: boolean;
    readonly finalSimStatus: string;
  }[];
  readonly recordedSubmissions: readonly SerializedDryRunSubmission[];
}

export interface PublicationObserverTiming {
  readonly sourceBlock: number;
  readonly sourceBlockHash: string;
  readonly generation: number;
  readonly kind: "baseline" | "delta";
  readonly complete: boolean;
  readonly totalMs: number;
  readonly checkFirstPricesMs: number;
  readonly catchupTrackerMs: number;
  readonly pricingListenersMs: number;
  readonly pricingListenerCount: number;
  readonly pricingListenerBreakdownMs: readonly number[];
  readonly syncRadarMs: number;
  readonly radarDeferred: boolean;
  readonly continuationCaptureMs: number;
}

export interface AssembleLiveBlockScanRuntimeInput {
  readonly env?: NodeJS.ProcessEnv;
  readonly cliArgs?: readonly string[];
  readonly dirs?: IsolatedRuntimeDirs;
  readonly provider: ethers.JsonRpcProvider;
  readonly rpcUrl: string;
  readonly botvmAddress: string;
  readonly walletAddress: string;
  readonly defaultGasUsed?: number;
  readonly atomicPolicy: BlockScanAtomicPolicy;
  readonly profitTokenValuation: ProfitTokenValuation;
  readonly sharedPlanner: Pick<TemplatePlanner, "setGraph" | "setFlashLiquidity">;
  readonly backrunStatePublisher?: Pick<BufferedBlockScanBackrunStatePublisher, "publish">;
  readonly bundleRouter: BundleRouter;
  readonly submissionCoordinator: SubmissionCoordinator;
  readonly eventContext: SearcherEventContext;
  readonly runtimeAbort: AbortController;
  readonly requestRuntimeStop: ReturnType<typeof createLiveRuntimeStop>;
  readonly onSimulationFatal: (reason: RevmFatalReason) => void;
  readonly isShuttingDown: () => boolean;
  readonly maxCandidates?: number;
  readonly maxRotationsPerPath?: number;
  readonly discoveryAnchorBlock?: number;
  readonly allowDiscoveryWindowAfterAnchor?: boolean;
  readonly historicalReadOnly?: boolean;
  readonly dryRunRecordOnly?: boolean;
  readonly priceWarmOnly?: boolean;
  readonly admitCandidateSelectors?: boolean;
  /** Optional CLI-requested selectors to force re-quote on warm (e.g. replay --refresh-selectors). */
  readonly forceRefreshSelectors?: ReadonlySet<string>;
  /**
   * Independent production read-only pre-pricing force-refresh edge IDs provider (`P0-01`, cap 2,048).
   * Read BEFORE BlockScan incremental pricing on each new block `H` and merged strictly in-memory
   * (NEVER pollutes L0 `touched.json` or L0 fingerprint; completely separate from test-only
   * `forceRefreshSelectors`).
   */
  readonly getDynamicForceRefreshEdgeIds?: () => readonly string[];
  /** Optional extra-refresh hook for acceptance tests (runs within L0-matched continuation only). */
  readonly computeExtraRefresh?: (restored: EffectiveMidSnapshot) => {
    readonly touchedStateKeys: ReadonlySet<string>;
    readonly requireFreshEdgeIds: ReadonlySet<string>;
  };
  /** Victim-trigger strategy: every head advances current-N pricing (same catch-up,
   * touch, reorg and continuation path) but stops before BlockScan enumeration. */
  readonly pricesOnlyHeads?: boolean;
  readonly onObservedBlockTimestamp?: (timestampSec: number) => void;
  readonly onPublicationObserverTiming?: (timing: PublicationObserverTiming) => void;
  readonly blind?: {
    readonly enabled: boolean;
    readonly installForkBotVm: boolean;
    readonly activeSource: () => BlindProductionSourceHeadControl | null;
    readonly preparedBase: () => BlindProductionPrepareControl | null;
    readonly preparedArtifacts: () => PreparedBlindProductionArtifacts | null;
    readonly dynamicResetNonce: () => string | null;
  };
}

export async function computeLiveEngineIdentity(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly botvmAddress: string;
  readonly walletAddress: string;
  readonly readExecutorCode?: () => Promise<string>;
  readonly chainId?: number;
}): Promise<string> {
  const env = input.env;
  const atomicPolicy = resolveBlockScanAtomicPolicy(env);
  const blockScanMaxHops = Number(
    env.SEARCHER_BLOCKSCAN_MAX_HOPS ?? DEFAULT_BLOCKSCAN_MAX_HOPS,
  );
  const blockScanCfg = resolveBlockScanCoreConfig(env, blockScanMaxHops);
  const blockScanStageSettings = resolveBlockScanLiveStageSettings(
    env,
    blockScanCfg.maxCandidates,
  );
  const blockScanActivitySettings = resolveBlockScanActivitySettings(env);
  const executionIdentity = {
    executor: ethers.getAddress(input.botvmAddress).toLowerCase(),
    transactionOrigin: normalizeTransactionOrigin(input.walletAddress),
  };
  const dryRunBotVmCodeOverride = dryRunBotVmCodeOverrideEnabled(
    env.SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE,
    atomicPolicy.dryRun,
    atomicPolicy.blockScanSubmit,
  );
  const executorRuntimeCode = dryRunBotVmCodeOverride
    ? loadBotVmRuntimeCode(executionIdentity.transactionOrigin).code
    : await (async () => {
        assert(
          typeof input.readExecutorCode === "function",
          "readExecutorCode is required when dry-run BotVM code override is disabled",
        );
        return await input.readExecutorCode();
      })();
  const fixedWethInputStr = blockScanStageSettings.fixedEffectiveWethInput?.toString() ?? null;
  return liveContinuationIdentity({
    chainId: String(input.chainId ?? Number(env.SEARCHER_CHAIN_ID ?? 1)),
    activityMode: blockScanActivitySettings.mode,
    ...executionIdentity,
    executorCode: ethers.keccak256(executorRuntimeCode),
    rawExecutionEntry: rawExecutionEntryEnabled(env.SEARCHER_BOTVM_RAW_ENTRY),
    fixedWethInput: fixedWethInputStr,
    maxInputPathHops: resolveLiveSqlInputPathHops(),
    ...(fixedWethInputStr === null ? { spreadBps: blockScanCfg.minSpreadBps } : {}),
    cascade: resolveEffectiveAmountCascade(
      env.SEARCHER_BLOCKSCAN_EFFECTIVE_AMOUNT_CASCADE_ENABLED,
    ),
  });
}

export const VERIFIED_OBSERVED_HEADERS_MAX_ENTRIES = 64;

export type CachedBlockScanObservedHeader = BlockScanObservedHeader & {
  readonly topLevelCallTargets?: readonly string[];
};

export interface VerifiedObservedHeaderCache {
  readonly remember: (block: BlockScanObservedHeader) => CachedBlockScanObservedHeader;
  readonly get: (hash: string) => CachedBlockScanObservedHeader | undefined;
  readonly peek: (hash: string) => CachedBlockScanObservedHeader | undefined;
  readonly values: () => IterableIterator<CachedBlockScanObservedHeader>;
  readonly size: () => number;
}

export function createVerifiedObservedHeaderCache(
  maxEntries = VERIFIED_OBSERVED_HEADERS_MAX_ENTRIES,
): VerifiedObservedHeaderCache {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new Error(`invalid verified observed header cache size: ${maxEntries}`);
  }
  const byHash = new Map<string, CachedBlockScanObservedHeader>();
  const freezeList = (items: readonly string[]): readonly string[] =>
    Object.isFrozen(items) ? items : Object.freeze([...items]);
  const remember = (block: BlockScanObservedHeader): CachedBlockScanObservedHeader => {
    const hash = block.hash.toLowerCase();
    const topLevelCallTargets =
      (block as { readonly topLevelCallTargets?: readonly string[] }).topLevelCallTargets ??
      observedBlockTopLevelTargets(block);
    const observed: CachedBlockScanObservedHeader = Object.freeze({
      number: block.number,
      hash,
      parentHash: block.parentHash.toLowerCase(),
      transactionHashes: freezeList(block.transactionHashes),
      ...(block.passiveTouchedAddresses !== undefined
        ? { passiveTouchedAddresses: freezeList(block.passiveTouchedAddresses) }
        : {}),
      timestamp: block.timestamp,
      baseFeePerGas: block.baseFeePerGas,
      gasUsed: block.gasUsed,
      gasLimit: block.gasLimit,
      ...(topLevelCallTargets !== undefined
        ? { topLevelCallTargets: freezeList(topLevelCallTargets) }
        : {}),
    });
    byHash.delete(hash);
    byHash.set(hash, observed);
    while (byHash.size > maxEntries) {
      const oldest = byHash.keys().next().value;
      if (oldest === undefined) break;
      byHash.delete(oldest);
    }
    return observed;
  };
  const peek = (hash: string): CachedBlockScanObservedHeader | undefined =>
    byHash.get(hash.toLowerCase());
  const get = (hash: string): CachedBlockScanObservedHeader | undefined => {
    const key = hash.toLowerCase();
    const cached = byHash.get(key);
    if (cached !== undefined) {
      // Refresh LRU recency so repeated reorg recovery retries cannot evict the orphan header.
      byHash.delete(key);
      byHash.set(key, cached);
    }
    return cached;
  };
  return Object.freeze({
    remember,
    get,
    peek,
    values: () => byHash.values(),
    size: () => byHash.size,
  });
}

export interface LiveReorgActivityReaderDeps {
  readonly headerCache: VerifiedObservedHeaderCache;
  readonly readCanonicalHeader: (
    number: number,
    range: ActivityRangeControl,
  ) => Promise<CachedBlockScanObservedHeader>;
  readonly fetchHeaderByHash: (
    hash: string,
    range: ActivityRangeControl,
  ) => Promise<BlockScanObservedHeader>;
  readonly requireCoverage: <
    T extends { readonly passiveTouchedAddresses?: readonly string[] },
  >(
    header: T,
  ) => T;
  readonly onObservedHeader?: (raw: BlockScanObservedHeader) => void;
  readonly activityProvider: Pick<BlockScanActivityPrefetch, "withBlockActivity"> &
    BlockTouchedProvider;
  readonly poolManager: string;
  readonly resolver: BlockTouchedStateKeyResolver | undefined;
  readonly readOptions: BlockTouchedReadOptions;
}

/**
 * Reorg two-branch activity collector backed by the runtime's in-memory observed
 * header cache and hash-keyed retained touched-state-keys cache.
 *
 * Pruned minimal nodes (e.g. Reth `--minimal`) immediately evict orphaned blocks
 * from `eth_getBlockByHash` / `eth_getLogs({ blockHash })`. Consulting the
 * in-memory caches first allows recovering 1..N block reorgs over already-processed
 * orphans with zero RPCs for the orphaned blocks, while failing closed on genuinely
 * unknown / uncached orphans that the node cannot serve.
 */
export function createLiveReorgActivityReader(
  deps: LiveReorgActivityReaderDeps,
): NonNullable<BlockScanRuntimeLoopDependencies["readReorgActivity"]> {
  return async (number, header, range) => {
    if (header.number !== number || header.transactionHashes === undefined) {
      throw new Error("reorg recovery lacks target activity anchor");
    }
    const targetTopTargets =
      (header as { readonly topLevelCallTargets?: readonly string[] }).topLevelCallTargets ??
      observedBlockTopLevelTargets(header as BlockScanObservedHeader);
    const target = deps.requireCoverage({
      ...header,
      transactionHashes: header.transactionHashes,
      ...(targetTopTargets !== undefined ? { topLevelCallTargets: targetTopTargets } : {}),
    });
    return collectReorgActivity({
      previousSource: range.previousSource,
      target,
      signal: range.signal,
      deadlineAtMs: range.deadlineAtMs!,
      readCanonicalHeader: (n) => deps.readCanonicalHeader(n, range),
      readHeaderByHash: async (hash) => {
        if (range.signal?.aborted) {
          throw new StateCallAbortedError("source header signal aborted", "signal");
        }
        if (range.deadlineAtMs !== undefined && Date.now() >= range.deadlineAtMs) {
          throw new StateCallAbortedError("source header deadline aborted", "deadline");
        }
        const cached = deps.headerCache.get(hash);
        if (cached !== undefined && cached.transactionHashes !== undefined) {
          return deps.requireCoverage(cached);
        }
        const fetched = await deps.fetchHeaderByHash(hash, range);
        deps.onObservedHeader?.(fetched);
        return deps.requireCoverage(deps.headerCache.remember(fetched));
      },
      readTouched: (n, anchor, control) =>
        deps.activityProvider.withBlockActivity(
          anchor.hash,
          () =>
            readRetainedBlockTouchedStateKeys(
              deps.activityProvider,
              n,
              deps.poolManager,
              anchor,
              deps.resolver,
              control,
              deps.readOptions,
            ),
          control,
        ),
    });
  };
}

/**
 * Best-effort pre-warm of hash-keyed retained touched-state-keys for a restored
 * live continuation anchor so an immediate post-restart reorg of that anchor on
 * a pruned `--minimal` node still recovers with zero orphan RPCs.
 */
export async function prewarmRestoredContinuationAnchorActivity(input: {
  readonly headerCache: VerifiedObservedHeaderCache;
  readonly sourceBlockHash: string;
  readonly activityProvider: BlockTouchedProvider;
  readonly poolManager: string;
  readonly resolver: BlockTouchedStateKeyResolver | undefined;
  readonly mode: "trace" | "logs-shadow" | "logs";
  readonly signal?: AbortSignal;
  readonly deadlineAtMs?: number;
}): Promise<boolean> {
  const anchorHeader = input.headerCache.peek(input.sourceBlockHash);
  if (
    anchorHeader === undefined ||
    anchorHeader.transactionHashes === undefined ||
    anchorHeader.passiveTouchedAddresses === undefined
  ) {
    return false;
  }
  const deadlineAtMs = input.deadlineAtMs ?? Date.now() + 15_000;
  if (!Number.isFinite(deadlineAtMs)) {
    throw new Error("invalid continuation anchor prewarm deadline");
  }
  input.signal?.throwIfAborted();
  if (deadlineAtMs <= Date.now()) {
    throw new StateCallAbortedError("retained activity prewarm deadline exceeded", "deadline");
  }
  const readPromise = readRetainedBlockTouchedStateKeys(
    input.activityProvider,
    anchorHeader.number,
    input.poolManager,
    {
      hash: anchorHeader.hash,
      parentHash: anchorHeader.parentHash,
      transactionHashes: anchorHeader.transactionHashes,
      passiveTouchedAddresses: anchorHeader.passiveTouchedAddresses,
      ...(anchorHeader.topLevelCallTargets !== undefined
        ? { topLevelCallTargets: anchorHeader.topLevelCallTargets }
        : {}),
    },
    input.resolver,
    {
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      deadlineAtMs,
    },
    {
      mode: input.mode,
      skipDiagnostics: true,
    },
  );
  // Prevent unhandledRejection if the deadline/abort race settles before a hung RPC fails later.
  void readPromise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const cancellation = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new StateCallAbortedError(
              "retained activity prewarm deadline exceeded",
              "deadline",
            ),
          ),
        Math.min(2_147_483_647, Math.max(0, deadlineAtMs - Date.now())),
      );
      timer.unref?.();
      if (input.signal !== undefined) {
        onAbort = () =>
          reject(
            input.signal!.reason ??
              new StateCallAbortedError("retained activity prewarm aborted", "signal"),
          );
        if (input.signal.aborted) {
          onAbort();
        } else {
          input.signal.addEventListener("abort", onAbort, { once: true });
        }
      }
    });
    await Promise.race([readPromise, cancellation]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) input.signal?.removeEventListener("abort", onAbort);
  }
  return true;
}

export async function assembleLiveBlockScanRuntime(input: AssembleLiveBlockScanRuntimeInput) {
  const env = input.env ?? process.env;
  const isolatedDirs = input.dirs ? assertIsolatedRuntimeDirs(input.dirs) : undefined;
  const {
    provider,
    rpcUrl,
    atomicPolicy,
    profitTokenValuation,
    sharedPlanner,
    bundleRouter,
    submissionCoordinator,
    eventContext,
    runtimeAbort: blockScanRuntimeAbort,
    requestRuntimeStop,
    onSimulationFatal,
  } = input;

  const executionIdentity = Object.freeze({
    executor: ethers.getAddress(input.botvmAddress).toLowerCase(),
    transactionOrigin: normalizeTransactionOrigin(input.walletAddress),
  });

  const blindProductionAudit = input.blind?.enabled === true;
  const blindInstallForkBotVm = input.blind?.installForkBotVm === true;
  const historicalReadOnly = input.historicalReadOnly === true;
  const dryRunRecordOnly = input.dryRunRecordOnly === true;
  const priceWarmOnly = input.priceWarmOnly === true;
  const admitCandidateSelectors = input.admitCandidateSelectors === true;
  const forceRefreshSelectors = input.forceRefreshSelectors;
  const computeExtraRefresh = input.computeExtraRefresh;
  if (priceWarmOnly || admitCandidateSelectors || forceRefreshSelectors !== undefined || computeExtraRefresh !== undefined) {
    assert(
      historicalReadOnly && atomicPolicy.dryRun && !atomicPolicy.blockScanSubmit,
      "priceWarmOnly / admitCandidateSelectors / forceRefreshSelectors require non-submitting historical dry-run",
    );
  }
  const maxCandidates = input.maxCandidates ?? 8;
  const maxRotationsPerPath = input.maxRotationsPerPath ?? 3;
  const defaultGasUsed = input.defaultGasUsed ?? 12_000_000;

  const blockScanActivitySettings = resolveBlockScanActivitySettings(env);
  const dryRunBotVmCodeOverride = dryRunBotVmCodeOverrideEnabled(
    env.SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE,
    atomicPolicy.dryRun,
    atomicPolicy.blockScanSubmit,
  );
  const blockScanMaxHops = Number(
    env.SEARCHER_BLOCKSCAN_MAX_HOPS ?? DEFAULT_BLOCKSCAN_MAX_HOPS,
  );
  const enableBlockScan = env.SEARCHER_ENABLE_BLOCK_SCAN === "1";
  const blockScanPricingSource = resolveBlockScanPricingSourceMode(
    [...(input.cliArgs ?? [])],
    env.SEARCHER_BLOCKSCAN_N_MINUS_ONE_FALLBACK,
  );
  const blockScanNMinusOneFallback = blockScanPricingSource.mode === "n-1";
  const blockScanExactRefineEnabled = booleanEnvFlag(
    "SEARCHER_BLOCKSCAN_EXACT_REFINE_ENABLED",
    env.SEARCHER_BLOCKSCAN_EXACT_REFINE_ENABLED,
    false,
  );
  // Claim activation is purely selector-driven (via SEARCHER_FAMILY_SELECTOR_<HEX>_ENABLED,
  // identical to Swap selectors — no separate global claim toggle or entrypoint coupling).
  const enabledClaimFamilies = loadRegisteredClaimFamiliesFromCatalog(env);
  const claimEnabled = enabledClaimFamilies.length > 0;
  if (claimEnabled && !atomicPolicy.dryRun) {
    assert(
      atomicPolicy.evGate,
      "live enabled Claim selector(s) require SEARCHER_EV_GATE=1",
    );
  }
  if (!blockScanExactRefineEnabled && blockScanNMinusOneFallback) {
    throw new Error(
      "SEARCHER_BLOCKSCAN_EXACT_REFINE_ENABLED=0 is incompatible with N-minus-one fallback",
    );
  }
  if (!blockScanExactRefineEnabled && blindProductionAudit) {
    throw new Error(
      "SEARCHER_BLOCKSCAN_EXACT_REFINE_ENABLED=0 is incompatible with blind production audit",
    );
  }
  if (blindProductionAudit && !enableBlockScan) {
    throw new Error("blind production audit requires SEARCHER_ENABLE_BLOCK_SCAN=1");
  }
  if (blindProductionAudit && !atomicPolicy.blockScanSubmit) {
    throw new Error("blind production audit requires SEARCHER_BLOCKSCAN_SUBMIT=1");
  }

  const blockScanCfg = enableBlockScan
    ? resolveBlockScanCoreConfig(env, blockScanMaxHops)
    : undefined;
  let blockScanPlanner: TemplatePlanner | undefined;
  const liveRethReadPriority = new LiveRethReadPriority();
  let blockScanStateReadBackend: JsonRpcBlockScanStateReadBackend | undefined;
  const blockScanExecutionWorkers: BlockScanExecutionWorker[] = [];
  const blockScanFinalSimulationWorkers: BlockScanExecutionWorker[] = [];
  const rpcThrottleObservation = new LiveRpcThrottleObservation(onSimulationFatal);

  const blockScanStageSettings: BlockScanLiveStageSettings = resolveBlockScanLiveStageSettings(
    env,
    blockScanCfg?.maxCandidates ?? 0,
  );
  const {
    passBudgetMs: blockScanPassBudgetMs,
    largeGraphPassBudgetMs: blockScanLargeGraphPassBudgetMs,
    largeGraphEdgeThreshold: blockScanLargeGraphEdgeThreshold,
    startupWarmBudgetMs: blockScanStartupWarmBudgetMs,
    hotPricingFamilyBudgetMs: blockScanHotPricingFamilyBudgetMs,
    runtimePublicationReserveMs: blockScanRuntimePublicationReserveMs,
    solveReserveMs: blockScanSolveReserveMs,
    solveConcurrency: blockScanSolveConcurrency,
    solverSearch: blockScanSolverSearch,
    finalSimulationConcurrency: blockScanFinalSimulationConcurrency,
    refineCandidates: blockScanRefineCandidates,
    exactRefineHardBudgetMs: blockScanExactRefineHardBudgetMs,
    exactConcurrency: blockScanExactConcurrency,
    exactProbeTimeoutMs: blockScanExactProbeTimeoutMs,
    exactRpcBatchSize: blockScanExactRpcBatchSize,
    exactRpcBatchConcurrency: blockScanExactRpcBatchConcurrency,
    stateRpcBatchConcurrency: blockScanStateRpcConcurrency,
  } = blockScanStageSettings;

  const blockScanNMinusOneStateBudgetRaw = Number(
    env.SEARCHER_BLOCKSCAN_N_MINUS_ONE_STATE_BUDGET_MS ?? "40000",
  );
  const blockScanNMinusOneStateBudgetMs = Number.isFinite(blockScanNMinusOneStateBudgetRaw)
    ? Math.max(1, Math.floor(blockScanNMinusOneStateBudgetRaw))
    : 40_000;
  const blockScanNMinusOneFamilySettleRaw = Number(
    env.SEARCHER_BLOCKSCAN_N_MINUS_ONE_FAMILY_SETTLE_MS ?? "24000",
  );
  const blockScanNMinusOneFamilySettleMs =
    Number.isFinite(blockScanNMinusOneFamilySettleRaw) &&
    blockScanNMinusOneFamilySettleRaw > 0
      ? Math.floor(blockScanNMinusOneFamilySettleRaw)
      : 24_000;
  const blockScanNMinusOneMaxGraphLagRaw = Number(
    env.SEARCHER_BLOCKSCAN_N_MINUS_ONE_MAX_GRAPH_LAG_BLOCKS ?? "10",
  );
  const blockScanNMinusOneMaxGraphLagBlocks =
    Number.isFinite(blockScanNMinusOneMaxGraphLagRaw) &&
    blockScanNMinusOneMaxGraphLagRaw > 0
      ? Math.floor(blockScanNMinusOneMaxGraphLagRaw)
      : 10;

  if (enableBlockScan && blockScanSolverSearch.amountGrid !== "multiples") {
    throw new Error("block-scan sim amount selection requires the P/10P/100P/1000P multiples grid");
  }
  const blockScanFinalSimulationMethod = resolveBlockScanFinalSimulationMethod();
  if (enableBlockScan && blindInstallForkBotVm && blockScanFinalSimulationMethod !== "anvil") {
    throw new Error("fork-only executor installation requires the anvil final simulation method");
  }
  if (
    dryRunBotVmCodeOverride &&
    (!enableBlockScan || blockScanFinalSimulationMethod !== "eth_simulateV1")
  ) {
    throw new Error(
      "dry-run executor code override requires block-scan eth_simulateV1 final simulation",
    );
  }

  const explicitAnchor =
    input.discoveryAnchorBlock !== undefined || env.SEARCHER_DISCOVERY_TO_BLOCK !== undefined;
  const discoveryToBlock =
    input.discoveryAnchorBlock !== undefined
      ? input.discoveryAnchorBlock
      : env.SEARCHER_DISCOVERY_TO_BLOCK === undefined
        ? await provider.getBlockNumber()
        : Number(env.SEARCHER_DISCOVERY_TO_BLOCK);
  if (!Number.isSafeInteger(discoveryToBlock) || discoveryToBlock < 0) {
    throw new Error("SEARCHER_DISCOVERY_TO_BLOCK must be a non-negative safe integer");
  }
  const startupDexSourceBlockHash = await readBlockHash(provider, discoveryToBlock);
  let startupExecutorCode: Promise<string> | undefined;
  const readStartupExecutorCode = () => startupExecutorCode ??= (
    historicalReadOnly || explicitAnchor
      ? provider.getCode(executionIdentity.executor, discoveryToBlock)
      : provider.getCode(executionIdentity.executor)
  );

  const finalSimulationExecutorRuntimeCode = dryRunBotVmCodeOverride
    ? loadBotVmRuntimeCode(executionIdentity.transactionOrigin)
    : undefined;
  const rawExecutionEntry = rawExecutionEntryEnabled(env.SEARCHER_BOTVM_RAW_ENTRY);
  const blockScanPoolRevertFilter = poolRevertFilterEnabled(
    env.SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER ?? "1",
  );
  const chainDiagnosticCode =
    !finalSimulationExecutorRuntimeCode &&
    enableBlockScan &&
    blockScanFinalSimulationMethod === "eth_simulateV1" &&
    blockScanPoolRevertFilter
      ? loadBotVmRuntimeCode(executionIdentity.transactionOrigin)
      : undefined;
  if (
    chainDiagnosticCode &&
    ethers.keccak256(await readStartupExecutorCode()) !== chainDiagnosticCode.keccak256
  ) {
    throw new Error("direct hop diagnosis requires the exact tested deployed runtime");
  }
  if (rawExecutionEntry) {
    if (!enableBlockScan || blockScanFinalSimulationMethod !== "eth_simulateV1") {
      throw new Error("raw executor entry requires block-scan eth_simulateV1 final simulation");
    }
    const expected = loadBotVmRuntimeCode(executionIdentity.transactionOrigin);
    if (
      !dryRunBotVmCodeOverride &&
      !chainDiagnosticCode &&
      ethers.keccak256(await readStartupExecutorCode()) !== expected.keccak256
    ) {
      throw new Error("raw executor entry requires the exact tested deployed runtime");
    }
    console.log(
      `[searcher/live] executor=solidity-yul raw-entry=if-compatible codehash=${expected.keccak256}`,
    );
  }
  if (finalSimulationExecutorRuntimeCode !== undefined) {
    console.log(
      `[searcher/live] ${JSON.stringify({
        counterfactualExecutorCode: true,
        keccak256: finalSimulationExecutorRuntimeCode.keccak256,
      })}`,
    );
  }
  if (enableBlockScan) {
    console.log(
      `[searcher/live] block-scan amount selection=sim final simulation method=${blockScanFinalSimulationMethod} slots=${blockScanFinalSimulationConcurrency}`,
    );
  }

  let blockScanRethTransportScheduler: RethTransportScheduler | undefined;
  if (enableBlockScan) {
    const blockScanAnvilPort = Number(env.SEARCHER_BLOCKSCAN_ANVIL_PORT ?? "8556");
    const isolatedState = new AnvilStateBackend(
      rpcUrl,
      `http://127.0.0.1:${blockScanAnvilPort}`,
      blockScanAnvilPort,
    );
    if (priceWarmOnly) {
      assert(
        blockScanFinalSimulationMethod === "eth_simulateV1",
        "priceWarmOnly requires eth_simulateV1 final simulation method",
      );
    } else {
      process.once("exit", () => isolatedState.stop());
      if (blockScanFinalSimulationMethod === "anvil") {
        await isolatedState.start();
        console.log(
          `[searcher/live] eager block-scan state backend ready port=${blockScanAnvilPort}`,
        );
      }
    }
    const isolatedPlanner = new TemplatePlanner();
    isolatedPlanner.setProfitTokenValuation(profitTokenValuation);
    isolatedPlanner.setMaxCandidates(maxCandidates);
    isolatedPlanner.setMaxRotationsPerPath(maxRotationsPerPath);
    blockScanPlanner = isolatedPlanner;
    const isolatedSolver = new AnvilSolver();
    const isolatedSimulator = new BotVMSimulator(
      isolatedState,
      executionIdentity.executor,
      executionIdentity.transactionOrigin,
    );
    const forkPreparation = (
      workerState: AnvilStateBackend,
    ): Pick<BlockScanExecutionWorker, "prepareFork"> | Record<string, never> =>
      blindInstallForkBotVm
        ? {
            prepareFork: async (): Promise<void> => {
              await installForkBotVm(
                workerState.provider,
                input.walletAddress,
                input.botvmAddress,
              );
            },
          }
        : {};
    blockScanExecutionWorkers.push({
      state: isolatedState,
      solver: isolatedSolver,
      simulator: isolatedSimulator,
      ...forkPreparation(isolatedState),
    });
    for (
      let worker = 1;
      !priceWarmOnly &&
      (blockScanFinalSimulationMethod === "anvil" || blockScanNMinusOneFallback) &&
      worker < blockScanSolveConcurrency;
      worker++
    ) {
      const port = blockScanAnvilPort + worker;
      const workerState = new AnvilStateBackend(
        rpcUrl,
        `http://127.0.0.1:${port}`,
        port,
      );
      blockScanExecutionWorkers.push({
        state: workerState,
        solver: new AnvilSolver(),
        simulator: new BotVMSimulator(
          workerState,
          executionIdentity.executor,
          executionIdentity.transactionOrigin,
        ),
        ...forkPreparation(workerState),
      });
    }
    for (
      let worker = 0;
      !priceWarmOnly &&
      blockScanFinalSimulationMethod === "anvil" &&
      worker < blockScanFinalSimulationConcurrency;
      worker++
    ) {
      const port = blockScanAnvilPort + blockScanSolveConcurrency + worker;
      const workerState = new AnvilStateBackend(
        rpcUrl,
        `http://127.0.0.1:${port}`,
        port,
      );
      blockScanFinalSimulationWorkers.push({
        state: workerState,
        solver: new AnvilSolver(),
        simulator: new BotVMSimulator(
          workerState,
          executionIdentity.executor,
          executionIdentity.transactionOrigin,
        ),
        ...forkPreparation(workerState),
      });
    }
    blockScanRethTransportScheduler = new RethTransportScheduler(
      blockScanStageSettings.transport,
    );
    blockScanStateReadBackend = new JsonRpcBlockScanStateReadBackend(rpcUrl, {
      maxBatchSize: Math.max(
        1,
        Number(env.SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_SIZE ?? "500"),
      ),
      maxConcurrentBatches: blockScanStateRpcConcurrency,
      maxConcurrentMutationProofs: Math.max(
        1,
        Number(env.SEARCHER_BLOCKSCAN_MUTATION_PROOF_CONCURRENCY ?? "3"),
      ),
      multicallMode:
        env.SEARCHER_BLOCKSCAN_STATE_MULTICALL === "1" ? "aggregate3" : "rpc-batch",
      hardRequestTimeoutMs: Math.max(
        1_000,
        Number(env.SEARCHER_BLOCKSCAN_STATE_HARD_RPC_TIMEOUT_MS ?? "45000"),
      ),
      mutationHeaderMode: "debug-raw-header-with-fallback",
      onMutationProofTelemetry: (telemetry) => {
        console.log(`[searcher/blockscan-mutation-proof] ${JSON.stringify(telemetry)}`);
      },
      mutationReadPriority: liveRethReadPriority,
      transportScheduler: blockScanRethTransportScheduler,
      transportLane: "producer-bulk",
    });
  }

  const blockScanRouteEventsPath =
    enableBlockScan && !blindProductionAudit
      ? env.SEARCHER_BLOCKSCAN_ROUTE_EVENTS_PATH ?? ""
      : "";
  const solverInputPath = (env.SEARCHER_BLOCKSCAN_SOLVER_INPUTS_PATH ?? "").trim();
  if (
    solverInputPath &&
    (!enableBlockScan ||
      blindProductionAudit ||
      !eventContext.enabled ||
      blockScanFinalSimulationMethod !== "eth_simulateV1")
  ) {
    throw new Error(
      "private solver input recording requires ordinary blockscan, events and eth_simulateV1",
    );
  }
  const solverInputRecorder = solverInputPath
    ? createSolverExecutionInputRecorder({
        path: solverInputPath,
        runId: eventContext.runId,
        chainId: eventContext.chainId,
        runtimeCommit: env.SEARCHER_RUNTIME_COMMIT ?? "",
        maxFileBytes:
          env.SEARCHER_BLOCKSCAN_SOLVER_INPUTS_MAX_BYTES === undefined
            ? undefined
            : Number(env.SEARCHER_BLOCKSCAN_SOLVER_INPUTS_MAX_BYTES),
        protectedPaths: [
          eventContext.path,
          blockScanRouteEventsPath,
          env.SEARCHER_SQL_LIVE_INPUT_PATH ?? "",
        ],
      })
    : undefined;
  if (solverInputRecorder) {
    console.log("[searcher/solver-inputs] enabled private complete execution input recording");
  }
  const hotEngineMode: HotEngineMode = parseHotEngineMode(env.SEARCHER_HOT_ENGINE_MODE);
  const zombieR2LocalDisabled = shouldDisableZombieR2LocalLoops(hotEngineMode);
  const blockScanRouteTelemetry = await initBlockScanEnumerationSolverTelemetry({
    path: blockScanRouteEventsPath,
    eventsPath: eventContext.path,
    runId: eventContext.runId,
    maxRoutes: 16_384,
    maxBatchBytes: 16 * 1024 * 1024,
    maxCatalogEntries: 262_144,
  });
  if (blockScanRouteTelemetry.enabled) {
    console.log(`[searcher/live] block-scan route events emit → ${blockScanRouteEventsPath}`);
  }

  console.log(
    `[searcher/blockscan] enabled=${enableBlockScan ? "on" : "off"} ` +
      `submit=${atomicPolicy.blockScanSubmit ? "on" : "off"} ` +
      `solveConcurrency=${blockScanSolveConcurrency} ` +
      `solverQuoteConcurrency=${blockScanSolverSearch.quoteConcurrency} ` +
      `solverGridHalfWidth=${blockScanSolverSearch.gridHalfWidth} ` +
      `solverAmountGrid=${blockScanSolverSearch.amountGrid} ` +
      `solverQuoteToleranceRawUnits=${blockScanSolverSearch.quoteToleranceRawUnits} ` +
      `solverGssMaxTries=${blockScanSolverSearch.gssMaxTries} ` +
      `refineCandidates=${blockScanRefineCandidates} ` +
      `passBudgetMs=${blockScanPassBudgetMs} ` +
      `largeGraphBudgetMs=${blockScanLargeGraphPassBudgetMs} ` +
      `largeGraphEdges=${blockScanLargeGraphEdgeThreshold} ` +
      `solveReserveMs=${blockScanSolveReserveMs} ` +
      `exactRefineEnabled=${blockScanExactRefineEnabled ? "on" : "off"} ` +
      `exactRefineHardBudgetMs=${blockScanExactRefineHardBudgetMs} ` +
      `exactConcurrency=${blockScanExactConcurrency} ` +
      `exactProbeTimeoutMs=${blockScanExactProbeTimeoutMs} ` +
      `exactRpcBatchSize=${blockScanExactRpcBatchSize} ` +
      `exactRpcBatchConcurrency=${blockScanExactRpcBatchConcurrency} ` +
      `pricingSource=${blockScanPricingSource.mode} ` +
      `pricingSourceSelection=${blockScanPricingSource.source} ` +
      `nMinusOneFallback=${blockScanNMinusOneFallback ? "on" : "off"} ` +
      `nMinusOneStateBudgetMs=${blockScanNMinusOneStateBudgetMs} ` +
      `nMinusOneFamilySettleMs=${blockScanNMinusOneFamilySettleMs} ` +
      `nMinusOneMaxGraphLagBlocks=${blockScanNMinusOneMaxGraphLagBlocks} ` +
      `SEARCHER_BLOCKSCAN_EXACT_REFINE_ENABLED=${env.SEARCHER_BLOCKSCAN_EXACT_REFINE_ENABLED ?? "0"} ` +
      `(SEARCHER_BLOCKSCAN_SUBMIT=${env.SEARCHER_BLOCKSCAN_SUBMIT ?? "0"})`,
  );

  if (blockScanStateReadBackend) {
    const controller = new AbortController();
    const probeTimeoutMs = Math.max(
      1_000,
      Number(env.SEARCHER_BLOCKSCAN_EIP1898_PROBE_TIMEOUT_MS ?? "15000"),
    );
    const timer = setTimeout(
      () =>
        controller.abort(
          new Error(`EIP-1898 startup probe exceeded ${probeTimeoutMs}ms`),
        ),
      probeTimeoutMs,
    );
    try {
      await blockScanStateReadBackend.probeEip1898(
        {
          number: discoveryToBlock,
          hash: startupDexSourceBlockHash,
          generation: 0,
        },
        controller.signal,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  if (env.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH) {
    const enforcement = env.SEARCHER_PROTOCOL_ACCEPTANCE_ENFORCEMENT ?? "enforce";
    if (enforcement !== "enforce" && enforcement !== "advisory") {
      throw new Error("SEARCHER_PROTOCOL_ACCEPTANCE_ENFORCEMENT must be enforce or advisory");
    }
    const submitting =
      !liveDryRunEnabled(env) ||
      (env.SEARCHER_SUBMIT ?? "0") !== "0" ||
      (env.SEARCHER_BLOCKSCAN_SUBMIT ?? "0") !== "0";
    if (enforcement === "advisory" && submitting) {
      throw new Error("advisory protocol acceptance is dry-run only; live submission requires enforce");
    }
    const advisoryStaleness =
      env.SEARCHER_PROTOCOL_ACCEPTANCE_STALENESS_MODE === "advisory" ||
      resolveAcceptanceGateMode(undefined, env) === "advisory";
    const readiness = assertProtocolAcceptanceLaunchReady({
      venuesRoot: fileURLToPath(new URL("../venues/selector-native", import.meta.url)),
      receiptPath: env.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH,
      currentHead: discoveryToBlock,
      environment: env,
      enforcement,
      advisoryStaleness,
      listenerSrcRoot: fileURLToPath(new URL("../../", import.meta.url)),
      requireCapabilityFingerprints: enforcement === "enforce",
    });
    if (readiness.warnings.length > 0) {
      console.warn(
        `[searcher/protocol-acceptance-reminder] ${JSON.stringify({
          stalenessMode: "advisory",
          warnings: readiness.warnings.length,
          ageBlocks: readiness.ageBlocks,
          detail: readiness.warnings.slice(0, 50),
        })}`,
      );
    }
    if (readiness.violations.length > 0) {
      console.warn(
        `[searcher/protocol-acceptance-advisory] ${JSON.stringify({
          enforcement,
          violations: readiness.violations.length,
          ageBlocks: readiness.ageBlocks,
          detail: readiness.violations.slice(0, 50),
        })}`,
      );
    }
  }

  const sqlProducer = await initializeSqlLiveProducer({
    env,
    provider,
    executionIdentity,
    currentHead: discoveryToBlock,
    scheduler: blockScanRethTransportScheduler,
    expectedHeadHash: startupDexSourceBlockHash,
    rpcUrl,
    signal: blockScanRuntimeAbort.signal,
    configuredRuntimeCode: finalSimulationExecutorRuntimeCode?.code,
    readyRoot: isolatedDirs?.readyDir,
    allowDiscoveryWindowAfterAnchor: input.allowDiscoveryWindowAfterAnchor,
    admitCandidateSelectors,
  });
  console.log(`[searcher/live] SQL input dispositions: ${JSON.stringify(sqlProducer.inputSummary)}`);
  const {
    runtimeRoot: strictRuntimeRoot,
    graph,
    graphViewCoordinator,
    flashTokens,
    instanceCount,
    lineage,
    baselineSummary,
  } = sqlProducer;
  const intake = buildSqlStrategyIntakeView(graph, sqlProducer.fingerprint);
  console.log(
    `[searcher/live] graph intake: targets=${intake.targets.length} logicalPools=${intake.pools.length} ` +
      `view_version=${intake.version} ` +
      `discovery_to_block=${discoveryToBlock}`,
  );

  const blockScanGraph: TokenEdge[] | undefined = enableBlockScan ? graph : undefined;
  if (enableBlockScan) blockScanPlanner?.setGraph(blockScanGraph ?? []);
  sharedPlanner.setGraph(graph);
  console.log(
    `[searcher/live] SQL graph loaded: generation=` +
      `${lineage.generation} graph_hash=${lineage.graphHash} ` +
      `edges=${graph.length} backrun=true blockscan=${enableBlockScan}`,
  );
  console.log(
    `[searcher/live] strict startup coverage restored: ` +
      `cutoff=${lineage.appliedThroughNumber}:` +
      `${lineage.appliedThroughHash} sources=${lineage.sourceCount}`,
  );

  const blockScanChainId = (await provider.getNetwork()).chainId;
  const simulationCode =
    finalSimulationExecutorRuntimeCode?.code ?? (await readStartupExecutorCode());
  if (simulationCode === "0x") {
    throw new Error("node simulation requires the configured executor runtime");
  }
  const executionCore = createExecutionCore({
    env, dryRun: atomicPolicy.dryRun, rpcUrl, executor: executionIdentity.executor, owner: executionIdentity.transactionOrigin,
    executorCode: simulationCode, override: finalSimulationExecutorRuntimeCode, chainDiagnostics: chainDiagnosticCode,
  });
  const familySimulationExecutorCode = {
    code: simulationCode,
    keccak256: ethers.keccak256(simulationCode),
  };
  const nodeStrictSharedCache = new NodeStrictSharedCache();
  const nodeFundingCachePath = (env.SEARCHER_NODE_FUNDING_CACHE_PATH ?? "").trim() || undefined;
  const nodeFundingCache = createNodeFundingCache({
    reuseBindingsAcrossBlocks: env.SEARCHER_NODE_FUNDING_PROCESS_SLOT_CACHE !== "0",
  });
  if (nodeFundingCachePath) {
    loadNodeFundingCacheFromFile(nodeFundingCachePath, nodeFundingCache);
  }
  const sourceSimulationFactory = createLiveSourceSimulationFactory({
    rpcUrl,
    chainId: Number(blockScanChainId),
    simulationMethod: "eth_simulateV1",
    executor: executionIdentity.executor,
    scheduler: blockScanRethTransportScheduler ?? undefined,
    executorRuntimeCode: familySimulationExecutorCode,
    allowExecutorCodeOverride: finalSimulationExecutorRuntimeCode !== undefined,
    timeoutMs: blockScanStageSettings.sourceSimulationTimeoutMs,
    runtimeAbort: blockScanRuntimeAbort,
    sharedCache: nodeStrictSharedCache,
    fundingCache: nodeFundingCache,
    onFatal: onSimulationFatal,
  });

  const blockScanSimRejects = new BlockScanSimRejectCache();
  /** In-process consumers of each complete pricing publication (e.g. the backrun
   * overlay). Listeners observe the published snapshot; they never alter it. */
  const pricingListeners = new Set<
    (snapshot: BlockScanStateSnapshot, header?: BlockScanObservedHeader) => void
  >();
  const onPricingPublished = (
    listener: (snapshot: BlockScanStateSnapshot, header?: BlockScanObservedHeader) => void,
  ): (() => void) => {
    pricingListeners.add(listener);
    return () => pricingListeners.delete(listener);
  };
  let continuationStore: LivePricingContinuationStore | undefined;
  let continuationWriter: LivePricingContinuationWriter | undefined;
  let deferredPriceWarmFreshRound = false;
  let priceWarmCompleted = false;
  let reconciledCatchupCommitted = true;
  let currentEdgePricingDigests: ReadonlyMap<string, string> | undefined;
  let resolveBaselineEdgePricingDigests:
    | ((pricing: import("../strict-current-runtime-coordinator.js").HistoricalPricingBaseline) => ReadonlyMap<string, string>)
    | undefined;
  const verifiedObservedHeaders = createVerifiedObservedHeaderCache(
    VERIFIED_OBSERVED_HEADERS_MAX_ENTRIES,
  );
  const observedHeadListeners = new Set<
    (head: CachedBlockScanObservedHeader) => void
  >();
  let lastObservedHeadKey = "";
  const onObservedHead = (
    listener: (head: CachedBlockScanObservedHeader) => void,
  ): (() => void) => {
    observedHeadListeners.add(listener);
    return () => {
      observedHeadListeners.delete(listener);
    };
  };
  const rememberObservedHeader = (
    block: BlockScanObservedHeader,
  ): CachedBlockScanObservedHeader => {
    const observed = verifiedObservedHeaders.remember(block);
    const headKey = `${observed.number}:${observed.hash}`;
    if (headKey !== lastObservedHeadKey) {
      lastObservedHeadKey = headKey;
      for (const listener of [...observedHeadListeners]) {
        try {
          listener(observed);
        } catch {
          // Isolate head-observation listeners from BlockScan ingestion.
        }
      }
    }
    return observed;
  };
  const startupExecutionPreflight = blockScanRethTransportScheduler
    ? createLiveStartupExecutionPreflight({
        rpcUrl,
        chainId: blockScanChainId,
        ...executionIdentity,
        executorRuntimeCode: finalSimulationExecutorRuntimeCode,
        rawExecutionEntry,
        scheduler: blockScanRethTransportScheduler,
        simRejects: blockScanSimRejects,
        environment: env,
        getVerifiedHeader: (source) =>
          verifiedObservedHeaders.peek(source.hash),
      })
    : undefined;

  let samplePricesPublished = false;
  let lastSampleReportSource = "";
  let restoredContinuation = false;
  let restoredVerifiedQuotedCount = 0;
  let acceptanceForceBaselineRefresh = false;
  const sampleChecked = new WeakSet<EffectiveMidSnapshot>();
  const checkFirstPrices = (
    effective: EffectiveMidSnapshot,
    edges: readonly TokenEdge[],
  ) => {
    if (samplePricesPublished || sampleChecked.has(effective)) return;
    const { number, hash, generation } = effective.source;
    const sourceKey = number + ":" + hash + ":" + generation;
    try {
      const allowRestoredCarry = restoredContinuation && restoredVerifiedQuotedCount > 0;
      const pub = assertSqlSourcePricePublication(
        effective,
        edges,
        allowRestoredCarry ? { allowRestoredSearchableCarry: true } : undefined,
      );
      const { usable } = pub;
      if (lastSampleReportSource !== sourceKey) {
        console.log(
          "[searcher/sql-price-publication] " +
            JSON.stringify({
              sourceBlock: number,
              usable,
              ...(pub.currentUsable !== undefined
                ? { currentUsable: pub.currentUsable, restored: true }
                : {}),
              complete: true,
            }),
        );
      }
      sampleChecked.add(effective);
      lastSampleReportSource = sourceKey;
    } catch (e) {
      const error =
        e instanceof Error ? e : new Error("SQL price publication check failed");
      requestRuntimeStop.fail(error);
      throw error;
    }
  };
  let lastSyncedRadarSnapshot: EffectiveMidSnapshot | undefined;
  let searchable = 0;
  let pendingDeferredRadar:
    | { readonly snapshot: EffectiveMidSnapshot; readonly edges: readonly TokenEdge[] }
    | undefined;
  let deferredRadarScheduled = false;
  const applyRadarFullRebuild = (
    snapshot: EffectiveMidSnapshot,
    edges: readonly TokenEdge[],
  ): void => {
    try {
      if (snapshot === lastSyncedRadarSnapshot || !snapshot.complete) return;
      const ids = effectiveSearchPriceIds(snapshot, edges);
      strictRuntimeRoot.updateRadarQuotedEdges?.(ids);
      searchable = ids.size;
      lastSyncedRadarSnapshot = snapshot;
      const current = effectiveMidStatusCounts(snapshot).quoted;
      console.log(`[searcher/search-price-table] ${JSON.stringify({
        sourceBlock: snapshot.source.number, sourceBlockHash: snapshot.source.hash,
        generation: snapshot.source.generation, searchable, current,
        rankingOnly: searchable - current, incremental: false,
      })}`);
    } catch {
      /* Diagnostic only. Rebuild from the next complete publication. */
      lastSyncedRadarSnapshot = undefined;
    }
  };
  const syncRadarQuotedEdges = (
    snapshot: EffectiveMidSnapshot,
    edges: readonly TokenEdge[],
    opts?: { readonly deferHeavyFullRebuild?: boolean },
  ): boolean => {
    try {
      if (snapshot === lastSyncedRadarSnapshot || !snapshot.complete) return false;
      const delta = lastSyncedRadarSnapshot && typeof strictRuntimeRoot.applyRadarQuotedEdgeDelta === "function"
        ? effectiveSearchPriceMembershipChanges(snapshot, lastSyncedRadarSnapshot, edges)
        : undefined;
      if (delta) {
        pendingDeferredRadar = undefined;
        strictRuntimeRoot.applyRadarQuotedEdgeDelta(delta.added, delta.removed);
        searchable += delta.added.length - delta.removed.length;
        lastSyncedRadarSnapshot = snapshot;
        const current = effectiveMidStatusCounts(snapshot).quoted;
        console.log(`[searcher/search-price-table] ${JSON.stringify({
          sourceBlock: snapshot.source.number, sourceBlockHash: snapshot.source.hash,
          generation: snapshot.source.generation, searchable, current,
          rankingOnly: searchable - current, incremental: true,
        })}`);
        return false;
      }
      if (opts?.deferHeavyFullRebuild && snapshot.rows.size > 4096) {
        pendingDeferredRadar = { snapshot, edges };
        if (!deferredRadarScheduled) {
          deferredRadarScheduled = true;
          setImmediate(() => {
            deferredRadarScheduled = false;
            const next = pendingDeferredRadar;
            pendingDeferredRadar = undefined;
            if (next) applyRadarFullRebuild(next.snapshot, next.edges);
          });
        }
        return true;
      }
      pendingDeferredRadar = undefined;
      applyRadarFullRebuild(snapshot, edges);
      return false;
    } catch {
      /* Diagnostic only. Rebuild from the next complete publication. */
      lastSyncedRadarSnapshot = undefined;
      return false;
    }
  };
  let lastPublicationObserverTiming: PublicationObserverTiming | null = null;
  const logPublicationObserverTiming =
    env.SEARCHER_STATE_LATENCY_DIAGNOSTICS === "1";
  let pendingFreshStartupDirections: ReadonlySet<string> | undefined;
  let pendingExtraTouchedStateKeys: ReadonlySet<string> | undefined;
  let dynamicForceRefreshEdgeIdsProvider: (() => readonly string[]) | undefined =
    input.getDynamicForceRefreshEdgeIds;
  let lastOnChainBlockTouchedKeys: ReadonlySet<string> = new Set();
  const setDynamicForceRefreshEdgeIdsProvider = (
    providerFn: (() => readonly string[]) | undefined,
  ): void => {
    dynamicForceRefreshEdgeIdsProvider = providerFn;
  };
  const readDynamicForceRefreshEdgeIds = (): readonly string[] =>
    readBoundedDynamicForceRefreshEdgeIds(dynamicForceRefreshEdgeIdsProvider);
  const flashEntryTokens =
    flashTokens.length > 0
      ? new Set([
          ...flashTokens.map((t) => t.toLowerCase()),
          ethers.ZeroAddress.toLowerCase(),
        ])
      : new Set<string>();
  let latestRecordedSnapshotRef: BlockScanStateSnapshot | null = null;
  const initialCatchupTracker = createInitialCatchupTracker({
    enabled: enableBlockScan && !blindProductionAudit,
    runtimeAbortSignal: blockScanRuntimeAbort.signal,
    nMinusOneFallbackEnabled: blockScanNMinusOneFallback,
    blindEnabled: blindProductionAudit,
    historicalReadOnly,
    startupWarmEnabled: enableBlockScan && !blindProductionAudit,
    isRestoredContinuation: () => restoredContinuation,
    latestPricingSnapshot: () =>
      priceRuntime?.currentRuntimeCoordinator?.latestPricingSnapshot?.() ?? latestRecordedSnapshotRef,
  });
  if (blockScanRethTransportScheduler) {
    const rawCompleteStartup = blockScanRethTransportScheduler.completeStartup.bind(
      blockScanRethTransportScheduler,
    );
    blockScanRethTransportScheduler.completeStartup = () => {
      const transitioned = rawCompleteStartup();
      initialCatchupTracker.onCompleteStartup();
      return transitioned;
    };
  }
  const basePoolSimRejected = blockScanSimRejects.poolPredicate();
  const priceRuntime = createBlockScanPriceRuntime({
    provider,
    rpcUrl,
    stateRpcBatchConcurrency: blockScanStateRpcConcurrency,
    ...executionIdentity,
    strictRuntimeRoot,
    entryTokens: flashEntryTokens,
    sqlStartupTrials: sqlProducer.trials,
    selectedAuthority: guardSqlSelectedAuthority({
      published: () => samplePricesPublished,
      issue: sqlProducer.selectedAuthority,
    }),
    checkStartupPrices: checkFirstPrices,
    requireFreshStartupDirections: () => pendingFreshStartupDirections,
    extraTouchedStateKeys: () => pendingExtraTouchedStateKeys,
    getDynamicForceRefreshEdgeIds: readDynamicForceRefreshEdgeIds,
    onOnChainTouchedStateKeysObserved: (keys) => {
      lastOnChainBlockTouchedKeys = keys;
    },
    fixedEffectiveWethInput: blockScanStageSettings.fixedEffectiveWethInput,
    blockScanRuntimeAbort,
    blockScanRethTransportScheduler,
    blockScanCfg,
    skipEffectiveEthView: priceWarmOnly,
    recordPricing: (publication) => {
      const obsStartedAt = performance.now();
      latestRecordedSnapshotRef = publication.snapshot;
      let checkFirstPricesMs = 0;
      let catchupTrackerMs = 0;
      let pricingListenersMs = 0;
      let syncRadarMs = 0;
      let continuationCaptureMs = 0;
      let radarDeferred = false;
      const pricingListenerBreakdownMs: number[] = [];
      const complete = Boolean(publication.snapshot.effectiveMids?.complete);
      if (publication.snapshot.effectiveMids?.complete) {
        pendingFreshStartupDirections = undefined;
        pendingExtraTouchedStateKeys = undefined;
        if (!samplePricesPublished) {
          const t0 = performance.now();
          checkFirstPrices(
            publication.snapshot.effectiveMids,
            publication.snapshot.graph.edges,
          );
          checkFirstPricesMs = performance.now() - t0;
          samplePricesPublished = true;
        }
        reconciledCatchupCommitted = true;
        const tCatchup = performance.now();
        initialCatchupTracker.onPricingRecorded(publication.snapshot);
        catchupTrackerMs = performance.now() - tCatchup;
        // Wake latency-critical pricing listeners (Backrun overlay + State-Stream/Mempool head)
        // BEFORE diagnostic radar delta syncing and background continuation capture.
        const publishedHeader = verifiedObservedHeaders.peek(
          publication.snapshot.sourceBlockHash,
        );
        const tListeners = performance.now();
        for (const listener of pricingListeners) {
          const tOne = performance.now();
          try {
            listener(publication.snapshot, publishedHeader);
          } catch (error) {
            console.warn(
              `[searcher/pricing-listener] listener failed: ` +
                `${error instanceof Error ? error.message : String(error)}`,
            );
          } finally {
            pricingListenerBreakdownMs.push(
              Math.round((performance.now() - tOne) * 1000) / 1000,
            );
          }
        }
        pricingListenersMs = performance.now() - tListeners;
        const tRadar = performance.now();
        radarDeferred = syncRadarQuotedEdges(
          publication.snapshot.effectiveMids,
          publication.snapshot.graph.edges,
          { deferHeavyFullRebuild: true },
        );
        syncRadarMs = performance.now() - tRadar;
        if (!priceWarmOnly || priceWarmCompleted) {
          const tCont = performance.now();
          continuationWriter?.capture({ fromHotRecordPricing: true });
          continuationCaptureMs = performance.now() - tCont;
        }
      }
      const totalMs = performance.now() - obsStartedAt;
      const round3 = (ms: number): number => Math.round(ms * 1000) / 1000;
      const timing: PublicationObserverTiming = Object.freeze({
        sourceBlock: publication.snapshot.sourceBlock,
        sourceBlockHash: publication.snapshot.sourceBlockHash,
        generation: publication.snapshot.generation,
        kind: publication.kind,
        complete,
        totalMs: round3(totalMs),
        checkFirstPricesMs: round3(checkFirstPricesMs),
        catchupTrackerMs: round3(catchupTrackerMs),
        pricingListenersMs: round3(pricingListenersMs),
        pricingListenerCount: pricingListenerBreakdownMs.length,
        pricingListenerBreakdownMs: Object.freeze(pricingListenerBreakdownMs),
        syncRadarMs: round3(syncRadarMs),
        radarDeferred,
        continuationCaptureMs: round3(continuationCaptureMs),
      });
      lastPublicationObserverTiming = timing;
      input.onPublicationObserverTiming?.(timing);
      if (logPublicationObserverTiming || totalMs >= 15) {
        console.log(`[searcher/publication-observer-timing] ${JSON.stringify(timing)}`);
      }
    },
    isPoolSimRejected: (edge) =>
      basePoolSimRejected(edge) ||
      strictRuntimeRoot.isBindingInvalidated(blockScanEdgeKey(edge)) ||
      sqlProducer.stateStreamStandbyEdgeKeys.has(blockScanEdgeKey(edge)),
    ...(sqlProducer.stateStreamStandbyEdgeKeys.size > 0
      ? { staticDisabledEdgeIds: sqlProducer.stateStreamStandbyEdgeKeys }
      : {}),
    poolSimRejectVersion: () =>
      blockScanSimRejects.poolVersion + strictRuntimeRoot.invalidatedBindingVersion(),
    startupExecutionPreflight,
  });
  const startupDynamicChecks = sqlProducer.touchBindings?.dynamicBindingChecks;
  if (startupDynamicChecks && startupDynamicChecks.size > 0) {
    const checkRes = await verifyDynamicTouchBindingChecks({
      bindingChecksByEdgeKey: startupDynamicChecks,
      call: (to, data) => provider.call({ to, data }),
      rpcCall: (method, params) => provider.send(method, params),
    });
    if (checkRes.mismatchedEdgeKeys.size > 0) {
      strictRuntimeRoot.markDynamicBindingMismatch(checkRes.mismatchedEdgeKeys);
      console.warn(
        `[searcher/touch-binding-check] ${JSON.stringify({
          checkedPairs: checkRes.checkedPairs,
          mismatchedEdges: checkRes.mismatchedEdgeKeys.size,
          sample: checkRes.mismatches.slice(0, 5),
        })}`,
      );
    }
  }
  const { strictSessionFor, blockScanAmountReference } = priceRuntime;
  const currentRuntimeCoordinator = priceRuntime.currentRuntimeCoordinator;

  console.log(
    "[searcher/live] SQL runtime catalog loaded: generation=" +
      lineage.generation +
      " cutoff=" +
      lineage.cutoffNumber +
      " catalog_hash=" +
      lineage.catalogHash +
      " instances=" +
      instanceCount +
      " edges=" +
      graph.length,
  );
  console.log(
    "[searcher/live] SQL baseline generation=" +
      baselineSummary.generation +
      " cutoff=" +
      baselineSummary.cutoffNumber +
      " instances=" +
      baselineSummary.activeInstanceCount +
      " producer baseline freeze (scan from " +
      baselineSummary.observationScanFrom +
      ")",
  );

  const poolRevertEvidenceDir = env.SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH
    ? resolve(
        dirname(env.SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH),
        "pool-revert-evidence",
      )
    : eventContext.path
      ? resolve(dirname(eventContext.path), "pool-revert-evidence")
      : undefined;
  const blockScanPoolRevertAttributor = blockScanPoolRevertFilter
    ? new BlockScanPoolRevertAttributor(blockScanSimRejects, poolRevertEvidenceDir)
    : undefined;
  console.log(
    `[searcher/blockscan-pool-revert-filter] ${JSON.stringify({
      enabled: blockScanPoolRevertFilter,
    })}`,
  );

  const activityReadFailed = (error: unknown): never => {
    const exhausted = isRpcQuotaExhaustedError(error);
    if (exhausted || (blindProductionAudit && isRpcThrottleError(error))) {
      console.error("[searcher/blockscan-activity] terminal RPC throttle; stopping runtime");
      onSimulationFatal({
        kind: "rpc-throttle",
        category: exhausted ? "rpc-quota" : "rpc-rate-limit",
      });
    }
    throw error;
  };
  const timedActivityRead = async <T>(
    method: string,
    block: unknown,
    read: () => Promise<T>,
  ): Promise<T> => {
    if (env.SEARCHER_STATE_LATENCY_DIAGNOSTICS !== "1") return read();
    const startedAtMs = Date.now();
    let returned = false;
    try {
      const result = await read();
      returned = true;
      return result;
    } finally {
      try {
        console.log(
          `[searcher/activity-read-timing] ${JSON.stringify({
            method,
            block: typeof block === "string" || typeof block === "number" ? block : null,
            startedAtMs,
            wallMs: Date.now() - startedAtMs,
            status: returned ? "returned" : "failed",
          })}`,
        );
      } catch {
        /* Diagnostics never change activity completeness or failure. */
      }
    }
  };
  const activityTransport = createBlockScanActivityTransport(
    rpcUrl,
    blockScanRethTransportScheduler === undefined
      ? undefined
      : {
          scheduler: blockScanRethTransportScheduler,
          signal: blockScanRuntimeAbort.signal,
        },
  );
  const recentBlockLogsByHash = new Map<string, readonly ObservedLogLike[]>();
  const recordFullBlockLogs = (blockHash: string, logs: readonly any[]): void => {
    const h = blockHash.toLowerCase();
    recentBlockLogsByHash.delete(h);
    recentBlockLogsByHash.set(
      h,
      logs.map((l) => ({
        address: String(l.address),
        topics: Array.isArray(l.topics) ? l.topics.map((t: unknown) => String(t)) : [],
        data: typeof l.data === "string" ? l.data : "0x",
        ...(typeof l.transactionHash === "string" ? { transactionHash: l.transactionHash } : {}),
      })),
    );
    while (recentBlockLogsByHash.size > 8) {
      const oldest = recentBlockLogsByHash.keys().next().value;
      if (oldest === undefined) break;
      recentBlockLogsByHash.delete(oldest);
    }
  };
  const blockScanRawActivityProvider: BlockTouchedProvider = {
    getLogs(filter) {
      blockScanRuntimeAbort.signal.throwIfAborted();
      const read = timedActivityRead(
        "eth_getLogs",
        "blockHash" in filter ? filter.blockHash : filter.fromBlock,
        () => activityTransport.getLogs(filter),
      ).catch(activityReadFailed);
      if ("blockHash" in filter && typeof filter.blockHash === "string") {
        const bh = filter.blockHash;
        return read.then((logs) => {
          if (Array.isArray(logs)) recordFullBlockLogs(bh, logs);
          return logs;
        });
      }
      return read;
    },
    send(method, params) {
      blockScanRuntimeAbort.signal.throwIfAborted();
      return timedActivityRead(method, params[0], () =>
        activityTransport.send(method, params),
      ).catch(activityReadFailed);
    },
  };
  const blockScanActivityProvider = new BlockScanActivityPrefetch(
    blockScanRawActivityProvider,
    blockScanRuntimeAbort.signal,
    blockScanActivitySettings.mode,
    isLoopbackRpcUrl(rpcUrl) ? [15, 45, 100] : [100, 250],
  );

  const observedTxTargetsByBlockHash = new Map<
    string,
    ReadonlyMap<string, ObservedBlockTxTarget>
  >();
  const recordObservedBlockTxTargets = (header: BlockScanObservedHeader): void => {
    const targets = observedBlockTxTargets(header);
    if (!targets) return;
    const h = header.hash.toLowerCase();
    observedTxTargetsByBlockHash.delete(h);
    observedTxTargetsByBlockHash.set(h, targets);
    while (observedTxTargetsByBlockHash.size > 64) {
      const oldest = observedTxTargetsByBlockHash.keys().next().value;
      if (oldest === undefined) break;
      observedTxTargetsByBlockHash.delete(oldest);
    }
  };
  const canonicalBlockLogsListeners = new Set<
    (event: {
      readonly blockNumber: number;
      readonly blockHash: string;
      readonly logs: readonly BlockTouchedLog[];
      readonly txTargetsByHash?: ReadonlyMap<string, ObservedBlockTxTarget>;
    }) => void
  >();
  const onCanonicalBlockLogs = (
    listener: (event: {
      readonly blockNumber: number;
      readonly blockHash: string;
      readonly logs: readonly BlockTouchedLog[];
      readonly txTargetsByHash?: ReadonlyMap<string, ObservedBlockTxTarget>;
    }) => void,
  ): (() => void) => {
    canonicalBlockLogsListeners.add(listener);
    return () => {
      canonicalBlockLogsListeners.delete(listener);
    };
  };

  const frozenProducerTopology: BlockScanFrozenTopologyDependencies = Object.freeze({
    topologyKey: sqlProducer.topologyKey,
    async observeHeader(blockNumber: number, control?: StateCallControl) {
      return blockScanActivityProvider.observeHeader(
        blockNumber,
        async () => {
          const readStartedAtMs = Date.now();
          const block =
            control === undefined
              ? parseBlockScanObservedHeader(
                  await provider
                    .send("eth_getBlockByNumber", [ethers.toQuantity(blockNumber), true])
                    .catch(activityReadFailed),
                  blockNumber,
                  blockScanChainId,
                )
              : await readBlockScanObservedHeader(
                  rpcUrl,
                  blockScanChainId,
                  blockNumber,
                  control,
                ).catch(activityReadFailed);
          if (control?.signal?.aborted) {
            throw new StateCallAbortedError("source header signal aborted", "signal");
          }
          if (control?.deadlineAtMs !== undefined && Date.now() >= control.deadlineAtMs) {
            throw new StateCallAbortedError("source header deadline aborted", "deadline");
          }
          recordObservedBlockTxTargets(block);
          console.log(
            `[searcher/source-header] ${JSON.stringify({
              sourceBlock: block.number,
              sourceBlockHash: block.hash.toLowerCase(),
              parentHash: block.parentHash.toLowerCase(),
              blockTimestamp: block.timestamp,
              observedAtMs: Date.now(),
              ...(env.SEARCHER_STATE_LATENCY_DIAGNOSTICS === "1"
                ? {
                    readStartedAtMs,
                    readWallMs: Date.now() - readStartedAtMs,
                  }
                : {}),
            })}`,
          );
          blockScanAmountReference.observeHeader(block);
          const stateRoot = observedBlockStateRoot(block);
          if (stateRoot) {
            nodeStrictSharedCache.seedHeader(rpcUrl, {
              number: block.number,
              hash: block.hash,
              parentHash: block.parentHash,
              stateRoot,
              timestamp: block.timestamp,
              gasLimit: block.gasLimit,
              baseFeePerGas: block.baseFeePerGas,
              chainId: blockScanChainId,
            });
          }
          const observed = rememberObservedHeader(block);
          input.onObservedBlockTimestamp?.(observed.timestamp);
          return observed;
        },
        control,
      );
    },
  });

  const blockScanShadowTraceReader =
    enableBlockScan && blockScanActivitySettings.mode === "logs-shadow"
      ? createWorkerBlockScanShadowTraceReader(
          env.SEARCHER_BLOCKSCAN_TRACE_SHADOW_RPC_URL || rpcUrl,
          {
            knownStateKeys:
              strictRuntimeRoot.pricingIndex().instanceIndexesByStateKey.keys(),
            dependencyAddresses: strictRuntimeRoot.blockTouchedDependencyAddresses(),
          },
        )
      : undefined;
  const blockScanTraceShadow =
    blockScanShadowTraceReader === undefined
      ? undefined
      : new BlockScanTraceShadow({
          chainId: Number(blockScanChainId),
          rootId: frozenProducerTopology.topologyKey,
          knownStateKeys:
            strictRuntimeRoot.pricingIndex().instanceIndexesByStateKey.keys(),
          perBlockRefreshStateKeys:
            strictRuntimeRoot.pricingIndex().perBlockRefreshStateKeys,
          readTrace: blockScanShadowTraceReader,
          classifyTrace: (raw, number, anchor, signal) =>
            resolveShadowTraceProjection(
              raw,
              number,
              anchor.hash,
              strictRuntimeRoot.resolveBlockTouchedStateKeys,
              signal,
            ),
          timeoutMs: blockScanActivitySettings.shadowTimeoutMs,
          maxConcurrent: blockScanActivitySettings.shadowMaxConcurrent,
          onResult: (event) =>
            console.log(
              `[searcher/activity-shadow] ${JSON.stringify({
                mode: "logs-shadow",
                comparison: "refresh-trigger-sets",
                activityCoverage: "logs-only-unverified",
                traceAffectsPricing: false,
                ...event,
              })}`,
            ),
        });
  const blockScanTouchedReadOptions: BlockTouchedReadOptions = Object.freeze<BlockTouchedReadOptions>({
    mode: blockScanActivitySettings.mode,
    shadow: blockScanTraceShadow,
    onCanonicalBlockLogs: (event) => {
      if (canonicalBlockLogsListeners.size === 0) return;
      const txTargetsByHash = observedTxTargetsByBlockHash.get(event.blockHash.toLowerCase());
      const payload = Object.freeze({
        blockNumber: event.blockNumber,
        blockHash: event.blockHash,
        logs: event.logs,
        ...(txTargetsByHash ? { txTargetsByHash } : {}),
      });
      for (const listener of canonicalBlockLogsListeners) {
        try {
          listener(payload);
        } catch {
          /* Non-authoritative observer never interrupts live block processing. */
        }
      }
    },
  });
  let traceShadowClosed = false;
  const closeTraceShadow = (): void => {
    if (traceShadowClosed || blockScanTraceShadow === undefined) return;
    traceShadowClosed = true;
    blockScanTraceShadow.close();
    blockScanShadowTraceReader?.close();
    try {
      console.log(
        `[searcher/activity-shadow-summary] ${JSON.stringify({
          mode: "logs-shadow",
          activityCoverage: "logs-only-unverified",
          traceAffectsPricing: false,
          ...blockScanTraceShadow.snapshot(),
        })}`,
      );
    } catch {
      /* Closing diagnostics never delays live shutdown. */
    }
  };
  if (blockScanRuntimeAbort.signal.aborted) closeTraceShadow();
  else blockScanRuntimeAbort.signal.addEventListener("abort", closeTraceShadow, { once: true });
  if (blockScanTraceShadow !== undefined) {
    console.log(
      `[searcher/activity-mode] ${JSON.stringify({
        mode: "logs-shadow",
        activityCoverage: "logs-only-unverified",
        traceAffectsPricing: false,
        submission: !atomicPolicy.dryRun && atomicPolicy.blockScanSubmit,
        shadowTimeoutMs: blockScanActivitySettings.shadowTimeoutMs,
        shadowMaxConcurrent: blockScanActivitySettings.shadowMaxConcurrent,
        separateShadowEndpoint: Boolean(env.SEARCHER_BLOCKSCAN_TRACE_SHADOW_RPC_URL),
        shadowParsing: "isolated-worker",
        shadowClassification: "cooperative-batches",
      })}`,
    );
  }
  if (blockScanActivitySettings.mode === "logs") {
    console.log(
      `[searcher/activity-mode] ${JSON.stringify({
        mode: "logs",
        activityCoverage: "logs-only-unverified",
        traceEnabled: false,
        submission: !atomicPolicy.dryRun && atomicPolicy.blockScanSubmit,
      })}`,
    );
  }

  const continuePrices = liveContinuationEnabled(
    env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED,
  );
  const continuationCatchupSource = startupCatchupSource(
    env.SEARCHER_BLOCKSCAN_STARTUP_CATCHUP_SOURCE,
  );
  const continuationDirectory = env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR;
  if (continuePrices && !continuationDirectory) {
    throw new Error("live continuation directory is required");
  }
  if (continuationDirectory) {
    if (
      !enableBlockScan ||
      blindProductionAudit ||
      blockScanNMinusOneFallback ||
      !blockScanCfg ||
      !startupExecutionPreflight
    ) {
      throw new Error("live continuation supports ordinary source-N blockscan only");
    }
    const fixedWethInputStr = blockScanStageSettings.fixedEffectiveWethInput?.toString() ?? null;
    const continuationContext = {
      chainId: String(blockScanChainId),
      activityMode: blockScanActivitySettings.mode,
      ...executionIdentity,
      executorCode: ethers.keccak256(
        finalSimulationExecutorRuntimeCode?.code ?? (await readStartupExecutorCode()),
      ),
      rawExecutionEntry,
      fixedWethInput: fixedWethInputStr,
      maxInputPathHops: resolveLiveSqlInputPathHops(),
      ...(fixedWethInputStr === null ? { spreadBps: blockScanCfg.minSpreadBps } : {}),
      cascade: resolveEffectiveAmountCascade(
        env.SEARCHER_BLOCKSCAN_EFFECTIVE_AMOUNT_CASCADE_ENABLED,
      ),
    };
    const identity = liveContinuationIdentity(continuationContext);

    const fundingByProviderAsset = new Map<string, unknown[]>();
    for (const fa of sqlProducer.fundingAssets) {
      const binding = fa.binding;
      const providerAddr = binding?.provider?.toLowerCase();
      const assetAddr = (binding?.asset ?? fa.asset)?.toLowerCase();
      if (!providerAddr || !assetAddr) continue;
      const key = `${providerAddr}:${assetAddr}`;
      const list = fundingByProviderAsset.get(key) ?? [];
      list.push({
        familyId: fa.familyId,
        asset: assetAddr,
        binding,
      });
      fundingByProviderAsset.set(key, list);
    }
    const { defaultProgramBindingStore } = await import("../venues/selector-program-bindings.js");
    const { sqlSelectorModules } = await import("../sql-edge-live-producer.js");
    const { selectExecutionPrograms } = await import("../venues/selector-program-role.js");
    const multiProgramExecDefCache = new Map<
      string,
      import("../venues/selector-native-definition.js").SelectorNativeExecutionDefinition | null
    >();
    const getMultiProgramExecDef = (
      selectorLower: string,
    ): import("../venues/selector-native-definition.js").SelectorNativeExecutionDefinition | null => {
      const cached = multiProgramExecDefCache.get(selectorLower);
      if (cached !== undefined) return cached;
      const mod = sqlSelectorModules.get(selectorLower);
      const execDef =
        mod &&
        mod.definition.domain !== "funding" &&
        mod.definition.domain !== "credit" &&
        mod.definition.domain !== "claim" &&
        selectExecutionPrograms(mod.definition).length > 1
          ? mod.definition
          : null;
      multiProgramExecDefCache.set(selectorLower, execDef);
      return execDef;
    };
    const multiProgramEligibleEdgeIds = new Set<string>();
    const sqlRowByEdgeId = new Map<string, EdgePricingDescriptorInput>();
    for (const sqlEdge of sqlProducer.sqlEdges) {
      const fundingOffer =
        fundingByProviderAsset.get(
          `${sqlEdge.poolAddress.toLowerCase()}:${sqlEdge.tokenIn.toLowerCase()}`,
        ) ?? null;
      const execDef = getMultiProgramExecDef(sqlEdge.selector.toLowerCase());
      if (execDef) multiProgramEligibleEdgeIds.add(sqlEdge.candidateInstanceKey);
      const programBinding = execDef
        ? defaultProgramBindingStore.getValidProgramKey(execDef, sqlEdge.candidateInstanceKey) ?? null
        : null;
      sqlRowByEdgeId.set(sqlEdge.candidateInstanceKey, {
        selector: sqlEdge.selector,
        poolAddress: sqlEdge.poolAddress,
        poolId: sqlEdge.poolId,
        callTarget: (sqlEdge as { callTarget?: string | null }).callTarget ?? null,
        hookData: sqlEdge.hookData ?? null,
        executionParams: sqlEdge.executionParamEvidence
          ? JSON.stringify(sqlEdge.executionParamEvidence)
          : null,
        fundingOffer,
        programBinding,
      });
    }
    const touchByEdgeId = new Map<string, EdgePricingTouchInput>();
    const tb = sqlProducer.touchBindings;
    if (tb) {
      const touchKeys = new Set<string>([
        ...tb.sqlExtraPoolTouches.keys(),
        ...tb.sqlExtraResourceKeys.keys(),
        ...tb.quarantinedEdgeKeys,
      ]);
      for (const k of touchKeys) {
        touchByEdgeId.set(k, {
          extraPoolTouches: tb.sqlExtraPoolTouches.get(k) ?? null,
          extraResourceKeys: tb.sqlExtraResourceKeys.get(k) ?? null,
          quarantined: tb.quarantinedEdgeKeys.has(k),
        });
      }
    }
    currentEdgePricingDigests = computeEdgePricingDigests({
      edges: graph,
      sqlRowByEdgeId,
      touchByEdgeId,
    });
    resolveBaselineEdgePricingDigests = (exportedPricing) => {
      // Flush newly learned multi-program bindings before publishing the baseline file so
      // binding persistence strictly precedes baseline publication on disk.
      defaultProgramBindingStore.flush();
      const exportedRows = exportedPricing.pricing.effectiveMids?.rows;
      const programBindingByEdgeId = new Map<string, string | null>();
      for (const sqlEdge of sqlProducer.sqlEdges) {
        const edgeId = sqlEdge.candidateInstanceKey;
        const execDef = getMultiProgramExecDef(sqlEdge.selector.toLowerCase());
        const currentStoreBinding = execDef
          ? defaultProgramBindingStore.getValidProgramKey(execDef, edgeId) ?? null
          : null;
        const startupBinding = sqlRowByEdgeId.get(edgeId)?.programBinding ?? null;
        const exportedRowVariantId = exportedRows?.get(edgeId)?.executionVerification?.variantId ?? null;
        programBindingByEdgeId.set(
          edgeId,
          resolveCoherentBaselineProgramBinding({
            eligibleForBinding: execDef !== null,
            exportedRowVariantId,
            currentStoreBinding,
            startupBinding,
          }),
        );
      }
      return computeEdgePricingDigests({
        edges: graph,
        sqlRowByEdgeId,
        touchByEdgeId,
        programBindingByEdgeId,
      });
    };

    const store = new LivePricingContinuationStore(continuationDirectory, identity);
    continuationStore = store;
    if (!continuePrices) {
      if (priceWarmOnly) {
        deferredPriceWarmFreshRound = true;
      } else {
        const archived = await store.beginFreshRound();
        console.log(
          `[searcher/live-continuation] ${JSON.stringify({
            phase: "new-logical-round",
            previousCheckpointArchived: archived,
          })}`,
        );
      }
    }
    const restored = continuePrices ? await store.read() : null;
    if (continuePrices && !restored) {
      if (priceWarmOnly) {
        deferredPriceWarmFreshRound = true;
      } else {
        throw new ContinuationMismatchError(
          "no matching continuation for these SQL tables; use --fresh-prices explicitly",
          "no-checkpoint",
        );
      }
    }
    const view = (at: {
      generation: number;
      sourceBlock: number;
      sourceBlockHash: string;
    }) =>
      graphViewCoordinator.build({
        id: "live-continuation",
        edges: graph,
        topologyKey: frozenProducerTopology.topologyKey,
        generation: at.generation,
        sourceBlock: at.sourceBlock,
        sourceBlockHash: at.sourceBlockHash,
      });
    let writerRestored = false;
    let rotateOnFirstBaseline:
      | {
          readonly prevMeta?: Partial<import("../blockscan-live-continuation.js").ContinuationEpochMeta>;
          readonly nextMeta?: Partial<
            Omit<
              import("../blockscan-live-continuation.js").ContinuationEpochMeta,
              "baselineBlock" | "headBlock" | "rotatedAtMs"
            >
          >;
        }
      | undefined;
    if (restored) {
      let restoredLagBlocks: number | undefined;
      if (!historicalReadOnly) {
        const currentHeadNumber = await provider.getBlockNumber();
        const lagBlocks = currentHeadNumber - restored.pricing.pricing.sourceBlock;
        restoredLagBlocks = lagBlocks;
        if (lagBlocks > LIVE_AUTO_CONTINUATION_MAX_LAG_BLOCKS) {
          throw new ContinuationMismatchError(
            `live continuation lag ${lagBlocks} blocks exceeds max auto-catchup bound ${LIVE_AUTO_CONTINUATION_MAX_LAG_BLOCKS}; use --fresh-prices explicitly`,
            "lag-exceeded",
          );
        }
      }
      await validateLiveContinuationAnchors(restored, blockScanAmountReference, (number) =>
        frozenProducerTopology.observeHeader(number),
      );
      if (
        !historicalReadOnly &&
        restoredLagBlocks !== undefined &&
        restoredLagBlocks >= 0 &&
        restoredLagBlocks <= VERIFIED_OBSERVED_HEADERS_MAX_ENTRIES
      ) {
        try {
          await prewarmRestoredContinuationAnchorActivity({
            headerCache: verifiedObservedHeaders,
            sourceBlockHash: restored.pricing.pricing.sourceBlockHash,
            activityProvider: blockScanActivityProvider,
            poolManager: ADDR.UNISWAP_V4_POOL_MANAGER,
            resolver: strictRuntimeRoot.resolveBlockTouchedStateKeys,
            mode: blockScanActivitySettings.mode,
            signal: blockScanRuntimeAbort.signal,
            deadlineAtMs: Date.now() + 15_000,
          });
        } catch (error) {
          if (blockScanRuntimeAbort.signal.aborted) throw error;
          console.warn(
            `[searcher/live-continuation] anchor retained-activity prewarm skipped ` +
              `block=${restored.pricing.pricing.sourceBlock} hash=${restored.pricing.pricing.sourceBlockHash}: ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const restoredVerifiedQuotedIds = new Set<string>();
      const normalizedRefreshSelectors =
        forceRefreshSelectors && forceRefreshSelectors.size > 0
          ? new Set([...forceRefreshSelectors].map((s) => s.toLowerCase()))
          : undefined;
      const restoreOutcome = await currentRuntimeCoordinator.restoreHistoricalBaseline(
        restored.pricing,
        {
          graph: view(restored.pricing.pricing),
          rawGraph: view(restored.pricing.raw),
          weth: ADDR.WETH,
          reconcileReady: {
            force: (normalizedRefreshSelectors?.size ?? 0) > 0,
            entryTokens: flashEntryTokens,
            ...(restored.edgePricingDigests
              ? { priorEdgePricingDigests: restored.edgePricingDigests }
              : {}),
            nextEdgePricingDigests: currentEdgePricingDigests,
            ownsPaidVariant: (edge, variant) =>
              strictRuntimeRoot.ownsSqlMarketVariant(edge, variant),
            retainUnquotedUnchangedEdge: (edge: TokenEdge) => {
              if (!normalizedRefreshSelectors || normalizedRefreshSelectors.size === 0) return true;
              const adapterLower = edge.adapterId.toLowerCase();
              const selMatch = /^execution:(0x[0-9a-f]{8}):/i.exec(adapterLower)?.[1];
              return !(
                normalizedRefreshSelectors.has(adapterLower) ||
                (selMatch !== undefined && normalizedRefreshSelectors.has(selMatch))
              );
            },
          },
          onVerifiedEffectiveRestore: (table, restoredGraph) => {
            if (store.ownsAnchoredEffectiveTable(restored, table)) {
              defaultProgramBindingStore.withDeferredFlush(() => {
                bindVerifiedSqlNativePoolRestore(
                  table,
                  restoredGraph.edges,
                  {
                    number: restoredGraph.sourceBlock,
                    hash: restoredGraph.sourceBlockHash,
                    generation: restoredGraph.generation,
                  },
                  (edge, variant) => strictRuntimeRoot.ownsSqlMarketVariant(edge, variant),
                  (edgeId, row) => {
                    restoredVerifiedQuotedIds.add(edgeId);
                    const v = row.executionVerification?.variantId;
                    if (
                      v &&
                      v.startsWith("sql-source-template:v1:") &&
                      multiProgramEligibleEdgeIds.has(edgeId)
                    ) {
                      defaultProgramBindingStore.bind(
                        edgeId,
                        `parameters:${v.slice("sql-source-template:v1:".length)}`,
                      );
                    }
                  },
                );
              });
            }
            syncRadarQuotedEdges(table, restoredGraph.edges);
          },
          control: {
            signal: blockScanRuntimeAbort.signal,
            deadlineAtMs: Date.now() + blockScanStartupWarmBudgetMs,
          },
        },
      );
      if (restoreOutcome.readyReconciled) {
        const aux = reconcileContinuationAuxiliaryToReady({
          startup: restored.startup,
          simRejects: restored.simRejects,
          nextEdges: graph,
          retainedBoundEdgeIds: restoreOutcome.retainedBoundEdgeIds,
          unboundEdgeIds: restoreOutcome.unboundEdgeIds,
        });
        startupExecutionPreflight.restoreContinuation(aux.startup);
        blockScanSimRejects.restoreContinuation(aux.simRejects, graph);
        if (restoreOutcome.unboundEdgeIds.size > 0) {
          currentRuntimeCoordinator.reopenDisabledEdges(restoreOutcome.unboundEdgeIds);
          pendingFreshStartupDirections = new Set(restoreOutcome.unboundEdgeIds);
        }
        console.log(
          `[searcher/live-continuation] ${JSON.stringify({
            phase: "ready-reconciled",
            retainedBoundDirections: restoreOutcome.retainedBoundEdgeIds.size,
            unboundFreshDirections: restoreOutcome.unboundEdgeIds.size,
            unsupportedDirections: restoreOutcome.unsupportedEdgeIds.size,
            priorConsumedDirections: restoreOutcome.priorConsumedDirections,
            nextConsumedDirections: restoreOutcome.nextConsumedDirections,
            addedDirections: restoreOutcome.addedDirections,
            removedDirections: restoreOutcome.removedDirections,
            removedSimRejectPools: aux.removedSimRejectPools,
          })}`,
        );
      } else {
        startupExecutionPreflight.restoreContinuation(restored.startup);
        blockScanSimRejects.restoreContinuation(restored.simRejects, graph);
      }
      if (normalizedRefreshSelectors && normalizedRefreshSelectors.size > 0) {
        const mergedFresh = new Set<string>(pendingFreshStartupDirections ?? []);
        const mergedTouched = new Set<string>(pendingExtraTouchedStateKeys ?? []);
        for (const edge of graph) {
          const adapterLower = edge.adapterId.toLowerCase();
          const selectorMatch = /^execution:(0x[0-9a-f]{8}):/i.exec(adapterLower)?.[1];
          if (
            normalizedRefreshSelectors.has(adapterLower) ||
            (selectorMatch !== undefined && normalizedRefreshSelectors.has(selectorMatch))
          ) {
            mergedTouched.add((edge.stateResourceKey ?? edge.target).toLowerCase());
            mergedFresh.add(blockScanEdgeKey(edge));
          }
        }
        if (mergedFresh.size > 0) {
          currentRuntimeCoordinator.reopenDisabledEdges(mergedFresh);
          pendingFreshStartupDirections = mergedFresh;
        }
        if (mergedTouched.size > 0) {
          pendingExtraTouchedStateKeys = mergedTouched;
        }
      }
      if (computeExtraRefresh) {
        const latestEff = currentRuntimeCoordinator.latestPricingSnapshot()?.effectiveMids;
        if (latestEff) {
          const extra = computeExtraRefresh(latestEff);
          const mergedFresh = new Set<string>(pendingFreshStartupDirections ?? []);
          const mergedTouched = new Set<string>(pendingExtraTouchedStateKeys ?? []);
          for (const k of extra.touchedStateKeys) mergedTouched.add(k.toLowerCase());
          for (const id of extra.requireFreshEdgeIds) mergedFresh.add(id);
          if (mergedFresh.size > 0) {
            currentRuntimeCoordinator.reopenDisabledEdges(mergedFresh);
            pendingFreshStartupDirections = mergedFresh;
          }
          if (mergedTouched.size > 0) {
            pendingExtraTouchedStateKeys = mergedTouched;
          }
        }
      }
      startupExecutionPreflight.defer(true);
      restoredContinuation = true;
      restoredVerifiedQuotedCount = restoredVerifiedQuotedIds.size;
      const needsBaselineRotation =
        restoreOutcome.readyReconciled ||
        (normalizedRefreshSelectors?.size ?? 0) > 0 ||
        (pendingFreshStartupDirections?.size ?? 0) > 0 ||
        (pendingExtraTouchedStateKeys?.size ?? 0) > 0;
      acceptanceForceBaselineRefresh = needsBaselineRotation;
      writerRestored = !needsBaselineRotation;
      reconciledCatchupCommitted = !needsBaselineRotation;
      if (needsBaselineRotation) {
        rotateOnFirstBaseline = {
          prevMeta: store.currentMeta() ?? undefined,
          nextMeta: sqlProducer.readyMeta,
        };
      }
      console.log(
        `[searcher/live-continuation] ${JSON.stringify({
          phase: "restored",
          sourceBlock: restored.pricing.pricing.sourceBlock,
          sourceBlockHash: restored.pricing.pricing.sourceBlockHash,
          observations: restored.startup.rows.length,
          readyReconciled: restoreOutcome.readyReconciled,
          trading: false,
          identity,
        })}`,
      );
    } else {
      console.log(
        `[searcher/live-continuation] ${JSON.stringify({
          phase: continuePrices ? "no-checkpoint-cold-start" : "disabled-cold-start",
          identity,
        })}`,
      );
    }
    if (!(priceWarmOnly && deferredPriceWarmFreshRound)) {
      continuationWriter = new LivePricingContinuationWriter({
        store,
        coordinator: currentRuntimeCoordinator,
        amounts: blockScanAmountReference,
        startup: startupExecutionPreflight,
        simRejects: blockScanSimRejects,
        restored: writerRestored,
        edgePricingDigests: currentEdgePricingDigests,
        resolveBaselineEdgePricingDigests,
        baselineMeta: sqlProducer.readyMeta,
        ...(rotateOnFirstBaseline ? { rotateOnFirstBaseline } : {}),
        onEvent: (event) =>
          console.log(`[searcher/live-continuation] ${JSON.stringify(event)}`),
      });
    }
  }

  const readContinuationHeader = async (number: number, range: ActivityRangeControl) => {
    if (
      !Number.isSafeInteger(number) ||
      number < 0 ||
      (range.deadlineAtMs !== undefined && !Number.isFinite(range.deadlineAtMs))
    ) {
      throw new Error("invalid continuation header request");
    }
    const check = () => {
      if (range.signal?.aborted) {
        throw new StateCallAbortedError("source header signal aborted", "signal");
      }
      if (range.deadlineAtMs !== undefined && Date.now() >= range.deadlineAtMs) {
        throw new StateCallAbortedError("source header deadline aborted", "deadline");
      }
    };
    check();
    const raw = await timedActivityRead("eth_getBlockByNumber", number, () =>
      activityTransport.sendWithControl(
        "eth_getBlockByNumber",
        [ethers.toQuantity(number), true],
        range,
      ),
    ).catch(activityReadFailed);
    check();
    const parsed = parseBlockScanObservedHeader(raw, number, blockScanChainId);
    recordObservedBlockTxTargets(parsed);
    return rememberObservedHeader(parsed);
  };
  const requireStartupCoverage = <
    T extends { readonly passiveTouchedAddresses?: readonly string[] },
  >(
    header: T,
  ): T => {
    if (header.passiveTouchedAddresses === undefined) {
      throw new Error("startup catchup lacks complete consensus activity coverage");
    }
    return header;
  };
  const readStartupHeader = async (number: number, range: ActivityRangeControl) =>
    requireStartupCoverage(await readContinuationHeader(number, range));
  const catchupPrefetchRaw = Number(env.SEARCHER_CATCHUP_PREFETCH_CONCURRENCY ?? "16");
  const catchupPrefetchConcurrency =
    Number.isSafeInteger(catchupPrefetchRaw) && catchupPrefetchRaw > 1
      ? Math.min(catchupPrefetchRaw, 32)
      : 1;
  const readTouchedWithCoverage = (
    blockNumber: number,
    header: Parameters<BlockScanRuntimeLoopDependencies["readBlockSwapTouched"]>[1],
    range: ActivityRangeControl | undefined,
    requireCoverage: boolean,
  ) => {
    if (requireCoverage) {
      if (!header?.transactionHashes) {
        throw new Error("startup catchup lacks canonical activity anchor");
      }
      requireStartupCoverage(header);
    }
    const rangeTransitions =
      range !== undefined && Number.isSafeInteger(range.previousSource?.number)
        ? blockNumber - range.previousSource.number
        : 0;
    const readOptions =
      rangeTransitions > 1 && catchupPrefetchConcurrency > 1
        ? {
            ...blockScanTouchedReadOptions,
            prefetchConcurrency: catchupPrefetchConcurrency,
            skipDiagnostics: rangeTransitions > 4,
          }
        : blockScanTouchedReadOptions;
    return blockScanActivityProvider.withBlockActivity(
      header?.hash,
      () =>
        readBlockTouchedStateKeys(
          blockScanActivityProvider,
          blockNumber,
          ADDR.UNISWAP_V4_POOL_MANAGER,
          header?.transactionHashes === undefined
            ? undefined
            : (() => {
                const topTargets =
                  (header as { topLevelCallTargets?: readonly string[] }).topLevelCallTargets ??
                  observedBlockTopLevelTargets(header as BlockScanObservedHeader);
                return {
                  hash: header.hash,
                  parentHash: header.parentHash,
                  transactionHashes: header.transactionHashes,
                  passiveTouchedAddresses: header.passiveTouchedAddresses,
                  ...(topTargets !== undefined ? { topLevelCallTargets: topTargets } : {}),
                };
              })(),
          range === undefined
            ? undefined
            : {
                ...range,
                readHeader: (number) =>
                  requireCoverage
                    ? readStartupHeader(number, range)
                    : readContinuationHeader(number, range),
              },
          strictRuntimeRoot.resolveBlockTouchedStateKeys,
          readOptions,
        ),
      range,
    );
  };
  const readRuntimeTouched: BlockScanRuntimeLoopDependencies["readBlockSwapTouched"] = (
    number,
    header,
    range,
  ) => readTouchedWithCoverage(number, header, range, false);
  const readStartupTouched: BlockScanRuntimeLoopDependencies["readBlockSwapTouched"] = (
    number,
    header,
    range,
  ) => readTouchedWithCoverage(number, header, range, true);
  const startupActivityCollector = new StartupActivityCollector<
    NonNullable<Parameters<BlockScanRuntimeLoopDependencies["readBlockSwapTouched"]>[1]>
  >({
    readHeader: readStartupHeader,
    readRange: readStartupTouched,
  });

  const backrunStatePublisher: Pick<BufferedBlockScanBackrunStatePublisher, "publish"> =
    input.backrunStatePublisher ?? { publish() {} };

  let radarBlockCounter = 0;
  const directFinalSimulation =
    enableBlockScan && blockScanFinalSimulationMethod === "eth_simulateV1"
      ? Object.assign(executionCore.createSimulator(), { concurrency: blockScanFinalSimulationConcurrency })
      : undefined;
  const execution = executionCore.blockScan({
    policy: atomicPolicy, settings: blockScanStageSettings, simulator: directFinalSimulation,
    simRejects: blockScanSimRejects, poolRevertAttributor: blockScanPoolRevertAttributor,
    record: logBlockScanAmountEvent,
  });
  const runtimeAtomicPolicy = execution.atomic.config;
  const blockScanRuntimeLoop = new BlockScanRuntimeLoop({
    enabled: enableBlockScan,
    ...(historicalReadOnly ? { historicalReadOnly: true as const } : {}),
    ...(input.pricesOnlyHeads
      ? {
          diagnosticForHead: () => ({
            through: "prices" as const,
            onSnapshot() {},
            onEnumeration() {},
            onComplete() {},
          }),
        }
      : {}),
    onHotPassActiveChange: (active) => continuationWriter?.setHotPassActive(active),
    onPassSettled: () => {
      if (!priceWarmOnly || priceWarmCompleted) continuationWriter?.capture();
    },
    readReorgActivity: createLiveReorgActivityReader({
      headerCache: verifiedObservedHeaders,
      readCanonicalHeader: readStartupHeader,
      fetchHeaderByHash: (hash, range) =>
        readBlockScanObservedHeader(
          rpcUrl,
          blockScanChainId,
          hash,
          range,
        ).catch(activityReadFailed),
      requireCoverage: requireStartupCoverage,
      onObservedHeader: recordObservedBlockTxTargets,
      activityProvider: blockScanActivityProvider,
      poolManager: ADDR.UNISWAP_V4_POOL_MANAGER,
      resolver: strictRuntimeRoot.resolveBlockTouchedStateKeys,
      readOptions: blockScanTouchedReadOptions,
    }),
    ...(restoredContinuation
      ? {
          liveContinuation: {
            async readInitialTouched(_number, header, range) {
              // Project-wide policy: Live startup catchup uses RPC exclusively (BigQuery is disabled).
              assert.equal(continuationCatchupSource, "rpc");
              return startupActivityCollector.collect({
                target: header,
                range: { ...range, previousSource: range.previousSource },
              });
            },
            async revalidateStartup(
              pricing: import("../blockscan-state-coordinator.js").BlockScanStateSnapshot,
              control: AdapterWorkControl,
            ) {
              const effective = pricing.effectiveMids!;
              const backend = new PinnedRethQuoteBackend(rpcUrl, effective.source.hash, {
                ...control,
                maxBatchSize: 64,
                maxConcurrentBatches: blockScanStateRpcConcurrency,
                transportLane: "producer-bulk",
                retryRpcThrottle: true,
                allowSingleCallFallback: false,
                transportScheduler: blockScanRethTransportScheduler,
              });
              const strictQuotes = createEffectiveQuoteSessions((requiredEdgeIds) =>
                strictSessionFor({
                  purpose: "startup-price",
                  source: effective.source,
                  control,
                  fundingAssets: [],
                  requiredEdgeIds,
                  exactCallBackend: backend,
                }),
              );
              const sessions = startupPriceSessions({
                strict: strictQuotes,
                trials: sqlProducer.trials,
                source: effective.source,
                executor: executionIdentity.executor,
              });
              console.log(
                `[searcher/live-continuation] ${JSON.stringify({
                  phase: "revalidating-startup",
                  sourceBlock: pricing.sourceBlock,
                  trading: false,
                })}`,
              );
              startupExecutionPreflight!.defer(false);
              try {
                await startupExecutionPreflight!.run({
                  effective,
                  edges: pricing.graph.edges,
                  control,
                  prepareQuote: sessions.prepareQuote,
                  sessionFor: sessions.sessionFor,
                });
              } finally {
                startupExecutionPreflight!.defer(true);
                await backend.closeAndDrain();
              }
            },
          },
        }
      : {}),
    blockScanConfig: blockScanCfg,
    executionWorkers: blockScanExecutionWorkers,
    finalSimulationWorkers: blockScanFinalSimulationWorkers,
    directFinalSimulation,
    rpcUrl,
    strictSession: strictSessionFor,
    sourceSimulationFactory,
    rpcThrottleObservation: blindProductionAudit ? undefined : rpcThrottleObservation,
    rethTransportScheduler: blockScanRethTransportScheduler,
    runtimeAbort: blockScanRuntimeAbort,
    sharedPlanner,
    backrunStatePublisher,
    routeTelemetry: blockScanRouteTelemetry,
    ...(solverInputRecorder === undefined
      ? {}
      : {
          recordSolvedInput(
            solvedInput: Parameters<
              NonNullable<BlockScanRuntimeLoopDependencies["recordSolvedInput"]>
            >[0],
          ) {
            try {
              const executionInput = buildEthSimulateV1ExecutionInput({
                source: solvedInput.source,
                header: solvedInput.header,
                executor: executionIdentity.executor,
                owner: executionIdentity.transactionOrigin,
                profitToken: solvedInput.resolved.profitToken,
                scriptHex: solvedInput.scriptHex,
                ...(rawExecutionEntry &&
                canUseRawExecuteCalldata(ethers.getBytes(solvedInput.scriptHex))
                  ? { executionEntry: "raw" as const }
                  : {}),
                ...(finalSimulationExecutorRuntimeCode === undefined
                  ? {}
                  : { executorRuntimeCode: finalSimulationExecutorRuntimeCode }),
              });
              const receipt = solverInputRecorder.record({
                source: solvedInput.source,
                opportunityId: makeBlockScanOpportunityId({
                  sourceBlock: solvedInput.source.number,
                  cycleId: solvedInput.opportunity.cycleId,
                  startToken: solvedInput.opportunity.flashToken,
                  seedPools: solvedInput.opportunity.seedEdges.map(
                    (edge) => edge.target,
                  ),
                }),
                route: blockScanRouteLocator(solvedInput.opportunity),
                solverIndex: solvedInput.solverIndex,
                candidateIndex: solvedInput.candidateIndex,
                flashAmount: solvedInput.resolved.flashAmount,
                quoteProfit: solvedInput.resolved.netProfit,
                profitToken: solvedInput.resolved.profitToken,
                templateName: solvedInput.resolved.templateName,
                executionInput,
              });
              if (receipt.sequence === 1) {
                console.log(
                  `[searcher/solver-inputs] first complete input saved source=${solvedInput.source.number}`,
                );
              }
            } catch {
              console.error(
                "[searcher/solver-inputs] fatal recording failed; stopping observation",
              );
              const failure = new Error("private solver execution input recording failed");
              requestRuntimeStop.fail(failure);
              throw failure;
            }
          },
        }),
    frozenTopology: frozenProducerTopology,
    directStateFundingHolders: sqlProducer.directStateFundingHolders,
    blind: input.blind ?? {
      enabled: false,
      activeSource: () => null,
      preparedBase: () => null,
      preparedArtifacts: () => null,
      dynamicResetNonce: () => null,
    },
    exactRefineHardBudgetMs: blockScanExactRefineHardBudgetMs,
    exactRefineEnabled: blockScanExactRefineEnabled,
    largeGraphEdgeThreshold: blockScanLargeGraphEdgeThreshold,
    largeGraphPassBudgetMs: blockScanLargeGraphPassBudgetMs,
    passBudgetMs: blockScanPassBudgetMs,
    startupWarmEnabled: enableBlockScan && !blindProductionAudit,
    startupWarmBudgetMs: blockScanStartupWarmBudgetMs,
    startupWarmCache:
      !blindProductionAudit && enableBlockScan && env.SEARCHER_BLOCKSCAN_STARTUP_CACHE_DIR
        ? new BlockScanStartupCache(
            env.SEARCHER_BLOCKSCAN_STARTUP_CACHE_DIR,
            startupCacheNamespace([
              1,
              Number(blockScanChainId),
              frozenProducerTopology.topologyKey,
              executionIdentity.executor,
              executionIdentity.transactionOrigin,
              blockScanStageSettings.fixedEffectiveWethInput?.toString() ?? null,
              env.SEARCHER_BLOCKSCAN_STARTUP_CACHE_NAMESPACE ?? null,
              sqlProducer.fingerprint,
            ]),
          )
        : undefined,
    nMinusOneFallbackEnabled: blockScanNMinusOneFallback,
    nMinusOneStateBudgetMs: blockScanNMinusOneStateBudgetMs,
    nMinusOneFamilySettleBudgetMs: blockScanNMinusOneFamilySettleMs,
    nMinusOneMaxGraphLagBlocks: blockScanNMinusOneMaxGraphLagBlocks,
    hotPricingFamilyBudgetMs: blockScanHotPricingFamilyBudgetMs,
    runtimePublicationReserveMs: blockScanRuntimePublicationReserveMs,
    refineCandidates: blockScanRefineCandidates,
    solveReserveMs: blockScanSolveReserveMs,
    amountReference: blockScanAmountReference,
    ...execution.loop,
    exactConcurrency: blockScanExactConcurrency,
    exactProbeTimeoutMs: blockScanExactProbeTimeoutMs,
    exactRpcBatchSize: blockScanExactRpcBatchSize,
    exactRpcBatchConcurrency: blockScanExactRpcBatchConcurrency,
    stateRpcBatchConcurrency: blockScanStateRpcConcurrency,
    executorAddress: ethers.getAddress(input.botvmAddress),
    readBlockSwapTouched: readRuntimeTouched,
    reportPhysicalTouches({ base, target, mode, rawKeys }) {
      const journal = strictRuntimeRoot.resolveBlockTouchedStateKeys.poolTouchCounts?.();
      if (!journal) return;
      const summary =
        mode === "reorg"
          ? { coverage: "unavailable", reason: "two_branches" }
          : mode === "initial" && continuationCatchupSource !== "rpc"
            ? { coverage: "unavailable", reason: "indexed_activity" }
            : journal.summary(base, target, blockScanActivitySettings.mode);
      console.log(
        `[searcher/sql-pool-touch-counts] ${JSON.stringify({
          previousSource: base,
          source: target,
          scope: mode,
          activityMode: blockScanActivitySettings.mode,
          rawTouchedStateKeys: rawKeys,
          ...summary,
        })}`,
      );
      try {
        const radar =
          strictRuntimeRoot.resolveBlockTouchedStateKeys.unadaptedActivityRadar?.();
        if (radar) {
          const includeTopLists = mode === "initial" || radarBlockCounter++ % 10 === 0;
          console.log(
            `[searcher/unadapted-activity-radar] ${JSON.stringify(
              radar.summary(base, target, blockScanActivitySettings.mode, includeTopLists),
            )}`,
          );
          if (
            env.SEARCHER_UNADAPTED_RADAR_TX_ENRICH === "1" &&
            !historicalReadOnly &&
            includeTopLists &&
            !blindProductionAudit &&
            !input.isShuttingDown() &&
            !blockScanRuntimeAbort.signal.aborted
          ) {
            const cands = radar.pendingTxEnrichmentCandidates(2);
            if (cands.length > 0) {
              void Promise.allSettled(
                cands.map(async ({ contract, txHash }) => {
                  const tx = await provider.getTransaction(txHash);
                  if (tx?.to && tx.data && tx.data.length >= 10) {
                    radar.recordOuterCall(contract, {
                      to: tx.to.toLowerCase(),
                      selector: tx.data.slice(0, 10).toLowerCase(),
                    });
                  }
                }),
              ).catch(() => {});
            }
          }
        }
      } catch {
        /* Diagnostic only. */
      }
    },
    currentHeadEvidenceFamilyForEdge(edgeAdapterId) {
      return PRODUCTION_STRICT_FAMILY_DECLARATIONS.currentHeadEvidenceFamilyForEdge(
        edgeAdapterId,
      );
    },
    currentHeadEvidenceScopeKeyForEdge(edge) {
      return PRODUCTION_STRICT_FAMILY_DECLARATIONS.currentHeadEvidenceScopeKeyForEdge(edge);
    },
    currentHeadEvidenceScopeKeys(evidence) {
      return PRODUCTION_STRICT_FAMILY_DECLARATIONS.currentHeadEvidenceScopeKeys(evidence);
    },
    isCurrentHeadEvidenceFamily(familyId) {
      return PRODUCTION_STRICT_FAMILY_DECLARATIONS.isCurrentHeadEvidenceFamily(familyId);
    },
    isShuttingDown: input.isShuttingDown,
    blockScanGraph: () => blockScanGraph,
    blockScanPlanner: () => blockScanPlanner,
    currentRuntimeCoordinator: () => currentRuntimeCoordinator,
    flashTokens: () => flashTokens,
    buildGraphView(viewInput) {
      return graphViewCoordinator.build({
        id: viewInput.id,
        topologyKey: viewInput.topologyKey,
        generation: viewInput.generation,
        sourceBlock: viewInput.sourceBlock,
        sourceBlockHash: viewInput.sourceBlockHash,
        edges: viewInput.edges,
      });
    },
    readBlockHash,
    formatRouteKey: formatBlockScanRouteKey,
    formatRing: formatBlockScanRing,
    submitAtomic(atomicInput) {
      const observedSourceHeader = historicalReadOnly
        ? verifiedObservedHeaders.peek(atomicInput.sourceBlockHash)
        : undefined;
      return maybeSubmitBlockScanAtomic({
        ...atomicInput,
        ...execution.atomic,
        ...(historicalReadOnly ? { historicalReadOnly: true } : {}),
        ...(observedSourceHeader ? { observedSourceHeader } : {}),
        ...(dryRunRecordOnly ? { dryRunRecordOnly: true } : {}),
        provider,
        bundleRouter,
        submissionCoordinator,
        onSuccessfulSimulation: (sample) =>
          blockScanAmountReference.recordSimulation(sample),
        strategyVersions: {
          strategy_view_version: intake.version,
          blockscan_view_hash: intake.version,
        },
        collectBlindAudit: blindProductionAudit,
      });
    },
  });

  if (restoredContinuation) {
    blockScanRuntimeLoop.restoreLiveContinuation();
  }

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      closeTraceShadow();
      unsubscribeClaimListener?.();
      await pendingClaimPass?.catch(() => {});
      try {
        const settled = await Promise.allSettled([
          blockScanRuntimeLoop.shutdown(),
          blockScanActivityProvider.closeAndDrain(),
        ]);
        activityTransport.destroy();
        const failure = settled.find((result) => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
      } catch (error) {
        console.warn(
          `[searcher/live] block-scan shutdown failed: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (reconciledCatchupCommitted && (!priceWarmOnly || priceWarmCompleted)) {
        try {
          continuationWriter?.capture();
          await continuationWriter?.flush();
        } catch {
          console.error(
            "[searcher/live-continuation] final_checkpoint_failed; latest prior checkpoint remains available",
          );
        }
      }
      try {
        await blockScanRouteTelemetry.shutdown();
      } catch (error) {
        console.warn(
          `[searcher/live] block-scan route telemetry shutdown failed: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (solverInputRecorder) {
        solverInputRecorder.close();
        console.log(
          `[searcher/solver-inputs] closed ${JSON.stringify(solverInputRecorder.snapshot())}`,
        );
      }
      if (nodeFundingCachePath) {
        try {
          saveNodeFundingCacheToFile(nodeFundingCachePath, nodeFundingCache);
        } catch {
          /* Best-effort offline cache persistence. */
        }
      }
      for (const worker of [
        ...blockScanExecutionWorkers,
        ...blockScanFinalSimulationWorkers,
      ]) {
        worker.state.stop();
      }
    })();
    return shutdownPromise;
  };

  const resolveKnownOrReadBlockHash = async (blockNumber: number): Promise<string> => {
    if (historicalReadOnly) {
      for (const obs of verifiedObservedHeaders.values()) {
        if (obs.number === blockNumber) return obs.hash;
      }
    }
    return readBlockHash(provider, blockNumber);
  };

  const warm = async (anchorBlockNumber: number): Promise<WarmBlockResult> => {
    assert(enableBlockScan, "warm() requires SEARCHER_ENABLE_BLOCK_SCAN=1");
    assert(
      Number.isSafeInteger(anchorBlockNumber) && anchorBlockNumber >= 0,
      `invalid warm anchor block ${anchorBlockNumber}`,
    );
    const startedAtMs = Date.now();
    const anchorBlockHash = await resolveKnownOrReadBlockHash(anchorBlockNumber);
    blockScanActivityProvider.noteHead(anchorBlockNumber, anchorBlockHash);
    let priorForWarmCheck: ReturnType<typeof currentRuntimeCoordinator.latestPricingSnapshot> = null;
    let expectedUpdatedSnapshot = false;
    if (restoredContinuation) {
      const prior = currentRuntimeCoordinator.latestPricingSnapshot();
      assert(prior?.effectiveMids?.complete, "restored continuation lacks complete pricing");
      priorForWarmCheck = prior;
      if (anchorBlockNumber - prior.sourceBlock > CONTINUATION_RETAIN_WINDOW_BLOCKS) {
        throw new ContinuationMismatchError(
          `continuation lag ${anchorBlockNumber - prior.sourceBlock} blocks exceeds max window ${CONTINUATION_RETAIN_WINDOW_BLOCKS}; use --fresh-prices explicitly`,
          "lag-exceeded",
        );
      }
      if (prior.sourceBlock === anchorBlockNumber) {
        const needsSameAnchorRefresh =
          (pendingFreshStartupDirections?.size ?? 0) > 0 ||
          (pendingExtraTouchedStateKeys?.size ?? 0) > 0 ||
          acceptanceForceBaselineRefresh;
        if (!needsSameAnchorRefresh) {
          if (restoredVerifiedQuotedCount > 0) {
            console.log(
              "[searcher/sql-price-publication] " +
                JSON.stringify({
                  sourceBlock: anchorBlockNumber,
                  usable: restoredVerifiedQuotedCount,
                  complete: true,
                  restored: true,
                }),
            );
            samplePricesPublished = true;
          } else {
            checkFirstPrices(prior.effectiveMids, prior.graph.edges);
            samplePricesPublished = true;
          }
        } else {
          expectedUpdatedSnapshot = true;
          startupExecutionPreflight?.defer(false);
          try {
            await blockScanRuntimeLoop.runHead(anchorBlockNumber, {
              sourceHeadSeenAtMs: startedAtMs,
              sourceHeadSeenAtMonotonicMs: performance.now(),
            });
          } finally {
            startupExecutionPreflight?.defer(true);
          }
        }
        blockScanRuntimeLoop.schedule(anchorBlockNumber, {
          sourceHeadSeenAtMs: startedAtMs,
          sourceHeadSeenAtMonotonicMs: performance.now(),
        });
        await blockScanRuntimeLoop.waitForIdle();
      } else {
        assert(
          anchorBlockNumber > prior.sourceBlock,
          `warm anchor ${anchorBlockNumber} is behind restored baseline ${prior.sourceBlock}`,
        );
        expectedUpdatedSnapshot = true;
        blockScanRuntimeLoop.schedule(anchorBlockNumber, {
          sourceHeadSeenAtMs: startedAtMs,
          sourceHeadSeenAtMonotonicMs: performance.now(),
        });
        await blockScanRuntimeLoop.waitForIdle();
        if (!samplePricesPublished) {
          const caughtUp = currentRuntimeCoordinator.latestPricingSnapshot();
          if (caughtUp?.effectiveMids?.complete) {
            checkFirstPrices(caughtUp.effectiveMids, caughtUp.graph.edges);
            samplePricesPublished = true;
          }
        }
      }
    } else {
      await blockScanRuntimeLoop.runHead(anchorBlockNumber, {
        sourceHeadSeenAtMs: startedAtMs,
        sourceHeadSeenAtMonotonicMs: performance.now(),
      });
    }
    const latest = currentRuntimeCoordinator.latestPricingSnapshot();
    const effective = latest?.effectiveMids;
    assert(
      samplePricesPublished &&
        latest?.sourceBlock === anchorBlockNumber &&
        effective?.complete === true &&
        (!expectedUpdatedSnapshot || latest !== priorForWarmCheck),
      `BlockScan warm at block ${anchorBlockNumber} did not publish a complete initial price snapshot`,
    );
    if (priceWarmOnly && deferredPriceWarmFreshRound && continuationStore && startupExecutionPreflight) {
      continuationWriter = new LivePricingContinuationWriter({
        store: continuationStore,
        coordinator: currentRuntimeCoordinator,
        amounts: blockScanAmountReference,
        startup: startupExecutionPreflight,
        simRejects: blockScanSimRejects,
        restored: false,
        edgePricingDigests: currentEdgePricingDigests,
        ...(resolveBaselineEdgePricingDigests ? { resolveBaselineEdgePricingDigests } : {}),
        baselineMeta: sqlProducer.readyMeta,
        rotateOnFirstBaseline: {
          prevMeta: continuationStore.currentMeta() ?? undefined,
          nextMeta: sqlProducer.readyMeta,
        },
        onEvent: (event) =>
          console.log(`[searcher/live-continuation] ${JSON.stringify(event)}`),
      });
      deferredPriceWarmFreshRound = false;
    }
    reconciledCatchupCommitted = true;
    initialCatchupTracker.markReady();
    continuationWriter?.capture();
    await continuationWriter?.flush();
    if (priceWarmOnly) {
      priceWarmCompleted = true;
    }
    const pricedEdges = countEffectiveUsableQuotes(effective, latest.graph.edges);
    return Object.freeze({
      anchorBlock: anchorBlockNumber,
      anchorBlockHash,
      complete: true,
      pricedEdges,
      wallMs: Math.max(0, Date.now() - startedAtMs),
      effectiveSnapshot: effective,
    });
  };

  const openExecutionLegSession = executionCore.createExecutionLegAuthority({
    createSessionBackends: (source, control) => {
      const effectiveControl: { readonly signal: AbortSignal; readonly deadlineAtMs: number } = {
        signal: control?.signal ?? blockScanRuntimeAbort.signal,
        deadlineAtMs: control?.deadlineAtMs ?? Date.now() + 10 * 60_000,
      };
      let exactBackend: PinnedRethQuoteBackend | undefined;
      let simHandle: ReturnType<typeof sourceSimulationFactory> | undefined;
      return {
        openExactSession: (requiredEdgeIds) => {
          exactBackend ??= new PinnedRethQuoteBackend(rpcUrl, source.hash, {
            ...effectiveControl,
            transportScheduler: blockScanRethTransportScheduler,
            transportLane: "producer-bulk",
            allowSingleCallFallback: false,
            maxBatchSize: process.env.SEARCHER_STARTUP_BATCH_BULK_MODE === "1" ? 256 : 64,
            maxConcurrentBatches: 16,
            retryRpcThrottle: true,
            scopeLabel: "execution-leg-authority",
          });
          simHandle ??= sourceSimulationFactory({
            source,
            control: effectiveControl,
          });
          return strictSessionFor({
            purpose: "exact-execution",
            source,
            simulationTransport: simHandle.transport,
            control: effectiveControl,
            fundingAssets: [],
            requiredEdgeIds,
            exactCallBackend: exactBackend,
            pricingCallBackend: exactBackend,
          });
        },
        async close(): Promise<void> {
          await simHandle?.closeAndDrain().catch(() => {});
          await exactBackend?.closeAndDrain().catch(() => {});
        },
      };
    },
  });

  const openStageBProbeSession = async (
    source: CanonicalSource,
    control?: AdapterWorkControl,
  ): Promise<StageBProbeSession> => {
    const effectiveControl: { readonly signal: AbortSignal; readonly deadlineAtMs: number } = {
      signal: control?.signal ?? blockScanRuntimeAbort.signal,
      deadlineAtMs: control?.deadlineAtMs ?? Date.now() + 10 * 60_000,
    };
    const exactBackend = new PinnedRethQuoteBackend(rpcUrl, source.hash, {
      ...effectiveControl,
      transportScheduler: blockScanRethTransportScheduler,
      transportLane: "producer-bulk",
      allowSingleCallFallback: false,
      maxBatchSize: process.env.SEARCHER_STARTUP_BATCH_BULK_MODE === "1" ? 256 : 64,
      maxConcurrentBatches: 16,
      retryRpcThrottle: true,
      scopeLabel: "stage-b-probe",
    });
    const simHandle = sourceSimulationFactory({
      source,
      control: effectiveControl,
    });
    const strictQuotes = createEffectiveQuoteSessions((requiredEdgeIds) =>
      strictSessionFor({
        purpose: "startup-price",
        source,
        simulationTransport: simHandle.transport,
        control: effectiveControl,
        fundingAssets: [],
        requiredEdgeIds,
        exactCallBackend: exactBackend,
        pricingCallBackend: exactBackend,
      }),
    );
    const sessions = startupPriceSessions({
      strict: strictQuotes,
      trials: sqlProducer.trials,
      source,
      executor: executionIdentity.executor,
    });
    return {
      unavailable: sqlProducer.unavailable,
      graph: sqlProducer.graph,
      strictQuotes,
      sessions,
      async close(): Promise<void> {
        await simHandle.closeAndDrain().catch(() => {});
        await exactBackend.closeAndDrain().catch(() => {});
      },
    };
  };

  let claimRegistry: ClaimRegistry | undefined;
  let unsubscribeClaimListener: (() => void) | undefined;
  let pendingClaimPass: Promise<void> | undefined;
  let latestClaimSourceHash = "";

  const evaluateClaimsForSnapshot = async (params: {
    readonly snapshot: BlockScanStateSnapshot;
    readonly header?: BlockScanObservedHeader;
    readonly logs?: readonly ObservedLogLike[];
    readonly readPrefixCalls?: readonly EthSimulateV1PrefixCall[];
    readonly simPrefixCalls?: readonly EthSimulateV1PrefixCall[];
    readonly victimTxHash?: string;
    readonly victimSource?: BackrunEvaluatedWave["victimSource"];
    readonly simulator?: EthSimulateV1Simulator;
    readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<void> | void;
    readonly signal?: AbortSignal;
    readonly deadlineAtMs?: number;
  }): Promise<ClaimEvaluationReport | null> => {
    if (!claimEnabled || !claimRegistry) return null;
    const { snapshot } = params;
    const source: CanonicalSource = {
      number: snapshot.sourceBlock,
      hash: snapshot.sourceBlockHash.toLowerCase(),
      generation: snapshot.generation,
    };
    let header = params.header ?? verifiedObservedHeaders.peek(source.hash);
    if (!header) {
      const fetched = await readBlockScanObservedHeader(
        rpcUrl,
        blockScanChainId,
        source.hash,
        {
          signal: params.signal ?? blockScanRuntimeAbort.signal,
          deadlineAtMs: params.deadlineAtMs ?? Date.now() + 8_000,
        },
      );
      recordObservedBlockTxTargets(fetched);
      header = rememberObservedHeader(fetched);
    }
    let lazyExecLegSession: ExecutionLegSessionHandle | undefined;
    const getOrOpenSession = (): ExecutionLegSessionHandle => {
      if (!lazyExecLegSession) {
        lazyExecLegSession = openExecutionLegSession(source, {
          signal: params.signal ?? blockScanRuntimeAbort.signal,
          deadlineAtMs: params.deadlineAtMs ?? Date.now() + 30_000,
        });
      }
      return lazyExecLegSession;
    };
    const claimSimulator =
      params.simulator ??
      directFinalSimulation ??
      executionCore.createSimulator();
    const claimSettlementTokens = new Set<string>(
      [...flashEntryTokens].filter(
        (t) => t.toLowerCase() !== ethers.ZeroAddress.toLowerCase(),
      ),
    );
    try {
      const report = await evaluateClaimOpportunities({
        registry: claimRegistry,
        source,
        header,
        pricingSnapshot: snapshot,
        settlementTokens: claimSettlementTokens,
        executor: executionIdentity.executor,
        owner: executionIdentity.transactionOrigin,
        rpcUrl,
        provider,
        simulator: claimSimulator,
        dryRunOnly: atomicPolicy.dryRun,
        victimTxHash: params.victimTxHash,
        ...(params.victimSource ? { victimSource: params.victimSource } : {}),
        bribeBps: runtimeAtomicPolicy.bribeBps,
        configuredBribeMode: runtimeAtomicPolicy.bribePaymentMode,
        minNetEth: runtimeAtomicPolicy.minNetEth,
        profitHaircutBps: runtimeAtomicPolicy.profitHaircutBps,
        evGate: runtimeAtomicPolicy.evGate,
        bribeAllAboveGas: runtimeAtomicPolicy.bribeAllAboveGas,
        preferRawEntry: rawExecutionEntry,
        walletFloorWei: executionCore.walletFloorWei,
        nativeSweepSupported: executionCore.nativeCoinbaseSweep,
        fastV3SweepSupported: executionCore.fastV3Sweep,
        dirtyInput: {
          logs: params.logs ?? [],
        },
        readPrefixCalls: params.readPrefixCalls,
        simPrefixCalls: params.simPrefixCalls,
        prepareExitEdges: async (edgeIds) => {
          if (edgeIds.length === 0) return;
          const sess = getOrOpenSession();
          await sess.prepareEdges(new Set(edgeIds));
        },
        compileExitLeg: (edge) => {
          if (!lazyExecLegSession) return null;
          return compileClaimExitRuntimeLeg(
            lazyExecLegSession.sessionFor(edge),
            edge,
            executionIdentity.executor,
          );
        },
        onWaveReady: params.onWaveReady,
        signal: params.signal ?? blockScanRuntimeAbort.signal,
        deadlineAtMs: params.deadlineAtMs ?? Date.now() + 20_000,
      });
      if (
        report.settledSubmission &&
        !params.onWaveReady &&
        (bundleRouter instanceof DryRunBundleRouter ||
          (!atomicPolicy.dryRun && atomicPolicy.blockScanSubmit && !input.pricesOnlyHeads))
      ) {
        await bundleRouter.submit(report.settledSubmission);
      }
      if (report.dirtyInstancesCount > 0 || params.victimTxHash !== undefined) {
        console.log(
          `[searcher/claim] block=${source.number} victim=${params.victimTxHash ?? "none"} ` +
            `dirty=${report.dirtyInstancesCount} positive=${report.positiveSurplusCount} ` +
            `batchedCalls=${report.snapshot.batchedCallsCount} winner=${report.winner ? report.winner.claimQuote.instance.target : "none"}`,
        );
      }
      for (const diag of report.diagnostics) {
        console.log(
          `[searcher/claim] block=${source.number} target=${diag.target} ` +
            `token=${diag.tokenOut} side=${diag.sideKey} surplus=${diag.surplus} ` +
            `status=${diag.status}${diag.reason ? ` reason=${diag.reason}` : ""}`,
        );
      }
      return report;
    } finally {
      if (lazyExecLegSession) {
        await lazyExecLegSession.close().catch(() => {});
      }
    }
  };

  if (claimEnabled) {
    claimRegistry = await ClaimRegistry.build({
      claimInstances: sqlProducer.claimInstances,
      claimBindings: sqlProducer.claimBindings,
      claimTouchBindings: sqlProducer.claimTouchBindings,
      claimFamilies: enabledClaimFamilies,
    });
    if (
      !atomicPolicy.dryRun &&
      claimRegistry.families.length > 0 &&
      sqlProducer.claimInstances.length > 0
    ) {
      assert(
        Boolean(sqlProducer.claimBindingsSha256 && sqlProducer.claimTouchBindings),
        "live enabled Claim selector(s) require receipt-verified claimBindings and claimTouchBindings",
      );
    }
    const verifiedClaimCount = claimRegistry.getVerifiedInstances().length;
    console.log(
      `[searcher/claim] enabled (mode=${atomicPolicy.dryRun ? "dry-run" : "live"}, 0-identity-RPC) ` +
        `groups=${claimRegistry.targets.length} instances=${verifiedClaimCount} families=${claimRegistry.families.length}`,
    );
    if (!priceWarmOnly && verifiedClaimCount > 0 && (!input.pricesOnlyHeads || atomicPolicy.dryRun)) {
      unsubscribeClaimListener = onPricingPublished((snapshot) => {
        if (
          !initialCatchupTracker.isReady() ||
          !snapshot.effectiveMids?.complete ||
          blockScanRuntimeAbort.signal.aborted
        ) {
          return;
        }
        const h = snapshot.sourceBlockHash.toLowerCase();
        if (h === latestClaimSourceHash) return;
        latestClaimSourceHash = h;
        const p = (async () => {
          // Yield past synchronous publication-observer window so claim evaluation never inflates obsMs.
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (blockScanRuntimeAbort.signal.aborted) return;
          // Reuse already-fetched full block logs from the block-activity pass (0 duplicate eth_getLogs RPCs).
          let logs = recentBlockLogsByHash.get(h);
          if (!logs) {
            const fetched = await provider.getLogs({ blockHash: snapshot.sourceBlockHash });
            logs = fetched.map((l) => ({
              address: l.address,
              topics: l.topics,
              data: l.data,
              transactionHash: l.transactionHash,
            }));
          }
          await evaluateClaimsForSnapshot({
            snapshot,
            logs,
          });
        })().catch((err) => {
          console.warn(
            `[searcher/claim] block=${snapshot.sourceBlock} pass failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
        pendingClaimPass = p;
      });
    }
  }

  const stepBlock = async (sourceBlockNumber: number): Promise<StepBlockResult> => {
    assert(!priceWarmOnly, "stepBlock() is disabled when priceWarmOnly=true");
    assert(enableBlockScan, "stepBlock() requires SEARCHER_ENABLE_BLOCK_SCAN=1");
    assert(
      Number.isSafeInteger(sourceBlockNumber) && sourceBlockNumber >= 0,
      `invalid source block ${sourceBlockNumber}`,
    );
    const sourceBlockHash = await resolveKnownOrReadBlockHash(sourceBlockNumber);
    blockScanActivityProvider.noteHead(sourceBlockNumber, sourceBlockHash);
    submissionCoordinator.onBlock(sourceBlockNumber);

    const dryRouter = bundleRouter instanceof DryRunBundleRouter ? bundleRouter : undefined;
    const beforeCount = dryRouter ? dryRouter.submissions.length : 0;

    let enumeratedOpportunities = 0;
    let completed:
      | Parameters<
          NonNullable<Parameters<BlockScanRuntimeLoop["runHead"]>[2]>["onComplete"]
        >[0]
      | undefined;

    const wallStartedMs = Date.now();
    await blockScanRuntimeLoop.runHead(
      sourceBlockNumber,
      {
        sourceHeadSeenAtMs: wallStartedMs,
        sourceHeadSeenAtMonotonicMs: performance.now(),
      },
      {
        through: "ev",
        onSnapshot() {},
        onEnumeration(result) {
          enumeratedOpportunities = result.opportunities.length;
        },
        onComplete(result) {
          completed = result;
        },
      },
    );

    if (claimEnabled && pendingClaimPass) {
      await pendingClaimPass.catch(() => {});
    }
    initialCatchupTracker.markReady();

    const rawNewSubmissions = dryRouter ? dryRouter.submissions.slice(beforeCount) : [];
    const recordedSubmissions = Object.freeze(
      rawNewSubmissions.map((bundle) =>
        serializeDryRunSubmission(bundle, input.botvmAddress, defaultGasUsed),
      ),
    );
    const atomicDecisions = Object.freeze(
      (completed?.atomicResults ?? []).map((item) =>
        Object.freeze({
          decision: item.decision,
          submitted: item.submitted,
          submissionAttempted: item.submissionAttempted === true,
          finalSimStatus: item.finalSimStatus,
        }),
      ),
    );

    return Object.freeze({
      sourceBlock: sourceBlockNumber,
      sourceBlockHash,
      targetBlock: sourceBlockNumber + 1,
      outcome: completed?.outcome ?? "unknown",
      reason: completed?.reason ?? null,
      wallMs: Math.max(0, Date.now() - wallStartedMs),
      enumeratedOpportunities,
      planned: completed?.planned ?? 0,
      quotePositive: completed?.quotePositive ?? 0,
      atomicDecisions,
      recordedSubmissions,
    });
  };

  const updateReadyPackage = async (
    windowInput: Omit<BuildSqlReadyInput, "outReadyRoot">,
  ): Promise<ReadyPackageRef> => {
    assert(
      isolatedDirs,
      "updateReadyPackage() requires explicit IsolatedRuntimeDirs on the runtime",
    );
    return buildSqlReadyPackage({
      ...windowInput,
      outReadyRoot: isolatedDirs.readyDir,
    });
  };

  const getRecordedDryRunSubmissions = (): readonly SerializedDryRunSubmission[] => {
    if (!(bundleRouter instanceof DryRunBundleRouter)) return Object.freeze([]);
    return Object.freeze(
      bundleRouter.submissions.map((bundle) =>
        serializeDryRunSubmission(bundle, input.botvmAddress, defaultGasUsed),
      ),
    );
  };

  return {
    dirs: isolatedDirs,
    executionIdentity,
    executionCore,
    enableBlockScan,
    blockScanCfg,
    blockScanStageSettings,
    blockScanNMinusOneFallback,
    blockScanNMinusOneStateBudgetMs,
    blockScanNMinusOneMaxGraphLagBlocks,
    blockScanExactRefineEnabled,
    claimEnabled: claimEnabled && Boolean(claimRegistry && claimRegistry.getVerifiedInstances().length > 0),
    claimRegistry,
    evaluateClaimsForSnapshot,
    discoveryToBlock,
    startupDexSourceBlockHash,
    blockScanChainId,
    sqlProducer,
    intake,
    blockScanGraph,
    priceRuntime,
    sourceSimulationFactory,
    simRejects: blockScanSimRejects,
    startupExecutionPreflight,
    executionWorkers: blockScanExecutionWorkers,
    finalSimulationWorkers: blockScanFinalSimulationWorkers,
    rethTransportScheduler: blockScanRethTransportScheduler,
    frozenProducerTopology,
    activityProvider: blockScanActivityProvider,
    continuationWriter,
    restoredContinuation,
    runtimeLoop: blockScanRuntimeLoop,
    warm,
    openExecutionLegSession,
    openStageBProbeSession,
    stepBlock,
    updateReadyPackage,
    getRecordedDryRunSubmissions,
    hotEngineMode,
    zombieR2LocalDisabled,
    lastPublicationObserverTiming: () => lastPublicationObserverTiming,
    onPricingPublished,
    onObservedHead,
    setDynamicForceRefreshEdgeIdsProvider,
    readDynamicForceRefreshEdgeIds,
    lastOnChainBlockTouchedStateKeys: (): ReadonlySet<string> => lastOnChainBlockTouchedKeys,
    waitForInitialPriceCatchup: (signal?: AbortSignal) =>
      initialCatchupTracker.waitForInitialPriceCatchup(signal),
    isInitialPriceCatchupReady: () => initialCatchupTracker.isReady(),
    readCanonicalLatestHead: () => readCanonicalHeadFromProvider(provider),
    advanceToCanonicalHead: async (target: CanonicalHeadAnchor) => {
      blockScanActivityProvider.noteHead(target.number, target.hash);
      blockScanRuntimeLoop.schedule(target.number);
      await blockScanRuntimeLoop.waitForIdle();
    },
    headerFor: (hash: string): BlockScanObservedHeader | undefined =>
      verifiedObservedHeaders.peek(hash),
    onCanonicalBlockLogs,
    latestPricingSnapshot: () => currentRuntimeCoordinator.latestPricingSnapshot(),
    strictRuntimeRoot: () => strictRuntimeRoot,
    strictSessionFor,
    /** Shared enumeration policy; every trigger mode (BlockScan, backrun) uses it. */
    enumerationMaxHops: blockScanMaxHops,
    enumerationMaxPrefixDrawdownBps:
      env.SEARCHER_BLOCKSCAN_MAX_PREFIX_DRAWDOWN_BPS !== undefined
        ? (blockScanCfg ?? resolveBlockScanCoreConfig(env, blockScanMaxHops)).maxPrefixDrawdownBps
        : undefined,
    enumerationAllowRepeatedPools:
      env.SEARCHER_BLOCKSCAN_ALLOW_REPEATED_POOLS_ENABLED !== undefined
        ? (blockScanCfg ?? resolveBlockScanCoreConfig(env, blockScanMaxHops)).allowRepeatedPools
        : undefined,
    enumerationAllowRepeatedTokens:
      env.SEARCHER_BLOCKSCAN_ALLOW_REPEATED_TOKENS_ENABLED !== undefined
        ? (blockScanCfg ?? resolveBlockScanCoreConfig(env, blockScanMaxHops)).allowRepeatedTokens
        : undefined,
    enumerationAllowProtocolRepeats:
      (blockScanCfg ?? resolveBlockScanCoreConfig(env, blockScanMaxHops)).allowProtocolRepeats,
    shutdown,
  };
}

export type StaticLegCoverageStatus =
  | "FUNDING_CALL"
  | "ADAPTED_QUOTED"
  | "ADAPTED_DISCOVERED"
  | "UNQUOTED_MISSING_VALUATION"
  | "UNQUOTED_FAILED"
  | "UNDISCOVERED_EDGE"
  | "UNADAPTED_SELECTOR";

export type StaticRouteVerdict =
  | "ALL_COVERED"
  | "GAP_UNADAPTED_SELECTOR"
  | "GAP_UNDISCOVERED_EDGE"
  | "GAP_UNQUOTED_EDGE";

export interface StaticRouteLegQuery {
  readonly pool: string;
  readonly poolId?: string | null;
  readonly selector: string;
  readonly tokenIn?: string;
  readonly tokenOut?: string;
}

export interface StaticRouteLegResult extends StaticRouteLegQuery {
  readonly status: StaticLegCoverageStatus;
  readonly matchedEdgeIds: readonly string[];
}

export interface InspectStaticRouteCoverageInput {
  readonly readyInputPath?: string;
  readonly continuationDir?: string;
  readonly legs: readonly StaticRouteLegQuery[];
  readonly flashAsset?: string;
}

export interface StaticRouteCoverageReport {
  readonly routeVerdict: StaticRouteVerdict;
  readonly flashAssetSupported: boolean | null;
  readonly readyFromBlock: number | null;
  readonly readyToBlock: number | null;
  readonly continuationBaselineBlock: number | null;
  readonly continuationSourceBlock: number | null;
  readonly legs: readonly StaticRouteLegResult[];
}

interface CachedSqlTablesSummary {
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly edgesByPoolSelector: Map<string, readonly SqlPriceEdge[]>;
  readonly edgesByPool: Map<string, readonly SqlPriceEdge[]>;
  readonly fundingAssetsLower: ReadonlySet<string>;
  readonly nonPriceImpactEdgeIds: ReadonlySet<string>;
  readonly getTouchResolver: () => BlockTouchedStateKeyResolver;
}

interface CachedContinuationSummary {
  readonly baselineBlock: number | null;
  readonly sourceBlock: number | null;
  readonly statusByEdgeId: ReadonlyMap<string, string>;
}

const staticSqlTableCache = new Map<string, Promise<CachedSqlTablesSummary>>();
const staticContinuationStatusCache = new Map<string, CachedContinuationSummary>();

function decodeSignedContinuationSnapshot(filePath: string): any {
  const bytes = readFileSync(filePath);
  assert(bytes.length > 65 && bytes[64] === 10, `Invalid continuation file format: ${filePath}`);
  const expected = bytes.subarray(0, 64).toString("utf8");
  const actual = createHash("sha256").update(bytes.subarray(65)).digest("hex");
  assert.equal(actual, expected, `Continuation checksum mismatch: ${filePath}`);
  return deserialize(bytes.subarray(65));
}

async function loadCachedSqlTablesSummary(readyInputPath: string): Promise<CachedSqlTablesSummary> {
  const resolved = resolve(readyInputPath);
  const sha = createHash("sha256").update(readFileSync(resolved)).digest("hex");
  const cacheKey = `${resolved}:${sha}`;
  let pending = staticSqlTableCache.get(cacheKey);
  if (!pending) {
    pending = (async () => {
      const loaded = await loadLiveSqlTables(resolved, sha);
      const edgesByPoolSelector = new Map<string, SqlPriceEdge[]>();
      const edgesByPool = new Map<string, SqlPriceEdge[]>();
      const wethLower = ADDR.WETH.toLowerCase();
      const nonPriceImpactEdgeIds = new Set<string>();
      for (const edge of loaded.edges) {
        const poolLower = edge.poolAddress.toLowerCase();
        if (poolLower === wethLower) {
          nonPriceImpactEdgeIds.add(edge.candidateInstanceKey);
        }
        const selectorLower = edge.selector.toLowerCase();
        const key = `${poolLower}:${selectorLower}`;
        const list = edgesByPoolSelector.get(key);
        if (list) list.push(edge);
        else edgesByPoolSelector.set(key, [edge]);

        const edgeMod = sqlSelectorModules.get(selectorLower);
        if (
          edgeMod &&
          edgeMod.definition.domain !== "funding" &&
          (isCapableSqlSourceTemplateLeg(edgeMod) || isEnabledSqlExecutionLeg(edgeMod))
        ) {
          const poolList = edgesByPool.get(poolLower);
          if (poolList) poolList.push(edge);
          else edgesByPool.set(poolLower, [edge]);
        }
      }
      let touchBindings: LoadedTouchBindingsTable | undefined;
      try {
        touchBindings = resolveVerifiedTouchBindingsFromEnvOrReceipt({
          sqlInputPath: resolved,
          enforceTouchBindings: false,
          enforceSourceEdgesSha256: loaded.manifest.edgeSha256,
        });
      } catch (primaryErr) {
        const msg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
        const envTbPath = process.env.SEARCHER_TOUCH_BINDINGS_PATH?.trim();
        const isUnrelatedEnvSourceMismatch =
          Boolean(envTbPath) &&
          msg.includes("sourceEdgesSha256") &&
          resolve(dirname(resolve(envTbPath!))) !== resolve(dirname(resolved));
        if (!isUnrelatedEnvSourceMismatch) {
          throw primaryErr;
        }
        touchBindings = resolveVerifiedTouchBindingsFromEnvOrReceipt({
          env: {},
          sqlInputPath: resolved,
          enforceTouchBindings: false,
          enforceSourceEdgesSha256: loaded.manifest.edgeSha256,
        });
      }
      const scopedTouchBindings = touchBindings
        ? scopeLoadedTouchBindingsToEdges(
            touchBindings,
            collectActiveSqlTouchEdgeIds(loaded.edges),
          )
        : undefined;
      let cachedResolver: BlockTouchedStateKeyResolver | undefined;
      let rawEdges: readonly SqlPriceEdge[] | undefined = loaded.edges;
      const getTouchResolver = (): BlockTouchedStateKeyResolver => {
        if (!cachedResolver) {
          cachedResolver = buildSqlPoolLegResolver({
            edges: rawEdges ?? [],
            touchBindings: scopedTouchBindings,
          }).resolver;
          rawEdges = undefined;
        }
        return cachedResolver;
      };
      const fundingAssetsLower = new Set<string>(
        loaded.fundingAssets.map((f) => f.asset.toLowerCase()),
      );
      return {
        fromBlock: loaded.manifest.fromBlock,
        toBlock: loaded.manifest.toBlock,
        edgesByPoolSelector,
        edgesByPool,
        fundingAssetsLower,
        nonPriceImpactEdgeIds,
        getTouchResolver,
      };
    })();
    pending.catch(() => staticSqlTableCache.delete(cacheKey));
    staticSqlTableCache.set(cacheKey, pending);
  }
  return pending;
}

function loadCachedContinuationSummary(continuationDir: string): CachedContinuationSummary {
  const resolvedDir = resolve(continuationDir);
  const currentPath = join(resolvedDir, "current.bin");
  const currentBytes = readFileSync(currentPath);
  const cacheKey = `${currentPath}:${createHash("sha256").update(currentBytes).digest("hex")}`;
  const cached = staticContinuationStatusCache.get(cacheKey);
  if (cached) return cached;

  const current = decodeSignedContinuationSnapshot(currentPath);
  const pointer = current?.pointer;
  assert(current?.version === 2 && pointer?.baseline?.file, `Invalid continuation pointer in ${currentPath}`);
  const baseDoc = decodeSignedContinuationSnapshot(join(resolvedDir, pointer.baseline.file));
  const rawRows = baseDoc?.pricing?.pricing?.effectiveMids?.rows;
  const baselineBlockRaw = baseDoc?.pricing?.pricing?.effectiveMids?.source?.number;
  const baselineBlock = typeof baselineBlockRaw === "number" && Number.isSafeInteger(baselineBlockRaw)
    ? baselineBlockRaw
    : null;
  let sourceBlock = baselineBlock;

  const statusByEdgeId = new Map<string, string>();
  const hasPoolOrigin = new Set<string>();
  const rawPoolOrigins = baseDoc?.pricing?.lineage?.poolOrigins;
  if (rawPoolOrigins && typeof (rawPoolOrigins as Iterable<unknown>)[Symbol.iterator] === "function") {
    for (const entry of rawPoolOrigins as Iterable<unknown>) {
      if (Array.isArray(entry) && typeof entry[0] === "string") {
        hasPoolOrigin.add(entry[0]);
      }
    }
  }
  if (rawRows instanceof Map) {
    for (const [edgeId, row] of rawRows) {
      if (typeof row?.status === "string") {
        const key = String(edgeId);
        statusByEdgeId.set(key, row.status);
        if (row.status === "quoted") hasPoolOrigin.add(key);
      }
    }
  } else if (rawRows && typeof rawRows === "object") {
    for (const [edgeId, row] of Object.entries(rawRows as Record<string, any>)) {
      if (typeof row?.status === "string") {
        statusByEdgeId.set(edgeId, row.status);
        if (row.status === "quoted") hasPoolOrigin.add(edgeId);
      }
    }
  }

  const deltas: any[] = [];
  let cursor = pointer.head;
  while (cursor?.file) {
    const rec = decodeSignedContinuationSnapshot(join(resolvedDir, cursor.file));
    deltas.push(rec);
    cursor = rec?.previous ?? null;
  }
  for (let i = deltas.length - 1; i >= 0; i--) {
    const delta = deltas[i]?.delta;
    const blockNum = delta?.effective?.source?.number ?? delta?.source?.number;
    if (typeof blockNum === "number" && Number.isSafeInteger(blockNum)) {
      sourceBlock = blockNum;
    }
    const edit = delta?.effective;
    if (!edit) continue;
    for (const key of edit.removals ?? []) {
      const k = String(key);
      statusByEdgeId.delete(k);
      hasPoolOrigin.delete(k);
    }
    for (const key of edit.dirtyUnfunded ?? []) {
      hasPoolOrigin.delete(String(key));
    }
    const updates = edit.updates instanceof Map ? [...edit.updates] : (edit.updates ?? []);
    for (const entry of updates) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const [key, row] = entry;
      if (typeof row?.status === "string") {
        const k = String(key);
        statusByEdgeId.set(k, row.status);
        if (row.status === "quoted") hasPoolOrigin.add(k);
        else if (row.status !== "missing-valuation") hasPoolOrigin.delete(k);
      }
    }
  }
  for (const [edgeId, st] of statusByEdgeId) {
    if (st === "missing-valuation" && hasPoolOrigin.has(edgeId)) {
      statusByEdgeId.set(edgeId, "quoted");
    }
  }

  const result: CachedContinuationSummary = Object.freeze({
    baselineBlock,
    sourceBlock,
    statusByEdgeId,
  });
  staticContinuationStatusCache.set(cacheKey, result);
  return result;
}

/**
 * Pure read-only narrow facade inspecting static selector, SQL table, and
 * continuation price coverage for a competitor route without exposing internal
 * planner/solver/pricing implementations to outer triage/test shells.
 */
export async function inspectStaticRouteCoverage(
  input: InspectStaticRouteCoverageInput,
): Promise<StaticRouteCoverageReport> {
  const readySummary =
    input.readyInputPath && existsSync(input.readyInputPath)
      ? await loadCachedSqlTablesSummary(input.readyInputPath)
      : null;
  const contSummary =
    input.continuationDir && existsSync(join(input.continuationDir, "current.bin"))
      ? loadCachedContinuationSummary(input.continuationDir)
      : null;

  const isOracleStandbySelector = (sel: string): boolean => {
    const m = sqlSelectorModules.get(sel.toLowerCase());
    const def = m?.definition as unknown as {
      readonly oracleTouch?: unknown;
      readonly directState?: { readonly on?: readonly string[] };
    } | undefined;
    return Boolean(def?.oracleTouch || (Array.isArray(def?.directState?.on) && def.directState.on.includes("oracle")));
  };

  const results: StaticRouteLegResult[] = [];
  const legIsOracleStandby: boolean[] = [];
  for (const leg of input.legs) {
    const selectorLower = leg.selector.toLowerCase();
    const poolLower = leg.pool.toLowerCase();
    const mod = sqlSelectorModules.get(selectorLower);
    if (mod?.definition.domain === "funding") {
      results.push(Object.freeze({ ...leg, status: "FUNDING_CALL", matchedEdgeIds: [] }));
      legIsOracleStandby.push(false);
      continue;
    }
    const isAdaptedCapable = Boolean(mod && (isCapableSqlSourceTemplateLeg(mod) || isEnabledSqlExecutionLeg(mod)));
    if (!readySummary) {
      results.push(
        Object.freeze({
          ...leg,
          status: isAdaptedCapable ? "ADAPTED_DISCOVERED" : "UNADAPTED_SELECTOR",
          matchedEdgeIds: [],
        }),
      );
      legIsOracleStandby.push(isOracleStandbySelector(selectorLower));
      continue;
    }

    const filterByLegCoords = (edge: SqlPriceEdge): boolean => {
      if (leg.poolId) {
        if ((edge.poolId ?? "").toLowerCase() !== leg.poolId.toLowerCase()) return false;
      } else if (edge.poolId) {
        return false;
      }
      if (leg.tokenIn && edge.tokenIn.toLowerCase() !== leg.tokenIn.toLowerCase()) return false;
      if (leg.tokenOut && edge.tokenOut.toLowerCase() !== leg.tokenOut.toLowerCase()) return false;
      return true;
    };

    const exactCandidates = isAdaptedCapable
      ? (readySummary.edgesByPoolSelector.get(`${poolLower}:${selectorLower}`) ?? [])
      : [];
    let matched = exactCandidates.filter(filterByLegCoords);
    let matchedInIds: string[] | null = null;
    let matchedOutIds: string[] | null = null;

    if (matched.length === 0) {
      const samePoolEdges = readySummary.edgesByPool.get(poolLower) ?? [];
      if (isAdaptedCapable || (leg.tokenIn && leg.tokenOut)) {
        matched = samePoolEdges.filter(filterByLegCoords);
      }
      if (matched.length === 0 && leg.tokenIn && leg.tokenOut && !leg.poolId) {
        const tokenInLower = leg.tokenIn.toLowerCase();
        const tokenOutLower = leg.tokenOut.toLowerCase();
        const inEdges = samePoolEdges.filter(
          (edge) =>
            !edge.poolId &&
            edge.tokenIn.toLowerCase() === tokenInLower &&
            edge.tokenOut.toLowerCase() === poolLower,
        );
        const outEdges = samePoolEdges.filter(
          (edge) =>
            !edge.poolId &&
            edge.tokenIn.toLowerCase() === poolLower &&
            edge.tokenOut.toLowerCase() === tokenOutLower,
        );
        if (inEdges.length > 0 && outEdges.length > 0) {
          matched = [...inEdges, ...outEdges];
          matchedInIds = inEdges.map((e) => e.candidateInstanceKey);
          matchedOutIds = outEdges.map((e) => e.candidateInstanceKey);
        }
      }
    }

    if (matched.length === 0) {
      results.push(
        Object.freeze({
          ...leg,
          status: isAdaptedCapable ? "UNDISCOVERED_EDGE" : "UNADAPTED_SELECTOR",
          matchedEdgeIds: [],
        }),
      );
      legIsOracleStandby.push(false);
      continue;
    }

    let matchedEdgeIds = matched.map((e) => e.candidateInstanceKey);
    const oracleStandby =
      isOracleStandbySelector(selectorLower) || matched.some((e) => isOracleStandbySelector(e.selector));
    if (!contSummary) {
      results.push(Object.freeze({ ...leg, status: "ADAPTED_DISCOVERED", matchedEdgeIds }));
      legIsOracleStandby.push(oracleStandby);
      continue;
    }

    let status: StaticLegCoverageStatus;
    if (matchedInIds && matchedOutIds) {
      const inStatuses = matchedInIds.map((id) => contSummary.statusByEdgeId.get(id) ?? "missing-valuation");
      const outStatuses = matchedOutIds.map((id) => contSummary.statusByEdgeId.get(id) ?? "missing-valuation");
      const inQuoted = inStatuses.includes("quoted");
      const outQuoted = outStatuses.includes("quoted");
      if (inQuoted && outQuoted) status = "ADAPTED_QUOTED";
      else if (
        (!inQuoted && inStatuses.includes("missing-valuation")) ||
        (!outQuoted && outStatuses.includes("missing-valuation"))
      ) {
        status = "UNQUOTED_MISSING_VALUATION";
      } else {
        status = "UNQUOTED_FAILED";
      }
    } else {
      const statuses = matchedEdgeIds.map((id) => contSummary.statusByEdgeId.get(id) ?? "missing-valuation");
      if (statuses.includes("quoted")) status = "ADAPTED_QUOTED";
      else if (statuses.includes("missing-valuation")) status = "UNQUOTED_MISSING_VALUATION";
      else status = "UNQUOTED_FAILED";
    }

    // If the exact selector on this pool is unquoted (e.g. ERC4626 redeem disabled while withdraw is quoted),
    // promote to ADAPTED_QUOTED when an adapted sibling edge on the exact same (pool, poolId, tokenIn, tokenOut) is quoted.
    if (status !== "ADAPTED_QUOTED" && leg.tokenIn && leg.tokenOut) {
      const samePoolEdges = readySummary.edgesByPool.get(poolLower) ?? [];
      const quotedAlt = samePoolEdges.filter(
        (e) => filterByLegCoords(e) && contSummary.statusByEdgeId.get(e.candidateInstanceKey) === "quoted",
      );
      if (quotedAlt.length > 0) {
        status = "ADAPTED_QUOTED";
        matchedEdgeIds = [...new Set([...matchedEdgeIds, ...quotedAlt.map((e) => e.candidateInstanceKey)])];
      } else if (!leg.poolId) {
        const tokenInLower = leg.tokenIn.toLowerCase();
        const tokenOutLower = leg.tokenOut.toLowerCase();
        const quotedIn = samePoolEdges.filter(
          (e) =>
            !e.poolId &&
            e.tokenIn.toLowerCase() === tokenInLower &&
            e.tokenOut.toLowerCase() === poolLower &&
            contSummary.statusByEdgeId.get(e.candidateInstanceKey) === "quoted",
        );
        const quotedOut = samePoolEdges.filter(
          (e) =>
            !e.poolId &&
            e.tokenIn.toLowerCase() === poolLower &&
            e.tokenOut.toLowerCase() === tokenOutLower &&
            contSummary.statusByEdgeId.get(e.candidateInstanceKey) === "quoted",
        );
        if (quotedIn.length > 0 && quotedOut.length > 0) {
          status = "ADAPTED_QUOTED";
          matchedEdgeIds = [
            ...new Set([
              ...matchedEdgeIds,
              ...quotedIn.map((e) => e.candidateInstanceKey),
              ...quotedOut.map((e) => e.candidateInstanceKey),
            ]),
          ];
        }
      }
    }
    results.push(Object.freeze({ ...leg, status, matchedEdgeIds }));
    legIsOracleStandby.push(oracleStandby);
  }

  let routeVerdict: StaticRouteVerdict = "ALL_COVERED";
  if (results.some((r) => r.status === "UNADAPTED_SELECTOR")) {
    routeVerdict = "GAP_UNADAPTED_SELECTOR";
  } else if (results.some((r) => r.status === "UNDISCOVERED_EDGE")) {
    routeVerdict = "GAP_UNDISCOVERED_EDGE";
  } else if (
    results.some(
      (r, idx) =>
        !legIsOracleStandby[idx] && (r.status === "UNQUOTED_MISSING_VALUATION" || r.status === "UNQUOTED_FAILED"),
    )
  ) {
    routeVerdict = "GAP_UNQUOTED_EDGE";
  }

  const flashAssetSupported =
    input.flashAsset && readySummary
      ? readySummary.fundingAssetsLower.has(input.flashAsset.toLowerCase())
      : null;

  return Object.freeze({
    routeVerdict,
    flashAssetSupported,
    readyFromBlock: readySummary?.fromBlock ?? null,
    readyToBlock: readySummary?.toBlock ?? null,
    continuationBaselineBlock: contSummary?.baselineBlock ?? null,
    continuationSourceBlock: contSummary?.sourceBlock ?? null,
    legs: Object.freeze(results),
  });
}

/**
 * Pure read-only narrow facade classifying receipt logs into physical Ready edge IDs
 * using the live `#poolLegs` + `#extraSqlPoolLegs` touch resolver (respecting
 * `fallbackLegIds` so unscoped singleton managers never fan out).
 */
export async function classifyReceiptPhysicalPoolEdges(input: {
  readonly readyInputPath?: string;
  readonly source: { readonly number: number; readonly hash: string };
  readonly logs: readonly ObservedLogLike[];
}): Promise<readonly string[]> {
  if (!input.readyInputPath || !existsSync(input.readyInputPath)) {
    return Object.freeze([]);
  }
  const readySummary = await loadCachedSqlTablesSummary(input.readyInputPath);
  return classifyVictimLogs({
    resolver: readySummary.getTouchResolver(),
    source: input.source,
    logs: input.logs,
    isRoutable: () => true,
    isNonPriceImpactEdge: (id) => readySummary.nonPriceImpactEdgeIds.has(id),
  }).directPhysicalEdgeIds;
}

export const MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS = SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP;

const dynamicForceRefreshEdgeIndexCache = new WeakMap<
  readonly TokenEdge[],
  Map<string, TokenEdge>
>();

function getOrBuildEdgeIndexById(edges: readonly TokenEdge[]): Map<string, TokenEdge> {
  const cached = dynamicForceRefreshEdgeIndexCache.get(edges);
  if (cached) return cached;
  const map = new Map<string, TokenEdge>();
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i]!;
    const key = blockScanEdgeKey(edge);
    if (!map.has(key)) map.set(key, edge);
    if (edge.canonicalEdgeId && !map.has(edge.canonicalEdgeId)) {
      map.set(edge.canonicalEdgeId, edge);
    }
  }
  dynamicForceRefreshEdgeIndexCache.set(edges, map);
  return map;
}

/**
 * Safely invokes a production read-only dynamic force-refresh edge IDs provider (`P0-01`),
 * deduplicating and clamping strictly to `cap` (`2,048`). Never throws into BlockScan pricing.
 */
export function readBoundedDynamicForceRefreshEdgeIds(
  provider: (() => readonly string[]) | undefined,
  cap = MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS,
): readonly string[] {
  if (!provider) return Object.freeze([]);
  const hardCap = Math.max(0, Math.min(MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS, Math.trunc(cap)));
  if (hardCap === 0) return Object.freeze([]);
  let rawList: readonly string[];
  try {
    rawList = provider();
  } catch {
    return Object.freeze([]);
  }
  if (!Array.isArray(rawList) || rawList.length === 0) return Object.freeze([]);
  const seen = new Set<string>();
  const bounded: string[] = [];
  for (let i = 0; i < rawList.length && bounded.length < hardCap; i++) {
    const raw = rawList[i];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    bounded.push(trimmed);
  }
  return Object.freeze(bounded);
}

/**
 * Resolves bounded dynamic force-refresh edge IDs (e.g. from Rust `getForceRefreshEdgeIds()`,
 * cap `2,048`) into non-persistent in-memory `{ edgeIds, touchedStateKeys }` merged BEFORE
 * BlockScan incremental pricing runs on block `H` (`P0-01`).
 *
 * Strictly in-memory: NEVER mutates L0 `touched.json`, continuation snapshots, or L0 fingerprint,
 * and completely decoupled from the test-only `forceRefreshSelectors` switch.
 */
export function resolveDynamicForceRefreshInputs(
  rawEdgeIds: readonly string[],
  edges: readonly TokenEdge[],
  pricingStateKeyByEdgeKey?: ReadonlyMap<string, string>,
  cap = MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS,
): {
  readonly edgeIds: ReadonlySet<string>;
  readonly touchedStateKeys: ReadonlySet<string>;
} {
  const hardCap = Math.max(0, Math.min(MAX_DYNAMIC_FORCE_REFRESH_EDGE_IDS, Math.trunc(cap)));
  const edgeIds = new Set<string>();
  const touchedStateKeys = new Set<string>();
  if (hardCap === 0 || rawEdgeIds.length === 0) {
    return { edgeIds, touchedStateKeys };
  }
  const byId = getOrBuildEdgeIndexById(edges);
  let accepted = 0;
  for (let i = 0; i < rawEdgeIds.length && accepted < hardCap; i++) {
    const raw = rawEdgeIds[i];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    accepted++;
    const matchedEdge = byId.get(trimmed);
    if (matchedEdge) {
      const canonicalKey = blockScanEdgeKey(matchedEdge);
      edgeIds.add(canonicalKey);
      const stateKey = (
        pricingStateKeyByEdgeKey?.get(canonicalKey) ??
        matchedEdge.stateResourceKey ??
        matchedEdge.target
      ).toLowerCase();
      if (stateKey.length > 0) touchedStateKeys.add(stateKey);
    } else {
      // Allow direct state-key or edge-id passthrough (e.g. unit tests / pool state keys).
      edgeIds.add(trimmed);
      touchedStateKeys.add(trimmed.toLowerCase());
    }
  }
  return { edgeIds, touchedStateKeys };
}
