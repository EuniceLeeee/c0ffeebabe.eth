import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertServoEndpointAllowed,
  DEFAULT_SERVO_HTTP_URL,
  DEFAULT_SERVO_WS_URL,
  ServoWsCollector,
  type ServoWebSocketLike,
} from "../orderflow/servo-source.js";
import {
  encodeServoWireReplacementUuid,
  ServoExecutor,
} from "../execution/servo-channel.js";
import {
  classifyVictimOrderflowVisibility,
  decodeOrderflowHeadFlags,
  encodeOrderflowHeadExtFlags,
  encodeOrderflowHeadFlags,
  indexOrderflowWindowFile,
  ObservedOrderflowJournal,
  ORDERFLOW_HEAD_EXT_FLAG_SERVO_SPAN2,
  ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED,
  orderflowSegmentBaseBlock,
  orderflowSegmentFileName,
  selectUnconsumedObservedVictimsForBlock,
  type ObservedTxJournalEvent,
} from "../orderflow/observed-orderflow-journal.js";
import {
  parseBackrunTriggerConfig,
  routeBackrunWaveBySource,
} from "../runtime/public-mempool-backrun-trigger.js";
import { scrubBackrunSecrets, type BackrunPendingTxEvent } from "../backrun/types.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import { executionBoundaryViolations } from "./execution-boundary.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH_A = "0x" + "aa".repeat(32);
const HASH_B = "0x" + "bb".repeat(32);
const HASH_C = "0x" + "cc".repeat(32);
const HEAD_HASH_1 = "0x" + "11".repeat(32);
const HEAD_HASH_2 = "0x" + "22".repeat(32);
const HEAD_HASH_3 = "0x" + "33".repeat(32);
const SENDER_1 = "0x" + "12".repeat(20);
const TARGET_1 = "0x" + "34".repeat(20);

class MockServoSocket implements ServoWebSocketLike {
  readyState = WebSocket.CONNECTING;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(evt: any) => void>>();

  addEventListener(type: string, listener: (evt: any) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }

  emit(type: string, evt?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(evt);
    }
  }

  open(): void {
    this.readyState = WebSocket.OPEN;
    this.emit("open");
  }

  receive(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close", { code: 1000 });
  }
}

function makeSampleWave(overrides?: Partial<BackrunEvaluatedWave>): BackrunEvaluatedWave {
  return {
    wave: 1,
    victimTxHash: HASH_B,
    targetBlock: 26_640_001,
    replacementUuid: `${HASH_B}:26640001`,
    parentBlockHash: HEAD_HASH_1,
    originHeadNumber: 26_640_000,
    victimSource: "servo",
    executeCalldataHex: "0x12345678",
    expectedGrossProfitWeth: 500_000_000_000_000n,
    expectedBaseGasCostWei: 50_000_000_000_000n,
    coinbaseBidWei: 400_000_000_000_000n,
    expectedNetProfitWei: 50_000_000_000_000n,
    nextBaseFeePerGas: 1_000_000_000n,
    gasUsed: 150_000n,
    edgeIds: ["edge:1", "edge:2"],
    amountInWeth: 1_000_000_000_000_000_000n,
    bribeMode: "coinbase-transfer",
    evalMs: 12.5,
    ...overrides,
  };
}

test("SERVO physical endpoint allowlist enforces strict NDA host & protocol isolation", () => {
  assert.equal(assertServoEndpointAllowed(DEFAULT_SERVO_WS_URL).hostname, "ethereum-rpc.servo.auction");
  assert.equal(assertServoEndpointAllowed(DEFAULT_SERVO_HTTP_URL).hostname, "ethereum-rpc.servo.auction");

  assert.throws(() => assertServoEndpointAllowed("wss://searchers.mevblocker.io"), /isolation violation/);
  assert.throws(() => assertServoEndpointAllowed("https://relay.flashbots.net"), /isolation violation/);
  assert.throws(() => assertServoEndpointAllowed("http://ethereum-rpc.servo.auction/"), /isolation violation/);
  assert.throws(() => assertServoEndpointAllowed("ws://127.0.0.1:8546"), /isolation violation/);
  assert.equal(
    assertServoEndpointAllowed("ws://127.0.0.1:8546", { allowLocalhostForTests: true }).hostname,
    "127.0.0.1",
  );
});

