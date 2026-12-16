#!/usr/bin/env node
// Cloud-side atomic RSI ready-ticket publisher.
// Run ONLY after replay + fixes + tests + package-manual-live-release.mjs --switch-current succeed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLOUD_LIVE_STRATEGIES } from './cloud-live.mjs';

export const DEFAULT_MANUAL_LIVE_ROOT = '/opt/mev-cloud/manual-live';
export const DEFAULT_RSI_READY_FILENAME = 'rsi-ready.json';
const UNIT = 'mev-manual-bounded-live.service';

export function parsePublishRsiArgs(args) {
  let strategy = 'backrun';
  let blocks = 200;
  let freshPrices = false;
  let summary = '';
  let rootDir = DEFAULT_MANUAL_LIVE_ROOT;
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--fresh-prices') {
      freshPrices = true;
      continue;
    }
    const val = args[++i];
    if (key === '--strategy') {
      assert(CLOUD_LIVE_STRATEGIES.includes(val), `invalid strategy: ${val}`);
      strategy = val;
    } else if (key === '--blocks') {
      assert(/^[1-9][0-9]*$/.test(val ?? ''), 'invalid --blocks');
      blocks = Number(val);
      assert(blocks >= 1 && blocks <= 3000, '--blocks out of range 1..3000');
    } else if (key === '--summary') {
      assert(typeof val === 'string' && val.trim().length > 0, '--summary required');
      summary = val.trim().slice(0, 500);
    } else if (key === '--manual-live-root') {
      assert(typeof val === 'string' && val.startsWith('/'), 'invalid --manual-live-root');
      rootDir = val;
    } else {
      throw new Error(`unknown option: ${key}`);
    }
  }
  assert(summary.length > 0, 'publish-rsi-ready requires --summary "<what changed>"');
  return { strategy, blocks, freshPrices, summary, rootDir };
}

export function publishRsiReadyTicket(opts, deps = {}) {
  const execSyncFn = deps.spawnSync ?? spawnSync;
  const currentDir = join(opts.rootDir, 'current');
  const profilePath = join(currentDir, 'profile.json');
  assert(existsSync(profilePath), `missing profile.json at ${profilePath}`);
  const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
  assert(typeof profile.releaseSha256 === 'string' && /^[0-9a-f]{64}$/i.test(profile.releaseSha256), 'invalid profile.releaseSha256');
  assert(typeof profile.release === 'string' && profile.release.startsWith('/'), 'invalid profile.release');

  const launcherPath = join(currentDir, 'bounded-live-launcher.mjs');
  const nodeBin = profile.node || join(currentDir, 'bin/node');

  const statusRes = execSyncFn(nodeBin, [launcherPath, '--status'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(statusRes.status, 0, `--status check failed: ${statusRes.stderr || ''}`);
  const statusLines = statusRes.stdout.trim().split(/\r?\n/);
  const mainPidLine = statusLines.find((l) => l.startsWith('MainPID=')) ?? '';
  const activeStateLine = statusLines.find((l) => l.startsWith('ActiveState=')) ?? '';
  assert.equal(mainPidLine, 'MainPID=0', `cannot publish RSI ready ticket while live service is active (${mainPidLine}, ${activeStateLine})`);
  if (activeStateLine === 'ActiveState=failed') {
    execSyncFn('/usr/bin/systemctl', ['reset-failed', UNIT], { stdio: 'ignore', timeout: 10000 });
  } else {
    assert.equal(activeStateLine, 'ActiveState=inactive', `live service must be inactive before publishing RSI ticket (got ${activeStateLine})`);
  }

  const checkArgs = [
    launcherPath,
    '--check',
    '--strategy',
    opts.strategy,
    '--blocks',
    String(opts.blocks),
    ...(opts.freshPrices ? ['--fresh-prices'] : []),
  ];
  const checkRes = execSyncFn(nodeBin, checkArgs, { encoding: 'utf8', timeout: 60000 });
  assert.equal(checkRes.status, 0, `preflight --check failed (refusing to publish RSI ticket): ${checkRes.stderr || checkRes.stdout || ''}`);
  const checkJsonLine = checkRes.stdout.trim().split(/\r?\n/).reverse().find((l) => l.startsWith('{'));
  assert(checkJsonLine, 'missing JSON output from bounded-live-launcher --check');
  const checkData = JSON.parse(checkJsonLine);
  assert.equal(checkData.launchReady, true, 'bounded-live-launcher --check did not report launchReady=true');
  assert.equal(
    String(checkData.releaseSha256).toLowerCase(),
    profile.releaseSha256.toLowerCase(),
    'check releaseSha256 mismatch against current/profile.json',
  );

  const ticketPath = join(opts.rootDir, DEFAULT_RSI_READY_FILENAME);
  let prevEpoch = 0;
  if (existsSync(ticketPath)) {
    try {
      const prev = JSON.parse(readFileSync(ticketPath, 'utf8'));
      if (Number.isSafeInteger(prev.readyEpoch) && prev.readyEpoch > 0) {
        prevEpoch = prev.readyEpoch;
      }
    } catch {
      // Overwrite malformed older ticket cleanly.
    }
  }

  const ticket = {
    schemaVersion: 1,
    readyEpoch: prevEpoch + 1,
    release: profile.release,
    releaseName: basename(profile.release),
    releaseSha256: profile.releaseSha256.toLowerCase(),
    strategy: opts.strategy,
    blocks: opts.blocks,
    requiresFreshPrices: opts.freshPrices,
    verifiedResumePrices: checkData.resumePrices ?? (opts.freshPrices ? '0' : '1'),
    summary: opts.summary,
    publishedAt: new Date().toISOString(),
  };

  const tmpPath = `${ticketPath}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(ticket, null, 2) + '\n', { mode: 0o644 });
  renameSync(tmpPath, ticketPath);
  return ticket;
}

if (process.argv[1] && pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url) {
  const opts = parsePublishRsiArgs(process.argv.slice(2));
  const ticket = publishRsiReadyTicket(opts);
  console.log(JSON.stringify({ published: true, ticket }));
}
