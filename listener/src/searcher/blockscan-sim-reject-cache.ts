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

/** One logical live round. Only explicit continuation restores its denials;
 * a fresh round still starts empty. No token blacklist or retry timer. */
export class BlockScanSimRejectCache {
  private readonly revertedRoutes = new Set<string>();
  private readonly revertedPools = new Set<string>();
  private changes: { reset: boolean; routes: string[]; pools: string[] } = { reset: false, routes: [], pools: [] };
  private poolMutationVersion = 0;
  private boundPoolPredicate?: (edge: TokenEdge) => boolean;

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

  /** Isolated replay attempts and explicitly new live rounds start fresh. */
  clear(): void {
    const hadPools = this.revertedPools.size > 0;
    this.revertedRoutes.clear(); this.revertedPools.clear();
    if (hadPools) this.poolMutationVersion++;
    this.changes = { reset: true, routes: [], pools: [] };
  }
}
