import { buildSignedBackrunTx } from "../../submitter.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { paymentSigningParams } from "../../shared/submission-fees.js";
import { settleVerifiedExecution } from "./execution-settlement.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";

export type BackrunTarget = Pick<BackrunEvaluatedWave,
  "targetBlock" | "replacementUuid" | "nextBaseFeePerGas" | "expectedBaseGasCostWei" |
  "coinbaseBidWei" | "expectedNetProfitWei" | "gasUsed" | "bribeMode" | "wethPayment">;

/** All transports reprice additional target blocks (N+2, N+3, ...) against the same pinned state and safety floor. */
export function backrunTargets(wave: BackrunEvaluatedWave, span: number, minimum: bigint): BackrunTarget[] {
  const targets: BackrunTarget[] = [wave];
  // A finite overlay was verified only for N+1, including its signature deadline.
  if (span < 2 || wave.checkQuoteValidity) return targets;
  const input = wave.wethPayment?.input ?? wave.tokenPaymentInput;
  const previous = wave.expectedGrossProfitWeth - wave.expectedBaseGasCostWei;
  let nextBaseFeePerGas = wave.nextBaseFeePerGas;
  for (let offset = 1; offset < span; offset++) {
    const targetBlock = wave.targetBlock + offset;
    nextBaseFeePerGas = (nextBaseFeePerGas * 9n + 7n) / 8n;
    // Use opaque `replacementGroupKey` when provided (never branch on protocol names in shared transport).
    const replacementUuid = wave.replacementGroupKey
      ? `${wave.replacementGroupKey}:${targetBlock}`
      : `${wave.victimTxHash}:${targetBlock}`;
    if (input) {
      const plan = settleVerifiedExecution({
        ...input, profitToken: wave.profitToken ?? ADDR.WETH,
        nextBaseFee: nextBaseFeePerGas,
        minNetProfitWei: minimum > input.minNetProfitWei ? minimum : input.minNetProfitWei,
      });
      if (plan) targets.push({
        targetBlock, replacementUuid, nextBaseFeePerGas, wethPayment: plan.wethPayment,
        bribeMode: plan.bribeMode, gasUsed: plan.totalGasUsed,
        expectedBaseGasCostWei: plan.baseGasCostWei, coinbaseBidWei: plan.coinbaseBidWei,
        expectedNetProfitWei: plan.expectedNetProfitWei,
      });
      continue;
    }
    // A balance-pair proof has already observed a wrapped transfer, including
    // its gas. It has no raw swap gas input to which we could add a sweep again.
    const expectedBaseGasCostWei = wave.gasUsed * nextBaseFeePerGas;
    const available = wave.expectedGrossProfitWeth - expectedBaseGasCostWei;
    if (available <= minimum) continue;
    const coinbaseBidWei = previous > 0n ? (available * wave.coinbaseBidWei) / previous : wave.coinbaseBidWei;
    const expectedNetProfitWei = available - coinbaseBidWei;
    if (coinbaseBidWei >= 0n && coinbaseBidWei < wave.expectedGrossProfitWeth && expectedNetProfitWei >= minimum) {
      targets.push({
        targetBlock, replacementUuid, nextBaseFeePerGas, expectedBaseGasCostWei,
        coinbaseBidWei, expectedNetProfitWei, gasUsed: wave.gasUsed, bribeMode: wave.bribeMode,
      });
    }
  }
  return targets;
}

type SigningContext = Pick<Parameters<typeof buildSignedBackrunTx>[0],
  "wallet" | "provider" | "botvmAddress" | "chainId" | "profitMode" | "nonceOverride" | "walletBalanceOverride" | "evidence">;

/** The channel owns freshness checks on both sides of this call. */
export async function signBackrunTarget(wave: BackrunEvaluatedWave, target: BackrunTarget, context: SigningContext) {
  const signed = await buildSignedBackrunTx({
    ...context,
    calldataHex: wave.executeCalldataHex,
    gasUsed: Number(target.gasUsed),
    bribeWei: target.coinbaseBidWei,
    maxBaseFeePerGas: target.nextBaseFeePerGas,
    targetBlock: target.targetBlock,
    submissionMode: "backrun",
    ...paymentSigningParams(target.wethPayment, {
      bribeGasBasis: "measured-gas",
      bribePaymentMode: target.bribeMode ?? "coinbase-transfer",
      nativeCoinbaseSweep: wave.nativeSweepSupported ?? true,
      fastV3SweepSupported: wave.fastV3SweepSupported ?? true,
      ...(wave.dynamicShareSweepSupported !== undefined
        ? { dynamicShareSweepSupported: wave.dynamicShareSweepSupported }
        : {}),
      preWethBalance: wave.preWethBalance,
    }),
    profitToken: wave.profitToken ?? ADDR.WETH,
    expectedProfit: wave.expectedGrossProfitRaw ?? wave.expectedGrossProfitWeth,
    expectedProfitEth: wave.expectedGrossProfitWeth,
  });
  return {
    signedBackrunTx: signed.signedBackrunTx,
    backrunTxHash: signed.backrunTxHash,
    submissionId: signed.submissionId,
    liveSession: signed.liveSession,
    bidWei: signed.fees.estimatedBribeWei,
    netWei: wave.expectedGrossProfitWeth - target.expectedBaseGasCostWei - signed.fees.estimatedBribeWei,
  };
}
