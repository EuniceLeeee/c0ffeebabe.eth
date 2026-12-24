import { readFileSync } from "node:fs";
import { dirname, join, resolve, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { ethers } from "ethers";
import { resolveLiveSqlInputPathHops, resolveLiveStartupRevertFilter } from "./live-sql-pricing-admission.js";
export { resolveLiveSqlInputPathHops, resolveLiveStartupRevertFilter };
import { type ProfitMode } from "../shared/profit-mode.js";
import { recordAlchemyJsonRpcPayload } from "../shared/state/alchemy-rpc-meter.js";
import { createGzipJsonRpcProvider, isLoopbackRpcUrl } from "../shared/rpc/gzip-json-rpc-provider.js";
import "../shared/adapters/index.js";
import {
  forkBotVmInstallationEnabled,
  forkBotVmRuntimeReceipt,
  type ForkBotVmRuntimeReceipt,
} from "../shared/executor/botvm-executor.js";
import { BLOCKSCAN_ENUMERATION_DEFAULTS } from "./blockscan-enumeration-config.js";
import { resolveBlockScanPricingSourceMode } from "./blockscan-pricing-source-mode.js";
export { resolveBlockScanLiveStageSettings, resolveBlockScanRefineCandidates, type BlockScanLiveStageSettings } from "./blockscan-live-stage-settings.js";
import { startBlockScanHeadFeed, startBeaconHeadSseFeed } from "./blockscan-head-feed.js";
import { initEvents, emitSubmissionEvidence } from "./events.js";
import { resolveBribeGasBasis } from "../shared/submission-fees.js";
import {
  supportsBotVmNativeCoinbaseSweep,
  type BribePaymentMode,
} from "../shared/coinbase-bribe.js";
import { assertCoinbaseTipperDeployed } from "../submitter.js";
import type { BuilderEvidenceSink } from "../shared/builder-observations.js";
import { SubmissionFollowup } from "../shared/submission-followup.js";
import { normalizeTransactionOrigin } from "./adapter-work-intent.js";
import {
  productionFamilyStartupManifest,
} from "./production-family-startup-manifest.js";
import {
  PRODUCTION_FAMILY_ACTIVATIONS,
} from "./venues/production-family-composition.js";
import { assertFamilyActivationEnvironment } from "./venues/production-families/activation.js";
import { PRODUCTION_STRICT_FAMILY_DECLARATIONS } from "./strict-production-family-declarations.js";
import {
  type MevBlockerBackrunTrigger,
} from "./runtime/mev-blocker-backrun-trigger.js";
import {
  parseBackrunTriggerConfig,
  startPublicMempoolBackrunTrigger,
} from "./runtime/public-mempool-backrun-trigger.js";
import {
  resolveOrderflowJournalDirFromContinuationDir,
} from "./orderflow/observed-orderflow-journal.js";
import {
  resolveFlightRecorderEnabled,
  VictimFlightRecorder,
} from "./backrun/victim-flight-recorder.js";
import { createBundleRouter, type BundleRouter } from "./execution/bundle-router.js";
import { ContinuationMismatchError } from "./blockscan-live-continuation.js";
import { liveExecutionSigner } from "./live-signer.js";
import { SubmissionCoordinator } from "./execution/submission-coordinator.js";
import { TemplatePlanner } from "./planner/planner.js";
import {
  hashTokenGraph,
} from "./strategy-views.js";
import { computeBidEth, valueInEth } from "./ev-evaluator.js";
import {
  createProfitTokenValuation,
} from "./profit-token-valuation.js";
import {
  SourceSimulationWork,
  prepareBlockScanExecutionWorkerFork,
} from "./blockscan-runtime-loop.js";
import { validateLiveEnvelope } from "./live-envelope.js";
import { assertPendingBoundedLiveSession } from "../shared/bounded-live-session.js";
import { type RevmFatalReason } from "./revm-sim-client.js";
import {
  parseLiveBackendKind,
  type LiveBackendKind,
} from "./live-state-backend.js";
import { PinnedRethQuoteBackend } from "./pinned-reth-quote-backend.js";
import {
  BLIND_PRODUCTION_RAW_PROFILE,
  BLIND_PRODUCTION_READY_PREFIX,
  blindProductionAuditHash,
  blindProductionCanonicalJson,
  type BlindProductionPrepareControl,
  type BlindProductionSourceHeadControl,
} from "./blind-production-audit.js";
import {
  blindProductionArtifactReceipt,
  createBlindProductionArtifact,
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
import { createProductionRuntime } from "./production-runtime.js";
import {
  buildBlockScanPricedTokens,
  createBlockScanLiveAmountSelectorFactory,
  createBlockScanPriceRuntime,
  createLiveRuntimeStop,
  createLiveSourceSimulationFactory,
  logBlockScanAmountEvent,
  maybeSubmitBlockScanAtomic,
  readBlockHash,
  resolveBlockScanAtomicPolicy,
  resolveBlockScanCoreConfig,
  type BlockScanAtomicPolicy,
  type BlockScanFinalSimEvTelemetry,
} from "./runtime/live-blockscan-runtime.js";
export {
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

const DEFAULT_BLOCKSCAN_MAX_HOPS = BLOCKSCAN_ENUMERATION_DEFAULTS.maxHops;

interface LiveConfig {
  rpcUrl: string;
  /** WebSocket URL for block-scan newHeads subscription. */
  wsUrl: string;
  liveBackend: LiveBackendKind;
  botvmAddress: string;
  wallet: ReturnType<typeof liveExecutionSigner>;
  defaultGasUsed: number;
  inclusionWatchBlocks: number;
  dryRun: boolean;
  /** Submit +EV block-scan atomic bundles through the standalone bundle path. Default OFF. */
  blockScanSubmit: boolean;
  /** Phantom-profit guard: reject final profit > this many bps of the flash
   *  notional. */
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
  /** Explicit bounded block-scan competition experiment. */
  blockScanProfitMode: ProfitMode;
  /** Minimum kept profit (ETH wei) after gas + bribe, for the EV gate. */
  minNetEth: bigint;
  /** Optional discount applied to simulated profit before the EV gate and
   *  bribe sizing, in bps. */
  profitHaircutBps: number;
  /** Independent final-verify admission floor. */
  finalVerifyFloorBps: bigint;
}

export { computeBidEth, valueInEth };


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
  const finalVerifyMaxHops = Number(
    process.env.SEARCHER_BLOCKSCAN_MAX_HOPS ?? DEFAULT_BLOCKSCAN_MAX_HOPS,
  );
  const wsUrl = liveWsUrl(rpcUrl);

  return {
    rpcUrl,
    wsUrl,
    liveBackend: parseLiveBackendKind(process.env.SEARCHER_LIVE_BACKEND ?? "rpc"),
    botvmAddress: ethers.getAddress(botvmAddress),
    wallet,
    defaultGasUsed: Number(process.env.SEARCHER_BACKRUN_GAS_USED ?? "12000000"),
    ...resolveBlockScanAtomicPolicy(process.env, finalVerifyMaxHops),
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
  const profitTokenValuation = createProfitTokenValuation();
  const planner = new TemplatePlanner();
  planner.setProfitTokenValuation(profitTokenValuation);
  const maxCandidates = Number(process.env.SEARCHER_MAX_CANDIDATES ?? "20");
  const maxRotationsPerPath = Number(process.env.SEARCHER_MAX_ROTATIONS_PER_PATH ?? "3");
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
  console.log(
    `[searcher/live] bribeBps=${config.bribeBps} ` +
      `bribeAllAboveGas=${config.bribeAllAboveGas ? "on" : "off"} ` +
      `maxProfitBpsOfFlash=${config.maxProfitBpsOfFlash} ` +
      `ethUsd=chainlink-canonical-parent`,
  );
  console.log(
    `[searcher/live] evGate=${config.evGate ? "on" : "off"} minNetEth=${config.minNetEth} ` +
      `gasPrice=exact-next-block-eip1559 ` +
      `profitHaircut=${(config.profitHaircutBps / 100).toFixed(0)}%`,
  );
  console.log(`[searcher/live] wallet=${config.wallet.address}`);
  console.log(`[searcher/live] botvm=${config.botvmAddress}`);
  console.log(`[searcher/live] liveBackend=${config.liveBackend}`);
  console.log(`[searcher/live] mode=${config.dryRun ? "dry-run" : "live-submit"}`);
  console.log(`[searcher/live] maxCandidates=${maxCandidates}`);
  console.log(
    `[searcher/live] maxRotationsPerPath=${maxRotationsPerPath} ` +
      `blockScanScannerMaxHops=${blockScanMaxHops}`,
  );

  // Live simulation uses the remote node; no local engine is started.
  if (config.liveBackend !== "rpc") throw new Error("live simulation requires node RPC; local REVM backends are disabled");

  let activeBlindSourceHead: BlindProductionSourceHeadControl | null = null;
  let preparedBlindBase: BlindProductionPrepareControl | null = null;
  let preparedBlindDynamicResetNonce: string | null = null;
  let preparedBlindArtifacts: PreparedBlindProductionArtifacts | null = null;
  let activeBlindSimulationWork: SourceSimulationWork | undefined;
  let latestObservedBlockTimestampSec: number | null = null;
  let rearmHeadWatchdog: (afterPoll?: boolean) => void = () => {};

  // One strategy per process: the victim trigger reuses the BlockScan runtime
  // (pricing, touch, compile, simulate, guard) but replaces per-head scanning.
  const backrunTriggerConfig = parseBackrunTriggerConfig(process.env.SEARCHER_BACKRUN_TRIGGER);
  const backrunTrigger = backrunTriggerConfig.mode;
  if (backrunTrigger !== "off") {
    if (!enableBlockScan) throw new Error("SEARCHER_BACKRUN_TRIGGER requires SEARCHER_ENABLE_BLOCK_SCAN=1 (shared runtime)");
    if (blindProductionAudit) throw new Error("SEARCHER_BACKRUN_TRIGGER is incompatible with blind production audit");
  }
  let backrunTriggerHandle: MevBlockerBackrunTrigger | undefined;
  let sharedFlightRecorder: VictimFlightRecorder | undefined;

  const explicitOrderflowJournalDir = process.env.SEARCHER_ORDERFLOW_JOURNAL_DIR?.trim();
  const explicitEventsPath = process.env.SEARCHER_EVENTS_PATH?.trim();
  const sharedOrderflowJournalDir = enableBlockScan
    ? explicitOrderflowJournalDir
      ? resolve(explicitOrderflowJournalDir)
      : explicitEventsPath
        ? join(dirname(resolve(explicitEventsPath)), "orderflow-journal")
        : resolveOrderflowJournalDirFromContinuationDir(
            process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR,
          )
    : null;

  const productionRuntime = await createProductionRuntime({
    provenance: Object.freeze({
      hostKind: config.dryRun ? "dry-run" : "live",
      sourceMode: "workspace",
      codeRoot: process.cwd(),
      ...(process.env.SEARCHER_RUNTIME_COMMIT ? { commit: process.env.SEARCHER_RUNTIME_COMMIT } : {}),
      diagnosticOverrides: Object.freeze([]),
    }),
    ...(sharedOrderflowJournalDir
      ? {
          orderflowJournal: {
            directory: sharedOrderflowJournalDir,
            onError: (err) => console.warn(`[searcher/orderflow-journal] error: ${err.message}`),
            onCloseReceipt: (receipt, persisted) => {
              if (!receipt.clean || persisted.persistError) {
                console.warn(
                  `[searcher/orderflow-journal] close-receipt-unclean=${JSON.stringify({
                    ...receipt,
                    receiptPath: persisted.receiptPath,
                    persistError: persisted.persistError,
                  })}`,
                );
              } else {
                console.log(
                  `[searcher/orderflow-journal] close-receipt=${JSON.stringify({
                    clean: receipt.clean,
                    recordsWritten: receipt.recordsWritten,
                    minHeadBlock: receipt.minHeadBlock,
                    maxHeadBlock: receipt.maxHeadBlock,
                    lastSealedHeadBlock: receipt.lastSealedHeadBlock,
                    receiptPath: persisted.receiptPath,
                  })}`,
                );
              }
            },
          },
        }
      : {}),
    blockScan: {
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
    },
  });
  const liveBlockScan = productionRuntime.blockScanRuntime;

  const {
    sqlProducer,
    intake,
    blockScanGraph,
    priceRuntime: { currentRuntimeCoordinator },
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
    exactConcurrency: blockScanExactConcurrency,
    exactProbeTimeoutMs: blockScanExactProbeTimeoutMs,
    exactRpcBatchSize: blockScanExactRpcBatchSize,
    exactRpcBatchConcurrency: blockScanExactRpcBatchConcurrency,
    stateRpcBatchConcurrency: blockScanStateRpcConcurrency,
  } = blockScanStageSettings;
  const { graph, graphViewCoordinator, flashTokens, lineage } = sqlProducer;

  const fundingTokenUniverseBinding = blindProductionAudit
    ? Object.freeze({
        enumeratedAtBlock: lineage.cutoffNumber,
        tokenCount: flashTokens.length,
        tokenSetSha256: blindProductionAuditHash(flashTokens),
      })
    : null;
  console.log(
    `[searcher/live] routing graph: ${graph.length} edges | flash tokens: ${flashTokens.length}`,
  );
  const wsHeadPrimary = enableBlockScan && !blindProductionAudit && Boolean(config.wsUrl);

  const {
    rpcUrl: _blindRpcUrl,
    wsUrl: _blindWsUrl,
    wallet: blindWallet,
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
    // attempt. Clear dynamic publishers before rebuilding N-1: the
    // coordinator will retain only this attempt's fresh N-1 predecessor.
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
    submissionCoordinator.onBlock(blockNumber);
    if (enableBlockScan) blockScanRuntimeLoop.schedule(blockNumber);
  };
  const loopbackRpc = isLoopbackRpcUrl(config.rpcUrl);
  const armWatchdogDelayMs = (afterPoll = false): number => {
    if (!wsHeadSubscribed) return loopbackRpc ? 400 : 2_000;
    if (latestObservedBlockTimestampSec === null) return 12_800;
    const expectedNextMs = (latestObservedBlockTimestampSec + 12) * 1_000 + (loopbackRpc ? 400 : 800);
    const remainingMs = expectedNextMs - Date.now();
    return remainingMs >= (afterPoll ? (loopbackRpc ? 1_000 : 2_500) : 1_500) ? remainingMs : (loopbackRpc ? 1_000 : 2_500);
  };
  let canonicalHeadPollInFlight = false;
  const pollCanonicalHeadNow = (): void => {
    if (canonicalHeadPollInFlight || shuttingDown || blockScanRuntimeAbort.signal.aborted) return;
    canonicalHeadPollInFlight = true;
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
        canonicalHeadPollInFlight = false;
      });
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
  const beaconSseUrl = (process.env.SEARCHER_BEACON_SSE_URL ?? "").trim();
  let lastBeaconSlot = 0;
  const beaconHeadSseFeed = beaconSseUrl && !blindProductionAudit
    ? startBeaconHeadSseFeed({
      beaconUrl: beaconSseUrl,
      signal: blockScanRuntimeAbort.signal,
      onBeaconHead(ev) {
        if (ev.slot <= lastBeaconSlot) return;
        lastBeaconSlot = ev.slot;
        // Beacon head is advisory only: trigger an immediate canonical Reth blockNumber
        // check so canonical Reth block hash remains sole state authority.
        pollCanonicalHeadNow();
      },
      onStatus(status) {
        console.log(`[searcher/beacon-head-sse] ${status}`);
      },
    })
    : undefined;
  let backrunTriggerStartup: Promise<void> | undefined;
  if (enableBlockScan && !blindProductionAudit) {
    if (!wsHeadPrimary) {
      // HTTP remains the fallback when WS is unavailable. Both feed the same
      // latest-head scheduler.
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
    submissionFollowup?.noteHead(startupHead, null, "startup");
    blockScanRuntimeLoop.schedule(startupHead);
    rearmHeadWatchdog(false);
    const sharedOrderflowJournal = productionRuntime.orderflowJournal;
    const flightRecorderRoot =
      process.env.SEARCHER_FLIGHT_RECORDER_DIR?.trim() ||
      (process.env.SEARCHER_EVENTS_PATH?.trim()
        ? join(dirname(process.env.SEARCHER_EVENTS_PATH.trim()), "flight-recorder")
        : process.env.SEARCHER_BACKRUN_SHADOW_LOG?.trim()
          ? join(dirname(process.env.SEARCHER_BACKRUN_SHADOW_LOG.trim()), "flight-recorder")
          : null);
    if (flightRecorderRoot && resolveFlightRecorderEnabled(process.env)) {
      try {
        sharedFlightRecorder = new VictimFlightRecorder({
          directory: flightRecorderRoot,
          releaseCommit: process.env.SEARCHER_RUNTIME_COMMIT?.trim() || undefined,
          botvmAddress: config.botvmAddress,
        });
      } catch (frErr) {
        console.warn(
          `[searcher/flight-recorder] disabled due to init error: ${frErr instanceof Error ? frErr.message : String(frErr)}`,
        );
        sharedFlightRecorder = undefined;
      }
    }
    const closeAndRecordOrderflowJournal = async (): Promise<void> => {
      try {
        await productionRuntime.closeOrderflowJournal();
      } catch (closeErr) {
        console.warn(
          `[searcher/orderflow-journal] close-failed: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`,
        );
      }
    };
    if (backrunTrigger !== "off") {
      backrunTriggerStartup = startPublicMempoolBackrunTrigger({
        runtime: liveBlockScan,
        ensureBackrunRuntime: productionRuntime.ensureBackrunRuntime,
        provider,
        rpcUrl: config.rpcUrl,
        wsUrl: config.wsUrl,
        executorAddress: config.botvmAddress,
        ownerAddress: config.wallet.address,
        ...(config.wallet instanceof ethers.Wallet ? { signerPrivateKey: config.wallet.privateKey } : {}),
        dryRun: config.dryRun,
        env: process.env,
        evidence: recordSubmissionEvidence,
        sharedOrderflowJournal,
        ...(sharedFlightRecorder ? { flightRecorder: sharedFlightRecorder } : {}),
        signal: blockScanRuntimeAbort.signal,
      }).then(async (handle) => {
        backrunTriggerHandle = {
          victimRuntime: handle.victimRuntime,
          getStateStreamConnectionFlags: handle.getStateStreamConnectionFlags,
          metrics: () => handle.metrics(),
          async stop() {
            await handle.stop().catch(() => {});
            await closeAndRecordOrderflowJournal();
          },
        };
        if (shuttingDown) {
          await backrunTriggerHandle.stop();
        }
      }).catch(async (error) => {
        await closeAndRecordOrderflowJournal();
        if (shuttingDown && error === blockScanRuntimeAbort.signal.reason) return;
        requestRuntimeStop.fail(error instanceof Error ? error : new Error(String(error)));
      });
    } else if (sharedOrderflowJournal) {
      const unsubPassive = liveBlockScan.onPricingPublished((snap) => {
        if (!snap.effectiveMids?.complete) return;
        sharedOrderflowJournal.recordHeadObserved({
          headBlock: snap.sourceBlock,
          blockHash: snap.sourceBlockHash,
          flags: {
            mevBlockerConnected: false,
            publicMempoolConnected: false,
            publicMempoolSpan2: false,
            mevBlockerSpan2: false,
            stateStreamBomboraConnected: false,
            stateStreamTitanEuConnected: false,
            stateStreamOtherConnected: false,
          },
        });
      });
      backrunTriggerHandle = {
        victimRuntime: undefined as never,
        metrics: () => ({ mode: "off" }),
        async stop() {
          unsubPassive();
          await closeAndRecordOrderflowJournal();
        },
      };
    }
  } else if (!blindProductionAudit) {
    provider.on("block", (blockNumber: number) => {
      dispatchObservedHead(blockNumber, null, "http");
    });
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
      beaconHeadSseFeed?.close();
      provider.removeAllListeners("block");
      try {
        await backrunTriggerStartup?.catch(() => {});
        await backrunTriggerHandle?.stop().catch(() => {});
        const settled = await Promise.allSettled([
          productionRuntime.shutdown(),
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
      // Close flight-recorder idempotently after trading & journal flushes; never build SQLite synchronously on SIGTERM.
      try { sharedFlightRecorder?.close(); }
      catch { /* never fail shutdown on telemetry close */ }
    })();
    return stopRuntimePromise;
  };
  requestRuntimeStop.installDrain(stopRuntime);
  const shutdown = requestRuntimeStop.shutdown;
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    await new Promise<void>((resolveWait) => {
      if (blockScanRuntimeAbort.signal.aborted) {
        resolveWait();
        return;
      }
      const keepAlive = setInterval(() => {}, 60_000);
      blockScanRuntimeAbort.signal.addEventListener(
        "abort",
        () => {
          clearInterval(keepAlive);
          resolveWait();
        },
        { once: true },
      );
    });
  } finally {
    await stopRuntime();
  }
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[searcher/live] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(err instanceof ContinuationMismatchError ? err.exitCode : 1);
  });
}
