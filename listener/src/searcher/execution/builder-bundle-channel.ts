import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ethers } from "ethers";
import { captureBoundedLiveSession, type BoundedLiveSession } from "../../shared/bounded-live-session.js";
import type { BuilderEvidenceSink } from "../../shared/builder-observations.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { resolveProfitMode, type ProfitMode } from "../../shared/profit-mode.js";
import {
  buildSignedBackrunTx,
  cancelBundleAtBuilder,
  DEFAULT_BUILDER_ENDPOINTS,
  sendBundleToBuilder,
  type BuilderBundlePayload,
  type BuilderEndpoint,
} from "../../submitter.js";
import type { SubmitResult } from "../../types.js";
import {
  scrubBackrunSecrets,
  type BackrunBundleExecutor,
  type BackrunBundleSubmissionRequest,
  type BackrunBundleSubmissionResult,
  type BackrunRedactionSecrets,
} from "../backrun/types.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";
import {
  DEFAULT_CREDIT_LIVE_MARKER_PATH,
  evaluateStandingGuard,
  type StandingGuardEdge,
} from "../standing-guard.js";

export interface BuilderBundleTransport {
  sendToBuilder(
    builder: BuilderEndpoint,
    bundle: BuilderBundlePayload,
    wallet: ethers.Wallet,
    liveSession: BoundedLiveSession | null,
    observation: {
      evidence?: BuilderEvidenceSink;
      txHash: string;
      submissionId: string;
      targetBlock: number;
    },
  ): Promise<SubmitResult>;
  cancelAtBuilder?(
    builder: BuilderEndpoint,
    replacementUuid: string,
    wallet: ethers.Wallet,
    observation: {
      evidence?: BuilderEvidenceSink;
      txHash: string;
      targetBlock?: number;
    },
  ): Promise<boolean>;
}

export type BuilderBundleMode = "victim-backrun" | "state-stream-atomic";

export interface StateStreamBundleSubmissionRequest {
  readonly signalId: string;
  readonly signedArbRawTx: string;
  readonly targetBlock: number;
  readonly replacementUuid: string;
  readonly parentBlockHash?: string;
  readonly originHeadNumber?: number;
  readonly expectedGrossProfitWeth: bigint;
  readonly expectedBaseGasCostWei: bigint;
  readonly coinbaseBidWei: bigint;
  readonly expectedNetProfitWei: bigint;
  readonly gasUsed: bigint;
  readonly edgeIds: readonly string[];
  readonly amountInWeth: bigint;
  readonly profitToken?: string;
  readonly expectedGrossProfitRaw?: bigint;
  readonly bribeMode?: "coinbase-transfer" | "gas-priority-fee";
  readonly tokenEdges?: readonly StandingGuardEdge[];
  readonly leavesStandingPosition?: boolean;
  readonly liveSession?: BoundedLiveSession;
  readonly wave: 1 | 2;
  readonly evalMs: number;
}

export interface BuilderBundleSubmissionResult extends BackrunBundleSubmissionResult {
  readonly channel: "builder";
  readonly bundleMode?: BuilderBundleMode;
  readonly bundleOrder?: readonly [string] | readonly [string, string];
  readonly revertingTxHashes?: readonly string[];
  readonly builderResults?: readonly SubmitResult[];
}

export interface BuilderDryRunBundleRecord {
  readonly channel: "builder";
  readonly mode: "dry-run";
  readonly bundleMode?: BuilderBundleMode;
  readonly victimTxHash: string;
  readonly targetBlock: number;
  readonly replacementUuid: string;
  readonly bundleOrder: readonly [string] | readonly [string, string];
  readonly revertingTxHashes: readonly string[];
  readonly builders: readonly string[];
  readonly bribeMode: "coinbase-transfer" | "gas-priority-fee";
  readonly grossProfitWeth: bigint;
  readonly baseGasCostWei: bigint;
  readonly coinbaseBidWei: bigint;
  readonly netProfitWei: bigint;
  readonly gasUsed: bigint;
  readonly edgeIds: readonly string[];
}

export interface BuilderBundleExecutorOptions {
  readonly bundleMode?: BuilderBundleMode;
  readonly builders?: readonly BuilderEndpoint[];
  readonly builderNames?: string | readonly string[];
  readonly transport?: BuilderBundleTransport;
  readonly fetch?: typeof fetch;
  readonly evidence?: BuilderEvidenceSink;
  readonly dryRun?: boolean;
  readonly allowLiveSubmission?: boolean;
  readonly allowOurTxRevert?: boolean;
  readonly minNetProfitWei?: bigint;
  /** Minimum relative bid improvement (bps) for same-block state-stream replacement (default 500 = +5%). */
  readonly stateStreamMinBidStepBps?: number;
  /** Minimum absolute bid improvement (wei) for same-block state-stream replacement (default 5e12 wei). */
  readonly stateStreamMinBidStepWei?: bigint;
  readonly shadowLogPath?: string;
  readonly signerPrivateKey?: string;
  readonly executorAddress?: string;
  readonly chainId?: number;
  /** Number of consecutive target blocks to cover per wave: `1` (targetBlock only) or
   *  `2` (targetBlock and targetBlock + 1 in parallel with the same nonce). Defaults to `1`. */
  readonly targetBlockSpan?: 1 | 2;
  readonly creditLiveMarkerPath?: string;
  readonly resolveEdgeForStandingGuard?: (edgeId: string) => StandingGuardEdge | undefined;
  readonly resolveVictimRawTx?: (victimTxHash: string) => string | undefined;
  readonly getOwnerNonce?: (ownerAddress: string, pinnedHeadHash?: string) => Promise<number>;
  readonly getOwnerBalanceWei?: (ownerAddress: string, pinnedHeadHash?: string) => Promise<bigint> | bigint;
  readonly getCurrentHead?: () => { readonly number: number; readonly hash: string } | undefined;
  readonly boundedSession?: BoundedLiveSession | null;
  readonly profitMode?: ProfitMode;
  readonly redactionSecrets?: BackrunRedactionSecrets;
  readonly onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}

interface ActiveBundleRecord {
  readonly replacementUuid: string;
  readonly targetBlock: number;
  readonly parentBlockHash?: string;
  readonly originHeadNumber?: number;
  readonly coinbaseBidWei: bigint;
  readonly wave: 1 | 2;
}

function isBundleStaleForCanonicalHead(
  rec: {
    readonly targetBlock: number;
    readonly parentBlockHash?: string;
    readonly originHeadNumber?: number;
  },
  newHeadBlock: number,
  canonicalHeadHash?: string,
): boolean {
  if (rec.targetBlock <= newHeadBlock) return true;
  if (canonicalHeadHash && rec.parentBlockHash) {
    const originBlock = rec.originHeadNumber ?? rec.targetBlock - 1;
    if (originBlock > newHeadBlock) return true;
    if (
      originBlock === newHeadBlock &&
      rec.parentBlockHash.toLowerCase() !== canonicalHeadHash.toLowerCase()
    ) {
      return true;
    }
  }
  return false;
}

const RAW_TX_RE = /^0x[0-9a-fA-F]{10,}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * Resolves builder endpoints from `DEFAULT_BUILDER_ENDPOINTS` by name (comma-separated string or array).
 * Fails closed on unknown builder names; defaults to all configured builders when omitted/empty.
 */
