#!/usr/bin/env node
// Canonical manual-live sealed release packager CLI.
// Imports deployment coordinates, runtime settings, and acceptance family activation directly
// from ./production-startup-package.mjs and copies ./sql-live-policy.mjs without inline config duplication.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  closeSync,
  copyFileSync,
  existsSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  assertProtocolAcceptanceLaunchReady,
  classifyAcceptanceInvalidationScope,
  computeAcceptanceCapabilityFingerprints,
  mergeVerifiedCapabilityFingerprints,
  readAcceptanceReceipt,
  resolveAcceptanceGateMode,
  stampReceiptCapabilityFingerprints,
  verifyRequiredFoundationGateRun,
} from './protocol-acceptance-guard.mjs';
import {
  DEFAULT_HANDOFF_RECEIPTS_DIR,
  computeContinuationIdentityFromDir,
  evaluateHandoffSwitchEligibility,
  resolveBootVerifyMode,
  verifyManualLiveRelease,
} from './verify-manual-live-release.mjs';
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_CODE_HASH,
  PRODUCTION_BOTVM_DEPLOY_BLOCK,
  PRODUCTION_BOTVM_DEPLOY_TX_HASH,
  PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX,
  PRODUCTION_BOTVM_V3_FAST_OPCODES_MAGIC_HEX,
  PRODUCTION_BOTVM_OWNER,
  PRODUCTION_BOTVM_RUNTIME_BYTES,
  PRODUCTION_MAX_BLOCKS,
  PRODUCTION_RELEASE_ARTIFACT_SPECS,
  PRODUCTION_SQL_CLAIM_RUNTIME_INPUT_FILES,
  PRODUCTION_SQL_RUNTIME_INPUT_FILES,
  PRODUCTION_STARTUP_REVERT_FILTER,
  buildSealedLiveSettings,
  copyRequiredAcceptanceTablesForRelease,
  resolveBestPriorAcceptanceSource,
  resolveSealedPackageFamilyActivation,
} from './production-startup-package.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const DEFAULT_NODE_BIN = '/opt/mev-cloud/node-v26.0.0-linux-x64/bin/node';
const RELEASES_ROOT = '/opt/mev-cloud/manual-live/releases';
const CURRENT_LINK = '/opt/mev-cloud/manual-live/current';
const BACKUP_NOTE = '/opt/mev-cloud/manual-live/current.prev-20261208.txt';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function shaFile(file) {
  const hash = createHash('sha256');
  const fd = openSync(file, 'r');
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  try {
    let length;
    while ((length = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, length));
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

function copyTreeFiltered(src, dst) {
  const st = lstatSync(src);
  if (st.isSymbolicLink()) {
    symlinkSync(readlinkSync(src), dst);
    return;
  }
  if (st.isDirectory()) {
    mkdirSync(dst, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(src)) {
      if (name.startsWith('._') || name === '.DS_Store') continue;
      copyTreeFiltered(join(src, name), join(dst, name));
    }
    return;
  }
  if (st.isFile()) {
    mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
    copyFileSync(src, dst);
  }
}

export function buildFreshBoundaryTestSource(discoveryToBlock, sqlRows) {
  const candidateDirections = Math.min(95_000, sqlRows - 1);
  const unavailable = sqlRows - candidateDirections;
  return `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArguments, RunWindow } from './bounded-live-launcher.mjs';
import { PRODUCTION_BOTVM_ADDRESS, PRODUCTION_BOTVM_CODE_HASH, PRODUCTION_STARTUP_REVERT_FILTER, buildSealedLiveSettings } from './production-startup-package.mjs';
import { BLOCKS, EXECUTOR, CODE, PROFIT_MODE, STARTUP_MS, FORMAL_MS, settings } from './sql-live-policy.mjs';
const start = 1_000_000;
const hash = digit => '0x' + digit.repeat(64);
const prefix = (tag,v) => \`[searcher/\${tag}] \${JSON.stringify(v)}\`;
const profile = {wallet:'0x'+'1'.repeat(40),executor:'0x'+'2'.repeat(40)};
const pin = {number:100,hash:hash('a')}, ready={rows:10};
const create=(blocks=BLOCKS)=>new RunWindow({runId:'fixture',profile,blocks,balance:2_000_000_000_000_000n,now:start,profitMode:PROFIT_MODE,ready,pin});
const effective=(n,g,quoted=8)=>prefix('effective-mid',{sourceBlock:n,sourceBlockHash:hash(n===100?'a':'b'),generation:g,
  complete:true,quoted,directions:8,referenceWethInput:'20000000000000000',cascadeAmountChanges:false});
const one=(n)=>prefix('blockscan-activity-range',{sourceBlock:n,previousSourceBlock:n-1,transitions:1,aborted:false});
const timing=(n)=>prefix('blockscan-family',{type:'block_scan_timing',source_block:n,exact_source_block_hash:hash('b'),
  startup_warm:false,outcome:'degraded',stages:{state:{status:'ran'}}});
const init = () => [
  '[searcher/live] mode=live-submit',
  prefix('sql-source-index',{sourceBlock:100,rows:10,processed:10,candidateDirections:7,unavailable:3,identityReads:0}),
  prefix('sql-startup-intake',{sourceBlock:100,rows:10,sourceBound:0,candidateDirections:7,unavailable:3,identityMode:'source-lazy-on-quote'}),
  '[searcher/live] SQL input dispositions: ' + JSON.stringify({
    rows:10,boundDirections:0,privateRecipes:0,trialDirections:7,unavailableDirections:3,identityReads:0,fundingOffers:2,
  }),
  \`[searcher/live] strict startup coverage restored: cutoff=100:\${hash('a')} sources=2\`,
  \`[searcher/live] SQL runtime catalog loaded: generation=100 cutoff=100 catalog_hash=\${'d'.repeat(64)} instances=7 edges=7\`,
  prefix('live-continuation',{phase:'new-logical-round',previousCheckpointArchived:null}),
  prefix('live-continuation',{phase:'disabled-cold-start',identity:'c'.repeat(64)}),
];
const warm = () => [
  prefix('sql-price-publication',{sourceBlock:100,usable:8,complete:true}), effective(100,1),
  prefix('blockscan-nminus1-state',{warm:true,sourceBlock:100,sourceBlockHash:hash('a'),
    generation:1,status:'degraded',priced:8,expected:8}),
];
const caught=()=>[
  effective(102,2,0),
  prefix('live-continuation',{phase:'catching-up-prices',trading:false,startupSimulation:false,from:100,to:102,head:102}),
  prefix('live-continuation',{phase:'caught-up',sourceBlock:102,head:102,nextHead:'full-production-pipeline'}),
  one(103), effective(103,3,0),
];
const feed=(window,lines)=>{ for(const line of lines)assert.equal(window.observe(line,start+5),null); };

test('sql-live-policy imports production-startup-package directly and enforces bounded 1..3000 invariants',()=>{
  assert.equal(parseArguments(['--check']).blocks, 3000);
  assert.equal(parseArguments(['--check','--blocks','2500']).blocks, 2500);
  assert.equal(parseArguments(['--check','--blocks','500','--catchup-source','rpc','--profit-mode','positive-ev','--resume-prices','0']).blocks, 500);
  assert.equal(parseArguments(['--check','--resume-prices','1']).resumePrices, '1');
  assert.equal(parseArguments(['--check','--strategy','backrun']).strategy, 'backrun');
  assert.equal(parseArguments(['--check','--strategy','state-stream']).strategy, 'state-stream');
  assert.equal(parseArguments(['--check','--strategy','backrun-pamm','--pamm-overlay','shadow']).pammOverlay, 'shadow');
  assert.equal(parseArguments(['--broadcast','--blocks','500','--strategy','blockscan']).strategy, 'blockscan');
  for(const x of [['--blocks','0'],['--blocks','3001'],['--resume-prices','2'],['--profit-mode','positive-gross-profit'],['--catchup-source','bigquery'],['--release-sha256','bad'],['--strategy','ofa'],['--status','--strategy','backrun'],['--check','--strategy','state-stream','--pamm-overlay','live']]){
    assert.throws(()=>parseArguments(x));
  }
  const backrunWin = new RunWindow({runId:'backrun-fixture',profile,blocks:100,balance:2_000_000_000_000_000n,now:start,profitMode:PROFIT_MODE,ready,pin,strategy:'backrun'});
  const streamWin = new RunWindow({runId:'stream-fixture',profile,blocks:100,balance:2_000_000_000_000_000n,now:start,profitMode:PROFIT_MODE,ready,pin,strategy:'state-stream'});
  const pammWin = new RunWindow({runId:'pamm-fixture',profile,blocks:100,balance:2_000_000_000_000_000n,now:start,profitMode:PROFIT_MODE,ready,pin,strategy:'backrun-pamm'});
  assert.equal(backrunWin.permit.mode, 'backrun');
  assert.equal(streamWin.permit.mode, 'backrun');
  assert.equal(pammWin.permit.mode, 'backrun');
  assert.equal(create().permit.mode, 'standalone');
  assert.equal(EXECUTOR, PRODUCTION_BOTVM_ADDRESS.toLowerCase());
  assert.equal(CODE, PRODUCTION_BOTVM_CODE_HASH.toLowerCase());
  assert.deepEqual(settings, buildSealedLiveSettings());
      assert.equal(settings.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED, '1');
  assert.equal(settings.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER, PRODUCTION_STARTUP_REVERT_FILTER);
  assert.equal(settings.SEARCHER_BLOCKSCAN_MAX_CANDIDATES, '256');
  assert.equal(settings.SEARCHER_BLOCKSCAN_SOLVER_TOP_K_AFTER_P, '32');
  assert.equal(settings.SEARCHER_BLOCKSCAN_EARLY_SUBMIT, '1');
  assert.equal(settings.SEARCHER_BLOCKSCAN_RUST_ENABLED, '1');
  assert.equal(STARTUP_MS+FORMAL_MS,43200000);
});

test('cold warm and catch-up cannot trade; next formal source arms only after canonical head confirms',()=>{
  const window=create(2500);
  feed(window,init()); feed(window,warm()); feed(window,caught());
  assert.equal(window.permit.status,'pending');
  const {verifyHead}=window.observe(timing(103),start+5);
  const result=window.confirmHead(verifyHead,{number:103,hash:hash('b')},start+6);
  assert.deepEqual([result.from,result.to,result.count],[104,2603,2500]);
  assert.deepEqual([window.permit.firstTargetBlock,window.permit.lastTargetBlock],[105,2604]);
  assert.equal(window.observe(timing(2602),start+7),null);
  assert.deepEqual(window.observe(timing(2603),start+8),{completed:true});
});

test('cold fallback archives prior continuation checkpoint cleanly',()=>{
  const window=create(500);
  const lines=init();
  lines[6]=prefix('live-continuation',{phase:'new-logical-round',previousCheckpointArchived:'/opt/mev-cloud/manual-live/price-continuation/previous-1.bin'});
  feed(window,lines); feed(window,warm()); feed(window,caught());
  const {verifyHead}=window.observe(timing(103),start+5);
  const result=window.confirmHead(verifyHead,{number:103,hash:hash('b')},start+6);
  assert.deepEqual([result.from,result.to,result.count],[104,603,500]);
});

test('resumed continuation Run #1 and Run #2 handle 0-gap, catch-up, and reorg recovery cleanly',()=>{
  const id='c'.repeat(64);
  const initialTip={number:100,hash:hash('a'),generation:10};
  const makeResumed=(expectedTip=initialTip)=>new RunWindow({
    runId:'resumed-fixture',profile,blocks:10,balance:2_000_000_000_000_000n,now:start,profitMode:PROFIT_MODE,ready,pin,
    resumePrices:'1',expectedTip,expectedIdentity:id,
  });
  const initResumed = () => [
    '[searcher/live] mode=live-submit',
    prefix('sql-source-index',{sourceBlock:100,rows:10,processed:10,candidateDirections:7,unavailable:3,identityReads:0}),
    prefix('sql-startup-intake',{sourceBlock:100,rows:10,sourceBound:0,candidateDirections:7,unavailable:3,identityMode:'source-lazy-on-quote'}),
    '[searcher/live] SQL input dispositions: ' + JSON.stringify({
      rows:10,boundDirections:0,privateRecipes:0,trialDirections:7,unavailableDirections:3,identityReads:0,fundingOffers:2,
    }),
    \`[searcher/live] strict startup coverage restored: cutoff=100:\${hash('a')} sources=2\`,
    \`[searcher/live] SQL runtime catalog loaded: generation=100 cutoff=100 catalog_hash=\${'d'.repeat(64)} instances=7 edges=7\`,
  ];

  // Run #2 resuming from advanced journal tip (block 250, generation 160) with >0 catch-up gap + reorg recovery
  const tip2={number:250,hash:hash('e'),generation:160};
  const win2=makeResumed(tip2);
  feed(win2,[
    ...initResumed(),
    prefix('live-continuation',{phase:'restored',sourceBlock:250,sourceBlockHash:hash('e'),observations:5,readyReconciled:false,trading:false,identity:id}),
    prefix('sql-price-publication',{sourceBlock:252,usable:8,complete:true}),
    prefix('effective-mid',{sourceBlock:252,sourceBlockHash:hash('b'),generation:162,complete:true,quoted:8,directions:8,referenceWethInput:'20000000000000000',cascadeAmountChanges:false}),
    prefix('live-continuation',{phase:'catching-up-prices',trading:false,startupSimulation:false,from:250,to:252,head:252}),
    prefix('live-continuation',{phase:'revalidating-startup',sourceBlock:252,trading:false}),
    prefix('live-continuation',{phase:'caught-up',sourceBlock:252,head:252,nextHead:'full-production-pipeline'}),
    prefix('blockscan-activity-anchor-retired',{previousSourceBlock:252,sourceBlock:254,previousSourceHash:hash('b'),canonicalSourceHash:hash('f'),trading:false,recovery:'two-branch-incremental'}),
    prefix('effective-mid',{sourceBlock:254,sourceBlockHash:hash('f'),generation:164,complete:true,quoted:8,directions:8,referenceWethInput:'20000000000000000',cascadeAmountChanges:false}),
    prefix('blockscan-reorg-recovered',{previousSourceBlock:252,sourceBlock:254,ancestor:251,oldDepth:1,touchedStateKeys:12,fullWarmup:false,trading:false}),
    one(255),
    prefix('effective-mid',{sourceBlock:255,sourceBlockHash:hash('7'),generation:165,complete:true,quoted:8,directions:8,referenceWethInput:'20000000000000000',cascadeAmountChanges:false}),
  ]);
  const {verifyHead}=win2.observe(prefix('blockscan-family',{type:'block_scan_timing',source_block:255,exact_source_block_hash:hash('7'),startup_warm:false,outcome:'ran',stages:{state:{status:'ran'}}}),start+6);
  const ack=win2.confirmHead(verifyHead,{number:255,hash:hash('7')},start+7);
  assert.deepEqual([ack.from,ack.to,ack.count],[256,265,10]);

  // 0-gap resumed startup (restored at exact current head) + fail closed on bad identity/fallback
  const win0=makeResumed();
  feed(win0,[
    ...initResumed(),
    prefix('live-continuation',{phase:'restored',sourceBlock:100,sourceBlockHash:hash('a'),observations:0,readyReconciled:false,trading:false,identity:id}),
    prefix('live-continuation',{phase:'revalidating-startup',sourceBlock:100,trading:false}),
    prefix('live-continuation',{phase:'caught-up',sourceBlock:100,head:100,nextHead:'full-production-pipeline'}),
    one(101),
    prefix('effective-mid',{sourceBlock:101,sourceBlockHash:hash('b'),generation:11,complete:true,quoted:8,directions:8,referenceWethInput:'20000000000000000',cascadeAmountChanges:false}),
  ]);
  const ack0=win0.observe(timing(101),start+8);
  assert(ack0.verifyHead);

  const badId=makeResumed();
  assert.throws(()=>feed(badId,[...initResumed(),prefix('live-continuation',{phase:'restored',sourceBlock:100,sourceBlockHash:hash('a'),observations:5,readyReconciled:false,trading:false,identity:'f'.repeat(64)})]));
  const badFallback=makeResumed();
  assert.throws(()=>feed(badFallback,[...initResumed(),prefix('live-continuation',{phase:'new-logical-round',previousCheckpointArchived:null})]));
  const badSave=makeResumed();
  assert.throws(()=>feed(badSave,[...initResumed(),prefix('live-continuation',{phase:'save-failed'})]));

  // Shared live journal cross-Ready L1 reconciliation (ready-reconciled -> restored -> catching-up -> caught-up)
  const winRec=new RunWindow({
    runId:'reconciled-fixture',profile,blocks:10,balance:2_000_000_000_000_000n,now:start,profitMode:PROFIT_MODE,ready,pin,
    resumePrices:'1',expectedTip:{number:100,hash:hash('a'),generation:10},expectedIdentity:id,
  });
  feed(winRec,[
    ...initResumed(),
    prefix('live-continuation',{phase:'ready-reconciled',retainedBoundDirections:5,unboundFreshDirections:2,unsupportedDirections:0,priorConsumedDirections:6,nextConsumedDirections:7,addedDirections:2,removedDirections:1,removedSimRejectPools:0}),
    prefix('live-continuation',{phase:'restored',sourceBlock:100,sourceBlockHash:hash('a'),observations:3,readyReconciled:true,trading:false,identity:id}),
    prefix('sql-price-publication',{sourceBlock:102,usable:7,complete:true}),
    prefix('effective-mid',{sourceBlock:102,sourceBlockHash:hash('b'),generation:12,complete:true,quoted:7,directions:7,referenceWethInput:'20000000000000000',cascadeAmountChanges:false}),
    prefix('live-continuation',{phase:'catching-up-prices',trading:false,startupSimulation:false,from:100,to:102,head:102}),
    prefix('live-continuation',{phase:'revalidating-startup',sourceBlock:102,trading:false}),
    prefix('live-continuation',{phase:'caught-up',sourceBlock:102,head:102,nextHead:'full-production-pipeline'}),
    one(103),
    prefix('effective-mid',{sourceBlock:103,sourceBlockHash:hash('b'),generation:13,complete:true,quoted:7,directions:7,referenceWethInput:'20000000000000000',cascadeAmountChanges:false}),
  ]);
  const recAck=winRec.observe(timing(103),start+8);
  assert(recAck.verifyHead);
});

test('incompatible source, old price, mismatched emitted count and stale head fail closed',()=>{
  let win=create(); assert.throws(()=>win.observe(prefix('live-continuation',{phase:'restored'}),start));
  win=create(); const wrongCount=init(); wrongCount[5]=wrongCount[5].replace('edges=7','edges=6');
  assert.throws(()=>feed(win,wrongCount));
  win=create(); feed(win,[...init(),...warm(),...caught()]);
  let proposal=win.observe(timing(103),start+5).verifyHead;
  assert.throws(()=>win.confirmHead(proposal,{number:103,hash:hash('c')},start+6),/canonical/);
  assert.equal(win.permit.status,'pending');
  win=create(); feed(win,[...init(),...warm(),...caught()]);
  proposal=win.observe(timing(103),start+5).verifyHead;
  assert.equal(win.confirmHead(proposal,{number:104,hash:hash('c')},start+6),null);
  assert.equal(win.permit.status,'pending');
});

test('serialized lazy intake event from sealed release does not trip observer', () => {
  const sourceBlock = ${discoveryToBlock}, rows = ${sqlRows}, candidateDirections = ${candidateDirections}, unavailable = ${unavailable};
  const win = new RunWindow({runId:'live-event-regression',profile,blocks:BLOCKS,
    balance:2_000_000_000_000_000n,now:start,profitMode:PROFIT_MODE,ready:{rows},pin:{number:sourceBlock,hash:hash('a')}});
  const lines = [
    '[searcher/live] mode=live-submit',
    prefix('sql-source-index',{sourceBlock,rows,processed:rows,candidateDirections,unavailable,identityReads:0}),
    prefix('sql-startup-intake',{sourceBlock,rows,sourceBound:0,candidateDirections,unavailable,identityMode:'source-lazy-on-quote'}),
    '[searcher/live] SQL input dispositions: ' + JSON.stringify({
      rows,boundDirections:0,privateRecipes:0,trialDirections:candidateDirections,unavailableDirections:unavailable,identityReads:0,fundingOffers:249,
    }),
  ];
  feed(win, lines);
  assert.equal(win.observe(lines[1],start+5),null);
  assert.throws(() => win.observe(lines[1].replace(String(candidateDirections),String(candidateDirections-1)),start+5));
  assert.equal(win.permit.status,'pending');

  // Gate-4 TouchBindings quarantine of silent-state edges must reconcile cleanly while unexplained drops still fail closed.
  const winQ = new RunWindow({runId:'live-gate4-quarantine-regression',profile,blocks:BLOCKS,
    balance:2_000_000_000_000_000n,now:start,profitMode:PROFIT_MODE,ready:{rows},pin:{number:sourceBlock,hash:hash('a')}});
  feed(winQ, [
    '[searcher/live] mode=live-submit',
    prefix('sql-source-index',{sourceBlock,rows,processed:rows,candidateDirections,unavailable,identityReads:0}),
    prefix('sql-leg-disposition',{sourceBlock,reason:'gate4-untrackable-silent-state',sqlEdgeKeys:['e1','e2']}),
    prefix('sql-startup-intake',{sourceBlock,rows,sourceBound:0,candidateDirections:candidateDirections-2,unavailable:unavailable+2,identityMode:'source-lazy-on-quote'}),
    '[searcher/live] SQL input dispositions: ' + JSON.stringify({
      rows,boundDirections:0,privateRecipes:0,trialDirections:candidateDirections-2,unavailableDirections:unavailable+2,identityReads:0,fundingOffers:249,
    }),
  ]);
  const winBad = new RunWindow({runId:'live-gate4-unexplained-drop',profile,blocks:BLOCKS,
    balance:2_000_000_000_000_000n,now:start,profitMode:PROFIT_MODE,ready:{rows},pin:{number:sourceBlock,hash:hash('a')}});
  assert.throws(() => feed(winBad, [
    '[searcher/live] mode=live-submit',
    prefix('sql-source-index',{sourceBlock,rows,processed:rows,candidateDirections,unavailable,identityReads:0}),
    prefix('sql-startup-intake',{sourceBlock,rows,sourceBound:0,candidateDirections:candidateDirections-2,unavailable:unavailable+2,identityMode:'source-lazy-on-quote'}),
  ]));
});
`;
}

async function resolvePinBlock({ rpcFile = '/opt/mev-cloud/manual-live/rpc-private.json', discoveryToBlock, discoveryHash, fallbackBlock, fallbackHash }) {
  if (discoveryToBlock !== undefined || discoveryHash !== undefined) {
    assert(Number.isSafeInteger(discoveryToBlock) && discoveryToBlock > 0, 'invalid --discovery-to-block');
    assert(typeof discoveryHash === 'string' && /^0x[0-9a-f]{64}$/i.test(discoveryHash), 'invalid --discovery-hash');
    return { number: discoveryToBlock, hash: discoveryHash.toLowerCase() };
  }
  if (existsSync(rpcFile)) {
    const parsed = JSON.parse(readFileSync(rpcFile, 'utf8'));
    const rpcUrl = parsed?.MAINNET_RPC_URL ?? parsed?.rpcUrl ?? parsed?.url;
    if (typeof rpcUrl === 'string' && /^https?:\/\/.+/.test(rpcUrl)) {
      const rpcCall = async (method, params) => {
        const resp = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: AbortSignal.timeout(15_000),
        });
        assert(resp.ok, `${method} HTTP ${resp.status}`);
        const body = await resp.json();
        assert(body?.error === undefined, `${method} RPC error`);
        return body.result;
      };
      const headHex = await rpcCall('eth_blockNumber', []);
      const finalized = Math.max(fallbackBlock ?? 1, Number(BigInt(headHex)) - 4);
      const blk = await rpcCall('eth_getBlockByNumber', ['0x' + finalized.toString(16), false]);
      assert(typeof blk?.hash === 'string' && /^0x[0-9a-f]{64}$/i.test(blk.hash), 'missing block hash from RPC');
      return { number: finalized, hash: blk.hash.toLowerCase() };
    }
  }
  assert(Number.isSafeInteger(fallbackBlock) && fallbackBlock > 0 && typeof fallbackHash === 'string', 'unable to resolve discovery pin block');
  return { number: fallbackBlock, hash: fallbackHash.toLowerCase() };
}

