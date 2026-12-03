import { normalizeWitnessTxHash, type WitnessSourceStore } from "./witness-source-store.js";

export interface WitnessSelectionOptions<T> {
  readonly candidates: readonly T[];
  readonly getTxHash: (item: T) => string | null | undefined;
  readonly getCallDepth?: (item: T) => number;
  readonly getStableId: (item: T) => string;
  readonly sourceStore?: WitnessSourceStore;
  readonly txIndexCache?: Map<string, number>;
  readonly lookupTxIndices?: (txHashes: readonly string[]) => Promise<ReadonlyMap<string, number>>;
  readonly isRateLimitError?: (err: unknown) => boolean;
  readonly poolSize?: number;
  readonly maxCandidates?: number;
}

interface ScoredCandidate<T> {
  readonly item: T;
  readonly txHash: string | null;
  readonly hasTx: boolean;
  readonly isCached: boolean;
  readonly txIndex: number;
  readonly depth: number;
  readonly stableId: string;
}

/**
 * Layer 2a: Pure witness sample selector.
 * Ranks candidate witnesses using two tiers:
 *   - Tier 0: Candidates whose objective source data (`tx + receipt`) already exists
 *             in `WitnessSourceStore` (sorted internally by ascending `transactionIndex`).
 *   - Tier 1: Uncached candidates sorted by ascending `transactionIndex` (fewest prefix
 *             transactions in their historical block), fetching missing indices via RPC
 *             only when fewer than `maxCandidates` cached witnesses exist in the pool.
 */
export async function selectWitnessCandidates<T>(
  options: WitnessSelectionOptions<T>,
): Promise<T[]> {
  const poolSize = Math.max(1, options.poolSize ?? 8);
  const maxCandidates = Math.max(1, options.maxCandidates ?? 3);

  const preScored: ScoredCandidate<T>[] = options.candidates.map((item) => {
    const txHash = normalizeWitnessTxHash(options.getTxHash(item));
    const hasTx = txHash !== null;
    const isCached = Boolean(txHash && options.sourceStore?.hasReplaySource(txHash));
    const storedIdx = txHash ? options.sourceStore?.getTxIndex(txHash) : undefined;
    if (txHash && storedIdx !== undefined && options.txIndexCache && !options.txIndexCache.has(txHash)) {
      options.txIndexCache.set(txHash, storedIdx);
    }
    const txIndex =
      txHash
        ? (options.txIndexCache?.get(txHash) ?? storedIdx ?? Number.MAX_SAFE_INTEGER)
        : Number.MAX_SAFE_INTEGER;
    const depth = options.getCallDepth ? options.getCallDepth(item) : 99;
    return {
      item,
      txHash,
      hasTx,
      isCached,
      txIndex,
      depth,
      stableId: options.getStableId(item),
    };
  });

  preScored.sort((a, b) => {
    if (a.hasTx !== b.hasTx) return a.hasTx ? -1 : 1;
    if (a.isCached !== b.isCached) return a.isCached ? -1 : 1;
    if (a.txIndex !== b.txIndex) return a.txIndex - b.txIndex;
    if (a.depth !== b.depth) return a.depth - b.depth;
    return a.stableId.localeCompare(b.stableId);
  });

  const pool = preScored.slice(0, poolSize);
  const cachedInPool = pool.filter((p) => p.isCached).length;

  // Only incur eth_getTransactionByHash lookup when fewer than maxCandidates cached witnesses exist
  if (cachedInPool < maxCandidates && options.lookupTxIndices && pool.length > 1) {
    const uncached = new Set<string>();
    for (const p of pool) {
      if (!p.txHash || p.isCached) continue;
      if (options.txIndexCache?.has(p.txHash)) continue;
      if (options.sourceStore?.getTxIndex(p.txHash) !== undefined) continue;
      uncached.add(p.txHash);
    }
    if (uncached.size > 0) {
      try {
        const fetched = await options.lookupTxIndices([...uncached]);
        for (const [h, idx] of fetched.entries()) {
          const norm = normalizeWitnessTxHash(h);
          if (!norm || !Number.isSafeInteger(idx) || idx < 0) continue;
          options.txIndexCache?.set(norm, idx);
          options.sourceStore?.putTxIndex(norm, idx);
        }
      } catch (err) {
        if (options.isRateLimitError?.(err)) throw err;
      }
    }
  }

  const finalScored: ScoredCandidate<T>[] = pool.map((p) => {
    const txIndex =
      p.txHash
        ? (options.txIndexCache?.get(p.txHash) ??
           options.sourceStore?.getTxIndex(p.txHash) ??
           p.txIndex)
        : Number.MAX_SAFE_INTEGER;
    return { ...p, txIndex };
  });

  finalScored.sort((a, b) => {
    if (a.hasTx !== b.hasTx) return a.hasTx ? -1 : 1;
    if (a.isCached !== b.isCached) return a.isCached ? -1 : 1;
    if (a.txIndex !== b.txIndex) return a.txIndex - b.txIndex;
    if (a.depth !== b.depth) return a.depth - b.depth;
    return a.stableId.localeCompare(b.stableId);
  });

  return finalScored.slice(0, maxCandidates).map((s) => s.item);
}
