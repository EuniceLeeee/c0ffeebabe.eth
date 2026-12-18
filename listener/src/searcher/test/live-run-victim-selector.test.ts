import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseShadowSubmissionGroupsFromContents,
  resolveShadowVictimWinner,
  selectShadowArbitrageWinner,
  type CompetitorTriageRecord,
} from "../competitor-triage.js";
import {
  findRecordedStateStreamBundlesForBlocks,
  LIVE_RUN_STATE_STREAM_FRAMES_FILE,
  loadLiveRunOrderflowIndex,
  loadLiveRunVictimGroups,
  pickActiveLiveRun,
  pickLatestEndedLiveRun,
  readStateStreamReplayBundlesForRun,
  readStateStreamReplayBundlesFromFile,
  resolveLiveRunSelection,
  stageLiveRunReadyInput,
} from "../live-run-victim-selector.js";
import {
  parseStateStreamReplaySummary,
  selectLiveRunStateStreamReplayBundles,
  summarizeStateStreamBatchReplays,
} from "../live-dryrun-replay-cli.js";
import {
  classifyVictimOrderflowVisibility,
  encodeOrderflowHeadFlags,
  encodeOrderflowRecord,
  orderflowSegmentBaseBlock,
  orderflowSegmentFileName,
} from "../orderflow/observed-orderflow-journal.js";

