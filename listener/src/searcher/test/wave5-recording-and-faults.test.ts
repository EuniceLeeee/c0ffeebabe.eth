import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
  DEFAULT_BUILDER_STATE_STREAM_URL,
  type BuilderStateStreamSnapshot,
} from "../orderflow/builder-state-stream-source.js";
import {
  computeStateDiffDigest,
  type SanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";
import {
  DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
  DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES,
  DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK,
  LIVE_STATE_STREAM_FRAMES_SCHEMA,
  parseBuilderStateStreamTriggerEnv,
  serializeBackrunRecordingFacts,
  wireNativeStateStreamCallbacks,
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
import { createNativeStateStreamRuntime } from "../simulator/rust-revm-state-bridge.js";
import type {
  ProfitOrRfqHandoffEvent,
  StateStreamRuntimeConfigV15,
} from "../simulator/state-stream-contracts.js";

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
    gasUsed: 15_000_000n,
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

function makeRustRuntimeCfg(
  dir: string,
  journalBasePath: string,
  runId: string,
  overrides?: Partial<StateStreamRuntimeConfigV15>,
): StateStreamRuntimeConfigV15 {
  return {
    runId,
    chainId: 1,
    enableNetwork: false,
    streams: [
      {
        streamName: "bombora",
        wsUrl: DEFAULT_BUILDER_STATE_STREAM_URL,
        wsHeaders: {},
        feeRecipientSpec: { kind: "default_coinbase" },
        venueTtlMs: 5_000,
        strictWireProtocol: false,
      },
    ],
    multiCyclePackingEnabled: false,
    coarseGridWeth: DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
    requireTrustedMetadataForWave: false,
    slotCutoffGraceMs: 3_500,
    evalTimeoutMs: 280,
    minNetProfitWei: "1000000000000",
    authorizedRunDir: dir,
    maxProbeEdges: 60,
    fineTopK: 28,
    watchdogTimeoutMs: 0,
    emitLiveCandidateLogs: false,
    reconnectBaseMs: 500,
    reconnectMaxMs: 15_000,
    handshakeTimeoutMs: 10_000,
    ttlSweepIntervalMs: 500,
    protectedAddresses: [],
    journalBasePath,
    ...overrides,
  };
}

function formatFrameLine(
  runId: string,
  snap: BuilderStateStreamSnapshot,
  parentHead?: BackrunBlockHeader,
): string {
  return JSON.stringify({
    type: "frame",
    schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
    runId,
    ...(parentHead
      ? {
          parentBlock: parentHead.number,
          parentBlockHash: parentHead.hash,
          parentTimestampSec: parentHead.timestamp,
        }
      : {}),
    streamName: snap.streamName,
    connectionEpoch: snap.connectionEpoch,
    seq: snap.seq,
    frame: {
      streamName: snap.streamName,
      connectionEpoch: snap.connectionEpoch,
      seq: snap.seq,
      targetBlock: snap.targetBlock,
      targetSlot: snap.targetSlot,
      feeRecipient: snap.feeRecipient,
      hasTrustedMetadata: snap.hasTrustedMetadata,
      receivedAtMs: snap.receivedAtMs,
      earliestExpiresAtMs: snap.earliestExpiresAtMs,
      venues: snap.venues,
      pricedAddresses: snap.pricedAddresses,
      stateDiffAddresses: snap.stateDiffAddresses,
      withdrawnAddresses: snap.withdrawnAddresses,
      conflictingAddresses: snap.conflictingAddresses,
      mergedStateDiff: snap.mergedStateDiff,
      stateDiffDigest: snap.stateDiffDigest,
      venueInputDigests: snap.venueInputDigests,
    },
  });
}

function formatCloseLine(runId: string, totalFrames: number, finalSegmentIndex = 0): string {
  return JSON.stringify({
    type: "recorder_close",
    schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
    runId,
    clean: true,
    closedAtMs: Date.now(),
    recordedFrames: totalFrames,
    finalSegmentIndex,
  });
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

test("Wave 5B Item 1 (`迟到结果不发送`): past-deadline handoff is NEVER dispatched to builders via wireNativeStateStreamCallbacks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w5b-late-drop-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const head = makeHeader(TARGET_BLOCK - 1, "a1", Math.floor(Date.now() / 1000) - 1);
  const startMs = head.timestamp * 1_000 + 2_000;
  let now = startMs;
  const framesPath = join(dir, "state-stream-frames.jsonl");

  let builderCalls = 0;
  const exec = new BuilderBundleExecutor({
    bundleMode: "state-stream-atomic",
    builderNames: "bombora",
    dryRun: true,
    allowLiveSubmission: false,
    shadowLogPath: join(dir, "shadow.jsonl"),
    getCurrentHead: () => head,
    resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
    fetch: (async () => {
      builderCalls++;
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
  });

  const nativeRt = createNativeStateStreamRuntime(makeRustRuntimeCfg(dir, framesPath, "w5b-item1", { evalTimeoutMs: 80 }));
  let capturedOnProfit: ((ev: ProfitOrRfqHandoffEvent) => void) | undefined;
  const origSetCallbacks = nativeRt.setCallbacks.bind(nativeRt);
  nativeRt.setCallbacks = (cbs) => {
    capturedOnProfit = cbs.onProfitOrRfqHandoff;
    origSetCallbacks(cbs);
  };

  let settledWaves = 0;
  const wired = wireNativeStateStreamCallbacks({
    nativeRuntime: nativeRt,
    victimRuntime: {
      currentHead: () => head,
      graph: {
        currentSourceBlock: head.number,
        currentSourceBlockHash: head.hash,
        currentSourceGeneration: head.number,
        getEdge: () => ({
          edgeId: "e1",
          instanceKey: "e1",
          resources: ["e1"],
          conflictResources: ["e1"],
          tokenEdge: { leavesStandingPosition: false, slotKind: "swap", protocolAction: "swap" },
        }),
      },
      settlementContext: {
        executorAddress: EXECUTOR,
        ownerAddress: OWNER,
        executorRuntimeCode: loadBotVmRuntimeCode(OWNER),
        bribeBps: 9_000n,
        minNetProfitWei: 1_000_000_000_000n,
        preferRawEntry: true,
      },
    } as never,
    builderExecutorsByStream: new Map([["bombora", exec]]),
    requireTrustedMetadataForWave: false,
    multiCyclePackingEnabled: false,
    minNetProfitWei: 1_000_000_000_000n,
    nowMs: () => now,
    onWaveSettled: () => {
      settledWaves++;
    },
  });

  try {
    assert.ok(capturedOnProfit);
    const rawSel = ethers.id("executeRaw()").slice(0, 10);
    // Advance clock past frameDeadlineMs (startMs + 80ms) before handoff executes
    now = startMs + 95;
    capturedOnProfit!({
      streamName: "bombora",
      connectionEpoch: 1,
      snapshotSeq: 1,
      targetBlock: TARGET_BLOCK,
      parentBlock: head.number,
      headHash: head.hash,
      graphGeneration: head.number,
      logicalReplacementUuid: `state-stream:bombora:${TARGET_BLOCK}`,
      hasTrustedMetadata: true,
      feeRecipient: { kind: "default_coinbase" },
      nextBaseFeeWei: head.baseFeePerGas.toString(),
      ownerEthBalanceWei: (10n ** 19n).toString(),
      quoteExpiryMs: startMs + 5_000,
      frameDeadlineMs: startMs + 80,
      receivedAtMs: startMs,
      evalStartedAtMs: startMs,
      isHotFrame: true,
      timingsMs: { round2: 10, enumerate: 10, round3a: 75, total: 95 },
      stateDiffDigest: "0x01",
      activeVenueCount: 1,
      slotCount: 1,
      probedEdgesCount: 1,
      overlayCandidatesCount: 1,
      evalMs: 95,
      callbackEmittedAtMs: startMs + 95,
      warmProfitableCandidates: [
        {
          cycleIndex: 0,
          edgeIds: ["e1"],
          conflictResources: ["e1"],
          profitToken: WETH,
          amountInRaw: (10n ** 17n).toString(),
          amountInWeth: (10n ** 17n).toString(),
          grossProfitWeth: (5n * 10n ** 15n).toString(),
          gasUsed: "100000",
          estNetWei: (4n * 10n ** 15n).toString(),
          standaloneTxGasMeasured: true,
          preProfitTokenBalance: "0",
          executeCalldataHex: `${rawSel}010500`,
          pinnedVenueVersions: [],
          sharedStateVersions: [],
        },
      ],
      rfqOrColdRoutes: [],
      frameR2Quotes: [],
      mergedStateDiff: {},
      recordingFacts: {},
    });
    await wired.flushPendingCallbacks();
    await exec.flushDeliveries();
    assert.equal(settledWaves, 0, "past-deadline wave must NEVER be dispatched");
    assert.equal(builderCalls, 0, "past-deadline wave must NEVER reach builder transport");
  } finally {
    nativeRt.stop();
    exec.close();
  }

  const parsed = parseRecordedLiveStateStreamFramesFiles(framesPath);
  const lc = parsed.lifecycleByKey.get("bombora|1|1") ?? [];
  assert.ok(lc.some((e) => e.lifecycleOutcome === "deadline_exceeded" && e.reason === "frame_deadline_exceeded"));
});

test("Wave 5B Item 4: BackrunOverlayGraph populates 1-based inBucketRank and mergedRank across hop buckets", async () => {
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

  const emittedCycles = [
    { indices: [0, 2], num: 1078n, den: 1000n },
    { indices: [0, 5, 6], num: 1122n, den: 1000n },
    { indices: [0, 3, 4], num: 1178n, den: 1000n },
    { indices: [0, 1], num: 1100n, den: 1000n },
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

  const res = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "ov-weth-a", amountIn: baseAmt, amountOut: (baseAmt * 110n) / 100n }],
    { fundingTokens: [WETH], maxHops: 4, maxCandidates: 10, minSpreadBps: 1, useFrozenClosure: false },
  );

  assert.equal(res.candidates.length, 4);
  assert.deepEqual(res.candidates.map((c) => c.mergedRank), [1, 2, 3, 4]);
  const twoHops = res.candidates.filter((c) => c.hops === 2);
  const threeHops = res.candidates.filter((c) => c.hops === 3);
  assert.equal(twoHops.length, 2);
  assert.equal(threeHops.length, 2);
  assert.deepEqual(twoHops.map((c) => c.inBucketRank), [1, 2]);
  assert.deepEqual(threeHops.map((c) => c.inBucketRank), [1, 2]);
  assert.ok(twoHops[0]!.spreadBps > twoHops[1]!.spreadBps);
  assert.ok(threeHops[0]!.spreadBps > threeHops[1]!.spreadBps);

  const capped = await graph.enumerateWithPostVictimOverlayAsync(
    [{ edgeId: "ov-weth-a", amountIn: baseAmt, amountOut: (baseAmt * 110n) / 100n }],
    { fundingTokens: [WETH], maxHops: 4, maxCandidates: 2, minSpreadBps: 1, useFrozenClosure: false },
  );
  assert.equal(capped.candidates.length, 2);
  assert.deepEqual(capped.candidates.map((c) => c.mergedRank), [1, 2]);
  assert.deepEqual(capped.candidates.map((c) => c.inBucketRank), [1, 1]);
});

test("Wave 5B Case 4: >12 frames/block, all lifecycle outcomes, reconnect same-seq, multi-segment rotation & streaming sudo reader -> 0 missing / 0 duplicate with exact R2/rank/selection/not_run facts", async (t) => {
  assert.equal(DEFAULT_STATE_STREAM_FRAMES_MAX_PER_BLOCK, 0);
  assert.equal(DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES, 32 * 1024 * 1024);
  const defaultEnv = parseBuilderStateStreamTriggerEnv({ env: {} });
  assert.equal(defaultEnv.framesMaxPerBlock, 0);
  assert.equal(defaultEnv.framesMaxBytes, 32 * 1024 * 1024);

  const dir = mkdtempSync(join(tmpdir(), "w5b-case4-segs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const framesPath = join(dir, "state-stream-frames.jsonl");
  const seg1Path = join(dir, "state-stream-frames.0001.jsonl");
  const head = makeHeader(TARGET_BLOCK - 1, "b4");
  const baseTs = head.timestamp * 1_000 + 500;
  const runId = "live-case4-acceptance-001";

  const expectedKeys = new Set<string>();
  const seg0Lines: string[] = [];
  const seg1Lines: string[] = [];

  seg0Lines.push(
    JSON.stringify({
      type: "policy",
      schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
      runId,
      streamName: "bombora",
      policy: {
        evalTimeoutMs: 280,
        maxProbeEdges: 60,
        slotCutoffGraceMs: 1200,
        minNetProfitWei: "1000000000000",
        minBidStepBps: 500,
        minBidStepWei: "5000000000000",
        maxReplacementsPerBlock: 24,
        maxSameSnapshotUpgrades: 1,
        requireTrustedMetadataForWave: false,
      },
    }),
  );

  // 20 frames on epoch 1 (exceeding old 12/block cap), including rich evaluationFacts on seq 10
  const richFacts = serializeBackrunRecordingFacts({
    r2Quotes: [{ edgeId: "e1", source: "probed", amountIn: 10n ** 18n, amountOut: 2_000_000_000n, witnessedSlotCount: 2 }],
    enumCandidates: [
      { edgeIds: ["e1", "e2"], hops: 2, inBucketRank: 1, mergedRank: 1, spreadBps: 45, selected: true },
      { edgeIds: ["e1", "e3"], hops: 2, inBucketRank: 2, mergedRank: 2, spreadBps: 20, selected: false, filterReason: "reject_cache_pool" },
    ],
    compilation: { actualCompiles: 2, templateReuses: 26, batchFallbacks: 0, perCycleFallbacks: 0 },
    cycleExecutions: [
      {
        cycleIndex: 0,
        routeId: "e1->e2",
        edgeIds: ["e1", "e2"],
        flashToken: WETH,
        profitToken: WETH,
        mode: "parametric",
        amounts: [
          { amountInRaw: 10n ** 16n, status: "revert", phase: "coarse" },
          { amountInRaw: 10n ** 17n, status: "ok", grossProfitWeth: 4_500_000_000_000_000n, gasUsed: 180_000n, estNetWei: 4_300_000_000_000_000n, phase: "coarse" },
          { amountInRaw: 10n ** 18n, status: "not_run", grossProfitWeth: 0n, gasUsed: 0n, estNetWei: 0n, phase: "coarse", reason: "deadline_expired" },
          { amountInRaw: 2n * 10n ** 18n, status: "unknown", grossProfitWeth: 0n, gasUsed: 0n, estNetWei: 0n, phase: "coarse", reason: "aborted" },
        ],
      },
    ],
  });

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
    seg0Lines.push(formatFrameLine(runId, snap, head));
    expectedKeys.add(`bombora|1|${seq}`);
    const lcOutcome =
      seq === 3 ? "coalesced" : seq === 6 ? "preempted" : isWithdrawn ? "withdrawn" : seq === 10 ? "submitted" : "unsubmitted";
    seg0Lines.push(
      JSON.stringify({
        type: "frame_lifecycle",
        schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
        runId,
        streamName: "bombora",
        connectionEpoch: 1,
        seq,
        targetBlock: TARGET_BLOCK,
        parentBlock: head.number,
        parentBlockHash: head.hash,
        lifecycleOutcome: lcOutcome,
        ...(seq === 10 ? { evaluationFacts: richFacts } : {}),
      }),
    );
  }

  // Reconnect epoch 2 with SAME seq=1 & 2, plus unparented frame in rotated segment 1
  for (let seq = 1; seq <= 2; seq++) {
    const snap = makeSnapshot({
      streamName: "bombora",
      connectionEpoch: 2,
      seq,
      targetBlock: TARGET_BLOCK,
      receivedAtMs: baseTs + 500 + seq * 10,
      uniqueSalt: 1000 + seq,
    });
    seg1Lines.push(formatFrameLine(runId, snap, head));
    expectedKeys.add(`bombora|2|${seq}`);
    seg1Lines.push(
      JSON.stringify({
        type: "frame_lifecycle",
        schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
        runId,
        streamName: "bombora",
        connectionEpoch: 2,
        seq,
        targetBlock: TARGET_BLOCK,
        parentBlock: head.number,
        parentBlockHash: head.hash,
        lifecycleOutcome: "unsubmitted",
      }),
    );
  }

  // Large >256 KiB single frame on epoch 3 in rotated segment 1
  const bigSnap = makeSnapshot({
    streamName: "bombora",
    connectionEpoch: 3,
    seq: 1,
    targetBlock: TARGET_BLOCK,
    receivedAtMs: baseTs + 900,
    extraSlotCount: 2_200,
    uniqueSalt: 3001,
  });
  const bigLine = formatFrameLine(runId, bigSnap, head);
  assert.ok(Buffer.byteLength(bigLine, "utf8") > 256 * 1024, "single frame must exceed 256 KiB");
  seg1Lines.push(bigLine);
  expectedKeys.add("bombora|3|1");
  seg1Lines.push(
    JSON.stringify({
      type: "frame_lifecycle",
      schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
      runId,
      streamName: "bombora",
      connectionEpoch: 3,
      seq: 1,
      targetBlock: TARGET_BLOCK,
      parentBlock: head.number,
      parentBlockHash: head.hash,
      lifecycleOutcome: "unsubmitted",
    }),
  );
  seg1Lines.push(formatCloseLine(runId, expectedKeys.size, 1));

  writeFileSync(framesPath, seg0Lines.join("\n") + "\n", "utf8");
  writeFileSync(seg1Path, seg1Lines.join("\n") + "\n", "utf8");

  const parsedDirect = parseRecordedLiveStateStreamFramesFiles(framesPath);
  const seq10 = parsedDirect.bundles[0]!.frames.find((f) => f.connectionEpoch === 1 && f.seq === 10)!;
  assert.ok(seq10.evaluationFacts);
  assert.equal(seq10.evaluationFacts!.enumCandidates[0]!.mergedRank, 1);
  assert.equal(seq10.evaluationFacts!.enumCandidates[0]!.selected, true);
  assert.equal(seq10.evaluationFacts!.enumCandidates[1]!.filterReason, "reject_cache_pool");
  assert.equal(seq10.evaluationFacts!.compilation?.actualCompiles, 2);
  assert.equal(seq10.evaluationFacts!.compilation?.templateReuses, 26);
  const amts = seq10.evaluationFacts!.cycleExecutions[0]!.amounts;
  assert.equal(amts[0]!.status, "revert");
  assert.equal(amts[1]!.status, "ok");
  assert.equal(amts[1]!.grossProfitWeth, "4500000000000000");
  assert.equal(amts[2]!.status, "not_run");
  assert.equal(amts[2]!.grossProfitWeth, undefined, "not_run MUST NEVER be recorded as gross=0");
  assert.equal(amts[3]!.status, "unknown");
  assert.equal(amts[3]!.grossProfitWeth, undefined, "unknown MUST NEVER be recorded as gross=0");

  const reconciliation = reconcileRecordedStateStreamFrames(parsedDirect, expectedKeys);
  assert.equal(reconciliation.expectedIngressKeys, expectedKeys.size);
  assert.equal(reconciliation.readbackUniqueFrameKeys, expectedKeys.size);
  assert.deepEqual(reconciliation.missingKeys, []);
  assert.deepEqual(reconciliation.missingLifecycleKeys, []);
  assert.equal(reconciliation.completenessStatus, "complete");

  // P0-11: Stream rotated segments through real child-process `spawn("cat", ...)` reader
  const indexedSegs = listStateStreamFrameSegmentsWithIndices(framesPath).map((s) => ({
    index: s.index,
    name: basename(s.path),
    path: s.path,
    size: statSync(s.path).size,
  }));
  const streamedSudoLoaded = await readStateStreamReplayBundlesForRunAsync(
    { runId, runDir: dir, usedSudoReader: true } as never,
    {
      listSudoSegments: () => indexedSegs,
      spawnSegmentProcess: (seg) => spawn("cat", [seg.path], { stdio: ["ignore", "pipe", "pipe"] }),
    },
  );
  assert.equal(streamedSudoLoaded.available, true);
  assert.equal(streamedSudoLoaded.completenessStatus, "complete");
  assert.equal(streamedSudoLoaded.bundles[0]!.frames.length, expectedKeys.size);
  assert.deepEqual(streamedSudoLoaded.missingLifecycleKeys, []);
});

test("Wave 5B Case 5: recording gap markers, disk write failures, and truncated tail segment mark replay incomplete_unknown (never zero opportunity)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w5b-case5-faults-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const head = makeHeader(TARGET_BLOCK - 1, "c5");
  const baseTs = head.timestamp * 1_000 + 500;

  // Subcase 5A: Explicit queue_full / write_error gap markers force incomplete_unknown
  {
    const framesPath = join(dir, "case5a-gap.jsonl");
    const s1 = makeSnapshot({ seq: 1, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs, uniqueSalt: 11 });
    const s3 = makeSnapshot({ seq: 3, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 20, uniqueSalt: 13 });
    writeFileSync(
      framesPath,
      [
        formatFrameLine("live-case5a", s1, head),
        JSON.stringify({
          type: "frame_lifecycle",
          schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
          runId: "live-case5a",
          streamName: "bombora",
          connectionEpoch: 1,
          seq: 1,
          targetBlock: TARGET_BLOCK,
          lifecycleOutcome: "unsubmitted",
        }),
        JSON.stringify({
          type: "recording_gap",
          schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
          runId: "live-case5a",
          reason: "write_error",
          lostCount: 1,
          timestampMs: baseTs + 10,
          firstKey: { streamName: "bombora", connectionEpoch: 1, seq: 2, targetBlock: TARGET_BLOCK },
        }),
        formatFrameLine("live-case5a", s3, head),
        JSON.stringify({
          type: "frame_lifecycle",
          schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
          runId: "live-case5a",
          streamName: "bombora",
          connectionEpoch: 1,
          seq: 3,
          targetBlock: TARGET_BLOCK,
          lifecycleOutcome: "unsubmitted",
        }),
        formatCloseLine("live-case5a", 2),
      ].join("\n") + "\n",
      "utf8",
    );
    const replay = readStateStreamReplayBundlesFromFile(framesPath);
    assert.equal(replay.hasIncompleteData, true);
    assert.equal(replay.completenessStatus, "incomplete_unknown");
    assert.ok(replay.incompleteRanges!.some((g) => g.reason === "write_error" && g.firstKey?.seq === 2));
    assert.deepEqual(replay.bundles[0]!.frames.map((f) => f.seq), [1, 3]);
  }

  // Subcase 5C: Truncated tail segment -> replay recovers prior intact frames and marks tail incomplete_unknown
  {
    const framesPath = join(dir, "case5c-truncated-tail.jsonl");
    const seg1Path = join(dir, "case5c-truncated-tail.0001.jsonl");
    const lines0: string[] = [];
    const lines1: string[] = [];
    for (let seq = 1; seq <= 12; seq++) {
      const target = seq <= 6 ? lines0 : lines1;
      target.push(formatFrameLine("live-case5c", makeSnapshot({ seq, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + seq * 10, uniqueSalt: 500 + seq }), head));
      target.push(
        JSON.stringify({
          type: "frame_lifecycle",
          schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
          runId: "live-case5c",
          streamName: "bombora",
          connectionEpoch: 1,
          seq,
          targetBlock: TARGET_BLOCK,
          lifecycleOutcome: "unsubmitted",
        }),
      );
    }
    writeFileSync(framesPath, lines0.join("\n") + "\n", "utf8");
    writeFileSync(seg1Path, lines1.join("\n") + "\n", "utf8");
    const segments = listStateStreamFrameSegmentFiles(framesPath);
    assert.equal(segments.length, 2);
    const lastSeg = segments[segments.length - 1]!;
    appendFileSync(lastSeg, '{"type":"frame","schema":"state-stream-frames/v1","streamName":"bombora","seq":13,"frame":{"seq":13', "utf8");

    const replay = readStateStreamReplayBundlesFromFile(framesPath);
    assert.equal(replay.available, true);
    assert.equal(replay.bundles[0]!.frames.length, 12);
    assert.equal(replay.stats.truncatedTailLines, 1);
    assert.equal(replay.hasIncompleteData, true);
    assert.equal(replay.completenessStatus, "incomplete_unknown");
    const tailGap = replay.incompleteRanges!.find((g) => g.reason === "truncated_tail");
    assert.ok(tailGap);
    assert.equal(tailGap!.segmentPath, lastSeg);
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
  let now = startMs + 275;
  const hardDeadlineMs = startMs + 280;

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
      // Simulate nonce/signing latency pushing wall clock past 280ms hard deadline before wire dispatch!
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

  const checkStillValid = () => (now >= hardDeadlineMs ? "frame_deadline_exceeded" : null);
  assert.equal(checkStillValid(), null, "valid at 275ms right when entering enqueueStateStreamWave");
  const res = await executor.enqueueStateStreamWave(makeWave(head, "p0-01-dequeue-late"), {
    streamName: "bombora",
    connectionEpoch: 1,
    snapshotSeq: 1,
    earliestExpiresAtMs: startMs + 5_000,
    dequeueGuard: checkStillValid,
  });
  assert.equal(res.accepted, false, "dequeueGuard must reject wave once hard frame deadline elapsed");
  assert.equal(checkStillValid(), "frame_deadline_exceeded");
  await executor.flushDeliveries();
  executor.close();

  assert.equal(sentRequests, 0, "late wave must NEVER reach builder HTTP transport after dequeue deadline expiry");
  assert.ok(
    dispositions.some((d) => d.disposition === "dropped_slot_deadline" && d.reason === "frame_deadline_exceeded"),
    `expected dropped_slot_deadline(frame_deadline_exceeded), got ${JSON.stringify(dispositions)}`,
  );
});

test("Post-Astra P0-08(A, B, D): strict business-key dedup, clean Rust stop() terminal lifecycle flush, and replay input-vs-lifecycle gap detection", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w5b-p0-08-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const head = makeHeader(TARGET_BLOCK - 1, "e8", Math.floor(Date.now() / 1000) - 1);
  const baseTs = head.timestamp * 1_000 + 2_000;

  // --- P0-08(A & B): Rust NativeStateStreamRuntime writes distinct seqs & guarantees 0 missing lifecycles on stop() ---
  {
    const stopPath = join(dir, "p0-08ab-rust.jsonl");
    const rt = createNativeStateStreamRuntime(makeRustRuntimeCfg(dir, stopPath, "p0-08ab"));
    rt.commitBlockState({
      chainId: 1,
      headNumber: head.number,
      headHash: head.hash,
      parentHash: head.parentHash ?? "0x" + "00".repeat(32),
      headTimestampSec: head.timestamp,
      baseFeePerGasWei: head.baseFeePerGas.toString(),
      nextBaseFeeWei: head.baseFeePerGas.toString(),
      gasLimit: 30_000_000,
      gasUsed: 15_000_000,
      targetBlock: TARGET_BLOCK,
      graphGeneration: head.number,
      wethAddress: WETH,
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executionAdapterTag: "p0-08ab",
      propAmmR2Probes: [],
      propAmmPricedEdgesByAddress: { [POOL_2]: ["e1"] },
      propAmmStateDiffEdgesByAddress: { [POOL_1]: ["e1"] },
      activeLegVersions: {},
      tokenToWethRatios: {},
      refreshedQuotes: [],
      blockTouchedStateKeys: [],
    });
    rt.notifyStreamConnectivity("bombora", true, "ws_open", baseTs);
    const wire = (tb: number, slotVal: string, tsMs: number) =>
      JSON.stringify({
        venues: [
          {
            maker: "Fermi",
            quoteAddress: POOL_2,
            blockNumber: tb,
            timestamp: (BigInt(tsMs) * 1_000_000n).toString(),
            pricedAddresses: [POOL_2],
            stateOverride: { [POOL_1]: { stateDiff: { [hexWord(1)]: slotVal } } },
          },
        ],
      });
    // Deferred future-block frame + two active current-block frames
    rt.ingestFramePayload("bombora", wire(TARGET_BLOCK + 1, hexWord(1), baseTs), baseTs);
    rt.ingestFramePayload("bombora", wire(TARGET_BLOCK, hexWord(2), baseTs + 10), baseTs + 10);
    rt.ingestFramePayload("bombora", wire(TARGET_BLOCK, hexWord(3), baseTs + 20), baseTs + 20);
    const stopRes = rt.stop();
    assert.equal(stopRes.stopped, true);

    const parsed = parseRecordedLiveStateStreamFramesFiles(stopPath);
    assert.deepEqual(parsed.missingLifecycleKeys, [], "0 missing lifecycle frames after clean Rust stop()");
    assert.equal(parsed.hasIncompleteData, false);
    assert.equal(parsed.completenessStatus, "complete");
  }

  // --- P0-08(D): Input frame without lifecycle record MUST mark replay incomplete_unknown ---
  {
    const missingLcPath = join(dir, "p0-08d-missing-lifecycle.jsonl");
    const s1 = makeSnapshot({ seq: 10, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs, uniqueSalt: 10 });
    const s2 = makeSnapshot({ seq: 11, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 10, uniqueSalt: 11 });
    writeFileSync(
      missingLcPath,
      [
        formatFrameLine("p0-08d", s1, head),
        formatFrameLine("p0-08d", s2, head),
        JSON.stringify({
          type: "frame_lifecycle",
          schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
          runId: "p0-08d",
          streamName: "bombora",
          connectionEpoch: 1,
          seq: 10,
          targetBlock: TARGET_BLOCK,
          lifecycleOutcome: "unsubmitted",
          evalOutcome: "no_overlay_cycles",
        }),
        formatCloseLine("p0-08d", 2),
      ].join("\n") + "\n",
      "utf8",
    );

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

  let releaseEpoch1Builder!: () => void;
  const epoch1BuilderInFlight = new Promise<void>((resolve) => {
    releaseEpoch1Builder = resolve;
  });
  let epoch1Started!: () => void;
  const epoch1StartedPromise = new Promise<void>((resolve) => {
    epoch1Started = resolve;
  });
  const dispositions: StateStreamWaveDispositionEvent[] = [];

  const rt = createNativeStateStreamRuntime(makeRustRuntimeCfg(dir, framesPath, "p0-09"));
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
        rt.recordFrameDisposition({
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

  const enq1 = await executor.enqueueStateStreamWave(makeWave(head, "p0-09-e1-s100"), {
    streamName: "bombora",
    connectionEpoch: 1,
    snapshotSeq: 100,
    earliestExpiresAtMs: baseTs + 5_000,
  });
  assert.equal(enq1.accepted, true);
  await epoch1StartedPromise;

  // Epoch 2 seq=100 records unsubmitted while epoch 1 HTTP is still in-flight
  rt.recordFrameDisposition({
    streamName: "bombora",
    connectionEpoch: 2,
    seq: 100,
    targetBlock: TARGET_BLOCK,
    lifecycleOutcome: "unsubmitted",
    evalOutcome: "no_overlay_cycles",
  });

  releaseEpoch1Builder();
  await executor.flushDeliveries();
  executor.close();
  rt.stop();

  assert.equal(dispositions.length, 1);
  assert.equal(dispositions[0]!.connectionEpoch, 1, "StateStreamWaveDispositionEvent MUST propagate exact connectionEpoch=1");
  assert.equal(dispositions[0]!.snapshotSeq, 100);

  const parsed = parseRecordedLiveStateStreamFramesFiles(framesPath);
  const epoch1Lc = parsed.lifecycleByKey.get("bombora|1|100") ?? [];
  const epoch2Lc = parsed.lifecycleByKey.get("bombora|2|100") ?? [];
  assert.ok(epoch1Lc.some((e) => e.lifecycleOutcome === "submitted"), "epoch 1 seq=100 must receive submitted disposition");
  assert.ok(!epoch2Lc.some((e) => e.lifecycleOutcome === "submitted"), "epoch 2 seq=100 must NEVER be polluted by epoch 1");

  // Missing correlation epoch gap marker marks replay incomplete_unknown
  const gapPath = join(dir, "missing-epoch-gap.jsonl");
  const snapEpoch1 = makeSnapshot({ connectionEpoch: 1, seq: 100, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs, uniqueSalt: 101 });
  writeFileSync(
    gapPath,
    [
      formatFrameLine("p0-09-gap", snapEpoch1, head),
      JSON.stringify({
        type: "recording_gap",
        schema: LIVE_STATE_STREAM_FRAMES_SCHEMA,
        runId: "p0-09-gap",
        reason: "missing_correlation_epoch",
        lostCount: 1,
        timestampMs: baseTs + 5,
        firstKey: { streamName: "bombora", connectionEpoch: 0, seq: 100, targetBlock: TARGET_BLOCK },
      }),
      formatCloseLine("p0-09-gap", 1),
    ].join("\n") + "\n",
    "utf8",
  );
  const gapParsed = parseRecordedLiveStateStreamFramesFiles(gapPath);
  assert.equal(gapParsed.hasIncompleteData, true);
  assert.equal(gapParsed.completenessStatus, "incomplete_unknown");
  assert.ok(gapParsed.recordingGaps.some((g) => g.reason === "missing_correlation_epoch"));
});

test("Post-Astra P0-10 & P0-11 & P1-02: clean prefix without close marker, missing middle segment, CLI completeness propagation, fail-closed spawn exit, and unknown/negative gross preservation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "w5b-p0-10-11-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const head = makeHeader(TARGET_BLOCK - 1, "f0", Math.floor(Date.now() / 1000) - 1);
  const baseTs = head.timestamp * 1_000 + 2_000;

  // --- P0-10(A): Clean prefix written, NO clean recorder_close -> offline re-read MUST be incomplete_unknown ---
  {
    const p = join(dir, "p0-10a-final-fail.jsonl");
    writeFileSync(
      p,
      formatFrameLine("p0-10a", makeSnapshot({ seq: 1, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs, uniqueSalt: 1 }), head) + "\n",
      "utf8",
    );

    const loaded = readStateStreamReplayBundlesFromFile(p);
    assert.equal(loaded.available, true);
    assert.equal(loaded.bundles[0]!.frames.length, 1);
    assert.equal(loaded.hasIncompleteData, true, "clean prefix with missing close marker MUST be incomplete_unknown");
    assert.equal(loaded.completenessStatus, "incomplete_unknown");
    assert.ok(loaded.recordingGaps!.some((g) => g.reason === "missing_close_marker"));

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
    const seg1 = join(dir, "p0-10b-missing-seg.0001.jsonl");
    const seg2 = join(dir, "p0-10b-missing-seg.0002.jsonl");
    writeFileSync(p, formatFrameLine("p0-10b", makeSnapshot({ seq: 1, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 10, uniqueSalt: 301 }), head) + "\n", "utf8");
    writeFileSync(seg1, formatFrameLine("p0-10b", makeSnapshot({ seq: 2, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 20, uniqueSalt: 302 }), head) + "\n", "utf8");
    writeFileSync(seg2, [
      formatFrameLine("p0-10b", makeSnapshot({ seq: 3, targetBlock: TARGET_BLOCK, receivedAtMs: baseTs + 30, uniqueSalt: 303 }), head),
      formatCloseLine("p0-10b", 3),
    ].join("\n") + "\n", "utf8");

    const segs = listStateStreamFrameSegmentsWithIndices(p);
    assert.equal(segs.length, 3);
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
