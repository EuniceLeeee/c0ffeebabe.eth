import { type ChildProcessByStdio, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { keccak256 } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { isLoopbackRpcUrl } from "../../shared/rpc/gzip-json-rpc-provider.js";
import { StateCallAbortedError } from "../../shared/state/state-backend.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import {
  RUST_ENUMERATOR_API_VERSION,
  RUST_ENUMERATOR_BINARY,
  verifyRustEnumerationArtifact,
} from "../detector/blockscan-rust-artifact.js";
import type { SanitizedStateDiffOverrides } from "./state-diff-override.js";
import {
  decodeSolverParametricBatchReturnData,
  type DecodedSolverParametricOutcome,
} from "./solver-batch-probe.js";
import type { StartupPrefixExecutionResult } from "./eth-simulate-v1.js";
import {
  getConfiguredRustRevmStateBridge,
  type RustRevmStateBridge,
} from "./rust-revm-state-bridge.js";
import {
  type BinaryProbeTemplateDef,
  type BinaryR3aTemplateDef,
  decodeApplyBaseBlockRespBin,
  decodeMergeLearnedPatchRespBin,
  decodeRunR2ResponseBin,
  decodeRunR3aResponseBin,
  decodeU32ArrayBuffer,
  encodeApplyBaseBlockReqBin,
  encodeMergeLearnedPatchReqBin,
  encodeRegisterProbeTemplatesBin,
  encodeRegisterR3aTemplatesBin,
  encodeRunR2RequestBin,
  encodeRunR3aRequestBin,
  StreamFrameDiffTracker,
} from "./hot-wire-codec.js";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export type StateStreamR2LocalMode = "off" | "shadow" | "on";
export type StateStreamR3aLocalMode = "off" | "shadow" | "on";
export type HotEngineMode = "legacy" | "phase1-bin" | "mdbx";

const VALID_MODES = new Set<StateStreamR2LocalMode>(["off", "shadow", "on"]);
const VALID_HOT_ENGINE_MODES = new Set<string>([
  "legacy",
  "phase1-bin",
  "binary",
  "mdbx",
  "phase2-mdbx",
  "phase2",
]);
const MAX_LOCAL_PROBE_TEMPLATES = 16_384;
const MAX_LOCAL_R3A_TEMPLATES = 4_096;
const SESSION_ID_R2 = 1;
const SESSION_ID_R3A_ENV = 2;
const SESSION_ID_R3A_BATCH = 3;
const HARD_MAX_LOCAL_THREADS = 2;
const HARD_MAX_INPROC_THREADS = 3;
const LOOPBACK_HARD_MAX_INPROC_THREADS = 6;
const DEFAULT_MAX_WITNESS_ENTRIES = 1_024;
const HARD_MAX_WITNESS_ENTRIES = 4_096;
const MAX_INPROC_LEARNER_QUEUE = 64;
const MAX_INPROC_R3A_LEARNER_QUEUE = 128;
const INPROC_LEARNER_CONCURRENCY = 2;
const LOOPBACK_INPROC_LEARNER_CONCURRENCY = 6;
const MAX_INPROC_LEARNER_ATTEMPTS = 2;
const MAX_INPROC_LEARNER_STEPS = 64;
const MAX_INPROC_ANCESTOR_WALK = 8;
const INPROC_LEARNER_RPC_TIMEOUT_MS = 2_500;
const HARD_WATCHDOG_OVERFLOW_MS = 3_000;
const PREWARM_BATCH_TIMEOUT_MS = 2_500;
const DEFAULT_MAX_HOT_ACCOUNTS = 1_024;
const DEFAULT_MAX_HOT_SLOTS = 4_096;
const DEFAULT_R3A_MAX_HOT_ACCOUNTS = 2_048;
const DEFAULT_R3A_MAX_HOT_SLOTS = 16_384;
const PREWARM_RPC_CHUNK = 100;
const PREWARM_STORAGE_RPC_CHUNK = 250;
const PREWARM_ACCOUNT_CONCURRENCY = 2;
const LOOPBACK_PREWARM_ACCOUNT_CONCURRENCY = 8;
const PREWARM_STORAGE_FALLBACK_CONCURRENCY = 2;
const LOOPBACK_PREWARM_STORAGE_FALLBACK_CONCURRENCY = 8;
const MAX_SLOTS_PER_BULK_ETH_CALL = 2_000;
const BULK_STORAGE_DISPATCHER = "0x0000000000000000000000004d4556534c4f5452";
const BULK_STORAGE_CALLER = "0x0000000000000000000000004d4556534c4f5443";
/** 23-byte Osaka EVM stub: reads `k` 32B slot indices from calldata via `SLOAD` and returns `k` 32B words. */
const BULK_SLOT_READER_STUB_CODE = "0x5f5b368110600b57365ff35b8035548152602001600156";
/** 70-byte Osaka EVM dispatcher: iterates `[addr:20B][byteLen:4B][slots:byteLen]` and concatenates `STATICCALL` outputs. */
const BULK_SLOT_DISPATCHER_CODE =
  "0x5f5f5b368110600d57505ff3fe5b80358060601c9060401c63ffffffff168260180181810193508190853780848181855afa3d821416603c575f5ffd5b905090910190600256";
const PREWARM_YIELD_MAX_MS = 30;
const PREWARM_YIELD_STEP_MS = 5;
const PREWARM_BUSY_WAIT_MAX_MS = 80;
const PREWARM_BUSY_WAIT_STEP_MS = 4;
const HEX_QUANTITY_RE = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*|0+[0-9a-fA-F]*)$/;
const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const HEX_WORD32_RE = /^0x[0-9a-fA-F]{64}$/;
const MAX_U128 = (1n << 128n) - 1n;

type DaemonProc = ChildProcessByStdio<Writable, Readable, null>;

export function parseStateStreamR2LocalMode(
  raw: string | undefined = process.env.SEARCHER_STATE_STREAM_R2_LOCAL,
): StateStreamR2LocalMode {
  if (raw === undefined || raw.trim() === "") return "off";
  const norm = raw.trim().toLowerCase() as StateStreamR2LocalMode;
  if (!VALID_MODES.has(norm)) {
    throw new Error(
      `invalid SEARCHER_STATE_STREAM_R2_LOCAL=${JSON.stringify(raw)} (expected off, shadow, or on)`,
    );
  }
  return norm;
}

export function parseStateStreamR3aLocalMode(
  raw: string | undefined = process.env.SEARCHER_STATE_STREAM_R3A_LOCAL,
): StateStreamR3aLocalMode {
  if (raw === undefined || raw.trim() === "") return "off";
  const norm = raw.trim().toLowerCase() as StateStreamR3aLocalMode;
  if (!VALID_MODES.has(norm)) {
    throw new Error(
      `invalid SEARCHER_STATE_STREAM_R3A_LOCAL=${JSON.stringify(raw)} (expected off, shadow, or on)`,
    );
  }
  return norm;
}

export function parseHotEngineMode(
  raw: string | undefined = process.env.SEARCHER_HOT_ENGINE_MODE,
): HotEngineMode {
  if (raw === undefined || raw.trim() === "") return "phase1-bin";
  const norm = raw.trim().toLowerCase();
  if (!VALID_HOT_ENGINE_MODES.has(norm)) {
    throw new Error(
      `invalid SEARCHER_HOT_ENGINE_MODE=${JSON.stringify(raw)} (expected legacy, phase1-bin, or mdbx)`,
    );
  }
  if (norm === "legacy") return "legacy";
  if (norm === "mdbx" || norm === "phase2-mdbx" || norm === "phase2") return "mdbx";
  return "phase1-bin";
}

/**
 * In `mdbx` mode Reth's read-only MDBX state DB is the sole local state source.
 * Disable legacy `r2-local` background warmup, RPC learner loops, and cold-cache
 * `InProcessRevmEngine` fallbacks so zero wasted misses or RPC fetches occur.
 */
export function shouldDisableZombieR2LocalLoops(hotEngineMode: HotEngineMode): boolean {
  return hotEngineMode === "mdbx";
}

/** EIP-7702 delegation designator is exactly 23 bytes (`0xef0100` + 20-byte target). */
export function isEip7702DelegationCode(codeHex: string): boolean {
  const lower = codeHex.toLowerCase();
  return lower.length === 2 + 23 * 2 && lower.startsWith("0xef0100");
}

/** EIP-6780 allows cross-block caching ONLY for verified non-empty non-EIP-7702 contract bytecode. */
export function isCacheableContractCodeHex(codeHex: string): boolean {
  const lower = codeHex.toLowerCase();
  return lower.length > 2 && lower.startsWith("0x") && !isEip7702DelegationCode(lower);
}

export interface LocalR2TargetEnv {
  readonly number: number;
  readonly timestamp: number;
  readonly gasLimit: number;
  readonly baseFeePerGas: number;
  readonly feeRecipient: string;
  readonly prevrandao?: string;
  readonly excessBlobGas?: number;
}

export interface LocalR2AccountOverride {
  readonly address: string;
  readonly balance?: string;
  readonly nonce?: number;
  readonly code?: string;
  readonly codeBundleId?: string;
  readonly stateDiff?: ReadonlyArray<readonly [string, string]>;
}

export interface LocalR2Call {
  readonly from: string;
  readonly to: string;
  readonly data: string;
  readonly value?: string;
  readonly gasLimit: number;
  readonly gasPrice?: number;
}

export interface LocalR2Envelope {
  readonly id: string;
  readonly stateOverrides: readonly LocalR2AccountOverride[];
  readonly calls: readonly LocalR2Call[];
}

export interface LocalR2CallOutcome {
  readonly status: string;
  readonly gasUsed: string;
  readonly preRefundInnerGasUsed?: string;
  readonly returnData: string;
  readonly error?: string;
}

export interface LocalR2EnvelopeOutcome {
  readonly id: string;
  readonly ok: boolean;
  readonly timedOut?: boolean;
  readonly cacheMiss?: string;
  readonly missKind?: string;
  readonly missAddress?: string;
  readonly missSlot?: string;
  readonly evmError?: string;
  readonly calls: readonly LocalR2CallOutcome[];
}

export interface LocalR2RunResult {
  readonly kind: "executed" | "fallback";
  readonly reason?: string;
  readonly staleParent?: boolean;
  readonly missingCodeBundleIds?: readonly string[];
  readonly learnedPatchesApplied?: number;
  readonly learnerEnqueued?: number;
  readonly execMs: number;
  readonly outcomes: readonly LocalR2EnvelopeOutcome[];
}

export interface LocalR2BaseAccount {
  readonly address: string;
  readonly exists?: boolean;
  readonly balance?: string;
  readonly nonce?: number;
  readonly code?: string;
  readonly reuseCachedCode?: boolean;
}

export interface LocalR2StorageEntry {
  readonly address: string;
  readonly slot: string;
  readonly value: string;
}

export interface ShadowMismatchSample {
  readonly parentHash: string;
  readonly probeIndex: number;
  readonly remoteKind: StartupPrefixExecutionResult["kind"];
  readonly localKind: StartupPrefixExecutionResult["kind"];
  readonly detail: string;
}

export interface StateStreamR2ShadowStats {
  readonly framesScheduled: number;
  readonly framesCompared: number;
  readonly framesSkippedBusy: number;
  readonly framesLocalIncomplete: number;
  readonly matchedProbes: number;
  readonly mismatchedProbes: number;
  readonly lastMismatch?: ShadowMismatchSample;
}

export interface R3aShadowMismatchSample {
  readonly parentHash: string;
  readonly cycleId: string;
  readonly amountHex: string;
  readonly detail: string;
}

export interface StateStreamR3aShadowStats {
  readonly framesScheduled: number;
  readonly framesCompared: number;
  readonly hitCycles: number;
  readonly missCycles: number;
  readonly matchedTrials: number;
  readonly mismatchedTrials: number;
  readonly lastMismatch?: R3aShadowMismatchSample;
}

export interface R3aShadowExpectedCycle {
  readonly cycleId: string;
  readonly amountHex: string;
  readonly success: boolean;
  readonly grossProfit: bigint;
  readonly preProfitTokenBalance?: bigint;
  readonly fineProbes?: readonly bigint[];
  readonly trialsRun?: number;
}

export interface InProcessWitnessStats {
  readonly witnessHits: number;
  readonly witnessMisses: number;
  readonly witnessEntries: number;
  readonly witnessEvictions: number;
  readonly envMismatches: number;
  readonly slotIncrementalHits?: number;
  readonly slotInvalidations?: number;
  readonly parentHash: string | null;
}

export interface LocalR3aExplicitCall {
  readonly amountHex?: string;
  readonly data: string;
  readonly value?: string;
  readonly gasLimit?: number;
  readonly gasPrice?: number;
}

export interface LocalR3aCycleInput {
  readonly id: string;
  readonly profitToken: string;
  readonly executor: string;
  readonly owner: string;
  readonly templateCalldataHex?: string;
  readonly patchOffsets16?: readonly number[];
  readonly patchOffsets32?: readonly number[];
  readonly amountsHex?: readonly string[];
  readonly calls?: readonly LocalR3aExplicitCall[];
  readonly preBalanceSlot?: string;
  readonly gasLimit?: number;
  readonly gasPrice?: number;
  readonly value?: string;
  readonly stateOverrides?: readonly LocalR2AccountOverride[];
}

export interface LocalR3aTrialOutcome {
  readonly amountHex: string;
  readonly ok: boolean;
  readonly timedOut?: boolean;
  readonly cacheMiss?: string;
  readonly missKind?: string;
  readonly missAddress?: string;
  readonly missSlot?: string;
  readonly evmError?: string;
  readonly status?: string;
  readonly gasUsed?: string;
  readonly preRefundInnerGasUsed?: string;
  readonly preBalance?: string;
  readonly postBalance?: string;
  readonly grossProfit?: string;
  readonly returnData?: string;
  readonly error?: string;
}

export interface LocalR3aCycleOutcome {
  readonly id: string;
  readonly ok: boolean;
  readonly cacheMiss?: string;
  readonly missKind?: string;
  readonly missAddress?: string;
  readonly missSlot?: string;
  readonly trials: readonly LocalR3aTrialOutcome[];
}

export interface LocalR3aBatchInput {
  readonly header: BlockScanObservedHeader;
  readonly targetEnv: LocalR2TargetEnv;
  readonly requiredCodeBundleIds?: readonly string[];
  readonly stateOverrides?: readonly LocalR2AccountOverride[];
  readonly extraStateDiffOverrides?: SanitizedStateDiffOverrides;
  readonly cycles: readonly LocalR3aCycleInput[];
  readonly signal?: AbortSignal;
  readonly deadlineAtMs?: number;
  readonly learnOnMiss?: boolean;
  /** When false (shadow diffing), NEVER call `setBlock` or mutate shared runner head/cache state. */
  readonly allowSetBlock?: boolean;
}

export interface LocalR3aBatchResult {
  readonly kind: "executed" | "fallback";
  readonly ok: boolean;
  readonly reason?: string;
  readonly staleParent?: boolean;
  readonly missingCodeBundleIds?: readonly string[];
  readonly cacheMiss?: string;
  readonly missKind?: string;
  readonly missAddress?: string;
  readonly missSlot?: string;
  readonly execMs: number;
  readonly cycles: readonly LocalR3aCycleOutcome[];
}

export interface StateStreamR2RunnerStats {
  readonly mode: StateStreamR2LocalMode;
  readonly r3aMode: StateStreamR3aLocalMode;
  readonly inProcess?: boolean;
  readonly hotEngineMode?: HotEngineMode;
  readonly witnessHits?: number;
  readonly witnessMisses?: number;
  readonly daemonSpawnCount: number;
  readonly daemonKillCount: number;
  readonly hotCalls: number;
  readonly localHitEnvelopes: number;
  readonly localMissEnvelopes: number;
  readonly fallbackBusyCount: number;
  readonly fallbackStaleCount: number;
  readonly fallbackErrorCount: number;
  readonly prewarmRuns: number;
  readonly prewarmDeferredByPriority: number;
  readonly reorgResets: number;
  readonly learnedPatchesApplied: number;
  readonly learnerEnqueued: number;
  readonly hotAccountCount: number;
  readonly hotSlotCount: number;
  readonly r3aLocalHitCycles: number;
  readonly r3aLocalMissCycles: number;
  readonly r3aLocalFallbackCycles: number;
  readonly r3aLocalExecMs: number;
  readonly shadow: StateStreamR2ShadowStats;
  readonly r3aShadow: StateStreamR3aShadowStats;
}

export interface LocalR2RpcFetcher {
  (
    calls: readonly { readonly method: string; readonly params: readonly unknown[] }[],
    signal?: AbortSignal,
  ): Promise<readonly unknown[]>;
}

export interface StateStreamLocalR2RunnerOptions {
  readonly mode?: StateStreamR2LocalMode;
  /** Independent Step 3 local R3a execution mode (`off | shadow | on`, default `"off"`). */
  readonly r3aMode?: StateStreamR3aLocalMode;
  readonly chainId?: number;
  readonly rpcUrl?: string;
  /** Optional custom JSON-RPC batch fetcher for P2 prewarm (defaults to HTTP POST to `rpcUrl`). */
  readonly prewarmRpcBatch?: LocalR2RpcFetcher;
  readonly binaryPath?: string;
  /**
   * Prefer zero-IPC in-process `InProcessRevmEngine` from `blockscan_enumerator.node`
   * when available (default: true unless `SEARCHER_REVM_INPROC=0` or explicit `binaryPath` is given).
   */
  readonly inProcess?: boolean;
  /**
   * Hot N-API wire transport mode (`"phase1-bin"` default vs `"legacy"` JSON rollback switch).
   * Defaults to `parseHotEngineMode(process.env.SEARCHER_HOT_ENGINE_MODE)`.
   */
  readonly hotEngineMode?: HotEngineMode;
  /** Bounded per-block ProbeWitness LRU capacity for in-process mode (default 1024, max 4096). */
  readonly maxWitnessEntries?: number;
  readonly maxThreads?: number;
  readonly maxHotAccounts?: number;
  readonly maxHotSlots?: number;
  readonly staticHotAddresses?: readonly string[];
  /** Disable Rust/TS background learner RPC calls (e.g. offline/pure-cache tests). */
  readonly enableBackgroundLearner?: boolean;
  /** Hard watchdog grace past deadline before recycling a wedged daemon (default 3000ms). */
  readonly hardWatchdogOverflowMs?: number;
  /** Optional custom in-process REVM engine constructor (for deterministic unit/Anvil tests). */
  readonly inprocEngineCtor?: NativeInProcessRevmEngineCtor;
  /** Optional Phase 2 read-only Reth MDBX state bridge (gated by SEARCHER_HOT_ENGINE_MODE / SEARCHER_MDBX_STATE_DB). */
  readonly mdbxBridge?: RustRevmStateBridge | null;
  readonly onLog?: (msg: string) => void;
}

export interface NativeInProcessRevmEngine {
  registerCodeBundle(bundleId: string, codeHex: string): boolean;
  applyBaseBlock(payloadJson: string): string;
  mergeLearnedPatch(payloadJson: string): string;
  executeEnvelopes?(payloadJson: string): string;
  executeEnvelopesAsync(payloadJson: string): Promise<string>;
  /** napi-rs camelCases Rust `execute_r3a_batch_async` to `executeR3ABatchAsync`. */
  executeR3ABatchAsync?(payloadJson: string): Promise<string>;
  executeR3aBatchAsync?(payloadJson: string): Promise<string>;
  witnessStats(): string;
  supportsSkipWitness?(): boolean;
  // Phase 1 zero-copy binary wire codec methods (optional for legacy/mock compatibility)
  supportsBinaryWire?(): boolean;
  registerProbeTemplatesBin?(payload: Buffer): Buffer;
  registerR3aTemplatesBin?(payload: Buffer): Buffer;
  resetStreamSession?(sessionId: number): boolean;
  applyBaseBlockBin?(payload: Buffer): Buffer;
  mergeLearnedPatchBin?(payload: Buffer): Buffer;
  executeEnvelopesBin?(payload: Buffer): Buffer;
  executeEnvelopesBinAsync?(payload: Buffer): Promise<Buffer>;
  executeR3aBatchBin?(payload: Buffer): Buffer;
  executeR3aBatchBinAsync?(payload: Buffer): Promise<Buffer>;
}

export type NativeInProcessRevmEngineCtor = new (
  maxThreads?: number,
  maxWitnessEntries?: number,
) => NativeInProcessRevmEngine;

interface NativeEnumeratorAddon {
  readonly apiVersion?: () => number;
  readonly InProcessRevmEngine?: NativeInProcessRevmEngineCtor;
}

interface InProcStreamResponse {
  readonly op?: string;
  readonly spec?: string;
  readonly parentHash?: string;
  readonly staleParent?: boolean;
  readonly missingCodeBundleIds?: string[];
  readonly knownCodeBundleIds?: string[];
  readonly cachedCodeAddresses?: string[];
  readonly appliedAccounts?: number;
  readonly appliedStorage?: number;
  readonly learnedPatchesApplied?: number;
  readonly learnerEnqueued?: number;
  readonly witnessHits?: number;
  readonly witnessMisses?: number;
  readonly execMs?: number;
  readonly outcomes?: LocalR2EnvelopeOutcome[];
}

interface InProcR3aResponse {
  readonly op?: string;
  readonly ok?: boolean;
  readonly spec?: string;
  readonly parentHash?: string;
  readonly staleParent?: boolean;
  readonly missingCodeBundleIds?: string[];
  readonly cacheMiss?: string;
  readonly missKind?: string;
  readonly missAddress?: string;
  readonly missSlot?: string;
  readonly execMs?: number;
  readonly cycles?: LocalR3aCycleOutcome[];
}

interface InProcLearnJob {
  readonly generation: number;
  readonly parentHash: string;
  readonly parentNumber: number;
  readonly targetEnv: LocalR2TargetEnv;
  readonly requiredCodeBundleIds: readonly string[];
  readonly envelope?: LocalR2Envelope;
  readonly initialMissKind?: string;
  readonly initialMissAddress?: string;
  readonly initialMissSlot?: string;
  readonly initialMissDetail?: string;
  readonly preBalanceStoragePair?: readonly [string, string];
  readonly skipWitness?: boolean;
}

function mergeExtraStateDiffIntoEnvelopes(
  envelopes: readonly LocalR2Envelope[],
  extra?: SanitizedStateDiffOverrides,
): readonly LocalR2Envelope[] {
  if (!extra) return envelopes;
  const extraEntries: Array<{ readonly addrLower: string; readonly address: string; readonly pairs: ReadonlyArray<readonly [string, string]> }> = [];
  for (const [address, slotMap] of Object.entries(extra)) {
    if (!slotMap || typeof slotMap !== "object") continue;
    const pairs = Object.entries(slotMap) as Array<[string, string]>;
    if (pairs.length > 0) {
      extraEntries.push({ addrLower: address.toLowerCase(), address, pairs });
    }
  }
  if (extraEntries.length === 0) return envelopes;

  return envelopes.map((env) => {
    const nextOverrides: LocalR2AccountOverride[] = env.stateOverrides.map((ov) => ({ ...ov }));
    const indexByAddr = new Map<string, number>();
    for (let i = 0; i < nextOverrides.length; i++) {
      indexByAddr.set(nextOverrides[i]!.address.toLowerCase(), i);
    }
    let changed = false;
    for (const ext of extraEntries) {
      const existingIdx = indexByAddr.get(ext.addrLower);
      if (existingIdx === undefined) {
        indexByAddr.set(ext.addrLower, nextOverrides.length);
        nextOverrides.push({ address: ext.address, stateDiff: ext.pairs });
        changed = true;
      } else {
        const existing = nextOverrides[existingIdx]!;
        const currentDiff = existing.stateDiff ?? [];
        const presentSlots = new Set(currentDiff.map(([s]) => s.toLowerCase()));
        const additions = ext.pairs.filter(([s]) => !presentSlots.has(s.toLowerCase()));
        if (additions.length > 0) {
          nextOverrides[existingIdx] = {
            ...existing,
            stateDiff: [...currentDiff, ...additions],
          };
          changed = true;
        }
      }
    }
    return changed ? { ...env, stateOverrides: nextOverrides } : env;
  });
}

