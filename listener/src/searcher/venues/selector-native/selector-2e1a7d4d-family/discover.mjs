// withdraw(uint256): supports WETH9/ERC20-burn native ETH unwrap (WETH/flETH -> 0x0) and Badger Sett vault redeem (share -> ERC20).
const selector='0x2e1a7d4d';
const withdrawalTopic='0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const parseVal=v=>typeof v==='string'&&/^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v)?BigInt(v):0n;
const inSubtree=(n,l)=>{const os=l&&n._ctxOwners?.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector)return;
 n._ctxOwners=ctx.owners;
 const amtArg=uint(argWord(n.input,0));
 if(!amtArg)return;

 const ethCalls=n.children.filter(ch=>ch.valid&&ch.kind==='call'&&ch.sender===n.target&&ch.target===n.sender&&parseVal(ch.value)===amtArg);

 // 1. WETH9-style unwrap: emits Withdrawal(address indexed src, uint256 wad) + child native ETH transfer to sender
 const wLogs=(ctx.byTopic.get(withdrawalTopic)??[]).filter(l=>
  l.emitter===n.target&&inSubtree(n,l)&&l.topics.length===2&&topicAddr(l.topics[1])===n.sender&&l.data?.length===66&&uint(word(l.data,0))===amtArg);
 if(wLogs.length===1&&ethCalls.length===1){
  const w=wLogs[0];
  return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
   tokenIn:n.target,tokenOut:zero,receiptIndices:String(w.idx),receiptRoles:['event'],
   evidence:'weth9-withdraw',amountVenueInRaw:String(amtArg),amountPayerInRaw:String(amtArg),amountPoolOutRaw:String(amtArg),amountReceivedOutRaw:String(amtArg)};
 }

 // 2. Vault share burn + underlying ERC20 payout (e.g. Badger Sett) OR ERC20 burn + child native ETH payout (e.g. flETH)
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(n,l)||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(l.emitter===n.target&&from===n.sender&&to===zero&&v===amtArg)ins.push({log:l,token:n.target,amount:v});
  if(l.emitter!==n.target&&to===n.sender)outs.push({log:l,token:l.emitter,amount:v});
 }
 if(ins.length===1&&outs.length===0&&ethCalls.length===1){
  const i=ins[0];
  return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
   tokenIn:n.target,tokenOut:zero,receiptIndices:String(i.log.idx),receiptRoles:['in'],
   evidence:'erc20-native-withdraw',amountVenueInRaw:String(amtArg),amountPayerInRaw:String(amtArg),amountPoolOutRaw:String(amtArg),amountReceivedOutRaw:String(amtArg)};
 }
 if(ins.length!==1||outs.length!==1)return;
 const i=ins[0],o=outs[0];
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:n.target,tokenOut:o.token,receiptIndices:[i.log.idx,o.log.idx].join(','),receiptRoles:['in','out'],
  evidence:'sett-withdraw',amountVenueInRaw:String(i.amount),amountPayerInRaw:String(i.amount),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
}
