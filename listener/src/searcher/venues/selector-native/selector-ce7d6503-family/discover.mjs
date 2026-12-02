// Curve TricryptoNG / TwoCryptoNG / CryptoSwap exchange(uint256,uint256,uint256,uint256,bool,address).
const selector='0xce7d6503';
const topic6='0x143f1f8e861fbdeddd5b46e844b7d3ac7b86a122f36e8c463859ee6811b1f29c';
const topic4='0xb2e76ae99761dc136e598d4a629bb347eccb9532a5f8bbd72e18467c3c34cc98';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const zero='0x0000000000000000000000000000000000000000',weth='0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const parseVal=v=>typeof v==='string'&&/^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v)?BigInt(v):0n;
const inSubtree=(ctx,n,l)=>{const os=l&&ctx.owners.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
const isSub=(p,c)=>c===p||(p===''?c!=='':c.startsWith(p+','));
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector)return;
 const ev6=ctx.uniqueLog(n,topic6,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===2&&l.data?.length===2+6*64);
 const ev4=!ev6?ctx.uniqueLog(n,topic4,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===2&&l.data?.length===2+4*64):undefined;
 const ev=ev6??ev4;
 if(!ev)return;
 const soldId=uint(word(ev.data,0)),amountIn=uint(word(ev.data,1)),boughtId=uint(word(ev.data,2)),amountOut=uint(word(ev.data,3));
 if(soldId===undefined||boughtId===undefined||soldId===boughtId||soldId>=8n||boughtId>=8n||!amountIn||!amountOut)return;
 const val=parseVal(n.value);
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(ctx,n,l)||l.idx>=ev.idx||l.topics.length!==3||l.data?.length!==66||l.emitter===zero)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||from===zero||to===zero||!v)continue;
  if(to===n.target&&v===amountIn&&!(val===amountIn&&l.emitter===weth))ins.push({log:l,token:l.emitter,amount:v});
  if(from===n.target&&v===amountOut)outs.push({log:l,token:l.emitter,amount:v});
 }
 let tokIn,tokOut;
 const ids=[],roles=[];
 if(val===amountIn&&ins.length===0){tokIn=zero;}
 else if(val===0n&&ins.length===1){tokIn=ins[0].token;ids.push(ins[0].log.idx);roles.push('in');}
 else return;
 if(outs.length===1){tokOut=outs[0].token;ids.push(outs[0].log.idx);roles.push('out');}
 else if(outs.length===0&&tokIn!==zero){
  const ethOutOk=ctx.nodes.some(ch=>ch.valid&&ch.kind==='call'&&isSub(n.path,ch.path)&&ch.sender===n.target&&ch.target!==n.target&&ch.target!==zero&&ch.target!==weth&&parseVal(ch.value)===amountOut);
  if(!ethOutOk)return;
  tokOut=zero;
 }else return;
 if(tokIn===tokOut)return;
 ids.push(ev.idx);roles.push('event');
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:tokIn,tokenOut:tokOut,receiptIndices:ids.join(','),receiptRoles:roles,
  evidence:'curve-crypto-exchange-receiver',amountVenueInRaw:String(amountIn),amountPayerInRaw:String(amountIn),amountPoolOutRaw:String(amountOut),amountReceivedOutRaw:String(amountOut)};
}
