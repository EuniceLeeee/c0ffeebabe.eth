#!/usr/bin/env node
// Standalone selector direction check. It encodes the selector JSON's query
// steps, reads venue data at one block, then makes one generic confirmation:
// edge.tokenIn and edge.tokenOut each occur exactly once in the prepared list.
import {createRequire} from 'node:module';
import {readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {fileURLToPath} from 'node:url';
import {dirname,resolve} from 'node:path';
const require=createRequire(new URL('../listener/package.json',import.meta.url));
const {Interface,AbiCoder,keccak256,getAddress}=require('ethers');
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const args=process.argv.slice(2);
const opt=(n,d)=>{const i=args.indexOf('--'+n);return i<0?d:args[i+1];};
const flag=n=>args.includes('--'+n);
const edgesPath=opt('edges'); if(!edgesPath) throw new Error('usage: --edges <edges.json[.gz]> [--selectors ...] [--sample 10] [--rpc URL] [--block latest] [--out report.json] [--strict]');
const rpc=opt('rpc','https://ethereum.publicnode.com'), block=opt('block','latest'), sampleSize=Number(opt('sample','10'));
const filter=(opt('selectors')||'').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean);
const outPath=opt('out');
const raw=readFileSync(edgesPath);
const payload=JSON.parse((edgesPath.endsWith('.gz')?gunzipSync(raw):raw).toString());
const edges=(Array.isArray(payload)?payload:payload.edges??payload.candidateInstances??[]).map(e=>({...e,selector:String(e.selector||'').toLowerCase(),poolAddress:String(e.poolAddress||e.callTarget||'').toLowerCase(),tokenIn:String(e.tokenIn||'').toLowerCase(),tokenOut:String(e.tokenOut||'').toLowerCase()}));
const selectors=[...new Set(edges.map(e=>e.selector))].filter(s=>!filter.length||filter.includes(s));
if(!selectors.length) throw new Error('no matching selectors');
const defs=new Map();
for(const s of selectors){const p=resolve(root,'listener/src/searcher/venues/selector-native/selector-'+s.slice(2)+'-family/selector-'+s.slice(2)+'.json');defs.set(s,JSON.parse(readFileSync(p,'utf8')));}
function queriesOf(def){
 const ds=def?.directionSupport;
 if(ds) return ds.options ? ds.options.map(o=>o.query??[]) : [ds.query??[]];
 const ids=(def?.programs??[]).filter(p=>p?.type==='independentIdentity');
 if(!ids.length) return [];
 return ids.map(p=>{
  const abi=p.values?.abi??{},reqs=p.binding?.flow?.steps?.[0]?.requests??[];
  return reqs.map(r=>{
   const alias=r.data?.args?.[0],sig=abi[alias]?.[0]??r.data?.args?.[1]??'';
   if(String(sig).includes('poolKeys('))return{id:'key',source:'poolKey',fields:['currency0','currency1']};
   return{method:sig,args:[]};
  });
 });
}
function paramsOf(e){let p=e.executionParams;if(typeof p==='string'){try{p=JSON.parse(p);}catch{p={};}}const m=new Map();for(const r of p?.recipes??[])for(const o of r.observed??[])m.set(o.key,o.value);for(const[k,v]of Object.entries(e))if(!m.has('edge.'+k))m.set('edge.'+k,v);return m;}
function edgeValue(e,path){const k=String(path).replace(/^\$edge\./,'');if(e[k]!==undefined&&e[k]!==null)return e[k];const m=paramsOf(e);return m.get('route.'+k)??m.get('descriptor.'+k)??m.get('edge.'+k);}
function v4Key(e){const m=paramsOf(e),g=k=>m.get('descriptor.poolKey.'+k);if(!g('currency0')||!g('currency1')||g('fee')===undefined||g('tickSpacing')===undefined||!g('hooks'))return null;return{currency0:getAddress(g('currency0')),currency1:getAddress(g('currency1')),fee:Number(g('fee')),tickSpacing:Number(g('tickSpacing')),hooks:getAddress(g('hooks'))};}
function v4Hash(k){return keccak256(AbiCoder.defaultAbiCoder().encode(['address','address','uint24','int24','address'],[k.currency0,k.currency1,k.fee,k.tickSpacing,k.hooks])).toLowerCase();}
function methodName(v){return String(v?.method??v??'').replace(/^\s*function\s+/,'').replace(/\s+view.*$/,'');}
function returnSig(n){if(n.startsWith('getPoolTokens'))return '(address[],uint256[],uint256)';if(/^(getCurrentTokens|getFinalTokens)/.test(n))return '(address[])';return '(address)';}
const ifaces=new Map();
function iface(n){if(!ifaces.has(n))ifaces.set(n,new Interface(['function '+n+' view returns '+returnSig(n)]));return ifaces.get(n);}
function encode(m,v){const n=methodName(m);const f=iface(n).getFunction(n.split('(')[0]);return iface(n).encodeFunctionData(f,v);}
function decode(m,data){const n=methodName(m);const f=iface(n).getFunction(n.split('(')[0]);return iface(n).decodeFunctionResult(f,data);}
async function batch(calls){const out=[];for(let i=0;i<calls.length;i+=40){const chunk=calls.slice(i,i+40);const body=chunk.map((c,j)=>({jsonrpc:'2.0',id:j+1,method:'eth_call',params:[{to:c.to,data:c.data},block]}));const r=await fetch(rpc,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const j=await r.json();if(!Array.isArray(j))throw new Error('RPC batch failed');j.sort((a,b)=>a.id-b.id);out.push(...j);}return out;}
function sample(sel){const seen=new Set(),out=[];for(const e of edges){if(e.selector!==sel)continue;const k=e.poolId||e.poolAddress;if(!k||seen.has(k))continue;seen.add(k);out.push(e);if(out.length===sampleSize)break;}return out;}
const samples=[];for(const s of selectors)samples.push(...sample(s));
const calls=[],index=new Map();
function add(to,data){const k=to+'|'+data;if(!index.has(k)){index.set(k,calls.length);calls.push({to,data});}}
function addDynamic(to,method){for(let i=0;i<8;i++)add(to,encode(method,[i]));const m=methodName(method);if(m.startsWith('underlying_coins')){const alt=m.replace(/^underlying_coins/,'coins');for(let i=0;i<8;i++)add(to,encode(alt,[i]));}}
for(const e of samples){const qs=queriesOf(defs.get(e.selector)); for(const steps of qs){for(const st of steps){if(st.source==='poolKey'||st.source==='self'||st.source==='native'||st.role==='count')continue;const av=(st.args??[]).map(x=>typeof x==='string'&&x.startsWith('$edge.')?edgeValue(e,x):x);if(av.some(x=>x===undefined||x===null))continue;if(st.from!==undefined)addDynamic(e.poolAddress,st.method);else add(e.poolAddress,encode(st.method,av));}}}
let got=[];try{got=await batch(calls);}catch(err){console.error('RPC failed:',err.message);}
const resultByKey=new Map();calls.forEach((c,i)=>resultByKey.set(c.to+'|'+c.data,got[i]));
function tokensFor(e,steps){const tokens=[];
 for(const st of steps){
  if(st.role==='count')continue;
  if(st.source==='self'){tokens.push(e.poolAddress);continue;}
  if(st.source==='native'){tokens.push('0x0000000000000000000000000000000000000000');continue;}
  if(st.source==='poolKey'){const k=v4Key(e);if(k)tokens.push(k.currency0.toLowerCase(),k.currency1.toLowerCase());continue;}
  const av=(st.args??[]).map(x=>typeof x==='string'&&x.startsWith('$edge.')?edgeValue(e,x):x);if(av.some(x=>x===undefined||x===null))continue;
  if(st.from!==undefined){
    const one=m=>{const out=[];for(let i=0;i<8;i++){const r=resultByKey.get(e.poolAddress+'|'+encode(m,[i]));if(!r||r.error||!r.result||r.result==='0x')continue;try{out.push(String(decode(m,r.result)[0]).toLowerCase());}catch{}}return out;};
    let xs=one(st.method);const m=methodName(st.method);if(!xs.length&&m.startsWith('underlying_coins'))xs=one(m.replace(/^underlying_coins/,'coins'));tokens.push(...xs);
  }
  else{const r=resultByKey.get(e.poolAddress+'|'+encode(st.method,av));if(!r||r.error||!r.result||r.result==='0x')continue;try{const out=decode(st.method,r.result);if(st.array||methodName(st.method).startsWith('getPoolTokens'))tokens.push(...out[0].map(x=>String(x).toLowerCase()));else tokens.push(String(out[0]).toLowerCase());}catch{}}
 }
 return tokens;
}
function evaluate(e){
 const qs=queriesOf(defs.get(e.selector));
 let lastTokens=[];
 if(!qs.length)return{status:'unverified',reason:'no query options'};
 for(const steps of qs){
  const tokens=tokensFor(e,steps); lastTokens=tokens;
  const hitsIn=tokens.filter(x=>x===e.tokenIn),hitsOut=tokens.filter(x=>x===e.tokenOut);
  if(hitsIn.length===1&&hitsOut.length===1&&e.tokenIn!==e.tokenOut){
   if(e.selector==='0x48c89491'){const k=v4Key(e);if(!k)continue;const id=v4Hash(k);if(id!==String(e.poolId).toLowerCase())continue;}
   return{status:'supported',tokens};
  }
 }
 if(!lastTokens.length)return{status:'unverified',reason:'no prepared tokens',tokens:lastTokens};
 return{status:'unsupported',reason:'no option matched',tokens:lastTokens};
}
const results=samples.map(e=>({selector:e.selector,pool:e.poolAddress,poolId:e.poolId??null,tokenIn:e.tokenIn,tokenOut:e.tokenOut,...evaluate(e)}));
const summary={};for(const s of selectors){const r=results.filter(x=>x.selector===s);summary[s]={total:r.length,supported:r.filter(x=>x.status==='supported').length,unsupported:r.filter(x=>x.status==='unsupported').length,unverified:r.filter(x=>x.status==='unverified').length};}
const report={rpc,block,edgesPath,sampleSize,summary,results};if(outPath)writeFileSync(outPath,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));if(flag('strict')&&results.some(x=>x.status!=='supported'))process.exitCode=1;
