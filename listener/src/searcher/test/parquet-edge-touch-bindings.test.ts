import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  deriveKnownScopedVaultSets,
  evaluateRule4RefreshCompleteness,
  extractParquetTouchBindingsAndFacts,
  loadVerifiedTouchBindingsTableSync,
} from "../parquet-edge-touch-bindings.js";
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
    -- 5. Historical oracle + EternalStorage update tx (ORACLE_FEED emits log; ETERNAL_STORAGE has leaf write while ETERNAL_WRITER emits log)
    (
      26500005::BIGINT, '0x${"a5".repeat(32)}'::VARCHAR, 1::BIGINT, 0::INTEGER, '${TX_ETERNAL_WRITE}'::VARCHAR, 1::INTEGER,
      '${EOA}'::VARCHAR, '${ETERNAL_WRITER}'::VARCHAR, NULL::VARCHAR, '0x11111111'::VARCHAR, '0'::VARCHAR,
      [
        {'trace_address': '', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${EOA}', 'to_address': '${ETERNAL_WRITER}', 'input': '0x11111111', 'output': '0x', 'value': '0', 'subtraces': 1::INTEGER},
        {'trace_address': '0', 'trace_type': 'call', 'call_type': 'call', 'status': 1::INTEGER, 'from_address': '${ETERNAL_WRITER}', 'to_address': '${ETERNAL_STORAGE}', 'input': '0x7ef6297b00000001', 'output': '0x', 'value': '0', 'subtraces': 0::INTEGER}
      ],
      [
        {'log_index': 0::INTEGER, 'log_address': '${ORACLE_FEED}', 'topics': ['${ORACLE_UPDATE_TOPIC0}'], 'data': '0x01'},
        {'log_index': 1::INTEGER, 'log_address': '${ETERNAL_WRITER}', 'topics': ['${ORACLE_UPDATE_TOPIC0}'], 'data': '0x02'}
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
    assert.match(preAudit.familyResults.get("0xa6417ed6")!.failureReasons.join("\n"), /Rule 4\.2 FAIL.*3002/);
    assert.equal(preAudit.familyResults.get("0x750283bc")?.passed, false, "BalV3 Router caught missing Vault refresh");
    assert.match(preAudit.familyResults.get("0x750283bc")!.failureReasons.join("\n"), /Rule 4\.1 FAIL/);
    assert.equal(preAudit.familyResults.get("0xdf791e50")?.passed, false, "Wrapper caught missing DEX/Oracle/EternalStorage");
    assert.equal(preAudit.familyResults.get("0xdead0001")?.passed, false, "Silent 0-log external state caught by Rule 4.4");
    assert.match(preAudit.familyResults.get("0xdead0001")!.failureReasons.join("\n"), /Rule 4\.4 FAIL.*5002/);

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
