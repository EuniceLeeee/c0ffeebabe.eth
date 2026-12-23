import assert from "node:assert/strict";
import { ethers } from "ethers";
import { AmountNotExecutableError } from "./solver/amount-rejection.js";
import { types as nodeTypes } from "node:util";
import type { BlockTouchedStateKeyResolver } from "./blockscan-touched-state.js";
import { physicalRankingScope, sqlPoolPriceActivityScope } from "./blockscan-touched-state.js";
import { canonicalPhysicalPoolId, observePoolBalanceRefresh, observePoolLegRefresh, padAssetPoolId, PoolLegRefreshIndex, publishedPoolLegIndex, ScopedPoolLegDispatcher, touchedPoolKey, type PoolLegBinding, type PoolLogScopes, type PoolActivityRule, type ScopedPoolLegSlice } from "./pool-leg-refresh.js";
import { productionFamilyTouchedScopesBySelector, productionLogScopeRegistry, productionPoolLogScopes } from "./venues/production-pool-log-scopes.js";
import { PoolTouchCounts, type PhysicalHit } from "./sql-pool-touch-counts.js";
import { UnadaptedActivityRadar } from "./unadapted-activity-radar.js";
import type {
  AdapterWorkControl,
  CentralAdapterRuntime,
} from "./adapter-work-intent.js";
import { explicitStateResourceKeys, normalizeStateResourceKeys } from "./venues/route-state-resources.js";
import {
  buildFamilyRouteGraphView,
} from "./adapter-family-graph-runtime.js";
import {
  buildFundingBorrowFragment,
  executeFundingFamilyLiquidity,
  type FundingInstanceOutcome,
  type PreparedFundingOffer,
} from "./adapter-funding-runtime.js";
import {
  buildCreditExecutionFragment,
  buildCreditRuntimeAmountLeg,
  executeCreditRiskQuote,
  issueCreditExecutionHandle,
  prepareCreditFamilyRoutes,
  projectCreditRouteGraph,
  resolveCreditExactBinding,
  type CreditRouteRuntimeHandle,
  type SealedCreditRiskQuoteHandle,
} from "./adapter-credit-runtime.js";
import type { TokenEdge } from "./planner/token-graph.js";
import type { SwapObservationBinding, SwapObservationBindingResolver } from "./venues/swap-observation.js";
import type { FlashLiquidityView, FlashSource } from
  "./solver/flash-liquidity.js";
import type { ResolvedPlanNode } from "../shared/types/plan.js";
import type { RuntimeEvidence } from
  "./venues/adapter-family-plugin.js";
import { sealCompiledMutationIndex } from "./venues/adapter-family-plugin.js";
import { PENDING_EXECUTION_RUNTIME_EVIDENCE_KIND } from
  "./runtime-evidence.js";
import type {
  NormalizedSwapVictimImpact,
  UnifiedObservation,
  CompiledMutationIndex,
  MutationPricingEntry,
} from "./venues/adapter-family-plugin.js";
import {
  buildFamilyExecutionFragment,
  buildFamilyRuntimeAmountLeg,
  executeFamilyVictimReplay,
  executeFamilyExactQuote,
  describeFamilyAmountQuoteReuse,
  type FamilyAmountQuoteReuseContext,
  refreshPreparedFamilyInstancePricing,
  reissuePreparedInstanceAuthority,
  reissuePreparedInstanceRouteHandles,
  type FamilyExecutionOutcome,
  type FamilyVictimReplayOutcome,
  type FamilyRouteRuntimeHandle,
  type PreparedFamilyInstance,
  type SealedFamilyExactQuoteHandle,
} from "./venues/adapter-family-runtime.js";
import { hashCanonical, type CanonicalValue } from "./venues/canonical-value.js";
import type { CanonicalSource } from
  "./venues/adapter-request-program.js";
import type { RouteVenueMid } from "./venues/mid-readers.js";
import {
  familyId,
  type FamilyId,
} from "./venues/adapter-family-identifiers.js";
import type { PendingExecutionEvidence } from
  "./venues/route-leg-adapter.js";
import type { CanonicalEdgeId } from
  "./venues/blockscan-state-capability.js";
import {
  blockScanEdgeMetadataFingerprint,
  deterministicHash,
  exactSetHash,
} from "./venues/blockscan-state-capability.js";
import {
  asPricedFamily,
  isPricedFamily,
  type FamilyCapabilityCatalog,
  type LoadedFamilyBox,
  type LoadedFamilyPlugin,
  type LoadedPricedFamilyPlugin,
} from "./venues/family-capability-catalog.js";

export type StrictProductionExactHandle =
  | SealedFamilyExactQuoteHandle
  | SealedCreditRiskQuoteHandle;

export class ChainAmountQuoteUnavailableError extends Error {
  readonly code = "CHAIN_AMOUNT_QUOTE_UNAVAILABLE";
  constructor() { super("Family has no declared chain amount quote for this route"); }
}

import { SequentialQuoteUnsupportedError } from "./solver/sequential-quote-error.js";
export { SequentialQuoteUnsupportedError } from "./solver/sequential-quote-error.js";

/**
 * A pricing session refreshes every ready instance and publishes current mids.
 * An exact session only re-issues the ready route authorities at the pinned
 * source; exact/solver work does not need to rebuild the coarse pricing view.
 */
export type StrictProductionSessionKind = "pricing" | "exact";

export type StrictProductionExecutionOutcome = FamilyExecutionOutcome | ReturnType<
  typeof buildCreditExecutionFragment
>;

interface RouteBinding {
  readonly kind: "route";
  readonly family: LoadedFamilyPlugin;
  readonly handle: FamilyRouteRuntimeHandle;
  readonly edge: TokenEdge & { readonly canonicalEdgeId: CanonicalEdgeId };
}

interface CreditBinding {
  readonly kind: "credit";
  readonly family: LoadedFamilyBox;
  readonly handle: CreditRouteRuntimeHandle;
  readonly edge: TokenEdge & { readonly canonicalEdgeId: CanonicalEdgeId };
}

type StrictRouteBinding = RouteBinding | CreditBinding;

export type StrictCurrentRoutePricing =
  | {
      readonly status: "priced";
      readonly mid: RouteVenueMid;
    }
  | {
      readonly status: "behavior-proven-unavailable";
      readonly reason: string;
    }
  | {
      readonly status: "unresolved";
      readonly reason: string;
    };

type ExactBinding = {
  readonly route: StrictRouteBinding;
  readonly executor: string;
  readonly runtimeEvidence: readonly RuntimeEvidence[];
  readonly priorQuotes: readonly StrictProductionExactHandle[];
} & (
  | {
      readonly kind: "credit-risk";
      readonly route: CreditBinding;
      readonly exact: SealedCreditRiskQuoteHandle;
    }
  | {
      readonly kind: "exact";
      readonly exact: SealedFamilyExactQuoteHandle;
      readonly exactBinding: {
        readonly family: LoadedPricedFamilyPlugin;
        readonly route: FamilyRouteRuntimeHandle;
      };
    }
);

interface InstanceRefreshOutcome {
  readonly routes: readonly {
    readonly family: LoadedFamilyPlugin;
    readonly descriptor: PreparedFamilyInstance["descriptor"];
    readonly route: PreparedFamilyInstance["routes"][number];
    readonly handle: FamilyRouteRuntimeHandle;
  }[];
  readonly creditRoutes: readonly ReturnType<typeof projectCreditRouteGraph>[];
  readonly pricing: readonly [
    FamilyRouteRuntimeHandle | CreditRouteRuntimeHandle,
    StrictCurrentRoutePricing,
  ][];
}

interface FundingBinding {
  readonly family: LoadedFamilyBox;
  readonly offer: PreparedFundingOffer;
}

interface CachedFamilyFundingResult {
  readonly queriedAssets: ReadonlySet<string>;
  readonly bindings: readonly FundingBinding[];
  readonly outcomes: readonly FundingInstanceOutcome[];
}

/**
 * Bounded per-source Funding outcome cache. Reuses already-verified per-family
 * Funding bindings/outcomes across same-source `exact-execution` sessions
 * (e.g. coordinator pre-funding of all assets -> solver subset of those assets)
 * without crossing blocks, hashes, or generations.
 */
export interface StrictSourceFundingCache {
  readonly sourceNumber: number;
  readonly sourceHash: string;
  readonly generation: number;
  readonly byFamily: Map<FamilyId, CachedFamilyFundingResult>;
}

export function createStrictSourceFundingCache(source: CanonicalSource): StrictSourceFundingCache {
  return {
    sourceNumber: source.number,
    sourceHash: source.hash.toLowerCase(),
    generation: source.generation,
    byFamily: new Map(),
  };
}

export interface StrictFundingRuntimeProjection {
  readonly outcomes: readonly FundingInstanceOutcome[];
  readonly sources: ReadonlyMap<string, FlashSource>;
}

export interface StrictReadyFundingAsset {
  readonly familyId: FamilyId;
  readonly asset: string;
  readonly binding?: import("./venues/adapter-family-plugin.js").FundingExecutionBinding;
}

/** Compact, non-authoritative timing/counts exposed for live diagnosis. */
export interface StrictProductionSessionCreationTiming {
  readonly readyInstanceCount: number;
  readonly selectedInstanceCount: number;
  readonly refreshedInstanceCount: number;
  readonly skippedCleanInstanceCount: number;
  readonly failedInstanceCount: number;
  readonly requestedFundingAssetCount: number;
  readonly fundingOfferCount: number;
  readonly projectedRouteCount: number;
  readonly cleanAuthorityReissueCount: number;
  readonly pricingMs: number;
  readonly fundingMs: number;
  readonly routeProjectionMs: number;
  /** Exact-branch attribution; these run before routeProjectionMs starts. */
  readonly exactAuthorityReissueMs: number;
  readonly exactRouteHandleReissueMs: number;
  readonly exactFlattenMs: number;
  readonly totalMs: number;
  readonly heapUsedBytes: number;
}

/**
 * Immutable ready-generation pricing metadata. Route projection and state
 * ownership are established once at startup; coarse generations only use
 * this index to map dirty results back onto the dense ready Graph.
 */
export interface StrictReadyPricingIndex {
  readonly perBlockRefreshStateKeys: readonly string[];
  readonly familyIdByEdgeKey: ReadonlyMap<string, string>;
  readonly stateKeyByEdgeKey: ReadonlyMap<string, string>;
  readonly instanceKeyByEdgeKey: ReadonlyMap<string, string>;
  readonly edgeIdsByInstanceKey: ReadonlyMap<string, readonly string[]>;
  readonly edgeIdByRouteIdentity: ReadonlyMap<string, string>;
  readonly stateKeyByRouteIdentity: ReadonlyMap<string, string>;
  readonly instanceIndexesByStateKey: ReadonlyMap<string, readonly number[]>;
  /** Pricing coverage, including optional Credit; not the Graph scanner subset. */
  readonly expectedEdgeKeys: readonly string[];
  readonly expectedEdgeKeyHash: string;
  readonly readyGraphContractFingerprint: string;
}

/** One published conversion may have several privately issued encodings. Never
 * expose an encoding's identifier as a Graph/price identity. The original
 * physical index remains the authority for every reconstructed route handle. */
class LogicalRouteIndex {
  readonly publicEdges = new Map<string, TokenEdge>();
  readonly recipes = new Map<string, readonly TokenEdge[]>();
  readonly owner = new Map<string, TokenEdge>();
  readonly privateGraph: TokenEdge[] = [];
  readonly publicStates = new Map<string, Set<string>>();
  readonly privateStates = new Map<string, Set<string>>();
  /** Stable private IDs, populated only for mixed-policy published legs. Not a last-winner cache. */
  readonly onTouchAlternatives = new Set<string>();
  // An execution *hint*, not a receipt. Only reconstructed current-source
  // handles may use it; the next independent funded simulation is mandatory.
  readonly preferred = new Map<string, string>();
  readonly paidAliases=new Map<string,ReadonlyMap<string,string>>();
  constructor(graph:readonly TokenEdge[], alternatives:ReadonlyMap<string,readonly TokenEdge[]>,aliases?:ReadonlyMap<string,ReadonlyMap<string,string>>) {
    if(graph.length!==alternatives.size)throw Error("incomplete logical route ownership");
    for(const e of graph){
      const id=requiredCanonicalEdgeId(e), candidates=alternatives.get(id);
      if(!candidates||this.publicEdges.has(id)||!e.instanceKey)throw Error("duplicate or missing logical route");
      this.publicEdges.set(id,e);
      const ordered=[...candidates].sort((a,b)=>requiredCanonicalEdgeId(a).localeCompare(requiredCanonicalEdgeId(b)));
      for(const p of ordered){
        const pid=requiredCanonicalEdgeId(p);
        if(this.owner.has(pid)||e.adapterId!==p.adapterId||e.tokenIn.toLowerCase()!==p.tokenIn.toLowerCase()||
          e.tokenOut.toLowerCase()!==p.tokenOut.toLowerCase()||
          e.slotKind!==p.slotKind||e.leavesStandingPosition!==p.leavesStandingPosition||
          e.executionVerification!==p.executionVerification)throw Error("private route escapes logical conversion");
        this.owner.set(pid,e);this.privateGraph.push(p);
      }
      this.recipes.set(id,Object.freeze(ordered));
    }
    for(const [id,items] of aliases??[]){
      const edge=this.publicEdges.get(id);if(!edge)throw Error("foreign SQL payment recipe owner");
      for(const [alias,pid] of items)if(this.owner.get(pid)!==edge||this.owner.has(alias))throw Error("SQL payment recipe escaped its issued direction");
      this.paidAliases.set(id,new Map(items));
    }
  }
  checked(e:TokenEdge) {
    const id=requiredCanonicalEdgeId(e),owned=this.publicEdges.get(id);
    if(!owned||(owned!==e && (edgeBindingFingerprint(owned)!==edgeBindingFingerprint(e)||
      blockScanEdgeMetadataFingerprint(owned)!==blockScanEdgeMetadataFingerprint(e))))throw Error("logical route shell mismatch");
    return id;
  }
  translate(keys:Iterable<string>,direction:"public"|"private") {
    const mapping=direction==="public"?this.publicStates:this.privateStates, result=new Set<string>();
    for(const key of keys)for(const k of mapping.get(key.toLowerCase())??[])result.add(k);
    return result;
  }
  pricing(index:StrictReadyPricingIndex,catalog:FamilyCapabilityCatalog):StrictReadyPricingIndex {
    const state=new Map<string,string>(),family=new Map<string,string>(),instances=new Map<string,string>();
    const byInstance=new Map<string,string[]>(),indexesByState=new Map<string,readonly number[]>();
    const forced=new Set(index.perBlockRefreshStateKeys);
    for(const [id,e] of this.publicEdges){
      // SQL IDs are sealed lower-case strings; using that same ID avoids
      // creating a second public identity just to propagate dirty state.
      if(id!==id.toLowerCase())throw Error("logical route id must be lower-case");
      const instance=e.instanceKey!, publicState=id;
      const f=catalog.ownerOfAction(e.adapterId);
      if(!f)throw Error("logical conversion lacks action ownership");
      instances.set(id,instance);const ids=byInstance.get(instance)??[];ids.push(id);byInstance.set(instance,ids);
      state.set(id,publicState);family.set(id,f);
      const rawKeys=new Set<string>(),idx=new Set<number>();
      for(const r of this.recipes.get(id)!){
        const privateId=requiredCanonicalEdgeId(r),s=index.stateKeyByEdgeKey.get(privateId);
        if(!s||index.familyIdByEdgeKey.get(privateId)!==f)throw Error("logical route lost private pricing ownership");
        rawKeys.add(s);
        const group=this.publicStates.get(s)??new Set<string>();group.add(publicState);this.publicStates.set(s,group);
        for(const i of index.instanceIndexesByStateKey.get(s)??[])idx.add(i);
      }
      this.privateStates.set(publicState,rawKeys);indexesByState.set(publicState,Object.freeze([...idx]));
      if(rawKeys.size>1 && [...rawKeys].some(k=>forced.has(k))){
        for(const r of this.recipes.get(id)!){
          const pid=requiredCanonicalEdgeId(r);
          if(!forced.has(index.stateKeyByEdgeKey.get(pid)!))this.onTouchAlternatives.add(pid);
        }
      }
    }
    const keys=Object.freeze([...state.keys()].sort());
    return Object.freeze({...index,expectedEdgeKeys:keys,expectedEdgeKeyHash:exactSetHash(keys),
      familyIdByEdgeKey:family,stateKeyByEdgeKey:Object.freeze(state),instanceKeyByEdgeKey:instances,edgeIdsByInstanceKey:byInstance,
      instanceIndexesByStateKey:indexesByState,perBlockRefreshStateKeys:Object.freeze([...this.translate(index.perBlockRefreshStateKeys,"public")].sort()),
      edgeIdByRouteIdentity:new Map([...index.edgeIdByRouteIdentity].map(([k,id])=>[k,requiredCanonicalEdgeId(this.owner.get(id)!)])),
      readyGraphContractFingerprint:strictReadyGraphContractFingerprint([...this.publicEdges.values()])});
  }
}

export interface SqlExtraPoolTouch {
  readonly poolAddress: string;
  readonly poolId?: string | null;
  readonly poolNamespace?: string | null;
  readonly activity?: PoolActivityRule;
}

