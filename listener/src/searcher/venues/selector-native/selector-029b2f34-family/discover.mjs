// Curve add_liquidity (0x029b2f34): single ERC-20 coin or native ETH in + LP token mint out.
const selector='0x029b2f34';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[0-9a-f]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const parseVal=v=>typeof v==='string'&&/^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v)?BigInt(v):0n;
const inSubtree=(ctx,n,l)=>{const os=l&&ctx.owners?.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector||typeof n.input!=='string'||n.input.length<10+5*64)return;
 let reqAmt=0n,nonZero=0;
 for(let k=0;k<4;k++){const v=uint(argWord(n.input,k));if(v===undefined)return;if(v>0n){nonZero++;reqAmt=v;}}
 const minMint=uint(argWord(n.input,4));
 const receiver=n.sender;
 if(nonZero!==1||minMint===undefined||!receiver||receiver===zero)return;
 const val=parseVal(n.value);
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(ctx,n,l)||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(from===n.sender&&to===n.target&&v<=reqAmt)ins.push({log:l,token:l.emitter,amount:v});
  if(from===zero&&to===receiver&&v>=minMint)outs.push({log:l,token:l.emitter,amount:v});
 }
 if(outs.length!==1)return;
 const o=outs[0];
 if(o.token===zero)return;
 const priorIns=ins.filter(x=>x.log.idx<o.log.idx);
 if(val>0n){
  if(val!==reqAmt||priorIns.length!==0)return;
  return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
   tokenIn:zero,tokenOut:o.token,receiptIndices:String(o.log.idx),receiptRoles:['out'],
   evidence:'curve-add-liquidity',amountVenueInRaw:String(val),amountPayerInRaw:String(val),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
 }
 const chosenIns=priorIns.length===1?priorIns:priorIns.filter(x=>x.amount===reqAmt);
 if(chosenIns.length!==1)return;
 const i=chosenIns[0];
 if(i.token===o.token||i.token===zero||i.log.idx===o.log.idx)return;
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:i.token,tokenOut:o.token,receiptIndices:[i.log.idx,o.log.idx].join(','),receiptRoles:['in','out'],
  evidence:'curve-add-liquidity',amountVenueInRaw:String(i.amount),amountPayerInRaw:String(i.amount),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
}
