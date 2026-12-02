// Mooniswap swapFor: Swapped event + ERC20 or native ETH settlement.
const selector='0xe331d039',eventTopic0='0xbd99c6719f088aa0abd9e7b7a4a635d1f931601e9f304b538dc42be25d8c65c6';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const parseVal=v=>typeof v==='string'&&/^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v)?BigInt(v):0n;
const inSubtree=(ctx,n,l)=>{const os=l&&ctx.owners?.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
const isSub=(p,c)=>c===p||(p===''?c!=='':c.startsWith(p+','));
const close=(a,b)=>a>=b?a-b<=2n:b-a<=2n;
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector)return;
 const ev=ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===4&&l.data?.length===2+6*64);
 if(!ev)return;
 const srcTok=topicAddr(ev.topics[3]),dstTok=addr(word(ev.data,0)),amtIn=uint(word(ev.data,1)),amtOut=uint(word(ev.data,2));
 if(!srcTok||!dstTok||srcTok===dstTok||!amtIn||!amtOut)return;
 const val=parseVal(n.value);
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(ctx,n,l)||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(srcTok!==zero&&l.emitter===srcTok&&to===n.target&&close(v,amtIn))ins.push({log:l,token:srcTok,amount:v});
  if(dstTok!==zero&&l.emitter===dstTok&&from===n.target&&close(v,amtOut))outs.push({log:l,token:dstTok,amount:v});
 }
 const ids=[],roles=[];
 let inRaw=amtIn,outRaw=amtOut;
 if(srcTok===zero){
  if(val!==amtIn)return;
 }else{
  if(ins.length!==1)return;
  inRaw=ins[0].amount;
  ids.push(ins[0].log.idx);roles.push('in');
 }
 if(dstTok===zero){
  if(val!==0n&&srcTok!==zero)return;
  const ethOutOk=ctx.nodes.some(x=>x.valid&&x.kind==='call'&&isSub(n.path,x.path)&&x.sender===n.target&&x.target!==n.target&&parseVal(x.value)+2n>=amtOut);
  if(!ethOutOk)return;
 }else{
  if(outs.length!==1)return;
  outRaw=outs[0].amount;
  ids.push(outs[0].log.idx);roles.push('out');
 }
 ids.push(ev.idx);roles.push('event');
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:srcTok,tokenOut:dstTok,receiptIndices:ids.join(','),receiptRoles:roles,
  evidence:'mooniswap-swapped',amountVenueInRaw:String(inRaw),amountPayerInRaw:String(inRaw),amountPoolOutRaw:String(outRaw),amountReceivedOutRaw:String(outRaw)};
}
