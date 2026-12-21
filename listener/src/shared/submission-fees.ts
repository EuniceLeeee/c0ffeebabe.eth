import { ADDR } from "./constants/addresses.js";
import { readFileSync } from "node:fs";
import { positiveGrossProfitBid, resolveProfitMode, type ProfitMode } from "./profit-mode.js";
import {
  buildOptimalWethSweepCalldata,
  buildWethProfitGuardCalldata,
  canAppendWethProfitGuard,
  canUseFastV3WethSweep,
  DYNAMIC_WETH_SWEEP_GAS_OVERHEAD,
  hasTopLevelWethProfitDeltaGuard,
  MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI,
  MAX_DYNAMIC_WETH_SWEEP_GAS_U32,
  MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI,
  MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS,
  PRIORITY_FEE_GAS_VARIANCE_BUFFER,
  resolveBribePaymentMode,
  resolveCoinbaseSweepGasOverhead,
  WETH_PROFIT_GUARD_GAS_OVERHEAD,
  type BribePaymentMode,
  type DynamicWethSweepParams,
} from "./coinbase-bribe.js";

export type BribeGasBasis = "gas-limit" | "measured-gas";
export const BRIBE_WALLET_RESERVE = 500_000_000_000_000n;

/**
 * Reads `minimumBalanceWei` from the active `BoundedLiveSession` permit file (if present)
 * so both BlockScan and Backrun share the exact same EOA floor check before choosing
 * `gas-priority-fee`, preventing `bounded-live:balance-limit` rejections.
 */
export function readActivePermitMinimumBalanceWei(
  sessionPath: string | undefined = process.env.SEARCHER_LIVE_SESSION_PATH,
): bigint | undefined {
  if (!sessionPath) return undefined;
  try {
    const raw = JSON.parse(readFileSync(sessionPath, "utf8")) as { minimumBalanceWei?: unknown };
    if (typeof raw?.minimumBalanceWei === "string" && /^\d+$/.test(raw.minimumBalanceWei)) {
      return BigInt(raw.minimumBalanceWei);
    }
  } catch {
    // ignore unreadable permit; callers fall back to BRIBE_WALLET_RESERVE
  }
  return undefined;
}

export function resolveBribeGasBasis(value: string | undefined): BribeGasBasis {
  if (value === undefined || value === "gas-limit") return "gas-limit";
  if (value === "measured-gas") return value;
  throw new Error("SEARCHER_BRIBE_GAS_BASIS must be gas-limit or measured-gas");
}

