import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  defaultRunSsh,
  evaluateRsiLaunchGate,
  expectedRsiConfirmation,
  parseEthToWei,
  parseRsiArgs,
  runRsiLoop,
} from './cloud-live-rsi.mjs';
import { parsePublishRsiArgs, publishRsiReadyTicket } from './publish-rsi-ready.mjs';

const SHA_1 = '1'.repeat(64);
const SHA_2 = '2'.repeat(64);
const SHA_3 = '3'.repeat(64);
const DUMMY_OWNER = 'a'.repeat(64);
const DUMMY_MEV = 'b'.repeat(64);

const MOCK_CLIENT_CFG = {
  configuration: 'default',
  instance: 'mev-vm',
  project: 'mev-proj',
  zone: 'us-east4-a',
  node: '/opt/mev-cloud/manual-live/current/bin/node',
  launcher: '/opt/mev-cloud/manual-live/current/bounded-live-launcher.mjs',
  envFile: '/Users/operator/.mev-secrets.env',
};

test('noninteractive Mode-B RSI start is refused before reading credentials or SSH', () => {
  const res = spawnSync(
    process.execPath,
    [new URL('./cloud-live-rsi.mjs', import.meta.url).pathname, '--rounds', '2', '--blocks', '500', '--strategy', 'backrun'],
    { encoding: 'utf8', env: { PATH: '' } },
  );
  assert.equal(res.status, 1);
  assert.match(res.stderr, /RSI loop halted during/);
  assert.equal(res.stdout, '');
});

test('parseRsiArgs defaults to 200 blocks, enforces bounded rounds, ETH drawdown parsing, and BIGQUERY_PROHIBITED', () => {
  const parsed = parseRsiArgs(['--rounds', '3', '--strategy', 'backrun', '--max-total-loss-eth', '0.0025']);
  assert.equal(parsed.rounds, 3);
  assert.equal(parsed.blocks, 200);
  assert.equal(parsed.strategy, 'backrun');
  assert.equal(parsed.maxTotalLossWei, 2_500_000_000_000_000n);
  assert.equal(expectedRsiConfirmation(parsed), 'START RSI 3x200 BACKRUN');
  assert.equal(parseEthToWei('0'), 0n);
  assert.throws(() => parseRsiArgs(['--rounds', '25']), /between 1 and 20/);
  assert.throws(() => parseRsiArgs(['--catchup-source', 'bigquery']), /BIGQUERY_PROHIBITED/);
});

