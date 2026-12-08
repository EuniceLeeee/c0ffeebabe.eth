#!/usr/bin/env node
// Acceptance-driven keyless Dry-Run supervisor & packaging entrypoint.
// Dynamically derives active conversion families, SQL input pins, and verified
// program bindings from /opt/mev-cloud/protocol-acceptance with zero hardcoded selectors.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deserialize } from 'node:v8';
import {
  DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  resolveUnifiedAcceptanceRuntimeInputs,
} from './protocol-acceptance-guard.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '..');
export const DEFAULT_ACCEPTANCE_ROOT = DEFAULT_PROTOCOL_ACCEPTANCE_ROOT;
export const DEFAULT_VENUES_ROOT = join(REPO_ROOT, 'listener/src/searcher/venues/selector-native');
export const DEFAULT_RPC_FILE = '/home/eunice/ds-rpc.json';
export const DEFAULT_RUNS_DIR = join(REPO_ROOT, 'logs/unified-dryrun-runs');
export const DEFAULT_NODE_BIN = '/opt/mev-cloud/node-v26.0.0-linux-x64/bin/node';
export const DEFAULT_BOTVM_ADDRESS = '0x9232D606334Fd9B59C8E1735DE4b548cA769c038';
export const DEFAULT_BOTVM_OWNER = '0xb8578B6de173C8554FF0390dB5a7effA567DDA3c';

const MIN_DISK_BYTES = 4 * 1024 ** 3;
const STARTUP_PREWARM_BUDGET_MS = 90 * 60 * 1000;

function writeJsonAtomic(file, value, mode = 0o600) {
  const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode });
  renameSync(tmp, file);
}

function readJsonSafe(file) {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
}

