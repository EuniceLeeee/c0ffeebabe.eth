// Muffin Hub singleton swap: Swap(bytes32 indexed poolId,address indexed sender,address indexed recipient,uint256,uint256,int256,int256,uint256,uint256,uint256[]) + ERC20 settlement.
const selector='0x2ec31fbc',eventTopic0='0x6d264ed3495dadcbb82f8e1bf8c4a8498812b3f0543f86b6513630e455dcfe17',hub='0x6690384822aff0b65fe0c21a809f187f5c3fcdd8';
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000',SIGN=1n<<255n,MOD=1n<<256n;
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const sint=w=>{const u=uint(w);return u===undefined?undefined:(u>=SIGN?u-MOD:u);};
const addr=w=>typeof w==='string'&&/^0{24}[a-f0-9]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const inSubtree=(n,l)=>{const os=l&&n._ctxOwners?.get(l);if(!os)return false;for(const o of os)if(o===n||(n.path===''?o.path!=='':o.path.startsWith(n.path+',')))return true;return false;};
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector||n.target!==hub||typeof n.input!=='string'||n.input.length<10+8*64)return;
 n._ctxOwners=ctx.owners;
 const tokIn=addr(argWord(n.input,0)),tokOut=addr(argWord(n.input,1)),tiers=uint(argWord(n.input,2)),desired=sint(argWord(n.input,3));
 const recipient=addr(argWord(n.input,4)),senderAcc=uint(argWord(n.input,5)),recipAcc=uint(argWord(n.input,6));
 if(!tokIn||!tokOut||tokIn===zero||tokOut===zero||tokIn===tokOut||!tiers||!desired||!recipient||recipient===zero||recipient===hub||senderAcc!==0n||recipAcc!==0n)return;
 const ev=ctx.uniqueLog(n,eventTopic0,(f,l)=>f===n&&l.emitter===hub&&l.topics.length===4&&typeof l.topics[1]==='string'&&/^0x[0-9a-f]{64}$/i.test(l.topics[1])&&
  (l.data?.length??0)>=2+7*64&&topicAddr(l.topics[2])===n.sender&&topicAddr(l.topics[3])===recipient&&uint(word(l.data,0))===0n&&uint(word(l.data,1))===0n);
 if(!ev)return;
 const poolId=ev.topics[1].toLowerCase(),a0=sint(word(ev.data,2)),a1=sint(word(ev.data,3));
 if(a0===undefined||a1===undefined||a0===0n||a1===0n)return;
 const zeroForOne=BigInt(tokIn)<BigInt(tokOut);
 if(zeroForOne?!(a0>0n&&a1<0n):!(a1>0n&&a0<0n))return;
 const amtIn=zeroForOne?a0:a1,amtOut=zeroForOne?-a1:-a0;
 if(n.output&&n.output!=='0x'&&(n.output.length!==2+2*64||uint(word(n.output,0))!==amtIn||uint(word(n.output,1))!==amtOut))return;
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(n,l)||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(l.emitter===tokIn&&to===hub&&v===amtIn)ins.push(l);
  if(l.emitter===tokOut&&from===hub&&to===recipient&&v===amtOut)outs.push(l);
 }
 if(ins.length!==1||outs.length!==1)return;
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId,innerSwapPath:null,
  tokenIn:tokIn,tokenOut:tokOut,receiptIndices:`${ins[0].idx},${outs[0].idx},${ev.idx}`,receiptRoles:['in','out','event'],
  evidence:'muffin-hub-swap-poolid',amountVenueInRaw:String(amtIn),amountPayerInRaw:String(amtIn),amountPoolOutRaw:String(amtOut),amountReceivedOutRaw:String(amtOut)};
}
