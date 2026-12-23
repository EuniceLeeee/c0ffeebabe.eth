import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, utimesSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildEffectiveMids,
  exportEffectiveMidReplayDelta,
} from "../blockscan-effective-mid.js";
import {
  liveContinuationFiles,
  liveContinuationIdentity,
  LivePricingContinuationStore,
} from "../blockscan-live-continuation.js";
import {
  classifyCompetitorNonAtomic,
  relativeErc20DustToleranceWei,
  type RawLogLike,
} from "../competitor-triage.js";
import {
  resolveDualColumnOrderflowVerdict,
  type DualColumnObservedReplaySummary,
  type ReplayExecutionSummary,
} from "../live-dryrun-replay-cli.js";
import {
  appendOrderflowBlockIntegritySeals,
  classifyVictimOrderflowVisibility,
  decodeOrderflowBuffer,
  encodeOrderflowRecord,
  indexOrderflowWindowRecords,
  ObservedOrderflowJournal,
  ORDERFLOW_RECORD_BYTES,
  ORDERFLOW_SEGMENT_BLOCKS,
  readOrderflowWindowFile,
  resolveOrderflowJournalDirFromContinuationDir,
  selectUnconsumedObservedVictimsForBlock,
  type ObservedTxJournalEvent,
} from "../orderflow/observed-orderflow-journal.js";
import {
  PublicMempoolAdmissionFilter,
  PublicMempoolWsCollector,
} from "../orderflow/public-mempool-source.js";
import { writeTouchBindingsTableAtomic } from "../parquet-edge-touch-bindings.js";
import type { TokenEdge } from "../planner/token-graph.js";
import {
  applyLiveSnapshotAcceptanceEnv,
  DEFAULT_LIVE_SNAPSHOT_EXPORTER_PATH,
  exportAndUnpackLiveSnapshot,
} from "../runtime/live-snapshot-client.js";
import { resolveVerifiedTouchBindingsFromEnvOrReceipt } from "../sql-live-intake.js";
import { exportEffectiveMidReplayState } from "../blockscan-effective-mid.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../../..");
const localExporterScript = join(repoRoot, "scripts", "export-live-readonly-snapshot.mjs");

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const WETH = ADDR.WETH.toLowerCase();
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

const hash32 = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const addr20 = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const sourceAt = (n: number) => ({ number: n, hash: hash32(n), generation: n });

function padTopicAddress(addr: string): string {
  return `0x000000000000000000000000${addr.toLowerCase().replace(/^0x/, "")}`;
}

function erc20TransferLog(token: string, from: string, to: string, amount: bigint): RawLogLike {
  return {
    address: token.toLowerCase(),
    topics: [TRANSFER_TOPIC, padTopicAddress(from), padTopicAddress(to)],
    data: `0x${amount.toString(16).padStart(64, "0")}`,
  };
}

function mkEdge(id: string, tokenIn: string, tokenOut: string): TokenEdge {
  return Object.freeze({
    canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
    instanceKey: id,
    adapterId: "fixture",
    target: addr20(30),
    tokenIn,
    tokenOut,
    slotKind: "swap" as const,
    edgeKind: "swap" as const,
    leavesStandingPosition: false,
  });
}

test("L0 pricing-kernel identity guard: orderflow journal + dual-column replay produce 0 L0 drift and keep installed root exporter byte-identical", () => {
  const ctx = {
    chainId: 1,
    fixedWethInput: "20000000000000000",
    spreadBps: 5,
    topology: "abc",
    sqlInputFingerprint: "def",
  };
  const files = liveContinuationFiles();
  const l0a = liveContinuationIdentity(ctx);
  const l0b = liveContinuationIdentity({ ...ctx, spreadBps: 99, topology: "xyz", sqlInputFingerprint: "uvw" });
  assert.ok(files.length >= 240, `unexpectedly small L0 pricing-kernel file inventory: ${files.length}`);
  assert.equal(
    l0a,
    l0b,
    "L0 liveContinuationIdentity must be deterministic and invariant to spreadBps/topology/sqlInputFingerprint when fixedWethInput is set",
  );
  for (const [rel] of files) {
    assert(
      !rel.startsWith("searcher/orderflow/") &&
        !rel.startsWith("searcher/runtime/") &&
        rel !== "searcher/competitor-triage.ts" &&
        rel !== "searcher/live-run-victim-selector.ts" &&
        rel !== "searcher/live-run-gap-report.ts" &&
        rel !== "searcher/live-dryrun-replay-cli.ts" &&
        rel !== "searcher/venues/selector-family-call-folding.ts" &&
        rel !== "searcher/simulator/acceptance-batch-rpc.ts" &&
        rel !== "shared/fast-native-signer.ts",
      `non-kernel replay/orderflow/signing module leaked into L0: ${rel}`,
    );
  }
  if (existsSync(DEFAULT_LIVE_SNAPSHOT_EXPORTER_PATH)) {
    const repoBytes = readFileSync(localExporterScript);
    const installedBytes = readFileSync(DEFAULT_LIVE_SNAPSHOT_EXPORTER_PATH);
    assert.equal(
      Buffer.compare(repoBytes, installedBytes),
      0,
      `${DEFAULT_LIVE_SNAPSHOT_EXPORTER_PATH} must remain byte-identical to scripts/export-live-readonly-snapshot.mjs`,
    );
  }
});

