import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ethers } from "ethers";
import { captureBoundedLiveSession, type BoundedLiveSession } from "../../shared/bounded-live-session.js";
import { resolveProfitMode, type ProfitMode } from "../../shared/profit-mode.js";
import {
  assertMevBlockerEndpointAllowed,
  DEFAULT_MEV_BLOCKER_WS_URL,
  type MevBlockerSendBundleParams,
} from "../orderflow/mev-blocker-source.js";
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

export const MEV_BLOCKER_HTTP_CANCEL_URL = "https://rpc.mevblocker.io";

export interface MevBlockerBundleTransport {
  readonly endpointUrl: string;
  readonly isConnected?: () => boolean;
  sendBundleOverWs(params: MevBlockerSendBundleParams): Promise<string>;
  cancelBundleOverWs(replacementUuid: string): Promise<boolean>;
}

export interface MevBlockerExecutorOptions {
  readonly transport: MevBlockerBundleTransport;
  readonly dryRun?: boolean;
  readonly allowLiveSubmission?: boolean;
  readonly allowLocalhostForTests?: boolean;
  readonly minNetProfitWei?: bigint;
  readonly shadowLogPath?: string;
  readonly signerPrivateKey?: string;
  readonly executorAddress?: string;
  readonly chainId?: number;
  /** Number of consecutive target blocks to cover per wave: `1` (targetBlock only),
   *  `2` (targetBlock..targetBlock+1), or `3` (targetBlock..targetBlock+2 in parallel with
   *  the same nonce and compounded +12.5%/block baseFee headroom). Defaults to `1`. */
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

interface ActiveBundleRecord {
  readonly replacementUuid: string;
  readonly targetBlock: number;
  readonly parentBlockHash?: string;
  readonly originHeadNumber?: number;
  readonly coinbaseBidWei: bigint;
  readonly wave: 1 | 2;
}

function isMevBlockerBundleStaleForHead(
  rec: ActiveBundleRecord,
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
 * Exclusive MEV Blocker backrun bundle executor.
 *
 * Hard safety invariants:
 *   1. Physical host allowlist (`searchers.mevblocker.io` / `rpc.mevblocker.io`)
 *      enforced on EVERY submit and cancel call — refuses any external builder.
 *   2. Explicit `blockNumber` required on every `eth_sendBundle`.
 *   3. Strict EV net-profit gate (`gross - baseGas - coinbaseBid >= minNetProfitWei`).
 *   4. Default `dryRun = true` (writes structured shadow JSONL, never signs/broadcasts
 *      unless both `dryRun === false` AND `allowLiveSubmission === true`).
 *   5. Supports Wave 2 atomic upgrade via `replacementUuid` and automatic cancellation
 *      when a new block invalidates prior target-block bundles.
 */
export class MevBlockerExecutor implements BackrunBundleExecutor {
  readonly name = "mev-blocker-executor";
  readonly dryRun: boolean;
  readonly targetBlockSpan: BackrunTargetBlockSpan;
  private readonly minNetProfitWei: bigint;
  private readonly creditMarkerPath: string;
  private readonly wallet?: ethers.Wallet;
  private readonly activeBundles = new Map<string, ActiveBundleRecord>();
  private readonly pendingDeliveries = new Set<Promise<void>>();

  public wsSentCount = 0;
  public submittedCount = 0;
  public ackFailedCount = 0;
  public dryRunLoggedCount = 0;
  public rejectedCount = 0;
  public cancelledCount = 0;
  public expiredEvictedCount = 0;
  public cancelRequestedCount = 0;
  public cancelConfirmedCount = 0;

  get pendingDeliveryCount(): number {
    return this.pendingDeliveries.size;
  }

  async flushDeliveries(): Promise<void> {
    while (this.pendingDeliveries.size > 0) {
      await Promise.allSettled([...this.pendingDeliveries]);
    }
  }

  constructor(private readonly opts: MevBlockerExecutorOptions) {
    assertMevBlockerEndpointAllowed(opts.transport.endpointUrl || DEFAULT_MEV_BLOCKER_WS_URL, {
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
          "MevBlockerExecutor live submission requires explicit allowLiveSubmission=true alongside dryRun=false",
        );
      }
      if (!opts.signerPrivateKey?.trim()) {
        throw new Error("MevBlockerExecutor live mode requires signerPrivateKey (OWNER_PRIVATE_KEY)");
      }
      if (!opts.executorAddress || !/^0x[0-9a-fA-F]{40}$/.test(opts.executorAddress)) {
        throw new Error("MevBlockerExecutor live mode requires valid executorAddress");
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
    const line = `[searcher/backrun-channel] ${clean}`;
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

  private validateEconomicGate(req: BackrunBundleSubmissionRequest): string | null {
    if (!/^0x[0-9a-fA-F]{64}$/.test(req.victimTxHash)) {
      return "invalid_victim_tx_hash";
    }
    const headErr = this.checkHeadFreshness(
      req.targetBlock,
      req.parentBlockHash,
      req.originHeadNumber,
    );
    if (headErr) {
      return headErr;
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

  /**
   * Convenience helper to sign (in live mode via shared `buildSignedBackrunTx` + `computeSubmissionFees`
   * + `buildOptimalWethSweepCalldata`) or dry-run submit directly from an evaluated wave.
   *
   * When `targetBlockSpan` is `2` or `3`, submits `targetBlock..targetBlock+span-1` in parallel
   * using the EXACT SAME `nonce` (preventing double execution on-chain), adjusting each subsequent
   * block for worst-case EIP-1559 +12.5%/block baseFee growth so delayed-inclusion victims still land safely.
   */
  async submitEvaluatedWave(wave: BackrunEvaluatedWave): Promise<BackrunBundleSubmissionResult> {
    return this.dispatchEvaluatedWaveInternal(wave, true);
  }

  /**
   * Signs and writes `eth_sendBundle` to the local MEV Blocker WebSocket synchronously
   * (releasing the evaluation concurrency slot immediately with `dispatchStatus="ws_sent"`
   * and `accepted=false`), while tracking each target block's remote ACK independently in
   * the background. Remote confirmation is the sole authority for `submittedCount` / `submitted`.
   */
  async enqueueEvaluatedWave(wave: BackrunEvaluatedWave): Promise<BackrunBundleSubmissionResult> {
    return this.dispatchEvaluatedWaveInternal(wave, false);
  }

  private async dispatchEvaluatedWaveInternal(
    wave: BackrunEvaluatedWave,
    waitForAck: boolean,
  ): Promise<BackrunBundleSubmissionResult> {
    if (wave.victimSource === "public-atomic") throw new Error("atomic wave cannot carry a victim");
    if (wave.victimSource !== undefined && wave.victimSource !== "mev-blocker") {
      throw new Error(`MEV Blocker channel isolation violation: refused wave source=${wave.victimSource}`);
    }
    const preSignHeadErr = wave.checkQuoteValidity?.() ?? this.checkHeadFreshness(
      wave.targetBlock,
      wave.parentBlockHash,
      wave.originHeadNumber,
    );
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
      if (!this.opts.getOwnerBalanceWei) throw new Error("live wave signing requires a pinned wallet balance");
      sharedWalletBalance = await this.opts.getOwnerBalanceWei(this.wallet.address, wave.parentBlockHash);
      const postNonceHeadErr = wave.checkQuoteValidity?.() ?? this.checkHeadFreshness(
        wave.targetBlock,
        wave.parentBlockHash,
        wave.originHeadNumber,
      );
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

    const submitSingleTarget = async (target: BackrunTarget): Promise<BackrunBundleSubmissionResult> => {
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
      if (stale) return {
        mode: this.dryRun ? "dry-run" : "live", accepted: false, replacementUuid: target.replacementUuid,
        targetBlock: target.targetBlock, rejectedReason: stale,
      };
      const resolvedOriginHeadNumber =
        wave.originHeadNumber ?? (wave.parentBlockHash ? wave.targetBlock - 1 : undefined);
      return this.dispatchBackrunInternal(
        {
          victimTxHash: wave.victimTxHash,
          signedBackrunRawTx: signedRawTx,
          targetBlock: target.targetBlock,
          replacementUuid: target.replacementUuid,
          ...(wave.parentBlockHash ? { parentBlockHash: wave.parentBlockHash } : {}),
          ...(resolvedOriginHeadNumber !== undefined ? { originHeadNumber: resolvedOriginHeadNumber } : {}),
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
          ...(targetSession ? { liveSession: targetSession } : {}),
        },
        waitForAck,
      );
    };

    const targets = backrunTargets(wave, this.targetBlockSpan, this.minNetProfitWei);
    if (targets.length === 1) return submitSingleTarget(wave);
    const results = await Promise.all(targets.map((t) => submitSingleTarget(t)));
    return results[0]!;
  }

  async submitBackrun(req: BackrunBundleSubmissionRequest): Promise<BackrunBundleSubmissionResult> {
    return this.dispatchBackrunInternal(req, true);
  }

  async enqueueBackrun(req: BackrunBundleSubmissionRequest): Promise<BackrunBundleSubmissionResult> {
    return this.dispatchBackrunInternal(req, false);
  }

  private async dispatchBackrunInternal(
    req: BackrunBundleSubmissionRequest,
    waitForAck: boolean,
  ): Promise<BackrunBundleSubmissionResult> {
    // Always verify physical endpoint isolation before every submission.
    assertMevBlockerEndpointAllowed(this.opts.transport.endpointUrl, {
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
      this.appendShadowRecord({
        ts: new Date().toISOString(),
        mode: "dry-run",
        victimTxHash: req.victimTxHash,
        targetBlock: req.targetBlock,
        replacementUuid: req.replacementUuid,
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
        `[DRY-RUN] wave=${req.wave} target=${req.targetBlock} victim=${req.victimTxHash.slice(0, 14)} ` +
          `gross=${ethers.formatEther(req.expectedGrossProfitWeth)} bid=${ethers.formatEther(req.coinbaseBidWei)} ` +
          `net=${ethers.formatEther(req.expectedNetProfitWei)} ETH evalMs=${req.evalMs.toFixed(1)}`,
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
    const nextRec: ActiveBundleRecord = {
      replacementUuid: req.replacementUuid,
      targetBlock: req.targetBlock,
      ...(req.parentBlockHash ? { parentBlockHash: req.parentBlockHash.toLowerCase() } : {}),
      ...(req.originHeadNumber !== undefined ? { originHeadNumber: req.originHeadNumber } : {}),
      coinbaseBidWei: req.coinbaseBidWei,
      wave: req.wave,
    };
    // Optimistically record higher bid before awaiting network ACK so parallel Wave 1 + Wave 2
    // dispatches preserve strict monotonicity; roll back only if this exact record fails.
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

    const baseShadowFields = {
      victimTxHash: req.victimTxHash,
      targetBlock: req.targetBlock,
      replacementUuid: req.replacementUuid,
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
    };

    const rollbackActiveRecord = (): void => {
      if (this.activeBundles.get(req.replacementUuid) === nextRec) {
        if (priorRec) this.activeBundles.set(req.replacementUuid, priorRec);
        else this.activeBundles.delete(req.replacementUuid);
      }
    };

    if (!waitForAck) {
      if (typeof this.opts.transport.isConnected === "function" && !this.opts.transport.isConnected()) {
        rollbackActiveRecord();
        this.ackFailedCount++;
        this.appendShadowRecord({
          ts: new Date().toISOString(),
          mode: "live",
          status: "ws_disconnected",
          accepted: false,
          submitted: false,
          rejectedReason: "ws_disconnected",
          ...baseShadowFields,
        });
        this.log(
          "warn",
          `[LIVE] ws_disconnected wave=${req.wave} target=${req.targetBlock} victim=${req.victimTxHash.slice(0, 14)}`,
        );
        return {
          mode: "live",
          accepted: false,
          dispatchStatus: "rejected",
          replacementUuid: req.replacementUuid,
          targetBlock: req.targetBlock,
          rejectedReason: "ws_disconnected",
        };
      }

      let ackPromise: Promise<string>;
      try {
        ackPromise = this.opts.transport.sendBundleOverWs({
          txs: [req.victimTxHash, req.signedBackrunRawTx],
          blockNumber: req.targetBlock,
          replacementUuid: req.replacementUuid,
        });
      } catch (err) {
        rollbackActiveRecord();
        throw err;
      }

      this.wsSentCount++;
      this.appendShadowRecord({
        ts: new Date().toISOString(),
        mode: "live",
        status: "ws_sent",
        ...baseShadowFields,
      });
      this.log(
        "info",
        `[LIVE] ws_sent wave=${req.wave} target=${req.targetBlock} victim=${req.victimTxHash.slice(0, 14)} ` +
          `bid=${ethers.formatEther(req.coinbaseBidWei)} net=${ethers.formatEther(req.expectedNetProfitWei)} ETH`,
      );

      const tracked = ackPromise
        .then((bundleHash) => {
          const rttMs = performance.now() - t0;
          this.submittedCount++;
          this.appendShadowRecord({
            ts: new Date().toISOString(),
            mode: "live",
            status: "submitted",
            submitted: true,
            bundleHash,
            ...baseShadowFields,
            rpcRttMs: Math.round(rttMs * 100) / 100,
          });
          this.log(
            "info",
            `[LIVE] submitted wave=${req.wave} target=${req.targetBlock} bundle=${bundleHash} ` +
              `profitTok=${(req.profitToken ?? "WETH").slice(0, 10)} mode=${req.bribeMode ?? "coinbase-transfer"} ` +
              `bid=${ethers.formatEther(req.coinbaseBidWei)} net=${ethers.formatEther(req.expectedNetProfitWei)} ETH rtt=${rttMs.toFixed(1)}ms`,
          );
        })
        .catch((err) => {
          const rttMs = performance.now() - t0;
          this.ackFailedCount++;
          const msg = err instanceof Error ? err.message : String(err);
          const status = /timeout/i.test(msg)
            ? "ack_timeout"
            : /not connected|WS closed/i.test(msg)
              ? "ws_disconnected"
              : "rpc_rejected";
          if (status !== "ack_timeout") {
            rollbackActiveRecord();
          }
          this.appendShadowRecord({
            ts: new Date().toISOString(),
            mode: "live",
            status,
            ...(status === "rpc_rejected" || status === "ws_disconnected"
              ? { accepted: false, submitted: false }
              : {}),
            rejectedReason: status,
            ...baseShadowFields,
            rpcRttMs: Math.round(rttMs * 100) / 100,
          });
          this.log(
            "warn",
            `[LIVE] ack_failed wave=${req.wave} target=${req.targetBlock} victim=${req.victimTxHash.slice(0, 14)} ` +
              `status=${status} rtt=${rttMs.toFixed(1)}ms (${msg})`,
          );
        })
        .finally(() => {
          this.pendingDeliveries.delete(tracked);
        });
      this.pendingDeliveries.add(tracked);

      return {
        mode: "live",
        accepted: false,
        dispatchStatus: "ws_sent",
        replacementUuid: req.replacementUuid,
        targetBlock: req.targetBlock,
      };
    }

    let bundleHash: string;
    try {
      bundleHash = await this.opts.transport.sendBundleOverWs({
        txs: [req.victimTxHash, req.signedBackrunRawTx],
        blockNumber: req.targetBlock,
        replacementUuid: req.replacementUuid,
      });
    } catch (err) {
      rollbackActiveRecord();
      throw err;
    }
    const rttMs = performance.now() - t0;
    this.submittedCount++;
    this.appendShadowRecord({
      ts: new Date().toISOString(),
      mode: "live",
      status: "submitted",
      submitted: true,
      bundleHash,
      ...baseShadowFields,
      rpcRttMs: Math.round(rttMs * 100) / 100,
    });
    this.log(
      "info",
      `[LIVE] submitted wave=${req.wave} target=${req.targetBlock} bundle=${bundleHash} ` +
        `profitTok=${(req.profitToken ?? "WETH").slice(0, 10)} mode=${req.bribeMode ?? "coinbase-transfer"} ` +
        `bid=${ethers.formatEther(req.coinbaseBidWei)} net=${ethers.formatEther(req.expectedNetProfitWei)} ETH rtt=${rttMs.toFixed(1)}ms`,
    );
    return {
      mode: "live",
      accepted: true,
      dispatchStatus: "submitted",
      bundleHash,
      replacementUuid: req.replacementUuid,
      targetBlock: req.targetBlock,
      rpcRttMs: rttMs,
    };
  }

  async cancelBackrun(replacementUuid: string): Promise<boolean> {
    assertMevBlockerEndpointAllowed(this.opts.transport.endpointUrl, {
      allowLocalhostForTests: this.opts.allowLocalhostForTests,
    });
    this.activeBundles.delete(replacementUuid);
    if (this.dryRun) {
      this.cancelledCount++;
      return true;
    }
    this.cancelRequestedCount++;
    const ok = await this.opts.transport.cancelBundleOverWs(replacementUuid);
    if (ok) {
      this.cancelConfirmedCount++;
      this.cancelledCount++;
    }
    return ok;
  }

  /**
   * Cancels any active bundles whose targetBlock is <= newHeadBlock OR whose parentBlockHash
   * was invalidated by a same-height reorg at `newHeadBlock`.
   */
  async cancelExpiredBundles(newHeadBlock: number, canonicalHeadHash?: string): Promise<number> {
    let count = 0;
    for (const [uuid, rec] of [...this.activeBundles.entries()]) {
      if (isMevBlockerBundleStaleForHead(rec, newHeadBlock, canonicalHeadHash)) {
        this.expiredEvictedCount++;
        await this.cancelBackrun(uuid).catch(() => {});
        count++;
      }
    }
    return count;
  }
}
