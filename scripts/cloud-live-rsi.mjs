#!/usr/bin/env node
// Human-pre-authorized Mode-B RSI local watcher & bounded multi-round launcher (runs on operator's Mac).
// Private keys remain 100% on the local Mac in memory and are piped one-shot over SSH stdin per authorized round.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import {
  CLOUD_LIVE_STRATEGIES,
  buildClientCredentialPayload,
  normalizeMevBlockerKey,
  normalizeOwnerPrivateKey,
  parseExplicitOrderflowSources,
  resolveClientPammOverlayMode,
  resolveDefaultOptionalOrderflowSources,
  resolveDisabledOrderflowSources,
  resolveSelectedOptionalOrderflowSources,
  strategyRequiresMevBlockerKey,
} from './cloud-live.mjs';

let failureStage = 'argument validation';

export const MAX_RSI_ROUNDS = 20;

export function parseEthToWei(raw) {
  assert(typeof raw === 'string' && /^\d+(?:\.\d{1,18})?$/.test(raw.trim()), `invalid ETH amount: ${raw}`);
  const [whole, frac = ''] = raw.trim().split('.');
  return BigInt(whole) * 10n ** 18n + BigInt(frac.padEnd(18, '0'));
}

export function parseRsiArgs(args) {
  let rounds = 3;
  let blocks = 200;
  let strategy = 'backrun';
  let pollSeconds = 30;
  let maxTotalLossEth = '0.005';
  let profitMode;
  let catchupSource;
  let pammOverlay;
  let orderflowSources;
  let servoFlag;
  let mevShareFlag;
  let sshTarget;
  let launchCurrentFirst = false;

  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    assert(!seen.has(key), `duplicate option: ${key}`);
    seen.add(key);
    if (key === '--launch-current-first') {
      launchCurrentFirst = true;
      continue;
    }
    if (key === '--enable-servo') {
      assert(servoFlag === undefined, 'conflicting servo flags');
      servoFlag = true;
      continue;
    }
    if (key === '--no-servo' || key === '--disable-servo') {
      assert(servoFlag === undefined, 'conflicting servo flags');
      servoFlag = false;
      continue;
    }
    if (key === '--enable-mev-share') {
      assert(mevShareFlag === undefined, 'conflicting mev-share flags');
      mevShareFlag = true;
      continue;
    }
    if (key === '--no-mev-share' || key === '--disable-mev-share') {
      assert(mevShareFlag === undefined, 'conflicting mev-share flags');
      mevShareFlag = false;
      continue;
    }
    const value = args[++i];
    if (key === '--rounds') {
      assert(/^[1-9][0-9]*$/.test(value ?? ''), 'invalid --rounds');
      rounds = Number(value);
      assert(rounds >= 1 && rounds <= MAX_RSI_ROUNDS, `--rounds must be between 1 and ${MAX_RSI_ROUNDS}`);
    } else if (key === '--blocks') {
      assert(/^[1-9][0-9]*$/.test(value ?? ''), 'invalid --blocks');
      blocks = Number(value);
      assert(blocks >= 1 && blocks <= 3000, '--blocks must be between 1 and 3000');
    } else if (key === '--strategy' || key === '--mode') {
      assert(CLOUD_LIVE_STRATEGIES.includes(value), `strategy must be one of: ${CLOUD_LIVE_STRATEGIES.join(', ')}`);
      strategy = value;
    } else if (key === '--poll-seconds') {
      assert(/^[1-9][0-9]*$/.test(value ?? ''), 'invalid --poll-seconds');
      pollSeconds = Number(value);
      assert(pollSeconds >= 5 && pollSeconds <= 600, '--poll-seconds must be between 5 and 600');
    } else if (key === '--max-total-loss-eth') {
      parseEthToWei(value ?? '');
      maxTotalLossEth = value.trim();
    } else if (key === '--profit-mode') {
      assert(['positive-ev', 'positive-gross-profit'].includes(value), 'invalid profit mode');
      profitMode = value;
    } else if (key === '--catchup-source') {
      assert(value === 'rpc', 'BIGQUERY_PROHIBITED: only rpc catchup source is allowed');
      catchupSource = value;
    } else if (key === '--pamm-overlay') {
      assert(['off', 'shadow', 'live', '0', '1'].includes(value), 'pamm-overlay must be off, shadow, live, 0, or 1');
      pammOverlay = value === '0' ? 'off' : value === '1' ? 'live' : value;
    } else if (key === '--orderflow-sources') {
      orderflowSources = parseExplicitOrderflowSources(value);
    } else if (key === '--ssh-target') {
      assert(
        typeof value === 'string' &&
          /^(?:[a-zA-Z0-9][a-zA-Z0-9._-]*@)?[a-zA-Z0-9][a-zA-Z0-9._-]*(?::[1-9][0-9]{0,4})?$/.test(value),
        'invalid --ssh-target',
      );
      const colonIdx = value.lastIndexOf(':');
      if (colonIdx > 0) {
        const portNum = Number(value.slice(colonIdx + 1));
        assert(Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535, 'invalid --ssh-target port');
      }
      sshTarget = value;
    } else {
      throw new Error(`unknown option: ${key}`);
    }
  }
  if (pammOverlay !== undefined) {
    resolveClientPammOverlayMode(strategy, pammOverlay);
  }
  const selectedOptionalSources = resolveDefaultOptionalOrderflowSources(strategy, {
    orderflowSources,
    enableServo: servoFlag,
    enableMevShare: mevShareFlag,
    useStrategyDefaults: true,
  });
  const disabledOrderflowSources = resolveDisabledOrderflowSources(strategy, {
    enableServo: servoFlag,
    enableMevShare: mevShareFlag,
  });
  return {
    rounds,
    blocks,
    strategy,
    pollSeconds,
    maxTotalLossEth,
    maxTotalLossWei: parseEthToWei(maxTotalLossEth),
    profitMode,
    catchupSource,
    pammOverlay,
    selectedOptionalSources,
    disabledOrderflowSources,
    launchCurrentFirst,
    ...(sshTarget === undefined ? {} : { sshTarget }),
  };
}

