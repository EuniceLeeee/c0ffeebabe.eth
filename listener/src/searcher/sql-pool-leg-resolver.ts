import type { BlockTouchedObservation, BlockTouchedStateKeyResolver } from "./blockscan-touched-state.js";
import type { LoadedTouchBindingsTable } from "./parquet-edge-touch-bindings.js";
import {
  PoolLegRefreshIndex,
  ScopedPoolLegDispatcher,
  observePoolLegRefresh,
  publishedPoolLegIndex,
  touchedPoolKey,
  type ObservedPoolLegRefresh,
  type PoolActivityRule,
  type PoolLegBinding,
  type PoolLogScopes,
  type ScopedPoolLegSlice,
} from "./pool-leg-refresh.js";
import { buildSqlRuntimeRefreshBindings, sqlSelectorModules } from "./sql-edge-live-producer.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import { isCapableSqlSourceTemplateLeg, isEnabledSqlExecutionLeg } from "./sql-execution-selectors.js";
import type { SqlExtraPoolTouch } from "./strict-production-runtime-session.js";
import {
  familyTouchedScopeForSelector,
  productionPoolLogScopes,
} from "./venues/production-pool-log-scopes.js";
import { selectorExecutionResourceKey } from "./venues/selector-execution-keys.js";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";

const isNonZeroAddress = (s: unknown): s is string =>
  typeof s === "string" && /^0x[0-9a-f]{40}$/i.test(s) && !/^0x0{40}$/i.test(s);
const WETH_LOWER = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

/**
 * Returns true iff a quarantined (`"q": true`, `gate4-untrackable-silent-state`) SQL edge is
 * eligible to be retained strictly as a **State-Stream Overlay Standby** edge:
 *  - enabled non-funding / non-credit / non-claim conversion leg,
 *  - valid non-zero, non-WETH physical pool address.
 *
 * Standby edges remain 100% excluded from static BlockScan pricing, static routing, and
 * canonical/victim log watchers; they activate ONLY when an active State-Stream frame
 * explicitly advertises their `poolAddress` in `pricedAddresses`.
 */
export function isStateStreamStandbyEligibleEdge(
  edge: SqlPriceEdge,
  options?: {
    readonly admitCandidateSelectors?: boolean;
    readonly selectorDefinitionsOverride?: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  },
): boolean {
  if (!isNonZeroAddress(edge.poolAddress)) return false;
  if (edge.poolAddress.toLowerCase() === WETH_LOWER) return false;
  const sel = edge.selector.toLowerCase();
  const override = options?.selectorDefinitionsOverride?.get(sel);
  if (override) {
    const dom = override.domain as string;
    return dom !== "funding" && dom !== "credit" && dom !== "claim";
  }
  const mod = sqlSelectorModules.get(edge.selector) ?? sqlSelectorModules.get(sel);
  if (!mod) return false;
  const dom = mod.definition.domain as string;
  if (dom === "funding" || dom === "credit" || dom === "claim") return false;
  const checkLeg = options?.admitCandidateSelectors
    ? isCapableSqlSourceTemplateLeg
    : isEnabledSqlExecutionLeg;
  return checkLeg(mod);
}

/**
 * Builds the `poolAddress (lowercase) -> readonly edgeIds[]` index exclusively for quarantined
 * State-Stream standby edges. Never used by canonical block logs or static BlockScan refresh;
 * consumed ONLY by State-Stream `pricedAddresses` revival in `backrun-victim-runtime.ts`.
 */
export function buildStateStreamStandbyEdgesByPoolAddress(input: {
  readonly edges: readonly SqlPriceEdge[];
  readonly touchBindings?: LoadedTouchBindingsTable;
  readonly standbyEdgeKeys?: ReadonlySet<string>;
  readonly admitCandidateSelectors?: boolean;
  readonly selectorDefinitionsOverride?: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
}): ReadonlyMap<string, readonly string[]> {
  const standbyKeys = input.standbyEdgeKeys ?? input.touchBindings?.quarantinedEdgeKeys;
  if (!standbyKeys || standbyKeys.size === 0) return new Map();
  const byPool = new Map<string, Set<string>>();
  for (const edge of input.edges) {
    const id = edge.candidateInstanceKey;
    if (!standbyKeys.has(id)) continue;
    if (
      !isStateStreamStandbyEligibleEdge(edge, {
        admitCandidateSelectors: input.admitCandidateSelectors,
        selectorDefinitionsOverride: input.selectorDefinitionsOverride,
      })
    ) {
      continue;
    }
    const addr = edge.poolAddress.toLowerCase();
    let set = byPool.get(addr);
    if (!set) {
      set = new Set<string>();
      byPool.set(addr, set);
    }
    set.add(id);
  }
  return new Map([...byPool].map(([addr, ids]) => [addr, Object.freeze([...ids])]));
}

