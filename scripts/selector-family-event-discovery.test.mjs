import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {discoverFamilyEventEdges} from './selector-family-event-discovery.mjs';
import {composeFamilyObservations} from './selector-family-discovery-compose.mjs';
import {discover as creditDiscover} from '../listener/src/searcher/venues/selector-native/selector-032d2276-family/discover.mjs';
const {Interface,id}=createRequire(new URL('../listener/package.json',import.meta.url))('ethers');
const SEL='0x95991276',CREDIT='0x032d2276',OPERATE='0xad967e15';
const rules=Object.fromEntries([SEL,CREDIT].map(s=>[s,JSON.parse(readFileSync(
  new URL('../listener/src/searcher/venues/selector-native/selector-'+s.slice(2)+'-family/edge-discovery.json',import.meta.url),'utf8'))]));
const A=n=>'0x'+n.toString(16).padStart(40,'0');
const zero=A(0),payer=A(1),router=A(2),venue=A(3),tokenIn=A(4),tokenOut=A(5),pocket=A(6),usr=A(7),proxy=A(8),impl=A(9);
const abi=new Interface([
 'function sellGem(address,uint256) returns (uint256)',
 'function transferFrom(address,address,uint256) returns(bool)','function transfer(address,uint256) returns(bool)',
 'function approve(address,uint256) returns(bool)','event Approval(address indexed owner,address indexed spender,uint256 amount)',
 'function operate(address,int256,int256,address,address,bytes)',
 'function operate(uint256,int256,int256,address)',
 'event SellGem(address indexed usr,uint256 gemAmt,uint256 fee)',
 'event Transfer(address indexed from,address indexed to,uint256 amt)',
 'event LogOperate(address indexed user,address indexed token,int256 supplyAmount,int256 borrowAmount,address withdrawTo,address borrowTo,uint256 totalAmounts,uint256 exchangePricesAndConfig)',
]);
function f(path,sender,target,input,kind='call'){return {path,ok:true,kind,sender,target,input,value:'0',output:null};}
function log(idx,emitter,name,args){return {idx,emitter,...abi.encodeEventLog(abi.getEvent(name),args)};}
const fn=(name,args)=>abi.encodeFunctionData(name,args);
function psm(){
 const sell=fn('sellGem',[usr,117n]),input=fn('transferFrom',[router,pocket,117n]),output=fn('transfer',[usr,403n]);
 return {frames:[f('',payer,router,'0x987e7d8e'+sell.slice(2)),f('0',router,venue,sell),
     f('0,0',venue,tokenIn,input),f('0,0,0',tokenIn,impl,input,'delegatecall'),f('0,1',venue,tokenOut,output)],
   logs:[log(41,tokenIn,'Transfer',[router,pocket,117n]),log(42,tokenOut,'Transfer',[venue,usr,403n]),
     log(43,venue,'SellGem',[usr,117n,0n])]};
}
function credit(two=false){
 const frames=[f('',payer,router,'0x987e7d8e')],logs=[];
 for(let order=0;order<(two?2:1);order++){
   const path=String(order), start=100+order*10;
   frames.push(f(path,router,venue,fn('operate(uint256,int256,int256,address)',[0,357n,33n,usr])));
   for(let i=0;i<2;i++){
     const asset=i?tokenOut:tokenIn,s=i?0n:357n,b=i?33n:0n,to=i?usr:zero;
     const call=fn('operate(address,int256,int256,address,address,bytes)',[asset,s,b,zero,to,'0x']);
     frames.push(f(path+','+i,venue,proxy,call),f(path+','+i+',0',proxy,impl,call,'delegatecall'));
     logs.push(log(start+i*2,proxy,'LogOperate',[venue,asset,s,b,zero,to,0,0]));
   }
 }
 return {frames,logs};
}
const modules={[CREDIT]:creditDiscover};
const run=({frames,logs})=>discoverFamilyEventEdges(frames,logs,rules,modules);
test('registered families: Solidity signatures match the declared selectors and topics',()=>{
 assert.equal(abi.getFunction('sellGem').selector,SEL);
 assert.equal(abi.getFunction('operate(uint256,int256,int256,address)').selector,CREDIT);
 assert.equal(abi.getFunction('operate(address,int256,int256,address,address,bytes)').selector,OPERATE);
 assert.equal(id('SellGem(address,uint256,uint256)'),rules[SEL].source.eventTopic0);
 assert.equal(abi.getEvent('LogOperate').topicHash,rules[CREDIT].source.eventTopic0);
});
test('PSM: direct call plus its own event and both child transfers, not its router or USDC implementation',()=>{
 const [r,...rest]=run(psm());assert.equal(rest.length,0);assert(r);
 assert.deepEqual([r.selector,r.poolAddress,r.poolId,r.callPath,r.tokenIn,r.tokenOut],[SEL,venue,null,'0',tokenIn,tokenOut]);
 assert.equal(r.amountReceivedOutRaw,'403');assert.equal(r.amountPayerInRaw,'117');
 assert.equal(r.receiptIndices,'41,42,43');
});
test('PSM: root calldata substring, missing/wrong-owner/recipient receipt and failed ancestor cannot nominate an edge',()=>{
 let x=psm();x.frames=x.frames.slice(0,1);assert.deepEqual(run(x),[]);
 x=psm();x.frames[0].ok=false;assert.deepEqual(run(x),[]);
 x=psm();x.logs.pop();assert.deepEqual(run(x),[]);
 x=psm();x.logs[2]={...x.logs[2],emitter:router};assert.deepEqual(run(x),[]);
 x=psm();x.logs[1]=log(42,tokenOut,'Transfer',[venue,router,403n]);assert.deepEqual(run(x),[]);
 x=psm();x.logs[0]=log(41,tokenIn,'Transfer',[router,pocket,118n]);assert.deepEqual(run(x),[]);
});
test('PSM: do not use transfer calls from a sibling, or ambiguous identical receipt logs',()=>{
 let x=psm();x.frames.at(-1).path='1';x.frames.at(-1).sender=router;assert.deepEqual(run(x),[]);
 for(const idx of [38,50]){
   x=psm();x.logs.push({...x.logs[0],idx});x.logs.sort((a,b)=>a.idx-b.idx);assert.deepEqual(run(x),[]);
 }
});
test('PSM: the same selector in a proxy delegate is one execution, and an ordinary nested call is not transparent',()=>{
 const x=psm(),sell=x.frames[1].input;
 for(const f of x.frames.slice(2))f.path='0,0'+f.path.slice(1);
 x.frames.splice(2,0,f('0,0',venue,impl,sell,'delegatecall'));
 assert.deepEqual(run(x).map(r=>[r.callPath,r.poolAddress]),[['0',venue]]);
 x.frames[2].kind='call';
 assert.deepEqual(run(x),[]);
});
test('PSM: allowance/transfer evidence resolves an ambiguous token frame only as a complete, successful sequence',()=>{
 const x=psm(),pre='0';
 for(const f of x.frames)if(f.path)f.path='2'+f.path.slice(1);
 x.frames.splice(1,0,f(pre,router,tokenIn,fn('approve',[venue,1234])),
   f('1',router,tokenIn,fn('transferFrom',[payer,usr,117])));
 x.logs.unshift(log(39,tokenIn,'Approval',[router,venue,1234]),log(40,tokenIn,'Transfer',[payer,usr,117]));
 assert.deepEqual(run(x).map(r=>[r.callPath,r.receiptIndices]),[['2','41,42,43']]);
 for(const edit of [
   x=>x.logs.shift(),x=>x.frames[1].input='0xdeadbeef',
   x=>x.logs[0]=log(39,tokenIn,'Approval',[router,venue,1233]),
   x=>x.logs[1]=log(40,tokenIn,'Transfer',[payer,pocket,117]),
 ]){const y=structuredClone(x);edit(y);assert.deepEqual(run(y),[],String(edit));}
 const y=structuredClone(x);y.frames[1].ok=false;y.logs.shift();
 assert.equal(run(y).length,1); // A rolled-back unrelated approval is not a possible owner.
});
test('Credit: identical actions in two disjoint call subtrees receive disjoint evidence; delegate frames do not double count',()=>{
 const rows=run(credit(true));assert.equal(rows.length,2);
 const evidence=rows.sort((a,b)=>a.callPath.localeCompare(b.callPath)).map(r=>
   [r.selector,r.poolAddress,r.tokenIn,r.tokenOut,r.callPath,r.receiptIndices]);
 assert.deepEqual(evidence,[[CREDIT,venue,tokenIn,tokenOut,'0','100,102'],[CREDIT,venue,tokenIn,tokenOut,'1','110,112']]);
});
test('Credit: one-sided, reversed, wrong sign, conflicting recipient, or ambiguous log occurrence fails closed',()=>{
 let x=credit();x.logs.pop();assert.deepEqual(run(x),[]);
 x=credit();x.logs=x.logs.map((l,i)=>({...l,idx:i?99:100})).sort((a,b)=>a.idx-b.idx);assert.deepEqual(run(x),[]);
 x=credit();x.logs[1]=log(102,proxy,'LogOperate',[venue,tokenOut,0,-33n,zero,usr,0,0]);assert.deepEqual(run(x),[]);
 x=credit();x.logs[1]=log(102,proxy,'LogOperate',[venue,tokenOut,0,33n,zero,payer,0,0]);assert.deepEqual(run(x),[]);
 x=credit();x.logs.unshift({...x.logs[0],idx:92});assert.deepEqual(run(x),[]);
});
test('Credit: a missing side must not be stolen from a sibling action',()=>{
 const x=credit(true);
 // First action left with supply only, second left with borrow only. The
 // receipt indices deliberately remain in plausible supply->borrow order.
 x.frames=x.frames.filter(f=>!/^0,1(,|$)|^1,0(,|$)/.test(f.path));
 for(const f of x.frames)if(/^1,1(,|$)/.test(f.path))f.path=f.path.replace(/^1,1/,'1,0');
 x.logs=x.logs.filter(l=>l.idx===100||l.idx===112);
 assert.deepEqual(run(x),[]);
});
test('Credit: revert ancestor, duplicate index, and unregistered wrapper in calldata are not independent movements',()=>{
 let x=credit();assert.equal(run(x).length,1);
 for(const edit of [
   x=>x.frames[1].ok=false,x=>x.logs[1].idx=x.logs[0].idx,
   x=>x.frames[1].input='0x987e7d8e'+x.frames[1].input.slice(2)
 ]){const y=structuredClone(x);edit(y);assert.deepEqual(run(y),[]);}
});
test('compose: remove only ancestor net inference of this settlement, keep siblings, opposite direction, poolId and independent proofs',()=>{
 const x=psm();for(const f of x.frames){f.discoveryInput=f.input;f.input=f.input.slice(0,10);}
 const common={selector:'0x987e7d8e',evidence:'caller-receipt-net-flow',tokenIn,tokenOut,callPath:'',receiptIndices:'35,42',poolId:null};
 const retain=[{...common,callPath:'1'},{...common,tokenIn:tokenOut,tokenOut:tokenIn},
  {...common,poolId:'0x'+'ab'.repeat(32)},{...common,receiptIndices:'35,39'},{...common,evidence:'family-own-proof'}];
 const old=[common,...retain,{...common,selector:SEL,callPath:'0',receiptIndices:'41,42'}];
 const r=composeFamilyObservations(old,x.frames,x.logs,rules,modules);
 assert.deepEqual(r.filter(o=>o.selector!==SEL),retain);assert.equal(r.filter(o=>o.selector===SEL).length,1);
 assert.deepEqual(composeFamilyObservations(old,x.frames,[],rules,modules),[common,...retain]);
});
test('multi-topic eventTopics arrays are indexed in both familyDiscoveryCatalog and discoverFamilyEventEdges',async()=>{
 const {mkdtempSync,mkdirSync,writeFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {pathToFileURL}=await import('node:url');
 const t1=id('EventA(uint256)'),t2=id('EventB(uint256)'),t3=id('EventC(uint256)');
 const {familyDiscoveryCatalogFromEntries}=await import('./selector-family-discovery-sql.mjs');
 const tmp=mkdtempSync(join(tmpdir(),'multi-topic-'));
 try{
  const famDir=join(tmp,'selector-11223344-family');
  mkdirSync(famDir,{recursive:true});
  writeFileSync(join(famDir,'selector-11223344.json'),JSON.stringify({selector:'0x11223344'}));
  writeFileSync(join(famDir,'discover.mjs'),'export function discover(){return null;}\n');
  writeFileSync(join(famDir,'edge-discovery.json'),JSON.stringify({type:'familyModule',source:{outputs:[],eventTopics:[t1,t2,t3]}}));
  const catalog=familyDiscoveryCatalogFromEntries([{selector:'0x11223344'}],()=>new URL(pathToFileURL(famDir).href+'/'));
  for(const t of [t1,t2,t3])assert(catalog.topics.includes(t),'missing topic '+t);
  const seenTopics=[];
  const out=discoverFamilyEventEdges(
    [f('',payer,venue,'0x11223344')],
    [{idx:1,emitter:venue,topics:[t3],data:'0x'}],
    catalog.rules,
    {'0x11223344':(n,c,ctx)=>{
      seenTopics.push(...[t1,t2,t3].filter(t=>ctx.byTopic.has(t)));
      return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
        tokenIn,tokenOut,receiptIndices:'1',receiptRoles:['event'],evidence:'multi-topic-test'};
    }},
  );
  assert.deepEqual(seenTopics,[t3]);
  assert.equal(out.length,1);
  assert.equal(out[0].receiptIndices,'1');
 }finally{rmSync(tmp,{recursive:true,force:true});}
});

