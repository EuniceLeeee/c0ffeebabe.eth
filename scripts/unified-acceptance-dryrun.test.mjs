import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
  computeFamilySemanticDigest,
  resolveAcceptanceLayout,
  resolveUnifiedAcceptanceRuntimeInputs,
  writeAcceptanceReceiptAtomic,
} from './protocol-acceptance-guard.mjs';
import {
  buildDryRunEnvironment,
  createDryRunMonitor,
  parseCliArgs,
  prepareRunDirectory,
  scrubText,
} from './unified-acceptance-dryrun.mjs';

function writeFamilyDir(venuesRoot, hex, { domain, enabled, adapted = true }) {
  const selector = `0x${hex.toLowerCase()}`;
  const envKey = `SEARCHER_FAMILY_SELECTOR_${hex.toUpperCase()}_ENABLED`;
  const familyDir = join(venuesRoot, `selector-${hex.toLowerCase()}-family`);
  mkdirSync(familyDir, { recursive: true });
  writeFileSync(
    join(familyDir, `selector-${hex.toLowerCase()}.json`),
    JSON.stringify(
      {
        format: 'selector-family/v2',
        selector,
        domain,
        activation: { enabled, envKey },
      },
      null,
      2,
    ) + '\n',
  );
  if (adapted) {
    mkdirSync(join(familyDir, 'programs'), { recursive: true });
    writeFileSync(join(familyDir, 'edge-discovery.json'), JSON.stringify({ version: 1, selector }) + '\n');
    writeFileSync(join(familyDir, 'programs', 'p0.program.json'), JSON.stringify({ id: 'p0' }) + '\n');
  }
  return { selector, envKey, familyDir };
}

function makePassRecord(selector, semanticDigest, anchorBlock) {
  return {
    selector,
    status: 'PASS',
    semanticDigest,
    verifiedAtMs: Date.now(),
    anchorBlock,
    metrics: {
      selectorTxCount: 100,
      physicalExcludedTxCount: 0,
      validSelectorTxCount: 100,
      coveredTxCount: 98,
      txDiscoveryPct: 98,
      discoveredEdges: 50,
      objectiveExcludedEdges: 0,
      effectiveQuotableEdges: 50,
      quotedEdges: 49,
      effectiveQuotedPct: 98,
      allProgramsVerified: true,
    },
    programs: [],
    failureReasons: [],
  };
}