/** Fee arithmetic only: no RPC or signing. Wallet affordability always uses the full gas limit. */
export function computeSubmissionFees(input: {
  measuredGasUsed: bigint;
  targetBaseFee: bigint;
  bribeWei: bigint;
  walletBalance: bigint;
  basis: BribeGasBasis;
  paymentMode?: BribePaymentMode;
  expectedProfitEth?: bigint;
  profitMode?: ProfitMode;
}) {
  const { measuredGasUsed: gas, targetBaseFee: base, bribeWei, walletBalance, expectedProfitEth } = input;
  const basis = resolveBribeGasBasis(input.basis);
  const paymentMode = resolveBribePaymentMode(input.paymentMode);
  const profitMode = resolveProfitMode(input.profitMode);
  if (gas <= 0n || gas > BigInt(Number.MAX_SAFE_INTEGER) || base <= 0n || bribeWei < 0n || walletBalance < 0n) {
    throw new Error("invalid submission fee inputs");
  }
  // In measured mode the EV-approved bid is an expected payment, NOT a hard
  // payment cap if actual gas rises. Do not replace the measured EV check with
  // a worst-gas EV claim; the latter may be negative and is recorded explicitly.
  if (profitMode === "positive-gross-profit") {
    if (basis !== "measured-gas" || expectedProfitEth === undefined || expectedProfitEth <= 0n || bribeWei !== positiveGrossProfitBid(expectedProfitEth)) {
      throw new Error("gross-profit requires measured-gas and a 99% positive simulated-profit bid");
    }
  } else if (basis === "measured-gas" && (expectedProfitEth === undefined || expectedProfitEth <= base * gas + bribeWei)) {
    throw new Error("measured-gas bribe requires positive EV-approved expected profit");
  }
  const gasLimit = (gas * 13n + 9n) / 10n;
  if (paymentMode === "coinbase-transfer") {
    if (expectedProfitEth === undefined || expectedProfitEth <= 0n || bribeWei > expectedProfitEth) {
      throw new Error("coinbase-transfer bribe requires expectedProfitEth >= bribeWei");
    }
    if (walletBalance < base * gasLimit + BRIBE_WALLET_RESERVE) {
      throw new Error("wallet cannot cover gas limit and reserve");
    }
    const denominator = basis === "measured-gas" ? gas : gasLimit;
    const worstGasCostWei = base * gasLimit;
    return {
      paymentMode,
      basis,
      gasLimit,
      denominator,
      bribeBudget: bribeWei,
      priorityFee: 0n,
      maxFeePerGas: base,
      walletLimited: false,
      estimatedBribeWei: bribeWei,
      maxBribeWei: bribeWei,
      worstGasCostWei,
      estimatedNetWei: expectedProfitEth - base * gas - bribeWei,
      netAtGasLimitWei: expectedProfitEth - worstGasCostWei - bribeWei,
    };
  }
  if (basis === "measured-gas" && walletBalance < base * gasLimit + BRIBE_WALLET_RESERVE) {
    throw new Error("wallet cannot cover gas limit and reserve");
  }
  const headroom = walletBalance > base * gasLimit + BRIBE_WALLET_RESERVE
    ? walletBalance - base * gasLimit - BRIBE_WALLET_RESERVE : 0n;
  const denominator = basis === "measured-gas" ? gas : gasLimit;
  const walletBudget = basis === "measured-gas" ? (headroom / gasLimit) * gas : headroom;
  const bribeBudget = bribeWei < walletBudget ? bribeWei : walletBudget;
  const priorityFee = bribeBudget / denominator;
  // Never silently reduce the experimental 99%-gross-profit bid because the wallet
  // cannot afford it. Integer division is the only allowed rounding difference.
  if (profitMode === "positive-gross-profit" && priorityFee !== bribeWei / gas) {
    throw new Error("wallet cannot cover 99% gross-profit bid and reserve");
  }
  const maxFeePerGas = base + priorityFee;
  const estimatedBribeWei = priorityFee * gas;
  const maxBribeWei = priorityFee * gasLimit;
  return {
    paymentMode,
    basis, gasLimit, denominator, bribeBudget, priorityFee, maxFeePerGas,
    walletLimited: bribeBudget < bribeWei, estimatedBribeWei, maxBribeWei,
    worstGasCostWei: maxFeePerGas * gasLimit,
    estimatedNetWei: expectedProfitEth === undefined ? null : expectedProfitEth - maxFeePerGas * gas,
    netAtGasLimitWei: expectedProfitEth === undefined ? null : expectedProfitEth - maxFeePerGas * gasLimit,
  };
}

/**
 * Resolves `expectedInnerGas` for BotVM v5 opcode `0x17` (`DYNAMIC_WETH_SWEEP`)
 * without ever feeding post-refund `final_sim.gasUsed` directly into `0x17`.
 *
 * When a pre-refund inner gas measurement (`SolverBatchProbe` / `ParametricCycleRunner`)
 * is available, returns it clamped to `uint32`. Otherwise conservatively inverts
 * EIP-3529's 20% max refund via `ceil(rawSwapGasUsed / 0.8) = (rawSwapGasUsed * 5 + 3) / 4`
 * so EIP-3529 SSTORE refunds are never misclassified as `extraInnerGas`.
 */
export function resolveDynamicExpectedInnerGas(
  rawSwapGasUsed: bigint,
  preRefundInnerGasUsed?: bigint,
): bigint {
  if (preRefundInnerGasUsed !== undefined && preRefundInnerGasUsed > 0n) {
    return preRefundInnerGasUsed > MAX_DYNAMIC_WETH_SWEEP_GAS_U32
      ? MAX_DYNAMIC_WETH_SWEEP_GAS_U32
      : preRefundInnerGasUsed;
  }
  if (rawSwapGasUsed <= 0n) return 0n;
  const upper = (rawSwapGasUsed * 5n + 3n) / 4n;
  return upper > MAX_DYNAMIC_WETH_SWEEP_GAS_U32 ? MAX_DYNAMIC_WETH_SWEEP_GAS_U32 : upper;
}

