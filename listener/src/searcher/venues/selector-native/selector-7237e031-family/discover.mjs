// Uniswap V1 tokenToEthTransferInput: EthPurchase event + ERC20 input transfer + native ETH recipient call.
const selector='0x7237e031',eventTopic0='0x7f4091b46c33e918a0f3aa42307641d17bb67029427a5369e54b353984238705';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000',weth='0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const parseVal=v=>typeof v==='string'&&/^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v)?BigInt(v):0n;
const inSubtree=(ctx,n,l)=>{const os=l&&ctx.owners?.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector)return;
 const ev=ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===4&&l.data==='0x');
 if(!ev)return;
 const tokensSold=uint(ev.topics[2]?.slice(2)),ethBought=uint(ev.topics[3]?.slice(2));
 if(!tokensSold||!ethBought)return;
 const ins=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(ctx,n,l)||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(to===n.target&&v===tokensSold&&l.emitter!==weth)ins.push({log:l,token:l.emitter,amount:v});
 }
 if(ins.length!==1)return;
 const ethOuts=(n.children??[]).filter(ch=>ch.valid&&ch.kind==='call'&&ch.sender===n.target&&ch.target!==n.target&&ch.target!==zero&&parseVal(ch.value)===ethBought);
 if(ethOuts.length!==1)return;
 const i=ins[0];
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:i.token,tokenOut:zero,receiptIndices:[i.log.idx,ev.idx].join(','),receiptRoles:['in','event'],
  evidence:'univ1-eth-purchase-transfer',amountVenueInRaw:String(tokensSold),amountPayerInRaw:String(tokensSold),amountPoolOutRaw:String(ethBought),amountReceivedOutRaw:String(ethBought)};
}
