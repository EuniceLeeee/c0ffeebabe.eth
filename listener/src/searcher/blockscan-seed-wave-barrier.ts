/**
 * Coordinated Wave-1 (`P`) barrier for blockscan solver candidate ranking.
 *
 * When enabled, solver candidates evaluate `P` first and pause at `afterSeed`
 * until every candidate in the Wave-1 cohort has either reported its `P`
 * outcome or settled without expansion (or until the bounded Wave-1 flush
 * timer fires). Eligible candidates are then ranked by exact 2-tier effective
 * net-of-gas profit rate and only the top `topK` (default 32) advance to
 * `[10P, 100P, 1000P]` coarse expansion and parallel section refinement.
 */

export interface SeedWaveCandidate {
  /** Zero-based cohort index in `[0, expectedCount)`. */
  readonly index: number;
  /** Original enumeration order candidate index (used as deterministic tie-breaker). */
  readonly candidateIndex: number;
  /** Seed amount `P` normalized into WETH wei (must be > 0n to rank). */
  readonly pWeth: bigint;
  /** Maximum flash/input amount cap normalized into WETH wei. */
  readonly capWeth: bigint;
  /** Simulated gross profit at `P` (before gas) normalized into WETH wei. */
  readonly grossWeth: bigint;
  /** Estimated gas cost at `P` in wei, or null when gas pricing is unavailable. */
  readonly estimatedGasWei: bigint | null;
}

export interface SeedWaveDecision {
  /** True when the candidate won a Top-K slot and should expand upper coarse points. */
  readonly expandCoarse: boolean;
  /** True when upper coarse points `[10P, 100P, 1000P]` should execute concurrently. */
  readonly parallelUpperCoarse: boolean;
  /** Ranking tier assigned by the barrier (`1` = net positive at P, `2` = scalable sub-gas, `pruned` = dropped). */
  readonly tier: 1 | 2 | "pruned";
  /** 1-based rank among eligible candidates when admitted/considered, otherwise null. */
  readonly rank: number | null;
}

export interface BlockScanSeedWaveBarrierOptions {
  /** Number of cohort items (`index` in `0..expectedCount - 1`) sharing this Wave-1 barrier. */
  readonly expectedCount: number;
  /** Maximum number of winners promoted from Wave 1 into upper coarse expansion. */
  readonly topK: number;
  /** Whether admitted winners should evaluate `[10P, 100P, 1000P]` in parallel. */
  readonly parallelUpperCoarse?: boolean;
  /** Optional bounded timeout (ms) after which waiting Wave-1 candidates flush even if stragglers remain. */
  readonly flushWaitMs?: number;
  /** Optional abort signal releasing all waiting candidates cleanly with `expandCoarse: false`. */
  readonly signal?: AbortSignal;
  /**
   * When true, Tier-1 candidates (`grossWeth > estimatedGasWei` at `P`) immediately
   * reserve a Top-K slot and launch upper coarse expansion without waiting for
   * remaining Wave-1 stragglers, while Tier-2 candidates still wait and rank for
   * all remaining Top-K slots. Lossless whenever <= topK Tier-1 routes occur.
   */
  readonly fastTrackTier1?: boolean;
}

interface RankedEntry {
  readonly candidate: SeedWaveCandidate;
  readonly tier: 1 | 2;
  readonly scoreNum: bigint;
  readonly scoreDen: bigint;
  readonly netAtPWeth: bigint;
}

interface PendingWaiter {
  readonly candidate: SeedWaveCandidate;
  readonly resolve: (decision: SeedWaveDecision) => void;
}

function effectiveGasWei(estimatedGasWei: bigint | null): bigint {
  return estimatedGasWei !== null && estimatedGasWei > 0n ? estimatedGasWei : 0n;
}

/**
 * Classifies a Wave-1 `P` result into:
 * - `"pruned"`: non-positive gross, non-positive `P`, or unscalable sub-gas (`gross <= gas && cap <= P`)
 * - `Tier 1`: `gross > gas`, exact score `(gross - gas) / P`
 * - `Tier 2`: `0 < gross <= gas && cap > P`, exact score `gross / P - gas / min(cap, 20P)`
 */