export function expectedRsiConfirmation({ rounds, blocks, strategy, profitMode }) {
  const isBackrunPermit = strategy !== 'blockscan';
  const gross = profitMode === 'positive-gross-profit';
  return `START RSI ${rounds}x${blocks}${isBackrunPermit ? ' BACKRUN' : ''}${gross ? ' POSITIVE-GROSS-PROFIT' : ''}`;
}

export function evaluateRsiLaunchGate(state, consumedReleaseShas, opts) {
  if (!state || typeof state !== 'object') {
    return { action: 'wait', reason: 'probe_unavailable' };
  }
  if (state.activeState !== 'inactive' || state.mainPid !== 0) {
    return { action: 'wait', reason: `live_running(${state.activeState},pid=${state.mainPid})` };
  }
  const currentSha = typeof state.currentReleaseSha256 === 'string' ? state.currentReleaseSha256.toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(currentSha)) {
    return { action: 'wait', reason: 'missing_current_release_sha' };
  }
  if (consumedReleaseShas.has(currentSha)) {
    return { action: 'wait', reason: 'waiting_for_new_agent_release' };
  }
  const ticket = state.readyTicket;
  if (opts.allowImmediateCurrent) {
    const freshPrices = ticket && String(ticket.releaseSha256 || '').toLowerCase() === currentSha
      ? Boolean(ticket.requiresFreshPrices)
      : false;
    return {
      action: 'launch',
      releaseSha256: currentSha,
      releaseName: state.currentReleaseName || currentSha.slice(0, 12),
      freshPrices,
      summary: ticket?.summary || 'launch-current-first initial round',
    };
  }
  if (!ticket || typeof ticket !== 'object' || ticket.schemaVersion !== 1) {
    return { action: 'wait', reason: 'waiting_for_rsi_ready_ticket' };
  }
  const ticketSha = typeof ticket.releaseSha256 === 'string' ? ticket.releaseSha256.toLowerCase() : '';
  if (ticketSha !== currentSha) {
    return { action: 'wait', reason: 'rsi_ticket_sha_not_matching_current' };
  }
  return {
    action: 'launch',
    releaseSha256: currentSha,
    releaseName: ticket.releaseName || state.currentReleaseName || currentSha.slice(0, 12),
    freshPrices: Boolean(ticket.requiresFreshPrices),
    summary: typeof ticket.summary === 'string' ? ticket.summary : 'verified RSI release',
  };
}

