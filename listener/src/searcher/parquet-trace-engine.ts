import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import zlib from "node:zlib";
import {
  runColabA100DqlJob,
  withColabA100AutoSession,
  type ColabRunnerConfig,
  type ColabSessionReceipt,
} from "./colab-a100-runner.js";
export {
  startColabA100Session,
  stopColabA100Session,
  withColabA100AutoSession,
  type ColabAutoSessionController,
  type ColabRunnerConfig,
  type ColabSessionReceipt,
} from "./colab-a100-runner.js";
import {
  WETH_DEPOSIT_TOPIC,
  WETH_WITHDRAWAL_TOPIC,
} from "./live-conversion-physics.mjs";
import {
  GCS_SECRET_PLACEHOLDER,
  streamDuckDbJsonLines,
} from "./parquet-trace-worker.mjs";
import {
  mergeRawFundingRows,
  mergeUpstreamEdgeRows,
  upstreamEdgeSortKey,
  type HookDataState,
  type RawFundingWitnessRow,
  type UpstreamEdgeRow,
} from "./sql-incremental-merge.js";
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
export interface RawClaimObservationRow {
  readonly chainId: 1;
  readonly selector: string;
  readonly target: string;
  readonly poolNamespace: string | null;
  readonly poolId: string | null;
  readonly tokenOut: string;
  readonly blockNumber: number;
  readonly blockHash: string;
  readonly txHash: string;
  readonly transactionIndex: number;
  readonly traceAddress: string;
  readonly calldata: string;
  readonly recipient: string;
  readonly amountOutRaw: string;
  readonly netClaimRaw: string;
  readonly prepaidInRaw: string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const listenerDir = path.resolve(__dirname, "../..");
const repoRoot = path.resolve(listenerDir, "..");
const workerScriptPath = path.join(__dirname, "parquet-trace-worker.mjs");

export const DEFAULT_PARQUET_STORE_URI =
  process.env.MEV_PARQUET_STORE_URI ?? "gs://contract_yoyo_use4/mev-parquet-store/eth-mainnet-raw";

const sha256 = (data: string | Buffer): string =>
  createHash("sha256").update(data).digest("hex");

export interface TraceWindow {
  readonly chainId: number;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly firstTime: string;
  readonly lastTime: string;
  readonly headHash: string;
  readonly transactions: string;
}

export interface ParquetShardEntry {
  readonly file: string;
  readonly minBlock: number;
  readonly maxBlock: number;
  readonly rows: number;
}

export interface ParquetSegmentMeta {
  readonly id: string;
  readonly uriPrefix: string;
  readonly indexUri: string;
  readonly indexSha256: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly firstTime: string;
  readonly lastTime: string;
  readonly headHash: string;
  readonly transactions: string;
  readonly fileCount: number;
  readonly source?: Record<string, unknown>;
}

export interface ParquetStoreManifest {
  readonly format: "ethereum-parquet-trace-store/v1";
  readonly chainId: 1;
  readonly storeUri: string;
  readonly schemaSha256?: string;
  readonly window: TraceWindow;
  readonly empty: ReadonlyArray<{ readonly block: number; readonly hash: string }>;
  readonly segments: readonly ParquetSegmentMeta[];
  readonly updatedAt: string;
}

async function importRepoScript(scriptName: string): Promise<Record<string, any>> {
  return import(pathToFileURL(path.join(repoRoot, "scripts", scriptName)).href) as Promise<Record<string, any>>;
}

function resolveDuckDbBin(): string {
  if (process.env.DUCKDB_BIN) return process.env.DUCKDB_BIN;
  const candidates = [
    "/usr/local/bin/duckdb",
    path.join(os.homedir(), ".duckdb/cli/latest/duckdb"),
    "/home/eunice/.duckdb/cli/latest/duckdb",
    "duckdb",
  ];
  for (const c of candidates) {
    if (c === "duckdb" || fs.existsSync(c)) return c;
  }
  return "duckdb";
}

let cachedToken: { token: string; fetchedAt: number } | null = null;

export function getGcsBearerToken(forceRefresh = false): string {
  if (process.env.MEV_GCS_BEARER_TOKEN) {
    return process.env.MEV_GCS_BEARER_TOKEN.trim();
  }
  if (!forceRefresh && cachedToken && Date.now() - cachedToken.fetchedAt < 25 * 60_000) {
    return cachedToken.token;
  }

  const attempts: Array<{ cmd: string; args: string[] }> = [];
  attempts.push({ cmd: "gcloud", args: ["auth", "application-default", "print-access-token"] });
  if (process.env.SELECTOR_GCLOUD_CONFIG) {
    attempts.push({
      cmd: "gcloud",
      args: [`--configuration=${process.env.SELECTOR_GCLOUD_CONFIG}`, "auth", "print-access-token"],
    });
  }
  attempts.push({ cmd: "gcloud", args: ["auth", "print-access-token"] });
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    attempts.push({ cmd: "sudo", args: ["-n", "gcloud", "auth", "print-access-token"] });
  }

  let lastErr = "";
  for (const { cmd, args } of attempts) {
    try {
      const out = execFileSync(cmd, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 20_000,
      }).trim();
      if (out.length >= 20) {
        cachedToken = { token: out, fetchedAt: Date.now() };
        return out;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(`Unable to obtain GCP OAuth access token for GCS Parquet store: ${lastErr}`);
}

export function parseGcsUri(uri: string): { bucket: string; object: string } | null {
  const m = /^gs:\/\/([a-z0-9_.-]+)(?:\/(.*))?$/.exec(uri);
  if (!m) return null;
  return { bucket: m[1]!, object: (m[2] ?? "").replace(/\/+$/, "") };
}

export function isCloudParquetStoreUri(storeUri: string): boolean {
  return storeUri.startsWith("gs://");
}

export function assertAllowedParquetStoreUri(storeUri: string): void {
  if (!isCloudParquetStoreUri(storeUri) && process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST !== "1") {
    throw new Error(
      `Local non-source Parquet store "${storeUri}" is forbidden; all queries must read from GCS source Parquet (gs://...) and execute on Colab A100 via listener/src/searcher/parquet-dql-cli.ts.`,
    );
  }
}

async function gcsListParquetObjects(prefixUri: string): Promise<string[]> {
  const parsed = parseGcsUri(prefixUri);
  assert(parsed && parsed.object.length > 0, `invalid GCS prefix URI: ${prefixUri}`);
  const prefix = parsed.object.endsWith("/") ? parsed.object : `${parsed.object}/`;
  const out: string[] = [];
  let pageToken: string | undefined;
  do {
    const url = new URL(`https://storage.googleapis.com/storage/v1/b/${parsed.bucket}/o`);
    url.searchParams.set("prefix", prefix);
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    let data: { items?: Array<{ name?: string }>; nextPageToken?: string } | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      const token = getGcsBearerToken(attempt > 0);
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) {
        data = (await res.json()) as { items?: Array<{ name?: string }>; nextPageToken?: string };
        break;
      }
      const errBody = await res.text().catch(() => "");
      if (![401, 429, 500, 502, 503, 504].includes(res.status) || attempt === 3) {
        throw new Error(`GCS LIST ${prefixUri} failed (${res.status}): ${errBody.slice(0, 400)}`);
      }
      await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
    }
    for (const item of data?.items ?? []) {
      const name = item.name;
      if (name && name.endsWith(".parquet")) {
        out.push(`gs://${parsed.bucket}/${name}`);
      }
    }
    pageToken = data?.nextPageToken;
  } while (pageToken);
  return out.sort();
}

async function gcsFetchBytes(uri: string, allow404 = false): Promise<Buffer | null> {
  const parsed = parseGcsUri(uri);
  assert(parsed && parsed.object.length > 0, `invalid GCS object URI: ${uri}`);
  const url = `https://storage.googleapis.com/storage/v1/b/${parsed.bucket}/o/${encodeURIComponent(parsed.object)}?alt=media`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const token = getGcsBearerToken(attempt > 0);
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (allow404 && res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (res.ok) {
      return Buffer.from(await res.arrayBuffer());
    }
    const errBody = await res.text().catch(() => "");
    if (![401, 429, 500, 502, 503, 504].includes(res.status) || attempt === 3) {
      throw new Error(`GCS GET ${uri} failed (${res.status}): ${errBody.slice(0, 400)}`);
    }
    await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
  }
  throw new Error(`GCS GET ${uri} exhausted retries`);
}

async function gcsUploadBytes(uri: string, content: Buffer | string, contentType = "application/json"): Promise<void> {
  const parsed = parseGcsUri(uri);
  assert(parsed && parsed.object.length > 0, `invalid GCS object URI: ${uri}`);
  const body = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  const url = `https://storage.googleapis.com/upload/storage/v1/b/${parsed.bucket}/o?uploadType=media&name=${encodeURIComponent(parsed.object)}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const token = getGcsBearerToken(attempt > 0);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": contentType,
      },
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

async function readStoreBytes(storeOrObjUri: string): Promise<Buffer> {
  if (storeOrObjUri.startsWith("gs://")) {
    const b = await gcsFetchBytes(storeOrObjUri, false);
    assert(b, `missing GCS object: ${storeOrObjUri}`);
    return b;
  }
  return fsp.readFile(storeOrObjUri);
}

async function writeStoreBytes(storeOrObjUri: string, content: Buffer | string): Promise<void> {
  if (storeOrObjUri.startsWith("gs://")) {
    await gcsUploadBytes(storeOrObjUri, content);
    return;
  }
  await fsp.mkdir(path.dirname(storeOrObjUri), { recursive: true });
  const tmp = `${storeOrObjUri}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmp, content);
  await fsp.rename(tmp, storeOrObjUri);
}

const joinUri = (base: string, rel: string): string =>
  `${base.replace(/\/+$/, "")}/${rel.replace(/^\/+/, "")}`;

export async function readParquetStoreManifest(storeUri = DEFAULT_PARQUET_STORE_URI): Promise<ParquetStoreManifest> {
  assertAllowedParquetStoreUri(storeUri);
  const raw = await readStoreBytes(joinUri(storeUri, "manifest.json"));
  const doc = JSON.parse(raw.toString("utf8")) as ParquetStoreManifest;
  assert.equal(doc.format, "ethereum-parquet-trace-store/v1", "invalid Parquet store manifest format");
  assert.equal(doc.chainId, 1, "expected chainId 1 in Parquet store manifest");
  assert(Array.isArray(doc.segments) && doc.segments.length > 0, "Parquet store manifest has no segments");
  return doc;
}

const shardIndexMemCache = new Map<string, readonly ParquetShardEntry[]>();

async function loadSegmentShardIndex(
  storeUri: string,
  seg: ParquetSegmentMeta,
): Promise<{ uriPrefix: string; entries: readonly ParquetShardEntry[] }> {
  const isLocalStore = !storeUri.startsWith("gs://");
  const effectivePrefix = isLocalStore ? path.join(storeUri, seg.id) : joinUri(storeUri, seg.id);
  const effectiveIndexUri = isLocalStore
    ? path.join(effectivePrefix, "_shard-index.json")
    : joinUri(effectivePrefix, "_shard-index.json");

  const cached = shardIndexMemCache.get(seg.indexSha256 + "|" + effectivePrefix);
  if (cached) return { uriPrefix: effectivePrefix, entries: cached };

  const cacheDir = path.join(os.tmpdir(), "mev-parquet-index-cache");
  const diskCachePath = path.join(cacheDir, `${seg.indexSha256}.json`);
  let bytes: Buffer;
  if (fs.existsSync(diskCachePath)) {
    bytes = await fsp.readFile(diskCachePath);
    if (sha256(bytes) !== seg.indexSha256) {
      bytes = await readStoreBytes(effectiveIndexUri);
    }
  } else {
    bytes = await readStoreBytes(effectiveIndexUri);
    assert.equal(sha256(bytes), seg.indexSha256, `shard index SHA-256 mismatch for segment ${seg.id}`);
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(diskCachePath, bytes).catch(() => {});
  }

  assert.equal(sha256(bytes), seg.indexSha256, `corrupt shard index for segment ${seg.id}`);
  const parsed = JSON.parse(bytes.toString("utf8")) as ParquetShardEntry[];
  assert.equal(parsed.length, seg.fileCount, `segment ${seg.id} fileCount mismatch`);
  shardIndexMemCache.set(seg.indexSha256 + "|" + effectivePrefix, parsed);
  return { uriPrefix: effectivePrefix, entries: parsed };
}

