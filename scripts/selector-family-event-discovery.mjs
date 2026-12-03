import {receiptCallOwners,possibleReceiptOwners} from './selector-direct-f3/receipt-call-owners.mjs';

// This module consumes the same flattened, committed trace/receipt projection as
// the production SQL UDF. A receipt index is NOT a call path. First bound all
// possible owners by execution order and emitting address; then discriminate
// among calls to the same event-producing method by its declared ABI fields.
// A different method capable of owning the same log remains an ambiguity.
const addr=/^0x[0-9a-f]{40}$/, word=/^0x[0-9a-f]{64}$/,zero='0x'+'0'.repeat(40);
const address=w=>word.test(w)&&/^0x0{24}/.test(w)?'0x'+w.slice(-40):null;
function at(hex,index,offset) {
  const start=offset+64*index,s=hex?.slice(start,start+64);
  return s?.length===64&&/^[0-9a-f]+$/.test(s)?'0x'+s:null;
}
const arg=(n,k)=>k==='sender'&&addr.test(n.sender)?'0x'+'0'.repeat(24)+n.sender.slice(2):
  typeof k==='string'&&/^arg\d+$/.test(k)?at(n.input,Number(k.slice(3)),10):null;
const field=(l,k)=>/^topic\d+$/.test(k)?l.topics[Number(k.slice(5))]:
  /^data\d+$/.test(k)?at(l.data,Number(k.slice(4)),2):null;
const positive=w=>word.test(w)&&BigInt(w)>0n;
const positiveInt=w=>positive(w)&&BigInt.asIntN(256,BigInt(w))>0n;
const descriptor=(c,l,n)=>l.emitter===n.target&&l.topics[0]===c.eventTopic0&&l.topics.length===c.topicCount&&
  l.data?.length===2+64*c.dataWords&&Object.entries(c.bind).every(([lf,cf])=>{
    const a=arg(n,cf),b=field(l,lf);return !!a&&a===b;
  });
const entry=(rules,method)=>Object.hasOwn(rules,method)?rules[method]:undefined;

// 'own' is a logical CALL context, including implementation delegate frames.
// Thus a proxy emits at its proxy address, but does not count twice; a nested
// router/callback CALL is not transparent and cannot donate a sibling's legs.
function tree(frames) {
  const all=[],byPath=new Map(),stack=[];
  for(const f of frames) {
    if(typeof f.path!=='string'||!(f.path===''||/^(0|[1-9]\d*)(,(0|[1-9]\d*))*$/.test(f.path))||byPath.has(f.path))return;
    const parent=f.path===''?undefined:byPath.get(f.path.split(',').slice(0,-1).join(','));
    if(f.path===''?all.length!==0:!parent)return;
    while(stack.length&&stack.at(-1)!==parent)stack.pop();
    if(parent&&stack.at(-1)!==parent)return;
    if(parent){const ordinal=Number(f.path.slice(f.path.lastIndexOf(',')+1));if(ordinal!==parent.childCount++)return;}
    const n={...f,parent,valid:f.ok===true&&(!parent||parent.valid)&&f.kind!=='staticcall',
      selector:f.input?.slice(0,10),childCount:0,children:[]};
    if(n.valid){
      if(n.kind==='call'||n.kind==='create'||n.kind==='create2'){
        n.own=n;parent?.own?.children.push(n);
      } else if(n.kind==='delegatecall'||n.kind==='callcode')n.own=parent?.own;
    }
    all.push(n);byPath.set(n.path,n);stack.push(n);
  }
  return all;
}

