import { ethers } from "ethers";
import { randomUUID } from "node:crypto";
import {
  classifyJsonRpcSubmissionReceipt,
  classifyTitanSubmissionReceipt,
  observedBuilderRequest,
  type BuilderEvidenceSink,
} from "./shared/builder-observations.js";
import { ADDR } from "./shared/constants/addresses.js";
import { computeSubmissionFees, encodeWethPayment, BRIBE_WALLET_RESERVE, type BribeGasBasis, type WethPaymentPlan } from "./shared/submission-fees.js";
import {
  buildOptimalWethSweepCalldata,
  buildWethProfitGuardCalldata,
  canAppendWethProfitGuard,
  canPayBribeViaCoinbase,
  COINBASE_TIPPER_ADDRESS,
  COINBASE_TIPPER_RUNTIME_HEX,
  hasTrailingWethProfitGuard,
  patchProfitDeltaGuardCalldata,
  PRIORITY_FEE_GAS_VARIANCE_BUFFER,
  type BribePaymentMode,
  type WethSweepEncodingMode,
} from "./shared/coinbase-bribe.js";
import type { SubmitResult } from "./types.js";
import { captureBoundedLiveSession, type BoundedLiveSession } from "./shared/bounded-live-session.js";
import { signEip1559TransactionFast, signFlashbotsAuthHeaderFast } from "./shared/fast-native-signer.js";
import { resolveProfitMode, type ProfitMode } from "./shared/profit-mode.js";

const verifiedTipperProviders = new WeakSet<object>();

export async function assertCoinbaseTipperDeployed(
  provider: Pick<ethers.JsonRpcProvider, "getCode">,
  tipperAddress = COINBASE_TIPPER_ADDRESS,
): Promise<void> {
  if (tipperAddress === COINBASE_TIPPER_ADDRESS && verifiedTipperProviders.has(provider)) {
    return;
  }
  const code = await provider.getCode(tipperAddress);
  if (code.toLowerCase() !== COINBASE_TIPPER_RUNTIME_HEX.toLowerCase()) {
    throw new Error(`CoinbaseTipper not deployed or code mismatch at ${tipperAddress}`);
  }
  if (tipperAddress === COINBASE_TIPPER_ADDRESS) {
    verifiedTipperProviders.add(provider);
  }
}

// ─── Builder Endpoints ─────────────────────────────────────────

export interface BuilderEndpoint {
  readonly name: string;
  readonly url: string;
  readonly endpointId?: string;
  readonly authSigner: boolean; // needs X-Flashbots-Signature
  readonly supportsCancel?: boolean; // accepts eth_cancelBundle({ replacementUuid })
  readonly supportsReplacementUuid?: boolean; // accepts replacementUuid in eth_sendBundle (default true)
  readonly supportsRevertingTxHashes?: boolean; // accepts revertingTxHashes in eth_sendBundle (default true)
}

export const DEFAULT_BUILDER_ENDPOINTS: readonly BuilderEndpoint[] = Object.freeze([
  Object.freeze({ name: "flashbots", url: "https://relay.flashbots.net", authSigner: true, supportsCancel: true }),
  Object.freeze({ name: "titan", url: "https://us.rpc.titanbuilder.xyz", endpointId: "titan-us", authSigner: false, supportsCancel: true }),
  Object.freeze({ name: "beaverbuild", url: "https://rpc.beaverbuild.org", authSigner: false, supportsCancel: true }),
  Object.freeze({ name: "bombora", url: "https://rpc.bombora.build", authSigner: false, supportsCancel: true }),
  Object.freeze({ name: "bobthebuilder", url: "https://rpc.bobthebuilder.xyz", authSigner: false, supportsCancel: false }),
  Object.freeze({ name: "buildernet", url: "https://rpc.buildernet.org", authSigner: true, supportsCancel: true }),
  Object.freeze({ name: "quasar", url: "https://rpc.quasar.win", authSigner: false, supportsCancel: false }),
  Object.freeze({ name: "eureka", url: "https://rpc.eurekabuilder.xyz", authSigner: false, supportsCancel: false }),
  Object.freeze({ name: "zeus", url: "https://rpc.zeusbuilder.xyz", authSigner: true, supportsCancel: true }),
  Object.freeze({
    name: "ethgas",
    url: "https://originator.orderflow.ethgas.com/v1",
    authSigner: false,
    supportsCancel: false,
    supportsReplacementUuid: false,
    supportsRevertingTxHashes: false,
  }),
  Object.freeze({ name: "ultrasound", url: "https://builder-rpc-us.ultrasound.money", authSigner: false, supportsCancel: true }),
  Object.freeze({
    name: "vbuilder",
    url: "https://rpc.vbuilder.xyz",
    authSigner: false,
    supportsCancel: false,
    supportsReplacementUuid: false,
  }),
  Object.freeze({ name: "boba", url: "https://boba-builder.com/searcher/bundle", authSigner: false, supportsCancel: false }),
  Object.freeze({ name: "btcs", url: "https://rpc.btcs.com", authSigner: false, supportsCancel: true }),
]);

