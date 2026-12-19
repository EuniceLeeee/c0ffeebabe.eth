// Uniswap V4: PoolManager Swap event plus inner PoolManager.swap decoding & settlement verification.
const selector='0x48c89491';
const swapSelector='0xf3cd914c';
const eventTopic0='0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const sint=w=>/^[0-9a-f]{64}$/.test(w)?BigInt.asIntN(256,BigInt('0x'+w)):undefined;
const addr=w=>/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const abs=x=>x<0n?-x:x;
const uval=v=>typeof v==='string'&&/^(?:0x[0-9a-fA-F]+|\d+)$/.test(v)?BigInt(v):0n;
const isDescendant=(parent,child)=>child.path!==parent.path&&(parent.path===''?child.path!=='':child.path.startsWith(parent.path+','));

const returnDeltaHookMask=0x000c;

function decodeBalanceDelta(output){
 if(typeof output!=='string'||!/^0x[0-9a-f]{64}$/i.test(output))return;
 const hex=output.slice(2).toLowerCase();
 const d0=BigInt.asIntN(128,BigInt('0x'+hex.slice(0,32)));
 const d1=BigInt.asIntN(128,BigInt('0x'+hex.slice(32,64)));
 if(d0===0n||d1===0n||(d0>0n)===(d1>0n))return;
 return {d0,d1};
}

function resolveEffectiveDeltas(evData,innerOutput,hooks){
 const a0=sint(word(evData,0)),a1=sint(word(evData,1));
 if(a0===0n&&a1===0n)return decodeBalanceDelta(innerOutput);
 if(a0===undefined||a1===undefined||a0===0n||a1===0n||(a0>0n)===(a1>0n))return;
 const hasReturnDelta=typeof hooks==='string'&&hooks.length===42&&(Number.parseInt(hooks.slice(-4),16)&returnDeltaHookMask)!==0;
 if(hasReturnDelta){
  const ret=decodeBalanceDelta(innerOutput);
  if(ret)return ret;
 }
 return {d0:a0,d1:a1};
}

function decodeSwapCall(input,keccakHex){
 if(typeof input!=='string'||!input.toLowerCase().startsWith(swapSelector))return;
 const data=input.slice(10).toLowerCase();
 if(data.length<9*64||!/^[0-9a-f]+$/.test(data))return;
 const currency0=addr(data.slice(0,64));
 const currency1=addr(data.slice(64,128));
 const hooks=addr(data.slice(4*64,5*64));
 if(!currency0||!currency1||!hooks||BigInt(currency0)>=BigInt(currency1))return;
 const zWord=data.slice(5*64,6*64);
 if(zWord!=='0'.repeat(64)&&zWord!=='0'.repeat(63)+'1')return;
 const zeroForOne=zWord.endsWith('1');
 const offset=Number(BigInt('0x'+data.slice(8*64,9*64)));
 if(!Number.isSafeInteger(offset)||offset<9*32||offset%32!==0)return;
 const at=offset*2;
 if(at+64>data.length)return;
 const length=Number(BigInt('0x'+data.slice(at,at+64)));
 if(!Number.isSafeInteger(length)||length<0||at+64+length*2>data.length)return;
 const poolId=keccakHex(data.slice(0,5*64));
 return {poolId,currency0,currency1,hooks,zeroForOne,hookData:'0x'+data.slice(at+64,at+64+length*2)};
}

