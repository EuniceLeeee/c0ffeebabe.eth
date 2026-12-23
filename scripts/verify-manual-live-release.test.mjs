import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { serialize } from 'node:v8';
import * as launcherMod from './bounded-live-launcher.mjs';
import * as macClientMod from './cloud-live.mjs';
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_CODE_HASH,
  buildSealedLiveRunConfig,
  buildSealedLiveSettings,
} from './production-startup-package.mjs';
import { SqlPublications } from './sql-live-policy.mjs';
import {
  assessContinuationState,
  createBootMilestoneTracker,
  evaluateHandoffSwitchEligibility,
  loadSmokeOrderflowCredentials,
  detectLauncherCliCapabilities,
  hasArchivableContinuationCheckpoint,
  resolveBootVerifyMode,
  stageIsolatedContinuationDir,
  verifyMacToCloudCliContract,
  verifyManualLiveRelease,
  verifyStartSuperviseParity,
} from './verify-manual-live-release.mjs';
import { assertCurrentSwitchHandoffEligible } from './package-manual-live-release.mjs';

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

function makeSyntheticPolicyMod() {
  const settings = buildSealedLiveSettings();
  return {
    settings,
    configFor(profile, run, release, options = {}) {
      const resumePrices = options.resumePrices ?? '0';
      const strategy = options.strategy ?? 'blockscan';
      const enabledOptionalSources = Array.isArray(options.enabledOptionalSources)
        ? options.enabledOptionalSources
        : [];
      return buildSealedLiveRunConfig({
        releaseDir: profile.release,
        runDir: run,
        wallet: profile.wallet,
        executor: profile.executor,
        discoveryToBlock: release.ready24.toBlock,
        sqlInputPath: release.ready24.inputPath,
        sqlInputSha256: release.ready24.inputSha256,
        familyEnv: { SEARCHER_FAMILY_SELECTOR_00AEEF8A_ENABLED: '1' },
        baseSettings: settings,
        resumePrices,
        continuationDir: options.continuationDir ?? '/opt/mev-cloud/manual-live/price-continuation',
        solverInputsPath: '',
        strategy,
        pammOverlayMode: strategy === 'backrun' ? 'live' : 'off',
        enabledOptionalSources,
        disabledOrderflowSources: Array.isArray(options.disabledOrderflowSources)
          ? options.disabledOrderflowSources
          : [],
      });
    },
    inspectLiveContinuationJournal() {
      return { status: 'empty', tip: null, identity: null, baselineBlock: null, headSequence: 0 };
    },
  };
}

function makeFixtureProfileAndRelease() {
  const releaseDir = '/opt/mev-cloud/manual-live/releases/r-test-verify';
  const profile = {
    release: releaseDir,
    runs: '/opt/mev-cloud/manual-live/runs',
    wallet: '0xb8578B6de173C8554FF0390dB5a7effA567DDA3c',
    executor: PRODUCTION_BOTVM_ADDRESS,
    executorCodeHash: PRODUCTION_BOTVM_CODE_HASH,
    node: join(releaseDir, 'bin/node'),
    rpcFile: '/opt/mev-cloud/manual-live/rpc-private.json',
    releaseSha256: 'a'.repeat(64),
  };
  const release = {
    schemaVersion: 1,
    head: '8fcb0dc14be54397a29e73dba71cb20092df0f8f',
    continuationIdentity: 'c'.repeat(64),
    priceSource: 'shared-live-journal',
    ready24: {
      inputPath: join(releaseDir, 'runtime-input/sql-live-input.json'),
      inputSha256: 'b'.repeat(64),
      rows: 170239,
      fromBlock: 26155910,
      toBlock: 26654203,
      cutoffHash: '0x' + 'd'.repeat(64),
    },
    config: buildSealedLiveSettings(),
  };
  return { profile, release };
}

test('Gate 1: verifyStartSuperviseParity passes on unified builder and catches supervise drift (ba8ba5c5 regression)', () => {
  const { profile, release } = makeFixtureProfileAndRelease();
  const policyMod = makeSyntheticPolicyMod();

  const ok = verifyStartSuperviseParity({
    launcherMod,
    policyMod,
    profile,
    release,
  });
  assert.equal(ok.passed, true);
  assert.equal(ok.checkedCount, 6); // blockscan x2 + backrun([] | ['servo']) x2
  assert(ok.combinations.some((c) => c.strategy === 'backrun' && c.trigger?.includes('servo')));
  assert(ok.combinations.some((c) => c.strategy === 'backrun' && !c.trigger?.includes('servo')));

  // Simulate broken launcher that drops disabledOrderflowSources on supervise call
  let calls = 0;
  const brokenLauncher = {
    buildRunConfigForStartAndSupervise(args) {
      calls++;
      const dropDisabled = calls % 2 === 0;
      return launcherMod.buildRunConfigForStartAndSupervise({
        ...args,
        disabledOrderflowSources: dropDisabled ? [] : args.disabledOrderflowSources,
      });
    },
  };
  assert.throws(
    () => verifyStartSuperviseParity({ launcherMod: brokenLauncher, policyMod, profile, release }),
    /start\/supervise config mismatch/,
  );
});

