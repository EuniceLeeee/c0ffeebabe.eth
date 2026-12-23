import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ethers } from "ethers";
import { captureBoundedLiveSession, type BoundedLiveSession } from "../../shared/bounded-live-session.js";
import { resolveProfitMode, type ProfitMode } from "../../shared/profit-mode.js";
import {
  assertServoEndpointAllowed,
  DEFAULT_SERVO_WS_URL,
  type ServoSendBundleParams,
} from "../orderflow/servo-source.js";
import {
  DEFAULT_CREDIT_LIVE_MARKER_PATH,
  evaluateStandingGuard,
  type StandingGuardEdge,
} from "../standing-guard.js";
import {
  scrubBackrunSecrets,
  type BackrunBundleExecutor,
  type BackrunBundleSubmissionRequest,
  type BackrunBundleSubmissionResult,
  type BackrunRedactionSecrets,
} from "../backrun/types.js";
import { backrunTargets, signBackrunTarget, type BackrunTarget } from "./backrun-targets.js";
import { normalizeBackrunTargetBlockSpan, type BackrunTargetBlockSpan } from "./execution-core.js";
import type { BackrunEvaluatedWave } from "../backrun/victim-evaluator.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH32_RE = /^0x[0-9a-f]{64}$/i;

/**
 * Deterministic RFC-4122 UUID derivation for SERVO 2.0 `replacementUuid`.
 * SERVO rejects bids with non-UUID `replacementUuid` values, while shared evaluator
 * logical keys are `<txHash>:<targetBlock>`. Wave 1 and Wave 2 share the exact same
 * logical key and therefore map deterministically to the same valid wire UUID.
 */
