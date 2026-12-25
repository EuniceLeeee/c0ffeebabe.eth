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
  MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32,
  MDBX_REQ_FLAG_HAS_DEADLINE,
  type MdbxR3aPrunedStage,
  type MdbxR3aTwoStageConfig,
  type MdbxWireR3aCycleInput,
  type MdbxWireR3aCycleOutcome,
  type MdbxWireR3aTrialOutcome,
} from "./hot-wire-codec.js";

import {
  formatLogicalReplacementUuid,
  REBASED_WALL_1X_MAX_GAP_MS,
  SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP,
  STATE_STREAM_REPLACEMENT_UUID_PREFIX,
  type ColdCompileEvent,
  type CommitBlockStateRequest,
  type CommitBlockStateResult,
  type FeeRecipientSpecWire,
  type ForceRefreshSnapshot,
  type FrameR2QuoteEntry,
  type FrameStageTimingsMs,
  type HotInternalAccountOverrideWire,
  type InvalidateExecutionContextRequest,
  type InvalidateExecutionContextResult,
  type ObservedAddressRecord,
  type ObservedAddressRole,
  type PriorBlockSelfHealSummary,
  type ProbeProtocolWire,
  type ProfitOrRfqHandoffEvent,
  type PropAmmR2ProbeSpec,
  type QuoteDependencyCheckRequest,
  type QuoteDependencyCheckResult,
  type R2ProbeRegistrationAudit,
  type RefreshedBaseQuoteEntry,
  type RevokeBundleEvent,
  type RfqOrColdRouteHandoff,
  type StateStreamEndpointConfig,
  type StateStreamEventSinkCallbacks,
  type StateStreamRuntimeConfigV15,
  type SwapJointSessionRequest,
  type WarmProfitableCandidatePayload,
} from "./state-stream-contracts.js";

export {
  formatLogicalReplacementUuid,
  MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32,
  MDBX_REQ_FLAG_HAS_DEADLINE,
  REBASED_WALL_1X_MAX_GAP_MS,
  SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP,
  STATE_STREAM_REPLACEMENT_UUID_PREFIX,
};

export type {
  ColdCompileEvent,
  CommitBlockStateRequest,
  CommitBlockStateResult,
  FeeRecipientSpecWire,
  ForceRefreshSnapshot,
  FrameR2QuoteEntry,
  FrameStageTimingsMs,
  HotInternalAccountOverrideWire,
  InvalidateExecutionContextRequest,
  InvalidateExecutionContextResult,
  MdbxR3aPrunedStage,
  MdbxR3aTwoStageConfig,
  MdbxWireR3aCycleInput,
  MdbxWireR3aCycleOutcome,
  MdbxWireR3aTrialOutcome,
  ObservedAddressRecord,
  ObservedAddressRole,
  PriorBlockSelfHealSummary,
  ProbeProtocolWire,
  ProfitOrRfqHandoffEvent,
  PropAmmR2ProbeSpec,
  QuoteDependencyCheckRequest,
  QuoteDependencyCheckResult,
  R2ProbeRegistrationAudit,
  RefreshedBaseQuoteEntry,
  RevokeBundleEvent,
  RfqOrColdRouteHandoff,
  StateStreamEndpointConfig,
  StateStreamEventSinkCallbacks,
  StateStreamRuntimeConfigV15,
  SwapJointSessionRequest,
  WarmProfitableCandidatePayload,
};

const DEFAULT_RETH_MDBX_PATH = "/mnt/reth/mainnet/db";
const DEFAULT_MAX_TIP_DELTA_GAP = 2;
const DEFAULT_HISTORICAL_UNWIND_MAX_DEPTH = 32;
const DEFAULT_HISTORICAL_UNWIND_RPC_TIMEOUT_MS = 5_000;
const MAX_PUSHED_UNWIND_HASHES = 128;
const HEX_B256_RE = /^0x[0-9a-f]{64}$/i;
const HEX_ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const HEX_U256_RE = /^0x[0-9a-f]{1,64}$/i;
const HEX_BYTES_RE = /^0x(?:[0-9a-f]{2})*$/i;
const NONCE_STR_RE = /^(?:0x[0-9a-f]{1,16}|[0-9]+)$/i;

export function isLoopbackRpcUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "localhost";
  } catch {
    return false;
  }
}

export function isMdbxHistoricalUnwindEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = (env.SEARCHER_MDBX_HISTORICAL_UNWIND ?? "").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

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
  pushBlockPrestateUnwind?(payloadJson: string): boolean;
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

interface NativeReceiptAndSeatAddonExports extends NativeAddonExports {
  readonly decodeRuntimeHopFailed?: (
    rawHex: string,
    keyHex: string,
    requireZeroHop?: boolean,
  ) => { readonly hop: string; readonly callTarget: string; readonly flowHash: string; readonly reason: string } | null;
  readonly decodeStartupPrefixFailure?: (
    rawHex: string,
    errorData: string | null | undefined,
    keyHex: string,
    diagnosticFlowHashes: string[],
    legsLen: number,
  ) => { readonly hop: number; readonly callTarget: string; readonly reason: string } | null;
  readonly decodeStartupPrefixReceipts?: (
    logs: Array<{ address: string; topics: string[]; data: string }>,
    recorderHex: string,
    expectedAmount: string,
    fundingContext: number,
    legsLen: number,
  ) => Array<{ readonly hop: number; readonly amountIn: string; readonly amountSpent: string; readonly amountOut: string }>;
  readonly decodeNodeProgramQuoteReceipt?: (
    dataHex: string,
    keyHex: string,
    recorderHex: string,
    flowHashHex: string,
    expectedTagHex: string | null | undefined,
    observationCount: number,
    outputWords?: number | null,
  ) => { readonly before: string[]; readonly after: string[]; readonly output?: string | null };
  readonly canonicalCycleRouteKey?: (edgeIds: string[]) => string;
  readonly selectR3ASeats?: (input: {
    candidates: Array<{
      edgeIds: string[];
      poolSetKey?: string;
      spreadBps: number;
      capacityWeth?: string;
      preFilterReason?: string;
    }>;
    maxCycles: number;
    distinctScanCap?: number;
    hasCapacity?: boolean;
    incumbentRouteKeys?: string[];
    synthesizedIncumbent?: {
      edgeIds: string[];
      poolSetKey?: string;
      spreadBps: number;
      capacityWeth?: string;
      preFilterReason?: string;
    };
  }) => {
    readonly selectedIndices: number[];
    readonly distinctPoolCount: number;
    readonly filterReasons: ReadonlyArray<string | null>;
  };
  readonly selectR3aSeats?: NativeReceiptAndSeatAddonExports["selectR3ASeats"];
}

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
  readonly touchedAccounts?: readonly string[];
  readonly unwitnessedAccountRead?: boolean;
  readonly revertWitnessEligible?: boolean;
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

export interface MdbxPrestateAccountEntry {
  readonly balance?: string;
  readonly nonce?: number | string;
  readonly code?: string;
  readonly storage?: Readonly<Record<string, string>>;
}

export interface MdbxPrestateTxDiff {
  readonly pre?: Readonly<Record<string, MdbxPrestateAccountEntry>>;
  readonly post?: Readonly<Record<string, MdbxPrestateAccountEntry>>;
}

export interface MdbxPrestateTxTraceEntry {
  readonly txHash?: string;
  readonly result?: MdbxPrestateTxDiff | null;
  readonly error?: unknown;
}

export interface MdbxPreAccountPatch {
  readonly address: string;
  readonly deleted: boolean;
  readonly balance?: string;
  readonly nonce?: number;
  readonly codeHash?: string;
  readonly code?: string;
}

export interface MdbxPreStorageEntry {
  readonly address: string;
  readonly slot: string;
  readonly value: string;
}

export interface MdbxBlockPrestateUnwindPayload {
  readonly blockNumber: number;
  readonly blockHash: string;
  readonly parentHash: string;
  readonly preAccounts: readonly MdbxPreAccountPatch[];
  readonly preStorages: readonly MdbxPreStorageEntry[];
}

interface NormalizedPrestateAccountEntry {
  readonly balance?: string;
  readonly nonce?: number;
  readonly code?: string;
  readonly storage?: ReadonlyMap<string, string>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseStrictPrestateNonce(
  raw: unknown,
): { readonly ok: true; readonly value: number | undefined } | { readonly ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? { ok: true, value: raw } : { ok: false };
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!NONCE_STR_RE.test(s)) return { ok: false };
    const n = Number(s);
    return Number.isSafeInteger(n) && n >= 0 ? { ok: true, value: n } : { ok: false };
  }
  return { ok: false };
}

function normalizeStrictPrestateAccountMap(
  raw: unknown,
): Map<string, NormalizedPrestateAccountEntry> | null {
  const out = new Map<string, NormalizedPrestateAccountEntry>();
  if (raw === undefined) return out;
  if (!isPlainRecord(raw)) return null;

  for (const [rawAddr, rawEntry] of Object.entries(raw)) {
    const addrTrim = rawAddr.trim();
    if (!HEX_ADDRESS_RE.test(addrTrim)) return null;
    const addr = addrTrim.toLowerCase();
    if (out.has(addr)) return null;
    if (!isPlainRecord(rawEntry)) return null;

    let balance: string | undefined;
    if (rawEntry.balance !== undefined) {
      if (typeof rawEntry.balance !== "string") return null;
      const b = rawEntry.balance.trim();
      if (!HEX_U256_RE.test(b)) return null;
      balance = b;
    }

    const parsedNonce = parseStrictPrestateNonce(rawEntry.nonce);
    if (!parsedNonce.ok) return null;

    let code: string | undefined;
    if (rawEntry.code !== undefined) {
      if (typeof rawEntry.code !== "string") return null;
      const c = rawEntry.code.trim();
      if (!HEX_BYTES_RE.test(c)) return null;
      code = c;
    }

    if (rawEntry.codeHash !== undefined) {
      if (typeof rawEntry.codeHash !== "string" || !HEX_B256_RE.test(rawEntry.codeHash.trim())) {
        return null;
      }
    }

    let storage: Map<string, string> | undefined;
    if (rawEntry.storage !== undefined) {
      if (!isPlainRecord(rawEntry.storage)) return null;
      storage = new Map<string, string>();
      for (const [rawSlot, rawVal] of Object.entries(rawEntry.storage)) {
        const slotTrim = rawSlot.trim();
        if (!HEX_U256_RE.test(slotTrim)) return null;
        const slot = slotTrim.toLowerCase();
        if (storage.has(slot)) return null;
        if (typeof rawVal !== "string") return null;
        const val = rawVal.trim();
        if (!HEX_U256_RE.test(val)) return null;
        storage.set(slot, val);
      }
    }

    out.set(addr, {
      ...(balance !== undefined ? { balance } : {}),
      ...(parsedNonce.value !== undefined ? { nonce: parsedNonce.value } : {}),
      ...(code !== undefined ? { code } : {}),
      ...(storage !== undefined ? { storage } : {}),
    });
  }
  return out;
}

/**
 * Reduces a block's ordered `prestateTracer({ diffMode: true })` transaction traces into a
 * single block-level pre-state unwind payload using strict fail-closed validation and
 * first-touch semantics:
 * - Rejects (`null`) any malformed/null trace item, tx-level `error`, missing/non-object
 *   `result`, tx count/hash mismatch against `expectedTxHashes`, or invalid `pre`/`post`
 *   account/storage fields (never silently drops corrupt entries).
 * - Earliest pre-value across `txTraces[0..N-1]` wins for every account field and storage slot.
 * - Accounts appearing ONLY in `post` on first touch were created in the block -> `deleted: true`.
 * - Storage slots written in `post` but absent in `pre` on first touch were zero -> `"0x0"`.
 * - Unchanged contract bytecode (`post[addr]` exists and `post[addr].code` is absent/identical)
 *   is omitted (`code: undefined`) so MDBX's unchanged bytecode is preserved without shipping
 *   24–48 KB of bytecode per touched contract.
 * - If an existing account gained code (e.g. EIP-7702 delegation: `pre.code` absent, `post.code`
 *   present), emits `code: "0x"` so Rust unwind explicitly clears it back to `KECCAK_EMPTY`.
 */
