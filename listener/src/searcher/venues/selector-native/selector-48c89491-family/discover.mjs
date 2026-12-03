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

const M64=(1n<<64n)-1n;
const RC=[1n,0x8082n,0x800000000000808an,0x8000000080008000n,0x808bn,0x80000001n,0x8000000080008081n,0x8000000000008009n,0x8an,0x88n,0x80008009n,0x8000000an,0x8000808bn,0x800000000000008bn,0x8000000000008089n,0x8000000000008003n,0x8000000000008002n,0x8000000000000080n,0x800an,0x800000008000000an,0x8000000080008081n,0x8000000000008080n,0x80000001n,0x8000000080008008n];
const ROT=[0,1,62,28,27,36,44,6,55,20,3,10,43,25,39,41,45,15,21,8,18,2,61,56,14];
const PI=[0,10,20,5,15,16,1,11,21,6,7,17,2,12,22,23,8,18,3,13,14,24,9,19,4];
function keccakHex(hex){
 const len=hex.length>>1;
 const pad=((136-((len+1)%136))%136)+1;
 const bytes=new Uint8Array(len+pad);
 for(let i=0;i<len;i++)bytes[i]=parseInt(hex.slice(i*2,i*2+2),16);
 bytes[len]^=0x01;
 bytes[bytes.length-1]^=0x80;
 const st=new Array(25).fill(0n),B=new Array(25);
 for(let off=0;off<bytes.length;off+=136){
  for(let i=0;i<17;i++){
   let w=0n;
   for(let j=0;j<8;j++)w|=BigInt(bytes[off+i*8+j])<<BigInt(8*j);
   st[i]^=w;
  }
  for(let r=0;r<24;r++){
   const C=[st[0]^st[5]^st[10]^st[15]^st[20],st[1]^st[6]^st[11]^st[16]^st[21],st[2]^st[7]^st[12]^st[17]^st[22],st[3]^st[8]^st[13]^st[18]^st[23],st[4]^st[9]^st[14]^st[19]^st[24]];
   for(let x=0;x<5;x++){const d=C[(x+4)%5]^(((C[(x+1)%5]<<1n)|(C[(x+1)%5]>>63n))&M64);for(let y=0;y<25;y+=5)st[x+y]^=d;}
   for(let i=0;i<25;i++){const s=ROT[i],v=st[i];B[PI[i]]=s?(((v<<BigInt(s))|(v>>BigInt(64-s)))&M64):v;}
   for(let y=0;y<25;y+=5)for(let x=0;x<5;x++)st[y+x]=B[y+x]^((~B[y+(x+1)%5]&M64)&B[y+(x+2)%5]);
   st[0]^=RC[r];
  }
 }
 let out='0x';
 for(let i=0;i<4;i++){const w=st[i];for(let j=0;j<8;j++)out+=Number((w>>BigInt(8*j))&0xffn).toString(16).padStart(2,'0');}
 return out;
}

function decodeSwapCall(input){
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
 for(const cs of candidateSwaps){const p=decodeSwapCall(cs.input);if(p)decodedSwaps.set(cs,p);}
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
