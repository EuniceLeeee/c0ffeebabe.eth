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
  upstreamEdgeSortKey,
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
         const isDirectTrading = Boolean(d.directState) && m.activation.defaultEnabled && (d.domain === 'swap' || d.domain === 'protocol');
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

export interface SelectorTxCensusUncoveredTarget {
  readonly target: string;
  readonly count: number;
}

export interface SelectorTxCensusEntry {
  readonly selectorTxCount?: number;
  readonly coveredTxCount?: number;
  readonly fullyCoveredTxCount?: number;
  readonly selectorCallCount?: number;
  readonly preDedupDiscoveredCallCount: number;
  readonly uncoveredTargets?: readonly SelectorTxCensusUncoveredTarget[];
}

export interface RawBigQuerySelectorCensusRow {
  readonly selector: string;
  readonly selectorTxCount?: string | number;
  readonly coveredTxCount?: string | number;
  readonly fullyCoveredTxCount?: string | number;
  readonly selectorCallCount?: string | number;
  readonly preDedupDiscoveredCallCount?: string | number;
  readonly uncoveredTargets?: readonly {
    readonly target: string;
    readonly count: string | number;
  }[];
}

/** Hoist static IIFEs and rule/plan tables inside `traceFlows` onto `globalThis` so
 * BigQuery V8 workers allocate the ~390 KB catalog once per isolate instead of once per tx. */
export function hoistTraceFlowsUdf(sql: string): string {
  const udfRe = /LANGUAGE js AS r'''\n([\s\S]*?)\n''';/;
  const match = udfRe.exec(sql);
  assert(match, "expected LANGUAGE js AS r''' ... '''; block in renderIndependentTraceEdges SQL");
  const body = match[1]!;
  if (body.includes("globalThis.__mevTraceFlows")) return sql;

  const legacyLogsToken = " const legacyLogs=logs.map(l=>extraTopics.includes(l.topics[0])?{...l,topics:[],data:null}:l);\n";
  let setup: string;
  let perCall: string;
  if (body.includes(legacyLogsToken)) {
    const idx = body.indexOf(legacyLogsToken);
    setup = `${body.slice(0, idx)}\nconst __extraTopicSet = new Set(extraTopics);`;
    perCall = `const legacyLogs = logs.map(l => __extraTopicSet.has(l.topics[0]) ? { ...l, topics: [], data: null } : l);\n${body.slice(idx + legacyLogsToken.length)}`;
  } else {
    const retIdx = body.lastIndexOf("\nreturn ");
    assert(retIdx > 0, "expected final `return ...;` statement in traceFlows UDF");
    setup = body.slice(0, retIdx);
    perCall = body.slice(retIdx + 1);
  }

  const hoisted = [
    "LANGUAGE js AS r'''",
    "const __run = (globalThis.__mevTraceFlows ??= (() => {",
    setup,
    "return (frames, logs) => {",
    perCall,
    "};",
    "})());",
    "return __run(frames, logs);",
    "''';",
  ].join("\n");
  return sql.replace(udfRe, () => hoisted);
}

function narrowObservedCallsToSelectors(sql: string, quotedSelectors: string): string {
  const fromTarget = "  FROM canonical_trace AS t\n  CROSS JOIN UNNEST(traceFlows(";
  assert(sql.includes(fromTarget), "expected `FROM canonical_trace AS t\\n  CROSS JOIN UNNEST(traceFlows(` in renderIndependentTraceEdges SQL");
  const filteredFrom = `  FROM (SELECT * FROM canonical_trace AS t WHERE t.receipt_status=1 AND EXISTS (SELECT 1 FROM UNNEST(t.traces) AS _sf WHERE _sf.status=1 AND _sf.trace_type='call' AND _sf.call_type='call' AND LEFT(_sf.input,10) IN (${quotedSelectors}))) AS t\n  CROSS JOIN UNNEST(traceFlows(`;
  // Avoid marshalling up to 2x 131 KB of outer V4 unlock(bytes) wrapper calldata into V8
  // when both 0x48c89491 discovery and param witnessing read inner 0xf3cd914c PoolManager.swap.
  return sql
    .replace(fromTarget, filteredFrom)
    .replaceAll(
      "AND LENGTH(f.input)<=131074,f.input,NULL)",
      "AND LENGTH(f.input)<=131074,IF(LEFT(f.input,10)='0x48c89491','0x48c89491',f.input),NULL)",
    );
}

/** Partition-aligned block slices (multiples of 4096) so each BigQuery UDF job gets a
 * fresh V8 worker heap without scanning overlapping 4096-block partitions. */
export function partitionAlignedBlockSlices(
  fromBlock: number,
  toBlock: number,
  maxChunkBlocks = 16 * 4096,
): Array<{ readonly fromBlock: number; readonly toBlock: number }> {
  assert(Number.isSafeInteger(fromBlock) && Number.isSafeInteger(toBlock) && fromBlock <= toBlock);
  assert(maxChunkBlocks >= 4096 && maxChunkBlocks % 4096 === 0);
  const out: Array<{ fromBlock: number; toBlock: number }> = [];
  let cur = fromBlock;
  while (cur <= toBlock) {
    const nextBoundary = Math.floor(cur / 4096) * 4096 + maxChunkBlocks - 1;
    const end = Math.min(toBlock, Math.max(cur, nextBoundary));
    out.push({ fromBlock: cur, toBlock: end });
    cur = end + 1;
  }
  return out;
}

function sliceSqlBlockRange(
  sql: string,
  fullFrom: number,
  fullTo: number,
  sliceFrom: number,
  sliceTo: number,
): string {
  if (fullFrom === sliceFrom && fullTo === sliceTo) return sql;
  const target = `WHERE block_number BETWEEN ${fullFrom} AND ${fullTo}`;
  assert(sql.includes(target), `expected \`${target}\` in canonical_trace SQL`);
  return sql.replace(target, `WHERE block_number BETWEEN ${sliceFrom} AND ${sliceTo}`);
}