test('UniV2 0x022c0d9f declarative eventSwap: SHOGUN 3-leg Fee-on-Transfer output conservation separates poolOut vs receivedOut',()=>{
 const v2Rule=JSON.parse(readFileSync(new URL('../listener/src/searcher/venues/selector-native/selector-022c0d9f-family/edge-discovery.json',import.meta.url),'utf8'));
 const v2Abi=new Interface([
  'function swap(uint256,uint256,address,bytes)',
  'function transfer(address,uint256) returns(bool)',
  'function transferFrom(address,address,uint256) returns(bool)',
  'event Swap(address indexed sender,uint256 amount0In,uint256 amount1In,uint256 amount0Out,uint256 amount1Out,address indexed to)',
  'event Transfer(address indexed from,address indexed to,uint256 amt)',
 ]);
 const shogun=A(21),weth=A(22),feeSink=A(23),pool=A(24),recipient=A(25);
 const swapCall=v2Abi.encodeFunctionData('swap',[0n,1000n,recipient,'0x']);
 const outTransfer=v2Abi.encodeFunctionData('transfer',[recipient,1000n]);
 const inTransfer=v2Abi.encodeFunctionData('transfer',[pool,500n]);
 const frames=[
  f('',payer,router,'0x38ed1739'),
  f('0',router,weth,inTransfer),
  f('1',router,pool,swapCall),
  f('1,0',pool,shogun,outTransfer),
 ];
 const logs=[
  {idx:10,emitter:weth,...v2Abi.encodeEventLog(v2Abi.getEvent('Transfer'),[router,pool,500n])},
  {idx:11,emitter:shogun,...v2Abi.encodeEventLog(v2Abi.getEvent('Transfer'),[pool,zero,20n])},
  {idx:12,emitter:shogun,...v2Abi.encodeEventLog(v2Abi.getEvent('Transfer'),[pool,feeSink,30n])},
  {idx:13,emitter:shogun,...v2Abi.encodeEventLog(v2Abi.getEvent('Transfer'),[pool,recipient,950n])},
  {idx:14,emitter:pool,...v2Abi.encodeEventLog(v2Abi.getEvent('Swap'),[router,500n,0n,0n,1000n,recipient])},
 ];
 const edges=discoverFamilyEventEdges(frames,logs,{'0x022c0d9f':v2Rule},{});
 assert.equal(edges.length,1);
 assert.equal(edges[0].tokenIn,weth);
 assert.equal(edges[0].tokenOut,shogun);
 assert.equal(edges[0].amountVenueInRaw,'500');
 assert.equal(edges[0].amountPayerInRaw,'500');
 assert.equal(edges[0].amountPoolOutRaw,'1000');
 assert.equal(edges[0].amountReceivedOutRaw,'950');
 assert.equal(edges[0].receiptIndices,'10,11,12,13,14');
});