export interface SqlPoolLegResolverActivityInput {
  readonly edges: readonly SqlPriceEdge[];
  readonly primaryPoolActivity: ReadonlyMap<string, PoolActivityRule>;
  readonly extraPoolTouches?: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  readonly poolLogScopes: PoolLogScopes;
  /** Optional per-selector isolated `PoolLogScopes` map (used automatically when using production scopes). */
  readonly familyPoolLogScopes?: ReadonlyMap<string, PoolLogScopes>;
  /** Optional Live runtime callback invoked when an `invalidate-bindings` log invalidates affected legs. */
  readonly onInvalidateLegs?: (legIds: readonly string[], managers: readonly string[]) => void;
}

export interface SqlPoolLegResolverOutput {
  readonly primaryIndex: PoolLegRefreshIndex;
  readonly extraIndex: PoolLegRefreshIndex | null;
  readonly resolver: BlockTouchedStateKeyResolver;
  /** Live-identical per-family isolated primary-pool observation evaluator. */
  readonly observePrimary: (observation: BlockTouchedObservation) => ObservedPoolLegRefresh;
  /** Live-identical per-family isolated extra-touch observation evaluator. */
  readonly observeExtra: (observation: BlockTouchedObservation) => ObservedPoolLegRefresh;
}

const EMPTY_OBSERVED_SQL_REFRESH: ObservedPoolLegRefresh = Object.freeze({
  legIds: Object.freeze([] as readonly string[]),
  stateKeys: Object.freeze([] as readonly string[]),
  directLegIds: Object.freeze([] as readonly string[]),
  directStateKeys: Object.freeze([] as readonly string[]),
  directPools: Object.freeze([] as readonly { poolAddress: string; poolId?: string }[]),
  touchedPoolKeys: Object.freeze([] as readonly string[]),
  fallbackLegIds: Object.freeze([] as readonly string[]),
  fallbackManagers: Object.freeze([] as readonly string[]),
  invalidatedLegIds: Object.freeze([] as readonly string[]),
  invalidatedManagers: Object.freeze([] as readonly string[]),
});

/**
 * Resolves the production per-selector isolated `PoolLogScopes` map used by Live
 * (`buildSqlPoolLegResolver`) and Gate 4.3 (`createRpcRule43CausalProbers`), preserving
 * custom non-production scope overrides for fail-closed tests.
 */
export function resolveFamilyPoolLogScopesMap(input: {
  readonly edges: readonly Pick<SqlPriceEdge, "selector">[];
  readonly poolLogScopes?: PoolLogScopes;
  readonly selectorDefinitionsOverride?: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
}): {
  readonly poolLogScopes: PoolLogScopes;
  readonly familyPoolLogScopes: ReadonlyMap<string, PoolLogScopes> | undefined;
} {
  const prodScopes = productionPoolLogScopes();
  const isCustomScopeOverride = input.poolLogScopes !== undefined && input.poolLogScopes !== prodScopes;
  let familyPoolLogScopes: Map<string, PoolLogScopes> | undefined;
  if (!isCustomScopeOverride) {
    familyPoolLogScopes = new Map();
    for (const edge of input.edges) {
      const sel = edge.selector.toLowerCase();
      if (familyPoolLogScopes.has(sel)) continue;
      const fam = familyTouchedScopeForSelector(sel, input.selectorDefinitionsOverride);
      if (fam) familyPoolLogScopes.set(sel, fam.poolLogScopes);
    }
  }
  return {
    poolLogScopes: input.poolLogScopes ?? prodScopes,
    familyPoolLogScopes,
  };
}