export function augmentSqlWithHookDataState(sql: string, selectorOverride?: readonly string[]): string {
  const hookSelectTarget =
    "IF(COUNTIF(hookData IS NOT NULL)>0 AND MIN(hookData)=MAX(hookData), MIN(hookData), NULL) AS hookData,";
  assert(sql.includes(hookSelectTarget), "expected hookData aggregation clause in renderIndependentTraceEdges SQL");
  let out = hoistTraceFlowsUdf(sql).replace(
    hookSelectTarget,
    `${hookSelectTarget}\n  CASE WHEN COUNTIF(hookData IS NOT NULL)=0 THEN 'absent' WHEN MIN(hookData)=MAX(hookData) THEN 'uniform' ELSE 'nonuniform' END AS hookDataState,`,
  );
  if (selectorOverride && selectorOverride.length > 0) {
    const sorted = [...new Set(selectorOverride.map((s) => s.toLowerCase()))].sort();
    for (const s of sorted) assert.match(s, /^0x[0-9a-f]{8}$/);
    const quoted = sorted.map((s) => `'${s}'`).join(",");
    const clause = `\nWHERE selector IN (${quoted})\nGROUP BY `;
    const replaced = out.replace(/\nWHERE selector IN \([^\n]+\)\nGROUP BY /, clause);
    assert.notEqual(replaced, out, "expected WHERE selector IN (...) clause in liveSelectorsOnly SQL");
    out = narrowObservedCallsToSelectors(replaced, quoted);
  } else {
    const m = /\nWHERE selector IN \(([^\n]+)\)\nGROUP BY /.exec(out);
    if (m?.[1]) {
      out = narrowObservedCallsToSelectors(out, m[1]);
    }
  }
  return out;
}

/** Single-scan combined SQL returning both deduplicated `edge` rows (with `hookDataState`)
 * and pre-dedup `census` rows from a single `canonical_trace` + `traceFlows(...)` evaluation,
 * eliminating the duplicate table scan and duplicate JS UDF pass. */
export function renderCombinedEdgesAndCensusSql(
  baseEdgeSql: string,
  selectors: readonly string[],
  uncoveredLimit = 200,
): string {
  const sorted = [...new Set(selectors.map((s) => s.toLowerCase()))].sort();
  assert(sorted.length > 0, "renderCombinedEdgesAndCensusSql requires at least 1 selector");
  for (const s of sorted) assert.match(s, /^0x[0-9a-f]{8}$/, `invalid selector: ${s}`);
  const quoted = sorted.map((s) => `'${s}'`).join(",");

  const augmented = augmentSqlWithHookDataState(baseEdgeSql, sorted);
  const selectMarker = "\nSELECT selector, poolAddress, poolId, tokenIn, tokenOut,";
  const selectIdx = augmented.lastIndexOf(selectMarker);
  assert(selectIdx > 0, "expected outer `SELECT selector, poolAddress, ...` in augmented edge SQL");
  const ctePrefix = augmented.slice(0, selectIdx);
  const outerEdgeSelect = augmented
    .slice(selectIdx + 1)
    .replace(/\nORDER BY selector,poolAddress,poolId,tokenIn,tokenOut;\s*$/, "")
    .replace("COUNT(*) AS observations,", "CAST(COUNT(*) AS STRING) AS observations,");
  assert(
    outerEdgeSelect.includes("CAST(COUNT(*) AS STRING) AS observations,"),
    "expected `COUNT(*) AS observations,` in outer edge SELECT",
  );

  return `${ctePrefix}, edgeRows AS (
${outerEdgeSelect}
), validSelectorCalls AS (
  SELECT
    t.tx_hash AS txHash,
    LEFT(f.input, 10) AS selector,
    f.trace_address AS callPath,
    f.to_address AS target
  FROM canonical_trace AS t
  CROSS JOIN UNNEST(t.traces) AS f
  WHERE t.receipt_status = 1
    AND f.trace_type = 'call'
    AND f.call_type = 'call'
    AND f.status = 1
    AND f.to_address IS NOT NULL
    AND REGEXP_CONTAINS(f.to_address, r'^0x[0-9a-f]{40}$')
    AND LEFT(f.input, 10) IN (${quoted})
    AND NOT EXISTS (
      SELECT 1 FROM UNNEST(t.traces) AS a
      WHERE a.trace_address != ''
        AND STARTS_WITH(f.trace_address, CONCAT(a.trace_address, ','))
        AND (a.status != 1 OR (a.trace_type = 'call' AND a.call_type = 'staticcall'))
    )
), discoveredBySelector AS (
  SELECT txHash, selector, callPath
  FROM observedCalls
  WHERE selector IN (${quoted})
), callLevel AS (
  SELECT
    v.selector,
    v.txHash,
    v.callPath,
    v.target,
    COUNT(d.txHash) AS discoveredEdgesOnCall
  FROM validSelectorCalls AS v
  LEFT JOIN discoveredBySelector AS d
    ON v.txHash = d.txHash AND v.selector = d.selector AND v.callPath = d.callPath
  GROUP BY v.selector, v.txHash, v.callPath, v.target
), txLevel AS (
  SELECT
    selector,
    txHash,
    COUNT(*) AS txSelectorCalls,
    SUM(discoveredEdgesOnCall) AS txDiscoveredCalls,
    COUNTIF(discoveredEdgesOnCall > 0) AS txCoveredCalls
  FROM callLevel
  GROUP BY selector, txHash
), uncoveredByTarget AS (
  SELECT
    selector,
    target,
    COUNT(*) AS uncoveredCallCount
  FROM callLevel
  WHERE discoveredEdgesOnCall = 0
  GROUP BY selector, target
), uncoveredAgg AS (
  SELECT
    selector,
    ARRAY_AGG(
      STRUCT(target, uncoveredCallCount AS count)
      ORDER BY uncoveredCallCount DESC, target ASC
      LIMIT ${uncoveredLimit}
    ) AS uncoveredTargets
  FROM uncoveredByTarget
  GROUP BY selector
), txAgg AS (
  SELECT
    selector,
    COUNT(*) AS selectorTxCount,
    COUNTIF(txDiscoveredCalls > 0) AS coveredTxCount,
    COUNTIF(txDiscoveredCalls > 0 AND txCoveredCalls = txSelectorCalls) AS fullyCoveredTxCount,
    SUM(txSelectorCalls) AS selectorCallCount,
    SUM(txDiscoveredCalls) AS preDedupDiscoveredCallCount
  FROM txLevel
  GROUP BY selector
), censusRows AS (
  SELECT
    s AS selector,
    COALESCE(a.selectorTxCount, 0) AS selectorTxCount,
    COALESCE(a.coveredTxCount, 0) AS coveredTxCount,
    COALESCE(a.fullyCoveredTxCount, 0) AS fullyCoveredTxCount,
    COALESCE(a.selectorCallCount, 0) AS selectorCallCount,
    COALESCE(a.preDedupDiscoveredCallCount, 0) AS preDedupDiscoveredCallCount,
    IFNULL(u.uncoveredTargets, ARRAY<STRUCT<target STRING, count INT64>>[]) AS uncoveredTargets
  FROM UNNEST([${quoted}]) AS s
  LEFT JOIN txAgg AS a ON a.selector = s
  LEFT JOIN uncoveredAgg AS u ON u.selector = s
)
SELECT 'edge' AS rowKind, TO_JSON_STRING(e) AS payload FROM edgeRows AS e
UNION ALL
SELECT 'census' AS rowKind, TO_JSON_STRING(c) AS payload FROM censusRows AS c;`;
}