/** Regional Titan EU builder endpoint holding EU-only PropAMM makers (`disable_cross_region_sharing = true`, e.g. Goliath / Kaliber / Jolt). */
export const TITAN_EU_BUILDER_ENDPOINT: BuilderEndpoint = Object.freeze({
  name: "titan-eu",
  url: "https://eu.rpc.titanbuilder.xyz",
  endpointId: "titan-eu",
  authSigner: false,
  supportsCancel: true,
});

export type BuilderRegion = "us" | "eu";

const TITAN_REGIONAL_EU_DEFAULT_ENDPOINT: BuilderEndpoint = Object.freeze({
  name: "titan",
  url: "https://eu.rpc.titanbuilder.xyz",
  endpointId: "titan-eu",
  authSigner: false,
  supportsCancel: true,
});

const ULTRASOUND_REGIONAL_EU_DEFAULT_ENDPOINT: BuilderEndpoint = Object.freeze({
  name: "ultrasound",
  url: "https://builder-rpc-eu.ultrasound.money",
  authSigner: false,
  supportsCancel: true,
});

export function parseBuilderRegion(
  raw: string | undefined = process.env.SEARCHER_BUILDER_REGION,
): BuilderRegion {
  if (raw === undefined || raw.trim() === "") return "us";
  const norm = raw.trim().toLowerCase();
  if (norm === "us" || norm === "eu") return norm;
  throw new Error(`invalid SEARCHER_BUILDER_REGION=${JSON.stringify(raw)} (expected us or eu)`);
}

/** Resolve regional routing for default public builders (`eu` routes `titan` & `ultrasound` to EU endpoints). */
export function getDefaultBuilderEndpoints(
  region: BuilderRegion = parseBuilderRegion(),
): readonly BuilderEndpoint[] {
  if (region !== "eu") return DEFAULT_BUILDER_ENDPOINTS;
  return Object.freeze(
    DEFAULT_BUILDER_ENDPOINTS.map((ep) =>
      ep.name === "titan"
        ? TITAN_REGIONAL_EU_DEFAULT_ENDPOINT
        : ep.name === "ultrasound"
          ? ULTRASOUND_REGIONAL_EU_DEFAULT_ENDPOINT
          : ep,
    ),
  );
}

export const ALL_KNOWN_BUILDER_ENDPOINTS: readonly BuilderEndpoint[] = Object.freeze([
  ...DEFAULT_BUILDER_ENDPOINTS,
  TITAN_EU_BUILDER_ENDPOINT,
]);

/** Default PropAMM-capable builder subset for 1-tx atomic `builder-state-stream` bundles (US / Bombora stream — 5 Bombora-confirmed builders). */
export const DEFAULT_STATE_STREAM_BUILDER_NAMES: readonly string[] = Object.freeze([
  "bombora",
  "titan",
  "buildernet",
  "quasar",
  "eureka",
]);

/**
 * Resolves the Bombora multi-builder State-Stream allowlist.
 * Keeps `DEFAULT_STATE_STREAM_BUILDER_NAMES` strictly at the 5 Bombora-confirmed builders by default,
 * while allowing explicit opt-in to `"ethgas"` via `SEARCHER_STATE_STREAM_ALLOW_ETHGAS=1`
 * (Bombora stream ONLY — NEVER `titan-eu`).
 */
export function resolveStateStreamBuilderNames(
  env?: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const sourceEnv = env ?? process.env;
  if (sourceEnv.SEARCHER_STATE_STREAM_ALLOW_ETHGAS === "1") {
    return Object.freeze([...DEFAULT_STATE_STREAM_BUILDER_NAMES, "ethgas"]);
  }
  return DEFAULT_STATE_STREAM_BUILDER_NAMES;
}

/** Direct target builder for the regional `titan-eu` PropAMM state stream (`eu.data.titanbuilder.xyz` -> `eu.rpc.titanbuilder.xyz`). */
export const DEFAULT_TITAN_EU_STREAM_BUILDER_NAMES: readonly string[] = Object.freeze([
  "titan-eu",
]);

const BUILDERS: BuilderEndpoint[] = [...DEFAULT_BUILDER_ENDPOINTS];

// ─── Bundle Submission ─────────────────────────────────────────

/**
 * Sign the backrun tx and submit [victim, backrun] bundle to all builders.
 *
 * Flow:
 *   1. Build EIP-1559 tx calling BotVM.execute(calldata)
 *   2. Sign with owner wallet
 *   3. POST eth_sendBundle to each builder in parallel
 *   4. Return per-builder results
 *
 * Bundle failure = not included in block = zero cost.
 */
