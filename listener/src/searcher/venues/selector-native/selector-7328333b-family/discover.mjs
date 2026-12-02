// Curve CryptoSwap add_liquidity (0x7328333b): single ERC-20 or native ETH coin in + LP token mint out.
const selector='0x7328333b';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const zero='0x0000000000000000000000000000000000000000',weth='0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[0-9a-f]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const parseVal=v=>typeof v==='string'&&/^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v)?BigInt(v):0n;
const inSubtree=(ctx,n,l)=>{const os=l&&ctx.owners?.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector||typeof n.input!=='string'||n.input.length!==10+5*64)return;
 let reqAmt=0n,nonZero=0;
 for(let k=0;k<2;k++){const v=uint(argWord(n.input,k));if(v===undefined)return;if(v>0n){nonZero++;reqAmt=v;}}
 const minMint=uint(argWord(n.input,2)),useEth=uint(argWord(n.input,3)),recvArg=addr(argWord(n.input,4));
 if(nonZero!==1||minMint===undefined||(useEth!==0n&&useEth!==1n)||!n.sender||n.sender===zero||recvArg===null)return;
 const receiver=recvArg===zero?n.sender:recvArg;
 const val=parseVal(n.value);
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(ctx,n,l)||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(from===n.sender&&to===n.target&&v<=reqAmt&&!(val===reqAmt&&l.emitter===weth))ins.push({log:l,token:l.emitter,amount:v});
  if(from===zero&&to===receiver&&v>=minMint&&!(val===reqAmt&&l.emitter===weth&&to===n.target))outs.push({log:l,token:l.emitter,amount:v});
 }
 if(outs.length!==1)return;
 const o=outs[0];
 if(o.token===zero)return;
 if(n.output&&n.output!=='0x'&&(n.output.length!==66||uint(word(n.output,0))!==o.amount))return;
 if(val===reqAmt&&useEth===1n&&ins.length===0){
  return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
   tokenIn:zero,tokenOut:o.token,receiptIndices:String(o.log.idx),receiptRoles:['out'],
   evidence:'curve-crypto-add-liquidity-native',amountVenueInRaw:String(reqAmt),amountPayerInRaw:String(reqAmt),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
 }
 if(val!==0n||ins.length!==1)return;
 const i=ins[0];
 if(i.token===o.token||i.token===zero||i.log.idx===o.log.idx)return;
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:i.token,tokenOut:o.token,receiptIndices:[i.log.idx,o.log.idx].join(','),receiptRoles:['in','out'],
  evidence:'curve-crypto-add-liquidity',amountVenueInRaw:String(i.amount),amountPayerInRaw:String(i.amount),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
}