export function splitCombinedEdgesAndCensusRows(
  rawRows: ReadonlyArray<{ readonly rowKind: string; readonly payload: string }>,
): {
  readonly edges: UpstreamEdgeRow[];
  readonly census: Record<string, SelectorTxCensusEntry>;
} {
  const edges: UpstreamEdgeRow[] = [];
  const census: Record<string, SelectorTxCensusEntry> = {};
  for (const item of rawRows) {
    if (item.rowKind === "edge") {
      const parsed = JSON.parse(item.payload) as UpstreamEdgeRow;
      edges.push({ ...parsed, observations: String(parsed.observations) });
    } else if (item.rowKind === "census") {
      const norm = normalizeBigQuerySelectorCensusRow(JSON.parse(item.payload) as RawBigQuerySelectorCensusRow);
      census[norm.selector] = norm.entry;
    } else {
      throw new Error(`unexpected combined SQL rowKind: ${item.rowKind}`);
    }
  }
  return { edges, census };
}

/** Transform `renderIndependentTraceEdges` SQL into a pre-dedup call & tx parity census query
 * reusing the exact `canonical_trace` + `traceFlows` `observedCalls` CTEs. */
export function renderSelectorParityCensusSql(baseEdgeSql: string, selectors: readonly string[]): string {
  const sorted = [...new Set(selectors.map((s) => s.toLowerCase()))].sort();
  assert(sorted.length > 0, "renderSelectorParityCensusSql requires at least 1 selector");
  for (const s of sorted) assert.match(s, /^0x[0-9a-f]{8}$/, `invalid selector: ${s}`);
  const quoted = sorted.map((s) => `'${s}'`).join(",");

  const hoistedBase = hoistTraceFlowsUdf(baseEdgeSql);
  const splitMarker = "\n), observations AS (\n";
  const splitIdx = hoistedBase.lastIndexOf(splitMarker);
  assert(splitIdx > 0, "expected `), observations AS (` CTE boundary in renderIndependentTraceEdges SQL");
  const head = narrowObservedCallsToSelectors(hoistedBase.slice(0, splitIdx), quoted);

  return `${head}
), validSelectorCalls AS (
  SELECT
    t.tx_hash AS txHash,
    LEFT(f.input, 10) AS selector,
    f.trace_address AS callPath,
    f.to_address AS target
  FROM canonical_trace AS t
  CROSS JOIN UNNEST(t.traces) AS f
  WHERE t.receipt_status = 1
    AND f.trace_type = 'call'
    AND f.call_type = 'call'
    AND f.status = 1
    AND f.to_address IS NOT NULL
    AND REGEXP_CONTAINS(f.to_address, r'^0x[0-9a-f]{40}$')
    AND LEFT(f.input, 10) IN (${quoted})
    AND NOT EXISTS (
      SELECT 1 FROM UNNEST(t.traces) AS a
      WHERE a.trace_address != ''
        AND STARTS_WITH(f.trace_address, CONCAT(a.trace_address, ','))
        AND (a.status != 1 OR (a.trace_type = 'call' AND a.call_type = 'staticcall'))
    )
), discoveredBySelector AS (
  SELECT txHash, selector, callPath
  FROM observedCalls
  WHERE selector IN (${quoted})
), callLevel AS (
  SELECT
    v.selector,
    v.txHash,
    v.callPath,
    v.target,
    COUNT(d.txHash) AS discoveredEdgesOnCall
  FROM validSelectorCalls AS v
  LEFT JOIN discoveredBySelector AS d
    ON v.txHash = d.txHash AND v.selector = d.selector AND v.callPath = d.callPath
  GROUP BY v.selector, v.txHash, v.callPath, v.target
), txLevel AS (
  SELECT
    selector,
    txHash,
    COUNT(*) AS txSelectorCalls,
    SUM(discoveredEdgesOnCall) AS txDiscoveredCalls,
    COUNTIF(discoveredEdgesOnCall > 0) AS txCoveredCalls
  FROM callLevel
  GROUP BY selector, txHash
), uncoveredByTarget AS (
  SELECT
    selector,
    target,
    COUNT(*) AS uncoveredCallCount
  FROM callLevel
  WHERE discoveredEdgesOnCall = 0
  GROUP BY selector, target
), uncoveredAgg AS (
  SELECT
    selector,
    ARRAY_AGG(
      STRUCT(target, uncoveredCallCount AS count)
      ORDER BY uncoveredCallCount DESC, target ASC
      LIMIT 25
    ) AS uncoveredTargets
  FROM uncoveredByTarget
  GROUP BY selector
), txAgg AS (
  SELECT
    selector,
    COUNT(*) AS selectorTxCount,
    COUNTIF(txDiscoveredCalls > 0) AS coveredTxCount,
    COUNTIF(txDiscoveredCalls > 0 AND txCoveredCalls = txSelectorCalls) AS fullyCoveredTxCount,
    SUM(txSelectorCalls) AS selectorCallCount,
    SUM(txDiscoveredCalls) AS preDedupDiscoveredCallCount
  FROM txLevel
  GROUP BY selector
)
SELECT
  s AS selector,
  COALESCE(a.selectorTxCount, 0) AS selectorTxCount,
  COALESCE(a.coveredTxCount, 0) AS coveredTxCount,
  COALESCE(a.fullyCoveredTxCount, 0) AS fullyCoveredTxCount,
  COALESCE(a.selectorCallCount, 0) AS selectorCallCount,
  COALESCE(a.preDedupDiscoveredCallCount, 0) AS preDedupDiscoveredCallCount,
  IFNULL(u.uncoveredTargets, ARRAY<STRUCT<target STRING, count INT64>>[]) AS uncoveredTargets
FROM UNNEST([${quoted}]) AS s
LEFT JOIN txAgg AS a ON a.selector = s
LEFT JOIN uncoveredAgg AS u ON u.selector = s
ORDER BY selector;`;
}

