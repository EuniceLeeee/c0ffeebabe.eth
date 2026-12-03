// Compound cToken / Reservoir PSM / Aave v1 aToken / ERC20 redeem(uint256).
const selector='0xdb006a75',eventTopic0='0xe5b754fb1abb7f01b499791d0b820ae3b6af3424ac1c59768edb53f4ec31a929';
const psmTopic='0x3f693fff038bb8a046aa76d9516190ac7444f7d69cf952c4cbdc086fdef2d6fc';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const parseVal=v=>typeof v==='string'&&/^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v)?BigInt(v):0n;
const isSub=(p,c)=>c===p||(p===''?c!=='':c.startsWith(p+','));
const inSubtree=(ctx,n,l)=>{if(!ctx.owners)return true;const os=ctx.owners.get(l);if(!os)return false;for(const o of os)if(o===n||isSub(n.path,o.path))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector||parseVal(n.value)>0n)return;
 const ev=ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===1&&l.data?.length===2+3*64);
 if(!ev){
  const psmEv=ctx.uniqueLog(n,psmTopic,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===3&&l.data?.length===2+2*64);
  if(psmEv){
   const amtOut=uint(word(psmEv.data,0));
   if(!amtOut)return;
   const ins=[],outs=[];
   for(const l of ctx.byTopic.get(transferTopic)??[]){
    if(l.idx>=psmEv.idx||l.topics.length!==3||!l.data||l.data.length!==66||!inSubtree(ctx,n,l))continue;
    const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
    if(!from||!to||from===to||!v)continue;
    if(from===n.sender&&(to===zero||to===n.target))ins.push({log:l,token:l.emitter,amount:v});
    if(from===n.target&&to===n.sender&&v===amtOut)outs.push({log:l,token:l.emitter,amount:v});
   }
   if(ins.length===1&&outs.length===1&&ins[0].token!==outs[0].token){
    return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
     tokenIn:ins[0].token,tokenOut:outs[0].token,receiptIndices:[ins[0].log.idx,outs[0].log.idx,psmEv.idx].join(','),receiptRoles:['in','out','event'],
     evidence:'psm-redeem',amountVenueInRaw:String(ins[0].amount),amountPayerInRaw:String(ins[0].amount),amountPoolOutRaw:String(outs[0].amount),amountReceivedOutRaw:String(outs[0].amount)};
   }
  }
  if(typeof n.input!=='string'||n.input.length!==74)return;
  const amtArg=uint(n.input.slice(10,74));
  if(!amtArg)return;
  const nets=new Map(),inLogByTok=new Map(),outLogByTok=new Map();
  for(const l of ctx.byTopic.get(transferTopic)??[]){
   if(l.topics.length!==3||!l.data||l.data.length!==66||!inSubtree(ctx,n,l))continue;
   const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
   if(!from||!to||from===to||!v)continue;
   const tok=l.emitter;
   if(from===n.sender&&(to===n.target||to===zero)){
    nets.set(tok,(nets.get(tok)??0n)-v);
    if(!inLogByTok.has(tok))inLogByTok.set(tok,l);
   }else if(to===n.sender&&from!==zero){
    nets.set(tok,(nets.get(tok)??0n)+v);
    if(!outLogByTok.has(tok))outLogByTok.set(tok,l);
   }
  }
  let tokIn=null,amtIn=0n,tokOut=null,amtOut=0n,negCnt=0,posCnt=0;
  for(const [tok,net] of nets.entries()){
   if(net<0n){negCnt++;tokIn=tok;amtIn=-net;}
   else if(net>0n){posCnt++;tokOut=tok;amtOut=net;}
  }
  if(negCnt===1&&posCnt===0&&tokIn){
   const inLog=inLogByTok.get(tokIn);
   const ethCalls=(ctx.nodes??[]).filter(x=>x.valid&&x.kind==='call'&&x.path!==n.path&&isSub(n.path,x.path)&&x.target===n.sender&&parseVal(x.value)>0n);
   if(inLog&&ethCalls.length===1){
    const ethOut=parseVal(ethCalls[0].value);
    return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
     tokenIn:tokIn,tokenOut:zero,receiptIndices:String(inLog.idx),receiptRoles:['in'],
     evidence:'erc20-native-redeem',amountVenueInRaw:String(amtIn),amountPayerInRaw:String(amtIn),amountPoolOutRaw:String(ethOut),amountReceivedOutRaw:String(ethOut)};
   }
   return;
  }
  if(negCnt!==1||posCnt!==1||!tokIn||!tokOut||tokIn===tokOut)return;
  const inLog=inLogByTok.get(tokIn),outLog=outLogByTok.get(tokOut);
  if(!inLog||!outLog)return;
  return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
   tokenIn:tokIn,tokenOut:tokOut,receiptIndices:[inLog.idx,outLog.idx].join(','),receiptRoles:['in','out'],
   evidence:'erc20-redeem-1in1out',amountVenueInRaw:String(amtIn),amountPayerInRaw:String(amtIn),amountPoolOutRaw:String(amtOut),amountReceivedOutRaw:String(amtOut)};
 }
 const redeemer=addr(word(ev.data,0)),redeemAmt=uint(word(ev.data,1)),redeemTokens=uint(word(ev.data,2));
 if(!redeemAmt||!redeemTokens)return;
 let input,output;
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(l.topics.length!==3||!l.data||l.data.length!==66||!inSubtree(ctx,n,l))continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(l.emitter===n.target&&(to===n.target||to===zero)&&v===redeemTokens)input={log:l,token:n.target,amount:v};
  if(l.emitter!==n.target&&from===n.target&&v===redeemAmt)output={log:l,token:l.emitter,amount:v};
 }
 if(!input)return;
 if(output){
  return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
   tokenIn:n.target,tokenOut:output.token,receiptIndices:[input.log.idx,output.log.idx,ev.idx].join(','),receiptRoles:['in','out','event'],
   evidence:'compound-redeem',amountVenueInRaw:String(input.amount),amountPayerInRaw:String(input.amount),amountPoolOutRaw:String(output.amount),amountReceivedOutRaw:String(output.amount)};
 }
 const ethCalls=(n.children??[]).filter(ch=>ch.valid&&ch.kind==='call'&&ch.sender===n.target&&(!redeemer||ch.target===redeemer)&&parseVal(ch.value)===redeemAmt);
 if(ethCalls.length===1){
  return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
   tokenIn:n.target,tokenOut:zero,receiptIndices:[input.log.idx,ev.idx].join(','),receiptRoles:['in','event'],
   evidence:'compound-native-redeem',amountVenueInRaw:String(input.amount),amountPayerInRaw:String(input.amount),amountPoolOutRaw:String(redeemAmt),amountReceivedOutRaw:String(redeemAmt)};
 }
}
