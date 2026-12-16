import { ADDR } from "../../shared/constants/addresses.js";
import {
  coarseAmounts,
  selectRefinementBatch,
  type ParabolicAmountSample,
} from "../simulator/sim-amount-search.js";
import {
  deduplicateSolverBatchItems,
  SOLVER_BATCH_MAX_ITEMS_PER_CALL,
  type DeduplicatedSolverBatchPlan,
} from "../simulator/solver-batch-probe.js";

const WETH_LOWER = ADDR.WETH.toLowerCase();

export interface SolverCoarseGridPoint {
  readonly seedWeth: bigint;
  readonly amountInRaw: bigint;
  readonly effectiveWethAmount: bigint;
}

export interface SolverCoarseScheduleInput {
  readonly cycleIndex: number;
  readonly flashToken: string;
  readonly maxFlashAmount: bigint;
  readonly convertWethToToken?: (amountWeth: bigint) => bigint;
  readonly valueTokenInWeth?: (amountRaw: bigint) => bigint | null;
}

export interface SolverRefinementRequest {
  readonly cycleIndex: number;
  readonly bestAmountInRaw: bigint;
  readonly maxFlashAmount: bigint;
  readonly samples: readonly ParabolicAmountSample[];
  readonly count?: number;
}

export interface SolverSearchSession {
  /**
   * Builds a deduplicated, bounded coarse probe schedule for one candidate cycle using ONLY
   * algorithmic facts (never strategy/signal names) and records the raw amount grid for later refinement.
   */
  buildCoarseSchedule(input: SolverCoarseScheduleInput): readonly SolverCoarseGridPoint[];
  /** Records the exact compiled & evaluated raw amounts for a cycle (e.g. after filtering compile misses). */
  recordEvaluatedCoarseGrid(cycleIndex: number, rawAmounts: readonly bigint[]): {
    readonly sortedRawAmounts: readonly bigint[];
    readonly seedAmountRaw: bigint;
  };
  /** Returns the recorded sorted raw grid for a cycle (if any). */
  getEvaluatedCoarseGrid(cycleIndex: number): readonly bigint[] | undefined;
  /**
   * Generates the next parabolic/section refinement probe amounts for a cycle from its recorded
   * coarse grid and measured profits. Strategies control ONLY whether/when to invoke this step
   * and the probe budget (`count`), never overriding the bracket/sampling math.
   */
  selectRefinementPoints(input: SolverRefinementRequest): readonly bigint[];
  /**
   * Deduplicates intra-context batch simulation items while preserving 1-to-1 caller mapping.
   */
  deduplicateBatch<T>(
    items: readonly T[],
    keyOf: (item: T) => string,
  ): DeduplicatedSolverBatchPlan<T>;
}

/**
 * Shared Phase E solver search session owned by `execution/` so coarse amount generation,
 * deduplication, batch packing dedup, and parabolic Wave-2 refinement live in one shared
 * algorithmic module across Backrun, State-Stream, and future execution lanes.
 *
 * Source-invariance rule: accepts ONLY algorithmic facts (`coarseGridWeth`, `flashToken`,
 * `maxFlashAmount`, `samples`, `count`) — never a signal-source name.
 */
export function createSolverSearchSession(input: {
  readonly coarseGridWeth: readonly bigint[];
  readonly maxBatchItems?: number;
}): SolverSearchSession {
  const coarseGridWeth = Object.freeze([...input.coarseGridWeth]);
  const defaultBatchItems = Math.max(1, input.maxBatchItems ?? SOLVER_BATCH_MAX_ITEMS_PER_CALL);
  const rawGridByCycle = new Map<number, readonly bigint[]>();

  return Object.freeze({
    buildCoarseSchedule(req: SolverCoarseScheduleInput): readonly SolverCoarseGridPoint[] {
      const isWeth = req.flashToken.toLowerCase() === WETH_LOWER;
      const grid = coarseAmounts(
        coarseGridWeth,
        req.maxFlashAmount > 0n ? req.maxFlashAmount : null,
        isWeth ? undefined : req.convertWethToToken,
      );
      const out: SolverCoarseGridPoint[] = [];
      for (const { seed, amount } of grid) {
        const effectiveWethAmount = isWeth
          ? amount
          : (req.valueTokenInWeth?.(amount) ?? seed);
        out.push(
          Object.freeze({
            seedWeth: seed,
            amountInRaw: amount,
            effectiveWethAmount,
          }),
        );
      }
      return Object.freeze(out);
    },

    recordEvaluatedCoarseGrid(cycleIndex: number, rawAmounts: readonly bigint[]) {
      const unique = [...new Set(rawAmounts)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const frozen = Object.freeze(unique);
      rawGridByCycle.set(cycleIndex, frozen);
      return Object.freeze({
        sortedRawAmounts: frozen,
        seedAmountRaw: frozen[0] ?? 0n,
      });
    },

    getEvaluatedCoarseGrid(cycleIndex: number): readonly bigint[] | undefined {
      return rawGridByCycle.get(cycleIndex);
    },

    selectRefinementPoints(req: SolverRefinementRequest): readonly bigint[] {
      const grid = rawGridByCycle.get(req.cycleIndex) ?? [req.bestAmountInRaw];
      const index = grid.indexOf(req.bestAmountInRaw);
      const upper = index >= 0 ? (grid[index + 1] ?? req.bestAmountInRaw * 3n) : req.bestAmountInRaw * 3n;
      const lower = index > 0 ? grid[index - 1]! : req.bestAmountInRaw / 3n;
      const profitsByAmount = new Map<bigint, bigint>();
      for (const s of req.samples) {
        if (s.profit > (profitsByAmount.get(s.amount) ?? 0n)) {
          profitsByAmount.set(s.amount, s.profit);
        }
      }
      const res = selectRefinementBatch({
        curLo: lower,
        curHi: req.maxFlashAmount > 0n && upper > req.maxFlashAmount ? req.maxFlashAmount : upper,
        curBest: req.bestAmountInRaw,
        count: req.count ?? defaultBatchItems,
        evaluated: new Set(grid),
        samples: grid.map((amount) => ({ amount, profit: profitsByAmount.get(amount) ?? 0n })),
      });
      return Object.freeze(res.points);
    },

    deduplicateBatch<T>(
      items: readonly T[],
      keyOf: (item: T) => string,
    ): DeduplicatedSolverBatchPlan<T> {
      return deduplicateSolverBatchItems(items, keyOf);
    },
  });
}
