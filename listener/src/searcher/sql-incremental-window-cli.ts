import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { createReadStream, createWriteStream } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import zlib from "node:zlib";
import {
  computeSelectorIncrementalFingerprints,
  mergeRawFundingRows,
  mergeUpstreamEdgeRows,
  type HookDataState,
  type IncrementalLedgerEntry,
  type RawFundingWitnessRow,
  type SelectorIncrementalFingerprint,
  type UpstreamEdgeRow,
} from "./sql-incremental-merge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const listenerDir = path.resolve(__dirname, "../..");
const repoRoot = path.resolve(listenerDir, "..");

const PARTITION_RANGE = {
  field: "block_number",
  range: {
    start: "20000000",
    end: "36384000",
    interval: "4096",
  },
} as const;

const sha256 = (data: string | Buffer): string =>
  createHash("sha256").update(data).digest("hex");

async function importScriptModule(scriptName: string): Promise<Record<string, any>> {
  const fullPath = path.join(repoRoot, "scripts", scriptName);
  return import(pathToFileURL(fullPath).href) as Promise<Record<string, any>>;
}

async function fileSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

/** Stream-parse a top-level JSON object array without buffering >512 MiB strings. */
export async function* streamJsonArray<T>(filePath: string): AsyncGenerator<T> {
  const stream = createReadStream(filePath, { encoding: "utf8" });
  let state: "start" | "first" | "next" | "comma" | "end" = "start";
  let depth = 0;
  let quoted = false;
  let escape = false;
  let buf = "";
  for await (const chunk of stream as AsyncIterable<string>) {
    let start = depth ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i]!;
      if (!depth) {
        if (/\s/.test(c)) continue;
        if (state === "start" && c === "[") {
          state = "first";
          continue;
        }
        if ((state === "first" || state === "comma") && c === "]") {
          state = "end";
          continue;
        }
        if (state === "comma" && c === ",") {
          state = "next";
          continue;
        }
        assert((state === "first" || state === "next") && c === "{", `malformed JSON array in ${filePath}`);
        start = i;
        depth = 1;
        quoted = false;
        escape = false;
        continue;
      }
      if (quoted) {
        if (escape) escape = false;
        else if (c === "\\") escape = true;
        else if (c === '"') quoted = false;
        continue;
      }
      if (c === '"') quoted = true;
      else if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        if (--depth === 0) {
          assert.equal(c, "}");
          buf += chunk.slice(start, i + 1);
          yield JSON.parse(buf) as T;
          buf = "";
          start = -1;
          state = "comma";
        }
      }
    }
    if (start >= 0) buf += chunk.slice(start);
    assert(buf.length <= 16 * 1024 * 1024, `oversize JSON element in ${filePath}`);
  }
  assert(state === "end" && depth === 0, `incomplete JSON array in ${filePath}`);
}

/** Stream-write `JSON.stringify(items, null, 2) + "\n"` while computing SHA-256. */
export async function writePrettyJsonArray(filePath: string, items: readonly unknown[]): Promise<string> {
  const hash = createHash("sha256");
  const out = createWriteStream(filePath, { flags: "wx", mode: 0o644 });
  const push = async (chunk: string): Promise<void> => {
    hash.update(chunk);
    if (!out.write(chunk)) {
      await once(out, "drain");
    }
  };
  if (items.length === 0) {
    await push("[]\n");
  } else {
    await push("[\n");
    for (let i = 0; i < items.length; i++) {
      const serialized = "  " + JSON.stringify(items[i], null, 2).replace(/\n/g, "\n  ");
      await push(serialized + (i + 1 < items.length ? ",\n" : "\n"));
    }
    await push("]\n");
  }
  out.end();
  await once(out, "finish");
  return hash.digest("hex");
}