export async function submitBundle(params: {
  bribeGasBasis?: BribeGasBasis;
  bribePaymentMode?: BribePaymentMode;
  nativeCoinbaseSweep?: boolean;
  fastV3SweepSupported?: boolean;
  dynamicShareSweepSupported?: boolean;
  preWethBalance?: bigint;
  wethPayment?: WethPaymentPlan;
  profitToken?: string;
  expectedProfit?: bigint;
  expectedProfitEth?: bigint;
  evidence?: BuilderEvidenceSink;
  victimRawTx: string;
  calldataHex: string;
  gasUsed: number;
  wallet: ethers.Wallet;
  botvmAddress: string;
  provider: ethers.JsonRpcProvider;
  targetBlock: number;
  bribeWei: bigint;
  maxBaseFeePerGas: bigint;
}): Promise<SubmitResult[]> {
  const {
    victimRawTx,
    calldataHex,
    gasUsed,
    wallet,
    botvmAddress,
    provider,
    targetBlock,
    bribeWei,
    maxBaseFeePerGas,
  } = params;

  // 1. Build backrun tx
  const { signedBackrunTx, backrunTxHash, gasLimit, nonce, liveSession, submissionId } = await buildSignedBackrunTx({
    evidence: params.evidence, bribeGasBasis: params.bribeGasBasis, bribePaymentMode: params.bribePaymentMode,
    nativeCoinbaseSweep: params.nativeCoinbaseSweep,
    fastV3SweepSupported: params.fastV3SweepSupported,
    ...(params.dynamicShareSweepSupported !== undefined
      ? { dynamicShareSweepSupported: params.dynamicShareSweepSupported }
      : {}),
    preWethBalance: params.preWethBalance,
    wethPayment: params.wethPayment,
    profitToken: params.profitToken, expectedProfit: params.expectedProfit, expectedProfitEth: params.expectedProfitEth,
    calldataHex,
    gasUsed,
    wallet,
    botvmAddress,
    provider,
    bribeWei,
    maxBaseFeePerGas,
    targetBlock,
    submissionMode: "victim",
  });

  const ts = new Date().toISOString();
  console.log(`[${ts}] Bundle constructed:`);
  console.log(`  target block: ${targetBlock}`);
  console.log(`  backrun to:   ${botvmAddress}`);
  console.log(`  gasLimit:     ${gasLimit}`);
  console.log(`  nonce:        ${nonce}`);

  // 2. Bundle payload (Flashbots-compatible format)
  const bundleParams = {
    txs: [victimRawTx, signedBackrunTx],
    blockNumber: `0x${targetBlock.toString(16)}`,
  };

  // 3. Submit to all builders in parallel
  const builders = getDefaultBuilderEndpoints();
  const results = await Promise.allSettled(
    builders.map((b) => sendToBuilder(b, bundleParams, wallet, liveSession,
      { evidence: params.evidence, txHash: backrunTxHash, submissionId, targetBlock }))
  );

  return results.map((r, i) => {
    if (r.status === "fulfilled") return { ...r.value, backrunTxHash };
    return {
      builder: builders[i].name,
      accepted: false,
      receiptStatus: "unconfirmed" as const,
      backrunTxHash,
      error: r.reason?.message ?? String(r.reason),
    };
  });
}

// ─── MEV-Share Bundle (hash-only victim) ─────────────────────────

/**
 * Submit a backrun bundle via Flashbots `mev_sendBundle`.
 * The victim tx is referenced by hash only — no rawTx needed.
 *
 * Format: body = [{ hash: victimHash }, { tx: signedBackrunTx, canRevert: false }]
 * Only sent to Flashbots relay (mev_sendBundle is Flashbots-specific).
 */
