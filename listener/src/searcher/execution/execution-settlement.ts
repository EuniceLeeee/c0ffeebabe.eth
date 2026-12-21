import type { BribePaymentMode } from "../../shared/coinbase-bribe.js";
import {
  BRIBE_WALLET_RESERVE,
  planExecutionPayment,
  type ExecutionPayment,
  type MultiCycleSurvivalConstraint,
  type WethPaymentPlan,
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
  readonly dynamicShareSweepSupported?: boolean;
  readonly preferDynamicShareSweep?: boolean;
  readonly preRefundInnerGasUsed?: bigint;
  readonly shareBps?: bigint;
  readonly allowPriorityFeeAutoSelect?: boolean;
  readonly useRawEntry?: boolean;
  readonly requireDynamicShareSweep?: boolean;
  readonly multiCycleSurvival?: MultiCycleSurvivalConstraint;
}

export interface SettledExecutionDecision {
  readonly payment: ExecutionPayment;
  readonly wethPayment?: WethPaymentPlan;
  readonly bribeMode: BribePaymentMode;
  readonly totalGasUsed: bigint;
  readonly baseGasCostWei: bigint;
  readonly coinbaseBidWei: bigint;
  readonly expectedNetProfitWei: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

export type VerifiedSettlementOutcome =
  | { readonly ok: true; readonly decision: SettledExecutionDecision }
  | { readonly ok: false; readonly reason: "wallet_balance_unavailable" | "no_affordable_payment" };

/**
 * Single production settlement decision entry point shared across all execution lanes
 * (BlockScan, Backrun, State-Stream, Claim, and multi-block target repricing).
 *
 * Delegates payment selection, 0x08/0x10/0x12 gas accounting, wallet reserve floor
 * enforcement, and minimum net profit gating strictly to `planExecutionPayment`.
 */
export function settleVerifiedExecution(
  input: SettleVerifiedExecutionInput,
): SettledExecutionDecision | null {
  if (input.walletFloorWei !== undefined && input.walletFloorWei < 0n) {
    return null;
  }
  const effectiveWalletFloor =
    input.walletFloorWei !== undefined && input.walletFloorWei > BRIBE_WALLET_RESERVE
      ? input.walletFloorWei
      : input.walletFloorWei ?? BRIBE_WALLET_RESERVE;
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
    ...(input.dynamicShareSweepSupported !== undefined
      ? { dynamicShareSweepSupported: input.dynamicShareSweepSupported }
      : {}),
    ...(input.preferDynamicShareSweep !== undefined
      ? { preferDynamicShareSweep: input.preferDynamicShareSweep }
      : {}),
    ...(input.preRefundInnerGasUsed !== undefined
      ? { preRefundInnerGasUsed: input.preRefundInnerGasUsed }
      : {}),
    ...(input.shareBps !== undefined ? { shareBps: input.shareBps } : {}),
    allowPriorityFeeAutoSelect: input.allowPriorityFeeAutoSelect ?? true,
    ...(input.useRawEntry !== undefined ? { useRawEntry: input.useRawEntry } : {}),
    ...(input.requireDynamicShareSweep !== undefined
      ? { requireDynamicShareSweep: input.requireDynamicShareSweep }
      : {}),
    ...(input.multiCycleSurvival !== undefined
      ? { multiCycleSurvival: input.multiCycleSurvival }
      : {}),
  });
  if (!payment) return null;
  return Object.freeze({
    payment,
    ...(payment.wethPayment ? { wethPayment: payment.wethPayment } : {}),
    bribeMode: payment.bribeMode,
    totalGasUsed: payment.totalGasUsed,
    baseGasCostWei: payment.baseGasCostWei,
    coinbaseBidWei: payment.coinbaseBidWei,
    expectedNetProfitWei: payment.expectedNetProfitWei,
    maxPriorityFeePerGas: payment.maxPriorityFeePerGas,
  });
}

/**
 * Unified settlement gate with explicit rejection taxonomy (`wallet_balance_unavailable` vs
 * `no_affordable_payment`) shared by BlockScan and Backrun final-decision handlers.
 */
export function evaluateVerifiedSettlement(
  input: Omit<SettleVerifiedExecutionInput, "walletBalance"> & {
    readonly walletBalance: bigint | undefined;
  },
): VerifiedSettlementOutcome {
  if (input.walletBalance === undefined) {
    return Object.freeze({ ok: false, reason: "wallet_balance_unavailable" });
  }
  const decision = settleVerifiedExecution({
    ...input,
    walletBalance: input.walletBalance,
  });
  if (!decision) {
    return Object.freeze({ ok: false, reason: "no_affordable_payment" });
  }
  return Object.freeze({ ok: true, decision });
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
  readonly victimSource?: BackrunEvaluatedWave["victimSource"];
  readonly targetBlock: number;
  readonly replacementUuid: string;
  readonly replacementGroupKey?: string;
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
  readonly loweredMode?: string;
  readonly loweredSavedGas?: bigint;
}): BackrunEvaluatedWave {
  const { decision } = input;
  return Object.freeze({
    wave: input.wave,
    victimTxHash: input.victimTxHash,
    ...(input.victimSource ? { victimSource: input.victimSource } : {}),
    targetBlock: input.targetBlock,
    replacementUuid: input.replacementUuid,
    ...(input.replacementGroupKey ? { replacementGroupKey: input.replacementGroupKey } : {}),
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
    ...(decision.payment.wethPayment?.input.dynamicShareSweepSupported !== undefined
      ? { dynamicShareSweepSupported: decision.payment.wethPayment.input.dynamicShareSweepSupported }
      : {}),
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
    ...(input.loweredMode ? { loweredMode: input.loweredMode } : {}),
    ...(input.loweredSavedGas !== undefined ? { loweredSavedGas: input.loweredSavedGas } : {}),
  });
}
