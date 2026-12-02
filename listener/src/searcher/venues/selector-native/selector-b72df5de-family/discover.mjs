// Curve NG add_liquidity (0xb72df5de): single ERC-20 coin transfer in + pool LP mint out.
const selector='0xb72df5de',eventTopic0='0x189c623b666b1b45b83d7178f39b8c087cb09774317ca2f53c2d3c3726f222a2',transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const inSubtree=(ctx,n,l)=>{const os=l&&ctx.owners?.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector||!n.sender||n.sender===zero)return;
 let reqAmt,minMint;
 if(typeof n.input==='string'&&n.input.length>=10+4*64){
  const offBytes=uint(argWord(n.input,0));
  minMint=uint(argWord(n.input,1));
  if(offBytes===undefined||offBytes<64n||offBytes%32n!==0n||offBytes>4096n||minMint===undefined)return;
  const lenIdx=Number(offBytes/32n),arrLenBig=uint(argWord(n.input,lenIdx));
  if(arrLenBig===undefined||arrLenBig<2n||arrLenBig>8n)return;
  const arrLen=Number(arrLenBig);
  if(n.input.length<10+(lenIdx+1+arrLen)*64)return;
  let nonZero=0;
  for(let k=0;k<arrLen;k++){const v=uint(argWord(n.input,lenIdx+1+k));if(v===undefined)return;if(v>0n){nonZero++;reqAmt=v;}}
  if(nonZero!==1)return;
 }
 const ev=ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===n.target&&l.topics.length===2);
 if(!ev)return;
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(ctx,n,l)||l.idx>=ev.idx||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(from===n.sender&&to===n.target&&(reqAmt===undefined||v<=reqAmt))ins.push({log:l,token:l.emitter,amount:v});
  if(from===zero&&to===n.sender&&l.emitter===n.target&&(minMint===undefined||v>=minMint))outs.push({log:l,token:l.emitter,amount:v});
 }
 if(outs.length!==1)return;
 const o=outs[0];
 const priorIns=ins.filter(x=>x.log.idx<o.log.idx);
 const chosenIns=priorIns.length===1?priorIns:reqAmt!==undefined?priorIns.filter(x=>x.amount===reqAmt):[];
 if(chosenIns.length!==1)return;
 const i=chosenIns[0];
 if(i.token===o.token||i.token===zero||o.token===zero)return;
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:i.token,tokenOut:n.target,receiptIndices:[i.log.idx,o.log.idx,ev.idx].join(','),receiptRoles:['in','out','event'],
  evidence:'curve-add-liquidity',amountVenueInRaw:String(i.amount),amountPayerInRaw:String(i.amount),amountPoolOutRaw:String(o.amount),amountReceivedOutRaw:String(o.amount)};
}
