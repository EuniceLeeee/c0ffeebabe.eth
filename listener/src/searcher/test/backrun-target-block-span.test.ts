import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { buildExecuteCalldata } from "../../shared/executor/botvm-executor.js";
import type { BuilderBundlePayload, BuilderEndpoint } from "../../submitter.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import { backrunTargets } from "../execution/backrun-targets.js";
import {
  BuilderBundleExecutor,
  type BuilderBundleTransport,
} from "../execution/builder-bundle-channel.js";
import {
  backrunPolicy,
  DEFAULT_VICTIM_BACKRUN_TARGET_BLOCK_SPAN,
  normalizeBackrunTargetBlockSpan,
  parseBackrunTargetBlockSpanEnv,
  resolveBackrunChannelConfig,
  type BackrunTargetBlockSpan,
} from "../execution/execution-core.js";
import {
  MevBlockerExecutor,
  type MevBlockerBundleTransport,
} from "../execution/mev-blocker-channel.js";
import {
  MevShareExecutor,
  type MevShareSendBundleParams,
} from "../execution/mev-share-channel.js";
import {
  ServoExecutor,
  type ServoBundleTransport,
} from "../execution/servo-channel.js";
import { createReplayDryRunBackrunChannel } from "../runtime/backrun-victim-runtime.js";
import { parsePublicMempoolTriggerEnv } from "../runtime/public-mempool-backrun-trigger.js";

const WETH = ADDR.WETH.toLowerCase();
const EXECUTOR = "0x9999999999999999999999999999999999999999";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function makeWave(overrides: Partial<BackrunEvaluatedWave> = {}): BackrunEvaluatedWave {
  const baseFee0 = overrides.nextBaseFeePerGas ?? 1_000_000_000n;
  const gasUsed = overrides.gasUsed ?? 300_000n;
  const baseCost0 = overrides.expectedBaseGasCostWei ?? gasUsed * baseFee0;
  const gross = overrides.expectedGrossProfitWeth ?? 2_000_000_000_000_000n;
  const bid0 = overrides.coinbaseBidWei ?? ((gross - baseCost0) * 9500n) / 10_000n;
  const net0 = overrides.expectedNetProfitWei ?? gross - baseCost0 - bid0;
  const victimHash = overrides.victimTxHash ?? "0x" + "ab".repeat(32);
  const targetBlock = overrides.targetBlock ?? 26_685_416;

  return {
    wave: 1,
    victimTxHash: victimHash,
    victimSource: "mev-blocker",
    targetBlock,
    originHeadNumber: targetBlock - 1,
    parentBlockHash: "0x" + "cd".repeat(32),
    replacementUuid: `${victimHash}:${targetBlock}`,
    edgeIds: ["edge:span-test-1", "edge:span-test-2"],
    amountInWeth: 10n ** 18n,
    profitToken: WETH,
    expectedGrossProfitRaw: gross,
    bribeMode: "coinbase-transfer",
    maxPriorityFeePerGas: 0n,
    fastV3SweepSupported: true,
    preWethBalance: 1n,
    executeCalldataHex: buildExecuteCalldata(new Uint8Array([0x00])),
    sweepCalldataHex: buildExecuteCalldata(new Uint8Array([0x00])),
    expectedGrossProfitWeth: gross,
    expectedBaseGasCostWei: baseCost0,
    coinbaseBidWei: bid0,
    expectedNetProfitWei: net0,
    gasUsed,
    nextBaseFeePerGas: baseFee0,
    evalMs: 12,
    ...overrides,
  };
}

test("1. Default env resolves targetBlockSpan=3 across ALL 4 victim backrun channels while state-stream stays locked at 1", () => {
  assert.equal(DEFAULT_VICTIM_BACKRUN_TARGET_BLOCK_SPAN, 3);

  const policy = backrunPolicy({});
  assert.equal(policy.publicMempoolTargetBlockSpan, 3);
  assert.equal(policy.mevBlockerTargetBlockSpan, 3);
  assert.equal(policy.servoTargetBlockSpan, 3);
  assert.equal(policy.mevShareTargetBlockSpan, 3);

  for (const channel of ["public-mempool", "builder", "mev-blocker", "servo", "mev-share"] as const) {
    const resolved = resolveBackrunChannelConfig({ channel, env: {} });
    assert.equal(resolved.targetBlockSpan, 3, `${channel} must default to targetBlockSpan=3`);
    assert.equal(resolved.policySource, "production-env");
  }

  // state-stream is ALWAYS strictly locked to 1 regardless of global, recorded, or diagnostic overrides.
  assert.equal(
    resolveBackrunChannelConfig({ channel: "state-stream", env: {} }).targetBlockSpan,
    1,
  );
  assert.equal(
    resolveBackrunChannelConfig({
      channel: "state-stream",
      env: { SEARCHER_BACKRUN_TARGET_BLOCK_SPAN: "3" },
      recordedTargetBlockSpan: 3,
      replayMode: "diagnostic",
      diagnosticOverrides: { targetBlockSpan: 3 },
    }).targetBlockSpan,
    1,
    "state-stream must stay strictly locked at targetBlockSpan=1",
  );

  // parsePublicMempoolTriggerEnv inherits the unified default span=3.
  const pubSettings = parsePublicMempoolTriggerEnv({
    env: {},
    rpcUrl: "http://127.0.0.1:8545",
  });
  assert.equal(pubSettings.targetBlockSpan, 3);
});