export interface OverlappingParquetSegmentPlan {
  readonly segment: ParquetSegmentMeta;
  readonly localFrom: number;
  readonly localTo: number;
  readonly shardUris: readonly string[];
  readonly shardBatches: ReadonlyArray<readonly string[]>;
}

export async function selectOverlappingSegmentPlans(
  storeUri: string,
  fromBlock: number,
  toBlock: number,
  shardsPerBatch: number,
  manifest?: ParquetStoreManifest,
): Promise<{
  readonly manifest: ParquetStoreManifest;
  readonly shardCount: number;
  readonly segments: readonly OverlappingParquetSegmentPlan[];
}> {
  assertAllowedParquetStoreUri(storeUri);
  assert(Number.isSafeInteger(fromBlock) && Number.isSafeInteger(toBlock) && fromBlock <= toBlock);
  assert(Number.isSafeInteger(shardsPerBatch) && shardsPerBatch >= 1);
  const m = manifest ?? (await readParquetStoreManifest(storeUri));
  assert(
    fromBlock >= m.window.fromBlock && toBlock <= m.window.toBlock,
    `requested block window ${fromBlock}..${toBlock} is outside Parquet store coverage ${m.window.fromBlock}..${m.window.toBlock}`,
  );
  let shardCount = 0;
  const segments: OverlappingParquetSegmentPlan[] = [];
  for (const seg of m.segments) {
    if (seg.toBlock < fromBlock || seg.fromBlock > toBlock) continue;
    const localFrom = Math.max(fromBlock, seg.fromBlock);
    const localTo = Math.min(toBlock, seg.toBlock);
    const { uriPrefix, entries } = await loadSegmentShardIndex(storeUri, seg);
    const segUris: string[] = [];
    for (const e of entries) {
      if (Number(e.maxBlock) >= localFrom && Number(e.minBlock) <= localTo) {
        segUris.push(joinUri(uriPrefix, e.file));
      }
    }
    if (segUris.length === 0) continue;
    shardCount += segUris.length;
    segments.push({
      segment: seg,
      localFrom,
      localTo,
      shardUris: segUris,
      shardBatches: chunkArray(segUris, shardsPerBatch),
    });
  }
  return { manifest: m, shardCount, segments };
}

export async function selectOverlappingShardUris(
  storeUri: string,
  fromBlock: number,
  toBlock: number,
  manifest?: ParquetStoreManifest,
): Promise<string[]> {
  const plan = await selectOverlappingSegmentPlans(storeUri, fromBlock, toBlock, 1024, manifest);
  return plan.segments.flatMap((s) => s.shardUris);
}

/** Verify window coverage against certified Parquet segment indices ($0.00 BigQuery cost). */
export async function verifyParquetStoreCoverage(options: {
  readonly storeUri?: string;
  readonly targetWindow: TraceWindow;
  readonly priorWindow?: TraceWindow;
}): Promise<{
  readonly snapshotAt: string;
  readonly jobId: string;
  readonly coverage: Record<string, string>;
  readonly manifest: ParquetStoreManifest;
}> {
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  assertAllowedParquetStoreUri(storeUri);
  const m = await readParquetStoreManifest(storeUri);
  const { targetWindow, priorWindow } = options;

  assert.equal(m.window.fromBlock, targetWindow.fromBlock, "Parquet store fromBlock mismatch");
  assert(
    m.window.toBlock >= targetWindow.toBlock,
    `Parquet store toBlock (${m.window.toBlock}) is behind target toBlock (${targetWindow.toBlock})`,
  );

  let exactRowSum = 0n;
  let alignedToTarget = false;
  let prevSegEnd: number | null = null;
  for (const seg of m.segments) {
    if (prevSegEnd === null) {
      assert.equal(seg.fromBlock, m.window.fromBlock, "first Parquet segment does not start at store fromBlock");
    } else {
      assert.equal(seg.fromBlock, prevSegEnd + 1, `gap or overlap between Parquet segments at block ${seg.fromBlock}`);
    }
    prevSegEnd = seg.toBlock;

    const { entries } = await loadSegmentShardIndex(storeUri, seg);
    let segRows = 0n;
    for (const e of entries) segRows += BigInt(e.rows);
    assert.equal(segRows.toString(), seg.transactions, `segment ${seg.id} row sum differs from segment transactions`);

    if (seg.toBlock <= targetWindow.toBlock) {
      exactRowSum += segRows;
      if (seg.toBlock === targetWindow.toBlock) {
        assert.equal(seg.headHash, targetWindow.headHash, "Parquet segment headHash mismatch at target toBlock");
        alignedToTarget = true;
      }
    }
    if (priorWindow && seg.toBlock === priorWindow.toBlock) {
      assert.equal(seg.headHash, priorWindow.headHash, "retained prefix headHash mismatch in Parquet segments");
    }
  }

  if (m.window.toBlock === targetWindow.toBlock) {
    assert.equal(m.window.headHash, targetWindow.headHash, "Parquet manifest headHash mismatch");
    assert.equal(m.window.transactions, targetWindow.transactions, "Parquet manifest transactions mismatch");
    assert(alignedToTarget && exactRowSum.toString() === targetWindow.transactions, "segment row total mismatch");
  }

  const emptyInWindow = m.empty.filter(
    (b) => b.block >= targetWindow.fromBlock && b.block <= targetWindow.toBlock,
  );
  const snapshotAt = m.updatedAt;
  const coverage = {
    snapshotAt,
    activeHashes: String(targetWindow.toBlock - targetWindow.fromBlock + 1),
    firstBlock: String(targetWindow.fromBlock),
    lastBlock: String(targetWindow.toBlock),
    head: targetWindow.headHash,
    transactions: String(targetWindow.transactions),
    distinctTx: String(targetWindow.transactions),
    missingTraces: "0",
    emptyBlocks: String(emptyInWindow.length),
    invalid: "0",
  };
  const jobId = `parquet_store_coverage_${sha256(JSON.stringify(coverage)).slice(0, 22)}`;
  return { snapshotAt, jobId, coverage, manifest: m };
}

function toUtcMicroIso(ms: number): string {
  return new Date(ms).toISOString().replace("Z", "000Z");
}

