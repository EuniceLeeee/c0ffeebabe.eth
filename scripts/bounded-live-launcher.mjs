// Reusable, explicitly human-started bounded session (supports both Ready24 and sealed SQL-policy profiles).
// Importing this file has no side effects.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { cleanupOldRunLogs, MANUAL_RUNS } from './bounded-live-run-cleanup.mjs';
import {
  PRODUCTION_STARTUP_PIPELINE_SETTINGS,
  PRODUCTION_STARTUP_REVERT_FILTER,
  PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX,
  PRODUCTION_BOTVM_V3_FAST_OPCODES_MAGIC_HEX,
  PRODUCTION_LIVE_STRATEGIES,
  PRODUCTION_LIVE_STRATEGY_MATRIX,
  PRODUCTION_PAMM_OVERLAY_MODES,
  assertRunDirOutputContainment,
  buildStrategyLiveBackrunEnv,
  parseExplicitOrderflowSources,
  permitModeForLiveStrategy,
  redactOrderflowCredentials,
  resolveDisabledOrderflowSources,
  resolveEnabledOrderflowSourcesFromReceivedCredentials,
  resolveSelectedOptionalOrderflowSources,
  resolveStrategyPammOverlayMode,
  resolveSupervisorOrderflowCredentials,
  strategyRequiresMevBlockerKey,
  stripInheritedBackrunLiveAuthEnv,
  validateReceivedLiveCredentials,
} from './production-startup-package.mjs';
import {
  BLOCKS as SQL_BLOCKS,
  CONTINUATION_DIR as SQL_CONTINUATION_DIR,
  FORMAL_MS as SQL_FORMAL_MS,
  IDLE_MS as SQL_IDLE_MS,
  PROFIT_MODE as SQL_PROFIT_MODE,
  RELEASE as SQL_RELEASE_DIR,
  STARTUP_MS as SQL_STARTUP_MS,
  SqlPublications,
  assertTaskProfile as assertSqlTaskProfile,
  configFor as sqlConfigFor,
  inspectLiveContinuationJournal,
  seedBindingsCacheFromContinuation,
  verifyAcceptedFamilies as verifySqlAcceptedFamilies,
  verifySql as verifySqlTables,
} from './sql-live-policy.mjs';

const LAUNCHER_DIR = dirname(fileURLToPathSafe(import.meta.url));
function fileURLToPathSafe(url) {
  return new URL(url).pathname;
}
const PACKAGED_SQL_RELEASE = existsSync(join(SQL_RELEASE_DIR, 'acceptance/activation.json'));
const legacyReadyMod =
  !PACKAGED_SQL_RELEASE && existsSync(join(LAUNCHER_DIR, 'bounded-live-ready.mjs'))
    ? await import('./bounded-live-ready.mjs')
    : null;
const legacyAcceptanceMod =
  !PACKAGED_SQL_RELEASE && existsSync(join(LAUNCHER_DIR, 'protocol-acceptance-guard.mjs'))
    ? await import('./protocol-acceptance-guard.mjs')
    : null;
const prepareRunReady = legacyReadyMod?.prepareRunReady;

const DEFAULT_PROFILE = PACKAGED_SQL_RELEASE
  ? join(SQL_RELEASE_DIR, 'profile.json')
  : '/opt/mev-cloud/manual-live/profile.json';
const UNIT = 'mev-manual-bounded-live.service';
const MARKER = '/opt/MEV/.deploy-live';
const MAX_WALLET = 200000000000000000n;
const RESERVE = 500000000000000n;
const WALL_MS = PACKAGED_SQL_RELEASE ? SQL_STARTUP_MS + SQL_FORMAL_MS : 12 * 60 * 60 * 1000;
const MAX_SOURCE_BLOCKS = PACKAGED_SQL_RELEASE ? SQL_BLOCKS : 3000;

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export function shaFile(file) {
  const hash = createHash('sha256'), fd = openSync(file, 'r'), chunk = Buffer.allocUnsafe(1024 * 1024);
  try {
    let length;
    while ((length = readSync(fd, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, length));
    return hash.digest('hex');
  } finally { closeSync(fd); }
}
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const exclusiveJson = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const writeAtomic = (file, value) => {
  const next = file + '.' + randomUUID();
  exclusiveJson(next, value);
  renameSync(next, file);
};

// Small local reads only. Diagnostics must remain available when the RPC or
// searcher's event loop is blocked, and must never become another stop gate.
export function readMemoryState() {
  const state = { observedAt: new Date().toISOString() };
  try {
    const text = readFileSync('/proc/meminfo', 'utf8');
    for (const [field, name] of [['MemTotal', 'hostTotalBytes'], ['MemAvailable', 'hostAvailableBytes']]) {
      const match = text.match(new RegExp('^' + field + ':\\s+(\\d+) kB', 'm'));
      if (match) state[name] = Number(match[1]) * 1024;
    }
    const group = readFileSync('/proc/self/cgroup', 'utf8').split('\n').find(line => line.startsWith('0::'));
    if (group) {
      const root = '/sys/fs/cgroup' + group.slice(3);
      for (const name of ['current', 'max', 'peak']) {
        try { state['cgroup_' + name] = readFileSync(root + '/memory.' + name, 'utf8').trim(); } catch {}
      }
      state.events = Object.fromEntries(readFileSync(root + '/memory.events', 'utf8').trim()
        .split('\n').map(line => { const [key, value] = line.split(/\s+/); return [key, Number(value)]; }));
    }
  } catch { /* Partial or missing resource evidence is explicitly unknown. */ }
  return state;
}

export function classifyStopReason(reason, baseline, current) {
  return Number.isSafeInteger(baseline.events?.oom_kill) && Number.isSafeInteger(current.events?.oom_kill) &&
    current.events.oom_kill > baseline.events.oom_kill ? 'memory_oom_kill' : reason;
}

export function failureEvidence(error, phase) {
  const code = error?.code, status = error?.status ?? error?.response?.status;
  // No raw error text: provider errors can embed URLs, payloads or credentials.
  return { phase, name: typeof error?.name === 'string' ? error.name.slice(0, 80) : 'UnknownError',
    code: typeof code === 'number' || (typeof code === 'string' && /^[A-Z0-9_\-]{1,80}$/.test(code)) ? code : null,
    httpStatus: Number.isInteger(status) ? status : null };
}

// Renewal safety timing. The balance read is a cheap call on the same endpoint
// the searcher is saturating, so each attempt gets its own hard deadline and a
// refused attempt is retried inside the permit instead of ending the run.
export const RENEW_RPC_DEADLINE_MS = 8000;
export const RENEW_RETRY_MS = 1000;
export const RENEW_INTERVAL_MS = 3000;

/**
 * Read the wallet balance with an end-to-end deadline that cancels the request.
 *
 * A settled promise is not a cancelled request: `Promise.race` only stops
 * waiting, leaving the socket and the provider's meter running. AbortSignal
 * tears the connection down, so an expired attempt cannot keep consuming the
 * budget next to the retry that replaced it.
 */
export async function readWalletBalance(endpoint, wallet, timeoutMs) {
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [wallet, 'latest'] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const aborted = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    // No raw text: the endpoint URL and provider payloads stay out of evidence.
    throw Object.assign(new Error(aborted ? 'wallet balance deadline' : 'wallet balance transport'),
      { code: aborted ? 'TIMEOUT' : 'TRANSPORT' });
  }
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* already released */ }
    throw Object.assign(new Error('wallet balance http status'),
      { code: 'HTTP_' + response.status, httpStatus: response.status });
  }
  const body = await response.json();
  if (body?.error !== undefined) {
    throw Object.assign(new Error('wallet balance rpc error'), { code: 'RPC_ERROR' });
  }
  const result = body?.result;
  if (typeof result !== 'string' || !/^0x[0-9a-f]+$/i.test(result)) {
    throw Object.assign(new Error('wallet balance response malformed'), { code: 'MALFORMED_RESULT' });
  }
  return BigInt(result);
}

/**
 * Throughput pressure is retried inside the permit; a permanent answer still
 * stops the run. Keep the permanent set explicit so a bad credential can never
 * be mistaken for a provider hiccup.
 */
export function retryableBalanceFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return code === 'TIMEOUT' || code === 'TRANSPORT' || code === 'RPC_ERROR' ||
    code === 'HTTP_429' || /^HTTP_5\d\d$/.test(code);
}

export function recordRenewal(run, value) {
  try { appendFileSync(join(run, 'renewals.jsonl'), JSON.stringify(value) + '\n'); } catch {}
}

export function parseArguments(args, { profileMode, defaultProfile, maxBlocks } = {}) {
  const sqlMode = profileMode === 'sql' || (profileMode === undefined && PACKAGED_SQL_RELEASE);
  const expectedDefaultProfile = defaultProfile ?? DEFAULT_PROFILE;
  const effectiveMaxBlocks = maxBlocks ?? MAX_SOURCE_BLOCKS;
  let mode = 'check', blocks = sqlMode ? effectiveMaxBlocks : 2500, profile = expectedDefaultProfile;
  let run, resumePrices, freshPrices = false, profitMode, catchupSource, strategy, pammOverlay, releasePin;
  let orderflowSources, servoFlag, mevShareFlag;
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    assert(!seen.has(key), 'duplicate option'); seen.add(key);
    if (['--check', '--broadcast', '--status', '--stop', '--supervise'].includes(key)) {
      assert(mode === 'check' && !seen.has('mode'), 'one mode only');
      seen.add('mode'); mode = key.slice(2);
    } else if (key === '--blocks') {
      assert(/^[1-9][0-9]*$/.test(args[i + 1] ?? ''), 'invalid block limit');
      blocks = Number(args[++i]);
    } else if (key === '--release-sha256') {
      assert(sqlMode, 'unknown option');
      releasePin = args[++i];
      assert(/^[a-f0-9]{64}$/.test(releasePin ?? ''), 'invalid release pin');
    } else if (key === '--resume-prices') {
      resumePrices = args[++i];
      assert(['0', '1'].includes(resumePrices), '--resume-prices must be 0 or 1');
    } else if (key === '--fresh-prices') {
      freshPrices = true;
    } else if (key === '--profit-mode') {
      profitMode = args[++i];
      if (sqlMode) {
        assert.equal(profitMode, SQL_PROFIT_MODE, 'only positive-ev is authorized on this sealed release');
      } else {
        assert(['positive-ev', 'positive-gross-profit'].includes(profitMode), 'invalid profit mode');
      }
    } else if (key === '--catchup-source') {
      catchupSource = args[++i];
      assert(catchupSource === 'rpc', 'BIGQUERY_PROHIBITED: only rpc catchup source is allowed');
    } else if (key === '--strategy') {
      strategy = args[++i];
      assert(STRATEGIES.includes(strategy), `strategy must be one of: ${STRATEGIES.join(', ')}`);
    } else if (key === '--pamm-overlay') {
      const rawOverlay = args[++i];
      assert(
        ['off', 'shadow', 'live', '0', '1'].includes(rawOverlay),
        'pamm-overlay must be off, shadow, live, 0, or 1',
      );
      pammOverlay = rawOverlay === '0' ? 'off' : rawOverlay === '1' ? 'live' : rawOverlay;
    } else if (key === '--orderflow-sources') {
      orderflowSources = parseExplicitOrderflowSources(args[++i]);
    } else if (key === '--enable-servo') {
      assert(servoFlag === undefined, 'conflicting servo flags');
      servoFlag = true;
    } else if (key === '--no-servo' || key === '--disable-servo') {
      assert(servoFlag === undefined, 'conflicting servo flags');
      servoFlag = false;
    } else if (key === '--enable-mev-share') {
      assert(mevShareFlag === undefined, 'conflicting mev-share flags');
      mevShareFlag = true;
    } else if (key === '--no-mev-share' || key === '--disable-mev-share') {
      assert(mevShareFlag === undefined, 'conflicting mev-share flags');
      mevShareFlag = false;
    } else if (key === '--profile') profile = args[++i];
    else if (key === '--run') run = args[++i];
    else throw new Error('unknown option');
  }
  assert(Number.isSafeInteger(blocks) && blocks >= 1 && blocks <= effectiveMaxBlocks, 'block limit must be 1..3000');
  assert(typeof profile === 'string' && isAbsolute(profile), 'absolute profile required');
  if (sqlMode) assert.equal(profile, expectedDefaultProfile);
  assert(mode === 'supervise' ? typeof run === 'string' && isAbsolute(run) : run === undefined, 'invalid run option');
  assert(!(freshPrices && resumePrices === '1'), 'cannot combine --fresh-prices with --resume-prices 1');
  if (freshPrices) resumePrices = '0';
  assert(resumePrices === undefined || ['check', 'broadcast'].includes(mode), 'resume-prices is a start/check option');
  assert(profitMode === undefined || ['check', 'broadcast'].includes(mode), 'profit-mode is a start/check option');
  assert(catchupSource === undefined || ['check', 'broadcast'].includes(mode), 'catchup-source is a start/check option');
  assert(strategy === undefined || ['check', 'broadcast'].includes(mode), 'strategy is a start/check option');
  assert(pammOverlay === undefined || ['check', 'broadcast'].includes(mode), 'pamm-overlay is a start/check option');
  assert(
    (orderflowSources === undefined && servoFlag === undefined && mevShareFlag === undefined) ||
      ['check', 'broadcast'].includes(mode),
    'orderflow-sources is a start/check option',
  );
  if (pammOverlay !== undefined) {
    resolveStrategyPammOverlayMode(strategy ?? 'blockscan', pammOverlay);
  }
  const effectiveStrategy = strategy ?? 'blockscan';
  const enableServo = servoFlag === true;
  const enableMevShare = mevShareFlag === true;
  const selectedOptionalSources = resolveSelectedOptionalOrderflowSources(effectiveStrategy, {
    orderflowSources,
    enableServo,
    enableMevShare,
  });
  const disabledOrderflowSources = resolveDisabledOrderflowSources(effectiveStrategy, {
    enableServo: servoFlag,
    enableMevShare: mevShareFlag,
  });
  return { mode, blocks, profile, run, resumePrices, freshPrices, profitMode, catchupSource, strategy, pammOverlay, selectedOptionalSources, disabledOrderflowSources, releasePin };
}

