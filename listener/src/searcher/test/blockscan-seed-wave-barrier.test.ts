import assert from "node:assert/strict";
import test from "node:test";
import {
  BlockScanSeedWaveBarrier,
  classifySeedWaveCandidate,
  type SeedWaveDecision,
} from "../blockscan-seed-wave-barrier.js";

test("BlockScanSeedWaveBarrier prunes non-positive and unscalable sub-gas routes", () => {
  assert.equal(
    classifySeedWaveCandidate({
      index: 0,
      candidateIndex: 0,
      pWeth: 0n,
      capWeth: 1000n,
      grossWeth: 50n,
      estimatedGasWei: 10n,
    }),
    null,
  );
  assert.equal(
    classifySeedWaveCandidate({
      index: 1,
      candidateIndex: 1,
      pWeth: 100n,
      capWeth: 1000n,
      grossWeth: 0n,
      estimatedGasWei: 10n,
    }),
    null,
  );
  // gross <= gas AND cap <= P => pruned
  assert.equal(
    classifySeedWaveCandidate({
      index: 2,
      candidateIndex: 2,
      pWeth: 100n,
      capWeth: 100n,
      grossWeth: 50n,
      estimatedGasWei: 50n,
    }),
    null,
  );
  // gross <= gas BUT cap > P => Tier 2
  const tier2 = classifySeedWaveCandidate({
    index: 3,
    candidateIndex: 3,
    pWeth: 100n,
    capWeth: 500n,
    grossWeth: 50n,
    estimatedGasWei: 100n,
  });
  assert.equal(tier2?.tier, 2);
});

test("BlockScanSeedWaveBarrier ranks Tier 1 strictly before Tier 2 using net-of-gas profit rate", async () => {
  // 4 candidates, topK = 2
  // #0: high gross rate (100/100 = 1.0) BEFORE gas, huge multi-hop gas = 90 => Tier 1 net rate = 10/100 = 0.10
  // #1: modest gross rate (60/100 = 0.60), low 2-hop gas = 20 => Tier 1 net rate = 40/100 = 0.40 (BEST!)
  // #2: sub-gas at P (gross 80 <= gas 100), huge cap 2000 = 20P => Tier 2: 80/100 - 100/2000 = 0.80 - 0.05 = +0.75
  //     Note: Tier 2 is strictly ranked AFTER Tier 1 even though +0.75 > 0.10.
  // #3: sub-gas unscalable (gross 80 <= gas 100, cap 100 <= P 100) => pruned
  const barrier = new BlockScanSeedWaveBarrier({
    expectedCount: 4,
    topK: 2,
    parallelUpperCoarse: true,
  });

  const p0 = barrier.waitForWave1Decision({
    index: 0,
    candidateIndex: 0,
    pWeth: 100n,
    capWeth: 10_000n,
    grossWeth: 100n,
    estimatedGasWei: 90n,
  });
  const p1 = barrier.waitForWave1Decision({
    index: 1,
    candidateIndex: 1,
    pWeth: 100n,
    capWeth: 10_000n,
    grossWeth: 60n,
    estimatedGasWei: 20n,
  });
  const p2 = barrier.waitForWave1Decision({
    index: 2,
    candidateIndex: 2,
    pWeth: 100n,
    capWeth: 2_000n,
    grossWeth: 80n,
    estimatedGasWei: 100n,
  });
  assert.equal(barrier.isFinalized, false);
  const p3 = barrier.waitForWave1Decision({
    index: 3,
    candidateIndex: 3,
    pWeth: 100n,
    capWeth: 100n,
    grossWeth: 80n,
    estimatedGasWei: 100n,
  });

  const [d0, d1, d2, d3] = await Promise.all([p0, p1, p2, p3]);
  assert.deepEqual(d1, { expandCoarse: true, parallelUpperCoarse: true, tier: 1, rank: 1 });
  assert.deepEqual(d0, { expandCoarse: true, parallelUpperCoarse: true, tier: 1, rank: 2 });
  assert.deepEqual(d2, { expandCoarse: false, parallelUpperCoarse: false, tier: 2, rank: 3 });
  assert.deepEqual(d3, { expandCoarse: false, parallelUpperCoarse: false, tier: "pruned", rank: null });
});

