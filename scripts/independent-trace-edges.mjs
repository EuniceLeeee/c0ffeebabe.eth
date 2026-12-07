// Standalone, read-only trace/receipt discovery. No candidate table or Graph input.
import assert from 'node:assert/strict';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {googleApi,sha} from './selector-query-client.mjs';
import {openReadyDiscoveryJob} from './ready-bigquery-sql.mjs';
import {decodeRow} from './bigquery-table.mjs';
import {renderSelectorTraceSourceSql} from './selector-trace-source-sql.mjs';
import {createRequire} from 'node:module';
import {poolIdLayouts} from './selector-sql-sources/trace-pool-id.mjs';
import {compileActionReceipts} from './selector-sql-sources/compile-action-receipts.mjs';
import {compileSettlementEvidence} from './selector-sql-sources/compile-settlement-evidence.mjs';
import {canonicalSwapTopics} from './selector-sql-sources/canonical-swap-decode.mjs';

export const ready21Window = {
  chainId:1, fromBlock:26377878, toBlock:26378389, transactions:'168648',
  firstTime:'2026-11-09T14:17:23.000000Z', lastTime:'2026-11-09T15:59:59.000000Z',
  headHash:'0x62b23cae3b410e09f24910f072a94e2a65b68917a91168dda8648e0d5375c618',
};
export const flowConfig = {
  native:'0x'+'0'.repeat(40),
  amountSwapSelector:'0x022c0d9f',amountSwapTopic:canonicalSwapTopics.v2,
  transferTopic:'0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
};

// Resolve activation at query generation with the same environment as live.
async function liveSelectorPredicate(withDiscovery = false) {
  const {enabledConversionDefinitions,enabledDiscoveryDefinitions} = await import('./selector-live-conversions.mjs');
  const selectors = (withDiscovery?enabledDiscoveryDefinitions():enabledConversionDefinitions()).map(definition => definition.selector).sort();
  for (const selector of selectors) assert.match(selector, /^0x[0-9a-f]{8}$/);
  return selectors.length ? '\nWHERE selector IN (' + selectors.map(s => "'" + s + "'").join(',') + ')' : '\nWHERE FALSE';
}

export async function renderIndependentTraceEdges(window, options = {}) {
  const {renderDirectSqlEdges} = await import('./selector-direct-f3-sql.mjs');
  return renderDirectSqlEdges(window, options, flowConfig, ()=>liveSelectorPredicate(options.familyDiscovery!==false));
}