function createFixtureFixture() {
  const root = mkdtempSync(join(tmpdir(), 'unified-dryrun-test-'));
  const venuesRoot = join(root, 'venues');
  const acceptanceRoot = join(root, 'acceptance');
  mkdirSync(venuesRoot, { recursive: true });

  // 1. Default-enabled PASS swap
  const swapPass = writeFamilyDir(venuesRoot, '11111111', { domain: 'swap', enabled: true, adapted: true });
  // 2. Default-disabled PASS protocol (should be promoted to "1")
  const protoPassPromoted = writeFamilyDir(venuesRoot, '22222222', { domain: 'protocol', enabled: false, adapted: true });
  // 3. Default-enabled FAIL swap (should be turned "0")
  const swapFail = writeFamilyDir(venuesRoot, '33333333', { domain: 'swap', enabled: true, adapted: true });
  // 4. Default-enabled MISSING protocol (should be turned "0")
  const protoMissing = writeFamilyDir(venuesRoot, '44444444', { domain: 'protocol', enabled: true, adapted: true });
  // 5. Default-enabled digest-drifted swap (should be turned "0")
  const swapDrifted = writeFamilyDir(venuesRoot, '55555555', { domain: 'swap', enabled: true, adapted: true });
  // 6. Default-enabled unadapted swap (lacks edge-discovery/programs, must be turned "0")
  const swapUnadapted = writeFamilyDir(venuesRoot, '66666666', { domain: 'swap', enabled: true, adapted: false });
  // 7 & 8. Infra families (must keep their authored activation state)
  const fundingEnabled = writeFamilyDir(venuesRoot, '77777777', { domain: 'funding', enabled: true, adapted: false });
  const creditDisabled = writeFamilyDir(venuesRoot, '88888888', { domain: 'credit', enabled: false, adapted: false });

  const layout = resolveAcceptanceLayout(acceptanceRoot);
  mkdirSync(layout.edgesDir, { recursive: true });
  mkdirSync(layout.pricesDir, { recursive: true });
  mkdirSync(layout.programBindingsDir, { recursive: true });
  writeFileSync(join(layout.edgesDir, 'sql-live-input.json'), JSON.stringify({ format: 'sql-live-input/v2' }) + '\n');
  writeFileSync(layout.programBindingsCacheFile, JSON.stringify({ format: 'test-cache', entries: { e1: 'k1' } }) + '\n');

  const anchorBlock = 26_535_411;
  writeAcceptanceReceiptAtomic(layout.receiptFile, {
    schemaVersion: 1,
    tableAnchorBlock: anchorBlock,
    tableAnchorBlockHash: '0x' + 'ab'.repeat(32),
    tableUpdatedAtMs: Date.now(),
    refreshIntervalBlocks: 7200,
    families: {
      [swapPass.selector]: makePassRecord(swapPass.selector, computeFamilySemanticDigest(swapPass.familyDir), anchorBlock),
      [protoPassPromoted.selector]: makePassRecord(
        protoPassPromoted.selector,
        computeFamilySemanticDigest(protoPassPromoted.familyDir),
        anchorBlock,
      ),
      [swapFail.selector]: {
        ...makePassRecord(swapFail.selector, computeFamilySemanticDigest(swapFail.familyDir), anchorBlock),
        status: 'FAIL',
        failureReasons: ['Rule 2 FAIL'],
      },
      [swapDrifted.selector]: makePassRecord(swapDrifted.selector, '0'.repeat(64), anchorBlock),
    },
  });

  return {
    root,
    venuesRoot,
    acceptanceRoot,
    anchorBlock,
    selectors: {
      swapPass,
      protoPassPromoted,
      swapFail,
      protoMissing,
      swapDrifted,
      swapUnadapted,
      fundingEnabled,
      creditDisabled,
    },
  };
}

test('resolveUnifiedAcceptanceRuntimeInputs enables PASS swap/protocol only, disables FAIL/missing/drifted/unadapted, preserves funding/credit, and enforces expiry', (t) => {
  const f = createFixtureFixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));

  const resolved = resolveUnifiedAcceptanceRuntimeInputs({
    venuesRoot: f.venuesRoot,
    acceptanceRoot: f.acceptanceRoot,
    currentHead: f.anchorBlock + 100,
  });

  assert.equal(resolved.ageBlocks, 100);
  assert.deepEqual(resolved.activeSelectors, [f.selectors.swapPass.selector, f.selectors.protoPassPromoted.selector]);
  assert.deepEqual(resolved.infraSelectors, [f.selectors.fundingEnabled.selector]);
  assert.deepEqual(resolved.disabledSelectors, [
    f.selectors.swapFail.selector,
    f.selectors.protoMissing.selector,
    f.selectors.swapDrifted.selector,
    f.selectors.swapUnadapted.selector,
  ]);

  assert.equal(resolved.familyEnv[f.selectors.swapPass.envKey], '1');
  assert.equal(resolved.familyEnv[f.selectors.protoPassPromoted.envKey], '1');
  assert.equal(resolved.familyEnv[f.selectors.swapFail.envKey], '0');
  assert.equal(resolved.familyEnv[f.selectors.protoMissing.envKey], '0');
  assert.equal(resolved.familyEnv[f.selectors.swapDrifted.envKey], '0');
  assert.equal(resolved.familyEnv[f.selectors.swapUnadapted.envKey], '0');
  assert.equal(resolved.familyEnv[f.selectors.fundingEnabled.envKey], '1');
  assert.equal(resolved.familyEnv[f.selectors.creditDisabled.envKey], '0');

  assert.throws(
    () =>
      resolveUnifiedAcceptanceRuntimeInputs({
        venuesRoot: f.venuesRoot,
        acceptanceRoot: f.acceptanceRoot,
        currentHead: f.anchorBlock + ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS + 1,
      }),
    /acceptance receipt expired/,
  );

  // If no conversion families pass, fail closed.
  writeAcceptanceReceiptAtomic(resolved.receiptPath, {
    schemaVersion: 1,
    tableAnchorBlock: f.anchorBlock,
    tableAnchorBlockHash: '0x' + 'ab'.repeat(32),
    tableUpdatedAtMs: Date.now(),
    refreshIntervalBlocks: 7200,
    families: {
      [f.selectors.swapFail.selector]: {
        ...makePassRecord(f.selectors.swapFail.selector, computeFamilySemanticDigest(f.selectors.swapFail.familyDir), f.anchorBlock),
        status: 'FAIL',
      },
    },
  });
  assert.throws(
    () =>
      resolveUnifiedAcceptanceRuntimeInputs({
        venuesRoot: f.venuesRoot,
        acceptanceRoot: f.acceptanceRoot,
        currentHead: f.anchorBlock + 10,
      }),
    /no active adapted selector families/,
  );
});

