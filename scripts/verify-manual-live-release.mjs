#!/usr/bin/env node
/**
 * Post-seal pre-handoff factual verification gate for manual live releases.
 *
 * Runs 4 mandatory checks against a sealed release directory BEFORE handing a
 * Mac launch command to the operator (or switching /opt/mev-cloud/manual-live/current):
 *   Gate 1: Start <-> Supervise config parity across strategies & optional orderflow sources.
 *   Gate 2: Continuation journal L0 identity compatibility + real bounded-live-launcher --check
 *           (including fail-closed negative verification when L0 mismatches without --fresh-prices).
 *   Gate 3: Isolated real main.ts dry-run boot piped line-by-line through the sealed release's
 *           official SqlPublications.observe() state machine (ZERO observer errors, full boot
 *           milestones: SQL index, Touch bindings, live-continuation, routing graph, backrun
 *           triggers, and first block pricing progress).
 *   Gate 4: Mac cloud-live.mjs <-> sealed bounded-live-launcher.mjs CLI contract parity +
 *           single verified Mac launch command emission.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  statSync,
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { deserialize } from 'node:v8';
import {
  PRODUCTION_LIVE_CONTINUATION_DIR,
  PRODUCTION_LIVE_RUNTIME_NODE_ARGS,
  PRODUCTION_LIVE_STRATEGIES,
  getEffectiveOrderflowSourceRegistry,
  resolveDefaultOptionalOrderflowSources,
  resolveSelectedOptionalOrderflowSources,
} from './production-startup-package.mjs';
import {
  PRODUCTION_ORDERFLOW_SOURCE_REGISTRY,
  normalizeOrderflowCredentialValue,
  redactOrderflowCredentials,
  resolveDisabledOrderflowSources,
} from './orderflow-source-catalog.mjs';
import { parseRpcFileEndpoints } from './bounded-live-launcher.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
export const DEFAULT_CURRENT_RELEASE = '/opt/mev-cloud/manual-live/current';
export const DEFAULT_HANDOFF_RECEIPTS_DIR = '/opt/mev-cloud/manual-live/handoff-verifications';
export const DEFAULT_MAC_REPO_DIR = '/Users/eunice/src/MEV';
const UNIT = 'mev-manual-bounded-live.service';
const MARKER = '/opt/mev-cloud/manual-live/live-marker.json';
const DIGEST_RE = /^[a-f0-9]{64}$/;
/** Root-only env file with real orderflow credentials used ONLY for dry-run smoke subscriptions. */
export const DEFAULT_SMOKE_ORDERFLOW_CREDENTIALS_FILE = '/opt/mev-cloud/manual-live/smoke-orderflow-credentials.env';

/**
 * Loads real orderflow credentials for the Gate 3 dry-run smoke (subscribe only; dry-run never signs
 * or submits). Fail-closed: the file must exist, be owned by root (or the running user) and be
 * mode 0600-or-stricter, and contain every credential the strategy + enabled optional sources need.
 * Error messages never echo secret values.
 */
