import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolveLiveSqlInputPathHops, resolveLiveStartupRevertFilter } from "./live-sql-pricing-admission.js";
export { resolveLiveSqlInputPathHops, resolveLiveStartupRevertFilter };
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ethers } from "ethers";
import { type ProfitMode } from "../shared/profit-mode.js";
import { recordAlchemyJsonRpcPayload } from "../shared/state/alchemy-rpc-meter.js";
import { createGzipJsonRpcProvider } from "../shared/rpc/gzip-json-rpc-provider.js";
import "../shared/adapters/index.js";
import { ADDR } from "../shared/constants/addresses.js";
import { AnvilStateBackend, type StateBackend } from "../shared/state/state-backend.js";
import {
  forkBotVmInstallationEnabled,
  forkBotVmRuntimeReceipt,
  type ForkBotVmRuntimeReceipt,
} from "../shared/executor/botvm-executor.js";
import { BackrunDetector, type BlockScanOpportunity, type Opportunity } from "./detector/detector.js";
import type { BlockScanCoreConfig } from "./detector/blockscan-scanner-core.js";
import { BLOCKSCAN_ENUMERATION_DEFAULTS } from "./blockscan-enumeration-config.js";
import {
  resolveBlockScanPricingSourceMode,
} from "./blockscan-pricing-source-mode.js";
import { resolveBlockScanLiveStageSettings, resolveBlockScanRefineCandidates, type BlockScanLiveStageSettings } from "./blockscan-live-stage-settings.js";
export { resolveBlockScanLiveStageSettings, resolveBlockScanRefineCandidates, type BlockScanLiveStageSettings } from "./blockscan-live-stage-settings.js";
import { startBlockScanHeadFeed } from "./blockscan-head-feed.js";
import { VictimSourceTracker } from "./detector/victim-source-quality.js";
import { initEvents, emitEvent, emitSubmissionEvidence, makeOpportunityId } from "./events.js";
import { resolveBribeGasBasis } from "../shared/submission-fees.js";
import {
  canPayBribeViaCoinbase,
  resolveCoinbaseSweepGasOverhead,
  supportsBotVmNativeCoinbaseSweep,
  type BribePaymentMode,
} from "../shared/coinbase-bribe.js";
import { assertCoinbaseTipperDeployed } from "../submitter.js";
import type { BuilderEvidenceSink } from "../shared/builder-observations.js";
import { SubmissionFollowup } from "../shared/submission-followup.js";
import type { CanonicalSource } from
  "./venues/adapter-request-program.js";
import { normalizeTransactionOrigin } from "./adapter-work-intent.js";
import {
  productionFamilyStartupManifest,
} from "./production-family-startup-manifest.js";
import {
  PRODUCTION_FAMILY_ACTIVATIONS,
} from "./venues/production-family-composition.js";
import { assertFamilyActivationEnvironment } from "./venues/production-families/activation.js";
import {
  resolveBackrunTriggerSource,
  startMevBlockerBackrunTrigger,
  type MevBlockerBackrunTrigger,
} from "./runtime/mev-blocker-backrun-trigger.js";
import { createBundleRouter } from "./execution/bundle-router.js";
import { liveExecutionSigner } from "./live-signer.js";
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
import type { StrictProductionRuntimeSession } from "./strict-production-runtime-session.js";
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
  hashTokenGraph,
} from "./strategy-views.js";
import {
  MempoolIntakeRefreshSignal,
} from "./mempool-intake-refresh-signal.js";
import { computeBidEth, evaluateEv, valueInEth } from "./ev-evaluator.js";
import {
  createProfitTokenValuation,
  type ProfitTokenValuation,
} from "./profit-token-valuation.js";
import { loadForceIncludeRouters } from "./force-include.js";
import {
  BlockScanBackrunStateBridge,
  BufferedBlockScanBackrunStatePublisher,
} from "./blockscan-backrun-state-bridge.js";
import {
  type StrictSessionProvider,
} from
  "./strict-current-runtime-coordinator.js";
