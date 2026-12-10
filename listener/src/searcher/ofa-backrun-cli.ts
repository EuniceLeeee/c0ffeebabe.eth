import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { MevBlockerWsCollector, DEFAULT_MEV_BLOCKER_WS_URL } from "./ofa/collectors/mev-blocker-ws.js";
import { MevBlockerExecutor } from "./ofa/executors/mev-blocker-executor.js";
import { catchUpShadowGraphByLogs } from "./ofa/live-block-catchup.js";
import { OfaPriceFeedIpcClient } from "./ofa/price-feed-ipc.js";
import { openProductionOfaRouteCompiler, type ProductionOfaRouteCompiler } from "./ofa/production-route-compiler.js";
import { ShadowPriceGraph } from "./ofa/shadow-price-graph.js";
import {
  parseHexQuantity,
  scrubOfaSecrets,
  toHexQuantity,
  type OfaBlockHeader,
  type OfaPendingTxEvent,
} from "./ofa/types.js";
import {
  createHttpOfaRpcTransport,
  formatEthWei,
  VictimOverlayEvaluator,
  type OfaEvaluatedWave,
  type OfaEvaluationOutcome,
  type OfaRpcTransport,
} from "./ofa/victim-overlay-evaluator.js";
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_OWNER,
} from "./production-startup-package.mjs";
import { ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS } from "./protocol-acceptance-receipt.js";

const DEFAULT_ACCEPTANCE_ROOT = "/opt/mev-cloud/protocol-acceptance";
const DEFAULT_VENUES_ROOT = fileURLToPath(new URL("./venues/selector-native", import.meta.url));
const MAX_MINED_HASHES = 16_384;

export interface ReplayCliConfig {
  readonly rpcUrl: string;
  readonly apiKey: string;
  readonly wsUrl: string;
  readonly acceptanceRoot: string;
  readonly venuesRoot: string;
  readonly ipcSocketPath?: string;
  readonly replayTxHash?: string;
  readonly replayJsonOutput: boolean;
  readonly dryRun: boolean;
  readonly allowLiveSubmission: boolean;
  readonly shadowLogPath?: string;
  readonly maxAgeBlocks: number;
  readonly concurrency: number;
  readonly evalBudgetMs: number;
  readonly bribeBps: number;
  readonly minNetProfitWei: bigint;
  readonly minSpreadBps: number;
  readonly durationSec?: number;
  readonly maxBlocks?: number;
  readonly headPollMs: number;
  readonly enableCompiler: boolean;
  readonly enableCatchup: boolean;
  readonly maxCatchupBlocks: number;
  readonly targetBlockSpan: 1 | 2;
  readonly priceCheckpointPath?: string;
  readonly signerPrivateKey?: string;
  readonly executorAddress: string;
  readonly ownerAddress: string;
}

function readRpcUrlFromFile(path: string): string {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { MAINNET_RPC_URL?: string };
  const url = parsed.MAINNET_RPC_URL?.trim();
  if (!url) throw new Error(`MAINNET_RPC_URL missing in ${path}`);
  return url;
}

