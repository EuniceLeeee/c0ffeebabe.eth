import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { deserialize } from "node:v8";
import {
  assertProtocolAcceptanceLaunchReady,
  DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  discoverAdaptedSelectorFamilies,
  readAcceptanceReceipt,
  resolveAcceptanceLayout,
} from "./protocol-acceptance-guard-core.mjs";

export const PRODUCTION_CHAIN_ID = 1;
export const PRODUCTION_BOTVM_OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
export const PRODUCTION_BOTVM_ADDRESS = "0x9232D606334Fd9B59C8E1735DE4b548cA769c038";
export const PRODUCTION_BOTVM_CODE_HASH =
  "0x12342ef598e11b24eb29be7fa24fb3ed8c45deba6e029a10258f61786519a6a5";
export const PRODUCTION_BOTVM_DEPLOY_TX_HASH =
  "0x66b764aae01c21c5447a7aa75251a95fc3feb2d2fe35f72674b4207e085a9891";
export const PRODUCTION_BOTVM_DEPLOY_BLOCK = 26_584_275;
export const PRODUCTION_BOTVM_RUNTIME_BYTES = 24_171;
export const PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX = "424f54564d563210";

export const PRODUCTION_MAX_WALLET_ETH = "0.2";
export const PRODUCTION_MAX_BLOCKS = 3_000;
export const PRODUCTION_LIVE_CONTINUATION_DIR = "/opt/mev-cloud/manual-live/price-continuation";
export const PRODUCTION_DEFAULT_PROFIT_MODE = "positive-ev";
export const PRODUCTION_DEFAULT_WETH_INPUT = "0.02";
export const PRODUCTION_REFERENCE_WETH_INPUT_WEI = "20000000000000000";
export const PRODUCTION_STARTUP_PREWARM_BUDGET_MS = 90 * 60_000;
export const PRODUCTION_WALL_CLOCK_BUDGET_MS = 12 * 60 * 60_000;
export const PRODUCTION_FORMAL_RUNTIME_BUDGET_MS =
  PRODUCTION_WALL_CLOCK_BUDGET_MS - PRODUCTION_STARTUP_PREWARM_BUDGET_MS;
export const PRODUCTION_IDLE_PROGRESS_BUDGET_MS = 45 * 60_000;

export const PRODUCTION_SQL_RUNTIME_INPUT_FILES = Object.freeze([
  "candidate-instances.ndjson.gz",
  "fixed-edge-manifest.json",
  "funding.json",
  "sql-live-input.json",
]);

/**
 * Single canonical BlockScan & StartupBatchProbe pipeline configuration shared across:
 *   1. Sealed live startup releases (/opt/mev-cloud/manual-live/current/sql-live-policy.mjs)
 *   2. Unified acceptance dry-run supervisor (scripts/unified-acceptance-dryrun.mjs)
 *   3. Historical live / competitor-gap dry-run replay CLI (listener/src/searcher/live-dryrun-replay-cli.ts)
 */
