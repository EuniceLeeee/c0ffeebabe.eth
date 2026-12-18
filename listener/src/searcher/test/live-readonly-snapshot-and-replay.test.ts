import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { ADDR } from "../../shared/constants/addresses.js";
import { buildEffectiveMids, exportEffectiveMidReplayDelta, exportEffectiveMidReplayState } from "../blockscan-effective-mid.js";
import {
  CONTINUATION_RETAIN_WINDOW_BLOCKS,
  LivePricingContinuationStore,
} from "../blockscan-live-continuation.js";
import type { TokenEdge } from "../planner/token-graph.js";
import {
  DEFAULT_LIVE_SNAPSHOT_EXPORTER_PATH,
  exportAndUnpackLiveSnapshot,
  probeLiveSnapshotEpochs,
  selectBestLiveEpoch,
  selectBestLiveReadyEpoch,
  type LiveEpochProbeEntry,
} from "../runtime/live-snapshot-client.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../../..");
const localExporterScript = join(repoRoot, "scripts", "export-live-readonly-snapshot.mjs");

const blockHash = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const sourceAt = (n: number) => ({ number: n, hash: blockHash(n), generation: n });
const token = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function mkEdge(id: string, tokenIn: string, tokenOut: string): TokenEdge {
  return Object.freeze({
    canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
    instanceKey: id,
    adapterId: "fixture",
    target: token(30),
    tokenIn,
    tokenOut,
    slotKind: "swap" as const,
    edgeKind: "swap" as const,
    leavesStandingPosition: false,
  });
}

