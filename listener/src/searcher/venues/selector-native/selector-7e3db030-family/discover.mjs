// Curve StableSwap-NG exchange_received (0x7e3db030): prepaid input transfer + TokenExchange + payout transfer.
// On Curve StableSwap-NG, exchange_received(i, j, _dx, _min_dy) computes actual received input via
// balanceOf(self) - stored_balances[i] and asserts dx_received >= _dx (so callers may pass _dx <= dx_received,
// including zero-byte-compressed _dx or 0).
const abiAddress=w=>/^0{24}[0-9a-f]{40}$/.test(w)&&!/^0+$/.test(w)?'0x'+w.slice(24):null;
const topicAddress=t=>typeof t==='string'&&t.startsWith('0x')?abiAddress(t.slice(2)):null;
function words(data,start,n){
 if(typeof data!=='string'||!/^0x[0-9a-f]*$/.test(data)||data.length!==start+n*64)return;
 return Array.from({length:n},(_,i)=>data.slice(start+i*64,start+(i+1)*64));
}
const uint=w=>BigInt('0x'+w);
const sub=(n,p)=>p&&((p.path===''&&n.path!=='')||n.path.startsWith(p.path+','));
const one=a=>a.length===1?a[0]:undefined;
function payment(f,c){
 if(f.kind!=='call'||!f.valid)return;
 const x=f.selector===c.sendSelector?words(f.input,10,2):f.selector===c.pullSelector?words(f.input,10,3):null;
 if(!x)return;
 return {from:f.selector===c.sendSelector?f.sender:abiAddress(x[0]),to:abiAddress(x.at(-2)),amount:x.at(-1)};
}
function transferReceipt(c,f,l){
 if(f.kind!=='call'||(f.selector!==c.sendSelector&&f.selector!==c.pullSelector))return;
 const p=payment(f,c);
 return !!p&&l.emitter===f.target&&l.topics.length===3&&l.topics[0]===c.transferTopic&&
  p.from===topicAddress(l.topics[1])&&p.to===topicAddress(l.topics[2])&&
  p.from!==p.to&&l.data==='0x'+p.amount;
}
function approvalReceipt(a,f,l){
 if(!a||f.kind!=='call'||f.selector!==a.callSelector)return;
 const x=words(f.input,10,2);
 return !!x&&l.emitter===f.target&&l.topics.length===3&&l.topics[0]===a.eventTopic0&&
  f.sender===topicAddress(l.topics[1])&&abiAddress(x[0])===topicAddress(l.topics[2])&&l.data==='0x'+x[1];
}
function orderedTokenRecords(c,ctx,target){
 const a=c.allowance;
 if(!a)return;
 const records=[...(ctx.byTopic.get(c.transferTopic)??[]),...(ctx.byTopic.get(a.eventTopic0)??[])]
  .filter(l=>l.emitter===target).sort((x,y)=>x.idx-y.idx);
 const calls=ctx.nodes.filter(n=>n.valid&&n.kind==='call'&&n.target===target&&
  (n.selector===a.callSelector||n.selector===c.sendSelector||n.selector===c.pullSelector));
 if(records.length!==calls.length)return;
 const known=new Set(calls),bindings=new Map();
 for(let j=0;j<calls.length;j++){
  const n=calls[j],l=records[j],owners=ctx.owners.get(l);
  if(!owners?.has(n)||Array.from(owners).some(o=>!known.has(o)))return;
  for(let p=n.parent;p;p=p.parent)if(known.has(p))return;
  if(n.selector===a.callSelector?!approvalReceipt(a,n,l):!transferReceipt(c,n,l))return;
  bindings.set(l,n);
 }
 if(ctx.model.canPlace(bindings))return new Map(Array.from(bindings,([l,n])=>[n,l]));
}
function settlement(c,f,l){
 if(f.kind!=='call'||f.selector!==c.callSelector)return;
 const a=words(f.input,10,4),e=words(l.data,2,4),y=words(f.output,2,1);
 return !!(a&&e&&y&&l.emitter===f.target&&l.topics[0]===c.eventTopic0&&l.topics.length===2&&
  topicAddress(l.topics[1])===f.sender&&a[0]===e[0]&&a[1]===e[2]&&a[0]!==a[1]&&
  uint(a[0])<(1n<<127n)&&uint(a[1])<(1n<<127n)&&uint(e[1])>0n&&uint(e[1])>=uint(a[2])&&
  y[0]===e[3]&&uint(y[0])>0n&&uint(y[0])>=uint(a[3]));
}
export function discover(n,c,ctx){
 const scope=n.parent?.own;if(!scope||n.sender!==scope.target)return;
 const event=ctx.uniqueLog(n,c.eventTopic0,(f,l)=>settlement(c,f,l));if(!event)return;
 const [,dx,,dy]=words(event.data,2,4),prior=[],balances=new Set();
 for(const f of ctx.nodes){
  if(f.kind==='staticcall'&&f.ok&&f.parent?.own===n&&f.sender===n.target&&f.selector===c.balanceSelector){
   const a=words(f.input,10,1),r=words(f.output,2,1);
   if(a&&r&&abiAddress(a[0])===n.target&&uint(r[0])>=uint(dx))balances.add(f.target);
  }
 }
 const b=ctx.nodes.indexOf(n);
 if(b<0)return;
 let startIdx=0;
 for(let k=b-1;k>=0;k--){
  const f=ctx.nodes[k];
  if(f.valid&&f.kind==='call'&&f.target===n.target&&sub(f,scope)){startIdx=k+1;break;}
 }
 let prevPoolEventIdx=-1;
 for(const l of ctx.byTopic.get(c.eventTopic0)??[]){
  if(l.emitter===n.target&&l.idx<event.idx&&l.idx>prevPoolEventIdx)prevPoolEventIdx=l.idx;
 }
 for(let k=startIdx;k<b;k++){
  const f=ctx.nodes[k];
  if(!sub(f,scope)||!balances.has(f.target))continue;
  const p=payment(f,c);if(p?.to===n.target&&p.from!==p.to&&p.amount===dx)prior.push(f);
 }
 const i=one(prior),out=one(n.children.filter(f=>{
  const p=payment(f,c);return p&&p.from===n.target&&p.to===n.sender&&p.amount===dy;
 }));
 if(!i||!out||i.target===out.target||i.sender!==i.parent?.own?.target||out.sender!==n.target)return;
 const a=ctx.nodes.indexOf(i);
 if(ctx.nodes.slice(a+1,b).some(f=>f.valid&&f.kind==='call'&&f.target===n.target)||
  ctx.nodes.slice(startIdx,b).some(f=>f!==i&&sub(f,scope)&&f.target===i.target&&payment(f,c)?.to===n.target))return;
 const tr=(f,l)=>transferReceipt(c,f,l);
 const src=ctx.uniqueLog(i,c.transferTopic,tr)??orderedTokenRecords(c,ctx,i.target)?.get(i);
 const dst=ctx.uniqueLog(out,c.transferTopic,tr)??orderedTokenRecords(c,ctx,out.target)?.get(out);
 if(!src||!dst||!(src.idx>prevPoolEventIdx&&src.idx<dst.idx&&dst.idx<event.idx))return;
 const claims=new Map([[src,i],[dst,out],[event,n]]);
 if(!ctx.model.canPlace(claims))return;
 for(const l of ctx.byTopic.get(c.transferTopic)??[]){
  if(l===src||l===dst||l.topics.length!==3)continue;
  if(l.idx>src.idx&&l.idx<event.idx&&l.emitter===i.target&&topicAddress(l.topics[2])===n.target)return;
  const f=l.emitter===i.target&&l.topics[1]===src.topics[1]?i:
          l.emitter===out.target&&l.topics[1]===dst.topics[1]?out:null;
  if(f&&ctx.owners.get(l)?.has(f)&&ctx.model.canPlace(new Map([...claims,[l,f]])))return;
 }
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
  tokenIn:i.target,tokenOut:out.target,receiptIndices:[src.idx,dst.idx,event.idx].join(','),receiptRoles:['in','out','event'],
  evidence:'family-prepaid-exchange-receipt',amountVenueInRaw:String(uint(dx)),amountPayerInRaw:String(uint(dx)),
  amountPoolOutRaw:String(uint(dy)),amountReceivedOutRaw:String(uint(dy))};
}
