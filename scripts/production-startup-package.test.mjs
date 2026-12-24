import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { serialize } from 'node:v8';
import {
  computeFamilySemanticDigest,
  resolveAcceptanceGateMode,
  resolveAcceptanceLayout,
  writeAcceptanceReceiptAtomic,
} from './protocol-acceptance-guard.mjs';
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_CODE_HASH,
  PRODUCTION_BOTVM_OWNER,
  PRODUCTION_LIVE_CONTINUATION_DIR,
  PRODUCTION_STARTUP_PIPELINE_SETTINGS,
  applyReplayStartupEnvFromPackage,
  buildKeylessDryRunBaseSettings,
  buildSealedLiveRunConfig,
  buildSealedLiveSettings,
  buildStrategyLiveBackrunEnv,
  inspectLiveContinuationJournal,
  parseDisabledSelectors,
  readSealedReleaseActivation,
  resolveBestPriorAcceptanceSource,
  resolvePreferredStartupPackageBinding,
  resolveSealedPackageFamilyActivation,
  verifySealedPackageAcceptedFamilies,
} from './production-startup-package.mjs';
import { CODE, EXECUTOR, OWNER, settings as livePolicySettings } from './sql-live-policy.mjs';
import {
  DEFAULT_BOTVM_ADDRESS as dryRunBotVmAddress,
  DEFAULT_BOTVM_OWNER as dryRunBotVmOwner,
  parseCliArgs as parseDryRunCliArgs,
} from './unified-acceptance-dryrun.mjs';

function writeFamily(venuesRoot, hex, { domain, enabled, adapted = true }) {
  const selector = `0x${hex.toLowerCase()}`;
  const envKey = `SEARCHER_FAMILY_SELECTOR_${hex.toUpperCase()}_ENABLED`;
  const familyDir = join(venuesRoot, `selector-${hex.toLowerCase()}-family`);
  mkdirSync(familyDir, { recursive: true });
  const defDoc =
    domain === 'credit' && adapted
      ? {
          format: 'selector-family/v2',
          selector,
          domain,
          programs: [{ id: `${hex.toLowerCase()}-p0` }],
          activation: { enabled, envKey },
        }
      : { format: 'selector-family/v2', selector, domain, activation: { enabled, envKey } };
  writeFileSync(join(familyDir, `selector-${hex.toLowerCase()}.json`), JSON.stringify(defDoc) + '\n');
  if (adapted) {
    writeFileSync(join(familyDir, 'edge-discovery.json'), JSON.stringify({ version: 1, selector }) + '\n');
    if (domain !== 'credit') {
      mkdirSync(join(familyDir, 'programs'), { recursive: true });
      writeFileSync(join(familyDir, 'programs', 'p0.program.json'), JSON.stringify({ id: 'p0' }) + '\n');
    }
  }
  return { selector, envKey, familyDir };
}

test('sql-live-policy, unified-acceptance-dryrun, and replay startup share one imported startup package', () => {
  assert.equal(EXECUTOR, PRODUCTION_BOTVM_ADDRESS.toLowerCase());
  assert.equal(CODE, PRODUCTION_BOTVM_CODE_HASH.toLowerCase());
  assert.equal(OWNER, PRODUCTION_BOTVM_OWNER.toLowerCase());
  assert.equal(dryRunBotVmAddress, PRODUCTION_BOTVM_ADDRESS);
  assert.equal(dryRunBotVmOwner, PRODUCTION_BOTVM_OWNER);
  assert.deepEqual(livePolicySettings, buildSealedLiveSettings());
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BOTVM_RAW_ENTRY, '1');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BRIBE_MODE, 'coinbase-transfer');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STARTUP_BATCH_HOT_ITEMS_PER_CALL, '4');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STARTUP_BATCH_HOT_CALLS_PER_SIM, '1');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STARTUP_BATCH_HOT_MAX_ITEMS, '2048');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STARTUP_BATCH_COLD_ITEMS_PER_CALL, '8');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STARTUP_BATCH_COLD_CALLS_PER_SIM, '2');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_SOLVER_BATCH_ITEMS_PER_CALL, '4');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_SOLVER_BATCH_CALLS_PER_SIM, '1');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_RUST_ENABLED, '1');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND, 'rust');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_RUST_THREADS, '4');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_MAX_CANDIDATES, '256');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_SOLVER_TOP_K_AFTER_P, '32');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_EARLY_SUBMIT, '1');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_MAX_PREFIX_DRAWDOWN_BPS, '100');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER, '1');
  assert.equal(livePolicySettings.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER, '1');
  assert.equal(livePolicySettings.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED, '1');
  assert.equal(PRODUCTION_LIVE_CONTINUATION_DIR, '/opt/mev-cloud/manual-live/price-continuation');

  const dryBase = buildKeylessDryRunBaseSettings({ profitMode: 'positive-gross-profit', wethInput: '0.05' });
  assert.equal(dryBase.SEARCHER_DRY_RUN, '1');
  assert.equal(dryBase.SEARCHER_SUBMIT, '0');
  assert.equal(dryBase.SEARCHER_BLOCKSCAN_SUBMIT, '0');
  assert.equal(dryBase.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER, '1');
  assert.equal(dryBase.SEARCHER_PROFIT_HAIRCUT_BPS, '0');
  assert.equal(dryBase.SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT, '0.05');

  const parsedCli = parseDryRunCliArgs(['--check', '--disable-selectors', '0xa415bcad,11111111']);
  assert.deepEqual(parsedCli.disableSelectors, ['0x11111111', '0xa415bcad']);
});

