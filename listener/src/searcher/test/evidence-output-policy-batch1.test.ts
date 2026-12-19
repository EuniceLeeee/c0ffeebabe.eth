import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { serialize } from "node:v8";
import { createHash } from "node:crypto";
import { Transaction, keccak256 } from "ethers";
import type { CompetitorTriageRecord } from "../competitor-triage.js";
import type { LoadedTouchBindingsTable } from "../parquet-edge-touch-bindings.js";
import {
  createReplayDryRunBackrunChannel,
  type ReplayDryRunBackrunChannelKind,
} from "../runtime/backrun-victim-runtime.js";
import { liveLaneForRecord } from "../live-dryrun-replay-cli.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import {
  encodeOrderflowRecord,
  indexOrderflowWindowFile,
  appendOrderflowBlockIntegritySeals,
  indexOrderflowWindowRecords,
  ObservedOrderflowJournal,
  ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED,
  ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
  readOrderflowWindowFileWithIntegrity,
} from "../orderflow/observed-orderflow-journal.js";
import {
  buildValidatedReplayAnalysisReport,
  evaluateReplayOrderflowEvidence,
  extractReplayStateStreamEvidenceKeys,
  HISTORICAL_REPLAY_ANALYSIS_REPORT_SCHEMA,
  parseStateStreamShadowJsonl,
  persistOrderflowJournalCloseReceipt,
  summarizeStateStreamShadowClues,
} from "../orderflow/orderflow-evidence.js";
import {
  loadLiveRunOrderflowIndex,
  readStateStreamShadowCluesForRun,
} from "../live-run-victim-selector.js";
import {
  replayHistoricalStateStream,
  type HistoricalStateStreamReplayBundle,
} from "../backrun/state-stream-historical-replay.js";
import { createProductionRuntime } from "../production-runtime.js";
import { createReplayRuntimeEnvironment } from "../runtime/runtime-environment.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const EXPORTER_SCRIPT = join(REPO_ROOT, "scripts", "export-live-readonly-snapshot.mjs");

const POOL_PAMM = "0x1111111111111111111111111111111111111111";
const ORACLE_FEEDER = "0xda7afeed02000000000000000000000000000001";
const PURE_CALL_TARGET = "0x2222222222222222222222222222222222222222";
const GENERIC_ROUTER = "0x3333333333333333333333333333333333333333";
const TOKEN_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const ORACLE_SEL = "0x9908fc8b";
const NON_ORACLE_SEL = "0x128acb08";
const HASH_PARENT = "0x" + "11".repeat(32);
const HASH_TARGET = "0x" + "22".repeat(32);
const HASH_VICTIM = "0x" + "aa".repeat(32);

function makeTriageRecord(overrides: Partial<CompetitorTriageRecord> = {}): CompetitorTriageRecord {
  return Object.freeze({
    schema: "competitor-triage/v1",
    txHash: "0x" + "cc".repeat(32),
    blockNumber: 26640806,
    txIndex: 1,
    txFrom: "0x4444444444444444444444444444444444444444",
    txTo: "0x5555555555555555555555555555555555555555",
    strategyKind: "BACKRUN",
    backrunSubkind: "BACKRUN_PRIMARY",
    exclusionReason: null,
    exclusionDetail: null,
    victimTxHash: HASH_VICTIM,
    victimTxIndex: 0,
    victimTxTo: ORACLE_FEEDER,
    causalMethod: "prestate-write-intersection",
    replayTargetBlock: 26640806,
    prefixThroughIndex: 0,
    prefixTxIndices: [0],
    prefixMode: "sparse-edge-touch",
    ethWethGrossWei: "1000000000000000",
    coinbaseInternalBribeWei: "900000000000000",
    gasUsed: "150000",
    baseFeeCostWei: "10000000000000",
    priorityFeeCostWei: "0",
    profitMode: "ETH_WETH",
    cycleClosed: true,
    uncapturedCalls: [],
    legs: [
      {
        pool: POOL_PAMM,
        selector: ORACLE_SEL,
        tokenIn: TOKEN_A,
        tokenOut: TOKEN_B,
      },
    ],
    coverage: {
      allCovered: true,
      readyEdgeCount: 1,
      legs: [
        {
          pool: POOL_PAMM,
          selector: ORACLE_SEL,
          tokenIn: TOKEN_A,
          tokenOut: TOKEN_B,
          status: "ADAPTED_DISCOVERED",
          matchedEdgeIds: ["edge:pamm:1"],
        },
      ],
    } as unknown as CompetitorTriageRecord["coverage"],
    ...overrides,
  });
}

function makeMockTouchBindings(): LoadedTouchBindingsTable {
  return {
    schemaVersion: 1,
    header: {} as LoadedTouchBindingsTable["header"],
    rows: [],
    sqlExtraPoolTouches: new Map([
      [
        "edge:pamm:1",
        [
          {
            poolAddress: ORACLE_FEEDER,
            activity: { on: ["call-target", "log-emitter", "oracle"], assets: [] },
          },
          {
            poolAddress: PURE_CALL_TARGET,
            activity: { on: ["call-target"], assets: [] },
          },
        ],
      ],
      [
        "edge:pamm:other-direction",
        [
          {
            poolAddress: "0x9999999999999999999999999999999999999999",
            activity: { on: ["call-target", "oracle"], assets: [] },
          },
        ],
      ],
    ]),
    quarantinedEdgeKeys: new Set(),
    extraResourceKeysByEdgeKey: new Map(),
  };
}

