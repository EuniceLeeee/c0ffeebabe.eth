// Curve exchange_underlying (0x44ee1986): TokenExchangeUnderlying event plus ERC-20 settlement transfers.
const selector='0x44ee1986',eventTopic0='0xd013ca23e77a65003c2c659c5442c00c805371b7fc1ebd4c206c41d1536bd90b',transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const inSubtree=(ctx,n,l)=>{const os=l&&ctx.owners?.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector)return;
 const ev=ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===2&&l.data?.length===2+4*64);
 if(!ev)return;
 const amountIn=uint(word(ev.data,1)),amountOut=uint(word(ev.data,3));
 if(!amountIn||!amountOut)return;
 const calldataDx=typeof n.input==='string'&&n.input.length>=10+4*64?uint(argWord(n.input,2)):undefined;
 const receiver=(typeof n.input==='string'&&n.input.length>=10+5*64?addr(argWord(n.input,4)):null)??n.sender;
 const ins=[],fallbackIns=[],outs=[],fallbackOuts=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(ctx,n,l)||l.idx>=ev.idx||l.topics.length!==3||l.data?.length!==66||l.emitter===zero)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||from===zero||to===zero||!v)continue;
  if(to===n.target&&v===amountIn)ins.push({log:l,token:l.emitter,amount:v});
  else if(calldataDx&&from===n.sender&&to===n.target&&v===calldataDx)fallbackIns.push({log:l,token:l.emitter,amount:v});
  if(from===n.target&&v===amountOut)outs.push({log:l,token:l.emitter,amount:v});
  else if(receiver&&receiver!==zero&&to===receiver&&from!==receiver&&v===amountOut)fallbackOuts.push({log:l,token:l.emitter,amount:v});
 }
 const inList=ins.length>0?ins:fallbackIns;
 const outList=outs.length>0?outs:fallbackOuts;
 if(inList.length!==1||outList.length!==1)return;
 const i=inList[0],o=outList[0];
 if(i.token===o.token||i.log.idx===o.log.idx)return;
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:i.token,tokenOut:o.token,receiptIndices:[i.log.idx,o.log.idx,ev.idx].join(','),receiptRoles:['in','out','event'],
  evidence:'curve-token-exchange',amountVenueInRaw:String(i.amount),amountPayerInRaw:String(i.amount),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
}
