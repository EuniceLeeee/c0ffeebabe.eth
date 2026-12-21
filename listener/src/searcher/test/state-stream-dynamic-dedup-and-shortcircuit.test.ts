import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import type { BackrunBlockHeader } from "../backrun/types.js";
import {
  VictimOverlayEvaluator,
  type BackrunEvaluatedWave,
  type BackrunEvaluationOutcome,
  type BackrunEvaluationReport,
} from "../backrun/victim-evaluator.js";
import {
  BuilderBundleExecutor,
  type StateStreamBundleSubmissionRequest,
  type StateStreamWaveDispositionEvent,
} from "../execution/builder-bundle-channel.js";
import { createExecutionCore } from "../execution/execution-core.js";
import type { BuilderStateStreamSnapshot } from "../orderflow/builder-state-stream-source.js";
import type { TokenEdge } from "../planner/token-graph.js";
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_STARTUP_PIPELINE_SETTINGS,
  buildSealedLiveSettings,
} from "../production-startup-package.mjs";
import { createBackrunVictimRuntime } from "../runtime/backrun-victim-runtime.js";
import { computeStateDiffDigest, type SanitizedStateDiffOverrides } from "../simulator/state-diff-override.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";

const E18 = 10n ** 18n;
const EXECUTOR = "0xfF09D458a414F624Ad2B9D6277e8b5f0AcB0d4aB".toLowerCase();
const OWNER = "0x1111111111111111111111111111111111111111";
const POOL_PROPAMM = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
const UNPROBED_CONTRACT = "0x000000000000000000000000000000000000d3ad";
const TOKEN_A = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const MISSING_CREDIT_MARKER = "/nonexistent-p03-p05-credit-marker.json";

const INNER_ROUTE_A = "0x061cf194aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const INNER_ROUTE_B = "0x061cf194bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TARGET_BLOCK = 26_657_100;