function toShanghaiDateStr(utcIso: string): string {
  const ms = Date.parse(utcIso) + 8 * 3600_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function interpolateSegmentBlockTime(seg: ParquetSegmentMeta, block: number): string {
  if (block <= seg.fromBlock) return seg.firstTime;
  if (block >= seg.toBlock) return seg.lastTime;
  const t0 = Date.parse(seg.firstTime);
  const t1 = Date.parse(seg.lastTime);
  const span = Math.max(1, seg.toBlock - seg.fromBlock);
  const ratio = (block - seg.fromBlock) / span;
  const ms = Math.round(t0 + (t1 - t0) * ratio);
  return toUtcMicroIso(Math.min(Math.max(ms, t0), t1));
}

/** Resolve any TraceWindow covered by the Parquet store WITHOUT calling BigQuery. */
export async function resolveTraceWindowFromParquetStore(options: {
  readonly storeUri?: string;
  readonly fromBlock?: number;
  readonly toBlock?: number;
  readonly fromDay?: string;
  readonly throughDay?: string;
  readonly manifest?: ParquetStoreManifest;
  readonly colabConfig?: Partial<ColabRunnerConfig>;
}): Promise<TraceWindow> {
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  assertAllowedParquetStoreUri(storeUri);
  const m = options.manifest ?? (await readParquetStoreManifest(storeUri));

  if (options.fromDay !== undefined || options.throughDay !== undefined) {
    assert(options.fromDay && options.throughDay, "resolveTraceWindowFromParquetStore requires both fromDay and throughDay");
    const dayRe = /^\d{4}-\d\d-\d\d$/;
    assert(
      dayRe.test(options.fromDay) && dayRe.test(options.throughDay) && options.fromDay <= options.throughDay,
      "use inclusive YYYY-MM-DD dates (Asia/Shanghai)",
    );
    if (
      toShanghaiDateStr(m.window.firstTime) === options.fromDay &&
      toShanghaiDateStr(m.window.lastTime) === options.throughDay
    ) {
      return m.window;
    }
    const startIdx = m.segments.findIndex((s) => toShanghaiDateStr(s.firstTime) === options.fromDay);
    let endIdx = -1;
    for (let i = m.segments.length - 1; i >= 0; i--) {
      if (toShanghaiDateStr(m.segments[i]!.lastTime) === options.throughDay) {
        endIdx = i;
        break;
      }
    }
    if (startIdx >= 0 && endIdx >= startIdx) {
      const startSeg = m.segments[startIdx]!;
      const endSeg = m.segments[endIdx]!;
      let sumTx = 0n;
      for (let i = startIdx; i <= endIdx; i++) {
        if (i > startIdx) {
          assert.equal(m.segments[i]!.fromBlock, m.segments[i - 1]!.toBlock + 1, "non-contiguous Parquet segments");
        }
        sumTx += BigInt(m.segments[i]!.transactions);
      }
      return {
        chainId: 1,
        fromBlock: startSeg.fromBlock,
        toBlock: endSeg.toBlock,
        firstTime: startSeg.firstTime,
        lastTime: endSeg.lastTime,
        headHash: endSeg.headHash,
        transactions: sumTx.toString(),
      };
    }
    throw new Error(
      `Requested Shanghai date window ${options.fromDay}..${options.throughDay} is not aligned to Parquet segment boundaries ` +
        `(store covers ${toShanghaiDateStr(m.window.firstTime)}..${toShanghaiDateStr(m.window.lastTime)}, blocks ${m.window.fromBlock}..${m.window.toBlock})`,
    );
  }

  assert(
    options.fromBlock !== undefined && options.toBlock !== undefined,
    "resolveTraceWindowFromParquetStore requires fromBlock/toBlock or fromDay/throughDay",
  );
  const { fromBlock, toBlock } = options;
  assert(
    Number.isSafeInteger(fromBlock) &&
      Number.isSafeInteger(toBlock) &&
      fromBlock >= m.window.fromBlock &&
      toBlock <= m.window.toBlock &&
      fromBlock <= toBlock,
    `requested block window ${fromBlock}..${toBlock} is outside Parquet store coverage ${m.window.fromBlock}..${m.window.toBlock}`,
  );

  if (fromBlock === m.window.fromBlock && toBlock === m.window.toBlock) {
    return m.window;
  }

  const startSegIdx = m.segments.findIndex((s) => fromBlock >= s.fromBlock && fromBlock <= s.toBlock);
  const endSegIdx = m.segments.findIndex((s) => toBlock >= s.fromBlock && toBlock <= s.toBlock);
  assert(startSegIdx >= 0 && endSegIdx >= startSegIdx, `segments not found for ${fromBlock}..${toBlock}`);

  const startSeg = m.segments[startSegIdx]!;
  const endSeg = m.segments[endSegIdx]!;
  if (startSeg.fromBlock === fromBlock && endSeg.toBlock === toBlock) {
    let sumTx = 0n;
    for (let i = startSegIdx; i <= endSegIdx; i++) {
      sumTx += BigInt(m.segments[i]!.transactions);
    }
    return {
      chainId: 1,
      fromBlock,
      toBlock,
      firstTime: startSeg.firstTime,
      lastTime: endSeg.lastTime,
      headHash: endSeg.headHash,
      transactions: sumTx.toString(),
    };
  }

  // Sub-range splits inside segment boundaries: summarize overlapping shards directly via eth_mainnet_raw
  const res = await runParquetSqlQuery<{
    minBlock: number | string | null;
    maxBlock: number | string | null;
    headHash: string | null;
    transactions: string | number;
  }>({
    name: `resolve-window-${fromBlock}-${toBlock}`,
    storeUri,
    fromBlock,
    toBlock,
    manifest: m,
    colabConfig: options.colabConfig,
    sql: `
      SELECT
        MIN(block_number) AS minBlock,
        MAX(block_number) AS maxBlock,
        arg_max(block_hash, block_number) AS headHash,
        CAST(COUNT(*) AS VARCHAR) AS transactions
      FROM eth_mainnet_raw_window
    `,
  });

  const row = res.rows[0];
  const transactions = String(row?.transactions ?? "0");
  const emptyAtTo = m.empty.find((e) => e.block === toBlock);
  const headHash =
    emptyAtTo?.hash ??
    (toBlock === endSeg.toBlock ? endSeg.headHash : typeof row?.headHash === "string" ? row.headHash.toLowerCase() : null);
  assert(headHash && /^0x[0-9a-f]{64}$/.test(headHash), `unable to determine headHash at block ${toBlock} from Parquet store`);

  const firstTime = interpolateSegmentBlockTime(startSeg, fromBlock);
  const rawLastTime = interpolateSegmentBlockTime(endSeg, toBlock);
  const lastTime = fromBlock === toBlock ? firstTime : rawLastTime < firstTime ? firstTime : rawLastTime;

  return {
    chainId: 1,
    fromBlock,
    toBlock,
    firstTime,
    lastTime,
    headHash,
    transactions,
  };
}

export function assertAuthorizedBigQueryParquetSync(storeUri: string): void {
  assert(
    storeUri.startsWith("gs://"),
    `BIGQUERY_PROHIBITED: BigQuery queries are restricted exclusively to GCS Parquet source-data sync (gs://...), got "${storeUri}".`,
  );
  assert(
    process.env.MEV_ALLOW_BIGQUERY_PARQUET_SYNC === "1",
    `BIGQUERY_PROHIBITED: Direct BigQuery queries are disabled project-wide. To explicitly update the GCS Parquet source store (${storeUri}) via Colab source sync, set MEV_ALLOW_BIGQUERY_PARQUET_SYNC=1.`,
  );
}

function runBigQueryAdminApi(storeUri: string): (url: string, opts?: Record<string, any>) => Promise<any> {
  assertAuthorizedBigQueryParquetSync(storeUri);
  return async (url: string, { method = "GET", headers = {}, body, allowStatus } = {}) => {
    assertAuthorizedBigQueryParquetSync(storeUri);
    for (let attempt = 0; attempt < 4; attempt++) {
      const token = getGcsBearerToken(attempt > 0);
      const res = await fetch(url, {
        method,
        headers: { ...headers, Authorization: `Bearer ${token}` },
        body,
        signal: AbortSignal.timeout(60_000),
      });
      if (allowStatus && res.status === allowStatus) {
        await res.body?.cancel();
        return null;
      }
      if (res.ok) return res.json();
      const errJson = await res.json().catch(() => ({}));
      if (![401, 429, 500, 502, 503, 504].includes(res.status) || attempt === 3) {
        throw new Error(`BigQuery API ${res.status}: ${String(errJson?.error?.message ?? res.status).slice(0, 500)}`);
      }
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  };
}

/** Resolve an inclusive Asia/Shanghai date window strictly for authorized GCS Parquet source sync. */
export async function resolveBigQuerySyncWindowFromDays(options: {
  readonly storeUri?: string;
  readonly fromDay: string;
  readonly throughDay: string;
  readonly capBytes: bigint;
}): Promise<TraceWindow> {
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  assertAuthorizedBigQueryParquetSync(storeUri);
  const { fromDay, throughDay, capBytes } = options;
  const dayRe = /^\d{4}-\d\d-\d\d$/;
  assert(dayRe.test(fromDay) && dayRe.test(throughDay) && fromDay <= throughDay, "use inclusive YYYY-MM-DD dates (Asia/Shanghai)");
  const { checkTraceWindow, BASE, LOCATION, PROJECT } = await importRepoScript("selector-trace-store.mjs");
  const { decodeRow } = await importRepoScript("bigquery-table.mjs");
  const api = runBigQueryAdminApi(storeUri);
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
  const cap = capBytes < 16n * 2n ** 30n ? capBytes : 16n * 2n ** 30n;
  const jobId = `parquet_sync_days_${sha256(sql).slice(0, 16)}_${Date.now()}`;
  await api(`${BASE}/jobs`, {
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
  let row: Record<string, any> | undefined;
  for (;;) {
    const j = await api(`${BASE}/jobs/${jobId}?location=${LOCATION}`);
    if (j.status?.state === "DONE") {
      if (j.status?.errorResult) {
        throw new Error(`BigQuery sync window job ${jobId} failed: ${j.status.errorResult.message}`);
      }
      const res = await api(`${BASE}/queries/${jobId}?location=${LOCATION}&maxResults=10`);
      const rows = (res.rows ?? []).map((r: any) => decodeRow(res.schema?.fields ?? [], r));
      row = rows[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  assert(row, "date range returned no rows");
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

/** Sync ONLY newly mined canonical blocks `[manifest.window.toBlock + 1, targetWindow.toBlock]`
 * from `bigquery-public-data.crypto_ethereum` directly into a new ZSTD Parquet delta segment
 * in `gs://contract_yoyo/...` (scans ~15 GB/day -> covered by BigQuery's free 1 TiB/month tier). */
export async function syncParquetTraceStore(options: {
  readonly storeUri?: string;
  readonly targetWindow: TraceWindow;
  readonly maxBytes: bigint;
}): Promise<{
  readonly status: "unchanged" | "appended";
  readonly appendedSegments: readonly ParquetSegmentMeta[];
  readonly bytesBilled: string;
  readonly manifest: ParquetStoreManifest;
}> {
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  assert(storeUri.startsWith("gs://"), `syncParquetTraceStore requires a gs:// storeUri (got ${storeUri})`);
  const { checkTraceWindow, BASE, LOCATION, PROJECT } = await importRepoScript("selector-trace-store.mjs");
  const { renderSelectorTraceSourceSql } = await importRepoScript("selector-trace-source-sql.mjs");
  const { decodeRow } = await importRepoScript("bigquery-table.mjs");

  const targetWindow = checkTraceWindow(options.targetWindow) as TraceWindow;
  let manifest = await readParquetStoreManifest(storeUri);
  assert.equal(
    manifest.window.fromBlock,
    targetWindow.fromBlock,
    `Parquet store fromBlock (${manifest.window.fromBlock}) != target fromBlock (${targetWindow.fromBlock})`,
  );
  if (targetWindow.toBlock <= manifest.window.toBlock) {
    if (manifest.window.toBlock === targetWindow.toBlock) {
      assert.equal(manifest.window.headHash, targetWindow.headHash, "Parquet store headHash reorg mismatch");
    } else {
      const endSeg = manifest.segments.find((s) => s.toBlock === targetWindow.toBlock);
      if (endSeg) {
        assert.equal(endSeg.headHash, targetWindow.headHash, "Parquet store segment headHash reorg mismatch");
      }
    }
    return { status: "unchanged", appendedSegments: [], bytesBilled: "0", manifest };
  }

  const api = runBigQueryAdminApi(storeUri);
  const MAX_BLOCKS_PER_DELTA = 73_728;
  const appended: ParquetSegmentMeta[] = [];
  let totalBytesBilled = 0n;

  const runShortBqQuery = async (sql: string, label: string, cap: bigint) => {
    const jobId = `parquet_sync_${label}_${sha256(sql).slice(0, 16)}_${Date.now()}`;
    await api(`${BASE}/jobs`, {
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
      const j = await api(`${BASE}/jobs/${jobId}?location=${LOCATION}`);
      if (j.status?.state === "DONE") {
        if (j.status?.errorResult) {
          throw new Error(`BigQuery sync job ${jobId} failed: ${j.status.errorResult.message}`);
        }
        const billed = BigInt(String(j.statistics?.query?.totalBytesBilled ?? "0"));
        const res = await api(`${BASE}/queries/${jobId}?location=${LOCATION}&maxResults=1000`);
        const rows = (res.rows ?? []).map((r: any) => decodeRow(res.schema?.fields ?? [], r));
        return { jobId, billed, rows };
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  };

  await withColabA100AutoSession(async () => {
    while (manifest.window.toBlock < targetWindow.toBlock) {
      const lo = manifest.window.toBlock + 1;
      const hi = Math.min(targetWindow.toBlock, lo + MAX_BLOCKS_PER_DELTA - 1);

      const hdrSql = `WITH h AS (
      SELECT number AS block_number, LOWER(\`hash\`) AS block_hash, LOWER(parent_hash) AS parent_hash,
             timestamp AS block_time, transaction_count AS txs
      FROM \`bigquery-public-data.crypto_ethereum.blocks\`
      WHERE number BETWEEN ${lo} AND ${hi}
        AND timestamp >= TIMESTAMP('${manifest.window.lastTime}')
    )
    SELECT MIN(block_number) AS fromBlock,
           MAX(block_number) AS toBlock,
           COUNT(*) AS blockCount,
           ARRAY_AGG(parent_hash ORDER BY block_number ASC LIMIT 1)[SAFE_OFFSET(0)] AS firstParentHash,
           ARRAY_AGG(block_hash ORDER BY block_number DESC LIMIT 1)[SAFE_OFFSET(0)] AS headHash,
           FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E6SZ', MIN(block_time), 'UTC') AS firstTime,
           FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E6SZ', MAX(block_time), 'UTC') AS lastTime,
           CAST(SUM(txs) AS STRING) AS transactions,
           TO_JSON_STRING(ARRAY(SELECT AS STRUCT block_number AS block, block_hash AS \`hash\` FROM h WHERE txs = 0 ORDER BY block_number)) AS emptyJson
    FROM h`;
      const hdrRes = await runShortBqQuery(hdrSql, `hdr_${lo}_${hi}`, 16n * 2n ** 30n);
      totalBytesBilled += hdrRes.billed;
      const hr = hdrRes.rows[0];
      assert.equal(Number(hr.blockCount), hi - lo + 1, `missing block headers in ${lo}..${hi}`);
      assert.equal(
        hr.firstParentHash,
        manifest.window.headHash,
        `parent_hash continuity failed at block ${lo}: expected ${manifest.window.headHash}, got ${hr.firstParentHash}`,
      );
      const stepWin = checkTraceWindow({
        chainId: 1,
        fromBlock: Number(hr.fromBlock),
        toBlock: Number(hr.toBlock),
        firstTime: hr.firstTime,
        lastTime: hr.lastTime,
        headHash: hr.headHash,
        transactions: hr.transactions,
      }) as TraceWindow;
      if (hi === targetWindow.toBlock) {
        assert.equal(stepWin.headHash, targetWindow.headHash, "delta target headHash mismatch");
      }
      const deltaEmpty = JSON.parse(String(hr.emptyJson)) as Array<{ block: number; hash: string }>;

      const segId = `delta-${lo}-${hi}`;
      const segUriPrefix = joinUri(storeUri, segId);
      const rawSourceSql: string = renderSelectorTraceSourceSql({ window: stepWin });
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

      console.error(`  -> Exporting new canonical blocks ${lo}..${hi} (${stepWin.transactions} txs) -> ${segUriPrefix}/ ...`);
      const expRes = await runShortBqQuery(exportSql, `export_${lo}_${hi}`, options.maxBytes);
      totalBytesBilled += expRes.billed;

      const exportedShards = await gcsListParquetObjects(segUriPrefix);
      assert(exportedShards.length > 0, `no exported Parquet shards found under ${segUriPrefix}`);
      const shardsSql = formatParquetListSql(exportedShards);
      const colabIdxRes = await runColabA100DqlJob({
        payload: {
          kind: "sql",
          name: `parquet-index ${segId}`,
          shardUris: exportedShards,
          fromBlock: lo,
          toBlock: hi,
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
      const idxBytes = Buffer.from(JSON.stringify(idxEntries, null, 2) + "\n", "utf8");
      const exportedRows = idxEntries.reduce((acc, e) => acc + BigInt(e.rows), 0n);
      assert.equal(
        exportedRows.toString(),
        stepWin.transactions,
        `exported Parquet row count (${exportedRows}) != expected (${stepWin.transactions})`,
      );

      const indexUri = joinUri(segUriPrefix, "_shard-index.json");
      const indexSha256 = sha256(idxBytes);
      await writeStoreBytes(indexUri, idxBytes);

      const newSeg: ParquetSegmentMeta = {
        id: segId,
        uriPrefix: segUriPrefix,
        indexUri,
        indexSha256,
        fromBlock: lo,
        toBlock: hi,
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
      appended.push(newSeg);

      const updatedWindow: TraceWindow = {
        chainId: 1,
        fromBlock: manifest.window.fromBlock,
        toBlock: hi,
        firstTime: manifest.window.firstTime,
        lastTime: stepWin.lastTime,
        headHash: stepWin.headHash,
        transactions: (BigInt(manifest.window.transactions) + BigInt(stepWin.transactions)).toString(),
      };
      const updatedManifest: ParquetStoreManifest = {
        ...manifest,
        window: updatedWindow,
        empty: [...manifest.empty, ...deltaEmpty].sort((a, b) => a.block - b.block),
        segments: [...manifest.segments, newSeg],
        updatedAt: new Date().toISOString().replace("Z", "000Z"),
      };
      await writeStoreBytes(joinUri(storeUri, "manifest.json"), JSON.stringify(updatedManifest, null, 2) + "\n");
      manifest = updatedManifest;

      if (process.env.MEV_GDRIVE_SYNC_DEST) {
        console.error(`  -> Syncing ${segId} and manifest.json to Google Drive (${process.env.MEV_GDRIVE_SYNC_DEST})...`);
        const rc = spawnSync(
          "rclone",
          ["copy", segUriPrefix, joinUri(process.env.MEV_GDRIVE_SYNC_DEST, segId)],
          { encoding: "utf8" },
        );
        if (rc.status !== 0) {
          console.error(`  [warn] rclone Google Drive sync returned ${rc.status}: ${rc.stderr}`);
        }
      }
    }
  });

  return {
    status: "appended",
    appendedSegments: appended,
    bytesBilled: totalBytesBilled.toString(),
    manifest,
  };
}

/**
 * Sync newly mined canonical blocks `[manifest.window.toBlock + 1, targetToBlock]`
 * from `bigquery-public-data.crypto_ethereum` into the GCS Parquet trace store
 * (strictly gated behind `MEV_ALLOW_BIGQUERY_PARQUET_SYNC=1` + `gs://`).
 */
export async function syncParquetTraceStoreThroughBlock(options: {
  readonly storeUri?: string;
  readonly targetToBlock: number;
  readonly maxBytes?: bigint;
}): Promise<{
  readonly status: "unchanged" | "appended";
  readonly appendedSegments: readonly ParquetSegmentMeta[];
  readonly bytesBilled: string;
  readonly manifest: ParquetStoreManifest;
}> {
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  assertAuthorizedBigQueryParquetSync(storeUri);
  assert(
    Number.isSafeInteger(options.targetToBlock) && options.targetToBlock > 0,
    `invalid targetToBlock: ${options.targetToBlock}`,
  );
  const manifest = await readParquetStoreManifest(storeUri);
  if (options.targetToBlock <= manifest.window.toBlock) {
    return { status: "unchanged", appendedSegments: [], bytesBilled: "0", manifest };
  }

  const { checkTraceWindow, BASE, LOCATION, PROJECT } = await importRepoScript("selector-trace-store.mjs");
  const { decodeRow } = await importRepoScript("bigquery-table.mjs");
  const api = runBigQueryAdminApi(storeUri);
  const lo = manifest.window.toBlock + 1;
  const hi = options.targetToBlock;
  const hdrSql = `WITH h AS (
    SELECT number AS block_number, LOWER(\`hash\`) AS block_hash, LOWER(parent_hash) AS parent_hash,
           timestamp AS block_time, transaction_count AS txs
    FROM \`bigquery-public-data.crypto_ethereum.blocks\`
    WHERE number BETWEEN ${lo} AND ${hi}
      AND timestamp >= TIMESTAMP('${manifest.window.lastTime}')
  )
  SELECT MIN(block_number) AS fromBlock,
         MAX(block_number) AS toBlock,
         COUNT(*) AS blockCount,
         ARRAY_AGG(parent_hash ORDER BY block_number ASC LIMIT 1)[SAFE_OFFSET(0)] AS firstParentHash,
         ARRAY_AGG(block_hash ORDER BY block_number DESC LIMIT 1)[SAFE_OFFSET(0)] AS headHash,
         FORMAT_TIMESTAMP('%Y-%m-%dT%H:%M:%E6SZ', MAX(block_time), 'UTC') AS lastTime,
         CAST(SUM(txs) AS STRING) AS transactions
  FROM h`;
  const jobId = `parquet_sync_target_${lo}_${hi}_${Date.now()}`;
  await api(`${BASE}/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jobReference: { projectId: PROJECT, location: LOCATION, jobId },
      configuration: {
        query: {
          query: hdrSql,
          useLegacySql: false,
          maximumBytesBilled: String(16n * 2n ** 30n),
        },
      },
    }),
  });
  let row: Record<string, any> | undefined;
  let hdrBilled = 0n;
  for (;;) {
    const j = await api(`${BASE}/jobs/${jobId}?location=${LOCATION}`);
    if (j.status?.state === "DONE") {
      if (j.status?.errorResult) {
        throw new Error(`BigQuery target header job ${jobId} failed: ${j.status.errorResult.message}`);
      }
      hdrBilled = BigInt(String(j.statistics?.query?.totalBytesBilled ?? "0"));
      const res = await api(`${BASE}/queries/${jobId}?location=${LOCATION}&maxResults=10`);
      const rows = (res.rows ?? []).map((r: any) => decodeRow(res.schema?.fields ?? [], r));
      row = rows[0];
      break;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  assert(
    row && Number(row.blockCount) === hi - lo + 1,
    `missing canonical block headers in bigquery-public-data.crypto_ethereum.blocks for ${lo}..${hi} (got ${row?.blockCount ?? 0} of ${hi - lo + 1})`,
  );
  assert.equal(
    row.firstParentHash,
    manifest.window.headHash,
    `parent_hash continuity failed at block ${lo}: expected ${manifest.window.headHash}, got ${row.firstParentHash}`,
  );
  const targetWindow = checkTraceWindow({
    chainId: 1,
    fromBlock: manifest.window.fromBlock,
    toBlock: hi,
    firstTime: manifest.window.firstTime,
    lastTime: row.lastTime,
    headHash: row.headHash,
    transactions: (BigInt(manifest.window.transactions) + BigInt(row.transactions)).toString(),
  }) as TraceWindow;

  const synced = await syncParquetTraceStore({
    storeUri,
    targetWindow,
    maxBytes: options.maxBytes ?? 64n * 2n ** 30n,
  });
  return {
    ...synced,
    bytesBilled: (hdrBilled + BigInt(synced.bytesBilled)).toString(),
  };
}

function splitTopLevelSqlArgs(exprList: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let caseDepth = 0;
  let inSingle = false;
  let start = 0;

  for (let i = 0; i < exprList.length; i++) {
    const c = exprList[i]!;
    if (inSingle) {
      if (c === "'") {
        if (exprList[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (c === "'") {
      inSingle = true;
      continue;
    }
    if (c === "(") {
      depth++;
      continue;
    }
    if (c === ")") {
      depth--;
      continue;
    }
    if (depth === 0) {
      if (exprList.slice(i, i + 4) === "CASE" && /\W/.test(exprList[i - 1] ?? " ") && /\s/.test(exprList[i + 4] ?? " ")) {
        caseDepth++;
      } else if (exprList.slice(i, i + 3) === "END" && /\s/.test(exprList[i - 1] ?? " ") && /[\s,]/.test(exprList[i + 3] ?? " ")) {
        if (caseDepth > 0) caseDepth--;
      } else if (c === "," && caseDepth === 0) {
        out.push(exprList.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  const tail = exprList.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

export interface CompileEdgeDuckDbPlanOptions {
  readonly extraAllowedLogTopics?: readonly string[];
  readonly discoveryOnlyFrames?: boolean;
  readonly trimOuterV4UnlockInput?: boolean;
}

export function compileEdgeDuckDbPlan(
  augmentedEdgeSql: string,
  options: CompileEdgeDuckDbPlanOptions = {},
): {
  readonly udfBody: string;
  readonly frameStructDuckSql: string;
  readonly logStructDuckSql: string;
  readonly allowedDiscoveryTopics: readonly string[];
  readonly hasExecutionParams: boolean;
  readonly hasHookData: boolean;
} {
  const udfMatch = /LANGUAGE js AS r'''\n([\s\S]*?)\n''';/.exec(augmentedEdgeSql);
  assert(udfMatch?.[1], "failed to extract traceFlows LANGUAGE js body from SQL");
  const udfBody = udfMatch[1];

  const sigMatch = /CREATE TEMP FUNCTION traceFlows\(\s*frames ARRAY<STRUCT<([^>]+)>>/.exec(augmentedEdgeSql);
  assert(sigMatch?.[1], "failed to extract traceFlows frames signature");
  const frameFieldDefs = sigMatch[1].split(",").map((s) => s.trim().split(/\s+/)[0]!);

  const traceSelectMatch = /ARRAY\(SELECT AS STRUCT ([\s\S]*?)\n\s*FROM UNNEST\(t\.traces\) f WITH OFFSET AS ord ORDER BY ord\)/.exec(
    augmentedEdgeSql,
  );
  assert(traceSelectMatch?.[1], "failed to extract traces SELECT AS STRUCT projection");
  let exprs = splitTopLevelSqlArgs(traceSelectMatch[1]);
  assert.equal(
    exprs.length,
    frameFieldDefs.length,
    `traceFlows frame field count (${frameFieldDefs.length}) != SELECT AS STRUCT expression count (${exprs.length})`,
  );

  if (options.trimOuterV4UnlockInput) {
    exprs = exprs.map((e) =>
      e.replace(
        "AND LENGTH(f.input)<=131074,f.input,NULL)",
        "AND LENGTH(f.input)<=131074,IF(LEFT(f.input,10)='0x48c89491','0x48c89491',f.input),NULL)",
      ),
    );
  }
  if (options.discoveryOnlyFrames) {
    const inputIdx = frameFieldDefs.indexOf("input");
    const outputIdx = frameFieldDefs.indexOf("output");
    assert(
      inputIdx >= 0 &&
        outputIdx >= 0 &&
        frameFieldDefs.includes("discoveryInput") &&
        frameFieldDefs.includes("discoveryOutput"),
      "discoveryOnlyFrames requires discoveryInput/discoveryOutput in traceFlows signature",
    );
    exprs[inputIdx] = "LEFT(f.input, 10)";
    exprs[outputIdx] = "NULL";
  }

  const structPairs = frameFieldDefs.map((fieldName, idx) => {
    const duckExpr = exprs[idx]!.replace(/\bf\./g, "_f.");
    return `'${fieldName}': ${duckExpr}`;
  });
  const frameStructDuckSql = `{ ${structPairs.join(", ")} }`;

  const topicsMatch = /LOWER\(l\.topics\[SAFE_OFFSET\(0\)\]\) IN \(([^)]+)\)/.exec(augmentedEdgeSql);
  assert(topicsMatch?.[1], "failed to extract log topics filter from SQL");
  const allowedDiscoveryTopics = topicsMatch[1]
    .split(",")
    .map((s) => s.trim().replace(/^'|'$/g, "").toLowerCase())
    .filter(Boolean);
  const topicsIn =
    options.extraAllowedLogTopics && options.extraAllowedLogTopics.length > 0
      ? [...new Set([...allowedDiscoveryTopics, ...options.extraAllowedLogTopics.map((t) => t.toLowerCase())])]
          .map((t) => `'${t}'`)
          .join(",")
      : topicsMatch[1];
  const keepCond = `coalesce(lower(_l.topics[1]) IN (${topicsIn}), false)`;
  const logStructDuckSql = `{ 'idx': _l.log_index::DOUBLE, 'emitter': _l.log_address, 'topics': IF(${keepCond}, _l.topics, []::VARCHAR[]), 'data': IF(${keepCond}, _l.data, NULL) }`;

  const hasExecutionParams = frameFieldDefs.includes("paramInput");
  const hasHookData = /\bAS hookDataState\b|\bAS hookData\b/.test(augmentedEdgeSql);

  return {
    udfBody,
    frameStructDuckSql,
    logStructDuckSql,
    allowedDiscoveryTopics,
    hasExecutionParams,
    hasHookData,
  };
}

let httpfsVerifiedForUser = false;

function ensureDuckDbHttpfs(duckdbBin: string): void {
  if (httpfsVerifiedForUser) return;
  const chk = spawnSync(duckdbBin, ["-c", "INSTALL httpfs; LOAD httpfs;"], { encoding: "utf8" });
  assert.equal(chk.status, 0, `Failed to install/load DuckDB httpfs extension: ${chk.stderr}`);
  httpfsVerifiedForUser = true;
}

export function buildDuckDbPreamble(
  shardUris: readonly string[],
  threads = 2,
  options: { readonly remoteSecretPlaceholder?: boolean } = {},
): string {
  const duckdbThreads = Math.max(1, Math.floor(threads));
  const settings =
    `SET threads = ${duckdbThreads};\n` +
    `SET preserve_insertion_order = false;\n` +
    `SET enable_external_file_cache = false;\n`;
  const needsGcs = shardUris.some((u) => u.startsWith("gs://"));
  if (!needsGcs) {
    return settings;
  }
  if (options.remoteSecretPlaceholder) {
    return `LOAD httpfs;\n${settings}${GCS_SECRET_PLACEHOLDER}\n`;
  }
  ensureDuckDbHttpfs(resolveDuckDbBin());
  const tok = getGcsBearerToken().replaceAll("'", "''");
  return `LOAD httpfs;\n${settings}CREATE SECRET gcs_tok (TYPE GCS, BEARER_TOKEN '${tok}');\n`;
}

function formatParquetListSql(shardUris: readonly string[]): string {
  return "[" + shardUris.map((u) => `'${u.replaceAll("'", "''")}'`).join(",") + "]";
}

export function buildStreamingParquetSelectSql(options: {
  readonly shardUris: readonly string[];
  readonly selectBodySql: string;
  readonly whereSql: string;
  readonly threads?: number;
  readonly filesPerStatement?: number;
  readonly remoteSecretPlaceholder?: boolean;
}): string {
  const needsGcs = options.shardUris.some((u) => u.startsWith("gs://"));
  const preamble = buildDuckDbPreamble(options.shardUris, options.threads ?? (needsGcs ? 4 : 2), {
    remoteSecretPlaceholder: options.remoteSecretPlaceholder,
  });
  const defaultFilesPerStmt = options.remoteSecretPlaceholder ? 2 : needsGcs ? 2 : 16;
  const filesPerStmt = Math.max(1, Math.floor(options.filesPerStatement ?? defaultFilesPerStmt));
  const stmts: string[] = [];
  for (let i = 0; i < options.shardUris.length; i += filesPerStmt) {
    const chunk = options.shardUris.slice(i, i + filesPerStmt);
    stmts.push(
      `SELECT\n${options.selectBodySql}\nFROM read_parquet(${formatParquetListSql(chunk)})\nWHERE ${options.whereSql};`,
    );
  }
  return `${preamble}${stmts.join("\n")}\n`;
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    out.push(items.slice(i, i + chunkSize));
  }
  return out;
}

export async function runWorkerPool<TTask extends Record<string, unknown>, TResult>(options: {
  readonly workerPath?: string;
  readonly workerExecArgv?: readonly string[];
  readonly workerInit: Record<string, unknown>;
  readonly tasks: readonly TTask[];
  readonly concurrency: number;
  readonly label: string;
  readonly maxAttempts?: number;
  readonly prepareTask?: (task: TTask, isRetry: boolean) => TTask;
  readonly onResult: (res: TResult, task: TTask, completed: number, total: number) => Promise<void> | void;
}): Promise<void> {
  if (options.tasks.length === 0) return;
  for (const t of options.tasks) {
    assert(
      !(typeof t.duckdbSql === "string" && t.duckdbSql.includes("gs://")),
      "runWorkerPool is restricted to local fixture stores; gs:// Parquet scans must run on Colab A100",
    );
  }
  const workerCount = Math.min(Math.max(1, options.concurrency), options.tasks.length);
  const duckdbBin = resolveDuckDbBin();
  const targetWorkerPath = options.workerPath ?? workerScriptPath;
  const isCustomWorker = targetWorkerPath !== workerScriptPath;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);

  const workers: Worker[] = [];
  for (let i = 0; i < workerCount; i++) {
    workers.push(
      new Worker(targetWorkerPath, {
        execArgv: [...(options.workerExecArgv ?? [])],
        workerData: {
          ...options.workerInit,
          ...(isCustomWorker ? { __isCustomParquetWorker: true } : { __isParquetTraceWorker: true }),
          duckdbBin,
        },
      }),
    );
  }

  let nextIdx = 0;
  let completed = 0;
  const total = options.tasks.length;
  const taskState = options.tasks.slice();
  const attempts = new Map<number, number>();

  try {
    await Promise.all(
      workers.map(
        (w) =>
          new Promise<void>((resolve, reject) => {
            const dispatchNext = () => {
              if (nextIdx >= total) {
                resolve();
                return;
              }
              const idx = nextIdx++;
              attempts.set(idx, 1);
              try {
                const payload = options.prepareTask ? options.prepareTask(taskState[idx]!, false) : taskState[idx]!;
                assert(
                  !(typeof payload.duckdbSql === "string" && payload.duckdbSql.includes("gs://")),
                  "runWorkerPool cannot run gs:// queries locally; dispatch to Colab A100 instead",
                );
                taskState[idx] = payload;
                w.postMessage({ ...payload, taskId: idx });
              } catch (err) {
                reject(err);
              }
            };

            w.on("message", async (msg: { taskId: number; ok: boolean; result?: TResult; error?: string }) => {
              if (!msg.ok) {
                const tries = attempts.get(msg.taskId) ?? 1;
                if (tries < maxAttempts) {
                  attempts.set(msg.taskId, tries + 1);
                  console.error(
                    `    [${options.label}] batch ${msg.taskId} retry ${tries + 1}/${maxAttempts}: ${String(msg.error).split("\n")[0]}`,
                  );
                  try {
                    const base = options.tasks[msg.taskId]!;
                    const refreshed = options.prepareTask ? options.prepareTask(base, true) : base;
                    taskState[msg.taskId] = refreshed;
                    w.postMessage({ ...refreshed, taskId: msg.taskId });
                  } catch (err) {
                    reject(err);
                  }
                  return;
                }
                reject(new Error(`Parquet worker failed on ${options.label}: ${msg.error}`));
                return;
              }
              completed++;
              if (completed === total || completed % Math.max(1, Math.ceil(total / 10)) === 0) {
                console.error(`    [${options.label}] ${completed}/${total} shard batches complete`);
              }
              try {
                await options.onResult(msg.result!, taskState[msg.taskId]!, completed, total);
              } catch (err) {
                reject(err);
                return;
              }
              dispatchNext();
            });
            w.on("error", reject);
            dispatchNext();
          }),
      ),
    );
  } finally {
    await Promise.all(
      workers.map(
        (w) =>
          new Promise<void>((resolve) => {
            w.once("exit", () => resolve());
            w.postMessage({ type: "shutdown" });
            setTimeout(() => w.terminate().then(() => resolve(), () => resolve()), 1000).unref();
          }),
      ),
    );
  }
}

export async function runParquetSqlQuery<TRow = Record<string, unknown>>(options: {
  readonly name?: string;
  readonly storeUri?: string;
  readonly fromBlock: number;
  readonly toBlock: number;
  readonly sql: string;
  readonly manifest?: ParquetStoreManifest;
  readonly colabConfig?: Partial<ColabRunnerConfig>;
}): Promise<{
  readonly rows: TRow[];
  readonly shardCount: number;
  readonly elapsedMs: number;
  readonly colabSession?: ColabSessionReceipt;
}> {
  const t0 = Date.now();
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  assertAllowedParquetStoreUri(storeUri);
  const shardUris = await selectOverlappingShardUris(storeUri, options.fromBlock, options.toBlock, options.manifest);

  if (isCloudParquetStoreUri(storeUri)) {
    const colabRes = await runColabA100DqlJob({
      payload: {
        kind: "sql",
        name: options.name ?? `sql ${options.fromBlock}..${options.toBlock}`,
        shardUris,
        fromBlock: options.fromBlock,
        toBlock: options.toBlock,
        sql: options.sql,
      },
      getGcsToken: (force) => getGcsBearerToken(force),
      config: options.colabConfig,
    });
    const rows: TRow[] = [];
    for (const st of colabRes.stages) {
      for (const r of st.rows ?? []) {
        rows.push(r as TRow);
      }
    }
    return {
      rows,
      shardCount: shardUris.length,
      elapsedMs: Date.now() - t0,
      colabSession: colabRes.colabSession,
    };
  }

  // Local test fixture store
  const rows: TRow[] = [];
  if (shardUris.length === 0) {
    return { rows, shardCount: 0, elapsedMs: Date.now() - t0 };
  }
  const preamble = buildDuckDbPreamble(shardUris, Math.max(1, Math.min(4, os.cpus().length)));
  const userSql = options.sql.trim().replace(/;+\s*$/, "");
  const fullSql =
    `${preamble}` +
    `CREATE OR REPLACE TEMP VIEW eth_mainnet_raw AS SELECT * FROM read_parquet(${formatParquetListSql(shardUris)});\n` +
    `CREATE OR REPLACE TEMP VIEW eth_mainnet_raw_window AS SELECT * FROM eth_mainnet_raw WHERE block_number BETWEEN ${options.fromBlock} AND ${options.toBlock};\n` +
    `${userSql};\n`;
  await streamDuckDbJsonLines(resolveDuckDbBin(), fullSql, (row) => {
    rows.push(row as TRow);
  });
  return {
    rows,
    shardCount: shardUris.length,
    elapsedMs: Date.now() - t0,
  };
}

export type ParquetDqlJobSpec<TBatch, TFinal> =
  | {
      readonly kind: "sql";
      readonly name: string;
      readonly storeUri?: string;
      readonly fromBlock: number;
      readonly toBlock: number;
      readonly sql: string;
      readonly reduceRows: (rows: readonly Record<string, unknown>[]) => TFinal;
      readonly manifest?: ParquetStoreManifest;
      readonly colabConfig?: Partial<ColabRunnerConfig>;
    }
  | {
      readonly kind: "trace-map-reduce";
      readonly name: string;
      readonly storeUri?: string;
      readonly fromBlock: number;
      readonly toBlock: number;
      readonly selectBodySql: string;
      readonly whereSql: string;
      readonly initStateBody?: string;
      readonly mapRowBody: string;
      readonly finalizeBatchBody?: string;
      readonly workerInit?: Record<string, unknown>;
      readonly shardsPerBatch?: number;
      readonly duckdbThreads?: number;
      readonly filesPerStatement?: number;
      readonly concurrency?: number;
      readonly initialValue: () => TFinal;
      readonly reduceBatch: (acc: TFinal, batchResult: TBatch) => TFinal;
      readonly manifest?: ParquetStoreManifest;
      readonly colabConfig?: Partial<ColabRunnerConfig>;
    };

export async function runParquetDqlJob<TBatch, TFinal>(
  spec: ParquetDqlJobSpec<TBatch, TFinal>,
): Promise<{
  readonly result: TFinal;
  readonly shardCount: number;
  readonly elapsedMs: number;
  readonly colabSession?: ColabSessionReceipt;
}> {
  if (spec.kind === "sql") {
    const res = await runParquetSqlQuery({
      name: spec.name,
      storeUri: spec.storeUri,
      fromBlock: spec.fromBlock,
      toBlock: spec.toBlock,
      sql: spec.sql,
      manifest: spec.manifest,
      colabConfig: spec.colabConfig,
    });
    return {
      result: spec.reduceRows(res.rows),
      shardCount: res.shardCount,
      elapsedMs: res.elapsedMs,
      ...(res.colabSession ? { colabSession: res.colabSession } : {}),
    };
  }

  const t0 = Date.now();
  const storeUri = spec.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  assertAllowedParquetStoreUri(storeUri);
  const isCloud = isCloudParquetStoreUri(storeUri);
  const shardUris = await selectOverlappingShardUris(storeUri, spec.fromBlock, spec.toBlock, spec.manifest);
  const shardBatches = chunkArray(shardUris, spec.shardsPerBatch ?? (isCloud ? 64 : 16));
  const workerInit = {
    ...(spec.workerInit ?? {}),
    ...(spec.initStateBody ? { initStateBody: spec.initStateBody } : {}),
    mapRowBody: spec.mapRowBody,
    ...(spec.finalizeBatchBody ? { finalizeBatchBody: spec.finalizeBatchBody } : {}),
  };

  let acc = spec.initialValue();

  if (isCloud) {
    const tasks = shardBatches.map((batch, idx) => ({
      batchId: idx,
      mode: "custom_js_map",
      duckdbSql: buildStreamingParquetSelectSql({
        shardUris: batch,
        selectBodySql: spec.selectBodySql,
        whereSql: spec.whereSql,
        threads: spec.duckdbThreads ?? 4,
        filesPerStatement: spec.filesPerStatement ?? 64,
        remoteSecretPlaceholder: true,
      }),
    }));
    const colabRes = await runColabA100DqlJob({
      payload: {
        kind: "worker-batches",
        name: spec.name,
        workerInit,
        tasks,
        ...(spec.concurrency !== undefined ? { concurrency: spec.concurrency } : {}),
      },
      getGcsToken: (force) => getGcsBearerToken(force),
      config: spec.colabConfig,
    });
    for (const st of colabRes.stages) {
      for (const item of st.results ?? []) {
        const res = item as { batchResult: TBatch };
        acc = spec.reduceBatch(acc, res.batchResult);
      }
    }
    return {
      result: acc,
      shardCount: shardUris.length,
      elapsedMs: Date.now() - t0,
      colabSession: colabRes.colabSession,
    };
  }

  const tasks = shardBatches.map((batch, idx) => ({
    batchId: idx,
    mode: "custom_js_map",
    duckdbSql: buildStreamingParquetSelectSql({
      shardUris: batch,
      selectBodySql: spec.selectBodySql,
      whereSql: spec.whereSql,
      threads: spec.duckdbThreads ?? 2,
      filesPerStatement: spec.filesPerStatement,
    }),
  }));

  await runWorkerPool<{ batchId: number; mode: string; duckdbSql: string }, { batchResult: TBatch }>({
    workerInit,
    tasks,
    concurrency: spec.concurrency ?? Math.max(1, os.cpus().length),
    label: spec.name,
    onResult: (res) => {
      acc = spec.reduceBatch(acc, res.batchResult);
    },
  });

  return {
    result: acc,
    shardCount: shardUris.length,
    elapsedMs: Date.now() - t0,
  };
}

export interface ParquetCustomBatchQuery {
  readonly selectBodySql: string;
  readonly whereSql: string;
}

export async function runParquetCustomScan<TBatchResult>(options: {
  readonly storeUri?: string;
  readonly winFrom: number;
  readonly winTo: number;
  readonly maxShards?: number;
  readonly shardsPerBatch?: number;
  readonly concurrency?: number;
  readonly duckdbThreads?: number;
  readonly filesPerStatement?: number;
  readonly workerPath: string;
  readonly workerExecArgv?: readonly string[];
  readonly workerInit: Record<string, unknown>;
  readonly buildQuery: ParquetCustomBatchQuery | ((shardUris: readonly string[], batchId: number) => ParquetCustomBatchQuery);
  readonly completedBatchIds?: ReadonlySet<number>;
  readonly label?: string;
  readonly colabConfig?: Partial<ColabRunnerConfig>;
  readonly onBatchDone: (
    batchId: number,
    result: TBatchResult,
    completedCount: number,
    totalBatches: number,
  ) => Promise<void> | void;
}): Promise<{
  readonly shardCount: number;
  readonly totalBatches: number;
  readonly elapsedMs: number;
  readonly colabSession?: ColabSessionReceipt;
}> {
  const t0 = Date.now();
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  assertAllowedParquetStoreUri(storeUri);
  const isCloud = isCloudParquetStoreUri(storeUri);
  const allUris = await selectOverlappingShardUris(storeUri, options.winFrom, options.winTo);
  const selectedUris = options.maxShards !== undefined ? allUris.slice(0, options.maxShards) : allUris;
  const shardsPerBatch = options.shardsPerBatch ?? 64;
  const shardBatches = chunkArray(selectedUris, shardsPerBatch);
  const totalBatches = shardBatches.length;
  const completedSet = options.completedBatchIds ?? new Set<number>();
  const concurrency = options.concurrency ?? (isCloud ? 4 : Math.max(1, os.cpus().length));
  const duckdbThreads = options.duckdbThreads ?? (isCloud ? 4 : 2);
  const label = options.label ?? `parquet-custom ${options.winFrom}..${options.winTo}`;

  const pendingBatches = shardBatches
    .map((uris, batchId) => ({ batchId, uris }))
    .filter((b) => !completedSet.has(b.batchId));

  let colabSession: ColabSessionReceipt | undefined;
  let priorCount = completedSet.size;

  if (pendingBatches.length > 0) {
    if (isCloud) {
      const tasks = pendingBatches.map((b) => {
        const q = typeof options.buildQuery === "function" ? options.buildQuery(b.uris, b.batchId) : options.buildQuery;
        return {
          batchId: b.batchId,
          duckdbSql: buildStreamingParquetSelectSql({
            shardUris: b.uris,
            selectBodySql: q.selectBodySql,
            whereSql: q.whereSql,
            threads: duckdbThreads,
            filesPerStatement: options.filesPerStatement ?? 64,
            remoteSecretPlaceholder: true,
          }),
          ...(typeof options.workerInit.mode === "string" ? { mode: options.workerInit.mode } : {}),
        };
      });
      const colabRes = await runColabA100DqlJob({
        payload: {
          kind: "worker-batches",
          name: label,
          workerInit: options.workerInit,
          tasks,
          concurrency,
        },
        getGcsToken: (force) => getGcsBearerToken(force),
        config: options.colabConfig,
      });
      colabSession = colabRes.colabSession;
      let idx = 0;
      for (const st of colabRes.stages) {
        for (const res of st.results ?? []) {
          const b = pendingBatches[idx++]!;
          priorCount += 1;
          await options.onBatchDone(b.batchId, res as TBatchResult, priorCount, totalBatches);
        }
      }
    } else {
      console.error(
        `    [${label}] scanning ${selectedUris.length} local shards (${totalBatches} batches, ${pendingBatches.length} pending, concurrency=${Math.min(Math.max(1, concurrency), Math.max(1, pendingBatches.length))}, threads=${duckdbThreads})`,
      );
      await runWorkerPool<
        { batchId: number; uris: readonly string[]; duckdbSql?: string },
        TBatchResult
      >({
        workerPath: options.workerPath,
        workerExecArgv: options.workerExecArgv,
        workerInit: options.workerInit,
        tasks: pendingBatches.map((b) => ({ batchId: b.batchId, uris: b.uris })),
        concurrency,
        label,
        prepareTask: (task) => {
          const q = typeof options.buildQuery === "function" ? options.buildQuery(task.uris, task.batchId) : options.buildQuery;
          return {
            ...task,
            ...(typeof options.workerInit.mode === "string" ? { mode: options.workerInit.mode } : {}),
            duckdbSql: buildStreamingParquetSelectSql({
              shardUris: task.uris,
              selectBodySql: q.selectBodySql,
              whereSql: q.whereSql,
              threads: duckdbThreads,
              filesPerStatement: options.filesPerStatement,
            }),
          };
        },
        onResult: async (res, task) => {
          priorCount += 1;
          await options.onBatchDone(task.batchId, res, priorCount, totalBatches);
        },
      });
    }
  }

  return {
    shardCount: selectedUris.length,
    totalBatches,
    elapsedMs: Date.now() - t0,
    ...(colabSession ? { colabSession } : {}),
  };
}

export interface ParquetSegmentBatchContext {
  readonly segment: ParquetSegmentMeta;
  readonly localFrom: number;
  readonly localTo: number;
  readonly segBatchIdx: number;
  readonly globalBatchIdx: number;
  readonly shardUris: readonly string[];
}

/**
 * Shared segment-aligned Parquet scheduler driving pluggable workloads
 * (Edge Discovery + Census, Funding, Price-Update TouchBindings, Singleton Topic Audits).
 * Batches and Colab stages strictly align to `manifest.segments` boundaries (`segment.indexSha256`)
 * so appending delta segments reuses 100% of cached prior segment stages without cross-segment invalidation.
 */
export async function runParquetSegmentSchedule<
  TCloudTask extends Record<string, unknown>,
  TLocalTask extends Record<string, unknown>,
  TBatchResult,
>(options: {
  readonly storeUri?: string;
  readonly winFrom: number;
  readonly winTo: number;
  readonly manifest?: ParquetStoreManifest;
  readonly workloadKey: string;
  readonly label: string;
  readonly shardsPerBatch: number;
  readonly stageBatchLimit?: number;
  readonly concurrency?: number;
  readonly colabConfig?: Partial<ColabRunnerConfig>;
  readonly workerPath?: string;
  readonly workerExecArgv?: readonly string[];
  readonly workerInit: Record<string, unknown>;
  readonly localCacheDir?: string | null;
  readonly buildCloudTask: (ctx: ParquetSegmentBatchContext) => TCloudTask;
  readonly buildLocalTask: (ctx: ParquetSegmentBatchContext) => TLocalTask;
  readonly prepareLocalTask?: (task: TLocalTask, isRetry: boolean) => TLocalTask;
  readonly onBatchResult: (res: TBatchResult) => Promise<void> | void;
}): Promise<{
  readonly shardCount: number;
  readonly totalBatches: number;
  readonly cachedBatches: number;
  readonly elapsedMs: number;
  readonly colabSession?: ColabSessionReceipt;
}> {
  const t0 = Date.now();
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  assertAllowedParquetStoreUri(storeUri);
  const isCloud = isCloudParquetStoreUri(storeUri);
  const plan = await selectOverlappingSegmentPlans(
    storeUri,
    options.winFrom,
    options.winTo,
    options.shardsPerBatch,
    options.manifest,
  );
  const totalBatches = plan.segments.reduce((acc, s) => acc + s.shardBatches.length, 0);
  if (totalBatches === 0) {
    return { shardCount: 0, totalBatches: 0, cachedBatches: 0, elapsedMs: Date.now() - t0 };
  }

  let colabSession: ColabSessionReceipt | undefined;
  let cachedBatches = 0;

  if (isCloud) {
    const stageLimit = Math.max(1, options.stageBatchLimit ?? (totalBatches >= 64 ? 32 : 16));
    const allCloudTasks: TCloudTask[] = [];
    const stageGroups: Array<{ readonly cacheKey: string; readonly tasks: readonly Record<string, unknown>[] }> = [];
    let globalBatchIdx = 0;

    for (const segPlan of plan.segments) {
      const segCloudTasks: TCloudTask[] = segPlan.shardBatches.map((shardUris, segBatchIdx) =>
        options.buildCloudTask({
          segment: segPlan.segment,
          localFrom: segPlan.localFrom,
          localTo: segPlan.localTo,
          segBatchIdx,
          globalBatchIdx: globalBatchIdx++,
          shardUris,
        }),
      );
      allCloudTasks.push(...segCloudTasks);
      const stageChunks = chunkArray(segCloudTasks, stageLimit);
      for (let segStageIdx = 0; segStageIdx < stageChunks.length; segStageIdx++) {
        const cacheKey = `${options.workloadKey}/${segPlan.segment.id}_st${segStageIdx}_${segPlan.segment.indexSha256.slice(0, 16)}_${segPlan.localFrom}_${segPlan.localTo}_b${options.shardsPerBatch}_l${stageLimit}`;
        stageGroups.push({
          cacheKey,
          tasks: stageChunks[segStageIdx]!,
        });
      }
    }

    const colabRes = await runColabA100DqlJob({
      payload: {
        kind: "worker-batches",
        name: options.label,
        workerInit: options.workerInit,
        tasks: allCloudTasks,
        stageGroups,
        stageBatchLimit: stageLimit,
        ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
      },
      getGcsToken: (force) => getGcsBearerToken(force),
      config: options.colabConfig,
      onStageResult: (_stageIdx, st) => {
        for (const r of st.results ?? []) {
          void options.onBatchResult(r as TBatchResult);
        }
      },
    });
    colabSession = colabRes.colabSession;
  } else {
    const localCacheBase =
      options.localCacheDir !== undefined
        ? options.localCacheDir
        : process.env.MEV_PARQUET_LOCAL_SEGMENT_CACHE === "1"
          ? process.env.MEV_COLAB_STAGE_CACHE_DIR?.trim() || null
          : null;
    const workerInitSha = localCacheBase ? sha256(JSON.stringify(options.workerInit)).slice(0, 20) : "";
    const pendingTasks: Array<{ task: TLocalTask; cacheFile: string | null }> = [];
    let globalBatchIdx = 0;

    for (const segPlan of plan.segments) {
      for (let segBatchIdx = 0; segBatchIdx < segPlan.shardBatches.length; segBatchIdx++) {
        const shardUris = segPlan.shardBatches[segBatchIdx]!;
        const task = options.buildLocalTask({
          segment: segPlan.segment,
          localFrom: segPlan.localFrom,
          localTo: segPlan.localTo,
          segBatchIdx,
          globalBatchIdx: globalBatchIdx++,
          shardUris,
        });
        let cacheFile: string | null = null;
        if (localCacheBase) {
          const preparedForHash = options.prepareLocalTask ? options.prepareLocalTask(task, false) : task;
          const batchHash = sha256(
            JSON.stringify([
              options.workloadKey,
              segPlan.segment.indexSha256,
              segPlan.localFrom,
              segPlan.localTo,
              options.shardsPerBatch,
              segBatchIdx,
              workerInitSha,
              preparedForHash,
            ]),
          ).slice(0, 28);
          cacheFile = path.join(
            localCacheBase,
            "local-segments",
            options.workloadKey,
            `${segPlan.segment.id}_b${segBatchIdx}_${batchHash}.json.gz`,
          );
          if (fs.existsSync(cacheFile)) {
            try {
              const cached = JSON.parse(zlib.gunzipSync(await fsp.readFile(cacheFile)).toString("utf8")) as TBatchResult;
              cachedBatches += 1;
              await options.onBatchResult(cached);
              continue;
            } catch {
              // Recompute on corrupt cache
            }
          }
        }
        pendingTasks.push({ task, cacheFile });
      }
    }

    if (pendingTasks.length > 0) {
      if (localCacheBase) {
        await fsp.mkdir(path.join(localCacheBase, "local-segments", options.workloadKey), { recursive: true });
      }
      type WrappedLocalTask = TLocalTask & { __cacheIdx?: number };
      const wrappedTasks: WrappedLocalTask[] = pendingTasks.map((p, idx) => ({
        ...p.task,
        __cacheIdx: idx,
      }));
      await runWorkerPool<WrappedLocalTask, TBatchResult>({
        workerPath: options.workerPath,
        workerExecArgv: options.workerExecArgv,
        workerInit: options.workerInit,
        tasks: wrappedTasks,
        concurrency: options.concurrency ?? Math.max(1, os.cpus().length),
        label: options.label,
        prepareTask: options.prepareLocalTask
          ? (t, isRetry) => {
              const { __cacheIdx, ...rest } = t;
              return {
                ...options.prepareLocalTask!(rest as unknown as TLocalTask, isRetry),
                __cacheIdx,
              };
            }
          : undefined,
        onResult: async (res, completedTask) => {
          const cIdx = completedTask.__cacheIdx;
          const cacheFile = cIdx !== undefined ? pendingTasks[cIdx]?.cacheFile ?? null : null;
          if (cacheFile) {
            const tmp = `${cacheFile}.tmp.${process.pid}`;
            await fsp.writeFile(tmp, zlib.gzipSync(Buffer.from(JSON.stringify(res), "utf8"), { level: 1 }));
            await fsp.rename(tmp, cacheFile);
          }
          await options.onBatchResult(res);
        },
      });
    }
  }

  return {
    shardCount: plan.shardCount,
    totalBatches,
    cachedBatches,
    elapsedMs: Date.now() - t0,
    ...(colabSession ? { colabSession } : {}),
  };
}

export async function runParquetCombinedEdgesAndCensus(options: {
  readonly storeUri?: string;
  readonly augmentedEdgeSql: string;
  readonly selectors: readonly string[];
  readonly edgeSelectors?: readonly string[];
  readonly allSelectors?: boolean;
  readonly winFrom: number;
  readonly winTo: number;
  readonly censusOnly?: boolean;
  readonly includePhysicalExclusion?: boolean;
  readonly extraAllowedLogTopics?: readonly string[];
  readonly uncoveredLimit?: number;
  readonly concurrency?: number;
  readonly shardsPerBatch?: number;
  readonly colabConfig?: Partial<ColabRunnerConfig>;
  readonly mergeCensus: (
    prior: Record<string, SelectorTxCensusEntry>,
    delta: Record<string, SelectorTxCensusEntry>,
    limit: number,
  ) => Record<string, SelectorTxCensusEntry>;
}): Promise<{
  readonly edges: UpstreamEdgeRow[];
  readonly census: Record<string, SelectorTxCensusEntry>;
  readonly shardCount: number;
  readonly elapsedMs: number;
  readonly colabSession?: ColabSessionReceipt;
}> {
  const t0 = Date.now();
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  assertAllowedParquetStoreUri(storeUri);
  const isCloud = isCloudParquetStoreUri(storeUri);
  const allSelectors = options.allSelectors === true;
  const sortedSelectors = [...new Set(options.selectors.map((s) => s.toLowerCase()))].sort();
  const sortedEdgeSelectors = options.edgeSelectors
    ? [...new Set(options.edgeSelectors.map((s) => s.toLowerCase()))].sort()
    : undefined;
  assert(allSelectors || sortedSelectors.length > 0, "runParquetCombinedEdgesAndCensus requires >= 1 selector unless allSelectors=true");
  const uncoveredLimit = options.uncoveredLimit ?? 200;
  const includePhysicalExclusion = options.includePhysicalExclusion ?? true;

  const extraTopics = includePhysicalExclusion
    ? [...new Set([...(options.extraAllowedLogTopics ?? []), WETH_DEPOSIT_TOPIC, WETH_WITHDRAWAL_TOPIC])]
    : options.extraAllowedLogTopics;
  const hasDiscoveryFields =
    options.augmentedEdgeSql.includes("discoveryInput") &&
    options.augmentedEdgeSql.includes("discoveryOutput");
  const plan = compileEdgeDuckDbPlan(options.augmentedEdgeSql, {
    ...(extraTopics && extraTopics.length > 0 ? { extraAllowedLogTopics: extraTopics } : {}),
    ...(options.censusOnly && hasDiscoveryFields ? { discoveryOnlyFrames: true } : {}),
    ...(options.censusOnly ? { trimOuterV4UnlockInput: true } : {}),
  });

  const shardUris = await selectOverlappingShardUris(storeUri, options.winFrom, options.winTo);
  const quotedSelectors = sortedSelectors.map((s) => `'${s}'`).join(",");

  let accEdges: UpstreamEdgeRow[] = [];
  let accHooks = new Map<string, HookDataState>();
  let accCensus: Record<string, SelectorTxCensusEntry> = Object.fromEntries(
    sortedSelectors.map((s) => [
      s,
      {
        ...(includePhysicalExclusion ? { censusSchemaVersion: 2 } : {}),
        selectorTxCount: 0,
        coveredTxCount: 0,
        ...(includePhysicalExclusion ? { rawFullyCoveredTxCount: 0 } : {}),
        fullyCoveredTxCount: 0,
        ...(includePhysicalExclusion ? { classifiedExcludedTxCount: 0 } : {}),
        selectorCallCount: 0,
        preDedupDiscoveredCallCount: 0,
        ...(includePhysicalExclusion
          ? {
              classifiedExcludedCallCount: 0,
              classifiedExcludedByReason: {},
              rawUncoveredTargets: [],
            }
          : {}),
        uncoveredTargets: [],
      },
    ]),
  );

  const batchSize = options.shardsPerBatch ?? (isCloud ? 32 : 64);
  const selectBodySql = `  block_number AS blockNumber,
  transaction_index AS transactionIndex,
  tx_hash AS txHash,
  list_transform(traces, lambda _f: ${plan.frameStructDuckSql}) AS frames,
  list_transform(logs, lambda _l: ${plan.logStructDuckSql}) AS logs`;
  const buildSegmentWhereSql = (localFrom: number, localTo: number) =>
    allSelectors || sortedSelectors.length === 0
      ? `block_number BETWEEN ${localFrom} AND ${localTo}
  AND receipt_status = 1`
      : `block_number BETWEEN ${localFrom} AND ${localTo}
  AND receipt_status = 1
  AND list_bool_or(list_transform(traces, lambda _sf: coalesce(_sf.status = 1 AND _sf.trace_type = 'call' AND _sf.call_type = 'call' AND left(_sf.input, 10) IN (${quotedSelectors}), false)))`;

  const foldBatchResult = (res: { edges: UpstreamEdgeRow[]; census: Record<string, SelectorTxCensusEntry> }) => {
    if (!options.censusOnly && res.edges.length > 0) {
      const folded = mergeUpstreamEdgeRows({
        priorRows: accEdges,
        deltaRows: res.edges,
        priorHookStates: accHooks,
      });
      accHooks = folded.hookStates;
      accEdges = folded.edges.map((e) => ({
        ...e,
        hookDataState: folded.hookStates.get(upstreamEdgeSortKey(e)) ?? "absent",
      }));
    }
    accCensus = options.mergeCensus(accCensus, res.census, uncoveredLimit);
  };

  const workerInit = {
    udfBody: plan.udfBody,
    allowedDiscoveryTopics: plan.allowedDiscoveryTopics,
  };
  const taskMode = options.censusOnly ? "census_only" : "edges_and_census";
  const label = options.censusOnly
    ? `parquet-census ${options.winFrom}..${options.winTo}`
    : `parquet-edges+census ${options.winFrom}..${options.winTo}`;

  type LocalEdgesTask = {
    batch: readonly string[];
    localFrom: number;
    localTo: number;
    mode: string;
    duckdbSql?: string;
    selectors: readonly string[];
    edgeSelectors?: readonly string[];
    allSelectors: boolean;
    uncoveredLimit: number;
    hasExecutionParams: boolean;
    hasHookData: boolean;
    includePhysicalExclusion: boolean;
  };

  const schedRes = await runParquetSegmentSchedule<
    Record<string, unknown>,
    LocalEdgesTask,
    { edges: UpstreamEdgeRow[]; census: Record<string, SelectorTxCensusEntry> }
  >({
    storeUri,
    winFrom: options.winFrom,
    winTo: options.winTo,
    workloadKey: taskMode,
    label,
    shardsPerBatch: batchSize,
    concurrency: options.concurrency,
    colabConfig: options.colabConfig,
    workerInit,
    buildCloudTask: ({ localFrom, localTo, shardUris: batch }) => ({
      mode: taskMode,
      duckdbSql: buildStreamingParquetSelectSql({
        shardUris: batch,
        selectBodySql,
        whereSql: buildSegmentWhereSql(localFrom, localTo),
        threads: 2,
        filesPerStatement: 4,
        remoteSecretPlaceholder: true,
      }),
      selectors: sortedSelectors,
      ...(sortedEdgeSelectors !== undefined ? { edgeSelectors: sortedEdgeSelectors } : {}),
      allSelectors,
      uncoveredLimit,
      hasExecutionParams: plan.hasExecutionParams,
      hasHookData: plan.hasHookData,
      includePhysicalExclusion,
    }),
    buildLocalTask: ({ localFrom, localTo, shardUris: batch }) => ({
      batch,
      localFrom,
      localTo,
      mode: taskMode,
      selectors: sortedSelectors,
      ...(sortedEdgeSelectors !== undefined ? { edgeSelectors: sortedEdgeSelectors } : {}),
      allSelectors,
      uncoveredLimit,
      hasExecutionParams: plan.hasExecutionParams,
      hasHookData: plan.hasHookData,
      includePhysicalExclusion,
    }),
    prepareLocalTask: (task) => ({
      ...task,
      duckdbSql: buildStreamingParquetSelectSql({
        shardUris: task.batch,
        selectBodySql,
        whereSql: buildSegmentWhereSql(task.localFrom, task.localTo),
      }),
    }),
    onBatchResult: foldBatchResult,
  });

  const emptyCensus: Record<string, SelectorTxCensusEntry> = {};
  const finalCensus = options.mergeCensus(accCensus, emptyCensus, 25);

  return {
    edges: accEdges,
    census: finalCensus,
    shardCount: schedRes.shardCount,
    elapsedMs: Date.now() - t0,
    ...(schedRes.colabSession ? { colabSession: schedRes.colabSession } : {}),
  };
}

export async function runParquetFundingSources(options: {
  readonly storeUri?: string;
  readonly fundingSql: string;
  readonly winFrom: number;
  readonly winTo: number;
  readonly concurrency?: number;
  readonly shardsPerBatch?: number;
  readonly colabConfig?: Partial<ColabRunnerConfig>;
}): Promise<{
  readonly rows: RawFundingWitnessRow[];
  readonly shardCount: number;
  readonly elapsedMs: number;
  readonly colabSession?: ColabSessionReceipt;
}> {
  const t0 = Date.now();
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  assertAllowedParquetStoreUri(storeUri);
  const isCloud = isCloudParquetStoreUri(storeUri);

  const udfMatch = /CREATE TEMP FUNCTION fundingOffers\(target STRING, input STRING\) RETURNS ARRAY<STRING> LANGUAGE js AS r'''\n([\s\S]*?)\n''';/.exec(
    options.fundingSql,
  );
  assert(udfMatch?.[1], "failed to extract fundingOffers LANGUAGE js body from fundingSql");
  const fundingUdfBody = udfMatch[1];

  const rules: Array<{ selector: string; callback: string }> = [];
  const ruleRe = /STRUCT\('(0x[0-9a-f]{8})' AS selector,'(0x[0-9a-f]{8})' AS callback\)/g;
  let rm: RegExpExecArray | null;
  while ((rm = ruleRe.exec(options.fundingSql)) !== null) {
    rules.push({ selector: rm[1]!, callback: rm[2]! });
  }
  assert(rules.length > 0, "failed to extract funding rules from fundingSql");
  const quotedFundingSelectors = [...new Set(rules.map((r) => `'${r.selector}'`))].join(",");

  const batchSize = options.shardsPerBatch ?? (isCloud ? 64 : 96);
  const selectBodySql = `  block_number,
  block_hash,
  tx_hash,
  transaction_index,
  list_transform(traces, lambda _f: {
    'trace_address': _f.trace_address,
    'trace_type': _f.trace_type,
    'call_type': _f.call_type,
    'status': _f.status,
    'from_address': _f.from_address,
    'to_address': _f.to_address,
    'input': _f.input
  }) AS traces`;
  const buildFundingWhereSql = (localFrom: number, localTo: number) => `block_number BETWEEN ${localFrom} AND ${localTo}
  AND receipt_status = 1
  AND list_bool_or(list_transform(traces, lambda _sf: coalesce(_sf.status = 1 AND _sf.trace_type = 'call' AND _sf.call_type = 'call' AND left(_sf.input, 10) IN (${quotedFundingSelectors}), false)))`;

  let accRows: RawFundingWitnessRow[] = [];
  type LocalFundingTask = {
    batch: readonly string[];
    localFrom: number;
    localTo: number;
    mode: string;
    duckdbSql?: string;
    rules: readonly { selector: string; callback: string }[];
  };

  const schedRes = await runParquetSegmentSchedule<
    Record<string, unknown>,
    LocalFundingTask,
    { rows: RawFundingWitnessRow[] }
  >({
    storeUri,
    winFrom: options.winFrom,
    winTo: options.winTo,
    workloadKey: "funding",
    label: `parquet-funding ${options.winFrom}..${options.winTo}`,
    shardsPerBatch: batchSize,
    concurrency: options.concurrency,
    colabConfig: options.colabConfig,
    workerInit: { fundingUdfBody },
    buildCloudTask: ({ localFrom, localTo, shardUris: batch }) => ({
      mode: "funding",
      duckdbSql: buildStreamingParquetSelectSql({
        shardUris: batch,
        selectBodySql,
        whereSql: buildFundingWhereSql(localFrom, localTo),
        threads: 2,
        filesPerStatement: 2,
        remoteSecretPlaceholder: true,
      }),
      rules,
    }),
    buildLocalTask: ({ localFrom, localTo, shardUris: batch }) => ({
      batch,
      localFrom,
      localTo,
      mode: "funding",
      rules,
    }),
    prepareLocalTask: (task) => ({
      ...task,
      duckdbSql: buildStreamingParquetSelectSql({
        shardUris: task.batch,
        selectBodySql,
        whereSql: buildFundingWhereSql(task.localFrom, task.localTo),
        filesPerStatement: 24,
      }),
    }),
    onBatchResult: (res) => {
      if (res.rows.length > 0) {
        accRows = mergeRawFundingRows(accRows, res.rows);
      }
    },
  });

  return {
    rows: accRows,
    shardCount: schedRes.shardCount,
    elapsedMs: Date.now() - t0,
    ...(schedRes.colabSession ? { colabSession: schedRes.colabSession } : {}),
  };
}

export async function runParquetClaimSources(options: {
  readonly storeUri?: string;
  readonly selectors: readonly string[];
  readonly udfBody: string;
  readonly allowedDiscoveryTopics: readonly string[];
  readonly winFrom: number;
  readonly winTo: number;
  readonly uncoveredLimit?: number;
  readonly concurrency?: number;
  readonly shardsPerBatch?: number;
  readonly colabConfig?: Partial<ColabRunnerConfig>;
  readonly mergeCensus: (
    prior: Record<string, SelectorTxCensusEntry>,
    delta: Record<string, SelectorTxCensusEntry>,
    limit: number,
  ) => Record<string, SelectorTxCensusEntry>;
}): Promise<{
  readonly observations: readonly RawClaimObservationRow[];
  readonly census: Record<string, SelectorTxCensusEntry>;
  readonly shardCount: number;
  readonly elapsedMs: number;
  readonly colabSession?: ColabSessionReceipt;
}> {
  const t0 = Date.now();
  const storeUri = options.storeUri ?? DEFAULT_PARQUET_STORE_URI;
  assertAllowedParquetStoreUri(storeUri);
  const isCloud = isCloudParquetStoreUri(storeUri);
  const sortedSelectors = [...new Set(options.selectors.map((s) => s.toLowerCase()))].sort();
  if (sortedSelectors.length === 0) {
    return {
      observations: [],
      census: {},
      shardCount: 0,
      elapsedMs: Date.now() - t0,
    };
  }
  const uncoveredLimit = options.uncoveredLimit ?? 200;
  const quotedSelectors = sortedSelectors.map((s) => `'${s}'`).join(",");
  const batchSize = options.shardsPerBatch ?? (isCloud ? 64 : 96);

  // Full trace tree (for ancestor rollback + global intra-tx prepaidIn accounting) and
  // full ordered logs (with topics + data) for txs calling any enabled Claim selector.
  const selectBodySql = `  block_number AS blockNumber,
  lower(block_hash) AS blockHash,
  lower(tx_hash) AS txHash,
  transaction_index AS transactionIndex,
  list_transform(traces, lambda _f: {
    'path': coalesce(_f.trace_address, ''),
    'ok': coalesce(_f.status = 1, false),
    'kind': lower(coalesce(nullif(_f.call_type, ''), _f.trace_type, '')),
    'sender': lower(coalesce(_f.from_address, '')),
    'target': lower(coalesce(_f.to_address, '')),
    'input': lower(coalesce(_f.input, '0x')),
    'value': coalesce(CAST(_f.value AS VARCHAR), '0'),
    'output': lower(coalesce(_f.output, '0x'))
  }) AS frames,
  list_transform(logs, lambda _l: {
    'idx': CAST(_l.log_index AS DOUBLE),
    'emitter': lower(coalesce(_l.log_address, '')),
    'topics': list_transform(coalesce(_l.topics, []), lambda _t: lower(_t)),
    'data': lower(coalesce(_l.data, '0x'))
  }) AS logs`;

  const buildClaimWhereSql = (localFrom: number, localTo: number) => `block_number BETWEEN ${localFrom} AND ${localTo}
  AND receipt_status = 1
  AND list_bool_or(list_transform(traces, lambda _sf: coalesce(_sf.status = 1 AND _sf.trace_type = 'call' AND _sf.call_type = 'call' AND left(_sf.input, 10) IN (${quotedSelectors}), false)))`;

  const obsByKey = new Map<string, RawClaimObservationRow>();
  let accCensus: Record<string, SelectorTxCensusEntry> = Object.fromEntries(
    sortedSelectors.map((s) => [
      s,
      {
        censusSchemaVersion: 2,
        selectorTxCount: 0,
        coveredTxCount: 0,
        rawFullyCoveredTxCount: 0,
        fullyCoveredTxCount: 0,
        classifiedExcludedTxCount: 0,
        selectorCallCount: 0,
        preDedupDiscoveredCallCount: 0,
        classifiedExcludedCallCount: 0,
        classifiedExcludedByReason: {},
        rawUncoveredTargets: [],
        uncoveredTargets: [],
      },
    ]),
  );

  const workerInit = {
    udfBody: options.udfBody,
    allowedDiscoveryTopics: options.allowedDiscoveryTopics,
  };

  type LocalClaimTask = {
    batch: readonly string[];
    localFrom: number;
    localTo: number;
    mode: string;
    duckdbSql?: string;
    selectors: readonly string[];
    uncoveredLimit: number;
  };

  const schedRes = await runParquetSegmentSchedule<
    Record<string, unknown>,
    LocalClaimTask,
    { observations: RawClaimObservationRow[]; census: Record<string, SelectorTxCensusEntry> }
  >({
    storeUri,
    winFrom: options.winFrom,
    winTo: options.winTo,
    workloadKey: "claim_instances_and_census",
    label: `parquet-claims ${options.winFrom}..${options.winTo}`,
    shardsPerBatch: batchSize,
    concurrency: options.concurrency,
    colabConfig: options.colabConfig,
    workerInit,
    buildCloudTask: ({ localFrom, localTo, shardUris: batch }) => ({
      mode: "claim_instances_and_census",
      duckdbSql: buildStreamingParquetSelectSql({
        shardUris: batch,
        selectBodySql,
        whereSql: buildClaimWhereSql(localFrom, localTo),
        threads: 2,
        filesPerStatement: 4,
        remoteSecretPlaceholder: true,
      }),
      selectors: sortedSelectors,
      uncoveredLimit,
    }),
    buildLocalTask: ({ localFrom, localTo, shardUris: batch }) => ({
      batch,
      localFrom,
      localTo,
      mode: "claim_instances_and_census",
      selectors: sortedSelectors,
      uncoveredLimit,
    }),
    prepareLocalTask: (task) => ({
      ...task,
      duckdbSql: buildStreamingParquetSelectSql({
        shardUris: task.batch,
        selectBodySql,
        whereSql: buildClaimWhereSql(task.localFrom, task.localTo),
        filesPerStatement: 24,
      }),
    }),
    onBatchResult: (res) => {
      for (const obs of res.observations ?? []) {
        const k = `1:${obs.blockHash.toLowerCase()}:${obs.txHash.toLowerCase()}:${obs.traceAddress}:${obs.tokenOut.toLowerCase()}`;
        if (!obsByKey.has(k)) obsByKey.set(k, obs);
      }
      accCensus = options.mergeCensus(accCensus, res.census ?? {}, uncoveredLimit);
    },
  });

  const finalCensus = options.mergeCensus(accCensus, {}, 25);
  return {
    observations: [...obsByKey.values()],
    census: finalCensus,
    shardCount: schedRes.shardCount,
    elapsedMs: Date.now() - t0,
    ...(schedRes.colabSession ? { colabSession: schedRes.colabSession } : {}),
  };
}
