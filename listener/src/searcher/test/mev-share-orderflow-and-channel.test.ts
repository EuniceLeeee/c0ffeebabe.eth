import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AbiCoder, ethers, keccak256 } from "ethers";
import { COINBASE_TIPPER_RUNTIME_HEX } from "../../shared/coinbase-bribe.js";
import type { BuilderEvidence } from "../../shared/builder-observations.js";
import {
  assertMevShareSseEndpointAllowed,
  computeMevShareSingleTxMatchingHash,
  decodeMevShareLogsToStateDiff,
  discoverMevShareFramesFile,
  LIVE_MEV_SHARE_FRAMES_SCHEMA,
  LiveMevShareFrameRecorder,
  MevShareSseCollector,
  parseMevShareSsePayload,
  resolveRecordedMevShareHintForReplay,
  UNIV3_SWAP_TOPIC0,
  UNIV4_POOL_MANAGER_ADDRESS,
  UNIV4_SWAP_TOPIC0,
} from "../orderflow/mev-share-source.js";
import { createReplayDryRunBackrunChannel } from "../runtime/backrun-victim-runtime.js";
import {
  assertMevShareRelayEndpointAllowed,
  encodeMevShareWireReplacementUuid,
  MevShareExecutor,
} from "../execution/mev-share-channel.js";
import {
  classifyVictimOrderflowVisibility,
  indexOrderflowWindowFile,
  ObservedOrderflowJournal,
  orderflowSegmentBaseBlock,
  orderflowSegmentFileName,
  selectUnconsumedObservedVictimsForBlock,
} from "../orderflow/observed-orderflow-journal.js";
import {
  parseBackrunTriggerConfig,
  routeBackrunWaveBySource,
} from "../runtime/public-mempool-backrun-trigger.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";

const abi = AbiCoder.defaultAbiCoder();
const pad32 = (bi: bigint) => `0x${BigInt.asUintN(256, bi).toString(16).padStart(64, "0")}`;

test("MEV-Share physical endpoint allowlists block non-Flashbots hosts and plaintext HTTP", () => {
  assert.equal(
    assertMevShareSseEndpointAllowed("https://mev-share.flashbots.net").hostname,
    "mev-share.flashbots.net",
  );
  assert.throws(
    () => assertMevShareSseEndpointAllowed("http://mev-share.flashbots.net"),
    /isolation violation/,
  );
  assert.throws(
    () => assertMevShareSseEndpointAllowed("https://evil.example.com"),
    /isolation violation/,
  );

  assert.equal(
    assertMevShareRelayEndpointAllowed("https://relay.flashbots.net").hostname,
    "relay.flashbots.net",
  );
  assert.equal(
    assertMevShareRelayEndpointAllowed("https://rpc.buildernet.org").hostname,
    "rpc.buildernet.org",
  );
  assert.throws(
    () => assertMevShareRelayEndpointAllowed("https://us.rpc.titanbuilder.xyz"),
    /isolation violation/,
  );
  assert.throws(
    () => assertMevShareRelayEndpointAllowed("http://relay.flashbots.net"),
    /isolation violation/,
  );
});