test("ServoWsCollector authenticates with X-API-Key, handles single txs + multi-tx bundles, sends bundles, and scrubs secrets", async () => {
  const secretKey = "11111111-2222-4333-8444-555555555555";
  const observed: ObservedTxJournalEvent[] = [];
  const emitted: BackrunPendingTxEvent[] = [];
  const logs: string[] = [];
  let capturedHeaders: Readonly<Record<string, string>> | undefined;
  let sock!: MockServoSocket;

  const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    fetchCalls.push({ url, init });
    if (url.includes("/bids/")) {
      return new Response(
        JSON.stringify([
          {
            bundleHash: HASH_C,
            timestamp: 100000,
            slotNumber: 1000,
            blockNumber: 26640001,
            sentToBuilders: true,
            builderReceipts: [{ name: "titan", bundleHash: HASH_A, error: "" }],
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 99, result: { bundleHash: HASH_C } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const collector = new ServoWsCollector({
    apiKey: secretKey,
    onOrderflowObserved: (ev) => observed.push(ev),
    onLog: (_lvl, msg) => logs.push(msg),
    webSocketFactory: (_url, headers) => {
      capturedHeaders = headers;
      sock = new MockServoSocket();
      queueMicrotask(() => {
        sock.open();
        // Verify doc-style subscribe ack (omitting `id`) works cleanly too.
        sock.receive({ method: "eth_subscribe", result: "0xsub-servo-1" });
      });
      return sock;
    },
    fetchImpl: mockFetch,
  });

  collector.onPendingTx((tx) => emitted.push(tx));
  await collector.start();
  try {
    assert.equal(capturedHeaders?.["X-API-Key"], secretKey);
    assert.equal(collector.getSubscriptionId(), "0xsub-servo-1");
    const subPayload = JSON.parse(sock.sent[0]!);
    assert.equal(subPayload.method, "eth_subscribe");
    assert.deepEqual(subPayload.params, ["newPendingBundles", "newPendingTransactions"]);

    // 1. Low-gas non-contract transfer -> filtered drop recorded with source="servo".
    sock.receive({
      jsonrpc: "2.0",
      method: "eth_subscription",
      params: {
        subscription: "0xsub-servo-1",
        result: {
          chainId: "0x1",
          hash: HASH_A,
          from: SENDER_1,
          to: TARGET_1,
          value: "0x1",
          data: "0x",
          gas: "0x5208",
          nonce: "0x1",
          type: "0x2",
        },
      },
    });
    assert.equal(emitted.length, 0);
    assert.equal(observed.length, 1);
    assert.equal(observed[0]!.kind, "tx_filtered_drop");
    assert.equal(observed[0]!.source, "servo");
    assert.equal(observed[0]!.dropReason, "static_gas_filtered");

    // 2. Multi-tx user bundle [approve, swap] -> emitted with bundleTxHashes + bundlePrefixTxs,
    //    and ALL user hashes admitted in the unified orderflow journal.
    sock.receive({
      jsonrpc: "2.0",
      method: "eth_subscription",
      params: {
        subscription: "0xsub-servo-1",
        result: [
          {
            chainId: "0x1",
            hash: HASH_A,
            from: SENDER_1,
            to: TARGET_1,
            value: "0x0",
            data: "0x095ea7b3" + "00".repeat(64),
            gas: "0x10000",
            nonce: "0x2",
            type: "0x2",
          },
          {
            chainId: "0x1",
            hash: HASH_B,
            from: SENDER_1,
            to: TARGET_1,
            value: "0x0",
            data: "0x38ed1739" + "00".repeat(64),
            gas: "0x40000",
            nonce: "0x3",
            type: "0x2",
          },
        ],
      },
    });
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]!.source, "servo");
    assert.equal(emitted[0]!.hash, HASH_B);
    assert.deepEqual(emitted[0]!.bundleTxHashes, [HASH_A, HASH_B]);
    assert.equal(emitted[0]!.bundlePrefixTxs?.length, 1);
    assert.equal(emitted[0]!.bundlePrefixTxs![0]!.hash, HASH_A);
    assert.equal(collector.bundleEventsReceived, 1);
    assert.deepEqual(
      observed.slice(1).map((o) => [o.kind, o.source, o.txHash]),
      [
        ["tx_admitted", "servo", HASH_A],
        ["tx_admitted", "servo", HASH_B],
      ],
    );

    // 3. sendBundleOverWs parses `{ bundleHash }` and validates blockNumber + UUID.
    const wireUuid = encodeServoWireReplacementUuid(`${HASH_B}:26640001`);
    assert.match(wireUuid, UUID_RE);
    const sendPromise = collector.sendBundleOverWs({
      txs: [HASH_A, HASH_B, "0x02f865010101010101"],
      blockNumber: 26_640_001,
      replacementUuid: wireUuid,
    });
    const bidReq = JSON.parse(sock.sent[1]!);
    assert.equal(bidReq.method, "eth_sendBundle");
    assert.deepEqual(bidReq.params, [
      {
        txs: [HASH_A, HASH_B, "0x02f865010101010101"],
        blockNumber: "0x1967e81",
        replacementUuid: wireUuid,
      },
    ]);
    sock.receive({ jsonrpc: "2.0", id: bidReq.id, result: { bundleHash: HASH_C } });
    assert.equal(await sendPromise, HASH_C);

    // Rejects non-UUID replacementUuid & invalid blockNumber.
    await assert.rejects(
      () =>
        collector.sendBundleOverWs({
          txs: [HASH_B, "0x02f865010101010101"],
          blockNumber: 26_640_001,
          replacementUuid: `${HASH_B}:26640001`,
        }),
      /RFC-4122/,
    );
    await assert.rejects(
      () =>
        collector.sendBundleOverWs({
          txs: [HASH_B, "0x02f865010101010101"],
          blockNumber: 0,
        }),
      /positive blockNumber/,
    );

    // 4. HTTP fallback + Step 4 `/bids/<bundleHash>` review include X-API-Key header.
    const httpHash = await collector.sendBundleOverHttp({
      txs: [HASH_B, "0x02f865010101010101"],
      blockNumber: 26_640_001,
      replacementUuid: wireUuid,
    });
    assert.equal(httpHash, HASH_C);
    const receipts = await collector.reviewBid(HASH_C);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]!.sentToBuilders, true);
    assert.equal(receipts[0]!.builderReceipts[0]!.name, "titan");
    assert.equal((fetchCalls[0]!.init?.headers as Record<string, string>)["X-API-Key"], secretKey);
    assert.equal((fetchCalls[1]!.init?.headers as Record<string, string>)["X-API-Key"], secretKey);

    // 5. Secret redaction ensures SERVO_API_KEY never leaks.
    assert.equal(
      scrubBackrunSecrets(`failed header ${secretKey} on ws`, { servoApiKey: secretKey }),
      "failed header <REDACTED_SERVO_API_KEY> on ws",
    );
    for (const line of logs) {
      assert.ok(!line.includes(secretKey), "SERVO_API_KEY must never appear in logs");
    }
  } finally {
    await collector.stop();
  }
});

test("ServoExecutor derives deterministic RFC-4122 UUIDs, preserves ordered bundle hashes, enforces isolation, and never calls cancel RPC", async () => {
  const dir = mkdtempSync(join(tmpdir(), "servo-channel-test-"));
  try {
    const shadowLogPath = join(dir, "backrun-servo-shadow.jsonl");
    const sentBundles: Array<{ txs: readonly string[]; blockNumber: number; replacementUuid?: string }> = [];
    let currentHead = { number: 26_640_000, hash: HEAD_HASH_1 };

    const executor = new ServoExecutor({
      transport: {
        endpointUrl: DEFAULT_SERVO_WS_URL,
        sendBundle: async (params) => {
          sentBundles.push(params);
          return HASH_C;
        },
      },
      dryRun: true,
      shadowLogPath,
      getCurrentHead: () => currentHead,
    });

    // Defaults to targetBlockSpan = 1 (because SERVO 2.0 does not support cancellation).
    assert.equal(executor.targetBlockSpan, 1);

    // Deterministic RFC-4122 UUID mapping: Wave 1 and Wave 2 map to identical valid wire UUID.
    const uuid1 = encodeServoWireReplacementUuid(`${HASH_B}:26640001`);
    const uuid2 = encodeServoWireReplacementUuid(`${HASH_B}:26640001`);
    assert.match(uuid1, UUID_RE);
    assert.equal(uuid1, uuid2);

    // Rejects non-SERVO wave source (channel isolation).
    await assert.rejects(
      () => executor.submitEvaluatedWave(makeSampleWave({ victimSource: "mev-blocker" })),
      /isolation violation/,
    );

    // Wave 1 dry-run submission with multi-tx user bundle [HASH_A, HASH_B].
    const wave1 = makeSampleWave({ wave: 1, coinbaseBidWei: 400_000_000_000_000n });
    const res1 = await executor.submitEvaluatedWave(wave1, [HASH_A, HASH_B]);
    assert.equal(res1.accepted, true);
    assert.equal(res1.mode, "dry-run");
    assert.equal(sentBundles.length, 0);

    // Non-improving Wave 2 bid is rejected; strictly higher Wave 2 bid replaces Wave 1.
    const res2Low = await executor.submitEvaluatedWave(
      makeSampleWave({ wave: 2, coinbaseBidWei: 400_000_000_000_000n }),
      [HASH_A, HASH_B],
    );
    assert.equal(res2Low.accepted, false);
    assert.equal(res2Low.rejectedReason, "non_improving_replacement_bid");

    const res2Higher = await executor.submitEvaluatedWave(
      makeSampleWave({
        wave: 2,
        expectedGrossProfitWeth: 700_000_000_000_000n,
        coinbaseBidWei: 550_000_000_000_000n,
        expectedNetProfitWei: 100_000_000_000_000n,
      }),
      [HASH_A, HASH_B],
    );
    assert.equal(res2Higher.accepted, true);

    const shadowLines = readFileSync(shadowLogPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(shadowLines.length, 2);
    assert.equal(shadowLines[0]!.source, "servo");
    assert.deepEqual(shadowLines[0]!.victimTxHashes, [HASH_A, HASH_B]);
    assert.equal(shadowLines[0]!.wireReplacementUuid, uuid1);
    assert.equal(shadowLines[1]!.wireReplacementUuid, uuid1);

    // Head advance evicts local tracking cleanly without any cancel RPC.
    currentHead = { number: 26_640_001, hash: HEAD_HASH_2 };
    assert.equal(executor.evictExpiredBundles(26_640_001, HEAD_HASH_2), 1);
    assert.equal(executor.expiredEvictedCount, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("routeBackrunWaveBySource & parseBackrunTriggerConfig enforce strict SERVO source isolation", async () => {
  assert.deepEqual(parseBackrunTriggerConfig("servo"), {
    mode: "servo",
    mevBlocker: false,
    publicMempool: false,
    builderStateStream: false,
    servo: true,
  });
  assert.deepEqual(parseBackrunTriggerConfig("servo,mev-blocker"), {
    mode: "mev-blocker,servo",
    mevBlocker: true,
    publicMempool: false,
    builderStateStream: false,
    servo: true,
  });
  assert.throws(() => parseBackrunTriggerConfig("servo,servo"), /duplicate/);

  const routed: Array<{ hash: string; bundle?: readonly string[] }> = [];
  const servoTx: BackrunPendingTxEvent = {
    source: "servo",
    receivedAtMs: Date.now(),
    hash: HASH_B,
    from: SENDER_1,
    to: TARGET_1,
    data: "0x38ed173900",
    value: "0x0",
    gas: "0x40000",
    nonce: "0x2",
    bundleTxHashes: [HASH_A, HASH_B],
  };

  await routeBackrunWaveBySource({
    tx: servoTx,
    wave: makeSampleWave(),
    servoExecutor: {
      submitEvaluatedWave: async (wave, bundleHashes) => {
        routed.push({ hash: wave.victimTxHash, bundle: bundleHashes });
        return { mode: "dry-run", accepted: true, replacementUuid: wave.replacementUuid, targetBlock: wave.targetBlock };
      },
    },
    mevBlockerExecutor: {
      submitEvaluatedWave: async () => {
        throw new Error("MEV Blocker executor must NEVER receive SERVO wave");
      },
    },
    builderExecutor: {
      submitEvaluatedWave: async () => {
        throw new Error("Public builder executor must NEVER receive SERVO wave");
      },
    },
  });
  assert.deepEqual(routed, [{ hash: HASH_B, bundle: [HASH_A, HASH_B] }]);

  await assert.rejects(
    () =>
      routeBackrunWaveBySource({
        tx: servoTx,
        wave: makeSampleWave(),
      }),
    /SERVO wave produced without SERVO executor/,
  );
});

test("ObservedOrderflowJournal encodes/decodes SERVO source + head flags with integrity verification and span semantics", async () => {
  // Bitfield encoding check
  const flags = {
    mevBlockerConnected: false,
    publicMempoolConnected: false,
    publicMempoolSpan2: false,
    mevBlockerSpan2: false,
    servoConnected: true,
    servoSpan2: true,
  };
  const mask = encodeOrderflowHeadFlags(flags);
  const extMask = encodeOrderflowHeadExtFlags(flags);
  assert.equal(mask, ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED);
  assert.equal(extMask, ORDERFLOW_HEAD_EXT_FLAG_SERVO_SPAN2);
  const decodedFlags = decodeOrderflowHeadFlags(mask, extMask);
  assert.equal(decodedFlags.servoConnected, true);
  assert.equal(decodedFlags.servoSpan2, true);

  // Full journal write -> seal -> read -> classify round-trip
  const dir = mkdtempSync(join(tmpdir(), "servo-journal-test-"));
  try {
    const journal = new ObservedOrderflowJournal({ directory: dir });
    journal.recordHeadObserved({
      headBlock: 100,
      blockHash: HEAD_HASH_1,
      seenAtMs: 1_000,
      flags: {
        mevBlockerConnected: false,
        publicMempoolConnected: false,
        publicMempoolSpan2: false,
        mevBlockerSpan2: false,
        servoConnected: true,
        servoSpan2: false,
      },
    });
    journal.recordTxEvent(100, {
      kind: "tx_admitted",
      source: "servo",
      txHash: HASH_A,
      seenAtMs: 1_500,
    });
    journal.recordHeadObserved({
      headBlock: 101,
      blockHash: HEAD_HASH_2,
      seenAtMs: 13_000,
      flags: {
        mevBlockerConnected: false,
        publicMempoolConnected: false,
        publicMempoolSpan2: false,
        mevBlockerSpan2: false,
        servoConnected: true,
        servoSpan2: true,
      },
    });
    journal.recordTxEvent(101, {
      kind: "tx_admitted",
      source: "servo",
      txHash: HASH_B,
      seenAtMs: 13_500,
    });
    journal.recordHeadObserved({
      headBlock: 102,
      blockHash: HEAD_HASH_3,
      seenAtMs: 25_000,
      flags: {
        mevBlockerConnected: false,
        publicMempoolConnected: false,
        publicMempoolSpan2: false,
        mevBlockerSpan2: false,
        servoConnected: true,
        servoSpan2: false,
      },
    });
    journal.recordHeadObserved({
      headBlock: 103,
      blockHash: "0x" + "44".repeat(32),
      seenAtMs: 37_000,
      flags: {
        mevBlockerConnected: false,
        publicMempoolConnected: false,
        publicMempoolSpan2: false,
        mevBlockerSpan2: false,
        servoConnected: true,
        servoSpan2: false,
      },
    });
    const closeReceipt = await journal.close();
    assert.equal(closeReceipt.clean, true);

    const segPath = join(dir, orderflowSegmentFileName(orderflowSegmentBaseBlock(100)));
    const indexed = indexOrderflowWindowFile(segPath);

    // Block 101: HASH_A seen at head 100 (N-1) -> SEEN_ADMITTED with source="servo".
    const v101 = classifyVictimOrderflowVisibility(indexed, 101, HASH_A);
    assert.equal(v101.status, "SEEN_ADMITTED");
    assert.equal(v101.source, "servo");
    assert.equal(v101.evidenceIncomplete, false);

    // Block 102: HASH_A seen at head 100 (N-2) while head 100 had servoSpan2=false -> SEEN_ADMITTED_SPAN_EXPIRED.
    const v102Expired = classifyVictimOrderflowVisibility(indexed, 102, HASH_A);
    assert.equal(v102Expired.status, "SEEN_ADMITTED_SPAN_EXPIRED");
    assert.equal(v102Expired.source, "servo");

    // Block 103: HASH_B seen at head 101 (N-2) while head 101 had servoSpan2=true -> SEEN_ADMITTED.
    const v103Span2 = classifyVictimOrderflowVisibility(indexed, 103, HASH_B);
    assert.equal(v103Span2.status, "SEEN_ADMITTED");
    assert.equal(v103Span2.source, "servo");

    // Block 101: unseen tx when ONLY servoConnected=true -> NOT_SEEN_IN_WINDOW (not TRIGGER_DISABLED_IN_LIVE).
    const v101Unseen = classifyVictimOrderflowVisibility(indexed, 101, HASH_C);
    assert.equal(v101Unseen.status, "NOT_SEEN_IN_WINDOW");
    assert.equal(v101Unseen.evidenceIncomplete, false);

    // Select unconsumed victims for block 101 picks up SERVO tx cleanly.
    const unconsumed = selectUnconsumedObservedVictimsForBlock({
      windowIndex: indexed,
      targetBlock: 101,
    });
    assert.equal(unconsumed.length, 1);
    assert.equal(unconsumed[0]!.source, "servo");
    assert.equal(unconsumed[0]!.txHash, HASH_A);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Execution boundary gate enforces shared signing/settlement on servo-channel.ts and blocks bypasses", () => {
  const realChannelPath = join(process.cwd(), "src/searcher/execution/servo-channel.ts");
  const realSource = readFileSync(realChannelPath, "utf8");
  assert.deepEqual(
    executionBoundaryViolations("src/searcher/execution/servo-channel.ts", realSource),
    [],
  );

  // Counterexample 1: servo-channel bypassing shared signBackrunTarget via raw computeSubmissionFees.
  const bypassViolations = executionBoundaryViolations(
    "src/searcher/execution/servo-channel.ts",
    `import { computeSubmissionFees } from "../../shared/submission-fees.js";
     export function send() { return computeSubmissionFees({} as never); }`,
  );
  assert.ok(bypassViolations.some((v) => v.includes("computeSubmissionFees")));
  assert.ok(bypassViolations.some((v) => v.includes("signBackrunTarget")));

  // Counterexample 2: protocol/claim module attempting to instantiate ServoExecutor directly.
  const claimBypass = executionBoundaryViolations(
    "src/searcher/claim/fake-claim.ts",
    `import { ServoExecutor } from "../execution/servo-channel.js";
     export const x = new ServoExecutor({} as never);`,
  );
  assert.ok(claimBypass.some((v) => v.includes("ServoExecutor")));
});