export interface OptimalWethBribeSelection {
  readonly bribeMode: BribePaymentMode;
  readonly totalGasUsed: bigint;
  readonly baseGasCostWei: bigint;
  readonly coinbaseBidWei: bigint;
  readonly expectedNetProfitWei: bigint;
  readonly maxPriorityFeePerGas: bigint;
  readonly gasLimit: bigint;
  /** Minimum WETH profit asserted on-chain by opcode `0x08` when `bribeMode === "gas-priority-fee"`. */
  readonly minGuardProfitWeth?: bigint;
  /** BotVM v5 opcode `0x17` dynamic profit-sharing parameters when selected under `coinbase-transfer`. */
  readonly dynamicShareSweep?: DynamicWethSweepParams;
  /** Diagnostic bids under both modes so callers/replays can audit the decision. */
  readonly coinbaseComparisonBidWei: bigint | null;
  readonly priorityFeeComparisonBidWei: bigint | null;
}

/**
 * Dual-mode bribe selector for WETH-profit backrun opportunities across all channels.
 *
 * Compares:
 *   A) `coinbase-transfer` (`v5-dynamic-0x17` / `v3-fast-0x12` / `v2-native-0x10` / legacy):
 *      direct coinbase payout immune to priority-fee gas drift; on BotVM v5 (`0x17`) computes
 *      exact on-chain profit-sharing over actual realized WETH profit & `block.basefee`.
 *   B) `gas-priority-fee` + trailing BotVM `0x08` (`ASSERT_BALANCE_GTE`): skips
 *      `WETH.withdraw` + `COINBASE.call` + owner sweep (~3.5k guard overhead, saving
 *      ~11.5k–24k gas), keeps WETH profit in Executor, enforces atomic zero-loss
 *      guard `postWeth >= preWeth + billedGasUpper*(baseFee+priorityFee) + minNetProfit`,
 *      and budgets `priorityFee` over `pfGas + gasVarianceBuffer` (+2k gas) while
 *      requiring full EIP-3529 `1.3x` wallet affordability + `BRIBE_WALLET_RESERVE`.
 *
 * When `optA.dynamicShareSweep` is active and `preferDynamicShareSweep` is true, selects
 * `0x17` dynamic profit-sharing over `0x08`, falling back to `0x08` only if `0x17` cannot
 * clear `minNetProfitWei` (thin-deal rescue). Otherwise preserves legacy `optB >= optA`.
 */
