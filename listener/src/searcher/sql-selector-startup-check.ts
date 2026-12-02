import assert from "node:assert/strict";
import type { TokenEdge } from "./planner/token-graph.js";
import { effectiveAmountReferences,effectiveOwnsLocalExecutionReceipt,effectiveRowAmountReference,effectiveRowExecutionVerified,type EffectiveMidSnapshot } from "./blockscan-effective-mid.js";

/** A completed producer table gates trading. Unreachable or reverting rows stay
 * unpriced. At least one graph-owned price must come from the actual funded
 * simulation receipt path. */
export function assertSqlSourcePricePublication(effective:EffectiveMidSnapshot,graph:readonly TokenEdge[]):{usable:number}{
  assert(effective.complete&&!!effectiveAmountReferences(effective)&&effective.referenceWethInput>0n,
    "SQL startup requires a complete producer-owned price publication");
  let usable=0;
  for(const edge of graph){
    const id=edge.canonicalEdgeId,r=id&&effective.rows.get(id),ref=r&&effectiveRowAmountReference(r);
    if(!r||!ref||r.status!=="quoted"||!r.executionVerification?.variantId||!effectiveOwnsLocalExecutionReceipt(effective,r))continue;
    if(effectiveRowExecutionVerified(effective,r,edge,ref))usable++;
  }
  assert(usable>0,"SQL startup has no usable funded simulation prices");
  return {usable};
}
