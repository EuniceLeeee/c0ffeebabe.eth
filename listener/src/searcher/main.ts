import { initializeSqlLiveProducer } from "./sql-live-intake.js";
import { assertProtocolAcceptanceLaunchReady } from "./protocol-acceptance-receipt.js";
import { guardSqlSelectedAuthority } from "./sql-live-selected-authority.js";
import { startupPriceSessions, type SqlStartupPriceTrials } from "./sql-startup-price-sessions.js";
import { defaultProgramBindingStore } from "./venues/selector-program-bindings.js";
import { assertSqlSourcePricePublication } from "./sql-selector-startup-check.js";
import { NodeStrictClient } from "./simulator/node-strict-client.js";
import { createNodeFundingCache } from "./simulator/node-input-funding.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { BlockScanStartupCache, startupCacheNamespace } from "./blockscan-startup-cache.js";
import { LivePricingContinuationStore, LivePricingContinuationWriter, liveContinuationEnabled, liveContinuationIdentity,
  reconcileContinuationAuxiliaryToReady, validateLiveContinuationAnchors, reviewedNativeSqlResume } from "./blockscan-live-continuation.js";
import { createBlockScanActivityTransport } from "./blockscan-activity-transport.js";
import { resolveLiveSqlInputPathHops, resolveLiveStartupRevertFilter } from "./live-sql-pricing-admission.js";
import { writeEffectiveMidProgress } from "./effective-mid-progress-file.js";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ethers } from "ethers";
import { resolveProfitMode, validatePositiveGrossProfitMode, type ProfitMode } from "../shared/profit-mode.js";
import { recordAlchemyJsonRpcPayload } from "../shared/state/alchemy-rpc-meter.js";
import "../shared/adapters/index.js";
import { ADDR } from "../shared/constants/addresses.js";
import { AnvilStateBackend, StateCallAbortedError, type StateBackend, type StateCallControl } from "../shared/state/state-backend.js";
import {
  dryRunBotVmCodeOverrideEnabled,
  forkBotVmInstallationEnabled,
  forkBotVmRuntimeReceipt,
  installForkBotVm,
  loadBotVmRuntimeCode,
  canUseRawExecuteCalldata,
  rawExecutionEntryEnabled,
  type ForkBotVmRuntimeReceipt,
} from "../shared/executor/botvm-executor.js";
import { BackrunDetector, type BlockScanOpportunity, type Opportunity } from "./detector/detector.js";
import type { BlockScanCoreConfig } from "./detector/blockscan-scanner-core.js";
import { resolveAllowRepeatedPools, resolveAllowRepeatedTokens, resolveAllowProtocolRepeats, resolvePairedEnumerationMethod } from "./detector/blockscan-paired-dfs.js";
import { resolvePairedEnumerationBackend, resolveRustEnumerationThreads, resolveRustEnumerationScratchMb } from "./detector/blockscan-paired-enumerator.js";
import { BLOCKSCAN_ENUMERATION_DEFAULTS, resolveHopTokensPerStep, resolveHopPoolsPerPair } from "./blockscan-enumeration-config.js";
import {
  awaitBlockScanDeadline,
  BlockScanPassDeadlineError,
} from "./blockscan-pass-deadline.js";
import {
  resolveBlockScanPricingSourceMode,
} from "./blockscan-pricing-source-mode.js";
import { resolveBlockScanLiveStageSettings, resolveBlockScanRefineCandidates, type BlockScanLiveStageSettings } from "./blockscan-live-stage-settings.js";
export { resolveBlockScanLiveStageSettings, resolveBlockScanRefineCandidates, type BlockScanLiveStageSettings } from "./blockscan-live-stage-settings.js";
import { readBlockTouchedStateKeys, readRetainedBlockTouchedStateKeys, type BlockTouchedProvider, type BlockTouchedReadOptions } from "./blockscan-touched-state.js";
import { priceCarryOutcomes, reportOptionalEffectiveCounts } from "./sql-pool-touch-counts.js";
import { StartupActivityCollector, collectIndexedStartupActivity, startupCatchupSource, type ActivityRangeControl } from "./blockscan-startup-catchup.js";
import { getBigQueryActivityCutoff, readBigQueryTouchedRange, type BigQueryActivityConfig } from "./blockscan-bigquery-activity.js";
import { collectReorgActivity } from "./blockscan-reorg-activity.js";
import { BlockScanActivityPrefetch } from "./blockscan-activity-prefetch.js";
import { resolveBlockScanActivitySettings } from "./blockscan-activity-mode.js";
import { BlockScanTraceShadow } from "./blockscan-trace-shadow.js";
import { createWorkerBlockScanShadowTraceReader, resolveShadowTraceProjection } from "./blockscan-trace-shadow-worker.js";
import { startBlockScanHeadFeed } from "./blockscan-head-feed.js";
import { isRpcQuotaExhaustedError, isRpcThrottleError, LiveRpcThrottleObservation } from "./rpc-throttle-guard.js";
import {
  initBlockScanEnumerationSolverTelemetry,
} from "./blockscan-enumeration-solver-telemetry.js";
import { blockScanRouteId, blockScanRouteLocator } from "./blockscan-route-identity.js";
import {
  resolveBlockScanSolverFinalSimTopN,
  resolveBlockScanSolverParallelCoarse,
} from "./blockscan-solver-search-config.js";
import { createSolverExecutionInputRecorder } from "./solver-execution-input-recorder.js";
import { BlockScanSimRejectCache } from "./blockscan-sim-reject-cache.js";
import { createBlockScanStartupExecutionPreflight, type StartupExecutionPreflight } from "./blockscan-startup-execution-preflight.js";
import { createStartupNodeSimulation } from "./blockscan-startup-node-simulation.js";
import { BlockScanPoolRevertAttributor, poolRevertFilterEnabled } from "./blockscan-pool-revert.js";
import { BlockScanAmountReference } from "./blockscan-amount-reference.js";
import {
  bindVerifiedSqlNativePoolRestore, buildEffectiveMids, createEffectiveQuoteSessions, effectiveMidPairStatistics, effectiveMidRowCarried,
  resolveEffectiveInputPathHops, resolveEffectiveAmountCascade, type EffectiveMidSnapshot,
} from "./blockscan-effective-mid.js";
import { effectiveEthPricing, organizeEffectivePricing, resolveEthSignalPairsPerToken, ethViewStatistics } from "./blockscan-eth-view.js";
import { parseBlockScanObservedHeader, readBlockScanObservedHeader, type BlockScanObservedHeader } from "./blockscan-observed-header.js";
import { VictimSourceTracker } from "./detector/victim-source-quality.js";
import { initEvents, emitEvent, emitSubmissionEvidence, makeBlockScanOpportunityId, makeOpportunityId } from "./events.js";
import { resolveBribeGasBasis } from "../shared/submission-fees.js";
import {
  canPayBribeViaCoinbase,
  COINBASE_SWEEP_GAS_OVERHEAD,
  resolveBribePaymentMode,
  type BribePaymentMode,
} from "../shared/coinbase-bribe.js";
import { assertCoinbaseTipperDeployed } from "../submitter.js";
import type { BuilderEvidenceSink } from "../shared/builder-observations.js";
import { SubmissionFollowup } from "../shared/submission-followup.js";
import type { CanonicalSource } from
  "./venues/adapter-request-program.js";
import { normalizeTransactionOrigin } from "./adapter-work-intent.js";
import {
  createStrictCentralAdapterRuntime,
} from "./strict-central-adapter-runtime.js";
import { createAdapterFamilyExactQuoteCache } from "./adapter-family-exact-quote-cache.js";
import {
  createRevmStrictSourceSimulation,
} from "./revm-strict-source-simulation.js";
import {
  productionFamilyStartupManifest,
} from "./production-family-startup-manifest.js";
import {
  PRODUCTION_FAMILY_ACTIVATIONS,
} from "./venues/production-family-composition.js";
import { assertFamilyActivationEnvironment } from "./venues/production-families/activation.js";
import {
  PRODUCTION_STRICT_VERIFIED_ACTORS,
} from "./venues/production-verified-actors.js";
import { createBundleRouter } from "./execution/bundle-router.js";
import { liveDryRunEnabled, liveExecutionSigner } from "./live-signer.js";
import { trackInclusion } from "./execution/inclusion-tracker.js";
import { SubmissionCoordinator } from "./execution/submission-coordinator.js";
import { TemplatePlanner } from "./planner/planner.js";
import { resolveBackrunExecutionSource, assertBackrunSourceSimulation,
  type HistoricalBackrunMode } from "./backrun-execution-source.js";
import { createLiveBackrunPlanner, resolveLiveBackrunSettings } from "./backrun-live-policy.js";
import { runBackrunCandidatePipeline } from "./backrun-candidate-pipeline.js";
import {
  buildTokenIndex,
  type TokenEdge,
  type TokenQueryBackend,
} from "./planner/token-graph.js";
import { sendDexDiscoveryRpc } from "./dex-discovery-transport.js";
import {
  StrictProductionRuntimeRoot,
  type StrictProductionRuntimeSession,
} from "./strict-production-runtime-session.js";
import { PRODUCTION_STRICT_FAMILY_DECLARATIONS } from
  "./strict-production-family-declarations.js";
import {
  DEFAULT_PENDING_EVIDENCE_MAX_READS,
  DEFAULT_PENDING_EVIDENCE_TIMEOUT_MS,
  type PendingTransactionEvidenceProjection,
} from "./venues/adapter-family-registry.js";
import type {
  ExecutionFamilyId,
  PendingExecutionEvidence,
  PendingTransactionEvidenceHead,
} from "./venues/route-leg-adapter.js";
import {
  validateRouteImmutableBinding,
} from "./venues/route-immutable-binding.js";
import { buildMempoolIntakePlan, type MempoolIntakePlan, type MempoolIntakeAddress } from "./mempool-intake.js";
import {
  PendingEvidenceAdmissionQueue,
  PendingEvidenceHeadSnapshot,
  PendingEvidenceTaskScheduler,
  type PendingEvidenceTaskPriority,
} from "./pending-evidence-admission-queue.js";
import {
  createPendingEvidenceSession,
  type PendingEvidenceSession,
} from "./pending-evidence-session.js";
import {
  buildSqlStrategyIntakeView,
  hashTokenGraph,
} from "./strategy-views.js";
import {
  MempoolIntakeRefreshSignal,
} from "./mempool-intake-refresh-signal.js";
import { computeBidEth, evaluateEv, prepareEvEvaluation, selectBlockScanProfitEvaluation, snapshotEvBlockObservation, valueInEth, type EvBlockObservation } from "./ev-evaluator.js";
import {
  createProfitTokenValuation,
  type ProfitTokenValuation,
} from "./profit-token-valuation.js";
import { loadForceIncludeRouters } from "./force-include.js";
import {
  BlockScanBackrunStateBridge,
  BufferedBlockScanBackrunStatePublisher,
} from "./blockscan-backrun-state-bridge.js";
import { JsonRpcBlockScanStateReadBackend } from "./blockscan-state-read-backend.js";
import { blockScanEdgeKey } from "./venues/blockscan-state-capability.js";
import { LiveRethReadPriority } from "./live-reth-read-priority.js";
import {
  StrictCurrentRuntimeCoordinator,
  type StrictSessionProvider,
  type StrictSessionRequest,
} from
  "./strict-current-runtime-coordinator.js";
import {
  BlockScanRuntimeLoop,
  type BlockScanRuntimeLoopDependencies,
  SourceSimulationWork,
  type SourceSimulationFactory,
  prepareBlockScanExecutionWorkerFork,
  type BlockScanAtomicResult,
  type BlockScanExecutionWorker,
  type BlockScanPendingEvidenceTrigger,
} from "./blockscan-runtime-loop.js";
import { AnvilSolver, type ResolvedPlan } from "./solver/solver.js";
import { defaultFinalVerifyFloorBps, shouldRunFinalVerify } from "./solver/final-verify-gate.js";
import {
  PoolStateCache,
  type PostImpactSeed,
} from "./solver/pool-state-cache.js";
import { PoolStateUpdater } from "./solver/pool-state-updater.js";
import { postImpactStateOverrides } from "./solver/post-impact-overrides.js";
import { resolveErc20BalanceSlot } from "./solver/balance-slots.js";
import {
  applyVictimSwapLocallySettled,
  type LocalVictimApplyResult,
} from "./solver/victim-apply.js";
import { BotVMSimulator } from "./simulator/botvm-simulator.js";
import { EthSimulateV1Simulator, buildEthSimulateV1ExecutionInput, ethSimulateV1AmountFeeBasis } from "./simulator/eth-simulate-v1.js";
import { createBlockScanSimAmountSelector, selectedBlockScanAmountSimulation } from "./simulator/blockscan-sim-amount-selector.js";
import { createTrialLimiter, SimAmountNoOpportunityError } from "./simulator/sim-amount-selector.js";
import { resolveBlockScanFinalSimulationMethod } from "./blockscan-final-simulation-method.js";
import {
  executeFinalSimulationWork,
  type AdapterWorkControl,
} from "./adapter-work-intent.js";
import {
  FinalSimulationWorkRuntimeError,
  type FinalSimulationWorkRuntime,
} from "./final-simulation-work-runtime.js";
import type { SimulationResult } from "./simulator/botvm-simulator.js";
import { FLASH_LEND_SWAP_REPAY, FLASH_SWAP_REPAY } from "./templates/path-template.js";
import {
  LiveFixtureRecorder,
  type LiveFinalState,
  type LiveFixturePath,
} from "./live-fixture-recorder.js";
import {
  parseLiveBackendKind,
  quoteHopIdentityKey,
  type LiveBackendKind,
} from "./live-state-backend.js";
import type { LiveStateBackend, QuoteHop, QuoteRequest } from "./live-state-backend.js";
import { DEFAULT_BRIBE_BPS, validateLiveEnvelope } from "./live-envelope.js";
import { assertPendingBoundedLiveSession } from "../shared/bounded-live-session.js";
import { RevmFatalError, type RevmFatalReason } from "./revm-sim-client.js";
import { RpcAnvilLiveBackend } from "./live-backends/rpc-anvil-live-backend.js";
import { RethTransportScheduler } from "./reth-transport-scheduler.js";
import { PinnedRethQuoteBackend } from "./pinned-reth-quote-backend.js";
import { replayVictimSwapOnAnvil } from "./live-backends/rpc-victim-replay.js";
import {
  eventPostImpactSeedForSettled,
  hashOnlyImpactReplayAdmittedByPolicy,
  postImpactSeedSummary,
  victimNeedsMutablePoolRefresh,
  victimUsesLocalCacheApply,
} from "./venues/victim-runtime-policy.js";
import type { OrderflowEvent } from "./orderflow/manual-source.js";
import type { SwapEventLog, SwapObservationBindingResolver } from "./venues/swap-observation.js";
import type { BundleRouter, BundleSubmission } from "./execution/bundle-router.js";
import {
  createVictimSourceGeneration,
  detectImpactTransitionFromLogs,
  mutationOnlyTransitionDiagnostic,
  type PoolImpact,
  type PoolImpactTransition,
} from "./detector/pool-impact.js";
import type { ResolvedPlanNode } from "../shared/types/plan.js";
import {
  DEFAULT_CREDIT_LIVE_MARKER_PATH,
  evaluateStandingGuard,
} from "./standing-guard.js";
import {
  BLIND_PRODUCTION_RAW_PROFILE,
  BLIND_PRODUCTION_RAW_PREFIX,
  BLIND_PRODUCTION_READY_PREFIX,
  blindProductionAuditHash,
  blindProductionCalldataSha256,
  blindProductionCanonicalJson,
  type BlindProductionOpportunityEvidence,
  type BlindProductionPrepareControl,
  type BlindProductionSourceHeadControl,
} from "./blind-production-audit.js";
import {
  blindProductionArtifactReceipt,
  createBlindProductionArtifact,
  type BlindProductionArtifact,
} from "./blind-production-artifacts.js";
import {
  blindCompatibilityCanonicalEdgeId,
} from "./blind-production-compatibility.js";
import {
  blindGraphArtifactPayload,
  blindResolvedRuntimeEnvironment,
  createBlindProductionPassRecord,
  createBlindProductionStaticArtifacts,
  installBlindProductionControlInput,
  normalizeBlindArtifactValue,
  type PreparedBlindProductionArtifacts,
} from "./blind-production-runtime.js";

const DEFAULT_MEV_SHARE_SSE_URL = "https://mev-share.flashbots.net";
const DEFAULT_BLOCKSCAN_MAX_HOPS = BLOCKSCAN_ENUMERATION_DEFAULTS.maxHops;
const DEFAULT_BLOCKSCAN_CANDIDATES = BLOCKSCAN_ENUMERATION_DEFAULTS.maxCandidates;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const FORK_ETH_BALANCE = "0x56bc75e2d63100000"; // 100 ETH

interface HintLog {
  address: string;
  topics: string[];
  data: string;
}

interface LiveConfig {
  rpcUrl: string;
  /** Enable victim-driven backrun processing from one or more configured sources. */
  enableBackrun: boolean;
  /** WebSocket URL for public mempool pending-tx subscription (route B). */
  wsUrl: string;
  /** Subscribe to the public mempool as a victim source (route B). */
  enableMempool: boolean;
  /** Subscribe to MEV-Share as a victim source. */
  enableMevShare: boolean;
  /**
   * Global admission switch for route families that declare
   * requiresProtocolEdgesFlag. The kernel never names individual families;
   * each registration owns whether this switch applies.
   */
  mevShareSseUrl: string;
  liveBackend: LiveBackendKind;
  botvmAddress: string;
  wallet: ReturnType<typeof liveExecutionSigner>;
  minProfit: bigint;
  defaultGasUsed: number;
  inclusionWatchBlocks: number;
  dryRun: boolean;
  /** Submit +EV block-scan atomic bundles through the standalone bundle path. Default OFF. */
  blockScanSubmit: boolean;
  maxHints: number;
  enableHashOnly: boolean;
  forkRefreshBlocks: number;
  solverDeadlineMs: number;
  solverQuoteConcurrency: number;
  oppTtlMs: number;
  planBudgetMs: number;
  oppMinSliceMs: number;
  gssMaxTries: number;
  finalSimTopN: number;
  /** Max candidate plans fully solved per opportunity before bailing to free the
   *  shared per-hint TTL budget. 0 = unlimited (legacy). Measured waste: a single
   *  opp can spawn ~20 candidate plans, each running a 7-pt quote search + top-N
   *  sim that virtually all revert (unprofitable), burning the whole TTL and
   *  starving later candidates/opps into `expired-before-solver`. */
  maxCandidatesPerOpp: number;
  quoteSafetyBps: bigint;
  quoteToleranceRawUnits: bigint;
  /** Near-miss admission floor in bps of the flash amount (magnitude; 20 = -20bps).
   *  Lets the solver sim near-break-even quotes; in DRY-RUN only it also lets the
   *  pipeline emit a recorded (never broadcast) bundle. 0 = strictly positive. */
  quoteProfitFloorBps: bigint;
  /** Independent final-verify admission floor. Keeps diagnostic/dry-run quote
   *  floors from spending final revm overlay on candidates too negative for the
   *  quote haircut to plausibly flip positive. */
  finalVerifyFloorBps: bigint;
  revmPrewarmRouteHops: number;
  stateUpdaterEnabled: boolean;
  stateRecentK: number;
  stateWatchMaxPools: number;
  recordLiveFixtures: boolean;
  liveFixtureDir: string;
  /** Phantom-profit guard: reject final profit > this many bps of the flash
   *  notional. Real backruns are basis points; 100%+ means a bad overlay. */
  maxProfitBpsOfFlash: bigint;
  /** Bid fraction: post-gas surplus by default, gross profit in the explicit experiment. */
  bribeBps: number;
  /** Pay all expected profit above gas as the priority-fee bribe. */
  bribeAllAboveGas: boolean;
  /** Proposer bribe settlement mode: EIP-1559 priority fee vs in-contract coinbase transfer. */
  bribePaymentMode?: BribePaymentMode;
  /** Keep valuation/gas/source checks; positive-EV is the default profit gate. */
  evGate: boolean;
  /** Explicit bounded block-scan competition experiment; backrun keeps net EV. */
  blockScanProfitMode: ProfitMode;
  /** Minimum kept profit (ETH wei) after gas + bribe, for the EV gate. */
  minNetEth: bigint;
  /** Optional discount applied to simulated profit before the EV gate and
   *  bribe sizing, in bps. The production default is zero because mandatory
   *  final sim already supplies the measured execution result; operators may
   *  set an explicit nonzero value for a separately validated risk policy. */
  profitHaircutBps: number;
  /** Allow broadcasting approximate hash-only (synthetic-overlay) bundles. */
  allowHashOnlySubmit: boolean;
  /** Allow broadcasting exact-overlay hash-only MEV-Share bundles. */
  allowHashOnlyMevShareSubmit: boolean;
  victimSourceFilter: {
    enabled: boolean;
    minStreak: number;
    windowBlocks: number;
    ringSize: number;
  };
}

interface HintEnvelope {
  payload: unknown;
  hashes: string[];
  /** Source tag for logging. MEV-Share hints are "mev-share" (default). */
  source?: "mev-share" | "mempool";
  /** For mempool victims: the already-fetched full tx + raw signed bytes, so
   *  handleHint skips MEV-Share log matching and applies the rawTx directly. */
  prefetched?: { tx: ethers.TransactionResponse; rawTx: string };
  /** Immutable, tx/head-bound execution evidence for this hint only. */
  executionEvidence?: readonly PendingExecutionEvidence[];
  /**
   * Evidence observation is family-addressable: planning awaits only the
   * families present in the resolved candidate routes, never unrelated
   * observers.
   */
  resolvePendingExecutionEvidence?: (
    familyIds: readonly ExecutionFamilyId[],
  ) => Promise<readonly PendingExecutionEvidence[]>;
}

