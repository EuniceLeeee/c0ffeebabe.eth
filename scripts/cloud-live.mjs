#!/usr/bin/env node
// Human-operated entry point. No trading process starts without --broadcast AND terminal confirmation.
import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { spawn } from 'node:child_process';

let failureStage = 'argument validation';

export const CLOUD_LIVE_STRATEGIES = Object.freeze([
  'blockscan',
  'backrun',
  'public-mempool',
  'backrun-all',
  'state-stream',
  'backrun-pamm',
]);

export const CLOUD_PAMM_OVERLAY_MODES = Object.freeze(['off', 'shadow', 'live']);

export const CLOUD_LIVE_STRATEGY_MATRIX = Object.freeze({
  blockscan: Object.freeze({
    permitMode: 'standalone',
    backrunTrigger: 'off',
    requiresMevBlockerKey: false,
    independentStateStream: false,
    allowsPublicPammOverlay: false,
  }),
  backrun: Object.freeze({
    permitMode: 'backrun',
    backrunTrigger: 'mev-blocker,public-mempool,builder-state-stream',
    requiresMevBlockerKey: true,
    independentStateStream: true,
    allowsPublicPammOverlay: true,
    defaultPammOverlayMode: 'live',
  }),
  'public-mempool': Object.freeze({
    permitMode: 'backrun',
    backrunTrigger: 'public-mempool',
    requiresMevBlockerKey: false,
    independentStateStream: false,
    allowsPublicPammOverlay: false,
  }),
  'backrun-all': Object.freeze({
    permitMode: 'backrun',
    backrunTrigger: 'mev-blocker,public-mempool',
    requiresMevBlockerKey: true,
    independentStateStream: false,
    allowsPublicPammOverlay: false,
  }),
  'state-stream': Object.freeze({
    permitMode: 'backrun',
    backrunTrigger: 'builder-state-stream',
    requiresMevBlockerKey: false,
    independentStateStream: true,
    allowsPublicPammOverlay: false,
  }),
  'backrun-pamm': Object.freeze({
    permitMode: 'backrun',
    backrunTrigger: 'mev-blocker,public-mempool,builder-state-stream',
    requiresMevBlockerKey: true,
    independentStateStream: true,
    allowsPublicPammOverlay: true,
    defaultPammOverlayMode: 'shadow',
  }),
});

export function strategyRequiresMevBlockerKey(strategy = 'blockscan') {
  const entry = CLOUD_LIVE_STRATEGY_MATRIX[strategy];
  assert(entry !== undefined, `invalid strategy: ${strategy}`);
  return entry.requiresMevBlockerKey;
}

export function resolveClientPammOverlayMode(strategy = 'blockscan', requestedMode = undefined) {
  const entry = CLOUD_LIVE_STRATEGY_MATRIX[strategy];
  assert(entry !== undefined, `invalid strategy: ${strategy}`);
  let normalized;
  if (requestedMode !== undefined) {
    if (requestedMode === '0') normalized = 'off';
    else if (requestedMode === '1') normalized = 'live';
    else if (CLOUD_PAMM_OVERLAY_MODES.includes(requestedMode)) normalized = requestedMode;
    else assert.fail(`invalid pamm-overlay: ${requestedMode}`);
  }
  if (!entry.allowsPublicPammOverlay) {
    assert(
      normalized === undefined || normalized === 'off',
      `pamm-overlay=${requestedMode} requires --strategy backrun or backrun-pamm`,
    );
    return 'off';
  }
  return normalized ?? entry.defaultPammOverlayMode ?? 'shadow';
}

export function normalizeOwnerPrivateKey(value) {
  assert(typeof value === 'string' && /^(?:0x)?[0-9a-f]{64}$/i.test(value), 'primary OWNER_PRIVATE_KEY must be 64 hexadecimal digits, optionally prefixed by 0x');
  return '0x' + value.replace(/^0x/i, '');
}

export function normalizeMevBlockerKey(value) {
  assert(typeof value === 'string' && /^(?:0x)?[0-9a-f]{32,128}$/i.test(value), 'MEV_BLOCKER_KEY must be hexadecimal, optionally prefixed by 0x');
  return '0x' + value.replace(/^0x/i, '');
}