export const PRODUCTION_STARTUP_PIPELINE_SETTINGS = Object.freeze({
  SEARCHER_TEST_DISABLE_DOTENV: "1",
  SEARCHER_BOTVM_RAW_ENTRY: "1",
  SEARCHER_CHAIN_ID: String(PRODUCTION_CHAIN_ID),
  SEARCHER_ENABLE_BLOCK_SCAN: "1",
  SEARCHER_ENABLE_BACKRUN: "0",
  SEARCHER_ENABLE_MEMPOOL: "0",
  SEARCHER_ENABLE_MEV_SHARE: "0",
  SEARCHER_ENABLE_HASH_ONLY: "0",
  SEARCHER_LIVE_BACKEND: "rpc",
  SEARCHER_BLOCKSCAN_RUST_ENABLED: "1",
  SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND: "rust",
  SEARCHER_BLOCKSCAN_ENUMERATION_METHOD: "joint-dfs",
  SEARCHER_BLOCKSCAN_RUST_THREADS: "4",
  SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD: "eth_simulateV1",
  SEARCHER_EAGER_STATE_BACKEND: "0",
  SEARCHER_BLOCKSCAN_EAGER_STATE_BACKEND: "0",
  SEARCHER_STARTUP_BATCH_PROBE: "1",
  SEARCHER_STARTUP_BATCH_HOT_ITEMS_PER_CALL: "14",
  SEARCHER_STARTUP_BATCH_HOT_CALLS_PER_SIM: "1",
  SEARCHER_STARTUP_BATCH_COLD_ITEMS_PER_CALL: "18",
  SEARCHER_STARTUP_BATCH_COLD_CALLS_PER_SIM: "2",
  SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY: "8",
  SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY: "36",
  SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY: "44",
  SEARCHER_BLOCKSCAN_SOLVE_CONCURRENCY: "8",
  SEARCHER_BLOCKSCAN_SOLVER_QUOTE_CONCURRENCY: "160",
  SEARCHER_BLOCKSCAN_FINAL_SIM_CONCURRENCY: "8",
  SEARCHER_SOLVER_BATCH_PROBE: "1",
  SEARCHER_BLOCKSCAN_SOLVER_PARALLEL_COARSE: "0",
  SEARCHER_BLOCKSCAN_ACTIVITY_MODE: "logs",
  SEARCHER_STATE_LATENCY_DIAGNOSTICS: "1",
  SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT: PRODUCTION_DEFAULT_WETH_INPUT,
  SEARCHER_BLOCKSCAN_EFFECTIVE_AMOUNT_CASCADE_ENABLED: "0",
  SEARCHER_BLOCKSCAN_N_MINUS_ONE_FALLBACK: "0",
  SEARCHER_BLOCKSCAN_MAX_CANDIDATES: "128",
  SEARCHER_BLOCKSCAN_SOLVER_TOP_K_AFTER_P: "32",
  SEARCHER_BLOCKSCAN_EARLY_SUBMIT: "1",
  SEARCHER_BLOCKSCAN_REFINE_CANDIDATES: "512",
  SEARCHER_BLOCKSCAN_MAX_PREFIX_DRAWDOWN_BPS: "100",
  SEARCHER_BLOCKSCAN_SINGLE_FUNDING_ENABLED: "1",
  SEARCHER_BLOCKSCAN_MIN_SPREAD_BPS: "10",
  SEARCHER_BLOCKSCAN_ALLOW_REPEATED_POOLS_ENABLED: "0",
  SEARCHER_BLOCKSCAN_ALLOW_REPEATED_TOKENS_ENABLED: "0",
  SEARCHER_BLOCKSCAN_ALLOW_PROTOCOL_REPEATS_ENABLED: "1",
  SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: "1",
  SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER: "1",
  SEARCHER_EV_GATE: "1",
  SEARCHER_BLOCKSCAN_PROFIT_MODE: PRODUCTION_DEFAULT_PROFIT_MODE,
  SEARCHER_BRIBE_BPS: "9900",
  SEARCHER_BRIBE_ALL_ABOVE_GAS: "0",
  SEARCHER_BRIBE_MODE: "coinbase-transfer",
  SEARCHER_BRIBE_GAS_BASIS: "measured-gas",
  SEARCHER_RPC_THROTTLE_RETRIES_AT_ONE: "20",
  SEARCHER_RPC_THROTTLE_MAX_DELAY_MS: "8000",
  SEARCHER_BLOCKSCAN_STARTUP_PREWARM_BUDGET_MS: String(PRODUCTION_STARTUP_PREWARM_BUDGET_MS),
  SEARCHER_BLOCKSCAN_STARTUP_CATCHUP_SOURCE: "rpc",
  SEARCHER_PROTOCOL_ACCEPTANCE_ENFORCEMENT: "enforce",
});

function assertValidPublicEnvRecord(record) {
  for (const [key, value] of Object.entries(record)) {
    assert(typeof value === "string", `env value must be string for ${key}`);
    assert(!/PRIVATE_KEY|RPC_URL|SECRET|PASSWORD/.test(key), `public config cannot include ${key}`);
  }
}

export function buildSealedLiveSettings(overrides = {}) {
  const settings = {
    ...PRODUCTION_STARTUP_PIPELINE_SETTINGS,
    SEARCHER_DRY_RUN: "0",
    SEARCHER_SUBMIT: "1",
    SEARCHER_BLOCKSCAN_SUBMIT: "1",
    SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE: "0",
    MEV_LIVE_MAX_WALLET_ETH: PRODUCTION_MAX_WALLET_ETH,
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: "1",
    ...overrides,
  };
  assertValidPublicEnvRecord(settings);
  return Object.freeze(settings);
}

