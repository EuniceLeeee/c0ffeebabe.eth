import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { appendFile, cp, mkdir, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { deserialize, serialize } from "node:v8";

const __dirname = dirname(fileURLToPath(import.meta.url));
const listenerRoot = resolve(__dirname, "../..");
const repoRoot = resolve(listenerRoot, "..");

const DEFAULT_RPC_FILE = "/home/eunice/ds-rpc.json";
const DEFAULT_BOTVM_ADDRESS = "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe";
const DEFAULT_BOTVM_OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
const DEFAULT_LOOKBACK_BLOCKS = 7_200;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

function parseSafeBlock(raw: string | undefined, flagName: string, min = 1): number {
  assert(typeof raw === "string" && /^\d+$/.test(raw), `${flagName} must be a positive integer`);
  const value = Number(raw);
  assert(Number.isSafeInteger(value) && value >= min, `${flagName} must be >= ${min}`);
  return value;
}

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
  let scrubbed = text;
  if (rpcUrl) scrubbed = scrubbed.replaceAll(rpcUrl, "[RPC_REDACTED]");
  return scrubbed
    .replace(/https?:\/\/[^\s"'<>]+/g, "[URL_REDACTED]")
    .replace(/wss?:\/\/[^\s"'<>]+/g, "[WS_REDACTED]");
}

function parsePrefixTxIndices(raw: string | undefined): readonly number[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  assert(parts.length > 0, "--prefix-tx-indices must contain at least one integer index");
  const out: number[] = [];
  let prev = -1;
  for (const part of parts) {
    assert(/^\d+$/.test(part), `Invalid tx index in --prefix-tx-indices: ${part}`);
    const val = Number(part);
    assert(Number.isSafeInteger(val) && val > prev, `--prefix-tx-indices must be strictly ascending: ${raw}`);
    prev = val;
    out.push(val);
  }
  return Object.freeze(out);
}

function parseSelectorCsv(raw: string | undefined): ReadonlySet<string> {
  if (!raw || !raw.trim()) return new Set();
  const out = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    assert(
      /^0x[0-9a-f]{8}$/.test(trimmed) || /^execution:0x[0-9a-f]{8}:/.test(trimmed),
      `Invalid selector in --refresh-selectors: ${part}`,
    );
    out.add(trimmed);
  }
  return out;
}

function decodeSignedContinuationFile(filePath: string): { readonly value: any; readonly digest: string } {
  const bytes = readFileSync(filePath);
  const digest = bytes.subarray(0, 64).toString("utf8");
  const actual = createHash("sha256").update(bytes.subarray(65)).digest("hex");
  assert(bytes.length > 65 && bytes[64] === 10 && actual === digest, `Continuation checksum mismatch: ${filePath}`);
  return { value: deserialize(bytes.subarray(65)), digest };
}

async function writeSignedContinuationFile(filePath: string, value: unknown): Promise<void> {
  const payload = serialize(value);
  const digest = createHash("sha256").update(payload).digest("hex");
  await writeFile(filePath, Buffer.concat([Buffer.from(digest + "\n"), payload]), { mode: 0o600 });
}

async function seedIsolatedStateDir(input: {
  readonly sourceStateDir: string;
  readonly targetStateDir: string;
  readonly targetContinuationDir: string;
  readonly anchorBlock: number;
}): Promise<{ readonly seededContinuation: boolean; readonly effectiveBlock?: number; readonly rewoundToBlock?: number }> {
  const src = resolve(input.sourceStateDir);
  assert(existsSync(src) && lstatSync(src).isDirectory(), `Seed state directory not found: ${src}`);

  for (const cacheFile of ["program-bindings.json", "sql-topology-cache.json"]) {
    const srcFile = join(src, cacheFile);
    if (existsSync(srcFile) && lstatSync(srcFile).isFile()) {
      await writeFile(join(input.targetStateDir, cacheFile), readFileSync(srcFile), { mode: 0o600 });
    }
  }

  const srcCont = join(src, "continuation");
  const srcCurrent = join(srcCont, "current.bin");
  if (!existsSync(srcCont) || !existsSync(srcCurrent)) {
    return { seededContinuation: false };
  }

  // Copy all committed continuation files into targetContinuationDir with mode 0o600.
  for (const entry of readdirSync(srcCont, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-zA-Z0-9.-]+$/.test(entry.name)) continue;
    await writeFile(join(input.targetContinuationDir, entry.name), readFileSync(join(srcCont, entry.name)), {
      mode: 0o600,
    });
  }

  // If the copied continuation head is strictly ahead of anchorBlock while its baseline is <= anchorBlock,
  // rewind ONLY the copied pointer in targetContinuationDir back to the latest entry <= anchorBlock.
  const targetCurrent = join(input.targetContinuationDir, "current.bin");
  const current = decodeSignedContinuationFile(targetCurrent).value;
  if (current?.version !== 2 || !current.pointer) return { seededContinuation: false };
  const pointer = current.pointer;
  const baselineData = decodeSignedContinuationFile(join(input.targetContinuationDir, pointer.baseline.file)).value;
  const baselineBlock: number = baselineData?.pricing?.pricing?.effectiveMids?.source?.number;
  assert(
    Number.isSafeInteger(baselineBlock) && baselineBlock <= input.anchorBlock,
    `Seed continuation baseline block ${baselineBlock} is ahead of warm anchor ${input.anchorBlock}`,
  );

  let cursor = pointer.head;
  let rewound = false;
  let effectiveBlock = baselineBlock;
  while (cursor) {
    const rec = decodeSignedContinuationFile(join(input.targetContinuationDir, cursor.file)).value;
    const recBlock: number | undefined = rec?.delta?.pricing?.effectiveMids?.source?.number ?? rec?.delta?.source?.number;
    if (typeof recBlock === "number" && recBlock <= input.anchorBlock) {
      effectiveBlock = recBlock;
      break;
    }
    cursor = rec?.previous ?? null;
    rewound = true;
  }
  if (rewound) {
    const newIdentity = cursor
      ? decodeSignedContinuationFile(join(input.targetContinuationDir, cursor.file)).value.identity
      : pointer.baseline.identity;
    await writeSignedContinuationFile(targetCurrent, {
      version: 2,
      pointer: {
        ...pointer,
        identity: newIdentity,
        head: cursor,
      },
    });
    return { seededContinuation: true, effectiveBlock, rewoundToBlock: effectiveBlock };
  }
  return { seededContinuation: true, effectiveBlock };
}

const HELP_TEXT = [
  "Usage: npm --prefix listener run searcher:replay-live -- --target-block <N> [options]",
  "",
  "Options:",
  "  --target-block <N>          Target block N (>= 3). Warms at N-2 and steps from N-1.",
  "  --through-block <M>         Optional inclusive end target block M >= N (steps N-1 .. M-1).",
  "  --prefix-through-index <K>  Historical Backrun prefix mode on block N: warm at N-1 on mainnet,",
  "                              materialize [tx_0 .. tx_K] on Anvil, then run stepBlock(N).",
  "  --prefix-tx-indices <CSV>   Sparse Backrun prefix mode on block N: materialize ONLY the listed",
  "                              ascending tx indices on Anvil (falls back to --prefix-through-index",
  "                              if provided and sparse materialization fails).",
  "  --run-dir <DIR>             Isolated run root containing ready/, logs/, state/ (must not exist).",
  "  --ready-dir <DIR>           Copy an existing verified Ready package into <runDir>/ready/.",
  "  --seed-state-dir <DIR>      Copy an existing isolated state/ (continuation + caches) into <runDir>/state/.",
  "  --refresh-selectors <CSV>   Reopen & refresh specific selectors (e.g. 0x032d2276) on warm when resuming.",
  "  --max-hops <N>              Override SEARCHER_BLOCKSCAN_MAX_HOPS (default inherits live config).",
  "  --window-file <JSON>        Build a fresh Ready package in <runDir>/ready/ from pinned window JSON.",
  "  --from-block <A>            Build a fresh Ready package from [A, B] via SQL module.",
  "  --to-block <B>              End block B when using --from-block.",
  "  --strict-cutoff             Require Ready toBlock <= N-2 (pure blind cutoff).",
  "  --rpc-file <FILE>           JSON file containing MAINNET_RPC_URL (default /home/eunice/ds-rpc.json).",
  "  --botvm-address <ADDR>      Public executor contract address.",
  "  --botvm-owner <ADDR>        Public executor owner address (used with VoidSigner only).",
  "  --botvm-code-override <0|1> Use local owner-bound BotVM runtime code override (default 1).",
  "  --profit-mode <MODE>        positive-ev (default) or positive-gross-profit.",
  "  --weth-input <ETH>          Fixed effective WETH sampling input (default 0.02).",
].join("\n");

async function allocateFreeLocalPort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolvePort(port);
      });
    });
  });
}

