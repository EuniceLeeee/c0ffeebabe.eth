// Curve remove_liquidity_one_coin (0x07329bcd): single LP burn + single ERC-20 coin transfer out.
const selector='0x07329bcd';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const isSub=(o,n)=>o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+','));
function scope(ctx,n,l){
 const os=l&&ctx.owners.get(l);if(!os||!os.size)return null;
 const sub=[];let exclusive=true,otherSame=true;
 for(const o of os){if(isSub(o,n))sub.push(o);else{exclusive=false;if(o.selector!==selector||o.target!==n.target)otherSame=false;}}
 return sub.length?{log:l,sub,exclusive,otherSame}:null;
}
function pickOne(xs){
 if(xs.length===1)return xs[0];
 const ex=xs.filter(x=>x.exclusive);
 return ex.length===1&&xs.every(x=>x.exclusive||x.otherSame)?ex[0]:undefined;
}
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector||n.input?.length!==330||(n.value&&BigInt(n.value)!==0n))return;
 const burnAmt=uint(argWord(n.input,0)),coinIdx=uint(argWord(n.input,1)),minOut=uint(argWord(n.input,2));
 if(!burnAmt||coinIdx===undefined||coinIdx>7n||minOut===undefined)return;
 const flag=uint(argWord(n.input,3)),recvArg=addr(argWord(n.input,4));
 if((flag!==0n&&flag!==1n)||!recvArg)return;
 const recv=recvArg===zero?n.sender:recvArg;
 if(!recv||recv===zero||recv===n.target)return;
 const ins=[],outs=[],altOuts=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(to===zero&&v===burnAmt){const s=scope(ctx,n,l);if(s)ins.push({...s,token:l.emitter,amount:v});}
  else if(from===n.target&&to===recv&&l.emitter!==n.target){const s=scope(ctx,n,l);if(s)outs.push({...s,token:l.emitter,amount:v});}
  else if(flag===1n&&from!==zero&&to===recv&&l.emitter!==n.target){const s=scope(ctx,n,l);if(s)altOuts.push({...s,token:l.emitter,amount:v});}
 }
 const i=pickOne(ins);
 const outPool=pickOne(outs);
 const o=outPool??(flag===1n&&outs.length===0?pickOne(altOuts):undefined);
 if(!i||!o||i.token===o.token||o.amount<minOut)return;
 let placed=false;
 for(const io of i.sub){for(const oo of o.sub){if(ctx.model.canPlace(new Map([[i.log,io],[o.log,oo]]))){placed=true;break;}}if(placed)break;}
 if(!placed)return;
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:i.token,tokenOut:o.token,receiptIndices:[i.log.idx,o.log.idx].join(','),receiptRoles:['in','out'],
  evidence:'curve-remove-liquidity-one',amountVenueInRaw:String(i.amount),amountPayerInRaw:String(i.amount),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
}
