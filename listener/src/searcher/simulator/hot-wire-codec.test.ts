import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { AbiCoder, concat, keccak256 } from "ethers";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { loadBotVmV4RuntimeCode } from "../../shared/executor/botvm-executor.js";
import { RUST_ENUMERATOR_BINARY } from "../detector/blockscan-rust-artifact.js";
import {
  decodeApplyBaseBlockRespBin,
  decodeMdbxDirtyEdgeReqBin,
  decodeMdbxDirtyEdgeRespBin,
  decodeMdbxR2ReqBin,
  decodeMdbxR2RespBin,
  decodeMdbxR3aReqBin,
  decodeMdbxR3aRespBin,
  decodeMergeLearnedPatchRespBin,
  decodeRunR2ResponseBin,
  decodeRunR3aResponseBin,
  decodeU32ArrayBuffer,
  encodeApplyBaseBlockReqBin,
  encodeMdbxDirtyEdgeReqBin,
  encodeMdbxDirtyEdgeRespBin,
  encodeMdbxR2ReqBin,
  encodeMdbxR2RespBin,
  encodeMdbxR3aReqBin,
  encodeMdbxR3aRespBin,
  encodeMergeLearnedPatchReqBin,
  encodeRegisterProbeTemplatesBin,
  encodeRegisterR3aTemplatesBin,
  encodeRunR2RequestBin,
  encodeRunR3aRequestBin,
  MAX_WITNESSED_SLOTS,
  MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32,
  MDBX_REQ_FLAG_HAS_DEADLINE,
  MSG_MDBX_DIRTY_EDGE_RESP,
  MSG_MDBX_R3A_REQ,
  StreamFrameDiffTracker,
  WIRE_VERSION,
} from "./hot-wire-codec.js";
import {
  parseHotEngineMode,
  StateStreamLocalR2Runner,
  type LocalR2AccountOverride,
  type LocalR2BaseAccount,
  type LocalR2Envelope,
  type LocalR2StorageEntry,
  type LocalR2TargetEnv,
  type LocalR3aCycleInput,
  type NativeInProcessRevmEngineCtor,
} from "./r2-local.js";
import {
  buildBatchProbeOwnerCode,
  buildBatchRecorderCode,
  buildStartupBatchItem,
  encodeStartupBatchCalldata,
  STARTUP_BATCH_ITEM_GAS_CAP,
} from "./startup-prefix-batch-probe.js";
import { compileStartupPrefix } from "./startup-prefix-program.js";

const requireNative = createRequire(import.meta.url);
const ABI = AbiCoder.defaultAbiCoder();
const OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
const EXECUTOR = "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe";
const FEE_RECIPIENT = "0x4838B106FCe9647Bdf1E7877BF73cE8B0BAD5f97";
const TOKEN_OUT = "0x000000000000000000000000000000000000a002";

function loadNativeAddon(): {
  readonly wireCodecVersion: () => number;
  readonly InProcessRevmEngine: NativeInProcessRevmEngineCtor;
} {
  return requireNative(RUST_ENUMERATOR_BINARY) as {
    readonly wireCodecVersion: () => number;
    readonly InProcessRevmEngine: NativeInProcessRevmEngineCtor;
  };
}

function erc20Slot(account: string): string {
  return keccak256(ABI.encode(["address", "uint256"], [account, 0n])).toLowerCase();
}

function wordHex(v: bigint): string {
  return `0x${v.toString(16).padStart(64, "0")}`;
}

function addrWord(addr: string): string {
  return `0x${addr.toLowerCase().slice(2).padStart(64, "0")}`;
}

