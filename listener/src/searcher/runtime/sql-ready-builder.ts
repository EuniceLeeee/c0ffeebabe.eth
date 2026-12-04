import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runColabA100DqlJob } from "../colab-a100-runner.js";
import {
  DEFAULT_PARQUET_STORE_URI,
  getGcsBearerToken,
  parseGcsUri,
  readParquetStoreManifest,
  resolveTraceWindowFromParquetStore,
  runParquetCombinedEdgesAndCensus,
  runParquetFundingSources,
  verifyParquetStoreCoverage,
  withColabA100AutoSession,
  type ParquetSegmentMeta,
  type ParquetShardEntry,
  type ParquetStoreManifest,
  type TraceWindow,
} from "../parquet-trace-engine.js";
import {
  augmentSqlWithHookDataState,
  mergeSelectorTxCounts,
} from "../sql-incremental-window-cli.js";
import { sealSqlLiveInput } from "../sql-live-input-cli.js";
import { assertReadyInputContainedInRoot } from "../sql-live-intake.js";
import { loadLiveSqlTables } from "../sql-live-tables.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const listenerRoot = resolve(__dirname, "../../..");
const repoRoot = resolve(listenerRoot, "..");

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const joinUri = (base: string, rel: string): string =>
  `${base.replace(/\/+$/, "")}/${rel.replace(/^\/+/, "")}`;

async function importRepoScript(scriptName: string): Promise<Record<string, any>> {
  const fullPath = join(repoRoot, "scripts", scriptName);
  return import(pathToFileURL(fullPath).href) as Promise<Record<string, any>>;
}

function isFullPinnedWindow(window: PinnedOrBlockRangeWindow): window is TraceWindow {
  const candidate = window as Partial<TraceWindow>;
  return (
    candidate.chainId === 1 &&
    typeof candidate.firstTime === "string" &&
    typeof candidate.lastTime === "string" &&
    typeof candidate.transactions === "string" &&
    typeof candidate.headHash === "string"
  );
}

export type PinnedOrBlockRangeWindow =
  | TraceWindow
  | {
      readonly fromBlock: number;
      readonly toBlock: number;
    };

export interface ReadyPackageRef {
  readonly readyDir: string;
  readonly inputPath: string;
  readonly inputSha256: string;
  readonly manifestPath: string;
  readonly edgeFilePath: string;
  readonly fundingPath: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly cutoffHash: string;
  readonly edgeRows: number;
  readonly fundingOffers: number;
}

export interface VerifyReadyPackageOptions {
  readonly readyRoot?: string;
  readonly strictMaxToBlock?: number;
}

export interface ImportReadyPackageInput {
  readonly sourceReadyDir: string;
  readonly targetReadyRoot: string;
  readonly subDirName?: string;
  readonly strictMaxToBlock?: number;
}

export interface BuildSqlReadyInput {
  readonly window: PinnedOrBlockRangeWindow;
  readonly outReadyRoot: string;
  readonly subDirName?: string;
  readonly strictMaxToBlock?: number;
  readonly parquetStoreUri?: string;
  readonly snapshotAt?: string;
  readonly maxBytes?: string;
  readonly previousManifestPath?: string;
  readonly previousManifestSha256?: string;
}

function resolveReadyEntryFile(readyDirOrInputFile: string): string {
  const resolved = resolve(readyDirOrInputFile);
  assert(existsSync(resolved), `Ready package path does not exist: ${resolved}`);
  const st = statSync(resolved);
  if (st.isFile()) return resolved;
  assert(st.isDirectory(), `Ready package path must be a file or directory: ${resolved}`);
  return join(resolved, "sql-live-input.json");
}

async function gcsGetBytesOrNull(uri: string): Promise<Buffer | null> {
  const parsed = parseGcsUri(uri);
  assert(parsed && parsed.object.length > 0, `invalid GCS object URI: ${uri}`);
  const url = `https://storage.googleapis.com/storage/v1/b/${parsed.bucket}/o/${encodeURIComponent(parsed.object)}?alt=media`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const token = getGcsBearerToken(attempt > 0);
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    const errBody = await res.text().catch(() => "");
    if (![401, 429, 500, 502, 503, 504].includes(res.status) || attempt === 3) {
      throw new Error(`GCS GET ${uri} failed (${res.status}): ${errBody.slice(0, 400)}`);
    }
    await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
  }
  throw new Error(`GCS GET ${uri} exhausted retries`);
}

