import { blockTransferEndpoints, type BlockTouchedObservation } from "./blockscan-touched-state.js";

export interface PoolLegBinding {
  readonly poolAddress: string; readonly poolId?: string|null; readonly poolNamespace?: string|null;
  readonly legId: string; readonly stateKey: string;
  readonly activity?: PoolActivityRule;
}
/** A Family's state declaration, not a token-to-all-pools dependency. */
export interface PoolActivityRule {
  readonly on: readonly ("call-target"|"log-emitter"|"rate-oracle-emitter"|"asset-transfer-endpoint"|"pool-id-event"|"asset-scoped-pool"|"oracle")[];
  readonly assets: readonly string[];
}
export interface PoolLegSelection { readonly legIds: readonly string[]; readonly stateKeys: readonly string[] }
/** Sentinel returned by `PoolLogScopes` for binding-rebind events (`kind: "invalidate-bindings"`).
 * Non-null (passes Rule 4.2 0-null gate); causes immutable Live index to invalidate affected legs
 * without mutating the index or triggering unscoped fallback fan-out. */
export const POOL_LOG_SCOPE_INVALIDATE_BINDINGS = "*invalidate*" as const;

/** null = unknown; [] = positively identified non-price event; other IDs
 * identify logical pools. A transfer skip affects physical pool selection
 * only; the caller must still consult independent Family dependencies. */
export type PoolLogScopes = ((log: {address:string;topics:readonly string[];data:string})=>readonly string[]|null) & {
  readonly settlementBalanceOnly?:(owner:string)=>boolean;
  /** Shared multi-asset pools without bytes32 poolId: returns touched asset
   * addresses (`0x...40` or `"*all*"`), `[]` for non-price events, or `null` when unknown. */
  readonly readAssets?:(log: {address:string;topics:readonly string[];data:string})=>readonly string[]|null;
  /** Per-family rate-conserving vault event topic0s (e.g. ERC-4626 Deposit/Withdraw). */
  readonly rateConservingVaultTopics?: ReadonlySet<string>;
  /** Per-family p2p share-transfer event topic0s (e.g. stETH TransferShares). */
  readonly p2pShareTransferTopics?: ReadonlySet<string>;
};
const empty:PoolLegSelection=Object.freeze({legIds:Object.freeze([]),stateKeys:Object.freeze([])});
const address=(s:string)=>/^0x[0-9a-f]{40}$/i.test(s)&&!/^0x0{40}$/i.test(s);
const opaque=(s:string)=>typeof s==="string"&&s.length>0&&s.length<=256;
export function padAssetPoolId(asset:string):string {
  const clean=asset.toLowerCase();
  if(!address(clean))throw Error("invalid asset-scoped pool token address");
  return "0x000000000000000000000000"+clean.slice(2);
}
/** Activity and selection use this same pair of startup coordinates. A leg
 * ID, resource/recipe hash or traded currency is not a physical pool key. */
export function canonicalPhysicalPoolId(id:string|null|undefined):string|null {
  return id!=null&&/^0x[0-9a-f]{64}$/i.test(id)?id.toLowerCase():id??null;
}
export function touchedPoolKey(poolAddress:string,poolId?:string|null):string {
  return JSON.stringify([poolAddress.toLowerCase(),canonicalPhysicalPoolId(poolId)]);
}
type Builder={legs:Set<string>;states:Set<string>};
const build=():Builder=>({legs:new Set(),states:new Set()});
const freeze=(b:Builder):PoolLegSelection=>Object.freeze({legIds:Object.freeze([...b.legs]),stateKeys:Object.freeze([...b.states])});
const combined=(...entries:Iterable<PoolLegSelection>[]):PoolLegSelection=>{
  let single:PoolLegSelection|undefined;
  let nonEmptyCount=0;
  for(const group of entries)for(const x of group){
    if(x.legIds.length===0&&x.stateKeys.length===0)continue;
    nonEmptyCount++;
    if(nonEmptyCount===1){single=x;continue;}
    break;
  }
  if(nonEmptyCount===0)return empty;
  if(nonEmptyCount===1)return single!;
  const b=build();for(const group of entries)for(const x of group){
    for(const id of x.legIds)b.legs.add(id);for(const k of x.stateKeys)b.states.add(k);
  }return b.legs.size?freeze(b):empty;
};
const KIND_MASK_CALL_TARGET = 1;
const KIND_MASK_LOG_EMITTER = 2;
const KIND_MASK_POOL_ID_EVENT = 4;
const KIND_MASK_ORACLE = 8;
const KIND_MASK_ASSET_SCOPED = 16;
const KIND_MASK_RATE_ORACLE_EMITTER = 32;
function activityKindBit(kind:PoolActivityRule["on"][number]):number{
  if(kind==="call-target")return KIND_MASK_CALL_TARGET;
  if(kind==="log-emitter")return KIND_MASK_LOG_EMITTER;
  if(kind==="pool-id-event")return KIND_MASK_POOL_ID_EVENT;
  if(kind==="oracle")return KIND_MASK_ORACLE;
  if(kind==="asset-scoped-pool")return KIND_MASK_ASSET_SCOPED;
  if(kind==="rate-oracle-emitter")return KIND_MASK_RATE_ORACLE_EMITTER;
  return 0;
}
/** One immutable index per topology. The leg and its local pricing owner are
 * deliberately separate; neither a token address nor a function selector is a pool. */
