import { randomUUID } from "node:crypto";
import { ethers } from "ethers";
import { submitBundle, submitMevShareBundle, submitStandaloneBundle } from "../../submitter.js";
import type { SubmitResult } from "../../types.js";
import type { BuilderEvidenceSink } from "../../shared/builder-observations.js";
import { paymentSigningParams, type BribeGasBasis, type WethPaymentPlan } from "../../shared/submission-fees.js";
import type { BribePaymentMode } from "../../shared/coinbase-bribe.js";
import { positiveGrossProfitBid, resolveProfitMode, type ProfitMode } from "../../shared/profit-mode.js";

export interface BundleSubmission {
  profitMode?: ProfitMode;
  profitToken?: string;
  victimTxHash: string;
  victimRawTx?: string;
  mode?: "victim-bundle" | "hash-only" | "standalone";
  backrunCalldata: string;
  targetBlock: number;
  expectedProfit: bigint;
  /** Expected profit valued in ETH wei (for sizing the proposer bribe). */
  expectedProfitEth?: bigint;
  /** Fraction of the mode's profit basis to pay as priority-fee bribe, in bps. */
  bribeBps?: number;
  /** EV-approved bid; an expected payment when bribeGasBasis is measured-gas. */
  bribeWei?: bigint;
  /** Exact EIP-1559 base fee for targetBlock, shared with the EV calculation. */
  maxBaseFeePerGas?: bigint;
  gasUsed?: bigint | number;
  /** Optional per-bundle bribe payment mode override (e.g. from shared `selectOptimalWethBribeMode`). */
  bribePaymentMode?: BribePaymentMode;
  /** Exact source-block pre-execution WETH balance on BotVM for zero-tear BotVM v3 `0x12` Fast WETH Sweep or `0x08` guard. */
  preWethBalance?: bigint;
  wethPayment?: WethPaymentPlan;
  /** Whether the target BotVM supports BotVM v3 `0x12` Fast WETH Sweep. */
  fastV3SweepSupported?: boolean;
  /** Standing-position safety state, carried from the searcher's S2 guard. The router refuses to
   *  broadcast a standing-position bundle that is not authorized (defense-in-depth behind the
   *  pre-submit guard). Absent => no standing position => never blocked. */
  safety?: { leavesStandingPosition: boolean; authorized: boolean };
}

export interface BundleRouter {
  submit(bundle: BundleSubmission): Promise<SubmitResult[]>;
}

export function standingPositionSafetyReject(bundle: BundleSubmission): SubmitResult | null {
  if (bundle.safety && bundle.safety.leavesStandingPosition && !bundle.safety.authorized) {
    return { builder: "safety-reject", accepted: false, error: "standing_position_unauthorized" };
  }
  return null;
}

export function productionEconomicsSafetyReject(
  bundle: BundleSubmission,
): SubmitResult | null {
  const profitMode = resolveProfitMode(bundle.profitMode);
  if (profitMode === "positive-gross-profit" &&
      (bundle.mode !== "standalone" || bundle.safety?.leavesStandingPosition)) {
    return { builder: "economics-reject", accepted: false, error: "gross_profit_requires_atomic_standalone" };
  }
  const gasUsed = typeof bundle.gasUsed === "bigint"
    ? bundle.gasUsed
    : Number.isSafeInteger(bundle.gasUsed) && Number(bundle.gasUsed) > 0
      ? BigInt(bundle.gasUsed!)
      : 0n;
  if (gasUsed <= 0n || gasUsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { builder: "economics-reject", accepted: false, error: "missing_measured_gas" };
  }
  if (bundle.maxBaseFeePerGas === undefined || bundle.maxBaseFeePerGas <= 0n) {
    return { builder: "economics-reject", accepted: false, error: "missing_target_base_fee" };
  }
  if (bundle.bribeWei === undefined || bundle.bribeWei < 0n) {
    return { builder: "economics-reject", accepted: false, error: "missing_absolute_bribe_budget" };
  }
  if (bundle.expectedProfitEth === undefined || bundle.expectedProfitEth <= 0n) {
    return { builder: "economics-reject", accepted: false, error: "missing_expected_profit_eth" };
  }
  if (profitMode === "positive-gross-profit") {
    if (bundle.expectedProfit <= 0n || bundle.bribeWei !== positiveGrossProfitBid(bundle.expectedProfitEth)) {
      return { builder: "economics-reject", accepted: false, error: "gross_profit_requires_99pct_positive_bid" };
    }
  } else if (
    bundle.expectedProfitEth <=
      bundle.maxBaseFeePerGas * gasUsed + bundle.bribeWei
  ) {
    return { builder: "economics-reject", accepted: false, error: "non_positive_ev_budget" };
  }
  return null;
}

export class DryRunBundleRouter implements BundleRouter {
  submissions: BundleSubmission[] = [];

  constructor(
    private readonly botvmAddress?: string,
    private readonly defaultGasUsed = 12_000_000,
    private readonly enforceProductionEconomics = false,
  ) {}