import {
  SourceSimulationWork,
  prepareBlockScanExecutionWorkerFork,
  type BlockScanPendingEvidenceTrigger,
  type SourceSimulationFactory,
} from "./blockscan-runtime-loop.js";
import { shouldRunFinalVerify } from "./solver/final-verify-gate.js";
import { blockScanEdgeKey } from "./venues/blockscan-state-capability.js";
import { AnvilSolver, type ResolvedPlan } from "./solver/solver.js";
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
import {
  type AdapterWorkControl,
} from "./adapter-work-intent.js";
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
import { validateLiveEnvelope } from "./live-envelope.js";
import { assertPendingBoundedLiveSession } from "../shared/bounded-live-session.js";
import { RevmFatalError, type RevmFatalReason } from "./revm-sim-client.js";
import { RpcAnvilLiveBackend } from "./live-backends/rpc-anvil-live-backend.js";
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
  blindProductionCanonicalJson,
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
  createBlindProductionStaticArtifacts,
  installBlindProductionControlInput,
  normalizeBlindArtifactValue,
  type PreparedBlindProductionArtifacts,
} from "./blind-production-runtime.js";
import {
  assembleLiveBlockScanRuntime,
  buildBlockScanPricedTokens,
  createBlockScanLiveAmountSelectorFactory,
  createBlockScanPriceRuntime,
  createLiveRuntimeStop,
  createLiveSourceSimulationFactory,
  formatBlockScanRing,
  formatBlockScanRouteKey,
  logBlockScanAmountEvent,
  maybeSubmitBlockScanAtomic,
  readBlockHash,
  readUncachedLatestBlock,
  resolveBlockScanAtomicPolicy,
  resolveBlockScanCoreConfig,
  resolvedRouteSummary,
  type BlockScanAtomicPolicy,
  type BlockScanFinalSimEvTelemetry,
} from "./runtime/live-blockscan-runtime.js";
export {
  assembleLiveBlockScanRuntime,
  buildBlockScanPricedTokens,
  createBlockScanLiveAmountSelectorFactory,
  createBlockScanPriceRuntime,
  createLiveRuntimeStop,
  createLiveSourceSimulationFactory,
  logBlockScanAmountEvent,
  maybeSubmitBlockScanAtomic,
  resolveBlockScanAtomicPolicy,
  resolveBlockScanCoreConfig,
  type BlockScanAtomicPolicy,
  type BlockScanFinalSimEvTelemetry,
};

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
  nativeCoinbaseSweep?: boolean;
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