function parseValidatedSshTarget(raw) {
  assert(
    typeof raw === 'string' &&
      /^(?:[a-zA-Z0-9][a-zA-Z0-9._-]*@)?[a-zA-Z0-9][a-zA-Z0-9._-]*(?::[1-9][0-9]{0,4})?$/.test(raw),
    'invalid sshTarget',
  );
  const colonIdx = raw.lastIndexOf(':');
  const host = colonIdx > 0 ? raw.slice(0, colonIdx) : raw;
  const port = colonIdx > 0 ? raw.slice(colonIdx + 1) : undefined;
  if (port !== undefined) {
    const portNum = Number(port);
    assert(Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535, 'invalid sshTarget port');
  }
  return { host, port };
}

function validateClientConfig(config, sshTargetOverride = undefined) {
  const effectiveSshTarget = sshTargetOverride ?? config.sshTarget;
  if (effectiveSshTarget !== undefined) {
    parseValidatedSshTarget(effectiveSshTarget);
  } else {
    for (const key of ['configuration', 'instance', 'project', 'zone']) {
      assert(/^[a-zA-Z0-9._-]+$/.test(config[key]), `invalid client config ${key}`);
    }
  }
  for (const key of ['node', 'launcher']) {
    assert(/^\/[a-zA-Z0-9/_.-]+$/.test(config[key]), `invalid client config ${key}`);
  }
  if (config.profile !== undefined) {
    assert(/^\/[a-zA-Z0-9/_.-]+$/.test(config.profile), 'invalid client config profile');
  }
}

export function defaultRunSsh(config, remoteCommand, stdinPayload = undefined, sshTargetOverride = undefined, spawnImpl = spawn) {
  const effectiveSshTarget = sshTargetOverride ?? config.sshTarget;
  return new Promise((resolveResult, reject) => {
    let child;
    if (effectiveSshTarget !== undefined) {
      const { host, port } = parseValidatedSshTarget(effectiveSshTarget);
      child = spawnImpl(
        'ssh',
        ['-T', '-o', 'BatchMode=yes', ...(port ? ['-p', port] : []), host, remoteCommand],
        { stdio: [stdinPayload === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] },
      );
    } else {
      child = spawnImpl(
        'gcloud',
        [
          '--configuration=' + config.configuration,
          'compute',
          'ssh',
          config.instance,
          '--project=' + config.project,
          '--zone=' + config.zone,
          '--tunnel-through-iap',
          '--quiet',
          '--command=' + remoteCommand,
          '--',
          '-T',
        ],
        { stdio: [stdinPayload === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] },
      );
    }
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('error', reject);
    child.once('close', (code) => resolveResult({ code: code ?? 1, stdout, stderr }));
    if (stdinPayload !== undefined) {
      child.stdin.end(stdinPayload);
    }
  });
}

function buildRemoteProbeCommand(config) {
  const script = [
    'const fs=require("fs"),cp=require("child_process"),path=require("path");',
    `const st=cp.spawnSync(${JSON.stringify(config.node)},[${JSON.stringify(config.launcher)},"--status"],{encoding:"utf8"});`,
    'const lines=(st.stdout||"").trim().split(/\\r?\\n/);',
    'const kv=Object.fromEntries(lines.filter(l=>l.includes("=")).map(l=>{const i=l.indexOf("=");return [l.slice(0,i),l.slice(i+1)];}));',
    'const root="/opt/mev-cloud/manual-live";',
    'const prof=JSON.parse(fs.readFileSync(path.join(root,"current/profile.json"),"utf8"));',
    'let readyTicket=null;try{readyTicket=JSON.parse(fs.readFileSync(path.join(root,"rsi-ready.json"),"utf8"));}catch{}',
    'let latestRunSha=null;try{const runsDir=prof.runs||path.join(root,"runs");const dirs=fs.readdirSync(runsDir).filter(d=>d.startsWith("live-")).sort().reverse();for(const d of dirs.slice(0,3)){try{const rc=JSON.parse(fs.readFileSync(path.join(runsDir,d,"run-contract.json"),"utf8"));if(rc&&rc.releaseSha256){latestRunSha=String(rc.releaseSha256).toLowerCase();break;}}catch{}}}catch{}',
    'console.log(JSON.stringify({activeState:kv.ActiveState||"unknown",subState:kv.SubState||"unknown",mainPid:Number(kv.MainPID||0),currentReleaseSha256:String(prof.releaseSha256||"").toLowerCase(),currentReleaseName:path.basename(prof.release||""),readyTicket,latestRunSha}));',
  ].join('');
  return `sudo -n ${config.node} -e '${script}'`;
}

