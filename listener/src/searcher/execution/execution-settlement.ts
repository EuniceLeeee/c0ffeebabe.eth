import type { BribePaymentMode } from "../../shared/coinbase-bribe.js";
import {
  BRIBE_WALLET_RESERVE,
  planExecutionPayment,
  type ExecutionPayment,
} from "../../shared/submission-fees.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import type { BundleSubmission } from "./bundle-router.js";

export interface SettleVerifiedExecutionInput {
  readonly profitToken: string;
  readonly rawSwapGasUsed: bigint;
  readonly nextBaseFee: bigint;
  readonly grossProfitWeth: bigint;
  readonly simulatedProfitWeth?: bigint;
  readonly minNetProfitWei: bigint;
  readonly bribeBps: bigint;
  readonly walletBalance: bigint;
  readonly walletFloorWei?: bigint;
  readonly preWethBalance?: bigint;
  readonly executeCalldataHex: string;
  readonly nativeSweepSupported: boolean;
  readonly fastV3SweepSupported: boolean;
  readonly allowPriorityFeeAutoSelect?: boolean;
  readonly useRawEntry?: boolean;
}

export interface SettledExecutionDecision {
  readonly payment: ExecutionPayment;
  readonly bribeMode: BribePaymentMode;
  readonly totalGasUsed: bigint;
  readonly baseGasCostWei: bigint;
  readonly coinbaseBidWei: bigint;
  readonly expectedNetProfitWei: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

/**
 * Single production settlement decision entry point shared across all execution lanes
 * (BlockScan, Backrun, State-Stream, and Claim).
 *
 * Delegates payment selection, 0x08/0x10/0x12 gas accounting, wallet reserve floor
 * enforcement, and minimum net profit gating strictly to `planExecutionPayment`.
 */
export function settleVerifiedExecution(
  input: SettleVerifiedExecutionInput,
): SettledExecutionDecision | null {
  const effectiveWalletFloor =
    input.walletFloorWei !== undefined && input.walletFloorWei > BRIBE_WALLET_RESERVE
      ? input.walletFloorWei
      : BRIBE_WALLET_RESERVE;
  const payment = planExecutionPayment({
    profitToken: input.profitToken,
    rawSwapGasUsed: input.rawSwapGasUsed,
    nextBaseFee: input.nextBaseFee,
    grossProfitWeth: input.grossProfitWeth,
    ...(input.simulatedProfitWeth !== undefined ? { simulatedProfitWeth: input.simulatedProfitWeth } : {}),
    minNetProfitWei: input.minNetProfitWei,
    bribeBps: input.bribeBps,
    walletBalance: input.walletBalance,
    walletFloorWei: effectiveWalletFloor,
    preWethBalance: input.preWethBalance,
    executeCalldataHex: input.executeCalldataHex,
    nativeSweepSupported: input.nativeSweepSupported,
    fastV3SweepSupported: input.fastV3SweepSupported,
    allowPriorityFeeAutoSelect: input.allowPriorityFeeAutoSelect ?? true,
    ...(input.useRawEntry !== undefined ? { useRawEntry: input.useRawEntry } : {}),
  });
  if (!payment) return null;
  return Object.freeze({
    payment,
    bribeMode: payment.bribeMode,
    totalGasUsed: payment.totalGasUsed,
    baseGasCostWei: payment.baseGasCostWei,
    coinbaseBidWei: payment.coinbaseBidWei,
    expectedNetProfitWei: payment.expectedNetProfitWei,
    maxPriorityFeePerGas: payment.maxPriorityFeePerGas,
  });
}

export function buildSettledBundleSubmission(input: {
  readonly decision: SettledExecutionDecision;
  readonly victimTxHash: string;
  readonly mode: NonNullable<BundleSubmission["mode"]>;
  readonly profitToken: string;
  readonly backrunCalldata: string;
  readonly targetBlock: number;
  readonly expectedProfit: bigint;
  readonly expectedProfitEth: bigint;
  readonly bribeBps: number;
  readonly maxBaseFeePerGas: bigint;
  readonly preWethBalance?: bigint;
  readonly leavesStandingPosition?: boolean;
}): BundleSubmission {
  const { decision } = input;
  return {
    victimTxHash: input.victimTxHash,
    mode: input.mode,
    profitMode: "positive-ev",
    profitToken: input.profitToken,
    backrunCalldata: input.backrunCalldata,
    targetBlock: input.targetBlock,
    expectedProfit: input.expectedProfit,
    expectedProfitEth: input.expectedProfitEth,
    bribeBps: input.bribeBps,
    bribeWei: decision.coinbaseBidWei,
    maxBaseFeePerGas: input.maxBaseFeePerGas,
    gasUsed: decision.totalGasUsed,
    ...(decision.payment.wethPayment ? { wethPayment: decision.payment.wethPayment } : {}),
    ...(input.preWethBalance !== undefined ? { preWethBalance: input.preWethBalance } : {}),
    safety: {
      leavesStandingPosition: input.leavesStandingPosition ?? false,
      authorized: true,
    },
  };
}

export function buildSettledEvaluatedWave(input: {
  readonly decision: SettledExecutionDecision;
  readonly wave: 1 | 2;
  readonly victimTxHash: string;
  readonly targetBlock: number;
  readonly replacementUuid: string;
  readonly parentBlockHash: string;
  readonly originHeadNumber: number;
  readonly sourceGeneration: number;
  readonly edgeIds: readonly string[];
  readonly amountInWeth: bigint;
  readonly profitToken: string;
  readonly expectedGrossProfitRaw: bigint;
  readonly expectedGrossProfitWeth: bigint;
  readonly executeCalldataHex: string;
  readonly nextBaseFeePerGas: bigint;
  readonly evalMs: number;
  readonly preWethBalance?: bigint;
}): BackrunEvaluatedWave {
  const { decision } = input;
  return {
    wave: input.wave,
    victimTxHash: input.victimTxHash,
    targetBlock: input.targetBlock,
    replacementUuid: input.replacementUuid,
    parentBlockHash: input.parentBlockHash,
    originHeadNumber: input.originHeadNumber,
    sourceGeneration: input.sourceGeneration,
    edgeIds: input.edgeIds,
    amountInWeth: input.amountInWeth,
    profitToken: input.profitToken,
    expectedGrossProfitRaw: input.expectedGrossProfitRaw,
    bribeMode: decision.bribeMode,
    maxPriorityFeePerGas: decision.maxPriorityFeePerGas,
    ...(decision.payment.wethPayment ? { wethPayment: decision.payment.wethPayment } : {}),
    ...(input.preWethBalance !== undefined ? { preWethBalance: input.preWethBalance } : {}),
    executeCalldataHex: input.executeCalldataHex,
    sweepCalldataHex: input.executeCalldataHex,
    expectedGrossProfitWeth: input.expectedGrossProfitWeth,
    expectedBaseGasCostWei: decision.baseGasCostWei,
    coinbaseBidWei: decision.coinbaseBidWei,
    expectedNetProfitWei: decision.expectedNetProfitWei,
    gasUsed: decision.totalGasUsed,
    nextBaseFeePerGas: input.nextBaseFeePerGas,
    evalMs: input.evalMs,
  };
}
