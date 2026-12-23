import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import {
  RUST_ENUMERATOR_BINARY,
  verifyRustEnumerationArtifact,
} from "../detector/blockscan-rust-artifact.js";
import {
  decodeMdbxDirtyEdgeRespBin,
  decodeMdbxR2RespBin,
  decodeMdbxR3aRespBin,
  encodeMdbxDirtyEdgeReqBin,
  encodeMdbxR2ReqBin,
  encodeMdbxR3aReqBin,
  EncodedMdbxOverridesCache,
  HexBytesLruCache,
  type MdbxR3aPrunedStage,
  type MdbxR3aTwoStageConfig,
  type MdbxWireR3aCycleInput,
  type MdbxWireR3aCycleOutcome,
  type MdbxWireR3aTrialOutcome,
} from "./hot-wire-codec.js";

export type {
  MdbxR3aPrunedStage,
  MdbxR3aTwoStageConfig,
  MdbxWireR3aCycleInput,
  MdbxWireR3aCycleOutcome,
  MdbxWireR3aTrialOutcome,
};

const DEFAULT_RETH_MDBX_PATH = "/mnt/reth/mainnet/db";
const DEFAULT_MAX_TIP_DELTA_GAP = 2;

export type HotEngineMode = "legacy" | "phase1-bin" | "mdbx";

export function parseHotEngineMode(
  env: NodeJS.ProcessEnv = process.env,
): HotEngineMode {
  const raw = (env.SEARCHER_HOT_ENGINE_MODE ?? "").trim().toLowerCase();
  if (raw === "" || raw === "phase1-bin" || raw === "binary") return "phase1-bin";
  if (raw === "mdbx" || raw === "phase2-mdbx" || raw === "phase2") return "mdbx";
  if (raw === "legacy") return "legacy";
  throw new Error(
    `invalid SEARCHER_HOT_ENGINE_MODE=${JSON.stringify(env.SEARCHER_HOT_ENGINE_MODE)} (expected legacy, phase1-bin, or mdbx)`,
  );
}

export function isMdbxStateDbEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const flag = (env.SEARCHER_MDBX_STATE_DB ?? "").trim().toLowerCase();
  if (flag === "0" || flag === "off" || flag === "false") return false;
  const rawMode = (env.SEARCHER_HOT_ENGINE_MODE ?? "").trim().toLowerCase();
  // Explicit mode rollback (`legacy` or `phase1-bin`) MUST override any leftover path/flag in SEARCHER_MDBX_STATE_DB.
  if (rawMode === "legacy" || rawMode === "phase1-bin" || rawMode === "binary") return false;
  if (rawMode === "mdbx" || rawMode === "phase2-mdbx" || rawMode === "phase2") return true;
  if (flag === "1" || flag === "on" || flag === "true" || flag === "auto") return true;
  if (flag.startsWith("/")) return true;
  return false;
}

export function resolveMdbxPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicitFlag = (env.SEARCHER_MDBX_STATE_DB ?? "").trim();
  if (explicitFlag.startsWith("/")) return explicitFlag;
  const explicitPath = (env.SEARCHER_MDBX_PATH ?? "").trim();
  if (explicitPath.length > 0) return explicitPath;
  return DEFAULT_RETH_MDBX_PATH;
}

export function isMdbxBinWireEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (env.SEARCHER_MDBX_BIN_WIRE ?? "").trim() !== "0";
}

export interface NativeMdbxRevmEngine {
  tipStatus(): string;
  checkBlockHash(blockHashHex: string): number | null;
  verifyTip(parentHashHex: string): string;
  registerCodeBundle(bundleId: string, codeHex: string): boolean;
  setBlockHead(payloadJson: string): boolean;
  applyVerifiedTipDelta(payloadJson: string): string;
  seedBlockState(payloadJson: string): boolean;
  readMdbxAccountRaw(addressHex: string): string;
  readMdbxStorageRaw(addressHex: string, slotHex: string): string;
  readMdbxBytecodeRaw(codeHashHex: string): string | null;
  simulateVictimR1(payloadJson: string): string;
  simulateVictimR1Async(payloadJson: string): Promise<string>;
  executeR2Probes(payloadJson: string): string;
  executeR2ProbesAsync(payloadJson: string): Promise<string>;
  executeR2ProbesBin?(payload: Buffer): Buffer;
  executeR2ProbesBinAsync?(payload: Buffer): Promise<Buffer>;
  executeR3ASizing?(payloadJson: string): string;
  executeR3aSizing?(payloadJson: string): string;
  executeR3ASizingAsync?(payloadJson: string): Promise<string>;
  executeR3aSizingAsync?(payloadJson: string): Promise<string>;
  executeR3aSizingBin?(payload: Buffer): Buffer;
  executeR3aSizingBinAsync?(payload: Buffer): Promise<Buffer>;
  executeR3ASizingBin?(payload: Buffer): Buffer;
  executeR3ASizingBinAsync?(payload: Buffer): Promise<Buffer>;
  priceDirtyEdgesParallel(payloadJson: string): string;
  priceDirtyEdgesParallelAsync(payloadJson: string): Promise<string>;
  priceDirtyEdgesParallelBin?(payload: Buffer): Buffer;
  priceDirtyEdgesParallelBinAsync?(payload: Buffer): Promise<Buffer>;
  stressReadRandomMdbx(targetsJson: string, threads: number, durationMs: number): string;
  stats(): string;
}

export type NativeMdbxRevmEngineCtor = new (
  mdbxPath?: string | null,
  optionsJson?: string | null,
) => NativeMdbxRevmEngine;

