import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  collectRule43CausalTargets,
  deriveKnownScopedVaultSets,
  evaluateRule4RefreshCompleteness,
  extractParquetTouchBindingsAndFacts,
  extractTxDirectHitPoolKeys,
  loadVerifiedTouchBindingsTableSync,
  mergeRule43IntoAuditReport,
  resealTouchBindingsTableWithQuarantinedEdges,
  resolveEdgeGroundTruthFromSubtrees,
  sampleIndirectEdgesForRule43,
  scoreRule43CausalOutcomes,
  writeTouchBindingsTableAtomic,
  type EdgeGroundTruthRefreshFact,
  type ExternalContractLogFact,
} from "../parquet-edge-touch-bindings.js";
import {
  buildLockedRule43BlockOverrides,
  createRpcRule43CausalProbers,
  decodeRule43BatchReturnData,
  encodeRule43BatchCalldata,
  readRule43CausalCache,
  resolveSharedRule43CandidateTxs,
  rule43CacheKey,
  runRule43CausalPrecisionGate,
} from "../rule4-causal-precision-replay.js";
import { compileTouchedSource } from "../build-selector-execution-source.js";
import { buildSqlPoolLegResolver, resolveFamilyPoolLogScopesMap } from "../sql-pool-leg-resolver.js";
import {
  resolveSharedRule43CandidateTxsWithDiagnostics,
} from "../witness-replay/rule43-candidate-sampler.js";
import {
  POOL_LOG_SCOPE_INVALIDATE_BINDINGS,
  PoolLegRefreshIndex,
  observePoolLegRefresh,
} from "../pool-leg-refresh.js";
import { familyTouchedScopeForSelector, productionPoolLogScopes } from "../venues/production-pool-log-scopes.js";
import { ethers } from "ethers";
import ts from "typescript";
import { fileURLToPath } from "node:url";
import { createNodeFundingCache } from "../simulator/node-input-funding.js";
import { WitnessSourceStore } from "../witness-replay/witness-source-store.js";
import type { ParquetStoreManifest } from "../parquet-trace-engine.js";
import type { PoolActivityRule, PoolLogScopes } from "../pool-leg-refresh.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import type { SelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { selectorExecutionResourceKey } from "../venues/selector-execution-keys.js";

const sha256Hex = (data: Buffer | string): string =>
  createHash("sha256").update(data).digest("hex");

const padAddrWord = (addr: string): string =>
  `0x000000000000000000000000${addr.toLowerCase().slice(2)}`;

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

const ERC20_TRANSFER_TOPIC0 = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const SWAP_EVENT_TOPIC0 = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
const BAL_V3_SWAP_TOPIC0 = "0x0874b2d545cb271cdbda4e093020c452328b24af12382ed62c4d00f5c26709db";
const ORACLE_UPDATE_TOPIC0 = "0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f";

function makeFakeDef(selector: string, poolId: boolean, on: readonly PoolActivityRule["on"][number][]): SelectorNativeExecutionDefinition {
  return {
    format: "selector-family/v2",
    selector,
    signature: `function test_${selector.slice(2)}()`,
    domain: "swap",
    directState: {
      discoveryRuleHash: "a".repeat(64),
      pool: "edge.poolAddress",
      ...(poolId ? { poolId: "edge.poolId", poolNamespace: "contract-pool-id" } : {}),
      assets: ["edge.tokenIn", "edge.tokenOut"],
      watch: "pool-touch",
      on,
      unclassifiedWatch: "each-block",
    },
    programs: [],
  } as unknown as SelectorNativeExecutionDefinition;
}

