import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import type { BuilderEvidence } from "../../shared/builder-observations.js";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { buildExecuteCalldata, loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import type { BackrunBlockHeader } from "../backrun/types.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import {
  DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES,
  DEFAULT_STATE_STREAM_FRAMES_READ_MAX_BYTES,
  DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES,
  listStateStreamFrameSegmentFiles,
  parseRecordedLiveStateStreamFramesFiles,
  parseRecordedLiveStateStreamFramesJsonl,
} from "../backrun/state-stream-historical-replay.js";
import { readStateStreamReplayBundlesFromFile } from "../live-run-victim-selector.js";
import {
  BuilderBundleExecutor,
  resolveStreamBuilderEndpoints,
  type StateStreamWaveDispositionEvent,
} from "../execution/builder-bundle-channel.js";
import {
  DEFAULT_BUILDER_STATE_STREAM_URL,
  type BuilderStateStreamSnapshot,
} from "../orderflow/builder-state-stream-source.js";
import {
  parseStateStreamShadowJsonl,
  summarizeRunSubmissionAndFrameAccounting,
} from "../orderflow/orderflow-evidence.js";
import {
  DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
  parseBuilderStateStreamTriggerEnv,
  wireNativeStateStreamCallbacks,
} from "../runtime/builder-state-stream-trigger.js";
import { createNativeStateStreamRuntime } from "../simulator/rust-revm-state-bridge.js";
import type {
  ProfitOrRfqHandoffEvent,
  StateStreamRuntimeConfigV15,
} from "../simulator/state-stream-contracts.js";
import { computeStateDiffDigest, type SanitizedStateDiffOverrides } from "../simulator/state-diff-override.js";

const E18 = 10n ** 18n;
const EXECUTOR = "0xfF09D458a414F624Ad2B9D6277e8b5f0AcB0d4aB".toLowerCase();
const OWNER = "0x1111111111111111111111111111111111111111";
const POOL_A = "0x000000000000000000000000000000000000aaaa";
const POOL_B = "0x000000000000000000000000000000000000bbbb";
const TOKEN_MID = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const MISSING_CREDIT_MARKER = "/nonexistent-c2-accounting-credit-marker.json";
const TARGET_BLOCK = 26_660_500;
const UUID_V4_OR_CUSTOM_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const word = (n: bigint) => ethers.toBeHex(n, 32);

function makeHeader(
  number: number,
  hashByte = "aa",
  parentByte = "99",
  timestamp = Math.floor(Date.now() / 1_000) - 1,
): BackrunBlockHeader {
  return {
    number,
    hash: `0x${hashByte.repeat(32)}`,
    parentHash: `0x${parentByte.repeat(32)}`,
    timestamp,
    baseFeePerGas: 10_000_000_000n,
    gasLimit: 30_000_000n,
    gasUsed: 15_000_000n,
  };
}

