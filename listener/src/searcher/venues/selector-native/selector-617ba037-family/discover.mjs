// Aave V3 Pool supply(address,uint256,address,uint16): Supply event + aToken Mint + asset Transfer in.
const selector='0x617ba037';
const supplyTopic='0x2b627736bca15cd5381dcf80b0bf11fd197d01a037c52b927a881a10fb73ba61';
const mintTopic='0x458f5fa412d0f69b08dd84872b0215675cc67bc1d5b6fd93300a1c3878b86196';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const inSubtree=(ctx,n,l)=>{const os=l&&ctx.owners?.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector||typeof n.input!=='string'||n.input.length<10+4*64)return;
 const assetArg=addr(argWord(n.input,0)),amtArg=uint(argWord(n.input,1)),behalfArg=addr(argWord(n.input,2));
 if(!assetArg||assetArg===zero||assetArg===n.target||!amtArg||!behalfArg||behalfArg===zero)return;
 const ev=ctx.uniqueLog(n,supplyTopic,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===4&&l.data?.length===2+2*64&&topicAddr(l.topics[1])===assetArg&&topicAddr(l.topics[2])===behalfArg);
 if(!ev)return;
 const amount=uint(word(ev.data,1));
 if(!amount||amount!==amtArg)return;
 const mints=[];
 for(const l of ctx.byTopic.get(mintTopic)??[]){
  if(!inSubtree(ctx,n,l)||l.idx>=ev.idx||l.topics.length!==3||l.data?.length!==2+3*64||l.emitter===zero||l.emitter===assetArg||l.emitter===n.target)continue;
  if(topicAddr(l.topics[2])!==behalfArg)continue;
  const val=uint(word(l.data,0)),inc=uint(word(l.data,1));
  if(val===undefined||inc===undefined||val<=inc)continue;
  const netMint=val-inc;
  const diff=netMint>amount?netMint-amount:amount-netMint;
  if(diff<=2n)mints.push({log:l,aToken:l.emitter,netMint});
 }
 if(mints.length!==1)return;
 const m=mints[0];
 const ins=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(ctx,n,l)||l.idx>=ev.idx||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(l.emitter===assetArg&&to===m.aToken&&v===amount)ins.push(l);
 }
 if(ins.length!==1)return;
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:assetArg,tokenOut:m.aToken,receiptIndices:[ins[0].idx,m.log.idx,ev.idx].join(','),receiptRoles:['in','out','event'],
  evidence:'aave-v3-supply',amountVenueInRaw:String(amount),amountPayerInRaw:String(amount),amountPoolOutRaw:String(m.netMint),amountReceivedOutRaw:String(m.netMint)};
}