export function buildSealedLiveRunConfig({
  releaseDir,
  runDir,
  wallet,
  executor,
  discoveryToBlock,
  sqlInputPath,
  sqlInputSha256,
  familyEnv,
  baseSettings = buildSealedLiveSettings(),
  resumePrices = baseSettings.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED ?? "1",
  continuationDir = PRODUCTION_LIVE_CONTINUATION_DIR,
  solverInputsPath = "",
}) {
  assert(
    resumePrices === "0" || resumePrices === "1",
    `invalid resumePrices: ${resumePrices}`,
  );
  const config = {
    ...baseSettings,
    ...familyEnv,
    BOTVM_OWNER: wallet,
    BOTVM_ADDRESS: executor,
    SEARCHER_DISCOVERY_TO_BLOCK: String(discoveryToBlock),
    SEARCHER_READY_ROOT: join(releaseDir, "runtime-input"),
    SEARCHER_SQL_LIVE_INPUT_PATH: sqlInputPath,
    SEARCHER_SQL_LIVE_INPUT_SHA256: sqlInputSha256,
    SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH: join(
      releaseDir,
      "acceptance/protocol-acceptance-receipt.json",
    ),
    SEARCHER_PROGRAM_BINDINGS_STATIC_DIR: join(releaseDir, "acceptance/program-bindings"),
    SEARCHER_PROGRAM_BINDINGS_CACHE_FILE: join(runDir, "program-bindings-cache.json"),
    SEARCHER_SQL_TOPOLOGY_CACHE_FILE: join(runDir, "sql-topology-cache.json"),
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: resumePrices,
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR: continuationDir,
    SEARCHER_BLOCKSCAN_STARTUP_CACHE_DIR: join(runDir, "startup-cache"),
    SEARCHER_REVM_SIM_BIN: join(releaseDir, "runtime/listener/revm-sim/target/release/revm-sim"),
    SEARCHER_EVENTS_PATH: join(runDir, "events.jsonl"),
    SEARCHER_BLOCKSCAN_MID_HISTORY_PATH: "",
    SEARCHER_BLOCKSCAN_ROUTE_EVENTS_PATH: join(runDir, "routes.jsonl"),
    SEARCHER_BLOCKSCAN_SOLVER_INPUTS_PATH: solverInputsPath,
    SEARCHER_BLOCKSCAN_SOLVER_INPUTS_MAX_BYTES: String(10 * 1024 ** 3),
    SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH: join(runDir, "reverts.jsonl"),
    SEARCHER_CREDIT_LIVE_MARKER_PATH: join(runDir, "standing-credit-not-authorized"),
    SEARCHER_LIVE_SESSION_PATH: join(runDir, "permit.json"),
    SEARCHER_LIVE_SESSION_ID: runDir.split("/").pop(),
  };
  assertValidPublicEnvRecord(config);
  return config;
}

export function buildKeylessDryRunBaseSettings({
  botvmAddress = PRODUCTION_BOTVM_ADDRESS,
  botvmOwner = PRODUCTION_BOTVM_OWNER,
  codeOverride = "1",
  profitMode = PRODUCTION_DEFAULT_PROFIT_MODE,
  wethInput = PRODUCTION_DEFAULT_WETH_INPUT,
  resumePrices = "0",
  overrides = {},
} = {}) {
  assert(
    codeOverride === "0" || codeOverride === "1",
    "codeOverride must be '0' or '1'",
  );
  assert(
    profitMode === "positive-ev" || profitMode === "positive-gross-profit",
    `invalid profitMode: ${profitMode}`,
  );
  assert(/^\d+(?:\.\d{1,18})?$/.test(wethInput), `invalid wethInput: ${wethInput}`);
  assert(resumePrices === "0" || resumePrices === "1", `invalid resumePrices: ${resumePrices}`);

  const settings = {
    ...PRODUCTION_STARTUP_PIPELINE_SETTINGS,
    SEARCHER_DRY_RUN: "1",
    SEARCHER_SUBMIT: "0",
    SEARCHER_BLOCKSCAN_SUBMIT: "0",
    SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE: codeOverride,
    BOTVM_ADDRESS: botvmAddress,
    BOTVM_OWNER: botvmOwner,
    SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT: wethInput,
    SEARCHER_BLOCKSCAN_PROFIT_MODE: profitMode,
    ...(profitMode === "positive-gross-profit" ? { SEARCHER_PROFIT_HAIRCUT_BPS: "0" } : {}),
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: resumePrices,
    ...overrides,
  };
  assertValidPublicEnvRecord(settings);
  return Object.freeze(settings);
}