// Research only. No production CLI / live projection selects this renderer.
export async function renderExperimentalTraceEdges(window, {liveSelectorsOnly = false, legacyCoordinates = false, fixedSource} = {}) {
  // Old query bytes are still needed to attest archived receipts offline.
  // A paid invocation always supplies a coverage-checked fixed source.
  let preamble='', canonicalCte='';
  if(fixedSource===undefined)preamble=renderSelectorTraceSourceSql({window,materialize:true})+';\n';
  else {
    assert(typeof fixedSource?.snapshotAt==='string'&&fixedSource.snapshotAt,'fixed trace snapshot required');
    const {fixedTraceRead}=await import('./selector-trace-store.mjs');
    canonicalCte='canonical_trace AS (\n'+fixedTraceRead(window,fixedSource.snapshotAt)+'\n), ';
  }
  const {build}=createRequire(new URL('../listener/package.json',import.meta.url))('esbuild');
  const bundle=await build({entryPoints:[fileURLToPath(new URL('./selector-sql-sources/trace-call-flows.mjs',import.meta.url))],
    bundle:true,platform:'browser',target:'es2020',format:'iife',globalName:'Discovery',minify:true,legalComments:'none',write:false});
  const quoted=values=>values.map(v=>"'"+v+"'").join(',');
  const poolCalls=poolIdLayouts.map(l=>"(f.to_address='"+l.emitter+"' AND LEFT(f.input,10)='"+l.action+"')").join(' OR ');
  const root=fileURLToPath(new URL('../',import.meta.url));
  const actionReceipts=compileActionReceipts(root);
  const {balanceActions,settlementProofs}=compileSettlementEvidence(root);
  const layouts=Object.values(actionReceipts);
  const actionTopics=[...new Set([...layouts.map(r=>r.topic),...Object.values(balanceActions).map(r=>r.topic)])];
  const getters=[...new Set(layouts.flatMap(r=>[...r.assets,r.snapshot?.read]).filter(s=>s?.startsWith('0x')))];
  const addressGetterMethods=quoted([...new Set(layouts.flatMap(r=>r.assets).filter(s=>s.startsWith('0x')))]);
  const readMethods=quoted(getters), actionMethods=quoted(Object.keys(actionReceipts));
  const outputMethods=quoted([...new Set([...getters,
    ...Object.keys(settlementProofs),
    ...Object.keys(actionReceipts).filter(selector=>actionReceipts[selector].transferProof)])]);
  const argIndices=layouts.flatMap(r=>Object.values(r.equals)).flatMap(ref=>/^arg(\d+)/.exec(ref)?.[1] ?? []);
  const actionPrefix=10 + 64*(1+Math.max(-1,...argIndices.map(Number)));
  const balanceInputs=Object.entries(balanceActions).map(([s,r])=>
    "WHEN LEFT(f.input,10)='"+s+"' THEN LEFT(f.input,"+Math.max(10+64*(1+r.recipientArg),actionReceipts[s]?actionPrefix:10)+")").join('\n        ');
  const settlementInputs=[...new Set(Object.values(settlementProofs).map(p=>p.batch?.take).filter(Boolean))]
    .map(s=>"WHEN LEFT(f.input,10)='"+s+"' THEN LEFT(f.input,202)").join('\n        ');
  const topics=quoted([...new Set([flowConfig.transferTopic, flowConfig.amountSwapTopic,...poolIdLayouts.map(l=>l.topic),
    ...actionTopics,...layouts.map(r=>r.snapshot?.topic).filter(Boolean)])]);
  return `${preamble}CREATE TEMP FUNCTION traceFlows(
  frames ARRAY<STRUCT<path STRING, ok BOOL, kind STRING, sender STRING, target STRING, input STRING, value STRING, output STRING>>,
  logs ARRAY<STRUCT<idx FLOAT64, emitter STRING, topics ARRAY<STRING>, data STRING>>
) RETURNS ARRAY<STRUCT<selector STRING, poolAddress STRING, poolId STRING, tokenIn STRING, tokenOut STRING,
  evidence STRING, callPath STRING, receiptIndices STRING, selectorTarget STRING, innerSwapPath STRING,
  amountPoolOutRaw STRING, amountReceivedOutRaw STRING, amountVenueInRaw STRING, amountPayerInRaw STRING,
  conflictingFlow STRUCT<tokenIn STRING,tokenOut STRING,evidence STRING,receiptIndices STRING>>>
LANGUAGE js AS r'''
${bundle.outputFiles[0].text}
return Discovery.traceCallFlows(frames, logs, ${JSON.stringify({...flowConfig,actionReceipts,balanceActions,settlementProofs})});
''';

WITH ${canonicalCte}${legacyCoordinates ? 'observations' : 'observedCalls'} AS (
  SELECT t.tx_hash AS txHash, e.*
  FROM canonical_trace AS t
  CROSS JOIN UNNEST(traceFlows(
    ARRAY(SELECT AS STRUCT f.trace_address, f.status=1, IF(f.trace_type='call',f.call_type,f.trace_type),
      f.from_address, f.to_address,
      CASE WHEN ${poolCalls} THEN f.input
        ${settlementInputs}
        ${balanceInputs}
        WHEN LEFT(f.input,10) IN (${actionMethods}) THEN LEFT(f.input,${actionPrefix})
        WHEN LEFT(f.input,10) IN (${readMethods}) THEN LEFT(f.input,75)
        WHEN LEFT(f.input,10) IN ('0xa9059cbb','0x23b872dd') THEN LEFT(f.input,203)
        WHEN LEFT(f.input,10)='${flowConfig.amountSwapSelector}' THEN LEFT(f.input,202)
        ELSE LEFT(f.input,10) END, f.value,
      CASE WHEN f.input IN (${addressGetterMethods}) AND f.call_type='staticcall'
        AND REGEXP_CONTAINS(f.output,r'^0x0{24}[0-9a-f]{40}(?:00)*$') THEN LEFT(f.output,66)
        WHEN LEFT(f.input,10) IN ('0xa9059cbb','0x23b872dd',${outputMethods}) THEN LEFT(f.output,67)
        ELSE NULL END
      FROM UNNEST(t.traces) f WITH OFFSET AS ord ORDER BY ord),
    ARRAY(SELECT AS STRUCT CAST(l.log_index AS FLOAT64), l.log_address,
        IF(keepBody,l.topics,ARRAY<STRING>[]), IF(keepBody,l.data,NULL)
      FROM UNNEST(t.logs) l
      CROSS JOIN UNNEST([LOWER(l.topics[SAFE_OFFSET(0)]) IN (${topics})]) AS keepBody
      ORDER BY l.log_index)
  )) e WHERE t.receipt_status=1
)${legacyCoordinates ? '' : `, observations AS (
  SELECT o.* REPLACE(IF(poolId IS NULL, poolAddress, selectorTarget) AS poolAddress),
    o.poolAddress AS observedPoolAddress
  FROM observedCalls AS o
)`}
SELECT selector, poolAddress, poolId, tokenIn, tokenOut,${legacyCoordinates ? '' : '\n  IF(MIN(selectorTarget) = MAX(selectorTarget), MIN(selectorTarget), NULL) AS callTarget,'}
  TRUE AS observedTargetSelector, FALSE AS verified, COUNT(*) AS observations,
  ARRAY_AGG(DISTINCT evidence ORDER BY evidence) AS evidenceTypes,
  ARRAY_AGG(STRUCT(txHash,selectorTarget,${legacyCoordinates ? '' : 'observedPoolAddress,'}callPath,innerSwapPath,receiptIndices,evidence,amountPoolOutRaw,amountReceivedOutRaw,amountVenueInRaw,amountPayerInRaw,conflictingFlow)
    ORDER BY conflictingFlow.tokenIn IS NULL,txHash,callPath,receiptIndices LIMIT 1)[OFFSET(0)] AS example
FROM observations${liveSelectorsOnly ? await liveSelectorPredicate() : ''}
GROUP BY selector,poolAddress,poolId,tokenIn,tokenOut
ORDER BY selector,poolAddress,poolId,tokenIn,tokenOut;`;
}

