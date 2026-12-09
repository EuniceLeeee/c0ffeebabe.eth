import type { DfsQuote } from "./blockscan-paired-dfs.js";

export function fastPositiveRatioFloat(num: bigint, den: bigint): number {
  const n = Number(num);
  const d = Number(den);
  if (n > 0 && Number.isFinite(n) && d > 0 && Number.isFinite(d)) {
    const q = n / d;
    if (q > 0 && Number.isFinite(q)) return q;
  }
  const hexN = num.toString(16);
  const hexD = den.toString(16);
  const takeN = Math.min(15, hexN.length);
  const takeD = Math.min(15, hexD.length);
  const mantN = Number(BigInt("0x" + hexN.slice(0, takeN)));
  const mantD = Number(BigInt("0x" + hexD.slice(0, takeD)));
  const expDiff = (hexN.length - takeN) - (hexD.length - takeD);
  if (expDiff > 250 || expDiff < -250) return NaN;
  const q = (mantN / mantD) * Math.pow(16, expDiff);
  return q > 0 && Number.isFinite(q) ? q : NaN;
}

const quoteFloatMemo = new WeakMap<DfsQuote, { rate: number; val: number }>();
export function seedDfsQuoteFloats(q: DfsQuote, rate: number, val: number): void {
  if (rate > 0 && Number.isFinite(rate) && (q.value === null || (val > 0 && Number.isFinite(val)))) {
    quoteFloatMemo.set(q, { rate, val: q.value === null ? NaN : val });
  }
}
export function cachedDfsQuoteFloats(q: DfsQuote): { rate: number; val: number } {
  let hit = quoteFloatMemo.get(q);
  if (hit !== undefined) return hit;
  hit = {
    rate: fastPositiveRatioFloat(q.num, q.den),
    val: q.value !== null ? fastPositiveRatioFloat(q.value.num, q.value.den) : NaN,
  };
  quoteFloatMemo.set(q, hit);
  return hit;
}

/** Best rate first, with ordinary lexical IDs breaking exact ties. */
function compareQuotes(a: DfsQuote, b: DfsQuote): number {
  const fa = cachedDfsQuoteFloats(a).rate;
  const fb = cachedDfsQuoteFloats(b).rate;
  if (Number.isFinite(fa) && Number.isFinite(fb)) {
    const diff = fa - fb;
    const tol = (fa + fb) * 1e-11;
    if (diff > tol) return -1;
    if (diff < -tol) return 1;
  }
  const left = a.num * b.den, right = b.num * a.den;
  if (left !== right) return left > right ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function validateSingleQuote(quote: DfsQuote): void {
  if (quote.num <= 0n || quote.den <= 0n) throw new Error("invalid directed quote amount");
  if (quote.value !== null && (quote.value.num <= 0n || quote.value.den <= 0n)) {
    throw new Error("invalid quote value");
  }
}

function validateQuotes(quotes: readonly DfsQuote[]): void {
  const ids = new Set<string>();
  for (let i = 0; i < quotes.length; i++) {
    const quote = quotes[i]!;
    if (ids.has(quote.id)) throw new Error("duplicate directed quote id");
    ids.add(quote.id);
    validateSingleQuote(quote);
  }
}

/** Exact top-K under the same total ordering, without sorting discarded items. */
function topRanked<T>(values: Iterable<T>, limit: number, compare: (a: T, b: T) => number): T[] {
  const heap: T[] = []; // Worst retained item first.
  for (const value of values) {
    if (heap.length < limit) {
      let i = heap.length;
      heap.push(value);
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (compare(value, heap[parent]!) <= 0) break;
        heap[i] = heap[parent]!;
        i = parent;
      }
      heap[i] = value;
    } else {
      if (compare(value, heap[0]!) >= 0) continue;
      let i = 0;
      while (i * 2 + 1 < heap.length) {
        let child = i * 2 + 1;
        if (child + 1 < heap.length && compare(heap[child + 1]!, heap[child]!) > 0) child++;
        if (compare(heap[child]!, value) <= 0) break;
        heap[i] = heap[child]!;
        i = child;
      }
      heap[i] = value;
    }
  }
  return heap.sort(compare);
}