export function selectOptimalWethBribeMode(input: {
  readonly rawSwapGasUsed: bigint;
  readonly nextBaseFee: bigint;
  readonly grossProfitWeth: bigint;
  readonly minNetProfitWei: bigint;
  readonly walletBalance: bigint;
  readonly preWethBalance?: bigint;
  readonly executeCalldataHex: string;
  readonly nativeSweepSupported: boolean;
  readonly fastV3SweepSupported: boolean;
  readonly dynamicShareSweepSupported?: boolean;
  readonly preferDynamicShareSweep?: boolean;
  readonly preRefundInnerGasUsed?: bigint;
  readonly shareBps?: bigint;
  readonly computeBribeWei: (distributableWei: bigint) => bigint;
  readonly allowPriorityFeeAutoSelect?: boolean;
  readonly gasVarianceBuffer?: bigint;
  /** Minimum post-worst-gas EOA balance floor (e.g. max(BRIBE_WALLET_RESERVE, permit.minimumBalanceWei)). */
  readonly walletFloorWei?: bigint;
}): OptimalWethBribeSelection | null {
  const {
    rawSwapGasUsed,
    nextBaseFee,
    grossProfitWeth,
    minNetProfitWei,
    walletBalance,
    preWethBalance,
    executeCalldataHex,
    nativeSweepSupported,
    fastV3SweepSupported,
    dynamicShareSweepSupported = false,
    preferDynamicShareSweep = false,
    preRefundInnerGasUsed,
    shareBps,
    computeBribeWei,
    allowPriorityFeeAutoSelect = true,
    gasVarianceBuffer = PRIORITY_FEE_GAS_VARIANCE_BUFFER,
    walletFloorWei = BRIBE_WALLET_RESERVE,
  } = input;
  const effectiveWalletFloor = walletFloorWei > BRIBE_WALLET_RESERVE ? walletFloorWei : BRIBE_WALLET_RESERVE;

  if (rawSwapGasUsed <= 0n || nextBaseFee <= 0n || grossProfitWeth <= 0n || minNetProfitWei < 0n ||
      grossProfitWeth >= 1n << 256n || (preWethBalance !== undefined &&
      (preWethBalance < 0n || preWethBalance + grossProfitWeth >= 1n << 256n))) {
    return null;
  }

  // Option A: coinbase-transfer (0x17 dynamic / 0x12 fast / 0x10 native / legacy)
  let optA: OptimalWethBribeSelection | null = null;
  {
    const dynamicMinNetWei = minNetProfitWei > 0n ? minNetProfitWei : 1n;
    const dynamicShareBps = shareBps ?? 0n;
    const dynamicTotalGas = rawSwapGasUsed + DYNAMIC_WETH_SWEEP_GAS_OVERHEAD;
    const dynamicBaseGasCostWei = dynamicTotalGas * nextBaseFee;
    const useDynamic0x17 =
      dynamicShareSweepSupported === true &&
      dynamicShareBps >= 1n &&
      dynamicShareBps <= MAX_DYNAMIC_WETH_SWEEP_SHARE_BPS &&
      dynamicMinNetWei >= 1n &&
      dynamicMinNetWei <= MAX_DYNAMIC_WETH_SWEEP_MIN_NET_WEI &&
      dynamicTotalGas >= 1n &&
      dynamicTotalGas <= MAX_DYNAMIC_WETH_SWEEP_GAS_U32 &&
      dynamicBaseGasCostWei >= 0n &&
      dynamicBaseGasCostWei <= MAX_DYNAMIC_WETH_SWEEP_GAS_FLOOR_WEI;
    const useFast0x12 =
      !useDynamic0x17 && canUseFastV3WethSweep(fastV3SweepSupported, preWethBalance, grossProfitWeth);
    const sweepOverhead = useDynamic0x17
      ? DYNAMIC_WETH_SWEEP_GAS_OVERHEAD
      : resolveCoinbaseSweepGasOverhead(nativeSweepSupported, useFast0x12);
    const totalGasUsed = rawSwapGasUsed + sweepOverhead;
    const baseGasCostWei = totalGasUsed * nextBaseFee;
    if (grossProfitWeth > baseGasCostWei + minNetProfitWei) {
      const distributable = grossProfitWeth - baseGasCostWei;
      const coinbaseBidWei = computeBribeWei(distributable);
      const expectedNetProfitWei = grossProfitWeth - baseGasCostWei - coinbaseBidWei;
      if (coinbaseBidWei >= 0n && expectedNetProfitWei >= minNetProfitWei) {
        try {
          const cbFees = computeSubmissionFees({
            measuredGasUsed: totalGasUsed,
            targetBaseFee: nextBaseFee,
            bribeWei: coinbaseBidWei,
            walletBalance,
            basis: "measured-gas",
            paymentMode: "coinbase-transfer",
            expectedProfitEth: grossProfitWeth,
          });
          if (walletBalance >= cbFees.worstGasCostWei + effectiveWalletFloor) {
            const dynamicShareSweep: DynamicWethSweepParams | undefined = useDynamic0x17
              ? Object.freeze({
                  gasBudgetFloorWei: baseGasCostWei,
                  baseBilledGas: totalGasUsed,
                  expectedInnerGas: resolveDynamicExpectedInnerGas(rawSwapGasUsed, preRefundInnerGasUsed),
                  minNetProfitWei: dynamicMinNetWei,
                  shareBps: dynamicShareBps,
                })
              : undefined;
            optA = {
              bribeMode: "coinbase-transfer",
              totalGasUsed,
              baseGasCostWei,
              coinbaseBidWei,
              expectedNetProfitWei,
              maxPriorityFeePerGas: 0n,
              gasLimit: cbFees.gasLimit,
              ...(dynamicShareSweep ? { dynamicShareSweep } : {}),
              coinbaseComparisonBidWei: coinbaseBidWei,
              priorityFeeComparisonBidWei: null,
            };
          }
        } catch {
          // wallet cannot cover coinbase-transfer base gas + reserve
        }
      }
    }
  }

  // Option B: gas-priority-fee + atomic trailing 0x08 WETH balance guard
  let optB: OptimalWethBribeSelection | null = null;
  if (
    allowPriorityFeeAutoSelect &&
    preWethBalance !== undefined &&
    preWethBalance >= 0n &&
    canAppendWethProfitGuard(executeCalldataHex)
  ) {
    const guardExtraGas = hasTopLevelWethProfitDeltaGuard(executeCalldataHex)
      ? 0n
      : WETH_PROFIT_GUARD_GAS_OVERHEAD;
    const pfGas = rawSwapGasUsed + guardExtraGas;
    const billedGasUpper = pfGas + (gasVarianceBuffer > 0n ? gasVarianceBuffer : 0n);
    const pfBaseCostAtUpper = billedGasUpper * nextBaseFee;
    if (grossProfitWeth > pfBaseCostAtUpper + minNetProfitWei) {
      const distributableSafe = grossProfitWeth - pfBaseCostAtUpper;
      const desiredMaxBribeAtUpper = computeBribeWei(distributableSafe);
      const priorityFee = desiredMaxBribeAtUpper / billedGasUpper;
      const expectedBidWei = priorityFee * pfGas;
      const pfBaseCostWei = pfGas * nextBaseFee;
      const expectedNetProfitWei = grossProfitWeth - pfBaseCostWei - expectedBidWei;
      const worstBilledEthSpent = billedGasUpper * (nextBaseFee + priorityFee);
      const minGuardProfitWeth = worstBilledEthSpent + minNetProfitWei;
      if (
        priorityFee > 0n &&
        expectedBidWei > 0n &&
        expectedNetProfitWei >= minNetProfitWei &&
        minGuardProfitWeth <= grossProfitWeth
      ) {
        try {
          const pfFees = computeSubmissionFees({
            measuredGasUsed: pfGas,
            targetBaseFee: nextBaseFee,
            bribeWei: expectedBidWei,
            walletBalance,
            basis: "measured-gas",
            paymentMode: "gas-priority-fee",
            expectedProfitEth: grossProfitWeth,
          });
          if (
            !pfFees.walletLimited &&
            pfFees.priorityFee >= priorityFee &&
            pfFees.estimatedBribeWei > 0n &&
            walletBalance >= pfFees.worstGasCostWei + effectiveWalletFloor
          ) {
            const actualExpectedNet = grossProfitWeth - pfBaseCostWei - pfFees.estimatedBribeWei;
            if (actualExpectedNet >= minNetProfitWei) {
              optB = {
                bribeMode: "gas-priority-fee",
                totalGasUsed: pfGas,
                baseGasCostWei: pfBaseCostWei,
                coinbaseBidWei: pfFees.estimatedBribeWei,
                expectedNetProfitWei: actualExpectedNet,
                maxPriorityFeePerGas: pfFees.priorityFee,
                gasLimit: pfFees.gasLimit,
                minGuardProfitWeth,
                coinbaseComparisonBidWei: optA?.coinbaseBidWei ?? null,
                priorityFeeComparisonBidWei: pfFees.estimatedBribeWei,
              };
            }
          }
        } catch {
          // wallet cannot cover priority-fee gasLimit * maxFeePerGas + reserve
        }
      }
    }
  }

  if (optA && optB) {
    if (optA.dynamicShareSweep && preferDynamicShareSweep) {
      return {
        ...optA,
        coinbaseComparisonBidWei: optA.coinbaseBidWei,
        priorityFeeComparisonBidWei: optB.coinbaseBidWei,
      };
    }
    if (optB.coinbaseBidWei >= optA.coinbaseBidWei) {
      return {
        ...optB,
        coinbaseComparisonBidWei: optA.coinbaseBidWei,
        priorityFeeComparisonBidWei: optB.coinbaseBidWei,
      };
    }
    return {
      ...optA,
      coinbaseComparisonBidWei: optA.coinbaseBidWei,
      priorityFeeComparisonBidWei: optB.coinbaseBidWei,
    };
  }
  if (optB) return optB;
  if (optA) return optA;
  return null;
}