function makeLivePermit(walletAddress: string, targetBlock: number) {
  const prevPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevId = process.env.SEARCHER_LIVE_SESSION_ID;
  const dir = mkdtempSync(join(tmpdir(), "c2-permit-"));
  const path = join(dir, "permit.json");
  const runId = "c2-accounting-test-run";
  chmodSync(dir, 0o700);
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
    dir,
    path,
    runId,
    restore() {
      if (prevPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
      else process.env.SEARCHER_LIVE_SESSION_PATH = prevPath;
      if (prevId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
      else process.env.SEARCHER_LIVE_SESSION_ID = prevId;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeWave(
  overrides: Partial<BackrunEvaluatedWave> & {
    readonly victimTxHash: string;
    readonly coinbaseBidWei: bigint;
    readonly sweepMode?: string;
  },
): BackrunEvaluatedWave {
  const gasUsed = overrides.gasUsed ?? 180_000n;
  const nextBaseFeePerGas = overrides.nextBaseFeePerGas ?? 10_000_000_000n;
  const expectedBaseGasCostWei = overrides.expectedBaseGasCostWei ?? gasUsed * nextBaseFeePerGas;
  const expectedNetProfitWei = overrides.expectedNetProfitWei ?? 25_000_000_000_000n;
  const expectedGrossProfitWeth =
    overrides.expectedGrossProfitWeth ?? overrides.coinbaseBidWei + expectedBaseGasCostWei + expectedNetProfitWei;
  const calldata = overrides.executeCalldataHex ?? `0x061cf194${"1".repeat(64)}`;
  return {
    wave: 1,
    targetBlock: TARGET_BLOCK,
    replacementUuid: `state-stream:bombora:${TARGET_BLOCK}`,
    victimSource: "builder-state-stream",
    edgeIds: ["e1", "e2"],
    amountInWeth: E18,
    profitToken: ADDR.WETH,
    bribeMode: "coinbase-transfer",
    executeCalldataHex: calldata,
    sweepCalldataHex: calldata,
    expectedGrossProfitWeth,
    expectedBaseGasCostWei,
    expectedNetProfitWei,
    gasUsed,
    nextBaseFeePerGas,
    evalMs: 4,
    ...overrides,
  } as BackrunEvaluatedWave;
}

function makeSnapshot(seq: number, targetBlock: number, receivedAtMs: number): BuilderStateStreamSnapshot {
  const mergedStateDiff: SanitizedStateDiffOverrides = Object.freeze({
    [POOL_A]: Object.freeze({
      [word(1n)]: word(BigInt(seq)),
    }),
  });
  const digest = computeStateDiffDigest(mergedStateDiff);
  return Object.freeze({
    streamName: "bombora",
    wsUrl: "wss://secret-stream.invalid/ws?token=TOP_SECRET_WS_KEY",
    connectionEpoch: 1,
    seq,
    targetBlock,
    targetSlot: null,
    feeRecipient: "0x000000000000000000000000000000000000feee",
    hasTrustedMetadata: true,
    receivedAtMs,
    earliestExpiresAtMs: receivedAtMs + 2_000,
    activeVenueCount: 1,
    venues: Object.freeze([
      Object.freeze({
        venueKey: "bombora:fermi",
        quoteAddress: POOL_B,
        maker: "Fermi",
        pricedAddresses: Object.freeze([POOL_B]),
        stateDiffAddresses: Object.freeze([POOL_A]),
        stateDiff: mergedStateDiff,
        inputDigest: digest,
        updatedAtMs: receivedAtMs,
        expiresAtMs: receivedAtMs + 2_000,
      }),
    ]),
    pricedAddresses: Object.freeze([POOL_B]),
    stateDiffAddresses: Object.freeze([POOL_A]),
    withdrawnAddresses: Object.freeze([]),
    conflictingAddresses: Object.freeze([]),
    mergedStateDiff,
    stateDiffDigest: digest,
    slotCount: 1,
    venueInputDigests: Object.freeze({ "bombora:fermi": digest }),
  });
}

test("C2.1 | submissionId propagates through live & dry-run state-stream, dynamic 0x17 reuse, Titan stats, per-endpoint cancel linkage, and victim-backrun", async (t) => {
  const signer = ethers.Wallet.createRandom();
  const victimSigner = ethers.Wallet.createRandom();
  const permit = makeLivePermit(signer.address, TARGET_BLOCK);
  t.after(permit.restore);

  const shadowFile = join(permit.dir, "state-stream-shadow.jsonl");
  const events: BuilderEvidence[] = [];
  const dispositions: StateStreamWaveDispositionEvent[] = [];

  let holdTitanRev1: (() => void) | undefined;
  let titanSendCount = 0;

  // Mock fetch covers default transport (sendBundleToBuilder + cancelBundleAtBuilder + queryTitanBundleStats)
  // so observedBuilderRequest emits real `builder_request` & `builder_stats_snapshot` evidence rows!
  const mockFetch: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      method?: string;
      params?: Array<{ txs?: string[]; replacementUuid?: string; bundleHash?: string }>;
    };
    const urlStr = String(input);
    if (body.method === "titan_getBundleStats") {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isSimulated: true } }),
        { status: 200 },
      );
    }
    if (body.method === "eth_cancelBundle") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: true }), { status: 200 });
    }
    if (urlStr.includes("titan")) {
      titanSendCount++;
      if (titanSendCount === 1) {
        await new Promise<void>((r) => {
          holdTitanRev1 = r;
        });
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: ethers.id(`titan-${titanSendCount}`) } }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: ethers.id("bombora-bundle") } }),
      { status: 200 },
    );
  };

  const routeA = `0x061cf194${"a".repeat(64)}`;
  const routeB = `0x061cf194${"b".repeat(64)}`;

  const liveExec = new BuilderBundleExecutor({
    bundleMode: "state-stream-atomic",
    builderNames: "bombora,titan",
    dryRun: false,
    allowLiveSubmission: true,
    signerPrivateKey: signer.privateKey,
    executorAddress: EXECUTOR,
    creditLiveMarkerPath: MISSING_CREDIT_MARKER,
    shadowLogPath: shadowFile,
    fetch: mockFetch,
    evidence: (e) => events.push(e),
    onWaveDisposition: (ev) => dispositions.push(ev),
    getOwnerNonce: async () => 5,
    getOwnerBalanceWei: async () => E18 / 10n,
    provider: {
      getBalance: async () => E18 / 10n,
      getCode: async () => loadBotVmRuntimeCode(signer.address).code,
    },
    enableTitanBundleStatsObservation: true,
    titanBundleStatsDelayMs: 5,
  });

  try {
    // 1. Rev 1 (0x17 Route A, seq=1): hold Titan briefly, then release so both builders confirm rev 1
    const p1 = await liveExec.enqueueStateStreamWave(
      makeWave({
        victimTxHash: ethers.id("c2:seq1"),
        coinbaseBidWei: 1_000_000_000_000_000n,
        sweepMode: "v5-dynamic-0x17",
        executeCalldataHex: routeA,
      }),
      { streamName: "bombora", connectionEpoch: 1, snapshotSeq: 1 },
    );
    assert.equal(p1.accepted, true);
    assert.ok(p1.submissionId && UUID_V4_OR_CUSTOM_RE.test(p1.submissionId));
    await new Promise((r) => setTimeout(r, 15));
    holdTitanRev1?.();
    await liveExec.flushDeliveries();
    // Allow 5ms Titan bundle stats timer to fire
    await new Promise((r) => setTimeout(r, 25));

    const signedAfter1 = events.filter((e) => e.type === "submission_transaction");
    assert.equal(signedAfter1.length, 1);
    assert.equal(p1.submissionId, signedAfter1[0]!.submission_id);

    const titanStatsEv = events.find((e) => e.type === "builder_stats_snapshot");
    assert.ok(titanStatsEv, "expected Titan bundle stats snapshot");
    assert.equal(
      titanStatsEv.submission_id,
      signedAfter1[0]!.submission_id,
      "queryTitanBundleStats MUST receive signed submissionId rather than logicalKey",
    );

    // 2. Dynamic 0x17 reuse (seq=2, identical innerExecuteCalldataHex): MUST preserve prior submissionId & emit 0 new submission_transaction!
    const pReuse = await liveExec.enqueueStateStreamWave(
      makeWave({
        victimTxHash: ethers.id("c2:seq2-reuse"),
        coinbaseBidWei: 400_000_000_000_000n,
        sweepMode: "v5-dynamic-0x17",
        executeCalldataHex: routeA,
      }),
      { streamName: "bombora", connectionEpoch: 1, snapshotSeq: 2 },
    );
    assert.equal(pReuse.accepted, true);
    assert.equal(pReuse.submissionId, p1.submissionId);
    assert.equal(events.filter((e) => e.type === "submission_transaction").length, 1);
    assert.equal(dispositions.at(-1)?.disposition, "reused_dynamic_in_flight");
    assert.equal(dispositions.at(-1)?.submissionId, p1.submissionId);

    // 3. Rev 2 (Route B, seq=3, bid=0.0008 ETH replaces refreshed 0.0004 ETH) -> flushed to both builders, then cancelled!
    const p2 = await liveExec.enqueueStateStreamWave(
      makeWave({
        victimTxHash: ethers.id("c2:seq3-routeB"),
        coinbaseBidWei: 800_000_000_000_000n,
        sweepMode: "v5-dynamic-0x17",
        executeCalldataHex: routeB,
      }),
      { streamName: "bombora", connectionEpoch: 1, snapshotSeq: 3 },
    );
    assert.equal(p2.accepted, true);
    assert.notEqual(p2.submissionId, p1.submissionId);
    await liveExec.flushDeliveries();

    const cancelOk = await liveExec.cancelStateStreamBundle(undefined, "quote_withdrawn");
    assert.equal(cancelOk, true);

    const signedAll = events.filter((e) => e.type === "submission_transaction");
    assert.equal(signedAll.length, 2);

    const completedCancels = events.filter(
      (e) => e.type === "builder_request" && e.method === "eth_cancelBundle" && e.phase === "completed",
    );
    assert.equal(completedCancels.length, 2);
    for (const c of completedCancels) {
      assert.equal(c.submission_id, signedAll[1]!.submission_id);
      assert.equal(c.tx_hash, signedAll[1]!.tx_hash);
      assert.equal(c.cancel_reason, "quote_withdrawn");
      assert.equal(c.replacement_uuid, p2.wireReplacementUuid);
    }

    // 4. Verify per-endpoint cancellation linkage when one builder never dispatched rev 2 before cancel!
    {
      let releaseSlowTitan: (() => void) | undefined;
      const perEpCancels: Array<{ builder: string; txHash: string; submissionId?: string }> = [];
      const splitExec = new BuilderBundleExecutor({
        bundleMode: "state-stream-atomic",
        builderNames: "bombora,titan",
        dryRun: false,
        allowLiveSubmission: true,
        signerPrivateKey: signer.privateKey,
        executorAddress: EXECUTOR,
        creditLiveMarkerPath: MISSING_CREDIT_MARKER,
        getOwnerNonce: async () => 9,
        getOwnerBalanceWei: async () => E18 / 10n,
        provider: {
          getBalance: async () => E18 / 10n,
          getCode: async () => loadBotVmRuntimeCode(signer.address).code,
        },
        transport: {
          async sendToBuilder(b, _payload, _w, _s, obs) {
            obs.beforeSend?.();
            obs.onDispatch?.();
            if (b.name === "titan") {
              await new Promise<void>((r) => {
                releaseSlowTitan = r;
              });
            }
            return { builder: b.name, accepted: true, bundleHash: ethers.id(b.name) };
          },
          async cancelAtBuilder(b, _uuid, _w, obs) {
            perEpCancels.push({
              builder: b.name,
              txHash: obs.txHash,
              submissionId: obs.submissionId,
            });
            return true;
          },
        },
      });
      try {
        const s1 = await splitExec.enqueueStateStreamWave(
          makeWave({
            victimTxHash: ethers.id("split:1"),
            coinbaseBidWei: 1_000_000_000_000_000n,
            executeCalldataHex: routeA,
          }),
          { streamName: "bombora", connectionEpoch: 1, snapshotSeq: 1 },
        );
        await new Promise((r) => setTimeout(r, 15));
        // Rev 2: bombora dispatches rev 2 immediately, while titan is still holding rev 1 in-flight (rev 2 queued in titan's lane.pending)
        const s2 = await splitExec.enqueueStateStreamWave(
          makeWave({
            victimTxHash: ethers.id("split:2"),
            coinbaseBidWei: 2_000_000_000_000_000n,
            executeCalldataHex: routeB,
          }),
          { streamName: "bombora", connectionEpoch: 1, snapshotSeq: 2 },
        );
        await new Promise((r) => setTimeout(r, 15));
        // Cancel BEFORE titan finishes rev 1 -> titan purges rev 2 from lane.pending, so titan's last dispatched is s1 while bombora's is s2!
        await splitExec.cancelStateStreamBundle();
        releaseSlowTitan?.();
        await splitExec.flushDeliveries();

        const bomboraCancel = perEpCancels.find((c) => c.builder === "bombora");
        const titanCancel = perEpCancels.find((c) => c.builder === "titan");
        assert.equal(bomboraCancel?.submissionId, s2.submissionId);
        assert.equal(bomboraCancel?.txHash, s2.bundleOrder?.[0]);
        assert.equal(titanCancel?.submissionId, s1.submissionId);
        assert.equal(titanCancel?.txHash, s1.bundleOrder?.[0]);
      } finally {
        splitExec.close();
      }
    }

    // 5. Victim-backrun mode propagates signed.submissionId to sendToBuilder & cancelAtBuilder
    {
      const rawVictim = await victimSigner.signTransaction({
        type: 2,
        chainId: 1,
        to: POOL_A,
        value: 0n,
        gasLimit: 100_000n,
        maxFeePerGas: 20_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        nonce: 0,
        data: "0x12345678",
      });
      const victimHash = ethers.keccak256(rawVictim);
      const vbEvents: BuilderEvidence[] = [];
      const vbSent: Array<{ id: string; hash: string }> = [];
      const vbCancels: Array<{ id?: string; hash: string }> = [];
      const vbExec = new BuilderBundleExecutor({
        bundleMode: "victim-backrun",
        builderNames: "flashbots",
        dryRun: false,
        allowLiveSubmission: true,
        signerPrivateKey: signer.privateKey,
        executorAddress: EXECUTOR,
        creditLiveMarkerPath: MISSING_CREDIT_MARKER,
        evidence: (e) => vbEvents.push(e),
        getOwnerNonce: async () => 12,
        getOwnerBalanceWei: async () => E18 / 10n,
        provider: {
          getBalance: async () => E18 / 10n,
          getCode: async () => loadBotVmRuntimeCode(signer.address).code,
        },
        transport: {
          async sendToBuilder(b, _payload, _w, _s, obs) {
            obs.beforeSend?.();
            obs.onDispatch?.();
            vbSent.push({ id: obs.submissionId, hash: obs.txHash });
            return { builder: b.name, accepted: true, bundleHash: ethers.id("fb") };
          },
          async cancelAtBuilder(_b, _uuid, _w, obs) {
            vbCancels.push({ id: obs.submissionId, hash: obs.txHash });
            return true;
          },
        },
      });
      try {
        const vbRes = await vbExec.submitEvaluatedWave(
          makeWave({
            victimTxHash: victimHash,
            victimSource: "public-mempool",
            replacementUuid: `vb:${TARGET_BLOCK}`,
            coinbaseBidWei: 1_000_000_000_000_000n,
          }),
          rawVictim,
        );
        assert.equal(vbRes.accepted, true);
        const vbSigned = vbEvents.find((e) => e.type === "submission_transaction")!;
        assert.equal(vbRes.submissionId, vbSigned.submission_id);
        assert.deepEqual(vbSent, [{ id: String(vbSigned.submission_id), hash: String(vbSigned.tx_hash) }]);

        await vbExec.cancelBackrun(`vb:${TARGET_BLOCK}`);
        assert.deepEqual(vbCancels, [{ id: String(vbSigned.submission_id), hash: String(vbSigned.tx_hash) }]);
      } finally {
        vbExec.close();
      }
    }
  } finally {
    liveExec.close();
  }
});

