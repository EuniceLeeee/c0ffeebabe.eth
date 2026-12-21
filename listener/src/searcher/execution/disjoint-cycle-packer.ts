import {
  bytesToHex,
  encodeProfitDeltaGuardV4,
  encodeTrySubscriptsV4,
} from "../../encoder.js";
import {
  DYNAMIC_WETH_SWEEP_GAS_OVERHEAD,
  decodeBotVmExecuteScript,
  unwrapTopLevelProfitDeltaGuard,
  type WethSweepEncodingMode,
} from "../../shared/coinbase-bribe.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  canUseRawExecuteCalldata,
} from "../../shared/executor/botvm-executor.js";
import {
  encodeWethPayment,
  type WethPaymentInput,
  type WethPaymentPlan,
} from "../../shared/submission-fees.js";
import { stateResourceSetsOverlap } from "../venues/route-state-resources.js";
import {
  settleVerifiedExecution,
  type SettledExecutionDecision,
} from "./execution-settlement.js";

const WETH_LOWER = ADDR.WETH.toLowerCase();

export const MAX_PACKED_DISJOINT_CYCLES = 4;
export const MAX_PACKED_TOTAL_INNER_GAS = 8_000_000n;
const MAX_SUBSCRIPT_GAS_CAP = 15_000_000n;
const MIN_PRIMARY_SUBSCRIPT_GAS_CAP = 100_000n;
const MIN_SECONDARY_SUBSCRIPT_GAS_CAP = 80_000n;
/** Worst-case 0x17 post-hook pre-refund gas reserve (covers WETH.withdraw + cold/empty coinbase NEWACCOUNT 25k + CALLVALUE + owner sweep + EIP-150 1/64 retention). */
const WORST_CASE_0X17_POST_HOOK_GAS = 68_000n;
/** Cold-vs-warm inner gas allowance when preRefundInnerGasUsed came from a multi-trial SolverBatchProbe instead of standalone tx measurement. */
const BATCH_PROBE_COLD_INNER_ALLOWANCE = 20_000n;
/** Per-child 0x16 TRY_SUBSCRIPT dispatch + calldata-to-memory copy overhead. */
const PER_SUBSCRIPT_DISPATCH_OVERHEAD = 8_000n;

export type MultiCyclePackingMode = "off" | "on";

export function parseMultiCyclePackingMode(
  raw: string | undefined = process.env.SEARCHER_MULTI_CYCLE_PACKING,
): MultiCyclePackingMode {
  if (raw === undefined || raw.trim() === "") return "off";
  const norm = raw.trim().toLowerCase();
  if (norm === "on" || norm === "1" || norm === "true") return "on";
  if (norm === "off" || norm === "0" || norm === "false") return "off";
  throw new Error(
    `invalid SEARCHER_MULTI_CYCLE_PACKING=${JSON.stringify(raw)} (expected off or on)`,
  );
}

export function isMultiCyclePackingEnabled(
  raw: string | undefined = process.env.SEARCHER_MULTI_CYCLE_PACKING,
): boolean {
  return parseMultiCyclePackingMode(raw) === "on";
}

export interface PackableCycleCandidate<TMeta = unknown> {
  readonly cycleIndex: number;
  readonly edgeIds: readonly string[];
  readonly conflictResources: readonly string[];
  readonly profitToken: string;
  readonly amountInWeth: bigint;
  readonly grossProfitWeth: bigint;
  readonly estNetWei: bigint;
  readonly gasUsed: bigint;
  readonly preRefundInnerGasUsed?: bigint;
  readonly standaloneTxGasMeasured?: boolean;
  readonly executeCalldataHex: string;
  readonly meta?: TMeta;
}

export interface PackedSubscriptChild {
  readonly gasLimit: number;
  readonly script: Uint8Array;
  readonly estimatedInnerGas: bigint;
}