/** One strategy per process. Backrun reuses the BlockScan runtime with the configured victim trigger(s). */
export const STRATEGIES = PRODUCTION_LIVE_STRATEGIES;
export const PAMM_OVERLAY_MODES = PRODUCTION_PAMM_OVERLAY_MODES;
export {
  PRODUCTION_LIVE_STRATEGY_MATRIX,
  resolveStrategyPammOverlayMode,
  strategyRequiresMevBlockerKey,
};
export const permitModeForStrategy = permitModeForLiveStrategy;

export const EXIT_CONTINUATION_MISMATCH = 78;

export function evaluateContinuationJournalCompatibility(release, journal, options = {}) {
  const expectedIdentity =
    typeof options.expectedIdentity === 'string' && /^[a-f0-9]{64}$/.test(options.expectedIdentity)
      ? options.expectedIdentity
      : typeof release?.continuationIdentity === 'string' && /^[a-f0-9]{64}$/.test(release.continuationIdentity)
        ? release.continuationIdentity
        : null;
  if (!journal || journal.status !== 'ready') {
    return {
      status: journal?.status ?? 'empty',
      compatible: true,
      requiresFreshPrices: true,
      expectedIdentity,
      storedIdentity: journal?.identity ?? null,
      reason: journal?.status === 'needs-seed' ? 'journal_needs_seed' : 'journal_empty',
    };
  }
  if (expectedIdentity !== null && journal.identity !== expectedIdentity) {
    return {
      status: 'incompatible',
      compatible: false,
      requiresFreshPrices: true,
      expectedIdentity,
      storedIdentity: journal.identity ?? null,
      reason: `continuation journal L0 identity mismatch (stored=${journal.identity ?? 'unknown'}, current=${expectedIdentity}); pass --fresh-prices to rebuild baseline`,
    };
  }
  return {
    status: 'ready',
    compatible: true,
    requiresFreshPrices: false,
    expectedIdentity,
    storedIdentity: journal.identity ?? null,
    reason: expectedIdentity === null ? 'identity_unpinned_legacy_release' : 'identity_matched',
  };
}

export function resolveResumePrices(release, requestedResumePrices, options = {}) {
  if (options.freshPrices === true) {
    assert(requestedResumePrices !== '1', 'cannot combine --fresh-prices with --resume-prices 1');
    return '0';
  }
  if (requestedResumePrices !== undefined) {
    assert(requestedResumePrices === '0' || requestedResumePrices === '1', '--resume-prices must be 0 or 1');
    if (release.priceSource === 'native-fresh') {
      assert.equal(requestedResumePrices, '0', 'native-fresh release requires --resume-prices 0');
    }
    return requestedResumePrices;
  }
  if (release.priceSource === 'shared-live-journal') {
    const dir = options.continuationDir ?? SQL_CONTINUATION_DIR;
    try {
      const inspected = inspectLiveContinuationJournal(dir, null);
      return inspected.status === 'ready' ? '1' : '0';
    } catch {
      return existsSync(join(dir, 'current.bin')) ? '1' : '0';
    }
  }
  return '0';
}

export function makeRunConfig(arg0, arg1, arg2, arg3, arg4, arg5, arg6, arg7) {
  if (typeof arg2 === 'object' && arg2 !== null && (arg2.ready24 !== undefined || arg3?.sqlPolicy !== undefined)) {
    const configFor = arg3?.sqlPolicy?.configFor ?? sqlConfigFor;
    return configFor(arg0, arg1, arg2, arg3);
  }
  const base = arg0, profile = arg1, run = arg2, resumePrices = arg3;
  const profitMode = arg4 ?? 'positive-ev', catchupSource = arg5 ?? 'rpc', strategy = arg6 ?? 'blockscan';
  const pammOverlay = typeof arg7 === 'object' && arg7 !== null ? arg7.pammOverlay : arg7;
  const enabledOptionalSources =
    typeof arg7 === 'object' && arg7 !== null && Array.isArray(arg7.enabledOptionalSources)
      ? arg7.enabledOptionalSources
      : [];
  const disabledOrderflowSources =
    typeof arg7 === 'object' && arg7 !== null && Array.isArray(arg7.disabledOrderflowSources)
      ? arg7.disabledOrderflowSources
      : [];
  assert(STRATEGIES.includes(strategy), 'invalid strategy');
  assert(resumePrices === undefined || ['0', '1'].includes(resumePrices), 'invalid resume-prices');
  assert(['positive-ev', 'positive-gross-profit'].includes(profitMode), 'invalid profit mode');
  assert(catchupSource === 'rpc', 'BIGQUERY_PROHIBITED: only rpc catchup source is allowed');
  const scopedResume = base.SEARCHER_BLOCKSCAN_LIVE_READY_SUBSET === '1';
  if (scopedResume) assert.equal(resumePrices, '1', 'scoped live requires an explicit price resume');
  const sanitizedBase = stripInheritedBackrunLiveAuthEnv(base);
  const strategyEnv = buildStrategyLiveBackrunEnv(strategy, run, {
    pammOverlayMode: pammOverlay,
    includeOffTrigger: true,
    enabledOptionalSources,
    disabledOrderflowSources,
  });
  // The frozen base contains only public, reviewed options; no inherited process environment.
  const result = { ...PRODUCTION_STARTUP_PIPELINE_SETTINGS, ...sanitizedBase,
    SEARCHER_DRY_RUN: '0', SEARCHER_BLOCKSCAN_SUBMIT: '1', SEARCHER_EV_GATE: '1',
    SEARCHER_USE_READY_GENERATION: '1', SEARCHER_DRY_RUN_USE_READY_GENERATION: '0',
    SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE: '0', SEARCHER_TEST_DISABLE_DOTENV: '1',
    SEARCHER_BRIBE_BPS: PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BRIBE_BPS,
    SEARCHER_BACKRUN_BRIBE_BPS: PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BRIBE_BPS,
    SEARCHER_BRIBE_ALL_ABOVE_GAS: PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BRIBE_ALL_ABOVE_GAS,
    SEARCHER_BRIBE_GAS_BASIS: PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BRIBE_GAS_BASIS,
    // Never inherit the loss-accepting experiment from an older release.
    SEARCHER_BLOCKSCAN_PROFIT_MODE: profitMode,
    ...(profitMode === 'positive-gross-profit' ? { SEARCHER_PROFIT_HAIRCUT_BPS: '0' } : {}),
    SEARCHER_BLOCKSCAN_MIN_SPREAD_BPS: '10',
    SEARCHER_BLOCKSCAN_ALLOW_REPEATED_POOLS_ENABLED: '0',
    SEARCHER_BLOCKSCAN_ALLOW_REPEATED_TOKENS_ENABLED: '0',
    SEARCHER_BLOCKSCAN_ALLOW_PROTOCOL_REPEATS_ENABLED: '1',
    SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: PRODUCTION_STARTUP_REVERT_FILTER,
    SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER: '1',
    SEARCHER_EFFECTIVE_FAILURE_DISABLE_MODE: sanitizedBase.SEARCHER_EFFECTIVE_FAILURE_DISABLE_MODE ?? 'startup-only',
    MEV_LIVE_MAX_WALLET_ETH: '0.2', BOTVM_OWNER: profile.wallet, BOTVM_ADDRESS: profile.executor,
    SEARCHER_UNIVERSE_REBUILD_CHECKPOINT_PATH: join(run, 'checkpoint.json'),
    SEARCHER_BLOCKSCAN_STARTUP_CACHE_DIR: join(dirname(run), '..', 'startup-cache'),
    // Backrun: same runtime/pricing/guards; heads advance prices only and victims come from MEV Blocker / public mempool / builder state-stream.
    ...strategyEnv,
    SEARCHER_BLOCKSCAN_STARTUP_CACHE_NAMESPACE: sha(JSON.stringify([profile.release, profile.ready, profile.executor])),
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: resumePrices ?? base.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED ?? '0',
    SEARCHER_BLOCKSCAN_STARTUP_CATCHUP_SOURCE: catchupSource,
    SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR: scopedResume
      ? join(run, 'price-continuation') : resolve(dirname(run), '..', 'price-continuation'),
    SEARCHER_REVM_SIM_BIN: join(profile.release, 'runtime/listener/revm-sim/target/release/revm-sim'),
    SEARCHER_EVENTS_PATH: join(run, 'events.jsonl'),
    SEARCHER_BLOCKSCAN_ROUTE_EVENTS_PATH: join(run, 'routes.jsonl'),
    // Native continuation deltas retain prices without a duplicate full-table worker.
    SEARCHER_BLOCKSCAN_MID_HISTORY_PATH: '',
    SEARCHER_BLOCKSCAN_SOLVER_INPUTS_PATH: join(run, 'solver-inputs.jsonl'),
    SEARCHER_BLOCKSCAN_SOLVER_INPUTS_MAX_BYTES: String(10 * 1024 ** 3),
    SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH: join(run, 'reverts.jsonl'),
    SEARCHER_ORDERFLOW_JOURNAL_DIR: join(run, 'orderflow-journal'),
    SEARCHER_CREDIT_LIVE_MARKER_PATH:
      sanitizedBase.SEARCHER_ALLOW_CREDIT_FAMILIES === '0'
        ? join(run, 'standing-credit-not-authorized')
        : join(run, 'permit.json'),
    SEARCHER_LIVE_SESSION_PATH: join(run, 'permit.json'),
    SEARCHER_LIVE_SESSION_ID: basename(run),
    // A metered provider refuses one degraded batch for minutes while the run
    // still holds a valid permit. Let that batch keep retrying at concurrency 1
    // with capped backoff instead of aborting the whole preparation pass after
    // three attempts; steady-state batching and admission are unchanged.
    SEARCHER_RPC_THROTTLE_RETRIES_AT_ONE: '20',
    SEARCHER_RPC_THROTTLE_MAX_DELAY_MS: '8000',
  };
  for (const [key, value] of Object.entries(result)) {
    assert(typeof value === 'string', 'config values must be strings');
    assert(!/PRIVATE_KEY|API_KEY|MEV_BLOCKER_KEY|RPC_URL|SECRET|PASSWORD/.test(key), 'public config cannot contain credentials');
  }
  assert.equal(result.SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT, scopedResume ? '0.002' : '0.02');
  assert.equal(result.SEARCHER_BLOCKSCAN_MAX_CANDIDATES, '10');
  assert.equal(result.SEARCHER_BLOCKSCAN_REFINE_CANDIDATES, '512');
  assert.equal(result.SEARCHER_BLOCKSCAN_SINGLE_FUNDING_ENABLED, '1');
  assert.equal(result.SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER, '1');
  assert(['0', '1'].includes(result.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED));
  assertRunDirOutputContainment(run, result);
  return result;
}