export function resolveConfiguredBuilderEndpoints(
  names?: string | readonly string[],
  catalog: readonly BuilderEndpoint[] = DEFAULT_BUILDER_ENDPOINTS,
): readonly BuilderEndpoint[] {
  const tokens =
    typeof names === "string"
      ? names
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      : Array.isArray(names)
        ? names.map((s) => s.trim().toLowerCase()).filter(Boolean)
        : [];
  if (tokens.length === 0) return catalog;
  const byName = new Map(catalog.map((b) => [b.name.toLowerCase(), b]));
  const out: BuilderEndpoint[] = [];
  const seen = new Set<string>();
  for (const name of tokens) {
    const endpoint = byName.get(name);
    if (!endpoint) {
      throw new Error(`unknown builder endpoint "${name}" (known: ${[...byName.keys()].join(",")})`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(endpoint);
    }
  }
  return Object.freeze(out);
}

/**
 * Validates and constructs a revert-protected `[victimRawSignedTx, ourSignedBackrunTx]` payload.
 * Never allows our tx without the victim in front, and never allows the victim in `revertingTxHashes`.
 */
export function buildSafeBuilderBundlePayload(input: {
  readonly victimTxHash: string;
  readonly victimRawSignedTx: string;
  readonly signedBackrunRawTx: string;
  readonly targetBlock: number;
  readonly replacementUuid?: string;
  readonly allowOurTxRevert?: boolean;
}): { readonly payload: BuilderBundlePayload; readonly backrunTxHash: string } {
  if (!HASH_RE.test(input.victimTxHash)) {
    throw new Error("invalid victimTxHash");
  }
  if (!RAW_TX_RE.test(input.victimRawSignedTx)) {
    throw new Error("builder bundle refuses submission without victimRawSignedTx");
  }
  if (!RAW_TX_RE.test(input.signedBackrunRawTx)) {
    throw new Error("builder bundle requires signedBackrunRawTx");
  }
  if (!Number.isSafeInteger(input.targetBlock) || input.targetBlock <= 0) {
    throw new Error(`builder bundle requires positive targetBlock, got ${input.targetBlock}`);
  }

  let victimParsedHash: string | null = null;
  try {
    victimParsedHash = ethers.Transaction.from(input.victimRawSignedTx).hash;
  } catch {
    throw new Error("invalid victimRawSignedTx encoding");
  }
  const victimHashLower = input.victimTxHash.toLowerCase();
  if (!victimParsedHash || victimParsedHash.toLowerCase() !== victimHashLower) {
    throw new Error("victimRawSignedTx hash does not match victimTxHash");
  }

  const backrunTxHash = ethers.keccak256(input.signedBackrunRawTx).toLowerCase();
  if (backrunTxHash === victimHashLower) {
    throw new Error("backrun tx cannot equal victim tx");
  }

  const revertingTxHashes = input.allowOurTxRevert === true ? [backrunTxHash] : undefined;
  const payload: BuilderBundlePayload = {
    txs: [input.victimRawSignedTx, input.signedBackrunRawTx],
    blockNumber: `0x${input.targetBlock.toString(16)}`,
    ...(input.replacementUuid ? { replacementUuid: input.replacementUuid } : {}),
    ...(revertingTxHashes ? { revertingTxHashes } : {}),
  };

  assertBuilderBundleRevertSafe(payload, victimHashLower, backrunTxHash);
  return { payload, backrunTxHash };
}

export function assertBuilderBundleRevertSafe(
  payload: BuilderBundlePayload,
  victimTxHash: string,
  backrunTxHash: string,
): void {
  const victimLower = victimTxHash.toLowerCase();
  const backrunLower = backrunTxHash.toLowerCase();
  if (payload.txs.length !== 2) {
    throw new Error(`builder bundle must contain exactly [victim, backrun], got ${payload.txs.length} txs`);
  }
  if (ethers.keccak256(payload.txs[0]!).toLowerCase() !== victimLower) {
    throw new Error("builder bundle txs[0] must be victimRawSignedTx");
  }
  if (ethers.keccak256(payload.txs[1]!).toLowerCase() !== backrunLower) {
    throw new Error("builder bundle txs[1] must be ourSignedBackrunTx");
  }
  if (payload.revertingTxHashes) {
    for (const h of payload.revertingTxHashes) {
      const hl = h.toLowerCase();
      if (hl === victimLower) {
        throw new Error("builder bundle safety violation: victim tx must NEVER be in revertingTxHashes");
      }
      if (hl !== backrunLower) {
        throw new Error(`builder bundle safety violation: unexpected revertingTxHash ${hl}`);
      }
    }
  }
}

/**
 * Validates and constructs a strictly atomic 1-tx `[ourSignedArbTx]` payload for `builder-state-stream`.
 *
 * Hard safety invariant: `revertingTxHashes` is ALWAYS forbidden (`undefined`). If a builder does not
 * hold the maker's quote update, the bundle MUST revert-drop at 0 gas cost rather than land on chain.
 */
export function buildSafeStateStreamBundlePayload(input: {
  readonly signedArbRawTx: string;
  readonly targetBlock: number;
  readonly replacementUuid?: string;
  readonly allowOurTxRevert?: false;
  readonly revertingTxHashes?: undefined;
}): { readonly payload: BuilderBundlePayload; readonly arbTxHash: string } {
  if ((input as { allowOurTxRevert?: unknown }).allowOurTxRevert === true) {
    throw new Error("state-stream bundle safety violation: allowOurTxRevert=true is strictly forbidden");
  }
  if ((input as { revertingTxHashes?: unknown }).revertingTxHashes !== undefined) {
    throw new Error("state-stream bundle safety violation: revertingTxHashes MUST be undefined");
  }
  if (!RAW_TX_RE.test(input.signedArbRawTx)) {
    throw new Error("state-stream bundle requires signedArbRawTx");
  }
  if (!Number.isSafeInteger(input.targetBlock) || input.targetBlock <= 0) {
    throw new Error(`state-stream bundle requires positive targetBlock, got ${input.targetBlock}`);
  }
  const arbTxHash = ethers.keccak256(input.signedArbRawTx).toLowerCase();
  const payload: BuilderBundlePayload = {
    txs: [input.signedArbRawTx],
    blockNumber: `0x${input.targetBlock.toString(16)}`,
    ...(input.replacementUuid ? { replacementUuid: input.replacementUuid } : {}),
  };
  assertStateStreamBundleRevertSafe(payload, arbTxHash);
  return { payload, arbTxHash };
}

export function assertStateStreamBundleRevertSafe(
  payload: BuilderBundlePayload,
  arbTxHash: string,
): void {
  const arbLower = arbTxHash.toLowerCase();
  if (payload.txs.length !== 1) {
    throw new Error(`state-stream bundle must contain exactly 1 tx [ourArbTx], got ${payload.txs.length} txs`);
  }
  if (ethers.keccak256(payload.txs[0]!).toLowerCase() !== arbLower) {
    throw new Error("state-stream bundle txs[0] must be ourSignedArbTx");
  }
  if (payload.revertingTxHashes !== undefined) {
    throw new Error("state-stream bundle safety violation: revertingTxHashes MUST be undefined");
  }
}

function dryRunStateStreamArbId(req: StateStreamBundleSubmissionRequest): string {
  return ethers.id(
    JSON.stringify({
      schema: "state-stream-dry-run-v1",
      signalId: req.signalId.toLowerCase(),
      targetBlock: req.targetBlock,
      replacementUuid: req.replacementUuid,
      coinbaseBidWei: req.coinbaseBidWei.toString(),
      gasUsed: req.gasUsed.toString(),
      edgeIds: req.edgeIds,
      wave: req.wave,
    }),
  );
}

function dryRunBackrunId(req: BackrunBundleSubmissionRequest): string {
  return ethers.id(
    JSON.stringify({
      schema: "builder-dry-run-backrun-v1",
      victimTxHash: req.victimTxHash.toLowerCase(),
      targetBlock: req.targetBlock,
      replacementUuid: req.replacementUuid,
      coinbaseBidWei: req.coinbaseBidWei.toString(),
      gasUsed: req.gasUsed.toString(),
      edgeIds: req.edgeIds,
      wave: req.wave,
    }),
  );
}

/**
 * Public-mempool block-builder bundle channel implementing `BackrunBundleExecutor`.
 *
 * Hard safety invariants:
 *   1. Always enforces `[victimRawSignedTx, ourSignedBackrunTx]` order and refuses submission
 *      without a valid hash-matching `victimRawSignedTx` in position 0.
 *   2. Revert protection: omits `revertingTxHashes` by default, and when `allowOurTxRevert=true`
 *      allows ONLY our own backrun tx hash — NEVER the victim tx hash.
 *   3. Reuses shared `StandingGuard` + `BoundedLiveSession` + strict EV gate + `buildSignedBackrunTx`
 *      + `submitter.ts` per-builder fan-out (`flashbots` X-Flashbots-Signature, `titan`, etc.).
 *   4. Defaults to `dryRun = true`; live submission requires both `dryRun === false` AND
 *      `allowLiveSubmission === true`.
 */
export class BuilderBundleExecutor implements BackrunBundleExecutor {
  readonly name = "builder-bundle-executor";
  readonly bundleMode: BuilderBundleMode;
  readonly dryRun: boolean;
  readonly allowOurTxRevert: boolean;
  readonly targetBlockSpan: 1 | 2;
  readonly builders: readonly BuilderEndpoint[];
  private readonly minNetProfitWei: bigint;
  private readonly stateStreamMinBidStepBps: bigint;
  private readonly stateStreamMinBidStepWei: bigint;
  private readonly creditMarkerPath: string;
  private readonly wallet?: ethers.Wallet;
  private readonly activeBundles = new Map<string, ActiveBundleRecord>();
  private activeStateStreamBundle: {
    readonly signalId: string;
    readonly targetBlock: number;
    readonly parentBlockHash?: string;
    readonly originHeadNumber?: number;
    readonly replacementUuid: string;
    readonly coinbaseBidWei: bigint;
    readonly edgeIds: readonly string[];
  } | null = null;
  private readonly transport: BuilderBundleTransport;

  public submittedCount = 0;
  public dryRunLoggedCount = 0;
  public rejectedCount = 0;
  public cancelledCount = 0;
  public expiredEvictedCount = 0;
  public cancelRequestedCount = 0;
  public cancelConfirmedCount = 0;
  public readonly dryRunBundles: BuilderDryRunBundleRecord[] = [];

  constructor(private readonly opts: BuilderBundleExecutorOptions) {
    this.bundleMode = opts.bundleMode ?? "victim-backrun";
    if (this.bundleMode === "state-stream-atomic" && opts.allowOurTxRevert === true) {
      throw new Error("BuilderBundleExecutor state-stream-atomic mode forbids allowOurTxRevert=true");
    }
    this.builders = opts.builders ?? resolveConfiguredBuilderEndpoints(opts.builderNames);
    if (this.builders.length === 0) {
      throw new Error("BuilderBundleExecutor requires at least one builder endpoint");
    }
    this.dryRun = opts.dryRun ?? true;
    this.allowOurTxRevert = this.bundleMode === "state-stream-atomic" ? false : (opts.allowOurTxRevert ?? false);
    this.targetBlockSpan = this.bundleMode === "state-stream-atomic" ? 1 : (opts.targetBlockSpan === 2 ? 2 : 1);
    this.minNetProfitWei = opts.minNetProfitWei ?? 1_000_000_000_000n;
    this.stateStreamMinBidStepBps = BigInt(Math.max(0, Math.floor(opts.stateStreamMinBidStepBps ?? 500)));
    this.stateStreamMinBidStepWei = opts.stateStreamMinBidStepWei ?? 5_000_000_000_000n;
    this.creditMarkerPath =
      opts.creditLiveMarkerPath ??
      process.env.SEARCHER_CREDIT_LIVE_MARKER_PATH?.trim() ??
      DEFAULT_CREDIT_LIVE_MARKER_PATH;

    this.transport = opts.transport ?? {
      sendToBuilder: (builder, bundle, wallet, liveSession, observation) =>
        sendBundleToBuilder(builder, bundle, wallet, liveSession, {
          ...observation,
          ...(opts.fetch ? { fetch: opts.fetch } : {}),
        }),
      cancelAtBuilder: (builder, replacementUuid, wallet, observation) =>
        cancelBundleAtBuilder(builder, replacementUuid, wallet, {
          ...observation,
          ...(opts.fetch ? { fetch: opts.fetch } : {}),
        }),
    };

    if (!this.dryRun) {
      if (opts.allowLiveSubmission !== true) {
        throw new Error(
          "BuilderBundleExecutor live submission requires explicit allowLiveSubmission=true alongside dryRun=false",
        );
      }
      if (!opts.signerPrivateKey?.trim()) {
        throw new Error("BuilderBundleExecutor live mode requires signerPrivateKey (OWNER_PRIVATE_KEY)");
      }
      if (!opts.executorAddress || !/^0x[0-9a-fA-F]{40}$/.test(opts.executorAddress)) {
        throw new Error("BuilderBundleExecutor live mode requires valid executorAddress");
      }
      this.wallet = new ethers.Wallet(opts.signerPrivateKey.trim());
    }
    if (opts.shadowLogPath) {
      mkdirSync(dirname(opts.shadowLogPath), { recursive: true });
    }
  }

  private log(level: "info" | "warn" | "error", msg: string): void {
    const clean = scrubBackrunSecrets(msg, {
      ...this.opts.redactionSecrets,
      privateKey: this.opts.signerPrivateKey,
    });
    if (this.opts.onLog) {
      this.opts.onLog(level, clean);
      return;
    }
    const line = `[searcher/builder-channel] ${clean}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  private checkLiveStandingGuard(
    edgeIds: readonly string[],
    tokenEdges?: readonly StandingGuardEdge[],
    leavesStandingPosition?: boolean,
  ): string | null {
    if (this.dryRun) return null;
    const guardEdges: readonly StandingGuardEdge[] =
      tokenEdges && tokenEdges.length > 0
        ? tokenEdges
        : this.opts.resolveEdgeForStandingGuard
          ? edgeIds.map((id) => this.opts.resolveEdgeForStandingGuard!(id) ?? { leavesStandingPosition: true })
          : leavesStandingPosition === true
            ? [{ leavesStandingPosition: true }]
            : [];
    if (guardEdges.length === 0) return null;
    const guard = evaluateStandingGuard(guardEdges, this.creditMarkerPath);
    return guard.allowed ? null : guard.reason;
  }

  private validateVictimRawTx(victimTxHash: string, victimRawSignedTx?: string): string | null {
    if (!victimRawSignedTx || !RAW_TX_RE.test(victimRawSignedTx)) {
      return "missing_victim_raw_tx";
    }
    try {
      const parsed = ethers.Transaction.from(victimRawSignedTx);
      if (!parsed.hash || parsed.hash.toLowerCase() !== victimTxHash.toLowerCase()) {
        return "victim_raw_tx_hash_mismatch";
      }
    } catch {
      return "invalid_victim_raw_tx";
    }
    return null;
  }

  private checkHeadFreshness(
    targetBlock: number,
    parentBlockHash?: string,
    originHeadNumber?: number,
  ): string | null {
    if (!this.opts.getCurrentHead) return null;
    const liveHead = this.opts.getCurrentHead();
    if (!liveHead) {
      return "missing_canonical_head";
    }
    if (targetBlock <= liveHead.number) {
      return "stale_target_block";
    }
    if (parentBlockHash) {
      const expectedOrigin = originHeadNumber ?? targetBlock - 1;
      if (liveHead.number > expectedOrigin) {
        return "stale_target_block";
      }
      if (
        liveHead.number !== expectedOrigin ||
        liveHead.hash.toLowerCase() !== parentBlockHash.toLowerCase()
      ) {
        return "stale_parent_block_hash";
      }
    }
    return null;
  }

  private validatePrefixIsolation(input: {
    readonly chainedPriorNonce?: bigint;
    readonly prefixTxCount?: number;
    readonly victimSource?: string;
  }): string | null {
    if (input.chainedPriorNonce !== undefined) {
      return "unsupported_multi_tx_prefix";
    }
    if (!this.dryRun) {
      if (input.prefixTxCount !== undefined && input.prefixTxCount !== 1) {
        return "unsupported_multi_tx_prefix";
      }
      if (input.victimSource !== undefined && input.victimSource !== "public-mempool") {
        return "invalid_public_victim_source";
      }
    }
    return null;
  }

  private validateEconomicGate(req: BackrunBundleSubmissionRequest): string | null {
    if (!HASH_RE.test(req.victimTxHash)) {
      return "invalid_victim_tx_hash";
    }
    const prefixErr = this.validatePrefixIsolation(req);
    if (prefixErr) {
      return prefixErr;
    }
    const headErr = this.checkHeadFreshness(
      req.targetBlock,
      req.parentBlockHash,
      req.originHeadNumber,
    );
    if (headErr) {
      return headErr;
    }
    const victimRawErr = this.validateVictimRawTx(req.victimTxHash, req.victimRawSignedTx);
    if (victimRawErr) {
      return victimRawErr;
    }
    if (!Number.isSafeInteger(req.targetBlock) || req.targetBlock <= 0) {
      return "invalid_target_block";
    }
    const standingReject = this.checkLiveStandingGuard(
      req.edgeIds,
      req.tokenEdges,
      req.leavesStandingPosition,
    );
    if (standingReject) {
      return standingReject;
    }
    if (req.expectedGrossProfitWeth <= 0n) {
      return "non_positive_gross_profit";
    }
    if (req.coinbaseBidWei < 0n || req.coinbaseBidWei >= req.expectedGrossProfitWeth) {
      return "invalid_coinbase_bid";
    }
    const computedNet =
      req.expectedGrossProfitWeth - req.expectedBaseGasCostWei - req.coinbaseBidWei;
    if (computedNet !== req.expectedNetProfitWei || computedNet < this.minNetProfitWei) {
      return "net_profit_below_min_threshold";
    }
    const prior = this.activeBundles.get(req.replacementUuid);
    if (prior && prior.targetBlock === req.targetBlock && req.coinbaseBidWei <= prior.coinbaseBidWei) {
      return "non_improving_replacement_bid";
    }
    return null;
  }

  private appendShadowRecord(record: Record<string, unknown>): void {
    if (!this.opts.shadowLogPath) return;
    const raw = JSON.stringify(record);
    const scrubbed = scrubBackrunSecrets(raw, {
      ...this.opts.redactionSecrets,
      privateKey: this.opts.signerPrivateKey,
    });
    appendFileSync(this.opts.shadowLogPath, `${scrubbed}\n`, "utf8");
  }

  async submitEvaluatedWave(
    wave: BackrunEvaluatedWave,
    victimRawSignedTx?: string,
  ): Promise<BuilderBundleSubmissionResult> {
    if (this.bundleMode !== "victim-backrun") {
      throw new Error("submitEvaluatedWave requires bundleMode=victim-backrun");
    }
    if (!this.dryRun) {
      const standingReject = this.checkLiveStandingGuard(wave.edgeIds);
      if (standingReject) {
        this.rejectedCount++;
        return {
          channel: "builder",
          mode: "live",
          accepted: false,
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: standingReject,
        };
      }
    }

    const prefixErr = this.validatePrefixIsolation(wave);
    if (prefixErr) {
      this.rejectedCount++;
      return {
        channel: "builder",
        mode: this.dryRun ? "dry-run" : "live",
        accepted: false,
        replacementUuid: wave.replacementUuid,
        targetBlock: wave.targetBlock,
        rejectedReason: prefixErr,
      };
    }

    const preSignHeadErr = this.checkHeadFreshness(
      wave.targetBlock,
      wave.parentBlockHash,
      wave.originHeadNumber,
    );
    if (preSignHeadErr) {
      this.rejectedCount++;
      return {
        channel: "builder",
        mode: this.dryRun ? "dry-run" : "live",
        accepted: false,
        replacementUuid: wave.replacementUuid,
        targetBlock: wave.targetBlock,
        rejectedReason: preSignHeadErr,
      };
    }

    const resolvedVictimRawTx =
      victimRawSignedTx ?? this.opts.resolveVictimRawTx?.(wave.victimTxHash);
    const victimRawErr = this.validateVictimRawTx(wave.victimTxHash, resolvedVictimRawTx);
    if (victimRawErr) {
      this.rejectedCount++;
      return {
        channel: "builder",
        mode: this.dryRun ? "dry-run" : "live",
        accepted: false,
        replacementUuid: wave.replacementUuid,
        targetBlock: wave.targetBlock,
        rejectedReason: victimRawErr,
      };
    }

    let sharedNonce: number | undefined;
    let sharedWalletBalance: bigint | undefined;

    if (!this.dryRun) {
      if (!this.wallet || !this.opts.executorAddress || !this.opts.getOwnerNonce) {
        throw new Error("live wave signing requires wallet, executorAddress, and getOwnerNonce");
      }
      this.opts.boundedSession?.assertActive();
      const primarySession = captureBoundedLiveSession({
        wallet: this.wallet.address,
        executor: this.opts.executorAddress,
        chainId: this.opts.chainId ?? 1,
        targetBlock: wave.targetBlock,
        mode: "backrun",
        profitMode: resolveProfitMode(this.opts.profitMode),
      });
      primarySession?.assertActive();
      sharedNonce = await this.opts.getOwnerNonce(this.wallet.address, wave.parentBlockHash);
      sharedWalletBalance = this.opts.getOwnerBalanceWei
        ? await this.opts.getOwnerBalanceWei(this.wallet.address, wave.parentBlockHash)
        : 100n * 10n ** 18n;
      const postNonceHeadErr = this.checkHeadFreshness(
        wave.targetBlock,
        wave.parentBlockHash,
        wave.originHeadNumber,
      );
      if (postNonceHeadErr) {
        this.rejectedCount++;
        return {
          channel: "builder",
          mode: "live",
          accepted: false,
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: postNonceHeadErr,
        };
      }
    }

    const submitSingleTarget = async (target: {
      readonly targetBlock: number;
      readonly replacementUuid: string;
      readonly nextBaseFeePerGas: bigint;
      readonly expectedBaseGasCostWei: bigint;
      readonly coinbaseBidWei: bigint;
      readonly expectedNetProfitWei: bigint;
    }): Promise<BuilderBundleSubmissionResult> => {
      let signedRawTx = "0x";
      let appliedCoinbaseBidWei = target.coinbaseBidWei;
      let appliedNetProfitWei = target.expectedNetProfitWei;
      let targetSession: BoundedLiveSession | null = this.opts.boundedSession ?? null;

      if (!this.dryRun) {
        const gasUsedNum = Number(wave.gasUsed);
        try {
          this.opts.boundedSession?.assertActive();
          const signed = await buildSignedBackrunTx({
            calldataHex: wave.executeCalldataHex,
            gasUsed: gasUsedNum,
            wallet: this.wallet!,
            botvmAddress: this.opts.executorAddress!,
            bribeWei: target.coinbaseBidWei,
            maxBaseFeePerGas: target.nextBaseFeePerGas,
            targetBlock: target.targetBlock,
            chainId: this.opts.chainId ?? 1,
            submissionMode: "backrun",
            profitMode: resolveProfitMode(this.opts.profitMode),
            bribeGasBasis: "measured-gas",
            bribePaymentMode: wave.bribeMode ?? "coinbase-transfer",
            nativeCoinbaseSweep: true,
            fastV3SweepSupported: wave.fastV3SweepSupported ?? true,
            preWethBalance: wave.preWethBalance,
            profitToken: wave.profitToken ?? ADDR.WETH,
            expectedProfit: wave.expectedGrossProfitRaw ?? wave.expectedGrossProfitWeth,
            expectedProfitEth: wave.expectedGrossProfitWeth,
            nonceOverride: sharedNonce!,
            walletBalanceOverride: sharedWalletBalance!,
            evidence: this.opts.evidence,
          });
          signedRawTx = signed.signedBackrunTx;
          targetSession = signed.liveSession ?? this.opts.boundedSession ?? null;
          if ((wave.bribeMode ?? "coinbase-transfer") === "gas-priority-fee") {
            appliedCoinbaseBidWei = signed.fees.estimatedBribeWei;
            appliedNetProfitWei =
              wave.expectedGrossProfitWeth - target.expectedBaseGasCostWei - appliedCoinbaseBidWei;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (target.targetBlock > wave.targetBlock && /^bounded-live:target-outside-window$/.test(msg)) {
            this.rejectedCount++;
            this.log(
              "warn",
              `rejected wave=${wave.wave} target=${target.targetBlock}: target_outside_permit_window (${msg})`,
            );
            return {
              channel: "builder",
              mode: "live",
              accepted: false,
              replacementUuid: target.replacementUuid,
              targetBlock: target.targetBlock,
              rejectedReason: "target_outside_permit_window",
            };
          }
          if (/wallet cannot cover/i.test(msg)) {
            this.rejectedCount++;
            this.log(
              "warn",
              `rejected wave=${wave.wave} target=${target.targetBlock}: wallet_gas_reserve_insufficient (${msg})`,
            );
            return {
              channel: "builder",
              mode: "live",
              accepted: false,
              replacementUuid: target.replacementUuid,
              targetBlock: target.targetBlock,
              rejectedReason: "wallet_gas_reserve_insufficient",
            };
          }
          throw err;
        }
      }

      return this.submitBackrun({
        victimTxHash: wave.victimTxHash,
        victimRawSignedTx: resolvedVictimRawTx,
        signedBackrunRawTx: signedRawTx,
        targetBlock: target.targetBlock,
        replacementUuid: target.replacementUuid,
        ...(wave.parentBlockHash ? { parentBlockHash: wave.parentBlockHash } : {}),
        ...(wave.originHeadNumber !== undefined ? { originHeadNumber: wave.originHeadNumber } : {}),
        ...(wave.victimSource ? { victimSource: wave.victimSource } : {}),
        ...(wave.prefixTxCount !== undefined ? { prefixTxCount: wave.prefixTxCount } : {}),
        ...(wave.chainedPriorNonce !== undefined ? { chainedPriorNonce: wave.chainedPriorNonce } : {}),
        expectedGrossProfitWeth: wave.expectedGrossProfitWeth,
        expectedBaseGasCostWei: target.expectedBaseGasCostWei,
        coinbaseBidWei: appliedCoinbaseBidWei,
        expectedNetProfitWei: appliedNetProfitWei,
        gasUsed: wave.gasUsed,
        edgeIds: wave.edgeIds,
        amountInWeth: wave.amountInWeth,
        profitToken: wave.profitToken,
        expectedGrossProfitRaw: wave.expectedGrossProfitRaw,
        bribeMode: wave.bribeMode,
        wave: wave.wave,
        evalMs: wave.evalMs,
        ...(targetSession ? { liveSession: targetSession } : {}),
      });
    };

    const primaryTarget = {
      targetBlock: wave.targetBlock,
      replacementUuid: wave.replacementUuid,
      nextBaseFeePerGas: wave.nextBaseFeePerGas,
      expectedBaseGasCostWei: wave.expectedBaseGasCostWei,
      coinbaseBidWei: wave.coinbaseBidWei,
      expectedNetProfitWei: wave.expectedNetProfitWei,
    };

    if (this.targetBlockSpan < 2) {
      return submitSingleTarget(primaryTarget);
    }

    const targets = [primaryTarget];
    const nextBlockNum = wave.targetBlock + 1;
    const maxBaseFeePlus1 = (wave.nextBaseFeePerGas * 9n + 7n) / 8n;
    const baseGasCostPlus1 = wave.gasUsed * maxBaseFeePlus1;
    if (wave.expectedGrossProfitWeth > baseGasCostPlus1 + this.minNetProfitWei) {
      const dist0 = wave.expectedGrossProfitWeth - wave.expectedBaseGasCostWei;
      const dist1 = wave.expectedGrossProfitWeth - baseGasCostPlus1;
      const bid1 = dist0 > 0n ? (dist1 * wave.coinbaseBidWei) / dist0 : wave.coinbaseBidWei;
      const net1 = wave.expectedGrossProfitWeth - baseGasCostPlus1 - bid1;
      if (bid1 >= 0n && bid1 < wave.expectedGrossProfitWeth && net1 >= this.minNetProfitWei) {
        targets.push({
          targetBlock: nextBlockNum,
          replacementUuid: `${wave.victimTxHash}:${nextBlockNum}`,
          nextBaseFeePerGas: maxBaseFeePlus1,
          expectedBaseGasCostWei: baseGasCostPlus1,
          coinbaseBidWei: bid1,
          expectedNetProfitWei: net1,
        });
      }
    }

    const results = await Promise.all(targets.map((t) => submitSingleTarget(t)));
    return results[0]!;
  }

  async submitBackrun(req: BackrunBundleSubmissionRequest): Promise<BuilderBundleSubmissionResult> {
    if (this.bundleMode !== "victim-backrun") {
      throw new Error("submitBackrun requires bundleMode=victim-backrun");
    }
    const rejectReason = this.validateEconomicGate(req);
    if (rejectReason) {
      this.rejectedCount++;
      return {
        channel: "builder",
        mode: this.dryRun ? "dry-run" : "live",
        accepted: false,
        replacementUuid: req.replacementUuid,
        targetBlock: req.targetBlock,
        rejectedReason: rejectReason,
      };
    }

    const builderNames = this.builders.map((b) => b.name);
    if (this.dryRun) {
      this.dryRunLoggedCount++;
      this.activeBundles.set(req.replacementUuid, {
        replacementUuid: req.replacementUuid,
        targetBlock: req.targetBlock,
        ...(req.parentBlockHash ? { parentBlockHash: req.parentBlockHash.toLowerCase() } : {}),
        ...(req.originHeadNumber !== undefined ? { originHeadNumber: req.originHeadNumber } : {}),
        coinbaseBidWei: req.coinbaseBidWei,
        wave: req.wave,
      });
      const backrunDiagId = dryRunBackrunId(req);
      const bundleOrder: readonly [string, string] = [req.victimTxHash.toLowerCase(), backrunDiagId];
      const revertingTxHashes: readonly string[] = this.allowOurTxRevert ? [backrunDiagId] : [];
      this.dryRunBundles.push(
        Object.freeze({
          channel: "builder",
          mode: "dry-run",
          victimTxHash: req.victimTxHash.toLowerCase(),
          targetBlock: req.targetBlock,
          replacementUuid: req.replacementUuid,
          bundleOrder,
          revertingTxHashes,
          builders: builderNames,
          bribeMode: req.bribeMode ?? "coinbase-transfer",
          grossProfitWeth: req.expectedGrossProfitWeth,
          baseGasCostWei: req.expectedBaseGasCostWei,
          coinbaseBidWei: req.coinbaseBidWei,
          netProfitWei: req.expectedNetProfitWei,
          gasUsed: req.gasUsed,
          edgeIds: req.edgeIds,
        }),
      );
      this.appendShadowRecord({
        ts: new Date().toISOString(),
        channel: "builder",
        mode: "dry-run",
        victimTxHash: req.victimTxHash,
        targetBlock: req.targetBlock,
        replacementUuid: req.replacementUuid,
        wave: req.wave,
        bundleOrder,
        txCount: 2,
        revertingTxHashes,
        builders: builderNames,
        profitToken: req.profitToken ?? "WETH",
        bribeMode: req.bribeMode ?? "coinbase-transfer",
        amountInWeth: req.amountInWeth.toString(),
        grossProfitRaw: req.expectedGrossProfitRaw?.toString(),
        grossProfitWeth: req.expectedGrossProfitWeth.toString(),
        baseGasCostWei: req.expectedBaseGasCostWei.toString(),
        coinbaseBidWei: req.coinbaseBidWei.toString(),
        netProfitWei: req.expectedNetProfitWei.toString(),
        gasUsed: req.gasUsed.toString(),
        hops: req.edgeIds.length,
        edgeIds: req.edgeIds,
        evalMs: Math.round(req.evalMs * 100) / 100,
      });
      this.log(
        "info",
        `[DRY-RUN] wave=${req.wave} target=${req.targetBlock} victim=${req.victimTxHash.slice(0, 14)} ` +
          `builders=${builderNames.join(",")} gross=${ethers.formatEther(req.expectedGrossProfitWeth)} ` +
          `bid=${ethers.formatEther(req.coinbaseBidWei)} net=${ethers.formatEther(req.expectedNetProfitWei)} ETH evalMs=${req.evalMs.toFixed(1)}`,
      );
      return {
        channel: "builder",
        mode: "dry-run",
        accepted: true,
        replacementUuid: req.replacementUuid,
        targetBlock: req.targetBlock,
        bundleOrder,
        revertingTxHashes,
      };
    }

    if (!RAW_TX_RE.test(req.signedBackrunRawTx)) {
      this.rejectedCount++;
      return {
        channel: "builder",
        mode: "live",
        accepted: false,
        replacementUuid: req.replacementUuid,
        targetBlock: req.targetBlock,
        rejectedReason: "missing_signed_raw_tx",
      };
    }

    const { payload, backrunTxHash } = buildSafeBuilderBundlePayload({
      victimTxHash: req.victimTxHash,
      victimRawSignedTx: req.victimRawSignedTx!,
      signedBackrunRawTx: req.signedBackrunRawTx,
      targetBlock: req.targetBlock,
      replacementUuid: req.replacementUuid,
      allowOurTxRevert: this.allowOurTxRevert,
    });

    const priorRec = this.activeBundles.get(req.replacementUuid);
    const nextRec: ActiveBundleRecord = {
      replacementUuid: req.replacementUuid,
      targetBlock: req.targetBlock,
      ...(req.parentBlockHash ? { parentBlockHash: req.parentBlockHash.toLowerCase() } : {}),
      ...(req.originHeadNumber !== undefined ? { originHeadNumber: req.originHeadNumber } : {}),
      coinbaseBidWei: req.coinbaseBidWei,
      wave: req.wave,
    };
    if (!priorRec || priorRec.targetBlock !== req.targetBlock || req.coinbaseBidWei > priorRec.coinbaseBidWei) {
      this.activeBundles.set(req.replacementUuid, nextRec);
    }

    const t0 = performance.now();
    const activeSession =
      req.liveSession ??
      this.opts.boundedSession ??
      captureBoundedLiveSession({
        wallet: this.wallet!.address,
        executor: this.opts.executorAddress!,
        chainId: this.opts.chainId ?? 1,
        targetBlock: req.targetBlock,
        mode: "backrun",
        profitMode: resolveProfitMode(this.opts.profitMode),
      });
    activeSession?.assertActive();

    const submissionId = req.replacementUuid;
    const settled = await Promise.allSettled(
      this.builders.map((b) =>
        this.transport.sendToBuilder(b, payload, this.wallet!, activeSession, {
          evidence: this.opts.evidence,
          txHash: backrunTxHash,
          submissionId,
          targetBlock: req.targetBlock,
        }),
      ),
    );
    const rttMs = performance.now() - t0;

    const builderResults: SubmitResult[] = settled.map((r, i) => {
      const b = this.builders[i]!;
      if (r.status === "fulfilled") return { ...r.value, backrunTxHash };
      return {
        builder: b.name,
        accepted: false,
        ...(b.name === "titan" ? { receiptStatus: "unconfirmed" as const } : {}),
        backrunTxHash,
        error: r.reason instanceof Error ? r.reason.message : String(r.reason),
      };
    });

    const anyAccepted = builderResults.some((r) => r.accepted);
    const bundleHash = builderResults.find((r) => r.accepted && r.bundleHash)?.bundleHash;
    if (!anyAccepted) {
      if (this.activeBundles.get(req.replacementUuid) === nextRec) {
        if (priorRec) this.activeBundles.set(req.replacementUuid, priorRec);
        else this.activeBundles.delete(req.replacementUuid);
      }
      this.rejectedCount++;
    } else {
      this.submittedCount++;
    }

    const bundleOrder: readonly [string, string] = [req.victimTxHash.toLowerCase(), backrunTxHash];
    const revertingTxHashes = payload.revertingTxHashes ?? [];
    this.appendShadowRecord({
      ts: new Date().toISOString(),
      channel: "builder",
      mode: "live",
      accepted: anyAccepted,
      ...(bundleHash ? { bundleHash } : {}),
      victimTxHash: req.victimTxHash,
      backrunTxHash,
      targetBlock: req.targetBlock,
      replacementUuid: req.replacementUuid,
      wave: req.wave,
      bundleOrder,
      txCount: 2,
      revertingTxHashes,
      builders: builderNames,
      builderResults: builderResults.map((r) => ({
        builder: r.builder,
        accepted: r.accepted,
        ...(r.receiptStatus ? { receiptStatus: r.receiptStatus } : {}),
        ...(r.bundleHash ? { bundleHash: r.bundleHash } : {}),
        ...(r.error ? { error: r.error } : {}),
      })),
      profitToken: req.profitToken ?? "WETH",
      bribeMode: req.bribeMode ?? "coinbase-transfer",
      amountInWeth: req.amountInWeth.toString(),
      grossProfitRaw: req.expectedGrossProfitRaw?.toString(),
      grossProfitWeth: req.expectedGrossProfitWeth.toString(),
      baseGasCostWei: req.expectedBaseGasCostWei.toString(),
      coinbaseBidWei: req.coinbaseBidWei.toString(),
      netProfitWei: req.expectedNetProfitWei.toString(),
      gasUsed: req.gasUsed.toString(),
      hops: req.edgeIds.length,
      edgeIds: req.edgeIds,
      rpcRttMs: Math.round(rttMs * 100) / 100,
      evalMs: Math.round(req.evalMs * 100) / 100,
    });
    this.log(
      anyAccepted ? "info" : "warn",
      `[LIVE] ${anyAccepted ? "submitted" : "rejected"} wave=${req.wave} target=${req.targetBlock} ` +
        `accepted=${builderResults.filter((r) => r.accepted).length}/${builderResults.length} ` +
        `profitTok=${(req.profitToken ?? "WETH").slice(0, 10)} mode=${req.bribeMode ?? "coinbase-transfer"} ` +
        `bid=${ethers.formatEther(req.coinbaseBidWei)} net=${ethers.formatEther(req.expectedNetProfitWei)} ETH rtt=${rttMs.toFixed(1)}ms`,
    );

    return {
      channel: "builder",
      mode: "live",
      accepted: anyAccepted,
      ...(bundleHash ? { bundleHash } : {}),
      replacementUuid: req.replacementUuid,
      targetBlock: req.targetBlock,
      rpcRttMs: rttMs,
      bundleOrder,
      revertingTxHashes,
      builderResults,
      ...(!anyAccepted ? { rejectedReason: "all_builders_rejected" } : {}),
    };
  }

  private validateStateStreamEconomicGate(req: StateStreamBundleSubmissionRequest): string | null {
    if (!HASH_RE.test(req.signalId)) {
      return "invalid_signal_id";
    }
    if (!Number.isSafeInteger(req.targetBlock) || req.targetBlock <= 0) {
      return "invalid_target_block";
    }
    const headErr = this.checkHeadFreshness(
      req.targetBlock,
      req.parentBlockHash,
      req.originHeadNumber,
    );
    if (headErr) {
      return headErr;
    }
    const standingReject = this.checkLiveStandingGuard(
      req.edgeIds,
      req.tokenEdges,
      req.leavesStandingPosition,
    );
    if (standingReject) {
      return standingReject;
    }
    if (req.expectedGrossProfitWeth <= 0n) {
      return "non_positive_gross_profit";
    }
    if (req.coinbaseBidWei < 0n || req.coinbaseBidWei >= req.expectedGrossProfitWeth) {
      return "invalid_coinbase_bid";
    }
    const computedNet =
      req.expectedGrossProfitWeth - req.expectedBaseGasCostWei - req.coinbaseBidWei;
    if (computedNet !== req.expectedNetProfitWei || computedNet < this.minNetProfitWei) {
      return "net_profit_below_min_threshold";
    }
    const prior = this.activeStateStreamBundle;
    if (prior && prior.targetBlock === req.targetBlock) {
      const bpsStep = (prior.coinbaseBidWei * this.stateStreamMinBidStepBps + 9_999n) / 10_000n;
      const step = bpsStep > this.stateStreamMinBidStepWei ? bpsStep : this.stateStreamMinBidStepWei;
      const minRequiredBid = prior.coinbaseBidWei + (step > 0n ? step : 1n);
      if (req.coinbaseBidWei < minRequiredBid) {
        return "state_stream_bid_below_step_threshold";
      }
    }
    return null;
  }

  /**
   * Signs and submits a strictly atomic 1-tx `[ourSignedArbTx]` bundle for `builder-state-stream`.
   * Reuses deterministic `replacementUuid` per block with bid-step replacement; never sends active cancels.
   */
  async submitStateStreamWave(wave: BackrunEvaluatedWave): Promise<BuilderBundleSubmissionResult> {
    if (this.bundleMode !== "state-stream-atomic") {
      throw new Error("submitStateStreamWave requires bundleMode=state-stream-atomic");
    }
    if (!this.dryRun) {
      const standingReject = this.checkLiveStandingGuard(wave.edgeIds);
      if (standingReject) {
        this.rejectedCount++;
        return {
          channel: "builder",
          bundleMode: "state-stream-atomic",
          mode: "live",
          accepted: false,
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: standingReject,
        };
      }
    }

    let signedRawTx = "0x";
    let appliedCoinbaseBidWei = wave.coinbaseBidWei;
    let appliedNetProfitWei = wave.expectedNetProfitWei;
    let activeSession: BoundedLiveSession | null = this.opts.boundedSession ?? null;

    if (!this.dryRun) {
      if (!this.wallet || !this.opts.executorAddress || !this.opts.getOwnerNonce) {
        throw new Error("live state-stream signing requires wallet, executorAddress, and getOwnerNonce");
      }
      // Check bid-step BEFORE signing / hitting RPC nonce.
      const preGateReject = this.validateStateStreamEconomicGate({
        signalId: wave.victimTxHash,
        signedArbRawTx: "0x",
        targetBlock: wave.targetBlock,
        replacementUuid: wave.replacementUuid,
        ...(wave.parentBlockHash ? { parentBlockHash: wave.parentBlockHash } : {}),
        ...(wave.originHeadNumber !== undefined ? { originHeadNumber: wave.originHeadNumber } : {}),
        expectedGrossProfitWeth: wave.expectedGrossProfitWeth,
        expectedBaseGasCostWei: wave.expectedBaseGasCostWei,
        coinbaseBidWei: wave.coinbaseBidWei,
        expectedNetProfitWei: wave.expectedNetProfitWei,
        gasUsed: wave.gasUsed,
        edgeIds: wave.edgeIds,
        amountInWeth: wave.amountInWeth,
        profitToken: wave.profitToken,
        expectedGrossProfitRaw: wave.expectedGrossProfitRaw,
        bribeMode: wave.bribeMode,
        wave: wave.wave,
        evalMs: wave.evalMs,
      });
      if (preGateReject) {
        this.rejectedCount++;
        return {
          channel: "builder",
          bundleMode: "state-stream-atomic",
          mode: "live",
          accepted: false,
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: preGateReject,
        };
      }

      this.opts.boundedSession?.assertActive();
      const primarySession = captureBoundedLiveSession({
        wallet: this.wallet.address,
        executor: this.opts.executorAddress,
        chainId: this.opts.chainId ?? 1,
        targetBlock: wave.targetBlock,
        mode: "backrun",
        profitMode: resolveProfitMode(this.opts.profitMode),
      });
      primarySession?.assertActive();
      const nonce = await this.opts.getOwnerNonce(this.wallet.address, wave.parentBlockHash);
      const walletBalance = this.opts.getOwnerBalanceWei
        ? await this.opts.getOwnerBalanceWei(this.wallet.address, wave.parentBlockHash)
        : 100n * 10n ** 18n;
      const postNonceHeadErr = this.checkHeadFreshness(
        wave.targetBlock,
        wave.parentBlockHash,
        wave.originHeadNumber,
      );
      if (postNonceHeadErr) {
        this.rejectedCount++;
        return {
          channel: "builder",
          bundleMode: "state-stream-atomic",
          mode: "live",
          accepted: false,
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: postNonceHeadErr,
        };
      }

      try {
        this.opts.boundedSession?.assertActive();
        const signed = await buildSignedBackrunTx({
          calldataHex: wave.executeCalldataHex,
          gasUsed: Number(wave.gasUsed),
          wallet: this.wallet,
          botvmAddress: this.opts.executorAddress,
          bribeWei: wave.coinbaseBidWei,
          maxBaseFeePerGas: wave.nextBaseFeePerGas,
          targetBlock: wave.targetBlock,
          chainId: this.opts.chainId ?? 1,
          submissionMode: "backrun",
          profitMode: resolveProfitMode(this.opts.profitMode),
          bribeGasBasis: "measured-gas",
          bribePaymentMode: wave.bribeMode ?? "coinbase-transfer",
          nativeCoinbaseSweep: true,
          fastV3SweepSupported: wave.fastV3SweepSupported ?? true,
          preWethBalance: wave.preWethBalance,
          profitToken: wave.profitToken ?? ADDR.WETH,
          expectedProfit: wave.expectedGrossProfitRaw ?? wave.expectedGrossProfitWeth,
          expectedProfitEth: wave.expectedGrossProfitWeth,
          nonceOverride: nonce,
          walletBalanceOverride: walletBalance,
          evidence: this.opts.evidence,
        });
        signedRawTx = signed.signedBackrunTx;
        activeSession = signed.liveSession ?? primarySession ?? this.opts.boundedSession ?? null;
        if ((wave.bribeMode ?? "coinbase-transfer") === "gas-priority-fee") {
          appliedCoinbaseBidWei = signed.fees.estimatedBribeWei;
          appliedNetProfitWei =
            wave.expectedGrossProfitWeth - wave.expectedBaseGasCostWei - appliedCoinbaseBidWei;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/wallet cannot cover/i.test(msg)) {
          this.rejectedCount++;
          this.log(
            "warn",
            `rejected state-stream target=${wave.targetBlock}: wallet_gas_reserve_insufficient (${msg})`,
          );
          return {
            channel: "builder",
            bundleMode: "state-stream-atomic",
            mode: "live",
            accepted: false,
            replacementUuid: wave.replacementUuid,
            targetBlock: wave.targetBlock,
            rejectedReason: "wallet_gas_reserve_insufficient",
          };
        }
        throw err;
      }
    }

    return this.submitStateStreamBundle({
      signalId: wave.victimTxHash,
      signedArbRawTx: signedRawTx,
      targetBlock: wave.targetBlock,
      replacementUuid: wave.replacementUuid,
      ...(wave.parentBlockHash ? { parentBlockHash: wave.parentBlockHash } : {}),
      ...(wave.originHeadNumber !== undefined ? { originHeadNumber: wave.originHeadNumber } : {}),
      expectedGrossProfitWeth: wave.expectedGrossProfitWeth,
      expectedBaseGasCostWei: wave.expectedBaseGasCostWei,
      coinbaseBidWei: appliedCoinbaseBidWei,
      expectedNetProfitWei: appliedNetProfitWei,
      gasUsed: wave.gasUsed,
      edgeIds: wave.edgeIds,
      amountInWeth: wave.amountInWeth,
      profitToken: wave.profitToken,
      expectedGrossProfitRaw: wave.expectedGrossProfitRaw,
      bribeMode: wave.bribeMode,
      wave: wave.wave,
      evalMs: wave.evalMs,
      ...(activeSession ? { liveSession: activeSession } : {}),
    });
  }

  async submitStateStreamBundle(
    req: StateStreamBundleSubmissionRequest,
  ): Promise<BuilderBundleSubmissionResult> {
    if (this.bundleMode !== "state-stream-atomic") {
      throw new Error("submitStateStreamBundle requires bundleMode=state-stream-atomic");
    }
    const rejectReason = this.validateStateStreamEconomicGate(req);
    if (rejectReason) {
      this.rejectedCount++;
      return {
        channel: "builder",
        bundleMode: "state-stream-atomic",
        mode: this.dryRun ? "dry-run" : "live",
        accepted: false,
        replacementUuid: req.replacementUuid,
        targetBlock: req.targetBlock,
        rejectedReason: rejectReason,
      };
    }

    const builderNames = this.builders.map((b) => b.name);
    if (this.dryRun) {
      this.dryRunLoggedCount++;
      this.activeStateStreamBundle = {
        signalId: req.signalId.toLowerCase(),
        targetBlock: req.targetBlock,
        ...(req.parentBlockHash ? { parentBlockHash: req.parentBlockHash.toLowerCase() } : {}),
        ...(req.originHeadNumber !== undefined ? { originHeadNumber: req.originHeadNumber } : {}),
        replacementUuid: req.replacementUuid,
        coinbaseBidWei: req.coinbaseBidWei,
        edgeIds: req.edgeIds,
      };
      const arbDiagId = dryRunStateStreamArbId(req);
      const bundleOrder: readonly [string] = [arbDiagId];
      const revertingTxHashes: readonly string[] = [];
      this.dryRunBundles.push(
        Object.freeze({
          channel: "builder",
          bundleMode: "state-stream-atomic",
          mode: "dry-run",
          victimTxHash: req.signalId.toLowerCase(),
          targetBlock: req.targetBlock,
          replacementUuid: req.replacementUuid,
          bundleOrder,
          revertingTxHashes,
          builders: builderNames,
          bribeMode: req.bribeMode ?? "coinbase-transfer",
          grossProfitWeth: req.expectedGrossProfitWeth,
          baseGasCostWei: req.expectedBaseGasCostWei,
          coinbaseBidWei: req.coinbaseBidWei,
          netProfitWei: req.expectedNetProfitWei,
          gasUsed: req.gasUsed,
          edgeIds: req.edgeIds,
        }),
      );
      this.appendShadowRecord({
        ts: new Date().toISOString(),
        channel: "builder",
        bundleMode: "state-stream-atomic",
        mode: "dry-run",
        signalId: req.signalId,
        targetBlock: req.targetBlock,
        replacementUuid: req.replacementUuid,
        wave: req.wave,
        bundleOrder,
        txCount: 1,
        revertingTxHashes,
        builders: builderNames,
        profitToken: req.profitToken ?? "WETH",
        bribeMode: req.bribeMode ?? "coinbase-transfer",
        amountInWeth: req.amountInWeth.toString(),
        grossProfitRaw: req.expectedGrossProfitRaw?.toString(),
        grossProfitWeth: req.expectedGrossProfitWeth.toString(),
        baseGasCostWei: req.expectedBaseGasCostWei.toString(),
        coinbaseBidWei: req.coinbaseBidWei.toString(),
        netProfitWei: req.expectedNetProfitWei.toString(),
        gasUsed: req.gasUsed.toString(),
        hops: req.edgeIds.length,
        edgeIds: req.edgeIds,
        evalMs: Math.round(req.evalMs * 100) / 100,
      });
      this.log(
        "info",
        `[STATE-STREAM DRY-RUN] wave=${req.wave} target=${req.targetBlock} uuid=${req.replacementUuid} ` +
          `builders=${builderNames.join(",")} gross=${ethers.formatEther(req.expectedGrossProfitWeth)} ` +
          `bid=${ethers.formatEther(req.coinbaseBidWei)} net=${ethers.formatEther(req.expectedNetProfitWei)} ETH evalMs=${req.evalMs.toFixed(1)}`,
      );
      return {
        channel: "builder",
        bundleMode: "state-stream-atomic",
        mode: "dry-run",
        accepted: true,
        replacementUuid: req.replacementUuid,
        targetBlock: req.targetBlock,
        bundleOrder,
        revertingTxHashes,
      };
    }

    if (!RAW_TX_RE.test(req.signedArbRawTx)) {
      this.rejectedCount++;
      return {
        channel: "builder",
        bundleMode: "state-stream-atomic",
        mode: "live",
        accepted: false,
        replacementUuid: req.replacementUuid,
        targetBlock: req.targetBlock,
        rejectedReason: "missing_signed_raw_tx",
      };
    }

    const { payload, arbTxHash } = buildSafeStateStreamBundlePayload({
      signedArbRawTx: req.signedArbRawTx,
      targetBlock: req.targetBlock,
      replacementUuid: req.replacementUuid,
    });

    const priorRec = this.activeStateStreamBundle;
    const nextRec = {
      signalId: req.signalId.toLowerCase(),
      targetBlock: req.targetBlock,
      ...(req.parentBlockHash ? { parentBlockHash: req.parentBlockHash.toLowerCase() } : {}),
      ...(req.originHeadNumber !== undefined ? { originHeadNumber: req.originHeadNumber } : {}),
      replacementUuid: req.replacementUuid,
      coinbaseBidWei: req.coinbaseBidWei,
      edgeIds: req.edgeIds,
    };
    this.activeStateStreamBundle = nextRec;

    const t0 = performance.now();
    const activeSession =
      req.liveSession ??
      this.opts.boundedSession ??
      captureBoundedLiveSession({
        wallet: this.wallet!.address,
        executor: this.opts.executorAddress!,
        chainId: this.opts.chainId ?? 1,
        targetBlock: req.targetBlock,
        mode: "backrun",
        profitMode: resolveProfitMode(this.opts.profitMode),
      });
    activeSession?.assertActive();

    const settled = await Promise.allSettled(
      this.builders.map((b) =>
        this.transport.sendToBuilder(b, payload, this.wallet!, activeSession, {
          evidence: this.opts.evidence,
          txHash: arbTxHash,
          submissionId: req.replacementUuid,
          targetBlock: req.targetBlock,
        }),
      ),
    );
    const rttMs = performance.now() - t0;

    const builderResults: SubmitResult[] = settled.map((r, i) => {
      const b = this.builders[i]!;
      if (r.status === "fulfilled") return { ...r.value, backrunTxHash: arbTxHash };
      return {
        builder: b.name,
        accepted: false,
        ...(b.name === "titan" ? { receiptStatus: "unconfirmed" as const } : {}),
        backrunTxHash: arbTxHash,
        error: r.reason instanceof Error ? r.reason.message : String(r.reason),
      };
    });

    const anyAccepted = builderResults.some((r) => r.accepted);
    const bundleHash = builderResults.find((r) => r.accepted && r.bundleHash)?.bundleHash;
    if (!anyAccepted) {
      if (this.activeStateStreamBundle === nextRec) {
        this.activeStateStreamBundle = priorRec;
      }
      this.rejectedCount++;
    } else {
      this.submittedCount++;
    }

    const bundleOrder: readonly [string] = [arbTxHash];
    const revertingTxHashes: readonly string[] = [];
    this.appendShadowRecord({
      ts: new Date().toISOString(),
      channel: "builder",
      bundleMode: "state-stream-atomic",
      mode: "live",
      accepted: anyAccepted,
      ...(bundleHash ? { bundleHash } : {}),
      signalId: req.signalId,
      arbTxHash,
      targetBlock: req.targetBlock,
      replacementUuid: req.replacementUuid,
      wave: req.wave,
      bundleOrder,
      txCount: 1,
      revertingTxHashes,
      builders: builderNames,
      builderResults: builderResults.map((r) => ({
        builder: r.builder,
        accepted: r.accepted,
        ...(r.receiptStatus ? { receiptStatus: r.receiptStatus } : {}),
        ...(r.bundleHash ? { bundleHash: r.bundleHash } : {}),
        ...(r.error ? { error: r.error } : {}),
      })),
      profitToken: req.profitToken ?? "WETH",
      bribeMode: req.bribeMode ?? "coinbase-transfer",
      amountInWeth: req.amountInWeth.toString(),
      grossProfitRaw: req.expectedGrossProfitRaw?.toString(),
      grossProfitWeth: req.expectedGrossProfitWeth.toString(),
      baseGasCostWei: req.expectedBaseGasCostWei.toString(),
      coinbaseBidWei: req.coinbaseBidWei.toString(),
      netProfitWei: req.expectedNetProfitWei.toString(),
      gasUsed: req.gasUsed.toString(),
      hops: req.edgeIds.length,
      edgeIds: req.edgeIds,
      rpcRttMs: Math.round(rttMs * 100) / 100,
      evalMs: Math.round(req.evalMs * 100) / 100,
    });
    this.log(
      anyAccepted ? "info" : "warn",
      `[STATE-STREAM LIVE] ${anyAccepted ? "submitted" : "rejected"} wave=${req.wave} target=${req.targetBlock} ` +
        `accepted=${builderResults.filter((r) => r.accepted).length}/${builderResults.length} ` +
        `profitTok=${(req.profitToken ?? "WETH").slice(0, 10)} mode=${req.bribeMode ?? "coinbase-transfer"} ` +
        `bid=${ethers.formatEther(req.coinbaseBidWei)} net=${ethers.formatEther(req.expectedNetProfitWei)} ETH rtt=${rttMs.toFixed(1)}ms`,
    );

    return {
      channel: "builder",
      bundleMode: "state-stream-atomic",
      mode: "live",
      accepted: anyAccepted,
      ...(bundleHash ? { bundleHash } : {}),
      replacementUuid: req.replacementUuid,
      targetBlock: req.targetBlock,
      rpcRttMs: rttMs,
      bundleOrder,
      revertingTxHashes,
      builderResults,
      ...(!anyAccepted ? { rejectedReason: "all_builders_rejected" } : {}),
    };
  }

  private resolveCancelTargetBuilders(): readonly BuilderEndpoint[] {
    return this.builders.filter(
      (b) =>
        b.supportsCancel === true ||
        b.authSigner ||
        b.name === "titan" ||
        b.name === "beaverbuild" ||
        b.name === "bombora",
    );
  }

  private async dispatchRemoteCancel(replacementUuid: string, targetBlock?: number): Promise<boolean> {
    if (this.dryRun) {
      this.cancelledCount++;
      return true;
    }
    if (!this.wallet || !this.transport.cancelAtBuilder) return false;
    const cancelTargets = this.resolveCancelTargetBuilders();
    if (cancelTargets.length === 0) return false;
    this.cancelRequestedCount += cancelTargets.length;
    const settled = await Promise.allSettled(
      cancelTargets.map((b) =>
        this.transport.cancelAtBuilder!(b, replacementUuid, this.wallet!, {
          evidence: this.opts.evidence,
          txHash: replacementUuid,
          ...(targetBlock !== undefined ? { targetBlock } : {}),
        }),
      ),
    );
    const confirmedOnBuilders = settled.filter(
      (r) => r.status === "fulfilled" && r.value === true,
    ).length;
    this.cancelConfirmedCount += confirmedOnBuilders;
    const anyOk = confirmedOnBuilders > 0;
    if (anyOk) this.cancelledCount++;
    return anyOk;
  }

  async cancelBackrun(replacementUuid: string): Promise<boolean> {
    const rec = this.activeBundles.get(replacementUuid);
    this.activeBundles.delete(replacementUuid);
    return this.dispatchRemoteCancel(replacementUuid, rec?.targetBlock);
  }

  /** Cancels the active 1-tx state-stream bundle (if matching or any) and clears local bid floor. */
  async cancelStateStreamBundle(replacementUuid?: string): Promise<boolean> {
    const rec = this.activeStateStreamBundle;
    if (!rec) return false;
    if (replacementUuid !== undefined && rec.replacementUuid !== replacementUuid) {
      return false;
    }
    this.activeStateStreamBundle = null;
    return this.dispatchRemoteCancel(rec.replacementUuid, rec.targetBlock);
  }

  /**
   * Cancels and evicts any active bundles whose targetBlock is <= newHeadBlock OR whose
   * parentBlockHash was invalidated by a same-height reorg at `newHeadBlock`.
   */
  async cancelExpiredBundles(newHeadBlock: number, canonicalHeadHash?: string): Promise<number> {
    let count = 0;
    for (const [uuid, rec] of [...this.activeBundles.entries()]) {
      if (isBundleStaleForCanonicalHead(rec, newHeadBlock, canonicalHeadHash)) {
        this.expiredEvictedCount++;
        await this.cancelBackrun(uuid).catch(() => {});
        count++;
      }
    }
    if (
      this.activeStateStreamBundle &&
      isBundleStaleForCanonicalHead(this.activeStateStreamBundle, newHeadBlock, canonicalHeadHash)
    ) {
      const uuid = this.activeStateStreamBundle.replacementUuid;
      this.expiredEvictedCount++;
      await this.cancelStateStreamBundle(uuid).catch(() => {});
      count++;
    }
    return count;
  }
}
