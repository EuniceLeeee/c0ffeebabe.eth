import { selectWitnessCandidates } from "./witness-selector.js";
import type { WitnessSourceStore } from "./witness-source-store.js";

/**
 * Minimal structural observation accepted by Live Touch wake predicates (`observeExtra` /
 * `evaluateClaimRefreshObservations`). Defined locally so this sampler has ZERO imports
 * from replay executors, acceptance CLIs, or `quoted-edge-funnel-gate.ts`.
 */
export type Rule43SamplerObservation =
  | {
      readonly kind: "call";
      readonly target: string;
      readonly data: string;
      readonly transactionHash?: string;
    }
  | {
      readonly kind: "log";
      readonly address: string;
      readonly topics: readonly string[];
      readonly data: string;
      readonly transactionHash?: string;
    };

/**
 * Optional aggregate hint from offline Parquet external-contract log scans.
 * Aggregate counts may prioritize/order candidates but NEVER silently suppress
 * per-family wake probing when no waking candidate is yet known.
 */
export interface Rule43ExternalContractFactHint {
  readonly logCount?: number;
  readonly nonErc20LogCount?: number;
  readonly wakeLogCount?: number;
  readonly sampleTxHashes?: readonly string[];
  readonly sampleWakeTxHashes?: readonly string[];
}

export type Rule43TxWakeTier = "waking" | "unknown" | "suppressed";

export type Rule43SamplerStopReason =
  | "seed_waking_sufficient"
  | "rpc_waking_found"
  | "rpc_window_exhausted"
  | "rpc_budget_exhausted"
  | "rpc_dense_quiet_exhausted"
  | "no_rpc_fallback";

export interface Rule43CandidateSamplingInput {
  readonly contractAddress: string;
  readonly seedTxHashes?: readonly string[];
  readonly wakingSeedTxHashes?: readonly string[];
  readonly externalContractFact?: Rule43ExternalContractFactHint;
  readonly anchorBlock: number;
  readonly windowFromBlock?: number;
  readonly rpcSend?: (method: string, params: readonly unknown[]) => Promise<unknown>;
  readonly sourceStore?: WitnessSourceStore;
  readonly txIndexCache: Map<string, number>;
  readonly lookupTxIndices?: (txHashes: readonly string[]) => Promise<ReadonlyMap<string, number>>;
  readonly isRateLimitError: (err: unknown) => boolean;
  readonly runLimited?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Live Touch wake predicate evaluated on `contractAddress` call/log observations. */
  readonly wouldWakeObservation?: (obs: Rule43SamplerObservation) => boolean;
  readonly poolSize?: number;
  readonly maxCandidates?: number;
  readonly maxRpcLogCalls?: number;
}

export interface Rule43CandidateSamplingResult {
  readonly txHashes: readonly string[];
  readonly wakingTxCount: number;
  readonly unknownTxCount: number;
  readonly suppressedTxCount: number;
  readonly rpcLogCalls: number;
  readonly stopReason: Rule43SamplerStopReason;
}

const TX_HASH_RE = /^0x[0-9a-f]{64}$/;
const TIER_PRIORITY: Readonly<Record<Rule43TxWakeTier, number>> = {
  suppressed: 0,
  unknown: 1,
  waking: 2,
};

export interface MergedTxObservationGroup {
  readonly txHash: string;
  readonly observations: readonly Rule43SamplerObservation[];
  /** True ONLY when the transaction header (`tx.to` + `tx.data`) was available to inspect top-level calls. */
  readonly hasFullTxBody: boolean;
}

/**
 * Transaction-level wake classification shared by BOTH cached `WitnessSourceStore` receipts
 * and RPC `eth_getLogs` batches:
 *   - Groups every observation belonging to the same `txHash` BEFORE deciding whether the tx wakes;
 *   - If ANY observation in the tx wakes the dependency, promotes the entire `txHash` to `"waking"`
 *     regardless of log ordering (so a quiet `Transfer` can never shadow a waking log in the same tx);
 *   - When no observation wakes AND `hasFullTxBody === false` (e.g. `eth_getLogs` or receipt missing
 *     `tx` body), classifies as `"unknown"` rather than `"suppressed"` because top-level calls to
 *     `contractAddress` cannot be ruled out without the tx body.
 */
