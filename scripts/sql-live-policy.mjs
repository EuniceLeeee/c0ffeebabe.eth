import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_CODE_HASH,
  PRODUCTION_BOTVM_OWNER,
  PRODUCTION_DEFAULT_PROFIT_MODE,
  PRODUCTION_FORMAL_RUNTIME_BUDGET_MS,
  PRODUCTION_IDLE_PROGRESS_BUDGET_MS,
  PRODUCTION_LIVE_CONTINUATION_DIR,
  PRODUCTION_MAX_BLOCKS,
  PRODUCTION_REFERENCE_WETH_INPUT_WEI,
  PRODUCTION_SQL_RUNTIME_INPUT_FILES,
  PRODUCTION_STARTUP_PREWARM_BUDGET_MS,
  buildSealedLiveRunConfig,
  buildSealedLiveSettings,
  inspectLiveContinuationJournal,
  seedBindingsCacheFromContinuation,
  verifySealedPackageAcceptedFamilies,
} from './production-startup-package.mjs';

export const RELEASE = realpathSync(dirname(fileURLToPath(import.meta.url)));
export const CONTINUATION_DIR = PRODUCTION_LIVE_CONTINUATION_DIR;
export { inspectLiveContinuationJournal, seedBindingsCacheFromContinuation };
export const OWNER = PRODUCTION_BOTVM_OWNER.toLowerCase();
export const EXECUTOR = PRODUCTION_BOTVM_ADDRESS.toLowerCase();
export const CODE = PRODUCTION_BOTVM_CODE_HASH.toLowerCase();
export const BLOCKS = PRODUCTION_MAX_BLOCKS;
export const PROFIT_MODE = PRODUCTION_DEFAULT_PROFIT_MODE;
export const STRATEGIES = Object.freeze(['blockscan', 'backrun', 'public-mempool', 'backrun-all']);
export function permitModeForStrategy(strategy = 'blockscan') {
  assert(STRATEGIES.includes(strategy), 'invalid strategy');
  return strategy === 'blockscan' ? 'standalone' : 'backrun';
}
export const STARTUP_MS = PRODUCTION_STARTUP_PREWARM_BUDGET_MS;
export const FORMAL_MS = PRODUCTION_FORMAL_RUNTIME_BUDGET_MS;
export const IDLE_MS = PRODUCTION_IDLE_PROGRESS_BUDGET_MS;

const REF = PRODUCTION_REFERENCE_WETH_INPUT_WEI;
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const hash = (value) => typeof value === 'string' && /^0x[a-f0-9]{64}$/.test(value);
const pos = (value) => Number.isSafeInteger(value) && value > 0;
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const inputNames = PRODUCTION_SQL_RUNTIME_INPUT_FILES;

export const settings = buildSealedLiveSettings();

