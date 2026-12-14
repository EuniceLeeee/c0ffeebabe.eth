import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {enabledClaimDefinitions,enabledDiscoveryDefinitions} from './selector-live-conversions.mjs';

const DECLARATIVE_TYPES = new Set(['eventSwap', 'vaultMintBurn', 'sameTxCreditPair', 'zeroInOutClaim']);

// Load an optional evidence recipe alongside the enabled Family, not a second
// protocol registry. Only values declared as selectors/topics enter SQL literals.
export function familyDiscoveryCatalogFromEntries(definitions, familyDirForSelector, options = {}){
  const domainFilter = options.domainFilter ?? 'conversion';
  assert(domainFilter === 'conversion' || domainFilter === 'claim' || domainFilter === 'all', 'invalid discovery domainFilter: ' + String(domainFilter));
  const rules={},creditSelectors=new Set(),claimSelectors=new Set(),methods=new Set(),topics=new Set(),outputs=new Set(),modules={};
  for(const d of [...definitions].sort((a,b)=>a.selector.localeCompare(b.selector))){
    const id=d.selector;assert.match(id,/^0x[0-9a-f]{8}$/);
    const dir=familyDirForSelector(id);
    const path=new URL('edge-discovery.json',dir);
    if(!existsSync(path))continue;
    const famDef=JSON.parse(readFileSync(new URL('selector-'+id.slice(2)+'.json',dir),'utf8'));
    assert.equal(famDef.selector,id);
    if(domainFilter==='conversion' && famDef.domain==='claim')continue;
    if(domainFilter==='claim' && famDef.domain!=='claim')continue;
    if(famDef.domain==='credit')creditSelectors.add(id);
    if(famDef.domain==='claim')claimSelectors.add(id);
    assert(!Object.hasOwn(rules,id),'duplicate discovery owner');
    const rule=JSON.parse(readFileSync(path,'utf8')),s=rule.source;
    assert(s&&typeof s==='object','missing discovery source '+id);
    assert.equal(s.allowance,undefined,'allowance smuggling forbidden '+id);
    if(rule.type==='familyModule'){
      assert(existsSync(new URL('discover.mjs',dir)),'missing Family discover.mjs '+id);
      modules[id]='./listener/src/searcher/venues/selector-native/selector-'+id.slice(2)+'-family/discover.mjs';
    }else{
      assert(DECLARATIVE_TYPES.has(rule.type),'unsupported discovery rule type '+id+': '+String(rule.type));
      assert(!existsSync(new URL('discover.mjs',dir)),'declarative Family must not have discover.mjs '+id);
    }
    if(s.inputs!==undefined)assert(Array.isArray(s.inputs),'inputs must be an array '+id);
    assert(Array.isArray(s.outputs),'outputs must be an array '+id);
    for(const v of s.outputs){assert.match(v,/^0x[0-9a-f]{8}$/);outputs.add(v);}
    rules[id]=rule;
    const colSelectors=(s.collateral?.variants??[]).map(cv=>cv.selector);
    for(const v of [id,...(s.inputs??[]),...colSelectors,s.callSelector,s.inputSelector,s.outputSelector].filter(x=>x!==undefined)){
      assert.match(v,/^0x[0-9a-f]{8}$/);methods.add(v);
    }
    if(s.eventTopics!==undefined)assert(Array.isArray(s.eventTopics),'eventTopics must be an array');
    if(s.pairEventTopics!==undefined)assert(Array.isArray(s.pairEventTopics),'pairEventTopics must be an array');
    if(s.eventVariants!==undefined)assert(Array.isArray(s.eventVariants),'eventVariants must be an array');
    const variantTopics=(s.eventVariants??[]).map(v=>v.topic0);
    const colTopics=(s.collateral?.variants??[]).map(cv=>cv.event?.topic0);
    for(const v of [
      s.eventTopic0,
      ...(s.eventTopics??[]),
      s.event?.topic0,
      ...variantTopics,
      ...(s.pairEventTopics??[]),
      s.debt?.event?.topic0,
      ...colTopics,
      s.transferTopic,
    ].filter(x=>x!==undefined)){
      assert.match(v,/^0x[0-9a-f]{64}$/);topics.add(v);
    }
  }
  return {
    rules,
    creditSelectors:[...creditSelectors].sort(),
    claimSelectors:[...claimSelectors].sort(),
    methods:[...methods].sort(),
    topics:[...topics].sort(),
    outputs:[...outputs].sort(),
    modules,
  };
}
export function familyDiscoveryCatalog(options = {}){
  const domainFilter = options.domainFilter ?? 'conversion';
  const defs = domainFilter === 'claim'
    ? enabledClaimDefinitions()
    : domainFilter === 'all'
      ? [...enabledDiscoveryDefinitions(), ...enabledClaimDefinitions()]
      : enabledDiscoveryDefinitions();
  return familyDiscoveryCatalogFromEntries(
    defs,
    id=>new URL('../listener/src/searcher/venues/selector-native/selector-'+id.slice(2)+'-family/',import.meta.url),
    { domainFilter },
  );
}
export function claimDiscoveryCatalog(){
  return familyDiscoveryCatalog({ domainFilter: 'claim' });
}
