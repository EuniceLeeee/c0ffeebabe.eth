import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { AbiCoder, concat, keccak256 } from "ethers";
import "../../adapters/index.js";
import { morphoFlashAdapter } from "../../adapters/morpho-flash.js";
import { register } from "../../adapters/registry.js";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { compilePlan } from "../../shared/compiler/compiler.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  canUseRawExecuteCalldata,
  loadBotVmV4RuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import { applyBotVmV4ParametricPatchesHex } from "../../shared/executor/botvm-v4-dynamic-compiler.js";
import {
  BackrunOverlayGraph,
  type NativeJointGraphSession,
} from "../backrun/backrun-overlay-graph.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";
import {
  PRODUCTION_STARTUP_PIPELINE_SETTINGS,
  buildSealedLiveSettings,
} from "../production-startup-package.mjs";
import { collectClosurePrewarmAddresses } from "../runtime/backrun-victim-runtime.js";
import { parsePublicMempoolTriggerEnv } from "../runtime/public-mempool-backrun-trigger.js";
import { parseBuilderStateStreamTriggerEnv } from "../runtime/builder-state-stream-trigger.js";
import {
  BuilderBundleExecutor,
  resolveConfiguredBuilderEndpoints,
  resolveStreamBuilderEndpoints,
} from "../execution/builder-bundle-channel.js";
import { parseBuilderRegion } from "../../submitter.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { ResolvedPlan } from "../solver/solver.js";
import {
  EthSimulateV1Simulator,
  getPreRefundInnerGasUsed,
  type ParametricCyclesBatchMetrics,
  type ParametricCycleSimulationRequest,
} from "../simulator/eth-simulate-v1.js";
import {
  StateStreamLocalR2Runner,
  parseStateStreamR3aLocalMode,
  type LocalR2BaseAccount,
  type LocalR2StorageEntry,
} from "../simulator/r2-local.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";

register({
  ...morphoFlashAdapter,
  descriptor: {
    adapterId: "morpho-flash",
    lineage: "erc20-infra",
    edgeKind: null,
    action: "guard",
    canSendValue: false,
    leavesStandingPositionDefault: false,
  },
});

const ABI = AbiCoder.defaultAbiCoder();
const OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
const EXECUTOR = "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe";
const MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const FEE_RECIPIENT = "0x4838B106FCe9647Bdf1E7877BF73cE8B0BAD5f97";
const WETH = ADDR.WETH;
const TOKEN_MID = "0x000000000000000000000000000000000000a001";
const POOL_A = "0x000000000000000000000000000000000000c001";
const POOL_B = "0x000000000000000000000000000000000000c002";
const POOL_C = "0x000000000000000000000000000000000000c003";
const POOL_D = "0x000000000000000000000000000000000000c004";
const REVM_RELEASE_BIN = resolve("revm-sim", "target", "release", "revm-sim");

const SLOT_0 = "0x" + "0".repeat(64);
const SLOT_1 = "0x" + "0".repeat(63) + "1";
const SLOT_2 = "0x" + "0".repeat(63) + "2";
const SLOT_3 = "0x" + "0".repeat(63) + "3";
const COLD_TICK_SLOT = "0x" + "0".repeat(62) + "0a";

function erc20Slot(account: string): string {
  return keccak256(ABI.encode(["address", "uint256"], [account, 0n])).toLowerCase();
}

function makeHeader(num = 26_676_500, hashByte = "aa", parentByte = "99", ts = 1_797_830_000) {
  return {
    number: num,
    hash: "0x" + hashByte.repeat(32),
    parentHash: "0x" + parentByte.repeat(32),
    timestamp: ts,
    baseFeePerGas: 1_000_000_000n,
    gasUsed: 15_000_000n,
    gasLimit: 60_000_000n,
    transactionHashes: [] as string[],
  };
}

/**
 * Minimal ERC-20 bytecode supporting `balanceOf`, `transfer`, `transferFrom`, `approve`.
 * Mapping `balances[addr]` lives at `keccak256(abi.encode(addr, 0))`.
 */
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

  // selector = calldataload(0) >> 224
  op(0x5f, 0x35);
  p1(0xe0);
  op(0x1c);
  op(0x80);
  p4(0x70a08231); // balanceOf(address)
  op(0x14);
  jmpi("balanceOf");
  op(0x80);
  p4(0xa9059cbb); // transfer(address,uint256)
  op(0x14);
  jmpi("transfer");
  op(0x80);
  p4(0x23b872dd); // transferFrom(address,address,uint256)
  op(0x14);
  jmpi("transferFrom");
  p4(0x095ea7b3); // approve(address,uint256)
  op(0x14);
  jmpi("retTrue");
  op(0x5f, 0x5f, 0xfd);

  // balanceOf(address a)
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

  // transfer(address to, uint256 amt): from=caller
  lbl("transfer");
  op(0x50);
  // debit caller
  op(0x33, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x80, 0x54); // [slot, bal]
  p1(0x24);
  op(0x35, 0x80, 0x82, 0x10); // bal < amt ?
  jmpi("rev");
  op(0x90, 0x03, 0x90, 0x55); // sstore(slot, bal - amt)
  // credit to
  p1(0x04);
  op(0x35, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x80, 0x54);
  p1(0x24);
  op(0x35, 0x01, 0x90, 0x55);
  jmp("retTrue");

  // transferFrom(address from, address to, uint256 amt)
  lbl("transferFrom");
  op(0x50);
  p1(0x04);
  op(0x35, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x80, 0x54);
  p1(0x44);
  op(0x35, 0x80, 0x82, 0x10);
  jmpi("rev");
  op(0x90, 0x03, 0x90, 0x55);
  p1(0x24);
  op(0x35, 0x5f, 0x52, 0x5f);
  p1(0x20);
  op(0x52);
  p1(0x40);
  op(0x5f, 0x20, 0x80, 0x54);
  p1(0x44);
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
  return "0x" + Buffer.from(ops).toString("hex");
}

/**
 * Minimal Morpho flashloan contract bytecode matching `morphoFlashAdapter`:
 * `flashLoan(address token, uint256 assets, bytes data)`:
 *   1. `token.transfer(msg.sender, assets)`
 *   2. `msg.sender.onMorphoFlashLoan(assets, data)` (bytes start at offset 100 = FIELD2)
 *   3. `token.transferFrom(msg.sender, address(this), assets)`
 */
