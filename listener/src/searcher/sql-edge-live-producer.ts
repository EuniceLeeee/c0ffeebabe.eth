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
import { EKUBO_CORE_V2, EKUBO_CORE_V3, productionPoolLogScopes } from "./venues/production-pool-log-scopes.js";
import { settlementAssetRankingActors } from "./venues/settlement-asset-ranking-activity.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "./venues/production-family-composition.js";
import { asPricedFamily } from "./venues/family-capability-catalog.js";
import { assertSqlLiveRouteBinding } from "./venues/selector-native-sql-live-binding.js";
import { issuedSqlTrialVariant } from "./venues/selector-native-sql-live-materializer.js";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "./generated/production-family-entries.generated.js";
import { selectorExecutionResourceKey } from "./venues/selector-execution-keys.js";
import type { CanonicalEdgeId } from "./venues/blockscan-state-capability.js";
import { deriveEdgeTaxonomy } from "./strategy-taxonomy.js";
import { padAssetPoolId, type PoolActivityRule } from "./pool-leg-refresh.js";
import { normalizeStateResourceKeys } from "./venues/route-state-resources.js";

const CURVE_ROUTER_ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const CURVE_ROUTER_ETH_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const CURVE_ROUTER_WETH_LOWER = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const EKUBO_ROUTER_TO_CORE: ReadonlyMap<string, string> = new Map([
  ["0xd26f20001a72a18c002b00e6710000d68700ce00", EKUBO_CORE_V3],
  ["0x9995855c00494d039ab6792f18e368e530dff931", EKUBO_CORE_V2],
  ["0x0c95ea31e4501b3b879cae2232087e478d44aeab", EKUBO_CORE_V2],
]);

/**
 * Statically decode CurveRouterNG (0x5c9c18e2) 41-word hookData (`_route[11]`, `_swap_params[5][5]`, `_pools[5]`)
 * into underlying stateful hop pool addresses mapped to their ERC-20 hop assets.
 * Excludes WETH (wrap hops), zero sentinels, and the stateless router address itself.
 */