export function assertTaskProfile(p, r) {
  assert.equal(p.release, RELEASE);
  assert.equal(p.node, join(RELEASE, 'bin/node'));
  assert.equal(p.wallet.toLowerCase(), OWNER);
  assert.equal(p.executor.toLowerCase(), EXECUTOR);
  assert.equal(p.executorCodeHash.toLowerCase(), CODE);
  assert.equal(p.runs, '/opt/mev-cloud/manual-live/runs');
  assert.equal(p.rpcFile, '/opt/mev-cloud/manual-live/rpc-private.json');
  assert.equal(r.blocks, BLOCKS);
  assert(
    r.priceSource === 'continuation-handoff' || r.priceSource === 'native-fresh',
    'unsupported priceSource: ' + r.priceSource,
  );
  assert.equal(r.ready24.inputPath, join(RELEASE, 'runtime-input/sql-live-input.json'));
  assert(
    digest(r.ready24.inputSha256) &&
      pos(r.ready24.rows) &&
      pos(r.ready24.fromBlock) &&
      pos(r.ready24.toBlock) &&
      hash(r.ready24.cutoffHash),
  );
  assert(/^[a-f0-9]{40}$/.test(r.head) && digest(r.sourceBundleSha256));
  const expectedConfig =
    r.priceSource === 'continuation-handoff'
      ? settings
      : buildSealedLiveSettings({ SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: '0' });
  assert.deepEqual(r.config, expectedConfig);
  assert(!Object.hasOwn(r, 'scopedResume'));
  const inventory = new Map(r.files);
  assert.equal(inventory.size, r.files.length);
  if (r.priceSource === 'continuation-handoff') {
    assert(
      r.signedlessFreshTable &&
        r.signedlessFreshTable.receipt === 'price-handoff/receipt.json' &&
        digest(r.signedlessFreshTable.receiptSha256),
      'missing signedlessFreshTable',
    );
    assert.equal(inventory.get('price-handoff/receipt.json'), r.signedlessFreshTable.receiptSha256);
  } else {
    assert(!Object.hasOwn(r, 'signedlessFreshTable') && !r.files.some(([name]) => name.startsWith('price-handoff/')));
  }
  assert.equal(
    sha(JSON.stringify(r.files.filter(([name]) => name.startsWith('runtime/')))),
    r.sourceBundleSha256,
  );
  for (const name of [
    'bin/node',
    'checks.json',
    'production-startup-package.mjs',
    'sql-live-policy.mjs',
    'bounded-live-launcher.mjs',
    'bounded-live-run-cleanup.mjs',
    'acceptance/activation.json',
    'acceptance/protocol-acceptance-receipt.json',
    'runtime/out/BotVM.sol/BotVM.json',
    'runtime/listener/src/searcher/production-startup-package.mjs',
    'runtime/listener/src/searcher/main.ts',
    'runtime/listener/rust-enumerator/blockscan_enumerator.node',
    'runtime/listener/rust-enumerator/blockscan_enumerator.build.json',
    ...inputNames.map((n) => 'runtime-input/' + n),
  ]) {
    assert(digest(inventory.get(name)), 'not pinned: ' + name);
  }
  assert.equal(inventory.get('runtime-input/sql-live-input.json'), r.ready24.inputSha256);
}

export function handoffFor(r, shaFileFn) {
  if (r.priceSource !== 'continuation-handoff') return null;
  const x = r.signedlessFreshTable;
  assert(x && typeof x === 'object', 'missing signedlessFreshTable');
  assert.deepEqual(Object.keys(x).sort(), ['receipt', 'receiptSha256']);
  assert.equal(x.receipt, 'price-handoff/receipt.json');
  assert(digest(x.receiptSha256));
  const inv = new Map(r.files);
  assert.equal(inv.get(x.receipt), x.receiptSha256);
  const f = join(RELEASE, x.receipt);
  assert.equal(realpathSync(f), f);
  assert.equal(shaFileFn(f), x.receiptSha256);
  const t = json(f);
  assert.equal(t.format, 'botvm-v2-abc-dryrun-handoff/v1');
  assert.equal(t.sqlInputSha256, r.ready24.inputSha256);
  assert.equal(t.executor.toLowerCase(), EXECUTOR);
  assert.equal(t.owner.toLowerCase(), OWNER);
  assert.equal(t.deployedRuntimeKeccak.toLowerCase(), CODE);
  assert.equal(t.sourceCommit, r.head);
  assert(t.noRuntimeOverride === true && t.signing === false && t.broadcast === false);
  assert(pos(t.binding?.number) && hash(t.binding?.hash));
  assert(pos(t.raw?.number) && hash(t.raw?.hash) && pos(t.raw?.generation));
  assert(pos(t.price?.number) && hash(t.price?.hash) && pos(t.price?.generation) && digest(t.price?.identity));
  assert(Array.isArray(t.files) && t.files.length >= 2);
  const files = new Set();
  for (const { file, sha256 } of t.files) {
    assert(
      typeof file === 'string' &&
        /^(?:current|baseline-[a-f0-9-]{36}|delta-\d+-[a-f0-9]{64})\.bin$/.test(file) &&
        digest(sha256) &&
        !files.has(file),
      'invalid handoff file entry: ' + file,
    );
    assert.equal(inv.get('price-handoff/' + file), sha256, 'handoff file not pinned: ' + file);
    files.add(file);
  }
  assert(files.has('current.bin'), 'handoff missing current.bin');
  const archivedBins = [...inv.keys()].filter((name) => name.startsWith('price-handoff/') && name.endsWith('.bin'));
  assert.equal(archivedBins.length, files.size, 'unaccounted .bin file in price-handoff');
  const journal = inspectLiveContinuationJournal(join(RELEASE, 'price-handoff'), t);
  assert.equal(journal.status, 'ready');
  assert.equal(journal.tip.number, t.price.number);
  assert.equal(journal.tip.hash.toLowerCase(), t.price.hash.toLowerCase());
  assert.equal(journal.tip.generation, t.price.generation);
  return t;
}