interface NativeAddonExports {
  readonly MdbxRevmEngine?: NativeMdbxRevmEngineCtor;
}

export interface MdbxTipStatus {
  readonly hasMdbx: boolean;
  readonly layout?: "v2-hashed" | "v1-plain";
  readonly backendKind?: "libmdbx-ro" | "mmap-ro-nolock";
  readonly metaTxnid?: number;
  readonly persistedBlock?: number;
  readonly finalizedBlock?: number | null;
  readonly stateMaskingActive?: boolean;
  readonly unmaskedBlock?: number;
  readonly tipBlockHash?: string | null;
}

export interface MdbxTargetBlockEnv {
  readonly number: number;
  readonly timestamp: number;
  readonly gasLimit: number;
  readonly baseFeePerGas: number;
  readonly feeRecipient: string;
  readonly prevrandao?: string;
  readonly excessBlobGas?: number;
  readonly blobBaseFee?: string;
}

export interface MdbxAccountOverride {
  readonly address: string;
  readonly balance?: string;
  readonly nonce?: number;
  readonly code?: string;
  readonly codeBundleId?: string;
  readonly stateClear?: boolean;
  readonly stateDiff?: ReadonlyArray<readonly [string, string]>;
}

export interface MdbxSimCallInput {
  readonly from: string;
  readonly to?: string | null;
  readonly data: string;
  readonly value?: string;
  readonly gas?: string;
  readonly gasLimit?: number;
  readonly gasPrice?: string;
  readonly maxFeePerGas?: string;
  readonly maxPriorityFeePerGas?: string;
  readonly nonce?: string;
  readonly type?: string;
  readonly accessList?: ReadonlyArray<{ readonly address: string; readonly storageKeys: readonly string[] }>;
  readonly authorizationList?: ReadonlyArray<Record<string, unknown>>;
  readonly blobVersionedHashes?: readonly string[];
  readonly maxFeePerBlobGas?: string;
}

export interface MdbxR1CallOutcome {
  readonly status: "0x1" | "0x0";
  readonly gasUsed: string;
  readonly returnData: string;
  readonly logs: ReadonlyArray<{
    readonly address: string;
    readonly topics: readonly string[];
    readonly data: string;
  }>;
  readonly error?: string;
}

export interface MdbxR1StateDiffEntry {
  readonly address: string;
  readonly balance?: string;
  readonly nonce?: number;
  readonly code?: string;
  readonly stateClear?: boolean;
  readonly stateDiff?: ReadonlyArray<readonly [string, string]>;
}

export type MdbxR1Result =
  | {
      readonly kind: "executed";
      readonly verifiedMode: string;
      readonly onChainNonce?: string;
      readonly calls: readonly MdbxR1CallOutcome[];
      readonly stateDiff: readonly MdbxR1StateDiffEntry[];
      readonly touchedAddresses: readonly string[];
      readonly l2MdbxReads: number;
      readonly execUs: number;
    }
  | {
      readonly kind: "fallback";
      readonly reason: string;
      readonly staleTip?: boolean;
      readonly stateMaskingActive?: boolean;
    };

export interface MdbxR2EnvelopeInput {
  readonly id: string;
  readonly stateOverrides?: readonly MdbxAccountOverride[];
  readonly calls: ReadonlyArray<{
    readonly from: string;
    readonly to: string;
    readonly data: string;
    readonly value?: string;
    readonly gasLimit?: number;
    readonly gasPrice?: number;
  }>;
}

export interface MdbxR2EnvelopeOutcome {
  readonly id: string;
  readonly ok: boolean;
  readonly timedOut?: boolean;
  readonly evmError?: string;
  readonly calls: ReadonlyArray<{
    readonly status: string;
    readonly gasUsed: string;
    readonly preRefundInnerGasUsed?: string;
    readonly returnData: string;
    readonly error?: string;
  }>;
}

export type MdbxR2Result =
  | {
      readonly kind: "executed";
      readonly outcomes: readonly MdbxR2EnvelopeOutcome[];
      readonly l2MdbxReads: number;
      readonly execMs: number;
    }
  | {
      readonly kind: "fallback";
      readonly reason: string;
      readonly staleTip?: boolean;
      readonly stateMaskingActive?: boolean;
    };

export type MdbxR3aTrialOutcome = MdbxWireR3aTrialOutcome;

export type MdbxR3aCycleOutcome = MdbxWireR3aCycleOutcome;

export type MdbxR3aResult =
  | {
      readonly kind: "executed";
      readonly cycles: readonly MdbxR3aCycleOutcome[];
      readonly l2MdbxReads: number;
      readonly execMs: number;
    }
  | {
      readonly kind: "fallback";
      readonly reason: string;
      readonly staleTip?: boolean;
      readonly stateMaskingActive?: boolean;
    };

export interface MdbxDirtyEdgeProbeInput {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly data: string;
  readonly value?: string;
  readonly gasLimit?: number;
  readonly gasPrice?: number;
  readonly recorder?: string;
  readonly recorderCodeBundleId?: string;
  readonly extraOverrides?: readonly MdbxAccountOverride[];
}

export interface MdbxDirtyEdgeProbeOutcome {
  readonly id: string;
  readonly ok: boolean;
  readonly status: "0x1" | "0x0";
  readonly gasUsed: string;
  readonly returnData: string;
  readonly error?: string;
  readonly witnessedSlots?: readonly (readonly [string, string])[];
  readonly unwitnessedAccountRead?: boolean;
}

