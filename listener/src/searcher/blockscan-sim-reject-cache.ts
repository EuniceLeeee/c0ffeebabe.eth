import { blockScanRouteId } from "./blockscan-route-identity.js";
import assert from "node:assert/strict";
import type { SimulationResult } from "./simulator/botvm-simulator.js";
import type { TokenEdge } from "./planner/token-graph.js";

export function simRejectPoolKey(edge: TokenEdge): string {
  return edge.instanceKey ?? JSON.stringify([
    edge.adapterId, edge.target.toLowerCase(), edge.poolId?.toLowerCase() ?? null,
  ]);
}

const poolPredicateOwner = new WeakMap<(edge: TokenEdge) => boolean, BlockScanSimRejectCache>();

/** Returns the live rejected pool-key set when `fn` was issued by `BlockScanSimRejectCache.poolPredicate()`. */
export function getRejectedPoolKeysForPredicate(
  fn: ((edge: TokenEdge) => boolean) | undefined,
): ReadonlySet<string> | undefined {
  return fn === undefined ? undefined : poolPredicateOwner.get(fn)?.poolKeysView();
}

export type PRevertAmount = { readonly amount: bigint; readonly p: bigint };

export function isPRevert(sim: SimulationResult, input: PRevertAmount): boolean {
  return input.p > 0n && input.amount === input.p && !sim.success &&
    sim.failure?.kind === "revert" && sim.failure.code === "TRANSACTION_REVERTED";
}

export interface SimRejectContinuation {
  readonly version: 1;
  readonly routes: readonly string[];
  readonly pools: readonly string[];
}

export interface OverlayBasePathWatermarkInput {
  readonly headHash: string;
  readonly basePathKey: string;
  readonly overlayAmountOut: bigint;
  readonly overlayAmountIn: bigint;
  readonly overlayEdgeId?: string;
  readonly unattributedRevert?: boolean;
}

const rateGt = (aOut: bigint, aIn: bigint, bOut: bigint, bIn: bigint): boolean =>
  aOut * bIn > bOut * aIn;

/** One logical live round. Only explicit continuation restores its denials;
 * a fresh round still starts empty. No token blacklist or retry timer. */
export class BlockScanSimRejectCache {
  private readonly revertedRoutes = new Set<string>();
  private readonly revertedPools = new Set<string>();
  private changes: { reset: boolean; routes: string[]; pools: string[] } = { reset: false, routes: [], pools: [] };
  private poolMutationVersion = 0;
  private boundPoolPredicate?: (edge: TokenEdge) => boolean;
  private ephemeralBlockHash = "";
  private readonly ephemeralRoutes = new Set<string>();
  private readonly overlayRateWatermarks = new Map<string, { maxFailedOut: bigint; maxFailedIn: bigint }>();
  private readonly perOverlayRateWatermarks = new Map<string, { maxFailedOut: bigint; maxFailedIn: bigint }>();
  private readonly unattributedRevertStrikes = new Map<
    string,
    Map<string, { maxFailedOut: bigint; maxFailedIn: bigint }>
  >();

  get poolVersion(): number { return this.poolMutationVersion; }

  poolKeysView(): ReadonlySet<string> { return this.revertedPools; }

  poolPredicate(): (edge: TokenEdge) => boolean {
    if (!this.boundPoolPredicate) {
      const fn = (edge: TokenEdge) => this.hasPool(edge);
      poolPredicateOwner.set(fn, this);
      this.boundPoolPredicate = fn;
    }
    return this.boundPoolPredicate;
  }

  takeContinuationDelta() {
    const changes = this.changes;
    this.changes = { reset: false, routes: [], pools: [] };
    return changes;
  }

  readonly rejectsOpportunity = (opportunity: { seedEdges: readonly TokenEdge[] }): boolean =>
    this.has(blockScanRouteId(opportunity.seedEdges)) || opportunity.seedEdges.some(edge => this.hasPool(edge));

  has(routeId: string): boolean { return this.revertedRoutes.has(routeId); }
  hasPool(edge: TokenEdge): boolean { return this.revertedPools.has(simRejectPoolKey(edge)); }

  exportContinuation(): SimRejectContinuation {
    return { version: 1, routes: [...this.revertedRoutes], pools: [...this.revertedPools] };
  }

