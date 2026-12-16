import assert from "node:assert/strict";
import { isCapableSqlSourceTemplateLeg, isEnabledSqlExecutionLeg } from "./sql-execution-selectors.js";
import { getAddress } from "ethers";
import { prepareCreditFamilyRoutes, projectCreditRouteGraph } from "./adapter-credit-runtime.js";
import { buildFamilyRouteGraphView } from "./adapter-family-graph-runtime.js";
import type { TokenEdge } from "./planner/token-graph.js";
import { sqlDirectionId, type SqlPriceEdge } from "./sql-edge-price-index.js";
import type { CanonicalSource } from "./venues/adapter-request-program.js";
import { StrictProductionRuntimeRoot, strictReadyGraphContractFingerprint, type SqlExtraPoolTouch, type StrictReadyFundingAsset } from "./strict-production-runtime-session.js";
import { StrictReadyGraphViewCoordinator } from "./strict-ready-graph-view.js";
import { assertIssuedPreparedFamilyInstance, type PreparedFamilyInstance } from "./venues/adapter-family-runtime.js";
import { hashCanonical, type CanonicalValue } from "./venues/canonical-value.js";
import {
  BANCOR_V3_NETWORK,
  ETHEREX_V3_POOL_SCOPED_CONTRACTS,
  EXTRA_TOUCH_CONSTANT_RATE_RAIL_ADDRESSES,
  KNOWN_ASSET_SCOPED_POOL_ADDRESSES,
  KNOWN_SCOPED_SINGLETON_ADDRESSES,
  MORPHO_ADAPTIVE_CURVE_IRM,
  NON_PRICE_EXTERNAL_DEPENDENCY_ADDRESSES,
  STAKEDAO_VAULT_MANAGER,
  UNISWAP_V4_ASSET_SCOPED_HOOK_ADDRESSES,
  UNISWAP_V4_POOL_ID_SCOPED_HOOK_ADDRESSES,
  productionPoolLogScopes,
} from "./venues/production-pool-log-scopes.js";
import type { LoadedTouchBindingsTable } from "./parquet-edge-touch-bindings.js";
import { settlementAssetRankingActors } from "./venues/settlement-asset-ranking-activity.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "./venues/production-family-composition.js";
import { asPricedFamily } from "./venues/family-capability-catalog.js";
import { assertSqlLiveRouteBinding } from "./venues/selector-native-sql-live-binding.js";
import { issuedSqlTrialVariant } from "./venues/selector-native-sql-live-materializer.js";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "./generated/production-family-entries.generated.js";
import { selectorExecutionResourceKey } from "./venues/selector-execution-keys.js";
import type { CanonicalEdgeId } from "./venues/blockscan-state-capability.js";
import { deriveEdgeTaxonomy } from "./strategy-taxonomy.js";
import { padAssetPoolId, type PoolActivityRule, type PoolLogScopes } from "./pool-leg-refresh.js";
import { normalizeStateResourceKeys } from "./venues/route-state-resources.js";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";

export const sqlSelectorModules: ReadonlyMap<string,(typeof GENERATED_PRODUCTION_FAMILY_ENTRIES)[number]["module"]["selectorFamilyModule"]> =
  new Map(GENERATED_PRODUCTION_FAMILY_ENTRIES.map(e => {
    const m=e.module.selectorFamilyModule; return [m.definition.selector,m] as const;
  }));
assert.equal(sqlSelectorModules.size,GENERATED_PRODUCTION_FAMILY_ENTRIES.length,"ambiguous registered SQL selector ownership");

/** A registered conversion has one public identity before any recipe is considered.
 * Token graph settlement aliases (e.g. a native-currency boundary) are allowed
 * only where ALL issued recipes agree; the literal SQL id is never re-derived. */
