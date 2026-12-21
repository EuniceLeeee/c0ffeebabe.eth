import { buildPrefixReplayBlockOverrides } from "../simulator/prefix-replay.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { postJsonRpc } from "../../shared/state/state-backend.js";
import type { BlockTouchedObservation } from "../blockscan-touched-state.js";
import type { ClaimBindingEntry, ClaimTouchBindingRow } from "../sql-claim-tables.js";
import type { ClaimFamilyPlugin } from "../venues/adapter-family-plugin.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { CanonicalValue } from "../venues/canonical-value.js";
import {
  classifyRule43SliceOutcome,
  classifyRule43UnscoredPairs,
  formatRule43SkipCounts,
  primaryRule43SkipReason,
  type ExternalContractLogFact,
  type Rule43OutcomeStatus,
  type Rule43SkipCategory,
  type Rule43SkipCounts,
} from "../parquet-edge-touch-bindings.js";
import { resolveSharedRule43CandidateTxs } from "../witness-replay/rule43-candidate-sampler.js";
import { computeAcceptanceCapabilityFingerprints } from "../protocol-acceptance-guard-core.mjs";
import {
  computeSharedTouchedEngineFingerprint,
  familyTouchedScopeForSelector,
  productionPoolLogScopes,
} from "../venues/production-pool-log-scopes.js";
import { loadOrFetchWitnessTxAndReceipt } from "../witness-replay/witness-replay-runner.js";
import type { WitnessSourceStore } from "../witness-replay/witness-source-store.js";
import {
  buildClaimRefreshIndicesFromTables,
  CLAIM_RULE43_MAX_SAMPLED_TARGETS,
  CLAIM_RULE43_MAX_WITNESS_TXS_PER_CONTRACT,
  CLAIM_RULE43_MIN_CHANGE_RATIO,
  evaluateClaimRefreshObservations,
  sampleIndirectClaimInstancesForRule43,
  scoreClaimRule43CausalOutcomes,
  type ClaimRule43CausalTarget,
  type ClaimRule43ContractOutcome,
  type ClaimRule43ProbeOutcome,
} from "./claim-touch-bindings.js";

const CLAIM_READ_SENDER = "0x0000000000000000000000000000000000000001";
const CLAIM_READ_GAS = "0x493e0";

export const CLAIM_RULE43_CACHE_FORMAT = "claim-rule4-causal-replay-cache/v2" as const;
export const CLAIM_RULE43_CACHE_SCHEMA_VERSION = 2 as const;

export interface CachedClaimRule43Proof {
  readonly schemaVersion: typeof CLAIM_RULE43_CACHE_SCHEMA_VERSION;
  readonly contractAddress: string;
  readonly selector: string;
  /** Covers `shared-touched.json` + generic log-scope & Rule 4.3 engine sources. */
  readonly sharedTouchedFingerprint: string;
  /** Covers the shared production compiler closure (K02). */
  readonly compilerFingerprint?: string;
  /** Any semantic file change under `selector-<hex>-family/` invalidates the cache entry. */
  readonly familySemanticDigest: string;
  /** Any change to bound Claim targets/instances/activity on `(contract, selector)` invalidates the cache entry. */
  readonly bindingFingerprint: string;
  readonly status: "PASS";
  readonly passed: true;
  readonly bestTxHash: string | null;
  readonly changedTargets: number;
  readonly evaluatedTargets: number;
  readonly sampledTxCount: number;
  readonly verifiedAtMs: number;
}

export interface ClaimRule43CacheFile {
  readonly format: typeof CLAIM_RULE43_CACHE_FORMAT;
  readonly entries: Record<string, CachedClaimRule43Proof>;
}

export interface ClaimRule43TxProbeResult {
  readonly validTx: boolean;
  readonly txHash: string;
  readonly reason?: string;
  readonly skipCategory?: Rule43SkipCategory;
  readonly pre: readonly ClaimRule43ProbeOutcome[];
  readonly post: readonly ClaimRule43ProbeOutcome[];
}