test("decodeMevShareLogsToStateDiff decodes UniV3 + UniV4 Swap logs, last-log-wins, skips (0,0) custom hooks, and blocks protected addresses", () => {
  const v3Pool = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
  const senderTopic = pad32(0x1111n);
  const recipientTopic = pad32(0x2222n);

  const sqrtP1 = 15111222333444555666777888n;
  const liq1 = 987654321000000000n;
  const tick1 = -198450n;

  const sqrtP2 = 15200000000000000000000000n;
  const liq2 = 999999999000000000n;
  const tick2 = -198430n;

  const mkV3Data = (sq: bigint, l: bigint, tk: bigint) =>
    abi.encode(["int256", "int256", "uint160", "uint128", "int24"], [-1000n, 2000n, sq, l, tk]);

  const v4PoolId = "0x5eb3f022384914ba0ce8ecc139585db97d295c4df39ff7b9e2ef314321e8ef36";
  const v4CustomHookPoolId = "0xa9b9a549a6f77fbd4ab1280351cddb3fa42e9e1fd5126d5dfa994abb8bc20660";
  const v4SqrtP = 79228162514264337593543950336n; // 2^96
  const v4Liq = 123456789012345678n;
  const v4Tick = -266n;
  const v4Fee = 5000n;

  const v4StandardData = abi.encode(
    ["int128", "int128", "uint160", "uint128", "int24", "uint24"],
    [-500n, 505n, v4SqrtP, v4Liq, v4Tick, v4Fee],
  );
  const v4ZeroHookData = abi.encode(
    ["int128", "int128", "uint160", "uint128", "int24", "uint24"],
    [0n, 0n, 0n, 0n, 0n, 0n],
  );

  const protectedPool = "0x3333333333333333333333333333333333333333";

  const decoded = decodeMevShareLogsToStateDiff(
    [
      // First swap on v3Pool (superseded by second swap below)
      { address: v3Pool, topics: [UNIV3_SWAP_TOPIC0, senderTopic, recipientTopic], data: mkV3Data(sqrtP1, liq1, tick1) },
      // Second swap on v3Pool (must win!)
      { address: v3Pool, topics: [UNIV3_SWAP_TOPIC0, senderTopic, recipientTopic], data: mkV3Data(sqrtP2, liq2, tick2) },
      // Protected address must be stripped by state-diff sanitizer
      { address: protectedPool, topics: [UNIV3_SWAP_TOPIC0, senderTopic, recipientTopic], data: mkV3Data(sqrtP2, liq2, tick2) },
      // Standard V4 pool swap
      { address: UNIV4_POOL_MANAGER_ADDRESS, topics: [UNIV4_SWAP_TOPIC0, v4PoolId, senderTopic], data: v4StandardData },
      // Custom-hook (0,0) V4 swap with sqrtPriceX96=0 must be skipped
      { address: UNIV4_POOL_MANAGER_ADDRESS, topics: [UNIV4_SWAP_TOPIC0, v4CustomHookPoolId, senderTopic], data: v4ZeroHookData },
    ],
    [protectedPool],
  );

  assert.equal(decoded.stateDiff[protectedPool], undefined);
  assert.equal(decoded.slotCount, 4);

  const expectedV3Slot0 = pad32(
    (1n << 240n) |
      (1n << 216n) |
      (1n << 200n) |
      (BigInt.asUintN(24, tick2) << 160n) |
      sqrtP2,
  );
  assert.equal(decoded.stateDiff[v3Pool]?.[pad32(0n)], expectedV3Slot0);
  assert.equal(decoded.stateDiff[v3Pool]?.[pad32(4n)], pad32(liq2));

  const v4BaseSlot = BigInt(keccak256(abi.encode(["bytes32", "uint256"], [v4PoolId, 6n])));
  const expectedV4Slot0 = pad32(
    ((v4Fee & 0xffffffn) << 208n) | (BigInt.asUintN(24, v4Tick) << 160n) | v4SqrtP,
  );
  assert.equal(decoded.stateDiff[UNIV4_POOL_MANAGER_ADDRESS]?.[pad32(v4BaseSlot)], expectedV4Slot0);
  assert.equal(decoded.stateDiff[UNIV4_POOL_MANAGER_ADDRESS]?.[pad32(v4BaseSlot + 3n)], pad32(v4Liq));

  const skippedBaseSlot = BigInt(keccak256(abi.encode(["bytes32", "uint256"], [v4CustomHookPoolId, 6n])));
  assert.equal(decoded.stateDiff[UNIV4_POOL_MANAGER_ADDRESS]?.[pad32(skippedBaseSlot)], undefined);
});

