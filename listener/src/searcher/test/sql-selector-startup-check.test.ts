import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { sqlSelectorModules } from "../sql-edge-live-producer.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import { assertSqlSourcePricePublication } from "../sql-selector-startup-check.js";
import { prepareSqlStartupPriceInputs } from "../sql-startup-price-input.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import {
  buildEffectiveMids,
  effectiveExecutionReceiptHash,
  exportEffectiveMidReplayState,
  restoreEffectiveMidReplayState,
  type EffectiveMidRow,
} from "../blockscan-effective-mid.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { ADDR } from "../../shared/constants/addresses.js";

const addr = (digit: string) => "0x" + digit.repeat(40);
const sha = (d: string) => "0x" + d.repeat(64);
const src = { number: 600, generation: 100, hash: sha("1") };
const actors = { executor: addr("7"), transactionOrigin: addr("8") };
const a = ADDR.WETH.toLowerCase();
const b = addr("d");
const pool = addr("3");

function row(at = pool, selector = "0x128acb08"): SqlPriceEdge {
  const d = sqlSelectorModules.get(selector)!.definition;
  assert(d.domain === "swap" || d.domain === "protocol");
  const keys = compileSqlExecutionParamPlan(d).recipes.map(({ index, requirements }) => ({
    index,
    observed: requirements
      .filter((r) => r.sources.some((s) => s.kind === "direction-asset"))
      .map((r) => ({
        key: r.key,
        kind: "direction-asset" as const,
        value: r.key === "descriptor.token0" ? a : b,
      })),
    missing: requirements
      .filter((r) => !r.sources.some((s) => ["runtime", "edge", "fixed", "direction-asset"].includes(s.kind)))
      .map((r) => r.key),
  }));
  const edge = {
    chainId: 1 as const,
    selector,
    poolAddress: at,
    tokenIn: a,
    tokenInId: null,
    tokenOut: b,
    tokenOutId: null,
    poolId: null,
    poolNamespace: null,
    executionParamEvidence: {
      consensus: "uniform" as const,
      definitionSha256: createHash("sha256").update(JSON.stringify(d)).digest("hex"),
      txHash: sha("2"),
      callPath: "0",
      innerSwapPath: null,
      recipes: keys,
    },
  };
  return { ...edge, candidateInstanceKey: sqlDirectionId(edge) };
}

test("assertSqlSourcePricePublication requires a complete producer-owned usable price publication", async () => {
  const sql = row();
  const key = sql.candidateInstanceKey;
  const { markets } = await prepareSqlStartupPriceInputs({ edges: [sql], source: src, ...actors });
  const market = markets.get(key);
  assert(market && market.variants.size > 0);
  const variantId = [...market.variants.keys()][0]!;
  const edge: TokenEdge = Object.freeze({
    instanceKey: key,
    canonicalEdgeId: key as TokenEdge["canonicalEdgeId"],
    adapterId: "fixture",
    target: pool,
    slotKind: "swap",
    tokenIn: a,
    tokenOut: b,
    edgeKind: "swap",
    leavesStandingPosition: false,
    executionVerification: "startup-simulation",
  });
  const frozenEdges = Object.freeze([edge]);
  const effective = await buildEffectiveMids({
    pricing: {
      sourceBlock: src.number,
      sourceBlockHash: src.hash,
      generation: src.generation,
      graph: { edges: frozenEdges },
      coverage: { resolvedEdgeKeys: [key] },
      mids: new Map(),
      pricingStateKeyByEdgeKey: new Map([[key, "pool"]]),
    },
    weth: a,
    fixedWethInput: 100n,
    maxInputPathHops: 4,
    gasCostWei: null,
    enumerationSpreadBps: 0,
    control: {},
    concurrency: 1,
    quote: async (q) => {
      const receipt: EffectiveMidRow = {
        edgeId: key,
        instanceKey: key,
        tokenIn: a,
        tokenOut: b,
        quotedAt: src,
        status: "quoted",
        amountIn: q.amountIn,
        amountSpent: q.amountIn,
        amountOut: 2n * q.amountIn,
        effectiveMid: 2,
        pricingMethod: "startup-simulation",
      };
      const proof = {
        kind: "startup-simulation" as const,
        variantId,
        targetBlock: src.number + 1,
        scriptHash: sha("4"),
        receiptHash: effectiveExecutionReceiptHash(receipt, { amountIn: q.amountIn, path: [] }, 4, src.number + 1, sha("4"), variantId),
      };
      return {
        source: src,
        amountIn: q.amountIn,
        amountOut: 2n * q.amountIn,
        amountSpent: q.amountIn,
        pricingMethod: "startup-simulation",
        executionVerification: proof,
      };
    },
  });

  assert.deepEqual(assertSqlSourcePricePublication(effective, [edge]), { usable: 1 });
  assert.throws(() => assertSqlSourcePricePublication({ ...effective, complete: false }, [edge]), /complete producer-owned/);
  assert.throws(
    () => assertSqlSourcePricePublication(effective, [{ ...edge, canonicalEdgeId: "missing" as TokenEdge["canonicalEdgeId"], instanceKey: "missing" }]),
    /no usable funded simulation prices/,
  );

  const disk = structuredClone(effective);
  const lineage = structuredClone(exportEffectiveMidReplayState(effective));
  restoreEffectiveMidReplayState(disk, lineage, [edge], a);
  assert.throws(() => assertSqlSourcePricePublication(disk, [edge]), /complete producer-owned|no usable funded simulation prices/);

  // Forward `poolPlan` catchup onto an untouched/empty block (`shouldRefresh: () => false`):
  // `effectiveMids.rows` resets the clean untouched edge to `"missing-valuation"` while preserving
  // producer-owned `historical-ranking-only` carry in `rankingState`. Cold-start mode MUST reject,
  // whereas authenticated continuation catchup (`allowRestoredSearchableCarry: true`) MUST succeed
  // with `{ usable: 1, currentUsable: 0 }` and still fail closed on unverified disk clones.
  const srcNext = { number: src.number + 1, generation: src.generation + 1, hash: sha("9") };
  const emptyCatchupEffective = await buildEffectiveMids({
    pricing: {
      sourceBlock: srcNext.number,
      sourceBlockHash: srcNext.hash,
      generation: srcNext.generation,
      graph: { edges: frozenEdges },
      coverage: { resolvedEdgeKeys: [key] },
      mids: new Map(),
      pricingStateKeyByEdgeKey: new Map([[key, "pool"]]),
    },
    previous: effective,
    touchedStateKeys: new Set<string>(),
    poolPriceRefreshPlan: {
      shouldRefresh: () => false,
    },
    weth: a,
    fixedWethInput: 100n,
    maxInputPathHops: 4,
    gasCostWei: null,
    enumerationSpreadBps: 0,
    control: {},
    concurrency: 1,
    quote: async () => {
      throw new Error("untouched pool must not be re-quoted on empty catchup block");
    },
  });
  assert.equal(emptyCatchupEffective.rows.get(key)?.status, "missing-valuation");
  assert.throws(
    () => assertSqlSourcePricePublication(emptyCatchupEffective, frozenEdges),
    /no usable funded simulation prices/,
  );
  assert.deepEqual(
    assertSqlSourcePricePublication(emptyCatchupEffective, frozenEdges, {
      allowRestoredSearchableCarry: true,
    }),
    { usable: 1, currentUsable: 0 },
  );
  assert.throws(
    () =>
      assertSqlSourcePricePublication(disk, frozenEdges, {
        allowRestoredSearchableCarry: true,
      }),
    /complete producer-owned|no usable funded simulation prices/,
  );
});