export async function submitMevShareBundle(params: {
  bribeGasBasis?: BribeGasBasis;
  bribePaymentMode?: BribePaymentMode;
  nativeCoinbaseSweep?: boolean;
  fastV3SweepSupported?: boolean;
  dynamicShareSweepSupported?: boolean;
  preWethBalance?: bigint;
  wethPayment?: WethPaymentPlan;
  profitToken?: string;
  expectedProfit?: bigint;
  expectedProfitEth?: bigint;
  evidence?: BuilderEvidenceSink;
  victimHash: string;
  calldataHex: string;
  gasUsed: number;
  wallet: ethers.Wallet;
  botvmAddress: string;
  provider: ethers.JsonRpcProvider;
  targetBlock: number;
  bribeWei: bigint;
  maxBaseFeePerGas: bigint;
}): Promise<SubmitResult> {
  const {
    victimHash,
    calldataHex,
    gasUsed,
    wallet,
    botvmAddress,
    provider,
    targetBlock,
    bribeWei,
    maxBaseFeePerGas,
  } = params;

  // Build + sign backrun tx (same logic as submitBundle)
  const { signedBackrunTx, backrunTxHash, liveSession, submissionId } = await buildSignedBackrunTx({
    evidence: params.evidence, bribeGasBasis: params.bribeGasBasis, bribePaymentMode: params.bribePaymentMode,
    nativeCoinbaseSweep: params.nativeCoinbaseSweep,
    fastV3SweepSupported: params.fastV3SweepSupported,
    ...(params.dynamicShareSweepSupported !== undefined
      ? { dynamicShareSweepSupported: params.dynamicShareSweepSupported }
      : {}),
    preWethBalance: params.preWethBalance,
    wethPayment: params.wethPayment,
    profitToken: params.profitToken, expectedProfit: params.expectedProfit, expectedProfitEth: params.expectedProfitEth,
    calldataHex,
    gasUsed,
    wallet,
    botvmAddress,
    provider,
    bribeWei,
    maxBaseFeePerGas,
    targetBlock,
    submissionMode: "hash-only",
  });

  const bundleParams = {
    version: "v0.1",
    inclusion: mevShareInclusion(targetBlock),
    body: [
      { hash: victimHash },
      { tx: signedBackrunTx, canRevert: false },
    ],
  };

  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "mev_sendBundle",
    params: [bundleParams],
  });

  // Flashbots auth: sign the keccak256 hash of the body as a hex STRING
  // (ethers.id returns the hex string; signMessage signs its UTF-8 bytes).
  // Signing getBytes(hash) instead produces an "invalid flashbots signature".
  const res = await observedBuilderRequest({
    builder: "flashbots-mev-share", purpose: "submission", method: "mev_sendBundle",
    url: "https://relay.flashbots.net", body, txHash: backrunTxHash,
    submissionId, targetBlock, evidence: params.evidence, secrets: [signedBackrunTx],
    beforeSend: () => liveSession?.assertActive(),
    headers: async () => {
      liveSession?.assertActive();
      const { headerValue } = await signFlashbotsAuthHeaderFast(wallet, body);
      liveSession?.assertActive();
      return { "Content-Type": "application/json", "X-Flashbots-Signature": headerValue };
    },
  });

  const classified = classifyJsonRpcSubmissionReceipt(res, 1);
  if (!classified.accepted) {
    console.log(`[submitter] flashbots-mev-share http=${res.status} body=${res.redactedBody.slice(0, 300)}`);
  }
  return {
    builder: "flashbots-mev-share",
    ...classified,
    backrunTxHash,
    ...(res.sendStartedAtMs !== null ? { sendStartedAtMs: res.sendStartedAtMs } : {}),
    responseAtMs: res.responseAtMs,
  };
}

export function mevShareInclusion(targetBlock: number): {
  block: string;
  maxBlock: string;
} {
  if (!Number.isSafeInteger(targetBlock) || targetBlock <= 0) {
    throw new Error("MEV-Share target block must be a positive safe integer");
  }
  const block = `0x${targetBlock.toString(16)}`;
  // The source hash, Chainlink mark and exact base fee are valid only for
  // parent+1. Never let a bundle drift into a later block under stale EV.
  return { block, maxBlock: block };
}

// ─── Standalone Backrun Bundle (mined victim / next block) ─────

/**
 * Submit only the backrun tx as an eth_sendBundle to builders.
 *
 * Used when the victim tx is already mined: the target state is known, and
 * the mined victim hash cannot be referenced in mev_sendBundle.
 */
export async function submitStandaloneBundle(params: {
  profitMode?: ProfitMode;
  bribeGasBasis?: BribeGasBasis;
  bribePaymentMode?: BribePaymentMode;
  nativeCoinbaseSweep?: boolean;
  fastV3SweepSupported?: boolean;
  dynamicShareSweepSupported?: boolean;
  preWethBalance?: bigint;
  wethPayment?: WethPaymentPlan;
  profitToken?: string;
  expectedProfit?: bigint;
  expectedProfitEth?: bigint;
  evidence?: BuilderEvidenceSink;
  calldataHex: string;
  gasUsed: number;
  wallet: ethers.Wallet;
  botvmAddress: string;
  provider: ethers.JsonRpcProvider;
  targetBlock: number;
  bribeWei: bigint;
  maxBaseFeePerGas: bigint;
  replacementUuid?: string;
  nonceOverride?: number;
  walletBalanceOverride?: bigint;
  onSignedContext?: (ctx: { readonly nonce: number; readonly walletBalance: bigint }) => void;
}): Promise<SubmitResult[]> {
  const {
    calldataHex,
    gasUsed,
    wallet,
    botvmAddress,
    provider,
    targetBlock,
    bribeWei,
    maxBaseFeePerGas,
  } = params;

  const { signedBackrunTx, backrunTxHash, gasLimit, nonce, walletBalance, liveSession, submissionId } = await buildSignedBackrunTx({
    evidence: params.evidence, bribeGasBasis: params.bribeGasBasis, bribePaymentMode: params.bribePaymentMode,
    nativeCoinbaseSweep: params.nativeCoinbaseSweep,
    fastV3SweepSupported: params.fastV3SweepSupported,
    ...(params.dynamicShareSweepSupported !== undefined
      ? { dynamicShareSweepSupported: params.dynamicShareSweepSupported }
      : {}),
    preWethBalance: params.preWethBalance,
    wethPayment: params.wethPayment,
    profitToken: params.profitToken, expectedProfit: params.expectedProfit, expectedProfitEth: params.expectedProfitEth,
    calldataHex,
    gasUsed,
    wallet,
    botvmAddress,
    provider,
    bribeWei,
    maxBaseFeePerGas,
    targetBlock,
    submissionMode: "standalone",
    profitMode: params.profitMode,
    nonceOverride: params.nonceOverride,
    walletBalanceOverride: params.walletBalanceOverride,
  });
  params.onSignedContext?.({ nonce, walletBalance });

  const ts = new Date().toISOString();
  console.log(`[${ts}] Standalone backrun bundle constructed:`);
  console.log(`  target block: ${targetBlock}`);
  console.log(`  backrun to:   ${botvmAddress}`);
  console.log(`  gasLimit:     ${gasLimit}`);
  console.log(`  nonce:        ${nonce}`);

  const bundleParams = {
    txs: [signedBackrunTx],
    blockNumber: `0x${targetBlock.toString(16)}`,
    ...(params.replacementUuid ? { replacementUuid: params.replacementUuid } : {}),
  };

  const builders = getDefaultBuilderEndpoints();
  const results = await Promise.allSettled(
    builders.map((b) => sendToBuilder(b, bundleParams, wallet, liveSession,
      { evidence: params.evidence, txHash: backrunTxHash, submissionId, targetBlock }))
  );

  return results.map((r, i) => {
    if (r.status === "fulfilled") return { ...r.value, backrunTxHash };
    return {
      builder: builders[i].name,
      accepted: false,
      receiptStatus: "unconfirmed" as const,
      backrunTxHash,
      error: r.reason?.message ?? String(r.reason),
    };
  });
}