export type SqlTrialGraphMetadata=Pick<TokenEdge,"tokenIn"|"tokenOut"|"slotKind"|"protocolAction"|"stateResourceKey">;
export type SqlTrialMarket={readonly graph:SqlTrialGraphMetadata;readonly variants:ReadonlyMap<string,"on-touch"|"each-block">};
function sqlGraphDirection(
  sql:SqlPriceEdge,
  alternatives:readonly TokenEdge[],
  trial?:SqlTrialGraphMetadata,
  admitCandidateSelectors=false,
  extraResourceKeys?:readonly string[],
  poolLogScopes?:PoolLogScopes,
):TokenEdge {
  const id=sql.candidateInstanceKey,m=sqlSelectorModules.get(sql.selector);
  const checkLeg=admitCandidateSelectors?isCapableSqlSourceTemplateLeg:isEnabledSqlExecutionLeg;
  assert(m && checkLeg(m),"SQL row is not an enabled execution leg");
  assert.equal(id,sqlDirectionId(sql),"SQL leg ID differs from pool, asset or direction");
  const {domain,ownedActionAdapterIds}=m.plugin.manifest;
  assert((domain==="swap"||domain==="protocol"||domain==="credit")&&ownedActionAdapterIds.length===1,"SQL direction lacks a unique conversion action owner");
  const adapterId=ownedActionAdapterIds[0]!, exemplar=alternatives[0]??trial;
  const tokenIn=exemplar?.tokenIn??sql.tokenIn,tokenOut=exemplar?.tokenOut??sql.tokenOut;
  const slotKind=domain==="credit"?"lend":(exemplar?.slotKind??domain),protocolAction=domain==="credit"?undefined:exemplar?.protocolAction;
  const stateResourceKey=exemplar?.stateResourceKey??selectorExecutionResourceKey({chainId:sql.chainId,target:sql.poolAddress,
    ...(sql.poolId===null?{}:{poolId:sql.poolId,...(sql.poolNamespace===null?{}:{poolNamespace:sql.poolNamespace})})});
  const poolAddrLower=sql.poolAddress.toLowerCase();
  const isStatelessRouter=
    poolLogScopes?.settlementBalanceOnly?.(poolAddrLower)===true&&
    !KNOWN_SCOPED_SINGLETON_ADDRESSES.has(poolAddrLower);
  const filteredExtraKeys=extraResourceKeys?.filter(k=>k!==stateResourceKey)??[];
  const combinedResourceKeys=filteredExtraKeys.length>0
    ?(isStatelessRouter?filteredExtraKeys:[stateResourceKey,...filteredExtraKeys])
    :undefined;
  const stateResourceKeys=combinedResourceKeys?normalizeStateResourceKeys(combinedResourceKeys):undefined;
  for(const e of alternatives){
    assert(e.adapterId===adapterId&&e.slotKind===slotKind&&e.protocolAction===protocolAction&&
      e.tokenIn.toLowerCase()===tokenIn.toLowerCase()&&e.tokenOut.toLowerCase()===tokenOut.toLowerCase()&&
      e.stateResourceKey===stateResourceKey,"private recipes disagree about the public SQL direction");
  }
  return Object.freeze({canonicalEdgeId:id as CanonicalEdgeId,instanceKey:id,adapterId,
    target:sql.poolAddress,observationTarget:sql.poolAddress,...(sql.poolId===null?{}:{observationPoolId:sql.poolId,poolId:sql.poolId}),
    stateResourceKey,...(stateResourceKeys===undefined?{}:{stateResourceKeys}),tokenIn,tokenOut,slotKind,...(protocolAction===undefined?{}:{protocolAction}),
    ...deriveEdgeTaxonomy(slotKind,protocolAction),
    ...(domain==="credit"?{}:{executionVerification:"startup-simulation" as const})});
}

/** The issuer, not the SQL row, grants a route capability. The materializer
 * authenticates the exact selector/program, resource scope and asset pair.
 * Only an issuer-owned handle can cross the execution boundary below. */
export interface SqlLiveMaterializedRoute {
  readonly sqlEdgeKey: string;
  readonly instance: PreparedFamilyInstance;
  readonly routeKey: string;
  readonly programKey: string;
}

const verifiedFundingBindingCache = new WeakMap<StrictReadyFundingAsset, string>();
export const verifiedDirectReissuedInstances = new WeakSet<PreparedFamilyInstance>();

/** Build the existing live graph/root. This producer owns neither a head loop
 * nor a price solver, and cannot submit, sign or issue a Ready checkpoint. */