async function validateHintExecutionEvidence(
  evidence: readonly PendingExecutionEvidence[],
  txHash: string,
  provider: ethers.JsonRpcProvider,
  timeoutMs = DEFAULT_PENDING_EVIDENCE_TIMEOUT_MS,
): Promise<readonly PendingExecutionEvidence[]> {
  if (evidence.length === 0) return Object.freeze([]);
  const normalizedTxHash = txHash.toLowerCase();
  const canonicalHeads = new Map<string, string>();
  const seenFamilies = new Set<ExecutionFamilyId>();
  const controller = new AbortController();
  const deadlineAtMs = Date.now() + timeoutMs;
  const timer = setTimeout(
    () => controller.abort(new Error("pending evidence canonical validation deadline")),
    timeoutMs,
  );
  try {
    for (const item of evidence) {
      if (item.txHash.toLowerCase() !== normalizedTxHash) {
        throw new Error("pending execution evidence tx binding mismatch");
      }
      if (seenFamilies.has(item.familyId)) {
        throw new Error(
          `duplicate pending execution evidence for family ${item.familyId}`,
        );
      }
      seenFamilies.add(item.familyId);
      const payloadHash = ethers.keccak256(item.canonicalPayload);
      if (payloadHash.toLowerCase() !== item.payloadHash.toLowerCase()) {
        throw new Error(
          `pending execution evidence payload hash mismatch for ${item.familyId}`,
        );
      }
      const evidenceHash = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(
          ["string", "bytes32", "uint256", "bytes32", "bytes32"],
          [
            item.familyId,
            item.txHash,
            item.headBlockNumber,
            item.headHash,
            item.payloadHash,
          ],
        ),
      );
      if (evidenceHash.toLowerCase() !== item.evidenceHash.toLowerCase()) {
        throw new Error(
          `pending execution evidence binding hash mismatch for ${item.familyId}`,
        );
      }
      const key = `${item.headBlockNumber}:${item.headHash.toLowerCase()}`;
      let canonical = canonicalHeads.get(key);
      if (canonical === undefined) {
        const tag = `0x${item.headBlockNumber.toString(16)}`;
        const block = await sendDexDiscoveryRpc<{
          readonly hash?: string;
        } | null>(
          provider,
          "eth_getBlockByNumber",
          [tag, false],
          { deadlineAtMs, signal: controller.signal },
        );
        if (!block?.hash) {
          throw new Error("pending execution evidence canonical head unavailable");
        }
        canonical = block.hash;
        canonicalHeads.set(key, canonical);
      }
      if (canonical.toLowerCase() !== item.headHash.toLowerCase()) {
        throw new Error(
          `pending execution evidence canonical head changed for ${item.familyId}`,
        );
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return Object.freeze([...evidence]);
}

export { computeBidEth, valueInEth };

export function buildBlockScanPricedTokens(): BlockScanCoreConfig["pricedTokens"] {
  return new Map([
    [ADDR.WETH.toLowerCase(), { maxBorrow: 2_000n * 10n ** 18n }],
    [ADDR.WBTC.toLowerCase(), { maxBorrow: 50n * 10n ** 8n }],
    [ADDR.USDC.toLowerCase(), { maxBorrow: 5_000_000n * 10n ** 6n }],
    [ADDR.USDT.toLowerCase(), { maxBorrow: 5_000_000n * 10n ** 6n }],
    [ADDR.DAI.toLowerCase(), { maxBorrow: 5_000_000n * 10n ** 18n }],
  ]);
}

export function hashOnlySubmitDecision(
  rawTx: boolean,
  overlayExact: boolean,
  allowApprox: boolean,
  allowHashOnlyMevShareSubmit = false,
): boolean {
  return rawTx || (overlayExact && allowHashOnlyMevShareSubmit) || allowApprox;
}

interface StageCounters {
  hints: number;
  impacts: number;
  opportunities: number;
  plans: number;
  solverEntered: number;
  solverSuccess: number;
  revmSimSuccess: number;
  rpcVerifySuccess: number;
  simSuccess: number;
  submitAttempts: number;
  accepted: number;
  expiredBeforeSolver: number;
  quoteTimeouts: number;
  simReverts: number;
  finalVerifyFailed: number;
  finalVerifySkipped: number;
  missingState: number;
  revmErrors: number;
  pendingReceived: number;
  pendingFilteredReceived: number;
  mempoolOpportunitySeen: number;
  mempoolToSim: number;
  cuProxyRpcCalls: number;
}

const MAX_PENDING_VICTIM_OUTCOMES = 200;

interface PendingVictimOutcome {
  sender: string;
  hash: string;
  targetBlock: number;
}


function loadEnv(): void {
  if (process.env.SEARCHER_TEST_DISABLE_DOTENV === "1") return;
  const envPath = resolve("..", ".env");
  let text = "";
  try {
    text = readFileSync(envPath, "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const [rawKey, ...rest] = trimmed.split("=");
    const key = rawKey.replace(/^export\s+/, "");
    if (!process.env[key]) process.env[key] = rest.join("=").replace(/^["']|["']$/g, "");
  }
}

function liveRpcUrl(): string {
  const url = process.env.SEARCHER_LIVE_RPC_URL ?? process.env.MAINNET_RPC_URL;
  if (!url) throw new Error("SEARCHER_LIVE_RPC_URL or MAINNET_RPC_URL required");
  return url;
}

async function readBlockHash(
  provider: ethers.JsonRpcProvider,
  blockNumber: number,
): Promise<string> {
  const block = await provider.getBlock(blockNumber);
  if (block?.hash === null || block?.hash === undefined) {
    throw new Error(`missing canonical hash for block ${blockNumber}`);
  }
  return block.hash.toLowerCase();
}

function liveWsUrl(rpcUrl: string): string {
  return (
    process.env.SEARCHER_LIVE_WS_URL ??
    process.env.MAINNET_WS_URL ??
    rpcUrl.replace(/^http(s?):\/\//, (_m, s) => (s ? "wss://" : "ws://"))
  );
}


export function resolveBlockScanCoreConfig(env: NodeJS.ProcessEnv = process.env, maxHops = Number(env.SEARCHER_BLOCKSCAN_MAX_HOPS ?? DEFAULT_BLOCKSCAN_MAX_HOPS)): BlockScanCoreConfig {
  const blockScanMaxHops = maxHops;
  const blockScanMinSpreadBps = Number(env.SEARCHER_BLOCKSCAN_MIN_SPREAD_BPS ?? BLOCKSCAN_ENUMERATION_DEFAULTS.minSpreadBps);
  const deduplicateRotations = env.SEARCHER_BLOCKSCAN_DEDUP_ROTATIONS_ENABLED ??
    (BLOCKSCAN_ENUMERATION_DEFAULTS.deduplicateRotations ? "1" : "0");
  if (deduplicateRotations !== "0" && deduplicateRotations !== "1") {
    throw new Error("SEARCHER_BLOCKSCAN_DEDUP_ROTATIONS_ENABLED must be 0 or 1");
  }
  const prefixPruning = env.SEARCHER_BLOCKSCAN_PREFIX_PRUNING_ENABLED ??
    (BLOCKSCAN_ENUMERATION_DEFAULTS.prefixPruningEnabled ? "1" : "0");
  if (prefixPruning !== "0" && prefixPruning !== "1") {
    throw new Error("SEARCHER_BLOCKSCAN_PREFIX_PRUNING_ENABLED must be 0 or 1");
  }
  const rawDrawdown = env.SEARCHER_BLOCKSCAN_MAX_PREFIX_DRAWDOWN_BPS;
  const maxPrefixDrawdownBps = Number(rawDrawdown ?? BLOCKSCAN_ENUMERATION_DEFAULTS.maxPrefixDrawdownBps);
  if ((rawDrawdown !== undefined && !/^\d+$/.test(rawDrawdown)) ||
      !Number.isSafeInteger(maxPrefixDrawdownBps) || maxPrefixDrawdownBps < 0 || maxPrefixDrawdownBps > 10_000) {
    throw new Error("SEARCHER_BLOCKSCAN_MAX_PREFIX_DRAWDOWN_BPS must be an integer from 0 to 10000");
  }
  const enumerationMethod = resolvePairedEnumerationMethod(env.SEARCHER_BLOCKSCAN_ENUMERATION_METHOD);
  const enumerationBackend = resolvePairedEnumerationBackend(env.SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND);
  if (enumerationBackend === "rust" && enumerationMethod === "joint-dfs") {
    throw new Error("joint-dfs currently requires the typescript backend; Rust supports only legacy dfs or layered");
  }
  return {
        maxHops: blockScanMaxHops,
        deduplicateRotations: deduplicateRotations === "1",
        allowRepeatedPools: resolveAllowRepeatedPools(env.SEARCHER_BLOCKSCAN_ALLOW_REPEATED_POOLS_ENABLED),
        allowRepeatedTokens: resolveAllowRepeatedTokens(env.SEARCHER_BLOCKSCAN_ALLOW_REPEATED_TOKENS_ENABLED),
        allowProtocolRepeats: resolveAllowProtocolRepeats(env.SEARCHER_BLOCKSCAN_ALLOW_PROTOCOL_REPEATS_ENABLED),
        prefixPruningEnabled: prefixPruning === "1",
        maxPrefixDrawdownBps,
        enumerationMethod,
        enumerationBackend,
        // Native resource knobs are inert while the TypeScript backend is selected.
        rustEnumerationThreads: enumerationBackend === "rust"
          ? resolveRustEnumerationThreads(env.SEARCHER_BLOCKSCAN_RUST_THREADS) : 1,
        rustEnumerationScratchMb: enumerationBackend === "rust"
          ? resolveRustEnumerationScratchMb(env.SEARCHER_BLOCKSCAN_RUST_SCRATCH_MB) : BLOCKSCAN_ENUMERATION_DEFAULTS.rustScratchMb,
        // Accept the former environment name so existing launches retain K.
        ethSignalPairsPerToken: resolveEthSignalPairsPerToken(
          env.SEARCHER_BLOCKSCAN_ETH_SIGNAL_PAIRS_PER_TOKEN ?? env.SEARCHER_BLOCKSCAN_USD_SIGNAL_PAIRS_PER_TOKEN,
        ),
        hopTokensPerStep: resolveHopTokensPerStep(env.SEARCHER_BLOCKSCAN_HOP_TOKENS_PER_STEP),
        hopPoolsPerPair: resolveHopPoolsPerPair(env.SEARCHER_BLOCKSCAN_HOP_POOLS_PER_PAIR),
        minSpreadBps: blockScanMinSpreadBps,
        requireDislocatedPair: true,
        /*
         * Enumeration and Exact admission default to strictly positive spread.
         * Their thresholds remain independently configurable.
         */
        exactAdmissionSpreadBps: Number(
          env.SEARCHER_BLOCKSCAN_EXACT_ADMISSION_SPREAD_BPS ??
            BLOCKSCAN_ENUMERATION_DEFAULTS.exactAdmissionSpreadBps,
        ),
        minCapitalFraction: Number(
          env.SEARCHER_BLOCKSCAN_MIN_CAPITAL_FRACTION ?? BLOCKSCAN_ENUMERATION_DEFAULTS.minCapitalFraction,
        ),
        maxCandidates: Number(env.SEARCHER_BLOCKSCAN_MAX_CANDIDATES ?? DEFAULT_BLOCKSCAN_CANDIDATES),
        budgetMs: Number(env.SEARCHER_BLOCKSCAN_SCAN_BUDGET_MS ?? BLOCKSCAN_ENUMERATION_DEFAULTS.budgetMs),
        pricedTokens: buildBlockScanPricedTokens(),
      };
}

type BlockScanAmountSelectorFactory = NonNullable<BlockScanRuntimeLoopDependencies["amountSelectorFactory"]>;

export function logBlockScanAmountEvent({ source, workerIndex, event }: {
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
    console.log(`[searcher/sim-amount] ${JSON.stringify({ ...event,
      sourceBlock: source.number, generation: source.generation, workerIndex },
      (_key, value) => typeof value === "bigint" ? value.toString() : value)}`);
  } catch { /* Telemetry cannot alter amount selection. */ }
}

/** One live-runtime trial limit shared across every source/worker selector. */
export function createBlockScanLiveAmountSelectorFactory(input: {
  executor: string;
  quoteConcurrency: number;
  singleFunding?: boolean;
  simRejects: BlockScanSimRejectCache;
  poolRevertAttributor?: BlockScanPoolRevertAttributor;
  record?(input: {
    source: Parameters<BlockScanAmountSelectorFactory>[0]["source"];
    workerIndex: number;
    event: Record<string, unknown>;
  }): void;
}): BlockScanAmountSelectorFactory {
  const runTrial = createTrialLimiter(input.quoteConcurrency);
  return ({ source, workerIndex, simulate, effectiveMids }) => {
    let sequence = 0;
    return { async solve(plan, state, probe, opts) {
      const searchId = ++sequence;
      const p = plan.opportunity.kind === "block-scan-arb" ? plan.opportunity.searchSeed.searchCenter : 0n;
      const pTrials: { plan: ResolvedPlan; sim: SimulationResult }[] = [];
      const diagnosticDeadlineAtMs = Math.min(opts?.deadlineAtMs ?? Infinity, Date.now() + (opts?.deadlineMs ?? 3000));
      // Reuse the source-pinned, per-token maximum-capacity projection once.
      // All amounts in this solve use that entry; no fallback or re-selection.
      const fundingToken = plan.opportunity.kind === "block-scan-arb" ? plan.opportunity.flashToken : undefined;
      const funding = input.singleFunding && fundingToken !== undefined
        ? opts?.strictSession?.fundingProjection().sources.get(fundingToken.toLowerCase())
        : undefined;
      if (input.singleFunding && funding === undefined)
        throw new Error("single funding selection lacks a verified token source");
      if (funding !== undefined) input.record?.({ source, workerIndex, event: {
        type: "funding_selected", searchId, token: fundingToken,
        fundingActionId: funding.adapterId, fundingId: funding.fundingId, maxBorrow: funding.amount, policy: "max-borrow-per-token",
      } });
      const selector = createBlockScanSimAmountSelector({
        source, executor: input.executor, runTrial, effectiveMids,
        fundingActionId: funding?.adapterId,
        fundingId: funding?.fundingId,
        async simulate(candidate, control) {
          const sim = await simulate(candidate, control);
          if (p > 0n && candidate.flashAmount === p) pTrials.push({ plan: candidate, sim });
          return sim;
        },
        record: input.record === undefined ? undefined : event => input.record!({
          source, workerIndex, event: { ...event, searchId },
        }),
      });
      try { return await selector.solve(plan, state, probe, opts); }
      catch (error) {
        // A failed trial is not a failed route: another amount/funding action
        // may work. Publish only after completed selection rejects the route.
        if (error instanceof SimAmountNoOpportunityError && error.status !== "deadline" && pTrials.length > 0 &&
            pTrials.every(({ sim }) => !sim.success && sim.failure?.kind === "revert" && sim.failure.code === "TRANSACTION_REVERTED") &&
            plan.opportunity.kind === "block-scan-arb") {
          const seedEdges = plan.opportunity.seedEdges;
          const routeId = blockScanRouteId(seedEdges);
          input.simRejects.record(routeId, pTrials[0]!.sim, { amount: p, p });
          input.record?.({ source, workerIndex, event: { type: "p_revert_recorded", searchId,
            routeId, p, pTrials: pTrials.length, edges: seedEdges } });
          const trials = [...pTrials];
          const signal = opts?.signal ?? new AbortController().signal;
          try {
            void Promise.resolve(input.poolRevertAttributor?.record({
              source, edges: seedEdges, p, trials,
              signal, deadlineAtMs: diagnosticDeadlineAtMs,
            })).catch(() => {});
          } catch { /* Non-blocking attribution cannot alter solver outcome. */ }
        }
        throw error;
      }
    } };
  };
}

export type BlockScanAtomicPolicy = Pick<LiveConfig,
  "finalVerifyFloorBps" | "maxProfitBpsOfFlash" | "profitHaircutBps" | "bribeBps" | "bribeAllAboveGas" | "bribePaymentMode" | "evGate" | "minNetEth" | "blockScanSubmit" | "inclusionWatchBlocks" | "dryRun" | "blockScanProfitMode">;

export function resolveBlockScanAtomicPolicy(env: NodeJS.ProcessEnv = process.env, finalVerifyMaxHops = Number(env.SEARCHER_BLOCKSCAN_MAX_HOPS ?? DEFAULT_BLOCKSCAN_MAX_HOPS)): BlockScanAtomicPolicy {
  const quoteSafetyBps = BigInt(env.SEARCHER_QUOTE_SAFETY_BPS ?? "9999");
  const policy: BlockScanAtomicPolicy = {
    blockScanProfitMode: resolveProfitMode(env.SEARCHER_BLOCKSCAN_PROFIT_MODE),
    bribePaymentMode: resolveBribePaymentMode(env.SEARCHER_BRIBE_MODE),
    dryRun: liveDryRunEnabled(env),
    finalVerifyFloorBps: BigInt(
      env.SEARCHER_FINAL_VERIFY_FLOOR_BPS ??
        defaultFinalVerifyFloorBps(
          quoteSafetyBps,
          finalVerifyMaxHops,
        ).toString(),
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
  if (policy.blockScanProfitMode === "positive-gross-profit" &&
      (env.SEARCHER_ENABLE_BACKRUN !== "0" || env.SEARCHER_ENABLE_MEMPOOL === "1")) {
    throw new Error("positive-gross-profit experiment is block-scan only");
  }
  return policy;
}

function buildConfig(provider: ethers.JsonRpcProvider): LiveConfig {
  const rpcUrl = liveRpcUrl();

  const botvmAddress = process.env.BOTVM_ADDRESS;
  if (!botvmAddress) throw new Error("BOTVM_ADDRESS required");

  const wallet = liveExecutionSigner(process.env, provider);
  const backrunSettings = resolveLiveBackrunSettings();
  const maxHops = backrunSettings.planner.maxHops;
  const finalVerifyMaxHops = process.env.SEARCHER_ENABLE_BLOCK_SCAN === "1"
    ? Math.max(
        maxHops,
        Number(process.env.SEARCHER_BLOCKSCAN_MAX_HOPS ?? DEFAULT_BLOCKSCAN_MAX_HOPS),
      )
    : maxHops;

  const wsUrl = liveWsUrl(rpcUrl);

  const enableBackrun = process.env.SEARCHER_ENABLE_BACKRUN !== "0";
  const enableMempool = enableBackrun && process.env.SEARCHER_ENABLE_MEMPOOL === "1";
  const enableMevShare = enableBackrun && process.env.SEARCHER_ENABLE_MEV_SHARE !== "0";
  if (enableBackrun && !enableMempool && !enableMevShare) {
    throw new Error("SEARCHER_ENABLE_BACKRUN=1 requires at least one victim source");
  }

  return {
    rpcUrl,
    wsUrl,
    enableBackrun,
    enableMempool,
    enableMevShare,
    mevShareSseUrl: process.env.MEV_SHARE_SSE_URL ?? DEFAULT_MEV_SHARE_SSE_URL,
    liveBackend: parseLiveBackendKind(process.env.SEARCHER_LIVE_BACKEND ?? "rpc"),
    botvmAddress: ethers.getAddress(botvmAddress),
    wallet,
    ...backrunSettings.execution,
    defaultGasUsed: Number(process.env.SEARCHER_BACKRUN_GAS_USED ?? "12000000"),
    ...resolveBlockScanAtomicPolicy(process.env, finalVerifyMaxHops),
    enableHashOnly: process.env.SEARCHER_ENABLE_HASH_ONLY === "1",
    maxHints: Number(process.env.SEARCHER_MAX_HINTS ?? "0"),
    stateUpdaterEnabled: process.env.SEARCHER_STATE_UPDATER_ENABLED !== "0",
    stateRecentK: Number(process.env.SEARCHER_STATE_RECENT_K ?? "24"),
    stateWatchMaxPools: Number(process.env.SEARCHER_STATE_WATCH_MAX_POOLS ?? "64"),
    recordLiveFixtures: process.env.SEARCHER_RECORD_LIVE_FIXTURES === "1",
    liveFixtureDir: process.env.SEARCHER_LIVE_FIXTURE_DIR ?? resolve("searcher", "live-fixtures"),
    victimSourceFilter: {
      enabled: process.env.SEARCHER_VICTIM_SOURCE_FILTER !== "0",
      minStreak: Number(process.env.SEARCHER_VICTIM_SOURCE_MIN_STREAK ?? "3"),
      windowBlocks: Number(process.env.SEARCHER_VICTIM_SOURCE_WINDOW_BLOCKS ?? "200"),
      ringSize: 8,
    },
  };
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


/** Only terminal shutdown: retain an early fatal until the runtime drain exists. */
export function createLiveRuntimeStop({ runtimeAbort, emitFatal, exit }: {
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
    // Promise dispatch also captures a synchronous drain failure. Never leave
    // an unhandled rejection on the fire-and-forget signal/fatal callback path.
    void Promise.resolve().then(drain).then(
      () => exit(requestedCode!),
      () => exit(1),
    ).catch(() => {});
  };
  return Object.freeze({
    fatal(reason: RevmFatalReason): void {
      if (fatal) return;
      fatal = true;
      requestedCode = 1;
      if (!runtimeAbort.signal.aborted) runtimeAbort.abort(new RevmFatalError(reason));
      try { emitFatal(reason.kind); } catch { /* Reporting cannot prevent shutdown. */ }
      request(1);
    },
    installDrain(value: () => Promise<void>): void {
      if (drain !== undefined) return;
      drain = value;
      if (requestedCode !== undefined) request(requestedCode);
    },
    shutdown: () => request(0),
    fail(error: Error): void {
      if (!runtimeAbort.signal.aborted) runtimeAbort.abort(error);
      request(1);
    },
  });
}

/** Production dependency factory, separate from the prepared live backend. */
export function createLiveSourceSimulationFactory(input: {
  readonly tracePolicy?: "allow" | "forbid";
  readonly simulationMethod?: "debug_traceCall" | "eth_simulateV1";
  readonly rpcUrl: string;
  readonly chainId: number;
  readonly allowExecutorCodeOverride?: boolean;
  readonly executablePath?: string; // Legacy caller shape; never used by node simulation.
  readonly scheduler?: Pick<RethTransportScheduler, "run">;
  readonly executor?: string;
  readonly timeoutMs: number;
  readonly runtimeAbort: AbortController;
  readonly onFatal: (reason: RevmFatalReason) => void;
  readonly createClient?: Parameters<typeof createRevmStrictSourceSimulation>[0]["createClient"];
  readonly executorRuntimeCode?: Parameters<typeof createRevmStrictSourceSimulation>[0]["executorRuntimeCode"];
}): SourceSimulationFactory {
  const { rpcUrl, chainId, timeoutMs, runtimeAbort, onFatal, createClient } = input;
  const configuredTracePolicy = input.tracePolicy ?? process.env.SEARCHER_SIMULATION_TRACE_POLICY;
  if (configuredTracePolicy !== undefined && configuredTracePolicy !== "allow" && configuredTracePolicy !== "forbid")
    throw new Error("SEARCHER_SIMULATION_TRACE_POLICY must be allow or forbid");
  const fundingCache = createNodeFundingCache();
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("invalid strict simulation chain or timeout");
  }
  return ({ source, control, onRpcThrottle }) => {
    if (runtimeAbort.signal.aborted) throw runtimeAbort.signal.reason;
    return createRevmStrictSourceSimulation({
      identity: { source, chainId, rpcUrl },
      preserveExecutorCode: !input.allowExecutorCodeOverride,
      ...(input.executorRuntimeCode === undefined ? {} : { executorRuntimeCode: input.executorRuntimeCode }),
      ...(input.allowExecutorCodeOverride && input.executor && input.executorRuntimeCode !== undefined
        ? { provisionedExecutor: input.executor }
        : {}),
      control: { ...control, signal: AbortSignal.any([runtimeAbort.signal, control.signal]) },
      // Explicitly bind the existing engine DEFAULT_GAS_LIMIT (main.rs), not
      // the unrelated profit-cost estimate or a construction-time caller.
      executionGasLimit: 0x1000000,
      createClient: createClient ?? (() => new NodeStrictClient({ timeoutMs, scheduler: input.scheduler,
        executor: input.executor, executorRuntimeCode: input.executorRuntimeCode, allowExecutorCodeOverride: input.allowExecutorCodeOverride,
        ...(input.simulationMethod === undefined ? {} : { simulationMethod: input.simulationMethod }),
        tracePolicy: configuredTracePolicy ?? "forbid", fundingCache })),
      onFatal(reason) {
        if (reason.kind === "rpc-throttle" && onRpcThrottle !== undefined) {
          // The strict source slot is already fenced and owns its drain.
          // Ordinary live may retire only this pass while observing successors.
          onRpcThrottle(reason);
          return;
        }
        // Task-wide admission closes synchronously, before domain conversion.
        if (!runtimeAbort.signal.aborted) runtimeAbort.abort(new RevmFatalError(reason));
        onFatal(reason);
      },
    });
  };
}

export function createBlockScanPriceRuntime(input: {
  /** Explicit fixed sampling amount shared by live and historical callers. */
  fixedEffectiveWethInput?: bigint;
  /** Flash-loanable entry tokens eligible for preparatory Step-0 WETH seeding and Hop-1 multi-entry. */
  entryTokens?: ReadonlySet<string>;
  provider: ethers.JsonRpcProvider;
  rpcUrl: string;
  executor: string;
  transactionOrigin: string;
  strictRuntimeRoot: StrictProductionRuntimeRoot;
  sqlStartupTrials?:SqlStartupPriceTrials;
  checkStartupPrices?:(effective:EffectiveMidSnapshot,edges:readonly TokenEdge[])=>void;
  requireFreshStartupDirections?:()=>ReadonlySet<string>|undefined;
  selectedAuthority?:(req:{purpose:StrictSessionRequest["purpose"];source:CanonicalSource;requiredEdgeIds:ReadonlySet<string>;control?:AdapterWorkControl;simulationTransport?:StrictSessionRequest["simulationTransport"]})=>Promise<StrictProductionRuntimeRoot|undefined>;
  blockScanRuntimeAbort: AbortController;
  blockScanRethTransportScheduler?: RethTransportScheduler;
  blockScanCfg: BlockScanCoreConfig | undefined;
  /** The same run-local, attributed-pool predicate used by enumeration. */
  isPoolSimRejected: (edge: TokenEdge) => boolean;
  startupExecutionPreflight?: Pick<StartupExecutionPreflight, "run" | "reset"> & Partial<Pick<StartupExecutionPreflight, "quoteEffective">>;
  recordPricing: (publication: import("./strict-current-runtime-coordinator.js").StrictPricingPublication) => void;
}) {
  const { provider, strictRuntimeRoot, blockScanRuntimeAbort,
    blockScanRethTransportScheduler, blockScanCfg } = input;
  const config = { rpcUrl: input.rpcUrl, botvmAddress: input.executor };
  const executionIdentity = { executor: input.executor, transactionOrigin: input.transactionOrigin };
  const cascadeAmountChanges = resolveEffectiveAmountCascade(process.env.SEARCHER_BLOCKSCAN_EFFECTIVE_AMOUNT_CASCADE_ENABLED);
  const blockScanRouteTelemetry = { recordPricing: input.recordPricing };
  const strictSessionCache = new Map<
    string,
    Promise<StrictProductionRuntimeSession>
  >();
  // One shared state/quote cache for effective, Exact and Solver sessions.
  const strictExactQuoteCache = createAdapterFamilyExactQuoteCache();
  const strictSessionFor: StrictSessionProvider = (
    request: StrictSessionRequest,
  ): Promise<StrictProductionRuntimeSession> => {
    if (blockScanRuntimeAbort.signal.aborted) throw blockScanRuntimeAbort.signal.reason;
    if (
      request.purpose === "coarse-pricing" &&
      request.fundingAssets.length !== 0
    ) {
      throw new Error(
        "coarse-pricing strict session must not request Funding assets",
      );
    }
    if (
      request.purpose === "exact-execution" &&
      request.requiredEdgeIds === undefined
    ) {
      throw new Error(
        "exact-execution strict session requires requiredEdgeIds",
      );
    }
    if (
      request.purpose === "exact-execution" &&
      request.touchedPools !== undefined
    ) {
      throw new Error(
        "exact-execution strict session cannot use touchedPools as scope",
      );
    }
    const source = request.source;
    if (request.purpose === "startup-price" && (request.requiredEdgeIds === undefined || request.fundingAssets.length || request.touchedPools !== undefined)) {
      throw Error("startup-price session requires explicit leg scope and no funding or touched scope");
    }
    const kind = request.purpose === "exact-execution" || request.purpose === "startup-price" ? "exact" : "pricing";
    const fundingAssets = request.fundingAssets;
    const fundingKey = [...new Set(fundingAssets.map((token) =>
      token.toLowerCase()
    ))].sort().join(",");
    const fundingFingerprint = createHash("sha256")
      .update(fundingKey)
      .digest("hex")
      .slice(0, 16);
    // The refresh scope is part of the session identity: the same source with
    // a different touched set must not reuse a fully-refreshed session.
    const touchedFingerprint = request.touchedPools === undefined
      ? "all"
      : createHash("sha256")
          .update([...request.touchedPools].sort().join(","))
          .digest("hex")
          .slice(0, 16);
    const requiredEdgeFingerprint = request.requiredEdgeIds === undefined
      ? "all-edges"
      : createHash("sha256")
          .update([...request.requiredEdgeIds].sort().join(","))
          .digest("hex")
          .slice(0, 16);
    const key = `${request.purpose}:${source.number}:${source.hash.toLowerCase()}:` +
      `${source.generation}:${fundingFingerprint}:${touchedFingerprint}:` +
      `${requiredEdgeFingerprint}`;
    // Custom backends are pass-scoped and must never be retained by the
    // coalescing cache. Even ordinary sessions are removed after settlement;
    // this map is an in-flight de-duplication guard, not a history cache.
    const cacheable = request.exactCallBackend === undefined &&
      request.pricingCallBackend === undefined &&
      request.pricingCallCache === undefined && request.simulationTransport === undefined;
    const incumbent = cacheable ? strictSessionCache.get(key) : undefined;
    if (incumbent !== undefined) {
      console.log(
        "[strict-session-cache] hit key=" + key +
          " size=" + strictSessionCache.size,
      );
      return incumbent;
    }
    console.log(
      "[strict-session-cache] MISS key=" + key +
        " size=" + strictSessionCache.size,
    );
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
      // Shared physical-transport permit scheduler: exact/discovery share the
      // residual capacity after the N-1 producer reserve, so exact probes can
      // never starve the producer chain (same contract as the legacy runtime).
      ...(blockScanRethTransportScheduler === undefined
        ? {}
        : { transportScheduler: blockScanRethTransportScheduler }),
    });
    const createStartedAtMs = Date.now();
    // Only a scoped execution request may ask the issuer to bind SQL
    // candidates. Raw pricing/funding and table membership carry no authority.
    const selectRoot=(request.purpose==="exact-execution"||request.purpose==="source-n-runtime"||request.purpose==="startup-price")&&request.requiredEdgeIds?.size&&input.selectedAuthority
      ? input.selectedAuthority({purpose:request.purpose,source,requiredEdgeIds:request.requiredEdgeIds,control:request.control,
          ...(request.simulationTransport===undefined?{}:{simulationTransport:request.simulationTransport})})
      : undefined;
    const created = Promise.resolve(selectRoot).then(root=>(root??strictRuntimeRoot).createSession({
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
    })).then((session) => {
      console.log(
        `[searcher/strict-session-timing] ${JSON.stringify({
          purpose: request.purpose,
          status: "complete",
          sourceBlock: source.number,
          generation: source.generation,
          requestedFundingAssets: new Set(fundingAssets.map((token) =>
            token.toLowerCase()
          )).size,
          ...session.creationTiming,
        })}`,
      );
      return session;
    }, (error: unknown) => {
      console.log(
        `[searcher/strict-session-timing] ${JSON.stringify({
          purpose: request.purpose,
          status: "failed",
          sourceBlock: source.number,
          generation: source.generation,
          requestedFundingAssets: new Set(fundingAssets.map((token) =>
            token.toLowerCase()
          )).size,
          totalMs: Math.max(0, Date.now() - createStartedAtMs),
          error: (error instanceof Error ? error.message : String(error))
            .replace(/\s+/g, " ")
            .slice(0, 160),
        })}`,
      );
      throw error;
    });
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
  // Network identity is established once, never guessed for activity reuse.
  const currentRuntimeCoordinator = new StrictCurrentRuntimeCoordinator(
    strictSessionFor,
    () => strictSessionCache.clear(),
    (publication) => {
      // Effective sampling amounts come only from successful forward quotes.
      blockScanRouteTelemetry.recordPricing(publication);
    },
    blockScanCfg === undefined ? undefined : async (pricing, control, pricingBackend, reuse, simulationTransport) => {
      const controller = new AbortController();
      const effectiveControl = { ...control, signal: control.signal === undefined
        ? controller.signal : AbortSignal.any([control.signal, controller.signal]) };
      const quoteTarget = reuse?.quoteGraph ?? pricing;
      // Reuse the effective builder's exclusion path: no carry, amount
      // references, bindings or quotes for an already attributed failed pool.
      // Do not mutate the coordinator's cached automatic-exclusion set.
      const quoteEdges = reuse?.quoteGraph?.edges ?? pricing.graph.edges;
      const disabledEdgeIds = () => {
        let poolDisabledEdgeIds: Set<string> | undefined;
        for (const edge of quoteEdges) {
          if (input.isPoolSimRejected(edge)) {
            poolDisabledEdgeIds ??= new Set(reuse?.disabledEdgeIds);
            poolDisabledEdgeIds.add(blockScanEdgeKey(edge));
          }
        }
        return poolDisabledEdgeIds ?? reuse?.disabledEdgeIds;
      };
      const source = Object.freeze({ number: quoteTarget.sourceBlock,
        hash: quoteTarget.sourceBlockHash, generation: quoteTarget.generation });
      // Use the existing source-pinned producer transport. The fallback is
      // lifecycle-owned here only for callers without a supplied transport.
      const ownedBackend = pricingBackend === undefined ? new PinnedRethQuoteBackend(
        config.rpcUrl, source.hash, { ...effectiveControl, transportLane: "producer-bulk",
          onSourceUnavailable: (error) => controller.abort(error),
          onRpcThrottle: (error) => blockScanRuntimeAbort.abort(error),
          scopeLabel: "effective mid", allowSingleCallFallback: false,
          maxBatchSize: 64, maxConcurrentBatches: 8,
          retryRpcThrottle: true,
          transportScheduler: blockScanRethTransportScheduler },
      ) : undefined;
      try {
        const strictQuotes = createEffectiveQuoteSessions(requiredEdgeIds =>
          strictSessionFor({ purpose: input.startupExecutionPreflight?.quoteEffective ? "startup-price" : "exact-execution", source, simulationTransport,
            control: effectiveControl, fundingAssets: [], requiredEdgeIds,
            exactCallBackend: pricingBackend ?? ownedBackend! }));
        const sessions = startupPriceSessions({strict:strictQuotes,trials:input.sqlStartupTrials,source,executor:input.executor});
        const maxInputPathHops = input.sqlStartupTrials ? resolveLiveSqlInputPathHops() : resolveEffectiveInputPathHops();
        console.log(`[searcher/effective-mid-start] sourceBlock=${source.number} samplingSource=effective-forward maxInputPathHops=${maxInputPathHops} cascadeAmountChanges=${cascadeAmountChanges}`);
        // Count attempts in this build (including same-source rebuilds); these are
        // logical quote calls, not physical RPCs or submitted transactions.
        const attemptedLegs=new Set<string>();let quoteAttempts=0,unkeyedAttempts=0,simulatedReturns=0,exactReturns=0,attemptsComplete=true;
        const build = (previous: EffectiveMidSnapshot | undefined, touchedStateKeys: ReadonlySet<string> | undefined) =>
          buildEffectiveMids({ pricing, quoteGraph: reuse?.quoteGraph, weth: ADDR.WETH, maxInputPathHops,
          entryTokens: input.entryTokens,
          fixedWethInput: input.fixedEffectiveWethInput,
          cascadeAmountChanges,
          previous, touchedStateKeys, disabledEdgeIds: disabledEdgeIds(),
          ...(reuse?.perBlockRefreshStateKeys ? { perBlockRefreshStateKeys: reuse.perBlockRefreshStateKeys } : {}),
          requireFreshEdgeIds:previous&&previous===reuse?.previous?input.requireFreshStartupDirections?.():undefined,
          ...(() => {
            const observed = reuse?.actualTouchedBeforeForcedRefresh;
            if (!observed || !previous || previous !== reuse.previous || touchedStateKeys !== reuse.touchedStateKeys) return {};
            // Only a complete, source-bound SQL activity interval (including a
            // verified two-branch reorg span) can supply the shared economic
            // refresh decision. Never turn absent activity into an empty set.
            const plan = previous.complete && !cascadeAmountChanges
              ? strictRuntimeRoot.sqlPoolPriceRefreshPlan(observed, previous.source, source) : undefined;
            if (plan) {
              return {
                poolPriceRefreshPlan: plan,
                ...(reuse.reorgCommonAncestorNumber === undefined
                  ? {}
                  : { reorgCommonAncestorNumber: reuse.reorgCommonAncestorNumber }),
              };
            }
            if (reuse.reorgCommonAncestorNumber !== undefined) return {};
            return { historicalRankingPolicy: strictRuntimeRoot.historicalRankingPolicy(observed, previous.source, source),
              forcedRefresh: { actualTouched: observed, isOnTouchVariant: (edge: TokenEdge, key: string, variantId: string) =>
                strictRuntimeRoot.isOnTouchReceiptVariant(edge, key, variantId) } };
          })(),
          gasCostWei: blockScanAmountReference.estimateGasCost(source),
          enumerationSpreadBps: blockScanCfg.minSpreadBps, control: effectiveControl, concurrency: 1024,
          onProgress: reuse?.previous !== undefined ? undefined : (progress => {
            try { writeEffectiveMidProgress(process.env.SEARCHER_EVENTS_PATH ?? "", progress); }
            catch { console.error("[searcher/effective-mid-progress] snapshot_write_failed"); }
            console.log(`[searcher/effective-mid-progress] ${JSON.stringify(progress)}`);
          }),
          prepareQuote: sessions.prepareQuote,
          quote: async (request) => {
            if(attemptsComplete)try{
              quoteAttempts++;
              const id=request.edge.canonicalEdgeId;if(id)attemptedLegs.add(id);else unkeyedAttempts++;
            }catch{attemptsComplete=false;}
            const startedAtMs = Date.now();
            let status = "failed";
            try {
              // Startup already executes the funded prefix and target. Its
              // authenticated target receipt is both the execution check and
              // this price sample; do not quote and then execute it again.
              const simulated = await input.startupExecutionPreflight?.quoteEffective?.({
                edge: request.edge, amountIn: request.amountIn, source,
                reference: request.reference, maxInputPathHops,
                entryTokens: input.entryTokens,
                edges: quoteEdges, control: effectiveControl,
                prepareQuote: sessions.prepareInnerQuote, sessionFor: sessions.sessionFor,
                ...(request.lane === undefined ? {} : { lane: request.lane }),
              });
              if (simulated !== undefined) { status = "simulated";simulatedReturns++; return simulated; }
              if (request.edge.executionVerification === "startup-simulation") {
                throw Object.assign(new Error("effective execution simulation unavailable"), { code: "CHAIN_AMOUNT_QUOTE_UNAVAILABLE" });
              }
              const quoteSession = strictQuotes.sessionFor(request.edge);
              const creditDebtBps = request.edge.edgeKind === "credit"
                ? quoteSession.creditDebtBpsCandidates({ edges: [request.edge] }).find(bps => bps > 0n)
                : undefined;
              let quote: Awaited<ReturnType<StrictProductionRuntimeSession["issueExact"]>> | undefined;
              if (request.edge.edgeKind === "credit" && creditDebtBps !== undefined) {
                const variants = quoteSession.executionVariantIds(request.edge);
                if (variants.length > 1) {
                  let bestVariant: string | undefined;
                  let firstError: unknown;
                  for (const variantId of variants) {
                    try {
                      const candidateQuote = await quoteSession.issueExact({
                        ...request,
                        variantId,
                        creditDebtBps,
                        executor: config.botvmAddress,
                        runtimeEvidence: [],
                      });
                      if (!quote || candidateQuote.amountOut > quote.amountOut) {
                        quote = candidateQuote;
                        bestVariant = variantId;
                      }
                    } catch (err) {
                      firstError ??= err;
                    }
                  }
                  if (!quote) throw firstError ?? new Error("credit effective quote failed across all variants");
                  if (bestVariant !== undefined) quoteSession.confirmExecutionVariant(request.edge, bestVariant);
                }
              }
              quote ??= await quoteSession.issueExact({
                ...request,
                ...(creditDebtBps === undefined ? {} : { creditDebtBps }),
                executor: config.botvmAddress,
                runtimeEvidence: [],
              });
              const resolvedAmountIn = "amountIn" in quote ? quote.amountIn
                : "collateralAmount" in quote ? quote.collateralAmount : undefined;
              if (resolvedAmountIn === undefined) throw new Error("effective quote lacks an input amount");
              status = "returned";
              exactReturns++;
              return { ...quote, amountIn: resolvedAmountIn, pricingMethod: "exact" as const };
            } finally {
              try {
                if (process.env.SEARCHER_VERBOSE_QUOTE_LOGS === "1" && reuse?.previous !== undefined) {
                  console.log(`[searcher/effective-quote-timing] ${JSON.stringify({
                    sourceBlock: source.number, sourceBlockHash: source.hash, generation: source.generation,
                    edgeId: blockScanEdgeKey(request.edge), adapterId: request.edge.adapterId,
                    startedAtMs, wallMs: Date.now() - startedAtMs, status,
                    aborted: effectiveControl.signal.aborted,
                  })}`);
                }
              } catch { /* Diagnostics cannot change a quote result or cancellation. */ }
            }
          },
        });
        let effective = await build(reuse?.previous, reuse?.touchedStateKeys);
        let effectiveBuildWallMs = effective.wallMs;
        const preflightStarted = Date.now();
        if (input.startupExecutionPreflight && await input.startupExecutionPreflight.run({
          effective, edges: quoteEdges, control: effectiveControl,
          prepareQuote: sessions.prepareQuote, sessionFor: sessions.sessionFor,
        })) {
          // Same source and successful amount tuples: reuse the existing
          // exclusion path to invalidate prices before any publication.
          effective = await build(effective, new Set());
          effectiveBuildWallMs += effective.wallMs;
        }
        if(effective.complete)input.checkStartupPrices?.(effective,quoteEdges);
        reportOptionalEffectiveCounts(()=>({
          sourceBlock: source.number, sourceBlockHash: source.hash, generation: source.generation,
          samplingSource: "effective-forward", maxInputPathHops: effective.maxInputPathHops, reference: effective.reference,
          referenceWethInput: effective.referenceWethInput.toString(),
          complete: effective.complete, wallMs: effectiveBuildWallMs,
          startupExecutionAndInvalidationMs: Date.now() - preflightStarted,
          cascadeAmountChanges,
          localQuoteCache: strictExactQuoteCache.snapshot(),
          ...priceCarryOutcomes(effective.rows,reuse?.previous?.rows,row=>effectiveMidRowCarried(effective,row)),
          previousEffectiveSource:reuse?.previous?.source??null,
          quoteWork:attemptsComplete?{attemptedPublicLegs:attemptedLegs.size,logicalAttempts:quoteAttempts,unkeyedAttempts,simulatedReturns,exactReturns,
            failedAttempts:quoteAttempts-exactReturns-simulatedReturns}:{coverage:"unavailable"},
          ...effectiveMidPairStatistics(effective),
        }),line=>console.log(line));
        return effective;
      } finally {
        await ownedBackend?.closeAndDrain();
      }
    },
    strictExactQuoteCache,
    blockScanCfg === undefined ? undefined : (pricing) => {
      const start = Date.now();
      const organized = organizeEffectivePricing(pricing, blockScanCfg.ethSignalPairsPerToken, blockScanCfg.allowRepeatedPools);
      const { view } = effectiveEthPricing(organized, blockScanCfg.ethSignalPairsPerToken, blockScanCfg.allowRepeatedPools);
      try { console.log(`[searcher/effective-eth-view] ${JSON.stringify({
        sourceBlock: organized.sourceBlock, sourceBlockHash: organized.sourceBlockHash,
        generation: organized.generation,
        algorithm: blockScanCfg.enumerationMethod === "joint-dfs" ? "joint-dfs"
          : blockScanCfg.enumerationMethod === "layered" ? "paired-layered" : "paired-dfs",
        reference: "WETH wei per token raw unit; effective-only <=3-hop valuation",
        ...ethViewStatistics(view, blockScanCfg.minSpreadBps), wallMs: Date.now() - start,
      })}`); } catch { /* Diagnostics cannot invalidate an organized publication. */ }
      return organized;
    },
  );
  return { strictSessionFor, currentRuntimeCoordinator, blockScanAmountReference };
}


async function main(): Promise<void> {
  const options = process.argv.slice(2);
  if (options.length && !(options.length === 1 && options[0]!.startsWith("--blockscan-pricing-source=")) &&
      !(options.length === 2 && options[0] === "--blockscan-pricing-source")) {
    throw new Error("unsupported live command arguments");
  }
  // Reject malformed/retired CLI modes before doing any network or signer setup.
  resolveBlockScanPricingSourceMode(options, undefined);
  // Blind acceptance must be enabled by the process supervisor. Letting .env
  // turn it on would make the nominal production process execute audit-only
  // control paths, while loading .env eagerly would also make the default path
  // pay audit setup costs. This preserves the trusted baseline's inert-default
  // boundary without reviving its legacy block-scan loop.
  const blindAuditProcessValue = process.env.SEARCHER_BLIND_RAW_AUDIT;
  if (blindAuditProcessValue !== "1") {
    loadEnv();
    if (process.env.SEARCHER_BLIND_RAW_AUDIT === "1") {
      throw new Error(
        "SEARCHER_BLIND_RAW_AUDIT must be supplied by the process environment, not .env",
      );
    }
  }
  assertFamilyActivationEnvironment(PRODUCTION_FAMILY_ACTIVATIONS);
  const blindProductionAudit = blindAuditProcessValue === "1";

  const rpcUrl = liveRpcUrl();

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const origProviderSend = provider._send.bind(provider);
  provider._send = (payload) => {
    recordAlchemyJsonRpcPayload(payload, rpcUrl);
    return origProviderSend(payload);
  };
  const config = buildConfig(provider);
  const blockScanActivitySettings = resolveBlockScanActivitySettings(process.env);
  const dryRunBotVmCodeOverride = dryRunBotVmCodeOverrideEnabled(
    process.env.SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE, config.dryRun, config.blockScanSubmit,
  );
  // Quote authority and final simulation share one immutable execution identity.
  const executionIdentity = Object.freeze({
    executor: ethers.getAddress(config.botvmAddress).toLowerCase(),
    transactionOrigin: normalizeTransactionOrigin(config.wallet.address),
  });
  const blindForkBotVmFlag = process.env.SEARCHER_BLIND_INSTALL_FORK_BOTVM;
  const blindInstallForkBotVm = forkBotVmInstallationEnabled(
    blindProductionAudit,
    blindForkBotVmFlag,
  );
  const blindForkBotVmReceipt: ForkBotVmRuntimeReceipt | null =
    blindInstallForkBotVm
      ? forkBotVmRuntimeReceipt(config.wallet.address, config.botvmAddress)
      : null;
  const blindPrepareBudgetRaw = Number(
    process.env.SEARCHER_BLIND_PREPARE_BUDGET_MS ?? "120000",
  );
  const blindPrepareBudgetMs =
    Number.isSafeInteger(blindPrepareBudgetRaw) && blindPrepareBudgetRaw > 0
      ? blindPrepareBudgetRaw
      : 120_000;
  const blindBasePricingRpcUrl =
    process.env.SEARCHER_BLIND_BASE_PRICING_RPC_URL;
  const blindBasePricingCachePath =
    process.env.SEARCHER_BLIND_BASE_PRICING_CACHE_PATH;
  if (blindBasePricingRpcUrl !== undefined && !blindProductionAudit) {
    throw new Error(
      "SEARCHER_BLIND_BASE_PRICING_RPC_URL is replay-only",
    );
  }
  if (blindBasePricingCachePath !== undefined) {
    if (
      !blindProductionAudit ||
      blindBasePricingRpcUrl === undefined ||
      !isAbsolute(blindBasePricingCachePath)
    ) {
      throw new Error(
        "SEARCHER_BLIND_BASE_PRICING_CACHE_PATH requires replay-only " +
          "base pricing and an absolute path",
      );
    }
  }
  if (blindProductionAudit && !config.dryRun) {
    throw new Error("blind production audit requires SEARCHER_DRY_RUN=1");
  }
  await validateLiveEnvelope(
    {
      dryRun: config.dryRun,
      evGate: config.evGate,
      profitMode: config.blockScanProfitMode,
      sessionPath: process.env.SEARCHER_LIVE_SESSION_PATH,
      sessionId: process.env.SEARCHER_LIVE_SESSION_ID,
      bribeBps: config.bribeBps,
      bribeAllAboveGas: config.bribeAllAboveGas,
      minNetEth: config.minNetEth,
      profitHaircutBps: config.profitHaircutBps,
      walletAddress: config.wallet.address,
      botvmAddress: config.botvmAddress,
      configuredBotvmOwner: process.env.BOTVM_OWNER,
      maxWalletEth: process.env.MEV_LIVE_MAX_WALLET_ETH,
    },
    {
      walletBalance: (address) => provider.getBalance(address),
      botvmOwner: async (address) => {
        const contract = new ethers.Contract(
          address,
          ["function owner() view returns (address)"],
          provider,
        );
        return String(await contract.owner());
      },
    },
  );
  if (!config.dryRun) {
    assertPendingBoundedLiveSession({
      wallet: executionIdentity.transactionOrigin,
      executor: executionIdentity.executor,
      profitMode: config.blockScanProfitMode,
    });
    if (config.bribePaymentMode === "coinbase-transfer") {
      await assertCoinbaseTipperDeployed(provider);
    }
  }
  const anvilPort = Number(process.env.SEARCHER_ANVIL_PORT ?? "8555");
  const state = new AnvilStateBackend(
    config.rpcUrl,
    `http://127.0.0.1:${anvilPort}`,
    anvilPort,
  );
  if (process.env.SEARCHER_EAGER_STATE_BACKEND === "1") {
    await state.start();
    console.log(`[searcher/live] eager state backend ready port=${anvilPort}`);
  }
  const detector = new BackrunDetector();
  const profitTokenValuation = createProfitTokenValuation();
  const planner = createLiveBackrunPlanner();
  planner.setProfitTokenValuation(profitTokenValuation);
  const { maxCandidates, maxHops, maxPoolsPerToken, maxRotationsPerPath } = resolveLiveBackrunSettings().planner;
  const blockScanMaxHops = Number(
    process.env.SEARCHER_BLOCKSCAN_MAX_HOPS ?? DEFAULT_BLOCKSCAN_MAX_HOPS,
  );
  const enableBlockScan = process.env.SEARCHER_ENABLE_BLOCK_SCAN === "1";
  const blockScanPricingSource = resolveBlockScanPricingSourceMode(
    process.argv.slice(2),
    process.env.SEARCHER_BLOCKSCAN_N_MINUS_ONE_FALLBACK,
  );
  const blockScanNMinusOneFallback =
    blockScanPricingSource.mode === "n-1";
  const blockScanExactRefineEnabled = booleanEnvFlag(
    "SEARCHER_BLOCKSCAN_EXACT_REFINE_ENABLED",
    process.env.SEARCHER_BLOCKSCAN_EXACT_REFINE_ENABLED,
    false,
  );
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
  if (blindProductionAudit && !config.blockScanSubmit) {
    throw new Error(
      "blind production audit requires SEARCHER_BLOCKSCAN_SUBMIT=1",
    );
  }
  const blockScanMinSpreadBps = Number(
    process.env.SEARCHER_BLOCKSCAN_MIN_SPREAD_BPS ?? BLOCKSCAN_ENUMERATION_DEFAULTS.minSpreadBps,
  );
  const blockScanCfg = enableBlockScan ? resolveBlockScanCoreConfig(process.env, blockScanMaxHops) : undefined;
  let blockScanPlanner: TemplatePlanner | undefined;
  let currentRuntimeCoordinator: StrictCurrentRuntimeCoordinator | undefined;
  const liveRethReadPriority = new LiveRethReadPriority();
  let blockScanStateReadBackend:
    JsonRpcBlockScanStateReadBackend | undefined;
  const blockScanExecutionWorkers: BlockScanExecutionWorker[] = [];
  const blockScanFinalSimulationWorkers: BlockScanExecutionWorker[] = [];
  const blockScanRuntimeAbort = new AbortController();
  let shuttingDown = false;
  const requestRuntimeStop = createLiveRuntimeStop({
    runtimeAbort: blockScanRuntimeAbort,
    emitFatal: (kind) => console.error(JSON.stringify({ type: "strict_simulation_fatal", kind })),
    exit: (code) => process.exit(code),
  });
  const onSimulationFatal = (reason: RevmFatalReason): void => {
    shuttingDown = true;
    requestRuntimeStop.fatal(reason);
  };
  const rpcThrottleObservation = new LiveRpcThrottleObservation(onSimulationFatal);
  const blockScanStageSettings = resolveBlockScanLiveStageSettings(process.env, blockScanCfg?.maxCandidates ?? 0);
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
    process.env.SEARCHER_BLOCKSCAN_N_MINUS_ONE_STATE_BUDGET_MS ?? "40000",
  );
  const blockScanNMinusOneStateBudgetMs =
    Number.isFinite(blockScanNMinusOneStateBudgetRaw)
      ? Math.max(1, Math.floor(blockScanNMinusOneStateBudgetRaw))
      : 40_000;
  const blockScanNMinusOneFamilySettleRaw = Number(
    process.env.SEARCHER_BLOCKSCAN_N_MINUS_ONE_FAMILY_SETTLE_MS ?? "24000",
  );
  const blockScanNMinusOneFamilySettleMs =
    Number.isFinite(blockScanNMinusOneFamilySettleRaw) &&
      blockScanNMinusOneFamilySettleRaw > 0
      ? Math.floor(blockScanNMinusOneFamilySettleRaw)
      : 24_000;
  const blockScanNMinusOneMaxGraphLagRaw = Number(
    process.env.SEARCHER_BLOCKSCAN_N_MINUS_ONE_MAX_GRAPH_LAG_BLOCKS ?? "10",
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
  if (dryRunBotVmCodeOverride && (!enableBlockScan || blockScanFinalSimulationMethod !== "eth_simulateV1")) {
    throw new Error("dry-run executor code override requires block-scan eth_simulateV1 final simulation");
  }
  const finalSimulationExecutorRuntimeCode = dryRunBotVmCodeOverride
    ? loadBotVmRuntimeCode(executionIdentity.transactionOrigin) : undefined;
  const rawExecutionEntry = rawExecutionEntryEnabled(process.env.SEARCHER_BOTVM_RAW_ENTRY);
  const blockScanPoolRevertFilter = poolRevertFilterEnabled(process.env.SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER ?? "1");
  const chainDiagnosticCode = !finalSimulationExecutorRuntimeCode && enableBlockScan &&
    blockScanFinalSimulationMethod === "eth_simulateV1" && blockScanPoolRevertFilter
    ? loadBotVmRuntimeCode(executionIdentity.transactionOrigin) : undefined;
  if (chainDiagnosticCode && ethers.keccak256(await provider.getCode(executionIdentity.executor)) !== chainDiagnosticCode.keccak256) {
    throw new Error("direct hop diagnosis requires the exact tested deployed runtime");
  }
  if (rawExecutionEntry) {
    if (!enableBlockScan || blockScanFinalSimulationMethod !== "eth_simulateV1") {
      throw new Error("raw executor entry requires block-scan eth_simulateV1 final simulation");
    }
    const expected = loadBotVmRuntimeCode(executionIdentity.transactionOrigin);
    if (!dryRunBotVmCodeOverride && !chainDiagnosticCode && ethers.keccak256(await provider.getCode(executionIdentity.executor)) !== expected.keccak256) {
      throw new Error("raw executor entry requires the exact tested deployed runtime");
    }
    console.log(`[searcher/live] executor=solidity-yul raw-entry=if-compatible codehash=${expected.keccak256}`);
  }
  if (finalSimulationExecutorRuntimeCode !== undefined) {
    console.log(`[searcher/live] ${JSON.stringify({ counterfactualExecutorCode: true,
      keccak256: finalSimulationExecutorRuntimeCode.keccak256 })}`);
  }
  if (enableBlockScan) {
    console.log(`[searcher/live] block-scan amount selection=sim final simulation method=${blockScanFinalSimulationMethod} slots=${blockScanFinalSimulationConcurrency}`);
  }
  let blockScanRethTransportScheduler: RethTransportScheduler | undefined;
  if (enableBlockScan) {
    const blockScanAnvilPort = Number(process.env.SEARCHER_BLOCKSCAN_ANVIL_PORT ?? "8556");
    const isolatedState = new AnvilStateBackend(
      config.rpcUrl,
      `http://127.0.0.1:${blockScanAnvilPort}`,
      blockScanAnvilPort,
    );
    process.once("exit", () => isolatedState.stop());
    // Node-native amount trials and final simulation never lease a fork.
    // Keep the worker slots, but only warm a fork for the Anvil simulation method.
    if (blockScanFinalSimulationMethod === "anvil") {
      await isolatedState.start();
      console.log(`[searcher/live] eager block-scan state backend ready port=${blockScanAnvilPort}`);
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
                config.wallet.address,
                config.botvmAddress,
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
      (blockScanFinalSimulationMethod === "anvil" || blockScanNMinusOneFallback) &&
      worker < blockScanSolveConcurrency;
      worker++
    ) {
      const port = blockScanAnvilPort + worker;
      const workerState = new AnvilStateBackend(
        config.rpcUrl,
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
      blockScanFinalSimulationMethod === "anvil" && worker < blockScanFinalSimulationConcurrency;
      worker++
    ) {
      const port = blockScanAnvilPort + blockScanSolveConcurrency + worker;
      const workerState = new AnvilStateBackend(
        config.rpcUrl,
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
    blockScanRethTransportScheduler = new RethTransportScheduler(blockScanStageSettings.transport);
    const familyStateReads = new JsonRpcBlockScanStateReadBackend(config.rpcUrl, {
      maxBatchSize: Math.max(
        1,
        Number(process.env.SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_SIZE ?? "500"),
      ),
      maxConcurrentBatches: blockScanStateRpcConcurrency,
      maxConcurrentMutationProofs: Math.max(
        1,
        Number(
          process.env.SEARCHER_BLOCKSCAN_MUTATION_PROOF_CONCURRENCY ?? "3",
        ),
      ),
      multicallMode:
        process.env.SEARCHER_BLOCKSCAN_STATE_MULTICALL === "1"
          ? "aggregate3"
          : "rpc-batch",
      hardRequestTimeoutMs: Math.max(
        1_000,
        Number(
          process.env.SEARCHER_BLOCKSCAN_STATE_HARD_RPC_TIMEOUT_MS ??
            "45000",
        ),
      ),
      mutationHeaderMode: "debug-raw-header-with-fallback",
      onMutationProofTelemetry: (telemetry) => {
        console.log(
          `[searcher/blockscan-mutation-proof] ${JSON.stringify(telemetry)}`,
        );
      },
      mutationReadPriority: liveRethReadPriority,
      transportScheduler: blockScanRethTransportScheduler,
      transportLane: "producer-bulk",
    });
    blockScanStateReadBackend = familyStateReads;
  }
  const solver = new AnvilSolver();
  // Direct provider for v3 tick data — anvil-over-RPC is slow + wrong for TickLens.
  const poolStateCache = new PoolStateCache(provider);
  const blockScanBackrunState = new BlockScanBackrunStateBridge(poolStateCache);
  const poolStateUpdater = new PoolStateUpdater(provider, poolStateCache, {
    maxPools: config.stateWatchMaxPools,
  });
  const fixtureRecorder = new LiveFixtureRecorder(
    config.liveFixtureDir,
    config.recordLiveFixtures,
  );
  const simulator = new BotVMSimulator(state, executionIdentity.executor, executionIdentity.transactionOrigin);
  const rpcLiveBackend = new RpcAnvilLiveBackend(state, simulator);
  // revm/hybrid backends are constructed after the routing graph is built (they
  // need it to encode the victim overlay); default to rpc until then.
  let liveBackend: LiveStateBackend = rpcLiveBackend;
  let submissionEvidenceFailure: Error | undefined;
  const recordSubmissionEvidence: BuilderEvidenceSink = event => {
    if (submissionEvidenceFailure) throw submissionEvidenceFailure;
    try { emitSubmissionEvidence(event); }
    catch {
      const failure = new Error("submission evidence unavailable; stopping runtime");
      submissionEvidenceFailure = failure;
      requestRuntimeStop.fail(failure);
      throw failure;
    }
  };
  const submissionFollowup = config.dryRun ? undefined : new SubmissionFollowup({
    evidence: recordSubmissionEvidence,
    onError: () => requestRuntimeStop.fail(new Error("submission follow-up evidence unavailable")),
  });
  const bundleRouter: BundleRouter = createBundleRouter({
    bribeGasBasis: resolveBribeGasBasis(process.env.SEARCHER_BRIBE_GAS_BASIS),
    bribePaymentMode: config.bribePaymentMode,
    evidence: recordSubmissionEvidence,
    dryRun: config.dryRun,
    wallet: config.wallet,
    provider,
    botvmAddress: config.botvmAddress,
    defaultGasUsed: config.defaultGasUsed,
  });
  const submissionCoordinator = new SubmissionCoordinator({
    blockscanPreemptMarginBps: Number(process.env.SEARCHER_BLOCKSCAN_PREEMPT_MARGIN_BPS ?? 0),
  });

  console.log("[searcher/live] starting V5 searcher");
  console.log("[searcher/live] family activation " + JSON.stringify(PRODUCTION_FAMILY_ACTIVATIONS));
  try {
    const startupManifest = productionFamilyStartupManifest();
    console.log(
      `[searcher/live] production family startup manifest ` +
        `${startupManifest.manifestHash} ` +
        `families=${startupManifest.familyCount} ` +
        `capabilities=${startupManifest.capabilityCount}`,
    );
  } catch (error) {
    console.warn(
      `[searcher/live] production family startup manifest failed: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const eventContext = initEvents();
  const blockScanRouteEventsPath = enableBlockScan && !blindProductionAudit
    ? process.env.SEARCHER_BLOCKSCAN_ROUTE_EVENTS_PATH ?? ""
    : "";
  const solverInputPath = (process.env.SEARCHER_BLOCKSCAN_SOLVER_INPUTS_PATH ?? "").trim();
  if (solverInputPath && (!enableBlockScan || blindProductionAudit || !eventContext.enabled ||
      blockScanFinalSimulationMethod !== "eth_simulateV1")) {
    throw new Error("private solver input recording requires ordinary blockscan, events and eth_simulateV1");
  }
  const solverInputRecorder = solverInputPath ? createSolverExecutionInputRecorder({
    path: solverInputPath, runId: eventContext.runId, chainId: eventContext.chainId,
    runtimeCommit: process.env.SEARCHER_RUNTIME_COMMIT ?? "",
    maxFileBytes: process.env.SEARCHER_BLOCKSCAN_SOLVER_INPUTS_MAX_BYTES === undefined
      ? undefined
      : Number(process.env.SEARCHER_BLOCKSCAN_SOLVER_INPUTS_MAX_BYTES),
    protectedPaths: [eventContext.path, blockScanRouteEventsPath,
      process.env.SEARCHER_SQL_LIVE_INPUT_PATH ?? ""],
  }) : undefined;
  if (solverInputRecorder) console.log("[searcher/solver-inputs] enabled private complete execution input recording");
  const blockScanRouteTelemetry =
    await initBlockScanEnumerationSolverTelemetry({
      path: blockScanRouteEventsPath,
      eventsPath: eventContext.path,
      runId: eventContext.runId,
      maxRoutes: 16_384,
      maxBatchBytes: 16 * 1024 * 1024,
      maxCatalogEntries: 262_144,
    });
  if (blockScanRouteTelemetry.enabled) {
    console.log(
      `[searcher/live] block-scan route events emit → ` +
        blockScanRouteEventsPath,
    );
  }
  console.log(`[searcher/live] runtime_commit=${process.env.SEARCHER_RUNTIME_COMMIT ?? "unavailable"}`);
  const sourceMode = victimSourceMode(
    config.enableBackrun,
    config.enableMempool,
    config.enableMevShare,
  );
  if (blindProductionAudit && sourceMode !== "disabled") {
    throw new Error("blind production audit requires the victim feed to be disabled");
  }
  const victimFeedHash = createHash("sha256").update(JSON.stringify({
    sourceMode,
    mempool: config.enableMempool ? config.wsUrl : null,
    mevShare: config.enableMevShare ? config.mevShareSseUrl : null,
  })).digest("hex");
  console.log(`[searcher/live] victim_feed_hash=0x${victimFeedHash}`);
  console.log(`[searcher/live] backrun=${config.enableBackrun ? "enabled" : "disabled"}`);
  console.log(`[searcher/live] mempool=${config.enableMempool ? "enabled" : "disabled"}`);
  console.log(`[searcher/live] mevshare=${config.enableMevShare ? "enabled" : "disabled"}`);
  console.log(
    `[searcher/live] bribeBps=${config.bribeBps} ` +
      `bribeAllAboveGas=${config.bribeAllAboveGas ? "on" : "off"} ` +
      `maxProfitBpsOfFlash=${config.maxProfitBpsOfFlash} ` +
      `ethUsd=chainlink-canonical-parent`,
  );
  console.log(
    `[searcher/live] evGate=${config.evGate ? "on" : "off"} minNetEth=${config.minNetEth} ` +
      `gasPrice=exact-next-block-eip1559 ` +
      `profitHaircut=${(config.profitHaircutBps / 100).toFixed(0)}% ` +
      `hashOnlyApproxSubmit=${config.allowHashOnlySubmit ? "on" : "off"} ` +
      `hashOnlyMevShareSubmit=${config.allowHashOnlyMevShareSubmit ? "on" : "off"}`,
  );
  console.log(`[searcher/live] wallet=${config.wallet.address}`);
  console.log(`[searcher/live] botvm=${config.botvmAddress}`);
  console.log(`[searcher/live] liveBackend=${config.liveBackend}`);
  console.log(`[searcher/live] minProfitRaw=${config.minProfit}`);
  console.log(`[searcher/live] mode=${config.dryRun ? "dry-run" : "live-submit"}`);
  console.log(
    `[searcher/blockscan] enabled=${enableBlockScan ? "on" : "off"} ` +
      `submit=${config.blockScanSubmit ? "on" : "off"} ` +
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
      `SEARCHER_BLOCKSCAN_EXACT_REFINE_ENABLED=${process.env.SEARCHER_BLOCKSCAN_EXACT_REFINE_ENABLED ?? "0"} ` +
      `(SEARCHER_BLOCKSCAN_SUBMIT=${process.env.SEARCHER_BLOCKSCAN_SUBMIT ?? "0"})`,
  );
  console.log(`[searcher/live] hashOnly=${config.enableHashOnly ? "enabled" : "disabled"}`);
  console.log(
    `[searcher/live] victimSourceFilter enabled=${config.victimSourceFilter.enabled ? "on" : "off"} ` +
      `minStreak=${config.victimSourceFilter.minStreak} ` +
      `windowBlocks=${config.victimSourceFilter.windowBlocks}`,
  );
  console.log(`[searcher/live] maxCandidates=${maxCandidates}`);
  console.log(
    `[searcher/live] maxHops=${maxHops} maxPoolsPerToken=${maxPoolsPerToken} ` +
      `maxRotationsPerPath=${maxRotationsPerPath} ` +
      `blockScanScannerMaxHops=${blockScanMaxHops}`,
  );
  console.log(`[searcher/live] revmPrewarmRouteHops=${config.revmPrewarmRouteHops}`);
  console.log(
    `[searcher/live] stateUpdater=${config.stateUpdaterEnabled ? "enabled" : "disabled"} ` +
      `recentK=${config.stateRecentK} ` +
      `maxPools=${config.stateWatchMaxPools}`,
  );
  console.log(
    `[searcher/live] quoteSafetyBps=${config.quoteSafetyBps} ` +
      `quoteToleranceRawUnits=${config.quoteToleranceRawUnits} ` +
      `quoteProfitFloorBps=${config.quoteProfitFloorBps} ` +
      `finalVerifyFloorBps=${config.finalVerifyFloorBps}`,
  );
  console.log(
    `[searcher/live] solverDeadlineMs=${config.solverDeadlineMs} ` +
      `oppTtlMs=${config.oppTtlMs} planBudgetMs=${config.planBudgetMs} ` +
      `oppMinSliceMs=${config.oppMinSliceMs} gssMaxTries=${config.gssMaxTries} ` +
      `finalSimTopN=${config.finalSimTopN} ` +
      `maxCandidatesPerOpp=${config.maxCandidatesPerOpp || "unlimited"}`,
  );
  if (config.recordLiveFixtures) {
    console.log(`[searcher/live] recording live fixtures to ${config.liveFixtureDir}`);
  }

  const discoveryToBlock = process.env.SEARCHER_DISCOVERY_TO_BLOCK === undefined
    ? await provider.getBlockNumber()
    : Number(process.env.SEARCHER_DISCOVERY_TO_BLOCK);
  if (!Number.isSafeInteger(discoveryToBlock) || discoveryToBlock < 0) {
    throw new Error("SEARCHER_DISCOVERY_TO_BLOCK must be a non-negative safe integer");
  }
  const startupDexSourceBlockHash = await readBlockHash(provider, discoveryToBlock);
  if (blockScanStateReadBackend) {
    const controller = new AbortController();
    const probeTimeoutMs = Math.max(
      1_000,
      Number(
        process.env.SEARCHER_BLOCKSCAN_EIP1898_PROBE_TIMEOUT_MS ??
          "15000",
      ),
    );
    const timer = setTimeout(
      () => controller.abort(
        new Error(
          `EIP-1898 startup probe exceeded ${probeTimeoutMs}ms`,
        ),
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
  const mainnetBackend: TokenQueryBackend = {
    call: async (req) => provider.call(req),
    getLogs: async (req) => provider.send("eth_getLogs", [req]),
  };
  // SQL is the production input, not an alternate execution lane. The objects
  // returned here feed the same head loop, reject cache, solver and final sim.
  if (process.env.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH) {
    // Acceptance results gate live submission only. A keyless dry-run may ask
    // for advisory mode (report, never block); any submit path stays enforced.
    const enforcement = process.env.SEARCHER_PROTOCOL_ACCEPTANCE_ENFORCEMENT ?? "enforce";
    if (enforcement !== "enforce" && enforcement !== "advisory") {
      throw new Error("SEARCHER_PROTOCOL_ACCEPTANCE_ENFORCEMENT must be enforce or advisory");
    }
    const submitting = !liveDryRunEnabled(process.env) ||
      (process.env.SEARCHER_SUBMIT ?? "0") !== "0" || (process.env.SEARCHER_BLOCKSCAN_SUBMIT ?? "0") !== "0";
    if (enforcement === "advisory" && submitting) {
      throw new Error("advisory protocol acceptance is dry-run only; live submission requires enforce");
    }
    const readiness = assertProtocolAcceptanceLaunchReady({
      venuesRoot: fileURLToPath(new URL("./venues/selector-native", import.meta.url)),
      receiptPath: process.env.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH,
      currentHead: discoveryToBlock,
      environment: process.env,
      enforcement,
    });
    if (readiness.violations.length > 0) {
      console.warn(`[searcher/protocol-acceptance-advisory] ${JSON.stringify({
        enforcement, violations: readiness.violations.length, ageBlocks: readiness.ageBlocks,
        detail: readiness.violations.slice(0, 50),
      })}`);
    }
  }
  const sqlProducer = await initializeSqlLiveProducer({
    env: process.env, provider, executionIdentity, currentHead: discoveryToBlock,
    scheduler: blockScanRethTransportScheduler, expectedHeadHash: startupDexSourceBlockHash, rpcUrl: config.rpcUrl,
    signal: blockScanRuntimeAbort.signal,
    configuredRuntimeCode: finalSimulationExecutorRuntimeCode?.code,
  });
  console.log(`[searcher/live] SQL input dispositions: ${JSON.stringify(sqlProducer.inputSummary)}`);
  const { runtimeRoot: strictRuntimeRoot, graph, graphViewCoordinator, flashTokens,
    instanceCount, lineage, baselineSummary } = sqlProducer;
  const intake = buildSqlStrategyIntakeView(graph, sqlProducer.fingerprint);
  console.log(
    `[searcher/live] graph intake: targets=${intake.targets.length} logicalPools=${intake.pools.length} ` +
      `view_version=${intake.version} ` +
      `discovery_to_block=${discoveryToBlock}`,
  );

  // Backrun and blockscan consume exactly the same issued SQL directions.
  const blockScanGraph: TokenEdge[] | undefined = enableBlockScan
    ? graph
    : undefined;
  if (enableBlockScan) blockScanPlanner?.setGraph(blockScanGraph ?? []);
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
  const tokenIndex = buildTokenIndex(graph);

  // Detection admission comes from the graph itself, not a pool registry.
  const allPoolMap = new Map<string, string>();
  for (const edge of graph) {
    if (ethers.isAddress(edge.target)) {
      allPoolMap.set(edge.target.toLowerCase(), edge.adapterId);
    }
  }
  detector.setGraph(graph);
  detector.setPoolAddressMap(allPoolMap);
  detector.setTokenQuery(mainnetBackend);
  detector.setSwapObservationBindingResolver(strictRuntimeRoot.resolveSwapObservationBinding);
  planner.setGraph(graph);

  // The peer SQL funding table is sealed over the same discovery window.
  const fundingTokenUniverseBinding = blindProductionAudit
    ? Object.freeze({
        enumeratedAtBlock: lineage.cutoffNumber,
        tokenCount: flashTokens.length,
        tokenSetSha256: blindProductionAuditHash(flashTokens),
      })
    : null;
  console.log(
    `[searcher/live] routing graph: ${graph.length} edges, ${tokenIndex.size} tokens | ` +
      `detection pool set: ${allPoolMap.size} addresses` +
      ` | flash tokens: ${flashTokens.length}`,
  );

  // Live simulation uses the remote node; no local engine is started.
  if (config.liveBackend !== "rpc") throw new Error("live simulation requires node RPC; local REVM backends are disabled");

  const blockScanChainId = (await provider.getNetwork()).chainId;
  // A normal startup snapshot is a required code capability, not an override.
  // NodeStrictClient verifies it again at every pinned source before use.
  const simulationCode = finalSimulationExecutorRuntimeCode?.code ?? await provider.getCode(executionIdentity.executor);
  if (simulationCode === "0x") throw new Error("node simulation requires the configured executor runtime");
  const familySimulationExecutorCode = { code: simulationCode, keccak256: ethers.keccak256(simulationCode) };
  const sourceSimulationFactory = createLiveSourceSimulationFactory({
    rpcUrl: config.rpcUrl, chainId: Number(blockScanChainId),
    simulationMethod: "eth_simulateV1",
    executor: executionIdentity.executor, scheduler: blockScanRethTransportScheduler ?? undefined,
    executorRuntimeCode: familySimulationExecutorCode,
    allowExecutorCodeOverride: finalSimulationExecutorRuntimeCode !== undefined,
    timeoutMs: blockScanStageSettings.sourceSimulationTimeoutMs,
    runtimeAbort: blockScanRuntimeAbort,
    onFatal: onSimulationFatal,
  });
  const blockScanSimRejects = new BlockScanSimRejectCache();
  let continuationWriter: LivePricingContinuationWriter | undefined;
  const verifiedObservedHeaders = new Map<string, BlockScanObservedHeader>();
  let latestObservedBlockTimestampSec: number | null = null;
  let rearmHeadWatchdog: (afterPoll?: boolean) => void = () => {};
  const startupExecutionPreflight = blockScanRethTransportScheduler ? createBlockScanStartupExecutionPreflight({ ...executionIdentity,
    simRejects: blockScanSimRejects, concurrency: 512,
    filterTargetReverts: resolveLiveStartupRevertFilter(process.env),
    simulateStandalone: createStartupNodeSimulation({ rpcUrl: config.rpcUrl, chainId: blockScanChainId,
      ...executionIdentity, executorRuntimeCode: finalSimulationExecutorRuntimeCode,
      rawExecutionEntry, scheduler: blockScanRethTransportScheduler,
      getVerifiedHeader: (source) => verifiedObservedHeaders.get(source.hash.toLowerCase()) }) }) : undefined;
  let samplePricesPublished=false,lastSampleReportSource="",restoredContinuation=false;
  const sampleChecked=new WeakSet<EffectiveMidSnapshot>();
  const checkFirstPrices=(effective:EffectiveMidSnapshot,edges:readonly TokenEdge[])=>{
    if(samplePricesPublished||sampleChecked.has(effective))return;
    const {number,hash,generation}=effective.source,sourceKey=number+":"+hash+":"+generation;
    try{const {usable}=assertSqlSourcePricePublication(effective,edges);
      if(lastSampleReportSource!==sourceKey)console.log("[searcher/sql-price-publication] "+JSON.stringify({sourceBlock:number,usable,complete:true}));
      sampleChecked.add(effective);lastSampleReportSource=sourceKey;}
    catch(e){const error=e instanceof Error?e:new Error("SQL price publication check failed");requestRuntimeStop.fail(error);throw error;}
  };
  const syncRadarQuotedEdges = (rows: ReadonlyMap<string, { readonly status: string }>): void => {
    try {
      const quotedEdgeIds: string[] = [];
      for (const [edgeId, row] of rows) {
        if (row.status === "quoted") quotedEdgeIds.push(edgeId);
      }
      strictRuntimeRoot.updateRadarQuotedEdges?.(quotedEdgeIds);
    } catch { /* Diagnostic only. */ }
  };
  let pendingFreshStartupDirections: ReadonlySet<string> | undefined;
  const flashEntryTokens = flashTokens.length > 0
    ? new Set([...flashTokens.map(t => t.toLowerCase()), ethers.ZeroAddress.toLowerCase()])
    : new Set<string>();
  const priceRuntime = createBlockScanPriceRuntime({
    provider, rpcUrl: config.rpcUrl, ...executionIdentity, strictRuntimeRoot,
    entryTokens: flashEntryTokens,
    sqlStartupTrials:sqlProducer.trials,selectedAuthority:guardSqlSelectedAuthority({published:()=>samplePricesPublished,issue:sqlProducer.selectedAuthority}),
    checkStartupPrices:checkFirstPrices,
    requireFreshStartupDirections: () => pendingFreshStartupDirections,
    fixedEffectiveWethInput: blockScanStageSettings.fixedEffectiveWethInput,
    blockScanRuntimeAbort, blockScanRethTransportScheduler, blockScanCfg,
    recordPricing: publication => {
      // Price history belongs to the baseline + native-delta journal, not a
      // second worker which clones and diffs the complete effective table.
      if (publication.snapshot.effectiveMids?.complete) {
        syncRadarQuotedEdges(publication.snapshot.effectiveMids.rows);
        pendingFreshStartupDirections = undefined;
        if(!samplePricesPublished){
          checkFirstPrices(publication.snapshot.effectiveMids,publication.snapshot.graph.edges);
          samplePricesPublished=true;
        }
        continuationWriter?.capture({ fromHotRecordPricing: true });
      }
    },
    isPoolSimRejected: edge => blockScanSimRejects.hasPool(edge),
    startupExecutionPreflight,
  });
  const { strictSessionFor, blockScanAmountReference } = priceRuntime;
  currentRuntimeCoordinator = priceRuntime.currentRuntimeCoordinator;

  console.log(
    "[searcher/live] SQL runtime catalog loaded: generation=" +
      lineage.generation +
      " cutoff=" + lineage.cutoffNumber +
      " catalog_hash=" + lineage.catalogHash +
      " instances=" + instanceCount +
      " edges=" + graph.length,
  );

  console.log(
    "[searcher/live] SQL baseline generation=" +
      baselineSummary.generation +
      " cutoff=" + baselineSummary.cutoffNumber +
      " instances=" + baselineSummary.activeInstanceCount +
      " producer baseline freeze (scan from " +
      baselineSummary.observationScanFrom + ")",
  );
  const knownPoolAddrs = new Set(allPoolMap.keys());
  const mempoolIntakeRefresh = new MempoolIntakeRefreshSignal();

  let processedHints = 0;
  let busy = false;
  const backrunStatePublisher = new BufferedBlockScanBackrunStatePublisher(
    blockScanBackrunState,
    () => busy,
  );
  const seen = new Set<string>();
  const counters = createStageCounters();
  const victimSource = new VictimSourceTracker(config.victimSourceFilter);
  const pendingVictimOutcomes: PendingVictimOutcome[] = [];
  const recentWarmPools = new RecentWarmTracker(
    Number(process.env.SEARCHER_WARM_RECENT_TTL_BLOCKS ?? "12"),
  );
  const pinnedWarmTargets = new Set<string>(); // No manual pins in the SQL topology.

  // The between-block warmer uses actually observed routes.
  // If a new block arrives while a hint is in flight, remember the latest block
  // and warm it as soon as the hint finishes instead of dropping the warm event.
  const warmRecentK = Number(
    process.env.SEARCHER_WARM_RECENT_K ??
      process.env.SEARCHER_WARM_TOP_K ??
      String(Math.min(config.stateRecentK, 1)),
  );
  const warmIdleDelayMs = Number(process.env.SEARCHER_WARM_IDLE_DELAY_MS ?? "1000");
  console.log(
    `[searcher/live] warm recentK=${warmRecentK} ` +
      `recentTtlBlocks=${recentWarmPools.ttl} idleDelayMs=${warmIdleDelayMs}`,
  );
  let warming = false;
  let pendingWarmBlock: number | null = null;
  let pendingWarmReason: "block" | "after-hint" = "block";
  let warmTimer: NodeJS.Timeout | null = null;
  const cancelScheduledWarm = (): void => {
    if (!warmTimer) return;
    clearTimeout(warmTimer);
    warmTimer = null;
  };
  const runWarm = (blockNumber: number, reason: "block" | "after-hint"): void => {
    if (shuttingDown || blockScanRuntimeAbort.signal.aborted) return;
    if (!liveBackend.warmHotPools || warming) {
      pendingWarmBlock = blockNumber;
      pendingWarmReason = reason;
      return;
    }
    const hops = recentWarmPools.top(warmRecentK, blockNumber, pinnedWarmTargets);
    if (hops.length === 0) return;
    warming = true;
    pendingWarmBlock = null;
    console.log(
      `[searcher/live] warm block=${blockNumber} reason=${reason} ` +
        `recent=${hops.length}/${warmRecentK}`,
    );
    void liveBackend
      .warmHotPools(blockNumber, hops)
      .catch((err) =>
        console.log(`[searcher/live] warm error: ${err instanceof Error ? err.message : String(err)}`),
      )
      .finally(() => {
        warming = false;
        if (!busy && pendingWarmBlock !== null) {
          const nextBlock = pendingWarmBlock;
          const nextReason = pendingWarmReason;
          pendingWarmBlock = null;
          scheduleWarm(nextBlock, nextReason);
        }
      });
  };
  const scheduleWarm = (blockNumber: number, reason: "block" | "after-hint"): void => {
    if (shuttingDown || blockScanRuntimeAbort.signal.aborted) return;
    pendingWarmBlock = blockNumber;
    pendingWarmReason = reason;
    if (busy || warming || warmTimer) return;
    warmTimer = setTimeout(() => {
      warmTimer = null;
      if (busy || warming || pendingWarmBlock === null) return;
      const nextBlock = pendingWarmBlock;
      const nextReason = pendingWarmReason;
      pendingWarmBlock = null;
      runWarm(nextBlock, nextReason);
    }, warmIdleDelayMs);
  };
  const flushPendingWarm = (): void => {
    if (shuttingDown || blockScanRuntimeAbort.signal.aborted) return;
    if (busy || pendingWarmBlock === null || warming) return;
    const blockNumber = pendingWarmBlock;
    const reason = pendingWarmReason;
    pendingWarmBlock = null;
    scheduleWarm(blockNumber, reason);
  };
  const wsHeadPrimary = enableBlockScan && !blindProductionAudit && Boolean(config.wsUrl);
  const onWarmBlockHead = (blockNumber: number): void => {
    if (blindProductionAudit || warmRecentK <= 0 || !liveBackend.warmHotPools) return;
    if (busy || warming) {
      pendingWarmBlock = blockNumber;
      pendingWarmReason = "block";
      return;
    }
    scheduleWarm(blockNumber, "block");
  };
  if (
    !blindProductionAudit &&
    warmRecentK > 0 &&
    liveBackend.warmHotPools &&
    !wsHeadPrimary
  ) {
    provider.on("block", onWarmBlockHead);
  }

  const poolRevertEvidenceDir = process.env.SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH
    ? resolve(dirname(process.env.SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH), "pool-revert-evidence")
    : eventContext.path
      ? resolve(dirname(eventContext.path), "pool-revert-evidence")
      : undefined;
  const blockScanPoolRevertAttributor = blockScanPoolRevertFilter
    ? new BlockScanPoolRevertAttributor(blockScanSimRejects, poolRevertEvidenceDir) : undefined;
  console.log(`[searcher/blockscan-pool-revert-filter] ${JSON.stringify({ enabled: blockScanPoolRevertFilter })}`);
  let activeBlindSourceHead: BlindProductionSourceHeadControl | null = null;
  let preparedBlindBase: BlindProductionPrepareControl | null = null;
  let preparedBlindDynamicResetNonce: string | null = null;
  let activeBlindSimulationWork: SourceSimulationWork | undefined;
  let activeHintSimulationWork: SourceSimulationWork | undefined;
  let hintGeneration = 0;
  const frozenProducerTopology = Object.freeze({
    topologyKey: sqlProducer.topologyKey,
    async observeHeader(blockNumber: number, control?: StateCallControl) {
      return blockScanActivityProvider.observeHeader(blockNumber, async () => {
        const readStartedAtMs = Date.now();
        const block = control === undefined
          ? parseBlockScanObservedHeader(await provider.send("eth_getBlockByNumber", [
            ethers.toQuantity(blockNumber), true,
          ]).catch(activityReadFailed), blockNumber, blockScanChainId)
          : await readBlockScanObservedHeader(config.rpcUrl, blockScanChainId, blockNumber, control).catch(activityReadFailed);
        if (control?.signal?.aborted) throw new StateCallAbortedError("source header signal aborted", "signal");
        if (control?.deadlineAtMs !== undefined && Date.now() >= control.deadlineAtMs) {
          throw new StateCallAbortedError("source header deadline aborted", "deadline");
        }
        // Keep the actual observed anchor, before any pricing or fork work.
        // A later RPC rejection alone cannot explain where a source mismatch began.
        console.log(`[searcher/source-header] ${JSON.stringify({
          sourceBlock: block.number,
          sourceBlockHash: block.hash.toLowerCase(),
          parentHash: block.parentHash.toLowerCase(),
          blockTimestamp: block.timestamp,
          observedAtMs: Date.now(),
          ...(process.env.SEARCHER_STATE_LATENCY_DIAGNOSTICS === "1" ? {
            readStartedAtMs, readWallMs: Date.now() - readStartedAtMs,
          } : {}),
        })}`);
        blockScanAmountReference.observeHeader(block);
        const observed: BlockScanObservedHeader = Object.freeze({
          number: block.number,
          hash: block.hash.toLowerCase(),
          parentHash: block.parentHash.toLowerCase(),
          transactionHashes: block.transactionHashes,
          passiveTouchedAddresses: block.passiveTouchedAddresses,
          timestamp: block.timestamp,
          baseFeePerGas: block.baseFeePerGas,
          gasUsed: block.gasUsed,
          gasLimit: block.gasLimit,
        });
        verifiedObservedHeaders.delete(observed.hash);
        verifiedObservedHeaders.set(observed.hash, observed);
        while (verifiedObservedHeaders.size > 16) {
          const oldest = verifiedObservedHeaders.keys().next().value;
          if (oldest === undefined) break;
          verifiedObservedHeaders.delete(oldest);
        }
        latestObservedBlockTimestampSec = observed.timestamp;
        rearmHeadWatchdog(false);
        return observed;
      }, control);
    },
  });
  // Keep one activity provider identity for completed-block memoization.
  // A spent allocation is terminal immediately; temporary throttles are
  // observed once per failed pass by the runtime, after joining its reads.
  const activityReadFailed = (error: unknown): never => {
    const exhausted = isRpcQuotaExhaustedError(error);
    if (exhausted || blindProductionAudit && isRpcThrottleError(error)) {
      console.error("[searcher/blockscan-activity] terminal RPC throttle; stopping runtime");
      onSimulationFatal({ kind: "rpc-throttle", category: exhausted ? "rpc-quota" : "rpc-rate-limit" });
    }
    throw error;
  };
  // Measure the two existing logical reads independently. The provider can
  // batch them together; these durations are not separate physical envelopes.
  const timedActivityRead = async <T>(method: string, block: unknown, read: () => Promise<T>): Promise<T> => {
    if (process.env.SEARCHER_STATE_LATENCY_DIAGNOSTICS !== "1") return read();
    const startedAtMs = Date.now();
    let returned = false;
    try {
      const result = await read();
      returned = true;
      return result;
    } finally {
      try {
        console.log(`[searcher/activity-read-timing] ${JSON.stringify({
          method, block: typeof block === "string" || typeof block === "number" ? block : null,
          startedAtMs, wallMs: Date.now() - startedAtMs, status: returned ? "returned" : "failed",
        })}`);
      } catch { /* Diagnostics never change activity completeness or failure. */ }
    }
  };
  const activityTransport = createBlockScanActivityTransport(config.rpcUrl,
    blockScanRethTransportScheduler === undefined ? undefined : {
      scheduler: blockScanRethTransportScheduler, signal: blockScanRuntimeAbort.signal,
    });
  const blockScanRawActivityProvider: BlockTouchedProvider = {
    getLogs(filter) {
      blockScanRuntimeAbort.signal.throwIfAborted();
      return timedActivityRead("eth_getLogs", "blockHash" in filter ? filter.blockHash : filter.fromBlock,
        () => activityTransport.getLogs(filter)).catch(activityReadFailed);
    },
    send(method, params) {
      blockScanRuntimeAbort.signal.throwIfAborted();
      return timedActivityRead(method, params[0], () => activityTransport.send(method, params)).catch(activityReadFailed);
    },
  };
  const blockScanActivityProvider = new BlockScanActivityPrefetch(
    blockScanRawActivityProvider, blockScanRuntimeAbort.signal, blockScanActivitySettings.mode,
  );
  // Shadow owns a physical HTTP transport and deadline independent of the live
  // scheduler, activityReadFailed and per-pass drain barriers. A quota failure
  // here is a diagnostic result; it has no authority to abort or dirty live.
  const blockScanShadowTraceReader = enableBlockScan && blockScanActivitySettings.mode === "logs-shadow"
    ? createWorkerBlockScanShadowTraceReader(process.env.SEARCHER_BLOCKSCAN_TRACE_SHADOW_RPC_URL || config.rpcUrl, {
        knownStateKeys: strictRuntimeRoot.pricingIndex().instanceIndexesByStateKey.keys(),
        dependencyAddresses: strictRuntimeRoot.blockTouchedDependencyAddresses(),
      })
    : undefined;
  const blockScanTraceShadow = blockScanShadowTraceReader === undefined ? undefined : new BlockScanTraceShadow({
    chainId: Number(blockScanChainId), rootId: frozenProducerTopology.topologyKey,
    knownStateKeys: strictRuntimeRoot.pricingIndex().instanceIndexesByStateKey.keys(),
    perBlockRefreshStateKeys: strictRuntimeRoot.pricingIndex().perBlockRefreshStateKeys,
    readTrace: blockScanShadowTraceReader,
    classifyTrace: (raw, number, anchor, signal) => resolveShadowTraceProjection(
      raw, number, anchor.hash, strictRuntimeRoot.resolveBlockTouchedStateKeys, signal),
    timeoutMs: blockScanActivitySettings.shadowTimeoutMs,
    maxConcurrent: blockScanActivitySettings.shadowMaxConcurrent,
    onResult: event => console.log(`[searcher/activity-shadow] ${JSON.stringify({
      mode: "logs-shadow", comparison: "refresh-trigger-sets",
      activityCoverage: "logs-only-unverified", traceAffectsPricing: false, ...event,
    })}`),
  });
  const blockScanTouchedReadOptions: BlockTouchedReadOptions = Object.freeze({
    mode: blockScanActivitySettings.mode, shadow: blockScanTraceShadow,
  });
  let traceShadowClosed = false;
  const closeTraceShadow = (): void => {
    if (traceShadowClosed || blockScanTraceShadow === undefined) return;
    traceShadowClosed = true;
    blockScanTraceShadow.close();
    blockScanShadowTraceReader?.close();
    try { console.log(`[searcher/activity-shadow-summary] ${JSON.stringify({
      mode: "logs-shadow", activityCoverage: "logs-only-unverified", traceAffectsPricing: false,
      ...blockScanTraceShadow.snapshot(),
    })}`); } catch { /* Closing diagnostics never delays live shutdown. */ }
  };
  if (blockScanRuntimeAbort.signal.aborted) closeTraceShadow();
  else blockScanRuntimeAbort.signal.addEventListener("abort", closeTraceShadow, { once: true });
  if (blockScanTraceShadow !== undefined) console.log(`[searcher/activity-mode] ${JSON.stringify({
    mode: "logs-shadow", activityCoverage: "logs-only-unverified", traceAffectsPricing: false,
    submission: !config.dryRun && config.blockScanSubmit,
    shadowTimeoutMs: blockScanActivitySettings.shadowTimeoutMs,
    shadowMaxConcurrent: blockScanActivitySettings.shadowMaxConcurrent,
    separateShadowEndpoint: Boolean(process.env.SEARCHER_BLOCKSCAN_TRACE_SHADOW_RPC_URL),
    shadowParsing: "isolated-worker", shadowClassification: "cooperative-batches",
  })}`);
  if (blockScanActivitySettings.mode === "logs") console.log(`[searcher/activity-mode] ${JSON.stringify({
    mode: "logs", activityCoverage: "logs-only-unverified", traceEnabled: false,
    submission: !config.dryRun && config.blockScanSubmit,
  })}`);
  const continuePrices = liveContinuationEnabled(process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED);
  const continuationCatchupSource = startupCatchupSource(process.env.SEARCHER_BLOCKSCAN_STARTUP_CATCHUP_SOURCE);
  const continuationDirectory = process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR;
  const nativePath=process.env.SEARCHER_SQL_NATIVE_RESUME_REVIEW,nativePin=process.env.SEARCHER_SQL_NATIVE_RESUME_REVIEW_SHA256;
  if((nativePath!==undefined||nativePin!==undefined)&&(!nativePath||!nativePin||!continuePrices||!continuationDirectory||
    process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_COMPATIBILITY!==undefined||
    process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_COMPATIBILITY_SHA256!==undefined||!config.dryRun||config.blockScanSubmit))
    throw new Error("native SQL resume requires one exclusive pinned proof and non-submitting dry-run");
  if (continuePrices && !continuationDirectory) throw new Error("live continuation directory is required");
  if (continuationDirectory) {
    if (!enableBlockScan || blindProductionAudit || blockScanNMinusOneFallback || !blockScanCfg || !startupExecutionPreflight) {
      throw new Error("live continuation supports ordinary source-N blockscan only");
    }
    const continuationContext = {
      chainId: String(blockScanChainId), topology: frozenProducerTopology.topologyKey,
      activityMode: blockScanActivitySettings.mode,
      ...executionIdentity, executorCode: ethers.keccak256(finalSimulationExecutorRuntimeCode?.code ??
        await provider.getCode(executionIdentity.executor)), rawExecutionEntry,
      fixedWethInput: blockScanStageSettings.fixedEffectiveWethInput?.toString() ?? null,
      maxInputPathHops: resolveLiveSqlInputPathHops(),
      spreadBps: blockScanCfg.minSpreadBps,
      cascade: resolveEffectiveAmountCascade(process.env.SEARCHER_BLOCKSCAN_EFFECTIVE_AMOUNT_CASCADE_ENABLED),
      sqlInputFingerprint: sqlProducer.fingerprint,
    };
    const identity = liveContinuationIdentity(continuationContext);
    const native=nativePath?reviewedNativeSqlResume({manifest:nativePath,releasePin:nativePin!,directory:continuationDirectory,
      sqlInputSha256:process.env.SEARCHER_SQL_LIVE_INPUT_SHA256,dryOnly:config.dryRun&&!config.blockScanSubmit,context:continuationContext}):undefined;
    // A continuation can restore only this SQL topology, never a legacy Ready journal.
    const store = new LivePricingContinuationStore(continuationDirectory, identity, native?.producerIdentities);
    if (!continuePrices) {
      const archived = await store.beginFreshRound();
      console.log(`[searcher/live-continuation] ${JSON.stringify({
        phase: "new-logical-round", previousCheckpointArchived: archived,
      })}`);
    }
    const restored = continuePrices ? await store.read() : null;
    native?.checkRead(store,restored);
    if (continuePrices && !restored) throw new Error('no matching continuation for these SQL tables');
    const view = (at: {generation:number; sourceBlock:number; sourceBlockHash:string}) => graphViewCoordinator.build({
      id: "live-continuation", edges: graph, topologyKey: frozenProducerTopology.topologyKey,
      generation: at.generation, sourceBlock: at.sourceBlock, sourceBlockHash: at.sourceBlockHash,
    });
    let writerRestored = false;
    if (restored) {
      await validateLiveContinuationAnchors(restored, blockScanAmountReference,
        number => frozenProducerTopology.observeHeader(number));
      const restoredVerifiedQuotedIds = new Set<string>();
      const restoreOutcome = await priceRuntime.currentRuntimeCoordinator.restoreHistoricalBaseline(restored.pricing, {
        graph: view(restored.pricing.pricing), rawGraph: view(restored.pricing.raw), weth: ADDR.WETH,
        ...(native ? {
          reconcileReady: {
            force: native.changedSelectors.size > 0,
            entryTokens: flashEntryTokens,
            ownsPaidVariant: (edge, variant) => strictRuntimeRoot.ownsSqlMarketVariant(edge, variant),
          },
        } : {}),
        onVerifiedEffectiveRestore:(table,restoredGraph)=>{
          syncRadarQuotedEdges(table.rows);
          if(store.ownsAnchoredEffectiveTable(restored,table)){
            bindVerifiedSqlNativePoolRestore(table,restoredGraph.edges,{number:restoredGraph.sourceBlock,
              hash:restoredGraph.sourceBlockHash,generation:restoredGraph.generation},
            (edge,variant)=>strictRuntimeRoot.ownsSqlMarketVariant(edge,variant),
            (edgeId,row)=>{
              restoredVerifiedQuotedIds.add(edgeId);
              const v=row.executionVerification?.variantId;
              if(v&&v.startsWith("sql-source-template:v1:")){
                defaultProgramBindingStore.bind(edgeId,`parameters:${v.slice("sql-source-template:v1:".length)}`);
              }
            });
          }
        },
        control: { signal: blockScanRuntimeAbort.signal, deadlineAtMs: Date.now() + blockScanStartupWarmBudgetMs },
      });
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
          pendingFreshStartupDirections = restoreOutcome.unboundEdgeIds;
        }
        console.log(`[searcher/live-continuation] ${JSON.stringify({
          phase: "ready-reconciled",
          selectors: [...(native?.changedSelectors ?? [])].sort(),
          retainedBoundDirections: restoreOutcome.retainedBoundEdgeIds.size,
          unboundFreshDirections: restoreOutcome.unboundEdgeIds.size,
          removedSimRejectPools: aux.removedSimRejectPools,
        })}`);
      } else {
        startupExecutionPreflight.restoreContinuation(restored.startup);
        blockScanSimRejects.restoreContinuation(restored.simRejects, graph);
      }
      startupExecutionPreflight.defer(true);
      restoredContinuation = true;
      writerRestored = !restoreOutcome.readyReconciled;
      if (native && native.producerIdentities.length >= 2) {
        if (!config.dryRun || config.blockScanSubmit || (native.currentWriterTailVerified?
            native.producerIdentity!==identity:native.producerIdentities.includes(identity)) ||
            restored.identity !== native.producerIdentities[0] || !store.restoredNativePointerSha256()) {
          throw new Error("mixed native restore lacks a distinct source-bound dry-run consumer");
        }
        // Only public identity inputs, explicitly listed to avoid logging future
        // configuration additions. All writer IDs come from this actual SQL materialization.
        const c = continuationContext;
        const publicContext = {chainId:c.chainId,topology:c.topology,activityMode:c.activityMode,
          executor:c.executor,transactionOrigin:c.transactionOrigin,executorCode:c.executorCode,rawExecutionEntry:c.rawExecutionEntry,
          fixedWethInput:c.fixedWethInput,maxInputPathHops:c.maxInputPathHops,spreadBps:c.spreadBps,cascade:c.cascade,sqlInputFingerprint:c.sqlInputFingerprint};
        console.log(`[searcher/live-continuation] ${JSON.stringify({
          phase:"native-binding-verified",dry:true,trading:false,sqlInputSha256:process.env.SEARCHER_SQL_LIVE_INPUT_SHA256,
          proofSha256:nativePin, pointerSha256:store.restoredNativePointerSha256(), source:restored.pricing.pricing.effectiveMids!.source,
          archivedProducers:native.producerIdentities,consumerIdentity:identity,context:publicContext,
        })}`);
      }
      console.log(`[searcher/live-continuation] ${JSON.stringify({
        phase: "restored", sourceBlock: restored.pricing.pricing.sourceBlock,
        sourceBlockHash: restored.pricing.pricing.sourceBlockHash, observations: restored.startup.rows.length,
        readyReconciled: restoreOutcome.readyReconciled,
        trading: false, identity,
      })}`);
      if (restoreOutcome.readyReconciled) {
        const archived = await store.beginFreshRound();
        blockScanAmountReference.startContinuationTracking();
        console.log(`[searcher/live-continuation] ${JSON.stringify({
          phase: "ready-reconciled-baseline-rotation",
          previousCheckpointArchived: archived,
        })}`);
      }
    } else {
      console.log(`[searcher/live-continuation] ${JSON.stringify({
        phase: continuePrices ? "no-checkpoint-cold-start" : "disabled-cold-start", identity,
      })}`);
    }
    continuationWriter = new LivePricingContinuationWriter({ store,
      coordinator: priceRuntime.currentRuntimeCoordinator, amounts: blockScanAmountReference,
      startup: startupExecutionPreflight, simRejects: blockScanSimRejects, restored: writerRestored,
      onEvent: event => console.log(`[searcher/live-continuation] ${JSON.stringify(event)}`) });
  }
  // Both startup readers feed this same production activity/pricing contract.
  // SQL covers only the indexed prefix; the existing RPC reader covers its tail.
  const readContinuationHeader = async (number: number, range: ActivityRangeControl) => {
    if (!Number.isSafeInteger(number) || number < 0 ||
        range.deadlineAtMs !== undefined && !Number.isFinite(range.deadlineAtMs)) {
      throw new Error("invalid continuation header request");
    }
    const check = () => {
      if (range.signal?.aborted) throw new StateCallAbortedError("source header signal aborted", "signal");
      if (range.deadlineAtMs !== undefined && Date.now() >= range.deadlineAtMs) {
        throw new StateCallAbortedError("source header deadline aborted", "deadline");
      }
    };
    check();
    // Headers use the same light queue and physical retry/permit authority as
    // historical logs. Preserve full transactions for consensus activity proof.
    const raw = await timedActivityRead("eth_getBlockByNumber", number, () =>
      activityTransport.sendWithControl("eth_getBlockByNumber", [ethers.toQuantity(number), true], range)
    ).catch(activityReadFailed);
    check();
    return parseBlockScanObservedHeader(raw, number, blockScanChainId);
  };
  const requireStartupCoverage = <T extends { readonly passiveTouchedAddresses?: readonly string[] }>(header: T): T => {
    if (header.passiveTouchedAddresses === undefined) throw new Error("startup catchup lacks complete consensus activity coverage");
    return header;
  };
  const readStartupHeader = async (number: number, range: ActivityRangeControl) =>
    requireStartupCoverage(await readContinuationHeader(number, range));
  const readTouchedWithCoverage = (blockNumber: number,
    header: Parameters<BlockScanRuntimeLoopDependencies["readBlockSwapTouched"]>[1],
    range: ActivityRangeControl | undefined, requireCoverage: boolean) => {
    if (requireCoverage) {
      if (!header?.transactionHashes) throw new Error("startup catchup lacks canonical activity anchor");
      requireStartupCoverage(header);
    }
    return blockScanActivityProvider.withBlockActivity(header?.hash, () => readBlockTouchedStateKeys(
      blockScanActivityProvider, blockNumber, ADDR.UNISWAP_V4_POOL_MANAGER,
      header?.transactionHashes === undefined ? undefined : {
        hash: header.hash, parentHash: header.parentHash, transactionHashes: header.transactionHashes,
        passiveTouchedAddresses: header.passiveTouchedAddresses,
      },
      range === undefined ? undefined : { ...range, readHeader: number => requireCoverage
        ? readStartupHeader(number, range) : readContinuationHeader(number, range) },
      strictRuntimeRoot.resolveBlockTouchedStateKeys,
      blockScanTouchedReadOptions,
    ), range);
  };
  const readRuntimeTouched: BlockScanRuntimeLoopDependencies["readBlockSwapTouched"] = (number, header, range) =>
    readTouchedWithCoverage(number, header, range, false);
  const readStartupTouched: BlockScanRuntimeLoopDependencies["readBlockSwapTouched"] = (number, header, range) =>
    readTouchedWithCoverage(number, header, range, true);
  // One frozen runtime/resolver owns the retained verified prefix across passes.
  // Price publication still waits for the complete canonical activity union.
  const startupActivityCollector = new StartupActivityCollector<NonNullable<Parameters<
    BlockScanRuntimeLoopDependencies["readBlockSwapTouched"]
  >[1]>>({
    readHeader: readStartupHeader, readRange: readStartupTouched,
  });
  let radarBlockCounter = 0;
  const blockScanRuntimeLoop = new BlockScanRuntimeLoop({
    enabled: enableBlockScan,
    onHotPassActiveChange: active => continuationWriter?.setHotPassActive(active),
    onPassSettled: () => continuationWriter?.capture(),
    readReorgActivity: async (number, header, range) => {
      if (header.number !== number || header.transactionHashes === undefined) throw new Error("reorg recovery lacks target activity anchor");
      const target = requireStartupCoverage({ ...header, transactionHashes: header.transactionHashes });
      return collectReorgActivity({ previousSource: range.previousSource, target,
        signal: range.signal, deadlineAtMs: range.deadlineAtMs!,
        readCanonicalHeader: n => readStartupHeader(n, range),
        readHeaderByHash: async hash => requireStartupCoverage(await readBlockScanObservedHeader(
          config.rpcUrl, blockScanChainId, hash, range).catch(activityReadFailed)),
        readTouched: (n, anchor, control) => blockScanActivityProvider.withBlockActivity(anchor.hash,
          () => readRetainedBlockTouchedStateKeys(blockScanActivityProvider, n, ADDR.UNISWAP_V4_POOL_MANAGER,
            anchor, strictRuntimeRoot.resolveBlockTouchedStateKeys, control, blockScanTouchedReadOptions), control),
      });
    },
    ...(restoredContinuation ? { liveContinuation: {
      async readInitialTouched(number, header, range) {
        const target = header;
        const readRpcUnion = (previousSource: ActivityRangeControl["previousSource"]) => startupActivityCollector.collect({
          target, range: { ...range, previousSource },
        });
        if (continuationCatchupSource === "rpc") return readRpcUnion(range.previousSource);
        if (blockScanChainId !== 1n) throw new Error("BigQuery activity dataset is Ethereum-only; select RPC catchup for this chain");
        const authMode = process.env.SEARCHER_BLOCKSCAN_CATCHUP_BIGQUERY_AUTH ?? "metadata";
        if (authMode !== "metadata" && authMode !== "gcloud" && authMode !== "token-file") throw new Error("invalid BigQuery catchup authentication mode");
        const queryConfig: BigQueryActivityConfig = {
          project: process.env.SEARCHER_BLOCKSCAN_CATCHUP_BIGQUERY_PROJECT,
          location: process.env.SEARCHER_BLOCKSCAN_CATCHUP_BIGQUERY_LOCATION,
          gcloudConfiguration: process.env.SEARCHER_BLOCKSCAN_CATCHUP_BIGQUERY_GCLOUD_CONFIGURATION,
          tokenFile: process.env.SEARCHER_BLOCKSCAN_CATCHUP_BIGQUERY_TOKEN_FILE,
          maximumBytesBilled: process.env.SEARCHER_BLOCKSCAN_CATCHUP_BIGQUERY_MAX_BYTES,
          authMode,
        };
        const last = await readStartupHeader(number, range);
        if (last.hash !== header.hash || last.passiveTouchedAddresses === undefined) {
          throw new Error("BigQuery catchup target lacks canonical activity coverage");
        }
        return collectIndexedStartupActivity({ target: last, range,
          readHeader: n => readStartupHeader(n, range), readRange: readStartupTouched,
          readCutoff: (first, end) => getBigQueryActivityCutoff({
            fromNumber: first.number, toNumber: end.number, startTimestamp: first.timestamp,
            endTimestamp: end.timestamp, signal: range.signal, deadlineAtMs: range.deadlineAtMs!, config: queryConfig }),
          readIndexed: (first, indexedTarget) => readBigQueryTouchedRange({
            previousSource: range.previousSource, targetNumber: indexedTarget.number, target: indexedTarget,
            readHeader: n => readStartupHeader(n, range), startTimestamp: first.timestamp,
            endTimestamp: indexedTarget.timestamp, poolManager: ADDR.UNISWAP_V4_POOL_MANAGER,
            resolver: strictRuntimeRoot.resolveBlockTouchedStateKeys,
            signal: range.signal, deadlineAtMs: range.deadlineAtMs!, config: queryConfig }),
          onCoverage: sqlThrough => console.log(`[searcher/live-continuation] ${JSON.stringify({ phase: "startup-activity-coverage",
            source: "bigquery", from: range.previousSource.number, sqlThrough,
            rpcTailFrom: sqlThrough, target: number, pricingPasses: 1, trading: false })}`),
        });
      },
      async revalidateStartup(pricing: import("./blockscan-state-coordinator.js").BlockScanStateSnapshot,
        control: import("./adapter-work-intent.js").AdapterWorkControl) {
        const effective = pricing.effectiveMids!;
        const backend = new PinnedRethQuoteBackend(config.rpcUrl, effective.source.hash, {
          ...control, maxBatchSize: 64, maxConcurrentBatches: 8, transportLane: "producer-bulk",
          retryRpcThrottle: true, allowSingleCallFallback: false, transportScheduler: blockScanRethTransportScheduler,
        });
        const strictQuotes = createEffectiveQuoteSessions(requiredEdgeIds => strictSessionFor({
          purpose: "startup-price", source: effective.source, control,
          fundingAssets: [], requiredEdgeIds, exactCallBackend: backend,
        }));
        const sessions=startupPriceSessions({strict:strictQuotes,trials:sqlProducer.trials,source:effective.source,executor:executionIdentity.executor});
        console.log(`[searcher/live-continuation] ${JSON.stringify({
          phase: "revalidating-startup", sourceBlock: pricing.sourceBlock, trading: false,
        })}`);
        startupExecutionPreflight!.defer(false);
        try {
          await startupExecutionPreflight!.run({ effective, edges: pricing.graph.edges, control,
            prepareQuote: sessions.prepareQuote, sessionFor: sessions.sessionFor });
        } finally {
          // Ordinary per-head pricing must not start another preflight while
          // a failed/interrupted resume is still catching up.
          startupExecutionPreflight!.defer(true);
          await backend.closeAndDrain();
        }
      },
    } } : {}),
    blockScanConfig: blockScanCfg,
    executionWorkers: blockScanExecutionWorkers,
    finalSimulationWorkers: blockScanFinalSimulationWorkers,
    amountSelectorFactory: createBlockScanLiveAmountSelectorFactory({
      executor: executionIdentity.executor, quoteConcurrency: blockScanSolverSearch.quoteConcurrency,
      singleFunding: blockScanStageSettings.singleFunding,
      simRejects: blockScanSimRejects,
      poolRevertAttributor: blockScanPoolRevertAttributor,
      record: logBlockScanAmountEvent,
    }),
    directFinalSimulation: enableBlockScan && blockScanFinalSimulationMethod === "eth_simulateV1"
      ? Object.assign(new EthSimulateV1Simulator(config.rpcUrl, executionIdentity.executor, executionIdentity.transactionOrigin,
          finalSimulationExecutorRuntimeCode, rawExecutionEntry, chainDiagnosticCode,
          { solverBatchProbe: process.env.SEARCHER_SOLVER_BATCH_PROBE !== "0" }),
          { concurrency: blockScanFinalSimulationConcurrency })
      : undefined,
    rpcUrl: config.rpcUrl,
    strictSession: strictSessionFor,
    sourceSimulationFactory,
    rpcThrottleObservation: blindProductionAudit ? undefined : rpcThrottleObservation,
    rethTransportScheduler: blockScanRethTransportScheduler,
    runtimeAbort: blockScanRuntimeAbort,
    sharedPlanner: planner,
    backrunStatePublisher,
    routeTelemetry: blockScanRouteTelemetry,
    ...(solverInputRecorder === undefined ? {} : {
      recordSolvedInput(input: Parameters<NonNullable<BlockScanRuntimeLoopDependencies["recordSolvedInput"]>>[0]) {
        try {
          const executionInput = buildEthSimulateV1ExecutionInput({
            source: input.source, header: input.header,
            executor: executionIdentity.executor, owner: executionIdentity.transactionOrigin,
            profitToken: input.resolved.profitToken, scriptHex: input.scriptHex,
            ...(rawExecutionEntry && canUseRawExecuteCalldata(ethers.getBytes(input.scriptHex))
              ? { executionEntry: "raw" as const } : {}),
            ...(finalSimulationExecutorRuntimeCode === undefined ? {} : { executorRuntimeCode: finalSimulationExecutorRuntimeCode }),
          });
          const receipt = solverInputRecorder.record({
            source: input.source,
            opportunityId: makeBlockScanOpportunityId({
              sourceBlock: input.source.number, cycleId: input.opportunity.cycleId,
              startToken: input.opportunity.flashToken,
              seedPools: input.opportunity.seedEdges.map(edge => edge.target),
            }),
            route: blockScanRouteLocator(input.opportunity),
            solverIndex: input.solverIndex, candidateIndex: input.candidateIndex,
            flashAmount: input.resolved.flashAmount, quoteProfit: input.resolved.netProfit,
            profitToken: input.resolved.profitToken, templateName: input.resolved.templateName,
            executionInput,
          });
          if (receipt.sequence === 1) console.log(`[searcher/solver-inputs] first complete input saved source=${input.source.number}`);
        } catch {
          // An opted-in diagnostic run must not silently lose replay inputs.
          // Use the existing shutdown/drain path, not a simulation-fatal label.
          console.error("[searcher/solver-inputs] fatal recording failed; stopping observation");
          const failure = new Error("private solver execution input recording failed");
          requestRuntimeStop.fail(failure);
          throw failure;
        }
      },
    }),
    frozenTopology: frozenProducerTopology,
    directStateFundingHolders: sqlProducer.directStateFundingHolders,
    blind: {
      enabled: blindProductionAudit,
      activeSource: () => activeBlindSourceHead,
      preparedBase: () => preparedBlindBase,
      preparedArtifacts: () => preparedBlindArtifacts,
      dynamicResetNonce: () => preparedBlindDynamicResetNonce,
    },
    exactRefineHardBudgetMs: blockScanExactRefineHardBudgetMs,
    exactRefineEnabled: blockScanExactRefineEnabled,
    largeGraphEdgeThreshold: blockScanLargeGraphEdgeThreshold,
    largeGraphPassBudgetMs: blockScanLargeGraphPassBudgetMs,
    passBudgetMs: blockScanPassBudgetMs,
    startupWarmEnabled: enableBlockScan && !blindProductionAudit,
    startupWarmBudgetMs: blockScanStartupWarmBudgetMs,
    startupWarmCache: !blindProductionAudit && enableBlockScan && process.env.SEARCHER_BLOCKSCAN_STARTUP_CACHE_DIR
      ? new BlockScanStartupCache(process.env.SEARCHER_BLOCKSCAN_STARTUP_CACHE_DIR,
        startupCacheNamespace([1, Number(blockScanChainId), frozenProducerTopology.topologyKey,
          executionIdentity.executor, executionIdentity.transactionOrigin,
          blockScanStageSettings.fixedEffectiveWethInput?.toString() ?? null,
          process.env.SEARCHER_BLOCKSCAN_STARTUP_CACHE_NAMESPACE ?? null, sqlProducer.fingerprint]))
      : undefined,
    nMinusOneFallbackEnabled: blockScanNMinusOneFallback,
    nMinusOneStateBudgetMs: blockScanNMinusOneStateBudgetMs,
    nMinusOneFamilySettleBudgetMs: blockScanNMinusOneFamilySettleMs,
    nMinusOneMaxGraphLagBlocks: blockScanNMinusOneMaxGraphLagBlocks,
    hotPricingFamilyBudgetMs: blockScanHotPricingFamilyBudgetMs,
    runtimePublicationReserveMs: blockScanRuntimePublicationReserveMs,
    refineCandidates: blockScanRefineCandidates,
    solveReserveMs: blockScanSolveReserveMs,
    solverGridHalfWidth: blockScanSolverSearch.gridHalfWidth,
    solverAmountGrid: blockScanSolverSearch.amountGrid,
    solverQuoteToleranceRawUnits: blockScanSolverSearch.quoteToleranceRawUnits,
    amountReference: blockScanAmountReference,
    solverGssMaxTries: blockScanSolverSearch.gssMaxTries,
    solverFinalSimTopN: resolveBlockScanSolverFinalSimTopN(process.env),
    solverParallelCoarseGrid: resolveBlockScanSolverParallelCoarse(process.env),
    profitMode: config.blockScanProfitMode,
    profitHaircutBps: config.profitHaircutBps,
    bribePaymentMode: config.bribePaymentMode,
    solverQuoteConcurrency: blockScanSolverSearch.quoteConcurrency,
    exactConcurrency: blockScanExactConcurrency,
    exactProbeTimeoutMs: blockScanExactProbeTimeoutMs,
    exactRpcBatchSize: blockScanExactRpcBatchSize,
    exactRpcBatchConcurrency: blockScanExactRpcBatchConcurrency,
    executorAddress: config.botvmAddress,
    // One refresh set: log identities retain singleton poolIds while the
    // call trace adds contracts reached through top-level or internal calls.
    readBlockSwapTouched: readRuntimeTouched,
    reportPhysicalTouches({base,target,mode,rawKeys}){
      const journal=strictRuntimeRoot.resolveBlockTouchedStateKeys.poolTouchCounts?.();
      if(!journal)return;
      const summary=mode==="reorg"?{coverage:"unavailable",reason:"two_branches"}:
        mode==="initial"&&continuationCatchupSource!=="rpc"?{coverage:"unavailable",reason:"indexed_activity"}:
        journal.summary(base,target,blockScanActivitySettings.mode);
      console.log(`[searcher/sql-pool-touch-counts] ${JSON.stringify({previousSource:base,source:target,scope:mode,
        activityMode:blockScanActivitySettings.mode,rawTouchedStateKeys:rawKeys,...summary})}`);
      try {
        const radar = strictRuntimeRoot.resolveBlockTouchedStateKeys.unadaptedActivityRadar?.();
        if (radar) {
          const includeTopLists = mode === "initial" || (radarBlockCounter++ % 10 === 0);
          console.log(`[searcher/unadapted-activity-radar] ${JSON.stringify(radar.summary(base, target, blockScanActivitySettings.mode, includeTopLists))}`);
          if (process.env.SEARCHER_UNADAPTED_RADAR_TX_ENRICH === "1" && includeTopLists && !blindProductionAudit && !shuttingDown && !blockScanRuntimeAbort.signal.aborted) {
            const cands = radar.pendingTxEnrichmentCandidates(2);
            if (cands.length > 0) {
              void Promise.allSettled(cands.map(async ({ contract, txHash }) => {
                const tx = await provider.getTransaction(txHash);
                if (tx?.to && tx.data && tx.data.length >= 10) {
                  radar.recordOuterCall(contract, { to: tx.to.toLowerCase(), selector: tx.data.slice(0, 10).toLowerCase() });
                }
              })).catch(() => {});
            }
          }
        }
      } catch { /* Diagnostic only. */ }
    },
    currentHeadEvidenceFamilyForEdge(edgeAdapterId) {
      return PRODUCTION_STRICT_FAMILY_DECLARATIONS
        .currentHeadEvidenceFamilyForEdge(
        edgeAdapterId,
      );
    },
    currentHeadEvidenceScopeKeyForEdge(edge) {
      return PRODUCTION_STRICT_FAMILY_DECLARATIONS
        .currentHeadEvidenceScopeKeyForEdge(
          edge,
        );
    },
    currentHeadEvidenceScopeKeys(evidence) {
      return PRODUCTION_STRICT_FAMILY_DECLARATIONS
        .currentHeadEvidenceScopeKeys(
          evidence,
        );
    },
    isCurrentHeadEvidenceFamily(familyId) {
      return PRODUCTION_STRICT_FAMILY_DECLARATIONS
        .isCurrentHeadEvidenceFamily(
          familyId,
        );
    },
    isShuttingDown: () => shuttingDown,
    blockScanGraph: () => blockScanGraph,
    blockScanPlanner: () => blockScanPlanner,
    currentRuntimeCoordinator: () => currentRuntimeCoordinator,
    flashTokens: () => flashTokens,
    buildGraphView(input) {
      return graphViewCoordinator.build({
        id: input.id,
        topologyKey: input.topologyKey,
        generation: input.generation,
        sourceBlock: input.sourceBlock,
        sourceBlockHash: input.sourceBlockHash,
        edges: input.edges,
      });
    },
    readBlockHash,
    formatRouteKey: formatBlockScanRouteKey,
    formatRing: formatBlockScanRing,
    isRouteSimRejected: (opp) => blockScanSimRejects.has(blockScanRouteId(opp.seedEdges)) ||
      opp.seedEdges.some(edge => blockScanSimRejects.hasPool(edge)),
    isPoolSimRejected: (edge: TokenEdge) => blockScanSimRejects.hasPool(edge),
    submitAtomic(input) {
      return maybeSubmitBlockScanAtomic({
        ...input,
        config,
        provider,
        bundleRouter,
        submissionCoordinator,
        simRejects: blockScanSimRejects,
        poolRevertAttributor: blockScanPoolRevertAttributor,
        onSuccessfulSimulation: (sample) => blockScanAmountReference.recordSimulation(sample),
        strategyVersions: {
          strategy_view_version: intake.version,
          blockscan_view_hash: intake.version,
        },
        collectBlindAudit: blindProductionAudit,
      });
    },
  });

  let stateUpdating = false;
  let pendingStateUpdateBlock: number | null = null;
  const runStateUpdate = (blockNumber: number, reason: "block" | "pending"): void => {
    if (shuttingDown || blockScanRuntimeAbort.signal.aborted) return;
    if (stateUpdating) {
      pendingStateUpdateBlock = blockNumber;
      return;
    }
    const recent = recentWarmPools.top(config.stateRecentK, blockNumber, pinnedWarmTargets);
    const hops = recent.slice(0, config.stateWatchMaxPools);
    if (hops.length === 0) return;
    stateUpdating = true;
    pendingStateUpdateBlock = null;
    console.log(
      `[searcher/live] state update block=${blockNumber} reason=${reason} ` +
        `recent=${recent.length}/${config.stateRecentK} ` +
        `watched=${hops.length}`,
    );
    void poolStateUpdater.update(blockNumber, hops)
      .catch((err) =>
        console.log(`[searcher/live] state update error: ${err instanceof Error ? err.message : String(err)}`),
      )
      .finally(() => {
        stateUpdating = false;
        if (pendingStateUpdateBlock !== null) {
          const next = pendingStateUpdateBlock;
          pendingStateUpdateBlock = null;
          runStateUpdate(next, "pending");
        }
      });
  };

  const {
    rpcUrl: _blindRpcUrl,
    wsUrl: _blindWsUrl,
    mevShareSseUrl: _blindMevShareSseUrl,
    wallet: blindWallet,
    liveFixtureDir: _blindLiveFixtureDir,
    ...blindPublicConfig
  } = config;
  const blindEffectiveConfig = normalizeBlindArtifactValue({
    config: blindPublicConfig,
    executorAddress: blindWallet.address.toLowerCase(),
    forkBotVmInstallation: blindForkBotVmReceipt,
    fundingTokenUniverse: fundingTokenUniverseBinding,
    sqlInputFingerprint: sqlProducer.fingerprint,
    runtimeEnvironment: blindProductionAudit
      ? blindResolvedRuntimeEnvironment(process.env)
      : { values: {}, redactedBindings: [] },
    blockScan: {
      core: blockScanCfg,
      largeGraphEdgeThreshold: blockScanLargeGraphEdgeThreshold,
      largeGraphPassBudgetMs: blockScanLargeGraphPassBudgetMs,
      exactConcurrency: blockScanExactConcurrency,
      exactProbeTimeoutMs: blockScanExactProbeTimeoutMs,
      exactRpcBatchSize: blockScanExactRpcBatchSize,
      exactRpcBatchConcurrency: blockScanExactRpcBatchConcurrency,
      exactRefineEnabled: blockScanExactRefineEnabled,
      passBudgetMs: blockScanPassBudgetMs,
      refineCandidates: blockScanRefineCandidates,
      solveConcurrency: blockScanSolveConcurrency,
      solveReserveMs: blockScanSolveReserveMs,
      solverQuoteConcurrency: blockScanSolverSearch.quoteConcurrency,
      solverGridHalfWidth: blockScanSolverSearch.gridHalfWidth,
      solverGssMaxTries: blockScanSolverSearch.gssMaxTries,
      solverQuoteToleranceRawUnits: blockScanSolverSearch.quoteToleranceRawUnits.toString(),
      nMinusOneFallback: blockScanNMinusOneFallback,
      nMinusOneStateBudgetMs: blockScanNMinusOneStateBudgetMs,
      nMinusOneMaxGraphLagBlocks: blockScanNMinusOneMaxGraphLagBlocks,
    },
  }) as Readonly<Record<string, unknown>>;
  const blindStaticArtifacts = blindProductionAudit
    ? createBlindProductionStaticArtifacts({
        effectiveConfig: blindEffectiveConfig,
        pools: intake.pools,
        sqlInputFingerprint: sqlProducer.fingerprint,
        strategyViewVersion: intake.version,
        families: PRODUCTION_STRICT_FAMILY_DECLARATIONS.routeFamilies,
      })
    : null;

  let blindSessionBase:
    | { readonly anchor: BlindProductionPrepareControl["base"] }
    | null = null;
  let preparedBlindArtifacts: PreparedBlindProductionArtifacts | null = null;

  const assertBlindBackendAnchor = async (
    expected: BlindProductionPrepareControl["base"],
  ): Promise<void> => {
    const actual = await readLatestBlockAnchor(provider);
    if (
      actual.number !== expected.number ||
      actual.hash.toLowerCase() !== expected.hash.toLowerCase() ||
      actual.stateRoot.toLowerCase() !== expected.stateRoot.toLowerCase()
    ) {
      throw new Error(
        `blind backend anchor mismatch expected=${expected.number}:${expected.hash} ` +
          `actual=${actual.number}:${actual.hash}`,
      );
    }
  };

  const prepareBlindProductionAttempt = async (
    control: BlindProductionPrepareControl,
  ): Promise<void> => {
    const staticArtifacts = blindStaticArtifacts;
    if (!staticArtifacts) {
      throw new Error("blind production artifacts requested outside audit mode");
    }
    if (activeBlindSourceHead || preparedBlindBase) {
      throw new Error("blind production attempt overlaps an active/prepared attempt");
    }
    await assertBlindBackendAnchor(control.base);
    if (!blindSessionBase) {
      blindSessionBase = {
        anchor: { ...control.base },
      };
    } else {
      if (
        blindSessionBase.anchor.number !== control.base.number ||
        blindSessionBase.anchor.hash.toLowerCase() !==
          control.base.hash.toLowerCase() ||
        blindSessionBase.anchor.stateRoot.toLowerCase() !==
          control.base.stateRoot.toLowerCase()
      ) {
        throw new Error(
          "blind production session cannot reuse runtime state across base anchors",
        );
      }
      blockScanSimRejects.clear();
      startupExecutionPreflight?.reset();
    }
    // A blind attempt may target the same source N/hash as the previous
    // attempt. Clear both dynamic publishers before rebuilding N-1: the
    // coordinator will retain only this attempt's fresh N-1 predecessor, while
    // the backrun bridge must not retain prior source-N live/tick cache state.
    blockScanBackrunState.resetDynamicStateForReplay();
    await currentRuntimeCoordinator!.resetDynamicStateForReplay();
    await Promise.all([
      ...blockScanExecutionWorkers,
      ...blockScanFinalSimulationWorkers,
    ].map(async (worker) => {
      await prepareBlockScanExecutionWorkerFork({
        worker,
        sourceBlock: control.base.number,
        sourceBlockHash: control.base.hash,
        deadlineAtMs: Date.now() + blindPrepareBudgetMs,
        signal: blockScanRuntimeAbort.signal,
        readBlockHash,
      });
    }));
    if (!blockScanGraph) {
      throw new Error("blind production prepare has no block-scan graph");
    }
    const baseGeneration = blockScanRuntimeLoop.nextGeneration();
    const baseGraph = graphViewCoordinator.build({
      id: `blind-base:${hashTokenGraph([...blockScanGraph])}`,
      generation: baseGeneration,
      sourceBlock: control.base.number,
      sourceBlockHash: control.base.hash,
      edges: Object.freeze([...blockScanGraph]),
      topologyKey: frozenProducerTopology.topologyKey,
    });
    const baseGraphArtifact = createBlindProductionArtifact(
      "base-graph-view",
      blindGraphArtifactPayload(baseGraph),
    );
    const basePricingBackend = blindBasePricingRpcUrl === undefined
      ? null
      : new PinnedRethQuoteBackend(
          blindBasePricingRpcUrl,
          control.base.hash,
          {
            signal: blockScanRuntimeAbort.signal,
            deadlineAtMs: Date.now() + blindPrepareBudgetMs,
            maxBatchSize: Math.max(
              1,
              Number(process.env.SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_SIZE ?? "32"),
            ),
            maxConcurrentBatches: blockScanStateRpcConcurrency,
            ...(blindBasePricingCachePath === undefined
              ? {}
              : {
                  persistentEthCallCachePath:
                    blindBasePricingCachePath,
                }),
          },
        );
    const baseSimulationWork = new SourceSimulationWork(sourceSimulationFactory);
    activeBlindSimulationWork = baseSimulationWork;
    const baseDeadlineAtMs = Date.now() + blindPrepareBudgetMs;
    const baseRuntime = await (async () => {
      try {
        return await currentRuntimeCoordinator!.prepare({
          graph: baseGraph,
          simulationTransport: baseSimulationWork.transportFor({ number: baseGraph.sourceBlock,
            hash: baseGraph.sourceBlockHash, generation: baseGraph.generation },
            { signal: blockScanRuntimeAbort.signal, deadlineAtMs: baseDeadlineAtMs }),
          // Blind prewarm funding surface is the solidified universe as well;
          // graph-token expansion re-creates the balanceOf blowout.
          fundingTokens: [...new Set(flashTokens)],
          deadlineAtMs: baseDeadlineAtMs,
          signal: blockScanRuntimeAbort.signal,
          ...(basePricingBackend === null
            ? {}
            : { pricingCallBackend: basePricingBackend }),
        });
      } finally {
        try { await baseSimulationWork.closeAndDrain(); }
        finally {
          activeBlindSimulationWork = undefined;
          await basePricingBackend?.closeAndDrain();
        }
        if (
          basePricingBackend !== null &&
          blindBasePricingCachePath !== undefined
        ) {
          process.stdout.write(
            "BLIND_BASE_PRICING_CACHE=" +
              `${blindProductionCanonicalJson(basePricingBackend.stats())}\n`,
          );
        }
      }
    })();
    if (baseRuntime.status === "incomplete") {
      throw new Error(
        `blind production N-1 prewarm is ${baseRuntime.status}: ` +
          `${baseRuntime.issues[0]?.message ?? "unknown"}`,
      );
    }
    // Keep this attempt's freshly rebuilt N-1 publication as the sole
    // incremental predecessor for source N. The reset at the beginning of the
    // next attempt discards its prior source-N publication before rebuilding
    // N-1, so no attempt can reuse another attempt's N while unchanged keys can
    // still carry forward across the intended N-1 -> N boundary.
    preparedBlindDynamicResetNonce = control.attemptNonce;
    preparedBlindBase = control;
    preparedBlindArtifacts = {
      baseAnchor: Object.freeze({ ...control.base }),
      baseGraph: baseGraphArtifact,
      baseOrderedEdgeIds:
        baseGraph.edges.map(blindCompatibilityCanonicalEdgeId),
      receipts: {
        resolvedConfig:
          blindProductionArtifactReceipt(staticArtifacts.resolvedConfig),
        universe: blindProductionArtifactReceipt(staticArtifacts.universe),
        activeFamilyManifest:
          blindProductionArtifactReceipt(staticArtifacts.activeFamilyManifest),
        baseGraphView: blindProductionArtifactReceipt(baseGraphArtifact),
      },
      documents: {
        resolvedConfig: staticArtifacts.resolvedConfig,
        universe: staticArtifacts.universe,
        activeFamilyManifest: staticArtifacts.activeFamilyManifest,
        baseGraphView: baseGraphArtifact,
      },
    };
    process.stdout.write(
      `${BLIND_PRODUCTION_READY_PREFIX}${blindProductionCanonicalJson({
        type: "ready",
        profile: BLIND_PRODUCTION_RAW_PROFILE,
        attemptNonce: control.attemptNonce,
        base: control.base,
        artifacts: preparedBlindArtifacts.receipts,
        artifactDocuments: preparedBlindArtifacts.documents,
      })}\n`,
    );
  };

  const runBlindProductionSourceHead = async (
    control: BlindProductionSourceHeadControl,
  ): Promise<void> => {
    const prepared = preparedBlindBase;
    if (
      !prepared ||
      activeBlindSourceHead ||
      prepared.attemptNonce !== control.attemptNonce ||
      prepared.base.number + 1 !== control.source.number
    ) {
      throw new Error("blind source head does not match its prepared attempt");
    }
    const sourceHeadSeenAtMs = Date.now();
    const sourceHeadSeenAtMonotonicMs = performance.now();
    await assertBlindBackendAnchor(control.source);
    submissionCoordinator.onBlock(control.source.number);
    activeBlindSourceHead = control;
    try {
      await blockScanRuntimeLoop.runHead(control.source.number, {
        sourceHeadSeenAtMs,
        sourceHeadSeenAtMonotonicMs,
      });
    } finally {
      activeBlindSourceHead = null;
      preparedBlindBase = null;
      preparedBlindDynamicResetNonce = null;
      preparedBlindArtifacts = null;
    }
  };

  if (blindProductionAudit) {
    installBlindProductionControlInput({
      stream: process.stdin,
      prepare: prepareBlindProductionAttempt,
      sourceHead: runBlindProductionSourceHead,
    });
  }

  // The family snapshot is the sole block-level V2/V3 state publisher for the
  // block-scan lane. Running the legacy watched-pool updater on the same head
  // would issue a second set of reserve/slot reads for overlapping pools and create
  // two independently published views of the same generation. Backrun-only
  // deployments retain the mature updater unchanged; victim-specific JIT
  // preparation remains scoped to the backrun lane.
  if (config.stateUpdaterEnabled && !enableBlockScan) {
    provider.on("block", (blockNumber: number) => runStateUpdate(blockNumber, "block"));
  }
  const blockTracker = { latest: 0 };
  let wsHeadSubscribed = false;
  let wsWatchdogTimer: ReturnType<typeof setTimeout> | undefined;
  const clearHeadWatchdog = (): void => {
    if (wsWatchdogTimer !== undefined) {
      clearTimeout(wsWatchdogTimer);
      wsWatchdogTimer = undefined;
    }
  };
  const dispatchObservedHead = (blockNumber: number, hash: string | null, source: "ws" | "http"): void => {
    submissionFollowup?.noteHead(blockNumber, hash, source);
    if (hash !== null) blockScanActivityProvider.noteHead(blockNumber, hash);
    if (blockNumber > blockTracker.latest) blockTracker.latest = blockNumber;
    submissionCoordinator.onBlock(blockNumber);
    onWarmBlockHead(blockNumber);
    if (enableBlockScan) blockScanRuntimeLoop.schedule(blockNumber);
  };
  const armWatchdogDelayMs = (afterPoll = false): number => {
    if (!wsHeadSubscribed) return 2_000;
    if (latestObservedBlockTimestampSec === null) return 12_800;
    const expectedNextMs = (latestObservedBlockTimestampSec + 12) * 1_000 + 800;
    const remainingMs = expectedNextMs - Date.now();
    return remainingMs >= (afterPoll ? 2_500 : 1_500) ? remainingMs : 2_500;
  };
  rearmHeadWatchdog = (afterPoll = false): void => {
    clearHeadWatchdog();
    if (!wsHeadPrimary || shuttingDown || blockScanRuntimeAbort.signal.aborted) return;
    wsWatchdogTimer = setTimeout(() => {
      wsWatchdogTimer = undefined;
      if (shuttingDown || blockScanRuntimeAbort.signal.aborted) return;
      void provider
        .send("eth_blockNumber", [])
        .then((raw) => {
          const latest = Number(raw);
          if (Number.isSafeInteger(latest) && latest > 0) {
            dispatchObservedHead(latest, null, "http");
          }
        })
        .catch(() => {})
        .finally(() => {
          rearmHeadWatchdog(true);
        });
    }, armWatchdogDelayMs(afterPoll));
    wsWatchdogTimer.unref?.();
  };

  submissionFollowup?.start();
  if (restoredContinuation) blockScanRuntimeLoop.restoreLiveContinuation();
  const blockScanHeadFeed = wsHeadPrimary
    ? startBlockScanHeadFeed({
      url: config.wsUrl,
      signal: blockScanRuntimeAbort.signal,
      onHead(number, hash) {
        dispatchObservedHead(number, hash, "ws");
        rearmHeadWatchdog(false);
      },
      onStatus(status) {
        wsHeadSubscribed = status === "subscribed";
        console.log(`[searcher/blockscan-head-feed] ${status}`);
        rearmHeadWatchdog(false);
      },
    })
    : undefined;
  if (enableBlockScan && !blindProductionAudit) {
    if (!wsHeadPrimary) {
      // HTTP remains the fallback when WS is unavailable. Both feed the same
      // latest-head scheduler; a hint cannot authorize a canonical source.
      provider.on(
        "block",
        (blockNumber: number) => {
          dispatchObservedHead(blockNumber, null, "http");
        },
      );
    }
    // Close the listener-registration race and warm from the current canonical
    // head rather than the early startup discovery anchor. The runtime loop
    // owns discovery/CAS and retries fail-closed without taking down backrun.
    const startupHead = await provider.getBlockNumber();
    if (startupHead > blockTracker.latest) blockTracker.latest = startupHead;
    submissionFollowup?.noteHead(startupHead, null, "startup");
    blockScanRuntimeLoop.schedule(startupHead);
    rearmHeadWatchdog(false);
  } else {
    // Track the latest mined block so per-hint backrun paths avoid redundant eth_blockNumber calls.
    blockTracker.latest = await provider.getBlockNumber();
    if (!blindProductionAudit) {
      provider.on("block", (blockNumber: number) => {
        dispatchObservedHead(blockNumber, null, "http");
      });
    }
  }

  let stopRuntimePromise: Promise<void> | null = null;
  const stopRuntime = (): Promise<void> => {
    if (stopRuntimePromise) return stopRuntimePromise;
    stopRuntimePromise = (async () => {
      console.log("\n[searcher/live] shutting down");
      shuttingDown = true;
      if (!blockScanRuntimeAbort.signal.aborted) blockScanRuntimeAbort.abort(new Error("searcher shutdown"));
      closeTraceShadow();
      clearHeadWatchdog();
      blockScanHeadFeed?.close();
      logStageCounters(counters);
      cancelScheduledWarm();
      provider.removeAllListeners("block");
      try {
        const settled = await Promise.allSettled([blockScanRuntimeLoop.shutdown(), blockScanActivityProvider.closeAndDrain(),
          activeHintSimulationWork?.closeAndDrain(), activeBlindSimulationWork?.closeAndDrain()]);
        activityTransport.destroy();
        const failure = settled.find(result => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
      } catch (error) {
        console.warn(
          `[searcher/live] block-scan shutdown failed: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
      try {
        continuationWriter?.capture();
        await continuationWriter?.flush();
      } catch {
        console.error("[searcher/live-continuation] final_checkpoint_failed; latest prior checkpoint remains available");
      }
      // Keep recording receipts while existing runtime workers drain; never start new trading work.
      try { await submissionFollowup?.close(); }
      catch { console.warn("[searcher/live] submission follow-up evidence incomplete at shutdown"); }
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
        console.log(`[searcher/solver-inputs] closed ${JSON.stringify(solverInputRecorder.snapshot())}`);
      }
      state.stop();
    })();
    return stopRuntimePromise;
  };
  requestRuntimeStop.installDrain(stopRuntime);
  const shutdown = requestRuntimeStop.shutdown;
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const mempoolStream = () => {
    console.log(`[searcher/live] mempool=enabled ws=${config.wsUrl.slice(0, 40)}...`);
    return mempoolHints(
      config.wsUrl,
      provider,
      () => intake.targets,
      counters,
      knownPoolAddrs,
      mempoolIntakeRefresh,
      (trigger) => {
        blockScanRuntimeLoop.schedulePendingEvidence(trigger);
      },
    );
  };
  const hintStream = sourceMode === "disabled"
    ? disabledHints()
    : sourceMode === "public-mempool"
      ? mempoolStream()
      : sourceMode === "mev-share"
        ? mevShareHints(config.mevShareSseUrl)
        : mergeHints(mevShareHints(config.mevShareSseUrl), mempoolStream());

  try {
    for await (const hint of hintStream) {
      if (shuttingDown || blockScanRuntimeAbort.signal.aborted) break;
      processedHints++;
      counters.hints++;
      if (busy) {
        console.log("[searcher/live] skip hint: simulation already running");
        continue;
      }
      if (hint.hashes.length === 0) continue;

      for (const txHash of hint.hashes) {
        if (shuttingDown || blockScanRuntimeAbort.signal.aborted) break;
        const key = txHash.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);

        cancelScheduledWarm();
        busy = true;
        const tHint = Date.now();
        const hintSimulationWork = new SourceSimulationWork(sourceSimulationFactory);
        activeHintSimulationWork = hintSimulationWork;
        try {
          await handleHint(hint, txHash, {
            config,
            provider,
            state,
            detector,
            planner,
            profitTokenValuation,
            solver,
            simulator,
            bundleRouter,
            submissionCoordinator,
            graph,
            tokenIndex,
            poolAddrs: allPoolMap,
            tokenQuery: mainnetBackend,
            counters,
            startedAt: tHint,
            cache: poolStateCache,
            poolStateUpdater,
            fixtureRecorder,
            liveBackend,
            victimSource,
            pendingVictimOutcomes,
            recentWarmPools,
            pinnedWarmTargets,
            blockTracker,
            fundingAssets: flashTokens,
            strictSessionFor,
            simulationWork: hintSimulationWork,
            simulationGeneration: ++hintGeneration,
            sourceControl: { signal: blockScanRuntimeAbort.signal, deadlineAtMs: tHint + config.oppTtlMs },
          });
        } catch (err) {
          console.log(
            `[searcher/live] ${txHash.slice(0, 10)} skip: ` +
              `${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          try { await hintSimulationWork.closeAndDrain(); }
          finally {
            activeHintSimulationWork = undefined;
            console.log(`[searcher/live] ${txHash.slice(0, 10)} end-to-end ${Date.now() - tHint}ms`);
            logStageCounters(counters);
            busy = false;
            backrunStatePublisher.flush();
            flushPendingWarm();
          }
        }
      }
      if (config.maxHints > 0 && processedHints >= config.maxHints) break;
    }
  } finally {
    await stopRuntime();
  }
}

interface HandleCtx {
  /** Explicit historical input only; never submit a materialized past source. */
  historicalExecutionMode?: HistoricalBackrunMode;
  onHistoricalEv?: (input: { evaluation: Awaited<ReturnType<typeof evaluateEv>>;
    source: CanonicalSource; resolved: ResolvedPlan; sim: import("./simulator/botvm-simulator.js").SimulationResult }) => void;
  config: LiveConfig;
  provider: ethers.JsonRpcProvider;
  state: AnvilStateBackend;
  detector: BackrunDetector;
  planner: TemplatePlanner;
  profitTokenValuation: ProfitTokenValuation;
  solver: AnvilSolver;
  simulator: BotVMSimulator;
  bundleRouter: BundleRouter;
  submissionCoordinator: SubmissionCoordinator;
  graph: TokenEdge[];
  tokenIndex: Map<string, Set<string>>;
  poolAddrs: Map<string, string>;
  tokenQuery: TokenQueryBackend;
  counters: StageCounters;
  /** Wall-clock time the hint was received; used for the opportunity TTL budget. */
  startedAt: number;
  /** Warmed pool-state cache for local-math quotes (path B). Cleared per hint. */
  cache: PoolStateCache;
  poolStateUpdater: PoolStateUpdater;
  fixtureRecorder: LiveFixtureRecorder;
  liveBackend: LiveStateBackend;
  victimSource: VictimSourceTracker;
  pendingVictimOutcomes: PendingVictimOutcome[];
  /** Recent candidate route-hop directions for the longtail warmer lane. */
  recentWarmPools: RecentWarmTracker;
  /** Pool targets already covered by the pinned warmer lane. */
  pinnedWarmTargets: Set<string>;
  /** Latest mined block, kept fresh by the WS newHeads stream (no per-hint poll). */
  blockTracker: { latest: number };
  /** Explicit support universe used by source-N runtime sessions. */
  fundingAssets: readonly string[];
  strictSessionFor: StrictSessionProvider;
  simulationWork: SourceSimulationWork;
  simulationGeneration: number;
  sourceControl: Parameters<SourceSimulationFactory>[0]["control"];
}

/**
 * Process a single MEV-Share hint. Two paths:
 *
 * Hint logs are fragmentary observation evidence. They can nominate pools and
 * trigger a full-transaction fetch, but may not certify a complete victim
 * transition. A future attested complete-receipt source may enter the exact
 * hash-only overlay branch.
 *
 * Path B (fallback: can fetch full tx from RPC):
 *   getTransaction → rawTx → applyRawTx on Anvil (current V5 logic)
 *   → detect/plan/solve/simulate → mev_sendBundle (hash-only)
 */
export async function handleHint(
  hint: HintEnvelope,
  txHash: string,
  ctx: HandleCtx,
): Promise<void> {
  if (ctx.historicalExecutionMode !== undefined && (!ctx.config.dryRun || ctx.config.liveBackend !== "rpc" ||
      ctx.historicalExecutionMode !== "materialized-source" || !hint.prefetched)) {
    throw new Error("historical backrun requires dry-run RPC with a real prefetched transaction");
  }
  ctx.sourceControl.signal.throwIfAborted();
  const victimSource = hint.source ?? "mev-share";
  console.log(`[searcher/live] hint tx=${txHash} src=${victimSource}`);

  // Per-stage timing from hint receipt — surfaces where the wall time goes
  // (fork setup vs state prep vs detect/plan) so even a no-solver expiry is
  // debuggable: "found opportunity in Xms" and the stage breakdown on expiry.
  const segStart = ctx.startedAt;
  let segPrev = segStart;
  const seg: Record<string, number> = {};
  const segMark = (k: string): void => {
    const now = Date.now();
    seg[k] = now - segPrev;
    segPrev = now;
  };
  const segStr = (): string =>
    `${Object.entries(seg).map(([k, v]) => `${k}=${v}ms`).join(" ")} total=${Date.now() - segStart}ms`;

  // Use the WS-tracked block instead of polling eth_blockNumber every hint; fall
  // back to a one-off poll only if the stream hasn't delivered a block yet.
  const latestBlock = ctx.blockTracker.latest || (await ctx.provider.getBlockNumber());
  const validatedExecutionEvidence = new Map<
    string,
    Promise<readonly PendingExecutionEvidence[]>
  >();
  const resolveExecutionEvidence = (
    familyIds: readonly ExecutionFamilyId[],
  ) => {
    const requested = [...new Set(familyIds)].sort();
    const key = requested.join(",");
    let pending = validatedExecutionEvidence.get(key);
    if (pending) return pending;
    pending = (async () => {
      const immediate = (hint.executionEvidence ?? []).filter((item) =>
        requested.includes(item.familyId)
      );
      const missing = requested.filter((familyId) =>
        !immediate.some((item) => item.familyId === familyId)
      );
      const observed = missing.length > 0
        ? await (
          hint.resolvePendingExecutionEvidence?.(missing) ??
            Promise.resolve(Object.freeze([]))
        )
        : Object.freeze([]);
      return validateHintExecutionEvidence(
        Object.freeze([...immediate, ...observed]),
        txHash,
        ctx.provider,
      );
    })();
    validatedExecutionEvidence.set(key, pending);
    return pending;
  };
  await drainPendingVictimOutcomes(ctx, latestBlock);
  let anvilForkReady = false;
  const ensureHintFork = async (blockNumber: number, forceRefresh = false): Promise<void> => {
    ctx.sourceControl.signal.throwIfAborted();
    if (anvilForkReady && !forceRefresh) return;
    // Fork-reuse: reset to baseline (~ms) instead of re-forking (~s) each hint;
    // only re-fork every forkRefreshBlocks to refresh state (~7x faster setup).
    if (forceRefresh) {
      await ctx.state.refreshFork(blockNumber);
    } else {
      await ctx.state.ensureFreshFork(blockNumber, ctx.config.forkRefreshBlocks);
    }
    // Pin the cache to this fork block while preserving any block-level state
    // seeded by PoolStateUpdater. The impact pool is marked later, after the
    // opportunity is known.
    ctx.cache.beginHint(blockNumber);
    anvilForkReady = true;
    segMark("fork"); // getBlockNumber + ensureFreshFork/refresh + cache reset
  };

  // Inspect fragmentary hint logs before attempting a full-transaction fetch.
  const hintLogs = extractLogs(hint.payload);
  if (hintLogs.length > 0 && hintLogs.length <= 5) {
    for (const l of hintLogs) {
      const isTransfer = l.topics[0]?.toLowerCase() === "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
      if (isTransfer && l.topics.length >= 3) {
        const from = "0x" + l.topics[1].slice(26);
        const to = "0x" + l.topics[2].slice(26);
        console.log(`[searcher/live] ${txHash.slice(0, 10)} Transfer: token=${l.address.slice(0, 10)} from=${from.slice(0, 10)} to=${to.slice(0, 10)}`);
      } else {
        console.log(`[searcher/live] ${txHash.slice(0, 10)} log: addr=${l.address.slice(0, 10)} t0=${l.topics[0]?.slice(0, 10)}`);
      }
    }
  } else if (hintLogs.length > 5) {
    console.log(`[searcher/live] ${txHash.slice(0, 10)} hint has ${hintLogs.length} logs (batch)`);
  }
  const hintTransition = await matchPoolImpactFromLogs(
    hintLogs,
    ctx.graph,
    ctx.poolAddrs,
    latestBlock,
    null,
    txHash,
    ctx.detector.resolveSwapObservationBinding,
  );
  const admittedHintImpacts = hintTransition.impacts.filter((impact) =>
    hashOnlyImpactReplayAdmitted(impact.matchedAdapterId)
  );
  const hintImpact = hintTransition.hashOnlyReplayable &&
      admittedHintImpacts.length === 1
    ? admittedHintImpacts[0]
    : null;
  const hintMutationOnly =
    mutationOnlyTransitionDiagnostic(hintTransition);
  if (!hintTransition.complete) {
    console.log(
      `[searcher/live] ${txHash.slice(0, 10)} victim transition unresolved: ` +
        hintTransition.unresolved
          .slice(0, 4)
          .map((item) => `${item.reason}:${item.pool ?? "unknown"}`)
          .join(","),
    );
  } else if (hintTransition.impacts.length > 1) {
    console.log(
      `[searcher/live] ${txHash.slice(0, 10)} multi-pool victim transition ` +
        `impacts=${hintTransition.impacts.length}; hash-only replay disabled`,
    );
  }
  if (hintTransition.mutations.length > 0) {
    console.log(
      `[searcher/live] ${txHash.slice(0, 10)} mutation-only receipt steps ` +
        hintTransition.mutations
          .slice(0, 4)
          .map((mutation) =>
            `${mutation.familyId}:${mutation.poolIdentity}:${mutation.reason}`
          )
          .join(","),
    );
  }
  segMark("match"); // pool-impact matching against the graph

  // Token-index check: does any hint Transfer involve a token we track?
  const hintTokenHit =
    hintTransition.impacts.length > 0 ||
    hintTransition.mutations.length > 0 ||
    hintLogsMatchTokenIndex(hintLogs, ctx.tokenIndex);

  let rawTx: string | undefined;
  let eventLogs: SwapEventLog[] = [];
  let eventFrom = ethers.ZeroAddress;
  let eventNonce = 0;
  let eventTo: string | null = null;
  let eventInput = "0x";
  let eventBlockNumber = latestBlock + 1;
  let eventSourceBlockHash: string | undefined;
  let eventReceiptBlockNumber: number | undefined;
  let eventReceiptBlockHash: string | undefined;
  let eventReceiptParentBlockHash: string | undefined;
  let eventReceiptTransactionHash: string | undefined;
  let eventLogsCompleteness: NonNullable<OrderflowEvent["logsCompleteness"]> =
    "fragment";
  let submissionMode: BundleSubmission["mode"] = "hash-only";
  let fixturePath: LiveFixturePath = "hash-only";
  let countedHintImpact = false;
  let fixtureImpact: PoolImpact | null = hintImpact;
  let fixtureOpportunities = 0;
  let fixturePlans = 0;

  const recordFinalState = (
    finalState: LiveFinalState,
    error?: string,
    sim?: { calldata: string; profitToken: string; netProfit: bigint; gasUsed: bigint },
  ): void => {
    const impact = fixtureImpact;
    if (!impact) return;
    ctx.fixtureRecorder.record({
      hintPayload: hint.payload,
      eventLogs,
      report: {
        txHash,
        receivedAt: ctx.startedAt,
        path: fixturePath,
        blockNumber: eventBlockNumber,
        pool: impact.pool,
        tokenIn: impact.tokenIn,
        tokenOut: impact.tokenOut,
        amountIn: impact.amountIn.toString(),
        opportunities: fixtureOpportunities,
        plans: fixturePlans,
        stageMs: { ...seg, total: Date.now() - segStart },
        finalState,
        error,
        calldata: sim?.calldata,
        profitToken: sim?.profitToken,
        netProfit: sim?.netProfit.toString(),
        gasUsed: sim?.gasUsed.toString(),
        counters: counterSnapshot(ctx.counters),
      },
    });
  };

  if (hint.prefetched) {
    // ── Route B: public mempool victim — apply the prefetched rawTx on fork ──
    // We already have the full tx + raw signed bytes, so skip MEV-Share log
    // matching/RPC fetch and go straight to the Path-B apply. Submits via
    // eth_sendBundle to all builders (rawTx present → submissionMode set below).
    const { tx, rawTx: prefetchedRaw } = hint.prefetched;
    if (tx.blockNumber !== null) {
      throw new Error("mempool victim already mined");
    }
    submissionMode = "victim-bundle";
    fixturePath = "rawTx";
    rawTx = prefetchedRaw;

    await ensureHintFork(latestBlock);
    const appliedHash = await ctx.state.applyRawTx(rawTx);
    if (appliedHash.toLowerCase() !== txHash.toLowerCase()) {
      throw new Error(`local victim hash mismatch ${appliedHash}`);
    }

    // Historical source-pinned calls do not send transactions. Mutating the
    // owner balance after mining would change the state behind the source hash.
    // The read-only simulator checks the actual caller/executor state instead.
    if (!ctx.historicalExecutionMode) {
      await prepareForkExecutor(ctx.state.provider, ctx.config.wallet.address, ctx.config.botvmAddress);
    }

    const receipt = await ctx.state.provider.getTransactionReceipt(txHash);
    if (!receipt || receipt.status !== 1) {
      throw new Error("local victim receipt missing or reverted");
    }

    eventFrom = tx.from;
    eventNonce = tx.nonce;
    eventTo = tx.to;
    eventInput = tx.data;
    eventLogs = receipt.logs.map((log) => ({
      address: log.address,
      topics: [...log.topics],
      data: log.data,
      blockNumber: log.blockNumber,
      blockHash: log.blockHash,
      transactionHash: log.transactionHash,
    }));
    eventReceiptBlockNumber = receipt.blockNumber;
    eventReceiptBlockHash = receipt.blockHash;
    eventReceiptTransactionHash = receipt.hash;
    eventSourceBlockHash = await readBlockHash(ctx.provider, latestBlock);
    const forkSourceBlockHash = await readBlockHash(ctx.state.provider, latestBlock);
    if (forkSourceBlockHash !== eventSourceBlockHash) {
      throw new Error(
        `victim source fork hash mismatch ${forkSourceBlockHash} != ${eventSourceBlockHash}`,
      );
    }
    const receiptBlock = await ctx.state.provider.getBlock(receipt.blockNumber);
    if (
      !receiptBlock?.hash ||
      receiptBlock.hash.toLowerCase() !== receipt.blockHash.toLowerCase() ||
      receiptBlock.parentHash.toLowerCase() !== forkSourceBlockHash
    ) {
      throw new Error("local victim receipt block is not a child of the source fork");
    }
    eventReceiptParentBlockHash = receiptBlock.parentHash;
    eventLogsCompleteness = "complete-receipt";
  } else if (hintImpact) {
    ctx.counters.impacts++;
    countedHintImpact = true;

    // Attested-complete receipt path: exact event overlay when available,
    // otherwise approximate simulation via impersonate swap. Raw MEV-Share
    // hint fragments never enter this branch.
    if (!ctx.config.enableHashOnly) {
      throw new Error("hash-only hint (no rawTx); set SEARCHER_ENABLE_HASH_ONLY=1 to enable");
    }
    const hintOverlayExact = hintImpact.v3PostState !== undefined;
    console.log(
      `[searcher/live] hint via logs (${hintOverlayExact ? "exact-v3-post-state" : "approximate"}): ` +
        `pool=${hintImpact.pool.slice(0, 10)} ` +
        `amountIn=${hintImpact.amountIn}`,
    );

    // Use hint logs directly for detector
    eventLogs = hintLogs.map((l) => ({
      address: l.address,
      topics: [...l.topics],
      data: l.data,
    }));
  } else if (!hintTokenHit) {
    // No pool match AND no token match — skip early. Emit a drop so this is not event-silent
    // (else onchain-loss-scan undercounts received_but_dropped into not_received — rule-16 fix).
    emitEvent({
      type: "pipeline_dropped",
      opportunity_id: makeOpportunityId({ targetBlock: eventBlockNumber, victimHash: txHash }),
      target_block: eventBlockNumber,
      victim_hash: txHash,
      victim_source: hint.source ?? "mev-share",
      stage: "detect",
      reason: "no_matching_graph_pool",
    });
    throw new Error("no matching graph pool");
  } else {
    // Token hit but no pool impact — try to fetch full tx from RPC
    console.log(`[searcher/live] ${txHash.slice(0, 10)} token-index hit, trying RPC fetch`);
    const tx = await ctx.provider.getTransaction(txHash);
    if (!tx) {
      emitEvent({
        type: "pipeline_dropped",
        opportunity_id: makeOpportunityId({
          targetBlock: eventBlockNumber,
          victimHash: txHash,
        }),
        target_block: eventBlockNumber,
        victim_hash: txHash,
        victim_source: victimSource,
        stage: "detect",
        reason: hintTransition.unresolved.some((item) =>
            item.reason === "receipt-fragment"
          )
          ? "receipt_fragment_full_tx_unavailable"
          : "tx_not_available",
      });
      throw new Error("tx not available from RPC (private receipt fragment)");
    }

    if (tx.blockNumber !== null) {
      // ── Path C: tx already mined — fork at that block, check for next-block arb ──
      console.log(
        `[searcher/live] ${txHash.slice(0, 10)} mined in block ${tx.blockNumber}, checking next-block arb`,
      );
      submissionMode = "standalone";
      fixturePath = "mined";
      eventBlockNumber = tx.blockNumber;
      eventSourceBlockHash = await readBlockHash(
        ctx.provider,
        Math.max(0, eventBlockNumber - 1),
      );

      const receipt = await ctx.provider.getTransactionReceipt(txHash);
      if (!receipt || receipt.status !== 1) {
        throw new Error("on-chain receipt missing or reverted");
      }
      eventFrom = tx.from;
      eventNonce = tx.nonce;
      eventTo = tx.to;
      eventInput = tx.data;
      eventLogs = receipt.logs.map((log) => ({
        address: log.address,
        topics: [...log.topics],
        data: log.data,
        blockNumber: log.blockNumber,
        blockHash: log.blockHash,
        transactionHash: log.transactionHash,
      }));
      eventReceiptBlockNumber = receipt.blockNumber;
      eventReceiptBlockHash = receipt.blockHash;
      eventReceiptTransactionHash = receipt.hash;
      const receiptBlock = await ctx.provider.getBlock(receipt.blockNumber);
      if (
        !receiptBlock?.hash ||
        receiptBlock.hash.toLowerCase() !== receipt.blockHash.toLowerCase() ||
        receiptBlock.parentHash.toLowerCase() !== eventSourceBlockHash
      ) {
        throw new Error("on-chain receipt block is not a child of the source block");
      }
      eventReceiptParentBlockHash = receiptBlock.parentHash;
      eventLogsCompleteness = "complete-receipt";
      // Debug: classify receipt log events
      const swapCount = eventLogs.filter((log) =>
        PRODUCTION_STRICT_FAMILY_DECLARATIONS.isSwapLog(log)
      ).length;
      const xferCount = eventLogs.filter((l) => l.topics[0]?.toLowerCase() === "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef").length;
      console.log(
        `[searcher/live] ${txHash.slice(0, 10)} receipt: ${eventLogs.length} logs (${xferCount} Transfer, ${swapCount} Swap)`,
      );
    } else {
      // ── Path B: pending tx — apply raw tx on fork ──
      submissionMode = "victim-bundle";
      fixturePath = "rawTx";
      rawTx = (await rawTxByHash(ctx.provider, txHash, tx)) ?? undefined;
      if (!rawTx) throw new Error("raw tx unavailable");

      await ensureHintFork(latestBlock);
      const appliedHash = await ctx.state.applyRawTx(rawTx);
      if (appliedHash.toLowerCase() !== txHash.toLowerCase()) {
        throw new Error(`local victim hash mismatch ${appliedHash}`);
      }

      await prepareForkExecutor(ctx.state.provider, ctx.config.wallet.address, ctx.config.botvmAddress);

      const receipt = await ctx.state.provider.getTransactionReceipt(txHash);
      if (!receipt || receipt.status !== 1) {
        throw new Error("local victim receipt missing or reverted");
      }

      eventFrom = tx.from;
      eventNonce = tx.nonce;
      eventTo = tx.to;
      eventInput = tx.data;
      eventLogs = receipt.logs.map((log) => ({
        address: log.address,
        topics: [...log.topics],
        data: log.data,
        blockNumber: log.blockNumber,
        blockHash: log.blockHash,
        transactionHash: log.transactionHash,
      }));
      eventReceiptBlockNumber = receipt.blockNumber;
      eventReceiptBlockHash = receipt.blockHash;
      eventReceiptTransactionHash = receipt.hash;
      eventSourceBlockHash = await readBlockHash(ctx.provider, latestBlock);
      const forkSourceBlockHash = await readBlockHash(ctx.state.provider, latestBlock);
      if (forkSourceBlockHash !== eventSourceBlockHash) {
        throw new Error(
          `victim source fork hash mismatch ${forkSourceBlockHash} != ${eventSourceBlockHash}`,
        );
      }
      const receiptBlock = await ctx.state.provider.getBlock(receipt.blockNumber);
      if (
        !receiptBlock?.hash ||
        receiptBlock.hash.toLowerCase() !== receipt.blockHash.toLowerCase() ||
        receiptBlock.parentHash.toLowerCase() !== forkSourceBlockHash
      ) {
        throw new Error("local victim receipt block is not a child of the source fork");
      }
      eventReceiptParentBlockHash = receiptBlock.parentHash;
      eventLogsCompleteness = "complete-receipt";
    }
  }

  // ── Common pipeline: detect → plan → solve → simulate → submit ──
  const emitPipelineDropped = (
    stage: string,
    reason: string,
    error?: string,
    extra?: {
      sender?: string;
      pathId?: string;
      templateId?: string;
      plans?: number;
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
      };
    },
  ): void => {
    const ev = {
      type: "pipeline_dropped" as const,
      opportunity_id: makeOpportunityId({ targetBlock: eventBlockNumber, victimHash: txHash }),
      target_block: eventBlockNumber,
      victim_hash: txHash,
      victim_source: victimSource,
      stage,
      reason,
      error: error ? error.slice(0, 240) : undefined,
      sender: extra?.sender,
      path_id: extra?.pathId,
      template_id: extra?.templateId,
      plans: extra?.plans,
      ...extra?.ev,
    };
    emitEvent(ev);
  };
  if (
    eventFrom !== ethers.ZeroAddress &&
    ctx.victimSource.shouldSkip(eventFrom.toLowerCase(), eventBlockNumber)
  ) {
    emitPipelineDropped("admission", "victim_source_low_landrate", undefined, { sender: eventFrom });
    return;
  }
  if (submissionMode === "victim-bundle" && rawTx && eventFrom !== ethers.ZeroAddress) {
    enqueuePendingVictimOutcome(ctx.pendingVictimOutcomes, {
      sender: eventFrom.toLowerCase(),
      hash: txHash,
      targetBlock: eventBlockNumber,
    });
  }

  const event: OrderflowEvent = {
    txHash,
    blockNumber: eventBlockNumber,
    rawTx: rawTx ?? "0x",
    from: eventFrom,
    nonce: eventNonce,
    to: eventTo,
    input: eventInput,
    logs: eventLogs,
    minProfit: ctx.config.minProfit,
    sourceBlockHash: eventSourceBlockHash,
    receiptBlockNumber: eventReceiptBlockNumber,
    receiptBlockHash: eventReceiptBlockHash,
    receiptParentBlockHash: eventReceiptParentBlockHash,
    receiptTransactionHash: eventReceiptTransactionHash,
    logsCompleteness: eventLogsCompleteness,
    victimState: fixturePath === "hash-only" ? "must-overlay" : "materialized",
  };

  segMark("prep"); // path A impersonateSwap / path B applyRawTx / path C refetch
  const opportunities = await ctx.detector.detect(event, ctx.state);
  segMark("detect");
  if (countedHintImpact) {
    ctx.counters.impacts += Math.max(0, opportunities.length - 1);
  } else {
    ctx.counters.impacts += opportunities.length;
  }
  if (opportunities.length === 0) {
    if (hintMutationOnly) {
      const detail = hintMutationOnly.mutations
        .slice(0, 4)
        .map((mutation) =>
          `${mutation.familyId}:${mutation.poolIdentity}:${mutation.reason}`
        )
        .join(",");
      emitPipelineDropped(
        "detect",
        hintMutationOnly.reason,
        detail,
      );
      console.log(
        `[searcher/live] ${txHash.slice(0, 10)} ` +
          `${hintMutationOnly.reason}; no directional PoolImpact fabricated ` +
          detail,
      );
    } else {
      console.log(`[searcher/live] ${txHash.slice(0, 10)} no matching graph pool`);
    }
    return;
  }
  fixtureOpportunities = opportunities.length;
  fixtureImpact ??= poolImpactFromOpportunity(opportunities[0]);
  ctx.counters.opportunities += opportunities.length;
  if (hint.source === "mempool") ctx.counters.mempoolOpportunitySeen += opportunities.length;
  console.log(
    `[searcher/live] detector: ${opportunities.length} opportunities — found in ${Date.now() - segStart}ms (${segStr()})`,
  );
  for (const opp of opportunities) {
    const opportunityId = opportunityIdFor(eventBlockNumber, txHash, opp);
    emitEvent({
      type: "opportunity_seen",
      opportunity_id: opportunityId,
      target_block: eventBlockNumber,
      victim_hash: txHash,
      pool: opp.affectedPools?.[0],
      tokens: opp.affectedTokens,
    });
  }

  await processOpportunities(
    ctx,
    opportunities,
    {
      kind: "backrun-arb",
      victimTxHash: txHash,
      victimSource,
      eventBlockNumber,
      victimRawTx: rawTx,
      submissionMode,
      resolveExecutionEvidence,
    },
    {
      recordFinalState,
      segMark,
      segStr,
      addFixturePlans: (n) => {
        fixturePlans += n;
      },
      event,
      latestBlock,
      fixturePath,
      fixtureImpact,
      ensureHintFork,
    },
  );
}

type BackrunSourceMeta = {
  kind: "backrun-arb";
  victimTxHash: string;
  victimSource: NonNullable<HintEnvelope["source"]>;
  eventBlockNumber: number;
  victimRawTx: string | undefined;
  submissionMode: BundleSubmission["mode"];
  resolveExecutionEvidence(
    familyIds: readonly ExecutionFamilyId[],
  ): Promise<readonly PendingExecutionEvidence[]>;
};

interface ProcessOppsDeps {
  recordFinalState: (
    finalState: LiveFinalState,
    error?: string,
    sim?: { calldata: string; profitToken: string; netProfit: bigint; gasUsed: bigint },
  ) => void;
  segMark: (k: string) => void;
  segStr: () => string;
  addFixturePlans: (n: number) => void;
  event: OrderflowEvent;
  latestBlock: number;
  fixturePath: LiveFixturePath;
  fixtureImpact: PoolImpact | null;
  ensureHintFork: (blockNumber: number, forceRefresh?: boolean) => Promise<void>;
}

async function processOpportunities(
  ctx: HandleCtx,
  opportunities: Opportunity[],
  sourceMeta: BackrunSourceMeta,
  deps: ProcessOppsDeps,
): Promise<void> {
  let lastTerminalState: LiveFinalState = "no-profitable-quote";
  let lastTerminalError: string | undefined;
  const event = deps.event;
  const latestBlock = deps.latestBlock;
  const fixturePath = deps.fixturePath;
  const fixtureImpact = deps.fixtureImpact;
  const ensureHintFork = deps.ensureHintFork;
  const hint = { source: sourceMeta.victimSource };

  for (let oppIndex = 0; oppIndex < opportunities.length; oppIndex++) {
    if (ctx.sourceControl.signal.aborted) throw ctx.sourceControl.signal.reason;
    const opp = opportunities[oppIndex];
    if (!opp) continue;
    const opportunityId = opportunityIdFor(sourceMeta.eventBlockNumber, sourceMeta.victimTxHash, opp);
    const remainingTtl = ctx.config.oppTtlMs - (Date.now() - ctx.startedAt);
    if (remainingTtl <= 0) {
      for (const droppedOpp of opportunities.slice(oppIndex)) {
        emitEvent({
          type: "pipeline_dropped",
          opportunity_id: opportunityIdFor(sourceMeta.eventBlockNumber, sourceMeta.victimTxHash, droppedOpp),
          target_block: sourceMeta.eventBlockNumber,
          victim_hash: sourceMeta.victimTxHash,
          victim_source: sourceMeta.victimSource,
          stage: "solver",
          reason: "expired-before-solver",
          pool: droppedOpp.affectedPools?.[0],
          tokens: droppedOpp.affectedTokens,
          plans: 0,
        });
        ctx.counters.expiredBeforeSolver++;
      }
      deps.recordFinalState("expired-before-solver");
      return;
    }
    const oppsLeft = opportunities.length - oppIndex;
    const sliceMs = Math.max(ctx.config.oppMinSliceMs, Math.floor(remainingTtl / oppsLeft));
    const oppDeadlineAtMs = Math.min(Date.now() + sliceMs, ctx.startedAt + ctx.config.oppTtlMs);
    const emitPipelineDropped = (
      stage: string,
      reason: string,
      error?: string,
      extra?: {
        pathId?: string;
        templateId?: string;
        plans?: number;
        noCandidateDiagnostic?: unknown;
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
        };
      },
    ): void => {
      emitEvent({
        type: "pipeline_dropped",
        opportunity_id: opportunityId,
        target_block: sourceMeta.eventBlockNumber,
        victim_hash: sourceMeta.victimTxHash,
        victim_source: sourceMeta.victimSource,
        stage,
        reason,
        error: error ? error.slice(0, 240) : undefined,
        pool: opp.affectedPools?.[0],
        tokens: opp.affectedTokens,
        path_id: extra?.pathId,
        template_id: extra?.templateId,
        plans: extra?.plans,
        no_candidate_diagnostic: extra?.noCandidateDiagnostic,
        ...extra?.ev,
      });
    };
    const plans = await ctx.planner.plan(opp, [FLASH_LEND_SWAP_REPAY, FLASH_SWAP_REPAY], {
      deadlineAtMs: Date.now() + Math.min(ctx.config.planBudgetMs, Math.floor(sliceMs / 2)),
    });
    ctx.sourceControl.signal.throwIfAborted();
    deps.segMark("plan");
    ctx.counters.plans += plans.length;
    deps.addFixturePlans(plans.length);
    console.log(`[searcher/live] planner: ${plans.length} candidate plans`);
    if (plans.length === 0) {
      const noCandidateDiagnostic = ctx.planner.lastNoCandidateDiagnostic?.();
      emitPipelineDropped(
        "plan",
        noCandidateDiagnostic?.classification === "plan_budget_exhausted"
          ? "plan_budget_exhausted"
          : noCandidateDiagnostic?.classification === "unpriceable_profit_token"
            ? "unpriceable_profit_token"
            : "no_candidate_plans",
        undefined,
        {
          plans: 0,
          noCandidateDiagnostic,
        },
      );
      continue;
    }
    // Runtime evidence is issued by the strict catalog/session from a pinned
    // observation. The former protocol-trace conduit is not an execution
    // authority and cannot nominate a Family from central code.
    const executionEvidence = Object.freeze([]);

    // Backend selection happens after planning. Preparing an overlay for an
    // opportunity with zero candidate paths is pure latency waste (observed as
    // 20s+ cold revm overlay on obscure WETH pairs), and it can expire the hint
    // before the solver gets a chance on real candidate plans.
    const oppImpact = poolImpactFromOpportunity(opp) ?? fixtureImpact;
    const executionSource = await resolveBackrunExecutionSource({
      historicalMode: ctx.historicalExecutionMode, dryRun: ctx.config.dryRun, path: fixturePath,
      event, latestBlock, generation: ctx.simulationGeneration,
      provider: ctx.provider, materializedProvider: ctx.state.provider,
    });
    const simulationSource = executionSource.source;
    const prepareBaseBlock = simulationSource.number;
    const prepareBaseBlockHash = simulationSource.hash;
    const strictSession = await ctx.strictSessionFor({
      purpose: "source-n-runtime",
      source: simulationSource,
      requiredEdgeIds:new Set(plans.flatMap(plan=>plan.tokenPath.edges.map(blockScanEdgeKey))),
      simulationTransport: ctx.simulationWork.transportFor(simulationSource, ctx.sourceControl),
      control: { signal: ctx.sourceControl.signal, deadlineAtMs: oppDeadlineAtMs },
      fundingAssets: ctx.fundingAssets,
    });
    if (ctx.historicalExecutionMode && (strictSession.source.number !== simulationSource.number ||
        strictSession.source.hash !== simulationSource.hash || strictSession.source.generation !== simulationSource.generation)) {
      throw new Error("historical backrun quote session source mismatch");
    }
    ctx.sourceControl.signal.throwIfAborted();
    if (fixturePath === "hash-only" && opp.victimEffect.kind === "swap") {
      const generation = oppImpact?.sourceGeneration;
      const transitionGeneration = opp.victimEffect.transition?.sourceGeneration;
      const expectedHash = event.sourceBlockHash?.toLowerCase() ?? null;
      let generationError =
        !generation || !transitionGeneration
          ? "missing victim source generation"
          : generation.id !== transitionGeneration.id
            ? "impact/transition source generation mismatch"
            : generation.logsCompleteness !== "complete-receipt"
              ? "victim logs are not a complete receipt"
              : generation.sourceBlock !== prepareBaseBlock
                ? `source block ${generation.sourceBlock} != base block ${prepareBaseBlock}`
                : generation.sourceBlockHash === null ||
                    generation.sourceBlockHash !== expectedHash
                  ? "victim source block hash mismatch"
                  : null;
      if (generationError === null) {
        if (prepareBaseBlockHash !== generation!.sourceBlockHash) {
          generationError =
            `canonical source hash ${prepareBaseBlockHash} != ${generation!.sourceBlockHash}`;
        }
      }
      if (generationError !== null) {
        emitPipelineDropped(
          "prepare",
          "victim_source_generation_mismatch",
          generationError,
        );
        continue;
      }
    }
    let exactPostImpact: PostImpactSeed | null = null;
    if (fixturePath === "hash-only" && oppImpact) {
      const settled = await eventPostImpactSeedForSettled(
        oppImpact,
        prepareBaseBlock,
        Math.max(1, oppDeadlineAtMs - Date.now()),
        strictSession,
      );
      if (!settled.ok) {
        lastTerminalState = "sim-revert";
        lastTerminalError =
          `victim runtime ${settled.familyId}/${settled.stage} failed: ${settled.reason}`;
        emitPipelineDropped(
          "overlay",
          "victim_runtime_family_failed",
          lastTerminalError,
          { plans: plans.length },
        );
        deps.recordFinalState(lastTerminalState, lastTerminalError);
        continue;
      }
      exactPostImpact = settled.value;
    }
    const overlayExact = exactPostImpact !== null;
    const prepareInput = {
      event,
      impact: oppImpact,
      baseBlock: prepareBaseBlock,
      baseBlockHash: prepareBaseBlockHash,
      path: fixturePath,
      routeHops: dedupeRouteHops(
        plans,
        ctx.config.revmPrewarmRouteHops,
        strictSession,
        executionEvidence,
      ),
      postImpact: exactPostImpact ?? undefined,
      deadlineAtMs: oppDeadlineAtMs,
      strictSession,
    };
    if (exactPostImpact !== null) {
      console.log(
        `[searcher/live] hash-only exact ${exactPostImpact.kind} overlay seed ` +
          postImpactSeedSummary(exactPostImpact),
      );
    }
    // Feed the between-block warmer: these pools recur across hints, so record
    // their quote directions to pre-warm recent longtail pools on the next block.
    if (oppImpact) {
      ctx.recentWarmPools.record({
        adapterId: oppImpact.matchedAdapterId,
        target: oppImpact.pool,
        tokenIn: oppImpact.tokenIn,
        tokenOut: oppImpact.tokenOut,
      }, oppImpact.amountIn, prepareInput.baseBlock, ctx.pinnedWarmTargets);
      for (
        const hop of dedupeRouteHops(
          plans,
          Number.MAX_SAFE_INTEGER,
          strictSession,
        )
      ) {
        ctx.recentWarmPools.record(hop, oppImpact.amountIn, prepareInput.baseBlock, ctx.pinnedWarmTargets);
      }
    }
    let localVictimApply: LocalVictimApplyResult | null = null;
    let jitWarmCurrent: Promise<void> | null = null;
    const supportsConfiguredBackend = ctx.config.liveBackend !== "rpc" &&
      (ctx.liveBackend.supportsPath?.(prepareInput) ?? true);
    if (!overlayExact && supportsConfiguredBackend && oppImpact && victimUsesLocalCacheApply(oppImpact.matchedAdapterId, strictSession)) {
      const applyStarted = Date.now();
      ctx.cache.beginHint(prepareInput.baseBlock);
      const localReadState = blockReadState(ctx.state, ctx.provider, prepareInput.baseBlock);
      const settled = await applyVictimSwapLocallySettled(
        ctx.cache,
        oppImpact,
        prepareInput.baseBlock,
        localReadState,
        Math.max(1, oppDeadlineAtMs - Date.now()),
        strictSession,
      );
      if (!settled.ok) {
        lastTerminalState = "sim-revert";
        lastTerminalError =
          `victim runtime ${settled.familyId}/${settled.stage} failed: ${settled.reason}`;
        emitPipelineDropped(
          "overlay",
          "victim_runtime_family_failed",
          lastTerminalError,
          { plans: plans.length },
        );
        deps.recordFinalState(lastTerminalState, lastTerminalError);
        continue;
      }
      localVictimApply = settled.value;
      if (!localVictimApply) {
        try {
          if (victimNeedsMutablePoolRefresh(oppImpact.matchedAdapterId, strictSession)) {
            await ctx.poolStateUpdater.update(prepareInput.baseBlock, [{
              adapterId: oppImpact.matchedAdapterId,
              target: oppImpact.pool,
              tokenIn: oppImpact.tokenIn,
              tokenOut: oppImpact.tokenOut,
              amountIn: oppImpact.amountIn,
            }], { awaitTicks: true, maxTickPools: 1 });
            const refreshed = await applyVictimSwapLocallySettled(
              ctx.cache,
              oppImpact,
              prepareInput.baseBlock,
              localReadState,
              Math.max(1, oppDeadlineAtMs - Date.now()),
              strictSession,
            );
            if (!refreshed.ok) {
              lastTerminalState = "sim-revert";
              lastTerminalError =
                `victim runtime ${refreshed.familyId}/${refreshed.stage} failed: ` +
                refreshed.reason;
              emitPipelineDropped(
                "overlay",
                "victim_runtime_family_failed",
                lastTerminalError,
                { plans: plans.length },
              );
              deps.recordFinalState(lastTerminalState, lastTerminalError);
              continue;
            }
            localVictimApply = refreshed.value;
          }
        } catch (err) {
          console.log(
            `[searcher/live] victim-apply seed failed, falling back to revm overlay: ` +
              `${err instanceof Error ? err.message : String(err)}`.slice(0, 160),
          );
        }
      }
      if (localVictimApply) {
        deps.segMark("victimApply");
        console.log(
          `[searcher/live] victim-apply local ${oppImpact.matchedAdapterId} ` +
            `${oppImpact.pool.slice(0, 10)} amountOut=${localVictimApply.amountOut} ` +
            `${Date.now() - applyStarted}ms`,
        );
      } else {
        console.log(
          `[searcher/live] victim-apply unavailable for ${oppImpact.matchedAdapterId} ` +
            `${oppImpact.pool.slice(0, 10)}, falling back to revm overlay`,
        );
      }
    }

    if (
      localVictimApply &&
      ctx.config.liveBackend !== "rpc" &&
      ctx.liveBackend.warmPrepareState &&
      process.env.SEARCHER_REVM_JIT_WARM_CURRENT !== "0"
    ) {
      const warmStarted = Date.now();
      jitWarmCurrent = ctx.liveBackend
        .warmPrepareState({
          ...prepareInput,
          postImpact: localVictimApply.postImpact,
        })
        .then(() => {
          console.log(
            `[searcher/live] jit warm current ${localVictimApply!.postImpact.kind} ` +
              `${oppImpact?.pool.slice(0, 10) ?? "n/a"} ${Date.now() - warmStarted}ms`,
          );
        })
        .catch((err) => {
          console.log(
            `[searcher/live] jit warm current failed: ` +
              `${err instanceof Error ? err.message : String(err)}`.slice(0, 160),
          );
        });
    }

    let preparedSourceBlockHash: string | null = null;
    let useConfiguredBackend = ctx.config.liveBackend === "rpc" || localVictimApply !== null;
    if (!localVictimApply && ctx.config.liveBackend !== "rpc" && supportsConfiguredBackend) {
      try {
        const prepared = await ctx.liveBackend.prepareVictimState(prepareInput);
        preparedSourceBlockHash = prepared.blockHash ?? null;
        deps.segMark("overlay");
        useConfiguredBackend = true;
      } catch (err) {
        ctx.counters.revmErrors++;
        const message = err instanceof Error ? err.message : String(err);
	        if (isBalanceSlotMissingMessage(message)) {
	          lastTerminalState = "no-profitable-quote";
	          lastTerminalError = message;
          console.log(
            `[searcher/live] revm prepare skipped (balance slot missing, no anvil fallback): ` +
              `${message.slice(0, 160)}`,
	          );
	          emitPipelineDropped("overlay", "balance_slot_missing", lastTerminalError, { plans: plans.length });
	          deps.recordFinalState(lastTerminalState, lastTerminalError);
	          continue;
	        }
        lastTerminalState = "sim-revert";
        lastTerminalError = `revm prepare failed: ${message}`;
	        console.log(
	          `[searcher/live] revm prepare skipped (no anvil fallback): ` +
	            `${message.slice(0, 160)}`,
	        );
	        emitPipelineDropped("overlay", "revm_prepare_failed", lastTerminalError, { plans: plans.length });
	        deps.recordFinalState(lastTerminalState, lastTerminalError);
	        continue;
	      }
    }
    if (!localVictimApply && (ctx.config.liveBackend === "rpc" || !useConfiguredBackend) && fixturePath === "hash-only") {
      if (!oppImpact) throw new Error("hash-only fallback missing impact");
      try {
        await ensureHintFork(latestBlock);
        if (exactPostImpact) {
          const overrides = await applyPostImpactOverridesToAnvil(ctx.state, exactPostImpact);
          console.log(
            `[searcher/live] anvil exact ${exactPostImpact.kind} post-state overlay ` +
              `${postImpactSeedSummary(exactPostImpact)} overrides=${overrides}`,
          );
        } else {
          await replayVictimSwapOnAnvil(
            ctx.state,
            oppImpact,
            strictSession,
            Math.max(1, oppDeadlineAtMs - Date.now()),
          );
        }
        await prepareForkExecutor(ctx.state.provider, ctx.config.wallet.address, ctx.config.botvmAddress);
      } catch (err) {
        const strictEdge = strictSession.edges.find((edge) =>
          edge.adapterId === oppImpact.matchedAdapterId &&
          edge.target.toLowerCase() === oppImpact.pool.toLowerCase()
        );
        const familyId = strictEdge === undefined
          ? oppImpact.matchedAdapterId
          : strictSession.familyIdForEdge(strictEdge);
        const message = err instanceof Error ? err.message : String(err);
        lastTerminalState = "sim-revert";
        lastTerminalError =
          `victim runtime ${familyId} failed: ${message}`;
        emitPipelineDropped(
          "overlay",
          "victim_runtime_family_failed",
          lastTerminalError,
          { plans: plans.length },
        );
        deps.recordFinalState(lastTerminalState, lastTerminalError);
        continue;
      }
      deps.segMark(exactPostImpact ? "anvilExactOverlay" : "anvilOverlay");
    }
    if (!localVictimApply && (ctx.config.liveBackend === "rpc" || !useConfiguredBackend) && fixturePath === "mined") {
      await ensureHintFork(sourceMeta.eventBlockNumber, true);
      await prepareForkExecutor(ctx.state.provider, ctx.config.wallet.address, ctx.config.botvmAddress);
      deps.segMark("anvilMined");
    }
    const solveProbe = useConfiguredBackend ? ctx.liveBackend : ctx.simulator;
    // In revm/hybrid mode the anvil fork is never started, so route the solver's
    // state reads (PoolStateCache warm-up + quoter fallback) through the live
    // backend's warm post-victim overlay. This is what makes path-B local math
    // run against the shifted state instead of re-faulting slots or bypassing the
    // cache entirely via a separate quote authority. rpc mode keeps the anvil
    // state backend; exact/execution authority still belongs to strictSession.
    const useRevmReadState = useConfiguredBackend && ctx.config.liveBackend !== "rpc" && !localVictimApply;
    ctx.cache.beginHint(
      prepareInput.baseBlock,
      localVictimApply || exactPostImpact
        ? { postImpact: [localVictimApply?.postImpact ?? exactPostImpact!] }
        : oppImpact ? [oppImpact.pool] : [],
    );
    const solveState = useRevmReadState
      ? revmReadState(ctx.state, ctx.liveBackend)
      : localVictimApply
        ? blockReadState(ctx.state, ctx.provider, prepareInput.baseBlock)
      : ctx.state;

    let candidatesTried = 0;
    let skipPostSolverDrop = false;
    console.log(`[searcher/live] backrun quote pipeline workers=${ctx.config.solverQuoteConcurrency} candidates=${plans.length} cap=${ctx.config.maxCandidatesPerOpp}`);
    let pipelineCompleted = true;
    try {
      pipelineCompleted = await runBackrunCandidatePipeline({
        plans,
        maxCandidates: ctx.config.maxCandidatesPerOpp,
        concurrency: ctx.config.solverQuoteConcurrency,
        solver: ctx.solver,
        state: solveState,
        executor: solveProbe.executor,
        signal: ctx.sourceControl.signal,
        deadlineAtMs: oppDeadlineAtMs,
        solverDeadlineMs: ctx.config.solverDeadlineMs,
        options: {
          gssMaxTries: ctx.config.gssMaxTries,
          finalSimTopN: ctx.config.finalSimTopN,
          quoteProfitFloorBps: ctx.config.quoteProfitFloorBps,
          quoteSafetyBps: ctx.config.quoteSafetyBps,
          quoteToleranceRawUnits: ctx.config.quoteToleranceRawUnits,
          cache: ctx.cache,
          strictSession,
          runtimeEvidence: Object.freeze([]),
        },
        onQuoteStart: () => { ctx.counters.solverEntered++; candidatesTried++; },
        consume: async (candidate, quoted, index, signal) => {
          signal.throwIfAborted();
          console.log(`[searcher/live] backrun quote ready rank=${index + 1} elapsedMs=${quoted.elapsedMs.toFixed(2)} remainingMs=${oppDeadlineAtMs - Date.now()}`);
          try {
            if (!quoted.ok) throw quoted.error;
            ctx.counters.solverSuccess++;
            deps.segMark("solve");
            let positiveSimulationSeen = false;
            for (const resolved of quoted.finalists) {
              if (positiveSimulationSeen) break;
              signal.throwIfAborted();
              if (Date.now() >= oppDeadlineAtMs) throw new Error("backrun final simulation deadline elapsed");
        // Quote-only workers never simulate. This single final simulation owns
        // actual profit, repayment and EV; no quote result can authorize submit.
        if (localVictimApply && useConfiguredBackend && ctx.config.liveBackend !== "rpc") {
          if (!shouldRunFinalVerify(
            resolved.netProfit,
            resolved.flashAmount,
            ctx.config.finalVerifyFloorBps,
          )) {
            ctx.counters.finalVerifySkipped++;
            lastTerminalState = "no-profitable-quote";
            lastTerminalError =
              `quoteProfit ${resolved.netProfit} below final verify floor ` +
              `${ctx.config.finalVerifyFloorBps}bps`;
	            console.log(
	              `[searcher/live] final verify skipped: ${lastTerminalError}`,
	            );
	            emitPipelineDropped("final_verify", "below_final_verify_floor", lastTerminalError, {
	              pathId: resolvedRouteSummary(resolved.root),
	              templateId: candidate.templateName,
	              plans: plans.length,
	            });
	            deps.recordFinalState(lastTerminalState, lastTerminalError);
	            continue;
	          }
          try {
            if (jitWarmCurrent) {
              const waitStarted = Date.now();
              await jitWarmCurrent;
              const waited = Date.now() - waitStarted;
              if (waited > 50) console.log(`[searcher/live] jit warm wait ${waited}ms`);
            }
            const prepared = await ctx.liveBackend.prepareVictimState({
              ...prepareInput,
              postImpact: localVictimApply.postImpact,
            });
            preparedSourceBlockHash = prepared.blockHash ?? null;
            deps.segMark("finalOverlay");
          } catch (err) {
            ctx.counters.revmErrors++;
            const message = err instanceof Error ? err.message : String(err);
            lastTerminalState = "sim-revert";
            lastTerminalError = `final overlay failed: ${message}`;
	            console.log(
	              `[searcher/live] final overlay failed after local victim-apply: ` +
	                `${message.slice(0, 160)}`,
	            );
	            emitPipelineDropped("overlay", "final_overlay_failed", lastTerminalError, {
	              pathId: resolvedRouteSummary(resolved.root),
	              templateId: candidate.templateName,
	              plans: plans.length,
	            });
	            deps.recordFinalState(lastTerminalState, lastTerminalError);
	            continue;
	          }
        }
        signal.throwIfAborted();
        if (Date.now() >= oppDeadlineAtMs) throw new Error("backrun final simulation deadline elapsed");
        const sim = useConfiguredBackend
          ? (ctx.liveBackend.finalVerify
              ? await ctx.liveBackend.finalVerify(resolved)
              : await ctx.liveBackend.simulate(resolved))
          : await ctx.simulator.simulate(resolved);
        signal.throwIfAborted();
        if (Date.now() >= oppDeadlineAtMs) throw new Error("backrun final simulation deadline elapsed");
        const historicalSimEvidence = ctx.historicalExecutionMode
          ? assertBackrunSourceSimulation(sim, simulationSource) : undefined;
        if (hint.source === "mempool") ctx.counters.mempoolToSim++;
        emitEvent({
          type: "simulation_result",
          opportunity_id: opportunityId,
          target_block: sourceMeta.eventBlockNumber,
          victim_hash: sourceMeta.victimTxHash,
          path_id: resolvedRouteSummary(resolved.root),
          template_id: candidate.templateName,
          ok: sim.success && sim.netProfit > 0n,
          simulated_profit: sim.netProfit.toString(),
          profit_token: resolved.profitToken,
          gas_estimate: sim.gasUsed.toString(),
          failure_reason: sim.success ? undefined : sim.revertReason,
        });
        if (sim.success && sim.netProfit > 0n) {
          ctx.counters.simSuccess++;
          if (ctx.config.liveBackend === "rpc" || ctx.config.liveBackend === "hybrid") {
            ctx.counters.rpcVerifySuccess++;
          }
          if (ctx.config.liveBackend === "revm" || ctx.config.liveBackend === "hybrid") {
            ctx.counters.revmSimSuccess++;
          }
        }
        // The flash loan must repay (enforced by the assert-balance guard), so a
        // successful sim with positive profit guarantees token profit > 0. Gas
        // economics are the builder's concern — we submit with expectedProfit.
        if (!sim.success) {
          ctx.counters.simReverts++;
          lastTerminalState = "sim-revert";
          lastTerminalError = sim.revertReason;
          console.log(
            `[searcher/live] final sim rejected: ` +
              `quoteProfit=${resolved.netProfit} finalProfit=${sim.netProfit} ` +
              `flashAmount=${resolved.flashAmount} profitToken=${resolved.profitToken} ` +
              `route=${resolvedRouteSummary(resolved.root)} ` +
              `reason=${sim.revertReason ?? "no-positive-profit"}`,
          );
          deps.recordFinalState("sim-revert", sim.revertReason, sim);
          continue;
        }
        // Strictly positive profit required to submit — a closed-loop flash arb
        // that returns < flashAmount cannot repay the flash (reverts at repayment,
        // so sim.success is already false here), so a "losing bundle" is physically
        // impossible. The quote-profit floor only widens phase-1 admission to catch
        // quotes the safety haircut made pessimistically-negative but that sim
        // positive; it does NOT relax this gate.
        if (sim.netProfit <= 0n) {
          ctx.counters.finalVerifyFailed++;
          lastTerminalState = "final-verify-failed";
          lastTerminalError = `non-positive final profit ${sim.netProfit}`;
          deps.recordFinalState("final-verify-failed", lastTerminalError, sim);
          continue;
        }

        // Like blockscan, a positive executed finalist terminates this quote set;
        // revert/non-positive results retain the original top-N fallback order.
        positiveSimulationSeen = true;

        // Real-victim / hash-only gate (Fix A): approximate hash-only bundles
        // reconstruct the pending swap with a SYNTHETIC overlay (whale swaps
        // impact.amountIn), which can inflate the sim and over-size the builder
        // payment. Real-victim bundles carry rawTx; exact hash-only overlays use
        // event-derived post-state but still have no landed order to backrun, so
        // exact-overlay MEV-Share submit requires its own explicit override.
        const allowApproxHashOnlySubmit = !overlayExact && ctx.config.allowHashOnlySubmit;
        if (
          !hashOnlySubmitDecision(
            Boolean(sourceMeta.victimRawTx),
            overlayExact,
            allowApproxHashOnlySubmit,
            ctx.config.allowHashOnlyMevShareSubmit,
          )
        ) {
          ctx.counters.finalVerifySkipped++;
          lastTerminalState = "no-profitable-quote";
          const hashOnlyDropReason = overlayExact
            ? "hash_only_unmatchable"
            : "hash_only_unverifiable";
          lastTerminalError = overlayExact
            ? `hash-only unmatchable (exact overlay has no landed order) route=${resolvedRouteSummary(resolved.root)}`
            : `hash-only unverifiable (no real victim or exact overlay) route=${resolvedRouteSummary(resolved.root)}`;
          console.log(`[searcher/live] skip hash-only submit: ${lastTerminalError}`);
          emitPipelineDropped("submit_gate", hashOnlyDropReason, lastTerminalError, {
            pathId: resolvedRouteSummary(resolved.root),
            templateId: candidate.templateName,
            plans: plans.length,
          });
          deps.recordFinalState(lastTerminalState, lastTerminalError, sim);
          continue;
        }

        // Upper-ratio sanity guard; a high ratio alone does not prove that a
        // simulation is wrong. The configurable ceiling defaults to 100%;
        // source, execution and net-EV checks remain independently required.
        if (
          resolved.flashAmount > 0n &&
          sim.netProfit * 10000n > resolved.flashAmount * ctx.config.maxProfitBpsOfFlash
        ) {
          ctx.counters.finalVerifyFailed++;
          lastTerminalState = "final-verify-failed";
          lastTerminalError =
            `phantom profit ${sim.netProfit} > ${ctx.config.maxProfitBpsOfFlash}bps of ` +
            `flash ${resolved.flashAmount} route=${resolvedRouteSummary(resolved.root)}`;
	          console.log(`[searcher/live] reject phantom: ${lastTerminalError}`);
	          emitPipelineDropped("submit_gate", "phantom_profit", lastTerminalError, {
	            pathId: resolvedRouteSummary(resolved.root),
	            templateId: candidate.templateName,
	            plans: plans.length,
	          });
	          deps.recordFinalState("final-verify-failed", lastTerminalError, sim);
	          continue;
	        }

        // Value the profit in ETH, then apply a scale-invariant haircut to absorb
        // sim-vs-real error. The discounted figure drives BOTH the EV gate AND the
        // bribe size — so we never gate or bribe off an over-estimate (this also
        // damps the adverse-selection: we'd otherwise overbribe exactly the bundles
        // we most over-estimated, and win the losers). Calibrate the haircut from
        // the reconciliation of landed txs (real profit vs the logged sim profit).
        const backrunEvGasUsed =
          sim.gasUsed > 0n && canPayBribeViaCoinbase(ctx.config.bribePaymentMode, resolved.profitToken)
            ? sim.gasUsed + COINBASE_SWEEP_GAS_OVERHEAD
            : sim.gasUsed;
        const ev = await evaluateEv(
          ctx.historicalExecutionMode ? ctx.state.provider : ctx.provider,
          resolved.profitToken,
          sim.netProfit,
          backrunEvGasUsed,
          ctx.config,
          ctx.profitTokenValuation,
          prepareInput.baseBlock,
          executionSource.feeEnvironment,
        );
        signal.throwIfAborted();
        if (ctx.historicalExecutionMode) {
          if (!ev.feeStateAvailable || !ev.gasMeasurementAvailable ||
              ev.sourceBlockHash !== simulationSource.hash ||
              ev.maxBaseFeePerGas.toString() !== historicalSimEvidence?.baseFeePerGas) {
            throw new Error("historical backrun EV source/fee mismatch");
          }
          ctx.onHistoricalEv?.({ evaluation: ev, source: simulationSource, resolved, sim });
        }
        const {
          valuationAvailable,
          gasMeasurementAvailable,
          feeStateAvailable,
          sourceBlockHash,
          ethUsd,
          ethUsdRoundId,
          ethUsdUpdatedAt,
          expectedProfitEth,
          gasUnits,
          maxBaseFeePerGas,
          gasCostEth,
          bidEth,
          netEvWei,
        } = ev;
        const evEvent = {
          expected_profit_eth: expectedProfitEth.toString(),
          gas_cost_eth: gasCostEth.toString(),
          bid_eth: bidEth.toString(),
          net_ev_wei: netEvWei.toString(),
          eth_usd: ethUsd,
          eth_usd_round_id: ethUsdRoundId?.toString() ?? null,
          eth_usd_updated_at: ethUsdUpdatedAt?.toString() ?? null,
          max_base_fee_per_gas: maxBaseFeePerGas.toString(),
          decision_parent_hash: ctx.config.evGate
            ? sourceBlockHash
            : prepareBaseBlockHash,
        };

        if (
          ctx.config.evGate &&
          (
            ev.sourceBlockHash === null ||
            ev.sourceBlockHash !== prepareBaseBlockHash ||
            (
              preparedSourceBlockHash !== null &&
              preparedSourceBlockHash !== ev.sourceBlockHash
            )
          )
        ) {
          ctx.counters.finalVerifySkipped++;
          lastTerminalState = "no-profitable-quote";
          lastTerminalError =
            `EV/simulation source hash mismatch expected=${prepareBaseBlockHash} ` +
            `prepared=${preparedSourceBlockHash ?? "unreported"} ` +
            `ev=${ev.sourceBlockHash ?? "missing"}`;
          emitPipelineDropped("submit_gate", "stale_ev_state", lastTerminalError, {
            pathId: resolvedRouteSummary(resolved.root),
            templateId: candidate.templateName,
            plans: plans.length,
            ev: evEvent,
          });
          deps.recordFinalState(lastTerminalState, lastTerminalError, sim);
          continue;
        }

        if (ctx.config.evGate && !valuationAvailable) {
          ctx.counters.finalVerifySkipped++;
          lastTerminalState = "no-profitable-quote";
          lastTerminalError = `unpriceable profit token ${resolved.profitToken}`;
          console.log(`[searcher/live] skip unpriceable: ${lastTerminalError}`);
          emitPipelineDropped("submit_gate", "unpriceable_profit_token", lastTerminalError, {
            pathId: resolvedRouteSummary(resolved.root),
            templateId: candidate.templateName,
            plans: plans.length,
            ev: evEvent,
          });
          deps.recordFinalState(lastTerminalState, lastTerminalError, sim);
          continue;
        }
        if (ctx.config.evGate && !gasMeasurementAvailable) {
          ctx.counters.finalVerifySkipped++;
          lastTerminalState = "no-profitable-quote";
          lastTerminalError = "EV gate: final simulation did not measure gas";
          emitPipelineDropped("submit_gate", "missing_gas_estimate", lastTerminalError, {
            pathId: resolvedRouteSummary(resolved.root),
            templateId: candidate.templateName,
            plans: plans.length,
            ev: evEvent,
          });
          deps.recordFinalState(lastTerminalState, lastTerminalError, sim);
          continue;
        }
        if (ctx.config.evGate && !feeStateAvailable) {
          ctx.counters.finalVerifySkipped++;
          lastTerminalState = "no-profitable-quote";
          lastTerminalError = `EV gate: source block ${prepareInput.baseBlock} fee state unavailable`;
          emitPipelineDropped("submit_gate", "missing_fee_state", lastTerminalError, {
            pathId: resolvedRouteSummary(resolved.root),
            templateId: candidate.templateName,
            plans: plans.length,
            ev: evEvent,
          });
          deps.recordFinalState(lastTerminalState, lastTerminalError, sim);
          continue;
        }

        const creditLiveMarkerPath =
          process.env.SEARCHER_CREDIT_LIVE_MARKER_PATH ?? DEFAULT_CREDIT_LIVE_MARKER_PATH;
        const standingGuard = evaluateStandingGuard(
          candidate.tokenPath.edges,
          creditLiveMarkerPath,
        );
        const containsStandingPosition = standingGuard.containsStandingPosition;
        if (!standingGuard.allowed) {
          ctx.counters.finalVerifySkipped++;
          lastTerminalState = "no-profitable-quote";
          lastTerminalError = standingGuard.reason === "edge_taxonomy_inconsistent"
            ? "standing guard: edge taxonomy inconsistent"
            : `standing position unauthorized: marker missing ${creditLiveMarkerPath}`;
          console.log(`[searcher/live] reject standing-position: ${lastTerminalError}`);
          emitPipelineDropped("submit_gate", standingGuard.reason, lastTerminalError, {
            pathId: resolvedRouteSummary(resolved.root),
            templateId: candidate.templateName,
            plans: plans.length,
          });
          deps.recordFinalState(lastTerminalState, lastTerminalError, sim);
          continue;
        }

        // Net-EV gate and signer share the exact EIP-1559 fee derived from the
        // source block. Zero retained profit is not +EV.
        if (ctx.config.evGate) {
          if (netEvWei <= ctx.config.minNetEth) {
            ctx.counters.finalVerifySkipped++;
            lastTerminalState = "no-profitable-quote";
            lastTerminalError =
              `EV gate: net ${netEvWei} <= ${ctx.config.minNetEth} ` +
              `(profitEth=${expectedProfitEth} gas=${gasCostEth} bribe=${bidEth} ` +
              `token=${resolved.profitToken.slice(0, 10)})`;
	            console.log(`[searcher/live] skip below-EV: ${lastTerminalError}`);
	            emitPipelineDropped("submit_gate", "below_ev_gate", lastTerminalError, {
	              pathId: resolvedRouteSummary(resolved.root),
	              templateId: candidate.templateName,
	              plans: plans.length,
	              ev: evEvent,
	            });
	            deps.recordFinalState(lastTerminalState, lastTerminalError, sim);
	            continue;
	          }
          console.log(
            `[searcher/live] EV ok: net=${ethers.formatEther(netEvWei)} ETH ` +
              `profitEth=${ethers.formatEther(expectedProfitEth)} gas=${ethers.formatEther(gasCostEth)} ` +
              `bribe=${ethers.formatEther(bidEth)} ethUsd=${ethUsd ?? "n/a"} ` +
              `targetBaseFee=${maxBaseFeePerGas}`,
          );
        }

        if (ctx.historicalExecutionMode) {
          deps.recordFinalState(netEvWei > ctx.config.minNetEth ? "would-submit" : "no-profitable-quote",
            "historical read-only: submission disabled", sim);
          continue;
        }
        const latestAtSubmit = await readUncachedLatestBlock(ctx.provider);
        if (
          latestAtSubmit.number !== prepareInput.baseBlock ||
          latestAtSubmit.hash !== prepareBaseBlockHash ||
          (
            ctx.config.evGate &&
            sourceBlockHash !== prepareBaseBlockHash
          )
        ) {
          const error =
            `EV source block ${prepareInput.baseBlock} is stale at ` +
            `head=${latestAtSubmit.number} expectedHash=${prepareBaseBlockHash} ` +
            `evHash=${sourceBlockHash ?? "not-required"} canonicalHash=${latestAtSubmit.hash}`;
          emitPipelineDropped("submit_gate", "stale_ev_state", error, {
            pathId: resolvedRouteSummary(resolved.root),
            templateId: candidate.templateName,
            plans: plans.length,
            ev: evEvent,
          });
          deps.recordFinalState("no-profitable-quote", error, sim);
          continue;
        }
        const targetBlock = prepareInput.baseBlock + 1;
        signal.throwIfAborted();
        if (Date.now() >= oppDeadlineAtMs) throw new Error("backrun submission deadline elapsed");
        const decision = ctx.submissionCoordinator.offer({
          strategy: "backrun",
          opportunityId,
          targetBlock,
          netEvWei,
          deadlineAtMs: oppDeadlineAtMs,
        });
        if (!decision.admit) {
          emitPipelineDropped("submit_gate", decision.reason, undefined, {
            pathId: resolvedRouteSummary(resolved.root),
            templateId: candidate.templateName,
            plans: plans.length,
          });
          deps.recordFinalState(lastTerminalState, lastTerminalError, sim);
          continue;
        }
        ctx.counters.submitAttempts++;
        const results = await ctx.bundleRouter.submit({
          profitToken: resolved.profitToken,
          victimTxHash: sourceMeta.victimTxHash,
          victimRawTx: sourceMeta.victimRawTx,
          mode: sourceMeta.submissionMode,
          backrunCalldata: sim.calldata,
          targetBlock,
          expectedProfit: sim.netProfit,
          expectedProfitEth,
          bribeBps: ctx.config.bribeBps,
          bribeWei: bidEth,
          maxBaseFeePerGas,
          gasUsed: gasUnits,
          safety: { leavesStandingPosition: containsStandingPosition, authorized: standingGuard.allowed },
        });
        ctx.counters.accepted += results.filter((r) => r.accepted).length;
        const bundleHash = results.find((r) => r.bundleHash)?.bundleHash;
        const backrunTxHash = results.find((r) => r.backrunTxHash)?.backrunTxHash;
        const mode = sourceMeta.submissionMode === "standalone"
          ? "standalone eth_sendBundle"
          : sourceMeta.victimRawTx ? "eth_sendBundle" : "mev_sendBundle";
        console.log(
          `[searcher/live] submitted via ${mode} targetBlock=${targetBlock} ` +
            `profit=${sim.netProfit} route=${resolvedRouteSummary(resolved.root)}` +
            `${bundleHash ? ` bundleHash=${bundleHash}` : ""}`,
        );
        if (backrunTxHash) {
          emitEvent({
            type: "bundle_submitted",
            opportunity_id: opportunityId,
            target_block: sourceMeta.eventBlockNumber,
            submission_target_block: targetBlock,
            victim_hash: sourceMeta.victimTxHash,
            mode,
            path_id: resolvedRouteSummary(resolved.root),
            template_id: candidate.templateName,
            simulated_profit: sim.netProfit.toString(),
            simulated_profit_eth: expectedProfitEth.toString(),
            bid: bidEth.toString(),
            gas_cost_eth: gasCostEth.toString(),
            net_ev_wei: netEvWei.toString(),
            eth_usd: ethUsd,
            eth_usd_round_id: ethUsdRoundId?.toString() ?? null,
            eth_usd_updated_at: ethUsdUpdatedAt?.toString() ?? null,
            max_base_fee_per_gas: maxBaseFeePerGas.toString(),
            decision_parent_hash: ctx.config.evGate
              ? sourceBlockHash
              : prepareBaseBlockHash,
            tx_hash: backrunTxHash,
            calldata_hash: ethers.keccak256(sim.calldata),
            builders_sent: results.map((r) => r.builder),
            bundle_hash: bundleHash,
            accepted: results.filter((r) => r.accepted).length,
          });
        }
        if (backrunTxHash && results.some((r) => r.accepted)) {
          trackInclusion({
            provider: ctx.provider,
            backrunTxHash,
            opportunityId,
            targetBlock,
            watchBlocks: ctx.config.inclusionWatchBlocks,
            emit: emitEvent,
          });
        }
        deps.recordFinalState("would-submit", undefined, sim);
        return false;
            }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lastTerminalState = isTimeoutMessage(message) ? "quote-timeout" : "no-profitable-quote";
        lastTerminalError = message;
        if (lastTerminalState === "quote-timeout") ctx.counters.quoteTimeouts++;
        if (message.toLowerCase().includes("missing")) ctx.counters.missingState++;
	        console.log(
	          `[searcher/live] candidate failed: ` +
	            `${message}`.slice(0, 180),
	        );
          }
          return true;
        },
      });
    } catch (error) {
      ctx.sourceControl.signal.throwIfAborted();
      lastTerminalError = error instanceof Error ? error.message : String(error);
      lastTerminalState = isTimeoutMessage(lastTerminalError) ? "quote-timeout" : "no-profitable-quote";
      if (lastTerminalState === "quote-timeout") ctx.counters.quoteTimeouts++;
    }
    if (!pipelineCompleted) return;
    if (ctx.config.maxCandidatesPerOpp > 0 && plans.length > ctx.config.maxCandidatesPerOpp &&
        candidatesTried >= ctx.config.maxCandidatesPerOpp && Date.now() < oppDeadlineAtMs) {
      emitPipelineDropped("solver", "candidate-cap", lastTerminalError, { plans: plans.length });
      skipPostSolverDrop = true;
    }
    if (!skipPostSolverDrop) {
		      emitPipelineDropped("solver", lastTerminalState, lastTerminalError, { plans: plans.length });
		    }
		  }
  deps.recordFinalState(lastTerminalState, lastTerminalError);
}

async function readUncachedLatestBlock(
  provider: ethers.JsonRpcProvider,
  blockTag: "latest" | number = "latest",
): Promise<{ number: number; hash: string; feeObservation?: EvBlockObservation }> {
  const key = blockTag === "latest" ? "latest" : ethers.toQuantity(blockTag);
  let byTag = inFlightUncachedHeadReads.get(provider);
  const existing = byTag?.get(key);
  if (existing !== undefined) return existing;
  const pending = (async () => {
    const block = await provider.send("eth_getBlockByNumber", [key, false]) as {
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
    const number = ethers.toNumber(block.number), hash = block.hash.toLowerCase();
    const quantity = (value: unknown): bigint | undefined => typeof value === "string" &&
      /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(value) ? BigInt(value) : undefined;
    const timestamp = quantity(block.timestamp);
    const feeObservation = snapshotEvBlockObservation({ number, hash,
      timestamp: timestamp === undefined ? undefined : Number(timestamp),
      baseFeePerGas: quantity(block.baseFeePerGas), gasUsed: quantity(block.gasUsed), gasLimit: quantity(block.gasLimit),
    }, number, hash);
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
const inFlightUncachedHeadReads = new WeakMap<
  ethers.JsonRpcProvider,
  Map<string, Promise<{ number: number; hash: string; feeObservation?: EvBlockObservation }>>
>();

async function readLatestBlockAnchor(
  provider: ethers.JsonRpcProvider,
): Promise<{ number: number; hash: string; stateRoot: string }> {
  const block = await provider.send("eth_getBlockByNumber", ["latest", false]) as {
    number?: unknown;
    hash?: unknown;
    stateRoot?: unknown;
  } | null;
  if (
    typeof block?.number !== "string" ||
    typeof block.hash !== "string" ||
    typeof block.stateRoot !== "string" ||
    !ethers.isHexString(block.hash, 32) ||
    !ethers.isHexString(block.stateRoot, 32)
  ) {
    throw new Error("latest block response missing blind-run anchor fields");
  }
  return {
    number: ethers.toNumber(block.number),
    hash: block.hash.toLowerCase(),
    stateRoot: block.stateRoot.toLowerCase(),
  };
}

export interface BlockScanFinalSimEvTelemetry {
  readonly sourceBlock: number;
  readonly sourceBlockHash: string;
  readonly sourceGeneration: number;
  /** Runtime task wall time, including any resource admission/queue wait. */
  readonly simWallMs: number;
  readonly prepWallMs: number;
  readonly joinWallMs: number;
  /** Preparation start through final EV/source readiness; excludes the initial
   * head verification and later submission work. Never sum overlapping clocks. */
  readonly pipelineWallMs: number;
  readonly overlapMs: number;
  /** After the simulation task settles: remaining preparation, actual-profit
   * dependency fallback, final canonical read and pure EV arithmetic. */
  readonly remainingEVWaitMs: number;
  readonly canonicalCheckMs: number;
  readonly initialHeaderReused: boolean;
  readonly simulationFeeBasisUsed: boolean;
  readonly oraclePrefetched: boolean;
  readonly finalCanonicalCheckPerformed: boolean;
}

export async function maybeSubmitBlockScanAtomic(params: {
  /** Explicit read-only historical mode. Live callers retain the latest-head gate. */
  historicalReadOnly?: boolean;
  /** Only the explicit read-only historical caller may select source-block. */
  historicalExecutionMode?: "source-block";
  onHistoricalEv?: (input: { evaluation: Awaited<ReturnType<typeof evaluateEv>>; calldata: string }) => void;
  config: BlockScanAtomicPolicy;
  provider: ethers.JsonRpcProvider;
  finalSimulationRuntime: FinalSimulationWorkRuntime<
    ResolvedPlan,
    SimulationResult
  >;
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
  onSuccessfulSimulation?: (sample: Parameters<BlockScanAmountReference["recordSimulation"]>[0]) => void;
  profitTokenValuation: ProfitTokenValuation;
  sourceBlockHash: string;
  signal: AbortSignal;
  onFinalSimStart?: (startedAtMs: number) => void;
  /** Observation only; errors cannot alter the candidate or submission. */
  onFinalSimEvTelemetry?: (event: BlockScanFinalSimEvTelemetry) => void;
  collectBlindAudit: boolean;
  strategyVersions: {
    strategy_view_version: string;
    blockscan_view_hash: string;
  };
}): Promise<BlockScanAtomicResult> {
  if (params.historicalExecutionMode !== undefined &&
      (params.historicalExecutionMode !== "source-block" || !params.historicalReadOnly)) {
    throw new Error("source-block execution requires historical read-only mode");
  }
  if (params.historicalReadOnly && (!params.config.dryRun || params.config.blockScanSubmit)) {
    throw new Error("historical block-scan requires dry-run with submission disabled");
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
  let auditEv: BlindProductionOpportunityEvidence["ev"] | null =
    params.collectBlindAudit
      ? {
          executionStatus: "not_run",
          decision: "reject",
          reason: "not_reached",
        }
      : null;
  const recordAuditEv = (
    value: BlindProductionOpportunityEvidence["ev"],
  ): void => {
    if (collectBlindAudit) auditEv = value;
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
    const terminalAuditEv = auditEv?.reason === "not_reached"
      ? { ...auditEv, reason: decision }
      : auditEv;
    return {
      decision,
      submitted,
      submissionAttempted,
      profitMode: selectedProfitMode,
      terminalForQuoteSet,
      finalSimStatus,
      audit: auditSimulation && terminalAuditEv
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

  if (!shouldRunFinalVerify(
    resolved.netProfit,
    resolved.flashAmount,
    config.finalVerifyFloorBps,
  )) {
    const error =
      `quoteProfit ${resolved.netProfit} below final verify floor ` +
      `${config.finalVerifyFloorBps}bps`;
    console.log(`[searcher/blockscan] block=${sourceBlock} final verify skipped ring=${ring}: ${error}`);
    drop(sourceBlock + 1, "final_verify", "below_final_verify_floor", error);
    return finish("below_final_verify_floor");
  }

  const targetOffset = params.historicalExecutionMode === "source-block" ? 0 : 1;
  // A pass may only offer the child it simulated. The target also stays
  // unchanged in drop events so missed-block analysis names the original slot.
  const targetBlock = sourceBlock + targetOffset;
  const handleAtomicError = (err: unknown): BlockScanAtomicResult => {
    if (err instanceof RevmFatalError) throw err;
    if (signal.aborted) throw signal.reason ?? err;
    if (err instanceof BlockScanPassDeadlineError) {
      const reason = err.stage === "final simulation" ? "final_sim_deadline" : "ev_or_submit_deadline";
      recordAuditEv({ executionStatus: "not_run", decision: "reject", reason });
      drop(targetBlock, "deadline", reason, err.message);
      return finish(reason);
    }
    if (err instanceof FinalSimulationWorkRuntimeError) {
      const reason = err.failureCode === "timeout" ? "final_sim_deadline" : "final_sim_unresolved";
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
  // The shared deadline helper races its input. Own every new EV read until
  // the raw provider Promise settles, including a late fatal after cancellation.
  // Providers without abort support can therefore drain until their timeout.
  const ownEvRead = async <T>(work: Promise<T>, stage: string): Promise<T> => {
    try {
      return await awaitBlockScanDeadline(work, passDeadlineAtMs, stage, undefined, signal);
    } catch (error) {
      try { await work; } catch (lateError) {
        if (lateError instanceof RevmFatalError) throw lateError;
      }
      throw error;
    }
  };
  try {
    // A measured fee basis names the pinned parent; it is not a tip observation.
    // With it, check the real tip once *after* S5/valuation, before any result
    // can authorize EV, mark a route reverted, or be used for submission.
    const feeBasis = !params.historicalReadOnly && (config.evGate || config.bribeAllAboveGas || profitTokenValuation.source !== undefined)
      ? ethSimulateV1AmountFeeBasis(selectedBlockScanAmountSimulation(resolved),
        { number: sourceBlock, hash: sourceBlockHash, generation: sourceGeneration }) : null;
    let feeParent: EvBlockObservation | undefined;
    if (feeBasis) {
      feeParent = feeBasis.parent;
      simulationFeeBasisUsed = true;
    } else {
      const head = await awaitBlockScanDeadline(
        readUncachedLatestBlock(provider, params.historicalReadOnly ? sourceBlock : "latest"),
        passDeadlineAtMs, "source-head verification", undefined, signal,
      );
      if (head.number !== sourceBlock || head.hash !== sourceBlockHash.toLowerCase()) {
        const error = `stale source block ${sourceBlock} head=${head.number} forkHash=${sourceBlockHash} canonicalHash=${head.hash}`;
        console.log(`[searcher/blockscan] block=${sourceBlock} stale source ring=${ring}: ${error}`);
        drop(targetBlock, "final_verify", "blockscan_stale_state", error);
        return finish("blockscan_stale_state");
      }
      feeParent = head.feeObservation;
    }
    if (simRejects.has(routeId) || opp.seedEdges.some(edge => simRejects.hasPool(edge))) {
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
          return ownEvRead(params.historicalExecutionMode === "source-block"
            ? provider.send("eth_getBlockByNumber", [ethers.toQuantity(sourceBlock), false])
              .then(raw => raw ? parseBlockScanObservedHeader(raw, sourceBlock, 1n) : null)
            : provider.getBlock(tag), "EV source header preparation");
        },
        ...(typeof provider.call !== "function" && params.historicalExecutionMode !== "source-block" ? {} : {
          call: async (tx: { to: string; data: string; blockTag?: number }) => {
            checkEvActive();
            if (tx.blockTag !== sourceBlock) throw new Error("prepared valuation escaped its source");
            return ownEvRead(params.historicalExecutionMode === "source-block"
              ? provider.send("eth_call", [{ to: tx.to, data: tx.data }, { blockHash: sourceBlockHash, requireCanonical: true }])
              : provider.call(tx), "EV oracle preparation");
          },
        }),
      },
      profitToken: resolved.profitToken,
      profitHint: resolved.netProfit,
      policy: { ...config, profitMode: config.blockScanProfitMode },
      valuation: profitTokenValuation,
      sourceBlock,
      sourceBlockHash,
      feeEnvironment: params.historicalExecutionMode === "source-block" ? { mode: "source-block", sourceBlockHash } : undefined,
      initialParent: feeParent,
      checkActive: checkEvActive,
      onReadError: (error) => {
        if (error instanceof RevmFatalError || error instanceof BlockScanPassDeadlineError) throw error;
        checkEvActive();
      },
    }).finally(() => { prepFinishedAt = performance.now(); });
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
            source: Object.freeze({ number: sourceBlock, hash: sourceBlockHash, generation: sourceGeneration }),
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
    })().then(sim => {
      if (!sim.success || sim.netProfit <= 0n) preparationUseful = false;
      return sim;
    }, error => { preparationUseful = false; throw error; });
    // The existing runtime owns simulation cancellation/retirement. This join
    // additionally drains every EV read we started; a sibling cannot hide a
    // late source-integrity fault behind its ordinary failure.
    const [simulationResult, preparationResult] = await Promise.allSettled([simulation, evPreparation]);
    joinedAt = performance.now();
    for (const result of [simulationResult, preparationResult]) {
      if (result.status === "rejected" && result.reason instanceof RevmFatalError) throw result.reason;
    }
    // Cancellation can arrive while a failed simulation waits for its already
    // launched preparation to drain. Do not turn that cancellation into a revert.
    signal.throwIfAborted();
    if (simulationResult.status === "rejected") throw simulationResult.reason;
    if (preparationResult.status === "rejected" && preparationResult.reason instanceof BlockScanPassDeadlineError) {
      throw preparationResult.reason;
    }
    const sim = simulationResult.value;
    if (preparationResult.status === "fulfilled") {
      initialHeaderReused = preparationResult.value.initialHeaderReused;
      oraclePrefetched = preparationResult.value.oraclePrefetched;
    }
    let evaluatedEv: Awaited<ReturnType<typeof evaluateEv>> | undefined;
    if (params.historicalExecutionMode === "source-block" && sim.success) {
      const evidence = (sim as import("./simulator/source-block.js").SourceBlockSimulationResult).sourceBlockEvidence;
      if (!evidence || evidence.executionMode !== "source-block" || evidence.source.number !== sourceBlock ||
          evidence.source.hash !== sourceBlockHash.toLowerCase() || evidence.source.generation !== sourceGeneration ||
          !evidence.repaymentVerified || !evidence.conservationVerified) {
        throw new Error("source-block final simulation evidence missing or mismatched");
      }
      // Historical execution success is not a promise of positive profit.
      // Preserve that distinction when the existing final-profit gate rejects.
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
        latestAfterSim = await ownEvRead(
          readUncachedLatestBlock(provider, params.historicalReadOnly ? sourceBlock : "latest"),
          "post-simulation and EV source-head verification",
        );
        signal.throwIfAborted();
        finalCanonicalCheckPerformed = true;
        return latestAfterSim;
      } finally { canonicalCheckMs += Math.max(0, performance.now() - started); }
    };
    const profitableSim = sim.success && sim.netProfit > 0n;
    if (profitableSim) {
      if (preparationResult.status === "rejected") throw preparationResult.reason;
      // Preserve post-simulation EV wall time when preparation is the slower
      // sibling: its remaining join wait must not disappear from stage totals.
      timing.evStartedAtMs = timing.finalSimFinishedAtMs ?? Date.now();
      evStartedAt = simFinishedAt ?? performance.now();
      const atomicEvGasUsed =
        sim.gasUsed > 0n && canPayBribeViaCoinbase(config.bribePaymentMode, resolved.profitToken)
          ? sim.gasUsed + COINBASE_SWEEP_GAS_OVERHEAD
          : sim.gasUsed;
      evaluatedEv = await preparationResult.value.evaluate(sim.netProfit, atomicEvGasUsed, readDecisionHead)
        .finally(() => { evPreparedAt = performance.now(); });
    } else if (feeBasis) {
      // The exact transaction can change and S5 can return a fresh revert.
      // Never pollute the P filter (or attribute the failure) from a stale block.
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
        drop(
          targetBlock,
          "final_verify",
          "blockscan_stale_after_sim",
          error,
        );
        return finish("blockscan_stale_after_sim");
      }
      if (feeBasis) {
        const parent = latestAfterSim.feeObservation, pinned = feeBasis.parent;
        // The target fee in simulateV1 is a block override, not a receipt from
        // the future. Verify its inputs on the genuine canonical read we owe
        // anyway; a partial/malformed or contradictory header is not proof.
        if (!parent || parent.timestamp !== pinned.timestamp || parent.baseFeePerGas !== pinned.baseFeePerGas ||
            parent.gasUsed !== pinned.gasUsed || parent.gasLimit !== pinned.gasLimit ||
            feeBasis.targetBlock !== targetBlock || (evaluatedEv && (!evaluatedEv.feeStateAvailable ||
              evaluatedEv.maxBaseFeePerGas !== feeBasis.targetBaseFeePerGas))) {
          const reason = "blockscan_sim_fee_mismatch";
          drop(targetBlock, "final_verify", reason, "simulated fee basis disagrees with canonical source or EV target");
          return finish(reason);
        }
      }
    }
    if (profitableSim) {
      finalSimStatus = "succeeded";
      // Record before EV can reject a gas-expensive but successfully executed
      // route. Reuse the source/hash check above; no extra RPC for sizing.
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
      const rememberedRevert = simRejects.record(routeId, sim, { amount: resolved.flashAmount, p });
      if (rememberedRevert) await params.poolRevertAttributor?.record({
        source: { number: sourceBlock, hash: sourceBlockHash, generation: sourceGeneration },
        edges: opp.seedEdges, p, trials: [{ plan: resolved, sim }], signal, deadlineAtMs: passDeadlineAtMs,
      });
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
      resolved.flashAmount > 0n &&
      sim.netProfit * 10000n > resolved.flashAmount * config.maxProfitBpsOfFlash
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

    if (evaluatedEv === undefined) throw new Error("positive final simulation has no prepared EV result");
    const selected = selectBlockScanProfitEvaluation(evaluatedEv,
      { ...config, profitMode: config.blockScanProfitMode }, config.minNetEth);
    selectedProfitMode = selected.profitMode;
    const ev = selected.evaluation;
    if (params.historicalExecutionMode === "source-block" && ev.feeStateAvailable &&
        ev.maxBaseFeePerGas.toString() !== (sim as import("./simulator/source-block.js").SourceBlockSimulationResult).sourceBlockEvidence.baseFeePerGas) {
      throw new Error("source-block EV and execution fee disagree");
    }
    if (params.historicalReadOnly) params.onHistoricalEv?.({ evaluation: ev, calldata: sim.calldata });
    const {
      valuationAvailable,
      gasMeasurementAvailable,
      feeStateAvailable,
      sourceBlockHash: evSourceBlockHash,
      ethUsd,
      ethUsdRoundId,
      ethUsdUpdatedAt,
      expectedProfitEth,
      gasUnits,
      maxBaseFeePerGas,
      gasCostEth,
      bidEth,
      netEvWei,
    } = ev;
    recordAuditEv({
      executionStatus: "pass",
      decision: "allow",
      reason: config.evGate ? (selectedProfitMode === "positive-gross-profit" ? "positive_gross_profit_gate_pass" : "ev_gate_pass") : "ev_gate_disabled",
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
      drop(
        targetBlock,
        "submit_gate",
        "unpriceable_profit_token",
        error,
        evEvent,
      );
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
      (
        evSourceBlockHash === null ||
        evSourceBlockHash !== sourceBlockHash.toLowerCase()
      )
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
    const standingGuard = evaluateStandingGuard(
      opp.seedEdges,
      creditLiveMarkerPath,
    );
    const containsStandingPosition = standingGuard.containsStandingPosition;
    if (collectBlindAudit && auditSimulation) {
      auditSimulation = {
        ...auditSimulation,
        standingPosition: containsStandingPosition,
      };
    }
    // The marker authorizes LIVE standing-position submission. Explicitly
    // non-broadcast historical diagnostics can evaluate cash EV while keeping
    // the position visible. Taxonomy mismatches still fail closed.
    if (config.blockScanProfitMode === "positive-gross-profit" && containsStandingPosition) {
      recordAuditEv({ executionStatus: "pass", decision: "reject", reason: "standing_position_unauthorized" });
      drop(targetBlock, "submit_gate", "standing_position_unauthorized", "gross-profit requires an atomic route");
      return finish("standing_position_unauthorized");
    }
    if (!standingGuard.allowed && !(params.historicalReadOnly && params.historicalExecutionMode !== "source-block" &&
        standingGuard.reason === "standing_position_unauthorized")) {
      const error = standingGuard.reason === "edge_taxonomy_inconsistent"
        ? "standing guard: edge taxonomy inconsistent"
        : `standing position unauthorized: marker missing ${creditLiveMarkerPath}`;
      recordAuditEv({
        executionStatus: "pass",
        decision: "reject",
        reason: standingGuard.reason,
      });
      console.log(`[searcher/blockscan] block=${sourceBlock} reject standing-position ring=${ring}: ${error}`);
      drop(targetBlock, "submit_gate", standingGuard.reason, error);
      return finish(standingGuard.reason);
    }

    if (config.evGate) {
      const positiveGrossProfit = selectedProfitMode === "positive-gross-profit";
      // Final simulation success and positive raw profit were checked above.
      // This experiment changes economics only; gas, valuation, source and
      // position checks still apply, and the signer requires a matching permit.
      if (positiveGrossProfit ? expectedProfitEth <= 0n : netEvWei <= config.minNetEth) {
        const reason = positiveGrossProfit ? "non_positive_gross_profit_eth" : "below_ev_gate";
        const error =
          (positiveGrossProfit ? `positive-gross-profit gate: profitEth ${expectedProfitEth} <= 0 ` :
            `positive-ev gate: net ${netEvWei} <= ${config.minNetEth} `) +
          `(profitEth=${expectedProfitEth} gas=${gasCostEth} bribe=${bidEth} ` +
          `token=${resolved.profitToken.slice(0, 10)})`;
        recordAuditEv({
          executionStatus: "pass",
          decision: "reject",
          reason,
        });
        console.log(`[searcher/blockscan] block=${sourceBlock} profit gate rejected mode=${selectedProfitMode} ring=${ring}: ${error}`);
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

    if (!config.blockScanSubmit) {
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
        // A later candidate can add pool/route rejects while this fallback waits.
        if (simRejects.has(routeId) || opp.seedEdges.some(edge => simRejects.hasPool(edge))) {
          drop(targetBlock, "submit_gate", "sim_revert_seen_this_live");
          return finish("sim_revert_seen_this_live");
        }
        // EV already verified the canonical parent after final execution.
        // Offer only its original target, with no additional latest RPC:
        // if the builder misses that slot, this bundle expires there.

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
          maxBaseFeePerGas,
          gasUsed: gasUnits,
          safety: { leavesStandingPosition: containsStandingPosition, authorized: standingGuard.allowed },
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
      } catch (err) { return handleAtomicError(err); }
    };
    if (selectedProfitMode === "positive-gross-profit") {
      console.log(`[searcher/blockscan-profit-selection] ${JSON.stringify({
        sourceBlock, targetBlock, profitMode: selectedProfitMode, decision: "deferred-until-positive-ev-pass-completes", netEvWei: netEvWei.toString(),
      })}`);
      return { ...finish("gross_profit_fallback_deferred", false, false), deferredSubmission: {
        netEvWei, submit,
        discard(reason) {
          const decision = reason === "preferred_submitted" ? "positive_ev_preferred"
            : reason === "fallback_superseded" ? "gross_profit_fallback_superseded" : "gross_profit_fallback_cancelled";
          recordAuditEv({ executionStatus: "pass", decision: "reject", reason: decision });
          drop(targetBlock, "submit_gate", decision);
          return finish(decision);
        },
      } };
    }
    return await submit();
  } catch (err) {
    return handleAtomicError(err);
  } finally {
    if (pipelineStartedAt !== null && prepStartedAt !== null) {
      const end = evPreparedAt ?? joinedAt ?? performance.now();
      const event: BlockScanFinalSimEvTelemetry = Object.freeze({
        sourceBlock, sourceBlockHash: sourceBlockHash.toLowerCase(), sourceGeneration,
        simWallMs: timing.finalSimMs,
        prepWallMs: Math.max(0, (prepFinishedAt ?? end) - prepStartedAt),
        joinWallMs: Math.max(0, (joinedAt ?? end) - pipelineStartedAt),
        pipelineWallMs: Math.max(0, end - pipelineStartedAt),
        overlapMs: simStartedAt === null || simFinishedAt === null || prepFinishedAt === null ? 0
          : Math.max(0, Math.min(simFinishedAt, prepFinishedAt) - Math.max(simStartedAt, prepStartedAt)),
        remainingEVWaitMs: simFinishedAt === null ? 0 : Math.max(0, end - simFinishedAt),
        canonicalCheckMs, initialHeaderReused, simulationFeeBasisUsed, oraclePrefetched, finalCanonicalCheckPerformed,
      });
      try { console.log(`[searcher/final-sim-ev-pipeline] ${JSON.stringify(event)}`); } catch { /* Observation only. */ }
      try { params.onFinalSimEvTelemetry?.(event); } catch { /* Observation only. */ }
    }
  }
}

async function drainPendingVictimOutcomes(ctx: HandleCtx, currentHeadBlock: number): Promise<void> {
  const pending = ctx.pendingVictimOutcomes;
  if (pending.length === 0) return;

  let write = 0;
  for (let read = 0; read < pending.length; read++) {
    const entry = pending[read];
    if (!entry) continue;
    if (entry.targetBlock >= currentHeadBlock) {
      pending[write++] = entry;
      continue;
    }
    try {
      const receipt = await ctx.provider.getTransactionReceipt(entry.hash);
      ctx.victimSource.record(entry.sender, entry.targetBlock, receipt?.status === 1);
    } catch {
      pending[write++] = entry;
    }
  }
  pending.length = Math.min(write, MAX_PENDING_VICTIM_OUTCOMES);
}

function enqueuePendingVictimOutcome(
  pending: PendingVictimOutcome[],
  entry: PendingVictimOutcome,
): void {
  pending.push(entry);
  while (pending.length > MAX_PENDING_VICTIM_OUTCOMES) pending.shift();
}

export function createStageCounters(): StageCounters {
  return {
    hints: 0,
    impacts: 0,
    opportunities: 0,
    plans: 0,
    solverEntered: 0,
    solverSuccess: 0,
    revmSimSuccess: 0,
    rpcVerifySuccess: 0,
    simSuccess: 0,
    submitAttempts: 0,
    accepted: 0,
    expiredBeforeSolver: 0,
    quoteTimeouts: 0,
    simReverts: 0,
    finalVerifyFailed: 0,
    finalVerifySkipped: 0,
    missingState: 0,
    revmErrors: 0,
    pendingReceived: 0,
    pendingFilteredReceived: 0,
    mempoolOpportunitySeen: 0,
    mempoolToSim: 0,
    cuProxyRpcCalls: 0,
  };
}

function logStageCounters(counters: StageCounters): void {
  console.log(
    `[searcher/live] counters ` +
      `hints=${counters.hints} ` +
      `impacts=${counters.impacts} ` +
      `opportunities=${counters.opportunities} ` +
      `plans=${counters.plans} ` +
      `solverEntered=${counters.solverEntered} ` +
      `solverSuccess=${counters.solverSuccess} ` +
      `revmSimSuccess=${counters.revmSimSuccess} ` +
      `rpcVerifySuccess=${counters.rpcVerifySuccess} ` +
      `simSuccess=${counters.simSuccess} ` +
      `submitAttempts=${counters.submitAttempts} ` +
      `accepted=${counters.accepted} ` +
      `expiredBeforeSolver=${counters.expiredBeforeSolver} ` +
      `quoteTimeouts=${counters.quoteTimeouts} ` +
      `simReverts=${counters.simReverts} ` +
      `finalVerifyFailed=${counters.finalVerifyFailed} ` +
      `finalVerifySkipped=${counters.finalVerifySkipped} ` +
      `missingState=${counters.missingState} ` +
      `revmErrors=${counters.revmErrors} ` +
      `pendingReceived=${counters.pendingReceived} ` +
      `pendingFilteredReceived=${counters.pendingFilteredReceived} ` +
      `mempoolOpportunitySeen=${counters.mempoolOpportunitySeen} ` +
      `mempoolToSim=${counters.mempoolToSim} ` +
      `cuProxyRpcCalls=${counters.cuProxyRpcCalls}`,
  );
}

function counterSnapshot(counters: StageCounters): Record<string, number> {
  return { ...counters };
}

/**
 * A StateBackend whose reads (`call`) hit the live backend's warm post-victim
 * overlay instead of the anvil fork. In revm/hybrid mode the anvil fork is never
 * started, so this is what lets the solver's PoolStateCache warm path-B local
 * math (and the quoter's eth_call fallback) from the same shifted state the
 * daemon quotes/simulates against. Only `.call` is exercised by the solve path;
 * every other StateBackend member falls through to `base` via the prototype
 * chain. Falls back to `base` if the backend exposes no `call`.
 */
function revmReadState(base: StateBackend, backend: LiveStateBackend): StateBackend {
  if (!backend.call) return base;
  const call = backend.call.bind(backend);
  return Object.assign(Object.create(base) as StateBackend, {
    call: (req: { to: string; data: string; from?: string }) => call(req),
    // The prepared Revm API has no generic state-override value-delta
    // operation yet. Never fall through to an unrelated/dead Anvil fork.
    simulateTokenToNativeDelta: undefined,
  });
}

/**
 * Read-only StateBackend view pinned to a mainnet block. Local victim-apply
 * runs quote/search on post-impact cache for the touched pool and pre-victim
 * block reads for every untouched pool, avoiding revm overlay in the hot path.
 */
function blockReadState(
  base: StateBackend,
  provider: ethers.JsonRpcProvider,
  blockNumber: number,
): StateBackend {
  return Object.assign(Object.create(base) as StateBackend, {
    call: (req: { to: string; data: string; from?: string }) =>
      provider.call({
        to: req.to,
        data: req.data,
        from: req.from,
        blockTag: blockNumber,
      }),
    // This view is block-pinned for eth_call only; a base Anvil simulation
    // would execute against a different source and must fail closed.
    simulateTokenToNativeDelta: undefined,
  });
}

function opportunityIdFor(
  targetBlock: number,
  victimHash: string,
  opp: { affectedPools?: string[]; affectedTokens?: string[] },
): string {
  return makeOpportunityId({
    targetBlock,
    victimHash,
    pool: opp.affectedPools?.[0],
    tokens: opp.affectedTokens,
  });
}

function resolvedRouteSummary(root: ResolvedPlanNode): string {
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

/**
 * Recent longtail warm lane. Pinned pools are handled in a separate lane, so
 * they are excluded here; otherwise high-frequency bluechip paths crowd out the
 * just-seen longtail pools we are trying to catch on their second/third swap.
 */
export class RecentWarmTracker {
  private hops = new Map<string, { hop: QuoteRequest; count: number; lastSeenBlock: number }>();

  constructor(private readonly ttlBlocks: number) {}

  get ttl(): number {
    return this.ttlBlocks;
  }

  record(
    hop: QuoteHop,
    amountIn: bigint,
    blockNumber: number,
    excludeTargets: Set<string>,
  ): void {
    if (amountIn <= 0n) return;
    if (excludeTargets.has(hop.target.toLowerCase())) return;
    const key = quoteHopIdentityKey(hop);
    const existing = this.hops.get(key);
    if (existing) {
      existing.count++;
      existing.hop.amountIn = amountIn;
      existing.lastSeenBlock = blockNumber;
    } else {
      this.hops.set(key, { hop: { ...hop, amountIn }, count: 1, lastSeenBlock: blockNumber });
    }
  }

  top(k: number, blockNumber: number, excludeTargets: Set<string>): QuoteRequest[] {
    if (k <= 0) return [];
    this.prune(blockNumber, excludeTargets);
    return [...this.hops.values()]
      .sort((a, b) => b.count - a.count || b.lastSeenBlock - a.lastSeenBlock)
      .slice(0, k)
      .map((e) => e.hop);
  }

  private prune(blockNumber: number, excludeTargets: Set<string>): void {
    for (const [key, entry] of this.hops) {
      const expired = this.ttlBlocks >= 0 && blockNumber - entry.lastSeenBlock > this.ttlBlocks;
      const pinned = excludeTargets.has(entry.hop.target.toLowerCase());
      if (expired || pinned) this.hops.delete(key);
    }
  }
}


function dedupeRouteHops(
  plans: Array<{
    tokenPath: { edges: TokenEdge[] };
  }>,
  maxHops: number,
  strictSession: StrictProductionRuntimeSession,
  executionEvidence: readonly PendingExecutionEvidence[] = [],
): QuoteHop[] {
  if (maxHops <= 0) return [];
  const seen = new Set<string>();
  const hops: QuoteHop[] = [];
  for (const plan of plans) {
    for (const edge of plan.tokenPath.edges) {
      const key = quoteHopIdentityKey(edge);
      if (seen.has(key)) continue;
      seen.add(key);
      const familyId = strictSession.familyIdForEdge(edge);
      hops.push({
        canonicalEdgeId: edge.canonicalEdgeId,
        instanceKey: edge.instanceKey,
        executionVariantKey: edge.executionVariantKey,
        adapterId: edge.adapterId,
        target: edge.target,
        tokenIn: edge.tokenIn,
        tokenOut: edge.tokenOut,
        poolToken0: edge.poolToken0,
        poolToken1: edge.poolToken1,
        v4PoolKey: edge.v4PoolKey,
        executionEvidence: executionEvidence.find(
          (evidence) => evidence.familyId === familyId,
        ),
      });
      if (hops.length >= maxHops) return hops;
    }
  }
  return hops;
}

function poolImpactFromOpportunity(
  opportunity: Opportunity | BlockScanOpportunity | undefined,
): PoolImpact | null {
  if (!opportunity || opportunity.kind !== "backrun-arb") return null;
  return opportunity.victimEffect.kind === "swap"
    ? opportunity.victimEffect.impact
    : null;
}

function isTimeoutMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes("timeout") || lower.includes("timed out") || lower.includes("deadline");
}

function isBalanceSlotMissingMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes("balance slot") ||
    lower.includes("could not locate erc20") ||
    lower.includes("could not find balance");
}

// ─── Hint Log Parsing ─────────────────────────────────────────

/** Extract logs array from MEV-Share hint payload. */
function extractLogs(payload: unknown): HintLog[] {
  if (payload && typeof payload === "object" && "logs" in payload) {
    const logs = (payload as Record<string, unknown>).logs;
    if (Array.isArray(logs)) {
      return logs.filter(
        (l): l is HintLog =>
          l != null &&
          typeof l === "object" &&
          typeof (l as any).address === "string" &&
          Array.isArray((l as any).topics) &&
          typeof (l as any).data === "string",
      );
    }
  }
  return [];
}

async function matchPoolImpactFromLogs(
  logs: HintLog[],
  graph: TokenEdge[],
  broadPoolAddrs: Map<string, string> | undefined,
  sourceBlock: number,
  sourceBlockHash: string | null,
  receiptId: string,
  resolveBinding?: SwapObservationBindingResolver,
): Promise<PoolImpactTransition> {
  const sourceGeneration = createVictimSourceGeneration({
    sourceBlock,
    sourceBlockHash,
    receiptId,
    logs,
    logsCompleteness: "fragment",
  });
  return detectImpactTransitionFromLogs(
    logs,
    graph,
    sourceGeneration,
    broadPoolAddrs,
    null,
    resolveBinding,
  );
}

export function hashOnlyImpactReplayAdmitted(adapterId: string): boolean {
  return hashOnlyImpactReplayAdmittedByPolicy(adapterId);
}

const ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** Check if any Transfer log's token address is in our token index. */
function hintLogsMatchTokenIndex(
  logs: HintLog[],
  tokenIndex: Map<string, Set<string>>,
): boolean {
  for (const log of logs) {
    if (log.topics[0]?.toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;
    if (tokenIndex.has(log.address.toLowerCase())) return true;
  }
  return false;
}

function formatBlockScanRing(opp: { affectedTokens?: string[]; seedEdges: TokenEdge[] }): string {
  return (opp.affectedTokens ?? opp.seedEdges.map((edge) => edge.tokenIn)).join("->");
}

function formatBlockScanRouteKey(opp: { seedEdges: TokenEdge[] }): string {
  return blockScanRouteId(opp.seedEdges);
}

async function applyPostImpactOverridesToAnvil(
  state: AnvilStateBackend,
  postImpact: PostImpactSeed,
): Promise<number> {
  const holder = postImpact.kind === "v2" ? postImpact.pool : undefined;
  const overrides = await postImpactStateOverrides(
    postImpact,
    holder ? (token) => resolveAnvilBalanceSlot(state, token, holder) : undefined,
  );
  if (overrides.length === 0) {
    throw new Error(`post-impact state override unavailable for ${postImpact.kind}`);
  }
  for (const override of overrides) {
    await state.provider.send("anvil_setStorageAt", [override.address, override.slot, override.value]);
  }
  return overrides.length;
}

const BALANCE_OF_IFACE = new ethers.Interface([
  "function balanceOf(address account) view returns (uint256)",
]);

async function resolveAnvilBalanceSlot(
  state: AnvilStateBackend,
  token: string,
  holder: string,
): Promise<number | null> {
  return resolveErc20BalanceSlot(token, holder, {
    balanceOf: async (t, h) => {
      const ret = await state.provider.call({
        to: t,
        data: BALANCE_OF_IFACE.encodeFunctionData("balanceOf", [h]),
      });
      return ret && ret !== "0x" ? BigInt(ret) : 0n;
    },
    getStorage: async (t, key) => {
      const ret = await state.provider.getStorage(t, key);
      return ret && ret !== "0x" ? BigInt(ret) : 0n;
    },
  });
}

async function prepareForkExecutor(
  provider: ethers.JsonRpcProvider,
  owner: string,
  botvmAddress: string,
): Promise<void> {
  const code = await provider.getCode(botvmAddress);
  if (code === "0x") throw new Error(`BOTVM_ADDRESS has no code on fork: ${botvmAddress}`);
  await provider.send("anvil_setBalance", [ethers.getAddress(owner), FORK_ETH_BALANCE]);
  await provider.send("anvil_impersonateAccount", [ethers.getAddress(owner)]);
}

async function rawTxByHash(
  provider: ethers.JsonRpcProvider,
  txHash: string,
  tx: ethers.TransactionResponse,
  allowRpcFallback = true,
): Promise<string | null> {
  // Prefer local re-serialization (zero RPC): the tx we already fetched carries
  // its signature, so we can rebuild the signed raw bytes ourselves. Only fall
  // back to eth_getRawTransactionByHash when the local rebuild can't reproduce
  // the exact tx (missing signature / exotic type), verified by hash match.
  const rebuilt = rebuildSignedRawTx(txHash, tx);
  if (rebuilt) return rebuilt;
  if (!allowRpcFallback) return null;

  try {
    const raw = await provider.send("eth_getRawTransactionByHash", [txHash]);
    if (typeof raw === "string" && raw.startsWith("0x")) return raw;
  } catch {
    // Some RPC providers do not expose raw pending transactions.
  }
  return null;
}

function rebuildSignedRawTx(txHash: string, tx: ethers.TransactionResponse): string | null {
  try {
    const rebuilt = ethers.Transaction.from({
      type: tx.type,
      to: tx.to,
      nonce: tx.nonce,
      gasLimit: tx.gasLimit,
      gasPrice: tx.gasPrice,
      maxFeePerGas: tx.maxFeePerGas,
      maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
      data: tx.data,
      value: tx.value,
      chainId: tx.chainId,
      accessList: tx.accessList,
      signature: tx.signature,
    });
    if (rebuilt.hash?.toLowerCase() === txHash.toLowerCase()) return rebuilt.serialized;
  } catch {
    // Missing signature / exotic pending tx shape. Mempool filtered mode will
    // drop it; non-mempool callers may still use the RPC fallback above.
  }
  return null;
}

/**
 * Route B: subscribe to the public mempool and yield pending swaps as victims.
 *
 * Adapter observation capabilities, the runtime graph and the chain-derived
 * router index form one complete target set. A local firehose filters against
 * that full set; an external provider receives a capped server-side subset and
 * reports any coverage gap. Yielded envelopes carry the full tx + locally
 * rebuilt rawTx so handleHint applies the victim on the fork.
 */
async function* mempoolHints(
  wsUrl: string,
  provider: ethers.JsonRpcProvider,
  getPools: () => readonly MempoolIntakeAddress[],
  counters: StageCounters,
  liveGraphTargets?: ReadonlySet<string>,
  refreshSignal?: MempoolIntakeRefreshSignal,
  onPendingExecutionEvidence?: (
    trigger: BlockScanPendingEvidenceTrigger,
  ) => void,
): AsyncGenerator<HintEnvelope> {
  const routersPath = process.env.SEARCHER_FORCE_INCLUDE_ROUTERS_PATH ?? undefined;
  const forceIncludeRouters = loadForceIncludeRouters(routersPath);
  const maxAddresses = Number(process.env.SEARCHER_MEMPOOL_FILTER_MAX_ADDRESSES ?? "300");
  const initialIntake = buildMempoolIntakeWithRouters(getPools(), forceIncludeRouters);
  const fullAddressSet = new Set(
    initialIntake.fullTargets.map((address) => address.toLowerCase()),
  );
  const interesting = (to: string | null | undefined): boolean =>
    isMempoolIntakeTarget(to, fullAddressSet, liveGraphTargets);
  const pendingEvidence =
    PRODUCTION_STRICT_FAMILY_DECLARATIONS.pendingEvidence;
  const reportedEvidenceFailures = new Set<string>();
  const pendingEvidenceTimeoutMs = Number(
    process.env.SEARCHER_PENDING_EVIDENCE_TIMEOUT_MS ??
      String(DEFAULT_PENDING_EVIDENCE_TIMEOUT_MS),
  );
  const pendingEvidenceMaxReads = Number(
    process.env.SEARCHER_PENDING_EVIDENCE_MAX_READS ??
      String(DEFAULT_PENDING_EVIDENCE_MAX_READS),
  );
  const mode = parseMempoolMode();
  if (mode === "alchemy_filtered" && pendingEvidence.familyIds.length > 0) {
    throw new FatalMempoolSubscriptionError(
      "pending execution-evidence families require a full mempool firehose; " +
        "alchemy_filtered cannot observe unknown outer executors",
    );
  }
  if (mode === "local_firehose" || pendingEvidence.familyIds.length > 0) {
    reportMempoolIntake("local_firehose", initialIntake, maxAddresses);
    yield* localFirehoseMempoolHints(
      wsUrl,
      provider,
      interesting,
      pendingEvidence,
      pendingEvidenceTimeoutMs,
      pendingEvidenceMaxReads,
      reportedEvidenceFailures,
      counters,
      onPendingExecutionEvidence,
    );
    return;
  }

  let lastIntakeKey = "";
  for (;;) {
    const intake = buildMempoolIntakeWithRouters(getPools(), forceIncludeRouters);
    const toAddress = [...intake.filteredTargets];
    const intakeKey = toAddress.map((address) => address.toLowerCase()).join(",");
    if (intakeKey !== lastIntakeKey) {
      reportMempoolIntake(mode, intake, maxAddresses);
      lastIntakeKey = intakeKey;
    }

    let ws: WebSocket | null = null;
    let refreshRequested = false;
    const unsubscribeRefresh = refreshSignal?.subscribe(() => {
      refreshRequested = true;
      try { ws?.close(); } catch { /* reconnect below */ }
    });
    try {
      try {
        ws = await connectFilteredMempool(wsUrl, toAddress);
      } catch (err) {
        if (err instanceof FatalMempoolSubscriptionError) {
          if (mode === "auto" && shouldUseLocalFirehoseFallback(wsUrl, err)) {
            console.log(
              `[searcher/live] mempool filtered subscription unsupported by local node; ` +
                `falling back to newPendingTransactions firehose`,
            );
            yield* localFirehoseMempoolHints(
              wsUrl,
              provider,
              interesting,
              pendingEvidence,
              pendingEvidenceTimeoutMs,
              pendingEvidenceMaxReads,
              reportedEvidenceFailures,
              counters,
              onPendingExecutionEvidence,
            );
            return;
          }
          throw err;
        }
        console.log(
          `[searcher/live] mempool WS connect failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        console.log("[searcher/live] mempool_state=disconnected");
        await sleep(1_000);
        continue;
      }
      if (refreshRequested) continue;

      // Bounded queue: keep only the freshest victims; a stale pending tx is
      // useless once newer blocks/txs land, so drop oldest past the cap.
      const queue: HintEnvelope[] = [];
      let wake: (() => void) | null = null;
      let failed = false;
      const seen = new Set<string>();

      const fail = () => {
        if (!failed && !refreshRequested) console.log("[searcher/live] mempool_state=disconnected");
        failed = true;
        wake?.();
      };
      ws.addEventListener("error", fail);
      ws.addEventListener("close", fail);

      ws.addEventListener("message", (event) => {
        void (async () => {
          const msg = parseWsJson(event.data);
          const result = msg?.method === "eth_subscription"
            ? msg.params?.result
            : undefined;
          if (!isRecord(result)) return;
          counters.pendingReceived++;
          const tx = pendingTxFromAlchemy(result);
          if (!tx) return;
          if (!interesting(tx.to)) return;
          const hash = tx.hash.toLowerCase();
          if (seen.has(hash)) return;
          seen.add(hash);
          if (seen.size > 100_000) seen.clear();

          const rawTx = rebuildSignedRawTx(hash, tx);
          if (!rawTx) return;

          counters.pendingFilteredReceived++;
          queue.push({
            payload: { mempool: true },
            hashes: [tx.hash],
            source: "mempool",
            prefetched: { tx, rawTx },
          });
          if (queue.length > 64) queue.shift();
          wake?.();
        })().catch(() => {
          // Registry failures are isolated and reported above; malformed
          // provider messages remain ordinary non-matches.
        });
      });

      for (;;) {
        if (failed) break;
        if (queue.length === 0) {
          await new Promise<void>((res) => {
            wake = res;
          });
          wake = null;
          continue;
        }
        yield queue.shift()!;
      }
    } finally {
      try { ws?.close(); } catch { /* already closed */ }
      unsubscribeRefresh?.();
    }
    if (refreshRequested) {
      console.log("[searcher/live] mempool filtered targets refreshed; reconnecting");
      continue;
    }
    console.log("[searcher/live] mempool WS reconnect");
    await sleep(1_000);
  }
}

function reportMempoolIntake(
  mode: MempoolMode,
  intake: MempoolIntakePlan,
  maxAddresses: number,
): void {
  console.log(
    `[searcher/live] mempool mode=${mode} fullTargets=${intake.fullTargets.length} ` +
      `filteredTargets=${intake.filteredTargets.length} canonical=${intake.canonicalTargetCount} ` +
      `dynamicRouters=${intake.dynamicTargetCount}`,
  );
  emitEvent({
    type: "mempool_filter_config",
    source: "filtered_mempool",
    to_addresses: [...intake.filteredTargets],
    address_count: intake.filteredTargets.length,
    router_count: intake.canonicalTargetCount + intake.dynamicTargetCount,
    full_address_count: intake.fullTargets.length,
    canonical_target_count: intake.canonicalTargetCount,
    dynamic_target_count: intake.dynamicTargetCount,
    graph_target_count: intake.graphTargetCount,
    filtered_truncated: intake.filteredTruncated,
    max_addresses: maxAddresses,
  });
}

type MempoolMode = "auto" | "alchemy_filtered" | "local_firehose";

function parseMempoolMode(): MempoolMode {
  const raw = (process.env.SEARCHER_MEMPOOL_MODE ?? "auto").trim().toLowerCase();
  if (raw === "auto") return "auto";
  if (raw === "alchemy" || raw === "alchemy_filtered" || raw === "filtered") {
    return "alchemy_filtered";
  }
  if (raw === "local" || raw === "local_firehose" || raw === "firehose" || raw === "reth") {
    return "local_firehose";
  }
  throw new FatalMempoolSubscriptionError(`unknown SEARCHER_MEMPOOL_MODE=${raw}`);
}

async function* localFirehoseMempoolHints(
  wsUrl: string,
  provider: ethers.JsonRpcProvider,
  interesting: (to: string | null | undefined) => boolean,
  pendingEvidence: PendingTransactionEvidenceProjection,
  pendingEvidenceTimeoutMs: number,
  pendingEvidenceMaxReads: number,
  reportedEvidenceFailures: Set<string>,
  counters: StageCounters,
  onPendingExecutionEvidence?: (
    trigger: BlockScanPendingEvidenceTrigger,
  ) => void,
): AsyncGenerator<HintEnvelope> {
  const maxInFlight = Number(process.env.SEARCHER_MEMPOOL_FIREHOSE_MAX_INFLIGHT ?? "64");
  const maxQueue = Number(process.env.SEARCHER_MEMPOOL_FIREHOSE_QUEUE_MAX ?? "64");
  const txTimeoutMs = Number(process.env.SEARCHER_MEMPOOL_FIREHOSE_TX_TIMEOUT_MS ?? "1500");
  const evidenceAdmissionsPerFamilyPerHead = Number(
    process.env.SEARCHER_PENDING_EVIDENCE_ADMISSIONS_PER_FAMILY_PER_HEAD ?? "16",
  );
  const evidenceMaxInFlight = Number(
    process.env.SEARCHER_PENDING_EVIDENCE_MAX_INFLIGHT ?? "4",
  );
  const evidenceReadMaxInFlight = Number(
    process.env.SEARCHER_PENDING_EVIDENCE_READ_MAX_INFLIGHT ?? "8",
  );
  const evidenceCanonicalQueueMax = Number(
    process.env.SEARCHER_PENDING_EVIDENCE_CANONICAL_QUEUE_MAX ??
      String(maxQueue),
  );
  const evidenceFamilyCount = Math.max(
    1,
    pendingEvidence.familyIds.length,
  );
  const observerScheduler = new PendingEvidenceTaskScheduler(
    evidenceMaxInFlight,
    maxQueue,
    evidenceCanonicalQueueMax,
  );
  const readScheduler = new PendingEvidenceTaskScheduler(
    evidenceReadMaxInFlight,
    maxQueue * pendingEvidenceMaxReads,
    evidenceCanonicalQueueMax * pendingEvidenceMaxReads,
  );
  const reportEvidenceFailure = (
    familyId: ExecutionFamilyId | "kernel",
    code: string,
  ) => {
    const key = `${familyId}:${code}`;
    if (reportedEvidenceFailures.has(key)) return;
    reportedEvidenceFailures.add(key);
    console.log(
      `[searcher/live] pending execution evidence family=${familyId} ` +
        `failed code=${code}`,
    );
  };
  console.log(
    `[searcher/live] mempool local firehose subscription ` +
      `maxInFlight=${maxInFlight} queueMax=${maxQueue} txTimeoutMs=${txTimeoutMs} ` +
      `evidenceMaxInFlight=${evidenceMaxInFlight} ` +
      `evidenceReadMaxInFlight=${evidenceReadMaxInFlight}`,
  );

  for (;;) {
    let ws: WebSocket | null = null;
    let pendingSubscriptionId = "";
    let headSubscriptionId = "";
    try {
      const connection = await connectStandardMempool(wsUrl);
      ws = connection.ws;
      pendingSubscriptionId = connection.pendingSubscriptionId;
      headSubscriptionId = connection.headSubscriptionId;
    } catch (err) {
      console.log(
        `[searcher/live] mempool local firehose connect failed: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      console.log("[searcher/live] mempool_state=disconnected");
      await sleep(1_000);
      continue;
    }

    // Canonical intake and evidence-promoted unknown targets never share an
    // eviction queue. Each evidence family gets its own bounded FIFO, drained
    // round-robin after canonical traffic.
    const admissionQueue = new PendingEvidenceAdmissionQueue<HintEnvelope>(
      maxQueue,
      evidenceFamilyCount,
      evidenceAdmissionsPerFamilyPerHead,
    );
    const seen = new Set<string>();
    let wake: (() => void) | null = null;
    let failed = false;
    let inFlight = 0;
    const evidenceHeadSnapshot = new PendingEvidenceHeadSnapshot();

    const fail = () => {
      if (!failed) console.log("[searcher/live] mempool_state=disconnected");
      failed = true;
      wake?.();
    };
    const enqueueCanonical = (hint: HintEnvelope) => {
      admissionQueue.enqueueCanonical(hint);
      wake?.();
    };
    const enqueueEvidence = (
      familyId: ExecutionFamilyId,
      hint: HintEnvelope,
    ) => {
      admissionQueue.enqueueEvidence(familyId, hint);
      wake?.();
    };
    const parseEvidenceHead = (
      raw: { readonly number?: unknown; readonly hash?: unknown },
    ): PendingTransactionEvidenceHead | undefined => {
      if (
        typeof raw.number !== "string" ||
        typeof raw.hash !== "string" ||
        !ethers.isHexString(raw.hash, 32)
      ) {
        return undefined;
      }
      const number = Number(BigInt(raw.number));
      if (!Number.isSafeInteger(number) || number < 0) return undefined;
      return Object.freeze({ number, hash: raw.hash });
    };
    const currentEvidenceHead = (
      priority: PendingEvidenceTaskPriority,
    ): Promise<PendingTransactionEvidenceHead> =>
      evidenceHeadSnapshot.current(() =>
        readScheduler.run(priority, async () => {
        const controller = new AbortController();
        const deadlineAtMs = Date.now() + pendingEvidenceTimeoutMs;
        const timer = setTimeout(
          () => controller.abort(new Error("pending evidence head deadline")),
          pendingEvidenceTimeoutMs,
        );
        try {
          const block = await sendDexDiscoveryRpc<{
            readonly number?: string;
            readonly hash?: string;
          } | null>(
            provider,
            "eth_getBlockByNumber",
            ["latest", false],
            { deadlineAtMs, signal: controller.signal },
          );
          const head = block ? parseEvidenceHead(block) : undefined;
          if (!head) {
            throw new Error(
              "pending execution evidence could not freeze canonical head",
            );
          }
          return head;
        } catch (error) {
          reportEvidenceFailure("kernel", "backend");
          throw error;
        } finally {
          clearTimeout(timer);
        }
        }, "head")
      );
    const evidenceSession = (
      tx: Pick<ethers.TransactionResponse, "hash" | "to" | "data">,
    ) =>
      createPendingEvidenceSession(
        tx,
        provider,
        pendingEvidence,
        observerScheduler,
        readScheduler,
        currentEvidenceHead,
        pendingEvidenceTimeoutMs,
        pendingEvidenceMaxReads,
        reportEvidenceFailure,
      );
    const publishCurrentHeadExecutionEvidence = async (
      tx: Pick<ethers.TransactionResponse, "hash">,
      evidence: readonly PendingExecutionEvidence[],
      observation: {
        readonly observedAtMs: number;
        readonly observedAtMonotonicMs: number;
      },
    ): Promise<readonly PendingExecutionEvidence[]> => {
      const validated = await validateHintExecutionEvidence(
        evidence,
        tx.hash,
        provider,
        pendingEvidenceTimeoutMs,
      );
      const activating = validated.filter((item) => {
        return PRODUCTION_STRICT_FAMILY_DECLARATIONS
          .isCurrentHeadEvidenceFamily(item.familyId);
      });
      if (activating.length === 0 || !onPendingExecutionEvidence) {
        return validated;
      }
      const head = activating[0]!;
      if (activating.some((item) =>
        item.headBlockNumber !== head.headBlockNumber ||
        item.headHash.toLowerCase() !== head.headHash.toLowerCase()
      )) {
        throw new Error("pending execution evidence spans multiple heads");
      }
      const evidenceReadyAtMs = Date.now();
      const evidenceReadyAtMonotonicMs = performance.now();
      onPendingExecutionEvidence(Object.freeze({
        txHash: tx.hash,
        head: Object.freeze({
          number: head.headBlockNumber,
          hash: head.headHash,
        }),
        observedAtMs: observation.observedAtMs,
        observedAtMonotonicMs: observation.observedAtMonotonicMs,
        evidenceReadyAtMs,
        evidenceReadyAtMonotonicMs,
        evidence: Object.freeze(activating),
      }));
      return validated;
    };
    const startCurrentHeadRouteActivation = (
      session: PendingEvidenceSession,
      tx: Pick<ethers.TransactionResponse, "hash">,
      observation: {
        readonly observedAtMs: number;
        readonly observedAtMonotonicMs: number;
      },
    ): void => {
      const familyIds = session.candidateFamilyIds.filter((familyId) => {
        return PRODUCTION_STRICT_FAMILY_DECLARATIONS
          .isCurrentHeadEvidenceFamily(familyId);
      });
      if (familyIds.length === 0) return;
      void session.resolve(familyIds, "canonical")
        .then((evidence) =>
          publishCurrentHeadExecutionEvidence(tx, evidence, observation)
        )
        .catch((error) => {
          const code = error instanceof Error &&
              error.message.includes("queue full")
            ? "canonical_queue_full"
            : "route_activation_error";
          for (const familyId of familyIds) {
            reportEvidenceFailure(familyId, code);
          }
          // Route activation is independently bounded and cannot disrupt
          // victim intake.
        });
    };
    const startUnknownEvidenceAdmission = (
      session: PendingEvidenceSession,
      baseHint: HintEnvelope,
    ): void => {
      if (session.candidateFamilyIds.length === 0) return;
      void (async () => {
        const head = await session.head("unknown");
        let admitted = false;
        await Promise.allSettled(session.candidateFamilyIds.map(
          async (familyId) => {
            if (!admissionQueue.beginUnknownAttempt(familyId, head.hash)) {
              return;
            }
            let finished = false;
            try {
              const evidence = await session.observeFamily(
                familyId,
                "unknown",
              );
              const validated = evidence
                ? await validateHintExecutionEvidence(
                    [evidence],
                    baseHint.prefetched!.tx.hash,
                    provider,
                    pendingEvidenceTimeoutMs,
                  )
                : Object.freeze([]);
              const commit = evidence !== undefined && !admitted;
              const accepted = admissionQueue.finishUnknownAttempt(
                familyId,
                head.hash,
                commit,
              );
              finished = true;
              if (!evidence || !accepted) return;
              admitted = true;
              counters.pendingFilteredReceived++;
              enqueueEvidence(familyId, {
                ...baseHint,
                executionEvidence: validated,
                resolvePendingExecutionEvidence: (familyIds) =>
                  session.resolve(familyIds, "canonical"),
              });
            } finally {
              if (!finished) {
                admissionQueue.finishUnknownAttempt(
                  familyId,
                  head.hash,
                  false,
                );
              }
            }
          },
        ));
      })().catch(() => {
        // Speculative unknown-target admission has its own bounded scheduler;
        // failure cannot consume or disconnect canonical intake.
      });
    };
    const processHash = (hash: string) => {
      const observation = Object.freeze({
        observedAtMs: Date.now(),
        observedAtMonotonicMs: performance.now(),
      });
      const normalized = hash.toLowerCase();
      if (!TX_HASH_RE.test(normalized)) return;
      counters.pendingReceived++;
      if (seen.has(normalized)) return;
      if (inFlight >= maxInFlight) return;
      seen.add(normalized);
      if (seen.size > 100_000) seen.clear();

      inFlight++;
      void (async () => {
        try {
          const tx = await withTimeout(
            provider.getTransaction(normalized),
            txTimeoutMs,
            `getTransaction ${normalized.slice(0, 10)}`,
          );
          if (!tx) return;
          const session = evidenceSession(tx);
          startCurrentHeadRouteActivation(session, tx, observation);
          const canonicalTarget = interesting(tx.to);
          const rawTx = await withTimeout(
            rawTxByHash(provider, normalized, tx, true),
            txTimeoutMs,
            `rawTx ${normalized.slice(0, 10)}`,
          );
          if (!rawTx) return;
          const baseHint = {
            payload: { mempool: true },
            hashes: [tx.hash],
            source: "mempool",
            prefetched: { tx, rawTx },
          } satisfies HintEnvelope;
          if (canonicalTarget) {
            counters.pendingFilteredReceived++;
            enqueueCanonical({
              ...baseHint,
              resolvePendingExecutionEvidence: (familyIds) =>
                session.resolve(familyIds, "canonical"),
            });
            return;
          }
          startUnknownEvidenceAdmission(session, baseHint);
        } catch {
          // Pending hashes can vanish or arrive before the tx is queryable.
        } finally {
          inFlight--;
        }
      })();
    };
    const processFullTransaction = (result: Record<string, unknown>) => {
      const observation = Object.freeze({
        observedAtMs: Date.now(),
        observedAtMonotonicMs: performance.now(),
      });
      const tx = pendingTxFromAlchemy(result);
      if (!tx) return;
      const hash = tx.hash.toLowerCase();
      counters.pendingReceived++;
      if (seen.has(hash)) return;
      if (inFlight >= maxInFlight) return;
      seen.add(hash);
      if (seen.size > 100_000) seen.clear();

      inFlight++;
      void (async () => {
        try {
          const session = evidenceSession(tx);
          startCurrentHeadRouteActivation(session, tx, observation);
          const canonicalTarget = interesting(tx.to);
          const rawTx = rebuildSignedRawTx(hash, tx);
          if (!rawTx) return;
          const baseHint = {
            payload: { mempool: true },
            hashes: [tx.hash],
            source: "mempool",
            prefetched: { tx, rawTx },
          } satisfies HintEnvelope;
          if (canonicalTarget) {
            counters.pendingFilteredReceived++;
            enqueueCanonical({
              ...baseHint,
              resolvePendingExecutionEvidence: (familyIds) =>
                session.resolve(familyIds, "canonical"),
            });
            return;
          }
          startUnknownEvidenceAdmission(session, baseHint);
        } finally {
          inFlight--;
        }
      })().catch(() => {
        // Malformed full transaction notifications and family-local evidence
        // failures remain isolated from the shared subscription.
      });
    };

    ws.addEventListener("error", fail);
    ws.addEventListener("close", fail);
    ws.addEventListener("message", (event) => {
      const msg = parseWsJson(event.data);
      if (msg?.method !== "eth_subscription") return;
      const subscription = msg.params?.subscription;
      const result = msg.params?.result;
      if (subscription === headSubscriptionId && isRecord(result)) {
        const head = parseEvidenceHead(result);
        if (head) evidenceHeadSnapshot.update(head);
        return;
      }
      if (subscription !== pendingSubscriptionId) return;
      if (typeof result === "string") {
        processHash(result);
        return;
      }
      if (isRecord(result)) processFullTransaction(result);
    });

    try {
      for (;;) {
        if (failed) break;
        const hint = admissionQueue.dequeue();
        if (!hint) {
          await new Promise<void>((res) => {
            wake = res;
          });
          wake = null;
          continue;
        }
        yield hint;
      }
    } finally {
      try { ws.close(); } catch { /* already closed */ }
    }
    console.log("[searcher/live] mempool local firehose reconnect");
    await sleep(1_000);
  }
}

interface StandardMempoolConnection {
  readonly ws: WebSocket;
  readonly pendingSubscriptionId: string;
  readonly headSubscriptionId: string;
}

async function connectStandardMempool(
  wsUrl: string,
): Promise<StandardMempoolConnection> {
  const ws = await openWebSocket(wsUrl);
  try {
    // Subscribe to the auxiliary head stream first. The pending subscription
    // is activated last, immediately before returning to the caller that
    // installs the notification handler, so there is no multi-request window
    // in which orderflow is live but unconsumed.
    const headSubscriptionId = await wsRequest(
      ws,
      "eth_subscribe",
      ["newHeads"],
    );
    const pendingSubscriptionId = await wsRequest(
      ws,
      "eth_subscribe",
      ["newPendingTransactions"],
    );
    if (
      typeof pendingSubscriptionId !== "string" ||
      typeof headSubscriptionId !== "string"
    ) {
      throw new Error("unexpected standard mempool subscription id");
    }
    console.log(
      `[searcher/live] mempool WS connected ` +
        `localFirehoseSub=${pendingSubscriptionId} ` +
        `headSub=${headSubscriptionId}`,
    );
    console.log("[searcher/live] mempool_state=connected");
    return Object.freeze({
      ws,
      pendingSubscriptionId,
      headSubscriptionId,
    });
  } catch (err) {
    try { ws.close(); } catch { /* already closed */ }
    throw err;
  }
}

function shouldUseLocalFirehoseFallback(wsUrl: string, err: Error): boolean {
  return isLocalOrPrivateWsUrl(wsUrl) && isAlchemyFilteredUnsupported(err);
}

function isAlchemyFilteredUnsupported(err: Error): boolean {
  const msg = err.message.toLowerCase();
  return (
    msg.includes("alchemy_pendingtransactions") &&
    (msg.includes("unknown variant") || msg.includes("invalid params") || msg.includes("-32602"))
  );
}

function isLocalOrPrivateWsUrl(wsUrl: string): boolean {
  try {
    const parsed = new URL(wsUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "::1" || host === "[::1]") return true;
    if (host.startsWith("127.")) return true;
    if (host.startsWith("10.")) return true;
    if (host.startsWith("192.168.")) return true;
    const parts = host.split(".").map((part) => Number(part));
    return parts.length === 4 && parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31;
  } catch {
    return false;
  }
}

class FatalMempoolSubscriptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FatalMempoolSubscriptionError";
  }
}

let wsRpcId = 1;

export function buildMempoolToAddressFilter(pools: readonly MempoolIntakeAddress[], routersPath?: string): string[] {
  const forceRouters = loadForceIncludeRouters(
    routersPath ?? process.env.SEARCHER_FORCE_INCLUDE_ROUTERS_PATH ?? undefined,
  );
  return [...buildMempoolIntakeWithRouters(pools, forceRouters).filteredTargets];
}

export function isMempoolIntakeTarget(
  to: string | null | undefined,
  startupTargets: ReadonlySet<string>,
  liveGraphTargets?: ReadonlySet<string>,
): boolean {
  if (!to) return false;
  const key = to.toLowerCase();
  return startupTargets.has(key) || liveGraphTargets?.has(key) === true;
}

export function buildMempoolIntakeWithRouters<T extends MempoolIntakeAddress>(
  pools: readonly T[],
  forceRouters: readonly string[],
): MempoolIntakePlan {
  const hotPoolTopN = Number(process.env.SEARCHER_MEMPOOL_FILTER_TOP_N ?? "200");
  const maxAddresses = Number(process.env.SEARCHER_MEMPOOL_FILTER_MAX_ADDRESSES ?? "300");
  const intake = buildMempoolIntakePlan({
    pools,
    canonicalTargets:
      PRODUCTION_STRICT_FAMILY_DECLARATIONS.canonicalIntakeTargets,
    dynamicRouterTargets: forceRouters,
    options: { hotPoolTopN, filteredMaxAddresses: maxAddresses },
  });
  if (intake.filteredTargets.length === 0) {
    throw new FatalMempoolSubscriptionError("mempool filtered subscription has empty toAddress list");
  }
  if (intake.filteredTruncated) {
    console.log(
      `[searcher/live] external mempool coverage truncated to ` +
        `${intake.filteredTargets.length}/${intake.fullTargets.length} targets; ` +
        `local firehose retains the complete set`,
    );
  }
  return intake;
}

async function connectFilteredMempool(wsUrl: string, toAddress: string[]): Promise<WebSocket> {
  const ws = await openWebSocket(wsUrl);
  try {
    const subId = await wsRequest(ws, "eth_subscribe", [
      "alchemy_pendingTransactions",
      { toAddress, hashesOnly: false },
    ]);
    if (typeof subId !== "string") {
      throw new Error(`unexpected subscription id ${String(subId)}`);
    }
    console.log(`[searcher/live] mempool WS connected filteredSub=${subId}`);
    console.log("[searcher/live] mempool_state=connected");
    return ws;
  } catch (err) {
    try { ws.close(); } catch { /* already closed */ }
    throw new FatalMempoolSubscriptionError(
      `filtered mempool subscription rejected; refusing hash-firehose fallback: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function openWebSocket(wsUrl: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const timer = setTimeout(() => finish(reject, new Error("mempool websocket open timeout")), 10_000);
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
    };
    const finish = <T>(fn: (value: T) => void, value: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onOpen = () => finish(resolve, ws);
    const onError = () => finish(reject, new Error("mempool websocket error"));
    const onClose = () => finish(reject, new Error("mempool websocket closed before open"));
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
  });
}

function wsRequest(ws: WebSocket, method: string, params: unknown[]): Promise<unknown> {
  const id = wsRpcId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(reject, new Error(`${method} timeout`)), 10_000);
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
    };
    const finish = <T>(fn: (value: T) => void, value: T) => {
      cleanup();
      fn(value);
    };
    const onMessage = (event: MessageEvent) => {
      const msg = parseWsJson(event.data);
      if (!msg || msg.id !== id) return;
      if (msg.error) {
        finish(reject, new Error(JSON.stringify(msg.error)));
      } else {
        finish(resolve, msg.result);
      }
    };
    const onError = () => finish(reject, new Error(`${method} websocket error`));
    const onClose = () => finish(reject, new Error(`${method} websocket closed`));
    ws.addEventListener("message", onMessage);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

function pendingTxFromAlchemy(raw: Record<string, unknown>): ethers.TransactionResponse | null {
  const hash = stringField(raw.hash);
  const from = normalizeAddress(stringField(raw.from));
  const to = normalizeAddress(stringField(raw.to));
  const input = stringField(raw.input) ?? stringField(raw.data) ?? "0x";
  const signature = pendingSignature(raw);
  if (!hash || !TX_HASH_RE.test(hash) || !from || !to || !signature) return null;
  return {
    hash,
    from,
    to,
    nonce: quantityNumber(raw.nonce),
    gasLimit: quantityBigInt(raw.gas ?? raw.gasLimit),
    gasPrice: optionalQuantityBigInt(raw.gasPrice),
    maxFeePerGas: optionalQuantityBigInt(raw.maxFeePerGas),
    maxPriorityFeePerGas: optionalQuantityBigInt(raw.maxPriorityFeePerGas),
    data: input,
    value: quantityBigInt(raw.value),
    chainId: optionalQuantityBigInt(raw.chainId) ?? 1n,
    type: quantityNumber(raw.type),
    accessList: Array.isArray(raw.accessList) ? raw.accessList as ethers.AccessListish : [],
    signature,
    blockNumber: null,
    blockHash: null,
    index: null,
  } as unknown as ethers.TransactionResponse;
}

function pendingSignature(raw: Record<string, unknown>): ethers.Signature | null {
  const r = stringField(raw.r);
  const s = stringField(raw.s);
  if (!r || !s) return null;
  try {
    if (typeof raw.v === "string" || typeof raw.v === "number") {
      return ethers.Signature.from({ r, s, v: quantityNumber(raw.v) });
    }
    const rawParity = typeof raw.yParity === "string" || typeof raw.yParity === "number"
      ? quantityNumber(raw.yParity)
      : 0;
    const yParity: 0 | 1 = rawParity === 0 || rawParity === 27 ? 0 : 1;
    return ethers.Signature.from({ r, s, yParity });
  } catch {
    return null;
  }
}

function parseWsJson(data: unknown): Record<string, any> | null {
  try {
    const text = typeof data === "string"
      ? data
      : data instanceof ArrayBuffer
        ? Buffer.from(data).toString("utf8")
        : ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8")
          : null;
    if (!text) return null;
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type VictimSourceMode = "disabled" | "public-mempool" | "mev-share" | "both";

export function victimSourceMode(
  enableBackrun: boolean,
  enableMempool: boolean,
  enableMevShare: boolean,
): VictimSourceMode {
  if (!enableBackrun) return "disabled";
  if (enableMempool && enableMevShare) return "both";
  if (enableMempool) return "public-mempool";
  if (enableMevShare) return "mev-share";
  throw new Error("backrun lane requires at least one victim source");
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function normalizeAddress(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    return ethers.getAddress(value);
  } catch {
    return null;
  }
}

function quantityBigInt(value: unknown): bigint {
  return optionalQuantityBigInt(value) ?? 0n;
}

function optionalQuantityBigInt(value: unknown): bigint | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  if (typeof value !== "string" || value === "") return undefined;
  return BigInt(value);
}

function quantityNumber(value: unknown): number {
  return Number(quantityBigInt(value));
}

/**
 * Merge multiple hint sources into one stream, racing each source's next() so a
 * slow source never blocks a fast one. The downstream busy-guard serializes
 * actual processing.
 */
async function* mergeHints(
  ...sources: AsyncGenerator<HintEnvelope>[]
): AsyncGenerator<HintEnvelope> {
  const its = sources.map((s) => s[Symbol.asyncIterator]());
  const live = new Set(its.map((_, i) => i));
  const pending = its.map((it, i) => it.next().then((r) => ({ i, r })));
  while (live.size > 0) {
    const { i, r } = await Promise.race(
      [...live].map((idx) => pending[idx]),
    );
    if (r.done) {
      live.delete(i);
      continue;
    }
    yield r.value;
    pending[i] = its[i].next().then((r) => ({ i, r }));
  }
}

async function* mevShareHints(url: string): AsyncGenerator<HintEnvelope> {
  for (;;) {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | null = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      timer = setTimeout(() => controller.abort(), 30_000);
      const res = await fetch(url, {
        headers: { Accept: "text/event-stream" },
        signal: controller.signal,
      });
      clearTimeout(timer);
      timer = null;
      if (!res.ok || !res.body) {
        throw new Error(`SSE HTTP ${res.status}`);
      }
      console.log("[searcher/live] MEV-Share SSE connected");

      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            const data = parseSseData(frame);
            if (!data) continue;
            const payload = JSON.parse(data) as unknown;
            yield { payload, hashes: extractTxHashes(payload) };
          }
        }
      } finally {
        try {
          await reader.cancel();
        } catch {
          // The stream may already be closed when the server ended it.
        }
        reader.releaseLock();
      }
    } catch (err) {
      console.log(
        `[searcher/live] SSE reconnect: ${err instanceof Error ? err.message : String(err)}`,
      );
      await sleep(1_000);
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }
  }
}

async function* disabledHints(): AsyncGenerator<HintEnvelope> {
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  }
}

function parseSseData(frame: string): string | null {
  const parts: string[] = [];
  for (const rawLine of frame.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("data:")) parts.push(line.slice(5).trimStart());
  }
  const data = parts.join("\n").trim();
  if (!data || data === "[DONE]") return null;
  return data;
}

function extractTxHashes(value: unknown): string[] {
  const hashes = new Set<string>();

  function walk(node: unknown, key = ""): void {
    if (typeof node === "string") {
      if ((key === "hash" || key === "txHash" || key === "transactionHash") && TX_HASH_RE.test(node)) {
        hashes.add(node);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, key);
      return;
    }
    if (!node || typeof node !== "object") return;
    for (const [childKey, child] of Object.entries(node as Record<string, unknown>)) {
      walk(child, childKey);
    }
  }

  walk(value);
  return [...hashes];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[searcher/live] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