async function createMockLiveRoot(rootDir: string, options: {
  readonly identity: string;
  readonly readyFromBlock: number;
  readonly readyToBlock: number;
  readonly baselineBlock: number;
  readonly deltaBlocks: readonly number[];
}) {
  const releaseDir = join(rootDir, "releases", "rel-v1");
  const runtimeInputDir = join(releaseDir, "runtime-input");
  const acceptanceDir = join(releaseDir, "acceptance");
  const contDir = join(rootDir, "price-continuation");
  const runsDir = join(rootDir, "runs", "live-2026-12-11T00-00-00Z-abcd1234");

  await mkdir(runtimeInputDir, { recursive: true, mode: 0o700 });
  await mkdir(join(acceptanceDir, "program-bindings"), { recursive: true, mode: 0o700 });
  await mkdir(join(acceptanceDir, "tables", "touch-bindings"), { recursive: true, mode: 0o700 });
  await mkdir(contDir, { recursive: true, mode: 0o700 });
  await mkdir(runsDir, { recursive: true, mode: 0o700 });
  await symlink(releaseDir, join(rootDir, "current"));

  // Plant forbidden secret files inside Live root that MUST NEVER be exported.
  await writeFile(join(rootDir, "rpc-private.json"), '{"MAINNET_RPC_URL":"https://secret.invalid/key"}\n', { mode: 0o600 });
  await writeFile(join(runsDir, "permit.json"), '{"status":"active","secret":"yes"}\n', { mode: 0o600 });
  await writeFile(join(runsDir, "config.json"), '{"OWNER_PRIVATE_KEY":"0xdeadbeef"}\n', { mode: 0o600 });

  // Allowlisted Ready files + caches.
  const edgesBytes = gzipSync(Buffer.from('{"k":"e1"}\n'));
  const fundingBytes = Buffer.from('{"offers":[]}\n');
  const manifestBytes = Buffer.from(
    JSON.stringify({
      edgeFile: "candidate-instances.ndjson.gz",
      edgeSha256: sha256(edgesBytes),
      rows: 1,
    }) + "\n",
  );
  const inputBytes = Buffer.from(
    JSON.stringify({
      format: "sql-live-input/v2",
      chainId: 1,
      swaps: {
        manifest: "fixed-edge-manifest.json",
        manifestSha256: sha256(manifestBytes),
        edgeSha256: sha256(edgesBytes),
        cutoffHash: blockHash(options.readyToBlock),
        fromBlock: options.readyFromBlock,
        toBlock: options.readyToBlock,
        rows: 1,
      },
      funding: {
        path: "funding.json",
        sha256: sha256(fundingBytes),
      },
    }) + "\n",
  );
  await writeFile(join(runtimeInputDir, "candidate-instances.ndjson.gz"), edgesBytes, { mode: 0o600 });
  await writeFile(join(runtimeInputDir, "fixed-edge-manifest.json"), manifestBytes, { mode: 0o600 });
  await writeFile(join(runtimeInputDir, "funding.json"), fundingBytes, { mode: 0o600 });
  await writeFile(join(runtimeInputDir, "sql-live-input.json"), inputBytes, { mode: 0o600 });
  await writeFile(join(acceptanceDir, "activation.json"), '{"activeSelectors":[]}\n', { mode: 0o600 });
  await writeFile(
    join(acceptanceDir, "tables", "touch-bindings", "edge-touch-bindings.ndjson.gz"),
    gzipSync(Buffer.from('{"edgeId":"a"}\n')),
    { mode: 0o600 },
  );
  await writeFile(
    join(acceptanceDir, "program-bindings", "p0.json"),
    '{"binding":"static"}\n',
    { mode: 0o600 },
  );
  await writeFile(
    join(runsDir, "program-bindings-cache.json"),
    '{"format":"selector-program-bindings-cache/v1","bindings":{}}\n',
    { mode: 0o600 },
  );
  await writeFile(join(runsDir, "sql-topology-cache.json"), '{"topology":"cached"}\n', { mode: 0o600 });

  // Build baseline + multi-block merged deltas.
  const edges = [mkEdge("a", ADDR.WETH, token(1))];
  const mkPricing = (n: number) => ({
    sourceBlock: n,
    sourceBlockHash: blockHash(n),
    generation: n,
    graph: { edges },
    mids: new Map(),
    coverage: { resolvedEdgeKeys: ["a"] },
    pricingStateKeyByEdgeKey: new Map([["a", "a"]]),
  });
  const mkEff = (n: number, prev?: any) =>
    buildEffectiveMids({
      pricing: mkPricing(n),
      previous: prev,
      touchedStateKeys: prev ? new Set(["a"]) : undefined,
      weth: ADDR.WETH,
      fixedWethInput: 100n,
      gasCostWei: null,
      enumerationSpreadBps: 0,
      control: {},
      concurrency: 1,
      quote: async ({ amountIn }) => ({ source: sourceAt(n), amountIn, amountOut: amountIn * BigInt(n) }),
    });

  const store = new LivePricingContinuationStore(contDir, options.identity);
  let prevEff = await mkEff(options.baselineBlock);
  await store.write(
    {
      version: 1,
      identity: options.identity,
      edgePricingDigests: new Map([["a", "dig-v1"]]),
      pricing: {
        version: 1,
        raw: mkPricing(options.baselineBlock) as any,
        pricing: { ...mkPricing(options.baselineBlock), effectiveMids: prevEff } as any,
        lineage: exportEffectiveMidReplayState(prevEff),
        disabledInstances: [],
      },
      startup: { version: 1, rows: [] },
      simRejects: { version: 1, routes: [], pools: [] },
      amounts: { version: 1, headers: [], samples: [] },
    },
    {
      readyDir: runtimeInputDir,
      readyFromBlock: options.readyFromBlock,
      readyToBlock: options.readyToBlock,
    },
  );

  const emptyDelta = { reset: false, rows: [], routes: [], pools: [], headers: [], samples: [], removedHeaders: [], removedSamples: [] };
  for (const blk of options.deltaBlocks) {
    const nextEff = await mkEff(blk, prevEff);
    await store.append({
      version: 2,
      previous: prevEff.source,
      source: nextEff.source,
      effective: exportEffectiveMidReplayDelta(nextEff, prevEff),
      disabled: [],
      amounts: emptyDelta,
      startup: emptyDelta,
      simRejects: emptyDelta,
    });
    prevEff = nextEff;
  }

  return { releaseDir, runtimeInputDir, contDir, runsDir };
}