test('Gate 2: L0 continuation compatibility catches stored-vs-current mismatch and recommends --fresh-prices', () => {
  const { release } = makeFixtureProfileAndRelease();
  const storedOld = 'b'.repeat(64);
  const currentNew = 'c'.repeat(64);

  // 1. Incompatible L0 (exact ac953d1a exit 78 regression)
  const mismatchPolicy = {
    inspectLiveContinuationJournal: () => ({
      status: 'ready',
      identity: storedOld,
      tip: { number: 26640000, hash: '0x' + '1'.repeat(64), generation: 12 },
      headSequence: 5,
    }),
  };
  const mismatch = assessContinuationState({
    launcherMod,
    policyMod: mismatchPolicy,
    release: { ...release, continuationIdentity: currentNew },
    computedContinuationIdentity: currentNew,
  });
  assert.equal(mismatch.compatible, false);
  assert.equal(mismatch.recommendedFreshPrices, true);
  assert.match(mismatch.reason, /--fresh-prices/);

  // 2. Compatible L0 -> resume cleanly without --fresh-prices
  const matchPolicy = {
    inspectLiveContinuationJournal: () => ({
      status: 'ready',
      identity: currentNew,
      tip: { number: 26654250, hash: '0x' + '2'.repeat(64), generation: 18 },
      headSequence: 9,
    }),
  };
  const match = assessContinuationState({
    launcherMod,
    policyMod: matchPolicy,
    release: { ...release, continuationIdentity: currentNew },
    computedContinuationIdentity: currentNew,
  });
  assert.equal(match.compatible, true);
  assert.equal(match.recommendedFreshPrices, false);
  assert.equal(match.reason, 'identity_matched');

  // 3. Empty journal -> requires --fresh-prices
  const emptyPolicy = {
    inspectLiveContinuationJournal: () => ({
      status: 'empty',
      identity: null,
      tip: null,
      headSequence: 0,
    }),
  };
  const empty = assessContinuationState({
    launcherMod,
    policyMod: emptyPolicy,
    release: { ...release, continuationIdentity: currentNew },
    computedContinuationIdentity: currentNew,
  });
  assert.equal(empty.compatible, true);
  assert.equal(empty.recommendedFreshPrices, true);

  // 4. Tampered release.json continuationIdentity disagrees with computed runtime L0 -> hard fail
  assert.throws(
    () =>
      assessContinuationState({
        launcherMod,
        policyMod: matchPolicy,
        release: { ...release, continuationIdentity: 'e'.repeat(64) },
        computedContinuationIdentity: currentNew,
      }),
    /disagrees with computed runtime L0 identity/,
  );
});

