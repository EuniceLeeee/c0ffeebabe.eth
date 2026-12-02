import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {discover} from '../listener/src/searcher/venues/selector-native/selector-7e3db030-family/discover.mjs';
import {composeFamilyObservations} from './selector-family-discovery-compose.mjs';
const rule=JSON.parse(readFileSync(new URL('../listener/src/searcher/venues/selector-native/selector-7e3db030-family/edge-discovery.json',import.meta.url)));
const sel='0x7e3db030',other='0xafb43012',transfer='0xa9059cbb',bal='0x70a08231';
const a=x=>'0x'+x.repeat(40),pool=a('1'),router=a('2'),source=a('3'),dest=a('4'),prior=a('5'),person=a('6');
const w=v=>BigInt(v).toString(16).padStart(64,'0'),b=(...ws)=>'0x'+ws.map(w).join('');
const call=(path,sender,target,sel,args='',output=null,kind='call')=>
  ({path,sender,target,ok:true,kind,input:sel,discoveryInput:sel+args,discoveryOutput:output});
const log=(idx,emitter,from,to,amt)=>({idx,emitter,topics:[rule.source.transferTopic,b(from),b(to)],data:b(amt)});
function sample(){
  const frames=[call('',person,router,'0x12345678'),call('0',router,prior,other),
    call('0,0',prior,source,transfer,w(pool)+w(11)),call('1',router,pool,sel,w(0)+w(1)+w(11)+w(12),b(14)),
    call('1,0',pool,source,bal,w(pool),b(23),'staticcall'),call('1,1',pool,dest,transfer,w(router)+w(14))];
  const logs=[log(193,source,prior,pool,11),log(194,dest,pool,router,14),
    {idx:195,emitter:pool,topics:[rule.source.eventTopic0,b(router)],data:b(0,11,1,14)}];
  const upstream={selector:other,callPath:'0',poolId:null,poolAddress:prior,tokenIn:person,tokenOut:source,
    receiptIndices:'192,193',evidence:'prepaid-and-subtree-net-flow'};
  return {frames,logs,upstream};
}
const run=({frames,logs,upstream})=>composeFamilyObservations([upstream],frames,logs,{[sel]:rule},{[sel]:discover});
test('prepaid sibling subtree output feeds the selected pool; prior conversion and distinct selector survive',()=>{
  const s=sample(),rows=run(s);assert.deepEqual(rows[0],s.upstream);assert.equal(rows.length,2);
  assert.deepEqual(rows[1],{selector:sel,callPath:'1',selectorTarget:pool,poolAddress:pool,poolId:null,innerSwapPath:null,
    tokenIn:source,tokenOut:dest,receiptIndices:'193,194,195',evidence:'family-prepaid-exchange-receipt',
    amountVenueInRaw:'11',amountPayerInRaw:'11',amountPoolOutRaw:'14',amountReceivedOutRaw:'14'});
});
for(const [name,mutate] of Object.entries({
  'missing prepayment':s=>s.logs.shift(),
  'missing actual payout':s=>s.logs.splice(1,1),
  'second debit on the very same ERC-20 call makes actual cost ambiguous':s=>
    s.logs.unshift({...log(192,source,prior,person,2)}),
  'missing exchange event':s=>s.logs.pop(),
  'event is from other venue':s=>s.logs[2].emitter=prior,
  'event buyer is different':s=>s.logs[2].topics[1]=b(prior),
  'sale index mismatch':s=>s.logs[2].data=b(1,11,1,14),
  'bought index mismatch':s=>s.logs[2].data=b(0,11,2,14),
  'sold amount mismatch':s=>s.logs[2].data=b(0,10,1,14),
  'bought amount mismatch':s=>s.logs[2].data=b(0,11,1,13),
  'wrong calldata dx':s=>s.frames[3].discoveryInput=sel+w(0)+w(1)+w(12)+w(12),
  'min dy not met':s=>s.frames[3].discoveryInput=sel+w(0)+w(1)+w(11)+w(15),
  'wrong 32-byte return':s=>s.frames[3].discoveryOutput=b(999),
  'missing return':s=>s.frames[3].discoveryOutput=null,
  'wrong balance asset':s=>s.frames[4].target=dest,
  'wrong balance account':s=>s.frames[4].discoveryInput=bal+w(prior),
  'read by a third-party rate provider rather than the pool':s=>{
    s.frames.splice(4,0,call('1,0',pool,prior,'0x12345678'));s.frames[5].path='1,0,0';s.frames[5].sender=prior;
  },
  'balance insufficient':s=>s.frames[4].discoveryOutput=b(9),
  'balance read reverted':s=>s.frames[4].ok=false,
  'actual payment went to another venue':s=>s.logs[0].topics[2]=b(prior),
  'actual payment wrong amount':s=>s.logs[0].data=b(9),
  'output transfer log did not pay caller':s=>s.logs[1].topics[2]=b(prior),
  'exchange reverted':s=>s.frames[3].ok=false,
  'payment ancestor reverted':s=>s.frames[1].ok=false,
  'root reverted':s=>s.frames[0].ok=false,
  'two matching deposits':s=>{s.frames.splice(3,0,{...s.frames[2],path:'0,1'});s.logs.unshift({...s.logs[0],idx:192});},
  'two different deposits into this token, not just the amount that matches':s=>{
    s.frames.splice(2,0,{...s.frames[2],discoveryInput:transfer+w(pool)+w(2)});s.frames[3].path='0,1';
    s.logs.unshift({...s.logs[0],idx:192,data:b(2)});
  },
  'another pool action may have consumed the prepayment':s=>s.frames.splice(3,0,call('0,1',prior,pool,'0x12345678')),
  'prepay branch selector bytes inside router calldata alone do not represent a call':s=>{
    s.frames[3].input='0x12345678';s.frames[3].discoveryInput=s.frames[3].input+sel.slice(2)+w(0)+w(1)+w(11)+w(12);
  },
  'receipt order contradicts call order':s=>{s.logs[0].idx=194;s.logs[1].idx=193;s.logs.sort((a,b)=>a.idx-b.idx);},
}))test('no edge: '+name,()=>{const s=sample();mutate(s);assert.deepEqual(run(s),[s.upstream]);});