function patchR3aTemplateCalldataHex(
  templateHex: string,
  patchOffsets16: readonly number[] | undefined,
  patchOffsets32: readonly number[] | undefined,
  amount: bigint,
): string | null {
  const clean =
    templateHex.startsWith("0x") || templateHex.startsWith("0X") ? templateHex.slice(2) : templateHex;
  if ((clean.length & 1) !== 0) return null;
  const buf = Buffer.from(clean, "hex");
  if (buf.length * 2 !== clean.length) return null;
  if (amount < 0n) return null;
  const be32Hex = amount.toString(16).padStart(64, "0");
  if (be32Hex.length > 64) return null;
  const be32 = Buffer.from(be32Hex, "hex");
  for (const off of patchOffsets16 ?? []) {
    if (amount > MAX_U128 || !Number.isInteger(off) || off < 0 || off + 16 > buf.length) return null;
    be32.copy(buf, off, 16, 32);
  }
  for (const off of patchOffsets32 ?? []) {
    if (!Number.isInteger(off) || off < 0 || off + 32 > buf.length) return null;
    be32.copy(buf, off, 0, 32);
  }
  return `0x${buf.toString("hex")}`;
}

const requireNative = createRequire(import.meta.url);

function tryLoadInProcessRevmEngineCtor(): NativeInProcessRevmEngineCtor | null {
  if (process.env.SEARCHER_REVM_INPROC === "0") return null;
  if (!existsSync(RUST_ENUMERATOR_BINARY)) return null;
  try {
    verifyRustEnumerationArtifact();
    const loaded = requireNative(RUST_ENUMERATOR_BINARY) as NativeEnumeratorAddon;
    if (
      typeof loaded?.apiVersion === "function" &&
      loaded.apiVersion() === RUST_ENUMERATOR_API_VERSION &&
      typeof loaded.InProcessRevmEngine === "function"
    ) {
      return loaded.InProcessRevmEngine;
    }
  } catch {
    // Clean fallback to revm-sim child process if native addon is missing or stale.
  }
  return null;
}

function raceWithAbortAndDeadline<T>(
  promise: Promise<T>,
  opts?: { readonly signal?: AbortSignal; readonly deadlineAtMs?: number },
): Promise<T> {
  if (opts?.signal?.aborted) {
    promise.catch(() => {});
    return Promise.reject(new StateCallAbortedError("local r2 aborted", "signal"));
  }
  const now = Date.now();
  if (opts?.deadlineAtMs !== undefined && now >= opts.deadlineAtMs) {
    promise.catch(() => {});
    return Promise.reject(new StateCallAbortedError("local r2 deadline exceeded", "deadline"));
  }
  if (!opts?.signal && opts?.deadlineAtMs === undefined) {
    return promise;
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (opts.signal) {
        opts.signal.removeEventListener("abort", onAbort);
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(new StateCallAbortedError("local r2 signal aborted", "signal"));
    };
    if (opts.signal) {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    if (opts.deadlineAtMs !== undefined) {
      const remainMs = Math.max(1, opts.deadlineAtMs - now);
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(new StateCallAbortedError("local r2 deadline exceeded", "deadline"));
      }, remainMs);
      timer.unref?.();
    }
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(err);
      },
    );
  });
}

interface DaemonRawEnvelope {
  readonly epoch?: string | null;
  readonly requestId?: string | null;
  readonly ok?: boolean;
  readonly error?: string;
  readonly stream?: {
    readonly op?: string;
    readonly spec?: string;
    readonly parentHash?: string;
    readonly staleParent?: boolean;
    readonly missingCodeBundleIds?: string[];
    readonly knownCodeBundleIds?: string[];
    readonly cachedCodeAddresses?: string[];
    readonly appliedAccounts?: number;
    readonly appliedStorage?: number;
    readonly learnedPatchesApplied?: number;
    readonly learnerEnqueued?: number;
    readonly learnedAccounts?: string[];
    readonly learnedStorage?: [string, string][];
    readonly execMs?: number;
    readonly outcomes?: LocalR2EnvelopeOutcome[];
  };
}

interface InFlightIpc {
  readonly requestId: string;
  readonly op: string;
  readonly startedAtMs: number;
  readonly hardWatchdogAtMs: number;
  hardWatchdogTimer: ReturnType<typeof setTimeout> | undefined;
  abandoned: boolean;
  resolve: (env: DaemonRawEnvelope) => void;
  reject: (err: Error) => void;
}

function defaultRevmBinaryPath(): string {
  if (process.env.REVM_SIM_BIN?.trim()) return process.env.REVM_SIM_BIN.trim();
  const here = dirname(fileURLToPath(import.meta.url));
  const release = resolve(here, "../../../revm-sim/target/release/revm-sim");
  if (existsSync(release)) return release;
  return resolve(here, "../../../revm-sim/target/debug/revm-sim");
}

function assertStrictHexQuantity(val: unknown, label: string): string {
  if (typeof val !== "string" || !HEX_QUANTITY_RE.test(val)) {
    throw new Error(`prewarm RPC invalid ${label}: ${String(val)}`);
  }
  return val;
}

function assertStrictHexBytes(val: unknown, label: string): string {
  if (typeof val !== "string" || !HEX_BYTES_RE.test(val)) {
    throw new Error(`prewarm RPC invalid ${label}: ${String(val)}`);
  }
  return val.toLowerCase();
}

function assertStrictHexWord32(val: unknown, label: string): string {
  if (typeof val !== "string" || !HEX_WORD32_RE.test(val)) {
    throw new Error(`prewarm RPC invalid ${label}: ${String(val)}`);
  }
  return val.toLowerCase();
}

function isTransientRpcThrottleMessage(msg: string | undefined, code?: number): boolean {
  if (code === 429 || code === -32005) return true;
  if (!msg) return false;
  const lower = msg.toLowerCase();
  return (
    lower.includes("compute units per second") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("capacity")
  );
}

async function defaultHttpJsonRpcBatch(
  rpcUrl: string,
  calls: readonly { readonly method: string; readonly params: readonly unknown[] }[],
  signal?: AbortSignal,
): Promise<readonly unknown[]> {
  if (calls.length === 0) return [];
  const bodyStr = JSON.stringify(
    calls.map((c, idx) => ({
      jsonrpc: "2.0",
      id: idx + 1,
      method: c.method,
      params: c.params,
    })),
  );
  const maxAttempts = 4;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) throw signal.reason ?? new Error("prewarm RPC aborted");
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: bodyStr,
      ...(signal ? { signal } : {}),
    });
    if ((res.status === 429 || res.status === 502 || res.status === 503) && attempt + 1 < maxAttempts) {
      await sleepMs(180 * (1 << attempt) + Math.floor(Math.random() * 60));
      continue;
    }
    if (!res.ok) throw new Error(`prewarm RPC HTTP ${res.status}`);
    const parsed = (await res.json()) as Array<{
      id?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string };
    }>;
    if (!Array.isArray(parsed) || parsed.length !== calls.length) {
      throw new Error("prewarm RPC batch response length mismatch");
    }
    let sawTransientThrottle = false;
    const byId = new Map<number, unknown>();
    for (const item of parsed) {
      if (!item || typeof item !== "object" || typeof item.id !== "number" || !Number.isSafeInteger(item.id)) {
        throw new Error("prewarm RPC invalid batch item id");
      }
      if (byId.has(item.id)) {
        throw new Error(`prewarm RPC duplicate response id ${item.id}`);
      }
      if (item.error) {
        if (attempt + 1 < maxAttempts && isTransientRpcThrottleMessage(item.error.message, item.error.code)) {
          sawTransientThrottle = true;
          break;
        }
        throw new Error(`prewarm RPC error: ${item.error.message ?? "unknown"}`);
      }
      if (!("result" in item) || item.result === null || item.result === undefined) {
        throw new Error(`prewarm RPC null/missing result for id ${item.id}`);
      }
      byId.set(item.id, item.result);
    }
    if (sawTransientThrottle) {
      await sleepMs(180 * (1 << attempt) + Math.floor(Math.random() * 60));
      continue;
    }
    return calls.map((_, idx) => {
      if (!byId.has(idx + 1)) throw new Error(`prewarm RPC missing response id ${idx + 1}`);
      return byId.get(idx + 1);
    });
  }
  throw new Error("prewarm RPC retry attempts exhausted");
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function diffStartupPrefixResults(
  remote: readonly StartupPrefixExecutionResult[],
  local: readonly StartupPrefixExecutionResult[],
  parentHash: string,
): { readonly matched: number; readonly mismatched: number; readonly firstMismatch?: ShadowMismatchSample } {
  const n = Math.min(remote.length, local.length);
  let matched = 0;
  let mismatched = Math.abs(remote.length - local.length);
  let firstMismatch: ShadowMismatchSample | undefined;

  for (let i = 0; i < n; i++) {
    const r = remote[i]!;
    const l = local[i]!;
    let diff: string | undefined;
    if (r.kind !== l.kind) {
      diff = `kind remote=${r.kind} local=${l.kind}`;
    } else if (r.receipts.length !== l.receipts.length) {
      diff = `receipts.length remote=${r.receipts.length} local=${l.receipts.length}`;
    } else {
      for (let h = 0; h < r.receipts.length; h++) {
        const rr = r.receipts[h]!;
        const lr = l.receipts[h]!;
        if (
          rr.hop !== lr.hop ||
          rr.amountIn !== lr.amountIn ||
          rr.amountSpent !== lr.amountSpent ||
          rr.amountOut !== lr.amountOut
        ) {
          diff = `hop=${rr.hop} remote=(${rr.amountIn},${rr.amountSpent},${rr.amountOut}) local=(${lr.amountIn},${lr.amountSpent},${lr.amountOut})`;
          break;
        }
      }
      if (!diff && r.kind === "revert" && r.failure?.hop !== l.failure?.hop) {
        diff = `failure.hop remote=${r.failure?.hop ?? "none"} local=${l.failure?.hop ?? "none"}`;
      }
    }
    if (diff) {
      mismatched++;
      if (!firstMismatch) {
        firstMismatch = {
          parentHash,
          probeIndex: i,
          remoteKind: r.kind,
          localKind: l.kind,
          detail: diff,
        };
      }
    } else {
      matched++;
    }
  }
  return { matched, mismatched, ...(firstMismatch ? { firstMismatch } : {}) };
}

/**
 * Slim persistent single-child `revm-sim` controller for State-Stream `r2`.
 *
 * Design invariants:
 * - Single switch `SEARCHER_STATE_STREAM_R2_LOCAL = off | shadow | on` (default `off`).
 * - Hot path is strictly cache-only (0 synchronous RPCs); any miss/busy/stale/error falls
 *   back fail-closed to remote Alchemy `eth_simulateV1`.
 * - Non-destructive preemption: caller `AbortSignal` / deadline NEVER SIGKILLs the daemon
 *   or wipes block cache; daemon is recycled ONLY on real crash or hard watchdog wedge.
 * - Content-hash `codeBundleId` registry sends BotVM v4 / ownerProbe / recorder code once.
 * - Cross-block contract code reuse obeys EIP-6780/EIP-7702 and clears completely on reorg.
 * - P0 (hot RPC) > P1 (BlockScan refresh) > P2 (rolling hot-key prewarm) > P3 (Rust learner).
 * - Shadow mode diffs raw decoded receipts BEFORE `PropAmmBlockQuoteCache` writes and NEVER
 *   mutates production quotes.
 */
export class StateStreamLocalR2Runner {
  readonly mode: StateStreamR2LocalMode;
  readonly r3aMode: StateStreamR3aLocalMode;
  readonly hotEngineMode: HotEngineMode;
  readonly isInProcess: boolean;
  readonly isLoopbackRpc: boolean;
  readonly chainId: number;
  readonly maxThreads: number;

  private readonly rpcUrl: string | undefined;
  private readonly prewarmRpcBatch: LocalR2RpcFetcher | undefined;
  private readonly binaryPath: string;
  private readonly enableBackgroundLearner: boolean;
  private readonly hardWatchdogOverflowMs: number;
  private readonly maxHotAccounts: number;
  private readonly maxHotSlots: number;
  private readonly maxWitnessEntries: number;
  private readonly onLog: ((msg: string) => void) | undefined;

  private readonly inprocCtor: NativeInProcessRevmEngineCtor | null;
  private readonly useInProcess: boolean;
  private inprocEngine: NativeInProcessRevmEngine | null = null;
  private readonly mdbxBridge: RustRevmStateBridge | null;
  private readonly sentMdbxCodeBundleIds = new Set<string>();
  private readonly frameDiffTracker = new StreamFrameDiffTracker();
  private readonly sessionLeaseCounts = new Map<number, number>();
  private readonly sessionGenerations = new Map<number, number>();
  private readonly forceResetSessionIds = new Set<number>();
  private frameSeq = 0;

  private tryAcquireSessionLease(sessionId: number): number | null {
    if ((this.sessionLeaseCounts.get(sessionId) ?? 0) > 0) return null;
    this.sessionLeaseCounts.set(sessionId, 1);
    const gen = (this.sessionGenerations.get(sessionId) ?? 0) + 1;
    this.sessionGenerations.set(sessionId, gen);
    return gen;
  }

  private bumpAllSessionGenerations(): void {
    for (const sid of [SESSION_ID_R2, SESSION_ID_R3A_ENV, SESSION_ID_R3A_BATCH]) {
      this.sessionGenerations.set(sid, (this.sessionGenerations.get(sid) ?? 0) + 1);
    }
  }

  private invalidateSession(sessionId: number): void {
    this.sessionGenerations.set(sessionId, (this.sessionGenerations.get(sessionId) ?? 0) + 1);
    this.frameDiffTracker.resetSession(sessionId);
    this.forceResetSessionIds.add(sessionId);
  }

  private releaseSessionLease(sessionId: number, pendingNative?: Promise<unknown>): void {
    const releaseNow = () => {
      const cur = this.sessionLeaseCounts.get(sessionId) ?? 0;
      if (cur <= 1) this.sessionLeaseCounts.delete(sessionId);
      else this.sessionLeaseCounts.set(sessionId, cur - 1);
    };
    if (pendingNative) {
      void pendingNative.catch(() => {}).finally(releaseNow);
    } else {
      releaseNow();
    }
  }
  private readonly probeTemplateIdByKey = new Map<string, number>();
  private readonly r3aTemplateIdByKey = new Map<string, number>();
  private probeTemplateIdByCallRef = new WeakMap<
    LocalR2Call,
    {
      readonly from: string;
      readonly to: string;
      readonly value: string | undefined;
      readonly data: string;
      readonly id: number;
    }
  >();
  private r3aTemplateIdByCycleRef = new WeakMap<
    LocalR3aCycleInput,
    {
      readonly templateCalldataHex: string;
      readonly patchOffsets16: readonly number[] | undefined;
      readonly patchOffsets32: readonly number[] | undefined;
      readonly id: number;
    }
  >();
  private lastRecordedStateDiffRef: SanitizedStateDiffOverrides | undefined;
  private inprocLearnerGeneration = 0;
  private inprocLearnerRunning = false;
  private inprocLearnerDrainPromise: Promise<void> | null = null;
  private readonly inprocLearnerQueue: InProcLearnJob[] = [];
  private readonly inprocLearnerAttempts = new Map<string, number>();
  private witnessHitsTotal = 0;
  private witnessMissesTotal = 0;

  private proc: DaemonProc | null = null;
  private stdoutBuf = "";
  private epoch = "";
  private nextRequestId = 0;
  private activeRequest: InFlightIpc | null = null;
  private closed = false;

  private readonly codeBundleById = new Map<string, string>();
  private readonly codeBundleIdByRawRef = new Map<string, string>();
  private prestateTraceUnsupported = false;
  private bulkStorageEthCallUnsupported = false;
  private readonly sentCodeBundleIds = new Set<string>();
  /** Addresses with verified EIP-6780 immutable non-EIP-7702 contract bytecode across blocks. */
  private readonly knownImmutableContractAddrs = new Set<string>();
  private readonly hotAccounts = new Set<string>();
  private readonly hotSlots = new Map<string, Set<string>>();
  private hotSlotTotal = 0;
  private readonly prewarmedAccountsForHead = new Set<string>();
  private readonly prewarmedSlotsForHead = new Set<string>();

  private activeHead:
    | {
        readonly number: number;
        readonly hash: string;
        readonly parentHash: string;
        readonly timestamp: number;
        readonly gasLimit: number;
        readonly baseFeePerGas: number;
      }
    | null = null;
  /** Last `parentHash` confirmed accepted by the live daemon via `streamSetBlock`. */
  private syncedParentHash: string | null = null;
  /** Last head metadata confirmed on the live daemon (used for reorg detection across busy skips). */
  private syncedHead: { readonly number: number; readonly hash: string; readonly parentHash: string } | null = null;
  /** Latched reorg flag — only cleared after Rust confirms `streamSetBlock(isReorg: true)` (P0-01). */
  private pendingReorg = false;
  private prewarmSeq = 0;
  private prewarmAbort: AbortController | null = null;
  private prewarmInFlight: Promise<void> | null = null;
  private shadowInFlight: Promise<void> | null = null;
  private r3aShadowInFlight: Promise<void> | null = null;

  // Priority scheduler counters: P0 (hot-path RPC) and P1 (BlockScan refresh) preempt P2 prewarm.
  private p0Active = 0;
  private p1Active = 0;

  // Telemetry counters
  private daemonSpawnCount = 0;
  private daemonKillCount = 0;
  private hotCalls = 0;
  private localHitEnvelopes = 0;
  private localMissEnvelopes = 0;
  private fallbackBusyCount = 0;
  private fallbackStaleCount = 0;
  private fallbackErrorCount = 0;
  private prewarmRuns = 0;
  private prewarmDeferredByPriority = 0;
  private reorgResets = 0;
  private learnedPatchesAppliedTotal = 0;
  private learnerEnqueuedTotal = 0;

  private r3aLocalHitCycles = 0;
  private r3aLocalMissCycles = 0;
  private r3aLocalFallbackCycles = 0;
  private r3aLocalExecMs = 0;

  private shadowFramesScheduled = 0;
  private shadowFramesCompared = 0;
  private shadowFramesSkippedBusy = 0;
  private shadowFramesLocalIncomplete = 0;
  private shadowMatchedProbes = 0;
  private shadowMismatchedProbes = 0;
  private shadowLastMismatch: ShadowMismatchSample | undefined;

  private r3aShadowFramesScheduled = 0;
  private r3aShadowFramesCompared = 0;
  private r3aShadowHitCycles = 0;
  private r3aShadowMissCycles = 0;
  private r3aShadowMatchedTrials = 0;
  private r3aShadowMismatchedTrials = 0;
  private r3aShadowLastMismatch: R3aShadowMismatchSample | undefined;

  constructor(options: StateStreamLocalR2RunnerOptions = {}) {
    this.mode = options.mode ?? parseStateStreamR2LocalMode();
    this.r3aMode = options.r3aMode ?? "off";
    this.hotEngineMode = options.hotEngineMode ?? parseHotEngineMode();
    this.chainId = options.chainId ?? 1;
    const explicitBinary = options.binaryPath !== undefined;
    const wantInProcess =
      options.inProcess === true
        ? true
        : options.inProcess === false
          ? false
          : !explicitBinary && process.env.SEARCHER_REVM_INPROC !== "0";
    this.inprocCtor = wantInProcess
      ? (options.inprocEngineCtor ?? tryLoadInProcessRevmEngineCtor())
      : null;
    this.useInProcess = this.inprocCtor !== null;
    this.isInProcess = this.useInProcess;
    this.rpcUrl = options.rpcUrl?.trim() || undefined;
    this.isLoopbackRpc = Boolean(this.rpcUrl && isLoopbackRpcUrl(this.rpcUrl));
    const defaultLoopbackThreads = Math.min(
      LOOPBACK_HARD_MAX_INPROC_THREADS,
      Math.max(HARD_MAX_INPROC_THREADS, availableParallelism() - 2),
    );
    const threadCap = this.useInProcess
      ? this.isLoopbackRpc
        ? LOOPBACK_HARD_MAX_INPROC_THREADS
        : HARD_MAX_INPROC_THREADS
      : HARD_MAX_LOCAL_THREADS;
    const defaultThreads = this.useInProcess
      ? this.isLoopbackRpc
        ? defaultLoopbackThreads
        : HARD_MAX_INPROC_THREADS
      : HARD_MAX_LOCAL_THREADS;
    this.maxThreads = Math.max(1, Math.min(threadCap, Math.trunc(options.maxThreads ?? defaultThreads)));
    this.maxWitnessEntries = Math.max(
      0,
      Math.min(HARD_MAX_WITNESS_ENTRIES, Math.trunc(options.maxWitnessEntries ?? DEFAULT_MAX_WITNESS_ENTRIES)),
    );
    this.prewarmRpcBatch = options.prewarmRpcBatch;
    this.binaryPath = options.binaryPath ?? defaultRevmBinaryPath();
    const disableZombieLoops = shouldDisableZombieR2LocalLoops(this.hotEngineMode);
    this.enableBackgroundLearner = disableZombieLoops
      ? false
      : (options.enableBackgroundLearner ?? true);
    this.hardWatchdogOverflowMs = Math.max(50, options.hardWatchdogOverflowMs ?? HARD_WATCHDOG_OVERFLOW_MS);
    const defaultHotAccounts = this.r3aMode !== "off" ? DEFAULT_R3A_MAX_HOT_ACCOUNTS : DEFAULT_MAX_HOT_ACCOUNTS;
    const defaultHotSlots = this.r3aMode !== "off" ? DEFAULT_R3A_MAX_HOT_SLOTS : DEFAULT_MAX_HOT_SLOTS;
    this.maxHotAccounts = Math.max(16, options.maxHotAccounts ?? defaultHotAccounts);
    this.maxHotSlots = Math.max(32, options.maxHotSlots ?? defaultHotSlots);
    this.onLog = options.onLog;
    this.mdbxBridge =
      this.hotEngineMode === "legacy"
        ? null
        : options.mdbxBridge !== undefined
          ? options.mdbxBridge
          : options.inprocEngineCtor !== undefined
            ? null
            : options.hotEngineMode !== undefined && options.hotEngineMode !== "mdbx"
              ? null
              : getConfiguredRustRevmStateBridge();
    if (this.useInProcess) {
      this.epoch = randomUUID();
    }

    if (!disableZombieLoops) {
      this.addHotAccount(ADDR.WETH);
      for (const addr of options.staticHotAddresses ?? []) {
        this.addHotAccount(addr);
      }
    }
  }

  /** True when `hotEngineMode === "mdbx"` and legacy CacheDB warmup/learner/fallback loops are disabled. */
  get isMdbxDirectMode(): boolean {
    return shouldDisableZombieR2LocalLoops(this.hotEngineMode);
  }

  private get isAnyLocalEnabled(): boolean {
    return this.mode !== "off" || this.r3aMode !== "off";
  }

  /** Record hot-path local R3a execution metrics (called by EthSimulateV1Simulator in `"on"` mode). */
  recordR3aLocalStats(delta: {
    readonly hitCycles?: number;
    readonly missCycles?: number;
    readonly fallbackCycles?: number;
    readonly execMs?: number;
  }): void {
    if (delta.hitCycles) this.r3aLocalHitCycles += delta.hitCycles;
    if (delta.missCycles) this.r3aLocalMissCycles += delta.missCycles;
    if (delta.fallbackCycles) this.r3aLocalFallbackCycles += delta.fallbackCycles;
    if (delta.execMs) this.r3aLocalExecMs += delta.execMs;
  }

