// Self-contained SQL-policy bounded live launcher for sealed manual-live releases.
// Supports --strategy blockscan|backrun with shared EV/permit/wallet-breaker/credit-marker guards.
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
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { cleanupOldRunLogs, MANUAL_RUNS } from './bounded-live-run-cleanup.mjs';
import {
  PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX,
  PRODUCTION_BOTVM_V3_FAST_OPCODES_MAGIC_HEX,
} from './production-startup-package.mjs';
import {
  RELEASE,
  CONTINUATION_DIR,
  BLOCKS,
  PROFIT_MODE,
  STRATEGIES,
  permitModeForStrategy,
  STARTUP_MS,
  FORMAL_MS,
  IDLE_MS,
  SqlPublications,
  assertTaskProfile,
  verifySql,
  verifyAcceptedFamilies,
  configFor,
  handoffFor,
  inspectLiveContinuationJournal,
  seedBindingsCacheFromContinuation,
} from './sql-live-policy.mjs';

const DEFAULT_PROFILE = join(RELEASE, 'profile.json');
const UNIT = 'mev-manual-bounded-live.service';
const MARKER = '/opt/MEV/.deploy-live';
const MAX_WALLET = 200000000000000000n;
const RESERVE = 500000000000000n;
const WALL_MS = STARTUP_MS + FORMAL_MS;

export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function shaFile(file) {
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

const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
const exclusiveJson = (file, value) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const writeAtomic = (file, value) => {
  const next = file + '.' + randomUUID();
  exclusiveJson(next, value);
  renameSync(next, file);
};

export function readMemoryState() {
  const state = { observedAt: new Date().toISOString() };
  try {
    const text = readFileSync('/proc/meminfo', 'utf8');
    for (const [field, name] of [
      ['MemTotal', 'hostTotalBytes'],
      ['MemAvailable', 'hostAvailableBytes'],
    ]) {
      const match = text.match(new RegExp('^' + field + ':\\s+(\\d+) kB', 'm'));
      if (match) state[name] = Number(match[1]) * 1024;
    }
    const group = readFileSync('/proc/self/cgroup', 'utf8')
      .split('\n')
      .find((line) => line.startsWith('0::'));
    if (group) {
      const root = '/sys/fs/cgroup' + group.slice(3);
      for (const name of ['current', 'max', 'peak']) {
        try {
          state['cgroup_' + name] = readFileSync(root + '/memory.' + name, 'utf8').trim();
        } catch {}
      }
      state.events = Object.fromEntries(
        readFileSync(root + '/memory.events', 'utf8')
          .trim()
          .split('\n')
          .map((line) => {
            const [key, value] = line.split(/\s+/);
            return [key, Number(value)];
          }),
      );
    }
  } catch {
    /* Partial or missing resource evidence is explicitly unknown. */
  }
  return state;
}

export function classifyStopReason(reason, baseline, current) {
  return Number.isSafeInteger(baseline.events?.oom_kill) &&
    Number.isSafeInteger(current.events?.oom_kill) &&
    current.events.oom_kill > baseline.events.oom_kill
    ? 'memory_oom_kill'
    : reason;
}

export function failureEvidence(error, phase) {
  const code = error?.code;
  const status = error?.status ?? error?.response?.status;
  // No raw error text: provider errors can embed URLs, payloads or credentials.
  return {
    phase,
    name: typeof error?.name === 'string' ? error.name.slice(0, 80) : 'UnknownError',
    code:
      typeof code === 'number' || (typeof code === 'string' && /^[A-Z0-9_\-]{1,80}$/.test(code))
        ? code
        : null,
    httpStatus: Number.isInteger(status) ? status : null,
  };
}

export const RENEW_RPC_DEADLINE_MS = 8000;
export const RENEW_RETRY_MS = 1000;
export const RENEW_INTERVAL_MS = 3000;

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
    throw Object.assign(new Error(aborted ? 'wallet balance deadline' : 'wallet balance transport'), {
      code: aborted ? 'TIMEOUT' : 'TRANSPORT',
    });
  }
  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      /* already released */
    }
    throw Object.assign(new Error('wallet balance http status'), {
      code: 'HTTP_' + response.status,
      httpStatus: response.status,
    });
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

export function retryableBalanceFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return (
    code === 'TIMEOUT' ||
    code === 'TRANSPORT' ||
    code === 'RPC_ERROR' ||
    code === 'HTTP_429' ||
    /^HTTP_5\d\d$/.test(code)
  );
}

export function recordRenewal(run, value) {
  try {
    appendFileSync(join(run, 'renewals.jsonl'), JSON.stringify(value) + '\n');
  } catch {}
}