export function classifySeedWaveCandidate(candidate: SeedWaveCandidate): RankedEntry | null {
  const { pWeth, capWeth, grossWeth } = candidate;
  if (pWeth <= 0n || grossWeth <= 0n) {
    return null;
  }
  const gasWeth = effectiveGasWei(candidate.estimatedGasWei);
  const netAtPWeth = grossWeth - gasWeth;
  if (netAtPWeth > 0n) {
    return {
      candidate,
      tier: 1,
      scoreNum: netAtPWeth,
      scoreDen: pWeth,
      netAtPWeth,
    };
  }
  // Sub-gas at P: only keep if there is room to scale past P (`cap > P`).
  if (capWeth <= pWeth) {
    return null;
  }
  const cap20P = pWeth * 20n;
  const effectiveCap = capWeth < cap20P ? capWeth : cap20P;
  // gross / P - gas / effectiveCap = (gross * effectiveCap - gas * P) / (P * effectiveCap)
  return {
    candidate,
    tier: 2,
    scoreNum: grossWeth * effectiveCap - gasWeth * pWeth,
    scoreDen: pWeth * effectiveCap,
    netAtPWeth,
  };
}

/**
 * Deterministic comparator ordering Tier 1 strictly above Tier 2, then exact
 * rational descending (`scoreNum / scoreDen`), net profit at `P` descending,
 * gross profit descending, and `candidateIndex` ascending.
 */
export function compareRankedSeedEntries(a: RankedEntry, b: RankedEntry): number {
  if (a.tier !== b.tier) {
    return a.tier - b.tier;
  }
  const lhs = a.scoreNum * b.scoreDen;
  const rhs = b.scoreNum * a.scoreDen;
  if (lhs !== rhs) {
    return lhs > rhs ? -1 : 1;
  }
  if (a.netAtPWeth !== b.netAtPWeth) {
    return a.netAtPWeth > b.netAtPWeth ? -1 : 1;
  }
  if (a.candidate.grossWeth !== b.candidate.grossWeth) {
    return a.candidate.grossWeth > b.candidate.grossWeth ? -1 : 1;
  }
  return a.candidate.candidateIndex - b.candidate.candidateIndex;
}

export class BlockScanSeedWaveBarrier {
  private readonly expectedCount: number;
  private readonly topK: number;
  private readonly parallelUpperCoarse: boolean;
  private readonly fastTrackTier1: boolean;
  private readonly signal: AbortSignal | undefined;

  private readonly settledIndices = new Set<number>();
  private readonly waiters = new Map<number, PendingWaiter>();
  private finalized = false;
  private aborted = false;
  private admittedCount = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private abortHandler: (() => void) | undefined;

  constructor(options: BlockScanSeedWaveBarrierOptions) {
    this.expectedCount = Math.max(0, Math.floor(options.expectedCount));
    this.topK = Math.max(0, Math.floor(options.topK));
    this.parallelUpperCoarse = options.parallelUpperCoarse ?? true;
    this.fastTrackTier1 = options.fastTrackTier1 ?? false;
    this.signal = options.signal;

    if (this.signal?.aborted) {
      this.aborted = true;
      this.finalized = true;
      return;
    }

    if (this.expectedCount === 0) {
      this.finalized = true;
      return;
    }

    if (this.signal) {
      this.abortHandler = () => {
        this.abort();
      };
      this.signal.addEventListener("abort", this.abortHandler, { once: true });
    }

    if (
      options.flushWaitMs !== undefined &&
      Number.isFinite(options.flushWaitMs) &&
      options.flushWaitMs >= 0
    ) {
      this.flushTimer = setTimeout(() => {
        this.flush();
      }, Math.floor(options.flushWaitMs));
      this.flushTimer.unref?.();
    }
  }

  /** Number of cohort items currently paused waiting for Wave-1 ranking. */
  get waitingCount(): number {
    return this.waiters.size;
  }

  /** Total number of unique cohort items that either arrived or settled without expansion. */
  get settledCount(): number {
    return this.settledIndices.size;
  }

  /** True once Wave-1 selection has flushed (either full cohort, timeout, or abort). */
  get isFinalized(): boolean {
    return this.finalized;
  }

  /**
   * Records that cohort index `index` settled before or without reaching
   * `afterSeed` (e.g., failed quote, reverted at `P`, skipped, cancelled, or error).
   * Safe to call redundantly (including from a `finally` block).
   */
  markSettledWithoutExpansion(index: number): void {
    if (this.finalized || this.settledIndices.has(index)) {
      return;
    }
    this.settledIndices.add(index);
    this.maybeFinalizeIfComplete();
  }

