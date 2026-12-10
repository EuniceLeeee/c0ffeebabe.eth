import assert from 'node:assert/strict';import test from 'node:test';
import {ADDR} from '../../shared/constants/addresses.js';
import {buildEffectiveMids,countEffectiveUsableQuotes,effectiveAmountReferences,effectiveHistoricalRankingHint,effectiveRowAmountReference,effectiveRowExecutionVerified,
 bindVerifiedSqlNativePoolRestore,reconcileEffectiveMidSnapshotToReady,withEffectiveRowColumns,exportEffectiveMidReplayState,restoreEffectiveMidReplayState,type EffectiveMidSnapshot,type EffectivePricingInput} from '../blockscan-effective-mid.js';
import {createBlockScanStartupExecutionPreflight} from '../blockscan-startup-execution-preflight.js';
import {BlockScanSimRejectCache} from '../blockscan-sim-reject-cache.js';import type {TokenEdge} from '../planner/token-graph.js';
import {PoolLegRefreshIndex,observePoolLegRefresh} from '../pool-leg-refresh.js';
import type {StrictProductionRuntimeSession} from '../strict-production-runtime-session.js';import type {StartupNodeInvocation,StartupNodeSimulation} from '../blockscan-startup-node-simulation.js';
const w=ADDR.WETH.toLowerCase(),edge=(id:string,tokenIn:string,tokenOut:string):TokenEdge=>Object.freeze({canonicalEdgeId:id as TokenEdge['canonicalEdgeId'],instanceKey:id,
  tokenIn,tokenOut,target:id,adapterId:'fixture',slotKind:'swap',edgeKind:'swap',leavesStandingPosition:false,executionVerification:'startup-simulation'});
const h1=edge('fund-A',w,'x'),h2=edge('fund-B',w,'x'),t=edge('market','x','y'),remote=edge('orphan','no-source','suffix');
const graph=Object.freeze([h1,h2,t,remote]),ids=(e:TokenEdge)=>String(e.canonicalEdgeId);
function harness(fault?:(programs:string[],number:number)=>number|undefined,codes?:ReadonlyMap<string,string>){const calls:string[]=[],ss:string[][]=[],lanes:string[]=[];let omit=false;
 const sim=Object.assign(async(q:StartupNodeInvocation)=>{const programs=q.legs.map(z=>z.program);ss.push(programs);lanes.push(q.lane??'default');let amt=q.amount;
   const hop=q.source.number>100?fault?.(programs,q.source.number):undefined;
   if(hop!==undefined)return {kind:'revert' as const,failure:{hop,reason:'0x'},receipts:[],returnData:'0x',gasUsed:1n,targetBlock:q.source.number+1,
     scriptHash:`0x${'4'.repeat(64)}`,inputFundingMode:'native-prefix' as const,simulationMs:1,nodeQueueMs:0};
   const receipts=[{hop:-1,amountIn:amt,amountSpent:amt,amountOut:amt}];
   q.legs.forEach((leg,i)=>{const n=amt*(leg.program==='0x01'?(q.source.number===100?3n:5n):2n);receipts.push({hop:i,amountIn:amt,amountSpent:amt,amountOut:n});amt=n;});
   return {kind:'success' as const,receipts,returnData:'0x',gasUsed:1n,targetBlock:q.source.number+1,scriptHash:`0x${'4'.repeat(64)}`,inputFundingMode:'native-prefix' as const,simulationMs:1,nodeQueueMs:0};
 },{stats:()=>({requests:ss.length,retries:0,simulations:ss.length,headers:1,maxCuIn1000Ms:1})}) as StartupNodeSimulation;
 const pre=createBlockScanStartupExecutionPreflight({executor:`0x${'1'.repeat(40)}`,transactionOrigin:`0x${'2'.repeat(40)}`,simRejects:new BlockScanSimRejectCache(),concurrency:1,simulateStandalone:sim});
 const sessionFor=()=>({executionVariantIds:(e:TokenEdge)=>['v'+ids(e)],confirmExecutionVariant(){},buildRuntimeAmountLeg:({edge:e}:{edge:TokenEdge})=>({program:codes?.get(ids(e))??(e===h1?'0x01':e===h2?'0x02':'0x03')})}) as unknown as StrictProductionRuntimeSession;
 const opt=(n:number,prev?:EffectiveMidSnapshot,choose?:string[],disabled:string[]=[],cascade=false,edges:readonly TokenEdge[]=graph,
   requireFreshEdgeIds?:ReadonlySet<string>,touchedStateKeys:ReadonlySet<string>=new Set(edges.map(ids)),perBlock?:ReadonlySet<string>,generationOverride?:number)=>{
 const at={number:n,hash:`0x${n.toString(16).padStart(64,'0')}`,generation:generationOverride??(n-99)},pricing:EffectivePricingInput={sourceBlock:n,sourceBlockHash:at.hash,generation:at.generation,
  graph:{edges},mids:new Map(),coverage:{resolvedEdgeKeys:[]},pricingStateKeyByEdgeKey:new Map(edges.map(e=>[ids(e),ids(e)]))};
 return buildEffectiveMids({pricing,previous:prev,touchedStateKeys:prev?touchedStateKeys:undefined,cascadeAmountChanges:cascade,requireFreshEdgeIds,...(perBlock?{perBlockRefreshStateKeys:perBlock}:{}),
 ...(choose?{poolPriceRefreshPlan:{shouldRefresh:(e,variant)=>{if(n===101&&e!==remote)assert.equal(variant,'v'+ids(e));return choose.includes(ids(e));}}}:{}),
 weth:w,fixedWethInput:100n,maxInputPathHops:4,gasCostWei:null,enumerationSpreadBps:0,concurrency:1,control:{},disabledEdgeIds:new Set(disabled),
 quote:async q=>{calls.push(ids(q.edge));const r=await pre.quoteEffective({...q,edges,prepareQuote:async()=>{},sessionFor});assert(r);return omit?{...r,inputReference:undefined}:r;}});};
 return {calls,ss,lanes,build:opt,omit:()=>{omit=true;}};}