export type MdbxDirtyEdgeBatchResult =
  | {
      readonly kind: "executed";
      readonly threadsUsed: number;
      readonly results: readonly MdbxDirtyEdgeProbeOutcome[];
      readonly l2MdbxReads: number;
      readonly execMs: number;
    }
  | {
      readonly kind: "fallback";
      readonly reason: string;
      readonly staleTip?: boolean;
      readonly stateMaskingActive?: boolean;
    };

export interface RustRevmStateBridgeOptions {
  readonly mdbxPath?: string | null;
  readonly openMode?: "auto" | "mmap" | "libmdbx";
  readonly maxThreads?: number;
  readonly l1MaxAccounts?: number;
  readonly l1MaxSlots?: number;
  readonly l1MaxBytecodeBytes?: number;
  readonly maxTipDeltaGap?: number;
  readonly engineCtor?: NativeMdbxRevmEngineCtor;
}

export interface RustRevmStateBridgeMetrics {
  readonly available: boolean;
  readonly openError: string | null;
  readonly r1Hits: number;
  readonly r1Fallbacks: number;
  readonly r2Hits: number;
  readonly r2Fallbacks: number;
  readonly r3aHits: number;
  readonly r3aFallbacks: number;
  readonly blockPricingHits: number;
  readonly blockPricingFallbacks: number;
  readonly binWireHits: number;
  readonly jsonWireHits: number;
  readonly hexCacheHits: number;
  readonly hexCacheMisses: number;
  readonly overridesListCacheHits: number;
  readonly overridesSingleCacheHits: number;
  readonly lastFallbackReason: string | null;
}

let cachedNativeCtor: NativeMdbxRevmEngineCtor | null | undefined;

export function loadNativeMdbxRevmEngineCtor(): NativeMdbxRevmEngineCtor | null {
  if (cachedNativeCtor !== undefined) return cachedNativeCtor;
  try {
    verifyRustEnumerationArtifact();
    const req = createRequire(import.meta.url);
    const addon = req(RUST_ENUMERATOR_BINARY) as NativeAddonExports;
    cachedNativeCtor = typeof addon.MdbxRevmEngine === "function" ? addon.MdbxRevmEngine : null;
  } catch {
    cachedNativeCtor = null;
  }
  return cachedNativeCtor;
}

function bundleHashId(codeHex: string): string {
  const norm = codeHex.trim().toLowerCase();
  return `b_${createHash("sha256").update(norm).digest("hex").slice(0, 24)}`;
}

/**
 * Clean TypeScript bridge to the Phase 2 Rust `MdbxRevmEngine` (`state_db.rs` + `revm_core.rs`).
 *
 * Fail-closed guarantee: ANY MDBX open error, active Reth state masking, stale tip hash
 * mismatch, or execution error returns `{ kind: "fallback", reason }` so callers fall back
 * seamlessly to local Reth HTTP/IPC without ever computing on stale state.
 */
export class RustRevmStateBridge {
  private readonly engine: NativeMdbxRevmEngine | null;
  private readonly openError: string | null;
  private readonly registeredBundles = new Map<string, string>();
  private readonly hexBytesCache = new HexBytesLruCache();
  private readonly overridesCache = new EncodedMdbxOverridesCache();
  private readonly maxTipDeltaGap: number;
  private lastHeadNumber = 0;
  private lastHeadHash = "";
  private r1Hits = 0;
  private r1Fallbacks = 0;
  private r2Hits = 0;
  private r2Fallbacks = 0;
  private r3aHits = 0;
  private r3aFallbacks = 0;
  private blockPricingHits = 0;
  private blockPricingFallbacks = 0;
  private binWireHits = 0;
  private jsonWireHits = 0;
  private lastFallbackReason: string | null = null;

  constructor(options: RustRevmStateBridgeOptions = {}) {
    this.maxTipDeltaGap = Math.max(0, options.maxTipDeltaGap ?? DEFAULT_MAX_TIP_DELTA_GAP);
    const ctor = options.engineCtor ?? loadNativeMdbxRevmEngineCtor();
    if (!ctor) {
      this.engine = null;
      this.openError = "MdbxRevmEngine unavailable on blockscan_enumerator.node";
      return;
    }
    const mdbxPath =
      options.mdbxPath === null ? null : (options.mdbxPath ?? resolveMdbxPath());
    if (mdbxPath !== null && !existsSync(mdbxPath)) {
      this.engine = null;
      this.openError = `mdbx path does not exist: ${mdbxPath}`;
      return;
    }
    try {
      const optsJson = JSON.stringify({
        openMode: options.openMode ?? "auto",
        maxThreads: options.maxThreads ?? 8,
        ...(options.l1MaxAccounts !== undefined ? { l1MaxAccounts: options.l1MaxAccounts } : {}),
        ...(options.l1MaxSlots !== undefined ? { l1MaxSlots: options.l1MaxSlots } : {}),
        ...(options.l1MaxBytecodeBytes !== undefined
          ? { l1MaxBytecodeBytes: options.l1MaxBytecodeBytes }
          : {}),
      });
      this.engine = new ctor(mdbxPath, optsJson);
      this.openError = null;
    } catch (err) {
      this.engine = null;
      this.openError = err instanceof Error ? err.message : String(err);
    }
  }

  get available(): boolean {
    return this.engine !== null;
  }

  get nativeEngine(): NativeMdbxRevmEngine | null {
    return this.engine;
  }

