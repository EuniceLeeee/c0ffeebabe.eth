import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import {
  EXIT_CONTINUATION_MISMATCH,
  PAMM_OVERLAY_MODES,
  PRODUCTION_LIVE_STRATEGY_MATRIX,
  RunWindow,
  SHARED_STARTUP_CACHE_DIR,
  SHARED_STARTUP_CACHE_FILES,
  STRATEGIES,
  buildRunConfigForStartAndSupervise,
  classifyStopReason,
  evaluateContinuationJournalCompatibility,
  failureEvidence,
  isSharedStartupCacheEnabled,
  makeRunConfig,
  parseArguments,
  parseRpcFileEndpoints,
  permitModeForStrategy,
  persistSharedStartupCaches,
  readWalletBalance,
  receiveKey,
  redactLauncherLine,
  resolveResumePrices,
  resolveStrategyPammOverlayMode,
  seedSharedStartupCaches,
  shaFile,
  strategyRequiresMevBlockerKey,
  verifyLaunchProtocolAcceptance,
} from './bounded-live-launcher.mjs';
import { SqlPublications } from './sql-live-policy.mjs';
import { buildFreshBoundaryTestSource } from './package-manual-live-release.mjs';
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_CODE_HASH,
  PRODUCTION_BOTVM_OWNER,
  resolveEnabledOrderflowSourcesFromReceivedCredentials,
  resolveSupervisorOrderflowCredentials,
} from './production-startup-package.mjs';
import { computeFamilySemanticDigest, writeAcceptanceReceiptAtomic } from './protocol-acceptance-guard.mjs';
import {
  CLOUD_LIVE_STRATEGIES,
  CLOUD_LIVE_STRATEGY_MATRIX,
  CLOUD_PAMM_OVERLAY_MODES,
  parseClientArgs,
  resolveClientPammOverlayMode,
  strategyRequiresMevBlockerKey as clientRequiresMevBlockerKey,
} from './cloud-live.mjs';
import { captureBoundedLiveSession } from '../listener/src/shared/bounded-live-session.ts';

const profile = { wallet: '0x' + '1'.repeat(40), executor: '0x' + '2'.repeat(40), release: '/release' };
const baseConfig = {
  SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT: '0.02', SEARCHER_BLOCKSCAN_MAX_CANDIDATES: '10',
  SEARCHER_BLOCKSCAN_REFINE_CANDIDATES: '512', SEARCHER_BLOCKSCAN_SINGLE_FUNDING_ENABLED: '1',
  SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER: '1',
};
const baseline = 2500000000000000n;
test('startup catchup defaults to RPC and rejects BigQuery project-wide', () => {
  for (const parse of [parseArguments, parseClientArgs]) {
    assert.equal(parse(['--catchup-source', 'rpc']).catchupSource, 'rpc');
    assert.throws(() => parse(['--catchup-source', 'bigquery']), /BIGQUERY_PROHIBITED/);
    assert.throws(() => parse(['--catchup-source', 'invalid']));
    assert.throws(() => parse(['--stop', '--catchup-source', 'rpc']));
    assert.throws(() => parse(['--catchup-source', 'rpc', '--catchup-source', 'rpc']));
  }
  const normal = makeRunConfig(baseConfig, profile, '/runs/test', '1');
  const rpc = makeRunConfig(baseConfig, profile, '/runs/test', '1', 'positive-ev', 'rpc');
  assert.equal(normal.SEARCHER_BLOCKSCAN_STARTUP_CATCHUP_SOURCE, 'rpc');
  assert.deepEqual(rpc, normal);
  assert.throws(() => makeRunConfig(baseConfig, profile, '/runs/test', '1', 'positive-ev', 'bigquery'), /BIGQUERY_PROHIBITED/);
});
test('live release uses both shared revert filters, no repeated pools, and protocol-only token reentry', () => {
  const config = makeRunConfig({ ...baseConfig, SEARCHER_BLOCKSCAN_ALLOW_REPEATED_POOLS_ENABLED: '1',
    SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER: '0' }, profile, '/runs/test', '1');
  assert.equal(config.SEARCHER_BLOCKSCAN_ALLOW_REPEATED_POOLS_ENABLED, '0');
  assert.equal(config.SEARCHER_BLOCKSCAN_ALLOW_REPEATED_TOKENS_ENABLED, '0');
  assert.equal(config.SEARCHER_BLOCKSCAN_ALLOW_PROTOCOL_REPEATS_ENABLED, '1');
  assert.equal(config.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER, '1');
  assert.equal(config.SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER, '1');
});
const fresh = (id = 'run-1', blocks = 2500) => new RunWindow({ runId: id, profile, blocks, balance: baseline, now: 100000 });
function activate(window, source = 100) {
  window.observe('[searcher/live] mode=live-submit', 6);
  window.observe('[searcher/live] strict ready catalog loaded: generation=6 valid', 6);
  window.observe('[searcher/blockscan-activity-range] ' + JSON.stringify({ sourceBlock: source, transitions: 1 }), 6);
  return window.observe(JSON.stringify({ type: 'block_scan_timing', source_block: source, stages: { state: { status: 'ran' } } }), 6);
}

test('stop attribution requires new kernel OOM evidence and never exposes raw RPC error text', () => {
  const baseline = { events: { oom_kill: 3 } };
  assert.equal(classifyStopReason('supervisor_signal', baseline, { events: { oom_kill: 4 } }), 'memory_oom_kill');
  assert.equal(classifyStopReason('supervisor_signal', baseline, baseline), 'supervisor_signal');
  assert.equal(classifyStopReason('searcher_signal', {}, { events: { oom_kill: 4 } }), 'searcher_signal');
  const evidence = failureEvidence(Object.assign(new Error('secret RPC URL and payload'),
    { code: 'SERVER_ERROR', status: 429 }), 'wallet_balance_rpc');
  assert.deepEqual(evidence, { phase: 'wallet_balance_rpc', name: 'Error', code: 'SERVER_ERROR', httpStatus: 429 });
  assert(!JSON.stringify(evidence).includes('secret'));
});

test('safety RPC may wait 20 seconds inside a 30-second permit', () => {
  const source = readFileSync(new URL('./bounded-live-launcher.mjs', import.meta.url), 'utf8');
  assert.match(source, /req\.timeout = 20000;/);
  const window = fresh();
  assert.equal(window.permit.validUntilMs - window.permit.startedAtMs, 30000);
  assert.equal(window.renew(120000, baseline).validUntilMs, 150000);
  assert.throws(() => window.renew(150000, baseline), /permit expired/);
});