export class RunWindow {
  constructor({
    runId,
    profile,
    blocks,
    balance,
    now,
    profitMode = 'positive-ev',
    scopedResume,
    strategy = 'blockscan',
    ready,
    pin,
    resumePrices = '0',
    expectedTip = null,
    expectedIdentity = null,
    SqlPublicationsClass = SqlPublications,
  }) {
    const sqlMode = ready !== undefined || pin !== undefined;
    assert(Number.isSafeInteger(blocks) && blocks >= 1 && blocks <= MAX_SOURCE_BLOCKS);
    if (sqlMode) assert.equal(profitMode, SQL_PROFIT_MODE);
    else assert(['positive-ev', 'positive-gross-profit'].includes(profitMode), 'invalid profit mode');
    assert(STRATEGIES.includes(strategy), 'invalid strategy');
    assert(balance > 2n * RESERVE && balance <= MAX_WALLET, 'wallet outside bounded range');
    this.blocks = blocks; this.first = null; this.last = null;
    if (sqlMode) {
      this.pendingHead = null;
      this.evidence = new SqlPublicationsClass(now, ready, pin, { resumePrices, expectedTip, expectedIdentity });
    } else {
      this.ready = false; this.mode = false; this.transitions = new Map();
      this.scopedResume = scopedResume;
      this.scopedReady = false; this.restored = false; this.caughtUp = null;
      this.scopedPrice = null;
    }
    this.permit = {
      schemaVersion: 1, runId, mode: permitModeForStrategy(strategy), profitMode, wallet: profile.wallet,
      executor: profile.executor, chainId: 1, status: 'pending',
      firstTargetBlock: 1, lastTargetBlock: blocks, maxBlocks: blocks,
      startedAtMs: now, deadlineAtMs: now + WALL_MS, validUntilMs: now + 30000,
      baselineBalanceWei: balance.toString(), minimumBalanceWei: ((balance + 1n) / 2n).toString(),
      maxWalletWei: MAX_WALLET.toString(),
    };
  }
  renew(now, balance) {
    assert(this.permit.status !== 'stopped');
    assert(now >= this.permit.startedAtMs && now < this.permit.deadlineAtMs, 'wall limit');
    assert(now < this.permit.validUntilMs, 'permit expired');
    assert(balance >= BigInt(this.permit.minimumBalanceWei) && balance <= MAX_WALLET, 'wallet circuit breaker');
    if (this.evidence) this.evidence.checkClock(now);
    this.permit.validUntilMs = Math.min(now + 30000, this.permit.deadlineAtMs);
    return { ...this.permit };
  }
  observe(line, generationOrNow) {
    if (this.evidence) {
      const obs = this.evidence.observe(line, generationOrNow);
      if (!obs) return null;
      if (obs.activate) {
        assert(this.first === null && this.permit.status === 'pending');
        const proposal = {
          number: obs.source,
          hash: this.evidence.price.sourceBlockHash.toLowerCase(),
        };
        this.pendingHead = proposal;
        return { verifyHead: proposal };
      }
      if (this.first !== null) {
        this.last = obs.source;
        return this.last >= this.first + this.blocks - 1 ? { completed: true } : null;
      }
      return null;
    }
    const generation = generationOrNow;
    if (line === '[searcher/live] mode=live-submit') this.mode = true;
    if (line === '[searcher/live] mode=dry-run') throw new Error('unexpected dry-run mode');
    if (line.startsWith('[searcher/live] strict ready catalog loaded:')) {
      assert(!this.ready && line.includes('generation=' + generation + ' '), 'unexpected Ready generation');
      this.ready = true;
    }
    if (line.includes('strict producer Graph differs from ready edge objects') ||
        line.includes('"type":"strict_simulation_fatal"') || /\brevm-sim fatal (?:source-fault|protocol-fault)\b/.test(line)) {
      throw new Error('runtime safety failure');
    }
    if (line.startsWith('[searcher/rpc-throttle-observation] ')) {
      const value = JSON.parse(line.slice(line.indexOf('{')));
      assert(['observe', 'recovered', 'stop'].includes(value.action) && value.limit === (this.scopedResume ? 100 : 5));
      if (value.action === 'stop') throw new Error('terminal RPC throttle');
    }
    if (line.startsWith('[searcher/blockscan-activity-range] ')) {
      const value = JSON.parse(line.slice(line.indexOf('{')));
      assert(Number.isSafeInteger(value.sourceBlock) && Number.isSafeInteger(value.transitions));
      this.transitions.set(value.sourceBlock, value.transitions);
      for (const height of this.transitions.keys()) if (height < value.sourceBlock - 64) this.transitions.delete(height);
    }
    if (this.scopedResume && line.startsWith('[searcher/live-ready-scope] ')) {
      const scope = JSON.parse(line.slice(line.indexOf('{')));
      assert.equal(scope.parentGeneration, generation);
      assert.equal(scope.liveGraphEdges, this.scopedResume.edges);
      assert.deepEqual(scope.liveFamilyIds, this.scopedResume.families);
      this.scopedReady = true;
    }
    if (this.scopedResume && line.startsWith('[searcher/effective-mid] ')) {
      const price = JSON.parse(line.slice(line.indexOf('{')));
      this.scopedPrice = price.complete === true && price.quoted > 0 ? price : null;
    }
    if (this.scopedResume && line.startsWith('[searcher/live-continuation] ')) {
      const resume = JSON.parse(line.slice(line.indexOf('{')));
      if (resume.phase === 'restored') {
        assert.equal(resume.sourceBlock, this.scopedResume.sourceBlock);
        assert.equal(resume.sourceBlockHash, this.scopedResume.sourceBlockHash);
        assert.equal(resume.trading, false);
        this.restored = true;
      }
      if (resume.phase === 'caught-up') {
        assert(this.scopedReady && this.restored);
        assert(resume.sourceBlock >= this.scopedResume.sourceBlock && resume.sourceBlock === resume.head);
        this.caughtUp = resume.sourceBlock;
      }
    }
    if (!line.includes('"type":"block_scan_timing"')) return null;
    const event = JSON.parse(line.slice(line.indexOf('{')));
    if (event.startup_warm) return null;
    assert(Number.isSafeInteger(event.source_block) && event.source_block > 0);
    this.last = event.source_block;
    if (this.first === null) {
      if (!this.ready || !this.mode || event.stages?.state?.status !== 'ran' ||
          this.transitions.get(this.last) !== 1) return null;
      if (this.scopedResume && (this.caughtUp === null || this.last <= this.caughtUp ||
          this.scopedPrice?.sourceBlock !== this.last ||
          this.scopedPrice.sourceBlockHash !== event.exact_source_block_hash)) return null;
      // Authorization starts on the NEXT height: this observation is after the current pipeline pass.
      this.first = this.last + 1;
      this.permit.firstTargetBlock = this.first + 1;
      this.permit.lastTargetBlock = this.first + this.blocks;
      this.permit.status = 'active';
      return { activated: true, from: this.first, to: this.first + this.blocks - 1, count: this.blocks };
    }
    return this.last >= this.first + this.blocks - 1 ? { completed: true } : null;
  }
  confirmHead(proposal, canonicalHead, now) {
    assert(this.evidence, 'confirmHead requires SQL-policy RunWindow');
    assert(this.permit.status === 'pending' && this.first === null, 'permit already active or stopped');
    assert(
      this.pendingHead &&
        proposal &&
        proposal.number === this.pendingHead.number &&
        proposal.hash.toLowerCase() === this.pendingHead.hash.toLowerCase(),
      'unexpected head proposal',
    );
    assert(
      canonicalHead &&
        Number.isSafeInteger(canonicalHead.number) &&
        canonicalHead.number > 0 &&
        typeof canonicalHead.hash === 'string' &&
        /^0x[0-9a-f]{64}$/i.test(canonicalHead.hash),
      'invalid canonical head',
    );
    this.evidence.checkClock(now);
    if (canonicalHead.number !== proposal.number) {
      this.pendingHead = null;
      this.evidence.armed = false;
      return null;
    }
    assert.equal(
      canonicalHead.hash.toLowerCase(),
      proposal.hash.toLowerCase(),
      'proposed head hash is not canonical',
    );
    this.pendingHead = null;
    this.first = proposal.number + 1;
    this.permit.firstTargetBlock = this.first + 1;
    this.permit.lastTargetBlock = this.first + this.blocks;
    this.permit.status = 'active';
    return { activated: true, from: this.first, to: this.first + this.blocks - 1, count: this.blocks };
  }
  stop() { this.permit.status = 'stopped'; this.permit.validUntilMs = 0; return { ...this.permit }; }
}

function privateRegular(file) {
  const info = lstatSync(file);
  assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && (info.mode & 0o077) === 0, 'private regular file required');
}
function assertStartDisk(runs) {
  const disk = statfsSync(runs);
  assert(disk.bavail * disk.bsize >= 4 * 1024 ** 3, 'at least 4 GiB free required');
}
function verifyRelease(profile, checkDisk = true) {
  assert.equal(profile.schemaVersion, 1); assert.equal(profile.chainId, 1);
  assert(/^0x[0-9a-f]{40}$/i.test(profile.wallet) && /^0x[0-9a-f]{40}$/i.test(profile.executor));
  const release = json(join(profile.release, 'release.json'));
  const isSql = Boolean(release.ready24);
  if (isSql) assert(/^0x[0-9a-f]{64}$/i.test(profile.executorCodeHash));
  for (const key of (isSql ? ['release', 'runs', 'node', 'rpcFile'] : ['release', 'ready', 'runs', 'node', 'rpcFile'])) {
    assert(isAbsolute(profile[key]));
  }
  assert.equal(realpathSync(profile.release), profile.release, 'release path must be physical');
  assert.equal(sha(readFileSync(join(profile.release, 'release.json'))), profile.releaseSha256, 'release manifest changed');
  if (isSql) assertSqlTaskProfile(profile, release);
  for (const [path, expected] of release.files) {
    assert(!isAbsolute(path) && !path.split('/').includes('..'));
    const file = join(profile.release, path);
    const digest = lstatSync(file).isSymbolicLink() ? sha(Buffer.from(readlinkSync(file))) : shaFile(file);
    assert.equal(digest, expected, 'release file changed: ' + path);
  }
  const checks = json(join(profile.release, 'checks.json'));
  assert.equal(checks.passed, true, 'release checks incomplete');
  if (isSql) {
    for (const flag of [
      'ready24Input', 'frozenRuntimeIdentity', 'coldStartGateTests', 'boundedLauncherTests',
      'independentReview', 'botvmV2NativeSweep', 'sharedStartupPackageImported',
    ]) {
      assert.equal(checks[flag], true, 'required release check: ' + flag);
    }
    assert(!Object.hasOwn(release, 'verifiedFreshTable'));
    assert(!Object.hasOwn(release, 'signedlessFreshTable'), 'sealed release cannot carry a prebuilt price-handoff table');
    if (checkDisk) assertStartDisk(profile.runs);
    return release;
  }
  assert.equal(shaFile(profile.ready), release.readySha256, 'Ready reference changed');
  if (release.config.SEARCHER_BLOCKSCAN_LIVE_READY_SUBSET === '1') {
    const resume = release.scopedResume;
    assert(resume && Array.isArray(resume.families) && resume.families.length > 0);
    assert(Number.isSafeInteger(resume.edges) && resume.edges > 0);
    assert(Number.isSafeInteger(resume.sourceBlock) && resume.sourceBlock > 0);
    assert(/^0x[0-9a-f]{64}$/.test(resume.sourceBlockHash));
    assert(release.files.some(([name]) => name === 'resume/current.bin'));
  } else assert(!release.scopedResume);

  if (checkDisk) assertStartDisk(profile.runs);
  return release;
}
function assertNoSearcher() {
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    let cmd;
    try { cmd = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').join(' '); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') continue; throw error; }
    assert(!/(?:src|dist)\/searcher\/(?:main|index)\.(?:ts|js)/.test(cmd), 'another searcher is running');
  }
}
export function verifyLaunchProtocolAcceptance(profile, currentHead, environment) {
  assert(legacyAcceptanceMod, 'protocol-acceptance-guard.mjs is unavailable in this environment');
  const releaseManifestPath = join(profile.release, 'release.json');
  const releaseEnv = environment ?? (existsSync(releaseManifestPath) ? (json(releaseManifestPath).config ?? {}) : {});
  const venuesRoot = profile.venuesRoot ?? join(profile.release, 'runtime/listener/src/searcher/venues/selector-native');
  const receiptPath =
    profile.acceptanceReceiptPath ??
    legacyAcceptanceMod.resolveAcceptanceLayout(
      profile.acceptanceRoot ?? legacyAcceptanceMod.DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
    ).receiptFile;
  const candidateListenerSrcRoot = join(profile.release, 'runtime/listener/src');
  const effectiveListenerSrcRoot = existsSync(candidateListenerSrcRoot) ? candidateListenerSrcRoot : undefined;
  return legacyAcceptanceMod.assertProtocolAcceptanceLaunchReady({
    venuesRoot,
    receiptPath,
    currentHead,
    environment: releaseEnv,
    advisoryStaleness: releaseEnv.SEARCHER_PROTOCOL_ACCEPTANCE_STALENESS_MODE === 'advisory',
    ...(effectiveListenerSrcRoot !== undefined
      ? { listenerSrcRoot: effectiveListenerSrcRoot, requireCapabilityFingerprints: true }
      : {}),
  });
}