/**
 * Derive family activation flags aligned 1:1 with the sealed startup package:
 * - swap/protocol: enabled iff PASS in protocol-acceptance-receipt.json with matching semanticDigest
 * - credit: disabled ("0") in startup package parity
 * - funding: retains manifest activation default
 * Falls back to adapted manifest activation only when enforceLaunchReady=false and no receipt exists on disk.
 */
export function resolveSealedPackageFamilyActivation({
  venuesRoot,
  acceptanceRoot = DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  receiptPath,
  currentHead,
  enforceLaunchReady = false,
  environment = {},
}) {
  const resolvedVenuesRoot = resolve(venuesRoot);
  const effectiveReceiptPath = receiptPath
    ? resolve(receiptPath)
    : resolveAcceptanceLayout(acceptanceRoot).receiptFile;
  const receipt = existsSync(effectiveReceiptPath)
    ? readAcceptanceReceipt(effectiveReceiptPath)
    : null;
  if (enforceLaunchReady) {
    assert(receipt, `missing protocol acceptance receipt at ${effectiveReceiptPath}`);
  }

  const adaptedFamilies = discoverAdaptedSelectorFamilies(resolvedVenuesRoot, {});
  const adaptedBySelector = new Map(
    adaptedFamilies.map((family) => [family.selector.toLowerCase(), family]),
  );

  const familyEnv = {};
  const activeSelectors = [];

  for (const entry of readdirSync(resolvedVenuesRoot, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory() || !/^selector-[0-9a-f]{8}-family$/.test(entry.name)) continue;
    const hex = entry.name.slice(9, 17);
    const selector = `0x${hex.toLowerCase()}`;
    const familyDir = join(resolvedVenuesRoot, entry.name);
    const defPath = join(familyDir, `selector-${hex}.json`);
    if (!existsSync(defPath)) continue;
    const def = JSON.parse(readFileSync(defPath, "utf8"));
    const act = def.activation ?? def.production?.activation;
    const envKey =
      typeof act?.envKey === "string"
        ? act.envKey
        : `SEARCHER_FAMILY_SELECTOR_${hex.toUpperCase()}_ENABLED`;

    if (!enforceLaunchReady && (environment[envKey] === "0" || environment[envKey] === "1")) {
      familyEnv[envKey] = environment[envKey];
      if (
        environment[envKey] === "1" &&
        (def.domain === "swap" || def.domain === "protocol")
      ) {
        activeSelectors.push(selector);
      }
      continue;
    }

    if (def.domain === "funding") {
      familyEnv[envKey] = act?.enabled ? "1" : "0";
    } else if (def.domain === "credit") {
      familyEnv[envKey] = "0";
    } else if (receipt) {
      const adapted = adaptedBySelector.get(selector);
      const rec = receipt.families?.[selector];
      const pass = Boolean(
        adapted &&
          rec &&
          rec.status === "PASS" &&
          rec.semanticDigest === adapted.semanticDigest,
      );
      familyEnv[envKey] = pass ? "1" : "0";
      if (pass) activeSelectors.push(selector);
    } else {
      const hasEdgeDiscovery = existsSync(join(familyDir, "edge-discovery.json"));
      const programsDir = join(familyDir, "programs");
      const hasProgramFiles =
        existsSync(programsDir) &&
        readdirSync(programsDir).some((name) => name.endsWith(".program.json"));
      const enabled = Boolean(act?.enabled) && hasEdgeDiscovery && hasProgramFiles;
      familyEnv[envKey] = enabled ? "1" : "0";
      if (enabled) activeSelectors.push(selector);
    }
  }

  activeSelectors.sort();
  let readiness = null;
  if (enforceLaunchReady) {
    const verifyHead = currentHead ?? receipt.tableAnchorBlock;
    readiness = assertProtocolAcceptanceLaunchReady({
      venuesRoot: resolvedVenuesRoot,
      receiptPath: effectiveReceiptPath,
      currentHead: verifyHead,
      environment: familyEnv,
      enforcement: "enforce",
    });
    assert(
      readiness.passed &&
        readiness.violations.length === 0 &&
        readiness.activeCount === activeSelectors.length &&
        activeSelectors.length > 0,
      `protocol acceptance launch readiness failed (${readiness.violations.join("; ")})`,
    );
  }

  return Object.freeze({
    activeSelectors: Object.freeze(activeSelectors),
    familyEnv: Object.freeze(familyEnv),
    discoveryToBlock: receipt?.tableAnchorBlock ?? null,
    discoveryHash: receipt?.tableAnchorBlockHash ?? null,
    receipt,
    readiness,
  });
}

