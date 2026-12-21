import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { AbiCoder, concat, keccak256 } from "ethers";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { loadBotVmV4RuntimeCode } from "../../shared/executor/botvm-executor.js";
import { StateCallAbortedError } from "../../shared/state/state-backend.js";
import { EthSimulateV1Simulator } from "./eth-simulate-v1.js";
import {
  isCacheableContractCodeHex,
  isEip7702DelegationCode,
  parseStateStreamR2LocalMode,
  StateStreamLocalR2Runner,
  type LocalR2BaseAccount,
  type LocalR2StorageEntry,
} from "./r2-local.js";
import {
  buildBatchProbeOwnerCode,
  buildBatchRecorderCode,
  buildStartupBatchItem,
  encodeStartupBatchCalldata,
  STARTUP_BATCH_ITEM_GAS_CAP,
} from "./startup-prefix-batch-probe.js";
import { compileStartupPrefix, type StartupPrefixInput } from "./startup-prefix-program.js";
import { HOP_DIAGNOSTIC_SLOT } from "./direct-revert-hop.js";

const ABI = AbiCoder.defaultAbiCoder();
const OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
const EXECUTOR = "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe";
const FEE_RECIPIENT = "0x4838B106FCe9647Bdf1E7877BF73cE8B0BAD5f97";
const TOKEN_MID = "0x000000000000000000000000000000000000a001";
const TOKEN_OUT = "0x000000000000000000000000000000000000a002";
const PREFIX_POOL = "0x000000000000000000000000000000000000b001";
const REVM_RELEASE_BIN = resolve("revm-sim", "target", "release", "revm-sim");

function erc20Slot(account: string): string {
  return keccak256(ABI.encode(["address", "uint256"], [account, 0n])).toLowerCase();
}