test('default is read-only; explicit bounded block count only', () => {
  assert.equal(parseArguments([]).mode, 'check'); assert.equal(parseClientArgs([]).mode, 'check');
  for (const parse of [parseArguments, parseClientArgs]) {
    assert.equal(parse(['--broadcast']).blocks, 2500);
    assert.equal(parse(['--broadcast', '--blocks', '250']).blocks, 250);
    assert.equal(parse(['--broadcast', '--blocks', '500']).blocks, 500);
    assert.equal(parse(['--broadcast', '--blocks', '3000']).blocks, 3000);
    for (const n of ['0', '-1', '3001', '1.5', '1e3', '3000junk']) assert.throws(() => parse(['--blocks', n]));
    assert.throws(() => parse(['--check', '--broadcast']));
    assert.throws(() => parse(['--broadcast', '--broadcast']));
    assert.throws(() => parse(['--whatever']));
  }
});
test('continuation is explicit, persisted in config, and cannot alter trading guards', () => {
  for (const parse of [parseArguments, parseClientArgs]) {
    assert.equal(parse(['--broadcast', '--blocks', '1250', '--resume-prices', '1']).resumePrices, '1');
    assert.equal(parse(['--resume-prices', '0', '--check']).resumePrices, '0');
    for (const value of ['2', 'true', '']) assert.throws(() => parse(['--resume-prices', value]));
    assert.throws(() => parse(['--resume-prices', '1', '--resume-prices', '0']));
    assert.throws(() => parse(['--stop', '--resume-prices', '1']));
  }
  const run = '/opt/mev-cloud/manual-live/runs/live-fixture';
  const off = makeRunConfig(baseConfig, profile, run, '0');
  const on = makeRunConfig(baseConfig, profile, run, '1');
  assert.equal(on.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR, '/opt/mev-cloud/manual-live/price-continuation');
  assert.deepEqual({ ...on, SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: '0' }, off);
  assert.equal(makeRunConfig(baseConfig, profile, run).SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED, '0');
});
test('fresh 2500 source heights begin AFTER state-ready observation', () => {
  const window = fresh();
  assert.equal(window.permit.status, 'pending');
  assert.deepEqual(activate(window), { activated: true, from: 101, to: 2600, count: 2500 });
  assert.equal(window.permit.firstTargetBlock, 102); assert.equal(window.permit.lastTargetBlock, 2601);
  assert.equal(window.permit.lastTargetBlock - window.permit.firstTargetBlock + 1, 2500);
  const timing = n => JSON.stringify({ type: 'block_scan_timing', source_block: n });
  assert.equal(window.observe(timing(2599), 6), null);
  assert.deepEqual(window.observe(timing(2600), 6), { completed: true });
});
test('3000-height run activates, permits only that target window, and stops at the final source block', () => {
  const run = mkdtempSync(join(tmpdir(), 'mev-launcher-3000-'));
  const oldPath = process.env.SEARCHER_LIVE_SESSION_PATH, oldId = process.env.SEARCHER_LIVE_SESSION_ID;
  const permitPath = join(run, 'permit.json');
  try {
    assert.throws(() => fresh('run-3001', 3001));
    const window = new RunWindow({ runId: 'run-3000', profile, blocks: 3000, balance: baseline, now: Date.now() });
    process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
    process.env.SEARCHER_LIVE_SESSION_ID = 'run-3000';
    assert.deepEqual(activate(window), { activated: true, from: 101, to: 3100, count: 3000 });
    const params = { wallet: profile.wallet, executor: profile.executor, chainId: 1, mode: 'standalone' };
    const save = permit => writeFileSync(permitPath, JSON.stringify(permit), { mode: 0o600 });
    save(window.permit);
    assert(captureBoundedLiveSession({ ...params, targetBlock: 102 }));
    assert(captureBoundedLiveSession({ ...params, targetBlock: 3101 }));
    assert.throws(() => captureBoundedLiveSession({ ...params, targetBlock: 3102 }));
    save({ ...window.permit, maxBlocks: 3001, lastTargetBlock: 3102 });
    assert.throws(() => captureBoundedLiveSession({ ...params, targetBlock: 102 }), /invalid-permit/);
    const timing = n => JSON.stringify({ type: 'block_scan_timing', source_block: n });
    assert.equal(window.observe(timing(3099), 6), null);
    assert.deepEqual(window.observe(timing(3100), 6), { completed: true });
  } finally {
    if (oldPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH; else process.env.SEARCHER_LIVE_SESSION_PATH = oldPath;
    if (oldId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID; else process.env.SEARCHER_LIVE_SESSION_ID = oldId;
    rmSync(run, { recursive: true, force: true });
  }
});
test('positive-gross-profit is explicit per run, keeps 99%, and binds the permit', () => {
  for (const parse of [parseArguments, parseClientArgs]) {
    assert.equal(parse([]).profitMode, undefined);
    assert.equal(parse(['--check', '--profit-mode', 'positive-gross-profit']).profitMode, 'positive-gross-profit');
    for (const mode of ['', 'off', 'net-ev', 'gross-profit']) assert.throws(() => parse(['--profit-mode', mode]));
    assert.throws(() => parse(['--stop', '--profit-mode', 'positive-gross-profit']));
    assert.throws(() => parse(['--profit-mode', 'positive-ev', '--profit-mode', 'positive-gross-profit']));
  }
  const inherited = { ...baseConfig, SEARCHER_BLOCKSCAN_PROFIT_MODE: 'positive-gross-profit' };
  assert.equal(makeRunConfig(inherited, profile, '/runs/test').SEARCHER_BLOCKSCAN_PROFIT_MODE, 'positive-ev');
  const config = makeRunConfig(baseConfig, profile, '/runs/test', undefined, 'positive-gross-profit');
  assert.equal(config.SEARCHER_BLOCKSCAN_PROFIT_MODE, 'positive-gross-profit');
  assert.equal(config.SEARCHER_BRIBE_BPS, '9900');
  assert.equal(config.SEARCHER_BACKRUN_BRIBE_BPS, '9900');
  assert.equal(config.SEARCHER_BRIBE_ALL_ABOVE_GAS, '0');
  assert.equal(config.SEARCHER_EV_GATE, '1');
  assert.equal(config.SEARCHER_PROFIT_HAIRCUT_BPS, '0');
  assert.equal(config.SEARCHER_BRIBE_GAS_BASIS, 'measured-gas');
  const window = new RunWindow({ runId: 'gross-run', profile, blocks: 500, balance: baseline, now: 100000,
    profitMode: config.SEARCHER_BLOCKSCAN_PROFIT_MODE });
  activate(window);
  assert.equal(window.renew(101000, baseline).profitMode, 'positive-gross-profit');
  assert.equal(window.stop().profitMode, 'positive-gross-profit');
});

test('requested 500-source-block run stops at its exact boundary without a restart', () => {
  const window = fresh('run-500', 500);
  assert.deepEqual(activate(window), { activated: true, from: 101, to: 600, count: 500 });
  assert.equal(window.permit.firstTargetBlock, 102); assert.equal(window.permit.lastTargetBlock, 601);
  assert.equal(window.observe('{"type":"block_scan_timing","source_block":599}', 6), null);
  assert.deepEqual(window.observe('{"type":"block_scan_timing","source_block":600}', 6), { completed: true });
  window.stop(); assert.equal(window.permit.status, 'stopped');
});
test('warmup, catchup and failed state preparation do not activate', () => {
  for (const [startup_warm, status, transitions] of [[true, 'ran', 1], [false, 'ran', 2], [false, 'failed', 1]]) {
    const window = fresh();
    window.observe('[searcher/live] mode=live-submit', 6);
    window.observe('[searcher/live] strict ready catalog loaded: generation=6 valid', 6);
    window.observe('[searcher/blockscan-activity-range] {"sourceBlock":100,"transitions":' + transitions + '}', 6);
    assert.equal(window.observe(JSON.stringify({ type: 'block_scan_timing', source_block: 100, startup_warm, stages: { state: { status } } }), 6), null);
    assert.equal(window.permit.status, 'pending');
  }
});
test('second run has independent baseline, permit and counter; no cross-run blacklist path', () => {
  const first = fresh(); activate(first); first.stop();
  const second = fresh('run-2'); assert.equal(second.first, null); assert.equal(second.permit.status, 'pending');
  assert.equal(second.permit.runId, 'run-2');
  const base = baseConfig;
  const a = makeRunConfig(base, profile, '/runs/one'), b = makeRunConfig(base, profile, '/runs/two');
  assert.equal(a.SEARCHER_BLOCKSCAN_STARTUP_CACHE_DIR, b.SEARCHER_BLOCKSCAN_STARTUP_CACHE_DIR);
  assert.equal(a.SEARCHER_BLOCKSCAN_STARTUP_CACHE_NAMESPACE, b.SEARCHER_BLOCKSCAN_STARTUP_CACHE_NAMESPACE);
  assert.notEqual(makeRunConfig(base, { ...profile, release: '/other-release' }, '/runs/two')
    .SEARCHER_BLOCKSCAN_STARTUP_CACHE_NAMESPACE, a.SEARCHER_BLOCKSCAN_STARTUP_CACHE_NAMESPACE);
  assert.equal(a.SEARCHER_LIVE_SESSION_PATH, '/runs/one/permit.json');
  assert.equal(b.SEARCHER_LIVE_SESSION_ID, 'two');
  for (const key of ['SEARCHER_EVENTS_PATH', 'SEARCHER_BLOCKSCAN_ROUTE_EVENTS_PATH', 'SEARCHER_BLOCKSCAN_SOLVER_INPUTS_PATH', 'SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH', 'SEARCHER_UNIVERSE_REBUILD_CHECKPOINT_PATH', 'SEARCHER_ORDERFLOW_JOURNAL_DIR']) assert.notEqual(a[key], b[key]);
  assert.equal(a.SEARCHER_ORDERFLOW_JOURNAL_DIR, '/runs/one/orderflow-journal');
  assert.equal(b.SEARCHER_ORDERFLOW_JOURNAL_DIR, '/runs/two/orderflow-journal');
  assert.equal(a.SEARCHER_BLOCKSCAN_MID_HISTORY_PATH, '');
  assert.equal(makeRunConfig({ ...base, SEARCHER_BLOCKSCAN_MID_HISTORY_PATH: '/old/mids.jsonl' }, profile, '/runs/two')
    .SEARCHER_BLOCKSCAN_MID_HISTORY_PATH, '');
  assert.equal(b.SEARCHER_DRY_RUN_BOTVM_CODE_OVERRIDE, '0');
  assert.equal(b.SEARCHER_DRY_RUN_USE_READY_GENERATION, '0');
  assert.equal(b.SEARCHER_USE_READY_GENERATION, '1');
  assert.equal(b.SEARCHER_BRIBE_BPS, '9900');
  assert.equal(b.SEARCHER_BACKRUN_BRIBE_BPS, '9900');
  assert.equal(b.SEARCHER_BRIBE_ALL_ABOVE_GAS, '0');
  assert.equal(b.SEARCHER_BRIBE_GAS_BASIS, 'measured-gas');
  assert.equal(b.SEARCHER_BLOCKSCAN_MIN_SPREAD_BPS, '10');
  assert.equal(b.SEARCHER_BLOCKSCAN_SOLVER_INPUTS_PATH, '/runs/two/solver-inputs.jsonl');
  assert.equal(b.SEARCHER_BLOCKSCAN_SOLVER_INPUTS_MAX_BYTES, String(10 * 1024 ** 3));
  assert.equal(b.SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT, '0.02');
  assert.equal(b.SEARCHER_BLOCKSCAN_MAX_CANDIDATES, '10');
  assert.equal(b.SEARCHER_BLOCKSCAN_REFINE_CANDIDATES, '512');
});
test('balance, stop and wall expiry fail closed', () => {
  const window = fresh(); activate(window);
  assert.equal(window.renew(101000, baseline).validUntilMs, 131000);
  assert.throws(() => window.renew(101000, baseline / 2n - 1n));
  assert.throws(() => window.renew(101000, 200000000000000001n));
  assert.throws(() => window.renew(100000 + 43200000, baseline));
  window.stop(); assert.equal(window.permit.status, 'stopped'); assert.equal(window.permit.validUntilMs, 0);
  assert.throws(() => window.renew(102000, baseline));
});
test('one RPC jitter is observed; terminal fifth failure stops', () => {
  const window = fresh();
  for (const action of ['observe', 'recovered']) assert.equal(window.observe('[searcher/rpc-throttle-observation] ' + JSON.stringify({ action, limit: 5 }), 6), null);
  assert.throws(() => window.observe('[searcher/rpc-throttle-observation] {"action":"stop","limit":5}', 6));
  assert.throws(() => window.observe('[searcher/live] strict ready catalog loaded: generation=7 invalid', 6));
  assert.throws(() => window.observe('{"type":"strict_simulation_fatal"}', 6));
});
test('noninteractive real start is refused before credentials/SSH', () => {
  const result = spawnSync(process.execPath, [new URL('./cloud-live.mjs', import.meta.url).pathname, '--broadcast'], { encoding: 'utf8', env: { PATH: '' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /did not complete/);
  assert.equal(result.stdout, '');
});
test('actual launcher environment engages guard; pending, out-of-window, victim and revoked calls denied', () => {
  const run = mkdtempSync(join(tmpdir(), 'mev-launcher-guard-'));
  const oldPath = process.env.SEARCHER_LIVE_SESSION_PATH, oldId = process.env.SEARCHER_LIVE_SESSION_ID;
  try {
    const base = baseConfig;
    const config = makeRunConfig(base, profile, run);
    process.env.SEARCHER_LIVE_SESSION_PATH = config.SEARCHER_LIVE_SESSION_PATH;
    process.env.SEARCHER_LIVE_SESSION_ID = config.SEARCHER_LIVE_SESSION_ID;
    const window = new RunWindow({ runId: config.SEARCHER_LIVE_SESSION_ID, profile, blocks: 2500, balance: baseline, now: Date.now() });
    const save = () => writeFileSync(config.SEARCHER_LIVE_SESSION_PATH, JSON.stringify(window.permit), { mode: 0o600 });
    const params = { wallet: profile.wallet, executor: profile.executor, chainId: 1, targetBlock: 102, mode: 'standalone' };
    save(); assert.throws(() => captureBoundedLiveSession(params));
    activate(window); save();
    const guard = captureBoundedLiveSession(params); assert(guard !== null);
    guard.assertActive({ walletBalanceWei: baseline, worstGasCostWei: 1n });
    assert.throws(() => captureBoundedLiveSession({ ...params, targetBlock: 2602 }));
    assert.throws(() => captureBoundedLiveSession({ ...params, targetBlock: 101 }));
    assert.throws(() => captureBoundedLiveSession({ ...params, mode: 'victim' }));
    window.permit.validUntilMs = Date.now() - 1; save();
    assert.throws(() => guard.assertActive());
    assert.throws(() => captureBoundedLiveSession(params));
    assert.throws(() => window.renew(Date.now(), baseline), /permit expired/);
    window.stop(); save(); assert.throws(() => guard.assertActive());
  } finally {
    if (oldPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH; else process.env.SEARCHER_LIVE_SESSION_PATH = oldPath;
    if (oldId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID; else process.env.SEARCHER_LIVE_SESSION_ID = oldId;
    rmSync(run, { recursive: true });
  }
});
test('Ready SHA streams a file larger than the V8 string limit', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mev-ready-hash-'));
  const path = join(directory, 'checkpoint.json'), size = 600 * 1024 * 1024;
  const fd = openSync(path, 'wx', 0o600);
  try { ftruncateSync(fd, size); } finally { closeSync(fd); }
  try {
    const zeros = Buffer.alloc(1024 * 1024), expected = createHash('sha256');
    for (let left = size; left > 0;) {
      const length = Math.min(left, zeros.length);
      expected.update(zeros.subarray(0, length)); left -= length;
    }
    assert.equal(shaFile(path), expected.digest('hex'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
for (const name of ['bounded-live-launcher.mjs', 'cloud-live.mjs']) {
  test('stable symlink entry point executes CLI instead of silently returning: ' + name, () => {
    const directory = mkdtempSync(join(tmpdir(), 'mev-launcher-link-'));
    try {
      const alias = join(directory, 'current.mjs');
      symlinkSync(new URL('./' + name, import.meta.url).pathname, alias);
      // Invalid args stop before config/key/network access, but require the entry point to execute.
      const result = spawnSync(process.execPath, [alias, '--invalid-option'], { encoding: 'utf8', env: { PATH: '' } });
      assert.equal(result.status, 1); assert(result.stderr.length > 0); assert.equal(result.stdout, '');
    } finally { rmSync(directory, { recursive: true }); }
  });
}

test('balance deadline cancels the socket instead of only abandoning the await', async () => {
  // A settled promise is not a cancelled request. Hold the response open and
  // require the client to tear the connection down when the deadline fires,
  // otherwise every retry leaves another live request on the provider's meter.
  let requests = 0, aborted = false;
  const server = createServer((request, response) => {
    requests++;
    request.on('close', () => { aborted = true; });
    request.on('data', () => {});
    // Deliberately never respond.
    void response;
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    const { port } = server.address();
    const started = Date.now();
    await assert.rejects(
      readWalletBalance('http://127.0.0.1:' + port + '/', '0x' + '1'.repeat(40), 200),
      error => error.code === 'TIMEOUT');
    const elapsed = Date.now() - started;
    assert(elapsed < 2000, 'the deadline must settle promptly, took ' + elapsed + 'ms');
    await new Promise(done => setTimeout(done, 150));
    assert.equal(requests, 1);
    assert(aborted, 'the deadline must destroy the connection, not leave it running');
  } finally {
    server.closeAllConnections?.();
    await new Promise(done => server.close(done));
  }
});

test('scoped resume uses a run-local price journal and keeps submission pending through catchup', () => {
  const base = { ...baseConfig, SEARCHER_BLOCKSCAN_LIVE_READY_SUBSET: '1',
    SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT: '0.002' };
  assert.throws(() => makeRunConfig(base, profile, '/runs/test', '0'), /explicit price resume/);
  const config = makeRunConfig(base, profile, '/runs/test', '1', 'positive-gross-profit', 'rpc');
  assert.equal(config.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR, '/runs/test/price-continuation');
  assert.equal(config.SEARCHER_EV_GATE, '1');
  assert.equal(config.SEARCHER_BLOCKSCAN_PROFIT_MODE, 'positive-gross-profit');

  const scopedResume = { families: ['a', 'b'], edges: 3, sourceBlock: 95, sourceBlockHash: '0x' + 'a'.repeat(64) };
  const window = new RunWindow({ runId: 'test', profile, blocks: 500, balance: baseline, now: 100000,
    profitMode: 'positive-gross-profit', scopedResume });
  assert.equal(activate(window, 99), null);
  assert.equal(window.permit.status, 'pending');
  const log = (tag, event) => window.observe(tag + ' ' + JSON.stringify(event), 6);
  assert.throws(() => log('[searcher/live-ready-scope]', { parentGeneration: 6, liveGraphEdges: 3, liveFamilyIds: ['a'] }));
  log('[searcher/live-ready-scope]', { parentGeneration: 6, liveGraphEdges: 3, liveFamilyIds: ['a', 'b'] });
  assert.throws(() => log('[searcher/live-continuation]', { phase: 'restored', sourceBlock: 94,
    sourceBlockHash: scopedResume.sourceBlockHash, trading: false }));
  log('[searcher/live-continuation]', { phase: 'restored', sourceBlock: 95,
    sourceBlockHash: scopedResume.sourceBlockHash, trading: false });
  assert.throws(() => log('[searcher/live-continuation]', { phase: 'caught-up', sourceBlock: 98, head: 99 }));
  log('[searcher/live-continuation]', { phase: 'caught-up', sourceBlock: 99, head: 99 });
  log('[searcher/rpc-throttle-observation]', { action: 'recovered', limit: 100 });
  log('[searcher/blockscan-activity-range]', { sourceBlock: 100, transitions: 1 });
  const tick = { type: 'block_scan_timing', source_block: 100, exact_source_block_hash: '0x' + 'b'.repeat(64),
    stages: { state: { status: 'ran' } } };
  assert.equal(log('[searcher/blockscan-family]', tick), null);
  log('[searcher/effective-mid]', { sourceBlock: 100, sourceBlockHash: tick.exact_source_block_hash, complete: true, quoted: 3 });
  const result = log('[searcher/blockscan-family]', tick);
  assert.deepEqual(result, { activated: true, from: 101, to: 600, count: 500 });
  assert.equal(window.permit.status, 'active');
});

function createLauncherAcceptanceFixture(dir) {
  const release = join(dir, 'release');
  const venuesRoot = join(dir, 'venues');
  const acceptanceRoot = join(dir, 'acceptance');
  mkdirSync(release, { recursive: true });
  writeFileSync(join(release, 'release.json'), JSON.stringify({ config: {} }) + '\n');

  const writeFamily = (hex, enabled) => {
    const fDir = join(venuesRoot, `selector-${hex}-family`);
    mkdirSync(join(fDir, 'programs'), { recursive: true });
    writeFileSync(
      join(fDir, `selector-${hex}.json`),
      JSON.stringify({ selector: `0x${hex}`, activation: { enabled, envKey: `ENV_${hex.toUpperCase()}` } }) + '\n',
    );
    writeFileSync(join(fDir, 'edge-discovery.json'), JSON.stringify({ version: 1, selector: `0x${hex}` }) + '\n');
    writeFileSync(join(fDir, 'programs', 'p0.program.json'), JSON.stringify({ id: `p0-${hex}`, instructions: [] }) + '\n');
    return fDir;
  };

  const activeDir = writeFamily('aaaaaaaa', true);
  const candidateDir = writeFamily('bbbbbbbb', false);
  return { release, venuesRoot, acceptanceRoot, activeDir, candidateDir };
}

test('verifyLaunchProtocolAcceptance allows valid PASS active families in ~1ms and ignores failing inactive candidates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'launcher-acceptance-pass-'));
  try {
    const { release, venuesRoot, acceptanceRoot, activeDir, candidateDir } = createLauncherAcceptanceFixture(dir);
    const activeDigest = computeFamilySemanticDigest(activeDir);
    const candidateDigest = computeFamilySemanticDigest(candidateDir);
    const receiptPath = join(acceptanceRoot, 'protocol-acceptance-receipt.json');
    writeAcceptanceReceiptAtomic(receiptPath, {
      schemaVersion: 1,
      tableAnchorBlock: 22_000_000,
      tableAnchorBlockHash: '0x' + '1'.repeat(64),
      tableUpdatedAtMs: Date.now(),
      refreshIntervalBlocks: 7200,
      families: {
        '0xaaaaaaaa': {
          selector: '0xaaaaaaaa',
          status: 'PASS',
          semanticDigest: activeDigest,
          verifiedAtMs: Date.now(),
          anchorBlock: 22_000_000,
          metrics: {
            selectorTxCount: 100,
            physicalExcludedTxCount: 0,
            validSelectorTxCount: 100,
            coveredTxCount: 100,
            txDiscoveryPct: 100,
            discoveredEdges: 10,
            objectiveExcludedEdges: 0,
            effectiveQuotableEdges: 10,
            quotedEdges: 10,
            effectiveQuotedPct: 100,
            allProgramsVerified: true,
            refreshCompletenessOk: true,
          },
          programs: [{ programId: 'p0-aaaaaaaa', programKey: 'p0', quotedEdges: 10, backrunReplayOk: true, witnessTxHash: '0x' + '2'.repeat(64), preStateExactMatch: true, postVictimBackrunOk: true }],
          failureReasons: [],
        },
        '0xbbbbbbbb': {
          selector: '0xbbbbbbbb',
          status: 'FAIL',
          semanticDigest: candidateDigest,
          verifiedAtMs: Date.now(),
          anchorBlock: 22_000_000,
          metrics: {
            selectorTxCount: 10,
            physicalExcludedTxCount: 0,
            validSelectorTxCount: 10,
            coveredTxCount: 5,
            txDiscoveryPct: 50,
            discoveredEdges: 10,
            objectiveExcludedEdges: 0,
            effectiveQuotableEdges: 10,
            quotedEdges: 0,
            effectiveQuotedPct: 0,
            allProgramsVerified: false,
          },
          programs: [],
          failureReasons: ['Rule 1 FAIL'],
        },
      },
    });

    const testProfile = { ...profile, release, venuesRoot, acceptanceRoot };
    const t0 = performance.now();
    const res = verifyLaunchProtocolAcceptance(testProfile, 22_008_400);
    const dtMs = performance.now() - t0;
    assert.equal(res.passed, true);
    assert.equal(res.activeCount, 1);
    assert(dtMs < 100, `expected local receipt check in a few ms, took ${dtMs.toFixed(2)}ms`);

    // Flipping candidate PASS promotion via activation.enabled keeps the exact same semanticDigest.
    writeAcceptanceReceiptAtomic(receiptPath, {
      schemaVersion: 1,
      tableAnchorBlock: 22_000_000,
      tableAnchorBlockHash: '0x' + '1'.repeat(64),
      tableUpdatedAtMs: Date.now(),
      refreshIntervalBlocks: 7200,
      families: {
        '0xaaaaaaaa': {
          selector: '0xaaaaaaaa',
          status: 'PASS',
          semanticDigest: activeDigest,
          verifiedAtMs: Date.now(),
          anchorBlock: 22_000_000,
          metrics: {
            selectorTxCount: 100, physicalExcludedTxCount: 0, validSelectorTxCount: 100, coveredTxCount: 100, txDiscoveryPct: 100,
            discoveredEdges: 10, objectiveExcludedEdges: 0, effectiveQuotableEdges: 10, quotedEdges: 10, effectiveQuotedPct: 100, allProgramsVerified: true, refreshCompletenessOk: true,
          },
          programs: [{ programId: 'p0-aaaaaaaa', programKey: 'p0', quotedEdges: 10, backrunReplayOk: true, witnessTxHash: '0x' + '2'.repeat(64), preStateExactMatch: true, postVictimBackrunOk: true }],
          failureReasons: [],
        },
        '0xbbbbbbbb': {
          selector: '0xbbbbbbbb',
          status: 'PASS',
          semanticDigest: candidateDigest,
          verifiedAtMs: Date.now(),
          anchorBlock: 22_000_000,
          metrics: {
            selectorTxCount: 100, physicalExcludedTxCount: 0, validSelectorTxCount: 100, coveredTxCount: 100, txDiscoveryPct: 100,
            discoveredEdges: 10, objectiveExcludedEdges: 0, effectiveQuotableEdges: 10, quotedEdges: 10, effectiveQuotedPct: 100, allProgramsVerified: true, refreshCompletenessOk: true,
          },
          programs: [{ programId: 'p0-bbbbbbbb', programKey: 'p0', quotedEdges: 10, backrunReplayOk: true, witnessTxHash: '0x' + '3'.repeat(64), preStateExactMatch: true, postVictimBackrunOk: true }],
          failureReasons: [],
        },
      },
    });
    writeFileSync(
      join(candidateDir, 'selector-bbbbbbbb.json'),
      JSON.stringify({ selector: '0xbbbbbbbb', activation: { enabled: true, envKey: 'ENV_BBBBBBBB' } }) + '\n',
    );
    const promoted = verifyLaunchProtocolAcceptance(testProfile, 22_001_000);
    assert.equal(promoted.activeCount, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyLaunchProtocolAcceptance blocks launch on missing, failed, expired (>8400 blocks), or digest-drifted active family', () => {
  const dir = mkdtempSync(join(tmpdir(), 'launcher-acceptance-block-'));
  try {
    const { release, venuesRoot, acceptanceRoot, activeDir, candidateDir } = createLauncherAcceptanceFixture(dir);
    const testProfile = { ...profile, release, venuesRoot, acceptanceRoot };

    assert.throws(() => verifyLaunchProtocolAcceptance(testProfile, 22_000_000), /missing receipt/);

    const receiptPath = join(acceptanceRoot, 'protocol-acceptance-receipt.json');
    const activeDigest = computeFamilySemanticDigest(activeDir);
    writeAcceptanceReceiptAtomic(receiptPath, {
      schemaVersion: 1,
      tableAnchorBlock: 22_000_000,
      tableAnchorBlockHash: '0x' + '1'.repeat(64),
      tableUpdatedAtMs: Date.now(),
      refreshIntervalBlocks: 7200,
      families: {
        '0xaaaaaaaa': {
          selector: '0xaaaaaaaa',
          status: 'PASS',
          semanticDigest: activeDigest,
          verifiedAtMs: Date.now(),
          anchorBlock: 22_000_000,
          metrics: {
            selectorTxCount: 100, physicalExcludedTxCount: 0, validSelectorTxCount: 100, coveredTxCount: 100, txDiscoveryPct: 100,
            discoveredEdges: 10, objectiveExcludedEdges: 0, effectiveQuotableEdges: 10, quotedEdges: 10, effectiveQuotedPct: 100, allProgramsVerified: true, refreshCompletenessOk: true,
          },
          programs: [{ programId: 'p0-aaaaaaaa', programKey: 'p0', quotedEdges: 10, backrunReplayOk: true, witnessTxHash: '0x' + '2'.repeat(64), preStateExactMatch: true, postVictimBackrunOk: true }],
          failureReasons: [],
        },
        '0xbbbbbbbb': {
          selector: '0xbbbbbbbb',
          status: 'FAIL',
          semanticDigest: computeFamilySemanticDigest(candidateDir),
          verifiedAtMs: Date.now(),
          anchorBlock: 22_000_000,
          metrics: {
            selectorTxCount: 10, physicalExcludedTxCount: 0, validSelectorTxCount: 10, coveredTxCount: 0, txDiscoveryPct: 0,
            discoveredEdges: 0, objectiveExcludedEdges: 0, effectiveQuotableEdges: 0, quotedEdges: 0, effectiveQuotedPct: null, allProgramsVerified: false,
          },
          programs: [],
          failureReasons: ['Rule 1 FAIL'],
        },
      },
    });

    // Expired (> 21600 blocks)
    assert.throws(() => verifyLaunchProtocolAcceptance(testProfile, 22_021_601), /expired/);
    // Promoting failing candidate blocks immediately
    assert.throws(() => verifyLaunchProtocolAcceptance(testProfile, 22_000_100, { ENV_BBBBBBBB: '1' }), /status=FAIL/);
    // Editing .program.json without re-running acceptance blocks via semanticDigest drift
    writeFileSync(join(activeDir, 'programs', 'p0.program.json'), JSON.stringify({ id: 'p0-aaaaaaaa', instructions: [{ op: 'nop' }] }) + '\n');
    assert.throws(() => verifyLaunchProtocolAcceptance(testProfile, 22_000_100), /semanticDigest changed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('strategy is explicit per run: backrun reuses the guarded runtime and binds a backrun permit', () => {
  for (const parse of [parseArguments, parseClientArgs]) {
    assert.equal(parse([]).strategy, undefined);
    assert.equal(parse(['--check', '--strategy', 'backrun']).strategy, 'backrun');
    assert.equal(parse(['--broadcast', '--blocks', '10', '--strategy', 'blockscan']).strategy, 'blockscan');
    assert.throws(() => parse(['--check', '--strategy', 'ofa']), /strategy/);
    assert.throws(() => parse(['--status', '--strategy', 'backrun']), /start\/check option/);
  }
  const blockscan = makeRunConfig(baseConfig, profile, '/runs/test');
  const backrun = makeRunConfig(baseConfig, profile, '/runs/test', undefined, 'positive-ev', 'rpc', 'backrun');
  assert.equal(blockscan.SEARCHER_BACKRUN_TRIGGER, 'off');
  assert.equal(blockscan.SEARCHER_BACKRUN_ALLOW_LIVE, undefined);
  // Default `backrun` strategy requires ALL 5 backrun sources (MEV Blocker + Public Mempool + dual PropAMM state-stream + SERVO + MEV-Share)
  assert.equal(backrun.SEARCHER_BACKRUN_TRIGGER, 'mev-blocker,public-mempool,builder-state-stream,servo,mev-share');
  assert.equal(backrun.SEARCHER_BACKRUN_ALLOW_LIVE, '1');
  assert.equal(backrun.SEARCHER_BUILDER_STATE_STREAM_LIVE, '1');
  assert.equal(backrun.SEARCHER_BACKRUN_SHADOW_LOG, '/runs/test/backrun-shadow.jsonl');
  assert.equal(backrun.SEARCHER_PUBLIC_MEMPOOL_SHADOW_LOG, '/runs/test/backrun-builder-shadow.jsonl');
  assert.equal(backrun.SEARCHER_STATE_STREAM_SHADOW_LOG, '/runs/test/state-stream-shadow.jsonl');
  assert.equal(backrun.SEARCHER_SERVO_SHADOW_LOG, '/runs/test/backrun-servo-shadow.jsonl');
  assert.equal(backrun.SEARCHER_MEV_SHARE_SHADOW_LOG, '/runs/test/backrun-mev-share-shadow.jsonl');
  assert.equal(backrun.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE, 'live');
  assert.equal(backrun.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM, '1');
  assert.equal(backrun.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_SHADOW_LOG, '/runs/test/backrun-pamm-overlay-shadow.jsonl');
  const backrunShadowB = makeRunConfig(baseConfig, profile, '/runs/test', undefined, 'positive-ev', 'rpc', 'backrun', 'shadow');
  assert.equal(backrunShadowB.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE, 'shadow');
  assert.equal(backrunShadowB.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM, '0');
  // Every BlockScan guard is unchanged: EV gate, permit and credit marker.
  assert.equal(blockscan.SEARCHER_CREDIT_LIVE_MARKER_PATH, '/runs/test/permit.json');
  assert.equal(
    makeRunConfig({ ...baseConfig, SEARCHER_ALLOW_CREDIT_FAMILIES: '0' }, profile, '/runs/test')
      .SEARCHER_CREDIT_LIVE_MARKER_PATH,
    '/runs/test/standing-credit-not-authorized',
  );
  for (const key of ['SEARCHER_EV_GATE', 'SEARCHER_LIVE_SESSION_PATH',
    'SEARCHER_CREDIT_LIVE_MARKER_PATH', 'SEARCHER_BRIBE_BPS', 'SEARCHER_BACKRUN_BRIBE_BPS', 'SEARCHER_BLOCKSCAN_PROFIT_MODE']) {
    assert.equal(backrun[key], blockscan[key], key);
  }
  for (const removed of ['SEARCHER_ENABLE_BACKRUN', 'SEARCHER_ENABLE_MEMPOOL', 'SEARCHER_ENABLE_MEV_SHARE', 'SEARCHER_ENABLE_HASH_ONLY']) {
    assert.equal(blockscan[removed], undefined, removed);
    assert.equal(backrun[removed], undefined, removed);
  }
  assert.throws(() => makeRunConfig(baseConfig, profile, '/runs/test', undefined, 'positive-ev', 'rpc', 'ofa'), /invalid strategy/);
  const window = new RunWindow({ runId: 'backrun-run', profile, blocks: 100, balance: baseline, now: 100000, strategy: 'backrun' });
  assert.equal(window.permit.mode, 'backrun');
  assert.equal(fresh().permit.mode, 'standalone');

  const publicMempool = makeRunConfig(baseConfig, profile, '/runs/test', undefined, 'positive-ev', 'rpc', 'public-mempool');
  assert.equal(publicMempool.SEARCHER_BACKRUN_TRIGGER, 'public-mempool');
  assert.equal(publicMempool.SEARCHER_BACKRUN_ALLOW_LIVE, '1');
  assert.equal(publicMempool.SEARCHER_PUBLIC_MEMPOOL_SHADOW_LOG, '/runs/test/backrun-builder-shadow.jsonl');
  assert.equal(publicMempool.SEARCHER_BACKRUN_SHADOW_LOG, undefined);

  const dual = makeRunConfig(baseConfig, profile, '/runs/test', undefined, 'positive-ev', 'rpc', 'backrun-all');
  assert.equal(dual.SEARCHER_BACKRUN_TRIGGER, 'mev-blocker,public-mempool,servo,mev-share');
  assert.equal(dual.SEARCHER_BACKRUN_ALLOW_LIVE, '1');
  assert.equal(dual.SEARCHER_BACKRUN_SHADOW_LOG, '/runs/test/backrun-shadow.jsonl');
  assert.equal(dual.SEARCHER_PUBLIC_MEMPOOL_SHADOW_LOG, '/runs/test/backrun-builder-shadow.jsonl');
  assert.equal(dual.SEARCHER_BUILDER_STATE_STREAM_LIVE, undefined);
  assert.equal(dual.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM, undefined);
  assert.equal(new RunWindow({ runId: 'dual-run', profile, blocks: 100, balance: baseline, now: 100000, strategy: 'backrun-all' }).permit.mode, 'backrun');

  // Authoritative 6-strategy equivalence between cloud-live.mjs, bounded-live-launcher.mjs, sql-live-policy.mjs, and production-startup-package.mjs
  assert.deepEqual(
    STRATEGIES,
    ['blockscan', 'backrun', 'public-mempool', 'backrun-all', 'state-stream', 'backrun-pamm'],
  );
  assert.deepEqual(CLOUD_LIVE_STRATEGIES, STRATEGIES);
  assert.deepEqual(CLOUD_PAMM_OVERLAY_MODES, PAMM_OVERLAY_MODES);
  assert.deepEqual(CLOUD_LIVE_STRATEGY_MATRIX, PRODUCTION_LIVE_STRATEGY_MATRIX);
  for (const s of STRATEGIES) {
    assert.equal(clientRequiresMevBlockerKey(s), strategyRequiresMevBlockerKey(s), s);
    for (const m of [undefined, 'off', '0']) {
      assert.equal(resolveClientPammOverlayMode(s, m), resolveStrategyPammOverlayMode(s, m));
    }
  }
  assert.equal(strategyRequiresMevBlockerKey('blockscan'), false);
  assert.equal(strategyRequiresMevBlockerKey('public-mempool'), false);
  assert.equal(strategyRequiresMevBlockerKey('state-stream'), false);
  assert.equal(strategyRequiresMevBlockerKey('backrun'), true);
  assert.equal(strategyRequiresMevBlockerKey('backrun-all'), true);
  assert.equal(strategyRequiresMevBlockerKey('backrun-pamm'), true);

  // Strategy 5: state-stream (independent PropAMM stream, no MEV_BLOCKER_KEY, Bucket B disabled)
  for (const parse of [parseArguments, parseClientArgs]) {
    assert.equal(parse(['--check', '--strategy', 'state-stream']).strategy, 'state-stream');
    assert.equal(parse(['--check', '--strategy', 'backrun-pamm']).strategy, 'backrun-pamm');
    assert.equal(parse(['--check', '--strategy', 'backrun-pamm', '--pamm-overlay', 'shadow']).pammOverlay, 'shadow');
    assert.equal(parse(['--check', '--strategy', 'backrun-pamm', '--pamm-overlay', '1']).pammOverlay, 'live');
    assert.equal(parse(['--check', '--strategy', 'backrun-pamm', '--pamm-overlay', '0']).pammOverlay, 'off');
    assert.throws(() => parse(['--check', '--strategy', 'state-stream', '--pamm-overlay', 'live']));
    assert.throws(() => parse(['--check', '--strategy', 'public-mempool', '--pamm-overlay', 'shadow']));
    assert.throws(() => parse(['--status', '--pamm-overlay', 'off']));
  }

  // Inherited auth flags in baseConfig are stripped fail-closed and cannot auto-enable live state-stream or Bucket B
  const pollutedBase = {
    ...baseConfig,
    SEARCHER_BACKRUN_ALLOW_LIVE: '1',
    SEARCHER_BUILDER_STATE_STREAM_LIVE: '1',
    SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM: '1',
    SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE: 'live',
  };
  const cleanBlockscan = makeRunConfig(pollutedBase, profile, '/runs/test', '0', 'positive-ev', 'rpc', 'blockscan');
  assert.equal(cleanBlockscan.SEARCHER_BACKRUN_ALLOW_LIVE, undefined);
  assert.equal(cleanBlockscan.SEARCHER_BUILDER_STATE_STREAM_LIVE, undefined);
  assert.equal(cleanBlockscan.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM, undefined);

  const stateStreamCfg = makeRunConfig(pollutedBase, profile, '/runs/test', '0', 'positive-ev', 'rpc', 'state-stream');
  assert.equal(stateStreamCfg.SEARCHER_BACKRUN_TRIGGER, 'builder-state-stream');
  assert.equal(stateStreamCfg.SEARCHER_BACKRUN_ALLOW_LIVE, '1');
  assert.equal(stateStreamCfg.SEARCHER_BUILDER_STATE_STREAM_LIVE, '1');
  assert.equal(stateStreamCfg.SEARCHER_STATE_STREAM_SHADOW_LOG, '/runs/test/state-stream-shadow.jsonl');
  assert.equal(stateStreamCfg.SEARCHER_BACKRUN_SHADOW_LOG, undefined);
  assert.equal(stateStreamCfg.SEARCHER_PUBLIC_MEMPOOL_SHADOW_LOG, undefined);
  assert.equal(stateStreamCfg.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM, undefined);
  assert.equal(new RunWindow({ runId: 'ss-run', profile, blocks: 100, balance: baseline, now: 100000, strategy: 'state-stream' }).permit.mode, 'backrun');

  // Strategy 6: backrun-pamm defaults Bucket B to shadow ('0') unless explicitly promoted to 'live' ('1')
  const pammShadowCfg = makeRunConfig(pollutedBase, profile, '/runs/test', '0', 'positive-ev', 'rpc', 'backrun-pamm');
  assert.equal(pammShadowCfg.SEARCHER_BACKRUN_TRIGGER, 'mev-blocker,public-mempool,builder-state-stream,servo,mev-share');
  assert.equal(pammShadowCfg.SEARCHER_BACKRUN_ALLOW_LIVE, '1');
  assert.equal(pammShadowCfg.SEARCHER_BUILDER_STATE_STREAM_LIVE, '1');
  assert.equal(pammShadowCfg.SEARCHER_BACKRUN_SHADOW_LOG, '/runs/test/backrun-shadow.jsonl');
  assert.equal(pammShadowCfg.SEARCHER_PUBLIC_MEMPOOL_SHADOW_LOG, '/runs/test/backrun-builder-shadow.jsonl');
  assert.equal(pammShadowCfg.SEARCHER_STATE_STREAM_SHADOW_LOG, '/runs/test/state-stream-shadow.jsonl');
  assert.equal(pammShadowCfg.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE, 'shadow');
  assert.equal(pammShadowCfg.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM, '0');
  assert.equal(pammShadowCfg.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_SHADOW_LOG, '/runs/test/backrun-pamm-overlay-shadow.jsonl');

  const pammLiveCfg = makeRunConfig(baseConfig, profile, '/runs/test', '0', 'positive-ev', 'rpc', 'backrun-pamm', 'live');
  assert.equal(pammLiveCfg.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE, 'live');
  assert.equal(pammLiveCfg.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM, '1');

  const pammOffCfg = makeRunConfig(baseConfig, profile, '/runs/test', '0', 'positive-ev', 'rpc', 'backrun-pamm', 'off');
  assert.equal(pammOffCfg.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE, 'off');
  assert.equal(pammOffCfg.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM, '0');
});

test('receiveKey and redactLauncherLine handle OWNER_PRIVATE_KEY and MEV_BLOCKER_KEY safely', async () => {
  const ownerKey = '0x' + 'ab'.repeat(32);
  const mevBlockerKey = '0x' + 'cd'.repeat(24);
  const parsedOwnerOnly = await receiveKey(
    Readable.from([JSON.stringify({ OWNER_PRIVATE_KEY: ownerKey, confirmation: 'human-start' })]),
  );
  assert.deepEqual(parsedOwnerOnly, { owner: ownerKey });

  const parsedWithBlocker = await receiveKey(
    Readable.from([JSON.stringify({ OWNER_PRIVATE_KEY: ownerKey, MEV_BLOCKER_KEY: mevBlockerKey, confirmation: 'human-start' })]),
  );
  assert.deepEqual(parsedWithBlocker, { owner: ownerKey, mevBlocker: mevBlockerKey });

  await assert.rejects(
    receiveKey(Readable.from([JSON.stringify({ OWNER_PRIVATE_KEY: ownerKey, MEV_BLOCKER_KEY: 'not-hex', confirmation: 'human-start' })])),
    /MEV Blocker/,
  );
  await assert.rejects(
    receiveKey(Readable.from([JSON.stringify({ OWNER_PRIVATE_KEY: ownerKey, confirmation: 'wrong' })])),
  );

  const rpc = 'https://eth-mainnet.example.invalid/v2/secret_token_123';
  const redacted = redactLauncherLine(
    `connecting ${rpc} pk=${ownerKey} mb=${mevBlockerKey} other=https://searchers.mevblocker.io/foo`,
    { secret: ownerKey, endpoint: rpc, mevBlockerKey },
  );
  assert(!redacted.includes(ownerKey));
  assert(!redacted.includes(mevBlockerKey));
  assert(!redacted.includes('secret_token_123'));
  assert(redacted.includes('[KEY_REDACTED]'));
  assert(redacted.includes('[MEV_BLOCKER_KEY_REDACTED]'));
  assert(redacted.includes('[RPC_REDACTED]'));
  assert(redacted.includes('[URL_REDACTED]'));

  const servoKey = '62305f56-be99-490d-abb2-6cbaf8dbef21';
  const parsedWithServo = await receiveKey(
    Readable.from([
      JSON.stringify({
        OWNER_PRIVATE_KEY: ownerKey,
        MEV_BLOCKER_KEY: mevBlockerKey,
        SERVO_API_KEY: servoKey,
        confirmation: 'human-start',
      }),
    ]),
  );
  assert.deepEqual(parsedWithServo, {
    owner: ownerKey,
    mevBlocker: mevBlockerKey,
    servo: servoKey,
  });
  await assert.rejects(
    receiveKey(
      Readable.from([
        JSON.stringify({
          OWNER_PRIVATE_KEY: ownerKey,
          MEV_BLOCKER_KEY: mevBlockerKey,
          SERVO_API_KEY: 'not-a-uuid',
          confirmation: 'human-start',
        }),
      ]),
    ),
    /SERVO_API_KEY/,
  );

  // Emergency opt-out (disabledOrderflowSources=['servo']) MUST reject unexpected SERVO_API_KEY
  assert.throws(
    () =>
      resolveEnabledOrderflowSourcesFromReceivedCredentials('backrun', parsedWithServo, {
        disabledOrderflowSources: ['servo'],
      }),
    /unexpected credential SERVO_API_KEY for unenabled orderflow source servo/,
  );

  // Default backrun (all 5 required) without SERVO_API_KEY MUST fail closed!
  assert.throws(
    () =>
      resolveEnabledOrderflowSourcesFromReceivedCredentials('backrun', {
        owner: ownerKey,
        mevBlocker: mevBlockerKey,
      }),
    /backrun strategy requires SERVO_API_KEY/,
  );

  // Default backrun with valid SERVO_API_KEY succeeds cleanly with all 5 sources enabled
  const enabled = resolveEnabledOrderflowSourcesFromReceivedCredentials('backrun', parsedWithServo);
  assert.deepEqual(enabled.enabledOptionalSources, []);
  assert.deepEqual(enabled.disabledOrderflowSources, []);
  assert.equal(enabled.credentialFileRecord.SERVO_API_KEY, servoKey);
  const supCreds = resolveSupervisorOrderflowCredentials(
    'backrun',
    enabled.credentialFileRecord,
    enabled.enabledOptionalSources,
    enabled.disabledOrderflowSources,
  );
  assert.equal(supCreds.credentialEnv.SERVO_API_KEY, servoKey);

  const servoRedacted = redactLauncherLine(`connecting servo=${servoKey} pk=${ownerKey}`, {
    secret: ownerKey,
    endpoint: rpc,
    mevBlockerKey,
    credentialEnv: supCreds.credentialEnv,
  });
  assert(!servoRedacted.includes(servoKey));
  assert(servoRedacted.includes('[SERVO_API_KEY_REDACTED]'));

  const servoRunCfg = makeRunConfig(
    baseConfig,
    profile,
    '/runs/test-servo',
    '0',
    'positive-ev',
    'rpc',
    'backrun',
  );
  assert.equal(
    servoRunCfg.SEARCHER_BACKRUN_TRIGGER,
    'mev-blocker,public-mempool,builder-state-stream,servo,mev-share',
  );
  assert.equal(servoRunCfg.SEARCHER_SERVO_SHADOW_LOG, '/runs/test-servo/backrun-servo-shadow.jsonl');
  assert.equal(servoRunCfg.SEARCHER_MEV_SHARE_SHADOW_LOG, '/runs/test-servo/backrun-mev-share-shadow.jsonl');
  assert.equal(servoRunCfg.SERVO_API_KEY, undefined);

  const optedOutRunCfg = makeRunConfig(
    baseConfig,
    profile,
    '/runs/test-no-servo',
    '0',
    'positive-ev',
    'rpc',
    'backrun',
    { disabledOrderflowSources: ['servo'] },
  );
  assert.equal(
    optedOutRunCfg.SEARCHER_BACKRUN_TRIGGER,
    'mev-blocker,public-mempool,builder-state-stream,mev-share',
  );
  assert.equal(optedOutRunCfg.SEARCHER_SERVO_SHADOW_LOG, undefined);

  const startCfg = buildRunConfigForStartAndSupervise({
    isSql: false,
    profile,
    release: { config: baseConfig },
    run: '/runs/test-servo-parity',
    resumePrices: '0',
    profitMode: 'positive-ev',
    catchupSource: 'rpc',
    strategy: 'backrun',
  });
  const superviseCfg = buildRunConfigForStartAndSupervise({
    isSql: false,
    profile,
    release: { config: baseConfig },
    run: '/runs/test-servo-parity',
    resumePrices: '0',
    profitMode: 'positive-ev',
    catchupSource: 'rpc',
    strategy: 'backrun',
  });
  assert.deepEqual(superviseCfg, startCfg);
  assert.equal(
    superviseCfg.SEARCHER_BACKRUN_TRIGGER,
    'mev-blocker,public-mempool,builder-state-stream,servo,mev-share',
  );
  assert.equal(
    superviseCfg.SEARCHER_SERVO_SHADOW_LOG,
    '/runs/test-servo-parity/backrun-servo-shadow.jsonl',
  );
  assert.equal(
    superviseCfg.SEARCHER_MEV_SHARE_SHADOW_LOG,
    '/runs/test-servo-parity/backrun-mev-share-shadow.jsonl',
  );
});

test('SQL-policy profile supports blockscan|backrun strategies, pin checks, and exact packaged release boundary tests', async () => {
  const sqlProfile = '/sealed/release/profile.json';
  const pinHex = 'a'.repeat(64);
  assert.equal(parseArguments(['--check'], { profileMode: 'sql', defaultProfile: sqlProfile }).blocks, 3000);
  assert.equal(
    parseArguments(['--check', '--profile', sqlProfile, '--release-sha256', pinHex, '--strategy', 'backrun'], {
      profileMode: 'sql',
      defaultProfile: sqlProfile,
    }).strategy,
    'backrun',
  );
  assert.throws(
    () => parseArguments(['--check', '--profit-mode', 'positive-gross-profit'], { profileMode: 'sql', defaultProfile: sqlProfile }),
    /only positive-ev/,
  );
  assert.throws(
    () => parseArguments(['--check', '--release-sha256', 'bad'], { profileMode: 'sql', defaultProfile: sqlProfile }),
    /invalid release pin/,
  );
  assert.equal(resolveResumePrices({ priceSource: 'native-fresh' }, undefined), '0');
  assert.throws(() => resolveResumePrices({ priceSource: 'native-fresh' }, '1'), /native-fresh release requires/);
  assert.equal(EXIT_CONTINUATION_MISMATCH, 78);

  // Test 7A: shared-live-journal auto-resumes when current.bin exists and forces cold start on --fresh-prices.
  for (const parse of [parseArguments, parseClientArgs]) {
    assert.equal(parse(['--check', '--fresh-prices']).freshPrices, true);
    assert.equal(parse(['--check', '--fresh-prices']).resumePrices, '0');
    assert.throws(() => parse(['--check', '--fresh-prices', '--resume-prices', '1']), /cannot combine/);
    assert.throws(() => parse(['--stop', '--fresh-prices']));
  }
  const contFixture = mkdtempSync(join(tmpdir(), 'mev-shared-journal-'));
  try {
    assert.equal(resolveResumePrices({ priceSource: 'shared-live-journal' }, undefined, { continuationDir: contFixture }), '0');
    writeFileSync(join(contFixture, 'current.bin'), 'placeholder', { mode: 0o600 });
    assert.equal(resolveResumePrices({ priceSource: 'shared-live-journal' }, undefined, { continuationDir: contFixture }), '1');
    assert.equal(resolveResumePrices({ priceSource: 'shared-live-journal' }, '0', { continuationDir: contFixture }), '0');
    assert.equal(resolveResumePrices({ priceSource: 'shared-live-journal' }, undefined, { continuationDir: contFixture, freshPrices: true }), '0');
  } finally {
    rmSync(contFixture, { recursive: true, force: true });
  }

  // Test 7B: SqlPublications audits ready-reconciled exact set conservation -> restored -> catching-up-prices -> caught-up.
  const now0 = 1_000_000;
  const hPin = '0x' + 'aa'.repeat(32);
  const hTip = '0x' + 'bb'.repeat(32);
  const hHead = '0x' + 'cc'.repeat(32);
  const l0Id = 'd'.repeat(64);
  const makePub = () =>
    new SqlPublications(
      now0,
      { rows: 100 },
      { number: 90, hash: hPin },
      {
        resumePrices: '1',
        expectedTip: { number: 100, hash: hTip, generation: 10 },
        expectedIdentity: l0Id,
      },
    );
  const feedStartupPrefix = (pub) => {
    pub.observe('[searcher/live] mode=live-submit', now0 + 10);
    pub.observe(`[searcher/sql-source-index] ${JSON.stringify({ rows: 100, processed: 100, sourceBlock: 90, identityReads: 0, candidateDirections: 95, unavailable: 5 })}`, now0 + 20);
    pub.observe(`[searcher/sql-startup-intake] ${JSON.stringify({ rows: 100, sourceBlock: 90, identityMode: 'source-lazy-on-quote', sourceBound: 0, candidateDirections: 95, unavailable: 5 })}`, now0 + 30);
    pub.observe(`[searcher/live] SQL input dispositions: ${JSON.stringify({ rows: 100, boundDirections: 0, trialDirections: 95, unavailableDirections: 5, identityReads: 0, privateRecipes: 0, fundingOffers: 10 })}`, now0 + 40);
    pub.observe(`[searcher/live] strict startup coverage restored: cutoff=90:${hPin} sources=95`, now0 + 50);
    pub.observe(`[searcher/live] SQL runtime catalog loaded: generation=90 cutoff=90 catalog_hash=${'f'.repeat(64)} instances=95 edges=95`, now0 + 60);
  };

  // Broken conservation equation MUST be rejected by SqlPublications!
  const brokenPub = makePub();
  feedStartupPrefix(brokenPub);
  assert.throws(
    () =>
      brokenPub.observe(
        `[searcher/live-continuation] ${JSON.stringify({
          phase: 'ready-reconciled',
          retainedBoundDirections: 80,
          unboundFreshDirections: 10,
          unsupportedDirections: 1, // 80 + 10 + 1 = 91 !== 95!
          priorConsumedDirections: 90,
          nextConsumedDirections: 95,
          addedDirections: 7,
          removedDirections: 2,
        })}`,
        now0 + 70,
      ),
    /ready-reconciled conservation/,
  );

  // Exact conservation + full reconciled lifecycle transitions cleanly to warm!
  const okPub = makePub();
  feedStartupPrefix(okPub);
  okPub.observe(
    `[searcher/live-continuation] ${JSON.stringify({
      phase: 'ready-reconciled',
      retainedBoundDirections: 80,
      unboundFreshDirections: 15,
      unsupportedDirections: 0,
      priorConsumedDirections: 90,
      nextConsumedDirections: 95,
      addedDirections: 7,
      removedDirections: 2,
    })}`,
    now0 + 70,
  );
  okPub.observe(
    `[searcher/live-continuation] ${JSON.stringify({
      phase: 'restored',
      sourceBlock: 100,
      sourceBlockHash: hTip,
      observations: 80,
      readyReconciled: true,
      trading: false,
      identity: l0Id,
    })}`,
    now0 + 80,
  );
  assert.equal(okPub.warm, undefined, 'must not mark warm before caught-up');
  okPub.observe(
    `[searcher/effective-mid] ${JSON.stringify({
      complete: true,
      sourceBlock: 102,
      sourceBlockHash: hHead,
      generation: 12,
      quoted: 95,
      directions: 95,
      referenceWethInput: '20000000000000000',
      cascadeAmountChanges: false,
    })}`,
    now0 + 90,
  );
  okPub.observe(
    `[searcher/live-continuation] ${JSON.stringify({
      phase: 'catching-up-prices',
      trading: false,
      startupSimulation: false,
      from: 100,
      to: 102,
      head: 102,
    })}`,
    now0 + 100,
  );
  okPub.observe(
    `[searcher/live-continuation] ${JSON.stringify({
      phase: 'caught-up',
      sourceBlock: 102,
      head: 102,
      nextHead: 'full-production-pipeline',
    })}`,
    now0 + 110,
  );
  assert.equal(okPub.warm?.sourceBlock, 102);

  // Verify launcher maps Searcher exit code 78 to explicit fail-closed stop reason.
  const launcherSrc = readFileSync(new URL('./bounded-live-launcher.mjs', import.meta.url), 'utf8');
  assert.match(launcherSrc, /EXIT_CONTINUATION_MISMATCH\s*=\s*78/);
  assert.match(launcherSrc, /continuation_mismatch_requires_fresh_prices/);

  assert.equal(permitModeForStrategy('blockscan'), 'standalone');
  assert.equal(permitModeForStrategy('backrun'), 'backrun');

  // Verify packager copies the single canonical bounded-live-launcher.mjs and the packaged file passes fresh-boundary tests
  const packagerSrc = readFileSync(new URL('./package-manual-live-release.mjs', import.meta.url), 'utf8');
  assert(packagerSrc.includes("join(REPO_ROOT, 'scripts/orderflow-source-catalog.mjs')"));
  assert(packagerSrc.includes("join(REPO_ROOT, 'scripts/bounded-live-launcher.mjs')"));
  assert(!packagerSrc.includes('sql-bounded-live-launcher.mjs'));

  const staging = mkdtempSync(join(tmpdir(), 'mev-packaged-launcher-'));
  try {
    for (const file of [
      'orderflow-source-catalog.mjs',
      'bounded-live-launcher.mjs',
      'sql-live-policy.mjs',
      'production-startup-package.mjs',
      'bounded-live-run-cleanup.mjs',
    ]) {
      copyFileSync(new URL('./' + file, import.meta.url), join(staging, file));
    }
    // production-startup-package.mjs inside a packaged release loads from ./runtime/listener/src/searcher/production-startup-package.mjs
    mkdirSync(join(staging, 'runtime/listener/src/searcher'), { recursive: true });
    copyFileSync(
      new URL('../listener/src/searcher/production-startup-package.mjs', import.meta.url),
      join(staging, 'runtime/listener/src/searcher/production-startup-package.mjs'),
    );
    copyFileSync(
      new URL('../listener/src/searcher/protocol-acceptance-guard-core.mjs', import.meta.url),
      join(staging, 'runtime/listener/src/searcher/protocol-acceptance-guard-core.mjs'),
    );
    mkdirSync(join(staging, 'acceptance'), { recursive: true });
    const cutoffHash = '0x' + 'b'.repeat(64);
    writeFileSync(
      join(staging, 'acceptance/activation.json'),
      JSON.stringify({
        activeSelectors: ['0x128acb08'],
        familyEnv: { SEARCHER_FAMILY_SELECTOR_128ACB08_ENABLED: '1' },
        discoveryToBlock: 100,
        discoveryHash: cutoffHash,
      }) + '\n',
    );
    writeFileSync(join(staging, 'fresh-boundary.test.mjs'), buildFreshBoundaryTestSource(100, 100_000));

    // Notice bounded-live-ready.mjs and protocol-acceptance-guard.mjs are intentionally absent in staging,
    // matching what package-manual-live-release.mjs seals.
    // Strip NODE_TEST_CONTEXT and any inherited --test-reporter flags so the nested --test run executes
    // cleanly even when the outer test runner sets NODE_OPTIONS="--test-reporter=tap".
    const { NODE_TEST_CONTEXT: _ctx, NODE_OPTIONS: rawNodeOpts, ...childEnv } = process.env;
    const cleanedNodeOpts = (rawNodeOpts ?? '')
      .replace(/--test-reporter-destination(?:=\S+|\s+\S+)/g, '')
      .replace(/--test-reporter(?:=\S+|\s+\S+)/g, '')
      .trim();
    if (cleanedNodeOpts) childEnv.NODE_OPTIONS = cleanedNodeOpts;
    const packagedBoundary = spawnSync(
      process.execPath,
      ['--test', '--test-reporter=tap', join(staging, 'fresh-boundary.test.mjs')],
      {
        encoding: 'utf8',
        env: childEnv,
      },
    );
    const tapOut = `${packagedBoundary.stdout}${packagedBoundary.stderr}`;
    assert.match(tapOut, /(?:#|ℹ) pass [1-9]/, 'nested fresh-boundary tests must actually run');
    assert.match(tapOut, /(?:#|ℹ) fail 0\b/, 'nested fresh-boundary tests must have 0 failures');
    assert.match(tapOut, /(?:#|ℹ) skipped 0\b/, 'nested fresh-boundary tests must have 0 skipped');
    assert.equal(packagedBoundary.status, 0, packagedBoundary.stderr || packagedBoundary.stdout);

    // Also verify packaged makeRunConfig for both blockscan and backrun strategies directly via Node
    const cfgProbe = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import assert from 'node:assert/strict';
        import { createHash } from 'node:crypto';
        import { realpathSync } from 'node:fs';
        import { makeRunConfig, parseArguments } from ${JSON.stringify(join(staging, 'bounded-live-launcher.mjs'))};
        assert.equal(parseArguments(['--check']).blocks, 3000);
        const releaseDir = realpathSync(${JSON.stringify(staging)});
        const profile = { wallet: ${JSON.stringify(PRODUCTION_BOTVM_OWNER)}, executor: ${JSON.stringify(PRODUCTION_BOTVM_ADDRESS)},
          executorCodeHash: ${JSON.stringify(PRODUCTION_BOTVM_CODE_HASH)}, release: releaseDir,
          node: releaseDir + '/bin/node',
          runs: '/opt/mev-cloud/manual-live/runs', rpcFile: '/opt/mev-cloud/manual-live/rpc-private.json' };
        const files = [['bin/node', ${JSON.stringify('0'.repeat(64))}], ['checks.json', ${JSON.stringify('0'.repeat(64))}],
            ['production-startup-package.mjs', ${JSON.stringify('0'.repeat(64))}], ['sql-live-policy.mjs', ${JSON.stringify('0'.repeat(64))}],
            ['bounded-live-launcher.mjs', ${JSON.stringify('0'.repeat(64))}], ['bounded-live-run-cleanup.mjs', ${JSON.stringify('0'.repeat(64))}],
            ['acceptance/activation.json', ${JSON.stringify('0'.repeat(64))}], ['acceptance/protocol-acceptance-receipt.json', ${JSON.stringify('0'.repeat(64))}],
            ['runtime/out/BotVM.sol/BotVM.json', ${JSON.stringify('0'.repeat(64))}], ['runtime/listener/src/searcher/production-startup-package.mjs', ${JSON.stringify('0'.repeat(64))}],
            ['runtime/listener/src/searcher/main.ts', ${JSON.stringify('0'.repeat(64))}], ['runtime/listener/rust-enumerator/blockscan_enumerator.node', ${JSON.stringify('0'.repeat(64))}],
            ['runtime/listener/rust-enumerator/blockscan_enumerator.build.json', ${JSON.stringify('0'.repeat(64))}],
            ['runtime-input/candidate-instances.ndjson.gz', ${JSON.stringify('0'.repeat(64))}], ['runtime-input/fixed-edge-manifest.json', ${JSON.stringify('0'.repeat(64))}],
            ['runtime-input/funding.json', ${JSON.stringify('0'.repeat(64))}], ['runtime-input/sql-live-input.json', ${JSON.stringify('d'.repeat(64))}]];
        const sourceBundleSha256 = createHash('sha256').update(JSON.stringify(files.filter(([name]) => name.startsWith('runtime/')))).digest('hex');
        const release = { schemaVersion: 1, head: ${JSON.stringify('a'.repeat(40))}, sourceBundleSha256,
          ready24: { inputPath: releaseDir + '/runtime-input/sql-live-input.json', inputSha256: ${JSON.stringify('d'.repeat(64))},
            rows: 10, fromBlock: 90, toBlock: 100, cutoffHash: ${JSON.stringify(cutoffHash)} },
          priceSource: 'native-fresh', blocks: 3000,
          config: (await import(${JSON.stringify(join(staging, 'production-startup-package.mjs'))})).buildSealedLiveSettings({ SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: '0' }),
          files };
        const bs = makeRunConfig(profile, '/runs/bs', release, { resumePrices: '0', strategy: 'blockscan' });
        const br = makeRunConfig(profile, '/runs/br', release, { resumePrices: '0', strategy: 'backrun' });
        const ss = makeRunConfig(profile, '/runs/ss', release, { resumePrices: '0', strategy: 'state-stream' });
        const bpShadow = makeRunConfig(profile, '/runs/bp', release, { resumePrices: '0', strategy: 'backrun-pamm' });
        const bpLive = makeRunConfig(profile, '/runs/bpl', release, { resumePrices: '0', strategy: 'backrun-pamm', pammOverlay: 'live' });
        assert.equal(bs.SEARCHER_BACKRUN_TRIGGER, undefined);
        assert.equal(bs.SEARCHER_BACKRUN_ALLOW_LIVE, undefined);
        assert.equal(br.SEARCHER_BACKRUN_TRIGGER, 'mev-blocker,public-mempool,builder-state-stream,servo,mev-share');
        assert.equal(br.SEARCHER_BACKRUN_ALLOW_LIVE, '1');
        assert.equal(br.SEARCHER_BUILDER_STATE_STREAM_LIVE, '1');
        assert.equal(br.SEARCHER_BACKRUN_SHADOW_LOG, '/runs/br/backrun-shadow.jsonl');
        assert.equal(br.SEARCHER_PUBLIC_MEMPOOL_SHADOW_LOG, '/runs/br/backrun-builder-shadow.jsonl');
        assert.equal(br.SEARCHER_STATE_STREAM_SHADOW_LOG, '/runs/br/state-stream-shadow.jsonl');
        assert.equal(br.SEARCHER_SERVO_SHADOW_LOG, '/runs/br/backrun-servo-shadow.jsonl');
        assert.equal(br.SEARCHER_MEV_SHARE_SHADOW_LOG, '/runs/br/backrun-mev-share-shadow.jsonl');
        assert.equal(br.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE, 'live');
        assert.equal(br.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM, '1');
        assert.equal(br.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_SHADOW_LOG, '/runs/br/backrun-pamm-overlay-shadow.jsonl');
        assert.equal(ss.SEARCHER_BACKRUN_TRIGGER, 'builder-state-stream');
        assert.equal(ss.SEARCHER_BUILDER_STATE_STREAM_LIVE, '1');
        assert.equal(ss.SEARCHER_STATE_STREAM_SHADOW_LOG, '/runs/ss/state-stream-shadow.jsonl');
        assert.equal(ss.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM, undefined);
        assert.equal(bpShadow.SEARCHER_BACKRUN_TRIGGER, 'mev-blocker,public-mempool,builder-state-stream,servo,mev-share');
        assert.equal(bpShadow.SEARCHER_BUILDER_STATE_STREAM_LIVE, '1');
        assert.equal(bpShadow.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE, 'shadow');
        assert.equal(bpShadow.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM, '0');
        assert.equal(bpShadow.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_SHADOW_LOG, '/runs/bp/backrun-pamm-overlay-shadow.jsonl');
        assert.equal(bpLive.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM_MODE, 'live');
        assert.equal(bpLive.SEARCHER_PUBLIC_MEMPOOL_OVERLAY_PAMM, '1');
        `,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(cfgProbe.status, 0, cfgProbe.stderr || cfgProbe.stdout);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
});

test('evaluateContinuationJournalCompatibility fails closed on L0 mismatch and passes on match or empty journal', () => {
  const oldId = 'b'.repeat(64);
  const newId = 'c'.repeat(64);
  const mismatch = evaluateContinuationJournalCompatibility(
    { continuationIdentity: newId },
    { status: 'ready', identity: oldId, tip: { number: 26640000, hash: '0x' + '1'.repeat(64), generation: 1 } },
  );
  assert.equal(mismatch.compatible, false);
  assert.equal(mismatch.requiresFreshPrices, true);
  assert.match(mismatch.reason, /--fresh-prices/);

  const match = evaluateContinuationJournalCompatibility(
    { continuationIdentity: newId },
    { status: 'ready', identity: newId, tip: { number: 26650000, hash: '0x' + '2'.repeat(64), generation: 2 } },
  );
  assert.equal(match.compatible, true);
  assert.equal(match.requiresFreshPrices, false);

  const empty = evaluateContinuationJournalCompatibility(
    { continuationIdentity: newId },
    { status: 'empty', identity: null, tip: null },
  );
  assert.equal(empty.compatible, true);
  assert.equal(empty.requiresFreshPrices, true);
});

test('P0-2: parseRpcFileEndpoints validates optional Reth MAINNET_WS_URL & SEARCHER_PUBLIC_MEMPOOL_WS_URL and redactLauncherLine scrubs ws/wss secrets', () => {
  const minimal = parseRpcFileEndpoints({ MAINNET_RPC_URL: 'http://127.0.0.1:8545' });
  assert.deepEqual(minimal, { endpoint: 'http://127.0.0.1:8545' });

  const withBlankOptionals = parseRpcFileEndpoints({
    MAINNET_RPC_URL: 'http://127.0.0.1:8545',
    MAINNET_WS_URL: '',
    SEARCHER_PUBLIC_MEMPOOL_WS_URL: null,
  });
  assert.deepEqual(withBlankOptionals, { endpoint: 'http://127.0.0.1:8545' });

  const rethHybrid = parseRpcFileEndpoints({
    MAINNET_RPC_URL: 'http://127.0.0.1:8545',
    MAINNET_WS_URL: 'ws://127.0.0.1:8546',
    SEARCHER_PUBLIC_MEMPOOL_WS_URL: 'wss://eth-mainnet.g.alchemy.com/v2/SUPER_SECRET_WS_TOKEN_123456',
    SEARCHER_BUILDER_REGION: 'EU',
    SEARCHER_HOT_ENGINE_MODE: 'LEGACY',
    SEARCHER_MDBX_STATE_DB: '0',
    SEARCHER_BEACON_SSE_URL: 'http://127.0.0.1:5052',
  });
  assert.deepEqual(rethHybrid, {
    endpoint: 'http://127.0.0.1:8545',
    wsEndpoint: 'ws://127.0.0.1:8546',
    publicMempoolWsEndpoint: 'wss://eth-mainnet.g.alchemy.com/v2/SUPER_SECRET_WS_TOKEN_123456',
    builderRegion: 'eu',
    hotEngineMode: 'legacy',
    mdbxStateDb: '0',
    beaconSseUrl: 'http://127.0.0.1:5052',
  });
  const mdbxMode = parseRpcFileEndpoints({
    MAINNET_RPC_URL: 'http://127.0.0.1:8545',
    SEARCHER_HOT_ENGINE_MODE: 'MDBX',
    SEARCHER_MDBX_STATE_DB: '/mnt/reth/mainnet/db',
  });
  assert.deepEqual(mdbxMode, {
    endpoint: 'http://127.0.0.1:8545',
    hotEngineMode: 'mdbx',
    mdbxStateDb: '/mnt/reth/mainnet/db',
  });

  for (const badDoc of [
    {},
    { MAINNET_RPC_URL: '' },
    { MAINNET_RPC_URL: 'http://127.0.0.1:8545', MAINNET_WS_URL: 'http://127.0.0.1:8546' },
    { MAINNET_RPC_URL: 'http://127.0.0.1:8545', SEARCHER_PUBLIC_MEMPOOL_WS_URL: 'https://example.com/v2/abc' },
    { MAINNET_RPC_URL: 'http://127.0.0.1:8545', MAINNET_WS_URL: 'ws://127.0.0.1:8546 with spaces' },
    { MAINNET_RPC_URL: 'http://127.0.0.1:8545', SEARCHER_BUILDER_REGION: 'ap' },
    { MAINNET_RPC_URL: 'http://127.0.0.1:8545', SEARCHER_HOT_ENGINE_MODE: 'turbo-invalid' },
    { MAINNET_RPC_URL: 'http://127.0.0.1:8545', SEARCHER_MDBX_STATE_DB: 'relative/path' },
    { MAINNET_RPC_URL: 'http://127.0.0.1:8545', SEARCHER_BEACON_SSE_URL: 'ws://127.0.0.1:5052' },
  ]) {
    assert.throws(() => parseRpcFileEndpoints(badDoc));
  }

  const launcherSource = readFileSync(new URL('./bounded-live-launcher.mjs', import.meta.url), 'utf8');
  assert.equal((launcherSource.match(/eth_getHeaderByNumber/g) ?? []).length >= 3, true);

  const scrubbed = redactLauncherLine(
    'connected ws://127.0.0.1:8546/secret and wss://eth-mainnet.g.alchemy.com/v2/SUPER_SECRET_WS_TOKEN_123456',
    [rethHybrid.endpoint, rethHybrid.wsEndpoint, rethHybrid.publicMempoolWsEndpoint],
  );
  assert.equal(scrubbed.includes('SUPER_SECRET_WS_TOKEN_123456'), false);
  assert.equal(scrubbed.includes('8546/secret'), false);
});

test('SqlPublications exact conservation accounts for dormant State-Stream standby edges (<= quarantined)', () => {
  const now0 = 1_000_000;
  const hPin = '0x' + 'aa'.repeat(32);
  const pub = new SqlPublications(now0, { rows: 100 }, { number: 90, hash: hPin });
  pub.observe('[searcher/live] mode=live-submit', now0 + 1);
  pub.observe(`[searcher/sql-source-index] ${JSON.stringify({ rows: 100, processed: 100, sourceBlock: 90, identityReads: 0, candidateDirections: 95, unavailable: 5 })}`, now0 + 2);
  pub.observe(`[searcher/sql-leg-disposition] ${JSON.stringify({ sourceBlock: 90, reason: 'gate4-untrackable-silent-state', sqlEdgeKeys: ['q1', 'q2', 'q3'] })}`, now0 + 3);
  pub.observe(`[searcher/sql-startup-intake] ${JSON.stringify({ rows: 100, sourceBlock: 90, identityMode: 'source-lazy-on-quote', sourceBound: 0, candidateDirections: 92, unavailable: 8, stateStreamStandby: 2 })}`, now0 + 4);
  pub.observe(`[searcher/live] SQL input dispositions: ${JSON.stringify({ rows: 100, boundDirections: 0, trialDirections: 92, unavailableDirections: 8, identityReads: 0, privateRecipes: 0, fundingOffers: 10 })}`, now0 + 5);
  pub.observe(`[searcher/live] strict startup coverage restored: cutoff=90:${hPin} sources=92`, now0 + 6);
  // 92 active + 2 dormant standby = 94 catalog edges
  pub.observe(`[searcher/live] SQL runtime catalog loaded: generation=90 cutoff=90 catalog_hash=${'f'.repeat(64)} instances=94 edges=94`, now0 + 7);
  assert.equal(pub.ready, true);

  // Resumed continuation ready-reconciled conservation must also include stateStreamStandby edges (94)
  const resPub = new SqlPublications(now0, { rows: 100 }, { number: 90, hash: hPin }, {
    resumePrices: '1',
    expectedTip: { number: 95, hash: '0x' + 'bb'.repeat(32), generation: 1 },
    expectedIdentity: '1'.repeat(64),
  });
  resPub.observe('[searcher/live] mode=live-submit', now0 + 1);
  resPub.observe(`[searcher/sql-source-index] ${JSON.stringify({ rows: 100, processed: 100, sourceBlock: 90, identityReads: 0, candidateDirections: 95, unavailable: 5 })}`, now0 + 2);
  resPub.observe(`[searcher/sql-leg-disposition] ${JSON.stringify({ sourceBlock: 90, reason: 'gate4-untrackable-silent-state', sqlEdgeKeys: ['q1', 'q2', 'q3'] })}`, now0 + 3);
  resPub.observe(`[searcher/sql-startup-intake] ${JSON.stringify({ rows: 100, sourceBlock: 90, identityMode: 'source-lazy-on-quote', sourceBound: 0, candidateDirections: 92, unavailable: 8, stateStreamStandby: 2 })}`, now0 + 4);
  resPub.observe(`[searcher/live] SQL input dispositions: ${JSON.stringify({ rows: 100, boundDirections: 0, trialDirections: 92, unavailableDirections: 8, identityReads: 0, privateRecipes: 0, fundingOffers: 10 })}`, now0 + 5);
  resPub.observe(`[searcher/live] strict startup coverage restored: cutoff=90:${hPin} sources=92`, now0 + 6);
  resPub.observe(`[searcher/live] SQL runtime catalog loaded: generation=90 cutoff=90 catalog_hash=${'f'.repeat(64)} instances=94 edges=94`, now0 + 7);
  resPub.observe(`[searcher/live-continuation] ${JSON.stringify({ phase: 'ready-reconciled', retainedBoundDirections: 92, unboundFreshDirections: 2, unsupportedDirections: 0, priorConsumedDirections: 94, nextConsumedDirections: 94, addedDirections: 0, removedDirections: 0 })}`, now0 + 8);
  assert.equal(Boolean(resPub.reconciled), true);

  // Reject standby > quarantined!
  const bad = new SqlPublications(now0, { rows: 100 }, { number: 90, hash: hPin });
  bad.observe('[searcher/live] mode=live-submit', now0 + 1);
  bad.observe(`[searcher/sql-source-index] ${JSON.stringify({ rows: 100, processed: 100, sourceBlock: 90, identityReads: 0, candidateDirections: 95, unavailable: 5 })}`, now0 + 2);
  bad.observe(`[searcher/sql-leg-disposition] ${JSON.stringify({ sourceBlock: 90, reason: 'gate4-untrackable-silent-state', sqlEdgeKeys: ['q1'] })}`, now0 + 3);
  assert.throws(() =>
    bad.observe(`[searcher/sql-startup-intake] ${JSON.stringify({ rows: 100, sourceBlock: 90, identityMode: 'source-lazy-on-quote', sourceBound: 0, candidateDirections: 94, unavailable: 6, stateStreamStandby: 2 })}`, now0 + 4),
  );
});

test('shared startup cache helpers keep runDir self-contained and wire supervise seed/persist hooks', () => {
  assert.equal(SHARED_STARTUP_CACHE_DIR, '/opt/mev-cloud/manual-live/shared-startup-cache');
  assert.deepEqual([...SHARED_STARTUP_CACHE_FILES], ['program-bindings-cache.json', 'sql-topology-cache.json']);
  assert.equal(typeof seedSharedStartupCaches, 'function');
  assert.equal(typeof persistSharedStartupCaches, 'function');
  assert.equal(isSharedStartupCacheEnabled({}), true);
  assert.equal(isSharedStartupCacheEnabled({ SEARCHER_SHARED_STARTUP_CACHE: '0' }), false);

  const launcherSrc = readFileSync(new URL('./bounded-live-launcher.mjs', import.meta.url), 'utf8');
  const superviseSrc = launcherSrc.slice(launcherSrc.indexOf('async function supervise('), launcherSrc.indexOf('\nexport async function main('));
  const seedPos = superviseSrc.indexOf('seedSharedStartupCaches(');
  const spawnPos = superviseSrc.indexOf('child = spawn(');
  const caughtUpPos = superviseSrc.indexOf('"phase":"caught-up"');
  const finallyPos = superviseSrc.indexOf('} finally {');
  const shutdownPersistPos = superviseSrc.indexOf('persistSharedStartupCaches(', finallyPos);
  assert(seedPos > 0 && seedPos < spawnPos, 'seedSharedStartupCaches must run before child spawn');
  assert(caughtUpPos > spawnPos, 'caught-up persist hook must be wired in child stdout observer');
  assert(shutdownPersistPos > finallyPos, 'persistSharedStartupCaches must be wired in finally shutdown hook');
});
