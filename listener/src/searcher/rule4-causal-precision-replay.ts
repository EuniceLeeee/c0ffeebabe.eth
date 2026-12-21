import { buildPrefixReplayBlockOverrides, PREFIX_REPLAY_DEFAULT_CALL_GAS } from "./simulator/prefix-replay.js";
import { batchMulticall3Aggregate3 } from "./simulator/acceptance-batch-rpc.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Interface, ZeroAddress, getAddress, getBytes, keccak256, toBeHex, toUtf8Bytes } from "ethers";
import { RuntimeAmountProgram, runtimeProgramScript, withRuntimeHopContext } from "../adapters/runtime-amount-program.js";
import {
  buildExecuteCalldataBytes,
  loadBotVmRuntimeCode,
  type BotVmRuntimeCode,
} from "../shared/executor/botvm-executor.js";
import {
  classifyRule43SliceOutcome,
  extractTxDirectHitPoolKeys,
  formatRule43SkipCounts,
  primaryRule43SkipReason,
  RULE43_MAX_SAMPLED_POOLS_PER_FAMILY,
  RULE43_MAX_WITNESS_TXS_PER_CONTRACT,
  RULE43_MIN_CHANGE_RATIO,
  classifyRule43UnscoredPairs,
  sampleIndirectEdgesForRule43,
  scoreRule43CausalOutcomes,
  scoreSuppressedRule43Outcomes,
  type ExternalContractLogFact,
  type Rule43CausalContractTarget,
  type Rule43CausalTargetFamilySlice,
  type Rule43FamilyContractOutcome,
  type Rule43OutcomeStatus,
  type Rule43ProbeOutcome,
  type Rule43SkipCategory,
  type Rule43SkipCounts,
  type Rule43SuppressedAuditSummary,
} from "./parquet-edge-touch-bindings.js";
import type { BlockTouchedObservation } from "./blockscan-touched-state.js";
import type {
  ObservedPoolLegRefresh,
  PoolActivityRule,
  PoolLogScopes,
} from "./pool-leg-refresh.js";
import {
  buildSqlPoolLegResolverFromActivity,
  resolveFamilyPoolLogScopesMap,
} from "./sql-pool-leg-resolver.js";
import type { SqlExtraPoolTouch } from "./strict-production-runtime-session.js";
import type { OfflineContinuationSnapshot } from "./quoted-edge-funnel-gate.js";
import { NodeInputFunding, type NodeFundingCache } from "./simulator/node-input-funding.js";
import {
  buildBatchProbeOwnerCode,
  buildBatchRecorderCode,
  STARTUP_BATCH_ITEM_GAS_CAP,
} from "./simulator/startup-prefix-batch-probe.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import type { CanonicalSource } from "./venues/adapter-request-program.js";
import { computeAcceptanceCapabilityFingerprints } from "./protocol-acceptance-guard-core.mjs";
import { computeSharedTouchedEngineFingerprint } from "./venues/production-pool-log-scopes.js";
import { RUNTIME_ERC20 } from "./venues/runtime-execution.js";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";
import {
  compileProductionCandidateLegs,
  ProductionCompilerWiringError,
  type PrefixCreditQuoteOutcome,
} from "./execution/production-leg-compiler.js";
import { createNodeStrictSourceSimulation } from "./node-strict-source-simulation.js";
import { sqlSelectorModules } from "./sql-edge-live-producer.js";
import type { StrictSimulationTransport } from "./strict-central-adapter-runtime.js";
import type { SelectorSourceIdentity } from "./venues/selector-source-identity.js";
import { loadOrFetchWitnessTxAndReceipt } from "./witness-replay/witness-replay-runner.js";
import {
  resolveSharedRule43CandidateTxs,
  resolveSharedRule43CandidateTxsWithDiagnostics,
} from "./witness-replay/rule43-candidate-sampler.js";
import { selectWitnessCandidates } from "./witness-replay/witness-selector.js";
import type { WitnessSourceStore } from "./witness-replay/witness-source-store.js";

const BATCH_MAGIC = 0xba7c0001n;
const BATCH_PREFIX = Buffer.from([0xba, 0x7c, 0x00, 0x00]);
const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const RECORD_IFACE = new Interface([
  "function record(uint256 hop,uint256 amountIn,uint256 amountOut,uint256 amountSpent)",
]);
const RECORD_HOP0_CALLDATA = getBytes(RECORD_IFACE.encodeFunctionData("record", [0n, 0n, 0n, 0n]));
const ERC20_TRANSFER_TOPIC0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export const RULE43_CACHE_FORMAT = "rule4-causal-replay-cache/v2" as const;
export const RULE43_CACHE_SCHEMA_VERSION = 2 as const;
export const RULE43_ITEMS_PER_BATCH_CALL = 24;

export interface CachedRule43Proof {
  readonly schemaVersion: typeof RULE43_CACHE_SCHEMA_VERSION;
  readonly contractAddress: string;
  readonly selector: string;
  /** Covers `shared-touched.json` + generic log-scope & Rule 4.3 engine sources. */
  readonly sharedTouchedFingerprint: string;
  /** Covers the shared production compiler closure so quote/execution compiler changes invalidate warm proofs (K02). */
  readonly compilerFingerprint?: string;
  /** Covers all semantic files under `selector-<hex>-family/` (invalidates when any family file changes). */
  readonly familySemanticDigest: string;
  /** Covers bound active edges, physical pool keys, and touch activity modes on `(contract, selector)`. */
  readonly bindingFingerprint: string;
  readonly status: "PASS";
  readonly passed: true;
  readonly bestTxHash: string | null;
  readonly changedPools: number;
  readonly evaluatedPools: number;
  readonly sampledTxCount: number;
  readonly verifiedAtMs: number;
}

export interface Rule43CausalReplayCacheFile {
  readonly format: typeof RULE43_CACHE_FORMAT;
  readonly entries: Record<string, CachedRule43Proof>;
}

export interface Rule43BatchProbeItem {
  readonly edgeId: string;
  readonly selector: string;
  readonly nativeFundAmount: bigint;
  readonly executeCalldata: Uint8Array;
}

export interface Rule43TxProbeResult {
  readonly validTx: boolean;
  readonly txHash: string;
  readonly reason?: string;
  /** Contract-wide skip category when the whole tx failed before per-family evaluation. */
  readonly skipCategory?: Rule43SkipCategory;
  /** Per-selector skip category for families that could not be scored on this `tx_k`. */
  readonly skipCategoryBySelector?: ReadonlyMap<string, Rule43SkipCategory>;
  /** Per-selector paired pre/post outcomes on sampled indirect physical pools for this `tx_k`. */
  readonly outcomesBySelector: ReadonlyMap<
    string,
    {
      readonly pre: readonly Rule43ProbeOutcome[];
      readonly post: readonly Rule43ProbeOutcome[];
    }
  >;
}

export type Rule43ContractTxProbeFn = (input: {
  readonly target: Rule43CausalContractTarget;
  readonly pendingFamilies: readonly Rule43CausalTargetFamilySlice[];
  readonly txHash: string;
}) => Promise<Rule43TxProbeResult>;

export type Rule43CandidateTxResolverFn = (input: {
  readonly target: Rule43CausalContractTarget;
}) => Promise<readonly string[]>;

export type Rule43SuppressedProbeFn = (input: {
  readonly target: Rule43CausalContractTarget;
  readonly slice: Rule43CausalTargetFamilySlice;
  readonly selector: string;
  readonly txHash: string;
}) => Promise<{
  readonly pre: readonly Rule43ProbeOutcome[];
  readonly post: readonly Rule43ProbeOutcome[];
} | null>;

function writeUint256BE(buf: Buffer, offset: number, value: bigint): void {
  let v = value;
  for (let i = 31; i >= 0; i--) {
    buf[offset + i] = Number(v & 0xffn);
    v >>= 8n;
    if (v === 0n) break;
  }
}

function readUint256BE(buf: Buffer, offset: number): bigint {
  const hi0 = buf.readBigUInt64BE(offset);
  const hi1 = buf.readBigUInt64BE(offset + 8);
  const lo0 = buf.readBigUInt64BE(offset + 16);
  const lo1 = buf.readBigUInt64BE(offset + 24);
  if (hi0 === 0n && hi1 === 0n && lo0 === 0n) return lo1;
  return (hi0 << 192n) | (hi1 << 128n) | (lo0 << 64n) | lo1;
}

export function rule43CacheKey(contractAddress: string, selector: string): string {
  return `${contractAddress.toLowerCase()}:${selector.toLowerCase()}`;
}

export function readRule43CausalCache(filePath: string): Record<string, CachedRule43Proof> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<Rule43CausalReplayCacheFile>;
    if (parsed?.format === RULE43_CACHE_FORMAT && parsed.entries && typeof parsed.entries === "object") {
      return { ...parsed.entries };
    }
  } catch {
    // Ignore corrupt/partial cache file; fresh entries will overwrite cleanly.
  }
  return {};
}