/** Lightweight trace-only call/tx census query (does NOT scan `logs` or invoke JS UDFs). */
export function renderLightweightSelectorCallCensusSql(traceReadSql: string, selectors: readonly string[]): string {
  const sorted = [...new Set(selectors.map((s) => s.toLowerCase()))].sort();
  assert(sorted.length > 0, "renderLightweightSelectorCallCensusSql requires at least 1 selector");
  for (const s of sorted) assert.match(s, /^0x[0-9a-f]{8}$/, `invalid selector: ${s}`);
  const quoted = sorted.map((s) => `'${s}'`).join(",");

  return `WITH canonical_trace AS (
${traceReadSql}
), validSelectorCalls AS (
  SELECT
    t.tx_hash AS txHash,
    LEFT(f.input, 10) AS selector
  FROM canonical_trace AS t
  CROSS JOIN UNNEST(t.traces) AS f
  WHERE t.receipt_status = 1
    AND f.trace_type = 'call'
    AND f.call_type = 'call'
    AND f.status = 1
    AND f.to_address IS NOT NULL
    AND REGEXP_CONTAINS(f.to_address, r'^0x[0-9a-f]{40}$')
    AND LEFT(f.input, 10) IN (${quoted})
    AND NOT EXISTS (
      SELECT 1 FROM UNNEST(t.traces) AS a
      WHERE a.trace_address != ''
        AND STARTS_WITH(f.trace_address, CONCAT(a.trace_address, ','))
        AND (a.status != 1 OR (a.trace_type = 'call' AND a.call_type = 'staticcall'))
    )
), agg AS (
  SELECT
    selector,
    COUNT(DISTINCT txHash) AS selectorTxCount,
    COUNT(*) AS selectorCallCount
  FROM validSelectorCalls
  GROUP BY selector
)
SELECT
  s AS selector,
  COALESCE(a.selectorTxCount, 0) AS selectorTxCount,
  COALESCE(a.selectorCallCount, 0) AS selectorCallCount
FROM UNNEST([${quoted}]) AS s
LEFT JOIN agg AS a ON a.selector = s
ORDER BY selector;`;
}

export function normalizeBigQuerySelectorCensusRow(
  raw: RawBigQuerySelectorCensusRow,
): { readonly selector: string; readonly entry: Required<SelectorTxCensusEntry> } {
  const selector = String(raw.selector).toLowerCase();
  assert.match(selector, /^0x[0-9a-f]{8}$/, `invalid census selector: ${raw.selector}`);
  const selectorTxCount = Number(raw.selectorTxCount ?? 0);
  const coveredTxCount = Number(raw.coveredTxCount ?? 0);
  const fullyCoveredTxCount = Number(raw.fullyCoveredTxCount ?? coveredTxCount);
  const selectorCallCount = Number(raw.selectorCallCount ?? 0);
  const preDedupDiscoveredCallCount = Number(raw.preDedupDiscoveredCallCount ?? 0);
  assert(
    Number.isSafeInteger(selectorTxCount) && selectorTxCount >= 0 &&
    Number.isSafeInteger(coveredTxCount) && coveredTxCount >= 0 &&
    selectorTxCount >= coveredTxCount &&
    Number.isSafeInteger(fullyCoveredTxCount) && fullyCoveredTxCount >= 0 &&
    coveredTxCount >= fullyCoveredTxCount &&
    Number.isSafeInteger(selectorCallCount) && selectorCallCount >= 0 &&
    Number.isSafeInteger(preDedupDiscoveredCallCount) && preDedupDiscoveredCallCount >= 0,
    `invalid census counts for ${selector}`,
  );
  const uncoveredTargets = (raw.uncoveredTargets ?? [])
    .map((u) => ({ target: String(u.target).toLowerCase(), count: Number(u.count) }))
    .filter((u) => /^0x[0-9a-f]{40}$/.test(u.target) && Number.isSafeInteger(u.count) && u.count > 0)
    .sort((a, b) => b.count - a.count || a.target.localeCompare(b.target));
  return {
    selector,
    entry: {
      selectorTxCount,
      coveredTxCount,
      fullyCoveredTxCount,
      selectorCallCount,
      preDedupDiscoveredCallCount,
      uncoveredTargets,
    },
  };
}