export interface PackedMultiCyclePayload<TMeta = unknown> {
  readonly selected: readonly PackableCycleCandidate<TMeta>[];
  readonly children: readonly PackedSubscriptChild[];
  readonly packedScript: Uint8Array;
  readonly packedScriptHex: string;
  readonly packedExecuteCalldataHex: string;
  readonly mergedEdgeIds: readonly string[];
  readonly totalAmountInWeth: bigint;
  readonly secondaryExtraOogBurn: bigint;
}

export function computeTxIntrinsicGas(calldataHex: string): bigint {
  const clean =
    calldataHex.startsWith("0x") || calldataHex.startsWith("0X")
      ? calldataHex.slice(2)
      : calldataHex;
  const byteLen = Math.floor(clean.length / 2);
  let zeroBytes = 0;
  let nonZeroBytes = 0;
  for (let i = 0; i < byteLen; i++) {
    if (clean[i * 2] === "0" && clean[i * 2 + 1] === "0") zeroBytes++;
    else nonZeroBytes++;
  }
  return 21_000n + BigInt(zeroBytes * 4 + nonZeroBytes * 16);
}

export function estimateCandidateInnerGas(cand: PackableCycleCandidate): bigint {
  if (cand.preRefundInnerGasUsed !== undefined && cand.preRefundInnerGasUsed > 0n) {
    return cand.standaloneTxGasMeasured
      ? cand.preRefundInnerGasUsed
      : cand.preRefundInnerGasUsed + BATCH_PROBE_COLD_INNER_ALLOWANCE;
  }
  const intrinsic = computeTxIntrinsicGas(cand.executeCalldataHex);
  if (cand.standaloneTxGasMeasured) {
    const netExec = cand.gasUsed > intrinsic ? cand.gasUsed - intrinsic : cand.gasUsed;
    return (netExec * 5n + 3n) / 4n;
  }
  return cand.gasUsed > 21_000n ? cand.gasUsed - 21_000n : cand.gasUsed;
}

export function computeChildSubscriptGasLimit(innerGas: bigint, isPrimary: boolean): number {
  const safeInner = innerGas > 0n ? innerGas : MIN_SECONDARY_SUBSCRIPT_GAS_CAP;
  const padded = isPrimary
    ? (safeInner * 125n) / 100n + 35_000n
    : (safeInner * 120n) / 100n + 25_000n;
  const floor = isPrimary ? MIN_PRIMARY_SUBSCRIPT_GAS_CAP : MIN_SECONDARY_SUBSCRIPT_GAS_CAP;
  const clamped =
    padded < floor ? floor : padded > MAX_SUBSCRIPT_GAS_CAP ? MAX_SUBSCRIPT_GAS_CAP : padded;
  return Number(clamped);
}

/**
 * Ensures a child script inside `0x16 TRY_SUBSCRIPT` carries its own local
 * `0x15(ADDR.WETH, 1n)` profit-delta guard so any negative-delta / zero-profit
 * child rolls back locally without consuming primary cycle WETH profit.
 */
export function ensureChildWethProfitDeltaGuard(executeCalldataHex: string): Uint8Array {
  const origScript = decodeBotVmExecuteScript(executeCalldataHex);
  const unwrapped = unwrapTopLevelProfitDeltaGuard(origScript, ADDR.WETH);
  return encodeProfitDeltaGuardV4(
    ADDR.WETH,
    1n,
    unwrapped ? unwrapped.innerScript : origScript,
  );
}

/**
 * Zero-overhead greedy selection of 2..4 pool-disjoint WETH cycles sorted by `estNetWei` desc.
 * Returns `null` immediately (`0 ms`, no EVM/RPC work) unless `multiCyclePackingEnabled`,
 * `v5DynamicSweep`, and `v4TrySubscripts` are all true and >= 2 disjoint profitable WETH cycles exist.
 */