export async function buildSignedBackrunTx(params: {
  profitMode?: ProfitMode;
  bribeGasBasis?: BribeGasBasis;
  bribePaymentMode?: BribePaymentMode;
  nativeCoinbaseSweep?: boolean;
  fastV3SweepSupported?: boolean;
  dynamicShareSweepSupported?: boolean;
  preWethBalance?: bigint;
  wethPayment?: WethPaymentPlan;
  profitToken?: string;
  expectedProfit?: bigint;
  expectedProfitEth?: bigint;
  evidence?: BuilderEvidenceSink;
  calldataHex: string;
  gasUsed: number;
  wallet: ethers.Wallet;
  botvmAddress: string;
  provider?: Pick<ethers.JsonRpcProvider, "getBalance" | "getCode">;
  /** EV-approved bid: expected payment in measured-gas mode; cap in gas-limit mode. */
  bribeWei: bigint;
  /** Exact EIP-1559 base fee for the target child block, computed by the EV gate. */
  maxBaseFeePerGas: bigint;
  targetBlock?: number;
  chainId?: number;
  submissionMode?: "standalone" | "victim" | "hash-only" | "backrun";
  nonceOverride?: number;
  walletBalanceOverride?: bigint;
}): Promise<{
  signedBackrunTx: string; backrunTxHash: string; gasLimit: bigint; nonce: number;
  walletBalance: bigint;
  liveSession: BoundedLiveSession | null;
  submissionId: string;
  fees: ReturnType<typeof computeSubmissionFees>;
  sweepMode?: WethSweepEncodingMode;
}> {
  const {
    calldataHex,
    gasUsed,
    wallet,
    botvmAddress,
    provider,
    bribeWei,
    maxBaseFeePerGas,
  } = params;
  const chainId = params.chainId ?? 1;
  if (!Number.isSafeInteger(gasUsed) || gasUsed <= 0) {
    throw new Error("measured gas used must be a positive safe integer");
  }
  if (bribeWei < 0n) {
    throw new Error("absolute bribe budget must be non-negative");
  }
  if (maxBaseFeePerGas <= 0n) {
    throw new Error("target block base fee unavailable");
  }
  const profitMode = resolveProfitMode(params.profitMode);
  const liveSession = captureBoundedLiveSession({
    wallet: wallet.address,
    executor: botvmAddress,
    chainId,
    targetBlock: params.targetBlock,
    mode: params.submissionMode,
    profitMode,
  });
  const useCoinbaseTransfer = canPayBribeViaCoinbase(
    params.bribePaymentMode,
    params.profitToken,
  );
  const useNativeSweep =
    useCoinbaseTransfer &&
    (params.nativeCoinbaseSweep === true ||
      params.fastV3SweepSupported === true ||
      params.dynamicShareSweepSupported === true ||
      params.wethPayment?.dynamicShareSweep !== undefined);
  let effectiveCalldataHex = calldataHex;
  let sweepMode: WethSweepEncodingMode | undefined;
  if (useCoinbaseTransfer && !params.wethPayment) {
    if (params.expectedProfit === undefined || params.expectedProfit <= 0n) {
      throw new Error("coinbase-transfer bribe requires positive expectedProfit WETH");
    }
    const optimal = buildOptimalWethSweepCalldata({
      executeCalldataHex: calldataHex,
      botvmAddress,
      ownerAddress: wallet.address,
      grossProfitWeth: params.expectedProfit,
      bribeWei,
      preWethBalance: params.preWethBalance,
      nativeSweepSupported: params.nativeCoinbaseSweep === true,
      fastV3SweepSupported: params.fastV3SweepSupported === true,
      dynamicShareSweepSupported: params.dynamicShareSweepSupported === true,
      useRawEntry:
        calldataHex.slice(0, 10).toLowerCase() ===
        ethers.id("executeRaw()").slice(0, 10).toLowerCase(),
    });
    effectiveCalldataHex = optimal.calldataHex;
    sweepMode = optimal.mode;
  }

  // The EV gate and signer share this exact target-block base fee. Production
  // callers may not substitute a latest-block read or a static multiplier here.
  const targetBaseFee = maxBaseFeePerGas;

  if (
    (params.walletBalanceOverride === undefined || (useCoinbaseTransfer && !useNativeSweep)) &&
    !provider
  ) {
    throw new Error("buildSignedBackrunTx requires provider unless nonceOverride, walletBalanceOverride, and native sweep (or priority-fee mode) are supplied");
  }

  const [nonce, walletBal] = await Promise.all([
    params.nonceOverride !== undefined
      ? Promise.resolve(params.nonceOverride)
      : wallet.getNonce("pending"),
    params.walletBalanceOverride !== undefined
      ? Promise.resolve(params.walletBalanceOverride)
      : provider!.getBalance(wallet.address),
    useCoinbaseTransfer && !useNativeSweep ? assertCoinbaseTipperDeployed(provider!) : Promise.resolve(),
  ]);
  const effectivePaymentMode: BribePaymentMode = useCoinbaseTransfer
    ? "coinbase-transfer"
    : "gas-priority-fee";
  const fees = computeSubmissionFees({
    measuredGasUsed: BigInt(gasUsed),
    targetBaseFee,
    bribeWei,
    walletBalance: walletBal,
    basis: params.bribeGasBasis ?? "gas-limit",
    paymentMode: effectivePaymentMode,
    expectedProfitEth: params.expectedProfitEth,
    profitMode,
  });
  const { gasLimit, bribeBudget, priorityFee } = fees;

  const isWethProfit =
    typeof params.profitToken === "string" &&
    params.profitToken.toLowerCase() === ADDR.WETH.toLowerCase();
  const plan = params.wethPayment;
  if (plan) {
    const approved = plan.input;
    if (!isWethProfit || fees.basis !== "measured-gas" || fees.walletLimited ||
        plan.bribeMode !== effectivePaymentMode || plan.totalGasUsed !== BigInt(gasUsed) ||
        (approved.simulatedProfitWeth ?? approved.grossProfitWeth) !== params.expectedProfit ||
        approved.nextBaseFee !== targetBaseFee || approved.executeCalldataHex !== calldataHex ||
        approved.preWethBalance !== params.preWethBalance || approved.grossProfitWeth !== params.expectedProfitEth ||
        approved.nativeSweepSupported !== Boolean(params.nativeCoinbaseSweep) ||
        approved.fastV3SweepSupported !== Boolean(params.fastV3SweepSupported) ||
        (params.dynamicShareSweepSupported !== undefined &&
          Boolean(approved.dynamicShareSweepSupported) !== Boolean(params.dynamicShareSweepSupported)) ||
        plan.coinbaseBidWei !== bribeWei || fees.estimatedBribeWei !== bribeWei ||
        plan.maxPriorityFeePerGas !== fees.priorityFee || plan.gasLimit !== fees.gasLimit ||
        walletBal < fees.worstGasCostWei + (approved.walletFloorWei ?? BRIBE_WALLET_RESERVE)) {
      throw new Error("signed fees disagree with approved WETH payment");
    }
    if (useCoinbaseTransfer && plan.dynamicShareSweep) {
      if (
        plan.dynamicShareSweep.baseBilledGas !== plan.totalGasUsed ||
        plan.dynamicShareSweep.gasBudgetFloorWei !== plan.totalGasUsed * targetBaseFee
      ) {
        throw new Error("signed fees disagree with approved WETH payment");
      }
    }
    if (!useCoinbaseTransfer) {
      const minimum = plan.minGuardProfitWeth;
      if (minimum === undefined || approved.preWethBalance === undefined ||
          minimum < (plan.totalGasUsed + PRIORITY_FEE_GAS_VARIANCE_BUFFER) * fees.maxFeePerGas + approved.minNetProfitWei ||
          minimum > approved.grossProfitWeth || minimum > (params.expectedProfit ?? 0n)) {
        throw new Error("invalid approved WETH guard");
      }
    }
    const encoded = encodeWethPayment(plan, botvmAddress, wallet.address);
    effectiveCalldataHex = encoded.calldataHex;
    sweepMode = encoded.mode;
  } else if (
    !useCoinbaseTransfer &&
    isWethProfit &&
    params.preWethBalance !== undefined &&
    params.preWethBalance >= 0n &&
    !hasTrailingWethProfitGuard(effectiveCalldataHex) &&
    canAppendWethProfitGuard(effectiveCalldataHex)
  ) {
    const billedGasUpper = BigInt(gasUsed) + PRIORITY_FEE_GAS_VARIANCE_BUFFER;
    const worstBilledEthSpent = billedGasUpper * fees.maxFeePerGas;
    const capProfit = params.expectedProfit ?? params.expectedProfitEth;
    let minProfitWeth = worstBilledEthSpent + 1n;
    if (capProfit !== undefined && capProfit > 0n && minProfitWeth > capProfit) {
      minProfitWeth = capProfit;
    }
    if (minProfitWeth > 0n) {
      const guarded = buildWethProfitGuardCalldata({
        executeCalldataHex: effectiveCalldataHex,
        preWethBalance: params.preWethBalance,
        minProfitWeth,
      });
      effectiveCalldataHex = guarded.calldataHex;
      sweepMode = guarded.mode;
    }
  } else if (
    !useCoinbaseTransfer &&
    !isWethProfit &&
    typeof params.profitToken === "string" &&
    params.expectedProfit !== undefined &&
    params.expectedProfit > 0n &&
    params.expectedProfitEth !== undefined &&
    params.expectedProfitEth > 0n
  ) {
    // In-place atomic BotVM v4 `0x15 PROFIT_DELTA_GUARD` slippage floor for non-WETH settlement
    // tokens (USDC / WBTC / USDT / DAI / ...): ensures intra-block slippage below EOA gas + bribe
    // cost reverts atomically on-chain rather than consuming EOA ETH for a sub-cost fill.
    const billedGasUpper = BigInt(gasUsed) + PRIORITY_FEE_GAS_VARIANCE_BUFFER;
    const worstBilledEthSpent = billedGasUpper * fees.maxFeePerGas;
    let minProfitRaw =
      (params.expectedProfit * worstBilledEthSpent + params.expectedProfitEth - 1n) /
      params.expectedProfitEth;
    if (minProfitRaw > params.expectedProfit) {
      minProfitRaw = params.expectedProfit;
    }
    if (minProfitRaw > 0n) {
      const patched = patchProfitDeltaGuardCalldata({
        executeCalldataHex: effectiveCalldataHex,
        profitToken: params.profitToken,
        minProfitRaw,
      });
      if (patched.patched) {
        effectiveCalldataHex = patched.calldataHex;
      }
    }
  }

  const backrunTx: ethers.TransactionLike = {
    to: botvmAddress,
    data: effectiveCalldataHex,
    nonce,
    chainId,
    type: 2,
    gasLimit,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: priorityFee,
    value: 0,
  };

  liveSession?.assertActive({
    walletBalanceWei: walletBal,
    worstGasCostWei: fees.worstGasCostWei,
  });
  const submissionId = randomUUID();
  params.evidence?.({
    type: "submission_fee_parameters", submission_id: submissionId,
    profit_mode: profitMode,
    ...(useCoinbaseTransfer || sweepMode === "priority-fee-0x08"
      ? { bribe_payment_mode: effectivePaymentMode }
      : {}),
    ...(sweepMode ? { weth_sweep_mode: sweepMode } : {}),
    captured_at_ms: Date.now(), target_block: params.targetBlock ?? null,
    sender: wallet.address, executor: botvmAddress,
    calldata_hash: ethers.keccak256(effectiveCalldataHex), nonce, gas_limit: gasLimit.toString(),
    requested_bribe_budget_wei: bribeWei.toString(),
    applied_bribe_budget_wei: bribeBudget.toString(),
    wallet_limited: fees.walletLimited, wallet_balance_wei: walletBal.toString(),
    wallet_reserve_wei: BRIBE_WALLET_RESERVE.toString(),
    max_priority_fee_per_gas: priorityFee.toString(),
    max_fee_per_gas: fees.maxFeePerGas.toString(),
    target_base_fee_per_gas: targetBaseFee.toString(),
    bribe_gas_basis: fees.basis, bribe_gas_denominator: fees.denominator.toString(),
    measured_gas_used: String(gasUsed), estimated_bribe_payment_wei: fees.estimatedBribeWei.toString(),
    max_bribe_payment_at_gas_limit_wei: fees.maxBribeWei.toString(),
    worst_transaction_fee_wei: fees.worstGasCostWei.toString(),
    estimated_net_wei: fees.estimatedNetWei?.toString() ?? null,
    net_at_gas_limit_wei: fees.netAtGasLimitWei?.toString() ?? null,
  });
  liveSession?.assertActive();
  const { signedTx: signedBackrunTx, txHash: backrunTxHash } = await signEip1559TransactionFast(wallet, backrunTx);
  liveSession?.assertActive();
  params.evidence?.({ type: "submission_transaction", submission_id: submissionId,
    tx_hash: backrunTxHash, captured_at_ms: Date.now(), target_block: params.targetBlock ?? null });
  return {
    signedBackrunTx,
    backrunTxHash,
    gasLimit,
    nonce,
    walletBalance: walletBal,
    liveSession,
    submissionId,
    fees,
    ...(sweepMode ? { sweepMode } : {}),
  };
}