  getMetrics(): RustRevmStateBridgeMetrics {
    const hexStats = this.hexBytesCache.stats();
    const ovStats = this.overridesCache.stats();
    return {
      available: this.available,
      openError: this.openError,
      r1Hits: this.r1Hits,
      r1Fallbacks: this.r1Fallbacks,
      r2Hits: this.r2Hits,
      r2Fallbacks: this.r2Fallbacks,
      r3aHits: this.r3aHits,
      r3aFallbacks: this.r3aFallbacks,
      blockPricingHits: this.blockPricingHits,
      blockPricingFallbacks: this.blockPricingFallbacks,
      binWireHits: this.binWireHits,
      jsonWireHits: this.jsonWireHits,
      hexCacheHits: hexStats.hits,
      hexCacheMisses: hexStats.misses,
      overridesListCacheHits: ovStats.listHits,
      overridesSingleCacheHits: ovStats.overrideHits,
      lastFallbackReason: this.lastFallbackReason,
    };
  }

  private canUseBinMethod<K extends keyof NativeMdbxRevmEngine>(
    binMethod: K,
    legacyMethods: readonly (keyof NativeMdbxRevmEngine)[],
  ): boolean {
    if (!this.engine || !isMdbxBinWireEnabled()) return false;
    if (typeof this.engine[binMethod] !== "function") return false;
    const binOwn = Object.prototype.hasOwnProperty.call(this.engine, binMethod);
    if (!binOwn) {
      for (const legacy of legacyMethods) {
        if (Object.prototype.hasOwnProperty.call(this.engine, legacy)) {
          return false;
        }
      }
    }
    return true;
  }

  tipStatus(): MdbxTipStatus | null {
    if (!this.engine) return null;
    try {
      return JSON.parse(this.engine.tipStatus()) as MdbxTipStatus;
    } catch {
      return null;
    }
  }

