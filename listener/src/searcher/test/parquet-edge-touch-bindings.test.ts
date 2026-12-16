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
  sampleIndirectEdgesForRule43,
  scoreRule43CausalOutcomes,
  type EdgeGroundTruthRefreshFact,
  type ExternalContractLogFact,
} from "../parquet-edge-touch-bindings.js";
import {
  buildLockedRule43BlockOverrides,
  decodeRule43BatchReturnData,
  encodeRule43BatchCalldata,
  readRule43CausalCache,
  rule43CacheKey,
  runRule43CausalPrecisionGate,
} from "../rule4-causal-precision-replay.js";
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