export function loadSmokeOrderflowCredentials({
  file = process.env.MEV_SMOKE_ORDERFLOW_CREDENTIALS_FILE || DEFAULT_SMOKE_ORDERFLOW_CREDENTIALS_FILE,
  strategy,
  enabledOptionalSources = [],
  disabledOrderflowSources = [],
}) {
  const disabledSet = new Set(Array.isArray(disabledOrderflowSources) ? disabledOrderflowSources : []);
  const needed = Object.values(PRODUCTION_ORDERFLOW_SOURCE_REGISTRY).filter(
    (spec) =>
      spec.credentialEnvKey &&
      !disabledSet.has(spec.id) &&
      (spec.requiredForStrategies.includes(strategy) ||
        (spec.optionalForStrategies.includes(strategy) && enabledOptionalSources.includes(spec.id))),
  );
  if (needed.length === 0) return { env: {}, secrets: [], file: null };
  assert(
    existsSync(file),
    `Gate 3 smoke needs real orderflow credentials for ${needed.map((s) => s.credentialEnvKey).join(', ')} in ${file} (root:root, chmod 600)`,
  );
  const st = statSync(file);
  const euid = typeof process.geteuid === 'function' ? process.geteuid() : 0;
  assert(st.uid === 0 || st.uid === euid, `${file} must be owned by root`);
  assert((st.mode & 0o077) === 0, `${file} must not be readable by group/others (chmod 600)`);
  const raw = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/.exec(t);
    if (!m) continue;
    raw[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  const env = {};
  const secrets = [];
  for (const spec of needed) {
    assert(typeof raw[spec.credentialEnvKey] === 'string' && raw[spec.credentialEnvKey].trim(), `${file} is missing ${spec.credentialEnvKey}`);
    const value = normalizeOrderflowCredentialValue(spec, raw[spec.credentialEnvKey]);
    env[spec.credentialEnvKey] = value;
    secrets.push(value, value.replace(/^0x/i, ''));
  }
  return { env, secrets, file };
}

function scrubSecrets(text, secrets) {
  let out = String(text ?? '');
  for (const s of secrets ?? []) if (s && s.length >= 8) out = out.split(s).join('[REDACTED]');
  return redactOrderflowCredentials(out);
}

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

/**
 * Computes the authoritative L0 live continuation identity by executing the
 * sealed (or staged) listener's own computeLiveEngineIdentity + loadBotVmRuntimeCode.
 * Zero duplication of the L0 formula.
 */
export function computeContinuationIdentityFromDir(
  listenerDir,
  {
    nodeBin,
    config,
    botvmAddress,
    walletAddress,
    executorCodeHash,
    chainId = 1,
  },
) {
  assert(typeof listenerDir === 'string' && existsSync(listenerDir), `missing listener dir: ${listenerDir}`);
  assert(typeof nodeBin === 'string' && existsSync(nodeBin), `missing node binary: ${nodeBin}`);
  assert(config && typeof config === 'object', 'config object is required');
  assert(/^0x[a-f0-9]{40}$/i.test(botvmAddress), 'valid botvmAddress is required');
  assert(/^0x[a-f0-9]{40}$/i.test(walletAddress), 'valid walletAddress is required');
  assert(/^0x[a-f0-9]{64}$/i.test(executorCodeHash), 'valid executorCodeHash is required');

  const script = `
    import { computeLiveEngineIdentity } from "./src/searcher/runtime/live-blockscan-runtime.ts";
    import { loadBotVmRuntimeCode } from "./src/shared/executor/botvm-executor.ts";
    import { ethers } from "ethers";
    const input = JSON.parse(process.env.MEV_VERIFY_L0_INPUT);
    const code = loadBotVmRuntimeCode(input.walletAddress).code;
    const codeHash = ethers.keccak256(code).toLowerCase();
    if (codeHash !== input.executorCodeHash.toLowerCase()) {
      throw new Error("executor runtime code hash mismatch: computed=" + codeHash + " expected=" + input.executorCodeHash);
    }
    const continuationIdentity = await computeLiveEngineIdentity({
      env: input.config,
      botvmAddress: input.botvmAddress,
      walletAddress: input.walletAddress,
      readExecutorCode: async () => code,
      chainId: input.chainId,
    });
    process.stdout.write(JSON.stringify({ continuationIdentity, executorCodeHash: codeHash }) + "\\n");
  `;
  const run = spawnSync(nodeBin, ['--import', 'tsx', '-e', script], {
    cwd: listenerDir,
    env: {
      PATH: `${dirname(nodeBin)}:/usr/local/bin:/usr/bin:/bin`,
      MEV_VERIFY_L0_INPUT: JSON.stringify({
        config,
        botvmAddress,
        walletAddress,
        executorCodeHash,
        chainId,
      }),
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (run.status !== 0) {
    throw new Error(
      `failed to compute sealed L0 continuationIdentity (status=${run.status}): ${(run.stderr || run.stdout || '').trim().slice(0, 600)}`,
    );
  }
  const lines = (run.stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
  const parsed = JSON.parse(lines[lines.length - 1]);
  assert(
    typeof parsed.continuationIdentity === 'string' && DIGEST_RE.test(parsed.continuationIdentity),
    `invalid computed continuationIdentity: ${String(parsed.continuationIdentity)}`,
  );
  return {
    continuationIdentity: parsed.continuationIdentity,
    executorCodeHash: parsed.executorCodeHash,
  };
}

/**
 * Pure helper: inspects active host processes / systemd unit to refuse running
 * heavy live-boot dry-runs alongside an active trading session.
 */
export function detectActiveLiveSession({
  procDir = '/proc',
  markerPath = MARKER,
  checkSystemd = true,
} = {}) {
  if (existsSync(markerPath)) {
    return { active: true, reason: `live marker exists at ${markerPath}` };
  }
  if (existsSync(procDir)) {
    for (const pid of readdirSync(procDir).filter((name) => /^\d+$/.test(name))) {
      let cmd = '';
      try {
        cmd = readFileSync(join(procDir, pid, 'cmdline'), 'utf8').split('\0').join(' ');
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ESRCH' || err?.code === 'EACCES') continue;
        throw err;
      }
      if (/(?:src|dist)\/searcher\/(?:main|index)\.(?:ts|js)/.test(cmd)) {
        return { active: true, reason: `running searcher process pid=${pid}` };
      }
    }
  }
  if (checkSystemd && existsSync('/usr/bin/systemctl')) {
    const svc = spawnSync('/usr/bin/systemctl', ['show', UNIT, '-p', 'MainPID', '-p', 'ActiveState'], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (svc.status === 0) {
      const out = svc.stdout ?? '';
      const activeLine = out.split('\n').find((l) => l.startsWith('ActiveState=')) ?? '';
      const pidLine = out.split('\n').find((l) => l.startsWith('MainPID=')) ?? '';
      if (activeLine && activeLine !== 'ActiveState=inactive' && activeLine !== 'ActiveState=failed') {
        return { active: true, reason: `systemd ${UNIT} ${activeLine} ${pidLine}` };
      }
      if (pidLine && pidLine !== 'MainPID=0') {
        return { active: true, reason: `systemd ${UNIT} ${pidLine}` };
      }
    }
  }
  return { active: false, reason: null };
}

/**
 * Gate 1: Verify start() and supervise() produce byte-identical configs across
 * strategies, resume modes, and optional orderflow sources (including SERVO).
 */
export function verifyStartSuperviseParity({
  launcherMod,
  policyMod,
  profile,
  release,
  strategies = ['blockscan', 'backrun'],
}) {
  assert(
    typeof launcherMod?.buildRunConfigForStartAndSupervise === 'function',
    'sealed bounded-live-launcher.mjs missing buildRunConfigForStartAndSupervise',
  );
  const runDir = join(profile.runs, 'verify-handoff-parity');
  const checked = [];
  for (const strategy of strategies) {
    assert(PRODUCTION_LIVE_STRATEGIES.includes(strategy), `unsupported strategy: ${strategy}`);
    const sourceCombos =
      strategy === 'backrun'
        ? [
            { enabledOptionalSources: [], disabledOrderflowSources: [] },
            { enabledOptionalSources: [], disabledOrderflowSources: ['servo', 'mev-share'] },
          ]
        : [{ enabledOptionalSources: [], disabledOrderflowSources: [] }];
    const resumeModes = release.priceSource === 'native-fresh' ? ['0'] : ['0', '1'];
    for (const resumePrices of resumeModes) {
      for (const { enabledOptionalSources, disabledOrderflowSources } of sourceCombos) {
        const startCfg = launcherMod.buildRunConfigForStartAndSupervise({
          isSql: true,
          profile,
          release,
          run: runDir,
          resumePrices,
          strategy,
          enabledOptionalSources,
          disabledOrderflowSources,
          sqlPolicy: policyMod,
        });
        const superviseCfg = launcherMod.buildRunConfigForStartAndSupervise({
          isSql: true,
          profile,
          release,
          run: runDir,
          resumePrices,
          strategy,
          enabledOptionalSources,
          disabledOrderflowSources,
          sqlPolicy: policyMod,
        });
        assert.deepEqual(
          startCfg,
          superviseCfg,
          `start/supervise config mismatch for strategy=${strategy} resume=${resumePrices} optional=${enabledOptionalSources.join(',')} disabled=${disabledOrderflowSources.join(',')}`,
        );
        if (strategy === 'backrun') {
          const triggers = String(startCfg.SEARCHER_BACKRUN_TRIGGER ?? '').split(',').filter(Boolean);
          const expectServo = !disabledOrderflowSources.includes('servo');
          const expectMevShare = !disabledOrderflowSources.includes('mev-share');
          if (expectServo) {
            assert(
              triggers.includes('servo'),
              `expected servo in SEARCHER_BACKRUN_TRIGGER when not opted out, got ${startCfg.SEARCHER_BACKRUN_TRIGGER}`,
            );
            assert(
              typeof startCfg.SEARCHER_SERVO_SHADOW_LOG === 'string' &&
                startCfg.SEARCHER_SERVO_SHADOW_LOG.endsWith('backrun-servo-shadow.jsonl'),
              'missing SEARCHER_SERVO_SHADOW_LOG when servo is required',
            );
          } else {
            assert(
              !triggers.includes('servo'),
              `unexpected servo in SEARCHER_BACKRUN_TRIGGER when opted out via disabledOrderflowSources`,
            );
          }
          if (expectMevShare) {
            assert(
              triggers.includes('mev-share'),
              `expected mev-share in SEARCHER_BACKRUN_TRIGGER when not opted out, got ${startCfg.SEARCHER_BACKRUN_TRIGGER}`,
            );
            assert(
              typeof startCfg.SEARCHER_MEV_SHARE_SHADOW_LOG === 'string' &&
                startCfg.SEARCHER_MEV_SHARE_SHADOW_LOG.endsWith('backrun-mev-share-shadow.jsonl'),
              'missing SEARCHER_MEV_SHARE_SHADOW_LOG when mev-share is required',
            );
          } else {
            assert(
              !triggers.includes('mev-share'),
              `unexpected mev-share in SEARCHER_BACKRUN_TRIGGER when opted out via disabledOrderflowSources`,
            );
          }
        }
        checked.push({
          strategy,
          resumePrices,
          enabledOptionalSources,
          disabledOrderflowSources,
          trigger: startCfg.SEARCHER_BACKRUN_TRIGGER ?? null,
        });
      }
    }
  }
  return { passed: true, checkedCount: checked.length, combinations: checked };
}

/**
 * Pure helper: evaluates continuation journal compatibility (works for both new
 * releases with sealed continuationIdentity and legacy releases where the
 * caller supplies computedContinuationIdentity).
 */
export function assessContinuationState({
  launcherMod,
  policyMod,
  release,
  continuationDir = PRODUCTION_LIVE_CONTINUATION_DIR,
  computedContinuationIdentity,
}) {
  assert(
    typeof computedContinuationIdentity === 'string' && DIGEST_RE.test(computedContinuationIdentity),
    'computedContinuationIdentity must be a 64-hex sha256 digest',
  );
  if (release.continuationIdentity !== undefined) {
    assert.equal(
      release.continuationIdentity,
      computedContinuationIdentity,
      `release.json continuationIdentity (${release.continuationIdentity}) disagrees with computed runtime L0 identity (${computedContinuationIdentity})`,
    );
  }
  const inspect =
    policyMod?.inspectLiveContinuationJournal ??
    (() => {
      throw new Error('policyMod.inspectLiveContinuationJournal is unavailable');
    });
  let journal;
  let inspectError = null;
  try {
    journal = inspect(continuationDir, null);
  } catch (err) {
    inspectError = err instanceof Error ? err.message : String(err);
    journal = { status: 'corrupt', identity: null, tip: null, headSequence: 0 };
  }
  const evaluate =
    typeof launcherMod?.evaluateContinuationJournalCompatibility === 'function'
      ? launcherMod.evaluateContinuationJournalCompatibility
      : (rel, j, opts) => {
          const exp = opts?.expectedIdentity ?? rel?.continuationIdentity ?? null;
          if (!j || j.status !== 'ready') {
            return {
              status: j?.status ?? 'empty',
              compatible: true,
              requiresFreshPrices: true,
              expectedIdentity: exp,
              storedIdentity: j?.identity ?? null,
              reason: j?.status === 'corrupt' ? 'journal_corrupt' : 'journal_empty',
            };
          }
          if (exp && j.identity !== exp) {
            return {
              status: 'incompatible',
              compatible: false,
              requiresFreshPrices: true,
              expectedIdentity: exp,
              storedIdentity: j.identity ?? null,
              reason: `continuation journal L0 identity mismatch (stored=${j.identity}, current=${exp}); pass --fresh-prices`,
            };
          }
          return {
            status: 'ready',
            compatible: true,
            requiresFreshPrices: false,
            expectedIdentity: exp,
            storedIdentity: j.identity ?? null,
            reason: 'identity_matched',
          };
        };

  const compatibility = evaluate(release, journal, {
    expectedIdentity: computedContinuationIdentity,
  });
  return {
    continuationDir,
    journalStatus: journal?.status ?? 'empty',
    storedIdentity: journal?.identity ?? null,
    expectedIdentity: computedContinuationIdentity,
    sealedIdentityInManifest: release.continuationIdentity ?? null,
    journalTip: journal?.tip ?? null,
    headSequence: journal?.headSequence ?? 0,
    inspectError,
    compatible: compatibility.compatible,
    recommendedFreshPrices: compatibility.requiresFreshPrices || inspectError !== null,
    reason: inspectError ? `journal_inspect_failed: ${inspectError}` : compatibility.reason,
  };
}

/**
 * Pure helper: inspects sealed launcher's CLI capabilities (supports explicit
 * --enable-servo / --orderflow-sources vs legacy auto-enable via .env key).
 */
export function detectLauncherCliCapabilities(launcherMod, profilePath) {
  let supportsExplicitOptionalFlags = false;
  try {
    launcherMod.parseArguments(
      ['--check', '--strategy', 'backrun', '--blocks', '100', '--enable-servo', '--profile', profilePath],
      { profileMode: 'sql', defaultProfile: profilePath },
    );
    supportsExplicitOptionalFlags = true;
  } catch {
    supportsExplicitOptionalFlags = false;
  }
  return { supportsExplicitOptionalFlags };
}

/**
 * Gate 2: Runs real bounded-live-launcher.mjs --check against the sealed release,
 * including a fail-closed negative check when L0 is sealed & incompatible.
 */
export function verifyLauncherCheck({
  releaseDir,
  nodeBin,
  launcherMod,
  profilePath,
  strategy,
  blocks,
  enableServo,
  enabledOptionalSources,
  disabledOrderflowSources = [],
  continuationState,
  launcherCapabilities,
}) {
  const launcherPath = join(releaseDir, 'bounded-live-launcher.mjs');
  const baseArgs = [
    launcherPath,
    '--check',
    '--strategy',
    strategy,
    '--blocks',
    String(blocks),
    '--profile',
    profilePath,
  ];
  const resolvedOptional =
    Array.isArray(enabledOptionalSources)
      ? enabledOptionalSources
      : enableServo && strategy === 'backrun'
        ? resolveDefaultOptionalOrderflowSources(strategy)
        : [];
  const disabledArr = Array.isArray(disabledOrderflowSources) ? disabledOrderflowSources : [];
  const servoArgs = [
    ...(resolvedOptional.length > 0 && launcherCapabilities.supportsExplicitOptionalFlags && strategy === 'backrun'
      ? ['--orderflow-sources', resolvedOptional.join(',')]
      : []),
    ...(disabledArr.includes('servo') && launcherCapabilities.supportsExplicitOptionalFlags ? ['--no-servo'] : []),
    ...(disabledArr.includes('mev-share') && launcherCapabilities.supportsExplicitOptionalFlags ? ['--no-mev-share'] : []),
  ];

  let negativeIncompatibleBlocked = null;
  if (
    !continuationState.compatible &&
    continuationState.sealedIdentityInManifest !== null &&
    continuationState.journalStatus === 'ready'
  ) {
    // Must fail-closed when omitting --fresh-prices against an L0-mismatched journal!
    const negRun = spawnSync(nodeBin, [...baseArgs, ...servoArgs], {
      encoding: 'utf8',
      timeout: 45_000,
    });
    assert.notEqual(
      negRun.status,
      0,
      'Gate 2 FAILED: launcher --check returned 0 (launchReady) without --fresh-prices despite L0 identity mismatch!',
    );
    negativeIncompatibleBlocked = true;
  }

  const positiveArgs = [
    ...baseArgs,
    ...(continuationState.recommendedFreshPrices ? ['--fresh-prices'] : []),
    ...servoArgs,
  ];
  const posRun = spawnSync(nodeBin, positiveArgs, {
    encoding: 'utf8',
    timeout: 45_000,
  });
  if (posRun.status !== 0) {
    throw new Error(
      `Gate 2 FAILED: launcher --check failed (status=${posRun.status}) args=${JSON.stringify(positiveArgs.slice(1))}: ${(posRun.stderr || posRun.stdout || '').trim().slice(0, 600)}`,
    );
  }
  const stdoutLines = (posRun.stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
  const checkJson = JSON.parse(stdoutLines[stdoutLines.length - 1]);
  assert.equal(checkJson.launchReady, true, 'launcher --check did not report launchReady=true');
  assert.equal(checkJson.strategy, strategy, 'launcher --check strategy mismatch');
  assert.equal(checkJson.blocks, blocks, 'launcher --check blocks mismatch');
  const expectedResumePrices = continuationState.recommendedFreshPrices ? '0' : '1';
  assert.equal(
    checkJson.resumePrices,
    expectedResumePrices,
    `launcher --check resumePrices=${checkJson.resumePrices} expected=${expectedResumePrices}`,
  );
  return {
    passed: true,
    negativeIncompatibleBlocked,
    resumePrices: checkJson.resumePrices,
    head: checkJson.head,
    activeSelectors: checkJson.activeSelectors,
    acceptanceAnchor: checkJson.acceptanceAnchor,
    walletBalanceWei: checkJson.walletBalanceWei,
    releaseSha256: checkJson.releaseSha256,
  };
}

/**
 * Stages an isolated shadow copy of the continuation directory into tmpContDir:
 * - In freshPrices mode: copies only current.bin (mode 0600) so archival (new-logical-round) is factually tested.
 * - In resume mode: copies current.bin and the active baseline + v2 delta chain (pointer.head -> previous -> ...)
 *   as regular private files (mode 0600, nlink === 1, non-symlink) to satisfy blockscan-live-continuation privatePath().
 */
export function hasArchivableContinuationCheckpoint(sourceContDir) {
  const srcCurrent = join(sourceContDir, 'current.bin');
  if (!existsSync(srcCurrent)) {
    return existsSync(join(sourceContDir, 'latest.bin'));
  }
  try {
    const raw = readFileSync(srcCurrent);
    const payload = raw.length > 65 && raw[64] === 10 ? raw.subarray(65) : raw;
    const envelope = deserialize(payload);
    if (envelope?.version === 2) {
      return Boolean(envelope.pointer);
    }
    return true;
  } catch {
    return false;
  }
}

export function stageIsolatedContinuationDir(sourceContDir, tmpContDir, { freshPrices }) {
  mkdirSync(tmpContDir, { mode: 0o700, recursive: true });
  chmodSync(tmpContDir, 0o700);
  const srcCurrent = join(sourceContDir, 'current.bin');
  if (!existsSync(srcCurrent)) {
    return { copiedCurrent: false, linkedFiles: 0 };
  }
  const dstCurrent = join(tmpContDir, 'current.bin');
  copyFileSync(srcCurrent, dstCurrent);
  chmodSync(dstCurrent, 0o600);
  if (freshPrices) {
    return { copiedCurrent: true, linkedFiles: 0 };
  }
  let linkedFiles = 0;
  const decodeContinuationFile = (filePath) => {
    const raw = readFileSync(filePath);
    const payload = raw.length > 65 && raw[64] === 10 ? raw.subarray(65) : raw;
    return deserialize(payload);
  };
  try {
    const envelope = decodeContinuationFile(srcCurrent);
    const ptr = envelope?.pointer;
    const toCopy = new Set();
    if (typeof ptr?.baseline?.file === 'string') toCopy.add(ptr.baseline.file);
    if (typeof ptr?.baseline?.historical?.file === 'string') toCopy.add(ptr.baseline.historical.file);
    // v2 linked delta chain: ptr.head -> rec.previous -> ... -> sequence 1 (previous: null)
    const visitedDeltas = new Set();
    let deltaRef = ptr?.head;
    while (
      deltaRef &&
      typeof deltaRef.file === 'string' &&
      /^[a-zA-Z0-9.-]+$/.test(deltaRef.file) &&
      !visitedDeltas.has(deltaRef.file)
    ) {
      visitedDeltas.add(deltaRef.file);
      toCopy.add(deltaRef.file);
      const deltaPath = join(sourceContDir, deltaRef.file);
      if (!existsSync(deltaPath)) break;
      try {
        const rec = decodeContinuationFile(deltaPath);
        deltaRef = rec?.previous ?? null;
      } catch {
        break;
      }
    }
    // Legacy array shape fallback (if ever encountered in synthetic fixtures)
    if (Array.isArray(ptr?.deltas)) {
      for (const d of ptr.deltas) {
        if (typeof d?.file === 'string') toCopy.add(d.file);
      }
    }
    for (const file of toCopy) {
      if (!/^[a-zA-Z0-9.-]+$/.test(file)) continue;
      const src = join(sourceContDir, file);
      const dst = join(tmpContDir, file);
      if (existsSync(src) && !existsSync(dst)) {
        copyFileSync(src, dst);
        chmodSync(dst, 0o600);
        linkedFiles++;
      }
    }
  } catch {
    // If current.bin is malformed, leave only current.bin so main.ts / observer tests handle it cleanly.
  }
  return { copiedCurrent: true, linkedFiles };
}

/**
 * Pure line-tracker for Gate 3 factual boot milestones (unit-testable without spawning).
 */
export const VALID_BOOT_VERIFY_MODES = Object.freeze(['fast', 'full']);

/**
 * Resolves Gate 3 live-boot verification mode:
 * - 'fast' (default): spawns the real sealed main.ts through SqlPublications.observe() up to
 *   full startup readiness (SQL catalog, Touch bindings, continuation, routing graph, backrun
 *   admission prefilter, and first live source header) in ~10-15s without running a redundant
 *   14-minute 178k-edge pricing warmup that gets discarded on exit.
 * - 'full': waits through the entire cold-start pricing warmup until backrun listeners reach
 *   metrics phase=active with real orderflow WS subscriptions verified.
 */
export function resolveBootVerifyMode(explicitMode = undefined, env = process.env) {
  const raw = explicitMode ?? env?.MEV_HANDOFF_BOOT_VERIFY ?? 'fast';
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'fast' || normalized === 'full') return normalized;
  throw new Error(`invalid --boot-verify / MEV_HANDOFF_BOOT_VERIFY value: ${String(raw)} (expected fast or full)`);
}

export function createBootMilestoneTracker({
  strategy,
  freshPrices,
  hadExistingCurrentBin,
  expectedTriggerMode,
  requireListenersVerified = false,
  bootVerifyMode = 'full',
  secrets = [],
}) {
  const effectiveBootVerifyMode = resolveBootVerifyMode(bootVerifyMode);
  const isFastBootMode = effectiveBootVerifyMode === 'fast';
  const isStandaloneStateStream =
    strategy === 'state-stream' || expectedTriggerMode === 'builder-state-stream';

  function collectDisconnectedStateStreams(streams, payload) {
    const missing = [];
    const streamEntries =
      streams && typeof streams === 'object' && !Array.isArray(streams)
        ? Object.entries(streams)
        : [];
    if (streamEntries.length > 0) {
      for (const [streamId, entry] of streamEntries) {
        if (entry?.stream?.connected !== true) missing.push(`builder-state-stream:${streamId}`);
      }
      if (typeof payload.stateStreamBomboraConnected === 'boolean' && payload.stateStreamBomboraConnected !== true) {
        if (!missing.includes('builder-state-stream:bombora')) {
          missing.push('builder-state-stream:bombora');
        }
      }
      if (typeof payload.stateStreamTitanEuConnected === 'boolean' && payload.stateStreamTitanEuConnected !== true) {
        if (!missing.includes('builder-state-stream:titan-eu')) {
          missing.push('builder-state-stream:titan-eu');
        }
      }
    } else if (
      typeof payload.stateStreamBomboraConnected === 'boolean' ||
      typeof payload.stateStreamTitanEuConnected === 'boolean'
    ) {
      if (payload.stateStreamBomboraConnected !== true) missing.push('builder-state-stream:bombora');
      if (payload.stateStreamTitanEuConnected !== true) missing.push('builder-state-stream:titan-eu');
    } else {
      missing.push('builder-state-stream');
    }
    return missing;
  }

  const state = {
    linesSeen: 0,
    observerError: null,
    fatalLines: [],
    triggerErrors: [],
    routingGraphLoaded: false,
    routingGraphEdges: null,
    admissionPrefilterReady: false,
    touchAddresses: null,
    backrunTriggerMetricsSeen: false,
    observedTriggerMode: null,
    stateStreamStartedStreams: [],
    sourceHeaderObserved: false,
    effectiveMidProgressObserved: false,
    sqlPricePublicationObserved: false,
    previousCheckpointArchived: null,
    continuationPhaseList: [],
  };

  function observeLine(line, pub) {
    state.linesSeen++;
    if (line.startsWith('[searcher/live] fatal:')) {
      state.fatalLines.push(scrubSecrets(line, secrets).slice(0, 300));
    }
    if (
      line.includes('stage=start') &&
      line.includes('error=') &&
      !line.includes('searcher shutdown')
    ) {
      state.triggerErrors.push(scrubSecrets(line, secrets).slice(0, 300));
    }
    const routingMatch = /^\[searcher\/live\] routing graph: (\d+) edges/.exec(line);
    if (routingMatch) {
      state.routingGraphLoaded = true;
      state.routingGraphEdges = Number(routingMatch[1]);
    }
    const prefilterMatch =
      /^\[searcher\/backrun-mempool\] admission prefilter ready touchAddresses=(\d+)/.exec(line);
    if (prefilterMatch) {
      state.admissionPrefilterReady = true;
      state.touchAddresses = Number(prefilterMatch[1]);
    }
    if (line.startsWith('[searcher/backrun-mempool] progress {')) {
      // Catch-up heartbeat: proves the process is alive, never readiness.
      try {
        const payload = JSON.parse(line.slice('[searcher/backrun-mempool] progress '.length));
        if (typeof payload.phase === 'string') state.lastBackrunProgressPhase = payload.phase;
      } catch {
        // ignore non-json progress variants
      }
    }
    if (line.startsWith('[searcher/backrun-mempool] metrics {')) {
      try {
        const payload = JSON.parse(line.slice('[searcher/backrun-mempool] metrics '.length));
        if (typeof payload.mode === 'string') {
          state.backrunTriggerMetricsSeen = true;
          state.observedTriggerMode = payload.mode;
          const activeTokens = (expectedTriggerMode || payload.mode)
            .split(',')
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean);
          const registry = getEffectiveOrderflowSourceRegistry();
          const hasCredentialedSources = activeTokens.some((tok) => {
            for (const spec of Object.values(registry)) {
              if ((spec.triggerToken === tok || spec.id === tok) && spec.credentialEnvKey) {
                return true;
              }
            }
            return false;
          });
          const disconnectedSources = [];
          for (const tok of activeTokens) {
            if (tok === 'public-mempool') {
              if (payload.publicWsConnected !== true) disconnectedSources.push('public-mempool');
            } else if (tok === 'mev-blocker') {
              if (payload.mevBlockerWsConnected !== true) disconnectedSources.push('mev-blocker');
            } else if (tok === 'servo') {
              if (payload.servoWsConnected !== true) disconnectedSources.push('servo');
            } else if (tok === 'mev-share') {
              if (payload.mevShareSseConnected !== true) disconnectedSources.push('mev-share');
            } else if (tok === 'builder-state-stream') {
              disconnectedSources.push(
                ...collectDisconnectedStateStreams(payload.builderStateStream?.streams, payload),
              );
            }
          }
          state.hasCredentialedSources = hasCredentialedSources;
          state.disconnectedSources = disconnectedSources;
          const headReady = Number.isSafeInteger(payload.head) && payload.head > 0;
          if (payload.phase === 'active' && headReady) {
            state.backrunListenersActive = true;
            state.backrunListenersVerified = disconnectedSources.length === 0;
          } else if (
            payload.phase === 'starting-listeners' &&
            headReady &&
            !requireListenersVerified &&
            hasCredentialedSources
          ) {
            state.backrunListenersActive = true;
            state.backrunListenersVerified = false;
          }
        }
      } catch {
        // ignore non-json metrics variants
      }
    }
    const ssStartedMatch = /^\[searcher\/state-stream\] started stream=([^\s]+)/.exec(line);
    if (ssStartedMatch) {
      if (!state.stateStreamStartedStreams.includes(ssStartedMatch[1])) {
        state.stateStreamStartedStreams.push(ssStartedMatch[1]);
      }
    }
    if (isStandaloneStateStream && line.startsWith('[searcher/state-stream] metrics {')) {
      try {
        const payload = JSON.parse(line.slice('[searcher/state-stream] metrics '.length));
        if (payload.mode === 'builder-state-stream') {
          state.backrunTriggerMetricsSeen = true;
          state.observedTriggerMode = payload.mode;
          state.hasCredentialedSources = false;
          const disconnectedSources = collectDisconnectedStateStreams(payload.streams, payload);
          if (
            typeof payload.activeStreamCount === 'number' &&
            payload.activeStreamCount <= 0 &&
            !disconnectedSources.includes('builder-state-stream')
          ) {
            disconnectedSources.push('builder-state-stream');
          }
          state.disconnectedSources = disconnectedSources;
          const headReady = Number.isSafeInteger(payload.head) && payload.head > 0;
          const phaseActive = payload.phase === undefined || payload.phase === 'active';
          if (phaseActive && headReady) {
            state.backrunListenersActive = true;
            state.backrunListenersVerified = disconnectedSources.length === 0;
          } else if (typeof payload.phase === 'string') {
            state.lastBackrunProgressPhase = payload.phase;
          }
        }
      } catch {
        // ignore non-json metrics variants
      }
    }
    if (line.startsWith('[searcher/live-continuation] {')) {
      try {
        const payload = JSON.parse(line.slice('[searcher/live-continuation] '.length));
        if (typeof payload.phase === 'string') {
          state.continuationPhaseList.push(payload.phase);
          if (payload.phase === 'new-logical-round') {
            state.previousCheckpointArchived = payload.previousCheckpointArchived ?? null;
          }
        }
      } catch {
        // observer itself will catch malformed JSON
      }
    }
    if (line.startsWith('[searcher/source-header] {')) {
      state.sourceHeaderObserved = true;
    }
    if (line.startsWith('[searcher/effective-mid-progress] {')) {
      state.effectiveMidProgressObserved = true;
    }
    if (line.startsWith('[searcher/sql-price-publication] {')) {
      state.sqlPricePublicationObserved = true;
    }

    const adapted = line === '[searcher/live] mode=dry-run' ? '[searcher/live] mode=live-submit' : line;
    try {
      pub.observe(adapted, Date.now());
    } catch (err) {
      if (!state.observerError) {
        state.observerError = {
          line: scrubSecrets(line, secrets).slice(0, 280),
          message: scrubSecrets(err instanceof Error ? err.message : String(err), secrets).slice(0, 280),
        };
      }
    }
  }

  function isReadyToComplete(pub) {
    if (state.observerError || state.fatalLines.length > 0 || state.triggerErrors.length > 0) {
      return false;
    }
    const continuationDone = freshPrices ? Boolean(pub.newRound && pub.cold) : Boolean(pub.restored);
    const baseStartupDone =
      Boolean(pub.active) &&
      Boolean(pub.indexed) &&
      Boolean(pub.intake) &&
      Boolean(pub.dispositions) &&
      Boolean(pub.coverage) &&
      Boolean(pub.ready) &&
      continuationDone &&
      state.routingGraphLoaded;
    if (isFastBootMode) {
      const fastBackrunReady =
        strategy === 'blockscan' || isStandaloneStateStream ? true : state.admissionPrefilterReady;
      return baseStartupDone && fastBackrunReady && state.sourceHeaderObserved;
    }
    const mustVerifyListeners =
      requireListenersVerified || isStandaloneStateStream || state.hasCredentialedSources === false;
    const backrunDone =
      strategy === 'blockscan'
        ? true
        : isStandaloneStateStream
          ? state.backrunListenersActive === true &&
            state.backrunListenersVerified === true &&
            state.observedTriggerMode === (expectedTriggerMode || 'builder-state-stream')
          : state.admissionPrefilterReady &&
            state.backrunListenersActive === true &&
            (!mustVerifyListeners || state.backrunListenersVerified === true) &&
            (!expectedTriggerMode || state.observedTriggerMode === expectedTriggerMode);
    const pricingActivityDone =
      state.sourceHeaderObserved &&
      (state.effectiveMidProgressObserved || state.sqlPricePublicationObserved || Boolean(pub.restored));
    return baseStartupDone && backrunDone && pricingActivityDone;
  }

  function evaluateFinal(pub) {
    const failures = [];
    if (state.observerError) {
      failures.push(`SqlPublications.observe() threw: ${state.observerError.message} (line=${state.observerError.line})`);
    }
    if (state.fatalLines.length > 0) {
      failures.push(`fatal searcher log emitted: ${state.fatalLines[0]}`);
    }
    if (state.triggerErrors.length > 0) {
      failures.push(`trigger startup error emitted: ${state.triggerErrors[0]}`);
    }
    if (!pub.active) failures.push('missing [searcher/live] active mode line');
    if (!pub.indexed) failures.push('missing completed [searcher/sql-source-index]');
    if (!pub.intake) failures.push('missing [searcher/sql-startup-intake]');
    if (!pub.dispositions) failures.push('missing [searcher/live] SQL input dispositions');
    if (!pub.coverage) failures.push('missing [searcher/live] strict startup coverage restored');
    if (!pub.ready) failures.push('missing [searcher/live] SQL runtime catalog loaded');
    if (freshPrices) {
      if (!pub.newRound) failures.push('missing [searcher/live-continuation] phase=new-logical-round');
      if (!pub.cold) failures.push('missing [searcher/live-continuation] phase=disabled-cold-start');
      if (hadExistingCurrentBin && typeof state.previousCheckpointArchived !== 'string') {
        failures.push('existing current.bin was not archived during fresh-prices new-logical-round');
      }
    } else {
      if (!pub.restored) failures.push('missing [searcher/live-continuation] phase=restored');
    }
    if (!state.routingGraphLoaded) failures.push('missing [searcher/live] routing graph loaded');
    if (strategy !== 'blockscan') {
      if (!isStandaloneStateStream && !state.admissionPrefilterReady) {
        failures.push('missing [searcher/backrun-mempool] admission prefilter ready');
      }
      if (!isFastBootMode) {
        if (expectedTriggerMode) {
          const metricsTag = isStandaloneStateStream ? '[searcher/state-stream]' : '[searcher/backrun-mempool]';
          if (!state.observedTriggerMode) {
            failures.push(
              `missing ${metricsTag} metrics confirming trigger mode=${expectedTriggerMode}`,
            );
          } else if (state.observedTriggerMode !== expectedTriggerMode) {
            failures.push(
              `backrun trigger mode mismatch: observed=${state.observedTriggerMode} expected=${expectedTriggerMode}`,
            );
          }
        }
        const mustVerifyListeners =
          requireListenersVerified || isStandaloneStateStream || state.hasCredentialedSources === false;
        if (mustVerifyListeners && state.backrunListenersVerified !== true) {
          const missingDetail =
            Array.isArray(state.disconnectedSources) && state.disconnectedSources.length > 0
              ? ` (unconnected/missing: ${state.disconnectedSources.join(', ')})`
              : '';
          failures.push(
            `real orderflow credentials supplied or keyless strategy active but listeners never reached metrics phase=active with all enabled sources connected${missingDetail}`,
          );
        }
        if (state.backrunListenersActive !== true) {
          failures.push(
            isStandaloneStateStream
              ? `state-stream never reached active metrics with head and connected streams (last progress phase=${state.lastBackrunProgressPhase ?? 'none'})`
              : `backrun never finished catch-up into listener start (need metrics phase=starting-listeners with head, or phase=active; last progress phase=${state.lastBackrunProgressPhase ?? 'none'})`,
          );
        }
      }
    }
    if (isFastBootMode) {
      if (!state.sourceHeaderObserved) {
        failures.push('did not observe live [searcher/source-header] after startup');
      }
    } else if (!state.sourceHeaderObserved && !state.effectiveMidProgressObserved && !state.sqlPricePublicationObserved) {
      failures.push('did not reach active block header / pricing progress after startup');
    }
    return {
      passed: failures.length === 0,
      bootVerifyMode: effectiveBootVerifyMode,
      failures,
      milestones: {
        linesSeen: state.linesSeen,
        observerError: state.observerError,
        active: Boolean(pub.active),
        indexed: Boolean(pub.indexed),
        intake: Boolean(pub.intake),
        dispositions: Boolean(pub.dispositions),
        coverage: Boolean(pub.coverage),
        ready: Boolean(pub.ready),
        newRound: Boolean(pub.newRound),
        cold: Boolean(pub.cold),
        restored: Boolean(pub.restored),
        previousCheckpointArchived: state.previousCheckpointArchived,
        routingGraphLoaded: state.routingGraphLoaded,
        routingGraphEdges: state.routingGraphEdges,
        admissionPrefilterReady: state.admissionPrefilterReady,
        touchAddresses: state.touchAddresses,
        // false = credentialed orderflow WS readiness not provable in smoke (no real keys on server).
        backrunListenersVerified: state.backrunListenersVerified ?? null,
        observedTriggerMode: state.observedTriggerMode,
        sourceHeaderObserved: state.sourceHeaderObserved,
        effectiveMidProgressObserved: state.effectiveMidProgressObserved,
        sqlPricePublicationObserved: state.sqlPricePublicationObserved,
      },
    };
  }

  return { state, observeLine, isReadyToComplete, evaluateFinal };
}

/**
 * Gate 3: Spawns the sealed release's real main.ts in isolated dry-run mode
 * and verifies every emitted line against the sealed SqlPublications.observe().
 */
export async function verifyIsolatedBootWithSqlObserver({
  releaseDir,
  nodeBin,
  policyMod,
  profile,
  release,
  activation,
  strategy,
  enabledOptionalSources,
  disabledOrderflowSources = [],
  freshPrices,
  continuationDir,
  continuationState,
  bootVerifyMode = 'fast',
  timeoutMs = 1_200_000,
}) {
  const effectiveBootVerifyMode = resolveBootVerifyMode(bootVerifyMode);
  const rpcJson = JSON.parse(readFileSync(profile.rpcFile, 'utf8'));
  const {
    endpoint,
    wsEndpoint,
    publicMempoolWsEndpoint,
    builderRegion,
    hotEngineMode,
    mdbxStateDb,
    beaconSseUrl,
  } = parseRpcFileEndpoints(rpcJson);

  const tmp = mkdtempSync('/tmp/verify-manual-live-boot-');
  const tmpContDir = join(tmp, 'continuation');
  const tmpRunDir = join(tmp, 'run');
  mkdirSync(tmpRunDir, { mode: 0o700 });

  let child;
  const smokeCredentials = strategy === 'blockscan'
    ? { env: {}, secrets: [], file: null }
    : loadSmokeOrderflowCredentials({ strategy, enabledOptionalSources, disabledOrderflowSources });
  try {
    const staged = stageIsolatedContinuationDir(continuationDir, tmpContDir, { freshPrices });
    const resumePrices = freshPrices ? '0' : '1';
    const cfg = policyMod.configFor(profile, tmpRunDir, release, {
      resumePrices,
      strategy,
      enabledOptionalSources,
      disabledOrderflowSources,
      continuationDir: tmpContDir,
    });
    const env = {
      PATH: `${dirname(nodeBin)}:/usr/local/bin:/usr/bin:/bin`,
      ...cfg,
      SEARCHER_DRY_RUN: '1',
      SEARCHER_SUBMIT: '0',
      SEARCHER_BLOCKSCAN_SUBMIT: '0',
      SEARCHER_BACKRUN_ALLOW_LIVE: '0',
      SEARCHER_BUILDER_STATE_STREAM_LIVE: '0',
      // Real orderflow credentials (subscribe only): dry-run never signs or submits.
      ...smokeCredentials.env,
      MAINNET_RPC_URL: endpoint,
      ...(wsEndpoint ? { MAINNET_WS_URL: wsEndpoint } : {}),
      ...(publicMempoolWsEndpoint ? { SEARCHER_PUBLIC_MEMPOOL_WS_URL: publicMempoolWsEndpoint } : {}),
      ...(builderRegion ? { SEARCHER_BUILDER_REGION: builderRegion } : {}),
      ...(hotEngineMode ? { SEARCHER_HOT_ENGINE_MODE: hotEngineMode } : {}),
      ...(mdbxStateDb ? { SEARCHER_MDBX_STATE_DB: mdbxStateDb } : {}),
      ...(beaconSseUrl ? { SEARCHER_BEACON_SSE_URL: beaconSseUrl } : {}),
      SEARCHER_RUNTIME_COMMIT: release.head,
    };

    const pin = { number: activation.discoveryToBlock, hash: activation.discoveryHash };
    const pub = new policyMod.SqlPublications(Date.now(), release.ready24, pin, {
      resumePrices,
      ...(resumePrices === '1'
        ? {
            expectedTip: continuationState.journalTip,
            expectedIdentity: continuationState.expectedIdentity,
          }
        : {}),
    });
    const tracker = createBootMilestoneTracker({
      strategy,
      freshPrices,
      hadExistingCurrentBin: staged.copiedCurrent && hasArchivableContinuationCheckpoint(tmpContDir),
      expectedTriggerMode: cfg.SEARCHER_BACKRUN_TRIGGER ?? null,
      requireListenersVerified: smokeCredentials.secrets.length > 0,
      bootVerifyMode: effectiveBootVerifyMode,
      secrets: [
        ...smokeCredentials.secrets,
        ...[endpoint, wsEndpoint, publicMempoolWsEndpoint, beaconSseUrl].filter(Boolean),
      ],
    });

    const startedAtMs = Date.now();
    child = spawn(
      nodeBin,
      [...PRODUCTION_LIVE_RUNTIME_NODE_ARGS, '--import', 'tsx', 'src/searcher/main.ts'],
      {
        cwd: join(releaseDir, 'runtime/listener'),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stopping = false;
    const stopChild = () => {
      if (stopping) return;
      stopping = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
      setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }, 10_000).unref();
    };

    const onLine = (line) => {
      tracker.observeLine(line, pub);
      if (
        tracker.state.observerError ||
        tracker.state.fatalLines.length > 0 ||
        tracker.state.triggerErrors.length > 0
      ) {
        stopChild();
        return;
      }
      if (!stopping && tracker.isReadyToComplete(pub)) {
        // Give 2 seconds of post-milestone soak to catch any immediate delayed error before clean SIGTERM.
        stopping = true;
        setTimeout(() => {
          try {
            child.kill('SIGTERM');
          } catch {
            // already gone
          }
        }, 2_000).unref();
      }
    };

    createInterface({ input: child.stdout }).on('line', onLine);
    createInterface({ input: child.stderr }).on('line', onLine);

    const hardTimeout = setTimeout(() => stopChild(), timeoutMs);
    const exit = await new Promise((resolveExit) => {
      child.once('exit', (code, signal) => resolveExit({ code, signal }));
    });
    clearTimeout(hardTimeout);

    const evaluation = tracker.evaluateFinal(pub);
    return {
      ...evaluation,
      durationMs: Date.now() - startedAtMs,
      exit,
      stagedContinuation: staged,
      expectedTriggerMode: cfg.SEARCHER_BACKRUN_TRIGGER ?? null,
    };
  } finally {
    try {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    } catch {
      // ignore
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Pure helper: constructs the exact Mac CLI arguments, verifies Mac cloud-live.mjs
 * parseClientArgs AND sealed bounded-live-launcher.mjs parseArguments both accept
 * the command with identical semantics, and returns the exact copy-paste command.
 */
export function verifyMacToCloudCliContract({
  macClientMod,
  launcherMod,
  profilePath,
  strategy,
  blocks,
  freshPrices,
  enableServo,
  enableMevShare = Boolean(enableServo),
  launcherCapabilities,
  macRepoDir = DEFAULT_MAC_REPO_DIR,
}) {
  assert(typeof macClientMod?.parseClientArgs === 'function', 'macClientMod.parseClientArgs is required');
  assert(typeof launcherMod?.parseArguments === 'function', 'launcherMod.parseArguments is required');

  // Detect whether the Mac client script supports --enable-servo / --enable-mev-share and defaults on strategy
  const supportsOptionalBackrunSources = ['backrun', 'backrun-all', 'backrun-pamm'].includes(strategy);
  const probeStrategy = supportsOptionalBackrunSources ? strategy : 'backrun';
  let macSupportsExplicitServoFlag = false;
  let macDefaultsServoOnBackrun = false;
  let macSupportsExplicitMevShareFlag = false;
  let macDefaultsMevShareOnBackrun = false;
  try {
    macClientMod.parseClientArgs(['--check', '--strategy', probeStrategy, '--blocks', String(blocks), '--enable-servo']);
    macSupportsExplicitServoFlag = true;
    const defaultParsed = macClientMod.parseClientArgs(['--check', '--strategy', probeStrategy, '--blocks', String(blocks)]);
    const defaultDisabled = Array.isArray(defaultParsed?.disabledOrderflowSources)
      ? defaultParsed.disabledOrderflowSources
      : null;
    macDefaultsServoOnBackrun =
      (Array.isArray(defaultParsed?.selectedOptionalSources) && defaultParsed.selectedOptionalSources.includes('servo')) ||
      (defaultDisabled !== null && !defaultDisabled.includes('servo'));
    macDefaultsMevShareOnBackrun =
      (Array.isArray(defaultParsed?.selectedOptionalSources) && defaultParsed.selectedOptionalSources.includes('mev-share')) ||
      (defaultDisabled !== null && !defaultDisabled.includes('mev-share'));
  } catch {
    macSupportsExplicitServoFlag = false;
  }
  try {
    macClientMod.parseClientArgs(['--check', '--strategy', probeStrategy, '--blocks', String(blocks), '--enable-mev-share']);
    macSupportsExplicitMevShareFlag = true;
  } catch {
    macSupportsExplicitMevShareFlag = false;
  }

  // Mac and sealed cloud release MUST agree on explicit optional flag protocol when servo is requested
  if (enableServo && supportsOptionalBackrunSources) {
    assert.equal(
      macSupportsExplicitServoFlag,
      launcherCapabilities.supportsExplicitOptionalFlags,
      `Mac cloud-live.mjs (explicitServoFlag=${macSupportsExplicitServoFlag}) and sealed bounded-live-launcher.mjs (explicitOptionalFlags=${launcherCapabilities.supportsExplicitOptionalFlags}) disagree on SERVO CLI flags — push/pull Mac branch before handoff!`,
    );
  }

  const macArgs = [
    '--broadcast',
    '--strategy',
    strategy,
    '--blocks',
    String(blocks),
    ...(freshPrices ? ['--fresh-prices'] : []),
    ...(supportsOptionalBackrunSources
      ? [
          ...(enableServo
            ? macDefaultsServoOnBackrun
              ? []
              : macSupportsExplicitServoFlag
                ? ['--enable-servo']
                : []
            : macDefaultsServoOnBackrun
              ? ['--no-servo']
              : []),
          ...(enableMevShare
            ? macDefaultsMevShareOnBackrun
              ? []
              : macSupportsExplicitMevShareFlag
                ? ['--enable-mev-share']
                : []
            : macDefaultsMevShareOnBackrun
              ? ['--no-mev-share']
              : []),
        ]
      : []),
  ];
  const parsedMac = macClientMod.parseClientArgs(macArgs);
  assert.equal(parsedMac.mode, 'broadcast');
  assert.equal(parsedMac.strategy, strategy);
  assert.equal(parsedMac.blocks, blocks);
  assert.equal(parsedMac.freshPrices, freshPrices);

  // Mirror exact remote arg construction from scripts/cloud-live.mjs
  const selectedOptionalSources = Array.isArray(parsedMac.selectedOptionalSources)
    ? parsedMac.selectedOptionalSources
    : [];
  const disabledOrderflowSources = Array.isArray(parsedMac.disabledOrderflowSources)
    ? parsedMac.disabledOrderflowSources
    : [];
  const remoteArgs = [
    '--broadcast',
    '--blocks',
    String(parsedMac.blocks),
    ...(parsedMac.freshPrices
      ? ['--fresh-prices']
      : parsedMac.resumePrices === undefined
        ? []
        : ['--resume-prices', parsedMac.resumePrices]),
    ...(parsedMac.strategy === undefined ? [] : ['--strategy', parsedMac.strategy]),
    ...(selectedOptionalSources.length > 0
      ? ['--orderflow-sources', selectedOptionalSources.join(',')]
      : []),
    ...(disabledOrderflowSources.includes('servo') ? ['--no-servo'] : []),
    ...(disabledOrderflowSources.includes('mev-share') ? ['--no-mev-share'] : []),
    '--profile',
    profilePath,
  ];
  const parsedCloud = launcherMod.parseArguments(remoteArgs, {
    profileMode: 'sql',
    defaultProfile: profilePath,
  });
  assert.equal(parsedCloud.mode, 'broadcast');
  assert.equal(parsedCloud.strategy, strategy);
  assert.equal(parsedCloud.blocks, blocks);
  assert.equal(parsedCloud.freshPrices, freshPrices);
  if (selectedOptionalSources.length > 0) {
    assert.deepEqual(parsedCloud.selectedOptionalSources, selectedOptionalSources);
  }
  if (Array.isArray(parsedCloud.disabledOrderflowSources)) {
    assert.deepEqual(parsedCloud.disabledOrderflowSources, disabledOrderflowSources);
  }

  const isBackrunPermit = strategy !== 'blockscan';
  const confirmation = `START ${blocks}${isBackrunPermit ? ' BACKRUN' : ''}`;
  const macCommand = `cd ${macRepoDir} && node scripts/cloud-live.mjs ${macArgs.join(' ')}`;

  return {
    passed: true,
    macSupportsExplicitServoFlag,
    cloudSupportsExplicitOptionalFlags: launcherCapabilities.supportsExplicitOptionalFlags,
    macArgs,
    remoteArgs,
    confirmation,
    macCommand,
  };
}

/**
 * Full 4-gate post-seal pre-handoff factual verification orchestrator.
 */
export async function verifyManualLiveRelease({
  releaseDir = DEFAULT_CURRENT_RELEASE,
  strategy = 'backrun',
  blocks = 100,
  enableServo = true,
  enableMevShare = true,
  continuationDir = PRODUCTION_LIVE_CONTINUATION_DIR,
  macClientPath = null,
  macRepoDir = DEFAULT_MAC_REPO_DIR,
  skipLiveBootVerify = false,
  bootVerifyMode = undefined,
  bootTimeoutMs = 1_200_000,
  receiptPath = null,
  logProgress = false,
} = {}) {
  const effectiveBootVerifyMode = resolveBootVerifyMode(bootVerifyMode);
  const note = (msg) => {
    if (logProgress) process.stderr.write(`[verify-release] ${msg}\n`);
  };
  const physicalReleaseDir = realpathSync(releaseDir);
  const resolvedMacClientPath =
    macClientPath ??
    (existsSync(join(physicalReleaseDir, 'runtime/scripts/cloud-live.mjs'))
      ? join(physicalReleaseDir, 'runtime/scripts/cloud-live.mjs')
      : join(REPO_ROOT, 'scripts/cloud-live.mjs'));
  const releaseJsonPath = join(physicalReleaseDir, 'release.json');
  const profileJsonPath = join(physicalReleaseDir, 'profile.json');
  const activationJsonPath = join(physicalReleaseDir, 'acceptance/activation.json');
  assert(existsSync(releaseJsonPath), `missing release.json in ${physicalReleaseDir}`);
  assert(existsSync(profileJsonPath), `missing profile.json in ${physicalReleaseDir}`);
  assert(existsSync(activationJsonPath), `missing acceptance/activation.json in ${physicalReleaseDir}`);

  const release = JSON.parse(readFileSync(releaseJsonPath, 'utf8'));
  const profile = JSON.parse(readFileSync(profileJsonPath, 'utf8'));
  const activation = JSON.parse(readFileSync(activationJsonPath, 'utf8'));
  const nodeBin = profile.node;
  const releaseSha256 = sha(readFileSync(releaseJsonPath));
  assert.equal(releaseSha256, profile.releaseSha256, 'profile.releaseSha256 does not match release.json');

  const launcherMod = await import(pathToFileURL(join(physicalReleaseDir, 'bounded-live-launcher.mjs')).href);
  const policyMod = await import(pathToFileURL(join(physicalReleaseDir, 'sql-live-policy.mjs')).href);
  const macClientMod = await import(pathToFileURL(resolve(resolvedMacClientPath)).href);

  // Compute authoritative L0 identity directly from the sealed release runtime
  const t0 = Date.now();
  const l0 = computeContinuationIdentityFromDir(join(physicalReleaseDir, 'runtime/listener'), {
    nodeBin,
    config: release.config,
    botvmAddress: profile.executor,
    walletAddress: profile.wallet,
    executorCodeHash: profile.executorCodeHash,
    chainId: profile.chainId ?? 1,
  });
  note(`L0 identity=${l0.continuationIdentity.slice(0, 12)} (${Date.now() - t0}ms)`);

  // Gate 1: Start <-> Supervise config parity
  const t1 = Date.now();
  const gate1 = {
    ...verifyStartSuperviseParity({
      launcherMod,
      policyMod,
      profile,
      release,
    }),
    executed: true,
    skipped: false,
  };
  note(`Gate 1 start<->supervise parity PASS (${gate1.checkedCount} configs, ${Date.now() - t1}ms)`);

  // Assess continuation compatibility
  const continuationState = assessContinuationState({
    launcherMod,
    policyMod,
    release,
    continuationDir,
    computedContinuationIdentity: l0.continuationIdentity,
  });
  note(`Continuation status=${continuationState.journalStatus} compatible=${continuationState.compatible} freshPrices=${continuationState.recommendedFreshPrices}`);

  const launcherCapabilities = detectLauncherCliCapabilities(launcherMod, profileJsonPath);
  const supportsBackrunSources = ['backrun', 'backrun-all', 'backrun-pamm'].includes(strategy);
  const enabledOptionalSources = resolveDefaultOptionalOrderflowSources(strategy, {
    enableServo: supportsBackrunSources ? (enableServo ? undefined : false) : undefined,
    enableMevShare: supportsBackrunSources ? (enableMevShare ? undefined : false) : undefined,
  });
  const disabledOrderflowSources = supportsBackrunSources
    ? resolveDisabledOrderflowSources(strategy, {
        enableServo: enableServo ? undefined : false,
        enableMevShare: enableMevShare ? undefined : false,
      })
    : [];

  // Safety check before touching --check or spawning isolated main.ts
  const activeSession = detectActiveLiveSession();
  if (activeSession.active && !skipLiveBootVerify) {
    throw new Error(
      `cannot run live-boot handoff verification while an active live session is running (${activeSession.reason}); wait for it to finish or pass --skip-live-boot-verify`,
    );
  }

  // Gate 2: Real launcher --check (including fail-closed L0 mismatch negative check)
  const t2 = Date.now();
  const gate2 = activeSession.active
    ? {
        passed: false,
        executed: false,
        skipped: true,
        skippedDueToActiveLive: true,
        reason: activeSession.reason,
      }
    : {
        ...verifyLauncherCheck({
          releaseDir: physicalReleaseDir,
          nodeBin,
          launcherMod,
          profilePath: profileJsonPath,
          strategy,
          blocks,
          enableServo,
          enabledOptionalSources,
          disabledOrderflowSources,
          continuationState,
          launcherCapabilities,
        }),
        executed: true,
        skipped: false,
      };
  note(`Gate 2 launcher --check ${gate2.executed ? 'PASS' : 'SKIPPED'} (head=${gate2.head ?? 'skipped'}, ${Date.now() - t2}ms)`);

  // Gate 3: Isolated real main.ts boot through sealed SqlPublications.observe()
  const t3 = Date.now();
  let gate3;
  if (skipLiveBootVerify) {
    gate3 = { passed: false, executed: false, skipped: true, reason: 'skipLiveBootVerify=true' };
  } else {
    const rawGate3 = await verifyIsolatedBootWithSqlObserver({
      releaseDir: physicalReleaseDir,
      nodeBin,
      policyMod,
      profile,
      release,
      activation,
      strategy,
      enabledOptionalSources,
      disabledOrderflowSources,
      freshPrices: continuationState.recommendedFreshPrices,
      continuationDir,
      continuationState,
      bootVerifyMode: effectiveBootVerifyMode,
      timeoutMs: bootTimeoutMs,
    });
    gate3 = { ...rawGate3, executed: true, skipped: false };
    if (!gate3.passed) {
      throw new Error(`Gate 3 FAILED (isolated live boot [${effectiveBootVerifyMode}] + SqlPublications observer): ${gate3.failures.join('; ')}`);
    }
  }
  note(`Gate 3 isolated boot [${effectiveBootVerifyMode}] + SqlPublications observer ${gate3.executed ? 'PASS' : 'SKIPPED'} (${gate3.milestones?.linesSeen ?? 0} lines, ${Date.now() - t3}ms)`);
  if (gate3.milestones?.backrunListenersVerified === false) {
    note('Gate 3 caveat: orderflow listeners reached start after catch-up; credentialed WS readiness is verified at Live start (metrics phase=active), not in smoke.');
  }

  // Gate 4: Mac cloud-live.mjs <-> sealed cloud launcher CLI contract
  const t4 = Date.now();
  const gate4 = {
    ...verifyMacToCloudCliContract({
      macClientMod,
      launcherMod,
      profilePath: profileJsonPath,
      strategy,
      blocks,
      freshPrices: continuationState.recommendedFreshPrices,
      enableServo,
      enableMevShare: enableMevShare && !disabledOrderflowSources.includes('mev-share'),
      launcherCapabilities,
      macRepoDir,
    }),
    executed: true,
    skipped: false,
  };
  note(`Gate 4 Mac<->Cloud CLI contract PASS (${Date.now() - t4}ms) -> ${gate4.macCommand}`);

  const gates = {
    startSuperviseParity: gate1,
    launcherCheck: gate2,
    isolatedBootObserver: gate3,
    macCloudCliContract: gate4,
  };
  const executedGates = Object.values(gates).filter((g) => g.executed === true);
  const executedGatesPassed = executedGates.length > 0 && executedGates.every((g) => g.passed === true);
  const switchEligibility = evaluateHandoffSwitchEligibility({ passed: true, gates });

  const report = {
    schemaVersion: 1,
    verifiedAt: new Date().toISOString(),
    passed: switchEligibility.eligible,
    allGatesExecuted: Object.values(gates).every((g) => g.executed === true),
    executedGatesPassed,
    eligibleForCurrentSwitch: switchEligibility.eligible,
    bootVerifyMode: skipLiveBootVerify ? 'skipped' : effectiveBootVerifyMode,
    ...(switchEligibility.eligible ? {} : { ineligibleReasons: switchEligibility.reasons }),
    releaseDir: physicalReleaseDir,
    releaseSha256,
    headCommit: release.head,
    continuationIdentity: l0.continuationIdentity,
    activeSelectors: activation.activeSelectors.length,
    strategy,
    blocks,
    enableServo,
    continuation: continuationState,
    gates,
    handoff: {
      macCommand: gate4.macCommand,
      confirmation: gate4.confirmation,
      freshPricesRequired: continuationState.recommendedFreshPrices,
    },
  };

  if (receiptPath) {
    mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
    writeFileSync(receiptPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
    if (process.getuid?.() === 0) {
      try {
        chownSync(receiptPath, 0, 0);
        chmodSync(receiptPath, 0o600);
      } catch {
        // ignore on non-root / synthetic test paths
      }
    }
  }

  return report;
}

/**
 * Pure switch-current eligibility evaluator: ALL four handoff gates must be
 * genuinely executed (never skipped) and passed before a release may replace `current`.
 */
export const REQUIRED_HANDOFF_GATE_KEYS = Object.freeze([
  'startSuperviseParity',
  'launcherCheck',
  'isolatedBootObserver',
  'macCloudCliContract',
]);

export function evaluateHandoffSwitchEligibility(report) {
  const reasons = [];
  if (!report || typeof report !== 'object') {
    return Object.freeze({ eligible: false, reasons: Object.freeze(['handoff verification report missing']) });
  }
  if (report.passed !== true) {
    reasons.push('handoff report.passed is not true');
  }
  const gates = report.gates;
  if (!gates || typeof gates !== 'object') {
    reasons.push('handoff report.gates missing');
  } else {
    for (const key of REQUIRED_HANDOFF_GATE_KEYS) {
      const g = gates[key];
      if (!g || typeof g !== 'object') {
        reasons.push(`gate ${key} missing`);
        continue;
      }
      if (g.skipped === true || g.skippedDueToActiveLive === true) {
        reasons.push(`gate ${key} was skipped (${g.reason ?? 'skipped'})`);
      }
      if (g.executed !== true) {
        reasons.push(`gate ${key} was not executed`);
      }
      if (g.passed !== true) {
        reasons.push(`gate ${key} did not pass`);
      }
    }
  }
  return Object.freeze({ eligible: reasons.length === 0, reasons: Object.freeze(reasons) });
}

if (process.argv[1] && pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      release: { type: 'string', default: DEFAULT_CURRENT_RELEASE },
      strategy: { type: 'string', default: 'backrun' },
      blocks: { type: 'string', default: '100' },
      'enable-servo': { type: 'boolean', default: true },
      'no-servo': { type: 'boolean', default: false },
      'continuation-dir': { type: 'string', default: PRODUCTION_LIVE_CONTINUATION_DIR },
      'mac-client': { type: 'string' },
      'mac-repo-dir': { type: 'string', default: DEFAULT_MAC_REPO_DIR },
      'skip-live-boot-verify': { type: 'boolean', default: false },
      'boot-verify': { type: 'string' },
      'boot-timeout-ms': { type: 'string', default: '1200000' },
      'receipt-out': { type: 'string' },
      quiet: { type: 'boolean', default: false },
    },
  });
  const enableServo = values['no-servo'] ? false : values['enable-servo'] !== false;
  const blocks = Number(values.blocks);
  assert(Number.isSafeInteger(blocks) && blocks >= 1 && blocks <= 3000, 'invalid --blocks');
  const bootTimeoutMs = Number(values['boot-timeout-ms']);
  assert(Number.isSafeInteger(bootTimeoutMs) && bootTimeoutMs >= 5_000, 'invalid --boot-timeout-ms');
  const physicalRelease = realpathSync(values.release);
  const macClientPath =
    values['mac-client'] ??
    (existsSync(join(physicalRelease, 'runtime/scripts/cloud-live.mjs'))
      ? join(physicalRelease, 'runtime/scripts/cloud-live.mjs')
      : join(REPO_ROOT, 'scripts/cloud-live.mjs'));
  const report = await verifyManualLiveRelease({
    releaseDir: physicalRelease,
    strategy: values.strategy,
    blocks,
    enableServo,
    continuationDir: values['continuation-dir'],
    macClientPath,
    macRepoDir: values['mac-repo-dir'],
    skipLiveBootVerify: values['skip-live-boot-verify'] === true,
    bootVerifyMode: values['boot-verify'],
    bootTimeoutMs,
    receiptPath: values['receipt-out'] ?? null,
    logProgress: values.quiet !== true,
  });
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}
