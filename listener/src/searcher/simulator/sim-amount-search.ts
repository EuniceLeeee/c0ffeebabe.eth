import { SOLVER_BATCH_MAX_ITEMS_PER_CALL } from "./solver-batch-probe.js";
import { goldenSectionMaximize } from "../solver/amount-bounds.js";

/** Execution-profit amount selection. The caller owns authenticated planning,
 * isolated execution, source fencing, final verification and EV. Never scores
 * quote profit or treats an infrastructure failure as an economic rejection. */
export type AmountSimulation<T> =
  | { success: true; profit: bigint; value: T }
  | { success: false; reason: string };

export interface SimAmountTrial<T> {
  amount: bigint;
  phase: "p" | "coarse" | "refine";
  wallMs: number;
  result: AmountSimulation<T>;
}

/** Generate up to `count` strictly interior integer probes inside `(curLo, curHi)`
 * avoiding `evaluated`. When a strictly interior best point `curBest` exists and
 * `count >= 4`, place 2 probes left of `curBest` and 2 probes right of `curBest`
 * (concentrated closer to `curBest` on wide AMM brackets). */
export function selectParallelSectionProbes(
  curLo: bigint,
  curHi: bigint,
  curBest: bigint | undefined,
  count: number,
  evaluated: { has(x: bigint): boolean },
): bigint[] {
  if (count <= 0 || curHi - curLo <= 1n) return [];
  const chosen: bigint[] = [];
  const tryAdd = (x: bigint): void => {
    if (x > curLo && x < curHi && !evaluated.has(x) && !chosen.includes(x) && chosen.length < count) {
      chosen.push(x);
    }
  };
  if (curBest !== undefined && curLo < curBest && curBest < curHi && count >= 4) {
    const leftSpan = curBest - curLo;
    tryAdd(curLo + leftSpan / 3n);
    tryAdd(curLo + (leftSpan * 2n) / 3n);
    const rightSpan = curHi - curBest;
    if (curHi >= curBest * 4n) {
      tryAdd(curBest + rightSpan / 6n);
      tryAdd(curBest + rightSpan / 2n);
    } else {
      tryAdd(curBest + rightSpan / 3n);
      tryAdd(curBest + (rightSpan * 2n) / 3n);
    }
  }
  if (chosen.length < count) {
    const span = curHi - curLo;
    const parts = BigInt(count + 1);
    for (let k = 1n; k <= BigInt(count) && chosen.length < count; k++) {
      tryAdd(curLo + (span * k) / parts);
    }
  }
  if (chosen.length < count && curHi - curLo <= BigInt(count * 4 + 4)) {
    for (let x = curLo + 1n; x < curHi && chosen.length < count; x++) {
      tryAdd(x);
    }
  }
  return chosen;
}

export interface ParabolicAmountSample {
  readonly amount: bigint;
  readonly profit: bigint;
}

/**
 * Estimate the concave quadratic vertex `x*` strictly inside `(curLo, curHi)` from
 * coarse-grid `(amount, profit)` samples. Uses:
 *   1. Three positive samples bracketing `curBest` `(xL, yL), (xM, yM), (xR, yR)` when available.
 *   2. Exact zero-anchored AMM parabola `(0, 0), (x1, y1), (x2, y2)` when >= 2 positive samples exist.
 * Returns `null` if the samples are non-concave or the vertex falls outside `(curLo, curHi)`.
 */