export function cappedBribeWei(distributable: bigint, bribeBps: bigint, minimumNet: bigint): bigint {
  if (distributable <= minimumNet) return 0n;
  const ceiling = distributable - minimumNet;
  const bid = (distributable * bribeBps) / 10_000n;
  return bid < ceiling ? bid : ceiling;
}

export interface MultiCycleSurvivalConstraint {
  readonly primaryGrossProfitWeth: bigint;
  readonly worstPrimaryAloneGasUnits: bigint;
  readonly primarySingleInput?: WethPaymentInput;
}

export type WethPaymentInput = Omit<Parameters<typeof selectOptimalWethBribeMode>[0],
  "computeBribeWei" | "gasVarianceBuffer"> & {
  readonly bribeBps: bigint;
  /** The actual simulation delta may exceed the haircut-adjusted EV valuation. */
  readonly simulatedProfitWeth?: bigint;
  readonly useRawEntry?: boolean;
  /** Require 0x17 dynamic share sweep (forbids downgrade to fixed 0x10 or EIP-1559 priority-fee mode on N+2 repricing). */
  readonly requireDynamicShareSweep?: boolean;
  /** Multi-cycle survival & Pareto dominance constraints preserved across multi-block target repricing. */
  readonly multiCycleSurvival?: MultiCycleSurvivalConstraint;
};

