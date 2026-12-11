import test from 'node:test';
import assert from 'node:assert/strict';
import { Interface, ZeroAddress, zeroPadValue, toBeHex } from 'ethers';
import { createSelectorSourceCallWitnessReader,assertVerifiedSelectorSourceCall } from '../venues/selector-source-call-witness.js';

// Two equal sellGem calls to the same venue with identical transfers. The position/ordinal
// of a committed receipt distinguishes the two independent executions (never a tx-wide zip).
const a=(x:string)=>'0x'+x.repeat(40),h=(x:string)=>'0x'+x.repeat(64);
const [user,router,pool,tokenIn,tokenOut,pocket,recipient]=['1','2','3','4','5','6','7'].map(a);
const txHash=h('a'),anchor=h('b'),source={number:123,hash:anchor,generation:8};
const psm=new Interface(['function sellGem(address,uint256)','event SellGem(address indexed usr,uint256 gemAmt,uint256 fee)']);
const token=new Interface(['function transferFrom(address,address,uint256)','function transfer(address,uint256)','event Transfer(address indexed from,address indexed to,uint256 amount)']);
const selector=psm.getFunction('sellGem')!.selector,edge={chainId:1,selector,poolAddress:pool,poolId:null,tokenIn,tokenOut};
const tx={hash:txHash,from:user,to:router,blockNumber:'0x7b',blockHash:anchor,transactionIndex:'0x0',chainId:'0x1',value:'0x0',input:'0x12345678'};
function fixture(){
  const log=(address:string,e:{data:string;topics:readonly string[]},idx:number,pos:number)=>({address,data:e.data,topics:[...e.topics],index:toBeHex(idx),position:toBeHex(pos)});
  const rc:any={transactionHash:txHash,from:user,to:router,status:'0x1',blockNumber:tx.blockNumber,blockHash:anchor,transactionIndex:'0x0',logs:[]};
  function action(start:number){
    const src=log(tokenIn,token.encodeEventLog('Transfer',[router,pocket,21n]),start,0);
    const dst=log(tokenOut,token.encodeEventLog('Transfer',[pool,recipient,99n]),start+1,0);
    const act=log(pool,psm.encodeEventLog('SellGem',[recipient,21n,0n]),start+2,2);
    for(const l of [src,dst,act])rc.logs.push({address:l.address,topics:l.topics,data:l.data,logIndex:'0x'+(201+rc.logs.length).toString(16),blockHash:anchor,blockNumber:tx.blockNumber,transactionHash:txHash,transactionIndex:'0x0',removed:false});
    return {type:'CALL',from:router,to:pool,input:psm.encodeFunctionData('sellGem',[recipient,21n]),logs:[act],calls:[
      {type:'CALL',from:pool,to:tokenIn,input:token.encodeFunctionData('transferFrom',[router,pocket,21n]),logs:[src]},
      {type:'CALL',from:pool,to:tokenOut,input:token.encodeFunctionData('transfer',[recipient,99n]),logs:[dst]},
    ]};
  }
  const trace={type:'CALL',from:user,to:router,input:tx.input,value:'0x0',calls:[action(0),action(3)]};
  const block={number:tx.blockNumber,hash:anchor,transactions:[txHash]};
  const reader=createSelectorSourceCallWitnessReader({async send(method,params){
    if(method==='debug_traceTransaction'){assert.deepEqual(params,[txHash,{tracer:'callTracer',tracerConfig:{withLog:true}}]);return trace;}
    return method==='eth_getBlockByNumber'?block:method==='eth_getTransactionByHash'?tx:rc;
  }});return {trace,rc,block,read:(callPath:string,e=edge)=>reader({txHash,callPath,edge:e,source})};
}
test('two identical actions: each independently verified with three distinct receipts and the true spender/recipient roles',async()=>{
  const f=fixture();const [first,second]=await Promise.all([f.read('0'),f.read('1')]);
  assert.deepEqual(first.receiptIndices,[201,202,203]);assert.deepEqual(second.receiptIndices,[204,205,206]);
  assert.deepEqual([first.actor,first.calldata,first.amountIn,first.amountOut],[router,psm.encodeFunctionData('sellGem',[recipient,21n]),'21','99']);
  assertVerifiedSelectorSourceCall(first,{edge,source});
  for(const wrong of [{...source,hash:h('c')},{...source,generation:9}])assert.throws(()=>assertVerifiedSelectorSourceCall(first,{edge,source:wrong}));
  assert.throws(()=>assertVerifiedSelectorSourceCall(structuredClone(first),{edge,source}));
  await assert.rejects(f.read('0',{...edge,tokenIn:tokenOut,tokenOut:tokenIn}));await assert.rejects(f.read(''));
});
test('do not combine one action’s payment with a sibling receipt; canonical membership, ancestors and full trace matter',async()=>{
  for(const mutate of [
    (f:ReturnType<typeof fixture>)=>{const a=f.trace.calls[0]!,b=f.trace.calls[1]!;
      [a.calls[1]!.logs[0],b.calls[1]!.logs[0]]=[b.calls[1]!.logs[0]!,a.calls[1]!.logs[0]!];},
    (f:ReturnType<typeof fixture>)=>{f.trace.calls[0]!.calls[0]!.logs=[];},
    (f:ReturnType<typeof fixture>)=>{f.rc.logs[1].data=zeroPadValue(toBeHex(98),32);},
    (f:ReturnType<typeof fixture>)=>{Object.assign(f.trace.calls[0]!,{error:'execution reverted'});},
    (f:ReturnType<typeof fixture>)=>{f.block.hash=h('d');},
    (f:ReturnType<typeof fixture>)=>{f.block.transactions[0]=h('e');},
    (f:ReturnType<typeof fixture>)=>{f.rc.logs[2].removed=true;},
  ]){const f=fixture();mutate(f);await assert.rejects(f.read('0'));}
});