export function parsePrestateBlockDiffToUnwindPayload(
  blockNumber: number,
  blockHash: string,
  parentHash: string,
  txTraces: readonly MdbxPrestateTxTraceEntry[],
  expectedTxHashes?: readonly string[],
): MdbxBlockPrestateUnwindPayload | null {
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) return null;
  if (typeof blockHash !== "string" || !HEX_B256_RE.test(blockHash.trim())) return null;
  if (typeof parentHash !== "string" || !HEX_B256_RE.test(parentHash.trim())) return null;
  if (!Array.isArray(txTraces)) return null;

  let normalizedExpectedHashes: string[] | undefined;
  if (expectedTxHashes !== undefined) {
    if (!Array.isArray(expectedTxHashes) || txTraces.length !== expectedTxHashes.length) {
      return null;
    }
    normalizedExpectedHashes = new Array<string>(expectedTxHashes.length);
    for (let i = 0; i < expectedTxHashes.length; i++) {
      const h = expectedTxHashes[i];
      if (typeof h !== "string" || !HEX_B256_RE.test(h.trim())) return null;
      normalizedExpectedHashes[i] = h.trim().toLowerCase();
    }
  }

  interface MutableAccountPatch {
    address: string;
    deleted: boolean;
    balance?: string;
    nonce?: number;
    code?: string;
  }

  const accountMap = new Map<string, MutableAccountPatch>();
  const storageMap = new Map<string, MdbxPreStorageEntry>();

  for (let i = 0; i < txTraces.length; i++) {
    const entry = txTraces[i] as unknown;
    if (!isPlainRecord(entry)) return null;
    if (entry.error !== undefined && entry.error !== null) return null;
    if (!isPlainRecord(entry.result)) return null;

    if (entry.txHash !== undefined) {
      if (typeof entry.txHash !== "string" || !HEX_B256_RE.test(entry.txHash.trim())) {
        return null;
      }
      if (
        normalizedExpectedHashes !== undefined &&
        entry.txHash.trim().toLowerCase() !== normalizedExpectedHashes[i]
      ) {
        return null;
      }
    }

    const diff = entry.result;
    if (diff.pre === undefined && diff.post === undefined) return null;

    const preMap = normalizeStrictPrestateAccountMap(diff.pre);
    if (preMap === null) return null;
    const postMap = normalizeStrictPrestateAccountMap(diff.post);
    if (postMap === null) return null;

    const touchedAddrs = new Set<string>();
    for (const addr of preMap.keys()) touchedAddrs.add(addr);
    for (const addr of postMap.keys()) touchedAddrs.add(addr);

    for (const addr of touchedAddrs) {
      const preAcc = preMap.get(addr);
      const postAcc = postMap.get(addr);
      const existing = accountMap.get(addr);

      if (!existing) {
        if (!preAcc) {
          accountMap.set(addr, { address: addr, deleted: true });
        } else {
          const destroyedInTx = postAcc === undefined;
          const balance =
            preAcc.balance !== undefined
              ? preAcc.balance
              : destroyedInTx || postAcc.balance !== undefined
                ? "0x0"
                : undefined;
          const nonce =
            preAcc.nonce !== undefined
              ? preAcc.nonce
              : destroyedInTx || postAcc.nonce !== undefined
                ? 0
                : undefined;
          const codeChanged =
            destroyedInTx ||
            (postAcc.code !== undefined &&
              (preAcc.code === undefined ||
                postAcc.code.toLowerCase() !== preAcc.code.toLowerCase()));
          const code = codeChanged
            ? preAcc.code !== undefined
              ? preAcc.code
              : !destroyedInTx && postAcc.code !== undefined
                ? "0x"
                : undefined
            : undefined;

          const patch: MutableAccountPatch = { address: addr, deleted: false };
          if (balance !== undefined) patch.balance = balance;
          if (nonce !== undefined) patch.nonce = nonce;
          if (code !== undefined) patch.code = code;
          accountMap.set(addr, patch);
        }
      } else if (!existing.deleted && preAcc) {
        const destroyedInTx = postAcc === undefined;
        if (existing.balance === undefined) {
          if (preAcc.balance !== undefined) {
            existing.balance = preAcc.balance;
          } else if (destroyedInTx || postAcc.balance !== undefined) {
            existing.balance = "0x0";
          }
        }
        if (existing.nonce === undefined) {
          if (preAcc.nonce !== undefined) {
            existing.nonce = preAcc.nonce;
          } else if (destroyedInTx || postAcc.nonce !== undefined) {
            existing.nonce = 0;
          }
        }
        if (existing.code === undefined) {
          const codeChanged =
            destroyedInTx ||
            (postAcc.code !== undefined &&
              (preAcc.code === undefined ||
                postAcc.code.toLowerCase() !== preAcc.code.toLowerCase()));
          if (codeChanged) {
            if (preAcc.code !== undefined) {
              existing.code = preAcc.code;
            } else if (!destroyedInTx && postAcc.code !== undefined) {
              existing.code = "0x";
            }
          }
        }
      }

      const preStorage = preAcc?.storage;
      const postStorage = postAcc?.storage;
      if (preStorage || postStorage) {
        if (preStorage) {
          for (const [slot, val] of preStorage.entries()) {
            const key = `${addr}:${slot}`;
            if (!storageMap.has(key)) {
              storageMap.set(key, { address: addr, slot, value: val });
            }
          }
        }
        if (postStorage) {
          for (const slot of postStorage.keys()) {
            const key = `${addr}:${slot}`;
            if (!storageMap.has(key)) {
              const preVal = preStorage?.get(slot);
              storageMap.set(key, {
                address: addr,
                slot,
                value: preVal !== undefined ? preVal : "0x0",
              });
            }
          }
        }
      }
    }
  }

  const preAccounts: MdbxPreAccountPatch[] = [];
  for (const patch of accountMap.values()) {
    if (patch.deleted) {
      preAccounts.push({ address: patch.address, deleted: true });
    } else {
      preAccounts.push({
        address: patch.address,
        deleted: false,
        ...(patch.balance !== undefined ? { balance: patch.balance } : {}),
        ...(patch.nonce !== undefined ? { nonce: patch.nonce } : {}),
        ...(patch.code !== undefined ? { code: patch.code } : {}),
      });
    }
  }

  return {
    blockNumber,
    blockHash: blockHash.trim().toLowerCase(),
    parentHash: parentHash.trim().toLowerCase(),
    preAccounts,
    preStorages: Array.from(storageMap.values()),
  };
}

async function awaitPromiseWithWaitBudget<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  absoluteDeadlineAtMs: number | undefined,
): Promise<
  | { readonly settled: true; readonly value: T }
  | { readonly settled: false; readonly reason: "aborted" | "deadline-expired" }
> {
  if (signal?.aborted) {
    return { settled: false, reason: "aborted" };
  }
  let remainingMs: number | undefined;
  if (absoluteDeadlineAtMs !== undefined) {
    remainingMs = absoluteDeadlineAtMs - Date.now();
    if (remainingMs <= 0) {
      return { settled: false, reason: "deadline-expired" };
    }
  }
  if (!signal && remainingMs === undefined) {
    return { settled: true, value: await promise };
  }

  return new Promise((resolve, reject) => {
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve({ settled: false, reason: "aborted" });
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (remainingMs !== undefined) {
      timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve({ settled: false, reason: "deadline-expired" });
      }, remainingMs);
      timer.unref?.();
    }

    promise.then(
      (value) => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve({ settled: true, value });
      },
      (err) => {
        if (finished) return;
        finished = true;
        cleanup();
        reject(err);
      },
    );
  });
}

export interface RustRevmStateBridgeOptions {
  readonly mdbxPath?: string | null;
  readonly openMode?: "auto" | "mmap" | "libmdbx";
  readonly maxThreads?: number;
  readonly l1MaxAccounts?: number;
  readonly l1MaxSlots?: number;
  readonly l1MaxBytecodeBytes?: number;
  readonly maxTipDeltaGap?: number;
  readonly rpcUrl?: string;
  readonly historicalUnwindEnabled?: boolean;
  readonly historicalUnwindMaxDepth?: number;
  readonly rpcTimeoutMs?: number;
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
  readonly historicalUnwindBlocksPushed: number;
  readonly historicalUnwindRetryHits: number;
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
  private readonly loopbackRpcUrl: string | null;
  private readonly historicalUnwindEnabled: boolean;
  private readonly historicalUnwindMaxDepth: number;
  private readonly rpcTimeoutMs: number;
  private readonly pushedUnwindBlocks = new Map<
    string,
    { readonly blockNumber: number; readonly parentHash: string }
  >();
  private unwindInFlight: {
    readonly parentNumber: number;
    readonly parentHash: string;
    readonly maxDepth: number;
    readonly promise: Promise<boolean>;
  } | null = null;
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
  private historicalUnwindBlocksPushed = 0;
  private historicalUnwindRetryHits = 0;
  private lastFallbackReason: string | null = null;

