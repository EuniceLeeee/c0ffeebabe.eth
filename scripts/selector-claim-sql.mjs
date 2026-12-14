// Unified central `.mjs` discovery renderer for `domain === "claim"` families.
// Reuses the exact same `selector-family-event-discovery.mjs` + `engines.mjs` +
// `selector-family-discovery-sql.mjs` pipeline as Swap/Protocol/Credit, isolated
// to `domainFilter: "claim"` so Swap SQL bytes & caches remain untouched.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { claimDiscoveryCatalog } from './selector-family-discovery-sql.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const WETH_DEPOSIT_TOPIC = '0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c';
const WETH_WITHDRAWAL_TOPIC = '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65';

/**
 * Compile the self-contained Claim discovery JS UDF body using the shared central
 * `discoverFamilyEventEdges` engine (`selector-family-event-discovery.mjs`).
 */
export async function buildClaimDiscoveryUdfPlan(options = {}) {
  const catalog = options.catalog ?? claimDiscoveryCatalog();
  const { rules, claimSelectors, topics, modules } = catalog;
  const selectors = Array.isArray(options.selectors)
    ? [...new Set(options.selectors.map((s) => String(s).toLowerCase()))].sort()
    : claimSelectors;

  const filteredRules = {};
  const filteredModules = {};
  for (const sel of selectors) {
    if (Object.hasOwn(rules, sel)) filteredRules[sel] = rules[sel];
    if (Object.hasOwn(modules, sel)) filteredModules[sel] = modules[sel];
  }

  const { build } = createRequire(new URL('../listener/package.json', import.meta.url))('esbuild');
  const registered = Object.entries(filteredModules);
  const entrySource =
    registered.map(([id, modPath], i) => `import {discover as d${i}} from ${JSON.stringify(modPath)};`).join('\n') +
    '\nimport {discoverFamilyEventEdges} from "./scripts/selector-family-event-discovery.mjs";' +
    `\nconst modules={${registered.map(([id], i) => `${JSON.stringify(id)}:d${i}`).join(',')}};` +
    '\nexport const discoverClaimEdges=(frames,logs,rules)=>discoverFamilyEventEdges(frames,logs,rules,modules);';

  const built = await build({
    stdin: { contents: entrySource, resolveDir: REPO_ROOT, loader: 'js' },
    bundle: true,
    platform: 'browser',
    target: 'es2020',
    format: 'iife',
    globalName: 'ClaimDiscovery',
    minify: true,
    legalComments: 'none',
    write: false,
  });

  const allowedTopics = [
    ...new Set([ERC20_TRANSFER_TOPIC, WETH_DEPOSIT_TOPIC, WETH_WITHDRAWAL_TOPIC, ...topics]),
  ].sort();

  const rulesJson = JSON.stringify(filteredRules).replaceAll("'", '\\u0027');
  const selectorsJson = JSON.stringify(selectors);
  const udfBody =
    `${built.outputFiles[0].text}\n` +
    `const familyRules=${rulesJson};\n` +
    `const familyClaimSelectors=${selectorsJson};\n` +
    `return ClaimDiscovery.discoverClaimEdges(frames, logs, familyRules);`;

  assert(!udfBody.includes("'''"), 'claim discovery UDF cannot contain triple single quotes');

  return {
    selectors,
    claimSelectors: selectors,
    rules: filteredRules,
    allowedDiscoveryTopics: allowedTopics,
    udfBody,
  };
}

/**
 * Render an auditable SQL+JS query representation for Claim discovery (same shape
 * as `renderSqlFundingSources`, executed locally/Colab via DuckDB + `parquet-trace-worker.mjs`).
 */
export async function renderSqlClaimSources(options = {}) {
  const plan = await buildClaimDiscoveryUdfPlan(options);
  const quotedSelectors = plan.selectors.map((s) => `'${s}'`).join(',');
  return {
    ...plan,
    sql: `-- Claim independent discovery (${plan.selectors.join(', ') || 'none'})\n` +
      `CREATE TEMP FUNCTION claimTraceFlows(\n` +
      `  frames ARRAY<STRUCT<path STRING, ok BOOL, kind STRING, sender STRING, target STRING, input STRING, value STRING, output STRING>>,\n` +
      `  logs ARRAY<STRUCT<idx FLOAT64, emitter STRING, topics ARRAY<STRING>, data STRING>>\n` +
      `) RETURNS ARRAY<STRING> LANGUAGE js AS r'''\n${plan.udfBody}\n''';\n` +
      `-- Filter: receipt_status = 1 AND call selector IN (${quotedSelectors || 'NULL'})\n`,
  };
}