export function verifySealedPackageAcceptedFamilies({ releaseDir, activationDoc, currentHead }) {
  const venuesRoot = join(releaseDir, "runtime/listener/src/searcher/venues/selector-native");
  const receiptPath = join(releaseDir, "acceptance/protocol-acceptance-receipt.json");
  const readiness = assertProtocolAcceptanceLaunchReady({
    venuesRoot,
    receiptPath,
    currentHead,
    environment: activationDoc.familyEnv,
    enforcement: "enforce",
  });
  const active = discoverAdaptedSelectorFamilies(venuesRoot, activationDoc.familyEnv).filter(
    (f) => f.enabled,
  );
  assert(active.every((f) => f.domain === "swap" || f.domain === "protocol"));
  assert.deepEqual(
    active.map((f) => f.selector).sort(),
    [...activationDoc.activeSelectors].sort(),
  );
  assert(
    readiness.passed &&
      readiness.activeCount === activationDoc.activeSelectors.length &&
      readiness.activeCount > 0,
  );
  return readiness;
}

/**
 * Apply sealed startup package settings + acceptance PASS family activation onto a replay process environment,
 * preserving caller env overrides for tunable flags while hard-locking dry-run safety invariants and explicit CLI flags.
 */
export function applyReplayStartupEnvFromPackage({
  env = process.env,
  botvmAddress = PRODUCTION_BOTVM_ADDRESS,
  botvmOwner = PRODUCTION_BOTVM_OWNER,
  codeOverride = "1",
  profitMode = PRODUCTION_DEFAULT_PROFIT_MODE,
  wethInput = PRODUCTION_DEFAULT_WETH_INPUT,
  isPrefixReplay = false,
  maxHops,
  venuesRoot,
  acceptanceRoot = env.SEARCHER_PROTOCOL_ACCEPTANCE_ROOT ?? DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
}) {
  const prefixConcurrencyOverrides = isPrefixReplay
    ? {
        SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY: "4",
        SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY: "6",
        SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY: "10",
        SEARCHER_BLOCKSCAN_SOLVER_QUOTE_CONCURRENCY: "16",
        SEARCHER_BLOCKSCAN_FINAL_SIM_CONCURRENCY: "4",
      }
    : {};
  const replayOfflineBudgetDefaults = {
    SEARCHER_BLOCKSCAN_PASS_BUDGET_MS: "120000",
    SEARCHER_BLOCKSCAN_LARGE_GRAPH_PASS_BUDGET_MS: "120000",
    SEARCHER_BLOCKSCAN_STATE_HOT_FAMILY_BUDGET_MS: "30000",
    SEARCHER_REVM_TIMEOUT_MS: "180000",
  };

  const baseSettings = buildKeylessDryRunBaseSettings({
    botvmAddress,
    botvmOwner,
    codeOverride,
    profitMode,
    wethInput,
    overrides: {
      ...prefixConcurrencyOverrides,
      ...replayOfflineBudgetDefaults,
    },
  });

  const hardLockedKeys = new Set([
    "SEARCHER_TEST_DISABLE_DOTENV",
    "SEARCHER_DRY_RUN",
    "SEARCHER_SUBMIT",
    "SEARCHER_BLOCKSCAN_SUBMIT",
    "SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE",
    "SEARCHER_CHAIN_ID",
    "BOTVM_ADDRESS",
    "BOTVM_OWNER",
    "SEARCHER_ENABLE_BLOCK_SCAN",
    "SEARCHER_ENABLE_BACKRUN",
    "SEARCHER_ENABLE_MEMPOOL",
    "SEARCHER_ENABLE_MEV_SHARE",
    "SEARCHER_ENABLE_HASH_ONLY",
    "SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT",
    "SEARCHER_BLOCKSCAN_PROFIT_MODE",
  ]);

  for (const [key, value] of Object.entries(baseSettings)) {
    if (key === "SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED") continue;
    if (hardLockedKeys.has(key)) {
      env[key] = value;
    } else {
      env[key] ??= value;
    }
  }

  if (maxHops !== undefined) {
    env.SEARCHER_BLOCKSCAN_MAX_HOPS = String(maxHops);
  }

  const activation = resolveSealedPackageFamilyActivation({
    venuesRoot,
    acceptanceRoot,
    enforceLaunchReady: false,
    environment: env,
  });
  for (const [key, value] of Object.entries(activation.familyEnv)) {
    env[key] ??= value;
  }
  return activation;
}