  async submit(bundle: BundleSubmission): Promise<SubmitResult[]> {
    const safetyReject = standingPositionSafetyReject(bundle);
    if (safetyReject) return [safetyReject];
    if (this.enforceProductionEconomics) {
      const economicsReject = productionEconomicsSafetyReject(bundle);
      if (economicsReject) return [economicsReject];
    }
    this.submissions.push(bundle);
    return [{
      builder: "dry-run",
      accepted: false,
      backrunTxHash: dryRunSubmissionId(bundle, this.botvmAddress, this.defaultGasUsed),
      error: "dry-run-unsigned",
    }];
  }
}

export function dryRunSubmissionId(
  bundle: BundleSubmission,
  botvmAddress?: string,
  defaultGasUsed = 12_000_000,
): string {
  const gasUsed = typeof bundle.gasUsed === "bigint"
    ? bundle.gasUsed
    : BigInt(Math.ceil(bundle.gasUsed ?? defaultGasUsed));
  const unsigned = JSON.stringify({
    schema: "dry-run-unsigned-v1",
    bribePaymentMode: bundle.bribePaymentMode,
    preWethBalance: bundle.preWethBalance?.toString(),
    minGuardProfitWeth: bundle.wethPayment?.minGuardProfitWeth?.toString(),
    to: botvmAddress?.toLowerCase() ?? null,
    data: bundle.backrunCalldata,
    gasLimit: ((gasUsed * 13n + 9n) / 10n).toString(),
    targetBlock: bundle.targetBlock,
    mode: bundle.mode ?? null,
    victimTxHash: bundle.victimTxHash,
    victimRawTx: bundle.victimRawTx ?? null,
    expectedProfit: bundle.expectedProfit.toString(),
    expectedProfitEth: bundle.expectedProfitEth?.toString() ?? null,
    bribeBps: bundle.bribeBps ?? null,
    bribeWei: bundle.bribeWei?.toString() ?? null,
    maxBaseFeePerGas: bundle.maxBaseFeePerGas?.toString() ?? null,
    safety: bundle.safety ?? null,
    ...(bundle.profitMode === "positive-gross-profit" ? { profitMode: bundle.profitMode } : {}),
  });
  return ethers.id(unsigned);
}

interface StandaloneReplacementSlot {
  replacementUuid: string;
  nonce?: number;
  walletBalance?: bigint;
  bestBribeWei: bigint | null;
  chain: Promise<void>;
}

export class ProductionBundleRouter implements BundleRouter {
  private readonly standaloneTargetSlots = new Map<number, StandaloneReplacementSlot>();

  constructor(
    private readonly wallet: ethers.Wallet,
    private readonly provider: ethers.JsonRpcProvider,
    private readonly botvmAddress: string,
    private readonly evidence?: BuilderEvidenceSink,
    private readonly bribeGasBasis: BribeGasBasis = "gas-limit",
    private readonly bribePaymentMode: BribePaymentMode = "gas-priority-fee",
    private readonly nativeCoinbaseSweep = false,
    private readonly fastV3SweepSupported = false,
  ) {}

  private getOrCreateStandaloneSlot(targetBlock: number): StandaloneReplacementSlot {
    for (const block of this.standaloneTargetSlots.keys()) {
      if (block < targetBlock - 4) {
        this.standaloneTargetSlots.delete(block);
      }
    }
    let slot = this.standaloneTargetSlots.get(targetBlock);
    if (!slot) {
      slot = {
        replacementUuid: randomUUID(),
        bestBribeWei: null,
        chain: Promise.resolve(),
      };
      this.standaloneTargetSlots.set(targetBlock, slot);
    }
    return slot;
  }