test("BlockScanSeedWaveBarrier breaks Tier 2 ties by cap-adjusted net rate min(cap, 20P)", async () => {
  // topK = 1 among three Tier 2 candidates
  // A: P=100, cap=200 (2P), gross=50, gas=100 => 50/100 - 100/200 = 0.00
  // B: P=100, cap=2000 (20P), gross=50, gas=100 => 50/100 - 100/2000 = +0.45 (wins)
  // C: P=100, cap=100_000 (>20P capped at 20P), gross=50, gas=100 => +0.45 (same as B, higher candidateIndex)
  const barrier = new BlockScanSeedWaveBarrier({ expectedCount: 3, topK: 1 });
  const results = await Promise.all([
    barrier.waitForWave1Decision({
      index: 0,
      candidateIndex: 0,
      pWeth: 100n,
      capWeth: 200n,
      grossWeth: 50n,
      estimatedGasWei: 100n,
    }),
    barrier.waitForWave1Decision({
      index: 1,
      candidateIndex: 1,
      pWeth: 100n,
      capWeth: 2_000n,
      grossWeth: 50n,
      estimatedGasWei: 100n,
    }),
    barrier.waitForWave1Decision({
      index: 2,
      candidateIndex: 2,
      pWeth: 100n,
      capWeth: 100_000n,
      grossWeth: 50n,
      estimatedGasWei: 100n,
    }),
  ]);
  assert.equal(results[0]!.expandCoarse, false);
  assert.equal(results[1]!.expandCoarse, true);
  assert.equal(results[2]!.expandCoarse, false);
});

test("BlockScanSeedWaveBarrier does not deadlock on errors, skips, duplicate settlements, flush timer, or abort", async () => {
  // 1. Mixed settlement without expansion (including idempotent duplicate mark calls)
  const b1 = new BlockScanSeedWaveBarrier({ expectedCount: 4, topK: 32 });
  const w0 = b1.waitForWave1Decision({
    index: 0,
    candidateIndex: 0,
    pWeth: 100n,
    capWeth: 1000n,
    grossWeth: 120n,
    estimatedGasWei: 50n,
  });
  b1.markSettledWithoutExpansion(1);
  b1.markSettledWithoutExpansion(1); // idempotent
  b1.markSettledWithoutExpansion(2);
  assert.equal(b1.isFinalized, false);
  b1.markSettledWithoutExpansion(3);
  assert.equal(b1.isFinalized, true);
  const d0: SeedWaveDecision = await w0;
  assert.equal(d0.expandCoarse, true);

  // 2. Bounded flush timer releases waiting candidates even if cohort never finishes,
  //    and latecomers still honor topK without blocking.
  const b2 = new BlockScanSeedWaveBarrier({
    expectedCount: 10,
    topK: 2,
    flushWaitMs: 20,
  });
  const early0 = b2.waitForWave1Decision({
    index: 0,
    candidateIndex: 0,
    pWeth: 100n,
    capWeth: 1000n,
    grossWeth: 200n,
    estimatedGasWei: 20n,
  });
  const dEarly0 = await early0;
  assert.equal(b2.isFinalized, true);
  assert.equal(dEarly0.expandCoarse, true);
  // 1 slot left in topK
  const late1 = await b2.waitForWave1Decision({
    index: 1,
    candidateIndex: 1,
    pWeth: 100n,
    capWeth: 1000n,
    grossWeth: 200n,
    estimatedGasWei: 20n,
  });
  assert.equal(late1.expandCoarse, true);
  // 0 slots left now
  const late2 = await b2.waitForWave1Decision({
    index: 2,
    candidateIndex: 2,
    pWeth: 100n,
    capWeth: 1000n,
    grossWeth: 200n,
    estimatedGasWei: 20n,
  });
  assert.equal(late2.expandCoarse, false);
  b2.dispose();

  // 3. Abort signal unblocks pending waiters immediately with expandCoarse=false
  const ac = new AbortController();
  const b3 = new BlockScanSeedWaveBarrier({
    expectedCount: 5,
    topK: 32,
    signal: ac.signal,
  });
  const wAbort = b3.waitForWave1Decision({
    index: 0,
    candidateIndex: 0,
    pWeth: 100n,
    capWeth: 1000n,
    grossWeth: 200n,
    estimatedGasWei: 20n,
  });
  ac.abort();
  const dAbort = await wAbort;
  assert.equal(dAbort.expandCoarse, false);
  assert.equal(dAbort.tier, "pruned");
});