export function parseOfaCliArgs(argv: readonly string[], env: NodeJS.ProcessEnv): ReplayCliConfig {
  const args = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq !== -1) {
      args.set(a.slice(2, eq), a.slice(eq + 1));
    } else if (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) {
      args.set(a.slice(2), argv[++i]!);
    } else {
      flags.add(a.slice(2));
    }
  }

  const rpcFile = args.get("rpc-file") ?? env.OFA_RPC_FILE;
  const rpcUrl = (args.get("rpc-url") ?? env.MAINNET_RPC_URL ?? (rpcFile ? readRpcUrlFromFile(rpcFile) : "")).trim();
  if (!rpcUrl) throw new Error("RPC URL required via --rpc-file, --rpc-url, or MAINNET_RPC_URL");

  const replayTxHash = args.get("replay-tx")?.trim();
  const apiKey = (env.MEV_BLOCKER_KEY ?? "").trim();
  if (!replayTxHash && !apiKey) {
    throw new Error("MEV_BLOCKER_KEY environment variable is required (unless running --replay-tx)");
  }

  const dryRun = replayTxHash ? true : flags.has("live") ? false : env.SEARCHER_DRY_RUN !== "0";
  const allowLiveSubmission = !dryRun && env.OFA_ALLOW_LIVE_SUBMISSION === "1";

  return {
    rpcUrl,
    apiKey,
    wsUrl: args.get("ws-url") ?? env.MEV_BLOCKER_WS_URL ?? DEFAULT_MEV_BLOCKER_WS_URL,
    acceptanceRoot: resolve(args.get("acceptance-root") ?? env.SEARCHER_ACCEPTANCE_ROOT ?? DEFAULT_ACCEPTANCE_ROOT),
    venuesRoot: resolve(args.get("venues-root") ?? DEFAULT_VENUES_ROOT),
    ipcSocketPath: (args.get("ipc-socket") ?? env.SEARCHER_OFA_PRICE_IPC_PATH?.trim()) || undefined,
    ...(replayTxHash ? { replayTxHash } : {}),
    replayJsonOutput: flags.has("json"),
    dryRun,
    allowLiveSubmission,
    shadowLogPath: (args.get("shadow-log") ?? env.OFA_SHADOW_LOG_PATH?.trim()) || undefined,
    maxAgeBlocks: Number(
      args.get("max-age-blocks") ?? (dryRun ? "200000" : String(ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS)),
    ),
    concurrency: Math.max(1, Number(args.get("concurrency") ?? env.OFA_EVAL_CONCURRENCY ?? "6")),
    evalBudgetMs: Math.max(
      100,
      Number(args.get("budget-ms") ?? env.OFA_EVAL_BUDGET_MS ?? (replayTxHash ? "4000" : "450")),
    ),
    bribeBps: Number(args.get("bribe-bps") ?? env.OFA_BRIBE_BPS ?? "9500"),
    minNetProfitWei: BigInt(args.get("min-net-profit-wei") ?? env.OFA_MIN_NET_PROFIT_WEI ?? "1000000000000"),
    minSpreadBps: Math.max(1, Number(args.get("min-spread-bps") ?? env.OFA_MIN_SPREAD_BPS ?? "2")),
    durationSec: args.has("duration-sec") ? Number(args.get("duration-sec")) : undefined,
    maxBlocks: (() => {
      const raw = args.get("blocks") ?? args.get("max-blocks") ?? env.OFA_MAX_BLOCKS;
      if (raw === undefined || raw.trim() === "") return undefined;
      const n = Number(raw);
      if (!Number.isSafeInteger(n) || n < 1) throw new Error(`invalid --blocks value: ${raw}`);
      return n;
    })(),
    headPollMs: Math.max(500, Number(args.get("head-poll-ms") ?? "2000")),
    enableCompiler: !flags.has("no-compiler") && env.OFA_DISABLE_COMPILER !== "1",
    enableCatchup: !flags.has("no-catchup") && env.OFA_DISABLE_CATCHUP !== "1",
    maxCatchupBlocks: Math.max(
      1,
      Number(
        args.get("max-catchup-blocks") ??
          env.OFA_MAX_CATCHUP_BLOCKS ??
          String(ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS),
      ),
    ),
    targetBlockSpan:
      Number(args.get("target-block-span") ?? env.OFA_TARGET_BLOCK_SPAN ?? "2") === 1 ? 1 : 2,
    priceCheckpointPath:
      flags.has("no-price-checkpoint") || env.OFA_DISABLE_PRICE_CHECKPOINT === "1"
        ? undefined
        : resolve(
            args.get("price-checkpoint") ??
              env.OFA_PRICE_CHECKPOINT_PATH ??
              resolve(
                args.get("acceptance-root") ?? env.SEARCHER_ACCEPTANCE_ROOT ?? DEFAULT_ACCEPTANCE_ROOT,
                "logs/ofa-price-checkpoint.json.gz",
              ),
          ),
    signerPrivateKey: (env.OFA_SIGNER_KEY ?? env.SEARCHER_PRIVATE_KEY)?.trim() || undefined,
    executorAddress:
      (args.get("botvm-address") ?? env.OFA_EXECUTOR_ADDRESS ?? env.BOTVM_ADDRESS ?? PRODUCTION_BOTVM_ADDRESS).trim(),
    ownerAddress:
      (args.get("botvm-owner") ?? env.OFA_OWNER_ADDRESS ?? env.BOTVM_OWNER ?? PRODUCTION_BOTVM_OWNER).trim(),
  };
}

async function fetchBlockWithTxHashes(
  rpc: OfaRpcTransport,
  blockTag: string,
): Promise<{ header: OfaBlockHeader; txHashes: string[] }> {
  const res = await rpc.postSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "eth_getBlockByNumber",
    params: [blockTag, false],
  });
  if (res.error || !res.result || typeof res.result !== "object") {
    throw new Error(`eth_getBlockByNumber(${blockTag}) failed: ${res.error?.message ?? "empty result"}`);
  }
  const b = res.result as Record<string, unknown>;
  const number = Number(parseHexQuantity(String(b.number ?? "")) ?? 0n);
  const timestamp = Number(parseHexQuantity(String(b.timestamp ?? "")) ?? 0n);
  const baseFeePerGas = parseHexQuantity(String(b.baseFeePerGas ?? "")) ?? 1n;
  const gasLimit = parseHexQuantity(String(b.gasLimit ?? "")) ?? 30_000_000n;
  const gasUsed = parseHexQuantity(String(b.gasUsed ?? "")) ?? 0n;
  const hash = String(b.hash ?? "").toLowerCase();
  const parentHash = String(b.parentHash ?? "").toLowerCase();
  const txHashes = Array.isArray(b.transactions)
    ? (b.transactions as unknown[]).filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase())
    : [];
  return {
    header: { number, hash, parentHash, timestamp, baseFeePerGas, gasLimit, gasUsed },
    txHashes,
  };
}