test('Mode-B RSI loop waits while initial release is active, launches 2 new verified RSI tickets (resume + fresh), and exits after N rounds without leaking secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rsi-client-'));
  try {
    const timeline = [
      // Tick 1: Round 0 (SHA_1) currently active on cloud -> marked consumed
      { activeState: 'active', mainPid: 1234, currentReleaseSha256: SHA_1, currentReleaseName: 'r-init', readyTicket: null, latestRunSha: SHA_1 },
      // Tick 2: SHA_1 finished, agent still running replays/fixes (no new release yet)
      { activeState: 'inactive', mainPid: 0, currentReleaseSha256: SHA_1, currentReleaseName: 'r-init', readyTicket: null, latestRunSha: SHA_1 },
      // Tick 3: Agent published SHA_2 with requiresFreshPrices=false -> launches Round 1/2!
      {
        activeState: 'inactive',
        mainPid: 0,
        currentReleaseSha256: SHA_2,
        currentReleaseName: 'r-dslo-1',
        readyTicket: { schemaVersion: 1, readyEpoch: 1, releaseName: 'r-dslo-1', releaseSha256: SHA_2, requiresFreshPrices: false, summary: 'KyberSwap DSLO + 14 builders' },
        latestRunSha: SHA_1,
      },
      // Tick 4: SHA_2 finished, agent published SHA_3 with requiresFreshPrices=true -> launches Round 2/2!
      {
        activeState: 'inactive',
        mainPid: 0,
        currentReleaseSha256: SHA_3,
        currentReleaseName: 'r-next-2',
        readyTicket: { schemaVersion: 1, readyEpoch: 2, releaseName: 'r-next-2', releaseSha256: SHA_3, requiresFreshPrices: true, summary: 'SQL window refresh' },
        latestRunSha: SHA_2,
      },
      // Tick 5: Final round 2/2 still running
      { activeState: 'active', mainPid: 5678, currentReleaseSha256: SHA_3, currentReleaseName: 'r-next-2', readyTicket: null, latestRunSha: SHA_3 },
      // Tick 6: Final round 2/2 finished -> clean exit!
      { activeState: 'inactive', mainPid: 0, currentReleaseSha256: SHA_3, currentReleaseName: 'r-next-2', readyTicket: null, latestRunSha: SHA_3 },
    ];
    let probeIdx = 0;
    const broadcasts = [];
    const checks = [];
    const logs = [];

    const out = await runRsiLoop(
      ['--rounds', '2', '--blocks', '500', '--strategy', 'backrun', '--no-servo', '--poll-seconds', '5', '--max-total-loss-eth', '0.005'],
      {
        configDir: dir,
        isTTY: true,
        askConfirmation: async () => 'START RSI 2x500 BACKRUN',
        readFileSync: (p) => {
          if (p.endsWith('cloud-live-client.json')) return JSON.stringify(MOCK_CLIENT_CFG);
          if (p === MOCK_CLIENT_CFG.envFile) return `OWNER_PRIVATE_KEY=${DUMMY_OWNER}\nMEV_BLOCKER_KEY=${DUMMY_MEV}\n`;
          throw new Error(`unexpected read: ${p}`);
        },
        sleep: async () => {},
        log: (m) => logs.push(m),
        runSsh: async (cmd, stdinPayload) => {
          if (cmd.includes(' -e ')) {
            assert.equal(stdinPayload, undefined, 'status probe must never carry credentials');
            const snap = timeline[Math.min(probeIdx++, timeline.length - 1)];
            return { code: 0, stdout: JSON.stringify(snap), stderr: '' };
          }
          if (cmd.includes('--check')) {
            assert.equal(stdinPayload, undefined, 'preflight --check must never carry credentials');
            checks.push(cmd);
            const activeSha = checks.length === 1 ? SHA_2 : SHA_3;
            return {
              code: 0,
              stdout: JSON.stringify({ launchReady: true, releaseSha256: activeSha, walletBalanceWei: '4100000000000000' }),
              stderr: '',
            };
          }
          if (cmd.includes('--broadcast')) {
            broadcasts.push({ cmd, payload: JSON.parse(stdinPayload) });
            return { code: 0, stdout: '{"started":true}', stderr: '' };
          }
          throw new Error(`unexpected ssh cmd: ${cmd}`);
        },
      },
    );

    assert.deepEqual(out, { launchedRounds: 2, completedAll: true });
    assert.equal(broadcasts.length, 2);
    assert.ok(!broadcasts[0].cmd.includes('--fresh-prices'), 'Round 1 must resume prices when requiresFreshPrices=false');
    assert.ok(broadcasts[1].cmd.includes('--fresh-prices'), 'Round 2 must pass --fresh-prices when requiresFreshPrices=true');
    assert.deepEqual(broadcasts[0].payload, {
      OWNER_PRIVATE_KEY: '0x' + DUMMY_OWNER,
      MEV_BLOCKER_KEY: '0x' + DUMMY_MEV,
      confirmation: 'human-start',
    });
    assert.ok(!logs.join('\n').includes(DUMMY_OWNER) && !logs.join('\n').includes(DUMMY_MEV));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mode-B RSI circuit breaker halts before broadcast when cumulative wallet drawdown exceeds --max-total-loss-eth', async () => {
  let step = 0;
  let broadcastAttempted = false;
  await assert.rejects(
    runRsiLoop(
      ['--rounds', '2', '--blocks', '500', '--strategy', 'backrun', '--no-servo', '--max-total-loss-eth', '0.001'],
      {
        configDir: '/tmp',
        isTTY: true,
        askConfirmation: async () => 'START RSI 2x500 BACKRUN',
        readFileSync: (p) =>
          p.endsWith('cloud-live-client.json')
            ? JSON.stringify(MOCK_CLIENT_CFG)
            : `OWNER_PRIVATE_KEY=${DUMMY_OWNER}\nMEV_BLOCKER_KEY=${DUMMY_MEV}\n`,
        sleep: async () => {},
        log: () => {},
        runSsh: async (cmd) => {
          if (cmd.includes(' -e ')) {
            step++;
            const sha = step === 1 ? SHA_2 : SHA_3;
            return {
              code: 0,
              stdout: JSON.stringify({
                activeState: 'inactive',
                mainPid: 0,
                currentReleaseSha256: sha,
                currentReleaseName: 'r-' + step,
                readyTicket: { schemaVersion: 1, readyEpoch: step, releaseSha256: sha, requiresFreshPrices: false, summary: 's' },
                latestRunSha: SHA_1,
              }),
              stderr: '',
            };
          }
          if (cmd.includes('--check')) {
            const bal = step === 1 ? '5000000000000000' : '3500000000000000'; // lost 0.0015 ETH > 0.001 ETH limit!
            return { code: 0, stdout: JSON.stringify({ launchReady: true, releaseSha256: step === 1 ? SHA_2 : SHA_3, walletBalanceWei: bal }), stderr: '' };
          }
          if (cmd.includes('--broadcast')) {
            if (step === 2) broadcastAttempted = true;
            return { code: 0, stdout: '{}', stderr: '' };
          }
          throw new Error(cmd);
        },
      },
    ),
    /cumulative wallet drawdown exceeded/,
  );
  assert.equal(broadcastAttempted, false, 'Round 2 broadcast must be blocked when cumulative drawdown exceeds limit');
});