async function main() {
  const {values:v} = parseArgs({options:{window:{type:'string'},out:{type:'string'},'sql-only':{type:'boolean'},
    'live-selectors-only':{type:'boolean',default:false},'snapshot-at':{type:'string'},'max-bytes':{type:'string'},
    'parquet-store':{type:'string'},selectors:{type:'string'},'verify-no-regression':{type:'string'}}});
  const window = v.window ? JSON.parse(readFileSync(v.window)) : ready21Window;
  const liveSelectorsOnly = v['live-selectors-only'], asOf=v['snapshot-at'];
  const explicitSelectors = v.selectors !== undefined
    ? [...new Set(v.selectors.split(',').map(s => s.trim().toLowerCase()).filter(Boolean))].sort()
    : null;
  if (explicitSelectors !== null) {
    assert(explicitSelectors.length > 0, 'empty --selectors');
    for (const selector of explicitSelectors) assert.match(selector, /^0x[0-9a-f]{8}$/);
  }
  const filterBySelectors = liveSelectorsOnly || explicitSelectors !== null;
  const maximumBytesBilled=v['max-bytes']??String(16*2**30);
  assert(/^[1-9][0-9]{0,18}$/.test(maximumBytesBilled)&&BigInt(maximumBytesBilled)<=9223372036854775807n,'invalid positive --max-bytes ceiling');
  if (v['sql-only']) {
    const fixedSource=asOf===undefined?undefined:{snapshotAt:asOf};
    process.stdout.write(await renderIndependentTraceEdges(window,{liveSelectorsOnly,fixedSource})+'\n');return;
  }
  assert(v.out,'Specify --out <output directory>');
  const dir=resolve(v.out);
  const {fixedTraceRead}=await import('./selector-trace-store.mjs');
  if(asOf!==undefined)fixedTraceRead(window,asOf); // reject malformed explicit pins early
  const {DEFAULT_PARQUET_STORE_URI,verifyParquetStoreCoverage,runParquetCombinedEdgesAndCensus,withColabA100AutoSession}=await import('../listener/src/searcher/parquet-trace-engine.ts');
  const {augmentSqlWithHookDataState,mergeSelectorTxCounts}=await import('../listener/src/searcher/sql-incremental-window-cli.ts');
  const {enabledEdgeDiscoveryDefinitions}=await import('./selector-live-conversions.mjs');
  const storeUri=v['parquet-store']??DEFAULT_PARQUET_STORE_URI;
  const selectors=explicitSelectors ?? (liveSelectorsOnly?enabledEdgeDiscoveryDefinitions().map(d=>d.selector):[]);
  const t0=Date.now();
  const scoped=await withColabA100AutoSession(async()=>{
    const pinned=await verifyParquetStoreCoverage({storeUri,targetWindow:window});
    assert(pinned?.snapshotAt&&pinned.coverage,'independent discovery requires proven fixed trace coverage');
    const snapshotAt=asOf??pinned.snapshotAt;
    const sql=await renderIndependentTraceEdges(window,{liveSelectorsOnly:filterBySelectors,fixedSource:{snapshotAt}});
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'query.sql'),sql,{flag:'wx'});
    const jobId='parquet_edges_'+window.fromBlock+'_'+window.toBlock+'_'+sha(sql).slice(0,16);
    console.error(jobId);
    const augmentedEdgeSql=augmentSqlWithHookDataState(sql,filterBySelectors?selectors:undefined);
    const pqRes=await runParquetCombinedEdgesAndCensus({
      storeUri,
      augmentedEdgeSql,
      selectors,
      allSelectors:!filterBySelectors,
      includePhysicalExclusion:false,
      winFrom:window.fromBlock,
      winTo:window.toBlock,
      mergeCensus:(prior,delta,limit)=>filterBySelectors
        ? mergeSelectorTxCounts({selectors,prior,delta,maxUncoveredTargets:limit})
        : {},
    });
    return {pinned,snapshotAt,sql,jobId,pqRes};
  });
  const {pinned,snapshotAt,sql,jobId,pqRes}=scoped.result;
  const colabSession=scoped.colabSession??pqRes.colabSession;
  const edges=pqRes.edges.map(({hookDataState:_h,...rest})=>rest);
  const bytes=JSON.stringify(edges,null,2)+'\n';
  writeFileSync(join(dir,'edges.json'),bytes,{flag:'wx'});
  const summary={window,familyDiscoveryVersion:2,sourceSnapshotAt:snapshotAt,sourceCoverage:pinned.coverage,sourceCoverageJobId:pinned.jobId,jobId,storeUri,maximumBytesBilled,sqlSha256:sha(sql),edgesSha256:sha(bytes),total:edges.length,liveSelectorsOnly:filterBySelectors,
    ...(explicitSelectors ? {targetSelectors:explicitSelectors} : {}),
    observations:edges.reduce((count,e)=>count+Number(e.observations),0),
    bytesBilled:'0',
    elapsedMs:Date.now()-t0,
    ...(colabSession?{colabSession}:{})};
  let totalLost=0;
  if (v['verify-no-regression']) {
    const baselinePath=resolve(v['verify-no-regression']);
    const baselineAll=JSON.parse(readFileSync(baselinePath,'utf8'));
    assert(Array.isArray(baselineAll),`Baseline edges file must contain a JSON array: ${baselinePath}`);
    const edgeKey=e=>[e.selector,e.poolAddress,e.poolId??'',e.tokenIn,e.tokenOut].map(x=>String(x).toLowerCase()).join('\t');
    const selSet=filterBySelectors?new Set(selectors.map(s=>s.toLowerCase())):null;
    const scopedBaseline=selSet?baselineAll.filter(e=>selSet.has(String(e.selector).toLowerCase())):baselineAll;
    const baseBySel=new Map();
    const newBySel=new Map();
    const allSels=new Set(selSet??[]);
    for (const e of scopedBaseline) {
      const sel=String(e.selector).toLowerCase();
      allSels.add(sel);
      if (!baseBySel.has(sel)) baseBySel.set(sel,new Map());
      baseBySel.get(sel).set(edgeKey(e),e);
    }
    for (const e of edges) {
      const sel=String(e.selector).toLowerCase();
      allSels.add(sel);
      if (!newBySel.has(sel)) newBySel.set(sel,new Map());
      newBySel.get(sel).set(edgeKey(e),e);
    }
    const perSelector={};
    let totalAdded=0;
    for (const sel of [...allSels].sort()) {
      const bMap=baseBySel.get(sel)??new Map();
      const nMap=newBySel.get(sel)??new Map();
      const lost=[],added=[];
      for (const k of bMap.keys()) if (!nMap.has(k)) lost.push(k);
      for (const k of nMap.keys()) if (!bMap.has(k)) added.push(k);
      totalLost+=lost.length;
      totalAdded+=added.length;
      perSelector[sel]={baselineCount:bMap.size,newCount:nMap.size,lostCount:lost.length,addedCount:added.length,sampleLost:lost.slice(0,10),sampleAdded:added.slice(0,10)};
    }
    const regressionReport={baselinePath,baselineTotal:baselineAll.length,scopedBaselineTotal:scopedBaseline.length,newTotal:edges.length,lostCount:totalLost,addedCount:totalAdded,perSelector};
    writeFileSync(join(dir,'regression-diff.json'),JSON.stringify(regressionReport,null,2)+'\n',{flag:'wx'});
    summary.regressionDiff={scopedBaselineTotal:scopedBaseline.length,newTotal:edges.length,lostCount:totalLost,addedCount:totalAdded};
  }
  writeFileSync(join(dir,'manifest.json'),JSON.stringify(summary,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify(summary));
  if (v['verify-no-regression']) {
    assert.equal(totalLost,0,`Regression detected: lost ${totalLost} baseline edge(s); see ${join(dir,'regression-diff.json')}`);
  }
}
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
  main().catch(e=>{console.error(e.message);process.exitCode=1;});
