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

function validateQuotes(quotes: readonly DfsQuote[]): void {
  const ids = new Set<string>();
  for (const quote of quotes) {
    if (ids.has(quote.id)) throw new Error("duplicate directed quote id");
    ids.add(quote.id);
    if (quote.num <= 0n || quote.den <= 0n) throw new Error("invalid directed quote amount");
    if (quote.value !== null && (quote.value.num <= 0n || quote.value.den <= 0n))
      throw new Error("invalid quote value");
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

/**
 * Heuristic projection of the immutable effective table, not an exact amount
 * quote or a certified return bound. Tokens follow DfsQuote's normalized contract.
 * Positive limits retain one best eligible variant per instance, then the top N
 * instances per ordered token pair. Survivors keep their input traversal order.
 * Zero preserves the original array and all legacy variants, after validation.
 */
export function selectTopHopQuotes(quotes: readonly DfsQuote[], limit: number): readonly DfsQuote[] {
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new Error("hop quote limit must be a nonnegative safe integer");

  validateQuotes(quotes);
  if (limit === 0) return quotes;

  const pairs = new Map<string, Map<string, Map<string, DfsQuote>>>();
  for (const quote of quotes) {
    if (quote.value === null) continue;
    let outputs = pairs.get(quote.tokenIn);
    if (!outputs) { outputs = new Map(); pairs.set(quote.tokenIn, outputs); }
    let instances = outputs.get(quote.tokenOut);
    if (!instances) { instances = new Map(); outputs.set(quote.tokenOut, instances); }
    const best = instances.get(quote.instance);
    if (!best || compareQuotes(quote, best) < 0) instances.set(quote.instance, quote);
  }

  const selected = new Set<string>();
  for (const outputs of pairs.values()) {
    for (const instances of outputs.values()) {
      if (instances.size <= limit) {
        for (const q of instances.values()) selected.add(q.id);
      } else {
        const ranked = topRanked(instances.values(), limit, compareQuotes);
        for (let i = 0; i < ranked.length; i++) selected.add(ranked[i]!.id);
      }
    }
  }
  return quotes.filter(quote => selected.has(quote.id));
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