test("MevShareSseCollector streams chunked SSE frames, deduplicates hashes, records frames, and shuts down cleanly", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "mev-share-sse-"));
  const hash1 = "0x" + "a1".repeat(32);
  const hash2 = "0x" + "b2".repeat(32);

  const sseServer = createServer((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(":ping\n\n");
    const ev1 = JSON.stringify({
      hash: hash1,
      logs: [{ address: "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640", topics: [UNIV3_SWAP_TOPIC0], data: "0x" }],
      txs: [],
    });
    // Intentionally split across two writes mid-JSON
    res.write(`data: ${ev1.slice(0, 35)}`);
    setTimeout(() => {
      res.write(`${ev1.slice(35)}\n\n`);
      // Duplicate hash1 must be ignored
      res.write(`data: ${ev1}\n\n`);
      // Second distinct hint
      res.write(`data: ${JSON.stringify({ hash: hash2, logs: [], txs: [{ to: "0x1111111111111111111111111111111111111111", functionSelector: "0x128acb08", callData: "0x128acb0800" }] })}\n\n`);
    }, 15);
  });

  await new Promise<void>((resolve) => sseServer.listen(0, "127.0.0.1", () => resolve()));
  const port = (sseServer.address() as { port: number }).port;

  try {
    const received: string[] = [];
    const journalEvents: { kind: string; source: string; hash: string }[] = [];
    const collector = new MevShareSseCollector({
      sseUrl: `http://127.0.0.1:${port}/sse`,
      allowLocalhostForTests: true,
      onOrderflowObserved: (ev) => {
        if (ev.kind === "tx_admitted" || ev.kind === "tx_filtered_drop") {
          journalEvents.push({ kind: ev.kind, source: ev.source, hash: ev.txHash });
        }
      },
    });

    const recorder = new LiveMevShareFrameRecorder({
      filePath: join(tmp, "mev-share-frames.jsonl"),
      maxFramesPerBlock: 1,
    });

    await new Promise<void>((resolve) => {
      collector.onHint((ev) => {
        received.push(ev.hash);
        collector.recordOrderflowDecision(ev.hash, ev.logs.length > 0, ev.logs.length > 0 ? "none" : "unmatched_address");
        recorder.recordFrame({
          targetBlock: 26660001,
          parentBlockHash: "0x" + "cc".repeat(32),
          event: ev,
          triggeredEdgeIds: ["edge-1"],
        });
        if (received.length === 2) resolve();
      });
      void collector.start();
    });

    assert.deepEqual(received, [hash1, hash2]);
    assert.equal(collector.duplicateDropped, 1);
    assert.deepEqual(journalEvents, [
      { kind: "tx_admitted", source: "mev-share", hash: hash1 },
      { kind: "tx_filtered_drop", source: "mev-share", hash: hash2 },
    ]);

    // Frame recorder enforced maxFramesPerBlock=1 and wrote clean schema without URLs
    assert.equal(recorder.recordedFrames, 1);
    assert.equal(recorder.droppedBlockCap, 1);
    const onDisk = readFileSync(join(tmp, "mev-share-frames.jsonl"), "utf8").trim();
    assert.ok(!onDisk.includes("127.0.0.1"));
    const parsedFrame = JSON.parse(onDisk) as Record<string, unknown>;
    assert.equal(parsedFrame.schema, LIVE_MEV_SHARE_FRAMES_SCHEMA);
    assert.equal(parsedFrame.hash, hash1);

    await collector.stop();
  } finally {
    sseServer.closeAllConnections?.();
    await new Promise<void>((resolve) => sseServer.close(() => resolve()));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("ObservedOrderflowJournal encodes/decodes source=mev-share (code 4) and head extFlags", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "mev-share-ofj-"));
  try {
    const journal = new ObservedOrderflowJournal({ directory: tmp });
    const headHash = "0x" + "12".repeat(32);
    const nextHeadHash = "0x" + "34".repeat(32);
    const hintHash = "0x" + "9f".repeat(32);

    journal.recordHeadObserved({
      headBlock: 200,
      blockHash: headHash,
      seenAtMs: 1_000,
      flags: {
        mevBlockerConnected: true,
        publicMempoolConnected: true,
        publicMempoolSpan2: false,
        mevBlockerSpan2: true,
        servoConnected: true,
        servoSpan2: false,
        mevShareConnected: true,
        mevShareSpan2: true,
      },
    });
    journal.recordTxEvent(200, {
      kind: "tx_admitted",
      source: "mev-share",
      txHash: hintHash,
      dropReason: "none",
      seenAtMs: 1_050,
    });
    journal.recordHeadObserved({
      headBlock: 201,
      blockHash: nextHeadHash,
      seenAtMs: 2_000,
      flags: {
        mevBlockerConnected: true,
        publicMempoolConnected: true,
        publicMempoolSpan2: false,
        mevBlockerSpan2: true,
        servoConnected: true,
        servoSpan2: false,
        mevShareConnected: true,
        mevShareSpan2: true,
      },
    });
    const closeReceipt = await journal.close();
    assert.equal(closeReceipt.clean, true);

    const segPath = join(tmp, orderflowSegmentFileName(orderflowSegmentBaseBlock(200)));
    const indexed = indexOrderflowWindowFile(segPath);

    const vis = classifyVictimOrderflowVisibility(indexed, 201, hintHash);
    assert.equal(vis.status, "SEEN_ADMITTED");
    assert.equal(vis.source, "mev-share");

    // Span=2 covers block 202 from head 200
    const unconsumed202 = selectUnconsumedObservedVictimsForBlock({
      windowIndex: indexed,
      targetBlock: 202,
    });
    assert.equal(unconsumed202.length, 1);
    assert.equal(unconsumed202[0]?.source, "mev-share");
    assert.equal(unconsumed202[0]?.txHash, hintHash);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("MevShareExecutor signs mev_sendBundle with X-Flashbots-Signature, emits BuilderEvidence + shadow log, and enforces safety gates", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "mev-share-exec-"));
  chmodSync(tmp, 0o700);
  const wallet = new ethers.Wallet("0x" + "55".repeat(32));
  const executorAddr = "0x23EcDaAF655Ac720220B470aDD210138c6Fa45b9";
  const permitPath = join(tmp, "permit.json");
  const shadowPath = join(tmp, "backrun-mev-share-shadow.jsonl");
  const victimHash = "0x" + "ab".repeat(32);
  const headHash = "0x" + "cd".repeat(32);

  const writePermit = (status: "active" | "pending") => {
    writeFileSync(
      permitPath,
      JSON.stringify({
        schemaVersion: 1,
        runId: "run-mev-share-test",
        mode: "backrun",
        profitMode: "positive-ev",
        chainId: 1,
        wallet: wallet.address,
        executor: executorAddr,
        status,
        firstTargetBlock: 100,
        lastTargetBlock: 199,
        maxBlocks: 100,
        startedAtMs: Date.now() - 1000,
        deadlineAtMs: Date.now() + 60_000,
        validUntilMs: Date.now() + 10_000,
        baselineBalanceWei: "100000000000000000",
        minimumBalanceWei: "50000000000000000",
        maxWalletWei: "200000000000000000",
      }),
      { mode: 0o600 },
    );
    chmodSync(permitPath, 0o600);
  };
  writePermit("active");

  const prevPermitPath = process.env.SEARCHER_LIVE_SESSION_PATH;
  const prevPermitId = process.env.SEARCHER_LIVE_SESSION_ID;
  process.env.SEARCHER_LIVE_SESSION_PATH = permitPath;
  process.env.SEARCHER_LIVE_SESSION_ID = "run-mev-share-test";

  const receivedRequests: { headers: Record<string, string | string[] | undefined>; rawBody: string }[] = [];
  const relayServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      receivedRequests.push({
        headers: req.headers,
        rawBody: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bundleHash: "0x" + "ee".repeat(32) } }));
    });
  });
  await new Promise<void>((resolve) => relayServer.listen(0, "127.0.0.1", () => resolve()));
  const relayPort = (relayServer.address() as { port: number }).port;

  try {
    const evidenceRows: BuilderEvidence[] = [];
    const exec = new MevShareExecutor({
      relayUrl: `http://127.0.0.1:${relayPort}`,
      allowLocalhostForTests: true,
      dryRun: false,
      allowLiveSubmission: true,
      signerPrivateKey: wallet.privateKey,
      executorAddress: executorAddr,
      shadowLogPath: shadowPath,
      minNetProfitWei: 1_000_000_000_000n,
      profitMode: "positive-ev",
      evidence: (row) => evidenceRows.push(row),
      provider: {
        getBalance: async () => 100_000_000_000_000_000n,
        getCode: async () => COINBASE_TIPPER_RUNTIME_HEX,
      },
      getOwnerNonce: async () => 7,
      getOwnerBalanceWei: async () => 100_000_000_000_000_000n,
      getCurrentHead: () => ({ number: 100, hash: headHash }),
      resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
    });

    const mkWave = (bidWei: bigint, source: BackrunEvaluatedWave["victimSource"] = "mev-share"): BackrunEvaluatedWave => ({
      wave: 1,
      victimTxHash: victimHash,
      victimSource: source,
      targetBlock: 101,
      parentBlockHash: headHash,
      originHeadNumber: 100,
      replacementUuid: `${victimHash}:101`,
      executeCalldataHex: "0x12345678",
      amountInWeth: 100_000_000_000_000_000n,
      expectedGrossProfitWeth: 1_000_000_000_000_000n,
      expectedBaseGasCostWei: 100_000_000_000_000n,
      coinbaseBidWei: bidWei,
      expectedNetProfitWei: 1_000_000_000_000_000n - 100_000_000_000_000n - bidWei,
      nextBaseFeePerGas: 1_000_000_000n,
      gasUsed: 100_000n,
      edgeIds: ["edge-v3-1", "edge-v4-2"],
      profitToken: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
      expectedGrossProfitRaw: 1_000_000_000_000_000n,
      bribeMode: "gas-priority-fee",
      evalMs: 41.2,
    });

    // Cross-source wave must fail closed
    await assert.rejects(
      () => exec.submitEvaluatedWave(mkWave(800_000_000_000_000n, "servo")),
      /isolation violation/,
    );

    const res = await exec.submitEvaluatedWave(mkWave(800_000_000_000_000n));
    assert.equal(res.accepted, true);
    assert.equal(res.bundleHash, "0x" + "ee".repeat(32));
    assert.equal(receivedRequests.length, 1);

    // Verify X-Flashbots-Signature recovers wallet.address over ethers.id(rawBody)
    const req0 = receivedRequests[0]!;
    const sigHeader = String(req0.headers["x-flashbots-signature"] ?? "");
    const [addrPart, sigPart] = sigHeader.split(":");
    assert.equal(addrPart?.toLowerCase(), wallet.address.toLowerCase());
    assert.equal(
      ethers.verifyMessage(ethers.id(req0.rawBody), sigPart!).toLowerCase(),
      wallet.address.toLowerCase(),
    );

    const rpcPayload = JSON.parse(req0.rawBody) as {
      method: string;
      params: [{ version: string; inclusion: { block: string; maxBlock: string }; body: unknown[] }];
    };
    assert.equal(rpcPayload.method, "mev_sendBundle");
    assert.equal(rpcPayload.params[0].version, "v0.1");
    assert.deepEqual(rpcPayload.params[0].inclusion, { block: "0x65", maxBlock: "0x65" });
    assert.equal(rpcPayload.params[0].body.length, 2);
    assert.deepEqual(rpcPayload.params[0].body[0], { hash: victimHash });
    assert.equal((rpcPayload.params[0].body[1] as { canRevert: boolean }).canRevert, false);

    // Verify all Evidence rows (events.jsonl) & shadow JSONL
    assert.ok(evidenceRows.some((r) => r.type === "submission_fee_parameters"));
    assert.ok(evidenceRows.some((r) => r.type === "submission_transaction"));
    assert.ok(
      evidenceRows.some(
        (r) => r.type === "builder_request" && r.builder === "flashbots-mev-share" && r.method === "mev_sendBundle",
      ),
    );
    const shadowRow = JSON.parse(readFileSync(shadowPath, "utf8").trim()) as Record<string, unknown>;
    assert.equal(shadowRow.source, "mev-share");
    assert.equal(shadowRow.victimTxHash, victimHash);
    assert.equal(shadowRow.bundleHash, "0x" + "ee".repeat(32));
    assert.equal(shadowRow.wireReplacementUuid, encodeMevShareWireReplacementUuid(`${victimHash}:101`));

    // Non-improving replacement bid is rejected without network call
    const nonImproving = await exec.submitEvaluatedWave(mkWave(800_000_000_000_000n));
    assert.equal(nonImproving.accepted, false);
    assert.equal(nonImproving.rejectedReason, "non_improving_replacement_bid");
    assert.equal(receivedRequests.length, 1);

    // Inactive permit fails closed with zero HTTP calls
    writePermit("pending");
    await assert.rejects(
      () => exec.submitEvaluatedWave(mkWave(850_000_000_000_000n)),
      /bounded-live:inactive/,
    );
    assert.equal(receivedRequests.length, 1);
  } finally {
    if (prevPermitPath === undefined) delete process.env.SEARCHER_LIVE_SESSION_PATH;
    else process.env.SEARCHER_LIVE_SESSION_PATH = prevPermitPath;
    if (prevPermitId === undefined) delete process.env.SEARCHER_LIVE_SESSION_ID;
    else process.env.SEARCHER_LIVE_SESSION_ID = prevPermitId;
    relayServer.closeAllConnections?.();
    await new Promise<void>((resolve) => relayServer.close(() => resolve()));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseBackrunTriggerConfig and routeBackrunWaveBySource support mev-share", async () => {
  const cfg = parseBackrunTriggerConfig("mev-blocker,public-mempool,builder-state-stream,servo,mev-share");
  assert.equal(cfg.mevShare, true);
  assert.equal(cfg.servo, true);
  assert.equal(cfg.mode, "mev-blocker,public-mempool,builder-state-stream,servo,mev-share");

  let routedHash = "";
  await routeBackrunWaveBySource({
    tx: {
      source: "mev-share",
      receivedAtMs: 1,
      hash: "0x" + "77".repeat(32),
      from: "0x" + "11".repeat(20),
      to: null,
      data: "0x",
      value: "0x0",
      gas: "0x0",
      nonce: "0x0",
    },
    wave: {
      wave: 1,
      victimTxHash: "0x" + "77".repeat(32),
      victimSource: "mev-share",
    } as BackrunEvaluatedWave,
    mevShareExecutor: {
      submitEvaluatedWave: async (w) => {
        routedHash = w.victimTxHash;
        return { mode: "dry-run", accepted: true, replacementUuid: "u", targetBlock: 1 };
      },
    },
  });
  assert.equal(routedHash, "0x" + "77".repeat(32));
});

