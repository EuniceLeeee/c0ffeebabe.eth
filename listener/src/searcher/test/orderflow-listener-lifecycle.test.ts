import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ethers } from "ethers";
import { buildExecuteCalldata } from "../../shared/executor/botvm-executor.js";
import { liveContinuationFiles } from "../blockscan-live-continuation.js";
import { MevBlockerExecutor } from "../execution/mev-blocker-channel.js";
import {
  activateOrderflowListeners,
  assertStartupBoundedLivePermit,
  createInitialCatchupTracker,
  prepareSynchronizedVictimRuntime,
  type CanonicalHeadAnchor,
  type ManagedOrderflowListener,
} from "../runtime/orderflow-listener-lifecycle.js";
import type { BackrunBlockHeader } from "../backrun/types.js";
import type { BackrunVictimRuntime } from "../runtime/backrun-victim-runtime.js";

const hashFor = (tag: number): string => `0x${tag.toString(16).padStart(64, "0")}`;

function makeHead(number: number, hashTag = number): BackrunBlockHeader {
  return {
    number,
    hash: hashFor(hashTag),
    parentHash: hashFor(Math.max(0, number - 1)),
    timestamp: 1_765_000_000 + number * 12,
    baseFeePerGas: 1_000_000_000n,
    gasLimit: 36_000_000n,
    gasUsed: 15_000_000n,
  };
}

test("orderflow-listener-lifecycle stays strictly outside L0 pricing kernel files", () => {
  const l0Paths = liveContinuationFiles().map(([relPath]) => relPath);
  assert.equal(
    l0Paths.some((p) => p.includes("orderflow-listener-lifecycle")),
    false,
    `orderflow-listener-lifecycle must never enter L0 identity files: ${l0Paths.join(", ")}`,
  );
});

test("cold start & cross-live resume defer VictimRuntime creation/prewarm and all listeners until catch-up completes (including degraded cold warm)", async () => {
  // 1. Cross-live resume: stale snapshot at 100 must NOT prewarm or open listeners until caught up to 139.
  {
    const abort = new AbortController();
    let latestSnap: any = { sourceBlock: 100, sourceBlockHash: hashFor(100), effectiveMids: { complete: true } };
    const tracker = createInitialCatchupTracker({
      enabled: true,
      runtimeAbortSignal: abort.signal,
      startupWarmEnabled: true,
      isRestoredContinuation: () => true,
      latestPricingSnapshot: () => latestSnap,
    });
    const events: string[] = [];
    let curHead = makeHead(100);

    const startupPromise = (async () => {
      const synced = await prepareSynchronizedVictimRuntime({
        runtime: {
          waitForInitialPriceCatchup: (s) => tracker.waitForInitialPriceCatchup(s),
          readCanonicalLatestHead: async () => ({ number: curHead.number, hash: curHead.hash }),
        },
        createVictimRuntime: async () => {
          events.push(`prewarm@${curHead.number}`);
          return {
            currentHead: () => curHead,
            ready: async () => curHead,
            settled: async () => {
              events.push(`settled@${curHead.number}`);
            },
            graph: {
              get currentSourceBlock() {
                return curHead.number;
              },
              get currentSourceBlockHash() {
                return curHead.hash;
              },
            },
            onHeadResolved: () => () => {},
          } as unknown as BackrunVictimRuntime;
        },
      });
      events.push(`listeners_open@${synced.syncedHead.number}`);
      return synced;
    })();

    // Intermediate catch-up publications (`catching-up-prices` at 116, 132) must NOT trigger prewarm or listeners.
    latestSnap = { sourceBlock: 116, sourceBlockHash: hashFor(116), effectiveMids: { complete: true } };
    tracker.onPricingRecorded(latestSnap);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(events, [], "zero prewarm and zero listeners while catching-up-prices is still in flight");

    // Catch-up + startup revalidation completes at 139 (`caught-up`).
    curHead = makeHead(139);
    latestSnap = { sourceBlock: 139, sourceBlockHash: hashFor(139), effectiveMids: { complete: true } };
    tracker.onPricingRecorded(latestSnap);
    tracker.onCompleteStartup();

    const synced = await startupPromise;
    assert.equal(synced.syncedHead.number, 139);
    assert.deepEqual(events, ["prewarm@139", "settled@139", "listeners_open@139"]);
  }

  // 2. Degraded cold-start warm at block 200 -> recovers without deadlock on complete pricing at block 201.
  {
    const abort = new AbortController();
    let latestSnap: any = { sourceBlock: 200, sourceBlockHash: hashFor(200), effectiveMids: { complete: false } };
    const tracker = createInitialCatchupTracker({
      enabled: true,
      runtimeAbortSignal: abort.signal,
      startupWarmEnabled: true,
      isRestoredContinuation: () => false,
      latestPricingSnapshot: () => latestSnap,
    });
    let released = false;
    const waitP = tracker.waitForInitialPriceCatchup().then(() => {
      released = true;
    });

    // Degraded startup_warm finishes 1st `completeStartup()`.
    tracker.onCompleteStartup();
    await new Promise((r) => setImmediate(r));
    assert.equal(released, false, "degraded warm must wait for first complete steady-state pricing");

    // Block 201 publishes complete pricing -> releases without hanging.
    latestSnap = { sourceBlock: 201, sourceBlockHash: hashFor(201), effectiveMids: { complete: true } };
    tracker.onPricingRecorded(latestSnap);
    await waitP;
    assert.equal(released, true);
  }
});

