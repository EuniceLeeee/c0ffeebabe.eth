// Dummy credentials and an in-memory SSH stub only. No real signing, network or service startup.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import {
  buildClientCredentialPayload,
  normalizeMevBlockerKey,
  normalizeOwnerPrivateKey,
  parseClientArgs,
} from './cloud-live.mjs';

const dummyKey = '12'.repeat(32);
test('bare and prefixed keys produce the same canonical value', () => {
  for (const input of [dummyKey, '0x' + dummyKey, '0X' + dummyKey]) {
    assert.equal(normalizeOwnerPrivateKey(input), '0x' + dummyKey);
  }
});
test('missing, malformed or wrong-length keys remain rejected', () => {
  for (const input of [undefined, null, '', '0x', '1'.repeat(63), '1'.repeat(65), 'g'.repeat(64), '0x0x' + dummyKey]) {
    assert.throws(() => normalizeOwnerPrivateKey(input));
  }
});

const source = readFileSync(new URL('./cloud-live.mjs', import.meta.url), 'utf8');
const start = source.indexOf('export async function main(');
const end = source.indexOf('\nif (process.argv[1]', start);
assert(start >= 0 && end > start);
const mainSource = source.slice(start, end).replace('export ', '')
  .replaceAll('import.meta.url', JSON.stringify(new URL('./cloud-live.mjs', import.meta.url).href));

