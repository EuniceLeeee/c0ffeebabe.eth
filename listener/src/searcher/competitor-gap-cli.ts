import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  fetchCompetitorTxHashes,
  triageCompetitorTx,
  type BlockRpcCache,
  type CompetitorTriageRecord,
} from "./competitor-triage.js";
import { inspectStaticRouteCoverage } from "./runtime/live-blockscan-runtime.js";
import {
  DEFAULT_SHARED_READY_7200_ROOT,
  ensureSharedReady7200Window,
  getPrimaryParquetStoreBounds,
  loadSharedReady7200Pool,
  SHARED_READY_WINDOW_BLOCKS,
  type ParquetStoreBounds,
} from "./runtime/sql-ready-builder.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const listenerRoot = resolve(__dirname, "../..");
const repoRoot = resolve(listenerRoot, "..");

const DEFAULT_RPC_FILE = "/home/eunice/ds-rpc.json";
const DEFAULT_READY_WINDOW_BLOCKS = SHARED_READY_WINDOW_BLOCKS;
const MAX_CONTINUATION_CATCHUP_BLOCKS = 300;

export interface ReadyPoolEntry {
  readonly readyDir: string;
  readonly inputPath: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly seedStateDir?: string;
}

export type TxReadyResolutionStatus =
  | "COVERED"
  | "STALE_FALLBACK"
  | "OUT_OF_PARQUET_RANGE"
  | "NO_COVERING_READY";

/**
 * Unified single-tx Ready usability rule (shared by --tx and --address 100):
 * - Default backtest mode: the backtested tx block MUST lie inside the Ready
 *   package's [fromBlock, toBlock] build window (fromBlock <= txBlock <= toBlock).
 * - Optional --strict-cutoff mode: Ready must terminate on or before anchorBlock.
 */
export function isReadyUsableForTx(
  pkg: Pick<ReadyPoolEntry, "fromBlock" | "toBlock">,
  txBlock: number,
  options?: { readonly strictCutoff?: boolean; readonly anchorBlock?: number },
): boolean {
  if (options?.strictCutoff) {
    const anchor = options.anchorBlock ?? txBlock - 2;
    return pkg.toBlock <= anchor;
  }
  return pkg.fromBlock <= txBlock && txBlock <= pkg.toBlock;
}

/**
 * Select the best usable Ready package from the shared pool for a single tx.
 * Prefers the narrowest covering window (e.g. a 7,200-block window over a 50-day
 * window when both cover txBlock), breaking ties by newest toBlock.
 */
export function selectReadyFromPool(
  pool: readonly ReadyPoolEntry[],
  txBlock: number,
  options?: { readonly strictCutoff?: boolean; readonly anchorBlock?: number },
): ReadyPoolEntry | null {
  const usable = pool.filter((pkg) => isReadyUsableForTx(pkg, txBlock, options));
  if (usable.length === 0) return null;
  usable.sort((a, b) => {
    const spanA = a.toBlock - a.fromBlock;
    const spanB = b.toBlock - b.fromBlock;
    if (spanA !== spanB) return spanA - spanB;
    return b.toBlock - a.toBlock;
  });
  return usable[0]!;
}

export interface PlannedReadyWindow {
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly coveredTxCount: number;
}

/**
 * Compute the exact contiguous 7,200-block Ready windows needed to cover all uncovered
 * txs in `txBlocks` (`[N_max - 7199, N_max]`, `[N_max - 14399, N_max - 7200]`, ...),
 * skipping empty 0-tx middle segments while keeping every package aligned to the 7,200 grid.
 */
export function planMinimalReadyWindows(
  txBlocks: readonly number[],
  existingPool: readonly Pick<ReadyPoolEntry, "fromBlock" | "toBlock">[],
  options?: {
    readonly windowBlocks?: number;
    readonly strictCutoff?: boolean;
    readonly minFromBlock?: number;
  },
): readonly PlannedReadyWindow[] {
  const windowBlocks = options?.windowBlocks ?? DEFAULT_READY_WINDOW_BLOCKS;
  const strictCutoff = options?.strictCutoff ?? false;
  const minFromBlock = options?.minFromBlock ?? 1;

  const poolStub: ReadyPoolEntry[] = existingPool.map((p, idx) => ({
    readyDir: `pool-${idx}`,
    inputPath: `pool-${idx}/sql-live-input.json`,
    fromBlock: p.fromBlock,
    toBlock: p.toBlock,
  }));

  const uncovered = txBlocks.filter((b) => selectReadyFromPool(poolStub, b, { strictCutoff }) === null);
  if (uncovered.length === 0) return [];

  if (strictCutoff) {
    const anchorMin = Math.min(...uncovered) - 2;
    if (anchorMin < minFromBlock) return [];
    const toBlock = anchorMin;
    const fromBlock = Math.max(minFromBlock, toBlock - (windowBlocks - 1));
    const win = { fromBlock, toBlock };
    const coveredTxCount = uncovered.filter((b) => isReadyUsableForTx(win, b, { strictCutoff: true })).length;
    return coveredTxCount > 0 ? [{ fromBlock, toBlock, coveredTxCount }] : [];
  }

  const nMax = Math.max(...uncovered);
  const nMin = Math.min(...uncovered);
  const planned: PlannedReadyWindow[] = [];
  for (let k = 0; ; k++) {
    const toBlock = nMax - k * windowBlocks;
    if (toBlock < nMin || toBlock < minFromBlock) break;
    const fromBlock = Math.max(minFromBlock, toBlock - (windowBlocks - 1));
    const coveredTxCount = uncovered.filter((b) => b >= fromBlock && b <= toBlock).length;
    if (coveredTxCount > 0) {
      planned.push({ fromBlock, toBlock, coveredTxCount });
    }
    if (fromBlock <= minFromBlock || fromBlock <= nMin) break;
  }
  return planned;
}