function rankPairBucket(bucket: readonly DfsQuote[], limit: number, out: Set<string>): void {
  if (bucket.length === 0) return;
  if (bucket.length === 1) {
    out.add(bucket[0]!.id);
    return;
  }
  const instances = new Map<string, DfsQuote>();
  for (let i = 0; i < bucket.length; i++) {
    const q = bucket[i]!;
    const best = instances.get(q.instance);
    if (!best || compareQuotes(q, best) < 0) instances.set(q.instance, q);
  }
  if (instances.size <= limit) {
    for (const q of instances.values()) out.add(q.id);
  } else {
    const ranked = topRanked(instances.values(), limit, compareQuotes);
    for (let i = 0; i < ranked.length; i++) out.add(ranked[i]!.id);
  }
}

interface HopSelectionCache {
  readonly limit: number;
  readonly prevQuotes: DfsQuote[];
  readonly pairKeyOfIndex: string[];
  readonly pairBuckets: Map<string, DfsQuote[]>;
  readonly pairSelectedIds: Map<string, string[]>;
  readonly selectedMask: Uint8Array;
  readonly indexById: Map<string, number>;
  readonly keptIds: Set<string>;
}
let lastHopSelectionCache: HopSelectionCache | undefined;

function selectTopHopQuotesCold(
  quotes: readonly DfsQuote[],
  limit: number,
): { readonly quotes: readonly DfsQuote[]; readonly keptIds: ReadonlySet<string> } {
  const n = quotes.length;
  const indexById = new Map<string, number>();
  const pairKeyOfIndex = new Array<string>(n);
  const pairBuckets = new Map<string, DfsQuote[]>();

  for (let i = 0; i < n; i++) {
    const quote = quotes[i]!;
    if (indexById.has(quote.id)) throw new Error("duplicate directed quote id");
    validateSingleQuote(quote);
    indexById.set(quote.id, i);
    const pairKey = `${quote.tokenIn}\u0000${quote.tokenOut}`;
    pairKeyOfIndex[i] = pairKey;
    if (quote.value === null) continue;
    let bucket = pairBuckets.get(pairKey);
    if (bucket === undefined) {
      bucket = [quote];
      pairBuckets.set(pairKey, bucket);
    } else {
      bucket.push(quote);
    }
  }

  const keptIds = new Set<string>();
  const pairSelectedIds = new Map<string, string[]>();
  const scratch = new Set<string>();
  for (const [pairKey, bucket] of pairBuckets) {
    scratch.clear();
    rankPairBucket(bucket, limit, scratch);
    const chosen: string[] = [];
    for (const id of scratch) {
      chosen.push(id);
      keptIds.add(id);
    }
    pairSelectedIds.set(pairKey, chosen);
  }

  const selectedMask = new Uint8Array(n);
  const result: DfsQuote[] = [];
  for (let i = 0; i < n; i++) {
    const q = quotes[i]!;
    if (keptIds.has(q.id)) {
      selectedMask[i] = 1;
      result.push(q);
    }
  }

  if (n > 0) {
    lastHopSelectionCache = {
      limit,
      prevQuotes: quotes.slice(),
      pairKeyOfIndex,
      pairBuckets,
      pairSelectedIds,
      selectedMask,
      indexById,
      keptIds,
    };
  }
  return { quotes: result, keptIds: new Set(keptIds) };
}

/**
 * Same contract as `selectTopHopQuotes`, also returning the exact set of kept
 * quote IDs so callers avoid rebuilding a second `Set<string>` over survivors.
 */