test('UniV2 0x022c0d9f negative: two swaps on same pool in same tx cannot cross-claim split Transfer logs across different outCall frames',()=>{
 const v2Rule=JSON.parse(readFileSync(new URL('../listener/src/searcher/venues/selector-native/selector-022c0d9f-family/edge-discovery.json',import.meta.url),'utf8'));
 const v2Abi=new Interface([
  'function swap(uint256,uint256,address,bytes)',
  'function transfer(address,uint256) returns(bool)',
  'event Swap(address indexed sender,uint256 amount0In,uint256 amount1In,uint256 amount0Out,uint256 amount1Out,address indexed to)',
  'event Transfer(address indexed from,address indexed to,uint256 amt)',
 ]);
 const shogun=A(21),weth=A(22),feeSink=A(23),pool=A(24),recipient=A(25);
 const swapCall=v2Abi.encodeFunctionData('swap',[0n,1000n,recipient,'0x']);
 const outTransfer=v2Abi.encodeFunctionData('transfer',[recipient,1000n]);
 const inTransfer=v2Abi.encodeFunctionData('transfer',[pool,500n]);
 // Each outCall emits only a partial Transfer (400 in swap1, 600 in swap2); even though 400+600=1000 tx-wide, neither outCall conserves 1000!
 const frames=[
  f('',payer,router,'0x38ed1739'),
  f('0',router,weth,inTransfer),
  f('1',router,pool,swapCall),
  f('1,0',pool,shogun,outTransfer),
  f('2',router,weth,inTransfer),
  f('3',router,pool,swapCall),
  f('3,0',pool,shogun,outTransfer),
 ];
 const logs=[
  {idx:10,emitter:weth,...v2Abi.encodeEventLog(v2Abi.getEvent('Transfer'),[router,pool,500n])},
  {idx:11,emitter:shogun,...v2Abi.encodeEventLog(v2Abi.getEvent('Transfer'),[pool,feeSink,400n])},
  {idx:12,emitter:pool,...v2Abi.encodeEventLog(v2Abi.getEvent('Swap'),[router,500n,0n,0n,1000n,recipient])},
  {idx:20,emitter:weth,...v2Abi.encodeEventLog(v2Abi.getEvent('Transfer'),[router,pool,500n])},
  {idx:21,emitter:shogun,...v2Abi.encodeEventLog(v2Abi.getEvent('Transfer'),[pool,recipient,600n])},
  {idx:22,emitter:pool,...v2Abi.encodeEventLog(v2Abi.getEvent('Swap'),[router,500n,0n,0n,1000n,recipient])},
 ];
 assert.deepEqual(discoverFamilyEventEdges(frames,logs,{'0x022c0d9f':v2Rule},{}),[]);
});