export interface WethPaymentPlan extends OptimalWethBribeSelection {
  readonly input: WethPaymentInput;
}

/** Single positive-EV policy for all lanes. Keep the pinned inputs for repricing a second target. */
function planWethPayment(input: WethPaymentInput): WethPaymentPlan | null {
  if (input.simulatedProfitWeth !== undefined && input.grossProfitWeth > input.simulatedProfitWeth) return null;
  const shareBps = input.shareBps ?? input.bribeBps;
  const preferDynamicShareSweep =
    input.preferDynamicShareSweep ?? Boolean(input.dynamicShareSweepSupported);
  const selection = selectOptimalWethBribeMode({
    ...input,
    shareBps,
    preferDynamicShareSweep,
    computeBribeWei: dist => cappedBribeWei(dist, input.bribeBps, input.minNetProfitWei),
  });
  if (!selection) return null;
  if (input.requireDynamicShareSweep && !selection.dynamicShareSweep) {
    return null;
  }
  if (input.multiCycleSurvival) {
    const { primaryGrossProfitWeth, worstPrimaryAloneGasUnits, primarySingleInput } =
      input.multiCycleSurvival;
    const effectiveMinNetWei = input.minNetProfitWei > 0n ? input.minNetProfitWei : 1n;
    const minBribeDist = shareBps > 0n ? (9_999n + shareBps) / shareBps : 1n;
    const reqDist =
      effectiveMinNetWei + 1n >= minBribeDist ? effectiveMinNetWei + 1n : minBribeDist;
    if (primaryGrossProfitWeth < worstPrimaryAloneGasUnits * input.nextBaseFee + reqDist) {
      return null;
    }
    if (primarySingleInput) {
      const singlePlan = planWethPayment({
        ...primarySingleInput,
        nextBaseFee: input.nextBaseFee,
        minNetProfitWei: input.minNetProfitWei,
      });
      if (
        singlePlan &&
        (selection.coinbaseBidWei <= singlePlan.coinbaseBidWei ||
          selection.expectedNetProfitWei < singlePlan.expectedNetProfitWei)
      ) {
        return null;
      }
    }
  }
  return Object.freeze({ ...selection, input: Object.freeze({ ...input }) });
}

/** Transport-neutral mapping from the approved plan to signer inputs. */
export function paymentSigningParams(plan: WethPaymentPlan | undefined, fallback: {
  bribeGasBasis: BribeGasBasis;
  bribePaymentMode: BribePaymentMode;
  nativeCoinbaseSweep: boolean;
  fastV3SweepSupported: boolean;
  dynamicShareSweepSupported?: boolean;
  preWethBalance: bigint | undefined;
}) {
  if (!plan) return fallback;
  return {
    wethPayment: plan,
    bribeGasBasis: "measured-gas" as const,
    bribePaymentMode: plan.bribeMode,
    nativeCoinbaseSweep: plan.input.nativeSweepSupported,
    fastV3SweepSupported: plan.input.fastV3SweepSupported,
    ...(plan.input.dynamicShareSweepSupported !== undefined
      ? { dynamicShareSweepSupported: plan.input.dynamicShareSweepSupported }
      : {}),
    preWethBalance: plan.input.preWethBalance,
  };
}

