import {discoverFamilyEventEdges} from './selector-family-event-discovery.mjs';
import {DEFAULT_CREDIT_SELECTORS, filterPhysicallyValidDiscoveredEdges} from '../listener/src/searcher/live-conversion-physics.mjs';

const indirect=new Set(['caller-receipt-net-flow','subtree-net-flow','prepaid-and-subtree-net-flow']);
export function composeFamilyObservations(legacy,frames,logs,rules,modules,extraCreditSelectors,extraClaimSelectors){
  if(!frames.some(f=>Object.hasOwn(rules,f.input?.slice(0,10))))return legacy;
  const rawOwned=discoverFamilyEventEdges(frames.map(f=>({...f,input:f.discoveryInput??f.input?.slice(0,10),
    output:f.discoveryOutput??null})),logs,rules,modules);
  const creditSelectors=new Set(DEFAULT_CREDIT_SELECTORS);
  if(Array.isArray(extraCreditSelectors))for(const s of extraCreditSelectors)creditSelectors.add(String(s).toLowerCase());
  const claimSelectors=new Set();
  if(Array.isArray(extraClaimSelectors))for(const s of extraClaimSelectors)claimSelectors.add(String(s).toLowerCase());
  for(const [sel,r] of Object.entries(rules)){
    if(r?.domain==='credit')creditSelectors.add(sel.toLowerCase());
    if(r?.domain==='claim'||r?.type==='zeroInOutClaim')claimSelectors.add(sel.toLowerCase());
  }
  const owned=rawOwned.length>0?filterPhysicallyValidDiscoveredEdges(rawOwned,frames,logs,null,{creditSelectors,claimSelectors}):rawOwned;
  const keep=legacy.filter(e=>{
    // A registered recognizer is authoritative even when evidence is missing.
    if(Object.hasOwn(rules,e.selector))return false;
    if(e.poolId || !indirect.has(e.evidence)||!e.receiptIndices)return true;
    const ids=new Set(e.receiptIndices.split(','));
    // Don't count a router's roll-up of the very same settlement as a
    // second venue. A sibling or separately evidenced outer action survives.
    return !owned.some(c=>(e.callPath===''?c.callPath!=='':c.callPath.startsWith(e.callPath+','))
      && e.tokenIn===c.tokenIn && e.tokenOut===c.tokenOut && c.receiptIndices.split(',').some(i=>ids.has(i)));
  });
  return keep.concat(owned);
}