export function selectDisjointWethCycles<TMeta = unknown>(input: {
  readonly multiCyclePackingEnabled: boolean;
  readonly v5DynamicSweep: boolean;
  readonly v4TrySubscripts: boolean;
  readonly candidates: readonly PackableCycleCandidate<TMeta>[];
  readonly primaryCycleIndex?: number;
}): readonly PackableCycleCandidate<TMeta>[] | null {
  if (
    !input.multiCyclePackingEnabled ||
    !input.v5DynamicSweep ||
    !input.v4TrySubscripts ||
    input.candidates.length < 2
  ) {
    return null;
  }

  // Deduplicate by cycleIndex, keeping the highest-estNetWei winner per cycle.
  const bestByCycle = new Map<number, PackableCycleCandidate<TMeta>>();
  for (const cand of input.candidates) {
    if (
      cand.profitToken.toLowerCase() !== WETH_LOWER ||
      cand.grossProfitWeth <= 0n ||
      cand.estNetWei <= 0n ||
      cand.conflictResources.length === 0
    ) {
      continue;
    }
    const prev = bestByCycle.get(cand.cycleIndex);
    if (
      !prev ||
      cand.estNetWei > prev.estNetWei ||
      (cand.estNetWei === prev.estNetWei && cand.grossProfitWeth > prev.grossProfitWeth)
    ) {
      bestByCycle.set(cand.cycleIndex, cand);
    }
  }
  if (bestByCycle.size < 2) return null;

  const sorted = [...bestByCycle.values()].sort((a, b) => {
    if (
      input.primaryCycleIndex !== undefined &&
      (a.cycleIndex === input.primaryCycleIndex) !== (b.cycleIndex === input.primaryCycleIndex)
    ) {
      return a.cycleIndex === input.primaryCycleIndex ? -1 : 1;
    }
    if (b.estNetWei !== a.estNetWei) return b.estNetWei > a.estNetWei ? 1 : -1;
    if (b.grossProfitWeth !== a.grossProfitWeth) return b.grossProfitWeth > a.grossProfitWeth ? 1 : -1;
    return a.cycleIndex - b.cycleIndex;
  });

  const primary = sorted[0]!;
  if (
    input.primaryCycleIndex !== undefined &&
    primary.cycleIndex !== input.primaryCycleIndex
  ) {
    return null;
  }
  let totalInnerGas = estimateCandidateInnerGas(primary);
  if (totalInnerGas <= 0n || totalInnerGas > MAX_PACKED_TOTAL_INNER_GAS) {
    return null;
  }

  const selected: PackableCycleCandidate<TMeta>[] = [primary];
  const claimedResources: string[] = [...primary.conflictResources];

  for (let i = 1; i < sorted.length && selected.length < MAX_PACKED_DISJOINT_CYCLES; i++) {
    const cand = sorted[i]!;
    if (stateResourceSetsOverlap(claimedResources, cand.conflictResources)) {
      continue;
    }
    const candInnerGas = estimateCandidateInnerGas(cand);
    if (candInnerGas <= 0n || totalInnerGas + candInnerGas > MAX_PACKED_TOTAL_INNER_GAS) {
      continue;
    }
    selected.push(cand);
    claimedResources.push(...cand.conflictResources);
    totalInnerGas += candInnerGas;
  }

  return selected.length >= 2 ? selected : null;
}