test("resolveRecordedMevShareHintForReplay enforces (targetBlock, parentBlockHash, hintHash) alignment and createReplayDryRunBackrunChannel supports mev-share", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "mev-share-replay-unit-"));
  try {
    const logsDir = join(tmp, "logs");
    const framesPath = join(logsDir, "mev-share-frames.jsonl");
    const hash = "0x" + "ab".repeat(32);
    const parentGood = "0x" + "12".repeat(32);
    const parentFork = "0x" + "34".repeat(32);
    const pool = "0x" + "ca".repeat(20);
    const logs = [
      {
        address: pool,
        topics: [UNIV3_SWAP_TOPIC0, "0x" + "01".repeat(32), "0x" + "02".repeat(32)],
        data: abi.encode(
          ["int256", "int256", "uint160", "uint128", "int24"],
          [-1000n, 2000n, 2n ** 96n, 1_100_000n, 0n],
        ),
      },
    ];
    const rec = new LiveMevShareFrameRecorder({ filePath: framesPath });
    assert.equal(
      rec.recordFrame({
        targetBlock: 26640810,
        parentBlockHash: parentGood,
        event: { hash, logs, txs: [], receivedAtMs: 1100 },
        triggeredEdgeIds: ["edge:v3"],
      }),
      true,
    );

    assert.equal(discoverMevShareFramesFile([tmp]), framesPath);

    const matched = resolveRecordedMevShareHintForReplay({
      candidatePaths: [tmp],
      targetBlock: 26640810,
      expectedParentBlockHash: parentGood,
      hintHash: hash,
    });
    assert.equal(matched.status, "MATCHED");
    assert.equal(matched.frame?.hash, hash);
    assert.equal(decodeMevShareLogsToStateDiff(matched.frame!.logs, []).slotCount, 2);

    const forkMismatch = resolveRecordedMevShareHintForReplay({
      framesFilePath: framesPath,
      targetBlock: 26640810,
      expectedParentBlockHash: parentFork,
      hintHash: hash,
    });
    assert.equal(forkMismatch.status, "FRAME_MISMATCH");
    assert.equal(forkMismatch.frame, null);

    const missing = resolveRecordedMevShareHintForReplay({
      candidatePaths: [join(tmp, "empty-dir")],
      targetBlock: 26640810,
      expectedParentBlockHash: parentGood,
      hintHash: hash,
    });
    assert.equal(missing.status, "MISSING_FRAME");
    assert.equal(missing.frame, null);

    const shadowPath = join(tmp, "mev-share-dryrun.jsonl");
    const wave: BackrunEvaluatedWave = {
      wave: 1,
      expectedNetProfitWei: 555n,
      expectedGrossProfitWeth: 100_000_000_000_555n,
      expectedBaseGasCostWei: 50_000_000_000_000n,
      targetBlock: 26640810,
      victimTxHash: hash,
      victimSource: "mev-share",
      replacementUuid: "replay-unit-555",
      amountInWeth: 10_000_000_000_000_000n,
      coinbaseBidWei: 50_000_000_000_000n,
      gasUsed: 50_000n,
      calldata: "0x1234",
      executeCalldataHex: "0x1234",
      sweepCalldataHex: "0x1234",
      nextBaseFeePerGas: 1_000_000_000n,
      bribeMode: "coinbase-transfer",
      edgeIds: ["edge:v3"],
      evalMs: 5,
    };

    const chAccept = createReplayDryRunBackrunChannel({
      channel: "mev-share",
      env: { SEARCHER_BACKRUN_MIN_NET_WEI: "555" },
      replayMode: "production",
      shadowLogPath: shadowPath,
      executorAddress: "0x" + "96".repeat(20),
      resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false, slotKind: "swap" }),
    });
    const resAccept = await chAccept.submitWave(wave, undefined, [hash]);
    assert.equal(resAccept.mode, "dry-run");
    assert.equal(resAccept.accepted, true);
    assert.equal(resAccept.channel, "mev-share");
    assert.equal(chAccept.dryRunBundles.length, 1);

    const chReject = createReplayDryRunBackrunChannel({
      channel: "mev-share",
      env: { SEARCHER_BACKRUN_MIN_NET_WEI: "556" },
      replayMode: "production",
      shadowLogPath: shadowPath,
      executorAddress: "0x" + "96".repeat(20),
      resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false, slotKind: "swap" }),
    });
    const resReject = await chReject.submitWave(wave, undefined, [hash]);
    assert.equal(resReject.mode, "dry-run");
    assert.equal(resReject.accepted, false);
    assert.equal(resReject.rejectedReason, "net_profit_below_min_threshold");
    assert.equal(chReject.dryRunBundles.length, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("P0-2: MEV-Share Evidence maps official single-tx MatchingHash=keccak256(txHash) and disclosed txs[].hash consistently across Live write, journal lookup, and frame replay", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "mev-share-identity-p0-2-"));
  try {
    // 1) Official Flashbots mev-share-node single-tx rule: MatchingHash = keccak256(onChainTxHash).
    const onChainSingleTxHash = "0xd2d662b8aa0e8d86ea75d363522c9ede42ef538ae353da564d501c044a885293";
    const expectedMatchingHash = "0x90b4f5664cc201c3aa112d6bb2fa414c4aee10f00994692b282c1d14a1db6e4d";
    assert.equal(computeMevShareSingleTxMatchingHash(onChainSingleTxHash), expectedMatchingHash);

    // 2) Disclosed txs[].hash in SSE payload (e.g. bundle) is preserved instead of dropped.
    const bundleMatchingHash = "0x" + "7e".repeat(32);
    const bundleChildTxHash = "0x" + "8f".repeat(32);
    const pool = "0x" + "ca".repeat(20);
    const swapLog = {
      address: pool,
      topics: [UNIV3_SWAP_TOPIC0, "0x" + "01".repeat(32), "0x" + "02".repeat(32)],
      data: abi.encode(
        ["int256", "int256", "uint160", "uint128", "int24"],
        [-1000n, 2000n, 2n ** 96n, 1_100_000n, 0n],
      ),
    };
    const parsedSingle = parseMevShareSsePayload(
      JSON.stringify({ hash: expectedMatchingHash, logs: [swapLog], txs: [] }),
      1100,
    )!;
    assert.equal(parsedSingle.hash, expectedMatchingHash);

    const parsedBundle = parseMevShareSsePayload(
      JSON.stringify({
        hash: bundleMatchingHash,
        logs: [swapLog],
        txs: [{ hash: bundleChildTxHash, to: pool, functionSelector: "0x128acb08" }],
      }),
      1150,
    )!;
    assert.equal(parsedBundle.hash, bundleMatchingHash);
    assert.equal(parsedBundle.txs[0]?.hash, bundleChildTxHash);

    // 3) Live writes both MatchingHash (single-tx) and MatchingHash+txs[].hash (bundle) via collector + frame recorder.
    const journalDir = join(tmp, "journal");
    const framesPath = join(tmp, "logs", "mev-share-frames.jsonl");
    const targetBlock = 26656516;
    const parentHash = "0x" + "12".repeat(32);
    const targetHash = "0x" + "34".repeat(32);

    const journal = new ObservedOrderflowJournal({ directory: journalDir, runId: "p0-2-test" });
    journal.recordHeadObserved({
      headBlock: targetBlock - 1,
      blockHash: parentHash,
      seenAtMs: 1000,
      flags: { mevBlockerConnected: false, publicMempoolConnected: false, publicMempoolSpan2: false, mevBlockerSpan2: false, mevShareConnected: true },
    });
    const collector = new MevShareSseCollector({
      sseUrl: "http://127.0.0.1:19999",
      allowLocalhostForTests: true,
      onOrderflowObserved: (ev) => journal.recordTxEvent(targetBlock - 1, { ...ev, seenAtMs: 1100 }),
    });
    collector.recordOrderflowDecision(parsedSingle, true, "none");
    collector.recordOrderflowDecision(parsedBundle, true, "none");
    journal.recordHeadObserved({
      headBlock: targetBlock,
      blockHash: targetHash,
      seenAtMs: 2000,
      flags: { mevBlockerConnected: false, publicMempoolConnected: false, publicMempoolSpan2: false, mevBlockerSpan2: false, mevShareConnected: true },
    });
    await journal.close();

    const frameRec = new LiveMevShareFrameRecorder({ filePath: framesPath });
    frameRec.recordFrame({ targetBlock, parentBlockHash: parentHash, event: parsedSingle, triggeredEdgeIds: ["e1"] });
    frameRec.recordFrame({ targetBlock, parentBlockHash: parentHash, event: parsedBundle, triggeredEdgeIds: ["e1"] });

    const segFile = join(journalDir, orderflowSegmentFileName(orderflowSegmentBaseBlock(targetBlock - 1)));
    const idx = indexOrderflowWindowFile(segFile);
    assert.ok(idx, "journal window must index");

    // 4a) Single-tx: BOTH MatchingHash AND on-chain txHash resolve SEEN_ADMITTED (mev-share) + MATCHED frame,
    // while matched frame preserves MatchingHash (`expectedMatchingHash`) for submission.
    for (const qHash of [expectedMatchingHash, onChainSingleTxHash]) {
      const vis = classifyVictimOrderflowVisibility(idx, targetBlock, qHash, { expectedParentBlockHash: parentHash });
      assert.equal(vis.txVisibilityStatus, "SEEN_ADMITTED", `single-tx journal lookup failed for ${qHash}`);
      assert.equal(vis.source, "mev-share");
      const frameMatch = resolveRecordedMevShareHintForReplay({
        framesFilePath: framesPath,
        targetBlock,
        expectedParentBlockHash: parentHash,
        hintHash: qHash,
      });
      assert.equal(frameMatch.status, "MATCHED", `single-tx frame lookup failed for ${qHash}`);
      assert.equal(frameMatch.frame?.hash, expectedMatchingHash, "submission MatchingHash must be preserved");
    }

    // 4b) Bundle with disclosed txs[].hash: BOTH bundleMatchingHash AND on-chain child txHash resolve identically.
    for (const qHash of [bundleMatchingHash, bundleChildTxHash]) {
      const vis = classifyVictimOrderflowVisibility(idx, targetBlock, qHash, { expectedParentBlockHash: parentHash });
      assert.equal(vis.txVisibilityStatus, "SEEN_ADMITTED", `bundle journal lookup failed for ${qHash}`);
      assert.equal(vis.source, "mev-share");
      const frameMatch = resolveRecordedMevShareHintForReplay({
        framesFilePath: framesPath,
        targetBlock,
        expectedParentBlockHash: parentHash,
        hintHash: qHash,
      });
      assert.equal(frameMatch.status, "MATCHED", `bundle frame lookup failed for ${qHash}`);
      assert.equal(frameMatch.frame?.hash, bundleMatchingHash, "bundle submission MatchingHash must be preserved");
    }

    // 4c) Negative: non-mev-share record at MatchingHash is NEVER matched when querying an unrelated on-chain hash.
    const pubJournalDir = join(tmp, "pub-journal");
    const pubJournal = new ObservedOrderflowJournal({ directory: pubJournalDir, runId: "p0-2-neg" });
    pubJournal.recordHeadObserved({
      headBlock: targetBlock - 1,
      blockHash: parentHash,
      seenAtMs: 1000,
      flags: { mevBlockerConnected: false, publicMempoolConnected: true, publicMempoolSpan2: false, mevBlockerSpan2: false },
    });
    pubJournal.recordTxEvent(targetBlock - 1, {
      kind: "tx_admitted",
      source: "public-mempool",
      txHash: expectedMatchingHash,
      dropReason: "none",
      seenAtMs: 1100,
    });
    pubJournal.recordHeadObserved({
      headBlock: targetBlock,
      blockHash: targetHash,
      seenAtMs: 2000,
      flags: { mevBlockerConnected: false, publicMempoolConnected: true, publicMempoolSpan2: false, mevBlockerSpan2: false },
    });
    await pubJournal.close();
    const pubIdx = indexOrderflowWindowFile(join(pubJournalDir, orderflowSegmentFileName(orderflowSegmentBaseBlock(targetBlock - 1))));
    const negVis = classifyVictimOrderflowVisibility(pubIdx, targetBlock, onChainSingleTxHash, { expectedParentBlockHash: parentHash });
    assert.equal(negVis.txVisibilityStatus, "NOT_SEEN_IN_WINDOW", "derived MatchingHash fallback must be strictly scoped to source=mev-share");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
