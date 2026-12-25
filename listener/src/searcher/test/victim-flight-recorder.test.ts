import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { PRODUCTION_ORDERFLOW_SOURCE_REGISTRY } from "../production-startup-package.mjs";
import { encodeOrderflowRecord } from "../orderflow/observed-orderflow-journal.js";
import { createOrderflowObserver } from "../orderflow/orderflow-observer.js";
import { DEFAULT_STATE_STREAM_COARSE_GRID_WETH } from "../runtime/builder-state-stream-trigger.js";
import { createNativeStateStreamRuntime } from "../simulator/rust-revm-state-bridge.js";
import {
  buildFlightRecorderSqliteIndex,
  classifyEvaluationOutcome,
  FLAG_PAYLOAD_JSON,
  FLAG_TERMINAL,
  isZeroPayloadStageDrop,
  readFlightRecorderDir,
  resolveFlightRecorderEnabled,
  STAGE_ID,
  STALL_CODE,
  VictimFlightRecorder,
} from "../backrun/victim-flight-recorder.js";
import {
  loadLiveRunVictimGroups,
  lookupFlightRecorderTrace,
  readLiveRunFlightRecorder,
  summarizeFlightRecorderStalls,
} from "../live-run-victim-selector.js";
import {
  classifyBinaryCompetitionVerdict,
  classifyShadowLossDimension,
  classifyWinnerPools,
  computeAtomicWinRate,
  filterSubsumedNestedConversionEdges,
  isStrictClosedLoopAtomicFromReceiptAndTrace,
  resolveShadowVictimWinner,
  type BlockRpcCache,
} from "../competitor-triage.js";
import {
  buildLiveRunGapReport,
  diffLiveRunGapReports,
  exportLiveRunRegressionFixture,
  formatLiveRunGapReport,
  loadCatalogPoolStatusForRun,
  parseBackrunSourceFilter,
  parseStrategyKindFilter,
  type GapReportRpcCall,
} from "../live-run-gap-report.js";
import { validateSelectorTouchedScopes } from "../venues/selector-native-definition.js";
import { compileTouchedSource } from "../build-selector-execution-source.js";
import {
  buildFamilyCallFoldingPolicy,
  loadProductionFamilyCallFoldingPolicy,
  type FamilyCallFoldingPolicy,
} from "../venues/selector-family-call-folding.js";
import {
  executionBoundaryViolations,
  liveNoOfflineAnalysisRepoViolations,
} from "./execution-boundary.js";

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
const AAVE_LIQ_TOPIC = "0xe413a321e8681d831f4dbccbca790d2952b56f977908e45be37335533e005286";
const pad32 = (addr: string) => "0x" + addr.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const amt32 = (v: bigint) => "0x" + v.toString(16).padStart(64, "0");