test("2. normalizeBackrunTargetBlockSpan, parseBackrunTargetBlockSpanEnv, global fallback, per-channel override, and invalid throws", () => {
  assert.equal(normalizeBackrunTargetBlockSpan(1), 1);
  assert.equal(normalizeBackrunTargetBlockSpan(2), 2);
  assert.equal(normalizeBackrunTargetBlockSpan(3), 3);
  assert.equal(normalizeBackrunTargetBlockSpan(undefined), 1);
  assert.equal(normalizeBackrunTargetBlockSpan(0), 1);
  assert.equal(normalizeBackrunTargetBlockSpan(4), 1);
  assert.equal(normalizeBackrunTargetBlockSpan("3"), 1);
  assert.equal(normalizeBackrunTargetBlockSpan(Number.NaN, 3), 3);
  assert.equal(normalizeBackrunTargetBlockSpan(99, 2), 2);

  assert.equal(parseBackrunTargetBlockSpanEnv(undefined, "TEST_ENV"), 3);
  assert.equal(parseBackrunTargetBlockSpanEnv("", "TEST_ENV"), 3);
  assert.equal(parseBackrunTargetBlockSpanEnv("   ", "TEST_ENV", 2), 2);
  assert.equal(parseBackrunTargetBlockSpanEnv("1", "TEST_ENV"), 1);
  assert.equal(parseBackrunTargetBlockSpanEnv(" 2 ", "TEST_ENV"), 2);
  assert.equal(parseBackrunTargetBlockSpanEnv("3", "TEST_ENV"), 3);
  for (const bad of ["0", "4", "abc", "-1", "1.5"]) {
    assert.throws(
      () => parseBackrunTargetBlockSpanEnv(bad, "TEST_ENV"),
      /invalid backrun target block span: TEST_ENV/,
    );
  }

  // Global SEARCHER_BACKRUN_TARGET_BLOCK_SPAN=2 applies uniformly to all 4 victim channels.
  const globalSpan2 = backrunPolicy({ SEARCHER_BACKRUN_TARGET_BLOCK_SPAN: "2" });
  assert.equal(globalSpan2.publicMempoolTargetBlockSpan, 2);
  assert.equal(globalSpan2.mevBlockerTargetBlockSpan, 2);
  assert.equal(globalSpan2.servoTargetBlockSpan, 2);
  assert.equal(globalSpan2.mevShareTargetBlockSpan, 2);

  // Per-channel override wins for that channel only while others keep global fallback.
  const servoOverride = backrunPolicy({
    SEARCHER_BACKRUN_TARGET_BLOCK_SPAN: "2",
    SEARCHER_SERVO_TARGET_BLOCK_SPAN: "1",
  });
  assert.equal(servoOverride.publicMempoolTargetBlockSpan, 2);
  assert.equal(servoOverride.mevBlockerTargetBlockSpan, 2);
  assert.equal(servoOverride.servoTargetBlockSpan, 1);
  assert.equal(servoOverride.mevShareTargetBlockSpan, 2);

  // Empty string per-channel env falls back cleanly to global SEARCHER_BACKRUN_TARGET_BLOCK_SPAN.
  const emptyPerChannel = backrunPolicy({
    SEARCHER_BACKRUN_TARGET_BLOCK_SPAN: "2",
    SEARCHER_PUBLIC_MEMPOOL_TARGET_BLOCK_SPAN: "",
    SEARCHER_MEV_SHARE_TARGET_BLOCK_SPAN: "  ",
  });
  assert.equal(emptyPerChannel.publicMempoolTargetBlockSpan, 2);
  assert.equal(emptyPerChannel.mevShareTargetBlockSpan, 2);

  // Independent per-channel overrides across all 4 channels.
  const mixed = backrunPolicy({
    SEARCHER_BACKRUN_TARGET_BLOCK_SPAN: "2",
    SEARCHER_PUBLIC_MEMPOOL_TARGET_BLOCK_SPAN: "3",
    SEARCHER_MEV_BLOCKER_TARGET_BLOCK_SPAN: "1",
    SEARCHER_SERVO_TARGET_BLOCK_SPAN: "3",
    SEARCHER_MEV_SHARE_TARGET_BLOCK_SPAN: "1",
  });
  assert.equal(mixed.publicMempoolTargetBlockSpan, 3);
  assert.equal(mixed.mevBlockerTargetBlockSpan, 1);
  assert.equal(mixed.servoTargetBlockSpan, 3);
  assert.equal(mixed.mevShareTargetBlockSpan, 1);

  // Invalid values throw cleanly across global and every per-channel env var.
  const envVars = [
    "SEARCHER_BACKRUN_TARGET_BLOCK_SPAN",
    "SEARCHER_PUBLIC_MEMPOOL_TARGET_BLOCK_SPAN",
    "SEARCHER_MEV_BLOCKER_TARGET_BLOCK_SPAN",
    "SEARCHER_SERVO_TARGET_BLOCK_SPAN",
    "SEARCHER_MEV_SHARE_TARGET_BLOCK_SPAN",
  ] as const;
  for (const key of envVars) {
    for (const bad of ["0", "4", "abc"]) {
      assert.throws(() => backrunPolicy({ [key]: bad }), new RegExp(key));
    }
  }
});