function buildMinimalErc20Code(): string {
  const ops: number[] = [];
  const labels = new Map<string, number>();
  const refs: Array<[number, string]> = [];
  const op = (...b: number[]) => {
    ops.push(...b);
  };
  const p1 = (v: number) => op(0x60, v & 0xff);
  const p4 = (v: number) =>
    op(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const lbl = (name: string) => {
    labels.set(name, ops.length);
    op(0x5b);
  };
  const jmp = (name: string) => {
    op(0x61, 0, 0);
    refs.push([ops.length - 2, name]);
    op(0x56);
  };
  const jmpi = (name: string) => {
    op(0x61, 0, 0);
    refs.push([ops.length - 2, name]);
    op(0x57);
  };
  op(0x5f, 0x35);
  p1(0xe0);
  op(0x1c);
  op(0x80);
  p4(0xd0e30db0);
  op(0x14);
  jmpi("deposit");
  op(0x80);
  p4(0x70a08231);
  op(0x14);
  jmpi("balanceOf");
  op(0x80);
  p4(0xa9059cbb);
  op(0x14);
  jmpi("transfer");
  p4(0x095ea7b3);
  op(0x14);
  jmpi("retTrue");
  op(0x5f, 0x5f, 0xfd);
  lbl("deposit");
  op(0x50, 0x33, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x80, 0x54, 0x34, 0x01, 0x90, 0x55, 0x00);
  lbl("balanceOf");
  op(0x50);
  p1(0x04);
  op(0x35, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x54, 0x5f, 0x52);
  p1(0x20);
  op(0x5f, 0xf3);
  lbl("transfer");
  op(0x50, 0x33, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x80, 0x54);
  p1(0x24);
  op(0x35, 0x80, 0x82, 0x10);
  jmpi("rev");
  op(0x90, 0x03, 0x90, 0x55);
  p1(0x04);
  op(0x35, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x80, 0x54);
  p1(0x24);
  op(0x35, 0x01, 0x90, 0x55);
  jmp("retTrue");
  lbl("rev");
  op(0x5f, 0x5f, 0xfd);
  lbl("retTrue");
  p1(0x01);
  op(0x5f, 0x52);
  p1(0x20);
  op(0x5f, 0xf3);
  for (const [pos, name] of refs) {
    const dest = labels.get(name)!;
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return `0x${Buffer.from(ops).toString("hex")}`;
}

/**
 * Minimal linear-rate pool:
 *   slot 0 = tokenOut address
 *   slot 1 = rateWad (1e18 = 1:1)
 *   slot 2 = feeBps (e.g. 5 = 0.05%)
 * Reads calldata[4..36] as `amountIn`, computes `out = amountIn * rateWad * (10000 - feeBps) / 1e22`,
 * calls `tokenOut.transfer(msg.sender, out)`, and returns `abi.encode(out)`.
 */
function buildMinimalPoolCode(): string {
  const ops: number[] = [];
  const p1 = (v: number) => ops.push(0x60, v & 0xff);
  const p4 = (v: number) =>
    ops.push(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const p10 = (v: bigint) => {
    ops.push(0x69, ...Buffer.from(v.toString(16).padStart(20, "0"), "hex"));
  };
  p1(0x04);
  ops.push(0x35);
  p1(0x01);
  ops.push(0x54, 0x02);
  p1(0x02);
  ops.push(0x54, 0x61, 0x27, 0x10, 0x03, 0x02);
  p10(10n ** 22n);
  ops.push(0x90, 0x04);
  ops.push(0x80);
  p1(0x80);
  ops.push(0x52);
  p4(0xa9059cbb);
  p1(0xe0);
  ops.push(0x1b, 0x5f, 0x52);
  ops.push(0x33);
  p1(0x04);
  ops.push(0x52);
  p1(0x80);
  ops.push(0x51);
  p1(0x24);
  ops.push(0x52);
  ops.push(0x5f, 0x5f);
  p1(0x44);
  ops.push(0x5f, 0x5f, 0x5f, 0x54, 0x5a, 0xf1, 0x15, 0x60, 0x00);
  const revertJumpPos = ops.length - 1;
  ops.push(0x57);
  p1(0x20);
  p1(0x80);
  ops.push(0xf3);
  ops[revertJumpPos] = ops.length;
  ops.push(0x5b, 0x5f, 0x5f, 0xfd);
  return `0x${Buffer.from(ops).toString("hex")}`;
}

/**
 * Minimal bare-dynamic-script R3a executor:
 *   calldata = [amountIn: uint256 (bytes 0..32)]
 *   Reads pool rate from `poolAddr` slot 1 (via `STATICCALL` or direct storage on self) and transfers
 *   `profit = amountIn * rate / 1e18 - amountIn^2 / cap` of `profitToken` from `treasury` or self.
 * Even simpler: calls `poolA.swap(amountIn)` then `poolB.swap(outA)` using bare `amountIn` at offset 4!
 * Specifically: reads `amountIn = calldataload(4)` (uint256 at byte offset 4, or uint128 at byte offset 20),
 * calls `slot[0]` (poolA) with `0x12345678 || amountIn`, reads 32B `outA`, calls `slot[1]` (poolB) with
 * `0x12345678 || outA`, returns `outB`. Profit = WETH balance delta of executor!
 */
function buildBareDynamicCycleExecutorCode(): string {
  // Executes 2-hop cycle: WETH -> poolA -> TOKEN_OUT -> poolB -> WETH
  // Storage on executor:
  //   slot 0 = WETH
  //   slot 1 = TOKEN_OUT
  //   slot 2 = poolA
  //   slot 3 = poolB
  // Calldata: [4B selector][32B amountIn]
  const ops: number[] = [];
  const p1 = (v: number) => ops.push(0x60, v & 0xff);
  const p4 = (v: number) =>
    ops.push(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const labels = new Map<string, number>();
  const refs: Array<[number, string]> = [];
  const lbl = (name: string) => {
    labels.set(name, ops.length);
    ops.push(0x5b);
  };
  const jmpi = (name: string) => {
    ops.push(0x61, 0, 0);
    refs.push([ops.length - 2, name]);
    ops.push(0x57);
  };

  // mem[0x00] = amountIn = calldataload(4)
  p1(0x04);
  ops.push(0x35, 0x5f, 0x52);

  // 1. WETH.transfer(poolA, amountIn)
  // calldata at mem[0x40]: [a9059cbb][poolA:32][amountIn:32]
  p4(0xa9059cbb);
  p1(0xe0);
  ops.push(0x1b);
  p1(0x40);
  ops.push(0x52);
  p1(0x02);
  ops.push(0x54);
  p1(0x44);
  ops.push(0x52);
  ops.push(0x5f, 0x51);
  p1(0x64);
  ops.push(0x52);
  ops.push(0x5f, 0x5f);
  p1(0x44);
  p1(0x40);
  ops.push(0x5f, 0x5f, 0x54, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  // 2. outA = poolA(0x12345678 || amountIn) -> write 32B into mem[0x20]
  p4(0x12345678);
  p1(0xe0);
  ops.push(0x1b);
  p1(0x40);
  ops.push(0x52);
  ops.push(0x5f, 0x51);
  p1(0x44);
  ops.push(0x52);
  p1(0x20);
  p1(0x20);
  p1(0x24);
  p1(0x40);
  ops.push(0x5f);
  p1(0x02);
  ops.push(0x54, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  // 3. TOKEN_OUT.transfer(poolB, outA)
  p4(0xa9059cbb);
  p1(0xe0);
  ops.push(0x1b);
  p1(0x40);
  ops.push(0x52);
  p1(0x03);
  ops.push(0x54);
  p1(0x44);
  ops.push(0x52);
  p1(0x20);
  ops.push(0x51);
  p1(0x64);
  ops.push(0x52);
  ops.push(0x5f, 0x5f);
  p1(0x44);
  p1(0x40);
  ops.push(0x5f);
  p1(0x01);
  ops.push(0x54, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  // 4. outB = poolB(0x12345678 || outA) -> write 32B into mem[0x00]
  p4(0x12345678);
  p1(0xe0);
  ops.push(0x1b);
  p1(0x40);
  ops.push(0x52);
  p1(0x20);
  ops.push(0x51);
  p1(0x44);
  ops.push(0x52);
  p1(0x20);
  ops.push(0x5f);
  p1(0x24);
  p1(0x40);
  ops.push(0x5f);
  p1(0x03);
  ops.push(0x54, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  // return mem[0x00..0x20]
  p1(0x20);
  ops.push(0x5f, 0xf3);

  lbl("rev");
  ops.push(0x5f, 0x5f, 0xfd);

  for (const [pos, name] of refs) {
    const dest = labels.get(name)!;
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return `0x${Buffer.from(ops).toString("hex")}`;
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

test("parseHotEngineMode validates default, legacy rollback, and rejects invalid values", () => {
  assert.equal(parseHotEngineMode(undefined), "phase1-bin");
  assert.equal(parseHotEngineMode(""), "phase1-bin");
  assert.equal(parseHotEngineMode("phase1-bin"), "phase1-bin");
  assert.equal(parseHotEngineMode("PHASE1-BIN"), "phase1-bin");
  assert.equal(parseHotEngineMode("binary"), "phase1-bin");
  assert.equal(parseHotEngineMode("legacy"), "legacy");
  assert.equal(parseHotEngineMode(" LEGACY "), "legacy");
  assert.throws(() => parseHotEngineMode("invalid-mode"), /invalid SEARCHER_HOT_ENGINE_MODE/);
});

test("StreamFrameDiffTracker emits minimal incremental deltas, removals, and parentHash resets", () => {
  const tracker = new StreamFrameDiffTracker();
  const p1 = `0x${"11".repeat(32)}`;
  const p2 = `0x${"22".repeat(32)}`;
  const addrA = "0x000000000000000000000000000000000000aa01";
  const addrB = "0x000000000000000000000000000000000000aa02";
  const s0 = wordHex(0n);
  const s1 = wordHex(1n);
  const s2 = wordHex(2n);

  const frame1: LocalR2AccountOverride[] = [
    { address: addrA, balance: "0x10", stateDiff: [[s0, wordHex(100n)], [s1, wordHex(200n)]] },
    { address: addrB, stateDiff: [[s0, wordHex(300n)]] },
  ];

  // Uncommitted prepare does not advance session state.
  const uncommitted = tracker.prepare(1, p1, frame1);
  assert.equal(uncommitted.isDiff, false);
  const first = tracker.prepare(1, p1, frame1);
  assert.equal(first.isDiff, false);
  first.commit();

  // Identical frame emits empty diff.
  const same = tracker.prepare(1, p1, frame1);
  assert.equal(same.isDiff, true);
  assert.equal(same.diff!.removedAddrs.length, 0);
  assert.equal(same.diff!.removedSlots.length, 0);
  assert.equal(same.diff!.upsertedOverrides.length, 0);
  same.commit();

  // Mutate 1 slot on addrA, delete s1 on addrA, add s2 on addrA, drop addrB.
  const frame3: LocalR2AccountOverride[] = [
    { address: addrA, balance: "0x10", stateDiff: [[s0, wordHex(101n)], [s2, wordHex(999n)]] },
  ];
  const delta = tracker.prepare(1, p1, frame3);
  assert.equal(delta.isDiff, true);
  assert.deepEqual(delta.diff!.removedAddrs, [addrB]);
  assert.deepEqual(delta.diff!.removedSlots, [[addrA, s1]]);
  assert.equal(delta.diff!.upsertedOverrides.length, 1);
  assert.equal(delta.diff!.upsertedOverrides[0]!.balance, undefined, "unchanged balance omitted");
  assert.deepEqual(delta.diff!.upsertedOverrides[0]!.stateDiff, [
    [s0, wordHex(101n)],
    [s2, wordHex(999n)],
  ]);
  delta.commit();

  // Clearing a previously set account header field (balance) triggers clean remove+re-upsert.
  const frame4: LocalR2AccountOverride[] = [
    { address: addrA, stateDiff: [[s0, wordHex(101n)], [s2, wordHex(999n)]] },
  ];
  const cleared = tracker.prepare(1, p1, frame4);
  assert.equal(cleared.isDiff, true);
  assert.deepEqual(cleared.diff!.removedAddrs, [addrA]);
  assert.equal(cleared.diff!.upsertedOverrides.length, 1);
  assert.equal(cleared.diff!.upsertedOverrides[0]!.balance, undefined);
  cleared.commit();

  // New parentHash forces full snapshot.
  const nextBlk = tracker.prepare(1, p2, frame4);
  assert.equal(nextBlk.isDiff, false);

  // Astra P0 #7 regressions:
  // (a) Merging code + codeBundleId on the same address clears the prior mutually exclusive field.
  // (b) Non-canonical slot hex ("0x1" vs "0x00...01") canonicalizes to 64-hex U256 so drop never desyncs Rust.
  const p3 = `0x${"33".repeat(32)}`;
  const shortSlot = "0x1";
  const canonSlot = `0x${"0".repeat(63)}1`;
  const valA = `0x${"a".repeat(64)}`;
  const valB = `0x${"b".repeat(64)}`;
  const mergedInit = tracker.prepare(7, p3, [
    { address: addrA, code: "0x6000", stateDiff: [[shortSlot, valA]] },
    { address: addrA, codeBundleId: "bundle-1", stateDiff: [[canonSlot, valB]] },
  ]);
  assert.equal(mergedInit.isDiff, false);
  mergedInit.commit();

  // Next frame with identical canonical state must produce an EMPTY diff (and NOT throw on code+codeBundleId!).
  const mergedNext = tracker.prepare(7, p3, [
    { address: addrA, codeBundleId: "bundle-1", stateDiff: [[shortSlot, valB]] },
  ]);
  assert.equal(mergedNext.isDiff, true);
  assert.deepEqual(mergedNext.diff!.removedAddrs, []);
  assert.deepEqual(mergedNext.diff!.removedSlots, []);
  assert.deepEqual(mergedNext.diff!.upsertedOverrides, []);
  // Switching back from codeBundleId -> code clears codeBundleId cleanly via remove+upsert.
  const switchToCode = tracker.prepare(7, p3, [
    { address: addrA, code: "0x6001", stateDiff: [[canonSlot, valB]] },
  ]);
  assert.equal(switchToCode.isDiff, true);
  assert.deepEqual(switchToCode.diff!.removedAddrs, [addrA]);
  assert.equal(switchToCode.diff!.upsertedOverrides.length, 1);
  assert.equal(switchToCode.diff!.upsertedOverrides[0]!.code, "0x6001");
  assert.equal(switchToCode.diff!.upsertedOverrides[0]!.codeBundleId, undefined);
});

test("wire_codec native version, malformed/truncated/trailing-byte rejection, and 200-iter fuzz safety", () => {
  const addon = loadNativeAddon();
  assert.equal(addon.wireCodecVersion(), WIRE_VERSION);
  const engine = new addon.InProcessRevmEngine(2, 64);
  assert.equal(engine.supportsBinaryWire?.(), true);

  const parentHash = `0x${"ab".repeat(32)}`;
  const targetEnv: LocalR2TargetEnv = {
    number: 24_000_001,
    timestamp: 1_760_000_012,
    gasLimit: 36_000_000,
    baseFeePerGas: 1_000_000_000,
    feeRecipient: FEE_RECIPIENT,
    excessBlobGas: 0,
  };

  // Valid ApplyBaseBlockBin + MergeLearnedPatchBin + RegisterTemplates roundtrip
  const applyReq = encodeApplyBaseBlockReqBin({
    chainId: 1,
    parentHash,
    targetEnv,
    codeBundles: [],
    baseAccounts: [{ address: OWNER, balance: "0xde0b6b3a7640000", nonce: 1 }],
    baseStorage: [],
    baseBlockHashes: {},
    isReorg: false,
  });
  const applyRespBuf = engine.applyBaseBlockBin!(applyReq);
  const applyResp = decodeApplyBaseBlockRespBin(applyRespBuf);
  assert.equal(applyResp.parentHash, parentHash);
  assert.equal(applyResp.appliedAccounts, 1);

  const patchReq = encodeMergeLearnedPatchReqBin({
    parentHash,
    accounts: [{ address: FEE_RECIPIENT, balance: "0x0", nonce: 0 }],
    storage: [],
    blockHashes: {},
  });
  const patchRespBuf = engine.mergeLearnedPatchBin!(patchReq);
  const patchResp = decodeMergeLearnedPatchRespBin(patchRespBuf);
  assert.equal(patchResp.staleParent, false);
  assert.equal(patchResp.appliedAccounts, 1);

  const probeIds = decodeU32ArrayBuffer(
    engine.registerProbeTemplatesBin!(
      encodeRegisterProbeTemplatesBin([
        { from: OWNER, to: EXECUTOR, defaultGasLimit: 500_000, data: "0xdeadbeef" },
      ]),
    ),
  );
  assert.deepEqual(probeIds, [1]);

  const r3aIds = decodeU32ArrayBuffer(
    engine.registerR3aTemplatesBin!(
      encodeRegisterR3aTemplatesBin([
        { patchOffsets16: [20], patchOffsets32: [], templateCalldataHex: `0x12345678${"00".repeat(32)}` },
      ]),
    ),
  );
  assert.deepEqual(r3aIds, [1]);

  // Truncation + trailing byte + bad magic checks on JS decoders
  for (let cut = 0; cut < applyRespBuf.length; cut++) {
    assert.throws(() => decodeApplyBaseBlockRespBin(applyRespBuf.subarray(0, cut)));
  }
  assert.throws(() => decodeApplyBaseBlockRespBin(Buffer.concat([applyRespBuf, Buffer.from([0x00])])));
  const badMagic = Buffer.from(applyRespBuf);
  badMagic[0] = 0x58;
  assert.throws(() => decodeApplyBaseBlockRespBin(badMagic), /invalid wire magic/);
  const badVer = Buffer.from(applyRespBuf);
  badVer.writeUInt16LE(99, 4);
  assert.throws(() => decodeApplyBaseBlockRespBin(badVer), /unsupported version/);

  // Truncation + bad magic checks on Rust N-API entrypoints (must return clean Error, never crash)
  const sampleR2Req = encodeRunR2RequestBin({
    chainId: 1,
    parentHash,
    targetEnv,
    requiredCodeBundleIds: [],
    envelopes: [],
  });
  for (let cut = 0; cut < Math.min(sampleR2Req.length, 40); cut++) {
    assert.throws(() => engine.executeEnvelopesBin!(sampleR2Req.subarray(0, cut)));
  }
  assert.throws(() => engine.executeEnvelopesBin!(Buffer.concat([sampleR2Req, Buffer.from([0xff])])));

  // 200-iteration deterministic PRNG fuzz across JS decoders + Rust binary entrypoints
  let rng = 0x9e3779b97f4a7c15n;
  const nextByte = () => {
    rng ^= (rng << 13n) & ((1n << 64n) - 1n);
    rng ^= rng >> 7n;
    rng ^= (rng << 17n) & ((1n << 64n) - 1n);
    return Number(rng & 0xffn);
  };
  for (let iter = 0; iter < 200; iter++) {
    const len = nextByte() % 128;
    const raw = Buffer.allocUnsafe(len);
    for (let j = 0; j < len; j++) raw[j] = nextByte();
    if (iter % 2 === 0 && len >= 8) {
      raw.write("MVW1", 0, "ascii");
      raw.writeUInt16LE(1, 4);
      raw[6] = (iter % 10) + 1;
    }
    try {
      decodeRunR2ResponseBin(raw);
    } catch {
      // expected error on random buffer
    }
    try {
      decodeRunR3aResponseBin(raw);
    } catch {
      // expected error on random buffer
    }
    try {
      engine.executeEnvelopesBin!(raw);
    } catch {
      // expected error on random buffer
    }
    try {
      engine.executeR3aBatchBin!(raw);
    } catch {
      // expected error on random buffer
    }
  }
});

test("legacy JSON vs phase1-bin bit-exact A/B parity across multi-frame R2, slot-incremental witness, session resync, and bare-script R3a", async () => {
  const v4Code = loadBotVmV4RuntimeCode(OWNER).code;
  const ownerProbeCode = buildBatchProbeOwnerCode(EXECUTOR);
  const batchRecorderCode = buildBatchRecorderCode(EXECUTOR, OWNER);
  const erc20Code = buildMinimalErc20Code();
  const poolCode = buildMinimalPoolCode();
  const r3aExecCode = buildBareDynamicCycleExecutorCode();

  const poolCount = 8;
  const pools = Array.from(
    { length: poolCount },
    (_, i) => `0x000000000000000000000000000000000000c0${(i + 1).toString(16).padStart(2, "0")}`,
  );
  const r3aExecs = [0, 1, 2].map(
    (i) => `0x000000000000000000000000000000000000d00${i + 1}`,
  );
  const returnPools = [0, 1, 2].map(
    (i) => `0x000000000000000000000000000000000000e00${i + 1}`,
  );

  const baseAccounts: LocalR2BaseAccount[] = [
    { address: OWNER, balance: "0x21e19e0c9bab2400000", nonce: 1 },
    { address: EXECUTOR, balance: "0x0", nonce: 1, code: v4Code },
    { address: FEE_RECIPIENT, balance: "0x0", nonce: 0 },
    { address: ADDR.WETH, balance: "0x0", nonce: 1, code: erc20Code },
    { address: TOKEN_OUT, balance: "0x0", nonce: 1, code: erc20Code },
    ...pools.map((p) => ({ address: p, balance: "0x0", nonce: 1, code: poolCode })),
    ...returnPools.map((p) => ({ address: p, balance: "0x0", nonce: 1, code: poolCode })),
    ...r3aExecs.map((e) => ({ address: e, balance: "0x0", nonce: 1, code: r3aExecCode })),
  ];

  const baseStorage: LocalR2StorageEntry[] = [
    { address: ADDR.WETH, slot: erc20Slot(EXECUTOR), value: wordHex(100n * 10n ** 18n) },
    { address: TOKEN_OUT, slot: erc20Slot(EXECUTOR), value: wordHex(0n) },
  ];
  for (let i = 0; i < poolCount; i++) {
    const p = pools[i]!;
    baseStorage.push(
      { address: p, slot: wordHex(0n), value: addrWord(TOKEN_OUT) },
      { address: p, slot: wordHex(1n), value: wordHex((101n + BigInt(i)) * 10n ** 16n) },
      { address: p, slot: wordHex(2n), value: wordHex(5n) },
      { address: ADDR.WETH, slot: erc20Slot(p), value: wordHex(100n * 10n ** 18n) },
      { address: TOKEN_OUT, slot: erc20Slot(p), value: wordHex(500n * 10n ** 18n) },
    );
  }
  for (let i = 0; i < 3; i++) {
    const rp = returnPools[i]!;
    const ex = r3aExecs[i]!;
    baseStorage.push(
      { address: rp, slot: wordHex(0n), value: addrWord(ADDR.WETH) },
      { address: rp, slot: wordHex(1n), value: wordHex((102n + BigInt(i)) * 10n ** 16n) },
      { address: rp, slot: wordHex(2n), value: wordHex(3n) },
      { address: ADDR.WETH, slot: erc20Slot(rp), value: wordHex(500n * 10n ** 18n) },
      { address: TOKEN_OUT, slot: erc20Slot(rp), value: wordHex(100n * 10n ** 18n) },
      { address: ADDR.WETH, slot: erc20Slot(ex), value: wordHex(50n * 10n ** 18n) },
      { address: TOKEN_OUT, slot: erc20Slot(ex), value: wordHex(0n) },
      { address: ex, slot: wordHex(0n), value: addrWord(ADDR.WETH) },
      { address: ex, slot: wordHex(1n), value: addrWord(TOKEN_OUT) },
      { address: ex, slot: wordHex(2n), value: addrWord(pools[i]!) },
      { address: ex, slot: wordHex(3n), value: addrWord(rp) },
    );
  }

  const legacyRunner = new StateStreamLocalR2Runner({
    mode: "on",
    r3aMode: "on",
    hotEngineMode: "legacy",
    maxThreads: 2,
    enableBackgroundLearner: false,
  });
  const binRunner = new StateStreamLocalR2Runner({
    mode: "on",
    r3aMode: "on",
    hotEngineMode: "phase1-bin",
    maxThreads: 2,
    enableBackgroundLearner: false,
  });

  try {
    assert.equal(legacyRunner.hotEngineMode, "legacy");
    assert.equal(binRunner.hotEngineMode, "phase1-bin");
    assert.equal(legacyRunner.stats().hotEngineMode, "legacy");
    assert.equal(binRunner.stats().hotEngineMode, "phase1-bin");

    const v4BundleId = legacyRunner.registerCodeBundle(v4Code);
    const ownerBundleId = legacyRunner.registerCodeBundle(ownerProbeCode);
    const recorderBundleId = legacyRunner.registerCodeBundle(batchRecorderCode);
    assert.equal(binRunner.registerCodeBundle(v4Code), v4BundleId);
    assert.equal(binRunner.registerCodeBundle(ownerProbeCode), ownerBundleId);
    assert.equal(binRunner.registerCodeBundle(batchRecorderCode), recorderBundleId);

    const header1 = {
      number: 24_100_000,
      hash: `0x${"31".repeat(32)}`,
      parentHash: `0x${"30".repeat(32)}`,
      timestamp: 1_760_100_000,
      gasLimit: 36_000_000n,
      baseFeePerGas: 1_000_000_000n,
    };
    const targetEnv1: LocalR2TargetEnv = {
      number: header1.number + 1,
      timestamp: header1.timestamp + 12,
      gasLimit: Number(header1.gasLimit),
      baseFeePerGas: Number(header1.baseFeePerGas),
      feeRecipient: FEE_RECIPIENT,
      excessBlobGas: 0,
    };

    for (const r of [legacyRunner, binRunner]) {
      const sync = await r.setBlock({
        header: header1,
        feeRecipient: FEE_RECIPIENT,
        baseAccounts,
        baseStorage,
        triggerPrewarm: false,
      });
      assert.equal(sync.ok, true);
    }

    // Build 8 R2 probe envelopes using real BotVM v4 + BatchProbeOwner + BatchRecorder
    const envelopes: LocalR2Envelope[] = pools.map((p, idx) => {
      const compiled = compileStartupPrefix(
        {
          amount: 10n ** 17n,
          legs: [
            {
              tokenIn: ADDR.WETH,
              tokenOut: TOKEN_OUT,
              program: buildSwapProgramForPool(ADDR.WETH, p),
            },
          ],
        },
        EXECUTOR,
      );
      const item = buildStartupBatchItem(compiled, true)!;
      assert.ok(item !== null);
      const batchCalldata = encodeStartupBatchCalldata([item], STARTUP_BATCH_ITEM_GAS_CAP);
      return {
        id: `probe-pool-${idx}`,
        stateOverrides: [{ address: compiled.recorder, balance: "0x0", nonce: 0, codeBundleId: recorderBundleId }],
        calls: [
          {
            from: OWNER,
            to: OWNER,
            data: batchCalldata,
            value: "0x0",
            gasLimit: 4_000_000,
            gasPrice: targetEnv1.baseFeePerGas,
          },
        ],
      };
    });

    const baseSharedOverrides: LocalR2AccountOverride[] = [
      { address: OWNER, balance: "0x21e19e0c9bab2400000", codeBundleId: ownerBundleId },
      { address: EXECUTOR, codeBundleId: v4BundleId },
    ];

    const frames: Array<{ readonly name: string; readonly extra: Record<string, Record<string, string>> }> = [
      {
        name: "frame-1-initial",
        extra: {
          [pools[0]!]: { [wordHex(1n)]: wordHex(105n * 10n ** 16n) },
          [pools[1]!]: { [wordHex(1n)]: wordHex(106n * 10n ** 16n) },
        },
      },
      {
        // Only pool[0] changes; pools[1..7] MUST hit Tier-1 slot-incremental witness!
        name: "frame-2-mutate-pool0-only",
        extra: {
          [pools[0]!]: { [wordHex(1n)]: wordHex(112n * 10n ** 16n) },
          [pools[1]!]: { [wordHex(1n)]: wordHex(106n * 10n ** 16n) },
        },
      },
      {
        // pool[1] override removed (reverts to base slot 1 value); pool[3] mutated!
        name: "frame-3-remove-pool1-mutate-pool3",
        extra: {
          [pools[0]!]: { [wordHex(1n)]: wordHex(112n * 10n ** 16n) },
          [pools[3]!]: { [wordHex(1n)]: wordHex(125n * 10n ** 16n) },
        },
      },
      {
        // Identical frame: ALL 8 pools must hit Tier-1 slot-incremental witness!
        name: "frame-4-identical",
        extra: {
          [pools[0]!]: { [wordHex(1n)]: wordHex(112n * 10n ** 16n) },
          [pools[3]!]: { [wordHex(1n)]: wordHex(125n * 10n ** 16n) },
        },
      },
    ];

    for (const f of frames) {
      const [leg, bin] = await Promise.all([
        legacyRunner.runEnvelopes({
          header: header1,
          targetEnv: targetEnv1,
          requiredCodeBundleIds: [v4BundleId, ownerBundleId, recorderBundleId],
          sharedStateOverrides: baseSharedOverrides,
          extraStateDiffOverrides: f.extra,
          envelopes,
        }),
        binRunner.runEnvelopes({
          header: header1,
          targetEnv: targetEnv1,
          requiredCodeBundleIds: [v4BundleId, ownerBundleId, recorderBundleId],
          sharedStateOverrides: baseSharedOverrides,
          extraStateDiffOverrides: f.extra,
          envelopes,
        }),
      ]);
      assert.equal(leg.kind, "executed", `${f.name}: legacy executed`);
      assert.equal(bin.kind, "executed", `${f.name}: bin executed`);
      assert.equal(bin.outcomes.length, leg.outcomes.length, `${f.name}: outcome count`);
      for (let i = 0; i < leg.outcomes.length; i++) {
        assert.deepEqual(bin.outcomes[i], leg.outcomes[i], `${f.name}: envelope ${i} bit-exact parity`);
        assert.equal(bin.outcomes[i]!.ok, true, `${f.name}: envelope ${i} ok`);
        assert.equal(bin.outcomes[i]!.calls[0]!.status, "0x1", `${f.name}: envelope ${i} status`);
      }
    }

    const binStats = binRunner.witnessStats();
    assert.ok(binStats !== null);
    assert.ok(
      (binStats.slotIncrementalHits ?? 0) >= 15,
      `expected >= 15 Tier-1 slot-incremental witness hits, got ${binStats.slotIncrementalHits}`,
    );
    assert.ok(
      (binStats.slotInvalidations ?? 0) >= 3,
      `expected >= 3 slot invalidations, got ${binStats.slotInvalidations}`,
    );

    // Mid-block patchBase bumps base_version -> must invalidate patched pool cleanly!
    const patchedSlotVal = wordHex(140n * 10n ** 16n);
    for (const r of [legacyRunner, binRunner]) {
      const pRes = await r.patchBase({
        parentHash: header1.hash,
        storage: [{ address: pools[5]!, slot: wordHex(1n), value: patchedSlotVal }],
      });
      assert.equal(pRes.ok, true);
      assert.equal(pRes.staleParent, false);
    }

    // Also simulate lost Rust session (resetStreamSession) -> must auto-retry with full frame transparently!
    const binEngine = (binRunner as unknown as { inprocEngine: { resetStreamSession(id: number): boolean } }).inprocEngine;
    assert.equal(binEngine.resetStreamSession(1), true);

    const [legAfterPatch, binAfterPatch] = await Promise.all([
      legacyRunner.runEnvelopes({
        header: header1,
        targetEnv: targetEnv1,
        requiredCodeBundleIds: [v4BundleId, ownerBundleId, recorderBundleId],
        sharedStateOverrides: baseSharedOverrides,
        extraStateDiffOverrides: frames[3]!.extra,
        envelopes,
      }),
      binRunner.runEnvelopes({
        header: header1,
        targetEnv: targetEnv1,
        requiredCodeBundleIds: [v4BundleId, ownerBundleId, recorderBundleId],
        sharedStateOverrides: baseSharedOverrides,
        extraStateDiffOverrides: frames[3]!.extra,
        envelopes,
      }),
    ]);
    assert.equal(legAfterPatch.kind, "executed");
    assert.equal(binAfterPatch.kind, "executed");
    assert.deepEqual(binAfterPatch.outcomes, legAfterPatch.outcomes, "post-patch + session-resync bit-exact parity");

    // R3a bare-dynamic-script sizing: 3 cycles × 6 coarse amounts (NO 0x17!)
    const coarseAmounts = [
      "0x38d7ea4c68000", // 0.001 WETH
      "0x2386f26fc10000", // 0.01 WETH
      "0x16345785d8a0000", // 0.1 WETH
      "0xde0b6b3a7640000", // 1 WETH
      "0x4563918244f40000", // 5 WETH
      "0x8ac7230489e80000", // 10 WETH
    ];
    const r3aCycles: LocalR3aCycleInput[] = r3aExecs.map((ex, i) => ({
      id: `cycle-${i}`,
      profitToken: ADDR.WETH,
      executor: ex,
      owner: OWNER,
      templateCalldataHex: `0xdeadbeef${"00".repeat(32)}`,
      patchOffsets16: [20],
      amountsHex: coarseAmounts,
      preBalanceSlot: erc20Slot(ex),
      gasLimit: 1_500_000,
    }));

    for (let fIdx = 0; fIdx < 2; fIdx++) {
      const extra = fIdx === 0 ? frames[0]!.extra : frames[1]!.extra;
      const [legR3a, binR3a] = await Promise.all([
        legacyRunner.runR3aLocalBatch({
          header: header1,
          targetEnv: targetEnv1,
          extraStateDiffOverrides: extra,
          cycles: r3aCycles,
        }),
        binRunner.runR3aLocalBatch({
          header: header1,
          targetEnv: targetEnv1,
          extraStateDiffOverrides: extra,
          cycles: r3aCycles,
        }),
      ]);
      assert.equal(legR3a.kind, "executed");
      assert.equal(binR3a.kind, "executed");
      assert.equal(binR3a.ok, legR3a.ok);
      assert.deepEqual(binR3a.cycles, legR3a.cycles, `R3a frame ${fIdx} bit-exact parity`);
      for (const cyc of binR3a.cycles) {
        assert.equal(cyc.ok, true);
        assert.equal(cyc.trials.length, 6);
        assert.ok(BigInt(cyc.trials[3]!.grossProfit!) > 0n, "profitable bare-script cycle");
      }
    }

    // Also test skipWitness: true binary path (production SolverBatchProbe R3a path)
    const [legSkip, binSkip] = await Promise.all([
      legacyRunner.runEnvelopes({
        header: header1,
        targetEnv: targetEnv1,
        requiredCodeBundleIds: [v4BundleId, ownerBundleId, recorderBundleId],
        sharedStateOverrides: baseSharedOverrides,
        extraStateDiffOverrides: frames[1]!.extra,
        envelopes: envelopes.slice(0, 3),
        skipWitness: true,
      }),
      binRunner.runEnvelopes({
        header: header1,
        targetEnv: targetEnv1,
        requiredCodeBundleIds: [v4BundleId, ownerBundleId, recorderBundleId],
        sharedStateOverrides: baseSharedOverrides,
        extraStateDiffOverrides: frames[1]!.extra,
        envelopes: envelopes.slice(0, 3),
        skipWitness: true,
      }),
    ]);
    assert.equal(legSkip.kind, "executed");
    assert.equal(binSkip.kind, "executed");
    assert.deepEqual(binSkip.outcomes, legSkip.outcomes, "skipWitness R3a envelope bit-exact parity");

    // Verify monkey-patched legacy mock spy on engine instance is honored even in phase1-bin mode
    const engRef = (binRunner as unknown as { inprocEngine: { executeEnvelopesAsync: (p: string) => Promise<string> } }).inprocEngine;
    const origLegacy = engRef.executeEnvelopesAsync;
    let spyCalls = 0;
    engRef.executeEnvelopesAsync = async (payloadJson: string) => {
      spyCalls++;
      return origLegacy.call(engRef, payloadJson);
    };
    const spyRes = await binRunner.runEnvelopes({
      header: header1,
      targetEnv: targetEnv1,
      requiredCodeBundleIds: [v4BundleId, ownerBundleId, recorderBundleId],
      sharedStateOverrides: baseSharedOverrides,
      envelopes: envelopes.slice(0, 1),
    });
    assert.equal(spyRes.kind, "executed");
    assert.equal(spyCalls, 1, "own-property monkey-patched executeEnvelopesAsync must be honored");
    delete (engRef as unknown as Record<string, unknown>).executeEnvelopesAsync;
  } finally {
    await legacyRunner.close();
    await binRunner.close();
  }
});

test("SEARCHER_HOT_ENGINE_MODE=legacy environment variable rollback switch", async () => {
  const prev = process.env.SEARCHER_HOT_ENGINE_MODE;
  process.env.SEARCHER_HOT_ENGINE_MODE = "legacy";
  try {
    const runner = new StateStreamLocalR2Runner({
      mode: "on",
      enableBackgroundLearner: false,
    });
    assert.equal(runner.hotEngineMode, "legacy");
    assert.equal(runner.stats().hotEngineMode, "legacy");
    await runner.close();
  } finally {
    if (prev === undefined) delete process.env.SEARCHER_HOT_ENGINE_MODE;
    else process.env.SEARCHER_HOT_ENGINE_MODE = prev;
  }
});

test("MVW1 msgs 11..16 (MdbxRevmEngine DirtyEdge, R2, R3a) round-trip, bounds rejection, and 200-iter fuzz safety", () => {
  const parentHash = `0x${"42".repeat(32)}`;
  const targetEnv = {
    number: 26_691_001,
    timestamp: 1_798_000_012,
    gasLimit: 60_000_000,
    baseFeePerGas: 1_000_000_000,
    feeRecipient: FEE_RECIPIENT.toLowerCase(),
    prevrandao: `0x${"11".repeat(32)}`,
    excessBlobGas: 393_216,
    blobBaseFee: "0x1000",
  };

  // MSG 11/12: DirtyEdge
  const deReq = {
    chainId: 1,
    parentHash,
    targetEnv,
    requiredCodeBundleIds: ["b_owner", `0x${"cc".repeat(32)}`],
    sharedStateOverrides: [
      {
        address: OWNER.toLowerCase(),
        balance: "0xde0b6b3a7640000",
        nonce: 2,
        codeBundleId: "b_owner",
        stateDiff: [[wordHex(1n), wordHex(999n)]] as Array<[string, string]>,
      },
      {
        address: EXECUTOR.toLowerCase(),
        stateClear: true,
      },
    ],
    defaultRecorderCodeBundleId: "b_rec",
    harnessAddresses: [OWNER.toLowerCase(), EXECUTOR.toLowerCase()],
    edges: [
      {
        id: "edge-0",
        from: OWNER.toLowerCase(),
        to: OWNER.toLowerCase(),
        data: "0xdeadbeef",
        value: "0x0",
        gasLimit: 2_000_000,
        gasPrice: 1_000_000_000,
        recorder: TOKEN_OUT.toLowerCase(),
      },
    ],
    maxThreads: 8,
    deadlineMsFromNow: 250,
  };
  const deReqBuf = encodeMdbxDirtyEdgeReqBin(deReq);
  assert.deepEqual(decodeMdbxDirtyEdgeReqBin(deReqBuf), deReq);

  const deResp = {
    ok: true,
    missingCodeBundleIds: [],
    threadsUsed: 8,
    results: [
      {
        id: "edge-0",
        ok: true,
        status: "0x1" as const,
        gasUsed: "0x1d4c0",
        returnData: "0x010203",
        witnessedSlots: [
          [TOKEN_OUT.toLowerCase(), wordHex(0n)] as const,
          [EXECUTOR.toLowerCase(), wordHex(7n)] as const,
        ],
      },
      {
        id: "edge-1",
        ok: true,
        status: "0x0" as const,
        gasUsed: "0x5208",
        returnData: "0x",
        error: "revert",
        unwitnessedAccountRead: true,
      },
    ],
    l2MdbxReads: 14,
    execMs: 2.5,
  };
  const deRespBuf = encodeMdbxDirtyEdgeRespBin(deResp);
  assert.deepEqual(decodeMdbxDirtyEdgeRespBin(deRespBuf), deResp);

  // MSG 13/14: R2 Envelopes
  const r2Req = {
    chainId: 1,
    parentHash,
    targetEnv,
    requiredCodeBundleIds: ["b_owner"],
    sharedStateOverrides: deReq.sharedStateOverrides,
    envelopes: [
      {
        id: "sb-0",
        stateOverrides: [],
        calls: [
          {
            from: OWNER.toLowerCase(),
            to: EXECUTOR.toLowerCase(),
            data: "0x12345678",
            value: "0x5",
            gasLimit: 1_500_000,
            gasPrice: 1_000_000_000,
          },
        ],
      },
    ],
    maxThreads: 6,
    deadlineMsFromNow: 120,
  };
  const r2ReqBuf = encodeMdbxR2ReqBin(r2Req);
  assert.deepEqual(decodeMdbxR2ReqBin(r2ReqBuf), r2Req);

  const r2Resp = {
    ok: true,
    missingCodeBundleIds: [],
    outcomes: [
      {
        id: "sb-0",
        ok: true,
        calls: [
          {
            status: "0x1" as const,
            gasUsed: "0x20000",
            preRefundInnerGasUsed: "0x1a000",
            returnData: "0xabcd",
          },
        ],
      },
    ],
    l2MdbxReads: 9,
    execMs: 1.25,
  };
  const r2RespBuf = encodeMdbxR2RespBin(r2Resp);
  assert.deepEqual(decodeMdbxR2RespBin(r2RespBuf), r2Resp);

  // MSG 15/16: R3a Sizing
  const r3aReq = {
    chainId: 1,
    parentHash,
    targetEnv,
    requiredCodeBundleIds: [],
    stateOverrides: [],
    cycles: [
      {
        id: "cyc-0",
        profitToken: ADDR.WETH.toLowerCase(),
        executor: EXECUTOR.toLowerCase(),
        owner: OWNER.toLowerCase(),
        preBalanceSlot: wordHex(5n),
        gasLimit: 1_500_000,
        gasPrice: 1_000_000_000,
        value: "0x0",
        stateOverrides: [],
        templateCalldataHex: `0x11111111${"00".repeat(32)}`,
        patchOffsets16: [20],
        patchOffsets32: [],
        amountsHex: ["0xfa", "0x28"],
      },
    ],
    maxThreads: 4,
    deadlineMsFromNow: 80,
  };
  const r3aReqBuf = encodeMdbxR3aReqBin(r3aReq);
  assert.deepEqual(decodeMdbxR3aReqBin(r3aReqBuf), r3aReq);

  const r3aResp = {
    ok: true,
    missingCodeBundleIds: [],
    cycles: [
      {
        id: "cyc-0",
        ok: true,
        trials: [
          {
            amountHex: "0xfa",
            ok: true,
            status: "0x1" as const,
            gasUsed: "0x30000",
            preRefundInnerGasUsed: "0x2a000",
            preBalance: "0x64",
            postBalance: "0xfa",
            grossProfit: "0x96",
            returnData: "0x01",
          },
          {
            amountHex: "0x28",
            ok: true,
            status: "0x1" as const,
            gasUsed: "0x30000",
            preRefundInnerGasUsed: "0x2a000",
            preBalance: "0x64",
            postBalance: "0x28",
            grossProfit: "-60",
            returnData: "0x",
          },
        ],
      },
    ],
    l2MdbxReads: 5,
    execMs: 0.75,
  };
  const r3aRespBuf = encodeMdbxR3aRespBin(r3aResp);
  assert.deepEqual(decodeMdbxR3aRespBin(r3aRespBuf), r3aResp);

  // Truncation + trailing byte rejection across all 6 messages
  const pairs: Array<[Buffer, (b: Buffer) => unknown]> = [
    [deReqBuf, decodeMdbxDirtyEdgeReqBin],
    [deRespBuf, decodeMdbxDirtyEdgeRespBin],
    [r2ReqBuf, decodeMdbxR2ReqBin],
    [r2RespBuf, decodeMdbxR2RespBin],
    [r3aReqBuf, decodeMdbxR3aReqBin],
    [r3aRespBuf, decodeMdbxR3aRespBin],
  ];
  for (const [buf, dec] of pairs) {
    for (let cut = 0; cut < buf.length; cut++) {
      assert.throws(() => dec(buf.subarray(0, cut)));
    }
    assert.throws(() => dec(Buffer.concat([buf, Buffer.from([0x00])])), /trailing bytes/);
  }

  // witnessed_slots > 256 overflow rejected cleanly
  const overflowBuf = Buffer.alloc(8 + 4 + 8 + 8 + 2 + 4 + 1 + 8 + 4 + 2);
  overflowBuf.write("MVW1", 0, "ascii");
  overflowBuf.writeUInt16LE(1, 4);
  overflowBuf[6] = MSG_MDBX_DIRTY_EDGE_RESP;
  overflowBuf[7] = 1; // ok
  overflowBuf.writeUInt32LE(1, 8);
  overflowBuf.writeBigUInt64LE(0n, 12);
  overflowBuf.writeDoubleLE(0.1, 20);
  overflowBuf.writeUInt16LE(0, 28);
  overflowBuf.writeUInt32LE(1, 30);
  overflowBuf[34] = 1 | 2 | 16; // ok | status_ok | has_witnessed_slots
  overflowBuf.writeBigUInt64LE(21_000n, 35);
  overflowBuf.writeUInt32LE(0, 43);
  overflowBuf.writeUInt16LE(MAX_WITNESSED_SLOTS + 1, 47);
  assert.throws(() => decodeMdbxDirtyEdgeRespBin(overflowBuf), /witnessed_slots count 257 exceeds 256/);

  // 200-iter PRNG fuzz across msgs 11..16
  let rng = 0xd1b54a32d192ed03n;
  const nextByte = () => {
    rng ^= (rng << 13n) & ((1n << 64n) - 1n);
    rng ^= rng >> 7n;
    rng ^= (rng << 17n) & ((1n << 64n) - 1n);
    return Number(rng & 0xffn);
  };
  for (let iter = 0; iter < 200; iter++) {
    const len = nextByte() % 128;
    const raw = Buffer.allocUnsafe(len);
    for (let j = 0; j < len; j++) raw[j] = nextByte();
    if (iter % 2 === 0 && len >= 8) {
      raw.write("MVW1", 0, "ascii");
      raw.writeUInt16LE(1, 4);
      raw[6] = (iter % 6) + 11;
    }
    for (const [, dec] of pairs) {
      try {
        dec(raw);
      } catch {
        // expected on fuzzed payload
      }
    }
  }
});

test("P0-C8 MVW1 MSG 15 minReturnOffsets32 and explicit Option<deadline> (None vs Some(0) vs Some(N) + legacy decode compat)", () => {
  assert.equal(MDBX_REQ_FLAG_HAS_DEADLINE, 1 << 7);
  assert.equal(MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32, 1 << 6);

  const parentHash = `0x${"ab".repeat(32)}`;
  const targetEnv = {
    number: 26_730_001,
    timestamp: 1_798_900_012,
    gasLimit: 60_000_000,
    baseFeePerGas: 1_000_000_000,
    feeRecipient: "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97",
    excessBlobGas: 0,
  };
  const baseCycle = {
    id: "c-minret",
    profitToken: ADDR.WETH.toLowerCase(),
    executor: EXECUTOR.toLowerCase(),
    owner: OWNER.toLowerCase(),
    preBalanceSlot: wordHex(5n),
    gasLimit: 1_500_000,
    gasPrice: 1_000_000_000,
    value: "0x0",
    stateOverrides: [],
    templateCalldataHex: `0x11111111${"00".repeat(96)}`,
    patchOffsets16: [4],
    patchOffsets32: [20],
    minReturnOffsets32: [52, 84],
    amountsHex: ["0xfa", "0x28"],
  };

  // 1. deadlineMsFromNow: 0 MUST set MDBX_REQ_FLAG_HAS_DEADLINE and decode back as 0 (NEVER undefined!)
  const reqZero = {
    chainId: 1,
    parentHash,
    targetEnv,
    requiredCodeBundleIds: [],
    stateOverrides: [],
    cycles: [baseCycle],
    maxThreads: 4,
    deadlineMsFromNow: 0,
  };
  const bufZero = encodeMdbxR3aReqBin(reqZero);
  assert.equal(bufZero[6], MSG_MDBX_R3A_REQ);
  assert.equal((bufZero[7]! & MDBX_REQ_FLAG_HAS_DEADLINE) !== 0, true);
  const decZero = decodeMdbxR3aReqBin(bufZero);
  assert.deepEqual(decZero, reqZero);
  assert.equal(decZero.deadlineMsFromNow, 0);
  assert.deepEqual(decZero.cycles[0]!.minReturnOffsets32, [52, 84]);

  // 2. Negative finite deadline clamps to 0 with HAS_DEADLINE set (expired immediately, never infinite)
  const decNeg = decodeMdbxR3aReqBin(
    encodeMdbxR3aReqBin({ ...reqZero, deadlineMsFromNow: -10 }),
  );
  assert.equal(decNeg.deadlineMsFromNow, 0);

  // 3. deadlineMsFromNow: undefined clears MDBX_REQ_FLAG_HAS_DEADLINE and decodes as undefined
  const reqNone = {
    chainId: 1,
    parentHash,
    targetEnv,
    requiredCodeBundleIds: [],
    stateOverrides: [],
    cycles: [{ ...baseCycle, minReturnOffsets32: undefined }],
    maxThreads: 4,
  };
  const bufNone = encodeMdbxR3aReqBin(reqNone);
  assert.equal(bufNone[7]! & MDBX_REQ_FLAG_HAS_DEADLINE, 0);
  const decNone = decodeMdbxR3aReqBin(bufNone);
  assert.equal(decNone.deadlineMsFromNow, undefined);
  assert.equal(decNone.cycles[0]!.minReturnOffsets32, undefined);

  // 4. Positive deadline sets HAS_DEADLINE; legacy buffer (bit 7 cleared, u32 > 0) also decodes compatibly
  const bufPos = encodeMdbxR3aReqBin({ ...reqZero, deadlineMsFromNow: 120 });
  assert.equal((bufPos[7]! & MDBX_REQ_FLAG_HAS_DEADLINE) !== 0, true);
  assert.equal(decodeMdbxR3aReqBin(bufPos).deadlineMsFromNow, 120);
  const legacyPosBuf = Buffer.from(bufPos);
  legacyPosBuf[7] = legacyPosBuf[7]! & ~MDBX_REQ_FLAG_HAS_DEADLINE;
  assert.equal(decodeMdbxR3aReqBin(legacyPosBuf).deadlineMsFromNow, 120);

  // 5. Reject reserved MSG 15 header flags
  for (const badBit of [0x02, 0x04, 0x10, 0x20, 0x40]) {
    const bad = Buffer.from(bufZero);
    bad[7] = bad[7]! | badBit;
    assert.throws(() => decodeMdbxR3aReqBin(bad), /invalid mdbx_r3a_req_flags/);
  }

  // 6. Reject cycle flag MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32 (0x40) without INLINE_TEMPLATE (0x10)
  const bufNoTpl = encodeMdbxR3aReqBin({
    chainId: 1,
    parentHash,
    targetEnv,
    requiredCodeBundleIds: [],
    stateOverrides: [],
    cycles: [
      {
        id: "c-empty",
        profitToken: ADDR.WETH.toLowerCase(),
        executor: EXECUTOR.toLowerCase(),
        owner: OWNER.toLowerCase(),
        gasLimit: 500_000,
      },
    ],
  });
  // Locate cycle flags byte: right after [id:u16+7, profitToken:20, executor:20, owner:20] from cycles section.
  // With empty reqBundles & empty stateOverrides, cycle count u32 is right before id u16.
  const idIdx = bufNoTpl.indexOf(Buffer.from("c-empty", "utf8"));
  assert.ok(idIdx > 0);
  const cfOffset = idIdx + "c-empty".length + 20 + 20 + 20;
  const badCyc = Buffer.from(bufNoTpl);
  badCyc[cfOffset] = badCyc[cfOffset]! | MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32;
  assert.throws(() => decodeMdbxR3aReqBin(badCyc), /invalid mdbx_r3a_cycle_flags/);

  // 7. Truncation + trailing byte rejection on bufZero
  for (let cut = 0; cut < bufZero.length; cut++) {
    assert.throws(() => decodeMdbxR3aReqBin(bufZero.subarray(0, cut)));
  }
  assert.throws(() => decodeMdbxR3aReqBin(Buffer.concat([bufZero, Buffer.from([0])])), /trailing bytes/);
});