export type ClaimRule43CandidateTxResolverFn = (input: {
  readonly target: ClaimRule43CausalTarget;
}) => Promise<readonly string[]>;

export type ClaimRule43TxProbeFn = (input: {
  readonly target: ClaimRule43CausalTarget;
  readonly txHash: string;
}) => Promise<ClaimRule43TxProbeResult>;

export function claimRule43CacheKey(contractAddress: string, selector: string): string {
  return `${contractAddress.toLowerCase()}:${selector.toLowerCase()}`;
}

export function readClaimRule43CausalCache(filePath: string): Record<string, CachedClaimRule43Proof> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<ClaimRule43CacheFile>;
    if (parsed?.format === CLAIM_RULE43_CACHE_FORMAT && parsed.entries && typeof parsed.entries === "object") {
      return { ...parsed.entries };
    }
  } catch {
    // Ignore corrupt/partial cache file; fresh entries will overwrite cleanly.
  }
  return {};
}

export function writeClaimRule43CausalCacheAtomic(
  filePath: string,
  entries: Readonly<Record<string, CachedClaimRule43Proof>>,
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const payload: ClaimRule43CacheFile = {
    format: CLAIM_RULE43_CACHE_FORMAT,
    entries: { ...entries },
  };
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

function claimBlockTxToSimCall(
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
 * Orchestrates Claim Rule 4.3 causal precision replay with permanent disk caching
 * (strictly symmetric to Swap/Protocol/Credit Rule 4.3):
 *   - Permanent cache invalidated ONLY when `familySemanticDigest` or `bindingFingerprint` changes;
 *   - Dual-sample tolerance (up to 2 low-`txIndex` transactions, taking the best changeRatio);
 *   - Fails ONLY when `< 25%` of evaluated indirect claim targets change surplus/read state.
 */
export async function runClaimRule43CausalPrecisionGate(input: {
  readonly targets: readonly ClaimRule43CausalTarget[];
  readonly familySemanticDigest: string;
  readonly sharedTouchedFingerprint?: string;
  readonly compilerFingerprint?: string;
  readonly cacheFilePath?: string;
  readonly resolveCandidateTxs: ClaimRule43CandidateTxResolverFn;
  readonly probeTx: ClaimRule43TxProbeFn;
  readonly minChangeRatio?: number;
  readonly maxWitnessTxsPerContract?: number;
  readonly log?: (line: string) => void;
}): Promise<readonly ClaimRule43ContractOutcome[]> {
  const minChangeRatio = input.minChangeRatio ?? CLAIM_RULE43_MIN_CHANGE_RATIO;
  const maxValidTxs = input.maxWitnessTxsPerContract ?? CLAIM_RULE43_MAX_WITNESS_TXS_PER_CONTRACT;
  const sharedTouchedFingerprint = input.sharedTouchedFingerprint ?? computeSharedTouchedEngineFingerprint();
  const compilerFingerprint =
    input.compilerFingerprint ?? computeAcceptanceCapabilityFingerprints().capabilities.compiler ?? "";
  const cache: Record<string, CachedClaimRule43Proof> = input.cacheFilePath
    ? readClaimRule43CausalCache(input.cacheFilePath)
    : {};
  let cacheDirty = false;
  const outcomes: ClaimRule43ContractOutcome[] = [];

  for (const target of input.targets) {
    const cKey = claimRule43CacheKey(target.contractAddress, target.selector);
    const cached = cache[cKey];
    if (
      cached &&
      cached.schemaVersion === CLAIM_RULE43_CACHE_SCHEMA_VERSION &&
      cached.status === "PASS" &&
      cached.passed === true &&
      sharedTouchedFingerprint.length > 0 &&
      cached.sharedTouchedFingerprint === sharedTouchedFingerprint &&
      compilerFingerprint.length > 0 &&
      cached.compilerFingerprint === compilerFingerprint &&
      input.familySemanticDigest.length > 0 &&
      cached.familySemanticDigest === input.familySemanticDigest &&
      cached.bindingFingerprint === target.bindingFingerprint
    ) {
      outcomes.push({
        contractAddress: target.contractAddress,
        selector: target.selector,
        totalTargets: target.totalTargets,
        evaluatedTargets: cached.evaluatedTargets,
        changedTargets: cached.changedTargets,
        changeRatio: cached.evaluatedTargets > 0 ? cached.changedTargets / cached.evaluatedTargets : null,
        sampledTxCount: cached.sampledTxCount,
        bestTxHash: cached.bestTxHash,
        status: "PASS",
        passed: true,
        cached: true,
      });
      continue;
    }

    const txCandidates = await input.resolveCandidateTxs({ target });
    if (txCandidates.length === 0) {
      const skipCounts: Rule43SkipCounts = Object.freeze({ no_candidates: 1 });
      outcomes.push({
        contractAddress: target.contractAddress,
        selector: target.selector,
        totalTargets: target.totalTargets,
        evaluatedTargets: 0,
        changedTargets: 0,
        changeRatio: null,
        sampledTxCount: 0,
        bestTxHash: null,
        status: "INCONCLUSIVE",
        passed: false,
        candidateTxCount: 0,
        skipCounts,
        primarySkipReason: "no_candidates",
      });
      if (input.log) {
        input.log(
          `[accept/claim-gate4.3] ${target.selector} contract=${target.contractAddress} targets=${target.totalTargets} changed=0/0 (n/a) txs=0 status=INCONCLUSIVE diag=no_candidates:1 tx=n/a`,
        );
      }
      continue;
    }

    let bestEvaluated = 0;
    let bestChanged = 0;
    let bestRatio: number | null = null;
    let bestTxHash: string | null = null;
    let bestStatus: Rule43OutcomeStatus = "INCONCLUSIVE";
    let validTxCount = 0;
    const skipCounts: Partial<Record<Rule43SkipCategory, number>> = {};
    const incSkip = (cat: Rule43SkipCategory) => {
      skipCounts[cat] = (skipCounts[cat] ?? 0) + 1;
    };

    for (const txHash of txCandidates) {
      if (bestStatus === "PASS" || validTxCount >= maxValidTxs) break;
      const probeRes = await input.probeTx({ target, txHash });
      if (!probeRes.validTx) {
        incSkip(probeRes.skipCategory ?? "sim_failed");
        continue;
      }
      const score = scoreClaimRule43CausalOutcomes(probeRes.pre, probeRes.post, minChangeRatio);
      if (score.evaluated === 0 || score.changeRatio === null || score.passed === null) {
        incSkip(classifyRule43UnscoredPairs(probeRes.pre, probeRes.post));
        continue;
      }
      validTxCount += 1;
      const classified = classifyRule43SliceOutcome({
        evaluated: score.evaluated,
        changed: score.changed,
        sampledTxCount: validTxCount,
        minChangeRatio,
      });
      if (
        bestRatio === null ||
        score.changeRatio > bestRatio ||
        (score.changeRatio === bestRatio && score.evaluated > bestEvaluated)
      ) {
        bestEvaluated = score.evaluated;
        bestChanged = score.changed;
        bestRatio = score.changeRatio;
        bestTxHash = probeRes.txHash;
        bestStatus = classified.status;
      }
    }

    const finalClassification = classifyRule43SliceOutcome({
      evaluated: bestEvaluated,
      changed: bestChanged,
      sampledTxCount: validTxCount,
      minChangeRatio,
    });
    if (finalClassification.status === "INCONCLUSIVE" && validTxCount >= maxValidTxs) {
      incSkip("quota_exhausted");
    }
    const frozenSkips: Rule43SkipCounts | undefined =
      Object.keys(skipCounts).length > 0 ? Object.freeze({ ...skipCounts }) : undefined;
    const primarySkip = primaryRule43SkipReason(frozenSkips);
    if (finalClassification.status === "FAIL") {
      if (cache[cKey]) {
        delete cache[cKey];
        cacheDirty = true;
      }
      const pct = ((finalClassification.changeRatio ?? 0) * 100).toFixed(1);
      const failureReason = `Rule 4.3 FAIL (CAUSAL_TOUCH_NO_OP_FANOUT): unscoped shared contract ${target.contractAddress} woke ${target.totalTargets} claim targets in ${target.selector}, but only ${bestChanged}/${bestEvaluated} (${pct}%) sampled indirect targets changed surplus/read state across ${validTxCount} tx(s) (tx=${bestTxHash?.slice(0, 14) ?? "n/a"}...)`;
      outcomes.push({
        contractAddress: target.contractAddress,
        selector: target.selector,
        totalTargets: target.totalTargets,
        evaluatedTargets: bestEvaluated,
        changedTargets: bestChanged,
        changeRatio: finalClassification.changeRatio,
        sampledTxCount: validTxCount,
        bestTxHash,
        status: "FAIL",
        passed: false,
        failureReason,
        candidateTxCount: txCandidates.length,
        ...(frozenSkips ? { skipCounts: frozenSkips } : {}),
        ...(primarySkip ? { primarySkipReason: primarySkip } : {}),
      });
    } else if (finalClassification.status === "PASS") {
      if (
        bestEvaluated > 0 &&
        input.familySemanticDigest.length > 0 &&
        sharedTouchedFingerprint.length > 0 &&
        compilerFingerprint.length > 0
      ) {
        cache[cKey] = {
          schemaVersion: CLAIM_RULE43_CACHE_SCHEMA_VERSION,
          contractAddress: target.contractAddress,
          selector: target.selector,
          sharedTouchedFingerprint,
          compilerFingerprint,
          familySemanticDigest: input.familySemanticDigest,
          bindingFingerprint: target.bindingFingerprint,
          status: "PASS",
          passed: true,
          bestTxHash,
          changedTargets: bestChanged,
          evaluatedTargets: bestEvaluated,
          sampledTxCount: validTxCount,
          verifiedAtMs: Date.now(),
        };
        cacheDirty = true;
      }
      outcomes.push({
        contractAddress: target.contractAddress,
        selector: target.selector,
        totalTargets: target.totalTargets,
        evaluatedTargets: bestEvaluated,
        changedTargets: bestChanged,
        changeRatio: finalClassification.changeRatio,
        sampledTxCount: validTxCount,
        bestTxHash,
        status: "PASS",
        passed: true,
        candidateTxCount: txCandidates.length,
        ...(frozenSkips ? { skipCounts: frozenSkips } : {}),
      });
    } else {
      if (cache[cKey]) {
        delete cache[cKey];
        cacheDirty = true;
      }
      outcomes.push({
        contractAddress: target.contractAddress,
        selector: target.selector,
        totalTargets: target.totalTargets,
        evaluatedTargets: bestEvaluated,
        changedTargets: bestChanged,
        changeRatio: finalClassification.changeRatio,
        sampledTxCount: validTxCount,
        bestTxHash,
        status: "INCONCLUSIVE",
        passed: false,
        candidateTxCount: txCandidates.length,
        ...(frozenSkips ? { skipCounts: frozenSkips } : {}),
        ...(primarySkip ? { primarySkipReason: primarySkip } : {}),
      });
    }

    if (input.log) {
      const last = outcomes[outcomes.length - 1]!;
      const pctStr = last.changeRatio === null ? "n/a" : `${(last.changeRatio * 100).toFixed(1)}%`;
      const diagStr = formatRule43SkipCounts(last.skipCounts);
      const diagPart = diagStr.length > 0 && last.status !== "PASS" ? ` diag=${diagStr}` : "";
      input.log(
        `[accept/claim-gate4.3] ${last.selector} contract=${last.contractAddress} targets=${last.totalTargets} changed=${last.changedTargets}/${last.evaluatedTargets} (${pctStr}) txs=${last.sampledTxCount} status=${last.status}${diagPart} tx=${last.bestTxHash?.slice(0, 14) ?? "n/a"}`,
      );
    }
  }

  if (cacheDirty && input.cacheFilePath) {
    writeClaimRule43CausalCacheAtomic(input.cacheFilePath, cache);
  }
  return Object.freeze(outcomes);
}

/**
 * Production JSON-RPC Claim Rule 4.3 executor:
 *   - Uses read-only Claim plugin `surplusRead` calls (zero funding, zero BotVM bytecode needed);
 *   - Locks IDENTICAL `blockOverrides` (`number = B`, `time = blockB.timestamp`, `baseFeePerGas`)
 *     across `Pre-tx_k` (`tx_0..tx_{k-1}`) and `Post-tx_k` (`tx_0..tx_k`) pinned to `parentBlockHash (B-1)`.
 */
export function createJsonRpcClaimRule43Probers(input: {
  readonly rpcUrl: string;
  readonly anchorBlock: number;
  readonly windowFromBlock?: number;
  readonly claimPlugin: ClaimFamilyPlugin;
  readonly bindings: Readonly<Record<string, ClaimBindingEntry>>;
  /** Live Claim touch-binding rows so Claim Rule 4.3 reuses Live's exact `buildClaimRefreshIndicesFromTables`. */
  readonly touchRows?: readonly ClaimTouchBindingRow[];
  /** Shared Parquet external-contract log facts (same source used by Swap/Protocol/Credit Rule 4.3). */
  readonly externalContractFacts?: ReadonlyMap<string, ExternalContractLogFact>;
  readonly sourceStore?: WitnessSourceStore;
  readonly txIndexCache?: Map<string, number>;
  readonly lookupTxIndices?: (txHashes: readonly string[]) => Promise<ReadonlyMap<string, number>>;
}): {
  readonly resolveCandidateTxs: ClaimRule43CandidateTxResolverFn;
  readonly probeTx: ClaimRule43TxProbeFn;
} {
  const txIndexCache = input.txIndexCache ?? new Map<string, number>();
  const blockCache = new Map<number, Promise<any>>();
  const touchByKey = new Map<string, ClaimTouchBindingRow>(
    (input.touchRows ?? []).map((r) => [r.claimInstanceKey, r]),
  );

  const rpcSend = async (method: string, params: readonly unknown[]): Promise<any> => {
    const res = await postJsonRpc(
      input.rpcUrl,
      { jsonrpc: "2.0", id: 1, method, params },
      AbortSignal.timeout(45_000),
    );
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`${method} HTTP ${res.statusCode}`);
    }
    const body = (res.body ?? {}) as { readonly error?: { readonly message?: string }; readonly result?: unknown };
    if (body.error) {
      throw new Error(`${method} RPC error: ${body.error.message ?? JSON.stringify(body.error)}`);
    }
    return body.result;
  };

  const getFullBlockCached = (blockNumber: number): Promise<any> => {
    let p = blockCache.get(blockNumber);
    if (!p) {
      p = rpcSend("eth_getBlockByNumber", [`0x${blockNumber.toString(16)}`, true]);
      blockCache.set(blockNumber, p);
      p.catch(() => blockCache.delete(blockNumber));
    }
    return p;
  };

  // Reuse Live's exact Claim Touch module (`buildClaimRefreshIndicesFromTables` +
  // `evaluateClaimRefreshObservations` + per-family `familyTouchedScopeForSelector`).
  const liveClaimIndicesCache = new Map<
    string,
    {
      readonly indices: ReturnType<typeof buildClaimRefreshIndicesFromTables>;
      readonly scopes: ReturnType<typeof productionPoolLogScopes>;
    }
  >();
  const getLiveClaimDepEvaluator = (target: ClaimRule43CausalTarget) => {
    const cacheKey = `${target.selector.toLowerCase()}:${target.contractAddress.toLowerCase()}`;
    const hit = liveClaimIndicesCache.get(cacheKey);
    if (hit) return hit;
    const cLower = target.contractAddress.toLowerCase();
    const effectiveTouchByKey = new Map<string, ClaimTouchBindingRow>();
    for (const inst of target.boundInstances) {
      const existing = touchByKey.get(inst.claimInstanceKey);
      if (existing) {
        effectiveTouchByKey.set(inst.claimInstanceKey, existing);
      } else {
        const b = input.bindings[inst.claimInstanceKey];
        if (!b) continue;
        effectiveTouchByKey.set(inst.claimInstanceKey, {
          claimInstanceKey: inst.claimInstanceKey,
          selector: inst.selector.toLowerCase(),
          target: inst.target.toLowerCase(),
          tokenOut: inst.tokenOut.toLowerCase(),
          actionGroupKey: b.actionGroupKey,
          touches: [{ poolAddress: cLower }],
          resourceKeys: [b.actionGroupKey, inst.target.toLowerCase(), cLower],
          quarantined: false,
        });
      }
    }
    const indices = buildClaimRefreshIndicesFromTables({
      instances: target.boundInstances,
      bindings: input.bindings,
      touchBindingsByKey: effectiveTouchByKey,
      onlyDependencyAddress: cLower,
    });
    const scopes = familyTouchedScopeForSelector(target.selector)?.poolLogScopes ?? productionPoolLogScopes();
    const entry = { indices, scopes };
    liveClaimIndicesCache.set(cacheKey, entry);
    return entry;
  };

  const resolveCandidateTxs: ClaimRule43CandidateTxResolverFn = async ({ target }) => {
    const { indices, scopes } = getLiveClaimDepEvaluator(target);
    return resolveSharedRule43CandidateTxs({
      contractAddress: target.contractAddress,
      seedTxHashes: target.candidateTxHashes,
      wakingSeedTxHashes: target.wakingCandidateTxHashes,
      externalContractFact: input.externalContractFacts?.get(target.contractAddress.toLowerCase()),
      anchorBlock: input.anchorBlock,
      windowFromBlock: input.windowFromBlock,
      rpcSend,
      sourceStore: input.sourceStore,
      txIndexCache,
      lookupTxIndices: input.lookupTxIndices,
      isRateLimitError: (err) => /429|rate.?limit/i.test(String(err)),
      wouldWakeObservation: (obs) => evaluateClaimRefreshObservations(indices, [obs], scopes).size > 0,
      poolSize: 24,
      maxCandidates: 8,
    });
  };

  const probeTx: ClaimRule43TxProbeFn = async ({ target, txHash }) => {
    const emptyRes = (reason: string, skipCategory: Rule43SkipCategory): ClaimRule43TxProbeResult => ({
      validTx: false,
      txHash,
      reason,
      skipCategory,
      pre: [],
      post: [],
    });

    const loaded = await loadOrFetchWitnessTxAndReceipt({
      txHash,
      sourceStore: input.sourceStore,
      fetchTx: (h) => rpcSend("eth_getTransactionByHash", [h]),
      fetchReceipt: (h) => rpcSend("eth_getTransactionReceipt", [h]),
    });
    if (!loaded.ok) return emptyRes(loaded.reason, "fetch_failed");
    const { tx, receipt } = loaded;
    const cLower = target.contractAddress.toLowerCase();
    const txHashLower = txHash.toLowerCase();
    const contractLogs = receipt.logs.filter((l) => l.address.toLowerCase() === cLower);
    const contractIsTxTo = tx.to?.toLowerCase() === cLower;
    if (!contractIsTxTo && contractLogs.length === 0) {
      return emptyRes("contract not touched in tx_k receipt", "not_touched");
    }

    // Evaluate `tx_k` through Live's exact Claim Touch module (`buildClaimRefreshIndicesFromTables`
    // + `evaluateClaimRefreshObservations` + per-family `touched.json` scopes).
    const { indices, scopes } = getLiveClaimDepEvaluator(target);
    const observations: BlockTouchedObservation[] = [];
    if (contractIsTxTo) {
      observations.push({
        kind: "call",
        target: cLower,
        data: typeof tx.data === "string" ? tx.data : "0x",
        transactionHash: txHashLower,
      });
    }
    for (const l of contractLogs) {
      observations.push({
        kind: "log",
        address: cLower,
        topics: l.topics.map((t) => t.toLowerCase()),
        data: l.data,
        transactionHash: txHashLower,
      });
    }
    const wokenGroups = evaluateClaimRefreshObservations(indices, observations, scopes);
    if (wokenGroups.size === 0) {
      return emptyRes("tx_k did not wake claim targets under live Claim Touch module", "suppressed");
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

    const directLogAddrs = new Set<string>();
    for (const l of receipt.logs) {
      const a = l.address.toLowerCase();
      if (a !== cLower) directLogAddrs.add(a);
    }

    const wokenInstances = target.boundInstances.filter((inst) => {
      const b = input.bindings[inst.claimInstanceKey];
      return Boolean(b && wokenGroups.has(b.actionGroupKey));
    });
    const sampled = sampleIndirectClaimInstancesForRule43(
      wokenInstances,
      directLogAddrs,
      cLower,
      CLAIM_RULE43_MAX_SAMPLED_TARGETS,
    );
    if (sampled.length === 0) {
      return emptyRes("no indirect claim targets left after excluding tx_k hits", "no_indirect_pools");
    }

    const preSource: CanonicalSource = {
      number: blockNumber - 1,
      hash: parentBlockHash,
      generation: 1,
    };
    const readCalls: Array<{ readonly from: string; readonly to: string; readonly data: string; readonly gas: string; readonly gasPrice: string }> = [];
    const rangeByInstance: Array<{ readonly start: number; readonly count: number }> = [];

    for (const inst of sampled) {
      const binding = input.bindings[inst.claimInstanceKey];
      if (!binding) {
        rangeByInstance.push({ start: readCalls.length, count: 0 });
        continue;
      }
      try {
        const reqs = input.claimPlugin.claim.pricing.buildRequests({
          target: inst.target.toLowerCase(),
          tokenOut: inst.tokenOut.toLowerCase(),
          sideKey: binding.sideKey,
          metadata: binding.metadata as CanonicalValue,
          source: preSource,
        });
        const ethCalls = reqs.filter((r) => r.kind === "eth-call");
        const start = readCalls.length;
        for (const r of ethCalls) {
          readCalls.push({
            from: CLAIM_READ_SENDER,
            to: r.to.toLowerCase(),
            data: r.data,
            gas: CLAIM_READ_GAS,
            gasPrice: "0x0",
          });
        }
        rangeByInstance.push({ start, count: ethCalls.length });
      } catch {
        rangeByInstance.push({ start: readCalls.length, count: 0 });
      }
    }
    if (readCalls.length === 0) {
      return emptyRes("0 surplusRead calls built for sampled claim targets", "compile_failed");
    }

    const prefixPre = rawTxs.slice(0, k).map((t) => claimBlockTxToSimCall(t, baseFeeHex));
    const txKCall = claimBlockTxToSimCall(rawTxs[k]!, baseFeeHex);
    const prefixPost = [...prefixPre, txKCall];

    const lockedBlockOverrides = buildPrefixReplayBlockOverrides({
      blockNumber,
      blockTimestamp: blockTs,
      baseFeePerGasHex: baseFeeHex,
      blockGasLimitHex: typeof blk.gasLimit === "string" ? blk.gasLimit : undefined,
      feeRecipient: typeof blk.miner === "string" ? blk.miner : undefined,
      prefixCalls: prefixPost,
      extraCallGas: BigInt(readCalls.length * 2) * 300_000n,
    });

    const runSim = (calls: readonly Record<string, unknown>[]) =>
      rpcSend("eth_simulateV1", [
        {
          blockStateCalls: [{ blockOverrides: lockedBlockOverrides, calls }],
          validation: false,
        },
        { blockHash: parentBlockHash, requireCanonical: true },
      ]) as Promise<Array<{ readonly calls?: readonly { readonly status?: string; readonly returnData?: string }[] }>>;

    // All Claim surplus reads are pure view calls from CLAIM_READ_SENDER (gasPrice 0), so
    // fusing `[...prefixPre, ...readCalls, txKCall, ...readCalls]` into 1 eth_simulateV1 cuts
    // CU and prefix replay compute by 50% with bit-for-bit identical Pre & Post state!
    const txKFrom = typeof txKCall.from === "string" ? txKCall.from.toLowerCase() : "";
    const txKTo = typeof txKCall.to === "string" ? txKCall.to.toLowerCase() : "";
    const canFusePrePost = txKFrom !== CLAIM_READ_SENDER && txKTo !== CLAIM_READ_SENDER;

    let preCalls: readonly { readonly status?: string; readonly returnData?: string }[] = [];
    let postCalls: readonly { readonly status?: string; readonly returnData?: string }[] = [];
    let preOffset = prefixPre.length;
    let postOffset = prefixPost.length;
    let usedFused = false;

    if (canFusePrePost) {
      try {
        const fusedSim = await runSim([...prefixPre, ...readCalls, txKCall, ...readCalls]);
        const allCalls = fusedSim?.[0]?.calls ?? [];
        const txKPos = prefixPre.length + readCalls.length;
        if (allCalls.length === prefixPre.length + readCalls.length + 1 + readCalls.length) {
          if (allCalls[txKPos]?.status !== "0x1") {
            return emptyRes("tx_k reverted during eth_simulateV1 prefix replay", "sim_failed");
          }
          preCalls = allCalls;
          postCalls = allCalls;
          preOffset = prefixPre.length;
          postOffset = txKPos + 1;
          usedFused = true;
        }
      } catch (err) {
        if (/429|rate.?limit/i.test(String(err))) throw err;
        usedFused = false;
      }
    }

    if (!usedFused) {
      let preSim: Array<{ readonly calls?: readonly { readonly status?: string; readonly returnData?: string }[] }>;
      let postSim: Array<{ readonly calls?: readonly { readonly status?: string; readonly returnData?: string }[] }>;
      try {
        [preSim, postSim] = await Promise.all([
          runSim([...prefixPre, ...readCalls]),
          runSim([...prefixPost, ...readCalls]),
        ]);
      } catch (err) {
        if (/429|rate.?limit/i.test(String(err))) throw err;
        return emptyRes(`eth_simulateV1 error: ${err instanceof Error ? err.message : String(err)}`, "sim_failed");
      }
      preCalls = preSim?.[0]?.calls ?? [];
      postCalls = postSim?.[0]?.calls ?? [];
      preOffset = prefixPre.length;
      postOffset = prefixPost.length;
      if (postCalls[prefixPre.length]?.status !== "0x1") {
        return emptyRes("tx_k reverted during eth_simulateV1 prefix replay", "sim_failed");
      }
    }

    const buildOutcomes = (
      simCalls: readonly { readonly status?: string; readonly returnData?: string }[],
      offset: number,
    ): ClaimRule43ProbeOutcome[] =>
      rangeByInstance.map(({ start, count }) => {
        if (count === 0) return { kind: "unprobeable" as const };
        const parts: string[] = [];
        let anyOk = false;
        for (let i = 0; i < count; i++) {
          const c = simCalls[offset + start + i];
          if (!c) return { kind: "unprobeable" as const };
          const ok = c.status === "0x1";
          if (ok) anyOk = true;
          parts.push(`${ok ? "1" : "0"}:${String(c.returnData ?? "0x").toLowerCase()}`);
        }
        if (!anyOk) return { kind: "unprobeable" as const };
        return {
          kind: "read" as const,
          signature: createHash("sha256").update(parts.join("|")).digest("hex"),
        };
      });

    return {
      validTx: true,
      txHash,
      pre: buildOutcomes(preCalls, preOffset),
      post: buildOutcomes(postCalls, postOffset),
    };
  };

  return { resolveCandidateTxs, probeTx };
}
