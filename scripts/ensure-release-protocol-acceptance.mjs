import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
  DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  assertProtocolAcceptanceLaunchReady,
  diffAcceptanceWork,
  discoverAdaptedSelectorFamilies,
  evaluateAcceptanceReleaseAdmission,
  mergeVerifiedCapabilityFingerprints,
  readAcceptanceReceipt,
  resolveAcceptanceLayout,
  stampReceiptCapabilityFingerprints,
  verifyRequiredFoundationGateRun,
} from './protocol-acceptance-guard.mjs';
import { resolveStartupRevertFilterDefault } from './production-startup-package.mjs';

const FULL_ACCEPTANCE_REQUIRED_CAPABILITIES = new Set(['compiler', 'pricing', 'touch']);

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const defaultListenerSrcRoot = resolve(repoRoot, 'listener/src');
const defaultVenuesRoot = resolve(repoRoot, 'listener/src/searcher/venues/selector-native');
const acceptanceRunnerPath = resolve(repoRoot, 'listener/src/searcher/test/protocol-acceptance-test.ts');
const tsxLoaderPath = resolve(repoRoot, 'listener/node_modules/tsx/dist/loader.mjs');

function readRpcUrl(rpcFile, rpcUrlArg) {
  if (typeof rpcUrlArg === 'string' && rpcUrlArg.startsWith('http')) return rpcUrlArg;
  if (typeof rpcFile === 'string' && existsSync(rpcFile)) {
    const parsed = JSON.parse(readFileSync(rpcFile, 'utf8'));
    const url = parsed.MAINNET_RPC_URL ?? parsed.rpcUrl ?? parsed.url;
    if (typeof url === 'string' && url.startsWith('http')) return url;
  }
  return undefined;
}

async function fetchCurrentHead(rpcUrl) {
  const resp = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
    signal: AbortSignal.timeout(15_000),
  });
  assert(resp.ok, `eth_blockNumber HTTP ${resp.status}`);
  const body = await resp.json();
  assert(typeof body?.result === 'string' && /^0x[0-9a-f]+$/i.test(body.result), 'invalid eth_blockNumber result');
  return Number(BigInt(body.result));
}

async function defaultRunAcceptance({
  venuesRoot,
  acceptanceRoot,
  currentHead,
  forceRefreshTables,
  rpcUrl,
  rpcFile,
  seedExportDir,
  seedContinuationDir,
  environment,
  acceptanceRunId,
}) {
  const effectiveEnv = {
    ...environment,
    SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER:
      environment?.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER ?? resolveStartupRevertFilterDefault('acceptance'),
    ...(acceptanceRunId ? { MEV_ACCEPTANCE_RUN_ID: acceptanceRunId } : {}),
  };
  try {
    const mod = await import(pathToFileURL(acceptanceRunnerPath).href);
    const prevRunId = process.env.MEV_ACCEPTANCE_RUN_ID;
    if (acceptanceRunId) process.env.MEV_ACCEPTANCE_RUN_ID = acceptanceRunId;
    try {
      return await mod.runUnifiedProtocolAcceptance({
        venuesRoot,
        acceptanceRoot,
        currentHead,
        forceRefreshTables,
        rpcUrl,
        seedExportDir,
        seedContinuationDir,
        environment: effectiveEnv,
      });
    } finally {
      if (prevRunId === undefined) delete process.env.MEV_ACCEPTANCE_RUN_ID;
      else process.env.MEV_ACCEPTANCE_RUN_ID = prevRunId;
    }
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : '';
    if (code !== 'ERR_UNKNOWN_FILE_EXTENSION' && code !== 'ERR_MODULE_NOT_FOUND') throw err;
  }

  const args = [
    '--max-old-space-size=11264',
    '--max-semi-space-size=128',
    '--import', tsxLoaderPath,
    acceptanceRunnerPath,
    '--venues-root', venuesRoot,
    '--acceptance-root', acceptanceRoot,
    '--head', String(currentHead),
    ...(forceRefreshTables ? ['--refresh-tables'] : []),
    ...(rpcUrl ? ['--rpc-url', rpcUrl] : []),
    ...(rpcFile ? ['--rpc-file', rpcFile] : []),
    ...(seedExportDir ? ['--seed-export-dir', seedExportDir] : []),
    ...(seedContinuationDir ? ['--seed-continuation-dir', seedContinuationDir] : []),
  ];
  const res = spawnSync(process.execPath, args, {
    cwd: join(repoRoot, 'listener'),
    env: effectiveEnv,
    encoding: 'utf8',
    stdio: 'inherit',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`protocol-acceptance-test exited with code ${res.status}`);
  }
}