test("FlightRecorder: native Rust writer -> zstd archive -> CRC32 decode -> SQLite index -> live-run-victim-selector", () => {
  const root = mkdtempSync(join(tmpdir(), "mev-fr-e2e-"));
  try {
    const frDir = join(root, "flight-recorder");
    const knownPools = new Set(["0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640"]);
    const rec = new VictimFlightRecorder({
      directory: frDir,
      enabled: true,
      releaseCommit: "test-commit-phase0",
      botvmAddress: "0xC02FC3e648d963F146f60bcEb3C5A5488EB333e9",
      knownCatalogAddresses: knownPools,
    });
    assert.equal(rec.isActive(), true, "NativeFlightRecorder must load from built blockscan_enumerator.node");

    // 1. S1 Admission drop (zero payload)
    const tid1 = rec.recordAdmissionDrop({
      txHash: "0x" + "11".repeat(32),
      source: "public-mempool",
      targetBlock: 26685500,
      from: "0x" + "aa".repeat(20),
      to: "0x" + "bb".repeat(20),
      inputData: "0x123456780000",
      reason: "unmatched_address",
      receivedAtMs: 1_797_936_000_000,
    });
    assert(tid1 > 0);

    // 2. S3 Victim evaluation with uncovered pool detection
    const tid2 = rec.recordVictimEvaluation({
      source: "mev-blocker",
      txHash: "0x" + "22".repeat(32),
      from: "0x" + "cc".repeat(20),
      to: "0x" + "dd".repeat(20),
      selector: "0x38ed1739",
      receivedAtMs: 1_797_936_000_100,
      queuedAtMs: 1_797_936_000_101,
      evalStartedAtMs: 1_797_936_000_102,
      report: {
        victimTxHash: "0x" + "22".repeat(32),
        outcome: "no_impacted_pools",
        targetBlock: 26685500,
        impact: {
          triggeredEdgeIds: [],
          directPhysicalEdgeIds: [],
          dependencyEdgeIds: [],
          rawTouchedAddresses: [
            "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640",
            "0x9999999999999999999999999999999999999999",
          ],
        },
        timingsMs: { total: 12.5, round1: 12.1 },
      },
      anchors: {
        parentBlockNumber: 26685499,
        parentBlockHash: "0x" + "ee".repeat(32),
        overlayEpochId: 26685499,
      },
    });
    assert(tid2 > tid1);

    // 3. S8 State stream preemption
    rec.recordStateStreamEvent({
      streamName: "titan-eu",
      seq: 4600,
      targetBlock: 26685500,
      stageId: STAGE_ID.S8_PREEMPT,
      stallCode: STALL_CODE.ABORT_PREEMPTED_BY_NEWER_FRAME,
      terminal: true,
      elapsedUs: 18_500,
      receivedAtMs: 1_797_936_000_200,
      payload: { preemptedBySeq: 4601 },
    });

    const stats = rec.close({ buildIndex: true, compressSegments: true });
    assert(stats !== null);
    assert.equal(stats.acceptedEvents, 3);
    assert.equal(stats.writtenEvents, 3);
    assert.equal(stats.droppedEvents, 0);
    assert.equal(stats.writeErrors, 0);

    const segFiles = readdirSync(frDir).filter((f) => f.endsWith(".frbin.zst"));
    assert.equal(segFiles.length, 1);
    const decoded = readFlightRecorderDir(frDir);
    assert.equal(decoded.length, 3);
    const decodedS1 = decoded.find((e) => e.stageId === STAGE_ID.S1_ADMIT);
    assert(decodedS1);
    assert.equal(decodedS1.payloadRaw.length, 0);
    assert.equal(decodedS1.payloadJson, null);
    assert.equal((decodedS1.flags & FLAG_PAYLOAD_JSON) === 0, true);
    const decodedS3 = decoded.find((e) => e.stageId === STAGE_ID.S3_R1_VICTIM);
    assert(decodedS3);
    assert(decodedS3.payloadRaw.length > 0);
    assert.notEqual(decodedS3.payloadJson, null);
    assert.equal((decodedS3.flags & FLAG_PAYLOAD_JSON) !== 0, true);

    const idx = buildFlightRecorderSqliteIndex(frDir);
    assert.equal(idx.indexedEvents, 3);
    assert.equal(idx.distinctTraces, 3);
    assert.equal(idx.stallCounts.DROP_ADMIT_UNMATCHED_TO, 1);
    assert.equal(idx.stallCounts.DROP_R1_NO_IMPACTED_POOLS, 1);
    assert.equal(idx.stallCounts.ABORT_PREEMPTED_BY_NEWER_FRAME, 1);

    const loaded = readLiveRunFlightRecorder(root);
    assert.equal(loaded.available, true);
    assert.equal(loaded.sourceMode, "flight-recorder");
    assert.equal(loaded.traces.length, 3);
    const uncoveredTrace = loaded.traces.find((t) => t.victimTxHash === "0x" + "22".repeat(32));
    assert(uncoveredTrace);
    assert.deepEqual(uncoveredTrace.uncoveredAddresses, ["0x9999999999999999999999999999999999999999"]);

    const summary = summarizeFlightRecorderStalls(loaded.traces);
    assert.equal(summary.totalTraces, 3);
    assert.equal(summary.bySource["titan-eu"], 1);
    assert.equal(summary.bySource["mev-blocker"], 1);
    assert.equal(summary.bySource["public-mempool"], 1);

    // loadLiveRunVictimGroups prefers FlightRecorder when present
    const victims = loadLiveRunVictimGroups({
      spec: root,
      victimMode: "seen",
      includeFilteredDrops: true,
    });
    assert.equal(victims.stats.sourceMode, "flight-recorder");
    assert.equal(victims.stats.flightRecorderTracesCount, 3);
    assert(victims.groups.some((g) => g.victimTxHash === "0x" + "22".repeat(32)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("FlightRecorder: SEARCHER_FLIGHT_RECORDER=0 kill-switch disables recording with zero disk writes", () => {
  assert.equal(resolveFlightRecorderEnabled({}), true);
  assert.equal(resolveFlightRecorderEnabled({ SEARCHER_FLIGHT_RECORDER: "1" }), true);
  assert.equal(resolveFlightRecorderEnabled({ SEARCHER_FLIGHT_RECORDER: "0" }), false);
  assert.equal(resolveFlightRecorderEnabled({ SEARCHER_FLIGHT_RECORDER: "false" }), false);

  const root = mkdtempSync(join(tmpdir(), "mev-fr-off-"));
  try {
    const dir = join(root, "disabled-fr");
    const rec = new VictimFlightRecorder({ directory: dir, enabled: false });
    assert.equal(rec.isActive(), false);
    assert.equal(rec.allocateTraceId(), 0);
    assert.equal(existsSync(dir), false);
    assert.equal(rec.close(), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("FlightRecorder Phase 0 Anti-Jitter: S0/S1/S2 drops emit zero JSON payload while S3+ retains payloads", () => {
  const root = mkdtempSync(join(tmpdir(), "mev-fr-zero-payload-"));
  try {
    const frDir = join(root, "flight-recorder");
    const rec = new VictimFlightRecorder({
      directory: frDir,
      enabled: true,
      releaseCommit: "phase0-zero-payload",
      botvmAddress: "0xC02FC3e648d963F146f60bcEb3C5A5488EB333e9",
    });
    assert.equal(rec.isActive(), true);

    assert.equal(isZeroPayloadStageDrop(STAGE_ID.S0_INGRESS, STALL_CODE.DROP_DUPLICATE_SEEN), true);
    assert.equal(isZeroPayloadStageDrop(STAGE_ID.S1_ADMIT, STALL_CODE.DROP_ADMIT_UNMATCHED_TO), true);
    assert.equal(isZeroPayloadStageDrop(STAGE_ID.S2_QUEUE, STALL_CODE.DROP_QUEUE_FULL), true);
    assert.equal(isZeroPayloadStageDrop(STAGE_ID.S2_QUEUE, STALL_CODE.OK), false);
    assert.equal(isZeroPayloadStageDrop(STAGE_ID.S3_R1_VICTIM, STALL_CODE.DROP_R1_NO_IMPACTED_POOLS), false);

    assert.equal(classifyEvaluationOutcome("no_overlay_cycles").stallCode, STALL_CODE.DROP_ENUM_NO_CYCLE);
    assert.equal(classifyEvaluationOutcome("net_profit_below_threshold").stallCode, STALL_CODE.DROP_NET_PROFIT_BELOW_THRESHOLD);
    assert.equal(classifyEvaluationOutcome("deadline_or_aborted", { abortedByPreemption: true }).stallCode, STALL_CODE.ABORT_PREEMPTED_BY_NEWER_FRAME);

    rec.recordDroppedStage({
      targetBlock: 26690001,
      stageId: STAGE_ID.S0_INGRESS,
      source: "public-mempool",
      stallCode: STALL_CODE.DROP_DUPLICATE_SEEN,
      elapsedUs: 12,
      victimKey: "0x" + "01".repeat(32),
      terminal: true,
    });
    rec.recordAdmissionDrop({
      txHash: "0x" + "02".repeat(32),
      source: "public-mempool",
      targetBlock: 26690001,
      reason: "no_target",
      receivedAtMs: 1_797_937_000_000,
    });
    rec.recordAdmissionDrop({
      txHash: "0x" + "03".repeat(32),
      source: "mev-blocker",
      targetBlock: 26690001,
      reason: "unmatched_address",
      receivedAtMs: 1_797_937_000_010,
    });
    rec.recordVictimEvaluation({
      source: "public-mempool",
      txHash: "0x" + "04".repeat(32),
      receivedAtMs: 1_797_937_000_020,
      queuedAtMs: 1_797_937_000_021,
      evalStartedAtMs: 1_797_937_000_022,
      report: {
        victimTxHash: "0x" + "04".repeat(32),
        outcome: "max_fee_below_next_base_fee",
        targetBlock: 26690001,
        timingsMs: { total: 0.4 },
      },
    });
    rec.recordDroppedStage({
      targetBlock: 26690001,
      stageId: STAGE_ID.S2_QUEUE,
      source: "public-mempool",
      stallCode: STALL_CODE.DROP_QUEUE_FULL,
      elapsedUs: 540,
      victimKey: "0x" + "05".repeat(32),
      terminal: true,
    });
    rec.record({
      targetBlock: 26690001,
      stageId: STAGE_ID.S2_QUEUE,
      source: "titan-eu",
      stallCode: STALL_CODE.DROP_SLOT_DEADLINE_BEFORE_START,
      terminal: true,
      elapsedUs: 900,
      victimKey: "titan-eu:1234",
      payload: { shouldBeStripped: true },
    });
    rec.recordStateStreamEvent({
      streamName: "bombora",
      seq: 5678,
      targetBlock: 26690001,
      stageId: STAGE_ID.S2_QUEUE,
      stallCode: STALL_CODE.DROP_QUOTE_WITHDRAWN,
      terminal: true,
      elapsedUs: 320,
      receivedAtMs: 1_797_937_000_050,
      payload: { reason: "quote_withdrawn" },
    });
    rec.recordStateStreamEvent({
      streamName: "titan-eu",
      seq: 1235,
      targetBlock: 26690001,
      stageId: STAGE_ID.S7_EV_GATE,
      stallCode: STALL_CODE.DROP_NET_PROFIT_BELOW_THRESHOLD,
      terminal: true,
      elapsedUs: 24_500,
      receivedAtMs: 1_797_937_000_080,
      payload: { outcome: "below_min_net_profit", bestGrossWei: "123456" },
    });

    const stats = rec.close({ buildIndex: true });
    assert.equal(stats?.writtenEvents, 8);
    const events = readFlightRecorderDir(frDir);
    assert.equal(events.length, 8);

    const dropEvents = events.filter((e) => e.stageId <= STAGE_ID.S2_QUEUE);
    assert.equal(dropEvents.length, 7);
    for (const ev of dropEvents) {
      assert.equal(ev.payloadRaw.length, 0);
      assert.equal(ev.payloadJson, null);
      assert.equal((ev.flags & FLAG_PAYLOAD_JSON) === 0, true);
      assert.equal((ev.flags & FLAG_TERMINAL) !== 0, true);
      assert.equal(ev.targetBlock, 26690001);
    }

    const s7 = events.find((e) => e.stageId === STAGE_ID.S7_EV_GATE);
    assert(s7 && s7.payloadRaw.length > 0);
    assert.equal(s7.payloadJson?.outcome, "below_min_net_profit");
    assert.equal(s7.payloadJson?.streamName, "titan-eu");
    assert.equal(s7.payloadJson?.seq, 1235);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("FlightRecorder Astra P0 regressions: shared traceId merge, S9 drop != submitted, secret scrubbing, NaN non-throw, restart mtime rebuild", async () => {
  const root = mkdtempSync(join(tmpdir(), "mev-fr-p0-"));
  try {
    const frDir = join(root, "flight-recorder");
    const rec = new VictimFlightRecorder({ directory: frDir, enabled: true });
    const tidDrop = rec.allocateTraceId();
    rec.recordStateStreamEvent({
      traceId: tidDrop,
      streamName: "titan-eu",
      seq: 7001,
      targetBlock: 26685600,
      stageId: STAGE_ID.S7_EV_GATE,
      stallCode: STALL_CODE.OK,
      terminal: false,
      elapsedUs: 12_000,
      receivedAtMs: 1_797_936_500_000,
      payload: { outcome: "profitable_opportunity", timingsMs: { total: 12.0 } },
    });
    rec.recordStateStreamEvent({
      traceId: tidDrop,
      streamName: "titan-eu",
      seq: 7001,
      targetBlock: 26685600,
      stageId: STAGE_ID.S9_SIGN_WIRE,
      stallCode: STALL_CODE.DROP_WAVE_PRE_ENQUEUE,
      terminal: true,
      elapsedUs: 0,
      receivedAtMs: 1_797_936_500_012,
      payload: { reason: "slot_deadline_exceeded" },
    });

    const vHash = "0x" + "ab".repeat(32);
    const tidErr = rec.recordVictimEvaluation({
      source: "mev-blocker",
      txHash: vHash,
      receivedAtMs: Number.NaN,
      queuedAtMs: 0,
      evalStartedAtMs: 0,
      report: {
        victimTxHash: vHash,
        outcome: "rpc_error",
        targetBlock: 26685600,
        timingsMs: { total: 5.5 },
        errorMessage: "POST https://eth-mainnet.g.alchemy.com/v2/SUPER_SECRET_KEY_123 failed api_key=MYSECRET",
      },
    });
    assert(tidErr > 0);
    const st1 = rec.close();
    const st2 = rec.close();
    assert.equal(st1?.writtenEvents, 3);
    assert.equal(st2?.writtenEvents, 3);

    const loaded1 = readLiveRunFlightRecorder(root);
    assert.equal(loaded1.traces.length, 2);
    const droppedWaveTrace = loaded1.traces.find((t) => t.streamSeq === 7001);
    assert(droppedWaveTrace);
    assert.equal(droppedWaveTrace.submitted, false, "DROP_WAVE_PRE_ENQUEUE must NOT mark submitted=true");
    assert.equal(droppedWaveTrace.waterfall.length, 2, "Shared traceId must merge S7 + S9 into one trace");
    assert.equal(droppedWaveTrace.totalMs, 12);

    const errTrace = loaded1.traces.find((t) => t.victimTxHash === vHash);
    assert(errTrace);
    const errPayloadStr = JSON.stringify(errTrace.rawPayload);
    assert.equal(errPayloadStr.includes("SUPER_SECRET_KEY_123"), false);
    assert.equal(errPayloadStr.includes("MYSECRET"), false);
    assert.equal(errTrace.victimTxHash, vHash);

    await new Promise((r) => setTimeout(r, 25));
    const rec2 = new VictimFlightRecorder({ directory: frDir, enabled: true });
    rec2.recordStateStreamEvent({
      streamName: "bombora",
      seq: 8001,
      targetBlock: 26685601,
      stageId: STAGE_ID.S8_PREEMPT,
      stallCode: STALL_CODE.ABORT_PREEMPTED_BY_NEWER_FRAME,
      terminal: true,
      elapsedUs: 9_000,
      receivedAtMs: 1_797_936_501_000,
      payload: { preemptedBySeq: 8002 },
    });
    rec2.close();
    const loaded2 = readLiveRunFlightRecorder(root);
    assert.equal(loaded2.traces.length, 3, "index.sqlite must auto-rebuild when newer segment arrives on restart");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Step 1: validateSelectorTouchedScopes + compileTouchedSource + FamilyCallFoldingPolicy (zero hardcoding)", async () => {
  // Valid full 20-byte wrapperTargets & 4-byte internalSubSelectors pass validation & compile cleanly
  const validTouched = {
    format: "selector-touched/v1",
    selector: "0xe24f0884",
    wrapperTargets: [
      "0xe844701934d9c6085b292e428f41b911cc0b3872",
      "0x30a88bf894d1b806125a23ebf23d715496fd7102",
    ],
    internalSubSelectors: ["0x171755B1"],
  };
  const compiled = compileTouchedSource(validTouched, { selector: "0xe24f0884" });
  assert(compiled.touchedScopes);
  assert.deepEqual(compiled.touchedScopes.wrapperTargets, [
    "0xe844701934d9c6085b292e428f41b911cc0b3872",
    "0x30a88bf894d1b806125a23ebf23d715496fd7102",
  ]);
  assert.deepEqual(compiled.touchedScopes.internalSubSelectors, ["0x171755b1"]);
  assert.doesNotThrow(() => validateSelectorTouchedScopes(compiled.touchedScopes));

  // Negative counterexamples: short address prefix, ZeroAddress, invalid sub-selector MUST throw!
  assert.throws(
    () =>
      validateSelectorTouchedScopes({
        format: "selector-touched/v1",
        wrapperTargets: ["0xe8447019"],
      }),
    /wrapperTarget/,
  );
  assert.throws(
    () =>
      validateSelectorTouchedScopes({
        format: "selector-touched/v1",
        wrapperTargets: ["0x0000000000000000000000000000000000000000"],
      }),
    /wrapperTarget/,
  );
  assert.throws(
    () =>
      validateSelectorTouchedScopes({
        format: "selector-touched/v1",
        internalSubSelectors: ["0x1234"],
      }),
    /internalSubSelector/,
  );

  // Production compiled policy loads directly from compiled selector-*.json via single production loader
  const prodPolicy = await loadProductionFamilyCallFoldingPolicy();
  assert.equal(prodPolicy.wrapperTargets.has("0x71e790dd841c8a9061487cb3e78c288e75ce0b3d"), true);
  assert.equal(prodPolicy.wrapperTargets.has("0x99ab7c1c5eab47801f7937075998527a550fba8a"), true);
  assert.equal(prodPolicy.wrapperTargets.has("0xe844701934d9c6085b292e428f41b911cc0b3872"), true);
  assert.equal(prodPolicy.wrapperTargets.has("0x30a88bf894d1b806125a23ebf23d715496fd7102"), true);
  assert.equal(prodPolicy.internalSubSelectorsByFamily.get("0x9908fc8b")?.has("0x7c6c84af"), true);
  assert.equal(prodPolicy.internalSubSelectorsByFamily.get("0xe24f0884")?.has("0x171755b1"), true);
});

test("Step 2: Single-sink createOrderflowObserver 4/4 source matrix (zero-payload S0/S1/S2 drops)", () => {
  const root = mkdtempSync(join(tmpdir(), "mev-fr-obs-"));
  try {
    const expectedSources = ["public-mempool", "mev-blocker", "servo", "mev-share"] as const;
    for (const s of expectedSources) {
      assert(s in PRODUCTION_ORDERFLOW_SOURCE_REGISTRY, `missing ${s} in registry`);
    }
    const frDir = join(root, "flight-recorder");
    const rec = new VictimFlightRecorder({ directory: frDir, enabled: true });
    const journalRecorded: Array<{ head: number; source: string; kind: string }> = [];
    const observer = createOrderflowObserver({
      orderflowJournal: {
        recordTxEvent(headBlock, ev) {
          journalRecorded.push({ head: headBlock, source: ev.source, kind: ev.kind });
        },
      },
      flightRecorder: rec,
      getCurrentHeadBlock: () => 26_700_000,
    });

    expectedSources.forEach((src, i) => {
      observer.onOrderflowObserved({
        kind: "tx_filtered_drop",
        source: src,
        dropReason: "unmatched_address",
        txHash: "0x" + `${i + 1}a`.repeat(32),
        seenAtMs: 1_797_950_000_000 + i * 10,
      });
      observer.recordPreQueueDrop({
        source: src,
        txHash: "0x" + `${i + 1}b`.repeat(32),
        reason: "no_head",
        receivedAtMs: 1_797_950_000_005 + i * 10,
      });
    });
    observer.recordPreQueueDrop({
      source: "public-mempool",
      txHash: "0x" + "9c".repeat(32),
      reason: "stale_block",
      receivedAtMs: 1_797_950_000_100,
    });
    observer.recordPreQueueDrop({
      source: "servo",
      txHash: "0x" + "9d".repeat(32),
      reason: "shutting_down",
      receivedAtMs: 1_797_950_000_110,
    });

    rec.close({ buildIndex: true });
    const events = readFlightRecorderDir(frDir);
    assert.equal(journalRecorded.length, 4);
    assert.equal(events.length, 10);

    const admitSources = new Set<string>();
    const noHeadSources = new Set<string>();
    for (const ev of events) {
      assert.equal(ev.payloadRaw.length, 0, `${ev.sourceName}/${ev.stallName} must emit ZERO JSON payload`);
      assert.equal(ev.flags & FLAG_PAYLOAD_JSON, 0);
      if (ev.stageId === STAGE_ID.S1_ADMIT && ev.stallCode === STALL_CODE.DROP_ADMIT_UNMATCHED_TO) {
        admitSources.add(ev.sourceName);
      }
      if (ev.stageId === STAGE_ID.S0_INGRESS && ev.stallCode === STALL_CODE.DROP_NO_HEAD) {
        noHeadSources.add(ev.sourceName);
      }
    }
    assert.equal(admitSources.size, 4);
    assert.equal(noHeadSources.size, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Step 3: Declarative wrapper/subcall folding + no false-folding of distinct callback pools + strict atomic + pruned-Reth blockCache", async () => {
  const metricPool = "0x96c711603887913f45bc06de445cb1cbdee1bd73";
  const wrapperAddr = "0xe844701934d9c6085b292e428f41b911cc0b3872";
  const innerHelper = "0x93bf000000000000000000000000000000000001";
  const distinctCallbackPool = "0x22cf7c3600000000000000000000000000000001";
  const botFrom = "0x2000000000000000000000000000000000000001";
  const botTo = "0x2000000000000000000000000000000000000002";
  const poolV3 = "0x11b815efb8f581194ae79006d24e0d814b7697f6";
  const titanMiner = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";

  const policy: FamilyCallFoldingPolicy = buildFamilyCallFoldingPolicy([
    {
      definition: {
        format: "selector-family/v2",
        selector: "0xe24f0884",
        signature: "function swap(address,bool,int128,uint128,bytes,bytes) returns (int256,int256)",
        domain: "swap",
        touchedScopes: {
          format: "selector-touched/v1",
          wrapperTargets: [wrapperAddr],
          internalSubSelectors: ["0x171755b1"],
        },
        programs: [],
      } as any,
    },
  ]);

  const catalogStatus = new Map([
    [metricPool, { address: metricPool, quarantined: true, selectors: ["0xe24f0884"], protocol: "metric" }],
    [poolV3, { address: poolV3, quarantined: false, selectors: ["0x128acb08"], protocol: "univ3" }],
  ]);

  // Verify:
  //  1) Declared wrapperAddr folds into metricPool as wrapper_of:<metricPool>
  //  2) Declared internalSubSelector 0x171755b1 on innerHelper folds into metricPool
  //  3) distinctCallbackPool invoked AFTER callback re-entering botTo MUST NOT fold into poolV3 (stays uncovered!)
  const classified = classifyWinnerPools({
    poolAddresses: [wrapperAddr, metricPool, innerHelper, poolV3, distinctCallbackPool],
    callTrace: {
      type: "CALL",
      from: botFrom,
      to: botTo,
      input: "0xabcdef01",
      calls: [
        {
          type: "CALL",
          from: botTo,
          to: wrapperAddr,
          input: "0x893ddf87",
          calls: [
            {
              type: "CALL",
              from: wrapperAddr,
              to: metricPool,
              input: "0xe24f0884",
              calls: [{ type: "CALL", from: metricPool, to: innerHelper, input: "0x171755b1" }],
            },
          ],
        },
        {
          type: "CALL",
          from: botTo,
          to: poolV3,
          input: "0x128acb08",
          calls: [
            {
              type: "CALL",
              from: poolV3,
              to: botTo, // callback re-enters bot actor!
              input: "0xfa461e33",
              calls: [{ type: "CALL", from: botTo, to: distinctCallbackPool, input: "0xdeadbeef" }],
            },
          ],
        },
      ],
    },
    catalogPoolStatus: catalogStatus,
    foldingPolicy: policy,
    actors: new Set([botFrom, botTo]),
  });

  assert.equal(classified.find((c) => c.address === wrapperAddr), undefined, "wrapper must fold");
  assert.equal(classified.find((c) => c.address === innerHelper), undefined, "declared internalSubSelector must fold");
  const metricEntry = classified.find((c) => c.address === metricPool);
  assert.equal(metricEntry?.status, "quarantined");
  assert.deepEqual(metricEntry?.foldedWrappers, [
    { address: innerHelper, tag: `wrapper_of:${metricPool}` },
    { address: wrapperAddr, tag: `wrapper_of:${metricPool}` },
  ]);
  assert.equal(
    classified.find((c) => c.address === distinctCallbackPool)?.status,
    "uncovered",
    "distinct pool invoked inside bot callback must NEVER falsely fold",
  );

  // filterSubsumedNestedConversionEdges folds declared internalSubSelector
  const filteredEdges = filterSubsumedNestedConversionEdges(
    [
      { callPath: "0", source: "live-family-discovery", selectorLiveStatus: "LIVE_ACTIVE", selector: "0xe24f0884" },
      { callPath: "0,0", source: "unknown", selectorLiveStatus: "UNADAPTED", selector: "0x171755b1" },
    ],
    [],
    new Set([botTo]),
    policy,
  );
  assert.equal(filteredEdges.length, 1);

  // isStrictClosedLoopAtomicFromReceiptAndTrace: 0-log PropAMM closed loop => TRUE; liquidation & directional => FALSE
  const atomicLogs = [
    { address: poolV3, topics: [SWAP_TOPIC], data: "0x" },
    { address: WETH, topics: [TRANSFER_TOPIC, pad32(botTo), pad32(poolV3)], data: amt32(10_000_000_000_000_000_000n) },
    { address: USDC, topics: [TRANSFER_TOPIC, pad32(poolV3), pad32(botTo)], data: amt32(30_000_000_000n) },
    { address: USDC, topics: [TRANSFER_TOPIC, pad32(botTo), pad32(metricPool)], data: amt32(30_000_000_000n) },
    { address: WETH, topics: [TRANSFER_TOPIC, pad32(metricPool), pad32(botTo)], data: amt32(10_050_000_000_000_000_000n) },
  ];
  const atomicTrace = {
    type: "CALL",
    from: botFrom,
    to: botTo,
    input: "0xabcdef01",
    calls: [
      { type: "CALL", from: botTo, to: poolV3, input: "0x128acb080000" },
      { type: "CALL", from: botTo, to: metricPool, input: "0xe24f08840000" },
      { type: "CALL", from: botTo, to: titanMiner, value: "0x" + (40_000_000_000_000_000n).toString(16) },
    ],
  };
  assert.equal(
    isStrictClosedLoopAtomicFromReceiptAndTrace({
      txFrom: botFrom,
      txTo: botTo,
      txIndex: 1,
      status: "0x1",
      receiptLogs: atomicLogs,
      callTrace: atomicTrace,
      blockMiner: titanMiner,
      priorBlockReceipts: [],
    }),
    true,
  );
  assert.equal(
    isStrictClosedLoopAtomicFromReceiptAndTrace({
      txFrom: botFrom,
      txTo: botTo,
      txIndex: 1,
      status: "0x1",
      receiptLogs: [...atomicLogs, { address: "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2", topics: [AAVE_LIQ_TOPIC], data: "0x" }],
      callTrace: atomicTrace,
      blockMiner: titanMiner,
      priorBlockReceipts: [],
    }),
    false,
  );

  // Binary competition verdict & AtomicWinRate + LOSS_QUARANTINED_POOL attribution
  assert.equal(
    classifyBinaryCompetitionVerdict({
      weWon: false,
      victimMinedBlock: 205,
      ourMinTargetBlock: 205,
      ourMaxTargetBlock: 205,
      competitorTxHash: "0x" + "11".repeat(32),
      competitorIsStrictClosedLoopAtomic: true,
    }),
    "COMPETITION_LOST_ATOMIC",
  );
  const winRate = computeAtomicWinRate({
    submitted: 10,
    WE_WON: 3,
    NO_BACKRUNNER_OBSERVED: 3,
    COMPETITION_LOST_NON_ATOMIC: 2,
    COMPETITION_LOST_ATOMIC: 2,
  });
  assert.equal(winRate.denominator, 5);
  assert.equal(winRate.winRatePct, 60);

  const qLoss = classifyShadowLossDimension(
    {
      minTargetBlock: 205,
      maxTargetBlock: 205,
      bestBidWei: "1000",
      bestBidGrossWei: "2000",
      bestBidGasUsed: "100000",
    },
    205,
    10n,
    {
      ethWethGrossWei: "5000",
      coinbaseInternalBribeWei: "4000",
      priorityFeeCostWei: "0",
      gasUsed: "100000",
      legs: [{ pool: metricPool, selector: "0xe24f0884", tokenIn: USDC, tokenOut: WETH }],
      cycleClosed: true,
      strategyKind: "BACKRUN",
    },
    { catalogPoolStatus: catalogStatus },
  );
  assert.equal(qLoss.dimension, "LOSS_QUARANTINED_POOL");
  assert.equal(qLoss.competitionVerdict, "COMPETITION_LOST_ATOMIC");

  // Pruned-Reth resolveShadowVictimWinner uses blockCache via candidateBlockNumbers with 0 eth_getTransactionReceipt calls
  const victimHash = "0x" + "aa".repeat(32);
  let receiptByHashCalls = 0;
  const blockCache: BlockRpcCache = new Map();
  const stage0 = await resolveShadowVictimWinner({
    rpcUrl: "http://127.0.0.1:8545",
    victimTxHash: victimHash,
    shadowEdgeIds: [],
    botvmAddress: "0x3333333333333333333333333333333333333333",
    botvmOwner: "0x4444444444444444444444444444444444444444",
    blockCache,
    candidateBlockNumbers: [205],
    disableTxReceiptFallback: true,
    rpcCall: async (method) => {
      if (method === "eth_getTransactionReceipt") {
        receiptByHashCalls++;
        throw new Error("must not call eth_getTransactionReceipt on pruned Reth");
      }
      if (method === "eth_getBlockByNumber") {
        return {
          number: "0xcd",
          parentHash: "0x" + "01".repeat(32),
          baseFeePerGas: "0x1dcd6500",
          transactions: [
            { hash: victimHash, from: "0x1000000000000000000000000000000000000001", to: poolV3 },
            { hash: "0x" + "bb".repeat(32), from: "0x4444444444444444444444444444444444444444", to: "0x3333333333333333333333333333333333333333" },
          ],
        };
      }
      if (method === "eth_getBlockReceipts") {
        return [
          { transactionHash: victimHash, transactionIndex: "0x0", blockNumber: "0xcd", from: "0x1000000000000000000000000000000000000001", to: poolV3, status: "0x1", logs: [{ address: poolV3, topics: [SWAP_TOPIC], data: "0x" }] },
          { transactionHash: "0x" + "bb".repeat(32), transactionIndex: "0x1", blockNumber: "0xcd", from: "0x4444444444444444444444444444444444444444", to: "0x3333333333333333333333333333333333333333", status: "0x1", logs: [{ address: poolV3, topics: [SWAP_TOPIC], data: "0x" }] },
        ];
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  assert.equal(receiptByHashCalls, 0);
  assert.equal(stage0.status, "WE_WON");
});

test("Step 3: Single-Pipeline Unified Gap Report + 32MiB journal-union pricedAddresses + diffLiveRunGapReports + fixture export", async () => {
  const root = mkdtempSync(join(tmpdir(), "mev-unified-gap-"));
  try {
    const runPrev = join(root, "runs", "live-prev");
    const runCurr = join(root, "runs", "live-curr");
    const sharedJournal = join(root, "orderflow-journal");
    mkdirSync(runPrev, { recursive: true });
    mkdirSync(runCurr, { recursive: true });
    mkdirSync(sharedJournal, { recursive: true });

    const titanMiner = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";
    const ourWallet = "0x7777777777777777777777777777777777777777";
    const botTo = "0x8888888888888888888888888888888888888888";
    const poolActive = "0x11b815efb8f581194ae79006d24e0d814b7697f6";
    const poolPropActive = "0x5555555555555555555555555555555555555555";
    const poolQuaran = "0x96c711603887913f45bc06de445cb1cbdee1bd73";
    const poolUncovered = "0x22cf7c3600000000000000000000000000000009";

    const vH = (n: number) => "0x" + `a${n}`.repeat(32);
    const wH = (n: number) => "0x" + `b${n}`.repeat(32);

    const writeRunArtifacts = (dir: string, isCurr: boolean) => {
      writeFileSync(join(dir, "permit.json"), JSON.stringify({ status: "stopped", mode: "backrun", wallet: ourWallet, firstTargetBlock: 200, lastTargetBlock: 206 }));
      writeFileSync(join(dir, "window.json"), JSON.stringify({ activated: true, from: 200, to: 205 }));
      writeFileSync(
        join(dir, "sql-live-input.json"),
        JSON.stringify([
          { target: poolActive, selector: "0x128acb08", protocol: "univ3" },
          { target: poolPropActive, selector: "0x9908fc8b", protocol: "propamm" },
          { target: poolQuaran, selector: "0xe24f0884", protocol: "metric" },
        ]),
      );
      writeFileSync(
        join(dir, "edge-touch-bindings.ndjson.gz"),
        gzipSync(
          Buffer.from(
            [
              JSON.stringify({ v: 2, k: `sql:0x128acb08:${poolActive}` }),
              JSON.stringify({ v: 2, k: `sql:0x9908fc8b:${poolPropActive}` }),
              JSON.stringify({ v: 2, k: `sql:0xe24f0884:${poolQuaran}`, q: true }),
            ].join("\n") + "\n",
          ),
        ),
      );
      // state-stream-frames.jsonl covers blocks 200 & 201 (emulating 32 MiB byte cap after block 201!);
      // block 202 is covered ONLY by orderflow-journal `state_stream_address_observed` (MUST NOT become stream_not_pushed!).
      writeFileSync(
        join(dir, "state-stream-frames.jsonl"),
        [
          JSON.stringify({ parentBlock: 199, frame: { targetBlock: 200, pricedAddresses: [poolPropActive] } }),
          JSON.stringify({ parentBlock: 200, frame: { targetBlock: 201, pricedAddresses: ["0x3333333333333333333333333333333333333333"] } }),
        ].join("\n") + "\n",
      );
      writeFileSync(
        join(dir, "events.jsonl"),
        [
          JSON.stringify({ blockNumber: 199, headerLagMs: isCurr ? 200 : 2800, blockPricingMs: isCurr ? 200 : 2200 }), // blk 200 blind_window in prev, fixed in curr
          JSON.stringify({ blockNumber: 200, headerLagMs: 200, blockPricingMs: 200 }),
          JSON.stringify({ blockNumber: 201, headerLagMs: 200, blockPricingMs: 200 }),
          JSON.stringify({ blockNumber: 202, headerLagMs: 200, blockPricingMs: 200 }),
          JSON.stringify({ blockNumber: 203, headerLagMs: 200, blockPricingMs: 200 }),
          JSON.stringify({ blockNumber: 204, headerLagMs: 200, blockPricingMs: 200 }),
          JSON.stringify({ blockNumber: 205, headerLagMs: 200, blockPricingMs: 200 }),
        ].join("\n") + "\n",
      );
      // Block 205: submitted mev-blocker backrun (lost atomic in prev, WE_WON in curr) + unmined victim -> NO_BACKRUNNER_OBSERVED
      writeFileSync(
        join(dir, "backrun-shadow.jsonl"),
        [
          JSON.stringify({ targetBlock: 205, victimTxHash: vH(5), coinbaseBidWei: "1000000000000000", grossProfitWeth: "1500000000000000", gasUsed: "200000", channel: "mev-blocker" }),
          JSON.stringify({ targetBlock: 205, victimTxHash: "0x" + "ff".repeat(32), coinbaseBidWei: "500000000000000", grossProfitWeth: "800000000000000", gasUsed: "150000", channel: "mev-blocker" }),
        ].join("\n") + "\n",
      );
    };
    writeRunArtifacts(runPrev, false);
    writeRunArtifacts(runCurr, true);

    // Orderflow journal in shared sibling directory:
    //  - metadata records (`head_observed`, `block_window_sealed`) filtered cleanly
    //  - `state_stream_address_observed` pushes `poolPropActive` on block 202 (past 32 MiB frame cap!)
    //  - `tx_admitted` for vH(5) at headBlock 204 (lands at block 205 -> N+1)
    const journalBuf = Buffer.concat([
      encodeOrderflowRecord({
        kind: "head_observed",
        headBlock: 201,
        seenAtMs: 1_797_940_000_000,
        hash: "0x" + "10".repeat(32),
        flagsMask: 0x03,
        flags: { mevBlockerConnected: true, publicMempoolConnected: true, publicMempoolSpan2: false, mevBlockerSpan2: false },
      }),
      encodeOrderflowRecord({
        kind: "block_window_sealed",
        sealReason: "head_advanced",
        headBlock: 201,
        seenAtMs: 1_797_940_012_000,
        hash: "0x" + "10".repeat(32),
      }),
      encodeOrderflowRecord({
        kind: "state_stream_address_observed",
        stream: "titan-eu",
        role: "priced",
        headBlock: 201,
        targetBlock: 202,
        seenAtMs: 1_797_940_020_000,
        address: poolPropActive,
      }),
      encodeOrderflowRecord({
        kind: "tx_admitted",
        source: "mev-blocker",
        dropReason: "none",
        headBlock: 204,
        seenAtMs: 1_797_940_048_000,
        hash: vH(5),
      }),
    ]);
    writeFileSync(join(sharedJournal, "segment-192.bin"), journalBuf);

    // 6 blocks [200..205]:
    //  - 200: active pools, blind_window in prev -> LOSS_ENTRY_NOT_RECEIVED(blind_window); fixed in curr -> LOSS_NO_POSITIVE_EV
    //  - 201: poolPropActive NOT pushed on 201 (known state-stream pool from blk 202!) -> LOSS_ENTRY_NOT_RECEIVED(stream_not_pushed)
    //  - 202: poolPropActive PUSHED via orderflow-journal (even though omitted from state-stream-frames.jsonl!) -> LOSS_NO_POSITIVE_EV (NOT stream_not_pushed!)
    //  - 203: touches poolQuaran -> LOSS_QUARANTINED_POOL
    //  - 204: touches poolUncovered -> LOSS_UNCOVERED_POOL
    //  - 205: submitted mev-blocker victim vH(5) -> COMPETITION_LOST_ATOMIC in prev, WE_WON in curr
    const makeClosedLoopTx = (blkNum: number, secondPool: string, sender: string, bribeWei: bigint) => ({
      tx: { hash: wH(blkNum - 200), from: sender, to: botTo, input: "0xabcdef01", value: "0x0" },
      receipt: {
        transactionHash: wH(blkNum - 200),
        transactionIndex: blkNum === 205 || blkNum === 202 ? "0x1" : "0x0",
        blockNumber: `0x${blkNum.toString(16)}`,
        from: sender,
        to: botTo,
        status: "0x1",
        gasUsed: "0x40000",
        effectiveGasPrice: "0x1dcd6500",
        logs: [
          { address: poolActive, topics: [SWAP_TOPIC], data: "0x" },
          { address: WETH, topics: [TRANSFER_TOPIC, pad32(botTo), pad32(poolActive)], data: amt32(10_000_000_000_000_000_000n) },
          { address: USDC, topics: [TRANSFER_TOPIC, pad32(poolActive), pad32(botTo)], data: amt32(30_000_000_000n) },
          { address: USDC, topics: [TRANSFER_TOPIC, pad32(botTo), pad32(secondPool)], data: amt32(30_000_000_000n) },
          { address: WETH, topics: [TRANSFER_TOPIC, pad32(secondPool), pad32(botTo)], data: amt32(10_000_000_000_000_000_000n + bribeWei * 2n) },
        ],
      },
      trace: {
        txHash: wH(blkNum - 200),
        result: {
          type: "CALL",
          from: sender,
          to: botTo,
          input: "0xabcdef01",
          calls: [
            { type: "CALL", from: botTo, to: poolActive, input: "0x128acb080000" },
            { type: "CALL", from: botTo, to: secondPool, input: "0x9908fc8b0000" },
            { type: "CALL", from: botTo, to: titanMiner, value: `0x${bribeWei.toString(16)}` },
          ],
        },
      },
    });

    const makeRpc = (ourWin205: boolean): GapReportRpcCall => async (method, params) => {
      if (method === "eth_simulateV1") {
        // Parent block = blockNumber - 1; blocks 202 (PropAMM feeder backrun) & 205 (MEV-Blocker victim backrun)
        // revert when simulated alone at top-of-block, proving true canonical BACKRUN under Replay-Gross-10%.
        const req = params[0] as { blockStateCalls?: Array<{ blockOverrides?: { number?: string } }> };
        const simBlk = Number(BigInt(String(req?.blockStateCalls?.[0]?.blockOverrides?.number ?? "0x0")));
        if (simBlk === 202 || simBlk === 205) {
          return [{ calls: [{ status: "0x0", logs: [] }] }];
        }
        return [{ calls: [{ status: "0x1", logs: [] }] }];
      }
      const blkNum = Number(BigInt(String(params[0])));
      const secondPool =
        blkNum === 203 ? poolQuaran : blkNum === 204 ? poolUncovered : poolPropActive;
      const sender =
        ourWin205 && blkNum === 205 ? ourWallet : `0x20${String(blkNum).padStart(38, "0")}`;
      const bribe = BigInt(blkNum - 199) * 1_000_000_000_000_000n;
      const arb = makeClosedLoopTx(blkNum, secondPool, sender, bribe);
      const precedingTx =
        blkNum === 205
          ? {
              tx: { hash: vH(5), from: "0x1000000000000000000000000000000000000005", to: poolActive, input: "0x128acb08", value: "0x0" },
              receipt: {
                transactionHash: vH(5),
                transactionIndex: "0x0",
                blockNumber: `0x${blkNum.toString(16)}`,
                from: "0x1000000000000000000000000000000000000005",
                to: poolActive,
                status: "0x1",
                gasUsed: "0x30000",
                effectiveGasPrice: "0x1dcd6500",
                logs: [{ address: poolActive, topics: [SWAP_TOPIC], data: "0x" }],
              },
              trace: { txHash: vH(5), result: { type: "CALL", to: poolActive, input: "0x128acb08" } },
            }
          : blkNum === 202
            ? {
                tx: { hash: vH(2), from: "0x1000000000000000000000000000000000000002", to: poolPropActive, input: "0xfeed0001", value: "0x0" },
                receipt: {
                  transactionHash: vH(2),
                  transactionIndex: "0x0",
                  blockNumber: `0x${blkNum.toString(16)}`,
                  from: "0x1000000000000000000000000000000000000002",
                  to: poolPropActive,
                  status: "0x1",
                  gasUsed: "0x20000",
                  effectiveGasPrice: "0x1dcd6500",
                  logs: [],
                },
                trace: { txHash: vH(2), result: { type: "CALL", to: poolPropActive, input: "0xfeed0001" } },
              }
            : null;

      if (method === "eth_getBlockByNumber") {
        return {
          number: `0x${blkNum.toString(16)}`,
          miner: titanMiner,
          baseFeePerGas: "0x1dcd6500",
          transactions: precedingTx ? [precedingTx.tx, arb.tx] : [arb.tx],
        };
      }
      if (method === "eth_getBlockReceipts") {
        return precedingTx ? [precedingTx.receipt, arb.receipt] : [arb.receipt];
      }
      if (method === "debug_traceBlockByNumber") {
        return precedingTx ? [precedingTx.trace, arb.trace] : [arb.trace];
      }
      throw new Error(`unexpected RPC ${method}`);
    };

    const prodPolicy = await loadProductionFamilyCallFoldingPolicy();
    const prevReport = await buildLiveRunGapReport({
      spec: runPrev,
      rpcCall: makeRpc(false),
      foldingPolicy: prodPolicy,
    });
    const currReport = await buildLiveRunGapReport({
      spec: runCurr,
      rpcCall: makeRpc(true),
      foldingPolicy: prodPolicy,
    });

    assert.equal(prevReport.blocksScanned, 6);
    assert.equal(prevReport.pricedAddressSource, "legacy-frames-union-journal");
    assert.equal(prevReport.stateStreamPushedBlocksCovered, 3, "must cover frames blk 200+201 AND journal blk 202");
    assert.equal(prevReport.orderflowFunnel.metadataRecordsFiltered, 3, "head_observed + block_window_sealed + state_stream_address_observed");
    assert.equal(prevReport.orderflowFunnel.totalUniqueTxsSeen, 1);
    assert.equal(prevReport.orderflowFunnel.totalMined, 1);

    // Check mutually-exclusive unified gapVerdicts on prevReport:
    assert.equal(prevReport.byGapVerdict.LOSS_QUARANTINED_POOL.count, 1, "blk 203 -> LOSS_QUARANTINED_POOL");
    assert.equal(prevReport.byGapVerdict.LOSS_UNCOVERED_POOL.count, 1, "blk 204 -> LOSS_UNCOVERED_POOL");
    assert.equal(prevReport.byGapVerdict.LOSS_ENTRY_NOT_RECEIVED.count, 2, "blk 200 blind_window + blk 201 stream_not_pushed");
    assert.equal(prevReport.byGapVerdict.LOSS_ENTRY_NOT_RECEIVED.subTagCounts?.blind_window, 1);
    assert.equal(prevReport.byGapVerdict.LOSS_ENTRY_NOT_RECEIVED.subTagCounts?.stream_not_pushed, 1);
    // CRITICAL #27 & #29 + zero-conflict canonical strategy verification:
    //  - blk 200 is txIndex=0 (profitable at top-of-block) AND poolPropActive was pushed in state-stream-frames.jsonl:
    //    canonical strategyKind MUST remain BLOCKSCAN (State-Stream logs NEVER flip BLOCKSCAN -> BACKRUN!).
    const blk200Opp = prevReport.opportunities.find((o) => o.blockNumber === 200);
    assert(blk200Opp);
    assert.equal(blk200Opp.strategyKind, "BLOCKSCAN", "block-top profitable tx MUST stay BLOCKSCAN even with State-Stream push");
    assert.deepEqual(blk200Opp.backrunTriggerSources, []);
    assert.equal(blk200Opp.streamPushedForPool, true);
    //  - blk 202 (same-block PropAMM feeder backrun, omitted from 32 MiB frames cap, pushed in orderflow-journal) is BACKRUN + ["state-stream"]!
    const blk202Opp = prevReport.opportunities.find((o) => o.blockNumber === 202);
    assert(blk202Opp);
    assert.equal(blk202Opp.strategyKind, "BACKRUN");
    assert.deepEqual(blk202Opp.backrunTriggerSources, ["state-stream"]);
    assert.equal(blk202Opp.streamPushedForPool, true, "journal state_stream_address_observed must prevent false stream_not_pushed");
    assert.equal(blk202Opp.gapVerdict, "LOSS_NO_POSITIVE_EV");
    //  - blk 205 (hybrid Bucket B: mev-blocker victim + state-stream PropAMM pool) carries BOTH tags!
    const blk205Opp = prevReport.opportunities.find((o) => o.blockNumber === 205 && o.txHash === wH(5));
    assert(blk205Opp);
    assert.equal(blk205Opp.strategyKind, "BACKRUN");
    assert.deepEqual(blk205Opp.backrunTriggerSources, ["mev-blocker", "state-stream"]);
    assert.equal(prevReport.byGapVerdict.COMPETITION_LOST_ATOMIC.count, 1, "blk 205 -> COMPETITION_LOST_ATOMIC");
    assert.equal(prevReport.byGapVerdict.NO_BACKRUNNER_OBSERVED.count, 1, "unmined victim -> NO_BACKRUNNER_OBSERVED");
    assert.equal(prevReport.summary.atomicDenominator, 1, "NO_BACKRUNNER_OBSERVED excluded from AtomicWinRate denom");
    assert.equal(prevReport.summary.atomicWinRatePct, 0);

    // View filter verification (--strategy-kind / --backrun-source)
    assert.deepEqual(parseStrategyKindFilter("blockscan,BACKRUN"), ["BLOCKSCAN", "BACKRUN"]);
    assert.deepEqual(parseBackrunSourceFilter("mev-blocker,state-stream"), ["mev-blocker", "state-stream"]);
    assert.throws(() => parseStrategyKindFilter("BOGUS"));
    assert.throws(() => parseBackrunSourceFilter("bogus-src"));

    const mevBlockerOnly = await buildLiveRunGapReport({
      spec: runPrev,
      rpcCall: makeRpc(false),
      foldingPolicy: prodPolicy,
      strategyKinds: ["BACKRUN"],
      backrunSources: ["mev-blocker"],
    });
    assert.equal(mevBlockerOnly.summary.totalOpportunities, 2, "blk 205 + unmined mev-blocker submission");
    assert.equal(mevBlockerOnly.byBackrunSource["mev-blocker"].count, 2);

    // currReport fixes blk 200 blind_window & wins blk 205
    assert.equal(currReport.byGapVerdict.WE_WON.count, 1);
    assert.equal(currReport.summary.atomicWinRatePct, 100);
    assert.equal(currReport.byGapVerdict.LOSS_ENTRY_NOT_RECEIVED.subTagCounts?.blind_window ?? 0, 0);

    // Diff + formatted output + regression fixture export
    const diff = diffLiveRunGapReports(currReport, prevReport);
    assert.equal(diff.summaryDelta.weWonCount.delta, 1);
    assert.equal(diff.summaryDelta.atomicWinRatePct.delta, 100);
    assert.equal(diff.byGapVerdictDelta.LOSS_ENTRY_NOT_RECEIVED.deltaCount, -1);

    const formatted = formatLiveRunGapReport(currReport, diff);
    assert.match(formatted, /\[Slice 1a\] By strategyKind/);
    assert.match(formatted, /\[Slice 1b\] By backrunTriggerSource/);
    assert.match(formatted, /\[Slice 2\] By gapVerdict/);
    assert.match(formatted, /\[Compare Delta\]/);

    const fxPath = exportLiveRunRegressionFixture({
      outputPath: join(root, "regression-fixture.json"),
      report: prevReport,
      txHash: wH(5),
    });
    assert.equal(existsSync(fxPath), true);
    const fx = JSON.parse(readFileSync(fxPath, "utf8"));
    assert.equal(fx.schema, "live-run-regression-fixture/v2");
    assert.equal(fx.matches.length, 1);

    // Verify loadCatalogPoolStatusForRun standalone
    const statusMap = loadCatalogPoolStatusForRun({
      runInfo: { runDir: runPrev, releaseDir: null, runtimeInputDir: null, runtimeInputEdgeSha256: null },
    });
    assert.equal(statusMap.get(poolQuaran)?.quarantined, true);
    assert.equal(statusMap.get(poolActive)?.quarantined, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Step 3 (#30): Per-(streamName, targetBlock) deduplicated State-Stream pricedAddresses persisted into VictimFlightRecorder", () => {
  const root = mkdtempSync(join(tmpdir(), "mev-fr-ss-priced-"));
  try {
    const frDir = join(root, "flight-recorder");
    const rec = new VictimFlightRecorder({
      enabled: true,
      directory: frDir,
    });
    const rt = createNativeStateStreamRuntime(
      {
        runId: "fr-ss-priced",
        chainId: 1,
        enableNetwork: false,
        streams: [
          {
            streamName: "titan-eu",
            wsUrl: "wss://127.0.0.1:2/titan-eu",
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
        protectedAddresses: [],
      },
      { flightRecorder: rec },
    );
    const quoteA = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
    const poolA = "0x1111111111111111111111111111111111111111";
    const poolB = "0x2222222222222222222222222222222222222222";
    const poolC = "0x3333333333333333333333333333333333333333";
    const slot1 = "0x" + "01".repeat(32);

    const push = (seq: number, targetBlock: number, pricedAddresses: string[], tsMs: number) =>
      rt.ingestFramePayload(
        "titan-eu",
        JSON.stringify({
          venues: [
            {
              maker: "Stelaxis",
              quoteAddress: quoteA,
              blockNumber: targetBlock,
              slot: 1000 + targetBlock,
              timestamp: tsMs * 1_000_000,
              pricedAddresses,
              stateOverride: {
                [poolA]: { stateDiff: { [slot1]: "0x" + seq.toString(16).padStart(64, "0") } },
              },
            },
          ],
        }),
        tsMs,
      );

    try {
      // Block 301: 1st snapshot [poolA, poolB], 2nd duplicate [poolA, poolB], 3rd adds [poolC]
      push(1, 301, [poolA, poolB], 1_797_960_000_000);
      push(2, 301, [poolA, poolB], 1_797_960_000_100);
      push(3, 301, [poolA, poolC], 1_797_960_000_200);
      // Block 302 advances targetBlock -> poolA emitted fresh for 302
      push(4, 302, [poolA], 1_797_960_012_000);
    } finally {
      rt.stop();
    }
    // Routine S0/S1/S2 dropped frame still emits ZERO JSON payload
    rec.recordDroppedStage({
      targetBlock: 302,
      stageId: STAGE_ID.S2_QUEUE,
      source: "titan-eu",
      stallCode: STALL_CODE.DROP_PREEMPTED_IN_QUEUE,
      terminal: true,
      elapsedUs: 10,
      victimKey: "titan-eu:5",
    });

    rec.close({ buildIndex: true });
    const rawEvents = readFlightRecorderDir(frDir);
    const pricedEvents = rawEvents.filter((e) => e.stallCode === STALL_CODE.OK);
    const dropEvents = rawEvents.filter((e) => e.stallCode === STALL_CODE.DROP_PREEMPTED_IN_QUEUE);
    assert.ok(pricedEvents.length >= 3, "pricedAddress events persisted via Rust ws_stream intake");
    assert.equal(dropEvents.length, 1);
    assert.equal(dropEvents[0]!.payloadRaw.length, 0, "dropped frame remains zero-payload");

    const loaded = readLiveRunFlightRecorder(root);
    assert.equal(loaded.available, true);
    assert.deepEqual([...(loaded.stateStreamPricedAddressesByBlock.get(301) ?? [])].sort(), [poolA, poolB, poolC]);
    assert.deepEqual([...(loaded.stateStreamPricedAddressesByBlock.get(302) ?? [])].sort(), [poolA]);
    const stalls = summarizeFlightRecorderStalls(loaded.traces);
    assert.ok(stalls.totalTraces >= 1, "metadata pricedAddresses events excluded from stall count");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Boundary Gates Positive & Negative Counterexamples: [live-no-offline-analysis], [orderflow-observer-single-sink], [replay-no-hardcoded-protocol-wrappers]", () => {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const searcherDir = join(testDir, "..");

  // 1. [live-no-offline-analysis]
  const badFilename = executionBoundaryViolations("src/searcher/backrun/victim-replay-engine.ts", "export const x = 1;");
  assert(badFilename.some((v) => v.includes("[live-no-offline-analysis]")), "must block offline replay filename in backrun/");

  const badImport = executionBoundaryViolations(
    "src/searcher/runtime/foo.ts",
    `import { buildLiveRunGapReport } from "../live-run-gap-report.js"; export const f = buildLiveRunGapReport;`,
  );
  assert(badImport.some((v) => v.includes("[live-no-offline-analysis]")), "must block offline import in runtime/");

  const badTraceLiteral = executionBoundaryViolations(
    "src/searcher/backrun/victim-flight-recorder.ts",
    `export const m = "debug_traceBlockByNumber";`,
  );
  assert(badTraceLiteral.some((v) => v.includes("[live-no-offline-analysis]")), "must block debug_traceBlockByNumber in backrun/");

  const badParallelScript = liveNoOfflineAnalysisRepoViolations([{ relFromRepo: "scripts/replay-victim.mjs" }]);
  assert(badParallelScript.some((v) => v.includes("[live-no-offline-analysis]")), "must block scripts/replay-victim.mjs");

  const allowedLegacyExempt = executionBoundaryViolations(
    "src/searcher/backrun/state-stream-historical-replay.ts",
    `export function ok() { BuilderBundleExecutor(); }`,
  );
  assert.equal(
    allowedLegacyExempt.some((v) => v.includes("[live-no-offline-analysis]")),
    false,
    "unique legacy exemption backrun/state-stream-historical-replay.ts must remain allowed",
  );

  // 2. [orderflow-observer-single-sink]
  const badInlineObserver = executionBoundaryViolations(
    "src/searcher/runtime/sample-trigger.ts",
    `export function start() { return new FooCollector({ onOrderflowObserved: (ev) => console.log(ev) }); }`,
  );
  assert(badInlineObserver.some((v) => v.includes("[orderflow-observer-single-sink]")), "must block inline arrow onOrderflowObserved bypass");

  const goodObserver = executionBoundaryViolations(
    "src/searcher/runtime/sample-trigger.ts",
    `export function start() { const obs = createOrderflowObserver({ getCurrentHeadBlock: () => 1 }); return new FooCollector({ onOrderflowObserved: obs.onOrderflowObserved }); }`,
  );
  assert.equal(goodObserver.some((v) => v.includes("[orderflow-observer-single-sink]")), false);

  // Verify real runtime trigger files pass with 0 violations and >= 5 collector sites bound to createOrderflowObserver
  let collectorSites = 0;
  for (const rel of ["runtime/public-mempool-backrun-trigger.ts", "runtime/mev-blocker-backrun-trigger.ts"]) {
    const src = readFileSync(join(searcherDir, rel), "utf8");
    const v = executionBoundaryViolations(`src/searcher/${rel}`, src);
    assert.deepEqual(v, [], `${rel} must have 0 boundary violations`);
    const matches = src.match(/onOrderflowObserved\s*:/g) ?? [];
    collectorSites += matches.length;
  }
  assert(collectorSites >= 5, `expected >= 5 single-sink collector sites, got ${collectorSites}`);

  // 3. [replay-no-hardcoded-protocol-wrappers]
  const badPrefixArr = executionBoundaryViolations(
    "src/searcher/live-run-gap-report.ts",
    `const KNOWN_POOL_WRAPPER_PREFIXES = ["0xe8447019", "0x30a88bf8"] as const;`,
  );
  assert(badPrefixArr.some((v) => v.includes("[replay-no-hardcoded-protocol-wrappers]")), "must block hardcoded wrapper prefix array");

  const badStartsWith = executionBoundaryViolations(
    "src/searcher/competitor-triage.ts",
    `export const isWrap = (a: string) => a.startsWith("0xe8447019");`,
  );
  assert(badStartsWith.some((v) => v.includes("[replay-no-hardcoded-protocol-wrappers]")), "must block startsWith hex prefix matching");

  const badPropAmmSelector = executionBoundaryViolations(
    "src/searcher/live-run-gap-report.ts",
    `export const sel = "0x9908fc8b";`,
  );
  assert(badPropAmmSelector.some((v) => v.includes("[replay-no-hardcoded-protocol-wrappers]")), "must block hardcoded PropAMM selector");

  // Verify real replay/triage/gap-report files pass with 0 [replay-no-hardcoded-protocol-wrappers] violations
  for (const rel of [
    "competitor-triage.ts",
    "live-run-gap-report.ts",
    "live-run-victim-selector.ts",
    "live-dryrun-replay-cli.ts",
  ]) {
    const src = readFileSync(join(searcherDir, rel), "utf8");
    const v = executionBoundaryViolations(`src/searcher/${rel}`, src);
    const wrapperV = v.filter((x) => x.includes("[replay-no-hardcoded-protocol-wrappers]"));
    assert.deepEqual(wrapperV, [], `${rel} must have 0 hardcoded protocol wrapper violations`);
  }

  // Astra P0 #14 hardening regressions:
  // (a) method shorthand `{ onOrderflowObserved(ev) {} }` and direct `orderflowJournal.recordTxEvent(...)` blocked
  const badMethodObserver = executionBoundaryViolations(
    "src/searcher/runtime/sample-trigger.ts",
    `export function start() { return new FooCollector({ onOrderflowObserved(ev: any) { console.log(ev); } }); }`,
  );
  assert(
    badMethodObserver.some((v) => v.includes("[orderflow-observer-single-sink]")),
    "must block method shorthand onOrderflowObserved bypass",
  );
  const badDirectRecordTx = executionBoundaryViolations(
    "src/searcher/runtime/sample-trigger.ts",
    `export function start(j: any, ev: any) { j.recordTxEvent(100, ev); }`,
  );
  assert(
    badDirectRecordTx.some((v) => v.includes("[orderflow-observer-single-sink]")),
    "must block direct recordTxEvent call in runtime/*-trigger.ts",
  );
  // (b) trace_transaction & trace_replayTransaction blocked in Live
  const badTraceTx = executionBoundaryViolations(
    "src/searcher/runtime/sample-trigger.ts",
    `export const m = "trace_transaction"; export const m2 = "trace_replayTransaction";`,
  );
  assert(badTraceTx.some((v) => v.includes("trace_transaction")), "must block trace_transaction in Live");
  assert(badTraceTx.some((v) => v.includes("trace_replayTransaction")), "must block trace_replayTransaction in Live");
  // (c) live-run-victim-selector.ts guarded by [replay-no-hardcoded-protocol-wrappers]
  const badSelectorWrapper = executionBoundaryViolations(
    "src/searcher/live-run-victim-selector.ts",
    `const KNOWN_POOL_WRAPPER_PREFIXES = ["0xe8447019"] as const;`,
  );
  assert(
    badSelectorWrapper.some((v) => v.includes("[replay-no-hardcoded-protocol-wrappers]")),
    "must guard live-run-victim-selector.ts against hardcoded wrappers",
  );
});

test("Astra P0 #11 & #13: zero-payload S0/S1/S2 prefix lookup & strict FamilyCallFoldingPolicy", async () => {
  // #11: Zero-payload admission/pre-queue drop has only 20-byte `victim_key_prefix` (42 chars) in SQLite.
  // `lookupFlightRecorderTrace(fr, full66CharTxHash)` MUST still resolve it!
  const root = mkdtempSync(join(tmpdir(), "vfr-prefix-p0-11-"));
  try {
    const frDir = join(root, "flight-recorder");
    const rec = new VictimFlightRecorder({ directory: frDir, releaseCommit: "test" });
    const fullTxHash = `0x${"ab".repeat(20)}${"cd".repeat(12)}`;
    const obs = createOrderflowObserver({
      flightRecorder: rec,
      getCurrentHeadBlock: () => 26_685_410,
    });
    obs.onOrderflowObserved({
      kind: "tx_filtered_drop",
      source: "mev-blocker",
      txHash: fullTxHash,
      dropReason: "unmatched_address",
      seenAtMs: 1_766_000_000_000,
    });
    rec.flush();
    rec.close();
    buildFlightRecorderSqliteIndex(frDir);

    const loaded = readLiveRunFlightRecorder(root);
    assert.equal(loaded.available, true);
    const trace = lookupFlightRecorderTrace(loaded, fullTxHash);
    assert.ok(trace, "zero-payload S1 drop MUST be found via 20-byte victimKeyPrefix index");
    assert.equal(trace!.source, "mev-blocker");
    assert.equal(trace!.stallCode, STALL_CODE.DROP_ADMIT_UNMATCHED_TO);
    assert.equal(trace!.victimKeyPrefix, fullTxHash.slice(0, 42));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // #13a: Unrelated unadapted outer call must NOT fold an inner conversion edge just because innerSel
  // appears in another family's `internalSubSelectors`.
  const policy: FamilyCallFoldingPolicy = Object.freeze({
    wrapperTargets: new Set<string>(),
    statelessRouters: new Set<string>(),
    internalSubSelectorsByFamily: new Map([["0xe24f0884", new Set(["0x171755b1"])]]),
    allInternalSubSelectors: new Set(["0x171755b1"]),
    wrapperTargetsByAddress: new Map(),
  });
  const unadaptedOuter = {
    callPath: "0,1",
    source: "unadapted-router",
    selectorLiveStatus: "UNADAPTED",
    selector: "0xdeadbeef",
  };
  const innerConversion = {
    callPath: "0,1,0",
    source: "live-family-discovery",
    selectorLiveStatus: "UNADAPTED",
    selector: "0x171755b1",
  };
  const kept = filterSubsumedNestedConversionEdges(
    [unadaptedOuter, innerConversion],
    [],
    new Set(),
    policy,
  );
  assert.equal(
    kept.length,
    2,
    "unrelated unadapted outer call MUST NOT fold inner edge matching another family's internalSubSelectors",
  );
  // Conversely, when outer IS the declaring family `0xe24f0884`, inner `0x171755b1` IS folded.
  const declaringOuter = { ...unadaptedOuter, selector: "0xe24f0884" };
  const folded = filterSubsumedNestedConversionEdges(
    [declaringOuter, innerConversion],
    [],
    new Set(),
    policy,
  );
  assert.equal(folded.length, 1);
  assert.equal(folded[0]!.selector, "0xe24f0884");

  // #13b: Production `loadProductionFamilyCallFoldingPolicy()` MUST pass `PRODUCTION_INFRA_ACTION_ADAPTER_IDS`
  // and succeed with zero silent family drops (assertCompleteProductionFamilyLoad).
  const prodPolicy = await loadProductionFamilyCallFoldingPolicy();
  assert.ok(prodPolicy.wrapperTargets.size >= 4);
  assert.ok(prodPolicy.internalSubSelectorsByFamily.size >= 2);
});

test("Double-blind 7b71de09 regressions: CoW/passive-user/zero-gross-cb excluded, multi-dust ETH arb kept, zero-net router/flashloan not uncovered", () => {
  const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
  const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
  const COW_TRADE_TOPIC = "0xa07a543ab8a018198e99ca0184c93fe9050a79400a0a723441f84de1d972cc17";
  const pad32 = (addr: string) => `0x${addr.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
  const amt32 = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`;
  const botFrom = "0x1111111111111111111111111111111111111111";
  const botTo = "0x2222222222222222222222222222222222222222";
  const poolA = "0x3333333333333333333333333333333333333333";
  const poolB = "0x4444444444444444444444444444444444444444";
  const passiveUser = "0x5555555555555555555555555555555555555555";
  const miner = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";

  // 1. Multi-token positive dust alongside positive ETH gross profit (e.g. 26685496#66 / 26685487#1) => TRUE
  const multiDustLogs = [
    { address: poolA, topics: [SWAP_TOPIC], data: "0x" },
    { address: WETH, topics: [TRANSFER_TOPIC, pad32(botTo), pad32(poolA)], data: amt32(10n * 10n ** 18n) },
    { address: USDC, topics: [TRANSFER_TOPIC, pad32(poolA), pad32(botTo)], data: amt32(30_000_000_000n) },
    { address: USDC, topics: [TRANSFER_TOPIC, pad32(botTo), pad32(poolB)], data: amt32(29_999_998_500n) },
    { address: DAI, topics: [TRANSFER_TOPIC, pad32(poolB), pad32(botTo)], data: amt32(5_000_000_000_000n) },
    { address: WETH, topics: [TRANSFER_TOPIC, pad32(poolB), pad32(botTo)], data: amt32(10_008_000_000_000_000_000n) },
  ];
  assert.equal(
    isStrictClosedLoopAtomicFromReceiptAndTrace({
      txFrom: botFrom,
      txTo: botTo,
      txIndex: 1,
      status: "0x1",
      receiptLogs: multiDustLogs,
      callTrace: { type: "CALL", from: botFrom, to: botTo, calls: [{ type: "CALL", from: botTo, to: poolA }, { type: "CALL", from: botTo, to: poolB }] },
      blockMiner: miner,
      priorBlockReceipts: [],
    }),
    true,
    "multi-token positive dust with positive ETH profit MUST remain strict closed-loop atomic",
  );

  // 2. CoW GPv2Settlement Trade event => FALSE
  assert.equal(
    isStrictClosedLoopAtomicFromReceiptAndTrace({
      txFrom: botFrom,
      txTo: botTo,
      txIndex: 1,
      status: "0x1",
      receiptLogs: [...multiDustLogs, { address: botTo, topics: [COW_TRADE_TOPIC], data: "0x" }],
      callTrace: { type: "CALL", from: botFrom, to: botTo, calls: [{ type: "CALL", from: botTo, to: poolA }, { type: "CALL", from: botTo, to: poolB }] },
      blockMiner: miner,
      priorBlockReceipts: [],
    }),
    false,
    "CoW Protocol Trade user-intent settlement MUST be excluded",
  );

  // 3. One-sided passive user outflow (e.g. 1inch Fusion 26685422#129) => FALSE
  const fusionLogs = [
    { address: poolA, topics: [SWAP_TOPIC], data: "0x" },
    { address: WETH, topics: [TRANSFER_TOPIC, pad32(passiveUser), pad32(poolA)], data: amt32(100n * 10n ** 18n) },
    { address: USDC, topics: [TRANSFER_TOPIC, pad32(poolA), pad32(poolB)], data: amt32(300_000_000_000n) },
    { address: DAI, topics: [TRANSFER_TOPIC, pad32(poolB), pad32(botTo)], data: amt32(30_000_000_000_000_000_000n) },
  ];
  assert.equal(
    isStrictClosedLoopAtomicFromReceiptAndTrace({
      txFrom: botFrom,
      txTo: botTo,
      txIndex: 1,
      status: "0x1",
      receiptLogs: fusionLogs,
      callTrace: { type: "CALL", from: botFrom, to: botTo, calls: [{ type: "CALL", from: botTo, to: poolA }, { type: "CALL", from: botTo, to: poolB }] },
      blockMiner: miner,
      priorBlockReceipts: [],
    }),
    false,
    "one-sided passive external user outflow MUST be excluded",
  );

  // 4. 1-way LP withdrawal / Burn (e.g. 26685404#37: +ETH & +ERC20 with 0 bidirectional swap pools) => FALSE
  const lpWithdrawLogs = [
    { address: poolA, topics: ["0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c"], data: "0x" },
    { address: poolB, topics: ["0x70935338e69775456a85ddef226c395fb668b63fa0115f5f00610b708afe119d"], data: "0x" },
    { address: WETH, topics: [TRANSFER_TOPIC, pad32(poolA), pad32(botFrom)], data: amt32(13n * 10n ** 18n) },
    { address: USDC, topics: [TRANSFER_TOPIC, pad32(poolA), pad32(botFrom)], data: amt32(5_000_000_000n) },
  ];
  assert.equal(
    isStrictClosedLoopAtomicFromReceiptAndTrace({
      txFrom: botFrom,
      txTo: botTo,
      txIndex: 1,
      status: "0x1",
      receiptLogs: lpWithdrawLogs,
      callTrace: { type: "CALL", from: botFrom, to: botTo, calls: [{ type: "CALL", from: botTo, to: poolA }] },
      blockMiner: miner,
      priorBlockReceipts: [],
    }),
    false,
    "one-way LP withdrawal without bidirectional swap venues MUST be excluded",
  );

  // 5. Sub-contract coinbase bribe on closed-loop multi-pool arb (e.g. 26685446#86) => TRUE
  const helper = "0x6666666666666666666666666666666666666666";
  const subContractBribeLogs = [
    { address: poolA, topics: [SWAP_TOPIC], data: "0x" },
    { address: WETH, topics: [TRANSFER_TOPIC, pad32(helper), pad32(poolA)], data: amt32(10n * 10n ** 18n) },
    { address: USDC, topics: [TRANSFER_TOPIC, pad32(poolA), pad32(helper)], data: amt32(30_000_000_000n) },
    { address: USDC, topics: [TRANSFER_TOPIC, pad32(helper), pad32(poolB)], data: amt32(30_000_000_000n) },
    { address: WETH, topics: [TRANSFER_TOPIC, pad32(poolB), pad32(helper)], data: amt32(10n * 10n ** 18n) },
  ];
  assert.equal(
    isStrictClosedLoopAtomicFromReceiptAndTrace({
      txFrom: botFrom,
      txTo: botTo,
      txIndex: 1,
      status: "0x1",
      receiptLogs: subContractBribeLogs,
      callTrace: {
        type: "CALL",
        from: botFrom,
        to: botTo,
        calls: [
          {
            type: "CALL",
            from: botTo,
            to: helper,
            calls: [
              { type: "CALL", from: helper, to: poolA },
              { type: "CALL", from: helper, to: poolB },
              { type: "CALL", from: helper, to: miner, value: "0x718193d4e0e" },
            ],
          },
        ],
      },
      blockMiner: miner,
      priorBlockReceipts: [],
    }),
    true,
    "closed-loop multi-pool arb paying coinbase bribe via child helper contract MUST be admitted",
  );
});

test("Audit Regression: Zero-conflict BLOCKSCAN classification with State-Stream push, sibling stream dedup, victimMode filtering, and standalone MEV-Blocker FlightRecorder", async () => {
  const root = mkdtempSync(join(tmpdir(), "mev-audit-unify-"));
  try {
    const runNoPush = join(root, "runs", "run-no-push");
    const runWithPush = join(root, "runs", "run-with-push");
    mkdirSync(runNoPush, { recursive: true });
    mkdirSync(runWithPush, { recursive: true });

    const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
    const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
    const SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
    const pad32 = (addr: string) => `0x${addr.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
    const amt32 = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`;

    const titanMiner = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";
    const ourWallet = "0x7777777777777777777777777777777777777777";
    const botFrom = "0x2000000000000000000000000000000000000001";
    const botTo = "0x8888888888888888888888888888888888888888";
    const poolA = "0x11b815efb8f581194ae79006d24e0d814b7697f6";
    const poolB = "0x5555555555555555555555555555555555555555";
    const arbHash = "0x" + "cc".repeat(32);
    const dummyPreHash = "0x" + "dd".repeat(32);
    const bribe = 2_000_000_000_000_000n;

    const writeArtifacts = (dir: string, withStreamPush: boolean) => {
      writeFileSync(join(dir, "permit.json"), JSON.stringify({ status: "stopped", mode: "backrun", wallet: ourWallet, firstTargetBlock: 300, lastTargetBlock: 300 }));
      writeFileSync(join(dir, "window.json"), JSON.stringify({ activated: true, from: 300, to: 300 }));
      writeFileSync(join(dir, "sql-live-input.json"), JSON.stringify([{ target: poolA, selector: "0x128acb08" }, { target: poolB, selector: "0x9908fc8b" }]));
      // Two sibling state-stream submissions (`titan-eu` and `bombora`) targeting block 300 on the SAME pools!
      writeFileSync(
        join(dir, "state-stream-shadow.jsonl"),
        [
          JSON.stringify({ signalId: "ss-titan-300", streamName: "titan-eu", targetBlock: 300, coinbaseBidWei: "500000000000000", expectedGrossProfitWei: "800000000000000", gasUsed: "200000", edgeIds: [`sql:0x9908fc8b:${poolB}`] }),
          JSON.stringify({ signalId: "ss-bombora-300", streamName: "bombora", targetBlock: 300, coinbaseBidWei: "700000000000000", expectedGrossProfitWei: "900000000000000", gasUsed: "200000", edgeIds: [`sql:0x9908fc8b:${poolB}`] }),
        ].join("\n") + "\n",
      );
      if (withStreamPush) {
        writeFileSync(
          join(dir, "state-stream-frames.jsonl"),
          JSON.stringify({ parentBlock: 299, frame: { targetBlock: 300, pricedAddresses: [poolB] } }) + "\n",
        );
      }
    };
    writeArtifacts(runNoPush, false);
    writeArtifacts(runWithPush, true);

    const arbLogs = [
      { address: poolA, topics: [SWAP_TOPIC], data: "0x" },
      { address: WETH, topics: [TRANSFER_TOPIC, pad32(botTo), pad32(poolA)], data: amt32(10n * 10n ** 18n) },
      { address: USDC, topics: [TRANSFER_TOPIC, pad32(poolA), pad32(botTo)], data: amt32(30_000_000_000n) },
      { address: USDC, topics: [TRANSFER_TOPIC, pad32(botTo), pad32(poolB)], data: amt32(30_000_000_000n) },
      { address: WETH, topics: [TRANSFER_TOPIC, pad32(poolB), pad32(botTo)], data: amt32(10n * 10n ** 18n + bribe * 2n) },
    ];
    const mockRpc: GapReportRpcCall = async (method, params) => {
      if (method === "eth_simulateV1") {
        // Identical gross profit at block top (0% gain) -> canonical BLOCKSCAN!
        return [{ calls: [{ status: "0x1", logs: arbLogs }] }];
      }
      if (method === "eth_getBlockByNumber") {
        return {
          number: "0x12c",
          miner: titanMiner,
          baseFeePerGas: "0x1dcd6500",
          transactions: [
            { hash: dummyPreHash, from: "0x1000000000000000000000000000000000000099", to: poolB, input: "0x12345678", value: "0x0" },
            { hash: arbHash, from: botFrom, to: botTo, input: "0xabcdef01", value: "0x0" },
          ],
        };
      }
      if (method === "eth_getBlockReceipts") {
        return [
          { transactionHash: dummyPreHash, transactionIndex: "0x0", blockNumber: "0x12c", from: "0x1000000000000000000000000000000000000099", to: poolB, status: "0x1", gasUsed: "0x20000", effectiveGasPrice: "0x1dcd6500", logs: [] },
          { transactionHash: arbHash, transactionIndex: "0x1", blockNumber: "0x12c", from: botFrom, to: botTo, status: "0x1", gasUsed: "0x40000", effectiveGasPrice: "0x1dcd6500", logs: arbLogs },
        ];
      }
      if (method === "debug_traceBlockByNumber") {
        return [
          { txHash: dummyPreHash, result: { type: "CALL", to: poolB, input: "0x12345678" } },
          {
            txHash: arbHash,
            result: {
              type: "CALL",
              from: botFrom,
              to: botTo,
              calls: [
                { type: "CALL", from: botTo, to: poolA, input: "0x128acb080000" },
                { type: "CALL", from: botTo, to: poolB, input: "0x9908fc8b0000" },
                { type: "CALL", from: botTo, to: titanMiner, value: `0x${bribe.toString(16)}` },
              ],
            },
          },
        ];
      }
      throw new Error(`unexpected RPC ${method}`);
    };

    const prodPolicy = await loadProductionFamilyCallFoldingPolicy();
    const rNoPush = await buildLiveRunGapReport({ spec: runNoPush, rpcCall: mockRpc, foldingPolicy: prodPolicy });
    const rWithPush = await buildLiveRunGapReport({ spec: runWithPush, rpcCall: mockRpc, foldingPolicy: prodPolicy });

    // 1. Exact auditor counterexample: adding a State-Stream push MUST NOT flip BLOCKSCAN -> BACKRUN!
    assert.equal(rNoPush.opportunities.length, 1, "sibling streams must merge into 1 unique txHash row");
    assert.equal(rWithPush.opportunities.length, 1, "sibling streams must merge into 1 unique txHash row");
    assert.equal(rNoPush.opportunities[0]!.strategyKind, "BLOCKSCAN");
    assert.equal(rWithPush.opportunities[0]!.strategyKind, "BLOCKSCAN");
    assert.deepEqual(rWithPush.opportunities[0]!.backrunTriggerSources, []);
    assert.equal(rWithPush.opportunities[0]!.streamPushedForPool, true);

    // 2. Sibling stream deduplication: builder payment counted ONCE, primary bid = max(500u, 700u) = 700u!
    assert.equal(rWithPush.summary.totalPaymentWei, bribe.toString(), "builder payment MUST NOT be double-counted");
    assert.equal(rWithPush.opportunities[0]!.ourBidWei, "700000000000000");

    // 3. victimMode="bundled" respects submission scope cleanly
    const rBundled = await buildLiveRunGapReport({
      spec: runWithPush,
      rpcCall: mockRpc,
      foldingPolicy: prodPolicy,
      victimMode: "bundled",
    });
    assert.equal(rBundled.opportunities.length, 1);

    // 4. Standalone MEV-Blocker trigger wires recordVictimEvaluation + S9_SIGN_WIRE + recordDroppedStage
    const mevTriggerSrc = readFileSync(
      new URL("../runtime/mev-blocker-backrun-trigger.ts", import.meta.url),
      "utf8",
    );
    assert.match(mevTriggerSrc, /recordVictimEvaluation\(/);
    assert.match(mevTriggerSrc, /recordDroppedStage\(/);
    assert.match(mevTriggerSrc, /STAGE_ID\.S9_SIGN_WIRE/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