test('UniV2 0x022c0d9f input Fee-on-Transfer: separates amountVenueInRaw (pool net received) vs amountPayerInRaw (payer gross debit)',()=>{
 const v2Rule=JSON.parse(readFileSync(new URL('../listener/src/searcher/venues/selector-native/selector-022c0d9f-family/edge-discovery.json',import.meta.url),'utf8'));
 const v2Abi=new Interface([
  'function swap(uint256,uint256,address,bytes)',
  'function transfer(address,uint256) returns(bool)',
  'function transferFrom(address,address,uint256) returns(bool)',
  'event Swap(address indexed sender,uint256 amount0In,uint256 amount1In,uint256 amount0Out,uint256 amount1Out,address indexed to)',
  'event Transfer(address indexed from,address indexed to,uint256 amt)',
 ]);
 const fotIn=A(31),weth=A(32),treasury=A(33),pool=A(34),recipient=A(35);
 const pullIn=v2Abi.encodeFunctionData('transferFrom',[payer,pool,1000n]);
 const swapCall=v2Abi.encodeFunctionData('swap',[0n,500n,recipient,'0x']);
 const outTransfer=v2Abi.encodeFunctionData('transfer',[recipient,500n]);
 const frames=[
  f('',payer,router,'0x5c11d795'),
  f('0',router,fotIn,pullIn),
  f('1',router,pool,swapCall),
  f('1,0',pool,weth,outTransfer),
 ];
 const logs=[
  {idx:10,emitter:fotIn,...v2Abi.encodeEventLog(v2Abi.getEvent('Transfer'),[payer,treasury,40n])},
  {idx:11,emitter:fotIn,...v2Abi.encodeEventLog(v2Abi.getEvent('Transfer'),[payer,pool,960n])},
  {idx:12,emitter:weth,...v2Abi.encodeEventLog(v2Abi.getEvent('Transfer'),[pool,recipient,500n])},
  {idx:13,emitter:pool,...v2Abi.encodeEventLog(v2Abi.getEvent('Swap'),[router,960n,0n,0n,500n,recipient])},
 ];
 const edges=discoverFamilyEventEdges(frames,logs,{'0x022c0d9f':v2Rule},{});
 assert.equal(edges.length,1);
 assert.equal(edges[0].tokenIn,fotIn);
 assert.equal(edges[0].tokenOut,weth);
 assert.equal(edges[0].amountVenueInRaw,'960');
 assert.equal(edges[0].amountPayerInRaw,'1000');
 assert.equal(edges[0].amountPoolOutRaw,'500');
 assert.equal(edges[0].amountReceivedOutRaw,'500');
 assert.equal(edges[0].receiptIndices,'11,12,13');
});

test('UniV2 0x022c0d9f flash-swap callback fallback: accepts subtree out->callback->in->Swap and rejects external outBeforeIn transfers',()=>{
 const v2Rule=JSON.parse(readFileSync(new URL('../listener/src/searcher/venues/selector-native/selector-022c0d9f-family/edge-discovery.json',import.meta.url),'utf8'));
 const v2Abi=new Interface([
  'function swap(uint256,uint256,address,bytes)',
  'function transfer(address,uint256) returns(bool)',
  'function uniswapV2Call(address,uint256,uint256,bytes)',
  'event Swap(address indexed sender,uint256 amount0In,uint256 amount1In,uint256 amount0Out,uint256 amount1Out,address indexed to)',
  'event Transfer(address indexed from,address indexed to,uint256 amt)',
 ]);
 const tokIn=A(41),tokOut=A(42),pool=A(43),bot=A(44);
 const swapCall=v2Abi.encodeFunctionData('swap',[0n,700n,bot,'0x01']);
 const outTfer=v2Abi.encodeFunctionData('transfer',[bot,700n]);
 const cbCall=v2Abi.encodeFunctionData('uniswapV2Call',[bot,0n,700n,'0x']);
 const inTfer=v2Abi.encodeFunctionData('transfer',[pool,500n]);

 // Positive: repayment Transfer(in) occurs inside swap subtree via uniswapV2Call callback (out < in < Swap)
 const posFrames=[
  f('',payer,bot,'0x11223344'),
  f('0',bot,pool,swapCall),
  f('0,0',pool,tokOut,outTfer),
  f('0,1',pool,bot,cbCall),
  f('0,1,0',bot,tokIn,inTfer),
 ];
 const posLogs=[
  {idx:10,emitter:tokOut,...v2Abi.encodeEventLog(v2Abi.getEvent('Transfer'),[pool,bot,700n])},
  {idx:11,emitter:tokIn,...v2Abi.encodeEventLog(v2Abi.getEvent('Transfer'),[bot,pool,500n])},
  {idx:12,emitter:pool,...v2Abi.encodeEventLog(v2Abi.getEvent('Swap'),[bot,500n,0n,0n,700n,bot])},
 ];
 const pos=discoverFamilyEventEdges(posFrames,posLogs,{'0x022c0d9f':v2Rule},{});
 assert.equal(pos.length,1);
 assert.equal(pos[0].tokenIn,tokIn);
 assert.equal(pos[0].tokenOut,tokOut);
 assert.equal(pos[0].amountVenueInRaw,'500');
 assert.equal(pos[0].amountReceivedOutRaw,'700');

 // Negative: Transfer(in) occurs OUTSIDE the swap call subtree in outBeforeIn order -> must NOT match!
 const negFrames=[
  f('',payer,bot,'0x11223344'),
  f('0',bot,pool,swapCall),
  f('0,0',pool,tokOut,outTfer),
  f('1',bot,tokIn,inTfer),
 ];
 assert.deepEqual(discoverFamilyEventEdges(negFrames,posLogs,{'0x022c0d9f':v2Rule},{}),[]);
});