export function parseArguments(args) {
  let mode = 'check';
  let blocks = BLOCKS;
  let profile = DEFAULT_PROFILE;
  let run;
  let releasePin;
  let resumePrices;
  let strategy;
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    assert(!seen.has(key), 'duplicate option');
    seen.add(key);
    if (['--check', '--broadcast', '--status', '--stop', '--supervise'].includes(key)) {
      assert(mode === 'check' && !seen.has('mode'), 'one mode only');
      seen.add('mode');
      mode = key.slice(2);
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
    } else if (key === '--strategy') {
      strategy = args[++i];
      assert(STRATEGIES.includes(strategy), 'strategy must be blockscan or backrun');
    } else if (key === '--profile') {
      profile = args[++i];
    } else if (key === '--run') {
      run = args[++i];
    } else {
      throw new Error('unknown option');
    }
  }
  assert(Number.isSafeInteger(blocks) && blocks >= 1 && blocks <= BLOCKS, 'block limit must be 1..3000');
  assert.equal(profile, DEFAULT_PROFILE);
  assert(resumePrices === undefined || ['check', 'broadcast'].includes(mode), 'resume-prices is a start/check option');
  assert(strategy === undefined || ['check', 'broadcast'].includes(mode), 'strategy is a start/check option');
  assert(mode === 'supervise' ? typeof run === 'string' && isAbsolute(run) : run === undefined, 'invalid run option');
  return { mode, blocks, profile, run, releasePin, resumePrices, strategy };
}

