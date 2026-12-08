import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { serialize } from 'node:v8';
import {
  computeFamilySemanticDigest,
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
  buildSealedLiveSettings,
  inspectLiveContinuationJournal,
  resolveSealedPackageFamilyActivation,
} from './production-startup-package.mjs';
import { CODE, EXECUTOR, OWNER, settings as livePolicySettings } from './sql-live-policy.mjs';
import {
  DEFAULT_BOTVM_ADDRESS as dryRunBotVmAddress,
  DEFAULT_BOTVM_OWNER as dryRunBotVmOwner,
} from './unified-acceptance-dryrun.mjs';

function writeFamily(venuesRoot, hex, { domain, enabled, adapted = true }) {
  const selector = `0x${hex.toLowerCase()}`;
  const envKey = `SEARCHER_FAMILY_SELECTOR_${hex.toUpperCase()}_ENABLED`;
  const familyDir = join(venuesRoot, `selector-${hex.toLowerCase()}-family`);
  mkdirSync(familyDir, { recursive: true });
  writeFileSync(
    join(familyDir, `selector-${hex.toLowerCase()}.json`),
    JSON.stringify({ format: 'selector-family/v2', selector, domain, activation: { enabled, envKey } }) + '\n',
  );
  if (adapted) {
    mkdirSync(join(familyDir, 'programs'), { recursive: true });
    writeFileSync(join(familyDir, 'edge-discovery.json'), JSON.stringify({ version: 1, selector }) + '\n');
    writeFileSync(join(familyDir, 'programs', 'p0.program.json'), JSON.stringify({ id: 'p0' }) + '\n');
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
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STARTUP_BATCH_HOT_ITEMS_PER_CALL, '14');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STARTUP_BATCH_HOT_CALLS_PER_SIM, '1');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STARTUP_BATCH_COLD_ITEMS_PER_CALL, '18');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STARTUP_BATCH_COLD_CALLS_PER_SIM, '2');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_RUST_ENABLED, '1');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND, 'rust');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_RUST_THREADS, '4');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_MAX_CANDIDATES, '128');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_SOLVER_TOP_K_AFTER_P, '32');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_EARLY_SUBMIT, '1');
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_BLOCKSCAN_MAX_PREFIX_DRAWDOWN_BPS, '100');
  assert.equal(livePolicySettings.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED, '1');
  assert.equal(PRODUCTION_LIVE_CONTINUATION_DIR, '/opt/mev-cloud/manual-live/price-continuation');

  const dryBase = buildKeylessDryRunBaseSettings({ profitMode: 'positive-gross-profit', wethInput: '0.05' });
  assert.equal(dryBase.SEARCHER_DRY_RUN, '1');
  assert.equal(dryBase.SEARCHER_SUBMIT, '0');
  assert.equal(dryBase.SEARCHER_BLOCKSCAN_SUBMIT, '0');
  assert.equal(dryBase.SEARCHER_PROFIT_HAIRCUT_BPS, '0');
  assert.equal(dryBase.SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT, '0.05');
});

test('resolveSealedPackageFamilyActivation and applyReplayStartupEnvFromPackage enforce PASS-only swap/protocol and credit=0', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'startup-pkg-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const venuesRoot = join(root, 'venues');
  const acceptanceRoot = join(root, 'acceptance');

  const swapPass = writeFamily(venuesRoot, '11111111', { domain: 'swap', enabled: true });
  const swapFail = writeFamily(venuesRoot, '22222222', { domain: 'swap', enabled: true });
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
  assert.deepEqual(strictAct.activeSelectors, [swapPass.selector]);
  assert.equal(strictAct.familyEnv[swapPass.envKey], '1');
  assert.equal(strictAct.familyEnv[swapFail.envKey], '0');
  assert.equal(strictAct.familyEnv[creditOnInManifest.envKey], '0');
  assert.equal(strictAct.familyEnv[fundingInfra.envKey], '1');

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
  assert.equal(env.SEARCHER_BLOCKSCAN_MAX_CANDIDATES, '128');
  assert.equal(env.SEARCHER_BLOCKSCAN_SOLVER_TOP_K_AFTER_P, '32');
  assert.equal(env.SEARCHER_BLOCKSCAN_EARLY_SUBMIT, '1');
  assert.equal(env.SEARCHER_BLOCKSCAN_RUST_ENABLED, '1');
  assert.equal(env.SEARCHER_BLOCKSCAN_MAX_HOPS, '3');
  assert.equal(env[swapPass.envKey], '1');
  assert.equal(env[swapFail.envKey], '0');
  assert.equal(env[creditOnInManifest.envKey], '0');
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