export function verifySql(r, shaFile) {
  const inv = new Map(r.files);
  const root = join(RELEASE, 'runtime-input');
  for (const name of inputNames) {
    const f = join(root, name);
    assert.equal(realpathSync(f), f);
    assert(lstatSync(f).isFile());
    assert.equal(shaFile(f), inv.get('runtime-input/' + name));
  }
  const d = json(r.ready24.inputPath);
  const m = json(join(root, 'fixed-edge-manifest.json'));
  assert.equal(d.format, 'sql-live-input/v2');
  assert.equal(d.chainId, 1);
  assert.deepEqual(d.funding, { path: 'funding.json', sha256: inv.get('runtime-input/funding.json') });
  assert.equal(d.swaps.manifest, 'fixed-edge-manifest.json');
  assert.equal(m.edgeFile, 'candidate-instances.ndjson.gz');
  assert.equal(d.swaps.manifestSha256, inv.get('runtime-input/fixed-edge-manifest.json'));
  assert.equal(d.swaps.edgeSha256, inv.get('runtime-input/candidate-instances.ndjson.gz'));
  for (const k of ['fromBlock', 'toBlock', 'cutoffHash', 'rows']) {
    assert.equal(d.swaps[k], r.ready24[k]);
    assert.equal(m[k], r.ready24[k]);
  }
}

function activation() {
  return json(join(RELEASE, 'acceptance/activation.json'));
}

export async function verifyAcceptedFamilies(head) {
  return verifySealedPackageAcceptedFamilies({
    releaseDir: RELEASE,
    activationDoc: activation(),
    currentHead: head,
  });
}

export function configFor(p, run, r, options = {}) {
  assertTaskProfile(p, r);
  const defaultResume = r.priceSource === 'continuation-handoff' ? '1' : '0';
  const resumePrices = options.resumePrices ?? defaultResume;
  assert(resumePrices === '0' || resumePrices === '1', 'invalid resumePrices');
  if (r.priceSource === 'native-fresh') assert.equal(resumePrices, '0');
  const continuationDir =
    options.continuationDir ??
    (r.priceSource === 'continuation-handoff' ? PRODUCTION_LIVE_CONTINUATION_DIR : join(run, 'continuation'));
  const baseSettings =
    r.priceSource === 'continuation-handoff'
      ? settings
      : buildSealedLiveSettings({ SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: '0' });
  const a = activation();
  assert(a.activeSelectors.length > 0 && pos(a.discoveryToBlock) && hash(a.discoveryHash));
  for (const [key, value] of Object.entries(a.familyEnv)) {
    assert(/^SEARCHER_FAMILY_[A-Z0-9_]+_ENABLED$/.test(key) && (value === '0' || value === '1'));
  }
  const strategy = options.strategy ?? 'blockscan';
  assert(STRATEGIES.includes(strategy), 'invalid strategy');
  return buildSealedLiveRunConfig({
    releaseDir: RELEASE,
    runDir: run,
    wallet: p.wallet,
    executor: p.executor,
    discoveryToBlock: a.discoveryToBlock,
    sqlInputPath: r.ready24.inputPath,
    sqlInputSha256: r.ready24.inputSha256,
    familyEnv: a.familyEnv,
    baseSettings,
    resumePrices,
    continuationDir,
    solverInputsPath: '',
    strategy,
  });
}

const parse = (line, tag) =>
  line.startsWith(tag + ' {') ? JSON.parse(line.slice(tag.length + 1)) : undefined;

