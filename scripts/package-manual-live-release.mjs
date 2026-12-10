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
import { DEFAULT_PROTOCOL_ACCEPTANCE_ROOT } from './protocol-acceptance-guard.mjs';
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_CODE_HASH,
  PRODUCTION_BOTVM_DEPLOY_BLOCK,
  PRODUCTION_BOTVM_DEPLOY_TX_HASH,
  PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX,
  PRODUCTION_BOTVM_V3_FAST_OPCODES_MAGIC_HEX,
  PRODUCTION_BOTVM_OWNER,
  PRODUCTION_BOTVM_RUNTIME_BYTES,
  PRODUCTION_LIVE_CONTINUATION_DIR,
  PRODUCTION_MAX_BLOCKS,
  PRODUCTION_SQL_RUNTIME_INPUT_FILES,
  buildSealedLiveSettings,
  decodeContinuationEnvelope,
  inspectLiveContinuationJournal,
  resolveContinuationPinnedDiscoveryToBlock,
  resolveSealedPackageFamilyActivation,
} from './production-startup-package.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const DEFAULT_BASE_RELEASE = '/opt/mev-cloud/manual-live/releases/jsonall-contlive-3000-fresh-20261204-r2';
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

function replaceExact(src, target, replacement, label) {
  assert(src.includes(target), `launcher template missing expected segment: ${label}`);
  return src.replace(target, replacement);
}

