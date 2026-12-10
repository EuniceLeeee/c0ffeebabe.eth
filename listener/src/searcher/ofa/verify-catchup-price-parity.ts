import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openProductionOfaRouteCompiler } from "./production-route-compiler.js";
import { ShadowPriceGraph } from "./shadow-price-graph.js";
import { parseHexQuantity, scrubOfaSecrets, toHexQuantity } from "./types.js";
import { createHttpOfaRpcTransport } from "./victim-overlay-evaluator.js";
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_OWNER,
} from "../production-startup-package.mjs";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import type { StartupPrefixInput } from "../simulator/startup-prefix-program.js";

const DEFAULT_ACCEPTANCE_ROOT = "/opt/mev-cloud/protocol-acceptance";
const DEFAULT_VENUES_ROOT = fileURLToPath(new URL("../venues/selector-native", import.meta.url));
const DEFAULT_RPC_FILE = "/home/eunice/ds-rpc.json";

function parseArgs(argv: readonly string[]) {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq !== -1) {
      args.set(a.slice(2, eq), a.slice(eq + 1));
    } else if (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) {
      args.set(a.slice(2), argv[++i]!);
    } else {
      args.set(a.slice(2), "1");
    }
  }
  const acceptanceRoot = resolve(args.get("acceptance-root") ?? DEFAULT_ACCEPTANCE_ROOT);
  const rpcFile = args.get("rpc-file") ?? DEFAULT_RPC_FILE;
  const rpcUrl = (
    args.get("rpc-url") ??
    process.env.MAINNET_RPC_URL ??
    (JSON.parse(readFileSync(rpcFile, "utf8")) as { MAINNET_RPC_URL?: string }).MAINNET_RPC_URL ??
    ""
  ).trim();
  if (!rpcUrl) throw new Error("RPC URL required via --rpc-file, --rpc-url, or MAINNET_RPC_URL");

  const checkpointPath = resolve(
    args.get("checkpoint") ?? resolve(acceptanceRoot, "logs/ofa-price-checkpoint.json.gz"),
  );
  const chunkSize = Math.max(32, Math.min(1024, Number(args.get("chunk-size") ?? "512")));
  const limitRaw = args.get("limit");
  const limit = limitRaw ? Math.max(1, Number(limitRaw)) : undefined;
  const reportOut = args.get("report-out") ? resolve(args.get("report-out")!) : undefined;
  const onlyCarried = args.get("only-carried") === "1";
  return { acceptanceRoot, rpcUrl, checkpointPath, chunkSize, limit, reportOut, onlyCarried };
}

function computeDiffBps(
  ckptIn: bigint,
  ckptOut: bigint,
  freshIn: bigint,
  freshOut: bigint,
): number {
  const lhs = ckptOut * freshIn;
  const rhs = freshOut * ckptIn;
  if (lhs === rhs) return 0;
  if (rhs <= 0n) return Number.POSITIVE_INFINITY;
  const absDiff = lhs > rhs ? lhs - rhs : rhs - lhs;
  // Scale to 1e-4 bps precision using integer arithmetic before converting to Number
  const scaled = (absDiff * 100_000_000n) / rhs;
  return Number(scaled) / 10_000;
}

interface DriftSample {
  readonly edgeId: string;
  readonly selector: string;
  readonly poolAddress: string;
  readonly poolId: string | null;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly bucket: "carried_from_anchor" | "updated_by_catchup" | "removed_by_catchup";
  readonly kind: "price_drift" | "stale_in_ckpt_now_reverted" | "missing_in_ckpt_now_quoted";
  readonly inputMatched: boolean;
  readonly inputDiffBps: number;
  readonly diffBps: number;
  readonly ckptIn?: string;
  readonly ckptOut?: string;
  readonly freshIn?: string;
  readonly freshOut?: string;
}