export function resolveResumePrices(release, requestedResumePrices) {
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
  constructor({
    runId,
    profile,
    blocks,
    balance,
    now,
    profitMode,
    ready,
    pin,
    resumePrices = '0',
    handoff = null,
    expectedTip = null,
    strategy = 'blockscan',
  }) {
    assert(Number.isSafeInteger(blocks) && blocks >= 1 && blocks <= BLOCKS);
    assert.equal(profitMode, PROFIT_MODE);
    assert(STRATEGIES.includes(strategy), 'invalid strategy');
    assert(balance > 2n * RESERVE && balance <= MAX_WALLET, 'wallet outside bounded range');
    this.blocks = blocks;
    this.first = null;
    this.last = null;
    this.pendingHead = null;
    this.evidence = new SqlPublications(now, ready, pin, { resumePrices, handoff, expectedTip });
    this.permit = {
      schemaVersion: 1,
      runId,
      mode: permitModeForStrategy(strategy),
      profitMode,
      wallet: profile.wallet,
      executor: profile.executor,
      chainId: 1,
      status: 'pending',
      firstTargetBlock: 1,
      lastTargetBlock: blocks,
      maxBlocks: blocks,
      startedAtMs: now,
      deadlineAtMs: now + WALL_MS,
      validUntilMs: now + 30000,
      baselineBalanceWei: balance.toString(),
      minimumBalanceWei: ((balance + 1n) / 2n).toString(),
      maxWalletWei: MAX_WALLET.toString(),
    };
  }

  renew(now, balance) {
    assert(this.permit.status !== 'stopped');
    assert(now >= this.permit.startedAtMs && now < this.permit.deadlineAtMs, 'wall limit');
    assert(now < this.permit.validUntilMs, 'permit expired');
    assert(balance >= BigInt(this.permit.minimumBalanceWei) && balance <= MAX_WALLET, 'wallet circuit breaker');
    this.evidence.checkClock(now);
    this.permit.validUntilMs = Math.min(now + 30000, this.permit.deadlineAtMs);
    return { ...this.permit };
  }

  observe(line, now) {
    const obs = this.evidence.observe(line, now);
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

  confirmHead(proposal, canonicalHead, now) {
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

  stop() {
    this.permit.status = 'stopped';
    this.permit.validUntilMs = 0;
    return { ...this.permit };
  }
}

function privateRegular(file) {
  const info = lstatSync(file);
  assert(
    info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && (info.mode & 0o077) === 0,
    'private regular file required',
  );
}

function assertStartDisk(runs) {
  const disk = statfsSync(runs);
  assert(disk.bavail * disk.bsize >= 4 * 1024 ** 3, 'at least 4 GiB free required');
}

function verifyRelease(profile, checkDisk = true) {
  assert.equal(profile.schemaVersion, 1);
  assert.equal(profile.chainId, 1);
  assert(/^0x[0-9a-f]{40}$/i.test(profile.wallet) && /^0x[0-9a-f]{40}$/i.test(profile.executor));
  assert(/^0x[0-9a-f]{64}$/i.test(profile.executorCodeHash));
  for (const key of ['release', 'runs', 'node', 'rpcFile']) assert(isAbsolute(profile[key]));
  assert.equal(realpathSync(profile.release), profile.release, 'release path must be physical');
  const release = json(join(profile.release, 'release.json'));
  assert.equal(sha(readFileSync(join(profile.release, 'release.json'))), profile.releaseSha256, 'release manifest changed');
  assertTaskProfile(profile, release);
  for (const [path, expected] of release.files) {
    assert(!isAbsolute(path) && !path.split('/').includes('..'));
    const file = join(profile.release, path);
    const digest = lstatSync(file).isSymbolicLink() ? sha(Buffer.from(readlinkSync(file))) : shaFile(file);
    assert.equal(digest, expected, 'release file changed: ' + path);
  }
  const checks = json(join(profile.release, 'checks.json'));
  assert.equal(checks.passed, true, 'release checks incomplete');
  for (const flag of [
    'ready24Input',
    'frozenRuntimeIdentity',
    'coldStartGateTests',
    'boundedLauncherTests',
    'independentReview',
    'botvmV2NativeSweep',
    'sharedStartupPackageImported',
  ]) {
    assert.equal(checks[flag], true, 'required release check: ' + flag);
  }
  assert(!Object.hasOwn(release, 'verifiedFreshTable'));
  const verifiedFreshTable = handoffFor(release, shaFile);
  if (release.priceSource === 'continuation-handoff') {
    assert.equal(checks.continuationHandoffVerified, true, 'required release check: continuationHandoffVerified');
    assert(verifiedFreshTable, 'sealed continuation handoff table is required');
  } else {
    assert(!Object.hasOwn(release, 'signedlessFreshTable'), 'native-fresh release cannot carry a prebuilt price table');
  }
  if (checkDisk) assertStartDisk(profile.runs);
  return { ...release, verifiedFreshTable };
}

function assertNoSearcher() {
  for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    let cmd;
    try {
      cmd = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').join(' ');
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') continue;
      throw error;
    }
    assert(!/(?:src|dist)\/searcher\/(?:main|index)\.(?:ts|js)/.test(cmd), 'another searcher is running');
  }
}

async function inspector(profile, release, resumePrices = '0') {
  privateRegular(profile.rpcFile);
  const endpoint = json(profile.rpcFile).MAINNET_RPC_URL;
  assert(typeof endpoint === 'string' && endpoint.length > 0);
  const ethers = await import(
    pathToFileURL(join(profile.release, 'runtime/listener/node_modules/ethers/lib.esm/index.js')).href
  );
  const req = new ethers.FetchRequest(endpoint);
  req.timeout = 20000;
  const provider = new ethers.JsonRpcProvider(req);
  try {
    assert.equal(BigInt(await provider.send('eth_chainId', [])), 1n);
    const head = await provider.getBlock('latest');
    assert(head?.hash);
    const readiness = await verifyAcceptedFamilies(head.number);
    const a = json(join(RELEASE, 'acceptance/activation.json'));
    assert(head.number >= a.discoveryToBlock, 'startup pin is ahead of the head');
    const anchors = new Map([[release.ready24.toBlock, release.ready24.cutoffHash]]);
    if (anchors.has(a.discoveryToBlock)) {
      assert.equal(anchors.get(a.discoveryToBlock).toLowerCase(), a.discoveryHash.toLowerCase());
    }
    anchors.set(a.discoveryToBlock, a.discoveryHash);
    if (release.verifiedFreshTable) {
      for (const anchor of [
        release.verifiedFreshTable.binding,
        release.verifiedFreshTable.raw,
        release.verifiedFreshTable.price,
      ]) {
        assert(head.number >= anchor.number, 'handoff anchor is ahead of the head');
        if (anchors.has(anchor.number)) {
          assert.equal(anchors.get(anchor.number).toLowerCase(), anchor.hash.toLowerCase());
        }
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
        assert.equal(
          tipBlk?.hash?.toLowerCase(),
          journal.tip.hash.toLowerCase(),
          'continuation journal tip reorged at ' + journal.tip.number,
        );
      }
    }
    const pin = { blockHash: head.hash, requireCanonical: true };
    const [code, owner, balance] = await Promise.all([
      provider.send('eth_getCode', [profile.executor, pin]),
      provider.send('eth_call', [{ to: profile.executor, data: '0x8da5cb5b' }, pin]),
      provider.send('eth_getBalance', [profile.wallet, pin]),
    ]);
    assert.equal(ethers.keccak256(code), profile.executorCodeHash, 'deployed executor changed');
    assert(
      code.toLowerCase().includes(PRODUCTION_BOTVM_NATIVE_SWEEP_MAGIC_HEX),
      'deployed executor missing BotVM v2/v3 native 0x10 sweep',
    );
    assert(
      code.toLowerCase().includes(PRODUCTION_BOTVM_V3_FAST_OPCODES_MAGIC_HEX),
      'deployed executor missing BotVM v3 0x11/0x12 fast opcodes',
    );
    assert.equal(
      ethers.AbiCoder.defaultAbiCoder().decode(['address'], owner)[0].toLowerCase(),
      profile.wallet.toLowerCase(),
      'owner mismatch',
    );
    assert(BigInt(balance) > 2n * RESERVE && BigInt(balance) <= MAX_WALLET, 'wallet outside bounded range');
    return {
      provider,
      endpoint,
      ethers,
      balance: BigInt(balance),
      head: head.number,
      readiness,
      journal,
      startupPin: { number: a.discoveryToBlock, hash: a.discoveryHash },
    };
  } catch (error) {
    provider.destroy();
    throw error;
  }
}

async function receiveKey() {
  // Only the user-operated client invokes this mode. Never put credentials in argv or output.
  let input = '';
  for await (const data of process.stdin) {
    input += data;
    assert(input.length <= 1024, 'credential input too large');
  }
  const value = JSON.parse(input);
  const keys = Object.keys(value).sort();
  assert(
    keys.length === 2
      ? keys.join() === 'OWNER_PRIVATE_KEY,confirmation'
      : keys.join() === 'MEV_BLOCKER_KEY,OWNER_PRIVATE_KEY,confirmation',
    'unexpected credential fields',
  );
  assert.equal(value.confirmation, 'human-start');
  assert(/^0x[0-9a-f]{64}$/i.test(value.OWNER_PRIVATE_KEY), 'invalid key format');
  if (value.MEV_BLOCKER_KEY !== undefined) {
    assert(/^0x[0-9a-f]{32,128}$/i.test(value.MEV_BLOCKER_KEY), 'invalid MEV Blocker key format');
  }
  return {
    owner: value.OWNER_PRIVATE_KEY,
    ...(value.MEV_BLOCKER_KEY === undefined ? {} : { mevBlocker: value.MEV_BLOCKER_KEY }),
  };
}

async function start(options, profile, release) {
  assert.equal(process.getuid(), 0, 'root required');
  assert.equal(profile.runs, MANUAL_RUNS, 'cleanup is limited to the manual-live runs directory');
  const strategy = options.strategy ?? 'blockscan';
  const resumePrices = resolveResumePrices(release, options.resumePrices);
  makeRunConfig(profile, join(profile.runs, 'preflight'), release, { resumePrices, strategy });
  assertNoSearcher();
  assert(!existsSync(MARKER), 'existing live marker: review active owner first');
  const check = await inspector(profile, release, resumePrices);
  try {
    const received = await receiveKey();
    const key = received.owner;
    assert.equal(new check.ethers.Wallet(key).address.toLowerCase(), profile.wallet.toLowerCase(), 'signer mismatch');
    assert(strategy !== 'backrun' || received.mevBlocker !== undefined, 'backrun strategy requires MEV_BLOCKER_KEY');
    assertNoSearcher();
    assert(!existsSync(MARKER), 'existing live marker');
    const service = spawnSync('/usr/bin/systemctl', ['show', UNIT, '-p', 'MainPID', '-p', 'ActiveState'], {
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(service.status, 0, 'cannot establish previous service state');
    assert(
      service.stdout.split('\n').includes('MainPID=0') &&
        service.stdout.split('\n').includes('ActiveState=inactive'),
      'previous service is not inactive',
    );
    const runId = 'live-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
    const run = join(profile.runs, runId);
    mkdirSync(run, { mode: 0o700 });
    const disk = statfsSync(profile.runs);
    const cleanup = cleanupOldRunLogs(profile.runs, run, { apply: disk.bavail * disk.bsize < 4 * 1024 ** 3 });
    console.log(
      JSON.stringify({
        oldRunCleanup: true,
        deletedFiles: cleanup.deletedFiles,
        deletedBytes: cleanup.deletedBytes,
        deletedAllocatedBytes: cleanup.deletedAllocatedBytes,
        audit: cleanup.audit,
      }),
    );
    assertStartDisk(profile.runs);
    const credential = '/run/' + runId + '.credential.json';
    exclusiveJson(credential, {
      OWNER_PRIVATE_KEY: key,
      ...(strategy === 'backrun' ? { MEV_BLOCKER_KEY: received.mevBlocker } : {}),
    });
    try {
      exclusiveJson(join(run, 'request.json'), {
        schemaVersion: 1,
        runId,
        profilePath: options.profile,
        profileSha256: sha(readFileSync(options.profile)),
        releaseSha256: profile.releaseSha256,
        blocks: options.blocks,
        resumePrices,
        profitMode: PROFIT_MODE,
        strategy,
        inputSha256: release.ready24.inputSha256,
        catchupSource: 'rpc',
        credentialName: 'owner',
        userInitiated: true,
        requestedAt: new Date().toISOString(),
      });
      exclusiveJson(join(run, 'config.json'), makeRunConfig(profile, run, release, { resumePrices, strategy }));
      const result = spawnSync(
        '/usr/bin/systemd-run',
        [
          '--quiet',
          '--collect',
          '--unit=' + UNIT,
          '--property=Restart=no',
          '--property=Type=exec',
          '--property=RuntimeMaxSec=43200',
          '--property=TimeoutStopSec=75',
          '--property=KillMode=control-group',
          '--property=UMask=0077',
          '--property=MemoryMax=13G',
          '--property=MemorySwapMax=0',
          '--property=OOMScoreAdjust=-900',
          '--property=LoadCredential=owner:' + credential,
          profile.node,
          join(profile.release, 'bounded-live-launcher.mjs'),
          '--supervise',
          '--profile',
          options.profile,
          '--run',
          run,
        ],
        { encoding: 'utf8', timeout: 15000 },
      );
      assert.equal(result.status, 0, 'supervisor did not start');
      console.log(
        JSON.stringify({
          requested: true,
          unit: UNIT,
          run,
          blocks: options.blocks,
          resumePrices,
          strategy,
          permitMode: permitModeForStrategy(strategy),
          automaticRestart: false,
        }),
      );
    } finally {
      if (existsSync(credential)) unlinkSync(credential);
    }
  } finally {
    check.provider.destroy();
  }
}

async function supervise(options, profile, release) {
  const run = options.run;
  assert.equal(dirname(run), profile.runs);
  assert.equal(realpathSync(run), run);
  const request = json(join(run, 'request.json'));
  assert.equal(request.profileSha256, sha(readFileSync(options.profile)));
  assert.equal(request.releaseSha256, profile.releaseSha256);
  assert.equal(request.credentialName, 'owner');
  assert.equal(join(profile.runs, request.runId), run);
  const strategy = request.strategy ?? 'blockscan';
  assert(STRATEGIES.includes(strategy), 'invalid strategy');
  const resumePrices = resolveResumePrices(release, request.resumePrices);
  assert(request.resumePrices === undefined || request.resumePrices === resumePrices, 'resumePrices mismatch');
  assert.equal(request.userInitiated, true);
  assert(Number.isSafeInteger(request.blocks) && request.blocks >= 1 && request.blocks <= BLOCKS);
  assert.equal(request.profitMode, PROFIT_MODE);
  assert.equal(request.catchupSource, 'rpc');
  assert.equal(request.inputSha256, release.ready24.inputSha256);
  assert(!existsSync(join(run, 'run-contract.json')), 'a run cannot be started twice');
  assertNoSearcher();
  assert(!existsSync(MARKER), 'existing live marker');

  let child;
  let check;
  let window;
  let timer;
  let hardTimer;
  let killTimer;
  let expiryTimer;
  let fd;
  let markerContent;
  let stopping = false;
  let reason = null;
  let stopDetails = null;
  let headVerifyInFlight = false;
  const memoryBaseline = readMemoryState();
  const permitPath = join(run, 'permit.json');
  const record = (name, value) => exclusiveJson(join(run, name + '.json'), value);
  const stop = (why) => {
    if (stopping) return;
    stopping = true;
    const memory = readMemoryState();
    reason = classifyStopReason(why, memoryBaseline, memory);
    let revokeFailed = false;
    try {
      if (window) writeAtomic(permitPath, window.stop());
    } catch {
      revokeFailed = true;
      try {
        unlinkSync(permitPath);
      } catch {
        /* child killed immediately below */
      }
    }
    try {
      child?.kill(revokeFailed ? 'SIGKILL' : 'SIGTERM');
    } catch {
      /* already gone */
    }
    try {
      record('stop-reason', { reason, requestedReason: why, details: stopDetails, memoryBaseline, memory });
    } catch {}
    killTimer = setTimeout(() => {
      try {
        child?.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }, 60000);
  };
  const onSignal = (signal) => {
    stopDetails = { phase: 'supervisor_signal', signal: signal ?? null };
    stop('supervisor_signal');
  };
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
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  try {
    const config = makeRunConfig(profile, run, release, { resumePrices, strategy });
    assert.deepEqual(config, json(join(run, 'config.json')));
    assert(!existsSync(config.SEARCHER_CREDIT_LIVE_MARKER_PATH));
    verifySql(release, shaFile);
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
      assert(!existsSync(config.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR), 'new run must have an empty price journal');
    }
    check = await inspector(profile, release, resumePrices);
    record('sql-intake', {
      path: config.SEARCHER_SQL_LIVE_INPUT_PATH,
      sha256: config.SEARCHER_SQL_LIVE_INPUT_SHA256,
      mode: resumePrices === '1' ? 'continuation-handoff' : 'native-fresh',
      resumePrices,
      strategy,
      journalHeadSequence: check.journal?.headSequence ?? 0,
      expectedTip: check.journal?.tip ?? null,
      receipt: release.signedlessFreshTable ?? null,
    });
    const credentialDirectory = process.env.CREDENTIALS_DIRECTORY;
    assert.equal(credentialDirectory, '/run/credentials/' + UNIT);
    const credential = join(credentialDirectory, request.credentialName);
    privateRegular(credential);
    const credentialValue = json(credential);
    const secret = credentialValue.OWNER_PRIVATE_KEY;
    const mevBlockerKey = strategy === 'backrun' ? credentialValue.MEV_BLOCKER_KEY : undefined;
    assert(strategy !== 'backrun' || typeof mevBlockerKey === 'string', 'backrun strategy requires MEV_BLOCKER_KEY');
    assert.equal(new check.ethers.Wallet(secret).address.toLowerCase(), profile.wallet.toLowerCase());
    verifySql(release, shaFile);
    assert(!stopping, 'stopped during preflight');
    const now = Date.now();
    window = new RunWindow({
      runId: request.runId,
      profile,
      blocks: request.blocks,
      balance: check.balance,
      now,
      profitMode: config.SEARCHER_BLOCKSCAN_PROFIT_MODE,
      ready: release.ready24,
      pin: check.startupPin,
      resumePrices,
      handoff: release.verifiedFreshTable,
      expectedTip: check.journal?.tip ?? null,
      strategy,
    });
    exclusiveJson(permitPath, window.permit);
    armPermitExpiry();
    markerContent = JSON.stringify({ runId: request.runId, permitPath });
    writeFileSync(MARKER, markerContent, { flag: 'wx', mode: 0o600 });
    record('run-contract', {
      schemaVersion: 1,
      runId: request.runId,
      broadcast: true,
      signing: true,
      userInitiated: true,
      blockLimit: request.blocks,
      maxWallMs: WALL_MS,
      wallet: profile.wallet,
      executor: profile.executor,
      strategy,
      permitMode: window.permit.mode,
      config,
      baselineBalanceWei: check.balance.toString(),
      minimumBalanceWei: window.permit.minimumBalanceWei,
      releaseSha256: profile.releaseSha256,
      sourceBundleSha256: release.sourceBundleSha256,
      ready24: release.ready24,
      priceSource: resumePrices === '1' ? 'continuation-handoff' : 'native-fresh',
      resumePrices,
      receipt: release.signedlessFreshTable ?? null,
      createdAt: new Date(now).toISOString(),
    });
    const env = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      ...config,
      MAINNET_RPC_URL: check.endpoint,
      OWNER_PRIVATE_KEY: secret,
      ...(mevBlockerKey === undefined ? {} : { MEV_BLOCKER_KEY: mevBlockerKey }),
      SEARCHER_RUNTIME_COMMIT: release.head,
    };
    child = spawn(
      profile.node,
      ['--expose-gc', '--max-old-space-size=11264', '--max-semi-space-size=128', '--import', 'tsx', 'src/searcher/main.ts'],
      { cwd: join(profile.release, 'runtime/listener'), env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    record('process', { pid: child.pid, unit: UNIT, strategy, startedAt: new Date().toISOString() });
    const redact = (line) =>
      (mevBlockerKey === undefined ? line : line.replaceAll(mevBlockerKey, '[MEV_BLOCKER_KEY_REDACTED]'))
        .replaceAll(secret, '[KEY_REDACTED]')
        .replaceAll(check.endpoint, '[RPC_REDACTED]')
        .replace(/https?:\/\/[^\s"<>]+/g, '[URL_REDACTED]');
    for (const input of [child.stdout, child.stderr]) {
      createInterface({ input }).on('line', (line) => {
        try {
          writeFileSync(fd, redact(line) + '\n');
          if (checkPermitExpiry()) return;
          const observed = window.observe(line, Date.now());
          if (observed?.verifyHead && !headVerifyInFlight) {
            headVerifyInFlight = true;
            const proposal = observed.verifyHead;
            check.provider.getBlock('latest').then(
              (latest) => {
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
              (error) => {
                headVerifyInFlight = false;
                if (stopping) return;
                stopDetails = { ...failureEvidence(error, 'fetch_canonical_head'), proposal };
                stop('observer_failed');
              },
            );
          }
          if (observed?.completed) stop('completed_source_window');
        } catch (error) {
          stopDetails = { ...failureEvidence(error, 'observe_searcher_output'), lineSha256: sha(redact(line)) };
          stop('observer_failed');
        }
      });
    }

    const renew = async () => {
      let phase = 'node_marker';
      const startedAt = Date.now();
      try {
        if (checkPermitExpiry()) return;
        try {
          writeAtomic(join(run, 'health.json'), readMemoryState());
        } catch {}
        assert.equal(readFileSync(MARKER, 'utf8'), markerContent);
        phase = 'credit_marker';
        assert(!existsSync(config.SEARCHER_CREDIT_LIVE_MARKER_PATH));
        phase = 'disk_space';
        const disk = statfsSync(run);
        assert(disk.bavail * disk.bsize >= 2 * 1024 ** 3);
        phase = 'wallet_balance_rpc';
        const rpcStartedAt = Date.now();
        let balance;
        try {
          balance = await readWalletBalance(check.endpoint, profile.wallet, RENEW_RPC_DEADLINE_MS);
        } catch (error) {
          if (stopping) return;
          const retryable = retryableBalanceFailure(error);
          recordRenewal(run, {
            at: new Date().toISOString(),
            phase,
            ok: false,
            retryable,
            rpcElapsedMs: Date.now() - rpcStartedAt,
            deadlineMs: RENEW_RPC_DEADLINE_MS,
            evidence: failureEvidence(error, phase),
          });
          if (!retryable) {
            stopDetails = failureEvidence(error, phase);
            stop('renewal_safety_failed');
            return;
          }
          if (checkPermitExpiry()) return;
          timer = setTimeout(renew, RENEW_RETRY_MS);
          return;
        }
        recordRenewal(run, {
          at: new Date().toISOString(),
          phase,
          ok: true,
          rpcElapsedMs: Date.now() - rpcStartedAt,
          deadlineMs: RENEW_RPC_DEADLINE_MS,
        });
        if (checkPermitExpiry()) return;
        phase = 'permit_limits';
        const permit = window.renew(Date.now(), balance);
        phase = 'permit_write';
        writeAtomic(permitPath, permit);
        armPermitExpiry();
        recordRenewal(run, {
          at: new Date().toISOString(),
          phase: 'renewed',
          ok: true,
          elapsedMs: Date.now() - startedAt,
          validUntilMs: permit.validUntilMs,
        });
        timer = setTimeout(renew, RENEW_INTERVAL_MS);
      } catch (error) {
        if (stopping) return;
        stopDetails = failureEvidence(error, phase);
        stop('renewal_safety_failed');
      }
    };
    timer = setTimeout(renew, RENEW_INTERVAL_MS);
    hardTimer = setTimeout(() => stop('wall_limit'), WALL_MS);
    const ended = await new Promise((resolveResult, reject) => {
      child.once('close', (code, signal) => resolveResult({ code, signal }));
      child.once('error', reject);
    });
    if (!stopping) stopDetails = { phase: 'searcher_exit', ...ended };
    stop(reason ?? (ended.signal ? 'searcher_signal' : 'searcher_exited'));
    record('ended', {
      ...ended,
      reason,
      details: stopDetails,
      first: window.first,
      last: window.last,
      strategy,
      at: new Date().toISOString(),
    });
    if (reason !== 'completed_source_window') process.exitCode = 1;
  } catch (error) {
    if (!stopping) stopDetails = failureEvidence(error, 'supervisor');
    stop('supervisor_failed');
    if (!existsSync(join(run, 'ended.json'))) {
      record('ended', { reason, details: stopDetails, strategy, at: new Date().toISOString() });
    }
    process.exitCode = 1;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await new Promise((done) => {
        const timeout = setTimeout(done, 2000);
        child.once('close', () => {
          clearTimeout(timeout);
          done();
        });
      });
    }
    clearTimeout(timer);
    clearTimeout(hardTimer);
    clearTimeout(killTimer);
    clearTimeout(expiryTimer);
    check?.provider.destroy();
    if (markerContent && existsSync(MARKER) && readFileSync(MARKER, 'utf8') === markerContent) unlinkSync(MARKER);
    if (fd !== undefined) closeSync(fd);
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  }
}

export async function main(args) {
  const options = parseArguments(args);
  if (options.mode === 'stop') {
    const p = json(options.profile);
    if (options.releasePin !== undefined) assert.equal(p.releaseSha256, options.releasePin);
    const result = spawnSync('/usr/bin/systemctl', ['stop', UNIT], { stdio: 'ignore', timeout: 90000 });
    assert.equal(result.status, 0, 'stop failed');
    console.log('Stopped the bounded session; no next run scheduled.');
    return;
  }
  if (options.mode === 'status') {
    const result = spawnSync('/usr/bin/systemctl', ['show', UNIT, '-p', 'ActiveState', '-p', 'SubState', '-p', 'MainPID'], {
      encoding: 'utf8',
    });
    console.log(result.stdout.trim());
    return;
  }
  const profile = json(options.profile);
  if (options.mode !== 'supervise' && options.releasePin !== undefined) {
    assert.equal(profile.releaseSha256, options.releasePin);
  }
  const release = verifyRelease(profile, options.mode !== 'broadcast');
  assert.equal(
    realpathSync(process.argv[1]),
    join(profile.release, 'bounded-live-launcher.mjs'),
    'entry point differs from configured release',
  );
  if (options.mode === 'supervise') return supervise(options, profile, release);
  assertNoSearcher();
  assert(!existsSync(MARKER), 'existing live marker');
  if (options.mode === 'broadcast') return start(options, profile, release);
  assert.equal(profile.runs, MANUAL_RUNS);
  const strategy = options.strategy ?? 'blockscan';
  const resumePrices = resolveResumePrices(release, options.resumePrices);
  const preflightCfg = makeRunConfig(profile, join(profile.runs, 'preflight'), release, { resumePrices, strategy });
  const cleanup = cleanupOldRunLogs(profile.runs);
  const check = await inspector(profile, release, resumePrices);
  try {
    console.log(
      JSON.stringify({
        checkOnly: true,
        signing: false,
        broadcast: false,
        head: check.head,
        preflightPart: 'ready24-bounded-operator',
        launchReady: true,
        blocks: options.blocks,
        strategy,
        permitMode: permitModeForStrategy(strategy),
        walletBalanceWei: check.balance.toString(),
        release: profile.release,
        executor: profile.executor,
        executorCodeHash: profile.executorCodeHash,
        botvmRawEntry: true,
        bribeMode: 'coinbase-transfer',
        nativeCoinbaseSweep: true,
        profitMode: PROFIT_MODE,
        catchupSource: 'rpc',
        bribeBasis: 'positive-ev-after-gas-only',
        bribeBps: 9900,
        bribeGasBasis: 'measured-gas',
        gasLimitBufferBps: 3000,
        nodeHeapMiB: 11264,
        serviceMemoryMaxGiB: 13,
        ready24: release.ready24,
        releaseSha256: profile.releaseSha256,
        sourceBundleSha256: release.sourceBundleSha256,
        priceSource: release.priceSource,
        resumePrices,
        continuationDir: preflightCfg.SEARCHER_BLOCKSCAN_LIVE_CONTINUATION_DIR,
        restoredSourceBlock: resumePrices === '1' ? check.journal?.tip?.number ?? null : null,
        journalStatus: check.journal?.status ?? null,
        journalHeadSequence: check.journal?.headSequence ?? null,
        receipt: release.signedlessFreshTable ?? null,
        startupLimitSeconds: STARTUP_MS / 1000,
        formalLimitSeconds: FORMAL_MS / 1000,
        idleLimitSeconds: IDLE_MS / 1000,
        automaticRestart: false,
        referenceWethInput: '0.02',
        rpcTransportMaxConcurrency: 96,
        rustEnumeration: true,
        maxCandidates: 256,
        solverTopKAfterP: 32,
        earlySubmit: true,
        refineCandidates: 512,
        maxPrefixDrawdownBps: 100,
        activeSelectors: check.readiness.activeCount,
        acceptanceAnchor: check.readiness.tableAnchorBlock,
        oldRunCleanup: {
          mode: 'preview',
          eligibleFiles: cleanup.files.length,
          eligibleAllocatedBytes: cleanup.eligibleAllocatedBytes,
          skipped: cleanup.skipped,
        },
      }),
    );
  } finally {
    check.provider.destroy();
  }
}

if (process.argv[1] && pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => {
    console.error('Bounded launcher check failed; no credential details printed.');
    process.exitCode = 1;
  });
}
