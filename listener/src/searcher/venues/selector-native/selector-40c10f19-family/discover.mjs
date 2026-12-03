// mint(address,uint256): GoldX, infiniFi Gateway, USDte, and Ichi oneFUSE permissionless 1-in-1-out mint conversions.
const selector='0x40c10f19';
const goldx='0x355c665e101b9da58704a8fddb5feef210ef20c0',paxg='0x45804880de22913dafe09f4980848ece6ecbaf78';
const infinifiGw='0x3f04b65ddbd87f9ce0a2e7eb24d80e7fb87625b5',usdc='0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',iusd='0x48f9e38f3070ad8945dfeae3fa70987722e3d89c';
const usdte='0x6c306fcdc56e172f8d7f6d0ce6c8d14fface23ea',usdt='0xdac17f958d2ee523a2206206994597c13d831ec7';
const onefuse='0xbbce03b2e7f53cadca93251ca4c928af01db6404';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const inSubtree=(n,l)=>{if(!n._ctxOwners)return true;const os=l&&n._ctxOwners.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector)return;
 const isGoldx=n.target===goldx,isInfinifi=n.target===infinifiGw,isUsdte=n.target===usdte,isOnefuse=n.target===onefuse;
 if(!isGoldx&&!isInfinifi&&!isUsdte&&!isOnefuse)return;
 n._ctxOwners=ctx.owners;
 const addrArg0=addr(argWord(n.input,0)),amtArg=uint(argWord(n.input,1));
 if(!addrArg0||addrArg0===zero||!amtArg)return;
 let wantIn,wantOut,wantRecv,evidence;
 if(isGoldx||isInfinifi){
  wantIn=isGoldx?paxg:usdc;wantOut=isGoldx?goldx:iusd;wantRecv=addrArg0;evidence=isGoldx?'goldx-mint':'infinifi-mint';
 }else{
  wantIn=isUsdte?usdt:usdc;wantOut=n.target;wantRecv=n.sender;evidence=isUsdte?'usdte-mint':'onefuse-mint';
  if(addrArg0!==wantIn)return;
 }
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(n,l)||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(l.emitter===wantIn&&from===n.sender)ins.push({log:l,token:wantIn,amount:v});
  if(l.emitter===wantOut&&from===zero&&to===wantRecv)outs.push({log:l,token:wantOut,amount:v});
 }
 if(ins.length!==1||outs.length!==1)return;
 const i=ins[0],o=outs[0];
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:wantIn,tokenOut:wantOut,receiptIndices:[i.log.idx,o.log.idx].join(','),receiptRoles:['in','out'],
  evidence,amountVenueInRaw:String(i.amount),amountPayerInRaw:String(i.amount),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
}
