import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildFlightRecorderSqliteIndex,
  classifyEvaluationOutcome,
  readFlightRecorderDir,
  resolveFlightRecorderEnabled,
  STAGE_ID,
  STALL_CODE,
  VictimFlightRecorder,
} from "../backrun/victim-flight-recorder.js";
import {
  exportVictimRegressionFixture,
  loadUnifiedRunTraces,
  runVictimOnChainPostmortem,
  summarizeRunStalls,
  type ReplayRpcClient,
} from "../backrun/victim-replay-engine.js";

test("FlightRecorder: native Rust writer -> zstd archive -> CRC32 decode -> SQLite index -> unified traces", () => {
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

    // 1. S1 Admission drop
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

    // Verify zstd archival + transparent decode
    const segFiles = readdirSync(frDir).filter((f) => f.endsWith(".frbin.zst"));
    assert.equal(segFiles.length, 1);
    const decoded = readFlightRecorderDir(frDir);
    assert.equal(decoded.length, 3);

    // Rebuild index cleanly from compressed segments and verify unified trace loading
    const idx = buildFlightRecorderSqliteIndex(frDir);
    assert.equal(idx.indexedEvents, 3);
    assert.equal(idx.distinctTraces, 3);
    assert.equal(idx.stallCounts.DROP_ADMIT_UNMATCHED_TO, 1);
    assert.equal(idx.stallCounts.DROP_R1_NO_IMPACTED_POOLS, 1);
    assert.equal(idx.stallCounts.ABORT_PREEMPTED_BY_NEWER_FRAME, 1);

    const loaded = loadUnifiedRunTraces(root);
    assert.equal(loaded.sourceMode, "flight-recorder");
    assert.equal(loaded.traces.length, 3);
    const uncoveredTrace = loaded.traces.find((t) => t.victimTxHash === "0x" + "22".repeat(32));
    assert(uncoveredTrace);
    assert.deepEqual(uncoveredTrace.uncoveredAddresses, ["0x9999999999999999999999999999999999999999"]);

    const summary = summarizeRunStalls(root, loaded);
    assert.equal(summary.totalTraces, 3);
    assert.equal(summary.bySource["titan-eu"], 1);
    assert.equal(summary.bySource["mev-blocker"], 1);
    assert.equal(summary.bySource["public-mempool"], 1);

    // Export regression fixture
    const fxPath = exportVictimRegressionFixture({
      outputPath: join(root, "fixture.json"),
      trace: uncoveredTrace,
    });
    assert.equal(existsSync(fxPath), true);
    const fx = JSON.parse(readFileSync(fxPath, "utf8"));
    assert.equal(fx.schema, "mev-victim-regression-fixture/v1");
    assert.equal(fx.trace.stallName, "DROP_R1_NO_IMPACTED_POOLS");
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

test("ReplayEngine S11_POSTMORTEM: classifies WIN_OUR_TX, LOSS_LATENCY, LOSS_COVERAGE, and NO_ONCHAIN_ARB", async () => {
  const victimHash = "0x" + "aa".repeat(32);
  const winnerHash = "0x" + "bb".repeat(32);
  const poolA = "0x1111111111111111111111111111111111111111";
  const poolB = "0x2222222222222222222222222222222222222222";
  const swapTopic = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
  const ourWallet = "0x3333333333333333333333333333333333333333";

  const makeRpc = (winnerFrom: string, includeWinner: boolean): ReplayRpcClient => ({
    rpcUrl: "http://mock-local-reth",
    async call<T>(method: string): Promise<T> {
      if (method === "eth_getTransactionReceipt") {
        return {
          transactionHash: victimHash,
          transactionIndex: "0x5",
          blockNumber: "0x100",
          blockHash: "0x" + "cc".repeat(32),
          from: "0x" + "44".repeat(20),
          to: poolA,
          status: "0x1",
          gasUsed: "0x30000",
          effectiveGasPrice: "0x3b9aca00",
          logs: [{ address: poolA, topics: [swapTopic], data: "0x" }],
        } as T;
      }
      if (method === "eth_getBlockByNumber") {
        return { baseFeePerGas: "0x1dcd6500" } as T;
      }
      if (method === "eth_getBlockReceipts") {
        const list: unknown[] = Array.from({ length: 7 }, (_, i) => ({
          transactionHash: `0x${String(i).padStart(64, "0")}`,
          transactionIndex: `0x${i.toString(16)}`,
          blockNumber: "0x100",
          blockHash: "0x" + "cc".repeat(32),
          from: "0x" + "55".repeat(20),
          to: null,
          status: "0x1",
          gasUsed: "0x5208",
          effectiveGasPrice: "0x3b9aca00",
          logs: [],
        }));
        list[5] = {
          transactionHash: victimHash,
          transactionIndex: "0x5",
          blockNumber: "0x100",
          blockHash: "0x" + "cc".repeat(32),
          from: "0x" + "44".repeat(20),
          to: poolA,
          status: "0x1",
          gasUsed: "0x30000",
          effectiveGasPrice: "0x3b9aca00",
          logs: [{ address: poolA, topics: [swapTopic], data: "0x" }],
        };
        if (includeWinner) {
          list[6] = {
            transactionHash: winnerHash,
            transactionIndex: "0x6",
            blockNumber: "0x100",
            blockHash: "0x" + "cc".repeat(32),
            from: winnerFrom,
            to: "0x" + "66".repeat(20),
            status: "0x1",
            gasUsed: "0x50000",
            effectiveGasPrice: "0x77359400",
            logs: [
              { address: poolA, topics: [swapTopic], data: "0x" },
              { address: poolB, topics: [swapTopic], data: "0x" },
            ],
          };
        }
        return list as T;
      }
      throw new Error(`unexpected method ${method}`);
    },
  });

  // 1. WIN_OUR_TX
  const win = await runVictimOnChainPostmortem({
    rpc: makeRpc(ourWallet, true),
    victimTxHash: victimHash,
    ourWallet,
    knownCatalogAddresses: new Set([poolA, poolB]),
  });
  assert.equal(win.verdict, "WIN_OUR_TX");

  // 2. LOSS_LATENCY (submitted slow > 50ms)
  const lat = await runVictimOnChainPostmortem({
    rpc: makeRpc("0x" + "77".repeat(20), true),
    victimTxHash: victimHash,
    ourWallet,
    knownCatalogAddresses: new Set([poolA, poolB]),
    ourTrace: {
      traceKey: victimHash,
      kind: "victim_tx",
      source: "mev-blocker",
      victimTxHash: victimHash,
      targetBlock: 256,
      outcome: "profitable_opportunity",
      terminalStage: "S7_EV_GATE",
      stallCode: STALL_CODE.OK,
      stallName: "OK",
      totalMs: 218.5,
      timingsMs: { total: 218.5 },
      submitted: true,
      coinbaseBidWei: "200000000000000",
      waterfall: [],
    },
  });
  assert.equal(lat.verdict, "LOSS_LATENCY");

  // 3. LOSS_COVERAGE (winner used poolB outside our catalog)
  const cov = await runVictimOnChainPostmortem({
    rpc: makeRpc("0x" + "77".repeat(20), true),
    victimTxHash: victimHash,
    ourWallet,
    knownCatalogAddresses: new Set([poolA]),
    ourTrace: {
      traceKey: victimHash,
      kind: "victim_tx",
      source: "public-mempool",
      victimTxHash: victimHash,
      targetBlock: 256,
      outcome: "no_overlay_cycles",
      terminalStage: "S5_ENUM",
      stallCode: STALL_CODE.DROP_ENUM_NO_CYCLE,
      stallName: "DROP_ENUM_NO_CYCLE",
      totalMs: 12.0,
      timingsMs: { total: 12.0 },
      submitted: false,
      waterfall: [],
    },
  });
  assert.equal(cov.verdict, "LOSS_COVERAGE");

  // 4. NO_ONCHAIN_ARB
  const none = await runVictimOnChainPostmortem({
    rpc: makeRpc("0x" + "77".repeat(20), false),
    victimTxHash: victimHash,
    ourWallet,
    knownCatalogAddresses: new Set([poolA, poolB]),
  });
  assert.equal(none.verdict, "NO_ONCHAIN_ARB");

  // 5. Outcome classifier coverage
  assert.equal(classifyEvaluationOutcome("no_overlay_cycles").stallCode, STALL_CODE.DROP_ENUM_NO_CYCLE);
  assert.equal(classifyEvaluationOutcome("net_profit_below_threshold").stallCode, STALL_CODE.DROP_NET_PROFIT_BELOW_THRESHOLD);
  assert.equal(classifyEvaluationOutcome("deadline_or_aborted", { abortedByPreemption: true }).stallCode, STALL_CODE.ABORT_PREEMPTED_BY_NEWER_FRAME);
});

test("ReplayEngine: legacy run fallback parses live.log + shadow jsonl cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "mev-fr-legacy-"));
  try {
    writeFileSync(
      join(root, "live.log"),
      [
        `[searcher/source-header] {"sourceBlock":26685416,"sourceBlockHash":"0x${"11".repeat(32)}"}`,
        `[searcher/backrun-mempool] source=mev-blocker victim=0xd61f4f4bffc7 outcome=profitable_opportunity edges=3 probed=3 cycles=16 total=218.2ms bestGross=366539904877415 gas=570759 receivedAtMs=1797936215000`,
        `[searcher/state-stream] stream=titan-eu seq=4600 target=26685442 outcome=no_profitable_amount venues=17 slots=172 probed=32 cycles=16 total=71.8ms r2=26.9ms enum=8.7ms(seed=0.5,rust=8.2) r3a=33.8ms receivedAtMs=1797936527140`,
      ].join("\n") + "\n",
    );
    const loaded = loadUnifiedRunTraces(root);
    assert.equal(loaded.sourceMode, "legacy-run-artifacts");
    assert.equal(loaded.traces.length, 2);
    const sum = summarizeRunStalls(root, loaded);
    assert.equal(sum.latencyMs.backrunP50, 218.2);
    assert.equal(sum.latencyMs.stateStreamP50, 71.8);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Astra P0 regressions: shared traceId merge, S9 drop != submitted, secret scrubbing, NaN non-throw, restart mtime rebuild, case-insensitive wallet", async () => {
  const root = mkdtempSync(join(tmpdir(), "mev-fr-p0-"));
  try {
    const frDir = join(root, "flight-recorder");
    const rec = new VictimFlightRecorder({ directory: frDir, enabled: true });
    // 1. Multi-stage shared traceId: S7 OK + S9 DROP_WAVE_PRE_ENQUEUE -> submitted MUST be false!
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

    // 2. Secret scrubbing in errorMessage + NaN receivedAtMs + bigint payload must NEVER throw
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
    // Double close must be idempotent
    const st1 = rec.close();
    const st2 = rec.close();
    assert.equal(st1?.writtenEvents, 3);
    assert.equal(st2?.writtenEvents, 3);

    const loaded1 = loadUnifiedRunTraces(root);
    assert.equal(loaded1.traces.length, 2);
    const droppedWaveTrace = loaded1.traces.find((t) => t.streamSeq === 7001);
    assert(droppedWaveTrace);
    assert.equal(droppedWaveTrace.submitted, false, "DROP_WAVE_PRE_ENQUEUE must NOT mark submitted=true");
    assert.equal(droppedWaveTrace.waterfall.length, 2, "Shared traceId must merge S7 + S9 into one trace");
    assert.equal(droppedWaveTrace.totalMs, 12, "Merged trace keeps real eval elapsedMs, not 0ms");

    const errTrace = loaded1.traces.find((t) => t.victimTxHash === vHash);
    assert(errTrace);
    const errPayloadStr = JSON.stringify(errTrace.rawPayload);
    assert.equal(errPayloadStr.includes("SUPER_SECRET_KEY_123"), false, "RPC URL secret must be scrubbed");
    assert.equal(errPayloadStr.includes("MYSECRET"), false, "API key secret must be scrubbed");
    assert.equal(errTrace.victimTxHash, vHash, "64-hex victimTxHash must remain intact");

    // 3. Restart in same directory writes traces-000002.frbin without overwriting segment 1, and triggers mtime index rebuild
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
    const loaded2 = loadUnifiedRunTraces(root);
    assert.equal(loaded2.traces.length, 3, "index.sqlite must auto-rebuild when newer segment arrives on restart");

    // 4. Case-insensitive EIP-55 checksummed ourWallet must recognize WIN_OUR_TX, and same-sender/single-pool txs must NOT be flagged as winners
    const mixedCaseWallet = "0xAbCdEf0123456789AbCdEf0123456789AbCdEf01";
    const poolA = "0x1111111111111111111111111111111111111111";
    const poolB = "0x2222222222222222222222222222222222222222";
    const swapTopic = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
    const rpc: ReplayRpcClient = {
      rpcUrl: "http://mock",
      async call<T>(method: string): Promise<T> {
        if (method === "eth_getTransactionReceipt") {
          return {
            transactionHash: vHash,
            transactionIndex: "0x1",
            blockNumber: "0x100",
            blockHash: "0x" + "cc".repeat(32),
            from: "0x" + "44".repeat(20),
            to: poolA,
            status: "0x1",
            gasUsed: "0x30000",
            effectiveGasPrice: "0x3b9aca00",
            logs: [{ address: poolA, topics: [swapTopic], data: "0x" }],
          } as T;
        }
        if (method === "eth_getBlockByNumber") return { baseFeePerGas: "0x1dcd6500" } as T;
        if (method === "eth_getBlockReceipts") {
          return [
            { transactionHash: "0x" + "00".repeat(32), transactionIndex: "0x0", blockNumber: "0x100", blockHash: "0x" + "cc".repeat(32), from: "0x" + "01".repeat(20), to: null, status: "0x1", gasUsed: "0x5208", logs: [] },
            { transactionHash: vHash, transactionIndex: "0x1", blockNumber: "0x100", blockHash: "0x" + "cc".repeat(32), from: "0x" + "44".repeat(20), to: poolA, status: "0x1", gasUsed: "0x30000", logs: [{ address: poolA, topics: [swapTopic], data: "0x" }] },
            // Same sender as victim -> MUST be ignored
            { transactionHash: "0x" + "22".repeat(32), transactionIndex: "0x2", blockNumber: "0x100", blockHash: "0x" + "cc".repeat(32), from: "0x" + "44".repeat(20), to: poolA, status: "0x1", gasUsed: "0x30000", logs: [{ address: poolA, topics: [swapTopic], data: "0x" }, { address: poolB, topics: [swapTopic], data: "0x" }] },
            // Single-pool retail swap -> MUST be ignored
            { transactionHash: "0x" + "33".repeat(32), transactionIndex: "0x3", blockNumber: "0x100", blockHash: "0x" + "cc".repeat(32), from: "0x" + "99".repeat(20), to: poolA, status: "0x1", gasUsed: "0x30000", logs: [{ address: poolA, topics: [swapTopic], data: "0x" }] },
            // Our mixed-case wallet landing real 2-pool backrun at +3
            { transactionHash: "0x" + "44".repeat(32), transactionIndex: "0x4", blockNumber: "0x100", blockHash: "0x" + "cc".repeat(32), from: mixedCaseWallet.toLowerCase(), to: "0x" + "88".repeat(20), status: "0x1", gasUsed: "0x50000", logs: [{ address: poolA, topics: [swapTopic], data: "0x" }, { address: poolB, topics: [swapTopic], data: "0x" }] },
          ] as T;
        }
        throw new Error(`unexpected ${method}`);
      },
    };
    const pm = await runVictimOnChainPostmortem({
      rpc,
      victimTxHash: vHash,
      ourWallet: mixedCaseWallet,
      knownCatalogAddresses: new Set([poolA, poolB]),
    });
    assert.equal(pm.verdict, "WIN_OUR_TX");
    assert.equal(pm.onChainWinner?.txIndex, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