export function parseRpcFileEndpoints(rpcDoc) {
  assert(rpcDoc && typeof rpcDoc === 'object' && !Array.isArray(rpcDoc), 'invalid rpcFile JSON');
  const endpoint = rpcDoc.MAINNET_RPC_URL;
  assert(typeof endpoint === 'string' && endpoint.length > 0, 'missing MAINNET_RPC_URL in rpcFile');
  const parseOptionalWs = (raw, label) => {
    if (raw === undefined || raw === null || raw === '') return undefined;
    assert(typeof raw === 'string' && /^wss?:\/\/\S+$/i.test(raw), `invalid ${label} in rpcFile`);
    return raw;
  };
  const wsEndpoint = parseOptionalWs(rpcDoc.MAINNET_WS_URL, 'MAINNET_WS_URL');
  const publicMempoolWsEndpoint = parseOptionalWs(
    rpcDoc.SEARCHER_PUBLIC_MEMPOOL_WS_URL,
    'SEARCHER_PUBLIC_MEMPOOL_WS_URL',
  );
  const rawRegion = rpcDoc.SEARCHER_BUILDER_REGION;
  let builderRegion;
  if (rawRegion !== undefined && rawRegion !== null && rawRegion !== '') {
    assert(typeof rawRegion === 'string', 'invalid SEARCHER_BUILDER_REGION in rpcFile');
    const normRegion = rawRegion.trim().toLowerCase();
    assert(normRegion === 'us' || normRegion === 'eu', 'invalid SEARCHER_BUILDER_REGION in rpcFile (expected us or eu)');
    builderRegion = normRegion;
  }
  const rawHotEngineMode = rpcDoc.SEARCHER_HOT_ENGINE_MODE;
  let hotEngineMode;
  if (rawHotEngineMode !== undefined && rawHotEngineMode !== null && rawHotEngineMode !== '') {
    assert(typeof rawHotEngineMode === 'string', 'invalid SEARCHER_HOT_ENGINE_MODE in rpcFile');
    const normMode = rawHotEngineMode.trim().toLowerCase();
    assert(
      normMode === 'legacy' || normMode === 'phase1-bin' || normMode === 'mdbx',
      'invalid SEARCHER_HOT_ENGINE_MODE in rpcFile (expected legacy, phase1-bin, or mdbx)',
    );
    hotEngineMode = normMode;
  }
  const rawMdbxStateDb = rpcDoc.SEARCHER_MDBX_STATE_DB;
  let mdbxStateDb;
  if (rawMdbxStateDb !== undefined && rawMdbxStateDb !== null && rawMdbxStateDb !== '') {
    assert(typeof rawMdbxStateDb === 'string', 'invalid SEARCHER_MDBX_STATE_DB in rpcFile');
    const trimmed = rawMdbxStateDb.trim();
    const normFlag = trimmed.toLowerCase();
    assert(
      normFlag === '0' ||
        normFlag === '1' ||
        normFlag === 'off' ||
        normFlag === 'on' ||
        /^\/\S+$/.test(trimmed),
      'invalid SEARCHER_MDBX_STATE_DB in rpcFile (expected 0, 1, off, on, or absolute path)',
    );
    mdbxStateDb = normFlag === 'off' ? '0' : normFlag === 'on' ? '1' : trimmed;
  }
  const rawBeaconSseUrl = rpcDoc.SEARCHER_BEACON_SSE_URL;
  let beaconSseUrl;
  if (rawBeaconSseUrl !== undefined && rawBeaconSseUrl !== null && rawBeaconSseUrl !== '') {
    assert(
      typeof rawBeaconSseUrl === 'string' && /^https?:\/\/\S+$/i.test(rawBeaconSseUrl.trim()),
      'invalid SEARCHER_BEACON_SSE_URL in rpcFile',
    );
    beaconSseUrl = rawBeaconSseUrl.trim();
  }
  return Object.freeze({
    endpoint,
    ...(wsEndpoint ? { wsEndpoint } : {}),
    ...(publicMempoolWsEndpoint ? { publicMempoolWsEndpoint } : {}),
    ...(builderRegion ? { builderRegion } : {}),
    ...(hotEngineMode ? { hotEngineMode } : {}),
    ...(mdbxStateDb ? { mdbxStateDb } : {}),
    ...(beaconSseUrl ? { beaconSseUrl } : {}),
  });
}

async function inspector(profile, releaseOrScoped, resumePrices = '0') {
  const isSql = Boolean(releaseOrScoped?.ready24);
  const release = isSql ? releaseOrScoped : null;
  const scopedResume = isSql ? null : releaseOrScoped;
  privateRegular(profile.rpcFile);
  const {
    endpoint,
    wsEndpoint,
    publicMempoolWsEndpoint,
    builderRegion,
    hotEngineMode,
    mdbxStateDb,
    beaconSseUrl,
  } = parseRpcFileEndpoints(json(profile.rpcFile));
  const ethers = await import(pathToFileURL(join(profile.release, 'runtime/listener/node_modules/ethers/lib.esm/index.js')).href);
  const req = new ethers.FetchRequest(endpoint); req.timeout = 20000;
  const provider = new ethers.JsonRpcProvider(req);
  try {
    assert.equal(BigInt(await provider.send('eth_chainId', [])), 1n);
    const head = await provider.getBlock('latest'); assert(head?.hash);
    let readiness, journal = null, startupPin;
    if (isSql) {
      readiness = await verifySqlAcceptedFamilies(head.number);
      const a = json(join(SQL_RELEASE_DIR, 'acceptance/activation.json'));
      assert(head.number >= a.discoveryToBlock, 'startup pin is ahead of the head');
      const anchors = new Map([[release.ready24.toBlock, release.ready24.cutoffHash]]);
      if (anchors.has(a.discoveryToBlock)) {
        assert.equal(anchors.get(a.discoveryToBlock).toLowerCase(), a.discoveryHash.toLowerCase());
      }
      anchors.set(a.discoveryToBlock, a.discoveryHash);
      for (const [number, expected] of anchors) {
        const historical =
          (await provider.getBlock(number)) ??
          (await provider.send('eth_getHeaderByNumber', ['0x' + number.toString(16)]).catch(() => null));
        assert.equal(historical?.hash?.toLowerCase(), expected.toLowerCase(), 'startup/SQL anchor is not canonical at ' + number);
      }
      if (resumePrices === '1') {
        journal = inspectLiveContinuationJournal(SQL_CONTINUATION_DIR, null);
        if (journal.status === 'ready') {
          const compat = evaluateContinuationJournalCompatibility(release, journal);
          assert(compat.compatible, compat.reason);
          assert(head.number >= journal.tip.number, 'continuation journal tip is ahead of the head');
          const tipBlk =
            (await provider.getBlock(journal.tip.number)) ??
            (await provider.send('eth_getHeaderByNumber', ['0x' + journal.tip.number.toString(16)]).catch(() => null));
          assert.equal(
            tipBlk?.hash?.toLowerCase(),
            journal.tip.hash.toLowerCase(),
            'continuation journal tip reorged at ' + journal.tip.number,
          );
        } else {
          throw new Error('continuation journal is empty; pass --fresh-prices to build a fresh baseline');
        }
      }
      startupPin = { number: a.discoveryToBlock, hash: a.discoveryHash };
    } else {
      verifyLaunchProtocolAcceptance(profile, head.number);
      if (scopedResume) {
        const anchor =
          (await provider.getBlock(scopedResume.sourceBlock)) ??
          (await provider.send('eth_getHeaderByNumber', ['0x' + scopedResume.sourceBlock.toString(16)]).catch(() => null));
        assert.equal(anchor?.hash?.toLowerCase(), scopedResume.sourceBlockHash?.toLowerCase(), 'price checkpoint reorged');
      }
    }
    const pin = { blockHash: head.hash, requireCanonical: true };
    const [code, owner, balance] = await Promise.all([
      provider.send('eth_getCode', [profile.executor, pin]),
      provider.send('eth_call', [{ to: profile.executor, data: '0x8da5cb5b' }, pin]),
      provider.send('eth_getBalance', [profile.wallet, pin]),
    ]);
    assert.equal(ethers.keccak256(code), profile.executorCodeHash, 'deployed executor changed');
    if (isSql) {
      assert(code.toLowerCase().includes(PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX), 'deployed executor missing BotVM v2/v3 native 0x10 sweep');
      assert(code.toLowerCase().includes(PRODUCTION_BOTVM_V3_FAST_OPCODES_MAGIC_HEX), 'deployed executor missing BotVM v3 0x11/0x12 fast opcodes');
    }
    assert.equal(ethers.AbiCoder.defaultAbiCoder().decode(['address'], owner)[0].toLowerCase(), profile.wallet.toLowerCase(), 'owner mismatch');
    assert(BigInt(balance) > 2n * RESERVE && BigInt(balance) <= MAX_WALLET, 'wallet outside bounded range');
    return {
      provider, endpoint, ethers, balance: BigInt(balance), head: head.number,
      ...(wsEndpoint ? { wsEndpoint } : {}),
      ...(publicMempoolWsEndpoint ? { publicMempoolWsEndpoint } : {}),
      ...(builderRegion ? { builderRegion } : {}),
      ...(hotEngineMode ? { hotEngineMode } : {}),
      ...(mdbxStateDb ? { mdbxStateDb } : {}),
      ...(beaconSseUrl ? { beaconSseUrl } : {}),
      ...(isSql ? { readiness, journal, startupPin } : {}),
    };
  } catch (error) { provider.destroy(); throw error; }
}

export async function receiveKey(inputStream = process.stdin) {
  // Only the user-operated client invokes this mode. Never put credentials in argv or output.
  let input = '';
  for await (const data of inputStream) { input += data; assert(input.length <= 2048, 'credential input too large'); }
  return validateReceivedLiveCredentials(JSON.parse(input));
}

export function redactLauncherLine(line, opts) {
  return redactOrderflowCredentials(line, opts);
}

export function buildRunConfigForStartAndSupervise({
  isSql,
  profile,
  release,
  run,
  resumePrices,
  profitMode = 'positive-ev',
  catchupSource = 'rpc',
  strategy = 'blockscan',
  pammOverlay = undefined,
  enabledOptionalSources = [],
  disabledOrderflowSources = [],
  sqlPolicy = undefined,
}) {
  const normalizedOptional = Array.isArray(enabledOptionalSources) ? enabledOptionalSources : [];
  const normalizedDisabled = Array.isArray(disabledOrderflowSources) ? disabledOrderflowSources : [];
  if (isSql) {
    return makeRunConfig(profile, run, release, {
      resumePrices,
      strategy,
      pammOverlay,
      enabledOptionalSources: normalizedOptional,
      disabledOrderflowSources: normalizedDisabled,
      ...(sqlPolicy === undefined ? {} : { sqlPolicy }),
    });
  }
  return makeRunConfig(
    release.config,
    profile,
    run,
    resumePrices,
    profitMode,
    catchupSource,
    strategy,
    {
      pammOverlay,
      enabledOptionalSources: normalizedOptional,
      disabledOrderflowSources: normalizedDisabled,
    },
  );
}

export const MANUAL_LIVE_DIR = dirname(MANUAL_RUNS);
export const SHARED_STARTUP_CACHE_DIR = join(MANUAL_LIVE_DIR, 'shared-startup-cache');
export const SHARED_STARTUP_CACHE_FILES = Object.freeze([
  'program-bindings-cache.json',
  'sql-topology-cache.json',
]);

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const LIVE_RUN_ISO_TS_RE = /^live-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/;
const MAX_BOOTSTRAP_RUN_SCAN = 20;

export function isSharedStartupCacheEnabled(env = process.env, config = undefined) {
  const envVal = typeof env?.SEARCHER_SHARED_STARTUP_CACHE === 'string'
    ? env.SEARCHER_SHARED_STARTUP_CACHE.trim()
    : undefined;
  if (envVal === '0') return false;
  if (envVal !== undefined && envVal !== '') return true;
  const cfgVal = typeof config?.SEARCHER_SHARED_STARTUP_CACHE === 'string'
    ? config.SEARCHER_SHARED_STARTUP_CACHE.trim()
    : undefined;
  return cfgVal !== '0';
}

function readValidStartupCacheBuffer(filePath) {
  let info;
  try {
    info = lstatSync(filePath);
  } catch {
    return null;
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 2) return null;
  let buf;
  try {
    buf = readFileSync(filePath);
  } catch {
    return null;
  }
  if (buf.length <= 2) return null;
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
    return null;
  }
  return { buf, size: buf.length, mtimeMs: info.mtimeMs };
}