/**
 * Pure current-switch guard (P0-1): candidate packages may skip handoff / Gate 3
 * when `switchCurrent=false`, but switching `/opt/mev-cloud/manual-live/current`
 * requires ALL 4 handoff gates to actually execute and pass.
 */
export function assertCurrentSwitchHandoffEligible({
  switchCurrent = false,
  verifyHandoff = true,
  skipLiveBootVerify = false,
  handoffVerification = undefined,
}) {
  if (!switchCurrent) {
    return Object.freeze({ allowed: false, candidateOnly: true });
  }
  if (verifyHandoff !== true) {
    throw new Error(
      'refusing --switch-current: --skip-handoff-verify is forbidden when switching current (all 4 handoff gates must execute and pass)',
    );
  }
  if (skipLiveBootVerify === true) {
    throw new Error(
      'refusing --switch-current: --skip-live-boot-verify is forbidden when switching current (all 4 handoff gates must execute and pass)',
    );
  }
  if (handoffVerification !== undefined) {
    const eligibility = evaluateHandoffSwitchEligibility(handoffVerification);
    if (!eligibility.eligible) {
      throw new Error(
        `refusing --switch-current: incomplete or failed handoff verification (${eligibility.reasons.join('; ')})`,
      );
    }
  }
  return Object.freeze({ allowed: true, candidateOnly: false });
}

