import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
  DEFAULT_PROTOCOL_ACCEPTANCE_ROOT,
  assertProtocolAcceptanceLaunchReady,
  diffAcceptanceWork,
  mergeVerifiedCapabilityFingerprints,
  readAcceptanceReceipt,
  resolveAcceptanceLayout,
  stampReceiptCapabilityFingerprints,
} from './protocol-acceptance-guard.mjs';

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
}) {
  const effectiveEnv = {
    ...environment,
    SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER:
      environment?.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER ?? '1',
  };
  try {
    const mod = await import(pathToFileURL(acceptanceRunnerPath).href);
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
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : '';
    if (code !== 'ERR_UNKNOWN_FILE_EXTENSION') throw err;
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
  if (res.status !== 0 && !existsSync(resolveAcceptanceLayout(acceptanceRoot).receiptFile)) {
    throw new Error(`protocol-acceptance-test exited with code ${res.status}`);
  }
}

async function defaultRunCapabilityChecks({
  recommendedTestTargets,
  environment,
}) {
  const targets = recommendedTestTargets.filter((t) => !t.endsWith('protocol-acceptance-test.ts'));
  assert(targets.length > 0, 'capability verification requires >= 1 concrete test target');
  const res = spawnSync(
    process.execPath,
    ['--import', tsxLoaderPath, '--test', ...targets],
    {
      cwd: join(repoRoot, 'listener'),
      env: { ...environment, SEARCHER_DRY_RUN: '1' },
      encoding: 'utf8',
      stdio: 'inherit',
    },
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `targeted capability verification failed with code ${res.status} for targets: ${targets.join(', ')}`,
    );
  }
  return Object.freeze({ passed: true, targets: Object.freeze(targets) });
}

/**
 * Release preflight gate: checks whether any active family's semanticDigest,
 * shared capability fingerprints, or isolated 7200-block tables are stale,
 * automatically executes the exact invalidated full-acceptance and/or targeted
 * capability verification suites, stamps verified capability fingerprints onto
 * the receipt ONLY after tests pass, and asserts launch readiness fail-closed.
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
}) {
  const resolvedVenuesRoot = resolve(venuesRoot);
  const resolvedListenerSrcRoot = listenerSrcRoot ? resolve(listenerSrcRoot) : undefined;
  const resolvedAcceptanceRoot = resolve(acceptanceRoot);
  const layout = resolveAcceptanceLayout(resolvedAcceptanceRoot);
  const receipt = readAcceptanceReceipt(layout.receiptFile);
  const work = diffAcceptanceWork({
    venuesRoot: resolvedVenuesRoot,
    receipt,
    currentHead,
    refreshIntervalBlocks,
    onlyActive: true,
    environment,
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
    await runner({
      venuesRoot: resolvedVenuesRoot,
      acceptanceRoot: resolvedAcceptanceRoot,
      currentHead,
      forceRefreshTables: work.tablesStale && Boolean(receipt),
      rpcUrl: effectiveRpcUrl,
      rpcFile,
      seedExportDir,
      seedContinuationDir,
      environment,
      work,
    });
  }

  let capabilityVerified = false;
  if (needsCapabilityChecks) {
    const capRunner = runCapabilityChecks ?? defaultRunCapabilityChecks;
    await capRunner({
      changedCapabilities: capInv.changedCapabilities,
      invalidatedGates: capInv.invalidatedGates,
      recommendedTestTargets: targetedTestTargets,
      work,
      environment,
    });
    capabilityVerified = true;
  }

  if (
    (needsRerun || capabilityVerified) &&
    work.capabilityFingerprints &&
    existsSync(layout.receiptFile)
  ) {
    const latestReceipt = readAcceptanceReceipt(layout.receiptFile);
    const verifiedCapabilities = new Set();
    if (needsRerun) {
      for (const cap of FULL_ACCEPTANCE_REQUIRED_CAPABILITIES) {
        verifiedCapabilities.add(cap);
      }
      if (!capInv || capInv.coldStart) {
        for (const cap of Object.keys(work.capabilityFingerprints.capabilities)) {
          verifiedCapabilities.add(cap);
        }
      }
    }
    if (capabilityVerified && capInv) {
      for (const cap of capInv.changedCapabilities) {
        if (!FULL_ACCEPTANCE_REQUIRED_CAPABILITIES.has(cap) || needsRerun) {
          verifiedCapabilities.add(cap);
        }
      }
    }
    const mergedFingerprints = mergeVerifiedCapabilityFingerprints(
      latestReceipt?.capabilityFingerprints ?? null,
      work.capabilityFingerprints,
      [...verifiedCapabilities],
    );
    stampReceiptCapabilityFingerprints(layout.receiptFile, mergedFingerprints, {
      changedCapabilities: capInv?.changedCapabilities ?? [],
      verifiedTargets: targetedTestTargets,
      fullAcceptanceReran: needsRerun,
    });
  }

  const readiness = assertProtocolAcceptanceLaunchReady({
    venuesRoot: resolvedVenuesRoot,
    receiptPath: layout.receiptFile,
    currentHead,
    environment,
    listenerSrcRoot: resolvedListenerSrcRoot,
    requireCapabilityFingerprints,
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