async function runMock({ args, key = dummyKey, mevKey = 'ab'.repeat(24), includeMevKey = false, servoKey = undefined, answer = 'START 2500', tty = true, envReadable = true, customProfile = undefined }) {
  const reads = [], commands = [], payloads = [];
  const profile = customProfile ?? { configuration: 'fixture', instance: 'fixture', project: 'fixture', zone: 'fixture',
    node: '/fixture/node', launcher: '/fixture/launcher.mjs', envFile: '/fixture/owner.env' };
  const deps = {
    assert, dirname, join, URL, JSON, Promise, parseEnv, normalizeOwnerPrivateKey, normalizeMevBlockerKey, buildClientCredentialPayload, parseClientArgs,
    process: { stdin: { isTTY: tty }, stdout: { isTTY: tty } },
    readFileSync(path) {
      reads.push(path);
      if (path.endsWith('cloud-live-client.json')) return JSON.stringify(profile);
      assert.equal(path, profile.envFile);
      assert(envReadable, 'fixture forbids credential read');
      return `export OWNER_PRIVATE_KEY=${key}\n${includeMevKey ? `export MEV_BLOCKER_KEY=${mevKey}\n` : ''}${servoKey === undefined ? '' : `export SERVO_API_KEY=${servoKey}\n`}UNRELATED_KEY=do-not-forward\n`;
    },
    createInterface() { return { async question() { return answer; }, close() {} }; },
    spawn(command, argv, options) {
      commands.push({ command, argv, options });
      const child = new EventEmitter();
      child.stdin = { end(payload) { payloads.push(payload); } };
      queueMicrotask(() => child.emit('close', 0));
      return child;
    },
  };
  const fn = new Function(...Object.keys(deps), `let failureStage; return (${mainSource});`)(...Object.values(deps));
  let error;
  try { await fn(args); } catch (failure) { error = failure; }
  return { reads, commands, payloads, error };
}
test('confirmed dummy bare key reaches mocked SSH as prefixed JSON, never argv', async () => {
  const result = await runMock({ args: ['--broadcast'], answer: 'START 2500 ' });
  assert.equal(result.error, undefined); assert.equal(result.commands.length, 1);
  assert.equal(result.commands[0].command, 'gcloud');
  assert.equal(result.commands[0].argv.join(' ').includes(dummyKey), false);
  assert.deepEqual(JSON.parse(result.payloads[0]), { OWNER_PRIVATE_KEY: '0x' + dummyKey, confirmation: 'human-start' });
  assert.equal(result.payloads[0].includes('UNRELATED_KEY'), false);
});
test('wrong confirmation cannot read credentials or connect', async () => {
  const result = await runMock({ args: ['--broadcast'], answer: '2500', envReadable: false });
  assert(result.error); assert.equal(result.commands.length, 0); assert.equal(result.reads.length, 1);
});
test('resume switch is forwarded with the exact human-confirmed 1250 block limit', async () => {
  const result = await runMock({ args: ['--broadcast', '--blocks', '1250', '--resume-prices', '1'], answer: 'START 1250' });
  assert.equal(result.error, undefined);
  assert(result.commands[0].argv.join(' ').includes('--broadcast --blocks 1250 --resume-prices 1'));
  assert(!result.commands[0].argv.join(' ').includes(dummyKey));
});
test('RPC catchup choice is forwarded without changing trading confirmation or limits', async () => {
  const result = await runMock({ args: ['--broadcast', '--blocks', '500', '--resume-prices', '1', '--catchup-source', 'rpc'], answer: 'START 500' });
  assert.equal(result.error, undefined);
  assert(result.commands[0].argv.join(' ').includes('--broadcast --blocks 500 --resume-prices 1 --catchup-source rpc'));
});
test('3000-block continuation requires the exact human confirmation', async () => {
  const args = ['--broadcast', '--blocks', '3000', '--resume-prices', '1', '--catchup-source', 'rpc'];
  const cancelled = await runMock({ args, answer: 'START 2500', envReadable: false });
  assert(cancelled.error);
  assert.equal(cancelled.commands.length, 0);
  const started = await runMock({ args, answer: 'START 3000' });
  assert.equal(started.error, undefined);
  assert(started.commands[0].argv.join(' ').includes('--broadcast --blocks 3000 --resume-prices 1 --catchup-source rpc'));
});
test('noninteractive start cannot read credentials or connect', async () => {
  const result = await runMock({ args: ['--broadcast'], tty: false, envReadable: false });
  assert(result.error); assert.equal(result.commands.length, 0); assert.equal(result.reads.length, 1);
});
test('positive-gross-profit needs explicit confirmation and is forwarded without changing the block cap', async () => {
  const args = ['--broadcast', '--blocks', '500', '--profit-mode', 'positive-gross-profit'];
  const cancelled = await runMock({ args, answer: 'START 500', envReadable: false });
  assert(cancelled.error); assert.equal(cancelled.commands.length, 0); assert.equal(cancelled.reads.length, 1);
  const started = await runMock({ args, answer: 'START 500 POSITIVE-GROSS-PROFIT' });
  assert.equal(started.error, undefined);
  assert(started.commands[0].argv.join(' ').includes('--broadcast --blocks 500 --profit-mode positive-gross-profit'));
  assert(!started.commands[0].argv.join(' ').includes(dummyKey));
});
test('check and status never read or send credentials', async () => {
  for (const mode of ['--check', '--status']) {
    const result = await runMock({ args: [mode], envReadable: false });
    assert.equal(result.error, undefined); assert.equal(result.reads.length, 1);
    assert.equal(result.commands.length, 1); assert.equal(result.commands[0].options.stdio[0], 'ignore');
    assert.deepEqual(result.payloads, []);
  }
});
test('malformed dummy key is refused before cloud connection', async () => {
  const result = await runMock({ args: ['--broadcast'], key: 'bad-fixture' });
  assert.equal(result.error ? true : false, true); assert.equal(result.commands.length, 0); assert.deepEqual(result.payloads, []);
});
test('6-strategy client routing separates human BACKRUN confirmation from MEV_BLOCKER_KEY requirement', async () => {
  // state-stream and public-mempool require START <blocks> BACKRUN confirmation, yet NEVER read or forward MEV_BLOCKER_KEY!
  for (const strategy of ['state-stream', 'public-mempool']) {
    const wrongConfirm = await runMock({
      args: ['--broadcast', '--blocks', '500', '--strategy', strategy],
      answer: 'START 500',
      envReadable: false,
    });
    assert(wrongConfirm.error);
    assert.equal(wrongConfirm.commands.length, 0);

    const ok = await runMock({
      args: ['--broadcast', '--blocks', '500', '--strategy', strategy],
      answer: 'START 500 BACKRUN',
      includeMevKey: false,
    });
    assert.equal(ok.error, undefined);
    assert.deepEqual(JSON.parse(ok.payloads[0]), {
      OWNER_PRIVATE_KEY: '0x' + dummyKey,
      confirmation: 'human-start',
    });
    assert(ok.commands[0].argv.join(' ').includes(`--strategy ${strategy}`));

    const chk = await runMock({
      args: ['--check', '--strategy', strategy],
      envReadable: false,
    });
    assert.equal(chk.error, undefined);
    assert.deepEqual(chk.payloads, []);
  }

  // backrun-pamm requires MEV_BLOCKER_KEY and forwards --pamm-overlay
  const missingBlocker = await runMock({
    args: ['--broadcast', '--blocks', '500', '--strategy', 'backrun-pamm', '--pamm-overlay', 'shadow'],
    answer: 'START 500 BACKRUN',
    includeMevKey: false,
  });
  assert(missingBlocker.error);
  assert.equal(missingBlocker.commands.length, 0);

  const pammOk = await runMock({
    args: ['--broadcast', '--blocks', '500', '--strategy', 'backrun-pamm', '--pamm-overlay', 'shadow'],
    answer: 'START 500 BACKRUN',
    includeMevKey: true,
    mevKey: 'cd'.repeat(24),
    servoKey: '62305f56-be99-490d-abb2-6cbaf8dbef21',
  });
  assert.equal(pammOk.error, undefined);
  assert.deepEqual(JSON.parse(pammOk.payloads[0]), {
    OWNER_PRIVATE_KEY: '0x' + dummyKey,
    MEV_BLOCKER_KEY: '0x' + 'cd'.repeat(24),
    SERVO_API_KEY: '62305f56-be99-490d-abb2-6cbaf8dbef21',
    confirmation: 'human-start',
  });
  assert(pammOk.commands[0].argv.join(' ').includes('--strategy backrun-pamm --pamm-overlay shadow'));
});

