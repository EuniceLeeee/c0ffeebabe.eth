import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { concatBytes, encodeCall, uint256ToBytes } from "../../encoder.js";
import {
  BOTVM_DYNAMIC_WETH_SWEEP_OPCODE,
  BOTVM_PROFIT_DELTA_GUARD_OPCODE,
  BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX,
  BOTVM_V3_FAST_OPCODES_MAGIC_HEX,
  BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX,
  BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX,
  buildDynamicWethSweepCalldata,
  buildOptimalWethSweepCalldata,
  canUseDynamicV5WethSweep,
  decodeBotVmExecuteScript,
  DYNAMIC_WETH_SWEEP_GAS_OVERHEAD,
  FAST_WETH_SWEEP_GAS_OVERHEAD,
  MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI,
  MAX_DYNAMIC_WETH_SWEEP_GAS_U32,
  MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI,
  supportsBotVmV5DynamicSweep,
  WETH_PROFIT_GUARD_GAS_OVERHEAD,
} from "../../shared/coinbase-bribe.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { buildExecuteCalldata, buildRawExecuteCalldata } from "../../shared/executor/botvm-executor.js";
import {
  encodeWethPayment,
  paymentSigningParams,
  planExecutionPayment,
  resolveDynamicExpectedInnerGas,
  selectOptimalWethBribeMode,
} from "../../shared/submission-fees.js";
import { buildSignedBackrunTx } from "../../submitter.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { resolveBlockScanSolverSearchConfig } from "../blockscan-solver-search-config.js";
import { backrunTargets, signBackrunTarget } from "../execution/backrun-targets.js";
import { createExecutionCore } from "../execution/execution-core.js";
import { settleVerifiedExecution } from "../execution/execution-settlement.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import { PRODUCTION_STARTUP_PIPELINE_SETTINGS } from "../production-startup-package.mjs";
import { resolveBlockScanAtomicPolicy } from "../runtime/live-blockscan-runtime.js";
import {
  EthSimulateV1Simulator,
  getPreRefundInnerGasUsed,
} from "../simulator/eth-simulate-v1.js";
import type { ResolvedPlan } from "../solver/solver.js";
import { executionBoundaryViolations } from "./execution-boundary.js";

const SOLVER_BATCH_MAGIC = 0xba7c1001n;

function encodeSolverBatchReturnForTest(
  items: ReadonlyArray<{
    readonly status: number;
    readonly preBalance: bigint;
    readonly postBalance: bigint;
    readonly gasUsed: bigint;
  }>,
): string {
  const parts: Uint8Array[] = [uint256ToBytes(BigInt(items.length))];
  for (const item of items) {
    parts.push(
      uint256ToBytes(192n),
      uint256ToBytes(SOLVER_BATCH_MAGIC),
      uint256ToBytes(BigInt(item.status)),
      uint256ToBytes(item.gasUsed),
      uint256ToBytes(item.preBalance),
      uint256ToBytes(item.postBalance),
      uint256ToBytes(0n),
    );
  }
  return ethers.hexlify(concatBytes(...parts));
}

const SAMPLE_INNER_CALL = encodeCall(ADDR.WETH, ethers.getBytes("0x70a08231" + "00".repeat(32)));
const SAMPLE_ABI_CALLDATA = buildExecuteCalldata(SAMPLE_INNER_CALL);
const SAMPLE_RAW_CALLDATA = buildRawExecuteCalldata(SAMPLE_INNER_CALL);
const EXECUTE_RAW_SELECTOR = ethers.id("executeRaw()").slice(0, 10).toLowerCase();
const EXECUTE_ABI_SELECTOR = "0x09c5eabe";

const BOTVM_V4_MOCK_CODE =
  "0x6000" +
  BOTVM_V2_NATIVE_SWEEP_MAGIC_HEX +
  BOTVM_V3_FAST_OPCODES_MAGIC_HEX +
  BOTVM_V4_DYNAMIC_OPCODES_MAGIC_HEX;
const BOTVM_V5_MOCK_CODE = BOTVM_V4_MOCK_CODE + BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX;

const EXECUTOR = "0x00000000000000000000000000000000b07c0de5";
const WALLET = new ethers.Wallet("0x" + "11".repeat(32));

function compute99PctBribe(distributable: bigint, minNet = 1n): bigint {
  if (distributable <= minNet) return 0n;
  const maxAllowed = distributable - minNet;
  const target = (distributable * 9900n) / 10_000n;
  return target < maxAllowed ? target : maxAllowed;
}

function readBigEndian(bytes: Uint8Array, start: number, len: number): bigint {
  let out = 0n;
  for (let i = 0; i < len; i++) {
    out = (out << 8n) | BigInt(bytes[start + i]!);
  }
  return out;
}