  /** Live ProbeWitness LRU cache stats when running in-process (null in child-process mode). */
  witnessStats(): InProcessWitnessStats | null {
    if (!this.useInProcess || !this.inprocEngine) return null;
    try {
      return JSON.parse(this.inprocEngine.witnessStats()) as InProcessWitnessStats;
    } catch {
      return null;
    }
  }

  private ensureInProcEngine(): NativeInProcessRevmEngine {
    if (this.closed) throw new Error("StateStreamLocalR2Runner is closed");
    if (this.inprocEngine) return this.inprocEngine;
    if (!this.inprocCtor) {
      throw new Error("InProcessRevmEngine unavailable on blockscan_enumerator.node");
    }
    const eng = new this.inprocCtor(this.maxThreads, this.maxWitnessEntries);
    this.inprocEngine = eng;
    this.sentCodeBundleIds.clear();
    this.frameDiffTracker.resetAll();
    this.bumpAllSessionGenerations();
    this.forceResetSessionIds.clear();
    this.probeTemplateIdByKey.clear();
    this.r3aTemplateIdByKey.clear();
    this.probeTemplateIdByCallRef = new WeakMap();
    this.r3aTemplateIdByCycleRef = new WeakMap();
    this.lastRecordedStateDiffRef = undefined;
    for (const [id, code] of this.codeBundleById) {
      eng.registerCodeBundle(id, code);
      this.sentCodeBundleIds.add(id);
    }
    return eng;
  }

  private canUseBinaryWire(
    engine: NativeInProcessRevmEngine,
    binaryMethod: keyof NativeInProcessRevmEngine,
    legacyMethods: readonly (keyof NativeInProcessRevmEngine)[] = [],
  ): boolean {
    if (this.hotEngineMode === "legacy") return false;
    if (typeof engine.supportsBinaryWire !== "function" || !engine.supportsBinaryWire()) {
      return false;
    }
    if (typeof engine[binaryMethod] !== "function") return false;
    // Preserve unit-test mock/spy compatibility: if a test monkey-patched the legacy method directly
    // as an own property on this engine instance, route through that mocked legacy method.
    for (let i = 0; i < legacyMethods.length; i++) {
      if (Object.prototype.hasOwnProperty.call(engine, legacyMethods[i]!)) {
        return false;
      }
    }
    return true;
  }

  private normalizeCallValueKey(raw: string | undefined): string {
    if (raw === undefined) return "0x0";
    const s = raw.trim().toLowerCase();
    if (s === "" || s === "0" || s === "0x0" || s === "0x00") return "0x0";
    return s;
  }

  private ensureProbeTemplateIds(
    engine: NativeInProcessRevmEngine,
    envelopes: readonly LocalR2Envelope[],
  ): ((envIdx: number, callIdx: number) => number | undefined) | undefined {
    if (typeof engine.registerProbeTemplatesBin !== "function" || envelopes.length === 0) {
      return undefined;
    }
    const pendingDefs: BinaryProbeTemplateDef[] = [];
    const pendingKeys: string[] = [];
    const pendingIdxByKey = new Map<string, number>();
    const resolvedIds: Array<Array<number | undefined>> = new Array(envelopes.length);
    const pendingTargets: Array<{ readonly envIdx: number; readonly callIdx: number; readonly call: LocalR2Call; readonly key: string }> = [];

    for (let i = 0; i < envelopes.length; i++) {
      const calls = envelopes[i]!.calls;
      const idsForEnv: Array<number | undefined> = new Array(calls.length);
      for (let c = 0; c < calls.length; c++) {
        const call = calls[c]!;
        const refHit = this.probeTemplateIdByCallRef.get(call);
        if (
          refHit !== undefined &&
          refHit.from === call.from &&
          refHit.to === call.to &&
          refHit.value === call.value &&
          refHit.data === call.data
        ) {
          idsForEnv[c] = refHit.id;
          continue;
        }
        const valKey = this.normalizeCallValueKey(call.value);
        const key = `${call.from.toLowerCase()}|${call.to.toLowerCase()}|${valKey}|${call.data.toLowerCase()}`;
        const existingId = this.probeTemplateIdByKey.get(key);
        if (existingId !== undefined) {
          idsForEnv[c] = existingId;
          this.probeTemplateIdByCallRef.set(call, {
            from: call.from,
            to: call.to,
            value: call.value,
            data: call.data,
            id: existingId,
          });
          continue;
        }
        pendingTargets.push({ envIdx: i, callIdx: c, call, key });
        if (pendingIdxByKey.has(key)) continue;
        if (this.probeTemplateIdByKey.size + pendingDefs.length >= MAX_LOCAL_PROBE_TEMPLATES) continue;
        pendingIdxByKey.set(key, pendingDefs.length);
        pendingKeys.push(key);
        pendingDefs.push({
          from: call.from,
          to: call.to,
          ...(valKey !== "0x0" ? { value: valKey } : {}),
          defaultGasLimit: call.gasLimit,
          data: call.data,
        });
      }
      resolvedIds[i] = idsForEnv;
    }

    if (pendingDefs.length > 0) {
      const regBuf = encodeRegisterProbeTemplatesBin(pendingDefs);
      const idBuf = engine.registerProbeTemplatesBin(regBuf);
      const ids = decodeU32ArrayBuffer(idBuf);
      if (ids.length !== pendingKeys.length) {
        throw new Error(
          `registerProbeTemplatesBin returned ${ids.length} ids for ${pendingKeys.length} templates`,
        );
      }
      for (let i = 0; i < ids.length; i++) {
        this.probeTemplateIdByKey.set(pendingKeys[i]!, ids[i]!);
      }
      for (let i = 0; i < pendingTargets.length; i++) {
        const t = pendingTargets[i]!;
        const id = this.probeTemplateIdByKey.get(t.key);
        if (id !== undefined) {
          resolvedIds[t.envIdx]![t.callIdx] = id;
          this.probeTemplateIdByCallRef.set(t.call, {
            from: t.call.from,
            to: t.call.to,
            value: t.call.value,
            data: t.call.data,
            id,
          });
        }
      }
    }

    return (envIdx: number, callIdx: number): number | undefined => resolvedIds[envIdx]?.[callIdx];
  }

  private ensureR3aTemplateIds(
    engine: NativeInProcessRevmEngine,
    cycles: readonly LocalR3aCycleInput[],
  ): ((cycleIdx: number) => number | undefined) | undefined {
    if (typeof engine.registerR3aTemplatesBin !== "function" || cycles.length === 0) {
      return undefined;
    }
    const pendingDefs: BinaryR3aTemplateDef[] = [];
    const pendingKeys: string[] = [];
    const pendingIdxByKey = new Map<string, number>();
    const resolvedIds: Array<number | undefined> = new Array(cycles.length);
    const pendingTargets: Array<{ readonly cycleIdx: number; readonly cyc: LocalR3aCycleInput; readonly key: string }> = [];

    for (let i = 0; i < cycles.length; i++) {
      const cyc = cycles[i]!;
      if ((cyc.calls && cyc.calls.length > 0) || !cyc.templateCalldataHex) {
        resolvedIds[i] = undefined;
        continue;
      }
      const refHit = this.r3aTemplateIdByCycleRef.get(cyc);
      if (
        refHit !== undefined &&
        refHit.templateCalldataHex === cyc.templateCalldataHex &&
        refHit.patchOffsets16 === cyc.patchOffsets16 &&
        refHit.patchOffsets32 === cyc.patchOffsets32
      ) {
        resolvedIds[i] = refHit.id;
        continue;
      }
      const p16 = cyc.patchOffsets16 ?? [];
      const p32 = cyc.patchOffsets32 ?? [];
      const key = `${p16.join(",")}|${p32.join(",")}|${cyc.templateCalldataHex.toLowerCase()}`;
      const existingId = this.r3aTemplateIdByKey.get(key);
      if (existingId !== undefined) {
        resolvedIds[i] = existingId;
        this.r3aTemplateIdByCycleRef.set(cyc, {
          templateCalldataHex: cyc.templateCalldataHex,
          patchOffsets16: cyc.patchOffsets16,
          patchOffsets32: cyc.patchOffsets32,
          id: existingId,
        });
        continue;
      }
      pendingTargets.push({ cycleIdx: i, cyc, key });
      if (pendingIdxByKey.has(key)) continue;
      if (this.r3aTemplateIdByKey.size + pendingDefs.length >= MAX_LOCAL_R3A_TEMPLATES) continue;
      pendingIdxByKey.set(key, pendingDefs.length);
      pendingKeys.push(key);
      pendingDefs.push({
        patchOffsets16: p16,
        patchOffsets32: p32,
        templateCalldataHex: cyc.templateCalldataHex,
      });
    }

    if (pendingDefs.length > 0) {
      const regBuf = encodeRegisterR3aTemplatesBin(pendingDefs);
      const idBuf = engine.registerR3aTemplatesBin(regBuf);
      const ids = decodeU32ArrayBuffer(idBuf);
      if (ids.length !== pendingKeys.length) {
        throw new Error(
          `registerR3aTemplatesBin returned ${ids.length} ids for ${pendingKeys.length} templates`,
        );
      }
      for (let i = 0; i < ids.length; i++) {
        this.r3aTemplateIdByKey.set(pendingKeys[i]!, ids[i]!);
      }
      for (let i = 0; i < pendingTargets.length; i++) {
        const t = pendingTargets[i]!;
        const id = this.r3aTemplateIdByKey.get(t.key);
        if (id !== undefined) {
          resolvedIds[t.cycleIdx] = id;
          this.r3aTemplateIdByCycleRef.set(t.cyc, {
            templateCalldataHex: t.cyc.templateCalldataHex!,
            patchOffsets16: t.cyc.patchOffsets16,
            patchOffsets32: t.cyc.patchOffsets32,
            id,
          });
        }
      }
    }

    return (cycleIdx: number): number | undefined => resolvedIds[cycleIdx];
  }

  private applyInProcMergeLearnedPatch(
    engine: NativeInProcessRevmEngine,
    input: {
      readonly parentHash: string;
      readonly accounts: readonly LocalR2BaseAccount[];
      readonly storage: readonly LocalR2StorageEntry[];
      readonly blockHashes: Readonly<Record<string, string>>;
    },
  ): { readonly staleParent: boolean; readonly cachedCodeAddresses?: readonly string[] } {
    if (this.canUseBinaryWire(engine, "mergeLearnedPatchBin", ["mergeLearnedPatch"])) {
      const reqBuf = encodeMergeLearnedPatchReqBin(input);
      const respBuf = engine.mergeLearnedPatchBin!(reqBuf);
      const decoded = decodeMergeLearnedPatchRespBin(respBuf);
      return {
        staleParent: decoded.staleParent,
        cachedCodeAddresses: decoded.cachedCodeAddresses,
      };
    }
    const raw = engine.mergeLearnedPatch(JSON.stringify(input));
    const parsed = JSON.parse(raw) as InProcStreamResponse;
    return {
      staleParent: Boolean(parsed.staleParent),
      ...(parsed.cachedCodeAddresses ? { cachedCodeAddresses: parsed.cachedCodeAddresses } : {}),
    };
  }

  private async executeInProcLearnerEnvelope(
    engine: NativeInProcessRevmEngine,
    input: {
      readonly parentHash: string;
      readonly targetEnv: LocalR2TargetEnv;
      readonly requiredCodeBundleIds: readonly string[];
      readonly skipWitness: boolean;
      readonly envelope: LocalR2Envelope;
    },
  ): Promise<InProcStreamResponse> {
    const targetEnvNorm = {
      ...input.targetEnv,
      feeRecipient: input.targetEnv.feeRecipient.toLowerCase(),
    };
    if (this.canUseBinaryWire(engine, "executeEnvelopesBinAsync", ["executeEnvelopesAsync"])) {
      // Learner runs strictly stateless (`sessionId: undefined`) so it never touches hot frame diffs.
      const reqBuf = encodeRunR2RequestBin({
        chainId: this.chainId,
        parentHash: input.parentHash,
        targetEnv: targetEnvNorm,
        skipWitness: input.skipWitness,
        maxThreads: 1,
        requiredCodeBundleIds: input.requiredCodeBundleIds,
        envelopes: [input.envelope],
      });
      const respBuf = await engine.executeEnvelopesBinAsync!(reqBuf);
      const decoded = decodeRunR2ResponseBin(respBuf, [input.envelope.id]);
      return {
        op: "streamRunR2",
        ...(decoded.spec ? { spec: decoded.spec } : {}),
        parentHash: decoded.parentHash,
        staleParent: decoded.staleParent,
        missingCodeBundleIds: [...decoded.missingCodeBundleIds],
        witnessHits: decoded.witnessHits,
        witnessMisses: decoded.witnessMisses,
        execMs: decoded.execMs,
        outcomes: decoded.outcomes,
      };
    }
    const rawJson = await engine.executeEnvelopesAsync(
      JSON.stringify({
        chainId: this.chainId,
        parentHash: input.parentHash,
        targetEnv: targetEnvNorm,
        requiredCodeBundleIds: [...input.requiredCodeBundleIds],
        maxThreads: 1,
        learnOnMiss: false,
        ...(input.skipWitness ? { skipWitness: true } : {}),
        envelopes: [input.envelope],
      }),
    );
    return JSON.parse(rawJson) as InProcStreamResponse;
  }