test("Test 6: merged-delta rewind exports last delta <= anchorBlock (100->105 queried at 103 rewinds to 100) and unpacks cleanly", async () => {
  const root = await mkdtemp(join(tmpdir(), "live-export-rewind-"));
  const liveRoot = join(root, "live");
  const out103 = join(root, "out-103");
  const out105 = join(root, "out-105");
  try {
    const id = "f".repeat(64);
    await createMockLiveRoot(liveRoot, {
      identity: id,
      readyFromBlock: 1,
      readyToBlock: 90,
      baselineBlock: 100,
      deltaBlocks: [105, 106], // Merged multi-block delta spanning 100 -> 105, then 106!
    });

    const mtimeBeforeLive = statSync(liveRoot).mtimeMs;
    const mtimeBeforeCont = statSync(join(liveRoot, "price-continuation")).mtimeMs;

    const probe = await probeLiveSnapshotEpochs({
      exporterPath: localExporterScript,
      liveRoot,
      useSudo: false,
    });
    assert.equal(probe.available, true);
    assert.equal(probe.epochs.length, 1);
    assert.equal(probe.epochs[0]!.pointerFile, "current.bin");
    assert.equal(probe.epochs[0]!.baselineBlock, 100);
    assert.equal(probe.epochs[0]!.headBlock, 106);
    assert.equal(probe.epochs[0]!.readyToBlock, 90);
    assert.equal(probe.epochs[0]!.hasReady, true);

    // Anchor 103 lies inside merged delta 100 -> 105: exporter MUST rewind cleanly to baseline 100!
    const unpacked103 = await exportAndUnpackLiveSnapshot({
      pointerFile: "current.bin",
      anchorBlock: 103,
      includeReady: true,
      targetDir: out103,
      exporterOptions: { exporterPath: localExporterScript, liveRoot, useSudo: false },
    });
    assert.equal(unpacked103.manifest.baselineBlock, 100);
    assert.equal(unpacked103.manifest.selectedHeadBlock, 100);
    assert.equal(unpacked103.manifest.deltaCount, 0);
    assert.ok(unpacked103.readyDir !== null && existsSync(join(unpacked103.readyDir, "sql-live-input.json")));
    assert.ok(existsSync(join(unpacked103.stateDir, "program-bindings.json")));
    assert.ok(existsSync(join(unpacked103.stateDir, "sql-topology-cache.json")));
    assert.ok(existsSync(join(unpacked103.staticBindingsDir, "p0.json")));

    // Unpacked continuation must pass full cryptographic verification via LivePricingContinuationStore.read()!
    await chmod(unpacked103.continuationDir, 0o700);
    const restored103 = await new LivePricingContinuationStore(unpacked103.continuationDir, id).read();
    assert.equal(restored103?.pricing.pricing.sourceBlock, 100);
    assert.equal(restored103?.pricing.pricing.effectiveMids?.rows.get("a")?.amountOut, 10_000n);

    // Anchor 105 selects delta-1 (105) and skips delta-2 (106).
    const unpacked105 = await exportAndUnpackLiveSnapshot({
      pointerFile: "current.bin",
      anchorBlock: 105,
      includeReady: false,
      targetDir: out105,
      exporterOptions: { exporterPath: localExporterScript, liveRoot, useSudo: false },
    });
    assert.equal(unpacked105.manifest.selectedHeadBlock, 105);
    assert.equal(unpacked105.manifest.deltaCount, 1);
    assert.equal(unpacked105.readyDir, null, "includeReady=false must omit ready/");
    await chmod(unpacked105.continuationDir, 0o700);
    const restored105 = await new LivePricingContinuationStore(unpacked105.continuationDir, id).read();
    assert.equal(restored105?.pricing.pricing.sourceBlock, 105);
    assert.equal(restored105?.pricing.pricing.effectiveMids?.rows.get("a")?.amountOut, 10_500n);

    // Zero secrets exported AND zero write side effects on source Live directories!
    for (const file of unpacked103.extractedFiles) {
      assert(!/rpc-private|permit\.json|config\.json|\.\./i.test(file), `secret leaked into tar: ${file}`);
    }
    assert.equal(statSync(liveRoot).mtimeMs, mtimeBeforeLive, "exporter must not mutate live root mtime");
    assert.equal(statSync(join(liveRoot, "price-continuation")).mtimeMs, mtimeBeforeCont, "exporter must not mutate price-continuation mtime");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Test 8: exporter blocks secrets/traversal/symlinks/root --live-root and Replay enforces causal readyToBlock <= txBlock vs counterfactual --ready-dir", async () => {
  const root = await mkdtemp(join(tmpdir(), "live-export-security-"));
  const liveRoot = join(root, "live");
  try {
    const id = "9".repeat(64);
    const { runtimeInputDir } = await createMockLiveRoot(liveRoot, {
      identity: id,
      readyFromBlock: 1,
      readyToBlock: 90,
      baselineBlock: 100,
      deltaBlocks: [101],
    });

    // 1. Path traversal & forbidden filenames via --pointer MUST fail closed.
    for (const badPointer of ["../rpc-private.json", "permit.json", "config.json", "../runs/live-2026-12-11T00-00-00Z-abcd1234/permit.json"]) {
      const res = spawnSync(
        process.execPath,
        [localExporterScript, "--export", "--pointer", badPointer, "--anchor-block", "101", "--live-root", liveRoot],
        { encoding: "utf8" },
      );
      assert.notEqual(res.status, 0, `expected failure for --pointer ${badPointer}`);
    }

    // 2. Symlink planted inside allowlisted ready dir pointing to rpc-private.json MUST fail closed!
    await symlink(join(liveRoot, "rpc-private.json"), join(runtimeInputDir, "selected-authority.json"));
    const symRes = spawnSync(
      process.execPath,
      [localExporterScript, "--export", "--pointer", "current.bin", "--anchor-block", "101", "--live-root", liveRoot],
      { encoding: "utf8" },
    );
    assert.notEqual(symRes.status, 0, "symlink inside ready/ must be rejected");
    assert.match(symRes.stderr, /physical regular file|forbidden|escapes/i);

    // 3. When deployed at /usr/local/libexec/mev-export-live-snapshot and run as root via sudo -n,
    //    passing --live-root MUST fail closed!
    if (existsSync(DEFAULT_LIVE_SNAPSHOT_EXPORTER_PATH)) {
      const rootOverrideRes = spawnSync(
        "sudo",
        ["-n", DEFAULT_LIVE_SNAPSHOT_EXPORTER_PATH, "--probe", "--live-root", liveRoot],
        { encoding: "utf8" },
      );
      assert.notEqual(rootOverrideRes.status, 0, "root exporter must reject --live-root");
      assert.match(rootOverrideRes.stderr, /forbidden when running as root/i);
    }

    // 4. Replay causal guard: future Ready (readyToBlock = 200 > txBlock = 150) is REJECTED automatically,
    //    but ALLOWED for counterfactual hotfix verification when explicit --ready-dir is passed!
    const futureReadyEpoch: LiveEpochProbeEntry = {
      pointerFile: "current.bin",
      identity: id,
      baselineBlock: 100,
      headBlock: 205,
      headSequence: 5,
      hasReady: true,
      readyFromBlock: 1,
      readyToBlock: 200,
      rotatedAtMs: null,
    };
    const autoSel = selectBestLiveEpoch([futureReadyEpoch], {
      expectedEngineIdentity: id,
      txBlock: 150,
      anchorBlock: 149,
      hasExplicitReadyDir: false,
      strictCutoff: false,
    });
    assert.equal(autoSel.matched, null);
    assert.equal(autoSel.reason, "causal-ready-future", "auto mode must block future Ready look-ahead bias");

    const counterfactualSel = selectBestLiveEpoch([futureReadyEpoch], {
      expectedEngineIdentity: id,
      txBlock: 150,
      anchorBlock: 149,
      hasExplicitReadyDir: true,
      strictCutoff: false,
    });
    assert.equal(counterfactualSel.matched?.pointerFile, "current.bin", "explicit --ready-dir exempts causal readyToBlock check");

    // 5. L0 mismatch & out-of-range (> headBlock + 15,600) cleanly report fallback reasons.
    const l0Mismatch = selectBestLiveEpoch([futureReadyEpoch], {
      expectedEngineIdentity: "0".repeat(64),
      txBlock: 210,
      anchorBlock: 209,
      hasExplicitReadyDir: false,
      strictCutoff: false,
    });
    assert.equal(l0Mismatch.matched, null);
    assert.equal(l0Mismatch.reason, "l0-identity-mismatch");

    const inTailWindow = selectBestLiveEpoch([futureReadyEpoch], {
      expectedEngineIdentity: id,
      txBlock: 205 + CONTINUATION_RETAIN_WINDOW_BLOCKS,
      anchorBlock: 205 + CONTINUATION_RETAIN_WINDOW_BLOCKS - 1,
      hasExplicitReadyDir: false,
      strictCutoff: false,
    });
    assert.equal(inTailWindow.matched?.pointerFile, "current.bin");
    assert.equal(inTailWindow.catchupBlocks, CONTINUATION_RETAIN_WINDOW_BLOCKS - 1);

    const beyondTailWindow = selectBestLiveEpoch([futureReadyEpoch], {
      expectedEngineIdentity: id,
      txBlock: 205 + CONTINUATION_RETAIN_WINDOW_BLOCKS + 10,
      anchorBlock: 205 + CONTINUATION_RETAIN_WINDOW_BLOCKS + 9,
      hasExplicitReadyDir: false,
      strictCutoff: false,
    });
    assert.equal(beyondTailWindow.matched, null);
    assert.equal(beyondTailWindow.reason, "out-of-range");

    // 6. selectBestLiveReadyEpoch reuses the live Ready edge table on L0 mismatch while still enforcing range & causality.
    const liveReadyOnL0Mismatch = selectBestLiveReadyEpoch([futureReadyEpoch], {
      txBlock: 210,
      anchorBlock: 209,
      strictCutoff: false,
    });
    assert.equal(liveReadyOnL0Mismatch.matched?.pointerFile, "current.bin");
    assert.equal(liveReadyOnL0Mismatch.reason, "matched");

    const liveReadyFutureBlocked = selectBestLiveReadyEpoch([futureReadyEpoch], {
      txBlock: 150,
      anchorBlock: 149,
      strictCutoff: false,
    });
    assert.equal(liveReadyFutureBlocked.matched, null);
    assert.equal(liveReadyFutureBlocked.reason, "causal-ready-future");

    const liveReadyMissing = selectBestLiveReadyEpoch(
      [{ ...futureReadyEpoch, hasReady: false, readyFromBlock: null, readyToBlock: null }],
      {
        txBlock: 210,
        anchorBlock: 209,
        strictCutoff: false,
      },
    );
    assert.equal(liveReadyMissing.matched, null);
    assert.equal(liveReadyMissing.reason, "missing-ready");

    const liveReadyOutOfRange = selectBestLiveReadyEpoch([futureReadyEpoch], {
      txBlock: 205 + CONTINUATION_RETAIN_WINDOW_BLOCKS + 10,
      anchorBlock: 205 + CONTINUATION_RETAIN_WINDOW_BLOCKS + 9,
      strictCutoff: false,
    });
    assert.equal(liveReadyOutOfRange.matched, null);
    assert.equal(liveReadyOutOfRange.reason, "out-of-range");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
