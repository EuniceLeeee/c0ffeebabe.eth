import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  SHARED_STARTUP_CACHE_DIR,
  SHARED_STARTUP_CACHE_FILES,
  classifyStopReason,
  failureEvidence,
  isSharedStartupCacheEnabled,
  makeRunConfig,
  permitModeForStrategy,
  persistSharedStartupCaches,
  redactLauncherLine,
  retryableBalanceFailure,
  RENEW_INTERVAL_MS,
  RENEW_RETRY_MS,
  RENEW_RPC_DEADLINE_MS,
  seedSharedStartupCaches,
  sha,
  STRATEGIES,
} from './bounded-live-launcher.mjs';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function makeBindingsDoc(count, prefix = 'edge') {
  const bindings = {};
  for (let i = 0; i < count; i++) {
    bindings[`${prefix}:${i}`] = {
      programKey: `parameters:${String(i).padStart(64, '0')}`,
      programId: `prog-${i}`,
    };
  }
  return JSON.stringify({ format: 'selector-program-bindings-cache/v1', bindings }, null, 2) + '\n';
}

function makeTopologyDoc(count, prefix = '0xpool') {
  const topo = {};
  for (let i = 0; i < count; i++) {
    topo[`${prefix}${i}:0x12345678`] = `0x${String(i).padStart(64, 'a')}`;
  }
  return JSON.stringify({ format: 'sql-topology-fold-cache/v1', topo, v4: {} });
}