export function selectTopHopQuotesWithKept(
  quotes: readonly DfsQuote[],
  limit: number,
): { readonly quotes: readonly DfsQuote[]; readonly keptIds: ReadonlySet<string> } {
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new Error("hop quote limit must be a nonnegative safe integer");

  if (limit === 0) {
    validateQuotes(quotes);
    const keptIds = new Set<string>();
    for (let i = 0; i < quotes.length; i++) keptIds.add(quotes[i]!.id);
    return { quotes, keptIds };
  }

  const cache = lastHopSelectionCache;
  const n = quotes.length;
  if (cache !== undefined && cache.limit === limit && cache.prevQuotes.length === n && n > 0) {
    const prevQuotes = cache.prevQuotes;
    const diffIndices: number[] = [];
    let idsUnchanged = true;
    for (let i = 0; i < n; i++) {
      const q = quotes[i]!;
      const old = prevQuotes[i]!;
      if (q === old) continue;
      if (q.id !== old.id) {
        idsUnchanged = false;
        break;
      }
      diffIndices.push(i);
    }

    if (idsUnchanged) {
      // Validate every changed quote BEFORE mutating cached state.
      for (let k = 0; k < diffIndices.length; k++) {
        validateSingleQuote(quotes[diffIndices[k]!]!);
      }

      const dirtyPairs = new Set<string>();
      for (let k = 0; k < diffIndices.length; k++) {
        const idx = diffIndices[k]!;
        const q = quotes[idx]!;
        const old = prevQuotes[idx]!;
        const oldPairKey = cache.pairKeyOfIndex[idx]!;
        const sameRankingInputs =
          q.tokenIn === old.tokenIn &&
          q.tokenOut === old.tokenOut &&
          q.instance === old.instance &&
          q.num === old.num &&
          q.den === old.den &&
          (q.value !== null) === (old.value !== null);

        if (sameRankingInputs) {
          // Only `quote.value` (ETH reference mark) changed: pair ranking is unchanged.
          if (q.value !== null) {
            const bucket = cache.pairBuckets.get(oldPairKey);
            if (bucket !== undefined) {
              const pos = bucket.indexOf(old);
              if (pos !== -1) bucket[pos] = q;
            }
          }
          prevQuotes[idx] = q;
          continue;
        }

        const newPairKey =
          q.tokenIn === old.tokenIn && q.tokenOut === old.tokenOut
            ? oldPairKey
            : `${q.tokenIn}\u0000${q.tokenOut}`;
        cache.pairKeyOfIndex[idx] = newPairKey;
        if (old.value !== null) {
          const oldBucket = cache.pairBuckets.get(oldPairKey);
          if (oldBucket !== undefined) {
            const pos = oldBucket.indexOf(old);
            if (pos !== -1) {
              const last = oldBucket.pop()!;
              if (pos < oldBucket.length) oldBucket[pos] = last;
            }
            if (oldBucket.length === 0) cache.pairBuckets.delete(oldPairKey);
          }
          dirtyPairs.add(oldPairKey);
        }
        if (q.value !== null) {
          let newBucket = cache.pairBuckets.get(newPairKey);
          if (newBucket === undefined) {
            newBucket = [q];
            cache.pairBuckets.set(newPairKey, newBucket);
          } else {
            newBucket.push(q);
          }
          dirtyPairs.add(newPairKey);
        }
        prevQuotes[idx] = q;
      }

      if (dirtyPairs.size > 0) {
        const scratch = new Set<string>();
        for (const pairKey of dirtyPairs) {
          const oldChosen = cache.pairSelectedIds.get(pairKey);
          if (oldChosen !== undefined) {
            for (let j = 0; j < oldChosen.length; j++) {
              const id = oldChosen[j]!;
              cache.keptIds.delete(id);
              const idx = cache.indexById.get(id);
              if (idx !== undefined) cache.selectedMask[idx] = 0;
            }
          }
          const bucket = cache.pairBuckets.get(pairKey);
          if (bucket === undefined || bucket.length === 0) {
            cache.pairSelectedIds.delete(pairKey);
            continue;
          }
          scratch.clear();
          rankPairBucket(bucket, limit, scratch);
          const chosen: string[] = [];
          for (const id of scratch) {
            chosen.push(id);
            cache.keptIds.add(id);
            const idx = cache.indexById.get(id);
            if (idx !== undefined) cache.selectedMask[idx] = 1;
          }
          cache.pairSelectedIds.set(pairKey, chosen);
        }
      }

      const selectedMask = cache.selectedMask;
      const result: DfsQuote[] = [];
      for (let i = 0; i < n; i++) {
        if (selectedMask[i] === 1) result.push(quotes[i]!);
      }
      return { quotes: result, keptIds: cache.keptIds };
    }
  }

  // Incremental ±delta path when quote membership changes by a bounded delta
  // (e.g., pools added/removed on steady-state blocks): avoids re-ranking all
  // untouched token pairs while preserving exact validation, tie-breaking, and order.
  if (
    cache !== undefined &&
    cache.limit === limit &&
    n > 0 &&
    Math.abs(n - cache.prevQuotes.length) <= 4096
  ) {
    const prevQuotes = cache.prevQuotes;
    const oldIndexById = cache.indexById;
    const seenOld = new Uint8Array(prevQuotes.length);
    const seenNewIds = new Set<string>();
    const modified: Array<{ oldIdx: number; quote: DfsQuote }> = [];
    const added: DfsQuote[] = [];

    // Pass 1: validate & detect duplicates before mutating cached state.
    for (let i = 0; i < n; i++) {
      const q = quotes[i]!;
      const oldIdx = oldIndexById.get(q.id);
      if (oldIdx !== undefined) {
        if (seenOld[oldIdx] === 1) throw new Error("duplicate directed quote id");
        seenOld[oldIdx] = 1;
        const old = prevQuotes[oldIdx]!;
        if (q !== old) {
          validateSingleQuote(q);
          modified.push({ oldIdx, quote: q });
        }
      } else {
        if (seenNewIds.has(q.id)) throw new Error("duplicate directed quote id");
        seenNewIds.add(q.id);
        validateSingleQuote(q);
        added.push(q);
      }
    }

    const removedIndices: number[] = [];
    for (let i = 0; i < prevQuotes.length; i++) {
      if (seenOld[i] === 0) removedIndices.push(i);
    }

    if (added.length + removedIndices.length + modified.length <= (n >> 1)) {
      const dirtyPairs = new Set<string>();
      const oldPairKeyOfIndex = cache.pairKeyOfIndex;
      const nextPairKeyByModifiedOldIdx = new Map<number, string>();

      for (let k = 0; k < removedIndices.length; k++) {
        const remIdx = removedIndices[k]!;
        const old = prevQuotes[remIdx]!;
        if (old.value !== null) {
          const oldPairKey = oldPairKeyOfIndex[remIdx]!;
          const oldBucket = cache.pairBuckets.get(oldPairKey);
          if (oldBucket !== undefined) {
            const pos = oldBucket.indexOf(old);
            if (pos !== -1) {
              const last = oldBucket.pop()!;
              if (pos < oldBucket.length) oldBucket[pos] = last;
            }
            if (oldBucket.length === 0) cache.pairBuckets.delete(oldPairKey);
          }
          dirtyPairs.add(oldPairKey);
        }
      }

      for (let k = 0; k < modified.length; k++) {
        const { oldIdx, quote: q } = modified[k]!;
        const old = prevQuotes[oldIdx]!;
        const oldPairKey = oldPairKeyOfIndex[oldIdx]!;
        const sameRankingInputs =
          q.tokenIn === old.tokenIn &&
          q.tokenOut === old.tokenOut &&
          q.instance === old.instance &&
          q.num === old.num &&
          q.den === old.den &&
          (q.value !== null) === (old.value !== null);

        if (sameRankingInputs) {
          if (q.value !== null) {
            const bucket = cache.pairBuckets.get(oldPairKey);
            if (bucket !== undefined) {
              const pos = bucket.indexOf(old);
              if (pos !== -1) bucket[pos] = q;
            }
          }
          nextPairKeyByModifiedOldIdx.set(oldIdx, oldPairKey);
          continue;
        }

        const newPairKey =
          q.tokenIn === old.tokenIn && q.tokenOut === old.tokenOut
            ? oldPairKey
            : `${q.tokenIn}\u0000${q.tokenOut}`;
        nextPairKeyByModifiedOldIdx.set(oldIdx, newPairKey);
        if (old.value !== null) {
          const oldBucket = cache.pairBuckets.get(oldPairKey);
          if (oldBucket !== undefined) {
            const pos = oldBucket.indexOf(old);
            if (pos !== -1) {
              const last = oldBucket.pop()!;
              if (pos < oldBucket.length) oldBucket[pos] = last;
            }
            if (oldBucket.length === 0) cache.pairBuckets.delete(oldPairKey);
          }
          dirtyPairs.add(oldPairKey);
        }
        if (q.value !== null) {
          let newBucket = cache.pairBuckets.get(newPairKey);
          if (newBucket === undefined) {
            newBucket = [q];
            cache.pairBuckets.set(newPairKey, newBucket);
          } else {
            newBucket.push(q);
          }
          dirtyPairs.add(newPairKey);
        }
      }

      const addedPairKeys = new Map<string, string>();
      for (let k = 0; k < added.length; k++) {
        const q = added[k]!;
        const pairKey = `${q.tokenIn}\u0000${q.tokenOut}`;
        addedPairKeys.set(q.id, pairKey);
        if (q.value !== null) {
          let bucket = cache.pairBuckets.get(pairKey);
          if (bucket === undefined) {
            bucket = [q];
            cache.pairBuckets.set(pairKey, bucket);
          } else {
            bucket.push(q);
          }
          dirtyPairs.add(pairKey);
        }
      }

      if (dirtyPairs.size > 0) {
        const scratch = new Set<string>();
        for (const pairKey of dirtyPairs) {
          const oldChosen = cache.pairSelectedIds.get(pairKey);
          if (oldChosen !== undefined) {
            for (let j = 0; j < oldChosen.length; j++) {
              cache.keptIds.delete(oldChosen[j]!);
            }
          }
          const bucket = cache.pairBuckets.get(pairKey);
          if (bucket === undefined || bucket.length === 0) {
            cache.pairSelectedIds.delete(pairKey);
            continue;
          }
          scratch.clear();
          rankPairBucket(bucket, limit, scratch);
          const chosen: string[] = [];
          for (const id of scratch) {
            chosen.push(id);
            cache.keptIds.add(id);
          }
          cache.pairSelectedIds.set(pairKey, chosen);
        }
      }

      const nextPrevQuotes = new Array<DfsQuote>(n);
      const nextPairKeyOfIndex = new Array<string>(n);
      const nextIndexById = new Map<string, number>();
      const nextSelectedMask = new Uint8Array(n);
      const result: DfsQuote[] = [];
      for (let i = 0; i < n; i++) {
        const q = quotes[i]!;
        nextPrevQuotes[i] = q;
        nextIndexById.set(q.id, i);
        const oldIdx = oldIndexById.get(q.id);
        nextPairKeyOfIndex[i] =
          oldIdx !== undefined
            ? (nextPairKeyByModifiedOldIdx.get(oldIdx) ?? oldPairKeyOfIndex[oldIdx]!)
            : addedPairKeys.get(q.id)!;
        if (cache.keptIds.has(q.id)) {
          nextSelectedMask[i] = 1;
          result.push(q);
        }
      }

      lastHopSelectionCache = {
        limit,
        prevQuotes: nextPrevQuotes,
        pairKeyOfIndex: nextPairKeyOfIndex,
        pairBuckets: cache.pairBuckets,
        pairSelectedIds: cache.pairSelectedIds,
        selectedMask: nextSelectedMask,
        indexById: nextIndexById,
        keptIds: cache.keptIds,
      };
      return { quotes: result, keptIds: cache.keptIds };
    }
  }

  return selectTopHopQuotesCold(quotes, limit);
}

