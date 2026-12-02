// Aave V3 Pool withdraw(address,uint256,address): Withdraw event + aToken Burn + asset Transfer out.
const selector='0x69328dec';
const withdrawTopic='0x3115d1449a7b732c986cba18244e897a450f61e1bb8d589cd2e69e6c8924f9f7';
const burnTopic='0x4cf25bc1d991c17529c25213d3cc0cda295eeaad5f13f361969b12ea48015f90';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const inSubtree=(ctx,n,l)=>{const os=l&&ctx.owners?.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector||typeof n.input!=='string'||n.input.length<10+3*64)return;
 const assetArg=addr(argWord(n.input,0)),amtArg=uint(argWord(n.input,1)),toArg=addr(argWord(n.input,2));
 if(!assetArg||assetArg===zero||assetArg===n.target||!amtArg||!toArg||toArg===zero)return;
 const ev=ctx.uniqueLog(n,withdrawTopic,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===4&&l.data?.length===2+64&&topicAddr(l.topics[1])===assetArg&&topicAddr(l.topics[3])===toArg);
 if(!ev)return;
 const amountOut=uint(word(ev.data,0));
 if(!amountOut)return;
 const burns=[];
 for(const l of ctx.byTopic.get(burnTopic)??[]){
  if(!inSubtree(ctx,n,l)||l.idx>=ev.idx||l.topics.length!==3||l.data?.length!==2+3*64||l.emitter===zero||l.emitter===assetArg||l.emitter===n.target)continue;
  if(topicAddr(l.topics[2])!==toArg)continue;
  const val=uint(word(l.data,0)),inc=uint(word(l.data,1));
  if(val===undefined||inc===undefined)continue;
  const netBurn=val+inc;
  const diff=netBurn>amountOut?netBurn-amountOut:amountOut-netBurn;
  if(diff<=2n&&netBurn>0n)burns.push({log:l,aToken:l.emitter,netBurn});
 }
 if(burns.length!==1)return;
 const b=burns[0];
 const outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(ctx,n,l)||l.idx>=ev.idx||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(l.emitter===assetArg&&from===b.aToken&&to===toArg&&v===amountOut)outs.push(l);
 }
 if(outs.length!==1)return;
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:b.aToken,tokenOut:assetArg,receiptIndices:[b.log.idx,outs[0].idx,ev.idx].join(','),receiptRoles:['in','out','event'],
  evidence:'aave-v3-withdraw',amountVenueInRaw:String(b.netBurn),amountPayerInRaw:String(b.netBurn),amountPoolOutRaw:String(amountOut),amountReceivedOutRaw:String(amountOut)};
}