/**
 * Pure builder constructing the production-identical `#poolLegs` (`publishedPoolLegIndex`)
 * and `#extraSqlPoolLegs` (`PoolLegRefreshIndex(..., false)`) refresh indexes and returning
 * a `BlockTouchedStateKeyResolver`-compatible function that dispatches each selector family
 * under its own isolated `touched.json` `PoolLogScopes` and merges primary + extra hits.
 */
export function buildSqlPoolLegResolverFromActivity(
  input: SqlPoolLegResolverActivityInput,
): SqlPoolLegResolverOutput {
  const primaryBindings: PoolLegBinding[] = [];
  const extraBindings: PoolLegBinding[] = [];
  const primaryBySel = new Map<string, PoolLegBinding[]>();
  const extraBySel = new Map<string, PoolLegBinding[]>();
  const usePerSelector =
    input.familyPoolLogScopes !== undefined && input.familyPoolLogScopes.size > 0;

  for (const e of input.edges) {
    const id = e.candidateInstanceKey;
    const sel = e.selector.toLowerCase();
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
    const primaryRow: PoolLegBinding = {
      legId: id,
      stateKey,
      poolAddress: targetAddr,
      poolId: e.poolId,
      activity,
    };
    primaryBindings.push(primaryRow);
    if (usePerSelector) {
      let list = primaryBySel.get(sel);
      if (!list) {
        list = [];
        primaryBySel.set(sel, list);
      }
      list.push(primaryRow);
    }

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
      const extraRow: PoolLegBinding = {
        legId: id,
        stateKey,
        poolAddress: addr,
        poolId: extra.poolId ?? null,
        poolNamespace: extra.poolNamespace ?? null,
        activity: effActivity,
      };
      extraBindings.push(extraRow);
      if (usePerSelector) {
        let list = extraBySel.get(sel);
        if (!list) {
          list = [];
          extraBySel.set(sel, list);
        }
        list.push(extraRow);
      }
    }
  }

  const primaryIndex = publishedPoolLegIndex(primaryBindings);
  const extraIndex = extraBindings.length > 0 ? new PoolLegRefreshIndex(extraBindings, false) : null;

  let primaryDispatcher: ScopedPoolLegDispatcher | null = null;
  let extraDispatcher: ScopedPoolLegDispatcher | null = null;
  if (usePerSelector) {
    const primarySlices: ScopedPoolLegSlice[] = [];
    for (const [sel, rows] of primaryBySel) {
      primarySlices.push({
        scopeId: sel,
        index: publishedPoolLegIndex(rows),
        poolLogScopes: input.familyPoolLogScopes!.get(sel) ?? input.poolLogScopes,
      });
    }
    primaryDispatcher = new ScopedPoolLegDispatcher(primarySlices);
    if (extraBySel.size > 0) {
      const extraSlices: ScopedPoolLegSlice[] = [];
      for (const [sel, rows] of extraBySel) {
        extraSlices.push({
          scopeId: sel,
          index: new PoolLegRefreshIndex(rows, false),
          poolLogScopes: input.familyPoolLogScopes!.get(sel) ?? input.poolLogScopes,
        });
      }
      extraDispatcher = new ScopedPoolLegDispatcher(extraSlices);
    }
  }

  const observePrimary = (observation: BlockTouchedObservation): ObservedPoolLegRefresh =>
    primaryDispatcher
      ? primaryDispatcher.observe(observation)
      : observePoolLegRefresh(primaryIndex, observation, input.poolLogScopes);
  const observeExtra = (observation: BlockTouchedObservation): ObservedPoolLegRefresh =>
    extraDispatcher
      ? extraDispatcher.observe(observation)
      : extraIndex
        ? observePoolLegRefresh(extraIndex, observation, input.poolLogScopes)
        : EMPTY_OBSERVED_SQL_REFRESH;

  const resolver: BlockTouchedStateKeyResolver = Object.freeze(
    Object.assign(
      ((observation, _block, countHit, physicalHit) => {
        const pool = observePrimary(observation);
        const extra = extraDispatcher || extraIndex ? observeExtra(observation) : undefined;
        const hitLegIds = extra?.legIds.length ? [...new Set([...pool.legIds, ...extra.legIds])] : pool.legIds;
        const hitPoolKeys = extra?.touchedPoolKeys.length
          ? [...new Set([...pool.touchedPoolKeys, ...extra.touchedPoolKeys])]
          : pool.touchedPoolKeys;
        const invalidatedLegIds =
          pool.invalidatedLegIds.length > 0 || (extra?.invalidatedLegIds.length ?? 0) > 0
            ? (extra?.invalidatedLegIds.length
                ? [...new Set([...pool.invalidatedLegIds, ...extra.invalidatedLegIds])]
                : pool.invalidatedLegIds)
            : undefined;
        const invalidatedManagers =
          pool.invalidatedManagers.length > 0 || (extra?.invalidatedManagers.length ?? 0) > 0
            ? (extra?.invalidatedManagers.length
                ? [...new Set([...pool.invalidatedManagers, ...extra.invalidatedManagers])]
                : pool.invalidatedManagers)
            : undefined;
        physicalHit?.(hitLegIds, hitPoolKeys);
        if (countHit) {
          if (
            !extra ||
            (!extra.directPools.length &&
              !extra.directLegIds.length &&
              !extra.fallbackLegIds.length &&
              !extra.fallbackManagers.length &&
              !extra.invalidatedLegIds.length &&
              !extra.invalidatedManagers.length)
          ) {
            countHit(
              invalidatedLegIds || invalidatedManagers
                ? {
                    ...pool,
                    ...(invalidatedLegIds ? { invalidatedLegIds } : {}),
                    ...(invalidatedManagers ? { invalidatedManagers } : {}),
                  }
                : pool,
            );
          } else {
            const poolMap = new Map<string, { poolAddress: string; poolId?: string }>();
            for (const p of pool.directPools) poolMap.set(touchedPoolKey(p.poolAddress, p.poolId), p);
            for (const p of extra.directPools) poolMap.set(touchedPoolKey(p.poolAddress, p.poolId), p);
            countHit({
              directPools: [...poolMap.values()],
              directLegIds: [...new Set([...pool.directLegIds, ...extra.directLegIds])],
              fallbackLegIds: [...new Set([...pool.fallbackLegIds, ...extra.fallbackLegIds])],
              fallbackManagers: [...new Set([...pool.fallbackManagers, ...extra.fallbackManagers])],
              ...(invalidatedLegIds ? { invalidatedLegIds } : {}),
              ...(invalidatedManagers ? { invalidatedManagers } : {}),
            });
          }
        }
        return hitLegIds;
      }) as BlockTouchedStateKeyResolver,
      {
        commitCanonicalBindingInvalidations: (legIds: readonly string[]): number => {
          if (legIds.length === 0) return 0;
          input.onInvalidateLegs?.(legIds, []);
          return legIds.length;
        },
      },
    ),
  );

  return { primaryIndex, extraIndex, resolver, observePrimary, observeExtra };
}

