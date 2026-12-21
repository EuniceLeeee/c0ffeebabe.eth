import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { keccak256, AbiCoder, concat } from "ethers";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import { loadBotVmV4RuntimeCode } from "../../shared/executor/botvm-executor.js";
import {
  balanceStartupPrefixEnvelopes,
  partitionStartupPrefixEnvelopesByByteBudget,
} from "../simulator/eth-simulate-v1.js";
import { HOP_DIAGNOSTIC_SLOT } from "../simulator/direct-revert-hop.js";
import {
  buildBatchProbeOwnerCode,
  buildBatchRecorderCode,
  buildStartupBatchItem,
  decodeStartupBatchReturnData,
  encodeStartupBatchCalldata,
  STARTUP_BATCH_ITEM_GAS_CAP,
  type CompiledStartupBatchItem,
} from "../simulator/startup-prefix-batch-probe.js";
import { compileStartupPrefix } from "../simulator/startup-prefix-program.js";
import { ADDR } from "../../shared/constants/addresses.js";

const ABI = AbiCoder.defaultAbiCoder();
const OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
const EXECUTOR = "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe";
const REVM_RELEASE_BIN = resolve("revm-sim", "target", "release", "revm-sim");

test("balanceStartupPrefixEnvelopes evenly balances 48 and 56 probes across 2 envelopes with 0 extra HTTP requests", () => {
  assert.deepEqual(balanceStartupPrefixEnvelopes([], 3, 12), { envelopes: [], standalone: [] });
  assert.deepEqual(balanceStartupPrefixEnvelopes([0], 3, 12), { envelopes: [], standalone: [0] });

  // 48 probes with maxCalls=3, items=12 -> 2 envelopes of 24+24 ([[12],[12]], [[12],[12]]), NOT 36+12!
  const b48 = balanceStartupPrefixEnvelopes(Array.from({ length: 48 }, (_, i) => i), 3, 12);
  assert.equal(b48.standalone.length, 0);
  assert.equal(b48.envelopes.length, 2);
  assert.deepEqual(
    b48.envelopes.map((e) => e.map((c) => c.length)),
    [
      [12, 12],
      [12, 12],
    ],
  );
  assert.deepEqual(b48.envelopes.flat(2), Array.from({ length: 48 }, (_, i) => i));

  // 56 probes with maxCalls=3, items=12 -> 2 balanced envelopes of 28+28!
  const b56 = balanceStartupPrefixEnvelopes(Array.from({ length: 56 }, (_, i) => i), 3, 12);
  assert.equal(b56.standalone.length, 0);
  assert.equal(b56.envelopes.length, 2);
  assert.deepEqual(
    b56.envelopes.map((e) => e.reduce((s, c) => s + c.length, 0)),
    [28, 28],
  );
  for (const env of b56.envelopes) {
    assert.ok(env.length <= 3);
    for (const chunk of env) assert.ok(chunk.length <= 12 && chunk.length >= 2);
  }
  assert.deepEqual(b56.envelopes.flat(2), Array.from({ length: 56 }, (_, i) => i));

  // 3 probes with maxCalls=1, items=2 -> envelope [0,1] + standalone [2] (never a 1-item envelope)
  const b3 = balanceStartupPrefixEnvelopes([0, 1, 2], 1, 2);
  assert.deepEqual(b3.envelopes, [[[0, 1]]]);
  assert.deepEqual(b3.standalone, [2]);
});

