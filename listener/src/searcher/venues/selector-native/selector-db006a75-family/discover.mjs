// Compound cToken redeem: Redeem event + cToken transfer/burn in + underlying ERC20 or native ETH payout (e.g. cETH, cozyETH).
const selector='0xdb006a75',eventTopic0='0xe5b754fb1abb7f01b499791d0b820ae3b6af3424ac1c59768edb53f4ec31a929',transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const parseVal=v=>typeof v==='string'&&/^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v)?BigInt(v):0n;
const inSubtree=(ctx,n,l)=>{if(!ctx.owners)return true;const os=ctx.owners.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector)return;
 const ev=ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===1&&l.data?.length===2+3*64);
 if(!ev){
  if(typeof n.input!=='string'||n.input.length!==74)return;
  const amtArg=uint(n.input.slice(10,74));
  if(!amtArg)return;
  const nets=new Map(),inLogByTok=new Map(),outLogByTok=new Map();
  for(const l of ctx.byTopic.get(transferTopic)??[]){
   if(l.topics.length!==3||!l.data||l.data.length!==66||!inSubtree(ctx,n,l))continue;
   const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
   if(!from||!to||from===to||!v)continue;
   const tok=l.emitter;
   if(from===n.sender){
    nets.set(tok,(nets.get(tok)??0n)-v);
    if((to===n.target||to===zero)&&!inLogByTok.has(tok))inLogByTok.set(tok,l);
   }else if(to===n.sender){
    nets.set(tok,(nets.get(tok)??0n)+v);
    if(!outLogByTok.has(tok))outLogByTok.set(tok,l);
   }
  }
  let tokIn=null,amtIn=0n,tokOut=null,amtOut=0n,negCnt=0,posCnt=0;
  for(const [tok,net] of nets.entries()){
   if(net<0n){negCnt++;tokIn=tok;amtIn=-net;}
   else if(net>0n){posCnt++;tokOut=tok;amtOut=net;}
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