export function buildSqlEdgeLiveProducer(input: {
  readonly source: CanonicalSource;
  readonly edges: readonly SqlPriceEdge[];
  readonly swapTableSha256: string;
  readonly fundingAssets: readonly StrictReadyFundingAsset[];
  readonly fundingTableSha256: string;
  readonly currentHead: number;
  readonly materialized: readonly SqlLiveMaterializedRoute[];
  readonly unavailable: readonly {readonly sqlEdgeKey:string; readonly reason:string}[];
  readonly trialMarkets?:ReadonlyMap<string,SqlTrialMarket>;
  readonly retainedUnavailableMarkets?:ReadonlyMap<string,SqlTrialGraphMetadata>;
  readonly sqlExtraPoolTouches?:ReadonlyMap<string,readonly SqlExtraPoolTouch[]>;
  readonly touchBindings?:LoadedTouchBindingsTable;
  readonly enforceTouchBindingsContainment?:boolean;
  readonly runtimeRootOnly?: boolean;
  readonly admitCandidateSelectors?: boolean;
}) {
  const { source,edges,swapTableSha256,fundingAssets,fundingTableSha256,materialized,unavailable } = input;
  const checkLeg = input.admitCandidateSelectors ? isCapableSqlSourceTemplateLeg : isEnabledSqlExecutionLeg;
  assert(Number.isSafeInteger(input.currentHead) && input.currentHead >= source.number, "SQL topology is ahead of the current source");
  assert(/^[a-f0-9]{64}$/.test(swapTableSha256),"missing authenticated SQL swap table");
  assert(/^[a-f0-9]{64}$/.test(fundingTableSha256), "missing authenticated SQL funding table");
  assert(fundingAssets.length > 0, "SQL live input has no funding source");
  const fundingBindings = new Set<string>();
  for (const f of fundingAssets) {
    let key = verifiedFundingBindingCache.get(f);
    if (key === undefined) {
      assert(f.binding && f.binding.chainId === 1 && getAddress(f.asset) === getAddress(f.binding.asset), "SQL funding provider/asset binding is required");
      assert(catalog.forStrictFamily(f.familyId).plugin.manifest.domain === "funding", "non-funding Family in SQL funding table");
      key = hashCanonical([f.familyId, f.binding as unknown as CanonicalValue]);
      if (Object.isFrozen(f) && Object.isFrozen(f.binding)) {
        verifiedFundingBindingCache.set(f, key);
      }
    }
    assert(!fundingBindings.has(key), "duplicate SQL funding binding");
    fundingBindings.add(key);
  }
  const inputEdges = new Map(edges.map(e => [e.candidateInstanceKey,e]));
  assert(edges.length>0 && inputEdges.size===edges.length,"duplicate or empty SQL directions");
  const unavailableKeys = new Set<string>(), causes = new Map<string,number>();
  for(const {sqlEdgeKey,reason} of unavailable) {
    assert(inputEdges.has(sqlEdgeKey) && !unavailableKeys.has(sqlEdgeKey) && reason.trim().length>0,"foreign, duplicate or unexplained SQL exclusion");
    unavailableKeys.add(sqlEdgeKey);causes.set(reason,(causes.get(reason)??0)+1);
  }
  const instances = new Map<string, PreparedFamilyInstance>();
  const sqlByRoute = new Map<PreparedFamilyInstance, Map<string,{key:string;programKey:string}>>();
  const seenKeys = new Set<string>();
  for (const { sqlEdgeKey, instance, routeKey,programKey } of materialized) {
    assert(inputEdges.has(sqlEdgeKey) && !unavailableKeys.has(sqlEdgeKey), "foreign or excluded SQL live binding");
    seenKeys.add(sqlEdgeKey);
    const family = catalog.forStrictFamily(instance.familyId);
    assert(["swap","protocol","credit"].includes(family.plugin.manifest.domain), "non-conversion Family in SQL swap table");
    const k = JSON.stringify([instance.familyId, instance.instanceKey]), prior = instances.get(k);
    if (!prior) {
      if (!(input.runtimeRootOnly && verifiedDirectReissuedInstances.has(instance))) {
        assertIssuedPreparedFamilyInstance({ family, instance, source, generation: source.generation });
      }
      instances.set(k,instance);
      sqlByRoute.set(instance,new Map());
    } else assert(prior === instance, "conflicting issued instances for one SQL binding");
    const owned = sqlByRoute.get(instance)!;
    assert(!owned.has(routeKey), "one live route cannot stand in for multiple SQL edges");
    owned.set(routeKey,{key:sqlEdgeKey,programKey});
  }
  const trials=input.trialMarkets??new Map<string,SqlTrialMarket>();
  const retained=input.retainedUnavailableMarkets??new Map<string,SqlTrialGraphMetadata>();
  for(const id of retained.keys())assert(unavailableKeys.has(id)&&!seenKeys.has(id)&&!trials.has(id),
    "retained SQL nomination must have an explicit current-source refusal and no authority");
  for(const [id,entry] of trials)assert(inputEdges.has(id)&&!seenKeys.has(id)&&!unavailableKeys.has(id)&&entry.variants.size>0,
    "SQL trial price candidate is foreign, empty, duplicated or already admitted");
  assert(seenKeys.size+unavailableKeys.size+trials.size===edges.length,"SQL directions missing a binding or disposition");
  const bySql = new Map<string, TokenEdge[]>();
  const byCanonical = new Map<string,string>();
  const paidAliases = new Map<string,ReadonlyMap<string,string>>();
  for (const [instance, owned] of sqlByRoute) {
    const strictFamily = catalog.forStrictFamily(instance.familyId);
    const isCredit = strictFamily.plugin.manifest.domain === "credit";
    const projectedPairs = isCredit
      ? buildFamilyRouteGraphView({
          routes: [],
          creditRoutes: prepareCreditFamilyRoutes({
            family: strictFamily,
            instance,
            source,
            generation: source.generation,
          }).routes.map(route => projectCreditRouteGraph({ family: strictFamily, route })),
        }).routes.map(({ handle, edge }) => ({
          handle: instance.routeHandles.find(h => h.routeKey === handle.routeKey)!,
          edge,
        }))
      : (() => {
          const family = catalog.forFamily(instance.familyId);
          return buildFamilyRouteGraphView({
            routes: instance.routes.map((route, index) => ({
              family, descriptor: instance.descriptor, route, handle: instance.routeHandles[index]!,
            })),
          }).routes;
        })();
    assert(owned.size === projectedPairs.length, "unobserved or missing direction in SQL Family projection");
    const pricedFamily = asPricedFamily(strictFamily);
    for (const {handle, edge} of projectedPairs) {
      assert(handle, "missing route handle for SQL projection");
      const binding = owned.get(handle.routeKey), sql = binding && inputEdges.get(binding.key);
      assert(binding && sql && !byCanonical.has(edge.canonicalEdgeId), "SQL live projection has no unique source row");
      const key=binding.key;
      if (!(input.runtimeRootOnly && verifiedDirectReissuedInstances.has(instance))) {
        const matched = assertSqlLiveRouteBinding({edge:sql, programKey:binding.programKey,
          source, family: pricedFamily, instance, routeKey:handle.routeKey});
        assert.equal(matched,handle,"SQL live graph did not retain its bound handle");
      }
      if (isCredit) {
        assert(edge.leavesStandingPosition && edge.edgeKind === "credit" && edge.executionVerification === undefined,
          "SQL credit direction lacks standing-position policy");
      } else {
        assert(!edge.leavesStandingPosition && edge.executionVerification === "startup-simulation",
          "SQL direction lacks funded execution policy");
      }
      assert(catalog.ownerOfAction(edge.adapterId) === strictFamily.plugin.manifest.familyId, "SQL action ownership changed");
      const alternatives=bySql.get(key)??[]; alternatives.push(edge); bySql.set(key,alternatives); byCanonical.set(edge.canonicalEdgeId,key);
      const alias=issuedSqlTrialVariant(instance,handle.routeKey,binding.programKey);
      if(alias){
        const aliases=new Map(paidAliases.get(key));assert(!aliases.has(alias),"ambiguous issued encoding for SQL price receipt");
        aliases.set(alias,edge.canonicalEdgeId);paidAliases.set(key,aliases);
      }
    }
  }
  assert.equal(byCanonical.size,materialized.length,"SQL projection lost issued routes");
  assert.equal(bySql.size,seenKeys.size,"SQL projection lost observed directions");
  // The graph is projected from the SQL table, never by enumerating recipes.
  const poolLogScopes = productionPoolLogScopes();
  const logicalRoutes=new Map<string,readonly TokenEdge[]>(), graph:TokenEdge[]=[];
  let disabled=0,notConversion=0,unavailableEnabledDirections=0,retainedUnavailableDirections=0;
  for(const sql of edges){
    const id=sql.candidateInstanceKey,m=sqlSelectorModules.get(sql.selector);
    if(!m||!checkLeg(m)){
      assert(unavailableKeys.has(id),"inactive SQL direction acquired an executable recipe");
      if(m&&!m.activation.enabled)disabled++;else notConversion++;
      continue;
    }
    assert.equal(id,sqlDirectionId(sql),"SQL leg ID differs from pool, asset or direction");
    if(unavailableKeys.has(id)){
      unavailableEnabledDirections++;
      if(!retained.has(id))continue;
      retainedUnavailableDirections++;
    }
    if(input.enforceTouchBindingsContainment&&m.plugin.manifest.domain!=="credit"){
      assert(input.touchBindings?.seenEdgeKeys.has(id),`admitted SQL direction missing verified touch binding: ${id}`);
    }
    const recipes=Object.freeze((bySql.get(id)??[]).sort((a,b)=>a.canonicalEdgeId!<b.canonicalEdgeId!?-1:1));
    logicalRoutes.set(id,recipes);graph.push(sqlGraphDirection(sql,recipes,trials.get(id)?.graph??retained.get(id),Boolean(input.admitCandidateSelectors),input.touchBindings?.sqlExtraResourceKeys.get(id),poolLogScopes));
  }
  assert(graph.length===edges.length-disabled-notConversion-unavailableEnabledDirections+retainedUnavailableDirections,"SQL graph does not conserve admitted directions and exclusions");
  assert(graph.length>0,"SQL swap table has no enabled conversion direction");
  const frozenGraph = Object.freeze(graph) as TokenEdge[];
  const { sqlPoolActivity, finalExtraPoolTouches } = buildSqlRuntimeRefreshBindings({
    edges,
    admittedEdgeIds: logicalRoutes,
    admitCandidateSelectors: input.admitCandidateSelectors,
    sqlExtraPoolTouches: input.sqlExtraPoolTouches,
    touchBindings: input.touchBindings,
  });
  const runtimeRoot = new StrictProductionRuntimeRoot({catalog,poolLogScopes,sqlPoolActivity,historicalAssetLogActors:settlementAssetRankingActors,
    readySource:source,readyGraph:frozenGraph,readyInstances:[...instances.values()],readyFundingAssets:fundingAssets,logicalRoutes,paidAliases,
    ...(finalExtraPoolTouches?.size?{sqlExtraPoolTouches:finalExtraPoolTouches}:{}),
    ...(trials.size?{sqlTrialMarkets:new Map([...trials].map(([id,m])=>[id,m.variants]))}:{})});
  if (input.runtimeRootOnly) {
    return { runtimeRoot, graph: frozenGraph, graphViewCoordinator: undefined as unknown as StrictReadyGraphViewCoordinator,
      fingerprint: "", inputSummary: { rows: edges.length, enabledDirections: frozenGraph.length, boundDirections: seenKeys.size,
        issuedLegs: seenKeys.size, privateRecipes: materialized.length, trialDirections: trials.size, disabled, notConversion,
        unavailableEnabledDirections, retainedUnavailableDirections, unboundDirections: frozenGraph.length - seenKeys.size,
        reasons: Object.fromEntries(causes) },
      topologyKey: "", flashTokens: Object.freeze([] as readonly string[]), selectorMode: true, instanceCount: frozenGraph.length,
      lineage: Object.freeze({ generation: source.generation, graphHash: "", catalogHash: catalog.catalogHash, cutoffNumber: source.number,
        appliedThroughNumber: source.number, appliedThroughHash: source.hash, sourceCount: 0 }),
      baselineSummary: Object.freeze({ generation: source.generation, cutoffNumber: source.number, activeInstanceCount: frozenGraph.length, observationScanFrom: source.number }) };
  }
  const graphHash = strictReadyGraphContractFingerprint(frozenGraph);
  const familyOwners = new Set(frozenGraph.map(e=>catalog.ownerOfAction(e.adapterId)));
  const sourceCoverage = [
    ...[...familyOwners].sort().map(familyId => ({familyId,sourceId:"swap:"+swapTableSha256})),
    ...[...new Set(fundingAssets.map(f => f.familyId))].sort().map(familyId => ({familyId,sourceId:"funding:"+fundingTableSha256})),
  ];
  const fingerprint = hashCanonical([trials.size?"sql-edge-live/direct-trial-v1":"sql-edge-live/v3", source.number, source.hash, graphHash, catalog.catalogHash,
    swapTableSha256,fundingTableSha256,[...fundingBindings].sort(),
    [...byCanonical].sort(([a],[b]) => a.localeCompare(b)),
    ...(input.touchBindings?["touch-bindings:"+input.touchBindings.sha256]:[])]);
  const graphViewCoordinator = new StrictReadyGraphViewCoordinator({catalog,publicationKind:"sql-edges",
    ready:{generation:source.generation,graphHash,catalogHash:catalog.catalogHash,sourceCoverage},edges:frozenGraph});
  return { runtimeRoot, graph: frozenGraph, graphViewCoordinator, fingerprint,
    inputSummary:{rows:edges.length,enabledDirections:frozenGraph.length,boundDirections:seenKeys.size,issuedLegs:seenKeys.size,
      privateRecipes:materialized.length,trialDirections:trials.size,disabled,notConversion,unavailableEnabledDirections,retainedUnavailableDirections,unboundDirections:frozenGraph.length-seenKeys.size,reasons:Object.fromEntries(causes)},
    topologyKey:`sql-edges:${source.generation}:${graphHash}`,
    flashTokens:Object.freeze([...new Set(fundingAssets.map(f=>getAddress(f.asset).toLowerCase()))].sort()),
    selectorMode:true,instanceCount:frozenGraph.length,
    lineage:Object.freeze({generation:source.generation,graphHash,catalogHash:catalog.catalogHash,cutoffNumber:source.number,
      appliedThroughNumber:source.number,appliedThroughHash:source.hash,sourceCount:sourceCoverage.length}),
    baselineSummary:Object.freeze({generation:source.generation,cutoffNumber:source.number,activeInstanceCount:frozenGraph.length,observationScanFrom:source.number}) };
}