/** Sum pre-dedup `observations` per selector from merged `upstream/edges.json` rows. */
export function summarizeUpstreamObservationsBySelector(
  edges: readonly Pick<UpstreamEdgeRow, "selector" | "observations">[],
  selectors?: readonly string[],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of selectors ?? []) out.set(s.toLowerCase(), 0);
  for (const e of edges) {
    const sel = e.selector.toLowerCase();
    const obs = Number(e.observations);
    assert(Number.isSafeInteger(obs) && obs >= 0, `invalid edge observation count for ${sel}`);
    out.set(sel, (out.get(sel) ?? 0) + obs);
  }
  return out;
}

/** Merge incremental pre-dedup selector call & tx counts across disjoint block windows,
 * replacing any selectors in `replacedSelectors` with refreshed full-window counts. */
export function mergeSelectorTxCounts(input: {
  readonly selectors: readonly string[];
  readonly prior?: Readonly<Record<string, SelectorTxCensusEntry>>;
  readonly delta?: Readonly<Record<string, SelectorTxCensusEntry>>;
  readonly replacedSelectors?: ReadonlySet<string>;
  readonly replacement?: Readonly<Record<string, SelectorTxCensusEntry>>;
  readonly maxUncoveredTargets?: number;
}): Record<string, SelectorTxCensusEntry> {
  const replaced = input.replacedSelectors ?? new Set<string>();
  const limit = input.maxUncoveredTargets ?? 25;
  const out: Record<string, SelectorTxCensusEntry> = {};

  for (const rawSel of [...new Set(input.selectors.map((s) => s.toLowerCase()))].sort()) {
    if (replaced.has(rawSel)) {
      const rep = input.replacement?.[rawSel];
      out[rawSel] = rep
        ? {
            ...(rep.selectorTxCount !== undefined ? { selectorTxCount: rep.selectorTxCount } : {}),
            ...(rep.coveredTxCount !== undefined ? { coveredTxCount: rep.coveredTxCount } : {}),
            ...(rep.fullyCoveredTxCount !== undefined ? { fullyCoveredTxCount: rep.fullyCoveredTxCount } : {}),
            ...(rep.selectorCallCount !== undefined ? { selectorCallCount: rep.selectorCallCount } : {}),
            preDedupDiscoveredCallCount: rep.preDedupDiscoveredCallCount,
            uncoveredTargets: [...(rep.uncoveredTargets ?? [])].slice(0, limit),
          }
        : {
            selectorTxCount: 0,
            coveredTxCount: 0,
            fullyCoveredTxCount: 0,
            selectorCallCount: 0,
            preDedupDiscoveredCallCount: 0,
            uncoveredTargets: [],
          };
      continue;
    }

    const p = input.prior?.[rawSel];
    const d = input.delta?.[rawSel];
    const targetCounts = new Map<string, number>();
    for (const item of [...(p?.uncoveredTargets ?? []), ...(d?.uncoveredTargets ?? [])]) {
      const t = item.target.toLowerCase();
      if (item.count > 0) targetCounts.set(t, (targetCounts.get(t) ?? 0) + item.count);
    }
    const uncoveredTargets = [...targetCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, limit)
      .map(([target, count]) => ({ target, count }));

    const hasTx = (p === undefined || p.selectorTxCount !== undefined) && (d === undefined || d.selectorTxCount !== undefined);
    const hasCov = (p === undefined || p.coveredTxCount !== undefined) && (d === undefined || d.coveredTxCount !== undefined);
    const hasFullCov = hasCov;
    const hasCall = (p === undefined || p.selectorCallCount !== undefined) && (d === undefined || d.selectorCallCount !== undefined);

    out[rawSel] = {
      ...(hasTx ? { selectorTxCount: (p?.selectorTxCount ?? 0) + (d?.selectorTxCount ?? 0) } : {}),
      ...(hasCov ? { coveredTxCount: (p?.coveredTxCount ?? 0) + (d?.coveredTxCount ?? 0) } : {}),
      ...(hasFullCov
        ? {
            fullyCoveredTxCount:
              (p?.fullyCoveredTxCount ?? p?.coveredTxCount ?? 0) +
              (d?.fullyCoveredTxCount ?? d?.coveredTxCount ?? 0),
          }
        : {}),
      ...(hasCall ? { selectorCallCount: (p?.selectorCallCount ?? 0) + (d?.selectorCallCount ?? 0) } : {}),
      preDedupDiscoveredCallCount: (p?.preDedupDiscoveredCallCount ?? 0) + (d?.preDedupDiscoveredCallCount ?? 0),
      uncoveredTargets,
    };
  }
  return out;
}