export function encodeServoWireReplacementUuid(logicalKey: string): string {
  const trimmed = logicalKey.trim();
  if (UUID_RE.test(trimmed)) return trimmed.toLowerCase();
  const digest = createHash("sha256")
    .update(`mev-servo-replacement-v1|${trimmed}`)
    .digest();
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface ServoBundleTransport {
  readonly endpointUrl: string;
  sendBundle(params: ServoSendBundleParams): Promise<string>;
}

export interface ServoExecutorOptions {
  readonly transport: ServoBundleTransport;
  readonly dryRun?: boolean;
  readonly allowLiveSubmission?: boolean;
  readonly allowLocalhostForTests?: boolean;
  readonly minNetProfitWei?: bigint;
  readonly shadowLogPath?: string;
  readonly signerPrivateKey?: string;
  readonly executorAddress?: string;
  readonly chainId?: number;
  /**
   * Number of consecutive target blocks to cover per wave (`1`, `2`, or `3` in parallel with
   * the same nonce and compounded +12.5%/block baseFee headroom). Defaults to `1`.
   */
  readonly targetBlockSpan?: BackrunTargetBlockSpan;
  readonly creditLiveMarkerPath?: string;
  readonly resolveEdgeForStandingGuard?: (edgeId: string) => StandingGuardEdge | undefined;
  readonly provider?: Pick<ethers.JsonRpcProvider, "getBalance" | "getCode">;
  readonly getOwnerNonce?: (ownerAddress: string, pinnedHeadHash?: string) => Promise<number>;
  readonly getOwnerBalanceWei?: (ownerAddress: string, pinnedHeadHash?: string) => Promise<bigint> | bigint;
  readonly getCurrentHead?: () => { readonly number: number; readonly hash: string } | undefined;
  readonly boundedSession?: BoundedLiveSession | null;
  readonly profitMode?: ProfitMode;
  readonly redactionSecrets?: BackrunRedactionSecrets;
  readonly onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}

interface ActiveServoBundleRecord {
  readonly replacementUuid: string;
  readonly wireReplacementUuid: string;
  readonly targetBlock: number;
  readonly parentBlockHash?: string;
  readonly originHeadNumber?: number;
  readonly coinbaseBidWei: bigint;
  readonly wave: 1 | 2;
}

function isServoBundleStaleForHead(
  rec: ActiveServoBundleRecord,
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

/**
 * Exclusive SERVO 2.0 backrun bundle transport executor.
 *
 * Strictly follows the "converge -> diverge -> converge" execution boundary:
 *   - All signing, fee selection (`gas-priority-fee` vs `coinbase-transfer`), and sweep
 *     calldata flow exclusively through shared `backrunTargets` + `signBackrunTarget`.
 *   - Physical host allowlist (`ethereum-rpc.servo.auction`) enforced on EVERY submit.
 *   - Explicit positive `blockNumber` ALWAYS required (never omitted for 5-block retry).
 *   - Valid RFC-4122 `replacementUuid` deterministically derived for Wave 1 -> Wave 2 upgrade.
 *   - Full ordered `victimTxHashes` preserved for multi-tx `newPendingBundles`.
 *   - Never sends unsupported `eth_cancelBundle` (SERVO 2.0 FAQ: cancellation unsupported).
 */
export class ServoExecutor implements BackrunBundleExecutor {
  readonly name = "servo-executor";
  readonly dryRun: boolean;
  readonly targetBlockSpan: BackrunTargetBlockSpan;
  private readonly minNetProfitWei: bigint;
  private readonly creditMarkerPath: string;
  private readonly wallet?: ethers.Wallet;
  private readonly activeBundles = new Map<string, ActiveServoBundleRecord>();

  public submittedCount = 0;
  public dryRunLoggedCount = 0;
  public rejectedCount = 0;
  public expiredEvictedCount = 0;

  constructor(private readonly opts: ServoExecutorOptions) {
    assertServoEndpointAllowed(opts.transport.endpointUrl || DEFAULT_SERVO_WS_URL, {
      allowLocalhostForTests: opts.allowLocalhostForTests,
    });
    this.dryRun = opts.dryRun ?? true;
    this.targetBlockSpan = normalizeBackrunTargetBlockSpan(opts.targetBlockSpan, 1);
    this.minNetProfitWei = opts.minNetProfitWei ?? 1_000_000_000_000n;
    this.creditMarkerPath =
      opts.creditLiveMarkerPath ??
      process.env.SEARCHER_CREDIT_LIVE_MARKER_PATH?.trim() ??
      DEFAULT_CREDIT_LIVE_MARKER_PATH;
    if (!this.dryRun) {
      if (opts.allowLiveSubmission !== true) {
        throw new Error(
          "ServoExecutor live submission requires explicit allowLiveSubmission=true alongside dryRun=false",
        );
      }
      if (!opts.signerPrivateKey?.trim()) {
        throw new Error("ServoExecutor live mode requires signerPrivateKey (OWNER_PRIVATE_KEY)");
      }
      if (!opts.executorAddress || !/^0x[0-9a-fA-F]{40}$/.test(opts.executorAddress)) {
        throw new Error("ServoExecutor live mode requires valid executorAddress");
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
    const line = `[searcher/servo-channel] ${clean}`;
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
          ? edgeIds.map(
              (id) => this.opts.resolveEdgeForStandingGuard!(id) ?? { leavesStandingPosition: true },
            )
          : leavesStandingPosition === true
            ? [{ leavesStandingPosition: true }]
            : [];
    if (guardEdges.length === 0) return null;
    const guard = evaluateStandingGuard(guardEdges, this.creditMarkerPath);
    return guard.allowed ? null : guard.reason;
  }

  private checkHeadFreshness(
    targetBlock: number,
    parentBlockHash?: string,
    originHeadNumber?: number,
  ): string | null {
    if (!this.opts.getCurrentHead) return null;
    const liveHead = this.opts.getCurrentHead();
    if (!liveHead) return "missing_canonical_head";
    if (targetBlock <= liveHead.number) return "stale_target_block";
    if (parentBlockHash) {
      const expectedOrigin = originHeadNumber ?? targetBlock - 1;
      if (liveHead.number > expectedOrigin) return "stale_target_block";
      if (
        liveHead.number !== expectedOrigin ||
        liveHead.hash.toLowerCase() !== parentBlockHash.toLowerCase()
      ) {
        return "stale_parent_block_hash";
      }
    }
    return null;
  }

  private resolveOrderedVictimTxHashes(req: BackrunBundleSubmissionRequest): readonly string[] | null {
    const list =
      req.victimTxHashes && req.victimTxHashes.length > 0 ? req.victimTxHashes : [req.victimTxHash];
    const normalized: string[] = [];
    for (const h of list) {
      if (!HASH32_RE.test(h)) return null;
      normalized.push(h.toLowerCase());
    }
    if (!HASH32_RE.test(req.victimTxHash)) return null;
    if (normalized[normalized.length - 1] !== req.victimTxHash.toLowerCase()) {
      return null;
    }
    return normalized;
  }

  private validateEconomicGate(req: BackrunBundleSubmissionRequest): string | null {
    if (!this.resolveOrderedVictimTxHashes(req)) {
      return "invalid_victim_tx_hash";
    }
    const headErr = this.checkHeadFreshness(
      req.targetBlock,
      req.parentBlockHash,
      req.originHeadNumber,
    );
    if (headErr) return headErr;
    if (!Number.isSafeInteger(req.targetBlock) || req.targetBlock <= 0) {
      return "invalid_target_block";
    }
    const standingReject = this.checkLiveStandingGuard(
      req.edgeIds,
      req.tokenEdges,
      req.leavesStandingPosition,
    );
    if (standingReject) return standingReject;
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
    victimTxHashes?: readonly string[],
  ): Promise<BackrunBundleSubmissionResult> {
    if (wave.victimSource === "public-atomic") {
      throw new Error("atomic wave cannot carry a victim");
    }
    if (wave.victimSource !== undefined && wave.victimSource !== "servo") {
      throw new Error(`SERVO channel isolation violation: refused wave source=${wave.victimSource}`);
    }
    const preSignHeadErr =
      wave.checkQuoteValidity?.() ??
      this.checkHeadFreshness(wave.targetBlock, wave.parentBlockHash, wave.originHeadNumber);
    if (preSignHeadErr) {
      this.rejectedCount++;
      return {
        mode: this.dryRun ? "dry-run" : "live",
        accepted: false,
        replacementUuid: wave.replacementUuid,
        targetBlock: wave.targetBlock,
        rejectedReason: preSignHeadErr,
      };
    }
    if (!this.dryRun) {
      const standingReject = this.checkLiveStandingGuard(wave.edgeIds);
      if (standingReject) {
        this.rejectedCount++;
        return {
          mode: "live",
          accepted: false,
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: standingReject,
        };
      }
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
      if (!this.opts.getOwnerBalanceWei) {
        throw new Error("live wave signing requires a pinned wallet balance");
      }
      sharedWalletBalance = await this.opts.getOwnerBalanceWei(
        this.wallet.address,
        wave.parentBlockHash,
      );
      const postNonceHeadErr =
        wave.checkQuoteValidity?.() ??
        this.checkHeadFreshness(wave.targetBlock, wave.parentBlockHash, wave.originHeadNumber);
      if (postNonceHeadErr) {
        this.rejectedCount++;
        return {
          mode: "live",
          accepted: false,
          replacementUuid: wave.replacementUuid,
          targetBlock: wave.targetBlock,
          rejectedReason: postNonceHeadErr,
        };
      }
    }

    const submitSingleTarget = async (
      target: BackrunTarget,
    ): Promise<BackrunBundleSubmissionResult> => {
      let signedRawTx = "0x";
      let appliedCoinbaseBidWei = target.coinbaseBidWei;
      let appliedNetProfitWei = target.expectedNetProfitWei;
      let targetSession: BoundedLiveSession | null = this.opts.boundedSession ?? null;

      if (!this.dryRun) {
        try {
          this.opts.boundedSession?.assertActive();
          const signed = await signBackrunTarget(wave, target, {
            provider: this.opts.provider,
            wallet: this.wallet!,
            botvmAddress: this.opts.executorAddress!,
            chainId: this.opts.chainId ?? 1,
            profitMode: resolveProfitMode(this.opts.profitMode),
            nonceOverride: sharedNonce!,
            walletBalanceOverride: sharedWalletBalance!,
          });
          signedRawTx = signed.signedBackrunTx;
          targetSession = signed.liveSession ?? this.opts.boundedSession ?? null;
          appliedCoinbaseBidWei = signed.bidWei;
          appliedNetProfitWei = signed.netWei;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (target.targetBlock > wave.targetBlock && /^bounded-live:target-outside-window$/.test(msg)) {
            this.rejectedCount++;
            this.log(
              "warn",
              `rejected wave=${wave.wave} target=${target.targetBlock}: target_outside_permit_window (${msg})`,
            );
            return {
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

      const stale = wave.checkQuoteValidity?.();
      if (stale) {
        return {
          mode: this.dryRun ? "dry-run" : "live",
          accepted: false,
          replacementUuid: target.replacementUuid,
          targetBlock: target.targetBlock,
          rejectedReason: stale,
        };
      }

      const resolvedOriginHeadNumber =
        wave.originHeadNumber ?? (wave.parentBlockHash ? wave.targetBlock - 1 : undefined);
      return this.submitBackrun({
        victimTxHash: wave.victimTxHash,
        ...(victimTxHashes && victimTxHashes.length > 0 ? { victimTxHashes } : {}),
        signedBackrunRawTx: signedRawTx,
        targetBlock: target.targetBlock,
        replacementUuid: target.replacementUuid,
        ...(wave.parentBlockHash ? { parentBlockHash: wave.parentBlockHash } : {}),
        ...(resolvedOriginHeadNumber !== undefined ? { originHeadNumber: resolvedOriginHeadNumber } : {}),
        victimSource: "servo",
        bucket: "servo",
        ...(wave.prefixTxCount !== undefined ? { prefixTxCount: wave.prefixTxCount } : {}),
        ...(wave.chainedPriorNonce !== undefined
          ? { chainedPriorNonce: wave.chainedPriorNonce }
          : {}),
        expectedGrossProfitWeth: wave.expectedGrossProfitWeth,
        expectedBaseGasCostWei: target.expectedBaseGasCostWei,
        coinbaseBidWei: appliedCoinbaseBidWei,
        expectedNetProfitWei: appliedNetProfitWei,
        gasUsed: target.gasUsed,
        edgeIds: wave.edgeIds,
        amountInWeth: wave.amountInWeth,
        profitToken: wave.profitToken,
        expectedGrossProfitRaw: wave.expectedGrossProfitRaw,
        bribeMode: target.bribeMode,
        wave: wave.wave,
        evalMs: wave.evalMs,
        ...(wave.loweredMode !== undefined ? { loweredMode: wave.loweredMode } : {}),
        ...(wave.loweredSavedGas !== undefined ? { loweredSavedGas: wave.loweredSavedGas } : {}),
        ...(targetSession ? { liveSession: targetSession } : {}),
      });
    };

    const targets = backrunTargets(wave, this.targetBlockSpan, this.minNetProfitWei);
    if (targets.length === 1) return submitSingleTarget(wave);
    const settled = await Promise.allSettled(targets.map((t) => submitSingleTarget(t)));
    for (let i = 1; i < settled.length; i++) {
      const outcome = settled[i]!;
      if (outcome.status === "rejected") {
        this.opts.onLog?.(
          "warn",
          `[searcher/servo-channel] target=${targets[i]!.targetBlock} multi-block follow-up failed (isolated from N+1): ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
        );
      }
    }
    const primary = settled[0]!;
    if (primary.status === "rejected") throw primary.reason;
    return primary.value;
  }

  async submitBackrun(req: BackrunBundleSubmissionRequest): Promise<BackrunBundleSubmissionResult> {
    assertServoEndpointAllowed(this.opts.transport.endpointUrl, {
      allowLocalhostForTests: this.opts.allowLocalhostForTests,
    });

    const rejectReason = this.validateEconomicGate(req);
    if (rejectReason) {
      this.rejectedCount++;
      return {
        mode: this.dryRun ? "dry-run" : "live",
        accepted: false,
        replacementUuid: req.replacementUuid,
        targetBlock: req.targetBlock,
        rejectedReason: rejectReason,
      };
    }

    const orderedVictimHashes = this.resolveOrderedVictimTxHashes(req)!;
    const wireReplacementUuid = encodeServoWireReplacementUuid(req.replacementUuid);

    if (this.dryRun) {
      this.dryRunLoggedCount++;
      this.activeBundles.set(req.replacementUuid, {
        replacementUuid: req.replacementUuid,
        wireReplacementUuid,
        targetBlock: req.targetBlock,
        ...(req.parentBlockHash ? { parentBlockHash: req.parentBlockHash.toLowerCase() } : {}),
        ...(req.originHeadNumber !== undefined ? { originHeadNumber: req.originHeadNumber } : {}),
        coinbaseBidWei: req.coinbaseBidWei,
        wave: req.wave,
      });
      this.appendShadowRecord({
        ts: new Date().toISOString(),
        source: "servo",
        mode: "dry-run",
        victimTxHash: req.victimTxHash,
        victimTxHashes: orderedVictimHashes,
        targetBlock: req.targetBlock,
        replacementUuid: req.replacementUuid,
        wireReplacementUuid,
        wave: req.wave,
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
        `[DRY-RUN] wave=${req.wave} target=${req.targetBlock} victims=${orderedVictimHashes.length} ` +
          `victim=${req.victimTxHash.slice(0, 14)} gross=${ethers.formatEther(req.expectedGrossProfitWeth)} ` +
          `bid=${ethers.formatEther(req.coinbaseBidWei)} net=${ethers.formatEther(req.expectedNetProfitWei)} ETH evalMs=${req.evalMs.toFixed(1)}`,
      );
      return {
        mode: "dry-run",
        accepted: true,
        replacementUuid: req.replacementUuid,
        targetBlock: req.targetBlock,
      };
    }

    if (!/^0x[0-9a-fA-F]{10,}$/.test(req.signedBackrunRawTx)) {
      this.rejectedCount++;
      return {
        mode: "live",
        accepted: false,
        replacementUuid: req.replacementUuid,
        targetBlock: req.targetBlock,
        rejectedReason: "missing_signed_raw_tx",
      };
    }

    const priorRec = this.activeBundles.get(req.replacementUuid);
    const nextRec: ActiveServoBundleRecord = {
      replacementUuid: req.replacementUuid,
      wireReplacementUuid,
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

    let bundleHash: string;
    try {
      bundleHash = await this.opts.transport.sendBundle({
        txs: [...orderedVictimHashes, req.signedBackrunRawTx],
        blockNumber: req.targetBlock,
        replacementUuid: wireReplacementUuid,
      });
    } catch (err) {
      if (this.activeBundles.get(req.replacementUuid) === nextRec) {
        if (priorRec) this.activeBundles.set(req.replacementUuid, priorRec);
        else this.activeBundles.delete(req.replacementUuid);
      }
      throw err;
    }

    const rttMs = performance.now() - t0;
    this.submittedCount++;
    this.appendShadowRecord({
      ts: new Date().toISOString(),
      source: "servo",
      mode: "live",
      bundleHash,
      victimTxHash: req.victimTxHash,
      victimTxHashes: orderedVictimHashes,
      targetBlock: req.targetBlock,
      replacementUuid: req.replacementUuid,
      wireReplacementUuid,
      wave: req.wave,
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
      "info",
      `[LIVE] submitted wave=${req.wave} target=${req.targetBlock} victims=${orderedVictimHashes.length} ` +
        `bundle=${bundleHash} profitTok=${(req.profitToken ?? "WETH").slice(0, 10)} ` +
        `mode=${req.bribeMode ?? "coinbase-transfer"} bid=${ethers.formatEther(req.coinbaseBidWei)} ` +
        `net=${ethers.formatEther(req.expectedNetProfitWei)} ETH rtt=${rttMs.toFixed(1)}ms`,
    );
    return {
      mode: "live",
      accepted: true,
      bundleHash,
      replacementUuid: req.replacementUuid,
      targetBlock: req.targetBlock,
      rpcRttMs: rttMs,
    };
  }

  /**
   * SERVO 2.0 does not support cancelling bids (`Can I cancel a bid? No.`).
   * Evicts local tracking only and returns `false` in live mode (no unsupported RPC sent).
   */
  async cancelBackrun(replacementUuid: string): Promise<boolean> {
    assertServoEndpointAllowed(this.opts.transport.endpointUrl, {
      allowLocalhostForTests: this.opts.allowLocalhostForTests,
    });
    const existed = this.activeBundles.delete(replacementUuid);
    if (existed) this.expiredEvictedCount++;
    return this.dryRun && existed;
  }

  /** Evicts expired or reorg-invalidated local bundle records on canonical head transitions. */
  evictExpiredBundles(newHeadBlock: number, canonicalHeadHash?: string): number {
    let count = 0;
    for (const [uuid, rec] of [...this.activeBundles.entries()]) {
      if (isServoBundleStaleForHead(rec, newHeadBlock, canonicalHeadHash)) {
        this.activeBundles.delete(uuid);
        this.expiredEvictedCount++;
        count++;
      }
    }
    return count;
  }
}