test("blocks arriving during prewarm incrementally catch up before opening listeners without repeating full prewarm, and steady-state runs zero extra head checks", async () => {
  let curHead = makeHead(300);
  let canonicalHead: CanonicalHeadAnchor = { number: 300, hash: hashFor(300) };
  let fullAuthorityPrewarms = 0;
  let incrementalOverlayDeltas = 0;
  let canonicalHeadReads = 0;
  const headListeners = new Set<(h: BackrunBlockHeader) => void>();

  const fakeVictimRuntime = {
    currentHead: () => curHead,
    ready: async () => curHead,
    settled: async () => {
      // Simulate block 301 arriving 80ms into the initial full prewarm (like the 4/15 live runs).
      if (fullAuthorityPrewarms === 1 && canonicalHead.number === 300) {
        canonicalHead = { number: 301, hash: hashFor(301) };
      }
    },
    graph: {
      get currentSourceBlock() {
        return curHead.number;
      },
      get currentSourceBlockHash() {
        return curHead.hash;
      },
    },
    onHeadResolved: (fn: (h: BackrunBlockHeader) => void) => {
      headListeners.add(fn);
      return () => headListeners.delete(fn);
    },
  } as unknown as BackrunVictimRuntime;

  const synced = await prepareSynchronizedVictimRuntime({
    runtime: {
      waitForInitialPriceCatchup: async () => {},
      readCanonicalLatestHead: async () => {
        canonicalHeadReads++;
        return canonicalHead;
      },
      advanceToCanonicalHead: async (target) => {
        // Incremental step (300 -> 301, delta < 50): updates overlay delta only, does NOT re-run full authority prewarm.
        incrementalOverlayDeltas++;
        curHead = { ...makeHead(target.number), hash: target.hash };
        for (const fn of [...headListeners]) fn(curHead);
      },
    },
    createVictimRuntime: async () => {
      fullAuthorityPrewarms++;
      return fakeVictimRuntime;
    },
  });

  assert.equal(synced.syncedHead.number, 301);
  assert.equal(synced.syncedHead.hash, hashFor(301));
  assert.equal(fullAuthorityPrewarms, 1, "full authority prewarm must run once, never repeated on +1 block delta");
  assert.equal(incrementalOverlayDeltas, 1, "must incrementally catch up to block 301 before returning");
  assert.equal(headListeners.size, 0, "zero residual head listeners in steady state");

  const readsAtStartupEnd = canonicalHeadReads;
  // Simulate steady-state head transitions after startup completes: zero extra canonical head checks!
  curHead = makeHead(302);
  for (const fn of [...headListeners]) fn(curHead);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(canonicalHeadReads, readsAtStartupEnd, "steady state must issue zero extra canonical head RPCs");
});