test('one pool decision: broad touched keys cannot dispatch clean legs, paid hints retain their original identity over multiple blocks',async()=>{
 const h=harness(),a=await h.build(100);h.calls.length=0;const b=await h.build(101,a,[]),c=await h.build(102,b,[]);
 assert.deepEqual(h.calls,[]);for(const e of [h1,h2,t]){const hint=effectiveHistoricalRankingHint(c,e)!;assert.equal(hint,effectiveHistoricalRankingHint(b,e));assert.equal(hint.quotedAt.number,100);
 assert.equal(hint.receiptHash,a.rows.get(ids(e))!.executionVerification!.receiptHash);assert.equal(c.rows.get(ids(e))!.amountOut,null);assert(!effectiveRowExecutionVerified(c,a.rows.get(ids(e))!,e));}
 assert.equal(effectiveHistoricalRankingHint(c,remote),undefined);assert(!effectiveAmountReferences(c)?.has('x'));
 const d=await h.build(103,c,['market','orphan']);assert.deepEqual(h.calls,['market']);assert.equal(d.rows.get('orphan')!.status,'missing-valuation');
 const r=d.rows.get('market')!,ref=effectiveRowAmountReference(r)!;assert.equal(r.amountIn,500n);assert.equal(r.amountOut,1000n);assert.equal(ref.path[0]!.quotedAt!.number,103);assert(effectiveRowExecutionVerified(d,r,t));
 assert.deepEqual(h.ss.at(-1),['0x01','0x03']);assert.equal(d.rows.get('fund-A')!.status,'missing-valuation');
});
test('disabled original prefix uses another genuinely paid route; missing refreshed prefix receipts cannot mint price',async()=>{
 const h=harness(),a=await h.build(100);h.calls.length=0;const b=await h.build(101,a,['market'],['fund-A']);assert.deepEqual(h.calls,['market']);assert.deepEqual(h.ss.at(-1),['0x02','0x03']);
 assert.equal(b.rows.get('market')!.amountIn,200n);assert.equal(b.rows.get('fund-A')!.status,'disabled-for-run');
 h.omit();const c=await h.build(102,b,['market'],['fund-A']);assert.equal(c.rows.get('market')!.status,'quote-failed');assert(!effectiveRowExecutionVerified(c,c.rows.get('market')!,t));
});
test('cold, raw restore, foreign graph and cascade retain generic behavior; newly enabled funding can be found by normal forward pass',async()=>{
 const h=harness(),a=await h.build(100,undefined,[],['fund-A','fund-B']);assert.equal(a.rows.get('market')!.status,'missing-valuation');h.calls.length=0;
 const b=await h.build(102,a,['fund-A','market']);assert.deepEqual(h.calls,['fund-A','market']);assert(effectiveRowExecutionVerified(b,b.rows.get('market')!,t));
 const f=await h.build(104),clone=structuredClone(f);restoreEffectiveMidReplayState(clone,structuredClone(exportEffectiveMidReplayState(f)!),graph,w);
 for(const [prev,cascade,edges]of [[clone,false,graph],[f,true,graph],[f,false,Object.freeze(graph.map(e=>Object.freeze({...e})))]] as const){h.calls.length=0;
 const n=await h.build(105,prev,[],[],cascade,edges);assert(h.calls.includes('market'));assert(!effectiveHistoricalRankingHint(n,edges[2]!));}
});