test("partitionStartupPrefixEnvelopesByByteBudget splits oversized bulk waves under budget and preserves normal waves", () => {
  // Small items under budget -> identical to balanceStartupPrefixEnvelopes (0 extra envelopes)
  const idx48 = Array.from({ length: 48 }, (_, i) => i);
  const normal = partitionStartupPrefixEnvelopesByByteBudget(idx48, () => 2_000, 3, 12, 1_500_000, 70_000);
  assert.deepEqual(normal, balanceStartupPrefixEnvelopes(idx48, 3, 12));

  // Heavy multi-hop scripts: 200 items * 20 KB = 4 MB -> must split into <= 1.5 MB envelopes (no 413!)
  const idx200 = Array.from({ length: 200 }, (_, i) => i);
  const heavy = partitionStartupPrefixEnvelopesByByteBudget(idx200, () => 20_000, 5, 50, 1_500_000, 70_000);
  assert.ok(heavy.envelopes.length >= 3, `expected >=3 envelopes, got ${heavy.envelopes.length}`);
  for (const env of heavy.envelopes) {
    const itemsInEnv = env.flat().length;
    assert.ok(70_000 + itemsInEnv * 20_000 <= 1_500_000, `envelope exceeded 1.5MB cap: ${itemsInEnv} items`);
  }
  const allIndices = [...heavy.envelopes.flat(2), ...heavy.standalone].sort((a, b) => a - b);
  assert.deepEqual(allIndices, idx200);

  // Explicit maxItemsPerEnvelope cap (used by HTTP 413 reactive bisect) strictly shrinks envelopes
  const capped = partitionStartupPrefixEnvelopesByByteBudget(idx48, () => 2_000, 5, 50, 1_500_000, 70_000, 10);
  for (const env of capped.envelopes) {
    assert.ok(env.flat().length <= 10);
  }
  assert.deepEqual([...capped.envelopes.flat(2), ...capped.standalone].sort((a, b) => a - b), idx48);
});

/**
 * Minimal ERC20 runtime bytecode (supports balanceOf(address)=0x70a08231, transfer(address,uint256)=0xa9059cbb,
 * transferFrom=0x23b872dd, approve=0x095ea7b3, deposit()=0xd0e30db0) backed by standard mapping at slot 0:
 * `slot = keccak256(abi.encode(addr, 0))`. Used to run genuine BotVM v4 + ownerProbeCode + recorderCode
 * multi-hop startup-prefix swaps inside cache-only revm-sim under SpecId::OSAKA.
 */