export class PoolLegRefreshIndex {
  readonly #entries:Map<string,PoolLegSelection>;
  readonly #singleAddrEntries=new Map<string,PoolLegSelection>();
  readonly #rateOracleEntries=new Map<string,PoolLegSelection>();
  readonly #managerPoolEntries=new Map<string,Map<string,PoolLegSelection>>();
  readonly #unscopedManagerEntries=new Map<string,PoolLegSelection>();
  readonly #assetEntriesByAddr=new Map<string,Map<string,PoolLegSelection>>();
  readonly #assetIdsByPool:Map<string,readonly string[]>;
  readonly #knownAddresses:ReadonlySet<string>;
  readonly #managers=new Set<string>();
  readonly #assetScoped=new Set<string>();
  readonly #activityAddrs=new Set<string>();
  readonly #undeclaredActivityAddrs=new Set<string>();
  readonly #acceptsKindMask=new Map<string,number>();
  readonly #acceptsTransferTokens=new Map<string,Set<string>>();
  readonly addresses:readonly string[];
  constructor(input:Iterable<PoolLegBinding>,readonly publishedPoolResources=false){
    const groups=new Map<string,Builder>(),assetGroups=new Map<string,Map<string,Builder>>(),assetIds=new Map<string,Set<string>>(),addresses=new Set<string>();
    const singleAddrGroups=new Map<string,Builder>();
    const rateOracleGroups=new Map<string,Builder>();
    const managerIdGroups=new Map<string,Map<string,Builder>>();
    const unscopedManagerGroups=new Map<string,Builder>();
    const add=(map:Map<string,Builder>,key:string,r:PoolLegBinding)=>{let b=map.get(key);if(!b){b=build();map.set(key,b);}
      b.legs.add(r.legId);b.states.add(r.stateKey);};
    const addNested=(outer:Map<string,Map<string,Builder>>,k1:string,k2:string,r:PoolLegBinding)=>{
      let inner=outer.get(k1);if(!inner){inner=new Map();outer.set(k1,inner);}
      add(inner,k2,r);
    };
    for(const row of input){
      const addr=row.poolAddress.toLowerCase(),id=canonicalPhysicalPoolId(row.poolId),ns=row.poolNamespace??null;
      if(!address(addr)||!row.legId||!row.stateKey||(id!==null&&!opaque(id))||(ns!==null&&(!opaque(ns)||id===null)))throw Error("invalid pool to leg binding");
      addresses.add(addr);
      const directOn=row.activity?.on.filter(k=>k!=="oracle");
      const isAssetScoped=directOn?.length===1&&directOn[0]==="asset-scoped-pool";
      const hasRateOracle=directOn?.includes("rate-oracle-emitter")===true;
      const isRateOracleOnly=hasRateOracle&&directOn?.every(k=>k==="rate-oracle-emitter")===true;
      if(row.activity&&(
        new Set(row.activity.on).size!==row.activity.on.length||
        !directOn?.length||
        (isAssetScoped
          ? row.activity.assets.length===0||row.activity.assets.some(t=>!address(t))
          : (id!==null? directOn.length!==1||directOn[0]!=="pool-id-event":
              directOn.some(k=>!["call-target","log-emitter","rate-oracle-emitter","asset-transfer-endpoint"].includes(k)))||
            row.activity.assets.some(t=>!/^0x[0-9a-f]{40}$/i.test(t)))))throw Error("invalid declared pool activity");
      if(isAssetScoped){
        this.#assetScoped.add(addr);
        let pidSet=assetIds.get(addr);if(!pidSet){pidSet=new Set();assetIds.set(addr,pidSet);}
        for(const rawAsset of row.activity!.assets){
          const pid=padAssetPoolId(rawAsset);
          pidSet.add(pid);
          addNested(assetGroups,addr,pid,row);
        }
        continue;
      }
      if(hasRateOracle&&id===null&&ns===null){
        add(rateOracleGroups,addr,row);
      }
      if(!isRateOracleOnly){
        add(groups,JSON.stringify([addr,id,ns]),row);
        if(id===null&&ns===null)add(singleAddrGroups,addr,row);
      }
      this.#activityAddrs.add(addr);
      if(!row.activity){
        this.#undeclaredActivityAddrs.add(addr);
      }else{
        let mask=this.#acceptsKindMask.get(addr)??0;
        let hasTransfer=false;
        for(const kind of row.activity.on){
          const bit=activityKindBit(kind);
          if(bit!==0)mask|=bit;
          else if(kind==="asset-transfer-endpoint")hasTransfer=true;
        }
        if(mask!==0)this.#acceptsKindMask.set(addr,mask);
        if(hasTransfer){
          let tokens=this.#acceptsTransferTokens.get(addr);
          if(!tokens){tokens=new Set();this.#acceptsTransferTokens.set(addr,tokens);}
          for(const t of row.activity.assets)tokens.add(t.toLowerCase());
        }
      }
      if(id!==null){
        this.#managers.add(addr);
        add(groups,JSON.stringify([addr,id]),row);
        add(groups,JSON.stringify([addr]),row);
        addNested(managerIdGroups,addr,id,row);
        add(unscopedManagerGroups,addr,row);
      }
    }
    this.#knownAddresses=addresses;
    this.addresses=Object.freeze([...addresses]);
    this.#entries=new Map(Array.from(groups,([key,b])=>[key,freeze(b)]));
    for(const [addr,b] of singleAddrGroups)this.#singleAddrEntries.set(addr,freeze(b));
    for(const [addr,b] of rateOracleGroups)this.#rateOracleEntries.set(addr,freeze(b));
    for(const [addr,inner] of managerIdGroups){
      const frozenInner=new Map<string,PoolLegSelection>();
      for(const [pid,b] of inner)frozenInner.set(pid,freeze(b));
      this.#managerPoolEntries.set(addr,frozenInner);
    }
    for(const [addr,b] of unscopedManagerGroups)this.#unscopedManagerEntries.set(addr,freeze(b));
    for(const [addr,inner] of assetGroups){
      const frozenInner=new Map<string,PoolLegSelection>();
      for(const [pid,b] of inner)frozenInner.set(pid,freeze(b));
      this.#assetEntriesByAddr.set(addr,frozenInner);
    }
    this.#assetIdsByPool=new Map(Array.from(assetIds,([k,s])=>[k,Object.freeze([...s])]));
  }
  hasAddress(addr:string){return this.#knownAddresses.has(addr.toLowerCase());}
  isManager(addr:string){return this.#managers.has(addr.toLowerCase());}
  isAssetScoped(addr:string){return this.#assetScoped.has(addr.toLowerCase());}
  assetPoolIdsFor(addr:string):readonly string[]{return this.#assetIdsByPool.get(addr.toLowerCase())??[];}
  forAssetPool(addr:string,paddedAssetId:string):PoolLegSelection{
    return this.#assetEntriesByAddr.get(addr.toLowerCase())?.get(paddedAssetId.toLowerCase())??empty;
  }
  acceptsActivity(addr:string,kind:PoolActivityRule["on"][number],token?:string):boolean{
    const low=addr.toLowerCase();
    if(!this.#knownAddresses.has(low))return false;
    if(!this.#activityAddrs.has(low))return !this.#assetScoped.has(low);
    // Existing undeclared resources retain their established behavior. A pool
    // is refreshed as one unit if any enabled leg's declaration is affected.
    if(this.#undeclaredActivityAddrs.has(low))return true;
    if(kind==="asset-transfer-endpoint"){
      if(token===undefined)return false;
      return this.#acceptsTransferTokens.get(low)?.has(token.toLowerCase())===true;
    }
    const bit=activityKindBit(kind);
    return bit!==0&&((this.#acceptsKindMask.get(low)??0)&bit)!==0;
  }
  forPool(addr:string,id?:string|null,ns?:string|null):PoolLegSelection{
    const low=addr.toLowerCase();
    if(!this.#knownAddresses.has(low))return empty;
    const canonical=canonicalPhysicalPoolId(id);
    if(canonical===null&&ns==null)return this.#singleAddrEntries.get(low)??empty;
    if(canonical!==null&&ns===undefined)return this.#managerPoolEntries.get(low)?.get(canonical)??empty;
    return this.#entries.get(JSON.stringify([low,canonical,ns??null]))??empty;
  }
  forUnscopedManager(addr:string):PoolLegSelection{return this.#unscopedManagerEntries.get(addr.toLowerCase())??empty;}
  forRateOracle(addr:string):PoolLegSelection{return this.#rateOracleEntries.get(addr.toLowerCase())??empty;}
}
/** SQL pool identity is an observed address (plus optional manager pool ID).
 * Resource identity is opaque and comes from the startup Graph. A physical
 * pool may publish multiple resource keys, but the converse is not valid. */
export function publishedPoolLegIndex(rows:Iterable<PoolLegBinding>):PoolLegRefreshIndex {
  const resources=new Map<string,{poolAddress:string;poolId:string|null;ids:Map<string,PoolActivityRule|undefined>}>();
  const seen=new Set<string>();
  for(const {poolAddress,poolId,legId,stateKey,activity} of rows){
    const addr=poolAddress.toLowerCase(),id=canonicalPhysicalPoolId(poolId),old=resources.get(stateKey);
    if(seen.has(legId)||!stateKey)throw Error("duplicate SQL leg or missing published pool resource");
    if(old && (old.poolAddress!==addr||old.poolId!==id))throw Error("published pool resource aliases distinct physical pools");
    seen.add(legId);
    const entry=old??{poolAddress:addr,poolId:id,ids:new Map<string,PoolActivityRule|undefined>()};
    entry.ids.set(legId,activity);resources.set(stateKey,entry);
  }
  function* bindings(){
    for(const [stateKey,r] of resources)for(const [legId,activity] of r.ids)
      yield {poolAddress:r.poolAddress,poolId:r.poolId,stateKey,legId,activity};
  }
  return new PoolLegRefreshIndex(bindings(),true);
}
function collect(
  index:PoolLegRefreshIndex,
  inputs:readonly {address:string;ids?:readonly string[]|null;assetIds?:readonly string[];rateOracle?:boolean}[],
  invalidated?:{readonly legIds:readonly string[];readonly managers:readonly string[]},
){
  const direct=new Map<string,{poolAddress:string;poolId?:string}>(),fallback=new Set<string>();
  const groups:PoolLegSelection[]=[],unknown:PoolLegSelection[]=[];
  for(const v of inputs){
    const a=v.address.toLowerCase();
    if(v.rateOracle===true){
      const ro=index.forRateOracle(a);
      if(ro.legIds.length){
        direct.set(touchedPoolKey(a),{poolAddress:a});
        groups.push(ro);
      }
      continue;
    }
    if(v.assetIds!==undefined){
      for(const pid of v.assetIds){
        const canonical=canonicalPhysicalPoolId(pid)!;
        const scoped=index.forAssetPool(a,canonical);
        if(scoped.legIds.length){
          direct.set(touchedPoolKey(a,canonical),{poolAddress:a,poolId:canonical});
          groups.push(scoped);
        }
      }
      continue;
    }
    const single=index.forPool(a);
    if(single.legIds.length){
      // The same SQL target can have both address-only and manager/ID rows.
      // Receiving a manager event cannot prove a second, address-only pool
      // moved. Keep its conservative pricing work without inflating pool hits.
      if(index.publishedPoolResources && index.isManager(a))unknown.push(single);
      else {direct.set(touchedPoolKey(a),{poolAddress:a});groups.push(single);}
    }
    if(!index.isManager(a))continue;
    if(v.ids==null){fallback.add(a);unknown.push(index.forUnscopedManager(a));continue;}
    for(const item of v.ids){const id=canonicalPhysicalPoolId(item)!;const scoped=index.forPool(a,id);
      if(scoped.legIds.length){direct.set(touchedPoolKey(a,id),{poolAddress:a,poolId:id});groups.push(scoped);}}
  }
  const known=combined(groups),other=combined(unknown);
  return {
    ...combined([known,other]),
    directLegIds:known.legIds,
    directStateKeys:known.stateKeys,
    directPools:[...direct.values()],
    touchedPoolKeys:[...direct.keys()],
    fallbackLegIds:other.legIds,
    fallbackManagers:[...fallback],
    invalidatedLegIds:invalidated?.legIds??EMPTY_STRING_ARRAY,
    invalidatedManagers:invalidated?.managers??EMPTY_STRING_ARRAY,
  };
}
export function observePoolBalanceRefresh(index:PoolLegRefreshIndex,addresses:readonly string[]){
  const items:{address:string;assetIds?:readonly string[];rateOracle?:boolean}[]=[];
  for(const addr of addresses){
    items.push({address:addr});
    if(index.isAssetScoped(addr))items.push({address:addr,assetIds:index.assetPoolIdsFor(addr)});
    if(index.acceptsActivity(addr,"rate-oracle-emitter"))items.push({address:addr,rateOracle:true});
  }
  return collect(index,items);
}
/** No recursive invalidation through route hops. A transfer treats the two
 * balance owners as addresses, not every pool using the token. Unknown
 * singleton activity is explicit and confined to that manager. */
const EMPTY_STRING_ARRAY: readonly string[] = Object.freeze([]);
const EMPTY_OBSERVED_REFRESH = Object.freeze({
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

const ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ERC20_APPROVAL_TOPIC = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const ZERO_TOPIC_WORD = "0x0000000000000000000000000000000000000000000000000000000000000000";

/**
 * Pure peer-to-peer ERC-20 `Transfer(from != 0, to != 0, from != self, to != self)`,
 * `Approval`, and family-declared p2p share-transfer logs emitted by a vault/share-token contract
 * do not alter its supply or share-to-underlying conversion rate (mint/burn, self-transfers,
 * and `asset-transfer-endpoint` balance hits on pools holding the token remain unaffected).
 */
export function isNonPriceErc20EmitterLog(
  obs: { readonly address: string; readonly topics: readonly string[] },
  p2pShareTransferTopics?: ReadonlySet<string>,
): boolean {
  if (obs.topics.length !== 3) return false;
  const t0 = obs.topics[0]?.toLowerCase();
  if (!t0) return false;
  if (t0 === ERC20_APPROVAL_TOPIC) return true;
  if (t0 !== ERC20_TRANSFER_TOPIC && !(p2pShareTransferTopics?.has(t0) === true)) return false;
  const t1 = obs.topics[1]?.toLowerCase();
  const t2 = obs.topics[2]?.toLowerCase();
  if (!t1 || !t2 || t1 === ZERO_TOPIC_WORD || t2 === ZERO_TOPIC_WORD) return false;
  const selfWord = "0x000000000000000000000000" + obs.address.toLowerCase().slice(2);
  return t1 !== selfWord && t2 !== selfWord;
}

/**
 * Standard share-token / yield-vault / aToken events declared in each family's `touched.json`
 * (`externalCallFilters.rateConservingVaultEvents`) that strictly conserve share-to-underlying
 * conversion rate inside the same block. Used ONLY for downstream `"rate-oracle-emitter"`
 * extra-touch legs (primary `"log-emitter"` legs on the vault itself remain unaffected).
 */
export function isNonRateChangeVaultEmitterLog(
  obs: { readonly address: string; readonly topics: readonly string[] },
  rateConservingVaultTopics?: ReadonlySet<string>,
  p2pShareTransferTopics?: ReadonlySet<string>,
): boolean {
  if (isNonPriceErc20EmitterLog(obs, p2pShareTransferTopics)) return true;
  const t0 = obs.topics[0]?.toLowerCase();
  if (!t0) return false;
  if (rateConservingVaultTopics?.has(t0) === true) return true;
  // Mint (from == 0) / Burn (to == 0) ERC-20 Transfers paired with share Deposit/Withdraw are rate-conserving.
  if (t0 === ERC20_TRANSFER_TOPIC && obs.topics.length === 3) {
    const t1 = obs.topics[1]?.toLowerCase();
    const t2 = obs.topics[2]?.toLowerCase();
    if (t1 === ZERO_TOPIC_WORD || t2 === ZERO_TOPIC_WORD) return true;
  }
  return false;
}

export function observePoolLegRefresh(index:PoolLegRefreshIndex,obs:BlockTouchedObservation,readIds?:PoolLogScopes){
  if(obs.kind==="call"){
    if(!index.hasAddress(obs.target))return EMPTY_OBSERVED_REFRESH;
    const items:{address:string;assetIds?:readonly string[];rateOracle?:boolean}[]=[];
    if(index.acceptsActivity(obs.target,"call-target"))items.push({address:obs.target});
    if(index.isAssetScoped(obs.target))items.push({address:obs.target,assetIds:index.assetPoolIdsFor(obs.target)});
    return items.length?collect(index,items):EMPTY_OBSERVED_REFRESH;
  }
  const hasEmitter=index.hasAddress(obs.address);
  const endpoints=blockTransferEndpoints(obs.topics);
  let anyEndpointKnown=false;
  for(let i=0;i<endpoints.length;i++){
    if(index.hasAddress(endpoints[i]!)){anyEndpointKnown=true;break;}
  }
  if(!hasEmitter&&!anyEndpointKnown)return EMPTY_OBSERVED_REFRESH;
  const isMgr=hasEmitter&&index.isManager(obs.address);
  const ids=isMgr&&readIds?readIds({address:obs.address,topics:obs.topics,data:obs.data}):undefined;
  const canonicalAmount=anyEndpointKnown&&endpoints.length===2&&obs.data.length===66&&/^0x[0-9a-f]{64}$/i.test(obs.data);
  const items:{address:string;ids?:readonly string[]|null;assetIds?:readonly string[];rateOracle?:boolean}[]=[];
  const invalidatedLegs=new Set<string>();
  const invalidatedManagers=new Set<string>();
  const recordManagerInvalidation=(addr:string)=>{
    const low=addr.toLowerCase();
    let added=false;
    for(const lid of index.forUnscopedManager(low).legIds){invalidatedLegs.add(lid);added=true;}
    for(const lid of index.forPool(low).legIds){invalidatedLegs.add(lid);added=true;}
    for(const pid of index.assetPoolIdsFor(low)){
      for(const lid of index.forAssetPool(low,pid).legIds){invalidatedLegs.add(lid);added=true;}
    }
    if(added)invalidatedManagers.add(low);
  };
  if(hasEmitter){
    const isInvalidateIds=Array.isArray(ids)&&ids.includes(POOL_LOG_SCOPE_INVALIDATE_BINDINGS);
    if(isInvalidateIds){
      recordManagerInvalidation(obs.address);
    }else{
      const acceptsEmitter=index.acceptsActivity(obs.address,"log-emitter");
      const acceptsRateOracle=index.acceptsActivity(obs.address,"rate-oracle-emitter");
      const acceptsPoolId=ids!=null&&ids.length>0&&index.acceptsActivity(obs.address,"pool-id-event");
      if(acceptsPoolId){
        items.push({address:obs.address,ids});
      }else if(acceptsEmitter){
        if(isMgr){
          items.push({address:obs.address,ids});
        }else if(!isNonPriceErc20EmitterLog(obs,readIds?.p2pShareTransferTopics)){
          const nonMgrScope=readIds?readIds({address:obs.address,topics:obs.topics,data:obs.data}):null;
          if(Array.isArray(nonMgrScope)&&nonMgrScope.includes(POOL_LOG_SCOPE_INVALIDATE_BINDINGS)){
            recordManagerInvalidation(obs.address);
          }else if(!Array.isArray(nonMgrScope)||nonMgrScope.length>0){
            items.push({address:obs.address,ids});
          }
        }
      }
      if(acceptsRateOracle&&!isNonRateChangeVaultEmitterLog(obs,readIds?.rateConservingVaultTopics,readIds?.p2pShareTransferTopics)){
        const roScope=readIds?readIds({address:obs.address,topics:obs.topics,data:obs.data}):null;
        if(Array.isArray(roScope)&&roScope.includes(POOL_LOG_SCOPE_INVALIDATE_BINDINGS)){
          recordManagerInvalidation(obs.address);
        }else if(!Array.isArray(roScope)||roScope.length>0){
          items.push({address:obs.address,rateOracle:true});
        }
      }
    }
  }
  if(hasEmitter&&index.isAssetScoped(obs.address)){
    const decoded=readIds?.readAssets?.({address:obs.address,topics:obs.topics,data:obs.data});
    if(decoded==null){
      items.push({address:obs.address,assetIds:index.assetPoolIdsFor(obs.address)});
    }else if(decoded.includes(POOL_LOG_SCOPE_INVALIDATE_BINDINGS)){
      recordManagerInvalidation(obs.address);
    }else if(decoded.length>0){
      const all=decoded.includes("*all*");
      const assetIds=all?index.assetPoolIdsFor(obs.address):decoded.filter(address).map(padAssetPoolId);
      if(assetIds.length>0)items.push({address:obs.address,assetIds});
    }
  }
  if(anyEndpointKnown){
    for(const ep of endpoints){
      if(!index.hasAddress(ep))continue;
      if(index.acceptsActivity(ep,"asset-transfer-endpoint",canonicalAmount?obs.address:undefined)){
        if(canonicalAmount&&readIds?.settlementBalanceOnly?.(ep)===true){
          if(index.isManager(ep))items.push({address:ep,ids:[]});
        }else{
          items.push({address:ep,ids:null});
        }
      }
      if(canonicalAmount&&index.isAssetScoped(ep)&&!readIds?.settlementBalanceOnly?.(ep)&&address(obs.address)){
        items.push({address:ep,assetIds:[padAssetPoolId(obs.address)]});
      }
    }
  }
  const inv=invalidatedLegs.size>0||invalidatedManagers.size>0
    ? {legIds:Object.freeze([...invalidatedLegs]),managers:Object.freeze([...invalidatedManagers])}
    : undefined;
  return items.length||inv?collect(index,items,inv):EMPTY_OBSERVED_REFRESH;
}

export type ObservedPoolLegRefresh = ReturnType<typeof observePoolLegRefresh>;

export interface ScopedPoolLegSlice {
  readonly scopeId: string;
  readonly index: PoolLegRefreshIndex;
  readonly poolLogScopes?: PoolLogScopes;
}

/**
 * Per-selector isolated refresh dispatcher: indexes each selector's own `PoolLegRefreshIndex`
 * + `PoolLogScopes` by lowercase address (`O(1)` Map lookup on the hot path) so events on a
 * shared contract are decoded independently under each selector's own `touched.json` rules
 * without cross-family bleed or conflict.
 */
export class ScopedPoolLegDispatcher {
  readonly #slicesByAddr = new Map<string, readonly ScopedPoolLegSlice[]>();
  readonly addresses: readonly string[];

  constructor(slices: readonly ScopedPoolLegSlice[]) {
    const map = new Map<string, ScopedPoolLegSlice[]>();
    for (const slice of slices) {
      for (const addr of slice.index.addresses) {
        let list = map.get(addr);
        if (!list) {
          list = [];
          map.set(addr, list);
        }
        list.push(slice);
      }
    }
    for (const [addr, list] of map) {
      this.#slicesByAddr.set(addr, Object.freeze(list));
    }
    this.addresses = Object.freeze([...map.keys()]);
  }

  observe(obs: BlockTouchedObservation): ObservedPoolLegRefresh {
    if (obs.kind === "call") {
      const slices = this.#slicesByAddr.get(obs.target.toLowerCase());
      if (!slices || slices.length === 0) return EMPTY_OBSERVED_REFRESH;
      if (slices.length === 1) {
        return observePoolLegRefresh(slices[0]!.index, obs, slices[0]!.poolLogScopes);
      }
      return mergeObservedRefreshes(slices.map((s) => observePoolLegRefresh(s.index, obs, s.poolLogScopes)));
    }
    const emitterSlices = this.#slicesByAddr.get(obs.address.toLowerCase());
    const endpoints = blockTransferEndpoints(obs.topics);
    let candidate: ScopedPoolLegSlice | undefined;
    let multi: Set<ScopedPoolLegSlice> | undefined;
    const addSlice = (s: ScopedPoolLegSlice) => {
      if (candidate === undefined) {
        candidate = s;
      } else if (candidate !== s) {
        if (!multi) multi = new Set([candidate]);
        multi.add(s);
      }
    };
    if (emitterSlices) {
      for (let i = 0; i < emitterSlices.length; i++) addSlice(emitterSlices[i]!);
    }
    for (let i = 0; i < endpoints.length; i++) {
      const epSlices = this.#slicesByAddr.get(endpoints[i]!);
      if (epSlices) {
        for (let j = 0; j < epSlices.length; j++) addSlice(epSlices[j]!);
      }
    }
    if (candidate === undefined) return EMPTY_OBSERVED_REFRESH;
    if (!multi) {
      return observePoolLegRefresh(candidate.index, obs, candidate.poolLogScopes);
    }
    const results: ObservedPoolLegRefresh[] = [];
    for (const s of multi) {
      const r = observePoolLegRefresh(s.index, obs, s.poolLogScopes);
      if (
        r.legIds.length > 0 ||
        r.fallbackManagers.length > 0 ||
        r.touchedPoolKeys.length > 0 ||
        r.invalidatedLegIds.length > 0 ||
        r.invalidatedManagers.length > 0
      ) {
        results.push(r);
      }
    }
    return mergeObservedRefreshes(results);
  }
}

function mergeObservedRefreshes(results: readonly ObservedPoolLegRefresh[]): ObservedPoolLegRefresh {
  let single: ObservedPoolLegRefresh | undefined;
  let nonEmpty = 0;
  for (const r of results) {
    if (
      r.legIds.length === 0 &&
      r.fallbackManagers.length === 0 &&
      r.touchedPoolKeys.length === 0 &&
      r.invalidatedLegIds.length === 0 &&
      r.invalidatedManagers.length === 0
    ) {
      continue;
    }
    nonEmpty++;
    if (nonEmpty === 1) single = r;
  }
  if (nonEmpty === 0) return EMPTY_OBSERVED_REFRESH;
  if (nonEmpty === 1) return single!;
  const legIds = new Set<string>();
  const stateKeys = new Set<string>();
  const directLegIds = new Set<string>();
  const directStateKeys = new Set<string>();
  const directPools = new Map<string, { poolAddress: string; poolId?: string }>();
  const touchedPoolKeys = new Set<string>();
  const fallbackLegIds = new Set<string>();
  const fallbackManagers = new Set<string>();
  const invalidatedLegIds = new Set<string>();
  const invalidatedManagers = new Set<string>();
  for (const r of results) {
    for (const x of r.legIds) legIds.add(x);
    for (const x of r.stateKeys) stateKeys.add(x);
    for (const x of r.directLegIds) directLegIds.add(x);
    for (const x of r.directStateKeys) directStateKeys.add(x);
    for (const p of r.directPools) directPools.set(touchedPoolKey(p.poolAddress, p.poolId), p);
    for (const x of r.touchedPoolKeys) touchedPoolKeys.add(x);
    for (const x of r.fallbackLegIds) fallbackLegIds.add(x);
    for (const x of r.fallbackManagers) fallbackManagers.add(x);
    for (const x of r.invalidatedLegIds) invalidatedLegIds.add(x);
    for (const x of r.invalidatedManagers) invalidatedManagers.add(x);
  }
  return {
    legIds: Object.freeze([...legIds]),
    stateKeys: Object.freeze([...stateKeys]),
    directLegIds: Object.freeze([...directLegIds]),
    directStateKeys: Object.freeze([...directStateKeys]),
    directPools: [...directPools.values()],
    touchedPoolKeys: [...touchedPoolKeys],
    fallbackLegIds: Object.freeze([...fallbackLegIds]),
    fallbackManagers: [...fallbackManagers],
    invalidatedLegIds: Object.freeze([...invalidatedLegIds]),
    invalidatedManagers: Object.freeze([...invalidatedManagers]),
  };
}