function buildMinimalMorphoCode(): string {
  const ops: number[] = [];
  const labels = new Map<string, number>();
  const refs: Array<[number, string]> = [];
  const op = (...b: number[]) => {
    ops.push(...b);
  };
  const p1 = (v: number) => op(0x60, v & 0xff);
  const p2 = (v: number) => op(0x61, (v >> 8) & 0xff, v & 0xff);
  const p4 = (v: number) =>
    op(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const lbl = (name: string) => {
    labels.set(name, ops.length);
    op(0x5b);
  };
  const jmpi = (name: string) => {
    op(0x61, 0, 0);
    refs.push([ops.length - 2, name]);
    op(0x57);
  };

  // 1. mem[0x00..0x44] = transfer(msg.sender, assets)
  p4(0xa9059cbb);
  p1(0xe0);
  op(0x1b, 0x5f, 0x52);
  op(0x33);
  p1(0x04);
  op(0x52);
  p1(0x24);
  op(0x35);
  p1(0x24);
  op(0x52);
  // CALL(gas, token=calldataload(4), 0, 0, 0x44, 0, 0)
  op(0x5f, 0x5f);
  p1(0x44);
  op(0x5f, 0x5f);
  p1(0x04);
  op(0x35, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  // 2. Callback buffer at mem[0x100]:
  //    [0x100..0x104): 0x31f57072 (onMorphoFlashLoan(uint256,bytes))
  //    [0x104..0x124): assets = calldataload(0x24)
  //    [0x124..0x144): 0x40 (bytes offset)
  //    [0x144..0x164): dataLen = calldataload(0x64)
  //    [0x164..0x164+dataLen): data = calldata[0x84..0x84+dataLen]
  p4(0x31f57072);
  p1(0xe0);
  op(0x1b);
  p2(0x0100);
  op(0x52);
  p1(0x24);
  op(0x35);
  p2(0x0104);
  op(0x52);
  p1(0x40);
  p2(0x0124);
  op(0x52);
  p1(0x64);
  op(0x35);
  p2(0x0144);
  op(0x52);
  // CALLDATACOPY(0x164, 0x84, dataLen)
  p1(0x64);
  op(0x35);
  p1(0x84);
  p2(0x0164);
  op(0x37);
  // CALL(gas, msg.sender, 0, 0x100, 0x64 + dataLen, 0, 0)
  op(0x5f, 0x5f);
  p1(0x64);
  op(0x35);
  p1(0x64);
  op(0x01);
  p2(0x0100);
  op(0x5f, 0x33, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  // 3. mem[0x00..0x64] = transferFrom(msg.sender, address(this), assets)
  p4(0x23b872dd);
  p1(0xe0);
  op(0x1b, 0x5f, 0x52);
  op(0x33);
  p1(0x04);
  op(0x52);
  op(0x30);
  p1(0x24);
  op(0x52);
  p1(0x24);
  op(0x35);
  p1(0x44);
  op(0x52);
  // CALL(gas, token=calldataload(4), 0, 0, 0x64, 0, 0)
  op(0x5f, 0x5f);
  p1(0x64);
  op(0x5f, 0x5f);
  p1(0x04);
  op(0x35, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  op(0x00);
  lbl("rev");
  op(0x5f, 0x5f, 0xfd);

  for (const [pos, name] of refs) {
    const dest = labels.get(name)!;
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(ops).toString("hex");
}

/**
 * Constant-product AMM pool bytecode:
 *   slot 0: tokenOut
 *   slot 1: reserveIn
 *   slot 2: reserveOut
 *   slot 3: feeBps
 *   optional slot 0x0a (when `readColdTickSlot = true`): extra feeBps (simulates cross-tick UniV3 SLOAD)
 *
 * Computes:
 *   effFee = sload(3) + (readColdTickSlot ? sload(0x0a) : 0)
 *   amtInAfterFee = amountIn * (10000 - effFee)
 *   amountOut = (amtInAfterFee * reserveOut) / (reserveIn * 10000 + amtInAfterFee)
 * Transfers `amountOut` of `tokenOut` to `msg.sender` and returns `abi.encode(amountOut)`.
 */
function buildConstantProductPoolCode(readColdTickSlot = false): string {
  const ops: number[] = [];
  const labels = new Map<string, number>();
  const refs: Array<[number, string]> = [];
  const op = (...b: number[]) => {
    ops.push(...b);
  };
  const p1 = (v: number) => op(0x60, v & 0xff);
  const p2 = (v: number) => op(0x61, (v >> 8) & 0xff, v & 0xff);
  const p4 = (v: number) =>
    op(0x63, (v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  const lbl = (name: string) => {
    labels.set(name, ops.length);
    op(0x5b);
  };
  const jmpi = (name: string) => {
    op(0x61, 0, 0);
    refs.push([ops.length - 2, name]);
    op(0x57);
  };

  // effFee = sload(3) [+ sload(0x0a)]
  p1(0x03);
  op(0x54);
  if (readColdTickSlot) {
    p1(0x0a);
    op(0x54, 0x01);
  }
  // feeFactor = 10000 - effFee
  p2(10_000);
  op(0x03); // 10000 - effFee
  // amtInAfterFee = calldataload(4) * feeFactor -> mem[0x60]
  p1(0x04);
  op(0x35, 0x02);
  p1(0x60);
  op(0x52);

  // denom = sload(1) * 10000 + mem[0x60]
  p1(0x60);
  op(0x51);
  p1(0x01);
  op(0x54);
  p2(10_000);
  op(0x02, 0x01);
  // num = mem[0x60] * sload(2)
  p1(0x60);
  op(0x51);
  p1(0x02);
  op(0x54, 0x02);
  // amountOut = num / denom -> mem[0x80] (note: DIV pops s[0]/s[1], stack top is num, second is denom)
  op(0x04);
  p1(0x80);
  op(0x52);

  // tokenOut.transfer(msg.sender, amountOut)
  p4(0xa9059cbb);
  p1(0xe0);
  op(0x1b, 0x5f, 0x52);
  op(0x33);
  p1(0x04);
  op(0x52);
  p1(0x80);
  op(0x51);
  p1(0x24);
  op(0x52);
  op(0x5f, 0x5f);
  p1(0x44);
  op(0x5f, 0x5f, 0x5f, 0x54, 0x5a, 0xf1, 0x15);
  jmpi("rev");

  // return abi.encode(amountOut)
  p1(0x20);
  p1(0x80);
  op(0xf3);

  lbl("rev");
  op(0x5f, 0x5f, 0xfd);

  for (const [pos, name] of refs) {
    const dest = labels.get(name)!;
    ops[pos] = (dest >> 8) & 0xff;
    ops[pos + 1] = dest & 0xff;
  }
  return "0x" + Buffer.from(ops).toString("hex");
}

function cpSwapOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, feeBps: bigint): bigint {
  const amtInAfterFee = amountIn * (10_000n - feeBps);
  return (amtInAfterFee * reserveOut) / (reserveIn * 10_000n + amtInAfterFee);
}

function expectedCycleProfit(
  amountIn: bigint,
  poolA: { rIn: bigint; rOut: bigint; feeBps: bigint },
  poolB: { rIn: bigint; rOut: bigint; feeBps: bigint },
): bigint {
  const mid = cpSwapOut(amountIn, poolA.rIn, poolA.rOut, poolA.feeBps);
  const back = cpSwapOut(mid, poolB.rIn, poolB.rOut, poolB.feeBps);
  return back > amountIn ? back - amountIn : 0n;
}

function buildSwapProgram(tokenIn: string, pool: string): string {
  const transferTmpl = concat(["0xa9059cbb", ABI.encode(["address", "uint256"], [pool, 0n])]);
  const swapTmpl = concat(["0x12345678", ABI.encode(["uint256"], [0n])]);
  return bytesToHex(
    new RuntimeAmountProgram()
      .call(tokenIn, transferTmpl, { patches: [{ offset: 36, reg: 0 }] })
      .call(pool, swapTmpl, { patches: [{ offset: 4, reg: 0 }] })
      .bytes(),
  );
}

function makeCyclePlan(amount: bigint, poolA: string, poolB: string): ResolvedPlan {
  const runtimeLegs = [
    { tokenIn: WETH, tokenOut: TOKEN_MID, program: buildSwapProgram(WETH, poolA) },
    { tokenIn: TOKEN_MID, tokenOut: WETH, program: buildSwapProgram(TOKEN_MID, poolB) },
  ];
  return {
    root: {
      adapterId: "morpho-flash",
      target: MORPHO,
      tokenIn: WETH,
      tokenOut: WETH,
      amount,
      params: {},
      children: [
        {
          adapterId: "runtime-amount-flow",
          target: EXECUTOR,
          tokenIn: WETH,
          tokenOut: WETH,
          amount,
          params: {
            legs: JSON.stringify(runtimeLegs),
            quoteToleranceRawUnits: 0n,
            minimumReturn: amount + 1n,
          },
          children: [],
        },
      ],
    },
    netProfit: 0n,
    profitToken: WETH,
    flashAmount: amount,
    templateName: "backrun:morpho-flash",
  };
}

interface ConcaveWorld {
  readonly v4Code: ReturnType<typeof loadBotVmV4RuntimeCode>;
  readonly preBalanceWeth: bigint;
  readonly baseAccounts: LocalR2BaseAccount[];
  readonly baseStorage: LocalR2StorageEntry[];
  readonly poolACfg: { rIn: bigint; rOut: bigint; feeBps: bigint };
  readonly poolBCfg: { rIn: bigint; rOut: bigint; feeBps: bigint };
  readonly poolCCfg: { rIn: bigint; rOut: bigint; feeBps: bigint };
  readonly poolDCfg: { rIn: bigint; rOut: bigint; feeBps: bigint; coldExtraFeeBps: bigint };
}

function buildConcaveArbWorld(opts: { readonly includeColdTickSlot?: boolean } = {}): ConcaveWorld {
  const v4Code = loadBotVmV4RuntimeCode(OWNER);
  const erc20Code = buildMinimalErc20Code();
  const morphoCode = buildMinimalMorphoCode();
  const normalPoolCode = buildConstantProductPoolCode(false);
  const coldTickPoolCode = buildConstantProductPoolCode(true);

  const preBalanceWeth = 777_000_000_000_000n;
  // Cycle 0 (POOL_A -> POOL_B): ~12% arb spread, concave interior optimum near ~0.27 WETH!
  const poolACfg = { rIn: 10n * 10n ** 18n, rOut: 20_000n * 10n ** 18n, feeBps: 30n };
  const poolBCfg = { rIn: 17_800n * 10n ** 18n, rOut: 10n * 10n ** 18n, feeBps: 30n };
  // Cycle 1 (POOL_C -> POOL_D where POOL_D reads COLD_TICK_SLOT = 0x0a adding 15 bps):
  const poolCCfg = { rIn: 10n * 10n ** 18n, rOut: 21_000n * 10n ** 18n, feeBps: 25n };
  const poolDCfg = { rIn: 18_500n * 10n ** 18n, rOut: 10n * 10n ** 18n, feeBps: 25n, coldExtraFeeBps: 15n };

  const baseAccounts: LocalR2BaseAccount[] = [
    { address: OWNER, balance: "0x21e19e0c9bab2400000", nonce: 1 },
    { address: FEE_RECIPIENT, balance: "0x0", nonce: 0, exists: true },
    { address: "0x0000000000000000000000000000000000000000", balance: "0x0", nonce: 0, exists: true },
    { address: EXECUTOR, balance: "0x0", nonce: 1, code: v4Code.code },
    { address: MORPHO, balance: "0x0", nonce: 1, code: morphoCode },
    { address: WETH, balance: "0x0", nonce: 1, code: erc20Code },
    { address: TOKEN_MID, balance: "0x0", nonce: 1, code: erc20Code },
    { address: POOL_A, balance: "0x0", nonce: 1, code: normalPoolCode },
    { address: POOL_B, balance: "0x0", nonce: 1, code: normalPoolCode },
    { address: POOL_C, balance: "0x0", nonce: 1, code: normalPoolCode },
    { address: POOL_D, balance: "0x0", nonce: 1, code: coldTickPoolCode },
  ];

  const baseStorage: LocalR2StorageEntry[] = [
    // WETH balances
    { address: WETH, slot: erc20Slot(EXECUTOR), value: ABI.encode(["uint256"], [preBalanceWeth]) },
    { address: WETH, slot: erc20Slot(MORPHO), value: ABI.encode(["uint256"], [100n * 10n ** 18n]) },
    { address: WETH, slot: erc20Slot(POOL_A), value: ABI.encode(["uint256"], [100n * 10n ** 18n]) },
    { address: WETH, slot: erc20Slot(POOL_B), value: ABI.encode(["uint256"], [100n * 10n ** 18n]) },
    { address: WETH, slot: erc20Slot(POOL_C), value: ABI.encode(["uint256"], [100n * 10n ** 18n]) },
    { address: WETH, slot: erc20Slot(POOL_D), value: ABI.encode(["uint256"], [100n * 10n ** 18n]) },
    // TOKEN_MID balances
    { address: TOKEN_MID, slot: erc20Slot(EXECUTOR), value: ABI.encode(["uint256"], [0n]) },
    { address: TOKEN_MID, slot: erc20Slot(POOL_A), value: ABI.encode(["uint256"], [100_000n * 10n ** 18n]) },
    { address: TOKEN_MID, slot: erc20Slot(POOL_B), value: ABI.encode(["uint256"], [100_000n * 10n ** 18n]) },
    { address: TOKEN_MID, slot: erc20Slot(POOL_C), value: ABI.encode(["uint256"], [100_000n * 10n ** 18n]) },
    { address: TOKEN_MID, slot: erc20Slot(POOL_D), value: ABI.encode(["uint256"], [100_000n * 10n ** 18n]) },
    // POOL_A reserves & fee
    { address: POOL_A, slot: SLOT_0, value: ABI.encode(["address"], [TOKEN_MID]) },
    { address: POOL_A, slot: SLOT_1, value: ABI.encode(["uint256"], [poolACfg.rIn]) },
    { address: POOL_A, slot: SLOT_2, value: ABI.encode(["uint256"], [poolACfg.rOut]) },
    { address: POOL_A, slot: SLOT_3, value: ABI.encode(["uint256"], [poolACfg.feeBps]) },
    // POOL_B reserves & fee
    { address: POOL_B, slot: SLOT_0, value: ABI.encode(["address"], [WETH]) },
    { address: POOL_B, slot: SLOT_1, value: ABI.encode(["uint256"], [poolBCfg.rIn]) },
    { address: POOL_B, slot: SLOT_2, value: ABI.encode(["uint256"], [poolBCfg.rOut]) },
    { address: POOL_B, slot: SLOT_3, value: ABI.encode(["uint256"], [poolBCfg.feeBps]) },
    // POOL_C reserves & fee
    { address: POOL_C, slot: SLOT_0, value: ABI.encode(["address"], [TOKEN_MID]) },
    { address: POOL_C, slot: SLOT_1, value: ABI.encode(["uint256"], [poolCCfg.rIn]) },
    { address: POOL_C, slot: SLOT_2, value: ABI.encode(["uint256"], [poolCCfg.rOut]) },
    { address: POOL_C, slot: SLOT_3, value: ABI.encode(["uint256"], [poolCCfg.feeBps]) },
    // POOL_D reserves & fee (+ optional COLD_TICK_SLOT!)
    { address: POOL_D, slot: SLOT_0, value: ABI.encode(["address"], [WETH]) },
    { address: POOL_D, slot: SLOT_1, value: ABI.encode(["uint256"], [poolDCfg.rIn]) },
    { address: POOL_D, slot: SLOT_2, value: ABI.encode(["uint256"], [poolDCfg.rOut]) },
    { address: POOL_D, slot: SLOT_3, value: ABI.encode(["uint256"], [poolDCfg.feeBps]) },
    ...(opts.includeColdTickSlot !== false
      ? [{ address: POOL_D, slot: COLD_TICK_SLOT, value: ABI.encode(["uint256"], [poolDCfg.coldExtraFeeBps]) }]
      : []),
  ];

  return { v4Code, preBalanceWeth, baseAccounts, baseStorage, poolACfg, poolBCfg, poolCCfg, poolDCfg };
}

/**
 * Starts a real EVM-backed mock Alchemy HTTP JSON-RPC server powered by an independent
 * reference `StateStreamLocalR2Runner` oracle, supporting `eth_simulateV1` (including
 * `SolverBatchProbe` `0xba7c2000`), `eth_getBalance`, `eth_getTransactionCount`, `eth_getCode`,
 * and `eth_getStorageAt`.
 */
async function startReferenceRpcServer(
  header: ReturnType<typeof makeHeader>,
  world: ConcaveWorld,
  hooks?: {
    readonly mutateParametricPostBalanceDelta?: () => bigint;
  },
) {
  const fullStorage: LocalR2StorageEntry[] = [
    ...world.baseStorage,
    ...(world.baseStorage.some(
      (s) => s.address.toLowerCase() === POOL_D.toLowerCase() && s.slot.toLowerCase() === COLD_TICK_SLOT,
    )
      ? []
      : [{ address: POOL_D, slot: COLD_TICK_SLOT, value: ABI.encode(["uint256"], [world.poolDCfg.coldExtraFeeBps]) }]),
  ];

  const accountMap = new Map<string, LocalR2BaseAccount>();
  for (const a of world.baseAccounts) accountMap.set(a.address.toLowerCase(), a);
  const storageMap = new Map<string, string>();
  for (const s of fullStorage) storageMap.set(`${s.address.toLowerCase()}:${s.slot.toLowerCase()}`, s.value);

  const refOracle = new StateStreamLocalR2Runner({
    mode: "on",
    r3aMode: "off",
    enableBackgroundLearner: false,
    maxThreads: 1,
  });
  await refOracle.setBlock({
    header,
    feeRecipient: FEE_RECIPIENT,
    baseAccounts: world.baseAccounts,
    baseStorage: fullStorage,
    triggerPrewarm: false,
  });

  let simCallCount = 0;
  const observedParametricCycleCounts: number[] = [];
  const observedStorageQueries: Array<{ address: string; slot: string; blockTag: unknown }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks);
      const bodyStr =
        req.headers["content-encoding"] === "gzip"
          ? gunzipSync(raw).toString("utf8")
          : raw.toString("utf8");
      const parsed = JSON.parse(bodyStr);

      const handleOne = async (rpc: { id: number; method: string; params: unknown[] }) => {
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
          const addr = String(rpc.params[0]).toLowerCase();
          const slot = String(rpc.params[1]).toLowerCase();
          observedStorageQueries.push({ address: addr, slot, blockTag: rpc.params[2] });
          return {
            jsonrpc: "2.0",
            id: rpc.id,
            result: storageMap.get(`${addr}:${slot}`) ?? "0x" + "0".repeat(64),
          };
        }
        if (rpc.method === "eth_simulateV1") {
          simCallCount++;
          const bsc = (rpc.params[0] as { blockStateCalls: Array<Record<string, unknown>> }).blockStateCalls[0]!;
          const blockOverrides = bsc.blockOverrides as Record<string, string>;
          const rawOverrides = (bsc.stateOverrides ?? {}) as Record<
            string,
            { balance?: string; code?: string; stateDiff?: Record<string, string> }
          >;
          const calls = bsc.calls as Array<{
            from: string;
            to: string;
            data: string;
            gas: string;
            gasPrice: string;
            value?: string;
          }>;

          // Count how many parametric cycles were packed in this remote call.
          let cyclesInRpc = 0;
          for (const c of calls) {
            if (c.data.startsWith("0xba7c2000")) {
              const buf = Buffer.from(c.data.slice(10), "hex");
              let pos = 0;
              while (pos + 0xe0 <= buf.length) {
                const patchCount = Number(BigInt("0x" + buf.subarray(pos + 0x60, pos + 0x80).toString("hex")));
                const coarseCount = Number(BigInt("0x" + buf.subarray(pos + 0x80, pos + 0xa0).toString("hex")));
                const tmplLen = Number(BigInt("0x" + buf.subarray(pos + 0xc0, pos + 0xe0).toString("hex")));
                pos += 0xe0 + (patchCount + coarseCount) * 32 + tmplLen;
                cyclesInRpc++;
              }
            }
          }
          if (cyclesInRpc > 0) observedParametricCycleCounts.push(cyclesInRpc);

          const localOverrides = Object.entries(rawOverrides).map(([addr, ov]) => {
            const isSynthetic = !accountMap.has(addr.toLowerCase());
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
                id: "oracle",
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
          });

          const deltaWei = hooks?.mutateParametricPostBalanceDelta?.() ?? 0n;
          const callResults = (out.outcomes[0]?.calls ?? []).map((c, idx) => {
            let retData = c.returnData;
            if (deltaWei !== 0n && c.status === "0x1" && calls[idx]?.data.startsWith("0xba7c2000")) {
              // Inject exact `deltaWei` into the first decoded parametric record's `postBalance` (offset 32 + 0xa0).
              const buf = Buffer.from(retData.slice(2), "hex");
              const postOff = 32 + 0xa0;
              if (buf.length >= postOff + 32) {
                const origPost = BigInt("0x" + buf.subarray(postOff, postOff + 32).toString("hex"));
                const skewed = origPost + deltaWei;
                Buffer.from(skewed.toString(16).padStart(64, "0"), "hex").copy(buf, postOff);
                retData = "0x" + buf.toString("hex");
              }
            }
            return {
              status: c.status,
              gasUsed: c.gasUsed,
              returnData: retData,
              logs: [],
              ...(c.status === "0x0" ? { error: { code: 3, message: "execution reverted", data: retData } } : {}),
            };
          });

          return {
            jsonrpc: "2.0",
            id: rpc.id,
            result: [
              {
                number: blockOverrides.number,
                hash: "0x" + "cc".repeat(32),
                parentHash: header.hash,
                timestamp: blockOverrides.time,
                gasLimit: blockOverrides.gasLimit,
                baseFeePerGas: blockOverrides.baseFeePerGas,
                calls: callResults,
              },
            ],
          };
        }
        return { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: rpc.method } };
      };

      const reply = Array.isArray(parsed)
        ? await Promise.all(parsed.map(handleOne))
        : await handleOne(parsed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return {
    rpcUrl: `http://127.0.0.1:${port}`,
    getSimCallCount: () => simCallCount,
    resetCounts: () => {
      simCallCount = 0;
      observedParametricCycleCounts.length = 0;
    },
    observedParametricCycleCounts,
    observedStorageQueries,
    close: async () => {
      await refOracle.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function makeCycleReq(
  sim: EthSimulateV1Simulator,
  poolA: string,
  poolB: string,
  amounts: readonly bigint[],
): ParametricCycleSimulationRequest<{ readonly label: string }> {
  const plans = amounts.map((a) => makeCyclePlan(a, poolA, poolB));
  const metaByAmount = new Map<bigint, { readonly label: string }>();
  for (const p of plans) {
    sim.compileResolvedPlan(p);
    metaByAmount.set(p.flashAmount, { label: `${poolA}->${poolB}@${p.flashAmount}` });
  }
  return {
    profitToken: WETH,
    maxAmountIn: 5n * 10n ** 18n,
    fineCount: 4,
    coarsePlans: plans,
    coarseMetaByAmount: metaByAmount,
    materializePlanAtAmount: (amt: bigint) => ({
      plan: makeCyclePlan(amt, poolA, poolB),
      meta: { label: `${poolA}->${poolB}@${amt}` },
    }),
  };
}

test("1. parseStateStreamR3aLocalMode validation, PRODUCTION_STARTUP_PIPELINE_SETTINGS='on', and independent hot-key caps", async () => {
  assert.equal(parseStateStreamR3aLocalMode(undefined), "off");
  assert.equal(parseStateStreamR3aLocalMode(""), "off");
  assert.equal(parseStateStreamR3aLocalMode("   "), "off");
  assert.equal(parseStateStreamR3aLocalMode("off"), "off");
  assert.equal(parseStateStreamR3aLocalMode("shadow"), "shadow");
  assert.equal(parseStateStreamR3aLocalMode("SHADOW"), "shadow");
  assert.equal(parseStateStreamR3aLocalMode("on"), "on");
  assert.equal(parseStateStreamR3aLocalMode(" ON "), "on");
  assert.throws(
    () => parseStateStreamR3aLocalMode("enabled"),
    /invalid SEARCHER_STATE_STREAM_R3A_LOCAL/,
  );
  assert.throws(
    () => parseStateStreamR3aLocalMode("1"),
    /invalid SEARCHER_STATE_STREAM_R3A_LOCAL/,
  );

  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STATE_STREAM_R3A_LOCAL, "on");
  assert.equal(PRODUCTION_STARTUP_PIPELINE_SETTINGS.SEARCHER_STATE_STREAM_OBSERVE_TITAN_STATS, "1");
  assert.equal(buildSealedLiveSettings().SEARCHER_STATE_STREAM_R3A_LOCAL, "on");
  assert.equal(buildSealedLiveSettings().SEARCHER_STATE_STREAM_OBSERVE_TITAN_STATS, "1");
  assert.equal(
    buildSealedLiveSettings({ SEARCHER_STATE_STREAM_R3A_LOCAL: "shadow" }).SEARCHER_STATE_STREAM_R3A_LOCAL,
    "shadow",
  );
  assert.equal(
    buildSealedLiveSettings({ SEARCHER_STATE_STREAM_R3A_LOCAL: "off" }).SEARCHER_STATE_STREAM_R3A_LOCAL,
    "off",
  );

  // Independent R3a flag works even when R2 mode is "off", and expands hot account/slot budgets to 1024/4096.
  const runner = new StateStreamLocalR2Runner({
    mode: "off",
    r3aMode: "on",
    enableBackgroundLearner: false,
  });
  try {
    assert.equal(runner.mode, "off");
    assert.equal(runner.r3aMode, "on");
    assert.equal(runner.isInProcess, true);
    assert.equal(runner.stats().r3aMode, "on");
    assert.equal(runner.stats().r3aShadow.framesScheduled, 0);

    for (let i = 1; i <= 700; i++) {
      runner.addHotAccount(`0x${i.toString(16).padStart(40, "0")}`);
    }
    assert.ok(
      runner.stats().hotAccountCount >= 700,
      `expected expanded maxHotAccounts=1024 when r3aMode!='off', got ${runner.stats().hotAccountCount}`,
    );
  } finally {
    await runner.close();
  }
});

test("2. Real InProcessRevmEngine 'on' mode end-to-end: 0 remote Alchemy HTTP calls, coarse + parabolic fine search, exact grossProfit/preBalance/preRefundInnerGasUsed/calldata parity", async () => {
  const header = makeHeader(26_676_500, "a1", "a0");
  const source = { number: header.number, hash: header.hash, generation: 1 };
  const world = buildConcaveArbWorld({ includeColdTickSlot: true });
  const refServer = await startReferenceRpcServer(header, world);

  const coarseGrid = [
    10_000_000_000_000_000n,    // 0.01 WETH
    50_000_000_000_000_000n,    // 0.05 WETH
    150_000_000_000_000_000n,   // 0.15 WETH
    600_000_000_000_000_000n,   // 0.60 WETH
    1_500_000_000_000_000_000n, // 1.50 WETH
  ];

  const localRunner = new StateStreamLocalR2Runner({
    mode: "off",
    r3aMode: "on",
    enableBackgroundLearner: false,
  });

  try {
    assert.equal(localRunner.isInProcess, true, "native InProcessRevmEngine must be active");
    const setRes = await localRunner.setBlock({
      header,
      feeRecipient: FEE_RECIPIENT,
      baseAccounts: world.baseAccounts,
      baseStorage: world.baseStorage,
      triggerPrewarm: false,
    });
    assert.equal(setRes.ok, true);

    // Extra stateDiff override on POOL_A feeBps (from canonical 30 bps -> live 10 bps!) to verify overlay parity.
    const liveFeeA = 10n;
    const extraStateDiffOverrides = {
      [POOL_A.toLowerCase()]: {
        [SLOT_3]: ABI.encode(["uint256"], [liveFeeA]),
      },
    };

    // 2a. Execute in-process local r3a ("on" mode) against a simulator whose HTTP server is monitored.
    const localSim = new EthSimulateV1Simulator(
      refServer.rpcUrl,
      EXECUTOR,
      OWNER,
      world.v4Code,
      true,
      undefined,
      {
        solverBatchProbe: true,
        v4DynamicOpcodes: true,
        localR2Runner: localRunner,
      },
    );

    let localMetrics: ParametricCyclesBatchMetrics | undefined;
    const reqLocal = makeCycleReq(localSim, POOL_A, POOL_B, coarseGrid);
    const [localOut] = await localSim.simulateParametricCycles([reqLocal], {
      source,
      header,
      captureAmountEvidence: true,
      extraStateDiffOverrides,
      blockFeeRecipient: FEE_RECIPIENT,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5_000,
      onParametricMetrics: (m) => {
        localMetrics = m;
      },
    });

    assert.equal(refServer.getSimCallCount(), 0, "warm local r3a 'on' mode must issue ZERO remote Alchemy HTTP calls");
    assert.ok(localOut, "local parametric outcome must be returned");
    assert.equal(localOut.bestResult.success, true);
    assert.equal(localOut.fineProbes.length, 4, "parabolic fine search must run 4 interior probes in-process");
    assert.equal(localOut.trialsRun, coarseGrid.length + 4);
    assert.ok(localOut.xVertex !== null && localOut.xVertex > 0n, "parabolic vertex xVertex must be computed");

    // Mathematical exactness check against closed-form constant-product formula!
    const livePoolACfg = { ...world.poolACfg, feeBps: liveFeeA };
    const expectedProfitAtBest = expectedCycleProfit(localOut.bestAmount, livePoolACfg, world.poolBCfg);
    const maxCoarseProfit = coarseGrid.reduce(
      (best, amt) => {
        const p = expectedCycleProfit(amt, livePoolACfg, world.poolBCfg);
        return p > best ? p : best;
      },
      0n,
    );
    assert.equal(localOut.bestResult.grossProfit, expectedProfitAtBest, "local grossProfit must match exact wei math");
    assert.ok(
      localOut.bestResult.grossProfit > maxCoarseProfit,
      `fine search (${localOut.bestResult.grossProfit}) must strictly improve over best coarse point (${maxCoarseProfit})`,
    );
    assert.equal(
      localOut.bestResult.preProfitTokenBalance,
      world.preBalanceWeth,
      "non-enumerable preProfitTokenBalance must match exact pre-execution WETH balance",
    );
    assert.equal(
      Object.prototype.propertyIsEnumerable.call(localOut.bestResult, "preProfitTokenBalance"),
      false,
      "preProfitTokenBalance must remain non-enumerable",
    );
    const preRefundInnerGas = getPreRefundInnerGasUsed(localOut.bestResult);
    assert.ok(
      preRefundInnerGas !== undefined && preRefundInnerGas > 0n,
      `preRefundInnerGasUsed must be populated (> 0n), got ${String(preRefundInnerGas)}`,
    );
    assert.equal(
      Object.prototype.propertyIsEnumerable.call(localOut.bestResult, "preRefundInnerGasUsed"),
      false,
      "preRefundInnerGasUsed must remain non-enumerable",
    );

    // Byte-for-byte calldata identity check against fresh compilePlan(bestPlan)!
    const freshBytes = compilePlan(localOut.bestPlan.root, EXECUTOR, { forceBotVmV4: true });
    const freshCalldata = canUseRawExecuteCalldata(freshBytes)
      ? buildRawExecuteCalldata(freshBytes)
      : buildExecuteCalldata(freshBytes);
    assert.equal(localOut.bestResult.calldata.toLowerCase(), freshCalldata.toLowerCase());

    // Verify metrics & runner stats!
    assert.equal(localMetrics?.localHitCycles, 1);
    assert.equal(localMetrics?.rpcCount, 0);
    const st = localRunner.stats();
    assert.equal(st.r3aLocalHitCycles, 1);
    assert.equal(st.r3aLocalMissCycles, 0);
    assert.equal(st.r3aLocalFallbackCycles, 0);
    assert.ok(st.r3aLocalExecMs > 0);

    // 2b. Cross-check against remote Alchemy `runParametricBatch` (r3aMode = off) for exact parity!
    const remoteSim = new EthSimulateV1Simulator(
      refServer.rpcUrl,
      EXECUTOR,
      OWNER,
      world.v4Code,
      true,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: true },
    );
    const reqRemote = makeCycleReq(remoteSim, POOL_A, POOL_B, coarseGrid);
    const [remoteOut] = await remoteSim.simulateParametricCycles([reqRemote], {
      source,
      header,
      captureAmountEvidence: true,
      extraStateDiffOverrides,
      blockFeeRecipient: FEE_RECIPIENT,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5_000,
    });
    assert.equal(refServer.getSimCallCount(), 1, "remote path executes 1 eth_simulateV1 RPC");
    assert.equal(localOut.bestAmount, remoteOut!.bestAmount, "local & remote bestAmount must match");
    assert.equal(localOut.bestResult.grossProfit, remoteOut!.bestResult.grossProfit, "local & remote grossProfit must match to 1 wei");
    assert.equal(localOut.bestResult.preProfitTokenBalance, remoteOut!.bestResult.preProfitTokenBalance);
    assert.equal(localOut.bestResult.calldata, remoteOut!.bestResult.calldata);
    assert.ok(typeof applyBotVmV4ParametricPatchesHex === "function");
  } finally {
    await localRunner.close();
    await refServer.close();
  }
});

test("3. Strict Fail-Closed CacheMiss Counterexample + Background Learner Convergence (sibling cached cycle finishes with 0 RPCs, missed cycle routes alone to remote RPC, Frame 2 hits 100% locally)", async () => {
  const header = makeHeader(26_676_501, "b2", "a1");
  const source = { number: header.number, hash: header.hash, generation: 1 };
  // Omit COLD_TICK_SLOT (0x0a) on POOL_D from initial local cache -> simulates cold cross-tick UniV3 SLOAD!
  const world = buildConcaveArbWorld({ includeColdTickSlot: false });
  const refServer = await startReferenceRpcServer(header, world);

  const coarseGrid = [
    20_000_000_000_000_000n,
    100_000_000_000_000_000n,
    400_000_000_000_000_000n,
  ];

  const runner = new StateStreamLocalR2Runner({
    mode: "off",
    r3aMode: "on",
    rpcUrl: refServer.rpcUrl,
    enableBackgroundLearner: true,
  });

  try {
    await runner.setBlock({
      header,
      feeRecipient: FEE_RECIPIENT,
      baseAccounts: world.baseAccounts,
      baseStorage: world.baseStorage,
      triggerPrewarm: false,
    });

    const sim = new EthSimulateV1Simulator(
      refServer.rpcUrl,
      EXECUTOR,
      OWNER,
      world.v4Code,
      true,
      undefined,
      {
        solverBatchProbe: true,
        v4DynamicOpcodes: true,
        localR2Runner: runner,
      },
    );

    const extraStateDiffOverrides = {
      [POOL_A.toLowerCase()]: {
        [SLOT_3]: ABI.encode(["uint256"], [world.poolACfg.feeBps]),
      },
    };

    // Frame 1: Cycle 0 (POOL_A -> POOL_B, warm) + Cycle 1 (POOL_C -> POOL_D, missing COLD_TICK_SLOT!)
    const [out0F1, out1F1] = await sim.simulateParametricCycles(
      [
        makeCycleReq(sim, POOL_A, POOL_B, coarseGrid),
        makeCycleReq(sim, POOL_C, POOL_D, coarseGrid),
      ],
      {
        source,
        header,
        captureAmountEvidence: true,
        extraStateDiffOverrides,
        blockFeeRecipient: FEE_RECIPIENT,
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      },
    );

    // Cycle 0 MUST finish locally; ONLY Cycle 1 (1 cycle, NOT 2!) routes to remote fallback!
    assert.equal(refServer.getSimCallCount(), 1, "only missed Cycle 1 should trigger remote fallback RPC");
    assert.deepEqual(
      refServer.observedParametricCycleCounts,
      [1],
      "remote RPC must contain ONLY the 1 missed cycle (sibling warm Cycle 0 already finished locally!)",
    );

    // Verify Cycle 1 NEVER guessed 0 for COLD_TICK_SLOT (if it had guessed 0, fee would be 25 bps instead of 40 bps!).
    const truePoolDWithCold = {
      ...world.poolDCfg,
      feeBps: world.poolDCfg.feeBps + world.poolDCfg.coldExtraFeeBps,
    };
    const fakeZeroGuessPoolD = { ...world.poolDCfg, feeBps: world.poolDCfg.feeBps };
    const expectedProfit1 = expectedCycleProfit(out1F1!.bestAmount, world.poolCCfg, truePoolDWithCold);
    const wrongZeroProfit1 = expectedCycleProfit(out1F1!.bestAmount, world.poolCCfg, fakeZeroGuessPoolD);
    assert.notEqual(expectedProfit1, wrongZeroProfit1);
    assert.equal(out1F1!.bestResult.grossProfit, expectedProfit1, "missed cycle must reflect true canonical cold tick slot, NEVER 0");
    assert.equal(
      out0F1!.bestResult.grossProfit,
      expectedCycleProfit(out0F1!.bestAmount, world.poolACfg, world.poolBCfg),
    );

    const st1 = runner.stats();
    assert.equal(st1.r3aLocalHitCycles, 1);
    assert.equal(st1.r3aLocalMissCycles, 1);
    assert.equal(st1.r3aLocalFallbackCycles, 1);
    assert.ok(st1.learnerEnqueued >= 1, "missed Cycle 1 must enqueue background learner");

    // Wait for background learner to finish fetching COLD_TICK_SLOT pinned to canonical parentHash!
    await runner.waitForLearner();
    const coldQuery = refServer.observedStorageQueries.find(
      (q) => q.address === POOL_D.toLowerCase() && q.slot === COLD_TICK_SLOT,
    );
    assert.ok(coldQuery, "background learner must fetch missing COLD_TICK_SLOT via eth_getStorageAt");
    assert.deepEqual(coldQuery.blockTag, { blockHash: header.hash, requireCanonical: true });

    // Frame 2 on the SAME block: BOTH Cycle 0 and Cycle 1 MUST hit 100% locally with 0 remote HTTP calls!
    refServer.resetCounts();
    const [out0F2, out1F2] = await sim.simulateParametricCycles(
      [
        makeCycleReq(sim, POOL_A, POOL_B, coarseGrid),
        makeCycleReq(sim, POOL_C, POOL_D, coarseGrid),
      ],
      {
        source,
        header,
        captureAmountEvidence: true,
        extraStateDiffOverrides,
        blockFeeRecipient: FEE_RECIPIENT,
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      },
    );

    assert.equal(refServer.getSimCallCount(), 0, "Frame 2 after learner convergence must issue ZERO remote HTTP calls");
    assert.equal(out0F2!.bestResult.grossProfit, out0F1!.bestResult.grossProfit);
    assert.equal(out1F2!.bestResult.grossProfit, out1F1!.bestResult.grossProfit, "Frame 2 local Cycle 1 must match Frame 1 remote exact wei profit");
    assert.equal(runner.stats().r3aLocalHitCycles, 3);
    assert.equal(runner.stats().r3aLocalMissCycles, 1);
  } finally {
    await runner.close();
    await refServer.close();
  }
});

test("4. Independent 'shadow' mode: never mutates remote results, verifies exact match (0 mismatch), detects injected 1-wei profit mismatch, and learns on miss", async () => {
  const header = makeHeader(26_676_502, "c3", "b2");
  const source = { number: header.number, hash: header.hash, generation: 1 };
  const world = buildConcaveArbWorld({ includeColdTickSlot: false });

  let skewRemoteWei = 0n;
  const refServer = await startReferenceRpcServer(header, world, {
    mutateParametricPostBalanceDelta: () => skewRemoteWei,
  });

  const logs: string[] = [];
  const shadowRunner = new StateStreamLocalR2Runner({
    mode: "off",
    r3aMode: "shadow",
    rpcUrl: refServer.rpcUrl,
    enableBackgroundLearner: true,
    onLog: (m) => logs.push(m),
  });

  const coarseGrid = [
    20_000_000_000_000_000n,
    100_000_000_000_000_000n,
    400_000_000_000_000_000n,
  ];

  try {
    await shadowRunner.setBlock({
      header,
      feeRecipient: FEE_RECIPIENT,
      baseAccounts: world.baseAccounts,
      baseStorage: world.baseStorage,
      triggerPrewarm: false,
    });

    const sim = new EthSimulateV1Simulator(
      refServer.rpcUrl,
      EXECUTOR,
      OWNER,
      world.v4Code,
      true,
      undefined,
      {
        solverBatchProbe: true,
        v4DynamicOpcodes: true,
        localR2Runner: shadowRunner,
      },
    );

    const extraStateDiffOverrides = {
      [POOL_A.toLowerCase()]: {
        [SLOT_3]: ABI.encode(["uint256"], [world.poolACfg.feeBps]),
      },
    };

    // Frame 1: Warm Cycle 0 (exact match) + Cold Cycle 1 (cache miss -> learner enqueued, NOT counted as mismatch!)
    const [r0F1, r1F1] = await sim.simulateParametricCycles(
      [
        makeCycleReq(sim, POOL_A, POOL_B, coarseGrid),
        makeCycleReq(sim, POOL_C, POOL_D, coarseGrid),
      ],
      {
        source,
        header,
        captureAmountEvidence: true,
        extraStateDiffOverrides,
        blockFeeRecipient: FEE_RECIPIENT,
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      },
    );
    await shadowRunner.waitForR3aShadow();
    await shadowRunner.waitForLearner();

    assert.equal(refServer.getSimCallCount(), 1, "shadow mode MUST always execute authoritative remote Alchemy");
    assert.deepEqual(refServer.observedParametricCycleCounts, [2], "shadow mode must NOT remove any cycle from remote batchQueue");
    assert.ok(r0F1!.bestResult.success && r1F1!.bestResult.success);

    const s1 = shadowRunner.stats().r3aShadow;
    assert.equal(s1.framesScheduled, 1);
    assert.equal(s1.framesCompared, 1);
    assert.equal(s1.hitCycles, 1);
    assert.equal(s1.missCycles, 1);
    assert.equal(s1.matchedTrials, 1);
    assert.equal(s1.mismatchedTrials, 0);
    assert.equal(s1.lastMismatch, undefined);

    // Frame 2: Learner has warmed Cycle 1 -> BOTH Cycle 0 and Cycle 1 hit & match with 0 mismatches!
    await sim.simulateParametricCycles(
      [
        makeCycleReq(sim, POOL_A, POOL_B, coarseGrid),
        makeCycleReq(sim, POOL_C, POOL_D, coarseGrid),
      ],
      {
        source,
        header,
        captureAmountEvidence: true,
        extraStateDiffOverrides,
        blockFeeRecipient: FEE_RECIPIENT,
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      },
    );
    await shadowRunner.waitForR3aShadow();

    const s2 = shadowRunner.stats().r3aShadow;
    assert.equal(s2.framesScheduled, 2);
    assert.equal(s2.framesCompared, 2);
    assert.equal(s2.hitCycles, 3);
    assert.equal(s2.missCycles, 1);
    assert.equal(s2.matchedTrials, 3);
    assert.equal(s2.mismatchedTrials, 0);

    // Frame 3: Inject a 1-wei profit divergence in remote response -> shadow MUST detect it while leaving remote return value untouched!
    skewRemoteWei = 1n;
    const [r0Skewed] = await sim.simulateParametricCycles(
      [makeCycleReq(sim, POOL_A, POOL_B, coarseGrid)],
      {
        source,
        header,
        captureAmountEvidence: true,
        extraStateDiffOverrides,
        blockFeeRecipient: FEE_RECIPIENT,
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      },
    );
    await shadowRunner.waitForR3aShadow();

    const trueProfit0 = expectedCycleProfit(r0Skewed!.bestAmount, world.poolACfg, world.poolBCfg);
    assert.equal(
      r0Skewed!.bestResult.grossProfit,
      trueProfit0 + 1n,
      "shadow mode MUST NEVER mutate authoritative remote outcomes",
    );
    const s3 = shadowRunner.stats().r3aShadow;
    assert.equal(s3.mismatchedTrials, 1);
    assert.ok(s3.lastMismatch, "lastMismatch must be populated on 1-wei discrepancy");
    assert.equal(s3.lastMismatch.parentHash, header.hash.toLowerCase());
    assert.equal(s3.lastMismatch.cycleId, "r3a-c0");
    assert.match(s3.lastMismatch.detail, /grossProfit/);
    assert.ok(
      logs.some((line) => line.includes("[searcher/r3a-shadow-mismatch]")),
      "shadow mismatch must log [searcher/r3a-shadow-mismatch]",
    );
  } finally {
    await shadowRunner.close();
    await refServer.close();
  }
});

test("5. prefixLen > 0 Mempool Victim Bypass AND isInProcess === false Fail-Closed Bypass even in 'on' mode", async () => {
  const header = makeHeader(26_676_503, "d4", "c3");
  const source = { number: header.number, hash: header.hash, generation: 1 };
  const world = buildConcaveArbWorld({ includeColdTickSlot: true });
  const refServer = await startReferenceRpcServer(header, world);

  const coarseGrid = [20_000_000_000_000_000n, 100_000_000_000_000_000n];
  const inprocRunner = new StateStreamLocalR2Runner({
    mode: "off",
    r3aMode: "on",
    enableBackgroundLearner: false,
  });
  const childProcessRunner = new StateStreamLocalR2Runner({
    mode: "off",
    r3aMode: "on",
    inProcess: false,
    ...(existsSync(REVM_RELEASE_BIN) ? { binaryPath: REVM_RELEASE_BIN } : {}),
    enableBackgroundLearner: false,
  });

  try {
    await inprocRunner.setBlock({
      header,
      feeRecipient: FEE_RECIPIENT,
      baseAccounts: world.baseAccounts,
      baseStorage: world.baseStorage,
      triggerPrewarm: false,
    });

    // 5a. prefixCalls.length > 0 MUST bypass local r3a and hit remote RPC even in "on" mode!
    const simWithInproc = new EthSimulateV1Simulator(
      refServer.rpcUrl,
      EXECUTOR,
      OWNER,
      world.v4Code,
      true,
      undefined,
      {
        solverBatchProbe: true,
        v4DynamicOpcodes: true,
        localR2Runner: inprocRunner,
      },
    );
    const [prefixOut] = await simWithInproc.simulateParametricCycles(
      [makeCycleReq(simWithInproc, POOL_A, POOL_B, coarseGrid)],
      {
        source,
        header,
        prefixCalls: [
          {
            from: OWNER,
            to: WETH,
            data: `0x70a08231${EXECUTOR.slice(2).padStart(64, "0")}`,
            gas: "0x30000",
          },
        ],
        blockFeeRecipient: FEE_RECIPIENT,
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      },
    );
    assert.ok(prefixOut?.bestResult.success);
    assert.equal(refServer.getSimCallCount(), 1, "prefixCalls.length > 0 MUST call remote RPC");
    assert.equal(inprocRunner.stats().r3aLocalHitCycles, 0, "prefixCalls.length > 0 MUST NOT run local r3a");
    assert.equal(inprocRunner.stats().r3aLocalMissCycles, 0);

    // 5b. isInProcess === false MUST fail closed to remote RPC even when prefixLen === 0 and r3aMode === "on"!
    assert.equal(childProcessRunner.isInProcess, false);
    const directRes = await childProcessRunner.runR3aLocalBatch({
      header,
      targetEnv: {
        number: header.number + 1,
        timestamp: header.timestamp + 12,
        gasLimit: Number(header.gasLimit),
        baseFeePerGas: Number(header.baseFeePerGas),
        feeRecipient: FEE_RECIPIENT,
        excessBlobGas: 0,
      },
      cycles: [],
    });
    assert.equal(directRes.kind, "fallback");
    assert.equal(directRes.reason, "inproc-unavailable");

    refServer.resetCounts();
    const simWithChild = new EthSimulateV1Simulator(
      refServer.rpcUrl,
      EXECUTOR,
      OWNER,
      world.v4Code,
      true,
      undefined,
      {
        solverBatchProbe: true,
        v4DynamicOpcodes: true,
        localR2Runner: childProcessRunner,
      },
    );
    const [childOut] = await simWithChild.simulateParametricCycles(
      [makeCycleReq(simWithChild, POOL_A, POOL_B, coarseGrid)],
      {
        source,
        header,
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      },
    );
    assert.ok(childOut?.bestResult.success);
    assert.equal(refServer.getSimCallCount(), 1, "isInProcess === false MUST fail closed to remote RPC");
    assert.equal(childProcessRunner.stats().r3aLocalHitCycles, 0);
  } finally {
    await inprocRunner.close();
    await childProcessRunner.close();
    await refServer.close();
  }
});

test("6. Closure-Guided Block-Start Prewarm Wiring: BackrunOverlayGraph.getClosureCorePools(80) + fundingSession flashpools feed prewarmBaseBlock with P0 priority yield and clean reorg abort", async () => {
  const CORE_POOL_1 = "0x000000000000000000000000000000000000d001";
  const CORE_POOL_2 = "0x000000000000000000000000000000000000d002";
  const FLASH_VAULT = "0x000000000000000000000000000000000000f0aa";
  const EXTRA_FLASH_TOKEN = ADDR.USDC.toLowerCase();

  // Build BackrunOverlayGraph with mock native closure returning core pools [0, 1].
  const mkEdge = (id: string, pool: string, tokenIn: string, tokenOut: string): TokenEdge =>
    ({
      adapterId: "uniswap-v3",
      target: pool.toLowerCase(),
      instanceKey: `v3:${pool.toLowerCase()}`,
      tokenIn: tokenIn.toLowerCase(),
      tokenOut: tokenOut.toLowerCase(),
      canonicalEdgeId: id,
      slotKind: "swap",
      ...deriveEdgeTaxonomy("swap"),
    }) as unknown as TokenEdge;

  const edges: TokenEdge[] = [
    mkEdge("e1", CORE_POOL_1, WETH.toLowerCase(), TOKEN_MID),
    mkEdge("e2", CORE_POOL_1, TOKEN_MID, WETH.toLowerCase()),
    mkEdge("e3", CORE_POOL_2, WETH.toLowerCase(), EXTRA_FLASH_TOKEN),
    mkEdge("e4", CORE_POOL_2, EXTRA_FLASH_TOKEN, WETH.toLowerCase()),
  ];

  const stubSession: NativeJointGraphSession = {
    resetAndEnumerate: () => ({ candidateCount: 0, totalSeen: 0, truncated: false, timedOut: false }),
    updateAndEnumerate: () => ({ candidateCount: 0, totalSeen: 0, truncated: false, timedOut: false }),
    enumerateWithOverlay: () => ({ candidateCount: 0, totalSeen: 0, truncated: false, timedOut: false }),
    buildFrozenClosure: () => ({
      hubCount: 3,
      bucketCount: 6,
      totalPaths: 4,
      corePoolCount: 2,
      buildMs: 0.1,
    }),
    getClosureCorePools: (limit = 80) => Uint32Array.from([0, 1].slice(0, limit)),
  };

  const graph = new BackrunOverlayGraph({ sessionFactory: () => stubSession });
  const rows = new Map(
    edges.map((e) => {
      const edgeId = (e as unknown as { canonicalEdgeId: string }).canonicalEdgeId;
      return [
        edgeId,
        {
          edgeId,
          status: "quoted" as const,
          effectiveMid: 1,
          amountIn: 10n ** 18n,
          amountOut: 10n ** 18n,
          instanceKey: (e as unknown as { instanceKey: string }).instanceKey,
          tokenIn: e.tokenIn,
          tokenOut: e.tokenOut,
        },
      ];
    }),
  );
  graph.applyPricing({
    sourceBlock: 26_676_504,
    sourceBlockHash: "0x" + "e5".repeat(32),
    generation: 1,
    graph: { edges },
    effectiveMids: {
      complete: true,
      reference: "default",
      referenceWethInput: 1n,
      wallMs: 0,
      source: { number: 26_676_504, hash: "0x" + "e5".repeat(32), generation: 1 },
      rows,
    },
  } as never);

  const corePools = graph.getClosureCorePools(80);
  assert.deepEqual(corePools, [CORE_POOL_1, CORE_POOL_2]);

  const fakeFundingSession = {
    fundingChoices: (asset: string) =>
      asset.toLowerCase() === WETH.toLowerCase()
        ? [
            {
              actionAdapterId: "morpho-flash",
              fundingId: `1:${MORPHO.toLowerCase()}:${WETH.toLowerCase()}`,
              liquidityResourceKey: `1:${FLASH_VAULT}:${WETH.toLowerCase()}`,
            },
          ]
        : [],
  } as unknown as Pick<StrictProductionRuntimeSession, "fundingChoices">;

  const collected = collectClosurePrewarmAddresses({
    graph,
    fundingAssets: [WETH.toLowerCase(), EXTRA_FLASH_TOKEN],
    fundingSession: fakeFundingSession,
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    maxCorePools: 80,
  });

  assert.ok(collected.includes(EXECUTOR.toLowerCase()));
  assert.ok(collected.includes(OWNER.toLowerCase()));
  assert.ok(collected.includes(WETH.toLowerCase()));
  assert.ok(collected.includes(CORE_POOL_1));
  assert.ok(collected.includes(CORE_POOL_2));
  assert.ok(collected.includes(MORPHO.toLowerCase()));
  assert.ok(collected.includes(FLASH_VAULT));
  assert.ok(collected.includes(EXTRA_FLASH_TOKEN));

  // Verify prewarmBaseBlock batch-fetches all closure addresses + previously learned slots,
  // yields politely while P0 is active, and aborts cleanly on head advance / reorg!
  const fetchedAddresses = new Set<string>();
  const fetchedSlots = new Set<string>();
  let block2Signal: AbortSignal | undefined;

  const h1 = makeHeader(26_676_504, "e5", "d4");
  const h2 = makeHeader(26_676_505, "e6", "e5", h1.timestamp + 12);
  const h3 = makeHeader(26_676_506, "e7", "e6", h2.timestamp + 12);

  const runner = new StateStreamLocalR2Runner({
    mode: "off",
    r3aMode: "on",
    enableBackgroundLearner: false,
    prewarmRpcBatch: async (calls, signal) => {
      const blockTag = calls[0]?.params[1] as { blockHash?: string } | undefined;
      if (blockTag?.blockHash === h2.hash) {
        block2Signal = signal;
        await new Promise<void>((res, rej) => {
          signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
          setTimeout(res, 2_000);
        });
      }
      return calls.map((c) => {
        const addr = String(c.params[0]).toLowerCase();
        if (c.method === "eth_getBalance") {
          fetchedAddresses.add(addr);
          return "0x100";
        }
        if (c.method === "eth_getTransactionCount") return "0x1";
        if (c.method === "eth_getCode") return "0x600160005260206000f3";
        if (c.method === "eth_getStorageAt") {
          fetchedSlots.add(`${addr}:${String(c.params[1]).toLowerCase()}`);
          return "0x" + "0".repeat(63) + "7";
        }
        return "0x0";
      });
    },
  });

  try {
    // Seed a previously learned slot on CORE_POOL_1 from Block N-1
    runner.addHotSlot(CORE_POOL_1, SLOT_1);

    // Hold P0 lease briefly to verify prewarmBaseBlock yields to P0 without blocking P0!
    const releaseP0 = runner.enterPriorityWork("p0");
    setTimeout(() => releaseP0(), 25);

    const prewarmRes = await runner.prewarmBaseBlock({
      header: h1,
      feeRecipient: FEE_RECIPIENT,
      coreClosureAddresses: collected,
    });
    assert.equal(prewarmRes.ok, true);
    assert.ok(prewarmRes.addedAccounts >= 5);
    assert.ok(runner.stats().prewarmDeferredByPriority >= 1, "P2 prewarmBaseBlock must yield while P0 is active");
    assert.ok(fetchedAddresses.has(CORE_POOL_1), "CORE_POOL_1 must be prewarmed");
    assert.ok(fetchedAddresses.has(CORE_POOL_2), "CORE_POOL_2 must be prewarmed");
    assert.ok(fetchedAddresses.has(MORPHO.toLowerCase()), "Morpho flashpool must be prewarmed");
    assert.ok(fetchedAddresses.has(FLASH_VAULT), "fundingSession vault must be prewarmed");
    assert.ok(fetchedSlots.has(`${CORE_POOL_1}:${SLOT_1}`), "previously learned slot on core pool must be batch-prewarmed");

    // Calling prewarmBaseBlock a second time for the exact same head with same addresses does 0 redundant RPCs!
    const runsBefore = runner.stats().prewarmRuns;
    await runner.prewarmBaseBlock({
      header: h1,
      feeRecipient: FEE_RECIPIENT,
      coreClosureAddresses: collected,
    });
    assert.equal(runner.stats().prewarmRuns, runsBefore, "idempotent prewarmBaseBlock on same head must skip already-warmed keys");

    // Start slow prewarm on h2, then advance to h3 -> h2 prewarm MUST abort cleanly!
    const h2Prewarm = runner.prewarmBaseBlock({
      header: h2,
      feeRecipient: FEE_RECIPIENT,
      coreClosureAddresses: collected,
    });
    await new Promise((r) => setTimeout(r, 20));
    await runner.prewarmBaseBlock({
      header: h3,
      feeRecipient: FEE_RECIPIENT,
      coreClosureAddresses: collected,
    });
    await h2Prewarm;
    assert.equal(block2Signal?.aborted, true, "stale head prewarmBaseBlock must abort cleanly on new head/reorg");
  } finally {
    await runner.close();
  }
});

test("7. B-P0-2: Stale-block r3a=shadow & lagging r2/r3a frames NEVER trigger fake reorg or wipe live Block N+1 caches", async () => {
  const hN = makeHeader(26_676_600, "a0", "90");
  const hN1 = makeHeader(26_676_601, "b1", "a0");
  const world = buildConcaveArbWorld({ includeColdTickSlot: true });

  const runner = new StateStreamLocalR2Runner({
    mode: "on",
    r3aMode: "shadow",
    enableBackgroundLearner: false,
  });

  try {
    // Sync runner cleanly to Block N, then advance canonically to Block N+1.
    await runner.setBlock({
      header: hN,
      feeRecipient: FEE_RECIPIENT,
      baseAccounts: world.baseAccounts,
      baseStorage: world.baseStorage,
      triggerPrewarm: false,
    });
    const setN1 = await runner.setBlock({
      header: hN1,
      feeRecipient: FEE_RECIPIENT,
      baseAccounts: world.baseAccounts,
      baseStorage: world.baseStorage,
      triggerPrewarm: false,
    });
    assert.equal(setN1.ok, true);
    assert.equal(setN1.isReorg, false);
    assert.equal(runner.stats().reorgResets, 0);

    const targetEnvN = {
      number: hN.number + 1,
      timestamp: hN.timestamp + 12,
      gasLimit: Number(hN.gasLimit),
      baseFeePerGas: Number(hN.baseFeePerGas ?? 1n),
      feeRecipient: FEE_RECIPIENT,
      excessBlobGas: 0,
    };
    const targetEnvN1 = {
      number: hN1.number + 1,
      timestamp: hN1.timestamp + 12,
      gasLimit: Number(hN1.gasLimit),
      baseFeePerGas: Number(hN1.baseFeePerGas ?? 1n),
      feeRecipient: FEE_RECIPIENT,
      excessBlobGas: 0,
    };

    // (1) Detached Block N `scheduleR3aShadowDiff` fires AFTER head moved to N+1 -> MUST drop without calling setBlock!
    runner.scheduleR3aShadowDiff({
      header: hN,
      targetEnv: targetEnvN,
      cycles: [
        {
          id: "stale-shadow-cycle",
          profitToken: WETH,
          executor: EXECUTOR,
          owner: OWNER,
          calls: [{ amountHex: "0x1000", data: "0x" }],
        },
      ],
      expected: [{ cycleId: "stale-shadow-cycle", amountHex: "0x1000", success: true, grossProfit: 1n }],
    });
    await runner.waitForR3aShadow();
    assert.equal(runner.stats().r3aShadow.framesScheduled, 0, "stale-block shadow diff must drop immediately");
    assert.equal(runner.stats().reorgResets, 0, "stale shadow diff must NEVER trigger fake reorg");

    // (2) Lagging Block N `runEnvelopes` AND `runR3aLocalBatch` MUST return stale-parent fallback WITHOUT calling setBlock!
    const staleR2 = await runner.runEnvelopes({
      header: hN,
      targetEnv: targetEnvN,
      requiredCodeBundleIds: [],
      envelopes: [
        {
          id: "stale-env",
          stateOverrides: [],
          calls: [{ from: OWNER, to: WETH, data: `0x70a08231${EXECUTOR.slice(2).padStart(64, "0")}`, gasLimit: 100_000 }],
        },
      ],
    });
    assert.equal(staleR2.kind, "fallback");
    assert.equal(staleR2.staleParent, true);

    const staleR3a = await runner.runR3aLocalBatch({
      header: hN,
      targetEnv: targetEnvN,
      cycles: [
        {
          id: "stale-r3a-cycle",
          profitToken: WETH,
          executor: EXECUTOR,
          owner: OWNER,
          calls: [{ amountHex: "0x1000", data: "0x" }],
        },
      ],
    });
    assert.equal(staleR3a.kind, "fallback");
    assert.equal(staleR3a.staleParent, true);
    assert.equal(runner.stats().reorgResets, 0, "lagging Block N frames must NEVER trigger fake reorg");

    // (3) Live Block N+1 `runEnvelopes` STILL hits the warm Block N+1 in-process cache directly!
    const liveN1 = await runner.runEnvelopes({
      header: hN1,
      targetEnv: targetEnvN1,
      requiredCodeBundleIds: [],
      envelopes: [
        {
          id: "live-n1-env",
          stateOverrides: [],
          calls: [{ from: OWNER, to: WETH, data: `0x70a08231${EXECUTOR.slice(2).padStart(64, "0")}`, gasLimit: 100_000 }],
        },
      ],
    });
    assert.equal(liveN1.kind, "executed", "live Block N+1 local R2 cache must remain intact after stale Block N arrivals");
    assert.equal(liveN1.outcomes[0]?.ok, true);
    assert.equal(runner.stats().reorgResets, 0);
  } finally {
    await runner.close();
  }
});

test("11. Reth loopback unlock (threads/mempool concurrency) & SEARCHER_BUILDER_REGION=eu routing without breaking titan-eu isolation", async () => {
  // Remote RPC keeps strict cloud caps (3 threads, 6 mempool concurrency).
  const remoteRunner = new StateStreamLocalR2Runner({
    mode: "on",
    r3aMode: "on",
    rpcUrl: "https://eth-mainnet.g.alchemy.com/v2/example",
    maxThreads: 6,
    enableBackgroundLearner: false,
  });
  const loopbackRunner = new StateStreamLocalR2Runner({
    mode: "on",
    r3aMode: "on",
    rpcUrl: "http://127.0.0.1:8545",
    maxThreads: 6,
    enableBackgroundLearner: false,
  });
  try {
    assert.equal(remoteRunner.isLoopbackRpc, false);
    assert.equal(remoteRunner.maxThreads, 3);
    assert.equal(loopbackRunner.isLoopbackRpc, true);
    assert.equal(loopbackRunner.maxThreads, 6);
  } finally {
    await remoteRunner.close();
    await loopbackRunner.close();
  }

  const remoteMempool = parsePublicMempoolTriggerEnv({
    env: {},
    rpcUrl: "https://eth-mainnet.g.alchemy.com/v2/example",
  });
  const localMempool = parsePublicMempoolTriggerEnv({
    env: {},
    rpcUrl: "http://127.0.0.1:8545",
  });
  assert.equal(remoteMempool.concurrency, 6);
  assert.equal(localMempool.concurrency, 16);

  assert.equal(parseBuilderRegion(undefined), "us");
  assert.equal(parseBuilderRegion("EU"), "eu");
  assert.throws(() => parseBuilderRegion("ap"), /invalid SEARCHER_BUILDER_REGION/);

  const euPublic = resolveConfiguredBuilderEndpoints(undefined, undefined, { SEARCHER_BUILDER_REGION: "eu" });
  const euTitan = euPublic.find((b) => b.name === "titan");
  assert.ok(euTitan);
  assert.equal(euTitan.url, "https://eu.rpc.titanbuilder.xyz");
  assert.equal(euTitan.endpointId, "titan-eu");
  const euUltrasound = euPublic.find((b) => b.name === "ultrasound");
  assert.ok(euUltrasound);
  assert.equal(euUltrasound.url, "https://builder-rpc-eu.ultrasound.money");

  const euStream = parseBuilderStateStreamTriggerEnv({ env: { SEARCHER_BUILDER_REGION: "eu" } });
  const bomboraStream = euStream.streams.find((s) => s.streamName === "bombora")!;
  const titanEuStream = euStream.streams.find((s) => s.streamName === "titan-eu")!;
  assert.equal(bomboraStream.builders.find((b) => b.name === "titan")?.url, "https://eu.rpc.titanbuilder.xyz");
  assert.equal(bomboraStream.builders.some((b) => b.name === "titan-eu"), false);
  assert.deepEqual(titanEuStream.builders.map((b) => [b.name, b.url]), [["titan-eu", "https://eu.rpc.titanbuilder.xyz"]]);

  // Regional EU Bombora builders pass BuilderBundleExecutor validation cleanly.
  const execBomboraEu = new BuilderBundleExecutor({
    dryRun: true,
    bundleMode: "state-stream-atomic",
    builders: resolveStreamBuilderEndpoints(undefined, false, { SEARCHER_BUILDER_REGION: "eu" }),
  });
  assert.equal(execBomboraEu.builders.find((b) => b.name === "titan")?.url, "https://eu.rpc.titanbuilder.xyz");
});
