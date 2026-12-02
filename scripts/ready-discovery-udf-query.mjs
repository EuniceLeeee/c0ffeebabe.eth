#!/usr/bin/env node
// Bounded experiment runner reading GCS Parquet (eth_mainnet_raw_window) via Colab A100
// (auto-start via start-colab-a100.sh -> DuckDB query -> auto-stop via stop-colab-a100.sh).
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const [mode, directory, ...restArgs] = process.argv.slice(2);
assert(['dry-run', 'submit', 'status', 'download'].includes(mode), 'Use dry-run|submit|status|download OUTPUT_DIRECTORY [--parquet-store URI]');
assert(directory?.startsWith('/'), 'Absolute evidence directory required');

let parquetStoreOverride;
for (let i = 0; i < restArgs.length; i++) {
  if (restArgs[i] === '--parquet-store') {
    parquetStoreOverride = restArgs[++i];
  }
}

const read = (name) => JSON.parse(readFileSync(resolve(directory, name), 'utf8'));
const save = (name, value) => writeFileSync(resolve(directory, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const hash = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

const plan = read('full-query-plan.json');
const sql = readFileSync(resolve(directory, 'full-query.sql'), 'utf8');
assert.equal(hash(sql), plan.sqlSha256);

const {
  DEFAULT_PARQUET_STORE_URI,
  readParquetStoreManifest,
  runParquetSqlQuery,
  selectOverlappingShardUris,
  withColabA100AutoSession,
} = await import('../listener/src/searcher/parquet-trace-engine.ts');

const storeUri = parquetStoreOverride ?? plan.parquetStoreUri ?? DEFAULT_PARQUET_STORE_URI;
const requestedWin = plan.sourcePin?.window ?? plan.window ?? null;
const jobId = `mev_discovery_parquet_${hash({ sql, storeUri, requestedWin }).slice(0, 24)}`;

function loadRulesJson() {
  for (const cand of [
    resolve(directory, 'discovery-rules.json'),
    resolve(dirname(directory), 'discovery-rules.json'),
  ]) {
    if (existsSync(cand)) return JSON.parse(readFileSync(cand, 'utf8'));
  }
  for (const cand of [
    resolve(directory, 'query-parameters.json'),
    resolve(dirname(directory), 'query-parameters.json'),
  ]) {
    if (existsSync(cand)) {
      const params = JSON.parse(readFileSync(cand, 'utf8'));
      const entry = params.find((p) => p.name === 'discovery_rules_json');
      if (entry?.parameterValue?.value) return JSON.parse(entry.parameterValue.value);
    }
  }
  return null;
}

if (mode === 'dry-run') {
  const manifest = await readParquetStoreManifest(storeUri);
  const fromBlock = requestedWin?.fromBlock ?? manifest.window.fromBlock;
  const toBlock = requestedWin?.toBlock ?? manifest.window.toBlock;
  const shardUris = await selectOverlappingShardUris(storeUri, fromBlock, toBlock, manifest);
  save('verified-source.json', { storeUri, window: { ...manifest.window, fromBlock, toBlock }, shardCount: shardUris.length });
  save('full-dry-run.json', {
    executionTarget: 'colab-a100',
    storeUri,
    fromBlock,
    toBlock,
    shardCount: shardUris.length,
    configuration: { query: { query: sql } },
    statistics: { totalBytesProcessed: '0' },
  });
  console.log(JSON.stringify({ phase: 'full-dry-run-passed', bytes: 0, shardCount: shardUris.length, families: plan.familyCount, sourceRows: manifest.window.transactions, jobId }));
} else if (mode === 'submit') {
  const dry = existsSync(resolve(directory, 'full-dry-run.json')) ? read('full-dry-run.json') : null;
  if (dry?.configuration?.query?.query !== undefined) {
    assert.equal(dry.configuration.query.query, sql, 'Dry-run does not match current query');
  }
  const manifest = await readParquetStoreManifest(storeUri);
  const fromBlock = requestedWin?.fromBlock ?? manifest.window.fromBlock;
  const toBlock = requestedWin?.toBlock ?? manifest.window.toBlock;

  let rules = loadRulesJson();
  if (!rules) {
    const { discoveryRules } = await import(pathToFileURL(resolve(dirname(import.meta.dirname), 'scripts/ready-discovery-query.mjs')).href);
    const { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG } = await import(
      '../listener/src/searcher/venues/production-family-composition.ts'
    );
    rules = discoveryRules(PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG).rules;
  }

  const logRules = rules.filter((r) => r.kind === 'log').map((r) => ({ family_id: r.family_id, sig: r.signature.toLowerCase() }));
  const callRules = rules.filter((r) => r.kind === 'call').map((r) => ({ family_id: r.family_id, sig: r.signature.toLowerCase() }));
  const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const logRulesSql = logRules.length
    ? `[${logRules.map((r) => `{'family_id': ${sqlStr(r.family_id)}, 'kind': 'log', 'signature': ${sqlStr(r.sig)}}`).join(',')}]`
    : `[]::STRUCT(family_id VARCHAR, kind VARCHAR, signature VARCHAR)[]`;
  const callRulesSql = callRules.length
    ? `[${callRules.map((r) => `{'family_id': ${sqlStr(r.family_id)}, 'kind': 'call', 'signature': ${sqlStr(r.sig)}}`).join(',')}]`
    : `[]::STRUCT(family_id VARCHAR, kind VARCHAR, signature VARCHAR)[]`;

  const duckdbSql = `
WITH tx_sigs AS (
  SELECT
    tx_hash,
    block_number,
    block_hash,
    receipt_status,
    list_distinct(list_filter(list_transform(logs, lambda _l: lower(_l.topics[1])), lambda _t: _t IS NOT NULL)) AS log_topics,
    list_distinct(list_filter(list_transform(traces, lambda _f: lower(left(_f.input, 10))), lambda _s: regexp_matches(_s, '^0x[0-9a-f]{8}$'))) AS call_selectors
  FROM eth_mainnet_raw_window
)
SELECT
  tx_hash,
  block_number,
  block_hash,
  receipt_status,
  list_sort(list_concat(
    list_filter(${logRulesSql}, lambda _r: list_contains(log_topics, _r.signature)),
    list_filter(${callRulesSql}, lambda _r: list_contains(call_selectors, _r.signature))
  )) AS discovery_hits
FROM tx_sigs
ORDER BY block_number, tx_hash;`;

  save('full-request.json', { jobId, executionTarget: 'colab-a100', storeUri, fromBlock, toBlock, duckdbSql });
  const scoped = await withColabA100AutoSession(async () =>
    runParquetSqlQuery({
      name: jobId,
      storeUri,
      fromBlock,
      toBlock,
      sql: duckdbSql,
      manifest,
    }),
  );

  const colabSession = scoped.colabSession ?? scoped.result.colabSession;
  const rows = scoped.result.rows;
  const pageSize = 5000;
  let pages = 0;
  for (let i = 0; i < rows.length || (i === 0 && rows.length === 0); i += pageSize) {
    pages += 1;
    const chunk = rows.slice(i, i + pageSize);
    save(`result-page-${String(pages).padStart(5, '0')}.json`, { jobComplete: true, rows: chunk });
    if (rows.length === 0) break;
  }
  const job = {
    jobReference: { jobId },
    executionTarget: 'colab-a100',
    storeUri,
    fromBlock,
    toBlock,
    colabSession,
    status: { state: 'DONE' },
    statistics: { query: { totalBytesProcessed: '0' }, elapsedMs: scoped.result.elapsedMs },
  };
  save('full-job.json', job);
  save('download-state.json', { jobId, pages, rows: rows.length, totalRows: String(rows.length), nextPageToken: null, complete: true });
  console.log(JSON.stringify({ phase: 'full-query-submitted', jobId, reused: false, status: job.status, colabSession, rows: rows.length }));
} else if (mode === 'status') {
  const job = read('full-job.json');
  console.log(JSON.stringify({ phase: 'full-query-status', jobId: job.jobReference?.jobId ?? jobId, status: job.status, colabSession: job.colabSession ?? null }));
} else {
  const state = read('download-state.json');
  console.log(JSON.stringify({ phase: 'full-query-download', pages: state.pages, rows: state.rows, totalRows: state.totalRows, complete: state.complete }));
}