export class SqlPublications {
  constructor(now, ready, pin, options = {}) {
    assert(pos(ready.rows) && pos(pin.number) && hash(pin.hash));
    const resumePrices = options.resumePrices ?? '0';
    assert(resumePrices === '0' || resumePrices === '1');
    this.firstAt = now;
    this.readyInput = ready;
    this.pin = pin;
    this.resumedMode = resumePrices === '1';
    this.handoff = options.handoff ?? null;
    this.expectedTip = options.expectedTip ?? this.handoff?.price ?? null;
    if (this.resumedMode) {
      assert(
        this.handoff &&
          this.expectedTip &&
          pos(this.expectedTip.number) &&
          hash(this.expectedTip.hash) &&
          pos(this.expectedTip.generation) &&
          digest(this.handoff.price?.identity),
        'resumed continuation mode requires verified handoff table and tip',
      );
    }
    this.transitions = new Map();
    this.quarantinedSilentEdges = new Set();
    this.pendingReorg = false;
    this.recoveryFloor = null;
  }
  checkClock(now) {
    if (!this.initialWarm) assert(now - this.firstAt < STARTUP_MS, '90-minute first-price deadline');
    else if (!this.warm) assert(now - this.lastProgressAt < IDLE_MS, 'fresh catch-up progress deadline');
    else
      assert(
        now - this.publishedAt < FORMAL_MS && now - this.lastProgressAt < IDLE_MS,
        'formal runtime/progress deadline',
      );
  }
  observe(line, now) {
    this.checkClock(now);
    if (
      parse(line, '[searcher/blockscan-startup-cache]')?.status === 'restoring' ||
      line === '[searcher/live] mode=dry-run' ||
      line.startsWith('[searcher/live] strict ready catalog loaded:') ||
      line.includes('"type":"strict_simulation_fatal"') ||
      line.includes('final_checkpoint_failed') ||
      /\brevm-sim fatal (?:source-fault|protocol-fault)\b/.test(line)
    ) {
      throw Error('unexpected restore, non-live mode or fatal runtime');
    }
    if (line === '[searcher/live] mode=live-submit') {
      assert(!this.active);
      this.active = true;
    }
    let v = parse(line, '[searcher/sql-source-index]');
    if (v) {
      assert(
        this.active &&
          v.rows === this.readyInput.rows &&
          count(v.processed) &&
          v.processed <= v.rows &&
          v.sourceBlock === this.pin.number &&
          v.identityReads === 0,
      );
      if (v.processed === v.rows) {
        if (this.indexed) assert.deepEqual(v, this.indexed, 'conflicting completed source index');
        else this.indexed = v;
      }
    }
    v = parse(line, '[searcher/sql-leg-disposition]');
    if (v && v.reason === 'gate4-untrackable-silent-state') {
      assert(
        this.indexed &&
          !this.intake &&
          v.sourceBlock === this.pin.number &&
          Array.isArray(v.sqlEdgeKeys),
      );
      for (const edgeKey of v.sqlEdgeKeys) {
        assert(typeof edgeKey === 'string' && edgeKey.length > 0);
        this.quarantinedSilentEdges.add(edgeKey);
      }
    }
    v = parse(line, '[searcher/sql-startup-intake]');
    if (v) {
      const quarantined = this.quarantinedSilentEdges.size;
      assert(
        this.indexed &&
          !this.intake &&
          v.rows === this.readyInput.rows &&
          v.sourceBlock === this.pin.number &&
          v.identityMode === 'source-lazy-on-quote' &&
          count(v.sourceBound) &&
          count(v.candidateDirections) &&
          v.sourceBound + v.candidateDirections > 0 &&
          v.sourceBound + v.candidateDirections === this.indexed.candidateDirections - quarantined &&
          count(v.unavailable) &&
          v.unavailable === this.indexed.unavailable + quarantined &&
          v.sourceBound + v.candidateDirections + v.unavailable === v.rows,
      );
      this.intake = v;
    }
    v = parse(line, '[searcher/live] SQL input dispositions:');
    if (v) {
      assert(
        this.intake &&
          !this.dispositions &&
          v.rows === this.readyInput.rows &&
          v.boundDirections === this.intake.sourceBound &&
          v.trialDirections === this.intake.candidateDirections &&
          v.unavailableDirections === this.intake.unavailable &&
          v.boundDirections + v.trialDirections + v.unavailableDirections === v.rows &&
          v.identityReads === 0 &&
          v.privateRecipes === 0 &&
          pos(v.fundingOffers),
      );
      this.dispositions = v;
    }
    if (line.startsWith('[searcher/live] strict startup coverage restored:')) {
      const m =
        /^\[searcher\/live\] strict startup coverage restored: cutoff=(\d+):(0x[a-f0-9]{64}) sources=(\d+)$/.exec(
          line,
        );
      assert(
        this.dispositions &&
          !this.coverage &&
          m &&
          +m[1] === this.pin.number &&
          m[2].toLowerCase() === this.pin.hash.toLowerCase() &&
          +m[3] > 0,
      );
      this.coverage = true;
    }
    if (line.startsWith('[searcher/live] SQL runtime catalog loaded:')) {
      const m =
        /^\[searcher\/live\] SQL runtime catalog loaded: generation=(\d+) cutoff=(\d+) catalog_hash=([a-f\d]{64}) instances=(\d+) edges=(\d+)$/.exec(
          line,
        );
      assert(
        this.coverage &&
          m &&
          !this.ready &&
          +m[1] === this.pin.number &&
          +m[2] === this.pin.number &&
          +m[4] > 0 &&
          +m[5] > 0 &&
          +m[4] === +m[5] &&
          +m[5] === this.dispositions.boundDirections + this.dispositions.trialDirections,
      );
      this.ready = true;
    }
    v = parse(line, '[searcher/sql-price-publication]');
    if (v) {
      if (this.resumedMode) {
        assert(this.ready && v.complete === true && pos(v.usable) && pos(v.sourceBlock));
      } else {
        assert(this.cold && v.complete === true && pos(v.usable) && pos(v.sourceBlock) && v.restored !== true);
      }
      this.usable = v;
    }
    v = parse(line, '[searcher/effective-mid]');
    if (v) {
      assert(this.ready);
      const minSource = this.resumedMode ? this.expectedTip.number : this.pin.number;
      this.price =
        v.complete === true &&
        pos(v.sourceBlock) &&
        v.sourceBlock >= minSource &&
        hash(v.sourceBlockHash) &&
        pos(v.generation) &&
        count(v.quoted) &&
        v.quoted <= v.directions &&
        v.referenceWethInput === REF &&
        v.cascadeAmountChanges === false
          ? v
          : null;
      if (!this.resumedMode && this.price?.sourceBlock === this.pin.number) {
        assert.equal(this.price.sourceBlockHash.toLowerCase(), this.pin.hash.toLowerCase());
      }
    }
    v = parse(line, '[searcher/live-continuation]');
    if (v) {
      if (this.resumedMode) {
        if (
          ['new-logical-round', 'disabled-cold-start', 'no-checkpoint-cold-start', 'save-failed', 'ready-reconciled'].includes(
            v.phase,
          )
        ) {
          throw Error('resumed continuation cannot fall back or fail saving: ' + v.phase);
        }
        if (v.phase === 'restored') {
          assert(
            this.ready &&
              !this.restored &&
              v.trading === false &&
              v.readyReconciled === false &&
              v.sourceBlock === this.expectedTip.number &&
              v.sourceBlockHash.toLowerCase() === this.expectedTip.hash.toLowerCase() &&
              v.identity === this.handoff.price.identity &&
              count(v.observations),
            'invalid continuation restore',
          );
          this.restored = true;
          this.initialWarm = {
            sourceBlock: v.sourceBlock,
            sourceBlockHash: v.sourceBlockHash,
            generation: this.expectedTip.generation,
          };
          this.price = this.initialWarm;
          this.through = v.sourceBlock;
          this.throughGeneration = this.expectedTip.generation;
          this.lastProgressAt = now;
        } else if (v.phase === 'revalidating-startup') {
          assert(
            this.restored &&
              this.initialWarm &&
              !this.warm &&
              v.trading === false &&
              v.sourceBlock === this.through,
            'invalid continuation startup revalidation',
          );
          this.lastProgressAt = now;
        } else if (v.phase === 'catching-up-prices') {
          assert(
            this.restored &&
              this.initialWarm &&
              !this.warm &&
              v.trading === false &&
              v.startupSimulation === false &&
              v.from === this.through &&
              pos(v.to) &&
              v.to > v.from &&
              v.to <= v.head &&
              this.price?.sourceBlock === v.to &&
              this.price.generation > this.throughGeneration,
            'invalid continuation catch-up',
          );
          this.through = v.to;
          this.throughGeneration = this.price.generation;
          this.lastProgressAt = now;
        } else if (v.phase === 'caught-up') {
          assert(
            this.restored &&
              this.initialWarm &&
              !this.warm &&
              v.sourceBlock === this.through &&
              v.head === this.through &&
              v.nextHead === 'full-production-pipeline' &&
              this.price?.sourceBlock === v.sourceBlock &&
              this.price.generation === this.throughGeneration,
            'invalid continuation completion',
          );
          this.warm = this.price;
          this.publishedAt = this.lastProgressAt = now;
        } else if (v.phase === 'hot-prices-advanced' || v.phase === 'hot-prices-ready') {
          if (this.initialWarm) this.lastProgressAt = now;
        }
      } else {
        if (['restored', 'no-checkpoint-cold-start', 'native-binding-verified', 'save-failed'].includes(v.phase)) {
          throw Error('fresh release cannot consume a prior price journal: ' + v.phase);
        }
        if (v.phase === 'new-logical-round') {
          assert(
            this.ready &&
              !this.newRound &&
              (v.previousCheckpointArchived === null || typeof v.previousCheckpointArchived === 'string'),
          );
          this.newRound = true;
        } else if (v.phase === 'disabled-cold-start') {
          assert(this.newRound && !this.cold && digest(v.identity));
          this.cold = true;
        } else if (v.phase === 'catching-up-prices') {
          assert(
            this.cold &&
              this.initialWarm &&
              !this.warm &&
              v.trading === false &&
              v.startupSimulation === false &&
              v.from === this.through &&
              pos(v.to) &&
              v.to > v.from &&
              v.to <= v.head &&
              this.price?.sourceBlock === v.to &&
              this.price.generation > this.throughGeneration,
          );
          this.through = v.to;
          this.throughGeneration = this.price.generation;
          this.lastProgressAt = now;
        } else if (v.phase === 'caught-up') {
          assert(
            this.cold &&
              this.initialWarm &&
              !this.warm &&
              v.sourceBlock === this.through &&
              v.head === this.through &&
              v.nextHead === 'full-production-pipeline' &&
              this.price?.sourceBlock === v.sourceBlock &&
              this.price.generation === this.throughGeneration,
          );
          this.warm = this.price;
          this.publishedAt = this.lastProgressAt = now;
        }
      }
    }
    v = parse(line, '[searcher/blockscan-activity-anchor-retired]');
    if (v) {
      if (!this.initialWarm) throw Error('source anchor retired before warm');
      assert(
        pos(v.previousSourceBlock) &&
          pos(v.sourceBlock) &&
          v.sourceBlock > v.previousSourceBlock &&
          hash(v.previousSourceHash) &&
          hash(v.canonicalSourceHash) &&
          v.previousSourceHash.toLowerCase() !== v.canonicalSourceHash.toLowerCase() &&
          v.trading === false &&
          v.recovery === 'two-branch-incremental',
        'invalid retired activity anchor',
      );
      this.pendingReorg = true;
      for (const n of this.transitions.keys()) if (n >= v.previousSourceBlock) this.transitions.delete(n);
      this.lastProgressAt = now;
      return null;
    }
    v = parse(line, '[searcher/blockscan-reorg-recovery-pending]');
    if (v) {
      if (!this.initialWarm) throw Error('reorg recovery pending before warm');
      assert(
        pos(v.sourceBlock) && v.fullWarmup === false && v.trading === false && typeof v.reason === 'string',
        'invalid pending reorg',
      );
      this.pendingReorg = true;
      this.lastProgressAt = now;
      return null;
    }
    v = parse(line, '[searcher/blockscan-reorg-recovered]');
    if (v) {
      assert(
        this.pendingReorg &&
          pos(v.previousSourceBlock) &&
          pos(v.sourceBlock) &&
          v.sourceBlock > v.previousSourceBlock &&
          pos(v.ancestor) &&
          v.ancestor <= v.previousSourceBlock &&
          v.oldDepth === v.previousSourceBlock - v.ancestor &&
          count(v.touchedStateKeys) &&
          v.fullWarmup === false &&
          v.trading === false &&
          this.matches(v.sourceBlock),
        'invalid reorg recovery proof',
      );
      for (const n of this.transitions.keys()) if (n > v.ancestor) this.transitions.delete(n);
      this.pendingReorg = false;
      this.recoveryFloor = v.sourceBlock;
      if (this.resumedMode && !this.warm) {
        this.through = v.sourceBlock;
        this.throughGeneration = this.price.generation;
      }
      if (this.initialWarm) this.lastProgressAt = now;
      return null;
    }
    v = parse(line, '[searcher/blockscan-nminus1-state]');
    if (
      v?.warm === true &&
      this.matches(v.sourceBlock, v.sourceBlockHash, v.generation) &&
      ['complete', 'degraded'].includes(v.status) &&
      pos(v.priced) &&
      v.priced <= v.expected
    ) {
      assert(
        this.cold && !this.initialWarm && !this.warm && this.usable?.sourceBlock === v.sourceBlock && pos(this.price.quoted),
      );
      this.initialWarm = this.price;
      this.through = this.price.sourceBlock;
      this.throughGeneration = this.price.generation;
      this.lastProgressAt = now;
    }
    v = parse(line, '[searcher/blockscan-activity-range]');
    if (v) {
      assert(pos(v.sourceBlock) && count(v.transitions));
      this.transitions.set(
        v.sourceBlock,
        v.aborted === false && v.transitions === 1 && v.previousSourceBlock === v.sourceBlock - 1,
      );
      if (this.transitions.size > 64) this.transitions.delete(this.transitions.keys().next().value);
    }
    v = parse(line, '[searcher/rpc-throttle-observation]');
    if (v) assert(['observe', 'recovered'].includes(v.action), 'terminal RPC throttle');
    v = parse(line, '[searcher/blockscan-family]');
    if (v?.type !== 'block_scan_timing') return null;
    assert(typeof v.startup_warm === 'boolean' && pos(v.source_block));
    if (v.startup_warm || this.pendingReorg) return null;
    if (this.recoveryFloor !== null && v.source_block <= this.recoveryFloor) return null;
    if (v.decision === 'reorg_recovery_prices_only' && v.stages?.state?.status === 'ran' && this.initialWarm) {
      this.lastProgressAt = now;
      return this.armed ? { source: v.source_block } : null;
    }
    if (this.armed) {
      if (
        ['ran', 'degraded'].includes(v.outcome) &&
        v.stages?.state?.status === 'ran' &&
        v.source_block > this.progressAtSource
      ) {
        this.progressAtSource = v.source_block;
        this.lastProgressAt = now;
      }
      return { source: v.source_block };
    }
    if (
      !this.active ||
      !this.warm ||
      v.source_block <= this.warm.sourceBlock ||
      !this.transitions.get(v.source_block) ||
      v.stages?.state?.status !== 'ran' ||
      !['ran', 'degraded'].includes(v.outcome) ||
      !this.matches(v.source_block, v.exact_source_block_hash) ||
      this.price.generation <= this.warm.generation
    ) {
      return null;
    }
    this.armed = true;
    this.progressAtSource = v.source_block;
    this.lastProgressAt = now;
    return { source: v.source_block, activate: true };
  }
  matches(n, h, g) {
    return (
      !!this.price &&
      this.price.sourceBlock === n &&
      (h === undefined || this.price.sourceBlockHash.toLowerCase() === h.toLowerCase()) &&
      (g === undefined || this.price.generation === g)
    );
  }
}
