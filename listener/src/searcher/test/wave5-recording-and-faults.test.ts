import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { ethers } from "ethers";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import {
  BackrunOverlayGraph,
  type NativeAsyncOverlayResult,
  type NativeJointGraphSession,
} from "../backrun/backrun-overlay-graph.js";
import type { BackrunBlockHeader } from "../backrun/types.js";
import type { EffectiveMidRow } from "../blockscan-effective-mid.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";
import {
  DEFAULT_BOMBORA_FEE_RECIPIENT,
  type BuilderStateStreamSnapshot,
} from "../orderflow/builder-state-stream-source.js";
import {
  computeStateDiffDigest,
  type SanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";
import {
  DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES,
  DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK,
  LatestWinsStateStreamRunner,
  LiveStateStreamFrameRecorder,
  parseBuilderStateStreamTriggerEnv,
  serializeBackrunRecordingFacts,
  startBuilderStateStreamTrigger,
  type StateStreamRecordingGapRecord,
} from "../runtime/builder-state-stream-trigger.js";
import {
  listStateStreamFrameSegmentFiles,
  listStateStreamFrameSegmentsWithIndices,
  parseRecordedLiveStateStreamFramesFiles,
  reconcileRecordedStateStreamFrames,
} from "../backrun/state-stream-historical-replay.js";
import {
  readStateStreamReplayBundlesForRunAsync,
  readStateStreamReplayBundlesFromFile,
} from "../live-run-victim-selector.js";
import { summarizeStateStreamBatchReplays } from "../live-dryrun-replay-cli.js";
import {
  BuilderBundleExecutor,
  type StateStreamWaveDispositionEvent,
} from "../execution/builder-bundle-channel.js";

const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const TOKEN_A = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TOKEN_B = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const TOKEN_C = "0x6b175474e89094c44da98b954eedeac495271d0f";
const POOL_1 = "0x1111111111111111111111111111111111111111";
const POOL_2 = "0x2222222222222222222222222222222222222222";
const POOL_3 = "0x3333333333333333333333333333333333333333";
const POOL_4 = "0x4444444444444444444444444444444444444444";
const POOL_5 = "0x5555555555555555555555555555555555555555";
const POOL_6 = "0x6666666666666666666666666666666666666666";
const EXECUTOR = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const OWNER = "0xdddddddddddddddddddddddddddddddddddddddd";
const TARGET_BLOCK = 26_700_001;

function hexWord(n: number | bigint): string {
  return "0x" + BigInt(n).toString(16).padStart(64, "0");
}

function makeHeader(blockNumber: number, hashByte: string, tsSec = 1_767_000_000): BackrunBlockHeader {
  return {
    number: blockNumber,
    hash: "0x" + hashByte.repeat(32),
    parentHash: "0x" + "00".repeat(32),
    timestamp: tsSec,
    baseFeePerGas: 10_000_000_000n,
    gasLimit: 30_000_000n,
  };
}

function makeSnapshot(opts: {
  readonly streamName?: string;
  readonly connectionEpoch?: number;
  readonly seq: number;
  readonly targetBlock: number | null;
  readonly receivedAtMs: number;
  readonly expiresInMs?: number;
  readonly withdrawn?: boolean;
  readonly extraSlotCount?: number;
  readonly uniqueSalt?: number;
}): BuilderStateStreamSnapshot {
  const streamName = opts.streamName ?? "bombora";
  const connectionEpoch = opts.connectionEpoch ?? 1;
  const withdrawn = opts.withdrawn === true;
  let mergedStateDiff: SanitizedStateDiffOverrides;
  let slotCount = 0;
  if (withdrawn) {
    mergedStateDiff = Object.freeze({});
  } else {
    const slots: Record<string, string> = {};
    const count = Math.max(1, opts.extraSlotCount ?? 1);
    const salt = opts.uniqueSalt ?? opts.seq;
    for (let i = 0; i < count; i++) {
      slots[hexWord(i + 1)] = hexWord(BigInt(salt) * 1_000_000n + BigInt(connectionEpoch) * 100_000n + BigInt(i + 1));
    }
    slotCount = count;
    mergedStateDiff = Object.freeze({
      [POOL_1]: Object.freeze(slots),
    });
  }
  const digest = computeStateDiffDigest(mergedStateDiff);
  return Object.freeze({
    streamName,
    wsUrl: "wss://secret.example/ws?token=DO_NOT_LEAK_TOKEN",
    connectionEpoch,
    seq: opts.seq,
    targetBlock: opts.targetBlock,
    targetSlot: null,
    feeRecipient: DEFAULT_BOMBORA_FEE_RECIPIENT,
    hasTrustedMetadata: !withdrawn,
    receivedAtMs: opts.receivedAtMs,
    earliestExpiresAtMs: opts.receivedAtMs + (opts.expiresInMs ?? 1_500),
    activeVenueCount: withdrawn ? 0 : 1,
    venues: withdrawn
      ? Object.freeze([])
      : Object.freeze([
          Object.freeze({
            venueKey: `${streamName}:fermi`,
            quoteAddress: POOL_2,
            maker: "Fermi",
            pricedAddresses: Object.freeze([POOL_2]),
            stateDiffAddresses: Object.freeze([POOL_1]),
            stateDiff: mergedStateDiff,
            inputDigest: digest,
            updatedAtMs: opts.receivedAtMs,
            expiresAtMs: opts.receivedAtMs + (opts.expiresInMs ?? 1_500),
          }),
        ]),
    pricedAddresses: withdrawn ? Object.freeze([]) : Object.freeze([POOL_2]),
    stateDiffAddresses: withdrawn ? Object.freeze([]) : Object.freeze([POOL_1]),
    withdrawnAddresses: withdrawn ? Object.freeze([POOL_2]) : Object.freeze([]),
    conflictingAddresses: Object.freeze([]),
    mergedStateDiff,
    stateDiffDigest: digest,
    slotCount,
    venueInputDigests: withdrawn ? Object.freeze({}) : Object.freeze({ [`${streamName}:fermi`]: digest }),
  });
}

function makeWave(head: BackrunBlockHeader, tag: string): BackrunEvaluatedWave {
  const gasUsed = 200_000n;
  const nextBaseFeePerGas = head.baseFeePerGas;
  const expectedBaseGasCostWei = gasUsed * nextBaseFeePerGas;
  const coinbaseBidWei = 2n * 10n ** 15n;
  const expectedNetProfitWei = 1n * 10n ** 15n;
  const expectedGrossProfitWeth = coinbaseBidWei + expectedBaseGasCostWei + expectedNetProfitWei;
  const calldata = `0x061cf194${"1".repeat(64)}`;
  return {
    wave: 1,
    victimTxHash: ethers.id(tag),
    victimSource: "builder-state-stream",
    replacementUuid: `state-stream:bombora:${head.number + 1}`,
    targetBlock: head.number + 1,
    originHeadNumber: head.number,
    parentBlockHash: head.hash,
    sourceGeneration: head.number,
    routeId: "e1->e2",
    edgeIds: ["e1", "e2"],
    amountInWeth: 10n ** 17n,
    profitToken: WETH,
    bribeMode: "coinbase-transfer",
    executeCalldataHex: calldata,
    sweepCalldataHex: calldata,
    expectedGrossProfitWeth,
    expectedBaseGasCostWei,
    coinbaseBidWei,
    expectedNetProfitWei,
    gasUsed,
    nextBaseFeePerGas,
    evalMs: 4,
    paymentMode: "coinbase",
    calldata,
    to: EXECUTOR,
    value: 0n,
  } as unknown as BackrunEvaluatedWave;
}

function makeTempLivePermit(walletAddress: string, targetBlock: number): { readonly restore: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "w5b-permit-"));
  const path = join(dir, "permit.json");
  const runId = `w5b-permit-${Date.now()}`;
  const prevPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevId = process.env.SEARCHER_LIVE_SESSION_ID;
  const now = Date.now();
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: 1,
      runId,
      mode: "backrun",
      profitMode: "positive-ev",
      wallet: walletAddress,
      executor: EXECUTOR,
      chainId: 1,
      status: "active",
      firstTargetBlock: targetBlock,
      lastTargetBlock: targetBlock + 10,
      maxBlocks: 11,
      startedAtMs: now - 1_000,
      deadlineAtMs: now + 60_000,
      validUntilMs: now + 20_000,
      baselineBalanceWei: "100000000000000000",
      minimumBalanceWei: "80000000000000000",
      maxWalletWei: "200000000000000000",
    }),
    { mode: 0o600 },
  );
  chmodSync(path, 0o600);
  process.env.SEARCHER_LIVE_SESSION_PATH = path;
  process.env.SEARCHER_LIVE_SESSION_ID = runId;
  return {
    restore() {
      if (prevPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
      else process.env.SEARCHER_LIVE_SESSION_PATH = prevPath;
      if (prevId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
      else process.env.SEARCHER_LIVE_SESSION_ID = prevId;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface TestEdgeSpec {
  readonly edgeId: string;
  readonly poolAddress: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly quote?: { readonly amountIn: bigint; readonly amountOut: bigint };
}

function makeEdge(spec: TestEdgeSpec): TokenEdge {
  return {
    adapterId: "test:swap",
    target: spec.poolAddress.toLowerCase(),
    instanceKey: spec.poolAddress.toLowerCase(),
    tokenIn: spec.tokenIn.toLowerCase(),
    tokenOut: spec.tokenOut.toLowerCase(),
    canonicalEdgeId: spec.edgeId,
    slotKind: "swap",
    ...deriveEdgeTaxonomy("swap", undefined),
  } as unknown as TokenEdge;
}

function makePricingPublication(
  blockNumber: number,
  specs: readonly TestEdgeSpec[],
): BlockScanStateSnapshot {
  const hash = ("0x" + "aa".repeat(32)).toLowerCase();
  const edges = Object.freeze(specs.map(makeEdge));
  const rows = new Map<string, EffectiveMidRow>();
  specs.forEach((spec, idx) => {
    if (!spec.quote) return;
    const edge = edges[idx]!;
    rows.set(spec.edgeId, {
      edgeId: spec.edgeId,
      status: "quoted",
      effectiveMid: Number(spec.quote.amountOut) / Number(spec.quote.amountIn),
      amountIn: spec.quote.amountIn,
      amountOut: spec.quote.amountOut,
      instanceKey: edge.target.toLowerCase(),
      tokenIn: edge.tokenIn,
      tokenOut: edge.tokenOut,
    } as EffectiveMidRow);
  });
  return {
    graph: { edges },
    sourceBlock: blockNumber,
    sourceBlockHash: hash,
    generation: 1,
    effectiveMids: {
      source: { number: blockNumber, hash, generation: 1 },
      reference: "default",
      referenceWethInput: 1n,
      complete: true,
      wallMs: 0,
      rows,
    },
  } as unknown as BlockScanStateSnapshot;
}

test("Wave 5B Item 1 (`迟到结果不发送`): aborted or past-deadline wave is NEVER dispatched to builders", async (t) => {
  const head = makeHeader(TARGET_BLOCK - 1, "a1", Math.floor(Date.now() / 1000) - 1);
  let now = head.timestamp * 1_000 + 2_000;

  const dispatched: number[] = [];
  const dropped: Array<{ seq: number; reason: string }> = [];

  const runner = new LatestWinsStateStreamRunner({
    victimRuntime: {
      currentHead: () => head,
      graph: {
        currentSourceBlock: head.number,
        currentSourceBlockHash: head.hash,
        currentSourceGeneration: head.number,
        quotedEdgeCount: 10,
        standbyEdgeCount: 2,
      },
      resolveStateStreamEdges: () => ({
        pricedEdgeIds: ["e1"],
        stateDiffEdgeIds: ["e1"],
        skippedBlockMismatch: false,
      }),
      evaluateStateOverride: async () => {
        throw new Error("unused");
      },
      evaluateStateStreamSnapshot: async ({ snapshot, signal, onWaveReady }) => {
        if (snapshot.seq === 1) {
          // Simulate evaluator finishing AFTER frame hard deadline (evalTimeoutMs=80) without honoring signal
          now += 95;
          await onWaveReady?.(makeWave(head, "late-deadline"));
          return {
            victimTxHash: ethers.id("late-1"),
            outcome: "profitable_opportunity",
            targetBlock: TARGET_BLOCK,
            timingsMs: { total: 95 },
          };
        }
        // seq === 2: simulate abort firing right before wave emits
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(signal?.aborted, true, "outer timer must have aborted late frame");
        await onWaveReady?.(makeWave(head, "late-aborted"));
        return {
          victimTxHash: ethers.id("late-2"),
          outcome: "deadline_or_aborted",
          targetBlock: TARGET_BLOCK,
          timingsMs: { total: 120 },
        };
      },
    },
    evalTimeoutMs: 80,
    maxProbeEdges: 60,
    nowMs: () => now,
    onWaveDropped: (_wave, snap, reason) => {
      dropped.push({ seq: snap.seq, reason });
    },
    onWave: async (_wave, ctx) => {
      dispatched.push(ctx.snapshot.seq);
    },
  });

  // Case 1a: clock exceeds frame hard deadline before onWaveReady -> dropped as frame_deadline_exceeded, 0 dispatches
  runner.enqueue(makeSnapshot({ seq: 1, targetBlock: TARGET_BLOCK, receivedAtMs: now, expiresInMs: 5_000 }));
  for (let i = 0; i < 50 && dropped.length < 1; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(dispatched.length, 0, "past-deadline wave must NEVER be dispatched");
  assert.deepEqual(dropped, [{ seq: 1, reason: "frame_deadline_exceeded" }]);

  // Case 1b: AbortSignal triggers before onWaveReady -> dropped as frame_aborted, 0 dispatches
  runner.enqueue(makeSnapshot({ seq: 2, targetBlock: TARGET_BLOCK, receivedAtMs: now, expiresInMs: 5_000 }));
  for (let i = 0; i < 80 && dropped.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(dispatched.length, 0, "aborted wave must NEVER be dispatched");
  assert.deepEqual(dropped[1], { seq: 2, reason: "frame_aborted" });
  runner.stop();

  // Case 1c: End-to-end trigger test verifying builderTransport receives 0 HTTP calls on late wave
  const dir = mkdtempSync(join(tmpdir(), "w5b-late-drop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let builderCalls = 0;
  let emitWs!: (data: string) => void;
  let evalDone = false;

  const trigger = await startBuilderStateStreamTrigger({
    runtime: {} as never,
    sharedVictimRuntime: {
      graph: { currentSourceBlock: head.number, currentSourceGeneration: head.number, quotedEdgeCount: 1, standbyEdgeCount: 0 },
      currentHead: () => head,
      ready: async () => head,
      settled: async () => {},
      timeline: () => ({}),
      onHeadResolved: () => () => {},
      evaluateStateStreamSnapshot: async ({ onWaveReady }: { onWaveReady?: (w: BackrunEvaluatedWave) => Promise<void> }) => {
        await new Promise((r) => setTimeout(r, 85)); // past evalTimeoutMs=40
        await onWaveReady?.(makeWave(head, "late-e2e"));
        evalDone = true;
        return { victimTxHash: ethers.id("late-e2e"), outcome: "deadline_or_aborted", targetBlock: TARGET_BLOCK, timingsMs: { total: 85 } };
      },
    } as never,
    provider: {} as never,
    rpcUrl: "http://127.0.0.1:1",
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    dryRun: true,
    env: {
      SEARCHER_BUILDER_STATE_STREAM_URLS: "bombora",
      SEARCHER_STATE_STREAM_EVAL_TIMEOUT_MS: "40",
      SEARCHER_STATE_STREAM_SHADOW_LOG: join(dir, "state-stream-shadow.jsonl"),
      SEARCHER_LIVE_SESSION_ID: "live-late-check",
    },
    builderTransport: async () => {
      builderCalls++;
      return { ok: true, status: 200, body: "{}" } as never;
    },
    webSocketFactory: () => {
      const sock = {
        readyState: 1,
        onopen: null as ((e: unknown) => void) | null,
        onmessage: null as ((e: { data: unknown }) => void) | null,
        onclose: null,
        onerror: null,
        close() {
          this.readyState = 3;
        },
      };
      emitWs = (data) => sock.onmessage?.({ data });
      queueMicrotask(() => sock.onopen?.({}));
      return sock;
    },
  });
  try {
    emitWs(
      JSON.stringify({
        venues: [
          {
            maker: "Fermi",
            quoteAddress: POOL_2,
            blockNumber: TARGET_BLOCK,
            slot: Math.floor((head.timestamp + 12 - 1_606_824_023) / 12),
            timestamp: (BigInt(Date.now()) * 1_000_000n).toString(),
            pricedAddresses: [POOL_2],
            assetPairs: [{ token_1: WETH, token_2: TOKEN_A }],
            pairSequences: [1],
            stateOverride: { [POOL_1]: { stateDiff: { [hexWord(1)]: hexWord(42) } } },
          },
        ],
      }),
    );
    for (let i = 0; i < 80 && !evalDone; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(evalDone, true);
    assert.equal(builderCalls, 0, "late wave must NEVER reach builderTransport");
  } finally {
    await trigger.stop();
  }
});

test("Wave 5B Item 4: BackrunOverlayGraph populates 1-based inBucketRank and mergedRank across hop buckets", async () => {
  // Build a small multi-hop graph with distinct 2-hop and 3-hop profitable overlay cycles.
  // Slot order from specs:
  //   0: ov-weth-a  (WETH -> A)
  //   1: ret2-fast  (A -> WETH)
  //   2: ret2-slow  (A -> WETH)
  //   3: mid-a-b    (A -> B)
  //   4: mid-b-weth (B -> WETH)
  //   5: mid-a-c    (A -> C)
  //   6: mid-c-weth (C -> WETH)
  const baseAmt = 10n ** 18n;
  const specs: TestEdgeSpec[] = [
    { edgeId: "ov-weth-a", poolAddress: POOL_1, tokenIn: WETH, tokenOut: TOKEN_A, quote: { amountIn: baseAmt, amountOut: baseAmt } },
    { edgeId: "ret2-fast", poolAddress: POOL_2, tokenIn: TOKEN_A, tokenOut: WETH, quote: { amountIn: baseAmt, amountOut: baseAmt } },
    { edgeId: "ret2-slow", poolAddress: POOL_3, tokenIn: TOKEN_A, tokenOut: WETH, quote: { amountIn: baseAmt, amountOut: (baseAmt * 98n) / 100n } },
    { edgeId: "mid-a-b", poolAddress: POOL_4, tokenIn: TOKEN_A, tokenOut: TOKEN_B, quote: { amountIn: baseAmt, amountOut: (baseAmt * 105n) / 100n } },
    { edgeId: "mid-b-weth", poolAddress: POOL_5, tokenIn: TOKEN_B, tokenOut: WETH, quote: { amountIn: baseAmt, amountOut: (baseAmt * 102n) / 100n } },
    { edgeId: "mid-a-c", poolAddress: POOL_6, tokenIn: TOKEN_A, tokenOut: TOKEN_C, quote: { amountIn: baseAmt, amountOut: (baseAmt * 101n) / 100n } },
    { edgeId: "mid-c-weth", poolAddress: "0x7777777777777777777777777777777777777777", tokenIn: TOKEN_C, tokenOut: WETH, quote: { amountIn: baseAmt, amountOut: (baseAmt * 101n) / 100n } },
  ];

  // Emit 4 cycles in deliberately scrambled spread order so finalize() must rank both within hop buckets and post-merge!
  const emittedCycles = [
    { indices: [0, 2], num: 1078n, den: 1000n },       // 2-hop #2 (+7.8%)
    { indices: [0, 5, 6], num: 1122n, den: 1000n },    // 3-hop #2 (+12.2%)
    { indices: [0, 3, 4], num: 1178n, den: 1000n },    // 3-hop #1 (+17.8%)
    { indices: [0, 1], num: 1100n, den: 1000n },       // 2-hop #1 (+10.0%)
  ];
  const mockSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({}),
    updateAndEnumerate: () => ({}),
    enumerateWithOverlay: () => ({}),
    enumerateWithOverlayAsync: async (): Promise<NativeAsyncOverlayResult> => ({
      stats: {},
      cycles: emittedCycles,
    }),
  };

  const graph = new BackrunOverlayGraph({ sessionFactory: () => mockSession });
  graph.applyPricing(makePricingPublication(TARGET_BLOCK - 1, specs));

  // Boost overlay edge ov-weth-a by +10% so all 4 cycles are evaluated & ranked!
  const res = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "ov-weth-a", amountIn: baseAmt, amountOut: (baseAmt * 110n) / 100n }],
    { fundingTokens: [WETH], maxHops: 4, maxCandidates: 10, minSpreadBps: 1, useFrozenClosure: false },
  );

  assert.equal(res.candidates.length, 4);
  // Merged ranks MUST be strictly 1..4 in spread descending order (3-hop#1, 3-hop#2, 2-hop#1, 2-hop#2)
  assert.deepEqual(
    res.candidates.map((c) => c.mergedRank),
    [1, 2, 3, 4],
  );
  // Check 1-based inBucketRank within 2-hop and 3-hop buckets
  const twoHops = res.candidates.filter((c) => c.hops === 2);
  const threeHops = res.candidates.filter((c) => c.hops === 3);
  assert.equal(twoHops.length, 2);
  assert.equal(threeHops.length, 2);
  assert.deepEqual(
    twoHops.map((c) => c.inBucketRank),
    [1, 2],
  );
  assert.deepEqual(
    threeHops.map((c) => c.inBucketRank),
    [1, 2],
  );
  assert.ok(twoHops[0]!.spreadBps > twoHops[1]!.spreadBps);
  assert.ok(threeHops[0]!.spreadBps > threeHops[1]!.spreadBps);

  // Also test under tight maxCandidates=2 (round-robin picks rank 1 from 2-hop and rank 1 from 3-hop!)
  const capped = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "ov-weth-a", amountIn: baseAmt, amountOut: (baseAmt * 110n) / 100n }],
    { fundingTokens: [WETH], maxHops: 4, maxCandidates: 2, minSpreadBps: 1, useFrozenClosure: false },
  );
  assert.equal(capped.candidates.length, 2);
  assert.deepEqual(
    capped.candidates.map((c) => c.mergedRank),
    [1, 2],
  );
  assert.deepEqual(
    capped.candidates.map((c) => c.inBucketRank),
    [1, 1],
  );
});

test("Wave 5B Case 4: >12 frames/block, all lifecycle outcomes, reconnect same-seq, >256 KiB single frame, >100 MiB multi-segment rotation -> 0 missing / 0 duplicate replay readback with exact R2/rank/selection/not_run facts", async (t) => {
  // Verify default env has removed the 12/block cap while retaining 32 MiB per-segment rotation threshold
  assert.equal(DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK, 0);
  assert.equal(DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES, 32 * 1024 * 1024);
  const defaultEnv = parseBuilderStateStreamTriggerEnv({ env: {} });
  assert.equal(defaultEnv.framesMaxPerBlock, 0);
  assert.equal(defaultEnv.framesMaxBytes, 32 * 1024 * 1024);

  const dir = mkdtempSync(join(tmpdir(), "w5b-case4-100m-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const framesPath = join(dir, "state-stream-frames.jsonl");
  const head = makeHeader(TARGET_BLOCK - 1, "b4");
  const baseTs = head.timestamp * 1_000 + 500;
  const runId = "live-case4-acceptance-001";

  const recorder = new LiveStateStreamFrameRecorder({
    filePath: framesPath,
    runId,
    // Default maxFramesPerBlock (unlimited) & default maxSegmentBytes (32 MiB) -> rotates past 100 MiB!
    maxQueue: 1024,
    maxQueueBytes: 64 * 1024 * 1024,
  });
  recorder.setStreamPolicy("bombora", {
    evalTimeoutMs: 280,
    maxProbeEdges: 60,
    slotCutoffGraceMs: 1200,
    minNetProfitWei: "1000000000000",
    minBidStepBps: 500,
    minBidStepWei: "5000000000000",
    maxReplacementsPerBlock: 24,
    maxSameSnapshotUpgrades: 1,
    requireTrustedMetadataForWave: false,
  });

  const expectedKeys = new Set<string>();
  const registerExpected = (stream: string, epoch: number, seq: number) => {
    expectedKeys.add(`${stream}|${epoch}|${seq}`);
  };

  // 1. Record 20 frames on SAME stream ("bombora") & SAME block (exceeding old 12/block cap!),
  //    covering unsubmitted, unselected, failed, withdrawn, coalesced, preempted, submitted + builder response.
  for (let seq = 1; seq <= 20; seq++) {
    const isWithdrawn = seq === 14;
    const snap = makeSnapshot({
      streamName: "bombora",
      connectionEpoch: 1,
      seq,
      targetBlock: TARGET_BLOCK,
      receivedAtMs: baseTs + seq * 10,
      withdrawn: isWithdrawn,
      uniqueSalt: seq * 7,
    });
    assert.equal(recorder.recordSnapshot({ streamName: "bombora", snap, parentHead: head }), true);
    registerExpected("bombora", 1, seq);

    if (seq === 3) {
      recorder.recordFrameLifecycle({
        streamName: "bombora",
        connectionEpoch: 1,
        seq,
        targetBlock: TARGET_BLOCK,
        parentBlock: head.number,
        parentBlockHash: head.hash,
        lifecycleOutcome: "coalesced",
        coalescedBySeq: 4,
      });
    } else if (seq === 6) {
      recorder.recordFrameLifecycle({
        streamName: "bombora",
        connectionEpoch: 1,
        seq,
        targetBlock: TARGET_BLOCK,
        parentBlock: head.number,
        parentBlockHash: head.hash,
        lifecycleOutcome: "preempted",
        preemptedBySeq: 7,
      });
    } else if (seq === 10) {
      // Unsubmitted / evaluated frame carrying FULL @w5-hot-js [report-schema] recordingFacts including `not_run`!
      const serializedFacts = serializeBackrunRecordingFacts({
        r2Quotes: [
          {
            edgeId: "ov-pamm-1",
            source: "probed",
            amountIn: 10n ** 18n,
            amountOut: 105n * 10n ** 16n,
            witnessedSlotCount: 4,
            unwitnessedAccountRead: false,
          },
          {
            edgeId: "ov-pamm-2",
            source: "cached",
            amountIn: 10n ** 18n,
            amountOut: 102n * 10n ** 16n,
            witnessedSlotCount: 2,
          },
          {
            edgeId: "ov-pamm-3",
            source: "failed",
            reason: "r2_revert",
          },
        ],
        enumCandidates: [
          {
            edgeIds: ["ov-pamm-1", "ret-1"],
            hops: 2,
            inBucketRank: 1,
            mergedRank: 1,
            spreadBps: 45.2,
            selected: true,
          },
          {
            edgeIds: ["ov-pamm-2", "ret-2"],
            hops: 2,
            inBucketRank: 2,
            mergedRank: 2,
            spreadBps: 12.1,
            selected: false,
            filterReason: "reject_cache_pool",
          },
        ],
        cycleExecutions: [
          {
            cycleIndex: 0,
            routeId: "ov-pamm-1->ret-1",
            edgeIds: ["ov-pamm-1", "ret-1"],
            flashToken: WETH,
            profitToken: WETH,
            mode: "parametric",
            fundingGroupCount: 2,
            amounts: [
              {
                amountInRaw: 10n ** 16n,
                status: "revert",
                grossProfitWeth: 0n,
                gasUsed: 140_000n,
                phase: "coarse",
                reason: "min_trade_size_revert",
              },
              {
                amountInRaw: 10n ** 17n,
                status: "ok",
                grossProfitWeth: 4_500_000_000_000_000n,
                gasUsed: 210_000n,
                estNetWei: 1_900_000_000_000_000n,
                phase: "coarse",
              },
              {
                // Explicitly test that even if a buggy caller passed grossProfitWeth=0n on not_run,
                // serializer strictly omits gross/gas/net so not_run is NEVER recorded as gross=0!
                amountInRaw: 10n ** 18n,
                status: "not_run",
                grossProfitWeth: 0n,
                phase: "coarse",
                reason: "pruned_by_concave_bound",
              },
              {
                // P1-02: unknown status must be preserved as "unknown" (never coerced to "not_run") with exec fields omitted
                amountInRaw: 2n * 10n ** 18n,
                status: "unknown",
                grossProfitWeth: 0n,
                phase: "coarse",
                reason: "legacy_summary_unobserved",
              },
            ],
          },
        ],
        compilation: {
          actualCompiles: 2,
          templateReuses: 26,
          batchFallbacks: 0,
          perCycleFallbacks: 1,
        },
      });
      assert.ok(serializedFacts);
      recorder.recordFrameLifecycle({
        streamName: "bombora",
        connectionEpoch: 1,
        seq,
        targetBlock: TARGET_BLOCK,
        parentBlock: head.number,
        parentBlockHash: head.hash,
        lifecycleOutcome: "unsubmitted",
        evalOutcome: "no_profitable_amount",
        recordingFacts: serializedFacts,
      });
    } else if (seq === 14) {
      recorder.recordFrameLifecycle({
        streamName: "bombora",
        connectionEpoch: 1,
        seq,
        targetBlock: TARGET_BLOCK,
        parentBlock: head.number,
        parentBlockHash: head.hash,
        lifecycleOutcome: "withdrawn",
        reason: "empty_active_venues_or_slots",
      });
    } else if (seq === 15) {
      recorder.recordFrameLifecycle({
        streamName: "bombora",
        connectionEpoch: 1,
        seq,
        targetBlock: TARGET_BLOCK,
        parentBlock: head.number,
        parentBlockHash: head.hash,
        lifecycleOutcome: "eval_error",
        reason: "simulated_eval_failure",
      });
    } else if (seq === 18) {
      assert.equal(
        recorder.recordSubmittedSnapshot({
          streamName: "bombora",
          snap,
          parentHead: head,
          submissionId: "sub-case4-seq18",
          wave: 1,
        }),
        true,
      );
      recorder.recordFrameLifecycle({
        streamName: "bombora",
        connectionEpoch: 1,
        seq,
        targetBlock: TARGET_BLOCK,
        parentBlock: head.number,
        parentBlockHash: head.hash,
        lifecycleOutcome: "submitted",
        submissionId: "sub-case4-seq18",
        revision: 1,
        disposition: "submitted_ack",
      });
    } else {
      recorder.recordFrameLifecycle({
        streamName: "bombora",
        connectionEpoch: 1,
        seq,
        targetBlock: TARGET_BLOCK,
        parentBlock: head.number,
        parentBlockHash: head.hash,
        lifecycleOutcome: "unsubmitted",
        evalOutcome: "no_overlay_cycles",
      });
    }
  }

  // 2. Record `no_parent_head` raw frame (parentHead undefined) -> MUST still be recorded with reason!
  const noHeadSnap = makeSnapshot({
    streamName: "bombora",
    connectionEpoch: 1,
    seq: 21,
    targetBlock: TARGET_BLOCK,
    receivedAtMs: baseTs + 250,
    uniqueSalt: 999,
  });
  assert.equal(recorder.recordSnapshot({ streamName: "bombora", snap: noHeadSnap, parentHead: undefined }), true);
  recorder.recordFrameLifecycle({
    streamName: "bombora",
    connectionEpoch: 1,
    seq: 21,
    targetBlock: TARGET_BLOCK,
    lifecycleOutcome: "no_parent_head",
    reason: "canonical_head_not_ready",
  });
  registerExpected("bombora", 1, 21);

  // 3. WS reconnect with SAME `seq` (connectionEpoch: 2, seq: 5 and seq: 18) -> MUST NOT collide or overwrite epoch 1!
  const reconnectSnap5 = makeSnapshot({
    streamName: "bombora",
    connectionEpoch: 2,
    seq: 5,
    targetBlock: TARGET_BLOCK,
    receivedAtMs: baseTs + 300,
    uniqueSalt: 20_005,
  });
  assert.equal(recorder.recordSnapshot({ streamName: "bombora", snap: reconnectSnap5, parentHead: head }), true);
  recorder.recordFrameLifecycle({
    streamName: "bombora",
    connectionEpoch: 2,
    seq: 5,
    targetBlock: TARGET_BLOCK,
    parentBlock: head.number,
    parentBlockHash: head.hash,
    lifecycleOutcome: "unselected",
    evalOutcome: "no_overlay_cycles",
  });
  registerExpected("bombora", 2, 5);

  const reconnectSnap18 = makeSnapshot({
    streamName: "bombora",
    connectionEpoch: 2,
    seq: 18,
    targetBlock: TARGET_BLOCK,
    receivedAtMs: baseTs + 310,
    uniqueSalt: 20_018,
  });
  assert.equal(recorder.recordSnapshot({ streamName: "bombora", snap: reconnectSnap18, parentHead: head }), true);
  assert.equal(
    recorder.recordSubmittedSnapshot({
      streamName: "bombora",
      snap: reconnectSnap18,
      parentHead: head,
      submissionId: "sub-case4-epoch2-seq18",
      wave: 2,
    }),
    true,
  );
  recorder.recordFrameLifecycle({
    streamName: "bombora",
    connectionEpoch: 2,
    seq: 18,
    targetBlock: TARGET_BLOCK,
    parentBlock: head.number,
    parentBlockHash: head.hash,
    lifecycleOutcome: "submitted",
    submissionId: "sub-case4-epoch2-seq18",
    revision: 2,
    disposition: "submitted_ack",
  });
  registerExpected("bombora", 2, 18);

  // 4. Single frame > 256 KiB (~315 KiB with ~2,300 storage slots, serialized cleanly without truncation)
  //    AND multi-segment rotation totaling > 100 MiB across >= 4 segments (32 MiB per segment)!
  //    Each 2,300-slot frame is ~325 KiB -> 330 frames ≈ 107 MiB across 4 segments (.jsonl, .0001, .0002, .0003).
  const LARGE_FRAME_SLOTS = 2_300;
  const BIG_FRAME_COUNT = 330;
  const firstLargeSeq = 100;
  const lastLargeSeq = firstLargeSeq + BIG_FRAME_COUNT - 1;
  for (let i = 0; i < BIG_FRAME_COUNT; i++) {
    const seq = firstLargeSeq + i;
    const bigSnap = makeSnapshot({
      streamName: "bombora",
      connectionEpoch: 3,
      seq,
      targetBlock: TARGET_BLOCK,
      receivedAtMs: baseTs + 1_000 + i,
      extraSlotCount: LARGE_FRAME_SLOTS,
      uniqueSalt: 100_000 + i,
    });
    const ok = recorder.recordSnapshot({ streamName: "bombora", snap: bigSnap, parentHead: head });
    assert.equal(ok, true, `large frame seq=${seq} must enqueue cleanly`);
    recorder.recordFrameLifecycle({
      streamName: "bombora",
      connectionEpoch: 3,
      seq,
      targetBlock: TARGET_BLOCK,
      parentBlock: head.number,
      parentBlockHash: head.hash,
      lifecycleOutcome: "unsubmitted",
      evalOutcome: "no_overlay_cycles",
    });
    registerExpected("bombora", 3, seq);
    // Periodically yield briefly so async background writer drains without ever filling queue
    if (i % 40 === 39) {
      await recorder.flush();
    }
  }

  await recorder.close();

  const recMetrics = recorder.metrics();
  assert.equal(recMetrics.droppedBlockCap, 0, "no 12/block cap in default Wave 5B mode");
  assert.equal(recMetrics.droppedByteCap, 0, "no hard total-byte cap in default Wave 5B mode");
  assert.equal(recMetrics.droppedQueueFull, 0);
  assert.equal(recMetrics.writeErrors, 0);
  assert.equal(recMetrics.hasRecordingGaps, false);
  assert.ok(recMetrics.segmentsRotated >= 3, `expected >= 3 segment rotations (>100 MiB), got ${recMetrics.segmentsRotated}`);

  const segments = listStateStreamFrameSegmentFiles(framesPath);
  assert.ok(segments.length >= 4, `expected >= 4 segment files, got ${segments.length}`);
  const totalBytesOnDisk = segments.reduce((acc, p) => acc + statSync(p).size, 0);
  assert.ok(
    totalBytesOnDisk > 100 * 1024 * 1024,
    `expected multi-segment total > 100 MiB, got ${(totalBytesOnDisk / (1024 * 1024)).toFixed(2)} MiB`,
  );

  // Verify the single >256 KiB frame line length directly via streamed readback & selector!
  const loaded = readStateStreamReplayBundlesFromFile(framesPath);
  assert.equal(loaded.available, true);
  assert.equal(loaded.truncated, false, "default reader MUST NOT truncate > 100 MiB multi-segment recordings");
  assert.equal(loaded.hasIncompleteData, false);
  assert.equal(loaded.completenessStatus, "complete");
  assert.equal(loaded.segmentFilesRead?.length, segments.length);
  assert.equal(loaded.bundles.length, 1);

  const bundle = loaded.bundles[0]!;
  // 20 (epoch 1) + 2 (epoch 2 reconnect) + 330 (epoch 3 large) = 352 parented frames + 1 unparented = 353 total!
  assert.equal(bundle.frames.length, 20 + 2 + BIG_FRAME_COUNT);
  assert.equal(loaded.unparentedFrames?.length, 1);
  assert.equal(loaded.unparentedFrames![0]!.unparentedReason, "no_parent_head");
  assert.equal(loaded.unparentedFrames![0]!.seq, 21);
  assert.equal(loaded.unparentedFrames![0]!.parentBlock, null);
  assert.equal(loaded.unparentedFrames![0]!.parentBlockHash, null);

  // Verify final record in final rotated segment was read cleanly!
  const finalFrame = bundle.frames.find((f) => f.connectionEpoch === 3 && f.seq === lastLargeSeq);
  assert.ok(finalFrame, "final record in final rotated segment must be restored");
  const finalPoolSlots = (finalFrame.mergedStateDiff as Record<string, Record<string, string>>)[POOL_1]!;
  assert.equal(Object.keys(finalPoolSlots).length, LARGE_FRAME_SLOTS);
  const singleFrameSerializedBytes = Buffer.byteLength(JSON.stringify(finalFrame), "utf8");
  assert.ok(
    singleFrameSerializedBytes > 256 * 1024,
    `single frame must exceed 256 KiB without truncation (got ${singleFrameSerializedBytes} bytes)`,
  );

  // Verify reconnect same-`seq` preserved distinctly (both epoch 1 and epoch 2 for seq=5 and seq=18!)
  const seq5Epochs = bundle.frames.filter((f) => f.seq === 5).map((f) => f.connectionEpoch);
  assert.deepEqual(seq5Epochs, [1, 2]);
  const seq18Epoch1 = bundle.frames.find((f) => f.connectionEpoch === 1 && f.seq === 18)!;
  const seq18Epoch2 = bundle.frames.find((f) => f.connectionEpoch === 2 && f.seq === 18)!;
  assert.deepEqual(seq18Epoch1.submissionIds, ["sub-case4-seq18"]);
  assert.deepEqual(seq18Epoch2.submissionIds, ["sub-case4-epoch2-seq18"]);

  // Verify full R2 quotes, inBucketRank/mergedRank, per-cycle selection/filterReason, and ok/revert/not_run separation!
  const seq10 = bundle.frames.find((f) => f.connectionEpoch === 1 && f.seq === 10)!;
  assert.ok(seq10.evaluationFacts, "seq=10 must restore structured evaluationFacts");
  assert.equal(seq10.evaluationFacts!.r2Quotes.length, 3);
  assert.equal(seq10.evaluationFacts!.r2Quotes[0]!.witnessedSlotCount, 4);
  assert.equal(seq10.evaluationFacts!.r2Quotes[2]!.source, "failed");
  assert.equal(seq10.evaluationFacts!.enumCandidates[0]!.inBucketRank, 1);
  assert.equal(seq10.evaluationFacts!.enumCandidates[0]!.mergedRank, 1);
  assert.equal(seq10.evaluationFacts!.enumCandidates[0]!.selected, true);
  assert.equal(seq10.evaluationFacts!.enumCandidates[1]!.selected, false);
  assert.equal(seq10.evaluationFacts!.enumCandidates[1]!.filterReason, "reject_cache_pool");
  assert.equal(seq10.evaluationFacts!.compilation?.actualCompiles, 2);
  assert.equal(seq10.evaluationFacts!.compilation?.templateReuses, 26);
  const amts = seq10.evaluationFacts!.cycleExecutions[0]!.amounts;
  assert.equal(amts[0]!.status, "revert");
  assert.equal(amts[1]!.status, "ok");
  assert.equal(amts[1]!.grossProfitWeth, "4500000000000000");
  assert.equal(amts[2]!.status, "not_run");
  assert.equal(amts[2]!.grossProfitWeth, undefined, "not_run MUST NEVER be recorded as gross=0");
  assert.equal(amts[2]!.gasUsed, undefined);
  assert.equal(amts[2]!.estNetWei, undefined);
  assert.equal(amts[3]!.status, "unknown");
  assert.equal(amts[3]!.grossProfitWeth, undefined, "unknown MUST NEVER be recorded as gross=0");
  assert.equal(amts[3]!.gasUsed, undefined);
  assert.equal(amts[3]!.estNetWei, undefined);

  // Reconcile ingress vs readback: 0 missing, 0 duplicate, 0 missing lifecycle!
  const parsedDirect = parseRecordedLiveStateStreamFramesFiles(framesPath);
  const reconciliation = reconcileRecordedStateStreamFrames(parsedDirect, expectedKeys);
  assert.equal(reconciliation.expectedIngressKeys, expectedKeys.size);
  assert.equal(reconciliation.readbackUniqueFrameKeys, expectedKeys.size);
  assert.deepEqual(reconciliation.missingKeys, []);
  assert.deepEqual(reconciliation.missingLifecycleKeys, []);
  assert.equal(reconciliation.missingLifecycleKeysCount, 0);
  assert.equal(reconciliation.duplicateFrameKeysSkipped, 0);
  assert.equal(reconciliation.unparentedFrames, 1);
  assert.equal(reconciliation.okAmountCount, 1);
  assert.equal(reconciliation.revertAmountCount, 1);
  assert.equal(reconciliation.notRunAmountCount, 1);
  assert.equal(reconciliation.unknownAmountCount, 1);
  assert.equal(reconciliation.completenessStatus, "complete");
  assert.equal(reconciliation.incompleteRangesCount, 0);

  // P0-11: Also stream the EXACT >100 MiB multi-segment recording through the child-process
  // streaming sudo reader (`readStateStreamReplayBundlesForRunAsync` with real `spawn("cat", ...)`)
  // proving >64 MiB multi-segment runs stream cleanly to EOF with ZERO maxBuffer blowup!
  const indexedSegs = listStateStreamFrameSegmentsWithIndices(framesPath).map((s) => ({
    index: s.index,
    name: basename(s.path),
    path: s.path,
    size: statSync(s.path).size,
  }));
  const streamedSudoLoaded = await readStateStreamReplayBundlesForRunAsync(
    {
      runId,
      runDir: dir,
      usedSudoReader: true,
    } as never,
    {
      listSudoSegments: () => indexedSegs,
      spawnSegmentProcess: (seg) => spawn("cat", [seg.path], { stdio: ["ignore", "pipe", "pipe"] }),
    },
  );
  assert.equal(streamedSudoLoaded.available, true);
  assert.equal(streamedSudoLoaded.truncated, false);
  assert.equal(streamedSudoLoaded.hasIncompleteData, false);
  assert.equal(streamedSudoLoaded.completenessStatus, "complete");
  assert.equal(streamedSudoLoaded.segmentFilesRead?.length, indexedSegs.length);
  assert.equal(streamedSudoLoaded.bundles[0]!.frames.length, 20 + 2 + BIG_FRAME_COUNT);
  assert.deepEqual(streamedSudoLoaded.missingLifecycleKeys, []);
  assert.ok(
    streamedSudoLoaded.bundles[0]!.frames.some((f) => f.connectionEpoch === 3 && f.seq === lastLargeSeq),
    "spawned streaming sudo reader must read all the way to the final record past 100 MiB",
  );
});

test("Wave 5B Case 5: queue full, disk write failure, and truncated tail segment isolate submission path & mark replay incomplete/unknown (never zero opportunity)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w5b-case5-faults-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const head = makeHeader(TARGET_BLOCK - 1, "c5");
  const baseTs = head.timestamp * 1_000 + 500;

  // --- Subcase 5A: Queue full while disk write is stalled -> submit/enqueue NEVER blocks, warning + gap emitted ---
  {
    const framesPath = join(dir, "case5a-queue-full.jsonl");
    const warnings: Array<{ msg: string; gap?: StateStreamRecordingGapRecord }> = [];
    let releaseFirstWrite!: () => void;
    let writeCalls = 0;
    const chunksWritten: string[] = [];

    const recorder = new LiveStateStreamFrameRecorder({
      filePath: framesPath,
      runId: "live-case5a",
      maxQueue: 2,
      onWarning: (msg, gap) => warnings.push({ msg, gap }),
      writeSegmentChunk: async (segPath, chunk) => {
        writeCalls++;
        if (writeCalls === 1) {
          // Stall disk I/O for as long as needed to prove submission path never waits
          await new Promise<void>((resolve) => {
            releaseFirstWrite = resolve;
          });
        }
        chunksWritten.push(chunk);
        appendFileSync(segPath, chunk, "utf8");
      },
    });

    const t0 = performance.now();
    // First write starts draining immediately (in-flight in stalled writeSegmentChunk)
    assert.equal(
      recorder.recordSnapshot({
        streamName: "bombora",
        snap: makeSnapshot({ seq: 1, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs, uniqueSalt: 1 }),
        parentHead: head,
      }),
      true,
    );
    // Let drainLoop pick up seq=1 and pause inside writeSegmentChunk
    await new Promise((r) => setTimeout(r, 10));

    // Fill queue (maxQueue=2: seq=2, seq=3 succeed; seq=4..6 overflow queue_full!)
    assert.equal(
      recorder.recordSnapshot({
        streamName: "bombora",
        snap: makeSnapshot({ seq: 2, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 10, uniqueSalt: 2 }),
        parentHead: head,
      }),
      true,
    );
    assert.equal(
      recorder.recordSnapshot({
        streamName: "bombora",
        snap: makeSnapshot({ seq: 3, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 20, uniqueSalt: 3 }),
        parentHead: head,
      }),
      true,
    );
    const tSubmitStart = performance.now();
    assert.equal(
      recorder.recordSnapshot({
        streamName: "bombora",
        snap: makeSnapshot({ seq: 4, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 30, uniqueSalt: 4 }),
        parentHead: head,
      }),
      false,
    );
    assert.equal(
      recorder.recordSnapshot({
        streamName: "bombora",
        snap: makeSnapshot({ seq: 5, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 40, uniqueSalt: 5 }),
        parentHead: head,
      }),
      false,
    );
    // Submitted snapshot MUST also return immediately without awaiting stalled disk write!
    const submitQueued = recorder.recordSubmittedSnapshot({
      streamName: "bombora",
      snap: makeSnapshot({ seq: 6, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 50, uniqueSalt: 6 }),
      parentHead: head,
      submissionId: "sub-nonblocking",
      wave: 1,
    });
    const submitElapsedMs = performance.now() - tSubmitStart;
    assert.equal(submitQueued, true);
    assert.ok(submitElapsedMs < 25, `enqueue/submit path MUST NEVER block on stalled disk (took ${submitElapsedMs.toFixed(1)}ms)`);
    assert.ok(performance.now() - t0 < 100);

    // Explicit warnings and in-memory gap range emitted immediately
    assert.ok(warnings.length >= 2);
    assert.equal(warnings[0]!.gap?.reason, "queue_full");
    const midMetrics = recorder.metrics();
    assert.equal(midMetrics.droppedQueueFull, 2);
    assert.equal(midMetrics.hasRecordingGaps, true);
    assert.equal(midMetrics.incompleteRanges[0]!.firstKey?.seq, 4);
    assert.equal(midMetrics.incompleteRanges[0]!.lastKey?.seq, 5);
    assert.equal(midMetrics.incompleteRanges[0]!.lostCount, 2);

    // Release stalled disk writer -> pending `recording_gap` marker flushes to disk!
    releaseFirstWrite();
    await recorder.close();
    assert.ok(recorder.metrics().recordedGapMarkers >= 1);

    const replay = readStateStreamReplayBundlesFromFile(framesPath);
    assert.equal(replay.hasIncompleteData, true);
    assert.equal(replay.completenessStatus, "incomplete_unknown");
    assert.ok(replay.incompleteRanges!.some((g) => g.reason === "queue_full" && g.lostCount === 2));
    const rec = reconcileRecordedStateStreamFrames(
      parseRecordedLiveStateStreamFramesFiles(framesPath),
      new Set(["bombora|1|1", "bombora|1|2", "bombora|1|3", "bombora|1|4", "bombora|1|5", "bombora|1|6"]),
    );
    assert.equal(rec.completenessStatus, "incomplete_unknown");
    assert.deepEqual([...rec.missingKeys].sort(), ["bombora|1|4", "bombora|1|5"]);
    assert.ok(rec.totalGapLostRecords >= 2);
  }

  // --- Subcase 5B: Transient + permanent disk write errors -> non-blocking, warning + gap marker, replay marks incomplete/unknown ---
  {
    const framesPath = join(dir, "case5b-write-error.jsonl");
    const warnings: StateStreamRecordingGapRecord[] = [];
    const errors: Error[] = [];
    let attempt = 0;

    const recorder = new LiveStateStreamFrameRecorder({
      filePath: framesPath,
      runId: "live-case5b",
      onWarning: (_msg, gap) => {
        if (gap) warnings.push(gap);
      },
      onError: (err) => errors.push(err),
      writeSegmentChunk: async (segPath, chunk) => {
        attempt++;
        if (attempt === 2) {
          throw new Error("ENOSPC: simulated disk full on batch 2");
        }
        appendFileSync(segPath, chunk, "utf8");
      },
    });

    assert.equal(
      recorder.recordSnapshot({
        streamName: "bombora",
        snap: makeSnapshot({ seq: 1, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs, uniqueSalt: 11 }),
        parentHead: head,
      }),
      true,
    );
    await recorder.flush(); // attempt 1 succeeds

    assert.equal(
      recorder.recordSnapshot({
        streamName: "bombora",
        snap: makeSnapshot({ seq: 2, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 10, uniqueSalt: 12 }),
        parentHead: head,
      }),
      true,
    );
    await recorder.flush(); // attempt 2 fails with ENOSPC -> records write_error gap!

    assert.equal(
      recorder.recordSnapshot({
        streamName: "bombora",
        snap: makeSnapshot({ seq: 3, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 20, uniqueSalt: 13 }),
        parentHead: head,
      }),
      true,
    );
    await recorder.close(); // attempt 3 succeeds AND flushes pending recording_gap marker to disk!

    assert.equal(errors.length, 1);
    assert.ok(warnings.some((g) => g.reason === "write_error" && g.firstKey?.seq === 2));
    assert.equal(recorder.metrics().writeErrors, 1);
    assert.equal(recorder.metrics().hasRecordingGaps, true);
    assert.ok(recorder.metrics().recordedGapMarkers >= 1);

    const replay = readStateStreamReplayBundlesFromFile(framesPath);
    assert.equal(replay.hasIncompleteData, true);
    assert.equal(replay.completenessStatus, "incomplete_unknown");
    assert.ok(replay.incompleteRanges!.some((g) => g.reason === "write_error" && g.firstKey?.seq === 2));
    assert.deepEqual(
      replay.bundles[0]!.frames.map((f) => f.seq),
      [1, 3],
    );

    // Permanent write error must also close cleanly without hanging or throwing
    const permErrors: Error[] = [];
    const permRecorder = new LiveStateStreamFrameRecorder({
      filePath: join(dir, "case5b-permanent-fail.jsonl"),
      onError: (err) => permErrors.push(err),
      writeSegmentChunk: async () => {
        throw new Error("EACCES: read-only filesystem");
      },
    });
    permRecorder.recordSnapshot({
      streamName: "bombora",
      snap: makeSnapshot({ seq: 1, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs, uniqueSalt: 99 }),
      parentHead: head,
    });
    const tClose = performance.now();
    await permRecorder.close();
    assert.ok(performance.now() - tClose < 100, "close() must terminate promptly on permanent write failure");
    assert.equal(permErrors.length, 1);
    assert.equal(permRecorder.metrics().hasRecordingGaps, true);
    assert.equal(permRecorder.metrics().incompleteRanges[0]!.reason, "write_error");
  }

  // --- Subcase 5C: Truncated tail segment -> replay keeps prior intact frames and marks tail incomplete/unknown ---
  {
    const framesPath = join(dir, "case5c-truncated-tail.jsonl");
    const recorder = new LiveStateStreamFrameRecorder({
      filePath: framesPath,
      runId: "live-case5c",
      maxSegmentBytes: 4_096, // small segment threshold to force rotation to .0001.jsonl
      rotateSegments: true,
    });
    for (let seq = 1; seq <= 12; seq++) {
      recorder.recordSnapshot({
        streamName: "bombora",
        snap: makeSnapshot({ seq, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + seq * 10, uniqueSalt: 500 + seq }),
        parentHead: head,
      });
    }
    await recorder.close();

    const segments = listStateStreamFrameSegmentFiles(framesPath);
    assert.ok(segments.length >= 2, `expected rotated segments, got ${segments.length}`);
    const lastSeg = segments[segments.length - 1]!;
    // Simulate process crash mid-write on the final segment tail (no closing brace or newline)
    appendFileSync(lastSeg, '{"type":"frame","schema":"state-stream-frames/v1","streamName":"bombora","seq":13,"frame":{"seq":13', "utf8");

    const replay = readStateStreamReplayBundlesFromFile(framesPath);
    assert.equal(replay.available, true);
    assert.equal(replay.bundles[0]!.frames.length, 12, "all 12 intact frames before crash must be recovered");
    assert.equal(replay.stats.truncatedTailLines, 1);
    assert.equal(replay.stats.malformedLines, 1);
    assert.equal(replay.hasIncompleteData, true);
    assert.equal(
      replay.completenessStatus,
      "incomplete_unknown",
      "truncated tail MUST mark replay incomplete_unknown (NEVER zero opportunity)",
    );
    const tailGap = replay.incompleteRanges!.find((g) => g.reason === "truncated_tail");
    assert.ok(tailGap, "truncated_tail gap record must be surfaced");
    assert.equal(tailGap!.segmentPath, lastSeg);
    assert.equal(tailGap!.firstKey?.seq, 12);
  }
});

test("Post-Astra P0-01: wave enqueued before hard deadline and dequeued after hard deadline is dropped by dequeueGuard and NEVER sent", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w5b-p0-01-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const signer = new ethers.Wallet("0x" + "11".repeat(32));
  const permit = makeTempLivePermit(signer.address, TARGET_BLOCK);
  t.after(() => permit.restore());

  const head = makeHeader(TARGET_BLOCK - 1, "d1", Math.floor(Date.now() / 1000) - 1);
  const startMs = head.timestamp * 1_000 + 2_000;
  let now = startMs;

  let capturedCheckStillValid: (() => string | null) | undefined;
  let sentRequests = 0;
  const dispositions: StateStreamWaveDispositionEvent[] = [];

  const executor = new BuilderBundleExecutor({
    bundleMode: "state-stream-atomic",
    builderNames: "bombora",
    httpTimeoutMs: 350,
    dryRun: false,
    allowLiveSubmission: true,
    allowOurTxRevert: false,
    minNetProfitWei: 1_000_000_000_000n,
    executorAddress: EXECUTOR,
    signerPrivateKey: signer.privateKey,
    creditLiveMarkerPath: join(dir, "no-credit-marker"),
    shadowLogPath: join(dir, "shadow.jsonl"),
    getCurrentHead: () => head,
    getOwnerNonce: async () => {
      // Simulate nonce/signing latency pushing wall clock from 275ms -> 285ms (> 280ms hard deadline)
      // AFTER pre-sign check passed at 275ms and BEFORE post-sign / dequeue wire dispatch!
      now = startMs + 285;
      return 5;
    },
    getOwnerBalanceWei: async () => 10n ** 17n,
    provider: {
      getBalance: async () => 10n ** 17n,
      getCode: async () => loadBotVmRuntimeCode(signer.address).code,
    },
    resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
    onWaveDisposition: (ev) => dispositions.push(ev),
    fetch: (async () => {
      sentRequests++;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: ethers.id("late") } }), {
        status: 200,
      });
    }) as typeof fetch,
  });

  const runner = new LatestWinsStateStreamRunner({
    victimRuntime: {
      currentHead: () => head,
      graph: {
        currentSourceBlock: head.number,
        currentSourceBlockHash: head.hash,
        currentSourceGeneration: head.number,
        quotedEdgeCount: 10,
        standbyEdgeCount: 0,
      },
      resolveStateStreamEdges: () => ({ pricedEdgeIds: ["e1"], stateDiffEdgeIds: ["e1"], skippedBlockMismatch: false }),
      evaluateStateOverride: async () => {
        throw new Error("unused");
      },
      evaluateStateStreamSnapshot: async ({ onWaveReady }) => {
        // Wave becomes ready at 275ms (5ms BEFORE hard deadline = 280ms) -> passes enqueue check!
        now = startMs + 275;
        await onWaveReady?.(makeWave(head, "p0-01-dequeue-late"));
        return {
          victimTxHash: ethers.id("p0-01"),
          outcome: "profitable_opportunity",
          targetBlock: TARGET_BLOCK,
          timingsMs: { total: 275 },
        };
      },
    },
    evalTimeoutMs: 280,
    maxProbeEdges: 60,
    nowMs: () => now,
    onWave: async (wave, ctx) => {
      capturedCheckStillValid = ctx.checkStillValid;
      // Still valid at 275ms right when entering enqueueStateStreamWave!
      assert.equal(ctx.checkStillValid(), null);
      const res = await executor.enqueueStateStreamWave(wave, {
        streamName: ctx.snapshot.streamName,
        connectionEpoch: ctx.snapshot.connectionEpoch,
        snapshotSeq: ctx.snapshot.seq,
        earliestExpiresAtMs: ctx.snapshot.earliestExpiresAtMs,
        dequeueGuard: () => ctx.checkStillValid(),
      });
      assert.equal(res.accepted, false, "dequeueGuard must reject wave once hard frame deadline elapsed");
    },
  });

  let evalDone = false;
  runner.enqueue(makeSnapshot({ seq: 1, targetBlock: TARGET_BLOCK, receivedAtMs: startMs, expiresInMs: 5_000 }));
  for (let i = 0; i < 60 && dispositions.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  evalDone = Boolean(capturedCheckStillValid);
  assert.equal(evalDone, true);
  assert.equal(capturedCheckStillValid!(), "frame_deadline_exceeded");
  await executor.flushDeliveries();
  executor.close();
  await runner.stopAndDrain();

  assert.equal(sentRequests, 0, "late wave must NEVER reach builder HTTP transport after dequeue deadline expiry");
  assert.ok(
    dispositions.some((d) => d.disposition === "dropped_slot_deadline" && d.reason === "frame_deadline_exceeded"),
    `expected dropped_slot_deadline(frame_deadline_exceeded), got ${JSON.stringify(dispositions)}`,
  );
});