function hexHash(seed: string): string {
  return `0x${seed.repeat(64).slice(0, 64)}`;
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("resolveLiveRunSelection: latest picks newest meaningful ended run and skips active or warmup-only stopped runs", () => {
  const root = makeTempDir("live-run-sel-");
  try {
    // 1. Old ended meaningful run
    const r1 = join(root, "live-2026-12-15T06-00-00-000Z-11111111");
    mkdirSync(r1);
    writeFileSync(
      join(r1, "permit.json"),
      JSON.stringify({ status: "completed", mode: "backrun", firstTargetBlock: 26634001, lastTargetBlock: 26634100, startedAtMs: 1_700_000_000_000 }),
    );
    writeFileSync(join(r1, "window.json"), JSON.stringify({ activated: true, from: 26634000, to: 26634099 }));

    // 2. Newer ended meaningful run (expected for `latest`)
    const r2 = join(root, "live-2026-12-15T08-44-32-348Z-22222222");
    mkdirSync(r2);
    writeFileSync(
      join(r2, "permit.json"),
      JSON.stringify({ status: "stopped", mode: "backrun", firstTargetBlock: 26634614, lastTargetBlock: 26635113, startedAtMs: 1_700_001_000_000 }),
    );
    writeFileSync(join(r2, "window.json"), JSON.stringify({ activated: true, from: 26634613, to: 26635112 }));
    writeFileSync(join(r2, "backrun-builder-shadow.jsonl"), "");

    // 3. Even newer aborted warmup-only stopped run (no window activation, no shadow logs -> skipped by `latest`)
    const r3 = join(root, "live-2026-12-15T09-00-00-000Z-33333333");
    mkdirSync(r3);
    writeFileSync(join(r3, "permit.json"), JSON.stringify({ status: "stopped", mode: "backrun" }));
    writeFileSync(join(r3, "window.json"), JSON.stringify({ activated: false, from: 0, to: 0 }));

    // 4. Currently active run (expected for `active`, skipped by `latest`)
    const r4 = join(root, "live-2026-12-15T09-10-00-000Z-44444444");
    mkdirSync(r4);
    writeFileSync(join(r4, "permit.json"), JSON.stringify({ status: "active", mode: "backrun" }));
    writeFileSync(join(r4, "window.json"), JSON.stringify({ activated: true, from: 26635200, to: 26635699 }));

    const latest = resolveLiveRunSelection({ spec: "latest", runsRoot: root });
    assert.equal(latest.runId, "live-2026-12-15T08-44-32-348Z-22222222");
    assert.equal(latest.selector, "latest");
    assert.equal(latest.permitStatus, "stopped");
    assert.deepEqual(latest.shadowFilesPresent, ["backrun-builder-shadow.jsonl"]);

    const active = resolveLiveRunSelection({ spec: "active", runsRoot: root });
    assert.equal(active.runId, "live-2026-12-15T09-10-00-000Z-44444444");
    assert.equal(active.selector, "active");

    const explicitById = resolveLiveRunSelection({
      spec: "live-2026-12-15T06-00-00-000Z-11111111",
      runsRoot: root,
    });
    assert.equal(explicitById.runId, "live-2026-12-15T06-00-00-000Z-11111111");
    assert.equal(explicitById.selector, "explicit");

    const explicitByPath = resolveLiveRunSelection({ spec: r1, runsRoot: root });
    assert.equal(explicitByPath.runDir, r1);
    assert.equal(explicitByPath.selector, "explicit");

    assert.equal(pickLatestEndedLiveRun([]), null);
    assert.equal(pickActiveLiveRun([]), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseShadowSubmissionGroupsFromContents: merges multi-channel shadow files, preserves loweredMode, filters blocks", () => {
  const v1 = hexHash("a1");
  const v2 = hexHash("b2");

  const pubMempoolJsonl = [
    JSON.stringify({
      victimTxHash: v1,
      targetBlock: 26634620,
      mode: "live-builder-bundle",
      wave: 1,
      coinbaseBidWei: "100000000000000",
      grossProfitWeth: "120000000000000",
      netProfitWei: "5000000000000",
      gasUsed: "197000",
      baseGasCostWei: "15000000000000",
      amountInWeth: "50000000000000000",
      evalMs: 42,
      loweredMode: "symbolic(2/2)+v3",
      ts: "2026-12-15T08:50:18.136Z",
      edgeIds: ["edge-1", "edge-2"],
    }),
    JSON.stringify({
      victimTxHash: v2,
      targetBlock: 26634650,
      mode: "live-builder-bundle",
      wave: 1,
      coinbaseBidWei: "50000000000000",
      grossProfitWeth: "70000000000000",
      netProfitWei: "2000000000000",
      gasUsed: "210000",
      baseGasCostWei: "18000000000000",
      amountInWeth: "20000000000000000",
      evalMs: 31,
      edgeIds: ["edge-3"],
    }),
  ].join("\n");

  const mevBlockerJsonl = [
    JSON.stringify({
      victimTxHash: v1,
      targetBlock: 26634621,
      mode: "live-mev-blocker",
      wave: 2,
      coinbaseBidWei: "115000000000000",
      grossProfitWeth: "135000000000000",
      netProfitWei: "6000000000000",
      gasUsed: "195000",
      baseGasCostWei: "14000000000000",
      amountInWeth: "55000000000000000",
      evalMs: 28,
      loweredMode: "symbolic(2/2)+v3",
      ts: "2026-12-15T08:50:19.136Z",
      edgeIds: ["edge-2", "edge-9"],
    }),
  ].join("\n");

  const merged = parseShadowSubmissionGroupsFromContents([
    { label: "public-mempool", content: pubMempoolJsonl },
    { label: "mev-blocker", content: mevBlockerJsonl },
  ]);
  assert.equal(merged.length, 2);
  // Sorted newest maxTargetBlock first: v2 (26634650) then v1 (26634621)
  assert.equal(merged[0]!.victimTxHash, v2);
  assert.equal(merged[1]!.victimTxHash, v1);
  assert.equal(merged[1]!.submissionCount, 2);
  assert.deepEqual(merged[1]!.channels, ["mev-blocker", "public-mempool"]);
  assert.equal(merged[1]!.minTargetBlock, 26634620);
  assert.equal(merged[1]!.maxTargetBlock, 26634621);
  assert.equal(merged[1]!.bestBidWei, "115000000000000");
  assert.equal(merged[1]!.bestBidTargetBlock, 26634621);
  assert.equal(merged[1]!.bestBidLoweredMode, "symbolic(2/2)+v3");
  assert.equal(merged[1]!.fastestEvalMs, 28);
  assert.equal(merged[1]!.victimOrigin, "bundled");
  assert.deepEqual([...merged[1]!.edgeIds].sort(), ["edge-1", "edge-2", "edge-9"]);

  const filtered = parseShadowSubmissionGroupsFromContents(
    [
      { label: "public-mempool", content: pubMempoolJsonl },
      { label: "mev-blocker", content: mevBlockerJsonl },
    ],
    { fromBlock: 26634619, toBlock: 26634630 },
  );
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]!.victimTxHash, v1);
});

test("loadLiveRunVictimGroups: bundled vs seen mode with real orderflow journal segment and tight run window", () => {
  const root = makeTempDir("live-run-victims-");
  try {
    const runsRoot = join(root, "runs");
    const journalDir = join(root, "orderflow-journal");
    mkdirSync(runsRoot);
    mkdirSync(journalDir);

    const runDir = join(runsRoot, "live-2026-12-15T08-44-32-348Z-7ee62456");
    mkdirSync(runDir);
    const releaseDir = join(root, "releases", "r20261215-test");
    const runtimeInputDir = join(releaseDir, "runtime-input");
    mkdirSync(runtimeInputDir, { recursive: true });
    const fakeEdgeSha = "a".repeat(64);
    writeFileSync(join(releaseDir, "profile.json"), JSON.stringify({}));
    writeFileSync(
      join(runtimeInputDir, "sql-live-input.json"),
      JSON.stringify({
        format: "sql-live-input/v3",
        chainId: 1,
        swaps: {
          fromBlock: 26155910,
          toBlock: 26629572,
          rows: 167701,
          edgeSha256: fakeEdgeSha,
        },
      }),
    );
    writeFileSync(
      join(runDir, "request.json"),
      JSON.stringify({ strategy: "backrun", profilePath: join(releaseDir, "profile.json") }),
    );
    const t0 = 1_797_320_000_000;
    writeFileSync(
      join(runDir, "permit.json"),
      JSON.stringify({
        status: "stopped",
        mode: "backrun",
        firstTargetBlock: 26634620,
        lastTargetBlock: 26635120,
        startedAtMs: t0,
        validUntilMs: 0,
      }),
    );
    writeFileSync(join(runDir, "window.json"), JSON.stringify({ activated: true, from: 26634619, to: 26635119 }));
    writeFileSync(
      join(runDir, "events.jsonl"),
      [
        JSON.stringify({ block_number: 26634619, observed_at_ms: t0 + 1_000 }),
        JSON.stringify({ source_block: 26634630, source_head_seen_at_ms: t0 + 130_000 }),
      ].join("\n") + "\n",
    );

    const vBundled = hexHash("1a");
    const vSeenAdmitted = hexHash("2b");
    const vSeenFilteredDrop = hexHash("3c");
    const vLaterRunOutOfWindow = hexHash("4d");

    writeFileSync(
      join(runDir, "backrun-builder-shadow.jsonl"),
      JSON.stringify({
        victimTxHash: vBundled,
        targetBlock: 26634625,
        mode: "live-builder-bundle",
        wave: 1,
        coinbaseBidWei: "100000000000000",
        grossProfitWeth: "120000000000000",
        netProfitWei: "5000000000000",
        gasUsed: "197000",
        baseGasCostWei: "15000000000000",
        amountInWeth: "50000000000000000",
        edgeIds: ["e1"],
      }) + "\n",
    );

    // Encode real orderflow segment covering head blocks 26634619..26634640
    const segBase = orderflowSegmentBaseBlock(26634624);
    const flags = {
      mevBlockerConnected: true,
      publicMempoolConnected: true,
      publicMempoolSpan2: true,
      mevBlockerSpan2: true,
    };
    const flagsMask = encodeOrderflowHeadFlags(flags);
    const records = [
      encodeOrderflowRecord({
        kind: "head_observed",
        headBlock: 26634624,
        seenAtMs: t0 + 50_000,
        hash: hexHash("99"),
        flagsMask,
        flags,
      }),
      encodeOrderflowRecord({
        kind: "tx_admitted",
        source: "public-mempool",
        dropReason: "none",
        headBlock: 26634624,
        seenAtMs: t0 + 52_000,
        hash: vBundled,
      }),
      encodeOrderflowRecord({
        kind: "tx_admitted",
        source: "mev-blocker",
        dropReason: "none",
        headBlock: 26634626,
        seenAtMs: t0 + 75_000,
        hash: vSeenAdmitted,
      }),
      encodeOrderflowRecord({
        kind: "tx_filtered_drop",
        source: "public-mempool",
        dropReason: "unmatched_address",
        headBlock: 26634627,
        seenAtMs: t0 + 85_000,
        hash: vSeenFilteredDrop,
      }),
      // Beyond observedMaxBlock (26634630) + later timestamp -> must be excluded from stopped run!
      encodeOrderflowRecord({
        kind: "tx_admitted",
        source: "public-mempool",
        dropReason: "none",
        headBlock: 26634650,
        seenAtMs: t0 + 400_000,
        hash: vLaterRunOutOfWindow,
      }),
    ];
    writeFileSync(join(journalDir, orderflowSegmentFileName(segBase)), Buffer.concat(records));

    // 1. Default `bundled` mode: ONLY bundled victim
    const bundledRes = loadLiveRunVictimGroups({
      spec: "latest",
      victimMode: "bundled",
      runsRoot,
      orderflowJournalDir: journalDir,
    });
    assert.equal(bundledRes.runInfo.runId, "live-2026-12-15T08-44-32-348Z-7ee62456");
    assert.equal(bundledRes.runInfo.releaseDir, releaseDir);
    assert.equal(bundledRes.runInfo.runtimeInputDir, runtimeInputDir);
    assert.equal(bundledRes.runInfo.runtimeInputEdgeSha256, fakeEdgeSha);
    const stagedReady = stageLiveRunReadyInput({
      runInfo: bundledRes.runInfo,
      stageRootDir: join(root, "staged-ready"),
    });
    assert.ok(stagedReady !== null);
    assert.equal(stagedReady.readyDir, runtimeInputDir);
    assert.equal(stagedReady.fromBlock, 26155910);
    assert.equal(stagedReady.toBlock, 26629572);
    assert.equal(stagedReady.edgeRows, 167701);
    assert.equal(stagedReady.edgeSha256, fakeEdgeSha);
    assert.equal(bundledRes.effectiveFromBlock, 26634619);
    assert.equal(bundledRes.effectiveToBlock, 26634630);
    assert.equal(bundledRes.groups.length, 1);
    assert.equal(bundledRes.groups[0]!.victimTxHash, vBundled);
    assert.equal(bundledRes.groups[0]!.victimOrigin, "bundled");
    assert.equal(bundledRes.stats.bundledVictims, 1);
    assert.equal(bundledRes.stats.seenOnlyVictims, 0);

    // 2. `seen` mode: bundled + seen-admitted (deduped), excludes filtered_drop & out-of-window later run
    const seenRes = loadLiveRunVictimGroups({
      spec: "latest",
      victimMode: "seen",
      runsRoot,
      orderflowJournalDir: journalDir,
    });
    assert.equal(seenRes.groups.length, 2);
    // Bundled victim comes first
    assert.equal(seenRes.groups[0]!.victimTxHash, vBundled);
    assert.equal(seenRes.groups[0]!.victimOrigin, "bundled");
    assert.equal(seenRes.groups[0]!.submissionCount, 1);
    // Seen-only victim comes second with submissionCount=0
    assert.equal(seenRes.groups[1]!.victimTxHash, vSeenAdmitted);
    assert.equal(seenRes.groups[1]!.victimOrigin, "seen-only");
    assert.equal(seenRes.groups[1]!.submissionCount, 0);
    assert.equal(seenRes.groups[1]!.bestBidWei, "0");
    assert.deepEqual(seenRes.groups[1]!.channels, ["mev-blocker"]);
    assert.equal(seenRes.stats.bundledVictims, 1);
    assert.equal(seenRes.stats.seenOnlyVictims, 1);

    // 3. `seen` mode with `includeFilteredDrops: true` includes vSeenFilteredDrop too
    const seenWithDrops = loadLiveRunVictimGroups({
      spec: "latest",
      victimMode: "seen",
      runsRoot,
      orderflowJournalDir: journalDir,
      includeFilteredDrops: true,
    });
    assert.equal(seenWithDrops.groups.length, 3);
    assert.ok(seenWithDrops.groups.some((g) => g.victimTxHash === vSeenFilteredDrop));
    assert.ok(!seenWithDrops.groups.some((g) => g.victimTxHash === vLaterRunOutOfWindow));

    // 4. `loadLiveRunOrderflowIndex` classifies visibility for dual-column replay
    const idx = loadLiveRunOrderflowIndex({
      orderflowJournalDir: journalDir,
      fromBlock: 26634619,
      toBlock: 26634630,
    });
    assert.ok(idx !== null);
    const vis = classifyVictimOrderflowVisibility(idx, 26634625, vBundled);
    assert.equal(vis.status, "SEEN_ADMITTED");
    assert.equal(vis.source, "public-mempool");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveShadowVictimWinner + selectShadowArbitrageWinner: detects sandwich frontrun+backrun pair as COMPETITOR_WON", async () => {
  const poolAddr = "0x1111111111111111111111111111111111111111";
  const swapTopic = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
  const frontHash = hexHash("f1");
  const victimHash = hexHash("a2");
  const backHash = hexHash("b3");
  const botContract = "0x2222222222222222222222222222222222222222";
  const botEoa = "0x3333333333333333333333333333333333333333";
  const victimEoa = "0x4444444444444444444444444444444444444444";

  const makeLog = () => ({ address: poolAddr, topics: [swapTopic], data: "0x" });

  const mockBlock = {
    number: "0x1966001",
    parentHash: hexHash("00"),
    baseFeePerGas: "0x3b9aca00",
    transactions: [
      { hash: frontHash, from: botEoa, to: botContract },
      { hash: victimHash, from: victimEoa, to: "0x5555555555555555555555555555555555555555" },
      { hash: backHash, from: botEoa, to: botContract },
    ],
  };
  const mockReceipts = [
    { transactionHash: frontHash, transactionIndex: "0x0", blockNumber: "0x1966001", status: "0x1", from: botEoa, to: botContract, logs: [makeLog()] },
    { transactionHash: victimHash, transactionIndex: "0x1", blockNumber: "0x1966001", status: "0x1", from: victimEoa, to: "0x5555555555555555555555555555555555555555", logs: [makeLog()] },
    { transactionHash: backHash, transactionIndex: "0x2", blockNumber: "0x1966001", status: "0x1", from: botEoa, to: botContract, logs: [makeLog()] },
  ];

  const stage0 = await resolveShadowVictimWinner({
    rpcUrl: "http://127.0.0.1:0",
    victimTxHash: victimHash,
    victimReceipt: mockReceipts[1],
    shadowEdgeIds: [],
    botvmAddress: "0x9999999999999999999999999999999999999999",
    botvmOwner: "0x8888888888888888888888888888888888888888",
    rpcCall: async (method) => {
      if (method === "eth_getBlockByNumber") return mockBlock;
      if (method === "eth_getBlockReceipts") return mockReceipts;
      throw new Error(`unexpected rpc ${method}`);
    },
  });

  assert.equal(stage0.status, "CANDIDATES");
  assert.equal(stage0.sandwichFrontrunTxHash, frontHash);
  assert.equal(stage0.sandwichBackrunTxHash, backHash);
  assert.equal(stage0.candidates.length, 1);
  assert.equal(stage0.candidates[0]!.txHash, backHash);

  const mockSandwichTriage: CompetitorTriageRecord = {
    schema: "competitor-triage/v1",
    txHash: backHash,
    blockNumber: 26632193,
    txIndex: 2,
    txFrom: botEoa,
    txTo: botContract,
    strategyKind: "EXCLUDED",
    backrunSubkind: null,
    exclusionReason: "EXCLUDED_SANDWICH",
    exclusionDetail: "paired frontrun",
    victimTxHash: victimHash,
    victimTxIndex: 1,
    causalMethod: "resource-overlap-critical",
    replayTargetBlock: 26632193,
    prefixThroughIndex: 1,
    prefixTxIndices: [0, 1],
    prefixMode: "sparse-edge-touch",
    ethWethGrossWei: "2000000000000000",
    coinbaseInternalBribeWei: "1870000000000000",
    gasUsed: "160000",
    baseFeeCostWei: "16000000000000",
    priorityFeeCostWei: "0",
    profitMode: "ETH_WETH",
    cycleClosed: false,
    uncapturedCalls: [],
    legs: [],
    coverage: null,
  };

  const selection = selectShadowArbitrageWinner({
    stage0,
    triagedCandidates: [mockSandwichTriage],
  });
  assert.equal(selection.outcome, "COMPETITOR_WON");
  assert.equal(selection.reason, "sandwich_backrun_winner");
  assert.equal(selection.winnerTxHash, backHash);
  assert.equal(selection.competitorBot, botContract);
});

test("state-stream frame selector + batch replay summary helpers: reads live-run frames, auto-discovers covering runs, degrades cleanly when absent, and summarizes 280ms lowering metrics", () => {
  const root = makeTempDir("ss-live-sel-");
  try {
    const runsRoot = join(root, "runs");
    mkdirSync(runsRoot);

    // Run 1 (older, NO state-stream-frames.jsonl -> graceful available=false)
    const oldRunDir = join(runsRoot, "live-2026-12-17T01-00-00-000Z-aaaa1111");
    mkdirSync(oldRunDir);
    writeFileSync(
      join(oldRunDir, "permit.json"),
      JSON.stringify({
        status: "completed",
        mode: "backrun",
        firstTargetBlock: 26_654_001,
        lastTargetBlock: 26_654_050,
        startedAtMs: 1_765_900_000_000,
      }),
    );
    writeFileSync(join(oldRunDir, "window.json"), JSON.stringify({ activated: true, from: 26_654_000, to: 26_654_049 }));

    // Run 2 (newer, WITH recorded state-stream-frames.jsonl across blocks 26654488 & 26654541)
    const newRunDir = join(runsRoot, "live-2026-12-18T03-03-47-484Z-bbbb2222");
    mkdirSync(newRunDir);
    writeFileSync(
      join(newRunDir, "permit.json"),
      JSON.stringify({
        status: "completed",
        mode: "backrun",
        firstTargetBlock: 26_654_442,
        lastTargetBlock: 26_654_541,
        startedAtMs: 1_766_027_000_000,
      }),
    );
    writeFileSync(join(newRunDir, "window.json"), JSON.stringify({ activated: true, from: 26_654_441, to: 26_654_540 }));

    const framesFilePath = join(newRunDir, LIVE_RUN_STATE_STREAM_FRAMES_FILE);
    const lines = [
      JSON.stringify({
        type: "policy",
        schema: "state-stream-frames/v1",
        streamName: "titan-eu",
        policy: { evalTimeoutMs: 280, maxProbeEdges: 60 },
      }),
      JSON.stringify({
        type: "frame",
        schema: "state-stream-frames/v1",
        parentBlock: 26_654_487,
        parentBlockHash: hexHash("48"),
        parentTimestampSec: 1_766_027_500,
        streamName: "titan-eu",
        frame: {
          streamName: "titan-eu",
          seq: 10,
          targetBlock: 26_654_488,
          receivedAtMs: 1_766_027_502_000,
          earliestExpiresAtMs: 1_766_027_503_500,
          mergedStateDiff: {},
        },
      }),
      JSON.stringify({
        type: "frame",
        schema: "state-stream-frames/v1",
        parentBlock: 26_654_540,
        parentBlockHash: hexHash("54"),
        parentTimestampSec: 1_766_028_100,
        streamName: "bombora",
        frame: {
          streamName: "bombora",
          seq: 20,
          targetBlock: 26_654_541,
          receivedAtMs: 1_766_028_102_000,
          earliestExpiresAtMs: 1_766_028_103_500,
          mergedStateDiff: {},
        },
      }),
    ];
    writeFileSync(framesFilePath, lines.join("\n") + "\n");

    const oldInfo = resolveLiveRunSelection({ spec: oldRunDir, runsRoot });
    const oldFrames = readStateStreamReplayBundlesForRun(oldInfo);
    assert.equal(oldFrames.available, false);
    assert.equal(oldFrames.bundles.length, 0);

    const newInfo = resolveLiveRunSelection({ spec: "latest", runsRoot });
    const loadedAll = readStateStreamReplayBundlesForRun(newInfo);
    assert.equal(loadedAll.available, true);
    assert.equal(loadedAll.sourceRunId, "live-2026-12-18T03-03-47-484Z-bbbb2222");
    assert.equal(loadedAll.bundles.length, 2);
    assert.equal(loadedAll.bundlesByBlock.get(26_654_488)?.[0]?.policy?.evalTimeoutMs, 280);

    // Filter by explicit block set + explicit file reader
    const fromFileFiltered = readStateStreamReplayBundlesFromFile(framesFilePath, {
      targetBlocks: new Set([26_654_541]),
    });
    assert.equal(fromFileFiltered.available, true);
    assert.equal(fromFileFiltered.bundles.length, 1);
    assert.equal(fromFileFiltered.bundles[0]!.streamName, "bombora");

    // Auto-discovery across runsRoot for batch `--tx` / `--tx-file`
    const discovered = findRecordedStateStreamBundlesForBlocks({
      targetBlocks: [26_654_488, 26_654_999],
      runsRoot,
    });
    assert.equal(discovered.available, true);
    assert.equal(discovered.bundles.length, 1);
    assert.equal(discovered.bundles[0]!.parentBlock, 26_654_487);

    // Bundle selection: shadow-clue blocks prioritized; 0-clue fallback selects bounded recorded blocks
    const selectedByClue = selectLiveRunStateStreamReplayBundles({
      loaded: loadedAll,
      shadowClues: [
        {
          targetBlock: 26_654_541,
          streamName: "bombora",
          signalId: "sig-1",
          wave: 2,
          mode: "live",
          bestBidWei: "36930000000000",
          grossWei: "65000000000000",
          netWei: "10000000000000",
          gasUsed: "559000",
          loweredMode: "symbolic(2/2)",
        } as never,
      ],
    });
    assert.deepEqual(
      selectedByClue.map((b) => b.parentBlock + 1),
      [26_654_541],
    );

    const selectedFallback = selectLiveRunStateStreamReplayBundles({
      loaded: loadedAll,
      shadowClues: [],
      fallbackMaxBlocks: 1,
    });
    assert.deepEqual(
      selectedFallback.map((b) => b.parentBlock + 1),
      [26_654_488],
    );

    // Parse single-block replay summary + aggregate across blocks
    const parsedSummary = parseStateStreamReplaySummary(
      {
        replayable: true,
        refusalReason: null,
        streamName: "titan-eu",
        targetBlock: 26_654_488,
        framesInput: 3,
        framesEvaluated: 3,
        wavesDispatched: 2,
        effectivePolicy: { evalTimeoutMs: 280 },
        bestGrossWei: "1413000000000000",
        bestNetWei: "65000000000000",
        waves: [
          {
            seq: 10,
            wave: 1,
            targetBlock: 26_654_488,
            grossProfitWei: "1413000000000000",
            coinbaseBidWei: "1300000000000000",
            netProfitWei: "48000000000000",
            gasUsed: "1030000",
            loweredMode: null,
            evalMs: 140.2,
          },
          {
            seq: 10,
            wave: 2,
            targetBlock: 26_654_488,
            grossProfitWei: "1413000000000000",
            coinbaseBidWei: "1355000000000000",
            netProfitWei: "65000000000000",
            gasUsed: "320000",
            loweredMode: "symbolic(2/2)",
            evalMs: 245.5,
          },
        ],
        wallElapsedMs: 410,
      },
      "/tmp/replay-488",
    );
    assert.equal(parsedSummary.loweredWaveCount, 1);
    assert.equal(parsedSummary.loweredWaveRate, 0.5);
    assert.equal(parsedSummary.withinBudgetWaveCount, 2);
    assert.equal(parsedSummary.bestGasUsed, "320000");
    assert.equal(parsedSummary.bestLoweredMode, "symbolic(2/2)");
    assert.equal(parsedSummary.bestBidWei, "1355000000000000");
    assert.equal(parsedSummary.maxWaveEvalMs, 245.5);

    const agg = summarizeStateStreamBatchReplays({
      enabled: true,
      loaded: loadedAll,
      selectedCount: 1,
      results: [parsedSummary],
    });
    assert.equal(agg.framesAvailable, true);
    assert.equal(agg.bundlesRecorded, 2);
    assert.equal(agg.bundlesExecuted, 1);
    assert.equal(agg.bundlesReplayable, 1);
    assert.equal(agg.totalLoweredWaves, 1);
    assert.equal(agg.loweredWaveRate, 0.5);
    assert.equal(agg.withinBudgetWaveRate, 1);
    assert.equal(agg.bestBidEth, "0.001355");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