test('nested UsdsPsmWrapper sellGem & buyGem pass witness verification across subtree multi-call tokens while duplicate identical transfers still reject',async()=>{
  const [wrapper,usds,daiJoin,usdsJoin]=['8','9','a','b'].map(a);
  const sky=new Interface([
    'function sellGem(address,uint256) returns (uint256)',
    'function buyGem(address,uint256) returns (uint256)',
    'function join(address,uint256)',
    'function exit(address,uint256)',
    'function mint(address,uint256)',
    'function burn(address,uint256)',
    'event Exit(address indexed sender,address indexed usr,uint256 wad)',
    'event Join(address indexed sender,address indexed usr,uint256 wad)',
    'event BuyGem(address indexed usr,uint256 value,uint256 fee)',
  ]);
  const buySelector=sky.getFunction('buyGem')!.selector;
  const tLog=(addr:string,e:{data:string;topics:readonly string[]},idx:number,pos:number)=>({address:addr,data:e.data,topics:[...e.topics],index:toBeHex(idx),position:toBeHex(pos)});

  // 1. Nested sellGem: USDC called twice inside wrapper subtree (router->wrapper and wrapper->pocket)
  const inAmt=50n,outAmt=500000000000000n;
  const sellLogsRaw=[
    tLog(tokenIn,token.encodeEventLog('Transfer',[router,wrapper,inAmt]),0,0),
    tLog(tokenIn,token.encodeEventLog('Transfer',[wrapper,pocket,inAmt]),1,0),
    tLog(tokenOut,token.encodeEventLog('Transfer',[pool,wrapper,outAmt]),2,0),
    tLog(pool,psm.encodeEventLog('SellGem',[wrapper,inAmt,0n]),3,2),
    tLog(tokenOut,token.encodeEventLog('Transfer',[wrapper,ZeroAddress,outAmt]),4,0),
    tLog(usds,token.encodeEventLog('Transfer',[ZeroAddress,recipient,outAmt]),5,0),
    tLog(usdsJoin,sky.encodeEventLog('Exit',[wrapper,recipient,outAmt]),6,1),
  ];
  const sellRc:any={transactionHash:txHash,from:user,to:router,status:'0x1',blockNumber:tx.blockNumber,blockHash:anchor,transactionIndex:'0x0',
    logs:sellLogsRaw.map((l,i)=>({address:l.address,topics:l.topics,data:l.data,logIndex:'0x'+(300+i).toString(16),blockHash:anchor,blockNumber:tx.blockNumber,transactionHash:txHash,transactionIndex:'0x0',removed:false}))};
  const sellTrace={type:'CALL',from:user,to:router,input:tx.input,value:'0x0',calls:[{
    type:'CALL',from:router,to:wrapper,input:sky.encodeFunctionData('sellGem',[recipient,inAmt]),output:zeroPadValue(toBeHex(outAmt),32),logs:[sellLogsRaw[6]!],calls:[
      {type:'CALL',from:wrapper,to:tokenIn,input:token.encodeFunctionData('transferFrom',[router,wrapper,inAmt]),logs:[sellLogsRaw[0]!]},
      {type:'CALL',from:wrapper,to:pool,input:sky.encodeFunctionData('sellGem',[wrapper,inAmt]),output:zeroPadValue(toBeHex(outAmt),32),logs:[sellLogsRaw[3]!],calls:[
        {type:'CALL',from:pool,to:tokenIn,input:token.encodeFunctionData('transferFrom',[wrapper,pocket,inAmt]),logs:[sellLogsRaw[1]!]},
        {type:'CALL',from:pool,to:tokenOut,input:token.encodeFunctionData('transfer',[wrapper,outAmt]),logs:[sellLogsRaw[2]!]},
      ]},
      {type:'CALL',from:wrapper,to:daiJoin,input:sky.encodeFunctionData('join',[wrapper,outAmt]),logs:[],calls:[
        {type:'CALL',from:daiJoin,to:tokenOut,input:sky.encodeFunctionData('burn',[wrapper,outAmt]),logs:[sellLogsRaw[4]!]},
      ]},
      {type:'CALL',from:wrapper,to:usdsJoin,input:sky.encodeFunctionData('exit',[recipient,outAmt]),logs:[sellLogsRaw[6]!],calls:[
        {type:'CALL',from:usdsJoin,to:usds,input:sky.encodeFunctionData('mint',[recipient,outAmt]),logs:[sellLogsRaw[5]!]},
      ]},
    ],
  }]};
  // Wait: Exit log is emitted by usdsJoin child call (logs:[sellLogsRaw[6]]), NOT duplicated on wrapper frame.
  sellTrace.calls[0]!.logs=[];
  const sellBlock={number:tx.blockNumber,hash:anchor,transactions:[txHash]};
  const sellReader=createSelectorSourceCallWitnessReader({async send(m){
    if(m==='debug_traceTransaction')return sellTrace;
    return m==='eth_getBlockByNumber'?sellBlock:m==='eth_getTransactionByHash'?tx:sellRc;
  }});
  const wrapSellEdge={chainId:1,selector,poolAddress:wrapper,poolId:null,tokenIn,tokenOut:usds};
  const psmSellEdge={chainId:1,selector,poolAddress:pool,poolId:null,tokenIn,tokenOut};
  const [wsProof,psProof]=await Promise.all([
    sellReader({txHash,callPath:'0',edge:wrapSellEdge,source}),
    sellReader({txHash,callPath:'0,1',edge:psmSellEdge,source}),
  ]);
  assert.deepEqual(wsProof.receiptIndices,[300,305,306]);
  assert.deepEqual(psProof.receiptIndices,[301,302,303]);
  assertVerifiedSelectorSourceCall(wsProof,{edge:wrapSellEdge,source});
  assertVerifiedSelectorSourceCall(psProof,{edge:psmSellEdge,source});

  // Duplicate identical USDC.transferFrom inside subtree must still fail closed as ambiguous!
  const dupSellTrace=structuredClone(sellTrace);
  dupSellTrace.calls[0]!.calls[1]!.calls[0]!.input=dupSellTrace.calls[0]!.calls[0]!.input;
  const dupReader=createSelectorSourceCallWitnessReader({async send(m){
    if(m==='debug_traceTransaction')return dupSellTrace;
    return m==='eth_getBlockByNumber'?sellBlock:m==='eth_getTransactionByHash'?tx:sellRc;
  }});
  await assert.rejects(dupReader({txHash,callPath:'0',edge:wrapSellEdge,source}));

  // 2. Nested buyGem: USDS called twice in subtree (transferFrom + burn) + shared USDC payout receipt
  const gemOut=40n,usdsIn=400000000000000n;
  const buyLogsRaw=[
    tLog(usds,token.encodeEventLog('Transfer',[router,wrapper,usdsIn]),0,0),
    tLog(usds,token.encodeEventLog('Transfer',[wrapper,ZeroAddress,usdsIn]),1,0),
    tLog(usdsJoin,sky.encodeEventLog('Join',[wrapper,wrapper,usdsIn]),2,1),
    tLog(tokenOut,token.encodeEventLog('Transfer',[ZeroAddress,wrapper,usdsIn]),3,0),
    tLog(tokenOut,token.encodeEventLog('Transfer',[wrapper,pool,usdsIn]),4,0),
    tLog(tokenIn,token.encodeEventLog('Transfer',[pocket,recipient,gemOut]),5,0),
    tLog(pool,sky.encodeEventLog('BuyGem',[recipient,gemOut,0n]),6,2),
  ];
  const buyRc:any={transactionHash:txHash,from:user,to:router,status:'0x1',blockNumber:tx.blockNumber,blockHash:anchor,transactionIndex:'0x0',
    logs:buyLogsRaw.map((l,i)=>({address:l.address,topics:l.topics,data:l.data,logIndex:'0x'+(400+i).toString(16),blockHash:anchor,blockNumber:tx.blockNumber,transactionHash:txHash,transactionIndex:'0x0',removed:false}))};
  const buyTrace={type:'CALL',from:user,to:router,input:tx.input,value:'0x0',calls:[{
    type:'CALL',from:router,to:wrapper,input:sky.encodeFunctionData('buyGem',[recipient,gemOut]),output:zeroPadValue(toBeHex(usdsIn),32),logs:[],calls:[
      {type:'CALL',from:wrapper,to:usds,input:token.encodeFunctionData('transferFrom',[router,wrapper,usdsIn]),logs:[buyLogsRaw[0]!]},
      {type:'CALL',from:wrapper,to:usdsJoin,input:sky.encodeFunctionData('join',[wrapper,usdsIn]),logs:[buyLogsRaw[2]!],calls:[
        {type:'CALL',from:usdsJoin,to:usds,input:sky.encodeFunctionData('burn',[wrapper,usdsIn]),logs:[buyLogsRaw[1]!]},
      ]},
      {type:'CALL',from:wrapper,to:daiJoin,input:sky.encodeFunctionData('exit',[wrapper,usdsIn]),logs:[],calls:[
        {type:'CALL',from:daiJoin,to:tokenOut,input:sky.encodeFunctionData('mint',[wrapper,usdsIn]),logs:[buyLogsRaw[3]!]},
      ]},
      {type:'CALL',from:wrapper,to:pool,input:sky.encodeFunctionData('buyGem',[recipient,gemOut]),output:zeroPadValue(toBeHex(usdsIn),32),logs:[buyLogsRaw[6]!],calls:[
        {type:'CALL',from:pool,to:tokenOut,input:token.encodeFunctionData('transferFrom',[wrapper,pool,usdsIn]),logs:[buyLogsRaw[4]!]},
        {type:'CALL',from:pool,to:tokenIn,input:token.encodeFunctionData('transferFrom',[pocket,recipient,gemOut]),logs:[buyLogsRaw[5]!]},
      ]},
    ],
  }]};
  const buyReader=createSelectorSourceCallWitnessReader({async send(m){
    if(m==='debug_traceTransaction')return buyTrace;
    return m==='eth_getBlockByNumber'?sellBlock:m==='eth_getTransactionByHash'?tx:buyRc;
  }});
  const wrapBuyEdge={chainId:1,selector:buySelector,poolAddress:wrapper,poolId:null,tokenIn:usds,tokenOut:tokenIn};
  const psmBuyEdge={chainId:1,selector:buySelector,poolAddress:pool,poolId:null,tokenIn:tokenOut,tokenOut:tokenIn};
  const [wbProof,pbProof]=await Promise.all([
    buyReader({txHash,callPath:'0',edge:wrapBuyEdge,source}),
    buyReader({txHash,callPath:'0,3',edge:psmBuyEdge,source}),
  ]);
  assert.deepEqual(wbProof.receiptIndices,[400,405,402]);
  assert.deepEqual(pbProof.receiptIndices,[404,405,406]);
  assertVerifiedSelectorSourceCall(wbProof,{edge:wrapBuyEdge,source});
  assertVerifiedSelectorSourceCall(pbProof,{edge:psmBuyEdge,source});
});