test('Curve 0x3df02124 & 0x5b41b908 rebasing tolerance=2: allows <=2 wei rounding drift and rejects >=3 wei drift',()=>{
 for(const [sel,sig,evSig,evFn] of [
  ['0x3df02124','function exchange(int128,int128,uint256,uint256)','event TokenExchange(address indexed buyer,int128 sold_id,uint256 tokens_sold,int128 bought_id,uint256 tokens_bought)',(buyer,i,aIn,j,aOut)=>[buyer,i,aIn,j,aOut]],
  ['0x5b41b908','function exchange(uint256,uint256,uint256,uint256)','event TokenExchange(address indexed buyer,uint256 sold_id,uint256 tokens_sold,uint256 bought_id,uint256 tokens_bought)',(buyer,i,aIn,j,aOut)=>[buyer,i,aIn,j,aOut]],
 ]){
  const rule=JSON.parse(readFileSync(new URL('../listener/src/searcher/venues/selector-native/selector-'+sel.slice(2)+'-family/edge-discovery.json',import.meta.url),'utf8'));
  const cAbi=new Interface([
   sig,
   evSig,
   'function transfer(address,uint256) returns(bool)',
   'function transferFrom(address,address,uint256) returns(bool)',
   'event Transfer(address indexed from,address indexed to,uint256 amt)',
  ]);
  const rTok=A(51),otherTok=A(52),pool=A(53),bot=A(54);
  const runWithDrift=(inDrift,outDrift)=>{
   const exCall=cAbi.encodeFunctionData('exchange',[0n,1n,1000n,1n]);
   const inCall=cAbi.encodeFunctionData('transferFrom',[bot,pool,1000n-inDrift]);
   const outCall=cAbi.encodeFunctionData('transfer',[bot,2000n-outDrift]);
   const frames=[f('',payer,bot,'0x11223344'),f('0',bot,pool,exCall),f('0,0',pool,rTok,inCall),f('0,1',pool,otherTok,outCall)];
   const logs=[
    {idx:1,emitter:rTok,...cAbi.encodeEventLog(cAbi.getEvent('Transfer'),[bot,pool,1000n-inDrift])},
    {idx:2,emitter:otherTok,...cAbi.encodeEventLog(cAbi.getEvent('Transfer'),[pool,bot,2000n-outDrift])},
    {idx:3,emitter:pool,...cAbi.encodeEventLog(cAbi.getEvent('TokenExchange'),evFn(bot,0n,1000n,1n,2000n))},
   ];
   return discoverFamilyEventEdges(frames,logs,{[sel]:rule},{});
  };
  const okEdges=runWithDrift(2n,1n);
  assert.equal(okEdges.length,1,`${sel} should allow <=2 wei rebasing drift`);
  assert.equal(okEdges[0].tokenIn,rTok);
  assert.equal(okEdges[0].tokenOut,otherTok);
  assert.deepEqual(runWithDrift(3n,0n),[],`${sel} must reject 3 wei drift`);
  assert.deepEqual(runWithDrift(0n,3n),[],`${sel} must reject 3 wei out drift`);
 }
});

test('0xde0e9a3e vaultMintBurn supports both self-burn wrapper (including 0xf64ae1cc event) and external TokenVendingMachine unwrap',()=>{
 const rule=JSON.parse(readFileSync(new URL('../listener/src/searcher/venues/selector-native/selector-de0e9a3e-family/edge-discovery.json',import.meta.url),'utf8'));
 const vAbi=new Interface([
  'function unwrap(uint256)',
  'function transfer(address,uint256) returns(bool)',
  'function transferFrom(address,address,uint256) returns(bool)',
  'event Unwrapped(address indexed caller,uint256 tAmount,uint256 wrappedAmount)',
  'event Transfer(address indexed from,address indexed to,uint256 amt)',
 ]);
 const unwrapTopicSelf='0x12d6424519838e57637c6db9df31af32d7926ff0a53dd37007c191d0fe302818';
 const vm=A(61),tTok=A(62),wTok=A(63),bot=A(64);
 const uwCall=vAbi.encodeFunctionData('unwrap',[11501n]);
 const inCall=vAbi.encodeFunctionData('transferFrom',[bot,vm,11500n]);
 const outCall=vAbi.encodeFunctionData('transfer',[bot,3528n]);
 const vmFrames=[f('',payer,bot,'0x11223344'),{...f('0',bot,vm,uwCall),output:'0x'},f('0,0',vm,tTok,inCall),f('0,1',vm,wTok,outCall)];
 const vmLogs=[
  {idx:10,emitter:tTok,...vAbi.encodeEventLog(vAbi.getEvent('Transfer'),[bot,vm,11500n])},
  {idx:11,emitter:wTok,...vAbi.encodeEventLog(vAbi.getEvent('Transfer'),[vm,bot,3528n])},
  {idx:12,emitter:vm,...vAbi.encodeEventLog(vAbi.getEvent('Unwrapped'),[bot,11500n,3528n])},
 ];
 const vmEdges=discoverFamilyEventEdges(vmFrames,vmLogs,{'0xde0e9a3e':rule},{});
 assert.equal(vmEdges.length,1);
 assert.equal(vmEdges[0].tokenIn,tTok);
 assert.equal(vmEdges[0].tokenOut,wTok);
 assert.equal(vmEdges[0].evidence,'wrapper-unwrap-transfer');
 assert.equal(vmEdges[0].amountVenueInRaw,'11500');
 assert.equal(vmEdges[0].amountReceivedOutRaw,'3528');

 // Self-burn wrapper emitting 0xf64ae1cc Unwrapped event (reversed words, no 0x12d64245 event)
 const selfBurn2=A(67),baseTok2=A(68);
 const sb2Frames=[f('',payer,bot,'0x11223344'),{...f('0',bot,selfBurn2,vAbi.encodeFunctionData('unwrap',[500n])),output:'0x'+520n.toString(16).padStart(64,'0')},f('0,0',selfBurn2,baseTok2,vAbi.encodeFunctionData('transfer',[bot,520n]))];
 const sb2Logs=[
  {idx:15,emitter:selfBurn2,...vAbi.encodeEventLog(vAbi.getEvent('Transfer'),[bot,zero,500n])},
  {idx:16,emitter:baseTok2,...vAbi.encodeEventLog(vAbi.getEvent('Transfer'),[selfBurn2,bot,520n])},
  {idx:17,emitter:selfBurn2,...vAbi.encodeEventLog(vAbi.getEvent('Unwrapped'),[bot,520n,500n])},
 ];
 const sb2Edges=discoverFamilyEventEdges(sb2Frames,sb2Logs,{'0xde0e9a3e':rule},{});
 assert.equal(sb2Edges.length,1);
 assert.equal(sb2Edges[0].tokenIn,selfBurn2);
 assert.equal(sb2Edges[0].tokenOut,baseTok2);
 assert.equal(sb2Edges[0].evidence,'wrapper-unwrap-transfer');

 // Existing self-burn unwrap variant remains intact
 const selfWrap=A(65),baseTok=A(66);
 const paddedAddr=a=>'0x'+'0'.repeat(24)+a.slice(2);
 const selfFrames=[f('',payer,bot,'0x11223344'),f('0',bot,selfWrap,vAbi.encodeFunctionData('unwrap',[500n])),f('0,0',selfWrap,baseTok,vAbi.encodeFunctionData('transfer',[bot,500n]))];
 const selfLogs=[
  {idx:20,emitter:selfWrap,...vAbi.encodeEventLog(vAbi.getEvent('Transfer'),[bot,zero,500n])},
  {idx:21,emitter:baseTok,...vAbi.encodeEventLog(vAbi.getEvent('Transfer'),[selfWrap,bot,500n])},
  {idx:22,emitter:selfWrap,topics:[unwrapTopicSelf,paddedAddr(bot),paddedAddr(bot)],data:'0x'+500n.toString(16).padStart(64,'0')},
 ];
 const selfEdges=discoverFamilyEventEdges(selfFrames,selfLogs,{'0xde0e9a3e':rule},{});
 assert.equal(selfEdges.length,1);
 assert.equal(selfEdges[0].tokenIn,selfWrap);
 assert.equal(selfEdges[0].tokenOut,baseTok);
 assert.equal(selfEdges[0].evidence,'wrapper-unwrap');
});