function makeLivePermit(walletAddress: string, targetBlock: number): {
  readonly dir: string;
  readonly path: string;
  readonly runId: string;
  readonly restore: () => void;
} {
  const prevPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevId = process.env.SEARCHER_LIVE_SESSION_ID;
  const dir = mkdtempSync(join(process.cwd(), ".p03-dedup-test."));
  const path = join(dir, "permit.json");
  const runId = "p03-dedup-test-run";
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

function makeBundleReq(
  overrides: Partial<StateStreamBundleSubmissionRequest> & {
    readonly signalId: string;
    readonly coinbaseBidWei: bigint;
    readonly wave?: 1 | 2;
  },
): StateStreamBundleSubmissionRequest {
  const baseGas = overrides.expectedBaseGasCostWei ?? 20_000_000_000_000n;
  const net = overrides.expectedNetProfitWei ?? 30_000_000_000_000n;
  const gross = overrides.expectedGrossProfitWeth ?? overrides.coinbaseBidWei + baseGas + net;
  return {
    signedArbRawTx: "0x",
    targetBlock: TARGET_BLOCK,
    replacementUuid: `state-stream:bombora:${TARGET_BLOCK}`,
    streamName: "bombora",
    connectionEpoch: 1,
    expectedGrossProfitWeth: gross,
    expectedBaseGasCostWei: baseGas,
    expectedNetProfitWei: net,
    gasUsed: 200_000n,
    gasLimit: 260_000n,
    maxFeePerGas: 10_000_000_000n,
    edgeIds: ["e1", "e2"],
    amountInWeth: E18,
    evalMs: 8,
    wave: 1,
    ...overrides,
  };
}

function makeWave(
  overrides: Partial<BackrunEvaluatedWave> & {
    readonly victimTxHash: string;
    readonly coinbaseBidWei: bigint;
    readonly sweepMode?: string;
  },
): BackrunEvaluatedWave {
  const gasUsed = overrides.gasUsed ?? 200_000n;
  const nextBaseFeePerGas = overrides.nextBaseFeePerGas ?? 10_000_000_000n;
  const expectedBaseGasCostWei = overrides.expectedBaseGasCostWei ?? gasUsed * nextBaseFeePerGas;
  const expectedNetProfitWei = overrides.expectedNetProfitWei ?? 30_000_000_000_000n;
  const expectedGrossProfitWeth =
    overrides.expectedGrossProfitWeth ?? overrides.coinbaseBidWei + expectedBaseGasCostWei + expectedNetProfitWei;
  return {
    wave: 1,
    targetBlock: TARGET_BLOCK,
    replacementUuid: `state-stream:bombora:${TARGET_BLOCK}`,
    victimSource: "builder-state-stream",
    edgeIds: ["e1", "e2"],
    amountInWeth: E18,
    profitToken: ADDR.WETH,
    bribeMode: "coinbase-transfer",
    executeCalldataHex: INNER_ROUTE_A,
    sweepCalldataHex: INNER_ROUTE_A,
    expectedGrossProfitWeth,
    expectedBaseGasCostWei,
    expectedNetProfitWei,
    gasUsed,
    nextBaseFeePerGas,
    evalMs: 6,
    ...overrides,
  } as BackrunEvaluatedWave;
}

test("P0-3: high-water-mark anti-poisoning in live & dry-run (0x17 Route A 0.0010 -> 0.0003 skips HTTP/nonce/sign & refreshes valuation -> Route B 0.0006 replaces!)", async () => {
  const venueA = "quote:0x000000000000000000000000000000000000aaa1";
  const venueB = "quote:0x000000000000000000000000000000000000bbb2";
  const liveWallet = new ethers.Wallet("0x" + "77".repeat(32));
  const signRaw = async (suffix: string) =>
    liveWallet.signTransaction({
      type: 2,
      chainId: 1,
      to: EXECUTOR,
      value: 0n,
      gasLimit: 260_000n,
      maxFeePerGas: 10_000_000_000n,
      maxPriorityFeePerGas: 0n,
      nonce: 7,
      data: `0x061cf194${suffix}`,
    });
  const rawA1 = await signRaw("11");
  const rawA2 = await signRaw("22");
  const rawB = await signRaw("33");
  const rawC = await signRaw("44");

  const permit = makeLivePermit(liveWallet.address, TARGET_BLOCK);
  try {
    // --- Part 1: Live mode via submitStateStreamBundle (tests both activeStateStreamBundle AND endpointAcceptedByLane refresh) ---
    const sentBundles: Array<{ wireUuid: string; txHash: string }> = [];
    const dispositions: StateStreamWaveDispositionEvent[] = [];
    const liveExec = new BuilderBundleExecutor({
      bundleMode: "state-stream-atomic",
      builderNames: "bombora",
      dryRun: false,
      allowLiveSubmission: true,
      signerPrivateKey: liveWallet.privateKey,
      executorAddress: EXECUTOR,
      creditLiveMarkerPath: MISSING_CREDIT_MARKER,
      stateStreamMinBidStepBps: 500,
      stateStreamMinBidStepWei: 5_000_000_000_000n,
      onWaveDisposition: (ev) => dispositions.push(ev),
      transport: {
        async sendToBuilder(builder, bundle, _w, _s, obs) {
          obs.beforeSend?.();
          obs.onDispatch?.();
          sentBundles.push({ wireUuid: bundle.replacementUuid ?? "", txHash: obs.txHash });
          return { builder: builder.name, accepted: true, bundleHash: "0x" + "ab".repeat(32) };
        },
        async cancelAtBuilder() {
          return true;
        },
      },
    });

    // Frame 1: 0x17 Route A bid=0.0010 ETH -> sent on wire (rev=1)
    const f1 = await liveExec.submitStateStreamBundle(
      makeBundleReq({
        signalId: ethers.id("hwm:seq1"),
        snapshotSeq: 1,
        signedArbRawTx: rawA1,
        coinbaseBidWei: 1_000_000_000_000_000n,
        sweepMode: "v5-dynamic-0x17",
        innerExecuteCalldataHex: INNER_ROUTE_A,
        pinnedVenueDigests: { [venueA]: "digA1" },
        currentVenueDigests: { [venueA]: "digA1", [venueB]: "digB1" },
      }),
    );
    assert.equal(f1.accepted, true);
    assert.equal(f1.revision, 1);
    assert.equal(sentBundles.length, 1);
    assert.equal(liveExec.stats().dynamicReusedCount, 0);

    // Frame 2: 0x17 Route A (IDENTICAL innerExecuteCalldataHex) drops to 0.0003 ETH ->
    // MUST skip HTTP replacement, preserve rev=1, increment dynamicReusedCount, AND refresh active valuation to 0.0003!
    const f2 = await liveExec.submitStateStreamBundle(
      makeBundleReq({
        signalId: ethers.id("hwm:seq2"),
        snapshotSeq: 2,
        signedArbRawTx: rawA2,
        coinbaseBidWei: 300_000_000_000_000n,
        sweepMode: "v5-dynamic-0x17",
        innerExecuteCalldataHex: INNER_ROUTE_A.toUpperCase(), // case-insensitive match
        pinnedVenueDigests: { [venueA]: "digA2" },
        currentVenueDigests: { [venueA]: "digA2", [venueB]: "digB1" },
      }),
    );
    assert.equal(f2.accepted, true);
    assert.equal(f2.queued, false);
    assert.equal(f2.revision, 1, "reuse must NOT bump revision");
    assert.equal(f2.wireReplacementUuid, f1.wireReplacementUuid);
    assert.equal(sentBundles.length, 1, "reuse must NOT send HTTP replacement");
    assert.equal(liveExec.dynamicReusedCount, 1);
    assert.equal(liveExec.stats().dynamicReusedCount, 1);
    assert.equal(liveExec.waveDispositionCounts.get("reused_dynamic_in_flight"), 1);
    assert.equal(dispositions.at(-1)?.disposition, "reused_dynamic_in_flight");

    // Frame 3: Route B (different innerExecuteCalldataHex) arrives at bid=0.0006 ETH!
    // Even with venueA NOT mutated since Frame 2 (still digA2), 0.0006 >= 0.0003 + 5% (0.000315) ->
    // MUST succeed AND deliver on wire (not poisoned by Frame 1's stale 0.0010 in activeStateStreamBundle OR endpointAcceptedByLane)!
    const f3 = await liveExec.submitStateStreamBundle(
      makeBundleReq({
        signalId: ethers.id("hwm:seq3"),
        snapshotSeq: 3,
        signedArbRawTx: rawB,
        coinbaseBidWei: 600_000_000_000_000n,
        sweepMode: "v5-dynamic-0x17",
        innerExecuteCalldataHex: INNER_ROUTE_B,
        pinnedVenueDigests: { [venueB]: "digB2" },
        currentVenueDigests: { [venueA]: "digA2", [venueB]: "digB2" },
      }),
    );
    assert.equal(f3.accepted, true, "Route B (0.0006) MUST replace Route A whose refreshed dynamic valuation is 0.0003");
    assert.equal(f3.revision, 2);
    assert.equal(sentBundles.length, 2, "Route B MUST be delivered on wire");

    // Frame 4: Upward dynamic refresh protection — Route B rises from 0.0006 -> 0.0012 (same innerScript -> reused & refreshed to 0.0012),
    // then weaker Route A at 0.0009 (unrelated venue) MUST be rejected against refreshed 0.0012!
    const f4 = await liveExec.submitStateStreamBundle(
      makeBundleReq({
        signalId: ethers.id("hwm:seq4"),
        snapshotSeq: 4,
        signedArbRawTx: rawC,
        coinbaseBidWei: 1_200_000_000_000_000n,
        sweepMode: "v5-dynamic-0x17",
        innerExecuteCalldataHex: INNER_ROUTE_B,
        pinnedVenueDigests: { [venueB]: "digB3" },
        currentVenueDigests: { [venueA]: "digA2", [venueB]: "digB3" },
      }),
    );
    assert.equal(f4.accepted, true);
    assert.equal(f4.revision, 2);
    assert.equal(sentBundles.length, 2);
    assert.equal(liveExec.stats().dynamicReusedCount, 2);

    const f5 = await liveExec.submitStateStreamBundle(
      makeBundleReq({
        signalId: ethers.id("hwm:seq5"),
        snapshotSeq: 5,
        signedArbRawTx: rawA1,
        coinbaseBidWei: 900_000_000_000_000n,
        sweepMode: "v5-dynamic-0x17",
        innerExecuteCalldataHex: INNER_ROUTE_A,
        pinnedVenueDigests: { [venueA]: "digA3" },
        currentVenueDigests: { [venueA]: "digA3", [venueB]: "digB3" },
      }),
    );
    assert.equal(f5.accepted, false);
    assert.equal(f5.rejectedReason, "state_stream_bid_below_step_threshold");

    // --- Part 2: Confirmed-only reuse via enqueueStateStreamWave + Astra A-P0-2 unconfirmed in-flight regressions ---
    let nonceCalls = 0;
    let balanceCalls = 0;
    let holdFirstSend: (() => void) | undefined;
    let waveSentCount = 0;
    const waveLiveExec = new BuilderBundleExecutor({
      bundleMode: "state-stream-atomic",
      builderNames: "bombora",
      dryRun: false,
      allowLiveSubmission: true,
      signerPrivateKey: liveWallet.privateKey,
      executorAddress: EXECUTOR,
      creditLiveMarkerPath: MISSING_CREDIT_MARKER,
      stateStreamMinBidStepBps: 500,
      stateStreamMinBidStepWei: 5_000_000_000_000n,
      provider: {
        getBalance: async () => 100_000_000_000_000_000n,
        getCode: async () => loadBotVmRuntimeCode(liveWallet.address).code,
      },
      getOwnerNonce: async () => {
        nonceCalls++;
        return 11;
      },
      getOwnerBalanceWei: async () => {
        balanceCalls++;
        return 100_000_000_000_000_000n;
      },
      transport: {
        async sendToBuilder(builder, _bundle, _w, _s, obs) {
          obs.beforeSend?.();
          obs.onDispatch?.();
          waveSentCount++;
          if (waveSentCount === 1) {
            await new Promise<void>((r) => {
              holdFirstSend = r;
            });
          }
          return { builder: builder.name, accepted: true, bundleHash: "0x" + "cd".repeat(32) };
        },
        async cancelAtBuilder() {
          return true;
        },
      },
    });

    const w1 = await waveLiveExec.enqueueStateStreamWave(
      makeWave({
        victimTxHash: ethers.id("race:seq1"),
        coinbaseBidWei: 1_000_000_000_000_000n,
        sweepMode: "v5-dynamic-0x17",
        executeCalldataHex: INNER_ROUTE_A,
      }),
      {
        streamName: "bombora",
        connectionEpoch: 1,
        snapshotSeq: 1,
        pinnedVenueDigests: { [venueA]: "dig1" },
        currentVenueDigests: { [venueA]: "dig1" },
      },
    );
    assert.equal(w1.accepted, true);
    assert.equal(w1.queued, true);
    assert.equal(w1.revision, 1);
    assert.equal(nonceCalls, 1);
    assert.equal(balanceCalls, 1);

    // Wait briefly so HTTP #1 is actively in-flight (unconfirmed)
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(waveSentCount, 1);

    // Astra A-P0-2: While Rev 1 is still unconfirmed `deliveryState === "in-flight"`, Frame 1b MUST NOT
    // prematurely return `reused_dynamic_in_flight` (protects against HTTP 5xx loss, expiring queued
    // `dequeueGuard`s, and `endpointAcceptedByLane` bid-floor traps).
    const wUnconfirmed = await waveLiveExec.enqueueStateStreamWave(
      makeWave({
        victimTxHash: ethers.id("race:seq1b"),
        coinbaseBidWei: 1_100_000_000_000_000n,
        sweepMode: "v5-dynamic-0x17",
        executeCalldataHex: INNER_ROUTE_A,
      }),
      {
        streamName: "bombora",
        connectionEpoch: 1,
        snapshotSeq: 2,
        pinnedVenueDigests: { [venueA]: "dig1b" },
        currentVenueDigests: { [venueA]: "dig1b" },
      },
    );
    assert.equal(wUnconfirmed.accepted, true);
    assert.equal(wUnconfirmed.queued, true, "unconfirmed in-flight rev must NOT short-circuit reuse");
    assert.equal(wUnconfirmed.revision, 2);
    assert.equal(waveLiveExec.stats().dynamicReusedCount, 0);

    // Confirm delivery so `activeStateStreamBundle.deliveryState === "accepted"`!
    holdFirstSend?.();
    await waveLiveExec.flushDeliveries();
    const nonceAfterConfirm = nonceCalls;
    const balanceAfterConfirm = balanceCalls;
    const sentAfterConfirm = waveSentCount;

    // Frame 2 arrives AFTER Rev 2 is confirmed `"accepted"`: identical innerExecuteCalldataHex, bid drops to 0.0003!
    // MUST skip BEFORE getOwnerNonce / getOwnerBalanceWei / signBackrunTarget AND refresh active valuation + endpointAcceptedByLane!
    const w2 = await waveLiveExec.enqueueStateStreamWave(
      makeWave({
        victimTxHash: ethers.id("race:seq2"),
        coinbaseBidWei: 300_000_000_000_000n,
        sweepMode: "v5-dynamic-0x17",
        executeCalldataHex: INNER_ROUTE_A,
      }),
      {
        streamName: "bombora",
        connectionEpoch: 1,
        snapshotSeq: 3,
        pinnedVenueDigests: { [venueA]: "dig2" },
        currentVenueDigests: { [venueA]: "dig2" },
      },
    );
    assert.equal(w2.accepted, true);
    assert.equal(w2.queued, false);
    assert.equal(w2.revision, 2);
    assert.equal(nonceCalls, nonceAfterConfirm, "reused dynamic wave MUST NOT hit RPC getOwnerNonce");
    assert.equal(balanceCalls, balanceAfterConfirm, "reused dynamic wave MUST NOT hit RPC getOwnerBalanceWei");
    assert.equal(waveSentCount, sentAfterConfirm, "reused dynamic wave MUST NOT send HTTP replacement");
    assert.equal(waveLiveExec.stats().dynamicReusedCount, 1);

    // Frame 3 (Route B at 0.0006) MUST replace on wire (proving confirmed dynamic refresh updated both activeStateStreamBundle and endpointAcceptedByLane)!
    const w3 = await waveLiveExec.submitStateStreamWave(
      makeWave({
        victimTxHash: ethers.id("race:seq3"),
        coinbaseBidWei: 600_000_000_000_000n,
        sweepMode: "v5-dynamic-0x17",
        executeCalldataHex: INNER_ROUTE_B,
      }),
      {
        streamName: "bombora",
        connectionEpoch: 1,
        snapshotSeq: 4,
        pinnedVenueDigests: { [venueB]: "digB2" },
        currentVenueDigests: { [venueA]: "dig2", [venueB]: "digB2" },
      },
    );
    assert.equal(w3.accepted, true, "Route B (0.0006) MUST replace after confirmed dynamic refresh");
    assert.equal(w3.revision, 3);
    assert.equal(nonceCalls, nonceAfterConfirm + 1);
    assert.equal(waveSentCount, sentAfterConfirm + 1);

    // --- Part 3: Astra A-P0-2 Path A & Path B regressions (queued lane.pending + expiring dequeueGuard & bid-floor trap) ---
    {
      let releaseRev0b: (() => void) | undefined;
      const deliveredTxHashes: string[] = [];
      let sendIdx = 0;
      const laneExec = new BuilderBundleExecutor({
        bundleMode: "state-stream-atomic",
        builderNames: "bombora",
        dryRun: false,
        allowLiveSubmission: true,
        signerPrivateKey: liveWallet.privateKey,
        executorAddress: EXECUTOR,
        creditLiveMarkerPath: MISSING_CREDIT_MARKER,
        stateStreamMinBidStepBps: 500,
        stateStreamMinBidStepWei: 5_000_000_000_000n,
        transport: {
          async sendToBuilder(builder, _bundle, _w, _s, obs) {
            obs.beforeSend?.();
            obs.onDispatch?.();
            sendIdx++;
            if (sendIdx === 2) {
              await new Promise<void>((r) => {
                releaseRev0b = r;
              });
            }
            deliveredTxHashes.push(obs.txHash);
            return { builder: builder.name, accepted: true, bundleHash: `0x${sendIdx.toString(16).padStart(64, "0")}` };
          },
          async cancelAtBuilder() {
            return true;
          },
        },
      });

      // Rev 0 accepted at 0.008 ETH -> seeds endpointAcceptedByLane = { rev: 0, bid: 0.008 }
      const r0 = await laneExec.submitStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ap02:rev0"),
          snapshotSeq: 1,
          signedArbRawTx: rawA1,
          coinbaseBidWei: 8_000_000_000_000_000n,
          sweepMode: "v5-dynamic-0x17",
          innerExecuteCalldataHex: INNER_ROUTE_B,
          pinnedVenueDigests: { [venueB]: "v0" },
          currentVenueDigests: { [venueA]: "a0", [venueB]: "v0" },
        }),
      );
      assert.equal(r0.accepted, true);

      // Rev 0b (different sweepMode so it genuinely goes on wire & blocks lane.inFlight at 0.009 ETH)
      const r0b = await laneExec.enqueueStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ap02:rev0b"),
          snapshotSeq: 2,
          signedArbRawTx: rawA2,
          coinbaseBidWei: 9_000_000_000_000_000n,
          sweepMode: "v2-native-0x10",
          innerExecuteCalldataHex: INNER_ROUTE_B,
          pinnedVenueDigests: { [venueB]: "v0b" },
          currentVenueDigests: { [venueA]: "a0", [venueB]: "v0b" },
        }),
      );
      assert.equal(r0b.accepted, true);
      await new Promise((r) => setTimeout(r, 15));

      // Snapshot 1 enqueues Rev 1 (0x17 Route A, bid=0.010) into lane.pending with an EXPIRING dequeueGuard!
      let snap1Expired = false;
      const r1 = await laneExec.enqueueStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ap02:snap1"),
          snapshotSeq: 3,
          signedArbRawTx: rawB,
          coinbaseBidWei: 10_000_000_000_000_000n,
          sweepMode: "v5-dynamic-0x17",
          innerExecuteCalldataHex: INNER_ROUTE_A,
          pinnedVenueDigests: { [venueA]: "a1" },
          currentVenueDigests: { [venueA]: "a1", [venueB]: "v0b" },
          dequeueGuard: () => (snap1Expired ? "quote_expired" : null),
        }),
      );
      assert.equal(r1.accepted, true);

      // Snapshot 2 refreshes quote (non-expiring dequeueGuard, same innerScript A, bid=0.011):
      // Because Rev 1 is NOT yet confirmed ("in-flight" in lane.pending), Snapshot 2 MUST coalesce
      // lane.pending with its fresh dequeueGuard instead of short-circuiting via reused_dynamic_in_flight!
      const rawSnap2 = await signRaw("55");
      const r2 = await laneExec.enqueueStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ap02:snap2"),
          snapshotSeq: 4,
          signedArbRawTx: rawSnap2,
          coinbaseBidWei: 11_000_000_000_000_000n,
          sweepMode: "v5-dynamic-0x17",
          innerExecuteCalldataHex: INNER_ROUTE_A,
          pinnedVenueDigests: { [venueA]: "a2" },
          currentVenueDigests: { [venueA]: "a2", [venueB]: "v0b" },
          dequeueGuard: () => null,
        }),
      );
      assert.equal(r2.accepted, true);
      assert.equal(laneExec.stats().dynamicReusedCount, 0, "queued lane.pending rev must NEVER trigger dynamic reuse");

      // Expire Snapshot 1 BEFORE releasing Rev 0b -> Snapshot 2 MUST still be delivered on wire!
      snap1Expired = true;
      releaseRev0b?.();
      await laneExec.flushDeliveries();
      assert.ok(
        deliveredTxHashes.includes(ethers.keccak256(rawSnap2)),
        "Snapshot 2 MUST reach builder even after Snapshot 1's dequeueGuard expires",
      );
    }
  } finally {
    permit.restore();
  }
});