const owns=(e:TokenEdge,v:string)=>v==='v'+ids(e);
test('first resumed sample replay: only the chosen untouched leg and its embedded prefix, then normal reuse',async()=>{
 for(const plan of [true,false]){
  const h=harness(),prior=await h.build(100),disk=structuredClone(prior);
  restoreEffectiveMidReplayState(disk,structuredClone(exportEffectiveMidReplayState(prior)),graph,w);
  if(plan)assert.equal(bindVerifiedSqlNativePoolRestore(disk,graph,disk.source,owns),3);
  h.calls.length=0;h.ss.length=0;
  const now=await h.build(101,disk,plan?[]:undefined,[],false,graph,new Set([ids(t)]),new Set());
  assert.deepEqual(h.calls,[ids(t)]);assert.deepEqual(h.ss,[['0x01','0x03']]);
  assert.equal(now.rows.get(ids(t))!.amountIn,500n);
  assert.equal(now.rows.get(ids(t))!.status,'quoted');
  assert(effectiveRowExecutionVerified(now,now.rows.get(ids(t))!,t));
  h.calls.length=0;await h.build(102,now,plan?[]:undefined,[],false,graph,undefined,new Set());
  assert.deepEqual(h.calls,[]);
 }
});
test('verified A-prefix failure tries an existing B-prefix for the same touched target, never A/B as standalone quotes',async()=>{
 const h=harness(programs=>programs[0]==='0x01'?0:undefined),p=await h.build(100);h.calls.length=0;h.ss.length=0;
 const n=await h.build(101,p,['market']);assert.deepEqual(h.calls,['market','market']);assert.deepEqual(h.ss,[['0x01','0x03'],['0x02','0x03']]);
 const r=n.rows.get('market')!;assert.equal(r.amountIn,200n);assert.equal(effectiveRowAmountReference(r)!.path[0]!.edgeId,ids(h2));
 assert(effectiveRowExecutionVerified(n,r,t));assert(effectiveHistoricalRankingHint(n,h1));assert(effectiveHistoricalRankingHint(n,h2));
});
test('target revert never tries B; exhausted proven prefix failures have no target budget/revert exclusion',async()=>{
 const target=harness(p=>p.length-1),a=await target.build(100);target.ss.length=0;const b=await target.build(101,a,['market']);
 assert.deepEqual(target.ss,[['0x01','0x03']]);assert.equal(b.rows.get('market')!.status,'quote-failed');assert.equal(b.rows.get('market')!.failureEvidence,'evm-revert-observed');
 const none=harness(()=>0),c=await none.build(100);none.ss.length=0;const d=await none.build(101,c,['market']);
 assert.deepEqual(none.ss,[['0x01','0x03'],['0x02','0x03']]);const r=d.rows.get('market')!;
 assert.equal(r.status,'missing-valuation');assert.equal(r.amountIn,null);assert.equal(r.failureEvidence,undefined);assert.equal(effectiveRowAmountReference(r),undefined);
});
test('a generic error with copied prefix labels is not a source-owned failure and cannot authorize trying B',async()=>{
 const h=harness(()=>{throw Object.assign(new Error('fixture unavailable'),{code:'STARTUP_EXECUTION_REVERT',failureStage:'prefix',failedHop:0,targetAttempted:false,failedEdgeId:ids(h1)});});
 const p=await h.build(100);h.ss.length=0;const n=await h.build(101,p,['market']);assert.deepEqual(h.ss,[['0x01','0x03']]);assert.equal(n.rows.get('market')!.status,'quote-failed');
});
test('skip sibling paid plans sharing exactly the failed first hop; do not search or re-quote unrelated pools',async()=>{
 const c=edge('C',w,'y'),p1=edge('P1','x','z'),p2=edge('P2','x','z'),q=edge('Q','y','z'),target=edge('T','z','end');
 const es=Object.freeze([h1,c,p1,p2,q,target]),codes=new Map([[ids(c),'0x02'],['P1','0x11'],['P2','0x12'],['Q','0x13'],['T','0x14']]);
 const h=harness(p=>p[0]==='0x01'?0:undefined,codes),a=await h.build(100,undefined,undefined,[],false,es);h.ss.length=0;
 const n=await h.build(101,a,['T'],[],false,es);assert.equal(h.ss.length,2);assert.equal(h.ss[0]![0],'0x01');assert.deepEqual(h.ss[1],['0x02','0x13','0x14']);
 assert(effectiveRowExecutionVerified(n,n.rows.get('T')!,target));
});
test('a failure at E reached through A is not evidence against E reached through B with different actual funds',async()=>{
 const e=edge('E','x','z'),target=edge('T','z','end'),es=Object.freeze([h1,h2,e,target]),codes=new Map([['E','0x11'],['T','0x14']]);
 const h=harness((p,n)=>p[0]==='0x01'?(n===101?0:1):undefined,codes);
 const a=await h.build(100,undefined,undefined,[],false,es),b=await h.build(101,a,['E'],[],false,es);
 assert.deepEqual(effectiveRowAmountReference(b.rows.get('E')!)?.path.map(s=>s.edgeId),[ids(h2)]);h.ss.length=0;
 const n=await h.build(102,b,['T'],[],false,es);assert.deepEqual(h.ss,[['0x01','0x11','0x14'],['0x02','0x11','0x14']]);
 assert.equal(n.rows.get('T')!.amountIn,400n);assert(effectiveRowExecutionVerified(n,n.rows.get('T')!,target));
});
test('only explicit post-anchor SQL native read supplies first pool plan; old private path is simulated again with actual changed input',async()=>{
 const h=harness(),live=await h.build(100),state=structuredClone(exportEffectiveMidReplayState(live)),disk=structuredClone(live);
 assert.throws(()=>bindVerifiedSqlNativePoolRestore(disk,graph,live.source,owns));
 restoreEffectiveMidReplayState(disk,state,graph,w);
 assert.throws(()=>bindVerifiedSqlNativePoolRestore(disk,graph,{...disk.source,hash:'0x'+'f'.repeat(64)},owns));
 assert.throws(()=>bindVerifiedSqlNativePoolRestore(disk,Object.freeze([...graph]),disk.source,owns));
 assert.equal(bindVerifiedSqlNativePoolRestore(disk,graph,disk.source,owns),3);
 assert.throws(()=>bindVerifiedSqlNativePoolRestore(disk,graph,disk.source,owns));
 assert.equal(effectiveHistoricalRankingHint(disk,h1),undefined,'do not manufacture prior ranking entries at restore');
 const prior=withEffectiveRowColumns(disk,new Map([['fund-A',{} as never]]));assert.notEqual(prior,disk);
 h.calls.length=0;const now=await h.build(101,prior,['market']);assert.deepEqual(h.calls,['market']);
 const r=now.rows.get('market')!;assert.equal(prior.rows.get('market')!.amountIn,300n);assert.equal(r.amountIn,500n);assert.equal(r.amountOut,1000n);
 assert.equal(effectiveRowAmountReference(r)?.path[0]?.quotedAt?.number,101);
 assert.equal(effectiveRowExecutionVerified(now,r,t),true);assert.equal(effectiveRowExecutionVerified(now,prior.rows.get('fund-A')!,h1),false);
 const hA=effectiveHistoricalRankingHint(now,h1)!;assert.equal(hA.receiptHash,disk.rows.get('fund-A')!.executionVerification!.receiptHash);
 assert.equal(hA.quotedAt.number,100);assert.equal(effectiveHistoricalRankingHint(now,remote),undefined);
});
test('unowned variant in target OR prefix is not promoted; generic restore, reorg-ish graph replacement, and unanchored replay do not acquire native privilege',async()=>{
 const h=harness(),p=await h.build(100),archive=structuredClone(exportEffectiveMidReplayState(p)),s=structuredClone(p);
 restoreEffectiveMidReplayState(s,archive,graph,w);
 assert.equal(bindVerifiedSqlNativePoolRestore(s,graph,s.source,(e,v)=>e!==h1&&owns(e,v)),1);
 h.calls.length=0;const n=await h.build(102,s,[]);assert.deepEqual(h.calls,[]);
 assert(effectiveHistoricalRankingHint(n,h2));assert(!effectiveHistoricalRankingHint(n,h1));assert(!effectiveHistoricalRankingHint(n,t));assert(!effectiveHistoricalRankingHint(n,remote));
 restoreEffectiveMidReplayState(s,archive,graph,w);h.calls.length=0;const raw=await h.build(103,s,[]);assert(h.calls.includes('market'));assert(!effectiveHistoricalRankingHint(raw,h2));
 const unanchored=structuredClone(p),{source:_source,...legacy}=archive;
 restoreEffectiveMidReplayState(unanchored,legacy,graph,w);assert.throws(()=>bindVerifiedSqlNativePoolRestore(unanchored,graph,p.source,owns));
});
test('multi-block pool-plan demotions retain verified poolOrigins across export/restore while dropping dirtyUnfunded origins',async()=>{
 const h=harness(),b100=await h.build(100),b101=await h.build(101,b100,[]),b102=await h.build(102,b101,['market','orphan']);
 assert.equal(b102.rows.get('fund-A')!.status,'missing-valuation');assert.equal(b102.rows.get('fund-B')!.status,'missing-valuation');assert.equal(b102.rows.get('market')!.status,'quoted');
 const state=structuredClone(exportEffectiveMidReplayState(b102)),disk=structuredClone(b102);
 assert.equal(state.poolOrigins?.length,2);
 restoreEffectiveMidReplayState(disk,state,graph,w);
 assert.equal(bindVerifiedSqlNativePoolRestore(disk,graph,disk.source,owns),3);
 h.calls.length=0;const b103=await h.build(103,disk,[]);assert.deepEqual(h.calls,[]);
 assert.equal(effectiveHistoricalRankingHint(b103,h1)?.quotedAt.number,100);
 assert.equal(effectiveHistoricalRankingHint(b103,h2)?.quotedAt.number,100);
 assert.equal(effectiveHistoricalRankingHint(b103,t)?.quotedAt.number,102);
 h.calls.length=0;const b104=await h.build(104,b103,['market']);assert.deepEqual(h.calls,['market']);
 assert.equal(b104.rows.get('market')!.amountIn,500n);
});
test('startup takes a larger multi-hop input and live refresh keeps that fixed route across quiet blocks, restore, and fallback',async()=>{
 const d1=edge('D1',w,'x'),p1=edge('P1',w,'m1'),p2=edge('P2','m1','m2'),p3=edge('P3','m2','x'),target=edge('T','x','y');
 const es=Object.freeze([d1,p1,p2,p3,target]),codes=new Map([['D1','0x13'],['P1','0x11'],['P2','0x12'],['P3','0x15'],['T','0x14']]);
 const ownsEs=(e:TokenEdge,v:string)=>es.includes(e)&&v==='v'+ids(e);
 const h=harness((progs,num)=>num===105&&progs[0]==='0x11'?0:undefined,codes),a=await h.build(100,undefined,undefined,[],false,es);
 const cold=a.rows.get('T')!;assert.equal(cold.amountIn,800n,'w->m1->m2->x delivers 800 x versus 200 via shortest D1');
 assert.deepEqual(effectiveRowAmountReference(cold)?.path.map(s=>s.edgeId),['P1','P2','P3']);
 assert.deepEqual(effectiveAmountReferences(a)!.get('x')!.path.map(s=>s.edgeId),['P1','P2','P3']);
 assert.deepEqual(h.ss.filter(p=>p.at(-1)==='0x14'),[['0x13','0x14'],['0x11','0x12','0x15','0x14']],'shortest first, then one 3-hop re-quote');
 // Block 101: quiet block where T is clean (rows.get('T') demotes to missing-valuation).
 h.ss.length=0;const b101=await h.build(101,a,[],[],false,es);
 assert.deepEqual(h.ss,[]);assert.equal(b101.rows.get('T')!.status,'missing-valuation');
 // Block 102: T is touched after a quiet block — must still keep fixed 3-hop route P1->P2->P3!
 const b102=await h.build(102,b101,['T'],[],false,es);
 assert.deepEqual(h.ss,[['0x11','0x12','0x15','0x14']],'live refresh after quiet block keeps fixed 3-hop route');
 assert.deepEqual(effectiveRowAmountReference(b102.rows.get('T')!)?.path.map(s=>s.edgeId),['P1','P2','P3']);
 // Block 103 -> restore -> Block 104: continuation restore also preserves fixed 3-hop route.
 const b103=await h.build(103,b102,[],[],false,es);
 const state=structuredClone(exportEffectiveMidReplayState(b103)),disk=structuredClone(b103);
 restoreEffectiveMidReplayState(disk,state,es,w);
 assert.equal(bindVerifiedSqlNativePoolRestore(disk,es,disk.source,ownsEs),5);
 h.ss.length=0;const b104=await h.build(104,disk,['T'],[],false,es);
 assert.deepEqual(h.ss,[['0x11','0x12','0x15','0x14']]);
 // Block 105: P1 reverts on-chain -> falls back to the recorded D1 option cleanly.
 h.ss.length=0;const b105=await h.build(105,b104,['T'],[],false,es);
 assert.deepEqual(h.ss,[['0x11','0x12','0x15','0x14'],['0x13','0x14']]);
 assert.equal(b105.rows.get('T')!.amountIn,200n);
});
test('each-block state keys tag only their own quote requests for separate transport batching',async()=>{
 const h=harness(),a=await h.build(100);h.lanes.length=0;h.calls.length=0;
 await h.build(101,a,['market','fund-A'],[],false,graph,undefined,new Set(graph.map(ids)),new Set(['market']));
 assert.deepEqual(h.calls.length,h.lanes.length);
 assert.deepEqual(h.calls.map((c,i)=>[c,h.lanes[i]]).sort(),[['fund-A','default'],['market','each-block']]);
});
test('same-block rebuild after native continuation restore preserves restoredPoolOrigins into the next pool-plan block',async()=>{
 // Case 1: fresh restored baseline (all rows quoted) -> same-block reconcile refresh of one edge -> next block pool-plan
 const h=harness(),b100=await h.build(100);
 const disk100=structuredClone(b100);
 restoreEffectiveMidReplayState(disk100,structuredClone(exportEffectiveMidReplayState(b100)),graph,w);
 assert.equal(bindVerifiedSqlNativePoolRestore(disk100,graph,disk100.source,owns),3);
 h.calls.length=0;
 const sameBlockReconcile=await h.build(100,disk100,undefined,[],false,graph,new Set([ids(t)]),new Set(),undefined,2);
 assert.deepEqual(h.calls,[ids(t)]);
 assert.equal(sameBlockReconcile.rows.get(ids(h1))!.status,'quoted');
 assert.equal(sameBlockReconcile.rows.get(ids(h2))!.status,'quoted');
 assert.equal(sameBlockReconcile.rows.get(ids(t))!.status,'quoted');
 h.calls.length=0;
 const b101=await h.build(101,sameBlockReconcile,[],[],false,graph,undefined,new Set(),undefined,3);
 assert.deepEqual(h.calls,[]);
 assert.equal(effectiveHistoricalRankingHint(b101,h1)?.quotedAt.number,100);
 assert.equal(effectiveHistoricalRankingHint(b101,h2)?.quotedAt.number,100);
 assert.equal(effectiveHistoricalRankingHint(b101,t)?.quotedAt.number,100);
 // Second forward block uses fast O(dirty) pool carry and still retains all 3 hints.
 const b102Fast=await h.build(102,b101,[],[],false,graph,undefined,new Set(),undefined,4);
 assert.deepEqual(h.calls,[]);
 assert.equal(effectiveHistoricalRankingHint(b102Fast,h1)?.quotedAt.number,100);
 assert.equal(effectiveHistoricalRankingHint(b102Fast,h2)?.quotedAt.number,100);
 assert.equal(effectiveHistoricalRankingHint(b102Fast,t)?.quotedAt.number,100);
 // Case 2: already-demoted restored baseline (poolOrigins carry) -> same-block rebuild carries untouched quoted 'market'
 // without re-quoting it, and next pool-plan block retains hints for all 3 directions.
 const demoted=await h.build(102,b101,['market'],[],false,graph,undefined,new Set([ids(t)]),undefined,4);
 const disk102=structuredClone(demoted);
 restoreEffectiveMidReplayState(disk102,structuredClone(exportEffectiveMidReplayState(demoted)),graph,w);
 assert.equal(bindVerifiedSqlNativePoolRestore(disk102,graph,disk102.source,owns),3);
 h.calls.length=0;
 const sameBlockDemoted=await h.build(102,disk102,undefined,[],false,graph,undefined,new Set(),undefined,5);
 assert.equal(h.calls.includes(ids(t)),false);
 h.calls.length=0;
 const b103=await h.build(103,sameBlockDemoted,[],[],false,graph,undefined,new Set(),undefined,6);
 assert.deepEqual(h.calls,[]);
 assert.equal(effectiveHistoricalRankingHint(b103,h1)?.quotedAt.number,102);
 assert.equal(effectiveHistoricalRankingHint(b103,h2)?.quotedAt.number,102);
 assert.equal(effectiveHistoricalRankingHint(b103,t)?.quotedAt.number,102);
});
const poolEdge=(id:string,pool:string,selector:string,tokenIn:string,tokenOut:string):TokenEdge=>Object.freeze({
 canonicalEdgeId:id as TokenEdge['canonicalEdgeId'],instanceKey:id,tokenIn,tokenOut,target:pool,stateResourceKey:pool,
 adapterId:`execution:${selector}:abi-fixture:call`,slotKind:'swap',edgeKind:'swap',leavesStandingPosition:false,executionVerification:'startup-simulation'});