test('Sky UsdsPsmWrapper sellGem (0x95991276) & buyGem (0x8d7ef9bb): nested wrapper + inner DssLitePsm pass discovery and Live conversion physics for usr===sender and usr!==sender',async()=>{
 const {verifyDiscoveredEdgePhysical1In1Out,classifyPhysicalNonConversionFrame,createPhysicalTxContext}=await import('../listener/src/searcher/live-conversion-physics.mjs');
 const withSqlDiscoveryFields=(frames,rule)=>{
  const inSels=new Set(rule.source.inputs??[]);
  const outSels=new Set(rule.source.outputs??[]);
  return frames.map(fr=>{
   const sel=fr.input?.slice(0,10);
   return {...fr,discoveryInput:inSels.has(sel)?fr.input:null,discoveryOutput:outSels.has(sel)?(fr.output??null):null};
  });
 };
 const sellRule=JSON.parse(readFileSync(new URL('../listener/src/searcher/venues/selector-native/selector-95991276-family/edge-discovery.json',import.meta.url),'utf8'));
 const buyRule=JSON.parse(readFileSync(new URL('../listener/src/searcher/venues/selector-native/selector-8d7ef9bb-family/edge-discovery.json',import.meta.url),'utf8'));
 const skyIface=new Interface([
  'function sellGem(address,uint256) returns(uint256)',
  'function buyGem(address,uint256) returns(uint256)',
  'function join(address,uint256)',
  'function exit(address,uint256)',
  'function transferFrom(address,address,uint256) returns(bool)',
  'function transfer(address,uint256) returns(bool)',
  'function mint(address,uint256)',
  'function burn(address,uint256)',
  'event Transfer(address indexed from,address indexed to,uint256 amt)',
  'event SellGem(address indexed usr,uint256 value,uint256 fee)',
  'event BuyGem(address indexed usr,uint256 value,uint256 fee)',
  'event Exit(address indexed sender,address indexed usr,uint256 wad)',
  'event Join(address indexed sender,address indexed usr,uint256 wad)',
 ]);
 const wrapper=A(70),psmVenue=A(71),usdsTok=A(72),daiJoin=A(73),usdsJoin=A(74),extUsr=A(75);
 const sellGemAmt=1_000_000_000n,outAmt=1_000_000_000_000_000_000_000n;
 const buyGemAmt=500_000_000n,inAmt=500_000_000_000_000_000_000n;
 const wordU256=n=>'0x'+n.toString(16).padStart(64,'0');
 const skyLog=(idx,emitter,name,args)=>({idx,emitter,...skyIface.encodeEventLog(skyIface.getEvent(name),args)});

 for(const beneficiary of [router,extUsr]){
  const sellFrames=[
   f('',payer,router,'0x12345678'),
   {...f('0',router,wrapper,skyIface.encodeFunctionData('sellGem',[beneficiary,sellGemAmt])),output:wordU256(outAmt)},
   f('0,0',wrapper,tokenIn,skyIface.encodeFunctionData('transferFrom',[router,wrapper,sellGemAmt])),
   {...f('0,1',wrapper,psmVenue,skyIface.encodeFunctionData('sellGem',[wrapper,sellGemAmt])),output:wordU256(outAmt)},
   f('0,1,0',psmVenue,tokenIn,skyIface.encodeFunctionData('transferFrom',[wrapper,pocket,sellGemAmt])),
   f('0,1,1',psmVenue,tokenOut,skyIface.encodeFunctionData('transfer',[wrapper,outAmt])),
   f('0,2',wrapper,daiJoin,skyIface.encodeFunctionData('join',[wrapper,outAmt])),
   f('0,2,0',daiJoin,tokenOut,skyIface.encodeFunctionData('burn',[wrapper,outAmt])),
   f('0,3',wrapper,usdsJoin,skyIface.encodeFunctionData('exit',[beneficiary,outAmt])),
   f('0,3,0',usdsJoin,usdsTok,skyIface.encodeFunctionData('mint',[beneficiary,outAmt])),
  ];
  const sellLogs=[
   skyLog(10,tokenIn,'Transfer',[router,wrapper,sellGemAmt]),
   skyLog(11,tokenIn,'Transfer',[wrapper,pocket,sellGemAmt]),
   skyLog(12,tokenOut,'Transfer',[psmVenue,wrapper,outAmt]),
   skyLog(13,psmVenue,'SellGem',[wrapper,sellGemAmt,0n]),
   skyLog(14,tokenOut,'Transfer',[wrapper,zero,outAmt]),
   skyLog(15,usdsTok,'Transfer',[zero,beneficiary,outAmt]),
   skyLog(16,usdsJoin,'Exit',[wrapper,beneficiary,outAmt]),
  ];
  const sellComposed=composeFamilyObservations([],withSqlDiscoveryFields(sellFrames,sellRule),sellLogs,{'0x95991276':sellRule},{});
  assert.equal(sellComposed.length,2,`sellGem usr=${beneficiary} should compose wrapper + psm`);
  const wrapSell=sellComposed.find(e=>e.poolAddress===wrapper);
  const psmSell=sellComposed.find(e=>e.poolAddress===psmVenue);
  assert.deepEqual([wrapSell?.tokenIn,wrapSell?.tokenOut,wrapSell?.amountPayerInRaw,wrapSell?.amountReceivedOutRaw],[tokenIn,usdsTok,String(sellGemAmt),String(outAmt)]);
  assert.deepEqual([psmSell?.tokenIn,psmSell?.tokenOut,psmSell?.amountPayerInRaw,psmSell?.amountReceivedOutRaw],[tokenIn,tokenOut,String(sellGemAmt),String(outAmt)]);
  const sellPhysCtx=createPhysicalTxContext(sellFrames,sellLogs);
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(wrapSell,sellPhysCtx),null);
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(psmSell,sellPhysCtx),null);
  assert.equal(classifyPhysicalNonConversionFrame({path:'0'},sellPhysCtx),null);
  assert.equal(classifyPhysicalNonConversionFrame({path:'0,1'},sellPhysCtx),null);

  // Wrong return amount must reject outer wrapper
  const badSellFrames=structuredClone(sellFrames);
  badSellFrames[1].output=wordU256(outAmt+1n);
  const badSell=discoverFamilyEventEdges(badSellFrames,sellLogs,{'0x95991276':sellRule},{});
  assert.equal(badSell.some(e=>e.poolAddress===wrapper),false);

  const buyFrames=[
   f('',payer,router,'0x12345678'),
   {...f('0',router,wrapper,skyIface.encodeFunctionData('buyGem',[beneficiary,buyGemAmt])),output:wordU256(inAmt)},
   f('0,0',wrapper,usdsTok,skyIface.encodeFunctionData('transferFrom',[router,wrapper,inAmt])),
   f('0,1',wrapper,usdsJoin,skyIface.encodeFunctionData('join',[wrapper,inAmt])),
   f('0,1,0',usdsJoin,usdsTok,skyIface.encodeFunctionData('burn',[wrapper,inAmt])),
   f('0,2',wrapper,daiJoin,skyIface.encodeFunctionData('exit',[wrapper,inAmt])),
   f('0,2,0',daiJoin,tokenOut,skyIface.encodeFunctionData('mint',[wrapper,inAmt])),
   {...f('0,3',wrapper,psmVenue,skyIface.encodeFunctionData('buyGem',[beneficiary,buyGemAmt])),output:wordU256(inAmt)},
   f('0,3,0',psmVenue,tokenOut,skyIface.encodeFunctionData('transferFrom',[wrapper,psmVenue,inAmt])),
   f('0,3,1',psmVenue,tokenIn,skyIface.encodeFunctionData('transferFrom',[pocket,beneficiary,buyGemAmt])),
  ];
  const buyLogs=[
   skyLog(20,usdsTok,'Transfer',[router,wrapper,inAmt]),
   skyLog(21,usdsTok,'Transfer',[wrapper,zero,inAmt]),
   skyLog(22,usdsJoin,'Join',[wrapper,wrapper,inAmt]),
   skyLog(23,tokenOut,'Transfer',[zero,wrapper,inAmt]),
   skyLog(24,tokenOut,'Transfer',[wrapper,psmVenue,inAmt]),
   skyLog(25,tokenIn,'Transfer',[pocket,beneficiary,buyGemAmt]),
   skyLog(26,psmVenue,'BuyGem',[beneficiary,buyGemAmt,0n]),
  ];
  const buyComposed=composeFamilyObservations([],withSqlDiscoveryFields(buyFrames,buyRule),buyLogs,{'0x8d7ef9bb':buyRule},{});
  assert.equal(buyComposed.length,2,`buyGem usr=${beneficiary} should compose wrapper + psm sharing USDC out receipt`);
  const wrapBuy=buyComposed.find(e=>e.poolAddress===wrapper);
  const psmBuy=buyComposed.find(e=>e.poolAddress===psmVenue);
  assert.deepEqual([wrapBuy?.tokenIn,wrapBuy?.tokenOut,wrapBuy?.amountPayerInRaw,wrapBuy?.amountReceivedOutRaw],[usdsTok,tokenIn,String(inAmt),String(buyGemAmt)]);
  assert.deepEqual([psmBuy?.tokenIn,psmBuy?.tokenOut,psmBuy?.amountPayerInRaw,psmBuy?.amountReceivedOutRaw],[tokenOut,tokenIn,String(inAmt),String(buyGemAmt)]);
  const buyPhysCtx=createPhysicalTxContext(buyFrames,buyLogs);
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(wrapBuy,buyPhysCtx),null);
  assert.equal(verifyDiscoveredEdgePhysical1In1Out(psmBuy,buyPhysCtx),null);
  assert.equal(classifyPhysicalNonConversionFrame({path:'0'},buyPhysCtx),null);
  assert.equal(classifyPhysicalNonConversionFrame({path:'0,3'},buyPhysCtx),null);
 }

 // Negative: same-pair stateless pass-through wrapper claiming the exact child (tokenIn, tokenOut) receipt must fail dedup
 const dupFrames=[
  f('',payer,router,'0x12345678'),
  {...f('0',router,wrapper,skyIface.encodeFunctionData('buyGem',[router,buyGemAmt])),output:wordU256(inAmt)},
  f('0,0',wrapper,tokenOut,skyIface.encodeFunctionData('transferFrom',[router,wrapper,inAmt])),
  f('0,1',wrapper,usdsJoin,skyIface.encodeFunctionData('join',[wrapper,inAmt])),
  {...f('0,2',wrapper,psmVenue,skyIface.encodeFunctionData('buyGem',[router,buyGemAmt])),output:wordU256(inAmt)},
  f('0,2,0',psmVenue,tokenOut,skyIface.encodeFunctionData('transferFrom',[wrapper,psmVenue,inAmt])),
  f('0,2,1',psmVenue,tokenIn,skyIface.encodeFunctionData('transferFrom',[pocket,router,buyGemAmt])),
 ];
 const dupLogs=[
  skyLog(30,tokenOut,'Transfer',[router,wrapper,inAmt]),
  skyLog(31,usdsJoin,'Join',[wrapper,wrapper,inAmt]),
  skyLog(32,tokenOut,'Transfer',[wrapper,psmVenue,inAmt]),
  skyLog(33,tokenIn,'Transfer',[pocket,router,buyGemAmt]),
  skyLog(34,psmVenue,'BuyGem',[router,buyGemAmt,0n]),
 ];
 assert.deepEqual(discoverFamilyEventEdges(dupFrames,dupLogs,{'0x8d7ef9bb':buyRule},{}),[]);
});