async function fetchHistoricalPendingTxEvent(
  rpc: OfaRpcTransport,
  txHash: string,
): Promise<{ readonly pendingEvent: OfaPendingTxEvent; readonly minedBlockNumber: number }> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    throw new Error(`invalid --replay-tx hash: ${txHash}`);
  }
  const res = await rpc.postSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "eth_getTransactionByHash",
    params: [txHash],
  });
  if (res.error || !res.result || typeof res.result !== "object") {
    throw new Error(`eth_getTransactionByHash failed for ${txHash}: ${res.error?.message ?? "not found"}`);
  }
  const raw = res.result as Record<string, unknown>;
  const blkNum = parseHexQuantity(typeof raw.blockNumber === "string" ? raw.blockNumber : undefined);
  if (blkNum === null || blkNum <= 1n) {
    throw new Error(`--replay-tx ${txHash} is not mined in a canonical block > 1`);
  }
  const to = typeof raw.to === "string" ? raw.to.toLowerCase() : "";
  if (!/^0x[0-9a-f]{40}$/.test(to)) {
    throw new Error(`--replay-tx ${txHash} is a contract creation tx (missing 'to')`);
  }
  const pendingEvent: OfaPendingTxEvent = {
    source: "historical-replay",
    receivedAtMs: Date.now(),
    hash: txHash.toLowerCase(),
    from: String(raw.from ?? "").toLowerCase(),
    to,
    data: typeof raw.input === "string" ? raw.input : typeof raw.data === "string" ? raw.data : "0x",
    value: typeof raw.value === "string" ? raw.value : "0x0",
    gas: typeof raw.gas === "string" ? raw.gas : "0x1000000",
    ...(typeof raw.gasPrice === "string" ? { gasPrice: raw.gasPrice } : {}),
    ...(typeof raw.maxFeePerGas === "string" ? { maxFeePerGas: raw.maxFeePerGas } : {}),
    ...(typeof raw.maxPriorityFeePerGas === "string" ? { maxPriorityFeePerGas: raw.maxPriorityFeePerGas } : {}),
    nonce: typeof raw.nonce === "string" ? raw.nonce : "0x0",
    ...(typeof raw.type === "string" ? { type: raw.type } : {}),
    ...(Array.isArray(raw.accessList)
      ? { accessList: raw.accessList as OfaPendingTxEvent["accessList"] }
      : {}),
    ...(Array.isArray(raw.authorizationList)
      ? { authorizationList: raw.authorizationList as OfaPendingTxEvent["authorizationList"] }
      : {}),
  };
  return { pendingEvent, minedBlockNumber: Number(blkNum) };
}

async function fetchOwnerBalanceAndNonce(
  rpc: OfaRpcTransport,
  ownerAddress: string,
  blockHash: string,
): Promise<{ readonly balanceWei: bigint; readonly nonce: number } | null> {
  const res = await rpc.postBatch([
    { jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [ownerAddress, blockHash] },
    { jsonrpc: "2.0", id: 2, method: "eth_getTransactionCount", params: [ownerAddress, blockHash] },
  ]);
  if (res[0]?.error || res[1]?.error) return null;
  const bal = parseHexQuantity(typeof res[0]?.result === "string" ? res[0].result : undefined);
  const nonce = parseHexQuantity(typeof res[1]?.result === "string" ? res[1].result : undefined);
  if (bal === null || nonce === null) return null;
  return { balanceWei: bal, nonce: Number(nonce) };
}

