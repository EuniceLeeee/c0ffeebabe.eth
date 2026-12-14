import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { createReadStream, createWriteStream } from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import zlib from "node:zlib";
import {
  DEFAULT_PARQUET_STORE_URI,
  getGcsBearerToken,
  readParquetStoreManifest,
  resolveBigQuerySyncWindowFromDays,
  resolveTraceWindowFromParquetStore,
  runParquetClaimSources,
  runParquetCombinedEdgesAndCensus,
  runParquetFundingSources,
  syncParquetTraceStore,
  syncParquetTraceStoreThroughBlock,
  verifyParquetStoreCoverage,
  withColabA100AutoSession,
  type ColabSessionReceipt,
} from "./parquet-trace-engine.js";
import {
  loadAllSelectorCensus,
  mergeAllSelectorCensus,
  runAllSelectorParquetCensus,
  writeAllSelectorCensusAtomic,
  type AllSelectorCensusDocument,
} from "./all-selector-parquet-census.js";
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

import {
  buildClaimInstancesFromObservations,
  mergeClaimObservations,
  readRawClaimObservationsGz,
  writeClaimInstancesAndManifest,
  writeRawClaimObservationsGz,
  type ClaimManifestDocument,
  type RawClaimObservationRow,
} from "./sql-claim-tables.js";
import {
  selectorNativeFamilyId,
  type SelectorNativeExecutionDefinition,
} from "./venues/selector-native-definition.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const listenerDir = path.resolve(__dirname, "../..");
const repoRoot = path.resolve(listenerDir, "..");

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
  readonly claimSelectors: readonly string[];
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
       const claimSelectors = [];
       const envMap = {};
       for (const e of es) {
         const m = e.module.selectorFamilyModule;
         const d = m.definition;
         const isDirectTrading =
           m.activation.defaultEnabled &&
           ((Boolean(d.directState) && (d.domain === 'swap' || d.domain === 'protocol')) || d.domain === 'credit');
         const isClaim = d.domain === 'claim' && m.activation.defaultEnabled;
         if (isDirectTrading) tradingSelectors.push(d.selector);
         if (isClaim) claimSelectors.push(d.selector);
         const v = d.domain === 'funding' || d.domain === 'claim' ? m.activation.defaultEnabled : isDirectTrading;
         const k = m.activation.envKey;
         if (k in envMap && envMap[k] !== (v ? '1' : '0')) throw new Error('conflicting envKey ' + k);
         envMap[k] = v ? '1' : '0';
       }
       tradingSelectors.sort();
       claimSelectors.sort();
       console.log(JSON.stringify({ tradingSelectors, claimSelectors, envMap }));`,
    ],
    { cwd: listenerDir, encoding: "utf8" },
  );
  assert.equal(probe.status, 0, `failed to extract directState activation map: ${probe.stderr}`);
  return JSON.parse(probe.stdout.trim()) as {
    readonly tradingSelectors: readonly string[];
    readonly claimSelectors: readonly string[];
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

export interface SelectorTxCensusUncoveredTarget {
  readonly target: string;
  readonly count: number;
}

export interface SelectorTxCensusEntry {
  readonly censusSchemaVersion?: number;
  readonly selectorTxCount?: number;
  readonly coveredTxCount?: number;
  readonly rawFullyCoveredTxCount?: number;
  readonly fullyCoveredTxCount?: number;
  readonly classifiedExcludedTxCount?: number;
  readonly selectorCallCount?: number;
  readonly preDedupDiscoveredCallCount: number;
  readonly classifiedExcludedCallCount?: number;
  readonly classifiedExcludedByReason?: Readonly<Record<string, number>>;
  readonly uncoveredTargets?: readonly SelectorTxCensusUncoveredTarget[];
  readonly rawUncoveredTargets?: readonly SelectorTxCensusUncoveredTarget[];
  readonly crossFamilyCollisionBuckets?: Readonly<Record<string, number>>;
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
    const selectorWhereRe = /\nWHERE selector IN \([^\n]+\)\nGROUP BY /;
    assert(selectorWhereRe.test(out), "expected WHERE selector IN (...) clause in liveSelectorsOnly SQL");
    const replaced = out.replace(selectorWhereRe, clause);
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

  const hoistedBase = /LANGUAGE js AS r'''\n/.test(baseEdgeSql)
    ? hoistTraceFlowsUdf(baseEdgeSql)
    : baseEdgeSql;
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
): {
  readonly selector: string;
  readonly entry: SelectorTxCensusEntry &
    Required<
      Pick<
        SelectorTxCensusEntry,
        | "selectorTxCount"
        | "coveredTxCount"
        | "fullyCoveredTxCount"
        | "selectorCallCount"
        | "preDedupDiscoveredCallCount"
        | "uncoveredTargets"
      >
    >;
} {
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
            ...(rep.censusSchemaVersion !== undefined ? { censusSchemaVersion: rep.censusSchemaVersion } : {}),
            ...(rep.selectorTxCount !== undefined ? { selectorTxCount: rep.selectorTxCount } : {}),
            ...(rep.coveredTxCount !== undefined ? { coveredTxCount: rep.coveredTxCount } : {}),
            ...(rep.rawFullyCoveredTxCount !== undefined
              ? { rawFullyCoveredTxCount: rep.rawFullyCoveredTxCount }
              : {}),
            ...(rep.fullyCoveredTxCount !== undefined ? { fullyCoveredTxCount: rep.fullyCoveredTxCount } : {}),
            ...(rep.classifiedExcludedTxCount !== undefined
              ? { classifiedExcludedTxCount: rep.classifiedExcludedTxCount }
              : {}),
            ...(rep.selectorCallCount !== undefined ? { selectorCallCount: rep.selectorCallCount } : {}),
            preDedupDiscoveredCallCount: rep.preDedupDiscoveredCallCount,
            ...(rep.classifiedExcludedCallCount !== undefined
              ? { classifiedExcludedCallCount: rep.classifiedExcludedCallCount }
              : {}),
            ...(rep.classifiedExcludedByReason !== undefined
              ? { classifiedExcludedByReason: { ...rep.classifiedExcludedByReason } }
              : {}),
            uncoveredTargets: [...(rep.uncoveredTargets ?? [])].slice(0, limit),
            ...(rep.rawUncoveredTargets !== undefined
              ? { rawUncoveredTargets: [...rep.rawUncoveredTargets].slice(0, Math.min(25, limit)) }
              : {}),
            ...(rep.crossFamilyCollisionBuckets && Object.keys(rep.crossFamilyCollisionBuckets).length > 0
              ? { crossFamilyCollisionBuckets: { ...rep.crossFamilyCollisionBuckets } }
              : {}),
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

    const hasPhysical =
      p?.classifiedExcludedTxCount !== undefined ||
      d?.classifiedExcludedTxCount !== undefined ||
      p?.classifiedExcludedCallCount !== undefined ||
      d?.classifiedExcludedCallCount !== undefined ||
      p?.rawFullyCoveredTxCount !== undefined ||
      d?.rawFullyCoveredTxCount !== undefined ||
      p?.classifiedExcludedByReason !== undefined ||
      d?.classifiedExcludedByReason !== undefined ||
      p?.rawUncoveredTargets !== undefined ||
      d?.rawUncoveredTargets !== undefined;

    let mergedReasons: Record<string, number> | undefined;
    if (hasPhysical) {
      mergedReasons = {};
      for (const src of [p?.classifiedExcludedByReason, d?.classifiedExcludedByReason]) {
        if (!src) continue;
        for (const [reason, count] of Object.entries(src)) {
          mergedReasons[reason] = (mergedReasons[reason] ?? 0) + Number(count);
        }
      }
    }

    let mergedRawUncovered: SelectorTxCensusUncoveredTarget[] | undefined;
    if (p?.rawUncoveredTargets !== undefined || d?.rawUncoveredTargets !== undefined) {
      const rawMap = new Map<string, number>();
      for (const item of [...(p?.rawUncoveredTargets ?? []), ...(d?.rawUncoveredTargets ?? [])]) {
        const t = item.target.toLowerCase();
        if (item.count > 0) rawMap.set(t, (rawMap.get(t) ?? 0) + item.count);
      }
      mergedRawUncovered = [...rawMap.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, Math.min(25, limit))
        .map(([target, count]) => ({ target, count }));
    }

    let mergedCollisionBuckets: Record<string, number> | undefined;
    if (p?.crossFamilyCollisionBuckets !== undefined || d?.crossFamilyCollisionBuckets !== undefined) {
      mergedCollisionBuckets = {};
      for (const src of [p?.crossFamilyCollisionBuckets, d?.crossFamilyCollisionBuckets]) {
        if (!src) continue;
        for (const [bucketKey, count] of Object.entries(src)) {
          const n = Number(count);
          if (n > 0) mergedCollisionBuckets[bucketKey] = (mergedCollisionBuckets[bucketKey] ?? 0) + n;
        }
      }
    }

    const mergedSchemaVersion =
      (p !== undefined || d !== undefined) &&
      (p === undefined || p.censusSchemaVersion === 2) &&
      (d === undefined || d.censusSchemaVersion === 2)
        ? 2
        : undefined;

    out[rawSel] = {
      ...(mergedSchemaVersion !== undefined ? { censusSchemaVersion: mergedSchemaVersion } : {}),
      ...(hasTx ? { selectorTxCount: (p?.selectorTxCount ?? 0) + (d?.selectorTxCount ?? 0) } : {}),
      ...(hasCov ? { coveredTxCount: (p?.coveredTxCount ?? 0) + (d?.coveredTxCount ?? 0) } : {}),
      ...(hasPhysical && (p?.rawFullyCoveredTxCount !== undefined || d?.rawFullyCoveredTxCount !== undefined)
        ? {
            rawFullyCoveredTxCount:
              (p?.rawFullyCoveredTxCount ?? p?.fullyCoveredTxCount ?? p?.coveredTxCount ?? 0) +
              (d?.rawFullyCoveredTxCount ?? d?.fullyCoveredTxCount ?? d?.coveredTxCount ?? 0),
          }
        : {}),
      ...(hasFullCov
        ? {
            fullyCoveredTxCount:
              (p?.fullyCoveredTxCount ?? p?.coveredTxCount ?? 0) +
              (d?.fullyCoveredTxCount ?? d?.coveredTxCount ?? 0),
          }
        : {}),
      ...(hasPhysical
        ? {
            classifiedExcludedTxCount:
              (p?.classifiedExcludedTxCount ?? 0) + (d?.classifiedExcludedTxCount ?? 0),
          }
        : {}),
      ...(hasCall ? { selectorCallCount: (p?.selectorCallCount ?? 0) + (d?.selectorCallCount ?? 0) } : {}),
      preDedupDiscoveredCallCount: (p?.preDedupDiscoveredCallCount ?? 0) + (d?.preDedupDiscoveredCallCount ?? 0),
      ...(hasPhysical
        ? {
            classifiedExcludedCallCount:
              (p?.classifiedExcludedCallCount ?? 0) + (d?.classifiedExcludedCallCount ?? 0),
            classifiedExcludedByReason: mergedReasons,
            ...(mergedRawUncovered !== undefined ? { rawUncoveredTargets: mergedRawUncovered } : {}),
          }
        : {}),
      uncoveredTargets,
      ...(mergedCollisionBuckets && Object.keys(mergedCollisionBuckets).length > 0
        ? { crossFamilyCollisionBuckets: mergedCollisionBuckets }
        : {}),
    };
  }
  return out;
}

export async function runIncrementalExport(options: {
  readonly priorExportDir: string;
  readonly outDir: string;
  readonly targetWindow: TraceWindow;
  readonly maxBytes: bigint;
  readonly directStateOnly: boolean;
  readonly parquetStoreUri?: string;
}): Promise<Record<string, unknown>> {
  const parquetStoreUri = options.parquetStoreUri ?? DEFAULT_PARQUET_STORE_URI;
  const priorDir = path.resolve(options.priorExportDir);
  const outDir = path.resolve(options.outDir);
  assert(!fs.existsSync(outDir), `output directory already exists (exports are immutable): ${outDir}`);

  let tradingSelectors: readonly string[] = [];
  let claimSelectors: readonly string[] = [];
  if (options.directStateOnly) {
    const extracted = extractDirectStateActivation();
    tradingSelectors = extracted.tradingSelectors;
    claimSelectors = extracted.claimSelectors;
    Object.assign(process.env, extracted.envMap);
    console.error(
      `[0/6] Pinned ${tradingSelectors.length} directState swap/protocol/credit + ${claimSelectors.length} claim selector(s) in process env.`,
    );
  }

  const [
    { sha },
    { checkTraceWindow },
    { renderIndependentTraceEdges },
    { enabledClaimDefinitions, enabledConversionDefinitions, enabledDiscoveryDefinitions },
    { renderSqlFundingSources },
    { splitSqlFundingRows },
    { buildClaimDiscoveryUdfPlan },
    { exportIndependentLive },
  ] = await Promise.all([
    importScriptModule("selector-query-client.mjs"),
    importScriptModule("selector-trace-store.mjs"),
    importScriptModule("independent-trace-edges.mjs"),
    importScriptModule("selector-live-conversions.mjs"),
    importScriptModule("selector-funding-sql.mjs"),
    importScriptModule("selector-live-funding-export.mjs"),
    importScriptModule("selector-claim-sql.mjs"),
    importScriptModule("selector-independent-live-export.mjs"),
  ]);

  const activeClaimDefs = enabledClaimDefinitions() as readonly SelectorNativeExecutionDefinition[];
  const familyIdByClaimSelector = new Map<string, string>();
  for (const d of activeClaimDefs) {
    familyIdByClaimSelector.set(d.selector.toLowerCase(), selectorNativeFamilyId(d));
  }
  claimSelectors = [...familyIdByClaimSelector.keys()].sort();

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

  const partitionInfo: Record<string, unknown> = { status: "parquet-store", storeUri: parquetStoreUri };
  let resizeStatus = "unchanged";
  if (parquetStoreUri.startsWith("gs://")) {
    console.error(`[1-2/6] Syncing GCS Parquet trace store (${parquetStoreUri}) to ${targetWindow.fromBlock}..${targetWindow.toBlock}...`);
    const synced = await syncParquetTraceStore({
      storeUri: parquetStoreUri,
      targetWindow,
      maxBytes: options.maxBytes,
    });
    resizeStatus = synced.status;
  } else {
    console.error(`[1-2/6] Using local Parquet trace store (${parquetStoreUri})...`);
  }

  console.error(`[3/6] Verifying Parquet store coverage for ${targetWindow.fromBlock}..${targetWindow.toBlock} ($0 BigQuery scan)...`);
  const verified = await verifyParquetStoreCoverage({
    storeUri: parquetStoreUri,
    targetWindow,
    priorWindow,
  });
  const pinned = {
    snapshotAt: verified.snapshotAt,
    jobId: verified.jobId,
    coverage: verified.coverage,
  };
  const snapshotAt: string = pinned.snapshotAt;

  // Detect any selector definition / discovery rule changes since priorExportDir
  const currentFingerprints = computeSelectorIncrementalFingerprints(enabledDiscoveryDefinitions(), repoRoot);
  const currentClaimFingerprints = computeSelectorIncrementalFingerprints(activeClaimDefs, repoRoot);
  const priorHookStates = new Map<string, HookDataState>();
  const replacedSelectors = new Set<string>();
  const replacedClaimSelectors = new Set<string>();
  const priorClaimObsPath = path.join(priorDir, "upstream/claim-observations.ndjson.gz");
  const priorClaimManifestPath = path.join(priorDir, "runtime-input/claim-manifest.json");
  const hasPriorClaimArtifacts = fs.existsSync(priorClaimObsPath) && fs.existsSync(priorClaimManifestPath);
  let priorClaimCensus: Record<string, SelectorTxCensusEntry> = {};
  if (fs.existsSync(priorClaimManifestPath)) {
    try {
      const priorCm = JSON.parse(await fsp.readFile(priorClaimManifestPath, "utf8")) as ClaimManifestDocument;
      if (priorCm.claimCensus) {
        for (const [k, v] of Object.entries(priorCm.claimCensus)) {
          priorClaimCensus[k.toLowerCase()] = v;
        }
      }
    } catch {
      // Ignore malformed legacy claim manifest; full backfill below will replace it.
    }
  }

  if (fs.existsSync(priorLedgerPath)) {
    const ledger = JSON.parse(await fsp.readFile(priorLedgerPath, "utf8")) as {
      readonly format: string;
      readonly selectorFingerprints: readonly SelectorIncrementalFingerprint[];
      readonly claimSelectorFingerprints?: readonly SelectorIncrementalFingerprint[];
      readonly hookStates: readonly IncrementalLedgerEntry[];
    };
    assert.equal(ledger.format, "sql-incremental-ledger/v1");
    const priorFpMap = new Map(ledger.selectorFingerprints.map((fp) => [fp.selector.toLowerCase(), fp]));
    for (const [sel, curFp] of currentFingerprints.entries()) {
      const prevFp = priorFpMap.get(sel);
      const discoveryOrParamChanged =
        !prevFp ||
        prevFp.discoverySha256 !== curFp.discoverySha256 ||
        (prevFp.paramPlanSha256 !== undefined
          ? prevFp.paramPlanSha256 !== curFp.paramPlanSha256
          : prevFp.definitionSha256 !== curFp.definitionSha256);
      if (discoveryOrParamChanged) {
        replacedSelectors.add(sel);
      }
    }
    for (const priorSel of priorFpMap.keys()) {
      if (!currentFingerprints.has(priorSel)) {
        replacedSelectors.add(priorSel);
      }
    }
    const priorClaimFpMap = new Map(
      (ledger.claimSelectorFingerprints ?? []).map((fp) => [fp.selector.toLowerCase(), fp]),
    );
    for (const [sel, curFp] of currentClaimFingerprints.entries()) {
      const prevFp = priorClaimFpMap.get(sel);
      if (
        !hasPriorClaimArtifacts ||
        !prevFp ||
        prevFp.discoverySha256 !== curFp.discoverySha256 ||
        prevFp.definitionSha256 !== curFp.definitionSha256 ||
        !priorClaimCensus[sel]
      ) {
        replacedClaimSelectors.add(sel);
      }
    }
    for (const priorSel of priorClaimFpMap.keys()) {
      if (!currentClaimFingerprints.has(priorSel)) {
        replacedClaimSelectors.add(priorSel);
      }
    }
    for (const h of ledger.hookStates) {
      priorHookStates.set(h.key, h.hookDataState);
    }
  } else {
    for (const sel of claimSelectors) replacedClaimSelectors.add(sel);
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
  const activeReplacedClaimSelectors = [...replacedClaimSelectors].filter((s) => currentClaimFingerprints.has(s)).sort();
  const unchangedClaimSelectors = claimSelectors.filter((s) => !replacedClaimSelectors.has(s));
  let deltaClaimObservations: readonly RawClaimObservationRow[] = [];
  let deltaClaimCensus: Record<string, SelectorTxCensusEntry> | undefined;
  let replacementClaimObservations: readonly RawClaimObservationRow[] = [];
  let replacementClaimCensus: Record<string, SelectorTxCensusEntry> | undefined;

  const activeReplacedSelectors = [...replacedSelectors].filter((s) => currentFingerprints.has(s));
  const unchangedSelectors = tradingSelectors
    .map((s) => s.toLowerCase())
    .filter((s) => !replacedSelectors.has(s));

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
  const isV2CensusEntry = (entry: SelectorTxCensusEntry | undefined): boolean =>
    entry !== undefined &&
    entry.censusSchemaVersion === 2 &&
    typeof entry.selectorTxCount === "number" &&
    typeof entry.coveredTxCount === "number" &&
    typeof entry.selectorCallCount === "number";

  const missingUnchangedCensusSelectors = unchangedSelectors.filter((s) => !isV2CensusEntry(priorTxCounts?.[s]));
  const hasCompletePriorCensus = missingUnchangedCensusSelectors.length === 0;

  let deltaRows: UpstreamEdgeRow[] = [];
  let combinedDeltaCensus: Record<string, SelectorTxCensusEntry> | undefined;
  let unchangedBackfillCensus: Record<string, SelectorTxCensusEntry> | undefined;
  let deltaEdgeJobId: string | null = null;
  const deltaEdgeBytesBilled = "0";
  let deltaEdgeElapsedMs = 0;
  let savedBaseDeltaSql: string | null = null;

  let replacementRows: UpstreamEdgeRow[] = [];
  let combinedReplacementCensus: Record<string, SelectorTxCensusEntry> | undefined;
  let replacementJobId: string | null = null;
  const replacementBytesBilled = "0";
  const colabSessions: ColabSessionReceipt[] = [];
  const priorAllSelectorCensus = loadAllSelectorCensus(path.join(priorDir, "all-selector-census.json"));
  let nextAllSelectorCensus: AllSelectorCensusDocument | null = null;

  const upstreamDir = path.join(outDir, "upstream");
  const projectedDir = path.join(outDir, "projected");
  const runtimeInputDir = path.join(outDir, "runtime-input");
  await fsp.mkdir(upstreamDir, { recursive: true, mode: 0o755 });
  await fsp.writeFile(path.join(outDir, "window.json"), JSON.stringify(targetWindow, null, 2) + "\n", { mode: 0o644 });

  async function runParquetCombinedEdgesAndCensusQuery(
    baseEdgeSql: string,
    selectors: readonly string[],
    winFrom: number,
    winTo: number,
    labelPrefix: string,
    censusOnly = false,
    edgeSelectors?: readonly string[],
  ): Promise<{
    rows: UpstreamEdgeRow[];
    census: Record<string, SelectorTxCensusEntry>;
    jobIds: string[];
    elapsedMs: number;
  }> {
    const augmentedSql = augmentSqlWithHookDataState(baseEdgeSql, selectors);
    const pqRes = await runParquetCombinedEdgesAndCensus({
      storeUri: parquetStoreUri,
      augmentedEdgeSql: augmentedSql,
      selectors,
      ...(edgeSelectors !== undefined ? { edgeSelectors } : {}),
      winFrom,
      winTo,
      censusOnly,
      includePhysicalExclusion: true,
      uncoveredLimit: 200,
      mergeCensus: (prior, delta, limit) =>
        mergeSelectorTxCounts({
          selectors,
          prior,
          delta,
          maxUncoveredTargets: limit,
        }),
    });
    if (pqRes.colabSession) colabSessions.push(pqRes.colabSession);
    const jobId = `parquet_inc_${labelPrefix}_${winFrom}_${winTo}_${sha(augmentedSql).slice(0, 12)}`;
    return {
      rows: pqRes.edges,
      census: pqRes.census,
      jobIds: [jobId],
      elapsedMs: pqRes.elapsedMs,
    };
  }

  // Scope one auto-started Colab A100 runtime across all remote DQL queries in this export,
  // then immediately shut it down & verify release before local merging/projection runs.
  const colabScope = await withColabA100AutoSession<TraceWindow | null>(async () => {
    let scopedDeltaWindow: TraceWindow | null = null;
    if (priorWindow.toBlock < targetWindow.toBlock) {
      scopedDeltaWindow = await resolveTraceWindowFromParquetStore({
        storeUri: parquetStoreUri,
        fromBlock: priorWindow.toBlock + 1,
        toBlock: targetWindow.toBlock,
        manifest: verified.manifest,
      });
      assert.equal(scopedDeltaWindow.headHash, targetWindow.headHash, "delta headHash must equal target headHash");
      assert.equal(
        BigInt(priorWindow.transactions) + BigInt(scopedDeltaWindow.transactions),
        BigInt(targetWindow.transactions),
        "prior.transactions + delta.transactions must equal target.transactions",
      );
    }

    if (scopedDeltaWindow) {
      console.error(
        `[4/6] Querying delta-only edges+census (single scan + physical exclusion) & funding via ${parquetStoreUri.startsWith("gs://") ? "Colab A100" : "local fixture"} for blocks ${scopedDeltaWindow.fromBlock}..${scopedDeltaWindow.toBlock} (${scopedDeltaWindow.transactions} txs)...`,
      );
      const baseDeltaSql = await renderIndependentTraceEdges(scopedDeltaWindow, {
        liveSelectorsOnly: true,
        fixedSource: { snapshotAt },
      });
      savedBaseDeltaSql = baseDeltaSql;
      const deltaCombinedSql = renderCombinedEdgesAndCensusSql(baseDeltaSql, tradingSelectors, 200);
      await fsp.writeFile(path.join(upstreamDir, "delta-query.sql"), deltaCombinedSql, { flag: "wx", mode: 0o644 });

      const deltaFundingSql = await renderSqlFundingSources(parquetStoreUri, listenerDir, {
        traceRead: `SELECT tx_hash, block_hash, block_number, transaction_index, receipt_status, from_address, to_address, input, value, trace_rows_present, traces, logs FROM eth_mainnet_raw WHERE block_number BETWEEN ${scopedDeltaWindow.fromBlock} AND ${scopedDeltaWindow.toBlock}`,
      });
      await fsp.writeFile(path.join(upstreamDir, "delta-funding-query.sql"), deltaFundingSql, { flag: "wx", mode: 0o644 });

      let edgeRes: {
        rows: UpstreamEdgeRow[];
        census: Record<string, SelectorTxCensusEntry>;
        jobIds: string[];
        elapsedMs: number;
      } | null = null;
      if (unchangedSelectors.length > 0) {
        edgeRes = await runParquetCombinedEdgesAndCensusQuery(
          baseDeltaSql,
          unchangedSelectors,
          scopedDeltaWindow.fromBlock,
          scopedDeltaWindow.toBlock,
          "delta_edges",
          false,
        );
      } else {
        console.error(
          `[4/6] All ${tradingSelectors.length} active trading selector(s) are scheduled for full-window refresh in [4b/6]; skipping redundant delta edge scan...`,
        );
      }
      const fundRaw = await runParquetFundingSources({
        storeUri: parquetStoreUri,
        fundingSql: deltaFundingSql,
        winFrom: scopedDeltaWindow.fromBlock,
        winTo: scopedDeltaWindow.toBlock,
      });
      if (fundRaw.colabSession) colabSessions.push(fundRaw.colabSession);
      const fundRes = {
        rows: fundRaw.rows,
        jobId: `parquet_inc_delta_funding_${scopedDeltaWindow.fromBlock}_${scopedDeltaWindow.toBlock}_${sha(deltaFundingSql).slice(0, 12)}`,
        bytesBilled: "0",
        elapsedMs: fundRaw.elapsedMs,
        sqlSha256: sha(deltaFundingSql),
      };

      if (edgeRes) {
        deltaRows = edgeRes.rows;
        combinedDeltaCensus = edgeRes.census;
        deltaEdgeJobId = edgeRes.jobIds.join(",");
        deltaEdgeElapsedMs = edgeRes.elapsedMs;
      }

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
          deltaWindow: scopedDeltaWindow,
          trace: {
            storeUri: parquetStoreUri,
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
            storeUri: parquetStoreUri,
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

    if (activeReplacedSelectors.length > 0) {
      const scanMissingForCensusBackfill = missingUnchangedCensusSelectors.length > 0;
      const scanSelectors = scanMissingForCensusBackfill
        ? [...new Set([...activeReplacedSelectors, ...missingUnchangedCensusSelectors])]
        : activeReplacedSelectors;
      console.error(
        scanMissingForCensusBackfill
          ? `[4b/6] Refreshing ${activeReplacedSelectors.length} modified selector(s) + backfilling V2 census for ${missingUnchangedCensusSelectors.length} missing selector(s) in a single full-window scan...`
          : `[4b/6] Refreshing ${activeReplacedSelectors.length} modified selector(s) across full window (single-scan edges+census): ${activeReplacedSelectors.join(", ")}...`,
      );
      const fullBaseSql = await renderIndependentTraceEdges(targetWindow, {
        liveSelectorsOnly: true,
        fixedSource: { snapshotAt },
      });
      const refreshRes = await runParquetCombinedEdgesAndCensusQuery(
        fullBaseSql,
        scanSelectors,
        targetWindow.fromBlock,
        targetWindow.toBlock,
        scanMissingForCensusBackfill ? "refresh_selectors_and_missing_census" : "refresh_selectors",
        false,
        scanMissingForCensusBackfill ? activeReplacedSelectors : undefined,
      );
      const replacedLowerSet = new Set(activeReplacedSelectors.map((s) => s.toLowerCase()));
      replacementRows = scanMissingForCensusBackfill
        ? refreshRes.rows.filter((r) => replacedLowerSet.has(r.selector.toLowerCase()))
        : refreshRes.rows;
      combinedReplacementCensus = refreshRes.census;
      if (scanMissingForCensusBackfill) {
        unchangedBackfillCensus = { ...(priorTxCounts ?? {}), ...refreshRes.census };
      }
      replacementJobId = refreshRes.jobIds.join(",");
    }

    if (!hasCompletePriorCensus && !unchangedBackfillCensus && missingUnchangedCensusSelectors.length > 0) {
      console.error(
        `[4c/6] Backfilling full-window census + physical exclusion for ${missingUnchangedCensusSelectors.length} missing unchanged selector(s): ${missingUnchangedCensusSelectors.join(", ")}...`,
      );
      const fullBaseSql = await renderIndependentTraceEdges(targetWindow, {
        liveSelectorsOnly: true,
        fixedSource: { snapshotAt },
      });
      const backfillRes = await runParquetCombinedEdgesAndCensusQuery(
        fullBaseSql,
        missingUnchangedCensusSelectors,
        targetWindow.fromBlock,
        targetWindow.toBlock,
        "missing_unchanged_selector_census",
        true,
      );
      unchangedBackfillCensus = { ...(priorTxCounts ?? {}), ...backfillRes.census };
    }

    if (
      priorAllSelectorCensus &&
      priorAllSelectorCensus.fromBlock === targetWindow.fromBlock &&
      priorAllSelectorCensus.toBlock === priorWindow.toBlock
    ) {
      if (scopedDeltaWindow) {
        console.error(
          `[4d/6] Scanning delta all-selector census (${scopedDeltaWindow.fromBlock}..${scopedDeltaWindow.toBlock})...`,
        );
        const deltaAll = await runAllSelectorParquetCensus({
          storeUri: parquetStoreUri,
          winFrom: scopedDeltaWindow.fromBlock,
          winTo: scopedDeltaWindow.toBlock,
        });
        if (deltaAll.colabSession) colabSessions.push(deltaAll.colabSession);
        nextAllSelectorCensus = mergeAllSelectorCensus({
          fromBlock: targetWindow.fromBlock,
          toBlock: targetWindow.toBlock,
          prior: priorAllSelectorCensus,
          delta: deltaAll.document,
        });
      } else {
        nextAllSelectorCensus = priorAllSelectorCensus;
      }
    } else if (process.env.MEV_ENABLE_ALL_SELECTOR_CENSUS === "1") {
      console.error(
        `[4d/6] Building full-window all-selector census (${targetWindow.fromBlock}..${targetWindow.toBlock})...`,
      );
      const fullAll = await runAllSelectorParquetCensus({
        storeUri: parquetStoreUri,
        winFrom: targetWindow.fromBlock,
        winTo: targetWindow.toBlock,
      });
      if (fullAll.colabSession) colabSessions.push(fullAll.colabSession);
      nextAllSelectorCensus = fullAll.document;
    }

    // Independent Claim Parquet discovery pass (never touches Swap upstream/edges.json).
    if (claimSelectors.length > 0) {
      if (scopedDeltaWindow && unchangedClaimSelectors.length > 0) {
        console.error(
          `[4e/6] Scanning delta Claim observations (${scopedDeltaWindow.fromBlock}..${scopedDeltaWindow.toBlock}) for ${unchangedClaimSelectors.length} selector(s)...`,
        );
        const claimUdf = await buildClaimDiscoveryUdfPlan({ selectors: unchangedClaimSelectors });
        const deltaClaims = await runParquetClaimSources({
          storeUri: parquetStoreUri,
          selectors: unchangedClaimSelectors,
          udfBody: claimUdf.udfBody,
          allowedDiscoveryTopics: claimUdf.allowedDiscoveryTopics,
          winFrom: scopedDeltaWindow.fromBlock,
          winTo: scopedDeltaWindow.toBlock,
          mergeCensus: (prior, delta, limit) =>
            mergeSelectorTxCounts({
              selectors: unchangedClaimSelectors,
              prior,
              delta,
              maxUncoveredTargets: limit,
            }),
        });
        if (deltaClaims.colabSession) colabSessions.push(deltaClaims.colabSession);
        deltaClaimObservations = deltaClaims.observations;
        deltaClaimCensus = deltaClaims.census;
      }
      if (activeReplacedClaimSelectors.length > 0) {
        console.error(
          `[4e/6] Full-window Claim discovery/backfill (${targetWindow.fromBlock}..${targetWindow.toBlock}) for ${activeReplacedClaimSelectors.length} selector(s): ${activeReplacedClaimSelectors.join(", ")}...`,
        );
        const claimUdf = await buildClaimDiscoveryUdfPlan({ selectors: activeReplacedClaimSelectors });
        const fullClaims = await runParquetClaimSources({
          storeUri: parquetStoreUri,
          selectors: activeReplacedClaimSelectors,
          udfBody: claimUdf.udfBody,
          allowedDiscoveryTopics: claimUdf.allowedDiscoveryTopics,
          winFrom: targetWindow.fromBlock,
          winTo: targetWindow.toBlock,
          mergeCensus: (prior, delta, limit) =>
            mergeSelectorTxCounts({
              selectors: activeReplacedClaimSelectors,
              prior,
              delta,
              maxUncoveredTargets: limit,
            }),
        });
        if (fullClaims.colabSession) colabSessions.push(fullClaims.colabSession);
        replacementClaimObservations = fullClaims.observations;
        replacementClaimCensus = fullClaims.census;
      }
    }

    return scopedDeltaWindow;
  });
  const deltaWindow = colabScope.result;
  const colabReceipt = colabScope.colabSession ?? colabSessions.at(-1);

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
    currentDefinitionDigests: new Map([...currentFingerprints.entries()].map(([sel, fp]) => [sel, fp.definitionSha256])),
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
      ...(colabReceipt ? { colabSession: colabReceipt } : {}),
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
    claimSelectorFingerprints: [...currentClaimFingerprints.values()],
    hookStates: [...merged.hookStates.entries()].map(([key, hookDataState]) => ({ key, hookDataState })),
  };
  await fsp.writeFile(path.join(upstreamDir, "incremental-ledger.json"), JSON.stringify(ledgerDoc) + "\n", {
    flag: "wx",
    mode: 0o644,
  });

  // Merge Claim observations idempotently by (chainId, blockHash, txHash, traceAddress, tokenOut)
  // and write independent claim-instances.ndjson.gz + claim-manifest.json.
  const priorClaimObservations = hasPriorClaimArtifacts ? await readRawClaimObservationsGz(priorClaimObsPath) : [];
  const mergedClaimObservations = mergeClaimObservations({
    priorObservations: priorClaimObservations,
    deltaObservations: deltaClaimObservations,
    replacementObservations: replacementClaimObservations,
    fromBlock: targetWindow.fromBlock,
    toBlock: targetWindow.toBlock,
    cutoffHash: targetWindow.headHash,
    replacedSelectors: replacedClaimSelectors,
    activeSelectors: new Set(claimSelectors),
  });
  await writeRawClaimObservationsGz(path.join(upstreamDir, "claim-observations.ndjson.gz"), mergedClaimObservations);
  const mergedClaimCensus =
    claimSelectors.length > 0
      ? mergeSelectorTxCounts({
          selectors: claimSelectors,
          prior: priorClaimCensus,
          delta: deltaClaimCensus,
          replacedSelectors: replacedClaimSelectors,
          replacement: replacementClaimCensus,
        })
      : {};
  const mergedClaimInstances = buildClaimInstancesFromObservations({
    observations: mergedClaimObservations,
    familyIdBySelector: familyIdByClaimSelector,
  });
  const writtenClaims = await writeClaimInstancesAndManifest({
    outDir: upstreamDir,
    instances: mergedClaimInstances,
    fromBlock: targetWindow.fromBlock,
    toBlock: targetWindow.toBlock,
    cutoffHash: targetWindow.headHash,
    selectors: claimSelectors,
    claimCensus: mergedClaimCensus,
  });

  console.error(`[5b/6] Building pre-dedup selector call/tx parity census -> ${outDir}/selector-tx-counts.json...`);
  let selectorTxCountsDoc: Record<string, SelectorTxCensusEntry>;
  let selectorTxCensusMode = "observations-only";
  const selectorTxCensusBytesBilled = "0";
  const selectorTxCensusJobIds: string[] = [];

  if (tradingSelectors.length === 0) {
    selectorTxCountsDoc = {};
    selectorTxCensusMode = "empty";
  } else if (hasCompletePriorCensus) {
    let deltaCensus: Record<string, SelectorTxCensusEntry> | undefined = combinedDeltaCensus;
    let replacementCensus: Record<string, SelectorTxCensusEntry> | undefined = combinedReplacementCensus;

    if (deltaWindow && !deltaCensus && savedBaseDeltaSql && unchangedSelectors.length > 0) {
      const res = await runParquetCombinedEdgesAndCensusQuery(
        savedBaseDeltaSql,
        unchangedSelectors,
        deltaWindow.fromBlock,
        deltaWindow.toBlock,
        "delta_selector_census",
        true,
      );
      deltaCensus = res.census;
      selectorTxCensusJobIds.push(...res.jobIds);
    }

    if (!replacementCensus && activeReplacedSelectors.length > 0) {
      const res = await runParquetCombinedEdgesAndCensusQuery(
        fullWindowSql,
        activeReplacedSelectors,
        targetWindow.fromBlock,
        targetWindow.toBlock,
        "refresh_selector_census",
        true,
      );
      replacementCensus = res.census;
      selectorTxCensusJobIds.push(...res.jobIds);
    }

    selectorTxCountsDoc = mergeSelectorTxCounts({
      selectors: tradingSelectors,
      prior: priorTxCounts,
      delta: deltaCensus,
      replacedSelectors,
      replacement: replacementCensus,
    });
    selectorTxCensusMode = deltaWindow
      ? "single-scan-delta-merged"
      : activeReplacedSelectors.length > 0
        ? "single-scan-refresh-merged"
        : "reused-prior";
  } else if (unchangedBackfillCensus) {
    selectorTxCountsDoc = mergeSelectorTxCounts({
      selectors: tradingSelectors,
      prior: unchangedBackfillCensus,
      delta: combinedDeltaCensus,
      replacedSelectors,
      replacement: combinedReplacementCensus,
    });
    selectorTxCensusMode = "partial-backfill-merged";
  } else {
    const res = await runParquetCombinedEdgesAndCensusQuery(
      fullWindowSql,
      tradingSelectors,
      targetWindow.fromBlock,
      targetWindow.toBlock,
      "full_selector_census",
      true,
    );
    selectorTxCountsDoc = res.census;
    selectorTxCensusJobIds.push(...res.jobIds);
    selectorTxCensusMode = "full-window-backfill";
  }

  const selectorTxCountsWithClaims = { ...selectorTxCountsDoc, ...mergedClaimCensus };
  const selectorTxCountsPath = path.join(outDir, "selector-tx-counts.json");
  const selectorTxCountsText = JSON.stringify(selectorTxCountsWithClaims, null, 2) + "\n";
  await fsp.writeFile(selectorTxCountsPath, selectorTxCountsText, { flag: "wx", mode: 0o644 });
  const selectorTxCountsSha256 = sha256(selectorTxCountsText);
  if (nextAllSelectorCensus) {
    writeAllSelectorCensusAtomic(path.join(outDir, "all-selector-census.json"), nextAllSelectorCensus);
  }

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
    claims: writtenClaims.manifestPath,
    claimsSha256: writtenClaims.manifestSha256,
    out: projectedDir,
  });

  await fsp.mkdir(runtimeInputDir, { recursive: true, mode: 0o755 });
  const sealedFiles = [
    "candidate-instances.ndjson.gz",
    "fixed-edge-manifest.json",
    "funding.json",
    "claim-instances.ndjson.gz",
    "claim-manifest.json",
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

  const rawBuf = zlib.gunzipSync(await fsp.readFile(path.join(runtimeInputDir, "candidate-instances.ndjson.gz")));
  const bySelector: Record<string, number> = {};
  let v4Total = 0;
  let v4WithHookField = 0;
  let v4NonEmptyHook = 0;
  for (let start = 0; start < rawBuf.length; ) {
    const nl = rawBuf.indexOf(10, start);
    const end = nl < 0 ? rawBuf.length : nl;
    const line = rawBuf.toString("utf8", start, end).trim();
    start = end + 1;
    if (!line) continue;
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
    partitionStatus: partitionInfo.status,
    colabSessions,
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

function yesterdayShanghaiDate(): string {
  const shanghaiMs = Date.now() + 8 * 3600_000 - 86_400_000;
  return new Date(shanghaiMs).toISOString().slice(0, 10);
}

function toShanghaiDateStr(utcIso: string): string {
  const ms = Date.parse(utcIso) + 8 * 3600_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function ensureDefaultGcloudConfig(): void {
  if (process.env.SELECTOR_GCLOUD_CONFIG) return;
  const namedCfg = path.join(os.homedir(), ".config/gcloud/configurations/config_mev-rpc-latency");
  if (!fs.existsSync(namedCfg)) {
    process.env.SELECTOR_GCLOUD_CONFIG = "default";
  }
}

export async function runSqlIncrementalCliSubcommand(
  subcommand: "sync-parquet-source" | "incremental-export",
  rest: readonly string[],
): Promise<void> {
  ensureDefaultGcloudConfig();
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(
      [
        "Usage:",
        "  parquet-dql-cli.ts sync-parquet-source [--to-block N | --window FILE | --from-day YYYY-MM-DD --through-day YYYY-MM-DD | --through-yesterday] [--parquet-store URI] [--max-bytes N]",
        "  parquet-dql-cli.ts incremental-export --prior-export-dir DIR --out-dir DIR [--window FILE | --from-block N --to-block M | --from-day YYYY-MM-DD --through-day YYYY-MM-DD | --through-yesterday] [--parquet-store URI] [--max-bytes N] [--all-enabled-selectors]",
      ].join("\n"),
    );
    return;
  }

  const { values } = parseArgs({
    args: [...rest],
    options: {
      "prior-export-dir": { type: "string" },
      "out-dir": { type: "string" },
      window: { type: "string" },
      "from-block": { type: "string" },
      "to-block": { type: "string" },
      "from-day": { type: "string" },
      "through-day": { type: "string" },
      "through-yesterday": { type: "boolean", default: false },
      source: { type: "string" },
      "parquet-store": { type: "string" },
      "max-bytes": { type: "string", default: "1500000000000" },
      "all-enabled-selectors": { type: "boolean", default: false },
    },
  });

  if (values.source !== undefined) {
    throw new Error(
      `'--source ${values.source}' has been removed; central pipeline reads exclusively from GCS Parquet (${DEFAULT_PARQUET_STORE_URI}) and executes on Colab A100.`,
    );
  }

  const maxBytesStr = values["max-bytes"] ?? "1500000000000";
  assert(/^[1-9]\d{0,18}$/.test(maxBytesStr), "invalid --max-bytes");
  const maxBytes = BigInt(maxBytesStr);
  const parquetStoreUri = values["parquet-store"] ?? DEFAULT_PARQUET_STORE_URI;

  const resolveSyncTargetWindow = async (): Promise<TraceWindow> => {
    if (values.window) {
      const { checkTraceWindow } = await importScriptModule("selector-trace-store.mjs");
      return checkTraceWindow(JSON.parse(await fsp.readFile(values.window, "utf8"))) as TraceWindow;
    }
    if (values["through-yesterday"]) {
      const m = await readParquetStoreManifest(parquetStoreUri);
      const fromDay = toShanghaiDateStr(m.window.firstTime);
      const throughDay = yesterdayShanghaiDate();
      return resolveBigQuerySyncWindowFromDays({
        storeUri: parquetStoreUri,
        fromDay,
        throughDay,
        capBytes: maxBytes,
      });
    }
    assert(
      values["from-day"] && values["through-day"],
      "specify --window FILE, --through-yesterday, or --from-day YYYY-MM-DD --through-day YYYY-MM-DD",
    );
    return resolveBigQuerySyncWindowFromDays({
      storeUri: parquetStoreUri,
      fromDay: values["from-day"],
      throughDay: values["through-day"],
      capBytes: maxBytes,
    });
  };

  const resolveExportTargetWindow = async (): Promise<TraceWindow> => {
    if (values.window) {
      const { checkTraceWindow } = await importScriptModule("selector-trace-store.mjs");
      return checkTraceWindow(JSON.parse(await fsp.readFile(values.window, "utf8"))) as TraceWindow;
    }
    if (values["from-block"] || values["to-block"]) {
      assert(values["from-block"] && values["to-block"], "specify both --from-block and --to-block");
      return resolveTraceWindowFromParquetStore({
        storeUri: parquetStoreUri,
        fromBlock: Number(values["from-block"]),
        toBlock: Number(values["to-block"]),
      });
    }
    const m = await readParquetStoreManifest(parquetStoreUri);
    if (values["through-yesterday"]) {
      const fromDay = toShanghaiDateStr(m.window.firstTime);
      const throughDay = yesterdayShanghaiDate();
      return resolveTraceWindowFromParquetStore({
        storeUri: parquetStoreUri,
        fromDay,
        throughDay,
        manifest: m,
      });
    }
    assert(
      values["from-day"] && values["through-day"],
      "specify --window FILE, --from-block/--to-block, --through-yesterday, or --from-day/--through-day",
    );
    return resolveTraceWindowFromParquetStore({
      storeUri: parquetStoreUri,
      fromDay: values["from-day"],
      throughDay: values["through-day"],
      manifest: m,
    });
  };

  if (subcommand === "sync-parquet-source") {
    if (values["to-block"] !== undefined) {
      assert(
        !values.window &&
          !values["from-block"] &&
          !values["from-day"] &&
          !values["through-day"] &&
          !values["through-yesterday"],
        "--to-block in sync-parquet-source cannot be combined with other window flags",
      );
      assert(/^\d+$/.test(values["to-block"]), `invalid --to-block: ${values["to-block"]}`);
      const targetToBlock = Number(values["to-block"]);
      const result = await syncParquetTraceStoreThroughBlock({
        storeUri: parquetStoreUri,
        targetToBlock,
        maxBytes,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const targetWindow = await resolveSyncTargetWindow();
    const result = await syncParquetTraceStore({
      storeUri: parquetStoreUri,
      targetWindow,
      maxBytes,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (subcommand === "incremental-export") {
    assert(values["prior-export-dir"], "missing --prior-export-dir");
    assert(values["out-dir"], "missing --out-dir");
    const targetWindow = await resolveExportTargetWindow();

    const result = await runIncrementalExport({
      priorExportDir: values["prior-export-dir"],
      outDir: values["out-dir"],
      targetWindow,
      maxBytes,
      directStateOnly: !values["all-enabled-selectors"],
      parquetStoreUri,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  throw new Error(`Unknown subcommand: ${subcommand}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  import("./parquet-dql-cli.js")
    .then(({ main }) => main(process.argv.slice(2)))
    .catch((err) => {
      console.error(err instanceof Error ? err.stack ?? err.message : String(err));
      process.exitCode = 1;
    });
}