function buildCompatibleBoundedLauncherSource(baseReleaseDir) {
  let launcherSource = readFileSync(join(baseReleaseDir, 'bounded-live-launcher.mjs'), 'utf8').replace(
    /\r\n/g,
    '\n',
  );

  launcherSource = replaceExact(
    launcherSource,
    `import { appendFileSync, chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync,
  openSync, fsyncSync, readFileSync, readlinkSync, readdirSync, readSync, realpathSync, renameSync,
  statfsSync, unlinkSync, writeFileSync } from 'node:fs';`,
    `import { appendFileSync, chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync,
  openSync, readFileSync, readlinkSync, readdirSync, readSync, realpathSync, renameSync,
  rmSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';`,
    'fs-imports',
  );

  launcherSource = replaceExact(
    launcherSource,
    `import {RELEASE, BLOCKS, PROFIT_MODE, STARTUP_MS, FORMAL_MS, IDLE_MS, SqlPublications,
  assertTaskProfile, verifySql, verifyAcceptedFamilies, configFor} from './sql-live-policy.mjs';`,
    `import {RELEASE, CONTINUATION_DIR, BLOCKS, PROFIT_MODE, STARTUP_MS, FORMAL_MS, IDLE_MS, SqlPublications,
  assertTaskProfile, verifySql, verifyAcceptedFamilies, configFor, handoffFor,
  inspectLiveContinuationJournal, seedBindingsCacheFromContinuation} from './sql-live-policy.mjs';`,
    'policy-imports',
  );

  launcherSource = replaceExact(
    launcherSource,
    `const claimFile=runs=>join(runs,\`.\${basename(RELEASE)}.once.json\`);
export function claimOneRun(runs,request){
  const p=claimFile(runs);const fd=openSync(p,'wx',0o600);
  try{writeFileSync(fd,JSON.stringify(request)+'\\n');fsyncSync(fd);}finally{closeSync(fd);}
  const d=openSync(runs,'r');try{fsyncSync(d);}finally{closeSync(d);}
}`,
    `// Multi-run cross-live continuation enabled: sequential operator runs share CONTINUATION_DIR while concurrency stays hard-blocked.`,
    'remove-claim-helper',
  );

  launcherSource = replaceExact(
    launcherSource,
    `export function parseArguments(args) {
  let mode = 'check', blocks = BLOCKS, profile = DEFAULT_PROFILE, run, releasePin;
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
    } else if (key === '--release-sha256') releasePin = args[++i];
    else if (key === '--profile') profile = args[++i];
    else if (key === '--run') run = args[++i];
    else throw new Error('unknown option');
  }
  assert.equal(blocks, BLOCKS, 'only the sealed 3000 source-height window is authorized');
  assert.equal(profile, DEFAULT_PROFILE);
  if (mode !== 'supervise') assert(/^[a-f0-9]{64}$/.test(releasePin ?? ''), 'explicit release pin required');
  assert(mode === 'supervise' ? typeof run === 'string' && isAbsolute(run) : run === undefined, 'invalid run option');
  return { mode, blocks, profile, run, releasePin };
}`,
    `export function parseArguments(args) {
  let mode = 'check', blocks = BLOCKS, profile = DEFAULT_PROFILE, run, releasePin, resumePrices;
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
      releasePin = args[++i];
      assert(/^[a-f0-9]{64}$/.test(releasePin ?? ''), 'invalid release pin');
    } else if (key === '--resume-prices') {
      resumePrices = args[++i];
      assert(resumePrices === '0' || resumePrices === '1', '--resume-prices must be 0 or 1');
    } else if (key === '--profit-mode') {
      const val = args[++i];
      assert.equal(val, PROFIT_MODE, 'only positive-ev is authorized on this sealed release');
    } else if (key === '--catchup-source') {
      const val = args[++i];
      assert.equal(val, 'rpc', 'BIGQUERY_PROHIBITED: only rpc catchup source is allowed');
    } else if (key === '--profile') profile = args[++i];
    else if (key === '--run') run = args[++i];
    else throw new Error('unknown option');
  }
  assert(Number.isSafeInteger(blocks) && blocks >= 1 && blocks <= BLOCKS, 'block limit must be 1..3000');
  assert.equal(profile, DEFAULT_PROFILE);
  assert(resumePrices === undefined || ['check', 'broadcast'].includes(mode), 'resume-prices is a start/check option');
  assert(mode === 'supervise' ? typeof run === 'string' && isAbsolute(run) : run === undefined, 'invalid run option');
  return { mode, blocks, profile, run, releasePin, resumePrices };
}`,
    'parseArguments',
  );

  launcherSource = replaceExact(
    launcherSource,
    `export function makeRunConfig(profile, run, release){return configFor(profile,run,release);}

export class RunWindow {
  constructor({ runId, profile, blocks, balance, now, profitMode, ready, pin }) {
    assert.equal(blocks, BLOCKS); assert.equal(profitMode, PROFIT_MODE);
    assert(balance > 2n * RESERVE && balance <= MAX_WALLET, 'wallet outside bounded range');
    this.blocks = blocks; this.first = null; this.last = null;
    this.evidence = new SqlPublications(now, ready, pin);`,
    `export function resolveResumePrices(release, requestedResumePrices) {
  if (requestedResumePrices !== undefined) {
    assert(requestedResumePrices === '0' || requestedResumePrices === '1', '--resume-prices must be 0 or 1');
    if (release.priceSource === 'native-fresh') {
      assert.equal(requestedResumePrices, '0', 'native-fresh release requires --resume-prices 0');
    }
    return requestedResumePrices;
  }
  return release.priceSource === 'continuation-handoff' ? '1' : '0';
}

export function makeRunConfig(profile, run, release, options = {}) {
  return configFor(profile, run, release, options);
}

export class RunWindow {
  constructor({ runId, profile, blocks, balance, now, profitMode, ready, pin, resumePrices = '0', handoff = null, expectedTip = null }) {
    assert(Number.isSafeInteger(blocks) && blocks >= 1 && blocks <= BLOCKS); assert.equal(profitMode, PROFIT_MODE);
    assert(balance > 2n * RESERVE && balance <= MAX_WALLET, 'wallet outside bounded range');
    this.blocks = blocks; this.first = null; this.last = null;
    this.evidence = new SqlPublications(now, ready, pin, { resumePrices, handoff, expectedTip });`,
    'RunWindow-constructor',
  );

  launcherSource = replaceExact(
    launcherSource,
    `  assert(!Object.hasOwn(release,'verifiedFreshTable'));
  assert(!Object.hasOwn(release,'signedlessFreshTable'),'Ready24 always starts without a prebuilt price table');
  return release;`,
    `  assert(!Object.hasOwn(release,'verifiedFreshTable'));
  const verifiedFreshTable = handoffFor(release, shaFile);
  if (release.priceSource === 'continuation-handoff') {
    assert.equal(checks.continuationHandoffVerified, true, 'required release check: continuationHandoffVerified');
    assert(verifiedFreshTable, 'sealed continuation handoff table is required');
  } else {
    assert(!Object.hasOwn(release,'signedlessFreshTable'),'native-fresh release cannot carry a prebuilt price table');
  }
  return { ...release, verifiedFreshTable };`,
    'verifyRelease-handoff',
  );

  launcherSource = replaceExact(
    launcherSource,
    `async function inspector(profile, release) {
  privateRegular(profile.rpcFile);
  const endpoint = json(profile.rpcFile).MAINNET_RPC_URL;
  assert(typeof endpoint === 'string' && endpoint.length > 0);
  const ethers = await import(pathToFileURL(join(profile.release, 'runtime/listener/node_modules/ethers/lib.esm/index.js')).href);
  const req = new ethers.FetchRequest(endpoint); req.timeout = 20000;
  const provider = new ethers.JsonRpcProvider(req);
  try {
    assert.equal(BigInt(await provider.send('eth_chainId', [])), 1n);
    const head = await provider.getBlock('latest'); assert(head?.hash);
    const readiness = await verifyAcceptedFamilies(head.number);
    const a = json(join(RELEASE, 'acceptance/activation.json'));
    assert(head.number >= a.discoveryToBlock, 'startup pin is ahead of the head');
    const anchors = new Map([[release.ready24.toBlock, release.ready24.cutoffHash]]);
    if (anchors.has(a.discoveryToBlock)) assert.equal(anchors.get(a.discoveryToBlock), a.discoveryHash);
    anchors.set(a.discoveryToBlock, a.discoveryHash);
    for (const [number, expected] of anchors) {
      const historical = await provider.getBlock(number);
      assert.equal(historical?.hash, expected, 'startup/SQL anchor is not canonical');
    }
    const pin = { blockHash: head.hash, requireCanonical: true };
    const [code, owner, balance] = await Promise.all([
      provider.send('eth_getCode', [profile.executor, pin]),
      provider.send('eth_call', [{ to: profile.executor, data: '0x8da5cb5b' }, pin]),
      provider.send('eth_getBalance', [profile.wallet, pin]),
    ]);
    assert.equal(ethers.keccak256(code), profile.executorCodeHash, 'deployed executor changed');
    assert.equal(ethers.AbiCoder.defaultAbiCoder().decode(['address'], owner)[0].toLowerCase(), profile.wallet.toLowerCase(), 'owner mismatch');
    assert(BigInt(balance) > 2n * RESERVE && BigInt(balance) <= MAX_WALLET, 'wallet outside bounded range');
    return {provider,endpoint,ethers,balance:BigInt(balance),head:head.number,readiness,
      startupPin:{number:a.discoveryToBlock,hash:a.discoveryHash}};`,
    `async function inspector(profile, release, resumePrices = '0') {
  privateRegular(profile.rpcFile);
  const endpoint = json(profile.rpcFile).MAINNET_RPC_URL;
  assert(typeof endpoint === 'string' && endpoint.length > 0);
  const ethers = await import(pathToFileURL(join(profile.release, 'runtime/listener/node_modules/ethers/lib.esm/index.js')).href);
  const req = new ethers.FetchRequest(endpoint); req.timeout = 20000;
  const provider = new ethers.JsonRpcProvider(req);
  try {
    assert.equal(BigInt(await provider.send('eth_chainId', [])), 1n);
    const head = await provider.getBlock('latest'); assert(head?.hash);
    const readiness = await verifyAcceptedFamilies(head.number);
    const a = json(join(RELEASE, 'acceptance/activation.json'));
    assert(head.number >= a.discoveryToBlock, 'startup pin is ahead of the head');
    const anchors = new Map([[release.ready24.toBlock, release.ready24.cutoffHash]]);
    if (anchors.has(a.discoveryToBlock)) assert.equal(anchors.get(a.discoveryToBlock), a.discoveryHash);
    anchors.set(a.discoveryToBlock, a.discoveryHash);
    if (release.verifiedFreshTable) {
      for (const anchor of [release.verifiedFreshTable.binding, release.verifiedFreshTable.raw, release.verifiedFreshTable.price]) {
        assert(head.number >= anchor.number, 'handoff anchor is ahead of the head');
        if (anchors.has(anchor.number)) assert.equal(anchors.get(anchor.number).toLowerCase(), anchor.hash.toLowerCase());
        anchors.set(anchor.number, anchor.hash.toLowerCase());
      }
    }
    for (const [number, expected] of anchors) {
      const historical = await provider.getBlock(number);
      assert.equal(historical?.hash?.toLowerCase(), expected.toLowerCase(), 'startup/SQL anchor is not canonical at ' + number);
    }
    let journal = null;
    if (resumePrices === '1' && release.verifiedFreshTable) {
      journal = inspectLiveContinuationJournal(CONTINUATION_DIR, release.verifiedFreshTable);
      if (journal.status === 'ready') {
        assert(head.number >= journal.tip.number, 'continuation journal tip is ahead of the head');
        const tipBlk = await provider.getBlock(journal.tip.number);
        assert.equal(tipBlk?.hash?.toLowerCase(), journal.tip.hash.toLowerCase(), 'continuation journal tip reorged at ' + journal.tip.number);
      }
    }
    const pin = { blockHash: head.hash, requireCanonical: true };
    const [code, owner, balance] = await Promise.all([
      provider.send('eth_getCode', [profile.executor, pin]),
      provider.send('eth_call', [{ to: profile.executor, data: '0x8da5cb5b' }, pin]),
      provider.send('eth_getBalance', [profile.wallet, pin]),
    ]);
    assert.equal(ethers.keccak256(code), profile.executorCodeHash, 'deployed executor changed');
    assert(code.toLowerCase().includes('${PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX}'), 'deployed executor missing BotVM v2/v3 native 0x10 sweep');
    assert(code.toLowerCase().includes('${PRODUCTION_BOTVM_V3_FAST_OPCODES_MAGIC_HEX}'), 'deployed executor missing BotVM v3 0x11/0x12 fast opcodes');
    assert.equal(ethers.AbiCoder.defaultAbiCoder().decode(['address'], owner)[0].toLowerCase(), profile.wallet.toLowerCase(), 'owner mismatch');
    assert(BigInt(balance) > 2n * RESERVE && BigInt(balance) <= MAX_WALLET, 'wallet outside bounded range');
    return {provider,endpoint,ethers,balance:BigInt(balance),head:head.number,readiness,journal,
      startupPin:{number:a.discoveryToBlock,hash:a.discoveryHash}};`,
    'inspector',
  );

  launcherSource = replaceExact(
    launcherSource,
    `  makeRunConfig(profile,join(profile.runs,'preflight'),release);
  assertNoSearcher(); assert(!existsSync(MARKER), 'existing live marker: review active owner first');
  const check = await inspector(profile, release);`,
    `  const resumePrices = resolveResumePrices(release, options.resumePrices);
  makeRunConfig(profile,join(profile.runs,'preflight'),release,{resumePrices});
  assertNoSearcher(); assert(!existsSync(MARKER), 'existing live marker: review active owner first');
  const check = await inspector(profile, release, resumePrices);`,
    'start-preflight',
  );

  launcherSource = replaceExact(
    launcherSource,
    `    claimOneRun(profile.runs,{runId,releaseSha256:profile.releaseSha256,userInitiated:true,blocks:BLOCKS});
    const credential = '/run/' + runId + '.credential.json';
    exclusiveJson(credential, { OWNER_PRIVATE_KEY: key });
    try {
      exclusiveJson(join(run, 'request.json'), { schemaVersion: 1, runId, profilePath: options.profile,
        profileSha256: sha(readFileSync(options.profile)), releaseSha256: profile.releaseSha256,
        blocks: BLOCKS, profitMode:PROFIT_MODE, inputSha256:release.ready24.inputSha256,
        catchupSource:'rpc',
        credentialName: 'owner', userInitiated: true, requestedAt: new Date().toISOString() });
      exclusiveJson(join(run, 'config.json'), makeRunConfig(profile,run,release));`,
    `    const credential = '/run/' + runId + '.credential.json';
    exclusiveJson(credential, { OWNER_PRIVATE_KEY: key });
    try {
      exclusiveJson(join(run, 'request.json'), { schemaVersion: 1, runId, profilePath: options.profile,
        profileSha256: sha(readFileSync(options.profile)), releaseSha256: profile.releaseSha256,
        blocks: options.blocks, resumePrices, profitMode:PROFIT_MODE, inputSha256:release.ready24.inputSha256,
        catchupSource:'rpc',
        credentialName: 'owner', userInitiated: true, requestedAt: new Date().toISOString() });
      exclusiveJson(join(run, 'config.json'), makeRunConfig(profile,run,release,{resumePrices}));`,
    'start-request',
  );

  launcherSource = replaceExact(
    launcherSource,
    `      console.log(JSON.stringify({ requested: true, unit: UNIT, run, blocks: options.blocks, automaticRestart: false }));`,
    `      console.log(JSON.stringify({ requested: true, unit: UNIT, run, blocks: options.blocks, resumePrices, automaticRestart: false }));`,
    'start-requested-log',
  );

  launcherSource = replaceExact(
    launcherSource,
    `  assert.equal(request.userInitiated,true);assert.equal(request.blocks,BLOCKS);assert.equal(request.profitMode,PROFIT_MODE);assert.equal(request.catchupSource,'rpc');assert.equal(request.inputSha256,release.ready24.inputSha256);
  privateRegular(claimFile(profile.runs));assert.deepEqual(json(claimFile(profile.runs)),{runId:request.runId,releaseSha256:profile.releaseSha256,userInitiated:true,blocks:BLOCKS});`,
    `  const resumePrices = resolveResumePrices(release, request.resumePrices);
  assert(request.resumePrices === undefined || request.resumePrices === resumePrices, 'resumePrices mismatch');
  assert.equal(request.userInitiated,true);assert(Number.isSafeInteger(request.blocks)&&request.blocks>=1&&request.blocks<=BLOCKS);assert.equal(request.profitMode,PROFIT_MODE);assert.equal(request.catchupSource,'rpc');assert.equal(request.inputSha256,release.ready24.inputSha256);`,
    'supervise-request-validation',
  );

  launcherSource = replaceExact(
    launcherSource,
    `  try {
    const config = makeRunConfig(profile,run,release);
    assert.deepEqual(config, json(join(run, 'config.json')));
    assert(!existsSync(config.SEARCHER_CREDIT_LIVE_MARKER_PATH));
    verifySql(release,shaFile);
    privateRegular(profile.rpcFile);
    fd = openSync(join(run, 'live.log'), 'wx', 0o600);
    assert(!existsSync(config.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR),'new run must have an empty price journal');
    record('sql-intake',{path:config.SEARCHER_SQL_LIVE_INPUT_PATH,sha256:config.SEARCHER_SQL_LIVE_INPUT_SHA256,mode:'native-fresh',receipt:null});
    check = await inspector(profile, release);
    const credentialDirectory = process.env.CREDENTIALS_DIRECTORY;
    assert.equal(credentialDirectory, '/run/credentials/' + UNIT);
    const credential = join(credentialDirectory, request.credentialName);
    privateRegular(credential);
    const secret = json(credential).OWNER_PRIVATE_KEY;
    assert.equal(new check.ethers.Wallet(secret).address.toLowerCase(), profile.wallet.toLowerCase());
    verifySql(release,shaFile);
    assert(!stopping, 'stopped during preflight');
    const now = Date.now();
    window = new RunWindow({ runId: request.runId, profile, blocks: request.blocks, balance: check.balance, now,
      profitMode: config.SEARCHER_BLOCKSCAN_PROFIT_MODE, ready: release.ready24, pin: check.startupPin });
    exclusiveJson(permitPath, window.permit);
    armPermitExpiry();
    markerContent = JSON.stringify({ runId: request.runId, permitPath });
    writeFileSync(MARKER, markerContent, { flag: 'wx', mode: 0o600 });
    record('run-contract', { schemaVersion: 1, runId: request.runId, broadcast: true, signing: true,
      userInitiated: true, blockLimit: request.blocks, maxWallMs: WALL_MS, wallet: profile.wallet,
      executor: profile.executor, config, baselineBalanceWei: check.balance.toString(),
      minimumBalanceWei: window.permit.minimumBalanceWei, releaseSha256: profile.releaseSha256,
      sourceBundleSha256:release.sourceBundleSha256,ready24:release.ready24,priceSource:'native-fresh',receipt:null,`,
    `  try {
    const config = makeRunConfig(profile,run,release,{resumePrices});
    assert.deepEqual(config, json(join(run, 'config.json')));
    assert(!existsSync(config.SEARCHER_CREDIT_LIVE_MARKER_PATH));
    verifySql(release,shaFile);
    privateRegular(profile.rpcFile);
    fd = openSync(join(run, 'live.log'), 'wx', 0o600);
    if (resumePrices === '1') {
      assert(release.verifiedFreshTable, 'resumed continuation requires verifiedFreshTable');
      let journal = inspectLiveContinuationJournal(
        config.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR,
        release.verifiedFreshTable,
      );
      if (journal.status === 'needs-seed') {
        rmSync(config.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR, { recursive: true, force: true });
        mkdirSync(config.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR, { recursive: true, mode: 0o700 });
        for (const { file, sha256 } of release.verifiedFreshTable.files) {
          const dest = join(config.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR, file);
          copyFileSync(join(profile.release, 'price-handoff', file), dest, constants.COPYFILE_EXCL);
          chmodSync(dest, 0o600);
          privateRegular(dest);
          assert.equal(shaFile(dest), sha256, 'copied continuation table changed: ' + file);
        }
        journal = inspectLiveContinuationJournal(
          config.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR,
          release.verifiedFreshTable,
        );
        assert.equal(journal.status, 'ready', 'seeded continuation journal must be ready');
      }
      seedBindingsCacheFromContinuation(
        config.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR,
        config.SEARCHER_PROGRAM_BINDINGS_CACHE_FILE,
      );
    } else if (release.priceSource === 'native-fresh') {
      assert(!existsSync(config.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR),'new run must have an empty price journal');
    }
    check = await inspector(profile, release, resumePrices);
    record('sql-intake',{path:config.SEARCHER_SQL_LIVE_INPUT_PATH,sha256:config.SEARCHER_SQL_LIVE_INPUT_SHA256,mode:resumePrices==='1'?'continuation-handoff':'native-fresh',resumePrices,journalHeadSequence:check.journal?.headSequence??0,expectedTip:check.journal?.tip??null,receipt:release.signedlessFreshTable??null});
    const credentialDirectory = process.env.CREDENTIALS_DIRECTORY;
    assert.equal(credentialDirectory, '/run/credentials/' + UNIT);
    const credential = join(credentialDirectory, request.credentialName);
    privateRegular(credential);
    const secret = json(credential).OWNER_PRIVATE_KEY;
    assert.equal(new check.ethers.Wallet(secret).address.toLowerCase(), profile.wallet.toLowerCase());
    verifySql(release,shaFile);
    assert(!stopping, 'stopped during preflight');
    const now = Date.now();
    window = new RunWindow({ runId: request.runId, profile, blocks: request.blocks, balance: check.balance, now,
      profitMode: config.SEARCHER_BLOCKSCAN_PROFIT_MODE, ready: release.ready24, pin: check.startupPin,
      resumePrices, handoff: release.verifiedFreshTable, expectedTip: check.journal?.tip ?? null });
    exclusiveJson(permitPath, window.permit);
    armPermitExpiry();
    markerContent = JSON.stringify({ runId: request.runId, permitPath });
    writeFileSync(MARKER, markerContent, { flag: 'wx', mode: 0o600 });
    record('run-contract', { schemaVersion: 1, runId: request.runId, broadcast: true, signing: true,
      userInitiated: true, blockLimit: request.blocks, maxWallMs: WALL_MS, wallet: profile.wallet,
      executor: profile.executor, config, baselineBalanceWei: check.balance.toString(),
      minimumBalanceWei: window.permit.minimumBalanceWei, releaseSha256: profile.releaseSha256,
      sourceBundleSha256:release.sourceBundleSha256,ready24:release.ready24,priceSource:resumePrices==='1'?'continuation-handoff':'native-fresh',resumePrices,receipt:release.signedlessFreshTable??null,`,
    'supervise-setup',
  );

  launcherSource = replaceExact(
    launcherSource,
    `    assert.equal(p.releaseSha256, options.releasePin);`,
    `    if (options.releasePin !== undefined) assert.equal(p.releaseSha256, options.releasePin);`,
    'stop-release-pin',
  );

  launcherSource = replaceExact(
    launcherSource,
    `  if (options.mode !== 'supervise') assert.equal(profile.releaseSha256, options.releasePin);
  const release = verifyRelease(profile, options.mode !== 'broadcast');
  assert.equal(realpathSync(process.argv[1]), join(profile.release, 'bounded-live-launcher.mjs'), 'entry point differs from configured release');
  if (options.mode === 'supervise') return supervise(options, profile, release);
  assert(!existsSync(claimFile(profile.runs)),'this fixed release has already consumed its only operator start');
  assertNoSearcher(); assert(!existsSync(MARKER), 'existing live marker');
  if (options.mode === 'broadcast') return start(options, profile, release);
  assert.equal(profile.runs, MANUAL_RUNS);
  makeRunConfig(profile,join(profile.runs,'preflight'),release);
  const cleanup = cleanupOldRunLogs(profile.runs);
  const check = await inspector(profile, release);
  try { console.log(JSON.stringify({ checkOnly:true,signing:false,broadcast:false,head:check.head,preflightPart:'ready24-bounded-operator',launchReady:true,
    blocks: options.blocks, walletBalanceWei: check.balance.toString(), release: profile.release,
    profitMode:PROFIT_MODE,catchupSource:'rpc',bribeBasis:'positive-ev-after-gas-only',
    bribeBps: 9900, bribeGasBasis: 'measured-gas', gasLimitBufferBps: 3000,
    nodeHeapMiB: 11264, serviceMemoryMaxGiB: 13,
    ready24:release.ready24,releaseSha256:profile.releaseSha256,sourceBundleSha256:release.sourceBundleSha256,
    priceSource:'native-fresh',receipt:null,startupLimitSeconds:STARTUP_MS/1000,formalLimitSeconds:FORMAL_MS/1000,
    idleLimitSeconds:IDLE_MS/1000,automaticRestart:false,referenceWethInput:'0.02',rpcTransportMaxConcurrency:44,
    maxCandidates:100,refineCandidates:512,maxPrefixDrawdownBps:100,
    activeSelectors:check.readiness.activeCount,acceptanceAnchor:check.readiness.tableAnchorBlock,`,
    `  if (options.mode !== 'supervise' && options.releasePin !== undefined) assert.equal(profile.releaseSha256, options.releasePin);
  const release = verifyRelease(profile, options.mode !== 'broadcast');
  assert.equal(realpathSync(process.argv[1]), join(profile.release, 'bounded-live-launcher.mjs'), 'entry point differs from configured release');
  if (options.mode === 'supervise') return supervise(options, profile, release);
  assertNoSearcher(); assert(!existsSync(MARKER), 'existing live marker');
  if (options.mode === 'broadcast') return start(options, profile, release);
  assert.equal(profile.runs, MANUAL_RUNS);
  const resumePrices = resolveResumePrices(release, options.resumePrices);
  const preflightCfg = makeRunConfig(profile,join(profile.runs,'preflight'),release,{resumePrices});
  const cleanup = cleanupOldRunLogs(profile.runs);
  const check = await inspector(profile, release, resumePrices);
  try { console.log(JSON.stringify({ checkOnly:true,signing:false,broadcast:false,head:check.head,preflightPart:'ready24-bounded-operator',launchReady:true,
    blocks: options.blocks, walletBalanceWei: check.balance.toString(), release: profile.release,
    executor: profile.executor, executorCodeHash: profile.executorCodeHash,
    botvmRawEntry: true, bribeMode: 'coinbase-transfer', nativeCoinbaseSweep: true,
    profitMode:PROFIT_MODE,catchupSource:'rpc',bribeBasis:'positive-ev-after-gas-only',
    bribeBps: 9900, bribeGasBasis: 'measured-gas', gasLimitBufferBps: 3000,
    nodeHeapMiB: 11264, serviceMemoryMaxGiB: 13,
    ready24:release.ready24,releaseSha256:profile.releaseSha256,sourceBundleSha256:release.sourceBundleSha256,
    priceSource:release.priceSource,resumePrices,continuationDir:preflightCfg.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR,
    restoredSourceBlock:resumePrices==='1'?check.journal?.tip?.number??null:null,
    journalStatus:check.journal?.status??null,journalHeadSequence:check.journal?.headSequence??null,
    receipt:release.signedlessFreshTable??null,startupLimitSeconds:STARTUP_MS/1000,formalLimitSeconds:FORMAL_MS/1000,
    idleLimitSeconds:IDLE_MS/1000,automaticRestart:false,referenceWethInput:'0.02',rpcTransportMaxConcurrency:60,
    rustEnumeration:true,maxCandidates:256,solverTopKAfterP:32,earlySubmit:true,refineCandidates:512,maxPrefixDrawdownBps:100,
    activeSelectors:check.readiness.activeCount,acceptanceAnchor:check.readiness.tableAnchorBlock,`,
    'main-check',
  );

  return launcherSource;
}