test('S01/S02: backrun requires ALL 5 sources by default (incl. SERVO + MEV-Share); --no-servo / --no-mev-share emergency opt-out works; unsupported strategies reject servo', async () => {
  const dummyServo = '62305f56-be99-490d-abb2-6cbaf8dbef21';

  // 1. Explicit --no-servo opts out of SERVO (keeps required mev-share) and NEVER reads or forwards SERVO_API_KEY even if present in .env!
  const optedOut = await runMock({
    args: ['--broadcast', '--blocks', '500', '--strategy', 'backrun', '--no-servo'],
    answer: 'START 500 BACKRUN',
    includeMevKey: true,
    mevKey: 'cd'.repeat(24),
    servoKey: dummyServo,
  });
  assert.equal(optedOut.error, undefined);
  assert.deepEqual(JSON.parse(optedOut.payloads[0]), {
    OWNER_PRIVATE_KEY: '0x' + dummyKey,
    MEV_BLOCKER_KEY: '0x' + 'cd'.repeat(24),
    confirmation: 'human-start',
  });
  assert(optedOut.commands[0].argv.join(' ').includes('--no-servo'));
  assert.equal(optedOut.commands[0].argv.join(' ').includes('--no-mev-share'), false);

  // 1b. Explicit --no-servo --no-mev-share opts out of both emergency-opt-out sources
  const optedOutAll = await runMock({
    args: ['--broadcast', '--blocks', '500', '--strategy', 'backrun', '--no-servo', '--no-mev-share'],
    answer: 'START 500 BACKRUN',
    includeMevKey: true,
    mevKey: 'cd'.repeat(24),
    servoKey: dummyServo,
  });
  assert.equal(optedOutAll.error, undefined);
  assert(optedOutAll.commands[0].argv.join(' ').includes('--no-servo --no-mev-share'));

  // 2. Default `--strategy backrun` (as well as explicit --enable-servo or --orderflow-sources servo) requires SERVO_API_KEY via stdin (never in argv!) with NO --no-servo/--no-mev-share
  for (const extraArgs of [[], ['--enable-servo'], ['--orderflow-sources', 'servo']]) {
    const withServo = await runMock({
      args: ['--broadcast', '--blocks', '500', '--strategy', 'backrun', ...extraArgs],
      answer: 'START 500 BACKRUN',
      includeMevKey: true,
      mevKey: 'cd'.repeat(24),
      servoKey: dummyServo,
    });
    assert.equal(withServo.error, undefined);
    assert.deepEqual(JSON.parse(withServo.payloads[0]), {
      OWNER_PRIVATE_KEY: '0x' + dummyKey,
      MEV_BLOCKER_KEY: '0x' + 'cd'.repeat(24),
      SERVO_API_KEY: dummyServo,
      confirmation: 'human-start',
    });
    assert.equal(withServo.commands[0].argv.join(' ').includes('--no-servo'), false);
    assert.equal(withServo.commands[0].argv.join(' ').includes('--no-mev-share'), false);
    assert.equal(withServo.commands[0].argv.join(' ').includes(dummyServo), false);
  }

  // 3. Default / enabled SERVO with missing or malformed SERVO_API_KEY rejects BEFORE SSH!
  for (const badKey of [undefined, 'invalid-servo-key']) {
    const res = await runMock({
      args: ['--broadcast', '--blocks', '500', '--strategy', 'backrun'],
      answer: 'START 500 BACKRUN',
      includeMevKey: true,
      mevKey: 'cd'.repeat(24),
      servoKey: badKey,
    });
    assert(res.error, `expected rejection for servoKey=${String(badKey)}`);
    assert.equal(res.commands.length, 0);
  }

  // 4. Unsupported strategy or unknown source rejects cleanly before credentials/SSH!
  for (const badArgs of [
    ['--check', '--strategy', 'blockscan', '--enable-servo'],
    ['--check', '--strategy', 'public-mempool', '--orderflow-sources', 'servo'],
    ['--check', '--strategy', 'state-stream', '--orderflow-sources', 'servo'],
    ['--check', '--strategy', 'backrun', '--orderflow-sources', 'unknown-source'],
  ]) {
    const res = await runMock({ args: badArgs, envReadable: false });
    assert(res.error, `expected rejection for args=${badArgs.join(' ')}`);
    assert.equal(res.commands.length, 0);
  }
});

