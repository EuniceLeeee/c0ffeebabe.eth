import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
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
}): Promise<{ readonly seededContinuation: boolean; readonly rewoundToBlock?: number }> {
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
    return { seededContinuation: true, rewoundToBlock: effectiveBlock };
  }
  return { seededContinuation: true };
}

const HELP_TEXT = [
  "Usage: npm --prefix listener run searcher:replay-live -- --target-block <N> [options]",
  "",
  "Options:",
  "  --target-block <N>          Target block N (>= 3). Warms at N-2 and steps from N-1.",
  "  --through-block <M>         Optional inclusive end target block M >= N (steps N-1 .. M-1).",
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

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean" },
      "target-block": { type: "string" },
      "through-block": { type: "string" },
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
  const throughBlock =
    values["through-block"] === undefined
      ? targetBlock
      : parseSafeBlock(values["through-block"], "--through-block", targetBlock);
  const anchorBlock = targetBlock - 2;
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

  const rpcUrl =
    process.env.SEARCHER_LIVE_RPC_URL ??
    process.env.MAINNET_RPC_URL ??
    readRpcUrlFromFile(values["rpc-file"] ?? DEFAULT_RPC_FILE);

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
  let seededStateInfo: { readonly seededContinuation: boolean; readonly rewoundToBlock?: number } = {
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
  process.env.SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY ??= "8";
  process.env.SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY ??= "36";
  process.env.SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY ??= "44";
  process.env.SEARCHER_BLOCKSCAN_SOLVE_CONCURRENCY ??= "8";
  process.env.SEARCHER_BLOCKSCAN_SOLVER_QUOTE_CONCURRENCY ??= "160";
  process.env.SEARCHER_BLOCKSCAN_FINAL_SIM_CONCURRENCY ??= "8";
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
  process.env.SEARCHER_BLOCKSCAN_STARTUP_CATCHUP_SOURCE = "rpc";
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
      importReadyPackageToIsolatedDir,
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

  // Stage 1 (SQL Module): Import or build the Ready package inside <runDir>/ready/package.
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
      : await buildSqlReadyPackage({
          window: {
            fromBlock:
              values["from-block"] !== undefined
                ? parseSafeBlock(values["from-block"], "--from-block", 1)
                : Math.max(1, targetBlock - DEFAULT_LOOKBACK_BLOCKS),
            toBlock:
              values["to-block"] !== undefined
                ? parseSafeBlock(values["to-block"], "--to-block", 1)
                : strictCutoff
                  ? anchorBlock
                  : throughBlock,
          },
          outReadyRoot: dirs.readyDir,
          subDirName: "package",
          strictMaxToBlock,
        });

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

      const stepsLogPath = join(logsDir, "replay-steps.jsonl");
      const allSubmissionsJsonlPath = join(logsDir, "dry-run-submissions.jsonl");
      await writeFile(allSubmissionsJsonlPath, "", { mode: 0o600 });

      const steps = [];
      for (let sourceBlock = targetBlock - 1; sourceBlock <= throughBlock - 1; sourceBlock++) {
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
      const summary = {
        schema: "live-dryrun-replay-summary/v1",
        runDir,
        dirs,
        targetBlock,
        throughBlock,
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
      };
      const summaryPath = join(logsDir, "replay-summary.json");
      await writeFile(summaryPath, serializeBigIntJson(summary, 2) + "\n", { mode: 0o600 });
      console.log(
        `[searcher/replay-live] ${serializeBigIntJson({
          phase: "finished",
          summaryPath,
          totalSteps: steps.length,
          totalRecordedSubmissions: allRecorded.length,
        })}`,
      );
    } catch (err) {
      process.exitCode = 1;
      const msg = err instanceof Error ? err.stack ?? err.message : String(err);
      const safeErr = new Error(redactSecrets(msg, rpcUrl));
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
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    process.exit(1);
  });
}