// ─── Per-Builder Send ──────────────────────────────────────────

export interface BuilderBundlePayload {
  txs: string[];
  blockNumber: string;
  replacementUuid?: string;
  revertingTxHashes?: string[];
}

export function shapeBuilderBundleWirePayload(
  builder: Pick<BuilderEndpoint, "supportsReplacementUuid" | "supportsRevertingTxHashes">,
  bundle: BuilderBundlePayload,
): BuilderBundlePayload | null {
  if (
    builder.supportsRevertingTxHashes === false &&
    bundle.revertingTxHashes !== undefined &&
    bundle.revertingTxHashes.length > 0
  ) {
    return null;
  }
  const omitUuid = builder.supportsReplacementUuid === false;
  const omitRev = builder.supportsRevertingTxHashes === false;
  if (!omitUuid && !omitRev) return bundle;
  const shaped: BuilderBundlePayload = {
    txs: bundle.txs,
    blockNumber: bundle.blockNumber,
  };
  if (!omitUuid && bundle.replacementUuid !== undefined) {
    shaped.replacementUuid = bundle.replacementUuid;
  }
  if (!omitRev && bundle.revertingTxHashes !== undefined) {
    shaped.revertingTxHashes = bundle.revertingTxHashes;
  }
  return shaped;
}