export function decodeContinuationEnvelope(filePath, verifyChecksum = false) {
  const bytes = readFileSync(filePath);
  assert(bytes.length > 65 && bytes[64] === 10, `invalid continuation envelope: ${filePath}`);
  if (verifyChecksum) {
    const expected = bytes.subarray(0, 64).toString("utf8");
    const actual = createHash("sha256").update(bytes.subarray(65)).digest("hex");
    assert.equal(actual, expected, `continuation checksum mismatch: ${filePath}`);
  }
  return deserialize(bytes.subarray(65));
}

/**
 * Inspect a live-continuation journal directory against a sealed handoff receipt.
 * Validates current.bin, baseline-*.bin, and the full hash-chained delta-*.bin tip.
 */
export function inspectLiveContinuationJournal(continuationDir, handoffTable) {
  assert(
    handoffTable &&
      typeof handoffTable.price?.identity === "string" &&
      /^[a-f0-9]{64}$/.test(handoffTable.price.identity) &&
      Number.isSafeInteger(handoffTable.raw?.number) &&
      typeof handoffTable.raw?.hash === "string" &&
      /^0x[a-f0-9]{64}$/i.test(handoffTable.raw.hash),
    "valid handoffTable required to inspect continuation journal",
  );
  const currentPath = join(continuationDir, "current.bin");
  if (!existsSync(continuationDir) || !existsSync(currentPath)) {
    return { status: "needs-seed", tip: handoffTable.price, headSequence: 0 };
  }
  const cur = decodeContinuationEnvelope(currentPath, true);
  assert.equal(cur?.version, 2, "invalid current.bin envelope version");
  if (cur.pointer === null) {
    return { status: "needs-seed", tip: handoffTable.price, headSequence: 0 };
  }
  const ptr = cur.pointer;
  assert(
    ptr.version === 2 && ptr.identity === handoffTable.price.identity,
    "continuation journal identity mismatch",
  );
  const baselineFile = ptr.baseline?.file;
  assert(
    typeof baselineFile === "string" && /^[a-zA-Z0-9.-]+$/.test(baselineFile),
    "invalid continuation baseline filename",
  );
  const baselinePath = join(continuationDir, baselineFile);
  assert(existsSync(baselinePath), `missing continuation baseline: ${baselineFile}`);
  const baselineBytes = readFileSync(baselinePath);
  assert(
    baselineBytes.length > 65 &&
      baselineBytes[64] === 10 &&
      baselineBytes.subarray(0, 64).toString("utf8") === ptr.baseline.digest,
    `continuation baseline digest mismatch: ${baselineFile}`,
  );
  const baseline = decodeContinuationEnvelope(baselinePath, true);
  assert(
    baseline?.version === 1 && baseline.identity === handoffTable.price.identity,
    "continuation baseline identity mismatch",
  );
  assert.equal(
    baseline.pricing?.raw?.sourceBlock,
    handoffTable.raw.number,
    "continuation baseline raw sourceBlock mismatch",
  );
  assert.equal(
    baseline.pricing?.raw?.sourceBlockHash?.toLowerCase(),
    handoffTable.raw.hash.toLowerCase(),
    "continuation baseline raw sourceBlockHash mismatch",
  );

  const expectedBaselineDigest = createHash("sha256")
    .update(JSON.stringify(ptr.baseline))
    .digest("hex");
  let tipDeltaSource = null;
  let head = ptr.head;
  let expectedSequence = head?.sequence ?? null;
  while (head) {
    assert(
      Number.isSafeInteger(head.sequence) &&
        head.sequence > 0 &&
        head.sequence === expectedSequence,
      "invalid continuation delta sequence",
    );
    assert(
      typeof head.file === "string" && /^[a-zA-Z0-9.-]+$/.test(head.file),
      "invalid continuation delta filename",
    );
    const deltaPath = join(continuationDir, head.file);
    assert(existsSync(deltaPath), `missing continuation delta: ${head.file}`);
    const deltaBytes = readFileSync(deltaPath);
    assert(
      deltaBytes.length > 65 &&
        deltaBytes[64] === 10 &&
        deltaBytes.subarray(0, 64).toString("utf8") === head.digest,
      `continuation delta digest mismatch: ${head.file}`,
    );
    const rec = decodeContinuationEnvelope(deltaPath, true);
    assert(
      rec?.version === 2 &&
        rec.identity === handoffTable.price.identity &&
        rec.sequence === head.sequence &&
        rec.baseline === expectedBaselineDigest,
      `corrupt continuation delta record: ${head.file}`,
    );
    if (tipDeltaSource === null) {
      tipDeltaSource = rec.delta?.source ?? null;
    }
    if (head.sequence === 1) {
      assert.equal(rec.previous, null, `sequence 1 delta must have null previous: ${head.file}`);
      break;
    }
    assert(
      rec.previous && rec.previous.sequence === head.sequence - 1,
      `broken delta previous chain at sequence ${head.sequence}`,
    );
    expectedSequence = head.sequence - 1;
    head = rec.previous;
  }

  const tip =
    ptr.head === null
      ? {
          number: baseline.pricing?.pricing?.sourceBlock,
          hash: baseline.pricing?.pricing?.sourceBlockHash?.toLowerCase(),
          generation: baseline.pricing?.pricing?.generation,
        }
      : {
          number: tipDeltaSource?.number,
          hash: tipDeltaSource?.hash?.toLowerCase(),
          generation: tipDeltaSource?.generation,
        };
  assert(
    Number.isSafeInteger(tip.number) &&
      tip.number >= handoffTable.raw.number &&
      typeof tip.hash === "string" &&
      /^0x[a-f0-9]{64}$/.test(tip.hash) &&
      Number.isSafeInteger(tip.generation) &&
      tip.generation >= 1,
    "invalid continuation journal tip",
  );
  return { status: "ready", tip, headSequence: ptr.head?.sequence ?? 0 };
}