export type CompetitorCoreVerdict =
  | "EXCLUDED_INVENTORY_SPEND"
  | "EXCLUDED_SANDWICH"
  | "READY_OUT_OF_RANGE"
  | "GAP_UNADAPTED_SELECTOR"
  | "GAP_UNDISCOVERED_EDGE"
  | "GAP_UNQUOTED_EDGE"
  | "GAP_UNCAPTURED_NON_SWAP_LEG"
  | "GAP_NO_PROTOCOL_LEGS"
  | "POSITIVE_EV_CAPTURED"
  | "SIM_POSITIVE_EV_GATED"
  | "GAP_ENUM_OR_SOLVER"
  | "ALL_COVERED_TRIAGE_ONLY"
  | "REPLAY_FAILED";

export type LiveLaneStatus = "BLOCKSCAN_ENABLED" | "LIVE_BACKRUN_NOT_STARTED" | "EXCLUDED";

export interface CompetitorGapDetail extends CompetitorTriageRecord {
  readonly coreVerdict: CompetitorCoreVerdict;
  readonly liveLaneStatus: LiveLaneStatus;
  readonly readyStatus: TxReadyResolutionStatus;
  readonly readyWindow: { readonly fromBlock: number; readonly toBlock: number } | null;
  readonly replayRunDir: string | null;
  readonly replayOutcome: string | null;
  readonly ourBestSimGrossWei: string;
  readonly ourBestSubmittedNetEvWei: string;
  readonly ourSimPositiveCount: number;
  readonly replayError: string | null;
}

const HELP_TEXT = [
  "Usage: npm --prefix listener run searcher:competitor-gap -- (--tx <0x...> | --address <0x...> [--limit 100]) [options]",
  "",
  "Options:",
  "  --tx <HASH>                 Evaluate a single competitor transaction hash.",
  "  --tx-file <FILE>            Evaluate newline-separated transaction hashes from a file.",
  "  --address <ADDR>            Evaluate recent successful transactions for competitor EOA or Bot contract.",
  "  --limit <N>                 Max txs to evaluate in --address mode (default 100).",
  "  --ready-pool-dir <DIR>      Shared 7,200-block Ready pool dir (default <repoRoot>/replay/shared-ready-7200).",
  "  --ready-dir <DIR>           Optional extra pre-built Ready package dir seeded into the Ready pool.",
  "  --seed-state-dir <DIR>      Seed continuation state dir associated with --ready-dir.",
  "  --ready-window-blocks <N>   Block width for shared Ready packages (default 7200).",
  "  --no-auto-build-ready       Do not auto-build missing 7,200-block Ready packages from GCS Parquet.",
  "  --allow-stale-ready         Fall back to closest pool Ready when txBlock is outside GCS Parquet bounds.",
  "  --strict-cutoff             Require Ready toBlock <= anchorBlock instead of default txBlock containment.",
  "  --triage-only               Run Shell ① triage + static coverage funnel only (skip Shell ② replay).",
  "  --max-replays <N>           Optional cap on number of unique replay groups executed via Shell ②.",
  "  --profit-mode <MODE>        positive-ev (default) or positive-gross-profit for Shell ②.",
  "  --max-hops <N>              Optional SEARCHER_BLOCKSCAN_MAX_HOPS override for Shell ②.",
  "  --out-dir <DIR>             Output directory (default <repoRoot>/replay/competitor-gap-<ts>).",
  "  --rpc-file <FILE>           JSON file containing MAINNET_RPC_URL (default /home/eunice/ds-rpc.json).",
].join("\n");

function readRpcUrlFromFile(rpcFile: string): string {
  const resolved = resolve(rpcFile);
  assert(isAbsolute(resolved) && existsSync(resolved), `RPC file not found: ${resolved}`);
  const st = lstatSync(resolved);
  assert(st.isFile() && !st.isSymbolicLink(), `RPC file must be a regular file: ${resolved}`);
  const parsed = JSON.parse(readFileSync(resolved, "utf8")) as Record<string, unknown>;
  const url = parsed.MAINNET_RPC_URL ?? parsed.rpcUrl ?? parsed.url;
  assert(
    typeof url === "string" && /^https?:\/\/.+/.test(url),
    `RPC file ${resolved} does not contain a valid HTTP(S) RPC URL`,
  );
  return url;
}