export async function runHistoricalVictimReplay(cfg: ReplayCliConfig): Promise<Record<string, unknown>> {
  const secrets = { apiKey: cfg.apiKey, rpcUrl: cfg.rpcUrl, privateKey: cfg.signerPrivateKey };
  const rpc = createHttpOfaRpcTransport(cfg.rpcUrl, Math.max(12, cfg.concurrency * 3));
  const { pendingEvent, minedBlockNumber } = await fetchHistoricalPendingTxEvent(rpc, cfg.replayTxHash!);
  const parentBlockNum = minedBlockNumber - 1;
  const parent = await fetchBlockWithTxHashes(rpc, toHexQuantity(parentBlockNum));

  const loaded = await ShadowPriceGraph.loadFromAcceptanceRoot({
    acceptanceRoot: cfg.acceptanceRoot,
    venuesRoot: cfg.venuesRoot,
    currentHead: parent.header.number,
    maxAgeBlocks: cfg.maxAgeBlocks,
    enforcement: "enforce",
  });

  let routeCompiler: ProductionOfaRouteCompiler | undefined;
  let compilerSummary: Record<string, unknown> | undefined;
  if (cfg.enableCompiler) {
    const opened = await openProductionOfaRouteCompiler({
      graph: loaded.graph,
      sqlInputPath: loaded.sqlInputPath,
      sqlInputSha256: loaded.sqlInputSha256,
      receiptPath: resolve(cfg.acceptanceRoot, "protocol-acceptance-receipt.json"),
      rpcUrl: cfg.rpcUrl,
      rpc,
      source: {
        number: parent.header.number,
        hash: parent.header.hash,
        generation: parent.header.number,
      },
      executorAddress: cfg.executorAddress,
      ownerAddress: cfg.ownerAddress,
      dryRun: true,
      rpcConcurrency: Math.max(8, cfg.concurrency * 2),
    });
    routeCompiler = opened.compiler;
    compilerSummary = {
      native0x10: opened.nativeCoinbaseSweepSupported,
      fast0x12: opened.fastV3SweepSupported,
      extraTouchBindings: opened.extraTouchBindingsCount,
      fundingTokens: opened.supportedFundingTokensCount,
      initMs: Math.round(opened.initMs),
    };
  }

  let catchupSummary: Record<string, unknown> | undefined;
  if (cfg.enableCatchup && routeCompiler && parent.header.number > loaded.graph.currentSourceBlock) {
    const gap = parent.header.number - loaded.graph.currentSourceBlock;
    if (gap <= cfg.maxCatchupBlocks) {
      const res = await catchUpShadowGraphByLogs({
        rpc,
        graph: loaded.graph,
        compiler: routeCompiler,
        fromBlock: loaded.graph.currentSourceBlock,
        fromBlockHash: loaded.graph.currentSourceBlockHash,
        toBlock: parent.header.number,
        toBlockHash: parent.header.hash,
        toParentHash: parent.header.parentHash,
        toHeader: { ...parent.header, transactionHashes: [] },
        maxCatchupBlocks: cfg.maxCatchupBlocks,
      });
      catchupSummary = {
        blocksScanned: res.blocksScanned,
        touchedEdges: res.touchedEdges,
        appliedQuotes: res.appliedQuotes,
        elapsedMs: Math.round(res.elapsedMs),
      };
    } else {
      catchupSummary = { skippedReason: `gap ${gap} > maxCatchupBlocks ${cfg.maxCatchupBlocks}` };
    }
  }

  const emittedWaves: OfaEvaluatedWave[] = [];
  const evaluator = new VictimOverlayEvaluator({
    rpc,
    graph: loaded.graph,
    routeCompiler,
    bribeBps: cfg.bribeBps,
    minNetProfitWei: cfg.minNetProfitWei,
    minSpreadBps: cfg.minSpreadBps,
    evalBudgetMs: cfg.evalBudgetMs,
    onWaveReady: (w) => {
      emittedWaves.push(w);
    },
  });

  const report = await evaluator.evaluate({
    tx: pendingEvent,
    head: parent.header,
    skipSenderNonceCheck: true,
  });

  const summary: Record<string, unknown> = {
    mode: "historical-replay",
    replayTxHash: pendingEvent.hash,
    minedBlock: minedBlockNumber,
    parentBlock: parent.header.number,
    targetBlock: report.targetBlock,
    outcome: report.outcome,
    impactedPoolsCount: report.impact?.triggeredPoolKeys.length ?? 0,
    impactedEdgesCount: report.impact?.triggeredEdgeIds.length ?? 0,
    oracleTriggeredEdgesCount: report.impact?.oracleTriggeredEdgeIds.length ?? 0,
    probedEdgesCount: report.probedEdgesCount ?? 0,
    overlayCandidatesCount: report.overlayCandidatesCount ?? 0,
    diagnostics: report.diagnostics
      ? {
          cyclesTested: report.diagnostics.cyclesTested,
          trialsSimulated: report.diagnostics.trialsSimulated,
          bestGrossWeth: formatEthWei(report.diagnostics.bestGrossWeth),
          bestGasUsed: report.diagnostics.bestGasUsed.toString(),
          flashToken: report.diagnostics.flashToken ?? null,
          loweredMode: report.diagnostics.loweredMode ?? null,
          loweredSavedGas: report.diagnostics.loweredSavedGas?.toString() ?? null,
          sweepMode: report.diagnostics.sweepMode ?? null,
        }
      : null,
    wavesEmitted: emittedWaves.map((w) => ({
      wave: w.wave,
      profitToken: w.profitToken ?? "WETH",
      bribeMode: w.bribeMode ?? "coinbase-transfer",
      sweepMode: w.sweepMode ?? null,
      loweredMode: w.loweredMode ?? null,
      loweredSavedGas: w.loweredSavedGas?.toString() ?? null,
      gasUsed: w.gasUsed.toString(),
      grossProfitEth: formatEthWei(w.expectedGrossProfitWeth),
      coinbaseBidEth: formatEthWei(w.coinbaseBidWei),
      netProfitEth: formatEthWei(w.expectedNetProfitWei),
      evalMs: Math.round(w.evalMs * 100) / 100,
    })),
    timingsMs: Object.fromEntries(
      Object.entries(report.timingsMs).map(([k, v]) => [k, typeof v === "number" ? Math.round(v * 100) / 100 : v]),
    ),
    ...(compilerSummary ? { compiler: compilerSummary } : {}),
    ...(catchupSummary ? { catchup: catchupSummary } : {}),
    ...(report.errorMessage ? { errorMessage: scrubOfaSecrets(report.errorMessage, secrets) } : {}),
  };
  return JSON.parse(scrubOfaSecrets(JSON.stringify(summary), secrets)) as Record<string, unknown>;
}