  /** Priority lease for P0 (hot RPC / final sim) or P1 (BlockScan pricing refresh). */
  enterPriorityWork(level: "p0" | "p1"): () => void {
    if (level === "p0") this.p0Active++;
    else this.p1Active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (level === "p0") this.p0Active = Math.max(0, this.p0Active - 1);
      else this.p1Active = Math.max(0, this.p1Active - 1);
    };
  }

  isBusy(): boolean {
    return this.activeRequest !== null;
  }

  stats(): StateStreamR2RunnerStats {
    return {
      mode: this.mode,
      r3aMode: this.r3aMode,
      ...(this.useInProcess
        ? {
            inProcess: true,
            hotEngineMode: this.hotEngineMode,
            witnessHits: this.witnessHitsTotal,
            witnessMisses: this.witnessMissesTotal,
          }
        : {}),
      daemonSpawnCount: this.daemonSpawnCount,
      daemonKillCount: this.daemonKillCount,
      hotCalls: this.hotCalls,
      localHitEnvelopes: this.localHitEnvelopes,
      localMissEnvelopes: this.localMissEnvelopes,
      fallbackBusyCount: this.fallbackBusyCount,
      fallbackStaleCount: this.fallbackStaleCount,
      fallbackErrorCount: this.fallbackErrorCount,
      prewarmRuns: this.prewarmRuns,
      prewarmDeferredByPriority: this.prewarmDeferredByPriority,
      reorgResets: this.reorgResets,
      learnedPatchesApplied: this.learnedPatchesAppliedTotal,
      learnerEnqueued: this.learnerEnqueuedTotal,
      hotAccountCount: this.hotAccounts.size,
      hotSlotCount: this.hotSlotTotal,
      r3aLocalHitCycles: this.r3aLocalHitCycles,
      r3aLocalMissCycles: this.r3aLocalMissCycles,
      r3aLocalFallbackCycles: this.r3aLocalFallbackCycles,
      r3aLocalExecMs: this.r3aLocalExecMs,
      shadow: {
        framesScheduled: this.shadowFramesScheduled,
        framesCompared: this.shadowFramesCompared,
        framesSkippedBusy: this.shadowFramesSkippedBusy,
        framesLocalIncomplete: this.shadowFramesLocalIncomplete,
        matchedProbes: this.shadowMatchedProbes,
        mismatchedProbes: this.shadowMismatchedProbes,
        ...(this.shadowLastMismatch ? { lastMismatch: this.shadowLastMismatch } : {}),
      },
      r3aShadow: {
        framesScheduled: this.r3aShadowFramesScheduled,
        framesCompared: this.r3aShadowFramesCompared,
        hitCycles: this.r3aShadowHitCycles,
        missCycles: this.r3aShadowMissCycles,
        matchedTrials: this.r3aShadowMatchedTrials,
        mismatchedTrials: this.r3aShadowMismatchedTrials,
        ...(this.r3aShadowLastMismatch ? { lastMismatch: this.r3aShadowLastMismatch } : {}),
      },
    };
  }

  private ensureMdbxCodeBundles(ids: readonly string[]): void {
    const native = this.mdbxBridge?.nativeEngine;
    if (!native) return;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      if (this.sentMdbxCodeBundleIds.has(id)) continue;
      const code = this.codeBundleById.get(id);
      if (!code) continue;
      try {
        native.registerCodeBundle(id, code);
        this.sentMdbxCodeBundleIds.add(id);
      } catch {
        // fail closed on bridge bundle registration error
      }
    }
  }

  registerCodeBundle(codeHex: string): string {
    const cachedId = this.codeBundleIdByRawRef.get(codeHex);
    if (cachedId !== undefined) {
      if (this.inprocEngine && !this.sentCodeBundleIds.has(cachedId)) {
        const norm = this.codeBundleById.get(cachedId)!;
        this.inprocEngine.registerCodeBundle(cachedId, norm);
        this.sentCodeBundleIds.add(cachedId);
      }
      if (this.mdbxBridge?.nativeEngine && !this.sentMdbxCodeBundleIds.has(cachedId)) {
        const norm = this.codeBundleById.get(cachedId);
        if (norm) {
          try {
            this.mdbxBridge.nativeEngine.registerCodeBundle(cachedId, norm);
            this.sentMdbxCodeBundleIds.add(cachedId);
          } catch {
            // fail closed
          }
        }
      }
      return cachedId;
    }
    const normalized = codeHex.toLowerCase();
    const cachedNormId = this.codeBundleIdByRawRef.get(normalized);
    const id = cachedNormId ?? keccak256(normalized);
    if (!this.codeBundleById.has(id)) {
      this.codeBundleById.set(id, normalized);
      if (this.inprocEngine) {
        this.inprocEngine.registerCodeBundle(id, normalized);
        this.sentCodeBundleIds.add(id);
      }
      if (this.mdbxBridge?.nativeEngine) {
        try {
          this.mdbxBridge.nativeEngine.registerCodeBundle(id, normalized);
          this.sentMdbxCodeBundleIds.add(id);
        } catch {
          // fail closed
        }
      }
    }
    if (this.codeBundleIdByRawRef.size < 64) {
      this.codeBundleIdByRawRef.set(codeHex, id);
      this.codeBundleIdByRawRef.set(normalized, id);
    }
    return id;
  }

  addHotAccount(address: string): void {
    const norm = address.toLowerCase();
    if (this.hotAccounts.has(norm)) {
      // Refresh recency (skip regex: already validated on insertion)
      this.hotAccounts.delete(norm);
      this.hotAccounts.add(norm);
      return;
    }
    if (!/^0x[0-9a-f]{40}$/.test(norm)) return;
    if (this.hotAccounts.size >= this.maxHotAccounts) {
      const oldest = this.hotAccounts.values().next().value;
      if (oldest) this.hotAccounts.delete(oldest);
    }
    this.hotAccounts.add(norm);
  }

  addHotSlot(address: string, slot: string): void {
    const addr = address.toLowerCase();
    const s = slot.toLowerCase();
    let set = this.hotSlots.get(addr);
    if (set && set.has(s)) {
      // Refresh true LRU recency for both slot and contract (skip regexes: already validated on insertion).
      this.addHotAccount(addr);
      set.delete(s);
      set.add(s);
      this.hotSlots.delete(addr);
      this.hotSlots.set(addr, set);
      return;
    }
    if (!/^0x[0-9a-f]{40}$/.test(addr) || !/^0x[0-9a-f]{64}$/.test(s)) return;
    this.addHotAccount(addr);
    if (this.hotSlotTotal >= this.maxHotSlots) {
      const firstEntry = this.hotSlots.entries().next().value as [string, Set<string>] | undefined;
      if (firstEntry) {
        const dropSlot = firstEntry[1].values().next().value;
        if (dropSlot) {
          firstEntry[1].delete(dropSlot);
          this.hotSlotTotal = Math.max(0, this.hotSlotTotal - 1);
        }
        if (firstEntry[1].size === 0) this.hotSlots.delete(firstEntry[0]);
      }
    }
    if (!set) {
      set = new Set<string>();
    } else {
      this.hotSlots.delete(addr);
    }
    set.add(s);
    this.hotSlotTotal++;
    this.hotSlots.set(addr, set);
  }

  private ingestLearnedKeys(
    accounts?: readonly string[],
    storage?: readonly [string, string][],
  ): void {
    if (accounts) {
      for (const a of accounts) this.addHotAccount(a);
    }
    if (storage) {
      for (const pair of storage) {
        if (Array.isArray(pair) && pair.length === 2) {
          this.addHotSlot(pair[0], pair[1]);
        }
      }
    }
  }

  recordStateDiffKeys(extraStateDiffOverrides?: SanitizedStateDiffOverrides): void {
    if (!extraStateDiffOverrides) return;
    if (extraStateDiffOverrides === this.lastRecordedStateDiffRef) return;
    this.lastRecordedStateDiffRef = extraStateDiffOverrides;
    for (const [addr, slotMap] of Object.entries(extraStateDiffOverrides)) {
      if (!slotMap || typeof slotMap !== "object") continue;
      this.addHotAccount(addr);
      for (const slot of Object.keys(slotMap)) {
        this.addHotSlot(addr, slot);
      }
    }
  }

  private ensureDaemon(): DaemonProc {
    if (this.closed) throw new Error("StateStreamLocalR2Runner is closed");
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) {
      return this.proc;
    }
    if (!existsSync(this.binaryPath)) {
      throw new Error(`revm-sim binary missing at ${this.binaryPath}`);
    }
    const child = spawn(this.binaryPath, ["serve"], {
      stdio: ["pipe", "pipe", "ignore"],
    }) as DaemonProc;
    this.daemonSpawnCount++;
    this.proc = child;
    this.stdoutBuf = "";
    this.epoch = randomUUID();
    this.nextRequestId = 0;
    this.sentCodeBundleIds.clear();
    this.knownImmutableContractAddrs.clear();
    this.syncedParentHash = null;
    this.syncedHead = null;
    this.pendingReorg = false;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      // P0-06: ignore late stdout chunks from a previously recycled child process.
      if (this.proc !== child) return;
      this.stdoutBuf += chunk;
      let nl = this.stdoutBuf.indexOf("\n");
      while (nl !== -1) {
        const line = this.stdoutBuf.slice(0, nl).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        if (line.length > 0) this.handleDaemonLine(line);
        nl = this.stdoutBuf.indexOf("\n");
      }
    });

    const onExit = (reason: string) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.stdoutBuf = "";
      this.sentCodeBundleIds.clear();
      this.knownImmutableContractAddrs.clear();
      this.syncedParentHash = null;
      this.syncedHead = null;
      this.pendingReorg = false;
      const pending = this.activeRequest;
      this.activeRequest = null;
      if (pending) {
        if (pending.hardWatchdogTimer) {
          clearTimeout(pending.hardWatchdogTimer);
          pending.hardWatchdogTimer = undefined;
        }
        if (!pending.abandoned) {
          pending.reject(new Error(`revm-sim r2 daemon exited: ${reason}`));
        }
      }
    };
    // P0-06: handle async EPIPE / stream errors on stdin & stdout so they can never crash Node.
    child.stdin.on("error", (err) => onExit(`stdin:${err.message}`));
    child.stdout.on("error", (err) => onExit(`stdout:${err.message}`));
    child.once("exit", (code, sig) => onExit(`code=${code} signal=${sig}`));
    child.once("error", (err) => onExit(err.message));
    return child;
  }

  private recycleDaemon(reason: string): void {
    const child = this.proc;
    this.proc = null;
    this.stdoutBuf = "";
    this.sentCodeBundleIds.clear();
    this.knownImmutableContractAddrs.clear();
    this.syncedParentHash = null;
    this.syncedHead = null;
    this.pendingReorg = false;
    const pending = this.activeRequest;
    this.activeRequest = null;
    if (pending) {
      if (pending.hardWatchdogTimer) {
        clearTimeout(pending.hardWatchdogTimer);
        pending.hardWatchdogTimer = undefined;
      }
      if (!pending.abandoned) {
        pending.reject(new Error(`revm-sim r2 daemon recycled: ${reason}`));
      }
    }
    if (child && child.exitCode === null && !child.killed) {
      this.daemonKillCount++;
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }

  private handleDaemonLine(line: string): void {
    let parsed: DaemonRawEnvelope;
    try {
      parsed = JSON.parse(line) as DaemonRawEnvelope;
    } catch {
      this.recycleDaemon("malformed JSON line from revm-sim");
      return;
    }
    const pending = this.activeRequest;
    if (!pending) return;
    if (parsed.epoch !== this.epoch || parsed.requestId !== pending.requestId) {
      this.recycleDaemon("requestId/epoch framing mismatch");
      return;
    }
    this.activeRequest = null;
    if (pending.hardWatchdogTimer) {
      clearTimeout(pending.hardWatchdogTimer);
      pending.hardWatchdogTimer = undefined;
    }
    if (pending.abandoned) {
      // Caller already moved on (preempted/deadline); discard cleanly without killing daemon!
      return;
    }
    if (!parsed.ok) {
      pending.reject(new Error(parsed.error ?? `revm-sim ${pending.op} failed`));
      return;
    }
    pending.resolve(parsed);
  }

  private sendIpc(
    op: string,
    payload: Record<string, unknown>,
    opts?: { readonly signal?: AbortSignal; readonly deadlineAtMs?: number },
  ): Promise<DaemonRawEnvelope> {
    if (this.activeRequest) {
      if (Date.now() > this.activeRequest.hardWatchdogAtMs) {
        this.recycleDaemon(`hard watchdog exceeded on ${this.activeRequest.op}`);
      } else {
        return Promise.reject(new Error("revm-sim r2 daemon busy"));
      }
    }
    if (opts?.signal?.aborted) {
      return Promise.reject(new StateCallAbortedError("local r2 aborted", "signal"));
    }
    const now = Date.now();
    if (opts?.deadlineAtMs !== undefined && now >= opts.deadlineAtMs) {
      return Promise.reject(new StateCallAbortedError("local r2 deadline exceeded", "deadline"));
    }

    const proc = this.ensureDaemon();
    const boundEpoch = this.epoch;
    const requestId = String(++this.nextRequestId);
    const hardWatchdogDelayMs =
      (opts?.deadlineAtMs !== undefined ? Math.max(50, opts.deadlineAtMs - now) : 2_000) +
      this.hardWatchdogOverflowMs;
    const hardWatchdogAtMs = now + hardWatchdogDelayMs;

    return new Promise<DaemonRawEnvelope>((resolvePromise, rejectPromise) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const cleanupCallerWait = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (opts?.signal) {
          opts.signal.removeEventListener("abort", onAbort);
        }
      };
      const entry: InFlightIpc = {
        requestId,
        op,
        startedAtMs: now,
        hardWatchdogAtMs,
        hardWatchdogTimer: undefined,
        abandoned: false,
        resolve: (env) => {
          if (settled) return;
          settled = true;
          cleanupCallerWait();
          resolvePromise(env);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanupCallerWait();
          rejectPromise(err);
        },
      };
      // P0-05: Active per-request hard watchdog timer — stays armed even if caller abandons via
      // AbortSignal/deadline, and recycles a genuinely wedged daemon even when callers short-circuit on isBusy().
      entry.hardWatchdogTimer = setTimeout(() => {
        if (this.proc === proc && this.epoch === boundEpoch && this.activeRequest === entry) {
          this.recycleDaemon(`hard watchdog timeout on ${op} req=${requestId}`);
        }
      }, hardWatchdogDelayMs);
      entry.hardWatchdogTimer.unref?.();

      const abandon = (err: Error) => {
        if (settled) return;
        settled = true;
        entry.abandoned = true;
        cleanupCallerWait();
        // NON-DESTRUCTIVE: do NOT kill the daemon or wipe cache on caller abort/deadline!
        // Keep `entry.hardWatchdogTimer` armed until the fast in-flight Rust reply drains.
        rejectPromise(err);
      };
      const onAbort = () => abandon(new StateCallAbortedError("local r2 signal aborted", "signal"));

      if (opts?.signal) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
      if (opts?.deadlineAtMs !== undefined) {
        const remainMs = Math.max(1, opts.deadlineAtMs - Date.now());
        timer = setTimeout(
          () => abandon(new StateCallAbortedError("local r2 deadline exceeded", "deadline")),
          remainMs,
        );
      }

      this.activeRequest = entry;
      const wire = JSON.stringify({ epoch: boundEpoch, requestId, op, ...payload }) + "\n";
      try {
        proc.stdin.write(wire);
      } catch (err) {
        if (entry.hardWatchdogTimer) {
          clearTimeout(entry.hardWatchdogTimer);
          entry.hardWatchdogTimer = undefined;
        }
        if (this.activeRequest === entry) this.activeRequest = null;
        const e = err instanceof Error ? err : new Error(String(err));
        this.recycleDaemon(`stdin write failed: ${e.message}`);
        entry.reject(e);
      }
    });
  }

  /**
   * Synchronize daemon block cache to a new canonical head. Detects reorgs automatically
   * (latching `pendingReorg` across busy/failed syncs per P0-01) and triggers bounded P2
   * hot-key prewarming when no P0/P1 work is active.
   */
  async setBlock(input: {
    readonly header: BlockScanObservedHeader;
    readonly feeRecipient?: string;
    readonly isReorg?: boolean;
    readonly baseAccounts?: readonly LocalR2BaseAccount[];
    readonly baseStorage?: readonly LocalR2StorageEntry[];
    readonly baseBlockHashes?: Readonly<Record<string, string>>;
    readonly triggerPrewarm?: boolean;
    readonly signal?: AbortSignal;
    readonly deadlineAtMs?: number;
  }): Promise<{ readonly ok: boolean; readonly isReorg: boolean; readonly skippedBusy?: boolean }> {
    if (!this.isAnyLocalEnabled || this.closed) return { ok: false, isReorg: false };

    const hashLower = input.header.hash.toLowerCase();
    const parentLower = input.header.parentHash.toLowerCase();
    const reorgVsObserved =
      this.activeHead !== null &&
      this.activeHead.hash !== hashLower &&
      (input.header.number <= this.activeHead.number || parentLower !== this.activeHead.hash);
    const reorgVsSynced =
      this.syncedHead !== null &&
      this.syncedHead.hash !== hashLower &&
      (input.header.number <= this.syncedHead.number || parentLower !== this.syncedHead.hash);
    const newlyDetectedReorg = input.isReorg === true || reorgVsObserved || reorgVsSynced;
    if (newlyDetectedReorg) {
      if (!this.pendingReorg) this.reorgResets++;
      this.pendingReorg = true;
      this.knownImmutableContractAddrs.clear();
    }
    const effectiveReorg = this.pendingReorg;

    const nextHead = {
      number: input.header.number,
      hash: hashLower,
      parentHash: parentLower,
      timestamp: input.header.timestamp,
      gasLimit: Number(input.header.gasLimit),
      baseFeePerGas: Number(input.header.baseFeePerGas ?? 1n),
    };
    const isNewBlock = this.syncedParentHash !== hashLower || effectiveReorg;
    if (this.activeHead?.hash !== hashLower || effectiveReorg) {
      if (
        this.activeHead !== null &&
        (this.hotCalls > 0 ||
          this.shadowFramesScheduled > 0 ||
          this.r3aLocalHitCycles > 0 ||
          this.r3aLocalMissCycles > 0 ||
          this.r3aShadowFramesScheduled > 0)
      ) {
        this.onLog?.(
          `[r2-local] block-stats prevBlock=${this.activeHead.number} ${JSON.stringify(this.stats())}`,
        );
      }
      // P0-08: Cancel any stale-block prewarm HTTP fetches immediately on head change or reorg.
      this.prewarmSeq++;
      this.prewarmAbort?.abort();
      this.prewarmAbort = null;
      this.prewarmedAccountsForHead.clear();
      this.prewarmedSlotsForHead.clear();
    }
    this.activeHead = nextHead;

    if (this.isMdbxDirectMode) {
      if (input.signal?.aborted) {
        throw new StateCallAbortedError("local r2 aborted", "signal");
      }
      if (input.deadlineAtMs !== undefined && Date.now() >= input.deadlineAtMs) {
        throw new StateCallAbortedError("local r2 deadline exceeded", "deadline");
      }
      if (this.codeBundleById.size > 0) {
        this.ensureMdbxCodeBundles([...this.codeBundleById.keys()]);
      }
      this.syncedParentHash = hashLower;
      this.syncedHead = { number: input.header.number, hash: hashLower, parentHash: parentLower };
      if (effectiveReorg) {
        this.pendingReorg = false;
      }
      if (isNewBlock) {
        this.prewarmedAccountsForHead.clear();
        this.prewarmedSlotsForHead.clear();
      }
      return { ok: true, isReorg: effectiveReorg };
    }

    if (this.isBusy()) {
      return { ok: false, isReorg: effectiveReorg, skippedBusy: true };
    }

    const unsentBundles: Array<{ id: string; code: string }> = [];
    for (const [id, code] of this.codeBundleById) {
      if (!this.sentCodeBundleIds.has(id)) {
        unsentBundles.push({ id, code });
      }
    }

    let cachedCodeAddresses: string[] | undefined;
    let learnedAccounts: string[] | undefined;
    let learnedStorage: [string, string][] | undefined;

    if (this.useInProcess) {
      if (input.signal?.aborted) {
        throw new StateCallAbortedError("local r2 aborted", "signal");
      }
      if (input.deadlineAtMs !== undefined && Date.now() >= input.deadlineAtMs) {
        throw new StateCallAbortedError("local r2 deadline exceeded", "deadline");
      }
      const engine = this.ensureInProcEngine();
      const targetEnvNorm: LocalR2TargetEnv = {
        number: input.header.number + 1,
        timestamp: input.header.timestamp + 12,
        gasLimit: Number(input.header.gasLimit),
        baseFeePerGas: Number(input.header.baseFeePerGas ?? 1n),
        feeRecipient: (input.feeRecipient ?? ZERO_ADDRESS).toLowerCase(),
        excessBlobGas: 0,
      };
      if (this.canUseBinaryWire(engine, "applyBaseBlockBin", ["applyBaseBlock"])) {
        const reqBuf = encodeApplyBaseBlockReqBin({
          chainId: this.chainId,
          parentHash: hashLower,
          targetEnv: targetEnvNorm,
          codeBundles: unsentBundles,
          baseAccounts: input.baseAccounts ?? [],
          baseStorage: input.baseStorage ?? [],
          baseBlockHashes: input.baseBlockHashes ?? {},
          isReorg: effectiveReorg,
        });
        const respBuf = engine.applyBaseBlockBin!(reqBuf);
        const decoded = decodeApplyBaseBlockRespBin(respBuf);
        cachedCodeAddresses = decoded.cachedCodeAddresses;
      } else {
        const rawJson = engine.applyBaseBlock(
          JSON.stringify({
            chainId: this.chainId,
            parentHash: hashLower,
            targetEnv: targetEnvNorm,
            codeBundles: unsentBundles,
            baseAccounts: input.baseAccounts ?? [],
            baseStorage: input.baseStorage ?? [],
            baseBlockHashes: input.baseBlockHashes ?? {},
            isReorg: effectiveReorg,
          }),
        );
        const parsed = JSON.parse(rawJson) as InProcStreamResponse;
        cachedCodeAddresses = parsed.cachedCodeAddresses;
      }
      if (isNewBlock) {
        this.frameDiffTracker.resetAll();
        this.bumpAllSessionGenerations();
        this.forceResetSessionIds.clear();
        this.inprocLearnerGeneration++;
        this.inprocLearnerQueue.length = 0;
        this.inprocLearnerAttempts.clear();
      }
    } else {
      const resp = await this.sendIpc(
        "streamSetBlock",
        {
          chainId: this.chainId,
          parentHash: hashLower,
          targetEnv: {
            number: input.header.number + 1,
            timestamp: input.header.timestamp + 12,
            gasLimit: Number(input.header.gasLimit),
            baseFeePerGas: Number(input.header.baseFeePerGas ?? 1n),
            feeRecipient: (input.feeRecipient ?? ZERO_ADDRESS).toLowerCase(),
            excessBlobGas: 0,
          },
          codeBundles: unsentBundles,
          baseAccounts: input.baseAccounts ?? [],
          baseStorage: input.baseStorage ?? [],
          baseBlockHashes: input.baseBlockHashes ?? {},
          isReorg: effectiveReorg,
          ...(this.enableBackgroundLearner && this.rpcUrl ? { rpcUrl: this.rpcUrl } : {}),
        },
        {
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.deadlineAtMs !== undefined ? { deadlineAtMs: input.deadlineAtMs } : {}),
        },
      );
      cachedCodeAddresses = resp.stream?.cachedCodeAddresses;
      learnedAccounts = resp.stream?.learnedAccounts;
      learnedStorage = resp.stream?.learnedStorage;
    }

    for (const b of unsentBundles) this.sentCodeBundleIds.add(b.id);
    this.syncedParentHash = hashLower;
    this.syncedHead = { number: input.header.number, hash: hashLower, parentHash: parentLower };
    // Clear `pendingReorg` ONLY after Rust confirmed `streamSetBlock` with `effectiveReorg`!
    if (effectiveReorg) {
      this.pendingReorg = false;
    }
    if (cachedCodeAddresses) {
      this.knownImmutableContractAddrs.clear();
      for (const a of cachedCodeAddresses) {
        this.knownImmutableContractAddrs.add(a.toLowerCase());
      }
    }
    this.ingestLearnedKeys(learnedAccounts, learnedStorage);

    if (isNewBlock) {
      this.prewarmedAccountsForHead.clear();
      this.prewarmedSlotsForHead.clear();
    }
    if (input.feeRecipient && input.feeRecipient.toLowerCase() !== ZERO_ADDRESS) {
      this.addHotAccount(input.feeRecipient);
    }

    if (isNewBlock && input.triggerPrewarm !== false && (this.prewarmRpcBatch || this.rpcUrl)) {
      this.prewarmAbort?.abort();
      const prewarmCtrl = new AbortController();
      this.prewarmAbort = prewarmCtrl;
      const seq = ++this.prewarmSeq;
      const startEpoch = this.epoch;
      const tracked: Promise<void> = this.runPrewarmForHead(hashLower, seq, startEpoch, prewarmCtrl.signal)
        .catch((err) => {
          if (prewarmCtrl.signal.aborted) return;
          this.onLog?.(`[r2-local] prewarm error block=${input.header.number}: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          if (this.prewarmInFlight === tracked) this.prewarmInFlight = null;
          if (this.prewarmAbort === prewarmCtrl) this.prewarmAbort = null;
        });
      this.prewarmInFlight = tracked;
    }

    return { ok: true, isReorg: effectiveReorg };
  }

  /** Apply canonical base accounts/storage at `parentHash` (never `mergedStateDiff`!). */
  async patchBase(input: {
    readonly parentHash: string;
    readonly accounts?: readonly LocalR2BaseAccount[];
    readonly storage?: readonly LocalR2StorageEntry[];
    readonly blockHashes?: Readonly<Record<string, string>>;
  }): Promise<{ readonly ok: boolean; readonly staleParent: boolean }> {
    if (!this.isAnyLocalEnabled || this.closed || this.isBusy()) {
      return { ok: false, staleParent: false };
    }
    if (this.isMdbxDirectMode) {
      return { ok: true, staleParent: false };
    }
    if (this.useInProcess) {
      const engine = this.ensureInProcEngine();
      const parsed = this.applyInProcMergeLearnedPatch(engine, {
        parentHash: input.parentHash.toLowerCase(),
        accounts: input.accounts ?? [],
        storage: input.storage ?? [],
        blockHashes: input.blockHashes ?? {},
      });
      if (!parsed.staleParent && parsed.cachedCodeAddresses) {
        this.knownImmutableContractAddrs.clear();
        for (const a of parsed.cachedCodeAddresses) {
          this.knownImmutableContractAddrs.add(a.toLowerCase());
        }
      }
      return { ok: true, staleParent: parsed.staleParent };
    }
    const resp = await this.sendIpc("streamPatchBase", {
      parentHash: input.parentHash.toLowerCase(),
      accounts: input.accounts ?? [],
      storage: input.storage ?? [],
      blockHashes: input.blockHashes ?? {},
    });
    if (!resp.stream?.staleParent && resp.stream?.cachedCodeAddresses) {
      this.knownImmutableContractAddrs.clear();
      for (const a of resp.stream.cachedCodeAddresses) {
        this.knownImmutableContractAddrs.add(a.toLowerCase());
      }
    }
    if (resp.stream?.learnedPatchesApplied) {
      this.learnedPatchesAppliedTotal += resp.stream.learnedPatchesApplied;
    }
    this.ingestLearnedKeys(resp.stream?.learnedAccounts, resp.stream?.learnedStorage);
    return { ok: true, staleParent: Boolean(resp.stream?.staleParent) };
  }

  /**
   * Closure-guided P2 background prewarm for a canonical base block:
   * ingests bounded `coreClosureAddresses` (core counterparty pools + flash pools + funding assets)
   * into `hotAccounts`, syncs `header` if needed, and batch-prewarms all un-warmed hot accounts and
   * previously learned slots for this block while strictly yielding to P0/P1 work and aborting on
   * any new head or reorg.
   */
  async prewarmBaseBlock(input: {
    readonly header: BlockScanObservedHeader;
    readonly feeRecipient?: string;
    readonly coreClosureAddresses?: readonly string[];
    readonly maxCoreAddresses?: number;
    readonly signal?: AbortSignal;
    readonly deadlineAtMs?: number;
  }): Promise<{ readonly ok: boolean; readonly addedAccounts: number; readonly skippedStale?: boolean }> {
    if (!this.isAnyLocalEnabled || this.closed) {
      return { ok: false, addedAccounts: 0 };
    }
    const hashLower = input.header.hash.toLowerCase();
    // Never roll back to an older canonical block height.
    if (this.activeHead !== null && input.header.number < this.activeHead.number) {
      return { ok: false, addedAccounts: 0, skippedStale: true };
    }
    if (this.isMdbxDirectMode) {
      if (this.syncedParentHash !== hashLower || this.pendingReorg) {
        const syncRes = await this.setBlock({
          header: input.header,
          ...(input.feeRecipient ? { feeRecipient: input.feeRecipient } : {}),
          triggerPrewarm: false,
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.deadlineAtMs !== undefined ? { deadlineAtMs: input.deadlineAtMs } : {}),
        });
        if (!syncRes.ok) {
          return { ok: false, addedAccounts: 0 };
        }
      }
      return { ok: true, addedAccounts: 0 };
    }
    // Bound core closure addresses so rolling hotAccounts never overflows.
    const defaultCap = Math.min(256, Math.floor(this.maxHotAccounts / 2));
    const cap = Math.max(0, Math.min(input.maxCoreAddresses ?? defaultCap, this.maxHotAccounts));
    let addedAccounts = 0;
    if (input.coreClosureAddresses && cap > 0) {
      const seen = new Set<string>();
      for (const raw of input.coreClosureAddresses) {
        if (seen.size >= cap) break;
        const norm = raw.toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(norm) || seen.has(norm)) continue;
        seen.add(norm);
        const existed = this.hotAccounts.has(norm);
        this.addHotAccount(norm);
        if (!existed) addedAccounts++;
      }
    }

    if (this.syncedParentHash !== hashLower || this.pendingReorg) {
      const syncRes = await this.setBlock({
        header: input.header,
        ...(input.feeRecipient ? { feeRecipient: input.feeRecipient } : {}),
        triggerPrewarm: false,
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.deadlineAtMs !== undefined ? { deadlineAtMs: input.deadlineAtMs } : {}),
      });
      if (!syncRes.ok) {
        return { ok: false, addedAccounts };
      }
    }

    if (!this.prewarmRpcBatch && !this.rpcUrl) {
      return { ok: true, addedAccounts };
    }
    if (this.closed || this.activeHead?.hash !== hashLower || this.syncedParentHash !== hashLower) {
      return { ok: false, addedAccounts, skippedStale: true };
    }

    // If an earlier P2 prewarm pass is already in flight for this exact head, let it finish
    // and then delta-prewarm only any newly added accounts/slots (0 wasted RPCs).
    const existing = this.prewarmInFlight;
    if (existing) {
      await existing.catch(() => {});
      if (this.closed || this.activeHead?.hash !== hashLower || this.syncedParentHash !== hashLower) {
        return { ok: false, addedAccounts, skippedStale: true };
      }
    }

    let hasUnwarmed = false;
    for (const a of this.hotAccounts) {
      if (!this.prewarmedAccountsForHead.has(a)) {
        hasUnwarmed = true;
        break;
      }
    }
    if (!hasUnwarmed) {
      outer: for (const [addr, slots] of this.hotSlots) {
        for (const s of slots) {
          if (!this.prewarmedSlotsForHead.has(`${addr}:${s}`)) {
            hasUnwarmed = true;
            break outer;
          }
        }
      }
    }
    if (!hasUnwarmed) {
      return { ok: true, addedAccounts };
    }

    this.prewarmAbort?.abort();
    const prewarmCtrl = new AbortController();
    this.prewarmAbort = prewarmCtrl;
    const seq = ++this.prewarmSeq;
    const startEpoch = this.epoch;
    const combinedSignal = input.signal
      ? AbortSignal.any([prewarmCtrl.signal, input.signal])
      : prewarmCtrl.signal;
    const tracked: Promise<void> = this.runPrewarmForHead(hashLower, seq, startEpoch, combinedSignal)
      .catch((err) => {
        if (combinedSignal.aborted) return;
        this.onLog?.(
          `[r2-local] prewarmBaseBlock error block=${input.header.number}: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        if (this.prewarmInFlight === tracked) this.prewarmInFlight = null;
        if (this.prewarmAbort === prewarmCtrl) this.prewarmAbort = null;
      });
    this.prewarmInFlight = tracked;
    await tracked;
    return { ok: true, addedAccounts };
  }

  /** Wait until any in-flight P2 prewarm finishes (useful for tests/diagnostics). */
  async waitForPrewarm(): Promise<void> {
    if (this.prewarmInFlight) await this.prewarmInFlight;
  }

  /** Wait until any in-flight shadow comparison (R2 or R3a) finishes (useful for tests/diagnostics). */
  async waitForShadow(): Promise<void> {
    const tasks: Promise<void>[] = [];
    if (this.shadowInFlight) tasks.push(this.shadowInFlight);
    if (this.r3aShadowInFlight) tasks.push(this.r3aShadowInFlight);
    if (tasks.length > 0) await Promise.all(tasks);
  }

  /** Wait until any in-flight R3a shadow comparison finishes (useful for tests/diagnostics). */
  async waitForR3aShadow(): Promise<void> {
    if (this.r3aShadowInFlight) await this.r3aShadowInFlight;
  }

  /** Wait until any in-flight in-process background learner queue drains (useful for tests/diagnostics). */
  async waitForLearner(): Promise<void> {
    while (this.inprocLearnerDrainPromise) {
      await this.inprocLearnerDrainPromise;
    }
  }

  /**
   * Yield politely to active P0/P1 work up to `PREWARM_YIELD_MAX_MS`.
   * Returns `"clear"` when P0/P1 is idle (safe to issue concurrent chunks), `"trickle"` when P0/P1
   * remained busy past the yield window (caller falls back to 1 lightweight batch chunk instead of
   * abandoning the entire 12-second block cold), or `"abort"` when closed/stale.
   */
  private async waitForP2Slot(parentHash: string, seq: number): Promise<"clear" | "trickle" | "abort"> {
    let waited = 0;
    while (this.p0Active > 0 || this.p1Active > 0) {
      if (this.closed || seq !== this.prewarmSeq || this.activeHead?.hash !== parentHash) return "abort";
      this.prewarmDeferredByPriority++;
      if (waited >= PREWARM_YIELD_MAX_MS) return "trickle";
      await sleepMs(PREWARM_YIELD_STEP_MS);
      waited += PREWARM_YIELD_STEP_MS;
    }
    return !this.closed && seq === this.prewarmSeq && this.activeHead?.hash === parentHash
      ? "clear"
      : "abort";
  }

  /**
   * Fetch canonical storage slots at `blockTag` using 26-CU `eth_call` `stateOverrides` bulk reader
   * (`<= 2,000` slots per `eth_call`, ~130 CU for 10,000 slots instead of 200,000 CU via `eth_getStorageAt`)
   * when running against live HTTP RPC (`!this.prewarmRpcBatch && Boolean(this.rpcUrl)`), with automatic
   * fail-closed fallback to standard `eth_getStorageAt` for mock test harnesses or single-slot reads.
   */
  private async fetchStorageEntriesBulk(
    fetcher: LocalR2RpcFetcher,
    blockTag: { readonly blockHash: string; readonly requireCanonical: boolean },
    pairs: ReadonlyArray<readonly [string, string]>,
    signal: AbortSignal,
  ): Promise<LocalR2StorageEntry[]> {
    if (pairs.length === 0) return [];
    const fallbackPairs: Array<readonly [string, string]> = [];
    const outEntries: LocalR2StorageEntry[] = [];

    if (!this.prewarmRpcBatch && this.rpcUrl && !this.bulkStorageEthCallUnsupported && pairs.length >= 2) {
      const eligible: Array<readonly [string, string]> = [];
      for (const [rawAddr, rawSlot] of pairs) {
        const addr = rawAddr.toLowerCase();
        const slot = rawSlot.toLowerCase();
        if (addr === BULK_STORAGE_DISPATCHER || addr === BULK_STORAGE_CALLER) {
          fallbackPairs.push([addr, slot]);
        } else {
          eligible.push([addr, slot]);
        }
      }
      if (eligible.length >= 2) {
        try {
          const calls: Array<{ method: string; params: unknown[] }> = [];
          const orderedChunks: Array<Array<[string, string]>> = [];
          for (let i = 0; i < eligible.length; i += MAX_SLOTS_PER_BULK_ETH_CALL) {
            const slice = eligible.slice(i, i + MAX_SLOTS_PER_BULK_ETH_CALL);
            const byAddr = new Map<string, string[]>();
            for (const [addr, slot] of slice) {
              let list = byAddr.get(addr);
              if (!list) byAddr.set(addr, (list = []));
              list.push(slot);
            }
            const ordered: Array<[string, string]> = [];
            const overrides: Record<string, { code?: string; balance?: string }> = {
              [BULK_STORAGE_CALLER]: { balance: "0xde0b6b3a7640000" },
              [BULK_STORAGE_DISPATCHER]: { code: BULK_SLOT_DISPATCHER_CODE },
            };
            const hexParts: string[] = ["0x"];
            for (const [addr, slots] of byAddr) {
              overrides[addr] = { code: BULK_SLOT_READER_STUB_CODE };
              hexParts.push(addr.slice(2), (slots.length * 32).toString(16).padStart(8, "0"));
              for (const s of slots) {
                const sClean = s.startsWith("0x") ? s.slice(2) : s;
                hexParts.push(sClean.padStart(64, "0"));
                ordered.push([addr, `0x${sClean.padStart(64, "0")}`]);
              }
            }
            orderedChunks.push(ordered);
            calls.push({
              method: "eth_call",
              params: [
                {
                  from: BULK_STORAGE_CALLER,
                  to: BULK_STORAGE_DISPATCHER,
                  data: hexParts.join(""),
                  gas: "0xf00000",
                },
                blockTag,
                overrides,
              ],
            });
          }
          const rawResults = await fetcher(calls, signal);
          if (!Array.isArray(rawResults) || rawResults.length !== calls.length) {
            throw new Error(`bulk storage eth_call length mismatch: expected ${calls.length}, got ${rawResults?.length}`);
          }
          const bulkEntries: LocalR2StorageEntry[] = [];
          for (let c = 0; c < orderedChunks.length; c++) {
            const ordered = orderedChunks[c]!;
            const rawHex = rawResults[c];
            if (typeof rawHex !== "string" || !HEX_BYTES_RE.test(rawHex) || rawHex.length !== 2 + ordered.length * 64) {
              throw new Error(
                `bulk storage eth_call returnData length mismatch: expected ${2 + ordered.length * 64}, got ${typeof rawHex === "string" ? rawHex.length : typeof rawHex}`,
              );
            }
            for (let k = 0; k < ordered.length; k++) {
              const [addr, slot] = ordered[k]!;
              const word = assertStrictHexWord32(
                `0x${rawHex.slice(2 + k * 64, 2 + (k + 1) * 64)}`,
                `bulkStorage(${addr}:${slot})`,
              );
              bulkEntries.push({ address: addr, slot, value: word });
            }
          }
          outEntries.push(...bulkEntries);
        } catch (bulkErr) {
          if (signal.aborted) throw bulkErr;
          const msg = (bulkErr instanceof Error ? bulkErr.message : String(bulkErr)).toLowerCase();
          if (
            msg.includes("override") ||
            msg.includes("invalid argument") ||
            msg.includes("too many arguments") ||
            msg.includes("reverted")
          ) {
            this.bulkStorageEthCallUnsupported = true;
          }
          fallbackPairs.length = 0;
          for (const p of pairs) fallbackPairs.push([p[0].toLowerCase(), p[1].toLowerCase()]);
        }
      } else {
        for (const p of eligible) fallbackPairs.push(p);
      }
    } else {
      for (const p of pairs) fallbackPairs.push([p[0].toLowerCase(), p[1].toLowerCase()]);
    }

    if (fallbackPairs.length > 0) {
      const chunks: Array<Array<readonly [string, string]>> = [];
      for (let i = 0; i < fallbackPairs.length; i += PREWARM_STORAGE_RPC_CHUNK) {
        chunks.push(fallbackPairs.slice(i, i + PREWARM_STORAGE_RPC_CHUNK));
      }
      const storageConcurrency = this.isLoopbackRpc
        ? LOOPBACK_PREWARM_STORAGE_FALLBACK_CONCURRENCY
        : PREWARM_STORAGE_FALLBACK_CONCURRENCY;
      for (let i = 0; i < chunks.length; i += storageConcurrency) {
        const wave = chunks.slice(i, i + storageConcurrency);
        const waveRes = await Promise.all(
          wave.map(async (slice) => {
            const calls = slice.map(([addr, slot]) => ({
              method: "eth_getStorageAt",
              params: [addr, slot, blockTag],
            }));
            const results = await fetcher(calls, signal);
            if (!Array.isArray(results) || results.length !== calls.length) {
              throw new Error(`storage RPC length mismatch: expected ${calls.length}, got ${results?.length}`);
            }
            return slice.map(([addr, slot], idx) => ({
              address: addr,
              slot,
              value: assertStrictHexWord32(results[idx], `storage(${addr}:${slot})`),
            }));
          }),
        );
        for (const part of waveRes) outEntries.push(...part);
      }
    }

    return outEntries;
  }

  private async runPrewarmForHead(
    parentHash: string,
    seq: number,
    startEpoch: string,
    prewarmSignal: AbortSignal,
  ): Promise<void> {
    if (this.isMdbxDirectMode) return;
    const fetcher: LocalR2RpcFetcher | undefined =
      this.prewarmRpcBatch ??
      (this.rpcUrl ? (calls, sig) => defaultHttpJsonRpcBatch(this.rpcUrl!, calls, sig) : undefined);
    if (!fetcher) return;
    const isStillCurrent = (): boolean =>
      !this.closed &&
      !prewarmSignal.aborted &&
      seq === this.prewarmSeq &&
      this.epoch === startEpoch &&
      this.syncedParentHash === parentHash;
    const initialSlot = await this.waitForP2Slot(parentHash, seq);
    if (initialSlot === "abort" || !isStillCurrent()) return;

    const blockTag = { blockHash: parentHash, requireCanonical: true };
    // Order MRU-first (`reverse()`) so active PropAMM pools, feeRecipient, WETH, and core closure pools warm in Wave #1!
    const accounts = [...this.hotAccounts].reverse().filter((a) => !this.prewarmedAccountsForHead.has(a));
    const slotPairs: Array<[string, string]> = [];
    for (const [addr, slots] of [...this.hotSlots.entries()].reverse()) {
      for (const s of [...slots].reverse()) {
        if (!this.prewarmedSlotsForHead.has(`${addr}:${s}`)) {
          slotPairs.push([addr, s]);
        }
      }
    }
    if (accounts.length === 0 && slotPairs.length === 0) return;

    this.prewarmRuns++;

    let flushChain: Promise<void> = Promise.resolve();
    const flushPrewarmDelta = (
      accountsDelta: readonly LocalR2BaseAccount[],
      storageDelta: readonly LocalR2StorageEntry[],
      immutableAddrs: readonly string[],
      nonImmutableAddrs: readonly string[],
    ): Promise<boolean> => {
      if (accountsDelta.length === 0 && storageDelta.length === 0) return Promise.resolve(true);
      const next = flushChain.then(async () => {
        let busyWaited = 0;
        while (this.isBusy() && busyWaited < PREWARM_BUSY_WAIT_MAX_MS) {
          if (!isStillCurrent()) return false;
          await sleepMs(PREWARM_BUSY_WAIT_STEP_MS);
          busyWaited += PREWARM_BUSY_WAIT_STEP_MS;
        }
        if (!isStillCurrent() || this.isBusy()) return false;
        const patchRes = await this.patchBase({
          parentHash,
          accounts: accountsDelta,
          storage: storageDelta,
        });
        if (patchRes.ok && !patchRes.staleParent && isStillCurrent()) {
          for (const a of immutableAddrs) this.knownImmutableContractAddrs.add(a);
          for (const a of nonImmutableAddrs) this.knownImmutableContractAddrs.delete(a);
          for (const acc of accountsDelta) this.prewarmedAccountsForHead.add(acc.address.toLowerCase());
          for (const st of storageDelta) {
            this.prewarmedSlotsForHead.add(`${st.address.toLowerCase()}:${st.slot.toLowerCase()}`);
          }
          return true;
        }
        return false;
      });
      flushChain = next.then(
        () => {},
        () => {},
      );
      return next;
    };

    const prewarmAccountsTask = async (): Promise<void> => {
      // Bounded CU-safe account waves on remote RPC (2 chunks/wave); 8 chunks/wave on loopback Reth.
      const accountConcurrency = this.isLoopbackRpc
        ? LOOPBACK_PREWARM_ACCOUNT_CONCURRENCY
        : PREWARM_ACCOUNT_CONCURRENCY;
      const accountChunks: string[][] = [];
      for (let i = 0; i < accounts.length; i += PREWARM_RPC_CHUNK) {
        accountChunks.push(accounts.slice(i, i + PREWARM_RPC_CHUNK));
      }
      for (let i = 0; i < accountChunks.length; i += accountConcurrency) {
        if (!isStillCurrent()) return;
        const rawWave = accountChunks.slice(i, i + accountConcurrency);
        const wave = rawWave
          .map((chunk) => chunk.filter((a) => !this.prewarmedAccountsForHead.has(a)))
          .filter((chunk) => chunk.length > 0);
        if (wave.length === 0) continue;
        const waveResults = await Promise.all(
          wave.map(async (slice) => {
            const calls: Array<{ method: string; params: unknown[] }> = [];
            const needsCode: boolean[] = [];
            for (const addr of slice) {
              const canReuseCode = this.knownImmutableContractAddrs.has(addr);
              needsCode.push(!canReuseCode);
              calls.push({ method: "eth_getBalance", params: [addr, blockTag] });
              calls.push({ method: "eth_getTransactionCount", params: [addr, blockTag] });
              if (!canReuseCode) {
                calls.push({ method: "eth_getCode", params: [addr, blockTag] });
              }
            }
            const batchSignal = AbortSignal.any([prewarmSignal, AbortSignal.timeout(PREWARM_BATCH_TIMEOUT_MS)]);
            const results = await fetcher(calls, batchSignal);
            return { slice, calls, needsCode, results };
          }),
        );
        // P0-08: Re-verify staleness immediately after `await` BEFORE touching any shared state!
        if (!isStillCurrent()) return;
        const chunkAccounts: LocalR2BaseAccount[] = [];
        const chunkImmutable: string[] = [];
        const chunkNonImmutable: string[] = [];
        for (const { slice, calls, needsCode, results } of waveResults) {
          if (!Array.isArray(results) || results.length !== calls.length) {
            throw new Error(`prewarm account RPC length mismatch: expected ${calls.length}, got ${results?.length}`);
          }
          let cursor = 0;
          for (let j = 0; j < slice.length; j++) {
            const addr = slice[j]!;
            // P0-03: Strict fail-closed validation — NEVER fabricate zero balance, nonce, or code.
            const balance = assertStrictHexQuantity(results[cursor++], `balance(${addr})`);
            const nonceHex = assertStrictHexQuantity(results[cursor++], `nonce(${addr})`);
            const nonceBig = BigInt(nonceHex);
            if (nonceBig > BigInt(Number.MAX_SAFE_INTEGER)) {
              throw new Error(`prewarm RPC nonce out of safe range for ${addr}`);
            }
            const nonce = Number(nonceBig);
            if (needsCode[j]) {
              const code = assertStrictHexBytes(results[cursor++], `code(${addr})`);
              if (isCacheableContractCodeHex(code)) {
                chunkImmutable.push(addr);
              } else {
                chunkNonImmutable.push(addr);
              }
              const isZeroBal = BigInt(balance) === 0n;
              chunkAccounts.push({
                address: addr,
                balance,
                nonce,
                ...(code !== "0x" ? { code } : {}),
                ...(isZeroBal && nonce === 0 && code === "0x" ? { exists: false } : {}),
              });
            } else {
              chunkAccounts.push({
                address: addr,
                balance,
                nonce,
                reuseCachedCode: true,
              });
            }
          }
        }
        if (!(await flushPrewarmDelta(chunkAccounts, [], chunkImmutable, chunkNonImmutable))) return;
      }
    };

    const prewarmStorageTask = async (): Promise<void> => {
      if (slotPairs.length === 0 || !isStillCurrent()) return;
      const unwarmed = slotPairs.filter(([addr, s]) => !this.prewarmedSlotsForHead.has(`${addr}:${s}`));
      if (unwarmed.length === 0) return;
      const batchSignal = AbortSignal.any([prewarmSignal, AbortSignal.timeout(PREWARM_BATCH_TIMEOUT_MS)]);
      const entries = await this.fetchStorageEntriesBulk(fetcher, blockTag, unwarmed, batchSignal);
      if (!isStillCurrent() || entries.length === 0) return;
      await flushPrewarmDelta([], entries, [], []);
    };

    await Promise.all([prewarmAccountsTask(), prewarmStorageTask()]);
  }

  /**
   * Execute R2 envelopes locally against the immutable block cache (0 synchronous RPCs).
   * Returns `{ kind: "fallback" }` immediately if daemon is busy, block is stale, or
   * code bundles need re-sync — NEVER queues unboundedly or invents missing state.
   */
  async runEnvelopes(input: {
    readonly header: BlockScanObservedHeader;
    readonly targetEnv: LocalR2TargetEnv;
    readonly requiredCodeBundleIds: readonly string[];
    readonly envelopes: readonly LocalR2Envelope[];
    readonly sharedStateOverrides?: readonly LocalR2AccountOverride[];
    readonly extraStateDiffOverrides?: SanitizedStateDiffOverrides;
    readonly signal?: AbortSignal;
    readonly deadlineAtMs?: number;
    readonly learnOnMiss?: boolean;
    /** When true (local R3a / standalone gas verification), bypasses ProbeWitnessLru lookup & insertion. */
    readonly skipWitness?: boolean;
    /** When false (shadow diffing), NEVER call `setBlock` or mutate shared runner head/cache state. */
    readonly allowSetBlock?: boolean;
  }): Promise<LocalR2RunResult> {
    const started = performance.now();
    const skipWitness = input.skipWitness === true;
    if (!skipWitness) {
      this.hotCalls++;
    }
    if (!this.isMdbxDirectMode) {
      this.recordStateDiffKeys(input.extraStateDiffOverrides);
      this.addHotAccount(input.targetEnv.feeRecipient);
    }

    if (this.closed || (skipWitness ? !this.isAnyLocalEnabled : this.mode === "off")) {
      return { kind: "fallback", reason: "disabled", execMs: 0, outcomes: [] };
    }
    if (this.isBusy()) {
      if (!skipWitness) this.fallbackBusyCount++;
      return { kind: "fallback", reason: "busy", execMs: performance.now() - started, outcomes: [] };
    }

    const parentHash = input.header.hash.toLowerCase();
    // Never let a lagging frame from an older block roll the live engine backwards via fake reorg.
    if (this.activeHead !== null && input.header.number < this.activeHead.number) {
      this.fallbackStaleCount++;
      return {
        kind: "fallback",
        reason: "stale-parent",
        staleParent: true,
        execMs: performance.now() - started,
        outcomes: [],
      };
    }
    // Ensure block & required code bundles are confirmed on the live daemon first (P0-05: bound by caller signal/deadline!).
    const blockMismatch = this.syncedParentHash !== parentHash || this.pendingReorg;
    const needsCodeSync = this.isMdbxDirectMode
      ? input.requiredCodeBundleIds.some((id) => !this.sentMdbxCodeBundleIds.has(id))
      : input.requiredCodeBundleIds.some((id) => !this.sentCodeBundleIds.has(id));
    if (blockMismatch || needsCodeSync) {
      if (input.allowSetBlock === false && blockMismatch) {
        this.fallbackStaleCount++;
        return {
          kind: "fallback",
          reason: "stale-parent",
          staleParent: true,
          execMs: performance.now() - started,
          outcomes: [],
        };
      }
      try {
        const synced = await this.setBlock({
          header: input.header,
          feeRecipient: input.targetEnv.feeRecipient,
          ...(input.allowSetBlock === false ? { triggerPrewarm: false } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.deadlineAtMs !== undefined ? { deadlineAtMs: input.deadlineAtMs } : {}),
        });
        if (!synced.ok) {
          this.fallbackBusyCount++;
          return { kind: "fallback", reason: "sync-busy", execMs: performance.now() - started, outcomes: [] };
        }
      } catch (err) {
        if (err instanceof StateCallAbortedError) {
          throw err;
        }
        this.fallbackErrorCount++;
        return {
          kind: "fallback",
          reason: `sync-error:${err instanceof Error ? err.message : String(err)}`,
          execMs: performance.now() - started,
          outcomes: [],
        };
      }
    }

    // Build sharedStateOverrides once for in-process REVM / MDBX instead of duplicating 150+ stateDiff slots
    // across 30-50 per-probe envelopes on every 100ms frame!
    const useSharedEnvelopeView = this.useInProcess || this.isMdbxDirectMode;
    let inprocSharedOverrides: LocalR2AccountOverride[] | undefined;
    if (useSharedEnvelopeView) {
      const baseShared = input.sharedStateOverrides ? [...input.sharedStateOverrides] : [];
      if (input.extraStateDiffOverrides) {
        const mergedShared = mergeExtraStateDiffIntoEnvelopes(
          [{ id: "__shared__", stateOverrides: baseShared, calls: [] }],
          input.extraStateDiffOverrides,
        );
        inprocSharedOverrides = [...mergedShared[0]!.stateOverrides];
      } else if (baseShared.length > 0) {
        inprocSharedOverrides = baseShared;
      }
    }
    const materializeFullEnvelope = (env: LocalR2Envelope): LocalR2Envelope => {
      let cur: LocalR2Envelope = env;
      if (input.sharedStateOverrides && input.sharedStateOverrides.length > 0) {
        const byAddr = new Map<string, LocalR2AccountOverride>();
        for (const ov of cur.stateOverrides) {
          byAddr.set(ov.address.toLowerCase(), ov);
        }
        const combined: LocalR2AccountOverride[] = [...cur.stateOverrides];
        for (const sh of input.sharedStateOverrides) {
          const addrLower = sh.address.toLowerCase();
          const ex = byAddr.get(addrLower);
          if (!ex) {
            byAddr.set(addrLower, sh);
            combined.push(sh);
          } else {
            const exDiff = ex.stateDiff ?? [];
            const present = new Set(exDiff.map(([s]) => s.toLowerCase()));
            const extraSlots = (sh.stateDiff ?? []).filter(([s]) => !present.has(s.toLowerCase()));
            const mergedOv: LocalR2AccountOverride = {
              address: ex.address,
              ...(ex.balance !== undefined ? { balance: ex.balance } : sh.balance !== undefined ? { balance: sh.balance } : {}),
              ...(ex.nonce !== undefined ? { nonce: ex.nonce } : sh.nonce !== undefined ? { nonce: sh.nonce } : {}),
              ...(ex.code !== undefined
                ? { code: ex.code }
                : ex.codeBundleId !== undefined
                  ? { codeBundleId: ex.codeBundleId }
                  : sh.code !== undefined
                    ? { code: sh.code }
                    : sh.codeBundleId !== undefined
                      ? { codeBundleId: sh.codeBundleId }
                      : {}),
              ...(exDiff.length + extraSlots.length > 0 ? { stateDiff: [...exDiff, ...extraSlots] } : {}),
            };
            const idx = combined.findIndex((c) => c.address.toLowerCase() === addrLower);
            if (idx >= 0) combined[idx] = mergedOv;
            byAddr.set(addrLower, mergedOv);
          }
        }
        cur = { ...cur, stateOverrides: combined };
      }
      if (input.extraStateDiffOverrides) {
        cur = mergeExtraStateDiffIntoEnvelopes([cur], input.extraStateDiffOverrides)[0]!;
      }
      return cur;
    };

    const effectiveEnvelopes = useSharedEnvelopeView
      ? input.envelopes
      : input.envelopes.map(materializeFullEnvelope);
    const remainMs =
      input.deadlineAtMs !== undefined ? Math.max(1, Math.trunc(input.deadlineAtMs - Date.now())) : undefined;
    const raceOptsOuter = {
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.deadlineAtMs !== undefined ? { deadlineAtMs: input.deadlineAtMs } : {}),
    };
    // Phase 2 MDBX miss-free R2 fast path (fails closed on stale tip, state masking, or concurrent commit).
    let mdbxFallbackReason: string | undefined;
    let mdbxStaleParent = false;
    if (this.mdbxBridge?.available) {
      this.ensureMdbxCodeBundles(input.requiredCodeBundleIds);
      const mdbxRes = await raceWithAbortAndDeadline(
        this.mdbxBridge.tryExecuteR2Envelopes({
          chainId: this.chainId,
          ...(input.allowSetBlock !== false ? { parentNumber: input.header.number } : {}),
          parentHash,
          targetEnv: {
            ...input.targetEnv,
            feeRecipient: input.targetEnv.feeRecipient.toLowerCase(),
          },
          requiredCodeBundleIds: [...input.requiredCodeBundleIds],
          ...(inprocSharedOverrides && inprocSharedOverrides.length > 0
            ? { sharedStateOverrides: inprocSharedOverrides }
            : {}),
          envelopes: effectiveEnvelopes,
          maxThreads: this.maxThreads,
          ...(remainMs !== undefined ? { deadlineMsFromNow: remainMs } : {}),
        }),
        raceOptsOuter,
      );
      if (mdbxRes.kind === "executed") {
        if (!skipWitness) {
          for (let i = 0; i < mdbxRes.outcomes.length; i++) {
            if (mdbxRes.outcomes[i]!.ok) this.localHitEnvelopes++;
            else this.localMissEnvelopes++;
          }
        }
        return {
          kind: "executed",
          staleParent: false,
          learnedPatchesApplied: 0,
          learnerEnqueued: 0,
          execMs: mdbxRes.execMs,
          outcomes: mdbxRes.outcomes as LocalR2EnvelopeOutcome[],
        };
      }
      mdbxFallbackReason = mdbxRes.reason;
      mdbxStaleParent = Boolean(mdbxRes.staleTip);
    }
    if (this.isMdbxDirectMode) {
      if (mdbxStaleParent) this.fallbackStaleCount++;
      else this.fallbackErrorCount++;
      return {
        kind: "fallback",
        reason: mdbxFallbackReason ?? "mdbx-bridge-unavailable",
        ...(mdbxStaleParent ? { staleParent: true } : {}),
        execMs: performance.now() - started,
        outcomes: [],
      };
    }
    try {
      let stream: InProcStreamResponse | DaemonRawEnvelope["stream"] | undefined;
      if (this.useInProcess) {
        const engine = this.ensureInProcEngine();
        const engineSupportsSkipWitness =
          typeof engine.supportsSkipWitness === "function" && engine.supportsSkipWitness();
        const targetEnvNorm: LocalR2TargetEnv = {
          ...input.targetEnv,
          feeRecipient: input.targetEnv.feeRecipient.toLowerCase(),
        };
        const raceOpts = {
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.deadlineAtMs !== undefined ? { deadlineAtMs: input.deadlineAtMs } : {}),
        };

        if (this.canUseBinaryWire(engine, "executeEnvelopesBinAsync", ["executeEnvelopesAsync"])) {
          const sessionId = skipWitness ? SESSION_ID_R3A_ENV : SESSION_ID_R2;
          const leaseGen =
            input.allowSetBlock !== false ? this.tryAcquireSessionLease(sessionId) : null;
          const canUseSession = leaseGen !== null;
          const sharedList = inprocSharedOverrides ?? [];
          const envelopeIds = effectiveEnvelopes.map((e) => e.id);
          const resolveProbeTemplateId = !skipWitness
            ? this.ensureProbeTemplateIds(engine, effectiveEnvelopes)
            : undefined;
          let lastNativePromise: Promise<Buffer> | undefined;

          const checkAbortedBeforeDispatch = () => {
            if (raceOpts.signal?.aborted) {
              throw new StateCallAbortedError("local r2 aborted", "signal");
            }
            if (raceOpts.deadlineAtMs !== undefined && Date.now() >= raceOpts.deadlineAtMs) {
              throw new StateCallAbortedError("local r2 deadline exceeded", "deadline");
            }
          };

          const runBinAttempt = async (forceFull: boolean) => {
            checkAbortedBeforeDispatch();
            if (!canUseSession) {
              const reqBuf = encodeRunR2RequestBin({
                chainId: this.chainId,
                parentHash,
                targetEnv: targetEnvNorm,
                skipWitness: skipWitness && engineSupportsSkipWitness,
                maxThreads: this.maxThreads,
                ...(remainMs !== undefined ? { deadlineMsFromNow: remainMs } : {}),
                requiredCodeBundleIds: input.requiredCodeBundleIds,
                sharedStateOverrides: sharedList,
                envelopes: effectiveEnvelopes,
                ...(resolveProbeTemplateId ? { resolveProbeTemplateId } : {}),
              });
              const respBuf = await raceWithAbortAndDeadline(
                engine.executeEnvelopesBinAsync!(reqBuf),
                raceOpts,
              );
              return { decoded: decodeRunR2ResponseBin(respBuf, envelopeIds), prep: undefined };
            }

            if (forceFull || this.forceResetSessionIds.has(sessionId)) {
              this.frameDiffTracker.resetSession(sessionId);
            }
            const prep = this.frameDiffTracker.prepare(sessionId, parentHash, sharedList);
            const reqBuf = encodeRunR2RequestBin({
              chainId: this.chainId,
              parentHash,
              targetEnv: targetEnvNorm,
              sessionId,
              frameSeq: ++this.frameSeq,
              isFrameDiff: prep.isDiff,
              resetSession: !prep.isDiff,
              skipWitness: skipWitness && engineSupportsSkipWitness,
              maxThreads: this.maxThreads,
              ...(remainMs !== undefined ? { deadlineMsFromNow: remainMs } : {}),
              requiredCodeBundleIds: input.requiredCodeBundleIds,
              ...(prep.isDiff ? { frameDiff: prep.diff } : { sharedStateOverrides: sharedList }),
              envelopes: effectiveEnvelopes,
              ...(resolveProbeTemplateId ? { resolveProbeTemplateId } : {}),
            });
            const nativePromise = engine.executeEnvelopesBinAsync!(reqBuf);
            lastNativePromise = nativePromise;
            try {
              const respBuf = await raceWithAbortAndDeadline(nativePromise, raceOpts);
              return { decoded: decodeRunR2ResponseBin(respBuf, envelopeIds), prep };
            } catch (err) {
              // Abort/deadline may leave native worker finishing asynchronously; force clean full-frame resync next call.
              this.invalidateSession(sessionId);
              throw err;
            }
          };

          let decoded: ReturnType<typeof decodeRunR2ResponseBin>;
          try {
            let attempt = await runBinAttempt(false);
            if (attempt.decoded.needFullFrame && canUseSession) {
              this.frameDiffTracker.resetSession(sessionId);
              attempt = await runBinAttempt(true);
            }
            decoded = attempt.decoded;
            if (decoded.needFullFrame) {
              if (canUseSession) this.invalidateSession(sessionId);
              this.fallbackErrorCount++;
              return {
                kind: "fallback",
                reason: "need-full-frame",
                execMs: decoded.execMs || performance.now() - started,
                outcomes: [],
              };
            }
            if (
              attempt.prep &&
              canUseSession &&
              this.sessionGenerations.get(sessionId) === leaseGen &&
              !decoded.staleParent &&
              decoded.missingCodeBundleIds.length === 0
            ) {
              attempt.prep.commit();
              this.forceResetSessionIds.delete(sessionId);
            }
          } finally {
            if (canUseSession) {
              this.releaseSessionLease(sessionId, lastNativePromise);
            }
          }
          stream = {
            op: "streamRunR2",
            ...(decoded.spec ? { spec: decoded.spec } : {}),
            parentHash: decoded.parentHash,
            staleParent: decoded.staleParent,
            missingCodeBundleIds: [...decoded.missingCodeBundleIds],
            witnessHits: decoded.witnessHits,
            witnessMisses: decoded.witnessMisses,
            execMs: decoded.execMs,
            outcomes: decoded.outcomes,
          };
          if (!skipWitness) {
            if (decoded.witnessHits) this.witnessHitsTotal += decoded.witnessHits;
            if (decoded.witnessMisses) this.witnessMissesTotal += decoded.witnessMisses;
          }
        } else {
          const payload = JSON.stringify({
            chainId: this.chainId,
            parentHash,
            targetEnv: targetEnvNorm,
            requiredCodeBundleIds: [...input.requiredCodeBundleIds],
            ...(inprocSharedOverrides && inprocSharedOverrides.length > 0
              ? { sharedStateOverrides: inprocSharedOverrides }
              : {}),
            maxThreads: this.maxThreads,
            ...(remainMs !== undefined ? { deadlineMsFromNow: remainMs } : {}),
            learnOnMiss: input.learnOnMiss ?? this.enableBackgroundLearner,
            ...(skipWitness && engineSupportsSkipWitness ? { skipWitness: true } : {}),
            envelopes: effectiveEnvelopes,
          });
          const rawJson = await raceWithAbortAndDeadline(
            engine.executeEnvelopesAsync(payload),
            raceOpts,
          );
          const parsedInProc = JSON.parse(rawJson) as InProcStreamResponse;
          stream = parsedInProc;
          if (!skipWitness) {
            if (parsedInProc.witnessHits) this.witnessHitsTotal += parsedInProc.witnessHits;
            if (parsedInProc.witnessMisses) this.witnessMissesTotal += parsedInProc.witnessMisses;
          }
        }
      } else {
        const resp = await this.sendIpc(
          "streamRunR2",
          {
            chainId: this.chainId,
            parentHash,
            targetEnv: {
              ...input.targetEnv,
              feeRecipient: input.targetEnv.feeRecipient.toLowerCase(),
            },
            requiredCodeBundleIds: [...input.requiredCodeBundleIds],
            maxThreads: this.maxThreads,
            ...(remainMs !== undefined ? { deadlineMsFromNow: remainMs } : {}),
            learnOnMiss: input.learnOnMiss ?? this.enableBackgroundLearner,
            envelopes: effectiveEnvelopes,
          },
          {
            ...(input.signal ? { signal: input.signal } : {}),
            ...(input.deadlineAtMs !== undefined ? { deadlineAtMs: input.deadlineAtMs } : {}),
          },
        );
        stream = resp.stream;
      }
      if (!stream) {
        this.fallbackErrorCount++;
        return { kind: "fallback", reason: "missing-stream-payload", execMs: performance.now() - started, outcomes: [] };
      }
      if (stream.staleParent) {
        if (input.allowSetBlock !== false && this.syncedParentHash === parentHash) {
          this.syncedParentHash = null;
        }
        this.fallbackStaleCount++;
        return {
          kind: "fallback",
          reason: "stale-parent",
          staleParent: true,
          execMs: performance.now() - started,
          outcomes: [],
        };
      }
      if (stream.missingCodeBundleIds && stream.missingCodeBundleIds.length > 0) {
        for (const id of stream.missingCodeBundleIds) this.sentCodeBundleIds.delete(id);
        this.fallbackStaleCount++;
        return {
          kind: "fallback",
          reason: "missing-code-bundle",
          missingCodeBundleIds: stream.missingCodeBundleIds,
          execMs: performance.now() - started,
          outcomes: [],
        };
      }
      if (stream.learnedPatchesApplied) {
        this.learnedPatchesAppliedTotal += stream.learnedPatchesApplied;
      }
      let learnerEnqueuedNow = stream.learnerEnqueued ?? 0;
      if (learnerEnqueuedNow > 0) {
        this.learnerEnqueuedTotal += learnerEnqueuedNow;
      }
      if ("learnedAccounts" in stream || "learnedStorage" in stream) {
        const daemonStream = stream as NonNullable<DaemonRawEnvelope["stream"]>;
        this.ingestLearnedKeys(daemonStream.learnedAccounts, daemonStream.learnedStorage);
      }
      const outcomes = stream.outcomes ?? [];
      const shouldLearn = input.learnOnMiss ?? this.enableBackgroundLearner;
      for (let i = 0; i < outcomes.length; i++) {
        const out = outcomes[i]!;
        if (out.ok) {
          if (!skipWitness) this.localHitEnvelopes++;
        } else {
          if (!skipWitness) this.localMissEnvelopes++;
          if (out.missAddress) this.addHotAccount(out.missAddress);
          if (out.missAddress && out.missSlot) this.addHotSlot(out.missAddress, out.missSlot);
          if (this.useInProcess && shouldLearn && out.cacheMiss && input.envelopes[i]) {
            const fullLearnEnv = materializeFullEnvelope(input.envelopes[i]!);
            const enq = this.enqueueInProcLearnJob({
              generation: this.inprocLearnerGeneration,
              parentHash,
              parentNumber: input.header.number,
              targetEnv: input.targetEnv,
              requiredCodeBundleIds: input.requiredCodeBundleIds,
              envelope: fullLearnEnv,
              ...(skipWitness ? { skipWitness: true } : {}),
              ...(out.missKind ? { initialMissKind: out.missKind } : {}),
              ...(out.missAddress ? { initialMissAddress: out.missAddress } : {}),
              ...(out.missSlot ? { initialMissSlot: out.missSlot } : {}),
            });
            if (enq) {
              learnerEnqueuedNow++;
              this.learnerEnqueuedTotal++;
            }
          }
        }
      }
      return {
        kind: "executed",
        staleParent: false,
        learnedPatchesApplied: stream.learnedPatchesApplied ?? 0,
        learnerEnqueued: learnerEnqueuedNow,
        execMs: stream.execMs ?? performance.now() - started,
        outcomes,
      };
    } catch (err) {
      if (err instanceof StateCallAbortedError) {
        throw err;
      }
      this.fallbackErrorCount++;
      return {
        kind: "fallback",
        reason: err instanceof Error ? err.message : String(err),
        execMs: performance.now() - started,
        outcomes: [],
      };
    }
  }

  /**
   * Step 3 local R3a parametric batch execution directly on `InProcessRevmEngine`.
   * Patches `amountIn` right in Rust memory and runs all cycle trials in parallel on
   * the dedicated 3-thread compute pool with 100% strict fail-closed CacheMiss semantics.
   */
  async runR3aLocalBatch(input: LocalR3aBatchInput): Promise<LocalR3aBatchResult> {
    const started = performance.now();
    if (!this.isMdbxDirectMode) {
      this.recordStateDiffKeys(input.extraStateDiffOverrides);
      this.addHotAccount(input.targetEnv.feeRecipient);
    }

    if (this.r3aMode === "off" || this.closed) {
      return { kind: "fallback", ok: false, reason: "disabled", execMs: 0, cycles: [] };
    }
    if (!this.useInProcess && !this.isMdbxDirectMode) {
      return { kind: "fallback", ok: false, reason: "inproc-unavailable", execMs: 0, cycles: [] };
    }

    const parentHash = input.header.hash.toLowerCase();
    // Never let a lagging frame or detached shadow diff from an older block roll back the live engine.
    if (this.activeHead !== null && input.header.number < this.activeHead.number) {
      return {
        kind: "fallback",
        ok: false,
        reason: "stale-parent",
        staleParent: true,
        execMs: performance.now() - started,
        cycles: [],
      };
    }
    const requiredIds = input.requiredCodeBundleIds ?? [];
    const blockMismatch = this.syncedParentHash !== parentHash || this.pendingReorg;
    const needsCodeSync = this.isMdbxDirectMode
      ? requiredIds.some((id) => !this.sentMdbxCodeBundleIds.has(id))
      : requiredIds.some((id) => !this.sentCodeBundleIds.has(id));
    if (blockMismatch || needsCodeSync) {
      if (input.allowSetBlock === false && blockMismatch) {
        return {
          kind: "fallback",
          ok: false,
          reason: "stale-parent",
          staleParent: true,
          execMs: performance.now() - started,
          cycles: [],
        };
      }
      try {
        const synced = await this.setBlock({
          header: input.header,
          feeRecipient: input.targetEnv.feeRecipient,
          ...(input.allowSetBlock === false ? { triggerPrewarm: false } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.deadlineAtMs !== undefined ? { deadlineAtMs: input.deadlineAtMs } : {}),
        });
        if (!synced.ok) {
          return { kind: "fallback", ok: false, reason: "sync-busy", execMs: performance.now() - started, cycles: [] };
        }
      } catch (err) {
        if (err instanceof StateCallAbortedError) throw err;
        return {
          kind: "fallback",
          ok: false,
          reason: `sync-error:${err instanceof Error ? err.message : String(err)}`,
          execMs: performance.now() - started,
          cycles: [],
        };
      }
    }

    const mergedStateOverrides: LocalR2AccountOverride[] = [...(input.stateOverrides ?? [])];
    if (input.extraStateDiffOverrides) {
      const existingAddrs = new Set(mergedStateOverrides.map((o) => o.address.toLowerCase()));
      for (const [addr, slotMap] of Object.entries(input.extraStateDiffOverrides)) {
        if (!slotMap || typeof slotMap !== "object" || existingAddrs.has(addr.toLowerCase())) continue;
        const pairs = Object.entries(slotMap) as Array<[string, string]>;
        if (pairs.length > 0) {
          mergedStateOverrides.push({ address: addr, stateDiff: pairs });
        }
      }
    }

    const remainMs =
      input.deadlineAtMs !== undefined ? Math.max(1, Math.trunc(input.deadlineAtMs - Date.now())) : undefined;
    const raceOptsR3a = {
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.deadlineAtMs !== undefined ? { deadlineAtMs: input.deadlineAtMs } : {}),
    };
    // Phase 2 MDBX miss-free R3a fast path (eliminates r3aFb=1; fails closed on stale tip or concurrent commit).
    let mdbxR3aFallbackReason: string | undefined;
    let mdbxR3aStaleParent = false;
    if (this.mdbxBridge?.available) {
      this.ensureMdbxCodeBundles(requiredIds);
      const mdbxR3a = await raceWithAbortAndDeadline(
        this.mdbxBridge.tryExecuteR3aBatch({
          chainId: this.chainId,
          ...(input.allowSetBlock !== false ? { parentNumber: input.header.number } : {}),
          parentHash,
          targetEnv: {
            ...input.targetEnv,
            feeRecipient: input.targetEnv.feeRecipient.toLowerCase(),
          },
          requiredCodeBundleIds: [...requiredIds],
          stateOverrides: mergedStateOverrides,
          cycles: input.cycles as unknown as readonly Record<string, unknown>[],
          maxThreads: this.maxThreads,
          ...(remainMs !== undefined ? { deadlineMsFromNow: remainMs } : {}),
        }),
        raceOptsR3a,
      );
      if (mdbxR3a.kind === "executed") {
        const allCyclesOk = mdbxR3a.cycles.every((c) => c.ok);
        return {
          kind: "executed",
          ok: allCyclesOk,
          execMs: mdbxR3a.execMs,
          cycles: mdbxR3a.cycles as unknown as LocalR3aCycleOutcome[],
        };
      }
      mdbxR3aFallbackReason = mdbxR3a.reason;
      mdbxR3aStaleParent = Boolean(mdbxR3a.staleTip);
    }
    if (this.isMdbxDirectMode) {
      return {
        kind: "fallback",
        ok: false,
        reason: mdbxR3aFallbackReason ?? "mdbx-bridge-unavailable",
        ...(mdbxR3aStaleParent ? { staleParent: true } : {}),
        execMs: performance.now() - started,
        cycles: [],
      };
    }
    try {
      const engine = this.ensureInProcEngine();
      const targetEnvNorm: LocalR2TargetEnv = {
        ...input.targetEnv,
        feeRecipient: input.targetEnv.feeRecipient.toLowerCase(),
      };
      const raceOpts = {
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.deadlineAtMs !== undefined ? { deadlineAtMs: input.deadlineAtMs } : {}),
      };

      let parsed: InProcR3aResponse;
      if (
        this.canUseBinaryWire(engine, "executeR3aBatchBinAsync", [
          "executeR3ABatchAsync",
          "executeR3aBatchAsync",
        ])
      ) {
        const sessionId = SESSION_ID_R3A_BATCH;
        const leaseGen =
          input.allowSetBlock !== false ? this.tryAcquireSessionLease(sessionId) : null;
        const canUseSession = leaseGen !== null;
        const cycleIds = input.cycles.map((c) => c.id);
        const resolveR3aTemplateId = this.ensureR3aTemplateIds(engine, input.cycles);
        let lastNativePromise: Promise<Buffer> | undefined;

        const checkAbortedBeforeDispatch = () => {
          if (raceOpts.signal?.aborted) {
            throw new StateCallAbortedError("local r2 aborted", "signal");
          }
          if (raceOpts.deadlineAtMs !== undefined && Date.now() >= raceOpts.deadlineAtMs) {
            throw new StateCallAbortedError("local r2 deadline exceeded", "deadline");
          }
        };

        const runR3aBinAttempt = async (forceFull: boolean) => {
          checkAbortedBeforeDispatch();
          if (!canUseSession) {
            const reqBuf = encodeRunR3aRequestBin({
              chainId: this.chainId,
              parentHash,
              targetEnv: targetEnvNorm,
              maxThreads: this.maxThreads,
              ...(remainMs !== undefined ? { deadlineMsFromNow: remainMs } : {}),
              requiredCodeBundleIds: requiredIds,
              stateOverrides: mergedStateOverrides,
              cycles: input.cycles,
              ...(resolveR3aTemplateId ? { resolveR3aTemplateId } : {}),
            });
            const respBuf = await raceWithAbortAndDeadline(
              engine.executeR3aBatchBinAsync!(reqBuf),
              raceOpts,
            );
            return { decoded: decodeRunR3aResponseBin(respBuf, cycleIds), prep: undefined };
          }

          if (forceFull || this.forceResetSessionIds.has(sessionId)) {
            this.frameDiffTracker.resetSession(sessionId);
          }
          const prep = this.frameDiffTracker.prepare(sessionId, parentHash, mergedStateOverrides);
          const reqBuf = encodeRunR3aRequestBin({
            chainId: this.chainId,
            parentHash,
            targetEnv: targetEnvNorm,
            sessionId,
            frameSeq: ++this.frameSeq,
            isFrameDiff: prep.isDiff,
            resetSession: !prep.isDiff,
            maxThreads: this.maxThreads,
            ...(remainMs !== undefined ? { deadlineMsFromNow: remainMs } : {}),
            requiredCodeBundleIds: requiredIds,
            ...(prep.isDiff ? { frameDiff: prep.diff } : { stateOverrides: mergedStateOverrides }),
            cycles: input.cycles,
            ...(resolveR3aTemplateId ? { resolveR3aTemplateId } : {}),
          });
          const nativePromise = engine.executeR3aBatchBinAsync!(reqBuf);
          lastNativePromise = nativePromise;
          try {
            const respBuf = await raceWithAbortAndDeadline(nativePromise, raceOpts);
            return { decoded: decodeRunR3aResponseBin(respBuf, cycleIds), prep };
          } catch (err) {
            this.invalidateSession(sessionId);
            throw err;
          }
        };

        let decoded: ReturnType<typeof decodeRunR3aResponseBin>;
        try {
          let attempt = await runR3aBinAttempt(false);
          if (attempt.decoded.needFullFrame && canUseSession) {
            this.frameDiffTracker.resetSession(sessionId);
            attempt = await runR3aBinAttempt(true);
          }
          decoded = attempt.decoded;
          if (decoded.needFullFrame) {
            if (canUseSession) this.invalidateSession(sessionId);
            return {
              kind: "fallback",
              ok: false,
              reason: "need-full-frame",
              execMs: decoded.execMs || performance.now() - started,
              cycles: [],
            };
          }
          if (
            attempt.prep &&
            canUseSession &&
            this.sessionGenerations.get(sessionId) === leaseGen &&
            !decoded.staleParent &&
            decoded.missingCodeBundleIds.length === 0
          ) {
            attempt.prep.commit();
            this.forceResetSessionIds.delete(sessionId);
          }
        } finally {
          if (canUseSession) {
            this.releaseSessionLease(sessionId, lastNativePromise);
          }
        }
        parsed = {
          op: "streamRunR3aBatch",
          ok: decoded.ok,
          ...(decoded.spec ? { spec: decoded.spec } : {}),
          parentHash: decoded.parentHash,
          staleParent: decoded.staleParent,
          missingCodeBundleIds: [...decoded.missingCodeBundleIds],
          ...(decoded.cacheMiss ? { cacheMiss: decoded.cacheMiss } : {}),
          ...(decoded.missKind ? { missKind: decoded.missKind } : {}),
          ...(decoded.missAddress ? { missAddress: decoded.missAddress } : {}),
          ...(decoded.missSlot ? { missSlot: decoded.missSlot } : {}),
          execMs: decoded.execMs,
          cycles: decoded.cycles,
        };
      } else {
        const execR3a =
          typeof engine.executeR3ABatchAsync === "function"
            ? engine.executeR3ABatchAsync.bind(engine)
            : typeof engine.executeR3aBatchAsync === "function"
              ? engine.executeR3aBatchAsync.bind(engine)
              : null;
        if (!execR3a) {
          return {
            kind: "fallback",
            ok: false,
            reason: "inproc-r3a-method-unavailable",
            execMs: performance.now() - started,
            cycles: [],
          };
        }
        const payload = JSON.stringify({
          chainId: this.chainId,
          parentHash,
          targetEnv: targetEnvNorm,
          requiredCodeBundleIds: [...requiredIds],
          stateOverrides: mergedStateOverrides,
          maxThreads: this.maxThreads,
          ...(remainMs !== undefined ? { deadlineMsFromNow: remainMs } : {}),
          cycles: input.cycles,
        });
        const rawJson = await raceWithAbortAndDeadline(execR3a(payload), raceOpts);
        parsed = JSON.parse(rawJson) as InProcR3aResponse;
      }
      if (parsed.staleParent) {
        if (input.allowSetBlock !== false && this.syncedParentHash === parentHash) {
          this.syncedParentHash = null;
        }
        return {
          kind: "fallback",
          ok: false,
          reason: "stale-parent",
          staleParent: true,
          execMs: parsed.execMs ?? performance.now() - started,
          cycles: [],
        };
      }
      if (parsed.missingCodeBundleIds && parsed.missingCodeBundleIds.length > 0) {
        for (const id of parsed.missingCodeBundleIds) this.sentCodeBundleIds.delete(id);
        return {
          kind: "fallback",
          ok: false,
          reason: "missing-code-bundle",
          missingCodeBundleIds: parsed.missingCodeBundleIds,
          execMs: parsed.execMs ?? performance.now() - started,
          cycles: [],
        };
      }
      const cycles = parsed.cycles ?? [];
      const shouldLearn = input.learnOnMiss ?? this.enableBackgroundLearner;
      for (let cIdx = 0; cIdx < cycles.length; cIdx++) {
        const cyc = cycles[cIdx]!;
        const cycIn = input.cycles[cIdx];
        let enqueuedForCycle = false;
        for (let tIdx = 0; tIdx < cyc.trials.length; tIdx++) {
          const t = cyc.trials[tIdx]!;
          if (!t.ok && t.cacheMiss) {
            if (t.missAddress) this.addHotAccount(t.missAddress);
            if (t.missAddress && t.missSlot) this.addHotSlot(t.missAddress, t.missSlot);
            if (!enqueuedForCycle && shouldLearn && (t.missAddress || t.missKind === "block_hash")) {
              let learnEnvelope: LocalR2Envelope | undefined;
              let preBalanceStoragePair: readonly [string, string] | undefined;
              if (cycIn) {
                let callDataHex: string | null = null;
                const explicitCall = cycIn.calls?.[tIdx];
                if (explicitCall?.data) {
                  callDataHex = explicitCall.data;
                } else if (cycIn.templateCalldataHex && t.amountHex) {
                  try {
                    callDataHex = patchR3aTemplateCalldataHex(
                      cycIn.templateCalldataHex,
                      cycIn.patchOffsets16,
                      cycIn.patchOffsets32,
                      BigInt(t.amountHex),
                    );
                  } catch {
                    callDataHex = null;
                  }
                }
                if (callDataHex) {
                  const calls: LocalR2Call[] = [];
                  if (cycIn.preBalanceSlot) {
                    preBalanceStoragePair = [cycIn.profitToken.toLowerCase(), cycIn.preBalanceSlot.toLowerCase()];
                  } else if (cycIn.profitToken.toLowerCase() !== ZERO_ADDRESS) {
                    calls.push({
                      from: cycIn.owner,
                      to: cycIn.profitToken,
                      data: `0x70a08231${cycIn.executor.toLowerCase().slice(2).padStart(64, "0")}`,
                      value: "0x0",
                      gasLimit: 200_000,
                      gasPrice: input.targetEnv.baseFeePerGas,
                    });
                  }
                  calls.push({
                    from: cycIn.owner,
                    to: cycIn.executor,
                    data: callDataHex,
                    value: explicitCall?.value ?? cycIn.value ?? "0x0",
                    gasLimit: explicitCall?.gasLimit ?? cycIn.gasLimit ?? 16_777_216,
                    gasPrice: explicitCall?.gasPrice ?? cycIn.gasPrice ?? input.targetEnv.baseFeePerGas,
                  });
                  const cycleOverrides =
                    cycIn.stateOverrides && cycIn.stateOverrides.length > 0
                      ? [...mergedStateOverrides, ...cycIn.stateOverrides]
                      : mergedStateOverrides;
                  learnEnvelope = {
                    id: `r3a-learn:${cycIn.id}:${t.amountHex}`,
                    stateOverrides: cycleOverrides,
                    calls,
                  };
                }
              }
              const enq = this.enqueueInProcLearnJob({
                generation: this.inprocLearnerGeneration,
                parentHash,
                parentNumber: input.header.number,
                targetEnv: input.targetEnv,
                requiredCodeBundleIds: requiredIds,
                ...(learnEnvelope ? { envelope: learnEnvelope } : {}),
                ...(preBalanceStoragePair ? { preBalanceStoragePair } : {}),
                ...(t.missKind ? { initialMissKind: t.missKind } : {}),
                ...(t.missAddress ? { initialMissAddress: t.missAddress } : {}),
                ...(t.missSlot ? { initialMissSlot: t.missSlot } : {}),
                ...(t.cacheMiss ? { initialMissDetail: t.cacheMiss } : {}),
              });
              if (enq) {
                enqueuedForCycle = true;
                this.learnerEnqueuedTotal++;
              }
            }
          }
        }
      }
      return {
        kind: "executed",
        ok: Boolean(parsed.ok),
        staleParent: false,
        ...(parsed.cacheMiss ? { cacheMiss: parsed.cacheMiss } : {}),
        ...(parsed.missKind ? { missKind: parsed.missKind } : {}),
        ...(parsed.missAddress ? { missAddress: parsed.missAddress } : {}),
        ...(parsed.missSlot ? { missSlot: parsed.missSlot } : {}),
        execMs: parsed.execMs ?? performance.now() - started,
        cycles,
      };
    } catch (err) {
      if (err instanceof StateCallAbortedError) throw err;
      return {
        kind: "fallback",
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        execMs: performance.now() - started,
        cycles: [],
      };
    }
  }

  private enqueueInProcLearnJob(job: InProcLearnJob): boolean {
    if (this.isMdbxDirectMode || !this.enableBackgroundLearner) return false;
    if (this.closed || (!this.prewarmRpcBatch && !this.rpcUrl)) return false;
    const isPriorityR3a = job.skipWitness === true;
    const maxQueue =
      this.r3aMode !== "off"
        ? isPriorityR3a
          ? MAX_INPROC_R3A_LEARNER_QUEUE
          : MAX_INPROC_LEARNER_QUEUE
        : MAX_INPROC_LEARNER_QUEUE;
    if (this.inprocLearnerQueue.length >= maxQueue) return false;
    let key: string;
    if (job.envelope && job.envelope.calls.length > 0) {
      const h = createHash("sha256");
      for (const c of job.envelope.calls) {
        h.update(c.to.toLowerCase());
        h.update(":");
        h.update(c.data.toLowerCase());
        h.update("|");
      }
      key = `${job.generation}:call:${h.digest("hex").slice(0, 24)}`;
    } else {
      key = `${job.generation}:key:${job.initialMissKind ?? ""}:${(job.initialMissAddress ?? "").toLowerCase()}:${(job.initialMissSlot ?? "").toLowerCase()}`;
    }
    const attempts = this.inprocLearnerAttempts.get(key) ?? 0;
    if (attempts >= MAX_INPROC_LEARNER_ATTEMPTS) return false;
    this.inprocLearnerAttempts.set(key, attempts + 1);
    if (isPriorityR3a) {
      this.inprocLearnerQueue.unshift(job);
    } else {
      this.inprocLearnerQueue.push(job);
    }
    if (!this.inprocLearnerRunning) {
      this.inprocLearnerRunning = true;
      const drain = this.drainInProcLearnerQueue().finally(() => {
        if (this.inprocLearnerDrainPromise === drain) {
          this.inprocLearnerDrainPromise = null;
        }
      });
      this.inprocLearnerDrainPromise = drain;
    }
    return true;
  }

  private async waitForP3LearnerSlot(job: InProcLearnJob): Promise<boolean> {
    let waited = 0;
    while (this.p0Active > 0) {
      if (
        this.closed ||
        job.generation !== this.inprocLearnerGeneration ||
        this.syncedParentHash !== job.parentHash
      ) {
        return false;
      }
      if (waited >= PREWARM_YIELD_MAX_MS) break;
      await sleepMs(PREWARM_YIELD_STEP_MS);
      waited += PREWARM_YIELD_STEP_MS;
    }
    return (
      !this.closed &&
      job.generation === this.inprocLearnerGeneration &&
      this.syncedParentHash === job.parentHash &&
      this.inprocEngine !== null
    );
  }

  private async drainInProcLearnerQueue(): Promise<void> {
    try {
      const runWorker = async (): Promise<void> => {
        while (!this.closed && this.inprocLearnerQueue.length > 0) {
          const job = this.inprocLearnerQueue.shift();
          if (!job || job.generation !== this.inprocLearnerGeneration) continue;
          try {
            await this.executeInProcLearnJob(job);
          } catch (err) {
            this.onLog?.(
              `[r2-local-inproc-learner] error: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      };
      const learnerConcurrency = this.isLoopbackRpc
        ? LOOPBACK_INPROC_LEARNER_CONCURRENCY
        : INPROC_LEARNER_CONCURRENCY;
      while (!this.closed && this.inprocLearnerQueue.length > 0) {
        const workers: Promise<void>[] = [];
        for (let w = 0; w < learnerConcurrency; w++) {
          workers.push(runWorker());
        }
        await Promise.all(workers);
      }
    } finally {
      this.inprocLearnerRunning = false;
    }
  }

  private async executeInProcLearnJob(job: InProcLearnJob): Promise<void> {
    const fetcher: LocalR2RpcFetcher | undefined =
      this.prewarmRpcBatch ??
      (this.rpcUrl ? (calls, sig) => defaultHttpJsonRpcBatch(this.rpcUrl!, calls, sig) : undefined);
    if (!fetcher || !this.inprocEngine) return;

    const isCurrent = (): boolean =>
      !this.closed &&
      job.generation === this.inprocLearnerGeneration &&
      this.syncedParentHash === job.parentHash &&
      this.inprocEngine !== null;
    const blockTag = { blockHash: job.parentHash, requireCanonical: true };

    const fetchAndMergeAccounts = async (addresses: readonly string[]): Promise<void> => {
      const unique = [...new Set(addresses.map((a) => a.toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a)))];
      if (unique.length === 0 || !isCurrent()) return;
      const calls: Array<{ method: string; params: unknown[] }> = [];
      const needsCode: boolean[] = [];
      for (const addr of unique) {
        const canReuse = this.knownImmutableContractAddrs.has(addr);
        needsCode.push(!canReuse);
        calls.push({ method: "eth_getBalance", params: [addr, blockTag] });
        calls.push({ method: "eth_getTransactionCount", params: [addr, blockTag] });
        if (!canReuse) {
          calls.push({ method: "eth_getCode", params: [addr, blockTag] });
        }
      }
      const results = await fetcher(calls, AbortSignal.timeout(INPROC_LEARNER_RPC_TIMEOUT_MS));
      if (!isCurrent() || !Array.isArray(results) || results.length !== calls.length) return;
      const accounts: LocalR2BaseAccount[] = [];
      let cursor = 0;
      for (let i = 0; i < unique.length; i++) {
        const addr = unique[i]!;
        const balance = assertStrictHexQuantity(results[cursor++], `learner balance(${addr})`);
        const nonceHex = assertStrictHexQuantity(results[cursor++], `learner nonce(${addr})`);
        const nonce = Number(BigInt(nonceHex));
        if (needsCode[i]) {
          const code = assertStrictHexBytes(results[cursor++], `learner code(${addr})`);
          const isZeroBal = BigInt(balance) === 0n;
          accounts.push({
            address: addr,
            balance,
            nonce,
            ...(code !== "0x" ? { code } : {}),
            ...(isZeroBal && nonce === 0 && code === "0x" ? { exists: false } : {}),
          });
        } else {
          accounts.push({ address: addr, balance, nonce, reuseCachedCode: true });
        }
        this.addHotAccount(addr);
      }
      const parsed = this.applyInProcMergeLearnedPatch(this.inprocEngine!, {
        parentHash: job.parentHash,
        accounts,
        storage: [],
        blockHashes: {},
      });
      if (!parsed.staleParent) {
        this.learnedPatchesAppliedTotal++;
        for (const acc of accounts) this.prewarmedAccountsForHead.add(acc.address.toLowerCase());
        if (parsed.cachedCodeAddresses) {
          this.knownImmutableContractAddrs.clear();
          for (const a of parsed.cachedCodeAddresses) {
            this.knownImmutableContractAddrs.add(a.toLowerCase());
          }
        }
      }
    };

    const fetchAndMergeStorage = async (pairs: ReadonlyArray<readonly [string, string]>): Promise<void> => {
      if (pairs.length === 0 || !isCurrent()) return;
      const storage = await this.fetchStorageEntriesBulk(
        fetcher,
        blockTag,
        pairs,
        AbortSignal.timeout(INPROC_LEARNER_RPC_TIMEOUT_MS),
      );
      if (!isCurrent() || storage.length === 0) return;
      for (const st of storage) {
        this.addHotSlot(st.address, st.slot);
      }
      const parsed = this.applyInProcMergeLearnedPatch(this.inprocEngine!, {
        parentHash: job.parentHash,
        accounts: [],
        storage,
        blockHashes: {},
      });
      if (!parsed.staleParent) {
        this.learnedPatchesAppliedTotal++;
        for (const st of storage) this.prewarmedSlotsForHead.add(`${st.address}:${st.slot}`);
      }
    };

    const fetchAndMergeBlockHash = async (targetNumber: number): Promise<void> => {
      if (!isCurrent()) return;
      if (targetNumber === job.parentNumber) {
        const parsed = this.applyInProcMergeLearnedPatch(this.inprocEngine!, {
          parentHash: job.parentHash,
          accounts: [],
          storage: [],
          blockHashes: { [String(targetNumber)]: job.parentHash },
        });
        if (!parsed.staleParent) this.learnedPatchesAppliedTotal++;
        return;
      }
      if (targetNumber > job.parentNumber || job.parentNumber - targetNumber > MAX_INPROC_ANCESTOR_WALK) {
        return;
      }
      // P0-02: walk verified parentHash ancestry strictly via eth_getBlockByHash (NEVER eth_getBlockByNumber).
      const hashes: Record<string, string> = { [String(job.parentNumber)]: job.parentHash };
      let curNum = job.parentNumber;
      let curHash = job.parentHash;
      while (curNum > targetNumber) {
        if (!isCurrent()) return;
        const results = await fetcher(
          [{ method: "eth_getBlockByHash", params: [curHash, false] }],
          AbortSignal.timeout(INPROC_LEARNER_RPC_TIMEOUT_MS),
        );
        if (!isCurrent() || !Array.isArray(results) || results.length !== 1) return;
        const blk = results[0] as { hash?: string; number?: string; parentHash?: string } | null;
        if (
          !blk ||
          typeof blk.hash !== "string" ||
          blk.hash.toLowerCase() !== curHash ||
          typeof blk.number !== "string" ||
          Number(BigInt(blk.number)) !== curNum ||
          typeof blk.parentHash !== "string"
        ) {
          return;
        }
        curHash = blk.parentHash.toLowerCase();
        curNum--;
        hashes[String(curNum)] = curHash;
      }
      const parsed = this.applyInProcMergeLearnedPatch(this.inprocEngine!, {
        parentHash: job.parentHash,
        accounts: [],
        storage: [],
        blockHashes: hashes,
      });
      if (!parsed.staleParent) this.learnedPatchesAppliedTotal++;
    };

    // Lightweight key-only learn job (fallback when no replay envelope is available).
    if (!job.envelope) {
      if (!(await this.waitForP3LearnerSlot(job))) return;
      if (job.initialMissKind === "account" && job.initialMissAddress) {
        await fetchAndMergeAccounts([job.initialMissAddress]);
      } else if (job.initialMissKind === "storage" && job.initialMissAddress && job.initialMissSlot) {
        await fetchAndMergeStorage([[job.initialMissAddress, job.initialMissSlot]]);
      } else if (job.initialMissKind === "block_hash" && job.initialMissDetail) {
        const m = job.initialMissDetail.match(/blockhash miss (\d+)/);
        if (m?.[1]) await fetchAndMergeBlockHash(Number(m[1]));
      }
      return;
    }
    const env = job.envelope;

    if (!isCurrent()) return;

    const learnerSupportsSkipWitness =
      typeof this.inprocEngine!.supportsSkipWitness === "function" &&
      this.inprocEngine!.supportsSkipWitness();

    // 0-RPC precheck: if an earlier learner job or block-start prewarm already populated the initial
    // missing slot/account while this job sat in the queue, test locally first (~0.15ms, 0 CU)!
    if (
      (job.initialMissKind === "storage" &&
        job.initialMissAddress &&
        job.initialMissSlot &&
        this.prewarmedSlotsForHead.has(
          `${job.initialMissAddress.toLowerCase()}:${job.initialMissSlot.toLowerCase()}`,
        )) ||
      (job.initialMissKind === "account" &&
        job.initialMissAddress &&
        this.prewarmedAccountsForHead.has(job.initialMissAddress.toLowerCase()))
    ) {
      if (!(await this.waitForP3LearnerSlot(job))) return;
      const quickParsed = await this.executeInProcLearnerEnvelope(this.inprocEngine!, {
        parentHash: job.parentHash,
        targetEnv: job.targetEnv,
        requiredCodeBundleIds: job.requiredCodeBundleIds,
        skipWitness: Boolean(job.skipWitness && learnerSupportsSkipWitness),
        envelope: env,
      });
      if (!isCurrent()) return;
      const quickOut = quickParsed.outcomes?.[0];
      if (quickOut?.ok) return;
      if (quickOut?.cacheMiss) {
        job = {
          ...job,
          ...(quickOut.missKind ? { initialMissKind: quickOut.missKind } : {}),
          ...(quickOut.missAddress ? { initialMissAddress: quickOut.missAddress } : {}),
          ...(quickOut.missSlot ? { initialMissSlot: quickOut.missSlot } : {}),
        };
      }
    }

    // Collect external stateDiff pairs for post-convergence base prefetching (only un-prewarmed slots!).
    const initialAddrs: string[] = [job.targetEnv.feeRecipient];
    const externalStateDiffPairs: Array<[string, string]> = [];
    for (const ov of env.stateOverrides) {
      if (ov.balance === undefined || ov.nonce === undefined || (ov.code === undefined && ov.codeBundleId === undefined)) {
        initialAddrs.push(ov.address);
      }
      if (ov.balance === undefined && ov.nonce === undefined && ov.code === undefined && ov.codeBundleId === undefined && ov.stateDiff) {
        const addrLower = ov.address.toLowerCase();
        for (const [slot] of ov.stateDiff) {
          const slotLower = slot.toLowerCase();
          if (!this.prewarmedSlotsForHead.has(`${addrLower}:${slotLower}`)) {
            externalStateDiffPairs.push([addrLower, slotLower]);
          }
        }
      }
    }
    for (const c of env.calls) {
      initialAddrs.push(c.from, c.to);
    }
    if (job.initialMissAddress) initialAddrs.push(job.initialMissAddress);

    // Helper: 1-RTT `debug_traceCall` (`prestateTracer`) multi-slot resolver (309 CU, 1 round-trip).
    // Used immediately for multi-hop `r3a` `SolverBatchProbe` cycles (`job.skipWitness === true`)
    // and account misses, and escalated to on step 2 for multi-slot `r2` probes (while 1-2 slot `r2`
    // storage misses stay on 20-CU `eth_getStorageAt`).
    const tryPrestateTrace = async (): Promise<boolean> => {
      if (
        !this.rpcUrl ||
        this.prewarmRpcBatch ||
        this.prestateTraceUnsupported ||
        job.initialMissKind === "block_hash" ||
        env.calls.length === 0 ||
        !isCurrent()
      ) {
        return false;
      }
      try {
        const call0 = env.calls[0]!;
        const taintedAccountAddrs = new Set<string>();
        const taintedSlotsByAddr = new Map<string, Set<string>>();
        const traceStateOverrides: Record<string, Record<string, unknown>> = {};
        let bundleMissing = false;
        for (const ov of env.stateOverrides) {
          const addrLower = ov.address.toLowerCase();
          const rec: Record<string, unknown> = {};
          if (ov.balance !== undefined) {
            rec.balance = ov.balance;
            taintedAccountAddrs.add(addrLower);
          }
          if (ov.nonce !== undefined) {
            rec.nonce = `0x${ov.nonce.toString(16)}`;
            taintedAccountAddrs.add(addrLower);
          }
          const resolvedCode =
            ov.code !== undefined
              ? ov.code
              : ov.codeBundleId !== undefined
                ? this.codeBundleById.get(ov.codeBundleId.toLowerCase())
                : undefined;
          if (ov.codeBundleId !== undefined && resolvedCode === undefined) {
            bundleMissing = true;
            break;
          }
          if (resolvedCode !== undefined) {
            rec.code = resolvedCode;
            taintedAccountAddrs.add(addrLower);
          }
          if (ov.stateDiff && ov.stateDiff.length > 0) {
            const diffMap: Record<string, string> = {};
            let tSet = taintedSlotsByAddr.get(addrLower);
            if (!tSet) taintedSlotsByAddr.set(addrLower, (tSet = new Set()));
            for (const [s, v] of ov.stateDiff) {
              const sLower = s.toLowerCase();
              diffMap[sLower] = v;
              tSet.add(sLower);
            }
            rec.stateDiff = diffMap;
          }
          if (Object.keys(rec).length > 0) {
            traceStateOverrides[addrLower] = rec;
          }
        }
        if (bundleMissing || !isCurrent()) return false;
        const traceParams = [
          {
            from: call0.from,
            to: call0.to,
            data: call0.data,
            value: call0.value ?? "0x0",
            gas: `0x${call0.gasLimit.toString(16)}`,
            gasPrice: `0x${(call0.gasPrice ?? job.targetEnv.baseFeePerGas).toString(16)}`,
          },
          blockTag,
          {
            tracer: "prestateTracer",
            blockOverrides: {
              number: `0x${job.targetEnv.number.toString(16)}`,
              time: `0x${job.targetEnv.timestamp.toString(16)}`,
              gasLimit: `0x${job.targetEnv.gasLimit.toString(16)}`,
              baseFeePerGas: `0x${job.targetEnv.baseFeePerGas.toString(16)}`,
              feeRecipient: job.targetEnv.feeRecipient.toLowerCase(),
              ...(job.targetEnv.prevrandao ? { prevRandao: job.targetEnv.prevrandao.toLowerCase() } : {}),
            },
            ...(Object.keys(traceStateOverrides).length > 0 ? { stateOverrides: traceStateOverrides } : {}),
          },
        ];
        const traceArr = await fetcher(
          [{ method: "debug_traceCall", params: traceParams }],
          AbortSignal.timeout(INPROC_LEARNER_RPC_TIMEOUT_MS),
        );
        if (!isCurrent() || !Array.isArray(traceArr) || !traceArr[0] || typeof traceArr[0] !== "object") {
          return false;
        }
        const prestate = traceArr[0] as Record<
          string,
          { balance?: unknown; nonce?: unknown; code?: unknown; storage?: Record<string, unknown> }
        >;
        const traceAccounts: LocalR2BaseAccount[] = [];
        const traceStorage: LocalR2StorageEntry[] = [];
        for (const [rawAddr, entry] of Object.entries(prestate)) {
          const addr = rawAddr.toLowerCase();
          if (!/^0x[0-9a-f]{40}$/.test(addr) || !entry || typeof entry !== "object") continue;
          if (!taintedAccountAddrs.has(addr)) {
            const balance =
              entry.balance !== undefined
                ? assertStrictHexQuantity(entry.balance, `prestate balance(${addr})`)
                : "0x0";
            const nonce =
              entry.nonce === undefined
                ? 0
                : typeof entry.nonce === "number" && Number.isSafeInteger(entry.nonce) && entry.nonce >= 0
                  ? entry.nonce
                  : Number(BigInt(assertStrictHexQuantity(entry.nonce, `prestate nonce(${addr})`)));
            const code =
              entry.code !== undefined ? assertStrictHexBytes(entry.code, `prestate code(${addr})`) : "0x";
            if (code === "0x" && this.knownImmutableContractAddrs.has(addr)) {
              traceAccounts.push({ address: addr, balance, nonce, reuseCachedCode: true });
            } else {
              const isZeroBal = BigInt(balance) === 0n;
              traceAccounts.push({
                address: addr,
                balance,
                nonce,
                ...(code !== "0x" ? { code } : {}),
                ...(isZeroBal && nonce === 0 && code === "0x" ? { exists: false } : {}),
              });
            }
            this.addHotAccount(addr);
          }
          if (entry.storage && typeof entry.storage === "object") {
            const taintedSlots = taintedSlotsByAddr.get(addr);
            for (const [rawSlot, rawVal] of Object.entries(entry.storage)) {
              const slot = rawSlot.toLowerCase();
              if (!HEX_WORD32_RE.test(slot) || taintedSlots?.has(slot)) continue;
              const val = assertStrictHexWord32(rawVal, `prestate storage(${addr}:${slot})`);
              traceStorage.push({ address: addr, slot, value: val });
              this.addHotSlot(addr, slot);
            }
          }
        }
        if ((traceAccounts.length > 0 || traceStorage.length > 0) && isCurrent()) {
          const parsed = this.applyInProcMergeLearnedPatch(this.inprocEngine!, {
            parentHash: job.parentHash,
            accounts: traceAccounts,
            storage: traceStorage,
            blockHashes: {},
          });
          if (!parsed.staleParent) {
            this.learnedPatchesAppliedTotal++;
            for (const acc of traceAccounts) this.prewarmedAccountsForHead.add(acc.address);
            for (const st of traceStorage) this.prewarmedSlotsForHead.add(`${st.address}:${st.slot}`);
            if (parsed.cachedCodeAddresses) {
              this.knownImmutableContractAddrs.clear();
              for (const a of parsed.cachedCodeAddresses) {
                this.knownImmutableContractAddrs.add(a.toLowerCase());
              }
            }
          }
        }
        const unwarmedInitial = initialAddrs.filter((a) => !this.prewarmedAccountsForHead.has(a.toLowerCase()));
        if (unwarmedInitial.length > 0 && isCurrent()) {
          await fetchAndMergeAccounts(unwarmedInitial);
        }
        return true;
      } catch (traceErr) {
        const msg = (traceErr instanceof Error ? traceErr.message : String(traceErr)).toLowerCase();
        if (msg.includes("unsupported") || msg.includes("method not found") || msg.includes("does not exist")) {
          this.prestateTraceUnsupported = true;
        }
        return false;
      }
    };

    const useImmediatePrestate = job.skipWitness === true || job.initialMissKind !== "storage";
    let prestateWarmed = useImmediatePrestate ? await tryPrestateTrace() : false;

    // Fast path for 1-2 slot storage/block_hash misses when immediate prestateTracer was deferred or unavailable:
    if (!prestateWarmed) {
      if (job.initialMissKind === "storage" && job.initialMissAddress && job.initialMissSlot) {
        const initSlots: Array<readonly [string, string]> = [[job.initialMissAddress, job.initialMissSlot]];
        if (job.preBalanceStoragePair) {
          initSlots.push(job.preBalanceStoragePair);
        }
        await fetchAndMergeStorage(initSlots);
      } else if (job.initialMissKind === "block_hash" && job.initialMissDetail) {
        const m = job.initialMissDetail.match(/blockhash miss (\d+)/);
        if (m?.[1]) {
          await fetchAndMergeBlockHash(Number(m[1]));
        }
      } else {
        await fetchAndMergeAccounts(initialAddrs);
      }
    }

    let lastMissKey = "";
    for (let step = 0; step < MAX_INPROC_LEARNER_STEPS && isCurrent(); step++) {
      if (!(await this.waitForP3LearnerSlot(job))) return;
      const parsed = await this.executeInProcLearnerEnvelope(this.inprocEngine!, {
        parentHash: job.parentHash,
        targetEnv: job.targetEnv,
        requiredCodeBundleIds: job.requiredCodeBundleIds,
        skipWitness: Boolean(job.skipWitness && learnerSupportsSkipWitness),
        envelope: env,
      });
      if (!isCurrent()) return;
      if (parsed.staleParent || (parsed.missingCodeBundleIds && parsed.missingCodeBundleIds.length > 0)) {
        return;
      }
      const out = parsed.outcomes?.[0];
      if (!out || out.ok || !out.cacheMiss) break;

      // Escalate multi-slot `r2` probes to 1-RTT `prestateTracer` after 2 individual slot fetches!
      if (!prestateWarmed && step >= 1 && out.missKind !== "block_hash") {
        prestateWarmed = await tryPrestateTrace();
        if (prestateWarmed) continue;
      }

      const missKey = `${out.missKind ?? ""}:${out.missAddress ?? ""}:${out.missSlot ?? ""}:${out.cacheMiss}`;
      if (missKey === lastMissKey) break;
      lastMissKey = missKey;

      if (out.missKind === "account" && out.missAddress) {
        await fetchAndMergeAccounts([out.missAddress]);
      } else if (out.missKind === "storage" && out.missAddress && out.missSlot) {
        await fetchAndMergeStorage([[out.missAddress, out.missSlot]]);
      } else if (out.missKind === "block_hash") {
        const m = out.cacheMiss.match(/blockhash miss (\d+)/);
        if (m?.[1]) {
          await fetchAndMergeBlockHash(Number(m[1]));
        } else {
          break;
        }
      } else {
        break;
      }
    }

    // Batch-prefetch canonical base values for un-prewarmed external mergedStateDiff slots once per block.
    const remainingExt = externalStateDiffPairs.filter(
      ([a, s]) => !this.prewarmedSlotsForHead.has(`${a}:${s}`),
    );
    if (remainingExt.length > 0 && isCurrent()) {
      for (let i = 0; i < remainingExt.length; i += PREWARM_STORAGE_RPC_CHUNK) {
        if (!isCurrent()) return;
        await fetchAndMergeStorage(remainingExt.slice(i, i + PREWARM_STORAGE_RPC_CHUNK));
      }
    }
  }

  /**
   * Independent pre-cache shadow diffing (`SEARCHER_STATE_STREAM_R2_LOCAL=shadow`):
   * runs at most 1 non-blocking local execution on the exact same envelopes and compares
   * decoded raw `StartupPrefixExecutionResult[]` against the authoritative remote results.
   * NEVER mutates `remoteResults` or `PropAmmBlockQuoteCache`.
   */
  scheduleShadowDiff(input: {
    readonly header: BlockScanObservedHeader;
    readonly targetEnv: LocalR2TargetEnv;
    readonly requiredCodeBundleIds: readonly string[];
    readonly envelopes: readonly LocalR2Envelope[];
    readonly extraStateDiffOverrides?: SanitizedStateDiffOverrides;
    readonly remoteResults: readonly StartupPrefixExecutionResult[];
    readonly decodeLocalOutcomes: (
      outcomes: readonly LocalR2EnvelopeOutcome[],
    ) => readonly StartupPrefixExecutionResult[] | null;
  }): void {
    if (this.mode !== "shadow" || this.closed) return;
    const parentHash = input.header.hash.toLowerCase();
    if (this.activeHead !== null && parentHash !== this.activeHead.hash) return;
    if (this.shadowInFlight || this.isBusy()) {
      this.shadowFramesSkippedBusy++;
      return;
    }
    this.shadowFramesScheduled++;
    // Deep-snapshot remote results so downstream mutation (if any) cannot race with shadow diff.
    const frozenRemote = input.remoteResults.map((r) => ({ ...r, receipts: [...r.receipts] }));
    const task = (async () => {
      try {
        const res = await this.runEnvelopes({
          header: input.header,
          targetEnv: input.targetEnv,
          requiredCodeBundleIds: input.requiredCodeBundleIds,
          envelopes: input.envelopes,
          ...(input.extraStateDiffOverrides ? { extraStateDiffOverrides: input.extraStateDiffOverrides } : {}),
          deadlineAtMs: Date.now() + 200,
          allowSetBlock: false,
        });
        if (res.kind !== "executed" || res.outcomes.length !== input.envelopes.length) {
          this.shadowFramesLocalIncomplete++;
          return;
        }
        const decodedLocal = input.decodeLocalOutcomes(res.outcomes);
        if (!decodedLocal) {
          this.shadowFramesLocalIncomplete++;
          return;
        }
        const diff = diffStartupPrefixResults(frozenRemote, decodedLocal, parentHash);
        this.shadowFramesCompared++;
        this.shadowMatchedProbes += diff.matched;
        this.shadowMismatchedProbes += diff.mismatched;
        if (diff.firstMismatch) {
          this.shadowLastMismatch = diff.firstMismatch;
          this.onLog?.(
            `[r2-local-shadow] MISMATCH block=${input.header.number} probe=${diff.firstMismatch.probeIndex} ${diff.firstMismatch.detail}`,
          );
        }
      } catch (err) {
        this.shadowFramesLocalIncomplete++;
        this.onLog?.(
          `[r2-local-shadow] error block=${input.header.number}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();
    const tracked: Promise<void> = task.finally(() => {
      if (this.shadowInFlight === tracked) this.shadowInFlight = null;
    });
    this.shadowInFlight = tracked;
  }

  /**
   * Independent pre-cache shadow verification for Step 3 local `r3a`
   * (`SEARCHER_STATE_STREAM_R3A_LOCAL=shadow`):
   * bounded single-flight, fire-and-forget, NEVER blocks or mutates remote `ParametricCycleOutcome`s.
   * Executes the exact same `SolverBatchProbe` (`0xba7c2000`) calldata locally via
   * `runEnvelopes({ skipWitness: true, allowSetBlock: false })`, decodes with
   * `decodeSolverParametricBatchReturnData`, and compares ALL decoded fields (`success`,
   * `grossProfit`, `bestAmount`, `preProfitTokenBalance`, `trialsRun`, and `fineProbes`).
   * Cache misses are counted under `r3aShadow.missCycles` and enqueued into the background learner
   * so shadow hit-rate converges across the block.
   */
  scheduleR3aShadowDiff(input: {
    readonly header: BlockScanObservedHeader;
    readonly targetEnv: LocalR2TargetEnv;
    readonly requiredCodeBundleIds?: readonly string[];
    readonly stateOverrides?: readonly LocalR2AccountOverride[];
    readonly extraStateDiffOverrides?: SanitizedStateDiffOverrides;
    readonly envelopes?: readonly LocalR2Envelope[];
    readonly cycles?: readonly LocalR3aCycleInput[];
    readonly expected: readonly R3aShadowExpectedCycle[];
  }): void {
    if (this.r3aMode !== "shadow" || (!this.useInProcess && !this.isMdbxDirectMode) || this.closed) return;
    const hasEnvelopes = input.envelopes !== undefined && input.envelopes.length > 0;
    const itemCount = hasEnvelopes ? input.envelopes!.length : (input.cycles?.length ?? 0);
    if (itemCount === 0 || itemCount !== input.expected.length) return;
    const parentHash = input.header.hash.toLowerCase();
    if (this.activeHead !== null && parentHash !== this.activeHead.hash) return;
    if (this.r3aShadowInFlight || this.isBusy()) return;

    this.r3aShadowFramesScheduled++;
    // Snapshot expectations (including fineProbes copy) so downstream caller mutations cannot race with shadow diff.
    const frozenExpected = input.expected.map((e) => ({
      ...e,
      ...(e.fineProbes ? { fineProbes: [...e.fineProbes] } : {}),
    }));

    const task = (async () => {
      try {
        if (hasEnvelopes) {
          // Run each SolverBatchProbe call in its own 1-call envelope so 1st-probe and 2nd-whale-probe
          // execute against isolated fresh CacheDB instances identical to remote eth_simulateV1 & local "on" mode.
          const flatEnvelopes: LocalR2Envelope[] = [];
          const envCallRanges: Array<{ readonly start: number; readonly count: number }> = [];
          for (const env of input.envelopes!) {
            const start = flatEnvelopes.length;
            if (env.calls.length <= 1) {
              flatEnvelopes.push(env);
              envCallRanges.push({ start, count: env.calls.length });
            } else {
              for (let k = 0; k < env.calls.length; k++) {
                flatEnvelopes.push({
                  ...env,
                  id: k === 0 ? env.id : `${env.id}#whale${k}`,
                  calls: [env.calls[k]!],
                });
              }
              envCallRanges.push({ start, count: env.calls.length });
            }
          }
          const res = await this.runEnvelopes({
            header: input.header,
            targetEnv: input.targetEnv,
            requiredCodeBundleIds: input.requiredCodeBundleIds ?? [],
            envelopes: flatEnvelopes,
            ...(input.extraStateDiffOverrides ? { extraStateDiffOverrides: input.extraStateDiffOverrides } : {}),
            deadlineAtMs: Date.now() + 250,
            learnOnMiss: this.enableBackgroundLearner,
            allowSetBlock: false,
            skipWitness: true,
          });
          if (res.kind !== "executed" || res.outcomes.length !== flatEnvelopes.length) {
            return;
          }
          let frameHits = 0;
          for (let i = 0; i < envCallRanges.length; i++) {
            const range = envCallRanges[i]!;
            const exp = frozenExpected[i]!;
            if (range.count === 0) {
              this.r3aShadowMissCycles++;
              continue;
            }
            const subOutcomes = res.outcomes.slice(range.start, range.start + range.count);
            if (
              subOutcomes.some(
                (envOut) =>
                  !envOut.ok ||
                  envOut.timedOut ||
                  envOut.cacheMiss ||
                  envOut.evmError ||
                  envOut.calls.length !== 1 ||
                  envOut.calls[0]!.status !== "0x1",
              )
            ) {
              this.r3aShadowMissCycles++;
              continue;
            }
            let merged: DecodedSolverParametricOutcome | null = null;
            let observerAnomaly = false;
            for (const subOut of subOutcomes) {
              const callOut = subOut.calls[0]!;
              let decodedList: DecodedSolverParametricOutcome[];
              try {
                decodedList = decodeSolverParametricBatchReturnData(callOut.returnData, 1);
              } catch {
                observerAnomaly = true;
                break;
              }
              if (decodedList.length !== 1 || decodedList[0]!.status === "observer-failed") {
                observerAnomaly = true;
                break;
              }
              const cur = decodedList[0]!;
              if (!merged) {
                merged = cur;
              } else {
                const prevMerged: DecodedSolverParametricOutcome = merged;
                const prevProfit =
                  prevMerged.status === "success" && prevMerged.postBalance > prevMerged.preBalance
                    ? prevMerged.postBalance - prevMerged.preBalance
                    : 0n;
                const curProfit =
                  cur.status === "success" && cur.postBalance > cur.preBalance
                    ? cur.postBalance - cur.preBalance
                    : 0n;
                if (cur.status === "success" && curProfit > prevProfit) {
                  merged = {
                    ...cur,
                    seedStatus: prevMerged.seedStatus,
                    trialsRun: prevMerged.trialsRun + cur.trialsRun,
                  };
                } else {
                  merged = {
                    ...prevMerged,
                    trialsRun: prevMerged.trialsRun + cur.trialsRun,
                  };
                }
              }
            }
            if (observerAnomaly || !merged) {
              this.r3aShadowMissCycles++;
              continue;
            }

            frameHits++;
            this.r3aShadowHitCycles++;

            const localGrossProfit =
              merged.status === "success" && merged.postBalance > merged.preBalance
                ? merged.postBalance - merged.preBalance
                : 0n;
            const localSuccess = merged.status === "success" && localGrossProfit > 0n;

            let diff: string | undefined;
            if (exp.success !== localSuccess) {
              diff = `success remote=${exp.success} local=${localSuccess} (remoteProfit=${exp.grossProfit} localProfit=${localGrossProfit} status=${merged.status})`;
            } else if (exp.grossProfit !== localGrossProfit) {
              diff = `grossProfit remote=${exp.grossProfit} local=${localGrossProfit}`;
            } else if (localSuccess && BigInt(exp.amountHex) !== merged.bestAmount) {
              diff = `bestAmount remote=${BigInt(exp.amountHex)} local=${merged.bestAmount}`;
            } else if (
              exp.preProfitTokenBalance !== undefined &&
              merged.status === "success" &&
              exp.preProfitTokenBalance !== merged.preBalance
            ) {
              diff = `preProfitTokenBalance remote=${exp.preProfitTokenBalance} local=${merged.preBalance}`;
            } else if (exp.trialsRun !== undefined && exp.trialsRun !== merged.trialsRun) {
              diff = `trialsRun remote=${exp.trialsRun} local=${merged.trialsRun}`;
            } else if (
              exp.fineProbes !== undefined &&
              (exp.fineProbes.length !== merged.fineProbes.length ||
                exp.fineProbes.some((p, k) => p !== merged!.fineProbes[k]))
            ) {
              diff = `fineProbes remote=[${exp.fineProbes.join(",")}] local=[${merged.fineProbes.join(",")}]`;
            }

            if (diff) {
              this.r3aShadowMismatchedTrials++;
              this.r3aShadowLastMismatch = {
                parentHash,
                cycleId: exp.cycleId,
                amountHex: exp.amountHex,
                detail: diff,
              };
              this.onLog?.(
                `[searcher/r3a-shadow-mismatch] block=${input.header.number} parent=${parentHash} cycle=${exp.cycleId} amount=${exp.amountHex} ${diff}`,
              );
            } else {
              this.r3aShadowMatchedTrials++;
            }
          }
          if (frameHits > 0) {
            this.r3aShadowFramesCompared++;
          }
          return;
        }

        const res = await this.runR3aLocalBatch({
          header: input.header,
          targetEnv: input.targetEnv,
          ...(input.requiredCodeBundleIds ? { requiredCodeBundleIds: input.requiredCodeBundleIds } : {}),
          ...(input.stateOverrides ? { stateOverrides: input.stateOverrides } : {}),
          ...(input.extraStateDiffOverrides ? { extraStateDiffOverrides: input.extraStateDiffOverrides } : {}),
          cycles: input.cycles!,
          deadlineAtMs: Date.now() + 250,
          learnOnMiss: this.enableBackgroundLearner,
          allowSetBlock: false,
        });
        if (res.kind !== "executed" || res.cycles.length !== frozenExpected.length) {
          return;
        }
        let frameHits = 0;
        for (let i = 0; i < res.cycles.length; i++) {
          const cycOut = res.cycles[i]!;
          const exp = frozenExpected[i]!;
          const trial = cycOut.trials[0];
          if (
            !cycOut.ok ||
            !trial ||
            !trial.ok ||
            trial.timedOut ||
            trial.cacheMiss ||
            trial.evmError ||
            (trial.status !== "0x0" && trial.status !== "0x1")
          ) {
            this.r3aShadowMissCycles++;
            continue;
          }
          frameHits++;
          this.r3aShadowHitCycles++;

          const localTxOk = trial.status === "0x1";
          const localPreBal = trial.preBalance !== undefined ? BigInt(trial.preBalance) : 0n;
          const localPostBal = trial.postBalance !== undefined ? BigInt(trial.postBalance) : 0n;
          const localGrossProfit = localTxOk && localPostBal > localPreBal ? localPostBal - localPreBal : 0n;
          const localSuccess = localTxOk && localGrossProfit > 0n;

          let diff: string | undefined;
          if (exp.success !== localSuccess) {
            diff = `success remote=${exp.success} local=${localSuccess} (remoteProfit=${exp.grossProfit} localProfit=${localGrossProfit} status=${trial.status})`;
          } else if (exp.grossProfit !== localGrossProfit) {
            diff = `grossProfit remote=${exp.grossProfit} local=${localGrossProfit}`;
          } else if (
            exp.preProfitTokenBalance !== undefined &&
            exp.preProfitTokenBalance !== localPreBal
          ) {
            diff = `preProfitTokenBalance remote=${exp.preProfitTokenBalance} local=${localPreBal}`;
          }

          if (diff) {
            this.r3aShadowMismatchedTrials++;
            this.r3aShadowLastMismatch = {
              parentHash,
              cycleId: exp.cycleId,
              amountHex: exp.amountHex,
              detail: diff,
            };
            this.onLog?.(
              `[searcher/r3a-shadow-mismatch] block=${input.header.number} parent=${parentHash} cycle=${exp.cycleId} amount=${exp.amountHex} ${diff}`,
            );
          } else {
            this.r3aShadowMatchedTrials++;
          }
        }
        if (frameHits > 0) {
          this.r3aShadowFramesCompared++;
        }
      } catch (err) {
        this.onLog?.(
          `[searcher/r3a-shadow-error] block=${input.header.number}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    })();

    const tracked: Promise<void> = task.finally(() => {
      if (this.r3aShadowInFlight === tracked) this.r3aShadowInFlight = null;
    });
    this.r3aShadowInFlight = tracked;
  }

  async close(): Promise<void> {
    if (
      !this.closed &&
      (this.hotCalls > 0 ||
        this.shadowFramesScheduled > 0 ||
        this.r3aLocalHitCycles > 0 ||
        this.r3aLocalMissCycles > 0 ||
        this.r3aShadowFramesScheduled > 0)
    ) {
      this.onLog?.(`[r2-local] final-stats ${JSON.stringify(this.stats())}`);
    }
    this.closed = true;
    this.prewarmSeq++;
    this.prewarmAbort?.abort();
    this.prewarmAbort = null;
    this.inprocLearnerGeneration++;
    this.inprocLearnerQueue.length = 0;
    this.inprocLearnerAttempts.clear();
    this.frameDiffTracker.resetAll();
    this.sessionLeaseCounts.clear();
    this.bumpAllSessionGenerations();
    this.forceResetSessionIds.clear();
    this.probeTemplateIdByKey.clear();
    this.r3aTemplateIdByKey.clear();
    this.probeTemplateIdByCallRef = new WeakMap();
    this.r3aTemplateIdByCycleRef = new WeakMap();
    this.lastRecordedStateDiffRef = undefined;
    this.inprocEngine = null;
    const child = this.proc;
    this.proc = null;
    const pending = this.activeRequest;
    this.activeRequest = null;
    if (pending) {
      if (pending.hardWatchdogTimer) {
        clearTimeout(pending.hardWatchdogTimer);
        pending.hardWatchdogTimer = undefined;
      }
      if (!pending.abandoned) {
        pending.reject(new Error("StateStreamLocalR2Runner closed"));
      }
    }
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null && !child.killed) {
            try {
              child.kill("SIGKILL");
            } catch {
              /* ignore */
            }
          }
          resolveExit();
        }, 250);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
  }
}

/** Step 3 helper: run an R3a parametric trial batch locally on `StateStreamLocalR2Runner`. */
export async function executeR3aLocal(
  runner: StateStreamLocalR2Runner,
  input: LocalR3aBatchInput,
): Promise<LocalR3aBatchResult> {
  return runner.runR3aLocalBatch(input);
}