function writeBufferAtomicPrivate(destPath, buf) {
  const dir = dirname(destPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.${basename(destPath)}.tmp.${process.pid}.${randomUUID()}`);
  try {
    writeFileSync(tmpPath, buf, { flag: 'wx', mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, destPath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }
}

function listRecentMatchingLiveRuns(runsRoot, currentRunDir, normalizedSha) {
  if (!runsRoot || typeof runsRoot !== 'string' || !existsSync(runsRoot)) return [];
  let entries;
  try {
    entries = readdirSync(runsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const resolvedCurrent = currentRunDir ? resolve(currentRunDir) : null;
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('live-')) continue;
    const fullPath = join(runsRoot, entry.name);
    if (resolvedCurrent && resolve(fullPath) === resolvedCurrent) continue;
    let mtimeMs = 0;
    try {
      const st = lstatSync(fullPath);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      mtimeMs = st.mtimeMs;
    } catch {
      continue;
    }
    const isoMatch = LIVE_RUN_ISO_TS_RE.exec(entry.name);
    let orderMs = mtimeMs;
    if (isoMatch) {
      const parsedMs = Date.parse(`${isoMatch[1]}T${isoMatch[2]}:${isoMatch[3]}:${isoMatch[4]}.${isoMatch[5]}Z`);
      if (Number.isFinite(parsedMs)) orderMs = parsedMs;
    }
    candidates.push({ name: entry.name, path: fullPath, orderMs });
  }
  candidates.sort((a, b) => {
    if (b.orderMs !== a.orderMs) return b.orderMs - a.orderMs;
    return b.name < a.name ? -1 : b.name > a.name ? 1 : 0;
  });
  const matched = [];
  for (const cand of candidates.slice(0, MAX_BOOTSTRAP_RUN_SCAN)) {
    try {
      const cfgPath = join(cand.path, 'config.json');
      const cfgStat = lstatSync(cfgPath);
      if (!cfgStat.isFile() || cfgStat.isSymbolicLink()) continue;
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      if (
        cfg &&
        typeof cfg === 'object' &&
        !Array.isArray(cfg) &&
        typeof cfg.SEARCHER_SQL_LIVE_INPUT_SHA256 === 'string' &&
        cfg.SEARCHER_SQL_LIVE_INPUT_SHA256.toLowerCase() === normalizedSha
      ) {
        matched.push(cand.path);
      }
    } catch {
      // Missing or corrupt config.json in an old run is safely skipped.
    }
  }
  return matched;
}

export function seedSharedStartupCaches({
  sharedCacheRoot = SHARED_STARTUP_CACHE_DIR,
  runsRoot,
  runDir,
  sqlInputSha256,
  onLog,
  env = process.env,
} = {}) {
  if (!isSharedStartupCacheEnabled(env)) {
    try {
      onLog?.(JSON.stringify({ action: 'seed', status: 'disabled' }));
    } catch {}
    return {
      seeded: [],
      skipped: [...SHARED_STARTUP_CACHE_FILES],
      source: 'disabled',
      scopedDir: null,
      sources: {},
    };
  }
  if (
    typeof sqlInputSha256 !== 'string' ||
    !SHA256_HEX_RE.test(sqlInputSha256) ||
    typeof sharedCacheRoot !== 'string' ||
    !sharedCacheRoot ||
    typeof runDir !== 'string' ||
    !runDir
  ) {
    return { seeded: [], skipped: [], source: 'none', scopedDir: null, sources: {} };
  }

  const normalizedSha = sqlInputSha256.toLowerCase();
  const scopeKey = normalizedSha.slice(0, 16);
  const scopedSharedDir = join(sharedCacheRoot, scopeKey);
  const seeded = [];
  const skipped = [];
  const sources = {};
  const usedSources = new Set();
  let matchingPriorRuns = null;

  for (const filename of SHARED_STARTUP_CACHE_FILES) {
    try {
      const destPath = join(runDir, filename);
      if (existsSync(destPath)) {
        skipped.push(filename);
        continue;
      }

      let chosen = null;
      const sharedPath = join(scopedSharedDir, filename);
      if (existsSync(sharedPath)) {
        const validShared = readValidStartupCacheBuffer(sharedPath);
        if (validShared) {
          chosen = { ...validShared, source: 'shared', from: sharedPath };
        } else {
          try {
            onLog?.(JSON.stringify({ action: 'seed', file: filename, status: 'corrupt-shared-skipped', scopeKey }));
          } catch {}
        }
      }

      if (!chosen && runsRoot) {
        if (matchingPriorRuns === null) {
          matchingPriorRuns = listRecentMatchingLiveRuns(runsRoot, runDir, normalizedSha);
        }
        for (const priorRunDir of matchingPriorRuns) {
          const candidatePath = join(priorRunDir, filename);
          if (!existsSync(candidatePath)) continue;
          const validPrior = readValidStartupCacheBuffer(candidatePath);
          if (validPrior) {
            chosen = { ...validPrior, source: 'bootstrap-fallback', from: candidatePath };
            break;
          }
          try {
            onLog?.(JSON.stringify({
              action: 'seed',
              file: filename,
              status: 'corrupt-fallback-skipped',
              priorRun: basename(priorRunDir),
            }));
          } catch {}
        }
      }

      if (!chosen) {
        skipped.push(filename);
        continue;
      }

      writeBufferAtomicPrivate(destPath, chosen.buf);
      seeded.push(filename);
      usedSources.add(chosen.source);
      sources[filename] = { source: chosen.source, from: chosen.from, bytes: chosen.size };
      try {
        onLog?.(JSON.stringify({
          action: 'seed',
          file: filename,
          status: 'seeded',
          source: chosen.source,
          bytes: chosen.size,
          scopeKey,
          ...(chosen.source === 'bootstrap-fallback' ? { priorRun: basename(dirname(chosen.from)) } : {}),
        }));
      } catch {}
    } catch (error) {
      skipped.push(filename);
      try {
        onLog?.(JSON.stringify({
          action: 'seed',
          file: filename,
          status: 'error',
          code: error?.code ?? error?.name ?? 'unknown',
        }));
      } catch {}
    }
  }

  const source =
    usedSources.size === 0
      ? 'none'
      : usedSources.size === 1
        ? [...usedSources][0]
        : 'mixed';

  return { seeded, skipped, source, scopedDir: scopedSharedDir, sources };
}

export function persistSharedStartupCaches({
  sharedCacheRoot = SHARED_STARTUP_CACHE_DIR,
  runDir,
  sqlInputSha256,
  onLog,
  env = process.env,
} = {}) {
  if (!isSharedStartupCacheEnabled(env)) {
    try {
      onLog?.(JSON.stringify({ action: 'persist', status: 'disabled' }));
    } catch {}
    return {
      persisted: [],
      skipped: [...SHARED_STARTUP_CACHE_FILES],
      scopedDir: null,
      disabled: true,
      details: {},
    };
  }
  if (
    typeof sqlInputSha256 !== 'string' ||
    !SHA256_HEX_RE.test(sqlInputSha256) ||
    typeof sharedCacheRoot !== 'string' ||
    !sharedCacheRoot ||
    typeof runDir !== 'string' ||
    !runDir
  ) {
    return { persisted: [], skipped: [], scopedDir: null, details: {} };
  }

  const normalizedSha = sqlInputSha256.toLowerCase();
  const scopeKey = normalizedSha.slice(0, 16);
  const scopedSharedDir = join(sharedCacheRoot, scopeKey);
  try {
    mkdirSync(scopedSharedDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    try {
      onLog?.(JSON.stringify({
        action: 'persist',
        status: 'mkdir-error',
        code: error?.code ?? error?.name ?? 'unknown',
        scopeKey,
      }));
    } catch {}
    return { persisted: [], skipped: [...SHARED_STARTUP_CACHE_FILES], scopedDir: scopedSharedDir, details: {} };
  }

  const persisted = [];
  const skipped = [];
  const details = {};

  for (const filename of SHARED_STARTUP_CACHE_FILES) {
    try {
      const runPath = join(runDir, filename);
      if (!existsSync(runPath)) {
        skipped.push(filename);
        details[filename] = { status: 'missing' };
        continue;
      }

      const runCache = readValidStartupCacheBuffer(runPath);
      if (!runCache) {
        skipped.push(filename);
        details[filename] = { status: 'invalid-or-empty' };
        try {
          onLog?.(JSON.stringify({ action: 'persist', file: filename, status: 'invalid-or-empty', scopeKey }));
        } catch {}
        continue;
      }

      const sharedPath = join(scopedSharedDir, filename);
      let existingStat = null;
      try {
        existingStat = lstatSync(sharedPath);
      } catch {}

      if (existingStat && existingStat.isFile() && !existingStat.isSymbolicLink()) {
        if (runCache.size < existingStat.size) {
          // CRITICAL INVARIANT: never regress a larger valid shared cache with a smaller partial cache.
          const validShared = readValidStartupCacheBuffer(sharedPath);
          if (validShared) {
            skipped.push(filename);
            details[filename] = {
              status: 'skipped-smaller-than-shared',
              runBytes: runCache.size,
              sharedBytes: validShared.size,
            };
            try {
              onLog?.(JSON.stringify({
                action: 'persist',
                file: filename,
                status: 'skipped-smaller-than-shared',
                runBytes: runCache.size,
                sharedBytes: validShared.size,
                scopeKey,
              }));
            } catch {}
            continue;
          }
        } else if (runCache.size === existingStat.size) {
          let existingBuf = null;
          try {
            existingBuf = readFileSync(sharedPath);
          } catch {}
          if (existingBuf && runCache.buf.equals(existingBuf)) {
            skipped.push(filename);
            details[filename] = { status: 'unchanged', bytes: runCache.size };
            continue;
          }
        }
      }

      writeBufferAtomicPrivate(sharedPath, runCache.buf);
      persisted.push(filename);
      details[filename] = { status: 'persisted', bytes: runCache.size };
      try {
        onLog?.(JSON.stringify({
          action: 'persist',
          file: filename,
          status: 'persisted',
          bytes: runCache.size,
          scopeKey,
        }));
      } catch {}
    } catch (error) {
      skipped.push(filename);
      details[filename] = { status: 'error', code: error?.code ?? error?.name ?? 'unknown' };
      try {
        onLog?.(JSON.stringify({
          action: 'persist',
          file: filename,
          status: 'error',
          code: error?.code ?? error?.name ?? 'unknown',
          scopeKey,
        }));
      } catch {}
    }
  }

  return { persisted, skipped, scopedDir: scopedSharedDir, details };
}

const FLIGHT_RECORDER_SEGMENT_RE = /^traces-(\d+)\.frbin(?:\.zst)?$/;

/**
 * Resolves `SEARCHER_HOT_ENGINE_MODE` for live launch:
 * - Explicit `rpcFile` override (`check.hotEngineMode`) wins.
 * - Explicit config override (`config.SEARCHER_HOT_ENGINE_MODE`) wins next.
 * - Otherwise, whenever MDBX is configured (`1`/`on`/`true`/`auto` or absolute path),
 *   defaults to `"mdbx"` so live production disables legacy zombie R2 local loops while
 *   keeping explicit `"phase1-bin"` / `"legacy"` overrides intact.
 */
export function resolveLiveHotEngineMode(config = {}, check = {}) {
  if (typeof check?.hotEngineMode === 'string' && check.hotEngineMode.trim() !== '') {
    return check.hotEngineMode.trim().toLowerCase();
  }
  const cfgMode = typeof config?.SEARCHER_HOT_ENGINE_MODE === 'string'
    ? config.SEARCHER_HOT_ENGINE_MODE.trim().toLowerCase()
    : '';
  if (cfgMode !== '') {
    return cfgMode;
  }
  const mdbxRaw = String(check?.mdbxStateDb ?? config?.SEARCHER_MDBX_STATE_DB ?? '').trim().toLowerCase();
  if (
    mdbxRaw === '1' ||
    mdbxRaw === 'on' ||
    mdbxRaw === 'true' ||
    mdbxRaw === 'auto' ||
    mdbxRaw.startsWith('/')
  ) {
    return 'mdbx';
  }
  return undefined;
}

/**
 * Builds the `run-contract.json` payload written on live launch, always pinning
 * both `releaseDir` and `releaseSha256` for fail-closed replay lock verification (P0-D5).
 */
export function buildRunContractRecord({
  isSql,
  request,
  profile,
  release,
  window,
  config,
  check,
  strategy,
  resumePrices,
  runReady,
  now,
}) {
  return isSql
    ? {
        schemaVersion: 1, runId: request.runId, broadcast: true, signing: true, userInitiated: true,
        blockLimit: request.blocks, maxWallMs: WALL_MS, wallet: profile.wallet, executor: profile.executor,
        strategy, permitMode: window.permit.mode, config,
        baselineBalanceWei: check.balance.toString(), minimumBalanceWei: window.permit.minimumBalanceWei,
        releaseDir: profile.release,
        releaseSha256: profile.releaseSha256, sourceBundleSha256: release.sourceBundleSha256,
        ready24: release.ready24,
        priceSource: release.priceSource,
        resumePrices, receipt: null, createdAt: new Date(now).toISOString(),
      }
    : {
        schemaVersion: 1, runId: request.runId, broadcast: true, signing: true,
        userInitiated: true, blockLimit: request.blocks, maxWallMs: WALL_MS, wallet: profile.wallet,
        executor: profile.executor, config, baselineBalanceWei: check.balance.toString(),
        minimumBalanceWei: window.permit.minimumBalanceWei,
        releaseDir: profile.release,
        releaseSha256: profile.releaseSha256,
        sourceBundleSha256: release.sourceBundleSha256, readySourceSha256: release.readySha256,
        readySha256: runReady.readySha256, readyGeneration: runReady.generation,
        counting: 'source heights beginning after first state-ready single-transition pass; gaps count',
        createdAt: new Date(now).toISOString(),
      };
}

/**
 * Builds the launched searcher process environment, always injecting
 * `SEARCHER_AUTHORIZED_RUN_DIR: run` (fail-closed run-dir boundary, P0-D5) and
 * defaulting `SEARCHER_HOT_ENGINE_MODE` to `"mdbx"` when MDBX is configured.
 */
export function buildLaunchedSearcherEnv({
  run,
  config,
  check,
  secret,
  credentialEnv = {},
  release,
  isSql,
  runReady,
  processEnv = process.env,
}) {
  assert(typeof run === 'string' && isAbsolute(run), 'absolute runDir required for SEARCHER_AUTHORIZED_RUN_DIR');
  const hotEngineMode = resolveLiveHotEngineMode(config, check);
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    UV_THREADPOOL_SIZE: processEnv.UV_THREADPOOL_SIZE || '12',
    ...config,
    MAINNET_RPC_URL: check.endpoint,
    ...(check.wsEndpoint ? { MAINNET_WS_URL: check.wsEndpoint } : {}),
    ...(check.publicMempoolWsEndpoint ? { SEARCHER_PUBLIC_MEMPOOL_WS_URL: check.publicMempoolWsEndpoint } : {}),
    ...(check.builderRegion ? { SEARCHER_BUILDER_REGION: check.builderRegion } : {}),
    ...(hotEngineMode ? { SEARCHER_HOT_ENGINE_MODE: hotEngineMode } : {}),
    ...(check.mdbxStateDb ? { SEARCHER_MDBX_STATE_DB: check.mdbxStateDb } : {}),
    ...(check.beaconSseUrl ? { SEARCHER_BEACON_SSE_URL: check.beaconSseUrl } : {}),
    OWNER_PRIVATE_KEY: secret,
    ...credentialEnv,
    SEARCHER_AUTHORIZED_RUN_DIR: run,
    SEARCHER_RUNTIME_COMMIT: release.head,
    ...(isSql ? {} : {
      SEARCHER_PREPARED_READY_GENERATION: String(runReady.generation),
      SEARCHER_PREPARED_READY_SHA256: runReady.readySha256,
    }),
  };
}

/**
 * Offline Flight Recorder `index.sqlite` materializer invoked after searcher process exit (P0-D4).
 * Strictly non-fatal: skips cleanly when no `.frbin(.zst)` segments exist or `index.sqlite` is
 * already up-to-date, runs with a sanitized secret-free env, and never throws during shutdown.
 */
export function materializeFlightRecorderSqliteOnExit({
  runDir,
  flightRecorderDir,
  nodeBin = process.execPath,
  listenerDir,
  timeoutMs = 30000,
  onLog,
} = {}) {
  const emit = payload => {
    try { onLog?.(JSON.stringify(payload)); } catch {}
  };
  try {
    const frDir = flightRecorderDir ?? (runDir ? join(runDir, 'flight-recorder') : null);
    if (!frDir || !existsSync(frDir)) {
      emit({ action: 'flight-recorder-index', status: 'skipped', reason: 'no_dir' });
      return { status: 'skipped', reason: 'no_dir', indexed: false };
    }
    const dirStat = lstatSync(frDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      emit({ action: 'flight-recorder-index', status: 'skipped', reason: 'not_regular_dir' });
      return { status: 'skipped', reason: 'not_regular_dir', indexed: false };
    }
    const entries = readdirSync(frDir);
    const segments = [];
    let maxSegMtimeMs = 0;
    for (const name of entries) {
      if (!FLIGHT_RECORDER_SEGMENT_RE.test(name)) continue;
      const segPath = join(frDir, name);
      try {
        const st = lstatSync(segPath);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        segments.push(name);
        if (st.mtimeMs > maxSegMtimeMs) maxSegMtimeMs = st.mtimeMs;
      } catch {
        continue;
      }
    }
    if (segments.length === 0) {
      emit({ action: 'flight-recorder-index', status: 'skipped', reason: 'no_segments' });
      return { status: 'skipped', reason: 'no_segments', indexed: false };
    }
    const dbPath = join(frDir, 'index.sqlite');
    if (existsSync(dbPath)) {
      try {
        const dbStat = lstatSync(dbPath);
        if (dbStat.isFile() && !dbStat.isSymbolicLink() && dbStat.size > 0 && dbStat.mtimeMs >= maxSegMtimeMs) {
          emit({ action: 'flight-recorder-index', status: 'up-to-date', segments: segments.length });
          return { status: 'up-to-date', dbPath, segments: segments.length, indexed: false };
        }
      } catch {
        // Proceed to rebuild if stat failed.
      }
    }
    if (!listenerDir || !existsSync(listenerDir)) {
      emit({ action: 'flight-recorder-index', status: 'skipped', reason: 'no_listener_dir' });
      return { status: 'skipped', reason: 'no_listener_dir', indexed: false };
    }
    const tsModule = join(listenerDir, 'src/searcher/backrun/victim-flight-recorder.ts');
    const jsModule = join(listenerDir, 'dist/searcher/backrun/victim-flight-recorder.js');
    const useTsx = existsSync(tsModule);
    if (!useTsx && !existsSync(jsModule)) {
      emit({ action: 'flight-recorder-index', status: 'skipped', reason: 'no_indexer_module' });
      return { status: 'skipped', reason: 'no_indexer_module', indexed: false };
    }
    const importSpec = useTsx
      ? './src/searcher/backrun/victim-flight-recorder.js'
      : './dist/searcher/backrun/victim-flight-recorder.js';
    const evalCode = [
      `const mod = await import(${JSON.stringify(importSpec)});`,
      'const summary = mod.buildFlightRecorderSqliteIndex(process.env.FR_INDEX_DIR);',
      'console.log(JSON.stringify({ indexedEvents: summary.indexedEvents, distinctTraces: summary.distinctTraces }));',
    ].join(' ');
    const spawnArgs = useTsx
      ? ['--import', 'tsx', '--input-type=module', '-e', evalCode]
      : ['--input-type=module', '-e', evalCode];
    const res = spawnSync(nodeBin, spawnArgs, {
      cwd: listenerDir,
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        SEARCHER_TEST_DISABLE_DOTENV: '1',
        FR_INDEX_DIR: frDir,
      },
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (res.status !== 0) {
      emit({
        action: 'flight-recorder-index',
        status: 'error',
        segments: segments.length,
        exitCode: res.status ?? null,
        signal: res.signal ?? null,
        code: res.error?.code ?? null,
      });
      return {
        status: 'error',
        indexed: false,
        segments: segments.length,
        exitCode: res.status ?? null,
        signal: res.signal ?? null,
      };
    }
    let indexedEvents = null;
    let distinctTraces = null;
    const lines = String(res.stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
    const lastLine = lines.length > 0 ? lines[lines.length - 1] : '';
    try {
      const parsed = JSON.parse(lastLine);
      if (Number.isSafeInteger(parsed?.indexedEvents)) indexedEvents = parsed.indexedEvents;
      if (Number.isSafeInteger(parsed?.distinctTraces)) distinctTraces = parsed.distinctTraces;
    } catch {}
    try {
      if (existsSync(dbPath)) chmodSync(dbPath, 0o600);
    } catch {}
    emit({
      action: 'flight-recorder-index',
      status: 'materialized',
      segments: segments.length,
      indexedEvents,
      distinctTraces,
    });
    return {
      status: 'materialized',
      indexed: true,
      dbPath,
      segments: segments.length,
      indexedEvents,
      distinctTraces,
    };
  } catch (error) {
    emit({
      action: 'flight-recorder-index',
      status: 'error',
      code: error?.code ?? error?.name ?? 'unknown',
    });
    return { status: 'error', indexed: false };
  }
}

async function start(options, profile, release) {
  assert.equal(process.getuid(), 0, 'root required');
  assert.equal(profile.runs, MANUAL_RUNS, 'cleanup is limited to the manual-live runs directory');
  const isSql = Boolean(release.ready24);
  const strategy = options.strategy ?? 'blockscan';
  const pammOverlay = options.pammOverlay;
  assert(STRATEGIES.includes(strategy), 'invalid strategy');
  const resumePrices = isSql ? resolveResumePrices(release, options.resumePrices) : options.resumePrices;
  if (isSql) {
    makeRunConfig(profile, join(profile.runs, 'preflight'), release, { resumePrices, strategy, pammOverlay });
  } else if (release.scopedResume) {
    makeRunConfig(release.config, profile, join(profile.runs, 'preflight'),
      options.resumePrices, options.profitMode, options.catchupSource, strategy, pammOverlay);
  }
  assertNoSearcher(); assert(!existsSync(MARKER), 'existing live marker: review active owner first');
  const check = await inspector(profile, isSql ? release : release.scopedResume, resumePrices);
  try {
    const received = await receiveKey();
    const key = received.owner;
    assert.equal(new check.ethers.Wallet(key).address.toLowerCase(), profile.wallet.toLowerCase(), 'signer mismatch');
    const { credentialFileRecord, enabledOptionalSources, disabledOrderflowSources } =
      resolveEnabledOrderflowSourcesFromReceivedCredentials(strategy, received, {
        requestedOptionalSources: options.selectedOptionalSources ?? [],
        disabledOrderflowSources: options.disabledOrderflowSources ?? [],
      });
    if (isSql || release.scopedResume) {
      buildRunConfigForStartAndSupervise({
        isSql,
        profile,
        release,
        run: join(profile.runs, 'preflight'),
        resumePrices: isSql ? resumePrices : options.resumePrices,
        profitMode: options.profitMode,
        catchupSource: options.catchupSource,
        strategy,
        pammOverlay,
        enabledOptionalSources,
        disabledOrderflowSources,
      });
    }
    // Repeat after network/human input waits; never clean while a previous supervisor is starting/stopping.
    assertNoSearcher(); assert(!existsSync(MARKER), 'existing live marker');
    const service = spawnSync('/usr/bin/systemctl', ['show', UNIT, '-p', 'MainPID', '-p', 'ActiveState'],
      { encoding: 'utf8', timeout: 10000 });
    assert.equal(service.status, 0, 'cannot establish previous service state');
    assert(service.stdout.split('\n').includes('MainPID=0') &&
      service.stdout.split('\n').includes('ActiveState=inactive'), 'previous service is not inactive');
    const runId = 'live-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
    const run = join(profile.runs, runId); mkdirSync(run, { mode: 0o700 });
    const disk = statfsSync(profile.runs);
    const cleanup = cleanupOldRunLogs(profile.runs, run, { apply: disk.bavail * disk.bsize < 4 * 1024 ** 3 });
    console.log(JSON.stringify({ oldRunCleanup: true, deletedFiles: cleanup.deletedFiles,
      deletedBytes: cleanup.deletedBytes, deletedAllocatedBytes: cleanup.deletedAllocatedBytes, audit: cleanup.audit }));
    // Cleanup may recover a low disk, but it never bypasses the existing startup/renewal disk guards.
    assertStartDisk(profile.runs);
    const credential = '/run/' + runId + '.credential.json';
    exclusiveJson(credential, credentialFileRecord);
    try {
      if (!isSql) {
        copyFileSync(profile.ready, join(run, 'checkpoint.json'), constants.COPYFILE_EXCL);
        assert.equal(shaFile(join(run, 'checkpoint.json')), release.readySha256);
        if (release.scopedResume) {
          const directory = join(run, 'price-continuation');
          mkdirSync(directory, { mode: 0o700 });
          for (const [name, digest] of release.files) {
            if (!name.startsWith('resume/')) continue;
            const file = name.slice('resume/'.length);
            assert(/^[a-zA-Z0-9.-]+$/.test(file));
            const target = join(directory, file);
            copyFileSync(join(profile.release, name), target, constants.COPYFILE_EXCL);
            assert.equal(shaFile(target), digest, 'copied journal changed');
          }
        }
      }
      exclusiveJson(join(run, 'request.json'), {
        schemaVersion: 1, runId, profilePath: options.profile,
        profileSha256: sha(readFileSync(options.profile)), releaseSha256: profile.releaseSha256,
        blocks: options.blocks, resumePrices: resumePrices ?? null,
        profitMode: isSql ? SQL_PROFIT_MODE : (options.profitMode ?? 'positive-ev'),
        catchupSource: options.catchupSource ?? 'rpc', strategy,
        ...(pammOverlay === undefined ? {} : { pammOverlay }),
        ...(enabledOptionalSources.length > 0 ? { enabledOptionalSources } : {}),
        ...(disabledOrderflowSources.length > 0 ? { disabledOrderflowSources } : {}),
        ...(isSql ? { inputSha256: release.ready24.inputSha256 } : {}),
        credentialName: 'owner', userInitiated: true, requestedAt: new Date().toISOString(),
      });
      exclusiveJson(
        join(run, 'config.json'),
        buildRunConfigForStartAndSupervise({
          isSql,
          profile,
          release,
          run,
          resumePrices: isSql ? resumePrices : options.resumePrices,
          profitMode: options.profitMode,
          catchupSource: options.catchupSource,
          strategy,
          pammOverlay,
          enabledOptionalSources,
          disabledOrderflowSources,
        }),
      );
      const result = spawnSync('/usr/bin/systemd-run', ['--quiet', '--collect', '--unit=' + UNIT,
        '--property=Restart=no', '--property=Type=exec', '--property=RuntimeMaxSec=43200',
        '--property=TimeoutStopSec=75', '--property=KillMode=control-group', '--property=UMask=0077',
        // 33.6 GiB host: reserve ~9.6 GiB for the OS/node services and allow 24 GiB
        // inside this service for Reth MDBX mmap page cache, JS heap and native buffers.
        '--property=MemoryMax=24G', '--property=MemorySwapMax=0', '--property=OOMScoreAdjust=-900',
        '--property=LoadCredential=owner:' + credential,
        profile.node, '--max-old-space-size=4096', join(profile.release, 'bounded-live-launcher.mjs'), '--supervise', '--profile', options.profile, '--run', run],
        { encoding: 'utf8', timeout: 15000 });
      assert.equal(result.status, 0, 'supervisor did not start');
      console.log(JSON.stringify({
        requested: true, unit: UNIT, run, blocks: options.blocks,
        ...(isSql ? { resumePrices, strategy, permitMode: permitModeForStrategy(strategy) } : {}),
        automaticRestart: false,
      }));
    } finally {
      // Type=exec returns only after systemd loaded its private credential copy.
      // Its copy is removed by systemd even if the supervisor fails before JS cleanup.
      if (existsSync(credential)) unlinkSync(credential);
    }
  } finally { check.provider.destroy(); }
}

async function supervise(options, profile, release) {
  const run = options.run;
  const isSql = Boolean(release.ready24);
  assert.equal(dirname(run), profile.runs); assert.equal(realpathSync(run), run);
  const request = json(join(run, 'request.json'));
  assert.equal(request.profileSha256, sha(readFileSync(options.profile)));
  assert.equal(request.releaseSha256, profile.releaseSha256);
  assert.equal(request.credentialName, 'owner');
  assert.equal(join(profile.runs, request.runId), run);
  const strategy = request.strategy ?? 'blockscan';
  const pammOverlay = request.pammOverlay;
  assert(STRATEGIES.includes(strategy), 'invalid strategy');
  assert.equal(request.userInitiated, true);
  if (isSql) {
    assert(Number.isSafeInteger(request.blocks) && request.blocks >= 1 && request.blocks <= SQL_BLOCKS);
    assert.equal(request.profitMode, SQL_PROFIT_MODE);
    assert.equal(request.catchupSource, 'rpc');
    assert.equal(request.inputSha256, release.ready24.inputSha256);
  }
  assert(!existsSync(join(run, 'run-contract.json')), 'a run cannot be started twice');
  assertNoSearcher(); assert(!existsSync(MARKER), 'existing live marker');
  let child, check, window, timer, hardTimer, killTimer, expiryTimer, fd, markerContent, stopping = false, reason = null;
  let stopDetails = null, headVerifyInFlight = false;
  let sharedCacheCtx = null, caughtUpCachePersisted = false;
  const logSharedCache = msg => {
    try {
      if (fd !== undefined) writeFileSync(fd, '[launcher/shared-startup-cache] ' + msg + '\n');
    } catch {}
  };
  const memoryBaseline = readMemoryState();
  const permitPath = join(run, 'permit.json');
  const record = (name, value) => exclusiveJson(join(run, name + '.json'), value);
  const stop = why => {
    if (stopping) return; stopping = true;
    const memory = readMemoryState();
    reason = classifyStopReason(why, memoryBaseline, memory);
    let revokeFailed = false;
    try { if (window) writeAtomic(permitPath, window.stop()); }
    catch {
      revokeFailed = true;
      // Missing permit also denies every captured guard; stopping must never reject a timer callback.
      try { unlinkSync(permitPath); } catch { /* The child is killed immediately below. */ }
    }
    try { child?.kill(revokeFailed ? 'SIGKILL' : 'SIGTERM'); } catch { /* Already gone. */ }
    try { record('stop-reason', { reason, requestedReason: why, details: stopDetails, memoryBaseline, memory }); } catch {}
    // Permit was already revoked above. Only data persistence/draining gets
    // this grace period; trading authority is never extended.
    killTimer = setTimeout(() => { try { child?.kill('SIGKILL'); } catch { /* Already gone. */ } }, 60000);
  };
  const onSignal = signal => { stopDetails = { phase: 'supervisor_signal', signal: signal ?? null }; stop('supervisor_signal'); };
  const checkPermitExpiry = () => {
    if (stopping) return true;
    if (Date.now() < window.permit.validUntilMs) return false;
    stopDetails = { phase: 'permit_expiry', validUntilMs: window.permit.validUntilMs };
    stop('permit_expired');
    return true;
  };
  const armPermitExpiry = () => {
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(() => {
      if (!checkPermitExpiry()) armPermitExpiry();
    }, Math.max(0, window.permit.validUntilMs - Date.now()));
  };
  process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal);
  try {
    const resumePrices = isSql ? resolveResumePrices(release, request.resumePrices) : undefined;
    if (isSql) assert(request.resumePrices === undefined || request.resumePrices === resumePrices, 'resumePrices mismatch');
    const enabledOptionalSources = Array.isArray(request.enabledOptionalSources)
      ? request.enabledOptionalSources
      : [];
    const disabledOrderflowSources = Array.isArray(request.disabledOrderflowSources)
      ? request.disabledOrderflowSources
      : [];
    const config = buildRunConfigForStartAndSupervise({
      isSql,
      profile,
      release,
      run,
      resumePrices: isSql ? resumePrices : (request.resumePrices ?? undefined),
      profitMode: request.profitMode ?? 'positive-ev',
      catchupSource: request.catchupSource ?? 'rpc',
      strategy,
      pammOverlay,
      enabledOptionalSources,
      disabledOrderflowSources,
    });
    assert.deepEqual(config, json(join(run, 'config.json')));
    assert(config.SEARCHER_CREDIT_LIVE_MARKER_PATH === permitPath || !existsSync(config.SEARCHER_CREDIT_LIVE_MARKER_PATH));
    if (isSql) verifySqlTables(release, shaFile);
    else assert.equal(shaFile(config.SEARCHER_UNIVERSE_REBUILD_CHECKPOINT_PATH), release.readySha256);
    privateRegular(profile.rpcFile);
    fd = openSync(join(run, 'live.log'), 'wx', 0o600);
    let runReady;
    if (isSql) {
      if (resumePrices === '1') {
        assert.equal(release.priceSource, 'shared-live-journal', 'resumed continuation requires shared-live-journal');
      } else if (release.priceSource === 'native-fresh') {
        assert(!existsSync(config.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR), 'new run must have an empty price journal');
      }
      check = await inspector(profile, release, resumePrices);
      if (resumePrices === '1') {
        assert.equal(check.journal?.status, 'ready', 'shared live continuation journal is not ready; pass --fresh-prices');
        seedBindingsCacheFromContinuation(
          config.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR,
          config.SEARCHER_PROGRAM_BINDINGS_CACHE_FILE,
        );
      }
      record('sql-intake', {
        path: config.SEARCHER_SQL_LIVE_INPUT_PATH,
        sha256: config.SEARCHER_SQL_LIVE_INPUT_SHA256,
        mode: release.priceSource,
        resumePrices,
        strategy,
        journalHeadSequence: check.journal?.headSequence ?? 0,
        expectedTip: check.journal?.tip ?? null,
        receipt: null,
      });
    } else {
      // The scoped receiver verifies the original Ready's exact Family proofs and
      // graph before restoring. Re-activating it here changes the sealed identity.
      runReady = release.scopedResume
        ? { generation: release.readyGeneration, readySha256: release.readySha256 }
        : await prepareRunReady({profile,release,config,run,
          onChild: value => { child = value; }, log: text => writeFileSync(fd,text)});
      record('ready-activation', runReady);
      assert(!stopping, 'stopped during Ready activation');
      check = await inspector(profile, release.scopedResume);
    }
    const credentialDirectory = process.env.CREDENTIALS_DIRECTORY;
    assert.equal(credentialDirectory, '/run/credentials/' + UNIT);
    const credential = join(credentialDirectory, request.credentialName);
    privateRegular(credential);
    const credentialValue = json(credential);
    const {
      owner: secret,
      mevBlockerKey,
      credentialEnv,
    } = resolveSupervisorOrderflowCredentials(strategy, credentialValue, enabledOptionalSources, disabledOrderflowSources);
    assert.equal(new check.ethers.Wallet(secret).address.toLowerCase(), profile.wallet.toLowerCase());
    if (isSql) verifySqlTables(release, shaFile);
    else assert.equal(shaFile(config.SEARCHER_UNIVERSE_REBUILD_CHECKPOINT_PATH), runReady.readySha256);
    assert(!stopping, 'stopped during preflight');
    const now = Date.now();
    window = isSql
      ? new RunWindow({
          runId: request.runId, profile, blocks: request.blocks, balance: check.balance, now,
          profitMode: config.SEARCHER_BLOCKSCAN_PROFIT_MODE, ready: release.ready24, pin: check.startupPin,
          resumePrices, expectedTip: check.journal?.tip ?? null,
          expectedIdentity: check.journal?.identity ?? null,
          strategy,
        })
      : new RunWindow({
          runId: request.runId, profile, blocks: request.blocks, balance: check.balance, now,
          profitMode: config.SEARCHER_BLOCKSCAN_PROFIT_MODE, scopedResume: release.scopedResume, strategy,
        });
    exclusiveJson(permitPath, window.permit);
    armPermitExpiry();
    markerContent = JSON.stringify({ runId: request.runId, permitPath });
    writeFileSync(MARKER, markerContent, { flag: 'wx', mode: 0o600 });
    record('run-contract', buildRunContractRecord({
      isSql,
      request,
      profile,
      release,
      window,
      config,
      check,
      strategy,
      resumePrices,
      runReady,
      now,
    }));
    const env = buildLaunchedSearcherEnv({
      run,
      config,
      check,
      secret,
      credentialEnv,
      release,
      isSql,
      runReady,
    });
    if (isSql && config.SEARCHER_SQL_LIVE_INPUT_SHA256) {
      const cacheEnv = { ...config, ...process.env };
      if (isSharedStartupCacheEnabled(cacheEnv, config)) {
        sharedCacheCtx = {
          sharedCacheRoot: join(dirname(profile.runs), 'shared-startup-cache'),
          runsRoot: profile.runs,
          runDir: run,
          sqlInputSha256: config.SEARCHER_SQL_LIVE_INPUT_SHA256,
          env: cacheEnv,
          onLog: logSharedCache,
        };
        try {
          seedSharedStartupCaches(sharedCacheCtx);
        } catch (error) {
          logSharedCache('seed error: ' + (error?.code ?? error?.name ?? 'unknown'));
        }
      } else {
        logSharedCache(JSON.stringify({ action: 'init', status: 'disabled' }));
      }
    }
    child = spawn(profile.node, ['--expose-gc', '--max-old-space-size=11264', '--max-semi-space-size=128', '--import', 'tsx', 'src/searcher/main.ts'],
      { cwd: join(profile.release, 'runtime/listener'), env, stdio: ['ignore', 'pipe', 'pipe'] });
    record('process', {
      pid: child.pid, unit: UNIT, ...(isSql ? { strategy } : {}), startedAt: new Date().toISOString(),
    });
    const redact = line => redactLauncherLine(line, {
      secret,
      endpoint: check.endpoint,
      wsEndpoint: check.wsEndpoint,
      publicMempoolWsEndpoint: check.publicMempoolWsEndpoint,
      mevBlockerKey,
      credentialEnv,
    });
    for (const input of [child.stdout, child.stderr]) {
      createInterface({ input }).on('line', line => {
        try {
          writeFileSync(fd, redact(line) + '\n');
          if (checkPermitExpiry()) return;
          const observed = window.observe(line, isSql ? Date.now() : runReady.generation);
          if (
            sharedCacheCtx &&
            !caughtUpCachePersisted &&
            line.includes('[searcher/live-continuation]') &&
            (line.includes('"phase":"caught-up"') || /"phase"\s*:\s*"caught-up"/.test(line))
          ) {
            caughtUpCachePersisted = true;
            try {
              persistSharedStartupCaches(sharedCacheCtx);
            } catch (error) {
              logSharedCache('caught-up persist error: ' + (error?.code ?? error?.name ?? 'unknown'));
            }
          }
          if (isSql && observed?.verifyHead && !headVerifyInFlight) {
            headVerifyInFlight = true;
            const proposal = observed.verifyHead;
            check.provider.getBlock('latest').then(
              latest => {
                headVerifyInFlight = false;
                if (stopping || checkPermitExpiry()) return;
                try {
                  assert(
                    latest && Number.isSafeInteger(latest.number) && typeof latest.hash === 'string',
                    'missing latest block',
                  );
                  const confirmed = window.confirmHead(
                    proposal,
                    { number: latest.number, hash: latest.hash },
                    Date.now(),
                  );
                  if (confirmed?.activated) {
                    writeAtomic(permitPath, window.permit);
                    record('window', confirmed);
                  }
                } catch (error) {
                  stopDetails = { ...failureEvidence(error, 'confirm_canonical_head'), proposal };
                  stop('observer_failed');
                }
              },
              error => {
                headVerifyInFlight = false;
                if (stopping) return;
                stopDetails = { ...failureEvidence(error, 'fetch_canonical_head'), proposal };
                stop('observer_failed');
              },
            );
          } else if (!isSql && observed?.activated) {
            writeAtomic(permitPath, window.permit); record('window', observed);
          }
          if (observed?.completed) stop('completed_source_window');
        } catch (error) {
          stopDetails = {
            ...failureEvidence(error, 'observe_searcher_output'),
            ...(!isSql ? {
              expectedReadyGeneration: runReady.generation,
              observedReadyGeneration: /strict ready catalog loaded: generation=(\d+)/.exec(line)?.[1] ?? null,
            } : {}),
            lineSha256: sha(redact(line)),
          };
          stop('observer_failed');
        }
      });
    }
    // Sequential renewal; the independent expiry timer stops the run even if an RPC never settles.
    // readWalletBalance owns the end-to-end deadline and cancels the socket, so
    // a timed-out attempt cannot stay alive next to its own retry.
    const renew = async () => {
      let phase = 'node_marker';
      const startedAt = Date.now();
      try {
        if (checkPermitExpiry()) return;
        try { writeAtomic(join(run, 'health.json'), readMemoryState()); } catch {}
        assert.equal(readFileSync(MARKER, 'utf8'), markerContent);
        phase = 'credit_marker';
        assert(config.SEARCHER_CREDIT_LIVE_MARKER_PATH === permitPath || !existsSync(config.SEARCHER_CREDIT_LIVE_MARKER_PATH));
        phase = 'disk_space';
        const disk = statfsSync(run); assert(disk.bavail * disk.bsize >= 2 * 1024 ** 3);
        phase = 'wallet_balance_rpc';
        const rpcStartedAt = Date.now();
        let balance;
        try {
          balance = await readWalletBalance(check.endpoint, profile.wallet, RENEW_RPC_DEADLINE_MS);
        } catch (error) {
          // A refused or slow read is throughput pressure, not a safety
          // violation: retry inside the permit. The independent expiry timer
          // still fails closed if renewal never lands, a permanent answer
          // (bad credentials, malformed balance) stops immediately, and every
          // non-RPC phase above stays fatal.
          if (stopping) return;
          const retryable = retryableBalanceFailure(error);
          recordRenewal(run, { at: new Date().toISOString(), phase, ok: false, retryable,
            rpcElapsedMs: Date.now() - rpcStartedAt, deadlineMs: RENEW_RPC_DEADLINE_MS,
            evidence: failureEvidence(error, phase) });
          if (!retryable) { stopDetails = failureEvidence(error, phase); stop('renewal_safety_failed'); return; }
          if (checkPermitExpiry()) return;
          timer = setTimeout(renew, RENEW_RETRY_MS);
          return;
        }
        recordRenewal(run, { at: new Date().toISOString(), phase, ok: true,
          rpcElapsedMs: Date.now() - rpcStartedAt, deadlineMs: RENEW_RPC_DEADLINE_MS });
        if (checkPermitExpiry()) return;
        phase = 'permit_limits';
        const permit = window.renew(Date.now(), balance);
        phase = 'permit_write';
        writeAtomic(permitPath, permit);
        armPermitExpiry();
        recordRenewal(run, { at: new Date().toISOString(), phase: 'renewed', ok: true,
          elapsedMs: Date.now() - startedAt, validUntilMs: permit.validUntilMs });
        timer = setTimeout(renew, RENEW_INTERVAL_MS);
      } catch (error) {
        if (stopping) return;
        stopDetails = failureEvidence(error, phase); stop('renewal_safety_failed');
      }
    };
    timer = setTimeout(renew, 3000);
    hardTimer = setTimeout(() => stop('wall_limit'), WALL_MS);
    const ended = await new Promise((resolveResult, reject) => {
      child.once('close', (code, signal) => resolveResult({ code, signal })); child.once('error', reject);
    });
    if (!stopping) {
      stopDetails = {
        phase: 'searcher_exit',
        ...ended,
        ...(ended.code === EXIT_CONTINUATION_MISMATCH
          ? { actionRequired: 'rerun with --fresh-prices (L0 pricing kernel changed or continuation lag exceeded limit)' }
          : {}),
      };
    }
    const exitReason =
      ended.code === EXIT_CONTINUATION_MISMATCH
        ? 'continuation_mismatch_requires_fresh_prices'
        : ended.signal
          ? 'searcher_signal'
          : 'searcher_exited';
    stop(reason ?? exitReason);
    if (ended.code === EXIT_CONTINUATION_MISMATCH) {
      console.error(
        'Live continuation mismatch or catch-up window exceeded (exit 78). Re-run explicitly with --fresh-prices to rebuild baseline.',
      );
    }
    record('ended', {
      ...ended, reason, details: stopDetails, first: window.first, last: window.last,
      ...(isSql ? { strategy } : {}), at: new Date().toISOString(),
    });
    if (ended.code === EXIT_CONTINUATION_MISMATCH) process.exitCode = EXIT_CONTINUATION_MISMATCH;
    else if (reason !== 'completed_source_window') process.exitCode = 1;
  } catch (error) {
    if (!stopping) stopDetails = failureEvidence(error, 'supervisor');
    stop('supervisor_failed');
    if (!existsSync(join(run, 'ended.json'))) {
      record('ended', { reason, details: stopDetails, ...(isSql ? { strategy } : {}), at: new Date().toISOString() });
    }
    process.exitCode = 1;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await new Promise(done => {
        const timeout = setTimeout(done, 2000);
        child.once('close', () => { clearTimeout(timeout); done(); });
      });
    }
    if (sharedCacheCtx) {
      try {
        persistSharedStartupCaches(sharedCacheCtx);
      } catch (error) {
        logSharedCache('shutdown persist error: ' + (error?.code ?? error?.name ?? 'unknown'));
      }
    }
    materializeFlightRecorderSqliteOnExit({
      runDir: run,
      nodeBin: profile.node,
      listenerDir: join(profile.release, 'runtime/listener'),
      onLog: msg => {
        try {
          if (fd !== undefined) writeFileSync(fd, '[launcher/flight-recorder-index] ' + msg + '\n');
        } catch {}
      },
    });
    clearTimeout(timer); clearTimeout(hardTimer); clearTimeout(killTimer); clearTimeout(expiryTimer);
    check?.provider.destroy();
    if (markerContent && existsSync(MARKER) && readFileSync(MARKER, 'utf8') === markerContent) unlinkSync(MARKER);
    if (fd !== undefined) closeSync(fd);
    process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal);
  }
}

export async function main(args) {
  const options = parseArguments(args);
  if (options.mode === 'stop') {
    if (options.releasePin !== undefined) assert.equal(json(options.profile).releaseSha256, options.releasePin);
    const result = spawnSync('/usr/bin/systemctl', ['stop', UNIT], { stdio: 'ignore', timeout: 90000 });
    assert.equal(result.status, 0, 'stop failed'); console.log('Stopped the bounded session; no next run scheduled.'); return;
  }
  if (options.mode === 'status') {
    const result = spawnSync('/usr/bin/systemctl', ['show', UNIT, '-p', 'ActiveState', '-p', 'SubState', '-p', 'MainPID'], { encoding: 'utf8' });
    console.log(result.stdout.trim()); return;
  }
  const profile = json(options.profile);
  if (options.mode !== 'supervise' && options.releasePin !== undefined) {
    assert.equal(profile.releaseSha256, options.releasePin);
  }
  const release = verifyRelease(profile, options.mode !== 'broadcast');
  assert.equal(realpathSync(process.argv[1]), join(profile.release, 'bounded-live-launcher.mjs'), 'entry point differs from configured release');
  if (options.mode === 'supervise') return supervise(options, profile, release);
  assertNoSearcher(); assert(!existsSync(MARKER), 'existing live marker');
  if (options.mode === 'broadcast') return start(options, profile, release);
  assert.equal(profile.runs, MANUAL_RUNS);
  const isSql = Boolean(release.ready24);
  const strategy = options.strategy ?? 'blockscan';
  const resumePrices = isSql ? resolveResumePrices(release, options.resumePrices) : undefined;
  let preflightCfg;
  if (isSql) {
    preflightCfg = buildRunConfigForStartAndSupervise({
      isSql: true,
      profile,
      release,
      run: join(profile.runs, 'preflight'),
      resumePrices,
      strategy,
      pammOverlay: options.pammOverlay,
      enabledOptionalSources: options.selectedOptionalSources ?? [],
      disabledOrderflowSources: options.disabledOrderflowSources ?? [],
    });
  } else if (release.scopedResume) {
    buildRunConfigForStartAndSupervise({
      isSql: false,
      profile,
      release,
      run: join(profile.runs, 'preflight'),
      resumePrices: options.resumePrices,
      profitMode: options.profitMode,
      catchupSource: options.catchupSource,
      strategy,
      pammOverlay: options.pammOverlay,
      enabledOptionalSources: options.selectedOptionalSources ?? [],
      disabledOrderflowSources: options.disabledOrderflowSources ?? [],
    });
  }
  const cleanup = cleanupOldRunLogs(profile.runs);
  const check = await inspector(profile, isSql ? release : release.scopedResume, resumePrices);
  try {
    console.log(JSON.stringify(isSql ? {
      checkOnly: true, signing: false, broadcast: false, head: check.head,
      preflightPart: 'ready24-bounded-operator', launchReady: true, blocks: options.blocks,
      strategy, permitMode: permitModeForStrategy(strategy),
      walletBalanceWei: check.balance.toString(), release: profile.release,
      executor: profile.executor, executorCodeHash: profile.executorCodeHash,
      botvmRawEntry: true, bribeMode: 'coinbase-transfer', nativeCoinbaseSweep: true,
      profitMode: SQL_PROFIT_MODE, catchupSource: 'rpc',
      bribeBasis: 'positive-ev-after-gas-only', bribeBps: 9900, bribeGasBasis: 'measured-gas',
      gasLimitBufferBps: 3000, nodeHeapMiB: 11264, serviceMemoryMaxGiB: 24,
      ready24: release.ready24, releaseSha256: profile.releaseSha256, sourceBundleSha256: release.sourceBundleSha256,
      priceSource: release.priceSource, resumePrices,
      continuationIdentity: release.continuationIdentity ?? null,
      continuationDir: preflightCfg.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR,
      restoredSourceBlock: resumePrices === '1' ? check.journal?.tip?.number ?? null : null,
      journalStatus: check.journal?.status ?? null, journalHeadSequence: check.journal?.headSequence ?? null,
      journalIdentity: check.journal?.identity ?? null,
      receipt: null,
      startupLimitSeconds: SQL_STARTUP_MS / 1000, formalLimitSeconds: SQL_FORMAL_MS / 1000,
      idleLimitSeconds: SQL_IDLE_MS / 1000, automaticRestart: false,
      referenceWethInput: '0.02', rpcTransportMaxConcurrency: 96, rustEnumeration: true,
      maxCandidates: 256, solverTopKAfterP: 32, earlySubmit: true, refineCandidates: 512,
      maxPrefixDrawdownBps: 100, activeSelectors: check.readiness.activeCount,
      acceptanceAnchor: check.readiness.tableAnchorBlock,
      oldRunCleanup: { mode: 'preview', eligibleFiles: cleanup.files.length,
        eligibleAllocatedBytes: cleanup.eligibleAllocatedBytes, skipped: cleanup.skipped },
    } : {
      checkOnly: true, signing: false, broadcast: false, head: check.head,
      blocks: options.blocks, walletBalanceWei: check.balance.toString(), release: profile.release,
      profitMode: options.profitMode ?? 'positive-ev',
      catchupSource: options.catchupSource ?? 'rpc',
      strategy,
      bribeBasis: options.profitMode === 'positive-gross-profit' ? 'positive-ev-after-gas-first; gross-before-gas-fallback' : 'profit-after-gas',
      bribeBps: 9900, bribeGasBasis: 'measured-gas', gasLimitBufferBps: 3000,
      nodeHeapMiB: 11264, serviceMemoryMaxGiB: 24,
      readyGeneration: release.readyGeneration, readyReused: true, automaticRestart: false,
      oldRunCleanup: { mode: 'preview', eligibleFiles: cleanup.files.length,
        eligibleAllocatedBytes: cleanup.eligibleAllocatedBytes, skipped: cleanup.skipped },
    }));
  } finally { check.provider.destroy(); }
}

if (process.argv[1] && pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => { console.error('Bounded launcher check failed; no credential details printed.'); process.exitCode = 1; });
}