  /**
   * Registers a Wave-1 `P` candidate and waits until either all cohort items settle,
   * the flush timer expires, or the abort signal fires.
   */
  waitForWave1Decision(candidate: SeedWaveCandidate): Promise<SeedWaveDecision> {
    if (this.aborted || this.signal?.aborted) {
      this.aborted = true;
      this.finalized = true;
      this.settledIndices.add(candidate.index);
      return Promise.resolve({
        expandCoarse: false,
        parallelUpperCoarse: false,
        tier: "pruned",
        rank: null,
      });
    }

    if (this.finalized) {
      this.settledIndices.add(candidate.index);
      return Promise.resolve(this.resolveLateCandidate(candidate));
    }

    if (this.fastTrackTier1) {
      const classified = classifySeedWaveCandidate(candidate);
      if (classified === null) {
        this.settledIndices.add(candidate.index);
        this.maybeFinalizeIfComplete();
        return Promise.resolve({
          expandCoarse: false,
          parallelUpperCoarse: false,
          tier: "pruned",
          rank: null,
        });
      }
      if (classified.tier === 1 && this.admittedCount < this.topK) {
        this.admittedCount += 1;
        const rank = this.admittedCount;
        this.settledIndices.add(candidate.index);
        this.maybeFinalizeIfComplete();
        return Promise.resolve({
          expandCoarse: true,
          parallelUpperCoarse: this.parallelUpperCoarse,
          tier: 1,
          rank,
        });
      }
    }

    this.settledIndices.add(candidate.index);
    return new Promise<SeedWaveDecision>((resolve) => {
      this.waiters.set(candidate.index, { candidate, resolve });
      this.maybeFinalizeIfComplete();
    });
  }

  /** Forces Wave-1 decision release for all currently waiting candidates. */
  flush(): void {
    if (this.finalized) {
      return;
    }
    this.finalize();
  }

  /** Releases all resources (timers, listeners) and unblocks any remaining waiters safely. */
  dispose(): void {
    this.cleanupListeners();
    if (!this.finalized) {
      this.finalize();
    }
  }

  private abort(): void {
    this.aborted = true;
    this.cleanupListeners();
    if (this.finalized) {
      return;
    }
    this.finalized = true;
    const pending = Array.from(this.waiters.values());
    this.waiters.clear();
    for (const waiter of pending) {
      waiter.resolve({
        expandCoarse: false,
        parallelUpperCoarse: false,
        tier: "pruned",
        rank: null,
      });
    }
  }

  private maybeFinalizeIfComplete(): void {
    if (!this.finalized && this.settledIndices.size >= this.expectedCount) {
      this.finalize();
    }
  }

  private finalize(): void {
    if (this.finalized) {
      return;
    }
    this.finalized = true;
    this.cleanupListeners();

    if (this.aborted || this.signal?.aborted) {
      this.aborted = true;
      const pending = Array.from(this.waiters.values());
      this.waiters.clear();
      for (const waiter of pending) {
        waiter.resolve({
          expandCoarse: false,
          parallelUpperCoarse: false,
          tier: "pruned",
          rank: null,
        });
      }
      return;
    }

    const pendingEntries = Array.from(this.waiters.entries());
    this.waiters.clear();

    const ranked: RankedEntry[] = [];
    const decisions = new Map<number, SeedWaveDecision>();

    for (const [index, waiter] of pendingEntries) {
      const classified = classifySeedWaveCandidate(waiter.candidate);
      if (classified === null) {
        decisions.set(index, {
          expandCoarse: false,
          parallelUpperCoarse: false,
          tier: "pruned",
          rank: null,
        });
      } else {
        ranked.push(classified);
      }
    }

    ranked.sort(compareRankedSeedEntries);

    for (let i = 0; i < ranked.length; i += 1) {
      const entry = ranked[i]!;
      const rank = i + 1;
      const expandCoarse = this.admittedCount < this.topK;
      if (expandCoarse) {
        this.admittedCount += 1;
      }
      decisions.set(entry.candidate.index, {
        expandCoarse,
        parallelUpperCoarse: expandCoarse && this.parallelUpperCoarse,
        tier: entry.tier,
        rank,
      });
    }

    for (const [index, waiter] of pendingEntries) {
      waiter.resolve(
        decisions.get(index) ?? {
          expandCoarse: false,
          parallelUpperCoarse: false,
          tier: "pruned",
          rank: null,
        },
      );
    }
  }

  private resolveLateCandidate(candidate: SeedWaveCandidate): SeedWaveDecision {
    const classified = classifySeedWaveCandidate(candidate);
    if (classified === null) {
      return {
        expandCoarse: false,
        parallelUpperCoarse: false,
        tier: "pruned",
        rank: null,
      };
    }
    const expandCoarse = !this.aborted && !this.signal?.aborted && this.admittedCount < this.topK;
    if (expandCoarse) {
      this.admittedCount += 1;
    }
    return {
      expandCoarse,
      parallelUpperCoarse: expandCoarse && this.parallelUpperCoarse,
      tier: classified.tier,
      rank: expandCoarse ? this.admittedCount : null,
    };
  }

  private cleanupListeners(): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.signal && this.abortHandler) {
      this.signal.removeEventListener("abort", this.abortHandler);
      this.abortHandler = undefined;
    }
  }
}