function liveWsUrl(rpcUrl: string): string {
  return (
    process.env.SEARCHER_LIVE_WS_URL ??
    process.env.MAINNET_WS_URL ??
    rpcUrl.replace(/^http(s?):\/\//, (_m, s) => (s ? "wss://" : "ws://"))
  );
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

  const provider = createGzipJsonRpcProvider(rpcUrl);
  const origProviderSend = provider._send.bind(provider);
  provider._send = (payload) => {
    recordAlchemyJsonRpcPayload(payload, rpcUrl);
    return origProviderSend(payload);
  };
  const config = buildConfig(provider);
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
  let liveNativeCoinbaseSweep = false;
  if (!config.dryRun) {
    assertPendingBoundedLiveSession({
      wallet: executionIdentity.transactionOrigin,
      executor: executionIdentity.executor,
      profitMode: config.blockScanProfitMode,
    });
    if (config.bribePaymentMode === "coinbase-transfer") {
      const deployedExecCode = await provider.getCode(executionIdentity.executor);
      liveNativeCoinbaseSweep = supportsBotVmNativeCoinbaseSweep(deployedExecCode);
      if (!liveNativeCoinbaseSweep) {
        await assertCoinbaseTipperDeployed(provider);
      }
    }
  }
  config.nativeCoinbaseSweep = liveNativeCoinbaseSweep;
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
    nativeCoinbaseSweep: liveNativeCoinbaseSweep,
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

  // Live simulation uses the remote node; no local engine is started.
  if (config.liveBackend !== "rpc") throw new Error("live simulation requires node RPC; local REVM backends are disabled");

  let processedHints = 0;
  let busy = false;
  const backrunStatePublisher = new BufferedBlockScanBackrunStatePublisher(
    blockScanBackrunState,
    () => busy,
  );
  let activeBlindSourceHead: BlindProductionSourceHeadControl | null = null;
  let preparedBlindBase: BlindProductionPrepareControl | null = null;
  let preparedBlindDynamicResetNonce: string | null = null;
  let preparedBlindArtifacts: PreparedBlindProductionArtifacts | null = null;
  let activeBlindSimulationWork: SourceSimulationWork | undefined;
  let activeHintSimulationWork: SourceSimulationWork | undefined;
  let hintGeneration = 0;
  let latestObservedBlockTimestampSec: number | null = null;
  let rearmHeadWatchdog: (afterPoll?: boolean) => void = () => {};

  // One strategy per process: the victim trigger reuses the BlockScan runtime
  // (pricing, touch, compile, simulate, guard) but replaces per-head scanning.
  const backrunTrigger = resolveBackrunTriggerSource(process.env.SEARCHER_BACKRUN_TRIGGER);
  if (backrunTrigger !== "off") {
    if (!enableBlockScan) throw new Error("SEARCHER_BACKRUN_TRIGGER requires SEARCHER_ENABLE_BLOCK_SCAN=1 (shared runtime)");
    if (sourceMode !== "disabled") {
      throw new Error("SEARCHER_BACKRUN_TRIGGER requires the legacy victim feed off (SEARCHER_ENABLE_BACKRUN=0)");
    }
    if (blindProductionAudit) throw new Error("SEARCHER_BACKRUN_TRIGGER is incompatible with blind production audit");
  }
  let backrunTriggerHandle: MevBlockerBackrunTrigger | undefined;

  const liveBlockScan = await assembleLiveBlockScanRuntime({
    env: process.env,
    cliArgs: process.argv.slice(2),
    pricesOnlyHeads: backrunTrigger !== "off",
    provider,
    rpcUrl: config.rpcUrl,
    botvmAddress: config.botvmAddress,
    walletAddress: config.wallet.address,
    defaultGasUsed: config.defaultGasUsed,
    atomicPolicy: config,
    profitTokenValuation,
    sharedPlanner: planner,
    backrunStatePublisher,
    bundleRouter,
    submissionCoordinator,
    eventContext,
    runtimeAbort: blockScanRuntimeAbort,
    requestRuntimeStop,
    onSimulationFatal,
    isShuttingDown: () => shuttingDown,
    maxCandidates,
    maxRotationsPerPath,
    onObservedBlockTimestamp: (timestampSec) => {
      latestObservedBlockTimestampSec = timestampSec;
      rearmHeadWatchdog(false);
    },
    blind: {
      enabled: blindProductionAudit,
      installForkBotVm: blindInstallForkBotVm,
      activeSource: () => activeBlindSourceHead,
      preparedBase: () => preparedBlindBase,
      preparedArtifacts: () => preparedBlindArtifacts,
      dynamicResetNonce: () => preparedBlindDynamicResetNonce,
    },
  });

  const {
    sqlProducer,
    intake,
    blockScanGraph,
    priceRuntime: { strictSessionFor, currentRuntimeCoordinator },
    sourceSimulationFactory,
    simRejects: blockScanSimRejects,
    startupExecutionPreflight,
    executionWorkers: blockScanExecutionWorkers,
    finalSimulationWorkers: blockScanFinalSimulationWorkers,
    frozenProducerTopology,
    activityProvider: blockScanActivityProvider,
    runtimeLoop: blockScanRuntimeLoop,
    blockScanCfg,
    blockScanStageSettings,
    blockScanNMinusOneFallback,
    blockScanNMinusOneStateBudgetMs,
    blockScanNMinusOneMaxGraphLagBlocks,
    blockScanExactRefineEnabled,
  } = liveBlockScan;
  const {
    passBudgetMs: blockScanPassBudgetMs,
    largeGraphPassBudgetMs: blockScanLargeGraphPassBudgetMs,
    largeGraphEdgeThreshold: blockScanLargeGraphEdgeThreshold,
    solveReserveMs: blockScanSolveReserveMs,
    solveConcurrency: blockScanSolveConcurrency,
    solverSearch: blockScanSolverSearch,
    refineCandidates: blockScanRefineCandidates,
    exactRefineHardBudgetMs: blockScanExactRefineHardBudgetMs,
    exactConcurrency: blockScanExactConcurrency,
    exactProbeTimeoutMs: blockScanExactProbeTimeoutMs,
    exactRpcBatchSize: blockScanExactRpcBatchSize,
    exactRpcBatchConcurrency: blockScanExactRpcBatchConcurrency,
    stateRpcBatchConcurrency: blockScanStateRpcConcurrency,
  } = blockScanStageSettings;
  const { runtimeRoot: strictRuntimeRoot, graph, graphViewCoordinator, flashTokens, lineage } = sqlProducer;

  const mainnetBackend: TokenQueryBackend = {
    call: async (req) => provider.call(req),
    getLogs: async (req) => provider.send("eth_getLogs", [req]),
  };
  const tokenIndex = buildTokenIndex(graph);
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
  const knownPoolAddrs = new Set(allPoolMap.keys());
  const mempoolIntakeRefresh = new MempoolIntakeRefreshSignal();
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
    if (backrunTrigger === "mev-blocker") {
      void startMevBlockerBackrunTrigger({
        runtime: liveBlockScan,
        provider,
        rpcUrl: config.rpcUrl,
        executorAddress: config.botvmAddress,
        ownerAddress: config.wallet.address,
        ...(config.wallet instanceof ethers.Wallet ? { signerPrivateKey: config.wallet.privateKey } : {}),
        dryRun: config.dryRun,
        env: process.env,
      }).then((handle) => {
        backrunTriggerHandle = handle;
        if (shuttingDown) void handle.stop();
      }).catch((error) => {
        requestRuntimeStop.fail(error instanceof Error ? error : new Error(String(error)));
      });
    }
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
      clearHeadWatchdog();
      blockScanHeadFeed?.close();
      logStageCounters(counters);
      cancelScheduledWarm();
      provider.removeAllListeners("block");
      try {
        await backrunTriggerHandle?.stop().catch(() => {});
        const settled = await Promise.allSettled([
          liveBlockScan.shutdown(),
          activeHintSimulationWork?.closeAndDrain(),
          activeBlindSimulationWork?.closeAndDrain(),
        ]);
        const failure = settled.find((result) => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
      } catch (error) {
        console.warn(
          `[searcher/live] block-scan shutdown failed: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // Keep recording receipts while existing runtime workers drain; never start new trading work.
      try { await submissionFollowup?.close(); }
      catch { console.warn("[searcher/live] submission follow-up evidence incomplete at shutdown"); }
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
            ? sim.gasUsed + resolveCoinbaseSweepGasOverhead(ctx.config.nativeCoinbaseSweep)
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