test('resolveSealedPackageFamilyActivation and applyReplayStartupEnvFromPackage enforce PASS-only swap/protocol/credit', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'startup-pkg-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const venuesRoot = join(root, 'venues');
  const acceptanceRoot = join(root, 'acceptance');

  const swapPass = writeFamily(venuesRoot, '11111111', { domain: 'swap', enabled: true });
  const swapFail = writeFamily(venuesRoot, '22222222', { domain: 'swap', enabled: true });
  const creditPass = writeFamily(venuesRoot, '50d8cd4b', { domain: 'credit', enabled: true });
  const creditOnInManifest = writeFamily(venuesRoot, 'a415bcad', { domain: 'credit', enabled: true });
  const fundingInfra = writeFamily(venuesRoot, '77777777', { domain: 'funding', enabled: true, adapted: false });

  const layout = resolveAcceptanceLayout(acceptanceRoot);
  mkdirSync(layout.edgesDir, { recursive: true });
  const anchorBlock = 26_584_303;
  writeAcceptanceReceiptAtomic(layout.receiptFile, {
    schemaVersion: 1,
    tableAnchorBlock: anchorBlock,
    tableAnchorBlockHash: '0x' + 'cd'.repeat(32),
    tableUpdatedAtMs: Date.now(),
    refreshIntervalBlocks: 14400,
    families: {
      [swapPass.selector]: {
        selector: swapPass.selector,
        status: 'PASS',
        semanticDigest: computeFamilySemanticDigest(swapPass.familyDir),
        verifiedAtMs: Date.now(),
        anchorBlock,
        metrics: {
          selectorTxCount: 10,
          physicalExcludedTxCount: 0,
          validSelectorTxCount: 10,
          coveredTxCount: 10,
          txDiscoveryPct: 100,
          discoveredEdges: 5,
          objectiveExcludedEdges: 0,
          effectiveQuotableEdges: 5,
          quotedEdges: 5,
          effectiveQuotedPct: 100,
          allProgramsVerified: true,
          refreshCompletenessOk: true,
        },
        programs: [],
        failureReasons: [],
      },
      [creditPass.selector]: {
        selector: creditPass.selector,
        status: 'PASS',
        semanticDigest: computeFamilySemanticDigest(creditPass.familyDir),
        verifiedAtMs: Date.now(),
        anchorBlock,
        metrics: {
          selectorTxCount: 10,
          physicalExcludedTxCount: 0,
          validSelectorTxCount: 10,
          coveredTxCount: 10,
          txDiscoveryPct: 100,
          discoveredEdges: 5,
          objectiveExcludedEdges: 0,
          effectiveQuotableEdges: 5,
          quotedEdges: 5,
          effectiveQuotedPct: 100,
          allProgramsVerified: true,
          refreshCompletenessOk: true,
        },
        programs: [],
        failureReasons: [],
      },
      [swapFail.selector]: {
        selector: swapFail.selector,
        status: 'FAIL',
        semanticDigest: computeFamilySemanticDigest(swapFail.familyDir),
        verifiedAtMs: Date.now(),
        anchorBlock,
        metrics: {
          selectorTxCount: 10,
          physicalExcludedTxCount: 0,
          validSelectorTxCount: 10,
          coveredTxCount: 5,
          txDiscoveryPct: 50,
          discoveredEdges: 5,
          objectiveExcludedEdges: 0,
          effectiveQuotableEdges: 5,
          quotedEdges: 2,
          effectiveQuotedPct: 40,
          allProgramsVerified: false,
        },
        programs: [],
        failureReasons: ['gate1'],
      },
    },
  });

  const strictAct = resolveSealedPackageFamilyActivation({
    venuesRoot,
    acceptanceRoot,
    currentHead: anchorBlock,
    enforceLaunchReady: true,
  });
  assert.deepEqual(strictAct.activeSelectors, [swapPass.selector, creditPass.selector]);
  assert.equal(strictAct.familyEnv[swapPass.envKey], '1');
  assert.equal(strictAct.familyEnv[creditPass.envKey], '1');
  assert.equal(strictAct.familyEnv[swapFail.envKey], '0');
  assert.equal(strictAct.familyEnv[creditOnInManifest.envKey], '0');
  assert.equal(strictAct.familyEnv[fundingInfra.envKey], '1');

  const noCreditAct = resolveSealedPackageFamilyActivation({
    venuesRoot,
    acceptanceRoot,
    currentHead: anchorBlock,
    enforceLaunchReady: true,
    environment: { SEARCHER_ALLOW_CREDIT_FAMILIES: '0' },
  });
  assert.deepEqual(noCreditAct.activeSelectors, [swapPass.selector]);
  assert.equal(noCreditAct.familyEnv[creditPass.envKey], '0');

  const env = {
    SEARCHER_SUBMIT: '1', // must be hard-locked back to '0'
    SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY: '12', // caller override must be preserved
  };
  applyReplayStartupEnvFromPackage({
    env,
    venuesRoot,
    acceptanceRoot,
    isPrefixReplay: true,
    maxHops: 3,
  });
  assert.equal(env.SEARCHER_DRY_RUN, '1');
  assert.equal(env.SEARCHER_SUBMIT, '0');
  assert.equal(env.SEARCHER_BLOCKSCAN_SUBMIT, '0');
  assert.equal(env.BOTVM_ADDRESS, PRODUCTION_BOTVM_ADDRESS);
  assert.equal(env.SEARCHER_BOTVM_RAW_ENTRY, '1');
  assert.equal(env.SEARCHER_BRIBE_MODE, 'coinbase-transfer');
  assert.equal(env.SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY, '12');
  assert.equal(env.SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY, '6');
  assert.equal(env.SEARCHER_BLOCKSCAN_MAX_CANDIDATES, '256');
  assert.equal(env.SEARCHER_BLOCKSCAN_SOLVER_TOP_K_AFTER_P, '32');
  assert.equal(env.SEARCHER_BLOCKSCAN_EARLY_SUBMIT, '1');
  assert.equal(env.SEARCHER_BLOCKSCAN_RUST_ENABLED, '1');
  assert.equal(env.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER, '0');
  assert.equal(env.SEARCHER_BLOCKSCAN_MAX_HOPS, '3');
  assert.equal(env[swapPass.envKey], '1');
  assert.equal(env[creditPass.envKey], '1');
  assert.equal(env[swapFail.envKey], '0');
  assert.equal(env[creditOnInManifest.envKey], '0');

  // Verify --disable-selectors CLI delisting overrides both PASS receipt activation and bound package familyEnv
  assert.deepEqual(
    parseDisabledSelectors('0x11111111, execution:0xa415bcad:pool, SEARCHER_FAMILY_CUSTOM_ENABLED'),
    ['0x11111111', '0xa415bcad', 'SEARCHER_FAMILY_CUSTOM_ENABLED'],
  );
  const swapPass2 = writeFamily(venuesRoot, '33333333', { domain: 'swap', enabled: true });
  writeAcceptanceReceiptAtomic(layout.receiptFile, {
    schemaVersion: 1,
    tableAnchorBlock: anchorBlock,
    tableAnchorBlockHash: '0x' + 'cd'.repeat(32),
    tableUpdatedAtMs: Date.now(),
    refreshIntervalBlocks: 14400,
    families: {
      [swapPass.selector]: strictAct.receipt.families[swapPass.selector],
      [swapPass2.selector]: {
        ...strictAct.receipt.families[swapPass.selector],
        selector: swapPass2.selector,
        semanticDigest: computeFamilySemanticDigest(swapPass2.familyDir),
      },
    },
  });
  const delistedAct = resolveSealedPackageFamilyActivation({
    venuesRoot,
    acceptanceRoot,
    currentHead: anchorBlock,
    enforceLaunchReady: true,
    disabledSelectors: [swapPass.selector],
  });
  assert.deepEqual(delistedAct.activeSelectors, [swapPass2.selector]);
  assert.equal(delistedAct.familyEnv[swapPass.envKey], '0');
  assert.equal(delistedAct.familyEnv[swapPass2.envKey], '1');

  const envWithDelist = {};
  applyReplayStartupEnvFromPackage({
    env: envWithDelist,
    venuesRoot,
    acceptanceRoot,
    packageFamilyEnv: {
      [swapPass.envKey]: '1',
      [swapPass2.envKey]: '1',
      [creditOnInManifest.envKey]: '1',
    },
    disabledSelectors: [swapPass.selector, creditOnInManifest.selector],
  });
  assert.equal(envWithDelist[swapPass.envKey], '0');
  assert.equal(envWithDelist[creditOnInManifest.envKey], '0');
  assert.equal(envWithDelist[swapPass2.envKey], '1');
});