function wrapWith0x15(tokenAddress: string, minProfit: bigint, inner: Uint8Array): Uint8Array {
  return concatBytes(
    Uint8Array.of(BOTVM_PROFIT_DELTA_GUARD_OPCODE),
    ethers.getBytes(tokenAddress),
    uint256ToBytes(minProfit).slice(20),
    inner,
  );
}

test("0x17 wire spec: magic detection, exact 31-byte header layout, 0x15 stripping, executeRaw() support, and bounds", () => {
  assert.equal(BOTVM_DYNAMIC_WETH_SWEEP_OPCODE, 0x17);
  assert.equal(BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX, "424f54564d563517");
  assert.equal(Buffer.from(BOTVM_V5_DYNAMIC_SWEEP_MAGIC_HEX, "hex").toString("binary"), "BOTVMV5\x17");
  assert.equal(DYNAMIC_WETH_SWEEP_GAS_OVERHEAD, 18_500n);

  assert.equal(supportsBotVmV5DynamicSweep(undefined), false);
  assert.equal(supportsBotVmV5DynamicSweep("0x"), false);
  assert.equal(supportsBotVmV5DynamicSweep(BOTVM_V4_MOCK_CODE), false);
  assert.equal(supportsBotVmV5DynamicSweep(BOTVM_V5_MOCK_CODE), true);
  assert.equal(supportsBotVmV5DynamicSweep(BOTVM_V5_MOCK_CODE.toUpperCase()), true);

  const gasBudgetFloorWei = 123_456_789_012_345n;
  const baseBilledGas = 218_500n;
  const expectedInnerGas = 231_420n;
  const minNetProfitWei = 1_000_000_000_000n;
  const shareBps = 9900n;

  // 1) Raw entry preserves executeRaw() selector and encodes exact 31-byte header
  const rawEncoded = buildDynamicWethSweepCalldata({
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    gasBudgetFloorWei,
    baseBilledGas,
    expectedInnerGas,
    minNetProfitWei,
    shareBps,
    grossProfitWeth: 500_000_000_000_000n,
    bribeWei: 372_000_000_000_000n,
  });
  assert.equal(rawEncoded.mode, "v5-dynamic-0x17");
  assert.equal(rawEncoded.ownerPayoutWei, 128_000_000_000_000n);
  assert.equal(rawEncoded.calldataHex.slice(0, 10).toLowerCase(), EXECUTE_RAW_SELECTOR);
  assert.equal(rawEncoded.script.length, 31 + SAMPLE_INNER_CALL.length);
  assert.equal(rawEncoded.script[0], 0x17);
  assert.equal(readBigEndian(rawEncoded.script, 1, 12), gasBudgetFloorWei);
  assert.equal(readBigEndian(rawEncoded.script, 13, 4), baseBilledGas);
  assert.equal(readBigEndian(rawEncoded.script, 17, 4), expectedInnerGas);
  assert.equal(readBigEndian(rawEncoded.script, 21, 8), minNetProfitWei);
  assert.equal(readBigEndian(rawEncoded.script, 29, 2), shareBps);
  assert.deepEqual(rawEncoded.script.subarray(31), SAMPLE_INNER_CALL);
  assert.deepEqual(decodeBotVmExecuteScript(rawEncoded.calldataHex), rawEncoded.script);

  // 2) ABI entry preserves execute(bytes) selector
  const abiEncoded = buildDynamicWethSweepCalldata({
    executeCalldataHex: SAMPLE_ABI_CALLDATA,
    gasBudgetFloorWei,
    baseBilledGas,
    expectedInnerGas,
    minNetProfitWei,
    shareBps,
  });
  assert.equal(abiEncoded.calldataHex.slice(0, 10).toLowerCase(), EXECUTE_ABI_SELECTOR);
  assert.deepEqual(decodeBotVmExecuteScript(abiEncoded.calldataHex), rawEncoded.script);

  // 3) P0-2: Strips top-level WETH 0x15 profit delta guard before wrapping 0x17
  const weth0x15Calldata = buildRawExecuteCalldata(wrapWith0x15(ADDR.WETH, 5_000n, SAMPLE_INNER_CALL));
  const stripped = buildDynamicWethSweepCalldata({
    executeCalldataHex: weth0x15Calldata,
    gasBudgetFloorWei,
    baseBilledGas,
    expectedInnerGas,
    minNetProfitWei,
    shareBps,
  });
  assert.deepEqual(stripped.script.subarray(31), SAMPLE_INNER_CALL);
  assert.equal(stripped.script.length, 31 + SAMPLE_INNER_CALL.length);

  // Non-WETH 0x15 guard must NOT be stripped
  const usdc0x15Script = wrapWith0x15(ADDR.USDC, 5_000n, SAMPLE_INNER_CALL);
  const keptNonWeth = buildDynamicWethSweepCalldata({
    executeCalldataHex: buildRawExecuteCalldata(usdc0x15Script),
    gasBudgetFloorWei,
    baseBilledGas,
    expectedInnerGas,
    minNetProfitWei,
    shareBps,
  });
  assert.deepEqual(keptNonWeth.script.subarray(31), usdc0x15Script);

  // 4) Strict integer bounds validation
  const validParams = {
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    gasBudgetFloorWei,
    baseBilledGas,
    expectedInnerGas,
    minNetProfitWei,
    shareBps,
  };
  assert.throws(() => buildDynamicWethSweepCalldata({ ...validParams, gasBudgetFloorWei: -1n }));
  assert.throws(() =>
    buildDynamicWethSweepCalldata({ ...validParams, gasBudgetFloorWei: MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI + 1n }),
  );
  assert.throws(() => buildDynamicWethSweepCalldata({ ...validParams, baseBilledGas: 0n }));
  assert.throws(() =>
    buildDynamicWethSweepCalldata({ ...validParams, baseBilledGas: MAX_DYNAMIC_WETH_SWEEP_GAS_U32 + 1n }),
  );
  assert.throws(() => buildDynamicWethSweepCalldata({ ...validParams, expectedInnerGas: -1n }));
  assert.throws(() =>
    buildDynamicWethSweepCalldata({ ...validParams, expectedInnerGas: MAX_DYNAMIC_WETH_SWEEP_GAS_U32 + 1n }),
  );
  assert.throws(() => buildDynamicWethSweepCalldata({ ...validParams, minNetProfitWei: 0n }));
  assert.throws(() =>
    buildDynamicWethSweepCalldata({ ...validParams, minNetProfitWei: MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI + 1n }),
  );
  assert.throws(() => buildDynamicWethSweepCalldata({ ...validParams, shareBps: 0n }));
  assert.throws(() => buildDynamicWethSweepCalldata({ ...validParams, shareBps: 10_001n }));

  // 5) buildOptimalWethSweepCalldata fallback chain: 0x17 -> 0x12 -> 0x10 -> legacy-tipper
  const dynamicParams = { gasBudgetFloorWei, baseBilledGas, expectedInnerGas, minNetProfitWei, shareBps };
  assert.equal(canUseDynamicV5WethSweep(true, dynamicParams), true);
  assert.equal(
    canUseDynamicV5WethSweep(true, { ...dynamicParams, minNetProfitWei: MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI + 1n }),
    false,
  );
  const opt17 = buildOptimalWethSweepCalldata({
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    botvmAddress: EXECUTOR,
    ownerAddress: WALLET.address,
    grossProfitWeth: 500_000_000_000_000n,
    bribeWei: 372_000_000_000_000n,
    preWethBalance: 1_000_000_000_000_000n,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    dynamicShareSweepSupported: true,
    dynamicShareParams: dynamicParams,
  });
  assert.equal(opt17.mode, "v5-dynamic-0x17");
  assert.equal(opt17.script[0], 0x17);

  const optFallback12 = buildOptimalWethSweepCalldata({
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    botvmAddress: EXECUTOR,
    ownerAddress: WALLET.address,
    grossProfitWeth: 500_000_000_000_000n,
    bribeWei: 372_000_000_000_000n,
    preWethBalance: 1_000_000_000_000_000n,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    dynamicShareSweepSupported: true,
    dynamicShareParams: { ...dynamicParams, minNetProfitWei: MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI + 1n },
  });
  assert.equal(optFallback12.mode, "v3-fast-0x12");
  assert.equal(optFallback12.script[0], 0x12);

  const optFallback10 = buildOptimalWethSweepCalldata({
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    botvmAddress: EXECUTOR,
    ownerAddress: WALLET.address,
    grossProfitWeth: 500_000_000_000_000n,
    bribeWei: 372_000_000_000_000n,
    nativeSweepSupported: true,
    fastV3SweepSupported: false,
    dynamicShareSweepSupported: false,
  });
  assert.equal(optFallback10.mode, "v2-native-0x10");
  assert.equal(optFallback10.script[0], 0x10);
});

