import assert from "node:assert/strict";import {test} from "node:test";
import {collectStartupActivity,collectIndexedStartupActivity,StartupActivityCollector,type ActivityRangeControl} from "../blockscan-startup-catchup.js";
import {MAX_ACTIVITY_TRANSITIONS,readBlockTouchedStateKeys,physicalRankingScope,sqlPoolPriceActivityScope,sqlPoolPriceSpanUnion,
  type BlockTouchedStateKeyResolver,type BlockTouchedProvider} from "../blockscan-touched-state.js";
const H=(n:number)=>"0x"+n.toString(16).padStart(64,"0"),A=(n:number)=>"0x"+n.toString(16).padStart(40,"0");
const h=(n:number)=>({number:n,hash:H(n),parentHash:H(n-1),transactionHashes:[],passiveTouchedAddresses:[] as string[]|undefined});
const S=MAX_ACTIVITY_TRANSITIONS;
const c1=100+S,c2=100+2*S,c3=100+3*S,endNum=c3+S-20;
const base=h(100),target=h(endNum),manager=A(3),asset=A(4);
function resolver():BlockTouchedStateKeyResolver{return Object.assign(((o,b,_count,hit)=>{
  if(o.kind!=="log")return [];
  if(o.address===manager&&o.topics[0]===H(17)){hit?.(["leg:"+b.number],["pool:"+o.topics[1]]);return ["leg:"+b.number];}
  if(o.address===manager){hit?.(["ambiguous-manager"],[]);return ["ambiguous-manager"];}
  return [];
}) as BlockTouchedStateKeyResolver,{supportsSqlPoolPriceScope:()=>true,supportsPhysicalRankingScope:()=>true});}
function provider(){let reads=0;return {get reads(){return reads;},async getLogs(f:Parameters<BlockTouchedProvider["getLogs"]>[0]){
  assert("blockHash" in f);reads++;const n=Number(BigInt(f.blockHash));const log=(address:string,topics:string[])=>({address,topics,blockHash:f.blockHash,data:"0x"});
  return n===200||n===endNum?[log(manager,[H(17),H(n)])]:n===c2?[log(manager,[H(19),H(982)])]:n===c2+188?[log(asset,[H(21)])]:[];
},async send(){throw Error("no external I/O");}};}
const rangeReader=(p:ReturnType<typeof provider>,r:BlockTouchedStateKeyResolver)=>(n:number,head:ReturnType<typeof h>,ctl:ActivityRangeControl)=>
  readBlockTouchedStateKeys(p,n,manager,head,{...ctl,readHeader:async i=>h(i)},r,{mode:"logs"});