async function dryRunBigQueryBytes(sql: string): Promise<bigint> {
  const { googleApi } = await importScriptModule("selector-query-client.mjs");
  const { BASE, LOCATION, PROJECT } = await importScriptModule("selector-trace-store.mjs");
  const api = googleApi();
  const dry = await api(`${BASE}/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jobReference: { projectId: PROJECT, location: LOCATION },
      configuration: {
        dryRun: true,
        query: { query: sql, useLegacySql: false },
      },
    }),
  });
  return BigInt(String(dry.statistics?.query?.totalBytesProcessed ?? "0"));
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
    for (const priorSel of priorFpMap.keys()) {
      if (!currentFingerprints.has(priorSel)) {
        replacedSelectors.add(priorSel);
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
  let combinedDeltaCensus: Record<string, SelectorTxCensusEntry> | undefined;
  let deltaEdgeJobId: string | null = null;
  let deltaEdgeBytesBilled = "0";
  let deltaEdgeElapsedMs = 0;
  let savedBaseDeltaSql: string | null = null;

  let replacementRows: UpstreamEdgeRow[] = [];
  let combinedReplacementCensus: Record<string, SelectorTxCensusEntry> | undefined;
  let replacementJobId: string | null = null;
  let replacementBytesBilled = "0";

  const upstreamDir = path.join(outDir, "upstream");
  const projectedDir = path.join(outDir, "projected");
  const runtimeInputDir = path.join(outDir, "runtime-input");
  await fsp.mkdir(upstreamDir, { recursive: true, mode: 0o755 });
  await fsp.writeFile(path.join(outDir, "window.json"), JSON.stringify(targetWindow, null, 2) + "\n", { mode: 0o644 });

  const isUdfOom = (err: unknown): boolean =>
    err instanceof Error && /UDF out of memory/i.test(err.message);

  async function runSlicedCombinedEdgesAndCensusQuery(
    baseEdgeSql: string,
    selectors: readonly string[],
    winFrom: number,
    winTo: number,
    labelPrefix: string,
  ): Promise<{
    rows: UpstreamEdgeRow[];
    census: Record<string, SelectorTxCensusEntry>;
    jobIds: string[];
    bytesBilled: bigint;
    elapsedMs: number;
  }> {
    const combinedSql = renderCombinedEdgesAndCensusSql(baseEdgeSql, selectors, 200);
    const initialSlices = partitionAlignedBlockSlices(winFrom, winTo, 16 * 4096);
    let accEdges: UpstreamEdgeRow[] = [];
    let accHooks = new Map<string, HookDataState>();
    let accCensus: Record<string, SelectorTxCensusEntry> = Object.fromEntries(
      selectors.map((s) => [
        s.toLowerCase(),
        {
          selectorTxCount: 0,
          coveredTxCount: 0,
          fullyCoveredTxCount: 0,
          selectorCallCount: 0,
          preDedupDiscoveredCallCount: 0,
          uncoveredTargets: [],
        },
      ]),
    );
    const jobIds: string[] = [];
    let bytesBilled = 0n;
    let elapsedMs = 0;

    const runRange = async (sFrom: number, sTo: number): Promise<void> => {
      const sliceSql = sliceSqlBlockRange(combinedSql, winFrom, winTo, sFrom, sTo);
      try {
        const res = await runBigQueryPaged<{ rowKind: string; payload: string }>(
          sliceSql,
          `${labelPrefix}_${sFrom}_${sTo}`,
          options.maxBytes,
          (fields, r) => decodeRow(fields, r) as { rowKind: string; payload: string },
        );
        jobIds.push(res.jobId);
        bytesBilled += BigInt(res.bytesBilled);
        elapsedMs += res.elapsedMs;
        const split = splitCombinedEdgesAndCensusRows(res.rows);
        const folded = mergeUpstreamEdgeRows({
          priorRows: accEdges,
          deltaRows: split.edges,
          priorHookStates: accHooks,
        });
        accHooks = folded.hookStates;
        accEdges = folded.edges.map((e) => ({
          ...e,
          hookDataState: folded.hookStates.get(upstreamEdgeSortKey(e)) ?? "absent",
        }));
        accCensus = mergeSelectorTxCounts({
          selectors,
          prior: accCensus,
          delta: split.census,
          maxUncoveredTargets: 200,
        });
      } catch (err) {
        if (isUdfOom(err) && sFrom < sTo) {
          const mid = Math.floor((sFrom + sTo) / 2);
          console.error(`  -> Slice ${sFrom}..${sTo} hit UDF OOM; bisecting into ${sFrom}..${mid} and ${mid + 1}..${sTo}...`);
          await runRange(sFrom, mid);
          await runRange(mid + 1, sTo);
          return;
        }
        throw err;
      }
    };

    for (const [idx, sl] of initialSlices.entries()) {
      console.error(`  -> [${idx + 1}/${initialSlices.length}] ${labelPrefix} (edges+census single scan) blocks ${sl.fromBlock}..${sl.toBlock}...`);
      await runRange(sl.fromBlock, sl.toBlock);
    }
    const finalCensus = mergeSelectorTxCounts({
      selectors,
      prior: accCensus,
      maxUncoveredTargets: 25,
    });
    return { rows: accEdges, census: finalCensus, jobIds, bytesBilled, elapsedMs };
  }

  if (deltaWindow) {
    console.error(
      `[4/6] Querying delta-only edges+census (single scan) & funding for blocks ${deltaWindow.fromBlock}..${deltaWindow.toBlock} (${deltaWindow.transactions} txs)...`,
    );
    const baseDeltaSql = await renderIndependentTraceEdges(deltaWindow, {
      liveSelectorsOnly: true,
      fixedSource: { snapshotAt },
    });
    savedBaseDeltaSql = baseDeltaSql;
    const deltaCombinedSql = renderCombinedEdgesAndCensusSql(baseDeltaSql, tradingSelectors, 200);
    await fsp.writeFile(path.join(upstreamDir, "delta-query.sql"), deltaCombinedSql, { flag: "wx", mode: 0o644 });

    const deltaFundingSql = await renderSqlFundingSources(HISTORY, listenerDir, {
      traceRead: fixedTraceRead(deltaWindow, snapshotAt),
    });
    await fsp.writeFile(path.join(upstreamDir, "delta-funding-query.sql"), deltaFundingSql, { flag: "wx", mode: 0o644 });

    const [edgeRes, fundRes] = await Promise.all([
      runSlicedCombinedEdgesAndCensusQuery(
        baseDeltaSql,
        tradingSelectors,
        deltaWindow.fromBlock,
        deltaWindow.toBlock,
        "delta_edges",
      ),
      runBigQueryPaged<RawFundingWitnessRow>(deltaFundingSql, "delta_funding", options.maxBytes, (fields, r) => {
        const decoded = decodeRow(fields, r) as { body: string };
        return JSON.parse(decoded.body) as RawFundingWitnessRow;
      }),
    ]);

    deltaRows = edgeRes.rows;
    combinedDeltaCensus = edgeRes.census;
    deltaEdgeJobId = edgeRes.jobIds.join(",");
    deltaEdgeBytesBilled = String(edgeRes.bytesBilled);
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

  async function runSlicedCensusQuery(
    baseCensusSql: string,
    selectors: readonly string[],
    winFrom: number,
    winTo: number,
    labelPrefix: string,
  ): Promise<{ doc: Record<string, SelectorTxCensusEntry>; jobIds: string[]; bytesBilled: bigint }> {
    const widenedSql = baseCensusSql.replace("LIMIT 25\n    ) AS uncoveredTargets", "LIMIT 200\n    ) AS uncoveredTargets");
    const initialSlices = partitionAlignedBlockSlices(winFrom, winTo, 16 * 4096);
    let accDoc: Record<string, SelectorTxCensusEntry> = Object.fromEntries(
      selectors.map((s) => [
        s.toLowerCase(),
        {
          selectorTxCount: 0,
          coveredTxCount: 0,
          fullyCoveredTxCount: 0,
          selectorCallCount: 0,
          preDedupDiscoveredCallCount: 0,
          uncoveredTargets: [],
        },
      ]),
    );
    const jobIds: string[] = [];
    let bytesBilled = 0n;

    const runRange = async (sFrom: number, sTo: number): Promise<void> => {
      const sliceSql = sliceSqlBlockRange(widenedSql, winFrom, winTo, sFrom, sTo);
      try {
        const res = await runBigQueryPaged<RawBigQuerySelectorCensusRow>(
          sliceSql,
          `${labelPrefix}_${sFrom}_${sTo}`,
          options.maxBytes,
          (fields, r) => decodeRow(fields, r) as RawBigQuerySelectorCensusRow,
        );
        jobIds.push(res.jobId);
        bytesBilled += BigInt(res.bytesBilled);
        const sliceDoc: Record<string, SelectorTxCensusEntry> = {};
        for (const rawRow of res.rows) {
          const norm = normalizeBigQuerySelectorCensusRow(rawRow);
          sliceDoc[norm.selector] = norm.entry;
        }
        accDoc = mergeSelectorTxCounts({
          selectors,
          prior: accDoc,
          delta: sliceDoc,
          maxUncoveredTargets: 200,
        });
      } catch (err) {
        if (isUdfOom(err) && sFrom < sTo) {
          const mid = Math.floor((sFrom + sTo) / 2);
          console.error(`  -> Census slice ${sFrom}..${sTo} hit UDF OOM; bisecting into ${sFrom}..${mid} and ${mid + 1}..${sTo}...`);
          await runRange(sFrom, mid);
          await runRange(mid + 1, sTo);
          return;
        }
        throw err;
      }
    };

    for (const [idx, sl] of initialSlices.entries()) {
      console.error(`  -> [${idx + 1}/${initialSlices.length}] ${labelPrefix} blocks ${sl.fromBlock}..${sl.toBlock}...`);
      await runRange(sl.fromBlock, sl.toBlock);
    }
    const finalDoc = mergeSelectorTxCounts({
      selectors,
      prior: accDoc,
      maxUncoveredTargets: 25,
    });
    return { doc: finalDoc, jobIds, bytesBilled };
  }

  const activeReplacedSelectors = [...replacedSelectors].filter((s) => currentFingerprints.has(s));
  if (activeReplacedSelectors.length > 0) {
    console.error(`[4b/6] Refreshing ${activeReplacedSelectors.length} modified selector(s) across full window (single-scan edges+census): ${activeReplacedSelectors.join(", ")}...`);
    const fullBaseSql = await renderIndependentTraceEdges(targetWindow, {
      liveSelectorsOnly: true,
      fixedSource: { snapshotAt },
    });
    const refreshRes = await runSlicedCombinedEdgesAndCensusQuery(
      fullBaseSql,
      activeReplacedSelectors,
      targetWindow.fromBlock,
      targetWindow.toBlock,
      "refresh_selectors",
    );
    replacementRows = refreshRes.rows;
    combinedReplacementCensus = refreshRes.census;
    replacementJobId = refreshRes.jobIds.join(",");
    replacementBytesBilled = String(refreshRes.bytesBilled);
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

  console.error(`[5b/6] Building pre-dedup selector call/tx parity census -> ${outDir}/selector-tx-counts.json...`);
  const upstreamObsBySelector = summarizeUpstreamObservationsBySelector(merged.edges, tradingSelectors);
  const priorTxCountsPath = path.join(priorDir, "selector-tx-counts.json");
  let priorTxCounts: Record<string, SelectorTxCensusEntry> | undefined;
  if (fs.existsSync(priorTxCountsPath)) {
    const rawPriorCounts = JSON.parse(await fsp.readFile(priorTxCountsPath, "utf8")) as Record<
      string,
      SelectorTxCensusEntry
    >;
    priorTxCounts = {};
    for (const [k, v] of Object.entries(rawPriorCounts)) {
      priorTxCounts[k.toLowerCase()] = v;
    }
  }

  const unchangedSelectors = tradingSelectors
    .map((s) => s.toLowerCase())
    .filter((s) => !replacedSelectors.has(s));
  const hasCompletePriorCensus =
    priorTxCounts !== undefined &&
    unchangedSelectors.every((s) => {
      const entry = priorTxCounts![s];
      return (
        entry !== undefined &&
        typeof entry.selectorTxCount === "number" &&
        typeof entry.coveredTxCount === "number" &&
        typeof entry.selectorCallCount === "number"
      );
    });

  let selectorTxCountsDoc: Record<string, SelectorTxCensusEntry>;
  let selectorTxCensusMode = "observations-only";
  let selectorTxCensusBytesBilled = "0";
  const selectorTxCensusJobIds: string[] = [];

  if (tradingSelectors.length === 0) {
    selectorTxCountsDoc = {};
    selectorTxCensusMode = "empty";
  } else if (hasCompletePriorCensus) {
    // Zero duplicate BigQuery scans: reuse the census rows already produced in-flight
    // by the single-scan combined queries in [4/6] (delta) and [4b/6] (refresh)!
    let deltaCensus: Record<string, SelectorTxCensusEntry> | undefined = combinedDeltaCensus;
    let replacementCensus: Record<string, SelectorTxCensusEntry> | undefined = combinedReplacementCensus;
    let censusWithinBudget = true;

    if (deltaWindow && !deltaCensus && savedBaseDeltaSql && unchangedSelectors.length > 0) {
      const deltaCensusSql = renderSelectorParityCensusSql(savedBaseDeltaSql, unchangedSelectors);
      const estDeltaBytes = await dryRunBigQueryBytes(deltaCensusSql);
      if (estDeltaBytes <= options.maxBytes) {
        const res = await runBigQueryPaged<RawBigQuerySelectorCensusRow>(
          deltaCensusSql,
          "delta_selector_census",
          options.maxBytes,
          (fields, r) => decodeRow(fields, r) as RawBigQuerySelectorCensusRow,
        );
        deltaCensus = {};
        for (const rawRow of res.rows) {
          const norm = normalizeBigQuerySelectorCensusRow(rawRow);
          deltaCensus[norm.selector] = norm.entry;
        }
        selectorTxCensusBytesBilled = String(BigInt(selectorTxCensusBytesBilled) + BigInt(res.bytesBilled));
        selectorTxCensusJobIds.push(res.jobId);
      } else {
        censusWithinBudget = false;
      }
    }

    if (censusWithinBudget && !replacementCensus && activeReplacedSelectors.length > 0) {
      const refreshCensusSql = renderSelectorParityCensusSql(fullWindowSql, activeReplacedSelectors);
      const estRefreshBytes = await dryRunBigQueryBytes(refreshCensusSql);
      if (estRefreshBytes <= options.maxBytes) {
        const res = await runSlicedCensusQuery(
          refreshCensusSql,
          activeReplacedSelectors,
          targetWindow.fromBlock,
          targetWindow.toBlock,
          "refresh_selector_census",
        );
        replacementCensus = res.doc;
        selectorTxCensusBytesBilled = String(BigInt(selectorTxCensusBytesBilled) + res.bytesBilled);
        selectorTxCensusJobIds.push(...res.jobIds);
      } else {
        censusWithinBudget = false;
      }
    }

    if (censusWithinBudget) {
      selectorTxCountsDoc = mergeSelectorTxCounts({
        selectors: tradingSelectors,
        prior: priorTxCounts,
        delta: deltaCensus,
        replacedSelectors,
        replacement: replacementCensus,
      });
      selectorTxCensusMode = deltaWindow ? "single-scan-delta-merged" : activeReplacedSelectors.length > 0 ? "single-scan-refresh-merged" : "reused-prior";
    } else {
      selectorTxCountsDoc = Object.fromEntries(
        tradingSelectors.map((s) => {
          const sel = s.toLowerCase();
          return [sel, { preDedupDiscoveredCallCount: upstreamObsBySelector.get(sel) ?? 0 }];
        }),
      );
      selectorTxCensusMode = "observations-only-budget-capped";
    }
  } else {
    const fullCensusSql = renderSelectorParityCensusSql(fullWindowSql, tradingSelectors);
    const estFullBytes = await dryRunBigQueryBytes(fullCensusSql);
    if (estFullBytes <= options.maxBytes) {
      const res = await runSlicedCensusQuery(
        fullCensusSql,
        tradingSelectors,
        targetWindow.fromBlock,
        targetWindow.toBlock,
        "full_selector_census",
      );
      selectorTxCountsDoc = res.doc;
      selectorTxCensusBytesBilled = String(res.bytesBilled);
      selectorTxCensusJobIds.push(...res.jobIds);
      selectorTxCensusMode = "full-window-backfill";
    } else {
      const lightSql = renderLightweightSelectorCallCensusSql(
        fixedTraceRead(targetWindow, snapshotAt),
        tradingSelectors,
      );
      const estLightBytes = await dryRunBigQueryBytes(lightSql);
      if (estLightBytes <= options.maxBytes) {
        const res = await runBigQueryPaged<{
          selector: string;
          selectorTxCount: string | number;
          selectorCallCount: string | number;
        }>(
          lightSql,
          "light_selector_call_census",
          options.maxBytes,
          (fields, r) =>
            decodeRow(fields, r) as {
              selector: string;
              selectorTxCount: string | number;
              selectorCallCount: string | number;
            },
        );
        selectorTxCountsDoc = {};
        for (const row of res.rows) {
          const sel = String(row.selector).toLowerCase();
          selectorTxCountsDoc[sel] = {
            selectorTxCount: Number(row.selectorTxCount),
            selectorCallCount: Number(row.selectorCallCount),
            preDedupDiscoveredCallCount: upstreamObsBySelector.get(sel) ?? 0,
          };
        }
        selectorTxCensusBytesBilled = res.bytesBilled;
        selectorTxCensusJobIds.push(res.jobId);
        selectorTxCensusMode = "lightweight-call-census";
      } else {
        selectorTxCountsDoc = Object.fromEntries(
          tradingSelectors.map((s) => {
            const sel = s.toLowerCase();
            return [sel, { preDedupDiscoveredCallCount: upstreamObsBySelector.get(sel) ?? 0 }];
          }),
        );
        selectorTxCensusMode = "observations-only-budget-capped";
      }
    }
  }

  const selectorTxCountsPath = path.join(outDir, "selector-tx-counts.json");
  const selectorTxCountsText = JSON.stringify(selectorTxCountsDoc, null, 2) + "\n";
  await fsp.writeFile(selectorTxCountsPath, selectorTxCountsText, { flag: "wx", mode: 0o644 });
  const selectorTxCountsSha256 = sha256(selectorTxCountsText);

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
    selectorTxCensus: {
      mode: selectorTxCensusMode,
      bytesBilled: selectorTxCensusBytesBilled,
      jobIds: selectorTxCensusJobIds,
      sha256: selectorTxCountsSha256,
    },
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