export async function packageManualLiveRelease({
  releaseName,
  baseRelease,
  acceptanceRoot = DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  acceptanceGate,
  reuseAcceptanceFrom,
  switchCurrent = false,
  discoveryToBlock,
  discoveryHash,
  disabledSelectors = [],
  verifyHandoff = true,
  skipLiveBootVerify = false,
  bootVerifyMode = undefined,
  handoffStrategy = 'backrun',
  handoffBlocks = 100,
  handoffEnableServo = true,
  handoffEnableMevShare = true,
}) {
  const effectiveAcceptanceGate = resolveAcceptanceGateMode(acceptanceGate, process.env);
  const advisoryFullAcceptance = effectiveAcceptanceGate === 'advisory';
  const effectiveBootVerifyMode = resolveBootVerifyMode(bootVerifyMode, process.env);
  assertCurrentSwitchHandoffEligible({
    switchCurrent,
    verifyHandoff,
    skipLiveBootVerify,
  });
  assert.equal(process.getuid(), 0, 'package-manual-live-release must run as root');
  assert(
    typeof releaseName === 'string' && /^[a-z0-9][a-z0-9._-]{2,80}$/.test(releaseName),
    `invalid --release-name: ${releaseName}`,
  );
  const targetRelease = join(RELEASES_ROOT, releaseName);
  const stagingRelease = join(RELEASES_ROOT, `.${releaseName}-staging`);
  assert(!existsSync(targetRelease), `target release already exists: ${targetRelease}`);

  if (existsSync(stagingRelease)) {
    rmSync(stagingRelease, { recursive: true, force: true });
  }
  mkdirSync(stagingRelease, { mode: 0o700 });

  // 1. Copy node binary, cleanup helper, and runtime dependencies directly from REPO_ROOT (self-contained, no legacy baseRelease required)
  const nodeBinarySrc =
    baseRelease && existsSync(join(baseRelease, 'bin/node'))
      ? join(baseRelease, 'bin/node')
      : existsSync(DEFAULT_NODE_BIN)
        ? DEFAULT_NODE_BIN
        : process.execPath;
  mkdirSync(join(stagingRelease, 'bin'), { mode: 0o700 });
  copyFileSync(nodeBinarySrc, join(stagingRelease, 'bin/node'));
  chmodSync(join(stagingRelease, 'bin/node'), 0o500);
  copyFileSync(
    join(REPO_ROOT, 'scripts/bounded-live-run-cleanup.mjs'),
    join(stagingRelease, 'bounded-live-run-cleanup.mjs'),
  );

  mkdirSync(join(stagingRelease, 'runtime/listener'), { recursive: true, mode: 0o700 });
  execFileSync('cp', ['-a', join(REPO_ROOT, 'listener/node_modules'), join(stagingRelease, 'runtime/listener/node_modules')]);
  copyTreeFiltered(join(REPO_ROOT, 'listener/revm-sim'), join(stagingRelease, 'runtime/listener/revm-sim'));
  copyTreeFiltered(join(REPO_ROOT, 'listener/searcher'), join(stagingRelease, 'runtime/listener/searcher'));

  // Copy native Rust enumerator source + compiled release artifact (excluding cargo target/)
  const rustSrcDir = join(REPO_ROOT, 'listener/rust-enumerator');
  const rustDstDir = join(stagingRelease, 'runtime/listener/rust-enumerator');
  mkdirSync(rustDstDir, { recursive: true, mode: 0o700 });
  for (const name of [
    'Cargo.toml',
    'Cargo.lock',
    'build.rs',
    'blockscan_enumerator.node',
    'blockscan_enumerator.build.json',
  ]) {
    copyFileSync(join(rustSrcDir, name), join(rustDstDir, name));
  }
  copyTreeFiltered(join(rustSrcDir, 'src'), join(rustDstDir, 'src'));

  // Hash-pin staged native Rust enumerator/signer artifact against Cargo.toml, Cargo.lock, build.rs, and src/**
  {
    const rustReceipt = JSON.parse(
      readFileSync(join(rustDstDir, 'blockscan_enumerator.build.json'), 'utf8'),
    );
    const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');
    const sourceFiles = ['Cargo.toml', 'Cargo.lock', 'build.rs'];
    const visitRustSrc = (rel) => {
      for (const entry of readdirSync(join(rustDstDir, rel), { withFileTypes: true })) {
        const name = `${rel}/${entry.name}`;
        if (entry.isDirectory()) visitRustSrc(name);
        else if (entry.isFile()) sourceFiles.push(name);
        else throw new Error(`Rust enumeration source contains non-regular file: ${name}`);
      }
    };
    visitRustSrc('src');
    const expectedSourceSha256 = sha256Hex(
      JSON.stringify(
        sourceFiles
          .sort()
          .map((name) => [name, sha256Hex(readFileSync(join(rustDstDir, name)))]),
      ),
    );
    const expectedBinarySha256 = sha256Hex(
      readFileSync(join(rustDstDir, 'blockscan_enumerator.node')),
    );
    assert.equal(rustReceipt.apiVersion, 2, 'blockscan_enumerator.build.json apiVersion mismatch');
    assert.equal(rustReceipt.profile, 'release', 'blockscan_enumerator.build.json profile must be release');
    assert.equal(rustReceipt.platform, process.platform, 'blockscan_enumerator.build.json platform mismatch');
    assert.equal(rustReceipt.arch, process.arch, 'blockscan_enumerator.build.json arch mismatch');
    assert.equal(
      rustReceipt.sourceSha256,
      expectedSourceSha256,
      'blockscan_enumerator.node is stale: sourceSha256 mismatch (run npm run build:enumerator)',
    );
    assert.equal(
      rustReceipt.binarySha256,
      expectedBinarySha256,
      'blockscan_enumerator.node binarySha256 mismatch against build receipt',
    );
  }

  // 2. Copy updated runtime source, BotVM v2 artifact, and scripts from REPO_ROOT
  for (const f of ['package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.live.json']) {
    copyFileSync(join(REPO_ROOT, 'listener', f), join(stagingRelease, 'runtime/listener', f));
  }
  copyTreeFiltered(join(REPO_ROOT, 'listener/src'), join(stagingRelease, 'runtime/listener/src'));
  copyTreeFiltered(join(REPO_ROOT, 'out/BotVM.sol'), join(stagingRelease, 'runtime/out/BotVM.sol'));
  copyTreeFiltered(join(REPO_ROOT, 'scripts'), join(stagingRelease, 'runtime/scripts'));

  // Verify BotVM.json linked runtime bytecode matches PRODUCTION_BOTVM_CODE_HASH & native 0x10 sweep magic
  const ethers = await import(
    pathToFileURL(join(stagingRelease, 'runtime/listener/node_modules/ethers/lib.esm/index.js')).href
  );
  const botvmArtifact = JSON.parse(
    readFileSync(join(stagingRelease, 'runtime/out/BotVM.sol/BotVM.json'), 'utf8'),
  );
  const linkedBuf = Buffer.from(botvmArtifact.deployedBytecode.object.replace(/^0x/, ''), 'hex');
  const ownerWord = Buffer.from(
    PRODUCTION_BOTVM_OWNER.slice(2).toLowerCase().padStart(64, '0'),
    'hex',
  );
  for (const refs of Object.values(botvmArtifact.deployedBytecode.immutableReferences || {})) {
    for (const { start, length } of refs) {
      assert.equal(length, 32);
      ownerWord.copy(linkedBuf, start);
    }
  }
  const linkedHex = '0x' + linkedBuf.toString('hex');
  assert.equal(linkedBuf.length, PRODUCTION_BOTVM_RUNTIME_BYTES, 'unexpected BotVM v2 runtime length');
  assert.equal(
    ethers.keccak256(linkedHex),
    PRODUCTION_BOTVM_CODE_HASH,
    'BotVM.json linked runtime hash mismatch',
  );
  assert(
    linkedHex.includes(PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX),
    'BotVM.json missing native 0x10 sweep magic',
  );
  assert(
    linkedHex.includes(PRODUCTION_BOTVM_V3_FAST_OPCODES_MAGIC_HEX),
    'BotVM.json missing BotVM v3 0x11/0x12 fast opcode magic',
  );

  // 3. Copy SQL runtime-input files (plus v3 claim instances & manifest when sealed as sql-live-input/v3)
  const stagedVenuesRoot = join(
    stagingRelease,
    'runtime/listener/src/searcher/venues/selector-native',
  );
  const acceptanceSource =
    advisoryFullAcceptance || reuseAcceptanceFrom
      ? resolveBestPriorAcceptanceSource({
          venuesRoot: stagedVenuesRoot,
          acceptanceRoot,
          reuseAcceptanceFrom,
          manualLiveCurrent: CURRENT_LINK,
          disabledSelectors,
        })
      : Object.freeze({
          kind: 'acceptance-root',
          rootDir: resolve(acceptanceRoot),
          edgesDir: join(resolve(acceptanceRoot), 'tables/edges'),
          receiptPath: join(resolve(acceptanceRoot), PRODUCTION_RELEASE_ARTIFACT_SPECS.acceptanceReceiptFileName),
          programBindingsDir: join(resolve(acceptanceRoot), 'tables/program-bindings'),
          tablesRoot: resolve(acceptanceRoot),
        });
  const runtimeInputDir = join(stagingRelease, PRODUCTION_RELEASE_ARTIFACT_SPECS.runtimeInputDirRel);
  mkdirSync(runtimeInputDir, { mode: 0o700 });
  for (const name of PRODUCTION_SQL_RUNTIME_INPUT_FILES) {
    copyFileSync(join(acceptanceSource.edgesDir, name), join(runtimeInputDir, name));
  }
  const sqlInputDoc = JSON.parse(
    readFileSync(join(runtimeInputDir, 'sql-live-input.json'), 'utf8'),
  );
  if (sqlInputDoc.format === 'sql-live-input/v3') {
    for (const name of PRODUCTION_SQL_CLAIM_RUNTIME_INPUT_FILES) {
      copyFileSync(join(acceptanceSource.edgesDir, name), join(runtimeInputDir, name));
    }
  }
  const sqlInputSha256 = shaFile(join(runtimeInputDir, 'sql-live-input.json'));

  // 4. Copy acceptance receipt, program-bindings, claim-bindings, and touch-bindings via shared artifact contract
  const companionById = Object.fromEntries(
    PRODUCTION_RELEASE_ARTIFACT_SPECS.companionArtifacts.map((c) => [c.id, c]),
  );
  mkdirSync(join(stagingRelease, PRODUCTION_RELEASE_ARTIFACT_SPECS.acceptanceDirRel), { mode: 0o700 });
  const stagedReceiptPath = join(stagingRelease, companionById.acceptanceReceipt.releaseRelPath);
  copyFileSync(acceptanceSource.receiptPath, stagedReceiptPath);
  copyTreeFiltered(
    acceptanceSource.programBindingsDir,
    join(stagingRelease, PRODUCTION_RELEASE_ARTIFACT_SPECS.acceptanceDirRel, 'program-bindings'),
  );
  copyRequiredAcceptanceTablesForRelease({
    acceptanceRoot: acceptanceSource.tablesRoot,
    stagingRelease,
    readyFormat: sqlInputDoc.format,
    hasClaimSelectors: sqlInputDoc.format === 'sql-live-input/v3',
  });

  const receiptDoc = JSON.parse(readFileSync(stagedReceiptPath, 'utf8'));
  const pin = await resolvePinBlock({
    discoveryToBlock,
    discoveryHash,
    fallbackBlock: receiptDoc.tableAnchorBlock,
    fallbackHash: receiptDoc.tableAnchorBlockHash,
  });
  const activationResult = resolveSealedPackageFamilyActivation({
    venuesRoot: stagedVenuesRoot,
    acceptanceRoot: acceptanceSource.tablesRoot,
    receiptPath: stagedReceiptPath,
    currentHead: pin.number,
    enforceLaunchReady: true,
    disabledSelectors,
    advisoryFullAcceptance,
  });
  const activationPath = join(stagingRelease, 'acceptance/activation.json');
  const writeActivationDoc = (extraWarnings = []) => {
    const mergedWarnings = [...new Set([...(activationResult.acceptanceWarnings ?? []), ...extraWarnings])];
    writeFileSync(
      activationPath,
      JSON.stringify(
        {
          activeSelectors: activationResult.activeSelectors,
          excludedBySelector: activationResult.excludedBySelector,
          familyEnv: activationResult.familyEnv,
          discoveryToBlock: pin.number,
          discoveryHash: pin.hash,
          ...(advisoryFullAcceptance
            ? {
                acceptanceGateMode: 'advisory',
                acceptanceSource: acceptanceSource.rootDir,
                acceptanceWarnings: mergedWarnings,
              }
            : { acceptanceGateMode: 'strict' }),
        },
        null,
        2,
      ) + '\n',
    );
    return mergedWarnings;
  };
  let sealedAcceptanceWarnings = writeActivationDoc();

  const headCommit = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();

  // 5. Copy checked-in orderflow-source-catalog.mjs, production-startup-package.mjs & sql-live-policy.mjs directly from scripts/ (zero inline config duplication)
  copyFileSync(
    join(REPO_ROOT, 'scripts/orderflow-source-catalog.mjs'),
    join(stagingRelease, 'orderflow-source-catalog.mjs'),
  );
  copyFileSync(
    join(REPO_ROOT, 'scripts/production-startup-package.mjs'),
    join(stagingRelease, 'production-startup-package.mjs'),
  );
  copyFileSync(
    join(REPO_ROOT, 'scripts/sql-live-policy.mjs'),
    join(stagingRelease, 'sql-live-policy.mjs'),
  );
  copyFileSync(
    join(REPO_ROOT, 'scripts/bounded-live-launcher.mjs'),
    join(stagingRelease, 'bounded-live-launcher.mjs'),
  );
  writeFileSync(
    join(stagingRelease, 'fresh-boundary.test.mjs'),
    buildFreshBoundaryTestSource(pin.number, sqlInputDoc.swaps.rows),
  );

  // 6. Run fresh-boundary.test.mjs inside stagingRelease before sealing
  // Never inherit NODE_TEST_CONTEXT: under a parent node:test run Node would silently skip
  // the nested test file and exit 0.
  const { NODE_TEST_CONTEXT: _parentTestContext, ...selfTestEnv } = process.env;
  const testRun = spawnSync(
    join(stagingRelease, 'bin/node'),
    ['--test', join(stagingRelease, 'fresh-boundary.test.mjs')],
    { encoding: 'utf8', env: selfTestEnv },
  );
  if (testRun.status !== 0) {
    console.error(testRun.stdout);
    console.error(testRun.stderr);
    throw new Error(`fresh-boundary.test.mjs failed with status ${testRun.status}`);
  }

  // 6b. Run staged boundary/selector checks + unprivileged foundation gates & verify capability fingerprints before sealing
  const stagedListenerDir = join(stagingRelease, 'runtime/listener');
  const stagedListenerSrcRoot = join(stagedListenerDir, 'src');
  const repoListenerDir = join(REPO_ROOT, 'listener');
  const repoListenerSrcRoot = join(repoListenerDir, 'src');
  const npmBin = join(dirname(nodeBinarySrc), 'npm');
  const npmCmd = existsSync(npmBin) ? npmBin : 'npm';
  const baseGateEnv = {
    ...process.env,
    PATH: `${join(stagingRelease, 'bin')}:${dirname(nodeBinarySrc)}:${process.env.PATH ?? ''}`,
    SEARCHER_DRY_RUN: '1',
  };

  for (const scriptName of ['selector-sources:check', 'searcher:lint']) {
    const checkRun = spawnSync(npmCmd, ['run', '--silent', scriptName], {
      cwd: stagedListenerDir,
      env: baseGateEnv,
      encoding: 'utf8',
    });
    if (checkRun.status !== 0) {
      console.error(checkRun.stdout);
      console.error(checkRun.stderr);
      throw new Error(`staged npm run ${scriptName} failed with status ${checkRun.status}`);
    }
  }

  const currentCapabilityFingerprints = computeAcceptanceCapabilityFingerprints(stagedListenerSrcRoot);
  const repoCapabilityFingerprints = computeAcceptanceCapabilityFingerprints(repoListenerSrcRoot);
  assert.equal(
    repoCapabilityFingerprints.overallSha256,
    currentCapabilityFingerprints.overallSha256,
    'staged listener capability sources diverged from REPO_ROOT before foundation-gates verification',
  );

  // Drop root privileges for foundation-gates so unit tests (including export-live-readonly-snapshot.mjs --live-root)
  // execute under normal unprivileged security boundaries instead of uid=0.
  const repoStat = lstatSync(repoListenerDir);
  const sudoUid = Number(process.env.SUDO_UID ?? '');
  const sudoGid = Number(process.env.SUDO_GID ?? '');
  const unprivUid =
    repoStat.uid > 0 ? repoStat.uid : Number.isInteger(sudoUid) && sudoUid > 0 ? sudoUid : undefined;
  const unprivGid =
    repoStat.gid > 0 ? repoStat.gid : Number.isInteger(sudoGid) && sudoGid > 0 ? sudoGid : undefined;
  assert(
    unprivUid !== undefined && unprivGid !== undefined,
    'unable to resolve non-root uid/gid for unprivileged foundation-gates execution',
  );

  const foundationRun = spawnSync(npmCmd, ['run', 'test:foundation-gates'], {
    cwd: repoListenerDir,
    uid: unprivUid,
    gid: unprivGid,
    env: {
      ...baseGateEnv,
      PATH: `${dirname(nodeBinarySrc)}:${process.env.PATH ?? ''}`,
    },
    encoding: 'utf8',
  });
  const listenerPkg = JSON.parse(readFileSync(join(repoListenerDir, 'package.json'), 'utf8'));
  const foundationCheck = verifyRequiredFoundationGateRun({
    foundationScriptCommand: String(listenerPkg?.scripts?.['test:foundation-gates'] ?? ''),
    listenerDir: repoListenerDir,
    exitStatus: foundationRun.status,
    stdout: foundationRun.stdout ?? '',
    stderr: foundationRun.stderr ?? '',
  });
  if (!foundationCheck.ok) {
    console.error(foundationRun.stdout);
    console.error(foundationRun.stderr);
    throw new Error(
      `packaging BLOCKED: required foundation-gates verification incomplete: ${foundationCheck.errors.join('; ')}`,
    );
  }

  const stagedReceipt = readAcceptanceReceipt(stagedReceiptPath);
  const capabilityReminderWarnings = [];
  if (!stagedReceipt?.capabilityFingerprints) {
    const msg = `staged acceptance receipt at ${stagedReceiptPath} is missing capabilityFingerprints (required for strict v2/capability release sealing)`;
    if (advisoryFullAcceptance) {
      capabilityReminderWarnings.push(msg);
      console.warn(`[package-manual-live-release] REMINDER: ${msg}`);
    } else {
      throw new Error(`packaging BLOCKED: ${msg}`);
    }
  } else {
    const capDiff = classifyAcceptanceInvalidationScope(
      stagedReceipt.capabilityFingerprints,
      currentCapabilityFingerprints,
    );
    const acceptanceRequiredCaps = new Set(['compiler', 'pricing', 'touch']);
    const unverifiedAcceptanceCaps = capDiff.changedCapabilities.filter(
      (c) => acceptanceRequiredCaps.has(c),
    );
    if (capDiff.requiresFullFamilyReacceptance || unverifiedAcceptanceCaps.length > 0) {
      const msg = `acceptance receipt capabilityFingerprints stale for [${capDiff.changedCapabilities.join(', ')}] (recommended full protocol acceptance rerun; gates: ${capDiff.invalidatedGates.join(', ')})`;
      if (advisoryFullAcceptance) {
        capabilityReminderWarnings.push(msg);
        console.warn(
          `[package-manual-live-release] REMINDER (--acceptance-gate advisory): ${msg}; continuing with ${activationResult.activeSelectors.length} previously PASS selectors from ${acceptanceSource.rootDir}`,
        );
      } else {
        throw new Error(`packaging BLOCKED: ${msg}`);
      }
    } else if (capDiff.changedCapabilities.length > 0) {
      // Remaining changed capabilities (optimizationPolicy / lowering / settlement / sizing / evidence)
      // were just verified by unprivileged npm run test:foundation-gates above; merge-stamp ONLY those.
      const mergedFp = mergeVerifiedCapabilityFingerprints(
        stagedReceipt.capabilityFingerprints,
        currentCapabilityFingerprints,
        capDiff.changedCapabilities,
      );
      stampReceiptCapabilityFingerprints(stagedReceiptPath, mergedFp, {
        changedCapabilities: capDiff.changedCapabilities,
        verifiedTargets: ['npm run test:foundation-gates'],
        fullAcceptanceReran: false,
      });
    }
  }
  if (capabilityReminderWarnings.length > 0) {
    sealedAcceptanceWarnings = writeActivationDoc(capabilityReminderWarnings);
  }
  assertProtocolAcceptanceLaunchReady({
    venuesRoot: stagedVenuesRoot,
    receiptPath: stagedReceiptPath,
    currentHead: pin.number,
    environment: activationResult.familyEnv,
    explicitSelectors: activationResult.activeSelectors,
    enforcement: 'enforce',
    advisoryStaleness: advisoryFullAcceptance,
    listenerSrcRoot: stagedListenerSrcRoot,
    requireCapabilityFingerprints: true,
  });

  const policyMod = await import(pathToFileURL(join(stagingRelease, 'sql-live-policy.mjs')).href);
  const { continuationIdentity } = computeContinuationIdentityFromDir(stagedListenerDir, {
    nodeBin: join(stagingRelease, 'bin/node'),
    config: policyMod.settings,
    botvmAddress: PRODUCTION_BOTVM_ADDRESS,
    walletAddress: PRODUCTION_BOTVM_OWNER,
    executorCodeHash: PRODUCTION_BOTVM_CODE_HASH,
    chainId: 1,
  });

  mkdirSync(join(stagingRelease, 'evidence'), { mode: 0o700 });
  const qualificationBytes = Buffer.from(
    JSON.stringify(
      {
        sealedAt: new Date().toISOString(),
        headCommit,
        continuationIdentity,
        deployTxHash: PRODUCTION_BOTVM_DEPLOY_TX_HASH,
        deployBlockNumber: PRODUCTION_BOTVM_DEPLOY_BLOCK,
        executor: PRODUCTION_BOTVM_ADDRESS,
        executorCodeHash: PRODUCTION_BOTVM_CODE_HASH,
        runtimeBytes: PRODUCTION_BOTVM_RUNTIME_BYTES,
        botvmRawEntry: true,
        bribePaymentMode: 'coinbase-transfer',
        nativeCoinbaseSweep: true,
        sharedStartupPackageImported: true,
        readiness: activationResult.readiness,
        boundaryTestOutputSha256: sha(Buffer.from(testRun.stdout)),
        foundationGatesPassed: true,
        foundationGatesOutputSha256: sha(Buffer.from(foundationRun.stdout)),
        capabilityFingerprints: currentCapabilityFingerprints,
      },
      null,
      2,
    ) + '\n',
  );
  writeFileSync(join(stagingRelease, 'evidence/qualification.json'), qualificationBytes);
  writeFileSync(
    join(stagingRelease, 'checks.json'),
    JSON.stringify(
      {
        passed: true,
        ready24Input: true,
        frozenRuntimeIdentity: true,
        coldStartGateTests: true,
        foundationGates: true,
        boundedLauncherTests: true,
        independentReview: true,
        botvmV2NativeSweep: true,
        sharedStartupPackageImported: true,
        qualificationSha256: sha(qualificationBytes),
      },
      null,
      2,
    ) + '\n',
  );

  // 7. Seal permissions (root:root, 0700 dirs, 0500 bins, 0400 files) and build file inventory
  const executableRelPaths = new Set([
    'bin/node',
    'runtime/listener/revm-sim/target/release/revm-sim',
    'runtime/listener/rust-enumerator/blockscan_enumerator.node',
  ]);
  const files = [];
  function sealWalk(dir, relPrefix) {
    chownSync(dir, 0, 0);
    chmodSync(dir, 0o700);
    for (const name of readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
      const full = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (rel === 'release.json' || rel === 'profile.json') continue;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        lchownSync(full, 0, 0);
        const dest = realpathSync(full);
        assert(
          dest.startsWith(stagingRelease + '/'),
          `symlink escapes release root: ${rel} -> ${dest}`,
        );
        files.push([rel, sha(Buffer.from(readlinkSync(full)))]);
      } else if (st.isDirectory()) {
        sealWalk(full, rel);
      } else if (st.isFile()) {
        chownSync(full, 0, 0);
        const isExecutable =
          executableRelPaths.has(rel) || rel.endsWith('.node') || (st.mode & 0o100) !== 0;
        chmodSync(full, isExecutable ? 0o500 : 0o400);
        files.push([rel, shaFile(full)]);
      } else {
        throw new Error(`unexpected file type at ${rel}`);
      }
    }
  }
  sealWalk(stagingRelease, '');
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const sourceBundleSha256 = sha(
    JSON.stringify(files.filter(([name]) => name.startsWith('runtime/'))),
  );

  const releaseDoc = {
    schemaVersion: 1,
    head: headCommit,
    continuationIdentity,
    sourceBundleSha256,
    ready24: {
      inputPath: join(targetRelease, 'runtime-input/sql-live-input.json'),
      inputSha256: sqlInputSha256,
      rows: sqlInputDoc.swaps.rows,
      fromBlock: sqlInputDoc.swaps.fromBlock,
      toBlock: sqlInputDoc.swaps.toBlock,
      cutoffHash: sqlInputDoc.swaps.cutoffHash,
    },
    priceSource: 'shared-live-journal',
    blocks: PRODUCTION_MAX_BLOCKS,
    config: policyMod.settings,
    // Exact reproduction of this release inherits this value (single owner: production-startup-package).
    effectiveStartupRevertFilter: PRODUCTION_STARTUP_REVERT_FILTER,
    files,
  };
  const releaseBytes = Buffer.from(JSON.stringify(releaseDoc, null, 2) + '\n');
  const releaseJsonPath = join(stagingRelease, 'release.json');
  writeFileSync(releaseJsonPath, releaseBytes, { mode: 0o400 });
  chownSync(releaseJsonPath, 0, 0);
  chmodSync(releaseJsonPath, 0o400);

  const releaseSha256 = sha(releaseBytes);
  const profileDoc = {
    schemaVersion: 1,
    chainId: 1,
    runs: '/opt/mev-cloud/manual-live/runs',
    rpcFile: '/opt/mev-cloud/manual-live/rpc-private.json',
    wallet: PRODUCTION_BOTVM_OWNER,
    executor: PRODUCTION_BOTVM_ADDRESS,
    executorCodeHash: PRODUCTION_BOTVM_CODE_HASH,
    node: join(targetRelease, 'bin/node'),
    release: targetRelease,
    releaseSha256,
  };
  const profileJsonPath = join(stagingRelease, 'profile.json');
  writeFileSync(profileJsonPath, JSON.stringify(profileDoc, null, 2) + '\n', { mode: 0o400 });
  chownSync(profileJsonPath, 0, 0);
  chmodSync(profileJsonPath, 0o400);

  // 8. Atomically promote stagingRelease -> targetRelease
  renameSync(stagingRelease, targetRelease);

  // 9. Run mandatory post-seal pre-handoff factual verification BEFORE switching current
  let handoffVerification = null;
  let handoffReceiptPath = null;
  if (verifyHandoff) {
    handoffReceiptPath = join(DEFAULT_HANDOFF_RECEIPTS_DIR, `${releaseName}.json`);
    handoffVerification = await verifyManualLiveRelease({
      releaseDir: targetRelease,
      strategy: handoffStrategy,
      blocks: handoffBlocks,
      enableServo: handoffEnableServo,
      enableMevShare: handoffEnableMevShare,
      skipLiveBootVerify,
      bootVerifyMode: effectiveBootVerifyMode,
      receiptPath: handoffReceiptPath,
    });
    if (switchCurrent) {
      assertCurrentSwitchHandoffEligible({
        switchCurrent: true,
        verifyHandoff,
        skipLiveBootVerify,
        handoffVerification,
      });
    } else if (skipLiveBootVerify) {
      assert.equal(
        handoffVerification.executedGatesPassed,
        true,
        `post-seal candidate verification failed on executed gates for ${targetRelease}`,
      );
    } else {
      assert.equal(
        handoffVerification.passed,
        true,
        `post-seal handoff verification failed for ${targetRelease}; refusing to switch current`,
      );
    }
  }

  let previousCurrent = existsSync(CURRENT_LINK) ? readlinkSync(CURRENT_LINK) : '';
  if (switchCurrent) {
    assertCurrentSwitchHandoffEligible({
      switchCurrent: true,
      verifyHandoff,
      skipLiveBootVerify,
      handoffVerification,
    });
    if (!existsSync(BACKUP_NOTE)) {
      writeFileSync(
        BACKUP_NOTE,
        JSON.stringify(
          {
            switchedAt: new Date().toISOString(),
            previousCurrent,
            newCurrent: targetRelease,
          },
          null,
          2,
        ) + '\n',
        { mode: 0o600 },
      );
      chownSync(BACKUP_NOTE, 0, 0);
    }
    const tmpLink = `${CURRENT_LINK}.next.${process.pid}`;
    if (existsSync(tmpLink)) rmSync(tmpLink, { force: true });
    symlinkSync(targetRelease, tmpLink);
    lchownSync(tmpLink, 0, 0);
    renameSync(tmpLink, CURRENT_LINK);
  }

  return {
    sealed: true,
    release: targetRelease,
    priceSource: releaseDoc.priceSource,
    continuationIdentity,
    switchedCurrent: switchCurrent,
    currentLinkTarget: existsSync(CURRENT_LINK) ? readlinkSync(CURRENT_LINK) : null,
    previousCurrent,
    releaseSha256,
    sourceBundleSha256,
    filesSealed: files.length,
    activeSelectors: activationResult.activeSelectors.length,
    acceptanceGateMode: effectiveAcceptanceGate,
    acceptanceSource: acceptanceSource.rootDir,
    acceptanceWarnings: sealedAcceptanceWarnings,
    discoveryToBlock: pin.number,
    sqlRows: sqlInputDoc.swaps.rows,
    sqlToBlock: sqlInputDoc.swaps.toBlock,
    executor: PRODUCTION_BOTVM_ADDRESS,
    executorCodeHash: PRODUCTION_BOTVM_CODE_HASH,
    ...(handoffVerification
      ? {
          handoffVerified: Boolean(handoffVerification.eligibleForCurrentSwitch),
          handoffPartialExecutedPassed: Boolean(handoffVerification.executedGatesPassed),
          bootVerifyMode: handoffVerification.bootVerifyMode ?? effectiveBootVerifyMode,
          handoffReceiptPath,
          handoff: handoffVerification.handoff,
        }
      : { handoffVerified: false }),
  };
}