test('different-selector same-pool fallback quotes LP burn when no disjoint producer exists, and survives quiet carry, dirty poolPlan refresh, and restore',async()=>{
 const pool='0x000000000000000000000000000000000000d51a';
 const addLiq=poolEdge('lp-add',pool,'0x4515cef3',w,'lp');
 const remLiq=poolEdge('lp-remove',pool,'0xf1dc3cc9','lp',w);
 const es=Object.freeze([addLiq,remLiq]);
 const codes=new Map([['lp-add','0x01'],['lp-remove','0x03']]);
 const ownsEs=(e:TokenEdge,v:string)=>es.includes(e)&&v==='v'+ids(e);
 const h=harness(undefined,codes);
 // Cold build (block 100): no disjoint producer for `lp`, so terminal fallback uses 0x4515cef3 -> 0xf1dc3cc9.
 const b100=await h.build(100,undefined,undefined,[],false,es);
 assert.equal(b100.rows.get('lp-add')!.status,'quoted');
 const r100=b100.rows.get('lp-remove')!;
 assert.equal(r100.status,'quoted');
 assert.equal(r100.amountIn,300n);
 assert.deepEqual(effectiveRowAmountReference(r100)?.path.map(s=>s.edgeId),['lp-add']);
 assert(effectiveRowExecutionVerified(b100,r100,remLiq));
 // Same-block targeted refresh (non-poolPlan): clean lp-remove carries without re-quoting; forced lp-remove quotes via fallback.
 h.calls.length=0;
 const sameClean=await h.build(100,b100,undefined,[],false,es,undefined,new Set(),undefined,2);
 assert.deepEqual(h.calls,[]);
 assert.equal(sameClean.rows.get('lp-remove')!.status,'quoted');
 h.calls.length=0;
 const sameForced=await h.build(100,b100,undefined,[],false,es,new Set(['lp-remove']),new Set(),undefined,3);
 assert.deepEqual(h.calls,['lp-remove']);
 assert.equal(sameForced.rows.get('lp-remove')!.status,'quoted');
 // Quiet poolPlan block (block 101): zero RPC, historical-ranking-only hint retained.
 h.calls.length=0;
 const b101=await h.build(101,b100,[],[],false,es);
 assert.deepEqual(h.calls,[]);
 assert.equal(effectiveHistoricalRankingHint(b101,remLiq)?.quotedAt.number,100);
 // Dirty poolPlan block (block 102): lp-remove refreshes in wave 0 using pinned own different-selector prefix!
 h.calls.length=0;h.ss.length=0;
 const b102=await h.build(102,b101,['lp-remove'],[],false,es);
 assert.deepEqual(h.calls,['lp-remove']);
 assert.deepEqual(h.ss,[['0x01','0x03']]);
 const r102=b102.rows.get('lp-remove')!;
 assert.equal(r102.status,'quoted');
 assert.equal(r102.amountIn,500n);
 assert(effectiveRowExecutionVerified(b102,r102,remLiq));
 // Continuation export/restore -> next dirty poolPlan block (block 103) also keeps pinned fallback route.
 const disk=structuredClone(b102);
 restoreEffectiveMidReplayState(disk,structuredClone(exportEffectiveMidReplayState(b102)),es,w);
 assert.equal(bindVerifiedSqlNativePoolRestore(disk,es,disk.source,ownsEs),2);
 h.calls.length=0;h.ss.length=0;
 const b103=await h.build(103,disk,['lp-remove'],[],false,es);
 assert.deepEqual(h.calls,['lp-remove']);
 assert.deepEqual(h.ss,[['0x01','0x03']]);
 assert.equal(b103.rows.get('lp-remove')!.status,'quoted');
 assert(effectiveRowExecutionVerified(b103,b103.rows.get('lp-remove')!,remLiq));
});
test('same-pool same-selector symmetric swap stays strictly blocked even with no disjoint producer',async()=>{
 const pool='0x000000000000000000000000000000000000128a';
 const buy=poolEdge('sym-buy',pool,'0x128acb08',w,'tok');
 const sell=poolEdge('sym-sell',pool,'0x128acb08','tok',w);
 const es=Object.freeze([buy,sell]);
 const codes=new Map([['sym-buy','0x01'],['sym-sell','0x03']]);
 const h=harness(undefined,codes);
 const b100=await h.build(100,undefined,undefined,[],false,es);
 assert.equal(b100.rows.get('sym-buy')!.status,'quoted');
 assert.equal(b100.rows.get('sym-sell')!.status,'missing-valuation');
 // Dirty poolPlan block still refuses same-pool same-selector funding.
 h.calls.length=0;
 const b102=await h.build(102,b100,['sym-sell'],[],false,es);
 assert.deepEqual(h.calls,[]);
 assert.equal(b102.rows.get('sym-sell')!.status,'missing-valuation');
});
test('disjoint producer at deeper hop still takes strict priority over same-pool different-selector producer',async()=>{
 const poolA='0x000000000000000000000000000000000000a001';
 const poolB='0x000000000000000000000000000000000000b002';
 const poolC='0x000000000000000000000000000000000000c003';
 const selfAdd=poolEdge('self-add',poolA,'0x4515cef3',w,'lp');
 const selfRem=poolEdge('self-rem',poolA,'0xf1dc3cc9','lp',w);
 const disj1=poolEdge('disj-1',poolB,'0x128acb08',w,'mid');
 const disj2=poolEdge('disj-2',poolC,'0x128acb08','mid','lp');
 const es=Object.freeze([selfAdd,selfRem,disj1,disj2]);
 const codes=new Map([['self-add','0x01'],['self-rem','0x03'],['disj-1','0x02'],['disj-2','0x02']]);
 const h=harness(undefined,codes);
 // selfAdd gives 300 (hop 1), disj1->disj2 gives 400 (hop 2, disjoint): disjoint MUST win!
 const b100=await h.build(100,undefined,undefined,[],false,es);
 const r100=b100.rows.get('self-rem')!;
 assert.equal(r100.status,'quoted');
 assert.deepEqual(effectiveRowAmountReference(r100)?.path.map(s=>s.edgeId),['disj-1','disj-2']);
 h.ss.length=0;
 const b101=await h.build(101,b100,['self-rem'],[],false,es);
 assert.deepEqual(h.ss,[['0x02','0x02','0x03']]);
 assert.deepEqual(effectiveRowAmountReference(b101.rows.get('self-rem')!)?.path.map(s=>s.edgeId),['disj-1','disj-2']);
});
test('different-selector fallback skips higher-output same-selector sibling on same pool and picks valid different-selector sibling',async()=>{
 const pool='0x000000000000000000000000000000000000beef';
 const sameSelProd=poolEdge('same-sel-prod',pool,'0x128acb08',w,'tok');
 const diffSelProd=poolEdge('diff-sel-prod',pool,'0x4515cef3',w,'tok');
 const target=poolEdge('target-swap',pool,'0x128acb08','tok','usdc');
 const es=Object.freeze([sameSelProd,diffSelProd,target]);
 // same-sel-prod uses '0x01' (300 output), diff-sel-prod uses '0x02' (200 output).
 const codes=new Map([['same-sel-prod','0x01'],['diff-sel-prod','0x02'],['target-swap','0x03']]);
 const h=harness(undefined,codes);
 const b100=await h.build(100,undefined,undefined,[],false,es);
 const r100=b100.rows.get('target-swap')!;
 assert.equal(r100.status,'quoted');
 assert.equal(r100.amountIn,200n);
 assert.deepEqual(effectiveRowAmountReference(r100)?.path.map(s=>s.edgeId),['diff-sel-prod']);
});
test('PoolLegRefreshIndex O(1) acceptsActivity and zero-copy combined parity across all activity rules',()=>{
 const p1='0x0000000000000000000000000000000000001001';
 const p2='0x0000000000000000000000000000000000001002';
 const p3='0x0000000000000000000000000000000000001003';
 const mgr='0x0000000000000000000000000000000000001004';
 const tokA='0x000000000000000000000000000000000000a001';
 const tokB='0x000000000000000000000000000000000000b002';
 const pid='0x'+'11'.repeat(32);
 const idx=new PoolLegRefreshIndex([
   {poolAddress:p1,legId:'leg-1',stateKey:'sk-1',activity:{on:['log-emitter','asset-transfer-endpoint'],assets:[tokA]}},
   {poolAddress:p1,legId:'leg-1b',stateKey:'sk-1b',activity:{on:['call-target'],assets:[]}},
   {poolAddress:p2,legId:'leg-2',stateKey:'sk-2'}, // undeclared -> accepts everything
   {poolAddress:p3,legId:'leg-3',stateKey:'sk-3',activity:{on:['asset-scoped-pool'],assets:[tokA]}},
   {poolAddress:mgr,poolId:pid,legId:'leg-m1',stateKey:'sk-m1',activity:{on:['pool-id-event'],assets:[]}},
 ]);
 assert.equal(idx.acceptsActivity(p1,'log-emitter'),true);
 assert.equal(idx.acceptsActivity(p1,'call-target'),true);
 assert.equal(idx.acceptsActivity(p1,'pool-id-event'),false);
 assert.equal(idx.acceptsActivity(p1,'asset-transfer-endpoint',tokA),true);
 assert.equal(idx.acceptsActivity(p1,'asset-transfer-endpoint',tokB),false);
 assert.equal(idx.acceptsActivity(p1,'asset-transfer-endpoint'),false);
 assert.equal(idx.acceptsActivity(p2,'log-emitter'),true);
 assert.equal(idx.acceptsActivity(p2,'asset-transfer-endpoint',tokB),true);
 assert.equal(idx.acceptsActivity(p3,'log-emitter'),false);
 assert.equal(idx.acceptsActivity(mgr,'pool-id-event'),true);
 assert.equal(idx.acceptsActivity(mgr,'log-emitter'),false);
 const res=observePoolLegRefresh(idx,{kind:'log',address:p1,topics:[],data:'0x'});
 assert.equal(Object.isFrozen(res.legIds),true);
 assert.deepEqual([...res.legIds].sort(),['leg-1','leg-1b']);
});
test('cross-identity resume from demoted delta checkpoint with requireFreshEdgeIds keeps poolPlan active and countEffectiveUsableQuotes counts all usable edges',async()=>{
 const h=harness(),b100=await h.build(100),b101=await h.build(101,b100,[]),b102=await h.build(102,b101,['market']);
 assert.equal(b102.rows.get('fund-A')!.status,'missing-valuation');
 assert.equal(b102.rows.get('fund-B')!.status,'missing-valuation');
 assert.equal(b102.rows.get('market')!.status,'quoted');
 const priorLineage=structuredClone(exportEffectiveMidReplayState(b102));
 const priorSnapshot=structuredClone(b102);
 const reconciled=reconcileEffectiveMidSnapshotToReady({
  priorSnapshot,
  priorLineage,
  priorEdges:graph,
  nextEdges:graph,
  weth:w,
  ownsPaidVariant:owns,
  retainUnquotedUnchangedEdge:()=>true,
 });
 assert.equal(bindVerifiedSqlNativePoolRestore(reconciled.snapshot,graph,reconciled.snapshot.source,owns),3);
 assert.equal(countEffectiveUsableQuotes(reconciled.snapshot,graph),3);
 h.calls.length=0;
 // Force refresh on external-binding edge ('fund-B') via requireFreshEdgeIds while keeping poolPlan active ([] on-chain touched):
 // untouched 'fund-A' (in restoredPoolOrigins) and 'market' must NOT be re-quoted!
 const b103=await h.build(103,reconciled.snapshot,[],[],false,graph,new Set(['fund-B']),new Set());
 assert.deepEqual(h.calls,['fund-B']);
 assert.equal(b103.rows.get('fund-B')!.status,'quoted');
 assert.equal(b103.rows.get('fund-A')!.status,'missing-valuation');
 assert.equal(b103.rows.get('market')!.status,'missing-valuation');
 assert.equal(effectiveHistoricalRankingHint(b103,h1)?.quotedAt.number,100);
 assert.equal(effectiveHistoricalRankingHint(b103,t)?.quotedAt.number,102);
 assert.equal(countEffectiveUsableQuotes(b103,graph),3);
});
