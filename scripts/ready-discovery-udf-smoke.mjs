#!/usr/bin/env node
// Bounded DiscoveryKernel check over saved fixture rows executed on Colab A100
// (auto-start via start-colab-a100.sh -> remote Node V8 VM check -> auto-stop via stop-colab-a100.sh).
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import vm from 'node:vm';

const rawArgs = process.argv.slice(2);
const args = Object.fromEntries(rawArgs.reduce((rows, key, i, all) => (i % 2 ? rows : [...rows, [key, all[i + 1]]]), []));
assert(
  Object.keys(args).every((k) => ['--kernel', '--fixtures', '--out', '--project', '--bucket', '--configuration'].includes(k)),
  'Supported flags: --kernel --fixtures --out [--project --bucket --configuration]',
);
for (const k of ['--kernel', '--fixtures', '--out']) {
  assert(args[k], `${k} required`);
}

const out = resolve(args['--out']);
mkdirSync(out, { recursive: false });
const save = (name, data) => writeFileSync(`${out}/${name}`, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const sha = (b) => createHash('sha256').update(b).digest('hex');

const kernel = readFileSync(args['--kernel']);
const bytes = readFileSync(args['--fixtures']);
assert(bytes.length <= 1024 ** 2 && kernel.length <= 8 * 1024 ** 2, 'bounded input size');
const fixture = JSON.parse(bytes);
const rows = fixture.transactions;
assert(fixture.format === 'bigquery-discovery-parity-v1' && rows.length > 0 && rows.length <= 32, 'bounded fixture rows');

const provenance = JSON.parse(readFileSync(resolve(dirname(args['--kernel']), 'build-provenance.json'), 'utf8'));
const resources = provenance.resources;
assert(Array.isArray(resources) && resources.length > 0 && resources.at(-1).file === basename(args['--kernel']));

const sandbox = vm.createContext({});
const resourceBytes = resources.map((r) => {
  assert(/^[a-z0-9-]+\.js$/.test(r.file));
  const b = readFileSync(resolve(dirname(args['--kernel']), r.file));
  assert.equal(sha(b), r.sha256);
  assert(b.length <= 1048576);
  vm.runInContext(b.toString(), sandbox, { timeout: 30000 });
  return b;
});
const expected = rows.map((tx) => JSON.parse(sandbox.DiscoveryKernel.compactTransactionJson(JSON.stringify(tx))));

const sqlEscape = (s) => s.replace(/'/g, "''");
const valuesSql = rows
  .map((tx, id) => `(${id}::BIGINT, '${sqlEscape(JSON.stringify(tx))}'::VARCHAR)`)
  .join(',\n');
const duckdbSql = `SELECT id, tx FROM (VALUES\n${valuesSql}\n) AS samples(id, tx)\nORDER BY id;\n`;

const initStateBody = [
  "const vm = process.getBuiltinModule('node:vm');",
  "if (!vm) throw new Error('node:vm builtin unavailable');",
  "const sandbox = vm.createContext({});",
  "for (const code of workerInit.resourceTexts) {",
  "  vm.runInContext(code, sandbox, { timeout: 30000 });",
  "}",
  "return { sandbox, rows: [] };",
].join('\n');

const mapRowBody = [
  "const outJson = state.sandbox.DiscoveryKernel.compactTransactionJson(row.tx);",
  "state.rows.push({ id: Number(row.id), result: outJson });",
].join('\n');

const finalizeBatchBody = "return state.rows.sort((a, b) => a.id - b.id);";

const jobId = `colab_json_discovery_${sha(JSON.stringify({ kernel: sha(kernel), fixtures: sha(bytes) })).slice(0, 24)}`;
save('inputs.json', {
  kernelSha256: sha(kernel),
  fixturesSha256: sha(bytes),
  rows: rows.length,
  jobId,
  executionTarget: 'colab-a100',
  scope: 'registered fixtures only, no table scan',
});

const { runColabA100DqlJob, withColabA100AutoSession } = await import(
  '../listener/src/searcher/colab-a100-runner.ts'
);

const scoped = await withColabA100AutoSession(async () =>
  runColabA100DqlJob({
    payload: {
      kind: 'worker-batches',
      name: jobId,
      workerInit: {
        resourceTexts: resourceBytes.map((b) => b.toString('utf8')),
        initStateBody,
        mapRowBody,
        finalizeBatchBody,
      },
      tasks: [{ mode: 'custom_js_map', duckdbSql }],
    },
    getGcsToken: () => 'no-gcs-object-access-needed-smoke',
  }),
);

const colabSession = scoped.colabSession ?? scoped.result.colabSession;
const remoteRows = scoped.result.stages.flatMap((st) => st.results ?? []).flatMap((r) => r.batchResult ?? []);
assert.equal(remoteRows.length, rows.length, 'Colab A100 DiscoveryKernel row count mismatch');
const actual = remoteRows.map((row) => JSON.parse(row.result));
assert.deepEqual(actual, expected, 'Colab A100 Node runtime differs from the same compiled sandbox');

save('job.json', {
  jobId,
  executionTarget: 'colab-a100',
  elapsedMs: scoped.result.elapsedMs,
  colabSession,
  status: { state: 'DONE' },
});
save('results.json', { jobComplete: true, rows: remoteRows });

const report = {
  result: 'pass',
  executionTarget: 'colab-a100',
  rows: rows.length,
  candidates: actual.flat().filter((r) => r.kind === 'candidate').length,
  opaque: actual.flat().filter((r) => r.kind === 'opaque').length,
  kernelSha256: sha(kernel),
  fixturesSha256: sha(bytes),
  jobId,
  colabSession,
  scope: 'query-side discovery parity on Colab A100, not identity/Family execution acceptance',
};
save('verdict.json', report);
console.log(JSON.stringify(report));