async function defaultRunCapabilityChecks({
  recommendedTestTargets,
  environment,
}) {
  const targets = recommendedTestTargets.filter((t) => !t.endsWith('protocol-acceptance-test.ts'));
  assert(targets.length > 0, 'capability verification requires >= 1 concrete test target');
  const listenerDir = join(repoRoot, 'listener');
  const res = spawnSync(
    process.execPath,
    ['--import', tsxLoaderPath, '--test', ...targets],
    {
      cwd: listenerDir,
      env: { ...environment, SEARCHER_DRY_RUN: '1' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `targeted capability verification failed with code ${res.status} for targets: ${targets.join(', ')}`,
    );
  }
  const audit = verifyRequiredFoundationGateRun({
    foundationScriptCommand: targets.join(' '),
    listenerDir,
    exitStatus: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    requiredFiles: targets,
    requiredAnchors: [],
  });
  if (!audit.ok || audit.passedTests < targets.length) {
    const detail = audit.errors.length > 0
      ? audit.errors.join('; ')
      : `passedTests (${audit.passedTests}) < target file count (${targets.length})`;
    throw new Error(
      `targeted capability verification incomplete (0 pass or skipped tests forbidden) for targets [${targets.join(', ')}]: ${detail}`,
    );
  }
  return Object.freeze({ passed: true, targets: Object.freeze(targets), passedTests: audit.passedTests });
}

/**
 * Release preflight gate: checks whether any active family's semanticDigest,
 * shared capability fingerprints, or isolated 7200-block tables are stale,
 * automatically executes the exact invalidated full-acceptance and/or targeted
 * capability verification suites, NEVER forges formal acceptance proofs
 * (`compiler`, `pricing`, `touch`), stamps only targeted non-full capabilities
 * after their verification suites pass, and evaluates launch admission via the
 * shared `evaluateAcceptanceReleaseAdmission` / `assertProtocolAcceptanceLaunchReady` gate.
 */
export async function ensureReleaseProtocolAcceptance({
  venuesRoot = defaultVenuesRoot,
  listenerSrcRoot = defaultListenerSrcRoot,
  acceptanceRoot = DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  currentHead,
  refreshIntervalBlocks = ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
  environment = process.env,
  rpcUrl,
  rpcFile,
  seedExportDir,
  seedContinuationDir,
  runAcceptance,
  runCapabilityChecks,
  requireCapabilityFingerprints = false,
  selectionMode = 'explicit',
  explicitSelectors = undefined,
  disabledSelectors = [],
  allowCredit = environment?.SEARCHER_ALLOW_CREDIT_FAMILIES !== '0',
}) {
  const resolvedVenuesRoot = resolve(venuesRoot);
  const resolvedListenerSrcRoot = listenerSrcRoot ? resolve(listenerSrcRoot) : undefined;
  const resolvedAcceptanceRoot = resolve(acceptanceRoot);
  const layout = resolveAcceptanceLayout(resolvedAcceptanceRoot);
  const receipt = readAcceptanceReceipt(layout.receiptFile);

  let effectiveWorkEnv = environment;
  if (explicitSelectors !== undefined) {
    const requestedSet = new Set(
      [...explicitSelectors].map((s) => String(s).trim().toLowerCase()).filter(Boolean),
    );
    effectiveWorkEnv = { ...environment };
    for (const fam of discoverAdaptedSelectorFamilies(resolvedVenuesRoot, environment)) {
      if (fam.envKey) {
        effectiveWorkEnv[fam.envKey] = requestedSet.has(fam.selector) ? '1' : '0';
      }
    }
  } else if (selectionMode === 'auto' && receipt) {
    const preAdmission = evaluateAcceptanceReleaseAdmission({
      venuesRoot: resolvedVenuesRoot,
      receiptPath: layout.receiptFile,
      currentHead,
      environment,
      listenerSrcRoot: resolvedListenerSrcRoot,
      requireCapabilityFingerprints,
      selectionMode: 'auto',
      disabledSelectors,
      allowCredit,
    });
    if (preAdmission.allowedSelectors.length > 0) {
      const allowedSet = new Set(preAdmission.allowedSelectors);
      effectiveWorkEnv = { ...environment };
      for (const fam of discoverAdaptedSelectorFamilies(resolvedVenuesRoot, environment)) {
        if (fam.envKey) {
          effectiveWorkEnv[fam.envKey] = allowedSet.has(fam.selector) ? '1' : '0';
        }
      }
    }
  }

  const work = diffAcceptanceWork({
    venuesRoot: resolvedVenuesRoot,
    receipt,
    currentHead,
    refreshIntervalBlocks,
    onlyActive: true,
    environment: effectiveWorkEnv,
    listenerSrcRoot: resolvedListenerSrcRoot,
  });

  const capInv = work.capabilityInvalidation;
  const capabilityChanged = Boolean(
    capInv &&
      capInv.changedCapabilities.length > 0 &&
      (!capInv.coldStart || requireCapabilityFingerprints),
  );
  const requiresFullByCapability = Boolean(capabilityChanged && capInv.requiresFullFamilyReacceptance);
  const targetedTestTargets = capabilityChanged
    ? capInv.recommendedTestTargets.filter((t) => !t.endsWith('protocol-acceptance-test.ts'))
    : [];
  const needsRerun =
    work.tablesStale || work.staleOrChangedSelectors.length > 0 || requiresFullByCapability;
  const needsCapabilityChecks =
    capabilityChanged && (targetedTestTargets.length > 0 || !needsRerun);

  if (needsRerun) {
    const effectiveRpcUrl = readRpcUrl(rpcFile, rpcUrl);
    const runner = runAcceptance ?? defaultRunAcceptance;
    const acceptanceRunId = randomUUID();
    await runner({
      venuesRoot: resolvedVenuesRoot,
      acceptanceRoot: resolvedAcceptanceRoot,
      currentHead,
      forceRefreshTables: work.tablesStale && Boolean(receipt),
      rpcUrl: effectiveRpcUrl,
      rpcFile,
      seedExportDir,
      seedContinuationDir,
      environment: effectiveWorkEnv,
      work,
      acceptanceRunId,
    });
    const postRunReceipt = readAcceptanceReceipt(layout.receiptFile);
    if (!postRunReceipt) {
      throw new Error(
        `ensureReleaseProtocolAcceptance BLOCKED: formal acceptance rerun did not produce a receipt at ${layout.receiptFile}`,
      );
    }
    if (
      postRunReceipt.capabilityVerification?.runId &&
      postRunReceipt.capabilityVerification.runId !== acceptanceRunId
    ) {
      throw new Error(
        `ensureReleaseProtocolAcceptance BLOCKED: receipt runId mismatch (expected=${acceptanceRunId}, receipt=${postRunReceipt.capabilityVerification.runId})`,
      );
    }
    if (work.capabilityFingerprints && (requireCapabilityFingerprints || requiresFullByCapability)) {
      const requiredFullCaps = requireCapabilityFingerprints
        ? [...FULL_ACCEPTANCE_REQUIRED_CAPABILITIES]
        : (capInv?.changedCapabilities ?? []).filter((cap) => FULL_ACCEPTANCE_REQUIRED_CAPABILITIES.has(cap));
      const missingOrStaleFullCaps = requiredFullCaps.filter(
        (cap) =>
          postRunReceipt.capabilityFingerprints?.capabilities?.[cap] !==
          work.capabilityFingerprints.capabilities[cap],
      );
      if (missingOrStaleFullCaps.length > 0) {
        throw new Error(
          `ensureReleaseProtocolAcceptance BLOCKED: formal acceptance receipt missing valid proof for [${missingOrStaleFullCaps.join(', ')}] (preflight cannot forge formal acceptance stamps)`,
        );
      }
    }
  }

  let capabilityVerified = false;
  if (needsCapabilityChecks) {
    const capRunner = runCapabilityChecks ?? defaultRunCapabilityChecks;
    await capRunner({
      changedCapabilities: capInv.changedCapabilities,
      invalidatedGates: capInv.invalidatedGates,
      recommendedTestTargets: targetedTestTargets,
      work,
      environment: effectiveWorkEnv,
    });
    capabilityVerified = true;
  }

  // Preflight may ONLY merge-stamp targeted non-full capabilities (`optimizationPolicy`, `lowering`,
  // `settlement`, `sizing`, `evidence`) after their targeted verification suites ran and passed.
  // Formal acceptance capabilities (`compiler`, `pricing`, `touch`) MUST originate exclusively
  // from formal acceptance (`protocol-acceptance-test.ts`) and are NEVER forged here.
  if (
    capabilityVerified &&
    capInv &&
    work.capabilityFingerprints &&
    existsSync(layout.receiptFile)
  ) {
    const nonFullVerifiedCaps = capInv.changedCapabilities.filter(
      (cap) => !FULL_ACCEPTANCE_REQUIRED_CAPABILITIES.has(cap),
    );
    if (nonFullVerifiedCaps.length > 0) {
      const latestReceipt = readAcceptanceReceipt(layout.receiptFile);
      const mergedFingerprints = mergeVerifiedCapabilityFingerprints(
        latestReceipt?.capabilityFingerprints ?? null,
        work.capabilityFingerprints,
        nonFullVerifiedCaps,
      );
      stampReceiptCapabilityFingerprints(layout.receiptFile, mergedFingerprints, {
        changedCapabilities: nonFullVerifiedCaps,
        verifiedTargets: targetedTestTargets,
        fullAcceptanceReran: needsRerun,
      });
    }
  }

  const readiness = assertProtocolAcceptanceLaunchReady({
    venuesRoot: resolvedVenuesRoot,
    receiptPath: layout.receiptFile,
    currentHead,
    environment,
    listenerSrcRoot: resolvedListenerSrcRoot,
    requireCapabilityFingerprints,
    selectionMode,
    explicitSelectors,
    disabledSelectors,
    allowCredit,
  });
  return Object.freeze({
    reran: needsRerun,
    capabilityVerified,
    verifiedCapabilityTargets: Object.freeze(targetedTestTargets),
    work,
    readiness,
  });
}

async function runCli() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      'venues-root': { type: 'string' },
      'acceptance-root': { type: 'string' },
      head: { type: 'string' },
      'rpc-url': { type: 'string' },
      'rpc-file': { type: 'string' },
      'seed-export-dir': { type: 'string' },
      'seed-continuation-dir': { type: 'string' },
    },
  });
  const acceptanceRoot = resolve(values['acceptance-root'] ?? DEFAULT_PROTOCOL_ACCEPTANCE_ROOT);
  const rpcUrl = readRpcUrl(values['rpc-file'], values['rpc-url']);
  let currentHead = values.head !== undefined ? Number(values.head) : undefined;
  if (currentHead === undefined && rpcUrl) {
    currentHead = await fetchCurrentHead(rpcUrl);
  }
  if (currentHead === undefined) {
    currentHead = readAcceptanceReceipt(resolveAcceptanceLayout(acceptanceRoot).receiptFile)?.tableAnchorBlock;
  }
  assert(
    Number.isSafeInteger(currentHead) && currentHead > 0,
    'ensure-release-protocol-acceptance requires --head, --rpc-url/--rpc-file, or existing receipt',
  );
  const result = await ensureReleaseProtocolAcceptance({
    venuesRoot: values['venues-root'] ?? defaultVenuesRoot,
    acceptanceRoot,
    currentHead,
    rpcUrl,
    rpcFile: values['rpc-file'],
    seedExportDir: values['seed-export-dir'],
    seedContinuationDir: values['seed-continuation-dir'],
    requireCapabilityFingerprints: true,
  });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    console.error('[ensure-release-protocol-acceptance] FAIL:', err instanceof Error ? err.stack ?? err.message : String(err));
    process.exitCode = 1;
  });
}