test("Post-Astra P0-08(A, B, D): strict business-key dedup (same digest distinct seq kept), clean shutdown lifecycle flush (inflight+pending+deferred), and replay input-vs-lifecycle gap detection", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w5b-p0-08-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const head = makeHeader(TARGET_BLOCK - 1, "e8", Math.floor(Date.now() / 1000) - 1);
  const baseTs = head.timestamp * 1_000 + 2_000;

  // --- P0-08(A): Same stateDiffDigest with DIFFERENT seq MUST NOT be dropped; exact same (stream,epoch,seq) IS deduped ---
  {
    const dedupPath = join(dir, "p0-08a-dedup.jsonl");
    const recorder = new LiveStateStreamFrameRecorder({ filePath: dedupPath, runId: "p0-08a" });
    const s1 = makeSnapshot({ seq: 1, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs, uniqueSalt: 42 });
    const s2SameDigestDifferentSeq = makeSnapshot({ seq: 2, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 10, uniqueSalt: 42 });
    assert.equal(s1.stateDiffDigest, s2SameDigestDifferentSeq.stateDiffDigest, "precondition: identical stateDiffDigest");

    assert.equal(recorder.recordSnapshot({ streamName: "bombora", snap: s1, parentHead: head }), true);
    assert.equal(
      recorder.recordSnapshot({ streamName: "bombora", snap: s2SameDigestDifferentSeq, parentHead: head }),
      true,
      "distinct seq with identical stateDiffDigest MUST NOT be dropped by secondary digest dedup",
    );
    // Exact duplicate business key (bombora, 1, 2) MUST be deduped
    assert.equal(recorder.recordSnapshot({ streamName: "bombora", snap: s2SameDigestDifferentSeq, parentHead: head }), false);
    assert.equal(recorder.metrics().droppedDuplicate, 1);
    assert.equal(recorder.metrics().recordedFrames, 2);
    await recorder.close();

    const parsed = parseRecordedLiveStateStreamFramesFiles(dedupPath);
    assert.deepEqual(
      parsed.bundles[0]!.frames.map((f) => f.seq),
      [1, 2],
    );
    assert.equal(parsed.completenessStatus, "complete");
  }

  // --- P0-08(B): Clean shutdown with active in-flight + pending + deferred -> 0 missing lifecycle records ---
  {
    const stopPath = join(dir, "p0-08b-stop.jsonl");
    const recorder = new LiveStateStreamFrameRecorder({ filePath: stopPath, runId: "p0-08b" });
    let inflightEntered!: () => void;
    const inflightReady = new Promise<void>((resolve) => {
      inflightEntered = resolve;
    });
    let currentHead: BackrunBlockHeader | undefined = head;

    const runner = new LatestWinsStateStreamRunner({
      victimRuntime: {
        currentHead: () => currentHead,
        graph: {
          currentSourceBlock: head.number,
          currentSourceBlockHash: head.hash,
          currentSourceGeneration: head.number,
          quotedEdgeCount: 1,
          standbyEdgeCount: 0,
        },
        resolveStateStreamEdges: () => ({ pricedEdgeIds: ["e1"], stateDiffEdgeIds: ["e1"], skippedBlockMismatch: false }),
        evaluateStateOverride: async () => {
          throw new Error("unused");
        },
        evaluateStateStreamSnapshot: async ({ signal }) => {
          inflightEntered();
          await new Promise<void>((resolve) => {
            if (signal?.aborted) return resolve();
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return {
            victimTxHash: ethers.id("inflight-stop"),
            outcome: "deadline_or_aborted",
            targetBlock: TARGET_BLOCK,
            timingsMs: { total: 12 },
          };
        },
      },
      evalTimeoutMs: 5_000,
      maxProbeEdges: 60,
      onLifecycle: (ev) => {
        recorder.recordFrameLifecycle({
          streamName: ev.snapshot.streamName,
          connectionEpoch: ev.snapshot.connectionEpoch,
          seq: ev.snapshot.seq,
          targetBlock: ev.snapshot.targetBlock,
          lifecycleOutcome: ev.outcome,
          reason: ev.reason,
        });
      },
      onWave: async () => {},
      onReport: (snap, report, times) => {
        recorder.recordFrameLifecycle({
          streamName: snap.streamName,
          connectionEpoch: snap.connectionEpoch,
          seq: snap.seq,
          targetBlock: report.targetBlock,
          lifecycleOutcome: times.abortReason?.includes("stopped") ? "aborted" : "unsubmitted",
          reason: times.abortReason?.includes("stopped") ? "runner_stopped_inflight" : undefined,
          evalOutcome: report.outcome,
        });
      },
    });

    // 1. Deferred future-block snapshot (targetBlock = head + 2 -> stored in deferredSnapshot)
    const deferredSnap = makeSnapshot({ seq: 1, targetBlock: TARGET_BLOCK + 1, receivedAtMs: baseTs, uniqueSalt: 1 });
    recorder.recordSnapshot({ streamName: "bombora", snap: deferredSnap, parentHead: head });
    runner.enqueue(deferredSnap);
    await new Promise((r) => setTimeout(r, 10));

    // 2. Active in-flight snapshot (seq=2 on TARGET_BLOCK -> enters evaluateStateStreamSnapshot and blocks on abort)
    const activeSnap = makeSnapshot({ seq: 2, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 10, uniqueSalt: 2 });
    recorder.recordSnapshot({ streamName: "bombora", snap: activeSnap, parentHead: head });
    runner.enqueue(activeSnap);
    await inflightReady;

    // 3. Pending snapshot queued behind active in-flight (seq=3 on TARGET_BLOCK -> stored in pendingSnapshot)
    const pendingSnap = makeSnapshot({ seq: 3, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 20, uniqueSalt: 3 });
    recorder.recordSnapshot({ streamName: "bombora", snap: pendingSnap, parentHead: head });
    runner.enqueue(pendingSnap);

    // Shutdown sequence: drain runner BEFORE closing recorder!
    await runner.stopAndDrain(1_000);
    await recorder.close();

    const parsed = parseRecordedLiveStateStreamFramesFiles(stopPath);
    assert.deepEqual(parsed.missingLifecycleKeys, [], "0 missing lifecycle frames after clean shutdown");
    assert.equal(parsed.hasIncompleteData, false);
    assert.equal(parsed.completenessStatus, "complete");
    assert.ok(parsed.lifecycleByKey.get("bombora|1|1")?.some((e) => e.lifecycleOutcome === "aborted" && e.reason === "runner_stopped_deferred"));
    assert.ok(parsed.lifecycleByKey.get("bombora|1|2")?.some((e) => e.lifecycleOutcome === "aborted" && e.reason === "runner_stopped_inflight"));
    assert.ok(parsed.lifecycleByKey.get("bombora|1|3")?.some((e) => e.lifecycleOutcome === "aborted" && e.reason === "runner_stopped_pending"));
  }

  // --- P0-08(D): Input frame without lifecycle record MUST mark replay incomplete_unknown ---
  {
    const missingLcPath = join(dir, "p0-08d-missing-lifecycle.jsonl");
    const recorder = new LiveStateStreamFrameRecorder({ filePath: missingLcPath, runId: "p0-08d" });
    const s1 = makeSnapshot({ seq: 10, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs, uniqueSalt: 10 });
    const s2 = makeSnapshot({ seq: 11, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 10, uniqueSalt: 11 });
    recorder.recordSnapshot({ streamName: "bombora", snap: s1, parentHead: head });
    recorder.recordSnapshot({ streamName: "bombora", snap: s2, parentHead: head });
    // Intentionally record lifecycle ONLY for seq=10, leaving seq=11 orphaned (reproducing Dry-Run #2 gap!)
    recorder.recordFrameLifecycle({
      streamName: "bombora",
      connectionEpoch: 1,
      seq: 10,
      targetBlock: TARGET_BLOCK,
      lifecycleOutcome: "unsubmitted",
      evalOutcome: "no_overlay_cycles",
    });
    await recorder.close();

    const parsed = parseRecordedLiveStateStreamFramesFiles(missingLcPath);
    assert.equal(parsed.hasIncompleteData, true);
    assert.equal(parsed.completenessStatus, "incomplete_unknown");
    assert.deepEqual(parsed.missingLifecycleKeys, ["bombora|1|11"]);
    assert.ok(parsed.recordingGaps.some((g) => g.reason === "missing_lifecycle" && g.lostCount === 1));
    const rec = reconcileRecordedStateStreamFrames(parsed);
    assert.equal(rec.completenessStatus, "incomplete_unknown");
    assert.equal(rec.missingLifecycleKeysCount, 1);
  }
});

test("Post-Astra P0-09: WS reconnect (epoch 1 -> epoch 2) with late Builder disposition for epoch 1 binds strictly to epoch 1, NEVER epoch 2", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w5b-p0-09-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const signer = new ethers.Wallet("0x" + "22".repeat(32));
  const permit = makeTempLivePermit(signer.address, TARGET_BLOCK);
  t.after(() => permit.restore());

  const head = makeHeader(TARGET_BLOCK - 1, "e9", Math.floor(Date.now() / 1000) - 1);
  const baseTs = head.timestamp * 1_000 + 2_000;
  const framesPath = join(dir, "state-stream-frames.jsonl");
  const recorder = new LiveStateStreamFrameRecorder({ filePath: framesPath, runId: "p0-09" });

  let releaseEpoch1Builder!: () => void;
  const epoch1BuilderInFlight = new Promise<void>((resolve) => {
    releaseEpoch1Builder = resolve;
  });
  let epoch1Started!: () => void;
  const epoch1StartedPromise = new Promise<void>((resolve) => {
    epoch1Started = resolve;
  });
  const dispositions: StateStreamWaveDispositionEvent[] = [];

  const executor = new BuilderBundleExecutor({
    bundleMode: "state-stream-atomic",
    builderNames: "bombora",
    httpTimeoutMs: 500,
    dryRun: false,
    allowLiveSubmission: true,
    allowOurTxRevert: false,
    minNetProfitWei: 1_000_000_000_000n,
    executorAddress: EXECUTOR,
    signerPrivateKey: signer.privateKey,
    creditLiveMarkerPath: join(dir, "no-credit-marker"),
    shadowLogPath: join(dir, "shadow.jsonl"),
    getCurrentHead: () => head,
    getOwnerNonce: async () => 5,
    getOwnerBalanceWei: async () => 10n ** 17n,
    provider: {
      getBalance: async () => 10n ** 17n,
      getCode: async () => loadBotVmRuntimeCode(signer.address).code,
    },
    resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
    onWaveDisposition: (ev) => {
      dispositions.push(ev);
      if (typeof ev.connectionEpoch === "number") {
        recorder.recordFrameLifecycle({
          streamName: ev.streamName ?? "bombora",
          connectionEpoch: ev.connectionEpoch,
          seq: ev.snapshotSeq ?? 0,
          targetBlock: ev.targetBlock,
          lifecycleOutcome: ev.disposition === "submitted_ack" ? "submitted" : "builder_response",
          submissionId: ev.submissionId,
          disposition: ev.disposition,
        });
      }
    },
    fetch: (async () => {
      epoch1Started();
      await epoch1BuilderInFlight;
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: "0x" + "ab".repeat(32) } }),
        { status: 200 },
      );
    }) as typeof fetch,
  });

  // 1. Epoch 1, seq=100 arrives and submits wave (builder HTTP call stays in-flight)
  const snapEpoch1 = makeSnapshot({ connectionEpoch: 1, seq: 100, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs, uniqueSalt: 101 });
  recorder.recordSnapshot({ streamName: "bombora", snap: snapEpoch1, parentHead: head });
  const enq1 = await executor.enqueueStateStreamWave(makeWave(head, "p0-09-e1-s100"), {
    streamName: "bombora",
    connectionEpoch: 1,
    snapshotSeq: 100,
    earliestExpiresAtMs: baseTs + 5_000,
  });
  assert.equal(enq1.accepted, true);
  await epoch1StartedPromise;

  // 2. WS reconnects -> Epoch 2, SAME seq=100 arrives while Epoch 1 builder response is STILL in-flight!
  const snapEpoch2 = makeSnapshot({ connectionEpoch: 2, seq: 100, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 50, uniqueSalt: 202 });
  recorder.recordSnapshot({ streamName: "bombora", snap: snapEpoch2, parentHead: head });
  recorder.recordFrameLifecycle({
    streamName: "bombora",
    connectionEpoch: 2,
    seq: 100,
    targetBlock: TARGET_BLOCK,
    lifecycleOutcome: "unsubmitted",
    evalOutcome: "no_overlay_cycles",
  });

  // 3. Now Epoch 1's late builder response arrives -> MUST carry connectionEpoch=1 and bind to epoch 1!
  releaseEpoch1Builder();
  await executor.flushDeliveries();
  executor.close();
  await recorder.close();

  assert.equal(dispositions.length, 1);
  assert.equal(dispositions[0]!.connectionEpoch, 1, "StateStreamWaveDispositionEvent MUST propagate exact connectionEpoch=1");
  assert.equal(dispositions[0]!.snapshotSeq, 100);

  const parsed = parseRecordedLiveStateStreamFramesFiles(framesPath);
  assert.equal(parsed.completenessStatus, "complete");
  const epoch1Lc = parsed.lifecycleByKey.get("bombora|1|100") ?? [];
  const epoch2Lc = parsed.lifecycleByKey.get("bombora|2|100") ?? [];
  assert.ok(epoch1Lc.some((e) => e.lifecycleOutcome === "submitted"), "epoch 1 seq=100 must receive the submitted builder disposition");
  assert.ok(!epoch2Lc.some((e) => e.lifecycleOutcome === "submitted"), "epoch 2 seq=100 must NEVER be polluted by epoch 1's late disposition");

  // Also verify missing connectionEpoch triggers explicit correlation gap instead of guessing epoch 1
  const gapPath = join(dir, "missing-epoch-gap.jsonl");
  const gapWarnings: string[] = [];
  const gapRecorder = new LiveStateStreamFrameRecorder({
    filePath: gapPath,
    runId: "p0-09-gap",
    onWarning: (msg) => gapWarnings.push(msg),
  });
  gapRecorder.recordSnapshot({ streamName: "bombora", snap: snapEpoch1, parentHead: head });
  gapRecorder.recordCorrelationGap({
    streamName: "bombora",
    seq: 100,
    targetBlock: TARGET_BLOCK,
    reason: "builder_disposition_missing_connection_epoch",
    disposition: "submitted_ack",
  });
  await gapRecorder.close();
  assert.equal(gapWarnings.length, 1);
  const gapParsed = parseRecordedLiveStateStreamFramesFiles(gapPath);
  assert.equal(gapParsed.hasIncompleteData, true);
  assert.equal(gapParsed.completenessStatus, "incomplete_unknown");
  assert.ok(gapParsed.recordingGaps.some((g) => g.reason === "missing_correlation_epoch"));
});