test("P0-3 mandatory replacement counterexamples: different innerScript, higher gasLimit, higher maxFeePerGas, deliveryState=failed, non-0x17 v2-native-0x10, and epoch advance", async () => {
  const venueA = "quote:0x000000000000000000000000000000000000aaa1";
  const liveWallet = new ethers.Wallet("0x" + "88".repeat(32));
  const signRaw = async (suffix: string) =>
    liveWallet.signTransaction({
      type: 2,
      chainId: 1,
      to: EXECUTOR,
      value: 0n,
      gasLimit: 350_000n,
      maxFeePerGas: 20_000_000_000n,
      maxPriorityFeePerGas: 0n,
      nonce: 3,
      data: `0x061cf194${suffix}`,
    });
  const raw1 = await signRaw("a1");
  const raw2 = await signRaw("a2");
  const raw3 = await signRaw("a3");
  const raw4 = await signRaw("a4");

  const permit = makeLivePermit(liveWallet.address, TARGET_BLOCK);
  try {
    // (1) Different innerExecuteCalldataHex -> MUST replace
    {
      let sends = 0;
      const exec = new BuilderBundleExecutor({
        bundleMode: "state-stream-atomic",
        builderNames: "bombora",
        dryRun: false,
        allowLiveSubmission: true,
        signerPrivateKey: liveWallet.privateKey,
        executorAddress: EXECUTOR,
        creditLiveMarkerPath: MISSING_CREDIT_MARKER,
        transport: {
          async sendToBuilder(b, _bundle, _w, _s, obs) {
            obs.beforeSend?.();
            obs.onDispatch?.();
            sends++;
            return { builder: b.name, accepted: true, bundleHash: "0x" + "11".repeat(32) };
          },
        },
      });
      const r1 = await exec.submitStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ce1:1"),
          snapshotSeq: 1,
          signedArbRawTx: raw1,
          coinbaseBidWei: 1_000_000_000_000_000n,
          sweepMode: "v5-dynamic-0x17",
          innerExecuteCalldataHex: INNER_ROUTE_A,
        }),
      );
      const r2 = await exec.submitStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ce1:2"),
          snapshotSeq: 2,
          signedArbRawTx: raw2,
          coinbaseBidWei: 1_200_000_000_000_000n,
          sweepMode: "v5-dynamic-0x17",
          innerExecuteCalldataHex: INNER_ROUTE_B,
        }),
      );
      assert.equal(r1.accepted, true);
      assert.equal(r2.accepted, true);
      assert.equal(r2.revision, 2);
      assert.equal(sends, 2, "different innerExecuteCalldataHex MUST replace on wire");
      assert.equal(exec.stats().dynamicReusedCount, 0);
    }

    // (2) req.gasLimit > prior.gasLimit -> MUST replace even with identical innerScript & equal bid
    {
      let sends = 0;
      const exec = new BuilderBundleExecutor({
        bundleMode: "state-stream-atomic",
        builderNames: "bombora",
        dryRun: false,
        allowLiveSubmission: true,
        signerPrivateKey: liveWallet.privateKey,
        executorAddress: EXECUTOR,
        creditLiveMarkerPath: MISSING_CREDIT_MARKER,
        transport: {
          async sendToBuilder(b, _bundle, _w, _s, obs) {
            obs.beforeSend?.();
            obs.onDispatch?.();
            sends++;
            return { builder: b.name, accepted: true, bundleHash: "0x" + "22".repeat(32) };
          },
        },
      });
      const r1 = await exec.submitStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ce2:1"),
          snapshotSeq: 1,
          signedArbRawTx: raw1,
          coinbaseBidWei: 1_000_000_000_000_000n,
          gasUsed: 200_000n,
          gasLimit: 260_000n,
          sweepMode: "v5-dynamic-0x17",
          innerExecuteCalldataHex: INNER_ROUTE_A,
        }),
      );
      const r2 = await exec.submitStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ce2:2"),
          snapshotSeq: 2,
          signedArbRawTx: raw2,
          coinbaseBidWei: 1_000_000_000_000_000n,
          gasUsed: 250_000n,
          gasLimit: 325_000n, // HIGHER than prior 260_000n!
          sweepMode: "v5-dynamic-0x17",
          innerExecuteCalldataHex: INNER_ROUTE_A,
        }),
      );
      assert.equal(r1.accepted, true);
      assert.equal(r2.accepted, true);
      assert.equal(r2.revision, 2);
      assert.equal(sends, 2, "req.gasLimit > prior.gasLimit MUST replace on wire");
      assert.equal(exec.stats().dynamicReusedCount, 0);
    }

    // (3) req.maxFeePerGas > prior.maxFeePerGas -> MUST replace even with identical innerScript & equal bid
    {
      let sends = 0;
      const exec = new BuilderBundleExecutor({
        bundleMode: "state-stream-atomic",
        builderNames: "bombora",
        dryRun: false,
        allowLiveSubmission: true,
        signerPrivateKey: liveWallet.privateKey,
        executorAddress: EXECUTOR,
        creditLiveMarkerPath: MISSING_CREDIT_MARKER,
        transport: {
          async sendToBuilder(b, _bundle, _w, _s, obs) {
            obs.beforeSend?.();
            obs.onDispatch?.();
            sends++;
            return { builder: b.name, accepted: true, bundleHash: "0x" + "33".repeat(32) };
          },
        },
      });
      const r1 = await exec.submitStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ce3:1"),
          snapshotSeq: 1,
          signedArbRawTx: raw1,
          coinbaseBidWei: 1_000_000_000_000_000n,
          maxFeePerGas: 10_000_000_000n,
          sweepMode: "v5-dynamic-0x17",
          innerExecuteCalldataHex: INNER_ROUTE_A,
        }),
      );
      const r2 = await exec.submitStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ce3:2"),
          snapshotSeq: 2,
          signedArbRawTx: raw2,
          coinbaseBidWei: 1_000_000_000_000_000n,
          maxFeePerGas: 12_000_000_000n, // HIGHER than prior 10 gwei!
          sweepMode: "v5-dynamic-0x17",
          innerExecuteCalldataHex: INNER_ROUTE_A,
        }),
      );
      assert.equal(r1.accepted, true);
      assert.equal(r2.accepted, true);
      assert.equal(r2.revision, 2);
      assert.equal(sends, 2, "req.maxFeePerGas > prior.maxFeePerGas MUST replace on wire");
      assert.equal(exec.stats().dynamicReusedCount, 0);
    }

    // (4) prior.deliveryState === "failed" (all builders rejected Frame 1) -> Frame 2 with identical 0x17 MUST replace!
    {
      let sends = 0;
      const exec = new BuilderBundleExecutor({
        bundleMode: "state-stream-atomic",
        builderNames: "bombora",
        dryRun: false,
        allowLiveSubmission: true,
        signerPrivateKey: liveWallet.privateKey,
        executorAddress: EXECUTOR,
        creditLiveMarkerPath: MISSING_CREDIT_MARKER,
        transport: {
          async sendToBuilder(b, _bundle, _w, _s, obs) {
            obs.beforeSend?.();
            obs.onDispatch?.();
            sends++;
            if (sends === 1) {
              return { builder: b.name, accepted: false, error: "simulated builder rejection" };
            }
            return { builder: b.name, accepted: true, bundleHash: "0x" + "44".repeat(32) };
          },
        },
      });
      const r1 = await exec.submitStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ce4:1"),
          snapshotSeq: 1,
          signedArbRawTx: raw1,
          coinbaseBidWei: 1_000_000_000_000_000n,
          sweepMode: "v5-dynamic-0x17",
          innerExecuteCalldataHex: INNER_ROUTE_A,
        }),
      );
      assert.equal(r1.accepted, false);
      assert.equal(r1.rejectedReason, "all_builders_rejected");
      assert.equal(sends, 1);

      const r2 = await exec.submitStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ce4:2"),
          snapshotSeq: 2,
          signedArbRawTx: raw2,
          coinbaseBidWei: 800_000_000_000_000n,
          sweepMode: "v5-dynamic-0x17",
          innerExecuteCalldataHex: INNER_ROUTE_A,
        }),
      );
      assert.equal(r2.accepted, true, "after deliveryState=failed, identical 0x17 frame MUST resubmit on wire");
      assert.equal(r2.revision, 2);
      assert.equal(sends, 2);
      assert.equal(exec.stats().dynamicReusedCount, 0);
    }

    // (5) Non-0x17 (v2-native-0x10) MUST replace on downward reprice as before (NEVER skipped!)
    {
      let sends = 0;
      const exec = new BuilderBundleExecutor({
        bundleMode: "state-stream-atomic",
        builderNames: "bombora",
        dryRun: false,
        allowLiveSubmission: true,
        signerPrivateKey: liveWallet.privateKey,
        executorAddress: EXECUTOR,
        creditLiveMarkerPath: MISSING_CREDIT_MARKER,
        transport: {
          async sendToBuilder(b, _bundle, _w, _s, obs) {
            obs.beforeSend?.();
            obs.onDispatch?.();
            sends++;
            return { builder: b.name, accepted: true, bundleHash: "0x" + "55".repeat(32) };
          },
        },
      });
      const r1 = await exec.submitStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ce5:1"),
          snapshotSeq: 1,
          signedArbRawTx: raw3,
          coinbaseBidWei: 1_000_000_000_000_000n,
          sweepMode: "v2-native-0x10",
          innerExecuteCalldataHex: INNER_ROUTE_A,
          pinnedVenueDigests: { [venueA]: "dig1" },
          currentVenueDigests: { [venueA]: "dig1" },
        }),
      );
      const r2 = await exec.submitStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ce5:2"),
          snapshotSeq: 2,
          signedArbRawTx: raw4,
          coinbaseBidWei: 700_000_000_000_000n,
          sweepMode: "v2-native-0x10",
          innerExecuteCalldataHex: INNER_ROUTE_A,
          pinnedVenueDigests: { [venueA]: "dig2" },
          currentVenueDigests: { [venueA]: "dig2" },
        }),
      );
      assert.equal(r1.accepted, true);
      assert.equal(r2.accepted, true);
      assert.equal(r2.revision, 2);
      assert.equal(sends, 2, "non-0x17 v2-native-0x10 MUST still replace on downward reprice");
      assert.equal(exec.stats().dynamicReusedCount, 0);
    }

    // (6) Connection epoch advanced -> MUST replace (NOT reuse!)
    {
      let sends = 0;
      const exec = new BuilderBundleExecutor({
        bundleMode: "state-stream-atomic",
        builderNames: "bombora",
        dryRun: false,
        allowLiveSubmission: true,
        signerPrivateKey: liveWallet.privateKey,
        executorAddress: EXECUTOR,
        creditLiveMarkerPath: MISSING_CREDIT_MARKER,
        transport: {
          async sendToBuilder(b, _bundle, _w, _s, obs) {
            obs.beforeSend?.();
            obs.onDispatch?.();
            sends++;
            return { builder: b.name, accepted: true, bundleHash: "0x" + "66".repeat(32) };
          },
        },
      });
      const r1 = await exec.submitStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ce6:1"),
          connectionEpoch: 1,
          snapshotSeq: 1,
          signedArbRawTx: raw1,
          coinbaseBidWei: 1_000_000_000_000_000n,
          sweepMode: "v5-dynamic-0x17",
          innerExecuteCalldataHex: INNER_ROUTE_A,
        }),
      );
      const r2 = await exec.submitStateStreamBundle(
        makeBundleReq({
          signalId: ethers.id("ce6:2"),
          connectionEpoch: 2,
          snapshotSeq: 1,
          signedArbRawTx: raw2,
          coinbaseBidWei: 800_000_000_000_000n,
          sweepMode: "v5-dynamic-0x17",
          innerExecuteCalldataHex: INNER_ROUTE_A,
        }),
      );
      assert.equal(r1.accepted, true);
      assert.equal(r2.accepted, true);
      assert.equal(r2.revision, 2);
      assert.equal(sends, 2, "advanced connectionEpoch MUST replace on wire");
      assert.equal(exec.stats().dynamicReusedCount, 0);
    }
  } finally {
    permit.restore();
  }
});