test("3. backrunTargets with span=3 escalates worst-case EIP-1559 baseFee (1x, 9/8, 81/64) and drops unprofitable N+3", () => {
  const baseFee0 = 1_000_000_000n;
  const gasUsed = 300_000n;
  const minNet = 10_000_000_000_000n; // 0.00001 ETH

  // Plenty of headroom -> produces [N+1, N+2, N+3] with strictly increasing worst-case baseFee.
  const wideWave = makeWave({
    targetBlock: 26_685_416,
    nextBaseFeePerGas: baseFee0,
    gasUsed,
    expectedGrossProfitWeth: 2_000_000_000_000_000n,
  });
  const targets = backrunTargets(wideWave, 3, minNet);
  assert.equal(targets.length, 3);
  assert.deepEqual(
    targets.map((t) => t.targetBlock),
    [26_685_416, 26_685_417, 26_685_418],
  );
  assert.equal(targets[0]!.nextBaseFeePerGas, 1_000_000_000n);
  assert.equal(targets[1]!.nextBaseFeePerGas, 1_125_000_000n);
  assert.equal(targets[2]!.nextBaseFeePerGas, 1_265_625_000n);
  assert.ok(targets[0]!.expectedBaseGasCostWei < targets[1]!.expectedBaseGasCostWei);
  assert.ok(targets[1]!.expectedBaseGasCostWei < targets[2]!.expectedBaseGasCostWei);
  assert.ok(targets[0]!.expectedNetProfitWei >= minNet);
  assert.ok(targets[1]!.expectedNetProfitWei >= minNet);
  assert.ok(targets[2]!.expectedNetProfitWei >= minNet);

  // Non-divisible baseFee rounds UP conservatively at each step: ceil(B * 9 / 8).
  const oddFeeWave = makeWave({
    nextBaseFeePerGas: 1_000_000_001n,
    gasUsed: 100_000n,
    expectedGrossProfitWeth: 2_000_000_000_000_000n,
  });
  const oddTargets = backrunTargets(oddFeeWave, 3, 1_000_000_000_000n);
  const expectedB1 = (1_000_000_001n * 9n + 7n) / 8n; // 1_125_000_002n
  const expectedB2 = (expectedB1 * 9n + 7n) / 8n; // 1_265_625_003n
  assert.equal(oddTargets[1]!.nextBaseFeePerGas, expectedB1);
  assert.equal(oddTargets[2]!.nextBaseFeePerGas, expectedB2);

  // Tight EV where N+1 and N+2 clear minNet, but N+3 falls below minNet and MUST be dropped!
  // baseGas(N+1)=300_000 * 1 gwei = 300e12 wei
  // baseGas(N+2)=300_000 * 1.125 gwei = 337.5e12 wei
  // baseGas(N+3)=300_000 * 1.265625 gwei = 379.6875e12 wei
  // With gross = 385e12 wei and minNet = 10e12 wei (bribe=0 for sharp threshold):
  //   N+1 available = 85e12 >= 10e12 -> KEEP
  //   N+2 available = 47.5e12 >= 10e12 -> KEEP
  //   N+3 available = 5.3125e12 < 10e12 -> DROP!
  const tightWave = makeWave({
    nextBaseFeePerGas: baseFee0,
    gasUsed,
    expectedGrossProfitWeth: 385_000_000_000_000n,
    expectedBaseGasCostWei: 300_000_000_000_000n,
    coinbaseBidWei: 0n,
    expectedNetProfitWei: 85_000_000_000_000n,
  });
  const tightTargets = backrunTargets(tightWave, 3, minNet);
  assert.deepEqual(
    tightTargets.map((t) => t.targetBlock),
    [26_685_416, 26_685_417],
    "backrunTargets must drop N+3 when worst-case EIP-1559 baseFee pushes EV below minNetProfitWei",
  );

  // Even tighter via settleVerifiedExecution (`wethPayment.input` path): N+3 drops when settled net < minNet.
  const settledTightWave = makeWave({
    nextBaseFeePerGas: baseFee0,
    gasUsed,
    expectedGrossProfitWeth: 400_000_000_000_000n,
    expectedBaseGasCostWei: 300_000_000_000_000n,
    coinbaseBidWei: 90_000_000_000_000n,
    expectedNetProfitWei: 10_000_000_000_000n,
    wethPayment: {
      bribeMode: "coinbase-transfer",
      totalGasUsed: gasUsed,
      baseGasCostWei: 300_000_000_000_000n,
      coinbaseBidWei: 90_000_000_000_000n,
      expectedNetProfitWei: 10_000_000_000_000n,
      input: {
        rawSwapGasUsed: gasUsed,
        nextBaseFee: baseFee0,
        grossProfitWeth: 400_000_000_000_000n,
        bribeBps: 9000n,
        minNetProfitWei: 5_000_000_000_000n,
        walletBalance: 100_000_000_000_000_000n,
        nativeSweepSupported: true,
        fastV3SweepSupported: true,
        executeCalldataHex: buildExecuteCalldata(new Uint8Array([0x00])),
        allowPriorityFeeAutoSelect: false,
      },
    } as BackrunEvaluatedWave["wethPayment"],
  });
  // N+2: available = 400e12 - 337.5e12 = 62.5e12 -> 10% net = 6.25e12 >= 5e12 -> KEEP
  // N+3: available = 400e12 - 379.6875e12 = 20.3125e12 -> 10% net = 2.03125e12 < 5e12 -> DROP
  const settledTightTargets = backrunTargets(settledTightWave, 3, 5_000_000_000_000n);
  assert.deepEqual(
    settledTightTargets.map((t) => t.targetBlock),
    [26_685_416, 26_685_417],
    "settleVerifiedExecution path must drop N+3 when settled net EV falls below minNetProfitWei",
  );

  // Finite overlay (`checkQuoteValidity` set) is strictly locked to N+1 even with span=3.
  assert.equal(
    backrunTargets({ ...wideWave, checkQuoteValidity: () => null }, 3, minNet).length,
    1,
    "waves carrying checkQuoteValidity must stay strictly N+1",
  );
});

