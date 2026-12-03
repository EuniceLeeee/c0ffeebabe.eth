// Zero1 Curve sell: curve event + ERC20 input/output settlement.
const selector='0xd04c6983',eventTopic0='0x483f8aec0fd892ac72ad1ba8d0e9c9e73db59c12d263fd71de480b5b3deeae3c';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000',weth='0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const inSubtree=(n,l)=>{const os=l&&n._ctxOwners?.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector)return;
 n._ctxOwners=ctx.owners;
 const ev=ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===2&&(l.data?.length===2+3*64||l.data?.length===2+4*64));
 if(!ev)return;
 const amtIn=uint(word(ev.data,0)),amtOut=uint(word(ev.data,1));
 if(!amtIn||!amtOut)return;
 const recArg=addr(argWord(n.input,2));
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(n,l)||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(from===n.sender&&(to===n.target||to===zero)&&v===amtIn)ins.push({log:l,token:l.emitter,amount:v});
  if((from===n.target||from===zero||(recArg&&recArg!==zero&&to===recArg))&&to!==n.target&&to!==zero&&v===amtOut)outs.push({log:l,token:l.emitter,amount:v,from});
 }
 if(ins.length!==1||outs.length!==1||ins[0].token===outs[0].token)return;
 const i=ins[0],o=outs[0];
 const delegatedOut=o.from!==n.target&&o.from!==zero;
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:i.token,tokenOut:o.token,receiptIndices:(delegatedOut?[i.log.idx,ev.idx]:[i.log.idx,o.log.idx,ev.idx]).join(','),receiptRoles:delegatedOut?['in','event']:['in','out','event'],
  evidence:'zero1-curve-sell',amountVenueInRaw:String(i.amount),amountPayerInRaw:String(i.amount),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
}
