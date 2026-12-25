import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildEffectiveMids,
  exportEffectiveMidReplayDelta,
  exportEffectiveMidReplayState,
} from "../blockscan-effective-mid.js";
import { LivePricingContinuationStore } from "../blockscan-live-continuation.js";
import {
  resolveDualColumnOrderflowVerdict,
} from "../live-dryrun-replay-cli.js";
import { summarizeStateStreamShadowClues } from "../orderflow/orderflow-evidence.js";
import {
  loadLiveRunVictimGroups,
  readStateStreamShadowCluesForRun,
  resolveLiveRunSelection,
} from "../live-run-victim-selector.js";
import {
  DEFAULT_BUILDER_STATE_STREAM_URL,
  DEFAULT_TITAN_EU_STATE_STREAM_URL,
} from "../orderflow/builder-state-stream-source.js";
import {
  appendOrderflowBlockIntegritySeals,
  classifyVictimOrderflowVisibility,
  decodeOrderflowBuffer,
  decodeOrderflowBufferWithStats,
  decodeOrderflowRecord,
  encodeOrderflowHeadFlags,
  encodeOrderflowRecord,
  indexOrderflowWindowRecords,
  ObservedOrderflowJournal,
  ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_CONNECTED,
  ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED,
  ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
  ORDERFLOW_HEAD_FLAG_STATE_STREAM_OTHER_CONNECTED,
  ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED,
  ORDERFLOW_RECORD_BYTES,
  ORDERFLOW_RECORD_VERSION,
  readOrderflowWindowFile,
} from "../orderflow/observed-orderflow-journal.js";
import type { TokenEdge } from "../planner/token-graph.js";
import {
  loadVerifiedTouchBindingsTableSync,
  resolveEdgeGroundTruthFromSubtrees,
  writeTouchBindingsTableAtomic,
} from "../parquet-edge-touch-bindings.js";
import { productionPoolLogScopes } from "../venues/production-pool-log-scopes.js";
import {
  buildVerifiedCallTargetIndex,
  createPinnedOwnerStateReader,
  DEFAULT_MAX_PROPAMM_PREWARM_SEEDS,
  selectBoundedPropAmmPrewarmSeeds,
} from "../runtime/backrun-victim-runtime.js";
import {
  DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
  startBuilderStateStreamTrigger,
} from "../runtime/builder-state-stream-trigger.js";
import { createNativeStateStreamRuntime } from "../simulator/rust-revm-state-bridge.js";
import { exportAndUnpackLiveSnapshot } from "../runtime/live-snapshot-client.js";
import { executionBoundaryViolations } from "./execution-boundary.js";

type TestSqlEdge = Parameters<typeof buildVerifiedCallTargetIndex>[0]["sqlEdges"][number];

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../../..");
const localExporterScript = join(repoRoot, "scripts", "export-live-readonly-snapshot.mjs");

const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();
const hash32 = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const addr20 = (n: number) => "0x" + n.toString(16).padStart(40, "0");
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const sourceAt = (n: number) => ({ number: n, hash: hash32(n), generation: n });

