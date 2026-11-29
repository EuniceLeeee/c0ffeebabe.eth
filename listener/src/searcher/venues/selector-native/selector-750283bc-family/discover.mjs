// Balancer V3 Router single exact-in swap: Vault Swap event + Permit2/Vault ERC20 settlement.
const selector='0x750283bc',eventTopic0='0x0874b2d545cb271cdbda4e093020c452328b24af12382ed62c4d00f5c26709db';
const router='0xae563e3f8219521950555f5962419c8919758ea2',vault='0xba1333333333a1ba1108e8412f11850a5c319ba9';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const isSub=(p,c)=>c===p||(p===''?c!=='':c.startsWith(p+','));
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector||n.target!==router)return;
 const poolWord=argWord(n.input,0),poolAddr=addr(poolWord),tokIn=addr(argWord(n.input,1)),tokOut=addr(argWord(n.input,2));
 const exactAmtIn=uint(argWord(n.input,3)),minAmtOut=uint(argWord(n.input,4)),wethIsEth=uint(argWord(n.input,6));
 const userOff=uint(argWord(n.input,7));
 if(!poolWord||!poolAddr||poolAddr===zero||!tokIn||!tokOut||tokIn===zero||tokOut===zero||tokIn===tokOut)return;
 if(!exactAmtIn||exactAmtIn>=(1n<<160n)||minAmtOut===undefined||wethIsEth!==0n||userOff===undefined||userOff<256n||userOff%32n!==0n)return;
 const userLen=uint(argWord(n.input,Number(userOff/32n)));
 if(userLen!==0n)return;
 const poolId='0x'+poolWord;
 const inSubtree=l=>{const os=ctx.owners?.get(l);if(!os)return false;for(const o of os)if(isSub(n.path,o.path))return true;return false;};
 const evs=(ctx.byTopic.get(eventTopic0)??[]).filter(l=>inSubtree(l)&&l.emitter===vault&&l.topics.length===4&&l.data?.length===2+4*64&&
  l.topics[1]?.toLowerCase()===poolId&&topicAddr(l.topics[2])===tokIn&&topicAddr(l.topics[3])===tokOut);
 if(evs.length!==1)return;
 const ev=evs[0],amtIn=uint(word(ev.data,0)),amtOut=uint(word(ev.data,1));
 if(amtIn!==exactAmtIn||!amtOut||amtOut<minAmtOut)return;
 if(n.output&&n.output!=='0x'&&(n.output.length!==66||uint(word(n.output,0))!==amtOut))return;
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(l)||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(l.emitter===tokIn&&to===vault&&v===amtIn)ins.push({log:l,token:tokIn,amount:v});
  if(l.emitter===tokOut&&from===vault&&v===amtOut)outs.push({log:l,token:tokOut,amount:v});
 }
 if(ins.length!==1||outs.length!==1)return;
 const i=ins[0],o=outs[0];
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId,innerSwapPath:null,
  tokenIn:tokIn,tokenOut:tokOut,receiptIndices:[i.log.idx,o.log.idx].join(','),receiptRoles:['in','out'],
  evidence:'balancer-v3-router-swap',amountVenueInRaw:String(amtIn),amountPayerInRaw:String(amtIn),amountPoolOutRaw:String(amtOut),amountReceivedOutRaw:String(amtOut)};
}