  verifyTip(parentHash: string): {
    readonly ok: boolean;
    readonly mode?: string;
    readonly staleTip?: boolean;
    readonly stateMaskingActive?: boolean;
    readonly reason?: string;
  } {
    if (!this.engine) {
      return { ok: false, reason: this.openError ?? "bridge-unavailable" };
    }
    try {
      return JSON.parse(this.engine.verifyTip(parentHash.toLowerCase()));
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  setBlockHead(
    parentNumber: number,
    parentHash: string,
    recentBlockHashes: ReadonlyArray<readonly [number, string]> = [],
  ): boolean {
    if (!this.engine) return false;
    // Never let a lagging request from an older block roll L1 head backwards.
    if (this.lastHeadNumber > 0 && parentNumber < this.lastHeadNumber) return false;
    const norm = parentHash.toLowerCase();
    if (parentNumber === this.lastHeadNumber && norm === this.lastHeadHash && recentBlockHashes.length === 0) {
      return true;
    }
    try {
      const ok = this.engine.setBlockHead(
        JSON.stringify({
          parentNumber,
          parentHash: norm,
          recentBlockHashes,
        }),
      );
      if (ok) {
        this.lastHeadNumber = parentNumber;
        this.lastHeadHash = norm;
      }
      return ok;
    } catch {
      return false;
    }
  }

  registerCodeBundle(codeHex: string): string | null {
    if (!this.engine) return null;
    const id = bundleHashId(codeHex);
    if (this.registeredBundles.has(id)) return id;
    try {
      this.engine.registerCodeBundle(id, codeHex);
      this.registeredBundles.set(id, codeHex);
      return id;
    } catch {
      return null;
    }
  }

  seedBlockState(input: {
    readonly parentNumber: number;
    readonly parentHash: string;
    readonly accounts: ReadonlyArray<{
      readonly address: string;
      readonly exists?: boolean;
      readonly balance?: string;
      readonly nonce?: number;
      readonly code?: string;
      readonly codeHash?: string;
    }>;
    readonly storages?: ReadonlyArray<readonly [string, string, string]>;
    readonly blockHashes?: ReadonlyArray<readonly [number, string]>;
  }): boolean {
    if (!this.engine) return false;
    try {
      const ok = this.engine.seedBlockState(
        JSON.stringify({
          parentNumber: input.parentNumber,
          parentHash: input.parentHash.toLowerCase(),
          accounts: input.accounts,
          storages: input.storages ?? [],
          blockHashes: input.blockHashes ?? [],
        }),
      );
      if (ok) {
        this.lastHeadNumber = input.parentNumber;
        this.lastHeadHash = input.parentHash.toLowerCase();
      }
      return ok;
    } catch {
      return false;
    }
  }

  /**
   * Installs a caller-supplied hash-chained Tip-Delta overlay bridging `baseBlockNumber -> head`
   * when MDBX is unmasked and `1..=maxTipDeltaGap` blocks behind the target head.
   *
   * Pure state-delta installation only — never invokes offline trace RPCs from Live/simulator code
   * (enforced by `[onchain-analysis-allowlist]`).
   */
  applyVerifiedTipDelta(input: {
    readonly baseBlockNumber: number;
    readonly baseBlockHash: string;
    readonly blocks: ReadonlyArray<{
      readonly blockNumber: number;
      readonly blockHash: string;
      readonly parentHash: string;
      readonly accounts: ReadonlyArray<{
        readonly address: string;
        readonly exists?: boolean;
        readonly balance?: string;
        readonly nonce?: number;
        readonly code?: string;
        readonly codeHash?: string;
      }>;
      readonly storages: ReadonlyArray<readonly [string, string, string]>;
    }>;
  }): { readonly ok: boolean; readonly reason?: string; readonly bridgedBlocks?: number } {
    if (!this.engine) return { ok: false, reason: this.openError ?? "bridge-unavailable" };
    if (input.blocks.length === 0) return { ok: true, bridgedBlocks: 0 };
    if (input.blocks.length > this.maxTipDeltaGap) {
      return { ok: false, reason: `tip_gap_out_of_range:${input.blocks.length}` };
    }
    try {
      const applied = JSON.parse(
        this.engine.applyVerifiedTipDelta(
          JSON.stringify({
            baseBlockNumber: input.baseBlockNumber,
            baseBlockHash: input.baseBlockHash.toLowerCase(),
            blocks: input.blocks.map((blk) => ({
              blockNumber: blk.blockNumber,
              blockHash: blk.blockHash.toLowerCase(),
              parentHash: blk.parentHash.toLowerCase(),
              accounts: blk.accounts,
              storages: blk.storages,
            })),
          }),
        ),
      ) as { ok: boolean; reason?: string };
      if (!applied.ok) {
        return { ok: false, reason: applied.reason ?? "apply_tip_delta_rejected" };
      }
      return { ok: true, bridgedBlocks: input.blocks.length };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  async trySimulateVictimR1(input: {
    readonly chainId?: number;
    readonly parentNumber?: number;
    readonly parentHash: string;
    readonly targetEnv: MdbxTargetBlockEnv;
    readonly calls: readonly MdbxSimCallInput[];
    readonly fetchSenderNonceFor?: string;
    readonly stateOverrides?: readonly MdbxAccountOverride[];
    readonly requiredCodeBundleIds?: readonly string[];
    readonly emitStateDiff?: boolean;
    readonly validation?: boolean;
  }): Promise<MdbxR1Result> {
    if (!this.engine) {
      this.r1Fallbacks++;
      const reason = this.openError ?? "bridge-unavailable";
      this.lastFallbackReason = reason;
      return { kind: "fallback", reason };
    }
    if (input.parentNumber !== undefined) {
      this.setBlockHead(input.parentNumber, input.parentHash);
    }
    try {
      const raw = await this.engine.simulateVictimR1Async(
        JSON.stringify({
          chainId: input.chainId ?? 1,
          parentHash: input.parentHash.toLowerCase(),
          targetEnv: {
            ...input.targetEnv,
            feeRecipient: input.targetEnv.feeRecipient.toLowerCase(),
            excessBlobGas: input.targetEnv.excessBlobGas ?? 0,
          },
          calls: input.calls,
          ...(input.fetchSenderNonceFor ? { fetchSenderNonceFor: input.fetchSenderNonceFor } : {}),
          stateOverrides: input.stateOverrides ?? [],
          requiredCodeBundleIds: input.requiredCodeBundleIds ?? [],
          emitStateDiff: input.emitStateDiff ?? true,
          validation: input.validation ?? false,
        }),
      );
      const parsed = JSON.parse(raw) as {
        ok: boolean;
        staleTip?: boolean;
        stateMaskingActive?: boolean;
        fallbackReason?: string;
        verifiedMode?: string;
        onChainNonce?: string;
        calls?: MdbxR1CallOutcome[];
        stateDiff?: MdbxR1StateDiffEntry[];
        touchedAddresses?: string[];
        l2MdbxReads?: number;
        execUs?: number;
      };
      if (!parsed.ok) {
        this.r1Fallbacks++;
        const reason = parsed.fallbackReason ?? "r1-mdbx-rejected";
        this.lastFallbackReason = reason;
        return {
          kind: "fallback",
          reason,
          ...(parsed.staleTip ? { staleTip: true } : {}),
          ...(parsed.stateMaskingActive ? { stateMaskingActive: true } : {}),
        };
      }
      this.r1Hits++;
      return {
        kind: "executed",
        verifiedMode: parsed.verifiedMode ?? "unknown",
        ...(parsed.onChainNonce !== undefined ? { onChainNonce: parsed.onChainNonce } : {}),
        calls: parsed.calls ?? [],
        stateDiff: parsed.stateDiff ?? [],
        touchedAddresses: parsed.touchedAddresses ?? [],
        l2MdbxReads: parsed.l2MdbxReads ?? 0,
        execUs: parsed.execUs ?? 0,
      };
    } catch (err) {
      this.r1Fallbacks++;
      const reason = `r1-exception:${err instanceof Error ? err.message : String(err)}`;
      this.lastFallbackReason = reason;
      return { kind: "fallback", reason };
    }
  }

  async tryExecuteR2Envelopes(input: {
    readonly chainId?: number;
    readonly parentNumber?: number;
    readonly parentHash: string;
    readonly targetEnv: MdbxTargetBlockEnv;
    readonly requiredCodeBundleIds?: readonly string[];
    readonly sharedStateOverrides?: readonly MdbxAccountOverride[];
    readonly envelopes: readonly MdbxR2EnvelopeInput[];
    readonly maxThreads?: number;
    readonly deadlineMsFromNow?: number;
  }): Promise<MdbxR2Result> {
    if (!this.engine) {
      this.r2Fallbacks++;
      const reason = this.openError ?? "bridge-unavailable";
      this.lastFallbackReason = reason;
      return { kind: "fallback", reason };
    }
    if (input.parentNumber !== undefined) {
      this.setBlockHead(input.parentNumber, input.parentHash);
    }
    try {
      const targetEnvNorm = {
        ...input.targetEnv,
        feeRecipient: input.targetEnv.feeRecipient.toLowerCase(),
        excessBlobGas: input.targetEnv.excessBlobGas ?? 0,
      };
      if (this.canUseBinMethod("executeR2ProbesBinAsync", ["executeR2ProbesAsync"])) {
        const envelopeIds = input.envelopes.map((e) => e.id);
        const reqBuf = encodeMdbxR2ReqBin(
          {
            chainId: input.chainId ?? 1,
            parentHash: input.parentHash.toLowerCase(),
            targetEnv: targetEnvNorm,
            requiredCodeBundleIds: input.requiredCodeBundleIds ?? [],
            sharedStateOverrides: input.sharedStateOverrides ?? [],
            envelopes: input.envelopes,
            ...(input.maxThreads !== undefined ? { maxThreads: input.maxThreads } : {}),
            ...(input.deadlineMsFromNow !== undefined
              ? { deadlineMsFromNow: input.deadlineMsFromNow }
              : {}),
            omitIds: true,
          },
          { hexBytesCache: this.hexBytesCache, overridesCache: this.overridesCache },
        );
        const respBuf = await this.engine.executeR2ProbesBinAsync!(reqBuf);
        const decoded = decodeMdbxR2RespBin(respBuf, envelopeIds);
        if (!decoded.ok) {
          this.r2Fallbacks++;
          const reason = decoded.fallbackReason ?? "r2-mdbx-rejected";
          this.lastFallbackReason = reason;
          return {
            kind: "fallback",
            reason,
            ...(decoded.staleTip ? { staleTip: true } : {}),
            ...(decoded.stateMaskingActive ? { stateMaskingActive: true } : {}),
          };
        }
        this.r2Hits++;
        this.binWireHits++;
        return {
          kind: "executed",
          outcomes: decoded.outcomes,
          l2MdbxReads: decoded.l2MdbxReads,
          execMs: decoded.execMs,
        };
      }

      const raw = await this.engine.executeR2ProbesAsync(
        JSON.stringify({
          chainId: input.chainId ?? 1,
          parentHash: input.parentHash.toLowerCase(),
          targetEnv: targetEnvNorm,
          requiredCodeBundleIds: input.requiredCodeBundleIds ?? [],
          sharedStateOverrides: input.sharedStateOverrides ?? [],
          envelopes: input.envelopes,
          ...(input.maxThreads !== undefined ? { maxThreads: input.maxThreads } : {}),
          ...(input.deadlineMsFromNow !== undefined
            ? { deadlineMsFromNow: input.deadlineMsFromNow }
            : {}),
        }),
      );
      const parsed = JSON.parse(raw) as {
        ok: boolean;
        staleTip?: boolean;
        stateMaskingActive?: boolean;
        fallbackReason?: string;
        outcomes?: MdbxR2EnvelopeOutcome[];
        l2MdbxReads?: number;
        execMs?: number;
      };
      if (!parsed.ok) {
        this.r2Fallbacks++;
        const reason = parsed.fallbackReason ?? "r2-mdbx-rejected";
        this.lastFallbackReason = reason;
        return {
          kind: "fallback",
          reason,
          ...(parsed.staleTip ? { staleTip: true } : {}),
          ...(parsed.stateMaskingActive ? { stateMaskingActive: true } : {}),
        };
      }
      this.r2Hits++;
      this.jsonWireHits++;
      return {
        kind: "executed",
        outcomes: parsed.outcomes ?? [],
        l2MdbxReads: parsed.l2MdbxReads ?? 0,
        execMs: parsed.execMs ?? 0,
      };
    } catch (err) {
      this.r2Fallbacks++;
      const reason = `r2-exception:${err instanceof Error ? err.message : String(err)}`;
      this.lastFallbackReason = reason;
      return { kind: "fallback", reason };
    }
  }

  async tryExecuteR3aBatch(input: {
    readonly chainId?: number;
    readonly parentNumber?: number;
    readonly parentHash: string;
    readonly targetEnv: MdbxTargetBlockEnv;
    readonly requiredCodeBundleIds?: readonly string[];
    readonly stateOverrides?: readonly MdbxAccountOverride[];
    readonly cycles: readonly (MdbxWireR3aCycleInput | Record<string, unknown>)[];
    readonly maxThreads?: number;
    readonly deadlineMsFromNow?: number;
    readonly twoStage?: MdbxR3aTwoStageConfig;
  }): Promise<MdbxR3aResult> {
    if (!this.engine) {
      this.r3aFallbacks++;
      const reason = this.openError ?? "bridge-unavailable";
      this.lastFallbackReason = reason;
      return { kind: "fallback", reason };
    }
    const binFn = this.canUseBinMethod("executeR3aSizingBinAsync", [
      "executeR3ASizingAsync",
      "executeR3aSizingAsync",
    ])
      ? this.engine.executeR3aSizingBinAsync!.bind(this.engine)
      : this.canUseBinMethod("executeR3ASizingBinAsync", [
            "executeR3ASizingAsync",
            "executeR3aSizingAsync",
          ])
        ? this.engine.executeR3ASizingBinAsync!.bind(this.engine)
        : null;
    const execFn =
      typeof this.engine.executeR3ASizingAsync === "function"
        ? this.engine.executeR3ASizingAsync.bind(this.engine)
        : typeof this.engine.executeR3aSizingAsync === "function"
          ? this.engine.executeR3aSizingAsync.bind(this.engine)
          : null;
    if (!binFn && !execFn) {
      this.r3aFallbacks++;
      this.lastFallbackReason = "r3a-mdbx-method-unavailable";
      return { kind: "fallback", reason: "r3a-mdbx-method-unavailable" };
    }
    if (input.parentNumber !== undefined) {
      this.setBlockHead(input.parentNumber, input.parentHash);
    }
    try {
      const targetEnvNorm = {
        ...input.targetEnv,
        feeRecipient: input.targetEnv.feeRecipient.toLowerCase(),
        excessBlobGas: input.targetEnv.excessBlobGas ?? 0,
      };
      const twoStageNorm =
        input.twoStage !== undefined
          ? {
              ...input.twoStage,
              wethAddress: input.twoStage.wethAddress.toLowerCase(),
            }
          : undefined;
      if (binFn) {
        const typedCycles = input.cycles as unknown as readonly MdbxWireR3aCycleInput[];
        const cycleIds = typedCycles.map((c, idx) => (typeof c.id === "string" ? c.id : `c-${idx}`));
        const reqBuf = encodeMdbxR3aReqBin(
          {
            chainId: input.chainId ?? 1,
            parentHash: input.parentHash.toLowerCase(),
            targetEnv: targetEnvNorm,
            requiredCodeBundleIds: input.requiredCodeBundleIds ?? [],
            stateOverrides: input.stateOverrides ?? [],
            cycles: typedCycles,
            ...(input.maxThreads !== undefined ? { maxThreads: input.maxThreads } : {}),
            ...(input.deadlineMsFromNow !== undefined
              ? { deadlineMsFromNow: input.deadlineMsFromNow }
              : {}),
            ...(twoStageNorm !== undefined ? { twoStage: twoStageNorm } : {}),
            omitIds: true,
          },
          { hexBytesCache: this.hexBytesCache, overridesCache: this.overridesCache },
        );
        const respBuf = await binFn(reqBuf);
        const decoded = decodeMdbxR3aRespBin(respBuf, cycleIds);
        if (!decoded.ok) {
          this.r3aFallbacks++;
          const reason = decoded.fallbackReason ?? "r3a-mdbx-rejected";
          this.lastFallbackReason = reason;
          return {
            kind: "fallback",
            reason,
            ...(decoded.staleTip ? { staleTip: true } : {}),
            ...(decoded.stateMaskingActive ? { stateMaskingActive: true } : {}),
          };
        }
        this.r3aHits++;
        this.binWireHits++;
        return {
          kind: "executed",
          cycles: decoded.cycles,
          l2MdbxReads: decoded.l2MdbxReads,
          execMs: decoded.execMs,
        };
      }

      const raw = await execFn!(
        JSON.stringify({
          chainId: input.chainId ?? 1,
          parentHash: input.parentHash.toLowerCase(),
          targetEnv: targetEnvNorm,
          requiredCodeBundleIds: input.requiredCodeBundleIds ?? [],
          stateOverrides: input.stateOverrides ?? [],
          cycles: input.cycles,
          ...(input.maxThreads !== undefined ? { maxThreads: input.maxThreads } : {}),
          ...(input.deadlineMsFromNow !== undefined
            ? { deadlineMsFromNow: input.deadlineMsFromNow }
            : {}),
          ...(twoStageNorm !== undefined ? { twoStage: twoStageNorm } : {}),
        }),
      );
      const parsed = JSON.parse(raw) as {
        ok: boolean;
        staleTip?: boolean;
        stateMaskingActive?: boolean;
        fallbackReason?: string;
        cycles?: MdbxR3aCycleOutcome[];
        l2MdbxReads?: number;
        execMs?: number;
      };
      if (!parsed.ok) {
        this.r3aFallbacks++;
        const reason = parsed.fallbackReason ?? "r3a-mdbx-rejected";
        this.lastFallbackReason = reason;
        return {
          kind: "fallback",
          reason,
          ...(parsed.staleTip ? { staleTip: true } : {}),
          ...(parsed.stateMaskingActive ? { stateMaskingActive: true } : {}),
        };
      }
      this.r3aHits++;
      this.jsonWireHits++;
      return {
        kind: "executed",
        cycles: parsed.cycles ?? [],
        l2MdbxReads: parsed.l2MdbxReads ?? 0,
        execMs: parsed.execMs ?? 0,
      };
    } catch (err) {
      this.r3aFallbacks++;
      const reason = `r3a-exception:${err instanceof Error ? err.message : String(err)}`;
      this.lastFallbackReason = reason;
      return { kind: "fallback", reason };
    }
  }

  async tryPriceDirtyEdgesParallel(input: {
    readonly chainId?: number;
    readonly parentNumber?: number;
    readonly parentHash: string;
    readonly targetEnv: MdbxTargetBlockEnv;
    readonly requiredCodeBundleIds?: readonly string[];
    readonly sharedStateOverrides?: readonly MdbxAccountOverride[];
    readonly defaultRecorderCodeBundleId?: string;
    readonly harnessAddresses?: readonly string[];
    readonly edges: readonly MdbxDirtyEdgeProbeInput[];
    readonly maxThreads?: number;
    readonly deadlineMsFromNow?: number;
  }): Promise<MdbxDirtyEdgeBatchResult> {
    if (!this.engine) {
      this.blockPricingFallbacks++;
      const reason = this.openError ?? "bridge-unavailable";
      this.lastFallbackReason = reason;
      return { kind: "fallback", reason };
    }
    if (input.parentNumber !== undefined) {
      this.setBlockHead(input.parentNumber, input.parentHash);
    }
    try {
      const targetEnvNorm = {
        ...input.targetEnv,
        feeRecipient: input.targetEnv.feeRecipient.toLowerCase(),
        excessBlobGas: input.targetEnv.excessBlobGas ?? 0,
      };
      if (
        this.canUseBinMethod("priceDirtyEdgesParallelBinAsync", [
          "priceDirtyEdgesParallelAsync",
        ])
      ) {
        const edgeIds = input.edges.map((e) => e.id);
        const reqBuf = encodeMdbxDirtyEdgeReqBin(
          {
            chainId: input.chainId ?? 1,
            parentHash: input.parentHash.toLowerCase(),
            targetEnv: targetEnvNorm,
            requiredCodeBundleIds: input.requiredCodeBundleIds ?? [],
            sharedStateOverrides: input.sharedStateOverrides ?? [],
            ...(input.defaultRecorderCodeBundleId !== undefined
              ? { defaultRecorderCodeBundleId: input.defaultRecorderCodeBundleId }
              : {}),
            ...(input.harnessAddresses && input.harnessAddresses.length > 0
              ? { harnessAddresses: input.harnessAddresses }
              : {}),
            edges: input.edges,
            maxThreads: input.maxThreads ?? 8,
            ...(input.deadlineMsFromNow !== undefined
              ? { deadlineMsFromNow: input.deadlineMsFromNow }
              : {}),
            omitIds: true,
          },
          { hexBytesCache: this.hexBytesCache, overridesCache: this.overridesCache },
        );
        const respBuf = await this.engine.priceDirtyEdgesParallelBinAsync!(reqBuf);
        const decoded = decodeMdbxDirtyEdgeRespBin(respBuf, edgeIds);
        if (!decoded.ok) {
          this.blockPricingFallbacks++;
          const reason = decoded.fallbackReason ?? "block-pricing-mdbx-rejected";
          this.lastFallbackReason = reason;
          return {
            kind: "fallback",
            reason,
            ...(decoded.staleTip ? { staleTip: true } : {}),
            ...(decoded.stateMaskingActive ? { stateMaskingActive: true } : {}),
          };
        }
        this.blockPricingHits++;
        this.binWireHits++;
        return {
          kind: "executed",
          threadsUsed: decoded.threadsUsed,
          results: decoded.results,
          l2MdbxReads: decoded.l2MdbxReads,
          execMs: decoded.execMs,
        };
      }

      const raw = await this.engine.priceDirtyEdgesParallelAsync(
        JSON.stringify({
          chainId: input.chainId ?? 1,
          parentHash: input.parentHash.toLowerCase(),
          targetEnv: targetEnvNorm,
          requiredCodeBundleIds: input.requiredCodeBundleIds ?? [],
          sharedStateOverrides: input.sharedStateOverrides ?? [],
          ...(input.defaultRecorderCodeBundleId
            ? { defaultRecorderCodeBundleId: input.defaultRecorderCodeBundleId }
            : {}),
          ...(input.harnessAddresses && input.harnessAddresses.length > 0
            ? { harnessAddresses: input.harnessAddresses }
            : {}),
          edges: input.edges,
          maxThreads: input.maxThreads ?? 8,
          ...(input.deadlineMsFromNow !== undefined
            ? { deadlineMsFromNow: input.deadlineMsFromNow }
            : {}),
        }),
      );
      const parsed = JSON.parse(raw) as {
        ok: boolean;
        staleTip?: boolean;
        stateMaskingActive?: boolean;
        fallbackReason?: string;
        threadsUsed?: number;
        results?: MdbxDirtyEdgeProbeOutcome[];
        l2MdbxReads?: number;
        execMs?: number;
      };
      if (!parsed.ok) {
        this.blockPricingFallbacks++;
        const reason = parsed.fallbackReason ?? "block-pricing-mdbx-rejected";
        this.lastFallbackReason = reason;
        return {
          kind: "fallback",
          reason,
          ...(parsed.staleTip ? { staleTip: true } : {}),
          ...(parsed.stateMaskingActive ? { stateMaskingActive: true } : {}),
        };
      }
      this.blockPricingHits++;
      this.jsonWireHits++;
      return {
        kind: "executed",
        threadsUsed: parsed.threadsUsed ?? 0,
        results: parsed.results ?? [],
        l2MdbxReads: parsed.l2MdbxReads ?? 0,
        execMs: parsed.execMs ?? 0,
      };
    } catch (err) {
      this.blockPricingFallbacks++;
      const reason = `block-pricing-exception:${err instanceof Error ? err.message : String(err)}`;
      this.lastFallbackReason = reason;
      return { kind: "fallback", reason };
    }
  }
}

let sharedBridge: RustRevmStateBridge | null | undefined;
let sharedBridgeKey = "";

/**
 * Returns the process-wide `RustRevmStateBridge` ONLY when gated on via
 * `SEARCHER_HOT_ENGINE_MODE=mdbx` or `SEARCHER_MDBX_STATE_DB=1`.
 * Returns `null` when disabled so default legacy behavior is 100% unchanged.
 */
export function getConfiguredRustRevmStateBridge(
  env: NodeJS.ProcessEnv = process.env,
): RustRevmStateBridge | null {
  if (!isMdbxStateDbEnabled(env)) return null;
  const path = resolveMdbxPath(env);
  const threadsRaw = Number(env.SEARCHER_MDBX_MAX_THREADS ?? "8");
  const maxThreads = Number.isFinite(threadsRaw) ? Math.max(1, Math.min(8, Math.trunc(threadsRaw))) : 8;
  const key = `${path}:${maxThreads}`;
  if (sharedBridge !== undefined && sharedBridgeKey === key) {
    return sharedBridge;
  }
  sharedBridgeKey = key;
  const bridge = new RustRevmStateBridge({ mdbxPath: path, maxThreads });
  sharedBridge = bridge.available ? bridge : null;
  return sharedBridge;
}

export function resetConfiguredRustRevmStateBridgeForTests(): void {
  sharedBridge = undefined;
  sharedBridgeKey = "";
}