export function writeRule43CausalCacheAtomic(
  filePath: string,
  entries: Readonly<Record<string, CachedRule43Proof>>,
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const payload: Rule43CausalReplayCacheFile = {
    format: RULE43_CACHE_FORMAT,
    entries: { ...entries },
  };
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

/**
 * Encodes a `runBatch` calldata stream for `buildBatchProbeOwnerCode(executor)`:
 * `[batchMagic:4]` followed by `[nativeFundAmount:32][gasCap:32][len:32][executeCalldata:len]` per item.
 */
export function encodeRule43BatchCalldata(
  items: readonly Rule43BatchProbeItem[],
  gasCap = STARTUP_BATCH_ITEM_GAS_CAP,
): string {
  let totalLen = 4;
  for (const item of items) {
    totalLen += 96 + item.executeCalldata.length;
  }
  const out = Buffer.alloc(totalLen);
  BATCH_PREFIX.copy(out, 0);
  let pos = 4;
  for (const item of items) {
    writeUint256BE(out, pos, item.nativeFundAmount);
    writeUint256BE(out, pos + 32, gasCap);
    out.writeUInt32BE(item.executeCalldata.length >>> 0, pos + 92);
    pos += 96;
    const cd = item.executeCalldata;
    if (cd.length > 0) {
      Buffer.from(cd.buffer, cd.byteOffset, cd.byteLength).copy(out, pos);
      pos += cd.length;
    }
  }
  return `0x${out.toString("hex")}`;
}

/**
 * Decodes `buildBatchProbeOwnerCode` `runBatch` output into per-item `Rule43ProbeOutcome`s.
 * Unprocessed tail items (if the batch hit the `1.6M` outer gas guard) are marked `unprobeable`.
 */
export function decodeRule43BatchReturnData(
  returnDataHex: string,
  expectedItems: number,
  gasCap = STARTUP_BATCH_ITEM_GAS_CAP,
): Rule43ProbeOutcome[] {
  const outcomes: Rule43ProbeOutcome[] = [];
  if (typeof returnDataHex !== "string" || !HEX_BYTES_RE.test(returnDataHex)) {
    return Array.from({ length: expectedItems }, () => ({ kind: "unprobeable" as const }));
  }
  const ret = Buffer.from(returnDataHex.slice(2), "hex");
  if (ret.length < 32) {
    return Array.from({ length: expectedItems }, () => ({ kind: "unprobeable" as const }));
  }
  const processed = Number(readUint256BE(ret, 0));
  if (!Number.isSafeInteger(processed) || processed < 0 || processed > expectedItems) {
    return Array.from({ length: expectedItems }, () => ({ kind: "unprobeable" as const }));
  }
  let pos = 32;
  for (let i = 0; i < processed; i++) {
    if (pos + 32 > ret.length) break;
    const rsize = Number(readUint256BE(ret, pos));
    pos += 32;
    if (rsize < 128 || pos + rsize > ret.length) break;
    const itemStart = pos;
    pos += rsize;
    const magic = readUint256BE(ret, itemStart);
    if (magic !== BATCH_MAGIC) {
      outcomes.push({ kind: "unprobeable" });
      continue;
    }
    const ok = readUint256BE(ret, itemStart + 32) === 1n;
    const gasUsed = readUint256BE(ret, itemStart + 64);
    const countOrSize = Number(readUint256BE(ret, itemStart + 96));
    if (ok) {
      if (countOrSize >= 1 && 128 + countOrSize * 128 <= rsize) {
        const amountOut = readUint256BE(ret, itemStart + 128 + 64);
        outcomes.push({ kind: "quoted", amountOut });
      } else {
        outcomes.push({ kind: "unprobeable" });
      }
    } else if (gasUsed >= gasCap - 150_000n) {
      // Near per-item gas cap: treat as unprobeable rather than false revert.
      outcomes.push({ kind: "unprobeable" });
    } else {
      outcomes.push({ kind: "revert" });
    }
  }
  while (outcomes.length < expectedItems) {
    outcomes.push({ kind: "unprobeable" });
  }
  return outcomes;
}

/**
 * Builds a deterministic 1-hop `Rule43BatchProbeItem` measuring exact `postOut - preOut`
 * (for both ERC-20 and native ETH `tokenOut`) inside a reverted child frame.
 */
export function buildRule43SingleHopProbeItem(input: {
  readonly edge: SqlPriceEdge;
  readonly forwardProgramHex: string;
  readonly amountIn: bigint;
  readonly executor: string;
  readonly recorderAddress: string;
  readonly flowTag: string;
}): Rule43BatchProbeItem | null {
  const executorCs = getAddress(input.executor);
  const recorderCs = getAddress(input.recorderAddress);
  const balanceCalldata = getBytes(RUNTIME_ERC20.encodeFunctionData("balanceOf", [executorCs]));
  const tokenInLower = input.edge.tokenIn.toLowerCase();
  const tokenOutLower = input.edge.tokenOut.toLowerCase();
  const isNativeIn = tokenInLower === ZeroAddress;
  const isNativeOut = tokenOutLower === ZeroAddress;
  const tokenOutCs = isNativeOut ? ZeroAddress : getAddress(tokenOutLower);

  const flowHash = keccak256(toUtf8Bytes(`rule43:${input.flowTag}:${input.edge.candidateInstanceKey}`));
  const p = new RuntimeAmountProgram();
  if (isNativeOut) p.nativeBalance(2);
  else p.call(tokenOutCs, balanceCalldata, { static: true }).load(2, 0);
  p.run(withRuntimeHopContext(0, flowHash, input.forwardProgramHex), 0, 3);
  if (isNativeOut) p.nativeBalance(4);
  else p.call(tokenOutCs, balanceCalldata, { static: true }).load(4, 0);
  p.math("sub", 0, 4, 2);
  p.call(recorderCs, RECORD_HOP0_CALLDATA, { patches: [{ offset: 68, reg: 0 }] });

  const scriptBytes = runtimeProgramScript(p.bytes(), input.amountIn);
  const executeCalldata = buildExecuteCalldataBytes(scriptBytes);
  if (68 + executeCalldata.length > 0xfd00) return null;
  return {
    edgeId: input.edge.candidateInstanceKey,
    selector: input.edge.selector.toLowerCase(),
    nativeFundAmount: isNativeIn ? input.amountIn : 0n,
    executeCalldata,
  };
}

/**
 * Converts a full `eth_getBlockByNumber(blockHex, true)` transaction object into an
 * `eth_simulateV1` prefix call payload while preserving exact tx semantics.
 */
export function blockTxObjectToEthSimulateCall(
  tx: Record<string, any>,
  fallbackGasPriceHex: string,
): Record<string, unknown> {
  const call: Record<string, unknown> = {
    from: String(tx.from).toLowerCase(),
    data: typeof tx.input === "string" ? tx.input : typeof tx.data === "string" ? tx.data : "0x",
    value: typeof tx.value === "string" ? tx.value : "0x0",
    gas: typeof tx.gas === "string" ? tx.gas : "0x1000000",
  };
  if (typeof tx.to === "string" && /^0x[0-9a-f]{40}$/i.test(tx.to)) {
    call.to = tx.to.toLowerCase();
  }
  if (tx.maxFeePerGas !== undefined && tx.maxFeePerGas !== null) {
    call.maxFeePerGas = String(tx.maxFeePerGas);
    if (tx.maxPriorityFeePerGas !== undefined && tx.maxPriorityFeePerGas !== null) {
      call.maxPriorityFeePerGas = String(tx.maxPriorityFeePerGas);
    }
  } else {
    call.gasPrice = typeof tx.gasPrice === "string" ? tx.gasPrice : fallbackGasPriceHex;
  }
  if (tx.type !== undefined && tx.type !== null) call.type = String(tx.type);
  if (Array.isArray(tx.accessList) && tx.accessList.length > 0) call.accessList = tx.accessList;
  if (Array.isArray(tx.authorizationList) && tx.authorizationList.length > 0) {
    call.authorizationList = tx.authorizationList;
  }
  if (Array.isArray(tx.blobVersionedHashes) && tx.blobVersionedHashes.length > 0) {
    call.blobVersionedHashes = tx.blobVersionedHashes;
    if (tx.maxFeePerBlobGas !== undefined && tx.maxFeePerBlobGas !== null) {
      call.maxFeePerBlobGas = String(tx.maxFeePerBlobGas);
    }
  }
  return call;
}

/**
 * Builds the identical `blockOverrides` shared by BOTH `Pre-tx_k` and `Post-tx_k` simulations:
 * locks exact block number `B`, exact block timestamp `blockB.timestamp` (zero 12s interest drift!),
 * exact `baseFeePerGas`, and exact `feeRecipient`, with sufficient `gasLimit` for prefix + batch calls.
 */
export function buildLockedRule43BlockOverrides(input: {
  readonly blockNumber: number;
  readonly blockTimestamp: number;
  readonly baseFeePerGasHex: string;
  readonly blockGasLimitHex?: string;
  readonly feeRecipient?: string;
  readonly prefixCalls: readonly Record<string, unknown>[];
  readonly batchCallCount: number;
}): Record<string, string> {
  return { ...buildPrefixReplayBlockOverrides({
    blockNumber: input.blockNumber,
    blockTimestamp: input.blockTimestamp,
    baseFeePerGasHex: input.baseFeePerGasHex,
    blockGasLimitHex: input.blockGasLimitHex,
    feeRecipient: input.feeRecipient,
    prefixCalls: input.prefixCalls,
    extraCallGas: BigInt(Math.max(1, input.batchCallCount)) * PREFIX_REPLAY_DEFAULT_CALL_GAS,
  }) };
}

function mergeStateOverrideRecords(
  base: Record<string, Record<string, unknown>>,
  addition: Record<string, unknown>,
): void {
  for (const [rawAddr, rawVal] of Object.entries(addition)) {
    const addr = rawAddr.toLowerCase();
    if (!rawVal || typeof rawVal !== "object") continue;
    const val = rawVal as Record<string, unknown>;
    const prev = base[addr] ?? {};
    const prevDiff =
      prev.stateDiff && typeof prev.stateDiff === "object"
        ? (prev.stateDiff as Record<string, string>)
        : undefined;
    const addDiff =
      val.stateDiff && typeof val.stateDiff === "object"
        ? (val.stateDiff as Record<string, string>)
        : undefined;
    base[addr] = {
      ...prev,
      ...val,
      ...(prevDiff || addDiff ? { stateDiff: { ...(prevDiff ?? {}), ...(addDiff ?? {}) } } : {}),
    };
  }
}

/**
 * Orchestrates Rule 4.3 across all unscoped shared contracts (`>= 2` physical pools):
 *   - Permanent disk cache keyed by `(contract, selector)` + `(familySemanticDigest, bindingFingerprint)`
 *     so unchanged selector families and bindings skip replay with 0 RPC;
 *   - Per-contract deduplication: all uncached families bound to contract `c` share a single Pre/Post `BatchProbe`;
 *   - Dual-sample tolerance: tries up to 2 valid low-`txIndex` transactions and takes the best changeRatio per `(c, family)`;
 *   - Independent `(c, family)` attribution: only failing families get `Rule 4.3 FAIL`.
 */
export async function runRule43CausalPrecisionGate(input: {
  readonly targets: readonly Rule43CausalContractTarget[];
  readonly familySemanticDigestBySelector: ReadonlyMap<string, string>;
  readonly sharedTouchedFingerprint?: string;
  readonly compilerFingerprint?: string;
  readonly cacheFilePath?: string;
  readonly resolveCandidateTxs: Rule43CandidateTxResolverFn;
  readonly probeTx: Rule43ContractTxProbeFn;
  readonly probeSuppressed?: Rule43SuppressedProbeFn;
  readonly minChangeRatio?: number;
  readonly maxWitnessTxsPerContract?: number;
  readonly maxCandidateTxsPerContract?: number;
  readonly maxSuppressedAuditTxsPerFamily?: number;
  readonly maxConcurrency?: number;
  readonly log?: (line: string) => void;
}): Promise<readonly Rule43FamilyContractOutcome[]> {
  const minChangeRatio = input.minChangeRatio ?? RULE43_MIN_CHANGE_RATIO;
  const maxValidTxs = input.maxWitnessTxsPerContract ?? RULE43_MAX_WITNESS_TXS_PER_CONTRACT;
  const maxCandidateTxs = input.maxCandidateTxsPerContract;
  const maxSuppressedAuditTxs = Math.max(1, input.maxSuppressedAuditTxsPerFamily ?? 2);
  const sharedTouchedFingerprint = input.sharedTouchedFingerprint ?? computeSharedTouchedEngineFingerprint();
  const compilerFingerprint =
    input.compilerFingerprint ?? computeAcceptanceCapabilityFingerprints().capabilities.compiler ?? "";
  const cache: Record<string, CachedRule43Proof> = input.cacheFilePath
    ? readRule43CausalCache(input.cacheFilePath)
    : {};
  let cacheDirty = false;
  const outcomes: Rule43FamilyContractOutcome[] = [];

  type PendingContractJob = {
    readonly target: Rule43CausalContractTarget;
    readonly uncachedFamilies: readonly Rule43CausalTargetFamilySlice[];
  };
  const pendingJobs: PendingContractJob[] = [];

  for (const target of input.targets) {
    const uncached: Rule43CausalTargetFamilySlice[] = [];
    for (const slice of target.families) {
      const sel = slice.selector.toLowerCase();
      const semDigest = input.familySemanticDigestBySelector.get(sel) ?? "";
      const cKey = rule43CacheKey(target.contractAddress, sel);
      const cached = cache[cKey];
      if (
        cached &&
        cached.schemaVersion === RULE43_CACHE_SCHEMA_VERSION &&
        cached.status === "PASS" &&
        cached.passed === true &&
        sharedTouchedFingerprint.length > 0 &&
        cached.sharedTouchedFingerprint === sharedTouchedFingerprint &&
        compilerFingerprint.length > 0 &&
        cached.compilerFingerprint === compilerFingerprint &&
        semDigest.length > 0 &&
        cached.familySemanticDigest === semDigest &&
        cached.bindingFingerprint === slice.bindingFingerprint
      ) {
        outcomes.push({
          contractAddress: target.contractAddress,
          selector: sel,
          totalPhysicalPools: slice.totalPhysicalPools,
          evaluatedPools: cached.evaluatedPools,
          changedPools: cached.changedPools,
          changeRatio: cached.evaluatedPools > 0 ? cached.changedPools / cached.evaluatedPools : null,
          sampledTxCount: cached.sampledTxCount,
          bestTxHash: cached.bestTxHash,
          status: "PASS",
          passed: true,
          cached: true,
        });
      } else {
        uncached.push(slice);
      }
    }
    if (uncached.length > 0) {
      pendingJobs.push({ target, uncachedFamilies: uncached });
    }
  }

  const flushCacheIfDirty = () => {
    if (cacheDirty && input.cacheFilePath) {
      writeRule43CausalCacheAtomic(input.cacheFilePath, cache);
      cacheDirty = false;
    }
  };

  const evaluateJob = async (job: PendingContractJob): Promise<Rule43FamilyContractOutcome[]> => {
    const { target, uncachedFamilies } = job;
    const rawCandidates = await input.resolveCandidateTxs({ target });
    const candidatesTruncated = maxCandidateTxs !== undefined && rawCandidates.length > maxCandidateTxs;
    const txCandidates = candidatesTruncated ? rawCandidates.slice(0, maxCandidateTxs) : rawCandidates;
    if (txCandidates.length === 0) {
      // No observable witness tx for this contract: INCONCLUSIVE (NOT formal PASS, never cached).
      const skipCounts: Rule43SkipCounts = Object.freeze({ no_candidates: 1 });
      const inconclusiveOutcomes: Rule43FamilyContractOutcome[] = uncachedFamilies.map((slice) => ({
        contractAddress: target.contractAddress,
        selector: slice.selector,
        totalPhysicalPools: slice.totalPhysicalPools,
        evaluatedPools: 0,
        changedPools: 0,
        changeRatio: null,
        sampledTxCount: 0,
        bestTxHash: null,
        status: "INCONCLUSIVE",
        passed: false,
        candidateTxCount: 0,
        skipCounts,
        primarySkipReason: "no_candidates",
      }));
      if (input.log) {
        for (const o of inconclusiveOutcomes) {
          input.log(
            `[accept/gate4.3] ${o.selector} contract=${o.contractAddress} pools=${o.totalPhysicalPools} changed=0/0 (n/a) txs=0 status=INCONCLUSIVE diag=no_candidates:1 tx=n/a`,
          );
        }
      }
      return inconclusiveOutcomes;
    }

    type BestFamilyTrack = {
      readonly slice: Rule43CausalTargetFamilySlice;
      evaluatedPools: number;
      changedPools: number;
      changeRatio: number | null;
      bestTxHash: string | null;
      validTxCount: number;
      status: Rule43OutcomeStatus;
      readonly skipCounts: Partial<Record<Rule43SkipCategory, number>>;
      readonly suppressedTxHashes: string[];
    };
    const incSkip = (track: BestFamilyTrack, cat: Rule43SkipCategory, txHash?: string): void => {
      track.skipCounts[cat] = (track.skipCounts[cat] ?? 0) + 1;
      if (
        cat === "suppressed" &&
        txHash &&
        track.suppressedTxHashes.length < maxSuppressedAuditTxs &&
        !track.suppressedTxHashes.includes(txHash)
      ) {
        track.suppressedTxHashes.push(txHash);
      }
    };
    const trackBySelector = new Map<string, BestFamilyTrack>();
    for (const slice of uncachedFamilies) {
      trackBySelector.set(slice.selector, {
        slice,
        evaluatedPools: 0,
        changedPools: 0,
        changeRatio: null,
        bestTxHash: null,
        validTxCount: 0,
        status: "INCONCLUSIVE",
        skipCounts: {},
        suppressedTxHashes: [],
      });
    }

    // Per-family independent quota: underlying tx fetch, RPC, and eth_simulateV1 remain shared across
    // all still-pending families, while one family hitting `maxValidTxs` NEVER starves sibling families!
    for (const txHash of txCandidates) {
      const stillPending = [...trackBySelector.values()]
        .filter((t) => t.status !== "PASS" && t.validTxCount < maxValidTxs)
        .map((t) => t.slice);
      if (stillPending.length === 0) break;

      const probeRes = await input.probeTx({
        target,
        pendingFamilies: stillPending,
        txHash,
      });
      if (!probeRes.validTx) {
        for (const slice of stillPending) {
          const track = trackBySelector.get(slice.selector)!;
          const cat =
            probeRes.skipCategoryBySelector?.get(slice.selector) ??
            probeRes.skipCategory ??
            "sim_failed";
          incSkip(track, cat, txHash);
        }
        continue;
      }

      for (const slice of stillPending) {
        const track = trackBySelector.get(slice.selector)!;
        const pair = probeRes.outcomesBySelector.get(slice.selector);
        if (!pair) {
          const cat = probeRes.skipCategoryBySelector?.get(slice.selector) ?? "suppressed";
          incSkip(track, cat, txHash);
          continue;
        }
        const score = scoreRule43CausalOutcomes(pair.pre, pair.post, minChangeRatio);
        if (score.evaluated === 0 || score.changeRatio === null || score.passed === null) {
          incSkip(track, classifyRule43UnscoredPairs(pair.pre, pair.post));
          continue;
        }
        track.validTxCount += 1;
        const classified = classifyRule43SliceOutcome({
          evaluated: score.evaluated,
          changed: score.changed,
          sampledTxCount: track.validTxCount,
          minChangeRatio,
        });
        if (
          track.changeRatio === null ||
          score.changeRatio > track.changeRatio ||
          (score.changeRatio === track.changeRatio && score.evaluated > track.evaluatedPools)
        ) {
          track.evaluatedPools = score.evaluated;
          track.changedPools = score.changed;
          track.changeRatio = score.changeRatio;
          track.bestTxHash = probeRes.txHash;
          track.status = classified.status;
        }
      }
    }

    const jobOutcomes: Rule43FamilyContractOutcome[] = [];
    for (const track of trackBySelector.values()) {
      const sel = track.slice.selector;
      const semDigest = input.familySemanticDigestBySelector.get(sel) ?? "";
      const cKey = rule43CacheKey(target.contractAddress, sel);
      let suppressedAudit: Rule43SuppressedAuditSummary | undefined;
      if (input.probeSuppressed && track.suppressedTxHashes.length > 0) {
        let supSampled = 0;
        let supPassEvaluated = 0;
        let supPassTx: string | null = null;
        let supFail: { evaluated: number; drifted: number; txHash: string; reason?: string } | null = null;
        let lastIncReason: string | undefined;
        for (const supTx of track.suppressedTxHashes) {
          const pair = await input.probeSuppressed({
            target,
            slice: track.slice,
            selector: sel,
            txHash: supTx,
          });
          supSampled++;
          if (!pair) {
            lastIncReason = "missing_probe_result";
            continue;
          }
          const scored = scoreSuppressedRule43Outcomes(pair.pre, pair.post);
          if (scored.status === "FAIL") {
            supFail = {
              evaluated: scored.evaluated,
              drifted: scored.drifted,
              txHash: supTx,
              ...(scored.reason ? { reason: scored.reason } : {}),
            };
            break;
          }
          if (scored.status === "PASS") {
            if (scored.evaluated >= supPassEvaluated) {
              supPassEvaluated = scored.evaluated;
              supPassTx = supTx;
            }
          } else {
            lastIncReason = scored.reason;
          }
        }
        if (supFail) {
          suppressedAudit = Object.freeze({
            status: "FAIL",
            sampledTxCount: supSampled,
            evaluatedPools: supFail.evaluated,
            driftedPools: supFail.drifted,
            bestTxHash: supFail.txHash,
            ...(supFail.reason ? { reason: supFail.reason } : {}),
          });
        } else if (supPassTx !== null && supPassEvaluated > 0) {
          suppressedAudit = Object.freeze({
            status: "PASS",
            sampledTxCount: supSampled,
            evaluatedPools: supPassEvaluated,
            driftedPools: 0,
            bestTxHash: supPassTx,
          });
        } else {
          suppressedAudit = Object.freeze({
            status: "INCONCLUSIVE",
            sampledTxCount: supSampled,
            evaluatedPools: 0,
            driftedPools: 0,
            bestTxHash: null,
            ...(lastIncReason ? { reason: lastIncReason } : {}),
          });
        }
      }
      const suppressedExtras = suppressedAudit
        ? { suppressedAudit, suppressedAuditStatus: suppressedAudit.status }
        : {};
      const finalClassification = classifyRule43SliceOutcome({
        evaluated: track.evaluatedPools,
        changed: track.changedPools,
        sampledTxCount: track.validTxCount,
        minChangeRatio,
      });
      if (finalClassification.status === "INCONCLUSIVE" && (track.validTxCount >= maxValidTxs || candidatesTruncated)) {
        incSkip(track, "quota_exhausted");
      }
      const frozenSkips: Rule43SkipCounts | undefined =
        Object.keys(track.skipCounts).length > 0 ? Object.freeze({ ...track.skipCounts }) : undefined;
      const primarySkip = primaryRule43SkipReason(frozenSkips);
      if (suppressedAudit?.status === "FAIL") {
        // Missed refresh on a Live-suppressed event disqualifies THIS family only (never sibling families).
        if (cache[cKey]) {
          delete cache[cKey];
          cacheDirty = true;
        }
        const failureReason =
          `Rule 4.3 FAIL (SUPPRESSED_EVENT_MISSED_REFRESH): contract ${target.contractAddress} suppressed event in ${sel} ` +
          `changed/degraded ${suppressedAudit.driftedPools}/${suppressedAudit.evaluatedPools} unrefreshed pool(s) ` +
          `(${suppressedAudit.reason ?? "drift"}, tx=${suppressedAudit.bestTxHash?.slice(0, 14) ?? "n/a"}...)`;
        jobOutcomes.push({
          contractAddress: target.contractAddress,
          selector: sel,
          totalPhysicalPools: track.slice.totalPhysicalPools,
          evaluatedPools: track.evaluatedPools,
          changedPools: track.changedPools,
          changeRatio: finalClassification.changeRatio,
          sampledTxCount: track.validTxCount,
          bestTxHash: track.bestTxHash ?? suppressedAudit.bestTxHash,
          status: "FAIL",
          passed: false,
          failureReason,
          candidateTxCount: txCandidates.length,
          ...(frozenSkips ? { skipCounts: frozenSkips } : {}),
          ...(primarySkip ? { primarySkipReason: primarySkip } : {}),
          ...suppressedExtras,
        });
      } else if (finalClassification.status === "FAIL") {
        // Delete any stale passing entry so failing families always re-test until fixed.
        if (cache[cKey]) {
          delete cache[cKey];
          cacheDirty = true;
        }
        const pct = ((finalClassification.changeRatio ?? 0) * 100).toFixed(1);
        const failureReason = `Rule 4.3 FAIL (CAUSAL_TOUCH_NO_OP_FANOUT): unscoped shared contract ${target.contractAddress} woke ${track.slice.totalPhysicalPools} physical pools in ${sel}, but only ${track.changedPools}/${track.evaluatedPools} (${pct}%) sampled indirect pools changed quote across ${track.validTxCount} tx(s) (tx=${track.bestTxHash?.slice(0, 14) ?? "n/a"}...)`;
        jobOutcomes.push({
          contractAddress: target.contractAddress,
          selector: sel,
          totalPhysicalPools: track.slice.totalPhysicalPools,
          evaluatedPools: track.evaluatedPools,
          changedPools: track.changedPools,
          changeRatio: finalClassification.changeRatio,
          sampledTxCount: track.validTxCount,
          bestTxHash: track.bestTxHash,
          status: "FAIL",
          passed: false,
          failureReason,
          candidateTxCount: txCandidates.length,
          ...(frozenSkips ? { skipCounts: frozenSkips } : {}),
          ...(primarySkip ? { primarySkipReason: primarySkip } : {}),
          ...suppressedExtras,
        });
      } else if (finalClassification.status === "PASS") {
        // Only proven PASS outcomes are eligible for permanent disk cache.
        if (
          track.evaluatedPools > 0 &&
          semDigest.length > 0 &&
          sharedTouchedFingerprint.length > 0 &&
          compilerFingerprint.length > 0
        ) {
          cache[cKey] = {
            schemaVersion: RULE43_CACHE_SCHEMA_VERSION,
            contractAddress: target.contractAddress,
            selector: sel,
            sharedTouchedFingerprint,
            compilerFingerprint,
            familySemanticDigest: semDigest,
            bindingFingerprint: track.slice.bindingFingerprint,
            status: "PASS",
            passed: true,
            bestTxHash: track.bestTxHash,
            changedPools: track.changedPools,
            evaluatedPools: track.evaluatedPools,
            sampledTxCount: track.validTxCount,
            verifiedAtMs: Date.now(),
          };
          cacheDirty = true;
        }
        jobOutcomes.push({
          contractAddress: target.contractAddress,
          selector: sel,
          totalPhysicalPools: track.slice.totalPhysicalPools,
          evaluatedPools: track.evaluatedPools,
          changedPools: track.changedPools,
          changeRatio: finalClassification.changeRatio,
          sampledTxCount: track.validTxCount,
          bestTxHash: track.bestTxHash,
          status: "PASS",
          passed: true,
          candidateTxCount: txCandidates.length,
          ...(frozenSkips ? { skipCounts: frozenSkips } : {}),
          ...suppressedExtras,
        });
      } else {
        // INCONCLUSIVE (0 usable txs or 0/1 indirect sample): NOT formal PASS, NEVER cached!
        // Note: a passing suppressedAudit verifies the ignore rule ONLY and never replaces Gate 4.3's waking PASS proof.
        if (cache[cKey]) {
          delete cache[cKey];
          cacheDirty = true;
        }
        jobOutcomes.push({
          contractAddress: target.contractAddress,
          selector: sel,
          totalPhysicalPools: track.slice.totalPhysicalPools,
          evaluatedPools: track.evaluatedPools,
          changedPools: track.changedPools,
          changeRatio: finalClassification.changeRatio,
          sampledTxCount: track.validTxCount,
          bestTxHash: track.bestTxHash,
          status: "INCONCLUSIVE",
          passed: false,
          candidateTxCount: txCandidates.length,
          ...(frozenSkips ? { skipCounts: frozenSkips } : {}),
          ...(primarySkip ? { primarySkipReason: primarySkip } : {}),
          ...suppressedExtras,
        });
      }
    }
    flushCacheIfDirty();
    if (input.log) {
      for (const o of jobOutcomes) {
        const pctStr = o.changeRatio === null ? "n/a" : `${(o.changeRatio * 100).toFixed(1)}%`;
        const diagStr = formatRule43SkipCounts(o.skipCounts);
        const diagPart = diagStr.length > 0 && o.status !== "PASS" ? ` diag=${diagStr}` : "";
        input.log(
          `[accept/gate4.3] ${o.selector} contract=${o.contractAddress} pools=${o.totalPhysicalPools} changed=${o.changedPools}/${o.evaluatedPools} (${pctStr}) txs=${o.sampledTxCount} status=${o.status}${diagPart} tx=${o.bestTxHash?.slice(0, 14) ?? "n/a"}`,
        );
      }
    }
    return jobOutcomes;
  };

  if (input.log && (pendingJobs.length > 0 || outcomes.length > 0)) {
    input.log(
      `[accept/gate4.3] Evaluating ${pendingJobs.length} uncached shared-contract target(s) (${outcomes.length} family proof(s) hit permanent cache)...`,
    );
  }

  const maxConcurrency = Math.max(1, input.maxConcurrency ?? 3);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(maxConcurrency, pendingJobs.length) }, async () => {
    while (nextIdx < pendingJobs.length) {
      const idx = nextIdx++;
      const res = await evaluateJob(pendingJobs[idx]!);
      outcomes.push(...res);
    }
  });
  await Promise.all(workers);
  flushCacheIfDirty();

  outcomes.sort((a, b) =>
    a.contractAddress !== b.contractAddress
      ? a.contractAddress.localeCompare(b.contractAddress)
      : a.selector.localeCompare(b.selector),
  );
  return Object.freeze(outcomes);
}

