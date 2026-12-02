// ERC4626 withdraw: Withdraw event + share burn (vault or external share custodian) + asset transfer out (direct or external liquidity custody).
const selector='0xb460af94',eventTopic0='0xfbde797d201c681b91056529119e0b02407c7bb96a4a2c75c01fc9667232c8db';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const inSubtree=(n,l)=>{if(!n._ctxOwners)return true;const os=l&&n._ctxOwners.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector)return;
 n._ctxOwners=ctx.owners;
 const ev=ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===4&&l.data?.length===2+2*64);
 if(!ev)return;
 const receiver=topicAddr(ev.topics[2]),owner=topicAddr(ev.topics[3]);
 const assets=uint(word(ev.data,0)),shares=uint(word(ev.data,1));
 if(!assets||!shares)return;
 const selfBurns=[],custBurns=[],directOuts=[],recvOuts=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(n,l)||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(to===zero&&v===shares){
   if(l.emitter===n.target)selfBurns.push({log:l,token:n.target,amount:v});
   else if(owner&&from===owner)custBurns.push({log:l,token:l.emitter,amount:v});
  }
  if(l.emitter!==n.target&&to!==zero&&v===assets){
   if(from===n.target)directOuts.push({log:l,token:l.emitter,amount:v});
   else if(receiver&&to===receiver&&from!==owner)recvOuts.push({log:l,token:l.emitter,amount:v});
  }
 }
 const i=selfBurns.length===1?selfBurns[0]:(selfBurns.length===0&&custBurns.length===1?custBurns[0]:null);
 if(!i)return;
 const filtDirect=directOuts.filter(x=>x.token!==i.token);
 const filtRecv=recvOuts.filter(x=>x.token!==i.token);
 const o=filtDirect.length===1?filtDirect[0]:(filtDirect.length===0&&filtRecv.length===1?filtRecv[0]:null);
 if(!o)return;
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:i.token,tokenOut:o.token,receiptIndices:[i.log.idx,o.log.idx,ev.idx].join(','),receiptRoles:['in','out','event'],
  evidence:'erc4626-withdraw',amountVenueInRaw:String(i.amount),amountPayerInRaw:String(i.amount),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
}
