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
  const cap = input.maxInput < input.p * 1000n ? input.maxInput : input.p * 1000n;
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
      const pending: Promise<AmountSimulation<T>>[] = [];
      let launchFailure: unknown;
      try {
        for (const amount of amounts.slice(i, i + concurrency)) {
          const work = evaluate(amount, phase === "coarse" && amount === input.p ? "p" : phase);
          pending.push(work);
          // Establish ownership before the next launch can synchronously abort.
          void work.catch(error => controller.abort(error));
        }
      } catch (error) { launchFailure = error; controller.abort(error); }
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
    const upperGrid = [...new Set(
      [10n, 100n, 1000n]
        .map(x => input.p * x > cap ? cap : input.p * x)
        .filter(x => x > input.p),
    )];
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
          let curLo = lo;
          let curHi = hi;
          let remaining = tries;
          while (remaining > 0 && curHi - curLo > 1n) {
            const curBest = best as SimAmountTrial<T> | null;
            const bestInBracket = curBest && curBest.amount >= curLo && curBest.amount <= curHi
              ? curBest.amount : undefined;
            if (bestInBracket !== undefined) {
              const xs = [...new Set([curLo, curHi, ...trials
                .filter(t => t.amount >= curLo && t.amount <= curHi)
                .map(t => t.amount)])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
              const idx = xs.indexOf(bestInBracket);
              if (idx > 0) curLo = xs[idx - 1]!;
              if (idx >= 0 && idx + 1 < xs.length) curHi = xs[idx + 1]!;
            }
            const points = selectParallelSectionProbes(
              curLo,
              curHi,
              bestInBracket,
              Math.min(concurrency, remaining),
              memo,
            );
            if (points.length === 0) break;
            remaining -= points.length;
            await batch(points, "refine");
            check();
          }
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
