// Ekubo Router swap: tuple poolId hash + packed int128 delta verification + ERC20/native settlement.
const selector='0xf196187f';
const routerToCore=new Map([
 ['0xd26f20001a72a18c002b00e6710000d68700ce00','0x00000000000014aa86c5d3c41765bb24e11bd701'],
 ['0x9995855c00494d039ab6792f18e368e530dff931','0xe0e0e08a6a4b9dc7bd67bcb7aade5cf48157d444'],
 ['0x0c95ea31e4501b3b879cae2232087e478d44aeab','0xe0e0e08a6a4b9dc7bd67bcb7aade5cf48157d444'],
]);
const transferTopic='0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',zero='0x0000000000000000000000000000000000000000';
const M64=(1n<<64n)-1n;
const RC=[1n,0x8082n,0x800000000000808an,0x8000000080008000n,0x808bn,0x80000001n,0x8000000080008081n,0x8000000000008009n,0x8an,0x88n,0x80008009n,0x8000000an,0x8000808bn,0x800000000000008bn,0x8000000000008089n,0x8000000000008003n,0x8000000000008002n,0x8000000000000080n,0x800an,0x800000008000000an,0x8000000080008081n,0x8000000000008080n,0x80000001n,0x8000000080008008n];
const ROT=[0,1,62,28,27,36,44,6,55,20,3,10,43,25,39,41,45,15,21,8,18,2,61,56,14];
const PI=[0,10,20,5,15,16,1,11,21,6,7,17,2,12,22,23,8,18,3,13,14,24,9,19,4];
function keccakHex96(hex){
 const st=new Array(25).fill(0n);
 for(let i=0;i<12;i++){
  let w=0n;
  for(let j=0;j<8;j++)w|=BigInt(parseInt(hex.slice((i*8+j)*2,(i*8+j)*2+2),16))<<BigInt(8*j);
  st[i]^=w;
 }
 st[12]^=0x01n; st[16]^=0x8000000000000000n;
 const B=new Array(25);
 for(let r=0;r<24;r++){
  const C=[st[0]^st[5]^st[10]^st[15]^st[20],st[1]^st[6]^st[11]^st[16]^st[21],st[2]^st[7]^st[12]^st[17]^st[22],st[3]^st[8]^st[13]^st[18]^st[23],st[4]^st[9]^st[14]^st[19]^st[24]];
  for(let x=0;x<5;x++){const d=C[(x+4)%5]^(((C[(x+1)%5]<<1n)|(C[(x+1)%5]>>63n))&M64);for(let y=0;y<25;y+=5)st[x+y]^=d;}
  for(let i=0;i<25;i++){const s=ROT[i],v=st[i];B[PI[i]]=s?(((v<<BigInt(s))|(v>>BigInt(64-s)))&M64):v;}
  for(let y=0;y<25;y+=5)for(let x=0;x<5;x++)st[y+x]=B[y+x]^((~B[y+(x+1)%5]&M64)&B[y+(x+2)%5]);
  st[0]^=RC[r];
 }
 let out='0x';
 for(let i=0;i<4;i++){const w=st[i];for(let j=0;j<8;j++)out+=Number((w>>BigInt(8*j))&0xffn).toString(16).padStart(2,'0');}
 return out;
}
const word=(d,i)=>d?.slice(2+i*64,2+(i+1)*64);
const argWord=(d,i)=>d?.slice(10+i*64,10+(i+1)*64);
const uint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt('0x'+w):undefined;
const sint=w=>typeof w==='string'&&/^[0-9a-f]{64}$/.test(w)?BigInt.asIntN(256,BigInt('0x'+w)):undefined;
const addr=w=>typeof w==='string'&&/^0{24}[0-9a-f]{40}$/.test(w)?'0x'+w.slice(24):null;
const topicAddr=t=>typeof t==='string'&&/^0x[0-9a-f]{64}$/.test(t)?addr(t.slice(2)):null;
const parseVal=v=>typeof v==='string'&&/^(?:0|[1-9]\d*|0x[0-9a-f]+)$/i.test(v)?BigInt(v):0n;
const isSub=(p,c)=>c===p||(p===''?c!=='':c.startsWith(p+','));
export function discover(n,c,ctx){
 if(n.kind!=='call'||n.selector!==selector||typeof n.input!=='string'||n.input.length<10+9*64)return;
 const router=n.target,core=routerToCore.get(router);
 if(!core)return;
 const t0=addr(argWord(n.input,0)),t1=addr(argWord(n.input,1)),cfg=argWord(n.input,2);
 const isTok1Word=argWord(n.input,3),amt=sint(argWord(n.input,4)),rec=addr(argWord(n.input,8));
 if(!t0||!t1||!cfg||!/^[0-9a-f]{64}$/.test(cfg)||BigInt(t0)>=BigInt(t1))return;
 if(isTok1Word!=='0'.repeat(64)&&isTok1Word!=='0'.repeat(63)+'1')return;
 const isToken1=isTok1Word.endsWith('1');
 if(amt===undefined||amt===0n||amt>=(1n<<127n)||amt<=-(1n<<127n))return;
 if(!n.output||(n.output.length!==66&&n.output.length!==130))return;
 let delta0,delta1;
 if(n.output.length===66){
  const packed=uint(word(n.output,0));
  if(packed===undefined)return;
  delta0=BigInt.asIntN(128,packed>>128n);delta1=BigInt.asIntN(128,packed&((1n<<128n)-1n));
 }else{
  const w0=sint(word(n.output,0)),w1=sint(word(n.output,1));
  if(w0===undefined||w1===undefined||BigInt.asIntN(128,w0)!==w0||BigInt.asIntN(128,w1)!==w1)return;
  delta0=w0;delta1=w1;
 }
 let amountIn,amountOut,tokenIn,tokenOut;
 if(amt>0n){
  if(isToken1?(delta1!==amt||delta0>=0n):(delta0!==amt||delta1>=0n))return;
  amountIn=isToken1?delta1:delta0;amountOut=-(isToken1?delta0:delta1);
  tokenIn=isToken1?t1:t0;tokenOut=isToken1?t0:t1;
 }else{
  if(isToken1?(delta1!==amt||delta0<=0n):(delta0!==amt||delta1<=0n))return;
  amountOut=-(isToken1?delta1:delta0);amountIn=isToken1?delta0:delta1;
  tokenIn=isToken1?t0:t1;tokenOut=isToken1?t1:t0;
 }
 if(tokenIn===tokenOut||amountIn<=0n||amountOut<=0n)return;
 const poolId=keccakHex96(n.input.slice(10,10+3*64).toLowerCase());
 const inSubtree=l=>{const os=ctx.owners?.get(l);if(!os)return false;for(const o of os)if(isSub(n.path,o.path))return true;return false;};
 const ins=[],outs=[];
 for(const l of ctx.byTopic.get(transferTopic)??[]){
  if(!inSubtree(l)||l.topics.length!==3||l.data?.length!==66)continue;
  const from=topicAddr(l.topics[1]),to=topicAddr(l.topics[2]),v=uint(word(l.data,0));
  if(!from||!to||from===to||!v)continue;
  if(l.emitter===tokenIn&&to===core&&v===amountIn)ins.push({log:l});
  if(l.emitter===tokenOut&&from===core&&v===amountOut&&(!rec||rec===zero||to===rec))outs.push({log:l});
 }
 const ids=[],roles=[];
 if(tokenIn===zero){
  if(ins.length!==0)return;
  const nativeInOk=parseVal(n.value)>=amountIn||ctx.nodes.some(x=>x.valid&&x.kind==='call'&&isSub(n.path,x.path)&&x.target===core&&parseVal(x.value)>=amountIn);
  if(!nativeInOk)return;
 }else{
  if(ins.length!==1)return;
  ids.push(ins[0].log.idx);roles.push('in');
 }
 if(tokenOut===zero){
  if(outs.length!==0)return;
  const nativeOk=ctx.nodes.some(x=>x.valid&&x.kind==='call'&&isSub(n.path,x.path)&&(x.sender===core||x.sender===router)&&x.target!==core&&x.target!==router&&parseVal(x.value)>=amountOut);
  if(!nativeOk)return;
 }else{
  if(outs.length!==1)return;
  ids.push(outs[0].log.idx);roles.push('out');
 }
 if(!ids.length)return;
 return {selector:n.selector,callPath:n.path,selectorTarget:n.target,poolAddress:n.target,poolId,innerSwapPath:null,
  tokenIn,tokenOut,receiptIndices:ids.join(','),receiptRoles:roles,
  evidence:'ekubo-router-swap',amountVenueInRaw:String(amountIn),amountPayerInRaw:String(amountIn),amountPoolOutRaw:String(amountOut),amountReceivedOutRaw:String(amountOut)};
}