async function fetchHeaderByHash(
  rpc: ReturnType<typeof createHttpOfaRpcTransport>,
  blockHash: string,
): Promise<BlockScanObservedHeader> {
  const res = await rpc.postSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "eth_getBlockByHash",
    params: [blockHash, false],
  });
  const raw = res.result as Record<string, unknown> | null | undefined;
  if (!raw || typeof raw.hash !== "string" || typeof raw.parentHash !== "string") {
    throw new Error(`eth_getBlockByHash(${blockHash}) failed: ${res.error?.message ?? "not found"}`);
  }
  const number = Number(parseHexQuantity(String(raw.number ?? "")) ?? 0n);
  const timestamp = Number(parseHexQuantity(String(raw.timestamp ?? "")) ?? 0n);
  const baseFeePerGas = parseHexQuantity(String(raw.baseFeePerGas ?? "")) ?? 1n;
  const gasUsed = parseHexQuantity(String(raw.gasUsed ?? "")) ?? 0n;
  const gasLimit = parseHexQuantity(String(raw.gasLimit ?? "")) ?? 36_000_000n;
  return {
    number,
    hash: raw.hash.toLowerCase(),
    parentHash: raw.parentHash.toLowerCase(),
    timestamp,
    baseFeePerGas,
    gasUsed,
    gasLimit,
    transactionHashes: [],
  };
}