/** A single encoding for preview and signing, including the exact EV-approved guard. */
export function encodeWethPayment(plan: WethPaymentPlan, botvmAddress: string, ownerAddress: string) {
  const { input } = plan;
  if (plan.bribeMode === "gas-priority-fee") {
    if (input.preWethBalance === undefined || plan.minGuardProfitWeth === undefined) {
      throw new Error("missing approved WETH guard");
    }
    return buildWethProfitGuardCalldata({
      executeCalldataHex: input.executeCalldataHex,
      preWethBalance: input.preWethBalance,
      minProfitWeth: plan.minGuardProfitWeth,
    });
  }
  return buildOptimalWethSweepCalldata({
    executeCalldataHex: input.executeCalldataHex, botvmAddress, ownerAddress, useRawEntry: input.useRawEntry,
    grossProfitWeth: input.simulatedProfitWeth ?? input.grossProfitWeth,
    bribeWei: plan.coinbaseBidWei, preWethBalance: input.preWethBalance,
    nativeSweepSupported: input.nativeSweepSupported, fastV3SweepSupported: input.fastV3SweepSupported,
    dynamicShareSweepSupported: Boolean(input.dynamicShareSweepSupported && plan.dynamicShareSweep),
    dynamicShareParams: plan.dynamicShareSweep,
  });
}

export type ExecutionPaymentInput = WethPaymentInput & { readonly profitToken: string };

export interface ExecutionPayment {
  readonly wethPayment?: WethPaymentPlan;
  readonly bribeMode: BribePaymentMode;
  readonly totalGasUsed: bigint;
  readonly baseGasCostWei: bigint;
  readonly coinbaseBidWei: bigint;
  readonly expectedNetProfitWei: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

/** Takes a validated valuation and final gas observation. It never performs RPC or signs. */
export function planExecutionPayment(input: ExecutionPaymentInput): ExecutionPayment | null {
  if (input.bribeBps < 0n || input.bribeBps > 10_000n) throw new Error("invalid bribe bps");
  if (input.rawSwapGasUsed <= 0n || input.nextBaseFee <= 0n || input.grossProfitWeth <= 0n ||
      input.minNetProfitWei < 0n || (input.walletFloorWei ?? 0n) < 0n) return null;
  if (input.profitToken.toLowerCase() === ADDR.WETH.toLowerCase()) {
    const wethPayment = planWethPayment(input);
    if (!wethPayment) return null;
    const { bribeMode, totalGasUsed, baseGasCostWei, coinbaseBidWei, expectedNetProfitWei, maxPriorityFeePerGas } = wethPayment;
    return { wethPayment, bribeMode, totalGasUsed, baseGasCostWei, coinbaseBidWei, expectedNetProfitWei, maxPriorityFeePerGas };
  }
  const { rawSwapGasUsed: totalGasUsed, nextBaseFee, grossProfitWeth, minNetProfitWei, walletBalance } = input;
  const baseGasCostWei = totalGasUsed * nextBaseFee;
  const bribeWei = cappedBribeWei(grossProfitWeth - baseGasCostWei, input.bribeBps, minNetProfitWei);
  if (bribeWei <= 0n) return null;
  try {
    const fees = computeSubmissionFees({
      measuredGasUsed: totalGasUsed, targetBaseFee: nextBaseFee, bribeWei, walletBalance,
      basis: "measured-gas", paymentMode: "gas-priority-fee", expectedProfitEth: grossProfitWeth,
    });
    const expectedNetProfitWei = grossProfitWeth - baseGasCostWei - fees.estimatedBribeWei;
    if (fees.priorityFee <= 0n || expectedNetProfitWei < minNetProfitWei ||
        walletBalance < fees.worstGasCostWei + (input.walletFloorWei ?? BRIBE_WALLET_RESERVE)) return null;
    return {
      bribeMode: "gas-priority-fee", totalGasUsed, baseGasCostWei,
      coinbaseBidWei: fees.estimatedBribeWei, expectedNetProfitWei, maxPriorityFeePerGas: fees.priorityFee,
    };
  } catch {
    return null;
  }
}