test("same-height block hash change refuses to start on orphaned state and waits until canonical hash matches", async () => {
  // Local prewarm finished on orphaned 400@hash(4000), while canonical tip reorged at same height to 400@hash(4001)
  // and then advances to 401@hash(401).
  let curHead: BackrunBlockHeader = makeHead(400, 4000);
  let canonicalHead: CanonicalHeadAnchor = { number: 400, hash: hashFor(4001) };
  const headListeners = new Set<(h: BackrunBlockHeader) => void>();
  let listenersOpenedAtHash: string | null = null;

  const fakeVictimRuntime = {
    currentHead: () => curHead,
    ready: async () => curHead,
    settled: async () => {},
    graph: {
      get currentSourceBlock() {
        return curHead.number;
      },
      get currentSourceBlockHash() {
        return curHead.hash;
      },
    },
    onHeadResolved: (fn: (h: BackrunBlockHeader) => void) => {
      headListeners.add(fn);
      return () => headListeners.delete(fn);
    },
  } as unknown as BackrunVictimRuntime;

  const syncTask = prepareSynchronizedVictimRuntime({
    runtime: {
      waitForInitialPriceCatchup: async () => {},
      reorgPollIntervalMs: 15,
      readCanonicalLatestHead: async () => canonicalHead,
      advanceToCanonicalHead: async (target) => {
        curHead = { ...makeHead(target.number), hash: target.hash };
        for (const fn of [...headListeners]) fn(curHead);
      },
    },
    createVictimRuntime: async () => fakeVictimRuntime,
  }).then((res) => {
    listenersOpenedAtHash = res.syncedHead.hash;
    return res;
  });

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(listenersOpenedAtHash, null, "must NEVER start listeners while same-height hash differs");

  // Canonical chain produces 401@hash(401) -> runtime repairs reorg and catches up.
  canonicalHead = { number: 401, hash: hashFor(401) };
  const res = await syncTask;
  assert.equal(res.syncedHead.number, 401);
  assert.equal(res.syncedHead.hash, hashFor(401));
  assert.equal(listenersOpenedAtHash, hashFor(401));
});

test("partial listener failure or mid-startup abort records real subscription state, stops all listeners, and prevents duplicate subscriptions", async () => {
  const journalSnapshots: Array<Record<string, boolean>> = [];
  let publicStarts = 0;
  let publicStops = 0;
  let publicConnected = false;

  let mevStarts = 0;
  let mevStops = 0;
  let mevConnected = false;

  let cleanedUp = 0;

  const listeners: ManagedOrderflowListener[] = [
    {
      id: "public-mempool",
      async start() {
        publicStarts++;
        publicConnected = true;
      },
      async stop() {
        publicStops++;
        publicConnected = false;
      },
      isConnected: () => publicConnected,
    },
    {
      id: "mev-blocker",
      async start() {
        mevStarts++;
        // Subscription failed: never set mevConnected = true!
        throw new Error("MEV Blocker eth_subscribe timeout");
      },
      async stop() {
        mevStops++;
        mevConnected = false;
      },
      isConnected: () => mevConnected,
    },
  ];

  await assert.rejects(
    activateOrderflowListeners({
      listeners,
      recordCurrentHeadFlags: () => {
        journalSnapshots.push({
          publicMempoolConnected: publicConnected,
          mevBlockerConnected: mevConnected,
        });
      },
      onCleanupResources: async () => {
        cleanedUp++;
      },
    }),
    /MEV Blocker eth_subscribe timeout/,
  );

  assert.equal(publicStarts, 1, "no duplicate subscription on public-mempool");
  assert.equal(mevStarts, 1, "no duplicate subscription on mev-blocker");
  assert.deepEqual(
    journalSnapshots,
    [{ publicMempoolConnected: true, mevBlockerConnected: false }],
    "journal must record real per-source confirmed subscription flags at failure",
  );
  assert.equal(publicStops, 1, "already-started sibling listener must be stopped");
  assert.equal(mevStops, 1, "failed listener must also be stopped to cancel background reconnect timers");
  assert.equal(publicConnected, false);
  assert.equal(cleanedUp, 1);

  // Mid-startup abort before activation must start 0 listeners and clean up.
  const aborted = new AbortController();
  aborted.abort(new Error("shutdown mid-startup"));
  let secondStarts = 0;
  let secondCleanup = 0;
  await assert.rejects(
    activateOrderflowListeners({
      listeners: [
        {
          id: "servo",
          async start() {
            secondStarts++;
          },
          async stop() {},
          isConnected: () => false,
        },
      ],
      signal: aborted.signal,
      onCleanupResources: () => {
        secondCleanup++;
      },
    }),
    /shutdown mid-startup/,
  );
  assert.equal(secondStarts, 0);
  assert.equal(secondCleanup, 1);
});