async function main(): Promise<void> {
  const cfg = parseArgs(process.argv.slice(2));
  const secrets = { rpcUrl: cfg.rpcUrl };
  const log = (msg: string) => console.log(`[parity-audit] ${scrubOfaSecrets(msg, secrets)}`);

  const ckpt = ShadowPriceGraph.readPriceCheckpoint(cfg.checkpointPath);
  if (!ckpt) {
    throw new Error(`Failed to read valid OFA price checkpoint at ${cfg.checkpointPath}`);
  }
  const targetBlock = ckpt.sourceBlock;
  const targetHash = ckpt.sourceBlockHash.toLowerCase();
  const reportOut =
    cfg.reportOut ?? resolve(cfg.acceptanceRoot, `logs/parity-report-${targetBlock}.json`);

  log(
    `starting read-only parity audit at fixed block=${targetBlock} hash=${targetHash.slice(0, 14)}... ` +
      `checkpointQuotes=${ckpt.quotes.length} anchorBlock=${ckpt.acceptanceAnchorBlock}`,
  );

  const rpc = createHttpOfaRpcTransport(cfg.rpcUrl, 16);
  const header = await fetchHeaderByHash(rpc, targetHash);
  if (header.number !== targetBlock) {
    throw new Error(`block hash height mismatch: header=${header.number} checkpoint=${targetBlock}`);
  }

  // Load original anchor baseline (without checkpoint) AND checkpoint-loaded graph to classify
  // every edge into `carried_from_anchor`, `updated_by_catchup`, or `removed_by_catchup`.
  const anchorLoaded = await ShadowPriceGraph.loadFromAcceptanceRoot({
    acceptanceRoot: cfg.acceptanceRoot,
    venuesRoot: DEFAULT_VENUES_ROOT,
    currentHead: targetBlock,
    maxAgeBlocks: 200_000,
    enforcement: "enforce",
  });
  const ckptLoaded = await ShadowPriceGraph.loadFromAcceptanceRoot({
    acceptanceRoot: cfg.acceptanceRoot,
    venuesRoot: DEFAULT_VENUES_ROOT,
    currentHead: targetBlock,
    maxAgeBlocks: 200_000,
    enforcement: "enforce",
    priceCheckpointPath: cfg.checkpointPath,
  });
  if (!ckptLoaded.loadedFromCheckpoint || ckptLoaded.graph.currentSourceBlock !== targetBlock) {
    throw new Error(
      `Checkpoint ${cfg.checkpointPath} did not apply cleanly (loadedFromCheckpoint=${ckptLoaded.loadedFromCheckpoint}, graphBlock=${ckptLoaded.graph.currentSourceBlock})`,
    );
  }

  const anchorMap = new Map<string, { amountIn: bigint; amountOut: bigint }>();
  const ckptMap = new Map<string, { amountIn: bigint; amountOut: bigint }>();
  const allEdgeIdsSet = new Set<string>();

  for (const [edgeId, inStr, outStr] of ckpt.quotes) {
    const amountIn = BigInt(inStr);
    const amountOut = BigInt(outStr);
    ckptMap.set(edgeId, { amountIn, amountOut });
    allEdgeIdsSet.add(edgeId);
  }
  for (const eid of allEdgeIdsSet) {
    const aq = anchorLoaded.graph.getQuote(eid);
    if (aq) anchorMap.set(eid, { amountIn: aq.amountIn, amountOut: aq.amountOut });
  }
  // Also include any edge that was quoted at anchorBlock and evicted during catch-up!
  // We iterate via ckptLoaded.graph edges using the anchor graph's quotes.
  const allAnchorQuotedIds: string[] = [];
  for (const eid of (anchorLoaded.graph as unknown as { quotesById?: Map<string, { amountIn: bigint; amountOut: bigint }> }).quotesById?.keys() ?? []) {
    allAnchorQuotedIds.push(eid);
    const aq = anchorLoaded.graph.getQuote(eid);
    if (aq) anchorMap.set(eid, { amountIn: aq.amountIn, amountOut: aq.amountOut });
    allEdgeIdsSet.add(eid);
  }

  const classifyBucket = (
    edgeId: string,
  ): "carried_from_anchor" | "updated_by_catchup" | "removed_by_catchup" => {
    const aq = anchorMap.get(edgeId);
    const cq = ckptMap.get(edgeId);
    if (!cq) return "removed_by_catchup";
    if (aq && aq.amountIn === cq.amountIn && aq.amountOut === cq.amountOut) {
      return "carried_from_anchor";
    }
    return "updated_by_catchup";
  };

  let targetEdgeIds = [...allEdgeIdsSet].filter((eid) => {
    const edge = ckptLoaded.graph.getEdge(eid);
    if (!edge || edge.leavesStandingPosition) return false;
    if (cfg.onlyCarried && classifyBucket(eid) !== "carried_from_anchor") return false;
    return true;
  });

  if (cfg.limit !== undefined) {
    targetEdgeIds = targetEdgeIds.slice(0, cfg.limit);
  }

  let carriedCount = 0;
  let updatedCount = 0;
  let removedCount = 0;
  for (const eid of targetEdgeIds) {
    const b = classifyBucket(eid);
    if (b === "carried_from_anchor") carriedCount++;
    else if (b === "updated_by_catchup") updatedCount++;
    else removedCount++;
  }

  log(
    `universe loaded: totalToProbe=${targetEdgeIds.length} ` +
      `(carriedFromAnchor=${carriedCount}, updatedByCatchup=${updatedCount}, removedByCatchup=${removedCount})`,
  );

  const opened = await openProductionOfaRouteCompiler({
    graph: ckptLoaded.graph,
    sqlInputPath: ckptLoaded.sqlInputPath,
    sqlInputSha256: ckptLoaded.sqlInputSha256,
    receiptPath: resolve(cfg.acceptanceRoot, "protocol-acceptance-receipt.json"),
    rpcUrl: cfg.rpcUrl,
    rpc,
    source: { number: targetBlock, hash: targetHash, generation: targetBlock },
    executorAddress: PRODUCTION_BOTVM_ADDRESS,
    ownerAddress: PRODUCTION_BOTVM_OWNER,
    dryRun: true,
    rpcConcurrency: 12,
  });
  const compiler = opened.compiler;
  if (!compiler.simulator) {
    throw new Error("ProductionOfaRouteCompiler missing EthSimulateV1Simulator");
  }

  const startedAt = performance.now();
  let uncompileable = 0;
  let probedTotal = 0;
  let exactBitMatch = 0;
  let exactRatioMatch = 0;
  let sameInputProbed = 0;
  let sameInputExact = 0;
  let sameInputDriftGt1Bps = 0;
  let sameInputDriftGt10Bps = 0;
  let diffInputProbed = 0;
  let diffInputNormalizedExactOrSub1Bps = 0;
  let diffInputConfirmedPoolDriftGt1Bps = 0;
  let diffInputConfirmedPoolDriftGt10Bps = 0;
  let diffInputUnmatchedPrefixScale = 0;
  let driftLt1Bps = 0;
  let drift1To10Bps = 0;
  let drift10To50Bps = 0;
  let driftGt50Bps = 0;
  let staleInCkptNowReverted = 0;
  let missingInCkptNowQuoted = 0;
  let bothRemovedConfirmed = 0;

  const byBucket = {
    carried_from_anchor: {
      probed: 0,
      exact: 0,
      sameInputExact: 0,
      sameInputDriftGt1Bps: 0,
      confirmedRealDriftGt1Bps: 0,
      confirmedRealDriftGt10Bps: 0,
      prefixSizeOnlyShift: 0,
      staleReverted: 0,
    },
    updated_by_catchup: {
      probed: 0,
      exact: 0,
      sameInputExact: 0,
      sameInputDriftGt1Bps: 0,
      confirmedRealDriftGt1Bps: 0,
      confirmedRealDriftGt10Bps: 0,
      prefixSizeOnlyShift: 0,
      staleReverted: 0,
    },
    removed_by_catchup: { probed: 0, confirmedRemoved: 0, falselyRemovedNowQuoted: 0 },
  };

  const bySelector = new Map<
    string,
    {
      probed: number;
      exact: number;
      confirmedRealDriftGt1Bps: number;
      confirmedRealDriftGt10Bps: number;
      carriedConfirmedRealDriftGt1Bps: number;
      prefixSizeOnlyShift: number;
      staleReverted: number;
      missingNowQuoted: number;
      maxConfirmedDiffBps: number;
    }
  >();

  const bumpSelector = (selector: string) => {
    let rec = bySelector.get(selector);
    if (!rec) {
      rec = {
        probed: 0,
        exact: 0,
        confirmedRealDriftGt1Bps: 0,
        confirmedRealDriftGt10Bps: 0,
        carriedConfirmedRealDriftGt1Bps: 0,
        prefixSizeOnlyShift: 0,
        staleReverted: 0,
        missingNowQuoted: 0,
        maxConfirmedDiffBps: 0,
      };
      bySelector.set(selector, rec);
    }
    return rec;
  };

  const confirmedDrifts: DriftSample[] = [];
  const pendingDiffInputNormalize: Array<{
    readonly eid: string;
    readonly bucket: "carried_from_anchor" | "updated_by_catchup";
    readonly baseInput: StartupPrefixInput;
    readonly ckptIn: bigint;
    readonly ckptOut: bigint;
    readonly pass1In: bigint;
    readonly pass1Out: bigint;
  }> = [];

  for (let offset = 0; offset < targetEdgeIds.length; offset += cfg.chunkSize) {
    const chunk = targetEdgeIds.slice(offset, offset + cfg.chunkSize);
    await compiler.prepareEdges(chunk);

    const probeEdgeIds: string[] = [];
    const probeInputs: StartupPrefixInput[] = [];
    for (const eid of chunk) {
      const pInput = compiler.compileStartupPrefixInput(eid);
      if (!pInput) {
        uncompileable++;
        continue;
      }
      probeEdgeIds.push(eid);
      probeInputs.push(pInput);
    }

    if (probeInputs.length > 0) {
      const simResults = await compiler.simulator.simulateStartupPrefixBatch(
        probeInputs,
        {
          source: { number: targetBlock, hash: targetHash, generation: targetBlock },
          header,
          prefixCalls: [],
        },
        {
          signal: new AbortController().signal,
          deadlineAtMs: Date.now() + Math.max(90_000, probeInputs.length * 150),
        },
      );

      for (let i = 0; i < simResults.length; i++) {
        const eid = probeEdgeIds[i]!;
        const res = simResults[i]!;
        const edge = ckptLoaded.graph.getEdge(eid)!;
        const bucket = classifyBucket(eid);
        const cq = ckptMap.get(eid);
        const selRec = bumpSelector(edge.selector);

        probedTotal++;
        selRec.probed++;

        const last =
          res.kind === "success" && res.receipts.length > 0
            ? res.receipts[res.receipts.length - 1]
            : undefined;
        const freshOk = Boolean(last && last.amountIn > 0n && last.amountOut > 0n);

        if (bucket === "removed_by_catchup") {
          byBucket.removed_by_catchup.probed++;
          if (!freshOk) {
            bothRemovedConfirmed++;
            byBucket.removed_by_catchup.confirmedRemoved++;
            selRec.exact++;
          } else {
            missingInCkptNowQuoted++;
            byBucket.removed_by_catchup.falselyRemovedNowQuoted++;
            selRec.missingNowQuoted++;
            confirmedDrifts.push({
              edgeId: eid,
              selector: edge.selector,
              poolAddress: edge.poolAddress,
              poolId: edge.poolId,
              tokenIn: edge.tokenIn,
              tokenOut: edge.tokenOut,
              bucket,
              kind: "missing_in_ckpt_now_quoted",
              inputMatched: true,
              inputDiffBps: 0,
              diffBps: Number.POSITIVE_INFINITY,
              freshIn: last!.amountIn.toString(),
              freshOut: last!.amountOut.toString(),
            });
          }
          continue;
        }

        const bStats = byBucket[bucket];
        bStats.probed++;

        if (!freshOk) {
          staleInCkptNowReverted++;
          bStats.staleReverted++;
          selRec.staleReverted++;
          confirmedDrifts.push({
            edgeId: eid,
            selector: edge.selector,
            poolAddress: edge.poolAddress,
            poolId: edge.poolId,
            tokenIn: edge.tokenIn,
            tokenOut: edge.tokenOut,
            bucket,
            kind: "stale_in_ckpt_now_reverted",
            inputMatched: true,
            inputDiffBps: 0,
            diffBps: Number.POSITIVE_INFINITY,
            ckptIn: cq!.amountIn.toString(),
            ckptOut: cq!.amountOut.toString(),
          });
          continue;
        }

        const freshIn = last!.amountIn;
        const freshOut = last!.amountOut;
        const sameInput = cq!.amountIn === freshIn;
        const diffBps = computeDiffBps(cq!.amountIn, cq!.amountOut, freshIn, freshOut);

        if (sameInput) {
          sameInputProbed++;
          if (cq!.amountOut === freshOut) {
            exactBitMatch++;
            exactRatioMatch++;
            sameInputExact++;
            bStats.exact++;
            bStats.sameInputExact++;
            selRec.exact++;
          } else if (diffBps < 1) {
            driftLt1Bps++;
          } else {
            sameInputDriftGt1Bps++;
            bStats.sameInputDriftGt1Bps++;
            bStats.confirmedRealDriftGt1Bps++;
            selRec.confirmedRealDriftGt1Bps++;
            if (bucket === "carried_from_anchor") selRec.carriedConfirmedRealDriftGt1Bps++;
            if (diffBps > selRec.maxConfirmedDiffBps) selRec.maxConfirmedDiffBps = diffBps;
            if (diffBps < 10) {
              drift1To10Bps++;
            } else {
              sameInputDriftGt10Bps++;
              bStats.confirmedRealDriftGt10Bps++;
              selRec.confirmedRealDriftGt10Bps++;
              if (diffBps < 50) drift10To50Bps++;
              else driftGt50Bps++;
            }
            confirmedDrifts.push({
              edgeId: eid,
              selector: edge.selector,
              poolAddress: edge.poolAddress,
              poolId: edge.poolId,
              tokenIn: edge.tokenIn,
              tokenOut: edge.tokenOut,
              bucket,
              kind: "price_drift",
              inputMatched: true,
              inputDiffBps: 0,
              diffBps: Math.round(diffBps * 10_000) / 10_000,
              ckptIn: cq!.amountIn.toString(),
              ckptOut: cq!.amountOut.toString(),
              freshIn: freshIn.toString(),
              freshOut: freshOut.toString(),
            });
          }
        } else {
          diffInputProbed++;
          if (diffBps === 0) {
            exactRatioMatch++;
            diffInputNormalizedExactOrSub1Bps++;
            bStats.exact++;
            selRec.exact++;
          } else if (diffBps < 1) {
            driftLt1Bps++;
            diffInputNormalizedExactOrSub1Bps++;
            bStats.prefixSizeOnlyShift++;
            selRec.prefixSizeOnlyShift++;
          } else {
            // Queue for same-amountIn seed-scaled Pass 2 normalization to separate pure prefix
            // probe-size shifts (e.g. ETH/USDT +2.8%) from genuine on-chain pool reserve drift!
            pendingDiffInputNormalize.push({
              eid,
              bucket,
              baseInput: probeInputs[i]!,
              ckptIn: cq!.amountIn,
              ckptOut: cq!.amountOut,
              pass1In: freshIn,
              pass1Out: freshOut,
            });
          }
        }
      }
    }

    const done = Math.min(targetEdgeIds.length, offset + cfg.chunkSize);
    const elapsedSec = (performance.now() - startedAt) / 1000;
    const rate = done / Math.max(elapsedSec, 0.1);
    const etaSec = (targetEdgeIds.length - done) / Math.max(rate, 0.1);
    if (done === targetEdgeIds.length || Math.floor(done / cfg.chunkSize) % 5 === 0) {
      log(
        `pass1 ${done}/${targetEdgeIds.length} (${((done * 100) / targetEdgeIds.length).toFixed(1)}%) ` +
          `sameInExact=${sameInputExact}/${sameInputProbed} sameInDrift>1bps=${sameInputDriftGt1Bps} ` +
          `queuedNorm=${pendingDiffInputNormalize.length} staleReverted=${staleInCkptNowReverted} ` +
          `elapsed=${elapsedSec.toFixed(1)}s eta=${etaSec.toFixed(0)}s`,
      );
    }
  }

  // Pass 2: Seed-scaled `amountIn` normalization for `diffInput` edges with raw diff >= 1 bps.
  // Scales WETH seed so the prefix delivers `matchedIn ≈ ckptIn`, cleanly separating true on-chain
  // reserve drift from pure ETH/token prefix-size drift!
  if (pendingDiffInputNormalize.length > 0) {
    log(`pass2 normalizing ${pendingDiffInputNormalize.length} diff-input edges to matched amountIn...`);
    const MIN_SEED = 1_000_000_000n; // 1e-9 WETH
    const MAX_SEED = 100n * 10n ** 18n; // 100 WETH
    const clampSeed = (v: bigint) => (v < MIN_SEED ? MIN_SEED : v > MAX_SEED ? MAX_SEED : v);

    for (let offset = 0; offset < pendingDiffInputNormalize.length; offset += cfg.chunkSize) {
      const slice = pendingDiffInputNormalize.slice(offset, offset + cfg.chunkSize);
      const normInputs: StartupPrefixInput[] = slice.map((item) => ({
        ...item.baseInput,
        amount: clampSeed((item.baseInput.amount * item.ckptIn) / item.pass1In),
      }));
      const normResults = await compiler.simulator.simulateStartupPrefixBatch(
        normInputs,
        {
          source: { number: targetBlock, hash: targetHash, generation: targetBlock },
          header,
          prefixCalls: [],
        },
        {
          signal: new AbortController().signal,
          deadlineAtMs: Date.now() + Math.max(90_000, normInputs.length * 150),
        },
      );

      for (let i = 0; i < normResults.length; i++) {
        const item = slice[i]!;
        const res = normResults[i]!;
        const edge = ckptLoaded.graph.getEdge(item.eid)!;
        const bStats = byBucket[item.bucket];
        const selRec = bumpSelector(edge.selector);
        const last =
          res.kind === "success" && res.receipts.length > 0
            ? res.receipts[res.receipts.length - 1]
            : undefined;
        if (!last || last.amountIn <= 0n || last.amountOut <= 0n) {
          diffInputUnmatchedPrefixScale++;
          bStats.prefixSizeOnlyShift++;
          selRec.prefixSizeOnlyShift++;
          continue;
        }
        const inDiffBps = computeDiffBps(item.ckptIn, 1n, last.amountIn, 1n);
        const outDiffBps = computeDiffBps(item.ckptIn, item.ckptOut, last.amountIn, last.amountOut);
        if (outDiffBps < 1) {
          diffInputNormalizedExactOrSub1Bps++;
          bStats.prefixSizeOnlyShift++;
          selRec.prefixSizeOnlyShift++;
          if (outDiffBps === 0) {
            exactRatioMatch++;
            bStats.exact++;
            selRec.exact++;
          } else {
            driftLt1Bps++;
          }
        } else if (inDiffBps > 200) {
          // Even after seed scaling, prefix pool slippage prevented matching ckptIn within 2%
          // (e.g. different prefix leg chosen for an exotic token). Record separately, never hide.
          diffInputUnmatchedPrefixScale++;
          bStats.prefixSizeOnlyShift++;
          selRec.prefixSizeOnlyShift++;
        } else {
          // Matched input within <=2%, yet output rate STILL differs by >=1 bps -> REAL pool drift!
          diffInputConfirmedPoolDriftGt1Bps++;
          bStats.confirmedRealDriftGt1Bps++;
          selRec.confirmedRealDriftGt1Bps++;
          if (item.bucket === "carried_from_anchor") selRec.carriedConfirmedRealDriftGt1Bps++;
          if (outDiffBps > selRec.maxConfirmedDiffBps) selRec.maxConfirmedDiffBps = outDiffBps;
          if (outDiffBps < 10) {
            drift1To10Bps++;
          } else {
            diffInputConfirmedPoolDriftGt10Bps++;
            bStats.confirmedRealDriftGt10Bps++;
            selRec.confirmedRealDriftGt10Bps++;
            if (outDiffBps < 50) drift10To50Bps++;
            else driftGt50Bps++;
          }
          confirmedDrifts.push({
            edgeId: item.eid,
            selector: edge.selector,
            poolAddress: edge.poolAddress,
            poolId: edge.poolId,
            tokenIn: edge.tokenIn,
            tokenOut: edge.tokenOut,
            bucket: item.bucket,
            kind: "price_drift",
            inputMatched: true,
            inputDiffBps: Math.round(inDiffBps * 100) / 100,
            diffBps: Math.round(outDiffBps * 10_000) / 10_000,
            ckptIn: item.ckptIn.toString(),
            ckptOut: item.ckptOut.toString(),
            freshIn: last.amountIn.toString(),
            freshOut: last.amountOut.toString(),
          });
        }
      }
      const p2Done = Math.min(pendingDiffInputNormalize.length, offset + cfg.chunkSize);
      if (p2Done === pendingDiffInputNormalize.length || Math.floor(p2Done / cfg.chunkSize) % 5 === 0) {
        log(
          `pass2 ${p2Done}/${pendingDiffInputNormalize.length} confirmedRealDrift>1bps=${diffInputConfirmedPoolDriftGt1Bps} ` +
            `normalizedOk=${diffInputNormalizedExactOrSub1Bps} unmatchedPrefixScale=${diffInputUnmatchedPrefixScale}`,
        );
      }
    }
  }

  const wallSec = (performance.now() - startedAt) / 1000;
  const totalConfirmedRealDriftsGt1Bps = sameInputDriftGt1Bps + diffInputConfirmedPoolDriftGt1Bps;
  const totalConfirmedRealDriftsGt10Bps = sameInputDriftGt10Bps + diffInputConfirmedPoolDriftGt10Bps;
  const verifiedCleanCount =
    probedTotal -
    totalConfirmedRealDriftsGt1Bps -
    staleInCkptNowReverted -
    missingInCkptNowQuoted -
    diffInputUnmatchedPrefixScale;
  const verifiedDenominator = Math.max(1, probedTotal - diffInputUnmatchedPrefixScale);
  const trueParityWithin1BpsPct = (verifiedCleanCount * 100) / verifiedDenominator;
  const sameInputExactPct = sameInputProbed > 0 ? (sameInputExact * 100) / sameInputProbed : 100;

  confirmedDrifts.sort((a, b) => {
    const aInf = !Number.isFinite(a.diffBps);
    const bInf = !Number.isFinite(b.diffBps);
    if (aInf !== bInf) return aInf ? -1 : 1;
    return b.diffBps - a.diffBps;
  });

  const selectorBreakdown = [...bySelector.entries()]
    .filter(([, s]) => s.confirmedRealDriftGt1Bps > 0 || s.staleReverted > 0 || s.missingNowQuoted > 0)
    .sort(
      (a, b) =>
        b[1].confirmedRealDriftGt1Bps +
        b[1].staleReverted -
        (a[1].confirmedRealDriftGt1Bps + a[1].staleReverted),
    )
    .map(([selector, stats]) => ({
      selector,
      ...stats,
      maxConfirmedDiffBps: Math.round(stats.maxConfirmedDiffBps * 100) / 100,
    }));

  const report = {
    blockNumber: targetBlock,
    blockHash: targetHash,
    acceptanceAnchorBlock: ckpt.acceptanceAnchorBlock,
    catchupSpanBlocks: targetBlock - ckpt.acceptanceAnchorBlock,
    checkpointPath: cfg.checkpointPath,
    wallSec: Math.round(wallSec * 10) / 10,
    summary: {
      totalTargetEdges: targetEdgeIds.length,
      probedTotal,
      uncompileable,
      sameInputProbed,
      sameInputExact,
      sameInputExactPct: Math.round(sameInputExactPct * 10_000) / 10_000,
      sameInputDriftGt1Bps,
      sameInputDriftGt10Bps,
      diffInputProbed,
      diffInputNormalizedExactOrSub1Bps,
      diffInputConfirmedPoolDriftGt1Bps,
      diffInputConfirmedPoolDriftGt10Bps,
      diffInputUnmatchedPrefixScale,
      bothRemovedConfirmed,
      totalConfirmedRealDriftsGt1Bps,
      totalConfirmedRealDriftsGt10Bps,
      staleInCkptNowReverted,
      missingInCkptNowQuoted,
      trueParityWithin1BpsPct: Math.round(trueParityWithin1BpsPct * 10_000) / 10_000,
      exactBitMatch,
      exactRatioMatch,
      driftLt1Bps,
      drift1To10Bps,
      drift10To50Bps,
      driftGt50Bps,
    },
    byBucket,
    selectorBreakdown,
    topConfirmedDrifts: confirmedDrifts.slice(0, 150).map((d) => ({
      ...d,
      diffBps: Number.isFinite(d.diffBps) ? d.diffBps : "INF",
    })),
  };

  mkdirSync(dirname(reportOut), { recursive: true });
  writeFileSync(reportOut, JSON.stringify(report, null, 2) + "\n", "utf8");

  console.log("\n================ PARITY AUDIT SUMMARY ================");
  console.log(JSON.stringify(report.summary, null, 2));
  console.log("By bucket:", JSON.stringify(report.byBucket, null, 2));
  console.log(`Selectors with CONFIRMED real drift (${selectorBreakdown.length}):`);
  for (const s of selectorBreakdown.slice(0, 25)) {
    console.log(
      `  ${s.selector}: probed=${s.probed} exact=${s.exact} realDrift>1bps=${s.confirmedRealDriftGt1Bps} ` +
        `(carried=${s.carriedConfirmedRealDriftGt1Bps}, >10bps=${s.confirmedRealDriftGt10Bps}) ` +
        `staleReverted=${s.staleReverted} missingNowQuoted=${s.missingNowQuoted} maxBps=${s.maxConfirmedDiffBps}`,
    );
  }
  console.log(`Full JSON report written to: ${reportOut}`);
}

main().catch((err) => {
  console.error(`[parity-audit] FATAL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