// Return a log only when every plausible emitter invocation is excluded but
// this one. "unknown" cannot be excluded just because its selector differs.
function uniqueLog(context,n,topic,match) {
  const hits=[];
  for(const l of context.byTopic.get(topic)??[]){
    if(l.emitter!==n.target||match(n,l)!==true)continue;
    const owners=context.owners.get(l);
    if(!owners?.has(n))continue;
    for(const o of owners)if(o!==n&&match(o,l)!==false)return;
    hits.push(l);
  }
  return hits.length===1?hits[0]:undefined;
}
function abiMatch(c,selector){
  return (o,l)=>o.kind==='call'&&o.selector===selector?descriptor(c,l,o):undefined;
}
// A complete, non-reentrant run of the same event-producing operation has
// exactly one declared receipt per successful CALL. Flat receipts can therefore
// distinguish repeated identical calls by order, but not by a tx-wide zip.
// Reject the bijection if any receipt has a plausible, undeclared producer.
function orderedRecords(c,ctx,target){
  const calls=ctx.nodes.filter(x=>x.valid&&x.kind==='call'&&x.target===target&&x.selector===c.callSelector);
  const records=(ctx.byTopic.get(c.eventTopic0)??[]).filter(l=>l.emitter===target);
  if(calls.length!==records.length)return;
  const ops=new Set(calls),bindings=new Map();
  for(let i=0;i<calls.length;i++){
    const op=calls[i],l=records[i],owners=ctx.owners.get(l);
    for(let p=op.parent;p;p=p.parent)if(ops.has(p))return;
    if(!owners?.has(op)||!descriptor(c,l,op)||Array.from(owners).some(o=>!ops.has(o)))return;
    bindings.set(l,op);
  }
  if(ctx.model.canPlace(bindings))return new Map(Array.from(bindings,([l,op])=>[op,l]));
}
const feeTransfer=(c,x)=>x.selector===c.inputSelector||x.selector===c.outputSelector;
function transfer(c,n,l){
  if(n.kind!=='call'||!feeTransfer(c,n))return;
  const delegated=n.selector===c.inputSelector;
  const from=delegated?address(arg(n,'arg0')):n.sender;
  const to=address(arg(n,delegated?'arg1':'arg0')),amount=arg(n,delegated?'arg2':'arg1');
  return !!from&&!!to&&from!==zero&&to!==zero&&from!==to&&positive(amount)&&l.emitter===n.target&&
    l.topics.length===3&&l.topics[0]===c.transferTopic&&address(l.topics[1])===from&&
    address(l.topics[2])===to&&l.data===amount;
}
// On a token that was approved first, flat logs can place a later Transfer
// in the approve frame as well. Only resolve that ambiguity for the standard
// operation sequence if every possible call is known, every corresponding
// receipt matches and the whole one-to-one assignment respects trace order.
function tokenRecords(c,ctx,target){
  const a=c.allowance;
  if(!a)return;
  const records=[...(ctx.byTopic.get(c.transferTopic)??[]),...(ctx.byTopic.get(a.eventTopic0)??[])]
    .filter(l=>l.emitter===target).sort((x,y)=>x.idx-y.idx);
  const calls=ctx.nodes.filter(n=>n.valid&&n.kind==='call'&&n.target===target&&
    (n.selector===a.callSelector||feeTransfer(c,n)));
  if(records.length!==calls.length)return;
  const known=new Set(calls),bindings=new Map();
  for(let j=0;j<calls.length;j++){
    const n=calls[j],l=records[j],owners=ctx.owners.get(l);
    if(!owners?.has(n)||Array.from(owners).some(o=>!known.has(o)))return;
    for(let p=n.parent;p;p=p.parent)if(known.has(p))return;
    if(n.selector===a.callSelector?!descriptor(a,l,n):!transfer(c,n,l))return;
    bindings.set(l,n);
  }
  if(ctx.model.canPlace(bindings))return new Map(Array.from(bindings,([l,n])=>[n,l]));
}
function edge(n,a,b,indices,extra) {
  if(!addr.test(a)||!addr.test(b)||a===b||a===zero||b===zero)return;
  return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,
    tokenIn:a,tokenOut:b,innerSwapPath:null,receiptIndices:indices.join(','),...extra};
}
function transfers(n,c,ctx){
  const cs=n.children.filter(x=>x.kind==='call'&&feeTransfer(c,x));
  if(cs.length!==2)return;
  const [i,o]=cs;
  if(i.selector!==c.inputSelector||o.selector!==c.outputSelector||i.sender!==n.target||o.sender!==n.target||
    address(arg(i,'arg0'))!==n.sender||arg(i,'arg2')!==arg(n,c.amountIn)||
    !address(arg(n,c.recipient))||arg(o,'arg0')!==arg(n,c.recipient))return;
  const proof=uniqueLog(ctx,n,c.eventTopic0,abiMatch(c,n.selector))??
      orderedRecords({...c,callSelector:n.selector},ctx,n.target)?.get(n),
    get=(x,l)=>transfer(c,x,l),pick=x=>uniqueLog(ctx,x,c.transferTopic,get)??tokenRecords(c,ctx,x.target)?.get(x),
    src=pick(i),dst=pick(o);
  if(!proof||!src||!dst||!(src.idx<dst.idx&&dst.idx<proof.idx))return;
  if(!ctx.model.canPlace(new Map([[src,i],[dst,o],[proof,n]])))return;
  const amountIn=String(BigInt(src.data)),amountOut=String(BigInt(dst.data));
  return edge(n,src.emitter,dst.emitter,[src.idx,dst.idx,proof.idx],{evidence:'family-ordered-child-transfers',
    amountVenueInRaw:amountIn,amountPayerInRaw:amountIn,amountPoolOutRaw:amountOut,amountReceivedOutRaw:amountOut});
}
function indexed(n,c,ctx){
  const cs=n.children.filter(x=>x.kind==='call'&&x.selector===c.callSelector);
  if(cs.length!==2||cs[0].target!==cs[1].target||cs.some(x=>x.sender!==n.target))return;
  const logs=cs.map(x=>uniqueLog(ctx,x,c.eventTopic0,abiMatch(c,c.callSelector))??orderedRecords(c,ctx,x.target)?.get(x));
  if(!logs[0]||!logs[1]||logs[0].idx>=logs[1].idx)return;
  if(!ctx.model.canPlace(new Map(logs.map((l,i)=>[l,cs[i]]))))return;
  for(let i=0;i<2;i++){
    const l=logs[i],r=c.roles[i],v=field(l,r.amount);
    if(!positiveInt(v)||!word.test(field(l,r.zero))||BigInt(field(l,r.zero))!==0n||v!==arg(n,r.agreesWith))return;
    if(r.recipient&&(address(field(l,r.recipient))===null||address(field(l,r.recipient))===zero||field(l,r.recipient)!==arg(n,r.recipientArg)))return;
  }
  return edge(n,...logs.map(l=>address(field(l,c.assetField))),logs.map(l=>l.idx),{evidence:'family-ordered-child-accounting'});
}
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
function settlement(c,f,l) {
  if(f.kind!=='call'||f.selector!==c.callSelector)return;
  const a=words(f.input,10,4),e=words(l.data,2,4),y=words(f.output,2,1);
  return !!(a&&e&&y&&l.emitter===f.target&&l.topics[0]===c.eventTopic0&&l.topics.length===2&&
    topicAddress(l.topics[1])===f.sender&&a[0]===e[0]&&a[1]===e[2]&&a[0]!==a[1]&&
    uint(a[0])<(1n<<127n)&&uint(a[1])<(1n<<127n)&&a[2]===e[1]&&uint(a[2])>0n&&
    y[0]===e[3]&&uint(y[0])>0n&&uint(y[0])>=uint(a[3]));
}
export function prepaidExchange(n,c,ctx){
  const scope=n.parent?.own;if(!scope||n.sender!==scope.target)return;
  const event=ctx.uniqueLog(n,c.eventTopic0,(f,l)=>settlement(c,f,l));if(!event)return;
  const [,dx,,dy]=words(event.data,2,4),prior=[],balances=new Set();
  for(const f of ctx.nodes){
    // A direct external read from the pool execution context (including a
    // delegate), not a nested rate provider's own balanceOf(otherAccount).
    if(f.kind==='staticcall'&&f.ok&&f.parent?.own===n&&f.sender===n.target&&f.selector===c.balanceSelector){
      const a=words(f.input,10,1),r=words(f.output,2,1);
      if(a&&r&&abiAddress(a[0])===n.target&&uint(r[0])>=uint(dx))balances.add(f.target);
    }
  }
  for(const f of ctx.nodes){
    if(f===n)break;
    if(!sub(f,scope)||!balances.has(f.target))continue;
    const p=payment(f,c);if(p?.to===n.target&&p.from!==p.to&&p.amount===dx)prior.push(f);
  }
  const i=one(prior),out=one(n.children.filter(f=>{
    const p=payment(f,c);return p&&p.from===n.target&&p.to===n.sender&&p.amount===dy;
  }));
  if(!i||!out||i.target===out.target||i.sender!==i.parent?.own?.target||out.sender!==n.target)return;
  // A pool call between the payment and this action could already have
  // consumed it. Likewise, two deposits cannot be treated as one by picking
  // whichever happens to have the right amount.
  const a=ctx.nodes.indexOf(i),b=ctx.nodes.indexOf(n);
  if(ctx.nodes.slice(a+1,b).some(f=>f.valid&&f.kind==='call'&&f.target===n.target)||
    ctx.nodes.slice(0,b).some(f=>f!==i&&sub(f,scope)&&f.target===i.target&&payment(f,c)?.to===n.target))return;
  const tr=(f,l)=>transferReceipt(c,f,l),src=ctx.uniqueLog(i,c.transferTopic,tr),dst=ctx.uniqueLog(out,c.transferTopic,tr);
  if(!src||!dst||!(src.idx<dst.idx&&dst.idx<event.idx))return;
  const claims=new Map([[src,i],[dst,out],[event,n]]);
  if(!ctx.model.canPlace(claims))return;
  for(const l of ctx.byTopic.get(c.transferTopic)??[]){
    if(l===src||l===dst||l.topics.length!==3)continue;
    if(l.idx>src.idx&&l.idx<event.idx&&l.emitter===i.target&&topicAddress(l.topics[2])===n.target)return;
    // Don't report a nominal ERC-20 amount as the actual payer/pool debit
    // if the same transfer may also have charged that account a second time.
    const f=l.emitter===i.target&&l.topics[1]===src.topics[1]?i:
            l.emitter===out.target&&l.topics[1]===dst.topics[1]?out:null;
    if(f&&ctx.owners.get(l)?.has(f)&&ctx.model.canPlace(new Map([...claims,[l,f]])))return;
  }
  return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId:null,innerSwapPath:null,
    tokenIn:i.target,tokenOut:out.target,receiptIndices:[src.idx,dst.idx,event.idx].join(','),receiptRoles:['in','out','event'],
    evidence:'family-prepaid-exchange-receipt',amountVenueInRaw:String(uint(dx)),amountPayerInRaw:String(uint(dx)),
    amountPoolOutRaw:String(uint(dy)),amountReceivedOutRaw:String(uint(dy))};
}