function buildRemoteLauncherCommand(config, mode, opts, freshPrices) {
  return [
    'sudo',
    '-n',
    config.node,
    config.launcher,
    '--' + mode,
    '--blocks',
    String(opts.blocks),
    ...(freshPrices ? ['--fresh-prices'] : []),
    ...(opts.profitMode === undefined ? [] : ['--profit-mode', opts.profitMode]),
    ...(opts.catchupSource === undefined ? [] : ['--catchup-source', opts.catchupSource]),
    '--strategy',
    opts.strategy,
    ...(opts.pammOverlay === undefined ? [] : ['--pamm-overlay', opts.pammOverlay]),
    ...(opts.selectedOptionalSources?.length ? ['--orderflow-sources', opts.selectedOptionalSources.join(',')] : []),
    ...(opts.disabledOrderflowSources?.includes('servo') ? ['--no-servo'] : []),
    ...(opts.disabledOrderflowSources?.includes('mev-share') ? ['--no-mev-share'] : []),
    ...(config.profile === undefined ? [] : ['--profile', config.profile]),
  ].join(' ');
}

export async function runRsiLoop(args, deps = {}) {
  failureStage = 'argument validation';
  const opts = parseRsiArgs(args);
  const needsMevBlockerKey = strategyRequiresMevBlockerKey(opts.strategy);

  failureStage = 'reading public launcher configuration';
  const folder = deps.configDir ?? dirname(new URL(import.meta.url).pathname);
  const readFile = deps.readFileSync ?? ((p) => readFileSync(p, 'utf8'));
  const config = JSON.parse(readFile(join(folder, 'cloud-live-client.json')));
  validateClientConfig(config, opts.sshTarget);

  failureStage = 'human confirmation';
  const isTTY = deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  assert(isTTY, 'RSI Mode-B requires an interactive human terminal');
  const confirmation = expectedRsiConfirmation(opts);
  const log = deps.log ?? ((msg) => console.log(msg));
  const askConfirmation = deps.askConfirmation ?? (async (promptText) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(promptText);
    } finally {
      rl.close();
    }
  });
  const answer = await askConfirmation(
    `This will pre-authorize Mode-B RSI auto-launch for at most ${opts.rounds} rounds (${opts.blocks} source blocks each, strategy=${opts.strategy}, maxTotalLoss=${opts.maxTotalLossEth} ETH). Private keys remain local-only. Type ${confirmation} to continue: `,
  );
  assert.equal(answer.trim(), confirmation, 'RSI start cancelled');

  failureStage = 'reading local credentials';
  const secrets = parseEnv(readFile(config.envFile));
  failureStage = 'validating credential format';
  const credentialPayload = JSON.stringify(
    buildClientCredentialPayload(opts.strategy, secrets, {
      selectedOptionalSources: opts.selectedOptionalSources,
      disabledOrderflowSources: opts.disabledOrderflowSources,
    }),
  );

  const runSsh = deps.runSsh ?? ((cmd, input) => defaultRunSsh(config, cmd, input, opts.sshTarget));
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  const consumedReleaseShas = new Set();
  let baselineWalletWei = null;
  let launchedRounds = 0;
  let initialized = false;
  let lastWaitReason = '';
  let waitingFinalRoundCompletion = false;

  failureStage = 'RSI monitoring loop';
  while (true) {
    const probeRes = await runSsh(buildRemoteProbeCommand(config));
    if (probeRes.code !== 0) {
      log(`[RSI] SSH probe transient failure (code=${probeRes.code}); retrying in ${opts.pollSeconds}s...`);
      await sleep(opts.pollSeconds * 1000);
      continue;
    }
    let state;
    try {
      const jsonLine = probeRes.stdout.trim().split(/\r?\n/).reverse().find((l) => l.startsWith('{'));
      state = JSON.parse(jsonLine);
    } catch {
      log(`[RSI] Malformed probe payload; retrying in ${opts.pollSeconds}s...`);
      await sleep(opts.pollSeconds * 1000);
      continue;
    }

    if (!initialized) {
      initialized = true;
      if (state.activeState !== 'inactive' || state.mainPid !== 0) {
        if (state.currentReleaseSha256) consumedReleaseShas.add(state.currentReleaseSha256);
        log(`[RSI] Active live run detected on ${state.currentReleaseName} (${state.currentReleaseSha256.slice(0, 12)}). Marked consumed; waiting for completion + next RSI release...`);
      } else if (!opts.launchCurrentFirst && state.latestRunSha && state.latestRunSha === state.currentReleaseSha256) {
        consumedReleaseShas.add(state.currentReleaseSha256);
        log(`[RSI] Release ${state.currentReleaseName} (${state.currentReleaseSha256.slice(0, 12)}) already ran most recently. Waiting for next sealed RSI release...`);
      }
    }

    if (waitingFinalRoundCompletion) {
      if (state.activeState === 'inactive' && state.mainPid === 0) {
        log(`[RSI] All ${opts.rounds}/${opts.rounds} pre-authorized rounds have completed cleanly. Exiting RSI watcher.`);
        return { launchedRounds, completedAll: true };
      }
      if (lastWaitReason !== 'final_round_running') {
        lastWaitReason = 'final_round_running';
        log(`[RSI] Round ${launchedRounds}/${opts.rounds} running (${state.currentReleaseName}, pid=${state.mainPid})...`);
      }
      await sleep(opts.pollSeconds * 1000);
      continue;
    }

    const decision = evaluateRsiLaunchGate(state, consumedReleaseShas, {
      allowImmediateCurrent: opts.launchCurrentFirst && launchedRounds === 0,
    });
    if (decision.action === 'wait') {
      if (decision.reason !== lastWaitReason) {
        lastWaitReason = decision.reason;
        log(`[RSI ${launchedRounds}/${opts.rounds}] Status: ${decision.reason} (current=${state.currentReleaseName || 'unknown'})`);
      }
      await sleep(opts.pollSeconds * 1000);
      continue;
    }

    lastWaitReason = '';
    failureStage = 'preflight cloud --check';
    const checkRes = await runSsh(buildRemoteLauncherCommand(config, 'check', opts, decision.freshPrices));
    assert.equal(checkRes.code, 0, 'preflight cloud --check failed; halting RSI loop');
    const checkLine = checkRes.stdout.trim().split(/\r?\n/).reverse().find((l) => l.startsWith('{'));
    assert(checkLine, 'missing preflight --check JSON');
    const checkData = JSON.parse(checkLine);
    assert.equal(checkData.launchReady, true, 'preflight --check returned launchReady !== true');
    assert.equal(String(checkData.releaseSha256 || '').toLowerCase(), decision.releaseSha256, 'releaseSha256 changed during preflight check');

    const currentBalanceWei = BigInt(checkData.walletBalanceWei);
    if (baselineWalletWei === null) {
      baselineWalletWei = currentBalanceWei;
    }
    assert(
      currentBalanceWei + opts.maxTotalLossWei >= baselineWalletWei,
      'cumulative wallet drawdown exceeded --max-total-loss-eth; halting RSI loop',
    );

    const nextRound = launchedRounds + 1;
    log(
      `\x07[RSI Round ${nextRound}/${opts.rounds}] Launching ${decision.releaseName} ` +
        `(freshPrices=${decision.freshPrices}, walletWei=${currentBalanceWei}, summary="${decision.summary}")...`,
    );

    failureStage = `broadcasting round ${nextRound}`;
    const startRes = await runSsh(
      buildRemoteLauncherCommand(config, 'broadcast', opts, decision.freshPrices),
      credentialPayload,
    );
    assert.equal(startRes.code, 0, `round ${nextRound} broadcast command failed`);

    consumedReleaseShas.add(decision.releaseSha256);
    launchedRounds = nextRound;
    log(`[RSI Round ${launchedRounds}/${opts.rounds}] Started successfully on cloud.`);

    if (launchedRounds >= opts.rounds) {
      waitingFinalRoundCompletion = true;
    }
    await sleep(opts.pollSeconds * 1000);
  }
}

if (process.argv[1] && pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url) {
  runRsiLoop(process.argv.slice(2)).catch(() => {
    console.error(`RSI loop halted during ${failureStage}. Credentials have not been printed.`);
    process.exitCode = 1;
  });
}