export async function sendBundleToBuilder(
  builder: BuilderEndpoint,
  bundle: BuilderBundlePayload,
  wallet: ethers.Wallet,
  liveSession: BoundedLiveSession | null,
  observation: {
    evidence?: BuilderEvidenceSink;
    txHash: string;
    submissionId: string;
    targetBlock: number;
    fetch?: typeof fetch;
    timeoutMs?: number;
    beforeSend?: () => void;
  },
): Promise<SubmitResult> {
  const wireBundle = shapeBuilderBundleWirePayload(builder, bundle);
  if (!wireBundle) {
    return {
      builder: builder.name,
      accepted: false,
      receiptStatus: "rpc_rejected",
      error: "reverting_tx_hashes_unsupported",
    };
  }
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "eth_sendBundle",
    params: [wireBundle],
  });

  const res = await observedBuilderRequest({
    ...observation, builder: builder.name, purpose: "submission", method: "eth_sendBundle",
    endpointId: builder.endpointId,
    url: builder.url, body, secrets: bundle.txs,
    beforeSend: () => {
      liveSession?.assertActive();
      observation.beforeSend?.();
    },
    headers: async () => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      // Preserve the existing auth scheme and recheck every asynchronous boundary.
      liveSession?.assertActive();
      observation.beforeSend?.();
      if (builder.authSigner) {
        const { headerValue } = await signFlashbotsAuthHeaderFast(wallet, body);
        liveSession?.assertActive();
        observation.beforeSend?.();
        headers["X-Flashbots-Signature"] = headerValue;
      }
      return headers;
    },
  });

  const timing = {
    ...(res.sendStartedAtMs !== null ? { sendStartedAtMs: res.sendStartedAtMs } : {}),
    responseAtMs: res.responseAtMs,
  };

  if (builder.name === "titan" || builder.name === "titan-eu") {
    return { builder: builder.name, ...classifyTitanSubmissionReceipt(res, 1), ...timing };
  }

  const classified = classifyJsonRpcSubmissionReceipt(res, 1);
  if (!classified.accepted) {
    console.log(`[submitter] ${builder.name} http=${res.status} body=${res.redactedBody.slice(0, 200)}`);
  }
  return {
    builder: builder.name,
    ...classified,
    ...timing,
  };
}