function subtreeLogs(ctx,n,topic,pred){
  const out=[];
  for(const l of ctx.byTopic.get(topic)??[]){
    const os=ctx.owners.get(l);
    if(!os)continue;
    let inSub=false;
    for(const o of os){if(o===n||sub(o,n)){inSub=true;break;}}
    if(inSub&&(!pred||pred(l)===true))out.push(l);
  }
  return out;
}
function isInnermostSameCall(ctx,n){
  return !ctx.nodes.some(c=>c.valid&&c.kind==='call'&&c.target===n.target&&c.selector===n.selector&&sub(c,n));
}
function uniqueInnermostLog(ctx,n,topic,allowedSelectors,ignoredSelectors,checkCallAndLog){
  if(!isInnermostSameCall(ctx,n))return undefined;
  return uniqueLog(ctx,n,topic,(f,l)=>{
    if(f===n)return checkCallAndLog(f,l)===true;
    if(f.kind!=='call')return undefined;
    if(ignoredSelectors?.has(f.selector))return false;
    if(f.target===n.target&&f.selector===n.selector&&sub(n,f))return false;
    if(allowedSelectors?.has(f.selector))return checkCallAndLog(f,l)===true;
    return undefined;
  });
}

export function discoverFamilyEventEdges(frames,logs,rules,modules={}) {
  if(!frames.some(f=>f.kind==='call'&&f.ok===true&&entry(rules,f.input?.slice(0,10))))return [];
  const nodes=tree(frames);if(!nodes)return [];
  const topics=new Set(),byTopic=new Map();
  for(const rule of Object.values(rules)){
    if(rule.source.eventTopic0)topics.add(rule.source.eventTopic0);
    for(const t of rule.source.eventTopics??[])topics.add(t);
    if(rule.source.transferTopic)topics.add(rule.source.transferTopic);
    if(rule.source.allowance)topics.add(rule.source.allowance.eventTopic0);
  }
  if(logs.some(l=>!Number.isSafeInteger(l.idx)||l.idx<0||!addr.test(l.emitter)||!Array.isArray(l.topics)))return [];
  for(const l of logs){const t=l.topics[0];if(!topics.has(t))continue;if(!byTopic.has(t))byTopic.set(t,[]);byTopic.get(t).push(l);}
  const model=receiptCallOwners(nodes,logs,topics);if(!model)return [];
  const owners=new Map();for(const [l,range] of model.placements)owners.set(l,possibleReceiptOwners(range));
  const ctx={byTopic,owners,nodes,model},rows=[],seen=new Map();
  ctx.uniqueLog=(n,t,match)=>uniqueLog(ctx,n,t,match);
  ctx.subtreeLogs=(n,t,pred)=>subtreeLogs(ctx,n,t,pred);
  ctx.isInnermostSameCall=n=>isInnermostSameCall(ctx,n);
  ctx.uniqueInnermostLog=(n,t,allowed,ignored,check)=>uniqueInnermostLog(ctx,n,t,allowed,ignored,check);
  ctx.transfers=(n,c)=>transfers(n,c,ctx);
  ctx.prepaidExchange=(n,c)=>prepaidExchange(n,c,ctx);
  ctx.indexed=(n,c)=>indexed(n,c,ctx);
  for(const n of nodes){
    if(!n.valid||n.kind!=='call'||!addr.test(n.target))continue;
    const rule=entry(rules,n.selector);if(!rule)continue;
    const c=rule.source,custom=rule.type==='familyModule';
    if(!custom&&(rule.type?.length!==2||!rule.type.includes('ordered')||!rule.type.includes('ChildEvent')))throw Error('invalid Family discovery type');
    const method=custom?entry(modules,n.selector):c.mode==='transfer-child-pair'?transfers:c.mode==='indexed-child-pair'?indexed:undefined;
    if(!method)throw Error('unsupported Family child evidence mode');
    const out=method(n,c,ctx);if(!out)continue;
    const list=Array.isArray(out)?out:[out];
    for(const row of list){
      if(!row)continue;
      const ids=row.receiptIndices.split(',');
      // A transfer straight from venue A to venue B may be A's output and
      // B's prepaid input; neither two inputs nor two outputs may own it.
      const {receiptRoles,...clean}=row,roles=receiptRoles??
        (method===transfers?['in','out','event']:ids.map(()=> 'event'));
      if(roles.length!==ids.length||!roles.every(r=>['in','out','event'].includes(r))||new Set(ids).size!==ids.length)
        throw Error('invalid Family receipt roles');
      ids.forEach((id,j)=>{if(!seen.has(id))seen.set(id,[]);seen.get(id).push(roles[j]);});
      rows.push(clean);
    }
  }
  return rows.filter(row=>row.receiptIndices.split(',').every(i=>{
    const claims=seen.get(i);return claims.length===1||(claims.length===2&&claims.includes('in')&&claims.includes('out'));
  }));
}