function buildMinimalErc20Code(): string {
  // Simple dispatch contract in EVM bytecode:
  // - 0xd0e30db0 (deposit): balance[caller] += callvalue; stop
  // - 0x70a08231 (balanceOf(a)): mstore(0, a); mstore(32, 0); mstore(0, sload(keccak256(0,64))); return(0,32)
  // - 0xa9059cbb (transfer(to,amt)): balance[caller]-=amt; balance[to]+=amt; mstore(0,1); return(0,32)
  // - 0x095ea7b3 (approve(sp,amt)): mstore(0,1); return(0,32)
  const ops: number[] = [];
  const labels = new Map<string, number>();
  const refs: Array<[number, string]> = [];
  const op = (...b: number[]) => { ops.push(...b); };
  const p1 = (v: number) => op(0x60, v & 0xff);
  const p4 = (v: number) => op(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const lbl = (name: string) => { labels.set(name, ops.length); op(0x5b); };
  const jmp = (name: string) => { op(0x61, 0, 0); refs.push([ops.length - 2, name]); op(0x56); };
  const jmpi = (name: string) => { op(0x61, 0, 0); refs.push([ops.length - 2, name]); op(0x57); };

  // Load 4-byte selector
  op(0x5f, 0x35); p1(0xe0); op(0x1c);
  op(0x80); p4(0xd0e30db0); op(0x14); jmpi("deposit");
  op(0x80); p4(0x70a08231); op(0x14); jmpi("balanceOf");
  op(0x80); p4(0xa9059cbb); op(0x14); jmpi("transfer");
  p4(0x095ea7b3); op(0x14); jmpi("retTrue");
  op(0x5f, 0x5f, 0xfd);

  // deposit(): slot = keccak256(caller, 0); sstore(slot, sload(slot) + callvalue)
  lbl("deposit");
  op(0x50); // pop selector
  op(0x33, 0x5f, 0x52, 0x5f); p1(0x20); op(0x52); // m[0]=caller, m[32]=0
  p1(0x40); op(0x5f, 0x20); // slot = sha3(0,64)
  op(0x80, 0x54, 0x34, 0x01, 0x90, 0x55, 0x00); // sstore(slot, sload(slot)+callvalue); stop

  // balanceOf(addr)
  lbl("balanceOf");
  op(0x50);
  p1(0x04); op(0x35, 0x5f, 0x52, 0x5f); p1(0x20); op(0x52);
  p1(0x40); op(0x5f, 0x20, 0x54, 0x5f, 0x52);
  p1(0x20); op(0x5f, 0xf3);

  // transfer(to, amt)
  lbl("transfer");
  op(0x50);
  // sender slot
  op(0x33, 0x5f, 0x52, 0x5f); p1(0x20); op(0x52);
  p1(0x40); op(0x5f, 0x20); // [senderSlot]
  op(0x80, 0x54); // [senderSlot, senderBal]
  p1(0x24); op(0x35); // [senderSlot, senderBal, amt]
  op(0x80, 0x82, 0x10); jmpi("rev"); // if senderBal < amt revert
  op(0x90, 0x03, 0x90, 0x55); // sstore(senderSlot, senderBal - amt)
  // to slot
  p1(0x04); op(0x35, 0x5f, 0x52, 0x5f); p1(0x20); op(0x52);
  p1(0x40); op(0x5f, 0x20); // [toSlot]
  op(0x80, 0x54); p1(0x24); op(0x35); op(0x01, 0x90, 0x55); // sstore(toSlot, bal + amt)
  jmp("retTrue");

  lbl("rev");
  op(0x5f, 0x5f, 0xfd);

  lbl("retTrue");
  p1(0x01); op(0x5f, 0x52); p1(0x20); op(0x5f, 0xf3);

  for (const [pos, name] of refs) {
    const dest = labels.get(name)!;
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(ops).toString("hex");
}

/**
 * Minimal deterministic PropAMM / DEX pool bytecode:
 * Storage slot 0 = tokenOut address, slot 1 = rateNumerator (1e18 scale), slot 2 = feeBps (read from stateDiff!).
 * On any call with `(uint256 amountIn)` at offset 4:
 *   amountOut = amountIn * sload(1) * (10000 - sload(2)) / 1e22
 *   calls tokenOut.transfer(caller, amountOut) and returns uint256(amountOut).
 */
function buildMinimalPoolCode(): string {
  const ops: number[] = [];
  const p1 = (v: number) => ops.push(0x60, v & 0xff);
  const p4 = (v: number) => ops.push(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const p10 = (v: bigint) => {
    const hex = v.toString(16).padStart(20, "0");
    ops.push(0x69, ...Buffer.from(hex, "hex"));
  };
  // amountIn = calldataload(4)
  p1(0x04); ops.push(0x35); // [amtIn]
  // rate = sload(1)
  p1(0x01); ops.push(0x54, 0x02); // [amtIn * rate]
  // feeFactor = 10000 - sload(2)
  p1(0x02); ops.push(0x54); ops.push(0x61, 0x27, 0x10); ops.push(0x03, 0x02); // [amtIn * rate * (10000-fee)]
  p10(10n ** 22n); ops.push(0x90, 0x04); // [amountOut]
  // mstore(0x80, amountOut)
  ops.push(0x80); p1(0x80); ops.push(0x52);
  // Build transfer(caller, amountOut) at memory 0x00..0x44
  p4(0xa9059cbb); p1(0xe0); ops.push(0x1b, 0x5f, 0x52); // m[0] = selector
  ops.push(0x33); p1(0x04); ops.push(0x52); // m[4] = caller
  p1(0x80); ops.push(0x51); p1(0x24); ops.push(0x52); // m[36] = amountOut
  // call(gas, sload(0), 0, 0, 0x44, 0, 0)
  ops.push(0x5f, 0x5f); p1(0x44); ops.push(0x5f, 0x5f); ops.push(0x5f, 0x54); ops.push(0x5a, 0xf1);
  // require success
  ops.push(0x15); // iszero(ok)
  ops.push(0x60, 0x00); // placeholder for jump? No, just do simple revert via jump
  const revertJumpPos = ops.length - 1;
  ops.push(0x57); // jumpi(revert)
  // return(0x80, 32)
  p1(0x20); p1(0x80); ops.push(0xf3);
  // revert label
  ops[revertJumpPos] = ops.length;
  ops.push(0x5b, 0x5f, 0x5f, 0xfd);
  return "0x" + Buffer.from(ops).toString("hex");
}

function erc20Slot(account: string): string {
  return keccak256(ABI.encode(["address", "uint256"], [account, 0n]));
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

test("revm-sim bench-r2: OSAKA cache-only split-probe equivalence (original envelope vs 12-item vs 1-item vs 2-item) + fail-closed miss", async (t) => {
  if (!existsSync(REVM_RELEASE_BIN)) {
    t.skip("revm-sim release binary not built yet");
    return;
  }

  const v4Code = loadBotVmV4RuntimeCode(OWNER);
  const ownerProbeCode = buildBatchProbeOwnerCode(EXECUTOR);
  const recorderCode = buildBatchRecorderCode(EXECUTOR, OWNER);
  const erc20Code = buildMinimalErc20Code();
  const poolCode = buildMinimalPoolCode();

  const TOKEN_MID = "0x000000000000000000000000000000000000a001";
  const TOKEN_OUT = "0x000000000000000000000000000000000000a002";
  const PREFIX_POOL = "0x000000000000000000000000000000000000b001";

  const probes: Array<{
    pool: string;
    rateNum: bigint;
    feeBps: bigint;
    item: CompiledStartupBatchItem;
  }> = [];

  const prefixProgram = buildSwapProgramForPool(ADDR.WETH, PREFIX_POOL);

  const FEE_RECIPIENT = "0x4838B106FCe9647Bdf1E7877BF73cE8B0BAD5f97";
  // Construct 24 distinct 2-hop probes: WETH -> TOKEN_MID (via PREFIX_POOL) -> TOKEN_OUT (via pool_i)
  const baseAccounts: Array<Record<string, unknown>> = [
    { address: OWNER, balance: "0x21e19e0c9bab2400000", nonce: 1 },
    { address: FEE_RECIPIENT, balance: "0x0", nonce: 0, exists: true },
    { address: EXECUTOR, balance: "0x0", nonce: 1, code: v4Code.code },
    { address: ADDR.WETH, balance: "0x0", nonce: 1, code: erc20Code },
    { address: TOKEN_MID, balance: "0x0", nonce: 1, code: erc20Code },
    { address: TOKEN_OUT, balance: "0x0", nonce: 1, code: erc20Code },
    { address: PREFIX_POOL, balance: "0x0", nonce: 1, code: poolCode },
  ];
  const baseStorage: Array<{ address: string; slot: string; value: string }> = [
    // PREFIX_POOL config: slot 0 = TOKEN_MID, slot 1 = 2000e18, slot 2 = 30 bps
    { address: PREFIX_POOL, slot: "0x" + "0".repeat(64), value: ABI.encode(["address"], [TOKEN_MID]) },
    { address: PREFIX_POOL, slot: "0x" + "0".repeat(63) + "1", value: ABI.encode(["uint256"], [2000n * 10n ** 18n]) },
    { address: PREFIX_POOL, slot: "0x" + "0".repeat(63) + "2", value: ABI.encode(["uint256"], [30n]) },
    // Balances for WETH (executor + PREFIX_POOL), TOKEN_MID (PREFIX_POOL + executor), TOKEN_OUT (executor)
    { address: ADDR.WETH, slot: erc20Slot(EXECUTOR), value: ABI.encode(["uint256"], [0n]) },
    { address: ADDR.WETH, slot: erc20Slot(PREFIX_POOL), value: ABI.encode(["uint256"], [0n]) },
    { address: TOKEN_MID, slot: erc20Slot(PREFIX_POOL), value: ABI.encode(["uint256"], [10n ** 30n]) },
    { address: TOKEN_MID, slot: erc20Slot(EXECUTOR), value: ABI.encode(["uint256"], [0n]) },
    { address: TOKEN_OUT, slot: erc20Slot(EXECUTOR), value: ABI.encode(["uint256"], [0n]) },
  ];

  const stateDiffOverrides: Array<{ address: string; stateDiff: Array<[string, string]> }> = [];

  for (let i = 0; i < 24; i++) {
    const pool = `0x000000000000000000000000000000000000c${(i + 1).toString(16).padStart(3, "0")}`;
    const rateNum = (1_000n + BigInt(i * 17)) * 10n ** 15n; // distinct rate per pool
    const feeBps = BigInt(5 + (i % 7));
    baseAccounts.push({ address: pool, balance: "0x0", nonce: 1, code: poolCode });
    baseStorage.push(
      { address: pool, slot: "0x" + "0".repeat(64), value: ABI.encode(["address"], [TOKEN_OUT]) },
      { address: pool, slot: "0x" + "0".repeat(63) + "1", value: ABI.encode(["uint256"], [rateNum]) },
      // Base fee is 50 bps; stateDiff overrides slot 2 to live `feeBps` (simulating PropAMM live stateDiff!)
      { address: pool, slot: "0x" + "0".repeat(63) + "2", value: ABI.encode(["uint256"], [50n]) },
      { address: TOKEN_MID, slot: erc20Slot(pool), value: ABI.encode(["uint256"], [0n]) },
      { address: TOKEN_OUT, slot: erc20Slot(pool), value: ABI.encode(["uint256"], [10n ** 30n]) },
    );
    stateDiffOverrides.push({
      address: pool,
      stateDiff: [["0x" + "0".repeat(63) + "2", ABI.encode(["uint256"], [feeBps])]],
    });

    const targetProgram = buildSwapProgramForPool(TOKEN_MID, pool);
    const compiled = compileStartupPrefix(
      {
        amount: 20_000_000_000_000_000n,
        legs: [
          { tokenIn: ADDR.WETH, tokenOut: TOKEN_MID, program: prefixProgram },
          { tokenIn: TOKEN_MID, tokenOut: TOKEN_OUT, program: targetProgram },
        ],
      },
      EXECUTOR,
    );
    const item = buildStartupBatchItem(compiled, true);
    assert.ok(item, `probe ${i} must compile into batch item`);
    probes.push({ pool, rateNum, feeBps, item });
  }

  const diagKey = "0x" + "11".repeat(32);

  const buildEnvelopeOverrides = (chunkItems: CompiledStartupBatchItem[]) => {
    const out: Array<Record<string, unknown>> = [
      { address: OWNER, balance: "0x21e19e0c9bab2400000", nonce: 1, codeBundleId: "ownerProbe" },
      { address: EXECUTOR, balance: "0x0", nonce: 1, codeBundleId: "botvm", stateDiff: [[HOP_DIAGNOSTIC_SLOT, diagKey]] },
      ...stateDiffOverrides.map((s) => ({ address: s.address, stateDiff: s.stateDiff })),
    ];
    const seenRecorders = new Set<string>();
    for (const it of chunkItems) {
      const rec = it.compiled.recorder.toLowerCase();
      if (seenRecorders.has(rec)) continue;
      seenRecorders.add(rec);
      out.push({ address: it.compiled.recorder, balance: "0x0", nonce: 0, codeBundleId: "recorder" });
    }
    return out;
  };

  const chunk0 = probes.slice(0, 12).map((p) => p.item);
  const chunk1 = probes.slice(12, 24).map((p) => p.item);
  const single0 = [probes[0]!.item];
  const single11 = [probes[11]!.item];
  const pair0_11 = [probes[0]!.item, probes[11]!.item];

  const fixture = {
    targetEnv: {
      number: 26_676_193,
      timestamp: 1_797_825_182, // post-Fusaka -> SpecId::OSAKA
      gasLimit: 36_000_000,
      baseFeePerGas: 1_000_000_000,
      feeRecipient: "0x4838B106FCe9647Bdf1E7877BF73cE8B0BAD5f97",
      excessBlobGas: 0,
    },
    codeBundles: {
      ownerProbe: ownerProbeCode,
      recorder: recorderCode,
      botvm: v4Code.code,
    },
    baseAccounts,
    baseStorage,
    envelopes: [
      {
        id: "orig-2x12",
        stateOverrides: buildEnvelopeOverrides([...chunk0, ...chunk1]),
        calls: [
          {
            from: OWNER,
            to: OWNER,
            data: encodeStartupBatchCalldata(chunk0, STARTUP_BATCH_ITEM_GAS_CAP),
            gasLimit: 16_777_216,
            gasPrice: 1_000_000_000,
          },
          {
            from: OWNER,
            to: OWNER,
            data: encodeStartupBatchCalldata(chunk1, STARTUP_BATCH_ITEM_GAS_CAP),
            gasLimit: 16_777_216,
            gasPrice: 1_000_000_000,
          },
        ],
      },
      {
        id: "chunk-12",
        stateOverrides: buildEnvelopeOverrides(chunk0),
        calls: [
          {
            from: OWNER,
            to: OWNER,
            data: encodeStartupBatchCalldata(chunk0, STARTUP_BATCH_ITEM_GAS_CAP),
            gasLimit: 16_777_216,
            gasPrice: 1_000_000_000,
          },
        ],
      },
      {
        id: "single-0",
        stateOverrides: buildEnvelopeOverrides(single0),
        calls: [
          {
            from: OWNER,
            to: OWNER,
            data: encodeStartupBatchCalldata(single0, STARTUP_BATCH_ITEM_GAS_CAP),
            gasLimit: 16_777_216,
            gasPrice: 1_000_000_000,
          },
        ],
      },
      {
        id: "single-11",
        stateOverrides: buildEnvelopeOverrides(single11),
        calls: [
          {
            from: OWNER,
            to: OWNER,
            data: encodeStartupBatchCalldata(single11, STARTUP_BATCH_ITEM_GAS_CAP),
            gasLimit: 16_777_216,
            gasPrice: 1_000_000_000,
          },
        ],
      },
      {
        id: "pair-0-11",
        stateOverrides: buildEnvelopeOverrides(pair0_11),
        calls: [
          {
            from: OWNER,
            to: OWNER,
            data: encodeStartupBatchCalldata(pair0_11, STARTUP_BATCH_ITEM_GAS_CAP),
            gasLimit: 16_777_216,
            gasPrice: 1_000_000_000,
          },
        ],
      },
    ],
  };

  const dir = mkdtempSync(join(tmpdir(), "r2-equiv-"));
  try {
    const fixturePath = join(dir, "fixture.json");
    writeFileSync(fixturePath, JSON.stringify(fixture));

    const run1Raw = execFileSync(REVM_RELEASE_BIN, ["bench-r2", fixturePath, "--mode", "run-once", "--threads", "1"], {
      encoding: "utf8",
    });
    const run2Raw = execFileSync(REVM_RELEASE_BIN, ["bench-r2", fixturePath, "--mode", "run-once", "--threads", "2"], {
      encoding: "utf8",
    });
    const r1 = JSON.parse(run1Raw);
    const r2 = JSON.parse(run2Raw);

    assert.equal(r1.spec, "OSAKA", "post-Fusaka timestamp must execute under SpecId::OSAKA");
    assert.deepEqual(r1.outcomes, r2.outcomes, "1-thread and 2-thread execution must be bit-for-bit identical");

    const byId = new Map<string, { ok: boolean; cacheMiss?: string; calls: Array<{ status: string; returnData: string; error?: string }> }>(
      r1.outcomes.map((o: { id: string; ok: boolean; cacheMiss?: string; calls: Array<{ status: string; returnData: string; error?: string }> }) => [o.id, o]),
    );
    for (const id of ["orig-2x12", "chunk-12", "single-0", "single-11", "pair-0-11"]) {
      const envOut = byId.get(id)!;
      assert.equal(envOut.ok, true, `${id} must hit cache cleanly, got: ${JSON.stringify(envOut)}`);
      assert.ok(envOut.calls.every((c) => c.status === "0x1"), `${id} calls must succeed, got: ${JSON.stringify(envOut.calls)}`);
    }

    const origDec0 = decodeStartupBatchReturnData(byId.get("orig-2x12")!.calls[0]!.returnData, chunk0, diagKey, STARTUP_BATCH_ITEM_GAS_CAP);
    const chunk12Dec = decodeStartupBatchReturnData(byId.get("chunk-12")!.calls[0]!.returnData, chunk0, diagKey, STARTUP_BATCH_ITEM_GAS_CAP);
    const single0Dec = decodeStartupBatchReturnData(byId.get("single-0")!.calls[0]!.returnData, single0, diagKey, STARTUP_BATCH_ITEM_GAS_CAP);
    const single11Dec = decodeStartupBatchReturnData(byId.get("single-11")!.calls[0]!.returnData, single11, diagKey, STARTUP_BATCH_ITEM_GAS_CAP);
    const pairDec = decodeStartupBatchReturnData(byId.get("pair-0-11")!.calls[0]!.returnData, pair0_11, diagKey, STARTUP_BATCH_ITEM_GAS_CAP);

    assert.equal(origDec0.length, 12);
    assert.equal(origDec0[0]!.ok, true);
    // Receipts: hop -1 (WETH deposit seed), hop 0 (WETH -> TOKEN_MID), hop 1 (TOKEN_MID -> TOKEN_OUT)
    assert.equal(origDec0[0]!.receipts.length, 3);
    const seedAmt = 20_000_000_000_000_000n;
    const expectedHop0Out = (seedAmt * 2000n * 10n ** 18n * (10_000n - 30n)) / 10n ** 22n;
    const expectedHop1Out0 = (expectedHop0Out * probes[0]!.rateNum * (10_000n - probes[0]!.feeBps)) / 10n ** 22n;
    assert.equal(origDec0[0]!.receipts[1]!.amountOut, expectedHop0Out);
    assert.equal(
      origDec0[0]!.receipts[2]!.amountOut,
      expectedHop1Out0,
      "hop 1 output must reflect live stateDiff feeBps override, not base storage 50 bps",
    );

    // Verify 100% receipt equality across original 2x12, 12-item, 1-item, and recombined 2-item
    assert.deepEqual(chunk12Dec.map((d) => d.receipts), origDec0.map((d) => d.receipts));
    assert.deepEqual(single0Dec[0]!.receipts, origDec0[0]!.receipts);
    assert.deepEqual(single11Dec[0]!.receipts, origDec0[11]!.receipts);
    assert.deepEqual(pairDec[0]!.receipts, origDec0[0]!.receipts);
    assert.deepEqual(pairDec[1]!.receipts, origDec0[11]!.receipts);

    // Verify fail-closed cache miss (drop PREFIX_POOL slot 1 -> must return cacheMiss, NEVER zero!)
    const missFixture = {
      ...fixture,
      baseStorage: baseStorage.filter((s) => !(s.address === PREFIX_POOL && s.slot.endsWith("1"))),
      envelopes: [fixture.envelopes[2]!],
    };
    const missPath = join(dir, "miss.json");
    writeFileSync(missPath, JSON.stringify(missFixture));
    const missOut = JSON.parse(
      execFileSync(REVM_RELEASE_BIN, ["bench-r2", missPath, "--mode", "run-once", "--threads", "1"], {
        encoding: "utf8",
      }),
    );
    assert.equal(missOut.outcomes[0].ok, false);
    assert.match(missOut.outcomes[0].cacheMiss, /cache-only storage miss/i);

    // P0-2 regression: partial code-only override on an uncached account MUST fail closed with account miss
    // (never invent zero balance/nonce!).
    const TARGET_A = "0x000000000000000000000000000000000000d001";
    const selfBalanceCode = "0x4760005260206000f3";
    const codeOnlyMissFixture = {
      targetEnv: fixture.targetEnv,
      baseAccounts: [
        { address: OWNER, balance: "0x21e19e0c9bab2400000", nonce: 1 },
        { address: FEE_RECIPIENT, balance: "0x0", nonce: 0, exists: true },
      ],
      baseStorage: [],
      envelopes: [
        {
          id: "code-only-miss",
          stateOverrides: [{ address: TARGET_A, code: selfBalanceCode }],
          calls: [{ from: OWNER, to: TARGET_A, data: "0x", gasLimit: 100_000, gasPrice: 1_000_000_000 }],
        },
      ],
    };
    const codeMissPath = join(dir, "code-miss.json");
    writeFileSync(codeMissPath, JSON.stringify(codeOnlyMissFixture));
    const codeMissOut = JSON.parse(
      execFileSync(REVM_RELEASE_BIN, ["bench-r2", codeMissPath, "--mode", "run-once", "--threads", "1"], {
        encoding: "utf8",
      }),
    );
    assert.equal(codeMissOut.outcomes[0].ok, false);
    assert.match(codeMissOut.outcomes[0].cacheMiss, /cache-only account miss/i);

    // P0-3 regression: CALLVALUE and legacy GASPRICE (> baseFee) must be preserved verbatim,
    // and unknown call fields must be rejected fail-closed.
    const valGasCode = "0x346000523a60205260406000f3"; // returns (CALLVALUE, GASPRICE)
    const valGasFixture = {
      targetEnv: fixture.targetEnv,
      baseAccounts: [
        { address: OWNER, balance: "0x21e19e0c9bab2400000", nonce: 1 },
        { address: FEE_RECIPIENT, balance: "0x0", nonce: 0, exists: true },
        { address: TARGET_A, balance: "0x0", nonce: 1, code: valGasCode },
      ],
      baseStorage: [],
      envelopes: [
        {
          id: "val-gas",
          stateOverrides: [],
          calls: [
            {
              from: OWNER,
              to: TARGET_A,
              data: "0x",
              value: "0x2a",
              gasLimit: 100_000,
              gasPrice: 2_000_000_000,
            },
          ],
        },
      ],
    };
    const valGasPath = join(dir, "val-gas.json");
    writeFileSync(valGasPath, JSON.stringify(valGasFixture));
    const valGasOut = JSON.parse(
      execFileSync(REVM_RELEASE_BIN, ["bench-r2", valGasPath, "--mode", "run-once", "--threads", "1"], {
        encoding: "utf8",
      }),
    );
    assert.equal(valGasOut.outcomes[0].ok, true);
    const [obsVal, obsGasPrice] = ABI.decode(["uint256", "uint256"], valGasOut.outcomes[0].calls[0].returnData);
    assert.equal(obsVal, 0x2an);
    assert.equal(obsGasPrice, 2_000_000_000n);

    const unknownFieldFixture = {
      ...valGasFixture,
      envelopes: [
        {
          id: "unknown-field",
          stateOverrides: [],
          calls: [{ from: OWNER, to: TARGET_A, data: "0x", gasLimit: 100_000, accessList: [] }],
        },
      ],
    };
    const unknownPath = join(dir, "unknown-field.json");
    writeFileSync(unknownPath, JSON.stringify(unknownFieldFixture));
    assert.throws(
      () => execFileSync(REVM_RELEASE_BIN, ["bench-r2", unknownPath, "--mode", "run-once", "--threads", "1"], { stdio: "pipe" }),
      "unsupported tx fields must fail closed during fixture parse",
    );

    // P0-4 regression: transaction validation EVMError (gasLimit=1) must fail the envelope immediately
    // with ok=false + evmError and NOT continue executing subsequent calls!
    const invalidTxFixture = {
      ...valGasFixture,
      envelopes: [
        {
          id: "invalid-tx",
          stateOverrides: [],
          calls: [
            { from: OWNER, to: TARGET_A, data: "0x", gasLimit: 1, gasPrice: 1_000_000_000 },
            { from: OWNER, to: TARGET_A, data: "0x", gasLimit: 100_000, gasPrice: 1_000_000_000 },
          ],
        },
      ],
    };
    const invalidTxPath = join(dir, "invalid-tx.json");
    writeFileSync(invalidTxPath, JSON.stringify(invalidTxFixture));
    const invalidTxOut = JSON.parse(
      execFileSync(REVM_RELEASE_BIN, ["bench-r2", invalidTxPath, "--mode", "run-once", "--threads", "1"], {
        encoding: "utf8",
      }),
    );
    assert.equal(invalidTxOut.outcomes[0].ok, false);
    assert.ok(typeof invalidTxOut.outcomes[0].evmError === "string" && invalidTxOut.outcomes[0].evmError.length > 0);
    assert.equal(invalidTxOut.outcomes[0].calls.length, 0, "subsequent calls must NOT run after invalid tx error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