function existingParentDir(targetPath) {
  let current = resolve(targetPath);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

export function scrubText(line, rpcUrl = '') {
  let out = String(line);
  if (rpcUrl) out = out.replaceAll(rpcUrl, '[RPC_REDACTED]');
  return out
    .replace(/https?:\/\/[^\s"'<>]+/g, '[URL_REDACTED]')
    .replace(/wss?:\/\/[^\s"'<>]+/g, '[WS_REDACTED]');
}

export function readRpcUrlSafe(rpcFile) {
  assert(typeof rpcFile === 'string' && isAbsolute(rpcFile), 'absolute --rpc-file required');
  const st = lstatSync(rpcFile);
  assert(st.isFile() && !st.isSymbolicLink(), `RPC file must be a regular file: ${rpcFile}`);
  const parsed = JSON.parse(readFileSync(rpcFile, 'utf8'));
  const url = parsed?.MAINNET_RPC_URL ?? parsed?.rpcUrl ?? parsed?.url;
  assert(typeof url === 'string' && /^https?:\/\/.+/.test(url), `missing valid HTTP(S) RPC URL in ${rpcFile}`);
  return url;
}

export function parseCliArgs(args) {
  let mode = 'check';
  let modeCount = 0;
  let blocks = 300;
  let acceptanceRoot = DEFAULT_ACCEPTANCE_ROOT;
  let venuesRoot = DEFAULT_VENUES_ROOT;
  let rpcFile = DEFAULT_RPC_FILE;
  let runsDir = DEFAULT_RUNS_DIR;
  let resumePrices = '0';
  let profitMode = 'positive-ev';
  let wethInput = '0.02';

  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    assert(!seen.has(key), `duplicate option: ${key}`);
    seen.add(key);
    if (['--check', '--start', '--status', '--stop'].includes(key)) {
      modeCount++;
      assert(modeCount <= 1, 'specify at most one mode (--check, --start, --status, --stop)');
      mode = key.slice(2);
    } else if (key === '--blocks') {
      const val = args[++i];
      assert(/^[1-9][0-9]*$/.test(val ?? ''), 'invalid --blocks value');
      blocks = Number(val);
    } else if (key === '--acceptance-root') {
      acceptanceRoot = resolve(args[++i] ?? '');
    } else if (key === '--venues-root') {
      venuesRoot = resolve(args[++i] ?? '');
    } else if (key === '--rpc-file') {
      rpcFile = resolve(args[++i] ?? '');
    } else if (key === '--runs-dir') {
      runsDir = resolve(args[++i] ?? '');
    } else if (key === '--resume-prices') {
      resumePrices = args[++i];
      assert(resumePrices === '0' || resumePrices === '1', '--resume-prices must be 0 or 1');
    } else if (key === '--profit-mode') {
      profitMode = args[++i];
      assert(profitMode === 'positive-ev' || profitMode === 'positive-gross-profit', 'invalid --profit-mode');
    } else if (key === '--weth-input') {
      wethInput = args[++i];
      assert(typeof wethInput === 'string' && /^\d+(?:\.\d{1,18})?$/.test(wethInput), 'invalid --weth-input');
    } else {
      throw new Error(`unknown option: ${key}`);
    }
  }
  assert(Number.isSafeInteger(blocks) && blocks >= 1 && blocks <= 2500, '--blocks must be in 1..2500');
  return Object.freeze({
    mode,
    blocks,
    acceptanceRoot,
    venuesRoot,
    rpcFile,
    runsDir,
    resumePrices,
    profitMode,
    wethInput,
  });
}

export function assertNoRunningSearcherMain(procDir = '/proc', ignorePids = new Set([process.pid])) {
  for (const entry of readdirSync(procDir)) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (ignorePids.has(pid)) continue;
    try {
      const comm = readFileSync(join(procDir, entry, 'comm'), 'utf8').trim();
      if (!/^(?:node(?:js)?|tsx|npm(?:\s.*)?)$/.test(comm)) continue;
      const args = readFileSync(join(procDir, entry, 'cmdline'), 'utf8').split('\0');
      const isMain =
        args.some((a) => /(?:^|\/)(?:src|dist)\/searcher\/(?:main|index)\.(?:ts|js|mjs|cjs)$/.test(a)) ||
        args.some((a) => a === 'searcher:live' || a === 'npm run searcher:live');
      assert(!isMain, `another searcher main process is already running (pid=${pid})`);
    } catch (err) {
      if (err && typeof err === 'object' && (err.code === 'ENOENT' || err.code === 'ESRCH')) continue;
      throw err;
    }
  }
}

async function rpcJson(rpcUrl, method, params = []) {
  const resp = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  assert(resp.ok, `${method} HTTP ${resp.status}`);
  const body = await resp.json();
  assert(body?.error === undefined, `${method} JSON-RPC error: ${body?.error?.code ?? 'unknown'}`);
  return body?.result;
}

export async function fetchChainHead(rpcUrl) {
  const chainHex = await rpcJson(rpcUrl, 'eth_chainId', []);
  assert(typeof chainHex === 'string' && /^0x[0-9a-f]+$/i.test(chainHex), 'invalid eth_chainId');
  assert.equal(BigInt(chainHex), 1n, 'Ethereum mainnet (chainId=1) required');
  const headHex = await rpcJson(rpcUrl, 'eth_blockNumber', []);
  assert(typeof headHex === 'string' && /^0x[0-9a-f]+$/i.test(headHex), 'invalid eth_blockNumber');
  const head = Number(BigInt(headHex));
  assert(Number.isSafeInteger(head) && head > 0, `invalid chain head ${head}`);
  return head;
}

function decodeContinuationFile(filePath) {
  const bytes = readFileSync(filePath);
  assert(bytes.length > 65 && bytes[64] === 10, `invalid continuation envelope: ${filePath}`);
  return deserialize(bytes.subarray(65));
}

function resolveDiscoveryToBlockEnv({ acceptanceInputs, continuationDir, resumePrices }) {
  if (resumePrices === '1') {
    const currentPath = join(continuationDir, 'current.bin');
    if (existsSync(currentPath)) {
      const current = decodeContinuationFile(currentPath);
      const baselineFile = current?.pointer?.baseline?.file;
      if (typeof baselineFile === 'string' && /^baseline-[A-Za-z0-9._-]+\.bin$/.test(baselineFile)) {
        const baselinePath = join(continuationDir, baselineFile);
        if (existsSync(baselinePath)) {
          const baseline = decodeContinuationFile(baselinePath);
          const graphId = baseline?.pricing?.raw?.graph?.id;
          const match = typeof graphId === 'string' ? graphId.match(/^blockscan:sql-edges:(\d+):/) : null;
          if (match) {
            return { SEARCHER_DISCOVERY_TO_BLOCK: match[1] };
          }
        }
      }
    }
  }
  const sqlInput = acceptanceInputs?.sqlInputPath ? readJsonSafe(acceptanceInputs.sqlInputPath) : null;
  const swapsToBlock = Number.isSafeInteger(sqlInput?.swaps?.toBlock) ? sqlInput.swaps.toBlock : 0;
  const anchorBlock = Number.isSafeInteger(acceptanceInputs?.tableAnchorBlock) ? acceptanceInputs.tableAnchorBlock : 0;
  const pinned = Math.max(swapsToBlock, anchorBlock);
  return pinned > 0 ? { SEARCHER_DISCOVERY_TO_BLOCK: String(pinned) } : {};
}

export function buildDryRunEnvironment({
  acceptanceInputs,
  runDir,
  runsDir,
  resumePrices = '0',
  profitMode = 'positive-ev',
  wethInput = '0.02',
  runtimeCommit = '',
}) {
  assert(acceptanceInputs && acceptanceInputs.familyEnv, 'acceptanceInputs required');
  assert(isAbsolute(runDir) && isAbsolute(runsDir), 'absolute runDir and runsDir required');
  assert(resumePrices === '0' || resumePrices === '1', 'invalid resumePrices');
  assert(profitMode === 'positive-ev' || profitMode === 'positive-gross-profit', 'invalid profitMode');
  assert(/^\d+(?:\.\d{1,18})?$/.test(wethInput), 'invalid wethInput');

  const config = {
    ...acceptanceInputs.familyEnv,
    SEARCHER_TEST_DISABLE_DOTENV: '1',
    // Strictly keyless dry-run; submission & broadcast disabled.
    SEARCHER_DRY_RUN: '1',
    SEARCHER_SUBMIT: '0',
    SEARCHER_BLOCKSCAN_SUBMIT: '0',
    SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE: '1',
    SEARCHER_BOTVM_RAW_ENTRY: '1',
    SEARCHER_CHAIN_ID: '1',
    BOTVM_ADDRESS: DEFAULT_BOTVM_ADDRESS,
    BOTVM_OWNER: DEFAULT_BOTVM_OWNER,

    // Unified protocol acceptance artifacts
    SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH: acceptanceInputs.receiptPath,
    // Dry-run never gates on acceptance results (advisory); live stays enforced.
    SEARCHER_PROTOCOL_ACCEPTANCE_ENFORCEMENT: acceptanceInputs.enforcement ?? 'enforce',
    SEARCHER_SQL_LIVE_INPUT_PATH: acceptanceInputs.sqlInputPath,
    SEARCHER_SQL_LIVE_INPUT_SHA256: acceptanceInputs.sqlInputSha256,
    SEARCHER_PROGRAM_BINDINGS_STATIC_DIR: acceptanceInputs.programBindingsDir,
    SEARCHER_PROGRAM_BINDINGS_CACHE_FILE: join(runDir, 'program-bindings-cache.json'),

    // Native Rust multi-threaded joint-dfs + Phase A/B/C optimizations
    SEARCHER_LIVE_BACKEND: 'rpc',
    SEARCHER_BLOCKSCAN_RUST_ENABLED: '1',
    SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND: 'rust',
    SEARCHER_BLOCKSCAN_ENUMERATION_METHOD: 'joint-dfs',
    SEARCHER_BLOCKSCAN_RUST_THREADS: '4',
    SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD: 'eth_simulateV1',
    SEARCHER_EAGER_STATE_BACKEND: '0',
    SEARCHER_BLOCKSCAN_EAGER_STATE_BACKEND: '0',
    SEARCHER_STARTUP_BATCH_PROBE: '1',
    SEARCHER_STARTUP_BATCH_HOT_ITEMS_PER_CALL: '14',
    SEARCHER_STARTUP_BATCH_HOT_CALLS_PER_SIM: '1',
    SEARCHER_STARTUP_BATCH_COLD_ITEMS_PER_CALL: '18',
    SEARCHER_STARTUP_BATCH_COLD_CALLS_PER_SIM: '2',
    SEARCHER_SQL_TOPOLOGY_CACHE_FILE: join(runsDir, 'price-continuation', 'topology-fold-cache.json'),
    SEARCHER_SOLVER_BATCH_PROBE: '1',
    SEARCHER_BLOCKSCAN_SOLVER_PARALLEL_COARSE: '0',
    SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY: '8',
    SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY: '36',
    SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY: '44',
    SEARCHER_BLOCKSCAN_SOLVE_CONCURRENCY: '8',
    SEARCHER_BLOCKSCAN_SOLVER_QUOTE_CONCURRENCY: '160',
    SEARCHER_BLOCKSCAN_FINAL_SIM_CONCURRENCY: '8',

    // Prior live baseline parameters
    SEARCHER_ENABLE_BLOCK_SCAN: '1',
    SEARCHER_ENABLE_BACKRUN: '0',
    SEARCHER_ENABLE_MEMPOOL: '0',
    SEARCHER_ENABLE_MEV_SHARE: '0',
    SEARCHER_ENABLE_HASH_ONLY: '0',
    SEARCHER_BLOCKSCAN_ACTIVITY_MODE: 'logs',
    SEARCHER_STATE_LATENCY_DIAGNOSTICS: '1',
    SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT: wethInput,
    SEARCHER_BLOCKSCAN_EFFECTIVE_AMOUNT_CASCADE_ENABLED: '0',
    SEARCHER_BLOCKSCAN_N_MINUS_ONE_FALLBACK: '0',
    SEARCHER_BLOCKSCAN_MAX_CANDIDATES: '128',
    SEARCHER_BLOCKSCAN_SOLVER_TOP_K_AFTER_P: '32',
    SEARCHER_BLOCKSCAN_EARLY_SUBMIT: '1',
    SEARCHER_BLOCKSCAN_REFINE_CANDIDATES: '512',
    SEARCHER_BLOCKSCAN_SINGLE_FUNDING_ENABLED: '1',
    SEARCHER_BLOCKSCAN_MIN_SPREAD_BPS: '10',
    SEARCHER_BLOCKSCAN_ALLOW_REPEATED_POOLS_ENABLED: '0',
    SEARCHER_BLOCKSCAN_ALLOW_REPEATED_TOKENS_ENABLED: '0',
    SEARCHER_BLOCKSCAN_ALLOW_PROTOCOL_REPEATS_ENABLED: '1',
    SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: '1',
    SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER: '1',
    SEARCHER_EV_GATE: '1',
    SEARCHER_BLOCKSCAN_PROFIT_MODE: profitMode,
    ...(profitMode === 'positive-gross-profit' ? { SEARCHER_PROFIT_HAIRCUT_BPS: '0' } : {}),
    SEARCHER_BRIBE_BPS: '9900',
    SEARCHER_BRIBE_ALL_ABOVE_GAS: '0',
    SEARCHER_BRIBE_MODE: 'coinbase-transfer',
    SEARCHER_BRIBE_GAS_BASIS: 'measured-gas',
    SEARCHER_RPC_THROTTLE_RETRIES_AT_ONE: '20',
    SEARCHER_RPC_THROTTLE_MAX_DELAY_MS: '8000',
    SEARCHER_BLOCKSCAN_STARTUP_PREWARM_BUDGET_MS: String(STARTUP_PREWARM_BUDGET_MS),
    SEARCHER_BLOCKSCAN_STARTUP_CATCHUP_SOURCE: 'rpc',
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: resumePrices,
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR: join(runsDir, 'price-continuation'),
    ...resolveDiscoveryToBlockEnv({
      acceptanceInputs,
      continuationDir: join(runsDir, 'price-continuation'),
      resumePrices,
    }),
    SEARCHER_BLOCKSCAN_MID_HISTORY_PATH: '',
    SEARCHER_EVENTS_PATH: join(runDir, 'events.jsonl'),
    SEARCHER_BLOCKSCAN_ROUTE_EVENTS_PATH: join(runDir, 'routes.jsonl'),
    SEARCHER_BLOCKSCAN_SOLVER_INPUTS_PATH: join(runDir, 'solver-inputs.jsonl'),
    SEARCHER_BLOCKSCAN_SOLVER_INPUTS_MAX_BYTES: String(10 * 1024 ** 3),
    SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH: join(runDir, 'reverts.jsonl'),
    SEARCHER_CREDIT_LIVE_MARKER_PATH: join(runDir, 'standing-credit-not-authorized'),
    SEARCHER_RUNTIME_COMMIT: runtimeCommit,
  };

  for (const [key, value] of Object.entries(config)) {
    assert(typeof value === 'string', `env value must be string for ${key}`);
    assert(!/PRIVATE_KEY|RPC_URL|SECRET|PASSWORD/.test(key), `public config cannot include ${key}`);
  }
  return Object.freeze(config);
}

function seedBindingsCacheFromContinuation(continuationDir, destBindingsCache) {
  const currentPath = join(continuationDir, 'current.bin');
  if (!existsSync(currentPath)) return;
  const current = decodeContinuationFile(currentPath);
  const pointer = current?.pointer;
  if (!pointer?.baseline?.file) return;
  const baselinePath = join(continuationDir, pointer.baseline.file);
  if (!existsSync(baselinePath)) return;

  const merged = new Map();
  if (existsSync(destBindingsCache)) {
    const prior = readJsonSafe(destBindingsCache);
    if (prior?.format === 'selector-program-bindings-cache/v1' && prior.bindings && typeof prior.bindings === 'object') {
      for (const [k, v] of Object.entries(prior.bindings)) {
        if (v && typeof v.programKey === 'string') merged.set(k, v);
      }
    }
  }

  const recordRow = (edgeId, row) => {
    const v = row?.executionVerification?.variantId;
    if (typeof edgeId === 'string' && typeof v === 'string' && v.startsWith('sql-source-template:v1:')) {
      const programKey = `parameters:${v.slice('sql-source-template:v1:'.length)}`;
      const prev = merged.get(edgeId);
      if (!prev || prev.programKey !== programKey) {
        merged.set(edgeId, prev?.programId !== undefined ? { programKey, programId: prev.programId } : { programKey });
      }
    }
  };

  const baseline = decodeContinuationFile(baselinePath);
  const baseRows = baseline?.pricing?.pricing?.effectiveMids?.rows;
  if (baseRows && typeof baseRows[Symbol.iterator] === 'function') {
    for (const [edgeId, row] of baseRows) recordRow(edgeId, row);
  }

  const chain = [];
  let head = pointer.head;
  while (head && typeof head.file === 'string') {
    const deltaPath = join(continuationDir, head.file);
    if (!existsSync(deltaPath)) break;
    const rec = decodeContinuationFile(deltaPath);
    chain.push(rec);
    head = rec?.previous ?? null;
  }
  for (const rec of chain.reverse()) {
    for (const item of rec?.delta?.effective?.updates ?? []) {
      if (Array.isArray(item) && item.length >= 2) recordRow(item[0], item[1]);
    }
  }

  if (merged.size > 0) {
    const sorted = Object.fromEntries([...merged.entries()].sort(([a], [b]) => a.localeCompare(b)));
    writeJsonAtomic(destBindingsCache, {
      format: 'selector-program-bindings-cache/v1',
      bindings: sorted,
    });
  }
}

function seedBindingsCacheFromPriorRunCaches(runsDir, destBindingsCache) {
  let entries;
  try {
    entries = readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return;
  }
  const priorRunDirs = entries
    .filter((e) => e.isDirectory() && e.name.startsWith('dryrun-'))
    .map((e) => e.name)
    .sort();
  if (priorRunDirs.length === 0) return;
  const merged = new Map();
  if (existsSync(destBindingsCache)) {
    const base = readJsonSafe(destBindingsCache);
    if (base?.format === 'selector-program-bindings-cache/v1' && base.bindings && typeof base.bindings === 'object') {
      for (const [k, v] of Object.entries(base.bindings)) {
        if (v && typeof v.programKey === 'string') merged.set(k, v);
      }
    }
  }
  let added = false;
  for (const name of priorRunDirs.slice(-6)) {
    const candidatePath = join(runsDir, name, 'program-bindings-cache.json');
    if (candidatePath === destBindingsCache || !existsSync(candidatePath)) continue;
    const doc = readJsonSafe(candidatePath);
    if (doc?.format === 'selector-program-bindings-cache/v1' && doc.bindings && typeof doc.bindings === 'object') {
      for (const [k, v] of Object.entries(doc.bindings)) {
        if (v && typeof v.programKey === 'string') {
          merged.set(k, v);
          added = true;
        }
      }
    }
  }
  if (added && merged.size > 0) {
    const sorted = Object.fromEntries([...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    writeJsonAtomic(destBindingsCache, {
      format: 'selector-program-bindings-cache/v1',
      bindings: sorted,
    });
  }
}

export function prepareRunDirectory({ runDir, runsDir, acceptanceInputs, resumePrices = '0' }) {
  mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const continuationDir = join(runsDir, 'price-continuation');
  mkdirSync(continuationDir, { recursive: true, mode: 0o700 });
  const destBindingsCache = join(runDir, 'program-bindings-cache.json');
  if (acceptanceInputs.programBindingsCacheFile && existsSync(acceptanceInputs.programBindingsCacheFile)) {
    copyFileSync(acceptanceInputs.programBindingsCacheFile, destBindingsCache);
  }
  seedBindingsCacheFromPriorRunCaches(runsDir, destBindingsCache);
  seedBindingsCacheFromContinuation(continuationDir, destBindingsCache);
  return Object.freeze({ destBindingsCache });
}

export function readChildRssBytes(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
    return match ? Number(match[1]) * 1024 : null;
  } catch {
    return null;
  }
}

export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function createDryRunMonitor({ blockLimit, startedAtMs = Date.now(), onTargetReached = () => {} }) {
  let dryModeConfirmed = false;
  let catalogLoadedAtMs = null;
  let catalogLine = null;
  let latestEffectiveMid = null;
  let pricePublication = null;
  let warmPasses = 0;
  let latestWarmPass = null;
  let startupAlchemyRpc = null;
  let latestCumulativeAlchemyRpc = null;
  let formalWindowCuTotal = 0;
  const formalWindowCuSamples = [];
  let formalPassesObserved = 0;
  let formalCompletedCount = 0;
  let fatalError = null;
  let targetSignalled = false;
  const outcomes = {};
  const recentFormalBlocks = [];

  function readLine(line, now = Date.now()) {
    if (line === '[searcher/live] mode=dry-run') dryModeConfirmed = true;
    if (line === '[searcher/live] mode=live-submit') {
      fatalError = 'unexpected live-submit mode observed';
    }
    if (line.includes('"type":"strict_simulation_fatal"')) {
      fatalError = `strict_simulation_fatal observed: ${line.slice(0, 200)}`;
    }
    if (line.startsWith('[searcher/live] SQL runtime catalog loaded:')) {
      catalogLoadedAtMs = now;
      catalogLine = line;
    }
    if (line.startsWith('[searcher/effective-mid] {')) {
      try {
        const parsed = JSON.parse(line.slice(line.indexOf('{')));
        latestEffectiveMid = {
          atMs: now,
          sourceBlock: parsed.sourceBlock ?? null,
          complete: Boolean(parsed.complete),
          quoted: parsed.quoted ?? null,
          directions: parsed.directions ?? null,
        };
      } catch {
        // Ignore unparseable diagnostic lines.
      }
    }
    if (line.startsWith('[searcher/sql-price-publication] {')) {
      try {
        const parsed = JSON.parse(line.slice(line.indexOf('{')));
        pricePublication = {
          atMs: now,
          coldStartElapsedMs: now - startedAtMs,
          sourceBlock: parsed.sourceBlock ?? null,
          usable: parsed.usable ?? null,
          complete: Boolean(parsed.complete),
        };
      } catch {
        // Ignore unparseable diagnostic lines.
      }
    }
    if (line.startsWith('[searcher/blockscan-family] {') && line.includes('"type":"block_scan_timing"')) {
      try {
        const v = JSON.parse(line.slice(line.indexOf('{')));
        if (v.type !== 'block_scan_timing') return;
        const summary = {
          observedAtMs: now,
          sourceBlock: v.source_block ?? null,
          outcome: v.outcome ?? 'unknown',
          stateStatus: v.stages?.state?.status ?? null,
          decision: v.decision ?? null,
          planned: v.planned ?? 0,
          quotePositive: v.quote_positive ?? 0,
          solverPlans: v.planner_solver_detail?.solverPlans ?? 0,
          solverAmountPoints: v.planner_solver_detail?.solverAmountPoints ?? 0,
          stageTimingMs: v.stage_timing_ms ?? null,
          alchemyWindowCu: v.alchemy_rpc?.window?.cu ?? null,
          alchemyWindowHttp: v.alchemy_rpc?.window?.http_requests ?? null,
          alchemyByMethod: v.alchemy_rpc?.window?.by_method ?? null,
          fundingCache: v.state_preparation_detail?.funding_cache ?? null,
        };
        if (v.alchemy_rpc?.cumulative) {
          latestCumulativeAlchemyRpc = v.alchemy_rpc.cumulative;
        }
        if (v.startup_warm) {
          warmPasses++;
          latestWarmPass = summary;
          if (v.alchemy_rpc?.cumulative) {
            startupAlchemyRpc = v.alchemy_rpc.cumulative;
          }
          return;
        }
        formalPassesObserved++;
        if (typeof summary.alchemyWindowCu === 'number' && Number.isFinite(summary.alchemyWindowCu)) {
          formalWindowCuTotal += summary.alchemyWindowCu;
          formalWindowCuSamples.push(summary.alchemyWindowCu);
        }
        outcomes[summary.outcome] = (outcomes[summary.outcome] ?? 0) + 1;
        recentFormalBlocks.push(summary);
        if (recentFormalBlocks.length > 20) recentFormalBlocks.shift();
        if (summary.stateStatus === 'ran' && (summary.outcome === 'ran' || summary.outcome === 'degraded')) {
          formalCompletedCount++;
          if (!targetSignalled && formalCompletedCount >= blockLimit) {
            targetSignalled = true;
            onTargetReached(formalCompletedCount);
          }
        }
      } catch {
        // Ignore malformed timing lines.
      }
    }
  }

  return {
    readLine,
    snapshot(childPid = null) {
      const rssBytes = readChildRssBytes(childPid);
      let formalWindowCuP50 = null;
      if (formalWindowCuSamples.length > 0) {
        const sortedCu = [...formalWindowCuSamples].sort((a, b) => a - b);
        formalWindowCuP50 = sortedCu[Math.floor((sortedCu.length - 1) / 2)];
      }
      const formalWindowCuAvg =
        formalWindowCuSamples.length > 0
          ? Math.round((formalWindowCuTotal / formalWindowCuSamples.length) * 100) / 100
          : null;
      return {
        startedAtMs,
        updatedAtMs: Date.now(),
        blockLimit,
        dryModeConfirmed,
        catalogLoadedAtMs,
        catalogLoadedElapsedMs: catalogLoadedAtMs === null ? null : catalogLoadedAtMs - startedAtMs,
        catalogLine,
        latestEffectiveMid,
        pricePublication,
        warmPasses,
        latestWarmPass,
        formalPassesObserved,
        formalCompletedCount,
        outcomes: { ...outcomes },
        recentFormalBlocks: [...recentFormalBlocks],
        alchemySummary: {
          startup: startupAlchemyRpc,
          formalMeasuredBlocks: formalWindowCuSamples.length,
          formalWindowCuTotal,
          formalWindowCuAvg,
          formalWindowCuP50,
          cumulative: latestCumulativeAlchemyRpc,
        },
        fatalError,
        childPid,
        childRssBytes: rssBytes,
        childRssMiB: rssBytes === null ? null : Math.round((rssBytes / (1024 * 1024)) * 10) / 10,
      };
    },
  };
}

function resolveGitHeadCommit() {
  try {
    return execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

export async function runPreflight(options) {
  assertNoRunningSearcherMain('/proc');
  const rpcUrl = readRpcUrlSafe(options.rpcFile);
  const currentHead = await fetchChainHead(rpcUrl);
  const acceptanceInputs = resolveUnifiedAcceptanceRuntimeInputs({
    venuesRoot: options.venuesRoot,
    acceptanceRoot: options.acceptanceRoot,
    currentHead,
    // Keyless dry-run: every adapted family runs (unless disabled + FAIL or explicitly overridden to 0); receipt problems are warnings.
    enforcement: 'advisory',
    environment: process.env,
  });
  const diskTarget = existingParentDir(options.runsDir);
  const disk = statfsSync(diskTarget);
  const freeBytes = Number(disk.bavail) * Number(disk.bsize);
  assert(freeBytes >= MIN_DISK_BYTES, `at least 4 GiB free disk required at ${diskTarget}`);

  return {
    rpcUrl,
    currentHead,
    acceptanceInputs,
    freeBytes,
    report: {
      checkOnly: true,
      dryRun: true,
      signing: false,
      broadcast: false,
      currentHead,
      tableAnchorBlock: acceptanceInputs.tableAnchorBlock,
      ageBlocks: acceptanceInputs.ageBlocks,
      activeConversionFamilies: acceptanceInputs.activeSelectors.length,
      activeCreditFamilies: acceptanceInputs.creditSelectors.length,
      activeSelectors: acceptanceInputs.activeSelectors,
      creditSelectors: acceptanceInputs.creditSelectors,
      infraSelectors: acceptanceInputs.infraSelectors,
      disabledConversionFamilies: acceptanceInputs.disabledSelectors.length,
      acceptanceEnforcement: acceptanceInputs.enforcement,
      acceptanceViolations: acceptanceInputs.acceptanceViolations?.length ?? 0,
      acceptanceViolationDetail: (acceptanceInputs.acceptanceViolations ?? []).slice(0, 50),
      sqlInputPath: acceptanceInputs.sqlInputPath,
      sqlInputSha256: acceptanceInputs.sqlInputSha256,
      programBindingsDir: acceptanceInputs.programBindingsDir,
      runsDir: options.runsDir,
      freeDiskGiB: Math.round((freeBytes / 1024 ** 3) * 100) / 100,
    },
  };
}

async function runStart(options) {
  const preflight = await runPreflight(options);
  const { rpcUrl, acceptanceInputs, report } = preflight;
  const isoSlug = new Date().toISOString().replace(/[:.]/g, '-');
  const runId = `dryrun-${isoSlug}-${randomUUID().slice(0, 8)}`;
  const runDir = join(options.runsDir, runId);
  prepareRunDirectory({ runDir, runsDir: options.runsDir, acceptanceInputs, resumePrices: options.resumePrices });

  const nodeBin = existsSync(DEFAULT_NODE_BIN) ? DEFAULT_NODE_BIN : process.execPath;
  const config = buildDryRunEnvironment({
    acceptanceInputs,
    runDir,
    runsDir: options.runsDir,
    resumePrices: options.resumePrices,
    profitMode: options.profitMode,
    wethInput: options.wethInput,
    runtimeCommit: resolveGitHeadCommit(),
  });

  writeJsonAtomic(join(runDir, 'run-manifest.json'), {
    schemaVersion: 1,
    runId,
    runDir,
    createdAt: new Date().toISOString(),
    blockLimit: options.blocks,
    acceptance: {
      receiptPath: acceptanceInputs.receiptPath,
      tableAnchorBlock: acceptanceInputs.tableAnchorBlock,
      ageBlocksAtStart: acceptanceInputs.ageBlocks,
      activeConversionFamilies: acceptanceInputs.activeSelectors.length,
      activeCreditFamilies: acceptanceInputs.creditSelectors.length,
      activeSelectors: acceptanceInputs.activeSelectors,
      creditSelectors: acceptanceInputs.creditSelectors,
      infraSelectors: acceptanceInputs.infraSelectors,
      disabledConversionFamilies: acceptanceInputs.disabledSelectors.length,
      acceptanceEnforcement: acceptanceInputs.enforcement,
      acceptanceViolations: acceptanceInputs.acceptanceViolations ?? [],
      sqlInputPath: acceptanceInputs.sqlInputPath,
      sqlInputSha256: acceptanceInputs.sqlInputSha256,
    },
    config,
  });

  const logPath = join(runDir, 'live.log');
  const logStream = createWriteStream(logPath, { flags: 'a', mode: 0o600 });
  const childEnv = {
    PATH: `${dirname(nodeBin)}:/usr/local/bin:/usr/bin:/bin`,
    ...config,
    MAINNET_RPC_URL: rpcUrl,
  };

  let stopRequestedReason = null;
  let killTimer = null;
  let child = null;

  const requestStop = (why) => {
    if (stopRequestedReason !== null) return;
    stopRequestedReason = why;
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { child?.kill('SIGKILL'); } catch {}
      }, 20_000);
    }
  };

  const startedAtMs = Date.now();
  const monitor = createDryRunMonitor({
    blockLimit: options.blocks,
    startedAtMs,
    onTargetReached: () => requestStop('completed_block_limit'),
  });

  const activeRunPath = join(options.runsDir, 'active-run.json');
  const progressPath = join(runDir, 'progress.json');
  const persistProgress = () => {
    try {
      writeJsonAtomic(progressPath, monitor.snapshot(child?.pid ?? null));
    } catch {}
  };

  const onSignal = (sig) => requestStop(`supervisor_${sig}`);
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  try {
    child = spawn(nodeBin, ['--max-old-space-size=11264', '--import', 'tsx', 'src/searcher/main.ts'], {
      cwd: join(REPO_ROOT, 'listener'),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert(child.pid, 'failed to spawn searcher child process');

    writeJsonAtomic(activeRunPath, {
      runId,
      runDir,
      supervisorPid: process.pid,
      childPid: child.pid,
      blockLimit: options.blocks,
      startedAt: new Date(startedAtMs).toISOString(),
    });
    persistProgress();

    process.stdout.write(
      JSON.stringify({
        started: true,
        dryRun: true,
        signing: false,
        broadcast: false,
        runId,
        runDir,
        supervisorPid: process.pid,
        childPid: child.pid,
        blockLimit: options.blocks,
        currentHead: report.currentHead,
        tableAnchorBlock: report.tableAnchorBlock,
        ageBlocks: report.ageBlocks,
        activeConversionFamilies: report.activeConversionFamilies,
        activeCreditFamilies: report.activeCreditFamilies,
        creditSelectors: report.creditSelectors,
        infraSelectors: report.infraSelectors,
        sqlInputSha256: report.sqlInputSha256,
      }) + '\n',
    );

    const progressTicker = setInterval(persistProgress, 5000);
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', (rawLine) => {
        const clean = scrubText(rawLine, rpcUrl);
        logStream.write(clean + '\n');
        const prevSnap = monitor.snapshot(child.pid);
        monitor.readLine(clean, Date.now());
        const nextSnap = monitor.snapshot(child.pid);
        if (nextSnap.fatalError && !stopRequestedReason) {
          requestStop('runtime_fatal');
        }
        if (
          nextSnap.catalogLoadedAtMs !== prevSnap.catalogLoadedAtMs ||
          nextSnap.pricePublication?.atMs !== prevSnap.pricePublication?.atMs ||
          nextSnap.formalPassesObserved !== prevSnap.formalPassesObserved ||
          nextSnap.warmPasses !== prevSnap.warmPasses ||
          nextSnap.fatalError !== prevSnap.fatalError
        ) {
          persistProgress();
        }
      });
    }

    const ended = await new Promise((resolveExit, rejectExit) => {
      child.once('close', (code, signal) => resolveExit({ code, signal }));
      child.once('error', rejectExit);
    });
    clearInterval(progressTicker);
    if (killTimer) clearTimeout(killTimer);
    persistProgress();

    const finalSnap = monitor.snapshot(null);
    writeJsonAtomic(join(runDir, 'ended.json'), {
      runId,
      endedAt: new Date().toISOString(),
      reason: stopRequestedReason ?? (ended.signal ? `child_signal_${ended.signal}` : 'child_exited'),
      code: ended.code,
      signal: ended.signal,
      ...finalSnap,
    });

    if (stopRequestedReason === null || stopRequestedReason === 'runtime_fatal') {
      if (ended.code !== 0) process.exitCode = 1;
    }
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    logStream.end();
    const curActive = readJsonSafe(activeRunPath);
    if (curActive && curActive.runId === runId) {
      try { unlinkSync(activeRunPath); } catch {}
    }
  }
}

function resolveTargetRunDir(runsDir) {
  const active = readJsonSafe(join(runsDir, 'active-run.json'));
  if (active && typeof active.runDir === 'string' && existsSync(active.runDir)) {
    return { active, runDir: active.runDir };
  }
  if (!existsSync(runsDir)) return null;
  const dirs = readdirSync(runsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('dryrun-'))
    .map((d) => d.name)
    .sort();
  if (dirs.length === 0) return null;
  return { active: null, runDir: join(runsDir, dirs.at(-1)) };
}

function readTailLines(file, maxLines = 15, rpcUrl = '') {
  if (!existsSync(file)) return [];
  const raw = readFileSync(file, 'utf8');
  const lines = raw.trimEnd().split('\n');
  return lines.slice(-maxLines).map((l) => scrubText(l, rpcUrl));
}

function runStatus(options) {
  const target = resolveTargetRunDir(options.runsDir);
  if (!target) {
    process.stdout.write(JSON.stringify({ status: 'no_runs_found', runsDir: options.runsDir }, null, 2) + '\n');
    return;
  }
  const { active, runDir } = target;
  const manifest = readJsonSafe(join(runDir, 'run-manifest.json'));
  const progress = readJsonSafe(join(runDir, 'progress.json'));
  const ended = readJsonSafe(join(runDir, 'ended.json'));
  const supervisorAlive = active ? isPidAlive(active.supervisorPid) : false;
  const childAlive = active ? isPidAlive(active.childPid) : false;
  const liveRssBytes = childAlive ? readChildRssBytes(active.childPid) : null;
  const liveRssMiB = liveRssBytes === null ? null : Math.round((liveRssBytes / (1024 * 1024)) * 10) / 10;

  process.stdout.write(
    JSON.stringify(
      {
        runId: manifest?.runId ?? basename(runDir),
        runDir,
        state: ended ? 'ended' : supervisorAlive || childAlive ? 'running' : 'stale_or_exited',
        supervisorPid: active?.supervisorPid ?? null,
        supervisorAlive,
        childPid: active?.childPid ?? null,
        childAlive,
        liveChildRssMiB: liveRssMiB ?? progress?.childRssMiB ?? null,
        acceptance: manifest?.acceptance ?? null,
        progress,
        ended,
        logTail: readTailLines(join(runDir, 'live.log'), 15),
      },
      null,
      2,
    ) + '\n',
  );
}

async function runStop(options) {
  const active = readJsonSafe(join(options.runsDir, 'active-run.json'));
  if (!active) {
    process.stdout.write(JSON.stringify({ stopped: false, reason: 'no_active_run' }, null, 2) + '\n');
    return;
  }
  if (isPidAlive(active.supervisorPid)) {
    try { process.kill(active.supervisorPid, 'SIGTERM'); } catch {}
  } else if (isPidAlive(active.childPid)) {
    try { process.kill(active.childPid, 'SIGTERM'); } catch {}
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && (isPidAlive(active.supervisorPid) || isPidAlive(active.childPid))) {
    await new Promise((r) => setTimeout(r, 250));
  }
  const stillAlive = isPidAlive(active.supervisorPid) || isPidAlive(active.childPid);
  if (stillAlive && isPidAlive(active.childPid)) {
    try { process.kill(active.childPid, 'SIGKILL'); } catch {}
  }
  process.stdout.write(
    JSON.stringify(
      {
        stopped: !stillAlive,
        runId: active.runId,
        runDir: active.runDir,
        supervisorAlive: isPidAlive(active.supervisorPid),
        childAlive: isPidAlive(active.childPid),
      },
      null,
      2,
    ) + '\n',
  );
}

export async function main(args) {
  const options = parseCliArgs(args);
  if (options.mode === 'check') {
    const preflight = await runPreflight(options);
    process.stdout.write(JSON.stringify(preflight.report, null, 2) + '\n');
    return;
  }
  if (options.mode === 'start') {
    await runStart(options);
    return;
  }
  if (options.mode === 'status') {
    runStatus(options);
    return;
  }
  if (options.mode === 'stop') {
    await runStop(options);
    return;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch((err) => {
    console.error('[unified-acceptance-dryrun] FAIL:', scrubText(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  });
}