  private async submitSerializedStandalone(
    bundle: BundleSubmission,
    gasUsed: number,
    bribe: {
      bribeGasBasis: BribeGasBasis;
      bribePaymentMode: BribePaymentMode;
      nativeCoinbaseSweep: boolean;
      fastV3SweepSupported: boolean;
      preWethBalance: bigint | undefined;
      wethPayment?: WethPaymentPlan;
      profitToken: string | undefined;
      expectedProfit: bigint;
      expectedProfitEth: bigint | undefined;
      evidence: BuilderEvidenceSink | undefined;
      bribeWei: bigint;
      maxBaseFeePerGas: bigint;
    },
  ): Promise<SubmitResult[]> {
    const slot = this.getOrCreateStandaloneSlot(bundle.targetBlock);
    const run = slot.chain.then(async (): Promise<SubmitResult[]> => {
      if (slot.bestBribeWei !== null && bundle.bribeWei! <= slot.bestBribeWei) {
        return [{
          builder: "replacement-gate",
          accepted: false,
          error: "replacement_bribe_not_higher",
        }];
      }
      let signedCtx: { readonly nonce: number; readonly walletBalance: bigint } | undefined;
      const results = await submitStandaloneBundle({
        profitMode: bundle.profitMode,
        calldataHex: bundle.backrunCalldata,
        gasUsed,
        wallet: this.wallet,
        botvmAddress: this.botvmAddress,
        provider: this.provider,
        targetBlock: bundle.targetBlock,
        replacementUuid: slot.replacementUuid,
        ...(slot.nonce !== undefined ? { nonceOverride: slot.nonce } : {}),
        ...(slot.walletBalance !== undefined ? { walletBalanceOverride: slot.walletBalance } : {}),
        onSignedContext: (ctx) => {
          signedCtx = ctx;
        },
        ...bribe,
      });
      if (signedCtx) {
        slot.nonce = signedCtx.nonce;
        slot.walletBalance = signedCtx.walletBalance;
        if (slot.bestBribeWei === null || bundle.bribeWei! > slot.bestBribeWei) {
          slot.bestBribeWei = bundle.bribeWei!;
        }
      }
      return results;
    });
    slot.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async submit(bundle: BundleSubmission): Promise<SubmitResult[]> {
    const safetyReject = standingPositionSafetyReject(bundle);
    if (safetyReject) return [safetyReject];
    const economicsReject = productionEconomicsSafetyReject(bundle);
    if (economicsReject) return [economicsReject];
    const gasUsed = Number(bundle.gasUsed);
    const bribe = {
      ...paymentSigningParams(bundle.wethPayment, {
        bribeGasBasis: this.bribeGasBasis,
        bribePaymentMode: bundle.bribePaymentMode ?? this.bribePaymentMode,
        nativeCoinbaseSweep: this.nativeCoinbaseSweep,
        fastV3SweepSupported: Boolean(bundle.fastV3SweepSupported || this.fastV3SweepSupported),
        preWethBalance: bundle.preWethBalance,
      }),
      profitToken: bundle.profitToken,
      expectedProfit: bundle.expectedProfit,
      expectedProfitEth: bundle.expectedProfitEth,
      evidence: this.evidence,
      bribeWei: bundle.bribeWei!,
      maxBaseFeePerGas: bundle.maxBaseFeePerGas!,
    };
    let results: SubmitResult[];

    if (bundle.mode === "standalone") {
      // Mined-victim path: the victim is already included, so submit only the
      // backrun tx for the next block. Do not reference the mined tx hash in
      // mev_sendBundle. Serialize per-targetBlock submissions to safely assign
      // one nonce & replacementUuid and allow strictly higher-bribe replacement.
      results = await this.submitSerializedStandalone(bundle, gasUsed, bribe);
    } else if (bundle.victimRawTx) {
      // Primary path: have rawTx → eth_sendBundle to all builders
      // submitBundle() handles tx signing internally
      results = await submitBundle({
        victimRawTx: bundle.victimRawTx,
        calldataHex: bundle.backrunCalldata,
        gasUsed,
        wallet: this.wallet,
        botvmAddress: this.botvmAddress,
        provider: this.provider,
        targetBlock: bundle.targetBlock,
        ...bribe,
      });
    } else {
      // Secondary path: hash-only → mev_sendBundle to Flashbots relay only
      // submitMevShareBundle() handles tx signing internally
      const mevResult = await submitMevShareBundle({
        victimHash: bundle.victimTxHash,
        calldataHex: bundle.backrunCalldata,
        gasUsed,
        wallet: this.wallet,
        botvmAddress: this.botvmAddress,
        provider: this.provider,
        targetBlock: bundle.targetBlock,
        ...bribe,
      });
      results = [mevResult];
    }

    for (const result of results) {
      const status = result.receiptStatus?.toUpperCase() ?? (result.accepted ? "ACCEPTED" : "REJECTED");
      console.log(
        `[searcher/live] ${result.builder}: ${status}` +
          `${result.bundleHash ? ` bundleHash=${result.bundleHash}` : ""}` +
          `${result.error ? ` error=${result.error}` : ""}`,
      );
    }

    return results;
  }
}

export function createBundleRouter(input: {
  bribeGasBasis?: BribeGasBasis;
  bribePaymentMode?: BribePaymentMode;
  nativeCoinbaseSweep?: boolean;
  fastV3SweepSupported?: boolean;
  evidence?: BuilderEvidenceSink;
  dryRun: boolean;
  enforceDryRunEconomics?: boolean;
  wallet: ethers.Wallet | ethers.VoidSigner;
  provider: ethers.JsonRpcProvider;
  botvmAddress: string;
  defaultGasUsed: number;
}): BundleRouter {
  if (input.dryRun) {
    return new DryRunBundleRouter(
      input.botvmAddress,
      input.defaultGasUsed,
      input.enforceDryRunEconomics ?? false,
    );
  }
  if (input.wallet instanceof ethers.VoidSigner) throw new Error("live submission requires a signing wallet");
  return new ProductionBundleRouter(
      input.wallet,
      input.provider,
      input.botvmAddress,
      input.evidence,
      input.bribeGasBasis,
      input.bribePaymentMode,
      input.nativeCoinbaseSweep ?? false,
      input.fastV3SweepSupported ?? false,
    );
}
