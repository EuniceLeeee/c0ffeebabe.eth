import type { BlockTouchedStateKeyResolver } from "./blockscan-touched-state.js";
import type { LoadedTouchBindingsTable } from "./parquet-edge-touch-bindings.js";
import {
  PoolLegRefreshIndex,
  observePoolLegRefresh,
  publishedPoolLegIndex,
  touchedPoolKey,
  type PoolActivityRule,
  type PoolLegBinding,
  type PoolLogScopes,
} from "./pool-leg-refresh.js";
import { buildSqlRuntimeRefreshBindings, sqlSelectorModules } from "./sql-edge-live-producer.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import { isCapableSqlSourceTemplateLeg, isEnabledSqlExecutionLeg } from "./sql-execution-selectors.js";
import type { SqlExtraPoolTouch } from "./strict-production-runtime-session.js";
import { productionPoolLogScopes } from "./venues/production-pool-log-scopes.js";
import { selectorExecutionResourceKey } from "./venues/selector-execution-keys.js";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";

const isNonZeroAddress = (s: unknown): s is string =>
  typeof s === "string" && /^0x[0-9a-f]{40}$/i.test(s) && !/^0x0{40}$/i.test(s);

export interface SqlPoolLegResolverActivityInput {
  readonly edges: readonly SqlPriceEdge[];
  readonly primaryPoolActivity: ReadonlyMap<string, PoolActivityRule>;
  readonly extraPoolTouches?: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  readonly poolLogScopes: PoolLogScopes;
}

export interface SqlPoolLegResolverOutput {
  readonly primaryIndex: PoolLegRefreshIndex;
  readonly extraIndex: PoolLegRefreshIndex | null;
  readonly resolver: BlockTouchedStateKeyResolver;
}

/**
 * Pure builder constructing the production-identical `#poolLegs` (`publishedPoolLegIndex`)
 * and `#extraSqlPoolLegs` (`PoolLegRefreshIndex(..., false)`) refresh indexes and returning
 * a `BlockTouchedStateKeyResolver`-compatible function that merges primary + extra hits and
 * reports merged `directLegIds` / `fallbackLegIds` via `countHit` so unscoped singleton
 * managers never fan out in `classifyVictimLogs`.
 */