test("C2.2 | 32 MiB regular sample + 64 MiB guaranteed submitted-frame pool, frame_submitted_mark dedup, maxFramesPerBundle priority, and evalHead pinning across head advance", async (t) => {
  assert.equal(DEFAULT_STATE_STREAM_FRAMES_MAX_BYTES, 32 * 1024 * 1024);
  assert.equal(DEFAULT_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES, 64 * 1024 * 1024);

  const envCfg = parseBuilderStateStreamTriggerEnv({
    env: {
      SEARCHER_BUILDER_STATE_STREAM_URLS: "bombora",
      SEARCHER_STATE_STREAM_SUBMITTED_FRAMES_MAX_BYTES: "16384",
    },
  });
  assert.equal(envCfg.framesMaxBytes, 32 * 1024 * 1024);
  assert.equal(envCfg.submittedFramesMaxBytes, 16_384);

  const dir = mkdtempSync(join(tmpdir(), "c2-frames-pool-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const framesPath = join(dir, "state-stream-frames.jsonl");
  const head = makeHeader(TARGET_BLOCK - 1, "ab", "cd");
  const makeC2RuntimeConfig = (
    authDir: string,
    journalBasePath: string,
    wsUrl = "wss://state.example.test/?token=TOP_SECRET_WS_KEY",
  ): StateStreamRuntimeConfigV15 => ({
    runId: "c2-retention-test",
    chainId: 1,
    enableNetwork: false,
    streams: [
      {
        streamName: "bombora",
        wsUrl,
        wsHeaders: {},
        feeRecipientSpec: { kind: "default_coinbase" },
        venueTtlMs: 5_000,
        strictWireProtocol: false,
      },
    ],
    multiCyclePackingEnabled: false,
    coarseGridWeth: DEFAULT_STATE_STREAM_COARSE_GRID_WETH,
    requireTrustedMetadataForWave: false,
    slotCutoffGraceMs: 1_200,
    evalTimeoutMs: 280,
    minNetProfitWei: "1000000000000",
    authorizedRunDir: authDir,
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
  });

  const makeWirePayload = (seq: number, receivedAtMs: number): string =>
    JSON.stringify({
      venues: [
        {
          maker: "Fermi",
          quoteAddress: POOL_B,
          blockNumber: TARGET_BLOCK,
          slot: Math.floor((head.timestamp + 12 - 1_606_824_023) / 12),
          timestamp: (BigInt(receivedAtMs) * 1_000_000n).toString(),
          pricedAddresses: [POOL_B],
          assetPairs: [{ token_1: ADDR.WETH.toLowerCase(), token_2: TOKEN_MID }],
          pairSequences: [seq],
          stateOverride: { [POOL_A]: { stateDiff: { [word(BigInt(seq))]: word(BigInt(70 + seq)) } } },
        },
      ],
    });

  const nativeRt = createNativeStateStreamRuntime(makeC2RuntimeConfig(dir, framesPath));
  nativeRt.commitBlockState({
    chainId: 1,
    headNumber: head.number,
    headHash: head.hash,
    parentHash: head.parentHash ?? `0x${"00".repeat(32)}`,
    headTimestampSec: head.timestamp,
    baseFeePerGasWei: head.baseFeePerGas.toString(),
    nextBaseFeeWei: head.baseFeePerGas.toString(),
    gasLimit: Number(head.gasLimit ?? 30_000_000n),
    gasUsed: Number(head.gasUsed ?? 15_000_000n),
    targetBlock: TARGET_BLOCK,
    graphGeneration: 1,
    wethAddress: ADDR.WETH.toLowerCase(),
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    executionAdapterTag: "c2-test",
    propAmmR2Probes: [],
    propAmmPricedEdgesByAddress: {},
    propAmmStateDiffEdgesByAddress: {},
    activeLegVersions: {},
    tokenToWethRatios: {},
    refreshedQuotes: [],
    blockTouchedStateKeys: [],
  });
  nativeRt.notifyStreamConnectivity("bombora", true, "ws_open", head.timestamp * 1_000 + 400);

  const baseTs = head.timestamp * 1_000 + 500;
  // Ingest frames seq=1..4 through Rust single-line runtime + journal writer.
  nativeRt.ingestFramePayload("bombora", makeWirePayload(1, baseTs), baseTs);
  assert.equal(
    nativeRt.recordSubmittedSnapshot({
      streamName: "bombora",
      connectionEpoch: 1,
      seq: 1,
      targetBlock: TARGET_BLOCK,
      parentBlock: head.number,
      parentBlockHash: head.hash,
      logicalReplacementUuid: `state-stream:bombora:${TARGET_BLOCK}`,
      cancelGen: 0,
      quoteExpiryMs: baseTs + 5_000,
      pinnedVenueKeys: [],
      pinnedVenueVersions: [],
      sharedStateVersions: [],
      edgeIds: ["edge:a"],
      submissionId: "sub-s1-w1",
      wave: 1,
    }),
    true,
  );
  assert.equal(
    nativeRt.recordSubmittedSnapshot({
      streamName: "bombora",
      connectionEpoch: 1,
      seq: 1,
      targetBlock: TARGET_BLOCK,
      parentBlock: head.number,
      parentBlockHash: head.hash,
      logicalReplacementUuid: `state-stream:bombora:${TARGET_BLOCK}`,
      cancelGen: 0,
      quoteExpiryMs: baseTs + 5_000,
      pinnedVenueKeys: [],
      pinnedVenueVersions: [],
      sharedStateVersions: [],
      edgeIds: ["edge:a"],
      submissionId: "sub-s1-w2",
      wave: 2,
    }),
    true,
  );
  nativeRt.ingestFramePayload("bombora", makeWirePayload(2, baseTs + 20), baseTs + 20);
  nativeRt.ingestFramePayload("bombora", makeWirePayload(3, baseTs + 40), baseTs + 40);
  nativeRt.ingestFramePayload("bombora", makeWirePayload(4, baseTs + 60), baseTs + 60);
  assert.equal(
    nativeRt.recordSubmittedSnapshot({
      streamName: "bombora",
      connectionEpoch: 1,
      seq: 4,
      targetBlock: TARGET_BLOCK,
      parentBlock: head.number,
      parentBlockHash: head.hash,
      logicalReplacementUuid: `state-stream:bombora:${TARGET_BLOCK}`,
      cancelGen: 0,
      quoteExpiryMs: baseTs + 5_000,
      pinnedVenueKeys: [],
      pinnedVenueVersions: [],
      sharedStateVersions: [],
      edgeIds: ["edge:a"],
      submissionId: "sub-s4-w1",
      wave: 1,
    }),
    true,
  );
  nativeRt.stop();

  const metrics = nativeRt.getJournalMetrics();
  assert.ok(metrics.recordedSubmittedMarks >= 2);

  const segFiles = listStateStreamFrameSegmentFiles(framesPath);
  assert.ok(segFiles.length >= 1);
  for (const segFile of segFiles) {
    const segRaw = readFileSync(segFile, "utf8");
    assert.ok(!segRaw.includes("TOP_SECRET_WS_KEY"), "wsUrl secret must never appear on disk");
  }

  // Full parse across rotated segments without cap: seq=1 (deduped once with both submissionIds) and seq=4
  const fullParsed = parseRecordedLiveStateStreamFramesFiles(framesPath);
  assert.equal(fullParsed.stats.malformedLines, 0);
  const fullFrames = fullParsed.bundles[0]!.frames;
  assert.equal(fullFrames.filter((f) => f.seq === 1).length, 1, "frame_submitted_mark must not duplicate seq=1");
  const parsedS1 = fullFrames.find((f) => f.seq === 1)!;
  assert.equal(parsedS1.submitted, true);
  assert.deepEqual(parsedS1.submissionIds, ["sub-s1-w1", "sub-s1-w2"]);
  const parsedS4 = fullFrames.find((f) => f.seq === 4)!;
  assert.equal(parsedS4.submitted, true);
  assert.deepEqual(parsedS4.submissionIds, ["sub-s4-w1"]);

  // Finite maxFramesPerBundle=2: submitted seq=1 & seq=4 MUST beat non-submitted seq=2/3!
  const capped2 = parseRecordedLiveStateStreamFramesFiles(framesPath, { maxFramesPerBundle: 2 }).bundles[0]!;
  assert.deepEqual(capped2.frames.map((f) => f.seq), [1, 4]);

  // Verify evalHead pinning via real wireNativeStateStreamCallbacks + Rust NativeStateStreamRuntime
  // when activeRuntime.currentHead() advances mid-settlement!
  const pinDir = mkdtempSync(join(tmpdir(), "c2-evalhead-pin-"));
  t.after(() => rmSync(pinDir, { recursive: true, force: true }));
  const pinFramesPath = join(pinDir, "state-stream-frames.jsonl");
  const pinShadowPath = join(pinDir, "state-stream-shadow.jsonl");
  const headN = makeHeader(TARGET_BLOCK - 1, "11", "00");
  const headN1 = makeHeader(TARGET_BLOCK, "22", "11", headN.timestamp + 12);
  let liveHead = headN;

  const pinNativeRt = createNativeStateStreamRuntime(
    makeC2RuntimeConfig(pinDir, pinFramesPath, DEFAULT_BUILDER_STATE_STREAM_URL),
  );
  const pinExec = new BuilderBundleExecutor({
    bundleMode: "state-stream-atomic",
    builders: resolveStreamBuilderEndpoints(undefined, false),
    dryRun: true,
    allowLiveSubmission: false,
    shadowLogPath: pinShadowPath,
    resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
    getCurrentHead: () => liveHead,
  });
  let settledCount = 0;
  let capturedOnProfit: ((ev: ProfitOrRfqHandoffEvent) => void) | undefined;
  const origSetCallbacks = pinNativeRt.setCallbacks.bind(pinNativeRt);
  pinNativeRt.setCallbacks = (cbs) => {
    capturedOnProfit = cbs.onProfitOrRfqHandoff;
    origSetCallbacks(cbs);
  };

  const botVmCode = loadBotVmRuntimeCode(OWNER);
  const wired = wireNativeStateStreamCallbacks({
    nativeRuntime: pinNativeRt,
    victimRuntime: {
      currentHead: () => liveHead,
      graph: {
        currentSourceBlock: headN.number,
        currentSourceBlockHash: headN.hash,
        currentSourceGeneration: headN.number,
        getEdge: (id: string) => ({
          edgeId: id,
          instanceKey: id,
          resources: [id],
          conflictResources: [id],
          tokenEdge: { leavesStandingPosition: false, slotKind: "swap", protocolAction: "swap" },
        }),
      },
      settlementContext: {
        executorAddress: EXECUTOR,
        ownerAddress: OWNER,
        executorRuntimeCode: botVmCode.code,
        bribeBps: 9_000n,
        minNetProfitWei: 1_000_000_000_000n,
        preferRawEntry: true,
      },
    } as never,
    builderExecutorsByStream: new Map([["bombora", pinExec]]),
    requireTrustedMetadataForWave: false,
    multiCyclePackingEnabled: false,
    minNetProfitWei: 1_000_000_000_000n,
    onWaveSettled: () => {
      settledCount++;
      // Advance runtime head to N+1 immediately once wave settles.
      liveHead = headN1;
    },
  });

  try {
    pinNativeRt.commitBlockState({
      chainId: 1,
      headNumber: headN.number,
      headHash: headN.hash,
      parentHash: headN.parentHash ?? `0x${"00".repeat(32)}`,
      headTimestampSec: headN.timestamp,
      baseFeePerGasWei: headN.baseFeePerGas.toString(),
      nextBaseFeeWei: headN.baseFeePerGas.toString(),
      gasLimit: Number(headN.gasLimit ?? 30_000_000n),
      gasUsed: Number(headN.gasUsed ?? 15_000_000n),
      targetBlock: TARGET_BLOCK,
      graphGeneration: headN.number,
      wethAddress: ADDR.WETH.toLowerCase(),
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executionAdapterTag: "c2-pin",
      propAmmR2Probes: [],
      propAmmPricedEdgesByAddress: {},
      propAmmStateDiffEdgesByAddress: {},
      activeLegVersions: {},
      tokenToWethRatios: {},
      refreshedQuotes: [],
      blockTouchedStateKeys: [],
    });
    const nowPin = Date.now();
    pinNativeRt.notifyStreamConnectivity("bombora", true, "ws_open", nowPin);
    pinNativeRt.ingestFramePayload("bombora", makeWirePayload(1, nowPin), nowPin);
    assert.ok(capturedOnProfit);
    const rawSel = ethers.id("executeRaw()").slice(0, 10);
    capturedOnProfit!({
      streamName: "bombora",
      connectionEpoch: 1,
      snapshotSeq: 1,
      targetBlock: TARGET_BLOCK,
      parentBlock: headN.number,
      headHash: headN.hash,
      graphGeneration: headN.number,
      logicalReplacementUuid: `state-stream:bombora:${TARGET_BLOCK}`,
      hasTrustedMetadata: true,
      feeRecipient: { kind: "default_coinbase" },
      nextBaseFeeWei: headN.baseFeePerGas.toString(),
      ownerEthBalanceWei: (10n * E18).toString(),
      quoteExpiryMs: nowPin + 60_000,
      frameDeadlineMs: nowPin + 60_000,
      receivedAtMs: nowPin,
      evalStartedAtMs: nowPin,
      isHotFrame: true,
      timingsMs: { round2: 0, enumerate: 0, round3a: 1, total: 1 },
      stateDiffDigest: "0x01",
      activeVenueCount: 1,
      slotCount: 1,
      probedEdgesCount: 1,
      overlayCandidatesCount: 1,
      evalMs: 1,
      callbackEmittedAtMs: nowPin,
      warmProfitableCandidates: [
        {
          cycleIndex: 0,
          edgeIds: ["edge:pin"],
          conflictResources: ["edge:pin"],
          profitToken: ADDR.WETH,
          amountInRaw: E18.toString(),
          amountInWeth: E18.toString(),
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
    await pinExec.flushDeliveries();
    assert.equal(settledCount, 1);
  } finally {
    pinNativeRt.stop();
    pinExec.close();
  }

  const pinShadow = parseStateStreamShadowJsonl(
    readFileSync(pinShadowPath, "utf8"),
  ).clues;
  assert.equal(pinShadow.length, 1);
  assert.ok(pinShadow[0]!.submissionId);
  const pinFrames = parseRecordedLiveStateStreamFramesFiles(pinFramesPath);
  assert.equal(pinFrames.bundles.length, 1);
  assert.equal(pinFrames.bundles[0]!.parentBlock, headN.number);
  assert.equal(pinFrames.bundles[0]!.parentBlockHash, headN.hash);
  assert.deepEqual(pinFrames.bundles[0]!.frames[0]!.submissionIds, [pinShadow[0]!.submissionId!]);
});

test("C2.3 | summarizeRunSubmissionAndFrameAccounting & scripts/audit-live-run-accounting.mjs compute exact metrics with zero secret leakage", (t) => {
  const runDir = mkdtempSync(join(tmpdir(), "c2-audit-cli-"));
  t.after(() => rmSync(runDir, { recursive: true, force: true }));

  const head = makeHeader(TARGET_BLOCK - 1, "44", "33");
  const sub1 = "11111111-1111-4111-8111-111111111111";
  const sub2 = "22222222-2222-4222-8222-222222222222";
  const tx1 = ethers.id("signed-tx-1");
  const tx2 = ethers.id("signed-tx-2");

  const shadowLines = [
    JSON.stringify({
      targetBlock: TARGET_BLOCK,
      signalId: ethers.id("sig-1"),
      streamName: "bombora",
      snapshotSeq: 5,
      wave: 1,
      revision: 1,
      mode: "live",
      disposition: "submitted_ack",
      accepted: true,
      submissionId: sub1,
      arbTxHash: tx1,
      replacementUuid: `state-stream:bombora:${TARGET_BLOCK}`,
      wireReplacementUuid: "aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa",
      builderResults: [
        { builder: "bombora", accepted: true, receiptStatus: "rpc_acknowledged", bundleHash: ethers.id("b1") },
        { builder: "titan", accepted: false, receiptStatus: "rpc_rejected", error: "low_bid" },
      ],
      grossProfitWeth: "1000",
      baseGasCostWei: "100",
      coinbaseBidWei: "700",
      netProfitWei: "200",
      gasUsed: "150000",
      edgeIds: ["e1", "e2"],
    }),
    // Dynamic 0x17 reuse of sub1 on snapshotSeq=8!
    JSON.stringify({
      targetBlock: TARGET_BLOCK,
      signalId: ethers.id("sig-2-reused"),
      streamName: "bombora",
      snapshotSeq: 8,
      wave: 1,
      revision: 1,
      mode: "live",
      disposition: "reused_dynamic_in_flight",
      accepted: true,
      submissionId: sub1,
      arbTxHash: tx1,
      replacementUuid: `state-stream:bombora:${TARGET_BLOCK}`,
      wireReplacementUuid: "aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa",
      builderResults: [],
      grossProfitWeth: "900",
      baseGasCostWei: "100",
      coinbaseBidWei: "600",
      netProfitWei: "200",
      gasUsed: "150000",
      edgeIds: ["e1", "e2"],
    }),
    // Second distinct signed submission sub2 on snapshotSeq=13!
    JSON.stringify({
      targetBlock: TARGET_BLOCK,
      signalId: ethers.id("sig-3"),
      streamName: "bombora",
      snapshotSeq: 13,
      wave: 1,
      revision: 2,
      mode: "live",
      disposition: "submitted_ack",
      accepted: true,
      submissionId: sub2,
      arbTxHash: tx2,
      replacementUuid: `state-stream:bombora:${TARGET_BLOCK}`,
      wireReplacementUuid: "aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa",
      builderResults: [
        { builder: "bombora", accepted: true, receiptStatus: "rpc_acknowledged", bundleHash: ethers.id("b2") },
        { builder: "titan", accepted: true, receiptStatus: "rpc_acknowledged", bundleHash: ethers.id("t2") },
      ],
      grossProfitWeth: "2000",
      baseGasCostWei: "100",
      coinbaseBidWei: "1500",
      netProfitWei: "400",
      gasUsed: "150000",
      edgeIds: ["e1", "e2"],
    }),
  ].join("\n");

  const mkFrameLine = (seq: number, submissionId: string) =>
    JSON.stringify({
      type: "frame",
      schema: "state-stream-frames/v1",
      parentBlock: head.number,
      parentBlockHash: head.hash,
      streamName: "bombora",
      submitted: true,
      submissionId,
      frame: {
        streamName: "bombora",
        seq,
        targetBlock: TARGET_BLOCK,
        receivedAtMs: 1_700_000_000_000 + seq * 10,
        earliestExpiresAtMs: 1_700_000_002_000 + seq * 10,
        mergedStateDiff: {},
        submitted: true,
        submissionIds: [submissionId],
      },
    });

  const fullFramesJsonl = [
    mkFrameLine(5, sub1),
    mkFrameLine(8, sub1),
    mkFrameLine(13, sub2),
  ].join("\n");

  // Multi-phase builder_request evidence (started + sending + completed) -> must NOT triple-count!
  const evidenceJsonl = [
    JSON.stringify({ type: "submission_transaction", submission_id: sub1, tx_hash: tx1 }),
    JSON.stringify({ type: "submission_transaction", submission_id: sub2, tx_hash: tx2 }),
    JSON.stringify({
      type: "builder_request",
      request_id: "cancel-req-bombora",
      submission_id: sub2,
      builder: "bombora",
      method: "eth_cancelBundle",
      tx_hash: tx2,
      phase: "started",
    }),
    JSON.stringify({
      type: "builder_request",
      request_id: "cancel-req-bombora",
      submission_id: sub2,
      builder: "bombora",
      method: "eth_cancelBundle",
      tx_hash: tx2,
      phase: "sending",
    }),
    JSON.stringify({
      type: "builder_request",
      request_id: "cancel-req-bombora",
      submission_id: sub2,
      builder: "bombora",
      method: "eth_cancelBundle",
      tx_hash: tx2,
      phase: "completed",
      http_ok: true,
      response_body: '{"jsonrpc":"2.0","id":1,"result":true}',
    }),
    JSON.stringify({
      type: "builder_request",
      request_id: "cancel-req-titan",
      submission_id: sub2,
      builder: "titan",
      method: "eth_cancelBundle",
      tx_hash: tx2,
      phase: "completed",
      http_ok: true,
      response_body: '{"jsonrpc":"2.0","id":1,"result":true}',
    }),
  ].join("\n");

  // 1. 100% matched coverage
  const fullSummary = summarizeRunSubmissionAndFrameAccounting({
    shadowJsonl: shadowLines,
    framesJsonl: fullFramesJsonl,
    builderEvidenceJsonl: evidenceJsonl,
  });
  assert.equal(fullSummary.uniqueSubmissions, 2);
  assert.equal(fullSummary.dynamicReusedWaves, 1);
  assert.equal(fullSummary.cancelledSubmissions, 1);
  assert.equal(fullSummary.submittedStateStreamWaves, 3);
  assert.equal(fullSummary.matchedSubmittedFrames, 3);
  assert.equal(fullSummary.submittedFrameCoveragePct, 100);
  assert.deepEqual(fullSummary.unmatchedSubmissionIds, []);
  assert.deepEqual(fullSummary.perBuilderCounts.bombora, {
    sent: 2,
    accepted: 2,
    rejected: 0,
    cancelled: 1,
    uniqueSubmissions: 2,
  });
  assert.deepEqual(fullSummary.perBuilderCounts.titan, {
    sent: 2,
    accepted: 1,
    rejected: 1,
    cancelled: 1,
    uniqueSubmissions: 2,
  });

  // 2. Partial coverage when frame 13 (sub2) is missing -> reports unmatchedSubmissionIds=[sub2]
  const partialSummary = summarizeRunSubmissionAndFrameAccounting({
    shadowJsonl: shadowLines,
    framesJsonl: [mkFrameLine(5, sub1), mkFrameLine(8, sub1)].join("\n"),
    builderEvidenceJsonl: evidenceJsonl,
  });
  assert.equal(partialSummary.matchedSubmittedFrames, 2);
  assert.equal(partialSummary.submittedFrameCoveragePct, 66.67);
  assert.deepEqual(partialSummary.unmatchedSubmissionIds, [sub2]);

  // 3. CLI subprocess test (`node scripts/audit-live-run-accounting.mjs --run-dir <dir> --json`)
  writeFileSync(join(runDir, "state-stream-shadow.jsonl"), shadowLines + "\n", { mode: 0o600 });
  writeFileSync(join(runDir, "state-stream-frames.jsonl"), fullFramesJsonl + "\n", { mode: 0o600 });
  writeFileSync(join(runDir, "events.jsonl"), evidenceJsonl + "\n", { mode: 0o600 });
  // Place a dummy secret file in runDir to ensure CLI never reads or leaks unrelated files/URLs
  writeFileSync(
    join(runDir, "secret.env"),
    "RPC_URL=https://ultra-secret-node.invalid/v1/SECRET_API_KEY_999\n",
    { mode: 0o600 },
  );

  const cliScript = resolve(import.meta.dirname, "../../../../scripts/audit-live-run-accounting.mjs");
  const cliJson = spawnSync(process.execPath, [cliScript, "--run-dir", runDir, "--json"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(cliJson.status, 0, cliJson.stderr);
  assert.ok(!cliJson.stdout.includes("SECRET_API_KEY_999"));
  assert.ok(!cliJson.stdout.includes("https://"));
  const parsedCli = JSON.parse(cliJson.stdout) as ReturnType<typeof summarizeRunSubmissionAndFrameAccounting>;
  assert.equal(parsedCli.uniqueSubmissions, 2);
  assert.equal(parsedCli.dynamicReusedWaves, 1);
  assert.equal(parsedCli.submittedFrameCoveragePct, 100);

  const cliExplicit = spawnSync(
    process.execPath,
    [
      cliScript,
      "--shadow-log",
      join(runDir, "state-stream-shadow.jsonl"),
      "--frames-log",
      join(runDir, "state-stream-frames.jsonl"),
      "--evidence-log",
      join(runDir, "events.jsonl"),
    ],
    { encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(cliExplicit.status, 0, cliExplicit.stderr);
  assert.ok(cliExplicit.stdout.includes("submittedFrameCoveragePct: 100%"));
});

test("C2.4 | Track A C2 parity: signed ID survives replacement, fan-out, shadow parsing and cancellation + actual trigger keeps submitted 13th frame under 8192B/12-per-block sampler and maxFramesPerBundle=1", async (t) => {
  // Part A: exact replacement + fan-out + shadow parsing + cancellation parity
  {
    const signer = ethers.Wallet.createRandom();
    const permit = makeLivePermit(signer.address, TARGET_BLOCK);
    t.after(permit.restore);
    const events: BuilderEvidence[] = [];
    const sent: { id: string; hash: string; uuid: string }[] = [];
    const cancels: { uuid: string; hash?: string; id?: string }[] = [];
    const file = join(permit.dir, "state-stream-shadow.jsonl");
    const ex = new BuilderBundleExecutor({
      bundleMode: "state-stream-atomic",
      builderNames: "bombora,titan",
      dryRun: false,
      allowLiveSubmission: true,
      signerPrivateKey: signer.privateKey,
      executorAddress: EXECUTOR,
      shadowLogPath: file,
      evidence: (e) => events.push(e),
      getOwnerNonce: async () => 3,
      getOwnerBalanceWei: async () => E18 / 10n,
      provider: {
        getBalance: async () => E18 / 10n,
        getCode: async () => loadBotVmRuntimeCode(signer.address).code,
      },
      enableTitanBundleStatsObservation: false,
      transport: {
        async sendToBuilder(b, payload, _wallet, _s, obs) {
          obs.beforeSend?.();
          obs.onDispatch?.();
          sent.push({
            id: obs.submissionId,
            hash: ethers.keccak256(payload.txs[0]!),
            uuid: payload.replacementUuid!,
          });
          return {
            builder: b.name,
            accepted: true,
            bundleHash: ethers.id(b.name),
            sendStartedAtMs: Date.now(),
          };
        },
        async cancelAtBuilder(_b, uuid, _wallet, obs) {
          cancels.push({ uuid, hash: obs.txHash, id: Reflect.get(obs, "submissionId") });
          return true;
        },
      },
    });
    try {
      for (const seq of [1, 2]) {
        const r = await ex.enqueueStateStreamWave(
          makeWave({
            victimTxHash: ethers.id("signal" + seq),
            coinbaseBidWei: BigInt(seq) * 10n ** 15n,
            executeCalldataHex: "0x061cf194" + String(seq).repeat(64),
          }),
          { streamName: "bombora", connectionEpoch: 1, snapshotSeq: seq },
        );
        assert.ok(r.accepted, r.rejectedReason);
        await ex.flushDeliveries();
      }
      await ex.cancelStateStreamBundle();
      await ex.flushDeliveries();
      const signed = events.filter((e) => e.type === "submission_transaction");
      assert.equal(signed.length, 2);
      assert.equal(new Set(signed.map((e) => e.submission_id)).size, 2);
      assert.equal(sent.length, 4);
      assert.equal(new Set(sent.map((x) => x.uuid)).size, 1);
      const { clues } = parseStateStreamShadowJsonl(readFileSync(file, "utf8"));
      for (const s of signed) {
        assert.deepEqual(
          sent.filter((x) => x.hash === s.tx_hash).map((x) => x.id),
          [s.submission_id, s.submission_id],
        );
      }
      assert.equal(cancels.length, 2);
      for (const c of cancels) {
        assert.deepEqual(
          [c.uuid, c.id, c.hash],
          [sent[0]!.uuid, signed[1]!.submission_id, signed[1]!.tx_hash],
        );
      }
      for (const s of signed) {
        const clue = clues.find((x) => Reflect.get(x, "submissionId") === s.submission_id && x.accepted);
        assert.ok(clue, "signed revision is absent from the decoded evidence");
        assert.equal(Reflect.get(clue, "arbTxHash"), s.tx_hash);
        assert.equal(Reflect.get(clue, "wireReplacementUuid"), sent[0]!.uuid);
        assert.deepEqual(
          Reflect.get(clue, "builderResults")
            .map((r: { builder: string }) => r.builder)
            .sort(),
          ["bombora", "titan"],
        );
      }
    } finally {
      ex.close();
    }
  }

  // Part B: 14-frame native Rust runtime + wireNativeStateStreamCallbacks + submitted seq=13 + maxFramesPerBundle=1
  {
    const dir = mkdtempSync(join(tmpdir(), "ss-submitted-"));
    t.after(() => rmSync(dir, { force: true, recursive: true }));
    const head = makeHeader(TARGET_BLOCK - 1, "aa", "99", Math.floor(Date.now() / 1_000) - 1);
    const shadow = join(dir, "state-stream-shadow.jsonl");
    const framesPath = join(dir, "state-stream-frames.jsonl");
    const nativeRt = createNativeStateStreamRuntime({
      runId: "c2-partb-submitted",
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
      journalBasePath: framesPath,
    });
    const exec = new BuilderBundleExecutor({
      bundleMode: "state-stream-atomic",
      builders: resolveStreamBuilderEndpoints(undefined, false),
      dryRun: true,
      allowLiveSubmission: false,
      shadowLogPath: shadow,
      resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
      getCurrentHead: () => head,
    });
    let capturedOnProfit: ((ev: ProfitOrRfqHandoffEvent) => void) | undefined;
    const origSetCbs = nativeRt.setCallbacks.bind(nativeRt);
    nativeRt.setCallbacks = (cbs) => {
      capturedOnProfit = cbs.onProfitOrRfqHandoff;
      origSetCbs(cbs);
    };
    const wired = wireNativeStateStreamCallbacks({
      nativeRuntime: nativeRt,
      victimRuntime: {
        currentHead: () => head,
        graph: {
          currentSourceBlock: head.number,
          currentSourceBlockHash: head.hash,
          currentSourceGeneration: head.number,
          getEdge: (id: string) => ({
            edgeId: id,
            instanceKey: id,
            resources: [id],
            conflictResources: [id],
            tokenEdge: { leavesStandingPosition: false, slotKind: "swap", protocolAction: "swap" },
          }),
        },
        settlementContext: {
          executorAddress: EXECUTOR,
          ownerAddress: OWNER,
          executorRuntimeCode: loadBotVmRuntimeCode(OWNER).code,
          bribeBps: 9_000n,
          minNetProfitWei: 1_000_000_000_000n,
          preferRawEntry: true,
        },
      } as never,
      builderExecutorsByStream: new Map([["bombora", exec]]),
      requireTrustedMetadataForWave: false,
      multiCyclePackingEnabled: false,
      minNetProfitWei: 1_000_000_000_000n,
    });
    try {
      nativeRt.commitBlockState({
        chainId: 1,
        headNumber: head.number,
        headHash: head.hash,
        parentHash: head.parentHash ?? `0x${"00".repeat(32)}`,
        headTimestampSec: head.timestamp,
        baseFeePerGasWei: head.baseFeePerGas.toString(),
        nextBaseFeeWei: head.baseFeePerGas.toString(),
        gasLimit: Number(head.gasLimit ?? 30_000_000n),
        gasUsed: Number(head.gasUsed ?? 15_000_000n),
        targetBlock: TARGET_BLOCK,
        graphGeneration: head.number,
        wethAddress: ADDR.WETH.toLowerCase(),
        executorAddress: EXECUTOR,
        ownerAddress: OWNER,
        executionAdapterTag: "c2-partb",
        propAmmR2Probes: [],
        propAmmPricedEdgesByAddress: {},
        propAmmStateDiffEdgesByAddress: {},
        activeLegVersions: {},
        tokenToWethRatios: {},
        refreshedQuotes: [],
        blockTouchedStateKeys: [],
      });
      const baseNow = Date.now();
      nativeRt.notifyStreamConnectivity("bombora", true, "ws_open", baseNow);
      for (let seq = 1; seq <= 14; seq++) {
        nativeRt.ingestFramePayload(
          "bombora",
          JSON.stringify({
            venues: [
              {
                maker: "Fermi",
                quoteAddress: POOL_B,
                blockNumber: TARGET_BLOCK,
                slot: Math.floor((head.timestamp + 12 - 1_606_824_023) / 12),
                timestamp: (BigInt(baseNow + seq) * 1_000_000n).toString(),
                pricedAddresses: [POOL_B],
                assetPairs: [{ token_1: ADDR.WETH.toLowerCase(), token_2: TOKEN_MID }],
                pairSequences: [seq],
                stateOverride: { [POOL_A]: { stateDiff: { [word(1n)]: word(BigInt(seq)) } } },
              },
            ],
          }),
          baseNow + seq,
        );
        if (seq === 13) {
          assert.ok(capturedOnProfit);
          const rawSel = ethers.id("executeRaw()").slice(0, 10);
          capturedOnProfit!({
            streamName: "bombora",
            connectionEpoch: 1,
            snapshotSeq: 13,
            targetBlock: TARGET_BLOCK,
            parentBlock: head.number,
            headHash: head.hash,
            graphGeneration: head.number,
            logicalReplacementUuid: `state-stream:bombora:${TARGET_BLOCK}`,
            hasTrustedMetadata: true,
            feeRecipient: { kind: "default_coinbase" },
            nextBaseFeeWei: head.baseFeePerGas.toString(),
            ownerEthBalanceWei: (10n * E18).toString(),
            quoteExpiryMs: baseNow + 60_000,
            frameDeadlineMs: baseNow + 60_000,
            receivedAtMs: baseNow + seq,
            evalStartedAtMs: baseNow + seq,
            isHotFrame: true,
            timingsMs: { round2: 0, enumerate: 0, round3a: 1, total: 1 },
            stateDiffDigest: "0x01",
            activeVenueCount: 1,
            slotCount: 1,
            probedEdgesCount: 1,
            overlayCandidatesCount: 1,
            evalMs: 1,
            callbackEmittedAtMs: baseNow + seq,
            warmProfitableCandidates: [
              {
                cycleIndex: 0,
                edgeIds: ["edge:f13"],
                conflictResources: ["edge:f13"],
                profitToken: ADDR.WETH,
                amountInRaw: E18.toString(),
                amountInWeth: E18.toString(),
                grossProfitWeth: (5n * 10n ** 15n).toString(),
                gasUsed: "100000",
                estNetWei: (4n * 10n ** 15n).toString(),
                standaloneTxGasMeasured: true,
                preProfitTokenBalance: "0",
                executeCalldataHex: buildExecuteCalldata(
                  new RuntimeAmountProgram()
                    .call(
                      POOL_A,
                      ethers.concat(["0x12345678", ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [0n])]),
                      { patches: [{ offset: 4, reg: 0 }] },
                    )
                    .bytes(),
                ),
                pinnedVenueVersions: [],
                sharedStateVersions: [],
              },
            ],
            rfqOrColdRoutes: [],
            frameR2Quotes: [],
            mergedStateDiff: {},
            recordingFacts: {},
          });
        }
      }
      await wired.flushPendingCallbacks();
      await exec.flushDeliveries();
    } finally {
      nativeRt.stop();
      exec.close();
    }
    const dry = parseStateStreamShadowJsonl(readFileSync(shadow, "utf8")).clues;
    assert.ok(dry.some((x) => x.mode === "dry-run"), "frame 13 did not reach the dry-run channel");
    const [bundle] = parseRecordedLiveStateStreamFramesFiles(framesPath, { maxFramesPerBundle: 1 }).bundles;
    assert.equal(bundle?.parentBlockHash, head.hash);
    assert.deepEqual(bundle.frames.map((x) => x.seq), [13], "sampler/cap discarded the submitted frame");
    assert.equal((bundle.frames[0]!.mergedStateDiff as Record<string, Record<string, string>>)?.[POOL_A]?.[word(1n)], word(13n));

    // Offline accounting over the written shadow + frames files
    const triggerAccounting = summarizeRunSubmissionAndFrameAccounting({ runDir: dir });
    assert.equal(triggerAccounting.uniqueSubmissions, 1);
    assert.equal(triggerAccounting.submittedStateStreamWaves, 1);
    assert.equal(triggerAccounting.matchedSubmittedFrames, 1);
    assert.equal(triggerAccounting.submittedFrameCoveragePct, 100);
    assert.deepEqual(triggerAccounting.unmatchedSubmissionIds, []);

    // Verify Astra P0-4 regression: readStateStreamReplayBundlesFromFile defaults to 100 MiB (32 + 64 + 4 MiB)
    assert.equal(DEFAULT_STATE_STREAM_FRAMES_READ_MAX_BYTES, 100 * 1024 * 1024);
    const loadedFromSelector = readStateStreamReplayBundlesFromFile(framesPath);
    assert.equal(loadedFromSelector.truncated, false);
    assert.equal(loadedFromSelector.bundles.length, 1);
  }
});