test('Gate 3: createBootMilestoneTracker + official SqlPublications verifies full fresh-prices boot and catches regressions', () => {
  const pin = { number: 26654203, hash: '0x' + 'f'.repeat(64) };
  const ready = { rows: 170239 };
  const expectedTrigger = 'mev-blocker,public-mempool,builder-state-stream,servo';

  const happyLines = [
    '[searcher/live] starting V5 searcher',
    '[searcher/live] mode=dry-run',
    `[searcher/sql-source-index] {"sourceBlock":${pin.number},"rows":170239,"processed":170239,"candidateDirections":102378,"unavailable":67861,"identityReads":0}`,
    `[searcher/sql-leg-disposition] {"sourceBlock":${pin.number},"reason":"gate4-untrackable-silent-state","sqlEdgeKeys":["edge-1","edge-2"]}`,
    `[searcher/sql-startup-intake] {"sourceBlock":${pin.number},"rows":170239,"sourceBound":0,"candidateDirections":102376,"unavailable":67863,"identityMode":"source-lazy-on-quote"}`,
    '[searcher/live] SQL input dispositions: {"rows":170239,"boundDirections":0,"trialDirections":102376,"unavailableDirections":67863,"identityReads":0,"privateRecipes":0,"fundingOffers":267}',
    `[searcher/live] strict startup coverage restored: cutoff=${pin.number}:${pin.hash} sources=72`,
    `[searcher/live] SQL runtime catalog loaded: generation=${pin.number} cutoff=${pin.number} catalog_hash=${'a'.repeat(64)} instances=102376 edges=102376`,
    '[searcher/live-continuation] {"phase":"new-logical-round","previousCheckpointArchived":"/tmp/x/previous-1.bin"}',
    `[searcher/live-continuation] {"phase":"disabled-cold-start","identity":"${'c'.repeat(64)}"}`,
    '[searcher/live] routing graph: 102376 edges | flash tokens: 225',
    '[searcher/backrun-mempool] admission prefilter ready touchAddresses=71299 poolsAndDeps=71260 claimDeps=0 intake=0 routers=39 learnedCallers=32753 seededCallers=32753',
    '[searcher/source-header] {"sourceBlock":26654286,"sourceBlockHash":"0x' + '1'.repeat(64) + '"}',
    '[searcher/effective-mid-progress] {"sourceBlock":26654286,"generation":1,"phase":"preparing","totalDirections":102376,"processedDirections":1457}',
    `[searcher/backrun-mempool] progress {"mode":"${expectedTrigger}","phase":"waiting-for-catchup","elapsedMs":15000}`,
    `[searcher/backrun-mempool] metrics {"mode":"${expectedTrigger}","phase":"active","head":26654286,"publicWsConnected":true,"mevBlockerWsConnected":true,"servoWsConnected":true,"stateStreamBomboraConnected":true,"stateStreamTitanEuConnected":true,"builderStateStream":{"streams":{"bombora":{"stream":{"connected":true}},"titan-eu":{"stream":{"connected":true}}}}}`,
  ];

  // Happy path
  {
    const pub = new SqlPublications(Date.now(), ready, pin, { resumePrices: '0' });
    const tracker = createBootMilestoneTracker({
      strategy: 'backrun',
      freshPrices: true,
      hadExistingCurrentBin: true,
      expectedTriggerMode: expectedTrigger,
    });
    for (const line of happyLines) tracker.observeLine(line, pub);
    assert.equal(tracker.isReadyToComplete(pub), true);
    const res = tracker.evaluateFinal(pub);
    assert.equal(res.passed, true, `unexpected failures: ${res.failures.join('; ')}`);
    assert.equal(res.milestones.observerError, null);
    assert.equal(res.milestones.newRound, true);
    assert.equal(res.milestones.cold, true);
    assert.equal(res.milestones.routingGraphEdges, 102376);
    assert.equal(res.milestones.touchAddresses, 71299);
    assert.equal(res.milestones.observedTriggerMode, expectedTrigger);
    assert.equal(res.milestones.backrunListenersVerified, true);
  }

  // Negative A: truncated sql-leg-disposition trips SqlPublications SyntaxError
  {
    const pub = new SqlPublications(Date.now(), ready, pin, { resumePrices: '0' });
    const tracker = createBootMilestoneTracker({
      strategy: 'backrun',
      freshPrices: true,
      hadExistingCurrentBin: true,
      expectedTriggerMode: expectedTrigger,
    });
    for (const line of happyLines.slice(0, 4)) tracker.observeLine(line, pub);
    tracker.observeLine('[searcher/sql-leg-disposition] {"sourceBlock":26654203,"sqlEdgeKeys":["truncated', pub);
    const res = tracker.evaluateFinal(pub);
    assert.equal(res.passed, false);
    assert(res.milestones.observerError !== null);
    assert(res.failures.some((f) => f.includes('SqlPublications.observe() threw')));
  }

  // Negative B: fatal continuation mismatch line fails Gate 3
  {
    const pub = new SqlPublications(Date.now(), ready, pin, { resumePrices: '0' });
    const tracker = createBootMilestoneTracker({
      strategy: 'backrun',
      freshPrices: true,
      hadExistingCurrentBin: true,
      expectedTriggerMode: expectedTrigger,
    });
    for (const line of happyLines.slice(0, 8)) tracker.observeLine(line, pub);
    tracker.observeLine('[searcher/live] fatal: live continuation is incompatible (L0 identity mismatch)', pub);
    const res = tracker.evaluateFinal(pub);
    assert.equal(res.passed, false);
    assert(res.failures.some((f) => f.includes('fatal searcher log emitted')));
  }

  // Negative C: backrun metrics dropped servo -> fails Gate 3
  {
    const pub = new SqlPublications(Date.now(), ready, pin, { resumePrices: '0' });
    const tracker = createBootMilestoneTracker({
      strategy: 'backrun',
      freshPrices: true,
      hadExistingCurrentBin: true,
      expectedTriggerMode: expectedTrigger,
    });
    const noServoLines = happyLines.map((l) =>
      l.startsWith('[searcher/backrun-mempool] metrics ')
        ? '[searcher/backrun-mempool] metrics {"mode":"mev-blocker,public-mempool,builder-state-stream","phase":"active","head":null}'
        : l,
    );
    for (const line of noServoLines) tracker.observeLine(line, pub);
    assert.equal(tracker.isReadyToComplete(pub), false);
    const res = tracker.evaluateFinal(pub);
    assert.equal(res.passed, false);
    assert(res.failures.some((f) => f.includes('backrun trigger mode mismatch')));
  }

  // Negative V3-4: still catching up (head=null, correct mode, listeners not started) must NOT pass.
  {
    const pub = new SqlPublications(Date.now(), ready, pin, { resumePrices: '0' });
    const tracker = createBootMilestoneTracker({
      strategy: 'backrun',
      freshPrices: true,
      hadExistingCurrentBin: true,
      expectedTriggerMode: expectedTrigger,
    });
    const waitingLines = happyLines.map((l) =>
      l.startsWith('[searcher/backrun-mempool] metrics ')
        ? `[searcher/backrun-mempool] metrics {"mode":"${expectedTrigger}","phase":"starting-listeners","head":null,"servoWsConnected":false}`
        : l,
    );
    for (const line of waitingLines) tracker.observeLine(line, pub);
    assert.equal(tracker.isReadyToComplete(pub), false, 'waiting heartbeat must not complete Gate 3');
    const res = tracker.evaluateFinal(pub);
    assert.equal(res.passed, false);
    assert(res.failures.some((f) => f.includes('never finished catch-up into listener start')));
    // A progress-only stream (no metrics at all) also fails.
    const pub2 = new SqlPublications(Date.now(), ready, pin, { resumePrices: '0' });
    const tracker2 = createBootMilestoneTracker({
      strategy: 'backrun',
      freshPrices: true,
      hadExistingCurrentBin: true,
      expectedTriggerMode: expectedTrigger,
    });
    for (const line of happyLines.filter((l) => !l.startsWith('[searcher/backrun-mempool] metrics '))) tracker2.observeLine(line, pub2);
    assert.equal(tracker2.evaluateFinal(pub2).passed, false);
  }

  // V3-4 positive: catch-up finished (starting-listeners + head) passes with an explicit "not verified" caveat.
  {
    const pub = new SqlPublications(Date.now(), ready, pin, { resumePrices: '0' });
    const tracker = createBootMilestoneTracker({
      strategy: 'backrun',
      freshPrices: true,
      hadExistingCurrentBin: true,
      expectedTriggerMode: expectedTrigger,
    });
    const startingLines = happyLines.map((l) =>
      l.startsWith('[searcher/backrun-mempool] metrics ')
        ? `[searcher/backrun-mempool] metrics {"mode":"${expectedTrigger}","phase":"starting-listeners","head":26654286}`
        : l,
    );
    for (const line of startingLines) tracker.observeLine(line, pub);
    const res = tracker.evaluateFinal(pub);
    assert.equal(res.passed, true, res.failures.join('; '));
    assert.equal(res.milestones.backrunListenersVerified, false);
  }

  // Negative D: existing current.bin was NOT archived on fresh-prices -> fails Gate 3
  {
    const pub = new SqlPublications(Date.now(), ready, pin, { resumePrices: '0' });
    const tracker = createBootMilestoneTracker({
      strategy: 'backrun',
      freshPrices: true,
      hadExistingCurrentBin: true,
      expectedTriggerMode: expectedTrigger,
    });
    const unarchivedLines = happyLines.map((l) =>
      l.includes('"new-logical-round"')
        ? '[searcher/live-continuation] {"phase":"new-logical-round","previousCheckpointArchived":null}'
        : l,
    );
    for (const line of unarchivedLines) tracker.observeLine(line, pub);
    const res = tracker.evaluateFinal(pub);
    assert.equal(res.passed, false);
    assert(res.failures.some((f) => f.includes('not archived')));
  }
});