export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector)return;
 const inSubtree=l=>{
  const os=ctx.owners?.get(l);
  if(!os)return true;
  for(const o of os)if(o===n||isDescendant(n,o))return true;
  return false;
 };
 const rawSwaps=ctx.nodes.filter(x=>x.valid&&x.kind==='call'&&x.target===n.target&&x.selector===swapSelector&&isDescendant(n,x));
 const candidateSwaps=rawSwaps.filter(x=>!rawSwaps.some(p=>isDescendant(p,x)));
 let swapEvent=candidateSwaps.length>1?undefined:ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===3&&l.data?.length===2+6*64);
 const decodedSwaps=new Map();
 for(const cs of candidateSwaps){const p=decodeSwapCall(cs.input,ctx.hex.keccakHex);if(p)decodedSwaps.set(cs,p);}
 if(!swapEvent){
  const swapEvents=(ctx.byTopic.get(eventTopic0)??[]).filter(l=>l.emitter===n.target&&l.topics.length===3&&l.data?.length===2+6*64&&inSubtree(l)).sort((a,b)=>a.idx-b.idx);
  if(swapEvents.length===1){
   swapEvent=swapEvents[0];
  }else{
   if(swapEvents.length<2)return;
  const evCountByPool=new Map(),callCountByPool=new Map();
  for(const ev of swapEvents){const pid=ev.topics[1].toLowerCase();evCountByPool.set(pid,(evCountByPool.get(pid)??0)+1);}
  for(const cs of candidateSwaps){const pid=decodedSwaps.get(cs)?.poolId;if(pid)callCountByPool.set(pid,(callCountByPool.get(pid)??0)+1);}
  const allTransfers=(ctx.byTopic.get(transferTopic)??[]).filter(l=>l.topics.length===3&&l.data?.length===66&&inSubtree(l));
  const usedInners=new Set(),edges=[];
  for(let k=0;k<swapEvents.length;k++){
   const ev=swapEvents[k];
   const poolId=ev.topics[1].toLowerCase();
   const owners=ctx.owners?.get(ev);
   const poolMatched=candidateSwaps.filter(x=>!usedInners.has(x)&&decodedSwaps.get(x)?.poolId===poolId);
   const ownedPoolMatched=owners?poolMatched.filter(x=>owners.has(x)):poolMatched;
   const canOrderMatch=poolMatched.length>=1&&evCountByPool.get(poolId)===callCountByPool.get(poolId);
   const inner=ownedPoolMatched.length===1?ownedPoolMatched[0]:(canOrderMatch?poolMatched[0]:undefined);
   if(!inner||usedInners.has(inner))continue;
   const parsed=decodedSwaps.get(inner);
   if(!parsed||parsed.poolId!==poolId)continue;
   const eff=resolveEffectiveDeltas(ev.data,inner.output,parsed.hooks);
   if(!eff)continue;
   const {d0:a0,d1:a1}=eff;
   if(parsed.zeroForOne?!(a0<0n&&a1>0n):!(a1<0n&&a0>0n))continue;
   usedInners.add(inner);
   const tokenIn=parsed.zeroForOne?parsed.currency0:parsed.currency1;
   const tokenOut=parsed.zeroForOne?parsed.currency1:parsed.currency0;
   const amountIn=abs(parsed.zeroForOne?a0:a1);
   const amountOut=abs(parsed.zeroForOne?a1:a0);
   const inLogs=[],outLogs=[];
   for(const l of allTransfers){
    const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),amountW=word(l.data,0);
    if(!from||!to||from===to||!/^[0-9a-f]{64}$/.test(amountW))continue;
    const amt=BigInt('0x'+amountW),emitter=l.emitter.toLowerCase();
    if(tokenIn!==zero&&emitter===tokenIn&&to===n.target&&amt===amountIn)inLogs.push(l);
    if(tokenOut!==zero&&emitter===tokenOut&&from===n.target&&amt===amountOut)outLogs.push(l);
   }
   if(inLogs.length>1||outLogs.length>1)continue;
   if(tokenIn===zero){
    if(inLogs.length>0)continue;
    const hasNativeIn=uval(n.value)>=amountIn||ctx.nodes.some(x=>x.valid&&x.kind==='call'&&isDescendant(n,x)&&x.target===n.target&&uval(x.value)>=amountIn);
    if(!hasNativeIn)continue;
   }
   if(tokenOut===zero){
    if(outLogs.length>0)continue;
    const hasNativeOut=ctx.nodes.some(x=>x.valid&&x.kind==='call'&&isDescendant(n,x)&&x.sender===n.target&&uval(x.value)>=amountOut);
    if(!hasNativeOut)continue;
   }
   const ids=[],roles=[],seen=new Set();
   const push=(log,role)=>{if(!log||seen.has(log.idx))return;seen.add(log.idx);ids.push(log.idx);roles.push(role);};
   if(inLogs.length===1)push(inLogs[0],'in');
   if(outLogs.length===1)push(outLogs[0],'out');
   push(ev,'event');
   edges.push({selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId,innerSwapPath:inner.path,
    tokenIn,tokenOut,receiptIndices:ids.join(','),receiptRoles:roles,
    evidence:'univ4-multihop-swap-event',amountVenueInRaw:String(amountIn),amountPayerInRaw:String(amountIn),amountPoolOutRaw:String(amountOut),amountReceivedOutRaw:String(amountOut),
    hookData:parsed.hookData});
  }
   return edges.length===1?edges[0]:(edges.length>=2?edges:undefined);
  }
 }
 const poolId=swapEvent.topics[1].toLowerCase();
 const owners=ctx.owners?.get(swapEvent);
 const poolMatched=candidateSwaps.filter(x=>decodedSwaps.get(x)?.poolId===poolId);
 const ownedSwaps=owners?poolMatched.filter(x=>owners.has(x)):poolMatched;
 const inner=ownedSwaps.length===1?ownedSwaps[0]:poolMatched.length===1?poolMatched[0]:undefined;

 if(inner){
  const parsed=decodedSwaps.get(inner);
  if(!parsed||parsed.poolId!==poolId)return;
  const eff=resolveEffectiveDeltas(swapEvent.data,inner.output,parsed.hooks);
  if(!eff)return;
  const {d0:a0,d1:a1}=eff;
  if(parsed.zeroForOne?!(a0<0n&&a1>0n):!(a1<0n&&a0>0n))return;
  const tokenIn=parsed.zeroForOne?parsed.currency0:parsed.currency1;
  const tokenOut=parsed.zeroForOne?parsed.currency1:parsed.currency0;
  const amountIn=abs(parsed.zeroForOne?a0:a1);
  const amountOut=abs(parsed.zeroForOne?a1:a0);
  const inLogs=[],outLogs=[];
  for(const l of ctx.byTopic.get(transferTopic)??[]){
   if(l.topics.length!==3||!l.data||l.data.length!==66||!inSubtree(l))continue;
   const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),amountW=word(l.data,0);
   if(!from||!to||from===to||!/^[0-9a-f]{64}$/.test(amountW))continue;
   const amt=BigInt('0x'+amountW),emitter=l.emitter.toLowerCase();
   if(emitter===tokenIn&&to===n.target&&amt===amountIn)inLogs.push(l);
   if(emitter===tokenOut&&from===n.target&&amt===amountOut)outLogs.push(l);
  }
  if(inLogs.length>1||outLogs.length>1)return;
  if(tokenIn===zero){
   if(inLogs.length>0)return;
   const hasNativeIn=uval(n.value)>=amountIn||ctx.nodes.some(x=>x.valid&&x.kind==='call'&&isDescendant(n,x)&&x.target===n.target&&uval(x.value)>=amountIn);
   if(!hasNativeIn)return;
  }
  if(tokenOut===zero){
   if(outLogs.length>0)return;
   const hasNativeOut=ctx.nodes.some(x=>x.valid&&x.kind==='call'&&isDescendant(n,x)&&x.sender===n.target&&uval(x.value)>=amountOut);
   if(!hasNativeOut)return;
  }
  if(tokenIn!==zero&&tokenOut!==zero&&inLogs.length===0&&outLogs.length===0)return;
  const ids=[],roles=[],seen=new Set();
  const push=(log,role)=>{if(!log||seen.has(log.idx))return;seen.add(log.idx);ids.push(log.idx);roles.push(role);};
  if(inLogs.length===1)push(inLogs[0],'in');
  if(outLogs.length===1)push(outLogs[0],'out');
  push(swapEvent,'event');
  return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId,innerSwapPath:inner.path,
   tokenIn,tokenOut,receiptIndices:ids.join(','),receiptRoles:roles,
   evidence:'univ4-swap-event-settlement',amountVenueInRaw:String(amountIn),amountPayerInRaw:String(amountIn),amountPoolOutRaw:String(amountOut),amountReceivedOutRaw:String(amountOut),
   hookData:parsed.hookData};
 }

 const a0=sint(word(swapEvent.data,0)),a1=sint(word(swapEvent.data,1));
 if(a0===undefined||a1===undefined||a0===0n||a1===0n||(a0>0n)===(a1>0n))return;
 const amounts=new Set([String(abs(a0)),String(abs(a1))]);
 if(amounts.size!==2)return;
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(l.topics.length!==3||!l.data||l.data.length!==66||!inSubtree(l))continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),amountW=word(l.data,0);
  if(!from||!to||from===to||!/^[0-9a-f]{64}$/.test(amountW)||!amounts.has(String(BigInt('0x'+amountW))))continue;
  if(to===n.target)ins.push({log:l,token:l.emitter.toLowerCase(),amount:BigInt('0x'+amountW)});
  if(from===n.target)outs.push({log:l,token:l.emitter.toLowerCase(),amount:BigInt('0x'+amountW)});
 }
 if(ins.length!==1||outs.length!==1)return;
 const i=ins[0],o=outs[0];
 if(i.token===o.token||i.amount===o.amount)return;
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId,innerSwapPath:null,
  tokenIn:i.token,tokenOut:o.token,receiptIndices:[i.log.idx,o.log.idx,swapEvent.idx].join(','),receiptRoles:['in','out','event'],
  evidence:'univ4-swap-event-settlement',amountVenueInRaw:String(i.amount),amountPayerInRaw:String(i.amount),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
}