function extractDirectStateActivation(): {
  readonly tradingSelectors: readonly string[];
  readonly envMap: Record<string, string>;
} {
  const probe = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { GENERATED_PRODUCTION_FAMILY_ENTRIES as es } from './src/searcher/generated/production-family-entries.generated.ts';
       const tradingSelectors = [];
       const envMap = {};
       for (const e of es) {
         const m = e.module.selectorFamilyModule;
         const d = m.definition;
         const isDirectTrading = Boolean(d.directState) && (d.domain === 'swap' || d.domain === 'protocol');
         if (isDirectTrading) tradingSelectors.push(d.selector);
         const v = d.domain === 'funding' ? m.activation.defaultEnabled : isDirectTrading;
         const k = m.activation.envKey;
         if (k in envMap && envMap[k] !== (v ? '1' : '0')) throw new Error('conflicting envKey ' + k);
         envMap[k] = v ? '1' : '0';
       }
       tradingSelectors.sort();
       console.log(JSON.stringify({ tradingSelectors, envMap }));`,
    ],
    { cwd: listenerDir, encoding: "utf8" },
  );
  assert.equal(probe.status, 0, `failed to extract directState activation map: ${probe.stderr}`);
  return JSON.parse(probe.stdout.trim()) as {
    readonly tradingSelectors: readonly string[];
    readonly envMap: Record<string, string>;
  };
}

interface TraceWindow {
  readonly chainId: number;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly firstTime: string;
  readonly lastTime: string;
  readonly headHash: string;
  readonly transactions: string;
}

async function resolveWindowFromDays(
  fromDay: string,
  throughDay: string,
  capBytes: bigint,
): Promise<TraceWindow> {
  const dayRe = /^\d{4}-\d\d-\d\d$/;
  assert(dayRe.test(fromDay) && dayRe.test(throughDay) && fromDay <= throughDay, "use inclusive YYYY-MM-DD dates (Asia/Shanghai)");
  const { googleApi } = await importScriptModule("selector-query-client.mjs");
  const { checkTraceWindow, traceQuery } = await importScriptModule("selector-trace-store.mjs");
  const api = googleApi();
  const sql = `WITH h AS (
    SELECT number AS block_number, LOWER(\`hash\`) AS block_hash, timestamp AS block_time, transaction_count AS txs
    FROM \`bigquery-public-data.crypto_ethereum.blocks\`
    WHERE timestamp >= TIMESTAMP(DATE '${fromDay}', 'Asia/Shanghai')
      AND timestamp < TIMESTAMP(DATE_ADD(DATE '${throughDay}', INTERVAL 1 DAY), 'Asia/Shanghai')
  )
  SELECT MIN(block_number) AS fromBlock,
         MAX(block_number) AS toBlock,
         ARRAY_AGG(block_hash ORDER BY block_number DESC LIMIT 1)[SAFE_OFFSET(0)] AS headHash,
         FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E6SZ', MIN(block_time), 'UTC') AS firstTime,
         FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E6SZ', MAX(block_time), 'UTC') AS lastTime,
         CAST(SUM(txs) AS STRING) AS transactions
  FROM h`;
  const res = await traceQuery(api, sql, Math.min(Number(capBytes), Number(16n * 2n ** 30n)), "wanted_window", { limit: 1 });
  const row = res.rows[0];
  const w = checkTraceWindow({
    ...row,
    chainId: 1,
    fromBlock: Number(row.fromBlock),
    toBlock: Number(row.toBlock),
  }) as TraceWindow;
  const firstMs = Date.parse(`${fromDay}T00:00:00+08:00`);
  const endMs = Date.parse(`${throughDay}T00:00:00+08:00`) + 86_400_000;
  assert(
    endMs < Date.now() &&
      Date.parse(w.firstTime) - firstMs < 5 * 60_000 &&
      endMs - Date.parse(w.lastTime) < 5 * 60_000,
    "date range is not fully indexed in bigquery-public-data.crypto_ethereum.blocks",
  );
  return w;
}

async function resolveBlockRangeWindow(
  fromBlock: number,
  toBlock: number,
  capBytes: bigint,
): Promise<TraceWindow> {
  assert(Number.isSafeInteger(fromBlock) && Number.isSafeInteger(toBlock) && fromBlock > 0 && toBlock >= fromBlock);
  const { googleApi } = await importScriptModule("selector-query-client.mjs");
  const { checkTraceWindow, traceQuery } = await importScriptModule("selector-trace-store.mjs");
  const api = googleApi();
  const sql = `WITH h AS (
    SELECT number AS block_number, LOWER(\`hash\`) AS block_hash, timestamp AS block_time, transaction_count AS txs
    FROM \`bigquery-public-data.crypto_ethereum.blocks\`
    WHERE number BETWEEN ${fromBlock} AND ${toBlock}
      AND timestamp >= TIMESTAMP('2024-01-01T00:00:00Z')
  )
  SELECT MIN(block_number) AS fromBlock,
         MAX(block_number) AS toBlock,
         COUNT(*) AS blockCount,
         ARRAY_AGG(block_hash ORDER BY block_number DESC LIMIT 1)[SAFE_OFFSET(0)] AS headHash,
         FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E6SZ', MIN(block_time), 'UTC') AS firstTime,
         FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E6SZ', MAX(block_time), 'UTC') AS lastTime,
         CAST(SUM(txs) AS STRING) AS transactions
  FROM h`;
  const res = await traceQuery(api, sql, Math.min(Number(capBytes), Number(16n * 2n ** 30n)), "delta_window", { limit: 1 });
  const row = res.rows[0];
  assert.equal(Number(row.blockCount), toBlock - fromBlock + 1, "missing block headers in delta block range");
  return checkTraceWindow({
    chainId: 1,
    fromBlock: Number(row.fromBlock),
    toBlock: Number(row.toBlock),
    firstTime: row.firstTime,
    lastTime: row.lastTime,
    headHash: row.headHash,
    transactions: row.transactions,
  }) as TraceWindow;
}

async function estimateOneDayPrunedBytes(toBlock: number): Promise<{
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly totalBytesProcessed: string;
}> {
  const { googleApi } = await importScriptModule("selector-query-client.mjs");
  const { BASE, HISTORY, LOCATION, PROJECT, RAW_FIELDS, sqlTable } = await importScriptModule("selector-trace-store.mjs");
  const api = googleApi();
  const fromBlock = Math.max(1, toBlock - 7199);
  const query = {
    query: `SELECT ${RAW_FIELDS} FROM ${sqlTable(HISTORY)} WHERE block_number BETWEEN ${fromBlock} AND ${toBlock}`,
    useLegacySql: false,
  };
  const dry = await api(`${BASE}/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jobReference: { projectId: PROJECT, location: LOCATION },
      configuration: { dryRun: true, query },
    }),
  });
  return {
    fromBlock,
    toBlock,
    totalBytesProcessed: String(dry.statistics?.query?.totalBytesProcessed ?? "0"),
  };
}

export async function partitionSourceTable(options: {
  readonly maxBytes: bigint;
  readonly dryRun?: boolean;
}): Promise<Record<string, unknown>> {
  const { googleApi, sha } = await importScriptModule("selector-query-client.mjs");
  const {
    BASE,
    HISTORY,
    HISTORY_URL,
    LOCATION,
    PROJECT,
    RAW_FIELDS,
    historyDescription,
    parseHistoryMeta,
    pinTraceWindow,
    sqlTable,
    traceQuery,
  } = await importScriptModule("selector-trace-store.mjs");

  const api = googleApi();
  const meta = await api(HISTORY_URL);
  const published = parseHistoryMeta(meta);
  assert(published, "source archive must carry a valid Canonical coverage v2 certificate before partitioning");
  assert.equal(meta.numRows, published.window.transactions, "source archive row count differs from certificate");

  const alreadyPartitioned =
    meta.rangePartitioning?.field === "block_number" &&
    Array.isArray(meta.clustering?.fields) &&
    meta.clustering.fields[0] === "block_number";

  if (alreadyPartitioned) {
    const pinned = await pinTraceWindow(published.window, { api, cap: options.maxBytes });
    const oneDayEst = await estimateOneDayPrunedBytes(published.window.toBlock);
    return {
      status: "already_partitioned",
      table: HISTORY,
      numRows: meta.numRows,
      numBytes: meta.numBytes,
      rangePartitioning: meta.rangePartitioning,
      clustering: meta.clustering,
      window: published.window,
      snapshotAt: pinned.snapshotAt,
      oneDayPrunedEstimate: oneDayEst,
    };
  }

  if (options.dryRun) {
    return {
      status: "planned_partition",
      table: HISTORY,
      numRows: meta.numRows,
      numBytes: meta.numBytes,
      currentRangePartitioning: meta.rangePartitioning ?? null,
      currentClustering: meta.clustering ?? null,
      targetRangePartitioning: PARTITION_RANGE,
      targetClustering: { fields: ["block_number"] },
      window: published.window,
    };
  }

  const datasetId = HISTORY.split(".")[1]!;
  const tableShort = HISTORY.split(".")[2]!;
  const partShort = `${tableShort}_part`;
  const bakShort = `${tableShort}_unpartitioned_bak`;
  const partTable = `${PROJECT}.${datasetId}.${partShort}`;
  const bakTable = `${PROJECT}.${datasetId}.${bakShort}`;
  const partUrl = `${BASE}/datasets/${datasetId}/tables/${partShort}`;
  const bakUrl = `${BASE}/datasets/${datasetId}/tables/${bakShort}`;

  console.error(`[partition-source 1/4] Creating empty partitioned+clustered staging table ${partTable} with exact schema...`);
  await api(partUrl, { method: "DELETE", bytes: true, allowStatus: 404 });
  const createdPart = await api(`${BASE}/datasets/${datasetId}/tables`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tableReference: {
        projectId: PROJECT,
        datasetId,
        tableId: partShort,
      },
      schema: meta.schema,
      rangePartitioning: PARTITION_RANGE,
      clustering: { fields: ["block_number"] },
    }),
  });
  assert.equal(createdPart.rangePartitioning?.field, "block_number");
  assert.equal(sha(JSON.stringify(createdPart.schema)), sha(JSON.stringify(meta.schema)), "staging schema diverged from source schema");

  console.error(`[partition-source 2/4] Copying ${published.window.transactions} certified rows into ${partTable}...`);
  const copyApi = googleApi();
  const insertSql = `INSERT INTO ${sqlTable(partTable)} (${RAW_FIELDS})
SELECT ${RAW_FIELDS} FROM ${sqlTable(HISTORY)};
SELECT CAST(COUNT(*) AS STRING) AS rowsCopied FROM ${sqlTable(partTable)};`;
  const copyRes = await traceQuery(copyApi, insertSql, options.maxBytes, "partition_copy", { limit: 1 });
  assert.equal(copyRes.rows[0]?.rowsCopied, published.window.transactions, "copied row count mismatch");

  const verifyApi = googleApi();
  const [freshSourceMeta, partMeta] = await Promise.all([verifyApi(HISTORY_URL), verifyApi(partUrl)]);
  assert.equal(freshSourceMeta.etag, meta.etag, "source archive changed concurrently during partition copy; aborting swap");
  assert.equal(partMeta.numRows, published.window.transactions, "staging numRows mismatch");
  assert.equal(partMeta.rangePartitioning?.field, "block_number");

  console.error(`[partition-source 3/4] Atomically swapping ${partShort} -> ${tableShort} and re-certifying...`);
  const swapSql = `DROP TABLE IF EXISTS ${sqlTable(bakTable)};
ALTER TABLE ${sqlTable(HISTORY)} RENAME TO ${bakShort};
ALTER TABLE ${sqlTable(partTable)} RENAME TO ${tableShort};
SELECT 'swapped' AS ok;`;
  await traceQuery(verifyApi, swapSql, 16n * 2n ** 30n, "partition_swap", { limit: 1 });

  const swappedMeta = await verifyApi(HISTORY_URL);
  assert.equal(swappedMeta.numRows, published.window.transactions, "swapped table row count mismatch");
  assert.equal(swappedMeta.rangePartitioning?.field, "block_number");
  const updatedRecord = {
    ...published.record,
    table: HISTORY,
    schemaSha256: sha(JSON.stringify(swappedMeta.schema)),
  };
  const descPayload = `${published.baseDescription}\nCanonical coverage v2: ${JSON.stringify(updatedRecord)}`;
  assert.equal(
    historyDescription({ ...swappedMeta, description: published.baseDescription }, updatedRecord),
    descPayload,
  );
  const patched = await verifyApi(HISTORY_URL, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "If-Match": swappedMeta.etag },
    body: JSON.stringify({ description: descPayload }),
  });
  assert.equal(patched.description, descPayload);

  console.error(`[partition-source 4/4] Verifying Canonical coverage v2 pin and cleaning backup table...`);
  const pinApi = googleApi();
  const pinned = await pinTraceWindow(published.window, { api: pinApi, cap: options.maxBytes });
  await pinApi(bakUrl, { method: "DELETE", bytes: true, allowStatus: 404 });
  const oneDayEst = await estimateOneDayPrunedBytes(published.window.toBlock);

  return {
    status: "partitioned",
    table: HISTORY,
    numRows: patched.numRows,
    numBytes: patched.numBytes,
    copyBytesBilled: copyRes.bytesBilled,
    copyJobId: copyRes.jobId,
    rangePartitioning: patched.rangePartitioning,
    clustering: patched.clustering,
    window: published.window,
    snapshotAt: pinned.snapshotAt,
    coverageJobId: pinned.jobId,
    oneDayPrunedEstimate: oneDayEst,
  };
}

export function augmentSqlWithHookDataState(sql: string, selectorOverride?: readonly string[]): string {
  const hookSelectTarget =
    "IF(COUNTIF(hookData IS NOT NULL)>0 AND MIN(hookData)=MAX(hookData), MIN(hookData), NULL) AS hookData,";
  assert(sql.includes(hookSelectTarget), "expected hookData aggregation clause in renderIndependentTraceEdges SQL");
  let out = sql.replace(
    hookSelectTarget,
    `${hookSelectTarget}\n  CASE WHEN COUNTIF(hookData IS NOT NULL)=0 THEN 'absent' WHEN MIN(hookData)=MAX(hookData) THEN 'uniform' ELSE 'nonuniform' END AS hookDataState,`,
  );
  if (selectorOverride && selectorOverride.length > 0) {
    const sorted = [...selectorOverride].map((s) => s.toLowerCase()).sort();
    for (const s of sorted) assert.match(s, /^0x[0-9a-f]{8}$/);
    const clause = `\nWHERE selector IN (${sorted.map((s) => `'${s}'`).join(",")})\nGROUP BY `;
    const replaced = out.replace(/\nWHERE selector IN \([^\n]+\)\nGROUP BY /, clause);
    assert.notEqual(replaced, out, "expected WHERE selector IN (...) clause in liveSelectorsOnly SQL");
    out = replaced;
  }
  return out;
}

async function runBigQueryPaged<T>(
  sql: string,
  label: string,
  maxBytes: bigint,
  decodeItem: (fields: any, rawRow: any) => T,
): Promise<{
  readonly rows: T[];
  readonly jobId: string;
  readonly bytesBilled: string;
  readonly elapsedMs: number;
  readonly sqlSha256: string;
}> {
  const { googleApi, sha } = await importScriptModule("selector-query-client.mjs");
  const { openReadyDiscoveryJob } = await importScriptModule("ready-bigquery-sql.mjs");
  const { BASE, LOCATION, PROJECT } = await importScriptModule("selector-trace-store.mjs");
  const api = googleApi();
  const sqlSha256 = sha(sql);
  const jobId = `sql_inc_${label}_${sqlSha256.slice(0, 18)}_${Date.now()}`;
  console.error(`  -> BigQuery job ${jobId}`);
  const query = {
    query: sql,
    useLegacySql: false,
    maximumBytesBilled: String(maxBytes),
  };
  const readPage = await openReadyDiscoveryJob(
    api,
    { projectId: PROJECT },
    { location: LOCATION, query, jobId },
    [],
    { waitForCompletion: true },
  );
  const rows: T[] = [];
  let pageToken: string | undefined;
  let expectedTotal: number | undefined;
  do {
    const page = await readPage(4000, pageToken);
    expectedTotal ??= Number(page.totalRows ?? 0);
    assert.equal(Number(page.totalRows ?? 0), expectedTotal);
    for (const r of page.rows ?? []) {
      rows.push(decodeItem(page.schema.fields, r));
    }
    pageToken = page.pageToken;
  } while (pageToken);
  assert.equal(rows.length, expectedTotal);

  const jobApi = googleApi();
  const job = await jobApi(`${BASE}/jobs/${jobId}?location=${LOCATION}`);
  assert.equal(job.status?.state, "DONE");
  assert(!job.status?.errorResult, `BigQuery job ${jobId} failed`);
  return {
    rows,
    jobId,
    bytesBilled: String(job.statistics?.query?.totalBytesBilled ?? "0"),
    elapsedMs: Number(job.statistics?.endTime ?? 0) - Number(job.statistics?.startTime ?? 0),
    sqlSha256,
  };
}

export async function runIncrementalExport(options: {
  readonly priorExportDir: string;
  readonly outDir: string;
  readonly targetWindow: TraceWindow;
  readonly maxBytes: bigint;
  readonly directStateOnly: boolean;
  readonly skipPartitionCheck: boolean;
}): Promise<Record<string, unknown>> {
  const priorDir = path.resolve(options.priorExportDir);
  const outDir = path.resolve(options.outDir);
  assert(!fs.existsSync(outDir), `output directory already exists (exports are immutable): ${outDir}`);

  let tradingSelectors: readonly string[] = [];
  if (options.directStateOnly) {
    const extracted = extractDirectStateActivation();
    tradingSelectors = extracted.tradingSelectors;
    Object.assign(process.env, extracted.envMap);
    console.error(`[0/6] Pinned ${tradingSelectors.length} directState swap/protocol selectors in process env.`);
  }

  const [
    { googleApi, sha },
    { decodeRow },
    { HISTORY, HISTORY_URL, checkTraceWindow, fixedTraceRead, parseHistoryMeta, pinTraceWindow, scope, sqlTable, traceQuery, ts },
    { resizeTraceStore },
    { renderIndependentTraceEdges },
    { enabledConversionDefinitions, enabledDiscoveryDefinitions },
    { renderSqlFundingSources },
    { splitSqlFundingRows },
    { exportIndependentLive },
  ] = await Promise.all([
    importScriptModule("selector-query-client.mjs"),
    importScriptModule("bigquery-table.mjs"),
    importScriptModule("selector-trace-store.mjs"),
    importScriptModule("selector-trace-store-maintain.mjs"),
    importScriptModule("independent-trace-edges.mjs"),
    importScriptModule("selector-live-conversions.mjs"),
    importScriptModule("selector-funding-sql.mjs"),
    importScriptModule("selector-live-funding-export.mjs"),
    importScriptModule("selector-independent-live-export.mjs"),
  ]);

  if (options.directStateOnly) {
    const activeConv = enabledConversionDefinitions().map((d: any) => String(d.selector)).sort();
    assert.deepEqual(activeConv, tradingSelectors, "enabledConversionDefinitions did not match directState tradingSelectors");
  } else {
    tradingSelectors = enabledConversionDefinitions().map((d: any) => String(d.selector)).sort();
  }

  const targetWindow = checkTraceWindow(options.targetWindow) as TraceWindow;

  const priorUpstreamManifestPath = path.join(priorDir, "upstream/manifest.json");
  const priorUpstreamEdgesPath = path.join(priorDir, "upstream/edges.json");
  const priorLedgerPath = path.join(priorDir, "upstream/incremental-ledger.json");
  const priorFixedManifestPath = path.join(priorDir, "runtime-input/fixed-edge-manifest.json");
  const priorFundingPath = path.join(priorDir, "runtime-input/funding.json");

  for (const p of [priorUpstreamManifestPath, priorUpstreamEdgesPath, priorFixedManifestPath, priorFundingPath]) {
    assert(fs.existsSync(p), `missing required prior export artifact: ${p}`);
  }

  const priorUpstreamManifest = JSON.parse(await fsp.readFile(priorUpstreamManifestPath, "utf8"));
  const priorWindow = checkTraceWindow(priorUpstreamManifest.window) as TraceWindow;
  assert.equal(
    priorWindow.fromBlock,
    targetWindow.fromBlock,
    `incremental append-only mode requires identical fromBlock (prior=${priorWindow.fromBlock}, target=${targetWindow.fromBlock})`,
  );
  assert(
    priorWindow.toBlock <= targetWindow.toBlock,
    `target toBlock (${targetWindow.toBlock}) cannot be behind prior toBlock (${priorWindow.toBlock})`,
  );

  let partitionInfo: Record<string, unknown> | null = null;
  if (!options.skipPartitionCheck) {
    console.error(`[1/6] Ensuring ${HISTORY} is partitioned and clustered by block_number BEFORE appending...`);
    partitionInfo = await partitionSourceTable({ maxBytes: options.maxBytes });
  }

  console.error(`[2/6] Maintaining BigQuery source archive ${HISTORY} to ${targetWindow.fromBlock}..${targetWindow.toBlock}...`);
  let curPublished = parseHistoryMeta(await googleApi()(HISTORY_URL));
  assert(curPublished, "source archive missing Canonical coverage v2 certificate");
  let resizeStatus = "unchanged";
  const MAX_BLOCKS_PER_RESIZE_STEP = 73_728; // 18 x 4096-block chunks (~10m << 20m BigQuery script timeout)
  while (JSON.stringify(curPublished.window) !== JSON.stringify(targetWindow)) {
    const gap = targetWindow.toBlock - curPublished.window.toBlock;
    let stepWindow: TraceWindow = targetWindow;
    if (curPublished.window.fromBlock === targetWindow.fromBlock && gap > MAX_BLOCKS_PER_RESIZE_STEP) {
      const stepToBlock = curPublished.window.toBlock + MAX_BLOCKS_PER_RESIZE_STEP;
      stepWindow = await resolveBlockRangeWindow(targetWindow.fromBlock, stepToBlock, options.maxBytes);
    }
    console.error(
      `  -> Appending archive window ${curPublished.window.toBlock + 1}..${stepWindow.toBlock} (target=${targetWindow.toBlock})...`,
    );
    const stepApi = googleApi();
    const resized = await resizeTraceStore(stepApi, stepWindow, String(options.maxBytes), { apply: true });
    resizeStatus = String(resized.status);
    curPublished = parseHistoryMeta(await googleApi()(HISTORY_URL));
    assert(curPublished, "source archive lost Canonical coverage v2 certificate after resize step");
  }

  // Refresh one-day partition pruning estimate at the final 50-day head
  if (!options.skipPartitionCheck) {
    const oneDayEst = await estimateOneDayPrunedBytes(targetWindow.toBlock);
    partitionInfo = { ...(partitionInfo ?? {}), oneDayPrunedEstimate: oneDayEst };
  }

  console.error(`[3/6] Pinning snapshot coverage for ${targetWindow.fromBlock}..${targetWindow.toBlock}...`);
  const pinApi = googleApi();
  const pinned = await pinTraceWindow(targetWindow, { api: pinApi, cap: options.maxBytes });
  const snapshotAt: string = pinned.snapshotAt;

  // Prove retained prefix [priorWindow.fromBlock, priorWindow.toBlock] in HISTORY at snapshotAt matches priorWindow
  const prefixCheckSql = `SELECT CAST(COUNT(*) AS STRING) AS txCount,
    ARRAY_AGG(block_hash ORDER BY block_number DESC LIMIT 1)[SAFE_OFFSET(0)] AS cutoffHash
    FROM ${sqlTable(HISTORY)} FOR SYSTEM_TIME AS OF ${ts(snapshotAt)}
    WHERE ${scope(priorWindow)}`;
  const prefixRes = await traceQuery(pinApi, prefixCheckSql, options.maxBytes, "prefix_verify", { limit: 1 });
  assert.equal(prefixRes.rows[0]?.txCount, priorWindow.transactions, "retained prefix transaction count changed");
  assert.equal(prefixRes.rows[0]?.cutoffHash, priorWindow.headHash, "retained prefix headHash reorged");

  let deltaWindow: TraceWindow | null = null;
  if (priorWindow.toBlock < targetWindow.toBlock) {
    deltaWindow = await resolveBlockRangeWindow(priorWindow.toBlock + 1, targetWindow.toBlock, options.maxBytes);
    assert.equal(deltaWindow.headHash, targetWindow.headHash, "delta headHash must equal target headHash");
    assert.equal(
      BigInt(priorWindow.transactions) + BigInt(deltaWindow.transactions),
      BigInt(targetWindow.transactions),
      "prior.transactions + delta.transactions must equal target.transactions",
    );
  }

  // Detect any selector definition / discovery rule changes since priorExportDir
  const currentFingerprints = computeSelectorIncrementalFingerprints(enabledDiscoveryDefinitions(), repoRoot);
  const priorHookStates = new Map<string, HookDataState>();
  const replacedSelectors = new Set<string>();

  if (fs.existsSync(priorLedgerPath)) {
    const ledger = JSON.parse(await fsp.readFile(priorLedgerPath, "utf8")) as {
      readonly format: string;
      readonly selectorFingerprints: readonly SelectorIncrementalFingerprint[];
      readonly hookStates: readonly IncrementalLedgerEntry[];
    };
    assert.equal(ledger.format, "sql-incremental-ledger/v1");
    const priorFpMap = new Map(ledger.selectorFingerprints.map((fp) => [fp.selector.toLowerCase(), fp]));
    for (const [sel, curFp] of currentFingerprints.entries()) {
      const prevFp = priorFpMap.get(sel);
      if (!prevFp || prevFp.definitionSha256 !== curFp.definitionSha256 || prevFp.discoverySha256 !== curFp.discoverySha256) {
        replacedSelectors.add(sel);
      }
    }
    for (const h of ledger.hookStates) {
      priorHookStates.set(h.key, h.hookDataState);
    }
  } else {
    const expectedPriorSql = await renderIndependentTraceEdges(priorWindow, {
      liveSelectorsOnly: true,
      executionParams: true,
      legacyCoordinates: false,
      fixedSource: { snapshotAt: priorUpstreamManifest.sourceSnapshotAt },
      familyDiscovery: 2,
    });
    assert.equal(
      sha(expectedPriorSql),
      priorUpstreamManifest.sqlSha256,
      "prior export lacks incremental-ledger.json and discovery SQL/definitions changed; run a baseline export or supply ledger",
    );
  }

  let deltaRows: UpstreamEdgeRow[] = [];
  let deltaEdgeJobId: string | null = null;
  let deltaEdgeBytesBilled = "0";
  let deltaEdgeElapsedMs = 0;

  let replacementRows: UpstreamEdgeRow[] = [];
  let replacementJobId: string | null = null;
  let replacementBytesBilled = "0";

  const upstreamDir = path.join(outDir, "upstream");
  const projectedDir = path.join(outDir, "projected");
  const runtimeInputDir = path.join(outDir, "runtime-input");
  await fsp.mkdir(upstreamDir, { recursive: true, mode: 0o755 });
  await fsp.writeFile(path.join(outDir, "window.json"), JSON.stringify(targetWindow, null, 2) + "\n", { mode: 0o644 });

  if (deltaWindow) {
    console.error(
      `[4/6] Querying delta-only edges & funding for blocks ${deltaWindow.fromBlock}..${deltaWindow.toBlock} (${deltaWindow.transactions} txs)...`,
    );
    const baseDeltaSql = await renderIndependentTraceEdges(deltaWindow, {
      liveSelectorsOnly: true,
      fixedSource: { snapshotAt },
    });
    const deltaEdgeSql = augmentSqlWithHookDataState(baseDeltaSql);
    await fsp.writeFile(path.join(upstreamDir, "delta-query.sql"), deltaEdgeSql, { flag: "wx", mode: 0o644 });

    const deltaFundingSql = await renderSqlFundingSources(HISTORY, listenerDir, {
      traceRead: fixedTraceRead(deltaWindow, snapshotAt),
    });
    await fsp.writeFile(path.join(upstreamDir, "delta-funding-query.sql"), deltaFundingSql, { flag: "wx", mode: 0o644 });

    const [edgeRes, fundRes] = await Promise.all([
      runBigQueryPaged<UpstreamEdgeRow>(deltaEdgeSql, "delta_edges", options.maxBytes, (fields, r) =>
        decodeRow(fields, r) as UpstreamEdgeRow,
      ),
      runBigQueryPaged<RawFundingWitnessRow>(deltaFundingSql, "delta_funding", options.maxBytes, (fields, r) => {
        const decoded = decodeRow(fields, r) as { body: string };
        return JSON.parse(decoded.body) as RawFundingWitnessRow;
      }),
    ]);

    deltaRows = edgeRes.rows;
    deltaEdgeJobId = edgeRes.jobId;
    deltaEdgeBytesBilled = edgeRes.bytesBilled;
    deltaEdgeElapsedMs = edgeRes.elapsedMs;

    const priorFundingBytes = await fsp.readFile(priorFundingPath);
    const priorFundingSha256 = sha256(priorFundingBytes);
    const priorFundingDoc = JSON.parse(priorFundingBytes.toString("utf8"));
    const priorFundingItems: RawFundingWitnessRow[] = [
      ...(priorFundingDoc.rows ?? []),
      ...(priorFundingDoc.failures ?? []),
    ];
    const mergedFundingRaw = mergeRawFundingRows(priorFundingItems, fundRes.rows);
    const splitFunding = splitSqlFundingRows(mergedFundingRaw, targetWindow);
    const mergedFundingDoc = {
      format: "sql-live-funding/v1",
      chainId: 1,
      window: targetWindow,
      sourceSnapshotAt: snapshotAt,
      ...splitFunding,
      sourceCoverage: pinned.coverage,
      provenance: {
        mode: "incremental-delta-merge/v1",
        priorFundingSha256,
        priorWindow,
        deltaWindow,
        trace: {
          table: HISTORY,
          snapshotAt,
          coverageJobId: pinned.jobId,
          coverage: pinned.coverage,
        },
        deltaFunding: {
          jobId: fundRes.jobId,
          sqlSha256: fundRes.sqlSha256,
          bytesBilled: fundRes.bytesBilled,
          deltaRows: fundRes.rows.length,
        },
      },
    };
    await fsp.writeFile(
      path.join(outDir, "funding-merged.json"),
      JSON.stringify(mergedFundingDoc, null, 2) + "\n",
      { flag: "wx", mode: 0o644 },
    );
  } else {
    console.error(`[4/6] No new delta blocks beyond ${priorWindow.toBlock}; updating funding pin to ${snapshotAt}...`);
    const priorFundingBytes = await fsp.readFile(priorFundingPath);
    const priorFundingDoc = JSON.parse(priorFundingBytes.toString("utf8"));
    const priorFundingItems: RawFundingWitnessRow[] = [
      ...(priorFundingDoc.rows ?? []),
      ...(priorFundingDoc.failures ?? []),
    ];
    const mergedFundingRaw = mergeRawFundingRows(priorFundingItems, []);
    const splitFunding = splitSqlFundingRows(mergedFundingRaw, targetWindow);
    const mergedFundingDoc = {
      format: "sql-live-funding/v1",
      chainId: 1,
      window: targetWindow,
      sourceSnapshotAt: snapshotAt,
      ...splitFunding,
      sourceCoverage: pinned.coverage,
      provenance: {
        mode: "incremental-delta-merge/v1",
        priorFundingSha256: sha256(priorFundingBytes),
        priorWindow,
        deltaWindow: null,
        trace: {
          table: HISTORY,
          snapshotAt,
          coverageJobId: pinned.jobId,
          coverage: pinned.coverage,
        },
      },
    };
    await fsp.writeFile(
      path.join(outDir, "funding-merged.json"),
      JSON.stringify(mergedFundingDoc, null, 2) + "\n",
      { flag: "wx", mode: 0o644 },
    );
  }

  if (replacedSelectors.size > 0) {
    console.error(`[4b/6] Refreshing ${replacedSelectors.size} modified selector(s) across full window: ${[...replacedSelectors].join(", ")}...`);
    const fullBaseSql = await renderIndependentTraceEdges(targetWindow, {
      liveSelectorsOnly: true,
      fixedSource: { snapshotAt },
    });
    const refreshSql = augmentSqlWithHookDataState(fullBaseSql, [...replacedSelectors]);
    const refreshRes = await runBigQueryPaged<UpstreamEdgeRow>(
      refreshSql,
      "refresh_selectors",
      options.maxBytes,
      (fields, r) => decodeRow(fields, r) as UpstreamEdgeRow,
    );
    replacementRows = refreshRes.rows;
    replacementJobId = refreshRes.jobId;
    replacementBytesBilled = refreshRes.bytesBilled;
  }

  console.error(`[5/6] Streaming prior upstream edges & merging into ${upstreamDir}/edges.json...`);
  const priorRows: UpstreamEdgeRow[] = [];
  const priorStreamHash = createHash("sha256");
  for await (const chunk of createReadStream(priorUpstreamEdgesPath)) {
    priorStreamHash.update(chunk as Buffer);
  }
  assert.equal(
    priorStreamHash.digest("hex"),
    priorUpstreamManifest.edgesSha256,
    "prior upstream/edges.json SHA-256 mismatch",
  );
  for await (const row of streamJsonArray<UpstreamEdgeRow>(priorUpstreamEdgesPath)) {
    priorRows.push(row);
  }
  assert.equal(priorRows.length, priorUpstreamManifest.total, "prior upstream row count mismatch");

  const merged = mergeUpstreamEdgeRows({
    priorRows,
    deltaRows,
    priorHookStates,
    replacedSelectors,
    replacementRows,
  });

  const fullWindowSql = await renderIndependentTraceEdges(targetWindow, {
    liveSelectorsOnly: true,
    fixedSource: { snapshotAt },
  });
  await fsp.writeFile(path.join(upstreamDir, "query.sql"), fullWindowSql, { flag: "wx", mode: 0o644 });
  const sqlSha256 = sha(fullWindowSql);
  const edgesSha256 = await writePrettyJsonArray(path.join(upstreamDir, "edges.json"), merged.edges);

  const totalBytesBilled = String(BigInt(deltaEdgeBytesBilled) + BigInt(replacementBytesBilled));
  const upstreamManifest = {
    window: targetWindow,
    familyDiscoveryVersion: 2,
    sourceSnapshotAt: snapshotAt,
    sourceCoverage: pinned.coverage,
    sourceCoverageJobId: pinned.jobId,
    jobId: deltaEdgeJobId ?? replacementJobId ?? priorUpstreamManifest.jobId,
    maximumBytesBilled: String(options.maxBytes),
    sqlSha256,
    edgesSha256,
    total: merged.stats.totalRows,
    liveSelectorsOnly: true,
    observations: merged.stats.totalObservations,
    bytesBilled: totalBytesBilled,
    elapsedMs: deltaEdgeElapsedMs,
    incremental: {
      format: "sql-incremental-upstream/v1",
      priorWindow,
      deltaWindow,
      priorEdgesSha256: priorUpstreamManifest.edgesSha256,
      deltaJobId: deltaEdgeJobId,
      deltaBytesBilled: deltaEdgeBytesBilled,
      replacedSelectors: [...replacedSelectors],
      replacementJobId,
      replacementBytesBilled,
      stats: merged.stats,
    },
  };
  const upstreamManifestPath = path.join(upstreamDir, "manifest.json");
  await fsp.writeFile(upstreamManifestPath, JSON.stringify(upstreamManifest, null, 2) + "\n", {
    flag: "wx",
    mode: 0o644,
  });

  const ledgerDoc = {
    format: "sql-incremental-ledger/v1",
    window: targetWindow,
    edgesSha256,
    selectorFingerprints: [...currentFingerprints.values()],
    hookStates: [...merged.hookStates.entries()].map(([key, hookDataState]) => ({ key, hookDataState })),
  };
  await fsp.writeFile(path.join(upstreamDir, "incremental-ledger.json"), JSON.stringify(ledgerDoc) + "\n", {
    flag: "wx",
    mode: 0o644,
  });

  console.error(`[6/6] Projecting & sealing runtime-input via exportIndependentLive...`);
  const mergedFundingPath = path.join(outDir, "funding-merged.json");
  const [upstreamSha256, previousSha256, fundingSha256] = await Promise.all([
    fileSha256(upstreamManifestPath),
    fileSha256(priorFixedManifestPath),
    fileSha256(mergedFundingPath),
  ]);

  const projection = await exportIndependentLive({
    upstream: upstreamManifestPath,
    upstreamSha256,
    previous: priorFixedManifestPath,
    previousSha256,
    funding: mergedFundingPath,
    fundingSha256,
    out: projectedDir,
  });

  await fsp.mkdir(runtimeInputDir, { recursive: true, mode: 0o755 });
  const sealedFiles = [
    "candidate-instances.ndjson.gz",
    "fixed-edge-manifest.json",
    "funding.json",
    "sql-live-input.json",
  ];
  const fileDigests: { name: string; sha256: string }[] = [];
  for (const name of sealedFiles) {
    const src = path.join(projectedDir, name);
    const dst = path.join(runtimeInputDir, name);
    await fsp.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
    await fsp.chmod(dst, 0o444);
    fileDigests.push({ name, sha256: await fileSha256(dst) });
  }

  const rawText = zlib
    .gunzipSync(await fsp.readFile(path.join(runtimeInputDir, "candidate-instances.ndjson.gz")))
    .toString("utf8")
    .trim();
  const rawLines = rawText ? rawText.split("\n") : [];
  const bySelector: Record<string, number> = {};
  let v4Total = 0;
  let v4WithHookField = 0;
  let v4NonEmptyHook = 0;
  for (const line of rawLines) {
    const r = JSON.parse(line) as { selector: string; hookData?: string };
    bySelector[r.selector] = (bySelector[r.selector] ?? 0) + 1;
    if (r.selector === "0x48c89491") {
      v4Total++;
      if (typeof r.hookData === "string") {
        v4WithHookField++;
        if (r.hookData !== "0x") v4NonEmptyHook++;
      }
    }
  }

  const summary = {
    ok: true,
    mode: "incremental-delta-export/v1",
    workRoot: outDir,
    runtimeInputDir,
    priorExportDir: priorDir,
    resizeStatus,
    partitionStatus: partitionInfo?.status ?? "skipped",
    oneDayPrunedEstimate: partitionInfo?.oneDayPrunedEstimate ?? null,
    inputSha256: projection.inputSha256,
    rows: projection.accepted,
    preservedRows: projection.preserved,
    rejectedRows: projection.rejected,
    funding: projection.fundingOffers,
    tradingSelectorCount: tradingSelectors.length,
    tradingSelectors,
    window: {
      fromBlock: targetWindow.fromBlock,
      toBlock: targetWindow.toBlock,
      cutoffHash: targetWindow.headHash,
      transactions: targetWindow.transactions,
      firstTime: targetWindow.firstTime,
      lastTime: targetWindow.lastTime,
    },
    deltaWindow,
    incrementalStats: merged.stats,
    deltaEdgeBytesBilled,
    files: fileDigests,
    v4Stats: { v4Total, v4WithHookField, v4NonEmptyHook },
    selectorCounts: Object.fromEntries(tradingSelectors.map((s) => [s, bySelector[s] ?? 0])),
  };
  await fsp.writeFile(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n", {
    flag: "wx",
    mode: 0o644,
  });
  return summary;
}

async function main(): Promise<void> {
  const [subcommand, ...rest] = process.argv.slice(2);
  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    console.log(
      [
        "Usage:",
        "  sql-incremental-window-cli.ts partition-source [--max-bytes N] [--dry-run]",
        "  sql-incremental-window-cli.ts incremental-export --prior-export-dir DIR --out-dir DIR [--window FILE | --from-day YYYY-MM-DD --through-day YYYY-MM-DD] [--max-bytes N] [--all-enabled-selectors] [--skip-partition-check]",
      ].join("\n"),
    );
    return;
  }

  const { values } = parseArgs({
    args: rest,
    options: {
      "prior-export-dir": { type: "string" },
      "out-dir": { type: "string" },
      window: { type: "string" },
      "from-day": { type: "string" },
      "through-day": { type: "string" },
      "max-bytes": { type: "string", default: "1500000000000" },
      "dry-run": { type: "boolean", default: false },
      "all-enabled-selectors": { type: "boolean", default: false },
      "skip-partition-check": { type: "boolean", default: false },
    },
  });

  const maxBytesStr = values["max-bytes"] ?? "1500000000000";
  assert(/^[1-9]\d{0,18}$/.test(maxBytesStr), "invalid --max-bytes");
  const maxBytes = BigInt(maxBytesStr);

  if (subcommand === "partition-source") {
    const result = await partitionSourceTable({
      maxBytes,
      dryRun: Boolean(values["dry-run"]),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (subcommand === "incremental-export") {
    assert(values["prior-export-dir"], "missing --prior-export-dir");
    assert(values["out-dir"], "missing --out-dir");
    const hasWindowFile = Boolean(values.window);
    const hasDays = Boolean(values["from-day"] || values["through-day"]);
    assert(hasWindowFile !== hasDays, "specify either --window FILE or --from-day YYYY-MM-DD --through-day YYYY-MM-DD");

    let targetWindow: TraceWindow;
    if (values.window) {
      const { checkTraceWindow } = await importScriptModule("selector-trace-store.mjs");
      targetWindow = checkTraceWindow(JSON.parse(await fsp.readFile(values.window, "utf8"))) as TraceWindow;
    } else {
      assert(values["from-day"] && values["through-day"], "both --from-day and --through-day are required");
      targetWindow = await resolveWindowFromDays(values["from-day"], values["through-day"], maxBytes);
    }

    const result = await runIncrementalExport({
      priorExportDir: values["prior-export-dir"],
      outDir: values["out-dir"],
      targetWindow,
      maxBytes,
      directStateOnly: !values["all-enabled-selectors"],
      skipPartitionCheck: Boolean(values["skip-partition-check"]),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  throw new Error(`Unknown subcommand: ${subcommand}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exitCode = 1;
  });
}