interface OwnedSqlEdgeMeta {
  readonly poolKey: string;
  readonly extraPoolKeys?: readonly string[];
  readonly trialPolicies: ReadonlyMap<string, "on-touch" | "each-block"> | undefined;
  readonly allEachBlock: boolean;
  readonly periodicPrivate: ReadonlySet<string> | undefined;
}

/**
 * Immutable startup authority used to mint one current-source execution
 * session. It owns only the instances admitted by the atomic readyGeneration;
 * creating a session re-issues process-local handles and never discovers,
 * backfills, traces or changes topology.
 */
export class StrictProductionRuntimeRoot {
  readonly #poolTouchCounts=new PoolTouchCounts();
  #cachedActivitySource: CanonicalSource | undefined;
  readonly #unadaptedRadar?: UnadaptedActivityRadar;
  readonly #radarPoolMeta?: ReadonlyMap<string, { readonly selectors: readonly string[]; readonly legIds: readonly string[] }>;
  readonly #radarQuotedEdgeIds = new Set<string>();
  readonly #logical?: LogicalRouteIndex;
  readonly #rankProfiles=new Map<string,{economic:readonly string[];assets:readonly string[];thirdPartySupplyIndependentAssets?:readonly string[];managedPool?:{manager:string;poolId:string}}|null>();
  readonly #rankAssets=new Set<string>();
  readonly #assetRankActors?:NonNullable<BlockTouchedStateKeyResolver["rankAssetActors"]>;
  readonly #publishedIndex: StrictReadyPricingIndex;
  readonly #observationBindings = new WeakMap<TokenEdge, {
    readonly fingerprint: string;
    readonly binding: SwapObservationBinding;
  }>();
  readonly resolveSwapObservationBinding: SwapObservationBindingResolver = (edge) => {
    const entry = this.#observationBindings.get(edge);
    return entry && entry.fingerprint === edgeBindingFingerprint(edge) ? entry.binding : null;
  };
  readonly #catalog: FamilyCapabilityCatalog;
  readonly #readySource: CanonicalSource;
  readonly #readyEdgeBindings: ReadonlyMap<CanonicalEdgeId, string>;
  readonly #readyInstances: readonly PreparedFamilyInstance[];
  readonly #instanceIndexesByKey: ReadonlyMap<string, readonly number[]>;
  readonly #pricingIndex: StrictReadyPricingIndex;
  readonly #poolLegs: PoolLegRefreshIndex;
  readonly #extraSqlPoolLegs?: PoolLegRefreshIndex;
  readonly #primaryScopedDispatcher?: ScopedPoolLegDispatcher;
  readonly #extraScopedDispatcher?: ScopedPoolLegDispatcher;
  readonly #invalidatedBindingEdgeIds = new Set<string>();
  #invalidatedBindingVersion = 0;
  readonly #sqlPricePools=new Map<string,string>();
  readonly #sqlExtraPricePools=new Map<string,readonly string[]>();
  readonly #sqlEdgeIdsByPoolKey=new Map<string,string[]>();
  readonly #potentialPerBlockEdgeIds=new Set<string>();
  readonly #verifiedOwnedGraphs=new WeakSet<readonly TokenEdge[]>();
  readonly #ownedSqlEdgeMeta=new WeakMap<TokenEdge,OwnedSqlEdgeMeta>();
  readonly #periodicPrivate = new Set<string>();
  /** Ranking freshness only. No entry here may reach #bindings or #resolve. */
  readonly #trialMarkets:ReadonlyMap<string,ReadonlyMap<string,"on-touch"|"each-block">>;
  readonly #poolLogScopes?: PoolLogScopes;
  readonly #mutationIndexesByDependency: ReadonlyMap<string, readonly CompiledMutationIndex[]>;
  readonly #passiveStateKeysByDependency: ReadonlyMap<string, ReadonlySet<string>>;
  readonly #readyFundingAssetsByFamily: ReadonlyMap<
    FamilyId,
    readonly StrictReadyFundingAsset[]
  >;

  constructor(input: {
    readonly catalog: FamilyCapabilityCatalog;
    readonly readySource: CanonicalSource;
    readonly readyGraph: readonly TokenEdge[];
    readonly logicalRoutes?: ReadonlyMap<string,readonly TokenEdge[]>;
    readonly sqlTrialMarkets?: ReadonlyMap<string,ReadonlyMap<string,"on-touch"|"each-block">>;
    readonly paidAliases?: ReadonlyMap<string,ReadonlyMap<string,string>>;
    readonly poolLogScopes?: PoolLogScopes;
    readonly sqlPoolActivity?: ReadonlyMap<string, PoolActivityRule>;
    readonly sqlExtraPoolTouches?: ReadonlyMap<string, readonly SqlExtraPoolTouch[]>;
    readonly quarantinedStandbyEdgeKeys?: ReadonlySet<string>;
    readonly historicalAssetLogActors?:NonNullable<BlockTouchedStateKeyResolver["rankAssetActors"]>;
    readonly readyInstances: readonly PreparedFamilyInstance[];
    readonly readyFundingAssets: readonly StrictReadyFundingAsset[];
  }) {
    assertCanonicalSource(input.readySource);
    const readyEdgeBindings = new Map<CanonicalEdgeId, string>();
    this.#assetRankActors=input.historicalAssetLogActors;
    const logical=this.#logical=input.logicalRoutes?new LogicalRouteIndex(input.readyGraph,input.logicalRoutes,input.paidAliases):undefined;
    const physicalGraph=logical?.privateGraph??input.readyGraph;
    this.#trialMarkets=input.sqlTrialMarkets??new Map();
    for(const [id,variants] of this.#trialMarkets)
      if(!logical?.publicEdges.has(id)||logical.recipes.get(id)?.length||!variants.size)
        throw Error("SQL trial market must be a public price-only direction");
    for (const edge of physicalGraph) {
      const edgeId = requiredCanonicalEdgeId(edge);
      if (readyEdgeBindings.has(edgeId)) {
        throw new Error(`strict ready Graph duplicates ${edgeId}`);
      }
      readyEdgeBindings.set(edgeId, edgeBindingFingerprint(edge));
    }
    const instanceKeys = new Set<string>();
    const stateKeyByRouteIdentity = new Map<string, string>();
    const instanceIndexesByStateKey = new Map<string, number[]>();
    const instanceIndexesByKey = new Map<string, number[]>();
    const perBlockRefreshStateKeys = new Set<string>();
    const passiveStateKeysByDependency = new Map<string, Set<string>>();
    type Pricing = PreparedFamilyInstance["pricingInstances"][number];
    type Semantics = ReturnType<typeof asPricedFamily>["plugin"]["pricing"];
    const mutationGroups = new Map<Semantics, MutationPricingEntry<
      Pricing["pricingDescriptor"], Pricing["routes"][number]
    >[]>();
    for (let index = 0; index < input.readyInstances.length; index++) {
      const instance = input.readyInstances[index]!;
      const family = input.catalog.forStrictFamily(instance.familyId);
      if (family.plugin.manifest.domain === "funding" || family.plugin.manifest.domain === "claim") {
        throw new Error("Funding/Claim Family cannot enter the ready instance set");
      }
      const key = `${instance.familyId}\u0000${instance.instanceKey}`;
      if (instanceKeys.has(key)) {
        throw new Error(`strict ready instances duplicate ${key}`);
      }
      instanceKeys.add(key);
      const instanceKey = instanceKeyFor(instance);
      const indexes = instanceIndexesByKey.get(instanceKey) ?? [];
      indexes.push(index);
      instanceIndexesByKey.set(instanceKey, indexes);
      for (const pricing of instance.pricingInstances) {
        const semantics = asPricedFamily(family).plugin.pricing;
        const entries = mutationGroups.get(semantics) ?? [];
        entries.push(Object.freeze({ descriptor: pricing.pricingDescriptor,
          routes: pricing.routes, stateKey: pricing.stateKey, dependencies: pricing.dependencies }));
        mutationGroups.set(semantics, entries);
        const stateKey = String(pricing.stateKey).toLowerCase();
        for (const dependency of pricing.dependencies) {
          const key = dependency.toLowerCase();
          const stateKeys = passiveStateKeysByDependency.get(key) ?? new Set<string>();
          stateKeys.add(stateKey);
          passiveStateKeysByDependency.set(key, stateKeys);
        }
        const refreshPolicy = semantics.refreshPolicyForInstance === undefined
          ? semantics.refreshPolicy ?? "on-touch"
          : semantics.refreshPolicyForInstance({ descriptor: pricing.pricingDescriptor, routes: pricing.routes });
        if (refreshPolicy !== "on-touch" && refreshPolicy !== "each-block") {
          throw new Error("pricing.refreshPolicy returned an invalid policy");
        }
        if (refreshPolicy === "each-block") perBlockRefreshStateKeys.add(stateKey);
        if(logical){
          // Ambiguous shared state keys decline rather than alias another
          // private encoding's profile. This capability controls ranking only.
          let profile:{economic:readonly string[];assets:readonly string[];thirdPartySupplyIndependentAssets?:readonly string[];managedPool?:{manager:string;poolId:string}}|null=null;
          try {
            const reported=refreshPolicy==="on-touch"&&semantics.mutation?.historicalRankTriggers?.({
              descriptor:pricing.pricingDescriptor,routes:pricing.routes,stateKey,dependencies:pricing.dependencies});
            const declared=new Set(pricing.dependencies.map(k=>k.toLowerCase()));
            if(reported&&Array.isArray(reported.economic)&&(reported.economic.length||reported.managedPool)&&Array.isArray(reported.assets)&&reported.assets.length){
              const economic=Object.freeze([...new Set(reported.economic)].sort()),assets=Object.freeze([...new Set(reported.assets)].sort());
              const constants=reported.constantIdentifiers??[];
              const managed=reported.managedPool;
              const rawSupply=reported.thirdPartySupplyIndependentAssets??[];
              const supply=Array.isArray(rawSupply)&&!managed&&rawSupply.every(a=>assets.includes(a))
                ?Object.freeze([...new Set(rawSupply)].sort()):undefined;
              const roles=[...economic,...assets,...constants,...(managed?[managed.manager]:[])];
              if((!managed||(typeof managed.poolId==="string"&&/^0x[0-9a-f]{64}$/.test(managed.poolId)&&
                  !/^0x0{64}$/.test(managed.poolId)&&typeof managed.manager==="string"&&!/^0x0{40}$/.test(managed.manager)))&&
                  Array.isArray(constants)&&roles.every(k=>typeof k==="string"&&/^0x[0-9a-f]{40}$/.test(k)&&declared.has(k))&&
                  new Set(roles).size===roles.length&&new Set(roles).size===declared.size)profile=Object.freeze({economic,assets,
                    ...(supply?.length?{thirdPartySupplyIndependentAssets:supply}:{}),
                    ...(managed?{managedPool:Object.freeze({manager:managed.manager,poolId:managed.poolId})}:{})});
            }
          }catch{ /* malformed or absent optional data keeps original ranking work */ }
          if(profile)for(const a of profile.assets)this.#rankAssets.add(a);
          if(!this.#rankProfiles.has(stateKey))this.#rankProfiles.set(stateKey,profile);
          else if(JSON.stringify(this.#rankProfiles.get(stateKey))!==JSON.stringify(profile))this.#rankProfiles.set(stateKey,null);
        }
        const stateIndexes = instanceIndexesByStateKey.get(stateKey) ?? [];
        if (!stateIndexes.includes(index)) stateIndexes.push(index);
        instanceIndexesByStateKey.set(stateKey, stateIndexes);
        for (const route of pricing.routes) {
          const routeIdentity = routeIdentityKey(
            instance.familyId,
            instance.instanceKey,
            route.routeKey,
          );
          const previous = stateKeyByRouteIdentity.get(routeIdentity);
          if (previous !== undefined && previous !== stateKey) {
            throw new Error(
              `strict route has conflicting pricing state keys ${routeIdentity}`,
            );
          }
          stateKeyByRouteIdentity.set(routeIdentity, stateKey);
        }
      }
    }
    const mutationIndexesByDependency = new Map<string, CompiledMutationIndex[]>();
    for (const [semantics, entries] of mutationGroups) {
      const declared = new Set(entries.flatMap(entry => entry.dependencies.map(key => key.toLowerCase())));
      const indexes: readonly CompiledMutationIndex[] = semantics.mutation?.compile !== undefined
        ? [semantics.mutation.compile({ entries: Object.freeze(entries) })]
        : entries.map(entry => ({
            // Compatibility for plugins without a compiler; opaque dependency
            // keys remain valid. No protocol interpretation belongs here.
            dependencies: entry.dependencies,
            affectedStateKeys: ({ observation }) => semantics.mutation === undefined
              ? [entry.stateKey] : semantics.mutation.affectedStateKeys({ ...entry, observation }),
          }));
      for (const returnedIndex of indexes) {
        const index = sealCompiledMutationIndex(returnedIndex);
        for (const dependency of new Set(index.dependencies)) {
          if (typeof dependency !== "string" || !declared.has(dependency.toLowerCase())) {
            throw new Error("compiled mutation index exceeds declared dependencies");
          }
          const key = dependency.toLowerCase();
          const subscribers = mutationIndexesByDependency.get(key) ?? [];
          if (!subscribers.includes(index)) subscribers.push(index);
          mutationIndexesByDependency.set(key, subscribers);
        }
      }
    }
    const poolLegs:PoolLegBinding[]=[];
    this.#pricingIndex = buildStrictReadyPricingIndex({
      registerPoolLeg:row=>{
        if(logical){const parent=logical.owner.get(row.legId);
          if(!parent||row.poolAddress.toLowerCase()!==(parent.observationTarget??parent.target).toLowerCase()||
            canonicalPhysicalPoolId(row.poolId)!==canonicalPhysicalPoolId(parent.observationPoolId??parent.poolId))throw Error("logical route pool differs from Family pricing resource");
        } else poolLegs.push(row);
      },
      registerObservationBinding: (edge, binding) => {
        // Ambiguous execution-specific evidence must not be projected onto
        // another encoding. Single-recipe logical edges retain observations.
        if(logical){const e=logical.owner.get(requiredCanonicalEdgeId(edge))!;
          if(logical.recipes.get(requiredCanonicalEdgeId(e))!.length===1)this.#observationBindings.set(e,{
            fingerprint:edgeBindingFingerprint(e),binding:Object.freeze(binding)});}
        this.#observationBindings.set(edge, {
          fingerprint: edgeBindingFingerprint(edge), binding: Object.freeze(binding),
        });
      },
      catalog: input.catalog,
      source: input.readySource,
      graph: physicalGraph,
      instances: input.readyInstances,
      stateKeyByRouteIdentity,
      instanceIndexesByStateKey,
      perBlockRefreshStateKeys: Object.freeze([...perBlockRefreshStateKeys]),
    });
    const published=logical?.pricing(this.#pricingIndex,input.catalog)??this.#pricingIndex;
    const trialForced=[...this.#trialMarkets].filter(([,v])=>[...v.values()].some(p=>p==="each-block")).map(([id])=>id);
    this.#publishedIndex=trialForced.length?Object.freeze({...published,
      perBlockRefreshStateKeys:Object.freeze([...new Set([...published.perBlockRefreshStateKeys,...trialForced])].sort())}):published;
    const radarAssets = new Set<string>();
    const radarPoolBuilders = new Map<string, { readonly selectors: Set<string>; readonly legIds: Set<string> }>();
    if(logical){
      const extraPoolLegs:PoolLegBinding[]=[];
      const familyScopesBySel = productionFamilyTouchedScopesBySelector();
      const aggRegistry = productionLogScopeRegistry();
      const prodScopes = productionPoolLogScopes();
      const usePerSelectorDispatch =
        input.poolLogScopes === undefined || input.poolLogScopes === prodScopes;
      const primaryBySel = usePerSelectorDispatch ? new Map<string, PoolLegBinding[]>() : undefined;
      const extraBySel = usePerSelectorDispatch ? new Map<string, PoolLegBinding[]>() : undefined;
      for(const [variant,rawKey] of this.#pricingIndex.stateKeyByEdgeKey)
        if(perBlockRefreshStateKeys.has(rawKey))this.#periodicPrivate.add(variant);
      for(const [id,e] of logical.publicEdges){
        if(!e.stateResourceKey||this.#publishedIndex.stateKeyByEdgeKey.get(id)!==id)
          throw Error("SQL leg lacks its published pricing or pool identity");
        const targetAddr=e.observationTarget??e.target;
        if(input.quarantinedStandbyEdgeKeys?.has(id)){
          // Double-defense: keep quarantined State-Stream standby edges 100% isolated from
          // canonical/victim log watchers, passive stateDiff indexes, radar, and per-block refresh.
          const standbyPoolKey=touchedPoolKey(targetAddr,e.observationPoolId??e.poolId);
          this.#sqlPricePools.set(id,standbyPoolKey);
          this.#ownedSqlEdgeMeta.set(e,Object.freeze({poolKey:standbyPoolKey,trialPolicies:undefined,allEachBlock:false,periodicPrivate:undefined}));
          continue;
        }
        const selectorMatch = /^execution:(0x[0-9a-f]{8}):/i.exec(e.adapterId);
        const selector = selectorMatch ? selectorMatch[1]!.toLowerCase() : e.adapterId;
        const famScope = familyScopesBySel.get(selector);
        const activity=input.sqlPoolActivity?.get(id);
        const primaryRow: PoolLegBinding = {legId:id,stateKey:e.stateResourceKey,poolAddress:targetAddr,
          poolId:e.observationPoolId??e.poolId??null,activity};
        poolLegs.push(primaryRow);
        if (primaryBySel) {
          let list = primaryBySel.get(selector);
          if (!list) { list = []; primaryBySel.set(selector, list); }
          list.push(primaryRow);
        }
        const isAssetScoped=activity?.on.includes("asset-scoped-pool")===true&&activity.assets.length>0;
        const assetScopedPoolKeys=isAssetScoped
          ?activity.assets.map(a=>touchedPoolKey(targetAddr,padAssetPoolId(a)))
          :undefined;
        const poolKey=assetScopedPoolKeys?assetScopedPoolKeys[0]!:touchedPoolKey(targetAddr,e.observationPoolId??e.poolId);
        this.#sqlPricePools.set(id,poolKey);
        let poolEdgeIds=this.#sqlEdgeIdsByPoolKey.get(poolKey);
        if(!poolEdgeIds){poolEdgeIds=[];this.#sqlEdgeIdsByPoolKey.set(poolKey,poolEdgeIds);}
        poolEdgeIds.push(id);
        const rawExtras=input.sqlExtraPoolTouches?.get(id);
        let extraPoolKeys:readonly string[]|undefined;
        if((assetScopedPoolKeys&&assetScopedPoolKeys.length>1)||rawExtras?.length){
          const seenExtra=new Set<string>([poolKey]);
          const collectedKeys:string[]=[];
          for(const ak of assetScopedPoolKeys?.slice(1)??[]){
            if(seenExtra.has(ak))continue;
            seenExtra.add(ak);
            collectedKeys.push(ak);
            let depEdgeIds=this.#sqlEdgeIdsByPoolKey.get(ak);
            if(!depEdgeIds){depEdgeIds=[];this.#sqlEdgeIdsByPoolKey.set(ak,depEdgeIds);}
            if(!depEdgeIds.includes(id))depEdgeIds.push(id);
          }
          for(const extra of rawExtras??[]){
            const addr=extra.poolAddress?.toLowerCase();
            if(!addr||!/^0x[0-9a-f]{40}$/.test(addr)||/^0x0{40}$/.test(addr))continue;
            const isExtraAssetScoped=extra.poolId==null&&extra.activity?.on.includes("asset-scoped-pool")===true&&extra.activity.assets.length>0;
            if((famScope?.knownScopedSingletons.has(addr) ?? false) || aggRegistry.knownScopedSingletons.has(addr)){
              assert(extra.poolId!=null||isExtraAssetScoped,`unscoped sqlExtraPoolTouch forbidden on singleton manager ${addr} (leg=${id})`);
            }
            const extraKeysForTouch=isExtraAssetScoped
              ?extra.activity!.assets.map(a=>touchedPoolKey(addr,padAssetPoolId(a)))
              :[touchedPoolKey(addr,extra.poolId??null)];
            let addedAny=false;
            for(const extraKey of extraKeysForTouch){
              if(seenExtra.has(extraKey))continue;
              seenExtra.add(extraKey);
              collectedKeys.push(extraKey);
              addedAny=true;
              let depEdgeIds=this.#sqlEdgeIdsByPoolKey.get(extraKey);
              if(!depEdgeIds){depEdgeIds=[];this.#sqlEdgeIdsByPoolKey.set(extraKey,depEdgeIds);}
              if(!depEdgeIds.includes(id))depEdgeIds.push(id);
            }
            if(addedAny){
              const extraRow: PoolLegBinding = {
                legId:id,
                stateKey:e.stateResourceKey,
                poolAddress:addr,
                poolId:extra.poolId??null,
                poolNamespace:extra.poolNamespace??null,
                activity:extra.poolId!=null?(extra.activity??{on:["pool-id-event"],assets:[]}):extra.activity,
              };
              extraPoolLegs.push(extraRow);
              if (extraBySel) {
                let list = extraBySel.get(selector);
                if (!list) { list = []; extraBySel.set(selector, list); }
                list.push(extraRow);
              }
            }
          }
          if(collectedKeys.length>0){
            extraPoolKeys=Object.freeze(collectedKeys);
            this.#sqlExtraPricePools.set(id,extraPoolKeys);
          }
        }
        radarAssets.add(e.tokenIn.toLowerCase());
        radarAssets.add(e.tokenOut.toLowerCase());
        let radarMeta = radarPoolBuilders.get(poolKey);
        if (!radarMeta) {
          radarMeta = { selectors: new Set<string>(), legIds: new Set<string>() };
          radarPoolBuilders.set(poolKey, radarMeta);
        }
        radarMeta.selectors.add(selector);
        radarMeta.legIds.add(id);
        const trial=this.#trialMarkets.get(id);
        let allEachBlock=false;
        let periodicPrivate:ReadonlySet<string>|undefined;
        if(trial){
          let every=true;
          for(const p of trial.values())if(p!=="each-block"){every=false;break;}
          allEachBlock=trial.size>0&&every;
        }else{
          const recipes=logical.recipes.get(id)!;
          const periodicIds:string[]=[];
          for(const r of recipes){
            const rid=requiredCanonicalEdgeId(r);
            if(this.#periodicPrivate.has(rid))periodicIds.push(rid);
          }
          allEachBlock=recipes.length>0&&periodicIds.length===recipes.length;
          if(periodicIds.length>0)periodicPrivate=new Set(periodicIds);
        }
        if(allEachBlock||periodicPrivate!==undefined||(trial!==undefined&&[...trial.values()].some(p=>p==="each-block"))){
          this.#potentialPerBlockEdgeIds.add(id);
        }
        this.#ownedSqlEdgeMeta.set(e,Object.freeze({poolKey,...(extraPoolKeys?{extraPoolKeys}:{}),trialPolicies:trial,allEachBlock,periodicPrivate}));
      }
      this.#poolLegs=publishedPoolLegIndex(poolLegs);
      if(extraPoolLegs.length>0)this.#extraSqlPoolLegs=new PoolLegRefreshIndex(extraPoolLegs,false);
      if (primaryBySel && primaryBySel.size > 0) {
        const slices: ScopedPoolLegSlice[] = [];
        for (const [sel, rows] of primaryBySel) {
          slices.push({
            scopeId: sel,
            index: publishedPoolLegIndex(rows),
            poolLogScopes: familyScopesBySel.get(sel)?.poolLogScopes ?? prodScopes,
          });
        }
        this.#primaryScopedDispatcher = new ScopedPoolLegDispatcher(slices);
      }
      if (extraBySel && extraBySel.size > 0) {
        const slices: ScopedPoolLegSlice[] = [];
        for (const [sel, rows] of extraBySel) {
          slices.push({
            scopeId: sel,
            index: new PoolLegRefreshIndex(rows, false),
            poolLogScopes: familyScopesBySel.get(sel)?.poolLogScopes ?? prodScopes,
          });
        }
        this.#extraScopedDispatcher = new ScopedPoolLegDispatcher(slices);
      }
    } else this.#poolLegs=new PoolLegRefreshIndex(poolLegs);
    this.#poolLogScopes=input.poolLogScopes;
    const fundingAssetsByFamily = new Map<FamilyId, Map<string, StrictReadyFundingAsset>>();
    for (const entry of input.readyFundingAssets) {
      const family = input.catalog.forStrictFamily(entry.familyId);
      if (family.plugin.manifest.domain !== "funding") {
        throw new Error(
          `strict ready Funding asset references non-Funding ${entry.familyId}`,
        );
      }
      const asset = ethers.getAddress(entry.asset).toLowerCase();
      radarAssets.add(asset);
      const assets = fundingAssetsByFamily.get(entry.familyId) ?? new Map<string, StrictReadyFundingAsset>();
      if (entry.binding && entry.binding.asset.toLowerCase() !== asset) throw new Error("Ready Funding asset/binding differs");
      // A selector may have many providers and pool scopes. Never collapse them by asset/address.
      const key = entry.binding ? hashCanonical(entry.binding as unknown as CanonicalValue) : asset;
      assets.set(key, Object.freeze({ ...entry, asset }));
      fundingAssetsByFamily.set(entry.familyId, assets);
    }
    this.#catalog = input.catalog;
    this.#readySource = Object.freeze({ ...input.readySource });
    this.#readyEdgeBindings = readyEdgeBindings;
    this.#readyInstances = Object.freeze([...input.readyInstances]);
    this.#mutationIndexesByDependency = new Map([...mutationIndexesByDependency].map(
      ([address, indexes]) => [address, Object.freeze(indexes)],
    ));
    this.#passiveStateKeysByDependency = passiveStateKeysByDependency;
    this.#instanceIndexesByKey = new Map([...instanceIndexesByKey].map(
      ([key, indexes]) => [key, Object.freeze(indexes)],
    ));
    this.#readyFundingAssetsByFamily = new Map(
      [...fundingAssetsByFamily.entries()].map(([id, assets]) => [
        id,
        Object.freeze([...assets.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, entry]) => entry)),
      ]),
    );
    if (logical) {
      const poolMeta = new Map<string, { readonly selectors: readonly string[]; readonly legIds: readonly string[] }>();
      for (const [poolKey, meta] of radarPoolBuilders) {
        poolMeta.set(poolKey, Object.freeze({
          selectors: Object.freeze([...meta.selectors].sort()),
          legIds: Object.freeze([...meta.legIds]),
        }));
      }
      this.#radarPoolMeta = poolMeta;
      this.#unadaptedRadar = new UnadaptedActivityRadar({
        trackedAssets: radarAssets,
        classifyPool: (poolAddress, poolId) => {
          const meta = this.#radarPoolMeta?.get(touchedPoolKey(poolAddress, poolId));
          if (!meta) return { known: false };
          let hasQuotedLeg = false;
          for (const legId of meta.legIds) {
            if (this.#radarQuotedEdgeIds.has(legId)) {
              hasQuotedLeg = true;
              break;
            }
          }
          return { known: true, hasQuotedLeg, selectors: meta.selectors };
        },
      });
    }
    Object.freeze(this);
  }

  /** Diagnostic-only update of currently quoted SQL edge IDs for the activity radar. */
  updateRadarQuotedEdges(quotedEdgeIds: Iterable<string>): void {
    try {
      const next = new Set<string>();
      for (const id of quotedEdgeIds) next.add(id);
      this.#radarQuotedEdgeIds.clear();
      for (const id of next) this.#radarQuotedEdgeIds.add(id);
    } catch { /* Diagnostic only. */ }
  }

  /** Incremental O(dirty) update of quoted SQL edge IDs for the activity radar. */
  applyRadarQuotedEdgeDelta(added: Iterable<string>, removed: Iterable<string>): void {
    try {
      for (const id of removed) this.#radarQuotedEdgeIds.delete(id);
      for (const id of added) this.#radarQuotedEdgeIds.add(id);
    } catch { /* Diagnostic only. */ }
  }

  /** Read-only routing metadata for isolated activity diagnostics. */
  blockTouchedDependencyAddresses(): readonly string[] {
    return Object.freeze([...new Set([
      ...this.#mutationIndexesByDependency.keys(),
      ...this.#poolLegs.addresses,
      ...(this.#extraSqlPoolLegs?.addresses ?? []),
    ])]);
  }

  /** Edges whose dynamic Touch binding was invalidated (startup check mismatch or runtime rebind event). */
  isBindingInvalidated(edgeId: string): boolean {
    return this.#invalidatedBindingEdgeIds.has(edgeId);
  }
  invalidatedBindingVersion(): number {
    return this.#invalidatedBindingVersion;
  }
  invalidatedBindingEdgeIds(): ReadonlySet<string> {
    return this.#invalidatedBindingEdgeIds;
  }
  markDynamicBindingMismatch(edgeIds: Iterable<string>): number {
    let added = 0;
    for (const id of edgeIds) {
      if (!this.#invalidatedBindingEdgeIds.has(id)) {
        this.#invalidatedBindingEdgeIds.add(id);
        added++;
      }
    }
    if (added > 0) this.#invalidatedBindingVersion++;
    return added;
  }

  /** Physical pool observations only. A pool may have more than one published
   * resource key. Unscoped manager fallbacks remain refresh work, not pool hits. */
  sqlPoolTouches(observation: Parameters<BlockTouchedStateKeyResolver>[0]) {
    if(!this.#logical)throw Error("SQL pool touches require a SQL startup graph");
    const h=this.#primaryScopedDispatcher
      ?this.#primaryScopedDispatcher.observe(observation)
      :observePoolLegRefresh(this.#poolLegs,observation,this.#poolLogScopes);
    const extra=this.#extraScopedDispatcher
      ?this.#extraScopedDispatcher.observe(observation)
      :this.#extraSqlPoolLegs
        ?observePoolLegRefresh(this.#extraSqlPoolLegs,observation,this.#poolLogScopes)
        :undefined;
    if(
      !extra||
      (!extra.directLegIds.length&&
        !extra.fallbackLegIds.length&&
        !extra.fallbackManagers.length&&
        !extra.invalidatedLegIds.length&&
        !extra.invalidatedManagers.length)
    ){
      return {directPools:h.directPools,poolKeys:h.directStateKeys,touchedPoolKeys:h.touchedPoolKeys,legIds:h.directLegIds,
        unresolvedManagers:h.fallbackManagers,fallbackLegIds:h.fallbackLegIds,
        invalidatedLegIds:h.invalidatedLegIds,invalidatedManagers:h.invalidatedManagers};
    }
    const poolMap=new Map<string,{poolAddress:string;poolId?:string}>();
    for(const p of h.directPools)poolMap.set(touchedPoolKey(p.poolAddress,p.poolId),p);
    for(const p of extra.directPools)poolMap.set(touchedPoolKey(p.poolAddress,p.poolId),p);
    return {
      directPools:[...poolMap.values()],
      poolKeys:[...new Set([...h.directStateKeys,...extra.directStateKeys])],
      touchedPoolKeys:[...new Set([...h.touchedPoolKeys,...extra.touchedPoolKeys])],
      legIds:[...new Set([...h.directLegIds,...extra.directLegIds])],
      unresolvedManagers:[...new Set([...h.fallbackManagers,...extra.fallbackManagers])],
      fallbackLegIds:[...new Set([...h.fallbackLegIds,...extra.fallbackLegIds])],
      invalidatedLegIds:[...new Set([...h.invalidatedLegIds,...extra.invalidatedLegIds])],
      invalidatedManagers:[...new Set([...h.invalidatedManagers,...extra.invalidatedManagers])],
    };
  }

  /** Stable per Ready root: the reader's derived cache cannot cross this binding. */
  readonly resolveBlockTouchedStateKeys: BlockTouchedStateKeyResolver = Object.freeze(Object.assign(
    ((observation, block, countHit, physicalHit) => {
    const address = observation.kind === "log" ? observation.address : observation.target;
    const indexes = this.#mutationIndexesByDependency.get(address.toLowerCase());
    const pool=this.#primaryScopedDispatcher
      ?this.#primaryScopedDispatcher.observe(observation)
      :observePoolLegRefresh(this.#poolLegs,observation,this.#poolLogScopes);
    const extra=this.#logical
      ?(this.#extraScopedDispatcher
          ?this.#extraScopedDispatcher.observe(observation)
          :this.#extraSqlPoolLegs
            ?observePoolLegRefresh(this.#extraSqlPoolLegs,observation,this.#poolLogScopes)
            :undefined)
      :undefined;
    const hitLegIds=extra?.legIds.length?[...new Set([...pool.legIds,...extra.legIds])]:pool.legIds;
    const hitPoolKeys=extra?.touchedPoolKeys.length?[...new Set([...pool.touchedPoolKeys,...extra.touchedPoolKeys])]:pool.touchedPoolKeys;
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
    // The wider set still belongs to Exact/receipt policy. Enumeration's
    // market keys require an actually identified physical pool.
    physicalHit?.(hitLegIds,hitPoolKeys);
    if (countHit) {
      countHit(
        invalidatedLegIds || invalidatedManagers
          ? {
              ...pool,
              ...(invalidatedLegIds ? { invalidatedLegIds } : {}),
              ...(invalidatedManagers ? { invalidatedManagers } : {}),
            }
          : pool,
      );
    }
    if (indexes === undefined && !hitLegIds.length) return [];
    let source = this.#cachedActivitySource;
    if (
      source === undefined ||
      source.number !== block.number ||
      source.hash !== block.hash ||
      source.generation !== this.#readySource.generation
    ) {
      source = Object.freeze({ ...block, generation: this.#readySource.generation });
      assertCanonicalSource(source);
      this.#cachedActivitySource = source;
    }
    if (indexes === undefined) {
      return this.#logical ? hitLegIds : pool.stateKeys;
    }
    const currentObservation: UnifiedObservation = { ...observation, source };
    const touched = new Set<string>();
    for (const index of indexes) {
      const keys = index.affectedStateKeys({ observation: currentObservation });
      for (const key of keys) touched.add(key.toLowerCase());
    }
    const published=this.#logical?.translate(touched,"public")??touched;
    for(const key of this.#logical?hitLegIds:pool.stateKeys)published.add(key);
    return [...published];
    }) as BlockTouchedStateKeyResolver, {
      poolTouchCounts:()=>this.#logical?this.#poolTouchCounts:undefined,
      unadaptedActivityRadar:()=>this.#logical?this.#unadaptedRadar:undefined,
      observeRawBlockLogs:(
        logs: Parameters<NonNullable<BlockTouchedStateKeyResolver["observeRawBlockLogs"]>>[0],
        block: Parameters<NonNullable<BlockTouchedStateKeyResolver["observeRawBlockLogs"]>>[1],
        mode: string,
      )=>{
        this.#unadaptedRadar?.observeBlockLogs(block,logs,mode);
      },
      supportsPhysicalRankingScope:()=>!!this.#logical&&!!this.#assetRankActors&&this.#rankAssets.size>0,
      supportsSqlPoolPriceScope:()=>!!this.#logical,
      commitCanonicalBindingInvalidations: (legIds: readonly string[]) =>
        this.markDynamicBindingMismatch(legIds),
      rankAssetActors:(log:Extract<Parameters<BlockTouchedStateKeyResolver>[0],{kind:"log"}>)=>
        this.#rankAssets.has(log.address)?this.#assetRankActors?.(log)??null:undefined,
      passiveStateKeys: (addresses: readonly string[], block: { readonly number: number; readonly hash: string },countHit?:(hit:PhysicalHit)=>void,physicalHit?:(ids:readonly string[],poolKeys?:readonly string[])=>void): readonly string[] => {
        assertCanonicalSource({ ...block, generation: this.#readySource.generation });
        const pool=observePoolBalanceRefresh(this.#poolLegs,addresses);
        const extra=this.#logical&&this.#extraSqlPoolLegs
          ? observePoolBalanceRefresh(this.#extraSqlPoolLegs,addresses.filter(a=>!this.#extraSqlPoolLegs!.isManager(a)))
          : undefined;
        const hitLegIds=extra?.legIds.length?[...new Set([...pool.legIds,...extra.legIds])]:pool.legIds;
        const hitPoolKeys=extra?.touchedPoolKeys.length?[...new Set([...pool.touchedPoolKeys,...extra.touchedPoolKeys])]:pool.touchedPoolKeys;
        physicalHit?.(hitLegIds,hitPoolKeys);
        countHit?.(pool);
        const keys = new Set<string>();
        for (const address of addresses) for (const key of this.#passiveStateKeysByDependency.get(address.toLowerCase()) ?? []) keys.add(key);
        const published=this.#logical?.translate(keys,"public")??keys;
        for(const key of this.#logical?hitLegIds:pool.stateKeys)published.add(key);
        return [...published];
      },
    }));

  async createSession(input: {
    readonly source: CanonicalSource;
    readonly runtime: CentralAdapterRuntime;
    readonly fundingAssets: readonly string[];
    readonly kind?: StrictProductionSessionKind;
    readonly control?: AdapterWorkControl;
    readonly touchedPools?: ReadonlySet<string>;
    /** Optional instance scope; pricing uses it for newly enabled Ready edges only. */
    readonly requiredEdgeIds?: ReadonlySet<string>;
    /** Optional same-source Funding outcome cache (scoped to exact number/hash/generation). */
    readonly sourceFundingCache?: StrictSourceFundingCache;
  }): Promise<StrictProductionRuntimeSession> {
    const sessionStartedAtMs = Date.now();
    assertCanonicalSource(input.source);
    input.runtime.generationFence.assertCurrent(
      input.source.generation,
      input.source,
    );

    const routes: {
      readonly family: LoadedFamilyPlugin;
      readonly descriptor: PreparedFamilyInstance["descriptor"];
      readonly route: PreparedFamilyInstance["routes"][number];
      readonly handle: FamilyRouteRuntimeHandle;
    }[] = [];
    const creditRoutes = [] as ReturnType<typeof projectCreditRouteGraph>[];
    const pricingByHandle = new Map<
      FamilyRouteRuntimeHandle | CreditRouteRuntimeHandle,
      StrictCurrentRoutePricing
    >();
    const kind = input.kind ?? "pricing";
    const logical=this.#logical;
    const requested=input.requiredEdgeIds;
    const requiredEdgeIds = requested&&logical?new Set([...requested].flatMap(id=>{
      const variants=logical.recipes.get(id);if(!variants)throw Error("unknown logical route requested");
      return variants.map(requiredCanonicalEdgeId);
    })):requested;
    const touched=input.touchedPools&&logical?logical.translate(input.touchedPools,"private"):input.touchedPools;
    const requiredInstanceKeys = requiredEdgeIds === undefined
      ? undefined
      : requiredInstanceKeysForEdges(
          this.#pricingIndex.instanceKeyByEdgeKey,
          requiredEdgeIds,
        );
    let selectedPricingInstanceIndexes = kind === "pricing"
      ? touched === undefined
        ? Array.from({ length: this.#readyInstances.length }, (_, index) => index)
        : selectedInstanceIndexesForTouchedPools(
            this.#pricingIndex.instanceIndexesByStateKey,
            this.#pricingIndex.perBlockRefreshStateKeys.length === 0 ? touched
              : new Set([...touched, ...this.#pricingIndex.perBlockRefreshStateKeys]),
          )
      : [];
    if (kind === "pricing" && requiredEdgeIds !== undefined) {
      // A shared instance key does not authorize reads of another Family.
      const requiredOwners = new Map<string, Set<string>>();
      for (const edgeId of requiredEdgeIds) {
        const key = this.#pricingIndex.instanceKeyByEdgeKey.get(edgeId)!;
        const owners = requiredOwners.get(key) ?? new Set<string>();
        owners.add(this.#pricingIndex.familyIdByEdgeKey.get(edgeId)!);
        requiredOwners.set(key, owners);
      }
      selectedPricingInstanceIndexes = selectedPricingInstanceIndexes.filter(index => {
        const instance = this.#readyInstances[index]!;
        return requiredOwners.get(instanceKeyFor(instance))?.has(instance.familyId);
      });
    }
    // Preserve the old instance-key selection and Ready order, including
    // different Families sharing a key, without scanning all Ready instances.
    const selectedExactInstances = kind !== "pricing" && requiredInstanceKeys !== undefined
      ? [...new Set([...requiredInstanceKeys].flatMap((key) =>
          this.#instanceIndexesByKey.get(key) ?? []
        ))].sort((left, right) => left - right).map((index) => this.#readyInstances[index]!)
      : this.#readyInstances;
    let refreshedInstanceCount = 0;
    const skippedCleanInstanceCount = kind === "pricing" &&
        (input.touchedPools !== undefined || requiredEdgeIds !== undefined)
      ? this.#readyInstances.length - selectedPricingInstanceIndexes.length
      : 0;
    let failedInstanceCount = 0;
    let pricingMs = 0;
    // Diagnosis only. The exact branch re-issues source-bound authorities and
    // route handles before route projection starts, so these counters exist
    // only to attribute that gap; they never gate or reorder any work.
    let exactAuthorityReissueMs = 0;
    let exactRouteHandleReissueMs = 0;
    let exactFlattenMs = 0;

    const prepareFunding = async () => {
      const startedAtMs = Date.now();
      const requestedAssets = new Set(input.fundingAssets.map(cachedLowerAddress));
      const fundingCache =
        input.sourceFundingCache !== undefined &&
        input.sourceFundingCache.sourceNumber === input.source.number &&
        input.sourceFundingCache.sourceHash === input.source.hash.toLowerCase() &&
        input.sourceFundingCache.generation === input.source.generation
          ? input.sourceFundingCache
          : undefined;
      type FundingFamilyWork = {
        readonly family: LoadedFamilyBox;
        readonly assets: readonly string[];
        readonly resourceBindings: readonly NonNullable<StrictReadyFundingAsset["binding"]>[];
        readonly cached?: CachedFamilyFundingResult;
      };
      const work: FundingFamilyWork[] = [];
      for (const family of this.#catalog.listAll()) {
        if (family.plugin.manifest.domain !== "funding") continue;
        const fid = family.plugin.manifest.familyId;
        const entries = (this.#readyFundingAssetsByFamily.get(fid) ?? []).filter((entry) =>
          requestedAssets.has(entry.asset),
        );
        if (entries.length === 0) continue;
        const assets = [...new Set(entries.map(entry => entry.asset))];
        const cached = fundingCache?.byFamily.get(fid);
        if (cached !== undefined && assets.every(asset => cached.queriedAssets.has(asset))) {
          work.push({ family, assets, resourceBindings: [], cached });
        } else {
          const resourceBindings = entries.flatMap(entry => entry.binding ? [entry.binding] : []);
          work.push({ family, assets, resourceBindings });
        }
      }
      // Independent source-pinned reads; settlement and publication retain
      // catalog order, including the first rejected Family.
      const settled = await Promise.allSettled(work.map(async (item) => {
        if (item.cached !== undefined) {
          const assetSet = new Set(item.assets);
          return {
            family: item.family,
            outcomes: item.cached.outcomes.filter(o => assetSet.has(cachedLowerAddress(o.asset))),
            bindings: item.cached.bindings.filter(b => assetSet.has(cachedLowerAddress(b.offer.asset))),
          };
        }
        const { family, assets, resourceBindings } = item;
        const result = await executeFundingFamilyLiquidity({
          family,
          assets,
          bindings: resourceBindings,
          source: input.source,
          generation: input.source.generation,
          runtime: input.runtime,
          ...(input.control === undefined ? {} : { control: input.control }),
          publisher: Object.freeze({ publish() {} }),
        });
        const bindings = result.offers.map((offer) => Object.freeze({ family, offer }));
        if (
          fundingCache !== undefined &&
          result.outcomes.length > 0 &&
          result.outcomes.every((outcome) => outcome.status === "verified")
        ) {
          const prev = fundingCache.byFamily.get(family.plugin.manifest.familyId);
          if (prev === undefined || assets.length >= prev.queriedAssets.size) {
            fundingCache.byFamily.set(family.plugin.manifest.familyId, {
              queriedAssets: new Set(assets),
              bindings,
              outcomes: result.outcomes,
            });
          }
        }
        return { family, outcomes: result.outcomes, bindings };
      }));
      const failure = settled.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failure !== undefined) throw failure.reason;
      const bindings: FundingBinding[] = [];
      const outcomes: FundingInstanceOutcome[] = [];
      for (const entry of settled) {
        if (entry.status !== "fulfilled") continue;
        outcomes.push(...entry.value.outcomes);
        bindings.push(...entry.value.bindings);
      }
      return {
        bindings, outcomes, requestedAssetCount: requestedAssets.size,
        fundingMs: Math.max(0, Date.now() - startedAtMs),
      };
    };
    let earlyFunding: PromiseSettledResult<Awaited<ReturnType<typeof prepareFunding>>> | undefined;

    const pricingStartedAtMs = Date.now();
    if (kind === "pricing") {
      /*
       * Ready instances refresh independently through the shared transport
       * (each refresh already fans its own requests out in parallel), so the
       * session refresh runs them under bounded concurrency. Results are
       * collected per index and flattened in original ready order, preserving
       * route/credit ordering and the ready-topology assertion.
       */
      // A ready pricing instance normally emits one small eth_call.  The
      // local Reth endpoint sustains this bounded fan-out; keeping it high
      // enough to finish the full ready set within one block cadence avoids
      // turning a producer generation into a permanent N-1 backlog.
      const refreshConcurrency = Math.max(
        1,
        Math.min(128, selectedPricingInstanceIndexes.length),
      );
      const refreshedOutcomes = new Map<number, InstanceRefreshOutcome>();
      let refreshCursor = 0;
      const refreshWorkers = Array.from(
        { length: refreshConcurrency },
        async () => {
          for (;;) {
            const selectedIndex = refreshCursor++;
            if (selectedIndex >= selectedPricingInstanceIndexes.length) return;
            const index = selectedPricingInstanceIndexes[selectedIndex]!;
            const readyInstance = this.#readyInstances[index]!;
            try {
              refreshedInstanceCount++;
              refreshedOutcomes.set(index, await this.refreshReadyInstancePricing({
                readyInstance,
                source: input.source,
                runtime: input.runtime,
                ...(input.control === undefined ? {} : { control: input.control }),
              }));
            } catch (error) {
              failedInstanceCount++;
              // A dirty read failure is a real unresolved result. Keep the
              // edge shell, but never turn it into a carried price.
              refreshedOutcomes.set(index, this.unresolvedInstanceRoutes({
                readyInstance,
                source: input.source,
                reason: error instanceof Error ? error.message : String(error),
              }));
            }
          }
        },
      );
      // A rejected worker must not leave sibling refresh loops running after
      // createSession() has failed. Replay resets and live next-generation
      // preparation both assume the previous generation has fully quiesced;
      // Promise.all() returned on the first rejection and let those siblings
      // leak I/O into the next generation.
      // Funding needs no prices or route projection. Observe and settle both
      // branches before projection, but retain pricing/projection error priority.
      // This can issue Funding on a pass that later fails route projection.
      // Logical settlement does not replace the caller-owned backend drain.
      const [refreshSettled, [fundingResult]] = await Promise.all([
        Promise.allSettled(refreshWorkers).then((results) => {
          pricingMs = Math.max(0, Date.now() - pricingStartedAtMs);
          return results;
        }),
        Promise.allSettled([prepareFunding()]),
      ]);
      earlyFunding = fundingResult;
      const refreshFailure = refreshSettled.find(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      );
      if (refreshFailure !== undefined) throw refreshFailure.reason;
      const flattenStartedAtMs = Date.now();
      for (const index of selectedPricingInstanceIndexes) {
        const outcome = refreshedOutcomes.get(index);
        if (outcome === undefined) {
          throw new Error("strict ready instance refresh did not complete");
        }
        routes.push(...outcome.routes);
        creditRoutes.push(...outcome.creditRoutes);
        for (const [handle, pricing] of outcome.pricing) {
          pricingByHandle.set(handle, pricing);
        }
      }
      pricingMs += Math.max(0, Date.now() - flattenStartedAtMs);
    } else {
      /*
       * Exact/solver stages already have a coarse producer snapshot. They
       * need source-bound route authorities, not another all-instance
       * current-pricing read. Re-issuing the process-local handles is purely
       * local and keeps exact work on the pinned source without paying the
       * producer's 3k-instance refresh cost a second time.
       */
      for (const readyInstance of selectedExactInstances) {
        const strictFamily = this.#catalog.forStrictFamily(
          readyInstance.familyId,
        );
        if (strictFamily.plugin.manifest.domain === "credit") {
          const currentAuthority = reissuePreparedInstanceAuthority({
            family: strictFamily,
            instance: readyInstance,
            source: input.source,
            generation: input.source.generation,
          });
          const currentInstance = isPricedFamily(strictFamily)
            ? reissuePreparedInstanceRouteHandles({
                family: strictFamily,
                instance: currentAuthority,
                source: input.source,
                generation: input.source.generation,
              })
            : currentAuthority;
          const publication = prepareCreditFamilyRoutes({
            family: strictFamily,
            instance: currentInstance,
            source: input.source,
            generation: input.source.generation,
          });
          creditRoutes.push(...publication.routes.map((route) =>
            projectCreditRouteGraph({ family: strictFamily, route })
          ));
          continue;
        }
        const family = this.#catalog.forFamily(readyInstance.familyId);
        const handlesStartedAtMs = Date.now();
        // Route reissue owns the complete authority/metadata boundary. A
        // preliminary owner would copy and fingerprint the same pricing twice.
        const currentInstance = reissuePreparedInstanceRouteHandles({
          family,
          instance: readyInstance,
          source: input.source,
          generation: input.source.generation,
        });
        exactRouteHandleReissueMs += Math.max(0, Date.now() - handlesStartedAtMs);
        const flattenStartedAtMs = Date.now();
        routes.push(...currentInstance.routes.map((route, index) => ({
          family,
          descriptor: currentInstance.descriptor,
          route,
          handle: currentInstance.routeHandles[index]!,
        })));
        exactFlattenMs += Math.max(0, Date.now() - flattenStartedAtMs);
      }
    }

    const routeProjectionStartedAtMs = Date.now();
    const view = buildFamilyRouteGraphView({ routes, creditRoutes });
    assertSameReadyTopology(this.#readyEdgeBindings, view.edges);
    assertRequiredEdgeIdsPresent(view.edges, requiredEdgeIds);
    const bindings = new Map<CanonicalEdgeId, StrictRouteBinding>();
    const currentPricing = new Map<
      CanonicalEdgeId,
      StrictCurrentRoutePricing
    >();
    const stateKeyByEdge = new Map<CanonicalEdgeId, string>();
    for (const projected of view.routes) {
      const strictFamily = this.#catalog.forStrictFamily(
        projected.handle.familyId,
      );
      const binding: StrictRouteBinding = strictFamily.plugin.manifest.domain === "credit"
        ? Object.freeze({
            kind: "credit" as const,
            family: strictFamily,
            handle: projected.handle as CreditRouteRuntimeHandle,
            edge: projected.edge,
          })
        : Object.freeze({
            kind: "route" as const,
            family: this.#catalog.forFamily(projected.handle.familyId),
            handle: projected.handle as FamilyRouteRuntimeHandle,
            edge: projected.edge,
          });
      bindings.set(projected.edge.canonicalEdgeId, binding);
      const stateKey = this.#pricingIndex.stateKeyByRouteIdentity.get(
        routeIdentityKey(
          projected.handle.familyId,
          projected.handle.instanceKey,
          projected.handle.routeKey,
        ),
      );
      if (stateKey !== undefined) {
        stateKeyByEdge.set(projected.edge.canonicalEdgeId, stateKey);
      }
      const pricing = pricingByHandle.get(binding.handle);
      if (pricing !== undefined) {
        currentPricing.set(
          projected.edge.canonicalEdgeId,
          bindCurrentPricingToEdge(pricing, projected.edge),
        );
      }
    }

    const routeProjectionMs = Math.max(
      0,
      Date.now() - routeProjectionStartedAtMs,
    );
    if (earlyFunding?.status === "rejected") throw earlyFunding.reason;
    const funding = earlyFunding?.status === "fulfilled"
      ? earlyFunding.value
      : await prepareFunding();
    let fundingBindings: readonly FundingBinding[] = funding.bindings;
    let fundingOutcomes: readonly FundingInstanceOutcome[] = funding.outcomes;
    if (kind === "pricing") {
      // Early Funding success cannot outlive its caller or generation while
      // pricing/projection finishes. Preserve unresolved/no-offer publication,
      // not a new whole-session rejection on preparation settlement.
      ({ bindings: fundingBindings, outcomes: fundingOutcomes } = fundingForPublication(
        fundingBindings, fundingOutcomes, input.source, input.runtime, input.control,
      ));
    }
    const selectedInstanceCount = kind === "pricing"
      ? selectedPricingInstanceIndexes.length
      : selectedExactInstances.length;
    const creationTiming: StrictProductionSessionCreationTiming = Object.freeze({
      readyInstanceCount: this.#readyInstances.length,
      selectedInstanceCount,
      refreshedInstanceCount,
      skippedCleanInstanceCount,
      failedInstanceCount,
      requestedFundingAssetCount: funding.requestedAssetCount,
      fundingOfferCount: fundingBindings.length,
      projectedRouteCount: view.routes.length,
      cleanAuthorityReissueCount: 0,
      pricingMs,
      fundingMs: funding.fundingMs,
      routeProjectionMs,
      exactAuthorityReissueMs,
      exactRouteHandleReissueMs,
      exactFlattenMs,
      totalMs: Math.max(0, Date.now() - sessionStartedAtMs),
      heapUsedBytes: process.memoryUsage().heapUsed,
    });
    return new StrictProductionRuntimeSession({
      catalog: this.#catalog,
      source: input.source,
      runtime: input.runtime,
      readySource: this.#readySource,
      edges: logical ? [...new Set([
        ...view.edges.map(e=>logical.owner.get(requiredCanonicalEdgeId(e))!),
        ...[...logical.publicEdges.values()].filter(e=>logical.recipes.get(requiredCanonicalEdgeId(e))!.length===0 &&
          (!requested||requested.has(requiredCanonicalEdgeId(e))) &&
          (!input.touchedPools||input.touchedPools.has(this.#publishedIndex.stateKeyByEdgeKey.get(requiredCanonicalEdgeId(e))!)))
      ])] : view.edges,
      logical,
      bindings,
      currentPricing,
      stateKeyByEdge,
      fundingBindings,
      fundingOutcomes,
      pricingComplete: kind === "pricing",
      creationTiming,
      pricingIndex: this.#publishedIndex,
    });
  }

  /** Static ownership/index data shared by all source-bound sessions. */
  pricingIndex(): StrictReadyPricingIndex {
    return this.#publishedIndex;
  }

  /** Membership in the startup SQL table, not proof a variant executed. */
  ownsSqlMarketVariant(edge:TokenEdge,variant:string):boolean {
    const logical=this.#logical;
    if(!logical)return false;
    const meta=this.#ownedSqlEdgeMeta.get(edge);
    if(meta!==undefined)return logical.owner.get(variant)===edge||meta.trialPolicies?.has(variant)===true;
    const id=edge.canonicalEdgeId, owner=id&&logical.publicEdges.get(id);
    return !!owner && (logical.owner.get(variant)===owner||this.#trialMarkets.get(id!)?.has(variant)===true) && (owner===edge ||
      (edgeBindingFingerprint(owner)===edgeBindingFingerprint(edge) &&
       blockScanEdgeMetadataFingerprint(owner)===blockScanEdgeMetadataFingerprint(edge)));
  }

  /** Scheduling historical indications for enumeration only. It cannot mint
   * an execution receipt, establish a current paid prefix or fund a route. */
  sqlPoolPriceRefreshPlan(original:ReadonlySet<string>,base:{number:number;hash:string},target:{number:number;hash:string}){
    const logical=this.#logical,scope=sqlPoolPriceActivityScope(original,this.resolveBlockTouchedStateKeys,base,target);
    if(!logical||!scope)return;
    const reasonFor=(edge:TokenEdge,verifiedVariant?:string):"pool"|"per-block"|"unverified"|undefined=>{
      const meta=this.#ownedSqlEdgeMeta.get(edge);
      if(meta!==undefined){
        if(scope.touchedPoolKey(meta.poolKey)||meta.extraPoolKeys?.some(k=>scope.touchedPoolKey(k)))return "pool";
        if(meta.trialPolicies!==undefined){
          if(verifiedVariant===undefined)return meta.allEachBlock?"per-block":undefined;
          const policy=meta.trialPolicies.get(verifiedVariant);
          return !policy?"unverified":policy==="each-block"?"per-block":undefined;
        }
        if(verifiedVariant!==undefined&&logical.owner.get(verifiedVariant)!==edge)return "unverified";
        if(verifiedVariant!==undefined?meta.periodicPrivate?.has(verifiedVariant)===true:meta.allEachBlock)return "per-block";
        return undefined;
      }
      const id=edge.canonicalEdgeId,owned=id&&logical.publicEdges.get(id),key=id&&this.#sqlPricePools.get(id);
      if(!id||!owned||!key||(owned!==edge&&(edgeBindingFingerprint(owned)!==edgeBindingFingerprint(edge)||
        blockScanEdgeMetadataFingerprint(owned)!==blockScanEdgeMetadataFingerprint(edge))))return "unverified";
      if(scope.touchedPoolKey(key)||this.#sqlExtraPricePools.get(id)?.some(k=>scope.touchedPoolKey(k)))return "pool";
      const trial=this.#trialMarkets.get(id);
      if(trial){
        if(verifiedVariant===undefined)return [...trial.values()].every(p=>p==="each-block")?"per-block":undefined;
        const policy=trial.get(verifiedVariant);return !policy?"unverified":policy==="each-block"?"per-block":undefined;
      }
      const recipes=logical.recipes.get(id)!;
      if(verifiedVariant!==undefined&&logical.owner.get(verifiedVariant)!==owned)return "unverified";
      // A dormant every-block alternative isn't a request to refresh the
      // whole market. Without a prior winner only an unconditional policy
      // shared by all its bound alternatives is a per-block declaration.
      if(verifiedVariant!==undefined?this.#periodicPrivate.has(verifiedVariant):
        recipes.length>0&&recipes.every(r=>this.#periodicPrivate.has(requiredCanonicalEdgeId(r))))return "per-block";
      // Rank profiles include execution/configuration addresses. They do not
      // register a pool-price notification. Exact keeps its original input.
      return undefined;
    };
    const candidateRefreshEdgeIds=scope.touchedPoolKeys===undefined?undefined:(graphEdges:readonly TokenEdge[]):ReadonlySet<string>|undefined=>{
      if(!this.#verifiedOwnedGraphs.has(graphEdges)){
        for(const e of graphEdges){
          if(this.#ownedSqlEdgeMeta.has(e))continue;
          const id=e.canonicalEdgeId,owned=id&&logical.publicEdges.get(id),key=id&&this.#sqlPricePools.get(id);
          if(!id||!owned||!key||(owned!==e&&(edgeBindingFingerprint(owned)!==edgeBindingFingerprint(e)||
            blockScanEdgeMetadataFingerprint(owned)!==blockScanEdgeMetadataFingerprint(e))))return undefined;
        }
        if(Object.isFrozen(graphEdges))this.#verifiedOwnedGraphs.add(graphEdges);
      }
      const out=new Set<string>(this.#potentialPerBlockEdgeIds);
      for(const pk of scope.touchedPoolKeys!){
        const ids=this.#sqlEdgeIdsByPoolKey.get(pk);
        if(ids)for(const id of ids)out.add(id);
      }
      return out;
    };
    return Object.freeze({planOwner:this,reasonFor,shouldRefresh:(edge:TokenEdge,verifiedVariant?:string)=>reasonFor(edge,verifiedVariant)!==undefined,
      ...(candidateRefreshEdgeIds?{candidateRefreshEdgeIds}:{}),
      // Diagnostic only: legacy execution safety may explicitly consider an
      // unallocated manager balance/event. Never report it as a proven pool.
      hasUnscopedPoolEvidence:(edge:TokenEdge)=>{
        const id=edge.canonicalEdgeId,meta=this.#ownedSqlEdgeMeta.get(edge),key=meta?.poolKey??(id?this.#sqlPricePools.get(id):undefined);
        const extraKeys=meta?.extraPoolKeys??(id?this.#sqlExtraPricePools.get(id):undefined);
        return !!id&&!!key&&scope.poolDirty(id)&&!scope.touchedPoolKey(key)&&!extraKeys?.some(k=>scope.touchedPoolKey(k));
      }});
  }

  /** Only interprets activity actually returned by this immutable root. The
   * consumer separately authenticates the old paid indication and topology.
   * A true value is never current pricing or a transferable execution proof. */
  historicalRankingPolicy(original:ReadonlySet<string>,base:{number:number;hash:string},target:{number:number;hash:string}){
    const logical=this.#logical;
    const scope=physicalRankingScope(original,this.resolveBlockTouchedStateKeys,base,target);
    if(!scope||!logical||!this.resolveBlockTouchedStateKeys.supportsPhysicalRankingScope?.())return;
    return {isCleanOnTouchReceipt:(edge:TokenEdge,stateKey:string,variantId:string):boolean=>{
      const id=edge.canonicalEdgeId;
      if(!id||stateKey!==this.#publishedIndex.stateKeyByEdgeKey.get(id)||scope.poolDirty(id))return false;
      const owner=logical.owner.get(variantId),raw=this.#pricingIndex.stateKeyByEdgeKey.get(variantId);
      if(!owner||owner!==logical.publicEdges.get(id)||!raw)return false;
      if(owner!==edge&&(edgeBindingFingerprint(owner)!==edgeBindingFingerprint(edge)||
        blockScanEdgeMetadataFingerprint(owner)!==blockScanEdgeMetadataFingerprint(edge)))return false;
      const profile=this.#rankProfiles.get(raw);
      const holder=(owner.observationTarget??owner.target).toLowerCase();
      if(profile?.managedPool&&(holder!==profile.managedPool.manager||owner.observationPoolId!==profile.managedPool.poolId||
        !this.#poolLegs.forPool(holder,profile.managedPool.poolId).legIds.includes(id)))return false;
      return !!profile&&!profile.economic.some(a=>scope.addressDirty(a))&&
        !profile.assets.some(a=>scope.uncertainAsset(a,profile.thirdPartySupplyIndependentAssets?.includes(a))||(owner.observationPoolId==null&&scope.assetHolder(a,holder)));
    }};
  }

  /** Only narrows the added each-block rule, never actual pool/dependency activity.
   * A source-bound caller must independently verify the funded receipt that supplies variantId. */
  isOnTouchReceiptVariant(edge:TokenEdge,stateKey:string,variantId:string):boolean {
    const logical=this.#logical, id=edge.canonicalEdgeId;
    if(!logical||!id||!logical.onTouchAlternatives.has(variantId)||this.#publishedIndex.stateKeyByEdgeKey.get(id)!==stateKey)return false;
    const owner=logical.owner.get(variantId);
    return owner!==undefined && owner===logical.publicEdges.get(id) && (owner===edge ||
      (edgeBindingFingerprint(owner)===edgeBindingFingerprint(edge) &&
       blockScanEdgeMetadataFingerprint(owner)===blockScanEdgeMetadataFingerprint(edge)));
  }

  private unpricedInstanceRoutes(input: {
    readonly readyInstance: PreparedFamilyInstance;
    readonly source: CanonicalSource;
  }): InstanceRefreshOutcome {
    const strictFamily = this.#catalog.forStrictFamily(input.readyInstance.familyId);
    if (strictFamily.plugin.manifest.domain === "credit") {
      const currentAuthority = reissuePreparedInstanceAuthority({
        family: strictFamily,
        instance: input.readyInstance,
        source: input.source,
        generation: input.source.generation,
      });
      const currentInstance = isPricedFamily(strictFamily)
        ? reissuePreparedInstanceRouteHandles({
            family: strictFamily,
            instance: currentAuthority,
            source: input.source,
            generation: input.source.generation,
          })
        : currentAuthority;
      const publication = prepareCreditFamilyRoutes({
        family: strictFamily,
        instance: currentInstance,
        source: input.source,
        generation: input.source.generation,
      });
      return Object.freeze({
        routes: Object.freeze([]),
        creditRoutes: Object.freeze(publication.routes.map((route) =>
          projectCreditRouteGraph({ family: strictFamily, route })
        )),
        pricing: Object.freeze([]),
      });
    }
    const family = this.#catalog.forFamily(input.readyInstance.familyId);
    const currentAuthority = reissuePreparedInstanceAuthority({
      family,
      instance: input.readyInstance,
      source: input.source,
      generation: input.source.generation,
    });
    const currentInstance = reissuePreparedInstanceRouteHandles({
      family,
      instance: currentAuthority,
      source: input.source,
      generation: input.source.generation,
    });
    return Object.freeze({
      routes: Object.freeze(currentInstance.routes.map((route, index) => ({
        family,
        descriptor: currentInstance.descriptor,
        route,
        handle: currentInstance.routeHandles[index]!,
      }))),
      creditRoutes: Object.freeze([]),
      pricing: Object.freeze([]),
    });
  }

  private unresolvedInstanceRoutes(input: {
    readonly readyInstance: PreparedFamilyInstance;
    readonly source: CanonicalSource;
    readonly reason: string;
  }): InstanceRefreshOutcome {
    const unpriced = this.unpricedInstanceRoutes(input);
    const family = this.#catalog.forStrictFamily(input.readyInstance.familyId);
    if (!isPricedFamily(family)) return unpriced;
    const handles = [
      ...unpriced.routes.map(({ handle }) => handle),
      ...unpriced.creditRoutes.map(({ handle }) => handle),
    ];
    return Object.freeze({
      ...unpriced,
      pricing: Object.freeze(handles.map((handle) => [
        handle,
        Object.freeze({
          status: "unresolved" as const,
          reason: input.reason,
        }),
      ] as [FamilyRouteRuntimeHandle | CreditRouteRuntimeHandle, StrictCurrentRoutePricing])),
    });
  }

  private async refreshReadyInstancePricing(input: {
    readonly readyInstance: PreparedFamilyInstance;
    readonly source: CanonicalSource;
    readonly runtime: CentralAdapterRuntime;
    readonly control?: AdapterWorkControl;
  }): Promise<InstanceRefreshOutcome> {
    const { readyInstance, source, runtime, control } = input;
    const strictFamily = this.#catalog.forStrictFamily(readyInstance.familyId);
    if (strictFamily.plugin.manifest.domain === "credit" && !isPricedFamily(strictFamily)) {
      return this.unpricedInstanceRoutes(input);
    }
    const family = asPricedFamily(strictFamily);
    const currentAuthority = reissuePreparedInstanceAuthority({
      family,
      instance: readyInstance,
      source,
      generation: source.generation,
    });
    const refreshed = await refreshPreparedFamilyInstancePricing({
      family,
      instance: currentAuthority,
      source,
      generation: source.generation,
      runtime,
      ...(control === undefined ? {} : { control }),
    });
    if (refreshed.instance === null) {
      const reasons = refreshed.outcomes
        .filter((outcome) =>
          outcome.status === "failed" || outcome.status === "unresolved"
        )
        .map((outcome) => outcome.reasonCode)
        .sort();
      throw new Error(
        `strict current pricing incomplete for ${readyInstance.familyId}:` +
          `${readyInstance.instanceKey}` +
          (reasons.length === 0 ? "" : ` (${reasons.join(",")})`),
      );
    }
    const currentInstance = reissuePreparedInstanceRouteHandles({
      family,
      instance: refreshed.instance,
      source,
      generation: source.generation,
    });
    if (family.plugin.manifest.domain === "credit") {
      const publication = prepareCreditFamilyRoutes({
        family,
        instance: currentInstance,
        source,
        generation: source.generation,
      });
      return Object.freeze({
        routes: Object.freeze([]),
        creditRoutes: Object.freeze(publication.routes.map((route) =>
          projectCreditRouteGraph({ family, route })
        )),
        pricing: Object.freeze(publication.routes.map((handle) => [
          handle,
          currentPricingForRoute(currentInstance, handle.routeKey),
        ] as [CreditRouteRuntimeHandle, StrictCurrentRoutePricing])),
      });
    }
    const routeFamily = this.#catalog.forFamily(readyInstance.familyId);
    const pricing: [
      FamilyRouteRuntimeHandle,
      StrictCurrentRoutePricing,
    ][] = [];
    const routes = currentInstance.routes.map((route, index) => {
      const handle = currentInstance.routeHandles[index]!;
      pricing.push([
        handle,
        currentPricingForRoute(currentInstance, route.routeKey),
      ]);
      return {
        family: routeFamily,
        descriptor: currentInstance.descriptor,
        route,
        handle,
      };
    });
    return Object.freeze({
      routes: Object.freeze(routes),
      creditRoutes: Object.freeze([]),
      pricing: Object.freeze(pricing),
    });
  }
}

/** One current-source strict authority consumed by propagation and planning. */
const sessionAddressLowerCache = new Map<string, string>();
function cachedLowerAddress(address: string): string {
  const hit = sessionAddressLowerCache.get(address);
  if (hit !== undefined) return hit;
  const lower = ethers.getAddress(address).toLowerCase();
  if (sessionAddressLowerCache.size >= 4096) sessionAddressLowerCache.clear();
  sessionAddressLowerCache.set(address, lower);
  sessionAddressLowerCache.set(lower, lower);
  return lower;
}

export class StrictProductionRuntimeSession {
  readonly #logical?: LogicalRouteIndex;
  readonly source: CanonicalSource;
  readonly edges: readonly TokenEdge[];
  readonly readySource: CanonicalSource;
  readonly creationTiming: StrictProductionSessionCreationTiming;
  readonly #pricingIndex: StrictReadyPricingIndex;
  readonly #catalog: FamilyCapabilityCatalog;
  readonly #runtime: CentralAdapterRuntime;
  readonly #bindings: ReadonlyMap<CanonicalEdgeId, StrictRouteBinding>;
  readonly #currentPricing: ReadonlyMap<
    CanonicalEdgeId,
    StrictCurrentRoutePricing
  >;
  readonly #stateKeyByEdge: ReadonlyMap<CanonicalEdgeId, string>;
  readonly #fundingBindings: readonly FundingBinding[];
  readonly #fundingOutcomes: readonly FundingInstanceOutcome[];
  #cachedFundingProjection?: {
    readonly outcomes: readonly FundingInstanceOutcome[];
    readonly sources: ReadonlyMap<string, FlashSource>;
  };
  #fundingBindingsByAsset?: ReadonlyMap<string, readonly FundingBinding[]>;
  readonly #exactBindings = new WeakMap<object, ExactBinding>();
  readonly #runtimeLegCache = new Map<string, import("../adapters/runtime-amount-program.js").RuntimeAmountLeg | null>();

  constructor(input: {
    readonly logical?: LogicalRouteIndex;
    readonly catalog: FamilyCapabilityCatalog;
    readonly source: CanonicalSource;
    readonly readySource: CanonicalSource;
    readonly runtime: CentralAdapterRuntime;
    readonly edges: readonly TokenEdge[];
    readonly bindings: ReadonlyMap<CanonicalEdgeId, StrictRouteBinding>;
    readonly currentPricing: ReadonlyMap<
      CanonicalEdgeId,
      StrictCurrentRoutePricing
    >;
    readonly stateKeyByEdge?: ReadonlyMap<CanonicalEdgeId, string>;
    readonly fundingBindings: readonly FundingBinding[];
    readonly fundingOutcomes: readonly FundingInstanceOutcome[];
    readonly pricingComplete?: boolean;
    readonly creationTiming: StrictProductionSessionCreationTiming;
    readonly pricingIndex: StrictReadyPricingIndex;
  }) {
    this.#logical=input.logical;
    this.#catalog = input.catalog;
    this.source = Object.freeze({ ...input.source });
    this.readySource = Object.freeze({ ...input.readySource });
    this.creationTiming = input.creationTiming;
    this.#pricingIndex = input.pricingIndex;
    this.#runtime = input.runtime;
    this.edges = Object.freeze([...input.edges]);
    this.#bindings = new Map(input.bindings);
    this.#currentPricing = new Map(input.currentPricing);
    this.#stateKeyByEdge = new Map(input.stateKeyByEdge ?? []);
    this.#fundingBindings = Object.freeze([...input.fundingBindings]);
    this.#fundingOutcomes = Object.freeze([...input.fundingOutcomes]);
    Object.freeze(this);
  }

  familyIdForEdge(edge: TokenEdge): string {
    if(this.#logical)return this.#pricingIndex.familyIdByEdgeKey.get(this.#logical.checked(edge))!;
    return this.#resolve(edge).family.plugin.manifest.familyId;
  }

  blocksPrefixInversion(edge: TokenEdge): boolean {
    if(this.#logical)return this.#catalog.forStrictFamily(familyId(this.familyIdForEdge(edge))).plugin.manifest.domain==="credit";
    return this.#resolve(edge).kind === "credit";
  }

  /**
   * Current-source coarse pricing for a ready edge with declared pricing.
   * Legacy Credit without pricing remains unpriced.
   */
  currentPricingForEdge(edge: TokenEdge): StrictCurrentRoutePricing | null {
    if(this.#logical){
      const candidates=this.executionVariantIds(edge);
      const results=candidates.map(id=>this.#currentPricing.get(id as CanonicalEdgeId)).filter(p=>p!==undefined);
      // Coarse hints only; never certify the encoding used for actual execution.
      const p=results.find(p=>p.status==="priced")??results.find(p=>p.status==="unresolved")??results[0];
      if(p)return bindCurrentPricingToEdge(p,edge);
      if(!candidates.length)return {status:"unresolved",reason:"no executable route encoding for logical edge"};
      return null;
    }
    const binding = this.#resolve(edge);
    const pricing = this.#currentPricing.get(binding.edge.canonicalEdgeId);
    return pricing ?? null;
  }

  /** Family-declared state identity used by the coordinator's carry contract. */
  stateKeyForEdge(edge: TokenEdge): string | null {
    if(this.#logical)return this.#pricingIndex.stateKeyByEdgeKey.get(this.#logical.checked(edge))??null;
    return this.#stateKeyByEdge.get(this.#resolve(edge).edge.canonicalEdgeId) ?? null;
  }

  /** Static ownership/index data shared by this source-bound session. */
  pricingIndex(): StrictReadyPricingIndex {
    return this.#pricingIndex;
  }

  /**
   * Bind already validated pending input to this exact source/session without
   * interpreting its Family-owned payload. Exact Family code remains the only
   * consumer allowed to assign protocol meaning to sealedPayloadRef.
   */
  runtimeEvidenceFromPendingExecution(
    evidence: readonly PendingExecutionEvidence[],
  ): readonly RuntimeEvidence[] {
    const bound: RuntimeEvidence[] = [];
    const seen = new Set<string>();
    for (const item of evidence) {
      if (
        item.headBlockNumber !== this.source.number ||
        item.headHash.toLowerCase() !== this.source.hash.toLowerCase() ||
        !ethers.isHexString(item.txHash, 32) ||
        !ethers.isHexString(item.canonicalPayload) ||
        !ethers.isHexString(item.payloadHash, 32) ||
        !ethers.isHexString(item.evidenceHash, 32)
      ) {
        throw new Error("pending execution evidence differs from strict source");
      }
      this.#catalog.forStrictFamily(familyId(item.familyId));
      const payloadHash = ethers.keccak256(item.canonicalPayload);
      const expectedEvidenceHash = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(
          ["string", "bytes32", "uint256", "bytes32", "bytes32"],
          [
            item.familyId,
            item.txHash,
            item.headBlockNumber,
            item.headHash,
            payloadHash,
          ],
        ),
      );
      if (
        payloadHash.toLowerCase() !== item.payloadHash.toLowerCase() ||
        expectedEvidenceHash.toLowerCase() !== item.evidenceHash.toLowerCase()
      ) {
        throw new Error("pending execution evidence hash mismatch");
      }
      const key = `${item.familyId}\u001f${item.txHash.toLowerCase()}\u001f` +
        item.evidenceHash.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      bound.push(Object.freeze({
        evidenceId: `pending:${item.txHash.toLowerCase()}`,
        familyId: familyId(item.familyId),
        kind: PENDING_EXECUTION_RUNTIME_EVIDENCE_KIND,
        scope: "transaction" as const,
        source: this.source,
        txHash: item.txHash.toLowerCase(),
        evidenceHash: item.evidenceHash.toLowerCase(),
        sealedPayloadRef: item.canonicalPayload,
      }));
    }
    return Object.freeze(bound);
  }

  /** Planner-only projection; executable Funding authority remains private. */
  fundingProjection(control?: AdapterWorkControl): StrictFundingRuntimeProjection {
    if (control === undefined && this.#cachedFundingProjection !== undefined) {
      return Object.freeze({
        outcomes: this.#cachedFundingProjection.outcomes,
        sources: new Map(this.#cachedFundingProjection.sources),
      });
    }
    const { bindings, outcomes } = control === undefined
      ? { bindings: this.#fundingBindings, outcomes: this.#fundingOutcomes }
      : fundingForPublication(this.#fundingBindings, this.#fundingOutcomes,
          this.source, this.#runtime, control);
    const sourceHashLower = this.source.hash.toLowerCase();
    const outcomeByFundingId = new Map<string, FundingInstanceOutcome>();
    for (const outcome of outcomes) {
      if (
        outcome.source.number !== this.source.number ||
        outcome.source.hash.toLowerCase() !== sourceHashLower ||
        outcome.source.generation !== this.source.generation
      ) {
        throw new Error("strict Funding outcome differs from session source");
      }
      if (outcomeByFundingId.has(outcome.fundingId)) {
        throw new Error(`strict Funding duplicates ${outcome.fundingId}`);
      }
      outcomeByFundingId.set(outcome.fundingId, outcome);
    }
    const bestByAsset = new Map<string, FundingBinding>();
    for (const binding of bindings) {
      const { offer } = binding;
      const outcome = outcomeByFundingId.get(offer.fundingId);
      if (
        outcome?.status !== "verified" ||
        outcome.familyId !== offer.familyId ||
        outcome.familyId !== binding.family.plugin.manifest.familyId ||
        outcome.asset.toLowerCase() !== offer.asset.toLowerCase() ||
        offer.source.number !== this.source.number ||
        offer.source.hash.toLowerCase() !== sourceHashLower ||
        offer.source.generation !== this.source.generation ||
        offer.generation !== this.source.generation
      ) {
        throw new Error(
          `strict Funding offer lacks verified outcome ${offer.fundingId}`,
        );
      }
      if (offer.maxBorrow <= 0n) continue;
      const asset = offer.asset.toLowerCase();
      const incumbent = bestByAsset.get(asset);
      if (
        incumbent === undefined ||
        offer.maxBorrow > incumbent.offer.maxBorrow ||
        offer.maxBorrow === incumbent.offer.maxBorrow &&
          (offer.liquidityPriority < incumbent.offer.liquidityPriority ||
            offer.liquidityPriority === incumbent.offer.liquidityPriority &&
              offer.actionAdapterId < incumbent.offer.actionAdapterId)
      ) {
        bestByAsset.set(asset, binding);
      }
    }
    const sources = new Map<string, FlashSource>();
    for (const [asset, { offer }] of bestByAsset) {
      sources.set(asset, Object.freeze({
        amount: offer.maxBorrow,
        adapterId: offer.actionAdapterId,
        fundingId: offer.fundingId,
      }));
    }
    const frozenOutcomes = Object.freeze([...outcomes]);
    if (control === undefined) {
      this.#cachedFundingProjection = { outcomes: frozenOutcomes, sources };
    }
    return Object.freeze({
      outcomes: frozenOutcomes,
      sources: new Map(sources),
    });
  }

  #getFundingBindingsByAsset(): ReadonlyMap<string, readonly FundingBinding[]> {
    if (this.#fundingBindingsByAsset !== undefined) return this.#fundingBindingsByAsset;
    const grouped = new Map<string, FundingBinding[]>();
    for (const binding of this.#fundingBindings) {
      const asset = binding.offer.asset.toLowerCase();
      let list = grouped.get(asset);
      if (list === undefined) {
        list = [];
        grouped.set(asset, list);
      }
      list.push(binding);
    }
    for (const list of grouped.values()) {
      if (list.length > 1) {
        list.sort((left, right) => left.offer.planningPriority - right.offer.planningPriority ||
          left.offer.liquidityPriority - right.offer.liquidityPriority ||
          left.offer.actionAdapterId.localeCompare(right.offer.actionAdapterId) ||
          left.offer.fundingId.localeCompare(right.offer.fundingId));
      }
    }
    this.#fundingBindingsByAsset = grouped;
    return grouped;
  }

  /** Compatibility-free planner view derived from the strict projection. */
  fundingLiquidityView(): FlashLiquidityView {
    const { sources } = this.fundingProjection();
    return Object.freeze({
      borrowable(token: string): bigint {
        return sources.get(token.toLowerCase())?.amount ?? 0n;
      },
      source(token: string): FlashSource | null {
        return sources.get(token.toLowerCase()) ?? null;
      },
    });
  }

  fundingChoices(asset: string, amount?: bigint): readonly { readonly actionAdapterId: string; readonly fundingId: string; readonly liquidityResourceKey?: string }[] {
    const bindings = this.#getFundingBindingsByAsset().get(asset.toLowerCase());
    if (bindings === undefined) return Object.freeze([]);
    const out: { readonly actionAdapterId: string; readonly fundingId: string; readonly liquidityResourceKey?: string }[] = [];
    for (const { offer } of bindings) {
      if (offer.maxBorrow <= 0n || (amount !== undefined && offer.maxBorrow < amount)) continue;
      out.push(Object.freeze({
        actionAdapterId: offer.actionAdapterId,
        fundingId: offer.fundingId,
        ...(offer.liquidityResourceKey === undefined ? {} : { liquidityResourceKey: offer.liquidityResourceKey }),
      }));
    }
    return Object.freeze(out);
  }

  fundingActionIds(asset: string, amount?: bigint): readonly string[] {
    return Object.freeze([...new Set(this.fundingChoices(asset, amount).map(choice => choice.actionAdapterId))]);
  }

  buildFundingRoot(input: {
    readonly actionAdapterId: string;
    readonly fundingId?: string;
    readonly asset: string;
    readonly amount: bigint;
    readonly minProfit: bigint;
    readonly children: readonly ResolvedPlanNode[];
  }): ResolvedPlanNode {
    const normalizedAsset = input.asset.toLowerCase();
    const assetBindings = this.#getFundingBindingsByAsset().get(normalizedAsset) ?? [];
    const matches = assetBindings.filter(({ offer }) =>
      offer.actionAdapterId === input.actionAdapterId &&
      (input.fundingId === undefined || offer.fundingId === input.fundingId) &&
      offer.maxBorrow >= input.amount
    );
    if (matches.length > 1) throw new Error("strict Funding selection is ambiguous; fundingId is required");
    const binding = matches[0];
    if (binding === undefined) {
      throw new Error(
        `strict session has no Funding offer ${input.actionAdapterId} ` +
          `${input.asset} amount=${input.amount}`,
      );
    }
    const fragment = buildFundingBorrowFragment({
      family: binding.family,
      offer: binding.offer,
      source: this.source,
      generation: this.source.generation,
      amount: input.amount,
      minProfit: input.minProfit,
      children: Object.freeze([Object.freeze({
        requirements: Object.freeze([]),
        nodes: Object.freeze([...input.children]),
      })]),
    });
    if (fragment.requirements.length !== 0 || fragment.nodes.length !== 1) {
      throw new Error("strict Funding fragment must produce one closed root");
    }
    return fragment.nodes[0]!;
  }

  supportsVictimReplay(edge: TokenEdge): boolean {
    if(this.#logical&&!this.#selected(edge))return false;
    const route = this.#resolve(edge);
    if (
      route.kind !== "route" ||
      route.family.plugin.manifest.domain !== "swap"
    ) {
      return false;
    }
    const plugin = route.family.plugin as unknown as {
      readonly swap: {
        readonly victimSupport: string;
        readonly replay?: unknown;
      };
    };
    return plugin.swap.victimSupport === "replay" &&
      plugin.swap.replay !== undefined;
  }

  replayVictim(input: {
    readonly edge: TokenEdge;
    readonly impact: NormalizedSwapVictimImpact;
    readonly preState: CanonicalValue | null;
    readonly validUntil: bigint;
  }): FamilyVictimReplayOutcome {
    const route = this.#resolve(input.edge);
    if (route.kind !== "route") {
      throw new Error("Credit route cannot own a swap victim replay");
    }
    return executeFamilyVictimReplay({
      family: route.family,
      route: route.handle,
      impact: input.impact,
      preState: input.preState,
      validUntil: input.validUntil,
      source: this.source,
      generation: this.source.generation,
      runtime: this.#runtime,
    });
  }

  runtimeEvidenceFromObservation(
    observation: UnifiedObservation,
  ): readonly RuntimeEvidence[] {
    assertObservationSource(observation, this.source);
    const evidence: RuntimeEvidence[] = [];
    const seen = new Set<string>();
    for (const match of this.#catalog.matches(observation)) {
      const family = this.#catalog.forStrictFamily(match.familyId);
      if (!("discovery" in family.plugin)) continue;
      const derive = family.plugin.discovery?.runtimeEvidenceFromObservation;
      if (derive === undefined) continue;
      for (const item of derive({ observation, source: this.source })) {
        if (
          item.familyId !== family.plugin.manifest.familyId ||
          item.source.number !== this.source.number ||
          item.source.hash.toLowerCase() !== this.source.hash.toLowerCase() ||
          item.source.generation !== this.source.generation
        ) {
          throw new Error("plugin runtime evidence escaped its Family/source");
        }
        const key = `${item.familyId}\u001f${item.evidenceId}\u001f${item.evidenceHash}`;
        if (seen.has(key)) continue;
        seen.add(key);
        evidence.push(item);
      }
    }
    return Object.freeze(evidence);
  }

  creditDebtBpsCandidates(path: { readonly edges: readonly TokenEdge[] }): readonly bigint[] {
    for (const edge of path.edges) {
      if(this.#logical&&!this.blocksPrefixInversion(edge))continue;
      let variantId: string | undefined;
      if (this.#logical) {
        variantId = this.#selected(edge);
        if (variantId === undefined) {
          variantId = this.executionVariantIds(edge)[0];
          if (variantId === undefined) continue;
        }
      }
      const route = this.#resolve(edge, variantId);
      if (route.kind !== "credit") continue;
      const plugin = route.family.plugin;
      if (plugin.manifest.domain !== "credit") {
        throw new Error("strict Credit binding escaped its domain");
      }
      const risk = (plugin as unknown as {
        readonly credit: {
          readonly risk: { readonly debtBpsCandidates: readonly bigint[] };
        };
      }).credit?.risk;
      if (isPricedFamily(route.family) && !(risk && risk.debtBpsCandidates.length > 0)) continue;
      if (risk && risk.debtBpsCandidates.length > 0) return Object.freeze([...risk.debtBpsCandidates]);
    }
    return Object.freeze([0n]);
  }

  /** Metadata from the current Family declaration; not another quote entry. */
  describeAmountQuoteReuse(input: {
    readonly edge: TokenEdge;
    readonly amountIn: bigint;
    readonly executor: string;
    readonly runtimeEvidence: readonly RuntimeEvidence[];
    readonly control?: AdapterWorkControl;
  }): FamilyAmountQuoteReuseContext | null {
    this.#runtime.generationFence.assertCurrent(this.source.generation, this.source);
    if(this.#logical&&this.#logical.recipes.get(this.#logical.checked(input.edge))?.length!==1)return null;
    const route = this.#resolve(input.edge);
    if (route.kind !== "route") return null;
    return describeFamilyAmountQuoteReuse({
      ...input, family: route.family, route: route.handle,
      source: this.source, generation: this.source.generation, runtime: this.#runtime,
      requireChainAmountQuote: true,
    });
  }

  async issueExact(input: {
    readonly edge: TokenEdge;
    readonly variantId?: string;
    readonly amountIn: bigint;
    readonly executor: string;
    readonly runtimeEvidence: readonly RuntimeEvidence[];
    readonly creditDebtBps?: bigint;
    readonly control?: AdapterWorkControl;
    readonly requireChainAmountQuote?: boolean;
    /** Full ordered trial prefix; handles must be issued here. */
    readonly priorQuotes?: readonly StrictProductionExactHandle[];
  }): Promise<StrictProductionExactHandle> {
    this.#runtime.generationFence.assertCurrent(
      this.source.generation,
      this.source,
    );
    if(this.#logical && input.variantId===undefined){
      // Try concrete route-local semantic negatives only. A provider failure,
      // cancellation or generation fence never turns into an alternative win.
      let amountRejected=false,unavailable=false;
      for(const variantId of this.executionVariantIds(input.edge)){
        try{return await this.issueExact({...input,variantId});}
        catch(e){
          if(e instanceof AmountNotExecutableError)amountRejected=true;
          else if(e instanceof ChainAmountQuoteUnavailableError)unavailable=true;
          else throw e;
        }
      }
      if(amountRejected&&!unavailable)throw new AmountNotExecutableError("amount unavailable on all private encodings");
      throw new ChainAmountQuoteUnavailableError();
    }
    const route = this.#resolve(input.edge,input.variantId);
    const priorQuotes = Object.freeze([...(input.priorQuotes ?? [])]);
    const prefix: SealedFamilyExactQuoteHandle[] = [];
    for (let i = 0; i < priorQuotes.length; i++) {
      const prior = this.#exactBindings.get(priorQuotes[i]!);
      if (!prior || prior.kind !== "exact" || prior.executor !== input.executor.toLowerCase() ||
          prior.priorQuotes.length !== i || prior.priorQuotes.some((handle, j) => handle !== priorQuotes[j]) ||
          JSON.stringify(prior.runtimeEvidence) !== JSON.stringify(input.runtimeEvidence)) {
        throw new Error("sequential quote requires same-session ordered exact prefix");
      }
      prefix.push(prior.exact);
    }
    const authority = {
      executor: input.executor.toLowerCase(),
      runtimeEvidence: Object.freeze([...input.runtimeEvidence]),
      priorQuotes,
    };
    let binding: ExactBinding;
    if (route.kind === "credit" && input.creditDebtBps !== undefined) {
      if (prefix.length) throw new SequentialQuoteUnsupportedError();
      if (input.requireChainAmountQuote) throw new ChainAmountQuoteUnavailableError();
      const exact = await executeCreditRiskQuote({
        family: route.family,
        route: route.handle,
        collateralAmount: input.amountIn,
        debtBps: input.creditDebtBps,
        executor: input.executor,
        runtimeEvidence: input.runtimeEvidence,
        source: this.source,
        generation: this.source.generation,
        runtime: this.#runtime,
        ...(input.control === undefined ? {} : { control: input.control }),
      });
      if (exact.status !== "resolved") {
        throw new Error(
          `strict exact unresolved for ${route.edge.canonicalEdgeId}: ${exact.reasonCode}`,
        );
      }
      binding = { ...authority, kind: "credit-risk", route, exact };
    } else {
      const exactBinding = route.kind === "credit"
        ? resolveCreditExactBinding({ family: route.family, route: route.handle })
        : { family: route.family, route: route.handle };
      const exact = await executeFamilyExactQuote({
        ...exactBinding,
        actionOwnership: this.#catalog,
        amountIn: input.amountIn,
        executor: input.executor,
        runtimeEvidence: input.runtimeEvidence,
        source: this.source,
        generation: this.source.generation,
        runtime: this.#runtime,
        ...(input.priorQuotes === undefined ? {} : { prefix }),
        ...(input.control === undefined ? {} : { control: input.control }),
        ...(input.requireChainAmountQuote === undefined
          ? {} : { requireChainAmountQuote: input.requireChainAmountQuote }),
      });
      if (exact.status !== "resolved") {
        if (exact.status === "rejected" && exact.outcome.reasonCode === "exact-amount-not-executable") {
          throw new AmountNotExecutableError(exact.outcome.reasonCode);
        }
        if (exact.outcome.reasonCode === "exact-chain-amount-quote-unavailable") {
          throw new ChainAmountQuoteUnavailableError();
        }
        if (exact.outcome.reasonCode === "exact-sequential-prefix-unsupported") {
          throw new SequentialQuoteUnsupportedError();
        }
        throw new Error(
          `strict exact unresolved for ${route.edge.canonicalEdgeId}: ${exact.outcome.reasonCode}`,
        );
      }
      binding = { ...authority, kind: "exact", route, exact, exactBinding };
    }
    this.#exactBindings.set(binding.exact, Object.freeze(binding));
    return binding.exact;
  }

  buildRuntimeAmountLeg(input: {
    readonly edge: TokenEdge;
    readonly variantId?: string;
    readonly executor: string;
    readonly runtimeEvidence: readonly RuntimeEvidence[];
    readonly settlement?: import("../adapters/runtime-amount-program.js").RuntimeSettlementRequest;
    readonly creditRuntimeRate?: { readonly amountIn: bigint; readonly amountOut: bigint };
  }): import("../adapters/runtime-amount-program.js").RuntimeAmountLeg | null {
    this.#runtime.generationFence.assertCurrent(this.source.generation, this.source);
    let variantId = input.variantId;
    if (this.#logical && variantId === undefined) {
      const selected = this.#selected(input.edge);
      if (selected !== undefined) {
        variantId = selected;
      } else if (this.#logical.recipes.get(this.#logical.checked(input.edge))?.length !== 1) {
        return null;
      }
    }
    const route = this.#resolve(input.edge, variantId);
    if (route.kind === "credit") {
      const canCacheCredit =
        input.creditRuntimeRate === undefined &&
        input.runtimeEvidence.length === 0 &&
        input.settlement === undefined;
      if (canCacheCredit) {
        const cacheKey = `${route.edge.canonicalEdgeId}:${cachedLowerAddress(input.executor)}`;
        const cached = this.#runtimeLegCache.get(cacheKey);
        if (cached !== undefined) return cached;
        const built = buildCreditRuntimeAmountLeg({
          family: route.family,
          route: route.handle,
          source: this.source,
          runtime: this.#runtime,
          executor: input.executor,
          runtimeEvidence: input.runtimeEvidence,
          actionOwnership: this.#catalog,
        });
        this.#runtimeLegCache.set(cacheKey, built);
        return built;
      }
      return buildCreditRuntimeAmountLeg({
        family: route.family,
        route: route.handle,
        source: this.source,
        runtime: this.#runtime,
        executor: input.executor,
        runtimeEvidence: input.runtimeEvidence,
        actionOwnership: this.#catalog,
        ...(input.creditRuntimeRate === undefined ? {} : { creditRuntimeRate: input.creditRuntimeRate }),
        ...(input.settlement === undefined ? {} : { settlement: input.settlement }),
      });
    }
    const canCache = input.runtimeEvidence.length === 0 && input.settlement === undefined;
    if (canCache) {
      const cacheKey = `${route.edge.canonicalEdgeId}:${cachedLowerAddress(input.executor)}`;
      const cached = this.#runtimeLegCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const built = buildFamilyRuntimeAmountLeg({ family: route.family, route: route.handle,
        source: this.source, runtime: this.#runtime, executor: input.executor,
        runtimeEvidence: input.runtimeEvidence, settlement: input.settlement, actionOwnership: this.#catalog });
      this.#runtimeLegCache.set(cacheKey, built);
      return built;
    }
    return buildFamilyRuntimeAmountLeg({ family: route.family, route: route.handle,
      source: this.source, runtime: this.#runtime, executor: input.executor,
      runtimeEvidence: input.runtimeEvidence, settlement: input.settlement, actionOwnership: this.#catalog });
  }

  buildExecution(input: {
    readonly edge: TokenEdge;
    readonly exact: StrictProductionExactHandle;
    readonly minAmountOut: bigint;
    readonly quoteToleranceRawUnits?: bigint;
    readonly executor: string;
    readonly priorQuotes?: readonly StrictProductionExactHandle[];
  }): StrictProductionExecutionOutcome {
    this.#runtime.generationFence.assertCurrent(
      this.source.generation,
      this.source,
    );
    const exactBinding = this.#exactBindings.get(input.exact);
    const route = this.#resolve(input.edge,exactBinding?.route.edge.canonicalEdgeId);
    if (
      exactBinding === undefined ||
      exactBinding.route !== route ||
      exactBinding.executor !== input.executor.toLowerCase()
    ) {
      throw new Error(
        "strict execution requires the same session-issued route/exact authority",
      );
    }
    if (exactBinding.priorQuotes.length &&
        (input.priorQuotes?.length !== exactBinding.priorQuotes.length ||
         exactBinding.priorQuotes.some((handle, i) => input.priorQuotes![i] !== handle))) {
      throw new Error("strict execution requires its original sequential quote prefix");
    }
    if (exactBinding.kind === "credit-risk") {
      const handle = issueCreditExecutionHandle({
        family: exactBinding.route.family,
        route: exactBinding.route.handle,
        risk: exactBinding.exact,
        minAmountOut: input.minAmountOut,
        executor: input.executor,
        runtimeEvidence: exactBinding.runtimeEvidence,
        source: this.source,
        generation: this.source.generation,
      });
      return buildCreditExecutionFragment({
        family: exactBinding.route.family,
        actionOwnership: this.#catalog,
        handle,
      });
    }
    return buildFamilyExecutionFragment({
      ...exactBinding.exactBinding,
      actionOwnership: this.#catalog,
      exact: exactBinding.exact,
      minAmountOut: input.minAmountOut,
      quoteToleranceRawUnits: input.quoteToleranceRawUnits,
      executor: input.executor,
      runtimeEvidence: exactBinding.runtimeEvidence,
    });
  }

  /** Candidate identifiers are implementation-private; their existence is not proof of settlement. */
  needsPublishedExecutionVariant(edge: TokenEdge): boolean {
    if(!this.#logical)return false;
    this.#logical.checked(edge);return edge.executionVerification === "startup-simulation";
  }
  executionVariantIds(edge:TokenEdge):readonly string[]{
    if(!this.#logical){this.#resolve(edge);return [requiredCanonicalEdgeId(edge)];}
    const id=this.#logical.checked(edge), chosen=this.#logical.preferred.get(id);
    const ids=this.#logical.recipes.get(id)!.map(requiredCanonicalEdgeId).filter(p=>this.#bindings.has(p));
    return Object.freeze(chosen&&ids.includes(chosen as CanonicalEdgeId)?[chosen,...ids.filter(p=>p!==chosen)]:ids);
  }
  ownsExecutionVariant(edge:TokenEdge,variantId:string):boolean{
    const edgeId=requiredCanonicalEdgeId(edge);
    if(this.#logical){
      this.#logical.checked(edge);
      const resolved=this.#logical.paidAliases.get(edgeId)?.get(variantId)??variantId;
      return this.#logical.owner.get(resolved)===this.#logical.publicEdges.get(edgeId)&&
        this.#bindings.has(resolved as CanonicalEdgeId);
    }
    return variantId===edgeId&&this.#bindings.has(edgeId);
  }
  confirmExecutionVariant(edge:TokenEdge,variantId:string):void {
    this.#runtime.generationFence.assertCurrent(this.source.generation,this.source);
    const binding=this.#resolve(edge,variantId);
    this.#logical?.preferred.set(requiredCanonicalEdgeId(edge),binding.edge.canonicalEdgeId);
  }
  #selected(edge:TokenEdge):string|undefined {
    if(!this.#logical)return requiredCanonicalEdgeId(edge);
    const id=this.#logical.checked(edge), recipes=this.#logical.recipes.get(id)!;
    return this.#logical.preferred.get(id)??(recipes.length===1?requiredCanonicalEdgeId(recipes[0]!):undefined);
  }
  #resolve(edge: TokenEdge,variantId?:string): StrictRouteBinding {
    const edgeId = requiredCanonicalEdgeId(edge);
    if(this.#logical){
      this.#logical.checked(edge);
      const selected=variantId===undefined?this.#selected(edge):this.#logical.paidAliases.get(edgeId)?.get(variantId)??variantId;
      if(!selected||this.#logical.owner.get(selected)!==this.#logical.publicEdges.get(edgeId))throw Error("no bound private encoding for logical edge");
      const b=this.#bindings.get(selected as CanonicalEdgeId);
      if(!b)throw Error("current session has no issued encoding for logical edge");
      return b;
    }
    if(variantId!==undefined&&variantId!==edgeId)throw Error("foreign private encoding");
    const binding = this.#bindings.get(edgeId);
    if (binding === undefined) {
      throw new Error(`strict session has no ready edge ${edgeId}`);
    }
    if (edgeBindingFingerprint(edge) !== edgeBindingFingerprint(binding.edge)) {
      throw new Error(`strict session edge shell diverged at ${edgeId}`);
    }
    return binding;
  }
}

/** One publication fence for in-session and pass-prefetched Funding alike. */
function fundingForPublication(
  bindings: readonly FundingBinding[],
  outcomes: readonly FundingInstanceOutcome[],
  source: CanonicalSource,
  runtime: CentralAdapterRuntime,
  control?: AdapterWorkControl,
): { bindings: readonly FundingBinding[]; outcomes: readonly FundingInstanceOutcome[] } {
  try {
    if (control?.signal?.aborted) {
      throw control.signal.reason ?? new Error("adapter work aborted");
    }
    if (control?.deadlineAtMs !== undefined && Date.now() >= control.deadlineAtMs) {
      throw new Error("adapter work deadline reached");
    }
    runtime.generationFence.assertCurrent(source.generation, source);
    return { bindings, outcomes };
  } catch (error) {
    return {
      bindings: [],
      outcomes: outcomes.map((outcome) => outcome.status === "verified"
        ? Object.freeze({
            ...outcome,
            status: "unresolved" as const,
            reasonCode: `funding-publication:${error instanceof Error ? error.message : String(error)}`,
          })
        : outcome),
    };
  }
}

function currentPricingForRoute(
  instance: PreparedFamilyInstance,
  routeKey: PreparedFamilyInstance["routes"][number]["routeKey"],
): StrictCurrentRoutePricing {
  const owners = instance.pricingInstances.filter((pricing) =>
    pricing.routes.some((route) => route.routeKey === routeKey)
  );
  if (owners.length !== 1) {
    throw new Error(
      `strict current route ${routeKey} has ${owners.length} pricing owners`,
    );
  }
  const mid = owners[0]!.mids.get(routeKey);
  const reason = owners[0]!.unavailable.get(routeKey);
  if (owners[0]!.executionVerification === "startup-simulation") {
    if (mid !== undefined || reason !== undefined) {
      throw new Error(`strict current route ${routeKey} carries premature execution pricing`);
    }
    return Object.freeze({ status: "unresolved" as const, reason: "awaiting-startup-simulation" });
  }
  if ((mid === undefined) === (reason === undefined)) {
    throw new Error(
      `strict current route ${routeKey} lacks one exact pricing classification`,
    );
  }
  return mid === undefined
    ? Object.freeze({
        status: "behavior-proven-unavailable" as const,
        reason: reason!,
      })
    : Object.freeze({ status: "priced" as const, mid });
}

function buildStrictReadyPricingIndex(input: {
  readonly registerPoolLeg: (row:PoolLegBinding)=>void;
  readonly registerObservationBinding: (edge: TokenEdge, binding: SwapObservationBinding) => void;
  readonly perBlockRefreshStateKeys: readonly string[];
  readonly catalog: FamilyCapabilityCatalog;
  readonly source: CanonicalSource;
  readonly graph: readonly TokenEdge[];
  readonly instances: readonly PreparedFamilyInstance[];
  readonly stateKeyByRouteIdentity: ReadonlyMap<string, string>;
  readonly instanceIndexesByStateKey: ReadonlyMap<string, readonly number[]>;
}): StrictReadyPricingIndex {
  const graphByEdgeKey = new Map<string, TokenEdge>();
  const instanceKeyByEdgeKey = new Map<string, string>();
  const edgeIdsByInstanceKey = new Map<string, string[]>();
  const scannerEdgeKeys = input.graph
    .filter((edge) => scannerConsumesPricingEdge(edge))
    .map((edge) => {
      const edgeKey = requiredCanonicalEdgeId(edge);
      if (graphByEdgeKey.has(edgeKey)) {
        throw new Error(`strict ready pricing index duplicates ${edgeKey}`);
      }
      graphByEdgeKey.set(edgeKey, edge);
      if (edge.instanceKey === undefined || edge.instanceKey.length === 0) {
        throw new Error(`strict ready pricing edge lacks instanceKey ${edgeKey}`);
      }
      instanceKeyByEdgeKey.set(edgeKey, edge.instanceKey);
      const edgeIds = edgeIdsByInstanceKey.get(edge.instanceKey) ?? [];
      edgeIds.push(edgeKey);
      edgeIdsByInstanceKey.set(edge.instanceKey, edgeIds);
      return edgeKey;
    })
    .sort();

  // Include non-scanner edges in the instance closure used by exact sessions.
  // Even edges without coarse pricing need an instance binding when a
  // candidate's complete closure requests them.
  for (const edge of input.graph) {
    const edgeKey = requiredCanonicalEdgeId(edge);
    if (graphByEdgeKey.has(edgeKey)) continue;
    graphByEdgeKey.set(edgeKey, edge);
    if (edge.instanceKey === undefined || edge.instanceKey.length === 0) {
      throw new Error(`strict ready edge lacks instanceKey ${edgeKey}`);
    }
    instanceKeyByEdgeKey.set(edgeKey, edge.instanceKey);
    const edgeIds = edgeIdsByInstanceKey.get(edge.instanceKey) ?? [];
    edgeIds.push(edgeKey);
    edgeIdsByInstanceKey.set(edge.instanceKey, edgeIds);
  }

  const familyIdByEdgeKey = new Map<string, string>();
  const stateKeyByEdgeKey = new Map<string, string>();
  const edgeIdByRouteIdentity = new Map<string, string>();
  for (const instance of input.instances) {
    const strictFamily = input.catalog.forStrictFamily(instance.familyId);
    if (!isPricedFamily(strictFamily)) continue;
    const creditRoutes = strictFamily.plugin.manifest.domain === "credit"
      ? prepareCreditFamilyRoutes({
          family: strictFamily,
          instance,
          source: input.source,
          generation: input.source.generation,
        }).routes.map((route) => projectCreditRouteGraph({ family: strictFamily, route }))
      : [];
    const routeInputs = strictFamily.plugin.manifest.domain === "credit"
      ? [] : instance.routes.map((route, index) => {
          const handle = instance.routeHandles[index];
          if (handle === undefined) {
            throw new Error(
              `strict ready pricing route lacks authority ${instance.familyId}:` +
                `${instance.instanceKey}:${route.routeKey}`,
            );
          }
          return {
            family: input.catalog.forFamily(instance.familyId),
            descriptor: instance.descriptor,
            route,
            handle,
          };
        });
    const projected = buildFamilyRouteGraphView({ routes: routeInputs, creditRoutes });
    const routesByHandle=new Map(routeInputs.map(r=>[r.handle.routeKey,r]));
    for (const item of projected.routes) {
      const edgeKey = requiredCanonicalEdgeId(item.edge);
      const readyEdge = graphByEdgeKey.get(edgeKey);
      if (readyEdge === undefined) {
        throw new Error(
          `strict ready pricing route is absent from Graph ${edgeKey}`,
        );
      }
      if (edgeBindingFingerprint(readyEdge) !== edgeBindingFingerprint(item.edge)) {
        throw new Error(
          `strict ready pricing route contract differs at ${edgeKey}`,
        );
      }
      const routeIdentity = routeIdentityKey(
        item.handle.familyId,
        item.handle.instanceKey,
        item.handle.routeKey,
      );
      const stateKey = input.stateKeyByRouteIdentity.get(routeIdentity);
      if (stateKey === undefined) {
        throw new Error(`strict ready pricing index lacks ${routeIdentity}`);
      }
      const previousFamilyId = familyIdByEdgeKey.get(edgeKey);
      if (previousFamilyId !== undefined && previousFamilyId !== instance.familyId) {
        throw new Error(`strict ready pricing index family conflict ${edgeKey}`);
      }
      const previousStateKey = stateKeyByEdgeKey.get(edgeKey);
      if (previousStateKey !== undefined && previousStateKey !== stateKey) {
        throw new Error(`strict ready pricing index state conflict ${edgeKey}`);
      }
      familyIdByEdgeKey.set(edgeKey, instance.familyId);
      input.registerObservationBinding(readyEdge, {
        familyId: instance.familyId, descriptor: instance.descriptor,
      });
      stateKeyByEdgeKey.set(edgeKey, stateKey);
      const r=routesByHandle.get(item.handle.routeKey);
      if(r && r.family.plugin.routes.pricingPools){
        const physical=r.family.plugin.routes.pricingPools({descriptor:r.descriptor,route:r.route});
        const declared=new Set(explicitStateResourceKeys(readyEdge)??[]);
        if(!Array.isArray(physical)||physical.length>256||physical.some(p=>!declared.has(p.resourceKey))||
           (physical.length>0 && new Set(physical.map(p=>p.resourceKey)).size!==declared.size))
          throw Error("pool refresh projection differs from verified physical resources");
        for(const p of physical)input.registerPoolLeg({...p,legId:edgeKey,stateKey:stateKey.toLowerCase()});
      }
      edgeIdByRouteIdentity.set(routeIdentity, edgeKey);
    }
  }

  for (const edgeKey of scannerEdgeKeys) {
    if (
      familyIdByEdgeKey.get(edgeKey) === undefined ||
      stateKeyByEdgeKey.get(edgeKey) === undefined
    ) {
      throw new Error(`strict ready pricing index omits ${edgeKey}`);
    }
  }

  const expectedEdgeKeys = [...stateKeyByEdgeKey.keys()].sort();
  return Object.freeze({
    perBlockRefreshStateKeys: input.perBlockRefreshStateKeys,
    familyIdByEdgeKey: new Map(familyIdByEdgeKey),
    stateKeyByEdgeKey: Object.freeze(new Map(stateKeyByEdgeKey)),
    instanceKeyByEdgeKey: new Map(instanceKeyByEdgeKey),
    edgeIdsByInstanceKey: new Map(
      [...edgeIdsByInstanceKey.entries()].map(([instanceKey, edgeIds]) => [
        instanceKey,
        Object.freeze([...edgeIds].sort()),
      ]),
    ),
    edgeIdByRouteIdentity: new Map(edgeIdByRouteIdentity),
    stateKeyByRouteIdentity: new Map(input.stateKeyByRouteIdentity),
    instanceIndexesByStateKey: new Map(
      [...input.instanceIndexesByStateKey.entries()].map(([stateKey, indexes]) => [
        stateKey,
        Object.freeze([...indexes].sort((left, right) => left - right)),
      ]),
    ),
    expectedEdgeKeys: Object.freeze(expectedEdgeKeys),
    expectedEdgeKeyHash: exactSetHash(expectedEdgeKeys),
    readyGraphContractFingerprint: strictReadyGraphContractFingerprint(
      input.graph,
    ),
  });
}

const immutableReadyEdgeFingerprints = new WeakMap<TokenEdge, string>();
const immutableReadyGraphFingerprints = new WeakMap<readonly TokenEdge[], string>();

/** Full ordered ready-edge contract used to reject a mixed Graph generation. */
export function strictReadyGraphContractFingerprint(
  edges: readonly TokenEdge[],
): string {
  const cachedGraph = immutableReadyGraphFingerprints.get(edges);
  if (cachedGraph !== undefined) return cachedGraph;
  const fingerprint = deterministicHash(edges.map(edge => {
    const cached = immutableReadyEdgeFingerprints.get(edge);
    if (cached !== undefined) return cached;
    const immutable = isDeepFrozenPlainData(edge);
    const fingerprint = blockScanEdgeMetadataFingerprint(edge);
    if (immutable) immutableReadyEdgeFingerprints.set(edge, fingerprint);
    return fingerprint;
  }));
  // Source changes reuse the same Ready topology. Only a deep immutable plain
  // array can retain its full ordered contract; shallow freezes still rehash.
  if (isDeepFrozenPlainData(edges)) immutableReadyGraphFingerprints.set(edges, fingerprint);
  return fingerprint;
}

/** A shallow freeze, accessor, proxy or mutable nested binding cannot prove
 * stable metadata. Inspect descriptors without invoking getters; only positive
 * proofs are retained with their per-edge hash. Mutable inputs keep rehashing. */
function isDeepFrozenPlainData(root: object): boolean {
  const visiting = new Set<object>(), checked = new Set<object>();
  const pending: { value: unknown; exit?: true }[] = [{ value: root }];
  while (pending.length > 0) {
    const { value, exit } = pending.pop()!;
    if (typeof value === "function") return false;
    if (value === null || typeof value !== "object") continue;
    if (exit) { visiting.delete(value); checked.add(value); continue; }
    if (checked.has(value)) continue;
    if (visiting.has(value) || nodeTypes.isProxy(value) || !Object.isFrozen(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype &&
        !(Array.isArray(value) && prototype === Array.prototype)) return false;
    visiting.add(value);
    pending.push({ value, exit: true });
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!("value" in descriptor)) return false;
      pending.push({ value: descriptor.value });
    }
  }
  return true;
}

function instanceKeyFor(instance: PreparedFamilyInstance): string {
  return String(instance.instanceKey);
}

function instanceKeyForHandle(
  handle: FamilyRouteRuntimeHandle | CreditRouteRuntimeHandle,
): string {
  return String(handle.instanceKey);
}

function requiredInstanceKeysForEdges(
  instanceKeyByEdgeKey: ReadonlyMap<string, string>,
  requiredEdgeIds: ReadonlySet<string>,
): ReadonlySet<string> {
  const instanceKeys = new Set<string>();
  for (const edgeId of requiredEdgeIds) {
    const instanceKey = instanceKeyByEdgeKey.get(edgeId);
    if (instanceKey === undefined || instanceKey.length === 0) {
      throw new Error(
        `strict exact session is missing required edge ids: ${edgeId}`,
      );
    }
    instanceKeys.add(instanceKey);
  }
  return instanceKeys;
}

function assertRequiredEdgeIdsPresent(
  edges: readonly TokenEdge[],
  requiredEdgeIds: ReadonlySet<string> | undefined,
): void {
  if (requiredEdgeIds === undefined) return;
  const available = new Set(edges.map((edge) => requiredCanonicalEdgeId(edge)));
  const missing = [...requiredEdgeIds].filter((edgeId) =>
    !available.has(edgeId as CanonicalEdgeId)
  );
  if (missing.length > 0) {
    throw new Error(`strict exact session is missing required edge ids: ${missing.sort().join(",")}`);
  }
}

function bindCurrentPricingToEdge(
  pricing: StrictCurrentRoutePricing,
  edge: TokenEdge,
): StrictCurrentRoutePricing {
  if (pricing.status !== "priced") return pricing;
  return Object.freeze({
    status: "priced" as const,
    mid: Object.freeze({
      ...pricing.mid,
      edges: Object.freeze([edge]) as unknown as TokenEdge[],
    }),
  });
}

function selectedInstanceIndexesForTouchedPools(
  instanceIndexesByStateKey: ReadonlyMap<string, readonly number[]>,
  touchedPools: ReadonlySet<string>,
): readonly number[] {
  const selected = new Set<number>();
  for (const touchedPool of touchedPools) {
    for (const index of instanceIndexesByStateKey.get(
      String(touchedPool).toLowerCase(),
    ) ?? []) {
      selected.add(index);
    }
  }
  return Object.freeze([...selected].sort((left, right) => left - right));
}

function routeIdentityKey(
  familyId: string,
  instanceKey: string,
  routeKey: string,
): string {
  return `${familyId}\u0000${instanceKey}\u0000${routeKey}`;
}

function scannerConsumesPricingEdge(edge: {
  readonly slotKind: string;
  readonly leavesStandingPosition: boolean;
}): boolean {
  return edge.slotKind === "swap" ||
    (edge.slotKind === "protocol" && !edge.leavesStandingPosition);
}

/**
 * The refreshed view is the current-block touched subset of the ready
 * graph: every view edge must match the immutable startup binding. The Ready
 * graph may contain more edges; clean mid continuity is published separately.
 */
function assertSameReadyTopology(
  readyById: ReadonlyMap<CanonicalEdgeId, string>,
  current: readonly TokenEdge[],
): void {
  for (const edge of current) {
    const edgeId = requiredCanonicalEdgeId(edge);
    if (readyById.get(edgeId) !== edgeBindingFingerprint(edge)) {
      throw new Error(
        `strict current-source topology differs from ready Graph at ${edgeId}`,
      );
    }
  }
}

const deepFrozenSessionEdges = new WeakSet<object>();
function isDeepFrozenSessionEdge(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  if (deepFrozenSessionEdges.has(value)) return true;
  if (!Object.isFrozen(value)) return false;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!isDeepFrozenSessionEdge(value[i])) return false;
    }
  } else {
    for (const k of Object.keys(value)) {
      if (!isDeepFrozenSessionEdge((value as Record<string, unknown>)[k])) return false;
    }
  }
  deepFrozenSessionEdges.add(value);
  return true;
}

const edgeBindingFingerprintCache = new WeakMap<TokenEdge, string>();

function edgeBindingFingerprint(edge: TokenEdge): string {
  const cached = edgeBindingFingerprintCache.get(edge);
  if (cached !== undefined) return cached;
  const fp = [
    requiredCanonicalEdgeId(edge),
    edge.adapterId,
    edge.target.toLowerCase(),
    edge.tokenIn.toLowerCase(),
    edge.tokenOut.toLowerCase(),
    edge.slotKind,
    edge.protocolAction ?? "",
    edge.edgeKind,
    edge.leavesStandingPosition ? "standing" : "flat",
    edge.instanceKey ?? "",
    edge.executionVariantKey ?? "",
    ...(edge.observationTarget === undefined ? [] : [JSON.stringify(["observationTarget", edge.observationTarget.toLowerCase()])]),
    ...(edge.observationPoolId === undefined ? [] : [JSON.stringify(["observationPoolId", edge.observationPoolId])]),
    ...(edge.stateResourceKey === undefined ? [] : [JSON.stringify(["stateResourceKey", edge.stateResourceKey])]),
    ...(edge.stateResourceKeys === undefined ? [] : [JSON.stringify(["stateResourceKeys", normalizeStateResourceKeys(edge.stateResourceKeys)])]),
    ...(edge.executionVerification === undefined ? [] : [JSON.stringify(["executionVerification", edge.executionVerification])]),
  ].join("\u001f");
  if (isDeepFrozenSessionEdge(edge)) {
    edgeBindingFingerprintCache.set(edge, fp);
  }
  return fp;
}

function requiredCanonicalEdgeId(edge: TokenEdge): CanonicalEdgeId {
  if (
    typeof edge.canonicalEdgeId !== "string" ||
    edge.canonicalEdgeId.trim().length === 0
  ) {
    throw new Error("strict production session requires canonicalEdgeId");
  }
  return edge.canonicalEdgeId;
}

function assertCanonicalSource(source: CanonicalSource): void {
  if (
    !Number.isSafeInteger(source.number) ||
    source.number < 0 ||
    !Number.isSafeInteger(source.generation) ||
    source.generation < 0 ||
    !/^0x[0-9a-fA-F]{64}$/.test(source.hash)
  ) {
    throw new Error("strict production session source must be canonical");
  }
}

function assertObservationSource(
  observation: UnifiedObservation,
  source: CanonicalSource,
): void {
  if (
    observation.source.number !== source.number ||
    observation.source.hash.toLowerCase() !== source.hash.toLowerCase() ||
    observation.source.generation !== source.generation
  ) {
    throw new Error("runtime observation escaped its current-source session");
  }
}