export {
  classifyMergedRule43TxGroup,
  mergeRawLogsByTransaction,
  resolveSharedRule43CandidateTxs,
  resolveSharedRule43CandidateTxsWithDiagnostics,
  type MergedTxObservationGroup,
  type Rule43CandidateSamplingInput,
  type Rule43CandidateSamplingResult,
  type Rule43ExternalContractFactHint,
  type Rule43SamplerObservation,
  type Rule43SamplerStopReason,
  type Rule43TxWakeTier,
} from "./witness-replay/rule43-candidate-sampler.js";

/**
 * Production RPC Rule 4.3 executor:
 *   - Reuses Live's exact per-family isolated Touch module (`buildSqlPoolLegResolverFromActivity` +
 *     `resolveFamilyPoolLogScopesMap`) instead of re-assembling separate index/scope rules;
 *   - Reuses Gate 3's `WitnessSourceStore`, `selectWitnessCandidates`, and `NodeInputFunding`;
 *   - Runs same-block, same-timestamp `Pre-tx_k` vs `Post-tx_k` `BatchProbe` via `eth_simulateV1`
 *     anchored at `parentBlockHash (B-1)` so zero 12-second interest drift can contaminate causal scoring.
 */
export function createRpcRule43CausalProbers(input: {
  readonly rpcSend: (method: string, params: readonly unknown[]) => Promise<unknown>;
  readonly fetchTx: (txHash: string) => Promise<any>;
  readonly fetchReceipt: (txHash: string) => Promise<any>;
  readonly fetchFullBlockByNumber: (blockNumber: number) => Promise<any>;
  readonly anchorBlock: number;
  readonly windowFromBlock?: number;
  readonly activeEdges: readonly SqlPriceEdge[];
  readonly edgeProgramKeyByEdgeId: ReadonlyMap<string, string | undefined>;
  readonly primaryPoolActivity: ReadonlyMap<string, PoolActivityRule>;
  readonly runtimeExtraPoolTouches?: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  readonly poolLogScopes?: PoolLogScopes;
  readonly selectorDefinitions: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  readonly continuation: OfflineContinuationSnapshot;
  readonly externalContractFacts: ReadonlyMap<string, ExternalContractLogFact>;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly sourceStore?: WitnessSourceStore;
  readonly txIndexCache: Map<string, number>;
  readonly lookupTxIndices?: (txHashes: readonly string[]) => Promise<ReadonlyMap<string, number>>;
  readonly fundingCache: NodeFundingCache;
  readonly isRateLimitError: (err: unknown) => boolean;
  readonly resolveIdentity: (
    definition: SelectorNativeExecutionDefinition,
    edge: SqlPriceEdge,
    source: CanonicalSource,
    pinnedBlockHash: string,
  ) => Promise<SelectorSourceIdentity | undefined>;
  readonly runWithLimiter?: <T>(fn: () => Promise<T>) => Promise<T>;
}): {
  readonly resolveCandidateTxs: Rule43CandidateTxResolverFn;
  readonly probeTx: Rule43ContractTxProbeFn;
  readonly probeSuppressed: Rule43SuppressedProbeFn;
} {
  const executorLower = input.executor.toLowerCase();
  const ownerLower = input.transactionOrigin.toLowerCase();
  const botCode: BotVmRuntimeCode = loadBotVmRuntimeCode(input.transactionOrigin);
  const ownerProbeCode = buildBatchProbeOwnerCode(executorLower);
  const recorderAddress = `0x${createHash("sha256")
    .update(`rule43-batch-recorder:${executorLower}:${ownerLower}`)
    .digest("hex")
    .slice(-40)}`;
  const batchRecorderCode = buildBatchRecorderCode(executorLower, ownerLower);
  const blockCache = new Map<number, Promise<any>>();
  const identityCache = new Map<string, Promise<SelectorSourceIdentity | undefined>>();
  const donorCache = new Map<string, Promise<{ readonly from: string; readonly to: string; readonly data: string } | null>>();
  const runLimited = <T>(fn: () => Promise<T>): Promise<T> =>
    input.runWithLimiter ? input.runWithLimiter(fn) : fn();

  /**
   * Rebasing / scaled-balance ERC-20 donor transfer fallback (mirrors Gate 3 `tryResolve5AScaledDonorTransfer`):
   * when storage-slot `NodeInputFunding.prepare` fails on dynamic-balance tokens (e.g. `aDAI` / `aSUSD`),
   * discovers an external token holder disjoint from all `excludedPools` at `parentBlockHash` so pool reserves
   * remain 100% untouched.
   */
  const resolveScaledDonorTransferCall = (params: {
    readonly token: string;
    readonly targetAmount: bigint;
    readonly parentBlockHash: string;
    readonly parentBlockNumber: number;
    readonly blockOverrides: Record<string, string>;
    readonly baseFeeHex: string;
    readonly witnessTxFrom?: string | null;
    readonly excludedPools: ReadonlySet<string>;
  }): Promise<{ readonly from: string; readonly to: string; readonly data: string } | null> => {
    const tokenLower = params.token.toLowerCase();
    const cacheKey = `${tokenLower}:${params.parentBlockHash}:${params.targetAmount.toString()}:${[...params.excludedPools].sort().join(",")}`;
    let pending = donorCache.get(cacheKey);
    if (pending) return pending;
    pending = (async () => {
      if (params.targetAmount <= 0n) return null;
      const addrRe = /^0x[0-9a-f]{40}$/;
      const seen = new Set<string>([ZeroAddress, executorLower, ownerLower, ...params.excludedPools]);
      const donors: string[] = [];
      const pushDonor = (raw: unknown): boolean => {
        if (typeof raw !== "string") return false;
        const low = raw.toLowerCase();
        if (!addrRe.test(low) || seen.has(low)) return false;
        seen.add(low);
        donors.push(low);
        return true;
      };
      pushDonor(params.witnessTxFrom);
      let edgeDonors = 0;
      for (const e of input.activeEdges) {
        if (edgeDonors >= 10) break;
        if (e.tokenIn.toLowerCase() === tokenLower || e.tokenOut.toLowerCase() === tokenLower) {
          if (pushDonor(e.poolAddress)) edgeDonors++;
        }
      }
      const blockSpec = { blockHash: params.parentBlockHash, requireCanonical: true };
      // Pre-screen cheap candidate balances via 1 Multicall3 eth_call (26 CU) BEFORE paying
      // 60 CU for eth_getLogs or burning 40 CU per empty donor in eth_simulateV1!
      let rankedDonors: string[] = donors;
      let hasRichPreDonor = false;
      if (donors.length > 0) {
        try {
          const mcRes = await batchMulticall3Aggregate3({
            rpc: (m, p) => runLimited(() => input.rpcSend(m, [...p])),
            calls: donors.map((d) => ({
              target: tokenLower,
              callData: RUNTIME_ERC20.encodeFunctionData("balanceOf", [getAddress(d)]),
              allowFailure: true,
            })),
            blockTag: blockSpec,
            chunkSize: 64,
            concurrency: 1,
          });
          const rich: Array<{ donor: string; bal: bigint }> = [];
          for (let i = 0; i < donors.length; i++) {
            const r = mcRes[i];
            if (r?.success && r.returnData.length >= 66) {
              const bal = BigInt(r.returnData.slice(0, 66));
              if (bal >= params.targetAmount) rich.push({ donor: donors[i]!, bal });
            }
          }
          if (rich.length > 0) {
            rich.sort((a, b) => (b.bal > a.bal ? 1 : b.bal < a.bal ? -1 : 0));
            rankedDonors = rich.map((r) => r.donor);
            hasRichPreDonor = true;
          }
        } catch (err) {
          if (input.isRateLimitError(err)) throw err;
        }
      }
      if (!hasRichPreDonor && params.parentBlockNumber > 0) {
        const logDonors: string[] = [];
        try {
          const fromBlk = Math.max(0, params.parentBlockNumber - 9_999);
          const logs = (await runLimited(() =>
            input.rpcSend("eth_getLogs", [
              {
                address: tokenLower,
                topics: [ERC20_TRANSFER_TOPIC0],
                fromBlock: `0x${fromBlk.toString(16)}`,
                toBlock: `0x${params.parentBlockNumber.toString(16)}`,
              },
            ]),
          )) as Array<{ readonly topics?: readonly string[] }>;
          for (let i = (Array.isArray(logs) ? logs.length : 0) - 1; i >= 0 && donors.length < 18; i--) {
            const t2 = logs[i]?.topics?.[2];
            if (typeof t2 === "string" && /^0x0{24}[0-9a-f]{40}$/i.test(t2)) {
              const cand = `0x${t2.slice(26).toLowerCase()}`;
              if (pushDonor(cand)) logDonors.push(cand);
            }
          }
        } catch (err) {
          if (input.isRateLimitError(err)) throw err;
        }
        if (logDonors.length > 0) {
          try {
            const mcRes = await batchMulticall3Aggregate3({
              rpc: (m, p) => runLimited(() => input.rpcSend(m, [...p])),
              calls: logDonors.map((d) => ({
                target: tokenLower,
                callData: RUNTIME_ERC20.encodeFunctionData("balanceOf", [getAddress(d)]),
                allowFailure: true,
              })),
              blockTag: blockSpec,
              chunkSize: 64,
              concurrency: 1,
            });
            const rich: Array<{ donor: string; bal: bigint }> = [];
            for (let i = 0; i < logDonors.length; i++) {
              const r = mcRes[i];
              if (r?.success && r.returnData.length >= 66) {
                const bal = BigInt(r.returnData.slice(0, 66));
                if (bal >= params.targetAmount) rich.push({ donor: logDonors[i]!, bal });
              }
            }
            if (rich.length > 0) {
              rich.sort((a, b) => (b.bal > a.bal ? 1 : b.bal < a.bal ? -1 : 0));
              rankedDonors = rich.map((r) => r.donor);
            } else {
              rankedDonors = donors;
            }
          } catch (err) {
            if (input.isRateLimitError(err)) throw err;
            rankedDonors = donors;
          }
        } else {
          rankedDonors = donors;
        }
      }
      if (rankedDonors.length === 0) return null;
      const balData = RUNTIME_ERC20.encodeFunctionData("balanceOf", [getAddress(executorLower)]);
      const xferData = RUNTIME_ERC20.encodeFunctionData("transfer", [getAddress(executorLower), params.targetAmount]);
      for (const donor of rankedDonors) {
        const donorCall = {
          from: donor,
          to: tokenLower,
          data: xferData,
          value: "0x0",
          gas: "0x80000",
          gasPrice: params.baseFeeHex,
        };
        try {
          const sim = (await runLimited(() =>
            input.rpcSend("eth_simulateV1", [
              {
                blockStateCalls: [
                  {
                    blockOverrides: params.blockOverrides,
                    stateOverrides: {
                      [donor]: { balance: toBeHex(10n ** 18n) },
                    },
                    calls: [
                      { from: ownerLower, to: tokenLower, data: balData, gasPrice: params.baseFeeHex },
                      donorCall,
                      { from: ownerLower, to: tokenLower, data: balData, gasPrice: params.baseFeeHex },
                    ],
                  },
                ],
                validation: false,
              },
              blockSpec,
            ]),
          )) as Array<{ readonly calls?: readonly { readonly status?: string; readonly returnData?: string }[] }>;
          const calls = sim?.[0]?.calls ?? [];
          if (calls[0]?.status !== "0x1" || calls[1]?.status !== "0x1" || calls[2]?.status !== "0x1") continue;
          const b0 = calls[0].returnData && calls[0].returnData.length >= 66 ? BigInt(calls[0].returnData) : 0n;
          const b1 = calls[2].returnData && calls[2].returnData.length >= 66 ? BigInt(calls[2].returnData) : 0n;
          const funded = b1 > b0 ? b1 - b0 : 0n;
          if (funded > 0n && funded + 4n >= params.targetAmount) {
            return donorCall;
          }
        } catch (err) {
          if (input.isRateLimitError(err)) throw err;
        }
      }
      return null;
    })();
    donorCache.set(cacheKey, pending);
    pending.catch(() => donorCache.delete(cacheKey));
    return pending;
  };

  // Reuse Live's exact per-family isolated Touch resolver builder (zero re-assembled custom scopes!).
  const { poolLogScopes: resolvedScopes, familyPoolLogScopes } = resolveFamilyPoolLogScopesMap({
    edges: input.activeEdges,
    poolLogScopes: input.poolLogScopes,
    selectorDefinitionsOverride: input.selectorDefinitions,
  });
  const fullLiveResolver = buildSqlPoolLegResolverFromActivity({
    edges: input.activeEdges,
    primaryPoolActivity: input.primaryPoolActivity,
    extraPoolTouches: input.runtimeExtraPoolTouches,
    poolLogScopes: resolvedScopes,
    familyPoolLogScopes,
  });
  const livePrimaryObserver = fullLiveResolver.observePrimary;

  const contractExtraObserverCache = new Map<string, (obs: BlockTouchedObservation) => ObservedPoolLegRefresh>();
  const getLiveContractExtraObserver = (
    target: Rule43CausalContractTarget,
  ): ((obs: BlockTouchedObservation) => ObservedPoolLegRefresh) => {
    const cLower = target.contractAddress.toLowerCase();
    const cached = contractExtraObserverCache.get(cLower);
    if (cached) return cached;
    const targetEdges: SqlPriceEdge[] = [];
    const seenEdge = new Set<string>();
    const cOnlyExtras = new Map<string, SqlExtraPoolTouch[]>();
    for (const slice of target.families) {
      for (const edge of slice.boundEdges) {
        const id = edge.candidateInstanceKey;
        if (!seenEdge.has(id)) {
          seenEdge.add(id);
          targetEdges.push(edge);
        }
        const extras = (input.runtimeExtraPoolTouches?.get(id) ?? []).filter(
          (ex) =>
            ex.poolAddress.toLowerCase() === cLower &&
            ex.poolId == null &&
            !ex.activity?.on.includes("asset-scoped-pool"),
        );
        if (extras.length > 0) {
          cOnlyExtras.set(id, extras);
        }
      }
    }
    const { observeExtra } = buildSqlPoolLegResolverFromActivity({
      edges: targetEdges,
      primaryPoolActivity: new Map(),
      extraPoolTouches: cOnlyExtras,
      poolLogScopes: resolvedScopes,
      familyPoolLogScopes,
    });
    contractExtraObserverCache.set(cLower, observeExtra);
    return observeExtra;
  };

  const getFullBlockCached = (blockNumber: number): Promise<any> => {
    let p = blockCache.get(blockNumber);
    if (!p) {
      p = runLimited(() => input.fetchFullBlockByNumber(blockNumber));
      blockCache.set(blockNumber, p);
      p.catch(() => blockCache.delete(blockNumber));
    }
    return p;
  };

  const getIdentityCached = (
    def: SelectorNativeExecutionDefinition,
    edge: SqlPriceEdge,
    source: CanonicalSource,
    parentBlockHash: string,
  ): Promise<SelectorSourceIdentity | undefined> => {
    const key = `${edge.candidateInstanceKey}:${parentBlockHash}`;
    let p = identityCache.get(key);
    if (!p) {
      p = runLimited(() => input.resolveIdentity(def, edge, source, parentBlockHash));
      identityCache.set(key, p);
      p.catch(() => identityCache.delete(key));
    }
    return p;
  };

  type PinnedCompileHelpers = {
    readonly readCall: (to: string, data: string) => Promise<string>;
    readonly readCode: (address: string) => Promise<string>;
    readonly readStorage: (address: string, slot: string) => Promise<string>;
    readonly getCreditSimulationTransport: (edge: SqlPriceEdge) => StrictSimulationTransport | undefined;
    readonly close: () => Promise<void>;
  };

  // Share readCall/readCode/readStorage caches across all Rule 4.3 targets & txs pinned to the same parentBlockHash.
  const sharedReadCachesByParentBlock = new Map<
    string,
    {
      readonly callCache: Map<string, Promise<string>>;
      readonly codeCache: Map<string, Promise<string>>;
      readonly storageCache: Map<string, Promise<string>>;
    }
  >();
  const getSharedBlockReadCaches = (parentBlockHash: string) => {
    const k = parentBlockHash.toLowerCase();
    let entry = sharedReadCachesByParentBlock.get(k);
    if (!entry) {
      if (sharedReadCachesByParentBlock.size > 128) {
        const oldest = sharedReadCachesByParentBlock.keys().next().value;
        if (oldest !== undefined) sharedReadCachesByParentBlock.delete(oldest);
      }
      entry = {
        callCache: new Map<string, Promise<string>>(),
        codeCache: new Map<string, Promise<string>>(),
        storageCache: new Map<string, Promise<string>>(),
      };
      sharedReadCachesByParentBlock.set(k, entry);
    }
    return entry;
  };

  const createPinnedCompileHelpers = (
    preSource: CanonicalSource,
    parentBlockHash: string,
  ): PinnedCompileHelpers => {
    const blockRef = { blockHash: parentBlockHash, requireCanonical: true };
    const { callCache, codeCache, storageCache } = getSharedBlockReadCaches(parentBlockHash);
    let creditSim: ReturnType<typeof createNodeStrictSourceSimulation> | undefined;

    const rpcWithLimit = (method: string, params: readonly unknown[]) =>
      runLimited(() => input.rpcSend(method, [...params]));

    const readCall = (to: string, data: string): Promise<string> => {
      const k = `${to.toLowerCase()}:${data.toLowerCase()}`;
      let p = callCache.get(k);
      if (!p) {
        p = rpcWithLimit("eth_call", [{ to: to.toLowerCase(), data: data.toLowerCase() }, blockRef]).then((r) =>
          String(r ?? "0x").toLowerCase(),
        );
        callCache.set(k, p);
        p.catch(() => callCache.delete(k));
      }
      return p;
    };
    const readCode = (addr: string): Promise<string> => {
      const k = addr.toLowerCase();
      let p = codeCache.get(k);
      if (!p) {
        p = rpcWithLimit("eth_getCode", [k, blockRef]).then((r) => String(r ?? "0x").toLowerCase());
        codeCache.set(k, p);
        p.catch(() => codeCache.delete(k));
      }
      return p;
    };
    const readStorage = (addr: string, slot: string): Promise<string> => {
      const k = `${addr.toLowerCase()}:${slot.toLowerCase()}`;
      let p = storageCache.get(k);
      if (!p) {
        p = rpcWithLimit("eth_getStorageAt", [addr.toLowerCase(), slot.toLowerCase(), blockRef]).then((r) =>
          String(r ?? "0x").toLowerCase(),
        );
        storageCache.set(k, p);
        p.catch(() => storageCache.delete(k));
      }
      return p;
    };
    const getCreditSimulationTransport = (edge: SqlPriceEdge): StrictSimulationTransport | undefined => {
      if (sqlSelectorModules.get(edge.selector.toLowerCase())?.definition.domain !== "credit") {
        return undefined;
      }
      if (!creditSim) {
        creditSim = createNodeStrictSourceSimulation({
          identity: { source: preSource, chainId: 1, rpcUrl: "http://127.0.0.1:1" },
          executionGasLimit: 0x1000000,
          timeoutMs: 30_000,
          executor: input.executor,
          executorRuntimeCode: botCode,
          allowExecutorCodeOverride: true,
          simulationMethod: "eth_simulateV1",
          tracePolicy: "allow",
          fundingCache: input.fundingCache,
          rpcSend: (m, p) => rpcWithLimit(m, p),
          onFatal() {},
        });
      }
      return creditSim.transport;
    };
    return {
      readCall,
      readCode,
      readStorage,
      getCreditSimulationTransport,
      close: async () => {
        if (creditSim) await creditSim.closeAndDrain().catch(() => {});
      },
    };
  };

  type ExactCreditQuoteFn = NonNullable<
    Awaited<ReturnType<typeof compileProductionCandidateLegs>>["quoteExactCreditAtPrefixState"]
  >;

  const compileEdgeProbeItem = async (
    edge: SqlPriceEdge,
    preSource: CanonicalSource,
    parentBlockHash: string,
    flowTag: string,
    helpers: PinnedCompileHelpers,
  ): Promise<{
    readonly item: Rule43BatchProbeItem;
    readonly tokenInLower: string;
    readonly amountIn: bigint;
    readonly quoteExactCreditAtPrefixState?: ExactCreditQuoteFn;
  } | null> => {
    const qRow = input.continuation.quotedRows.get(edge.candidateInstanceKey);
    const amountIn = qRow && qRow.amountIn > 0n ? qRow.amountIn : 10n ** 18n;
    const programKey = input.edgeProgramKeyByEdgeId.get(edge.candidateInstanceKey);
    const compiled = await compileProductionCandidateLegs({
      purpose: "quote-probe",
      edge,
      source: preSource,
      amountIn,
      executor: input.executor,
      transactionOrigin: input.transactionOrigin,
      ...(programKey ? { programKey } : {}),
      selectorDefinitions: input.selectorDefinitions,
      ignoreBindingCache: true,
      pinnedBlockHash: parentBlockHash,
      resolveIdentity: (def, e, src, h) => getIdentityCached(def, e, src, h ?? parentBlockHash),
      readCall: helpers.readCall,
      readCode: helpers.readCode,
      readStorage: helpers.readStorage,
      simulationTransport: helpers.getCreditSimulationTransport(edge),
    });
    const forwardLeg = compiled.legs[0]?.leg;
    if (!forwardLeg) return null;
    const item = buildRule43SingleHopProbeItem({
      edge,
      forwardProgramHex: forwardLeg.program,
      amountIn,
      executor: input.executor,
      recorderAddress,
      flowTag,
    });
    if (!item) return null;
    return {
      item,
      tokenInLower: edge.tokenIn.toLowerCase(),
      amountIn,
      ...(compiled.quoteExactCreditAtPrefixState
        ? { quoteExactCreditAtPrefixState: compiled.quoteExactCreditAtPrefixState }
        : {}),
    };
  };

  const resolveCandidateTxs: Rule43CandidateTxResolverFn = async ({ target }) => {
    const observeExtra = getLiveContractExtraObserver(target);
    const maxCandidates = Math.min(24, Math.max(8, target.families.length * 4));
    return resolveSharedRule43CandidateTxs({
      contractAddress: target.contractAddress,
      seedTxHashes: target.candidateTxHashes,
      wakingSeedTxHashes: target.wakingCandidateTxHashes,
      externalContractFact: input.externalContractFacts.get(target.contractAddress),
      anchorBlock: input.anchorBlock,
      windowFromBlock: input.windowFromBlock,
      rpcSend: input.rpcSend,
      sourceStore: input.sourceStore,
      txIndexCache: input.txIndexCache,
      lookupTxIndices: input.lookupTxIndices,
      isRateLimitError: input.isRateLimitError,
      runLimited,
      wouldWakeObservation: (obs) => observeExtra(obs).legIds.length > 0,
      poolSize: Math.max(24, maxCandidates * 2),
      maxCandidates,
    });
  };

  const probeTx: Rule43ContractTxProbeFn = async ({ target, pendingFamilies, txHash }) => {
    const emptyRes = (
      reason: string,
      skipCategory: Rule43SkipCategory,
      skipCategoryBySelector?: ReadonlyMap<string, Rule43SkipCategory>,
    ): Rule43TxProbeResult => ({
      validTx: false,
      txHash,
      reason,
      skipCategory,
      ...(skipCategoryBySelector ? { skipCategoryBySelector } : {}),
      outcomesBySelector: new Map(),
    });

    const loaded = await runLimited(() =>
      loadOrFetchWitnessTxAndReceipt({
        txHash,
        sourceStore: input.sourceStore,
        fetchTx: input.fetchTx,
        fetchReceipt: input.fetchReceipt,
      }),
    );
    if (!loaded.ok) return emptyRes(loaded.reason, "fetch_failed");
    const { tx, receipt } = loaded;
    const cLower = target.contractAddress.toLowerCase();
    const contractLogs = receipt.logs.filter((l) => l.address.toLowerCase() === cLower);
    const contractIsTxTo = tx.to?.toLowerCase() === cLower;
    if (!contractIsTxTo && contractLogs.length === 0) {
      return emptyRes("contract not touched in tx_k receipt", "not_touched");
    }

    // Live-parity wake filter via Live's exact per-family isolated `buildSqlPoolLegResolverFromActivity`:
    // evaluates `tx_k` against each family's own `touched.json` rules and exact `runtimeExtraPoolTouches`.
    const observeExtra = getLiveContractExtraObserver(target);
    const txHashLower = txHash.toLowerCase();
    const wokenByContractEdgeIds = new Set<string>();
    if (contractIsTxTo) {
      const hit = observeExtra({
        kind: "call",
        target: cLower,
        data: typeof tx.data === "string" ? tx.data : "0x",
        transactionHash: txHashLower,
      });
      for (const id of hit.legIds) wokenByContractEdgeIds.add(id);
    }
    for (const l of contractLogs) {
      const hit = observeExtra({
        kind: "log",
        address: cLower,
        topics: l.topics.map((t) => t.toLowerCase()),
        data: l.data,
        transactionHash: txHashLower,
      });
      for (const id of hit.legIds) wokenByContractEdgeIds.add(id);
    }
    if (wokenByContractEdgeIds.size === 0) {
      return emptyRes("tx_k did not wake any bound edges under live Touch module", "suppressed");
    }

    const directHitPoolKeys = extractTxDirectHitPoolKeys({
      receiptLogs: receipt.logs.map((l) => ({
        address: l.address.toLowerCase(),
        topics: l.topics.map((t) => t.toLowerCase()),
        data: l.data,
        logIndex: l.index,
      })),
      excludedContractAddress: cLower,
      activeEdges: input.activeEdges,
      primaryPoolActivity: input.primaryPoolActivity,
      poolLogScopes: resolvedScopes,
      familyPoolLogScopes,
      observePrimary: livePrimaryObserver,
    });

    const skipBySelector = new Map<string, Rule43SkipCategory>();
    const sampledBySelector = new Map<string, readonly SqlPriceEdge[]>();
    const uniqueEdges: SqlPriceEdge[] = [];
    const seenEdgeIds = new Set<string>();
    for (const slice of pendingFamilies) {
      const wokenSliceEdges = slice.boundEdges.filter((e) => wokenByContractEdgeIds.has(e.candidateInstanceKey));
      if (wokenSliceEdges.length === 0) {
        skipBySelector.set(slice.selector, "suppressed");
        continue;
      }
      const sampled = sampleIndirectEdgesForRule43(
        wokenSliceEdges,
        directHitPoolKeys,
        RULE43_MAX_SAMPLED_POOLS_PER_FAMILY,
      );
      if (sampled.length === 0) {
        skipBySelector.set(slice.selector, "no_indirect_pools");
        continue;
      }
      sampledBySelector.set(slice.selector, sampled);
      for (const e of sampled) {
        if (!seenEdgeIds.has(e.candidateInstanceKey)) {
          seenEdgeIds.add(e.candidateInstanceKey);
          uniqueEdges.push(e);
        }
      }
    }
    if (uniqueEdges.length === 0) {
      const anyNoIndirect = [...skipBySelector.values()].includes("no_indirect_pools");
      return emptyRes(
        "no indirect pools remaining after excluding tx_k direct hits",
        anyNoIndirect ? "no_indirect_pools" : "suppressed",
        skipBySelector,
      );
    }

    const blk = await getFullBlockCached(receipt.blockNumber);
    if (!blk || typeof blk.parentHash !== "string" || !/^0x[0-9a-f]{64}$/i.test(blk.parentHash)) {
      return emptyRes("missing full block header", "fetch_failed");
    }
    const rawTxs = Array.isArray(blk.transactions) ? (blk.transactions as readonly Record<string, any>[]) : [];
    const k = rawTxs.findIndex((t) => typeof t?.hash === "string" && t.hash.toLowerCase() === txHashLower);
    if (k < 0) return emptyRes("tx_k not found in full block transactions", "fetch_failed");

    const parentBlockHash = blk.parentHash.toLowerCase();
    const blockNumber = receipt.blockNumber;
    const blockTs = typeof blk.timestamp === "string" ? Number(BigInt(blk.timestamp)) : Number(blk.timestamp ?? 0);
    const baseFeeHex =
      typeof blk.baseFeePerGas === "string" && /^0x[0-9a-f]+$/i.test(blk.baseFeePerGas)
        ? blk.baseFeePerGas
        : `0x${(1_000_000_000).toString(16)}`;

    const preSource: CanonicalSource = {
      number: blockNumber - 1,
      hash: parentBlockHash,
      generation: 1,
    };

    const compiledByEdgeId = new Map<
      string,
      { readonly item: Rule43BatchProbeItem; readonly tokenInLower: string; readonly amountIn: bigint }
    >();
    const exactCreditQuoteByEdgeId = new Map<string, ExactCreditQuoteFn>();
    const maxTokenInAmounts = new Map<string, bigint>();
    let maxNativeFund = 0n;
    const compileHelpers = createPinnedCompileHelpers(preSource, parentBlockHash);

    try {
      await Promise.all(
        uniqueEdges.map(async (edge) => {
          try {
            const built = await compileEdgeProbeItem(
              edge,
              preSource,
              parentBlockHash,
              `${cLower}:${txHash}`,
              compileHelpers,
            );
            if (!built) return;
            const { item, tokenInLower, amountIn, quoteExactCreditAtPrefixState } = built;
            compiledByEdgeId.set(edge.candidateInstanceKey, { item, tokenInLower, amountIn });
            if (quoteExactCreditAtPrefixState) {
              exactCreditQuoteByEdgeId.set(edge.candidateInstanceKey, quoteExactCreditAtPrefixState);
            }
            if (tokenInLower === ZeroAddress) {
              if (amountIn > maxNativeFund) maxNativeFund = amountIn;
            } else {
              const prev = maxTokenInAmounts.get(tokenInLower) ?? 0n;
              if (amountIn > prev) maxTokenInAmounts.set(tokenInLower, amountIn);
            }
          } catch (err) {
            if (input.isRateLimitError(err) || err instanceof ProductionCompilerWiringError) throw err;
            // Pool may not yet exist or be uncompilable at historical block B-1 -> mark unprobeable.
          }
        }),
      );
    } finally {
      await compileHelpers.close();
    }

    for (const [sel, sampled] of sampledBySelector.entries()) {
      if (!sampled.some((e) => compiledByEdgeId.has(e.candidateInstanceKey))) {
        skipBySelector.set(sel, "compile_failed");
      }
    }
    if (compiledByEdgeId.size === 0) {
      return emptyRes("0 sampled indirect edges compiled at parent block B-1", "compile_failed", skipBySelector);
    }

    const prefixCallsPre = rawTxs.slice(0, k).map((t) => blockTxObjectToEthSimulateCall(t, baseFeeHex));
    const txKCall = blockTxObjectToEthSimulateCall(rawTxs[k]!, baseFeeHex);
    const prefixCallsPost = [...prefixCallsPre, txKCall];

    // Prepare ERC-20 funding storage overrides anchored strictly at parentBlockHash (B-1),
    // falling back to Gate 3's external donor-transfer probe for rebasing/scaled-balance tokens.
    const probedPools = new Set<string>(uniqueEdges.map((e) => e.poolAddress.toLowerCase()));
    const donorProbeBlockOverrides = buildLockedRule43BlockOverrides({
      blockNumber,
      blockTimestamp: blockTs,
      baseFeePerGasHex: baseFeeHex,
      blockGasLimitHex: typeof blk.gasLimit === "string" ? blk.gasLimit : undefined,
      feeRecipient: typeof blk.miner === "string" ? blk.miner : undefined,
      prefixCalls: [],
      batchCallCount: 1,
    });
    const mergedFundingOverrides: Record<string, Record<string, unknown>> = {};
    const donorCalls: Array<{ readonly from: string; readonly to: string; readonly data: string }> = [];
    const donorAddresses = new Set<string>();
    const failedTokens = new Set<string>();
    const fundingClient = new NodeInputFunding(
      input.rpcSend,
      { blockHash: parentBlockHash, requireCanonical: true },
      input.fundingCache,
    );
    await Promise.all(
      [...maxTokenInAmounts.entries()].map(async ([token, maxAmt]) => {
        try {
          const res = await runLimited(() =>
            fundingClient.prepare([{ token, to: executorLower, amount: (maxAmt * 2n).toString() }]),
          );
          mergeStateOverrideRecords(mergedFundingOverrides, res.overrides);
        } catch (err) {
          if (input.isRateLimitError(err)) throw err;
          const donorCall = await resolveScaledDonorTransferCall({
            token,
            targetAmount: maxAmt,
            parentBlockHash,
            parentBlockNumber: blockNumber - 1,
            blockOverrides: donorProbeBlockOverrides,
            baseFeeHex,
            witnessTxFrom: tx.from,
            excludedPools: probedPools,
          });
          if (donorCall) {
            donorCalls.push(donorCall);
            donorAddresses.add(donorCall.from);
          } else {
            failedTokens.add(token);
          }
        }
      }),
    );

    const runnableItems: Rule43BatchProbeItem[] = [];
    const runnableEdgeIds = new Set<string>();
    for (const [edgeId, entry] of compiledByEdgeId.entries()) {
      if (entry.tokenInLower !== ZeroAddress && failedTokens.has(entry.tokenInLower)) continue;
      runnableItems.push(entry.item);
      runnableEdgeIds.add(edgeId);
    }
    for (const [sel, sampled] of sampledBySelector.entries()) {
      if (!skipBySelector.has(sel) && !sampled.some((e) => runnableEdgeIds.has(e.candidateInstanceKey))) {
        skipBySelector.set(sel, "funding_failed");
      }
    }
    if (runnableItems.length === 0) {
      return emptyRes("0 sampled indirect edges fundable at parent block B-1", "funding_failed", skipBySelector);
    }

    const itemChunks: Rule43BatchProbeItem[][] = [];
    for (let i = 0; i < runnableItems.length; i += RULE43_ITEMS_PER_BATCH_CALL) {
      itemChunks.push(runnableItems.slice(i, i + RULE43_ITEMS_PER_BATCH_CALL));
    }

    const batchCalls = itemChunks.map((chunk) => ({
      from: ownerLower,
      to: ownerLower,
      data: encodeRule43BatchCalldata(chunk, STARTUP_BATCH_ITEM_GAS_CAP),
      value: "0x0",
      gas: "0x1000000",
      gasPrice: baseFeeHex,
    }));

    // Identical `blockOverrides` locked for BOTH Pre-tx_k and Post-tx_k (same number, same timestamp!).
    const lockedBlockOverrides = buildLockedRule43BlockOverrides({
      blockNumber,
      blockTimestamp: blockTs,
      baseFeePerGasHex: baseFeeHex,
      blockGasLimitHex: typeof blk.gasLimit === "string" ? blk.gasLimit : undefined,
      feeRecipient: typeof blk.miner === "string" ? blk.miner : undefined,
      prefixCalls: [...prefixCallsPost, ...donorCalls],
      batchCallCount: batchCalls.length,
    });

    const ownerBalance =
      maxNativeFund * 2n + 10_000n * 10n ** 18n;
    const stateOverrides: Record<string, Record<string, unknown>> = {
      ...mergedFundingOverrides,
      [ownerLower]: {
        balance: toBeHex(ownerBalance),
        code: ownerProbeCode,
      },
      [executorLower]: {
        ...(mergedFundingOverrides[executorLower] ?? {}),
        balance: "0x0",
        code: botCode.code,
      },
      [recorderAddress]: {
        code: batchRecorderCode,
      },
    };
    for (const donor of donorAddresses) {
      if (donor !== ownerLower && donor !== executorLower) {
        stateOverrides[donor] = {
          ...(stateOverrides[donor] ?? {}),
          balance: toBeHex(10n ** 18n),
        };
      }
    }

    const runSim = async (calls: readonly Record<string, unknown>[], blockOverridesOverride?: Record<string, string>) =>
      runLimited(
        () =>
          input.rpcSend("eth_simulateV1", [
            {
              blockStateCalls: [
                {
                  blockOverrides: blockOverridesOverride ?? lockedBlockOverrides,
                  stateOverrides,
                  calls,
                },
              ],
              validation: false,
            },
            { blockHash: parentBlockHash, requireCanonical: true },
          ]) as Promise<Array<{ readonly calls?: readonly { readonly status?: string; readonly returnData?: string }[] }>>,
      );

    // Every BatchProbe item reverts internally (0 persistent/transient state delta outside ownerLower nonce).
    // When donorCalls is empty and tx_k does not collide with synthetic actors, fuse Pre + Post into ONE
    // eth_simulateV1 (`[...prefixPre, ...batchCalls, txKCall, ...batchCalls]` -> 50% CU reduction!).
    const txKCallForFuse = prefixCallsPost[prefixCallsPre.length]!;
    const txKFrom = typeof txKCallForFuse?.from === "string" ? txKCallForFuse.from.toLowerCase() : "";
    const txKTo = typeof txKCallForFuse?.to === "string" ? txKCallForFuse.to.toLowerCase() : "";
    const canFusePrePost =
      donorCalls.length === 0 &&
      txKCallForFuse !== undefined &&
      txKFrom !== ownerLower &&
      txKFrom !== executorLower &&
      txKFrom !== recorderAddress &&
      txKTo !== ownerLower &&
      txKTo !== executorLower &&
      txKTo !== recorderAddress;

    let preSimCalls: readonly { readonly status?: string; readonly returnData?: string }[] = [];
    let postSimCalls: readonly { readonly status?: string; readonly returnData?: string }[] = [];
    let preBatchOffset = prefixCallsPre.length + donorCalls.length;
    let postBatchOffset = prefixCallsPost.length + donorCalls.length;
    let usedFused = false;

    if (canFusePrePost) {
      const fusedBlockOverrides = buildLockedRule43BlockOverrides({
        blockNumber,
        blockTimestamp: blockTs,
        baseFeePerGasHex: baseFeeHex,
        blockGasLimitHex: typeof blk.gasLimit === "string" ? blk.gasLimit : undefined,
        feeRecipient: typeof blk.miner === "string" ? blk.miner : undefined,
        prefixCalls: prefixCallsPost,
        batchCallCount: batchCalls.length * 2,
      });
      try {
        const fusedSim = await runSim(
          [...prefixCallsPre, ...batchCalls, txKCallForFuse, ...batchCalls],
          fusedBlockOverrides,
        );
        const allCalls = fusedSim?.[0]?.calls ?? [];
        const txKPos = prefixCallsPre.length + batchCalls.length;
        if (allCalls.length === prefixCallsPre.length + batchCalls.length + 1 + batchCalls.length) {
          if (allCalls[txKPos]?.status !== "0x1") {
            return emptyRes("tx_k reverted during eth_simulateV1 prefix replay", "sim_failed", skipBySelector);
          }
          preSimCalls = allCalls;
          postSimCalls = allCalls;
          preBatchOffset = prefixCallsPre.length;
          postBatchOffset = txKPos + 1;
          usedFused = true;
        }
      } catch (err) {
        if (input.isRateLimitError(err)) throw err;
        usedFused = false;
      }
    }

    if (!usedFused) {
      let preSim: Array<{ readonly calls?: readonly { readonly status?: string; readonly returnData?: string }[] }>;
      let postSim: Array<{ readonly calls?: readonly { readonly status?: string; readonly returnData?: string }[] }>;
      try {
        [preSim, postSim] = await Promise.all([
          runSim([...prefixCallsPre, ...donorCalls, ...batchCalls]),
          runSim([...prefixCallsPost, ...donorCalls, ...batchCalls]),
        ]);
      } catch (err) {
        if (input.isRateLimitError(err)) throw err;
        return emptyRes(`eth_simulateV1 error: ${err instanceof Error ? err.message : String(err)}`, "sim_failed", skipBySelector);
      }
      preSimCalls = preSim?.[0]?.calls ?? [];
      postSimCalls = postSim?.[0]?.calls ?? [];
      preBatchOffset = prefixCallsPre.length + donorCalls.length;
      postBatchOffset = prefixCallsPost.length + donorCalls.length;
      if (postSimCalls[prefixCallsPre.length]?.status !== "0x1") {
        return emptyRes("tx_k reverted during eth_simulateV1 prefix replay", "sim_failed", skipBySelector);
      }
    }
    const preOutcomeByEdgeId = new Map<string, Rule43ProbeOutcome>();
    const postOutcomeByEdgeId = new Map<string, Rule43ProbeOutcome>();
    for (let cIdx = 0; cIdx < itemChunks.length; cIdx++) {
      const chunk = itemChunks[cIdx]!;
      const preCall = preSimCalls[preBatchOffset + cIdx];
      const postCall = postSimCalls[postBatchOffset + cIdx];
      const preDecoded =
        preCall?.status === "0x1" && typeof preCall.returnData === "string"
          ? decodeRule43BatchReturnData(preCall.returnData, chunk.length, STARTUP_BATCH_ITEM_GAS_CAP)
          : chunk.map(() => ({ kind: "unprobeable" as const }));
      const postDecoded =
        postCall?.status === "0x1" && typeof postCall.returnData === "string"
          ? decodeRule43BatchReturnData(postCall.returnData, chunk.length, STARTUP_BATCH_ITEM_GAS_CAP)
          : chunk.map(() => ({ kind: "unprobeable" as const }));
      for (let i = 0; i < chunk.length; i++) {
        preOutcomeByEdgeId.set(chunk[i]!.edgeId, preDecoded[i]!);
        postOutcomeByEdgeId.set(chunk[i]!.edgeId, postDecoded[i]!);
      }
    }

    if (exactCreditQuoteByEdgeId.size > 0) {
      await Promise.all(
        [...exactCreditQuoteByEdgeId.entries()].map(async ([edgeId, quoteAtPrefix]) => {
          if (!runnableEdgeIds.has(edgeId)) return;
          const edge = uniqueEdges.find((e) => e.candidateInstanceKey === edgeId);
          if (!edge) return;
          const commonArgs = {
            lockedBlockOverrides,
            parentBlockHash,
            fundingCache: input.fundingCache,
            rpcSend: (m: string, p: readonly unknown[]) => runLimited(() => input.rpcSend(m, [...p])),
            resolveDonorTransfer: (tok: string, amt: bigint) =>
              resolveScaledDonorTransferCall({
                token: tok,
                targetAmount: amt,
                parentBlockHash,
                parentBlockNumber: blockNumber - 1,
                blockOverrides: donorProbeBlockOverrides,
                baseFeeHex,
                witnessTxFrom: tx.from,
                excludedPools: probedPools,
              }),
          };
          const [preExact, postExact]: readonly [PrefixCreditQuoteOutcome, PrefixCreditQuoteOutcome] = await Promise.all([
            quoteAtPrefix({ ...commonArgs, prefixCalls: prefixCallsPre }),
            quoteAtPrefix({ ...commonArgs, prefixCalls: prefixCallsPost }),
          ]);
          if (preExact.kind !== "unprobeable" || postExact.kind !== "unprobeable") {
            preOutcomeByEdgeId.set(edgeId, preExact);
            postOutcomeByEdgeId.set(edgeId, postExact);
          }
        }),
      );
    }

    const outcomesBySelector = new Map<
      string,
      { readonly pre: readonly Rule43ProbeOutcome[]; readonly post: readonly Rule43ProbeOutcome[] }
    >();
    for (const [sel, sampled] of sampledBySelector.entries()) {
      if (skipBySelector.has(sel)) continue;
      const preList: Rule43ProbeOutcome[] = [];
      const postList: Rule43ProbeOutcome[] = [];
      for (const e of sampled) {
        preList.push(preOutcomeByEdgeId.get(e.candidateInstanceKey) ?? { kind: "unprobeable" });
        postList.push(postOutcomeByEdgeId.get(e.candidateInstanceKey) ?? { kind: "unprobeable" });
      }
      outcomesBySelector.set(sel, { pre: preList, post: postList });
    }

    return {
      validTx: true,
      txHash,
      ...(skipBySelector.size > 0 ? { skipCategoryBySelector: skipBySelector } : {}),
      outcomesBySelector,
    };
  };

  const probeSuppressed: Rule43SuppressedProbeFn = async ({ target, slice, txHash }) => {
    const loaded = await runLimited(() =>
      loadOrFetchWitnessTxAndReceipt({
        txHash,
        sourceStore: input.sourceStore,
        fetchTx: input.fetchTx,
        fetchReceipt: input.fetchReceipt,
      }),
    );
    if (!loaded.ok) return null;
    const { tx, receipt } = loaded;
    const cLower = target.contractAddress.toLowerCase();
    const txHashLower = txHash.toLowerCase();
    const contractLogs = receipt.logs.filter((l) => l.address.toLowerCase() === cLower);
    const contractIsTxTo = tx.to?.toLowerCase() === cLower;
    if (!contractIsTxTo && contractLogs.length === 0) return null;

    // Identify edges already woken by Live on `tx_k` (via primary pool logs or other extra dependencies);
    // only edges left unrefreshed by Live are vulnerable to a missed refresh from suppressing `cLower`.
    const alreadyRefreshedByLive = new Set<string>();
    if (typeof tx.to === "string" && tx.to.length > 0) {
      const callObs: BlockTouchedObservation = {
        kind: "call",
        target: tx.to.toLowerCase(),
        data: typeof tx.data === "string" ? tx.data : "0x",
        transactionHash: txHashLower,
      };
      for (const id of fullLiveResolver.observePrimary(callObs).legIds) alreadyRefreshedByLive.add(id);
      for (const id of fullLiveResolver.observeExtra(callObs).legIds) alreadyRefreshedByLive.add(id);
    }
    for (const l of receipt.logs) {
      const logObs: BlockTouchedObservation = {
        kind: "log",
        address: l.address.toLowerCase(),
        topics: l.topics.map((t) => t.toLowerCase()),
        data: l.data,
        transactionHash: txHashLower,
      };
      for (const id of fullLiveResolver.observePrimary(logObs).legIds) alreadyRefreshedByLive.add(id);
      for (const id of fullLiveResolver.observeExtra(logObs).legIds) alreadyRefreshedByLive.add(id);
    }

    const unrefreshedEdges = slice.boundEdges.filter((e) => !alreadyRefreshedByLive.has(e.candidateInstanceKey));
    const directHitPoolKeys = extractTxDirectHitPoolKeys({
      receiptLogs: receipt.logs.map((l) => ({
        address: l.address.toLowerCase(),
        topics: l.topics.map((t) => t.toLowerCase()),
        data: l.data,
        logIndex: l.index,
      })),
      excludedContractAddress: cLower,
      activeEdges: input.activeEdges,
      primaryPoolActivity: input.primaryPoolActivity,
      poolLogScopes: resolvedScopes,
      familyPoolLogScopes,
      observePrimary: livePrimaryObserver,
    });
    const sampled = sampleIndirectEdgesForRule43(
      unrefreshedEdges,
      directHitPoolKeys,
      RULE43_MAX_SAMPLED_POOLS_PER_FAMILY,
    );
    if (sampled.length === 0) return { pre: [], post: [] };

    const blk = await getFullBlockCached(receipt.blockNumber);
    if (!blk || typeof blk.parentHash !== "string" || !/^0x[0-9a-f]{64}$/i.test(blk.parentHash)) {
      return null;
    }
    const rawTxs = Array.isArray(blk.transactions) ? (blk.transactions as readonly Record<string, any>[]) : [];
    const k = rawTxs.findIndex((t) => typeof t?.hash === "string" && t.hash.toLowerCase() === txHashLower);
    if (k < 0) return null;

    const parentBlockHash = blk.parentHash.toLowerCase();
    const blockNumber = receipt.blockNumber;
    const blockTs = typeof blk.timestamp === "string" ? Number(BigInt(blk.timestamp)) : Number(blk.timestamp ?? 0);
    const baseFeeHex =
      typeof blk.baseFeePerGas === "string" && /^0x[0-9a-f]+$/i.test(blk.baseFeePerGas)
        ? blk.baseFeePerGas
        : `0x${(1_000_000_000).toString(16)}`;
    const preSource: CanonicalSource = {
      number: blockNumber - 1,
      hash: parentBlockHash,
      generation: 1,
    };

    const compiledByEdgeId = new Map<
      string,
      { readonly item: Rule43BatchProbeItem; readonly tokenInLower: string; readonly amountIn: bigint }
    >();
    const exactCreditQuoteByEdgeId = new Map<string, ExactCreditQuoteFn>();
    const maxTokenInAmounts = new Map<string, bigint>();
    let maxNativeFund = 0n;
    const compileHelpers = createPinnedCompileHelpers(preSource, parentBlockHash);
    try {
      await Promise.all(
        sampled.map(async (edge) => {
          try {
            const built = await compileEdgeProbeItem(
              edge,
              preSource,
              parentBlockHash,
              `sup:${cLower}:${txHash}`,
              compileHelpers,
            );
            if (!built) return;
            const { item, tokenInLower, amountIn, quoteExactCreditAtPrefixState } = built;
            compiledByEdgeId.set(edge.candidateInstanceKey, { item, tokenInLower, amountIn });
            if (quoteExactCreditAtPrefixState) {
              exactCreditQuoteByEdgeId.set(edge.candidateInstanceKey, quoteExactCreditAtPrefixState);
            }
            if (tokenInLower === ZeroAddress) {
              if (amountIn > maxNativeFund) maxNativeFund = amountIn;
            } else {
              const prev = maxTokenInAmounts.get(tokenInLower) ?? 0n;
              if (amountIn > prev) maxTokenInAmounts.set(tokenInLower, amountIn);
            }
          } catch (err) {
            if (input.isRateLimitError(err) || err instanceof ProductionCompilerWiringError) throw err;
          }
        }),
      );
    } finally {
      await compileHelpers.close();
    }
    if (compiledByEdgeId.size === 0) return { pre: [], post: [] };

    const prefixCallsPre = rawTxs.slice(0, k).map((t) => blockTxObjectToEthSimulateCall(t, baseFeeHex));
    const txKCall = blockTxObjectToEthSimulateCall(rawTxs[k]!, baseFeeHex);
    const prefixCallsPost = [...prefixCallsPre, txKCall];

    const probedPools = new Set<string>(sampled.map((e) => e.poolAddress.toLowerCase()));
    const donorProbeBlockOverrides = buildLockedRule43BlockOverrides({
      blockNumber,
      blockTimestamp: blockTs,
      baseFeePerGasHex: baseFeeHex,
      blockGasLimitHex: typeof blk.gasLimit === "string" ? blk.gasLimit : undefined,
      feeRecipient: typeof blk.miner === "string" ? blk.miner : undefined,
      prefixCalls: [],
      batchCallCount: 1,
    });
    const mergedFundingOverrides: Record<string, Record<string, unknown>> = {};
    const donorCalls: Array<{ readonly from: string; readonly to: string; readonly data: string }> = [];
    const donorAddresses = new Set<string>();
    const failedTokens = new Set<string>();
    const fundingClient = new NodeInputFunding(
      input.rpcSend,
      { blockHash: parentBlockHash, requireCanonical: true },
      input.fundingCache,
    );
    await Promise.all(
      [...maxTokenInAmounts.entries()].map(async ([token, maxAmt]) => {
        try {
          const res = await runLimited(() =>
            fundingClient.prepare([{ token, to: executorLower, amount: (maxAmt * 2n).toString() }]),
          );
          mergeStateOverrideRecords(mergedFundingOverrides, res.overrides);
        } catch (err) {
          if (input.isRateLimitError(err)) throw err;
          const donorCall = await resolveScaledDonorTransferCall({
            token,
            targetAmount: maxAmt,
            parentBlockHash,
            parentBlockNumber: blockNumber - 1,
            blockOverrides: donorProbeBlockOverrides,
            baseFeeHex,
            witnessTxFrom: tx.from,
            excludedPools: probedPools,
          });
          if (donorCall) {
            donorCalls.push(donorCall);
            donorAddresses.add(donorCall.from);
          } else {
            failedTokens.add(token);
          }
        }
      }),
    );

    const runnableItems: Rule43BatchProbeItem[] = [];
    for (const edge of sampled) {
      const entry = compiledByEdgeId.get(edge.candidateInstanceKey);
      if (!entry) continue;
      if (entry.tokenInLower !== ZeroAddress && failedTokens.has(entry.tokenInLower)) continue;
      runnableItems.push(entry.item);
    }
    if (runnableItems.length === 0) return { pre: [], post: [] };

    const itemChunks: Rule43BatchProbeItem[][] = [];
    for (let i = 0; i < runnableItems.length; i += RULE43_ITEMS_PER_BATCH_CALL) {
      itemChunks.push(runnableItems.slice(i, i + RULE43_ITEMS_PER_BATCH_CALL));
    }
    const batchCalls = itemChunks.map((chunk) => ({
      from: ownerLower,
      to: ownerLower,
      data: encodeRule43BatchCalldata(chunk, STARTUP_BATCH_ITEM_GAS_CAP),
      value: "0x0",
      gas: "0x1000000",
      gasPrice: baseFeeHex,
    }));
    const lockedBlockOverrides = buildLockedRule43BlockOverrides({
      blockNumber,
      blockTimestamp: blockTs,
      baseFeePerGasHex: baseFeeHex,
      blockGasLimitHex: typeof blk.gasLimit === "string" ? blk.gasLimit : undefined,
      feeRecipient: typeof blk.miner === "string" ? blk.miner : undefined,
      prefixCalls: [...prefixCallsPost, ...donorCalls],
      batchCallCount: batchCalls.length,
    });
    const ownerBalance = maxNativeFund * 2n + 10_000n * 10n ** 18n;
    const stateOverrides: Record<string, Record<string, unknown>> = {
      ...mergedFundingOverrides,
      [ownerLower]: { balance: toBeHex(ownerBalance), code: ownerProbeCode },
      [executorLower]: { ...(mergedFundingOverrides[executorLower] ?? {}), balance: "0x0", code: botCode.code },
      [recorderAddress]: { code: batchRecorderCode },
    };
    for (const donor of donorAddresses) {
      if (donor !== ownerLower && donor !== executorLower) {
        stateOverrides[donor] = {
          ...(stateOverrides[donor] ?? {}),
          balance: toBeHex(10n ** 18n),
        };
      }
    }
    const runSim = async (calls: readonly Record<string, unknown>[], blockOverridesOverride?: Record<string, string>) =>
      runLimited(
        () =>
          input.rpcSend("eth_simulateV1", [
            {
              blockStateCalls: [{ blockOverrides: blockOverridesOverride ?? lockedBlockOverrides, stateOverrides, calls }],
              validation: false,
            },
            { blockHash: parentBlockHash, requireCanonical: true },
          ]) as Promise<Array<{ readonly calls?: readonly { readonly status?: string; readonly returnData?: string }[] }>>,
      );
    const txKCallSup = prefixCallsPost[prefixCallsPre.length]!;
    const txKFromSup = typeof txKCallSup?.from === "string" ? txKCallSup.from.toLowerCase() : "";
    const txKToSup = typeof txKCallSup?.to === "string" ? txKCallSup.to.toLowerCase() : "";
    const canFuseSup =
      donorCalls.length === 0 &&
      txKCallSup !== undefined &&
      txKFromSup !== ownerLower &&
      txKFromSup !== executorLower &&
      txKFromSup !== recorderAddress &&
      txKToSup !== ownerLower &&
      txKToSup !== executorLower &&
      txKToSup !== recorderAddress;

    let preSimCalls: readonly { readonly status?: string; readonly returnData?: string }[] = [];
    let postSimCalls: readonly { readonly status?: string; readonly returnData?: string }[] = [];
    let preBatchOffset = prefixCallsPre.length + donorCalls.length;
    let postBatchOffset = prefixCallsPost.length + donorCalls.length;
    let usedFusedSup = false;

    if (canFuseSup) {
      const fusedOverrides = buildLockedRule43BlockOverrides({
        blockNumber,
        blockTimestamp: blockTs,
        baseFeePerGasHex: baseFeeHex,
        blockGasLimitHex: typeof blk.gasLimit === "string" ? blk.gasLimit : undefined,
        feeRecipient: typeof blk.miner === "string" ? blk.miner : undefined,
        prefixCalls: prefixCallsPost,
        batchCallCount: batchCalls.length * 2,
      });
      try {
        const fusedSim = await runSim([...prefixCallsPre, ...batchCalls, txKCallSup, ...batchCalls], fusedOverrides);
        const allCalls = fusedSim?.[0]?.calls ?? [];
        const txKPos = prefixCallsPre.length + batchCalls.length;
        if (allCalls.length === prefixCallsPre.length + batchCalls.length + 1 + batchCalls.length) {
          if (allCalls[txKPos]?.status !== "0x1") return null;
          preSimCalls = allCalls;
          postSimCalls = allCalls;
          preBatchOffset = prefixCallsPre.length;
          postBatchOffset = txKPos + 1;
          usedFusedSup = true;
        }
      } catch (err) {
        if (input.isRateLimitError(err)) throw err;
        usedFusedSup = false;
      }
    }

    if (!usedFusedSup) {
      let preSim: Array<{ readonly calls?: readonly { readonly status?: string; readonly returnData?: string }[] }>;
      let postSim: Array<{ readonly calls?: readonly { readonly status?: string; readonly returnData?: string }[] }>;
      try {
        [preSim, postSim] = await Promise.all([
          runSim([...prefixCallsPre, ...donorCalls, ...batchCalls]),
          runSim([...prefixCallsPost, ...donorCalls, ...batchCalls]),
        ]);
      } catch (err) {
        if (input.isRateLimitError(err)) throw err;
        return null;
      }
      preSimCalls = preSim?.[0]?.calls ?? [];
      postSimCalls = postSim?.[0]?.calls ?? [];
      preBatchOffset = prefixCallsPre.length + donorCalls.length;
      postBatchOffset = prefixCallsPost.length + donorCalls.length;
      if (postSimCalls[prefixCallsPre.length]?.status !== "0x1") return null;
    }
    const preList: Rule43ProbeOutcome[] = [];
    const postList: Rule43ProbeOutcome[] = [];
    const exactOverrideByEdgeId = new Map<string, readonly [Rule43ProbeOutcome, Rule43ProbeOutcome]>();
    if (exactCreditQuoteByEdgeId.size > 0) {
      await Promise.all(
        [...exactCreditQuoteByEdgeId.entries()].map(async ([edgeId, quoteAtPrefix]) => {
          const commonArgs = {
            lockedBlockOverrides,
            parentBlockHash,
            fundingCache: input.fundingCache,
            rpcSend: (m: string, p: readonly unknown[]) => runLimited(() => input.rpcSend(m, [...p])),
            resolveDonorTransfer: (tok: string, amt: bigint) =>
              resolveScaledDonorTransferCall({
                token: tok,
                targetAmount: amt,
                parentBlockHash,
                parentBlockNumber: blockNumber - 1,
                blockOverrides: donorProbeBlockOverrides,
                baseFeeHex,
                witnessTxFrom: tx.from,
                excludedPools: probedPools,
              }),
          };
          const [preExact, postExact] = await Promise.all([
            quoteAtPrefix({ ...commonArgs, prefixCalls: prefixCallsPre }),
            quoteAtPrefix({ ...commonArgs, prefixCalls: prefixCallsPost }),
          ]);
          if (preExact.kind !== "unprobeable" || postExact.kind !== "unprobeable") {
            exactOverrideByEdgeId.set(edgeId, [preExact, postExact]);
          }
        }),
      );
    }
    let itemIdx = 0;
    for (let cIdx = 0; cIdx < itemChunks.length; cIdx++) {
      const chunk = itemChunks[cIdx]!;
      const preCall = preSimCalls[preBatchOffset + cIdx];
      const postCall = postSimCalls[postBatchOffset + cIdx];
      const preDecoded =
        preCall?.status === "0x1" && typeof preCall.returnData === "string"
          ? decodeRule43BatchReturnData(preCall.returnData, chunk.length, STARTUP_BATCH_ITEM_GAS_CAP)
          : chunk.map(() => ({ kind: "unprobeable" as const }));
      const postDecoded =
        postCall?.status === "0x1" && typeof postCall.returnData === "string"
          ? decodeRule43BatchReturnData(postCall.returnData, chunk.length, STARTUP_BATCH_ITEM_GAS_CAP)
          : chunk.map(() => ({ kind: "unprobeable" as const }));
      for (let i = 0; i < chunk.length; i++) {
        const edgeId = runnableItems[itemIdx++]!.edgeId;
        const ov = exactOverrideByEdgeId.get(edgeId);
        preList.push(ov ? ov[0] : preDecoded[i]!);
        postList.push(ov ? ov[1] : postDecoded[i]!);
      }
    }
    return { pre: preList, post: postList };
  };

  return { resolveCandidateTxs, probeTx, probeSuppressed };
}