export function estimateParabolicVertex(input: {
  readonly samples: readonly ParabolicAmountSample[];
  readonly curLo: bigint;
  readonly curHi: bigint;
  readonly curBest: bigint;
}): bigint | null {
  const { curLo, curHi, curBest } = input;
  if (curHi <= curLo + 1n || curBest <= 0n) return null;

  // Deduplicate by amount, keeping max profit per amount, sorted ascending.
  const byAmt = new Map<bigint, bigint>();
  for (const s of input.samples) {
    if (s.amount <= 0n) continue;
    const prev = byAmt.get(s.amount);
    if (prev === undefined || s.profit > prev) byAmt.set(s.amount, s.profit);
  }
  const positives = [...byAmt.entries()]
    .filter(([, p]) => p > 0n)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  if (positives.length < 2) return null;

  const bestIdx = positives.findIndex(([a]) => a === curBest);
  if (bestIdx < 0) return null;

  const toNumberRatio = (v: bigint, scale: bigint): number => {
    if (scale <= 0n) return 0;
    // Preserve ~15 decimal digits without BigInt->Number overflow for huge token units.
    const scaled = (v * 1_000_000_000_000n) / scale;
    return Number(scaled) / 1e12;
  };
  const fromRatio = (ratio: number, scale: bigint): bigint | null => {
    if (!Number.isFinite(ratio) || ratio <= 0) return null;
    const scaled = BigInt(Math.round(ratio * 1e12));
    if (scaled <= 0n) return null;
    return (scale * scaled) / 1_000_000_000_000n;
  };

  // Case 1: Interior peak with positive left and right neighbors -> 3-point parabola.
  if (bestIdx > 0 && bestIdx + 1 < positives.length) {
    const [x0, y0] = positives[bestIdx - 1]!;
    const [x1, y1] = positives[bestIdx]!;
    const [x2, y2] = positives[bestIdx + 1]!;
    const scaleX = x2;
    const scaleY = y1;
    const dx0 = toNumberRatio(x1 - x0, scaleX);
    const dx2 = toNumberRatio(x2 - x1, scaleX);
    const y0n = toNumberRatio(y0, scaleY);
    const y1n = 1;
    const y2n = toNumberRatio(y2, scaleY);
    const denom = 2 * (dx0 * (y1n - y2n) + dx2 * (y1n - y0n));
    if (denom > 1e-12) {
      const num = dx0 * dx0 * (y1n - y2n) - dx2 * dx2 * (y1n - y0n);
      const xVertexRatio = toNumberRatio(x1, scaleX) - num / denom;
      const xVertex = fromRatio(xVertexRatio, scaleX);
      if (xVertex !== null && xVertex > curLo && xVertex < curHi) {
        return xVertex;
      }
    }
  }

  // Case 2: Zero-anchored AMM parabola through (0, 0), (x1, y1), (x2, y2).
  // Pick the closest positive neighbor to curBest.
  const pair: [readonly [bigint, bigint], readonly [bigint, bigint]] =
    bestIdx > 0
      ? [positives[bestIdx - 1]!, positives[bestIdx]!]
      : [positives[bestIdx]!, positives[bestIdx + 1]!];
  const [x1, y1] = pair[0];
  const [x2, y2] = pair[1];
  const scaleX = x2;
  const scaleY = y1 > y2 ? y1 : y2;
  const x1n = toNumberRatio(x1, scaleX);
  const x2n = toNumberRatio(x2, scaleX);
  if (x1n <= 0 || x2n <= x1n) return null;
  const s1 = toNumberRatio(y1, scaleY) / x1n;
  const s2 = toNumberRatio(y2, scaleY) / x2n;
  // Strictly concave downward iff average yield y/x decreases with x (s1 > s2).
  if (s1 - s2 > 1e-12) {
    const xVertexRatio = (s1 * x2n - s2 * x1n) / (2 * (s1 - s2));
    const xVertex = fromRatio(xVertexRatio, scaleX);
    if (xVertex !== null && xVertex > curLo && xVertex < curHi) {
      return xVertex;
    }
  }
  return null;
}

/**
 * Zero-latency Wave-2 probe selector: preserves the exact `count` (4-item single
 * batch RPC) while replacing blind section splits with:
 *   1. Analytic 3-point / zero-anchored parabolic vertex `xVertex` + tight ±12%
 *      bracket when >= 2 positive coarse samples exist.
 *   2. Concave half-bracket right concentration (`1/8, 1/4, 7/16` of right span)
 *      when only 1 coarse point was positive and `curHi` had profit <= 0 (so a half-bracket
 *      is a sampling heuristic, not a bound on the true optimum).
 *   3. Clean fallback to `selectParallelSectionProbes` for any remaining slots.
 */