function writeContRecord(dir, file, value) {
  const payload = serialize(value);
  const digest = createHash('sha256').update(payload).digest('hex');
  writeFileSync(join(dir, file), Buffer.concat([Buffer.from(digest + '\n'), payload]), { mode: 0o600 });
  return digest;
}

test('inspectLiveContinuationJournal validates needs-seed, baseline-only, and multi-delta continuation tips', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cont-journal-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const identity = 'a'.repeat(64);
  const rawHash = '0x' + '11'.repeat(32);
  const baseHash = '0x' + '22'.repeat(32);
  const delta1Hash = '0x' + '33'.repeat(32);
  const handoffTable = {
    raw: { number: 26584675, hash: rawHash, generation: 1 },
    price: { number: 26584680, hash: baseHash, generation: 6, identity },
  };

  assert.equal(inspectLiveContinuationJournal(join(dir, 'missing'), handoffTable).status, 'needs-seed');
  writeContRecord(dir, 'current.bin', { version: 2, pointer: null });
  assert.equal(inspectLiveContinuationJournal(dir, handoffTable).status, 'needs-seed');

  const baseFile = 'baseline-00000000-0000-4000-8000-000000000001.bin';
  const baseDigest = writeContRecord(dir, baseFile, {
    version: 1,
    identity,
    pricing: {
      raw: { sourceBlock: 26584675, sourceBlockHash: rawHash, generation: 1 },
      pricing: { sourceBlock: 26584680, sourceBlockHash: baseHash, generation: 6 },
    },
  });
  const pointerBase = { file: baseFile, digest: baseDigest, identity };
  writeContRecord(dir, 'current.bin', {
    version: 2,
    pointer: { version: 2, identity, baseline: pointerBase, head: null },
  });
  const baseOnly = inspectLiveContinuationJournal(dir, handoffTable);
  assert.equal(baseOnly.status, 'ready');
  assert.equal(baseOnly.headSequence, 0);
  assert.deepEqual(baseOnly.tip, { number: 26584680, hash: baseHash, generation: 6 });

  const baselineDigest = createHash('sha256').update(JSON.stringify(pointerBase)).digest('hex');
  const d1File = `delta-1-${'b'.repeat(64)}.bin`;
  const d1Digest = writeContRecord(dir, d1File, {
    version: 2,
    identity,
    sequence: 1,
    baseline: baselineDigest,
    previous: null,
    delta: { source: { number: 26584692, hash: delta1Hash, generation: 18 } },
  });
  writeContRecord(dir, 'current.bin', {
    version: 2,
    pointer: {
      version: 2,
      identity,
      baseline: pointerBase,
      head: { file: d1File, digest: d1Digest, sequence: 1 },
    },
  });
  const withDelta = inspectLiveContinuationJournal(dir, handoffTable);
  assert.equal(withDelta.status, 'ready');
  assert.equal(withDelta.headSequence, 1);
  assert.deepEqual(withDelta.tip, { number: 26584692, hash: delta1Hash, generation: 18 });
});