test('Gate 3 helper: stageIsolatedContinuationDir copies only current.bin on freshPrices and private v2 head->previous chain on resume', () => {
  const root = mkdtempSync(join(tmpdir(), 'mev-stage-cont-'));
  try {
    const src = join(root, 'src');
    mkdirSync(src, { mode: 0o700 });
    const wrap = (obj) => {
      const payload = serialize(obj);
      return Buffer.concat([Buffer.from(sha(payload) + '\n', 'utf8'), payload]);
    };
    const delta1Bytes = wrap({
      version: 2,
      identity: 'c'.repeat(64),
      sequence: 1,
      baseline: 'b'.repeat(64),
      previous: null,
      delta: {},
    });
    const delta2Bytes = wrap({
      version: 2,
      identity: 'c'.repeat(64),
      sequence: 2,
      baseline: 'b'.repeat(64),
      previous: { file: 'delta-1-active.bin', digest: '2'.repeat(64), sequence: 1 },
      delta: {},
    });
    const envelope = {
      version: 2,
      pointer: {
        version: 2,
        identity: 'c'.repeat(64),
        baseline: { file: 'baseline-active.bin', digest: '1'.repeat(64) },
        head: { file: 'delta-2-active.bin', digest: '3'.repeat(64), sequence: 2 },
      },
    };
    writeFileSync(join(src, 'current.bin'), wrap(envelope));
    writeFileSync(join(src, 'baseline-active.bin'), 'base');
    writeFileSync(join(src, 'delta-1-active.bin'), delta1Bytes);
    writeFileSync(join(src, 'delta-2-active.bin'), delta2Bytes);
    writeFileSync(join(src, 'baseline-old-unused.bin'), 'unused');

    const freshDst = join(root, 'fresh');
    const freshRes = stageIsolatedContinuationDir(src, freshDst, { freshPrices: true });
    assert.deepEqual(freshRes, { copiedCurrent: true, linkedFiles: 0 });
    const freshCurStat = lstatSync(join(freshDst, 'current.bin'));
    assert.equal(freshCurStat.isFile(), true);
    assert.equal(freshCurStat.isSymbolicLink(), false);
    assert.equal(freshCurStat.mode & 0o077, 0);
    assert.equal(existsSync(join(freshDst, 'baseline-active.bin')), false);
    assert.equal(hasArchivableContinuationCheckpoint(freshDst), true);

    const tombstoneDir = join(root, 'tombstone');
    mkdirSync(tombstoneDir, { mode: 0o700 });
    writeFileSync(join(tombstoneDir, 'current.bin'), wrap({ version: 2, pointer: null }));
    assert.equal(hasArchivableContinuationCheckpoint(tombstoneDir), false);

    const resumeDst = join(root, 'resume');
    const resumeRes = stageIsolatedContinuationDir(src, resumeDst, { freshPrices: false });
    assert.deepEqual(resumeRes, { copiedCurrent: true, linkedFiles: 3 });
    assert.equal(lstatSync(resumeDst).mode & 0o077, 0);
    for (const file of ['current.bin', 'baseline-active.bin', 'delta-1-active.bin', 'delta-2-active.bin']) {
      const st = lstatSync(join(resumeDst, file));
      assert.equal(st.isFile(), true, `${file} must be a regular file`);
      assert.equal(st.isSymbolicLink(), false, `${file} must not be a symlink`);
      assert.equal(st.nlink, 1, `${file} must have nlink === 1`);
      assert.equal(st.mode & 0o077, 0, `${file} must be private (0600)`);
    }
    assert.equal(existsSync(join(resumeDst, 'baseline-old-unused.bin')), false);
    // Source directory must remain untouched
    assert.equal(readFileSync(join(src, 'baseline-old-unused.bin'), 'utf8'), 'unused');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Gate 4: verifyMacToCloudCliContract enforces Mac <-> Cloud CLI parity and catches flag version drift', () => {
  const profilePath = '/opt/mev-cloud/manual-live/releases/r-test/profile.json';
  const caps = detectLauncherCliCapabilities(launcherMod, profilePath);
  assert.equal(caps.supportsExplicitOptionalFlags, true);

  // Current repo Mac client + current repo cloud launcher agree on --enable-servo & --fresh-prices
  const freshServo = verifyMacToCloudCliContract({
    macClientMod,
    launcherMod,
    profilePath,
    strategy: 'backrun',
    blocks: 100,
    freshPrices: true,
    enableServo: true,
    launcherCapabilities: caps,
  });
  assert.equal(freshServo.passed, true);
  assert.equal(freshServo.confirmation, 'START 100 BACKRUN');
  assert.equal(
    freshServo.macCommand,
    'cd /Users/eunice/src/MEV && node scripts/cloud-live.mjs --broadcast --strategy backrun --blocks 100 --fresh-prices',
  );
  assert(freshServo.remoteArgs.includes('--fresh-prices'));
  assert(!freshServo.remoteArgs.includes('--no-servo'));
  assert(!freshServo.remoteArgs.includes('--no-mev-share'));

  // Backrun with enableServo=false emits --no-servo --no-mev-share on Mac client and forwards them to cloud
  const backrunNoServo = verifyMacToCloudCliContract({
    macClientMod,
    launcherMod,
    profilePath,
    strategy: 'backrun',
    blocks: 100,
    freshPrices: false,
    enableServo: false,
    launcherCapabilities: caps,
  });
  assert.equal(
    backrunNoServo.macCommand,
    'cd /Users/eunice/src/MEV && node scripts/cloud-live.mjs --broadcast --strategy backrun --blocks 100 --no-servo --no-mev-share',
  );
  assert(backrunNoServo.remoteArgs.includes('--no-servo'));
  assert(backrunNoServo.remoteArgs.includes('--no-mev-share'));

  // Blockscan without servo & without fresh-prices
  const blockscanResume = verifyMacToCloudCliContract({
    macClientMod,
    launcherMod,
    profilePath,
    strategy: 'blockscan',
    blocks: 200,
    freshPrices: false,
    enableServo: false,
    launcherCapabilities: caps,
  });
  assert.equal(blockscanResume.passed, true);
  assert.equal(blockscanResume.confirmation, 'START 200');
  assert(!blockscanResume.macCommand.includes('--fresh-prices'));
  assert(!blockscanResume.macCommand.includes('--enable-servo'));

  // Drift trap: legacy Mac client (rejects --enable-servo) vs new cloud launcher (expects explicit flags) MUST fail!
  const legacyMacClient = {
    parseClientArgs(args) {
      if (args.includes('--enable-servo')) throw new Error('unknown option');
      return macClientMod.parseClientArgs(args);
    },
  };
  assert.throws(
    () =>
      verifyMacToCloudCliContract({
        macClientMod: legacyMacClient,
        launcherMod,
        profilePath,
        strategy: 'backrun',
        blocks: 100,
        freshPrices: true,
        enableServo: true,
        launcherCapabilities: caps,
      }),
    /disagree on SERVO CLI flags/,
  );
});

if (process.env.MEV_RUN_LIVE_RELEASE_BOOT_TEST === '1') {
  test('Factual live-release boot acceptance: current sealed release passes all 4 pre-handoff gates', async () => {
    const report = await verifyManualLiveRelease({
      releaseDir: process.env.MEV_VERIFY_RELEASE_DIR ?? '/opt/mev-cloud/manual-live/current',
      strategy: process.env.MEV_VERIFY_STRATEGY ?? 'backrun',
      blocks: Number(process.env.MEV_VERIFY_BLOCKS ?? '100'),
      enableServo: process.env.MEV_VERIFY_NO_SERVO !== '1',
    });
    assert.equal(report.passed, true);
    assert.equal(report.gates.isolatedBootObserver.passed, true);
    assert.equal(report.gates.isolatedBootObserver.milestones.observerError, null);
  });
}

test('Gate 3 smoke credentials: real keys from a 0600 env file, fail-closed, never echoed', async () => {
  const { chmodSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'smoke-creds-'));
  try {
    const file = join(dir, 'smoke.env');
    const mev = 'ab'.repeat(32);
    const servo = '12345678-1234-1234-1234-1234567890ab';
    // Missing file -> fail closed (names the file, not a secret).
    assert.throws(() => loadSmokeOrderflowCredentials({ file, strategy: 'backrun', enabledOptionalSources: [] }), /smoke-creds-.*smoke\.env/);
    writeFileSync(file, `# smoke\nMEV_BLOCKER_KEY=${mev}\nSERVO_API_KEY="${servo}"\n`);
    chmodSync(file, 0o644);
    assert.throws(() => loadSmokeOrderflowCredentials({ file, strategy: 'backrun' }), /chmod 600/);
    chmodSync(file, 0o600);
    const got = loadSmokeOrderflowCredentials({ file, strategy: 'backrun', enabledOptionalSources: ['servo'] });
    assert.equal(got.env.MEV_BLOCKER_KEY, `0x${mev}`);
    assert.equal(got.env.SERVO_API_KEY, servo);
    // Blockscan needs no orderflow credentials.
    assert.deepEqual(loadSmokeOrderflowCredentials({ file, strategy: 'blockscan' }).env, {});
    // Missing a required key -> fail closed without echoing the other secret.
    writeFileSync(file, `MEV_BLOCKER_KEY=${mev}\n`);
    chmodSync(file, 0o600);
    let msg = '';
    try { loadSmokeOrderflowCredentials({ file, strategy: 'backrun', enabledOptionalSources: ['servo'] }); } catch (e) { msg = String(e.message); }
    assert.match(msg, /missing SERVO_API_KEY/);
    assert.ok(!msg.includes(mev));
    // Bad format -> rejected without echo.
    writeFileSync(file, 'MEV_BLOCKER_KEY=not-a-key\n');
    chmodSync(file, 0o600);
    assert.throws(() => loadSmokeOrderflowCredentials({ file, strategy: 'backrun' }), (e) => /invalid/.test(e.message) && !e.message.includes('not-a-key'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Gate 3 with real credentials requires phase=active and scrubs secrets from captured errors', () => {
  const secret = '0x' + 'cd'.repeat(32);
  const tracker = createBootMilestoneTracker({
    strategy: 'backrun',
    freshPrices: false,
    hadExistingCurrentBin: false,
    expectedTriggerMode: 'mev-blocker',
    requireListenersVerified: true,
    secrets: [secret, secret.slice(2)],
  });
  const pub = { observe() {}, active: true, indexed: true, intake: true, dispositions: true, coverage: true, ready: true, restored: true };
  tracker.observeLine('[searcher/backrun-mempool] admission prefilter ready touchAddresses=10', pub);
  tracker.observeLine('[searcher/backrun-mempool] metrics {"mode":"mev-blocker","phase":"starting-listeners","head":123}', pub);
  tracker.observeLine(`[searcher/live] fatal: subscribe failed key=${secret}`, pub);
  const res = tracker.evaluateFinal(pub);
  assert.equal(res.passed, false);
  assert.ok(res.failures.some((f) => f.includes('never reached metrics phase=active')));
  assert.ok(res.failures.every((f) => !f.includes(secret.slice(2))), 'secret must be scrubbed');
});

test('P0-1: switching current forbids skipped handoff or skipped Gate 3, while candidate sealing may skip', () => {
  const fullPassReport = {
    passed: true,
    gates: {
      startSuperviseParity: { passed: true, executed: true, skipped: false },
      launcherCheck: { passed: true, executed: true, skipped: false },
      isolatedBootObserver: { passed: true, executed: true, skipped: false },
      macCloudCliContract: { passed: true, executed: true, skipped: false },
    },
  };
  assert.equal(evaluateHandoffSwitchEligibility(fullPassReport).eligible, true);
  assert.equal(
    assertCurrentSwitchHandoffEligible({
      switchCurrent: true,
      verifyHandoff: true,
      skipLiveBootVerify: false,
      handoffVerification: fullPassReport,
    }).allowed,
    true,
  );

  // Candidate packages (switchCurrent=false) may skip handoff or Gate 3.
  assert.equal(
    assertCurrentSwitchHandoffEligible({
      switchCurrent: false,
      verifyHandoff: false,
      skipLiveBootVerify: true,
    }).candidateOnly,
    true,
  );

  // Switching current while skipping all handoff verification MUST throw.
  assert.throws(
    () =>
      assertCurrentSwitchHandoffEligible({
        switchCurrent: true,
        verifyHandoff: false,
        skipLiveBootVerify: false,
      }),
    /--skip-handoff-verify is forbidden/,
  );

  // Switching current while skipping Gate 3 boot smoke MUST throw.
  assert.throws(
    () =>
      assertCurrentSwitchHandoffEligible({
        switchCurrent: true,
        verifyHandoff: true,
        skipLiveBootVerify: true,
      }),
    /--skip-live-boot-verify is forbidden/,
  );

  // Even if report.passed was forged true, a skipped Gate 3 or skipped Gate 2 MUST be rejected.
  const skippedGate3Report = {
    passed: true,
    gates: {
      ...fullPassReport.gates,
      isolatedBootObserver: { passed: true, executed: false, skipped: true, reason: 'skipLiveBootVerify=true' },
    },
  };
  assert.equal(evaluateHandoffSwitchEligibility(skippedGate3Report).eligible, false);
  assert.throws(
    () =>
      assertCurrentSwitchHandoffEligible({
        switchCurrent: true,
        verifyHandoff: true,
        skipLiveBootVerify: false,
        handoffVerification: skippedGate3Report,
      }),
    /isolatedBootObserver/,
  );

  const skippedGate2Report = {
    passed: true,
    gates: {
      ...fullPassReport.gates,
      launcherCheck: { passed: true, executed: false, skipped: true, skippedDueToActiveLive: true },
    },
  };
  assert.equal(evaluateHandoffSwitchEligibility(skippedGate2Report).eligible, false);
});

test('P0-2: standalone state-stream Gate 3 verifies dual-stream metrics without requiring mempool prefilter and rejects disconnected streams', () => {
  const mkPub = () => ({
    observe() {},
    active: true,
    indexed: true,
    intake: true,
    dispositions: true,
    coverage: true,
    ready: true,
    restored: true,
  });

  // Positive: standalone state-stream emits [searcher/state-stream] metrics with Bombora + Titan EU connected, NO mempool prefilter.
  const okTracker = createBootMilestoneTracker({
    strategy: 'state-stream',
    freshPrices: false,
    hadExistingCurrentBin: false,
    expectedTriggerMode: 'builder-state-stream',
    requireListenersVerified: false,
  });
  const pubOk = mkPub();
  okTracker.observeLine('[searcher/live] routing graph: 100 edges', pubOk);
  okTracker.observeLine('[searcher/source-header] {"number":26656516}', pubOk);
  okTracker.observeLine('[searcher/state-stream] started stream=bombora mode=dry-run head=26656516', pubOk);
  okTracker.observeLine('[searcher/state-stream] started stream=titan-eu mode=dry-run head=26656516', pubOk);
  okTracker.observeLine(
    '[searcher/state-stream] metrics ' +
      JSON.stringify({
        mode: 'builder-state-stream',
        phase: 'active',
        head: 26656516,
        activeStreamCount: 2,
        stateStreamBomboraConnected: true,
        stateStreamTitanEuConnected: true,
        streams: {
          bombora: { stream: { connected: true } },
          'titan-eu': { stream: { connected: true } },
        },
      }),
    pubOk,
  );
  assert.equal(okTracker.isReadyToComplete(pubOk), true);
  assert.deepEqual(okTracker.evaluateFinal(pubOk).failures, []);

  // Negative: if Titan EU is disconnected, standalone state-stream MUST fail closed.
  const badTracker = createBootMilestoneTracker({
    strategy: 'state-stream',
    freshPrices: false,
    hadExistingCurrentBin: false,
    expectedTriggerMode: 'builder-state-stream',
    requireListenersVerified: false,
  });
  const pubBad = mkPub();
  badTracker.observeLine('[searcher/live] routing graph: 100 edges', pubBad);
  badTracker.observeLine('[searcher/source-header] {"number":26656516}', pubBad);
  badTracker.observeLine(
    '[searcher/state-stream] metrics ' +
      JSON.stringify({
        mode: 'builder-state-stream',
        phase: 'active',
        head: 26656516,
        activeStreamCount: 2,
        stateStreamBomboraConnected: true,
        stateStreamTitanEuConnected: false,
        streams: {
          bombora: { stream: { connected: true } },
          'titan-eu': { stream: { connected: false } },
        },
      }),
    pubBad,
  );
  assert.equal(badTracker.isReadyToComplete(pubBad), false);
  const badEval = badTracker.evaluateFinal(pubBad);
  assert.equal(badEval.passed, false);
  assert.ok(badEval.failures.some((f) => f.includes('builder-state-stream:titan-eu')));
});


test('Gate 3 parity: Smoke isolated boot spawns main.ts with exactly the production launcher heap flags (no 4096 drift)', async () => {
  const { PRODUCTION_LIVE_RUNTIME_NODE_ARGS } = await import('./production-startup-package.mjs');
  assert.deepEqual([...PRODUCTION_LIVE_RUNTIME_NODE_ARGS], ['--expose-gc', '--max-old-space-size=11264', '--max-semi-space-size=128']);
  const here = new URL('.', import.meta.url);
  const verifySrc = readFileSync(new URL('verify-manual-live-release.mjs', here), 'utf8');
  const launcherSrc = readFileSync(new URL('bounded-live-launcher.mjs', here), 'utf8');
  assert.match(verifySrc, /\[\.\.\.PRODUCTION_LIVE_RUNTIME_NODE_ARGS, '--import', 'tsx', 'src\/searcher\/main\.ts'\]/, 'Smoke boot must spawn main.ts via shared PRODUCTION_LIVE_RUNTIME_NODE_ARGS');
  assert.doesNotMatch(verifySrc, /'--max-old-space-size=\d+', '--import', 'tsx', 'src\/searcher\/main\.ts'/, 'Smoke boot must not hard-code a divergent heap flag');
  const launcherFlags = /spawn\(profile\.node, \[([^\]]*?), '--import', 'tsx', 'src\/searcher\/main\.ts'\]/.exec(launcherSrc);
  assert(launcherFlags, 'production launcher main.ts spawn must be locatable');
  const launcherArgs = launcherFlags[1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
  assert.deepEqual(launcherArgs, [...PRODUCTION_LIVE_RUNTIME_NODE_ARGS], 'production launcher flags must equal Smoke boot flags');
});

test('Astra P0-3 regression: Gate 3 createBootMilestoneTracker scrubs http/https/ws/wss URLs and rpcFile endpoints across fatalLines, triggerErrors, and observerError', () => {
  const ready = {
    inputPath: '/release/runtime-input/sql-live-input.json',
    inputSha256: 'd'.repeat(64),
    rows: 10,
    fromBlock: 26654270,
    toBlock: 26654285,
    cutoffHash: '0x' + 'e'.repeat(64),
  };
  const pin = { number: 26654285, hash: '0x' + 'e'.repeat(64) };
  const pub = new SqlPublications(Date.now(), ready, pin, { resumePrices: '0' });
  const secretRpc = 'https://eth-mainnet.g.alchemy.com/v2/TOP_SECRET_HTTP_TOKEN_999';
  const secretWs = 'ws://127.0.0.1:8546/LOCAL_RETH_TOKEN';
  const secretMempoolWs = 'wss://eth-mainnet.g.alchemy.com/v2/TOP_SECRET_MEMPOOL_WS_TOKEN_888';

  const tracker = createBootMilestoneTracker({
    strategy: 'backrun',
    freshPrices: true,
    hadExistingCurrentBin: false,
    expectedTriggerMode: 'mev-blocker,public-mempool,builder-state-stream',
    requireListenersVerified: true,
    secrets: [secretRpc, secretWs, secretMempoolWs],
  });

  tracker.observeLine(`[searcher/live] fatal: failed dialing ${secretRpc} and ${secretWs}`, pub);
  tracker.observeLine(`[searcher/public-mempool] stage=start error=connect ${secretMempoolWs} 401`, pub);
  // Malformed JSON triggers SqlPublications observerError containing a raw wss:// URL
  tracker.observeLine(`[searcher/sql-price-publication] {broken json ${secretMempoolWs}`, pub);

  const out = JSON.stringify(tracker.evaluateFinal(pub));
  assert.equal(out.includes('TOP_SECRET_HTTP_TOKEN_999'), false, 'HTTP RPC token must be redacted');
  assert.equal(out.includes('LOCAL_RETH_TOKEN'), false, 'MAINNET_WS_URL token must be redacted');
  assert.equal(out.includes('TOP_SECRET_MEMPOOL_WS_TOKEN_888'), false, 'SEARCHER_PUBLIC_MEMPOOL_WS_URL token must be redacted');

  const verifySrc = readFileSync(new URL('./verify-manual-live-release.mjs', import.meta.url), 'utf8');
  assert.match(verifySrc, /parseRpcFileEndpoints\(rpcJson\)/, 'Gate 3 boot must parse rpcFile via parseRpcFileEndpoints');
  assert.match(verifySrc, /MAINNET_WS_URL:\s*wsEndpoint/, 'Gate 3 boot must forward MAINNET_WS_URL when configured');
  assert.match(verifySrc, /SEARCHER_PUBLIC_MEMPOOL_WS_URL:\s*publicMempoolWsEndpoint/, 'Gate 3 boot must forward SEARCHER_PUBLIC_MEMPOOL_WS_URL when configured');
  assert.match(verifySrc, /SEARCHER_BUILDER_REGION:\s*builderRegion/, 'Gate 3 boot must forward SEARCHER_BUILDER_REGION when configured');
});

test('Gate 3 boot-verify switch: fast mode defaults on, verifies startup milestones without 14m warmup, and fails closed on fatal/missing milestones', () => {
  assert.equal(resolveBootVerifyMode(undefined, {}), 'fast');
  assert.equal(resolveBootVerifyMode(undefined, { MEV_HANDOFF_BOOT_VERIFY: 'full' }), 'full');
  assert.equal(resolveBootVerifyMode('fast', { MEV_HANDOFF_BOOT_VERIFY: 'full' }), 'fast');
  assert.throws(() => resolveBootVerifyMode('invalid', {}), /invalid --boot-verify/);

  const mkPub = () => ({
    observe() {},
    active: true,
    indexed: true,
    intake: true,
    dispositions: true,
    coverage: true,
    ready: true,
    newRound: true,
    cold: true,
  });

  // Fast mode completes immediately on startup preflight milestones (no 14m warmup or phase=active required).
  const fastTracker = createBootMilestoneTracker({
    strategy: 'backrun',
    freshPrices: true,
    hadExistingCurrentBin: false,
    expectedTriggerMode: 'mev-blocker,public-mempool,builder-state-stream,servo,mev-share',
    requireListenersVerified: true,
    bootVerifyMode: 'fast',
  });
  const pubFast = mkPub();
  fastTracker.observeLine('[searcher/live] routing graph: 100 edges', pubFast);
  fastTracker.observeLine('[searcher/backrun-mempool] admission prefilter ready touchAddresses=50', pubFast);
  assert.equal(fastTracker.isReadyToComplete(pubFast), false, 'fast mode must still wait for live source-header');
  fastTracker.observeLine('[searcher/source-header] {"number":26685000}', pubFast);
  assert.equal(fastTracker.isReadyToComplete(pubFast), true);
  const fastEval = fastTracker.evaluateFinal(pubFast);
  assert.equal(fastEval.passed, true);
  assert.equal(fastEval.bootVerifyMode, 'fast');

  // Fast mode MUST still fail closed on fatal startup errors (e.g. engineFingerprint mismatch).
  const fatalFast = createBootMilestoneTracker({
    strategy: 'backrun',
    freshPrices: true,
    hadExistingCurrentBin: false,
    expectedTriggerMode: 'mev-blocker,public-mempool,builder-state-stream',
    requireListenersVerified: true,
    bootVerifyMode: 'fast',
  });
  const pubFatal = mkPub();
  fatalFast.observeLine('[searcher/live] fatal: touch bindings engineFingerprint differs from active engine', pubFatal);
  assert.equal(fatalFast.isReadyToComplete(pubFatal), false);
  assert.equal(fatalFast.evaluateFinal(pubFatal).passed, false);

  // Full mode with the exact same startup lines does NOT complete yet (still requires phase=active + pricing progress).
  const fullTracker = createBootMilestoneTracker({
    strategy: 'backrun',
    freshPrices: true,
    hadExistingCurrentBin: false,
    expectedTriggerMode: 'mev-blocker,public-mempool,builder-state-stream,servo,mev-share',
    requireListenersVerified: true,
    bootVerifyMode: 'full',
  });
  const pubFull = mkPub();
  fullTracker.observeLine('[searcher/live] routing graph: 100 edges', pubFull);
  fullTracker.observeLine('[searcher/backrun-mempool] admission prefilter ready touchAddresses=50', pubFull);
  fullTracker.observeLine('[searcher/source-header] {"number":26685000}', pubFull);
  assert.equal(fullTracker.isReadyToComplete(pubFull), false);
  assert.equal(fullTracker.evaluateFinal(pubFull).passed, false);
});