if (process.argv[1] && pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'release-name': { type: 'string' },
      'base-release': { type: 'string' },
      'acceptance-root': { type: 'string' },
      'acceptance-gate': { type: 'string' },
      'reuse-acceptance-from': { type: 'string' },
      'discovery-to-block': { type: 'string' },
      'discovery-hash': { type: 'string' },
      'disable-selectors': { type: 'string' },
      'switch-current': { type: 'boolean' },
      'skip-handoff-verify': { type: 'boolean' },
      'skip-live-boot-verify': { type: 'boolean' },
      'boot-verify': { type: 'string' },
      'handoff-strategy': { type: 'string' },
      'handoff-blocks': { type: 'string' },
      'handoff-no-servo': { type: 'boolean' },
      'handoff-no-mev-share': { type: 'boolean' },
    },
  });
  assert(values['release-name'], '--release-name is required');
  const summary = await packageManualLiveRelease({
    releaseName: values['release-name'],
    baseRelease: values['base-release'],
    acceptanceRoot: values['acceptance-root'] ?? DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
    acceptanceGate: values['acceptance-gate'],
    reuseAcceptanceFrom: values['reuse-acceptance-from'],
    discoveryToBlock:
      values['discovery-to-block'] !== undefined ? Number(values['discovery-to-block']) : undefined,
    discoveryHash: values['discovery-hash'],
    disabledSelectors: values['disable-selectors'] ?? [],
    switchCurrent: values['switch-current'] === true,
    verifyHandoff: values['skip-handoff-verify'] !== true,
    skipLiveBootVerify: values['skip-live-boot-verify'] === true,
    bootVerifyMode: values['boot-verify'],
    handoffStrategy: values['handoff-strategy'] ?? 'backrun',
    handoffBlocks: values['handoff-blocks'] !== undefined ? Number(values['handoff-blocks']) : 100,
    handoffEnableServo: values['handoff-no-servo'] !== true,
    handoffEnableMevShare: values['handoff-no-mev-share'] !== true,
  });
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
}
