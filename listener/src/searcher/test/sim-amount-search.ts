import assert from "node:assert/strict";
import { test } from "node:test";
import { searchSimAmounts } from "../simulator/sim-amount-search.js";

const options = () => ({ p: 10n, maxInput: 10000n, deadlineAtMs: Date.now() + 5000 });
test("four coarse points and eight refine points, scored only by actual profit", async () => {
  const seen: bigint[] = [];
  const result = await searchSimAmounts({ ...options(), evaluate: async amount => {
    seen.push(amount);
    return { success: true, profit: 2000000n - (amount - 600n) ** 2n, value: { quoteProfit: -100n } };
  } });
  assert.deepEqual(seen.slice(0, 4), [10n, 100n, 1000n, 10000n]);
  assert.equal(result.status, "complete"); assert.equal(result.trials.filter(t => t.phase === "refine").length, 8);
  assert.equal(new Set(seen).size, seen.length); assert(result.best && result.best.amount > 100n && result.best.amount < 1000n);
  assert.deepEqual(result.bracket, { lo: 100n, hi: 10000n });
});
test("nonpositive P gates coarse search: evaluate runs only once at P and 10P/100P/1000P never run", async () => {
  for (const first of [{ success: true as const, profit: 0n, value: 1 }, { success: false as const, reason: "revert" }]) {
    const seen: bigint[] = [];
    const result = await searchSimAmounts({ ...options(), evaluate: async amount => {
      seen.push(amount);
      if (amount !== 10n) throw new Error(`unexpected upper coarse launch: ${amount}`);
      await new Promise<void>(resolve => setImmediate(resolve));
      return first;
    } });
    assert.deepEqual(seen, [10n]);
    assert.equal(result.trials.length, 1);
    assert.equal(result.trials[0]?.amount, 10n);
    assert.equal(result.trials[0]?.phase, "p");
    assert.equal(result.status, "p-nonpositive");
    assert.equal(result.best, null);
    assert.deepEqual(result.candidates, []);
    assert.equal(result.bracket, null);
  }
});
test("P settles before upper coarse points launch; upper coarse points overlap and first two refine points overlap", { timeout: 8000 }, async () => {
  const issued: bigint[] = [];
  const waits = new Map<bigint, () => void>();
  const release = () => { for (const done of waits.values()) done(); waits.clear(); };
  const advance = () => new Promise<void>(resolve => setImmediate(resolve));
  const job = searchSimAmounts({ ...options(), evaluate: async amount => {
    issued.push(amount);
    await new Promise<void>(resolve => waits.set(amount, resolve));
    return { success: true, profit: 2000000n - (amount - 600n) ** 2n, value: amount };
  } });
  assert.deepEqual(issued, [10n]);
  assert.equal(waits.size, 1);
  release(); await advance();
  assert.deepEqual(issued, [10n, 100n, 1000n, 10000n]);
  assert.equal(waits.size, 3);
  release(); await advance();
  assert.equal(waits.size, 2);
  release(); await advance();
  for (let i = 0; i < 6; i++) {
    assert.equal(waits.size, 1);
    release(); await advance();
  }
  const result = await job;
  assert.equal(result.status, "complete"); assert.equal(issued.length, 12);
});
test("unresolved P hitting deadline never launches upper coarse points and admits zero candidates", async () => {
  const seen: bigint[] = [];
  const result = await searchSimAmounts({ ...options(), deadlineAtMs: Date.now() + 25, evaluate: async (amount, control) => {
    seen.push(amount);
    if (amount !== 10n) return { success: true, profit: 99n, value: amount };
    await new Promise<void>(resolve => control.signal.addEventListener("abort", () => resolve(), { once: true }));
    throw control.signal.reason;
  } });
  assert.deepEqual(seen, [10n]);
  assert.equal(result.status, "deadline");
  assert.equal(result.complete, false);
  assert.equal(result.best, null);
  assert.equal(result.trials.length, 0);
});
test("funding cap clips and deduplicates coarse amounts; no refine when disabled", async () => {
  const amounts: bigint[] = [];
  const result = await searchSimAmounts({ ...options(), maxInput: 75n, gssMaxTries: 0,
    evaluate: async amount => { amounts.push(amount); return { success: true, profit: amount, value: amount }; } });
  assert.deepEqual(amounts, [10n, 75n]); assert.equal(result.best?.amount, 75n);
});
test("independent coarse trials obey concurrency and isolate amounts", async () => {
  let active = 0, peak = 0;
  await searchSimAmounts({ ...options(), concurrency: 2, gssMaxTries: 0, evaluate: async amount => {
    peak = Math.max(peak, ++active); await new Promise(resolve => setTimeout(resolve, 5)); active--;
    return { success: true, profit: amount, value: amount };
  } });
  assert.equal(peak, 2); assert.equal(active, 0);
});
test("transport failure aborts and drains siblings instead of looking unprofitable", async () => {
  let active = 0;
  const fault = new Error("source fault");
  await assert.rejects(searchSimAmounts({ ...options(), evaluate: async (amount, control) => {
    if (amount === 10n) return { success: true, profit: 1n, value: amount };
    if (amount === 100n) throw fault;
    active++;
    await new Promise<void>(resolve => control.signal.addEventListener("abort", () => resolve(), { once: true }));
    active--; control.signal.throwIfAborted(); throw new Error("unreachable");
  } }), error => error === fault);
  assert.equal(active, 0);
});
test("deadline reports incomplete with only settled observed winners", async () => {
  const result = await searchSimAmounts({ ...options(), deadlineAtMs: Date.now() + 25,
    evaluate: async (amount, control) => {
      if (amount === 10n) return { success: true, profit: 1n, value: amount };
      await new Promise<void>(resolve => control.signal.addEventListener("abort", () => resolve(), { once: true }));
      control.signal.throwIfAborted(); throw new Error("unreachable");
    } });
  assert.equal(result.status, "deadline"); assert.equal(result.complete, false);
  assert.equal(result.best?.amount, 10n); assert.equal(result.trials.length, 1);
});
test("external cancellation is not a usable search result", async () => {
  const controller = new AbortController(); controller.abort(new Error("new head"));
  await assert.rejects(searchSimAmounts({ ...options(), signal: controller.signal,
    evaluate: async () => { throw new Error("must not run"); } }), /new head/);
});
test("cancellation during launch drains the already-issued child", async () => {
  const controller = new AbortController(); const reason = new Error("owner replaced"); let active = 0;
  await assert.rejects(searchSimAmounts({ ...options(), signal: controller.signal, evaluate: async amount => {
    if (amount === 10n) return { success: true, profit: 1n, value: amount };
    active++; controller.abort(reason);
    await new Promise(resolve => setTimeout(resolve, 10)); active--; throw reason;
  } }), error => error === reason);
  assert.equal(active, 0);
});
test("source failure after deadline is never converted to a best-so-far result", async () => {
  const fault = new Error("source attestation mismatch");
  await assert.rejects(searchSimAmounts({ ...options(), deadlineAtMs: Date.now() + 10, concurrency: 1,
    evaluate: async amount => {
      if (amount === 10n) return { success: true, profit: 1n, value: amount };
      await new Promise(resolve => setTimeout(resolve, 25)); throw fault;
    } }), error => error === fault);
});
test("late sibling fatal outranks a cooperative deadline rejection", async () => {
  const fault = new Error("protocol fault"); let active = 0;
  await assert.rejects(searchSimAmounts({ ...options(), deadlineAtMs: Date.now() + 10,
    evaluate: async (amount, control) => {
      if (amount === 10n) return { success: true, profit: 1n, value: amount };
      active++;
      if (amount === 100n) {
        await new Promise<void>(resolve => control.signal.addEventListener("abort", () => resolve(), { once: true }));
        active--; throw control.signal.reason;
      }
      await new Promise(resolve => setTimeout(resolve, 25)); active--; throw fault;
    } }), error => error === fault);
  assert.equal(active, 0);
});
test("integer tiny brackets deduplicate; state/memo never crosses searches", async () => {
  for (const profit of [1n, 5n]) {
    let calls = 0;
    const result = await searchSimAmounts({ ...options(), p: 1n, maxInput: 2n,
      evaluate: async () => { calls++; return { success: true, profit, value: null }; } });
    assert.equal(calls, 2); assert.equal(result.best?.result.success && result.best.result.profit, profit);
  }
});
test("invalid budgets and bounds fail before evaluator", async () => {
  for (const invalid of [{ p: 0n }, { maxInput: 1n }, { gssMaxTries: 1 }, { concurrency: 0 }, { refineStrategy: "unknown" }]) {
    await assert.rejects(searchSimAmounts({ ...options(), ...(invalid as any),
      evaluate: async () => { throw new Error("must not run"); } }), /invalid/);
  }
});
test("parallel-section completes 8 refine probes in 2 waves of 4 and finds peak", async () => {
  let active = 0, maxActive = 0, refineWaves = 0, currentWave = 0;
  const waveSizes: number[] = [];
  const seen: bigint[] = [];
  const result = await searchSimAmounts({
    ...options(),
    refineStrategy: "parallel-section",
    concurrency: 4,
    gssMaxTries: 8,
    evaluate: async amount => {
      seen.push(amount);
      if (++active > maxActive) maxActive = active;
      await new Promise<void>(r => setImmediate(r));
      active--;
      return { success: true, profit: 2000000n - (amount - 600n) ** 2n, value: amount };
    },
    onTrial: trial => {
      if (trial.phase === "refine") currentWave++;
    },
  });
  assert.equal(result.status, "complete");
  assert.equal(result.trials.filter(t => t.phase === "refine").length, 8);
  assert.equal(new Set(seen).size, seen.length);
  assert.equal(maxActive, 4);
  assert(result.best && result.best.amount >= 580n && result.best.amount <= 620n,
    `expected peak near 600n, got ${result.best?.amount}`);
  assert.deepEqual(result.bracket, { lo: 100n, hi: 10000n });
});
test("parallel-section respects wave count (4 per wave, 2 waves for 8 probes) and cancellation", { timeout: 8000 }, async () => {
  const issued: bigint[] = [];
  const waits = new Map<bigint, () => void>();
  const release = () => { for (const done of waits.values()) done(); waits.clear(); };
  const advance = () => new Promise<void>(resolve => setImmediate(resolve));
  const job = searchSimAmounts({
    ...options(),
    refineStrategy: "parallel-section",
    concurrency: 4,
    gssMaxTries: 8,
    evaluate: async amount => {
      issued.push(amount);
      await new Promise<void>(resolve => waits.set(amount, resolve));
      return { success: true, profit: 2000000n - (amount - 600n) ** 2n, value: amount };
    },
  });
  assert.equal(waits.size, 1);
  release(); await advance();
  assert.equal(waits.size, 3);
  release(); await advance();
  assert.equal(waits.size, 4);
  release(); await advance();
  assert.equal(waits.size, 4);
  release(); await advance();
  const result = await job;
  assert.equal(waits.size, 0);
  assert.equal(result.status, "complete");
  assert.equal(issued.length, 12);

  // External abort cancels immediately without publishing partial refine results
  const controller = new AbortController();
  const reason = new Error("abort parallel refine");
  await assert.rejects(searchSimAmounts({
    ...options(),
    refineStrategy: "parallel-section",
    signal: controller.signal,
    evaluate: async amount => {
      if (amount === 10n) return { success: true, profit: 10n, value: amount };
      controller.abort(reason);
      throw reason;
    },
  }), err => err === reason);
});