test('publishRsiReadyTicket verifies inactive service + launchReady --check before atomic rsi-ready.json write', () => {
  const root = mkdtempSync(join(tmpdir(), 'rsi-pub-'));
  try {
    const cur = join(root, 'current');
    mkdirSync(cur, { recursive: true });
    writeFileSync(
      join(cur, 'profile.json'),
      JSON.stringify({
        release: '/opt/mev-cloud/manual-live/releases/r20261216-abcd1234',
        releaseSha256: SHA_2,
        node: '/usr/bin/node',
      }),
    );

    const opts = parsePublishRsiArgs(['--summary', 'Adapted KyberSwap DSLO + 14 builders', '--manual-live-root', root]);
    const ticket = publishRsiReadyTicket(opts, {
      spawnSync: (_bin, argv) => {
        if (argv.includes('--status')) {
          return { status: 0, stdout: 'MainPID=0\nActiveState=inactive\nSubState=dead\n', stderr: '' };
        }
        if (argv.includes('--check')) {
          return {
            status: 0,
            stdout: JSON.stringify({ launchReady: true, releaseSha256: SHA_2, resumePrices: '1' }),
            stderr: '',
          };
        }
        throw new Error(`unexpected spawn: ${argv.join(' ')}`);
      },
    });

    assert.equal(ticket.readyEpoch, 1);
    assert.equal(ticket.releaseName, 'r20261216-abcd1234');
    assert.equal(ticket.requiresFreshPrices, false);
    const onDisk = JSON.parse(readFileSync(join(root, 'rsi-ready.json'), 'utf8'));
    assert.deepEqual(onDisk, ticket);
    assert.deepEqual(
      evaluateRsiLaunchGate(
        { activeState: 'inactive', mainPid: 0, currentReleaseSha256: SHA_2, currentReleaseName: 'r20261216-abcd1234', readyTicket: onDisk },
        new Set([SHA_1]),
        { allowImmediateCurrent: false },
      ),
      {
        action: 'launch',
        releaseSha256: SHA_2,
        releaseName: 'r20261216-abcd1234',
        freshPrices: false,
        summary: 'Adapted KyberSwap DSLO + 14 builders',
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('S01/S02 RSI parity: default backrun enables SERVO (--orderflow-sources servo + SERVO_API_KEY via stdin only); --no-servo opts out; missing key rejects', async () => {
  const DUMMY_SERVO = '62305f56-be99-490d-abb2-6cbaf8dbef21';
  const runSingleRound = async (extraArgs, envExtra = '') => {
    const cmds = [];
    const payloads = [];
    let probes = 0;
    const res = await runRsiLoop(
      ['--rounds', '1', '--blocks', '200', '--strategy', 'backrun', ...extraArgs],
      {
        configDir: '/tmp',
        isTTY: true,
        askConfirmation: async () => 'START RSI 1x200 BACKRUN',
        readFileSync: (p) =>
          p.endsWith('cloud-live-client.json')
            ? JSON.stringify(MOCK_CLIENT_CFG)
            : `OWNER_PRIVATE_KEY=${DUMMY_OWNER}\nMEV_BLOCKER_KEY=${DUMMY_MEV}\n${envExtra}`,
        sleep: async () => {},
        log: () => {},
        runSsh: async (cmd, input) => {
          cmds.push(cmd);
          if (input !== undefined) payloads.push(JSON.parse(input));
          if (cmd.includes(' -e ')) {
            probes++;
            return {
              code: 0,
              stdout: JSON.stringify({
                activeState: 'inactive',
                mainPid: 0,
                currentReleaseSha256: SHA_2,
                currentReleaseName: 'r-servo',
                readyTicket: { schemaVersion: 1, readyEpoch: 1, releaseSha256: SHA_2, requiresFreshPrices: false, summary: 's' },
                latestRunSha: SHA_1,
              }),
              stderr: '',
            };
          }
          if (cmd.includes('--check')) {
            return { code: 0, stdout: JSON.stringify({ launchReady: true, releaseSha256: SHA_2, walletBalanceWei: '5000000000000000' }), stderr: '' };
          }
          if (cmd.includes('--broadcast')) {
            return { code: 0, stdout: '{}', stderr: '' };
          }
          throw new Error(cmd);
        },
      },
    );
    return { res, cmds, payloads };
  };

  // 1. Explicit --no-servo ignores SERVO_API_KEY in .env while keeping required credential-free mev-share
  const optedOut = await runSingleRound(['--no-servo'], `SERVO_API_KEY=${DUMMY_SERVO}\n`);
  assert.equal(optedOut.res.completedAll, true);
  assert.equal(optedOut.payloads[0].SERVO_API_KEY, undefined);
  assert(optedOut.cmds.some((c) => c.includes('--no-servo')));
  assert.equal(optedOut.cmds.some((c) => c.includes('--no-mev-share')), false);

  const optedOutAll = await runSingleRound(['--no-servo', '--no-mev-share'], `SERVO_API_KEY=${DUMMY_SERVO}\n`);
  assert.equal(optedOutAll.res.completedAll, true);
  assert(optedOutAll.cmds.some((c) => c.includes('--no-servo --no-mev-share')));

  // 2. Default backrun (and explicit --enable-servo) requires ALL 5 sources without needing --orderflow-sources, and sends SERVO_API_KEY via stdin only
  for (const flags of [[], ['--enable-servo']]) {
    const opt = await runSingleRound(flags, `SERVO_API_KEY=${DUMMY_SERVO}\n`);
    assert.equal(opt.res.completedAll, true);
    assert.equal(opt.payloads[0].SERVO_API_KEY, DUMMY_SERVO);
    assert(opt.cmds.some((c) => c.includes('--check') && !c.includes('--no-servo') && !c.includes('--no-mev-share')));
    assert(opt.cmds.some((c) => c.includes('--broadcast') && !c.includes('--no-servo') && !c.includes('--no-mev-share')));
    assert.equal(opt.cmds.some((c) => c.includes(DUMMY_SERVO)), false);
  }

  // 3. Default / enabled SERVO with missing SERVO_API_KEY rejects before SSH
  await assert.rejects(
    runSingleRound([], ''),
    /SERVO_API_KEY/,
  );
});

test('P0-2/P0-3 RSI: --ssh-target / config.sshTarget spawns plain ssh without gcloud, rejects injection, and requires servo+mev-share on backrun-all/backrun-pamm', async () => {
  assert.deepEqual(parseRsiArgs(['--strategy', 'backrun-all']).disabledOrderflowSources, []);
  assert.deepEqual(parseRsiArgs(['--strategy', 'backrun-pamm']).disabledOrderflowSources, []);
  assert.deepEqual(parseRsiArgs(['--strategy', 'backrun-all', '--no-mev-share']).disabledOrderflowSources, ['mev-share']);
  assert.equal(
    parseRsiArgs(['--strategy', 'backrun-all', '--ssh-target', 'ubuntu@ovh.example.com:2202']).sshTarget,
    'ubuntu@ovh.example.com:2202',
  );
  for (const bad of ['-oProxyCommand=id', 'user@-oProxyCommand=id', 'user@host:0', 'user@host:65536']) {
    assert.throws(() => parseRsiArgs(['--ssh-target', bad]));
  }

  const { EventEmitter } = await import('node:events');
  const spawned = [];
  const res = await defaultRunSsh(
    { sshTarget: 'ubuntu@ovh-fra.example.com:2202', node: '/usr/bin/node', launcher: '/opt/launcher.mjs' },
    'sudo -n /usr/bin/node /opt/launcher.mjs --check',
    undefined,
    undefined,
    (cmd, argv, opts) => {
      spawned.push({ cmd, argv, opts });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('{"ok":true}\n'));
        child.emit('close', 0);
      });
      return child;
    },
  );
  assert.equal(res.code, 0);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, 'ssh');
  assert.deepEqual(spawned[0].argv, [
    '-T',
    '-o',
    'BatchMode=yes',
    '-p',
    '2202',
    'ubuntu@ovh-fra.example.com',
    'sudo -n /usr/bin/node /opt/launcher.mjs --check',
  ]);
});