test('Uniswap V4 (0x48c89491): BEFORE_SWAP_RETURNS_DELTA custom-hook pools with (0,0) Swap event and nested hook V4 hedge swap discover via PoolManager.swap BalanceDelta output',async()=>{
 const v4Rule=JSON.parse(readFileSync(new URL('../listener/src/searcher/venues/selector-native/selector-48c89491-family/edge-discovery.json',import.meta.url),'utf8'));
 assert.equal(v4Rule.source.outputs.includes('0xf3cd914c'),true);
 const v4Mod=await import('../listener/src/searcher/venues/selector-native/selector-48c89491-family/discover.mjs');
 const {keccak256,AbiCoder}=await import('../listener/node_modules/ethers/lib.esm/index.js');
 const coder=AbiCoder.defaultAbiCoder();
 const v4Iface=new Interface([
  'function unlock(bytes) returns(bytes)',
  'function swap((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key,(bool zeroForOne,int256 amountSpecified,uint160 sqrtPriceLimitX96) params,bytes hookData) returns(int256)',
  'function settle() payable returns(uint256)',
  'event Transfer(address indexed from,address indexed to,uint256 amt)',
  'event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)',
 ]);
 const packDelta=(d0,d1)=>'0x'+BigInt.asUintN(128,d0).toString(16).padStart(32,'0')+BigInt.asUintN(128,d1).toString(16).padStart(32,'0');
 const pm='0x000000000004444c5dc75cb358380d2e3de08a90';
 const usdc='0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
 const weth='0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
 const hookDyn='0x33f88e94b600acd95a64ebfccc3c3979a3172888';
 const hookNat='0xd121f1700bb9f93b6e5912f9d3d00c91d76e2888';
 const poolKeyDyn=[usdc,weth,0x800000,1,hookDyn];
 const poolIdDyn=keccak256(coder.encode(['address','address','uint24','int24','address'],poolKeyDyn)).toLowerCase();
 const poolKeyNat=[zero,usdc,0,1,hookNat];
 const poolIdNat=keccak256(coder.encode(['address','address','uint24','int24','address'],poolKeyNat)).toLowerCase();
 const poolKeyHedge=[zero,usdc,500,10,zero];
 const poolIdHedge=keccak256(coder.encode(['address','address','uint24','int24','address'],poolKeyHedge)).toLowerCase();

 // 1) ERC20 dynamic-fee custom hook (0x800000): Swap event emits (0,0), BalanceDelta output carries (+99807700 USDC, -70881640576299824 WETH)
 const amtWethIn=70881640576299824n,amtUsdcOut=99807700n;
 const swapCallDyn=v4Iface.encodeFunctionData('swap',[poolKeyDyn,[false,-amtWethIn,1461446703485210103287273052203988822378723970341n],'0x']).toLowerCase();
 const dynFrames=[
  f('',payer,router,'0x00000008'),
  f('0',router,pm,'0x48c89491'),
  f('0,0',pm,router,'0x91dd7346'),
  f('0,0,0',router,weth,'0xa9059cbb'),
  {...f('0,0,1',router,pm,swapCallDyn),output:packDelta(amtUsdcOut,-amtWethIn)},
  f('0,0,2',pm,usdc,'0xa9059cbb'),
 ];
 const dynLogs=[
  {idx:1,emitter:weth,...v4Iface.encodeEventLog(v4Iface.getEvent('Transfer'),[router,pm,amtWethIn])},
  {idx:2,emitter:pm,...v4Iface.encodeEventLog(v4Iface.getEvent('Swap'),[poolIdDyn,router,0n,0n,79228162514264337593543950336n,0n,0,0])},
  {idx:3,emitter:usdc,...v4Iface.encodeEventLog(v4Iface.getEvent('Transfer'),[pm,router,amtUsdcOut])},
 ].map(l=>({...l,topics:l.topics.map(t=>t.toLowerCase()),data:l.data.toLowerCase()}));
 const dynEdges=discoverFamilyEventEdges(dynFrames,dynLogs,{'0x48c89491':v4Rule},{'0x48c89491':v4Mod.discover});
 assert.equal(dynEdges.length,1);
 assert.deepEqual([dynEdges[0].poolId,dynEdges[0].tokenIn,dynEdges[0].tokenOut,dynEdges[0].amountVenueInRaw,dynEdges[0].amountPoolOutRaw],[poolIdDyn,weth,usdc,String(amtWethIn),String(amtUsdcOut)]);

 // 2) Native ETH custom hook whose beforeSwap internally executes a nested V4 hedge swap: only outer poolIdNat is discovered
 const amtEthIn=315239181359397953n,amtEthHedge=315219940686707561n,amtNatUsdcOut=451100839n;
 const swapCallNat=v4Iface.encodeFunctionData('swap',[poolKeyNat,[true,-amtEthIn,4295128740n],'0x']).toLowerCase();
 const swapCallHedge=v4Iface.encodeFunctionData('swap',[poolKeyHedge,[true,-amtEthHedge,4295128740n],'0x']).toLowerCase();
 const natFrames=[
  f('',payer,router,'0x00000000'),
  f('0',router,pm,'0x48c89491'),
  f('0,0',pm,router,'0x91dd7346'),
  {...f('0,0,0',router,pm,swapCallNat),output:packDelta(-amtEthIn,amtNatUsdcOut)},
  f('0,0,0,0',pm,hookNat,'0x575e24b4'),
  {...f('0,0,0,0,0',hookNat,pm,swapCallHedge),output:packDelta(-amtEthHedge,amtNatUsdcOut)},
  {...f('0,0,1',router,pm,'0x11da60b4'),value:String(amtEthIn)},
  f('0,0,2',pm,usdc,'0xa9059cbb'),
 ];
 const natLogs=[
  {idx:1,emitter:pm,...v4Iface.encodeEventLog(v4Iface.getEvent('Swap'),[poolIdHedge,hookNat,-amtEthHedge,amtNatUsdcOut,79228162514264337593543950336n,1000n,0,500])},
  {idx:2,emitter:pm,...v4Iface.encodeEventLog(v4Iface.getEvent('Swap'),[poolIdNat,router,0n,0n,79228162514264337593543950336n,0n,0,0])},
  {idx:3,emitter:usdc,...v4Iface.encodeEventLog(v4Iface.getEvent('Transfer'),[pm,router,amtNatUsdcOut])},
 ].map(l=>({...l,topics:l.topics.map(t=>t.toLowerCase()),data:l.data.toLowerCase()}));
 const natEdges=discoverFamilyEventEdges(natFrames,natLogs,{'0x48c89491':v4Rule},{'0x48c89491':v4Mod.discover});
 assert.equal(natEdges.length,1);
 assert.deepEqual([natEdges[0].poolId,natEdges[0].tokenIn,natEdges[0].tokenOut,natEdges[0].amountVenueInRaw,natEdges[0].amountPoolOutRaw],[poolIdNat,zero,usdc,String(amtEthIn),String(amtNatUsdcOut)]);
});
