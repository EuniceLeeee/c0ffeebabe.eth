import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {enabledDiscoveryDefinitions} from './selector-live-conversions.mjs';

// Load an optional evidence recipe alongside the enabled Family, not a second
// protocol registry. Only values declared as selectors/topics enter SQL literals.
export function familyDiscoveryCatalogFromEntries(definitions, familyDirForSelector){
  const rules={},creditSelectors=new Set(),methods=new Set(),topics=new Set(),outputs=new Set(),modules={};
  for(const d of [...definitions].sort((a,b)=>a.selector.localeCompare(b.selector))){
    const id=d.selector;assert.match(id,/^0x[0-9a-f]{8}$/);
    const dir=familyDirForSelector(id);
    const path=new URL('edge-discovery.json',dir);
    if(!existsSync(path))continue;
    const famDef=JSON.parse(readFileSync(new URL('selector-'+id.slice(2)+'.json',dir),'utf8'));
    assert.equal(famDef.selector,id);
    if(famDef.domain==='credit')creditSelectors.add(id);
    assert(!Object.hasOwn(rules,id),'duplicate discovery owner');
    const rule=JSON.parse(readFileSync(path,'utf8')),s=rule.source;
    if(rule.type==='familyModule'){
      assert(existsSync(new URL('discover.mjs',dir)),'missing Family discover.mjs '+id);
      modules[id]='./listener/src/searcher/venues/selector-native/selector-'+id.slice(2)+'-family/discover.mjs';
      for(const v of s.outputs){assert.match(v,/^0x[0-9a-f]{8}$/);outputs.add(v);}
    }else{
      assert.deepEqual(rule.type,['ordered','ChildEvent']);
      assert(['indexed-child-pair','transfer-child-pair'].includes(s.mode));
    }
    rules[id]=rule;
    for(const v of [id,...(s.inputs??[]),s.callSelector,s.inputSelector,s.outputSelector,s.allowance?.callSelector].filter(x=>x!==undefined)){
      assert.match(v,/^0x[0-9a-f]{8}$/);methods.add(v);
    }
    if(s.eventTopics!==undefined)assert(Array.isArray(s.eventTopics),'eventTopics must be an array');
    for(const v of [s.eventTopic0,...(s.eventTopics??[]),s.transferTopic,s.allowance?.eventTopic0].filter(x=>x!==undefined)){
      assert.match(v,/^0x[0-9a-f]{64}$/);topics.add(v);
    }
  }
  return {rules,creditSelectors:[...creditSelectors].sort(),methods:[...methods].sort(),topics:[...topics].sort(),outputs:[...outputs].sort(),modules};
}
export function familyDiscoveryCatalog(){
  return familyDiscoveryCatalogFromEntries(
    enabledDiscoveryDefinitions(),
    id=>new URL('../listener/src/searcher/venues/selector-native/selector-'+id.slice(2)+'-family/',import.meta.url),
  );
}