export function classifyMergedRule43TxGroup(
  group: MergedTxObservationGroup,
  wouldWakeObservation?: (obs: Rule43SamplerObservation) => boolean,
): Rule43TxWakeTier {
  if (!wouldWakeObservation) {
    return group.observations.length > 0 ? "waking" : "unknown";
  }
  for (const obs of group.observations) {
    if (wouldWakeObservation(obs)) {
      return "waking";
    }
  }
  return group.hasFullTxBody ? "suppressed" : "unknown";
}

/**
 * Merges raw `eth_getLogs` entries for `contractAddress` at the transaction level (preserving
 * recency order by last-seen log position) so every `txHash` is evaluated once across ALL its
 * logs on `contractAddress`.
 */
export function mergeRawLogsByTransaction(
  contractAddress: string,
  logs: readonly Record<string, unknown>[],
): readonly MergedTxObservationGroup[] {
  const cLower = contractAddress.toLowerCase();
  const byTx = new Map<string, { readonly obs: Rule43SamplerObservation[]; lastIdx: number }>();
  for (let i = 0; i < logs.length; i++) {
    const l = logs[i];
    if (!l || typeof l !== "object") continue;
    const rawHash = typeof l.transactionHash === "string" ? l.transactionHash.toLowerCase() : "";
    if (!TX_HASH_RE.test(rawHash)) continue;
    const rawTopics = Array.isArray(l.topics) ? l.topics.map((t) => String(t).toLowerCase()) : [];
    const data = typeof l.data === "string" ? l.data : "0x";
    const obs: Rule43SamplerObservation = {
      kind: "log",
      address: cLower,
      topics: rawTopics,
      data,
      transactionHash: rawHash,
    };
    let entry = byTx.get(rawHash);
    if (!entry) {
      entry = { obs: [], lastIdx: i };
      byTx.set(rawHash, entry);
    }
    entry.obs.push(obs);
    entry.lastIdx = i;
  }
  return [...byTx.entries()]
    .sort((a, b) => b[1].lastIdx - a[1].lastIdx)
    .map(([txHash, entry]) => ({
      txHash,
      observations: entry.obs,
      hasFullTxBody: false,
    }));
}

/**
 * Shared historical candidate transaction sampler used identically by BOTH Swap/Protocol/Credit
 * Rule 4.3 and Claim Rule 4.3, with full stop-reason diagnostics.
 */