function createSemaphore(limit: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((res) => waiters.push(res));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiters.shift()?.();
    }
  };
}

async function postJsonRpc(rpcUrl: string, body: unknown, timeoutMs = 120_000): Promise<any> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from RPC endpoint`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 200 * attempt));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

const ZERO_HASH = `0x${"0".repeat(64)}`;

async function startPrefixRpcMux(input: {
  readonly port: number;
  readonly upstreamRpcUrl: string;
  readonly anvilRpcUrl: string;
  readonly prefixBlock: number;
  readonly prefixBlockHash: string;
  readonly prefixTxHashes?: ReadonlySet<string>;
}): Promise<{ readonly server: HttpServer; revealPrefixBlock(): void }> {
  const anchorHex = `0x${(input.prefixBlock - 1).toString(16)}`;
  const prefixHexBare = `0x${input.prefixBlock.toString(16)}`;
  const nextHexBare = `0x${(input.prefixBlock + 1).toString(16)}`;
  const prefixHashLower = input.prefixBlockHash.toLowerCase();
  const prefixTxHashSet = new Set(
    input.prefixTxHashes ? [...input.prefixTxHashes].map((h) => h.toLowerCase()) : [],
  );
  const anvilSem = createSemaphore(4);
  const ANVIL_CHUNK = 6;
  let prefixRevealed = false;

  // Foundry Anvil 1.7.x has two RPC serialization quirks on forked post-Merge
  // mined blocks:
  // 1) eth_simulateV1 with "latest" returns parentHash = 0x00..00.
  // 2) anvil_setPrevRandao populates block.difficulty with prevrandao instead
  //    of post-Merge "0x0", causing ethereumBlockActivityCoverage() to fail
  //    closed and disable incremental sqlPoolPriceActivityScope.
  // Patch ONLY verified local Anvil responses for our materialized prefixBlock
  // so production eth-simulate-v1.ts and ethereum-block-activity.ts stay strict.
  const patchAnvilPrefixResponse = (reqItem: any, resItem: any): void => {
    if (!reqItem || !resItem) return;
    if (reqItem.method === "eth_simulateV1") {
      if (!Array.isArray(resItem.result) || resItem.result.length !== 1) return;
      const b0 = resItem.result[0];
      if (!b0 || typeof b0 !== "object" || b0.parentHash !== ZERO_HASH) return;
      const simNum = typeof b0.number === "string" ? Number(BigInt(b0.number)) : NaN;
      if (simNum === input.prefixBlock + 1) {
        b0.parentHash = prefixHashLower;
      }
      return;
    }
    if (
      (reqItem.method === "eth_getBlockByNumber" || reqItem.method === "eth_getBlockByHash") &&
      resItem.result &&
      typeof resItem.result === "object" &&
      typeof resItem.result.hash === "string" &&
      resItem.result.hash.toLowerCase() === prefixHashLower &&
      resItem.result.difficulty !== "0x0"
    ) {
      resItem.result.difficulty = "0x0";
    }
  };

  const isLatestTag = (tag: unknown): boolean =>
    typeof tag === "string" && (tag.toLowerCase() === "latest" || tag.toLowerCase() === "pending");

  const blockTagTargetsPrefix = (tag: unknown): boolean => {
    if (tag === undefined || tag === null) return true;
    if (typeof tag === "string") {
      const lower = tag.toLowerCase();
      return (
        lower === "latest" ||
        lower === "pending" ||
        lower === prefixHexBare ||
        lower === prefixHashLower ||
        lower === nextHexBare
      );
    }
    if (typeof tag === "object") {
      const obj = tag as Record<string, unknown>;
      if (typeof obj.blockHash === "string") {
        return obj.blockHash.toLowerCase() === prefixHashLower;
      }
      if (typeof obj.blockNumber === "string") {
        return blockTagTargetsPrefix(obj.blockNumber);
      }
    }
    return false;
  };

  const rewriteLatestToAnchor = (item: any): any => {
    if (!item || typeof item !== "object" || !Array.isArray(item.params)) return item;
    const method = typeof item.method === "string" ? item.method : "";
    const params = item.params;
    if (
      (method === "eth_getBlockByNumber" ||
        method === "eth_getBlockReceipts" ||
        method === "eth_getBlockTransactionCountByNumber") &&
      isLatestTag(params[0])
    ) {
      return { ...item, params: [anchorHex, ...params.slice(1)] };
    }
    if (
      (method === "eth_simulateV1" ||
        method === "eth_call" ||
        method === "eth_getBalance" ||
        method === "eth_getCode" ||
        method === "eth_getTransactionCount" ||
        method === "eth_feeHistory") &&
      isLatestTag(params[1])
    ) {
      return { ...item, params: [params[0], anchorHex, ...params.slice(2)] };
    }
    if (method === "eth_getStorageAt" && isLatestTag(params[2])) {
      return { ...item, params: [params[0], params[1], anchorHex, ...params.slice(3)] };
    }
    if (method === "eth_getLogs" && params[0] && typeof params[0] === "object") {
      const filter = params[0] as Record<string, unknown>;
      if (isLatestTag(filter.fromBlock) || isLatestTag(filter.toBlock)) {
        return {
          ...item,
          params: [
            {
              ...filter,
              ...(isLatestTag(filter.fromBlock) ? { fromBlock: anchorHex } : {}),
              ...(isLatestTag(filter.toBlock) ? { toBlock: anchorHex } : {}),
            },
            ...params.slice(1),
          ],
        };
      }
    }
    return item;
  };

  const targetsAnvil = (item: any): boolean => {
    if (!prefixRevealed) return false;
    const method = typeof item?.method === "string" ? item.method : "";
    const params = Array.isArray(item?.params) ? item.params : [];
    if (method === "eth_blockNumber") return true;
    // Inspect ONLY the base block-tag parameter so eth_simulateV1's
    // params[0].blockStateCalls[0].blockOverrides.number (= source + 1)
    // does not misroute historical anchorBlock calls to Anvil.
    if (
      method === "eth_simulateV1" ||
      method === "eth_call" ||
      method === "eth_getBalance" ||
      method === "eth_getCode" ||
      method === "eth_getTransactionCount" ||
      method === "eth_feeHistory"
    ) {
      return blockTagTargetsPrefix(params[1]);
    }
    if (method === "eth_getStorageAt") {
      return blockTagTargetsPrefix(params[2]);
    }
    if (
      method === "eth_getBlockByNumber" ||
      method === "eth_getBlockReceipts" ||
      method === "eth_getBlockTransactionCountByNumber" ||
      method === "eth_getTransactionByBlockNumberAndIndex"
    ) {
      return blockTagTargetsPrefix(params[0]);
    }
    if (
      method === "eth_getBlockByHash" ||
      method === "eth_getBlockTransactionCountByHash" ||
      method === "eth_getTransactionByBlockHashAndIndex"
    ) {
      return typeof params[0] === "string" && params[0].toLowerCase() === prefixHashLower;
    }
    if (method === "eth_getLogs") {
      const filter = params[0];
      if (!filter || typeof filter !== "object") return true;
      if (typeof filter.blockHash === "string") {
        return filter.blockHash.toLowerCase() === prefixHashLower;
      }
      return blockTagTargetsPrefix(filter.toBlock) || blockTagTargetsPrefix(filter.fromBlock);
    }
    if (typeof params[0] === "string" && prefixTxHashSet.has(params[0].toLowerCase())) {
      return true;
    }
    const paramsJson = JSON.stringify(params).toLowerCase();
    return (
      paramsJson.includes(prefixHashLower) ||
      paramsJson.includes('"latest"') ||
      paramsJson.includes('"pending"')
    );
  };

  const forwardAnvil = async (items: readonly any[]): Promise<any[]> => {
    const tasks: Promise<any[]>[] = [];
    for (let i = 0; i < items.length; i += ANVIL_CHUNK) {
      const chunk = items.slice(i, i + ANVIL_CHUNK);
      tasks.push(
        anvilSem(async () => {
          const out = await postJsonRpc(input.anvilRpcUrl, chunk, 180_000);
          const arr = Array.isArray(out) ? out : chunk.map(() => out);
          for (let k = 0; k < chunk.length; k++) {
            patchAnvilPrefixResponse(chunk[k], arr[k]);
          }
          return arr;
        }),
      );
    }
    const parts = await Promise.all(tasks);
    return parts.flat();
  };

  const server = createHttpServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    let parsed: any;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }
    try {
      if (Array.isArray(parsed)) {
        const out = new Array(parsed.length);
        const anvilItems: any[] = [];
        const anvilIdx: number[] = [];
        const upItems: any[] = [];
        const upIdx: number[] = [];
        for (let i = 0; i < parsed.length; i++) {
          const item = parsed[i];
          if (!prefixRevealed && item?.method === "eth_blockNumber") {
            out[i] = { jsonrpc: "2.0", id: item.id ?? null, result: anchorHex };
          } else if (!prefixRevealed) {
            upItems.push(rewriteLatestToAnchor(item));
            upIdx.push(i);
          } else if (targetsAnvil(item)) {
            anvilItems.push(item);
            anvilIdx.push(i);
          } else {
            upItems.push(item);
            upIdx.push(i);
          }
        }
        const [anvilRes, upRes] = await Promise.all([
          anvilItems.length > 0 ? forwardAnvil(anvilItems) : Promise.resolve([]),
          upItems.length > 0 ? postJsonRpc(input.upstreamRpcUrl, upItems, 180_000) : Promise.resolve([]),
        ]);
        for (let j = 0; j < anvilIdx.length; j++) out[anvilIdx[j]!] = anvilRes[j];
        const upArr = Array.isArray(upRes) ? upRes : upIdx.map(() => upRes);
        for (let j = 0; j < upIdx.length; j++) out[upIdx[j]!] = upArr[j];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(out));
      } else if (!prefixRevealed && parsed?.method === "eth_blockNumber") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, result: anchorHex }));
      } else if (!prefixRevealed) {
        const reply = await postJsonRpc(input.upstreamRpcUrl, rewriteLatestToAnchor(parsed), 180_000);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(reply));
      } else {
        const toAnvil = targetsAnvil(parsed);
        const reply = toAnvil
          ? await anvilSem(() => postJsonRpc(input.anvilRpcUrl, parsed, 180_000))
          : await postJsonRpc(input.upstreamRpcUrl, parsed, 180_000);
        if (toAnvil) patchAnvilPrefixResponse(parsed, reply);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(reply));
      }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), input.upstreamRpcUrl);
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: Array.isArray(parsed) ? null : parsed?.id ?? null,
        error: { code: -32000, message: msg },
      }));
    }
  });
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  server.requestTimeout = 300_000;

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(input.port, "127.0.0.1", () => resolveListen());
  });
  return {
    server,
    revealPrefixBlock() {
      prefixRevealed = true;
    },
  };
}

function summarizeReplayEvents(
  eventsPath: string,
  allRecorded: readonly any[],
): {
  readonly bestSimGrossProfitWei: string;
  readonly bestSubmittedNetEvWei: string;
  readonly simPositiveCount: number;
} {
  let bestSim = 0n;
  let simPositiveCount = 0;
  let bestSubmittedNetEv = 0n;

  for (const sub of allRecorded) {
    try {
      const gross = BigInt(sub?.expectedProfitEth ?? sub?.netProfit ?? "0");
      if (gross > 0n) simPositiveCount++;
      if (gross > bestSim) bestSim = gross;
      let net = BigInt(sub?.netEvWei ?? sub?.netProfit ?? "0");
      if (net === 0n && gross > 0n && sub?.gasUsed !== undefined && sub?.maxBaseFeePerGas !== undefined) {
        const gasCost = BigInt(sub.gasUsed) * BigInt(sub.maxBaseFeePerGas);
        const bribe = BigInt(sub?.bribeWei ?? "0");
        const estNet = gross - gasCost - bribe;
        if (estNet > 0n) net = estNet;
      }
      if (net > bestSubmittedNetEv) bestSubmittedNetEv = net;
    } catch {
      // Ignore malformed BigInt fields.
    }
  }

  if (existsSync(eventsPath)) {
    const lines = readFileSync(eventsPath, "utf8").split("\n");
    for (const line of lines) {
      if (!line) continue;
      let ev: any;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        (ev?.type === "pipeline_dropped" && ev?.stage === "submit_gate") ||
        (ev?.type === "simulation_result" && (ev?.success === true || ev?.ok === true))
      ) {
        try {
          const val = BigInt(ev.expected_profit_eth ?? ev.simulated_profit ?? ev.net_profit ?? "0");
          if (val > 0n) {
            simPositiveCount++;
            if (val > bestSim) bestSim = val;
          }
        } catch {
          // Ignore malformed event amounts.
        }
      }
    }
  }

  return {
    bestSimGrossProfitWei: bestSim.toString(),
    bestSubmittedNetEvWei: bestSubmittedNetEv.toString(),
    simPositiveCount,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean" },
      "target-block": { type: "string" },
      "through-block": { type: "string" },
      "prefix-through-index": { type: "string" },
      "prefix-tx-indices": { type: "string" },
      "run-dir": { type: "string" },
      "ready-dir": { type: "string" },
      "seed-state-dir": { type: "string" },
      "refresh-selectors": { type: "string" },
      "max-hops": { type: "string" },
      "window-file": { type: "string" },
      "from-block": { type: "string" },
      "to-block": { type: "string" },
      "strict-cutoff": { type: "boolean" },
      "rpc-file": { type: "string" },
      "botvm-address": { type: "string" },
      "botvm-owner": { type: "string" },
      "botvm-code-override": { type: "string" },
      "profit-mode": { type: "string" },
      "weth-input": { type: "string" },
    },
  });

  if (values.help) {
    console.log(HELP_TEXT);
    return;
  }

  const targetBlock = parseSafeBlock(values["target-block"], "--target-block", 3);
  const prefixThroughIndex =
    values["prefix-through-index"] === undefined
      ? undefined
      : parseSafeBlock(values["prefix-through-index"], "--prefix-through-index", 0);
  const prefixTxIndices = parsePrefixTxIndices(values["prefix-tx-indices"]);
  const isPrefixReplay = prefixThroughIndex !== undefined || prefixTxIndices !== undefined;
  const throughBlock =
    values["through-block"] === undefined
      ? targetBlock
      : parseSafeBlock(values["through-block"], "--through-block", targetBlock);
  if (isPrefixReplay) {
    assert(
      throughBlock === targetBlock,
      "--prefix-through-index / --prefix-tx-indices require single-block replay (--through-block == --target-block)",
    );
  }
  if (prefixThroughIndex !== undefined && prefixTxIndices !== undefined) {
    assert(
      prefixTxIndices[prefixTxIndices.length - 1]! <= prefixThroughIndex,
      `--prefix-tx-indices max index ${prefixTxIndices[prefixTxIndices.length - 1]} exceeds --prefix-through-index ${prefixThroughIndex}`,
    );
  }
  const anchorBlock = isPrefixReplay ? targetBlock - 1 : targetBlock - 2;
  const strictCutoff = values["strict-cutoff"] === true;

  const readySourceModes = [
    values["ready-dir"] !== undefined,
    values["window-file"] !== undefined,
    values["from-block"] !== undefined || values["to-block"] !== undefined,
  ].filter(Boolean).length;
  assert(
    readySourceModes <= 1,
    "Choose at most one Ready source: --ready-dir, --window-file, or --from-block/--to-block",
  );
  if (values["from-block"] !== undefined || values["to-block"] !== undefined) {
    assert(
      values["from-block"] !== undefined && values["to-block"] !== undefined,
      "Supply both --from-block and --to-block together",
    );
  }

  const botvmAddress = values["botvm-address"] ?? process.env.BOTVM_ADDRESS ?? DEFAULT_BOTVM_ADDRESS;
  const botvmOwner = values["botvm-owner"] ?? process.env.BOTVM_OWNER ?? DEFAULT_BOTVM_OWNER;
  assert(ADDR_RE.test(botvmAddress), `Invalid --botvm-address: ${botvmAddress}`);
  assert(ADDR_RE.test(botvmOwner), `Invalid --botvm-owner: ${botvmOwner}`);

  const codeOverride = values["botvm-code-override"] ?? "1";
  assert(
    codeOverride === "0" || codeOverride === "1",
    "--botvm-code-override must be 0 or 1",
  );
  const profitMode = values["profit-mode"] ?? process.env.SEARCHER_BLOCKSCAN_PROFIT_MODE ?? "positive-ev";
  assert(
    profitMode === "positive-ev" || profitMode === "positive-gross-profit",
    "--profit-mode must be positive-ev or positive-gross-profit",
  );
  const wethInput = values["weth-input"] ?? process.env.SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT ?? "0.02";
  assert(/^\d+(?:\.\d{1,18})?$/.test(wethInput), `Invalid --weth-input: ${wethInput}`);

  const upstreamRpcUrl =
    process.env.SEARCHER_LIVE_RPC_URL ??
    process.env.MAINNET_RPC_URL ??
    readRpcUrlFromFile(values["rpc-file"] ?? DEFAULT_RPC_FILE);
  let rpcUrl = upstreamRpcUrl;

  const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const runDir = values["run-dir"]
    ? resolve(values["run-dir"])
    : join(repoRoot, "replay", `${targetBlock}-${runId}`);
  assert(!existsSync(runDir), `Refusing existing replay run directory: ${runDir}`);

  // Strictly isolate mutable data into 3 directories under runDir BEFORE importing searcher modules.
  const readyDir = join(runDir, "ready");
  const logsDir = join(runDir, "logs");
  const stateDir = join(runDir, "state");
  const emptyStaticBindingsDir = join(stateDir, "empty-static-bindings");
  const continuationDir = join(stateDir, "continuation");
  const startupCacheDir = join(stateDir, "startup-cache");
  const programBindingsCacheFile = join(stateDir, "program-bindings.json");

  await mkdir(readyDir, { recursive: true, mode: 0o700 });
  await mkdir(logsDir, { recursive: true, mode: 0o700 });
  await mkdir(emptyStaticBindingsDir, { recursive: true, mode: 0o700 });
  await mkdir(continuationDir, { recursive: true, mode: 0o700 });
  await mkdir(startupCacheDir, { recursive: true, mode: 0o700 });

  const refreshSelectors = parseSelectorCsv(values["refresh-selectors"]);
  const seedStateDir = values["seed-state-dir"] ? resolve(values["seed-state-dir"]) : undefined;
  let seededStateInfo: {
    readonly seededContinuation: boolean;
    readonly effectiveBlock?: number;
    readonly rewoundToBlock?: number;
  } = {
    seededContinuation: false,
  };
  if (seedStateDir !== undefined) {
    seededStateInfo = await seedIsolatedStateDir({
      sourceStateDir: seedStateDir,
      targetStateDir: stateDir,
      targetContinuationDir: continuationDir,
      anchorBlock,
    });
  }
  const maxHopsOverride =
    values["max-hops"] !== undefined ? parseSafeBlock(values["max-hops"], "--max-hops", 2) : undefined;

  // Prevent .env loading and strip all signing keys and production mutable paths.
  process.env.SEARCHER_TEST_DISABLE_DOTENV = "1";
  delete process.env.PRIVATE_KEY;
  delete process.env.OWNER_PRIVATE_KEY;
  delete process.env.SEARCHER_LIVE_SESSION_PATH;
  delete process.env.SEARCHER_LIVE_SESSION_ID;
  delete process.env.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH;
  delete process.env.SEARCHER_SQL_NATIVE_RESUME_REVIEW;
  delete process.env.SEARCHER_SQL_NATIVE_RESUME_REVIEW_SHA256;

  process.env.SEARCHER_LIVE_RPC_URL = rpcUrl;
  process.env.MAINNET_RPC_URL = rpcUrl;
  process.env.SEARCHER_CHAIN_ID = "1";
  process.env.BOTVM_ADDRESS = botvmAddress;
  process.env.BOTVM_OWNER = botvmOwner;

  // Hard dry-run & non-broadcast locks.
  process.env.SEARCHER_DRY_RUN = "1";
  process.env.SEARCHER_SUBMIT = "0";
  process.env.SEARCHER_BLOCKSCAN_SUBMIT = "0";
  process.env.SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE = codeOverride;
  process.env.SEARCHER_ENABLE_BLOCK_SCAN = "1";
  process.env.SEARCHER_ENABLE_BACKRUN = "0";
  process.env.SEARCHER_ENABLE_MEMPOOL = "0";
  process.env.SEARCHER_ENABLE_MEV_SHARE = "0";
  process.env.SEARCHER_ENABLE_HASH_ONLY = "0";

  // Production BlockScan pipeline defaults (preserving caller env overrides if explicitly set).
  process.env.SEARCHER_LIVE_BACKEND ??= "rpc";
  process.env.SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND ??= "typescript";
  process.env.SEARCHER_BLOCKSCAN_ENUMERATION_METHOD ??= "joint-dfs";
  process.env.SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD ??= "eth_simulateV1";
  process.env.SEARCHER_EAGER_STATE_BACKEND ??= "0";
  process.env.SEARCHER_BLOCKSCAN_EAGER_STATE_BACKEND ??= "0";
  process.env.SEARCHER_STARTUP_BATCH_PROBE ??= "1";
  process.env.SEARCHER_STARTUP_BATCH_HOT_ITEMS_PER_CALL ??= "10";
  process.env.SEARCHER_SOLVER_BATCH_PROBE ??= "1";
  process.env.SEARCHER_BLOCKSCAN_SOLVER_PARALLEL_COARSE ??= "0";
  process.env.SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY ??= isPrefixReplay ? "4" : "8";
  process.env.SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY ??= isPrefixReplay ? "6" : "36";
  process.env.SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY ??= isPrefixReplay ? "10" : "44";
  process.env.SEARCHER_BLOCKSCAN_SOLVE_CONCURRENCY ??= "8";
  process.env.SEARCHER_BLOCKSCAN_SOLVER_QUOTE_CONCURRENCY ??= isPrefixReplay ? "16" : "160";
  process.env.SEARCHER_BLOCKSCAN_FINAL_SIM_CONCURRENCY ??= isPrefixReplay ? "4" : "8";
  process.env.SEARCHER_BLOCKSCAN_SINGLE_FUNDING_ENABLED ??= "1";
  process.env.SEARCHER_BLOCKSCAN_ACTIVITY_MODE ??= "logs";
  process.env.SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT = wethInput;
  process.env.SEARCHER_BLOCKSCAN_EFFECTIVE_AMOUNT_CASCADE_ENABLED ??= "0";
  process.env.SEARCHER_BLOCKSCAN_N_MINUS_ONE_FALLBACK ??= "0";
  process.env.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER ??= "1";
  process.env.SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER ??= "1";
  process.env.SEARCHER_EV_GATE ??= "1";
  process.env.SEARCHER_BLOCKSCAN_PROFIT_MODE = profitMode;
  process.env.SEARCHER_BRIBE_GAS_BASIS ??= "measured-gas";
  process.env.SEARCHER_RPC_THROTTLE_RETRIES_AT_ONE ??= "20";
  process.env.SEARCHER_RPC_THROTTLE_MAX_DELAY_MS ??= "8000";
  process.env.SEARCHER_BLOCKSCAN_STARTUP_PREWARM_BUDGET_MS ??= String(90 * 60 * 1000);
  process.env.SEARCHER_REVM_TIMEOUT_MS ??= "180000";
  process.env.SEARCHER_BLOCKSCAN_STARTUP_CATCHUP_SOURCE ??= "rpc";
  process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED = seededStateInfo.seededContinuation
    ? "1"
    : "0";
  if (maxHopsOverride !== undefined) {
    process.env.SEARCHER_BLOCKSCAN_MAX_HOPS = String(maxHopsOverride);
  }

  // Derive adapted selector family activation flags purely from static family code definitions
  // (zero reads from production /opt/mev-cloud/protocol-acceptance).
  const venuesRoot = join(listenerRoot, "src/searcher/venues/selector-native");
  for (const entry of readdirSync(venuesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^selector-[0-9a-f]{8}-family$/.test(entry.name)) continue;
    const hex = entry.name.slice(9, 17);
    const familyDir = join(venuesRoot, entry.name);
    const defPath = join(familyDir, `selector-${hex}.json`);
    if (!existsSync(defPath)) continue;
    const def = JSON.parse(readFileSync(defPath, "utf8")) as Record<string, any>;
    const act = def.activation ?? def.production?.activation;
    const envKey =
      typeof act?.envKey === "string"
        ? act.envKey
        : `SEARCHER_FAMILY_SELECTOR_${hex.toUpperCase()}_ENABLED`;
    if (process.env[envKey] !== undefined) continue;
    if (def.domain === "funding") {
      process.env[envKey] = act?.enabled ? "1" : "0";
    } else {
      const hasEdgeDiscovery = existsSync(join(familyDir, "edge-discovery.json"));
      const programsDir = join(familyDir, "programs");
      const hasProgramFiles =
        existsSync(programsDir) &&
        readdirSync(programsDir).some((name) => name.endsWith(".program.json"));
      process.env[envKey] = hasEdgeDiscovery && (hasProgramFiles || def.domain === "credit") ? "1" : "0";
    }
  }

  let runtimeCommit = process.env.SEARCHER_RUNTIME_COMMIT ?? "";
  if (!/^[0-9a-f]{40}$/i.test(runtimeCommit)) {
    try {
      runtimeCommit = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
    } catch {
      runtimeCommit = "0".repeat(40);
    }
  }
  process.env.SEARCHER_RUNTIME_COMMIT = runtimeCommit;

  // Point every mutable file/cache strictly inside <runDir>/{ready,logs,state}.
  process.env.SEARCHER_PROGRAM_BINDINGS_STATIC_DIR = emptyStaticBindingsDir;
  process.env.SEARCHER_PROGRAM_BINDINGS_CACHE_FILE = programBindingsCacheFile;
  process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE = join(stateDir, "sql-topology-cache.json");
  process.env.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR = continuationDir;
  process.env.SEARCHER_BLOCKSCAN_STARTUP_CACHE_DIR = startupCacheDir;
  process.env.SEARCHER_CREDIT_LIVE_MARKER_PATH = join(stateDir, "credit-live-disabled.marker");
  process.env.SEARCHER_EVENTS_PATH = join(logsDir, "events.jsonl");
  process.env.SEARCHER_BLOCKSCAN_ROUTE_EVENTS_PATH = join(logsDir, "routes.jsonl");
  process.env.SEARCHER_BLOCKSCAN_SOLVER_INPUTS_PATH = join(logsDir, "solver-inputs.jsonl");
  process.env.SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH = join(logsDir, "sim-reverts.jsonl");
  process.env.SEARCHER_LIVE_FIXTURE_DIR = join(logsDir, "live-fixtures");

  // Dynamic imports AFTER process.env isolation is sealed.
  const [
    { ethers },
    { recordAlchemyJsonRpcPayload },
    { PRODUCTION_FAMILY_ACTIVATIONS },
    { assertFamilyActivationEnvironment },
    { liveExecutionSigner },
    { createBundleRouter, DryRunBundleRouter },
    { SubmissionCoordinator },
    { createProfitTokenValuation },
    { TemplatePlanner },
    { initEvents },
    { isRpcQuotaExhaustedError, isRpcThrottleError },
    { SelectorProgramBindingStore, withProgramBindingStore },
    {
      buildSqlReadyPackage,
      ensureSharedReady7200Window,
      getPrimaryParquetStoreBounds,
      importReadyPackageToIsolatedDir,
      loadSharedReady7200Pool,
      SHARED_READY_WINDOW_BLOCKS,
    },
    {
      assembleLiveBlockScanRuntime,
      assertIsolatedRuntimeDirs,
      resolveBlockScanAtomicPolicy,
      serializeBigIntJson,
    },
  ] = await Promise.all([
    import("ethers"),
    import("../shared/state/alchemy-rpc-meter.js"),
    import("./venues/production-family-composition.js"),
    import("./venues/production-families/activation.js"),
    import("./live-signer.js"),
    import("./execution/bundle-router.js"),
    import("./execution/submission-coordinator.js"),
    import("./profit-token-valuation.js"),
    import("./planner/planner.js"),
    import("./events.js"),
    import("./rpc-throttle-guard.js"),
    import("./venues/selector-program-bindings.js"),
    import("./runtime/sql-ready-builder.js"),
    import("./runtime/live-blockscan-runtime.js"),
  ]);

  assertFamilyActivationEnvironment(PRODUCTION_FAMILY_ACTIVATIONS, process.env);
  const dirs = assertIsolatedRuntimeDirs({ readyDir, logsDir, stateDir });
  process.env.SEARCHER_READY_ROOT = dirs.readyDir;
  const strictMaxToBlock = strictCutoff ? anchorBlock : undefined;

  let anvilState: { stop(): void } | undefined;
  let prefixMuxServer: HttpServer | undefined;
  let revealPrefixBlock: (() => void) | undefined;
  let prefixBlockHash: string | undefined;
  let usedSparsePrefixIndices: readonly number[] | null = prefixTxIndices ?? null;

  const serializeRpcTx = async (txObj: any, expectedHash: string): Promise<string> => {
    try {
      const txType = txObj?.type != null ? Number(BigInt(txObj.type)) : undefined;
      if (txObj && txType !== 3 && txType !== 4 && txObj.r && txObj.s) {
        const rebuilt = ethers.Transaction.from({
          type: txType,
          chainId: txObj.chainId != null ? BigInt(txObj.chainId) : 1n,
          nonce: Number(BigInt(txObj.nonce ?? 0)),
          gasLimit: txObj.gas != null ? BigInt(txObj.gas) : 0n,
          gasPrice: txObj.gasPrice != null ? BigInt(txObj.gasPrice) : undefined,
          maxFeePerGas: txObj.maxFeePerGas != null ? BigInt(txObj.maxFeePerGas) : undefined,
          maxPriorityFeePerGas: txObj.maxPriorityFeePerGas != null ? BigInt(txObj.maxPriorityFeePerGas) : undefined,
          to: txObj.to ?? null,
          value: txObj.value != null ? BigInt(txObj.value) : 0n,
          data: txObj.input ?? txObj.data ?? "0x",
          accessList: txObj.accessList ?? undefined,
          signature: {
            r: txObj.r,
            s: txObj.s,
            ...(txObj.yParity != null
              ? { yParity: Number(BigInt(txObj.yParity)) as 0 | 1 }
              : txObj.v != null
                ? { v: Number(BigInt(txObj.v)) }
                : {}),
          },
        });
        if (rebuilt.hash?.toLowerCase() === expectedHash.toLowerCase()) {
          return rebuilt.serialized;
        }
      }
    } catch {
      // Fall back to archive eth_getRawTransactionByHash below.
    }
    const rawResp = await postJsonRpc(upstreamRpcUrl, {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getRawTransactionByHash",
      params: [expectedHash],
    });
    assert(
      typeof rawResp?.result === "string" && rawResp.result.startsWith("0x"),
      `Failed to resolve raw tx bytes for ${expectedHash}`,
    );
    return rawResp.result;
  };

  if (isPrefixReplay) {
    const prefixBlock = targetBlock;
    const prefixBlockTag = `0x${prefixBlock.toString(16)}`;
    const [blockResp, receiptsResp] = await Promise.all([
      postJsonRpc(upstreamRpcUrl, {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getBlockByNumber",
        params: [prefixBlockTag, true],
      }),
      postJsonRpc(upstreamRpcUrl, {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_getBlockReceipts",
        params: [prefixBlockTag],
      }),
    ]);
    const blockTxs = blockResp?.result?.transactions;
    const receiptList = receiptsResp?.result;
    const maxNeededIdx = prefixTxIndices
      ? Math.max(prefixThroughIndex ?? -1, prefixTxIndices[prefixTxIndices.length - 1]!)
      : prefixThroughIndex!;
    assert(
      Array.isArray(blockTxs) &&
        Array.isArray(receiptList) &&
        maxNeededIdx < receiptList.length &&
        maxNeededIdx < blockTxs.length,
      `Block ${prefixBlock} does not contain tx index ${maxNeededIdx}`,
    );

    const anvilPort = await allocateFreeLocalPort();
    const muxPort = await allocateFreeLocalPort();
    const anvilRpcUrl = `http://127.0.0.1:${anvilPort}`;
    const { AnvilStateBackend } = await import("../shared/state/state-backend.js");
    const backend = new AnvilStateBackend(upstreamRpcUrl, anvilRpcUrl, anvilPort);
    anvilState = backend;
    try {
      let queued: string[] = [];
      let prefixModeUsed: "sparse" | "full" | "full-fallback" = prefixTxIndices ? "sparse" : "full";
      if (prefixTxIndices !== undefined) {
        try {
          const sparseTransactions: Array<{ rawTx: string; expectedHash: string }> = [];
          const expectedSparseStatuses: number[] = [];
          for (const idx of prefixTxIndices) {
            const txObj = blockTxs[idx];
            const expectedHash = String(txObj?.hash ?? "").toLowerCase();
            assert(/^0x[0-9a-f]{64}$/.test(expectedHash), `Missing tx hash at ${prefixBlock}#${idx}`);
            const rawTx = await serializeRpcTx(txObj, expectedHash);
            sparseTransactions.push({ rawTx, expectedHash });
            expectedSparseStatuses.push(Number(BigInt(receiptList[idx]?.status ?? "0x0")));
          }
          queued = await backend.queueHistoricalRawTransactions(prefixBlock, sparseTransactions);
          await backend.mineQueuedHistoricalBlock(
            queued,
            `sparse-prefix-${prefixBlock}-${prefixTxIndices.join("_")}`,
            expectedSparseStatuses,
          );
        } catch (sparseErr) {
          if (prefixThroughIndex === undefined) {
            throw sparseErr;
          }
          console.warn(
            `[searcher/replay-live] sparse prefix failed (${redactSecrets(sparseErr instanceof Error ? sparseErr.message : String(sparseErr), upstreamRpcUrl)}); falling back to full 0..${prefixThroughIndex}`,
          );
          const expectedStatusByHash = new Map<string, number>(
            receiptList
              .slice(0, prefixThroughIndex + 1)
              .map((r: any) => [String(r?.transactionHash ?? "").toLowerCase(), Number(BigInt(r?.status ?? "0x0"))]),
          );
          queued = await backend.queueHistoricalBlockPrefix(prefixBlock, prefixThroughIndex);
          await backend.mineQueuedHistoricalBlock(
            queued,
            `prefix-${prefixBlock}-${prefixThroughIndex}`,
            expectedStatusByHash,
          );
          prefixModeUsed = "full-fallback";
          usedSparsePrefixIndices = null;
        }
      } else {
        const expectedStatusByHash = new Map<string, number>(
          receiptList
            .slice(0, prefixThroughIndex! + 1)
            .map((r: any) => [String(r?.transactionHash ?? "").toLowerCase(), Number(BigInt(r?.status ?? "0x0"))]),
        );
        queued = await backend.queueHistoricalBlockPrefix(prefixBlock, prefixThroughIndex!);
        await backend.mineQueuedHistoricalBlock(
          queued,
          `prefix-${prefixBlock}-${prefixThroughIndex}`,
          expectedStatusByHash,
        );
      }

      const minedHeader = await backend.provider.send("eth_getBlockByNumber", [
        prefixBlockTag,
        false,
      ]);
      assert(typeof minedHeader?.hash === "string", `Mined prefix block ${prefixBlock} missing hash`);
      prefixBlockHash = minedHeader.hash.toLowerCase();
      const mux = await startPrefixRpcMux({
        port: muxPort,
        upstreamRpcUrl,
        anvilRpcUrl,
        prefixBlock,
        prefixBlockHash,
        prefixTxHashes: new Set(queued.map((h) => h.toLowerCase())),
      });
      prefixMuxServer = mux.server;
      revealPrefixBlock = mux.revealPrefixBlock;
      rpcUrl = `http://127.0.0.1:${muxPort}`;
      process.env.SEARCHER_LIVE_RPC_URL = rpcUrl;
      process.env.MAINNET_RPC_URL = rpcUrl;
      console.log(
        `[searcher/replay-live] ${JSON.stringify({
          phase: "prefix-materialized",
          prefixBlock,
          prefixMode: prefixModeUsed,
          prefixThroughIndex: prefixThroughIndex ?? null,
          prefixTxIndices: usedSparsePrefixIndices,
          materializedTxCount: queued.length,
          prefixBlockHash,
          anchorBlock,
        })}`,
      );
    } catch (err) {
      prefixMuxServer?.close();
      prefixMuxServer?.closeAllConnections?.();
      anvilState.stop();
      throw new Error(redactSecrets(err instanceof Error ? err.stack ?? err.message : String(err), upstreamRpcUrl));
    }
  }

  try {
    // Stage 1 (SQL Module): Import or reuse/build a shared 7,200-block Ready package inside <runDir>/ready/package.
    const readyRef = values["ready-dir"]
      ? await importReadyPackageToIsolatedDir({
          sourceReadyDir: resolve(values["ready-dir"]),
          targetReadyRoot: dirs.readyDir,
          subDirName: "package",
          strictMaxToBlock,
        })
      : values["window-file"]
        ? await buildSqlReadyPackage({
            window: JSON.parse(readFileSync(resolve(values["window-file"]), "utf8")),
            outReadyRoot: dirs.readyDir,
            subDirName: "package",
            strictMaxToBlock,
          })
        : await (async () => {
            const explicitRange =
              values["from-block"] !== undefined || values["to-block"] !== undefined;
            if (!explicitRange) {
              const lookupBlock = strictCutoff ? anchorBlock : throughBlock;
              const sharedPool = await loadSharedReady7200Pool();
              const candidates = sharedPool.entries.filter((pkg) =>
                strictCutoff
                  ? pkg.toBlock <= anchorBlock
                  : pkg.fromBlock <= lookupBlock && lookupBlock <= pkg.toBlock,
              );
              if (candidates.length > 0) {
                const chosen = candidates[0]!;
                console.log(
                  `[searcher/replay-live] ${JSON.stringify({
                    phase: "shared-7200-pool-hit",
                    lookupBlock,
                    fromBlock: chosen.fromBlock,
                    toBlock: chosen.toBlock,
                    readyDir: chosen.readyDir,
                  })}`,
                );
                return importReadyPackageToIsolatedDir({
                  sourceReadyDir: chosen.readyDir,
                  targetReadyRoot: dirs.readyDir,
                  subDirName: "package",
                  strictMaxToBlock,
                });
              }
              const bounds = await getPrimaryParquetStoreBounds();
              const targetTo = strictCutoff ? anchorBlock : lookupBlock;
              if (targetTo >= bounds.fromBlock && targetTo <= bounds.toBlock) {
                const fromBlock = Math.max(
                  bounds.fromBlock,
                  targetTo - (SHARED_READY_WINDOW_BLOCKS - 1),
                );
                const sharedRef = await ensureSharedReady7200Window({
                  fromBlock,
                  toBlock: targetTo,
                  strictMaxToBlock,
                });
                return importReadyPackageToIsolatedDir({
                  sourceReadyDir: sharedRef.readyDir,
                  targetReadyRoot: dirs.readyDir,
                  subDirName: "package",
                  strictMaxToBlock,
                });
              }
            }
            return buildSqlReadyPackage({
              window: {
                fromBlock:
                  values["from-block"] !== undefined
                    ? parseSafeBlock(values["from-block"], "--from-block", 1)
                    : Math.max(1, targetBlock - (SHARED_READY_WINDOW_BLOCKS - 1)),
                toBlock:
                  values["to-block"] !== undefined
                    ? parseSafeBlock(values["to-block"], "--to-block", 1)
                    : strictCutoff || isPrefixReplay
                      ? anchorBlock
                      : throughBlock,
              },
              outReadyRoot: dirs.readyDir,
              subDirName: "package",
              strictMaxToBlock,
            });
          })();

  process.env.SEARCHER_SQL_LIVE_INPUT_PATH = readyRef.inputPath;
  process.env.SEARCHER_SQL_LIVE_INPUT_SHA256 = readyRef.inputSha256;
  process.env.SEARCHER_DISCOVERY_TO_BLOCK = String(anchorBlock);

  console.log(
    `[searcher/replay-live] ${JSON.stringify({
      phase: "ready-sealed",
      runDir,
      dirs,
      targetBlock,
      throughBlock,
      anchorBlock,
      strictCutoff,
      ready: {
        inputPath: readyRef.inputPath,
        inputSha256: readyRef.inputSha256,
        fromBlock: readyRef.fromBlock,
        toBlock: readyRef.toBlock,
        edgeRows: readyRef.edgeRows,
        fundingOffers: readyRef.fundingOffers,
      },
    })}`,
  );

  // Stage 2 (Live Module): Run warm(N-2) -> sequential stepBlock(N-1 .. M-1) with isolated empty state/.
  const isolatedBindingStore = new SelectorProgramBindingStore({
    loadStaticFiles: false,
    cacheFile: programBindingsCacheFile,
    nativeRoot: emptyStaticBindingsDir,
  });

  await withProgramBindingStore(isolatedBindingStore, async () => {
    const provider = new ethers.JsonRpcProvider(rpcUrl, 1, { staticNetwork: true });
    const origSend = provider._send.bind(provider);
    provider._send = async (payload) => {
      const maxAttempts = 8;
      for (let attempt = 1; ; attempt++) {
        recordAlchemyJsonRpcPayload(payload, rpcUrl);
        try {
          const results = await origSend(payload);
          const throttled = results.find(
            (entry) =>
              "error" in entry &&
              isRpcThrottleError(entry.error) &&
              !isRpcQuotaExhaustedError(entry.error),
          );
          if (!throttled || attempt >= maxAttempts) {
            return results;
          }
          const delayMs = Math.min(8_000, 500 * 2 ** (attempt - 1));
          console.warn(
            `[searcher/replay-live] provider-429-retry attempt=${attempt}/${maxAttempts} delay_ms=${delayMs}`,
          );
          await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
        } catch (err) {
          if (
            attempt >= maxAttempts ||
            !isRpcThrottleError(err) ||
            isRpcQuotaExhaustedError(err)
          ) {
            throw err;
          }
          const delayMs = Math.min(8_000, 500 * 2 ** (attempt - 1));
          console.warn(
            `[searcher/replay-live] provider-429-retry attempt=${attempt}/${maxAttempts} delay_ms=${delayMs}`,
          );
          await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
        }
      }
    };

    const wallet = liveExecutionSigner(process.env, provider);
    assert(wallet instanceof ethers.VoidSigner, "Dry-run replay must use an unsigned VoidSigner");

    const defaultGasUsed = Number(process.env.SEARCHER_BACKRUN_GAS_USED ?? "12000000");
    const atomicPolicy = resolveBlockScanAtomicPolicy(process.env);
    assert(
      atomicPolicy.dryRun && !atomicPolicy.blockScanSubmit,
      "Dry-run replay policy must keep dryRun=true and blockScanSubmit=false",
    );

    const bundleRouter = createBundleRouter({
      dryRun: true,
      enforceDryRunEconomics: true,
      wallet,
      provider,
      botvmAddress: ethers.getAddress(botvmAddress),
      defaultGasUsed,
      bribePaymentMode: atomicPolicy.bribePaymentMode,
    });
    assert(
      bundleRouter instanceof DryRunBundleRouter,
      "Dry-run replay must use DryRunBundleRouter",
    );

    const submissionCoordinator = new SubmissionCoordinator({
      blockscanPreemptMarginBps: Number(process.env.SEARCHER_BLOCKSCAN_PREEMPT_MARGIN_BPS ?? 0),
    });
    const profitTokenValuation = createProfitTokenValuation();
    const sharedPlanner = new TemplatePlanner();
    sharedPlanner.setProfitTokenValuation(profitTokenValuation);

    const eventContext = initEvents(process.env.SEARCHER_EVENTS_PATH);
    const runtimeAbort = new AbortController();
    let shuttingDown = false;
    let fatalReason: unknown = null;

    const requestRuntimeStop = Object.freeze({
      fatal(reason: { readonly kind: string }): void {
        shuttingDown = true;
        fatalReason ??= new Error(`simulation fatal: ${reason.kind}`);
        if (!runtimeAbort.signal.aborted) runtimeAbort.abort(fatalReason);
      },
      installDrain(): void {},
      shutdown(): void {
        shuttingDown = true;
        if (!runtimeAbort.signal.aborted) runtimeAbort.abort(new Error("replay shutdown"));
      },
      fail(error: Error): void {
        shuttingDown = true;
        fatalReason ??= error;
        if (!runtimeAbort.signal.aborted) runtimeAbort.abort(error);
      },
    });

    let runtime: Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>> | undefined;
    try {
      runtime = await assembleLiveBlockScanRuntime({
        env: process.env,
        dirs,
        provider,
        rpcUrl,
        botvmAddress,
        walletAddress: wallet.address,
        defaultGasUsed,
        atomicPolicy,
        profitTokenValuation,
        sharedPlanner,
        bundleRouter,
        submissionCoordinator,
        eventContext,
        runtimeAbort,
        requestRuntimeStop,
        onSimulationFatal: (reason) => requestRuntimeStop.fatal(reason),
        isShuttingDown: () => shuttingDown,
        discoveryAnchorBlock: anchorBlock,
        allowDiscoveryWindowAfterAnchor: !strictCutoff,
        historicalReadOnly: true,
        dryRunRecordOnly: true,
        ...(seededStateInfo.seededContinuation
          ? {
              acceptanceIncrementalResume: {
                changedSelectors: refreshSelectors,
              },
            }
          : {}),
      });

      const warmSummary = await runtime.warm(anchorBlock);
      if (fatalReason) throw fatalReason;
      console.log(`[searcher/replay-live] ${serializeBigIntJson({ phase: "warm-complete", ...warmSummary })}`);

      let canonicalWarmStateDir = stateDir;
      if (isPrefixReplay) {
        canonicalWarmStateDir = join(runDir, "canonical-warm-state");
        await cp(stateDir, canonicalWarmStateDir, { recursive: true });
        revealPrefixBlock?.();
      }

      const stepsLogPath = join(logsDir, "replay-steps.jsonl");
      const allSubmissionsJsonlPath = join(logsDir, "dry-run-submissions.jsonl");
      await writeFile(allSubmissionsJsonlPath, "", { mode: 0o600 });

      const steps = [];
      const stepStart = isPrefixReplay ? targetBlock : targetBlock - 1;
      const stepEnd = isPrefixReplay ? targetBlock : throughBlock - 1;
      for (let sourceBlock = stepStart; sourceBlock <= stepEnd; sourceBlock++) {
        if (fatalReason) throw fatalReason;
        const step = await runtime.stepBlock(sourceBlock);
        steps.push(step);

        await appendFile(stepsLogPath, serializeBigIntJson(step) + "\n", { mode: 0o600 });
        const perTargetFile = join(logsDir, `target-${step.targetBlock}-submissions.json`);
        await writeFile(
          perTargetFile,
          serializeBigIntJson(step.recordedSubmissions, 2) + "\n",
          { mode: 0o600 },
        );
        for (const sub of step.recordedSubmissions) {
          await appendFile(allSubmissionsJsonlPath, serializeBigIntJson(sub) + "\n", {
            mode: 0o600,
          });
        }
        console.log(
          `[searcher/replay-live] ${serializeBigIntJson({
            phase: "step-complete",
            sourceBlock: step.sourceBlock,
            targetBlock: step.targetBlock,
            outcome: step.outcome,
            reason: step.reason,
            wallMs: step.wallMs,
            enumeratedOpportunities: step.enumeratedOpportunities,
            planned: step.planned,
            quotePositive: step.quotePositive,
            recordedCount: step.recordedSubmissions.length,
          })}`,
        );
      }

      const allRecorded = runtime.getRecordedDryRunSubmissions();
      const simMetrics = summarizeReplayEvents(process.env.SEARCHER_EVENTS_PATH!, allRecorded);
      const summary = {
        schema: "live-dryrun-replay-summary/v1",
        runDir,
        dirs,
        canonicalWarmStateDir,
        targetBlock,
        throughBlock,
        prefixThroughIndex: prefixThroughIndex ?? null,
        prefixTxIndices: usedSparsePrefixIndices,
        prefixBlockHash: prefixBlockHash ?? null,
        anchorBlock,
        strictCutoff,
        botvmAddress: ethers.getAddress(botvmAddress),
        botvmOwner: wallet.address,
        profitMode,
        wethInput,
        ready: {
          inputPath: readyRef.inputPath,
          inputSha256: readyRef.inputSha256,
          fromBlock: readyRef.fromBlock,
          toBlock: readyRef.toBlock,
          cutoffHash: readyRef.cutoffHash,
          edgeRows: readyRef.edgeRows,
          fundingOffers: readyRef.fundingOffers,
        },
        warm: warmSummary,
        steps,
        totalRecordedSubmissions: allRecorded.length,
        bestSimGrossProfitWei: simMetrics.bestSimGrossProfitWei,
        bestSubmittedNetEvWei: simMetrics.bestSubmittedNetEvWei,
        simPositiveCount: simMetrics.simPositiveCount,
      };
      const summaryPath = join(logsDir, "replay-summary.json");
      await writeFile(summaryPath, serializeBigIntJson(summary, 2) + "\n", { mode: 0o600 });
      console.log(
        `[searcher/replay-live] ${serializeBigIntJson({
          phase: "finished",
          summaryPath,
          totalSteps: steps.length,
          totalRecordedSubmissions: allRecorded.length,
          bestSimGrossProfitWei: simMetrics.bestSimGrossProfitWei,
          bestSubmittedNetEvWei: simMetrics.bestSubmittedNetEvWei,
        })}`,
      );
    } catch (err) {
      process.exitCode = 1;
      const msg = err instanceof Error ? err.stack ?? err.message : String(err);
      const safeErr = new Error(redactSecrets(redactSecrets(msg, rpcUrl), upstreamRpcUrl));
      console.error(`[searcher/replay-live] fatal: ${safeErr.message}`);
      throw safeErr;
    } finally {
      shuttingDown = true;
      if (!runtimeAbort.signal.aborted) runtimeAbort.abort(new Error("replay finished"));
      const keepAlive = setInterval(() => {}, 60_000);
      try {
        await runtime?.shutdown();
        provider.destroy();
      } finally {
        clearInterval(keepAlive);
      }
    }
  });
  } finally {
    prefixMuxServer?.close();
    prefixMuxServer?.closeAllConnections?.();
    anvilState?.stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[searcher/replay-live] fatal: ${redactSecrets(err instanceof Error ? err.stack ?? err.message : String(err))}`);
    process.exit(1);
  });
}