export async function cancelBundleAtBuilder(
  builder: BuilderEndpoint,
  replacementUuid: string,
  wallet: ethers.Wallet,
  observation: {
    evidence?: BuilderEvidenceSink;
    txHash: string;
    submissionId?: string;
    cancelReason?: string;
    targetBlock?: number;
    fetch?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<boolean> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "eth_cancelBundle",
    params: [{ replacementUuid }],
  });
  const res = await observedBuilderRequest({
    ...observation,
    replacementUuid,
    builder: builder.name,
    purpose: "submission",
    method: "eth_cancelBundle",
    endpointId: builder.endpointId,
    url: builder.url,
    body,
    headers: async () => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (builder.authSigner) {
        const { headerValue } = await signFlashbotsAuthHeaderFast(wallet, body);
        headers["X-Flashbots-Signature"] = headerValue;
      }
      return headers;
    },
  });
  if (!res.ok) return false;
  try {
    const json = JSON.parse(res.redactedBody) as { error?: unknown };
    return !json.error;
  } catch {
    return true;
  }
}

async function sendToBuilder(
  builder: BuilderEndpoint,
  bundle: { txs: string[]; blockNumber: string; replacementUuid?: string },
  wallet: ethers.Wallet,
  liveSession: BoundedLiveSession | null,
  observation: { evidence?: BuilderEvidenceSink; txHash: string; submissionId: string; targetBlock: number },
): Promise<SubmitResult> {
  return sendBundleToBuilder(builder, bundle, wallet, liveSession, observation);
}