test("P0-5: strict sound empty-frame short-circuit in evaluateStateStreamSnapshot (identical stateDiffDigest skips evaluator; mutated unprobed slot, non-converged/aborted prior, feeRecipient change, profitable prior, and clearPropAmmOverlay MUST re-evaluate)", async () => {
  const headHash100 = "0x" + "aa".repeat(32);
  const parentHash99 = "0x" + "99".repeat(32);
  const edgeId = "propamm:e1";
  const tokenEdge: TokenEdge = Object.freeze({
    id: edgeId,
    canonicalEdgeId: edgeId as TokenEdge["canonicalEdgeId"],
    instanceKey: `${POOL_PROPAMM}:0x9908fc8b`,
    adapterId: "selector-9908fc8b",
    target: POOL_PROPAMM,
    tokenIn: ADDR.WETH.toLowerCase(),
    tokenOut: TOKEN_A,
    conversion: true,
    leavesStandingPosition: false,
    slotKind: "swap",
    protocolAction: "swap",
  } as unknown as TokenEdge);

  const head100: BlockScanObservedHeader = {
    number: 100,
    hash: headHash100,
    parentHash: parentHash99,
    timestamp: Math.floor(Date.now() / 1_000),
    baseFeePerGas: 10_000_000_000n,
    gasLimit: 30_000_000n,
    gasUsed: 15_000_000n,
    transactionHashes: [],
  };
  const backrunHead100: BackrunBlockHeader = {
    number: head100.number,
    hash: head100.hash,
    parentHash: head100.parentHash,
    timestamp: head100.timestamp,
    baseFeePerGas: head100.baseFeePerGas ?? 0n,
    gasLimit: head100.gasLimit,
    gasUsed: head100.gasUsed,
  };

  const snap100: BlockScanStateSnapshot = {
    sourceBlock: 100,
    sourceBlockHash: headHash100,
    generation: 1,
    graph: {
      id: "test-graph:100",
      edges: [tokenEdge],
    },
    effectiveMids: {
      complete: true,
      source: { number: 100, hash: headHash100, generation: 1 },
      rows: new Map([
        [
          edgeId,
          {
            edgeId,
            amountIn: E18,
            amountOut: 2_000n * 10n ** 6n,
            sourceBlock: 100,
            sourceBlockHash: headHash100,
          },
        ],
      ]),
    },
  } as unknown as BlockScanStateSnapshot;

  const passiveResolver = Object.assign(() => [], {
    passiveStateKeys: (addrs: readonly string[]) =>
      addrs.some((a) => a.toLowerCase() === POOL_PROPAMM) ? [edgeId] : [],
  });

  const scheduler = new RethTransportScheduler({ capacity: 4, producerReserved: 1 });
  const mockRuntime = {
    sqlProducer: { trials: { ids: new Set<string>() }, flashTokens: [] as string[] },
    rethTransportScheduler: scheduler,
    enumerationMaxHops: 4,
    executionCore: createExecutionCore({
      dryRun: true,
      env: {},
      rpcUrl: "http://127.0.0.1:1",
      executor: EXECUTOR,
      owner: OWNER,
      executorCode: "0x",
      override: loadBotVmRuntimeCode(OWNER),
    }),
    latestPricingSnapshot: () => snap100,
    onPricingPublished: () => () => {},
    headerFor: (h: string) => (h.toLowerCase() === headHash100 ? head100 : undefined),
    strictRuntimeRoot: () => ({ resolveBlockTouchedStateKeys: passiveResolver }),
    openExecutionLegSession: () => ({
      source: { number: 100, hash: headHash100, generation: 1 },
      executor: EXECUTOR,
      prepareEdges: async () => {},
      isPrepared: () => true,
      preparedCount: () => 1,
      preparedEdgeIds: () => [edgeId],
      sessionFor: () => undefined,
      close: async () => {},
    }),
    strictSessionFor: async () => ({
      fundingChoices: () => [],
      fundingLiquidityView: () => ({ borrowable: () => 0n, source: () => null }),
    }),
  } as unknown as Parameters<typeof createBackrunVictimRuntime>[0]["runtime"];
  const mockProvider = { getCode: async () => "0x" } as unknown as ethers.JsonRpcProvider;

  const makeSnapshot = (opts: {
    readonly seq: number;
    readonly slotVal?: string;
    readonly extraUnprobedSlotVal?: string;
    readonly venueDigest?: string;
    readonly feeRecipient?: string;
    readonly expiresAtMs?: number;
  }): BuilderStateStreamSnapshot => {
    const slotKey = "0x" + "01".repeat(32);
    const extraSlotKey = "0x" + "02".repeat(32);
    const mergedStateDiff: SanitizedStateDiffOverrides = {
      [POOL_PROPAMM]: {
        [slotKey]: opts.slotVal ?? "0x" + "11".repeat(32),
      },
      ...(opts.extraUnprobedSlotVal !== undefined
        ? {
            [UNPROBED_CONTRACT]: {
              [extraSlotKey]: opts.extraUnprobedSlotVal,
            },
          }
        : {}),
    };
    const stateDiffDigest = computeStateDiffDigest(mergedStateDiff);
    const expiresAtMs = opts.expiresAtMs ?? Date.now() + 5_000;
    const venueDigest = opts.venueDigest ?? "vdig-1";
    return {
      streamName: "bombora",
      wsUrl: "wss://mock.bombora",
      connectionEpoch: 1,
      seq: opts.seq,
      targetBlock: 101,
      targetSlot: 1001,
      ...(opts.feeRecipient ? { feeRecipient: opts.feeRecipient } : {}),
      hasTrustedMetadata: true,
      receivedAtMs: Date.now(),
      earliestExpiresAtMs: expiresAtMs,
      activeVenueCount: 1,
      venues: [
        {
          venueKey: `quote:${POOL_PROPAMM}`,
          quoteAddress: POOL_PROPAMM,
          maker: "0x0000000000000000000000000000000000000001",
          pricedAddresses: [POOL_PROPAMM],
          stateDiffAddresses: [POOL_PROPAMM],
          stateDiff: { [POOL_PROPAMM]: mergedStateDiff[POOL_PROPAMM]! },
          inputDigest: venueDigest,
          updatedAtMs: Date.now(),
          expiresAtMs,
        },
      ],
      pricedAddresses: [POOL_PROPAMM],
      stateDiffAddresses: [POOL_PROPAMM],
      withdrawnAddresses: [],
      conflictingAddresses: [],
      mergedStateDiff,
      stateDiffDigest,
      slotCount: Object.keys(mergedStateDiff).length,
      venueInputDigests: { [`quote:${POOL_PROPAMM}`]: venueDigest },
    };
  };

  let evalCalls = 0;
  let nextOutcome: BackrunEvaluationOutcome | "budget_exhausted" = "no_overlay_cycles";
  let emitWinningWave = false;
  let abortControllerToAbortMidEval: AbortController | null = null;

  const origEvaluateStateOverride = VictimOverlayEvaluator.prototype.evaluateStateOverride;
  VictimOverlayEvaluator.prototype.evaluateStateOverride = async function stubEvaluateStateOverride(
    input,
  ): Promise<BackrunEvaluationReport> {
    evalCalls++;
    if (input.pricedEdgeIds.length > 0) {
      input.onRound2Measured?.({
        quotes: input.pricedEdgeIds.map((id) => ({
          edgeId: id,
          amountIn: E18,
          amountOut: 2_010n * 10n ** 6n,
        })),
        attemptedEdgeIds: [...input.pricedEdgeIds],
        failedEdgeIds: [],
        deferredEdgeIds: [],
        cappedEdgeIds: [],
        round2Ms: 1,
      });
    } else {
      input.onRound2Measured?.({
        quotes: [],
        attemptedEdgeIds: [],
        failedEdgeIds: [],
        deferredEdgeIds: [],
        cappedEdgeIds: [],
        round2Ms: 0,
      });
    }
    if (abortControllerToAbortMidEval) {
      const ctrl = abortControllerToAbortMidEval;
      abortControllerToAbortMidEval = null;
      ctrl.abort(new Error("mid-eval abort"));
    }
    if (emitWinningWave) {
      emitWinningWave = false;
      const wave = makeWave({
        victimTxHash: ethers.id(`win:${input.snapshotSeq}`),
        coinbaseBidWei: 500_000_000_000_000n,
      });
      await input.onWaveReady?.(wave);
      return {
        victimTxHash: wave.victimTxHash,
        outcome: "profitable_opportunity",
        targetBlock: input.head.number + 1,
        winningWave: wave,
        timingsMs: { total: 2, round1: 0, round2: 1, enumerate: 1, round3a: 0 },
      };
    }
    return {
      victimTxHash: ethers.id(`ss:${input.snapshotSeq}`),
      outcome: nextOutcome as BackrunEvaluationOutcome,
      targetBlock: input.head.number + 1,
      timingsMs: { total: 3, round1: 0, round2: 1, enumerate: 1, round3a: 1 },
    };
  };

  let victimRuntime: Awaited<ReturnType<typeof createBackrunVictimRuntime>> | undefined;
  try {
    victimRuntime = await createBackrunVictimRuntime({
      runtime: mockRuntime,
      provider: mockProvider,
      rpcUrl: "http://127.0.0.1:1",
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      dryRun: true,
      stateStreamR2LocalMode: "off",
      log: () => {},
    });
    await victimRuntime.ready();
    await victimRuntime.settled();

    const feeA = "0x85c2e985a4fb5c3ff25ee27ee424abd851e4cb33";
    const feeB = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";

    // 1. Frame 1: cold dirty edge -> runs evaluator (evalCalls = 1) and converges cleanly with "no_overlay_cycles"
    nextOutcome = "no_overlay_cycles";
    const r1 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnapshot({ seq: 1, feeRecipient: feeA, extraUnprobedSlotVal: "0x" + "aa".repeat(32) }),
      head: backrunHead100,
    });
    assert.equal(evalCalls, 1);
    assert.equal(r1.outcome, "no_overlay_cycles");
    assert.equal(r1.shortCircuitedEmptyFrame, undefined);

    // 2. Frame 2: identical stateDiffDigest + converged previous frame + dirty=0 -> SHORT-CIRCUITS! (evalCalls stays 1)
    const renewedExpiry = Date.now() + 9_999;
    const r2 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnapshot({
        seq: 2,
        feeRecipient: feeA,
        extraUnprobedSlotVal: "0x" + "aa".repeat(32),
        expiresAtMs: renewedExpiry,
      }),
      head: backrunHead100,
    });
    assert.equal(evalCalls, 1, "identical converged empty frame MUST short-circuit without calling evaluator");
    assert.equal(r2.shortCircuitedEmptyFrame, true);
    assert.equal(r2.outcome, "no_overlay_cycles");
    assert.equal(r2.timingsMs.round2, 0);
    assert.equal(r2.timingsMs.enumerate, 0);
    assert.equal(r2.timingsMs.round3a, 0);
    const freshOv = victimRuntime.getFreshBlockPropAmmOverlay(backrunHead100, { streamName: "bombora" });
    assert.equal(freshOv?.snapshotSeq, 2, "short-circuit must still commit no-op measurement renewing overlay seq");
    assert.equal(freshOv?.earliestExpiresAtMs, renewedExpiry);

    // 3. Frame 3: UNPROBED storage slot in mergedStateDiff changes (dirtyPriced=0, dirtyDiff=0, SAME venueDigest!) ->
    //    stateDiffDigest DIFFERS -> MUST re-evaluate! (evalCalls becomes 2)
    nextOutcome = "no_profitable_amount";
    const r3 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnapshot({
        seq: 3,
        feeRecipient: feeA,
        extraUnprobedSlotVal: "0x" + "bb".repeat(32), // changed unprobed slot!
      }),
      head: backrunHead100,
    });
    assert.equal(evalCalls, 2, "changed mergedStateDiff slot MUST re-evaluate even when dirty=0");
    assert.equal(r3.shortCircuitedEmptyFrame, undefined);
    assert.equal(r3.outcome, "no_profitable_amount");

    // 4. Frame 4: identical to Frame 3 -> short-circuits with "no_profitable_amount" (evalCalls stays 2)
    const r4 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnapshot({
        seq: 4,
        feeRecipient: feeA,
        extraUnprobedSlotVal: "0x" + "bb".repeat(32),
      }),
      head: backrunHead100,
    });
    assert.equal(evalCalls, 2);
    assert.equal(r4.shortCircuitedEmptyFrame, true);
    assert.equal(r4.outcome, "no_profitable_amount");

    // 5. Frame 5: changed feeRecipient -> MUST re-evaluate! (evalCalls becomes 3)
    nextOutcome = "net_profit_below_threshold";
    const r5 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnapshot({
        seq: 5,
        feeRecipient: feeB,
        extraUnprobedSlotVal: "0x" + "bb".repeat(32),
      }),
      head: backrunHead100,
    });
    assert.equal(evalCalls, 3, "changed feeRecipient MUST re-evaluate");
    assert.equal(r5.shortCircuitedEmptyFrame, undefined);

    // 6. Frame 6: previous frame returns "deadline_or_aborted" / "budget_exhausted" -> MUST NOT short-circuit next identical frame!
    nextOutcome = "deadline_or_aborted";
    const r6 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnapshot({
        seq: 6,
        feeRecipient: feeB,
        extraUnprobedSlotVal: "0x" + "cc".repeat(32),
      }),
      head: backrunHead100,
    });
    assert.equal(evalCalls, 4);
    assert.equal(r6.outcome, "deadline_or_aborted");

    nextOutcome = "budget_exhausted";
    const r7 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnapshot({
        seq: 7,
        feeRecipient: feeB,
        extraUnprobedSlotVal: "0x" + "cc".repeat(32),
      }),
      head: backrunHead100,
    });
    assert.equal(evalCalls, 5, "prior deadline_or_aborted MUST NOT short-circuit next frame");
    assert.equal(r7.shortCircuitedEmptyFrame, undefined);

    // 7. Frame 8 after budget_exhausted, AND mid-eval abort -> MUST NOT short-circuit!
    const abortCtrl = new AbortController();
    abortControllerToAbortMidEval = abortCtrl;
    nextOutcome = "no_overlay_cycles";
    const r8 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnapshot({
        seq: 8,
        feeRecipient: feeB,
        extraUnprobedSlotVal: "0x" + "cc".repeat(32),
      }),
      head: backrunHead100,
      signal: abortCtrl.signal,
    });
    assert.equal(evalCalls, 6, "prior budget_exhausted MUST NOT short-circuit next frame");
    assert.equal(r8.shortCircuitedEmptyFrame, undefined);

    // Frame 9: Frame 8 aborted mid-eval -> MUST NOT short-circuit!
    nextOutcome = "no_overlay_cycles";
    const r9 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnapshot({
        seq: 9,
        feeRecipient: feeB,
        extraUnprobedSlotVal: "0x" + "cc".repeat(32),
      }),
      head: backrunHead100,
    });
    assert.equal(evalCalls, 7, "aborted prior evaluation MUST NOT short-circuit next frame");
    assert.equal(r9.shortCircuitedEmptyFrame, undefined);

    // 8. Frame 10: Frame 9 converged cleanly -> short-circuits! Then clearPropAmmOverlay -> MUST re-evaluate!
    const r10 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnapshot({
        seq: 10,
        feeRecipient: feeB,
        extraUnprobedSlotVal: "0x" + "cc".repeat(32),
      }),
      head: backrunHead100,
    });
    assert.equal(evalCalls, 7);
    assert.equal(r10.shortCircuitedEmptyFrame, true);

    victimRuntime.clearPropAmmOverlay("bombora");
    emitWinningWave = true;
    const r11 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnapshot({
        seq: 11,
        feeRecipient: feeB,
        extraUnprobedSlotVal: "0x" + "cc".repeat(32),
      }),
      head: backrunHead100,
    });
    assert.equal(evalCalls, 8, "clearPropAmmOverlay MUST invalidate converged short-circuit state");
    assert.equal(r11.outcome, "profitable_opportunity");

    // 9. Frame 12: prior frame emitted a profitable_opportunity wave -> MUST NOT short-circuit!
    nextOutcome = "no_overlay_cycles";
    const r12 = await victimRuntime.evaluateStateStreamSnapshot({
      snapshot: makeSnapshot({
        seq: 12,
        feeRecipient: feeB,
        extraUnprobedSlotVal: "0x" + "cc".repeat(32),
      }),
      head: backrunHead100,
    });
    assert.equal(evalCalls, 9, "prior profitable_opportunity wave MUST NOT short-circuit next frame");
    assert.equal(r12.shortCircuitedEmptyFrame, undefined);
  } finally {
    VictimOverlayEvaluator.prototype.evaluateStateOverride = origEvaluateStateOverride;
    await victimRuntime?.shutdown();
  }
});

test("Production startup package defaults SEARCHER_STATE_STREAM_R2_LOCAL='on' while keeping BotVM v4 coordinates pinned", () => {
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STATE_STREAM_R2_LOCAL, "on");
  assert.equal(buildSealedLiveSettings().SEARCHER_STATE_STREAM_R2_LOCAL, "on");
  assert.equal(
    buildSealedLiveSettings({ SEARCHER_STATE_STREAM_R2_LOCAL: "off" }).SEARCHER_STATE_STREAM_R2_LOCAL,
    "off",
  );
  assert.equal(PRODUCTION_BOTVM_ADDRESS, "0x23EcDaAF655Ac720220B470aDD210138c6Fa45b9");
});