  constructor(options: RustRevmStateBridgeOptions = {}) {
    this.maxTipDeltaGap = Math.max(0, options.maxTipDeltaGap ?? DEFAULT_MAX_TIP_DELTA_GAP);
    const rawRpcUrl = (
      options.rpcUrl !== undefined ? options.rpcUrl : (process.env.MAINNET_RPC_URL ?? "")
    ).trim();
    this.loopbackRpcUrl = rawRpcUrl.length > 0 && isLoopbackRpcUrl(rawRpcUrl) ? rawRpcUrl : null;
    const envUnwindEnabled = isMdbxHistoricalUnwindEnabled(process.env);
    this.historicalUnwindEnabled =
      (options.historicalUnwindEnabled ?? envUnwindEnabled) && this.loopbackRpcUrl !== null;
    this.historicalUnwindMaxDepth = Math.max(
      1,
      Math.trunc(options.historicalUnwindMaxDepth ?? DEFAULT_HISTORICAL_UNWIND_MAX_DEPTH),
    );
    this.rpcTimeoutMs = Math.max(
      250,
      Math.trunc(options.rpcTimeoutMs ?? DEFAULT_HISTORICAL_UNWIND_RPC_TIMEOUT_MS),
    );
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
      historicalUnwindBlocksPushed: this.historicalUnwindBlocksPushed,
      historicalUnwindRetryHits: this.historicalUnwindRetryHits,
      lastFallbackReason: this.lastFallbackReason,
    };
  }

  stats(): RustRevmStateBridgeMetrics {
    return this.getMetrics();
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

  private recordPushedUnwindBlock(
    blockHashLower: string,
    blockNumber: number,
    parentHashLower: string,
  ): void {
    if (this.pushedUnwindBlocks.has(blockHashLower)) {
      this.pushedUnwindBlocks.delete(blockHashLower);
    } else if (this.pushedUnwindBlocks.size >= MAX_PUSHED_UNWIND_HASHES) {
      const oldestKey = this.pushedUnwindBlocks.keys().next().value;
      if (oldestKey !== undefined) this.pushedUnwindBlocks.delete(oldestKey);
    }
    this.pushedUnwindBlocks.set(blockHashLower, {
      blockNumber,
      parentHash: parentHashLower,
    });
  }

  private checkDispatchBudget(
    signal: AbortSignal | undefined,
    absoluteDeadlineAtMs: number | undefined,
  ):
    | { readonly ok: true; readonly remainingDeadlineMs?: number }
    | { readonly ok: false; readonly reason: "aborted" | "deadline-expired" } {
    if (signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }
    if (absoluteDeadlineAtMs !== undefined) {
      const remainingMs = absoluteDeadlineAtMs - Date.now();
      if (remainingMs <= 0) {
        return { ok: false, reason: "deadline-expired" };
      }
      return { ok: true, remainingDeadlineMs: Math.max(1, Math.floor(remainingMs)) };
    }
    return { ok: true };
  }

  private async callLoopbackJsonRpc<T>(method: string, params: readonly unknown[]): Promise<T | null> {
    const rpcUrl = this.loopbackRpcUrl;
    if (!rpcUrl || !isLoopbackRpcUrl(rpcUrl)) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.rpcTimeoutMs);
    timer.unref?.();
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        redirect: "error",
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { readonly result?: T; readonly error?: unknown };
      if (!body || body.error !== undefined || body.result === undefined || body.result === null) {
        return null;
      }
      return body.result;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Ensures a contiguous, hash-verified pre-state unwind chain `(parentNumber + 1)..=persistedBlock`
   * is installed in Rust `MdbxRevmEngine` so lagging evaluations (e.g. cold-start batches anchored
   * behind the latest persisted Reth tip) keep running on MDBX without falling back to HTTP.
   *
   * Strictly loopback-only (`isLoopbackRpcUrl`) and fail-closed on any missing engine support,
   * depth overflow, RPC error, broken hash linkage, missing/incomplete tx traces, or malformed
   * state diffs. Concurrent callers deduplicate onto a single in-flight fetch; an expired or
   * aborted caller exits immediately without canceling the shared fetch for valid peers.
   */
  async ensureHistoricalUnwindForParent(
    parentNumber: number,
    parentHash: string,
    maxDepth = this.historicalUnwindMaxDepth,
    waitOptions?: {
      readonly signal?: AbortSignal;
      readonly absoluteDeadlineAtMs?: number;
    },
  ): Promise<boolean> {
    if (!this.engine || !this.historicalUnwindEnabled) return false;
    if (!this.loopbackRpcUrl || !isLoopbackRpcUrl(this.loopbackRpcUrl)) return false;
    if (
      typeof this.engine.pushBlockPrestateUnwind !== "function" ||
      typeof this.engine.tipStatus !== "function"
    ) {
      return false;
    }
    if (!Number.isSafeInteger(parentNumber) || parentNumber < 0) return false;
    const normParentHash = parentHash.trim().toLowerCase();
    if (!HEX_B256_RE.test(normParentHash)) return false;
    const depthCap = Math.trunc(maxDepth);
    if (!Number.isFinite(depthCap) || depthCap <= 0) return false;

    const callerSignal = waitOptions?.signal;
    const callerDeadlineAtMs = waitOptions?.absoluteDeadlineAtMs;
    if (!this.checkDispatchBudget(callerSignal, callerDeadlineAtMs).ok) {
      return false;
    }

    while (this.unwindInFlight !== null) {
      const active = this.unwindInFlight;
      const wait = await awaitPromiseWithWaitBudget(
        active.promise,
        callerSignal,
        callerDeadlineAtMs,
      );
      if (!wait.settled) return false;
      if (
        active.parentNumber === parentNumber &&
        active.parentHash === normParentHash &&
        active.maxDepth >= depthCap
      ) {
        return wait.value;
      }
      if (!this.checkDispatchBudget(callerSignal, callerDeadlineAtMs).ok) {
        return false;
      }
    }

    const run = (async (): Promise<boolean> => {
      try {
        const tip = this.tipStatus();
        if (
          !tip ||
          !tip.hasMdbx ||
          tip.stateMaskingActive === true ||
          typeof tip.persistedBlock !== "number" ||
          !Number.isSafeInteger(tip.persistedBlock) ||
          tip.persistedBlock <= 0
        ) {
          return false;
        }
        const persistedBlock = tip.persistedBlock;
        if (parentNumber >= persistedBlock) return false;
        const depth = persistedBlock - parentNumber;
        if (depth > depthCap) return false;

        const tipHashExpected =
          typeof tip.tipBlockHash === "string" && HEX_B256_RE.test(tip.tipBlockHash.trim())
            ? tip.tipBlockHash.trim().toLowerCase()
            : null;

        interface VerifiedBlockHeader {
          readonly blockNumber: number;
          readonly blockHash: string;
          readonly parentHash: string;
          readonly txHashes: readonly string[];
          readonly alreadyPushed: boolean;
        }

        // Phase 1: Walk & cryptographically verify the full contiguous header chain
        // persistedBlock -> parentNumber + 1 -> parentHash AND collect canonical tx hashes
        // BEFORE running any heavy traces.
        const chainTopDown: VerifiedBlockHeader[] = [];
        let expectedHash: string | null = tipHashExpected;

        for (let b = persistedBlock; b > parentNumber; b--) {
          if (expectedHash !== null) {
            const cached = this.pushedUnwindBlocks.get(expectedHash);
            if (cached && cached.blockNumber === b) {
              chainTopDown.push({
                blockNumber: b,
                blockHash: expectedHash,
                parentHash: cached.parentHash,
                txHashes: [],
                alreadyPushed: true,
              });
              expectedHash = cached.parentHash;
              continue;
            }
          }

          const blk = await this.callLoopbackJsonRpc<{
            readonly number?: string;
            readonly hash?: string;
            readonly parentHash?: string;
            readonly transactions?: unknown;
          }>("eth_getBlockByNumber", [`0x${b.toString(16)}`, false]);
          if (
            !blk ||
            typeof blk.number !== "string" ||
            Number(blk.number) !== b ||
            typeof blk.hash !== "string" ||
            typeof blk.parentHash !== "string" ||
            !HEX_B256_RE.test(blk.hash) ||
            !HEX_B256_RE.test(blk.parentHash) ||
            !Array.isArray(blk.transactions)
          ) {
            return false;
          }
          const txHashes: string[] = new Array(blk.transactions.length);
          for (let t = 0; t < blk.transactions.length; t++) {
            const txHash = blk.transactions[t];
            if (typeof txHash !== "string" || !HEX_B256_RE.test(txHash.trim())) {
              return false;
            }
            txHashes[t] = txHash.trim().toLowerCase();
          }
          const bHash = blk.hash.toLowerCase();
          const bParent = blk.parentHash.toLowerCase();
          if (expectedHash !== null && bHash !== expectedHash) {
            return false;
          }
          const cached = this.pushedUnwindBlocks.get(bHash);
          const alreadyPushed = Boolean(
            cached && cached.blockNumber === b && cached.parentHash === bParent,
          );
          chainTopDown.push({
            blockNumber: b,
            blockHash: bHash,
            parentHash: bParent,
            txHashes,
            alreadyPushed,
          });
          expectedHash = bParent;
        }

        // Strict anchor check: block(parentNumber + 1).parentHash MUST match parentHash.
        if (expectedHash !== normParentHash) {
          return false;
        }

        // Phase 2: Fetch hash-pinned prestateTracer(diffMode:true) for missing blocks only
        // (using debug_traceBlockByHash on the verified blockHash eliminates header->trace TOCTOU races).
        const pushFn = this.engine?.pushBlockPrestateUnwind?.bind(this.engine);
        if (!pushFn) return false;

        for (let i = chainTopDown.length - 1; i >= 0; i--) {
          const item = chainTopDown[i]!;
          if (item.alreadyPushed) continue;
          const traces = await this.callLoopbackJsonRpc<readonly MdbxPrestateTxTraceEntry[]>(
            "debug_traceBlockByHash",
            [
              item.blockHash,
              {
                tracer: "prestateTracer",
                tracerConfig: { diffMode: true },
              },
            ],
          );
          if (!Array.isArray(traces) || traces.length !== item.txHashes.length) return false;
          const payload = parsePrestateBlockDiffToUnwindPayload(
            item.blockNumber,
            item.blockHash,
            item.parentHash,
            traces,
            item.txHashes,
          );
          if (payload === null) return false;
          const pushed = pushFn(JSON.stringify(payload));
          if (!pushed) return false;
          this.recordPushedUnwindBlock(item.blockHash, item.blockNumber, item.parentHash);
          this.historicalUnwindBlocksPushed++;
        }

        return true;
      } catch {
        return false;
      }
    })();

    const flight = {
      parentNumber,
      parentHash: normParentHash,
      maxDepth: depthCap,
      promise: run,
    };
    this.unwindInFlight = flight;
    void run.finally(() => {
      if (this.unwindInFlight === flight) {
        this.unwindInFlight = null;
      }
    });

    const wait = await awaitPromiseWithWaitBudget(run, callerSignal, callerDeadlineAtMs);
    return wait.settled ? wait.value : false;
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
    readonly signal?: AbortSignal;
  }): Promise<MdbxR2Result> {
    if (!this.engine) {
      this.r2Fallbacks++;
      const reason = this.openError ?? "bridge-unavailable";
      this.lastFallbackReason = reason;
      return { kind: "fallback", reason };
    }
    const absoluteDeadlineAtMs =
      input.deadlineMsFromNow !== undefined && Number.isFinite(input.deadlineMsFromNow)
        ? Date.now() + Math.max(0, input.deadlineMsFromNow)
        : undefined;
    const initialBudget = this.checkDispatchBudget(input.signal, absoluteDeadlineAtMs);
    if (!initialBudget.ok) {
      this.r2Fallbacks++;
      this.lastFallbackReason = initialBudget.reason;
      return { kind: "fallback", reason: initialBudget.reason };
    }
    if (input.parentNumber !== undefined) {
      this.setBlockHead(input.parentNumber, input.parentHash);
    }
    const targetEnvNorm = {
      ...input.targetEnv,
      feeRecipient: input.targetEnv.feeRecipient.toLowerCase(),
      excessBlobGas: input.targetEnv.excessBlobGas ?? 0,
    };
    const executeOnce = async (remainingDeadlineMs?: number): Promise<MdbxR2Result> => {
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
            ...(remainingDeadlineMs !== undefined
              ? { deadlineMsFromNow: remainingDeadlineMs }
              : {}),
            omitIds: true,
          },
          { hexBytesCache: this.hexBytesCache, overridesCache: this.overridesCache },
        );
        const respBuf = await this.engine!.executeR2ProbesBinAsync!(reqBuf);
        const decoded = decodeMdbxR2RespBin(respBuf, envelopeIds);
        if (!decoded.ok) {
          const reason = decoded.fallbackReason ?? "r2-mdbx-rejected";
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

      const raw = await this.engine!.executeR2ProbesAsync(
        JSON.stringify({
          chainId: input.chainId ?? 1,
          parentHash: input.parentHash.toLowerCase(),
          targetEnv: targetEnvNorm,
          requiredCodeBundleIds: input.requiredCodeBundleIds ?? [],
          sharedStateOverrides: input.sharedStateOverrides ?? [],
          envelopes: input.envelopes,
          ...(input.maxThreads !== undefined ? { maxThreads: input.maxThreads } : {}),
          ...(remainingDeadlineMs !== undefined
            ? { deadlineMsFromNow: remainingDeadlineMs }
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
        const reason = parsed.fallbackReason ?? "r2-mdbx-rejected";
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
    };

    try {
      let result = await executeOnce(initialBudget.remainingDeadlineMs);
      if (
        result.kind === "fallback" &&
        result.staleTip === true &&
        !result.stateMaskingActive &&
        input.parentNumber !== undefined &&
        this.historicalUnwindEnabled
      ) {
        const preUnwindBudget = this.checkDispatchBudget(input.signal, absoluteDeadlineAtMs);
        if (!preUnwindBudget.ok) {
          result = { kind: "fallback", reason: preUnwindBudget.reason };
        } else {
          const unwound = await this.ensureHistoricalUnwindForParent(
            input.parentNumber,
            input.parentHash,
            this.historicalUnwindMaxDepth,
            { signal: input.signal, absoluteDeadlineAtMs },
          );
          const postUnwindBudget = this.checkDispatchBudget(input.signal, absoluteDeadlineAtMs);
          if (!postUnwindBudget.ok) {
            result = { kind: "fallback", reason: postUnwindBudget.reason };
          } else if (unwound) {
            result = await executeOnce(postUnwindBudget.remainingDeadlineMs);
            if (result.kind === "executed") {
              this.historicalUnwindRetryHits++;
            }
          }
        }
      }
      if (result.kind === "fallback") {
        this.r2Fallbacks++;
        this.lastFallbackReason = result.reason;
      }
      return result;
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
    readonly signal?: AbortSignal;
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
    const absoluteDeadlineAtMs =
      input.deadlineMsFromNow !== undefined && Number.isFinite(input.deadlineMsFromNow)
        ? Date.now() + Math.max(0, input.deadlineMsFromNow)
        : undefined;
    const initialBudget = this.checkDispatchBudget(input.signal, absoluteDeadlineAtMs);
    if (!initialBudget.ok) {
      this.r3aFallbacks++;
      this.lastFallbackReason = initialBudget.reason;
      return { kind: "fallback", reason: initialBudget.reason };
    }
    if (input.parentNumber !== undefined) {
      this.setBlockHead(input.parentNumber, input.parentHash);
    }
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
    const executeOnce = async (remainingDeadlineMs?: number): Promise<MdbxR3aResult> => {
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
            ...(remainingDeadlineMs !== undefined
              ? { deadlineMsFromNow: remainingDeadlineMs }
              : {}),
            ...(twoStageNorm !== undefined ? { twoStage: twoStageNorm } : {}),
            omitIds: true,
          },
          { hexBytesCache: this.hexBytesCache, overridesCache: this.overridesCache },
        );
        const respBuf = await binFn(reqBuf);
        const decoded = decodeMdbxR3aRespBin(respBuf, cycleIds);
        if (!decoded.ok) {
          const reason = decoded.fallbackReason ?? "r3a-mdbx-rejected";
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
          ...(remainingDeadlineMs !== undefined
            ? { deadlineMsFromNow: remainingDeadlineMs }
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
        const reason = parsed.fallbackReason ?? "r3a-mdbx-rejected";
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
    };

    try {
      let result = await executeOnce(initialBudget.remainingDeadlineMs);
      if (
        result.kind === "fallback" &&
        result.staleTip === true &&
        !result.stateMaskingActive &&
        input.parentNumber !== undefined &&
        this.historicalUnwindEnabled
      ) {
        const preUnwindBudget = this.checkDispatchBudget(input.signal, absoluteDeadlineAtMs);
        if (!preUnwindBudget.ok) {
          result = { kind: "fallback", reason: preUnwindBudget.reason };
        } else {
          const unwound = await this.ensureHistoricalUnwindForParent(
            input.parentNumber,
            input.parentHash,
            this.historicalUnwindMaxDepth,
            { signal: input.signal, absoluteDeadlineAtMs },
          );
          const postUnwindBudget = this.checkDispatchBudget(input.signal, absoluteDeadlineAtMs);
          if (!postUnwindBudget.ok) {
            result = { kind: "fallback", reason: postUnwindBudget.reason };
          } else if (unwound) {
            result = await executeOnce(postUnwindBudget.remainingDeadlineMs);
            if (result.kind === "executed") {
              this.historicalUnwindRetryHits++;
            }
          }
        }
      }
      if (result.kind === "fallback") {
        this.r3aFallbacks++;
        this.lastFallbackReason = result.reason;
      }
      return result;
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
    readonly skipWitness?: boolean;
    readonly touchedAccountsAware?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<MdbxDirtyEdgeBatchResult> {
    if (!this.engine) {
      this.blockPricingFallbacks++;
      const reason = this.openError ?? "bridge-unavailable";
      this.lastFallbackReason = reason;
      return { kind: "fallback", reason };
    }
    const absoluteDeadlineAtMs =
      input.deadlineMsFromNow !== undefined && Number.isFinite(input.deadlineMsFromNow)
        ? Date.now() + Math.max(0, input.deadlineMsFromNow)
        : undefined;
    const initialBudget = this.checkDispatchBudget(input.signal, absoluteDeadlineAtMs);
    if (!initialBudget.ok) {
      this.blockPricingFallbacks++;
      this.lastFallbackReason = initialBudget.reason;
      return { kind: "fallback", reason: initialBudget.reason };
    }
    if (input.parentNumber !== undefined) {
      this.setBlockHead(input.parentNumber, input.parentHash);
    }
    const targetEnvNorm = {
      ...input.targetEnv,
      feeRecipient: input.targetEnv.feeRecipient.toLowerCase(),
      excessBlobGas: input.targetEnv.excessBlobGas ?? 0,
    };
    const executeOnce = async (remainingDeadlineMs?: number): Promise<MdbxDirtyEdgeBatchResult> => {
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
            ...(remainingDeadlineMs !== undefined
              ? { deadlineMsFromNow: remainingDeadlineMs }
              : {}),
            ...(input.skipWitness === true ? { skipWitness: true } : {}),
            ...(input.touchedAccountsAware === true ? { touchedAccountsAware: true } : {}),
            omitIds: true,
          },
          { hexBytesCache: this.hexBytesCache, overridesCache: this.overridesCache },
        );
        const respBuf = await this.engine!.priceDirtyEdgesParallelBinAsync!(reqBuf);
        const decoded = decodeMdbxDirtyEdgeRespBin(respBuf, edgeIds);
        if (!decoded.ok) {
          const reason = decoded.fallbackReason ?? "block-pricing-mdbx-rejected";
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

      const raw = await this.engine!.priceDirtyEdgesParallelAsync(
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
          ...(remainingDeadlineMs !== undefined
            ? { deadlineMsFromNow: remainingDeadlineMs }
            : {}),
          ...(input.skipWitness === true ? { skipWitness: true } : {}),
          ...(input.touchedAccountsAware === true ? { touchedAccountsAware: true } : {}),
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
        const reason = parsed.fallbackReason ?? "block-pricing-mdbx-rejected";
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
    };

    try {
      let result = await executeOnce(initialBudget.remainingDeadlineMs);
      if (
        result.kind === "fallback" &&
        result.staleTip === true &&
        !result.stateMaskingActive &&
        input.parentNumber !== undefined &&
        this.historicalUnwindEnabled
      ) {
        const preUnwindBudget = this.checkDispatchBudget(input.signal, absoluteDeadlineAtMs);
        if (!preUnwindBudget.ok) {
          result = { kind: "fallback", reason: preUnwindBudget.reason };
        } else {
          const unwound = await this.ensureHistoricalUnwindForParent(
            input.parentNumber,
            input.parentHash,
            this.historicalUnwindMaxDepth,
            { signal: input.signal, absoluteDeadlineAtMs },
          );
          const postUnwindBudget = this.checkDispatchBudget(input.signal, absoluteDeadlineAtMs);
          if (!postUnwindBudget.ok) {
            result = { kind: "fallback", reason: postUnwindBudget.reason };
          } else if (unwound) {
            result = await executeOnce(postUnwindBudget.remainingDeadlineMs);
            if (result.kind === "executed") {
              this.historicalUnwindRetryHits++;
            }
          }
        }
      }
      if (result.kind === "fallback") {
        this.blockPricingFallbacks++;
        this.lastFallbackReason = result.reason;
      }
      return result;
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
  const rawRpcUrl = (env.MAINNET_RPC_URL ?? "").trim();
  const historicalUnwindEnabled = isMdbxHistoricalUnwindEnabled(env);
  const key = `${path}:${maxThreads}:${rawRpcUrl}:${historicalUnwindEnabled ? "1" : "0"}`;
  if (sharedBridge !== undefined && sharedBridgeKey === key) {
    return sharedBridge;
  }
  sharedBridgeKey = key;
  const bridge = new RustRevmStateBridge({
    mdbxPath: path,
    maxThreads,
    rpcUrl: rawRpcUrl,
    historicalUnwindEnabled,
  });
  sharedBridge = bridge.available ? bridge : null;
  return sharedBridge;
}

export function resetConfiguredRustRevmStateBridgeForTests(): void {
  sharedBridge = undefined;
  sharedBridgeKey = "";
}

let cachedNativeReceiptAndSeatAddon: NativeReceiptAndSeatAddonExports | undefined;

function loadNativeReceiptAndSeatAddon(): NativeReceiptAndSeatAddonExports {
  if (cachedNativeReceiptAndSeatAddon) return cachedNativeReceiptAndSeatAddon;
  verifyRustEnumerationArtifact();
  const req = createRequire(import.meta.url);
  cachedNativeReceiptAndSeatAddon = req(RUST_ENUMERATOR_BINARY) as NativeReceiptAndSeatAddonExports;
  return cachedNativeReceiptAndSeatAddon;
}

export interface DecodedRuntimeHopFailedNative {
  readonly hop: bigint;
  readonly callTarget: string;
  readonly flowHash: string;
  readonly reason: string;
}

export function decodeRuntimeHopFailedNative(
  rawHex: string,
  keyHex: string,
  requireZeroHop = false,
): DecodedRuntimeHopFailedNative | null {
  const addon = loadNativeReceiptAndSeatAddon();
  if (typeof addon.decodeRuntimeHopFailed !== "function") {
    throw new Error("Rust addon missing decodeRuntimeHopFailed; run npm run build:enumerator");
  }
  const out = addon.decodeRuntimeHopFailed(rawHex, keyHex, requireZeroHop);
  if (!out) return null;
  return {
    hop: BigInt(out.hop),
    callTarget: out.callTarget,
    flowHash: out.flowHash,
    reason: out.reason,
  };
}

export function decodeStartupPrefixFailureNative(
  rawHex: string,
  errorData: string | undefined,
  keyHex: string,
  diagnosticFlowHashes: readonly string[],
  legsLen: number,
): { readonly hop: number; readonly callTarget: string; readonly reason: string } | undefined {
  const addon = loadNativeReceiptAndSeatAddon();
  if (typeof addon.decodeStartupPrefixFailure !== "function") {
    throw new Error("Rust addon missing decodeStartupPrefixFailure; run npm run build:enumerator");
  }
  const out = addon.decodeStartupPrefixFailure(
    rawHex,
    errorData ?? null,
    keyHex,
    [...diagnosticFlowHashes],
    legsLen,
  );
  if (!out) return undefined;
  return { hop: out.hop, callTarget: out.callTarget, reason: out.reason };
}

export function decodeStartupPrefixReceiptsNative(
  logs: Array<{ address: string; topics: string[]; data: string }>,
  recorderHex: string,
  expectedAmount: bigint,
  fundingContext: number,
  legsLen: number,
): ReadonlyArray<{
  readonly hop: number;
  readonly amountIn: bigint;
  readonly amountSpent: bigint;
  readonly amountOut: bigint;
}> {
  const addon = loadNativeReceiptAndSeatAddon();
  if (typeof addon.decodeStartupPrefixReceipts !== "function") {
    throw new Error("Rust addon missing decodeStartupPrefixReceipts; run npm run build:enumerator");
  }
  const out = addon.decodeStartupPrefixReceipts(
    logs,
    recorderHex,
    expectedAmount.toString(),
    fundingContext,
    legsLen,
  );
  return Object.freeze(
    out.map((r) =>
      Object.freeze({
        hop: r.hop,
        amountIn: BigInt(r.amountIn),
        amountSpent: BigInt(r.amountSpent),
        amountOut: BigInt(r.amountOut),
      }),
    ),
  );
}

export function decodeNodeProgramQuoteReceiptNative(
  dataHex: string,
  keyHex: string,
  recorderHex: string,
  flowHashHex: string,
  expectedTagHex: string,
  observationCount: number,
  outputWords?: number,
): { readonly before: bigint[]; readonly after: bigint[]; readonly output?: string } {
  const addon = loadNativeReceiptAndSeatAddon();
  if (typeof addon.decodeNodeProgramQuoteReceipt !== "function") {
    throw new Error("Rust addon missing decodeNodeProgramQuoteReceipt; run npm run build:enumerator");
  }
  const out = addon.decodeNodeProgramQuoteReceipt(
    dataHex,
    keyHex,
    recorderHex,
    flowHashHex,
    expectedTagHex,
    observationCount,
    outputWords ?? null,
  );
  return {
    before: out.before.map((v) => BigInt(v)),
    after: out.after.map((v) => BigInt(v)),
    ...(out.output !== undefined && out.output !== null ? { output: out.output } : {}),
  };
}

export function canonicalCycleRouteKeyNative(edgeIds: readonly string[]): string {
  const addon = loadNativeReceiptAndSeatAddon();
  if (typeof addon.canonicalCycleRouteKey !== "function") {
    throw new Error("Rust addon missing canonicalCycleRouteKey; run npm run build:enumerator");
  }
  return addon.canonicalCycleRouteKey([...edgeIds]);
}

export interface NativeR3aSeatCandidateInput {
  readonly edgeIds: readonly string[];
  readonly poolSetKey?: string;
  readonly spreadBps: number;
  readonly capacityWeth?: string;
  readonly preFilterReason?: string;
}

export interface NativeR3aSeatSelectionInput {
  readonly candidates: readonly NativeR3aSeatCandidateInput[];
  readonly maxCycles: number;
  readonly distinctScanCap?: number;
  readonly hasCapacity?: boolean;
  readonly incumbentRouteKeys?: readonly string[];
  readonly synthesizedIncumbent?: NativeR3aSeatCandidateInput;
}

export interface NativeR3aSeatSelectionOutput {
  readonly selectedIndices: readonly number[];
  readonly distinctPoolCount: number;
  readonly filterReasons: ReadonlyArray<string | null>;
}

export function selectR3aSeatsNative(
  input: NativeR3aSeatSelectionInput,
): NativeR3aSeatSelectionOutput {
  const addon = loadNativeReceiptAndSeatAddon();
  const selectFn = addon.selectR3ASeats ?? addon.selectR3aSeats;
  if (typeof selectFn !== "function") {
    throw new Error("Rust addon missing selectR3ASeats; run npm run build:enumerator");
  }
  return selectFn({
    candidates: input.candidates.map((c) => ({
      edgeIds: [...c.edgeIds],
      ...(c.poolSetKey !== undefined ? { poolSetKey: c.poolSetKey } : {}),
      spreadBps: c.spreadBps,
      ...(c.capacityWeth !== undefined ? { capacityWeth: c.capacityWeth } : {}),
      ...(c.preFilterReason !== undefined ? { preFilterReason: c.preFilterReason } : {}),
    })),
    maxCycles: input.maxCycles,
    ...(input.distinctScanCap !== undefined ? { distinctScanCap: input.distinctScanCap } : {}),
    ...(input.hasCapacity !== undefined ? { hasCapacity: input.hasCapacity } : {}),
    ...(input.incumbentRouteKeys !== undefined
      ? { incumbentRouteKeys: [...input.incumbentRouteKeys] }
      : {}),
    ...(input.synthesizedIncumbent !== undefined
      ? {
          synthesizedIncumbent: {
            edgeIds: [...input.synthesizedIncumbent.edgeIds],
            ...(input.synthesizedIncumbent.poolSetKey !== undefined
              ? { poolSetKey: input.synthesizedIncumbent.poolSetKey }
              : {}),
            spreadBps: input.synthesizedIncumbent.spreadBps,
            ...(input.synthesizedIncumbent.capacityWeth !== undefined
              ? { capacityWeth: input.synthesizedIncumbent.capacityWeth }
              : {}),
            ...(input.synthesizedIncumbent.preFilterReason !== undefined
              ? { preFilterReason: input.synthesizedIncumbent.preFilterReason }
              : {}),
          },
        }
      : {}),
  });
}

// ============================================================================
// Wave C v1.5 Sole TS<->Rust Bridge (StateStreamRuntime + Pure-Rust ABI/Journal)
// ============================================================================

export type DecodedSolidityRevert =
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "panic"; readonly panicCode: string };

export interface RevertedRuntimeHopCallFrame {
  readonly type?: string;
  readonly from?: string;
  readonly to?: string;
  readonly input?: string;
  readonly output?: string;
  readonly error?: string;
  readonly gasUsed?: string;
  readonly calls?: readonly RevertedRuntimeHopCallFrame[];
}

export interface RevertedRuntimeHopPlanNode {
  readonly adapterId: string;
  readonly amount: bigint | string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly legsJson?: string | null;
  readonly children: readonly RevertedRuntimeHopPlanNode[];
}

export interface RevertedRuntimeHopPlan {
  readonly root: RevertedRuntimeHopPlanNode;
  readonly flashAmount: bigint | string;
}

export interface RevertedRuntimeHopEdge {
  readonly target: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
}

export type RevertedRuntimeHopInput =
  | {
      readonly plan: RevertedRuntimeHopPlan;
      readonly edges: readonly RevertedRuntimeHopEdge[];
      readonly trace: RevertedRuntimeHopCallFrame;
      readonly executor: string;
    }
  | {
      readonly planJson: string;
      readonly edgesJson: string;
      readonly traceJson: string;
      readonly executor: string;
    };

export interface NativeStateStreamRuntimeRaw {
  setCallbacks?(
    onProfitOrRfqHandoff?: ((...args: unknown[]) => void) | null,
    onCompileColdRoutes?: ((...args: unknown[]) => void) | null,
    onRevoke?: ((...args: unknown[]) => void) | null,
  ): void;
  setCustomTlsCaPem?(pem?: string | null): boolean;
  start(
    onProfitOrRfqHandoff?: ((...args: unknown[]) => void) | null,
    onCompileColdRoutes?: ((...args: unknown[]) => void) | null,
    onRevoke?: ((...args: unknown[]) => void) | null,
  ): boolean;
  stop(): string;
  stopIngestion?(): boolean | string;
  closeJournal?(): string;
  pendingTsfnCallbacks?(): number;
  recordShutdownDrainGap?(droppedCount: number, reason: string): void;
  invalidateExecutionContext(reqJson: string): string;
  getForceRefreshEdgeIds(): string;
  commitBlockState(reqJson: string, jointSession?: unknown | null): string;
  swapJointSession(reqJson: string, jointSession: unknown): boolean;
  registerCompiledTemplates(templatesJson: string): number;
  registerPropAmmR2ProbesJson?(probesJson: string): number;
  registerPropAmmR2Probes?(probesJson: string): number;
  registerBaseSingleLegProbesJson?(probesJson: string): number;
  registerBaseSingleLegProbes?(probesJson: string): number;
  lookupCompiledTemplateJson?(keyJson: string): string;
  lookupCompiledTemplate?(keyJson: string): string;
  validateQuoteDependencies(reqJson: string): string;
  recordSubmittedSnapshot(reqJson: string): boolean;
  restoreOrClearActiveSubmitted?(reqJson: string): boolean;
  restoreOrClearActiveSubmittedJson?(reqJson: string): boolean;
  recordFrameDisposition?(reqJson: string): boolean;
  recordLifecycleDisposition?(reqJson: string): boolean;
  clearActiveSubmittedBundle(
    streamNameOrJson: string,
    targetBlock?: number | null,
    cancelGen?: number | null,
    reason?: string | null,
  ): boolean;
  getFreshBlockPropAmmOverlays(queryJson: string): string;
  resolvePropAmmVenueKeysForEdges?(streamName: string, edgeIds: string[]): string[];
  clearPropAmmOverlay(streamName?: string | null): boolean;
  getJournalMetrics(): string;
  getConnectionFlags?(): string;
  runtimeStats?(optionsJson?: string | null): string;
  ingestFramePayload?(streamName: string, rawJson: string, receivedAtMs: number): string;
  notifyStreamConnectivity?(
    streamName: string,
    connected: boolean,
    reason?: string | null,
    nowMs?: number | null,
  ): string;
  replayFramesFromJournal(reqJson: string): string;
  replayBlockFramesBin?(payload: Buffer): string;
  evaluateFrameSyncForParity(reqJson: string): string;
  readProfitBalanceJson?(reqJson: string): string | null;
  readProfitBalance?(reqJson: string): string | null;
}

export type NativeStateStreamRuntimeCtor = new (
  configJson: string,
  revmEngine?: NativeMdbxRevmEngine | null,
  flightRecorder?: unknown | null,
) => NativeStateStreamRuntimeRaw;

interface NativeWaveCAddonExports extends NativeReceiptAndSeatAddonExports {
  readonly NativeStateStreamRuntime?: NativeStateStreamRuntimeCtor;
  readonly decodeSolidityRevertHex?: (
    rawHex: string,
  ) => { readonly kind: "error" | "panic"; readonly message?: string; readonly panicCode?: string } | null;
  readonly revertedRuntimeHopNative?: (
    planJson: string,
    edgesJson: string,
    traceJson: string,
    executor: string,
  ) => number | null;
  readonly patchCycleTemplateBytes?: (
    templateBytes: Buffer,
    amountInDec: string,
    amountOffsets16: number[],
    amountOffsets32: number[],
    minReturnOffsets32?: number[] | null,
    minReturnDec?: string | null,
  ) => Buffer | null;
  readonly readStateStreamJournalSegments?: (
    firstSegmentPath: string,
    optionsJson?: string | null,
  ) => string;
  readonly replayRecordedJsonlSegments?: (
    firstSegmentPath: string,
    optionsJson?: string | null,
  ) => string;
  readonly replayBlockFramesBin?: (payload: Buffer) => string;
  readonly getStateStreamRuntimeStats?: (optionsJson?: string | null) => string;
}

let cachedWaveCAddon: NativeWaveCAddonExports | null | undefined;

function loadNativeWaveCAddon(): NativeWaveCAddonExports {
  if (cachedWaveCAddon) return cachedWaveCAddon;
  verifyRustEnumerationArtifact();
  const req = createRequire(import.meta.url);
  cachedWaveCAddon = req(RUST_ENUMERATOR_BINARY) as NativeWaveCAddonExports;
  return cachedWaveCAddon;
}

function tryLoadNativeWaveCAddon(): NativeWaveCAddonExports | null {
  if (cachedWaveCAddon !== undefined) return cachedWaveCAddon;
  try {
    return loadNativeWaveCAddon();
  } catch {
    cachedWaveCAddon = null;
    return null;
  }
}

export function hasNativeStateStreamRuntime(): boolean {
  const addon = tryLoadNativeWaveCAddon();
  return typeof addon?.NativeStateStreamRuntime === "function";
}

export function decodeSolidityRevertHex(rawHex: string): DecodedSolidityRevert | null {
  const addon = loadNativeWaveCAddon();
  if (typeof addon.decodeSolidityRevertHex !== "function") {
    throw new Error("Rust addon missing decodeSolidityRevertHex; run npm run build:enumerator");
  }
  const decoded = addon.decodeSolidityRevertHex(rawHex);
  if (!decoded) return null;
  if (decoded.kind === "error" && typeof decoded.message === "string") {
    return Object.freeze({ kind: "error", message: decoded.message });
  }
  if (decoded.kind === "panic" && typeof decoded.panicCode === "string") {
    return Object.freeze({ kind: "panic", panicCode: decoded.panicCode });
  }
  return null;
}

function serializeRevertPlanNode(node: RevertedRuntimeHopPlanNode): Record<string, unknown> {
  const legsRaw =
    typeof node.legsJson === "string"
      ? node.legsJson
      : typeof node.params?.legs === "string"
        ? node.params.legs
        : null;
  return {
    adapterId: node.adapterId,
    amount: typeof node.amount === "bigint" ? node.amount.toString() : String(node.amount),
    legsJson: legsRaw,
    children: node.children.map(serializeRevertPlanNode),
  };
}

function serializeRevertCallFrame(frame: RevertedRuntimeHopCallFrame): Record<string, unknown> {
  return {
    ...(frame.type !== undefined ? { type: frame.type } : {}),
    ...(frame.from !== undefined ? { from: frame.from } : {}),
    ...(frame.to !== undefined ? { to: frame.to } : {}),
    ...(frame.input !== undefined ? { input: frame.input } : {}),
    ...(frame.output !== undefined ? { output: frame.output } : {}),
    ...(frame.error !== undefined ? { error: frame.error } : {}),
    calls: Array.isArray(frame.calls) ? frame.calls.map(serializeRevertCallFrame) : [],
  };
}

export function revertedRuntimeHopNative(input: RevertedRuntimeHopInput): number | null {
  const addon = loadNativeWaveCAddon();
  if (typeof addon.revertedRuntimeHopNative !== "function") {
    throw new Error("Rust addon missing revertedRuntimeHopNative; run npm run build:enumerator");
  }
  const planJson =
    "planJson" in input
      ? input.planJson
      : JSON.stringify({
          root: serializeRevertPlanNode(input.plan.root),
          flashAmount:
            typeof input.plan.flashAmount === "bigint"
              ? input.plan.flashAmount.toString()
              : String(input.plan.flashAmount),
        });
  const edgesJson =
    "edgesJson" in input
      ? input.edgesJson
      : JSON.stringify(
          input.edges.map((e) => ({
            target: e.target,
            tokenIn: e.tokenIn,
            tokenOut: e.tokenOut,
          })),
        );
  const traceJson =
    "traceJson" in input
      ? input.traceJson
      : JSON.stringify(serializeRevertCallFrame(input.trace));
  const out = addon.revertedRuntimeHopNative(planJson, edgesJson, traceJson, input.executor);
  return typeof out === "number" && Number.isSafeInteger(out) && out >= 0 ? out : null;
}

export function patchCycleTemplateBytesNative(input: {
  readonly templateBytes: Uint8Array | Buffer;
  readonly amountIn: bigint | string;
  readonly amountOffsets16: readonly number[];
  readonly amountOffsets32: readonly number[];
  readonly minReturnOffsets32?: readonly number[];
  readonly minReturn?: bigint | string;
}): Uint8Array | null {
  const addon = loadNativeWaveCAddon();
  if (typeof addon.patchCycleTemplateBytes !== "function") {
    throw new Error("Rust addon missing patchCycleTemplateBytes; run npm run build:enumerator");
  }
  const buf = Buffer.isBuffer(input.templateBytes)
    ? input.templateBytes
    : Buffer.from(
        input.templateBytes.buffer,
        input.templateBytes.byteOffset,
        input.templateBytes.byteLength,
      );
  const amountInDec =
    typeof input.amountIn === "bigint" ? input.amountIn.toString() : String(input.amountIn);
  const minReturnDec =
    input.minReturn !== undefined
      ? typeof input.minReturn === "bigint"
        ? input.minReturn.toString()
        : String(input.minReturn)
      : null;
  const out = addon.patchCycleTemplateBytes(
    buf,
    amountInDec,
    [...input.amountOffsets16],
    [...input.amountOffsets32],
    input.minReturnOffsets32 ? [...input.minReturnOffsets32] : null,
    minReturnDec,
  );
  return out ? new Uint8Array(out.buffer, out.byteOffset, out.byteLength) : null;
}

export function readStateStreamJournalSegmentsNative(
  firstSegmentPath: string,
  options?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const addon = loadNativeWaveCAddon();
  if (typeof addon.readStateStreamJournalSegments !== "function") {
    throw new Error(
      "Rust addon missing readStateStreamJournalSegments; run npm run build:enumerator",
    );
  }
  const raw = addon.readStateStreamJournalSegments(
    firstSegmentPath,
    options !== undefined ? JSON.stringify(options) : null,
  );
  return JSON.parse(raw) as Record<string, unknown>;
}

export function replayRecordedJsonlSegmentsNative(
  firstSegmentPath: string,
  options?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const addon = loadNativeWaveCAddon();
  if (typeof addon.replayRecordedJsonlSegments !== "function") {
    throw new Error(
      "Rust addon missing replayRecordedJsonlSegments; run npm run build:enumerator",
    );
  }
  const raw = addon.replayRecordedJsonlSegments(
    firstSegmentPath,
    options !== undefined ? JSON.stringify(options) : null,
  );
  return JSON.parse(raw) as Record<string, unknown>;
}

export function replayBlockFramesBinNative(
  payload: Buffer | Uint8Array,
): Record<string, unknown> {
  const addon = loadNativeWaveCAddon();
  if (typeof addon.replayBlockFramesBin !== "function") {
    throw new Error("Rust addon missing replayBlockFramesBin; run npm run build:enumerator");
  }
  const buf = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  return JSON.parse(addon.replayBlockFramesBin(buf)) as Record<string, unknown>;
}

export function getStateStreamRuntimeStatsNative(
  options?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const addon = loadNativeWaveCAddon();
  if (typeof addon.getStateStreamRuntimeStats !== "function") {
    throw new Error("Rust addon missing getStateStreamRuntimeStats; run npm run build:enumerator");
  }
  return JSON.parse(
    addon.getStateStreamRuntimeStats(options !== undefined ? JSON.stringify(options) : null),
  ) as Record<string, unknown>;
}

export interface BlockEdgeTopologyEntryWire {
  readonly edgeId: string;
  readonly instanceKey: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly resources?: readonly string[];
  readonly conflictResources?: readonly string[];
  readonly depthScore?: number;
  readonly leavesStandingPosition?: boolean;
  readonly conversion?: boolean;
  readonly isDynamicRfq?: boolean;
  readonly slotIndex?: number;
  readonly baseAmountInRaw?: string;
  readonly baseAmountOutRaw?: string;
}

/**
 * Extended `CommitBlockStateRequest` carrying optional flattened graph/compiler metadata
 * matching Rust `BlockGraphMetadata` (`hot_pipeline.rs`).
 */
export interface CommitBlockStateRequestWithGraphMeta extends CommitBlockStateRequest {
  readonly compilerAuthorityEpoch?: number;
  readonly edgeSlotMap?: Readonly<Record<string, number>>;
  readonly edgeTopology?: readonly BlockEdgeTopologyEntryWire[];
  readonly fundingTokens?: readonly number[];
  readonly dynamicRfqEdgeIds?: readonly string[];
  readonly publicQuoteEdgeIds?: readonly string[];
  readonly initialDisabledEdgeIds?: readonly string[];
  readonly baseSingleLegProbes?: readonly PropAmmR2ProbeSpec[];
  readonly baseProbeSharedOverrides?: readonly HotInternalAccountOverrideWire[];
  readonly maxHops?: number;
  readonly minSpreadBps?: number;
  readonly allowRepeatedPools?: boolean;
  readonly allowRepeatedTokens?: boolean;
  readonly allowProtocolRepeats?: boolean;
  readonly prefixPruningEnabled?: boolean;
  readonly maxPrefixDrawdownBps?: number;
  readonly hopTokensPerStep?: number;
  readonly cleanBlocksToEvict?: number;
  readonly isIncremental?: boolean;
}

export interface NativeCompiledCycleTemplateWire {
  readonly cacheable?: boolean;
  readonly routeKey?: string;
  readonly rotatedEdgeIds: readonly string[];
  readonly templateBytesHex: string;
  readonly amountOffsets16?: readonly number[];
  readonly amountOffsets?: readonly number[];
  readonly minReturnOffsets?: readonly number[];
  readonly maxAmountIn?: string;
  readonly maxFlashAmount?: string;
  readonly patchOffsets16?: readonly number[];
  readonly patchOffsets32?: readonly number[];
  readonly minReturnOffsets32?: readonly number[];
  readonly legVersions: readonly string[];
  readonly compilerAuthorityEpoch: number;
  readonly maxAmountInWei?: string;
  readonly maxFlashAmountWei?: string;
  readonly maxFlashAmountWeth?: string;
  readonly profitToken: string;
  readonly flashToken: string;
  readonly tailConversionEdgeId?: string;
  readonly profitToWethNum?: string;
  readonly profitToWethDen?: string;
  readonly fundingSource: string;
  readonly fundingId?: string;
  readonly actionAdapterId: string;
  readonly adapterTag?: string;
  readonly executionAdapter: string;
  readonly blockIdentity: string;
  readonly leavesStandingPosition: boolean;
  readonly dynamicSignedOrUnsupported: boolean;
  readonly fallbackReason?: string;
  readonly preBalanceSlot?: string;
}

export interface RecordSubmittedSnapshotRequest {
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly seq: number;
  readonly targetBlock: number;
  readonly parentBlock: number;
  readonly parentBlockHash: string;
  readonly logicalReplacementUuid: string;
  readonly cancelGen: number;
  readonly quoteExpiryMs: number;
  readonly pinnedVenueKeys: readonly string[];
  readonly pinnedVenueVersions?: ReadonlyArray<readonly [string, number]>;
  readonly sharedStateVersions?: ReadonlyArray<readonly [string, number]>;
  readonly edgeIds: readonly string[];
  readonly submissionId?: string;
  readonly signalId?: string;
  readonly wave?: number;
  readonly revision?: number | null;
  readonly disposition?: string;
  readonly firstWaveReadyAtMs?: number;
  readonly winningWave?: Readonly<Record<string, unknown>> | null;
  readonly builderResponse?: Readonly<Record<string, unknown>>;
}

export interface RestoreActiveSubmittedRequest {
  readonly streamName: string;
  readonly targetBlock: number;
  readonly active: RecordSubmittedSnapshotRequest | null;
}

export interface RecordFrameDispositionRequest {
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly seq: number;
  readonly targetBlock?: number | null;
  readonly parentBlock?: number | null;
  readonly parentBlockHash?: string | null;
  readonly lifecycleOutcome: string;
  readonly reason?: string;
  readonly evalOutcome?: string;
  readonly evalMs?: number;
  readonly receivedAtMs?: number;
  readonly recordedAtMs?: number;
  readonly firstWaveReadyAtMs?: number;
  readonly submissionId?: string;
  readonly signalId?: string;
  readonly wave?: number;
  readonly revision?: number | null;
  readonly disposition?: string;
  readonly winningWave?: Readonly<Record<string, unknown>> | null;
  readonly builderResponse?: Readonly<Record<string, unknown>>;
  readonly dynamicRfqCycleExecutions?: readonly Readonly<Record<string, unknown>>[];
  readonly mergedRfqCycleExecutions?: readonly Readonly<Record<string, unknown>>[];
}

export interface ClearActiveSubmittedBundleRequest {
  readonly streamName: string;
  readonly targetBlock?: number | null;
  readonly cancelGen?: number | null;
  readonly reason?: string | null;
}

export interface GetFreshBlockPropAmmOverlaysQuery {
  readonly streamName?: string;
  readonly headNumber: number;
  readonly headHash: string;
  readonly graphGeneration: number;
  readonly nowMs?: number;
  readonly maxAgeMs?: number;
  readonly requireTrustedMetadata?: boolean;
}

export interface NativePropAmmOverlayPayload {
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly snapshotSeq: number;
  readonly headNumber: number;
  readonly headHash: string;
  readonly targetBlock: number;
  readonly targetSlot?: number | null;
  readonly graphGeneration: number;
  readonly feeRecipient?: FeeRecipientSpecWire | string | null;
  readonly hasTrustedMetadata: boolean;
  readonly stateDiffDigest: string;
  readonly mergedStateDiff: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly quotes: ReadonlyArray<{
    readonly edgeId: string;
    readonly amountIn: string;
    readonly amountOut: string;
  }>;
  readonly disabledEdgeIds: readonly string[];
  readonly dependencyAddresses?: readonly string[];
  readonly publishedAtMs: number;
  readonly earliestExpiresAtMs: number;
  readonly activeVenueCount?: number;
  readonly venueExpiresAtMs?: Readonly<Record<string, number>>;
  readonly venueInputDigests?: Readonly<Record<string, string>>;
  readonly venueKeysByEdgeId?: Readonly<Record<string, readonly string[]>>;
}

export interface NativeStateStreamJournalMetrics {
  readonly filePath?: string;
  readonly currentSegmentIndex: number;
  readonly segmentsRotated: number;
  readonly queued: number;
  readonly queuedBytes: number;
  readonly ordinaryQueued: number;
  readonly ordinaryQueuedBytes: number;
  readonly submittedQueued: number;
  readonly submittedQueuedBytes: number;
  readonly dropped: number;
  readonly submittedDropped: number;
  readonly outerDropped?: number;
  readonly outerGapRanges?: readonly Readonly<Record<string, unknown>>[];
  readonly recordedFrames: number;
  readonly recordedUnparentedFrames: number;
  readonly recordedSubmittedFrames: number;
  readonly recordedSubmittedMarks: number;
  readonly recordedLifecycleEvents: number;
  readonly recordedKeepalives: number;
  readonly recordedConnectivity: number;
  readonly recordedPolicies: number;
  readonly recordedGapMarkers: number;
  readonly bytesWritten: number;
  readonly writeErrors: number;
  readonly hasAnyGap: boolean;
  readonly lastWriteFailed: boolean;
  readonly wroteCloseMarker: boolean;
  readonly closed: boolean;
  readonly [key: string]: unknown;
}

export interface NativeStateStreamConnectionFlags {
  readonly connected: boolean;
  readonly bomboraConnected: boolean;
  readonly titanConnected: boolean;
  readonly streams: Readonly<Record<string, boolean>>;
  readonly runtimeStats?: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

export interface NativeStateStreamStopResult {
  readonly stopped: boolean;
  readonly observedAddresses: readonly ObservedAddressRecord[];
  readonly journalMetrics?: NativeStateStreamJournalMetrics;
  readonly runtimeStats?: Readonly<Record<string, unknown>>;
}

export interface ReplayFramesFromJournalRequest {
  readonly firstSegmentPath: string;
  readonly timingMode: "wall-1x" | "event-overlap" | "sequential";
  readonly maxGapMs?: number;
  readonly evaluate?: boolean;
  readonly startSeq?: number;
  readonly endSeq?: number;
  /** Matches Rust `Option<String>` (`streamFilter`); arrays are normalized to first element. */
  readonly streamFilter?: string | readonly string[] | null;
}

export interface ReplayFramesFromJournalResult {
  readonly replayedEvents: number;
  readonly evaluatedFrames: number;
  readonly replayedFrames: number;
  readonly keepalives: number;
  readonly connectivityEvents: number;
  readonly submittedMarks: number;
  readonly profitCallbacks: number;
  readonly revokeCallbacks: number;
  readonly compileCallbacks: number;
  readonly preemptedFrames: number;
  readonly coalescedFrames: number;
  readonly completenessStatus: string;
  readonly wallElapsedMs: number;
}

export interface ParityAccountOverrideWire {
  readonly balance?: string | null;
  readonly nonce?: number | string | null;
  readonly code?: string | null;
  readonly codeHex?: string | null;
  readonly stateClear?: boolean;
}

export type EvaluateFrameSyncForParityRequest =
  | {
      readonly streamName: string;
      readonly rawJson: string;
      readonly receivedAtMs: number;
      readonly feeRecipient?: FeeRecipientSpecWire | string | null;
      readonly isReplay?: boolean;
      readonly deadlineAtMs?: number;
      readonly accountOverrides?: Readonly<Record<string, ParityAccountOverrideWire>>;
    }
  | {
      readonly streamName: string;
      readonly connectionEpoch?: number;
      readonly snapshotSeq: number;
      readonly targetBlock: number;
      readonly targetSlot?: number | null;
      readonly receivedAtMs: number;
      readonly earliestExpiresAtMs: number;
      readonly feeRecipient?: FeeRecipientSpecWire | string | null;
      readonly isReplay?: boolean;
      readonly deadlineAtMs?: number;
      readonly accountOverrides?: Readonly<Record<string, ParityAccountOverrideWire>>;
      readonly hasTrustedMetadata: boolean;
      readonly stateDiffDigest?: string;
      readonly mergedStateDiff: Readonly<Record<string, Readonly<Record<string, string>>>>;
      readonly pricedAddresses: readonly string[];
      readonly stateDiffAddresses: readonly string[];
      readonly withdrawnAddresses?: readonly string[];
      readonly conflictingAddresses?: readonly string[];
      readonly venues?: readonly Readonly<Record<string, unknown>>[];
      readonly nowMs?: number;
    };

export interface EvaluateFrameSyncForParityResult {
  readonly ok?: boolean;
  readonly lifecycleOutcome: string;
  readonly evalOutcome?: string;
  readonly reason?: string | null;
  readonly targetBlock?: number;
  readonly parentBlock?: number;
  readonly parentBlockHash?: string;
  readonly evalStartedAtMs?: number;
  readonly probedEdgesCount?: number;
  readonly overlayCandidatesCount?: number;
  readonly profitOrRfqHandoff?: ProfitOrRfqHandoffEvent | null;
  readonly handoff?: ProfitOrRfqHandoffEvent | null;
  readonly coldCompile?: ColdCompileEvent | null;
  readonly liveCandidateLogLine?: string | null;
  readonly convergenceCacheEligible?: boolean;
  readonly recordingFacts?: Readonly<Record<string, unknown>>;
  readonly evalMs?: number;
  readonly timingsMs?: FrameStageTimingsMs;
  readonly [key: string]: unknown;
}

export interface ReadProfitBalanceRequest {
  readonly profitToken?: string;
  readonly tokenAddress?: string;
  readonly executor?: string;
  readonly holderAddress?: string;
  readonly owner?: string;
  readonly parentHash?: string;
  readonly preBalanceSlot?: string;
  readonly mergedStateDiff?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface ReadProfitBalanceResult {
  readonly ok: boolean;
  readonly balanceWei?: string;
  readonly reason?: string;
}

export interface CreateNativeStateStreamRuntimeOptions {
  readonly mdbxEngine?: NativeMdbxRevmEngine | RustRevmStateBridge | null;
  readonly revmBridge?: RustRevmStateBridge | null;
  readonly flightRecorder?: unknown | null;
  readonly callbacks?: StateStreamEventSinkCallbacks;
  readonly customTlsCaPem?: string | null;
  readonly runtimeCtor?: NativeStateStreamRuntimeCtor;
}

function extractCallbackPayloadJson(args: readonly unknown[]): string | null {
  if (args.length === 0) return null;
  if (typeof args[0] === "string") return args[0];
  if (args.length >= 2 && (args[0] === null || args[0] === undefined) && typeof args[1] === "string") {
    return args[1];
  }
  return null;
}

function validateRequiredRuntimeConfigV15(config: StateStreamRuntimeConfigV15): void {
  if (!config || typeof config !== "object") {
    throw new Error("StateStreamRuntimeConfigV15 is required");
  }
  if (typeof config.multiCyclePackingEnabled !== "boolean") {
    throw new Error("StateStreamRuntimeConfigV15.multiCyclePackingEnabled must be boolean");
  }
  if (!Array.isArray(config.coarseGridWeth) || config.coarseGridWeth.length === 0) {
    throw new Error("StateStreamRuntimeConfigV15.coarseGridWeth must be a non-empty string[]");
  }
  if (typeof config.requireTrustedMetadataForWave !== "boolean") {
    throw new Error("StateStreamRuntimeConfigV15.requireTrustedMetadataForWave must be boolean");
  }
  if (typeof config.slotCutoffGraceMs !== "number" || !Number.isFinite(config.slotCutoffGraceMs)) {
    throw new Error("StateStreamRuntimeConfigV15.slotCutoffGraceMs must be a finite number");
  }
  if (
    typeof config.evalTimeoutMs !== "number" ||
    !Number.isFinite(config.evalTimeoutMs) ||
    config.evalTimeoutMs <= 0
  ) {
    throw new Error("StateStreamRuntimeConfigV15.evalTimeoutMs must be a positive finite number");
  }
  if (typeof config.minNetProfitWei !== "string" || config.minNetProfitWei.trim().length === 0) {
    throw new Error("StateStreamRuntimeConfigV15.minNetProfitWei must be a non-empty decimal string");
  }
  if (typeof config.authorizedRunDir !== "string" || config.authorizedRunDir.trim().length === 0) {
    throw new Error("StateStreamRuntimeConfigV15.authorizedRunDir must be a non-empty path");
  }
  if (typeof config.maxProbeEdges !== "number" || !Number.isFinite(config.maxProbeEdges)) {
    throw new Error("StateStreamRuntimeConfigV15.maxProbeEdges must be a finite number");
  }
  if (typeof config.fineTopK !== "number" || !Number.isFinite(config.fineTopK)) {
    throw new Error("StateStreamRuntimeConfigV15.fineTopK must be a finite number");
  }
  if (typeof config.watchdogTimeoutMs !== "number" || !Number.isFinite(config.watchdogTimeoutMs)) {
    throw new Error("StateStreamRuntimeConfigV15.watchdogTimeoutMs must be a finite number");
  }
  if (typeof config.emitLiveCandidateLogs !== "boolean") {
    throw new Error("StateStreamRuntimeConfigV15.emitLiveCandidateLogs must be boolean");
  }
}

/**
 * Strictly-typed sole TypeScript handle over Rust `NativeStateStreamRuntime` (`lib.rs` +
 * `ws_stream.rs` + `hot_pipeline.rs`). No other module may `require("blockscan_enumerator.node")`.
 */
export class NativeStateStreamRuntimeHandle {
  private readonly native: NativeStateStreamRuntimeRaw;

  constructor(
    native: NativeStateStreamRuntimeRaw,
    callbacks?: StateStreamEventSinkCallbacks,
  ) {
    this.native = native;
    if (callbacks) {
      this.setCallbacks(callbacks);
    }
  }

  private wrapCallbacks(callbacks?: StateStreamEventSinkCallbacks): {
    readonly onProfit?: (...args: unknown[]) => void;
    readonly onCompile?: (...args: unknown[]) => void;
    readonly onRevoke?: (...args: unknown[]) => void;
  } {
    if (!callbacks) return {};
    return {
      ...(callbacks.onProfitOrRfqHandoff
        ? {
            onProfit: (...args: unknown[]) => {
              const json = extractCallbackPayloadJson(args);
              if (json === null) return;
              callbacks.onProfitOrRfqHandoff!(JSON.parse(json) as ProfitOrRfqHandoffEvent);
            },
          }
        : {}),
      ...(callbacks.onCompileColdRoutes
        ? {
            onCompile: (...args: unknown[]) => {
              const json = extractCallbackPayloadJson(args);
              if (json === null) return;
              callbacks.onCompileColdRoutes!(JSON.parse(json) as ColdCompileEvent);
            },
          }
        : {}),
      ...(callbacks.onRevoke
        ? {
            onRevoke: (...args: unknown[]) => {
              const json = extractCallbackPayloadJson(args);
              if (json === null) return;
              callbacks.onRevoke!(JSON.parse(json) as RevokeBundleEvent);
            },
          }
        : {}),
    };
  }

  setCallbacks(callbacks: StateStreamEventSinkCallbacks): void {
    if (typeof this.native.setCallbacks !== "function") return;
    const wrapped = this.wrapCallbacks(callbacks);
    this.native.setCallbacks(
      wrapped.onProfit ?? null,
      wrapped.onCompile ?? null,
      wrapped.onRevoke ?? null,
    );
  }

  setCustomTlsCaPem(pem: string | null): boolean {
    if (typeof this.native.setCustomTlsCaPem !== "function") return false;
    return this.native.setCustomTlsCaPem(pem);
  }

  start(callbacks?: StateStreamEventSinkCallbacks): boolean {
    if (callbacks) {
      const wrapped = this.wrapCallbacks(callbacks);
      return this.native.start(
        wrapped.onProfit ?? null,
        wrapped.onCompile ?? null,
        wrapped.onRevoke ?? null,
      );
    }
    return this.native.start();
  }

  stop(): NativeStateStreamStopResult {
    const raw = this.native.stop();
    return JSON.parse(raw) as NativeStateStreamStopResult;
  }

  /**
   * Phase 1 of ordered shutdown (`P0-15`): stops WebSocket ingestion and drains in-flight
   * Rust evaluation jobs + observed addresses while keeping the single-owner journal OPEN
   * for late TS callbacks.
   */
  stopIngestion(): NativeStateStreamStopResult {
    if (typeof this.native.stopIngestion !== "function") {
      return { stopped: false, observedAddresses: [] };
    }
    const raw = this.native.stopIngestion();
    if (typeof raw === "string" && raw.trim().length > 0) {
      return JSON.parse(raw) as NativeStateStreamStopResult;
    }
    return { stopped: raw === true, observedAddresses: [] };
  }

  /**
   * Returns count of in-flight Rust -> JS ThreadsafeFunction callbacks not yet entered on JS (`P0-15`).
   */
  pendingTsfnCallbacks(): number {
    if (typeof this.native.pendingTsfnCallbacks !== "function") return 0;
    const count = this.native.pendingTsfnCallbacks();
    return typeof count === "number" && Number.isFinite(count) && count > 0
      ? Math.trunc(count)
      : 0;
  }

  /**
   * Records an explicit outer journal gap and marks close unclean when shutdown callback
   * draining times out with pending TSFN/async callbacks (`P0-15`).
   */
  recordShutdownDrainGap(droppedCount: number, reason: string): void {
    if (typeof this.native.recordShutdownDrainGap !== "function") return;
    const safeCount =
      Number.isFinite(droppedCount) && droppedCount > 0 ? Math.trunc(droppedCount) : 0;
    this.native.recordShutdownDrainGap(safeCount, reason);
  }

  /**
   * Phase 2 of ordered shutdown (`P0-15`): sweeps unclosed frames, flushes & closes the
   * single-owner journal (`recorder_close`) + stdout logger AFTER late TS callbacks and
   * builder deliveries have flushed.
   */
  closeJournal(): NativeStateStreamJournalMetrics | null {
    if (typeof this.native.closeJournal === "function") {
      const raw = this.native.closeJournal();
      if (typeof raw !== "string") return null;
      const trimmed = raw.trim();
      if (!trimmed || trimmed === "null") return null;
      return JSON.parse(trimmed) as NativeStateStreamJournalMetrics;
    }
    return this.stop().journalMetrics ?? null;
  }

  invalidateExecutionContext(
    req: InvalidateExecutionContextRequest,
  ): InvalidateExecutionContextResult {
    const raw = this.native.invalidateExecutionContext(JSON.stringify(req));
    return JSON.parse(raw) as InvalidateExecutionContextResult;
  }

  getForceRefreshEdgeIds(): ForceRefreshSnapshot {
    const raw = this.native.getForceRefreshEdgeIds();
    const parsed = JSON.parse(raw) as ForceRefreshSnapshot;
    const cap = Math.min(
      SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP,
      typeof parsed.cap === "number" && Number.isFinite(parsed.cap)
        ? Math.max(0, Math.trunc(parsed.cap))
        : SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP,
    );
    const edgeIds = Array.isArray(parsed.edgeIds) ? parsed.edgeIds.slice(0, cap) : [];
    return Object.freeze({ edgeIds: Object.freeze(edgeIds), cap });
  }

  commitBlockState(
    req: CommitBlockStateRequestWithGraphMeta,
    jointSession?: unknown | null,
  ): CommitBlockStateResult {
    const raw = this.native.commitBlockState(JSON.stringify(req), jointSession ?? null);
    return JSON.parse(raw) as CommitBlockStateResult;
  }

  swapJointSession(req: SwapJointSessionRequest, jointSession: unknown): boolean {
    return this.native.swapJointSession(JSON.stringify(req), jointSession);
  }

  registerCompiledTemplates(templates: readonly NativeCompiledCycleTemplateWire[]): number {
    // Hard fence (P0-03 / B03): NEVER register dynamic signed / RFQ / non-cacheable templates.
    // Normalize field names to match Rust `hot_pipeline.rs::CompiledCycleTemplateEntry` cleanly.
    const normalized = templates
      .filter(
        (t) =>
          t.cacheable !== false &&
          t.dynamicSignedOrUnsupported !== true &&
          typeof t.templateBytesHex === "string" &&
          t.templateBytesHex.length > 2,
      )
      .map((t) => ({
        ...t,
        amountOffsets16: t.amountOffsets16 ?? t.patchOffsets16 ?? [],
        amountOffsets: t.amountOffsets ?? t.patchOffsets32 ?? [],
        minReturnOffsets: t.minReturnOffsets ?? t.minReturnOffsets32 ?? [],
        maxAmountIn: t.maxAmountIn ?? t.maxAmountInWei ?? "0",
        maxFlashAmount: t.maxFlashAmount ?? t.maxFlashAmountWei ?? "0",
      }));
    if (normalized.length === 0) return 0;
    return this.native.registerCompiledTemplates(JSON.stringify(normalized));
  }

  registerPropAmmR2Probes(probes: readonly PropAmmR2ProbeSpec[]): number {
    if (probes.length === 0) return 0;
    const fn =
      typeof this.native.registerPropAmmR2ProbesJson === "function"
        ? this.native.registerPropAmmR2ProbesJson.bind(this.native)
        : typeof this.native.registerPropAmmR2Probes === "function"
          ? this.native.registerPropAmmR2Probes.bind(this.native)
          : null;
    if (!fn) return 0;
    return fn(JSON.stringify(probes));
  }

  /** Registers single-leg self-heal probes for missing static base edges (`P0-03C`). */
  registerBaseSingleLegProbes(probes: readonly PropAmmR2ProbeSpec[]): number {
    if (probes.length === 0) return 0;
    const fn =
      typeof this.native.registerBaseSingleLegProbesJson === "function"
        ? this.native.registerBaseSingleLegProbesJson.bind(this.native)
        : typeof this.native.registerBaseSingleLegProbes === "function"
          ? this.native.registerBaseSingleLegProbes.bind(this.native)
          : null;
    if (!fn) return 0;
    return fn(JSON.stringify(probes));
  }

  lookupCompiledTemplateJson(key: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
    const fn =
      typeof this.native.lookupCompiledTemplateJson === "function"
        ? this.native.lookupCompiledTemplateJson.bind(this.native)
        : typeof this.native.lookupCompiledTemplate === "function"
          ? this.native.lookupCompiledTemplate.bind(this.native)
          : null;
    if (!fn) return null;
    const raw = fn(JSON.stringify(key));
    if (!raw || raw === "null") return null;
    return JSON.parse(raw) as Record<string, unknown>;
  }

  validateQuoteDependencies(req: QuoteDependencyCheckRequest): QuoteDependencyCheckResult {
    const raw = this.native.validateQuoteDependencies(JSON.stringify(req));
    return JSON.parse(raw) as QuoteDependencyCheckResult;
  }

  recordSubmittedSnapshot(req: RecordSubmittedSnapshotRequest): boolean {
    return this.native.recordSubmittedSnapshot(JSON.stringify(req));
  }

  /**
   * Restores a prior incumbent bundle or clears active submission tracking on async builder
   * delivery failure (`P0-10`).
   */
  restoreOrClearActiveSubmitted(req: RestoreActiveSubmittedRequest): boolean {
    const fn =
      typeof this.native.restoreOrClearActiveSubmitted === "function"
        ? this.native.restoreOrClearActiveSubmitted.bind(this.native)
        : typeof this.native.restoreOrClearActiveSubmittedJson === "function"
          ? this.native.restoreOrClearActiveSubmittedJson.bind(this.native)
          : null;
    if (!fn) {
      if (req.active === null) {
        return this.clearActiveSubmittedBundle(req.streamName, req.targetBlock);
      }
      return this.recordSubmittedSnapshot(req.active);
    }
    return fn(JSON.stringify(req));
  }

  recordFrameDisposition(req: RecordFrameDispositionRequest): boolean {
    const fn =
      typeof this.native.recordFrameDisposition === "function"
        ? this.native.recordFrameDisposition.bind(this.native)
        : typeof this.native.recordLifecycleDisposition === "function"
          ? this.native.recordLifecycleDisposition.bind(this.native)
          : null;
    if (!fn) return false;
    const normalized =
      req.dynamicRfqCycleExecutions === undefined && req.mergedRfqCycleExecutions !== undefined
        ? { ...req, dynamicRfqCycleExecutions: req.mergedRfqCycleExecutions }
        : req;
    return fn(JSON.stringify(normalized));
  }

  clearActiveSubmittedBundle(
    streamNameOrReq: string | ClearActiveSubmittedBundleRequest,
    targetBlock?: number | null,
    cancelGen?: number | null,
    reason?: string | null,
  ): boolean {
    if (typeof streamNameOrReq === "string") {
      return this.native.clearActiveSubmittedBundle(
        streamNameOrReq,
        targetBlock ?? null,
        cancelGen ?? null,
        reason ?? null,
      );
    }
    return this.native.clearActiveSubmittedBundle(JSON.stringify(streamNameOrReq));
  }

  getFreshBlockPropAmmOverlays(
    query: GetFreshBlockPropAmmOverlaysQuery,
  ): readonly NativePropAmmOverlayPayload[] {
    const raw = this.native.getFreshBlockPropAmmOverlays(JSON.stringify(query));
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as NativePropAmmOverlayPayload[]) : [];
  }

  resolvePropAmmVenueKeysForEdges(
    streamName: string,
    edgeIds: readonly string[],
  ): readonly string[] {
    if (typeof this.native.resolvePropAmmVenueKeysForEdges !== "function") return [];
    return this.native.resolvePropAmmVenueKeysForEdges(streamName, [...edgeIds]);
  }

  clearPropAmmOverlay(streamName?: string | null): boolean {
    return this.native.clearPropAmmOverlay(streamName ?? null);
  }

  getJournalMetrics(): NativeStateStreamJournalMetrics {
    return JSON.parse(this.native.getJournalMetrics()) as NativeStateStreamJournalMetrics;
  }

  getConnectionFlags(): NativeStateStreamConnectionFlags {
    if (typeof this.native.getConnectionFlags !== "function") {
      return Object.freeze({
        connected: false,
        bomboraConnected: false,
        titanConnected: false,
        streams: Object.freeze({}),
      });
    }
    return JSON.parse(this.native.getConnectionFlags()) as NativeStateStreamConnectionFlags;
  }

  runtimeStats(options?: Readonly<Record<string, unknown>>): Record<string, unknown> {
    if (typeof this.native.runtimeStats !== "function") return {};
    return JSON.parse(
      this.native.runtimeStats(options !== undefined ? JSON.stringify(options) : null),
    ) as Record<string, unknown>;
  }

  ingestFramePayload(
    streamName: string,
    rawJson: string,
    receivedAtMs: number,
  ): Record<string, unknown> {
    if (typeof this.native.ingestFramePayload !== "function") {
      throw new Error("NativeStateStreamRuntime missing ingestFramePayload");
    }
    return JSON.parse(
      this.native.ingestFramePayload(streamName, rawJson, receivedAtMs),
    ) as Record<string, unknown>;
  }

  notifyStreamConnectivity(
    streamName: string,
    connected: boolean,
    reason?: string | null,
    nowMs?: number | null,
  ): Record<string, unknown> {
    if (typeof this.native.notifyStreamConnectivity !== "function") {
      throw new Error("NativeStateStreamRuntime missing notifyStreamConnectivity");
    }
    return JSON.parse(
      this.native.notifyStreamConnectivity(streamName, connected, reason ?? null, nowMs ?? null),
    ) as Record<string, unknown>;
  }

  replayFramesFromJournal(
    req: ReplayFramesFromJournalRequest,
  ): ReplayFramesFromJournalResult {
    const streamFilterStr =
      typeof req.streamFilter === "string"
        ? req.streamFilter
        : Array.isArray(req.streamFilter) && req.streamFilter.length > 0
          ? req.streamFilter[0]
          : undefined;
    const wire = {
      firstSegmentPath: req.firstSegmentPath,
      timingMode: req.timingMode,
      ...(req.maxGapMs !== undefined ? { maxGapMs: req.maxGapMs } : {}),
      ...(req.evaluate !== undefined ? { evaluate: req.evaluate } : {}),
      ...(req.startSeq !== undefined ? { startSeq: req.startSeq } : {}),
      ...(req.endSeq !== undefined ? { endSeq: req.endSeq } : {}),
      ...(streamFilterStr !== undefined ? { streamFilter: streamFilterStr } : {}),
    };
    return JSON.parse(
      this.native.replayFramesFromJournal(JSON.stringify(wire)),
    ) as ReplayFramesFromJournalResult;
  }

  replayBlockFramesBin(payload: Buffer | Uint8Array): Record<string, unknown> {
    if (typeof this.native.replayBlockFramesBin !== "function") {
      return replayBlockFramesBinNative(payload);
    }
    const buf = Buffer.isBuffer(payload)
      ? payload
      : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
    return JSON.parse(this.native.replayBlockFramesBin(buf)) as Record<string, unknown>;
  }

  evaluateFrameSyncForParity(
    req: EvaluateFrameSyncForParityRequest,
  ): EvaluateFrameSyncForParityResult {
    const normalizeFeeRecipient = (
      val: FeeRecipientSpecWire | string | null | undefined,
    ): FeeRecipientSpecWire | undefined => {
      if (val === undefined) return undefined;
      if (val === null) return { kind: "disabled" };
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed.toLowerCase() === "none") return { kind: "disabled" };
        return { kind: "address", address: trimmed };
      }
      return val;
    };
    const normalizedFeeRecipient = normalizeFeeRecipient(req.feeRecipient);
    const wire = {
      streamName: req.streamName,
      rawJson: "rawJson" in req ? req.rawJson : JSON.stringify(req),
      receivedAtMs: req.receivedAtMs,
      ...(normalizedFeeRecipient !== undefined ? { feeRecipient: normalizedFeeRecipient } : {}),
      ...(req.isReplay !== undefined ? { isReplay: req.isReplay } : {}),
      ...(req.deadlineAtMs !== undefined ? { deadlineAtMs: req.deadlineAtMs } : {}),
      ...(req.accountOverrides !== undefined ? { accountOverrides: req.accountOverrides } : {}),
    };
    const parsed = JSON.parse(
      this.native.evaluateFrameSyncForParity(JSON.stringify(wire)),
    ) as EvaluateFrameSyncForParityResult;
    if (parsed.handoff === undefined && parsed.profitOrRfqHandoff !== undefined) {
      return { ...parsed, handoff: parsed.profitOrRfqHandoff };
    }
    if (parsed.profitOrRfqHandoff === undefined && parsed.handoff !== undefined) {
      return { ...parsed, profitOrRfqHandoff: parsed.handoff };
    }
    return parsed;
  }

  readProfitBalanceJson(req: ReadProfitBalanceRequest): ReadProfitBalanceResult | null {
    const fn =
      typeof this.native.readProfitBalanceJson === "function"
        ? this.native.readProfitBalanceJson.bind(this.native)
        : typeof this.native.readProfitBalance === "function"
          ? this.native.readProfitBalance.bind(this.native)
          : null;
    if (!fn) return null;
    const wire = {
      profitToken: req.profitToken ?? req.tokenAddress ?? "",
      ...(req.executor ?? req.holderAddress ? { executor: req.executor ?? req.holderAddress } : {}),
      ...(req.owner ? { owner: req.owner } : {}),
      ...(req.preBalanceSlot ? { preBalanceSlot: req.preBalanceSlot } : {}),
      ...(req.mergedStateDiff ? { mergedStateDiff: req.mergedStateDiff } : {}),
    };
    const raw = fn(JSON.stringify(wire));
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "null") return null;
    if (/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(trimmed)) {
      return Object.freeze({ ok: true, balanceWei: trimmed });
    }
    return JSON.parse(trimmed) as ReadProfitBalanceResult;
  }
}

export function createNativeStateStreamRuntime(
  config: StateStreamRuntimeConfigV15,
  opts: CreateNativeStateStreamRuntimeOptions = {},
): NativeStateStreamRuntimeHandle {
  validateRequiredRuntimeConfigV15(config);
  const ctor = opts.runtimeCtor ?? loadNativeWaveCAddon().NativeStateStreamRuntime;
  if (typeof ctor !== "function") {
    throw new Error("Rust addon missing NativeStateStreamRuntime; run npm run build:enumerator");
  }
  const revmEngine =
    opts.mdbxEngine instanceof RustRevmStateBridge
      ? opts.mdbxEngine.nativeEngine
      : (opts.mdbxEngine ?? opts.revmBridge?.nativeEngine ?? null);
  const rawFlightRecorder =
    opts.flightRecorder &&
    typeof opts.flightRecorder === "object" &&
    "native" in (opts.flightRecorder as Record<string, unknown>)
      ? ((opts.flightRecorder as { readonly native?: unknown }).native ?? null)
      : (opts.flightRecorder ?? null);
  const native = new ctor(JSON.stringify(config), revmEngine, rawFlightRecorder);
  const handle = new NativeStateStreamRuntimeHandle(native, opts.callbacks);
  if (opts.customTlsCaPem !== undefined) {
    handle.setCustomTlsCaPem(opts.customTlsCaPem);
  }
  return handle;
}
