import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  classifyAllSelectorCensus,
  formatStage0SelectorAnalysisReport,
  loadAllSelectorCensus,
  loadNonStandaloneSelectors,
  mergeAllSelectorCensus,
  runAllSelectorParquetCensus,
} from "../all-selector-parquet-census.js";
import type { ParquetStoreManifest } from "../parquet-trace-engine.js";

const sha256Hex = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

function resolveDuckDbForTest(): string {
  for (const cand of [
    process.env.DUCKDB_BIN,
    "/usr/local/bin/duckdb",
    path.join(os.homedir(), ".duckdb/cli/latest/duckdb"),
  ]) {
    if (cand && fs.existsSync(cand)) return cand;
  }
  return "duckdb";
}

test("runAllSelectorParquetCensus scans traces-only Parquet, merges delta windows, and splits into 3 clean Stage 0 panels", async () => {
  const duckdbBin = resolveDuckDbForTest();
  const storeDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mev-test-all-sel-census-"));
  const segDir = path.join(storeDir, "seg-001");
  await fsp.mkdir(segDir, { recursive: true });
  const shardPath = path.join(segDir, "part-000.parquet");
  const outCensusPath = path.join(storeDir, "all-selector-census.json");

  const USER = "0x1111111111111111111111111111111111111111";
  const ROUTER = "0x2222222222222222222222222222222222222222";
  const POOL = "0x3333333333333333333333333333333333333333";
  const TOKEN_A = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const TOKEN_B = "0xdac17f958d2ee523a2206206994597c13d831ec7";
  const NEW_DEX = "0x4444444444444444444444444444444444444444";

  // Selectors:
  // - 0x022c0d9f: Adapted UniswapV2 swap (called twice in tx1 -> callCount=2, txCount=1)
  // - 0xa9059cbb: Manual helper ERC20 transfer (called twice in tx1, once in tx2 -> callCount=3, txCount=2)
  // - 0xdeadbeef: Unadapted standalone DEX candidate (called once in tx1, once in tx2 -> callCount=2, txCount=2)
  // - 0xbad00001: Under staticcall ancestor -> must NOT be counted as state-changing call
  const buildSql = `
COPY (
  SELECT * FROM (VALUES
    (
      26500101::BIGINT,
      '0x${"11".repeat(32)}'::VARCHAR,
      1::BIGINT,
      0::INTEGER,
      '0x${"a1".repeat(32)}'::VARCHAR,
      1::INTEGER,
      '${USER}'::VARCHAR,
      '${ROUTER}'::VARCHAR,
      NULL::VARCHAR,
      '0xdeadbeef00000000'::VARCHAR,
      '0'::VARCHAR,
      [
        {
          'trace_address': '',
          'trace_type': 'call',
          'call_type': 'call',
          'status': 1::INTEGER,
          'from_address': '${USER}',
          'to_address': '${NEW_DEX}',
          'input': '0xdeadbeef00000000',
          'output': '0x',
          'value': '0',
          'subtraces': 4::INTEGER
        },
        {
          'trace_address': '0',
          'trace_type': 'call',
          'call_type': 'call',
          'status': 1::INTEGER,
          'from_address': '${NEW_DEX}',
          'to_address': '${POOL}',
          'input': '0x022c0d9f00000001',
          'output': '0x',
          'value': '0',
          'subtraces': 1::INTEGER
        },
        {
          'trace_address': '0,0',
          'trace_type': 'call',
          'call_type': 'call',
          'status': 1::INTEGER,
          'from_address': '${POOL}',
          'to_address': '${TOKEN_A}',
          'input': '0xa9059cbb00000001',
          'output': '0x',
          'value': '0',
          'subtraces': 0::INTEGER
        },
        {
          'trace_address': '1',
          'trace_type': 'call',
          'call_type': 'call',
          'status': 1::INTEGER,
          'from_address': '${NEW_DEX}',
          'to_address': '${POOL}',
          'input': '0x022c0d9f00000002',
          'output': '0x',
          'value': '0',
          'subtraces': 1::INTEGER
        },
        {
          'trace_address': '1,0',
          'trace_type': 'call',
          'call_type': 'call',
          'status': 1::INTEGER,
          'from_address': '${POOL}',
          'to_address': '${TOKEN_B}',
          'input': '0xa9059cbb00000002',
          'output': '0x',
          'value': '0',
          'subtraces': 0::INTEGER
        },
        {
          'trace_address': '2',
          'trace_type': 'call',
          'call_type': 'staticcall',
          'status': 1::INTEGER,
          'from_address': '${NEW_DEX}',
          'to_address': '${POOL}',
          'input': '0x70a0823100000000',
          'output': '0x',
          'value': '0',
          'subtraces': 1::INTEGER
        },
        {
          'trace_address': '2,0',
          'trace_type': 'call',
          'call_type': 'call',
          'status': 1::INTEGER,
          'from_address': '${POOL}',
          'to_address': '${NEW_DEX}',
          'input': '0xbad0000100000000',
          'output': '0x',
          'value': '0',
          'subtraces': 0::INTEGER
        }
      ],
      []::STRUCT(log_index INTEGER, log_address VARCHAR, topics VARCHAR[], data VARCHAR)[]
    ),
    (
      26500102::BIGINT,
      '0x${"22".repeat(32)}'::VARCHAR,
      1::BIGINT,
      0::INTEGER,
      '0x${"b2".repeat(32)}'::VARCHAR,
      1::INTEGER,
      '${USER}'::VARCHAR,
      '${NEW_DEX}'::VARCHAR,
      NULL::VARCHAR,
      '0xdeadbeef00000099'::VARCHAR,
      '0'::VARCHAR,
      [
        {
          'trace_address': '',
          'trace_type': 'call',
          'call_type': 'call',
          'status': 1::INTEGER,
          'from_address': '${USER}',
          'to_address': '${NEW_DEX}',
          'input': '0xdeadbeef00000099',
          'output': '0x',
          'value': '0',
          'subtraces': 1::INTEGER
        },
        {
          'trace_address': '0',
          'trace_type': 'call',
          'call_type': 'call',
          'status': 1::INTEGER,
          'from_address': '${NEW_DEX}',
          'to_address': '${TOKEN_A}',
          'input': '0xa9059cbb00000099',
          'output': '0x',
          'value': '0',
          'subtraces': 0::INTEGER
        }
      ],
      []::STRUCT(log_index INTEGER, log_address VARCHAR, topics VARCHAR[], data VARCHAR)[]
    )
  ) AS t(block_number, block_hash, n, transaction_index, tx_hash, receipt_status, from_address, to_address, created, input, value, traces, logs)
) TO '${shardPath.replace(/'/g, "''")}' (FORMAT PARQUET, COMPRESSION ZSTD);
`;

  const prevAllowLocal = process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST;
  process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST = "1";
  try {
    const mk = spawnSync(duckdbBin, [], { input: buildSql, encoding: "utf8", timeout: 20_000 });
    assert.equal(mk.status, 0, `duckdb fixture creation failed: ${mk.stderr}`);

    const entries = [{ file: "part-000.parquet", minBlock: 26500101, maxBlock: 26500102, rows: 2 }];
    const indexBytes = Buffer.from(JSON.stringify(entries, null, 2));
    await fsp.writeFile(path.join(segDir, "_shard-index.json"), indexBytes);
    const manifest: ParquetStoreManifest = {
      format: "ethereum-parquet-trace-store/v1",
      chainId: 1,
      storeUri: storeDir,
      window: {
        chainId: 1,
        fromBlock: 26500101,
        toBlock: 26500102,
        firstTime: "2026-11-30T00:00:00.000000Z",
        lastTime: "2026-11-30T00:00:12.000000Z",
        headHash: `0x${"22".repeat(32)}`,
        transactions: "2",
      },
      empty: [],
      segments: [
        {
          id: "seg-001",
          uriPrefix: segDir,
          indexUri: path.join(segDir, "_shard-index.json"),
          indexSha256: sha256Hex(indexBytes),
          fromBlock: 26500101,
          toBlock: 26500102,
          firstTime: "2026-11-30T00:00:00.000000Z",
          lastTime: "2026-11-30T00:00:12.000000Z",
          headHash: `0x${"22".repeat(32)}`,
          transactions: "2",
          fileCount: 1,
        },
      ],
      updatedAt: "2026-11-30T00:00:12.000000Z",
    };
    await fsp.writeFile(path.join(storeDir, "manifest.json"), JSON.stringify(manifest, null, 2));

    // Full scan vs split prior+delta merge must produce byte-identical census
    const fullScan = await runAllSelectorParquetCensus({
      storeUri: storeDir,
      winFrom: 26500101,
      winTo: 26500102,
      outPath: outCensusPath,
    });
    const saved = loadAllSelectorCensus(outCensusPath);
    assert.deepEqual(saved, fullScan.document);
    assert.equal(fullScan.document.totalDistinctSelectors, 3);
    assert.deepEqual(fullScan.document.selectors["0x022c0d9f"], { callCount: 2, txCount: 1 });
    assert.deepEqual(fullScan.document.selectors["0xa9059cbb"], { callCount: 3, txCount: 2 });
    assert.deepEqual(fullScan.document.selectors["0xdeadbeef"], { callCount: 2, txCount: 2 });
    assert.equal(fullScan.document.selectors["0xbad00001"], undefined, "frame under staticcall ancestor must be excluded");

    const part1 = await runAllSelectorParquetCensus({ storeUri: storeDir, winFrom: 26500101, winTo: 26500101 });
    const part2 = await runAllSelectorParquetCensus({ storeUri: storeDir, winFrom: 26500102, winTo: 26500102 });
    const merged = mergeAllSelectorCensus({
      fromBlock: 26500101,
      toBlock: 26500102,
      prior: part1.document,
      delta: part2.document,
    });
    assert.deepEqual(merged, fullScan.document);

    // 3-panel classification keeps underlying census untouched while separating adapted, manual helpers, and unadapted candidates
    const nonStandalone = loadNonStandaloneSelectors();
    assert(nonStandalone.has("0xa9059cbb"), "default non-standalone config must include ERC20 transfer");
    const stage0 = classifyAllSelectorCensus({
      census: fullScan.document,
      adaptedSelectors: ["0x022c0d9f"],
      nonStandalone,
    });
    assert.equal(stage0.adaptedPresentCount, 1);
    assert.equal(stage0.adaptedCalls, 2);
    assert.equal(stage0.manualFilteredCount, 1);
    assert.equal(stage0.manualFilteredCalls, 3);
    assert.equal(stage0.manualFilteredRows[0]?.selector, "0xa9059cbb");
    assert.equal(stage0.unadaptedCandidateSelectorCount, 1);
    assert.equal(stage0.topUnadaptedCandidates[0]?.selector, "0xdeadbeef");
    const formatted = formatStage0SelectorAnalysisReport(stage0);
    assert.match(formatted, /第一栏 · 已适配协议/);
    assert.match(formatted, /第二栏 · 人工归类非独立协议名单/);
    assert.match(formatted, /第三栏 · 排除后的《未适配候选 Selector 纯净排行榜》/);
    assert.match(formatted, /0xdeadbeef/);
  } finally {
    if (prevAllowLocal === undefined) delete process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST;
    else process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST = prevAllowLocal;
    await fsp.rm(storeDir, { recursive: true, force: true });
  }
});