  restoreContinuation(state: SimRejectContinuation, edges: readonly TokenEdge[]): void {
    assert(this.revertedRoutes.size === 0 && this.revertedPools.size === 0 && state.version === 1 &&
      Array.isArray(state.routes) && Array.isArray(state.pools), "sim rejection continuation requires an empty cache");
    const knownPools = new Set(edges.map(simRejectPoolKey));
    assert(state.routes.every(id => typeof id === "string" && id.length > 0) &&
      state.pools.every(id => typeof id === "string" && knownPools.has(id)) &&
      new Set(state.routes).size === state.routes.length && new Set(state.pools).size === state.pools.length,
    "sim rejection continuation differs from Ready");
    for (const id of state.routes) this.revertedRoutes.add(id);
    for (const id of state.pools) this.revertedPools.add(id);
    if (state.pools.length > 0) this.poolMutationVersion++;
  }

  record(routeId: string, sim: SimulationResult, input: PRevertAmount): boolean {
    // Diagnostic text and `success=false` alone are not EVM revert evidence:
    // RPC failures and non-positive (but executed) results use them too.
    if (!isPRevert(sim, input)) return false;
    if (!this.revertedRoutes.has(routeId)) this.changes.routes.push(routeId);
    this.revertedRoutes.add(routeId);
    return true;
  }

  /** Caller supplies only the uniquely attributed failed hop. */
  recordPool(edge: TokenEdge, sim: SimulationResult, input: PRevertAmount): boolean {
    if (!isPRevert(sim, input)) return false;
    const key = simRejectPoolKey(edge);
    if (!this.revertedPools.has(key)) {
      this.changes.pools.push(key);
      this.revertedPools.add(key);
      this.poolMutationVersion++;
    }
    return true;
  }

  reopenPools(edges: Iterable<TokenEdge>): number {
    let removed = 0;
    for (const edge of edges) {
      if (this.revertedPools.delete(simRejectPoolKey(edge))) removed++;
    }
    if (removed > 0) {
      this.poolMutationVersion++;
      this.changes = { reset: true, routes: [...this.revertedRoutes], pools: [...this.revertedPools] };
    }
    return removed;
  }

  /** Advances block-scoped ephemeral state ONLY. Never wipes persistent revertedRoutes/revertedPools/changes. */
  advanceBlock(headHash: string): void {
    const norm = headHash.toLowerCase();
    if (norm === this.ephemeralBlockHash) return;
    this.ephemeralRoutes.clear();
    this.overlayRateWatermarks.clear();
    this.perOverlayRateWatermarks.clear();
    this.unattributedRevertStrikes.clear();
    this.ephemeralBlockHash = norm;
  }

  hasEphemeralRoute(headHash: string, routeId: string): boolean {
    if (!headHash || headHash.toLowerCase() !== this.ephemeralBlockHash) return false;
    return this.ephemeralRoutes.has(routeId);
  }

  recordEphemeralRoute(headHash: string, routeId: string, sim: SimulationResult, input: PRevertAmount): boolean {
    if (!headHash || !isPRevert(sim, input)) return false;
    const norm = headHash.toLowerCase();
    if (this.ephemeralBlockHash === "") {
      this.ephemeralBlockHash = norm;
    } else if (norm !== this.ephemeralBlockHash) {
      return false;
    }
    this.ephemeralRoutes.add(routeId);
    return true;
  }