export function resolveContinuationPinnedDiscoveryToBlock(continuationDir) {
  const currentPath = join(continuationDir, "current.bin");
  if (!existsSync(currentPath)) return null;
  const current = decodeContinuationEnvelope(currentPath);
  const baselineFile = current?.pointer?.baseline?.file;
  if (
    typeof baselineFile !== "string" ||
    !/^baseline-[A-Za-z0-9._-]+\.bin$/.test(baselineFile)
  ) {
    return null;
  }
  const baselinePath = join(continuationDir, baselineFile);
  if (!existsSync(baselinePath)) return null;
  const baseline = decodeContinuationEnvelope(baselinePath);
  const graphId = baseline?.pricing?.raw?.graph?.id;
  const match =
    typeof graphId === "string" ? graphId.match(/^blockscan:sql-edges:(\d+):/) : null;
  if (!match) return null;
  const block = Number(match[1]);
  return Number.isSafeInteger(block) && block > 0 ? block : null;
}

function readJsonSafe(file) {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

function writeJsonAtomic(file, value, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode });
  renameSync(tmp, file);
}

export function seedBindingsCacheFromContinuation(continuationDir, destBindingsCache) {
  const currentPath = join(continuationDir, "current.bin");
  if (!existsSync(currentPath)) return;
  const current = decodeContinuationEnvelope(currentPath);
  const pointer = current?.pointer;
  if (!pointer?.baseline?.file) return;
  const baselinePath = join(continuationDir, pointer.baseline.file);
  if (!existsSync(baselinePath)) return;

  const merged = new Map();
  if (existsSync(destBindingsCache)) {
    const prior = readJsonSafe(destBindingsCache);
    if (
      prior?.format === "selector-program-bindings-cache/v1" &&
      prior.bindings &&
      typeof prior.bindings === "object"
    ) {
      for (const [k, v] of Object.entries(prior.bindings)) {
        if (v && typeof v.programKey === "string") merged.set(k, v);
      }
    }
  }

  const recordRow = (edgeId, row) => {
    const v = row?.executionVerification?.variantId;
    if (
      typeof edgeId === "string" &&
      typeof v === "string" &&
      v.startsWith("sql-source-template:v1:")
    ) {
      const programKey = `parameters:${v.slice("sql-source-template:v1:".length)}`;
      const prev = merged.get(edgeId);
      if (!prev || prev.programKey !== programKey) {
        merged.set(
          edgeId,
          prev?.programId !== undefined
            ? { programKey, programId: prev.programId }
            : { programKey },
        );
      }
    }
  };

  const baseline = decodeContinuationEnvelope(baselinePath);
  const baseRows = baseline?.pricing?.pricing?.effectiveMids?.rows;
  if (baseRows && typeof baseRows[Symbol.iterator] === "function") {
    for (const [edgeId, row] of baseRows) recordRow(edgeId, row);
  }

  const chain = [];
  let head = pointer.head;
  while (head && typeof head.file === "string") {
    const deltaPath = join(continuationDir, head.file);
    if (!existsSync(deltaPath)) break;
    const rec = decodeContinuationEnvelope(deltaPath);
    chain.push(rec);
    head = rec?.previous ?? null;
  }
  for (const rec of chain.reverse()) {
    for (const item of rec?.delta?.effective?.updates ?? []) {
      if (Array.isArray(item) && item.length >= 2) recordRow(item[0], item[1]);
    }
  }

  if (merged.size > 0) {
    const sorted = Object.fromEntries(
      [...merged.entries()].sort(([a], [b]) => a.localeCompare(b)),
    );
    writeJsonAtomic(destBindingsCache, {
      format: "selector-program-bindings-cache/v1",
      bindings: sorted,
    });
  }
}

