// GMX V1 / Few Vault spot swap (0x93316212): prepaid tokenIn Transfer + child tokenOut Transfer + Vault Swap event.
const selector='0x93316212',eventTopic0='0x0874b2d545cb271cdbda4e093020c452328b24af12382ed62c4d00f5c26709db';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[0-9a-f]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const inSubtree=(ctx,n,l)=>{const os=l&&ctx.owners?.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector||typeof n.input!=='string'||n.input.length!==10+3*64)return;
 const tokIn=addr(argWord(n.input,0)),tokOut=addr(argWord(n.input,1)),receiver=addr(argWord(n.input,2));
 if(!tokIn||!tokOut||!receiver||tokIn===zero||tokOut===zero||receiver===zero||tokIn===tokOut)return;
 const ev=ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===1&&l.data?.length===2+7*64&&
  addr(word(l.data,0))===receiver&&addr(word(l.data,1))===tokIn&&addr(word(l.data,2))===tokOut);
 if(!ev)return;
 const amtIn=uint(word(ev.data,3)),amtOut=uint(word(ev.data,5));
 if(!amtIn||!amtOut)return;
 if(n.output&&n.output!=='0x'&&(n.output.length!==66||uint(word(n.output,0))!==amtOut))return;
 let prevIdx=-1;
 for(const l of ctx.byTopic.get(eventTopic0)??[])if(l.emitter===n.target&&l.idx<ev.idx&&l.idx>prevIdx)prevIdx=l.idx;
 const outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(ctx,n,l)||l.idx<=prevIdx||l.idx>=ev.idx||l.emitter!==tokOut||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(from===n.target&&to===receiver&&from!==to&&v===amtOut)outs.push({log:l,token:tokOut,amount:v});
 }
 if(outs.length!==1)return;
 const o=outs[0];
 const ins=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(l.idx<=prevIdx||l.idx>=o.log.idx||l.emitter!==tokIn||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(from&&from!==zero&&from!==n.target&&to===n.target&&v===amtIn)ins.push({log:l,token:tokIn,amount:v});
 }
 if(ins.length!==1)return;
 const i=ins[0];
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:tokIn,tokenOut:tokOut,receiptIndices:[i.log.idx,o.log.idx,ev.idx].join(','),receiptRoles:['in','out','event'],
  evidence:'vault-spot-prepaid-swap',amountVenueInRaw:String(i.amount),amountPayerInRaw:String(i.amount),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
}