test('buildDryRunEnvironment & prepareRunDirectory isolate bindings cache, enforce keyless dry-run, and set high-throughput defaults', (t) => {
  const f = createFixtureFixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));

  const acceptanceInputs = resolveUnifiedAcceptanceRuntimeInputs({
    venuesRoot: f.venuesRoot,
    acceptanceRoot: f.acceptanceRoot,
    currentHead: f.anchorBlock + 10,
  });

  const runsDir = join(f.root, 'runs');
  const runDir = join(runsDir, 'dryrun-001');
  const { destBindingsCache } = prepareRunDirectory({ runDir, runsDir, acceptanceInputs });
  assert.deepEqual(
    JSON.parse(readFileSync(destBindingsCache, 'utf8')),
    JSON.parse(readFileSync(acceptanceInputs.programBindingsCacheFile, 'utf8')),
  );

  const env = buildDryRunEnvironment({
    acceptanceInputs,
    runDir,
    runsDir,
    runtimeCommit: 'deadbeef',
  });

  assert.equal(env.SEARCHER_DRY_RUN, '1');
  assert.equal(env.SEARCHER_SUBMIT, '0');
  assert.equal(env.SEARCHER_BLOCKSCAN_SUBMIT, '0');
  assert.equal(env.SEARCHER_LIVE_BACKEND, 'rpc');
  assert.equal(env.SEARCHER_BLOCKSCAN_ENUMERATION_BACKEND, 'typescript');
  assert.equal(env.SEARCHER_BLOCKSCAN_ENUMERATION_METHOD, 'joint-dfs');
  assert.equal(env.SEARCHER_BLOCKSCAN_FINAL_SIM_METHOD, 'eth_simulateV1');
  assert.equal(env.SEARCHER_STARTUP_BATCH_PROBE, '1');
  assert.equal(env.SEARCHER_SOLVER_BATCH_PROBE, '1');
  assert.equal(env.SEARCHER_BLOCKSCAN_SOLVER_PARALLEL_COARSE, '1');
  assert.equal(env.SEARCHER_BLOCKSCAN_STATE_RPC_BATCH_CONCURRENCY, '8');
  assert.equal(env.SEARCHER_BLOCKSCAN_EXACT_RPC_BATCH_CONCURRENCY, '36');
  assert.equal(env.SEARCHER_RPC_TRANSPORT_MAX_CONCURRENCY, '44');
  assert.equal(env.SEARCHER_BLOCKSCAN_SOLVE_CONCURRENCY, '8');
  assert.equal(env.SEARCHER_BLOCKSCAN_SOLVER_QUOTE_CONCURRENCY, '40');
  assert.equal(env.SEARCHER_BLOCKSCAN_FINAL_SIM_CONCURRENCY, '8');
  assert.equal(env.SEARCHER_BLOCKSCAN_EFFECTIVE_WETH_INPUT, '0.02');
  assert.equal(env.SEARCHER_BLOCKSCAN_PROFIT_MODE, 'positive-ev');
  assert.equal(env.SEARCHER_PROGRAM_BINDINGS_STATIC_DIR, acceptanceInputs.programBindingsDir);
  assert.equal(env.SEARCHER_PROGRAM_BINDINGS_CACHE_FILE, join(runDir, 'program-bindings-cache.json'));
  assert.equal(env.MAINNET_RPC_URL, undefined);
});