test("4. BuilderBundleExecutor: victim-backrun supports span=3; state-stream-atomic & public-atomic force span=1", async () => {
  // Single-block atomic modes MUST force targetBlockSpan=1 even when targetBlockSpan=3 is passed!
  const ssExec = new BuilderBundleExecutor({
    bundleMode: "state-stream-atomic",
    targetBlockSpan: 3,
    dryRun: true,
  });
  assert.equal(ssExec.targetBlockSpan, 1, "state-stream-atomic must hard-lock targetBlockSpan=1");

  const pubAtomicExec = new BuilderBundleExecutor({
    bundleMode: "public-atomic",
    targetBlockSpan: 3,
    dryRun: true,
  });
  assert.equal(pubAtomicExec.targetBlockSpan, 1, "public-atomic must hard-lock targetBlockSpan=1");

  // victim-backrun mode supports targetBlockSpan=3 and live-submits N+1..N+3 with shared nonce + compounded baseFee!
  const wallet = new ethers.Wallet("0x" + "61".repeat(32));
  const victimRaw = await new ethers.Wallet("0x" + "62".repeat(32)).signTransaction({
    to: "0x" + "33".repeat(20),
    value: 0n,
    nonce: 5,
    gasLimit: 21_000n,
    maxFeePerGas: 3_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    chainId: 1,
  });
  const victimHash = ethers.keccak256(victimRaw);
  const sent: Array<{ builder: string; targetBlock: number; bundle: BuilderBundlePayload }> = [];
  const fakeBuilder: BuilderEndpoint = {
    name: "titan",
    endpointId: "titan",
    url: "https://rpc.titanbuilder.xyz",
    auth: "none",
    method: "eth_sendBundle",
  };
  const transport: BuilderBundleTransport = {
    async sendToBuilder(builder, bundle, _w, _s, obs) {
      sent.push({ builder: builder.name, targetBlock: obs.targetBlock, bundle });
      return {
        builder: builder.name,
        accepted: true,
        bundleHash: `0x${obs.targetBlock.toString(16).padStart(64, "0")}`,
        responseAtMs: Date.now(),
      };
    },
    async cancelAtBuilder() {
      return true;
    },
  };

  let nonceReads = 0;
  const victimExec = new BuilderBundleExecutor({
    bundleMode: "victim-backrun",
    builders: [fakeBuilder],
    transport,
    dryRun: false,
    allowLiveSubmission: true,
    targetBlockSpan: 3,
    signerPrivateKey: wallet.privateKey,
    executorAddress: EXECUTOR,
    minNetProfitWei: 1_000_000_000_000n,
    getCurrentHead: () => ({ number: 26_685_415, hash: "0x" + "cd".repeat(32) }),
    getOwnerNonce: async () => {
      nonceReads++;
      return 301;
    },
    getOwnerBalanceWei: async () => 50_000_000_000_000_000n,
    resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
  });
  assert.equal(victimExec.targetBlockSpan, 3);

  const wave = makeWave({
    victimTxHash: victimHash,
    victimSource: "public-mempool",
    targetBlock: 26_685_416,
    originHeadNumber: 26_685_415,
    parentBlockHash: "0x" + "cd".repeat(32),
  });
  const res = await victimExec.submitEvaluatedWave(wave, victimRaw);
  assert.equal(res.accepted, true);
  assert.equal(nonceReads, 1, "all 3 blocks must reuse one frozen nonce read");
  assert.equal(sent.length, 3, "BuilderBundleExecutor span=3 must submit N+1, N+2, and N+3");
  assert.deepEqual(
    sent.map((s) => s.targetBlock).sort((a, b) => a - b),
    [26_685_416, 26_685_417, 26_685_418],
  );
  for (const s of sent) {
    assert.equal(s.bundle.txs.length, 2);
    assert.equal(s.bundle.txs[0], victimRaw);
    assert.equal(s.bundle.blockNumber, `0x${s.targetBlock.toString(16)}`);
  }
  const tx0 = ethers.Transaction.from(sent.find((s) => s.targetBlock === 26_685_416)!.bundle.txs[1]!);
  const tx1 = ethers.Transaction.from(sent.find((s) => s.targetBlock === 26_685_417)!.bundle.txs[1]!);
  const tx2 = ethers.Transaction.from(sent.find((s) => s.targetBlock === 26_685_418)!.bundle.txs[1]!);
  assert.equal(tx0.nonce, 301);
  assert.equal(tx1.nonce, 301);
  assert.equal(tx2.nonce, 301);
  assert.equal(tx0.maxFeePerGas, 1_000_000_000n);
  assert.equal(tx1.maxFeePerGas, 1_125_000_000n);
  assert.equal(tx2.maxFeePerGas, 1_265_625_000n);
});