export function selectParabolicGuidedProbes(input: {
  readonly curLo: bigint;
  readonly curHi: bigint;
  readonly curBest: bigint;
  readonly count: number;
  readonly evaluated: { has(x: bigint): boolean };
  readonly samples: readonly ParabolicAmountSample[];
}): bigint[] {
  const { curLo, curHi, curBest, count, evaluated, samples } = input;
  if (count <= 0 || curHi - curLo <= 1n) return [];

  const chosen: bigint[] = [];
  const tryAdd = (x: bigint): void => {
    if (x > curLo && x < curHi && !evaluated.has(x) && !chosen.includes(x) && chosen.length < count) {
      chosen.push(x);
    }
  };

  const vertex = estimateParabolicVertex({ samples, curLo, curHi, curBest });
  if (vertex !== null) {
    tryAdd(vertex);
    tryAdd((vertex * 88n) / 100n);
    tryAdd((vertex * 112n) / 100n);
    if (vertex < curBest && curHi > curBest) {
      const rightSpan = curHi - curBest;
      tryAdd(curBest + (curHi >= curBest * 4n ? rightSpan / 6n : rightSpan / 3n));
    } else if (curBest > curLo) {
      tryAdd(curLo + (curBest - curLo) / 2n);
    }
  } else if (curLo < curBest && curBest < curHi && curHi >= curBest * 4n && count >= 4) {
    // Bias probes toward the lower half of a wide interval. The measured results still decide.
    const hiSample = samples.find((s) => s.amount === curHi);
    const positiveCount = samples.filter((s) => s.amount > 0n && s.profit > 0n).length;
    if (positiveCount === 1 && (hiSample === undefined || hiSample.profit <= 0n)) {
      const rightSpan = curHi - curBest;
      tryAdd(curLo + (curBest - curLo) / 2n);
      tryAdd(curBest + rightSpan / 8n);
      tryAdd(curBest + rightSpan / 4n);
      tryAdd(curBest + (rightSpan * 7n) / 16n);
    }
  }

  if (chosen.length < count) {
    const fallback = selectParallelSectionProbes(curLo, curHi, curBest, count, {
      has: (x: bigint) => evaluated.has(x) || chosen.includes(x),
    });
    for (const x of fallback) {
      tryAdd(x);
    }
  }
  return chosen;
}


/** One bounded refinement wave for simulations, exact quotes and victim overlays.
 * Each caller supplies its own feasible domain and its own measured samples. */
export function selectRefinementBatch(input: {
  curLo: bigint; curHi: bigint; curBest?: bigint; count: number;
  evaluated: { has(x: bigint): boolean };
  samples: readonly ParabolicAmountSample[];
}): { curLo: bigint; curHi: bigint; points: bigint[] } {
  let { curLo, curHi } = input;
  const { curBest, evaluated, samples } = input;
  const count = Math.min(input.count, SOLVER_BATCH_MAX_ITEMS_PER_CALL);
  if (curBest === undefined || curBest < curLo || curBest > curHi) {
    return { curLo, curHi, points: selectParallelSectionProbes(curLo, curHi, undefined, count, evaluated) };
  }
  for (const { amount } of samples) {
    if (amount < curBest && amount > curLo) curLo = amount;
    if (amount > curBest && amount < curHi) curHi = amount;
  }
  return { curLo, curHi, points: selectParabolicGuidedProbes({
    curLo, curHi, curBest, count, evaluated, samples,
  }) };
}

/** Preserve the caller's seed order and cap in the actual funding asset. */
export function coarseAmounts(seeds: readonly bigint[], max: bigint | null, convert?: (seed: bigint) => bigint) {
  const seen = new Set<bigint>();
  const points: { seed: bigint; amount: bigint }[] = [];
  for (const seed of seeds) {
    const raw = convert ? convert(seed) : seed;
    const amount = max !== null && raw > max ? max : raw;
    if (amount <= 0n || seen.has(amount)) continue;
    seen.add(amount);
    points.push({ seed, amount });
  }
  return points;
}

export function multipleAmounts(p: bigint, max: bigint | null) {
  return coarseAmounts([p, p * 10n, p * 100n, p * 1000n], max).map(point => point.amount);
}

/** Re-read the winner only after a whole wave. Callers own deadlines and simulation evidence. */
export async function refineAmountBatches(input: {
  lo: bigint; hi: bigint; tries: number; concurrency: number;
  evaluated: { has(amount: bigint): boolean };
  observations(): { curBest?: bigint; samples: readonly ParabolicAmountSample[] };
  shouldStop(): boolean;
  evaluate(points: bigint[]): Promise<void>;
}): Promise<void> {
  let { lo: curLo, hi: curHi, tries: remaining } = input;
  while (remaining > 0 && curHi - curLo > 1n && !input.shouldStop()) {
    const wave = selectRefinementBatch({
      curLo, curHi, count: Math.min(input.concurrency, remaining),
      evaluated: input.evaluated, ...input.observations(),
    });
    ({ curLo, curHi } = wave);
    if (wave.points.length === 0) break;
    remaining -= wave.points.length;
    await input.evaluate(wave.points);
  }
}