async function gcsPutBytes(
  uri: string,
  content: Buffer | string,
  contentType = "application/json",
): Promise<void> {
  const parsed = parseGcsUri(uri);
  assert(parsed && parsed.object.length > 0, `invalid GCS object URI: ${uri}`);
  const body = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const url = `https://storage.googleapis.com/upload/storage/v1/b/${parsed.bucket}/o?uploadType=media&name=${encodeURIComponent(parsed.object)}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const token = getGcsBearerToken(attempt > 0);
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": contentType },
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (res.ok) {
      await res.body?.cancel();
      return;
    }
    const errBody = await res.text().catch(() => "");
    if (![401, 429, 500, 502, 503, 504].includes(res.status) || attempt === 3) {
      throw new Error(`GCS PUT ${uri} failed (${res.status}): ${errBody.slice(0, 400)}`);
    }
    await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
  }
}

async function gcsListParquetShards(prefixUri: string): Promise<string[]> {
  const parsed = parseGcsUri(prefixUri);
  assert(parsed && parsed.object.length > 0, `invalid GCS prefix URI: ${prefixUri}`);
  const prefix = parsed.object.endsWith("/") ? parsed.object : `${parsed.object}/`;
  const out: string[] = [];
  let pageToken: string | undefined;
  do {
    const q = new URLSearchParams({ prefix, maxResults: "1000" });
    if (pageToken) q.set("pageToken", pageToken);
    const url = `https://storage.googleapis.com/storage/v1/b/${parsed.bucket}/o?${q.toString()}`;
    const token = getGcsBearerToken();
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    assert(res.ok, `GCS list ${prefixUri} failed (${res.status})`);
    const data = (await res.json()) as {
      items?: Array<{ name?: string }>;
      nextPageToken?: string;
    };
    for (const item of data.items ?? []) {
      if (item.name && item.name.endsWith(".parquet")) {
        out.push(`gs://${parsed.bucket}/${item.name}`);
      }
    }
    pageToken = data.nextPageToken;
  } while (pageToken);
  return out.sort();
}

async function readBlockTimestampsViaRpc(
  fromBlock: number,
  toBlock: number,
): Promise<{ readonly loSec: number; readonly hiSec: number } | null> {
  const rpcUrl = process.env.SEARCHER_LIVE_RPC_URL ?? process.env.MAINNET_RPC_URL;
  if (!rpcUrl || !/^https?:\/\/.+/.test(rpcUrl)) return null;
  try {
    const fetchTs = async (blockNum: number): Promise<number> => {
      const resp = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_getBlockByNumber",
          params: ["0x" + blockNum.toString(16), false],
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as { result?: { timestamp?: string } };
      const tsHex = json.result?.timestamp;
      assert(typeof tsHex === "string" && /^0x[0-9a-f]+$/i.test(tsHex), "missing timestamp");
      return Number(BigInt(tsHex));
    };
    const [loSec, hiSec] = await Promise.all([fetchTs(fromBlock), fetchTs(toBlock)]);
    if (Number.isSafeInteger(loSec) && Number.isSafeInteger(hiSec) && loSec > 0 && hiSec >= loSec) {
      return { loSec, hiSec };
    }
  } catch {
    /* Optional partition-pruning hint only; BigQuery header query remains authoritative. */
  }
  return null;
}

/**
 * Internal source selection: if `[fromBlock, toBlock]` is outside the primary GCS Parquet
 * store (`DEFAULT_PARQUET_STORE_URI`), materialize/reuse an isolated certified Parquet
 * window store from BigQuery `bigquery-public-data.crypto_ethereum` so all downstream
 * discovery, funding, and `exportIndependentLive` steps stay 100% identical.
 */