test('S01/Mac standalone isolation: cloud-live.mjs & cloud-live-rsi.mjs load in an isolated directory with ZERO listener/ server tree', async () => {
  const { mkdtempSync, copyFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const tmp = mkdtempSync(join(tmpdir(), 'mac-standalone-orderflow-'));
  try {
    const scriptsDir = dirname(new URL('./cloud-live.mjs', import.meta.url).pathname);
    for (const file of ['orderflow-source-catalog.mjs', 'cloud-live.mjs', 'cloud-live-rsi.mjs']) {
      copyFileSync(join(scriptsDir, file), join(tmp, file));
    }
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { parseClientArgs } from ${JSON.stringify(join(tmp, 'cloud-live.mjs'))};` +
          `import { parseRsiArgs } from ${JSON.stringify(join(tmp, 'cloud-live-rsi.mjs'))};` +
          `const a = parseClientArgs(['--check', '--strategy', 'backrun']);` +
          `const b = parseRsiArgs(['--strategy', 'backrun']);` +
          `const c = parseClientArgs(['--check', '--strategy', 'backrun-all']);` +
          `const d = parseRsiArgs(['--strategy', 'backrun-pamm']);` +
          `console.log(JSON.stringify({ client: a.disabledOrderflowSources, rsi: b.disabledOrderflowSources, clientAll: c.disabledOrderflowSources, rsiPamm: d.disabledOrderflowSources }));`,
      ],
      { encoding: 'utf8' },
    );
    assert.deepEqual(JSON.parse(out.trim()), {
      client: [],
      rsi: [],
      clientAll: [],
      rsiPamm: [],
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-2/P0-3: plain --ssh-target / config.sshTarget spawns ssh without gcloud, blocks option injection, and requires servo+mev-share across backrun-all & backrun-pamm', async () => {
  // 1. CLI --ssh-target user@host:2222 spawns plain ssh with -p 2222 and forwards stdin credentials
  const sshCli = await runMock({
    args: ['--broadcast', '--blocks', '500', '--strategy', 'backrun-all', '--ssh-target', 'ubuntu@ovh-fra.example.com:2222'],
    answer: 'START 500 BACKRUN',
    includeMevKey: true,
    mevKey: 'cd'.repeat(24),
    servoKey: '62305f56-be99-490d-abb2-6cbaf8dbef21',
  });
  assert.equal(sshCli.error, undefined);
  assert.equal(sshCli.commands.length, 1);
  assert.equal(sshCli.commands[0].command, 'ssh');
  assert.deepEqual(sshCli.commands[0].argv.slice(0, 6), [
    '-T',
    '-o',
    'BatchMode=yes',
    '-p',
    '2222',
    'ubuntu@ovh-fra.example.com',
  ]);
  assert(sshCli.commands[0].argv[6].includes('--strategy backrun-all'));
  assert.equal(sshCli.commands[0].argv[6].includes('--no-mev-share'), false);
  assert.equal(sshCli.commands[0].argv.join(' ').includes(dummyKey), false);
  assert.deepEqual(JSON.parse(sshCli.payloads[0]), {
    OWNER_PRIVATE_KEY: '0x' + dummyKey,
    MEV_BLOCKER_KEY: '0x' + 'cd'.repeat(24),
    SERVO_API_KEY: '62305f56-be99-490d-abb2-6cbaf8dbef21',
    confirmation: 'human-start',
  });

  // 2. OVH-only cloud-live-client.json (config.sshTarget without gcloud fields) + --no-mev-share opt-out
  const ovhConfigRes = await runMock({
    args: ['--check', '--strategy', 'backrun-all', '--no-mev-share'],
    envReadable: false,
    customProfile: {
      sshTarget: 'searcher@198.51.100.42',
      node: '/opt/mev-cloud/manual-live/current/bin/node',
      launcher: '/opt/mev-cloud/manual-live/current/bounded-live-launcher.mjs',
      envFile: '/fixture/owner.env',
    },
  });
  assert.equal(ovhConfigRes.error, undefined);
  assert.equal(ovhConfigRes.commands[0].command, 'ssh');
  assert.deepEqual(ovhConfigRes.commands[0].argv.slice(0, 4), ['-T', '-o', 'BatchMode=yes', 'searcher@198.51.100.42']);
  assert(ovhConfigRes.commands[0].argv[4].includes('--no-mev-share'));

  // 3. SSH argument injection & bad ports are rejected before reading credentials or spawning ssh
  for (const badTarget of [
    '-oProxyCommand=id',
    '--option=evil',
    'ubuntu@-oProxyCommand=id',
    'ubuntu@host:0',
    'ubuntu@host:70000',
    'ubuntu@host;id',
    'ubuntu@host name',
  ]) {
    const bad = await runMock({
      args: ['--check', '--ssh-target', badTarget],
      envReadable: false,
    });
    assert(bad.error, `expected rejection for --ssh-target ${badTarget}`);
    assert.equal(bad.commands.length, 0);
  }
});
