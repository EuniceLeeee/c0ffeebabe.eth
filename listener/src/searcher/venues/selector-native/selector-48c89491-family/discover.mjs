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

function decodeSwapCall(input,keccakHex){
 if(typeof input!=='string'||!input.toLowerCase().startsWith(swapSelector))return;
 const data=input.slice(10).toLowerCase();
 if(data.length<9*64||!/^[0-9a-f]+$/.test(data))return;
 const currency0=addr(data.slice(0,64));
 const currency1=addr(data.slice(64,128));
 if(!currency0||!currency1||BigInt(currency0)>=BigInt(currency1))return;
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
 return {poolId,currency0,currency1,zeroForOne,hookData:'0x'+data.slice(at+64,at+64+length*2)};
}

export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector)return;
 const inSubtree=l=>{
  const os=ctx.owners?.get(l);
  if(!os)return true;
  for(const o of os)if(o===n||isDescendant(n,o))return true;
  return false;
 };
 let swapEvent=ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===3&&l.data?.length===2+6*64);
 const candidateSwaps=ctx.nodes.filter(x=>x.valid&&x.kind==='call'&&x.target===n.target&&x.selector===swapSelector&&isDescendant(n,x));
 const decodedSwaps=new Map();
 for(const cs of candidateSwaps){const p=decodeSwapCall(cs.input,ctx.hex.keccakHex);if(p)decodedSwaps.set(cs,p);}
 if(!swapEvent){
  const swapEvents=(ctx.byTopic.get(eventTopic0)??[]).filter(l=>l.emitter===n.target&&l.topics.length===3&&l.data?.length===2+6*64&&inSubtree(l)).sort((a,b)=>a.idx-b.idx);
  if(swapEvents.length===1){
   swapEvent=swapEvents[0];
  }else{
   if(swapEvents.length<2)return;
  const allTransfers=(ctx.byTopic.get(transferTopic)??[]).filter(l=>l.topics.length===3&&l.data?.length===66&&inSubtree(l));
  const usedInners=new Set(),edges=[];
  for(let k=0;k<swapEvents.length;k++){
   const ev=swapEvents[k];
   const a0=sint(word(ev.data,0)),a1=sint(word(ev.data,1));
   if(a0===undefined||a1===undefined||a0===0n||a1===0n||(a0>0n)===(a1>0n))continue;
   const poolId=ev.topics[1].toLowerCase();
   const owners=ctx.owners?.get(ev);
   const poolMatched=candidateSwaps.filter(x=>!usedInners.has(x)&&decodedSwaps.get(x)?.poolId===poolId);
   const ownedPoolMatched=owners?poolMatched.filter(x=>owners.has(x)):poolMatched;
   const inner=ownedPoolMatched.length===1?ownedPoolMatched[0]:(poolMatched.length>=1?poolMatched[0]:undefined);
   if(!inner||usedInners.has(inner))continue;
   const parsed=decodedSwaps.get(inner);
   if(!parsed||parsed.poolId!==poolId||(parsed.zeroForOne?!(a0<0n&&a1>0n):!(a1<0n&&a0>0n)))continue;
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
   return edges.length>=2?edges:undefined;
  }
 }
 const a0=sint(word(swapEvent.data,0)),a1=sint(word(swapEvent.data,1));
 if(a0===undefined||a1===undefined||a0===0n||a1===0n||(a0>0n)===(a1>0n))return;
 const poolId=swapEvent.topics[1].toLowerCase();
 const owners=ctx.owners?.get(swapEvent);
 const poolMatched=candidateSwaps.filter(x=>decodedSwaps.get(x)?.poolId===poolId);
 const ownedSwaps=owners?poolMatched.filter(x=>owners.has(x)):poolMatched;
 const inner=ownedSwaps.length===1?ownedSwaps[0]:poolMatched.length===1?poolMatched[0]:undefined;

 if(inner){
  const parsed=decodedSwaps.get(inner);
  if(!parsed||parsed.poolId!==poolId)return;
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