test("P0-1: resolveDynamicExpectedInnerGas propagates preRefundInnerGasUsed or uses ceil(rawSwapGasUsed / 0.8)", () => {
  // Exact pre-refund inner gas from batch probe is passed through verbatim
  assert.equal(resolveDynamicExpectedInnerGas(180_000n, 212_345n), 212_345n);
  // Clamped to uint32 max if extraordinarily huge
  assert.equal(
    resolveDynamicExpectedInnerGas(180_000n, MAX_DYNAMIC_WETH_SWEEP_GAS_U32 + 999n),
    MAX_DYNAMIC_WETH_SWEEP_GAS_U32,
  );
  // When absent or 0n, conservatively inverts EIP-3529 20% refund cap: ceil(gas * 5 / 4)
  assert.equal(resolveDynamicExpectedInnerGas(100_000n, undefined), 125_000n);
  assert.equal(resolveDynamicExpectedInnerGas(100_001n, undefined), 125_002n);
  assert.equal(resolveDynamicExpectedInnerGas(182_066n, undefined), 227_583n);
  assert.equal(resolveDynamicExpectedInnerGas(180_000n, 0n), 225_000n);
  assert.equal(resolveDynamicExpectedInnerGas(0n, undefined), 0n);

  // Wired through selectOptimalWethBribeMode:
  const baseFee = 200_000_000n;
  const rawSwapGas = 180_000n;
  const withPreRefund = selectOptimalWethBribeMode({
    rawSwapGasUsed: rawSwapGas,
    nextBaseFee: baseFee,
    grossProfitWeth: 500_000_000_000_000n,
    minNetProfitWei: 1_000_000_000_000n,
    walletBalance: 50_000_000_000_000_000n,
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    dynamicShareSweepSupported: true,
    preferDynamicShareSweep: true,
    preRefundInnerGasUsed: 204_500n,
    shareBps: 9900n,
    computeBribeWei: (d) => compute99PctBribe(d, 1_000_000_000_000n),
  });
  assert.ok(withPreRefund?.dynamicShareSweep);
  assert.equal(withPreRefund.dynamicShareSweep.expectedInnerGas, 204_500n);
  assert.equal(withPreRefund.dynamicShareSweep.baseBilledGas, rawSwapGas + DYNAMIC_WETH_SWEEP_GAS_OVERHEAD);
  assert.equal(
    withPreRefund.dynamicShareSweep.gasBudgetFloorWei,
    (rawSwapGas + DYNAMIC_WETH_SWEEP_GAS_OVERHEAD) * baseFee,
  );

  // Without preRefundInnerGasUsed: NEVER feeds post-refund 180_000n directly!
  const withoutPreRefund = selectOptimalWethBribeMode({
    rawSwapGasUsed: rawSwapGas,
    nextBaseFee: baseFee,
    grossProfitWeth: 500_000_000_000_000n,
    minNetProfitWei: 1_000_000_000_000n,
    walletBalance: 50_000_000_000_000_000n,
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    dynamicShareSweepSupported: true,
    preferDynamicShareSweep: true,
    shareBps: 9900n,
    computeBribeWei: (d) => compute99PctBribe(d, 1_000_000_000_000n),
  });
  assert.ok(withoutPreRefund?.dynamicShareSweep);
  assert.equal(withoutPreRefund.dynamicShareSweep.expectedInnerGas, 225_000n);
  assert.notEqual(withoutPreRefund.dynamicShareSweep.expectedInnerGas, rawSwapGas);
});