test('resolvePreferredStartupPackageBinding prefers recent live/dryrun package with more active protocols and binds its price table', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'preferred-pkg-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const venuesRoot = join(root, 'venues');
  const f1 = writeFamily(venuesRoot, '11111111', { domain: 'swap', enabled: true });
  const f2 = writeFamily(venuesRoot, '22222222', { domain: 'swap', enabled: true });
  const f3 = writeFamily(venuesRoot, 'a415bcad', { domain: 'credit', enabled: true });

  const edgesDry = join(root, 'edges-dry');
  const edgesLive = join(root, 'edges-live');
  mkdirSync(edgesDry, { recursive: true });
  mkdirSync(edgesLive, { recursive: true });
  writeFileSync(join(edgesDry, 'sql-live-input.json'), JSON.stringify({ swaps: { fromBlock: 100, toBlock: 900 } }));
  writeFileSync(join(edgesLive, 'sql-live-input.json'), JSON.stringify({ swaps: { fromBlock: 100, toBlock: 950 } }));

  const writeSimpleContinuation = (contDir, baselineBlock, headBlock, discBlock) => {
    mkdirSync(contDir, { recursive: true });
    const id = 'e'.repeat(64);
    const baseFile = 'baseline-00000000-0000-4000-8000-000000000010.bin';
    const baseDigest = writeContRecord(contDir, baseFile, {
      version: 1,
      identity: id,
      pricing: {
        raw: { sourceBlock: discBlock, graph: { id: `blockscan:sql-edges:${discBlock}:abc` } },
        pricing: { sourceBlock: baselineBlock, effectiveMids: { source: { number: baselineBlock } } },
      },
    });
    const pointerBase = { file: baseFile, digest: baseDigest, identity: id };
    const baselineDigest = createHash('sha256').update(JSON.stringify(pointerBase)).digest('hex');
    const dFile = `delta-1-${'c'.repeat(64)}.bin`;
    const dDigest = writeContRecord(contDir, dFile, {
      version: 2,
      identity: id,
      sequence: 1,
      baseline: baselineDigest,
      previous: null,
      delta: { source: { number: headBlock } },
    });
    writeContRecord(contDir, 'current.bin', {
      version: 2,
      pointer: {
        version: 2,
        identity: id,
        baseline: pointerBase,
        head: { file: dFile, digest: dDigest, sequence: 1 },
      },
    });
  };

  // DryRun has 3 active protocols (f1, f2, f3) covering [1000..1200]
  const dryRunRunsRoot = join(root, 'dryruns');
  const dryRunDir = join(dryRunRunsRoot, 'dryrun-2026-12-08T04-00-00Z-aaaa1111');
  const dryContDir = join(dryRunRunsRoot, 'price-continuation');
  mkdirSync(dryRunDir, { recursive: true });
  writeSimpleContinuation(dryContDir, 1000, 1200, 900);
  writeFileSync(
    join(dryRunDir, 'run-manifest.json'),
    JSON.stringify({
      config: {
        SEARCHER_SQL_LIVE_INPUT_PATH: join(edgesDry, 'sql-live-input.json'),
        SEARCHER_DISCOVERY_TO_BLOCK: '900',
        [f1.envKey]: '1',
        [f2.envKey]: '1',
        [f3.envKey]: '1',
      },
    }),
  );

  // Live has 2 active protocols (f1, f2; credit f3=0) covering [1050..1250] (even with newer headBlock!)
  const liveRunsRoot = join(root, 'liveruns');
  const liveRunDir = join(liveRunsRoot, 'live-2026-12-08T05-00-00Z-bbbb2222');
  const liveContDir = join(root, 'live-price-continuation');
  mkdirSync(liveRunDir, { recursive: true });
  writeSimpleContinuation(liveContDir, 1050, 1250, 950);
  writeFileSync(
    join(liveRunDir, 'config.json'),
    JSON.stringify({
      SEARCHER_SQL_LIVE_INPUT_PATH: join(edgesLive, 'sql-live-input.json'),
      SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR: liveContDir,
      SEARCHER_DISCOVERY_TO_BLOCK: '950',
      [f1.envKey]: '1',
      [f2.envKey]: '1',
      [f3.envKey]: '0',
    }),
  );

  // At anchorBlock=1150, both cover it -> must pick DryRun because 3 active protocols > 2 active protocols!
  const chosenAt1150 = resolvePreferredStartupPackageBinding({
    venuesRoot,
    acceptanceRoot: join(root, 'no-acceptance'),
    anchorBlock: 1150,
    dryRunRunsRoot,
    liveRunsRoot,
    liveContinuationDir: liveContDir,
  });
  assert.ok(chosenAt1150);
  assert.equal(chosenAt1150.kind, 'recent-dryrun');
  assert.equal(chosenAt1150.activeFamilyCount, 3);
  assert.equal(chosenAt1150.edgesDir, edgesDry);
  assert.equal(chosenAt1150.continuationDir, dryContDir);
  assert.equal(chosenAt1150.discoveryToBlock, 900);

  // If DryRun baseline is ahead of anchorBlock (e.g. DryRun rotated to 1300..1400) while Live covers 1150 -> picks Live!
  writeSimpleContinuation(dryContDir, 1300, 1400, 900);
  const chosenFallbackLive = resolvePreferredStartupPackageBinding({
    venuesRoot,
    acceptanceRoot: join(root, 'no-acceptance'),
    anchorBlock: 1150,
    dryRunRunsRoot,
    liveRunsRoot,
    liveContinuationDir: liveContDir,
  });
  assert.ok(chosenFallbackLive);
  assert.equal(chosenFallbackLive.kind, 'recent-live');
  assert.equal(chosenFallbackLive.activeFamilyCount, 2);
  assert.equal(chosenFallbackLive.edgesDir, edgesLive);
  assert.equal(chosenFallbackLive.continuationDir, liveContDir);
});