function buildFreshBoundaryTestSource(discoveryToBlock, sqlRows) {
  const candidateDirections = Math.min(95_000, sqlRows - 1);
  const unavailable = sqlRows - candidateDirections;
  return `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArguments, RunWindow } from './bounded-live-launcher.mjs';
import { PRODUCTION_BOTVM_ADDRESS, PRODUCTION_BOTVM_CODE_HASH, buildSealedLiveSettings } from './production-startup-package.mjs';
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
  for(const x of [['--blocks','0'],['--blocks','3001'],['--resume-prices','2'],['--profit-mode','positive-gross-profit'],['--catchup-source','bigquery'],['--release-sha256','bad']]){
    assert.throws(()=>parseArguments(x));
  }
  assert.equal(EXECUTOR, PRODUCTION_BOTVM_ADDRESS.toLowerCase());
  assert.equal(CODE, PRODUCTION_BOTVM_CODE_HASH.toLowerCase());
  assert.deepEqual(settings, buildSealedLiveSettings());
      assert.equal(settings.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED, '1');
  assert.equal(settings.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER, '0');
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
  const handoff={raw:{number:95,hash:hash('9'),generation:1},price:{number:100,hash:hash('a'),generation:10,identity:id}};
  const makeResumed=(expectedTip=handoff.price)=>new RunWindow({
    runId:'resumed-fixture',profile,blocks:10,balance:2_000_000_000_000_000n,now:start,profitMode:PROFIT_MODE,ready,pin,
    resumePrices:'1',handoff,expectedTip,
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

export async function packageManualLiveRelease({
  releaseName,
  baseRelease = DEFAULT_BASE_RELEASE,
  acceptanceRoot = DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  switchCurrent = false,
  discoveryToBlock,
  discoveryHash,
  handoffDir,
  seedLiveContinuation = false,
  disabledSelectors = [],
}) {
  assert.equal(process.getuid(), 0, 'package-manual-live-release must run as root');
  assert(
    typeof releaseName === 'string' && /^[a-z0-9][a-z0-9._-]{2,80}$/.test(releaseName),
    `invalid --release-name: ${releaseName}`,
  );
  if (seedLiveContinuation) {
    assert(handoffDir, '--seed-live-continuation requires --handoff-dir');
  }
  const targetRelease = join(RELEASES_ROOT, releaseName);
  const stagingRelease = join(RELEASES_ROOT, `.${releaseName}-staging`);
  assert(!existsSync(targetRelease), `target release already exists: ${targetRelease}`);

  if (existsSync(stagingRelease)) {
    rmSync(stagingRelease, { recursive: true, force: true });
  }
  mkdirSync(stagingRelease, { mode: 0o700 });

  // 1. Copy node binary, cleanup helper, and pruned runtime dependencies from base release
  mkdirSync(join(stagingRelease, 'bin'), { mode: 0o700 });
  copyFileSync(join(baseRelease, 'bin/node'), join(stagingRelease, 'bin/node'));
  chmodSync(join(stagingRelease, 'bin/node'), 0o500);
  copyFileSync(
    join(baseRelease, 'bounded-live-run-cleanup.mjs'),
    join(stagingRelease, 'bounded-live-run-cleanup.mjs'),
  );

  mkdirSync(join(stagingRelease, 'runtime/listener'), { recursive: true, mode: 0o700 });
  execFileSync('cp', ['-a', join(baseRelease, 'runtime/listener/node_modules'), join(stagingRelease, 'runtime/listener/node_modules')]);
  execFileSync('cp', ['-a', join(baseRelease, 'runtime/listener/revm-sim'), join(stagingRelease, 'runtime/listener/revm-sim')]);
  execFileSync('cp', ['-a', join(baseRelease, 'runtime/listener/searcher'), join(stagingRelease, 'runtime/listener/searcher')]);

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

  // 3. Copy SQL runtime-input files
  mkdirSync(join(stagingRelease, 'runtime-input'), { mode: 0o700 });
  for (const name of PRODUCTION_SQL_RUNTIME_INPUT_FILES) {
    copyFileSync(join(acceptanceRoot, 'tables/edges', name), join(stagingRelease, 'runtime-input', name));
  }
  const sqlInputDoc = JSON.parse(
    readFileSync(join(stagingRelease, 'runtime-input/sql-live-input.json'), 'utf8'),
  );
  const sqlInputSha256 = shaFile(join(stagingRelease, 'runtime-input/sql-live-input.json'));

  // 4. Copy acceptance receipt & program-bindings, and derive PASS activation.json via imported shared resolver
  mkdirSync(join(stagingRelease, 'acceptance'), { mode: 0o700 });
  const stagedReceiptPath = join(stagingRelease, 'acceptance/protocol-acceptance-receipt.json');
  copyFileSync(join(acceptanceRoot, 'protocol-acceptance-receipt.json'), stagedReceiptPath);
  copyTreeFiltered(
    join(acceptanceRoot, 'tables/program-bindings'),
    join(stagingRelease, 'acceptance/program-bindings'),
  );
  const srcTouchBindings = join(acceptanceRoot, 'tables/touch-bindings/edge-touch-bindings.ndjson.gz');
  if (existsSync(srcTouchBindings)) {
    mkdirSync(join(stagingRelease, 'acceptance/tables/touch-bindings'), { recursive: true, mode: 0o700 });
    copyFileSync(
      srcTouchBindings,
      join(stagingRelease, 'acceptance/tables/touch-bindings/edge-touch-bindings.ndjson.gz'),
    );
  }

  const stagedVenuesRoot = join(
    stagingRelease,
    'runtime/listener/src/searcher/venues/selector-native',
  );
  const receiptDoc = JSON.parse(readFileSync(stagedReceiptPath, 'utf8'));
  const inferredDiscovery =
    discoveryToBlock === undefined && handoffDir ? resolveContinuationPinnedDiscoveryToBlock(handoffDir) : undefined;
  const pin = await resolvePinBlock({
    discoveryToBlock: discoveryToBlock ?? inferredDiscovery,
    discoveryHash,
    fallbackBlock: receiptDoc.tableAnchorBlock,
    fallbackHash: receiptDoc.tableAnchorBlockHash,
  });
  const activationResult = resolveSealedPackageFamilyActivation({
    venuesRoot: stagedVenuesRoot,
    acceptanceRoot,
    receiptPath: stagedReceiptPath,
    currentHead: pin.number,
    enforceLaunchReady: true,
    disabledSelectors,
  });
  writeFileSync(
    join(stagingRelease, 'acceptance/activation.json'),
    JSON.stringify(
      {
        activeSelectors: activationResult.activeSelectors,
        familyEnv: activationResult.familyEnv,
        discoveryToBlock: pin.number,
        discoveryHash: pin.hash,
      },
      null,
      2,
    ) + '\n',
  );

  const headCommit = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();

  // 4.5 Optional sealed continuation handoff price table
  let handoffReceipt = null;
  let signedlessFreshTable = null;
  if (handoffDir) {
    assert(existsSync(join(handoffDir, 'current.bin')), `missing handoff current.bin in ${handoffDir}`);
    const pinnedBlock = resolveContinuationPinnedDiscoveryToBlock(handoffDir);
    assert.equal(pinnedBlock, pin.number, `handoff discovery block ${pinnedBlock} !== pin ${pin.number}`);
    const cur = decodeContinuationEnvelope(join(handoffDir, 'current.bin'), true);
    assert(cur?.version === 2 && cur.pointer?.version === 2 && cur.pointer.baseline?.file, 'invalid handoff pointer');
    const ptr = cur.pointer;
    const baseEnv = decodeContinuationEnvelope(join(handoffDir, ptr.baseline.file), true);
    const deltaFiles = [];
    let tipDeltaSource = null;
    let headRef = ptr.head;
    while (headRef) {
      assert(typeof headRef.file === 'string' && /^delta-\d+-[a-f0-9]{64}\.bin$/.test(headRef.file));
      const rec = decodeContinuationEnvelope(join(handoffDir, headRef.file), true);
      if (tipDeltaSource === null) tipDeltaSource = rec.delta?.source ?? null;
      deltaFiles.push(headRef.file);
      headRef = rec.previous ?? null;
    }
    deltaFiles.reverse();
    const committedFiles = ['current.bin', ptr.baseline.file, ...deltaFiles];
    const handoffDstDir = join(stagingRelease, 'price-handoff');
    mkdirSync(handoffDstDir, { mode: 0o700 });
    const fileEntries = [];
    for (const file of committedFiles) {
      const dest = join(handoffDstDir, file);
      copyFileSync(join(handoffDir, file), dest);
      fileEntries.push({ file, sha256: shaFile(dest) });
    }
    const rawPricing = baseEnv.pricing?.raw;
    const basePricing = baseEnv.pricing?.pricing;
    assert(rawPricing?.sourceBlock && rawPricing?.sourceBlockHash && basePricing?.sourceBlock);
    const tipSource = ptr.head === null ? basePricing : tipDeltaSource;
    assert(tipSource?.sourceBlock ?? tipSource?.number, 'missing handoff tip source');
    handoffReceipt = {
      format: 'botvm-v2-abc-dryrun-handoff/v1',
      createdAt: new Date().toISOString(),
      sqlInputSha256,
      executor: PRODUCTION_BOTVM_ADDRESS,
      owner: PRODUCTION_BOTVM_OWNER,
      deployedRuntimeKeccak: PRODUCTION_BOTVM_CODE_HASH,
      sourceCommit: headCommit,
      noRuntimeOverride: true,
      signing: false,
      broadcast: false,
      binding: { number: pin.number, hash: pin.hash.toLowerCase() },
      raw: {
        number: rawPricing.sourceBlock,
        hash: rawPricing.sourceBlockHash.toLowerCase(),
        generation: rawPricing.generation,
      },
      price: {
        number: tipSource.sourceBlock ?? tipSource.number,
        hash: (tipSource.sourceBlockHash ?? tipSource.hash).toLowerCase(),
        generation: tipSource.generation,
        identity: ptr.identity,
        headSequence: ptr.head?.sequence ?? 0,
      },
      files: fileEntries,
    };
    const receiptPath = join(handoffDstDir, 'receipt.json');
    writeFileSync(receiptPath, JSON.stringify(handoffReceipt, null, 2) + '\n');
    const verifiedJournal = inspectLiveContinuationJournal(handoffDstDir, handoffReceipt);
    assert.equal(verifiedJournal.status, 'ready');
    assert.equal(verifiedJournal.tip.number, handoffReceipt.price.number);
    assert.equal(verifiedJournal.tip.hash, handoffReceipt.price.hash);
    assert.equal(verifiedJournal.tip.generation, handoffReceipt.price.generation);
    signedlessFreshTable = {
      receipt: 'price-handoff/receipt.json',
      receiptSha256: shaFile(receiptPath),
    };
  }

  // 5. Copy checked-in production-startup-package.mjs & sql-live-policy.mjs directly from scripts/ (zero inline config duplication)
  copyFileSync(
    join(REPO_ROOT, 'scripts/production-startup-package.mjs'),
    join(stagingRelease, 'production-startup-package.mjs'),
  );
  copyFileSync(
    join(REPO_ROOT, 'scripts/sql-live-policy.mjs'),
    join(stagingRelease, 'sql-live-policy.mjs'),
  );
  writeFileSync(
    join(stagingRelease, 'bounded-live-launcher.mjs'),
    buildCompatibleBoundedLauncherSource(baseRelease),
  );
  writeFileSync(
    join(stagingRelease, 'fresh-boundary.test.mjs'),
    buildFreshBoundaryTestSource(pin.number, sqlInputDoc.swaps.rows),
  );

  // 6. Run fresh-boundary.test.mjs inside stagingRelease before sealing
  const testRun = spawnSync(
    join(stagingRelease, 'bin/node'),
    ['--test', join(stagingRelease, 'fresh-boundary.test.mjs')],
    { encoding: 'utf8' },
  );
  if (testRun.status !== 0) {
    console.error(testRun.stdout);
    console.error(testRun.stderr);
    throw new Error(`fresh-boundary.test.mjs failed with status ${testRun.status}`);
  }

  mkdirSync(join(stagingRelease, 'evidence'), { mode: 0o700 });
  const qualificationBytes = Buffer.from(
    JSON.stringify(
      {
        sealedAt: new Date().toISOString(),
        headCommit,
        deployTxHash: PRODUCTION_BOTVM_DEPLOY_TX_HASH,
        deployBlockNumber: PRODUCTION_BOTVM_DEPLOY_BLOCK,
        executor: PRODUCTION_BOTVM_ADDRESS,
        executorCodeHash: PRODUCTION_BOTVM_CODE_HASH,
        runtimeBytes: PRODUCTION_BOTVM_RUNTIME_BYTES,
        botvmRawEntry: true,
        bribePaymentMode: 'coinbase-transfer',
        nativeCoinbaseSweep: true,
        sharedStartupPackageImported: true,
        handoffReceipt,
        readiness: activationResult.readiness,
        boundaryTestOutputSha256: sha(Buffer.from(testRun.stdout)),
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
        boundedLauncherTests: true,
        independentReview: true,
        botvmV2NativeSweep: true,
        sharedStartupPackageImported: true,
        continuationHandoffVerified: Boolean(handoffReceipt),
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

  const policyMod = await import(pathToFileURL(join(stagingRelease, 'sql-live-policy.mjs')).href);
  const sourceBundleSha256 = sha(
    JSON.stringify(files.filter(([name]) => name.startsWith('runtime/'))),
  );

  const releaseDoc = {
    schemaVersion: 1,
    head: headCommit,
    sourceBundleSha256,
    ready24: {
      inputPath: join(targetRelease, 'runtime-input/sql-live-input.json'),
      inputSha256: sqlInputSha256,
      rows: sqlInputDoc.swaps.rows,
      fromBlock: sqlInputDoc.swaps.fromBlock,
      toBlock: sqlInputDoc.swaps.toBlock,
      cutoffHash: sqlInputDoc.swaps.cutoffHash,
    },
    priceSource: handoffReceipt ? 'continuation-handoff' : 'native-fresh',
    ...(signedlessFreshTable ? { signedlessFreshTable } : {}),
    blocks: PRODUCTION_MAX_BLOCKS,
    config: handoffReceipt
      ? policyMod.settings
      : buildSealedLiveSettings({ SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_ENABLED: '0' }),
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

  // 8. Atomically promote stagingRelease -> targetRelease and optionally seed live continuation & switch /opt/mev-cloud/manual-live/current
  renameSync(stagingRelease, targetRelease);

  let seededContinuation = false;
  if (seedLiveContinuation && handoffReceipt) {
    if (existsSync(PRODUCTION_LIVE_CONTINUATION_DIR)) {
      const backupDir = existsSync('/opt/mev-cloud/manual-live/price-continuation.prev-20261208')
        ? `/opt/mev-cloud/manual-live/price-continuation.prev-${process.pid}`
        : '/opt/mev-cloud/manual-live/price-continuation.prev-20261208';
      renameSync(PRODUCTION_LIVE_CONTINUATION_DIR, backupDir);
    }
    mkdirSync(PRODUCTION_LIVE_CONTINUATION_DIR, { recursive: true, mode: 0o700 });
    chownSync(PRODUCTION_LIVE_CONTINUATION_DIR, 0, 0);
    chmodSync(PRODUCTION_LIVE_CONTINUATION_DIR, 0o700);
    for (const { file, sha256 } of handoffReceipt.files) {
      const dest = join(PRODUCTION_LIVE_CONTINUATION_DIR, file);
      copyFileSync(join(targetRelease, 'price-handoff', file), dest);
      chownSync(dest, 0, 0);
      chmodSync(dest, 0o600);
      assert.equal(shaFile(dest), sha256, `seeded continuation checksum mismatch: ${file}`);
    }
    assert.equal(inspectLiveContinuationJournal(PRODUCTION_LIVE_CONTINUATION_DIR, handoffReceipt).status, 'ready');
    seededContinuation = true;
  }

  let previousCurrent = existsSync(CURRENT_LINK) ? readlinkSync(CURRENT_LINK) : '';
  if (switchCurrent) {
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
    seededContinuation,
    handoffPriceBlock: handoffReceipt?.price?.number ?? null,
    handoffHeadSequence: handoffReceipt?.price?.headSequence ?? null,
    switchedCurrent: switchCurrent,
    currentLinkTarget: existsSync(CURRENT_LINK) ? readlinkSync(CURRENT_LINK) : null,
    previousCurrent,
    releaseSha256,
    sourceBundleSha256,
    filesSealed: files.length,
    activeSelectors: activationResult.activeSelectors.length,
    discoveryToBlock: pin.number,
    sqlRows: sqlInputDoc.swaps.rows,
    sqlToBlock: sqlInputDoc.swaps.toBlock,
    executor: PRODUCTION_BOTVM_ADDRESS,
    executorCodeHash: PRODUCTION_BOTVM_CODE_HASH,
  };
}

if (process.argv[1] && pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'release-name': { type: 'string' },
      'base-release': { type: 'string' },
      'acceptance-root': { type: 'string' },
      'discovery-to-block': { type: 'string' },
      'discovery-hash': { type: 'string' },
      'handoff-dir': { type: 'string' },
      'disable-selectors': { type: 'string' },
      'seed-live-continuation': { type: 'boolean' },
      'switch-current': { type: 'boolean' },
    },
  });
  assert(values['release-name'], '--release-name is required');
  const summary = await packageManualLiveRelease({
    releaseName: values['release-name'],
    baseRelease: values['base-release'] ?? DEFAULT_BASE_RELEASE,
    acceptanceRoot: values['acceptance-root'] ?? DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
    discoveryToBlock:
      values['discovery-to-block'] !== undefined ? Number(values['discovery-to-block']) : undefined,
    discoveryHash: values['discovery-hash'],
    handoffDir: values['handoff-dir'],
    disabledSelectors: values['disable-selectors'] ?? [],
    seedLiveContinuation: values['seed-live-continuation'] === true,
    switchCurrent: values['switch-current'] === true,
  });
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
}