test('a) seedSharedStartupCaches seeds both caches from shared-startup-cache/<sha16>/ with mode 0o600 and validates sha256', () => {
  const root = mkdtempSync(join(tmpdir(), 'mev-shared-cache-a-'));
  try {
    const sharedCacheRoot = join(root, 'shared-startup-cache');
    const runsRoot = join(root, 'runs');
    const runDir = join(runsRoot, 'live-2026-12-23T11-00-00-000Z-11111111');
    const scopedDir = join(sharedCacheRoot, SHA_A.slice(0, 16));
    mkdirSync(scopedDir, { recursive: true, mode: 0o700 });
    mkdirSync(runDir, { recursive: true, mode: 0o700 });

    const bindingsPayload = makeBindingsDoc(5);
    const topoPayload = makeTopologyDoc(4);
    writeFileSync(join(scopedDir, 'program-bindings-cache.json'), bindingsPayload, { mode: 0o600 });
    writeFileSync(join(scopedDir, 'sql-topology-cache.json'), topoPayload, { mode: 0o600 });

    // Invalid or missing sha256 safely returns { seeded: [], source: 'none' } without throwing.
    for (const badSha of [undefined, null, '', 'not-hex', 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65)]) {
      const invalidRes = seedSharedStartupCaches({
        sharedCacheRoot,
        runsRoot,
        runDir,
        sqlInputSha256: badSha,
        env: {},
      });
      assert.deepEqual(invalidRes.seeded, []);
      assert.equal(invalidRes.source, 'none');
    }

    const logs = [];
    const result = seedSharedStartupCaches({
      sharedCacheRoot,
      runsRoot,
      runDir,
      sqlInputSha256: SHA_A.toUpperCase(), // case-insensitive hex normalization
      onLog: msg => logs.push(msg),
      env: {},
    });

    assert.deepEqual(result.seeded, [...SHARED_STARTUP_CACHE_FILES]);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.source, 'shared');
    assert.equal(result.scopedDir, scopedDir);
    assert.equal(logs.length, 2);

    for (const [name, expected] of [
      ['program-bindings-cache.json', bindingsPayload],
      ['sql-topology-cache.json', topoPayload],
    ]) {
      const target = join(runDir, name);
      assert.equal(readFileSync(target, 'utf8'), expected);
      assert.equal(lstatSync(target).mode & 0o777, 0o600, `${name} must have mode 0o600`);
    }
    // No leftover temp files in runDir.
    assert.deepEqual(readdirSync(runDir).sort(), [...SHARED_STARTUP_CACHE_FILES].sort());

    // Pre-existing file in runDir is skipped while missing sibling file is seeded.
    const runDir2 = join(runsRoot, 'live-2026-12-23T11-05-00-000Z-22222222');
    mkdirSync(runDir2, { recursive: true, mode: 0o700 });
    const existingBindings = makeBindingsDoc(1, 'already-seeded');
    writeFileSync(join(runDir2, 'program-bindings-cache.json'), existingBindings, { mode: 0o600 });

    const partialRes = seedSharedStartupCaches({
      sharedCacheRoot,
      runsRoot,
      runDir: runDir2,
      sqlInputSha256: SHA_A,
      env: {},
    });
    assert.deepEqual(partialRes.seeded, ['sql-topology-cache.json']);
    assert.deepEqual(partialRes.skipped, ['program-bindings-cache.json']);
    assert.equal(partialRes.source, 'shared');
    assert.equal(readFileSync(join(runDir2, 'program-bindings-cache.json'), 'utf8'), existingBindings);
    assert.equal(readFileSync(join(runDir2, 'sql-topology-cache.json'), 'utf8'), topoPayload);
    assert.equal(lstatSync(join(runDir2, 'sql-topology-cache.json')).mode & 0o777, 0o600);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('b) bootstrap fallback seeds from newest matching runs/live-* dir, ignoring mismatched sha256, corrupt JSON, current runDir, and >20 cap', () => {
  const root = mkdtempSync(join(tmpdir(), 'mev-shared-cache-b-'));
  try {
    const sharedCacheRoot = join(root, 'shared-startup-cache'); // intentionally absent
    const runsRoot = join(root, 'runs');
    mkdirSync(runsRoot, { recursive: true, mode: 0o700 });

    const makePriorRun = (name, shaValue, files = {}) => {
      const dir = join(runsRoot, name);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (shaValue !== undefined) {
        writeFileSync(
          join(dir, 'config.json'),
          typeof shaValue === 'string'
            ? JSON.stringify({ SEARCHER_SQL_LIVE_INPUT_SHA256: shaValue })
            : '{broken-config',
        );
      }
      for (const [f, content] of Object.entries(files)) {
        writeFileSync(join(dir, f), content, { mode: 0o600 });
      }
      return dir;
    };

    const olderBindings = makeBindingsDoc(2, 'older');
    const olderTopo = makeTopologyDoc(2, '0xolder');
    const targetBindings = makeBindingsDoc(10, '5b6b08a4');
    const targetTopo = makeTopologyDoc(10, '0x5b6b08a4');
    const mismatchBindings = makeBindingsDoc(99, 'wrong-sha');
    const mismatchTopo = makeTopologyDoc(99, '0xwrong');

    // Older matching run
    makePriorRun('live-2026-12-23T08-00-00-000Z-aaaa1111', SHA_A, {
      'program-bindings-cache.json': olderBindings,
      'sql-topology-cache.json': olderTopo,
    });
    // Target newest valid matching run (like 5b6b08a4)
    makePriorRun('live-2026-12-23T09-41-42-671Z-5b6b08a4', SHA_A, {
      'program-bindings-cache.json': targetBindings,
      'sql-topology-cache.json': targetTopo,
    });
    // Newer run with mismatched SHA -> MUST be ignored
    makePriorRun('live-2026-12-23T09-50-00-000Z-bbbb2222', SHA_B, {
      'program-bindings-cache.json': mismatchBindings,
      'sql-topology-cache.json': mismatchTopo,
    });
    // Newer run with corrupt config.json -> MUST be ignored
    makePriorRun('live-2026-12-23T09-55-00-000Z-cccc3333', null, {
      'program-bindings-cache.json': mismatchBindings,
    });
    // Newer matching run with corrupt JSON / empty object / non-object caches -> MUST be skipped
    makePriorRun('live-2026-12-23T10-00-00-000Z-dddd4444', SHA_A, {
      'program-bindings-cache.json': '{"format": truncated',
      'sql-topology-cache.json': '[1, 2, 3]',
    });
    makePriorRun('live-2026-12-23T10-01-00-000Z-eeee5555', SHA_A, {
      'program-bindings-cache.json': '{}',
      'sql-topology-cache.json': 'null',
    });
    // Non-live directory -> MUST be ignored
    makePriorRun('preflight', SHA_A, {
      'program-bindings-cache.json': mismatchBindings,
    });

    // Current runDir itself has matching config.json and must NOT self-match
    const currentRun = makePriorRun('live-2026-12-23T10-05-00-000Z-ffffffff', SHA_A, {});

    const logs = [];
    const res = seedSharedStartupCaches({
      sharedCacheRoot,
      runsRoot,
      runDir: currentRun,
      sqlInputSha256: SHA_A,
      onLog: msg => logs.push(msg),
      env: {},
    });

    assert.deepEqual(res.seeded, [...SHARED_STARTUP_CACHE_FILES]);
    assert.equal(res.source, 'bootstrap-fallback');
    assert.equal(readFileSync(join(currentRun, 'program-bindings-cache.json'), 'utf8'), targetBindings);
    assert.equal(readFileSync(join(currentRun, 'sql-topology-cache.json'), 'utf8'), targetTopo);
    assert.equal(lstatSync(join(currentRun, 'program-bindings-cache.json')).mode & 0o777, 0o600);
    assert.equal(lstatSync(join(currentRun, 'sql-topology-cache.json')).mode & 0o777, 0o600);
    assert(logs.some(line => line.includes('corrupt-fallback-skipped')));

    // Corrupt shared file falls back to prior run while valid sibling seeds from shared (source: 'mixed')
    const scopedDir = join(sharedCacheRoot, SHA_A.slice(0, 16));
    mkdirSync(scopedDir, { recursive: true, mode: 0o700 });
    const sharedTopo = makeTopologyDoc(20, '0xshared');
    writeFileSync(join(scopedDir, 'program-bindings-cache.json'), '{not-valid-json', { mode: 0o600 });
    writeFileSync(join(scopedDir, 'sql-topology-cache.json'), sharedTopo, { mode: 0o600 });

    const mixedRun = join(runsRoot, 'live-2026-12-23T10-10-00-000Z-12345678');
    mkdirSync(mixedRun, { recursive: true, mode: 0o700 });
    const mixedLogs = [];
    const mixedRes = seedSharedStartupCaches({
      sharedCacheRoot,
      runsRoot,
      runDir: mixedRun,
      sqlInputSha256: SHA_A,
      onLog: msg => mixedLogs.push(msg),
      env: {},
    });
    assert.deepEqual(mixedRes.seeded, [...SHARED_STARTUP_CACHE_FILES]);
    assert.equal(mixedRes.source, 'mixed');
    assert.equal(mixedRes.sources['program-bindings-cache.json'].source, 'bootstrap-fallback');
    assert.equal(mixedRes.sources['sql-topology-cache.json'].source, 'shared');
    assert.equal(readFileSync(join(mixedRun, 'program-bindings-cache.json'), 'utf8'), targetBindings);
    assert.equal(readFileSync(join(mixedRun, 'sql-topology-cache.json'), 'utf8'), sharedTopo);
    assert(mixedLogs.some(line => line.includes('corrupt-shared-skipped')));

    // Verify 20-dir scan cap: 20 newer mismatched runs push an ancient matching run out of scan window
    const capRoot = join(root, 'cap-runs');
    mkdirSync(capRoot, { recursive: true, mode: 0o700 });
    const ancient = join(capRoot, 'live-2026-01-01T00-00-00-000Z-00000001');
    mkdirSync(ancient, { recursive: true, mode: 0o700 });
    writeFileSync(join(ancient, 'config.json'), JSON.stringify({ SEARCHER_SQL_LIVE_INPUT_SHA256: SHA_A }));
    writeFileSync(join(ancient, 'sql-topology-cache.json'), targetTopo, { mode: 0o600 });
    for (let i = 1; i <= 20; i++) {
      const d = join(capRoot, `live-2026-12-23T09-${String(i).padStart(2, '0')}-00-000Z-${String(i).padStart(8, '0')}`);
      mkdirSync(d, { recursive: true, mode: 0o700 });
      writeFileSync(join(d, 'config.json'), JSON.stringify({ SEARCHER_SQL_LIVE_INPUT_SHA256: SHA_B }));
    }
    const capTarget = join(capRoot, 'live-2026-12-23T12-00-00-000Z-99999999');
    mkdirSync(capTarget, { recursive: true, mode: 0o700 });
    const capRes = seedSharedStartupCaches({
      sharedCacheRoot: join(root, 'empty-shared'),
      runsRoot: capRoot,
      runDir: capTarget,
      sqlInputSha256: SHA_A,
      env: {},
    });
    assert.deepEqual(capRes.seeded, []);
    assert.equal(capRes.source, 'none');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('c) persistSharedStartupCaches writes atomically (0o600), updates when larger, and REFUSES smaller partial or corrupt overwrites', () => {
  const root = mkdtempSync(join(tmpdir(), 'mev-shared-cache-c-'));
  try {
    const sharedCacheRoot = join(root, 'shared-startup-cache');
    const runDir = join(root, 'run-1');
    mkdirSync(runDir, { recursive: true, mode: 0o700 });

    const smallBindings = makeBindingsDoc(3, 'partial');
    const fullBindings = makeBindingsDoc(40, 'full');
    const largerBindings = makeBindingsDoc(55, 'grown');
    const smallTopo = makeTopologyDoc(2, '0xpartial');
    const fullTopo = makeTopologyDoc(30, '0xfull');
    assert(fullBindings.length > smallBindings.length);
    assert(largerBindings.length > fullBindings.length);
    assert(fullTopo.length > smallTopo.length);

    writeFileSync(join(runDir, 'program-bindings-cache.json'), fullBindings, { mode: 0o600 });
    writeFileSync(join(runDir, 'sql-topology-cache.json'), fullTopo, { mode: 0o600 });

    const p1 = persistSharedStartupCaches({
      sharedCacheRoot,
      runDir,
      sqlInputSha256: SHA_A,
      env: {},
    });
    assert.deepEqual(p1.persisted, [...SHARED_STARTUP_CACHE_FILES]);
    assert.equal(p1.scopedDir, join(sharedCacheRoot, SHA_A.slice(0, 16)));
    assert.equal(lstatSync(p1.scopedDir).mode & 0o777, 0o700);
    for (const file of SHARED_STARTUP_CACHE_FILES) {
      assert.equal(lstatSync(join(p1.scopedDir, file)).mode & 0o777, 0o600);
    }
    assert.deepEqual(readdirSync(p1.scopedDir).sort(), [...SHARED_STARTUP_CACHE_FILES].sort());

    // Identical content skips unnecessary write (inode & mtime preserved)
    const beforeStat = lstatSync(join(p1.scopedDir, 'program-bindings-cache.json'));
    const pSame = persistSharedStartupCaches({
      sharedCacheRoot,
      runDir,
      sqlInputSha256: SHA_A,
      env: {},
    });
    assert.deepEqual(pSame.persisted, []);
    assert.equal(pSame.details['program-bindings-cache.json'].status, 'unchanged');
    assert.equal(pSame.details['sql-topology-cache.json'].status, 'unchanged');
    assert.equal(lstatSync(join(p1.scopedDir, 'program-bindings-cache.json')).ino, beforeStat.ino);

    // CRITICAL INVARIANT: smaller partial/aborted cache MUST NOT overwrite larger valid shared cache!
    const abortedRun = join(root, 'run-aborted');
    mkdirSync(abortedRun, { recursive: true, mode: 0o700 });
    writeFileSync(join(abortedRun, 'program-bindings-cache.json'), smallBindings, { mode: 0o600 });
    writeFileSync(join(abortedRun, 'sql-topology-cache.json'), smallTopo, { mode: 0o600 });
    const regressLogs = [];
    const pRegress = persistSharedStartupCaches({
      sharedCacheRoot,
      runDir: abortedRun,
      sqlInputSha256: SHA_A,
      onLog: msg => regressLogs.push(msg),
      env: {},
    });
    assert.deepEqual(pRegress.persisted, []);
    assert.equal(pRegress.details['program-bindings-cache.json'].status, 'skipped-smaller-than-shared');
    assert.equal(pRegress.details['sql-topology-cache.json'].status, 'skipped-smaller-than-shared');
    assert.equal(readFileSync(join(p1.scopedDir, 'program-bindings-cache.json'), 'utf8'), fullBindings);
    assert.equal(readFileSync(join(p1.scopedDir, 'sql-topology-cache.json'), 'utf8'), fullTopo);
    assert(regressLogs.some(l => l.includes('skipped-smaller-than-shared')));

    // Corrupt, empty {}, array, primitive, or symlink files MUST NOT overwrite shared cache!
    const corruptRun = join(root, 'run-corrupt');
    mkdirSync(corruptRun, { recursive: true, mode: 0o700 });
    const fakeLargeCorrupt = '{"format":"broken",' + 'x'.repeat(fullBindings.length + 500);
    for (const badPayload of [fakeLargeCorrupt, '{}', '{}\n', 'null', '[]', '"string"', '12345', '']) {
      writeFileSync(join(corruptRun, 'program-bindings-cache.json'), badPayload, { mode: 0o600 });
      const pBad = persistSharedStartupCaches({
        sharedCacheRoot,
        runDir: corruptRun,
        sqlInputSha256: SHA_A,
        env: {},
      });
      assert.deepEqual(pBad.persisted, []);
      assert.equal(pBad.details['program-bindings-cache.json'].status, 'invalid-or-empty');
      assert.equal(readFileSync(join(p1.scopedDir, 'program-bindings-cache.json'), 'utf8'), fullBindings);
    }

    // Symlink in runDir is rejected safely
    unlinkSync(join(corruptRun, 'program-bindings-cache.json'));
    symlinkSync(join(runDir, 'program-bindings-cache.json'), join(corruptRun, 'program-bindings-cache.json'));
    const pSym = persistSharedStartupCaches({
      sharedCacheRoot,
      runDir: corruptRun,
      sqlInputSha256: SHA_A,
      env: {},
    });
    assert.deepEqual(pSym.persisted, []);
    assert.equal(pSym.details['program-bindings-cache.json'].status, 'invalid-or-empty');

    // Larger valid cache atomically updates shared cache
    const grownRun = join(root, 'run-grown');
    mkdirSync(grownRun, { recursive: true, mode: 0o700 });
    writeFileSync(join(grownRun, 'program-bindings-cache.json'), largerBindings, { mode: 0o600 });
    const pGrown = persistSharedStartupCaches({
      sharedCacheRoot,
      runDir: grownRun,
      sqlInputSha256: SHA_A,
      env: {},
    });
    assert.deepEqual(pGrown.persisted, ['program-bindings-cache.json']);
    assert.equal(readFileSync(join(p1.scopedDir, 'program-bindings-cache.json'), 'utf8'), largerBindings);
    assert.equal(lstatSync(join(p1.scopedDir, 'program-bindings-cache.json')).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(p1.scopedDir).sort(), [...SHARED_STARTUP_CACHE_FILES].sort());

    // Self-healing: a corrupt larger file already in shared cache is replaced by a valid smaller cache
    writeFileSync(join(p1.scopedDir, 'sql-topology-cache.json'), '{corrupt' + 'y'.repeat(10000), { mode: 0o600 });
    const pHeal = persistSharedStartupCaches({
      sharedCacheRoot,
      runDir: abortedRun,
      sqlInputSha256: SHA_A,
      env: {},
    });
    assert.deepEqual(pHeal.persisted, ['sql-topology-cache.json']);
    assert.equal(readFileSync(join(p1.scopedDir, 'sql-topology-cache.json'), 'utf8'), smallTopo);

    // Same-size different-content update persists atomically
    const sameSizeDifferentTopo = makeTopologyDoc(2, '0xaltpool');
    assert.equal(sameSizeDifferentTopo.length, smallTopo.length);
    assert.notEqual(sameSizeDifferentTopo, smallTopo);
    writeFileSync(join(abortedRun, 'sql-topology-cache.json'), sameSizeDifferentTopo, { mode: 0o600 });
    const pSameSizeDiff = persistSharedStartupCaches({
      sharedCacheRoot,
      runDir: abortedRun,
      sqlInputSha256: SHA_A,
      env: {},
    });
    assert.deepEqual(pSameSizeDiff.persisted, ['sql-topology-cache.json']);
    assert.equal(readFileSync(join(p1.scopedDir, 'sql-topology-cache.json'), 'utf8'), sameSizeDifferentTopo);

    // Fail-safe: unwriteable/file-blocked sharedCacheRoot logs and never throws
    const blockedRoot = join(root, 'not-a-directory');
    writeFileSync(blockedRoot, 'blocker', { mode: 0o600 });
    const errLogs = [];
    const pBlocked = persistSharedStartupCaches({
      sharedCacheRoot: blockedRoot,
      runDir: grownRun,
      sqlInputSha256: SHA_A,
      onLog: msg => errLogs.push(msg),
      env: {},
    });
    assert.deepEqual(pBlocked.persisted, []);
    assert(errLogs.some(l => l.includes('mkdir-error')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('d) SEARCHER_SHARED_STARTUP_CACHE=0 opt-out cleanly skips seeding and persistence', () => {
  const root = mkdtempSync(join(tmpdir(), 'mev-shared-cache-d-'));
  const prevEnv = process.env.SEARCHER_SHARED_STARTUP_CACHE;
  try {
    assert.equal(isSharedStartupCacheEnabled({}), true);
    assert.equal(isSharedStartupCacheEnabled({ SEARCHER_SHARED_STARTUP_CACHE: '1' }), true);
    assert.equal(isSharedStartupCacheEnabled({ SEARCHER_SHARED_STARTUP_CACHE: '0' }), false);
    assert.equal(isSharedStartupCacheEnabled({}, { SEARCHER_SHARED_STARTUP_CACHE: '0' }), false);
    assert.equal(isSharedStartupCacheEnabled({ SEARCHER_SHARED_STARTUP_CACHE: '1' }, { SEARCHER_SHARED_STARTUP_CACHE: '0' }), true);

    const sharedCacheRoot = join(root, 'shared-startup-cache');
    const runsRoot = join(root, 'runs');
    const scopedDir = join(sharedCacheRoot, SHA_A.slice(0, 16));
    mkdirSync(scopedDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(scopedDir, 'program-bindings-cache.json'), makeBindingsDoc(5), { mode: 0o600 });
    writeFileSync(join(scopedDir, 'sql-topology-cache.json'), makeTopologyDoc(5), { mode: 0o600 });

    const runDir = join(runsRoot, 'live-2026-12-23T11-00-00-000Z-optout01');
    mkdirSync(runDir, { recursive: true, mode: 0o700 });

    // Via explicit env option
    const seedOptOut = seedSharedStartupCaches({
      sharedCacheRoot,
      runsRoot,
      runDir,
      sqlInputSha256: SHA_A,
      env: { SEARCHER_SHARED_STARTUP_CACHE: '0' },
    });
    assert.deepEqual(seedOptOut.seeded, []);
    assert.equal(seedOptOut.source, 'disabled');
    assert.equal(existsSync(join(runDir, 'program-bindings-cache.json')), false);
    assert.equal(existsSync(join(runDir, 'sql-topology-cache.json')), false);

    // Via process.env
    process.env.SEARCHER_SHARED_STARTUP_CACHE = '0';
    const seedProcEnv = seedSharedStartupCaches({
      sharedCacheRoot,
      runsRoot,
      runDir,
      sqlInputSha256: SHA_A,
    });
    assert.deepEqual(seedProcEnv.seeded, []);
    assert.equal(seedProcEnv.source, 'disabled');

    const freshShared = join(root, 'shared-optout-persist');
    writeFileSync(join(runDir, 'program-bindings-cache.json'), makeBindingsDoc(8), { mode: 0o600 });
    const persistProcEnv = persistSharedStartupCaches({
      sharedCacheRoot: freshShared,
      runDir,
      sqlInputSha256: SHA_A,
    });
    assert.deepEqual(persistProcEnv.persisted, []);
    assert.equal(persistProcEnv.disabled, true);
    assert.equal(existsSync(freshShared), false, 'persist must not create sharedCacheRoot when opted out');
  } finally {
    if (prevEnv === undefined) delete process.env.SEARCHER_SHARED_STARTUP_CACHE;
    else process.env.SEARCHER_SHARED_STARTUP_CACHE = prevEnv;
    rmSync(root, { recursive: true, force: true });
  }
});

test('e) supervise() SQL lifecycle wires seeding before spawn, caught-up persist, shutdown persist, and opt-out', async () => {
  assert.equal(SHARED_STARTUP_CACHE_DIR, '/opt/mev-cloud/manual-live/shared-startup-cache');

  const launcherSrc = readFileSync(new URL('./bounded-live-launcher.mjs', import.meta.url), 'utf8');
  const startIdx = launcherSrc.indexOf('async function supervise(');
  const endIdx = launcherSrc.indexOf('\nexport async function main(', startIdx);
  assert(startIdx >= 0 && endIdx > startIdx);
  const superviseSource = launcherSrc.slice(startIdx, endIdx).trim();

  async function runSqlSuperviseScenario({ optOut = false }) {
    const root = mkdtempSync(join(tmpdir(), 'mev-supervise-cache-'));
    try {
      const runsRoot = join(root, 'runs');
      const sharedCacheRoot = join(root, 'shared-startup-cache');
      const priorRun = join(runsRoot, 'live-2026-12-23T09-41-42-671Z-5b6b08a4');
      const runDir = join(runsRoot, 'live-2026-12-23T10-15-00-000Z-99999999');
      mkdirSync(priorRun, { recursive: true, mode: 0o700 });
      mkdirSync(runDir, { recursive: true, mode: 0o700 });

      const initialBindings = makeBindingsDoc(5, 'bootstrap');
      const initialTopo = makeTopologyDoc(5, '0xboot');
      const caughtUpBindings = makeBindingsDoc(15, 'caught-up');
      const caughtUpTopo = makeTopologyDoc(15, '0xcaught');
      const finalBindings = makeBindingsDoc(25, 'final');

      writeFileSync(join(priorRun, 'config.json'), JSON.stringify({ SEARCHER_SQL_LIVE_INPUT_SHA256: SHA_A }));
      writeFileSync(join(priorRun, 'program-bindings-cache.json'), initialBindings, { mode: 0o600 });
      writeFileSync(join(priorRun, 'sql-topology-cache.json'), initialTopo, { mode: 0o600 });

      const profilePath = join(root, 'profile.json');
      const markerPath = join(root, 'live-marker');
      const unit = 'mock-sql.service';
      const credDir = join(root, 'creds');
      mkdirSync(credDir, { recursive: true, mode: 0o700 });
      const credPath = join(credDir, 'owner');
      writeFileSync(profilePath, '{"mock":true}\n');
      writeFileSync(credPath, JSON.stringify({ OWNER_PRIVATE_KEY: 'mock-key' }));

      const profile = {
        wallet: '0x' + '1'.repeat(40),
        executor: '0x' + '2'.repeat(40),
        executorCodeHash: '0x' + '3'.repeat(64),
        release: join(root, 'release'),
        releaseSha256: 'e'.repeat(64),
        runs: runsRoot,
        node: process.execPath,
        rpcFile: join(root, 'rpc.json'),
      };
      const release = {
        ready24: {
          inputPath: join(profile.release, 'runtime-input/sql-live-input.json'),
          inputSha256: SHA_A,
          rows: 100,
          fromBlock: 90,
          toBlock: 100,
          cutoffHash: '0x' + 'c'.repeat(64),
        },
        priceSource: 'shared-live-journal',
        head: 'f'.repeat(40),
        sourceBundleSha256: 'd'.repeat(64),
      };
      const config = {
        SEARCHER_SQL_LIVE_INPUT_PATH: release.ready24.inputPath,
        SEARCHER_SQL_LIVE_INPUT_SHA256: SHA_A,
        SEARCHER_BLOCKSCAN_PROFIT_MODE: 'positive-ev',
        SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR: join(root, 'price-continuation'),
        SEARCHER_PROGRAM_BINDINGS_CACHE_FILE: join(runDir, 'program-bindings-cache.json'),
        SEARCHER_SQL_TOPOLOGY_CACHE_FILE: join(runDir, 'sql-topology-cache.json'),
        SEARCHER_CREDIT_LIVE_MARKER_PATH: join(runDir, 'permit.json'),
      };
      const request = {
        runId: 'live-2026-12-23T10-15-00-000Z-99999999',
        profileSha256: sha(readFileSync(profilePath)),
        releaseSha256: profile.releaseSha256,
        credentialName: 'owner',
        userInitiated: true,
        blocks: 10,
        profitMode: 'positive-ev',
        catchupSource: 'rpc',
        strategy: 'blockscan',
        resumePrices: '0',
        inputSha256: SHA_A,
      };
      writeFileSync(join(runDir, 'request.json'), JSON.stringify(request));
      writeFileSync(join(runDir, 'config.json'), JSON.stringify(config));

      const proc = new EventEmitter();
      proc.exitCode = 0;
      proc.env = {
        CREDENTIALS_DIRECTORY: '/run/credentials/' + unit,
        ...(optOut ? { SEARCHER_SHARED_STARTUP_CACHE: '0' } : {}),
      };

      const child = new EventEmitter();
      Object.assign(child, { pid: 456, exitCode: null, signalCode: null, stdout: {}, stderr: {} });
      child.kill = () => true;

      const lineStreams = [];
      let seededBeforeSpawn = null;
      let persistCalls = 0;
      const wrappedPersist = ctx => {
        persistCalls++;
        return persistSharedStartupCaches(ctx);
      };
      const check = {
        balance: 2_000_000_000_000_000n,
        endpoint: 'http://127.0.0.1:8545',
        startupPin: { number: 100, hash: '0x' + 'c'.repeat(64) },
        journal: null,
        ethers: { Wallet: class { constructor() { this.address = profile.wallet; } } },
        provider: { destroy() {} },
      };

      // Stub SqlPublications that accepts caught-up line cleanly
      class StubRunWindow {
        constructor() {
          this.first = null;
          this.last = null;
          this.permit = {
            status: 'pending',
            startedAtMs: Date.now(),
            deadlineAtMs: Date.now() + 60000,
            validUntilMs: Date.now() + 30000,
            minimumBalanceWei: '1',
          };
        }
        observe() { return null; }
        stop() { this.permit.status = 'stopped'; this.permit.validUntilMs = 0; return { ...this.permit }; }
      }

      const logLines = [];
      const deps = {
        dirname, join, assert, sha, shaFile: () => '0'.repeat(64),
        RunWindow: StubRunWindow, makeRunConfig,
        buildRunConfigForStartAndSupervise: () => structuredClone(config),
        redactLauncherLine,
        resolveSupervisorOrderflowCredentials: (_s, c) => ({ owner: c.OWNER_PRIVATE_KEY, mevBlockerKey: undefined, credentialEnv: {} }),
        STRATEGIES, permitModeForStrategy,
        resolveResumePrices: () => '0',
        SQL_BLOCKS: 3000, SQL_PROFIT_MODE: 'positive-ev',
        verifySqlTables() {}, inspectLiveContinuationJournal() {}, seedBindingsCacheFromContinuation() {},
        isSharedStartupCacheEnabled,
        seedSharedStartupCaches,
        persistSharedStartupCaches: wrappedPersist,
        chmodSync, rmSync,
        classifyStopReason, failureEvidence,
        readMemoryState: () => ({}),
        readWalletBalance: async () => 2_000_000_000_000_000n,
        retryableBalanceFailure,
        RENEW_RPC_DEADLINE_MS, RENEW_RETRY_MS, RENEW_INTERVAL_MS,
        recordRenewal() {},
        UNIT: unit, MARKER: markerPath, WALL_MS: 43_200_000,
        process: proc,
        json: file => JSON.parse(readFileSync(file === '/run/credentials/' + unit + '/owner' ? credPath : file, 'utf8')),
        realpathSync: file => file,
        readFileSync, existsSync,
        assertNoSearcher() {}, privateRegular() {},
        inspector: async () => check,
        exclusiveJson: (file, value) => writeFileSync(file, JSON.stringify(value), { flag: 'wx', mode: 0o600 }),
        writeAtomic: (file, value) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 }),
        writeFileSync: (file, value, opts) => {
          if (typeof file === 'number') { logLines.push(String(value)); return; }
          writeFileSync(file, value, opts);
        },
        openSync: () => 99, closeSync() {}, unlinkSync,
        spawn: () => {
          seededBeforeSpawn = {
            bindings: existsSync(join(runDir, 'program-bindings-cache.json')),
            topo: existsSync(join(runDir, 'sql-topology-cache.json')),
          };
          return child;
        },
        createInterface: () => {
          const emitter = new EventEmitter();
          lineStreams.push(emitter);
          return emitter;
        },
        statfsSync: () => ({ bavail: 10, bsize: 1024 ** 3 }),
        setTimeout: () => 1,
        clearTimeout() {},
        EXIT_CONTINUATION_MISMATCH: 78,
      };

      const superviseFn = new Function(...Object.keys(deps), `return (${superviseSource});`)(...Object.values(deps));
      const pending = superviseFn({ run: runDir, profile: profilePath }, profile, release);
      for (let i = 0; i < 10; i++) await Promise.resolve();

      const scopedDir = join(sharedCacheRoot, SHA_A.slice(0, 16));
      if (optOut) {
        assert.deepEqual(seededBeforeSpawn, { bindings: false, topo: false });
      } else {
        assert.deepEqual(seededBeforeSpawn, { bindings: true, topo: true });
        assert.equal(readFileSync(join(runDir, 'program-bindings-cache.json'), 'utf8'), initialBindings);
        assert.equal(readFileSync(join(runDir, 'sql-topology-cache.json'), 'utf8'), initialTopo);
      }

      // Searcher enriches caches and reaches caught-up
      writeFileSync(join(runDir, 'program-bindings-cache.json'), caughtUpBindings, { mode: 0o600 });
      writeFileSync(join(runDir, 'sql-topology-cache.json'), caughtUpTopo, { mode: 0o600 });
      lineStreams[0].emit('line', '[searcher/live-continuation] {"phase":"caught-up","sourceBlock":105,"head":105,"nextHead":"full-production-pipeline"}');
      // Second caught-up line should NOT trigger a duplicate caught-up persist
      lineStreams[0].emit('line', '[searcher/live-continuation] {"phase":"caught-up","sourceBlock":106,"head":106,"nextHead":"full-production-pipeline"}');

      if (optOut) {
        assert.equal(persistCalls, 0);
        assert.equal(existsSync(scopedDir), false);
      } else {
        assert.equal(persistCalls, 1, 'caught-up must trigger exactly one persist before child exit');
        assert.equal(readFileSync(join(scopedDir, 'program-bindings-cache.json'), 'utf8'), caughtUpBindings);
        assert.equal(readFileSync(join(scopedDir, 'sql-topology-cache.json'), 'utf8'), caughtUpTopo);
      }

      // Searcher enriches cache further before exiting
      writeFileSync(join(runDir, 'program-bindings-cache.json'), finalBindings, { mode: 0o600 });
      child.exitCode = 0;
      child.emit('close', 0, null);
      await pending;

      if (optOut) {
        assert.equal(persistCalls, 0);
        assert.equal(existsSync(sharedCacheRoot), false);
        assert(logLines.some(l => l.includes('[launcher/shared-startup-cache]') && l.includes('"disabled"')));
      } else {
        assert.equal(persistCalls, 2, 'finally must persist again after child exit');
        assert.equal(readFileSync(join(scopedDir, 'program-bindings-cache.json'), 'utf8'), finalBindings);
        assert.equal(readFileSync(join(scopedDir, 'sql-topology-cache.json'), 'utf8'), caughtUpTopo);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  await runSqlSuperviseScenario({ optOut: false });
  await runSqlSuperviseScenario({ optOut: true });
});