test("P0-2: v5DynamicSweep prefers 0x17 over 0x08 even with rich wallet, falls back to 0x08 when trade is too thin for 0x17", () => {
  const rawSwapGas = 182_066n;
  const baseFee = 168_254_340n;
  const grossWeth = 138_977_657_633_002n;
  const minNet = 1_000_000_000_000n;
  const richWallet = 50_000_000_000_000_000n; // 0.05 ETH

  // 1) Rich wallet where 0x08 has a higher static bid than 0x17:
  //    With v5DynamicSweep + preferDynamicShareSweep=true, 0x17 MUST win!
  const v5Choice = selectOptimalWethBribeMode({
    rawSwapGasUsed: rawSwapGas,
    nextBaseFee: baseFee,
    grossProfitWeth: grossWeth,
    minNetProfitWei: minNet,
    walletBalance: richWallet,
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    dynamicShareSweepSupported: true,
    preferDynamicShareSweep: true,
    preRefundInnerGasUsed: 195_000n,
    shareBps: 9900n,
    computeBribeWei: (d) => compute99PctBribe(d, minNet),
  });
  assert.ok(v5Choice !== null);
  assert.equal(v5Choice.bribeMode, "coinbase-transfer");
  assert.equal(v5Choice.totalGasUsed, rawSwapGas + DYNAMIC_WETH_SWEEP_GAS_OVERHEAD);
  assert.ok(v5Choice.dynamicShareSweep !== undefined);
  assert.equal(v5Choice.dynamicShareSweep.expectedInnerGas, 195_000n);
  assert.equal(v5Choice.dynamicShareSweep.shareBps, 9900n);
  assert.ok(
    v5Choice.priorityFeeComparisonBidWei !== null &&
      v5Choice.priorityFeeComparisonBidWei > v5Choice.coinbaseBidWei,
    "0x08 had a higher static bid, yet 0x17 dynamic profit-sharing must still be preferred",
  );

  // 2) Thin deal that FAILS under 0x17 (18.5k gas) but CLEARS minNet under 0x08 (3.5k + 2k buffer):
  const highBaseFee = 3_000_000_000n; // 3 gwei
  // 0x17 base = (182_000 + 18_500) * 3 gwei = 601_500_000_000_000 wei
  // 0x08 upper base = (182_000 + 3_500 + 2_000) * 3 gwei = 562_500_000_000_000 wei
  // gross = 585_000_000_000_000 wei -> negative under 0x17, positive under 0x08!
  const thinRescue = selectOptimalWethBribeMode({
    rawSwapGasUsed: 182_000n,
    nextBaseFee: highBaseFee,
    grossProfitWeth: 585_000_000_000_000n,
    minNetProfitWei: minNet,
    walletBalance: richWallet,
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    dynamicShareSweepSupported: true,
    preferDynamicShareSweep: true,
    shareBps: 9900n,
    computeBribeWei: (d) => compute99PctBribe(d, minNet),
  });
  assert.ok(thinRescue !== null);
  assert.equal(thinRescue.bribeMode, "gas-priority-fee");
  assert.equal(thinRescue.totalGasUsed, 182_000n + WETH_PROFIT_GUARD_GAS_OVERHEAD);
  assert.equal(thinRescue.dynamicShareSweep, undefined);
  assert.equal(thinRescue.coinbaseComparisonBidWei, null);

  // 3) minNetProfitWei > MAX_UINT64 overflows uint64 -> cleanly falls back to fixed 0x12 (not 0x17)
  const hugeMinNet = MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI + 100n;
  const hugeProfit = hugeMinNet * 10n;
  const fallbackOverU64 = selectOptimalWethBribeMode({
    rawSwapGasUsed: 182_000n,
    nextBaseFee: baseFee,
    grossProfitWeth: hugeProfit,
    minNetProfitWei: hugeMinNet,
    walletBalance: richWallet,
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    dynamicShareSweepSupported: true,
    preferDynamicShareSweep: true,
    shareBps: 9900n,
    computeBribeWei: (d) => compute99PctBribe(d, hugeMinNet),
  });
  assert.ok(fallbackOverU64 !== null);
  assert.equal(fallbackOverU64.bribeMode, "coinbase-transfer");
  assert.equal(fallbackOverU64.dynamicShareSweep, undefined);
  assert.equal(fallbackOverU64.totalGasUsed, 182_000n + FAST_WETH_SWEEP_GAS_OVERHEAD);
});