test('verifySealedPackageAcceptedFamilies accepts PASS claim alongside swap/protocol and rejects unaccepted claim', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'startup-pkg-claim-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const releaseDir = join(root, 'release');
  const venuesRoot = join(releaseDir, 'runtime/listener/src/searcher/venues/selector-native');
  const acceptanceRoot = join(releaseDir, 'acceptance');

  const swapPass = writeFamily(venuesRoot, '11111111', { domain: 'swap', enabled: true });
  const creditPass = writeFamily(venuesRoot, '50d8cd4b', { domain: 'credit', enabled: true });
  const claimPass = writeFamily(venuesRoot, 'bc25cf77', { domain: 'claim', enabled: true });
  const claimFail = writeFamily(venuesRoot, 'deadbeef', { domain: 'claim', enabled: true });

  const anchorBlock = 26_604_000;
  const layout = resolveAcceptanceLayout(acceptanceRoot);
  mkdirSync(layout.touchBindingsDir, { recursive: true });
  const claimBindingsContent = JSON.stringify({ format: 'claim-bindings/v1', anchorBlock, entries: {} }) + '\n';
  const claimTouchContent = Buffer.from('claim-touch-fixture');
  writeFileSync(layout.claimBindingsFile, claimBindingsContent);
  writeFileSync(layout.claimTouchBindingsFile, claimTouchContent);
  const claimBindingsSha = createHash('sha256').update(claimBindingsContent).digest('hex');
  const claimTouchSha = createHash('sha256').update(claimTouchContent).digest('hex');

  const receiptPath = join(acceptanceRoot, 'protocol-acceptance-receipt.json');
  writeAcceptanceReceiptAtomic(receiptPath, {
    schemaVersion: 1,
    tableAnchorBlock: anchorBlock,
    tableAnchorBlockHash: '0x' + 'ee'.repeat(32),
    tableUpdatedAtMs: Date.now(),
    refreshIntervalBlocks: 14400,
    claimBindings: { path: 'claim-bindings.json', sha256: claimBindingsSha },
    claimTouchBindings: { path: 'tables/touch-bindings/claim-touch-bindings.ndjson.gz', sha256: claimTouchSha },
    families: {
      [swapPass.selector]: {
        selector: swapPass.selector,
        status: 'PASS',
        semanticDigest: computeFamilySemanticDigest(swapPass.familyDir),
        verifiedAtMs: Date.now(),
        anchorBlock,
        metrics: {
          selectorTxCount: 10,
          physicalExcludedTxCount: 0,
          validSelectorTxCount: 10,
          coveredTxCount: 10,
          txDiscoveryPct: 100,
          discoveredEdges: 5,
          objectiveExcludedEdges: 0,
          effectiveQuotableEdges: 5,
          quotedEdges: 5,
          effectiveQuotedPct: 100,
          allProgramsVerified: true,
          refreshCompletenessOk: true,
        },
        programs: [],
        failureReasons: [],
      },
      [creditPass.selector]: {
        selector: creditPass.selector,
        status: 'PASS',
        semanticDigest: computeFamilySemanticDigest(creditPass.familyDir),
        verifiedAtMs: Date.now(),
        anchorBlock,
        metrics: {
          selectorTxCount: 10,
          physicalExcludedTxCount: 0,
          validSelectorTxCount: 10,
          coveredTxCount: 10,
          txDiscoveryPct: 100,
          discoveredEdges: 5,
          objectiveExcludedEdges: 0,
          effectiveQuotableEdges: 5,
          quotedEdges: 5,
          effectiveQuotedPct: 100,
          allProgramsVerified: true,
          refreshCompletenessOk: true,
        },
        programs: [],
        failureReasons: [],
      },
      [claimPass.selector]: {
        selector: claimPass.selector,
        status: 'PASS',
        semanticDigest: computeFamilySemanticDigest(claimPass.familyDir),
        verifiedAtMs: Date.now(),
        anchorBlock,
        metrics: {
          claimAcceptanceSchemaVersion: 2,
          selectorTxCount: 10,
          physicalExcludedTxCount: 2,
          validSelectorTxCount: 8,
          coveredTxCount: 8,
          fullyCoveredTxCount: 8,
          txDiscoveryPct: 100,
          fullTxDiscoveryPct: 100,
          discoveredEdges: 10,
          objectiveExcludedEdges: 0,
          effectiveQuotableEdges: 10,
          quotedEdges: 10,
          effectiveQuotedPct: 100,
          allProgramsVerified: true,
          refreshCompletenessOk: true,
          touchBindingsTotal: 10,
          touchBindingsTrackable: 10,
          touchBindingsTrackablePct: 100,
          precursorRegressionPassed: true,
        },
        programs: [],
        failureReasons: [],
      },
    },
  });

  const activation = resolveSealedPackageFamilyActivation({
    venuesRoot,
    acceptanceRoot,
    receiptPath,
    currentHead: anchorBlock,
    enforceLaunchReady: true,
  });
  assert.deepEqual(activation.activeSelectors, [swapPass.selector, creditPass.selector, claimPass.selector]);
  assert.equal(activation.familyEnv[creditPass.envKey], '1');
  assert.equal(activation.familyEnv[claimPass.envKey], '1');
  assert.equal(activation.familyEnv[claimFail.envKey], '0');

  const verified = verifySealedPackageAcceptedFamilies({
    releaseDir,
    activationDoc: {
      activeSelectors: activation.activeSelectors,
      familyEnv: activation.familyEnv,
    },
    currentHead: anchorBlock + 5,
  });
  assert.equal(verified.passed, true);
  assert.equal(verified.activeCount, 3);

  const liveCfgDefault = buildSealedLiveRunConfig({
    releaseDir,
    runDir: '/runs/live-test',
    wallet: PRODUCTION_BOTVM_OWNER,
    executor: PRODUCTION_BOTVM_ADDRESS,
    discoveryToBlock: anchorBlock,
    sqlInputPath: '/release/runtime-input/sql-live-input.json',
    sqlInputSha256: 'a'.repeat(64),
    familyEnv: activation.familyEnv,
  });
  assert.equal(liveCfgDefault.SEARCHER_CREDIT_LIVE_MARKER_PATH, '/runs/live-test/permit.json');
  assert.equal(liveCfgDefault.SEARCHER_ORDERFLOW_JOURNAL_DIR, '/runs/live-test/orderflow-journal');
  const liveCfgOtherRun = buildSealedLiveRunConfig({
    releaseDir,
    runDir: '/runs/live-test-2',
    wallet: PRODUCTION_BOTVM_OWNER,
    executor: PRODUCTION_BOTVM_ADDRESS,
    discoveryToBlock: anchorBlock,
    sqlInputPath: '/release/runtime-input/sql-live-input.json',
    sqlInputSha256: 'a'.repeat(64),
    familyEnv: activation.familyEnv,
  });
  assert.equal(liveCfgOtherRun.SEARCHER_ORDERFLOW_JOURNAL_DIR, '/runs/live-test-2/orderflow-journal');
  assert.notEqual(liveCfgDefault.SEARCHER_ORDERFLOW_JOURNAL_DIR, liveCfgOtherRun.SEARCHER_ORDERFLOW_JOURNAL_DIR);

  const liveCfgCreditOff = buildSealedLiveRunConfig({
    releaseDir,
    runDir: '/runs/live-test',
    wallet: PRODUCTION_BOTVM_OWNER,
    executor: PRODUCTION_BOTVM_ADDRESS,
    discoveryToBlock: anchorBlock,
    sqlInputPath: '/release/runtime-input/sql-live-input.json',
    sqlInputSha256: 'a'.repeat(64),
    familyEnv: activation.familyEnv,
    baseSettings: buildSealedLiveSettings({ SEARCHER_ALLOW_CREDIT_FAMILIES: '0' }),
  });
  assert.equal(liveCfgCreditOff.SEARCHER_CREDIT_LIVE_MARKER_PATH, '/runs/live-test/standing-credit-not-authorized');

  for (const strat of ['blockscan', 'backrun', 'public-mempool', 'backrun-all', 'state-stream', 'backrun-pamm']) {
    const merged = {
      ...buildSealedLiveSettings(),
      ...buildStrategyLiveBackrunEnv(strat, '/tmp/run'),
    };
    const stateC = Number(merged.SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY);
    const exactC = Number(merged.SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY);
    const maxCap = Number(merged.SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY);
    assert(maxCap >= 1 && maxCap <= stateC + exactC, `strategy ${strat}: transport cap ${maxCap} > ${stateC} + ${exactC}`);
  }
});