test("5. ServoExecutor supports targetBlockSpan=3 with N+1..N+3, shared nonce, compounded baseFee, and distinct RFC-4122 UUIDs", async () => {
  const wallet = new ethers.Wallet("0x" + "63".repeat(32));
  const sent: Array<{ txs: readonly string[]; blockNumber: number; replacementUuid?: string }> = [];
  const transport: ServoBundleTransport = {
    endpointUrl: "wss://ethereum-rpc.servo.auction",
    async sendBundle(params) {
      sent.push({
        txs: params.txs,
        blockNumber: params.blockNumber,
        replacementUuid: params.replacementUuid,
      });
      return `0x${params.blockNumber.toString(16).padStart(64, "0")}`;
    },
  };

  let nonceReads = 0;
  const exec = new ServoExecutor({
    transport,
    dryRun: false,
    allowLiveSubmission: true,
    targetBlockSpan: 3,
    signerPrivateKey: wallet.privateKey,
    executorAddress: EXECUTOR,
    minNetProfitWei: 1_000_000_000_000n,
    getCurrentHead: () => ({ number: 26_685_415, hash: "0x" + "cd".repeat(32) }),
    getOwnerNonce: async () => {
      nonceReads++;
      return 402;
    },
    getOwnerBalanceWei: async () => 50_000_000_000_000_000n,
    resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
  });
  assert.equal(exec.targetBlockSpan, 3);

  const hashA = "0x" + "1a".repeat(32);
  const hashB = "0x" + "2b".repeat(32);
  const wave = makeWave({
    victimTxHash: hashB,
    victimSource: "servo",
    targetBlock: 26_685_416,
    originHeadNumber: 26_685_415,
    parentBlockHash: "0x" + "cd".repeat(32),
  });
  const res = await exec.submitEvaluatedWave(wave, [hashA, hashB]);
  assert.equal(res.accepted, true);
  assert.equal(nonceReads, 1);
  assert.equal(sent.length, 3, "ServoExecutor span=3 must submit N+1, N+2, and N+3");
  assert.deepEqual(
    sent.map((s) => s.blockNumber).sort((a, b) => a - b),
    [26_685_416, 26_685_417, 26_685_418],
  );
  const uuids = new Set(sent.map((s) => s.replacementUuid));
  assert.equal(uuids.size, 3, "each target block must map to a distinct wire replacementUuid");
  for (const s of sent) {
    assert.match(s.replacementUuid ?? "", UUID_RE);
    assert.deepEqual(s.txs.slice(0, 2), [hashA, hashB]);
  }
  const tx0 = ethers.Transaction.from(sent.find((s) => s.blockNumber === 26_685_416)!.txs[2]!);
  const tx1 = ethers.Transaction.from(sent.find((s) => s.blockNumber === 26_685_417)!.txs[2]!);
  const tx2 = ethers.Transaction.from(sent.find((s) => s.blockNumber === 26_685_418)!.txs[2]!);
  assert.equal(tx0.nonce, 402);
  assert.equal(tx1.nonce, 402);
  assert.equal(tx2.nonce, 402);
  assert.equal(tx0.maxFeePerGas, 1_000_000_000n);
  assert.equal(tx1.maxFeePerGas, 1_125_000_000n);
  assert.equal(tx2.maxFeePerGas, 1_265_625_000n);
});

