import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,writeFile,access} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {gzipSync,gunzipSync} from 'node:zlib';
import {Interface,FunctionFragment} from '../listener/node_modules/ethers/lib.esm/index.js';
import {exportIndependentLive,projectIndependentRows} from './selector-independent-live-export.mjs';
import {renderIndependentTraceEdges,ready21Window as window} from './independent-trace-edges.mjs';
import {sqlDirectionId} from '../listener/src/searcher/sql-edge-price-index.ts';
import {loadLiveSqlTables} from '../listener/src/searcher/sql-live-tables.ts';
import {selectorFundingInstanceKey} from '../listener/src/searcher/venues/selector-native-funding-definition.ts';
import {selectorAssetOfferKey} from '../listener/src/searcher/venues/selector-execution-keys.ts';
import {enabledConversionDefinitions} from './selector-live-conversions.mjs';
import {compileSqlExecutionParamPlan} from './selector-execution-param-plan.mjs';

const H=b=>createHash('sha256').update(b).digest('hex'),a=c=>'0x'+c.repeat(40),w=c=>'0x'+c.repeat(64);
const sel='0x128acb08',pool=a('1'),t0=a('0'),t1=a('b'),weth='0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const row=(s={})=>({selector:sel,poolAddress:pool,callTarget:pool,poolId:null,tokenIn:t0,tokenOut:t1,verified:false,observedTargetSelector:true,observations:'1',
  evidenceTypes:['subtree-net-flow'],example:{txHash:w('c'),callPath:'1,0',selectorTarget:pool,evidence:'subtree-net-flow'},...s});
const defs=(programs=[])=>new Map([[sel,{programs}],['0x022c0d9f',{programs:[]}]]);
test('uniform execution evidence keeps the original direction ID and cannot overwrite JSON policy or runtime amounts',()=>{
 const d=enabledConversionDefinitions().find(x=>x.selector===sel),registry=new Map([[sel,d]]);
 const plan=compileSqlExecutionParamPlan(d);
 const observed=plan.recipes.map(recipe=>{
   const field=recipe.requirements.find(q=>q.sources.some(s=>s.kind==='direction-asset'));assert(field);
   return {index:recipe.index,observed:[{key:field.key,kind:'direction-asset',value:t1}],missing:[]};
 });
 const p={definitionSha256:H(JSON.stringify(d)),recipes:observed};
 const project=(payload,consensus='uniform')=>projectIndependentRows([row({paramConsensus:consensus,executionParams:JSON.stringify(payload)})],[],registry);
 const plain=projectIndependentRows([row()],[],registry).accepted[0],mapped=project(p).accepted[0];
 assert.equal(plain.candidateInstanceKey,mapped.candidateInstanceKey);assert.deepEqual(mapped.executionParamEvidence.recipes,p.recipes);
 assert.throws(()=>project(p,'nonuniform'),/winning value/);
 assert.throws(()=>project({...p,definitionSha256:'f'.repeat(64)}),/execution JSON/);
 for(const k of ['amountIn','maxBorrow']){
   const forged=structuredClone(p);forged.recipes[0].observed=[{key:k,kind:'argument',value:'100'}];
   assert.throws(()=>project(forged),/trace cannot replace/);
 }
});
function old(r,extra={}){const c={chainId:1,selector:r.selector,poolAddress:r.poolAddress,poolId:r.poolId,poolNamespace:null,tokenIn:r.tokenIn,
  tokenInId:null,tokenOut:r.tokenOut,tokenOutId:null,...extra};return {candidateInstanceKey:sqlDirectionId(c),...c};}
