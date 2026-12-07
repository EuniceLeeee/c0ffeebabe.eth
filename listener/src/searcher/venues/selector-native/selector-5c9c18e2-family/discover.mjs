// CurveRouterNG (v1.1 & v1.2) multi-hop exchange(address[11],uint256[5][5],uint256,uint256,address[5]) discovery.
const selector='0x5c9c18e2';
const eventTopic0='0x56d0661e240dfb199ef196e16e6f42473990366314f0226ac978f7be3cd9ee83';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const canonicalRouters=new Set([
 '0x45312ea0eff7e09c83cbe249fa1d7598c4c8cd4e',
 '0x16c6521dff6bab339122a0fe25a9116693265353',
]);
const zero='0x0000000000000000000000000000000000000000';
const ethSentinel='0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const word=(d,i)=>d?.slice(i*64,(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[0-9a-f]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/i.test(t)?addr(t.slice(2).toLowerCase()):null;
const parseVal=v=>typeof v==='string'&&/^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v)?BigInt(v):0n;
const isSub=(p,c)=>c===p||(p===''?c!=='':c.startsWith(p+','));
const normTok=a=>a===ethSentinel?zero:a;

export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector)return;
 if(!canonicalRouters.has(n.target))return;
 if(typeof n.input!=='string'||n.input.length!==10+43*64||!/^0x[0-9a-f]+$/i.test(n.input))return;
 const body=n.input.slice(10).toLowerCase();

 const route=new Array(11);
 for(let i=0;i<11;i++){
  const a=addr(word(body,i));
  if(!a)return;
  route[i]=a;
 }
 const swapParams=new Array(5);
 for(let k=0;k<5;k++){
  const row=new Array(5);
  for(let j=0;j<5;j++){
   const v=uint(word(body,11+k*5+j));
   if(v===undefined)return;
   row[j]=v;
  }
  swapParams[k]=row;
 }
 const exactAmtIn=uint(word(body,36));
 const minAmtOut=uint(word(body,37));
 if(!exactAmtIn||minAmtOut===undefined)return;
 const pools=new Array(5);
 for(let k=0;k<5;k++){
  const a=addr(word(body,38+k));
  if(!a)return;
  pools[k]=a;
 }

 if(route[0]===zero)return;
 let hopCount=0,ended=false;
 for(let k=0;k<5;k++){
  const pool=route[2*k+1],tok=route[2*k+2];
  if(ended){
   if(pool!==zero||tok!==zero)return;
  }else if(pool===zero){
   if(tok!==zero)return;
   ended=true;
  }else{
   if(pool===ethSentinel||tok===zero)return;
   hopCount++;
  }
 }
 // Restrict to multi-hop composite routes (2..5 hops) so 1-hop calls never duplicate single-pool Curve adapters.
 if(hopCount<2||hopCount>5)return;

 for(let k=0;k<5;k++){
  const row=swapParams[k];
  if(k<hopCount){
   if(row.some(v=>v>=64n)||row[2]<1n||row[2]>15n)return;
  }else{
   if(row.some(v=>v!==0n)||pools[k]!==zero)return;
  }
 }

 const tokenIn=normTok(route[0]),tokenOut=normTok(route[2*hopCount]);
 if(tokenIn===tokenOut)return;

 const ev=ctx.uniqueLog(n,eventTopic0,(f,l)=>{
  if(f!==n)return false;
  if(l.emitter!==n.target||l.topics.length!==3||l.data?.length!==2+43*64)return false;
  if(topicAddr(l.topics[1])!==n.sender||topicAddr(l.topics[2])!==n.sender)return false;
  return true;
 });
 if(!ev)return;

 const evBody=ev.data.slice(2).toLowerCase();
 if(evBody.slice(0,36*64)!==body.slice(0,36*64))return;
 if(evBody.slice(36*64,41*64)!==body.slice(38*64,43*64))return;
 const inAmt=uint(word(evBody,41)),outAmt=uint(word(evBody,42));
 if(inAmt!==exactAmtIn||!outAmt||outAmt<minAmtOut)return;
 if(n.output&&n.output!=='0x'){
  if(n.output.length!==66||!/^0x[0-9a-f]+$/i.test(n.output))return;
  if(uint(n.output.slice(2).toLowerCase())!==outAmt)return;
 }

 const nativeIn=tokenIn===zero,nativeOut=tokenOut===zero;
 const val=parseVal(n.value);
 const inSubtree=l=>{const os=ctx.owners?.get(l);if(!os)return false;for(const o of os)if(isSub(n.path,o.path))return true;return false;};
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(l)||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(l.data.slice(2).toLowerCase());
  if(!from||!to||from===to||!v)continue;
  if(!nativeIn&&l.emitter===tokenIn&&from===n.sender&&to===n.target&&v===inAmt)ins.push(l);
  if(!nativeOut&&l.emitter===tokenOut&&from===n.target&&to===n.sender&&v===outAmt)outs.push(l);
 }

 const ids=[],roles=[],seen=new Set();
 const push=(log,role)=>{if(!log||seen.has(log.idx))return false;seen.add(log.idx);ids.push(log.idx);roles.push(role);return true;};
 if(nativeIn){
  if(val!==inAmt)return;
 }else{
  if(val!==0n||ins.length!==1)return;
  if(!push(ins[0],'in'))return;
 }
 if(nativeOut){
  const ethOutOk=ctx.nodes.some(x=>x.valid&&x.kind==='call'&&isSub(n.path,x.path)&&x.sender===n.target&&x.target===n.sender&&parseVal(x.value)>=outAmt);
  if(!ethOutOk)return;
 }else{
  if(outs.length!==1)return;
  if(!push(outs[0],'out'))return;
 }
 if(!push(ev,'event'))return;

 const preimageHex=body.slice(0,36*64)+body.slice(38*64,43*64);
 const poolId=ctx.hex.keccakHex(preimageHex);
 const hookData='0x'+preimageHex;
 return {
  selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId,innerSwapPath:null,
  tokenIn,tokenOut,hookData,receiptIndices:ids.join(','),receiptRoles:roles,
  evidence:'curve-router-ng-multihop-exchange',amountVenueInRaw:String(inAmt),amountPayerInRaw:String(inAmt),
  amountPoolOutRaw:String(outAmt),amountReceivedOutRaw:String(outAmt),
 };
}