test('toggleable acceptance gate switch: strict blocks staleness while advisory warns and reuses best local/mirror PASS selectors', (t) => {
  assert.equal(resolveAcceptanceGateMode(undefined, {}), 'strict');
  assert.equal(resolveAcceptanceGateMode('advisory', {}), 'advisory');
  assert.equal(resolveAcceptanceGateMode(undefined, { MEV_ACCEPTANCE_STRICT_GATE: '0' }), 'advisory');
  assert.equal(resolveAcceptanceGateMode(undefined, { MEV_ACCEPTANCE_STRICT_GATE: '1' }), 'strict');
  assert.equal(resolveAcceptanceGateMode('strict', { MEV_ACCEPTANCE_STRICT_GATE: '0' }), 'strict');

  const tmp = mkdtempSync(join(tmpdir(), 'acceptance-gate-toggle-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const venuesRoot = join(tmp, 'venues');
  mkdirSync(venuesRoot, { recursive: true });
  const famA = writeFamily(venuesRoot, 'aaaa1111', { domain: 'swap', enabled: true });
  const famB = writeFamily(venuesRoot, 'bbbb2222', { domain: 'swap', enabled: true });
  const famFail = writeFamily(venuesRoot, 'cccc3333', { domain: 'swap', enabled: true });
  famA.digest = computeFamilySemanticDigest(famA.familyDir);
  famB.digest = computeFamilySemanticDigest(famB.familyDir);
  famFail.digest = computeFamilySemanticDigest(famFail.familyDir);
  const passMetrics = {
    selectorTxCount: 10,
    physicalExcludedTxCount: 0,
    validSelectorTxCount: 10,
    coveredTxCount: 10,
    txDiscoveryPct: 100,
    discoveredEdges: 5,
    objectiveExcludedEdges: 0,
    effectiveQuotableEdges: 5,
    quotedEdges: 5,
    effectiveQuotedPct: 100,
    allProgramsVerified: true,
    refreshCompletenessOk: true,
  };
  const anchorBlock = 26_600_000;
  const expiredHead = anchorBlock + 30_000;

  const localRoot = join(tmp, 'local-acceptance');
  mkdirSync(join(localRoot, 'tables/edges'), { recursive: true });
  mkdirSync(join(localRoot, 'tables/program-bindings'), { recursive: true });
  writeFileSync(join(localRoot, 'tables/edges/sql-live-input.json'), JSON.stringify({ format: 'sql-live-input/v2', swaps: { rows: 10, toBlock: anchorBlock, cutoffHash: '0x' + '11'.repeat(32) } }));
  writeAcceptanceReceiptAtomic(join(localRoot, 'protocol-acceptance-receipt.json'), {
    schemaVersion: 1,
    tableAnchorBlock: anchorBlock,
    tableAnchorBlockHash: '0x' + '11'.repeat(32),
    tableUpdatedAtMs: 1,
    refreshIntervalBlocks: 14400,
    families: {
      [famA.selector]: { selector: famA.selector, status: 'PASS', semanticDigest: famA.digest, metrics: passMetrics, programs: [], failureReasons: [] },
      [famFail.selector]: { selector: famFail.selector, status: 'FAIL', semanticDigest: famFail.digest, metrics: passMetrics, programs: [], failureReasons: ['broken'] },
    },
  });

  const mirrorRelease = join(tmp, 'mirror-release');
  mkdirSync(join(mirrorRelease, 'runtime-input'), { recursive: true });
  mkdirSync(join(mirrorRelease, 'acceptance/program-bindings'), { recursive: true });
  writeFileSync(join(mirrorRelease, 'runtime-input/sql-live-input.json'), JSON.stringify({ format: 'sql-live-input/v2', swaps: { rows: 20, toBlock: anchorBlock, cutoffHash: '0x' + '22'.repeat(32) } }));
  const mirrorReceiptPath = join(mirrorRelease, 'acceptance/protocol-acceptance-receipt.json');
  writeAcceptanceReceiptAtomic(mirrorReceiptPath, {
    schemaVersion: 1,
    tableAnchorBlock: anchorBlock,
    tableAnchorBlockHash: '0x' + '22'.repeat(32),
    tableUpdatedAtMs: 1,
    refreshIntervalBlocks: 14400,
    families: {
      [famA.selector]: { selector: famA.selector, status: 'PASS', semanticDigest: famA.digest, metrics: passMetrics, programs: [], failureReasons: [] },
      [famB.selector]: { selector: famB.selector, status: 'PASS', semanticDigest: famB.digest, metrics: passMetrics, programs: [], failureReasons: [] },
      [famFail.selector]: { selector: famFail.selector, status: 'FAIL', semanticDigest: famFail.digest, metrics: passMetrics, programs: [], failureReasons: ['broken'] },
    },
  });

  const chosen = resolveBestPriorAcceptanceSource({
    venuesRoot,
    acceptanceRoot: localRoot,
    manualLiveCurrent: mirrorRelease,
  });
  assert.equal(chosen.kind, 'sealed-release');
  assert.equal(chosen.eligibleCount, 2);

  assert.throws(
    () =>
      resolveSealedPackageFamilyActivation({
        venuesRoot,
        acceptanceRoot: chosen.tablesRoot,
        receiptPath: chosen.receiptPath,
        currentHead: expiredHead,
        enforceLaunchReady: true,
        advisoryFullAcceptance: false,
      }),
    /acceptance receipt expired/,
  );

  const advisoryAct = resolveSealedPackageFamilyActivation({
    venuesRoot,
    acceptanceRoot: chosen.tablesRoot,
    receiptPath: chosen.receiptPath,
    currentHead: expiredHead,
    enforceLaunchReady: true,
    advisoryFullAcceptance: true,
  });
  assert.equal(advisoryAct.acceptanceGateMode, 'advisory');
  assert.deepEqual(advisoryAct.activeSelectors, [famA.selector, famB.selector]);
  assert.equal(advisoryAct.familyEnv[`SEARCHER_FAMILY_SELECTOR_CCCC3333_ENABLED`], '0');
  assert.ok(advisoryAct.acceptanceWarnings.some((w) => w.includes('acceptance receipt expired')));

  const cfg = buildSealedLiveRunConfig({
    releaseDir: mirrorRelease,
    runDir: '/runs/advisory-test',
    wallet: PRODUCTION_BOTVM_OWNER,
    executor: PRODUCTION_BOTVM_ADDRESS,
    discoveryToBlock: anchorBlock,
    sqlInputPath: '/release/runtime-input/sql-live-input.json',
    sqlInputSha256: 'a'.repeat(64),
    familyEnv: advisoryAct.familyEnv,
    acceptanceGateMode: 'advisory',
  });
  assert.equal(cfg.SEARCHER_PROTOCOL_ACCEPTANCE_STALENESS_MODE, 'advisory');
  assert.equal(cfg.SEARCHER_PROTOCOL_ACCEPTANCE_ENFORCEMENT, 'enforce');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STATE_STREAM_R3A_LOCAL, 'on');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STATE_STREAM_OBSERVE_TITAN_STATS, '1');

  // Verify readSealedReleaseActivation surfaces acceptanceGateMode and replay inherits advisory mode.
  writeFileSync(
    join(mirrorRelease, 'acceptance/activation.json'),
    JSON.stringify({
      activeSelectors: [famA.selector, famB.selector],
      familyEnv: advisoryAct.familyEnv,
      discoveryToBlock: anchorBlock,
      discoveryHash: '0x' + '22'.repeat(32),
      acceptanceGateMode: 'advisory',
    }),
  );
  const sealedAct = readSealedReleaseActivation(mirrorRelease);
  assert.equal(sealedAct?.acceptanceGateMode, 'advisory');
  const replayEnv = {};
  applyReplayStartupEnvFromPackage({
    env: replayEnv,
    venuesRoot,
    releaseDir: mirrorRelease,
    exactReproduction: true,
  });
  assert.equal(replayEnv.SEARCHER_PROTOCOL_ACCEPTANCE_STALENESS_MODE, 'advisory');

  // Editing a previously-PASS family's touched.json (changing semanticDigest) must:
  // - remain ACTIVE with a reminder warning in advisory mode (FAIL family still excluded),
  // - remain EXCLUDED in strict mode.
  writeFileSync(
    join(famB.familyDir, 'touched.json'),
    JSON.stringify({ format: 'selector-touched/v1', selector: famB.selector, probes: [], internalSubSelectors: ['0x171755b1'] }) + '\n',
  );
  const advisoryDrifted = resolveSealedPackageFamilyActivation({
    venuesRoot,
    acceptanceRoot: chosen.tablesRoot,
    receiptPath: chosen.receiptPath,
    currentHead: anchorBlock + 10,
    enforceLaunchReady: true,
    advisoryFullAcceptance: true,
  });
  assert.deepEqual(advisoryDrifted.activeSelectors, [famA.selector, famB.selector]);
  assert.equal(advisoryDrifted.familyEnv['SEARCHER_FAMILY_SELECTOR_BBBB2222_ENABLED'], '1');
  assert.equal(advisoryDrifted.familyEnv['SEARCHER_FAMILY_SELECTOR_CCCC3333_ENABLED'], '0');
  assert.ok(
    advisoryDrifted.acceptanceWarnings.some((w) => w.includes(`${famB.selector}: semanticDigest changed`)),
    'advisory mode must emit semanticDigest reminder warning instead of dropping previously PASS family',
  );
  const strictDrifted = resolveSealedPackageFamilyActivation({
    venuesRoot,
    acceptanceRoot: chosen.tablesRoot,
    receiptPath: chosen.receiptPath,
    currentHead: anchorBlock + 10,
    enforceLaunchReady: true,
    advisoryFullAcceptance: false,
  });
  assert.deepEqual(strictDrifted.activeSelectors, [famA.selector]);
  assert.equal(strictDrifted.familyEnv['SEARCHER_FAMILY_SELECTOR_BBBB2222_ENABLED'], '0');
  assert.ok(
    strictDrifted.excludedBySelector[famB.selector]?.some((r) => r.includes('semanticDigest changed')),
    'strict mode must still exclude families with drifted semanticDigest',
  );
});