async function ensureCertifiedParquetWindowStore(options: {
  readonly primaryStoreUri: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly maxBytes: bigint;
}): Promise<{ readonly storeUri: string; readonly manifest: ParquetStoreManifest }> {
  const { primaryStoreUri, fromBlock, toBlock, maxBytes } = options;
  if (primaryStoreUri.startsWith("gs://")) {
    const primaryManifest = await readParquetStoreManifest(primaryStoreUri);
    if (
      fromBlock >= primaryManifest.window.fromBlock &&
      toBlock <= primaryManifest.window.toBlock
    ) {
      return { storeUri: primaryStoreUri, manifest: primaryManifest };
    }
  } else {
    const localManifest = await readParquetStoreManifest(primaryStoreUri);
    return { storeUri: primaryStoreUri, manifest: localManifest };
  }

  const parsedPrimary = parseGcsUri(primaryStoreUri);
  assert(parsedPrimary, `expected gs:// primary Parquet store URI, got ${primaryStoreUri}`);
  const parentPrefix = parsedPrimary.object.includes("/")
    ? parsedPrimary.object.slice(0, parsedPrimary.object.lastIndexOf("/"))
    : parsedPrimary.object;
  const windowStoreUri = `gs://${parsedPrimary.bucket}/${parentPrefix}/replay-windows/win-${fromBlock}-${toBlock}`;
  const manifestUri = joinUri(windowStoreUri, "manifest.json");

  const existingManifestBytes = await gcsGetBytesOrNull(manifestUri);
  if (existingManifestBytes !== null) {
    const existing = await readParquetStoreManifest(windowStoreUri);
    if (existing.window.fromBlock === fromBlock && existing.window.toBlock === toBlock) {
      return { storeUri: windowStoreUri, manifest: existing };
    }
  }

  const [{ checkTraceWindow, BASE, LOCATION, PROJECT }, { renderSelectorTraceSourceSql }, { decodeRow }] =
    await Promise.all([
      importRepoScript("selector-trace-store.mjs"),
      importRepoScript("selector-trace-source-sql.mjs"),
      importRepoScript("bigquery-table.mjs"),
    ]);

  const bqApi = async (url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const token = getGcsBearerToken(attempt > 0);
      const res = await fetch(url, {
        method: opts.method ?? "GET",
        headers: { ...(opts.headers ?? {}), Authorization: `Bearer ${token}` },
        body: opts.body,
        signal: AbortSignal.timeout(60_000),
      });
      if (res.ok) return res.json();
      const errJson = await res.json().catch(() => ({}));
      if (![401, 429, 500, 502, 503, 504].includes(res.status) || attempt === 3) {
        throw new Error(`BigQuery API ${res.status}: ${String((errJson as any)?.error?.message ?? res.status).slice(0, 500)}`);
      }
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
    throw new Error("BigQuery API retries exhausted");
  };

  const runBqJob = async (sql: string, label: string, cap: bigint) => {
    const jobId = `parquet_replay_${label}_${sha256(sql).slice(0, 16)}_${Date.now()}`;
    await bqApi(`${BASE}/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jobReference: { projectId: PROJECT, location: LOCATION, jobId },
        configuration: {
          query: {
            query: sql,
            useLegacySql: false,
            maximumBytesBilled: String(cap),
          },
        },
      }),
    });
    for (;;) {
      const j = (await bqApi(`${BASE}/jobs/${jobId}?location=${LOCATION}`)) as Record<string, any>;
      if (j.status?.state === "DONE") {
        if (j.status?.errorResult) {
          throw new Error(`BigQuery job ${jobId} failed: ${j.status.errorResult.message}`);
        }
        const billed = BigInt(String(j.statistics?.query?.totalBytesBilled ?? "0"));
        const res = (await bqApi(`${BASE}/queries/${jobId}?location=${LOCATION}&maxResults=1000`)) as Record<string, any>;
        const rows = (res.rows ?? []).map((r: any) => decodeRow(res.schema?.fields ?? [], r));
        return { jobId, billed, rows };
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  };

  const tsBounds = await readBlockTimestampsViaRpc(fromBlock, toBlock);
  const tsPredicate = tsBounds
    ? `\n        AND timestamp BETWEEN TIMESTAMP_SECONDS(${Math.max(0, tsBounds.loSec - 3600)}) AND TIMESTAMP_SECONDS(${tsBounds.hiSec + 3600})`
    : "";
  const hdrSql = `WITH h AS (
      SELECT number AS block_number, LOWER(\`hash\`) AS block_hash, LOWER(parent_hash) AS parent_hash,
             timestamp AS block_time, transaction_count AS txs
      FROM \`bigquery-public-data.crypto_ethereum.blocks\`
      WHERE number BETWEEN ${fromBlock} AND ${toBlock}${tsPredicate}
    ), ordered AS (
      SELECT h.*, LAG(block_hash) OVER (ORDER BY block_number ASC) AS prev_hash
      FROM h
    )
    SELECT MIN(block_number) AS fromBlock,
           MAX(block_number) AS toBlock,
           COUNT(*) AS blockCount,
           COUNTIF(block_number > ${fromBlock} AND parent_hash IS DISTINCT FROM prev_hash) AS brokenLinks,
           ARRAY_AGG(block_hash ORDER BY block_number DESC LIMIT 1)[SAFE_OFFSET(0)] AS headHash,
           FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E6SZ', MIN(block_time), 'UTC') AS firstTime,
           FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E6SZ', MAX(block_time), 'UTC') AS lastTime,
           CAST(SUM(txs) AS STRING) AS transactions,
           TO_JSON_STRING(ARRAY(SELECT AS STRUCT block_number AS block, block_hash AS \`hash\` FROM h WHERE txs = 0 ORDER BY block_number)) AS emptyJson
    FROM ordered`;

  const hdrRes = await runBqJob(hdrSql, `hdr_${fromBlock}_${toBlock}`, 16n * 2n ** 30n);
  const hr = hdrRes.rows[0] as Record<string, unknown>;
  assert.equal(Number(hr.blockCount), toBlock - fromBlock + 1, `missing block headers in ${fromBlock}..${toBlock}`);
  assert.equal(Number(hr.brokenLinks), 0, `parent_hash continuity failed inside ${fromBlock}..${toBlock}`);

  const stepWin = checkTraceWindow({
    chainId: 1,
    fromBlock: Number(hr.fromBlock),
    toBlock: Number(hr.toBlock),
    firstTime: hr.firstTime,
    lastTime: hr.lastTime,
    headHash: hr.headHash,
    transactions: hr.transactions,
  }) as TraceWindow;
  const emptyBlocks = JSON.parse(String(hr.emptyJson)) as Array<{ block: number; hash: string }>;

  const segId = `base-${fromBlock}-${toBlock}`;
  const segUriPrefix = joinUri(windowStoreUri, segId);
  const rawSourceSql = renderSelectorTraceSourceSql({ window: stepWin }) as string;
  const withIdx = rawSourceSql.indexOf("WITH header_base AS (");
  assert(withIdx > 0, "expected `WITH header_base AS (` in renderSelectorTraceSourceSql");
  const udfHeader = rawSourceSql.slice(0, withIdx);
  const selectQuery = rawSourceSql.slice(withIdx);

  const exportSql = `${udfHeader}EXPORT DATA OPTIONS (
  uri = '${segUriPrefix}/part-*.parquet',
  format = 'PARQUET',
  compression = 'ZSTD',
  overwrite = true
) AS
${selectQuery};`;

  console.error(
    `[sql-ready-builder] Exporting historical blocks ${fromBlock}..${toBlock} (${stepWin.transactions} txs) from BigQuery -> ${segUriPrefix}/ ...`,
  );
  const expRes = await runBqJob(exportSql, `export_${fromBlock}_${toBlock}`, maxBytes);
  const exportedShards = await gcsListParquetShards(segUriPrefix);
  assert(exportedShards.length > 0, `no exported Parquet shards found under ${segUriPrefix}`);

  const shardsSql = "[" + exportedShards.map((u) => `'${u.replaceAll("'", "''")}'`).join(",") + "]";
  const colabIdxRes = await runColabA100DqlJob({
    payload: {
      kind: "sql",
      name: `parquet-index ${segId}`,
      shardUris: exportedShards,
      fromBlock,
      toBlock,
      sql: `SELECT
  regexp_extract(file_name, '[^/]+$') AS file,
  CAST(MIN(CAST(stats_min_value AS BIGINT)) AS BIGINT) AS minBlock,
  CAST(MAX(CAST(stats_max_value AS BIGINT)) AS BIGINT) AS maxBlock,
  CAST(SUM(num_values) AS BIGINT) AS rows
FROM parquet_metadata(${shardsSql})
WHERE path_in_schema = 'block_number'
GROUP BY 1
ORDER BY 2, 3, 1`,
    },
    getGcsToken: (force) => getGcsBearerToken(force),
  });

  const idxEntries: ParquetShardEntry[] = (
    colabIdxRes.stages.flatMap((s) => s.rows ?? []) as Array<Record<string, unknown>>
  ).map((r) => ({
    file: String(r.file),
    minBlock: Number(r.minBlock),
    maxBlock: Number(r.maxBlock),
    rows: Number(r.rows),
  }));
  const exportedRows = idxEntries.reduce((acc, e) => acc + BigInt(e.rows), 0n);
  assert.equal(
    exportedRows.toString(),
    stepWin.transactions,
    `exported Parquet row count (${exportedRows}) != expected (${stepWin.transactions})`,
  );

  const idxBytes = Buffer.from(JSON.stringify(idxEntries, null, 2) + "\n", "utf8");
  const indexUri = joinUri(segUriPrefix, "_shard-index.json");
  const indexSha256 = sha256(idxBytes);
  await gcsPutBytes(indexUri, idxBytes);

  const segMeta: ParquetSegmentMeta = {
    id: segId,
    uriPrefix: segUriPrefix,
    indexUri,
    indexSha256,
    fromBlock,
    toBlock,
    firstTime: stepWin.firstTime,
    lastTime: stepWin.lastTime,
    headHash: stepWin.headHash,
    transactions: stepWin.transactions,
    fileCount: idxEntries.length,
    source: {
      kind: "crypto_ethereum-direct-parquet-export",
      exportJobId: expRes.jobId,
      bytesBilled: expRes.billed.toString(),
    },
  };
  const windowManifest: ParquetStoreManifest = {
    format: "ethereum-parquet-trace-store/v1",
    chainId: 1,
    storeUri: windowStoreUri,
    window: stepWin,
    empty: emptyBlocks,
    segments: [segMeta],
    updatedAt: new Date().toISOString().replace("Z", "000Z"),
  };
  await gcsPutBytes(manifestUri, JSON.stringify(windowManifest, null, 2) + "\n");

  return { storeUri: windowStoreUri, manifest: windowManifest };
}

/**
 * Validate a Ready startup package through both environment `ready/` containment
 * (`assertReadyInputContainedInRoot`) and the production `loadLiveSqlTables` reader.
 */
export async function verifyReadyPackage(
  readyDirOrInputFile: string,
  options: VerifyReadyPackageOptions = {},
): Promise<ReadyPackageRef> {
  const inputCandidate = resolveReadyEntryFile(readyDirOrInputFile);
  const effectiveReadyRoot = options.readyRoot ? resolve(options.readyRoot) : dirname(inputCandidate);
  const contained = assertReadyInputContainedInRoot(inputCandidate, effectiveReadyRoot);
  const inputBytes = await readFile(contained.inputPath);
  const inputSha256 = sha256(inputBytes);
  const loaded = await loadLiveSqlTables(contained.inputPath, inputSha256);
  if (options.strictMaxToBlock !== undefined) {
    assert(
      Number.isSafeInteger(options.strictMaxToBlock) && loaded.manifest.toBlock <= options.strictMaxToBlock,
      `Ready package toBlock=${loaded.manifest.toBlock} exceeds strict cutoff ${options.strictMaxToBlock}`,
    );
  }
  return Object.freeze({
    readyDir: dirname(contained.inputPath),
    inputPath: contained.inputPath,
    inputSha256,
    manifestPath: contained.manifestPath,
    edgeFilePath: contained.edgeFilePath,
    fundingPath: contained.fundingPath,
    fromBlock: loaded.manifest.fromBlock,
    toBlock: loaded.manifest.toBlock,
    cutoffHash: loaded.manifest.cutoffHash,
    edgeRows: loaded.edges.length,
    fundingOffers: loaded.fundingAssets.length,
  });
}

/**
 * Materialize a 100% self-contained copy of an existing Ready package inside a
 * fresh, exclusive child directory of the target environment's `ready/` root.
 * Even if the source package used external/absolute/`..` descriptor references,
 * the imported copy rewrites and re-seals all references locally inside `destDir`
 * so it never reads back from the source environment.
 */
export async function importReadyPackageToIsolatedDir(
  input: ImportReadyPackageInput,
): Promise<ReadyPackageRef> {
  assert(isAbsolute(input.targetReadyRoot), "targetReadyRoot must be an absolute path");
  const sourceInputPath = resolveReadyEntryFile(input.sourceReadyDir);
  const sourceInputBytes = await readFile(sourceInputPath);
  const sourceInputSha256 = sha256(sourceInputBytes);
  const loadedSource = await loadLiveSqlTables(sourceInputPath, sourceInputSha256);
  if (input.strictMaxToBlock !== undefined) {
    assert(
      Number.isSafeInteger(input.strictMaxToBlock) &&
        loadedSource.manifest.toBlock <= input.strictMaxToBlock,
      `Ready package toBlock=${loadedSource.manifest.toBlock} exceeds strict cutoff ${input.strictMaxToBlock}`,
    );
  }

  const rawInput = JSON.parse(sourceInputBytes.toString("utf8")) as Record<string, any>;
  const srcManifestPath = resolve(dirname(sourceInputPath), String(rawInput.swaps.manifest));
  const srcFundingPath = resolve(dirname(sourceInputPath), String(rawInput.funding.path));
  const rawManifestBytes = await readFile(srcManifestPath);
  const rawManifest = JSON.parse(rawManifestBytes.toString("utf8")) as Record<string, any>;
  const srcEdgePath = resolve(dirname(srcManifestPath), String(rawManifest.edgeFile));

  const targetRoot = resolve(input.targetReadyRoot);
  for (const srcDir of [
    dirname(sourceInputPath),
    dirname(srcManifestPath),
    dirname(srcFundingPath),
    dirname(srcEdgePath),
  ]) {
    assert(
      srcDir !== targetRoot &&
        !targetRoot.startsWith(srcDir + "/") &&
        !srcDir.startsWith(targetRoot + "/"),
      `targetReadyRoot (${targetRoot}) must be disjoint from source Ready directory (${srcDir})`,
    );
  }

  await mkdir(targetRoot, { recursive: true, mode: 0o700 });
  const subDirName =
    input.subDirName ??
    `imported-${loadedSource.manifest.fromBlock}-${loadedSource.manifest.toBlock}-${Date.now()}`;
  assert(
    subDirName === basename(subDirName) && subDirName.length > 0 && subDirName !== "." && subDirName !== "..",
    `invalid Ready child directory name: ${subDirName}`,
  );
  const destDir = join(targetRoot, subDirName);
  await mkdir(destDir, { mode: 0o700 });

  const localEdgeName = srcEdgePath.endsWith(".gz")
    ? "candidate-instances.ndjson.gz"
    : "candidate-instances.ndjson";
  const destEdgePath = join(destDir, localEdgeName);
  const destFundingPath = join(destDir, "funding.json");
  const destManifestPath = join(destDir, "fixed-edge-manifest.json");
  const destInputPath = join(destDir, "sql-live-input.json");

  await copyFile(srcEdgePath, destEdgePath, constants.COPYFILE_EXCL);
  await copyFile(srcFundingPath, destFundingPath, constants.COPYFILE_EXCL);

  const alreadyCanonicalLocal =
    rawInput.swaps.manifest === "fixed-edge-manifest.json" &&
    rawInput.funding.path === "funding.json" &&
    rawManifest.edgeFile === localEdgeName &&
    basename(sourceInputPath) === "sql-live-input.json";

  if (alreadyCanonicalLocal) {
    await copyFile(srcManifestPath, destManifestPath, constants.COPYFILE_EXCL);
    await copyFile(sourceInputPath, destInputPath, constants.COPYFILE_EXCL);
  } else {
    const localizedManifest = {
      format: "ready-fixed-edges/v1",
      edgeFile: localEdgeName,
      edgeSha256: loadedSource.manifest.edgeSha256,
      rows: loadedSource.manifest.rows,
      fromBlock: loadedSource.manifest.fromBlock,
      toBlock: loadedSource.manifest.toBlock,
      cutoffHash: loadedSource.manifest.cutoffHash,
    };
    await writeFile(destManifestPath, JSON.stringify(localizedManifest) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    await sealSqlLiveInput({
      manifest: destManifestPath,
      funding: destFundingPath,
      out: destInputPath,
    });
  }

  return verifyReadyPackage(destDir, {
    readyRoot: targetRoot,
    strictMaxToBlock: input.strictMaxToBlock,
  });
}

/**
 * Build a complete Ready package (`sql-live-input.json`, `fixed-edge-manifest.json`,
 * `candidate-instances.ndjson.gz`, `funding.json`) inside a fresh child directory of
 * `outReadyRoot` by running the funding, discovery, and live-export pipeline over any
 * mainnet block window `[fromBlock, toBlock]` (selecting Parquet or BigQuery internally).
 */
export async function buildSqlReadyPackage(
  input: BuildSqlReadyInput,
): Promise<ReadyPackageRef> {
  assert(isAbsolute(input.outReadyRoot), "outReadyRoot must be an absolute path");
  const { fromBlock, toBlock } = input.window;
  assert(
    Number.isSafeInteger(fromBlock) &&
      Number.isSafeInteger(toBlock) &&
      fromBlock > 0 &&
      toBlock >= fromBlock,
    `invalid SQL window [${fromBlock}, ${toBlock}]`,
  );
  if (input.strictMaxToBlock !== undefined) {
    assert(
      Number.isSafeInteger(input.strictMaxToBlock) && toBlock <= input.strictMaxToBlock,
      `requested SQL window toBlock=${toBlock} exceeds strict cutoff ${input.strictMaxToBlock}`,
    );
  }
  const noPrior = input.previousManifestPath === undefined;
  assert(
    noPrior
      ? input.previousManifestSha256 === undefined
      : typeof input.previousManifestSha256 === "string" && /^[0-9a-f]{64}$/.test(input.previousManifestSha256),
    "previousManifestPath and previousManifestSha256 must be supplied together",
  );

  const outRoot = resolve(input.outReadyRoot);
  await mkdir(outRoot, { recursive: true, mode: 0o700 });
  const subDirName =
    input.subDirName ?? `ready-${fromBlock}-${toBlock}-${Date.now()}`;
  assert(
    subDirName === basename(subDirName) && subDirName.length > 0 && subDirName !== "." && subDirName !== "..",
    `invalid Ready child directory name: ${subDirName}`,
  );
  // `exportIndependentLive` calls `mkdir(out, { mode: 0o700 })` itself and fails on EEXIST.
  const exportDir = join(outRoot, subDirName);
  assert(!existsSync(exportDir), `Refusing existing Ready export directory: ${exportDir}`);

  const stageDir = join(outRoot, `.stage-${subDirName}`);
  const fundingDir = join(stageDir, "funding");
  const discoveryDir = join(stageDir, "discovery");
  await mkdir(fundingDir, { recursive: true, mode: 0o700 });
  await mkdir(discoveryDir, { recursive: true, mode: 0o700 });

  const primaryStoreUri = input.parquetStoreUri ?? DEFAULT_PARQUET_STORE_URI;
  const maximumBytesBilled = input.maxBytes ?? String(64 * 2 ** 30);
  assert(
    /^[1-9][0-9]{0,18}$/.test(maximumBytesBilled) &&
      BigInt(maximumBytesBilled) <= 9223372036854775807n,
    "invalid positive maxBytes ceiling",
  );

  const [
    { checkTraceWindow },
    { renderSelectorTraceSourceSql },
    { renderSqlFundingSources },
    { assertTraceFundingCoverage, splitSqlFundingRows },
    { renderIndependentTraceEdges },
    { enabledDiscoveryDefinitions },
    { exportIndependentLive },
  ] = await Promise.all([
    importRepoScript("selector-trace-store.mjs"),
    importRepoScript("selector-trace-source-sql.mjs"),
    importRepoScript("selector-funding-sql.mjs"),
    importRepoScript("selector-live-funding-export.mjs"),
    importRepoScript("independent-trace-edges.mjs"),
    importRepoScript("selector-live-conversions.mjs"),
    importRepoScript("selector-independent-live-export.mjs"),
  ]);

  const t0 = Date.now();
  const scoped = await withColabA100AutoSession(async () => {
    const { storeUri, manifest: storeManifest } = await ensureCertifiedParquetWindowStore({
      primaryStoreUri,
      fromBlock,
      toBlock,
      maxBytes: BigInt(maximumBytesBilled),
    });
    const verifiedStore = await verifyParquetStoreCoverage({
      storeUri,
      targetWindow: storeManifest.window,
    });
    const pinnedWindow: TraceWindow = isFullPinnedWindow(input.window)
      ? input.window
      : await resolveTraceWindowFromParquetStore({
          storeUri,
          fromBlock,
          toBlock,
          manifest: storeManifest,
        });
    const canonicalWindow = checkTraceWindow(pinnedWindow) as TraceWindow;
    renderSelectorTraceSourceSql({ window: canonicalWindow });

    const snapshotAt = input.snapshotAt ?? verifiedStore.snapshotAt;
    const emptyInWindow = storeManifest.empty.filter(
      (b) => b.block >= canonicalWindow.fromBlock && b.block <= canonicalWindow.toBlock,
    );
    const coverage = {
      snapshotAt,
      activeHashes: String(canonicalWindow.toBlock - canonicalWindow.fromBlock + 1),
      firstBlock: String(canonicalWindow.fromBlock),
      lastBlock: String(canonicalWindow.toBlock),
      head: canonicalWindow.headHash,
      transactions: String(canonicalWindow.transactions),
      distinctTx: String(canonicalWindow.transactions),
      missingTraces: "0",
      emptyBlocks: String(emptyInWindow.length),
      invalid: "0",
    };
    const coverageJobId = `parquet_store_coverage_${sha256(JSON.stringify(coverage)).slice(0, 22)}`;
    assertTraceFundingCoverage(
      canonicalWindow,
      coverage,
      canonicalWindow.toBlock - canonicalWindow.fromBlock + 1,
    );

    const fundingSql = (await renderSqlFundingSources(storeUri, listenerRoot, {
      traceRead: `SELECT tx_hash, block_hash, block_number, transaction_index, receipt_status, from_address, to_address, input, value, trace_rows_present, traces, logs FROM eth_mainnet_raw WHERE block_number BETWEEN ${canonicalWindow.fromBlock} AND ${canonicalWindow.toBlock}`,
    })) as string;
    const fundingSqlSha256 = sha256(fundingSql);
    const fundRes = await runParquetFundingSources({
      storeUri,
      fundingSql,
      winFrom: canonicalWindow.fromBlock,
      winTo: canonicalWindow.toBlock,
    });

    const selectors = (enabledDiscoveryDefinitions() as Array<{ selector: string }>).map(
      (d) => d.selector,
    );
    const edgeSql = (await renderIndependentTraceEdges(canonicalWindow, {
      liveSelectorsOnly: true,
      fixedSource: { snapshotAt },
      familyDiscovery: 2,
    })) as string;
    const edgeSqlSha256 = sha256(edgeSql);
    const augmentedEdgeSql = augmentSqlWithHookDataState(edgeSql, selectors);
    const pqRes = await runParquetCombinedEdgesAndCensus({
      storeUri,
      augmentedEdgeSql,
      selectors,
      allSelectors: false,
      includePhysicalExclusion: false,
      winFrom: canonicalWindow.fromBlock,
      winTo: canonicalWindow.toBlock,
      mergeCensus: (prior, delta, limit) =>
        mergeSelectorTxCounts({ selectors, prior, delta, maxUncoveredTargets: limit }),
    });

    return {
      storeUri,
      canonicalWindow,
      snapshotAt,
      coverage,
      coverageJobId,
      fundingSql,
      fundingSqlSha256,
      fundRes,
      edgeSql,
      edgeSqlSha256,
      pqRes,
    };
  });

  const {
    storeUri,
    canonicalWindow,
    snapshotAt,
    coverage,
    coverageJobId,
    fundingSql,
    fundingSqlSha256,
    fundRes,
    edgeSql,
    edgeSqlSha256,
    pqRes,
  } = scoped.result;

  await writeFile(join(stageDir, "window.json"), JSON.stringify(canonicalWindow, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  await writeFile(join(fundingDir, "funding.sql"), fundingSql, { mode: 0o600, flag: "wx" });
  const { rows: fundingRows, failures } = splitSqlFundingRows(fundRes.rows, canonicalWindow) as {
    rows: unknown[];
    failures: unknown[];
  };
  const fundingJobId = `parquet_ready_funding_${sha256(subDirName + fundingSqlSha256).slice(0, 24)}`;
  const fundingDoc = {
    format: "sql-live-funding/v1",
    chainId: 1,
    window: canonicalWindow,
    rows: fundingRows,
    failures,
    sourceSnapshotAt: snapshotAt,
    coverageJob: coverageJobId,
    sourceStore: storeUri,
    sourceCoverage: coverage,
    queryJob: fundingJobId,
    querySha256: fundingSqlSha256,
  };
  const fundingBytes = Buffer.from(JSON.stringify(fundingDoc, null, 2) + "\n", "utf8");
  const fundingPath = join(fundingDir, "funding.json");
  await writeFile(fundingPath, fundingBytes, { mode: 0o600, flag: "wx" });
  const fundingSha256 = sha256(fundingBytes);

  await writeFile(join(discoveryDir, "query.sql"), edgeSql, { mode: 0o600, flag: "wx" });
  const edges = pqRes.edges.map(({ hookDataState: _h, ...rest }) => rest);
  const edgesBytes = Buffer.from(JSON.stringify(edges, null, 2) + "\n", "utf8");
  await writeFile(join(discoveryDir, "edges.json"), edgesBytes, { mode: 0o600, flag: "wx" });
  const edgesSha256 = sha256(edgesBytes);
  const discoveryJobId = `parquet_edges_${canonicalWindow.fromBlock}_${canonicalWindow.toBlock}_${edgeSqlSha256.slice(0, 16)}`;
  const colabSession = scoped.colabSession ?? pqRes.colabSession ?? fundRes.colabSession;
  const discoverySummary = {
    window: canonicalWindow,
    familyDiscoveryVersion: 2,
    sourceSnapshotAt: snapshotAt,
    sourceCoverage: coverage,
    sourceCoverageJobId: coverageJobId,
    jobId: discoveryJobId,
    storeUri,
    maximumBytesBilled,
    sqlSha256: edgeSqlSha256,
    edgesSha256,
    total: edges.length,
    liveSelectorsOnly: true,
    observations: edges.reduce((count, e) => count + Number(e.observations), 0),
    bytesBilled: "0",
    elapsedMs: Date.now() - t0,
    ...(colabSession ? { colabSession } : {}),
  };
  const upstreamManifestPath = join(discoveryDir, "manifest.json");
  const upstreamBytes = Buffer.from(JSON.stringify(discoverySummary, null, 2) + "\n", "utf8");
  await writeFile(upstreamManifestPath, upstreamBytes, { mode: 0o600, flag: "wx" });

  await exportIndependentLive({
    upstream: upstreamManifestPath,
    upstreamSha256: sha256(upstreamBytes),
    previous: input.previousManifestPath ? resolve(input.previousManifestPath) : undefined,
    previousSha256: input.previousManifestSha256,
    funding: fundingPath,
    fundingSha256,
    out: exportDir,
    swapsOnly: false,
    noPrior,
  });

  return verifyReadyPackage(exportDir, {
    readyRoot: outRoot,
    strictMaxToBlock: input.strictMaxToBlock,
  });
}