test("Post-Astra P0-10 & P0-11 & P1-02: clean prefix + final batch write failure, missing middle segment, CLI completeness propagation, fail-closed spawn exit, and unknown/negative gross preservation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w5b-p0-10-11-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const head = makeHeader(TARGET_BLOCK - 1, "f0", Math.floor(Date.now() / 1000) - 1);
  const baseTs = head.timestamp * 1_000 + 2_000;

  // --- P0-10(A): Clean prefix written, then FINAL batch write fails -> offline re-read MUST be incomplete_unknown ---
  {
    const p = join(dir, "p0-10a-final-fail.jsonl");
    let writeCount = 0;
    const recorder = new LiveStateStreamFrameRecorder({
      filePath: p,
      runId: "p0-10a",
      writeSegmentChunk: async (segPath, chunk) => {
        writeCount++;
        if (writeCount >= 2) {
          throw new Error("ENOSPC: final batch write failed");
        }
        appendFileSync(segPath, chunk, "utf8");
      },
    });
    // Batch 1 succeeds cleanly on disk
    recorder.recordSnapshot({
      streamName: "bombora",
      snap: makeSnapshot({ seq: 1, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs, uniqueSalt: 1 }),
      parentHead: head,
    });
    await recorder.flush();
    // Batch 2 fails permanently — NO subsequent write recovers and NO clean recorder_close is emitted!
    recorder.recordSnapshot({
      streamName: "bombora",
      snap: makeSnapshot({ seq: 2, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 10, uniqueSalt: 2 }),
      parentHead: head,
    });
    await recorder.close();

    // Offline cold re-read from disk ONLY (no recorder in-memory state!)
    const loaded = readStateStreamReplayBundlesFromFile(p);
    assert.equal(loaded.available, true);
    assert.equal(loaded.bundles[0]!.frames.length, 1);
    assert.equal(loaded.hasIncompleteData, true, "clean prefix with failed final write MUST be incomplete_unknown");
    assert.equal(loaded.completenessStatus, "incomplete_unknown");
    assert.ok(loaded.recordingGaps!.some((g) => g.reason === "missing_close_marker"));

    // P0-10(C): Verify CLI aggregate propagates incomplete_unknown instead of clean 0-opportunity!
    const agg = summarizeStateStreamBatchReplays({
      enabled: true,
      loaded,
      selectedCount: 1,
      results: [],
    });
    assert.equal(agg.hasIncompleteData, true);
    assert.equal(agg.completenessStatus, "incomplete_unknown");
    assert.ok(agg.recordingGapCount >= 1);
  }

  // --- P0-10(B): Missing middle rotated segment (.0001.jsonl deleted between .jsonl and .0002.jsonl) -> incomplete_unknown ---
  {
    const p = join(dir, "p0-10b-missing-seg.jsonl");
    const recorder = new LiveStateStreamFrameRecorder({
      filePath: p,
      runId: "p0-10b",
      maxSegmentBytes: 4_096,
      rotateSegments: true,
    });
    for (let seq = 1; seq <= 24; seq++) {
      recorder.recordSnapshot({
        streamName: "bombora",
        snap: makeSnapshot({ seq, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + seq * 10, uniqueSalt: 300 + seq }),
        parentHead: head,
      });
    }
    await recorder.close();

    const segs = listStateStreamFrameSegmentsWithIndices(p);
    assert.ok(segs.length >= 3, `expected >= 3 segments for middle-delete test, got ${segs.length}`);
    // Delete segment 1 (.0001.jsonl), leaving 0 and 2..N
    unlinkSync(segs[1]!.path);

    const loaded = readStateStreamReplayBundlesFromFile(p);
    assert.equal(loaded.hasIncompleteData, true);
    assert.equal(loaded.completenessStatus, "incomplete_unknown");
    assert.ok(
      loaded.recordingGaps!.some((g) => g.reason === "missing_segment" && g.segmentIndex === 1),
      `expected missing_segment(index=1), got ${JSON.stringify(loaded.recordingGaps)}`,
    );
  }

  // --- P0-11: Streaming spawn sudo reader fails closed on non-zero exit code ---
  {
    await assert.rejects(
      () =>
        readStateStreamReplayBundlesForRunAsync(
          { runId: "p0-11-fail", runDir: dir, usedSudoReader: true } as never,
          {
            listSudoSegments: () => [
              { index: 0, name: "state-stream-frames.jsonl", path: join(dir, "nonexistent.jsonl"), size: 128 },
            ],
            spawnSegmentProcess: () => spawn("sh", ["-c", "echo permission_denied >&2; exit 1"], { stdio: ["ignore", "pipe", "pipe"] }),
          },
        ),
      /exited non-zero.*permission_denied/,
      "sudo segment stream non-zero exit MUST fail closed",
    );
  }

  // --- P1-02 & P1-03: unknown status preserved (never coerced to not_run) and signed negative gross preserved ---
  {
    const facts = serializeBackrunRecordingFacts({
      r2Quotes: [],
      enumCandidates: [],
      cycleExecutions: [
        {
          cycleIndex: 0,
          routeId: "r1",
          edgeIds: ["e1", "e2"],
          flashToken: WETH,
          profitToken: WETH,
          mode: "direct_batch",
          amounts: [
            { amountInRaw: 10n ** 17n, status: "ok", grossProfitWeth: -150_000_000_000_000n, gasUsed: 180_000n, estNetWei: -250_000_000_000_000n },
            { amountInRaw: 2n * 10n ** 17n, status: "unknown", grossProfitWeth: 0n, gasUsed: 100_000n },
            { amountInRaw: 3n * 10n ** 17n, status: "unrecognized_legacy_state", grossProfitWeth: 999n },
          ],
        },
      ],
    });
    assert.ok(facts);
    const amts = facts.cycleExecutions[0]!.amounts;
    assert.equal(amts[0]!.status, "ok");
    assert.equal(amts[0]!.grossProfitWeth, "-150000000000000", "negative grossProfitWeth must be preserved signed");
    assert.equal(amts[0]!.estNetWei, "-250000000000000");
    assert.equal(amts[1]!.status, "unknown");
    assert.equal(amts[1]!.grossProfitWeth, undefined);
    assert.equal(amts[1]!.gasUsed, undefined);
    assert.equal(amts[2]!.status, "unknown", "unrecognized status must map to unknown, never not_run");
    assert.equal(amts[2]!.grossProfitWeth, undefined);
  }
});