export async function searchSimAmounts<T>(input: {
  p: bigint;
  maxInput: bigint;
  gssMaxTries?: number;
  /** Refinement mode: "gss" preserves 1-point serial narrowing; "parallel-section"
   * batches up to `concurrency` interior points per wave around the current peak. */
  refineStrategy?: "gss" | "parallel-section";
  /** Launch [P, 10P, 100P, 1000P] in one parallel wave while still requiring P > 0 to admit candidates. */
  parallelCoarseGrid?: boolean;
  /** Optional barrier callback invoked right after Wave-1 `P` succeeds (when
   *  `parallelCoarseGrid` is false) to decide whether upper coarse & refine run. */
  afterSeed?: (seedTrial: { readonly amount: bigint; readonly profit: bigint; readonly value: T }) =>
    Promise<{ readonly expandCoarse: boolean; readonly parallelUpperCoarse?: boolean }> |
    { readonly expandCoarse: boolean; readonly parallelUpperCoarse?: boolean };
  /** Optional predicate on the coarse peak to skip interior refinement on sub-gas dust. */
  shouldRefine?: (winner: { readonly amount: bigint; readonly profit: bigint; readonly value: T }) => boolean;
  /** Bound independent full-transaction simulations, not nested quote calls. */
  concurrency?: number;
  deadlineAtMs: number;
  signal?: AbortSignal;
  /** Must cooperate with cancellation and drain owned work before settling.
   * A cancellation rejects with signal.reason; source/transport faults retain
   * their own identity even after expiry. */
  evaluate(amount: bigint, control: { signal: AbortSignal; deadlineAtMs: number }): Promise<AmountSimulation<T>>;
  /** Optional zero-timer-wait batch evaluator for multi-point coarse/refine waves
   *  (routes all points in a wave into a single shared `SolverBatchProbe` call). */
  evaluateBatch?(
    amounts: readonly bigint[],
    control: { signal: AbortSignal; deadlineAtMs: number },
  ): Promise<readonly AmountSimulation<T>[]>;
  onTrial?: (trial: SimAmountTrial<T>) => void;
}) {
  const tries = input.gssMaxTries ?? 8;
  const concurrency = input.concurrency ?? 4;
  const refineStrategy = input.refineStrategy ?? "gss";
  if (input.p <= 0n || input.maxInput < input.p || !Number.isSafeInteger(input.deadlineAtMs) ||
      !Number.isInteger(tries) || (tries !== 0 && tries < 2) || tries > 1000 ||
      (refineStrategy !== "gss" && refineStrategy !== "parallel-section") ||
      !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new Error("invalid sim amount search bounds");
  }
  const controller = new AbortController();
  const deadlineError = new Error("sim amount search deadline");
  const rejectedSeed = new Error("sim amount search seed is nonpositive");
  const prunedAfterSeed = new Error("sim amount search pruned after seed");
  const externalAbort = () => controller.abort(input.signal?.reason ?? new Error("sim amount search cancelled"));
  if (input.signal?.aborted) externalAbort();
  input.signal?.addEventListener("abort", externalAbort, { once: true });
  const expire = () => controller.abort(deadlineError);
  const timer = setTimeout(expire, Math.min(2_147_483_647, Math.max(0, input.deadlineAtMs - Date.now())));
  const check = () => {
    if (Date.now() >= input.deadlineAtMs && !controller.signal.aborted) expire();
    controller.signal.throwIfAborted();
  };
  const control = { signal: controller.signal, deadlineAtMs: input.deadlineAtMs };
  const coarse = multipleAmounts(input.p, input.maxInput);
  const cap = coarse[coarse.length - 1]!;
  const trials: SimAmountTrial<T>[] = [];
  const memo = new Map<bigint, Promise<AmountSimulation<T>>>();
  // Nonpositive executions need not be ordered: only profitable amounts refine.
  const score = (result: AmountSimulation<T>) => result.success && result.profit > 0n ? result.profit : 0n;
  let seedPassed = false;
  let best: SimAmountTrial<T> | null = null;
  const evaluate = (amount: bigint, phase: SimAmountTrial<T>["phase"]): Promise<AmountSimulation<T>> => {
    check();
    if (amount < input.p || amount > cap) throw new Error("amount outside sim search domain");
    const existing = memo.get(amount);
    if (existing) return existing;
    const work = (async () => {
      const start = performance.now();
      const result = await input.evaluate(amount, control);
      check();
      if (result.success && typeof result.profit !== "bigint") throw new Error("simulation profit is not an integer");
      const trial = { amount, phase, wallMs: performance.now() - start, result };
      trials.push(trial);
      if (score(result) > 0n && (best === null || score(result) > score(best.result) ||
          (score(result) === score(best.result) && amount < best.amount))) best = trial;
      input.onTrial?.(trial);
      if (phase === "p") {
        seedPassed = score(result) > 0n;
        // Upper coarse amounts are gated on P passing; aborting with rejectedSeed
        // exits immediately through check() without launching 10P/100P/1000P.
        if (!seedPassed) controller.abort(rejectedSeed);
      }
      return result;
    })();
    memo.set(amount, work);
    return work;
  };
  const batch = async (amounts: bigint[], phase: "coarse" | "refine") => {
    for (let i = 0; i < amounts.length; i += concurrency) {
      check();
      const slice = amounts.slice(i, i + concurrency);
      const pending: Promise<AmountSimulation<T>>[] = [];
      let launchFailure: unknown;

      if (input.evaluateBatch) {
        const uncached: bigint[] = [];
        const uncachedSeen = new Set<bigint>();
        for (const amount of slice) {
          const existing = memo.get(amount);
          if (existing) {
            pending.push(existing);
            continue;
          }
          if (uncachedSeen.has(amount)) continue;
          uncachedSeen.add(amount);
          uncached.push(amount);
        }

        if (uncached.length > 1) {
          try {
            for (const amount of uncached) {
              if (amount < input.p || amount > cap) throw new Error("amount outside sim search domain");
            }
            const resolvers: Array<(v: AmountSimulation<T>) => void> = [];
            const rejecters: Array<(err: unknown) => void> = [];
            for (const amount of uncached) {
              const pWork = new Promise<AmountSimulation<T>>((resolve, reject) => {
                resolvers.push(resolve);
                rejecters.push(reject);
              });
              memo.set(amount, pWork);
              pending.push(pWork);
              void pWork.catch((error) => controller.abort(error));
            }
            const start = performance.now();
            void input.evaluateBatch(uncached, control).then(
              (batchResults) => {
                try {
                  check();
                  if (!Array.isArray(batchResults) || batchResults.length !== uncached.length) {
                    throw new Error("batch amount evaluator returned mismatched result count");
                  }
                  const wallMs = performance.now() - start;
                  let sawNonPositiveSeed = false;
                  for (let k = 0; k < uncached.length; k++) {
                    const amount = uncached[k]!;
                    const result = batchResults[k]!;
                    if (result.success && typeof result.profit !== "bigint") {
                      throw new Error("simulation profit is not an integer");
                    }
                    const itemPhase: SimAmountTrial<T>["phase"] =
                      phase === "coarse" && amount === input.p ? "p" : phase;
                    const trial = { amount, phase: itemPhase, wallMs, result };
                    trials.push(trial);
                    if (score(result) > 0n && (best === null || score(result) > score(best.result) ||
                        (score(result) === score(best.result) && amount < best.amount))) best = trial;
                    input.onTrial?.(trial);
                    if (itemPhase === "p") {
                      seedPassed = score(result) > 0n;
                      if (!seedPassed) sawNonPositiveSeed = true;
                    }
                  }
                  if (sawNonPositiveSeed) {
                    controller.abort(rejectedSeed);
                    for (const rej of rejecters) rej(rejectedSeed);
                    return;
                  }
                  for (let k = 0; k < resolvers.length; k++) {
                    resolvers[k]!(batchResults[k]!);
                  }
                } catch (err) {
                  controller.abort(err);
                  for (const rej of rejecters) rej(err);
                }
              },
              (err) => {
                controller.abort(err);
                for (const rej of rejecters) rej(err);
              },
            );
          } catch (error) {
            launchFailure = error;
            controller.abort(error);
          }
        } else if (uncached.length === 1) {
          try {
            const amount = uncached[0]!;
            const work = evaluate(amount, phase === "coarse" && amount === input.p ? "p" : phase);
            pending.push(work);
            void work.catch((error) => controller.abort(error));
          } catch (error) {
            launchFailure = error;
            controller.abort(error);
          }
        }
      } else {
        try {
          for (const amount of slice) {
            const work = evaluate(amount, phase === "coarse" && amount === input.p ? "p" : phase);
            pending.push(work);
            // Establish ownership before the next launch can synchronously abort.
            void work.catch(error => controller.abort(error));
          }
        } catch (error) { launchFailure = error; controller.abort(error); }
      }

      const settled = await Promise.allSettled(pending);
      const errors = settled.flatMap(item => item.status === "rejected" ? [item.reason] : []);
      if (launchFailure !== undefined) errors.push(launchFailure);
      // A source fault received during drain outranks deadline cancellation.
      const fault = errors.find(error => error !== controller.signal.reason);
      if (fault !== undefined) throw fault;
      if (errors.length) throw errors[0];
    }
  };
  let status: "complete" | "p-nonpositive" | "seed-pruned" | "deadline" = "complete";
  let seedPruned = false;
  let bracket: { lo: bigint; hi: bigint } | null = null;
  try {
    const upperGrid = coarse.slice(1);
    if (input.parallelCoarseGrid && upperGrid.length > 0) {
      await batch([input.p, ...upperGrid], "coarse");
      check();
    } else {
      await batch([input.p], "coarse");
      check();
      if (seedPassed) {
        if (input.afterSeed) {
          const seedTrial = trials.find(t => t.phase === "p" && t.result.success && t.result.profit > 0n);
          if (seedTrial?.result.success) {
            const decision = await input.afterSeed({
              amount: seedTrial.amount,
              profit: seedTrial.result.profit,
              value: seedTrial.result.value,
            });
            check();
            if (!decision.expandCoarse) {
              seedPruned = true;
              controller.abort(prunedAfterSeed);
              check();
            }
          }
        }
        if (upperGrid.length > 0) {
          await batch(upperGrid, "coarse");
          check();
        }
      }
    }
    const winner = best as SimAmountTrial<T> | null;
    const refineAllowed = winner !== null && tries > 0 &&
      (input.shouldRefine === undefined || (winner.result.success && input.shouldRefine({
        amount: winner.amount, profit: winner.result.profit, value: winner.result.value,
      })));
    if (winner && refineAllowed) {
      const lo = winner.amount / 10n > input.p ? winner.amount / 10n : input.p;
      const hi = winner.amount * 10n < cap ? winner.amount * 10n : cap;
      bracket = { lo, hi };
      if (lo < hi) {
        if (refineStrategy === "parallel-section") {
          await refineAmountBatches({
            lo, hi, tries, concurrency, evaluated: memo,
            observations: () => ({
              curBest: (best as SimAmountTrial<T> | null)?.amount,
              samples: trials.map(t => ({ amount: t.amount, profit: t.result.success ? t.result.profit : 0n })),
            }),
            shouldStop: () => { check(); return false; },
            evaluate: async points => { await batch(points, "refine"); check(); },
          });
        } else {
          // Same production golden-section helper. Warm its independent first
          // pair in parallel; its subsequent reads consume the per-search memo.
          await batch([...new Set([hi - (hi - lo) * 618n / 1000n, lo + (hi - lo) * 618n / 1000n])], "refine");
          await goldenSectionMaximize(lo, hi, async amount => score(await evaluate(amount, "refine")), {
            maxTries: tries, shouldStop: () => controller.signal.aborted || Date.now() >= input.deadlineAtMs,
          });
          check();
        }
      }
    }
  } catch (error) {
    if (error === rejectedSeed) {
      input.signal?.throwIfAborted();
      status = "p-nonpositive";
    }
    else if (error === prunedAfterSeed) {
      input.signal?.throwIfAborted();
      status = "seed-pruned";
    }
    else if (error === deadlineError && !input.signal?.aborted) status = "deadline";
    else throw error;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", externalAbort);
  }
  const candidates = trials.filter(trial => seedPassed && !seedPruned && score(trial.result) > 0n).sort((a, b) =>
    score(a.result) === score(b.result) ? (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0)
      : score(a.result) > score(b.result) ? -1 : 1);
  return { status, complete: status !== "deadline", best: candidates[0] ?? null,
    candidates, trials, bracket, domain: { lo: input.p, hi: cap }, objective: "simulated-token-profit-before-gas" as const };
}