function buildMinimalErc20Code(): string {
  const ops: number[] = [];
  const labels = new Map<string, number>();
  const refs: Array<[number, string]> = [];
  const op = (...b: number[]) => { ops.push(...b); };
  const p1 = (v: number) => op(0x60, v & 0xff);
  const p4 = (v: number) => op(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const lbl = (name: string) => { labels.set(name, ops.length); op(0x5b); };
  const jmp = (name: string) => { op(0x61, 0, 0); refs.push([ops.length - 2, name]); op(0x56); };
  const jmpi = (name: string) => { op(0x61, 0, 0); refs.push([ops.length - 2, name]); op(0x57); };
  op(0x5f, 0x35); p1(0xe0); op(0x1c);
  op(0x80); p4(0xd0e30db0); op(0x14); jmpi("deposit");
  op(0x80); p4(0x70a08231); op(0x14); jmpi("balanceOf");
  op(0x80); p4(0xa9059cbb); op(0x14); jmpi("transfer");
  p4(0x095ea7b3); op(0x14); jmpi("retTrue");
  op(0x5f, 0x5f, 0xfd);
  lbl("deposit");
  op(0x50, 0x33, 0x5f, 0x52, 0x5f); p1(0x20); op(0x52); p1(0x40); op(0x5f, 0x20, 0x80, 0x54, 0x34, 0x01, 0x90, 0x55, 0x00);
  lbl("balanceOf");
  op(0x50); p1(0x04); op(0x35, 0x5f, 0x52, 0x5f); p1(0x20); op(0x52); p1(0x40); op(0x5f, 0x20, 0x54, 0x5f, 0x52); p1(0x20); op(0x5f, 0xf3);
  lbl("transfer");
  op(0x50, 0x33, 0x5f, 0x52, 0x5f); p1(0x20); op(0x52); p1(0x40); op(0x5f, 0x20, 0x80, 0x54);
  p1(0x24); op(0x35, 0x80, 0x82, 0x10); jmpi("rev");
  op(0x90, 0x03, 0x90, 0x55);
  p1(0x04); op(0x35, 0x5f, 0x52, 0x5f); p1(0x20); op(0x52); p1(0x40); op(0x5f, 0x20, 0x80, 0x54); p1(0x24); op(0x35, 0x01, 0x90, 0x55);
  jmp("retTrue");
  lbl("rev"); op(0x5f, 0x5f, 0xfd);
  lbl("retTrue"); p1(0x01); op(0x5f, 0x52); p1(0x20); op(0x5f, 0xf3);
  for (const [pos, name] of refs) {
    const dest = labels.get(name)!;
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(ops).toString("hex");
}

function buildMinimalPoolCode(): string {
  const ops: number[] = [];
  const p1 = (v: number) => ops.push(0x60, v & 0xff);
  const p4 = (v: number) => ops.push(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const p10 = (v: bigint) => { ops.push(0x69, ...Buffer.from(v.toString(16).padStart(20, "0"), "hex")); };
  p1(0x04); ops.push(0x35);
  p1(0x01); ops.push(0x54, 0x02);
  p1(0x02); ops.push(0x54, 0x61, 0x27, 0x10, 0x03, 0x02);
  p10(10n ** 22n); ops.push(0x90, 0x04);
  ops.push(0x80); p1(0x80); ops.push(0x52);
  p4(0xa9059cbb); p1(0xe0); ops.push(0x1b, 0x5f, 0x52);
  ops.push(0x33); p1(0x04); ops.push(0x52);
  p1(0x80); ops.push(0x51); p1(0x24); ops.push(0x52);
  ops.push(0x5f, 0x5f); p1(0x44); ops.push(0x5f, 0x5f, 0x5f, 0x54, 0x5a, 0xf1, 0x15, 0x60, 0x00);
  const revertJumpPos = ops.length - 1;
  ops.push(0x57);
  p1(0x20); p1(0x80); ops.push(0xf3);
  ops[revertJumpPos] = ops.length;
  ops.push(0x5b, 0x5f, 0x5f, 0xfd);
  return "0x" + Buffer.from(ops).toString("hex");
}

function buildSwapProgramForPool(tokenIn: string, pool: string): string {
  const transferTemplate = concat(["0xa9059cbb", ABI.encode(["address", "uint256"], [pool, 0n])]);
  const swapTemplate = concat(["0x12345678", ABI.encode(["uint256"], [0n])]);
  return bytesToHex(
    new RuntimeAmountProgram()
      .call(tokenIn, transferTemplate, { patches: [{ offset: 36, reg: 0 }] })
      .call(pool, swapTemplate, { patches: [{ offset: 4, reg: 0 }] })
      .bytes(),
  );
}

function buildTestWorld(poolCount: number) {
  const v4Code = loadBotVmV4RuntimeCode(OWNER);
  const erc20Code = buildMinimalErc20Code();
  const poolCode = buildMinimalPoolCode();
  const prefixProgram = buildSwapProgramForPool(ADDR.WETH, PREFIX_POOL);

  const baseAccounts: LocalR2BaseAccount[] = [
    { address: OWNER, balance: "0x21e19e0c9bab2400000", nonce: 1 },
    { address: FEE_RECIPIENT, balance: "0x0", nonce: 0, exists: true },
    { address: EXECUTOR, balance: "0x0", nonce: 1, code: v4Code.code },
    { address: ADDR.WETH, balance: "0x0", nonce: 1, code: erc20Code },
    { address: TOKEN_MID, balance: "0x0", nonce: 1, code: erc20Code },
    { address: TOKEN_OUT, balance: "0x0", nonce: 1, code: erc20Code },
    { address: PREFIX_POOL, balance: "0x0", nonce: 1, code: poolCode },
  ];
  const baseStorage: LocalR2StorageEntry[] = [
    { address: PREFIX_POOL, slot: "0x" + "0".repeat(64), value: ABI.encode(["address"], [TOKEN_MID]) },
    { address: PREFIX_POOL, slot: "0x" + "0".repeat(63) + "1", value: ABI.encode(["uint256"], [2000n * 10n ** 18n]) },
    { address: PREFIX_POOL, slot: "0x" + "0".repeat(63) + "2", value: ABI.encode(["uint256"], [30n]) },
    { address: ADDR.WETH, slot: erc20Slot(EXECUTOR), value: ABI.encode(["uint256"], [0n]) },
    { address: ADDR.WETH, slot: erc20Slot(PREFIX_POOL), value: ABI.encode(["uint256"], [0n]) },
    { address: TOKEN_MID, slot: erc20Slot(PREFIX_POOL), value: ABI.encode(["uint256"], [10n ** 30n]) },
    { address: TOKEN_MID, slot: erc20Slot(EXECUTOR), value: ABI.encode(["uint256"], [0n]) },
    { address: TOKEN_OUT, slot: erc20Slot(EXECUTOR), value: ABI.encode(["uint256"], [0n]) },
  ];

  const pools: Array<{ address: string; rateNum: bigint; feeBps: bigint }> = [];
  const inputs: StartupPrefixInput[] = [];
  const seedAmount = 20_000_000_000_000_000n;

  for (let i = 0; i < poolCount; i++) {
    const pool = `0x000000000000000000000000000000000000c${(i + 1).toString(16).padStart(3, "0")}`;
    const rateNum = (1_000n + BigInt(i * 19)) * 10n ** 15n;
    const feeBps = BigInt(5 + (i % 7));
    pools.push({ address: pool, rateNum, feeBps });
    baseAccounts.push({ address: pool, balance: "0x0", nonce: 1, code: poolCode });
    baseStorage.push(
      { address: pool, slot: "0x" + "0".repeat(64), value: ABI.encode(["address"], [TOKEN_OUT]) },
      { address: pool, slot: "0x" + "0".repeat(63) + "1", value: ABI.encode(["uint256"], [rateNum]) },
      // Canonical base fee = 50 bps; live stateDiff overrides slot 2!
      { address: pool, slot: "0x" + "0".repeat(63) + "2", value: ABI.encode(["uint256"], [50n]) },
      { address: TOKEN_MID, slot: erc20Slot(pool), value: ABI.encode(["uint256"], [0n]) },
      { address: TOKEN_OUT, slot: erc20Slot(pool), value: ABI.encode(["uint256"], [10n ** 30n]) },
    );
    inputs.push({
      amount: seedAmount,
      legs: [
        { tokenIn: ADDR.WETH, tokenOut: TOKEN_MID, program: prefixProgram },
        { tokenIn: TOKEN_MID, tokenOut: TOKEN_OUT, program: buildSwapProgramForPool(TOKEN_MID, pool) },
      ],
    });
  }

  return { v4Code, baseAccounts, baseStorage, pools, inputs, seedAmount };
}

function makeHeader(num: number, hashByte: string, parentByte: string, ts = 1_797_825_170) {
  return {
    number: num,
    hash: "0x" + hashByte.repeat(32),
    parentHash: "0x" + parentByte.repeat(32),
    timestamp: ts,
    baseFeePerGas: 1_000_000_000n,
    gasUsed: 15_000_000n,
    gasLimit: 36_000_000n,
    transactionHashes: [] as string[],
  };
}

function expectedAmountOut(seedAmount: bigint, rateNum: bigint, feeBps: bigint): bigint {
  const hop0Out = (seedAmount * 2000n * 10n ** 18n * (10_000n - 30n)) / 10n ** 22n;
  return (hop0Out * rateNum * (10_000n - feeBps)) / 10n ** 22n;
}

test("parseStateStreamR2LocalMode and EIP-6780/EIP-7702 code cacheability rules", () => {
  assert.equal(parseStateStreamR2LocalMode(undefined), "off");
  assert.equal(parseStateStreamR2LocalMode(""), "off");
  assert.equal(parseStateStreamR2LocalMode("off"), "off");
  assert.equal(parseStateStreamR2LocalMode("shadow"), "shadow");
  assert.equal(parseStateStreamR2LocalMode("ON"), "on");
  assert.throws(() => parseStateStreamR2LocalMode("local"), /SEARCHER_STATE_STREAM_R2_LOCAL/);

  const eip7702 = "0xef0100" + "11".repeat(20);
  assert.equal(isEip7702DelegationCode(eip7702), true);
  assert.equal(isCacheableContractCodeHex(eip7702), false);
  assert.equal(isCacheableContractCodeHex("0x"), false);
  assert.equal(isCacheableContractCodeHex("0x60006000fd"), true);
});

test("Stage 2 ON mode: full cache hit executes 24 multi-hop probes with 0 remote Alchemy RPCs, exact stateDiff parity, and fail-closed prefixCalls bypass", async (t) => {
  if (!existsSync(REVM_RELEASE_BIN)) {
    t.skip("revm-sim release binary not built yet");
    return;
  }
  const world = buildTestWorld(24);
  const header = makeHeader(26_676_192, "aa", "99");
  const source = { number: header.number, hash: header.hash, generation: 1 };

  let remoteSimCalls = 0;
  const server = http.createServer((_req, res) => {
    remoteSimCalls++;
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "unexpected remote call" } }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const runner = new StateStreamLocalR2Runner({
    mode: "on",
    binaryPath: REVM_RELEASE_BIN,
    enableBackgroundLearner: false,
    maxThreads: 2,
  });

  try {
    const setRes = await runner.setBlock({
      header,
      feeRecipient: FEE_RECIPIENT,
      baseAccounts: world.baseAccounts,
      baseStorage: world.baseStorage,
      triggerPrewarm: false,
    });
    assert.equal(setRes.ok, true);

    const sim = new EthSimulateV1Simulator(
      `http://127.0.0.1:${port}`,
      EXECUTOR,
      OWNER,
      world.v4Code,
      true,
      undefined,
      { localR2Runner: runner },
    );

    const extraStateDiffOverrides: Record<string, Record<string, string>> = {};
    for (const p of world.pools) {
      extraStateDiffOverrides[p.address] = {
        ["0x" + "0".repeat(63) + "2"]: ABI.encode(["uint256"], [p.feeBps]),
      };
    }

    let capturedHitEnvelopes = 0;
    const results = await sim.simulateStartupPrefixBatch(
      world.inputs,
      {
        source,
        header,
        extraStateDiffOverrides,
        blockFeeRecipient: FEE_RECIPIENT,
      },
      {
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
        onBatchMetrics: (m) => {
          capturedHitEnvelopes = m.localHitEnvelopes ?? 0;
        },
      },
      12,
    );

    assert.equal(remoteSimCalls, 0, "warm local r2 must issue ZERO remote Alchemy eth_simulateV1 RPCs");
    assert.equal(results.length, 24);
    assert.ok(capturedHitEnvelopes >= 1);
    for (let i = 0; i < 24; i++) {
      assert.equal(results[i]!.kind, "success");
      assert.equal(results[i]!.receipts.length, 3);
      assert.equal(
        results[i]!.receipts[2]!.amountOut,
        expectedAmountOut(world.seedAmount, world.pools[i]!.rateNum, world.pools[i]!.feeBps),
      );
    }
    const stats = runner.stats();
    assert.equal(stats.daemonSpawnCount, 1);
    assert.equal(stats.daemonKillCount, 0);
    assert.equal(stats.localMissEnvelopes, 0);

    // Verify prefixCalls.length > 0 bypasses local R2 completely (mempool victim-prefix stays remote).
    const hotBeforePrefix = runner.stats().hotCalls;
    await assert.rejects(() =>
      sim.simulateStartupPrefixBatch(
        world.inputs.slice(0, 2),
        {
          source,
          header,
          prefixCalls: [{ from: OWNER, to: PREFIX_POOL, data: "0x12345678", gas: "0x30000" }],
          blockFeeRecipient: FEE_RECIPIENT,
        },
        { signal: new AbortController().signal, deadlineAtMs: Date.now() + 3_000 },
        12,
      ),
    );
    assert.equal(runner.stats().hotCalls, hotBeforePrefix, "prefixCalls>0 must never invoke local R2");
    assert.ok(remoteSimCalls > 0);
  } finally {
    await runner.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Stage 2 background learner: 0 hot-path RPC on miss, fail-closed remote fallback, 1-pass cold-slot convergence, 0 debug_traceCall, and never persists mergedStateDiff", async (t) => {
  if (!existsSync(REVM_RELEASE_BIN)) {
    t.skip("revm-sim release binary not built yet");
    return;
  }
  const world = buildTestWorld(4);
  const header = makeHeader(26_676_193, "bb", "aa");
  const source = { number: header.number, hash: header.hash, generation: 1 };

  // Build canonical chain lookup map (with canonical base fee = 50 bps!)
  const accountMap = new Map<string, LocalR2BaseAccount>();
  for (const a of world.baseAccounts) accountMap.set(a.address.toLowerCase(), a);
  const storageMap = new Map<string, string>();
  for (const s of world.baseStorage) storageMap.set(`${s.address.toLowerCase()}:${s.slot.toLowerCase()}`, s.value);

  const observedMethods: string[] = [];
  let failRemoteSim = false;
  let remoteSimCount = 0;

  // Use a second local revm runner as an exact reference oracle for remote `eth_simulateV1` fallback!
  const refOracle = new StateStreamLocalR2Runner({
    mode: "on",
    binaryPath: REVM_RELEASE_BIN,
    enableBackgroundLearner: false,
    maxThreads: 1,
  });
  await refOracle.setBlock({
    header,
    feeRecipient: FEE_RECIPIENT,
    baseAccounts: world.baseAccounts,
    baseStorage: world.baseStorage,
    triggerPrewarm: false,
  });

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks);
      const bodyStr = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
      const parsed = JSON.parse(bodyStr);
      const handleOne = async (rpc: { id: number; method: string; params: unknown[] }) => {
        observedMethods.push(rpc.method);
        if (rpc.method === "eth_getBalance") {
          const acc = accountMap.get(String(rpc.params[0]).toLowerCase());
          return { jsonrpc: "2.0", id: rpc.id, result: acc?.balance ?? "0x0" };
        }
        if (rpc.method === "eth_getTransactionCount") {
          const acc = accountMap.get(String(rpc.params[0]).toLowerCase());
          return { jsonrpc: "2.0", id: rpc.id, result: `0x${(acc?.nonce ?? 0).toString(16)}` };
        }
        if (rpc.method === "eth_getCode") {
          const acc = accountMap.get(String(rpc.params[0]).toLowerCase());
          return { jsonrpc: "2.0", id: rpc.id, result: acc?.code ?? "0x" };
        }
        if (rpc.method === "eth_getStorageAt") {
          const key = `${String(rpc.params[0]).toLowerCase()}:${String(rpc.params[1]).toLowerCase()}`;
          return { jsonrpc: "2.0", id: rpc.id, result: storageMap.get(key) ?? "0x" + "0".repeat(64) };
        }
        if (rpc.method === "eth_simulateV1") {
          remoteSimCount++;
          if (failRemoteSim) {
            return { jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message: "simulated remote failure" } };
          }
          const bsc = (rpc.params[0] as { blockStateCalls: Array<Record<string, unknown>> }).blockStateCalls[0]!;
          const blockOverrides = bsc.blockOverrides as Record<string, string>;
          const rawOverrides = bsc.stateOverrides as Record<string, { balance?: string; code?: string; stateDiff?: Record<string, string> }>;
          const calls = bsc.calls as Array<{ from: string; to: string; data: string; gas: string; gasPrice: string; value?: string }>;
          const localOverrides = Object.entries(rawOverrides).map(([addr, ov]) => {
            const isSyntheticRecorder = ov.code !== undefined && ov.balance === undefined && !accountMap.has(addr.toLowerCase());
            return {
              address: addr,
              ...(ov.balance !== undefined ? { balance: ov.balance } : isSyntheticRecorder ? { balance: "0x0", nonce: 0 } : {}),
              ...(ov.code !== undefined ? { code: ov.code } : {}),
              ...(ov.stateDiff ? { stateDiff: Object.entries(ov.stateDiff) as Array<[string, string]> } : {}),
            };
          });
          const out = await refOracle.runEnvelopes({
            header,
            targetEnv: {
              number: Number(BigInt(blockOverrides.number!)),
              timestamp: Number(BigInt(blockOverrides.time!)),
              gasLimit: Number(BigInt(blockOverrides.gasLimit!)),
              baseFeePerGas: Number(BigInt(blockOverrides.baseFeePerGas!)),
              feeRecipient: (blockOverrides.feeRecipient ?? FEE_RECIPIENT).toLowerCase(),
              excessBlobGas: 0,
            },
            requiredCodeBundleIds: [],
            envelopes: [
              {
                id: "ref",
                stateOverrides: localOverrides,
                calls: calls.map((c) => ({
                  from: c.from,
                  to: c.to,
                  data: c.data,
                  value: c.value ?? "0x0",
                  gasLimit: Number(BigInt(c.gas)),
                  gasPrice: Number(BigInt(c.gasPrice)),
                })),
              },
            ],
            learnOnMiss: false,
          });
          const envOut = out.outcomes[0]!;
          return {
            jsonrpc: "2.0",
            id: rpc.id,
            result: [
              {
                number: blockOverrides.number,
                hash: "0x" + "dd".repeat(32),
                parentHash: header.hash,
                timestamp: blockOverrides.time,
                gasLimit: blockOverrides.gasLimit,
                baseFeePerGas: blockOverrides.baseFeePerGas,
                calls: envOut.calls.map((c) => ({ status: c.status, gasUsed: c.gasUsed, returnData: c.returnData, logs: [] })),
              },
            ],
          };
        }
        return { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: `unsupported ${rpc.method}` } };
      };

      const payload = Array.isArray(parsed)
        ? await Promise.all(parsed.map(handleOne))
        : await handleOne(parsed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const rpcUrl = `http://127.0.0.1:${port}`;

  const runner = new StateStreamLocalR2Runner({
    mode: "on",
    rpcUrl,
    binaryPath: REVM_RELEASE_BIN,
    enableBackgroundLearner: true,
    maxThreads: 2,
  });

  try {
    // Start block with ZERO prewarmed storage/accounts -> forces cold miss + learner!
    await runner.setBlock({
      header,
      feeRecipient: FEE_RECIPIENT,
      baseAccounts: [],
      baseStorage: [],
      triggerPrewarm: false,
    });

    const sim = new EthSimulateV1Simulator(rpcUrl, EXECUTOR, OWNER, world.v4Code, true, undefined, {
      localR2Runner: runner,
    });

    const frame1Diff: Record<string, Record<string, string>> = {};
    for (const p of world.pools) {
      frame1Diff[p.address] = { ["0x" + "0".repeat(63) + "2"]: ABI.encode(["uint256"], [7n]) };
    }

    // Frame 1: local cache misses -> falls back fail-closed to remote Alchemy AND enqueues background learner.
    const r1 = await sim.simulateStartupPrefixBatch(
      world.inputs,
      { source, header, extraStateDiffOverrides: frame1Diff, blockFeeRecipient: FEE_RECIPIENT },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5_000 },
      12,
    );
    assert.equal(remoteSimCount, 1, "cold miss must fall back to remote Alchemy");
    assert.equal(r1.length, 4);
    assert.equal(r1[0]!.receipts[2]!.amountOut, expectedAmountOut(world.seedAmount, world.pools[0]!.rateNum, 7n));

    // Wait briefly for the single-concurrency background learner to learn all cold slots in one pass.
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(!observedMethods.includes("debug_traceCall"), "background learner must NEVER call debug_traceCall");

    // Frame 2: NO stateDiff -> MUST hit local cache (0 remote RPCs) AND return CANONICAL 50 bps fee,
    // proving frame 1's mergedStateDiff (7 bps) NEVER contaminated canonical base cache!
    const remoteBeforeF2 = remoteSimCount;
    const r2 = await sim.simulateStartupPrefixBatch(
      world.inputs,
      { source, header, blockFeeRecipient: FEE_RECIPIENT },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5_000 },
      12,
    );
    assert.equal(remoteSimCount, remoteBeforeF2, "frame 2 must hit learned local cache with 0 remote eth_simulateV1 RPCs");
    for (let i = 0; i < 4; i++) {
      assert.equal(
        r2[i]!.receipts[2]!.amountOut,
        expectedAmountOut(world.seedAmount, world.pools[i]!.rateNum, 50n),
        "learned base cache must hold canonical 50 bps fee, NEVER frame 1's mergedStateDiff (7 bps)",
      );
    }

    // Verify fail-closed when local misses on a brand-new block AND remote fallback fails!
    failRemoteSim = true;
    const header2 = makeHeader(26_676_194, "cc", "bb");
    await runner.setBlock({ header: header2, feeRecipient: FEE_RECIPIENT, triggerPrewarm: false });
    await assert.rejects(
      () =>
        sim.simulateStartupPrefixBatch(
          world.inputs,
          { source: { number: header2.number, hash: header2.hash, generation: 2 }, header: header2, blockFeeRecipient: FEE_RECIPIENT },
          { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5_000 },
          12,
        ),
      /final simulation RPC error/i,
    );
  } finally {
    await runner.close();
    await refOracle.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Stage 2 reorg eviction, EIP-7702 & proxy slot per-block refresh, P0>P2 priority, non-destructive abort storm, and busy fallback", async (t) => {
  if (!existsSync(REVM_RELEASE_BIN)) {
    t.skip("revm-sim release binary not built yet");
    return;
  }
  const CONTRACT_IMMUTABLE = "0x000000000000000000000000000000000000e001";
  const EOA_EIP7702 = "0x000000000000000000000000000000000000e002";
  const PROXY_IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
  const EIP7702_CODE = "0xef0100" + "22".repeat(20);
  const IMMUTABLE_CODE = "0x602a60005260206000f3";

  let getCodeCallsForImmutable = 0;
  let getCodeCallsFor7702 = 0;
  let getStorageCallsForProxy = 0;
  let blockImplVal = ABI.encode(["address"], ["0x0000000000000000000000000000000000001001"]);

  const prewarmRpcBatch = async (calls: readonly { readonly method: string; readonly params: readonly unknown[] }[]) => {
    return calls.map((c) => {
      const addr = String(c.params[0]).toLowerCase();
      if (c.method === "eth_getBalance") return "0x100";
      if (c.method === "eth_getTransactionCount") return "0x1";
      if (c.method === "eth_getCode") {
        if (addr === CONTRACT_IMMUTABLE) {
          getCodeCallsForImmutable++;
          return IMMUTABLE_CODE;
        }
        if (addr === EOA_EIP7702) {
          getCodeCallsFor7702++;
          return EIP7702_CODE;
        }
        return "0x";
      }
      if (c.method === "eth_getStorageAt") {
        if (addr === CONTRACT_IMMUTABLE && String(c.params[1]).toLowerCase() === PROXY_IMPL_SLOT) {
          getStorageCallsForProxy++;
          return blockImplVal;
        }
        return "0x" + "0".repeat(64);
      }
      throw new Error(`unexpected prewarm method ${c.method}`);
    });
  };

  const runner = new StateStreamLocalR2Runner({
    mode: "on",
    binaryPath: REVM_RELEASE_BIN,
    prewarmRpcBatch,
    enableBackgroundLearner: false,
    staticHotAddresses: [CONTRACT_IMMUTABLE, EOA_EIP7702],
  });
  runner.addHotSlot(CONTRACT_IMMUTABLE, PROXY_IMPL_SLOT);

  try {
    // Block 100: initial prewarm fetches both codes + proxy slot
    const h100 = makeHeader(100, "10", "00");
    await runner.setBlock({ header: h100, feeRecipient: FEE_RECIPIENT });
    await runner.waitForPrewarm();
    assert.equal(getCodeCallsForImmutable, 1);
    assert.equal(getCodeCallsFor7702, 1);
    assert.equal(getStorageCallsForProxy, 1);

    // Block 101 (normal progression, parentHash === h100.hash):
    // - Immutable contract REUSES cross-block code (0 new eth_getCode!)
    // - EIP-7702 EOA ALWAYS re-fetches eth_getCode!
    // - Proxy implementation slot ALWAYS re-fetches eth_getStorageAt!
    // Also test P0 priority preemption: hold P0 lease for 25ms during setBlock!
    blockImplVal = ABI.encode(["address"], ["0x0000000000000000000000000000000000001002"]);
    const releaseP0 = runner.enterPriorityWork("p0");
    setTimeout(releaseP0, 25);
    const h101 = makeHeader(101, "11", "10", 1_797_825_182);
    const set101 = await runner.setBlock({ header: h101, feeRecipient: FEE_RECIPIENT });
    assert.equal(set101.isReorg, false);
    await runner.waitForPrewarm();
    assert.ok(runner.stats().prewarmDeferredByPriority > 0, "P2 prewarm must yield to active P0 hot work");
    assert.equal(getCodeCallsForImmutable, 1, "EIP-6780 immutable contract code must be reused across normal blocks");
    assert.equal(getCodeCallsFor7702, 2, "EIP-7702 delegation MUST be re-read every block");
    assert.equal(getStorageCallsForProxy, 2, "proxy implementation slot MUST be re-read every block");

    // Reorg at block 101' (same height, different hash): MUST evict cross-block code cache!
    const h101Reorg = makeHeader(101, "12", "10", 1_797_825_182);
    const setReorg = await runner.setBlock({ header: h101Reorg, feeRecipient: FEE_RECIPIENT });
    assert.equal(setReorg.isReorg, true);
    await runner.waitForPrewarm();
    assert.equal(runner.stats().reorgResets, 1);
    assert.equal(getCodeCallsForImmutable, 2, "reorg MUST evict persistent contract code and re-fetch");

    // Non-destructive abort storm + busy-worker fallback:
    // Prepare a real cache hit block, then fire 10 aborted calls + overlapping busy check!
    const world = buildTestWorld(4);
    const h102 = makeHeader(102, "13", "12", 1_797_825_194);
    const ownerProbeCode = buildBatchProbeOwnerCode(EXECUTOR);
    const recorderCode = buildBatchRecorderCode(EXECUTOR, OWNER);
    const ownerBid = runner.registerCodeBundle(ownerProbeCode);
    const recBid = runner.registerCodeBundle(recorderCode);
    const botvmBid = runner.registerCodeBundle(world.v4Code.code);
    await runner.setBlock({
      header: h102,
      feeRecipient: FEE_RECIPIENT,
      baseAccounts: world.baseAccounts,
      baseStorage: world.baseStorage,
      triggerPrewarm: false,
    });
    const batchItems = world.inputs.map((inp) => buildStartupBatchItem(compileStartupPrefix(inp, EXECUTOR), true)!);
    const diagKey = "0x" + "11".repeat(32);
    const envPayload = {
      id: "storm-env",
      stateOverrides: [
        { address: OWNER, balance: "0x21e19e0c9bab2400000", codeBundleId: ownerBid },
        { address: EXECUTOR, balance: "0x0", codeBundleId: botvmBid, stateDiff: [[HOP_DIAGNOSTIC_SLOT, diagKey]] as Array<[string, string]> },
        ...batchItems.map((it) => ({ address: it.compiled.recorder, balance: "0x0", nonce: 0, codeBundleId: recBid })),
      ],
      calls: [
        {
          from: OWNER,
          to: OWNER,
          data: encodeStartupBatchCalldata(batchItems, STARTUP_BATCH_ITEM_GAS_CAP),
          value: "0x0",
          gasLimit: 16_777_216,
          gasPrice: 1_000_000_000,
        },
      ],
    };
    const targetEnv = {
      number: h102.number + 1,
      timestamp: h102.timestamp + 12,
      gasLimit: Number(h102.gasLimit),
      baseFeePerGas: Number(h102.baseFeePerGas),
      feeRecipient: FEE_RECIPIENT,
      excessBlobGas: 0,
    };

    for (let k = 0; k < 8; k++) {
      const ac = new AbortController();
      const p = runner.runEnvelopes({
        header: h102,
        targetEnv,
        requiredCodeBundleIds: [ownerBid, recBid, botvmBid],
        envelopes: [envPayload],
        signal: ac.signal,
        deadlineAtMs: Date.now() + 2_000,
      });
      // Immediately fire a concurrent call -> must return busy fallback WITHOUT queuing or killing!
      const busyRes = await runner.runEnvelopes({
        header: h102,
        targetEnv,
        requiredCodeBundleIds: [ownerBid, recBid, botvmBid],
        envelopes: [envPayload],
        deadlineAtMs: Date.now() + 2_000,
      });
      assert.equal(busyRes.kind, "fallback");
      assert.equal(busyRes.reason, "busy");
      ac.abort();
      await assert.rejects(() => p, (e: unknown) => e instanceof StateCallAbortedError);
      // Let fast (<5ms) Rust response drain cleanly before next iteration
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(runner.stats().daemonKillCount, 0, "abort storm MUST NOT SIGKILL daemon");
    assert.equal(runner.stats().daemonSpawnCount, 1, "daemon must stay alive across abort storm");
    assert.ok(runner.stats().fallbackBusyCount >= 8);

    // Next normal call must still hit warm cache immediately!
    const cleanHit = await runner.runEnvelopes({
      header: h102,
      targetEnv,
      requiredCodeBundleIds: [ownerBid, recBid, botvmBid],
      envelopes: [envPayload],
      deadlineAtMs: Date.now() + 2_000,
    });
    assert.equal(cleanHit.kind, "executed");
    assert.equal(cleanHit.outcomes[0]!.ok, true);
  } finally {
    await runner.close();
  }
});

test("Stage 2 SHADOW mode: pre-cache independent diff never mutates remote results and detects exact match vs injected mismatch", async (t) => {
  if (!existsSync(REVM_RELEASE_BIN)) {
    t.skip("revm-sim release binary not built yet");
    return;
  }
  const world = buildTestWorld(4);
  const header = makeHeader(26_676_200, "ee", "dd");
  const source = { number: header.number, hash: header.hash, generation: 1 };

  // Remote mock server powered by exact reference oracle (so remote Alchemy returns genuine receipts)
  const refOracle = new StateStreamLocalR2Runner({
    mode: "on",
    binaryPath: REVM_RELEASE_BIN,
    enableBackgroundLearner: false,
    maxThreads: 1,
  });
  await refOracle.setBlock({
    header,
    feeRecipient: FEE_RECIPIENT,
    baseAccounts: world.baseAccounts,
    baseStorage: world.baseStorage,
    triggerPrewarm: false,
  });

  const accountAddrs = new Set(world.baseAccounts.map((a) => a.address.toLowerCase()));
  let remoteCalls = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      remoteCalls++;
      const raw = Buffer.concat(chunks);
      const bodyStr = req.headers["content-encoding"] === "gzip" ? gunzipSync(raw).toString("utf8") : raw.toString("utf8");
      const rpc = JSON.parse(bodyStr);
      const bsc = rpc.params[0].blockStateCalls[0];
      const bo = bsc.blockOverrides;
      const rawOv = bsc.stateOverrides as Record<string, { balance?: string; code?: string; stateDiff?: Record<string, string> }>;
      const localOv = Object.entries(rawOv).map(([addr, ov]) => {
        const isSynthetic = ov.code !== undefined && ov.balance === undefined && !accountAddrs.has(addr.toLowerCase());
        return {
          address: addr,
          ...(ov.balance !== undefined ? { balance: ov.balance } : isSynthetic ? { balance: "0x0", nonce: 0 } : {}),
          ...(ov.code !== undefined ? { code: ov.code } : {}),
          ...(ov.stateDiff ? { stateDiff: Object.entries(ov.stateDiff) as Array<[string, string]> } : {}),
        };
      });
      const out = await refOracle.runEnvelopes({
        header,
        targetEnv: {
          number: Number(BigInt(bo.number)),
          timestamp: Number(BigInt(bo.time)),
          gasLimit: Number(BigInt(bo.gasLimit)),
          baseFeePerGas: Number(BigInt(bo.baseFeePerGas)),
          feeRecipient: (bo.feeRecipient ?? FEE_RECIPIENT).toLowerCase(),
          excessBlobGas: 0,
        },
        requiredCodeBundleIds: [],
        envelopes: [
          {
            id: "ref",
            stateOverrides: localOv,
            calls: (bsc.calls as Array<{ from: string; to: string; data: string; gas: string; gasPrice: string }>).map((c) => ({
              from: c.from,
              to: c.to,
              data: c.data,
              value: "0x0",
              gasLimit: Number(BigInt(c.gas)),
              gasPrice: Number(BigInt(c.gasPrice)),
            })),
          },
        ],
        learnOnMiss: false,
      });
      const envOut = out.outcomes[0]!;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: [
            {
              number: bo.number,
              hash: "0x" + "ff".repeat(32),
              parentHash: header.hash,
              timestamp: bo.time,
              gasLimit: bo.gasLimit,
              baseFeePerGas: bo.baseFeePerGas,
              calls: envOut.calls.map((c) => ({ status: c.status, gasUsed: c.gasUsed, returnData: c.returnData, logs: [] })),
            },
          ],
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };

  const shadowRunner = new StateStreamLocalR2Runner({
    mode: "shadow",
    binaryPath: REVM_RELEASE_BIN,
    enableBackgroundLearner: false,
  });

  try {
    await shadowRunner.setBlock({
      header,
      feeRecipient: FEE_RECIPIENT,
      baseAccounts: world.baseAccounts,
      baseStorage: world.baseStorage,
      triggerPrewarm: false,
    });
    const sim = new EthSimulateV1Simulator(
      `http://127.0.0.1:${port}`,
      EXECUTOR,
      OWNER,
      world.v4Code,
      true,
      undefined,
      { localR2Runner: shadowRunner },
    );

    // 1. Exact parity case
    const remoteOut1 = await sim.simulateStartupPrefixBatch(
      world.inputs,
      { source, header, blockFeeRecipient: FEE_RECIPIENT },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5_000 },
      12,
    );
    await shadowRunner.waitForShadow();
    assert.equal(remoteCalls, 1, "shadow mode MUST always execute authoritative remote Alchemy");
    assert.equal(shadowRunner.stats().shadow.framesCompared, 1);
    assert.equal(shadowRunner.stats().shadow.matchedProbes, 4);
    assert.equal(shadowRunner.stats().shadow.mismatchedProbes, 0);
    assert.equal(remoteOut1[0]!.receipts[2]!.amountOut, expectedAmountOut(world.seedAmount, world.pools[0]!.rateNum, 50n));

    // 2. Deliberately skew shadow local base cache slot 2 on pool 0 (100 bps instead of 50 bps):
    // Remote return value MUST remain 100% untouched (50 bps), while shadow diff detects the exact mismatch!
    await shadowRunner.patchBase({
      parentHash: header.hash,
      storage: [{ address: world.pools[0]!.address, slot: "0x" + "0".repeat(63) + "2", value: ABI.encode(["uint256"], [100n]) }],
    });
    const remoteOut2 = await sim.simulateStartupPrefixBatch(
      world.inputs,
      { source, header, blockFeeRecipient: FEE_RECIPIENT },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 5_000 },
      12,
    );
    await shadowRunner.waitForShadow();
    assert.equal(
      remoteOut2[0]!.receipts[2]!.amountOut,
      expectedAmountOut(world.seedAmount, world.pools[0]!.rateNum, 50n),
      "shadow mode divergence MUST NEVER pollute authoritative remote results",
    );
    assert.equal(shadowRunner.stats().shadow.framesCompared, 2);
    assert.equal(shadowRunner.stats().shadow.mismatchedProbes, 1);
    assert.equal(shadowRunner.stats().shadow.lastMismatch?.probeIndex, 0);
  } finally {
    await shadowRunner.close();
    await refOracle.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("Stage 2 Astra P0 regressions: busy-reorg latch (P0-01), verified BLOCKHASH ancestry (P0-02), strict prewarm null rejection (P0-03), active hard watchdog + prewarm abort (P0-05/08), and Rust chainId/codeHash/atomic-patch invariants (P0-09/10/11)", async (t) => {
  if (!existsSync(REVM_RELEASE_BIN)) {
    t.skip("revm-sim release binary not built yet");
    return;
  }

  // --- P0-01 + P0-03 + P0-08: Busy reorg preserves isReorg, null prewarm never fabricates zero, stale prewarm aborts ---
  const CONTRACT_X = "0x000000000000000000000000000000000000f001";
  const SLOT_0 = "0x" + "0".repeat(64);
  const CODE_RETURN_42 = "0x602a60005260206000f3";
  let getCodeCalls = 0;
  let prewarmNullMode = false;
  let blockAPrewarmSignal: AbortSignal | undefined;

  const prewarmRpcBatch = async (
    calls: readonly { readonly method: string; readonly params: readonly unknown[] }[],
    signal?: AbortSignal,
  ) => {
    if (prewarmNullMode) {
      // Return null for storage -> P0-03 MUST reject and NEVER write 0x00..00!
      return calls.map((c) => (c.method === "eth_getStorageAt" ? null : "0x0"));
    }
    const blockTag = calls[0]?.params[1] as { blockHash?: string } | undefined;
    if (blockTag?.blockHash === "0x" + "21".repeat(32)) {
      blockAPrewarmSignal = signal;
      // Hang until aborted by head advance (P0-08)
      await new Promise<void>((resolveWait, rejectWait) => {
        signal?.addEventListener("abort", () => rejectWait(new Error("aborted")), { once: true });
        setTimeout(resolveWait, 2_000);
      });
    }
    return calls.map((c) => {
      const addr = String(c.params[0]).toLowerCase();
      if (c.method === "eth_getBalance") return "0x100";
      if (c.method === "eth_getTransactionCount") return "0x1";
      if (c.method === "eth_getCode") {
        if (addr === CONTRACT_X) {
          getCodeCalls++;
          return CODE_RETURN_42;
        }
        return "0x";
      }
      if (c.method === "eth_getStorageAt") return ABI.encode(["uint256"], [77n]);
      return "0x0";
    });
  };

  const runner = new StateStreamLocalR2Runner({
    mode: "on",
    binaryPath: REVM_RELEASE_BIN,
    prewarmRpcBatch,
    enableBackgroundLearner: false,
    staticHotAddresses: [CONTRACT_X],
  });
  runner.addHotSlot(CONTRACT_X, SLOT_0);

  try {
    // Seed Block A (height 200) -> caches CONTRACT_X in Rust persistent_codes
    const hA = makeHeader(200, "20", "19");
    await runner.setBlock({ header: hA, feeRecipient: FEE_RECIPIENT });
    await runner.waitForPrewarm();
    assert.equal(getCodeCalls, 1);

    // P0-08: Advance to Block A+1 whose prewarm hangs; then advance to Block A+2 -> A+1 signal MUST abort!
    const hA1 = makeHeader(201, "21", "20", 1_797_825_182);
    await runner.setBlock({ header: hA1, feeRecipient: FEE_RECIPIENT });
    await new Promise((r) => setTimeout(r, 20));
    const hA2 = makeHeader(202, "22", "21", 1_797_825_194);
    await runner.setBlock({ header: hA2, feeRecipient: FEE_RECIPIENT });
    await runner.waitForPrewarm();
    assert.equal(blockAPrewarmSignal?.aborted, true, "P0-08: stale prewarm HTTP signal must abort on head advance");

    // P0-01: While daemon is busy with an in-flight runEnvelopes, receive Reorg Block B (same height 202, diff hash)
    const targetEnvA2 = {
      number: hA2.number + 1,
      timestamp: hA2.timestamp + 12,
      gasLimit: Number(hA2.gasLimit),
      baseFeePerGas: Number(hA2.baseFeePerGas),
      feeRecipient: FEE_RECIPIENT,
      excessBlobGas: 0,
    };
    const inFlightRun = runner.runEnvelopes({
      header: hA2,
      targetEnv: targetEnvA2,
      requiredCodeBundleIds: [],
      envelopes: [{ id: "e", stateOverrides: [], calls: [{ from: OWNER, to: CONTRACT_X, data: "0x", gasLimit: 100_000 }] }],
    });
    const hReorgB = makeHeader(202, "23", "21", 1_797_825_194);
    const busySet = await runner.setBlock({ header: hReorgB, feeRecipient: FEE_RECIPIENT });
    assert.equal(busySet.skippedBusy, true);
    assert.equal(busySet.isReorg, true);
    await inFlightRun;

    // Now daemon is idle -> re-sync hReorgB MUST STILL pass isReorg=true and evict persistent_codes -> re-fetches eth_getCode!
    const retrySet = await runner.setBlock({ header: hReorgB, feeRecipient: FEE_RECIPIENT });
    assert.equal(retrySet.ok, true);
    assert.equal(retrySet.isReorg, true, "P0-01: latched pendingReorg must survive busy skip");
    await runner.waitForPrewarm();
    assert.equal(getCodeCalls, 2, "P0-01: Rust persistent_codes must have been cleared on latched reorg");

    // P0-03: Prewarm returning null storage must fail closed and NOT write zero storage into cache
    prewarmNullMode = true;
    const hNull = makeHeader(203, "24", "23", 1_797_825_206);
    const readSlot0Code = "0x5f5460005260206000f3";
    await runner.setBlock({
      header: hNull,
      feeRecipient: FEE_RECIPIENT,
      baseAccounts: [
        { address: OWNER, balance: "0x21e19e0c9bab2400000", nonce: 1 },
        { address: FEE_RECIPIENT, balance: "0x0", nonce: 0, exists: true },
        { address: CONTRACT_X, balance: "0x0", nonce: 1, code: readSlot0Code },
      ],
      baseStorage: [],
    });
    await runner.waitForPrewarm();
    const afterNullPrewarm = await runner.runEnvelopes({
      header: hNull,
      targetEnv: { ...targetEnvA2, number: hNull.number + 1, timestamp: hNull.timestamp + 12 },
      requiredCodeBundleIds: [],
      envelopes: [{ id: "s0", stateOverrides: [], calls: [{ from: OWNER, to: CONTRACT_X, data: "0x", gasLimit: 100_000 }] }],
    });
    assert.equal(afterNullPrewarm.kind, "executed");
    assert.equal(afterNullPrewarm.outcomes[0]!.ok, false);
    assert.match(afterNullPrewarm.outcomes[0]!.cacheMiss ?? "", /storage miss/i, "P0-03: null RPC result must NOT fabricate zero storage");
  } finally {
    await runner.close();
  }

  // --- P0-02: Learner BLOCKHASH anchored strictly to parentHash chain (never calls eth_getBlockByNumber) ---
  const BLOCKHASH_CONTRACT = "0x000000000000000000000000000000000000f002";
  // Returns (BLOCKHASH(NUMBER - 1), BLOCKHASH(NUMBER - 2))
  const blockhashCode = "0x6001430340600052600243034060205260406000f3";
  const parentHash2 = "0x" + "a1".repeat(32);
  const grandParentHash = "0x" + "a0".repeat(32);
  let sawGetBlockByNumber = false;
  let sawGetBlockByHash = false;

  const bhServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const handle = (rpc: { id: number; method: string; params: unknown[] }) => {
        if (rpc.method === "eth_getBlockByNumber") {
          sawGetBlockByNumber = true;
          return { jsonrpc: "2.0", id: rpc.id, result: { number: "0x12c", hash: "0x" + "ff".repeat(32), parentHash: "0x" + "ee".repeat(32) } };
        }
        if (rpc.method === "eth_getBlockByHash") {
          sawGetBlockByHash = true;
          assert.equal(String(rpc.params[0]).toLowerCase(), parentHash2);
          return { jsonrpc: "2.0", id: rpc.id, result: { number: "0x12c", hash: parentHash2, parentHash: grandParentHash } };
        }
        if (rpc.method === "eth_getBalance") return { jsonrpc: "2.0", id: rpc.id, result: "0x21e19e0c9bab2400000" };
        if (rpc.method === "eth_getTransactionCount") return { jsonrpc: "2.0", id: rpc.id, result: "0x1" };
        if (rpc.method === "eth_getCode") {
          return { jsonrpc: "2.0", id: rpc.id, result: String(rpc.params[0]).toLowerCase() === BLOCKHASH_CONTRACT ? blockhashCode : "0x" };
        }
        return { jsonrpc: "2.0", id: rpc.id, result: "0x" + "0".repeat(64) };
      };
      const out = Array.isArray(parsed) ? parsed.map(handle) : handle(parsed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((r) => bhServer.listen(0, "127.0.0.1", r));
  const { port: bhPort } = bhServer.address() as { port: number };
  const bhRunner = new StateStreamLocalR2Runner({
    mode: "on",
    rpcUrl: `http://127.0.0.1:${bhPort}`,
    binaryPath: REVM_RELEASE_BIN,
    enableBackgroundLearner: true,
  });
  try {
    const h300 = makeHeader(300, "a1", "a0");
    await bhRunner.setBlock({ header: h300, feeRecipient: FEE_RECIPIENT, triggerPrewarm: false });
    const tEnv301 = {
      number: 301,
      timestamp: h300.timestamp + 12,
      gasLimit: Number(h300.gasLimit),
      baseFeePerGas: Number(h300.baseFeePerGas),
      feeRecipient: FEE_RECIPIENT,
      excessBlobGas: 0,
    };
    const miss1 = await bhRunner.runEnvelopes({
      header: h300,
      targetEnv: tEnv301,
      requiredCodeBundleIds: [],
      envelopes: [{ id: "bh", stateOverrides: [], calls: [{ from: OWNER, to: BLOCKHASH_CONTRACT, data: "0x", gasLimit: 100_000 }] }],
    });
    assert.equal(miss1.outcomes[0]!.ok, false);
    await new Promise((r) => setTimeout(r, 200));
    const hit2 = await bhRunner.runEnvelopes({
      header: h300,
      targetEnv: tEnv301,
      requiredCodeBundleIds: [],
      envelopes: [{ id: "bh", stateOverrides: [], calls: [{ from: OWNER, to: BLOCKHASH_CONTRACT, data: "0x", gasLimit: 100_000 }] }],
    });
    assert.equal(sawGetBlockByNumber, false, "P0-02: learner must NEVER call unpinned eth_getBlockByNumber");
    assert.equal(sawGetBlockByHash, true, "P0-02: learner must verify ancestors via eth_getBlockByHash parentHash chain");
    assert.equal(hit2.outcomes[0]!.ok, true);
    const [obsParent, obsGrandParent] = ABI.decode(["bytes32", "bytes32"], hit2.outcomes[0]!.calls[0]!.returnData);
    assert.equal(obsParent.toLowerCase(), parentHash2);
    assert.equal(obsGrandParent.toLowerCase(), grandParentHash);
  } finally {
    await bhRunner.close();
    await new Promise<void>((r) => bhServer.close(() => r()));
  }

  // --- P0-05 + P0-06: Active hard watchdog recycles wedged child even after caller abort ---
  const tmp = mkdtempSync(join(tmpdir(), "r2-wd-"));
  const hangBin = join(tmp, "hang-daemon.sh");
  writeFileSync(hangBin, "#!/bin/sh\nwhile read line; do sleep 60; done\n");
  chmodSync(hangBin, 0o755);
  const wdRunner = new StateStreamLocalR2Runner({
    mode: "on",
    binaryPath: hangBin,
    enableBackgroundLearner: false,
    hardWatchdogOverflowMs: 80,
  });
  try {
    const ac = new AbortController();
    const p = wdRunner.setBlock({
      header: makeHeader(400, "40", "39"),
      feeRecipient: FEE_RECIPIENT,
      triggerPrewarm: false,
      signal: ac.signal,
      deadlineAtMs: Date.now() + 50,
    });
    ac.abort();
    await assert.rejects(() => p, (e: unknown) => e instanceof StateCallAbortedError);
    assert.equal(wdRunner.isBusy(), true, "immediately after abort, abandoned op is still pending until watchdog");
    assert.equal(wdRunner.stats().daemonKillCount, 0, "abort itself must remain non-destructive");
    // Wait past hardWatchdogDelayMs (50 + 80 = 130ms) -> active watchdog timer MUST recycle wedged child!
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(wdRunner.isBusy(), false, "P0-05: active hard watchdog must clear wedged activeRequest");
    assert.equal(wdRunner.stats().daemonKillCount, 1, "P0-05: wedged daemon must be recycled by watchdog");
  } finally {
    await wdRunner.close();
    rmSync(tmp, { recursive: true, force: true });
  }

  // --- P0-09 + P0-10 + P0-11: Direct Rust daemon protocol integrity checks ---
  const child = spawn(REVM_RELEASE_BIN, ["serve"], { stdio: ["pipe", "pipe", "ignore"] });
  let buf = "";
  const nextLine = (): Promise<Record<string, unknown>> =>
    new Promise((resolveLine) => {
      const check = () => {
        const idx = buf.indexOf("\n");
        if (idx !== -1) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          child.stdout.off("data", onData);
          resolveLine(JSON.parse(line));
        }
      };
      const onData = (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        check();
      };
      child.stdout.on("data", onData);
      check();
    });
  let reqId = 0;
  const epoch = "p0-protocol-test";
  const sendRaw = async (op: string, payload: Record<string, unknown>) => {
    child.stdin.write(JSON.stringify({ epoch, requestId: String(++reqId), op, ...payload }) + "\n");
    return nextLine();
  };
  try {
    const parentH = "0x" + "55".repeat(32);
    const tEnv = {
      number: 501,
      timestamp: 1_797_825_182,
      gasLimit: 36_000_000,
      baseFeePerGas: 1_000_000_000,
      feeRecipient: FEE_RECIPIENT,
      excessBlobGas: 0,
    };

    // P0-09: Reject non-mainnet chainId != 1
    const badChain = await sendRaw("streamSetBlock", { chainId: 10, parentHash: parentH, targetEnv: tEnv });
    assert.equal(badChain.ok, false, "P0-09: non-mainnet chainId must be rejected");

    // P0-10: Reject mismatched codeBundleId != keccak256(code)
    const badBundle = await sendRaw("streamSetBlock", {
      chainId: 1,
      parentHash: parentH,
      targetEnv: tEnv,
      codeBundles: [{ id: keccak256("0x6001"), code: "0x6002" }],
    });
    assert.equal(badBundle.ok, false, "P0-10: mismatched codeBundleId content hash must be rejected");

    // P0-11: Atomic patch — failed streamPatchBase MUST NOT leak earlier valid items into next snapshot!
    const readSlot0 = "0x5f5460005260206000f3";
    const okSet = await sendRaw("streamSetBlock", {
      chainId: 1,
      parentHash: parentH,
      targetEnv: tEnv,
      baseAccounts: [
        { address: OWNER, balance: "0x21e19e0c9bab2400000", nonce: 1 },
        { address: FEE_RECIPIENT, balance: "0x0", nonce: 0, exists: true },
        { address: CONTRACT_X, balance: "0x0", nonce: 1, code: readSlot0 },
      ],
      baseStorage: [{ address: CONTRACT_X, slot: SLOT_0, value: ABI.encode(["uint256"], [50n]) }],
    });
    assert.equal(okSet.ok, true);

    const badPatch = await sendRaw("streamPatchBase", {
      parentHash: parentH,
      storage: [
        { address: CONTRACT_X, slot: SLOT_0, value: ABI.encode(["uint256"], [999n]) },
        { address: "0xnot-an-address", slot: SLOT_0, value: ABI.encode(["uint256"], [1n]) },
      ],
    });
    assert.equal(badPatch.ok, false, "malformed second storage item must reject entire patch");

    // Apply an unrelated valid patch -> MUST NOT publish the aborted 999n write!
    const unrelatedPatch = await sendRaw("streamPatchBase", {
      parentHash: parentH,
      storage: [{ address: CONTRACT_X, slot: "0x" + "0".repeat(63) + "9", value: ABI.encode(["uint256"], [1n]) }],
    });
    assert.equal(unrelatedPatch.ok, true);

    const runAfter = await sendRaw("streamRunR2", {
      chainId: 1,
      parentHash: parentH,
      targetEnv: tEnv,
      envelopes: [{ id: "atom", stateOverrides: [], calls: [{ from: OWNER, to: CONTRACT_X, data: "0x", gasLimit: 100_000 }] }],
    });
    assert.equal(runAfter.ok, true);
    const streamObj = runAfter.stream as { outcomes: Array<{ ok: boolean; calls: Array<{ returnData: string }> }> };
    assert.equal(streamObj.outcomes[0]!.ok, true);
    const [val] = ABI.decode(["uint256"], streamObj.outcomes[0]!.calls[0]!.returnData);
    assert.equal(val, 50n, "P0-11: aborted patch write (999n) must NEVER leak into subsequent snapshots");
  } finally {
    child.stdin.end();
    child.kill("SIGKILL");
  }
});

test("Stage 2 learner-to-prewarm feedback loop: Block N learned keys auto-prewarm Block N+1 for frame-1 hit", async () => {
  const TARGET_A = "0x9999000000000000000000000000000000000001";
  const SLOT_1 = "0x" + "0".repeat(63) + "1";
  const SLOT_2 = "0x" + "0".repeat(63) + "2";
  // Bytecode: SLOAD(1) + SLOAD(2) -> return 32-byte sum
  const sumSlotsCode = "0x6001546002540160005260206000f3";
  const h1 = "0x" + "71".repeat(32);
  const h2 = "0x" + "72".repeat(32);

  let storageReadsH2 = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const replies = items.map((item: { id: number; method: string; params: unknown[] }) => {
        const tag = item.params?.[item.params.length - 1] as { blockHash?: string } | undefined;
        const isH2 = tag?.blockHash?.toLowerCase() === h2;
        if (item.method === "eth_getBalance") return { jsonrpc: "2.0", id: item.id, result: "0xde0b6b3a7640000" };
        if (item.method === "eth_getTransactionCount") return { jsonrpc: "2.0", id: item.id, result: "0x1" };
        if (item.method === "eth_getCode") {
          const addr = String(item.params[0]).toLowerCase();
          return { jsonrpc: "2.0", id: item.id, result: addr === TARGET_A ? sumSlotsCode : "0x" };
        }
        if (item.method === "eth_getStorageAt") {
          if (isH2) storageReadsH2++;
          const slot = String(item.params[1]).toLowerCase();
          const val = isH2
            ? slot === SLOT_1 ? 100n : 200n
            : slot === SLOT_1 ? 10n : 20n;
          return { jsonrpc: "2.0", id: item.id, result: ABI.encode(["uint256"], [val]) };
        }
        return { jsonrpc: "2.0", id: item.id, error: { code: -32601, message: item.method } };
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  const rpcUrl = `http://127.0.0.1:${addr.port}`;

  const mkHdr = (number: number, hash: string, parentHash = "0x" + "70".repeat(32)) => ({
    number,
    hash,
    parentHash,
    timestamp: 1_797_840_000 + (number - 26_677_500) * 12,
    gasLimit: 60_000_000n,
    baseFeePerGas: 1_000_000_000n,
  });
  const mkTEnv = (h: ReturnType<typeof mkHdr>) => ({
    number: h.number + 1,
    timestamp: h.timestamp + 12,
    gasLimit: Number(h.gasLimit),
    baseFeePerGas: Number(h.baseFeePerGas),
    feeRecipient: FEE_RECIPIENT,
    excessBlobGas: 0,
  });

  const runner = new StateStreamLocalR2Runner({
    mode: "on",
    rpcUrl,
    binaryPath: REVM_RELEASE_BIN,
    staticHotAddresses: [OWNER],
  });
  try {
    const header1 = mkHdr(26_677_500, h1);
    await runner.setBlock({ header: header1, feeRecipient: FEE_RECIPIENT });
    await runner.waitForPrewarm();

    const env = [{
      id: "multi-slot",
      stateOverrides: [],
      calls: [{ from: OWNER, to: TARGET_A, data: "0x", gasLimit: 100_000 }],
    }];
    // Frame 1 on Block 1: cold miss -> triggers background learner to learn TARGET_A + SLOT_1 + SLOT_2.
    const r1 = await runner.runEnvelopes({
      header: header1,
      targetEnv: mkTEnv(header1),
      requiredCodeBundleIds: [],
      envelopes: env,
    });
    assert.equal(r1.kind, "executed");
    assert.equal(r1.outcomes[0]!.ok, false, "Block 1 frame 1 must miss cold contract");

    // Wait briefly for single-pass learner to finish and drain patch on Frame 2 of Block 1.
    let hitOnBlock1 = false;
    for (let attempt = 0; attempt < 25; attempt++) {
      await new Promise((r) => setTimeout(r, 25));
      const r2 = await runner.runEnvelopes({
        header: header1,
        targetEnv: mkTEnv(header1),
        requiredCodeBundleIds: [],
        envelopes: env,
      });
      if (r2.kind === "executed" && r2.outcomes[0]?.ok) {
        const [sum1] = ABI.decode(["uint256"], r2.outcomes[0]!.calls[0]!.returnData);
        assert.equal(sum1, 30n, "Block 1 learned sum must equal 10 + 20");
        hitOnBlock1 = true;
        break;
      }
    }
    assert.equal(hitOnBlock1, true, "Block 1 must converge via background learner");
    assert.ok(runner.stats().hotSlotCount >= 2, "learned slots must feed back into rolling hotSlots");

    // Advance to Block 2 -> batched P2 prewarm MUST refresh TARGET_A + SLOT_1 + SLOT_2 automatically!
    const header2 = mkHdr(26_677_501, h2, h1);
    await runner.setBlock({ header: header2, feeRecipient: FEE_RECIPIENT });
    await runner.waitForPrewarm();
    assert.ok(storageReadsH2 >= 2, "Block 2 prewarm must batch-refresh learned storage slots");

    // Frame 1 on Block 2 MUST hit locally with 0 misses and updated Block 2 values (100 + 200 = 300)!
    const rBlock2 = await runner.runEnvelopes({
      header: header2,
      targetEnv: mkTEnv(header2),
      requiredCodeBundleIds: [],
      envelopes: env,
      learnOnMiss: false,
    });
    assert.equal(rBlock2.kind, "executed");
    assert.equal(rBlock2.outcomes[0]!.ok, true, "Block 2 frame 1 must hit local cache immediately after batched prewarm");
    const [sum2] = ABI.decode(["uint256"], rBlock2.outcomes[0]!.calls[0]!.returnData);
    assert.equal(sum2, 300n, "Block 2 must reflect fresh Block 2 storage values (100 + 200)");
  } finally {
    await runner.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