export interface BuildSqlPoolLegResolverInput {
  readonly edges: readonly SqlPriceEdge[];
  readonly touchBindings?: LoadedTouchBindingsTable;
  readonly poolLogScopes?: PoolLogScopes;
  readonly admitCandidateSelectors?: boolean;
  readonly selectorDefinitionsOverride?: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  readonly onInvalidateLegs?: (legIds: readonly string[], managers: readonly string[]) => void;
}

/**
 * Pure builder from Ready SQL edges + optional verified touch bindings + `poolLogScopes`.
 * Filters out quarantined edges and unenabled conversion legs identically to the SQL live producer.
 * Automatically isolates each selector family under its own `touched.json` scope unless an
 * explicit custom (non-production) `poolLogScopes` override is passed for fail-closed tests.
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
  const { poolLogScopes, familyPoolLogScopes } = resolveFamilyPoolLogScopesMap({
    edges: activeEdges,
    poolLogScopes: input.poolLogScopes,
    selectorDefinitionsOverride: input.selectorDefinitionsOverride,
  });
  return buildSqlPoolLegResolverFromActivity({
    edges: activeEdges,
    primaryPoolActivity: sqlPoolActivity,
    extraPoolTouches: finalExtraPoolTouches,
    poolLogScopes,
    familyPoolLogScopes,
    onInvalidateLegs: input.onInvalidateLegs,
  });
}