test("6. MevShareExecutor supports targetBlockSpan=3 over Flashbots mev_sendBundle with exact single-block inclusion per block", async () => {
  const wallet = new ethers.Wallet("0x" + "64".repeat(32));
  const rpcBodies: Array<{
    method: string;
    params: [{ version: string; inclusion: { block: string; maxBlock: string }; body: Array<{ hash?: string; tx?: string; canRevert?: boolean }> }];
  }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      rpcBodies.push(parsed);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { bundleHash: "0x" + "ef".repeat(32) },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;

  try {
    let nonceReads = 0;
    const exec = new MevShareExecutor({
      relayUrl: `http://127.0.0.1:${port}`,
      allowLocalhostForTests: true,
      dryRun: false,
      allowLiveSubmission: true,
      targetBlockSpan: 3,
      signerPrivateKey: wallet.privateKey,
      executorAddress: EXECUTOR,
      minNetProfitWei: 1_000_000_000_000n,
      getCurrentHead: () => ({ number: 26_685_415, hash: "0x" + "cd".repeat(32) }),
      getOwnerNonce: async () => {
        nonceReads++;
        return 503;
      },
      getOwnerBalanceWei: async () => 50_000_000_000_000_000n,
      resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
    });
    assert.equal(exec.targetBlockSpan, 3);

    const hintHash = "0x" + "7c".repeat(32);
    const wave = makeWave({
      victimTxHash: hintHash,
      victimSource: "mev-share",
      targetBlock: 26_685_416,
      originHeadNumber: 26_685_415,
      parentBlockHash: "0x" + "cd".repeat(32),
    });
    const res = await exec.submitEvaluatedWave(wave, [hintHash]);
    assert.equal(res.accepted, true);
    assert.equal(nonceReads, 1);
    assert.equal(rpcBodies.length, 3, "MevShareExecutor span=3 must send 3 mev_sendBundle requests (N+1..N+3)");

    const byBlock = new Map<number, { tx: ethers.Transaction; inclusion: { block: string; maxBlock: string } }>();
    for (const req of rpcBodies) {
      assert.equal(req.method, "mev_sendBundle");
      const p = req.params[0];
      assert.equal(p.version, "v0.1");
      assert.equal(p.inclusion.block, p.inclusion.maxBlock, "each target bundle must lock maxBlock === block");
      const blockNum = Number(BigInt(p.inclusion.block));
      assert.equal(p.body.length, 2);
      assert.equal(p.body[0]!.hash, hintHash);
      assert.equal(p.body[1]!.canRevert, false);
      byBlock.set(blockNum, {
        tx: ethers.Transaction.from(p.body[1]!.tx!),
        inclusion: p.inclusion,
      });
    }
    assert.deepEqual([...byBlock.keys()].sort((a, b) => a - b), [26_685_416, 26_685_417, 26_685_418]);
    assert.equal(byBlock.get(26_685_416)!.tx.nonce, 503);
    assert.equal(byBlock.get(26_685_417)!.tx.nonce, 503);
    assert.equal(byBlock.get(26_685_418)!.tx.nonce, 503);
    assert.equal(byBlock.get(26_685_416)!.tx.maxFeePerGas, 1_000_000_000n);
    assert.equal(byBlock.get(26_685_417)!.tx.maxFeePerGas, 1_125_000_000n);
    assert.equal(byBlock.get(26_685_418)!.tx.maxFeePerGas, 1_265_625_000n);

    // Also verify custom MevShareBundleTransport receives span=3 targets directly.
    const captured: MevShareSendBundleParams[] = [];
    const customExec = new MevShareExecutor({
      transport: {
        endpointUrl: "https://relay.flashbots.net",
        async sendBundle(p) {
          captured.push(p);
          return "0x" + "aa".repeat(32);
        },
      },
      dryRun: false,
      allowLiveSubmission: true,
      targetBlockSpan: 3,
      signerPrivateKey: wallet.privateKey,
      executorAddress: EXECUTOR,
      minNetProfitWei: 1_000_000_000_000n,
      getCurrentHead: () => ({ number: 26_685_415, hash: "0x" + "cd".repeat(32) }),
      getOwnerNonce: async () => 504,
      getOwnerBalanceWei: async () => 50_000_000_000_000_000n,
      resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
    });
    const res2 = await customExec.submitEvaluatedWave(wave, [hintHash]);
    assert.equal(res2.accepted, true);
    assert.deepEqual(
      captured.map((c) => c.targetBlock).sort((a, b) => a - b),
      [26_685_416, 26_685_417, 26_685_418],
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("7. MevBlockerExecutor and createReplayDryRunBackrunChannel preserve full targetBlockSpan=3 across all victim channels", async () => {
  const wallet = new ethers.Wallet("0x" + "65".repeat(32));
  const sent: Array<{ blockNumber: number; txs: readonly string[] }> = [];
  const transport: MevBlockerBundleTransport = {
    endpointUrl: "wss://searchers.mevblocker.io",
    isConnected: () => true,
    async sendBundleOverWs(p) {
      sent.push({ blockNumber: p.blockNumber, txs: p.txs });
      return `0x${p.blockNumber.toString(16).padStart(64, "0")}`;
    },
    async cancelBundleOverWs() {
      return true;
    },
  };
  const mevExec = new MevBlockerExecutor({
    transport,
    dryRun: false,
    allowLiveSubmission: true,
    targetBlockSpan: 3,
    signerPrivateKey: wallet.privateKey,
    executorAddress: EXECUTOR,
    minNetProfitWei: 1_000_000_000_000n,
    getCurrentHead: () => ({ number: 26_685_415, hash: "0x" + "cd".repeat(32) }),
    getOwnerNonce: async () => 604,
    getOwnerBalanceWei: async () => 50_000_000_000_000_000n,
    resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
  });
  assert.equal(mevExec.targetBlockSpan, 3);
  const mevRes = await mevExec.submitEvaluatedWave(makeWave({ victimSource: "mev-blocker" }));
  assert.equal(mevRes.accepted, true);
  assert.deepEqual(
    sent.map((s) => s.blockNumber).sort((a, b) => a - b),
    [26_685_416, 26_685_417, 26_685_418],
  );

  // createReplayDryRunBackrunChannel passes full span=3 (no clamping to 1|2) across all 4 victim channels.
  const tmpDir = mkdtempSync(join(tmpdir(), "span3-replay-adapter-"));
  try {
    const rawVictimTx = await new ethers.Wallet("0x" + "66".repeat(32)).signTransaction({
      to: "0x" + "44".repeat(20),
      value: 0n,
      nonce: 1,
      gasLimit: 21_000n,
      maxFeePerGas: 3_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      chainId: 1,
    });
    const rawVictimHash = ethers.keccak256(rawVictimTx);

    for (const channel of ["public-mempool", "builder", "mev-blocker", "servo", "mev-share"] as const) {
      const shadowPath = join(tmpDir, `${channel}.jsonl`);
      const handle = createReplayDryRunBackrunChannel({
        channel,
        env: {},
        replayMode: "production",
        shadowLogPath: shadowPath,
        executorAddress: EXECUTOR,
        resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
      });
      assert.equal(handle.config.targetBlockSpan, 3, `replay adapter ${channel} config must default to span=3`);
      if (handle.executor) {
        assert.equal(handle.executor.targetBlockSpan, 3, `replay adapter ${channel} executor must not clamp span=3`);
      }
      const victimSource =
        channel === "servo"
          ? "servo"
          : channel === "mev-share"
            ? "mev-share"
            : channel === "mev-blocker"
              ? "mev-blocker"
              : "public-mempool";
      const wave = makeWave({
        victimTxHash: rawVictimHash,
        victimSource,
        targetBlock: 26_685_416,
      });
      const res = await handle.submitWave(wave, rawVictimTx, [rawVictimHash]);
      assert.equal(res.accepted, true, `replay adapter ${channel} must accept span=3 wave`);
      const rows = readFileSync(shadowPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { targetBlock: number });
      assert.deepEqual(
        rows.map((r) => r.targetBlock).sort((a, b) => a - b),
        [26_685_416, 26_685_417, 26_685_418],
        `replay adapter ${channel} shadow log must record all 3 target blocks (N+1..N+3)`,
      );
    }

    // Verify span=2 and span=1 env settings also flow cleanly through createReplayDryRunBackrunChannel.
    for (const span of [1, 2, 3] as readonly BackrunTargetBlockSpan[]) {
      const handle = createReplayDryRunBackrunChannel({
        channel: "public-mempool",
        env: { SEARCHER_BACKRUN_TARGET_BLOCK_SPAN: String(span) },
        replayMode: "production",
        shadowLogPath: join(tmpDir, `pub-span-${span}.jsonl`),
        resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
      });
      assert.equal(handle.config.targetBlockSpan, span);
      assert.equal(handle.executor!.targetBlockSpan, span);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("8. ServoExecutor and MevShareExecutor isolate N+2/N+3 transport failures so N+1 still succeeds", async () => {
  const wallet = new ethers.Wallet("0x" + "65".repeat(32));
  const servoLogs: string[] = [];
  const servoExec = new ServoExecutor({
    transport: {
      endpointUrl: "wss://ethereum-rpc.servo.auction",
      async sendBundle(params) {
        if (params.blockNumber === 26_685_418) {
          throw new Error("servo future block window rejected");
        }
        return `0x${params.blockNumber.toString(16).padStart(64, "0")}`;
      },
    },
    dryRun: false,
    allowLiveSubmission: true,
    targetBlockSpan: 3,
    signerPrivateKey: wallet.privateKey,
    executorAddress: EXECUTOR,
    minNetProfitWei: 1_000_000_000_000n,
    getCurrentHead: () => ({ number: 26_685_415, hash: "0x" + "cd".repeat(32) }),
    getOwnerNonce: async () => 501,
    getOwnerBalanceWei: async () => 50_000_000_000_000_000n,
    resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
    onLog: (_level, msg) => servoLogs.push(msg),
  });
  const servoHash = "0x" + "5c".repeat(32);
  const servoRes = await servoExec.submitEvaluatedWave(
    makeWave({
      victimTxHash: servoHash,
      victimSource: "servo",
      targetBlock: 26_685_416,
      originHeadNumber: 26_685_415,
      parentBlockHash: "0x" + "cd".repeat(32),
    }),
    [servoHash],
  );
  assert.equal(servoRes.accepted, true, "N+1 SERVO result must succeed even if N+3 fails");
  assert.equal(servoRes.targetBlock, 26_685_416);
  assert.ok(
    servoLogs.some((l) => l.includes("target=26685418") && l.includes("isolated from N+1")),
    "isolated N+3 SERVO failure must be logged",
  );

  const shareLogs: string[] = [];
  const shareExec = new MevShareExecutor({
    transport: {
      endpointUrl: "https://relay.flashbots.net",
      async sendBundle(params) {
        if (params.targetBlock === 26_685_418) {
          throw new Error("HTTP 429 rate limited on N+3");
        }
        return `0x${"bb".repeat(32)}`;
      },
    },
    dryRun: false,
    allowLiveSubmission: true,
    targetBlockSpan: 3,
    signerPrivateKey: wallet.privateKey,
    executorAddress: EXECUTOR,
    minNetProfitWei: 1_000_000_000_000n,
    getCurrentHead: () => ({ number: 26_685_415, hash: "0x" + "cd".repeat(32) }),
    getOwnerNonce: async () => 502,
    getOwnerBalanceWei: async () => 50_000_000_000_000_000n,
    resolveEdgeForStandingGuard: () => ({ leavesStandingPosition: false }),
    onLog: (_level, msg) => shareLogs.push(msg),
  });
  const shareHash = "0x" + "6d".repeat(32);
  const shareRes = await shareExec.submitEvaluatedWave(
    makeWave({
      victimTxHash: shareHash,
      victimSource: "mev-share",
      targetBlock: 26_685_416,
      originHeadNumber: 26_685_415,
      parentBlockHash: "0x" + "cd".repeat(32),
    }),
    [shareHash],
  );
  assert.equal(shareRes.accepted, true, "N+1 MEV-Share result must succeed even if N+3 fails");
  assert.equal(shareRes.targetBlock, 26_685_416);
  assert.ok(
    shareLogs.some((l) => l.includes("target=26685418") && l.includes("isolated from N+1")),
    "isolated N+3 MEV-Share failure must be logged",
  );
});