export function seedBindingsCacheFromPriorRunCaches(
  runsDir,
  destBindingsCache,
  runDirPrefix = "dryrun-",
) {
  let entries;
  try {
    entries = readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return;
  }
  const priorRunDirs = entries
    .filter((e) => e.isDirectory() && e.name.startsWith(runDirPrefix))
    .map((e) => e.name)
    .sort();
  if (priorRunDirs.length === 0) return;

  const merged = new Map();
  if (existsSync(destBindingsCache)) {
    const base = readJsonSafe(destBindingsCache);
    if (
      base?.format === "selector-program-bindings-cache/v1" &&
      base.bindings &&
      typeof base.bindings === "object"
    ) {
      for (const [k, v] of Object.entries(base.bindings)) {
        if (v && typeof v.programKey === "string") merged.set(k, v);
      }
    }
  }

  let added = false;
  for (const name of priorRunDirs.slice(-6)) {
    const candidatePath = join(runsDir, name, "program-bindings-cache.json");
    if (candidatePath === destBindingsCache || !existsSync(candidatePath)) continue;
    const doc = readJsonSafe(candidatePath);
    if (
      doc?.format === "selector-program-bindings-cache/v1" &&
      doc.bindings &&
      typeof doc.bindings === "object"
    ) {
      for (const [k, v] of Object.entries(doc.bindings)) {
        if (v && typeof v.programKey === "string") {
          merged.set(k, v);
          added = true;
        }
      }
    }
  }

  if (added && merged.size > 0) {
    const sorted = Object.fromEntries(
      [...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    writeJsonAtomic(destBindingsCache, {
      format: "selector-program-bindings-cache/v1",
      bindings: sorted,
    });
  }
}

/**
 * Seed static program-bindings directory, program-bindings cache, and SQL topology cache
 * from the canonical acceptance layout (plus optional prior runs & continuation journal).
 */
export function seedStartupPackageBindingsAndCaches({
  acceptanceRoot = DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  acceptanceInputs,
  targetStaticBindingsDir,
  destBindingsCache,
  destTopologyCache,
  continuationDir,
  priorRunsDir,
}) {
  const layout = acceptanceInputs?.layout ?? resolveAcceptanceLayout(acceptanceRoot);
  const srcStaticDir = acceptanceInputs?.programBindingsDir ?? layout.programBindingsDir;
  const srcBindingsCache =
    acceptanceInputs?.programBindingsCacheFile ?? layout.programBindingsCacheFile;
  const srcTopologyCache = join(layout.pricesDir, "live-state", "sql-topology-cache.json");

  if (targetStaticBindingsDir && existsSync(srcStaticDir) && lstatSync(srcStaticDir).isDirectory()) {
    mkdirSync(targetStaticBindingsDir, { recursive: true, mode: 0o700 });
    cpSync(srcStaticDir, targetStaticBindingsDir, { recursive: true });
  }
  if (destBindingsCache && srcBindingsCache && existsSync(srcBindingsCache) && lstatSync(srcBindingsCache).isFile()) {
    mkdirSync(dirname(destBindingsCache), { recursive: true, mode: 0o700 });
    copyFileSync(srcBindingsCache, destBindingsCache);
  }
  if (destTopologyCache && existsSync(srcTopologyCache) && lstatSync(srcTopologyCache).isFile()) {
    mkdirSync(dirname(destTopologyCache), { recursive: true, mode: 0o700 });
    writeFileSync(destTopologyCache, readFileSync(srcTopologyCache), { mode: 0o600 });
  }
  if (priorRunsDir && destBindingsCache) {
    seedBindingsCacheFromPriorRunCaches(priorRunsDir, destBindingsCache);
  }
  if (continuationDir && destBindingsCache) {
    seedBindingsCacheFromContinuation(continuationDir, destBindingsCache);
  }
  return Object.freeze({ destBindingsCache: destBindingsCache ?? null });
}