test('createDryRunMonitor & scrubText redact URLs and count formal blocks separately from warm passes', () => {
  assert.equal(
    scrubText('connect https://eth-mainnet.g.alchemy.com/v2/secretKey ws://127.0.0.1:8546', 'https://eth-mainnet.g.alchemy.com/v2/secretKey'),
    'connect [RPC_REDACTED] [WS_REDACTED]',
  );

  let reached = null;
  const mon = createDryRunMonitor({
    blockLimit: 2,
    startedAtMs: 1000,
    onTargetReached: (n) => {
      reached = n;
    },
  });

  mon.readLine('[searcher/live] mode=dry-run', 1100);
  mon.readLine('[searcher/live] SQL runtime catalog loaded: generation=1 cutoff=2 edges=10', 2000);
  mon.readLine('[searcher/effective-mid] {"complete":true,"quoted":800,"directions":1000,"sourceBlock":100}', 3000);
  mon.readLine('[searcher/sql-price-publication] {"sourceBlock":100,"usable":800,"complete":true}', 3100);
  // Startup warm pass must NOT increment formal count
  mon.readLine(
    '[searcher/blockscan-family] ' +
      JSON.stringify({
        type: 'block_scan_timing',
        startup_warm: true,
        source_block: 100,
        outcome: 'ran',
        stages: { state: { status: 'ran' } },
        stage_timing_ms: { state: 100 },
      }),
    3200,
  );
  // Formal pass 1
  mon.readLine(
    '[searcher/blockscan-family] ' +
      JSON.stringify({
        type: 'block_scan_timing',
        startup_warm: false,
        source_block: 101,
        outcome: 'ran',
        stages: { state: { status: 'ran' } },
        stage_timing_ms: { state: 120, enumeration: 15, planner_solver: 210, final_sim: 55, ev: 1 },
      }),
    4200,
  );
  // Formal pass 2
  mon.readLine(
    '[searcher/blockscan-family] ' +
      JSON.stringify({
        type: 'block_scan_timing',
        startup_warm: false,
        source_block: 102,
        outcome: 'degraded',
        stages: { state: { status: 'ran' } },
        stage_timing_ms: { state: 95, enumeration: 12, planner_solver: 180, final_sim: 40, ev: 1 },
      }),
    5200,
  );

  const snap = mon.snapshot(null);
  assert.equal(snap.dryModeConfirmed, true);
  assert.equal(snap.catalogLoadedElapsedMs, 1000);
  assert.equal(snap.pricePublication.coldStartElapsedMs, 2100);
  assert.equal(snap.warmPasses, 1);
  assert.equal(snap.formalPassesObserved, 2);
  assert.equal(snap.formalCompletedCount, 2);
  assert.equal(reached, 2);

  const cli = parseCliArgs(['--start', '--blocks', '150', '--profit-mode', 'positive-ev']);
  assert.equal(cli.mode, 'start');
  assert.equal(cli.blocks, 150);
});