function redactSecrets(text: string, rpcUrl?: string): string {
  let out = text;
  if (rpcUrl) out = out.replaceAll(rpcUrl, "[RPC_REDACTED]");
  return out
    .replace(/https?:\/\/[^\s"'<>]+/g, "[URL_REDACTED]")
    .replace(/wss?:\/\/[^\s"'<>]+/g, "[WS_REDACTED]");
}

function formatEth(weiStr: string): string {
  const wei = BigInt(weiStr);
  const sign = wei < 0n ? "-" : "";
  const abs = wei < 0n ? -wei : wei;
  const whole = abs / 10n ** 18n;
  const frac = (abs % 10n ** 18n).toString().padStart(18, "0").slice(0, 6);
  return `${sign}${whole}.${frac}`;
}

function replayGroupKey(rec: CompetitorTriageRecord): string {
  if (rec.replayTargetBlock === null) return "";
  const sliceKey =
    rec.prefixTxIndices && rec.prefixTxIndices.length > 0
      ? `s_${rec.prefixTxIndices.join("_")}`
      : String(rec.prefixThroughIndex ?? "top");
  return `${rec.replayTargetBlock}:${sliceKey}`;
}

async function runReplayShell(input: {
  readonly replayCliPath: string;
  readonly rpcUrl: string;
  readonly targetBlock: number;
  readonly prefixThroughIndex: number | null;
  readonly prefixTxIndices: readonly number[] | null;
  readonly runDir: string;
  readonly readyDir?: string;
  readonly seedStateDir?: string;
  readonly strictCutoff: boolean;
  readonly profitMode: string;
  readonly maxHops?: string;
}): Promise<{
  readonly summary: any;
}> {
  const args = [
    "--import",
    "tsx",
    input.replayCliPath,
    "--target-block",
    String(input.targetBlock),
    "--run-dir",
    input.runDir,
    "--profit-mode",
    input.profitMode,
  ];
  if (input.prefixThroughIndex !== null) {
    args.push("--prefix-through-index", String(input.prefixThroughIndex));
  }
  if (input.prefixTxIndices !== null && input.prefixTxIndices.length > 0) {
    args.push("--prefix-tx-indices", input.prefixTxIndices.join(","));
  }
  if (input.readyDir) {
    args.push("--ready-dir", input.readyDir);
  }
  if (input.seedStateDir) {
    args.push("--seed-state-dir", input.seedStateDir);
  }
  if (input.strictCutoff) {
    args.push("--strict-cutoff");
  }
  if (input.maxHops !== undefined) {
    args.push("--max-hops", input.maxHops);
  }

  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    const child = spawn(process.execPath, args, {
      cwd: listenerRoot,
      env: {
        ...process.env,
        SEARCHER_LIVE_RPC_URL: input.rpcUrl,
        MAINNET_RPC_URL: input.rpcUrl,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const logChunks: string[] = [];
    const forward = (buf: Buffer, dest: NodeJS.WriteStream) => {
      const safe = redactSecrets(buf.toString("utf8"), input.rpcUrl);
      logChunks.push(safe);
      dest.write(safe);
    };
    child.stdout.on("data", (buf: Buffer) => forward(buf, process.stdout));
    child.stderr.on("data", (buf: Buffer) => forward(buf, process.stderr));
    child.on("error", rejectSpawn);
    child.on("exit", (code) => {
      if (code === 0) {
        resolveSpawn();
      } else {
        const tail = logChunks.join("").trim().slice(-600);
        rejectSpawn(
          new Error(`Shell ② replay exited with code ${code ?? "null"}${tail ? `: ${tail}` : ""}`),
        );
      }
    });
  });

  const summaryPath = join(input.runDir, "logs", "replay-summary.json");
  assert(existsSync(summaryPath), `Replay finished without summary file: ${summaryPath}`);
  return {
    summary: JSON.parse(readFileSync(summaryPath, "utf8")),
  };
}

function liveLaneForRecord(rec: CompetitorTriageRecord): LiveLaneStatus {
  if (rec.strategyKind === "EXCLUDED") return "EXCLUDED";
  if (rec.strategyKind === "BACKRUN") return "LIVE_BACKRUN_NOT_STARTED";
  return "BLOCKSCAN_ENABLED";
}

async function fetchTxBlockNumber(rpcUrl: string, txHash: string): Promise<number> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_getTransactionReceipt",
          params: [txHash],
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { result?: { blockNumber?: string }; error?: { message?: string } };
      if (json.error) throw new Error(json.error.message ?? "RPC error");
      assert(json.result?.blockNumber, `Receipt missing blockNumber for ${txHash}`);
      return Number(BigInt(json.result.blockNumber));
    } catch (err) {
      if (attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 300 * attempt));
    }
  }
  throw new Error(`Failed to resolve blockNumber for ${txHash}`);
}

function classifyTriageStaticGap(
  rec: CompetitorTriageRecord,
  readyStatus: TxReadyResolutionStatus,
): CompetitorCoreVerdict {
  if (rec.strategyKind === "EXCLUDED") {
    return rec.exclusionReason ?? "EXCLUDED_INVENTORY_SPEND";
  }
  if (readyStatus === "OUT_OF_PARQUET_RANGE" || readyStatus === "NO_COVERING_READY") {
    return "READY_OUT_OF_RANGE";
  }
  if (!rec.coverage || rec.legs.length === 0) return "GAP_NO_PROTOCOL_LEGS";
  if (rec.coverage.routeVerdict !== "ALL_COVERED") return rec.coverage.routeVerdict;
  if (!rec.cycleClosed) return "GAP_UNCAPTURED_NON_SWAP_LEG";
  return "ALL_COVERED_TRIAGE_ONLY";
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean" },
      tx: { type: "string" },
      "tx-file": { type: "string" },
      address: { type: "string" },
      limit: { type: "string" },
      "ready-pool-dir": { type: "string" },
      "ready-dir": { type: "string" },
      "seed-state-dir": { type: "string" },
      "ready-window-blocks": { type: "string" },
      "no-auto-build-ready": { type: "boolean" },
      "allow-stale-ready": { type: "boolean" },
      "strict-cutoff": { type: "boolean" },
      "triage-only": { type: "boolean" },
      "max-replays": { type: "string" },
      "profit-mode": { type: "string" },
      "max-hops": { type: "string" },
      "out-dir": { type: "string" },
      "rpc-file": { type: "string" },
    },
  });

  if (values.help) {
    console.log(HELP_TEXT);
    return;
  }

  const singleTx = values.tx;
  const txFile = values["tx-file"];
  const competitorAddr = values.address;
  const inputModes = [Boolean(singleTx), Boolean(txFile), Boolean(competitorAddr)].filter(Boolean).length;
  assert(
    inputModes === 1,
    "Specify exactly one of --tx <0x...>, --tx-file <FILE>, or --address <0x...>",
  );
  const limit = values.limit === undefined ? 100 : Number(values.limit);
  assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000, "--limit must be in [1, 1000]");

  const triageOnly = values["triage-only"] === true;
  const strictCutoff = values["strict-cutoff"] === true;
  const noAutoBuildReady = values["no-auto-build-ready"] === true;
  const allowStaleReady = values["allow-stale-ready"] === true;
  const readyPoolDir =
    values["ready-pool-dir"] !== undefined
      ? resolve(values["ready-pool-dir"])
      : process.env.MEV_SHARED_READY_7200_DIR
        ? resolve(process.env.MEV_SHARED_READY_7200_DIR)
        : DEFAULT_SHARED_READY_7200_ROOT;
  const readyWindowBlocks =
    values["ready-window-blocks"] === undefined
      ? DEFAULT_READY_WINDOW_BLOCKS
      : Number(values["ready-window-blocks"]);
  assert(
    Number.isSafeInteger(readyWindowBlocks) && readyWindowBlocks >= 100 && readyWindowBlocks <= 100_000,
    "--ready-window-blocks must be in [100, 100000]",
  );
  const maxReplays =
    values["max-replays"] === undefined ? Infinity : Number(values["max-replays"]);
  assert(
    maxReplays === Infinity || (Number.isSafeInteger(maxReplays) && maxReplays >= 0),
    "--max-replays must be a non-negative integer",
  );
  const profitMode = values["profit-mode"] ?? "positive-ev";
  assert(
    profitMode === "positive-ev" || profitMode === "positive-gross-profit",
    "--profit-mode must be positive-ev or positive-gross-profit",
  );

  const extraReadyDir = values["ready-dir"] !== undefined ? resolve(values["ready-dir"]) : undefined;
  const extraSeedStateDir =
    values["seed-state-dir"] !== undefined ? resolve(values["seed-state-dir"]) : undefined;

  const rpcUrl =
    process.env.SEARCHER_LIVE_RPC_URL ??
    process.env.MAINNET_RPC_URL ??
    readRpcUrlFromFile(values["rpc-file"] ?? DEFAULT_RPC_FILE);

  const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const outDir = values["out-dir"]
    ? resolve(values["out-dir"])
    : join(repoRoot, "replay", `competitor-gap-${runId}`);
  assert(!existsSync(outDir), `Refusing existing output directory: ${outDir}`);
  await mkdir(join(outDir, "replays"), { recursive: true, mode: 0o700 });

  try {
    // 1. Load global shared 7,200 Ready pool (keyed by active discovery rules digest),
    // plus any optional explicit --ready-dir override. Never seeds 50-day acceptance tables.
    const sharedPool = await loadSharedReady7200Pool({
      poolRoot: readyPoolDir,
      windowBlocks: readyWindowBlocks,
    });
    const readyPool: ReadyPoolEntry[] = sharedPool.entries.map((pkg) => ({
      readyDir: pkg.readyDir,
      inputPath: pkg.inputPath,
      fromBlock: pkg.fromBlock,
      toBlock: pkg.toBlock,
    }));
    if (extraReadyDir) {
      const inputPath = join(extraReadyDir, "sql-live-input.json");
      if (existsSync(inputPath)) {
        const meta = await inspectStaticRouteCoverage({ readyInputPath: inputPath, legs: [] });
        if (
          meta.readyFromBlock !== null &&
          meta.readyToBlock !== null &&
          !readyPool.some((p) => resolve(p.readyDir) === resolve(extraReadyDir))
        ) {
          readyPool.push({
            readyDir: extraReadyDir,
            inputPath,
            fromBlock: meta.readyFromBlock,
            toBlock: meta.readyToBlock,
            ...(extraSeedStateDir ? { seedStateDir: extraSeedStateDir } : {}),
          });
        }
      }
    }

    // Lazily read GCS Parquet store canonical bounds once (100% read-only, $0 BigQuery).
    let cachedParquetBounds: ParquetStoreBounds | null | undefined;
    const getParquetBounds = async (): Promise<ParquetStoreBounds | null> => {
      if (cachedParquetBounds !== undefined) return cachedParquetBounds;
      try {
        cachedParquetBounds = await getPrimaryParquetStoreBounds();
      } catch {
        cachedParquetBounds = null;
      }
      return cachedParquetBounds;
    };

    const resolveReadyForTx = async (
      txBlock: number,
    ): Promise<{ readonly status: TxReadyResolutionStatus; readonly pkg: ReadyPoolEntry | null }> => {
      const hit = selectReadyFromPool(readyPool, txBlock, { strictCutoff });
      if (hit) return { status: "COVERED", pkg: hit };

      if (allowStaleReady && readyPool.length > 0) {
        const fallback = [...readyPool].sort(
          (a, b) => Math.abs(txBlock - a.toBlock) - Math.abs(txBlock - b.toBlock),
        )[0]!;
        return { status: "STALE_FALLBACK", pkg: fallback };
      }

      const bounds = await getParquetBounds();
      const targetTo = strictCutoff ? txBlock - 2 : txBlock;
      const outOfParquet =
        bounds !== null && (targetTo > bounds.toBlock || txBlock < bounds.fromBlock);
      return {
        status: outOfParquet ? "OUT_OF_PARQUET_RANGE" : "NO_COVERING_READY",
        pkg: null,
      };
    };

    const blockCache: BlockRpcCache = new Map();
    const txHashes = txFile
      ? readFileSync(resolve(txFile), "utf8")
          .split(/\r?\n/)
          .map((line) => line.trim().toLowerCase())
          .filter((line) => /^0x[0-9a-f]{64}$/.test(line))
      : await fetchCompetitorTxHashes({
          rpcUrl,
          txHash: singleTx,
          address: competitorAddr,
          limit,
          blockCache,
        });

    const txEntries: Array<{ readonly txHash: string; readonly blockNumber: number }> = new Array(txHashes.length);
    let blkNext = 0;
    await Promise.all(
      Array.from({ length: Math.min(8, Math.max(1, txHashes.length)) }, async () => {
        while (blkNext < txHashes.length) {
          const i = blkNext++;
          const txHash = txHashes[i]!;
          const blockNumber = await fetchTxBlockNumber(rpcUrl, txHash);
          txEntries[i] = { txHash, blockNumber };
        }
      }),
    );
    txEntries.sort((a, b) => b.blockNumber - a.blockNumber);

    const minTxBlock = txEntries.length > 0 ? txEntries[txEntries.length - 1]!.blockNumber : null;
    const maxTxBlock = txEntries.length > 0 ? txEntries[0]!.blockNumber : null;
    const parquetBounds = await getParquetBounds();
    const plannedWindows = planMinimalReadyWindows(
      txEntries.map((t) => t.blockNumber),
      readyPool,
      {
        windowBlocks: readyWindowBlocks,
        strictCutoff,
        minFromBlock: parquetBounds?.fromBlock,
      },
    );
    console.log(
      `[competitor-gap] phase=fetched txs=${txEntries.length} txRange=${minTxBlock ?? "-"}..${maxTxBlock ?? "-"} ` +
        `initialPool=${readyPool.map((p) => `${p.fromBlock}..${p.toBlock}`).join(",") || "none"} ` +
        `parquetBounds=${parquetBounds ? `${parquetBounds.fromBlock}..${parquetBounds.toBlock}` : "unavailable"} ` +
        `mode=${strictCutoff ? "strict-cutoff" : "tx-contained"}`,
    );
    console.log(
      `[competitor-gap] phase=ready-plan sharedPoolDir=${sharedPool.versionDir} existingPackages=${readyPool.length} ` +
        `plannedWindows=${plannedWindows.map((w) => `${w.fromBlock}..${w.toBlock}(${w.coveredTxCount}txs)`).join(",") || "none"}`,
    );

    if (!noAutoBuildReady && plannedWindows.length > 0) {
      const prevMainnet = process.env.MAINNET_RPC_URL;
      process.env.MAINNET_RPC_URL = rpcUrl;
      try {
        for (const win of plannedWindows) {
          if (parquetBounds !== null && win.fromBlock >= parquetBounds.fromBlock && win.toBlock <= parquetBounds.toBlock) {
            console.log(
              `[competitor-gap] phase=build-shared-7200 window=${win.fromBlock}..${win.toBlock} span=${win.toBlock - win.fromBlock + 1} coveredTxs=${win.coveredTxCount} parquetBounds=${parquetBounds.fromBlock}..${parquetBounds.toBlock}`,
            );
            const built = await ensureSharedReady7200Window({
              fromBlock: win.fromBlock,
              toBlock: win.toBlock,
              poolRoot: readyPoolDir,
              ...(strictCutoff ? { strictMaxToBlock: win.toBlock } : {}),
            });
            if (!readyPool.some((p) => resolve(p.readyDir) === resolve(built.readyDir))) {
              readyPool.push({
                readyDir: built.readyDir,
                inputPath: built.inputPath,
                fromBlock: built.fromBlock,
                toBlock: built.toBlock,
              });
            }
          } else if (parquetBounds !== null && win.toBlock > parquetBounds.toBlock) {
            console.warn(
              `[competitor-gap] warn: window ${win.fromBlock}..${win.toBlock} exceeds GCS Parquet upper bound ${parquetBounds.toBlock} ` +
                `(missing blocks ${parquetBounds.toBlock + 1}..${win.toBlock}); update Parquet store first via: ` +
                `MEV_ALLOW_BIGQUERY_PARQUET_SYNC=1 npm --prefix listener run parquet:dql -- sync-parquet-source --to-block ${win.toBlock}`,
            );
          }
        }
      } finally {
        if (prevMainnet === undefined) delete process.env.MAINNET_RPC_URL;
        else process.env.MAINNET_RPC_URL = prevMainnet;
      }
    }

    // Serialize single-tx Ready resolution first so nearby txs reuse a single built package.
    const txReadyResolutions: Array<{
      readonly status: TxReadyResolutionStatus;
      readonly pkg: ReadyPoolEntry | null;
    }> = new Array(txEntries.length);
    for (let i = 0; i < txEntries.length; i++) {
      txReadyResolutions[i] = await resolveReadyForTx(txEntries[i]!.blockNumber);
    }

    const triaged: CompetitorTriageRecord[] = new Array(txEntries.length);
    let nextIdx = 0;
    const triageConcurrency = Math.min(4, Math.max(1, txEntries.length));
    await Promise.all(
      Array.from({ length: triageConcurrency }, async () => {
        while (nextIdx < txEntries.length) {
          const i = nextIdx++;
          const resolvedReady = txReadyResolutions[i]!;
          triaged[i] = await triageCompetitorTx({
            rpcUrl,
            txHash: txEntries[i]!.txHash,
            readyInputPath: resolvedReady.pkg?.inputPath,
            continuationDir: resolvedReady.pkg?.seedStateDir
              ? join(resolvedReady.pkg.seedStateDir, "continuation")
              : undefined,
            blockCache,
          });
        }
      }),
    );

    // Group closed-cycle ALL_COVERED non-excluded txs by exact replay anchor + prefix slice + Ready package.
    interface ReplayGroup {
      readonly key: string;
      readonly targetBlock: number;
      readonly prefixThroughIndex: number | null;
      readonly prefixTxIndices: readonly number[] | null;
      readonly anchorBlock: number;
      readonly readyPkg: ReadyPoolEntry;
      readonly memberIndices: number[];
    }
    const groupsMap = new Map<string, ReplayGroup>();
    for (let i = 0; i < triaged.length; i++) {
      const rec = triaged[i]!;
      const resolvedReady = txReadyResolutions[i]!;
      if (rec.strategyKind === "EXCLUDED") continue;
      if (resolvedReady.status !== "COVERED" && resolvedReady.status !== "STALE_FALLBACK") continue;
      if (!resolvedReady.pkg) continue;
      if (rec.coverage?.routeVerdict !== "ALL_COVERED") continue;
      if (!rec.cycleClosed) continue;
      if (rec.replayTargetBlock === null) continue;
      const key = replayGroupKey(rec);
      const isPrefix =
        rec.prefixThroughIndex !== null ||
        (rec.prefixTxIndices !== null && rec.prefixTxIndices.length > 0);
      const anchorBlock = isPrefix ? rec.replayTargetBlock - 1 : rec.replayTargetBlock - 2;
      let grp = groupsMap.get(key);
      if (!grp) {
        grp = {
          key,
          targetBlock: rec.replayTargetBlock,
          prefixThroughIndex: rec.prefixThroughIndex,
          prefixTxIndices: rec.prefixTxIndices,
          anchorBlock,
          readyPkg: resolvedReady.pkg,
          memberIndices: [],
        };
        groupsMap.set(key, grp);
      }
      grp.memberIndices.push(i);
    }

    const sortedGroups = [...groupsMap.values()].sort(
      (a, b) =>
        a.anchorBlock - b.anchorBlock ||
        a.targetBlock - b.targetBlock ||
        (a.prefixThroughIndex ?? -1) - (b.prefixThroughIndex ?? -1),
    );

    const replayResultsByGroup = new Map<
      string,
      {
        readonly replayRunDir: string;
        readonly outcome: string | null;
        readonly bestSimGrossWei: string;
        readonly bestSubmittedNetEvWei: string;
        readonly simPositiveCount: number;
        readonly error: string | null;
      }
    >();

    if (!triageOnly) {
      const rollingSeedByReadyDir = new Map<string, string>();
      for (const pkg of readyPool) {
        if (pkg.seedStateDir) rollingSeedByReadyDir.set(pkg.readyDir, pkg.seedStateDir);
      }
      let replaysExecuted = 0;
      const replayCliPath = resolve(__dirname, "live-dryrun-replay-cli.ts");

      for (const grp of sortedGroups) {
        if (replaysExecuted >= maxReplays) break;
        replaysExecuted++;

        const useReadyDir = grp.readyPkg.readyDir;
        let useSeedStateDir: string | undefined;
        const candidateSeed = rollingSeedByReadyDir.get(useReadyDir);
        if (candidateSeed) {
          const check = await inspectStaticRouteCoverage({
            readyInputPath: grp.readyPkg.inputPath,
            continuationDir: join(candidateSeed, "continuation"),
            legs: [],
          });
          const seedHead = check.continuationSourceBlock ?? check.continuationBaselineBlock;
          if (
            check.continuationBaselineBlock !== null &&
            check.continuationBaselineBlock <= grp.anchorBlock &&
            seedHead !== null &&
            seedHead <= grp.anchorBlock &&
            grp.anchorBlock - seedHead <= MAX_CONTINUATION_CATCHUP_BLOCKS
          ) {
            useSeedStateDir = candidateSeed;
          }
        }

        const sliceTag = grp.prefixTxIndices && grp.prefixTxIndices.length > 0
          ? `s${grp.prefixTxIndices.length}-${grp.prefixTxIndices[grp.prefixTxIndices.length - 1]}-g${replaysExecuted}`
          : `p${grp.prefixThroughIndex ?? "top"}`;
        const replayRunDir = join(
          outDir,
          "replays",
          `b${grp.targetBlock}-${sliceTag}`,
        );
        console.log(
          `[competitor-gap] replay group=${grp.key} anchor=${grp.anchorBlock} ready=${grp.readyPkg.fromBlock}..${grp.readyPkg.toBlock} strictCutoff=${strictCutoff} seedCont=${Boolean(useSeedStateDir)}`,
        );
        try {
          const { summary } = await runReplayShell({
            replayCliPath,
            rpcUrl,
            targetBlock: grp.targetBlock,
            prefixThroughIndex: grp.prefixThroughIndex,
            prefixTxIndices: grp.prefixTxIndices,
            runDir: replayRunDir,
            readyDir: useReadyDir,
            seedStateDir: useSeedStateDir,
            strictCutoff,
            profitMode,
            maxHops: values["max-hops"],
          });
          const outcome = summary?.steps?.[0]?.outcome ?? null;
          replayResultsByGroup.set(grp.key, {
            replayRunDir,
            outcome,
            bestSimGrossWei: String(summary?.bestSimGrossProfitWei ?? "0"),
            bestSubmittedNetEvWei: String(summary?.bestSubmittedNetEvWei ?? "0"),
            simPositiveCount: Number(summary?.simPositiveCount ?? 0),
            error: null,
          });
          if (typeof summary?.canonicalWarmStateDir === "string") {
            rollingSeedByReadyDir.set(useReadyDir, summary.canonicalWarmStateDir);
          }
        } catch (err) {
          const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err), rpcUrl);
          replayResultsByGroup.set(grp.key, {
            replayRunDir,
            outcome: "failed",
            bestSimGrossWei: "0",
            bestSubmittedNetEvWei: "0",
            simPositiveCount: 0,
            error: safeMsg,
          });
        }
      }
    }

    const detailsPath = join(outDir, "details.jsonl");
    await writeFile(detailsPath, "", { mode: 0o600 });

    const details: CompetitorGapDetail[] = [];
    const verdictCounts = new Map<string, number>();
    const laneCounts = new Map<string, number>();
    const readyStatusCounts = new Map<string, number>();
    const missingSelectorStats = new Map<string, { count: number; ethWei: bigint }>();
    const uncapturedCallStats = new Map<string, { count: number; ethWei: bigint }>();

    for (let i = 0; i < triaged.length; i++) {
      const rec = triaged[i]!;
      const resolvedReady = txReadyResolutions[i]!;
      const groupKey = replayGroupKey(rec);
      let coreVerdict: CompetitorCoreVerdict = classifyTriageStaticGap(rec, resolvedReady.status);
      const rep =
        coreVerdict === "ALL_COVERED_TRIAGE_ONLY" && groupKey
          ? replayResultsByGroup.get(groupKey)
          : undefined;
      if (rep) {
        if (rep.error) {
          coreVerdict = "REPLAY_FAILED";
        } else if (BigInt(rep.bestSubmittedNetEvWei) > 0n) {
          coreVerdict = "POSITIVE_EV_CAPTURED";
        } else if (BigInt(rep.bestSimGrossWei) > 0n) {
          coreVerdict = "SIM_POSITIVE_EV_GATED";
        } else {
          coreVerdict = "GAP_ENUM_OR_SOLVER";
        }
      }

      const liveLaneStatus = liveLaneForRecord(rec);
      const detail: CompetitorGapDetail = Object.freeze({
        ...rec,
        coreVerdict,
        liveLaneStatus,
        readyStatus: resolvedReady.status,
        readyWindow: resolvedReady.pkg
          ? { fromBlock: resolvedReady.pkg.fromBlock, toBlock: resolvedReady.pkg.toBlock }
          : null,
        replayRunDir: rep?.replayRunDir ?? null,
        replayOutcome: rep?.outcome ?? null,
        ourBestSimGrossWei: rep?.bestSimGrossWei ?? "0",
        ourBestSubmittedNetEvWei: rep?.bestSubmittedNetEvWei ?? "0",
        ourSimPositiveCount: rep?.simPositiveCount ?? 0,
        replayError: rep?.error ?? null,
      });
      details.push(detail);
      await appendFile(detailsPath, JSON.stringify(detail) + "\n", { mode: 0o600 });

      verdictCounts.set(coreVerdict, (verdictCounts.get(coreVerdict) ?? 0) + 1);
      laneCounts.set(liveLaneStatus, (laneCounts.get(liveLaneStatus) ?? 0) + 1);
      readyStatusCounts.set(resolvedReady.status, (readyStatusCounts.get(resolvedReady.status) ?? 0) + 1);

      if (rec.coverage && rec.coverage.routeVerdict !== "ALL_COVERED") {
        const compGross = BigInt(rec.ethWethGrossWei);
        for (const leg of rec.coverage.legs) {
          if (leg.status !== "UNADAPTED_SELECTOR" && leg.status !== "UNDISCOVERED_EDGE" && !leg.status.startsWith("UNQUOTED_")) {
            continue;
          }
          const key = `${leg.status}:${leg.selector}:${leg.pool}`;
          const cur = missingSelectorStats.get(key) ?? { count: 0, ethWei: 0n };
          cur.count++;
          if (compGross > 0n) cur.ethWei += compGross;
          missingSelectorStats.set(key, cur);
        }
      } else if (coreVerdict === "GAP_UNCAPTURED_NON_SWAP_LEG") {
        const compGross = BigInt(rec.ethWethGrossWei);
        const keys = rec.uncapturedCalls.length > 0 ? rec.uncapturedCalls : ["(no-direct-bot-call)"];
        for (const key of keys) {
          const cur = uncapturedCallStats.get(key) ?? { count: 0, ethWei: 0n };
          cur.count++;
          if (compGross > 0n) cur.ethWei += compGross;
          uncapturedCallStats.set(key, cur);
        }
      }
    }

    const topGaps = [...missingSelectorStats.entries()]
      .sort((a, b) => (b[1].ethWei > a[1].ethWei ? 1 : b[1].ethWei < a[1].ethWei ? -1 : b[1].count - a[1].count))
      .slice(0, 20)
      .map(([key, stat]) => ({ key, count: stat.count, compGrossEth: formatEth(stat.ethWei.toString()) }));

    const topUncapturedNonSwapCalls = [...uncapturedCallStats.entries()]
      .sort((a, b) => (b[1].ethWei > a[1].ethWei ? 1 : b[1].ethWei < a[1].ethWei ? -1 : b[1].count - a[1].count))
      .slice(0, 20)
      .map(([key, stat]) => ({ key, count: stat.count, compGrossEth: formatEth(stat.ethWei.toString()) }));

    const summary = {
      schema: "competitor-gap-summary/v1",
      outDir,
      totalTxs: details.length,
      triageOnly,
      strictCutoff,
      parquetBounds,
      readyPool: readyPool.map((p) => ({
        readyDir: p.readyDir,
        fromBlock: p.fromBlock,
        toBlock: p.toBlock,
      })),
      readyStatusCounts: Object.fromEntries([...readyStatusCounts.entries()].sort()),
      verdictCounts: Object.fromEntries([...verdictCounts.entries()].sort()),
      liveLaneCounts: Object.fromEntries([...laneCounts.entries()].sort()),
      topStaticGaps: topGaps,
      topUncapturedNonSwapCalls,
    };
    const summaryPath = join(outDir, "summary.json");
    await writeFile(summaryPath, JSON.stringify(summary, null, 2) + "\n", { mode: 0o600 });

    console.log(`[competitor-gap] summary=${JSON.stringify(summary)}`);
    for (const d of details.slice(0, 20)) {
      const prefixLabel = d.prefixTxIndices
        ? `[${d.prefixTxIndices.join(",")}](${d.prefixMode})`
        : String(d.prefixThroughIndex ?? "top");
      console.log(
        `  tx=${d.txHash.slice(0, 12)} blk=${d.blockNumber}#${d.txIndex} kind=${d.strategyKind}` +
          `${d.backrunSubkind ? `(${d.backrunSubkind})` : ""} victim=${d.victimTxIndex ?? "-"} prefix=${prefixLabel} ` +
          `comp=${formatEth(d.ethWethGrossWei)}ETH${d.profitMode === "ETH_WETH" ? "" : "+tokens"} ` +
          `ourSim=${formatEth(d.ourBestSimGrossWei)}ETH ourNet=${formatEth(d.ourBestSubmittedNetEvWei)}ETH ` +
          `verdict=${d.coreVerdict} live=${d.liveLaneStatus}`,
      );
    }
  } catch (err) {
    const safeMsg = redactSecrets(err instanceof Error ? err.stack ?? err.message : String(err), rpcUrl);
    console.error(`[competitor-gap] fatal: ${safeMsg}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    process.exit(1);
  });
}