const logical=[{binding:{stateBinding:{poolNamespace:'opaque'},nomination:{poolNamespace:'opaque'}}}];
test('one upstream row → one original public ID; native not WETH, no opposite or historical-only additions',()=>{
  const r=row(),prior=[old(row({tokenIn:t1,tokenOut:t0}))],out=projectIndependentRows([r],prior,defs());
  assert.deepEqual(out.accepted,[old(r)]);assert.equal(out.accepted[0].tokenIn,t0);assert.equal(out.preserved,0);
  assert.throws(()=>projectIndependentRows([r,r],[],defs()),/duplicate/);
});
test('full poolId, compatible previously unqualified keys and new namespaces remain distinct',()=>{
  const x=row({poolId:w('1')}),y=row({poolId:w('2')});
  const p=projectIndependentRows([x,y],[old(x)],defs(logical));
  assert.deepEqual(p.accepted,[old(x),old(y,{poolNamespace:'opaque'})]);assert.equal(p.preserved,1);
});
test('distinct historical IDs block only their direction for address and shared pools', () => {
  for (const {edge, alternative, programs} of [
    {edge: row(), alternative: {tokenInId: '17'}, programs: []},
    {edge: row({poolId: w('1')}), alternative: {poolNamespace: 'contract-pool-id'},
      programs: [{binding: {stateBinding: {poolNamespace: 'contract-pool-id'}}}]},
  ]) {
    const reverse = row({...edge, tokenIn: edge.tokenOut, tokenOut: edge.tokenIn});
    const previous = [old(edge), old(edge, alternative), old(reverse)];
    const result = projectIndependentRows([edge, reverse], previous, defs(programs));
    assert.deepEqual(result.accepted, [old(reverse)]);
    assert.deepEqual(result.aliases, []);
    assert.equal(result.rejected.length, 1);
    const [conflict] = result.rejected;
    assert.equal(conflict.rowIndex, 0);
    assert.equal(conflict.reason, 'multiple-prior-public-ids-for-this-upstream-key');
    assert.deepEqual(conflict.priorIds, previous.slice(0, 2).map(p => p.candidateInstanceKey));
  }
});
test('an exact old ID and the reverse-direction history cannot override the receiving namespace; legacy null stays null',()=>{
  const x=row({poolId:w('a')}),reverse={...x,tokenIn:x.tokenOut,tokenOut:x.tokenIn};
  for(const historic of [x,reverse]){
    const p=projectIndependentRows([x],[old(historic,{poolNamespace:'retired'})],defs(logical));
    assert.equal(p.accepted.length,0);assert.equal(p.rejected[0].reason,'prior-and-declared-pool-namespace-disagree');
  }
  const exactNs=old(x,{poolNamespace:'opaque'}),unqualified=old(x);
  assert.deepEqual(projectIndependentRows([x],[exactNs],defs(logical)).accepted,[exactNs]);
  assert.deepEqual(projectIndependentRows([x],[unqualified],defs(logical)).accepted,[unqualified]);
  assert.equal(projectIndependentRows([x],[exactNs],defs()).rejected[0].reason,'pool-namespace-not-uniquely-evidenced');
  const another={binding:{nomination:{poolNamespace:'alternative'}}};
  assert.equal(projectIndependentRows([x],[exactNs],defs([...logical,another])).rejected[0].reason,'pool-namespace-not-uniquely-evidenced');
});
test('missing pool/asset IDs, conflicting scopes and different execution target are not invented',()=>{
  const x=row({poolId:w('a')});
  assert.equal(projectIndependentRows([x],[],defs()).rejected[0].reason,'pool-namespace-not-uniquely-evidenced');
  assert.equal(projectIndependentRows([row()],[],defs(logical)).rejected[0].reason,'required-logical-pool-id-absent');
  assert.equal(projectIndependentRows([row()],[old(row(),{tokenInId:'17'})],defs()).rejected[0].reason,'upstream-movements-do-not-identify-asset-subtypes');
  const outer=row({observations:'7',example:{...row().example,selectorTarget:a('2')}});
  const [r]=projectIndependentRows([outer],[],defs()).rejected;assert.equal(r.poolAddress,pool);assert.equal(r.example.selectorTarget,a('2'));
  assert.equal(r.reason,'example-call-target-differs-from-physical-pool');assert.equal(r.observations,'7');
  assert.throws(()=>projectIndependentRows([row({verified:true})],[],defs()),/evidence/);
});
test('shared entry, full pool ID and direction survive projection; legacy address is a lookup alias only',()=>{
  const selector='0x52bbbe29', vault='0xba12222222228d8ba445958a75a0704d566bf2c8';
  const definitions=new Map([[selector,{programs:logical}]]),evidence='vault-swap-poolid';
  const shared=row({selector,poolAddress:vault,callTarget:vault,poolId:pool+'0'.repeat(24),
    evidenceTypes:[evidence],example:{...row().example,selectorTarget:vault,observedPoolAddress:pool,evidence}});
  const historical=old({...shared,poolAddress:pool}), canonical=old(shared,{poolNamespace:'opaque'});
  const projected=projectIndependentRows([shared],[historical,canonical],definitions);
  assert.deepEqual(projected.accepted,[canonical]);
  assert.deepEqual(projected.aliases,[{previous:historical.candidateInstanceKey,current:canonical.candidateInstanceKey}]);
  for(const changed of [{callTarget:null},{callTarget:pool},{example:{...shared.example,selectorTarget:pool}},
    {evidenceTypes:['subtree-net-flow'],example:{...shared.example,evidence:'subtree-net-flow'}}]){
    assert.equal(projectIndependentRows([{...shared,...changed}],[],definitions).accepted.length,0);
  }
});
async function fixture(familyDiscovery=true) {
  const dir=await mkdtemp(join(tmpdir(),'independent-projection-test-')), rows=[row(),row({tokenIn:t1,tokenOut:t0})];
  rows[0].example.note='escaped }" string – '+'x'.repeat(70001); // span an input chunk
  const put=async(name,b)=>{await writeFile(join(dir,name),b);return H(b);};
  const sql=await renderIndependentTraceEdges(window,{liveSelectorsOnly:true,familyDiscovery});
  const edgesSha256=await put('edges.json',JSON.stringify(rows,null,2)+'\n');
  const manifest={window,total:2,liveSelectorsOnly:true,observations:2,edgesSha256,sqlSha256:H(sql),...(familyDiscovery?{familyDiscoveryVersion:1}:{})};
  const upstream=join(dir,'manifest.json'),upstreamSha256=await put('manifest.json',JSON.stringify(manifest));
  const sig='function flashLoan(address,uint256,bytes)',iface=new Interface([sig]),selector=FunctionFragment.from(sig).selector,provider=a('8');
  const fundingRow={offerKey:selectorAssetOfferKey(selectorFundingInstanceKey({chainId:1,provider,asset:weth,selector,signature:sig}),{address:weth}),
    provider,selector,asset:weth,input:iface.encodeFunctionData(selector,[weth,1,'0x']),callback:FunctionFragment.from('function onMorphoFlashLoan(uint256,bytes)').selector,
    block_number:window.toBlock,block_hash:window.headHash,tx_hash:w('b'),transaction_index:0,trace_address:'',callback_path:'0',observations:1};
  const funding=join(dir,'funding.json'),fundingSha256=await put('funding.json',JSON.stringify({format:'sql-live-funding/v1',chainId:1,window,failures:[],rows:[fundingRow],
    sourceCoverage:{firstBlock:String(window.fromBlock),lastBlock:String(window.toBlock),head:window.headHash,transactions:window.transactions,distinctTx:window.transactions,activeHashes:'512',missingTraces:'0'}}));
  return {dir,rows,manifest,put,args:{upstream,upstreamSha256,noPrior:true,funding,fundingSha256,out:join(dir,'out')}};
}
test('filtered JSON + independent funding are sealed/read by the native loader; full source is retained; no overwrite',async()=>{
  const {dir,args}=await fixture(),result=await exportIndependentLive(args);
  assert.equal(result.accepted,2);const loaded=await loadLiveSqlTables(join(args.out,'sql-live-input.json'),result.inputSha256);
  assert.equal(loaded.edges.length,2);assert.equal(loaded.fundingAssets.length,1);
  assert.equal(H(await readFile(join(args.out,'upstream-edges.json'))),H(await readFile(join(dir,'edges.json'))));
  await assert.rejects(exportIndependentLive(args),/EEXIST/);
});
test('an enabled credit direction survives export, sealing and loading with its original SQL key',async()=>{
  // Public direction and witness from f88b; only the packaging window and funding are fixtures.
  const vault='0xee327311d8640156e87ec33ea55fcbf2309e0ce6',evidence='family-ordered-child-accounting';
  const f=await fixture(),credit=row({selector:'0x032d2276',poolAddress:vault,callTarget:vault,
    tokenIn:'0x1202f5c7b4b9e47a1a484e8b270be34dbbc75055',tokenOut:'0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    observations:'2',evidenceTypes:[evidence],paramConsensus:'not-declared',executionParams:null,
    example:{txHash:'0xf88b498b835279ec9de597c7360ca21b7e8803053b442a04c5fc664e04e39970',callPath:'0,1,2',
      selectorTarget:vault,observedPoolAddress:vault,evidence,receiptIndices:'166,168'}});
  const edgesSha256=await f.put('edges.json',JSON.stringify([credit]));
  const upstreamSha256=await f.put('manifest.json',JSON.stringify({...f.manifest,total:1,observations:2,edgesSha256}));
  const projected=await exportIndependentLive({...f.args,upstreamSha256});
  assert.equal(projected.source,1);assert.equal(projected.accepted,1);assert.equal(projected.rejected,0);
  const input=await loadLiveSqlTables(join(f.args.out,'sql-live-input.json'),projected.inputSha256);
  const [edge]=input.edges;assert.equal(input.edges.length,1);assert.equal(input.fundingAssets.length,1);
  assert.deepEqual([edge.selector,edge.poolAddress,edge.poolId,edge.tokenIn,edge.tokenOut],
    [credit.selector,vault,null,credit.tokenIn,credit.tokenOut]);
  assert.equal(edge.candidateInstanceKey,sqlDirectionId(edge));
  assert.deepEqual(edge.executionParamEvidence,{consensus:'not-declared'});
  const [preserved]=JSON.parse(await readFile(join(f.args.out,'upstream-edges.json')));assert.deepEqual(preserved,credit);
});
test('full archival JSONL stream requires congruent raw AND filtered hashes; swaps-only cannot produce live input',async()=>{
  const f=await fixture(),credit=row({selector:'0x032d2276'}),filtered=[credit,...f.rows];
  const rows=[row({selector:'0x00000000'}),...filtered,row({selector:'0x91dd7346'})];
  const tsv=r=>[r.selector,r.poolAddress,r.poolId??'',r.tokenIn,r.tokenOut].join('\t')+'\n';
  const edgesSha256=await f.put('archive.gz',gzipSync(rows.map(r=>JSON.stringify(r)+'\n').join('')));
  const m={format:'independent-discovery-archive/v1',familyDiscoveryVersion:1,window,mode:'all',edgeFile:'archive.gz',edgesSha256,total:5,
    keySha256:H(rows.map(tsv).join('')),fullSqlSha256:H(await renderIndependentTraceEdges(window)),
    filtered:{rows:3,sqlSha256:f.manifest.sqlSha256,keySha256:H(filtered.map(tsv).join(''))}};
  const args={upstream:f.args.upstream,noPrior:true,swapsOnly:true,out:f.args.out};
  let upstreamSha256=await f.put('manifest.json',JSON.stringify({...m,filtered:{...m.filtered,keySha256:'0'.repeat(64)}}));
  await assert.rejects(exportIndependentLive({...args,upstreamSha256}),/filtered keys/);
  upstreamSha256=await f.put('manifest.json',JSON.stringify(m));
  const result=await exportIndependentLive({...args,upstreamSha256});assert.equal(result.rawRows,5);assert.equal(result.source,3);
  assert.equal(result.familyDiscoveryVersion,1);assert.equal(result.accepted,3);assert.equal(result.rejected,0);
  const candidates=gunzipSync(await readFile(join(args.out,'candidate-instances.ndjson.gz'))).toString().trim().split('\n').map(s=>JSON.parse(s));
  assert.equal(candidates.filter(e=>e.selector===credit.selector).length,1);
  await assert.rejects(access(join(args.out,'sql-live-input.json')));assert.equal(result.inputSha256,undefined);
  assert.equal(gunzipSync(await readFile(join(args.out,'upstream-edges.jsonl.gz'))).toString().trim().split('\n').length,5);
});
test('old unversioned receipts reopen with old SQL only; mixed generations cannot certify full or filtered results',async()=>{
  const f=await fixture(false),args={upstream:f.args.upstream,noPrior:true,swapsOnly:true,out:f.args.out};
  const newFiltered=H(await renderIndependentTraceEdges(window,{liveSelectorsOnly:true,familyDiscovery:true}));
  assert.notEqual(newFiltered,f.manifest.sqlSha256);
  for(const changed of [{sqlSha256:newFiltered},{familyDiscoveryVersion:1},{familyDiscoveryVersion:2}]){
    const upstreamSha256=await f.put('manifest.json',JSON.stringify({...f.manifest,...changed}));
    await assert.rejects(exportIndependentLive({...args,upstreamSha256}),/SQL|version/);
  }
  const tsv=f.rows.map(r=>[r.selector,r.poolAddress,'',r.tokenIn,r.tokenOut].join('\t')+'\n').join('');
  const edgesSha256=await f.put('archive.gz',gzipSync(f.rows.map(r=>JSON.stringify(r)+'\n').join('')));
  const archive={format:'independent-discovery-archive/v1',window,mode:'filtered',edgeFile:'archive.gz',edgesSha256,total:2,
    keySha256:H(tsv),fullSqlSha256:H(await renderIndependentTraceEdges(window,{familyDiscovery:false})),
    filtered:{rows:2,sqlSha256:f.manifest.sqlSha256,keySha256:H(tsv)}};
  const newFull=H(await renderIndependentTraceEdges(window,{familyDiscovery:true}));
  for(const fields of [{fullSqlSha256:newFull},{familyDiscoveryVersion:1,filtered:{...archive.filtered,sqlSha256:newFiltered}}]){
    const upstreamSha256=await f.put('manifest.json',JSON.stringify({...archive,...fields}));
    await assert.rejects(exportIndependentLive({...args,upstreamSha256}),/full discovery SQL/);
  }
  const upstreamSha256=await f.put('manifest.json',JSON.stringify(archive));
  const restored=await exportIndependentLive({...args,upstreamSha256});assert.equal(restored.accepted,2);
  assert.equal(Object.hasOwn(restored,'familyDiscoveryVersion'),false);
});
test('mismatched SQL, incorrect mode, replaced edge file or credentialless funding substitution are rejected',async()=>{
  const f=await fixture();
  await assert.rejects(exportIndependentLive({...f.args,fundingSha256:'1'.repeat(64)}),/digest mismatch/);
  for(const [changed,err] of [[{liveSelectorsOnly:false},/filtered/],[{sqlSha256:'1'.repeat(64)},/SQL/],[{edgesSha256:'1'.repeat(64)},/bytes differ/]]){
    const upstreamSha256=await f.put('manifest.json',JSON.stringify({...f.manifest,...changed}));
    await assert.rejects(exportIndependentLive({...f.args,upstreamSha256}),err);
  }
});
test('funding coverage is pinned to the swap transaction census and optional window metadata; original nested evidence stays supported',async()=>{
  const f=await fixture(),orig=JSON.parse(await readFile(f.args.funding));
  const exportFunding=async doc=>exportIndependentLive({...f.args,fundingSha256:await f.put('funding.json',JSON.stringify(doc))});
  await assert.rejects(exportFunding({...orig,sourceCoverage:{...orig.sourceCoverage,transactions:'2',distinctTx:'2'}}));
  for(const mismatch of [{transactions:'1'},{lastTime:'2026-11-09T15:59:58.000000Z'},{firstTime:'2026-11-09T14:17:24.000000Z'},{chainId:2}]){
    await assert.rejects(exportFunding({...orig,window:{...orig.window,...mismatch}}));
  }
  const {sourceCoverage,...nested}=orig;
  nested.window={fromBlock:window.fromBlock,toBlock:window.toBlock,headHash:window.headHash};
  nested.provenance={trace:{coverage:sourceCoverage}};
  assert.equal((await exportFunding(nested)).fundingOffers,1);
});