export async function resolveSharedRule43CandidateTxsWithDiagnostics(
  input: Rule43CandidateSamplingInput,
): Promise<Rule43CandidateSamplingResult> {
  const cLower = input.contractAddress.toLowerCase();
  const poolSize = Math.max(8, input.poolSize ?? 24);
  const maxCandidates = Math.max(4, input.maxCandidates ?? 8);
  const maxRpcLogCalls = Math.max(1, input.maxRpcLogCalls ?? 6);
  const runLimited = <T>(fn: () => Promise<T>): Promise<T> =>
    input.runLimited ? input.runLimited(fn) : fn();

  // Single monotonic map per `txHash` ensures each tx occupies at most one slot and always takes
  // its highest proven tier (`waking > unknown > suppressed`), regardless of input order.
  const tierByTx = new Map<string, Rule43TxWakeTier>();
  const insertionOrder: string[] = [];
  const promoteTier = (rawHash: string, tier: Rule43TxWakeTier): void => {
    const h = rawHash.toLowerCase();
    if (!TX_HASH_RE.test(h)) return;
    const prev = tierByTx.get(h);
    if (prev === undefined) {
      tierByTx.set(h, tier);
      insertionOrder.push(h);
      return;
    }
    if (TIER_PRIORITY[tier] > TIER_PRIORITY[prev]) {
      tierByTx.set(h, tier);
    }
  };

  const wakingSeedSet = new Set<string>();
  for (const h of input.wakingSeedTxHashes ?? []) {
    const hl = h.toLowerCase();
    if (TX_HASH_RE.test(hl)) wakingSeedSet.add(hl);
  }
  for (const h of input.externalContractFact?.sampleWakeTxHashes ?? []) {
    const hl = h.toLowerCase();
    if (TX_HASH_RE.test(hl)) wakingSeedSet.add(hl);
  }

  const classifySeed = (rawHash: string, preTaggedWaking: boolean): void => {
    const h = rawHash.toLowerCase();
    if (!TX_HASH_RE.test(h)) return;
    const existing = tierByTx.get(h);
    if (existing === "waking") return;

    if (input.wouldWakeObservation && input.sourceStore) {
      const rec = input.sourceStore.read(h);
      if (rec?.receipt) {
        const observations: Rule43SamplerObservation[] = [];
        const hasFullTxBody = Boolean(rec.tx);
        if (rec.tx?.to?.toLowerCase() === cLower) {
          observations.push({
            kind: "call",
            target: cLower,
            data: typeof rec.tx.data === "string" ? rec.tx.data : "0x",
            transactionHash: h,
          });
        }
        for (const l of rec.receipt.logs ?? []) {
          if (l.address.toLowerCase() !== cLower) continue;
          observations.push({
            kind: "log",
            address: cLower,
            topics: l.topics.map((t) => t.toLowerCase()),
            data: l.data,
            transactionHash: h,
          });
        }
        const mergedTier = classifyMergedRule43TxGroup(
          { txHash: h, observations, hasFullTxBody },
          input.wouldWakeObservation,
        );
        promoteTier(h, mergedTier);
        return;
      }
    }
    promoteTier(h, preTaggedWaking || wakingSeedSet.has(h) ? "waking" : "unknown");
  };

  for (const h of input.wakingSeedTxHashes ?? []) classifySeed(h, true);
  for (const h of input.externalContractFact?.sampleWakeTxHashes ?? []) classifySeed(h, true);
  for (const h of input.seedTxHashes ?? []) classifySeed(h, false);
  for (const h of input.externalContractFact?.sampleTxHashes ?? []) classifySeed(h, false);

  const countByTier = (tier: Rule43TxWakeTier): number => {
    let n = 0;
    for (const v of tierByTx.values()) {
      if (v === tier) n += 1;
    }
    return n;
  };

  // Progressive bounded RPC `eth_getLogs` fallback when no waking candidate is yet known and
  // no uninspected unknown-status candidates remain (or no external contract fact is present).
  // Global aggregate counts (like `wakeLogCount === 0` with `logCount >= 500`) NEVER skip
  // per-family wake probing, because an individual family's `touched.json` may wake on an event
  // excluded from the global aggregate!
  let totalRpcCalls = 0;
  let stopReason: Rule43SamplerStopReason =
    countByTier("waking") > 0 ? "seed_waking_sufficient" : "no_rpc_fallback";

  const hasInitialWaking = countByTier("waking") > 0;
  const hasInitialUnknown = countByTier("unknown") > 0;
  const hasInitialSuppressed = countByTier("suppressed") > 0;
  const needRpcFallback =
    Boolean(input.rpcSend) &&
    input.anchorBlock > 0 &&
    !hasInitialWaking &&
    (!hasInitialUnknown || (input.externalContractFact === undefined && !hasInitialSuppressed));

  if (needRpcFallback) {
    const minBlock = Math.max(1, input.windowFromBlock ?? Math.max(1, input.anchorBlock - 500_000));
    const maxSpan = Math.max(0, input.anchorBlock - minBlock);
    const spans: number[] = [];
    for (const s of [2_000, 14_400, 50_000, 150_000]) {
      const clamped = Math.min(s, maxSpan);
      if (clamped >= 0 && !spans.includes(clamped)) spans.push(clamped);
    }
    if (maxSpan > 150_000) spans.push(maxSpan);

    let prevToBlock = input.anchorBlock;
    let rpcWakingFound = 0;
    let rpcFallbackAdded = 0;
    stopReason = "rpc_window_exhausted";

    for (const span of spans) {
      if (rpcWakingFound >= maxCandidates) {
        stopReason = "rpc_waking_found";
        break;
      }
      if (totalRpcCalls >= maxRpcLogCalls) {
        stopReason = rpcWakingFound > 0 ? "rpc_waking_found" : "rpc_budget_exhausted";
        break;
      }
      const fromBlock = Math.max(minBlock, input.anchorBlock - span);
      const toBlock = prevToBlock;
      if (fromBlock > toBlock) continue;

      const tryRange = async (lo: number, hi: number): Promise<readonly Record<string, unknown>[] | null> => {
        totalRpcCalls += 1;
        try {
          const res = await runLimited(() =>
            input.rpcSend!("eth_getLogs", [
              {
                address: cLower,
                fromBlock: `0x${lo.toString(16)}`,
                toBlock: `0x${hi.toString(16)}`,
              },
            ]),
          );
          return Array.isArray(res) ? (res as readonly Record<string, unknown>[]) : [];
        } catch (err) {
          if (input.isRateLimitError(err)) throw err;
          return null;
        }
      };

      let logs = await tryRange(fromBlock, toBlock);
      if (logs === null && toBlock - fromBlock > 500 && totalRpcCalls < maxRpcLogCalls) {
        // Dense contract exceeded RPC log cap on wide span; retry recent 500 blocks.
        logs = await tryRange(Math.max(minBlock, toBlock - 500), toBlock);
      }
      if (logs && logs.length > 0) {
        // Merge ALL logs in this batch at the transaction level BEFORE classifying!
        const mergedGroups = mergeRawLogsByTransaction(cLower, logs);
        for (const group of mergedGroups) {
          const tier = classifyMergedRule43TxGroup(group, input.wouldWakeObservation);
          if (tier === "waking") {
            const wasWaking = tierByTx.get(group.txHash) === "waking";
            promoteTier(group.txHash, "waking");
            if (!wasWaking) rpcWakingFound += 1;
          } else if (!tierByTx.has(group.txHash) && rpcFallbackAdded < poolSize) {
            promoteTier(group.txHash, "unknown");
            rpcFallbackAdded += 1;
          }
        }
        if (rpcWakingFound >= maxCandidates) {
          stopReason = "rpc_waking_found";
          break;
        }
        // Bounded stop on very dense quiet ranges (>= 2,000 logs returned and 0 woke this family).
        if (logs.length >= 2_000 && rpcWakingFound === 0) {
          stopReason = "rpc_dense_quiet_exhausted";
          break;
        }
      }
      prevToBlock = fromBlock - 1;
      if (prevToBlock < minBlock) {
        stopReason = rpcWakingFound > 0 ? "rpc_waking_found" : "rpc_window_exhausted";
        break;
      }
    }
    if (rpcWakingFound > 0) stopReason = "rpc_waking_found";
    else if (totalRpcCalls >= maxRpcLogCalls && stopReason === "rpc_window_exhausted") {
      stopReason = "rpc_budget_exhausted";
    }
  }

  const wakingBucket: string[] = [];
  const unknownBucket: string[] = [];
  const suppressedBucket: string[] = [];
  for (const h of insertionOrder) {
    const t = tierByTx.get(h);
    if (t === "waking") wakingBucket.push(h);
    else if (t === "unknown") unknownBucket.push(h);
    else if (t === "suppressed") suppressedBucket.push(h);
  }

  // Rank WITHIN each priority tier by ascending `txIndex` so a low-txIndex suppressed/quiet tx
  // can NEVER evict a higher-txIndex tx that actually wakes Live's Touch module!
  const tiers: readonly (readonly string[])[] = [wakingBucket, unknownBucket, suppressedBucket];
  const selected: string[] = [];
  for (const tier of tiers) {
    const remaining = maxCandidates - selected.length;
    if (remaining <= 0) break;
    if (tier.length === 0) continue;
    const rankedTier = await selectWitnessCandidates({
      candidates: tier.slice(0, poolSize),
      getTxHash: (h) => h,
      getStableId: (h) => h,
      sourceStore: input.sourceStore,
      txIndexCache: input.txIndexCache,
      lookupTxIndices: input.lookupTxIndices
        ? (hashes) => runLimited(() => input.lookupTxIndices!(hashes))
        : undefined,
      isRateLimitError: input.isRateLimitError,
      poolSize,
      maxCandidates: remaining,
    });
    for (const h of rankedTier) {
      if (selected.length >= maxCandidates) break;
      selected.push(h);
    }
  }

  return Object.freeze({
    txHashes: Object.freeze(selected),
    wakingTxCount: wakingBucket.length,
    unknownTxCount: unknownBucket.length,
    suppressedTxCount: suppressedBucket.length,
    rpcLogCalls: totalRpcCalls,
    stopReason,
  });
}

/**
 * Shared historical candidate transaction sampler returning the prioritized tx hash list.
 */
export async function resolveSharedRule43CandidateTxs(
  input: Rule43CandidateSamplingInput,
): Promise<readonly string[]> {
  const res = await resolveSharedRule43CandidateTxsWithDiagnostics(input);
  return res.txHashes;
}