test("v4 backward compatibility: dynamicShareSweepSupported=false preserves exact 0x08 / 0x12 / 0x10 behavior", () => {
  const rawSwapGas = 182_066n;
  const baseFee = 168_254_340n;
  const minNet = 1_000_000_000_000n;
  const richWallet = 50_000_000_000_000_000n;

  // Thin deal with rich wallet -> 0x08 (exact existing behavior)
  const v4Thin = planExecutionPayment({
    profitToken: ADDR.WETH,
    rawSwapGasUsed: rawSwapGas,
    nextBaseFee: baseFee,
    grossProfitWeth: 138_977_657_633_002n,
    minNetProfitWei: minNet,
    walletBalance: richWallet,
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    dynamicShareSweepSupported: false,
    bribeBps: 9900n,
  });
  assert.ok(v4Thin?.wethPayment);
  assert.equal(v4Thin.bribeMode, "gas-priority-fee");
  assert.equal(v4Thin.wethPayment.dynamicShareSweep, undefined);
  assert.equal(encodeWethPayment(v4Thin.wethPayment, EXECUTOR, WALLET.address).mode, "priority-fee-0x08");

  // Large deal on v4 -> 0x12 fast sweep (exact existing behavior)
  const v4Large = planExecutionPayment({
    profitToken: ADDR.WETH,
    rawSwapGasUsed: rawSwapGas,
    nextBaseFee: baseFee,
    grossProfitWeth: 50_000_000_000_000_000n,
    minNetProfitWei: minNet,
    walletBalance: 1_000_000_000_000_000_000n,
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    dynamicShareSweepSupported: false,
    bribeBps: 9900n,
  });
  assert.ok(v4Large?.wethPayment);
  assert.equal(v4Large.bribeMode, "coinbase-transfer");
  assert.equal(v4Large.totalGasUsed, rawSwapGas + FAST_WETH_SWEEP_GAS_OVERHEAD);
  assert.equal(v4Large.wethPayment.dynamicShareSweep, undefined);
  assert.equal(encodeWethPayment(v4Large.wethPayment, EXECUTOR, WALLET.address).mode, "v3-fast-0x12");
});