test("Batch 1 A1: Evidence query strictly separates priced_pool, verified_touch_oracle, pure call-target, and coincidental victimTxTo", () => {
  const touchBindings = makeMockTouchBindings();
  const oracleSels = new Set([ORACLE_SEL]);
  const rec = makeTriageRecord({ victimTxTo: GENERIC_ROUTER });

  const keys = extractReplayStateStreamEvidenceKeys({
    triageRecord: rec,
    touchBindings,
    oracleTouchSelectors: oracleSels,
  });
  assert.deepEqual(keys.pricedPoolAddresses, [POOL_PAMM]);
  // ONLY oracle-tagged target on matchedEdgeIds ("edge:pamm:1"); NOT pure call-target and NOT other direction!
  assert.deepEqual(keys.verifiedStateDiffAddresses, [ORACLE_FEEDER]);
  assert.deepEqual(keys.coincidentalStateDiffClueAddresses, [GENERIC_ROUTER]);
  assert.equal(keys.isPropAmmCandidate, true);

  // 1) Journal has ONLY stateDiff on ORACLE_FEEDER -> SEEN_STATE_STREAM via verified_touch_oracle!
  const parentFlags = {
    mevBlockerConnected: false,
    publicMempoolConnected: true,
    publicMempoolSpan2: false,
    mevBlockerSpan2: false,
    stateStreamBomboraConnected: true,
    stateStreamTitanEuConnected: false,
    stateStreamOtherConnected: false,
  };
  const winOracle = indexOrderflowWindowRecords([
    {
      kind: "head_observed",
      headBlock: 26640805,
      seenAtMs: 1000,
      hash: HASH_PARENT,
      flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
      flags: parentFlags,
    },
    {
      kind: "state_stream_address_observed",
      stream: "bombora",
      role: "stateDiff",
      headBlock: 26640805,
      targetBlock: 26640806,
      seenAtMs: 1500,
      address: ORACLE_FEEDER,
    },
    {
      kind: "head_observed",
      headBlock: 26640806,
      seenAtMs: 2000,
      hash: HASH_TARGET,
      flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
      flags: parentFlags,
    },
  ]);

  const evOracle = evaluateReplayOrderflowEvidence({
    triageRecord: rec,
    windowIndex: winOracle,
    touchBindings,
    oracleTouchSelectors: oracleSels,
  });
  assert.equal(evOracle?.status, "SEEN_STATE_STREAM");
  assert.equal(evOracle?.stateStreamStatus, "SEEN_STATE_STREAM");
  assert.equal(evOracle?.stateStreamMatch?.address, ORACLE_FEEDER);
  assert.equal(evOracle?.stateStreamMatch?.role, "stateDiff");
  assert.equal(evOracle?.stateStreamEvidence?.verifiedStateDiffMatch?.address, ORACLE_FEEDER);

  // 2) Journal has ONLY stateDiff on PURE_CALL_TARGET -> NOT verified oracle, must NOT promote!
  const winPureCall = indexOrderflowWindowRecords(
    appendOrderflowBlockIntegritySeals([
      {
        kind: "head_observed",
        headBlock: 26640805,
        seenAtMs: 1000,
        hash: HASH_PARENT,
        flagsMask: ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
        flags: { ...parentFlags, publicMempoolConnected: false },
      },
      {
        kind: "state_stream_address_observed",
        stream: "bombora",
        role: "stateDiff",
        headBlock: 26640805,
        targetBlock: 26640806,
        seenAtMs: 1500,
        address: PURE_CALL_TARGET,
      },
      {
        kind: "head_observed",
        headBlock: 26640806,
        seenAtMs: 2000,
        hash: HASH_TARGET,
        flagsMask: ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
        flags: { ...parentFlags, publicMempoolConnected: false },
      },
    ]),
  );
  const evPureCall = evaluateReplayOrderflowEvidence({
    triageRecord: rec,
    windowIndex: winPureCall,
    touchBindings,
    oracleTouchSelectors: oracleSels,
  });
  assert.equal(evPureCall?.status, "STATE_STREAM_ADDRESS_NOT_SEEN");
  assert.equal(evPureCall?.stateStreamMatch, null);

  // 3) Journal has ONLY stateDiff on GENERIC_ROUTER (unverified victimTxTo clue) -> STATE_STREAM_COINCIDENTAL_MATCH, NOT SEEN_STATE_STREAM!
  const winCoincidental = indexOrderflowWindowRecords([
    {
      kind: "head_observed",
      headBlock: 26640805,
      seenAtMs: 1000,
      hash: HASH_PARENT,
      flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
      flags: parentFlags,
    },
    {
      kind: "state_stream_address_observed",
      stream: "bombora",
      role: "stateDiff",
      headBlock: 26640805,
      targetBlock: 26640806,
      seenAtMs: 1500,
      address: GENERIC_ROUTER,
    },
    {
      kind: "head_observed",
      headBlock: 26640806,
      seenAtMs: 2000,
      hash: HASH_TARGET,
      flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
      flags: parentFlags,
    },
  ]);
  const evCoincidental = evaluateReplayOrderflowEvidence({
    triageRecord: rec,
    windowIndex: winCoincidental,
    touchBindings,
    oracleTouchSelectors: oracleSels,
  });
  assert.notEqual(evCoincidental?.status, "SEEN_STATE_STREAM");
  assert.equal(evCoincidental?.stateStreamStatus, "STATE_STREAM_COINCIDENTAL_MATCH");
  assert.equal(evCoincidental?.stateStreamEvidence?.coincidentalClueMatch?.address, GENERIC_ROUTER);

  // 4) Journal has BOTH priced on POOL_PAMM AND stateDiff on ORACLE_FEEDER -> BOTH preserved in stateStreamEvidence!
  const winBoth = indexOrderflowWindowRecords([
    ...winOracle.allRecords,
    {
      kind: "state_stream_address_observed",
      stream: "bombora",
      role: "priced",
      headBlock: 26640805,
      targetBlock: 26640806,
      seenAtMs: 1400,
      address: POOL_PAMM,
    },
  ]);
  const evBoth = evaluateReplayOrderflowEvidence({
    triageRecord: rec,
    windowIndex: winBoth,
    touchBindings,
    oracleTouchSelectors: oracleSels,
  });
  assert.equal(evBoth?.status, "SEEN_STATE_STREAM");
  assert.equal(evBoth?.stateStreamEvidence?.pricedMatch?.address, POOL_PAMM);
  assert.equal(evBoth?.stateStreamEvidence?.verifiedStateDiffMatch?.address, ORACLE_FEEDER);
});