test('decoupled state-stream budgets and MDBX thread pools are sealed with defaults, overrides, and strict integer bounds', () => {
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES, '28');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES, '112');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_MDBX_HOT_THREADS, '4');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_MDBX_BULK_THREADS, '6');

  const sealed = buildSealedLiveSettings();
  assert.equal(sealed.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES, '28');
  assert.equal(sealed.SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES, '112');
  assert.equal(sealed.SEARCHER_MDBX_HOT_THREADS, '4');
  assert.equal(sealed.SEARCHER_MDBX_BULK_THREADS, '6');

  const dry = buildKeylessDryRunBaseSettings();
  assert.equal(dry.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES, '28');
  assert.equal(dry.SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES, '112');
  assert.equal(dry.SEARCHER_MDBX_HOT_THREADS, '4');
  assert.equal(dry.SEARCHER_MDBX_BULK_THREADS, '6');

  // Boundary valid overrides pass across sealed live settings, run config, and dry-run settings.
  const minOverrides = {
    SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES: '1',
    SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES: '10',
    SEARCHER_MDBX_HOT_THREADS: '1',
    SEARCHER_MDBX_BULK_THREADS: '1',
  };
  const maxOverrides = {
    SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES: '32',
    SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES: '256',
    SEARCHER_MDBX_HOT_THREADS: '6',
    SEARCHER_MDBX_BULK_THREADS: '8',
  };
  for (const overrides of [minOverrides, maxOverrides]) {
    const liveOverridden = buildSealedLiveSettings(overrides);
    const dryOverridden = buildKeylessDryRunBaseSettings({ overrides });
    const runCfgOverridden = buildSealedLiveRunConfig({
      releaseDir: '/release',
      runDir: '/runs/live-budget-test',
      wallet: PRODUCTION_BOTVM_OWNER,
      executor: PRODUCTION_BOTVM_ADDRESS,
      discoveryToBlock: 26_600_000,
      sqlInputPath: '/release/runtime-input/sql-live-input.json',
      sqlInputSha256: 'a'.repeat(64),
      familyEnv: {},
      baseSettings: liveOverridden,
    });
    for (const [k, v] of Object.entries(overrides)) {
      assert.equal(liveOverridden[k], v);
      assert.equal(dryOverridden[k], v);
      assert.equal(runCfgOverridden[k], v);
    }
  }

  // Out-of-bounds & non-integer values fail closed.
  const invalidCases = [
    ['SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES', ['0', '-1', '33', '12.5', '012', 'abc', '']],
    ['SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES', ['0', '9', '257', '32.1', '032', 'nan', '']],
    ['SEARCHER_MDBX_HOT_THREADS', ['0', '7', '-2', '4.0', '04', 'hot', '']],
    ['SEARCHER_MDBX_BULK_THREADS', ['0', '9', '-1', '6.5', '06', 'bulk', '']],
  ];
  for (const [key, badValues] of invalidCases) {
    for (const bad of badValues) {
      assert.throws(() => buildSealedLiveSettings({ [key]: bad }), new RegExp(key));
      assert.throws(() => buildKeylessDryRunBaseSettings({ overrides: { [key]: bad } }), new RegExp(key));
    }
  }

  // Replay env inherits defaults, preserves valid caller env overrides, and rejects invalid overrides.
  const root = mkdtempSync(join(tmpdir(), 'startup-pkg-budgets-'));
  try {
    const venuesRoot = join(root, 'venues');
    const acceptanceRoot = join(root, 'acceptance');
    mkdirSync(venuesRoot, { recursive: true });
    mkdirSync(acceptanceRoot, { recursive: true });

    const defaultReplayEnv = {};
    applyReplayStartupEnvFromPackage({
      env: defaultReplayEnv,
      venuesRoot,
      acceptanceRoot,
      packageFamilyEnv: {},
    });
    assert.equal(defaultReplayEnv.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES, '28');
    assert.equal(defaultReplayEnv.SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES, '112');
    assert.equal(defaultReplayEnv.SEARCHER_MDBX_HOT_THREADS, '4');
    assert.equal(defaultReplayEnv.SEARCHER_MDBX_BULK_THREADS, '6');

    const overriddenReplayEnv = {
      SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES: '20',
      SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES: '64',
      SEARCHER_MDBX_HOT_THREADS: '3',
      SEARCHER_MDBX_BULK_THREADS: '7',
    };
    applyReplayStartupEnvFromPackage({
      env: overriddenReplayEnv,
      venuesRoot,
      acceptanceRoot,
      packageFamilyEnv: {},
    });
    assert.equal(overriddenReplayEnv.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES, '20');
    assert.equal(overriddenReplayEnv.SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES, '64');
    assert.equal(overriddenReplayEnv.SEARCHER_MDBX_HOT_THREADS, '3');
    assert.equal(overriddenReplayEnv.SEARCHER_MDBX_BULK_THREADS, '7');

    for (const [key, badValues] of invalidCases) {
      for (const bad of badValues) {
        assert.throws(
          () =>
            applyReplayStartupEnvFromPackage({
              env: { [key]: bad },
              venuesRoot,
              acceptanceRoot,
              packageFamilyEnv: {},
            }),
          new RegExp(key),
        );
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