export function parseClientArgs(args) {
  let mode = 'check', blocks = 2500, resumePrices, freshPrices = false, profitMode, catchupSource, strategy, pammOverlay;
  const modes = args.filter(value => ['--check', '--broadcast', '--status', '--stop'].includes(value));
  assert(modes.length <= 1, 'choose one mode');
  if (modes.length) mode = modes[0].slice(2);
  const other = args.filter(value => !modes.includes(value));
  const seen = new Set();
  for (let i = 0; i < other.length; i++) {
    const key = other[i];
    assert(!seen.has(key), 'duplicate option'); seen.add(key);
    if (key === '--fresh-prices') {
      freshPrices = true;
      continue;
    }
    const value = other[++i];
    if (key === '--blocks') {
      assert(/^[1-9][0-9]*$/.test(value ?? ''), 'invalid block count');
      blocks = Number(value);
    } else if (key === '--resume-prices') {
      assert(['0', '1'].includes(value), '--resume-prices must be 0 or 1');
      resumePrices = value;
    } else if (key === '--profit-mode') {
      assert(['positive-ev', 'positive-gross-profit'].includes(value), 'invalid profit mode');
      profitMode = value;
    } else if (key === '--catchup-source') {
      assert(value === 'rpc', 'BIGQUERY_PROHIBITED: only rpc catchup source is allowed');
      catchupSource = value;
    } else if (key === '--strategy' || key === '--mode') {
      assert(CLOUD_LIVE_STRATEGIES.includes(value), `strategy must be one of: ${CLOUD_LIVE_STRATEGIES.join(', ')}`);
      assert(strategy === undefined, 'duplicate strategy');
      strategy = value;
    } else if (key === '--pamm-overlay') {
      assert(['off', 'shadow', 'live', '0', '1'].includes(value), 'pamm-overlay must be off, shadow, live, 0, or 1');
      pammOverlay = value === '0' ? 'off' : value === '1' ? 'live' : value;
    } else throw new Error('unknown option');
  }
  assert(!(freshPrices && resumePrices === '1'), 'cannot combine --fresh-prices with --resume-prices 1');
  if (freshPrices) resumePrices = '0';
  assert(Number.isSafeInteger(blocks) && blocks >= 1 && blocks <= 3000);
  assert(resumePrices === undefined || ['check', 'broadcast'].includes(mode), 'resume-prices is a start/check option');
  assert(profitMode === undefined || ['check', 'broadcast'].includes(mode), 'profit-mode is a start/check option');
  assert(catchupSource === undefined || ['check', 'broadcast'].includes(mode), 'catchup-source is a start/check option');
  assert(strategy === undefined || ['check', 'broadcast'].includes(mode), 'strategy is a start/check option');
  assert(pammOverlay === undefined || ['check', 'broadcast'].includes(mode), 'pamm-overlay is a start/check option');
  if (pammOverlay !== undefined) {
    resolveClientPammOverlayMode(strategy ?? 'blockscan', pammOverlay);
  }
  return { mode, blocks, resumePrices, freshPrices, profitMode, catchupSource, strategy, pammOverlay };
}

export async function main(args) {
  failureStage = 'argument validation';
  const { mode, blocks, resumePrices, freshPrices, profitMode, catchupSource, strategy, pammOverlay } = parseClientArgs(args);
  const isBackrunPermit = strategy !== undefined && strategy !== 'blockscan';
  const needsMevBlockerKey = strategy === 'backrun' || strategy === 'backrun-all' || strategy === 'backrun-pamm';
  failureStage = 'reading public launcher configuration';
  const folder = dirname(new URL(import.meta.url).pathname);
  const config = JSON.parse(readFileSync(join(folder, 'cloud-live-client.json'), 'utf8'));
  // Only public deployment coordinates are read for check/status/stop.
  for (const key of ['configuration', 'instance', 'project', 'zone']) assert(/^[a-zA-Z0-9._-]+$/.test(config[key]));
  for (const key of ['node', 'launcher']) assert(/^\/[a-zA-Z0-9/_.-]+$/.test(config[key]));
  if (config.profile !== undefined) assert(/^\/[a-zA-Z0-9/_.-]+$/.test(config.profile));
  let input;
  if (mode === 'broadcast') {
    failureStage = 'human confirmation';
    assert(process.stdin.isTTY && process.stdout.isTTY, 'start requires a human terminal');
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const gross = profitMode === 'positive-gross-profit';
      const confirmation = `START ${blocks}${isBackrunPermit ? ' BACKRUN' : ''}${gross ? ' POSITIVE-GROSS-PROFIT' : ''}`;
      const economics = gross
        ? 'EV-first trading: bid 99% AFTER gas for positive-EV candidates; only if none is sent, fall back to 99% BEFORE gas for positive gross profit. Gas losses accepted on fallback.'
        : 'Net-positive EV-gated trading.';
      const answer = await prompt.question(`This will start real trading for at most ${blocks} source blocks. ${economics} No auto-restart. Type ${confirmation} to continue: `);
      assert.equal(answer.trim(), confirmation, 'start cancelled');
    } finally { prompt.close(); }
    failureStage = 'reading local credentials';
    const secrets = parseEnv(readFileSync(config.envFile, 'utf8'));
    failureStage = 'validating credential format';
    input = JSON.stringify({ OWNER_PRIVATE_KEY: normalizeOwnerPrivateKey(secrets.OWNER_PRIVATE_KEY),
      ...(needsMevBlockerKey ? { MEV_BLOCKER_KEY: normalizeMevBlockerKey(secrets.MEV_BLOCKER_KEY) } : {}),
      confirmation: 'human-start' });
  }
  failureStage = 'connecting to cloud';
  const remote = ['sudo', '-n', config.node, config.launcher, '--' + mode, '--blocks', String(blocks),
    ...(freshPrices ? ['--fresh-prices'] : resumePrices === undefined ? [] : ['--resume-prices', resumePrices]),
    ...(profitMode === undefined ? [] : ['--profit-mode', profitMode]),
    ...(catchupSource === undefined ? [] : ['--catchup-source', catchupSource]),
    ...(strategy === undefined ? [] : ['--strategy', strategy]),
    ...(pammOverlay === undefined ? [] : ['--pamm-overlay', pammOverlay]),
    ...(config.profile === undefined ? [] : ['--profile', config.profile])].join(' ');
  const child = spawn('gcloud', ['--configuration=' + config.configuration, 'compute', 'ssh', config.instance,
    '--project=' + config.project, '--zone=' + config.zone, '--tunnel-through-iap', '--quiet', '--command=' + remote, '--', '-T'],
    { stdio: [input === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'] });
  if (input !== undefined) child.stdin.end(input);
  const result = await new Promise((done, fail) => { child.once('close', done); child.once('error', fail); });
  failureStage = 'cloud command response';
  assert.equal(result, 0, 'cloud command failed');
}

if (process.argv[1] && pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => { console.error(`Launch/check did not complete during ${failureStage}. Credentials have not been printed.`); process.exitCode = 1; });
}