test("BlockScanSeedWaveBarrier fastTrackTier1 immediately releases Tier-1 and pruned routes while still ranking Tier-2 for remaining topK slots", async () => {
  // 5 candidates, topK = 2, fastTrackTier1 = true
  // #0: Tier 1 (gross 150 > gas 50) -> must resolve IMMEDIATELY while cohort is still open!
  // #1: pruned (gross 0) -> must resolve IMMEDIATELY!
  // #2: Tier 2 (gross 50 <= gas 100, cap 200 -> 0.00) -> waits for Wave-1 completion
  // #3: Tier 2 (gross 50 <= gas 100, cap 2000 -> +0.45) -> waits for Wave-1 completion, wins remaining slot #2!
  // #4: settled without expansion (e.g. reverted) -> triggers finalization
  const barrier = new BlockScanSeedWaveBarrier({
    expectedCount: 5,
    topK: 2,
    parallelUpperCoarse: true,
    fastTrackTier1: true,
  });

  // Tier-1 resolves before anyone else settles!
  const d0 = await barrier.waitForWave1Decision({
    index: 0,
    candidateIndex: 0,
    pWeth: 100n,
    capWeth: 10_000n,
    grossWeth: 150n,
    estimatedGasWei: 50n,
  });
  assert.equal(barrier.isFinalized, false);
  assert.deepEqual(d0, { expandCoarse: true, parallelUpperCoarse: true, tier: 1, rank: 1 });

  // Pruned also resolves immediately without holding the worker!
  const d1 = await barrier.waitForWave1Decision({
    index: 1,
    candidateIndex: 1,
    pWeth: 100n,
    capWeth: 10_000n,
    grossWeth: 0n,
    estimatedGasWei: 50n,
  });
  assert.equal(barrier.isFinalized, false);
  assert.deepEqual(d1, { expandCoarse: false, parallelUpperCoarse: false, tier: "pruned", rank: null });

  // Tier-2 candidates wait for Wave-1 completion
  const p2 = barrier.waitForWave1Decision({
    index: 2,
    candidateIndex: 2,
    pWeth: 100n,
    capWeth: 200n,
    grossWeth: 50n,
    estimatedGasWei: 100n,
  });
  const p3 = barrier.waitForWave1Decision({
    index: 3,
    candidateIndex: 3,
    pWeth: 100n,
    capWeth: 2_000n,
    grossWeth: 50n,
    estimatedGasWei: 100n,
  });
  assert.equal(barrier.isFinalized, false);
  assert.equal(barrier.waitingCount, 2);

  // Last cohort item finishes -> barrier finalizes and grants the 1 remaining topK slot to #3!
  barrier.markSettledWithoutExpansion(4);
  assert.equal(barrier.isFinalized, true);
  const [d2, d3] = await Promise.all([p2, p3]);
  assert.equal(d3.expandCoarse, true);
  assert.equal(d3.tier, 2);
  assert.equal(d2.expandCoarse, false);
  assert.equal(d2.tier, 2);
});