async function main(): Promise<void> {
  const cfg = parseOfaCliArgs(process.argv.slice(2), process.env);
  if (cfg.replayTxHash) {
    const replayReport = await runHistoricalVictimReplay(cfg);
    console.log(JSON.stringify(replayReport, null, 2));
    return;
  }

  const secrets = { apiKey: cfg.apiKey, rpcUrl: cfg.rpcUrl, privateKey: cfg.signerPrivateKey };
  const safeLog = (msg: string) => console.log(`[ofa-backrun] ${scrubOfaSecrets(msg, secrets)}`);

  const rpc = createHttpOfaRpcTransport(cfg.rpcUrl, Math.max(12, cfg.concurrency * 3));
  const initialHead = await fetchBlockWithTxHashes(rpc, "latest");
  let currentHead: OfaBlockHeader = initialHead.header;
  const minedTxHashes = new Set<string>(initialHead.txHashes);

  safeLog(
    `booting mode=${cfg.dryRun ? "dry-run" : "LIVE"} head=${currentHead.number} ` +
      `baseFeeGwei=${(Number(currentHead.baseFeePerGas) / 1e9).toFixed(4)}`,
  );

  const loaded = await ShadowPriceGraph.loadFromAcceptanceRoot({
    acceptanceRoot: cfg.acceptanceRoot,
    venuesRoot: cfg.venuesRoot,
    currentHead: currentHead.number,
    maxAgeBlocks: cfg.maxAgeBlocks,
    enforcement: "enforce",
    ...(cfg.priceCheckpointPath ? { priceCheckpointPath: cfg.priceCheckpointPath } : {}),
    verifyCheckpointCanonicalHash: async (blockNumber, blockHash) => {
      // Blocks > 64 behind head are finalized on Ethereum PoS; verify canonical hash for recent checkpoints.
      if (currentHead.number - blockNumber > 64) return true;
      const res = await fetchBlockWithTxHashes(rpc, toHexQuantity(blockNumber));
      return res.header.hash.toLowerCase() === blockHash.toLowerCase();
    },
  });
  if (!cfg.dryRun && !loaded.launchGatePassed) {
    throw new Error(
      `Refusing LIVE OFA-Backrun start: protocol acceptance enforce gate failed ` +
        `(ageBlocks=${loaded.ageBlocks}, violations=${loaded.violations.length})`,
    );
  }

  let latestOwnerBalanceWei: bigint | null = null;
  let latestOwnerNonce: number | null = null;
  let latestOwnerSnapshotHash = "";

  if (!cfg.dryRun) {
    if (!cfg.signerPrivateKey) {
      throw new Error("Refusing LIVE OFA-Backrun start: missing OFA_SIGNER_KEY");
    }
    const signerAddress = new ethers.Wallet(cfg.signerPrivateKey).address.toLowerCase();
    if (signerAddress !== cfg.ownerAddress.toLowerCase()) {
      throw new Error(
        `Refusing LIVE OFA-Backrun start: signer address ${signerAddress} does not match BotVM owner ${cfg.ownerAddress.toLowerCase()}`,
      );
    }
    const ownerSnap = await fetchOwnerBalanceAndNonce(rpc, signerAddress, currentHead.hash);
    if (ownerSnap) {
      latestOwnerBalanceWei = ownerSnap.balanceWei;
      latestOwnerNonce = ownerSnap.nonce;
      latestOwnerSnapshotHash = currentHead.hash;
    }
    safeLog(
      `LIVE signer verified: owner=${signerAddress} balance=${formatEthWei(latestOwnerBalanceWei ?? 0n)} ETH nonce=${latestOwnerNonce ?? "-"}`,
    );
  }
  safeLog(
    `ShadowPriceGraph ready: activeFamilies=${loaded.activeSelectors.length + loaded.creditSelectors.length} ` +
      `edges=${loaded.graph.edgeCount} quoted=${loaded.graph.quotedEdgeCount} ` +
      `perBlockRefresh=${loaded.graph.perBlockRefreshEdgeIds.length} ` +
      `anchorBlock=${loaded.anchorBlock} graphBlock=${loaded.graph.currentSourceBlock} ` +
      `fromCheckpoint=${loaded.loadedFromCheckpoint} ageBlocks=${loaded.ageBlocks}`,
  );

  let routeCompiler: ProductionOfaRouteCompiler | undefined;
  if (cfg.enableCompiler) {
    const opened = await openProductionOfaRouteCompiler({
      graph: loaded.graph,
      sqlInputPath: loaded.sqlInputPath,
      sqlInputSha256: loaded.sqlInputSha256,
      receiptPath: resolve(cfg.acceptanceRoot, "protocol-acceptance-receipt.json"),
      rpcUrl: cfg.rpcUrl,
      rpc,
      source: { number: currentHead.number, hash: currentHead.hash, generation: currentHead.number },
      executorAddress: cfg.executorAddress,
      ownerAddress: cfg.ownerAddress,
      dryRun: cfg.dryRun,
      rpcConcurrency: Math.max(8, cfg.concurrency * 2),
    });
    routeCompiler = opened.compiler;
    safeLog(
      `ProductionOfaRouteCompiler ready: botvm=${cfg.executorAddress} owner=${cfg.ownerAddress} ` +
        `native0x10=${opened.nativeCoinbaseSweepSupported} fast0x12=${opened.fastV3SweepSupported} ` +
        `extraTouches=${opened.extraTouchBindingsCount} fundingTokens=${opened.supportedFundingTokensCount} ` +
        `wethFlashSources=${opened.wethFundingChoicesCount} ` +
        `graphEdges=${opened.graphEdgeCount} staticTrialLegs=${opened.trialLegCount} initMs=${opened.initMs.toFixed(0)}`,
    );
  }

  let ipcDeltasApplied = 0;
  let lastIpcBlock = 0;
  let catchupBlocksSynced = 0;
  let catchupQuotesApplied = 0;
  let catchupQuotesRemoved = 0;
  let reorgsRecovered = 0;
  let blockSyncInFlight = false;
  let lastCheckpointSavedBlock = loaded.loadedFromCheckpoint ? loaded.graph.currentSourceBlock : 0;

  const persistCheckpointSafe = (reason: string) => {
    if (!cfg.priceCheckpointPath) return;
    if (loaded.graph.currentSourceBlock <= loaded.anchorBlock) return;
    if (loaded.graph.currentSourceBlock <= lastCheckpointSavedBlock) return;
    try {
      const saved = loaded.graph.savePriceCheckpoint({
        filePath: cfg.priceCheckpointPath,
        acceptanceAnchorBlock: loaded.anchorBlock,
        sqlInputSha256: loaded.sqlInputSha256,
      });
      lastCheckpointSavedBlock = saved.sourceBlock;
      safeLog(
        `price checkpoint saved (${reason}): block=${saved.sourceBlock} quotes=${saved.savedQuotes} ` +
          `sizeKB=${(saved.bytes / 1024).toFixed(1)}`,
      );
    } catch (err) {
      safeLog(`price checkpoint save warning: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // Startup cross-block catch-up (bridges acceptance/checkpoint -> live head via eth_getLogs + shared simulator).
  // Runs up to 2 passes so any blocks mined during the initial catch-up are bridged to 0 lag before WS starts.
  if (cfg.enableCatchup && routeCompiler && currentHead.number > loaded.graph.currentSourceBlock) {
    const gap = currentHead.number - loaded.graph.currentSourceBlock;
    if (gap <= cfg.maxCatchupBlocks) {
      safeLog(`startup catch-up starting: ${loaded.graph.currentSourceBlock} -> ${currentHead.number} (${gap} blocks)...`);
      try {
        for (let pass = 1; pass <= 2; pass++) {
          if (pass === 2) {
            const fresh = await fetchBlockWithTxHashes(rpc, "latest");
            currentHead = fresh.header;
            for (const h of fresh.txHashes) minedTxHashes.add(h);
            routeCompiler.advanceHeadSource({
              number: currentHead.number,
              hash: currentHead.hash,
              generation: currentHead.number,
            });
            if (currentHead.number <= loaded.graph.currentSourceBlock) break;
          }
          const res = await catchUpShadowGraphByLogs({
            rpc,
            graph: loaded.graph,
            compiler: routeCompiler,
            fromBlock: loaded.graph.currentSourceBlock,
            fromBlockHash: loaded.graph.currentSourceBlockHash,
            toBlock: currentHead.number,
            toBlockHash: currentHead.hash,
            toParentHash: currentHead.parentHash,
            toHeader: { ...currentHead, transactionHashes: [] },
            maxCatchupBlocks: cfg.maxCatchupBlocks,
            onProgress: (p) => {
              safeLog(
                `startup catch-up progress pass=${pass} phase=${p.phase} ${p.completed}/${p.total} touched=${p.touchedEdges}`,
              );
            },
          });
          catchupBlocksSynced += res.blocksScanned;
          catchupQuotesApplied += res.appliedQuotes;
          catchupQuotesRemoved += res.removedQuotes;
          if (res.reorgDetected) reorgsRecovered++;
          safeLog(
            `startup catch-up pass=${pass} done: blocks=${res.blocksScanned} logs=${res.logsObserved} ` +
              `touched=${res.touchedEdges} perBlock=${res.perBlockRefreshed} probed=${res.probedEdges} ` +
              `applied=${res.appliedQuotes} removed=${res.removedQuotes} ` +
              `reorg=${res.reorgDetected} wallMs=${Math.round(res.elapsedMs)} graphBlock=${loaded.graph.currentSourceBlock}`,
          );
        }
        persistCheckpointSafe("startup-catchup");
      } catch (err) {
        safeLog(`startup catch-up warning (continuing): ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      safeLog(`startup catch-up skipped: gap=${gap} > maxCatchupBlocks=${cfg.maxCatchupBlocks}`);
    }
  }

  // Optional Unix Domain Socket price-delta subscriber (only enabled when --ipc-socket is explicitly passed)
  let ipcClient: OfaPriceFeedIpcClient | undefined;
  if (cfg.ipcSocketPath) {
    ipcClient = new OfaPriceFeedIpcClient({
      socketPath: cfg.ipcSocketPath,
      onMessage(msg) {
        if (msg.kind === "price_delta") {
          const res = loaded.graph.applyBlockPriceDelta(msg);
          if (msg.sourceBlock > lastIpcBlock) lastIpcBlock = msg.sourceBlock;
          if (res.applied > 0 || res.removed > 0) ipcDeltasApplied++;
        } else if (msg.kind === "head_update") {
          const next: OfaBlockHeader = {
            number: msg.header.number,
            hash: msg.header.hash.toLowerCase(),
            parentHash: msg.header.parentHash.toLowerCase(),
            timestamp: msg.header.timestamp,
            baseFeePerGas: BigInt(msg.header.baseFeePerGas),
            gasLimit: BigInt(msg.header.gasLimit),
            gasUsed: BigInt(msg.header.gasUsed),
          };
          if (next.number > currentHead.number || next.hash !== currentHead.hash) {
            currentHead = next;
            routeCompiler?.advanceHeadSource({
              number: next.number,
              hash: next.hash,
              generation: next.number,
            });
          }
          if (msg.minedTxHashes) {
            for (const h of msg.minedTxHashes) minedTxHashes.add(h.toLowerCase());
          }
        }
      },
      onStatus(status, detail) {
        safeLog(`price-ipc ${status}${detail ? ` (${detail})` : ""}`);
      },
    });
    ipcClient.start();
  }

  const collector = new MevBlockerWsCollector({
    wsUrl: cfg.wsUrl,
    apiKey: cfg.apiKey,
    onLog: (level, msg) => {
      const line = `[ofa/mev-blocker-ws] ${msg}`;
      if (level === "error") console.error(line);
      else if (level === "warn") console.warn(line);
      else console.log(line);
    },
  });

  const executor = new MevBlockerExecutor({
    transport: {
      endpointUrl: collector.wsUrl,
      sendBundleOverWs: (p) => collector.sendBundleOverWs(p),
      cancelBundleOverWs: (u) => collector.cancelBundleOverWs(u),
    },
    dryRun: cfg.dryRun,
    allowLiveSubmission: cfg.allowLiveSubmission,
    targetBlockSpan: cfg.targetBlockSpan,
    minNetProfitWei: cfg.minNetProfitWei,
    shadowLogPath: cfg.shadowLogPath,
    signerPrivateKey: cfg.signerPrivateKey,
    executorAddress: cfg.executorAddress,
    redactionSecrets: secrets,
    getOwnerBalanceWei: async (ownerAddr) => {
      if (latestOwnerBalanceWei !== null && latestOwnerSnapshotHash === currentHead.hash) {
        return latestOwnerBalanceWei;
      }
      const snap = await fetchOwnerBalanceAndNonce(rpc, ownerAddr, currentHead.hash);
      if (snap) {
        latestOwnerBalanceWei = snap.balanceWei;
        latestOwnerNonce = snap.nonce;
        latestOwnerSnapshotHash = currentHead.hash;
        return snap.balanceWei;
      }
      return latestOwnerBalanceWei ?? 0n;
    },
    getOwnerNonce: async (ownerAddr) => {
      if (latestOwnerNonce !== null && latestOwnerSnapshotHash === currentHead.hash) {
        return latestOwnerNonce;
      }
      const snap = await fetchOwnerBalanceAndNonce(rpc, ownerAddr, currentHead.hash);
      if (snap) {
        latestOwnerBalanceWei = snap.balanceWei;
        latestOwnerNonce = snap.nonce;
        latestOwnerSnapshotHash = currentHead.hash;
        return snap.nonce;
      }
      return latestOwnerNonce ?? 0;
    },
  });

  const evaluator = new VictimOverlayEvaluator({
    rpc,
    graph: loaded.graph,
    collector,
    routeCompiler,
    bribeBps: cfg.bribeBps,
    minNetProfitWei: cfg.minNetProfitWei,
    minSpreadBps: cfg.minSpreadBps,
    evalBudgetMs: cfg.evalBudgetMs,
    getOwnerAvailableEthWei: () => latestOwnerBalanceWei,
    onWaveReady: async (wave) => {
      await executor.submitEvaluatedWave(wave);
    },
  });

  const outcomeCounts = new Map<OfaEvaluationOutcome, number>();
  let activeWorkers = 0;
  let queuedDropped = 0;
  const pendingQueue: OfaPendingTxEvent[] = [];
  const deferredForNextBlock = new Map<string, OfaPendingTxEvent>();
  const evalRtts: number[] = [];

  const drainQueue = () => {
    while (activeWorkers < cfg.concurrency && pendingQueue.length > 0) {
      const tx = pendingQueue.shift()!;
      activeWorkers++;
      void evaluator
        .evaluate({ tx, head: currentHead, minedTxHashes })
        .then((report) => {
          outcomeCounts.set(report.outcome, (outcomeCounts.get(report.outcome) ?? 0) + 1);
          evalRtts.push(report.timingsMs.total);
          if (evalRtts.length > 2000) evalRtts.shift();
          if (report.outcome === "queued_nonce_deferred" && deferredForNextBlock.size < 256) {
            deferredForNextBlock.set(tx.hash, tx);
          }
          if (report.impact && report.impact.triggeredEdgeIds.length > 0) {
            const win = report.winningWave;
            const diag = report.diagnostics;
            safeLog(
              `impact victim=${tx.hash.slice(0, 14)} outcome=${report.outcome} ` +
                `pools=${report.impact.triggeredPoolKeys.length} edges=${report.impact.triggeredEdgeIds.length} ` +
                `probed=${report.probedEdgesCount ?? 0} cycles=${report.overlayCandidatesCount ?? 0}` +
                (diag ? `(tested=${diag.cyclesTested},sims=${diag.trialsSimulated})` : "") +
                ` skippedNonImpact=${report.impact.skippedNonImpactPools.length} ` +
                `r1=${report.timingsMs.round1?.toFixed(1) ?? "-"}ms ` +
                `r2=${report.timingsMs.round2?.toFixed(1) ?? "-"}ms ` +
                `enum=${report.timingsMs.enumerate?.toFixed(1) ?? "-"}ms ` +
                `r3a=${report.timingsMs.round3a?.toFixed(1) ?? "-"}ms ` +
                `r3b=${report.timingsMs.round3b?.toFixed(1) ?? "-"}ms ` +
                `total=${report.timingsMs.total.toFixed(1)}ms` +
                (diag && diag.bestGrossWeth > 0n
                  ? ` bestGross=${formatEthWei(diag.bestGrossWeth)} gas=${diag.bestGasUsed}` +
                    (diag.loweredMode ? ` low=${diag.loweredMode}(-${diag.loweredSavedGas})` : "") +
                    (diag.sweepMode ? ` sweep=${diag.sweepMode}` : "")
                  : "") +
                (win
                  ? ` bid=${formatEthWei(win.coinbaseBidWei)} net=${formatEthWei(win.expectedNetProfitWei)}ETH`
                  : ""),
            );
          }
        })
        .catch((err) => {
          safeLog(`eval error: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          activeWorkers--;
          drainQueue();
        });
    }
  };

  collector.onPendingTx((tx) => {
    if (pendingQueue.length >= cfg.concurrency * 8) {
      queuedDropped++;
      return;
    }
    pendingQueue.push(tx);
    drainQueue();
  });

  // Block head poller: updates canonical head, advances dynamic compiler source, pre-warms per-block
  // [eth_getBalance, eth_getTransactionCount] in 1 batch RPC, recovers Reorgs, and cancels expired bundles.
  const startHeadBlock = currentHead.number;
  const targetStopBlock = cfg.maxBlocks !== undefined ? startHeadBlock + cfg.maxBlocks : undefined;
  if (targetStopBlock !== undefined) {
    safeLog(`bounded window armed: blocks=${cfg.maxBlocks} startBlock=${startHeadBlock} stopAtBlock=${targetStopBlock}`);
  }

  let headPollerActive = true;
  const headTimer = setInterval(() => {
    if (!headPollerActive) return;
    void fetchBlockWithTxHashes(rpc, "latest")
      .then(async ({ header, txHashes }) => {
        if (header.number === currentHead.number && header.hash === currentHead.hash) return;
        currentHead = header;
        routeCompiler?.advanceHeadSource({
          number: header.number,
          hash: header.hash,
          generation: header.number,
        });
        if (minedTxHashes.size > MAX_MINED_HASHES) minedTxHashes.clear();
        for (const h of txHashes) minedTxHashes.add(h);
        await executor.cancelExpiredBundles(header.number);

        if (!cfg.dryRun) {
          void fetchOwnerBalanceAndNonce(rpc, cfg.ownerAddress, header.hash)
            .then((snap) => {
              if (snap && currentHead.hash === header.hash) {
                latestOwnerBalanceWei = snap.balanceWei;
                latestOwnerNonce = snap.nonce;
                latestOwnerSnapshotHash = header.hash;
              }
            })
            .catch(() => {});
        }

        const graphBlock = loaded.graph.currentSourceBlock;
        const graphHash = loaded.graph.currentSourceBlockHash;
        const needSync =
          graphBlock < header.number ||
          (graphBlock >= header.number && graphHash !== "" && graphHash !== header.hash);

        if (
          cfg.enableCatchup &&
          routeCompiler &&
          !blockSyncInFlight &&
          lastIpcBlock < header.number &&
          needSync &&
          Math.abs(header.number - graphBlock) <= 64
        ) {
          blockSyncInFlight = true;
          void catchUpShadowGraphByLogs({
            rpc,
            graph: loaded.graph,
            compiler: routeCompiler,
            fromBlock: graphBlock,
            fromBlockHash: graphHash,
            toBlock: header.number,
            toBlockHash: header.hash,
            toParentHash: header.parentHash,
            toHeader: { ...header, transactionHashes: [] },
            maxCatchupBlocks: 64,
            initialLogChunkBlocks: 8,
            probeBatchConcurrency: 4,
          })
            .then((res) => {
              catchupBlocksSynced += res.blocksScanned;
              catchupQuotesApplied += res.appliedQuotes;
              catchupQuotesRemoved += res.removedQuotes;
              if (res.reorgDetected) {
                reorgsRecovered++;
                safeLog(
                  `reorg union recovery applied at head=${header.number}: orphanedEdges=${res.orphanedEdgesRecovered} appliedQuotes=${res.appliedQuotes} removedQuotes=${res.removedQuotes}`,
                );
              }
              if (loaded.graph.currentSourceBlock - lastCheckpointSavedBlock >= 50) {
                persistCheckpointSafe("periodic-50-blocks");
              }
            })
            .catch(() => {})
            .finally(() => {
              blockSyncInFlight = false;
            });
        }
        if (deferredForNextBlock.size > 0) {
          const toRetry = [...deferredForNextBlock.values()];
          deferredForNextBlock.clear();
          for (const tx of toRetry) {
            if (!minedTxHashes.has(tx.hash)) pendingQueue.push(tx);
          }
          drainQueue();
        }
        if (targetStopBlock !== undefined && header.number >= targetStopBlock && !shuttingDown) {
          shuttingDown = true;
          void shutdown(`completed_blocks_${cfg.maxBlocks}_at_${header.number}`).finally(() => process.exit(0));
        }
      })
      .catch(() => {
        // Transient head poll errors are non-fatal; next tick retries.
      });
  }, cfg.headPollMs);

  const metricsSummary = () => {
    const sorted = [...evalRtts].sort((a, b) => a - b);
    const p50 = sorted.length > 0 ? sorted[Math.floor(sorted.length * 0.5)] : null;
    const p90 = sorted.length > 0 ? sorted[Math.floor(sorted.length * 0.9)] : null;
    return {
      head: currentHead.number,
      wsConnected: collector.isConnected(),
      txReceived: collector.txEventsReceived,
      staticFiltered: collector.staticFilteredDropped,
      revertCacheHits: collector.revertCacheHits,
      queuedDropped,
      graphBlock: loaded.graph.currentSourceBlock,
      ipcDeltasApplied,
      catchupBlocksSynced,
      catchupQuotesApplied,
      catchupQuotesRemoved,
      reorgsRecovered,
      dryRunLogged: executor.dryRunLoggedCount,
      liveSubmitted: executor.submittedCount,
      evalP50Ms: p50 !== null ? Math.round(p50 * 100) / 100 : null,
      evalP90Ms: p90 !== null ? Math.round(p90 * 100) / 100 : null,
      outcomes: Object.fromEntries(outcomeCounts),
    };
  };

  const statsTimer = setInterval(() => {
    safeLog(`metrics ${JSON.stringify(metricsSummary())}`);
  }, 15_000);

  await collector.start();

  const shutdown = async (reason: string) => {
    headPollerActive = false;
    clearInterval(headTimer);
    clearInterval(statsTimer);
    await collector.stop();
    await ipcClient?.stop();
    persistCheckpointSafe(`shutdown:${reason}`);
    safeLog(`shutdown (${reason}) final_metrics=${JSON.stringify(metricsSummary())}`);
  };

  let shuttingDown = false;
  const handleSignal = (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdown(sig).finally(() => process.exit(0));
  };
  process.once("SIGINT", () => handleSignal("SIGINT"));
  process.once("SIGTERM", () => handleSignal("SIGTERM"));

  if (cfg.durationSec !== undefined && Number.isFinite(cfg.durationSec) && cfg.durationSec > 0) {
    setTimeout(() => {
      if (shuttingDown) return;
      shuttingDown = true;
      void shutdown(`duration_${cfg.durationSec}s`).finally(() => process.exit(0));
    }, cfg.durationSec * 1000);
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectEntry) {
  main().catch((err) => {
    console.error(`[ofa-backrun] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