export function buildSqlPoolLegResolverFromActivity(
  input: SqlPoolLegResolverActivityInput,
): SqlPoolLegResolverOutput {
  const primaryBindings: PoolLegBinding[] = [];
  const extraBindings: PoolLegBinding[] = [];

  for (const e of input.edges) {
    const id = e.candidateInstanceKey;
    const targetAddr = e.poolAddress.toLowerCase();
    const stateKey = selectorExecutionResourceKey({
      chainId: e.chainId ?? 1,
      target: targetAddr,
      ...(e.poolId === null
        ? {}
        : {
            poolId: e.poolId,
            ...(e.poolNamespace === null ? {} : { poolNamespace: e.poolNamespace }),
          }),
    });
    const activity = input.primaryPoolActivity.get(id);
    primaryBindings.push({
      legId: id,
      stateKey,
      poolAddress: targetAddr,
      poolId: e.poolId,
      activity,
    });

    const physKey = touchedPoolKey(targetAddr, e.poolId);
    const seenExtra = new Set<string>([physKey]);
    for (const extra of input.extraPoolTouches?.get(id) ?? []) {
      const addr = extra.poolAddress.toLowerCase();
      if (!isNonZeroAddress(addr)) continue;
      const eKey = touchedPoolKey(addr, extra.poolId ?? null);
      if (seenExtra.has(eKey)) continue;
      seenExtra.add(eKey);
      const effActivity =
        extra.poolId != null
          ? extra.activity ?? { on: ["pool-id-event"], assets: [] }
          : extra.activity;
      extraBindings.push({
        legId: id,
        stateKey,
        poolAddress: addr,
        poolId: extra.poolId ?? null,
        poolNamespace: extra.poolNamespace ?? null,
        activity: effActivity,
      });
    }
  }

  const primaryIndex = publishedPoolLegIndex(primaryBindings);
  const extraIndex = extraBindings.length > 0 ? new PoolLegRefreshIndex(extraBindings, false) : null;

  const resolver: BlockTouchedStateKeyResolver = Object.freeze((observation, _block, countHit, physicalHit) => {
    const pool = observePoolLegRefresh(primaryIndex, observation, input.poolLogScopes);
    const extra = extraIndex ? observePoolLegRefresh(extraIndex, observation, input.poolLogScopes) : undefined;
    const hitLegIds = extra?.legIds.length ? [...new Set([...pool.legIds, ...extra.legIds])] : pool.legIds;
    const hitPoolKeys = extra?.touchedPoolKeys.length
      ? [...new Set([...pool.touchedPoolKeys, ...extra.touchedPoolKeys])]
      : pool.touchedPoolKeys;
    physicalHit?.(hitLegIds, hitPoolKeys);
    if (countHit) {
      if (
        !extra ||
        (!extra.directPools.length &&
          !extra.directLegIds.length &&
          !extra.fallbackLegIds.length &&
          !extra.fallbackManagers.length)
      ) {
        countHit(pool);
      } else {
        const poolMap = new Map<string, { poolAddress: string; poolId?: string }>();
        for (const p of pool.directPools) poolMap.set(touchedPoolKey(p.poolAddress, p.poolId), p);
        for (const p of extra.directPools) poolMap.set(touchedPoolKey(p.poolAddress, p.poolId), p);
        countHit({
          directPools: [...poolMap.values()],
          directLegIds: [...new Set([...pool.directLegIds, ...extra.directLegIds])],
          fallbackLegIds: [...new Set([...pool.fallbackLegIds, ...extra.fallbackLegIds])],
          fallbackManagers: [...new Set([...pool.fallbackManagers, ...extra.fallbackManagers])],
        });
      }
    }
    return hitLegIds;
  });

  return { primaryIndex, extraIndex, resolver };
}

export interface BuildSqlPoolLegResolverInput {
  readonly edges: readonly SqlPriceEdge[];
  readonly touchBindings?: LoadedTouchBindingsTable;
  readonly poolLogScopes?: PoolLogScopes;
  readonly admitCandidateSelectors?: boolean;
  readonly selectorDefinitionsOverride?: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
}

/**
 * Pure builder from Ready SQL edges + optional verified touch bindings + `poolLogScopes`.
 * Filters out quarantined edges and unenabled conversion legs identically to the SQL live producer.
 */
export function buildSqlPoolLegResolver(
  input: BuildSqlPoolLegResolverInput,
): SqlPoolLegResolverOutput {
  const checkLeg = input.admitCandidateSelectors ? isCapableSqlSourceTemplateLeg : isEnabledSqlExecutionLeg;
  const activeEdges = input.edges.filter((edge) => {
    if (input.touchBindings?.quarantinedEdgeKeys.has(edge.candidateInstanceKey)) return false;
    const sel = edge.selector.toLowerCase();
    const override = input.selectorDefinitionsOverride?.get(sel);
    if (override) return (override.domain as string) !== "funding";
    const mod = sqlSelectorModules.get(sel);
    return Boolean(mod && mod.definition.domain !== "funding" && checkLeg(mod));
  });
  const { sqlPoolActivity, finalExtraPoolTouches } = buildSqlRuntimeRefreshBindings({
    edges: activeEdges,
    admitCandidateSelectors: input.admitCandidateSelectors,
    selectorDefinitionsOverride: input.selectorDefinitionsOverride,
    touchBindings: input.touchBindings,
  });
  return buildSqlPoolLegResolverFromActivity({
    edges: activeEdges,
    primaryPoolActivity: sqlPoolActivity,
    extraPoolTouches: finalExtraPoolTouches,
    poolLogScopes: input.poolLogScopes ?? productionPoolLogScopes(),
  });
}