const packet=(k:ReadonlySet<string>,r:BlockTouchedStateKeyResolver,end=target)=>sqlPoolPriceActivityScope(k,r,base,end);
test("multi-chunk complete RPC transitions: only observed physical pools dirty, wide unknown is separate, raw Exact keys preserved; no rank or receipt issued",async()=>{
 const p=provider(),r=resolver(),spans:number[]=[];
 const keys=await collectStartupActivity({target,range:{previousSource:base},readHeader:async n=>h(n),readRange:(n,t,c)=>{spans.push(n);return rangeReader(p,r)(n,t,c);}});
 assert.deepEqual(spans,[c1,c2,c3,endNum]);assert.equal(p.reads,endNum-100);
 const s=packet(keys,r)!;assert(s);assert(s.touchedPoolKey("pool:"+H(200))&&s.touchedPoolKey("pool:"+H(endNum))&&!s.touchedPoolKey("pool:"+H(982)));
 assert(s.poolDirty("ambiguous-manager"));assert(keys.has(H(982))&&keys.has(asset)&&keys.has("ambiguous-manager"));
 assert(!physicalRankingScope(keys,r,base,target));assert(!packet(new Set(keys),r));assert(!packet(keys,resolver()));
 assert(!sqlPoolPriceActivityScope(keys,r,{...base,hash:H(99)},target));assert(!packet(keys,r,{...target,hash:H(5)}));
});
test("failure after first chunk then restart from canonical cursor; same target replay and further extension keep earlier pool facts immutable",async()=>{
 const p=provider(),r=resolver(),chunks:number[]=[],checks:number[]=[];let abort=true;
 const collector=new StartupActivityCollector({readHeader:async n=>{checks.push(n);return h(n);},readRange:(n,t,c)=>{
   chunks.push(n);if(n===c2&&abort){abort=false;throw Error("temporary range failure");}return rangeReader(p,r)(n,t,c);}});
 const at=(n:number)=>collector.collect({target:h(n),range:{previousSource:base}});
 await assert.rejects(at(c3),/temporary/);assert.deepEqual(chunks,[c1,c2]);const k=await at(c3),s=packet(k,r,h(c3))!;
 assert(s.touchedPoolKey("pool:"+H(200)));assert(!s.touchedPoolKey("pool:"+H(endNum)));assert.deepEqual(chunks,[c1,c2,c2,c3]);assert(checks.includes(100)&&checks.includes(c1));
 const replay=await at(c3);assert(packet(replay,r,h(c3)));assert.equal(chunks.length,4);const ext=await at(endNum);assert(packet(ext,r)!.touchedPoolKey("pool:"+H(endNum)));
 assert(!s.touchedPoolKey("pool:"+H(endNum)));assert(!physicalRankingScope(ext,r,base,target));assert.equal(p.reads,endNum-100);
});
test("copied or mutated key set, missing passive coverage, different reader or resolver, not contiguously chained: leave unscoped",async()=>{
 for(const fault of ["copy","mutate","missing","provider","resolver"] as const){
   const p=provider(),r=resolver();const keys=await collectStartupActivity({target:h(c1+1),range:{previousSource:base},readHeader:async n=>h(n),readRange:async(n,t,c)=>{
     const original=await rangeReader(n===c1+1&&fault==="provider"?provider():p,n===c1+1&&fault==="resolver"?resolver():r)(n,
       n===c1+1&&fault==="missing"?{...t,passiveTouchedAddresses:undefined}:t,c);
     if(n===c1&&fault==="mutate")(original as Set<string>).clear();
     return n===c1&&fault==="copy"?new Set(original):original;}});
   assert(!packet(keys,r,h(c1+1)),fault);
 }
 const p=provider(),r=resolver(),rr=rangeReader(p,r),a=await rr(c1,h(c1),{previousSource:base,captureSqlPoolSpan:true}),b=await rr(c1+1,h(c1+1),{previousSource:h(c1),captureSqlPoolSpan:true});
 for(const f of [
   (x:ReturnType<typeof sqlPoolPriceSpanUnion>)=>{x.append(b,h(c1),h(c1+1));x.append(a,base,h(c1));},
   (x:ReturnType<typeof sqlPoolPriceSpanUnion>)=>{x.append(a,base,h(c1));x.append(b,{...h(c1),hash:H(5000)},h(c1+1));},
   (x:ReturnType<typeof sqlPoolPriceSpanUnion>)=>{x.append(a,base,h(c1));x.append(a,base,h(c1));},
 ]){const u=sqlPoolPriceSpanUnion(base);f(u);assert(!u.finish(h(c1+1)));}
 const clean=sqlPoolPriceSpanUnion(base);clean.append(a,base,h(c1));clean.append(b,h(c1),h(c1+1));const out=clean.finish(h(c1+1))!;assert(packet(out,r,h(c1+1)));
 await rangeReader(p,resolver())(c1+2,h(c1+2),{previousSource:h(c1+1),captureSqlPoolSpan:true});assert(!clean.finish(h(c1+1)));assert(!packet(out,r,h(c1+1)));
});
test("checkpoint canonical check and indexed prefix cannot issue SQL pool facts",async()=>{
 const p=provider(),r=resolver();let swapped=false;
 const collector=new StartupActivityCollector({readHeader:async n=>swapped&&n===c1?{...h(n),hash:H(9999)}:h(n),readRange:rangeReader(p,r)});
 const first=await collector.collect({target:h(c1),range:{previousSource:base}});assert(packet(first,r,h(c1)));swapped=true;
 await assert.rejects(collector.collect({target,range:{previousSource:base}}),/canonical anchor mismatch/);
 const indexed=await collectIndexedStartupActivity({target:h(c2+3),range:{previousSource:base},readHeader:async n=>h(n),readRange:rangeReader(p,r),readCutoff:async()=>102,readIndexed:async()=>new Set(["index-only"])});
 assert(indexed.has("index-only"));assert(!packet(indexed,r,h(c2+3)));
});