export function buildPackedMultiCyclePayload<TMeta = unknown>(
  selected: readonly PackableCycleCandidate<TMeta>[],
  preferRawEntry = true,
): PackedMultiCyclePayload<TMeta> {
  if (selected.length < 2) {
    throw new Error("buildPackedMultiCyclePayload requires >= 2 disjoint cycles");
  }
  const children: PackedSubscriptChild[] = [];
  const mergedEdgeIds: string[] = [];
  const seenEdges = new Set<string>();
  let totalAmountInWeth = 0n;
  let secondaryExtraOogBurn = 0n;

  for (let i = 0; i < selected.length; i++) {
    const cand = selected[i]!;
    const estimatedInnerGas = estimateCandidateInnerGas(cand);
    const gasLimit = computeChildSubscriptGasLimit(estimatedInnerGas, i === 0);
    const script = ensureChildWethProfitDeltaGuard(cand.executeCalldataHex);
    children.push({ gasLimit, script, estimatedInnerGas });
    totalAmountInWeth += cand.amountInWeth;
    if (i > 0) {
      const capBig = BigInt(gasLimit);
      if (capBig > estimatedInnerGas) {
        secondaryExtraOogBurn += capBig - estimatedInnerGas;
      }
    }
    for (const eid of cand.edgeIds) {
      if (!seenEdges.has(eid)) {
        seenEdges.add(eid);
        mergedEdgeIds.push(eid);
      }
    }
  }

  // `0x16` groups wrapped in outer `0x15(ADDR.WETH, 1n)`; `0x17` automatically strips the outer `0x15`!
  const packedScript = encodeTrySubscriptsV4(
    ADDR.WETH,
    1n,
    children.map(({ gasLimit, script }) => ({ gasLimit, script })),
  );
  const packedScriptHex = bytesToHex(packedScript);
  const packedExecuteCalldataHex =
    preferRawEntry && canUseRawExecuteCalldata(packedScript)
      ? buildRawExecuteCalldata(packedScript)
      : buildExecuteCalldata(packedScript);

  return {
    selected,
    children,
    packedScript,
    packedScriptHex,
    packedExecuteCalldataHex,
    mergedEdgeIds,
    totalAmountInWeth,
    secondaryExtraOogBurn,
  };
}

export interface EvaluatePackedMultiCycleInput<TMeta = unknown> {
  readonly payload: PackedMultiCyclePayload<TMeta>;
  readonly packedGrossWeth: bigint;
  readonly packedBilledTxGas: bigint;
  readonly packedPreRefundInnerGas?: bigint;
  readonly preWethBalance?: bigint;
  readonly primarySingleBidWei: bigint;
  readonly primarySingleNetWei: bigint;
  readonly nextBaseFee: bigint;
  readonly minNetProfitWei: bigint;
  readonly bribeBps: bigint;
  readonly walletBalance: bigint;
  readonly walletFloorWei?: bigint;
  readonly executorAddress: string;
  readonly ownerAddress: string;
  readonly nativeSweepSupported: boolean;
  readonly fastV3SweepSupported: boolean;
  readonly useRawEntry?: boolean;
  readonly primarySingleInput?: WethPaymentInput;
}

export interface EvaluatedPackedMultiCycleResult<TMeta = unknown> {
  readonly payload: PackedMultiCyclePayload<TMeta>;
  readonly decision: SettledExecutionDecision;
  readonly wethPayment: WethPaymentPlan;
  readonly sweepCalldataHex: string;
  readonly sweepMode: WethSweepEncodingMode;
  readonly safePackedRawSwapGas: bigint;
  readonly secondaryEvaporableRefund: bigint;
  readonly resolvedPreRefundInnerGas: bigint;
}

/**
 * Enforces all 3 C4 multi-cycle packing safety gates on the jointly simulated payload:
 *   1. `safePackedRawSwapGas` accounts for `secondaryEvaporableRefund` (if secondary reverts and
 *      loses its EIP-3529 SSTORE refund) AND outer `1.3x` `tx.gasLimit` OOG survival headroom.
 *   2. Primary cycle 1 standalone gross profit covers `(safePackedRawSwapGas + DYNAMIC_WETH_SWEEP_GAS_OVERHEAD + secondaryExtraOogBurn) * nextBaseFee + minNetProfitWei`
 *      so if secondary cycles revert early OR exhaust their child `gasLimit` on-chain, primary cycle 1 NEVER reverts `"0x17"`.
 *   3. Strict Pareto gain: `packedGrossWeth > primary.grossProfitWeth`, `packedBid > primarySingleBidWei`,
 *      and `packedNet >= primarySingleNetWei`.
 */