const MORPHO_BLUE_SINGLETON = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
const UNISWAP_V4_POOL_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90";
const KECCAK_POOL_ID_SINGLETONS: ReadonlySet<string> = new Set([
  UNISWAP_V4_POOL_MANAGER,
  "0xba12222222228d8ba445958a75a0704d566bf2c8", // Balancer V2 Vault
  "0x00000000000014aa86c5d3c41765bb24e11bd701", // Ekubo Core v3
  "0xe0e0e08a6a4b9dc7bd67bcb7aade5cf48157d444", // Ekubo Core v2
  MORPHO_BLUE_SINGLETON,
  MORPHO_ADAPTIVE_CURVE_IRM,
  ...UNISWAP_V4_POOL_ID_SCOPED_HOOK_ADDRESSES,
]);
const TRIVIAL_SMALL_UINT_WORD_RE = /^0x0{56}[0-9a-f]{8}$/i;
/** Legacy cross-tx 0-log FeeRateModel co-emitter ghosts observed across all DODO V2 pools before ancestor-chain scoping. */
const DODO_V2_LEGACY_LEAF_WRITE_GHOSTS: ReadonlySet<string> = new Set([
  "0x03d041bea53ec21b021d594771cc44bae090c526",
  "0x46cf01f14ff6f8c7ef4d6a6b139b1c3d45af9289",
  "0x60031819a16266d896268cfea5d5be0b6c2b5d75",
  "0x6b549bb2c5ca12c93240c1e08ece639fd7ea8f29",
  "0xa29d18f6a73f6f65c9f0eeae2dd0563d6f615c0f",
  "0xb66c84d0d208f2fe593374d1447fdfb146b2d99d",
  "0xf411903cbc70a74d22900a5de66a2dda66507255",
]);
const POOL_ID_EVENT_ACTIVITY: PoolActivityRule = Object.freeze({
  on: Object.freeze(["pool-id-event"] as const),
  assets: Object.freeze([] as const),
});