test("end-to-end wiring: ExecutionCore -> settleVerifiedExecution -> backrunTargets -> signBackrunTarget -> buildSignedBackrunTx (0x17)", async () => {
  const env = { ...PRODUCTION_STARTUP_PIPELINE_SETTINGS };
  const v4Core = createExecutionCore({
    dryRun: true,
    env,
    executor: EXECUTOR,
    owner: WALLET.address,
    executorCode: BOTVM_V4_MOCK_CODE,
    rpcUrl: "http://127.0.0.1:1",
  });
  const v5Core = createExecutionCore({
    dryRun: true,
    env,
    executor: EXECUTOR,
    owner: WALLET.address,
    executorCode: BOTVM_V5_MOCK_CODE,
    rpcUrl: "http://127.0.0.1:1",
  });

  assert.equal(v4Core.v5DynamicSweep, false);
  assert.equal(v5Core.v5DynamicSweep, true);

  const bsParams = {
    policy: resolveBlockScanAtomicPolicy(env),
    simulator: v5Core.createSimulator(),
    simRejects: new BlockScanSimRejectCache(),
    settings: { solverSearch: resolveBlockScanSolverSearchConfig(env), singleFunding: true },
  };
  assert.equal(v5Core.blockScan(bsParams).atomic.config.v5DynamicSweep, true);
  assert.equal(v4Core.blockScan(bsParams).atomic.config.v5DynamicSweep, false);

  const rawSwapGas = 182_066n;
  const baseFee = 168_254_340n;
  const grossWeth = 138_977_657_633_002n;
  const minNet = 1_000_000_000_000n;
  const walletBal = 50_000_000_000_000_000n;
  const preWeth = 5_970_000_000_000n;

  const v5Decision = v5Core.settleExecution({
    profitToken: ADDR.WETH,
    rawSwapGasUsed: rawSwapGas,
    nextBaseFee: baseFee,
    grossProfitWeth: grossWeth,
    minNetProfitWei: minNet,
    bribeBps: 9900n,
    walletBalance: walletBal,
    preWethBalance: preWeth,
    preRefundInnerGasUsed: 196_400n,
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
  });
  assert.ok(v5Decision?.wethPayment?.dynamicShareSweep);
  assert.equal(v5Decision.bribeMode, "coinbase-transfer");
  assert.equal(v5Decision.totalGasUsed, rawSwapGas + DYNAMIC_WETH_SWEEP_GAS_OVERHEAD);
  assert.equal(v5Decision.wethPayment.dynamicShareSweep.expectedInnerGas, 196_400n);

  const encodedV5 = encodeWethPayment(v5Decision.wethPayment, EXECUTOR, WALLET.address);
  assert.equal(encodedV5.mode, "v5-dynamic-0x17");
  assert.equal(encodedV5.script[0], 0x17);

  // Reprice block N+2 via backrunTargets and sign both targets via signBackrunTarget & standalone buildSignedBackrunTx
  const wave: BackrunEvaluatedWave = {
    wave: 1,
    victimTxHash: "0x" + "aa".repeat(32),
    targetBlock: 26_634_620,
    replacementUuid: "fixture-0x17",
    executeCalldataHex: SAMPLE_RAW_CALLDATA,
    sweepCalldataHex: encodedV5.calldataHex,
    sweepMode: encodedV5.mode,
    dynamicShareSweepSupported: true,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    preWethBalance: preWeth,
    edgeIds: [],
    amountInWeth: 22_500_000_000_000_000n,
    evalMs: 1,
    profitToken: ADDR.WETH,
    expectedGrossProfitWeth: grossWeth,
    nextBaseFeePerGas: baseFee,
    expectedBaseGasCostWei: v5Decision.baseGasCostWei,
    expectedNetProfitWei: v5Decision.expectedNetProfitWei,
    coinbaseBidWei: v5Decision.coinbaseBidWei,
    gasUsed: v5Decision.totalGasUsed,
    bribeMode: v5Decision.bribeMode,
    wethPayment: v5Decision.wethPayment,
  };
  const targets = backrunTargets(wave, 2, minNet);
  assert.equal(targets.length, 2);
  assert.ok(targets[1]!.wethPayment?.dynamicShareSweep);
  assert.equal(
    targets[1]!.wethPayment.dynamicShareSweep.gasBudgetFloorWei,
    targets[1]!.gasUsed * targets[1]!.nextBaseFeePerGas,
    "block N+2 target must recompute gasBudgetFloorWei for N+2 base fee",
  );
  assert.equal(
    targets[1]!.wethPayment.dynamicShareSweep.expectedInnerGas,
    196_400n,
    "block N+2 target must preserve preRefundInnerGasUsed",
  );

  // Signing works WITHOUT provider (0x17 is native, does not need CoinbaseTipper)
  const evidenceEvents: Array<Record<string, unknown>> = [];
  const ctx = {
    wallet: WALLET,
    botvmAddress: EXECUTOR,
    nonceOverride: 11,
    walletBalanceOverride: walletBal,
    evidence: (ev: Record<string, unknown>) => evidenceEvents.push(ev),
  };

  for (const target of targets) {
    const approved = target.wethPayment!;
    const backrun = await signBackrunTarget(wave, target, ctx);
    const standalone = await buildSignedBackrunTx({
      ...ctx,
      ...paymentSigningParams(approved, {
        bribeGasBasis: "gas-limit",
        bribePaymentMode: "gas-priority-fee",
        nativeCoinbaseSweep: false,
        fastV3SweepSupported: false,
        preWethBalance: undefined,
      }),
      gasUsed: Number(target.gasUsed),
      targetBlock: target.targetBlock,
      submissionMode: "standalone",
      bribeWei: target.coinbaseBidWei,
      maxBaseFeePerGas: target.nextBaseFeePerGas,
      profitToken: ADDR.WETH,
      calldataHex: SAMPLE_RAW_CALLDATA,
      expectedProfit: grossWeth,
      expectedProfitEth: grossWeth,
    });
    assert.equal(standalone.sweepMode, "v5-dynamic-0x17");
    assert.equal(standalone.signedBackrunTx, backrun.signedBackrunTx);
    const tx = ethers.Transaction.from(standalone.signedBackrunTx);
    assert.equal(tx.maxPriorityFeePerGas, 0n);
    assert.equal(tx.maxFeePerGas, target.nextBaseFeePerGas);
    assert.equal(tx.data, encodeWethPayment(approved, EXECUTOR, WALLET.address).calldataHex);
  }

  const feeEv = evidenceEvents.find((e) => e.type === "submission_fee_parameters");
  assert.ok(feeEv);
  assert.equal(feeEv.weth_sweep_mode, "v5-dynamic-0x17");
  assert.equal(feeEv.bribe_payment_mode, "coinbase-transfer");

  // Explicit dynamicShareSweepSupported mismatch is rejected by buildSignedBackrunTx
  await assert.rejects(
    buildSignedBackrunTx({
      ...ctx,
      ...paymentSigningParams(v5Decision.wethPayment, {
        bribeGasBasis: "measured-gas",
        bribePaymentMode: "coinbase-transfer",
        nativeCoinbaseSweep: true,
        fastV3SweepSupported: true,
        preWethBalance: preWeth,
      }),
      dynamicShareSweepSupported: false,
      gasUsed: Number(v5Decision.totalGasUsed),
      targetBlock: wave.targetBlock,
      submissionMode: "standalone",
      bribeWei: v5Decision.coinbaseBidWei,
      maxBaseFeePerGas: baseFee,
      profitToken: ADDR.WETH,
      calldataHex: SAMPLE_RAW_CALLDATA,
      expectedProfit: grossWeth,
      expectedProfitEth: grossWeth,
    }),
    /disagree/,
  );

  // Backward compatibility: omitting dynamicShareSweepSupported still succeeds for legacy callers
  const legacyCallerSigned = await buildSignedBackrunTx({
    ...ctx,
    wethPayment: v5Decision.wethPayment,
    bribeGasBasis: "measured-gas",
    bribePaymentMode: "coinbase-transfer",
    nativeCoinbaseSweep: true,
    fastV3SweepSupported: true,
    preWethBalance: preWeth,
    gasUsed: Number(v5Decision.totalGasUsed),
    targetBlock: wave.targetBlock,
    submissionMode: "standalone",
    bribeWei: v5Decision.coinbaseBidWei,
    maxBaseFeePerGas: baseFee,
    profitToken: ADDR.WETH,
    calldataHex: SAMPLE_RAW_CALLDATA,
    expectedProfit: grossWeth,
    expectedProfitEth: grossWeth,
  });
  assert.equal(legacyCallerSigned.sweepMode, "v5-dynamic-0x17");
});

