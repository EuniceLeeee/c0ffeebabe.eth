// Wrapper wrap: Wrap event + ERC20 pull/mint Transfers, Transfer-only variable-rate wrappers (e.g. wstETH), or custodial 1-in-1-out converters (e.g. Threshold VendingMachine).
const selector='0xea598cb0',eventTopic0='0xeb5580a0908e96b78bdcb1a3c5638793b491a6073c3ff56061a069cb20581773',transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const inSubtree=(ctx,n,l)=>{if(!ctx.owners)return true;const os=ctx.owners.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector)return;
 const ev=ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===3&&l.data?.length===2+64);
 if(ev){
  const amount=uint(word(ev.data,0)); if(!amount)return;
  let input,output;
  for(const l of ctx.byTopic.get(transferTopic)??[]){
   if(l.topics.length!==3||!l.data||l.data.length!==66)continue;
   const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),a=word(l.data,0);
   if(!from||!to||from===to||!uint(a)||BigInt('0x'+a)!==amount)continue;
   if(to===n.target&&l.emitter!==n.target)input={log:l,token:l.emitter,amount};
   if(from===zero&&l.emitter===n.target)output={log:l,token:n.target,amount};
  }
  if(!input||!output)return;
  return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
   tokenIn:input.token,tokenOut:n.target,receiptIndices:[input.log.idx,output.log.idx,ev.idx].join(','),receiptRoles:['in','out','event'],
   evidence:'wrapper-wrap',amountVenueInRaw:String(amount),amountPayerInRaw:String(amount),amountPoolOutRaw:String(amount),amountReceivedOutRaw:String(amount)};
 }
 const arg0=uint(n.input?.slice(10,74)); if(!arg0)return;
 const ins=[],mints=[],custOuts=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(l.topics.length!==3||!l.data||l.data.length!==66||!inSubtree(ctx,n,l))continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(l.emitter!==n.target&&l.emitter!==zero&&to===n.target&&from!==zero&&v<=arg0&&arg0-v<=2n)ins.push({log:l,token:l.emitter,amount:v});
  if(l.emitter===n.target&&from===zero&&to!==zero)mints.push({log:l,token:n.target,amount:v});
  if(l.emitter!==n.target&&l.emitter!==zero&&from===n.target&&to===n.sender)custOuts.push({log:l,token:l.emitter,amount:v});
 }
 if(ins.length!==1)return;
 const input=ins[0];
 const output=mints.length===1&&custOuts.length===0?mints[0]:(mints.length===0&&custOuts.length===1&&custOuts[0].token!==input.token?custOuts[0]:null);
 if(!output)return;
 if(n.output&&n.output!=='0x'){
  if(n.output.length!==66)return;
  const outRet=uint(word(n.output,0));
  if(outRet!==output.amount)return;
 }
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:input.token,tokenOut:output.token,receiptIndices:[input.log.idx,output.log.idx].join(','),receiptRoles:['in','out'],
  evidence:'wrapper-wrap-transfer',amountVenueInRaw:String(input.amount),amountPayerInRaw:String(input.amount),amountPoolOutRaw:String(output.amount),amountReceivedOutRaw:String(output.amount)};
}