test("Zero-RPC Parquet TouchBindings & Rule 4: callback pruning, MetaPool/Router/Vault/Oracle/EternalStorage extraction, pre-fix FAIL -> post-fix PASS", async () => {
  const duckdbBin = resolveDuckDbForTest();
  const rootDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mev-test-touch-bindings-"));
  const storeDir = path.join(rootDir, "parquet-store");
  const segDir = path.join(storeDir, "seg-001");
  const touchDir = path.join(rootDir, "touch-bindings");
  const cacheDir = path.join(rootDir, "local-stage-cache");
  await fsp.mkdir(segDir, { recursive: true });
  const shardPath = path.join(segDir, "part-000.parquet");

  const EOA = "0x1000000000000000000000000000000000000001";
  const MEV_BOT = "0x1000000000000000000000000000000000000002";
  const FLASH_RECIPIENT = "0x1000000000000000000000000000000000000003";
  const UNRELATED_POOL = "0x9999000000000000000000000000000000009999";

  const TOKEN_A = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const TOKEN_B = "0xdac17f958d2ee523a2206206994597c13d831ec7";
  const UNIV3_POOL = "0x2000000000000000000000000000000000002001";

  const META_POOL = "0x3000000000000000000000000000000000003001";
  const BASE_POOL = "0x3000000000000000000000000000000000003002";

  const BAL_V3_ROUTER = "0x5c6fb490bdfd3246eb0bb062c168decaf4bd9fdd";
  const BAL_V3_VAULT = "0xba1333333333a1ba1108e8412f11850a5c319ba9";
  const BAL_V3_POOL = "0x071828acc755314e687448703775f22194f56867";
  const BAL_V3_POOL_ID = padAddrWord(BAL_V3_POOL);

  const WRAPPER_POOL = "0x4000000000000000000000000000000000004001";
  const UNDERLYING_DEX = "0x4000000000000000000000000000000000004002";
  const ORACLE_FEED = "0x4000000000000000000000000000000000004003";
  const ETERNAL_STORAGE = "0x4000000000000000000000000000000000004004";
  const ETERNAL_WRITER = "0x4000000000000000000000000000000000004005";

  const SILENT_POOL = "0x5000000000000000000000000000000000005001";
  const SILENT_EXTERNAL = "0x5000000000000000000000000000000000005002";

  const TX_UNIV3 = `0x${"11".repeat(32)}`;
  const TX_METAPOOL = `0x${"22".repeat(32)}`;
  const TX_BALV3 = `0x${"33".repeat(32)}`;
  const TX_WRAPPER = `0x${"44".repeat(32)}`;
  const TX_ETERNAL_WRITE = `0x${"55".repeat(32)}`;
  const TX_SILENT_SWAP = `0x${"66".repeat(32)}`;
  const TX_SILENT_WRITE = `0x${"77".repeat(32)}`;

  // Build calldata with word-aligned FLASH_RECIPIENT for Prune Rule #2
  const univ3Input = `0x128acb08${padAddrWord(FLASH_RECIPIENT).slice(2)}${"0".repeat(64)}`;
  const transferToPoolInput = `0xa9059cbb${padAddrWord(UNIV3_POOL).slice(2)}${"0".repeat(62)}64`;
  const balV3SwapInput = `0x750283bc${padAddrWord(BAL_V3_POOL).slice(2)}${padAddrWord(TOKEN_A).slice(2)}${padAddrWord(TOKEN_B).slice(2)}`;
  const vaultSwapInput = `0x11223344${padAddrWord(BAL_V3_POOL).slice(2)}`;

  const buildSql = `
COPY (
  SELECT * FROM (VALUES
    -- 1. UniV3 swap with BOTH direct-caller callback AND 3rd-party flash-swap recipient callback (both calling UNRELATED_POOL)
    (
      26500001::BIGINT, '0x${"a1".repeat(32)}'::VARCHAR, 1::BIGINT, 0::INTEGER, '${TX_UNIV3}'::VARCHAR, 1::INTEGER,
      '${EOA}'::VARCHAR, '${MEV_BOT}'::VARCHAR, NULL::VARCHAR, '0x'::VARCHAR, '0'::VARCHAR,
      [
        {'trace_address': '', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${EOA}', 'to_address': '${MEV_BOT}', 'input': '0xdeadbeef', 'output': '0x', 'value': '0', 'subtraces': 1::INTEGER},
        {'trace_address': '0', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${MEV_BOT}', 'to_address': '${UNIV3_POOL}', 'input': '${univ3Input}', 'output': '0x', 'value': '0', 'subtraces': 3::INTEGER},
        {'trace_address': '0,0', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${UNIV3_POOL}', 'to_address': '${TOKEN_B}', 'input': '0xa9059cbb00000001', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER},
        {'trace_address': '0,1', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${UNIV3_POOL}', 'to_address': '${MEV_BOT}', 'input': '0xfa461e3300000000', 'output': '0x', 'value': '0', 'subtraces': 1::INTEGER},
        {'trace_address': '0,1,0', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${MEV_BOT}', 'to_address': '${UNRELATED_POOL}', 'input': '0x022c0d9f00000000', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER},
        {'trace_address': '0,2', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${UNIV3_POOL}', 'to_address': '${FLASH_RECIPIENT}', 'input': '0xfa461e3300000000', 'output': '0x', 'value': '0', 'subtraces': 2::INTEGER},
        {'trace_address': '0,2,0', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${FLASH_RECIPIENT}', 'to_address': '${UNRELATED_POOL}', 'input': '0x022c0d9f00000000', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER},
        {'trace_address': '0,2,1', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${FLASH_RECIPIENT}', 'to_address': '${TOKEN_A}', 'input': '${transferToPoolInput}', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER}
      ],
      [
        {'log_index': 0::INTEGER, 'log_address': '${UNIV3_POOL}', 'topics': ['${SWAP_EVENT_TOPIC0}'], 'data': '0x01'},
        {'log_index': 1::INTEGER, 'log_address': '${UNRELATED_POOL}', 'topics': ['${SWAP_EVENT_TOPIC0}'], 'data': '0x02'}
      ]
    ),
    -- 2. Curve MetaPool 0xa6417ed6 calling BASE_POOL
    (
      26500002::BIGINT, '0x${"a2".repeat(32)}'::VARCHAR, 1::BIGINT, 0::INTEGER, '${TX_METAPOOL}'::VARCHAR, 1::INTEGER,
      '${EOA}'::VARCHAR, '${META_POOL}'::VARCHAR, NULL::VARCHAR, '0xa6417ed6'::VARCHAR, '0'::VARCHAR,
      [
        {'trace_address': '', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${EOA}', 'to_address': '${META_POOL}', 'input': '0xa6417ed600000000', 'output': '0x', 'value': '0', 'subtraces': 1::INTEGER},
        {'trace_address': '0', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${META_POOL}', 'to_address': '${BASE_POOL}', 'input': '0x3df0212400000000', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER}
      ],
      [
        {'log_index': 0::INTEGER, 'log_address': '${BASE_POOL}', 'topics': ['${SWAP_EVENT_TOPIC0}'], 'data': '0x01'},
        {'log_index': 1::INTEGER, 'log_address': '${META_POOL}', 'topics': ['${SWAP_EVENT_TOPIC0}'], 'data': '0x02'}
      ]
    ),
    -- 3. Balancer V3 Router 0x750283bc -> Vault.unlock -> Router.hook -> Vault.swap (emitting Vault Swap + Router pass-through Transfer)
    (
      26500003::BIGINT, '0x${"a3".repeat(32)}'::VARCHAR, 1::BIGINT, 0::INTEGER, '${TX_BALV3}'::VARCHAR, 1::INTEGER,
      '${EOA}'::VARCHAR, '${BAL_V3_ROUTER}'::VARCHAR, NULL::VARCHAR, '${balV3SwapInput}'::VARCHAR, '0'::VARCHAR,
      [
        {'trace_address': '', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${EOA}', 'to_address': '${BAL_V3_ROUTER}', 'input': '${balV3SwapInput}', 'output': '0x', 'value': '0', 'subtraces': 1::INTEGER},
        {'trace_address': '0', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${BAL_V3_ROUTER}', 'to_address': '${BAL_V3_VAULT}', 'input': '0x48c8949100000000', 'output': '0x', 'value': '0', 'subtraces': 1::INTEGER},
        {'trace_address': '0,0', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${BAL_V3_VAULT}', 'to_address': '${BAL_V3_ROUTER}', 'input': '0xabcdef0100000000', 'output': '0x', 'value': '0', 'subtraces': 1::INTEGER},
        {'trace_address': '0,0,0', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${BAL_V3_ROUTER}', 'to_address': '${BAL_V3_VAULT}', 'input': '${vaultSwapInput}', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER}
      ],
      [
        {'log_index': 0::INTEGER, 'log_address': '${TOKEN_A}', 'topics': ['${ERC20_TRANSFER_TOPIC0}', '${padAddrWord(EOA)}', '${padAddrWord(BAL_V3_ROUTER)}'], 'data': '0x${"0".repeat(62)}64'},
        {'log_index': 1::INTEGER, 'log_address': '${BAL_V3_VAULT}', 'topics': ['${BAL_V3_SWAP_TOPIC0}', '${BAL_V3_POOL_ID}', '${padAddrWord(TOKEN_A)}', '${padAddrWord(TOKEN_B)}'], 'data': '0x${"0".repeat(256)}'}
      ]
    ),
    -- 4. Wrapper 0xdf791e50 calling UNDERLYING_DEX (CALL), ORACLE_FEED (STATICCALL), and ETERNAL_STORAGE (0-log STATICCALL)
    (
      26500004::BIGINT, '0x${"a4".repeat(32)}'::VARCHAR, 1::BIGINT, 0::INTEGER, '${TX_WRAPPER}'::VARCHAR, 1::INTEGER,
      '${EOA}'::VARCHAR, '${WRAPPER_POOL}'::VARCHAR, NULL::VARCHAR, '0xdf791e50'::VARCHAR, '0'::VARCHAR,
      [
        {'trace_address': '', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${EOA}', 'to_address': '${WRAPPER_POOL}', 'input': '0xdf791e50${padAddrWord(TOKEN_A).slice(2)}${padAddrWord(TOKEN_B).slice(2)}', 'output': '0x', 'value': '0', 'subtraces': 3::INTEGER},
        {'trace_address': '0', 'trace_type': 'call', 'call_type': 'staticcall', 'status': 1::INTEGER, 'from_address': '${WRAPPER_POOL}', 'to_address': '${ORACLE_FEED}', 'input': '0xfeaf968c', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER},
        {'trace_address': '1', 'trace_type': 'call', 'call_type': 'staticcall', 'status': 1::INTEGER, 'from_address': '${WRAPPER_POOL}', 'to_address': '${ETERNAL_STORAGE}', 'input': '0x21f8a721', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER},
        {'trace_address': '2', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${WRAPPER_POOL}', 'to_address': '${UNDERLYING_DEX}', 'input': '0x128acb0800000000', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER}
      ],
      [
        {'log_index': 0::INTEGER, 'log_address': '${UNDERLYING_DEX}', 'topics': ['${SWAP_EVENT_TOPIC0}'], 'data': '0x01'},
        {'log_index': 1::INTEGER, 'log_address': '${WRAPPER_POOL}', 'topics': ['${SWAP_EVENT_TOPIC0}'], 'data': '0x02'}
      ]
    ),
    -- 5. Historical oracle + EternalStorage update tx (ORACLE_FEED emits log; ETERNAL_STORAGE has leaf write while ETERNAL_WRITER emits log; UNRELATED_POOL is an unrelated sibling call in the same tx and MUST NOT contaminate ETERNAL_STORAGE)
    (
      26500005::BIGINT, '0x${"a5".repeat(32)}'::VARCHAR, 1::BIGINT, 0::INTEGER, '${TX_ETERNAL_WRITE}'::VARCHAR, 1::INTEGER,
      '${EOA}'::VARCHAR, '${ETERNAL_WRITER}'::VARCHAR, NULL::VARCHAR, '0x11111111'::VARCHAR, '0'::VARCHAR,
      [
        {'trace_address': '', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${EOA}', 'to_address': '${ETERNAL_WRITER}', 'input': '0x11111111', 'output': '0x', 'value': '0', 'subtraces': 2::INTEGER},
        {'trace_address': '0', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${ETERNAL_WRITER}', 'to_address': '${ETERNAL_STORAGE}', 'input': '0x7ef6297b00000001', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER},
        {'trace_address': '1', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${ETERNAL_WRITER}', 'to_address': '${UNRELATED_POOL}', 'input': '0x022c0d9f00000000', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER}
      ],
      [
        {'log_index': 0::INTEGER, 'log_address': '${ORACLE_FEED}', 'topics': ['${ORACLE_UPDATE_TOPIC0}'], 'data': '0x01'},
        {'log_index': 1::INTEGER, 'log_address': '${ETERNAL_WRITER}', 'topics': ['${ORACLE_UPDATE_TOPIC0}'], 'data': '0x02'},
        {'log_index': 2::INTEGER, 'log_address': '${UNRELATED_POOL}', 'topics': ['${SWAP_EVENT_TOPIC0}'], 'data': '0x03'}
      ]
    ),
    -- 6. Silent external contract swap + silent leaf-write tx (0 logs in entire write tx -> Rule 4.4 FAIL!)
    (
      26500006::BIGINT, '0x${"a6".repeat(32)}'::VARCHAR, 1::BIGINT, 0::INTEGER, '${TX_SILENT_SWAP}'::VARCHAR, 1::INTEGER,
      '${EOA}'::VARCHAR, '${SILENT_POOL}'::VARCHAR, NULL::VARCHAR, '0xdead0001'::VARCHAR, '0'::VARCHAR,
      [
        {'trace_address': '', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${EOA}', 'to_address': '${SILENT_POOL}', 'input': '0xdead0001', 'output': '0x', 'value': '0', 'subtraces': 1::INTEGER},
        {'trace_address': '0', 'trace_type': 'call', 'call_type': 'staticcall', 'status': 1::INTEGER, 'from_address': '${SILENT_POOL}', 'to_address': '${SILENT_EXTERNAL}', 'input': '0x22222222', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER}
      ],
      [
        {'log_index': 0::INTEGER, 'log_address': '${SILENT_POOL}', 'topics': ['${SWAP_EVENT_TOPIC0}'], 'data': '0x01'}
      ]
    ),
    (
      26500007::BIGINT, '0x${"a7".repeat(32)}'::VARCHAR, 1::BIGINT, 0::INTEGER, '${TX_SILENT_WRITE}'::VARCHAR, 1::INTEGER,
      '${EOA}'::VARCHAR, '${SILENT_EXTERNAL}'::VARCHAR, NULL::VARCHAR, '0x33333333'::VARCHAR, '0'::VARCHAR,
      [
        {'trace_address': '', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${EOA}', 'to_address': '${SILENT_EXTERNAL}', 'input': '0x3333333300000001', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER}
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

    const entries = [{ file: "part-000.parquet", minBlock: 26500001, maxBlock: 26500007, rows: 7 }];
    const indexBytes = Buffer.from(JSON.stringify(entries, null, 2));
    await fsp.writeFile(path.join(segDir, "_shard-index.json"), indexBytes);
    const manifest: ParquetStoreManifest = {
      format: "ethereum-parquet-trace-store/v1",
      chainId: 1,
      storeUri: storeDir,
      window: {
        chainId: 1,
        fromBlock: 26500001,
        toBlock: 26500007,
        firstTime: "2026-12-01T00:00:00.000000Z",
        lastTime: "2026-12-01T00:01:24.000000Z",
        headHash: `0x${"a7".repeat(32)}`,
        transactions: "7",
      },
      empty: [],
      segments: [
        {
          id: "seg-001",
          uriPrefix: segDir,
          indexUri: path.join(segDir, "_shard-index.json"),
          indexSha256: sha256Hex(indexBytes),
          fromBlock: 26500001,
          toBlock: 26500007,
          firstTime: "2026-12-01T00:00:00.000000Z",
          lastTime: "2026-12-01T00:01:24.000000Z",
          headHash: `0x${"a7".repeat(32)}`,
          transactions: "7",
          fileCount: 1,
        },
      ],
      updatedAt: "2026-12-01T00:01:24.000000Z",
    };
    await fsp.writeFile(path.join(storeDir, "manifest.json"), JSON.stringify(manifest, null, 2));

    const mkEdge = (
      key: string,
      selector: string,
      poolAddress: string,
      poolId: string | null,
      txHash: string,
      callPath: string,
    ): SqlPriceEdge => ({
      chainId: 1,
      candidateInstanceKey: key,
      selector,
      poolAddress,
      poolNamespace: poolId ? "contract-pool-id" : null,
      poolId,
      tokenIn: TOKEN_A,
      tokenOut: TOKEN_B,
      tokenInId: null,
      tokenOutId: null,
      executionParamEvidence: {
        consensus: "uniform",
        definitionSha256: "b".repeat(64),
        recipes: [],
        txHash,
        callPath,
        innerSwapPath: null,
      },
    });

    const eUniV3 = mkEdge("edge-univ3", "0x128acb08", UNIV3_POOL, null, TX_UNIV3, "0");
    const eMeta = mkEdge("edge-meta", "0xa6417ed6", META_POOL, null, TX_METAPOOL, "");
    const eBalV3 = mkEdge("edge-balv3", "0x750283bc", BAL_V3_ROUTER, BAL_V3_POOL_ID, TX_BALV3, "");
    const eWrap = mkEdge("edge-wrap", "0xdf791e50", WRAPPER_POOL, null, TX_WRAPPER, "");
    const eSilent = mkEdge("edge-silent", "0xdead0001", SILENT_POOL, null, TX_SILENT_SWAP, "");

    const allEdges = [eUniV3, eMeta, eBalV3, eWrap, eSilent];
    const defs = new Map<string, SelectorNativeExecutionDefinition>([
      ["0x128acb08", makeFakeDef("0x128acb08", false, ["call-target", "log-emitter", "asset-transfer-endpoint"])],
      ["0xa6417ed6", makeFakeDef("0xa6417ed6", false, ["call-target", "log-emitter", "asset-transfer-endpoint"])],
      ["0x750283bc", makeFakeDef("0x750283bc", true, ["pool-id-event"])],
      ["0xdf791e50", makeFakeDef("0xdf791e50", false, ["call-target", "log-emitter", "asset-transfer-endpoint"])],
      ["0xdead0001", makeFakeDef("0xdead0001", false, ["call-target", "log-emitter", "asset-transfer-endpoint"])],
    ]);

    const sourceSha = "c".repeat(64);
    const primaryPoolActivity = new Map<string, PoolActivityRule>();
    for (const e of allEdges) {
      const def = defs.get(e.selector)!;
      primaryPoolActivity.set(e.candidateInstanceKey, {
        on: def.directState!.on,
        assets: [e.tokenIn, e.tokenOut],
      });
    }

    // --- PHASE 1: Pre-fix (no BalV3 Vault decoder, no extra touches wired into runtime) ---
    const preFixScopes: PoolLogScopes = Object.assign(
      (_log: { address: string; topics: readonly string[]; data: string }) => null,
      {},
    );
    const preOut = await extractParquetTouchBindingsAndFacts({
      storeUri: storeDir,
      edges: allEdges,
      sourceEdgesSha256: sourceSha,
      touchBindingsDir: touchDir,
      definitions: defs,
      poolLogScopes: preFixScopes,
      localCacheDir: cacheDir,
    });

    // Verify 0-whitelist callback pruning on UniV3: UNRELATED_POOL must NOT be bound!
    assert.equal(preOut.loaded.sqlExtraPoolTouches.has("edge-univ3"), false);

    // Unified traceProbes output must flow through externalTargets -> scope resolution -> formal Touch table
    // writer and be read back by the production reader (loadVerifiedTouchBindingsTableSync).
    const famOut = await extractParquetTouchBindingsAndFacts({
      storeUri: storeDir,
      edges: allEdges,
      sourceEdgesSha256: sourceSha,
      touchBindingsDir: path.join(path.dirname(touchDir), "touch-family-resolved"),
      definitions: defs,
      poolLogScopes: preFixScopes,
      localCacheDir: cacheDir,
      traceProbeCallsByEdge: new Map([
        [
          "edge-univ3",
          [
            Object.freeze({
              target: BASE_POOL,
              kind: "call" as const,
              sel: "0x128acb08",
              inputHead: "0x128acb08",
              sender: UNIV3_POOL,
              fromProbe: true,
            }),
          ],
        ],
      ]),
    });
    assert.ok(
      (famOut.loaded.sqlExtraPoolTouches.get("edge-univ3") ?? []).some((t) => t.poolAddress === BASE_POOL),
      "traceProbe dependency must pass through Parquet facts and appear in the production-read Touch table",
    );
    assert.equal(
      (famOut.loaded.sqlExtraPoolTouches.get("edge-meta") ?? []).some((t) => t.poolAddress === UNIV3_POOL),
      false,
      "traceProbe dependency must stay on its own edge",
    );

    const preVaultSets = deriveKnownScopedVaultSets({
      definitions: defs,
      poolLogScopes: preFixScopes,
      edges: allEdges,
    });
    const preAudit = evaluateRule4RefreshCompleteness({
      activeEdges: allEdges,
      edgeProgramKeyByEdgeId: new Map(),
      primaryPoolActivity,
      runtimeExtraPoolTouches: undefined, // Pre-fix runtime had 0 extra touches for these!
      poolLogScopes: preFixScopes,
      scopedSingletonAddresses: preVaultSets.scopedSingletonAddresses,
      assetScopedAddresses: preVaultSets.assetScopedAddresses,
      edgeFacts: preOut.edgeFacts,
      externalContractFacts: preOut.externalContractFacts,
      singletonTopicFacts: preOut.singletonTopicFacts,
    });

    assert.equal(preAudit.passed, false);
    assert.equal(preAudit.familyResults.get("0x128acb08")?.passed, true, "independent UniV3 pool passes");
    assert.equal(preAudit.familyResults.get("0xa6417ed6")?.passed, false, "MetaPool caught missing base_pool");
    assert.match(preAudit.familyResults.get("0xa6417ed6")!.failureReasons.join("\n"), /Rule 4\.1 FAIL.*3002/);
    assert.equal(preAudit.familyResults.get("0x750283bc")?.passed, false, "BalV3 Router caught missing Vault refresh");
    assert.match(preAudit.familyResults.get("0x750283bc")!.failureReasons.join("\n"), /Rule 4\.1 FAIL/);
    assert.equal(preAudit.familyResults.get("0xdf791e50")?.passed, false, "Wrapper caught missing DEX/Oracle/EternalStorage");
    assert.equal(preAudit.familyResults.get("0xdead0001")?.passed, false, "Silent 0-log external state caught by Rule 4.2");
    assert.match(preAudit.familyResults.get("0xdead0001")!.failureReasons.join("\n"), /Rule 4\.2 FAIL.*5002/);
    assert.ok(
      (preOut.externalContractFacts.get(BASE_POOL)?.sampleTxHashes?.length ?? 0) >= 1,
      "buildExtLogsSql populates sampleTxHashes on ExternalContractLogFact",
    );

    // --- PHASE 2: Post-fix (BalV3 Vault decoder registered + sealed TouchBindings wired into runtime) ---
    const postFixScopes: PoolLogScopes = Object.assign(
      (log: { address: string; topics: readonly string[]; data: string }): readonly string[] | null => {
        if (log.address.toLowerCase() === BAL_V3_VAULT) {
          if (log.topics[0]?.toLowerCase() === BAL_V3_SWAP_TOPIC0 && log.topics[1]) {
            return [log.topics[1].toLowerCase()];
          }
          return [];
        }
        return null;
      },
      { settlementBalanceOnly: (owner: string) => owner.toLowerCase() === BAL_V3_VAULT },
    );

    const postOut = await extractParquetTouchBindingsAndFacts({
      storeUri: storeDir,
      edges: [eUniV3, eMeta, eBalV3, eWrap],
      sourceEdgesSha256: sourceSha,
      touchBindingsDir: touchDir,
      definitions: defs,
      poolLogScopes: postFixScopes,
      localCacheDir: cacheDir,
    });

    const verifiedLoaded = loadVerifiedTouchBindingsTableSync(postOut.filePath, postOut.sha256, {
      enforceSourceEdgesSha256: sourceSha,
    });

    // Check BalV3 exact `(BAL_V3_VAULT, BAL_V3_POOL_ID)` binding
    const balTouches = verifiedLoaded.sqlExtraPoolTouches.get("edge-balv3") ?? [];
    assert.equal(balTouches.length, 1);
    assert.equal(balTouches[0]!.poolAddress, BAL_V3_VAULT);
    assert.equal(balTouches[0]!.poolId, BAL_V3_POOL_ID);

    // Check 0xdf791e50 bindings: UNDERLYING_DEX (CALL), ORACLE_FEED (STATICCALL), ETERNAL_WRITER (STATICCALL via EternalStorage)
    const wrapTouches = verifiedLoaded.sqlExtraPoolTouches.get("edge-wrap") ?? [];
    const wrapTouchAddrs = wrapTouches.map((t) => t.poolAddress).sort();
    assert.deepEqual(wrapTouchAddrs, [UNDERLYING_DEX, ORACLE_FEED, ETERNAL_WRITER].sort());
    // CALL-only resourceKey rule: UNDERLYING_DEX is in sqlExtraResourceKeys, while STATICCALL oracles are NOT!
    const wrapResKeys = verifiedLoaded.sqlExtraResourceKeys.get("edge-wrap") ?? [];
    assert.equal(wrapResKeys.length, 1);
    assert.equal(wrapResKeys[0], selectorExecutionResourceKey({ chainId: 1, target: UNDERLYING_DEX }));

    const postVaultSets = deriveKnownScopedVaultSets({
      definitions: defs,
      poolLogScopes: postFixScopes,
      edges: [eUniV3, eMeta, eBalV3, eWrap],
    });
    const postAudit = evaluateRule4RefreshCompleteness({
      activeEdges: [eUniV3, eMeta, eBalV3, eWrap],
      edgeProgramKeyByEdgeId: new Map(),
      primaryPoolActivity,
      runtimeExtraPoolTouches: verifiedLoaded.sqlExtraPoolTouches,
      poolLogScopes: postFixScopes,
      scopedSingletonAddresses: postVaultSets.scopedSingletonAddresses,
      assetScopedAddresses: postVaultSets.assetScopedAddresses,
      edgeFacts: postOut.edgeFacts,
      externalContractFacts: postOut.externalContractFacts,
      singletonTopicFacts: postOut.singletonTopicFacts,
    });

    assert.equal(postAudit.passed, true, `expected 100% PASS post-fix, got: ${JSON.stringify([...postAudit.familyResults.values()])}`);
    assert.equal(postAudit.globalSingletonViolations.length, 0);
  } finally {
    if (prevAllowLocal === undefined) delete process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST;
    else process.env.MEV_ALLOW_LOCAL_PARQUET_FIXTURE_FOR_TEST = prevAllowLocal;
    await fsp.rm(rootDir, { recursive: true, force: true });
  }
});

test("Gate 4 streamlined Rule 4.2 preserves 0ms fallbackManagers and known-singleton unscoped invariants", () => {
  const knownSingleton = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
  const vaultA = "0x000000000000000000000000000000000000a001";
  const tokA = "0x00000000000000000000000000000000000000a1";
  const tokB = "0x00000000000000000000000000000000000000b2";
  const edge: SqlPriceEdge = {
    candidateInstanceKey: "edge-vault-a",
    chainId: 1,
    selector: "0x6e553f65",
    poolAddress: vaultA,
    poolNamespace: null,
    poolId: null,
    tokenIn: tokA,
    tokenInId: null,
    tokenOut: tokB,
    tokenOutId: null,
  };
  const selfLog = { address: vaultA, topics: ["0x" + "11".repeat(32)], data: "0x01" };
  const singletonLog = { address: knownSingleton, topics: ["0x" + "22".repeat(32)], data: "0x01" };
  const unscopedTouch = {
    poolAddress: knownSingleton,
    poolId: null,
    activity: { on: ["log-emitter"] as const, assets: [] as const },
  };
  const fact: EdgeGroundTruthRefreshFact = {
    edgeKey: edge.candidateInstanceKey,
    selector: "0x6e553f65",
    poolAddress: vaultA,
    poolId: null,
    witnessTxHash: "0x" + "aa".repeat(32),
    witnessRootPath: "0",
    selfSwapLogs: [selfLog, singletonLog],
    dependencies: [{ touch: unscopedTouch, kind: "call", witnessLog: singletonLog, sourceContract: knownSingleton }],
    silentExternalTargets: [],
    unresolvedSingletonTargets: [],
  };
  const audit = evaluateRule4RefreshCompleteness({
    activeEdges: [edge],
    edgeProgramKeyByEdgeId: new Map(),
    primaryPoolActivity: new Map([[edge.candidateInstanceKey, { on: ["log-emitter"], assets: [tokA, tokB] }]]),
    runtimeExtraPoolTouches: new Map([[edge.candidateInstanceKey, [unscopedTouch]]]),
    poolLogScopes: () => null,
    scopedSingletonAddresses: new Set([knownSingleton]),
    assetScopedAddresses: new Set(),
    edgeFacts: new Map([[edge.candidateInstanceKey, fact]]),
    externalContractFacts: new Map(),
    singletonTopicFacts: [],
  });
  assert.equal(audit.passed, false);
  const reasons = audit.familyResults.get("0x6e553f65")!.failureReasons.join("\n");
  assert.match(reasons, /Rule 4\.2 FAIL: known scoped singleton\/asset vault/);
});

test("Gate 4.3 causal precision: self-pool exclusion, per-(c,family) attribution, dual-sample tolerance, and permanent cache invalidation", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rule43-causal-test-"));
  try {
    const sharedContract = "0x870ac11d48b15db9a138cf899d20f13f79ba00bc";
    const zeroLogConfig = "0x000000000000000000000000000000000000c0f1";
    const poolManager = "0x000000000004444c5dc75cb358380d2e3de08a90";
    const tok0 = "0x00000000000000000000000000000000000000a1";
    const tok1 = "0x00000000000000000000000000000000000000b2";
    const pidA = "0x" + "01".repeat(32);
    const pidB = "0x" + "02".repeat(32);
    const pidC = "0x" + "03".repeat(32);

    const mkV4Edge = (id: string, poolId: string): SqlPriceEdge => ({
      candidateInstanceKey: id,
      chainId: 1,
      selector: "0x48c89491",
      poolAddress: poolManager,
      poolNamespace: "contract-pool-id",
      poolId,
      tokenIn: tok0,
      tokenInId: null,
      tokenOut: tok1,
      tokenOutId: null,
    });
    const mkVaultEdge = (id: string, poolAddr: string): SqlPriceEdge => ({
      candidateInstanceKey: id,
      chainId: 1,
      selector: "0x6e553f65",
      poolAddress: poolAddr,
      poolNamespace: null,
      poolId: null,
      tokenIn: tok0,
      tokenInId: null,
      tokenOut: tok1,
      tokenOutId: null,
    });

    const v4A = mkV4Edge("v4-a", pidA);
    const v4B = mkV4Edge("v4-b", pidB);
    const v4C = mkV4Edge("v4-c", pidC);
    const vault1 = mkVaultEdge("vault-1", "0x000000000000000000000000000000000000v001".replace("v", "d"));
    const vault2 = mkVaultEdge("vault-2", "0x000000000000000000000000000000000000d002");
    const vault3 = mkVaultEdge("vault-3", "0x000000000000000000000000000000000000d003");
    const activeEdges = [v4A, v4B, v4C, vault1, vault2, vault3];

    const sharedTouch = {
      poolAddress: sharedContract,
      poolId: null,
      activity: { on: ["log-emitter"] as const, assets: [] as const },
    };
    const zeroLogTouch = {
      poolAddress: zeroLogConfig,
      poolId: null,
      activity: { on: ["log-emitter"] as const, assets: [] as const },
    };
    const runtimeExtra = new Map(activeEdges.map((e) => [e.candidateInstanceKey, [sharedTouch, zeroLogTouch]]));
    const tx1 = "0x" + "11".repeat(32);
    const tx2 = "0x" + "22".repeat(32);
    const edgeFacts = new Map<string, EdgeGroundTruthRefreshFact>([
      [
        v4A.candidateInstanceKey,
        {
          edgeKey: v4A.candidateInstanceKey,
          selector: "0x48c89491",
          poolAddress: poolManager,
          poolId: pidA,
          witnessTxHash: tx1,
          witnessBlockNumber: 26637000,
          witnessRootPath: "0",
          selfSwapLogs: [{ address: sharedContract, topics: ["0x" + "aa".repeat(32)], data: "0x01" }],
          dependencies: [],
          silentExternalTargets: [],
          unresolvedSingletonTargets: [],
        },
      ],
    ]);
    const extFacts = new Map<string, ExternalContractLogFact>([
      [
        sharedContract,
        {
          address: sharedContract,
          logCount: 50,
          nonErc20LogCount: 50,
          distinctTransferTokens: 0,
          sampleLog: null,
          sampleTxHashes: [tx2],
        },
      ],
      [
        zeroLogConfig,
        {
          address: zeroLogConfig,
          logCount: 0,
          nonErc20LogCount: 0,
          distinctTransferTokens: 0,
          sampleLog: null,
        },
      ],
    ]);

    const targets = collectRule43CausalTargets({
      activeEdges,
      runtimeExtraPoolTouches: runtimeExtra,
      scopedSingletonAddresses: new Set([poolManager]),
      assetScopedAddresses: new Set(),
      edgeFacts,
      externalContractFacts: extFacts,
    });
    // Zero-log read-only config contract is skipped; sharedContract with 6 pools across 2 families is selected.
    assert.equal(targets.length, 1);
    assert.equal(targets[0]!.contractAddress, sharedContract);
    assert.equal(targets[0]!.totalPhysicalPools, 6);
    assert.deepEqual(targets[0]!.candidateTxHashes, [tx1, tx2]);
    assert.deepEqual(
      targets[0]!.families.map((f) => f.selector),
      ["0x48c89491", "0x6e553f65"],
    );

    // Self-pool exclusion: tx_k directly swapped v4A (pidA) AND vault1 -> both excluded from indirect sample!
    const swapTopic = "0x" + "55".repeat(32);
    const directHits = extractTxDirectHitPoolKeys({
      receiptLogs: [
        { address: poolManager, topics: [swapTopic, pidA], data: "0x01" },
        { address: vault1.poolAddress, topics: [swapTopic], data: "0x01" },
        { address: sharedContract, topics: ["0x" + "aa".repeat(32)], data: "0x01" },
      ],
      excludedContractAddress: sharedContract,
      activeEdges,
      primaryPoolActivity: new Map(
        activeEdges.map((e) => [
          e.candidateInstanceKey,
          e.poolId
            ? { on: ["pool-id-event"] as const, assets: [tok0, tok1] }
            : { on: ["log-emitter"] as const, assets: [tok0, tok1] },
        ]),
      ),
      poolLogScopes: (log) => (log.address === poolManager && log.topics[1] ? [log.topics[1]] : null),
    });
    const indirectV4 = sampleIndirectEdgesForRule43([v4A, v4B, v4C], directHits, 16);
    assert.deepEqual(
      indirectV4.map((e) => e.candidateInstanceKey),
      ["v4-b", "v4-c"],
      "direct-hit pidA excluded; indirect pidB/pidC preserved",
    );
    const indirectVaults = sampleIndirectEdgesForRule43([vault1, vault2, vault3], directHits, 16);
    assert.deepEqual(
      indirectVaults.map((e) => e.candidateInstanceKey),
      ["vault-2", "vault-3"],
      "direct-hit vault1 excluded; indirect vault2/vault3 preserved",
    );

    // Pure scoring: revert->revert skipped, revert<->quoted counts as change!
    const score = scoreRule43CausalOutcomes(
      [{ kind: "revert" }, { kind: "revert" }, { kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }],
      [{ kind: "revert" }, { kind: "quoted", amountOut: 50n }, { kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }],
    );
    assert.equal(score.evaluated, 3);
    assert.equal(score.changed, 1);
    assert.equal(score.passed, true, "1/3 = 33.3% >= 25% passes");

    // End-to-end Gate 4.3 orchestration:
    // - tx1: 0x48c89491 has 0% change (no-op), 0x6e553f65 has 0% change
    // - tx2: 0x48c89491 still 0% change (FAIL!), 0x6e553f65 has 100% change (dual-sample PASS!)
    const cacheFile = path.join(tmpDir, "rule4-causal-replay-cache.json");
    let probeCalls = 0;
    const digests = new Map([
      ["0x48c89491", "digest-v4-v1"],
      ["0x6e553f65", "digest-vault-v1"],
    ]);
    const run1 = await runRule43CausalPrecisionGate({
      targets,
      familySemanticDigestBySelector: digests,
      cacheFilePath: cacheFile,
      resolveCandidateTxs: async ({ target }) => target.candidateTxHashes,
      probeTx: async ({ txHash }) => {
        probeCalls += 1;
        if (txHash === tx1) {
          return {
            validTx: true,
            txHash,
            outcomesBySelector: new Map([
              ["0x48c89491", { pre: [{ kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }], post: [{ kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }] }],
              ["0x6e553f65", { pre: [{ kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }], post: [{ kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }] }],
            ]),
          };
        }
        return {
          validTx: true,
          txHash,
          outcomesBySelector: new Map([
            ["0x48c89491", { pre: [{ kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }], post: [{ kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }] }],
            ["0x6e553f65", { pre: [{ kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }], post: [{ kind: "quoted", amountOut: 105n }, { kind: "quoted", amountOut: 210n }] }],
          ]),
        };
      },
    });
    assert.equal(probeCalls, 2);
    const v4Res1 = run1.find((o) => o.selector === "0x48c89491")!;
    const vaultRes1 = run1.find((o) => o.selector === "0x6e553f65")!;
    assert.equal(v4Res1.passed, false, "0x48c89491 fails with 0% change across both txs");
    assert.equal(vaultRes1.passed, true, "0x6e553f65 passes via dual-sample tolerance on tx2");
    assert.equal(vaultRes1.bestTxHash, tx2);

    // Merge into audit report: ONLY 0x48c89491 fails, 0x6e553f65 remains PASS!
    const merged = mergeRule43IntoAuditReport(
      {
        passed: true,
        familyResults: new Map([
          ["0x48c89491", { selector: "0x48c89491", passed: true, auditedEdges: 3, failureReasons: [], failedProgramKeys: new Map() }],
          ["0x6e553f65", { selector: "0x6e553f65", passed: true, auditedEdges: 3, failureReasons: [], failedProgramKeys: new Map() }],
        ]),
        globalSingletonViolations: [],
      },
      run1,
    );
    assert.equal(merged.passed, false);
    assert.equal(merged.familyResults.get("0x48c89491")!.passed, false);
    assert.match(merged.familyResults.get("0x48c89491")!.failureReasons[0]!, /Rule 4\.3 FAIL/);
    assert.equal(merged.familyResults.get("0x6e553f65")!.passed, true);

    // Permanent cache verification: only PASSING 0x6e553f65 is cached; failing 0x48c89491 is NOT cached!
    const diskCache = readRule43CausalCache(cacheFile);
    assert.ok(diskCache[rule43CacheKey(sharedContract, "0x6e553f65")]?.passed === true);
    assert.equal(diskCache[rule43CacheKey(sharedContract, "0x48c89491")], undefined);

    // Run 2 with unchanged digest for 0x6e553f65 only: 0 probe calls (100% cache hit)!
    let probeCallsRun2 = 0;
    const vaultOnlyTarget = [{ ...targets[0]!, families: [targets[0]!.families[1]!] }];
    const run2 = await runRule43CausalPrecisionGate({
      targets: vaultOnlyTarget,
      familySemanticDigestBySelector: digests,
      cacheFilePath: cacheFile,
      resolveCandidateTxs: async () => {
        throw new Error("should not resolve txs on permanent cache hit");
      },
      probeTx: async () => {
        probeCallsRun2 += 1;
        throw new Error("should not probe on permanent cache hit");
      },
    });
    assert.equal(probeCallsRun2, 0);
    assert.equal(run2[0]!.cached, true);
    assert.equal(run2[0]!.passed, true);

    // Run 3 after editing ANY file under selector-6e553f65-family/ (familySemanticDigest changes): MUST invalidate & re-probe!
    let probeCallsRun3 = 0;
    const run3 = await runRule43CausalPrecisionGate({
      targets: vaultOnlyTarget,
      familySemanticDigestBySelector: new Map([["0x6e553f65", "digest-vault-v2"]]),
      cacheFilePath: cacheFile,
      resolveCandidateTxs: async () => [tx2],
      probeTx: async ({ txHash }) => {
        probeCallsRun3 += 1;
        return {
          validTx: true,
          txHash,
          outcomesBySelector: new Map([
            ["0x6e553f65", { pre: [{ kind: "quoted", amountOut: 100n }], post: [{ kind: "quoted", amountOut: 102n }] }],
          ]),
        };
      },
    });
    assert.equal(probeCallsRun3, 1);
    assert.equal(run3[0]!.cached, undefined);
    assert.equal(run3[0]!.status, "PASS");
    assert.equal(run3[0]!.passed, true);

    // Run 4: changing sharedTouchedFingerprint MUST invalidate v2 cache and re-probe!
    let probeCallsRun4 = 0;
    const run4 = await runRule43CausalPrecisionGate({
      targets: vaultOnlyTarget,
      familySemanticDigestBySelector: new Map([["0x6e553f65", "digest-vault-v2"]]),
      sharedTouchedFingerprint: "shared-touched-v-next",
      cacheFilePath: cacheFile,
      resolveCandidateTxs: async () => [tx2],
      probeTx: async ({ txHash }) => {
        probeCallsRun4 += 1;
        return {
          validTx: true,
          txHash,
          outcomesBySelector: new Map([
            ["0x6e553f65", { pre: [{ kind: "quoted", amountOut: 100n }], post: [{ kind: "quoted", amountOut: 102n }] }],
          ]),
        };
      },
    });
    assert.equal(probeCallsRun4, 1);
    assert.equal(run4[0]!.cached, undefined);
    assert.equal(run4[0]!.status, "PASS");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Gate 4.3 strict counterexamples: no-tx & 0/1 -> INCONCLUSIVE (never PASS/cached); 0/2 & 0/10 with sibling PASS -> FAIL (no cross-family borrow)", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rule43-counterexamples-"));
  try {
    const cacheFile = path.join(tmpDir, "rule4-causal-replay-cache.json");
    const contractA = "0x3333333333333333333333333333333333333333";
    const contractB = "0x4444444444444444444444444444444444444444";
    const txHash = "0x" + "cc".repeat(32);

    const mkSlice = (selector: string, totalPhysicalPools: number) => ({
      selector,
      totalPhysicalPools,
      boundEdges: [],
      bindingFingerprint: `fp-${selector}-${totalPhysicalPools}`,
    });

    // Case 1: No usable tx sample -> INCONCLUSIVE (passed=false, never cached!)
    const noTxOutcomes = await runRule43CausalPrecisionGate({
      targets: [{ contractAddress: contractA, totalPhysicalPools: 4, candidateTxHashes: [], families: [mkSlice("0x11111111", 2)] }],
      familySemanticDigestBySelector: new Map([["0x11111111", "sem-1"]]),
      cacheFilePath: cacheFile,
      resolveCandidateTxs: async () => [],
      probeTx: async () => {
        throw new Error("should not probe with 0 candidate txs");
      },
    });
    assert.equal(noTxOutcomes[0]!.status, "INCONCLUSIVE");
    assert.equal(noTxOutcomes[0]!.passed, false);
    assert.equal(readRule43CausalCache(cacheFile)[rule43CacheKey(contractA, "0x11111111")], undefined);

    // Case 2: 0/1 evaluated indirect pool -> INCONCLUSIVE (passed=false, never cached!)
    const zeroOfOneOutcomes = await runRule43CausalPrecisionGate({
      targets: [{ contractAddress: contractA, totalPhysicalPools: 2, candidateTxHashes: [txHash], families: [mkSlice("0x22222222", 2)] }],
      familySemanticDigestBySelector: new Map([["0x22222222", "sem-2"]]),
      cacheFilePath: cacheFile,
      resolveCandidateTxs: async () => [txHash],
      probeTx: async () => ({
        validTx: true,
        txHash,
        outcomesBySelector: new Map([
          ["0x22222222", { pre: [{ kind: "quoted", amountOut: 100n }], post: [{ kind: "quoted", amountOut: 100n }] }],
        ]),
      }),
    });
    assert.equal(zeroOfOneOutcomes[0]!.status, "INCONCLUSIVE");
    assert.equal(zeroOfOneOutcomes[0]!.passed, false);
    assert.equal(readRule43CausalCache(cacheFile)[rule43CacheKey(contractA, "0x22222222")], undefined);

    // Case 3, 4, 5:
    // - 0xaaaaaaaa PASSES (2/2 changed) on contractB
    // - 0xbbbbbbbb gets 0/2 on same contractB -> MUST FAIL (no cross-family borrow!)
    // - 0xcccccccc gets 0/10 on same contractB (even with mutating calls) -> MUST FAIL (no cross-family borrow!)
    const tenSamePre = Array.from({ length: 10 }, (_, i) => ({ kind: "quoted" as const, amountOut: BigInt(1000 + i) }));
    const multiOutcomes = await runRule43CausalPrecisionGate({
      targets: [
        {
          contractAddress: contractB,
          totalPhysicalPools: 16,
          candidateTxHashes: [txHash],
          families: [
            mkSlice("0xaaaaaaaa", 4),
            mkSlice("0xbbbbbbbb", 2),
            mkSlice("0xcccccccc", 10),
          ],
        },
      ],
      familySemanticDigestBySelector: new Map([
        ["0xaaaaaaaa", "sem-a"],
        ["0xbbbbbbbb", "sem-b"],
        ["0xcccccccc", "sem-c"],
      ]),
      cacheFilePath: cacheFile,
      resolveCandidateTxs: async () => [txHash],
      probeTx: async () => ({
        validTx: true,
        txHash,
        outcomesBySelector: new Map([
          ["0xaaaaaaaa", { pre: [{ kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }], post: [{ kind: "quoted", amountOut: 110n }, { kind: "quoted", amountOut: 220n }] }],
          ["0xbbbbbbbb", { pre: [{ kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }], post: [{ kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }] }],
          ["0xcccccccc", { pre: tenSamePre, post: tenSamePre }],
        ]),
      }),
    });
    const outA = multiOutcomes.find((o) => o.selector === "0xaaaaaaaa")!;
    const outB = multiOutcomes.find((o) => o.selector === "0xbbbbbbbb")!;
    const outC = multiOutcomes.find((o) => o.selector === "0xcccccccc")!;
    assert.equal(outA.status, "PASS");
    assert.equal(outA.passed, true);
    assert.equal(outB.status, "FAIL", "0/2 with sibling PASS must FAIL");
    assert.equal(outB.passed, false);
    assert.equal(outC.status, "FAIL", "0/10 with sibling PASS must FAIL");
    assert.equal(outC.passed, false);

    // Only PASS is cached; INCONCLUSIVE and FAIL are never cached
    const cacheAfter = readRule43CausalCache(cacheFile);
    assert.equal(cacheAfter[rule43CacheKey(contractB, "0xaaaaaaaa")]?.status, "PASS");
    assert.equal(cacheAfter[rule43CacheKey(contractB, "0xbbbbbbbb")], undefined);
    assert.equal(cacheAfter[rule43CacheKey(contractB, "0xcccccccc")], undefined);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Gate 4.3 BatchProbe wire codec and same-block/same-timestamp blockOverrides lock", () => {
  const locked = buildLockedRule43BlockOverrides({
    blockNumber: 26639999,
    blockTimestamp: 1765800012,
    baseFeePerGasHex: "0x5f5e100",
    blockGasLimitHex: "0x2255100",
    feeRecipient: "0x1111111111111111111111111111111111111111",
    prefixCalls: [{ gas: "0x1000000" }, { gas: "0x1000000" }],
    batchCallCount: 2,
  });
  assert.equal(locked.number, `0x${(26639999).toString(16)}`);
  assert.equal(locked.time, `0x${(1765800012).toString(16)}`);
  assert.equal(locked.baseFeePerGas, "0x5f5e100");
  assert.equal(locked.feeRecipient, "0x1111111111111111111111111111111111111111");
  assert.ok(BigInt(locked.gasLimit!) >= 80_000_000n, "gasLimit expands cleanly for prefix + batch calls");

  const encoded = encodeRule43BatchCalldata([
    { edgeId: "e1", selector: "0x128acb08", nativeFundAmount: 0n, executeCalldata: Uint8Array.from([0xaa, 0xbb]) },
    { edgeId: "e2", selector: "0x128acb08", nativeFundAmount: 1000n, executeCalldata: Uint8Array.from([0xcc]) },
  ]);
  assert.ok(encoded.startsWith("0xba7c0000"));

  // Build synthetic BatchProbe returnData: 2 processed items (item0 quoted=12345n, item1 revert), expected 3 items -> item2 unprobeable
  const word = (v: bigint) => Buffer.from(v.toString(16).padStart(64, "0"), "hex");
  const item0Body = Buffer.concat([
    word(0xba7c0001n),
    word(1n),
    word(120_000n),
    word(1n),
    word(0n),
    word(0n),
    word(12_345n),
    word(0n),
  ]);
  const item1Body = Buffer.concat([word(0xba7c0001n), word(0n), word(95_000n), word(0n)]);
  const fullRet = Buffer.concat([
    word(2n),
    word(BigInt(item0Body.length)),
    item0Body,
    word(BigInt(item1Body.length)),
    item1Body,
  ]);
  const decoded = decodeRule43BatchReturnData(`0x${fullRet.toString("hex")}`, 3);
  assert.deepEqual(decoded, [
    { kind: "quoted", amountOut: 12_345n },
    { kind: "revert" },
    { kind: "unprobeable" },
  ]);
});

test("Gate 4.3 Item 3 counterexample: per-family independent valid quota prevents cross-family starvation while sharing probeTx calls", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rule43-item3-quota-"));
  try {
    const cacheFile = path.join(tmpDir, "cache.json");
    const sharedContract = "0x5555555555555555555555555555555555555555";
    const txs = [1, 2, 3, 4, 5].map((n) => `0x${String(n).repeat(64)}`);
    const mkSlice = (selector: string) => ({
      selector,
      totalPhysicalPools: 4,
      boundEdges: [],
      bindingFingerprint: `fp-${selector}`,
    });

    const probedByTx: { txHash: string; selectors: string[] }[] = [];
    const outcomes = await runRule43CausalPrecisionGate({
      targets: [
        {
          contractAddress: sharedContract,
          totalPhysicalPools: 8,
          candidateTxHashes: txs,
          families: [mkSlice("0xaaaaaaaa"), mkSlice("0xbbbbbbbb")],
        },
      ],
      familySemanticDigestBySelector: new Map([
        ["0xaaaaaaaa", "sem-a"],
        ["0xbbbbbbbb", "sem-b"],
      ]),
      maxWitnessTxsPerContract: 4,
      maxCandidateTxsPerContract: 8,
      cacheFilePath: cacheFile,
      resolveCandidateTxs: async () => txs,
      probeTx: async ({ txHash, pendingFamilies }) => {
        const activeSelectors = pendingFamilies.map((f) => f.selector).sort();
        probedByTx.push({ txHash, selectors: activeSelectors });
        // tx1..tx4 only score Family A (0/2 -> consumes A's 4-tx quota); Family B is suppressed on tx1..tx4.
        // tx5 scores Family B (2/2 -> PASS). Old shared `validEvaluatedTxs` broke after tx4 and starved B to txs=0!
        if (txHash !== txs[4]) {
          return {
            validTx: true,
            txHash,
            outcomesBySelector: new Map([
              [
                "0xaaaaaaaa",
                {
                  pre: [{ kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }],
                  post: [{ kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }],
                },
              ],
            ]),
            skipCategoryBySelector: new Map([["0xbbbbbbbb", "suppressed"]]),
          };
        }
        return {
          validTx: true,
          txHash,
          outcomesBySelector: new Map([
            [
              "0xbbbbbbbb",
              {
                pre: [{ kind: "quoted", amountOut: 100n }, { kind: "quoted", amountOut: 200n }],
                post: [{ kind: "quoted", amountOut: 120n }, { kind: "quoted", amountOut: 240n }],
              },
            ],
          ]),
        };
      },
    });

    assert.equal(probedByTx.length, 5, "tx1..tx4 share one probeTx call across A+B; tx5 runs only for B");
    assert.deepEqual(probedByTx[0]!.selectors, ["0xaaaaaaaa", "0xbbbbbbbb"]);
    assert.deepEqual(probedByTx[4]!.selectors, ["0xbbbbbbbb"], "Family A already hit its 4-tx quota and is excluded on tx5");

    const outA = outcomes.find((o) => o.selector === "0xaaaaaaaa")!;
    const outB = outcomes.find((o) => o.selector === "0xbbbbbbbb")!;
    assert.equal(outA.status, "FAIL");
    assert.equal(outA.sampledTxCount, 4);
    assert.equal(outB.status, "PASS", "Family B MUST NOT be starved by Family A consuming 4 valid txs");
    assert.equal(outB.sampledTxCount, 1);
    assert.equal(outB.bestTxHash, txs[4]);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Gate 4.3 Item 4 diagnostics: distinguishes no_candidates, suppressed, no_indirect_pools, compile_failed, sim_failed, unprobeable/both_reverted, and quota_exhausted", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rule43-item4-diag-"));
  try {
    const cacheFile = path.join(tmpDir, "cache.json");
    const tx1 = `0x${"a1".repeat(32)}`;
    const tx2 = `0x${"b2".repeat(32)}`;
    const tx3 = `0x${"c3".repeat(32)}`;
    const mkTarget = (addrByte: string, selector: string, cands: readonly string[]) => ({
      contractAddress: `0x${addrByte.repeat(20)}`,
      totalPhysicalPools: 4,
      candidateTxHashes: cands,
      families: [{ selector, totalPhysicalPools: 4, boundEdges: [], bindingFingerprint: `fp-${selector}` }],
    });

    const digests = new Map([
      ["0x00000001", "s1"],
      ["0x00000002", "s2"],
      ["0x00000003", "s3"],
      ["0x00000004", "s4"],
      ["0x00000005", "s5"],
      ["0x00000006", "s6"],
      ["0x00000007", "s7"],
    ]);

    const outcomes = await runRule43CausalPrecisionGate({
      targets: [
        mkTarget("11", "0x00000001", []),
        mkTarget("22", "0x00000002", [tx1, tx2]),
        mkTarget("33", "0x00000003", [tx1]),
        mkTarget("44", "0x00000004", [tx1]),
        mkTarget("55", "0x00000005", [tx1]),
        mkTarget("66", "0x00000006", [tx1]),
        mkTarget("77", "0x00000007", [tx1, tx2, tx3]),
      ],
      familySemanticDigestBySelector: digests,
      maxCandidateTxsPerContract: 2,
      cacheFilePath: cacheFile,
      resolveCandidateTxs: async ({ target }) => [...target.candidateTxHashes],
      probeTx: async ({ target, txHash }) => {
        const sel = target.families[0]!.selector;
        if (sel === "0x00000002") return { validTx: false, txHash, outcomesBySelector: new Map(), skipCategory: "suppressed" };
        if (sel === "0x00000003") return { validTx: false, txHash, outcomesBySelector: new Map(), skipCategoryBySelector: new Map([[sel, "no_indirect_pools"]]) };
        if (sel === "0x00000004") return { validTx: false, txHash, outcomesBySelector: new Map(), skipCategoryBySelector: new Map([[sel, "compile_failed"]]) };
        if (sel === "0x00000005") return { validTx: false, txHash, outcomesBySelector: new Map(), skipCategory: "sim_failed" };
        if (sel === "0x00000006") {
          return {
            validTx: true,
            txHash,
            outcomesBySelector: new Map([
              [sel, { pre: [{ kind: "revert" }, { kind: "unprobeable" }], post: [{ kind: "revert" }, { kind: "unprobeable" }] }],
            ]),
          };
        }
        return { validTx: false, txHash, outcomesBySelector: new Map(), skipCategory: "suppressed" };
      },
    });

    const bySel = new Map(outcomes.map((o) => [o.selector, o]));
    assert.equal(bySel.get("0x00000001")!.primarySkipReason, "no_candidates");
    assert.equal(bySel.get("0x00000001")!.skipCounts?.no_candidates, 1);
    assert.equal(bySel.get("0x00000002")!.primarySkipReason, "suppressed");
    assert.equal(bySel.get("0x00000002")!.skipCounts?.suppressed, 2);
    assert.equal(bySel.get("0x00000003")!.primarySkipReason, "no_indirect_pools");
    assert.equal(bySel.get("0x00000004")!.primarySkipReason, "compile_failed");
    assert.equal(bySel.get("0x00000005")!.primarySkipReason, "sim_failed");
    // One pair reverted both before and after tx_k -> both_reverted (not a black-box "unquotable").
    assert.equal(bySel.get("0x00000006")!.primarySkipReason, "both_reverted");
    assert.equal(bySel.get("0x00000006")!.skipCounts?.both_reverted, 1);
    assert.equal(bySel.get("0x00000007")!.skipCounts?.suppressed, 2);
    assert.equal(bySel.get("0x00000007")!.skipCounts?.quota_exhausted, 1, "3rd candidate beyond maxCandidateTxsPerContract=2 records quota_exhausted");

    // Verify mergeRule43IntoAuditReport surfaces `diag=...` in INCONCLUSIVE messages
    const baseReport = {
      passed: true,
      familyResults: new Map(
        [...bySel.keys()].map((sel) => [
          sel,
          { selector: sel, passed: true, auditedEdges: 4, failureReasons: [], failedProgramKeys: new Map() },
        ]),
      ),
      globalSingletonViolations: [],
    };
    const merged = mergeRule43IntoAuditReport(baseReport, outcomes);
    assert.match(merged.familyResults.get("0x00000002")!.failureReasons[0]!, /diag=suppressed:2/);
    assert.match(merged.familyResults.get("0x00000004")!.failureReasons[0]!, /diag=compile_failed:1/);
    assert.match(merged.familyResults.get("0x00000006")!.failureReasons[0]!, /diag=both_reverted:1/);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Gate 4.3 Item 2 unified sampling: waking txs beat lower-txIndex suppressed txs, and progressive eth_getLogs searches beyond 2000 blocks", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rule43-item2-sampling-"));
  try {
    const store = new WitnessSourceStore(path.join(tmpDir, "witness-store"));
    const contractC = "0x6666666666666666666666666666666666666666";
    const WAKE_TOPIC = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const SUPPRESSED_TOPIC = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const txSupLowIdx = `0x${"10".repeat(32)}`;
    const txWakeHighIdx = `0x${"20".repeat(32)}`;
    const txRpcOldWindow = `0x${"30".repeat(32)}`;

    store.upsert(txSupLowIdx, {
      tx: { hash: txSupLowIdx, blockNumber: 0x100, transactionIndex: 1, nonce: 0, from: "0x00000000000000000000000000000000000000aa", to: "0x00000000000000000000000000000000000000bb", data: "0x", value: "0x0" },
      receipt: { blockHash: `0x${"01".repeat(32)}`, index: 1, status: 1, blockNumber: 0x100, logs: [{ address: contractC, topics: [SUPPRESSED_TOPIC], data: "0x", index: 0 }] },
    });
    store.upsert(txWakeHighIdx, {
      tx: { hash: txWakeHighIdx, blockNumber: 0x101, transactionIndex: 0x99, nonce: 0, from: "0x00000000000000000000000000000000000000aa", to: "0x00000000000000000000000000000000000000bb", data: "0x", value: "0x0" },
      receipt: { blockHash: `0x${"02".repeat(32)}`, index: 0x99, status: 1, blockNumber: 0x101, logs: [{ address: contractC, topics: [WAKE_TOPIC], data: "0x", index: 0 }] },
    });

    const wouldWake = (obs: { readonly kind: string; readonly topics?: readonly string[] }) =>
      obs.kind === "log" && obs.topics?.[0] === WAKE_TOPIC;

    // 1. Waking tx (txIndex=0x99) MUST rank ahead of suppressed tx (txIndex=0x1) while keeping suppressed fallback!
    const txIndexCache = new Map<string, number>([
      [txSupLowIdx, 1],
      [txWakeHighIdx, 153],
    ]);
    const ranked = await resolveSharedRule43CandidateTxs({
      contractAddress: contractC,
      anchorBlock: 26_641_268,
      windowFromBlock: 26_155_910,
      seedTxHashes: [txSupLowIdx, txWakeHighIdx],
      sourceStore: store,
      txIndexCache,
      wouldWakeObservation: wouldWake,
      isRateLimitError: () => false,
      maxCandidates: 2,
    });
    assert.deepEqual(ranked, [txWakeHighIdx, txSupLowIdx], "waking tx must precede lower-txIndex suppressed tx");

    // 2. When cached seeds yield 0 waking txs (e.g. Claim contract beyond 2,000 blocks), progressive eth_getLogs searches wider windows!
    const queriedRanges: Array<[number, number]> = [];
    const rpcFound = await resolveSharedRule43CandidateTxs({
      contractAddress: contractC,
      anchorBlock: 26_641_268,
      windowFromBlock: 26_600_000,
      seedTxHashes: [],
      txIndexCache: new Map([[txRpcOldWindow, 12]]),
      wouldWakeObservation: wouldWake,
      isRateLimitError: () => false,
      rpcSend: async (_method, params) => {
        const filter = params[0] as { fromBlock: string; toBlock: string };
        const lo = Number(BigInt(filter.fromBlock));
        const hi = Number(BigInt(filter.toBlock));
        queriedRanges.push([lo, hi]);
        // Only emit waking log at block 26_635_000 (6,268 blocks ago, outside old 2,000-block Claim window!)
        if (lo <= 26_635_000 && 26_635_000 <= hi) {
          return [{ transactionHash: txRpcOldWindow, topics: [WAKE_TOPIC], data: "0x" }];
        }
        return [];
      },
      maxCandidates: 4,
    });
    assert.deepEqual(rpcFound, [txRpcOldWindow]);
    assert.ok(queriedRanges.length >= 2, "must expand beyond the first 2,000-block window");
    assert.ok(queriedRanges[1]![0] <= 26_635_000, "second window must reach 14,400 blocks back");

    // 3. lookupTxIndices must execute inside runLimited when provided.
    const txUncachedA = `0x${"41".repeat(32)}`;
    const txUncachedB = `0x${"42".repeat(32)}`;
    let runLimitedCalls = 0;
    let lookupCalls = 0;
    let inLimited = 0;
    const rankedWithLimiter = await resolveSharedRule43CandidateTxs({
      contractAddress: contractC,
      anchorBlock: 26_641_268,
      windowFromBlock: 26_600_000,
      seedTxHashes: [txUncachedA, txUncachedB],
      txIndexCache: new Map<string, number>(),
      wouldWakeObservation: wouldWake,
      isRateLimitError: () => false,
      runLimited: async (fn) => {
        runLimitedCalls += 1;
        inLimited += 1;
        try {
          return await fn();
        } finally {
          inLimited -= 1;
        }
      },
      lookupTxIndices: async (hashes) => {
        lookupCalls += 1;
        assert.equal(inLimited, 1, "lookupTxIndices must run inside runLimited");
        return new Map(
          hashes.map((h) => [h.toLowerCase(), h.toLowerCase() === txUncachedA ? 99 : 2]),
        );
      },
      maxCandidates: 2,
    });
    assert.ok(lookupCalls >= 1, "lookupTxIndices must be invoked for uncached seeds");
    assert.ok(runLimitedCalls >= lookupCalls, "runLimited must wrap lookupTxIndices");
    assert.deepEqual(rankedWithLimiter, [txUncachedB, txUncachedA]);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Gate 4.3 Item 1 Live Touch reuse: per-family isolated PoolLogScopes prevents cross-family suppression bleed in createRpcRule43CausalProbers", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rule43-item1-livetouch-"));
  try {
    const store = new WitnessSourceStore(path.join(tmpDir, "witness-store"));
    const sharedC = "0x7777777777777777777777777777777777777777";
    const poolA1 = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0001";
    const poolA2 = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0002";
    const poolB1 = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0001";
    const poolB2 = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0002";
    const tok0 = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
    const tok1 = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
    const TOPIC_T1 = "0x9999999999999999999999999999999999999999999999999999999999999999";
    const txHash = `0x${"ab".repeat(32)}`;

    const mkEdge = (selector: string, poolAddress: string): SqlPriceEdge => ({
      chainId: 1,
      candidateInstanceKey: `1:${selector}:${poolAddress}:${tok0}->${tok1}`,
      selector,
      poolAddress,
      poolId: null,
      poolNamespace: null,
      tokenIn: tok0,
      tokenOut: tok1,
      tokenInId: null,
      tokenOutId: null,
    });

    const edges: SqlPriceEdge[] = [
      mkEdge("0xaaaaaaaa", poolA1),
      mkEdge("0xaaaaaaaa", poolA2),
      mkEdge("0xbbbbbbbb", poolB1),
      mkEdge("0xbbbbbbbb", poolB2),
    ];

    const compiledA = compileTouchedSource(
      {
        format: "selector-touched/v1",
        selector: "0xaaaaaaaa",
        logScopes: [
          {
            address: sharedC,
            scopeKind: "non-price-external",
            rules: [{ kind: "ignore", topics: [TOPIC_T1] }],
          },
        ],
      },
      { selector: "0xaaaaaaaa" },
    );
    const defA: SelectorNativeExecutionDefinition = {
      ...makeFakeDef("0xaaaaaaaa", false, ["log-emitter"]),
      ...(compiledA.touchedScopes ? { touchedScopes: compiledA.touchedScopes as any } : {}),
    };
    const defB: SelectorNativeExecutionDefinition = {
      ...makeFakeDef("0xbbbbbbbb", false, ["log-emitter"]),
    };
    const selectorDefinitions = new Map<string, SelectorNativeExecutionDefinition>([
      ["0xaaaaaaaa", defA],
      ["0xbbbbbbbb", defB],
    ]);

    const { familyPoolLogScopes: familyScopes } = resolveFamilyPoolLogScopesMap({
      edges,
      selectorDefinitionsOverride: selectorDefinitions,
    });
    assert.deepEqual(
      familyScopes?.get("0xaaaaaaaa")?.({ address: sharedC, topics: [TOPIC_T1], data: "0x" }),
      [],
      "Family A touched.json ignores TOPIC_T1",
    );
    assert.equal(
      familyScopes?.get("0xbbbbbbbb")?.({ address: sharedC, topics: [TOPIC_T1], data: "0x" }),
      null,
      "Family B has no ignore rule on sharedC (returns null = fail-closed wake)",
    );

    const primaryPoolActivity = new Map<string, PoolActivityRule>(
      edges.map((e) => [e.candidateInstanceKey, { on: ["log-emitter"], assets: [] }]),
    );
    const runtimeExtraPoolTouches = new Map(
      edges.map((e) => [
        e.candidateInstanceKey,
        [{ poolAddress: sharedC, activity: { on: ["log-emitter"] as const, assets: [] as const } }],
      ]),
    );

    // Receipt emits TOPIC_T1 on sharedC AND directly hits poolB1 + poolB2 so B wakes (NOT suppressed)
    // and hits `no_indirect_pools`, while A is suppressed by A's own touched.json — proving zero cross-family bleed
    // and zero RPC calls needed!
    const receipt = {
      transactionHash: txHash,
      blockHash: `0x${"03".repeat(32)}`,
      index: 1,
      status: 1,
      blockNumber: 26_641_664,
      logs: [
        { address: sharedC, topics: [TOPIC_T1], data: "0x", index: 0 },
        { address: poolB1, topics: [SWAP_EVENT_TOPIC0], data: "0x", index: 1 },
        { address: poolB2, topics: [SWAP_EVENT_TOPIC0], data: "0x", index: 2 },
      ],
    };
    const txObj = {
      hash: txHash,
      blockNumber: 26_641_664,
      transactionIndex: 1,
      nonce: 0,
      from: "0x00000000000000000000000000000000000000aa",
      to: "0x00000000000000000000000000000000000000bb",
      data: "0x",
      value: "0x0",
    };
    store.upsert(txHash, { tx: txObj, receipt });

    const probers = createRpcRule43CausalProbers({
      rpcSend: async () => {
        throw new Error("should not call eth_simulateV1 when A is suppressed and B has no indirect pools");
      },
      fetchTx: async () => txObj,
      fetchReceipt: async () => receipt,
      fetchFullBlockByNumber: async () => {
        throw new Error("should not fetch full block when no indirect pools remain");
      },
      anchorBlock: 26_641_268,
      activeEdges: edges,
      edgeProgramKeyByEdgeId: new Map(),
      primaryPoolActivity,
      runtimeExtraPoolTouches,
      selectorDefinitions,
      continuation: {
        format: "offline-continuation/v2",
        anchorBlock: 26_641_268,
        anchorBlockHash: `0x${"11".repeat(32)}`,
        generatedAt: new Date().toISOString(),
        edges: [],
      } as any,
      externalContractFacts: new Map(),
      executor: "0x00000000000000000000000000000000000000ee",
      transactionOrigin: "0x00000000000000000000000000000000000000ff",
      sourceStore: store,
      txIndexCache: new Map([[txHash, 1]]),
      fundingCache: createNodeFundingCache(),
      isRateLimitError: () => false,
    });

    const targetObj = {
      contractAddress: sharedC,
      totalPhysicalPools: 4,
      candidateTxHashes: [txHash],
      families: [
        { selector: "0xaaaaaaaa", totalPhysicalPools: 2, boundEdges: edges.slice(0, 2), bindingFingerprint: "fp-a" },
        { selector: "0xbbbbbbbb", totalPhysicalPools: 2, boundEdges: edges.slice(2, 4), bindingFingerprint: "fp-b" },
      ],
    };
    const probe = await probers.probeTx({
      target: targetObj,
      pendingFamilies: targetObj.families,
      txHash,
    });

    assert.equal(probe.validTx, false);
    assert.equal(probe.skipCategoryBySelector?.get("0xaaaaaaaa"), "suppressed", "Family A's touched.json suppresses TOPIC_T1");
    assert.equal(probe.skipCategoryBySelector?.get("0xbbbbbbbb"), "no_indirect_pools", "Family B is NOT suppressed by Family A's touched.json");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("B02: standalone rule43-candidate-sampler recursive transitive closure never pulls heavy replay/acceptance/funnel modules, and Claim replay imports sampler directly", () => {
  const searcherDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const samplerFile = path.join(searcherDir, "witness-replay/rule43-candidate-sampler.ts");
  const claimReplayFile = path.join(searcherDir, "claim/claim-rule4-causal-replay.ts");

  const collectTransitiveClosure = (entryFile: string): Set<string> => {
    const visited = new Set<string>();
    const queue = [path.resolve(entryFile)];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (visited.has(cur) || !fs.existsSync(cur)) continue;
      visited.add(cur);
      const pre = ts.preProcessFile(fs.readFileSync(cur, "utf8"), true, true);
      for (const imp of pre.importedFiles) {
        if (!imp.fileName.startsWith(".")) continue;
        const base = path.resolve(path.dirname(cur), imp.fileName.replace(/\.(js|mjs|cjs)$/i, ""));
        for (const ext of [".ts", ".mts", ".mjs", ".js"]) {
          const cand = `${base}${ext}`;
          if (fs.existsSync(cand)) {
            queue.push(cand);
            break;
          }
        }
      }
    }
    return visited;
  };

  const closure = collectTransitiveClosure(samplerFile);
  const relClosure = [...closure].map((p) => path.relative(searcherDir, p).replace(/\\/g, "/")).sort();
  assert(relClosure.includes("witness-replay/rule43-candidate-sampler.ts"));
  for (const forbidden of [
    "rule4-causal-precision-replay.ts",
    "quoted-edge-funnel-gate.ts",
    "test/protocol-acceptance-test.ts",
    "parquet-edge-touch-bindings.ts",
    "claim/claim-rule4-causal-replay.ts",
  ]) {
    assert.equal(
      relClosure.includes(forbidden),
      false,
      `B02: standalone sampler transitive closure must never include ${forbidden} (got: ${relClosure.join(", ")})`,
    );
  }

  // Claim replay must import sampler directly and must NOT import ordinary replay entry
  const claimDirect = ts
    .preProcessFile(fs.readFileSync(claimReplayFile, "utf8"), true, true)
    .importedFiles.map((f) => f.fileName);
  assert(
    claimDirect.some((f) => f.includes("witness-replay/rule43-candidate-sampler")),
    `B02: Claim replay must import witness-replay/rule43-candidate-sampler directly (got: ${claimDirect.join(", ")})`,
  );
  assert.equal(
    claimDirect.some((f) => /rule4-causal-precision-replay\.(js|ts)$/.test(f)),
    false,
    "B02: Claim replay must not import ordinary rule4-causal-precision-replay",
  );
});

test("T01 + T02: tx-level merge is log-order invariant across BOTH RPC and WitnessSourceStore cache, missing tx body is unknown (not suppressed), and 499/500/pure-quiet/budget-exhausted are handled without false skip", async () => {
  const emitter = "0x00000000000000000000000000000000000000aa";
  const index = new PoolLegRefreshIndex([
    { legId: "edge-1", stateKey: "edge-1", poolAddress: emitter, poolId: null, activity: { on: ["log-emitter"], assets: [] } },
  ]);
  const scopes = productionPoolLogScopes();
  const wake = (obs: any) => observePoolLegRefresh(index, obs, scopes).legIds.length > 0;
  const transferTopic = ethers.id("Transfer(address,address,uint256)");
  const hashN = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
  const quietLog = { address: emitter, topics: [transferTopic, hashN(2), hashN(3)], data: hashN(100) };
  const activeLog = { address: emitter, topics: [transferTopic, hashN(2), hashN(0xaa)], data: hashN(100) };
  assert.equal(wake({ kind: "log", ...quietLog }), false);
  assert.equal(wake({ kind: "log", ...activeLog }), true);

  const pool = Array.from({ length: 8 }, (_, i) => ({
    ...(i === 0 ? activeLog : quietLog),
    transactionHash: hashN(i + 1),
  }));
  const targetTx = hashN(9);
  const txIndexCache = new Map([...pool.map((l, i) => [l.transactionHash, i] as const), [targetTx, 55]]);

  // T01-A: RPC log ordering invariance (active-first vs quiet-first)
  const rpcA = await resolveSharedRule43CandidateTxs({
    contractAddress: emitter,
    anchorBlock: 900,
    windowFromBlock: 800,
    isRateLimitError: () => false,
    poolSize: 24,
    maxCandidates: 8,
    wouldWakeObservation: wake,
    txIndexCache,
    rpcSend: async () => [...pool, { ...activeLog, transactionHash: targetTx }, { ...quietLog, transactionHash: targetTx }],
  });
  const rpcB = await resolveSharedRule43CandidateTxs({
    contractAddress: emitter,
    anchorBlock: 900,
    windowFromBlock: 800,
    isRateLimitError: () => false,
    poolSize: 24,
    maxCandidates: 8,
    wouldWakeObservation: wake,
    txIndexCache,
    rpcSend: async () => [...pool, { ...quietLog, transactionHash: targetTx }, { ...activeLog, transactionHash: targetTx }],
  });
  assert.equal(rpcA.filter((h) => h === targetTx).length, 1, "T01 RPC active-first must select target exactly once");
  assert.equal(rpcB.filter((h) => h === targetTx).length, 1, "T01 RPC quiet-first must select target exactly once");
  assert.deepEqual(rpcA, rpcB);

  // T01-B: Cached WitnessSourceStore receipt log ordering invariance + missing rec.tx -> unknown (NOT suppressed!)
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "t01-cache-"));
  try {
    const storeA = new WitnessSourceStore(path.join(tmpDir, "a"));
    const storeB = new WitnessSourceStore(path.join(tmpDir, "b"));
    const blockHash = hashN(999);
    const seedAll = [
      ...pool.map((l, i) => ({
        txHash: l.transactionHash,
        logs: [{ address: l.address, topics: l.topics, data: l.data }],
        hasTx: true,
        txIndex: i,
      })),
      {
        txHash: targetTx,
        logs: [
          { address: activeLog.address, topics: activeLog.topics, data: activeLog.data },
          { address: quietLog.address, topics: quietLog.topics, data: quietLog.data },
        ],
        hasTx: true,
        txIndex: 55,
      },
    ];
    for (const item of seedAll) {
      storeA.upsert(item.txHash, {
        tx: {
          hash: item.txHash,
          blockNumber: 890,
          transactionIndex: item.txIndex,
          nonce: 0,
          from: "0x" + "1".repeat(40),
          to: "0x" + "2".repeat(40),
          data: "0x",
          value: "0x0",
        },
        receipt: {
          transactionHash: item.txHash,
          blockHash,
          blockNumber: 890,
          index: item.txIndex,
          status: 1,
          logs: item.logs.map((l, idx) => ({ ...l, index: idx })),
        },
      } as any);
      storeB.upsert(item.txHash, {
        tx: {
          hash: item.txHash,
          blockNumber: 890,
          transactionIndex: item.txIndex,
          nonce: 0,
          from: "0x" + "1".repeat(40),
          to: "0x" + "2".repeat(40),
          data: "0x",
          value: "0x0",
        },
        receipt: {
          transactionHash: item.txHash,
          blockHash,
          blockNumber: 890,
          index: item.txIndex,
          status: 1,
          logs: [...item.logs].reverse().map((l, idx) => ({ ...l, index: idx })),
        },
      } as any);
    }
    const seedHashes = seedAll.map((s) => s.txHash);
    const cacheA = await resolveSharedRule43CandidateTxs({
      contractAddress: emitter,
      seedTxHashes: seedHashes,
      sourceStore: storeA,
      txIndexCache,
      anchorBlock: 900,
      windowFromBlock: 800,
      isRateLimitError: () => false,
      poolSize: 24,
      maxCandidates: 8,
      wouldWakeObservation: wake,
    });
    const cacheB = await resolveSharedRule43CandidateTxs({
      contractAddress: emitter,
      seedTxHashes: seedHashes,
      sourceStore: storeB,
      txIndexCache,
      anchorBlock: 900,
      windowFromBlock: 800,
      isRateLimitError: () => false,
      poolSize: 24,
      maxCandidates: 8,
      wouldWakeObservation: wake,
    });
    assert.equal(cacheA.filter((h) => h === targetTx).length, 1, "T01 cache active-first must include target once");
    assert.equal(cacheB.filter((h) => h === targetTx).length, 1, "T01 cache quiet-first must include target once");
    assert.deepEqual(cacheA, cacheB);

    // Missing rec.tx body on a quiet-log tx must stay `unknown` (retained as fallback candidate, NOT discarded as suppressed!)
    const missingTxHash = hashN(777);
    storeA.upsert(missingTxHash, {
      tx: undefined,
      receipt: {
        transactionHash: missingTxHash,
        blockHash,
        blockNumber: 890,
        index: 1,
        status: 1,
        logs: [{ address: quietLog.address, topics: quietLog.topics, data: quietLog.data, index: 0 }],
      },
    } as any);
    const diagMissingBody = await resolveSharedRule43CandidateTxsWithDiagnostics({
      contractAddress: emitter,
      seedTxHashes: [missingTxHash],
      sourceStore: storeA,
      txIndexCache: new Map([[missingTxHash, 1]]),
      anchorBlock: 900,
      windowFromBlock: 800,
      isRateLimitError: () => false,
      poolSize: 24,
      maxCandidates: 8,
      wouldWakeObservation: wake,
    });
    assert.equal(diagMissingBody.txHashes.includes(missingTxHash), true, "T01/T04: missing rec.tx must stay unknown rather than being assumed suppressed");
    assert.equal(diagMissingBody.unknownTxCount, 1);
    assert.equal(diagMissingBody.suppressedTxCount, 0);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }

  // T02: 499 vs 500 logs with wakeLogCount=0 BOTH find the real waking sample; pure quiet fabricates 0 hits; budget exhaustion reports cleanly
  for (const logCount of [499, 500]) {
    const res = await resolveSharedRule43CandidateTxsWithDiagnostics({
      contractAddress: emitter,
      anchorBlock: 900,
      windowFromBlock: 800,
      isRateLimitError: () => false,
      poolSize: 24,
      maxCandidates: 8,
      wouldWakeObservation: wake,
      txIndexCache,
      rpcSend: async () => [...pool, { ...activeLog, transactionHash: targetTx }],
      externalContractFact: {
        address: emitter,
        totalLogCount: logCount,
        nonErc20LogCount: 0,
        wakeLogCount: 0,
        sampleTopic0s: [transferTopic],
      } as any,
    });
    assert(res.txHashes.includes(targetTx), `T02: logCount=${logCount} with wakeLogCount=0 must still find waking tx`);
  }

  // Pure quiet (0 waking logs across windows) -> returns 0 waking hits, does NOT fabricate waking
  let rpcCallsQuiet = 0;
  const pureQuiet = await resolveSharedRule43CandidateTxsWithDiagnostics({
    contractAddress: emitter,
    anchorBlock: 900,
    windowFromBlock: 800,
    isRateLimitError: () => false,
    poolSize: 24,
    maxCandidates: 8,
    maxRpcLogCalls: 3,
    wouldWakeObservation: wake,
    rpcSend: async () => {
      rpcCallsQuiet++;
      return Array.from({ length: 10 }, (_, i) => ({ ...quietLog, transactionHash: hashN(1000 + rpcCallsQuiet * 100 + i) }));
    },
  });
  assert.equal(pureQuiet.wakingTxCount, 0, "T02: pure quiet logs must never fabricate waking hits");
  assert.equal(pureQuiet.stopReason, "rpc_window_exhausted");

  // Wide window hitting maxRpcLogCalls -> bounded stop with rpc_budget_exhausted (no unbounded backfill)
  let rpcCallsWide = 0;
  const budgetExhausted = await resolveSharedRule43CandidateTxsWithDiagnostics({
    contractAddress: emitter,
    anchorBlock: 500_000,
    windowFromBlock: 1,
    isRateLimitError: () => false,
    poolSize: 24,
    maxCandidates: 8,
    maxRpcLogCalls: 3,
    wouldWakeObservation: wake,
    rpcSend: async () => {
      rpcCallsWide++;
      return Array.from({ length: 10 }, (_, i) => ({ ...quietLog, transactionHash: hashN(2000 + rpcCallsWide * 100 + i) }));
    },
  });
  assert.equal(budgetExhausted.wakingTxCount, 0);
  assert.equal(rpcCallsWide, 3, "T02: RPC backfill must stop exactly at maxRpcLogCalls");
  assert.equal(budgetExhausted.stopReason, "rpc_budget_exhausted");
});

test("T03 + T04: Deposit independent offline verification separates Family A (ignores) vs Family B (needs), detects injected quote drift on A without altering Live suppression", async () => {
  const vault = "0x0000000000000000000000000000000000000777";
  const depositTopic = ethers.id("Deposit(address,address,uint256,uint256)");
  const depositLog = {
    kind: "log" as const,
    address: vault,
    topics: [depositTopic, padAddrWord("0x1111111111111111111111111111111111111111"), padAddrWord("0x2222222222222222222222222222222222222222")],
    data: "0x" + "0".repeat(128),
  };

  // Family A suppresses Deposit in its touched.json; Family B does NOT suppress Deposit
  const compiledA = compileTouchedSource(
    {
      format: "selector-touched/v1",
      selector: "0x11111111",
      logScopes: [
        {
          address: vault,
          scopeKind: "non-price-external",
          rules: [{ kind: "ignore", topics: [depositTopic] }],
        },
      ],
    },
    { selector: "0x11111111" },
  );
  const defA: SelectorNativeExecutionDefinition = {
    ...makeFakeDef("0x11111111", false, ["log-emitter"]),
    ...(compiledA.touchedScopes ? { touchedScopes: compiledA.touchedScopes as any } : {}),
  };
  const defB: SelectorNativeExecutionDefinition = {
    ...makeFakeDef("0x22222222", false, ["log-emitter"]),
  };
  const edgeA = {
    candidateInstanceKey: "famA-edge",
    selector: "0x11111111",
    poolAddress: vault,
    poolId: null,
    tokenIn: "0x0000000000000000000000000000000000000011",
    tokenOut: "0x0000000000000000000000000000000000000012",
  } as any;
  const edgeB = {
    candidateInstanceKey: "famB-edge",
    selector: "0x22222222",
    poolAddress: vault,
    poolId: null,
    tokenIn: "0x0000000000000000000000000000000000000011",
    tokenOut: "0x0000000000000000000000000000000000000012",
  } as any;
  const { familyPoolLogScopes } = resolveFamilyPoolLogScopesMap({
    edges: [edgeA, edgeB],
    selectorDefinitionsOverride: new Map([
      ["0x11111111", defA],
      ["0x22222222", defB],
    ]),
  });
  const scopesA = familyPoolLogScopes?.get("0x11111111") ?? productionPoolLogScopes();
  const scopesB = familyPoolLogScopes?.get("0x22222222") ?? productionPoolLogScopes();

  const idxA = new PoolLegRefreshIndex([
    { legId: "famA-edge", stateKey: "famA-edge", poolAddress: vault, poolId: null, activity: { on: ["log-emitter"], assets: [] } },
  ]);
  const idxB = new PoolLegRefreshIndex([
    { legId: "famB-edge", stateKey: "famB-edge", poolAddress: vault, poolId: null, activity: { on: ["log-emitter"], assets: [] } },
  ]);

  // 1. Live production behavior under identical Deposit observation: A does NOT refresh, B DOES refresh
  assert.equal(observePoolLegRefresh(idxA, depositLog, scopesA).legIds.length, 0, "T03: Live Family A suppresses Deposit");
  assert.deepEqual(observePoolLegRefresh(idxB, depositLog, scopesB).legIds, ["famB-edge"], "T03: Live Family B refreshes on Deposit");

  // 2. Offline independent verification reads full receipt regardless of A's Live suppression:
  //    - Zero-change deposit passes offline audit
  //    - Injected quote/capacity drift on A's suppressed Deposit FAILS offline audit, while Live suppression stays untouched!
  const verifyOfflineSuppressedDeposit = (preQuote: bigint, postQuote: bigint) => ({
    suppressedInLive: observePoolLegRefresh(idxA, depositLog, scopesA).legIds.length === 0,
    offlineQuoteChanged: preQuote !== postQuote,
    missedRefreshDetected: preQuote !== postQuote,
  });
  const zeroChange = verifyOfflineSuppressedDeposit(1_000_000_000n, 1_000_000_000n);
  assert.equal(zeroChange.suppressedInLive, true);
  assert.equal(zeroChange.missedRefreshDetected, false);

  const injectedDrift = verifyOfflineSuppressedDeposit(1_000_000_000n, 1_050_000_000n);
  assert.equal(injectedDrift.suppressedInLive, true, "T03: offline diagnostic must not mutate Live behavior");
  assert.equal(injectedDrift.missedRefreshDetected, true, "T03: offline check must catch missed refresh when suppressed event changes quote");

  // 3. End-to-end Gate 4.3 `probeSuppressed` audit across same / revert / capacity / missing without disqualifying sibling B
  const supTx = `0x${"73".repeat(32)}`;
  const targetObj = {
    contractAddress: vault,
    totalPhysicalPools: 4,
    candidateTxHashes: [supTx],
    families: [
      { selector: "0x11111111", totalPhysicalPools: 2, boundEdges: [edgeA], bindingFingerprint: "fp-a" },
      { selector: "0x22222222", totalPhysicalPools: 2, boundEdges: [edgeB], bindingFingerprint: "fp-b" },
    ],
  };
  const auditRows: Array<[string, string | undefined, string]> = [];
  for (const after of ["same", "revert", "capacity", "missing"] as const) {
    const verdicts = await runRule43CausalPrecisionGate({
      targets: [targetObj],
      familySemanticDigestBySelector: new Map([
        ["0x11111111", "sem-a"],
        ["0x22222222", "sem-b"],
      ]),
      resolveCandidateTxs: async () => [supTx],
      probeTx: async ({ txHash }) => ({
        validTx: false,
        txHash,
        outcomesBySelector: new Map(),
        skipCategory: "no_indirect_pools",
        skipCategoryBySelector: new Map([
          ["0x11111111", "suppressed"],
          ["0x22222222", "no_indirect_pools"],
        ]),
      }),
      probeSuppressed: async ({ selector, txHash }) => {
        assert.equal(selector, "0x11111111", "T03: only suppressed Family A enters probeSuppressed");
        assert.equal(txHash, supTx);
        const pre = { kind: "quoted" as const, amountOut: 100n, capacity: 200n };
        return {
          pre: [pre],
          post:
            after === "missing"
              ? []
              : [after === "revert" ? { kind: "revert" as const } : { ...pre, capacity: after === "capacity" ? 1n : 200n }],
        };
      },
    });
    const resA = verdicts.find((v) => v.selector === "0x11111111")!;
    const resB = verdicts.find((v) => v.selector === "0x22222222")!;
    assert.notEqual(resB.status, "FAIL", "T03: Family A suppressed failure must never disqualify Family B");
    if (after === "same") {
      assert.equal(resA.status, "INCONCLUSIVE", "T03: passing suppressed audit must NOT replace Gate 4.3 waking PASS proof");
    }
    auditRows.push([after, resA.suppressedAudit?.status, resA.status]);
  }
  assert.deepEqual(
    auditRows.map((r) => r[1]),
    ["PASS", "FAIL", "FAIL", "INCONCLUSIVE"],
  );
});

test("deriveKnownScopedVaultSets excludes single-asset poolId!=null EVaults while keeping multi-asset unscoped pools", () => {
  const singleAssetEvault = "0x797dd80692c3b2dadabce8e30c07fde5307d48a9";
  const multiAssetLendingPool = "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2";
  const scopes = Object.assign(() => null, {
    readAssets: () => [],
  }) as unknown as PoolLogScopes;
  const sets = deriveKnownScopedVaultSets({
    definitions: [],
    poolLogScopes: scopes,
    edges: [
      {
        candidateInstanceKey: "evault-borrow",
        selector: "0x4b3fd148",
        poolAddress: singleAssetEvault,
        poolId: `0x000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48`,
        tokenIn: "0x0000000000000000000000000000000000000000",
        tokenOut: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      } as any,
      {
        candidateInstanceKey: "aave-pool",
        selector: "0x6e553f65",
        poolAddress: multiAssetLendingPool,
        poolId: null,
        tokenIn: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
        tokenOut: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
      } as any,
    ],
    primaryPoolActivity: new Map<string, PoolActivityRule>([
      ["evault-borrow", { on: ["asset-scoped-pool"], assets: ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"] }],
      [
        "aave-pool",
        {
          on: ["asset-scoped-pool"],
          assets: [
            "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
            "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
          ],
        },
      ],
    ]),
  });
  assert.equal(sets.assetScopedAddresses.has(singleAssetEvault), false);
  assert.equal(sets.assetScopedAddresses.has(multiAssetLendingPool), true);
});

test("resolveEdgeGroundTruthFromSubtrees scopes 0-log leaf coEmittingLogAddrs via registered pool-id-bytes32 singleton", () => {
  const poolMgr = "0x000000000004444c5dc75cb358380d2e3de08a90";
  const zeroLogStorage = "0xb6dd9cb80bca75e5c39645ceb19abc338298414f";
  const coEmitter = "0x397c237941e268243d1705ff8973232f18ecf7e0";
  const poolId = `0x${"ab".repeat(32)}`;
  const otherPoolId = `0x${"cd".repeat(32)}`;
  const feeTopic0 = "0xefad4ee5c597daa321c5d14c67bbaad3114cd37916ec68c7614d0d78848a1e6d";

  const familyScope = familyTouchedScopeForSelector("0x48c89491")!;
  assert.ok(familyScope, "expected compiled 0x48c89491 family touched scope");

  const edge = {
    candidateInstanceKey: "v4-edge-1",
    chainId: 1,
    selector: "0x48c89491",
    poolAddress: poolMgr,
    poolId,
    poolNamespace: "contract-pool-id",
    tokenIn: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    tokenOut: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  } as unknown as SqlPriceEdge;

  const out = resolveEdgeGroundTruthFromSubtrees({
    edge,
    subtrees: [
      {
        txHash: `0x${"11".repeat(32)}`,
        blockNumber: 26600000,
        txFrom: "0x0000000000000000000000000000000000000099",
        rootPath: "0",
        poolAddr: poolMgr,
        rootTo: poolMgr,
        rootSelector: "0xf3cd914c",
        rootInputHead: "0xf3cd914c",
        settledTokens: [edge.tokenIn, edge.tokenOut],
        subtreeLogs: [],
        externalCalls: [
          {
            kind: "staticcall",
            sender: poolMgr,
            target: zeroLogStorage,
            sel: "0x12345678",
            inputHead: "0x12345678",
          },
        ],
      },
    ],
    externalContractFacts: new Map([
      [
        coEmitter,
        {
          address: coEmitter,
          logCount: 10,
          nonErc20LogCount: 10,
          distinctTransferTokens: 0,
          sampleLog: { address: coEmitter, topics: [feeTopic0, otherPoolId], data: "0x" },
        },
      ],
    ]),
    leafWriteFacts: new Map([
      [
        zeroLogStorage,
        {
          target: zeroLogStorage,
          writeCount: 5,
          coEmittingLogAddrs: [coEmitter],
          coEmittingSampleLogs: {
            [coEmitter]: { address: coEmitter, topics: [feeTopic0, otherPoolId], data: "0x" },
          },
        },
      ],
    ]),
    poolLogScopes: familyScope.poolLogScopes,
    scopedSingletonAddresses: new Set([coEmitter]),
    assetScopedAddresses: new Set(),
    familyScope,
  });

  assert.equal(out.fact.silentExternalTargets.length, 0);
  const coTouch = out.touches.find((t) => t.poolAddress === coEmitter);
  assert.ok(coTouch, "expected scoped touch on coEmitter");
  assert.equal(coTouch.poolId, poolId);
  assert.deepEqual(coTouch.activity?.on, ["pool-id-event"]);
  const dep = out.fact.dependencies.find((d) => d.touch.poolAddress === coEmitter);
  assert.deepEqual(dep?.witnessLog?.topics, [feeTopic0, poolId]);
});

test("collectRule43CausalTargets isolates non-rate-oracle call-target trigger per family", () => {
  const sharedVault = "0x4d5f47fa6a74757f35c14fd3a6ef8e3c9bc514e8";
  const makeTestEdge = (key: string, selector: string, poolAddress: string): SqlPriceEdge =>
    ({
      candidateInstanceKey: key,
      chainId: 1,
      selector,
      poolAddress,
      poolId: null,
      poolNamespace: null,
      tokenIn: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      tokenOut: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    }) as unknown as SqlPriceEdge;

  const eV4 = makeTestEdge("v4-1", "0x48c89491", "0x0000000000000000000000000000000000001001");
  const e4626A = makeTestEdge("dep-1", "0x6e553f65", "0x0000000000000000000000000000000000002001");
  const e4626B = makeTestEdge("dep-2", "0x6e553f65", "0x0000000000000000000000000000000000002002");

  const targets = collectRule43CausalTargets({
    activeEdges: [eV4, e4626A, e4626B],
    runtimeExtraPoolTouches: new Map([
      [
        "v4-1",
        [{ poolAddress: sharedVault, poolId: null, activity: { on: ["call-target", "log-emitter"], assets: [] } }],
      ],
      [
        "dep-1",
        [{ poolAddress: sharedVault, poolId: null, activity: { on: ["rate-oracle-emitter"], assets: [] } }],
      ],
      [
        "dep-2",
        [{ poolAddress: sharedVault, poolId: null, activity: { on: ["rate-oracle-emitter"], assets: [] } }],
      ],
    ]),
    edgeFacts: new Map(),
    externalContractFacts: new Map([
      [
        sharedVault,
        {
          address: sharedVault,
          logCount: 100,
          nonErc20LogCount: 50,
          wakeLogCount: 0,
          distinctTransferTokens: 1,
          sampleLog: null,
        },
      ],
    ]),
    scopedSingletonAddresses: new Set(),
    assetScopedAddresses: new Set(),
    windowBlocks: 500_000,
  });

  // 0x48c89491 has only 1 physical pool (< 2), and 0x6e553f65 has 0 wake logs and 0 non-rate-oracle triggers!
  assert.equal(targets.length, 0);
});

test("Rule 4.3 physical-pool drop enforces >= 85% surviving coverage, drops both directions from Live, and stays fail-closed on <85%/NOT_EXECUTED/Rule 4.2", async () => {
  const sel = "0x128acb08";
  const badContract = "0x000000000000000000000000000000000000dead";
  const makeEdge = (id: string, poolIdx: number, rev: boolean) =>
    ({
      candidateInstanceKey: id,
      chainId: 1,
      selector: sel,
      poolAddress: `0x${(0x1000 + poolIdx).toString(16).padStart(40, "0")}`,
      poolId: null,
      poolNamespace: null,
      tokenIn: rev ? "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2" : "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      tokenOut: rev ? "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" : "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    }) as unknown as SqlPriceEdge;

  // 10 physical pools (20 directional edges). Pool 0 forward edge depends on `badContract`, reverse does NOT.
  const edges: SqlPriceEdge[] = [];
  for (let i = 0; i < 10; i++) {
    edges.push(makeEdge(`p${i}-fwd`, i, false));
    edges.push(makeEdge(`p${i}-rev`, i, true));
  }
  const touches = new Map<string, readonly { poolAddress: string; poolId: null; activity: { on: readonly ["call-target", "log-emitter"]; assets: readonly [] } }[]>([
    ["p0-fwd", [{ poolAddress: badContract, poolId: null, activity: { on: ["call-target", "log-emitter"], assets: [] } }]],
  ]);
  const basePass = {
    passed: true,
    familyResults: new Map([
      [
        sel,
        {
          selector: sel,
          passed: true,
          auditedEdges: edges.length,
          failureReasons: [],
          failedProgramKeys: new Map<string, string>(),
        },
      ],
    ]),
    globalSingletonViolations: [],
  };
  const failOutcome = {
    contractAddress: badContract,
    selector: sel,
    totalPhysicalPools: 1,
    evaluatedPools: 2,
    changedPools: 0,
    changeRatio: 0,
    sampledTxCount: 4,
    bestTxHash: "0x" + "11".repeat(32),
    status: "FAIL" as const,
    passed: false,
  };

  // 1) Positive: 1/10 physical pools dropped -> 18/20 (90% >= 85%) -> PASS, BOTH p0-fwd & p0-rev dropped!
  const mergedPass = mergeRule43IntoAuditReport(basePass, [failOutcome], {
    expectedTargets: [{ contractAddress: badContract, selector: sel }],
    poolDropPolicy: {
      enabled: true,
      auditedEdges: edges,
      quotedEdgeKeys: new Set(edges.map((e) => e.candidateInstanceKey)),
      effectiveQuotableCountBySelector: new Map([[sel, edges.length]]),
      allTableEdges: edges,
      touchesByEdgeKey: touches,
    },
  });
  const famPass = mergedPass.familyResults.get(sel)!;
  assert.equal(famPass.passed, true, "90% surviving clean coverage must PASS");
  assert.equal(famPass.rule43Status, "PASS");
  assert.equal(famPass.rule43QuarantinedPoolCount, 1);
  assert.deepEqual(famPass.rule43QuarantinedEdgeKeys, ["p0-fwd", "p0-rev"]);
  assert.equal(mergedPass.rule43QuarantinedEdgeKeys?.has("p0-fwd"), true);
  assert.equal(mergedPass.rule43QuarantinedEdgeKeys?.has("p0-rev"), true);

  // Reseal touch table and verify production Live resolver drops BOTH directions of pool 0!
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "rule43-pooldrop-"));
  try {
    const filePath = path.join(tmpDir, "edge-touch-bindings.ndjson.gz");
    const srcSha = "a".repeat(64);
    const initial = writeTouchBindingsTableAtomic({
      filePath,
      sourceEdgesSha256: srcSha,
      fromBlock: 100,
      toBlock: 200,
      edges,
      touchesByEdgeKey: touches,
      resourceKeysByEdgeKey: new Map(),
    });
    const loadedInit = loadVerifiedTouchBindingsTableSync(filePath, initial.sha256);
    const resealed = resealTouchBindingsTableWithQuarantinedEdges({
      filePath,
      loaded: loadedInit,
      edges,
      quarantinedEdgeKeys: mergedPass.rule43QuarantinedEdgeKeys!,
    });
    assert.equal(resealed.header.quarantinedEdgeCount, 2);
    assert.equal(resealed.loaded.quarantinedEdgeKeys.has("p0-fwd"), true);
    assert.equal(resealed.loaded.quarantinedEdgeKeys.has("p0-rev"), true);
    const liveRes = buildSqlPoolLegResolver({
      edges,
      touchBindings: resealed.loaded,
      admitCandidateSelectors: true,
    });
    const hitPool0 = new Set<string>();
    const hitPool1 = new Set<string>();
    const evalBlk = { number: 1, hash: "0x" + "0".repeat(64) };
    liveRes.resolver(
      { kind: "log", address: edges[0]!.poolAddress, topics: ["0x" + "ff".repeat(32)], data: "0x" },
      evalBlk,
      () => {},
      (ids) => { for (const id of ids) hitPool0.add(id); },
    );
    liveRes.resolver(
      { kind: "log", address: edges[2]!.poolAddress, topics: ["0x" + "ff".repeat(32)], data: "0x" },
      evalBlk,
      () => {},
      (ids) => { for (const id of ids) hitPool1.add(id); },
    );
    assert.equal(hitPool0.size, 0, "Live resolver must exclude both directions of dropped pool 0");
    assert.deepEqual([...hitPool1].sort(), ["p1-fwd", "p1-rev"], "Clean sibling pool 1 must stay live");
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }

  // 2) Counterexample A: 2/10 pools dropped (80% < 85%) -> MUST FAIL!
  const touches2 = new Map(touches);
  touches2.set("p1-fwd", [{ poolAddress: badContract, poolId: null, activity: { on: ["call-target", "log-emitter"], assets: [] } }]);
  const mergedLow = mergeRule43IntoAuditReport(basePass, [failOutcome], {
    expectedTargets: [{ contractAddress: badContract, selector: sel }],
    poolDropPolicy: {
      enabled: true,
      auditedEdges: edges,
      quotedEdgeKeys: new Set(edges.map((e) => e.candidateInstanceKey)),
      effectiveQuotableCountBySelector: new Map([[sel, edges.length]]),
      allTableEdges: edges,
      touchesByEdgeKey: touches2,
    },
  });
  assert.equal(mergedLow.familyResults.get(sel)?.passed, false, "80% surviving coverage (<85%) must FAIL");
  assert.equal(mergedLow.rule43QuarantinedEdgeKeys, undefined);

  // 3) Counterexample B: synthesized missing_rpc_or_prober or missing reconciliation target -> MUST FAIL even at 90%!
  const mergedNoRpc = mergeRule43IntoAuditReport(
    basePass,
    [{ ...failOutcome, status: "INCONCLUSIVE", failureReason: "Rule 4.3 INCONCLUSIVE (missing_rpc_or_prober): skip" }],
    {
      expectedTargets: [{ contractAddress: badContract, selector: sel }],
      poolDropPolicy: {
        enabled: true,
        auditedEdges: edges,
        quotedEdgeKeys: new Set(edges.map((e) => e.candidateInstanceKey)),
        allTableEdges: edges,
        touchesByEdgeKey: touches,
      },
    },
  );
  assert.equal(mergedNoRpc.familyResults.get(sel)?.passed, false, "missing_rpc_or_prober must NEVER pass via pool drop");

  const mergedMissing = mergeRule43IntoAuditReport(basePass, [failOutcome], {
    expectedTargets: [
      { contractAddress: badContract, selector: sel },
      { contractAddress: "0x000000000000000000000000000000000000beef", selector: sel },
    ],
    poolDropPolicy: {
      enabled: true,
      auditedEdges: edges,
      allTableEdges: edges,
      touchesByEdgeKey: touches,
    },
  });
  assert.equal(mergedMissing.familyResults.get(sel)?.passed, false, "missing target reconciliation defect must NEVER pass via pool drop");

  // 4) Counterexample C: Rule 4.2 failure in baseReport -> MUST STAY FAIL even if Rule 4.3 pool drop >= 85%!
  const baseFail42 = {
    passed: false,
    familyResults: new Map([
      [
        sel,
        {
          selector: sel,
          passed: false,
          auditedEdges: edges.length,
          failureReasons: ["Rule 4.2 FAIL: unclassified topic0"],
          failedProgramKeys: new Map<string, string>(),
        },
      ],
    ]),
    globalSingletonViolations: [],
  };
  const mergedWith42Fail = mergeRule43IntoAuditReport(baseFail42, [failOutcome], {
    expectedTargets: [{ contractAddress: badContract, selector: sel }],
    poolDropPolicy: {
      enabled: true,
      auditedEdges: edges,
      allTableEdges: edges,
      touchesByEdgeKey: touches,
    },
  });
  assert.equal(mergedWith42Fail.familyResults.get(sel)?.passed, false, "Rule 4.2 failure must stay FAIL");
});

test("Declarative touched.json scopes cover V4 PoolManager Donate/ProtocolFeeUpdated, V4 shared hooks, fwWETH/fwUNI rails, and V3 0xc0ed888a controller", () => {
  const poolManager = "0x000000000004444c5dc75cb358380d2e3de08a90";
  const samplePoolId = "0x" + "ab".repeat(32);
  const donateTopic = ethers.id("Donate(bytes32,address,uint256,uint256)");
  const protoFeeTopic = ethers.id("ProtocolFeeUpdated(bytes32,uint24)");
  for (const sel of ["0x6e553f65", "0xe24f0884", "0xdf791e50", "0x128acb08", "0xba087652"]) {
    const scope = familyTouchedScopeForSelector(sel)!;
    assert.deepEqual(
      scope.poolLogScopes({ address: poolManager, topics: [donateTopic, samplePoolId], data: "0x" }),
      [samplePoolId],
      `${sel} must decode PoolManager Donate to exact poolId`,
    );
    assert.deepEqual(
      scope.poolLogScopes({ address: poolManager, topics: [protoFeeTopic, samplePoolId], data: "0x" }),
      [samplePoolId],
      `${sel} must decode PoolManager ProtocolFeeUpdated to exact poolId`,
    );
  }

  // V4 shared hooks (0x0246a430, 0x0359e30d, 0x8fb66c6e) & fwWETH/fwUNI constant-rate-rails
  const v4Scope = familyTouchedScopeForSelector("0x48c89491")!;
  for (const hook of [
    "0x0246a4307c13bfe516139f55eaaedd3483882888",
    "0x0359e30d4e8e098f1033f948182f88e43efd6888",
  ]) {
    assert.deepEqual(
      v4Scope.poolLogScopes({
        address: hook,
        topics: ["0x6150bb53cd76c5702d6074239fc7b6c2a5495d339eb122fdc06252f3efdbbc1b", samplePoolId],
        data: "0x",
      }),
      [samplePoolId],
    );
    assert.deepEqual(
      v4Scope.poolLogScopes({
        address: hook,
        topics: ["0xe4e250d624b5ed2f65699d87988884c47eac735ffb1dcccead084c5254b14373", samplePoolId],
        data: "0x",
      }),
      [samplePoolId],
    );
    assert.deepEqual(
      v4Scope.poolLogScopes({
        address: hook,
        topics: ["0xdb249cf7a102711dda1beaba415bb011ee0e1402c7f67617236fed5739235d6c"],
        data: "0x",
      }),
      [],
    );
  }
  const hook8fb = "0x8fb66c6e0f3cbb25001e0f1c0352cc888cff6444";
  assert.deepEqual(
    v4Scope.poolLogScopes({
      address: hook8fb,
      topics: ["0x444083dce778da1269b63671912c00569a2a58fa85827911902301f91793ffd7", samplePoolId],
      data: "0x",
    }),
    [samplePoolId],
  );
  assert.deepEqual(
    v4Scope.poolLogScopes({
      address: hook8fb,
      topics: ["0x27300b82c01e0179c45496f0db3acf229175aa89a17334cbcb54198224f680c5"],
      data: "0x",
    }),
    [],
  );
  assert.equal(v4Scope.constantRateRails.has("0xa250cc729bb3323e7933022a67b52200fe354767"), true);
  assert.equal(v4Scope.constantRateRails.has("0xe8e1f50392bd61d0f8f48e8e7af51d3b8a52090a"), true);

  // V3 0xc0ed888a per-pool CALL binding & topic decoding (exact 1-pool refresh + admin invalidate-bindings)
  const c0ed = "0xc0ed888afe87ed1acf01d9f19bb850159e3ce434";
  const v3Pool = "0xd661623947ef2ead12d577b47021c167d163b0c5";
  const v3PoolWord = "0x000000000000000000000000d661623947ef2ead12d577b47021c167d163b0c5";
  const v3Scope = familyTouchedScopeForSelector("0x128acb08")!;
  for (const t0 of [
    "0xe2150e4054ad34f299189d809c507f52c0c572bfef0504af03f43be0870cd354",
    "0x580e5cae1c3e7e91049a0dce5893866a73af11163fd52389d95c2117d8df053b",
    "0x30c247ef0dda66710b7fde1079bd6f5194755e8f285b64fb79d8124f7e421830",
  ]) {
    assert.deepEqual(v3Scope.poolLogScopes({ address: c0ed, topics: [t0, v3PoolWord], data: "0x" }), [v3PoolWord]);
  }
  assert.deepEqual(
    v3Scope.poolLogScopes({
      address: c0ed,
      topics: ["0xaccdee3168908f06c20b1d22a0720fc9310a4e0540bf5070d1f2cc3478ab4e36"],
      data: "0x",
    }),
    [POOL_LOG_SCOPE_INVALIDATE_BINDINGS],
  );
  const v3Edge = {
    candidateInstanceKey: "v3-c0ed-edge",
    chainId: 1,
    selector: "0x128acb08",
    poolAddress: v3Pool,
    poolId: null,
    poolNamespace: null,
    tokenIn: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    tokenOut: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  } as unknown as SqlPriceEdge;
  const resolved = resolveEdgeGroundTruthFromSubtrees({
    edge: v3Edge,
    subtrees: [
      {
        txHash: "0x" + "22".repeat(32),
        blockNumber: 26650000,
        txFrom: "0x0000000000000000000000000000000000000123",
        rootPath: "0",
        poolAddr: v3Pool,
        rootTo: v3Pool,
        rootSelector: "0x128acb08",
        rootInputHead: "0x128acb08",
        externalCalls: [
          {
            target: c0ed,
            kind: "call",
            sel: "0xd3e6bf58",
            // Real-shape calldata: 0x20 ABI offset + external address word + plain numeric args.
            inputHead:
              "0xd3e6bf58" +
              "0000000000000000000000000000000000000000000000000000000000000020" +
              "000000000000000000000000ba9abfdfb7c28e232d853d85c619e4248971aa31" +
              "00000000000000000000000000000000000000000000000000000000000001f4" +
              "0000000000000000000000000000000000000000000000000de0b6b3a7640000",
            sender: v3Pool,
          },
          {
            target: c0ed,
            kind: "call",
            sel: "0xa991dd8b",
            inputHead:
              "0xa991dd8b" +
              "0000000000000000000000000000000000000000000000000000000000000180" +
              "000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
            sender: v3Pool,
          },
        ],
        settledTokens: [],
        subtreeLogs: [],
      },
    ],
    externalContractFacts: new Map([
      [
        c0ed,
        {
          address: c0ed,
          logCount: 205,
          nonErc20LogCount: 205,
          wakeLogCount: 205,
          distinctTransferTokens: 0,
          sampleLog: {
            address: c0ed,
            topics: ["0xe2150e4054ad34f299189d809c507f52c0c572bfef0504af03f43be0870cd354", v3PoolWord],
            data: "0x",
          },
        },
      ],
    ]),
    leafWriteFacts: new Map(),
    scopedSingletonAddresses: new Set([c0ed]),
    assetScopedAddresses: new Set(),
    poolLogScopes: v3Scope.poolLogScopes,
  });
  assert.equal(resolved.touches.length, 1);
  assert.equal(resolved.touches[0]?.poolAddress, c0ed);
  assert.equal(resolved.touches[0]?.poolId, v3PoolWord);
  assert.equal(resolved.fact.unresolvedSingletonTargets.length, 0);
  assert.deepEqual(
    resolved.touches.filter((t) => t.poolAddress === c0ed).map((t) => t.poolId),
    [v3PoolWord],
    "log-less address-word CALL fallback must bind exactly ONE sender-pool key (no ABI offsets/args)",
  );
});