test("EthSimulateV1Simulator.simulateBatch attaches non-enumerable preRefundInnerGasUsed from SolverBatchProbe", async () => {
  const blockHash = "0x" + "ab".repeat(32);
  const parentHash = "0x" + "cd".repeat(32);
  const preBalance = 5_000_000_000_000_000n;
  const grossProfit = 200_000_000_000_000n;
  const probeInnerGas = 198_765n;

  const returnDataHex = encodeSolverBatchReturnForTest([
    { status: 1, preBalance, postBalance: preBalance + grossProfit, gasUsed: probeInnerGas },
    { status: 1, preBalance, postBalance: preBalance + grossProfit * 2n, gasUsed: probeInnerGas + 1_000n },
  ]);

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: [
            {
              number: "0x1966375",
              hash: "0x" + "ef".repeat(32),
              parentHash: blockHash,
              timestamp: "0x6700000c",
              baseFeePerGas: "0x3b9aca00",
              gasLimit: "0x1c9c380",
              calls: [
                {
                  status: "0x1",
                  gasUsed: "0x100000",
                  returnData: returnDataHex,
                  logs: [],
                },
              ],
            },
          ],
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  try {
    const sim = new EthSimulateV1Simulator(
      `http://127.0.0.1:${addr.port}`,
      EXECUTOR,
      WALLET.address,
      undefined,
      false,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: false },
    );

    const makePlan = (amount: bigint): ResolvedPlan => ({
      root: {
        adapterId: "erc20-transfer",
        target: ADDR.WETH,
        tokenIn: ADDR.WETH,
        tokenOut: ADDR.WETH,
        amount,
        params: { to: EXECUTOR },
        children: [],
      },
      profitToken: ADDR.WETH,
      flashAmount: amount,
      netProfit: grossProfit,
      templateName: "test-0x17-batch",
    } as unknown as ResolvedPlan);

    const results = await sim.simulateBatch(
      [makePlan(1_000_000_000_000_000_000n), makePlan(2_000_000_000_000_000_000n)],
      {
        source: { number: 26_633_076, hash: blockHash, generation: 1 },
        header: {
          number: 26_633_076,
          hash: blockHash,
          parentHash,
          timestamp: 0x67000000,
          baseFeePerGas: 1_000_000_000n,
          gasUsed: 15_000_000n,
          gasLimit: 30_000_000n,
          transactionHashes: [],
        },
        captureAmountEvidence: true,
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
      },
    );

    assert.equal(results.length, 2);
    assert.equal(results[0]!.success, true);
    assert.equal(results[0]!.gasUsed, probeInnerGas + 21_000n);
    assert.equal(getPreRefundInnerGasUsed(results[0]), probeInnerGas);
    assert.equal(results[0]!.preRefundInnerGasUsed, probeInnerGas);
    assert.equal(Object.keys(results[0]!).includes("preRefundInnerGasUsed"), false);
    assert.equal(results[1]!.preRefundInnerGasUsed, probeInnerGas + 1_000n);
    assert.equal(Object.keys(results[1]!).includes("preRefundInnerGasUsed"), false);

    // Feed batch result directly into settleVerifiedExecution and confirm 0x17 gets exact preRefundInnerGasUsed
    const decision = settleVerifiedExecution({
      profitToken: ADDR.WETH,
      rawSwapGasUsed: 170_000n, // post-refund standalone gas (lower than 198_765n due to EIP-3529 refund)
      nextBaseFee: 1_000_000_000n,
      grossProfitWeth: 500_000_000_000_000n,
      minNetProfitWei: 1_000_000_000_000n,
      bribeBps: 9900n,
      walletBalance: 50_000_000_000_000_000n,
      preWethBalance: results[0]!.preProfitTokenBalance,
      preRefundInnerGasUsed: results[0]!.preRefundInnerGasUsed,
      executeCalldataHex: SAMPLE_RAW_CALLDATA,
      nativeSweepSupported: true,
      fastV3SweepSupported: true,
      dynamicShareSweepSupported: true,
      preferDynamicShareSweep: true,
    });
    assert.ok(decision?.wethPayment?.dynamicShareSweep);
    assert.equal(decision.wethPayment.dynamicShareSweep.expectedInnerGas, probeInnerGas);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("architectural boundary preservation: zero executionBoundaryViolations across all Worker 1B searcher files", () => {
  const searcherRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const touchedSearcherFiles = [
    "src/searcher/execution/execution-settlement.ts",
    "src/searcher/execution/execution-core.ts",
    "src/searcher/execution/backrun-targets.ts",
    "src/searcher/simulator/eth-simulate-v1.ts",
    "src/searcher/backrun/victim-evaluator.ts",
    "src/searcher/runtime/live-blockscan-runtime.ts",
  ];
  for (const rel of touchedSearcherFiles) {
    const abs = resolve(searcherRoot, rel.replace(/^src\/searcher\//, ""));
    const text = readFileSync(abs, "utf8");
    assert.deepEqual(executionBoundaryViolations(rel, text), [], `unexpected boundary violation in ${rel}`);
  }
});