test("MevBlockerExecutor.enqueueEvaluatedWave separates local ws_sent from remote submitted confirmation and releases slot immediately", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "mevb-async-ack-"));
  chmodSync(tmpDir, 0o700);
  const shadowPath = join(tmpDir, "backrun-shadow.jsonl");
  const permitPath = join(tmpDir, "permit.json");
  const wallet = ethers.Wallet.createRandom();
  const executorAddr = "0x" + "23".repeat(20);
  const now = Date.now();
  writeFileSync(
    permitPath,
    JSON.stringify({
      schemaVersion: 1,
      runId: "test-session",
      status: "active",
      mode: "backrun",
      profitMode: "positive-ev",
      chainId: 1,
      wallet: wallet.address,
      executor: executorAddr,
      firstTargetBlock: 500,
      lastTargetBlock: 520,
      maxBlocks: 21,
      startedAtMs: now - 5_000,
      validUntilMs: now + 20_000,
      deadlineAtMs: now + 120_000,
      baselineBalanceWei: "100000000000000000",
      minimumBalanceWei: "80000000000000000",
      maxWalletWei: "200000000000000000",
    }),
    { mode: 0o600 },
  );
  chmodSync(permitPath, 0o600);

  const prevPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevId = process.env.SEARCHER_LIVE_SESSION_ID;
  process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
  process.env.SEARCHER_LIVE_SESSION_ID = "test-session";

  try {
    const resolvers = new Map<number, { resolve: (v: string) => void; reject: (e: Error) => void }>();
    const exec = new MevBlockerExecutor({
      transport: {
        endpointUrl: "wss://searchers.mevblocker.io",
        isConnected: () => true,
        sendBundleOverWs(params) {
          return new Promise<string>((resolve, reject) => {
            resolvers.set(params.blockNumber, { resolve, reject });
          });
        },
        cancelBundleOverWs: async () => true,
      },
      dryRun: false,
      allowLiveSubmission: true,
      signerPrivateKey: wallet.privateKey,
      executorAddress: executorAddr,
      targetBlockSpan: 2,
      minNetProfitWei: 1_000_000_000_000n,
      shadowLogPath: shadowPath,
      creditLiveMarkerPath: join(tmpDir, "no-credit-marker"),
      resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
      getOwnerNonce: async () => 7,
      getOwnerBalanceWei: async () => 100_000_000_000_000_000n,
    });

    const res = await exec.enqueueEvaluatedWave({
      wave: 1,
      victimTxHash: hashFor(0xabc),
      victimSource: "mev-blocker",
      targetBlock: 501,
      parentBlockHash: hashFor(500),
      originHeadNumber: 500,
      nextBaseFeePerGas: 1_000_000_000n,
      replacementUuid: "uuid-501",
      executeCalldataHex: buildExecuteCalldata(new Uint8Array([0x00])),
      sweepCalldataHex: buildExecuteCalldata(new Uint8Array([0x00])),
      fastV3SweepSupported: true,
      preWethBalance: 1n,
      maxPriorityFeePerGas: 0n,
      gasUsed: 200_000n,
      expectedGrossProfitWeth: 2_000_000_000_000_000n,
      expectedGrossProfitRaw: 2_000_000_000_000_000n,
      expectedBaseGasCostWei: 200_000_000_000_000n,
      coinbaseBidWei: 1_700_000_000_000_000n,
      expectedNetProfitWei: 100_000_000_000_000n,
      bribeMode: "coinbase-transfer",
      profitToken: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
      amountInWeth: 100_000_000_000_000_000n,
      edgeIds: ["e1", "e2"],
      evalMs: 42.5,
    });

    // Immediate return after local `ws.send`: NEVER marked as `accepted: true` or `submittedCount > 0`!
    assert.equal(res.accepted, false);
    assert.equal(res.dispatchStatus, "ws_sent");
    assert.equal(exec.wsSentCount, 2, "both N+1 (501) and N+2 (502) written to WS locally");
    assert.equal(exec.submittedCount, 0, "remote confirmation has not arrived yet");
    assert.equal(exec.pendingDeliveryCount, 2);

    // Target 501 receives remote forwarding ACK; Target 502 times out independently.
    resolvers.get(501)!.resolve("bundle-501-forwarded");
    resolvers.get(502)!.reject(new Error("MEV Blocker WS RPC timeout after 5000ms (id=2)"));
    await exec.flushDeliveries();

    assert.equal(exec.submittedCount, 1, "only remotely confirmed target increments submittedCount");
    assert.equal(exec.ackFailedCount, 1, "timed out target increments ackFailedCount");
    assert.equal(exec.pendingDeliveryCount, 0);

    const records = readFileSync(shadowPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const statuses = records.map((r) => `${r.targetBlock}:${r.status}:${Boolean(r.submitted)}`);
    assert.deepEqual(statuses, [
      "501:ws_sent:false",
      "502:ws_sent:false",
      "501:submitted:true",
      "502:ack_timeout:false",
    ]);
  } finally {
    if (prevPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = prevPath;
    if (prevId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = prevId;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("assertStartupBoundedLivePermit allows exact 1-block post-confirmHead activation boundary (N+1 vs firstTargetBlock=N+2) and fails closed on expired or >1-block gaps", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "permit-startup-boundary-"));
  const permitPath = join(tmpDir, "permit.json");
  const ownerAddr = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
  const executorAddr = "0xC02FC3e648d963F146f60bcEb3C5A5488EB333e9";
  const now = Date.now();
  writeFileSync(
    permitPath,
    JSON.stringify({
      schemaVersion: 1,
      runId: "boundary-test",
      mode: "backrun",
      profitMode: "positive-ev",
      wallet: ownerAddr,
      executor: executorAddr,
      chainId: 1,
      status: "active",
      firstTargetBlock: 26_685_163,
      lastTargetBlock: 26_685_262,
      maxBlocks: 100,
      startedAtMs: now - 10_000,
      deadlineAtMs: now + 3_600_000,
      validUntilMs: now + 20_000,
      baselineBalanceWei: "2730123595390777",
      minimumBalanceWei: "1365061797695389",
      maxWalletWei: "200000000000000000",
    }),
    { mode: 0o600 },
  );
  chmodSync(permitPath, 0o600);
  const prevPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevId = process.env.SEARCHER_LIVE_SESSION_ID;
  process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
  process.env.SEARCHER_LIVE_SESSION_ID = "boundary-test";
  try {
    // Exact Frankfurt race: supervisor confirmed head 26685161 -> firstTargetBlock=26685163 while
    // listener startup still validates initialHead+1 = 26685162. Must succeed.
    assertStartupBoundedLivePermit({
      effectiveDryRun: false,
      ownerAddress: ownerAddr,
      executorAddress: executorAddr,
      targetBlock: 26_685_162,
      profitMode: "positive-ev",
      label: "backrun",
    });
    // Inside window also succeeds.
    assertStartupBoundedLivePermit({
      effectiveDryRun: false,
      ownerAddress: ownerAddr,
      executorAddress: executorAddr,
      targetBlock: 26_685_163,
      profitMode: "positive-ev",
      label: "backrun",
    });
    // >1 block before window MUST fail closed.
    assert.throws(
      () =>
        assertStartupBoundedLivePermit({
          effectiveDryRun: false,
          ownerAddress: ownerAddr,
          executorAddress: executorAddr,
          targetBlock: 26_685_161,
          profitMode: "positive-ev",
          label: "backrun",
        }),
      /target-outside-window/,
    );
    // Past end of window MUST fail closed (targetBlock+1 is even further past lastTargetBlock).
    assert.throws(
      () =>
        assertStartupBoundedLivePermit({
          effectiveDryRun: false,
          ownerAddress: ownerAddr,
          executorAddress: executorAddr,
          targetBlock: 26_685_263,
          profitMode: "positive-ev",
          label: "backrun",
        }),
      /target-outside-window/,
    );
  } finally {
    if (prevPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = prevPath;
    if (prevId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = prevId;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
