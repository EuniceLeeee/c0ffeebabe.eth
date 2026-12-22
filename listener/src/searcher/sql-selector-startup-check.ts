import assert from "node:assert/strict";
import type { TokenEdge } from "./planner/token-graph.js";
import {
  effectiveAmountReferences,
  effectiveHistoricalRankingById,
  effectiveOwnsLocalExecutionReceipt,
  effectiveRestoredPoolOrigins,
  effectiveRowAmountReference,
  effectiveRowExecutionVerified,
  type EffectiveMidSnapshot,
} from "./blockscan-effective-mid.js";

/** A completed producer table gates trading. Unreachable or reverting rows stay
 * unpriced. At least one graph-owned price must come from the actual funded
 * simulation receipt path (or, on an authenticated continuation forward catchup
 * block where 0 pools were dirty, from producer-owned carried ranking origins). */
export function assertSqlSourcePricePublication(
  effective: EffectiveMidSnapshot,
  graph: readonly TokenEdge[],
  options?: { readonly allowRestoredSearchableCarry?: boolean },
): { usable: number; currentUsable?: number } {
  assert(
    effective.complete && !!effectiveAmountReferences(effective) && effective.referenceWethInput > 0n,
    "SQL startup requires a complete producer-owned price publication",
  );
  let currentUsable = 0;
  let carriedUsable = 0;
  const allowCarry = options?.allowRestoredSearchableCarry === true;
  const ranked = allowCarry ? effectiveHistoricalRankingById(effective, graph) : undefined;
  // Require `ranked !== undefined` (`rankingState` ownership from `buildEffectiveMids`) so raw
  // un-bound `restoreEffectiveMidReplayState` disk snapshots with `poolOrigins` never pass.
  const restored = ranked !== undefined ? effectiveRestoredPoolOrigins(effective, graph) : undefined;
  for (const edge of graph) {
    const id = edge.canonicalEdgeId;
    const r = id && effective.rows.get(id);
    if (!id || !r) continue;
    if (r.status === "quoted") {
      const ref = effectiveRowAmountReference(r);
      if (
        ref &&
        r.executionVerification?.variantId &&
        effectiveOwnsLocalExecutionReceipt(effective, r) &&
        effectiveRowExecutionVerified(effective, r, edge, ref)
      ) {
        currentUsable++;
      }
    } else if (allowCarry && r.status === "missing-valuation") {
      const hint = ranked?.get(id);
      const origin = restored?.get(id);
      const validRanked =
        hint?.edge === edge &&
        typeof hint.hint.amountIn === "bigint" &&
        hint.hint.amountIn > 0n &&
        typeof hint.hint.amountOut === "bigint" &&
        hint.hint.amountOut > 0n;
      const validOrigin =
        origin?.status === "quoted" &&
        typeof origin.amountIn === "bigint" &&
        origin.amountIn > 0n &&
        typeof origin.amountOut === "bigint" &&
        origin.amountOut > 0n;
      if (validRanked || validOrigin) {
        carriedUsable++;
      }
    }
  }
  const usable = allowCarry ? currentUsable + carriedUsable : currentUsable;
  assert(usable > 0, "SQL startup has no usable funded simulation prices");
  return allowCarry ? { usable, currentUsable } : { usable };
}