test("ObservedOrderflowJournal encodes 48-byte records, rolls 64-block segments, enforces 10-min grace GC, and isolates outside price-continuation", async () => {
  const root = await mkdtemp(join(tmpdir(), "orderflow-journal-"));
  try {
    const contDir = join(root, "manual-live", "price-continuation");
    const journalDir = resolveOrderflowJournalDirFromContinuationDir(contDir);
    assert.equal(journalDir, join(root, "manual-live", "orderflow-journal"));

    const journal = new ObservedOrderflowJournal({
      directory: journalDir!,
      retainBlocks: 256,
      gcGraceMs: 600_000,
    });

    journal.recordHeadObserved({
      headBlock: 100,
      blockHash: hash32(100),
      flags: {
        mevBlockerConnected: true,
        publicMempoolConnected: true,
        publicMempoolSpan2: false,
        mevBlockerSpan2: true,
      },
      seenAtMs: 1_700_000_000_100,
    });
    journal.recordTxEvent(100, {
      kind: "tx_filtered_drop",
      source: "public-mempool",
      dropReason: "unmatched_address",
      txHash: hash32(0xa1),
      seenAtMs: 1_700_000_000_200,
    });
    journal.recordTxEvent(129, {
      kind: "tx_admitted",
      source: "mev-blocker",
      txHash: hash32(0xb2),
      seenAtMs: 1_700_000_012_300,
    });
    await journal.flush();

    const seg64 = join(journalDir!, "segment-64.bin");
    const seg128 = join(journalDir!, "segment-128.bin");
    assert.equal(existsSync(seg64), true);
    assert.equal(existsSync(seg128), true);

    const decoded64 = decodeOrderflowBuffer(readFileSync(seg64));
    assert.equal(decoded64.length, 2);
    assert.equal(readFileSync(seg64).length, 2 * ORDERFLOW_RECORD_BYTES);
    assert.equal(decoded64[0]!.kind, "head_observed");
    if (decoded64[0]!.kind === "head_observed") {
      assert.equal(decoded64[0]!.flags.mevBlockerConnected, true);
      assert.equal(decoded64[0]!.flags.publicMempoolConnected, true);
      assert.equal(decoded64[0]!.flags.publicMempoolSpan2, false);
      assert.equal(decoded64[0]!.flags.mevBlockerSpan2, true);
    }
    assert.equal(decoded64[1]!.kind, "tx_filtered_drop");
    if (decoded64[1]!.kind === "tx_filtered_drop") {
      assert.equal(decoded64[1]!.dropReason, "unmatched_address");
      assert.equal(decoded64[1]!.hash, hash32(0xa1));
    }

    // Advance head to block 600 (minRetained = 344): fresh mtime protects seg64 within 10-min grace!
    const notYetDeleted = await journal.pruneExpiredSegments(600, Date.now());
    assert.equal(notYetDeleted.length, 0);
    assert.equal(existsSync(seg64), true);

    // Backdate seg64 mtime beyond 10-min grace -> pruned cleanly while active seg128 stays open.
    const oldSec = Math.floor((Date.now() - 700_000) / 1000);
    utimesSync(seg64, oldSec, oldSec);
    const deleted = await journal.pruneExpiredSegments(600, Date.now());
    assert.deepEqual(deleted, ["segment-64.bin"]);
    assert.equal(existsSync(seg64), false);

    await journal.close();
    assert.equal((await readdir(journalDir!)).includes("segment-128.bin"), true);
    assert.equal(existsSync(contDir), false, "orderflow journal must never write inside price-continuation/");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("PublicMempoolWsCollector emits onOrderflowObserved for admission drops and admitted dispatches", async () => {
  const poolAddr = addr20(0x7777);
  const unknownTarget = addr20(0x9999);
  const observed: ObservedTxJournalEvent[] = [];
  const filter = new PublicMempoolAdmissionFilter({
    addresses: new Set([poolAddr]),
    breakdown: {
      total: 1,
      poolAndDependencyCount: 1,
      claimDependencyCount: 0,
      canonicalIntakeCount: 0,
      forceIncludeRouterCount: 0,
      additionalCount: 0,
    },
  });
  const collector = new PublicMempoolWsCollector({
    wsUrl: "ws://127.0.0.1:18545",
    admissionFilter: filter,
    fetchRawOnAdmit: false,
    requireRawSignedTx: false,
    onOrderflowObserved: (ev) => observed.push(ev),
  });

  const droppedOk = await collector.handleIncomingRawTxObject({
    hash: hash32(0x111),
    from: addr20(0x1),
    to: unknownTarget,
    input: "0x12345678",
    gas: "0x30000",
    nonce: "0x1",
    maxFeePerGas: "0x3b9aca00",
    maxPriorityFeePerGas: "0x0",
    type: "0x2",
  });
  assert.equal(droppedOk, false);

  const admittedOk = await collector.handleIncomingRawTxObject({
    hash: hash32(0x222),
    from: addr20(0x2),
    to: poolAddr,
    input: "0x12345678",
    gas: "0x30000",
    nonce: "0x1",
    maxFeePerGas: "0x3b9aca00",
    maxPriorityFeePerGas: "0x0",
    type: "0x2",
  });
  assert.equal(admittedOk, true);
  await collector.flushDispatchQueue();

  assert.equal(observed.length, 2);
  assert.equal(observed[0]!.kind, "tx_filtered_drop");
  assert.equal(observed[0]!.dropReason, "unmatched_address");
  assert.equal(observed[0]!.txHash, hash32(0x111));
  assert.equal(observed[1]!.kind, "tx_admitted");
  assert.equal(observed[1]!.txHash, hash32(0x222));
});

test("Exporter streams strictly 2-block [N-2..N] orderflow/window.bin AND Tier-1 unpacked receipt passes sql-live-intake enforce mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "tier1-orderflow-enforce-"));
  const liveRoot = join(root, "live");
  const outNoJournal = join(root, "out-no-journal");
  const outWithJournal = join(root, "out-with-journal");
  try {
    const id = "a".repeat(64);
    const releaseDir = join(liveRoot, "releases", "rel-v2");
    const runtimeInputDir = join(releaseDir, "runtime-input");
    const acceptanceDir = join(releaseDir, "acceptance");
    const touchDir = join(acceptanceDir, "tables", "touch-bindings");
    const contDir = join(liveRoot, "price-continuation");
    const runsDir = join(liveRoot, "runs", "live-2026-12-11T09-00-00Z-cafe1234");

    await mkdir(runtimeInputDir, { recursive: true, mode: 0o700 });
    await mkdir(join(acceptanceDir, "program-bindings"), { recursive: true, mode: 0o700 });
    await mkdir(touchDir, { recursive: true, mode: 0o700 });
    await mkdir(contDir, { recursive: true, mode: 0o700 });
    await mkdir(runsDir, { recursive: true, mode: 0o700 });
    await symlink(releaseDir, join(liveRoot, "current"));

    const sqlEdge = {
      candidateInstanceKey: "edge-1",
      selector: "0x022c0d9f",
      pool: addr20(0x30),
      tokenIn: WETH,
      tokenOut: DAI,
      observations: 5,
      firstBlock: 100,
      lastBlock: 190,
      sampleTx: hash32(0x900),
    };
    const edgesBytes = gzipSync(Buffer.from(JSON.stringify(sqlEdge) + "\n"));
    const edgesSha = sha256(edgesBytes);
    const fundingBytes = Buffer.from('{"offers":[]}\n');
    const manifestBytes = Buffer.from(
      JSON.stringify({
        edgeFile: "candidate-instances.ndjson.gz",
        edgeSha256: edgesSha,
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
          edgeSha256: edgesSha,
          cutoffHash: hash32(190),
          fromBlock: 100,
          toBlock: 190,
          rows: 1,
        },
        funding: {
          path: "funding.json",
          sha256: sha256(fundingBytes),
        },
      }) + "\n",
    );

    const touchBindingsFile = join(touchDir, "edge-touch-bindings.ndjson.gz");
    const writtenBindings = writeTouchBindingsTableAtomic({
      filePath: touchBindingsFile,
      sourceEdgesSha256: edgesSha,
      fromBlock: 100,
      toBlock: 190,
      edges: [sqlEdge as any],
      touchesByEdgeKey: new Map([
        [
          "edge-1",
          [
            {
              poolAddress: addr20(0xda7a),
              poolId: null,
              activity: { on: ["call-target", "log-emitter"], assets: [] },
            },
          ],
        ],
      ]),
      resourceKeysByEdgeKey: new Map([["edge-1", ["res:oracle:da7a"]]]),
    });

    await writeFile(join(runtimeInputDir, "candidate-instances.ndjson.gz"), edgesBytes, { mode: 0o600 });
    await writeFile(join(runtimeInputDir, "fixed-edge-manifest.json"), manifestBytes, { mode: 0o600 });
    await writeFile(join(runtimeInputDir, "funding.json"), fundingBytes, { mode: 0o600 });
    await writeFile(join(runtimeInputDir, "sql-live-input.json"), inputBytes, { mode: 0o600 });
    await writeFile(
      join(acceptanceDir, "protocol-acceptance-receipt.json"),
      JSON.stringify({
        schemaVersion: 1,
        touchBindings: {
          path: "tables/touch-bindings/edge-touch-bindings.ndjson.gz",
          sha256: writtenBindings.sha256,
        },
      }) + "\n",
      { mode: 0o600 },
    );

    const edges = [mkEdge("a", WETH, addr20(1))];
    const mkPricing = (n: number) => ({
      sourceBlock: n,
      sourceBlockHash: hash32(n),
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
        weth: WETH,
        fixedWethInput: 100n,
        gasCostWei: null,
        enumerationSpreadBps: 0,
        control: {},
        concurrency: 1,
        quote: async ({ amountIn }) => ({ source: sourceAt(n), amountIn, amountOut: amountIn * BigInt(n) }),
      });

    const store = new LivePricingContinuationStore(contDir, id);
    let prevEff = await mkEff(190);
    await store.write(
      {
        version: 1,
        identity: id,
        edgePricingDigests: new Map([["a", "dig-v1"]]),
        pricing: {
          version: 1,
          raw: mkPricing(190) as any,
          pricing: { ...mkPricing(190), effectiveMids: prevEff } as any,
          lineage: exportEffectiveMidReplayState(prevEff),
          disabledInstances: [],
        },
        startup: { version: 1, rows: [] },
        simRejects: { version: 1, routes: [], pools: [] },
        amounts: { version: 1, headers: [], samples: [] },
      },
      { readyDir: runtimeInputDir, readyFromBlock: 100, readyToBlock: 190 },
    );
    const emptyDelta = { reset: false, rows: [], routes: [], pools: [], headers: [], samples: [], removedHeaders: [], removedSamples: [] };
    for (const blk of [191, 192, 193, 194, 195]) {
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

    // 1. Before orderflow-journal exists: smooth downgrade (`hasOrderflow === false`, `orderflowWindowPath === null`).
    const unpackedNoJournal = await exportAndUnpackLiveSnapshot({
      pointerFile: "current.bin",
      anchorBlock: 193,
      includeReady: true,
      targetDir: outNoJournal,
      orderflowTargetBlocks: [194],
      exporterOptions: { exporterPath: localExporterScript, liveRoot, useSudo: false },
    });
    assert.equal(unpackedNoJournal.manifest.hasOrderflow, false);
    assert.equal(unpackedNoJournal.orderflowWindowPath, null);

    // 2. Verify Tier-1 unpacked acceptanceEnv satisfies sql-live-intake enforce mode even when global acceptance root differs!
    const isolatedEnv: NodeJS.ProcessEnv = {
      SEARCHER_PROTOCOL_ACCEPTANCE_ROOT: join(root, "mismatched-global-test-acceptance"),
      SEARCHER_PROTOCOL_ACCEPTANCE_ENFORCEMENT: "enforce",
    };
    applyLiveSnapshotAcceptanceEnv(isolatedEnv, unpackedNoJournal.acceptanceEnv);
    assert.equal(isolatedEnv.SEARCHER_PROTOCOL_ACCEPTANCE_RECEIPT_PATH, undefined);
    const verifiedBindings = resolveVerifiedTouchBindingsFromEnvOrReceipt({
      env: isolatedEnv,
      sqlInputPath: join(unpackedNoJournal.readyDir!, "sql-live-input.json"),
      enforceTouchBindings: true,
      enforceSourceEdgesSha256: edgesSha,
    });
    assert.ok(verifiedBindings, "enforce mode must pass using unpacked Live snapshot receipt touchBindings");
    assert.equal(verifiedBindings.sha256, writtenBindings.sha256);

    // 3. Populate orderflow-journal across blocks 190..195 (crosses segment boundary 191 -> 192 = 3 * 64!).
    assert.equal(ORDERFLOW_SEGMENT_BLOCKS, 64);
    const journal = new ObservedOrderflowJournal({
      directory: join(liveRoot, "orderflow-journal"),
    });
    for (const blk of [190, 191, 192, 193, 194, 195]) {
      journal.recordHeadObserved({
        headBlock: blk,
        blockHash: hash32(blk),
        flags: {
          mevBlockerConnected: true,
          publicMempoolConnected: true,
          publicMempoolSpan2: false,
          mevBlockerSpan2: true,
        },
        seenAtMs: 1_700_000_000_000 + blk * 12_000,
      });
      journal.recordTxEvent(blk, {
        kind: "tx_admitted",
        source: "public-mempool",
        txHash: hash32(0x5000 + blk),
        seenAtMs: 1_700_000_000_500 + blk * 12_000,
      });
    }
    await journal.close();

    // Target block N = 194 -> must export ONLY headBlocks [192, 193, 194] (2 lookback blocks + N cutoff), excluding 190, 191, 195!
    const unpackedWithJournal = await exportAndUnpackLiveSnapshot({
      pointerFile: "current.bin",
      anchorBlock: 193,
      includeReady: false,
      targetDir: outWithJournal,
      orderflowTargetBlocks: [194],
      exporterOptions: { exporterPath: localExporterScript, liveRoot, useSudo: false },
    });
    assert.equal(unpackedWithJournal.manifest.hasOrderflow, true);
    assert.equal(unpackedWithJournal.manifest.orderflowRecordCount, 12); // 3 heads + 3 seals + 3 integrity + 3 txs for 192, 193, 194
    assert.ok(unpackedWithJournal.orderflowWindowPath && existsSync(unpackedWithJournal.orderflowWindowPath));
    const winRecs = readOrderflowWindowFile(unpackedWithJournal.orderflowWindowPath!);
    assert.equal(
      winRecs.filter((r) => r.kind !== "block_window_sealed" && r.kind !== "block_window_integrity").length,
      6,
    );
    assert.equal(winRecs.filter((r) => r.kind === "block_window_sealed").length, 3);
    assert.equal(winRecs.filter((r) => r.kind === "block_window_integrity").length, 3);
    const headBlocksInWin = [...new Set(winRecs.map((r) => r.headBlock))].sort((a, b) => a - b);
    assert.deepEqual(headBlocksInWin, [192, 193, 194]);
    await chmod(unpackedWithJournal.continuationDir, 0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("competitor-triage 1-ppm relative dust tolerance admits 0xf4f581ba residual contract sweep while rejecting inventory fills", () => {
  const eoa = addr20(0x3148);
  const bot = addr20(0xaa70);
  const psm = addr20(0xf6e7);
  const woo = addr20(0xc72f);
  const v4 = addr20(0x4444);
  const miner = addr20(0x4838);

  assert.equal(relativeErc20DustToleranceWei(0n), 10n);
  assert.equal(relativeErc20DustToleranceWei(21_523_904_672_000_000_000_000n), 21_523_904_672_000_000n);

  // Exact profile of mainnet tx 0xf4f581ba...: +21,523.904672 DAI from PSM, -21,523.904672814141899478 DAI to WooFi (-8.14e11 wei dust).
  const daiIn = 21_523_904_672_000_000_000_000n;
  const residualDust = 814_141_899_478n; // 0.038 ppb << 1 ppm
  const arbWithDustSweep = classifyCompetitorNonAtomic({
    txFrom: eoa,
    txTo: bot,
    txIndex: 89,
    blockMiner: miner,
    receiptLogs: [
      erc20TransferLog(DAI, psm, bot, daiIn),
      erc20TransferLog(DAI, bot, woo, daiIn + residualDust),
      erc20TransferLog(WETH, v4, bot, 51_099_135_653_171n),
    ],
    priorBlockReceipts: [],
  });
  assert.equal(arbWithDustSweep.excluded, false, "sub-1-ppm contract dust sweep must not be excluded");

  // Real inventory spend (> 1 ppm net negative, e.g. 0.5% net spend or 0 inflow) MUST still be excluded!
  const netInventorySpend = classifyCompetitorNonAtomic({
    txFrom: eoa,
    txTo: bot,
    txIndex: 89,
    blockMiner: miner,
    receiptLogs: [
      erc20TransferLog(USDC, psm, bot, 10_000_000_000n),
      erc20TransferLog(USDC, bot, woo, 10_050_000_000n), // -50 USDC (-5,000 ppm > 1 ppm)
      erc20TransferLog(WETH, v4, bot, 51_099_135_653_171n),
    ],
    priorBlockReceipts: [],
  });
  assert.equal(netInventorySpend.excluded, true);
  assert.equal(netInventorySpend.reason, "EXCLUDED_INVENTORY_SPEND");
});

test("Dual-column orderflow visibility, consumed-victim O(1) filtering, and verdict synthesis cover all causal cases", () => {
  const targetBlock = 500;
  const txAdmittedN1 = hash32(0x101);
  const txAdmittedN2MevSpan2 = hash32(0x102);
  const txAdmittedN2PubSpan1Expired = hash32(0x103);
  const txConsumedInN1 = hash32(0x104);
  const txDroppedAdmission = hash32(0x105);
  const txLateAfterHeadN = hash32(0x106);
  const txPrivateNeverSeen = hash32(0x107);

  const rawBuf = Buffer.concat([
    encodeOrderflowRecord({
      kind: "head_observed",
      headBlock: 498,
      seenAtMs: 100_000,
      hash: hash32(498),
      flagsMask: 0x0b, // mevConnected(1) + pubConnected(2) + mevSpan2(8), pubSpan2 = false!
      flags: {
        mevBlockerConnected: true,
        publicMempoolConnected: true,
        publicMempoolSpan2: false,
        mevBlockerSpan2: true,
      },
    }),
    encodeOrderflowRecord({
      kind: "head_observed",
      headBlock: 499,
      seenAtMs: 112_000,
      hash: hash32(499),
      flagsMask: 0x0b,
      flags: {
        mevBlockerConnected: true,
        publicMempoolConnected: true,
        publicMempoolSpan2: false,
        mevBlockerSpan2: true,
      },
    }),
    encodeOrderflowRecord({
      kind: "head_observed",
      headBlock: 500,
      seenAtMs: 124_000,
      hash: hash32(500),
      flagsMask: 0x0b,
      flags: {
        mevBlockerConnected: true,
        publicMempoolConnected: true,
        publicMempoolSpan2: false,
        mevBlockerSpan2: true,
      },
    }),
    encodeOrderflowRecord({
      kind: "tx_admitted",
      source: "public-mempool",
      dropReason: "none",
      headBlock: 499,
      seenAtMs: 115_000,
      hash: txAdmittedN1,
    }),
    encodeOrderflowRecord({
      kind: "tx_admitted",
      source: "mev-blocker",
      dropReason: "none",
      headBlock: 498,
      seenAtMs: 105_000,
      hash: txAdmittedN2MevSpan2,
    }),
    encodeOrderflowRecord({
      kind: "tx_admitted",
      source: "public-mempool",
      dropReason: "none",
      headBlock: 498,
      seenAtMs: 106_000,
      hash: txAdmittedN2PubSpan1Expired,
    }),
    encodeOrderflowRecord({
      kind: "tx_admitted",
      source: "public-mempool",
      dropReason: "none",
      headBlock: 498,
      seenAtMs: 107_000,
      hash: txConsumedInN1,
    }),
    encodeOrderflowRecord({
      kind: "tx_admitted",
      source: "public-mempool",
      dropReason: "none",
      headBlock: 499,
      seenAtMs: 113_000,
      hash: txConsumedInN1,
    }),
    encodeOrderflowRecord({
      kind: "tx_filtered_drop",
      source: "public-mempool",
      dropReason: "unmatched_address",
      headBlock: 499,
      seenAtMs: 116_000,
      hash: txDroppedAdmission,
    }),
    encodeOrderflowRecord({
      kind: "tx_admitted",
      source: "public-mempool",
      dropReason: "none",
      headBlock: 499,
      seenAtMs: 124_500, // Arrived 500ms AFTER head 500 was already observed!
      hash: txLateAfterHeadN,
    }),
  ]);

  const idx = indexOrderflowWindowRecords(
    appendOrderflowBlockIntegritySeals(decodeOrderflowBuffer(rawBuf)),
  );

  assert.equal(classifyVictimOrderflowVisibility(idx, targetBlock, txAdmittedN1).status, "SEEN_ADMITTED");
  assert.equal(classifyVictimOrderflowVisibility(idx, targetBlock, txAdmittedN2MevSpan2).status, "SEEN_ADMITTED");
  assert.equal(
    classifyVictimOrderflowVisibility(idx, targetBlock, txAdmittedN2PubSpan1Expired).status,
    "SEEN_ADMITTED_SPAN_EXPIRED",
  );
  const dropVis = classifyVictimOrderflowVisibility(idx, targetBlock, txDroppedAdmission);
  assert.equal(dropVis.status, "SEEN_DROPPED_BY_ADMISSION");
  assert.equal(dropVis.dropReason, "unmatched_address");
  assert.equal(classifyVictimOrderflowVisibility(idx, targetBlock, txLateAfterHeadN).status, "SEEN_TOO_LATE");
  assert.equal(classifyVictimOrderflowVisibility(idx, targetBlock, txPrivateNeverSeen).status, "NOT_SEEN_IN_WINDOW");
  assert.equal(classifyVictimOrderflowVisibility(null, targetBlock, txAdmittedN1).status, "JOURNAL_UNAVAILABLE");

  // Whole-block observed victims selector MUST exclude both expired-span txs and already-consumed block N-1 txs!
  const unconsumed = selectUnconsumedObservedVictimsForBlock({
    windowIndex: idx,
    targetBlock,
    consumedTxHashes: new Set([txConsumedInN1]),
  });
  assert.deepEqual(
    unconsumed.map((u) => u.txHash),
    [txAdmittedN2MevSpan2, txAdmittedN1],
  );

  // Dual-column synthesis distinguishes private in-block dependency vs positive EV vs orderflow drop!
  const positiveRep: ReplayExecutionSummary = {
    replayRunDir: "/tmp/r1",
    outcome: "submitted",
    bestSimGrossWei: "50000000000000",
    bestSubmittedNetEvWei: "20000000000000",
    simPositiveCount: 1,
    canonicalWarmStateDir: null,
    error: null,
  };
  const zeroObs: DualColumnObservedReplaySummary = {
    executed: true,
    mode: "pure-observed-victim",
    outcome: "no_cycles",
    bestSimGrossWei: "0",
    bestSubmittedNetEvWei: "0",
    simPositiveCount: 0,
    replayRunDir: "/tmp/r2",
    error: null,
  };
  assert.equal(
    resolveDualColumnOrderflowVerdict({
      strategyKind: "BACKRUN",
      staticVerdict: "ALL_COVERED_TRIAGE_ONLY",
      visibilityStatus: "SEEN_ADMITTED",
      actualReplay: positiveRep,
      observedReplay: zeroObs,
    }),
    "OBSERVED_MISSING_IN_BLOCK_PREDECESSOR",
  );
  assert.equal(
    resolveDualColumnOrderflowVerdict({
      strategyKind: "BACKRUN",
      staticVerdict: "ALL_COVERED_TRIAGE_ONLY",
      visibilityStatus: "NOT_SEEN_IN_WINDOW",
      actualReplay: positiveRep,
      observedReplay: null,
    }),
    "ORDERFLOW_NOT_OBSERVED",
  );
  assert.equal(
    resolveDualColumnOrderflowVerdict({
      strategyKind: "BACKRUN",
      staticVerdict: "GAP_UNADAPTED_SELECTOR",
      visibilityStatus: "SEEN_ADMITTED",
      actualReplay: undefined,
      observedReplay: null,
    }),
    "OBSERVED_BLOCKED_BY_ROUTE_GAP",
  );
});