function mkTokenEdge(id: string, tokenIn: string, tokenOut: string): TokenEdge {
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

function mkSqlEdge(input: {
  readonly id: string;
  readonly poolAddress: string;
  readonly selector: string;
  readonly tokenIn?: string;
  readonly tokenOut?: string;
}): TestSqlEdge {
  return {
    candidateInstanceKey: input.id,
    selector: input.selector,
    signature: "swap(address,address,uint256,uint256,address,uint256)",
    poolAddress: input.poolAddress.toLowerCase(),
    poolId: null,
    poolNamespace: null,
    tokenIn: (input.tokenIn ?? WETH).toLowerCase(),
    tokenOut: (input.tokenOut ?? USDC).toLowerCase(),
    paramHints: {},
  } as unknown as TestSqlEdge;
}

test("Evidence journal 48B v1 records: state_stream_address_observed (kind=4), journal_gap_marker (kind=5), head flags 0x10/0x20/0x40, and bounded overflow gap marker", async () => {
  // 1. Binary layout & backward-compatible 48B v1 check.
  const flagsMask = encodeOrderflowHeadFlags({
    mevBlockerConnected: true,
    publicMempoolConnected: true,
    publicMempoolSpan2: false,
    mevBlockerSpan2: true,
    stateStreamBomboraConnected: true,
    stateStreamTitanEuConnected: true,
    stateStreamOtherConnected: false,
  });
  assert.equal(
    flagsMask,
    ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_CONNECTED |
      ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED |
      0x08 |
      ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED |
      ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED,
  );

  const goliathPool = "0x4367985a00000000000000000000000000000001";
  const ssBuf = encodeOrderflowRecord({
    kind: "state_stream_address_observed",
    stream: "bombora",
    role: "priced",
    headBlock: 26_640_000,
    targetBlock: 26_640_001,
    seenAtMs: 1_765_000_001_234,
    address: goliathPool,
  });
  assert.equal(ssBuf.length, ORDERFLOW_RECORD_BYTES);
  assert.equal(ssBuf[0], ORDERFLOW_RECORD_VERSION);
  assert.equal(ssBuf[1], 4);
  assert.equal(ssBuf.readUInt32BE(4), 26_640_000);
  const ssDecoded = decodeOrderflowRecord(ssBuf);
  assert.ok(ssDecoded && ssDecoded.kind === "state_stream_address_observed");
  assert.equal(ssDecoded.stream, "bombora");
  assert.equal(ssDecoded.role, "priced");
  assert.equal(ssDecoded.headBlock, 26_640_000);
  assert.equal(ssDecoded.targetBlock, 26_640_001);
  assert.equal(ssDecoded.address, goliathPool);

  const gapBuf = encodeOrderflowRecord({
    kind: "journal_gap_marker",
    gapReason: "buffer_overflow",
    headBlock: 26_640_000,
    seenAtMs: 1_765_000_001_500,
    droppedCount: 42,
  });
  assert.equal(gapBuf.length, ORDERFLOW_RECORD_BYTES);
  assert.equal(gapBuf[0], ORDERFLOW_RECORD_VERSION);
  assert.equal(gapBuf[1], 5);
  const gapDecoded = decodeOrderflowRecord(gapBuf);
  assert.ok(gapDecoded && gapDecoded.kind === "journal_gap_marker");
  assert.equal(gapDecoded.gapReason, "buffer_overflow");
  assert.equal(gapDecoded.droppedCount, 42);

  // 2. Duplicate head_observed for same block merges flags via bitwise OR & preserves earliest seenAtMs.
  const mergedIdx = indexOrderflowWindowRecords([
    {
      kind: "head_observed",
      headBlock: 100,
      seenAtMs: 1_700_000_000_000,
      hash: hash32(100),
      flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED,
      flags: {
        mevBlockerConnected: false,
        publicMempoolConnected: true,
        publicMempoolSpan2: false,
        mevBlockerSpan2: false,
      },
    },
    {
      kind: "head_observed",
      headBlock: 100,
      seenAtMs: 1_700_000_000_250,
      hash: hash32(100),
      flagsMask: ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_OTHER_CONNECTED,
      flags: {
        mevBlockerConnected: false,
        publicMempoolConnected: false,
        publicMempoolSpan2: false,
        mevBlockerSpan2: false,
        stateStreamTitanEuConnected: true,
        stateStreamOtherConnected: true,
      },
    },
  ]);
  const head100 = mergedIdx.headByBlock.get(100)!;
  assert.equal(head100.seenAtMs, 1_700_000_000_000);
  assert.equal(head100.flags.publicMempoolConnected, true);
  assert.equal(head100.flags.stateStreamTitanEuConnected, true);
  assert.equal(head100.flags.stateStreamOtherConnected, true);
  assert.equal(mergedIdx.hasStateStreamTelemetry, true);

  // 3. Bounded RAM overflow drops excess records without blowing memory and persists a gap marker.
  const root = await mkdtemp(join(tmpdir(), "orderflow-overflow-"));
  try {
    const journal = new ObservedOrderflowJournal({
      directory: join(root, "journal"),
      flushIntervalMs: 60_000,
      flushThresholdBytes: 1024 * 1024,
      maxPendingBytes: ORDERFLOW_RECORD_BYTES * 3, // room for only 3 records before overflow
    });
    journal.recordHeadObserved({
      headBlock: 500,
      blockHash: hash32(500),
      flags: {
        mevBlockerConnected: true,
        publicMempoolConnected: true,
        publicMempoolSpan2: false,
        mevBlockerSpan2: true,
        stateStreamBomboraConnected: true,
      },
      seenAtMs: 1_700_000_000_000,
    });
    for (let i = 1; i <= 7; i++) {
      journal.recordTxEvent(500, {
        kind: "tx_admitted",
        source: "public-mempool",
        txHash: hash32(0x100 + i),
        seenAtMs: 1_700_000_000_000 + i * 10,
      });
    }
    assert.equal(journal.droppedByOverflow, 5, "records 4..8 must be dropped by bounded pendingBytes cap");
    await journal.close();

    const segFile = join(root, "journal", "segment-448.bin");
    const recs = decodeOrderflowBuffer(readFileSync(segFile));
    const gap = recs.find((r) => r.kind === "journal_gap_marker");
    assert.ok(gap && gap.kind === "journal_gap_marker", "overflow must write a durable journal_gap_marker");
    assert.equal(gap.gapReason, "buffer_overflow");
    assert.equal(gap.droppedCount, 5);

    const idx = indexOrderflowWindowRecords(recs);
    const missingVis = classifyVictimOrderflowVisibility(idx, 501, hash32(0x107));
    assert.equal(
      missingVis.status,
      "EVIDENCE_INCOMPLETE",
      "missing tx in a block with journal_gap_marker must report EVIDENCE_INCOMPLETE, not NOT_SEEN_IN_WINDOW",
    );
    assert.equal(missingVis.evidenceIncomplete, true);
    assert.equal(
      resolveDualColumnOrderflowVerdict({
        strategyKind: "BACKRUN",
        staticVerdict: "ALL_COVERED_TRIAGE_ONLY",
        visibilityStatus: missingVis.status,
        actualReplay: undefined,
        observedReplay: null,
      }),
      "ORDERFLOW_EVIDENCE_INCOMPLETE",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("End-to-end Evidence round-trip: journal -> real exporter -> unpack -> 3-column attribution + victim selector isolation", async () => {
  const root = await mkdtemp(join(tmpdir(), "evidence-e2e-"));
  try {
    const liveRoot = join(root, "manual-live");
    const contDir = join(liveRoot, "price-continuation");
    const runsRoot = join(liveRoot, "runs");
    const runDir = join(runsRoot, "live-2026-12-16T10-00-00-000Z-e2e00001");
    const relDir = join(root, "releases", "rel-e2e");
    const runtimeInputDir = join(relDir, "runtime-input");
    const outDir = join(root, "unpacked");
    await mkdir(contDir, { recursive: true, mode: 0o700 });
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    await mkdir(runtimeInputDir, { recursive: true, mode: 0o700 });
    await symlink(relDir, join(liveRoot, "current-release"));

    const id = sha256("e2e-evidence-id");
    const edgesBytes = gzipSync(Buffer.from('{"id":"edge-1"}\n', "utf8"));
    const edgesSha = sha256(edgesBytes);
    await writeFile(join(runtimeInputDir, "candidate-instances.ndjson.gz"), edgesBytes, { mode: 0o600 });
    await writeFile(join(runtimeInputDir, "fixed-edge-manifest.json"), JSON.stringify({ rows: 1 }) + "\n", { mode: 0o600 });
    await writeFile(join(runtimeInputDir, "funding.json"), JSON.stringify({ assets: [] }) + "\n", { mode: 0o600 });
    await writeFile(
      join(runtimeInputDir, "sql-live-input.json"),
      JSON.stringify({ swaps: { fromBlock: 100, toBlock: 190, rows: 1, edgeSha256: edgesSha } }) + "\n",
      { mode: 0o600 },
    );

    const edges = [mkTokenEdge("a", WETH, addr20(1))];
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
    let prevEff = await mkEff(192);
    await store.write(
      {
        version: 1,
        identity: id,
        edgePricingDigests: new Map([["a", "dig-v1"]]),
        pricing: {
          version: 1,
          raw: mkPricing(192) as any,
          pricing: { ...mkPricing(192), effectiveMids: prevEff } as any,
          lineage: exportEffectiveMidReplayState(prevEff),
          disabledInstances: [],
        },
        startup: { version: 1, rows: [] },
        simRejects: { version: 1, routes: [], pools: [] },
        amounts: { version: 1, headers: [], samples: [] },
      },
      { readyDir: runtimeInputDir, readyFromBlock: 100, readyToBlock: 192 },
    );
    const emptyDelta = { reset: false, rows: [], routes: [], pools: [], headers: [], samples: [], removedHeaders: [], removedSamples: [] };
    for (const blk of [193, 194]) {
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

    // Write unified journal across a 64-block segment boundary (head 191 in segment-128.bin, head 192 & 193 in segment-192.bin)
    // containing head_observed (with 0x10|0x20), tx_admitted, and kind=4 state-stream addresses.
    const goliathAddr = "0x4367985a000000000000000000000000000000aa";
    const metricAddr = "0x30a88bf8000000000000000000000000000000bb";
    const withdrawnAddr = "0x99999999000000000000000000000000000000cc";
    const unseenPropAmmAddr = "0x77777777000000000000000000000000000000dd";
    const boundaryPoolAddr = "0x55555555000000000000000000000000000000ee";
    const mempoolTx = hash32(0xaaaa);
    const privatePropAmmTx = hash32(0xbbbb);

    const journalDir = join(liveRoot, "orderflow-journal");
    const journal = new ObservedOrderflowJournal({ directory: journalDir });
    const baseMs = 1_765_000_000_000;
    // Cross-segment boundary records: targetBlock=192 -> headBlock=191 (segment-128.bin),
    // targetBlock=193 -> headBlock=192 (segment-192.bin).
    journal.recordHeadObserved({
      headBlock: 191,
      blockHash: hash32(191),
      flags: {
        mevBlockerConnected: true,
        publicMempoolConnected: true,
        publicMempoolSpan2: false,
        mevBlockerSpan2: true,
        stateStreamBomboraConnected: true,
        stateStreamTitanEuConnected: true,
      },
      seenAtMs: baseMs - 24_000,
    });
    journal.recordStateStreamAddress({
      targetBlock: 192,
      stream: "bombora",
      role: "priced",
      address: boundaryPoolAddr,
      seenAtMs: baseMs - 23_700,
    });
    journal.recordHeadObserved({
      headBlock: 192,
      blockHash: hash32(192),
      flags: {
        mevBlockerConnected: true,
        publicMempoolConnected: true,
        publicMempoolSpan2: false,
        mevBlockerSpan2: true,
        stateStreamBomboraConnected: true,
        stateStreamTitanEuConnected: true,
      },
      seenAtMs: baseMs - 12_000,
    });
    journal.recordStateStreamAddress({
      targetBlock: 193,
      stream: "titan-eu",
      role: "stateDiff",
      address: boundaryPoolAddr,
      seenAtMs: baseMs - 11_700,
    });
    journal.recordHeadObserved({
      headBlock: 193,
      blockHash: hash32(193),
      flags: {
        mevBlockerConnected: true,
        publicMempoolConnected: true,
        publicMempoolSpan2: false,
        mevBlockerSpan2: true,
        stateStreamBomboraConnected: true,
        stateStreamTitanEuConnected: true,
      },
      seenAtMs: baseMs,
    });
    journal.recordTxEvent(193, {
      kind: "tx_admitted",
      source: "public-mempool",
      txHash: mempoolTx,
      seenAtMs: baseMs + 200,
    });
    journal.recordStateStreamAddress({
      targetBlock: 194,
      stream: "bombora",
      role: "priced",
      address: goliathAddr,
      seenAtMs: baseMs + 300,
    });
    journal.recordStateStreamAddress({
      targetBlock: 194,
      stream: "titan-eu",
      role: "stateDiff",
      address: metricAddr,
      seenAtMs: baseMs + 350,
    });
    journal.recordStateStreamAddress({
      targetBlock: 194,
      stream: "bombora",
      role: "withdrawn",
      address: withdrawnAddr,
      seenAtMs: baseMs + 400,
    });
    journal.recordHeadObserved({
      headBlock: 194,
      blockHash: hash32(194),
      flags: {
        mevBlockerConnected: true,
        publicMempoolConnected: true,
        publicMempoolSpan2: false,
        mevBlockerSpan2: true,
        stateStreamBomboraConnected: true,
        stateStreamTitanEuConnected: true,
      },
      seenAtMs: baseMs + 12_000,
    });
    await journal.close();

    // Run REAL untouched scripts/export-live-readonly-snapshot.mjs across 64-block segment boundary (191 -> 192 -> 193 -> 194)!
    assert.equal(existsSync(join(journalDir, "segment-128.bin")), true, "head 191 must land in segment-128.bin");
    assert.equal(existsSync(join(journalDir, "segment-192.bin")), true, "heads 192..194 must land in segment-192.bin");
    const unpacked = await exportAndUnpackLiveSnapshot({
      pointerFile: "current.bin",
      anchorBlock: 193,
      includeReady: false,
      targetDir: outDir,
      orderflowTargetBlocks: [192, 193, 194],
      exporterOptions: { exporterPath: localExporterScript, liveRoot, useSudo: false },
    });
    assert.equal(unpacked.manifest.hasOrderflow, true);
    assert.equal(
      unpacked.manifest.orderflowRecordCount,
      18,
      "4 heads + 4 block_window_sealed + 4 block_window_integrity + 1 tx + 5 kind=4 state-stream records across segment-128 & segment-192 must pass exporter verbatim",
    );
    const winRecs = readOrderflowWindowFile(unpacked.orderflowWindowPath!);
    assert.equal(
      winRecs.filter((r) => r.kind !== "block_window_sealed" && r.kind !== "block_window_integrity").length,
      10,
    );
    assert.equal(winRecs.filter((r) => r.kind === "block_window_sealed").length, 4);
    assert.equal(winRecs.filter((r) => r.kind === "block_window_integrity").length, 4);
    const winIdx = indexOrderflowWindowRecords(winRecs);

    // 0. Cross-segment boundary verification: targetBlock 192 (segment-128) & 193 (segment-192) both classify SEEN_STATE_STREAM!
    const segBoundary192 = classifyVictimOrderflowVisibility(winIdx, 192, privatePropAmmTx, {
      candidateAddresses: [boundaryPoolAddr],
      isPropAmmCandidate: true,
    });
    assert.equal(segBoundary192.status, "SEEN_STATE_STREAM");
    assert.equal(segBoundary192.stateStreamMatch?.stream, "bombora");
    assert.equal(segBoundary192.stateStreamWithdrawnOnly, false);

    const segBoundary193 = classifyVictimOrderflowVisibility(winIdx, 193, privatePropAmmTx, {
      candidateAddresses: [boundaryPoolAddr],
      isPropAmmCandidate: true,
    });
    assert.equal(segBoundary193.status, "SEEN_STATE_STREAM");
    assert.equal(segBoundary193.stateStreamMatch?.stream, "titan-eu");
    assert.equal(segBoundary193.stateStreamWithdrawnOnly, false);

    // 1. Ordinary mempool tx -> SEEN_ADMITTED.
    assert.equal(classifyVictimOrderflowVisibility(winIdx, 194, mempoolTx).status, "SEEN_ADMITTED");

    // 2. Private PropAMM tx touching Goliath (Bombora priced) -> SEEN_STATE_STREAM, never NOT_SEEN_IN_WINDOW!
    const goliathVis = classifyVictimOrderflowVisibility(winIdx, 194, privatePropAmmTx, {
      candidateAddresses: [goliathAddr],
      isPropAmmCandidate: true,
    });
    assert.equal(goliathVis.status, "SEEN_STATE_STREAM");
    assert.equal(goliathVis.stateStreamWithdrawnOnly, false);
    assert.equal(goliathVis.stateStreamMatch?.stream, "bombora");
    assert.equal(goliathVis.stateStreamMatch?.role, "priced");
    assert.equal(goliathVis.stateStreamMatch?.address, goliathAddr);
    assert.equal(
      resolveDualColumnOrderflowVerdict({
        strategyKind: "BACKRUN",
        staticVerdict: "ALL_COVERED_TRIAGE_ONLY",
        visibilityStatus: goliathVis.status,
        actualReplay: undefined,
        observedReplay: null,
      }),
      "OBSERVED_VIA_STATE_STREAM",
    );
    assert.equal(
      resolveDualColumnOrderflowVerdict({
        strategyKind: "BACKRUN",
        staticVerdict: "GAP_UNDISCOVERED_EDGE",
        visibilityStatus: goliathVis.status,
        actualReplay: undefined,
        observedReplay: null,
      }),
      "OBSERVED_BLOCKED_BY_ROUTE_GAP",
    );

    // 3. Private PropAMM tx touching Metric (Titan-EU stateDiff) -> SEEN_STATE_STREAM!
    const metricVis = classifyVictimOrderflowVisibility(winIdx, 194, privatePropAmmTx, {
      candidateAddresses: [metricAddr],
      isPropAmmCandidate: true,
    });
    assert.equal(metricVis.status, "SEEN_STATE_STREAM");
    assert.equal(metricVis.stateStreamMatch?.stream, "titan-eu");
    assert.equal(metricVis.stateStreamMatch?.role, "stateDiff");

    // 4. Withdrawn-only vs completely unseen PropAMM address while state-stream was connected:
    // withdrawn-only surfaces explicit STATE_STREAM_WITHDRAWN_ONLY (not executable, not never-seen),
    // while completely unseen reports STATE_STREAM_ADDRESS_NOT_SEEN with stateStreamWithdrawnOnly=false.
    const withdrawnVis = classifyVictimOrderflowVisibility(winIdx, 194, privatePropAmmTx, {
      candidateAddresses: [withdrawnAddr, unseenPropAmmAddr],
      isPropAmmCandidate: true,
    });
    assert.equal(withdrawnVis.status, "STATE_STREAM_WITHDRAWN_ONLY");
    assert.equal(withdrawnVis.stateStreamStatus, "STATE_STREAM_WITHDRAWN_ONLY");
    assert.equal(withdrawnVis.stateStreamWithdrawnOnly, true, "withdrawn-only address must set stateStreamWithdrawnOnly=true");
    assert.equal(
      resolveDualColumnOrderflowVerdict({
        strategyKind: "BACKRUN",
        staticVerdict: "ALL_COVERED_TRIAGE_ONLY",
        visibilityStatus: withdrawnVis.status,
        actualReplay: undefined,
        observedReplay: null,
      }),
      "STATE_STREAM_WITHDRAWN_ONLY",
    );

    const unseenOnlyVis = classifyVictimOrderflowVisibility(winIdx, 194, privatePropAmmTx, {
      candidateAddresses: [unseenPropAmmAddr],
      isPropAmmCandidate: true,
    });
    assert.equal(unseenOnlyVis.status, "STATE_STREAM_ADDRESS_NOT_SEEN");
    assert.equal(unseenOnlyVis.stateStreamStatus, "STATE_STREAM_ADDRESS_NOT_SEEN");
    assert.equal(unseenOnlyVis.stateStreamWithdrawnOnly, false, "never-seen address must keep stateStreamWithdrawnOnly=false");
    assert.equal(
      resolveDualColumnOrderflowVerdict({
        strategyKind: "BACKRUN",
        staticVerdict: "ALL_COVERED_TRIAGE_ONLY",
        visibilityStatus: unseenOnlyVis.status,
        actualReplay: undefined,
        observedReplay: null,
      }),
      "STATE_STREAM_ADDRESS_NOT_SEEN",
    );

    // 5. Legacy run (closed window with head 193 & head 194, without kind=4 or 0x10/0x20 flags) ->
    // telemetryAvailable=false, tx column NOT_SEEN_IN_WINDOW, state-stream column TELEMETRY_UNAVAILABLE!
    const legacyIdx = indexOrderflowWindowRecords(
      appendOrderflowBlockIntegritySeals([
        {
          kind: "head_observed",
          headBlock: 193,
          seenAtMs: baseMs,
          hash: hash32(193),
          flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED,
          flags: {
            mevBlockerConnected: false,
            publicMempoolConnected: true,
            publicMempoolSpan2: false,
            mevBlockerSpan2: false,
          },
        },
        {
          kind: "head_observed",
          headBlock: 194,
          seenAtMs: baseMs + 12_000,
          hash: hash32(194),
          flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED,
          flags: {
            mevBlockerConnected: false,
            publicMempoolConnected: true,
            publicMempoolSpan2: false,
            mevBlockerSpan2: false,
          },
        },
      ]),
    );
    const legacyVis = classifyVictimOrderflowVisibility(legacyIdx, 194, privatePropAmmTx, {
      candidateAddresses: [goliathAddr],
      isPropAmmCandidate: true,
    });
    assert.equal(legacyVis.status, "NOT_SEEN_IN_WINDOW");
    assert.equal(legacyVis.txVisibilityStatus, "NOT_SEEN_IN_WINDOW");
    assert.equal(legacyVis.stateStreamStatus, "STATE_STREAM_TELEMETRY_UNAVAILABLE");
    assert.equal(legacyVis.stateStreamTelemetryAvailable, false);

    // 6. Victim selector isolation: kind=4 addresses and state-stream-shadow.jsonl signal IDs NEVER enter victim txHash groups!
    writeFileSync(
      join(runDir, "permit.json"),
      JSON.stringify({ status: "stopped", mode: "backrun", firstTargetBlock: 194, lastTargetBlock: 194, startedAtMs: baseMs - 10_000 }),
    );
    writeFileSync(join(runDir, "window.json"), JSON.stringify({ activated: true, from: 193, to: 194 }));
    writeFileSync(
      join(runDir, "state-stream-shadow.jsonl"),
      JSON.stringify({
        targetBlock: 194,
        signalId: "state-stream:bombora:seq-99",
        streamName: "bombora",
        mode: "dry-run-state-stream",
        grossProfitWeth: "500000000000000",
        netProfitWei: "100000000000000",
        coinbaseBidWei: "350000000000000",
        edgeIds: ["edge-goliath-1"],
        tsMs: baseMs + 320,
      }) + "\n",
    );

    const loaded = loadLiveRunVictimGroups({
      spec: "latest",
      victimMode: "seen",
      runsRoot,
      orderflowJournalDir: journalDir,
    });
    assert.deepEqual(
      loaded.groups.map((g) => g.victimTxHash),
      [mempoolTx],
      "seen victim groups must contain ONLY real 32-byte tx hashes, never kind=4 addresses or state-stream snapshot signalIds",
    );
    assert.equal(
      loaded.stats.seenStateStreamAddressesInWindow,
      4,
      "window [193..194] must include 1 kind=4 record for target 193 + 3 for target 194 (excluding target 192)",
    );

    const runInfo = resolveLiveRunSelection({ spec: "latest", runsRoot });
    const ssClues = readStateStreamShadowCluesForRun(runInfo);
    assert.equal(ssClues.length, 1);
    assert.equal(ssClues[0]!.signalId, "state-stream:bombora:seq-99");
    assert.equal(ssClues[0]!.streamName, "bombora");
    const ssSummary = summarizeStateStreamShadowClues(ssClues);
    assert.equal(ssSummary.length, 1);
    assert.equal(ssSummary[0]!.targetBlock, 194);
    assert.deepEqual(ssSummary[0]!.streamNames, ["bombora"]);
    assert.equal(ssSummary[0]!.clueCount, 1);
    assert.equal(ssSummary[0]!.bestBidWei, "350000000000000");

    await chmod(unpacked.continuationDir, 0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("startBuilderStateStreamTrigger writes per-block deduplicated kind=4 records & live head_observed flags into shared ObservedOrderflowJournal", async () => {
  const root = await mkdtemp(join(tmpdir(), "ss-trigger-journal-"));
  const journalDir = join(root, "orderflow-journal");
  const journal = new ObservedOrderflowJournal({ directory: journalDir });
  const head1 = {
    number: 26_640_100,
    hash: hash32(26_640_100),
    parentHash: hash32(26_640_099),
    baseFeePerGas: 1_000_000_000n,
    gasLimit: 30_000_000n,
    gasUsed: 15_000_000n,
    timestamp: 1_765_000_000,
  };
  let curHead = head1;
  const pricingListeners = new Set<(snap: any) => void>();
  const headListeners = new Set<(h: any) => void>();

  const fakeRuntime = {
    onPricingPublished(fn: (snap: any) => void) {
      pricingListeners.add(fn);
      return () => pricingListeners.delete(fn);
    },
  };
  let observedAddressesCb: ((records: readonly any[]) => void) | undefined;
  let attachedNative: ReturnType<typeof createNativeStateStreamRuntime> | undefined;
  const fakeVictimRuntime = {
    ready: async () => curHead,
    currentHead: () => curHead,
    onHeadResolved(fn: (h: any) => void) {
      headListeners.add(fn);
      return () => headListeners.delete(fn);
    },
    attachStateStreamRuntime(
      handle: ReturnType<typeof createNativeStateStreamRuntime>,
      opts?: { readonly onObservedAddresses?: (records: readonly any[]) => void },
    ) {
      attachedNative = handle;
      observedAddressesCb = opts?.onObservedAddresses;
      return () => {
        attachedNative = undefined;
        observedAddressesCb = undefined;
      };
    },
    invalidateStateStreamHead(req: {
      readonly newHeadNumber: number;
      readonly newHeadHash: string;
      readonly newHeadTimestampSec: number;
      readonly nowMs: number;
    }) {
      if (!attachedNative) return null;
      const res = attachedNative.invalidateExecutionContext(req);
      if (res.observedAddresses.length > 0) {
        observedAddressesCb?.(res.observedAddresses);
      }
      return res;
    },
    graph: { currentSourceBlock: head1.number, quotedEdgeCount: 0, getEdge: () => undefined },
    timeline: () => null,
    resolveStateStreamEdges: () => ({
      skippedBlockMismatch: false,
      pricedEdgeIds: [],
      stateDiffEdgeIds: [],
    }),
    shutdown: async () => {},
  };
  const ownerAddr = addr20(0x5555);
  const execAddr = addr20(0x6666);
  const sharedOwnerReader = createPinnedOwnerStateReader({
    provider: { send: async () => "0x1" },
    ownerAddress: ownerAddr,
    getCurrentHead: () => curHead,
  });

  const nativeRuntime = createNativeStateStreamRuntime({
    runId: "evidence-ss-trigger",
    chainId: 1,
    enableNetwork: false,
    streams: [
      {
        streamName: "bombora",
        wsUrl: DEFAULT_BUILDER_STATE_STREAM_URL,
        wsHeaders: {},
        feeRecipientSpec: { kind: "default_coinbase" },
        venueTtlMs: 1_500,
        strictWireProtocol: true,
      },
      {
        streamName: "titan-eu",
        wsUrl: DEFAULT_TITAN_EU_STATE_STREAM_URL,
        wsHeaders: {},
        feeRecipientSpec: { kind: "default_coinbase" },
        venueTtlMs: 1_500,
        strictWireProtocol: true,
      },
    ],
    multiCyclePackingEnabled: true,
    coarseGridWeth: [...DEFAULT_STATE_STREAM_COARSE_GRID_WETH],
    requireTrustedMetadataForWave: true,
    slotCutoffGraceMs: 3_500,
    evalTimeoutMs: 280,
    minNetProfitWei: "1000000000000",
    authorizedRunDir: root,
    maxProbeEdges: 400,
    fineTopK: 28,
    watchdogTimeoutMs: 0,
    emitLiveCandidateLogs: false,
    reconnectBaseMs: 500,
    reconnectMaxMs: 5_000,
    handshakeTimeoutMs: 5_000,
    ttlSweepIntervalMs: 500,
    protectedAddresses: [ownerAddr, execAddr],
  });
  const capturedLogs: string[] = [];
  const origConsoleLog = console.log;
  let handle: Awaited<ReturnType<typeof startBuilderStateStreamTrigger>>;
  console.log = (...args: unknown[]) => {
    capturedLogs.push(args.map((a) => String(a)).join(" "));
    origConsoleLog(...args);
  };
  try {
    const baseNowMs = Date.now();
    nativeRuntime.notifyStreamConnectivity("bombora", true, "ws_open", baseNowMs);
    nativeRuntime.notifyStreamConnectivity("titan-eu", true, "ws_open", baseNowMs);
    handle = await startBuilderStateStreamTrigger({
      runtime: fakeRuntime as never,
      provider: {} as never,
      rpcUrl: "http://127.0.0.1:8545",
      executorAddress: execAddr,
      ownerAddress: ownerAddr,
      dryRun: true,
      skipStartupSync: true,
      env: {
        SEARCHER_STATE_STREAM_SHADOW_LOG: join(root, "state-stream-shadow.jsonl"),
        SEARCHER_BUILDER_STATE_STREAM_URLS: `${DEFAULT_BUILDER_STATE_STREAM_URL},${DEFAULT_TITAN_EU_STATE_STREAM_URL}`,
      },
      sharedVictimRuntime: fakeVictimRuntime as never,
      sharedOwnerStateReader: sharedOwnerReader,
      sharedOrderflowJournal: journal,
      recordHeadInOrderflowJournal: true,
      nativeStateStreamRuntime: nativeRuntime,
    });
  } finally {
    console.log = origConsoleLog;
  }

  try {
    const baseNowMs = Date.now();
    nativeRuntime.commitBlockState({
      chainId: 1,
      headNumber: head1.number,
      headHash: head1.hash,
      parentHash: head1.parentHash,
      headTimestampSec: head1.timestamp,
      baseFeePerGasWei: head1.baseFeePerGas.toString(),
      nextBaseFeeWei: head1.baseFeePerGas.toString(),
      gasLimit: Number(head1.gasLimit),
      gasUsed: Number(head1.gasUsed),
      targetBlock: head1.number + 1,
      graphGeneration: 1,
      wethAddress: WETH,
      executorAddress: execAddr,
      ownerAddress: ownerAddr,
      executionAdapterTag: "botvm-v5",
      propAmmR2Probes: [],
      propAmmPricedEdgesByAddress: {},
      propAmmStateDiffEdgesByAddress: {},
      activeLegVersions: {},
      tokenToWethRatios: {},
      refreshedQuotes: [],
      blockTouchedStateKeys: [],
    });
    await new Promise((r) => setTimeout(r, 20));
    const { createBootMilestoneTracker } = await import("../../../../scripts/verify-manual-live-release.mjs");
    const ssTracker = createBootMilestoneTracker({
      strategy: "state-stream",
      freshPrices: false,
      hadExistingCurrentBin: false,
      expectedTriggerMode: "builder-state-stream",
      requireListenersVerified: false,
    });
    const fakePub = {
      observe() {},
      active: true,
      indexed: true,
      intake: true,
      dispositions: true,
      coverage: true,
      ready: true,
      restored: true,
    };
    ssTracker.observeLine("[searcher/live] routing graph: 100 edges", fakePub);
    ssTracker.observeLine(`[searcher/source-header] {"number":${curHead.number}}`, fakePub);
    for (const line of capturedLogs) {
      ssTracker.observeLine(line, fakePub);
    }
    assert.equal(ssTracker.isReadyToComplete(fakePub), true, "P0-2: real standalone state-stream logs must satisfy Gate 3 readiness");
    assert.deepEqual(ssTracker.evaluateFinal(fakePub).failures, [], "P0-2: real standalone state-stream logs must pass Gate 3");
    const ssFlags = handle.getStateStreamConnectionFlags?.();
    assert.equal(ssFlags?.bomboraConnected, true);
    assert.equal(ssFlags?.titanEuConnected, true);

    // Emit pricing published -> head_observed should carry 0x10 | 0x20!
    for (const fn of pricingListeners) {
      fn({ sourceBlock: curHead.number, sourceBlockHash: curHead.hash, effectiveMids: { complete: true } });
    }

    const poolFermi = "0xca89d04b00000000000000000000000000000011";
    const oracleFermi = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
    const baseNs = BigInt(baseNowMs) * 1_000_000n;

    // Push 5 frames for the SAME targetBlock with changing slot values (simulating 100ms ticks):
    // journal MUST deduplicate to exactly 1 `priced` + 1 `stateDiff` record for that block!
    for (let i = 0; i < 5; i++) {
      nativeRuntime.ingestFramePayload(
        "bombora",
        JSON.stringify({
          venues: [
            {
              maker: "Fermi",
              quoteAddress: poolFermi,
              blockNumber: curHead.number + 1,
              slot: 1000,
              timestamp: (baseNs + BigInt(i) * 100_000_000n).toString(),
              pricedAddresses: [poolFermi],
              assetPairs: [{ token_1: ADDR.WETH, token_2: ADDR.USDC }],
              pairSequences: [100 + i],
              stateOverride: {
                [oracleFermi]: { stateDiff: { ["0x" + "01".repeat(32)]: "0x" + (i + 1).toString(16).padStart(64, "0") } },
              },
            },
          ],
        }),
        baseNowMs + i * 100,
      );
    }

    // Advance to next block -> P0-01 synchronous drain flushes block + 1 and resets dedup for block + 2!
    curHead = { ...head1, number: head1.number + 1, hash: hash32(head1.number + 1) };
    fakeVictimRuntime.invalidateStateStreamHead({
      newHeadNumber: curHead.number,
      newHeadHash: curHead.hash,
      newHeadTimestampSec: curHead.timestamp + 12,
      nowMs: baseNowMs + 12_000,
    });
    nativeRuntime.commitBlockState({
      chainId: 1,
      headNumber: curHead.number,
      headHash: curHead.hash,
      parentHash: head1.hash,
      headTimestampSec: curHead.timestamp + 12,
      baseFeePerGasWei: curHead.baseFeePerGas.toString(),
      nextBaseFeeWei: curHead.baseFeePerGas.toString(),
      gasLimit: Number(curHead.gasLimit),
      gasUsed: Number(curHead.gasUsed),
      targetBlock: curHead.number + 1,
      graphGeneration: 2,
      wethAddress: WETH,
      executorAddress: execAddr,
      ownerAddress: ownerAddr,
      executionAdapterTag: "botvm-v5",
      propAmmR2Probes: [],
      propAmmPricedEdgesByAddress: {},
      propAmmStateDiffEdgesByAddress: {},
      activeLegVersions: {},
      tokenToWethRatios: {},
      refreshedQuotes: [],
      blockTouchedStateKeys: [],
    });
    nativeRuntime.ingestFramePayload(
      "bombora",
      JSON.stringify({
        venues: [
          {
            maker: "Fermi",
            quoteAddress: poolFermi,
            blockNumber: curHead.number + 1,
            slot: 2000,
            timestamp: (baseNs + 12_000_000_000n).toString(),
            pricedAddresses: [poolFermi],
            assetPairs: [{ token_1: ADDR.WETH, token_2: ADDR.USDC }],
            pairSequences: [200],
            stateOverride: {
              [oracleFermi]: { stateDiff: { ["0x" + "01".repeat(32)]: "0x" + "aa".repeat(32) } },
            },
          },
        ],
      }),
      baseNowMs + 12_050,
    );

    // Advance head to head1.number + 2 and simulate WS disconnect (emits withdrawn snapshot with targetBlock === null):
    // trigger MUST NOT guess targetBlock = head + 1 (head1.number + 3) when snapshot targetBlock is null!
    curHead = { ...head1, number: head1.number + 2, hash: hash32(head1.number + 2) };
    fakeVictimRuntime.invalidateStateStreamHead({
      newHeadNumber: curHead.number,
      newHeadHash: curHead.hash,
      newHeadTimestampSec: curHead.timestamp + 24,
      nowMs: baseNowMs + 24_000,
    });
    nativeRuntime.notifyStreamConnectivity("bombora", false, "ws_close", baseNowMs + 24_050);

    await handle.stop();
    await journal.close();

    const segFile = join(journalDir, `segment-${Math.floor(head1.number / 64) * 64}.bin`);
    assert.equal(existsSync(segFile), true);
    const recs = decodeOrderflowBuffer(readFileSync(segFile));
    const idx = indexOrderflowWindowRecords(recs);

    const hRec = idx.headByBlock.get(head1.number);
    assert.ok(hRec);
    assert.equal(hRec.flags.stateStreamBomboraConnected, true);
    assert.equal(hRec.flags.stateStreamTitanEuConnected, true);

    const obsBlk1 = idx.stateStreamByTargetBlock.get(head1.number + 1) ?? [];
    assert.equal(obsBlk1.length, 2, "5 duplicate ticks in same block must dedup to 1 priced + 1 stateDiff record");
    assert.deepEqual(
      obsBlk1.map((o) => `${o.stream}:${o.role}:${o.address}`).sort(),
      [`bombora:priced:${poolFermi}`, `bombora:stateDiff:${oracleFermi}`],
    );

    const obsBlk2 = idx.stateStreamByTargetBlock.get(head1.number + 2) ?? [];
    assert.equal(obsBlk2.length, 2, "next block must reset dedup set and record fresh observations");

    assert.equal(
      idx.stateStreamByTargetBlock.get(head1.number + 3),
      undefined,
      "snapshot with targetBlock === null (e.g. disconnect withdrawal) must never fabricate guessed head+1 kind=4 records",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Strict new-table oracle call-target index admits verified oracle targets, rejects same-edge unverified neighbors, and decouples prewarm budget", () => {
  const oracleDa7 = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
  const oracleDa7Sibling = "0xda7afeed01000000000000000000000000008c5f";
  const oracle10e = "0x10e1a2b624e14ac59426199e520320313a98b0be";
  const sameEdgeUnverifiedHelper = "0x9c41663bb8d6800c8050e2fbf98e86ad01c973e3";
  const curve3Pool = "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7";
  const precompile = "0x0000000000000000000000000000000000000001";

  const sqlEdges: TestSqlEdge[] = [
    // Real oracleTouch PropAMM family (0x9908fc8b)
    mkSqlEdge({ id: "propamm-goliath-1", poolAddress: addr20(0x4367), selector: "0x9908fc8b" }),
    mkSqlEdge({ id: "propamm-goliath-2", poolAddress: addr20(0x4368), selector: "0x9908fc8b" }),
    mkSqlEdge({ id: "propamm-quarantined", poolAddress: addr20(0x4369), selector: "0x9908fc8b" }),
    // Ordinary non-oracle AMM family (UniV3 0x128acb08)
    mkSqlEdge({ id: "univ3-regular-1", poolAddress: addr20(0x128a), selector: "0x128acb08" }),
  ];

  // Add 350 synthetic oracleTouch edges to verify trigger index vs prewarm budget decoupling!
  const extraTouches = new Map<string, Array<{ poolAddress: string; poolId: string | null; activity: { on: string[]; assets: string[] } }>>();
  extraTouches.set("propamm-goliath-1", [
    // Verified per-(edge, address) oracle tags from new touch-bindings table
    { poolAddress: oracleDa7, poolId: null, activity: { on: ["call-target", "oracle", "log-emitter"], assets: [] } },
    { poolAddress: oracle10e, poolId: null, activity: { on: ["call-target", "oracle", "log-emitter", "asset-transfer-endpoint"], assets: [] } },
    // Same-edge unverified neighbor without "oracle" MUST be strictly excluded (no legacy isOracleEdge widening!)
    { poolAddress: sameEdgeUnverifiedHelper, poolId: null, activity: { on: ["call-target", "log-emitter"], assets: [] } },
    { poolAddress: WETH, poolId: null, activity: { on: ["call-target", "oracle"], assets: [] } },
    { poolAddress: precompile, poolId: null, activity: { on: ["call-target", "oracle"], assets: [] } },
  ]);
  extraTouches.set("propamm-goliath-2", [
    { poolAddress: oracleDa7Sibling, poolId: null, activity: { on: ["call-target", "oracle", "log-emitter"], assets: [] } },
  ]);
  extraTouches.set("propamm-quarantined", [
    { poolAddress: oracleDa7, poolId: null, activity: { on: ["call-target", "oracle", "log-emitter"], assets: [] } },
  ]);
  // Regular AMM with ["call-target", "log-emitter"] on Curve 3Pool MUST NOT enter verifiedCallTargetIndex!
  extraTouches.set("univ3-regular-1", [
    { poolAddress: curve3Pool, poolId: null, activity: { on: ["call-target", "log-emitter"], assets: [] } },
  ]);

  for (let i = 0; i < 350; i++) {
    const id = `propamm-bulk-${i}`;
    sqlEdges.push(mkSqlEdge({ id, poolAddress: addr20(0x20000 + i), selector: "0x9908fc8b" }));
    extraTouches.set(id, [
      { poolAddress: oracleDa7, poolId: null, activity: { on: ["call-target", "oracle", "log-emitter"], assets: [] } },
    ]);
  }

  const producer = {
    sqlEdges,
    touchBindings: {
      sqlExtraPoolTouches: extraTouches,
      quarantinedEdgeKeys: new Set(["propamm-quarantined"]),
    },
  } as never;

  const index = buildVerifiedCallTargetIndex(producer);

  // Positive: verified "oracle"-tagged 0xda7afeed & 0x10e1a2b6 admitted!
  assert.ok(index.get(oracleDa7)?.includes("propamm-goliath-1"), "0xda7afeed must wake propamm-goliath-1");
  assert.equal(index.get(oracleDa7)?.length, 351, "0xda7afeed must cover propamm-goliath-1 + 350 bulk oracle edges (excluding quarantined)");
  assert.deepEqual(index.get(oracle10e), ["propamm-goliath-1"], "0x10e1a2b6 must wake propamm-goliath-1");

  // Strict per-(edge, address) admission: same-edge unverified helper without "oracle" is strictly EXCLUDED!
  assert.equal(
    index.has(sameEdgeUnverifiedHelper),
    false,
    "unverified same-edge neighbor without 'oracle' must NEVER enter verifiedCallTargetIndex",
  );

  // Strict address isolation: sibling prefix 0xda7afeed01... only wakes goliath-2, never goliath-1!
  assert.deepEqual(index.get(oracleDa7Sibling), ["propamm-goliath-2"]);

  // Negative: Curve 3Pool (non-oracle AMM), WETH, precompile, and quarantined edge are strictly excluded!
  assert.equal(index.has(curve3Pool), false, "non-oracle AMM call-target must NEVER enter verifiedCallTargetIndex");
  assert.equal(index.has(WETH), false, "WETH must never enter verifiedCallTargetIndex");
  assert.equal(index.has(precompile), false, "precompile must never enter verifiedCallTargetIndex");
  assert.equal(index.get(oracleDa7)?.includes("propamm-quarantined"), false, "quarantined edge must stay excluded");

  // Prewarm decoupling: full trigger index has 352+ unique edges while prewarm seeds stay strictly bounded!
  const allIndexedEdges = new Set<string>();
  for (const ids of index.values()) {
    for (const id of ids) allIndexedEdges.add(id);
  }
  assert.ok(allIndexedEdges.size >= 352);

  const defaultSeeds = selectBoundedPropAmmPrewarmSeeds(producer, index);
  assert.equal(defaultSeeds.size, DEFAULT_MAX_PROPAMM_PREWARM_SEEDS);
  assert.ok(defaultSeeds.has("propamm-goliath-1"));

  const tightSeeds = selectBoundedPropAmmPrewarmSeeds(producer, index, 32);
  assert.equal(tightSeeds.size, 32, "prewarm seeds must obey explicit cap independent of trigger index size");
});

test("Batch C T1+T2 exporter round-trip: logged verified oracle targets preserve 'oracle' tag while same-edge unverified neighbors stay excluded", async () => {
  const goliathPool = "0x4367985a63063fc970b009c6e599e9225181f551";
  const oracleStatic = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
  const oracleCall = "0x10e1a2b624e14ac59426199e520320313a98b0be";
  const unverifiedNeighbor = "0x9c41663bb8d6800c8050e2fbf98e86ad01c973e3";
  const sampleBizTopic = "0x1111111111111111111111111111111111111111111111111111111111111111";

  const edge = mkSqlEdge({
    id: "propamm-logged-oracle-roundtrip",
    poolAddress: goliathPool,
    selector: "0x9908fc8b",
    tokenIn: WETH,
    tokenOut: USDC,
  });

  const derived = resolveEdgeGroundTruthFromSubtrees({
    edge,
    subtrees: [
      {
        txHash: hash32(0xbac0),
        blockNumber: 26_641_000,
        rootPath: "0",
        settledTokens: [WETH, USDC],
        subtreeLogs: [],
        externalCalls: [
          { kind: "staticcall", sender: goliathPool, target: oracleStatic, sel: "0xfeaf968c", input: "0xfeaf968c" },
          { kind: "call", sender: goliathPool, target: oracleCall, sel: "0x12345678", input: "0x12345678" },
          { kind: "staticcall", sender: goliathPool, target: unverifiedNeighbor, sel: "0xabcdef01", input: "0xabcdef01" },
        ],
      },
    ],
    externalContractFacts: new Map([
      [
        oracleStatic,
        {
          address: oracleStatic,
          logCount: 120,
          nonErc20LogCount: 120,
          distinctTransferTokens: 0,
          sampleLog: { address: oracleStatic, topics: [sampleBizTopic], data: "0x" },
        },
      ],
      [
        oracleCall,
        {
          address: oracleCall,
          logCount: 64,
          nonErc20LogCount: 64,
          distinctTransferTokens: 4,
          sampleLog: { address: oracleCall, topics: [sampleBizTopic], data: "0x" },
        },
      ],
      [
        unverifiedNeighbor,
        {
          address: unverifiedNeighbor,
          logCount: 50,
          nonErc20LogCount: 50,
          distinctTransferTokens: 2,
          sampleLog: { address: unverifiedNeighbor, topics: [sampleBizTopic], data: "0x" },
        },
      ],
    ]),
    leafWriteFacts: new Map(),
    poolLogScopes: productionPoolLogScopes(),
    scopedSingletonAddresses: new Set(),
    assetScopedAddresses: new Set(),
    // Only oracleStatic, oracleCall (and mistakenly WETH, which must be rejected as settlement asset!)
    verifiedOracleTouchTargets: new Set([oracleStatic, oracleCall, WETH]),
  });

  const byAddr = new Map(derived.touches.map((t) => [t.poolAddress.toLowerCase(), t]));
  assert.deepEqual(
    byAddr.get(oracleStatic)?.activity?.on,
    ["call-target", "oracle", "log-emitter"],
    "logged staticcall verified oracle target must preserve 'oracle' tag",
  );
  assert.deepEqual(
    byAddr.get(oracleCall)?.activity?.on,
    ["call-target", "oracle", "log-emitter", "asset-transfer-endpoint"],
    "logged call verified oracle target must preserve 'oracle' tag alongside call-target/log-emitter/asset-transfer-endpoint",
  );
  assert.deepEqual(
    byAddr.get(unverifiedNeighbor)?.activity?.on,
    ["call-target", "log-emitter"],
    "same-edge unverified neighbor must NOT receive 'oracle' tag",
  );
  assert.equal(byAddr.has(WETH), false, "settlement asset must never be emitted as oracle touch");

  // Full atomic table write -> load -> buildVerifiedCallTargetIndex round-trip!
  const tmpDir = await mkdtemp(join(tmpdir(), "batch-c-oracle-table-"));
  try {
    const filePath = join(tmpDir, "edge-touch-bindings.ndjson.gz");
    const sealed = writeTouchBindingsTableAtomic({
      filePath,
      sourceEdgesSha256: "b".repeat(64),
      fromBlock: 26_640_000,
      toBlock: 26_641_000,
      edges: [edge],
      touchesByEdgeKey: new Map([[edge.candidateInstanceKey, derived.touches]]),
      resourceKeysByEdgeKey: new Map([[edge.candidateInstanceKey, derived.resourceKeys]]),
    });
    const loaded = loadVerifiedTouchBindingsTableSync(filePath, sealed.sha256);
    const idx = buildVerifiedCallTargetIndex({ sqlEdges: [edge], touchBindings: loaded });
    assert.deepEqual(idx.get(oracleStatic), [edge.candidateInstanceKey]);
    assert.deepEqual(idx.get(oracleCall), [edge.candidateInstanceKey]);
    assert.equal(
      idx.has(unverifiedNeighbor),
      false,
      "strict new-table call-target index must reject same-edge unverified neighbor after table round-trip",
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("AST boundary guard catches omitted journal wiring in builder-state-stream-trigger, public-mempool-backrun-trigger, and main.ts", () => {
  const brokenStateStream = `
    export async function startBuilderStateStreamTrigger() {
      const s = backrunSigningState();
      return s;
    }
  `;
  const ssViolations = executionBoundaryViolations("src/searcher/runtime/builder-state-stream-trigger.ts", brokenStateStream);
  assert.ok(
    ssViolations.some((v) => v.includes("recordStateStreamAddress")),
    `expected missing recordStateStreamAddress violation, got: ${ssViolations.join("; ")}`,
  );

  const brokenPublicMempool = `
    export async function startPublicMempoolBackrunTrigger(input: any) {
      backrunSigningState();
      journal.recordHeadObserved({});
      journal.recordTxEvent(1, {});
      await startBuilderStateStreamTrigger({ ...input, sharedVictimRuntime: rt });
    }
  `;
  const pmViolations = executionBoundaryViolations("src/searcher/runtime/public-mempool-backrun-trigger.ts", brokenPublicMempool);
  assert.ok(
    pmViolations.some((v) => v.includes("startBuilderStateStreamTrigger") && v.includes("sharedOrderflowJournal")),
    `expected missing sharedOrderflowJournal on startBuilderStateStreamTrigger call, got: ${pmViolations.join("; ")}`,
  );

  const brokenMain = `
    async function main() {
      const pr = createProductionRuntime({});
      await startPublicMempoolBackrunTrigger({ runtime: pr });
    }
  `;
  const mainViolations = executionBoundaryViolations("src/searcher/main.ts", brokenMain);
  assert.ok(
    mainViolations.some((v) => v.includes("startPublicMempoolBackrunTrigger") && v.includes("sharedOrderflowJournal")),
    `expected missing sharedOrderflowJournal on startPublicMempoolBackrunTrigger call, got: ${mainViolations.join("; ")}`,
  );
});

test("Batch A J1+J2 counterexamples: zero-flag reconnect, simultaneous tx+address hit, coincidental non-PropAMM overlap, reorg/unclosed window, multi-block flush failure, and close receipt", async () => {
  const baseMs = 1_765_100_000_000;
  const goliathAddr = "0x4367985a000000000000000000000000000000aa";
  const txBoth = hash32(0xc001);
  const txNeverSeen = hash32(0xc002);

  // 1. Parent head flags all-zero (transient disconnect at N-1) followed by real kind=4 match ->
  // MUST classify SEEN_STATE_STREAM, NEVER TRIGGER_DISABLED_IN_LIVE!
  const reconnectIdx = indexOrderflowWindowRecords(
    appendOrderflowBlockIntegritySeals([
      {
        kind: "head_observed",
        headBlock: 300,
        seenAtMs: baseMs,
        hash: hash32(300),
        flagsMask: 0,
        flags: {
          mevBlockerConnected: false,
          publicMempoolConnected: false,
          publicMempoolSpan2: false,
          mevBlockerSpan2: false,
        },
      },
      {
        kind: "state_stream_address_observed",
        stream: "bombora",
        role: "priced",
        headBlock: 300,
        targetBlock: 301,
        seenAtMs: baseMs + 500,
        address: goliathAddr,
      },
      {
        kind: "head_observed",
        headBlock: 301,
        seenAtMs: baseMs + 12_000,
        hash: hash32(301),
        flagsMask: ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
        flags: {
          mevBlockerConnected: false,
          publicMempoolConnected: false,
          publicMempoolSpan2: false,
          mevBlockerSpan2: false,
          stateStreamBomboraConnected: true,
        },
      },
    ]),
  );
  const reconnectVis = classifyVictimOrderflowVisibility(reconnectIdx, 301, txNeverSeen, {
    candidateAddresses: [goliathAddr],
    isPropAmmCandidate: true,
  });
  assert.equal(reconnectVis.status, "SEEN_STATE_STREAM", "real kind=4 hit must never be masked by zero parent flags");
  assert.equal(reconnectVis.stateStreamStatus, "SEEN_STATE_STREAM");
  assert.equal(reconnectVis.stateStreamMatch?.address, goliathAddr);
  assert.equal(reconnectVis.txVisibilityStatus, "TRIGGER_DISABLED_IN_LIVE");

  // 2. Simultaneous tx_admitted AND kind=4 match -> BOTH tx & state-stream evidence preserved orthogonally!
  const dualHitIdx = indexOrderflowWindowRecords(
    appendOrderflowBlockIntegritySeals([
      {
        kind: "head_observed",
        headBlock: 400,
        seenAtMs: baseMs,
        hash: hash32(400),
        flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
        flags: {
          mevBlockerConnected: false,
          publicMempoolConnected: true,
          publicMempoolSpan2: false,
          mevBlockerSpan2: false,
          stateStreamBomboraConnected: true,
        },
      },
      {
        kind: "tx_admitted",
        source: "public-mempool",
        dropReason: "none",
        headBlock: 400,
        seenAtMs: baseMs + 200,
        hash: txBoth,
      },
      {
        kind: "state_stream_address_observed",
        stream: "bombora",
        role: "priced",
        headBlock: 400,
        targetBlock: 401,
        seenAtMs: baseMs + 300,
        address: goliathAddr,
      },
      {
        kind: "head_observed",
        headBlock: 401,
        seenAtMs: baseMs + 12_000,
        hash: hash32(401),
        flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
        flags: {
          mevBlockerConnected: false,
          publicMempoolConnected: true,
          publicMempoolSpan2: false,
          mevBlockerSpan2: false,
          stateStreamBomboraConnected: true,
        },
      },
    ]),
  );
  const dualHitVis = classifyVictimOrderflowVisibility(dualHitIdx, 401, txBoth, {
    candidateAddresses: [goliathAddr],
    isPropAmmCandidate: true,
  });
  assert.equal(dualHitVis.status, "SEEN_ADMITTED");
  assert.equal(dualHitVis.txVisibilityStatus, "SEEN_ADMITTED");
  assert.equal(dualHitVis.stateStreamStatus, "SEEN_STATE_STREAM");
  assert.equal(dualHitVis.stateStreamMatch?.address, goliathAddr, "tx hit must NEVER wipe out simultaneous stateStreamMatch");
  assert.equal(dualHitVis.stateStreamMatch?.stream, "bombora");

  // 3. Coincidental address overlap on a NON-PropAMM trade (isPropAmmCandidate: false) ->
  // MUST NOT promote top-level status to SEEN_STATE_STREAM!
  const coincidentalVis = classifyVictimOrderflowVisibility(dualHitIdx, 401, txNeverSeen, {
    candidateAddresses: [goliathAddr],
    isPropAmmCandidate: false,
  });
  assert.equal(coincidentalVis.status, "NOT_SEEN_IN_WINDOW");
  assert.equal(coincidentalVis.stateStreamStatus, "STATE_STREAM_COINCIDENTAL_MATCH");

  // 4. Reorg / mixed-hash parent head (2 distinct blockHashes at height 500) ->
  // isolated via reorgHeadBlocks, MUST return EVIDENCE_INCOMPLETE (never false definitive negative)!
  const reorgIdx = indexOrderflowWindowRecords(
    appendOrderflowBlockIntegritySeals([
      {
        kind: "head_observed",
        headBlock: 500,
        seenAtMs: baseMs,
        hash: hash32(0x500a),
        flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
        flags: {
          mevBlockerConnected: false,
          publicMempoolConnected: true,
          publicMempoolSpan2: false,
          mevBlockerSpan2: false,
          stateStreamBomboraConnected: true,
        },
      },
      {
        kind: "head_observed",
        headBlock: 500,
        seenAtMs: baseMs + 1000,
        hash: hash32(0x500b),
        flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
        flags: {
          mevBlockerConnected: false,
          publicMempoolConnected: true,
          publicMempoolSpan2: false,
          mevBlockerSpan2: false,
          stateStreamBomboraConnected: true,
        },
      },
      {
        kind: "head_observed",
        headBlock: 501,
        seenAtMs: baseMs + 12_000,
        hash: hash32(501),
        flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
        flags: {
          mevBlockerConnected: false,
          publicMempoolConnected: true,
          publicMempoolSpan2: false,
          mevBlockerSpan2: false,
          stateStreamBomboraConnected: true,
        },
      },
    ]),
  );
  assert.equal(reorgIdx.reorgHeadBlocks.has(500), true);
  assert.equal(reorgIdx.headByBlock.get(500)?.distinctHashCount, 2);
  const reorgVis = classifyVictimOrderflowVisibility(reorgIdx, 501, txNeverSeen, {
    candidateAddresses: [goliathAddr],
    isPropAmmCandidate: true,
  });
  assert.equal(reorgVis.status, "EVIDENCE_INCOMPLETE");
  assert.equal(reorgVis.evidenceGapReason, "reorg_mixed_head");

  // 5. Missing closing head_observed(targetBlock) -> NEVER emit false definitive negative!
  const unclosedIdx = indexOrderflowWindowRecords(
    appendOrderflowBlockIntegritySeals(
      [
        {
          kind: "head_observed",
          headBlock: 600,
          seenAtMs: baseMs,
          hash: hash32(600),
          flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
          flags: {
            mevBlockerConnected: false,
            publicMempoolConnected: true,
            publicMempoolSpan2: false,
            mevBlockerSpan2: false,
            stateStreamBomboraConnected: true,
          },
        },
      ],
      "synthetic-test-run",
      { sealTailBlocks: [600] },
    ),
  );
  const unclosedVis = classifyVictimOrderflowVisibility(unclosedIdx, 601, txNeverSeen, {
    candidateAddresses: [goliathAddr],
    isPropAmmCandidate: true,
  });
  assert.equal(unclosedVis.status, "EVIDENCE_INCOMPLETE");
  assert.equal(unclosedVis.evidenceGapReason, "missing_target_head");

  // 6. Multi-block / multi-segment flush failure (blocks 100 in seg-64 + 200 in seg-192) ->
  // recovery flush MUST persist journal_gap_marker for BOTH block 100 AND block 200!
  const root = await mkdtemp(join(tmpdir(), "journal-j2-integrity-"));
  try {
    const blockedPath = join(root, "blocked-journal");
    // Place a regular file where the journal directory should be -> mkdir fails deterministically!
    await writeFile(blockedPath, "blocker", { mode: 0o600 });
    const journal = new ObservedOrderflowJournal({
      directory: blockedPath,
      flushIntervalMs: 60_000,
      flushThresholdBytes: 1024 * 1024,
    });
    journal.recordTxEvent(100, {
      kind: "tx_admitted",
      source: "public-mempool",
      txHash: hash32(0x1100),
      seenAtMs: baseMs,
    });
    journal.recordTxEvent(200, {
      kind: "tx_admitted",
      source: "public-mempool",
      txHash: hash32(0x1200),
      seenAtMs: baseMs + 100,
    });
    await journal.flush();
    assert.equal(journal.flushErrors, 1);
    const midHealth = journal.healthReceipt();
    assert.equal(midHealth.clean, false);
    assert.deepEqual(midHealth.unpersistedGapBlocks, [100, 200]);

    // Remove blocker and flush again -> durable gap markers must land in BOTH segment-64.bin & segment-192.bin!
    await rm(blockedPath, { force: true });
    const closeReceipt = await journal.close();
    assert.equal(closeReceipt.unpersistedGapBlocks.length, 0);
    const seg64Recs = decodeOrderflowBuffer(readFileSync(join(blockedPath, "segment-64.bin")));
    const seg192Recs = decodeOrderflowBuffer(readFileSync(join(blockedPath, "segment-192.bin")));
    const gap100 = seg64Recs.find((r) => r.kind === "journal_gap_marker" && r.headBlock === 100);
    const gap200 = seg192Recs.find((r) => r.kind === "journal_gap_marker" && r.headBlock === 200);
    assert.ok(gap100 && gap100.kind === "journal_gap_marker" && gap100.gapReason === "flush_error");
    assert.ok(gap200 && gap200.kind === "journal_gap_marker" && gap200.gapReason === "flush_error");

    // 7. Shutdown close() flush failure MUST surface non-clean closeReceipt with affected blocks!
    const permBlocked = join(root, "close-fail-journal");
    await writeFile(permBlocked, "blocker", { mode: 0o600 });
    const closeFailJournal = new ObservedOrderflowJournal({
      directory: permBlocked,
      flushIntervalMs: 60_000,
      flushThresholdBytes: 1024 * 1024,
    });
    closeFailJournal.recordTxEvent(777, {
      kind: "tx_admitted",
      source: "mev-blocker",
      txHash: hash32(0x777),
      seenAtMs: baseMs,
    });
    const failedReceipt = await closeFailJournal.close();
    assert.equal(failedReceipt.clean, false, "close() failure must report clean=false");
    assert.ok(failedReceipt.flushErrors >= 1);
    assert.deepEqual(failedReceipt.unpersistedGapBlocks, [777]);
    assert.ok(failedReceipt.lastError && failedReceipt.lastError.length > 0);

    // 8. Truncated-tail and corrupted-record integrity detection on binary buffer read.
    const goodRec = encodeOrderflowRecord({
      kind: "head_observed",
      headBlock: 800,
      seenAtMs: baseMs,
      hash: hash32(800),
      flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED,
      flags: {
        mevBlockerConnected: false,
        publicMempoolConnected: true,
        publicMempoolSpan2: false,
        mevBlockerSpan2: false,
      },
    });
    const badRec = Buffer.alloc(ORDERFLOW_RECORD_BYTES, 0xff); // invalid version=0xff
    const truncatedTail = Buffer.from([1, 2, 3, 4, 5]);
    const stats = decodeOrderflowBufferWithStats(Buffer.concat([goodRec, badRec, truncatedTail]));
    assert.equal(stats.records.length, 1);
    assert.equal(stats.fullChunks, 2);
    assert.equal(stats.invalidRecordsSkipped, 1);
    assert.equal(stats.truncatedTailBytes, 5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
