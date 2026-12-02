// YieldBasis LT withdraw with receiver (0x0ad58d2f): Withdraw event + share burn + asset transfer out.
const selector='0x0ad58d2f',eventTopic0='0xfbde797d201c681b91056529119e0b02407c7bb96a4a2c75c01fc9667232c8db';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const zero='0x0000000000000000000000000000000000000000',crvUsd='0xf939e0a03fb07f59a73314e73794be0e57ac1b4e';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[0-9a-f]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const inSubtree=(ctx,n,l)=>{const os=l&&ctx.owners?.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector||typeof n.input!=='string'||n.input.length!==10+3*64)return;
 const sharesArg=uint(argWord(n.input,0)),minAssets=uint(argWord(n.input,1)),receiver=addr(argWord(n.input,2));
 if(!sharesArg||minAssets===undefined||!n.sender||n.sender===zero||!receiver||receiver===zero||n.target===crvUsd)return;
 const ev=ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===4&&l.data?.length===2+2*64&&
  topicAddr(l.topics[1])===n.sender&&topicAddr(l.topics[2])===receiver&&topicAddr(l.topics[3])===n.sender);
 if(!ev)return;
 const assets=uint(word(ev.data,0)),shares=uint(word(ev.data,1));
 if(shares!==sharesArg||!assets||assets<minAssets)return;
 if(n.output&&n.output!=='0x'&&(n.output.length!==66||uint(word(n.output,0))!==assets))return;
 let prevIdx=-1;
 for(const l of ctx.byTopic.get(eventTopic0)??[])if(l.emitter===n.target&&l.idx<ev.idx&&l.idx>prevIdx)prevIdx=l.idx;
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(ctx,n,l)||l.idx<=prevIdx||l.idx>=ev.idx||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(l.emitter===n.target&&from===n.sender&&to===zero&&v===shares)ins.push({log:l,token:n.target,amount:v});
  if(l.emitter!==n.target&&l.emitter!==crvUsd&&from===n.target&&to===receiver&&v===assets)outs.push({log:l,token:l.emitter,amount:v});
 }
 if(ins.length!==1||outs.length!==1)return;
 const i=ins[0],o=outs[0];
 if(i.token===o.token||o.token===zero||i.log.idx===o.log.idx)return;
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:n.target,tokenOut:o.token,receiptIndices:[i.log.idx,o.log.idx,ev.idx].join(','),receiptRoles:['in','out','event'],
  evidence:'yieldbasis-lt-withdraw-receiver',amountVenueInRaw:String(i.amount),amountPayerInRaw:String(i.amount),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
}