function decodeCurveRouter5c9c18e2HopPools(
  sql: Pick<SqlPriceEdge, "selector" | "poolAddress" | "hookData">,
): ReadonlyMap<string, readonly string[]> | undefined {
  if (sql.selector.toLowerCase() !== "0x5c9c18e2") return undefined;
  if (typeof sql.hookData !== "string" || !/^0x[0-9a-f]{2624}$/i.test(sql.hookData)) return undefined;
  const hex = sql.hookData.slice(2).toLowerCase();
  const routerAddr = sql.poolAddress.toLowerCase();
  const wordAddr = (wordIdx: number): string | null => {
    const w = hex.slice(wordIdx * 64, (wordIdx + 1) * 64);
    return w.startsWith("000000000000000000000000") ? `0x${w.slice(24)}` : null;
  };
  const isStatefulHopPool = (addr: string | null): addr is string =>
    addr !== null &&
    addr !== CURVE_ROUTER_ZERO_ADDR &&
    addr !== CURVE_ROUTER_ETH_SENTINEL &&
    addr !== CURVE_ROUTER_WETH_LOWER &&
    addr !== routerAddr;
  const assetsByPool = new Map<string, Set<string>>();
  const addPoolAssets = (poolAddr: string, assets: readonly string[]) => {
    let set = assetsByPool.get(poolAddr);
    if (!set) {
      set = new Set<string>();
      assetsByPool.set(poolAddr, set);
    }
    for (const a of assets) set.add(a);
  };
  for (let k = 0; k < 5; k++) {
    const routePool = wordAddr(2 * k + 1);
    if (!routePool || routePool === CURVE_ROUTER_ZERO_ADDR) break;
    const hopAssets: string[] = [];
    for (const tokIdx of [2 * k, 2 * k + 2]) {
      const tok = wordAddr(tokIdx);
      if (tok && tok !== CURVE_ROUTER_ZERO_ADDR && tok !== CURVE_ROUTER_ETH_SENTINEL) {
        hopAssets.push(tok);
      }
    }
    if (isStatefulHopPool(routePool)) addPoolAssets(routePool, hopAssets);
    const auxPool = wordAddr(36 + k);
    if (isStatefulHopPool(auxPool) && auxPool !== routePool) addPoolAssets(auxPool, hopAssets);
  }
  if (assetsByPool.size === 0) return undefined;
  const out = new Map<string, readonly string[]>();
  for (const [poolAddr, set] of assetsByPool) {
    out.set(poolAddr, Object.freeze([...set].sort()));
  }
  return out;
}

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
function sqlGraphDirection(sql:SqlPriceEdge, alternatives:readonly TokenEdge[],trial?:SqlTrialGraphMetadata,admitCandidateSelectors=false):TokenEdge {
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
  const curveRouterHopPools=decodeCurveRouter5c9c18e2HopPools(sql);
  const stateResourceKeys=curveRouterHopPools
    ?normalizeStateResourceKeys([...curveRouterHopPools.keys()].map(hopPool=>selectorExecutionResourceKey({chainId:sql.chainId,target:hopPool})))
    :undefined;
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
    const recipes=Object.freeze((bySql.get(id)??[]).sort((a,b)=>a.canonicalEdgeId!<b.canonicalEdgeId!?-1:1));
    logicalRoutes.set(id,recipes);graph.push(sqlGraphDirection(sql,recipes,trials.get(id)?.graph??retained.get(id),Boolean(input.admitCandidateSelectors)));
  }
  assert(graph.length===edges.length-disabled-notConversion-unavailableEnabledDirections+retainedUnavailableDirections,"SQL graph does not conserve admitted directions and exclusions");
  assert(graph.length>0,"SQL swap table has no enabled conversion direction");
  const frozenGraph = Object.freeze(graph) as TokenEdge[];
  const sqlPoolActivity=new Map<string,PoolActivityRule>();
  let mergedExtraTouches:Map<string,SqlExtraPoolTouch[]>|undefined;
  const ensureExtraTouches=()=>{
    if(!mergedExtraTouches){
      mergedExtraTouches=new Map();
      for(const [k,v] of input.sqlExtraPoolTouches??[])mergedExtraTouches.set(k,[...v]);
    }
    return mergedExtraTouches;
  };
  const pushExtraTouch=(id:string,touch:SqlExtraPoolTouch)=>{
    const m=ensureExtraTouches();
    const list=m.get(id)??[];
    list.push(touch);
    m.set(id,list);
  };
  const FLUID_LIQUIDITY="0x52aa899454998be5b000ad077a46bbe360f4e497";
  const NATIVE_ETH="0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const nonZeroAddr=(a:string)=>/^0x[0-9a-f]{40}$/i.test(a)&&!/^0x0{40}$/i.test(a);
  for(const edge of edges){
    if(!logicalRoutes.has(edge.candidateInstanceKey))continue;
    const module=sqlSelectorModules.get(edge.selector);
    if(!module||!checkLeg(module))continue;
    if(module.definition.domain==="credit"){
      const id=edge.candidateInstanceKey;
      const sel=edge.selector.toLowerCase();
      const tIn=edge.tokenIn.toLowerCase(),tOut=edge.tokenOut.toLowerCase();
      if(sel==="0x50d8cd4b"){
        if(edge.poolId!==null){
          sqlPoolActivity.set(id,Object.freeze({on:Object.freeze(["pool-id-event"] as const),assets:Object.freeze([tIn,tOut])}));
        }
      }else if(sel==="0xa415bcad"||sel==="0xf3fef3a3"||sel==="0x4b8a3529"){
        const pairAssets=[tIn,tOut].filter(nonZeroAddr);
        if(pairAssets.length>0){
          sqlPoolActivity.set(id,Object.freeze({on:Object.freeze(["asset-scoped-pool"] as const),assets:Object.freeze(pairAssets)}));
        }
      }else if(sel==="0x4b3fd148"){
        if(nonZeroAddr(tOut)){
          sqlPoolActivity.set(id,Object.freeze({on:Object.freeze(["asset-scoped-pool"] as const),assets:Object.freeze([tOut])}));
        }
        if(typeof edge.poolId==="string"&&/^0x0{24}[0-9a-f]{40}$/i.test(edge.poolId)){
          const colVault="0x"+edge.poolId.slice(26).toLowerCase();
          if(nonZeroAddr(colVault)){
            pushExtraTouch(id,{
              poolAddress:colVault,
              poolId:null,
              activity:Object.freeze({
                on:Object.freeze(["call-target","log-emitter","asset-transfer-endpoint"] as const),
                assets:Object.freeze(nonZeroAddr(tIn)?[tIn]:[]),
              }),
            });
          }
        }
      }else if(sel==="0x032d2276"||sel==="0x10259f26"){
        sqlPoolActivity.set(id,Object.freeze({
          on:Object.freeze(["call-target","log-emitter","asset-transfer-endpoint"] as const),
          assets:Object.freeze([tIn,tOut]),
        }));
        if(nonZeroAddr(edge.poolAddress)){
          pushExtraTouch(id,{poolAddress:FLUID_LIQUIDITY,poolId:padAssetPoolId(edge.poolAddress)});
        }
        for(const tok of [tIn,tOut]){
          const fluidTok=/^0x0{40}$/i.test(tok)?NATIVE_ETH:tok;
          if(nonZeroAddr(fluidTok)){
            pushExtraTouch(id,{poolAddress:FLUID_LIQUIDITY,poolId:padAssetPoolId(fluidTok)});
          }
        }
      }
      continue;
    }
    if(!module.definition.directState)continue;
    const state=module.definition.directState;
    assert(state.poolId?edge.poolId!==null&&(edge.poolNamespace===null||edge.poolNamespace===state.poolNamespace):
      edge.poolId===null&&edge.poolNamespace===null,"source state differs from the SQL physical pool scope");
    sqlPoolActivity.set(edge.candidateInstanceKey,Object.freeze({on:state.on,assets:Object.freeze([edge.tokenIn,edge.tokenOut])}));
    const edgeSelectorLower=edge.selector.toLowerCase();
    if((edgeSelectorLower==="0x1d8a7962"||edgeSelectorLower==="0xf196187f")&&edge.poolId!==null){
      const ekuboCore=EKUBO_ROUTER_TO_CORE.get(edge.poolAddress.toLowerCase());
      if(ekuboCore){
        pushExtraTouch(edge.candidateInstanceKey,Object.freeze({
          poolAddress:ekuboCore,
          poolId:edge.poolId,
          poolNamespace:edge.poolNamespace??"contract-pool-id",
          activity:Object.freeze({
            on:Object.freeze(["pool-id-event"] as const),
            assets:Object.freeze([] as const),
          }),
        }));
      }
    }
    const curveRouterHopPools=decodeCurveRouter5c9c18e2HopPools(edge);
    if(curveRouterHopPools){
      for(const [hopPool,hopAssets] of curveRouterHopPools){
        pushExtraTouch(edge.candidateInstanceKey,Object.freeze({
          poolAddress:hopPool,
          poolId:null,
          activity:Object.freeze({
            on:Object.freeze(["call-target","log-emitter","asset-transfer-endpoint"] as const),
            assets:hopAssets,
          }),
        }));
      }
    }
  }
  const finalExtraPoolTouches=mergedExtraTouches??input.sqlExtraPoolTouches;
  const runtimeRoot = new StrictProductionRuntimeRoot({catalog,poolLogScopes:productionPoolLogScopes(),sqlPoolActivity,historicalAssetLogActors:settlementAssetRankingActors,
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
    [...byCanonical].sort(([a],[b]) => a.localeCompare(b))]);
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