/**
 * Heuristic projection of the immutable effective table, not an exact amount
 * quote or a certified return bound. Tokens follow DfsQuote's normalized contract.
 * Positive limits retain one best eligible variant per instance, then the top N
 * instances per ordered token pair. Survivors keep their input traversal order.
 * Zero preserves the original array and all legacy variants, after validation.
 */
export function selectTopHopQuotes(quotes: readonly DfsQuote[], limit: number): readonly DfsQuote[] {
  return selectTopHopQuotesWithKept(quotes, limit).quotes;
}

/**
 * Directional neighbor eligibility for every hop, including seed legs. Production
 * applies an independent per-pair pool cap before this selector. Zero disables
 * only the token cap. All eligible retained pools of each chosen neighbor survive:
 * N tokens and M pools per pair yield at most N*M edges per directional frontier.
 *
 * Rank by the best reference-value ratio, never raw token units. Higher execution
 * value wins in both directions: in reverse it costs less input for fixed output.
 * Forward and reverse sets are independent, not their intersection. This is a
 * heuristic projection, not an exact amount quote or a certified return bound.
 */
export function selectTopHopTokens(quotes: readonly DfsQuote[], limit: number): {
  forward: Set<string>;
  reverse: Set<string>;
} {
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new Error("hop token limit must be a nonnegative safe integer");
  validateQuotes(quotes);
  if (limit === 0) {
    const ids = quotes.filter(quote => quote.value !== null).map(quote => quote.id);
    return { forward: new Set(ids), reverse: new Set(ids) };
  }

  type Neighbor = { value: NonNullable<DfsQuote["value"]>; valFloat: number; ids: string[] };
  const select = (reverse: boolean): Set<string> => {
    const roots = new Map<string, Map<string, Neighbor>>();
    for (const quote of quotes) {
      if (quote.value === null) continue;
      const vf = cachedDfsQuoteFloats(quote).val;
      const root = reverse ? quote.tokenOut : quote.tokenIn;
      const neighbor = reverse ? quote.tokenIn : quote.tokenOut;
      let neighbors = roots.get(root);
      if (!neighbors) { neighbors = new Map(); roots.set(root, neighbors); }
      const group = neighbors.get(neighbor);
      if (!group) neighbors.set(neighbor, { value: quote.value, valFloat: vf, ids: [quote.id] });
      else {
        group.ids.push(quote.id);
        let better = false;
        if (Number.isFinite(vf) && Number.isFinite(group.valFloat)) {
          const diff = vf - group.valFloat;
          const tol = (vf + group.valFloat) * 1e-11;
          if (diff > tol) better = true;
          else if (diff >= -tol) better = quote.value.num * group.value.den > group.value.num * quote.value.den;
        } else {
          better = quote.value.num * group.value.den > group.value.num * quote.value.den;
        }
        if (better) {
          group.value = quote.value;
          group.valFloat = vf;
        }
      }
    }
    const selected = new Set<string>();
    for (const neighbors of roots.values()) {
      if (neighbors.size <= limit) {
        for (const group of neighbors.values()) {
          for (const id of group.ids) selected.add(id);
        }
      } else {
        const ranked = topRanked(neighbors, limit, ([a, left], [b, right]) => {
          if (Number.isFinite(left.valFloat) && Number.isFinite(right.valFloat)) {
            const diff = left.valFloat - right.valFloat;
            const tol = (left.valFloat + right.valFloat) * 1e-11;
            if (diff > tol) return -1;
            if (diff < -tol) return 1;
          }
          const l = left.value.num * right.value.den, r = right.value.num * left.value.den;
          if (l !== r) return l > r ? -1 : 1;
          return a < b ? -1 : a > b ? 1 : 0;
        });
        for (let i = 0; i < Math.min(limit, ranked.length); i++) {
          for (const id of ranked[i]![1].ids) selected.add(id);
        }
      }
    }
    return selected;
  };
  return { forward: select(false), reverse: select(true) };
}