test("Batch 1 A2: In-band 48B block-window seal passes untouched exporter verbatim; truncation/corrupt records force EVIDENCE_INCOMPLETE", async () => {
  const root = mkdtempSync(join(tmpdir(), "batch1-a2-"));
  try {
    const liveRoot = join(root, "manual-live");
    const contDir = join(liveRoot, "price-continuation");
    const journalDir = join(liveRoot, "orderflow-journal");
    mkdirSync(contDir, { recursive: true });
    mkdirSync(journalDir, { recursive: true });

    // Minimal valid v2 continuation pointer so untouched export-live-readonly-snapshot.mjs runs cleanly
    const baselinePayload = serialize({ pricing: { pricing: { sourceBlock: 26640805 } } });
    const baseSha = createHash("sha256").update(baselinePayload).digest("hex");
    const baseName = "baseline-test.bin";
    writeFileSync(join(contDir, baseName), Buffer.concat([Buffer.from(baseSha + "\n", "utf8"), baselinePayload]));
    const ptrPayload = serialize({
      version: 2,
      pointer: { version: 2, identity: "test", baseline: { file: baseName, digest: baseSha }, head: null },
      meta: { readyDir: null, readyFromBlock: null, readyToBlock: null, baselineBlock: 26640805, headBlock: 26640805 },
    });
    const ptrSha = createHash("sha256").update(ptrPayload).digest("hex");
    writeFileSync(join(contDir, "current.bin"), Buffer.concat([Buffer.from(ptrSha + "\n", "utf8"), ptrPayload]));

    const journal = new ObservedOrderflowJournal({ directory: journalDir, flushThresholdBytes: 48 });
    const flags = {
      mevBlockerConnected: false,
      publicMempoolConnected: true,
      publicMempoolSpan2: false,
      mevBlockerSpan2: false,
      stateStreamBomboraConnected: true,
      stateStreamTitanEuConnected: false,
      stateStreamOtherConnected: false,
    };
    journal.recordHeadObserved({ headBlock: 26640805, blockHash: HASH_PARENT, flags, seenAtMs: 1000 });
    journal.recordStateStreamAddress({
      targetBlock: 26640806,
      stream: "bombora",
      role: "stateDiff",
      address: ORACLE_FEEDER,
      seenAtMs: 1500,
    });
    journal.recordHeadObserved({ headBlock: 26640806, blockHash: HASH_TARGET, flags, seenAtMs: 2000 });
    const closeReceipt = await journal.close();
    assert.equal(closeReceipt.clean, true);
    assert.equal(closeReceipt.schema, "orderflow-journal-close-receipt/v1");
    assert.equal(closeReceipt.minHeadBlock, 26640805);
    assert.equal(closeReceipt.maxHeadBlock, 26640806);
    assert.equal(closeReceipt.lastSealedHeadBlock, 26640806);

    const persisted = persistOrderflowJournalCloseReceipt(closeReceipt, journalDir);
    assert.equal(persisted.persistError, null);
    assert.ok(persisted.receiptPath);
    const diskReceipt = JSON.parse(readFileSync(persisted.receiptPath!, "utf8"));
    assert.equal(diskReceipt.clean, true);
    assert.equal(diskReceipt.lastSealedHeadBlock, 26640806);

    // Run untouched repo exporter script and verify block_window_sealed (kind=6, version=1) passes through!
    const tarBuf = execFileSync(
      process.execPath,
      [
        EXPORTER_SCRIPT,
        "--export",
        "--pointer",
        "current.bin",
        "--anchor-block",
        "26640805",
        "--include-ready",
        "0",
        "--orderflow-target-blocks",
        "26640806",
        "--live-root",
        liveRoot,
      ],
      { maxBuffer: 16 * 1024 * 1024 },
    );
    // Extract orderflow/window.bin from ustar archive
    let windowBin: Buffer | null = null;
    for (let off = 0; off + 512 <= tarBuf.length; ) {
      const name = tarBuf.subarray(off, off + 100).toString("utf8").replace(/\0.*$/, "");
      if (!name) break;
      const sizeOct = tarBuf.subarray(off + 124, off + 136).toString("ascii").replace(/\0.*$/, "").trim();
      const size = Number.parseInt(sizeOct || "0", 8);
      const bodyStart = off + 512;
      if (name === "orderflow/window.bin") {
        windowBin = tarBuf.subarray(bodyStart, bodyStart + size);
        break;
      }
      off = bodyStart + Math.ceil(size / 512) * 512;
    }
    assert.ok(windowBin && windowBin.length >= 48 * 4, "exported window.bin must contain heads + stateDiff + seals");
    const winFile = join(root, "window.bin");
    writeFileSync(winFile, windowBin);
    const indexed = indexOrderflowWindowFile(winFile);
    assert.ok(indexed);
    assert.equal(indexed.integrity.hasBlockSealTelemetry, true);
    assert.equal(indexed.integrity.sealedHeadBlocks.has(26640805), true);
    assert.equal(indexed.integrity.sealedHeadBlocks.has(26640806), true);
    assert.equal(indexed.integrity.hasCorruption, false);

    // Now corrupt window.bin with 7 truncated tail bytes AND 1 invalid 48B record -> NEVER emits NOT_SEEN!
    const badChunk = Buffer.alloc(48, 0xff);
    const corruptedWin = join(root, "window-corrupt.bin");
    writeFileSync(
      corruptedWin,
      Buffer.concat([
        encodeOrderflowRecord({
          kind: "head_observed",
          headBlock: 26640805,
          seenAtMs: 1000,
          hash: HASH_PARENT,
          flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
          flags,
        }),
        badChunk,
        encodeOrderflowRecord({
          kind: "head_observed",
          headBlock: 26640806,
          seenAtMs: 2000,
          hash: HASH_TARGET,
          flagsMask: ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED,
          flags,
        }),
        Buffer.from([1, 2, 3, 4, 5, 6, 7]),
      ]),
    );
    const integrityStats = readOrderflowWindowFileWithIntegrity(corruptedWin);
    assert.equal(integrityStats.truncatedTailBytes, 7);
    assert.equal(integrityStats.invalidRecordsSkipped, 1);

    const corruptIdx = indexOrderflowWindowFile(corruptedWin);
    assert.ok(corruptIdx);
    assert.equal(corruptIdx.integrity.hasCorruption, true);
    const evCorrupt = evaluateReplayOrderflowEvidence({
      triageRecord: makeTriageRecord({ victimTxTo: null }),
      windowIndex: corruptIdx,
      touchBindings: makeMockTouchBindings(),
      oracleTouchSelectors: new Set([ORACLE_SEL]),
    });
    assert.equal(evCorrupt?.status, "EVIDENCE_INCOMPLETE");
    assert.equal(evCorrupt?.stateStreamStatus, "STATE_STREAM_EVIDENCE_INCOMPLETE");
    assert.equal(evCorrupt?.evidenceIncomplete, true);
    assert.equal(evCorrupt?.evidenceGapReason, "multiple");

    // Also verify loadLiveRunOrderflowIndex propagates segment corruption cleanly
    const corruptJournalDir = join(root, "corrupt-journal");
    mkdirSync(corruptJournalDir, { recursive: true });
    const segBase = Math.floor(26640805 / 64) * 64;
    writeFileSync(join(corruptJournalDir, `segment-${segBase}.bin`), readFileSync(corruptedWin));
    const loadedSegIdx = loadLiveRunOrderflowIndex({
      orderflowJournalDir: corruptJournalDir,
      fromBlock: 26640805,
      toBlock: 26640806,
    });
    assert.ok(loadedSegIdx);
    assert.equal(loadedSegIdx.integrity.truncatedTailBytes, 7);
    assert.equal(loadedSegIdx.integrity.invalidRecordsSkipped, 1);
    assert.equal(loadedSegIdx.integrity.hasCorruption, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Batch 1 A3: Shadow JSONL preserves all execution fields, selects coherent single bestWave (95/70/15 not 100/80/15), and builds v3 report without schema clobber", () => {
  const root = mkdtempSync(join(tmpdir(), "batch1-a3-"));
  try {
    const runDir = join(root, "run-1");
    mkdirSync(runDir, { recursive: true });
    const rawJsonl = [
      JSON.stringify({
        ts: "2026-12-17T03:00:00.000Z",
        streamName: "bombora",
        snapshotSeq: 11,
        wave: 1,
        revision: 1,
        disposition: "submitted",
        accepted: true,
        mode: "live",
        signalId: "sig-A",
        targetBlock: 26640806,
        profitToken: "WETH",
        grossProfitWeth: "100",
        baseGasCostWei: "10",
        coinbaseBidWei: "80",
        netProfitWei: "10",
        gasUsed: "180000",
        bribeMode: "coinbase-transfer",
        loweredMode: "raw-direct",
        edgeIds: ["edge:1"],
      }),
      JSON.stringify({
        ts: "2026-12-17T03:00:00.120Z",
        streamName: "bombora",
        snapshotSeq: 12,
        wave: 2,
        revision: 2,
        disposition: "submitted",
        accepted: true,
        mode: "live",
        signalId: "sig-B",
        targetBlock: 26640806,
        profitToken: "WETH",
        grossProfitWeth: "95",
        baseGasCostWei: "10",
        coinbaseBidWei: "70",
        netProfitWei: "15",
        gasUsed: "140000",
        bribeMode: "coinbase-sweep",
        loweredMode: "packed-v2",
        edgeIds: ["edge:2"],
      }),
      "{broken-json-line",
    ].join("\n");

    const parsed = parseStateStreamShadowJsonl(rawJsonl);
    assert.equal(parsed.malformedLines, 1);
    assert.equal(parsed.clues.length, 2);
    assert.equal(parsed.clues[1]?.snapshotSeq, 12);
    assert.equal(parsed.clues[1]?.wave, 2);
    assert.equal(parsed.clues[1]?.revision, 2);
    assert.equal(parsed.clues[1]?.disposition, "submitted");
    assert.equal(parsed.clues[1]?.accepted, true);
    assert.equal(parsed.clues[1]?.gasUsed, "140000");
    assert.equal(parsed.clues[1]?.bribeMode, "coinbase-sweep");
    assert.equal(parsed.clues[1]?.loweredMode, "packed-v2");
    assert.equal(parsed.clues[1]?.baseGasCostWei, "10");

    writeFileSync(join(runDir, "state-stream-shadow.jsonl"), rawJsonl + "\n");
    const viaLoader = readStateStreamShadowCluesForRun({
      runId: "run-1",
      runDir,
      selector: "explicit",
      usedSudoReader: false,
      permitStatus: "closed",
      permitMode: "live",
      strategy: "backrun-pamm",
      startedAtMs: 1,
      endedAtMs: 2,
      windowActivated: true,
      windowFromBlock: 26640800,
      windowToBlock: 26640810,
      observedMinBlock: 26640806,
      observedMaxBlock: 26640806,
      shadowFilesPresent: ["state-stream-shadow.jsonl"],
    });
    assert.equal(viaLoader.length, 2);
    assert.equal(viaLoader[1]?.gasUsed, "140000");

    // Must select coherent wave sig-B (95 / 70 / 15, gas=140000), NEVER phantom 100 / 80 / 15!
    const summaries = summarizeStateStreamShadowClues(viaLoader);
    assert.equal(summaries.length, 1);
    const blk = summaries[0]!;
    assert.equal(blk.bestGrossWei, "95");
    assert.equal(blk.bestBidWei, "70");
    assert.equal(blk.bestNetWei, "15");
    assert.equal(blk.bestWave?.signalId, "sig-B");
    assert.equal(blk.bestWave?.gasUsed, "140000");
    assert.equal(blk.bestWave?.bribeMode, "coinbase-sweep");
    assert.equal(blk.bestWave?.snapshotSeq, 12);
    assert.equal(blk.bestWave?.wave, 2);
    assert.equal(blk.independentMaxAcrossWaves.maxGrossWei, "100");
    assert.equal(blk.independentMaxAcrossWaves.maxBidWei, "80");
    assert.equal(blk.independentMaxAcrossWaves.maxNetWei, "15");

    // Unified report builder preserves historical-replay-analysis-report/v3 & summarySchema & required columns
    const summary = {
      schema: "competitor-gap-summary/v1",
      totalTxs: 1,
      dualColumnVerdictCounts: { OBSERVED_VIA_STATE_STREAM: 1 },
      orderflowVisibilityCounts: { SEEN_STATE_STREAM: 1 },
    };
    const report = buildValidatedReplayAnalysisReport({
      summary,
      transactions: [
        {
          txHash: "0x" + "cc".repeat(32),
          dualColumnVerdict: "OBSERVED_VIA_STATE_STREAM",
          orderflowVisibility: { status: "SEEN_STATE_STREAM" },
          liveObservedReplay: { executed: false, mode: "not-triggered" },
        },
      ],
    });
    const reportPath = join(root, "replay-analysis-report.json");
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    const diskReport = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(diskReport.schema, HISTORICAL_REPLAY_ANALYSIS_REPORT_SCHEMA);
    assert.equal(diskReport.summarySchema, "competitor-gap-summary/v1");
    assert.deepEqual(diskReport.dualColumnVerdictCounts, { OBSERVED_VIA_STATE_STREAM: 1 });
    assert.deepEqual(diskReport.orderflowVisibilityCounts, { SEEN_STATE_STREAM: 1 });
    assert.equal(diskReport.transactions[0].orderflowVisibility.status, "SEEN_STATE_STREAM");
    assert.equal(diskReport.transactions[0].dualColumnVerdict, "OBSERVED_VIA_STATE_STREAM");
    assert.equal(diskReport.transactions[0].liveObservedReplay.mode, "not-triggered");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Batch 1 B: State-Stream policy forwarding preserves all 9 fields & policyFieldSources (700 bps / 1234 wei / 9 replacements / upgrades)", async () => {
  const bundle: HistoricalStateStreamReplayBundle = {
    schema: "state-stream-replay-bundle/v1",
    parentBlock: 26640805,
    parentBlockHash: HASH_PARENT,
    streamName: "bombora",
    frames: [],
  };
  const fakeRuntime = {
    currentHead: () => ({
      number: 26640805,
      hash: HASH_PARENT,
      timestamp: 1_790_000_000,
      baseFeePerGas: 1_000_000_000n,
    }),
    graph: {
      currentSourceBlock: 26640805,
      quotedEdgeCount: 0,
      getEdge: () => undefined,
    },
    evaluateStateStreamSnapshot: async () => {
      throw new Error("should not evaluate empty frames");
    },
  } as unknown as Parameters<typeof replayHistoricalStateStream>[0]["victimRuntime"];

  // 1) Explicit caller policy: 700 bps, 1234 wei, 9 replacements, 3 same-snapshot upgrades
  const resExplicit = await replayHistoricalStateStream({
    bundle,
    victimRuntime: fakeRuntime,
    minBidStepBps: 700,
    minBidStepWei: 1234n,
    maxReplacementsPerBlock: 9,
    maxSameSnapshotUpgrades: 3,
  });
  assert.equal(resExplicit.effectivePolicy.policySource, "explicit-caller");
  assert.equal(resExplicit.effectivePolicy.minBidStepBps, 700);
  assert.equal(resExplicit.effectivePolicy.minBidStepWei, "1234");
  assert.equal(resExplicit.effectivePolicy.maxReplacementsPerBlock, 9);
  assert.equal(resExplicit.effectivePolicy.maxSameSnapshotUpgrades, 3);
  assert.equal(resExplicit.effectivePolicy.policyFieldSources.minBidStepBps, "explicit-caller");
  assert.equal(resExplicit.effectivePolicy.policyFieldSources.minBidStepWei, "explicit-caller");
  assert.equal(resExplicit.effectivePolicy.policyFieldSources.maxReplacementsPerBlock, "explicit-caller");
  assert.equal(resExplicit.effectivePolicy.policyFieldSources.maxSameSnapshotUpgrades, "explicit-caller");
  assert.equal(resExplicit.effectivePolicy.policyFieldSources.evalTimeoutMs, "production-defaults");

  // 2) Production defaults when neither recorded nor explicit -> Live default maxSameSnapshotUpgrades = 1
  const resDefaults = await replayHistoricalStateStream({
    bundle,
    victimRuntime: fakeRuntime,
  });
  assert.equal(resDefaults.effectivePolicy.policySource, "production-defaults");
  assert.equal(resDefaults.effectivePolicy.minBidStepBps, 500);
  assert.equal(resDefaults.effectivePolicy.minBidStepWei, "5000000000000");
  assert.equal(resDefaults.effectivePolicy.maxReplacementsPerBlock, 24);
  assert.equal(resDefaults.effectivePolicy.maxSameSnapshotUpgrades, 1);
  assert.equal(resDefaults.effectivePolicy.policyFieldSources.maxSameSnapshotUpgrades, "production-defaults");

  // 3) Partial recorded bundle overrides only recorded fields, keeping explicit & defaults per-field
  const resMixed = await replayHistoricalStateStream({
    bundle: {
      ...bundle,
      policy: {
        minBidStepBps: 850,
      },
    },
    victimRuntime: fakeRuntime,
    policy: {
      minBidStepWei: "2222",
      maxReplacementsPerBlock: 7,
    },
  });
  assert.equal(resMixed.effectivePolicy.minBidStepBps, 850);
  assert.equal(resMixed.effectivePolicy.policyFieldSources.minBidStepBps, "recorded-bundle");
  assert.equal(resMixed.effectivePolicy.minBidStepWei, "2222");
  assert.equal(resMixed.effectivePolicy.policyFieldSources.minBidStepWei, "explicit-caller");
  assert.equal(resMixed.effectivePolicy.maxReplacementsPerBlock, 7);
  assert.equal(resMixed.effectivePolicy.policyFieldSources.maxReplacementsPerBlock, "explicit-caller");
  assert.equal(resMixed.effectivePolicy.maxSameSnapshotUpgrades, 1);
  assert.equal(resMixed.effectivePolicy.policyFieldSources.maxSameSnapshotUpgrades, "production-defaults");

  // 4) Compile-time type check that ProductionRuntime["replayStateStream"] accepts all 9 fields + policy
  const _envCheck = createReplayRuntimeEnvironment({
    rpcUrl: "http://127.0.0.1:8545",
    executor: POOL_PAMM,
    owner: GENERIC_ROUTER,
    executorCode: "0x6000",
  });
  assert.equal(_envCheck.provenance.hostKind, "replay");
  const _typeCheck: Parameters<Awaited<ReturnType<typeof createProductionRuntime>>["replayStateStream"]>[0] = {
    bundle,
    minBidStepBps: 700,
    minBidStepWei: 1234n,
    maxReplacementsPerBlock: 9,
    maxSameSnapshotUpgrades: 3,
    policy: { minBidStepBps: 700, minBidStepWei: "1234", maxReplacementsPerBlock: 9 },
  };
  assert.equal(_typeCheck.minBidStepBps, 700);
});

test("R01 + R04 + R06: strict 6-stage submission separation (coarse/candidate/rejected/dry-run/live/on-chain) and single-tx vs batch Evidence parity reaching final report", async () => {
  const { classifyReplaySubmissionSummary, evaluateSingleTxReplayOrderflowEvidence } = await import(
    "../orderflow/orderflow-evidence.js"
  );
  const { parseBackrunReplaySummary } = await import("../live-dryrun-replay-cli.js");

  const wave555 = { expectedGrossProfitWeth: "300000000000", expectedNetProfitWei: "555" };

  // R01-1: Coarse-only -> never mimics final-sim or submission
  const rCoarse = parseBackrunReplaySummary(
    { report: { outcome: "final_verification_failed", diagnostics: { bestGrossWeth: "500000" } }, waves: [] },
    "/tmp/r01-coarse",
  );
  assert.equal(rCoarse.submissionStage, "coarse_only");
  assert.equal(rCoarse.bestSimGrossWei, "0");
  assert.equal(rCoarse.bestProductionNetEvWei, "0");
  assert.equal(rCoarse.bestSubmittedNetEvWei, "0");

  // R01-2: Candidate +555 wei, NO channel attached or empty builderBundles -> NOT submitted, NEVER POSITIVE_EV_CAPTURED
  for (const extra of [{}, { builderBundles: [] }]) {
    const rCand = parseBackrunReplaySummary(
      { report: { outcome: "profitable_opportunity", winningWave: wave555 }, waves: [wave555], ...extra },
      "/tmp/r01-cand",
    );
    assert.equal(rCand.bestProductionNetEvWei, "555");
    assert.equal(rCand.bestSubmittedNetEvWei, "0");
    assert.equal(rCand.bestDryRunAcceptedNetEvWei, "0");
    assert.equal(rCand.bestLiveSubmittedNetEvWei, "0");
    assert.equal(rCand.submissionStage, "candidate_only");
  }

  // R01-3: Candidate +555 wei, channel REJECTED -> bestSubmittedNetEvWei MUST remain 0
  const rRej = parseBackrunReplaySummary(
    {
      report: { outcome: "profitable_opportunity", winningWave: wave555 },
      waves: [wave555],
      builderBundles: [{ mode: "dry-run", accepted: false, status: "rejected", expectedNetProfitWei: "555" }],
    },
    "/tmp/r01-rej",
  );
  assert.equal(rRej.bestProductionNetEvWei, "555");
  assert.equal(rRej.bestSubmittedNetEvWei, "0");
  assert.equal(rRej.channelRejectedCount, 1);
  assert.equal(rRej.submissionStage, "channel_rejected");

  // R01-4: Dry-run accepted -> deliverable ONLY (bestDryRunAcceptedNetEvWei=555, bestLiveSubmittedNetEvWei=0)
  const rDry = parseBackrunReplaySummary(
    {
      report: { outcome: "profitable_opportunity", winningWave: wave555 },
      waves: [wave555],
      builderBundles: [{ mode: "dry-run", targetBlock: 26_640_001, expectedNetProfitWei: "555" }],
    },
    "/tmp/r01-dry",
  );
  assert.equal(rDry.bestDryRunAcceptedNetEvWei, "555");
  assert.equal(rDry.bestLiveSubmittedNetEvWei, "0");
  assert.equal(rDry.bestIncludedOnChainNetEvWei, "0");
  assert.equal(rDry.bestSubmittedNetEvWei, "555");
  assert.equal(rDry.submissionStage, "dry_run_accepted");

  // R01-5: Live submission receipt -> live_submitted (still NOT included_on_chain!)
  const rLive = classifyReplaySubmissionSummary({
    report: { outcome: "profitable_opportunity", winningWave: wave555 },
    waves: [wave555],
    liveReceipts: [{ submitted: true, bundleHash: "0x" + "aa".repeat(32), expectedNetProfitWei: "555" }],
  });
  assert.equal(rLive.bestLiveSubmittedNetEvWei, "555");
  assert.equal(rLive.bestIncludedOnChainNetEvWei, "0");
  assert.equal(rLive.submissionStage, "live_submitted");

  // R01-6: Verified on-chain inclusion -> included_on_chain
  const rChain = classifyReplaySubmissionSummary({
    report: { outcome: "profitable_opportunity", winningWave: wave555 },
    waves: [wave555],
    onChainInclusion: { txHash: "0x" + "bb".repeat(32), blockNumber: 26_640_001, netProfitWei: "555" },
  });
  assert.equal(rChain.bestIncludedOnChainNetEvWei, "555");
  assert.equal(rChain.submissionStage, "included_on_chain");

  // R04 + R06: Identical materials through single-tx & batch Evidence evaluators across 4 scenarios
  const targetBlk = 26_640_810;
  const parentBlk = targetBlk - 1;
  const parentHash = "0x" + "12".repeat(32);
  const targetHash = "0x" + "56".repeat(32);
  const victimHash = "0x" + "34".repeat(32);
  const feederAddr = "0x000000000000000000000000000000000000f00d";
  const clueRouter = "0x000000000000000000000000000000000000c10e";
  const headFlagsMask =
    ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED | ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED;
  const headFlags = {
    mevBlockerConnected: false,
    publicMempoolConnected: true,
    publicMempoolSpan2: false,
    mevBlockerSpan2: false,
    stateStreamBomboraConnected: true,
    stateStreamTitanEuConnected: false,
    stateStreamOtherConnected: false,
  };

  const makeSealedWindow = (records: any[]) =>
    indexOrderflowWindowRecords(
      appendOrderflowBlockIntegritySeals([
        {
          kind: "head_observed",
          headBlock: parentBlk,
          seenAtMs: 1_000,
          hash: parentHash,
          flagsMask: headFlagsMask,
          flags: headFlags,
        },
        ...records,
        {
          kind: "head_observed",
          headBlock: targetBlk,
          seenAtMs: 2_000,
          hash: targetHash,
          flagsMask: headFlagsMask,
          flags: headFlags,
        },
      ]),
    );

  // Scenario A: BOTH tx seen AND verified stateDiff address seen -> coexist identically in single-tx & batch
  const winBoth = makeSealedWindow([
    {
      kind: "tx_admitted",
      headBlock: parentBlk,
      seenAtMs: 1_100,
      source: "public-mempool",
      dropReason: "none",
      hash: victimHash,
    },
    {
      kind: "state_stream_address_observed",
      stream: "bombora",
      role: "stateDiff",
      headBlock: parentBlk,
      targetBlock: targetBlk,
      seenAtMs: 1_120,
      address: feederAddr,
    },
  ]);
  const singleBoth = evaluateSingleTxReplayOrderflowEvidence({
    victimTxHash: victimHash,
    victimTxTo: clueRouter,
    targetBlock: targetBlk,
    expectedParentBlockHash: parentHash,
    windowIndex: winBoth,
    verifiedStateDiffAddressesOverride: [feederAddr],
  });
  const batchBoth = evaluateReplayOrderflowEvidence({
    triageRecord: null,
    windowIndex: winBoth,
    victimHashOverride: victimHash,
    victimTxToOverride: clueRouter,
    verifiedStateDiffAddressesOverride: [feederAddr],
    targetBlockOverride: targetBlk,
    expectedParentBlockHash: parentHash,
  });
  assert.deepEqual(singleBoth, batchBoth, "R04/R06: single-tx & batch Evidence must match identically");
  assert.equal(singleBoth?.txVisibilityStatus, "SEEN_ADMITTED");
  assert.equal(singleBoth?.stateStreamStatus, "SEEN_STATE_STREAM");

  // Scenario B: ONLY victim.to clue (no triage, no verified pool) -> recorded strictly as coincidental clue, NEVER verified pool
  const winClue = makeSealedWindow([
    {
      kind: "state_stream_address_observed",
      stream: "bombora",
      role: "stateDiff",
      headBlock: parentBlk,
      targetBlock: targetBlk,
      seenAtMs: 1_120,
      address: clueRouter,
    },
  ]);
  const singleClue = evaluateSingleTxReplayOrderflowEvidence({
    victimTxHash: victimHash,
    victimTxTo: clueRouter,
    targetBlock: targetBlk,
    expectedParentBlockHash: parentHash,
    windowIndex: winClue,
  });
  assert.equal(singleClue?.stateStreamStatus, "STATE_STREAM_COINCIDENTAL_MATCH");
  assert.equal(singleClue?.victimTxTo, clueRouter);

  // Scenario C: Missing journal materials -> JOURNAL_UNAVAILABLE (unknown, NEVER confirmed NOT_SEEN or zero-profit fabrication)
  const singleMissing = evaluateSingleTxReplayOrderflowEvidence({
    victimTxHash: victimHash,
    victimTxTo: clueRouter,
    targetBlock: targetBlk,
    windowIndex: null,
  });
  assert.equal(singleMissing?.status, "JOURNAL_UNAVAILABLE");
  assert.notEqual(singleMissing?.status, "NOT_SEEN_IN_WINDOW");

  // Scenario D: Broken integrity seal (corrupted/truncated record) -> EVIDENCE_INCOMPLETE (never NOT_SEEN)
  const brokenWin = indexOrderflowWindowRecords(
    [
      {
        kind: "head_observed",
        headBlock: parentBlk,
        seenAtMs: 1_000,
        hash: parentHash,
        flagsMask: headFlagsMask,
        flags: headFlags,
      },
    ],
    {
      integrity: {
        complete: false,
        reason: "truncated_record",
        trailingBytes: 12,
        corruptRecords: 1,
        digestMismatchBlocks: [],
        sealedBlocks: [],
      },
    },
  );
  const singleBroken = evaluateSingleTxReplayOrderflowEvidence({
    victimTxHash: victimHash,
    targetBlock: targetBlk,
    expectedParentBlockHash: parentHash,
    windowIndex: brokenWin,
  });
  assert.equal(singleBroken?.evidenceIncomplete, true);
  assert.equal(singleBroken?.status, "EVIDENCE_INCOMPLETE");
});

test("INHERIT_REPLAY: createReplayDryRunBackrunChannel enforces dry-run minNetProfitWei threshold across all 4 channels with 0 keys, and liveLaneForRecord returns UNKNOWN without runInfo", async () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("INHERIT_REPLAY forbids network fetch");
  };
  const tmpDir = mkdtempSync(join(tmpdir(), "inherit-replay-"));
  try {
    const rawVictimTx = Transaction.from({
      type: 2,
      chainId: 1,
      nonce: 1,
      to: ORACLE_FEEDER,
      gasLimit: 21_000n,
      maxFeePerGas: 2n,
      maxPriorityFeePerGas: 1n,
      signature: { r: "0x01", s: "0x01", yParity: 0 },
    }).serialized;
    const vHash = keccak256(rawVictimTx);

    for (const channel of ["builder", "public-mempool", "mev-blocker", "servo"] as readonly ReplayDryRunBackrunChannelKind[]) {
      const wave: BackrunEvaluatedWave = {
        wave: 1,
        victimTxHash: vHash,
        targetBlock: 26_640_810,
        replacementUuid: `inherit-${channel}-555`,
        victimSource: channel === "servo" ? "servo" : channel === "mev-blocker" ? "mev-blocker" : "public-mempool",
        edgeIds: ["edge:v2"],
        amountInWeth: 10n ** 16n,
        executeCalldataHex: "0x1234",
        sweepCalldataHex: "0x1234",
        expectedGrossProfitWeth: 100_000_000_000_555n,
        expectedBaseGasCostWei: 50_000_000_000_000n,
        coinbaseBidWei: 50_000_000_000_000n,
        expectedNetProfitWei: 555n,
        gasUsed: 50_000n,
        nextBaseFeePerGas: 1_000_000_000n,
        bribeMode: "coinbase-transfer",
        evalMs: 5,
      };

      const acceptHandle = createReplayDryRunBackrunChannel({
        channel,
        env: { SEARCHER_BACKRUN_MIN_NET_WEI: "555" },
        replayMode: "production",
        shadowLogPath: join(tmpDir, `${channel}-accept.jsonl`),
        resolveEdgeForStandingGuard: () => ({ candidateInstanceKey: "edge:v2", selector: ORACLE_SEL, slotKind: "swap", leavesStandingPosition: false } as any),
      });
      assert.equal(acceptHandle.config.minNetProfitWei, 555n);
      const accRes = await acceptHandle.submitWave(wave, rawVictimTx, [vHash]);
      assert.equal(accRes.mode, "dry-run");
      assert.equal(accRes.accepted, true, `R01/R02: ${channel} must accept 555 wei at 555 floor`);
      assert.equal(acceptHandle.dryRunBundles.length, 1);

      const rejectHandle = createReplayDryRunBackrunChannel({
        channel,
        env: { SEARCHER_BACKRUN_MIN_NET_WEI: "556" },
        replayMode: "production",
        shadowLogPath: join(tmpDir, `${channel}-reject.jsonl`),
        resolveEdgeForStandingGuard: () => ({ candidateInstanceKey: "edge:v2", selector: ORACLE_SEL, slotKind: "swap", leavesStandingPosition: false } as any),
      });
      assert.equal(rejectHandle.config.minNetProfitWei, 556n);
      const rejRes = await rejectHandle.submitWave(wave, rawVictimTx, [vHash]);
      assert.equal(rejRes.mode, "dry-run");
      assert.equal(rejRes.accepted, false, `R01/R02/R06: ${channel} must reject 555 wei at 556 floor`);
      assert.equal(rejectHandle.dryRunBundles.length, 0);
    }

    const backrunRec = makeTriageRecord({ strategyKind: "BACKRUN" });
    assert.equal(liveLaneForRecord(backrunRec, null), "UNKNOWN", "R05: null runInfo must classify as UNKNOWN");
    assert.equal(liveLaneForRecord(backrunRec, "backrun"), "BACKRUN_ENABLED", "R05: backrun runInfo must classify as BACKRUN_ENABLED");
  } finally {
    globalThis.fetch = prevFetch;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