export function evaluatePackedMultiCycleSettlement<TMeta = unknown>(
  input: EvaluatePackedMultiCycleInput<TMeta>,
): EvaluatedPackedMultiCycleResult<TMeta> | null {
  const {
    payload,
    packedGrossWeth,
    packedBilledTxGas,
    preWethBalance,
    primarySingleBidWei,
    primarySingleNetWei,
    nextBaseFee,
    minNetProfitWei,
    bribeBps,
    walletBalance,
    walletFloorWei,
    executorAddress,
    ownerAddress,
    nativeSweepSupported,
    fastV3SweepSupported,
    useRawEntry,
    primarySingleInput,
  } = input;

  if (packedGrossWeth <= 0n || packedBilledTxGas <= 0n || nextBaseFee <= 0n) {
    return null;
  }
  const primary = payload.selected[0]!;

  // Early check of Gate 3 gross requirement before settlement math.
  if (packedGrossWeth <= primary.grossProfitWeth) {
    return null;
  }

  const packedIntrinsicGas = computeTxIntrinsicGas(payload.packedExecuteCalldataHex);
  const fallbackChildInnerSum =
    payload.children.reduce((acc, ch) => acc + ch.estimatedInnerGas, 0n) +
    BigInt(payload.children.length) * PER_SUBSCRIPT_DISPATCH_OVERHEAD;
  // EIP-3529 caps SSTORE refunds at 20% of pre-refund tx gas, so when preRefundInnerGas is
  // unavailable (remote eth_simulateV1), bound pre-refund tx gas conservatively via ceil(billed * 5 / 4).
  const eip3529UpperTxGas = (packedBilledTxGas * 5n + 3n) / 4n;
  const maxExecFromBilled =
    eip3529UpperTxGas > packedIntrinsicGas ? eip3529UpperTxGas - packedIntrinsicGas : 0n;
  const resolvedPreRefundInnerGas =
    input.packedPreRefundInnerGas !== undefined && input.packedPreRefundInnerGas > 0n
      ? input.packedPreRefundInnerGas
      : fallbackChildInnerSum > maxExecFromBilled
        ? fallbackChildInnerSum
        : maxExecFromBilled;

  const packedPreRefundTxGas = packedIntrinsicGas + resolvedPreRefundInnerGas;
  const jointRealizedRefund =
    packedPreRefundTxGas > packedBilledTxGas ? packedPreRefundTxGas - packedBilledTxGas : 0n;

  let primaryRefund = 0n;
  if (
    primary.standaloneTxGasMeasured &&
    primary.preRefundInnerGasUsed !== undefined &&
    primary.preRefundInnerGasUsed > 0n
  ) {
    const primaryPreRefundTxGas =
      computeTxIntrinsicGas(primary.executeCalldataHex) + primary.preRefundInnerGasUsed;
    if (primaryPreRefundTxGas > primary.gasUsed) {
      primaryRefund = primaryPreRefundTxGas - primary.gasUsed;
    }
  }

  // Gate 1: Protect against secondary EIP-3529 refund evaporation + ensure 1.3x outer gasLimit OOG headroom.
  const secondaryEvaporableRefund =
    jointRealizedRefund > primaryRefund ? jointRealizedRefund - primaryRefund : 0n;
  const baseSafeRawSwapGas = packedBilledTxGas + secondaryEvaporableRefund;
  const primaryPeakInner = payload.children[0]!.estimatedInnerGas + PER_SUBSCRIPT_DISPATCH_OVERHEAD;
  const secondaryCapsSum = payload.children
    .slice(1)
    .reduce((acc, ch) => acc + BigInt(ch.gasLimit) + PER_SUBSCRIPT_DISPATCH_OVERHEAD, 0n);
  const worstOogByDelta =
    packedPreRefundTxGas + payload.secondaryExtraOogBurn + WORST_CASE_0X17_POST_HOOK_GAS;
  const worstOogByCaps =
    packedIntrinsicGas + primaryPeakInner + secondaryCapsSum + WORST_CASE_0X17_POST_HOOK_GAS;
  const worstOogOuterGasNeeded =
    worstOogByCaps > worstOogByDelta ? worstOogByCaps : worstOogByDelta;
  const oogSafeTotalFloor = (worstOogOuterGasNeeded * 10n + 12n) / 13n;
  const minRawSwapForOogHeadroom =
    oogSafeTotalFloor > DYNAMIC_WETH_SWEEP_GAS_OVERHEAD
      ? oogSafeTotalFloor - DYNAMIC_WETH_SWEEP_GAS_OVERHEAD
      : 0n;
  const safePackedRawSwapGas =
    baseSafeRawSwapGas >= minRawSwapForOogHeadroom
      ? baseSafeRawSwapGas
      : minRawSwapForOogHeadroom;

  // Gate 2: Primary cycle 1 standalone profit must survive BOTH early secondary revert AND full secondary gasLimit OOG burn!
  const effectiveMinNetWei = minNetProfitWei > 0n ? minNetProfitWei : 1n;
  const worstExtraInnerInOog =
    primaryPeakInner + secondaryCapsSum > resolvedPreRefundInnerGas
      ? primaryPeakInner + secondaryCapsSum - resolvedPreRefundInnerGas
      : payload.secondaryExtraOogBurn;
  const effectiveExtraOogBurn =
    worstExtraInnerInOog > payload.secondaryExtraOogBurn
      ? worstExtraInnerInOog
      : payload.secondaryExtraOogBurn;
  const worstPrimaryAloneGasUnits =
    safePackedRawSwapGas + DYNAMIC_WETH_SWEEP_GAS_OVERHEAD + effectiveExtraOogBurn;
  const minPrimaryRequiredGrossWei =
    worstPrimaryAloneGasUnits * nextBaseFee + effectiveMinNetWei + 1n;
  if (primary.grossProfitWeth < minPrimaryRequiredGrossWei) {
    return null;
  }

  const decision = settleVerifiedExecution({
    profitToken: ADDR.WETH,
    rawSwapGasUsed: safePackedRawSwapGas,
    preRefundInnerGasUsed: resolvedPreRefundInnerGas,
    nextBaseFee,
    grossProfitWeth: packedGrossWeth,
    minNetProfitWei,
    bribeBps,
    walletBalance,
    ...(walletFloorWei !== undefined ? { walletFloorWei } : {}),
    ...(preWethBalance !== undefined ? { preWethBalance } : {}),
    executeCalldataHex: payload.packedExecuteCalldataHex,
    nativeSweepSupported,
    fastV3SweepSupported,
    dynamicShareSweepSupported: true,
    preferDynamicShareSweep: true,
    allowPriorityFeeAutoSelect: false,
    requireDynamicShareSweep: true,
    multiCycleSurvival: Object.freeze({
      primaryGrossProfitWeth: primary.grossProfitWeth,
      worstPrimaryAloneGasUnits,
      ...(primarySingleInput !== undefined ? { primarySingleInput } : {}),
    }),
    ...(useRawEntry !== undefined ? { useRawEntry } : {}),
  });
  if (!decision || !decision.wethPayment || !decision.wethPayment.dynamicShareSweep) {
    return null;
  }

  // Gate 3: Strict Pareto gain (packedGross > primary.gross, packedBid > primarySingleBid, packedNet >= primarySingleNet).
  if (
    decision.coinbaseBidWei <= primarySingleBidWei ||
    decision.expectedNetProfitWei < primarySingleNetWei
  ) {
    return null;
  }

  const sweep = encodeWethPayment(decision.wethPayment, executorAddress, ownerAddress);
  if (sweep.mode !== "v5-dynamic-0x17") {
    return null;
  }

  return {
    payload,
    decision,
    wethPayment: decision.wethPayment,
    sweepCalldataHex: sweep.calldataHex,
    sweepMode: sweep.mode,
    safePackedRawSwapGas,
    secondaryEvaporableRefund,
    resolvedPreRefundInnerGas,
  };
}
