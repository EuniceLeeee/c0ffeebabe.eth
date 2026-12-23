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
import {
  getLiveRunVictimShadowSpecs,
  loadLiveRunVictimGroups,
} from "../live-run-victim-selector.js";
import { parseClientArgs } from "../../../../scripts/cloud-live.mjs";
import { parseRsiArgs } from "../../../../scripts/cloud-live-rsi.mjs";
import { parseArguments as parseLauncherArgs } from "../../../../scripts/bounded-live-launcher.mjs";
import {
  TOUCH_BINDINGS_FORMAT,
  TOUCH_BINDINGS_SCHEMA_VERSION,
  TOUCH_BINDINGS_SEMANTICS,
  type LoadedTouchBindingsTable,
} from "../parquet-edge-touch-bindings.js";
import {
  PRODUCTION_ORDERFLOW_SOURCE_REGISTRY,
  buildClientCredentialPayload,
  buildStrategyLiveBackrunEnv,
  redactOrderflowCredentials,
  resolveAllowedRunShadowLogFiles,
  resolveEnabledOrderflowSourcesFromReceivedCredentials,
  validateReceivedLiveCredentials,
  withScopedOrderflowSourceExtensions,
} from "../production-startup-package.mjs";
import { buildVerifiedCallTargetIndex } from "../runtime/backrun-victim-runtime.js";
import { sqlSelectorModules } from "../sql-edge-live-producer.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import { isEnabledSqlExecutionLeg } from "../sql-execution-selectors.js";
import {
  collectActiveSqlTouchEdgeIds,
  scopeLoadedTouchBindingsToEdges,
} from "../sql-live-intake.js";
import { buildSqlPoolLegResolver } from "../sql-pool-leg-resolver.js";
import type { SqlExtraPoolTouch } from "../strict-production-runtime-session.js";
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
    mevShare: false,
  });
  assert.deepEqual(parseBackrunTriggerConfig("servo,mev-blocker"), {
    mode: "mev-blocker,servo",
    mevBlocker: true,
    publicMempool: false,
    builderStateStream: false,
    servo: true,
    mevShare: false,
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

test("4-Endpoint Orderflow Source Inheritance Gate propagates scoped 5th source across Mac, Cloud, Runtime, and Replay", () => {
  assert.equal(PRODUCTION_ORDERFLOW_SOURCE_REGISTRY.servo.shadowLogFile, "backrun-servo-shadow.jsonl");
  assert.ok(
    getLiveRunVictimShadowSpecs().some(
      (s) => s.file === "backrun-servo-shadow.jsonl" && s.channel === "servo",
    ),
  );
  assert.ok(resolveAllowedRunShadowLogFiles().includes("backrun-servo-shadow.jsonl"));

  const ownerKey = "0x" + "12".repeat(32);
  const mevKey = "0x" + "34".repeat(24);
  const servoUuid = "62305f56-be99-490d-abb2-6cbaf8dbef21";
  const flashToken = "frtok_9876543210abcdef";

  withScopedOrderflowSourceExtensions(
    [
      {
        id: "flash-relay",
        triggerToken: "flash-relay",
        credentialEnvKey: "FLASH_RELAY_TOKEN",
        receivedProp: "flashRelay",
        credentialLabel: "FLASH_RELAY_TOKEN",
        credentialPattern: /^frtok_[0-9a-f]{16}$/,
        redactionToken: "[FLASH_RELAY_TOKEN_REDACTED]",
        shadowLogEnvKey: "SEARCHER_FLASH_RELAY_SHADOW_LOG",
        shadowLogFile: "backrun-flash-relay-shadow.jsonl",
        victimReplayChannel: "flash-relay",
        requiredForStrategies: [],
        optionalForStrategies: ["backrun"],
      },
    ],
    () => {
      // 1. Mac Client credential payload: required sources (incl. SERVO) forward by default;
      //    emergency opt-out omits SERVO; optional sources (`flash-relay`) forward only when selected.
      const defaultPayload = buildClientCredentialPayload("backrun", {
        OWNER_PRIVATE_KEY: ownerKey,
        MEV_BLOCKER_KEY: mevKey,
        SERVO_API_KEY: servoUuid,
        FLASH_RELAY_TOKEN: flashToken,
      });
      assert.equal(defaultPayload.SERVO_API_KEY, servoUuid, "S01/S02: required SERVO forwards SERVO_API_KEY by default");
      assert.equal(defaultPayload.FLASH_RELAY_TOKEN, undefined, "S04: unenabled optional source must NOT forward credentials");

      const noServoPayload = buildClientCredentialPayload(
        "backrun",
        {
          OWNER_PRIVATE_KEY: ownerKey,
          MEV_BLOCKER_KEY: mevKey,
          SERVO_API_KEY: servoUuid,
          FLASH_RELAY_TOKEN: flashToken,
        },
        { disabledOrderflowSources: ["servo"] },
      );
      assert.equal(noServoPayload.SERVO_API_KEY, undefined, "S01/S02: --no-servo opt-out must NOT forward SERVO_API_KEY");

      const clientPayload = buildClientCredentialPayload(
        "backrun",
        {
          OWNER_PRIVATE_KEY: ownerKey,
          MEV_BLOCKER_KEY: mevKey,
          SERVO_API_KEY: servoUuid,
          FLASH_RELAY_TOKEN: flashToken,
        },
        { selectedOptionalSources: ["flash-relay"] },
      );
      assert.equal(clientPayload.FLASH_RELAY_TOKEN, flashToken);
      assert.equal(clientPayload.SERVO_API_KEY, servoUuid);
      assert.throws(
        () =>
          buildClientCredentialPayload(
            "blockscan",
            {
              OWNER_PRIVATE_KEY: ownerKey,
              FLASH_RELAY_TOKEN: flashToken,
              SERVO_API_KEY: servoUuid,
            },
            { selectedOptionalSources: ["flash-relay"] },
          ),
        /not supported for strategy=blockscan/,
      );

      // 2. Cloud Launcher validation + optional source enablement + env generation + redaction
      const received = validateReceivedLiveCredentials(clientPayload);
      assert.throws(
        () => resolveEnabledOrderflowSourcesFromReceivedCredentials("backrun", received),
        /unexpected credential/,
        "S02: unrequested optional credentials must be rejected by launcher",
      );
      const { credentialFileRecord, enabledOptionalSources } = resolveEnabledOrderflowSourcesFromReceivedCredentials(
        "backrun",
        received,
        { requestedOptionalSources: ["flash-relay"] },
      );
      assert.equal(credentialFileRecord.SERVO_API_KEY, servoUuid);
      assert.equal(credentialFileRecord.FLASH_RELAY_TOKEN, flashToken);
      assert.ok(enabledOptionalSources.includes("flash-relay"));

      const liveEnv = buildStrategyLiveBackrunEnv("backrun", "/tmp/run-test", {
        enabledOptionalSources: [...enabledOptionalSources],
      });
      assert.ok(liveEnv.SEARCHER_BACKRUN_TRIGGER?.includes("flash-relay"));
      assert.ok(liveEnv.SEARCHER_BACKRUN_TRIGGER?.includes("servo"));
      assert.equal(liveEnv.SEARCHER_FLASH_RELAY_SHADOW_LOG, "/tmp/run-test/backrun-flash-relay-shadow.jsonl");
      assert.equal(liveEnv.SEARCHER_SERVO_SHADOW_LOG, "/tmp/run-test/backrun-servo-shadow.jsonl");

      const redacted = redactOrderflowCredentials(`tok=${flashToken} srv=${servoUuid} pk=${ownerKey}`, {
        secret: ownerKey,
        mevBlockerKey: mevKey,
        credentialEnv: { FLASH_RELAY_TOKEN: flashToken, SERVO_API_KEY: servoUuid },
      });
      assert.equal(redacted.includes(flashToken), false);
      assert.equal(redacted.includes(servoUuid), false);
      assert.ok(redacted.includes("[FLASH_RELAY_TOKEN_REDACTED]"));
      assert.ok(redacted.includes("[SERVO_API_KEY_REDACTED]"));

      // 4. Historical Replay shadow discovery & sudo allowlist
      const victimSpecs = getLiveRunVictimShadowSpecs();
      assert.ok(
        victimSpecs.some(
          (s) => s.file === "backrun-flash-relay-shadow.jsonl" && s.channel === "flash-relay",
        ),
      );
      assert.ok(resolveAllowedRunShadowLogFiles().includes("backrun-flash-relay-shadow.jsonl"));
    },
  );
});

test("Active-Selector Touch Isolation Gate excludes un-admitted selectors from Live Touch and CallTarget indexes", () => {
  const activeMod = [...sqlSelectorModules.values()].find(
    (m) =>
      m.definition.domain === "swap" &&
      !m.definition.directState?.poolId &&
      isEnabledSqlExecutionLeg(m),
  );
  const disabledMod = [...sqlSelectorModules.values()].find(
    (m) =>
      m.definition.domain === "swap" &&
      !m.definition.directState?.poolId &&
      !isEnabledSqlExecutionLeg(m),
  );
  assert.ok(activeMod, "expected at least one enabled swap selector with poolId=false");
  assert.ok(disabledMod, "expected at least one disabled swap selector with poolId=false");

  const tokenIn = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const tokenOut = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const makeTestEdge = (selector: string, poolAddress: string): SqlPriceEdge => {
    const base = {
      chainId: 1 as const,
      selector,
      poolAddress,
      poolNamespace: null,
      poolId: null,
      tokenIn,
      tokenInId: null,
      tokenOut,
      tokenOutId: null,
    };
    return { ...base, candidateInstanceKey: sqlDirectionId(base) };
  };

  const activeEdge = makeTestEdge(activeMod.definition.selector, "0x" + "11".repeat(20));
  const disabledEdge = makeTestEdge(disabledMod.definition.selector, "0x" + "22".repeat(20));
  const sharedOracleLog = "0x" + "88".repeat(20);
  const sharedCallTarget = "0x" + "99".repeat(20);

  const extraTouches = new Map<string, readonly SqlExtraPoolTouch[]>([
    [
      activeEdge.candidateInstanceKey,
      [
        {
          poolAddress: sharedOracleLog,
          poolId: null,
          activity: { on: ["oracle", "log-emitter"], assets: [] },
        },
        {
          poolAddress: sharedCallTarget,
          poolId: null,
          activity: { on: ["oracle", "call-target"], assets: [] },
        },
      ],
    ],
    [
      disabledEdge.candidateInstanceKey,
      [
        {
          poolAddress: sharedOracleLog,
          poolId: null,
          activity: { on: ["oracle", "log-emitter"], assets: [] },
        },
        {
          poolAddress: sharedCallTarget,
          poolId: null,
          activity: { on: ["oracle", "call-target"], assets: [] },
        },
      ],
    ],
  ]);

  const rawTouchTable: LoadedTouchBindingsTable = {
    header: {
      format: TOUCH_BINDINGS_FORMAT,
      schemaVersion: TOUCH_BINDINGS_SCHEMA_VERSION,
      bindingSemantics: TOUCH_BINDINGS_SEMANTICS,
      engineFingerprint: "a".repeat(64),
      touchedDigestBySelector: {},
      sourceEdgesSha256: "b".repeat(64),
      fromBlock: 100,
      toBlock: 100,
      rowCount: 2,
      boundEdgeCount: 2,
      totalExtraTouches: 4,
      totalExtraResourceKeys: 2,
    },
    sha256: "c".repeat(64),
    seenEdgeKeys: new Set([activeEdge.candidateInstanceKey, disabledEdge.candidateInstanceKey]),
    quarantinedEdgeKeys: new Set([disabledEdge.candidateInstanceKey]),
    sqlExtraPoolTouches: extraTouches,
    sqlExtraResourceKeys: new Map([
      [activeEdge.candidateInstanceKey, [`contract:${sharedOracleLog}`]],
      [disabledEdge.candidateInstanceKey, [`contract:${sharedOracleLog}`]],
    ]),
  };

  const activeIds = collectActiveSqlTouchEdgeIds([activeEdge, disabledEdge]);
  assert.equal(activeIds.has(activeEdge.candidateInstanceKey), true);
  assert.equal(activeIds.has(disabledEdge.candidateInstanceKey), false);

  const scoped = scopeLoadedTouchBindingsToEdges(rawTouchTable, activeIds);
  assert.equal(scoped.seenEdgeKeys.has(activeEdge.candidateInstanceKey), true);
  assert.equal(scoped.seenEdgeKeys.has(disabledEdge.candidateInstanceKey), false);
  assert.equal(scoped.quarantinedEdgeKeys.size, 0);
  assert.equal(scoped.sqlExtraPoolTouches.has(activeEdge.candidateInstanceKey), true);
  assert.equal(scoped.sqlExtraPoolTouches.has(disabledEdge.candidateInstanceKey), false);
  assert.equal(scoped.sqlExtraResourceKeys.has(disabledEdge.candidateInstanceKey), false);

  const { resolver } = buildSqlPoolLegResolver({
    edges: [activeEdge, disabledEdge],
    touchBindings: scoped,
  });
  const hitIds = resolver(
    { kind: "log", address: sharedOracleLog, topics: ["0x" + "12".repeat(32)], data: "0x" },
    {} as never,
  );
  assert.deepEqual(hitIds, [activeEdge.candidateInstanceKey]);

  const callIndex = buildVerifiedCallTargetIndex({
    sqlEdges: [activeEdge, disabledEdge],
    touchBindings: rawTouchTable,
  });
  assert.deepEqual(callIndex.get(sharedCallTarget), [activeEdge.candidateInstanceKey]);
});

test("S03 + S04: Builder/SERVO/seen-only shadow attribution, strict allowlist rejection, and single-registration 5th source with intentional disconnect checks", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const tmp = mkdtempSync(join(tmpdir(), "s03-s04-orderflow-"));
  try {
    const runsRoot = join(tmp, "runs");
    const runDir = join(runsRoot, "live-2026-12-17T00-00-00-000Z-s03test");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, "permit.json"),
      JSON.stringify({ status: "ended", mode: "backrun", firstTargetBlock: 26_640_001, lastTargetBlock: 26_640_010 }),
    );
    writeFileSync(join(runDir, "window.json"), JSON.stringify({ activated: true, from: 26_640_000, to: 26_640_009 }));
    const builderHash = "0x" + "11".repeat(32);
    const servoHash = "0x" + "22".repeat(32);
    const seenOnlyHash = "0x" + "33".repeat(32);
    const rogueHash = "0x" + "99".repeat(32);
    const makeBundleRow = (victimTxHash: string, source: string, targetBlock: number) => ({
      victimTxHash,
      targetBlock,
      source,
      mode: "dry-run",
      wave: 1,
      coinbaseBidWei: "1100",
      netProfitWei: "5000000000000000",
      grossProfitWeth: "2300",
      baseGasCostWei: "1101",
      gasUsed: "120000",
      amountInWeth: "10000000",
      ts: "2026-12-17T00:00:10Z",
    });
    writeFileSync(
      join(runDir, "rogue-unlisted-shadow.jsonl"),
      JSON.stringify(makeBundleRow(rogueHash, "rogue", 26_640_005)) + "\n",
    );
    const builderRow = makeBundleRow(builderHash, "public-mempool", 26_640_002);
    const servoRow = makeBundleRow(servoHash, "servo", 26_640_003);
    const seenOnlyRow = {
      victimTxHash: seenOnlyHash,
      status: "no_opportunity",
      targetBlock: 26_640_004,
      ts: "2026-12-17T00:00:12Z",
    };
    writeFileSync(
      join(runDir, "backrun-builder-shadow.jsonl"),
      JSON.stringify(builderRow) + "\n" + JSON.stringify(seenOnlyRow) + "\n",
    );
    writeFileSync(join(runDir, "backrun-servo-shadow.jsonl"), JSON.stringify(servoRow) + "\n");

    const loaded = loadLiveRunVictimGroups({
      runsRoot,
      spec: runDir,
      victimMode: "bundled",
    });
    const byHash = new Map(loaded.groups.map((g) => [g.victimTxHash.toLowerCase(), g]));
    assert.equal(byHash.size, 2, "S03: bundled mode must include Builder + SERVO and exclude seen-only + rogue file");
    assert.deepEqual(byHash.get(builderHash)?.channels, ["public-mempool"]);
    assert.deepEqual(byHash.get(servoHash)?.channels, ["servo"]);
    assert.equal(byHash.has(seenOnlyHash), false, "S03: seen-only victim must NOT count as bundled");
    assert.equal(byHash.has(rogueHash), false, "S03: non-allowlisted file must NOT be read");
    assert.equal(resolveAllowedRunShadowLogFiles().includes("rogue-unlisted-shadow.jsonl"), false);

    // S04: Independent expectation on SERVO (now REQUIRED across backrun/backrun-all/backrun-pamm;
    // --no-servo emergency opt-out works identically across Mac, RSI, and Launcher, while legacy
    // --orderflow-sources servo remains accepted without throwing)
    assert.equal(PRODUCTION_ORDERFLOW_SOURCE_REGISTRY.servo.id, "servo");
    assert.deepEqual(
      PRODUCTION_ORDERFLOW_SOURCE_REGISTRY.servo.requiredForStrategies,
      ["backrun", "backrun-all", "backrun-pamm"],
    );
    assert.deepEqual(
      parseClientArgs(["--check", "--strategy", "backrun", "--no-servo"]).disabledOrderflowSources,
      ["servo"],
    );
    assert.deepEqual(
      parseRsiArgs(["--strategy", "backrun", "--no-servo"]).disabledOrderflowSources,
      ["servo"],
    );
    assert.deepEqual(
      parseLauncherArgs(["--check", "--strategy", "backrun", "--no-servo"], {
        profileMode: "legacy",
        defaultProfile: "/tmp/p.json",
      }).disabledOrderflowSources,
      ["servo"],
    );
    assert.deepEqual(
      parseClientArgs(["--check", "--strategy", "backrun", "--orderflow-sources", "servo"]).disabledOrderflowSources,
      [],
    );
    assert.deepEqual(
      parseRsiArgs(["--strategy", "backrun", "--orderflow-sources", "servo"]).disabledOrderflowSources,
      [],
    );
    assert.deepEqual(
      parseLauncherArgs(["--check", "--strategy", "backrun", "--orderflow-sources", "servo"], {
        profileMode: "legacy",
        defaultProfile: "/tmp/p.json",
      }).disabledOrderflowSources,
      [],
    );

    // S04: Register synthetic 5th source ONCE -> Mac, RSI, Launcher, Live env, allowlist & replay all inherit!
    const customHash = "0x" + "44".repeat(32);
    writeFileSync(
      join(runDir, "backrun-synth-relay-shadow.jsonl"),
      JSON.stringify(makeBundleRow(customHash, "synth-relay", 26_640_006)) + "\n",
    );
    withScopedOrderflowSourceExtensions(
      [
        {
          id: "synth-relay",
          triggerToken: "synth-relay",
          credentialEnvKey: "SYNTH_RELAY_KEY",
          receivedProp: "synthRelay",
          credentialLabel: "SYNTH_RELAY_KEY",
          credentialPattern: /^sr_[0-9a-f]{12}$/,
          redactionToken: "[SYNTH_RELAY_KEY_REDACTED]",
          shadowLogEnvKey: "SEARCHER_SYNTH_RELAY_SHADOW_LOG",
          shadowLogFile: "backrun-synth-relay-shadow.jsonl",
          victimReplayChannel: "synth-relay",
          requiredForStrategies: [],
          optionalForStrategies: ["backrun"],
        },
      ],
      () => {
        assert.deepEqual(
          parseClientArgs(["--check", "--strategy", "backrun", "--orderflow-sources", "synth-relay"]).selectedOptionalSources,
          ["synth-relay"],
        );
        assert.deepEqual(
          parseRsiArgs(["--strategy", "backrun", "--orderflow-sources", "synth-relay"]).selectedOptionalSources,
          ["synth-relay"],
        );
        assert.deepEqual(
          parseLauncherArgs(["--check", "--strategy", "backrun", "--orderflow-sources", "synth-relay"], {
            profileMode: "legacy",
            defaultProfile: "/tmp/p.json",
          }).selectedOptionalSources,
          ["synth-relay"],
        );
        const withCustom = loadLiveRunVictimGroups({ runsRoot, spec: runDir, victimMode: "bundled" });
        const customGroup = withCustom.groups.find((g) => g.victimTxHash.toLowerCase() === customHash);
        assert.ok(customGroup, "S04: replay must automatically discover newly registered 5th source shadow");
        assert.deepEqual(customGroup.channels, ["synth-relay"]);
      },
    );

    // S04 deliberate disconnect: omitting shadowLogFile/victimReplayChannel drops it from allowlist & replay discovery
    withScopedOrderflowSourceExtensions(
      [
        {
          id: "broken-relay",
          triggerToken: "broken-relay",
          requiredForStrategies: [],
          optionalForStrategies: ["backrun"],
        },
      ],
      () => {
        assert.equal(
          getLiveRunVictimShadowSpecs().some((s) => s.channel === "broken-relay"),
          false,
          "S04 disconnect: missing artifact mapping must fail shadow spec expectation",
        );
      },
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