  /**
   * Level 1 exact BigInt rational rate watermark for a single-overlay + static-base path.
   * - Stale out-of-order block writes (`headHash !== ephemeralBlockHash` once initialized) are ignored.
   * - Executed non-positive profit (`unattributedRevert !== true`) records cross-overlay `basePathKey`
   *   immediately (1-strike exact BigInt rational max).
   * - Unattributed reverts (`unattributedRevert === true`) immediately record a per-overlay watermark
   *   (`${basePathKey}::ov=${overlayEdgeId}`) and promote to cross-overlay `basePathKey` ONLY once >=2
   *   distinct `overlayEdgeId`s revert on the same `basePathKey`, at the conservative 2nd-highest
   *   distinct failed rate (exact `min(rate1, rate2)` on 2 strikes; monotonically ratcheted on >=3).
   */
  recordOverlayBasePathFailure(input: OverlayBasePathWatermarkInput): boolean {
    const { headHash, basePathKey, overlayAmountOut, overlayAmountIn, overlayEdgeId, unattributedRevert } = input;
    if (!headHash || !basePathKey || overlayAmountIn <= 0n || overlayAmountOut <= 0n) return false;
    const norm = headHash.toLowerCase();
    if (this.ephemeralBlockHash === "") {
      this.ephemeralBlockHash = norm;
    } else if (norm !== this.ephemeralBlockHash) {
      return false;
    }

    if (unattributedRevert === true) {
      if (!overlayEdgeId) return false;
      const perKey = `${basePathKey}::ov=${overlayEdgeId}`;
      const prevPer = this.perOverlayRateWatermarks.get(perKey);
      if (!prevPer || rateGt(overlayAmountOut, overlayAmountIn, prevPer.maxFailedOut, prevPer.maxFailedIn)) {
        this.perOverlayRateWatermarks.set(perKey, {
          maxFailedOut: overlayAmountOut,
          maxFailedIn: overlayAmountIn,
        });
      }
      let strikes = this.unattributedRevertStrikes.get(basePathKey);
      if (!strikes) {
        strikes = new Map();
        this.unattributedRevertStrikes.set(basePathKey, strikes);
      }
      const prevStrike = strikes.get(overlayEdgeId);
      if (!prevStrike || rateGt(overlayAmountOut, overlayAmountIn, prevStrike.maxFailedOut, prevStrike.maxFailedIn)) {
        strikes.set(overlayEdgeId, {
          maxFailedOut: overlayAmountOut,
          maxFailedIn: overlayAmountIn,
        });
      }
      if (strikes.size >= 2) {
        let top1: { maxFailedOut: bigint; maxFailedIn: bigint } | undefined;
        let top2: { maxFailedOut: bigint; maxFailedIn: bigint } | undefined;
        for (const entry of strikes.values()) {
          if (!top1 || rateGt(entry.maxFailedOut, entry.maxFailedIn, top1.maxFailedOut, top1.maxFailedIn)) {
            top2 = top1;
            top1 = entry;
          } else if (!top2 || rateGt(entry.maxFailedOut, entry.maxFailedIn, top2.maxFailedOut, top2.maxFailedIn)) {
            top2 = entry;
          }
        }
        if (top2) {
          const prevCross = this.overlayRateWatermarks.get(basePathKey);
          if (!prevCross || rateGt(top2.maxFailedOut, top2.maxFailedIn, prevCross.maxFailedOut, prevCross.maxFailedIn)) {
            this.overlayRateWatermarks.set(basePathKey, {
              maxFailedOut: top2.maxFailedOut,
              maxFailedIn: top2.maxFailedIn,
            });
          }
        }
      }
      return true;
    }

    const prev = this.overlayRateWatermarks.get(basePathKey);
    if (!prev || rateGt(overlayAmountOut, overlayAmountIn, prev.maxFailedOut, prev.maxFailedIn)) {
      this.overlayRateWatermarks.set(basePathKey, {
        maxFailedOut: overlayAmountOut,
        maxFailedIn: overlayAmountIn,
      });
    }
    return true;
  }

  /**
   * Returns true iff EITHER the cross-overlay `basePathKey` watermark OR (when `overlayEdgeId` is supplied)
   * the per-overlay watermark covers `(overlayAmountOut, overlayAmountIn)` in `headHash`
   * (`overlayAmountOut * maxFailedIn <= maxFailedOut * overlayAmountIn`). Even +1 wei better returns false.
   */
  isOverlayBasePathWatermarked(input: OverlayBasePathWatermarkInput): boolean {
    const { headHash, basePathKey, overlayAmountOut, overlayAmountIn, overlayEdgeId } = input;
    if (!headHash || headHash.toLowerCase() !== this.ephemeralBlockHash) return false;
    if (!basePathKey || overlayAmountIn <= 0n || overlayAmountOut <= 0n) return false;
    const cross = this.overlayRateWatermarks.get(basePathKey);
    if (cross && overlayAmountOut * cross.maxFailedIn <= cross.maxFailedOut * overlayAmountIn) {
      return true;
    }
    if (overlayEdgeId) {
      const per = this.perOverlayRateWatermarks.get(`${basePathKey}::ov=${overlayEdgeId}`);
      if (per && overlayAmountOut * per.maxFailedIn <= per.maxFailedOut * overlayAmountIn) {
        return true;
      }
    }
    return false;
  }

  /** Isolated replay attempts and explicitly new live rounds start fresh. */
  clear(): void {
    const hadPools = this.revertedPools.size > 0;
    this.revertedRoutes.clear(); this.revertedPools.clear();
    this.ephemeralBlockHash = "";
    this.ephemeralRoutes.clear();
    this.overlayRateWatermarks.clear();
    this.perOverlayRateWatermarks.clear();
    this.unattributedRevertStrikes.clear();
    if (hadPools) this.poolMutationVersion++;
    this.changes = { reset: true, routes: [], pools: [] };
  }
}