function normalizeExtraPoolTouchesForEdge(
  edge: SqlPriceEdge,
  touches: readonly SqlExtraPoolTouch[],
): readonly SqlExtraPoolTouch[] | null {
  const nonZeroAddr = (a: string) => /^0x[0-9a-f]{40}$/i.test(a) && !/^0x0{40}$/i.test(a);
  const selfAddr = edge.poolAddress.toLowerCase();
  const sel = edge.selector.toLowerCase();
  const tIn = edge.tokenIn.toLowerCase();
  const tOut = edge.tokenOut.toLowerCase();
  const isDodoV2 = sel === "0xdd93f59a" || sel === "0xbd6015b4";

  let needsTransform = false;
  for (const t of touches) {
    const addr = t.poolAddress.toLowerCase();
    const pid = t.poolId ?? null;
    if (EXTRA_TOUCH_CONSTANT_RATE_RAIL_ADDRESSES.has(addr) && addr !== selfAddr) {
      needsTransform = true;
      break;
    }
    if (isDodoV2 && pid === null && DODO_V2_LEGACY_LEAF_WRITE_GHOSTS.has(addr) && addr !== selfAddr && addr !== tIn && addr !== tOut) {
      needsTransform = true;
      break;
    }
    if (pid !== null && KECCAK_POOL_ID_SINGLETONS.has(addr) && TRIVIAL_SMALL_UINT_WORD_RE.test(pid)) {
      needsTransform = true;
      break;
    }
    if (pid === null) {
      const isAssetScoped = t.activity?.on.includes("asset-scoped-pool") === true && (t.activity.assets.length > 0);
      if (
        addr === MORPHO_ADAPTIVE_CURVE_IRM ||
        UNISWAP_V4_POOL_ID_SCOPED_HOOK_ADDRESSES.has(addr) ||
        ETHEREX_V3_POOL_SCOPED_CONTRACTS.has(addr) ||
        addr === STAKEDAO_VAULT_MANAGER ||
        (!isAssetScoped && (addr === BANCOR_V3_NETWORK || UNISWAP_V4_ASSET_SCOPED_HOOK_ADDRESSES.has(addr)))
      ) {
        needsTransform = true;
        break;
      }
    }
  }
  if (!needsTransform) return null;

  const morphoMarketIds = new Set<string>();
  if (selfAddr === MORPHO_BLUE_SINGLETON && edge.poolId !== null && !TRIVIAL_SMALL_UINT_WORD_RE.test(edge.poolId)) {
    morphoMarketIds.add(edge.poolId.toLowerCase());
  }
  const v4PoolIds = new Set<string>();
  if (selfAddr === UNISWAP_V4_POOL_MANAGER && edge.poolId !== null && !TRIVIAL_SMALL_UINT_WORD_RE.test(edge.poolId)) {
    v4PoolIds.add(edge.poolId.toLowerCase());
  }
  const siblingVaultAddrs = new Set<string>();
  if (nonZeroAddr(selfAddr)) siblingVaultAddrs.add(selfAddr);

  for (const t of touches) {
    const addr = t.poolAddress.toLowerCase();
    const pid = t.poolId ?? null;
    if (addr === MORPHO_BLUE_SINGLETON && pid !== null && !TRIVIAL_SMALL_UINT_WORD_RE.test(pid)) {
      morphoMarketIds.add(pid.toLowerCase());
    }
    if (addr === UNISWAP_V4_POOL_MANAGER && pid !== null && !TRIVIAL_SMALL_UINT_WORD_RE.test(pid)) {
      v4PoolIds.add(pid.toLowerCase());
    }
    if (
      pid === null &&
      nonZeroAddr(addr) &&
      !KNOWN_SCOPED_SINGLETON_ADDRESSES.has(addr) &&
      !KNOWN_ASSET_SCOPED_POOL_ADDRESSES.has(addr) &&
      !NON_PRICE_EXTERNAL_DEPENDENCY_ADDRESSES.has(addr) &&
      !EXTRA_TOUCH_CONSTANT_RATE_RAIL_ADDRESSES.has(addr)
    ) {
      siblingVaultAddrs.add(addr);
    }
  }

  const out: SqlExtraPoolTouch[] = [];
  const seen = new Set<string>();
  const pushUnique = (entry: SqlExtraPoolTouch) => {
    const k = `${entry.poolAddress.toLowerCase()}|${(entry.poolId ?? "").toLowerCase()}|${entry.activity?.on.join(",") ?? ""}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(entry);
  };

  for (const t of touches) {
    const addr = t.poolAddress.toLowerCase();
    const pid = t.poolId ?? null;
    if (EXTRA_TOUCH_CONSTANT_RATE_RAIL_ADDRESSES.has(addr) && addr !== selfAddr) continue;
    if (isDodoV2 && pid === null && DODO_V2_LEGACY_LEAF_WRITE_GHOSTS.has(addr) && addr !== selfAddr && addr !== tIn && addr !== tOut) {
      continue;
    }
    if (pid !== null && KECCAK_POOL_ID_SINGLETONS.has(addr) && TRIVIAL_SMALL_UINT_WORD_RE.test(pid)) {
      continue;
    }
    if (pid === null && addr === MORPHO_ADAPTIVE_CURVE_IRM) {
      for (const mid of morphoMarketIds) {
        pushUnique(Object.freeze({
          poolAddress: MORPHO_ADAPTIVE_CURVE_IRM,
          poolId: mid,
          poolNamespace: "contract-pool-id",
          activity: POOL_ID_EVENT_ACTIVITY,
        }));
      }
      continue;
    }
    if (pid === null && UNISWAP_V4_POOL_ID_SCOPED_HOOK_ADDRESSES.has(addr)) {
      for (const vpid of v4PoolIds) {
        pushUnique(Object.freeze({
          poolAddress: addr,
          poolId: vpid,
          poolNamespace: "contract-pool-id",
          activity: POOL_ID_EVENT_ACTIVITY,
        }));
      }
      continue;
    }
    if (pid === null && ETHEREX_V3_POOL_SCOPED_CONTRACTS.has(addr)) {
      if (sel === "0x128acb08" && nonZeroAddr(selfAddr)) {
        pushUnique(Object.freeze({
          poolAddress: addr,
          poolId: padAssetPoolId(selfAddr),
          poolNamespace: "contract-pool-id",
          activity: POOL_ID_EVENT_ACTIVITY,
        }));
      }
      continue;
    }
    if (pid === null && addr === STAKEDAO_VAULT_MANAGER) {
      for (const vault of siblingVaultAddrs) {
        pushUnique(Object.freeze({
          poolAddress: STAKEDAO_VAULT_MANAGER,
          poolId: padAssetPoolId(vault),
          poolNamespace: "contract-pool-id",
          activity: POOL_ID_EVENT_ACTIVITY,
        }));
      }
      continue;
    }
    if (
      pid === null &&
      !(t.activity?.on.includes("asset-scoped-pool") === true && t.activity.assets.length > 0) &&
      (addr === BANCOR_V3_NETWORK || UNISWAP_V4_ASSET_SCOPED_HOOK_ADDRESSES.has(addr))
    ) {
      const NATIVE_ETH = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
      const mapped = [tIn, tOut]
        .map((tok) => (addr === BANCOR_V3_NETWORK && /^0x0{40}$/i.test(tok) ? NATIVE_ETH : tok))
        .filter(nonZeroAddr);
      const uniqAssets = [...new Set(mapped)].sort();
      if (uniqAssets.length > 0) {
        pushUnique(Object.freeze({
          poolAddress: addr,
          poolId: null,
          activity: Object.freeze({
            on: Object.freeze(["asset-scoped-pool"] as const),
            assets: Object.freeze(uniqAssets),
          }),
        }));
      }
      continue;
    }
    pushUnique(t);
  }
  return Object.freeze(out);
}

export function buildSqlRuntimeRefreshBindings(options: {
  readonly edges: readonly SqlPriceEdge[];
  readonly admittedEdgeIds?: { has(id: string): boolean };
  readonly admitCandidateSelectors?: boolean;
  readonly selectorDefinitionsOverride?: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  readonly sqlExtraPoolTouches?: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
  readonly touchBindings?: LoadedTouchBindingsTable;
}): {
  readonly sqlPoolActivity: Map<string, PoolActivityRule>;
  readonly finalExtraPoolTouches: ReadonlyMap<string, readonly SqlExtraPoolTouch[]> | undefined;
} {
  const checkLeg = options.admitCandidateSelectors ? isCapableSqlSourceTemplateLeg : isEnabledSqlExecutionLeg;
  const sqlPoolActivity = new Map<string, PoolActivityRule>();
  const scopeEdgeIds = options.admittedEdgeIds ?? new Set(options.edges.map((e) => e.candidateInstanceKey));
  let mergedExtraTouches: Map<string, SqlExtraPoolTouch[]> | undefined;
  const ensureExtraTouches = () => {
    if (!mergedExtraTouches) {
      mergedExtraTouches = new Map();
      for (const e of options.edges) {
        const k = e.candidateInstanceKey;
        if (!scopeEdgeIds.has(k)) continue;
        const tb = options.touchBindings?.sqlExtraPoolTouches.get(k);
        if (tb?.length) mergedExtraTouches.set(k, [...tb]);
        const extra = options.sqlExtraPoolTouches?.get(k);
        if (extra?.length) {
          const prev = mergedExtraTouches.get(k);
          mergedExtraTouches.set(k, prev ? [...prev, ...extra] : [...extra]);
        }
      }
    }
    return mergedExtraTouches;
  };
  if (options.touchBindings?.sqlExtraPoolTouches.size && options.sqlExtraPoolTouches?.size) {
    ensureExtraTouches();
  }
  const pushExtraTouch = (id: string, touch: SqlExtraPoolTouch) => {
    const m = ensureExtraTouches();
    const list = m.get(id) ?? [];
    list.push(touch);
    m.set(id, list);
  };
  const FLUID_LIQUIDITY = "0x52aa899454998be5b000ad077a46bbe360f4e497";
  const NATIVE_ETH = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const nonZeroAddr = (a: string) => /^0x[0-9a-f]{40}$/i.test(a) && !/^0x0{40}$/i.test(a);

  for (const edge of options.edges) {
    if (options.admittedEdgeIds && !options.admittedEdgeIds.has(edge.candidateInstanceKey)) continue;
    const module = sqlSelectorModules.get(edge.selector);
    const overrideDef = options.selectorDefinitionsOverride?.get(edge.selector.toLowerCase());
    if (!overrideDef && (!module || !checkLeg(module))) continue;
    const domain = overrideDef?.domain ?? module?.definition.domain;
    if (domain === "credit") {
      const id = edge.candidateInstanceKey;
      const sel = edge.selector.toLowerCase();
      const tIn = edge.tokenIn.toLowerCase(), tOut = edge.tokenOut.toLowerCase();
      if (sel === "0x50d8cd4b") {
        if (edge.poolId !== null) {
          sqlPoolActivity.set(id, Object.freeze({ on: Object.freeze(["pool-id-event"] as const), assets: Object.freeze([tIn, tOut]) }));
        }
      } else if (sel === "0xa415bcad" || sel === "0xf3fef3a3" || sel === "0x4b8a3529") {
        const pairAssets = [tIn, tOut].filter(nonZeroAddr);
        if (pairAssets.length > 0) {
          sqlPoolActivity.set(id, Object.freeze({ on: Object.freeze(["asset-scoped-pool"] as const), assets: Object.freeze(pairAssets) }));
        }
      } else if (sel === "0x4b3fd148") {
        if (nonZeroAddr(tOut)) {
          sqlPoolActivity.set(id, Object.freeze({ on: Object.freeze(["asset-scoped-pool"] as const), assets: Object.freeze([tOut]) }));
        }
        if (typeof edge.poolId === "string" && /^0x0{24}[0-9a-f]{40}$/i.test(edge.poolId)) {
          const colVault = "0x" + edge.poolId.slice(26).toLowerCase();
          if (nonZeroAddr(colVault)) {
            pushExtraTouch(id, {
              poolAddress: colVault,
              poolId: null,
              activity: Object.freeze({
                on: Object.freeze(["call-target", "log-emitter", "asset-transfer-endpoint"] as const),
                assets: Object.freeze(nonZeroAddr(tIn) ? [tIn] : []),
              }),
            });
          }
        }
      } else if (sel === "0x032d2276" || sel === "0x10259f26") {
        sqlPoolActivity.set(id, Object.freeze({
          on: Object.freeze(["call-target", "log-emitter", "asset-transfer-endpoint"] as const),
          assets: Object.freeze([tIn, tOut]),
        }));
        if (nonZeroAddr(edge.poolAddress)) {
          pushExtraTouch(id, { poolAddress: FLUID_LIQUIDITY, poolId: padAssetPoolId(edge.poolAddress) });
        }
        for (const tok of [tIn, tOut]) {
          const fluidTok = /^0x0{40}$/i.test(tok) ? NATIVE_ETH : tok;
          if (nonZeroAddr(fluidTok)) {
            pushExtraTouch(id, { poolAddress: FLUID_LIQUIDITY, poolId: padAssetPoolId(fluidTok) });
          }
        }
      }
      continue;
    }
    const state = overrideDef?.directState ?? (module?.definition && "directState" in module.definition ? module.definition.directState : undefined);
    if (!state) continue;
    assert(
      state.poolId
        ? edge.poolId !== null && (edge.poolNamespace === null || edge.poolNamespace === state.poolNamespace)
        : edge.poolId === null && edge.poolNamespace === null,
      "source state differs from the SQL physical pool scope",
    );
    if (edge.poolId === null && KNOWN_ASSET_SCOPED_POOL_ADDRESSES.has(edge.poolAddress.toLowerCase())) {
      const pairAssets = [edge.tokenIn.toLowerCase(), edge.tokenOut.toLowerCase()].filter(nonZeroAddr);
      if (pairAssets.length > 0) {
        sqlPoolActivity.set(
          edge.candidateInstanceKey,
          Object.freeze({
            on: Object.freeze(["asset-scoped-pool"] as const),
            assets: Object.freeze([...new Set(pairAssets)]),
          }),
        );
        continue;
      }
    }
    sqlPoolActivity.set(edge.candidateInstanceKey, Object.freeze({ on: state.on, assets: Object.freeze([edge.tokenIn, edge.tokenOut]) }));
  }
  const baseExtraTouches = mergedExtraTouches ?? options.touchBindings?.sqlExtraPoolTouches ?? options.sqlExtraPoolTouches;
  let finalExtraPoolTouches: ReadonlyMap<string, readonly SqlExtraPoolTouch[]> | undefined = baseExtraTouches;
  if (baseExtraTouches && baseExtraTouches.size > 0) {
    let normalizedMap: Map<string, readonly SqlExtraPoolTouch[]> | undefined;
    for (const edge of options.edges) {
      const k = edge.candidateInstanceKey;
      if (options.admittedEdgeIds && !options.admittedEdgeIds.has(k)) continue;
      const raw = baseExtraTouches.get(k);
      if (!raw || raw.length === 0) continue;
      const upgraded = normalizeExtraPoolTouchesForEdge(edge, raw);
      if (upgraded !== null) {
        if (!normalizedMap) normalizedMap = new Map(baseExtraTouches);
        if (upgraded.length > 0) normalizedMap.set(k, upgraded);
        else normalizedMap.delete(k);
      }
    }
    if (normalizedMap) finalExtraPoolTouches = normalizedMap;
  }
  return {
    sqlPoolActivity,
    finalExtraPoolTouches,
  };
}
