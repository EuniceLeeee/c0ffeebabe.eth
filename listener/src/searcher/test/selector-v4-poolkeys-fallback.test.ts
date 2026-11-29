import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AbiCoder, Interface, ZeroAddress, keccak256, toBeHex } from "ethers";
import { compileSelectorExecutionSource, readSelectorProgramSourcesSync } from "../build-selector-execution-source.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import { sqlSelectorModules } from "../sql-edge-live-producer.js";
import { createSqlSelectedAuthority } from "../sql-live-selected-authority.js";
import { sqlSourceTemplateVariantId } from "../sql-trial-variant.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "../venues/production-family-composition.js";
import { selectorExecutionResourceKey } from "../venues/selector-execution-keys.js";
import { readSelectorDiscoveryRuleHash } from "../venues/selector-discovery-rule-hash.js";
import { normalizeSelectorNativeExecutionDefinition, type SelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { selectExecutionPrograms, selectSingleExecution } from "../venues/selector-program-role.js";
import { issueDirectSelectorSourceIdentity, type VerifiedV4PoolKeyTuple } from "../venues/selector-source-identity.js";
import { createSelectorCurrentSourceRouteCache, issueSelectorCurrentSourceRoutes } from "../venues/selector-source-issued-route.js";
import { buildSelectorFunnelReport, parseLazyIdentityLiveLog } from "../analyze-selector-funnel.js";

const V4_MANAGER = "0x000000000004444c5dc75cb358380d2e3de08a90";
const V4_POSITION_MANAGER = "0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e";
const EXECUTOR = "0x0000000000000000000000000000000000e1ec01";
const ORIGIN = "0x0000000000000000000000000000000000011901";
const TOK_A = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TOK_B = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const TOK_C = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const HOOK_ADDR = "0x1111111111111111111111111111111111111111";
const SOURCE = { number: 26_517_630, hash: "0x" + "11".repeat(32), generation: 140 };
const CODER = AbiCoder.defaultAbiCoder();
const POOL_KEYS_IFACE = new Interface([
  "function poolKeys(bytes25) view returns (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)",
]);
const CURVE_IFACE = new Interface([
  "function coins(uint256) view returns (address)",
  "function coins(int128) view returns (address)",
]);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

async function loadCompiledV4Definition() {
  const familyDir = new URL("../venues/selector-native/selector-48c89491-family/", import.meta.url);
  const scriptsDir = new URL("../../../../scripts/", import.meta.url);
  const execSrc = JSON.parse(readFileSync(new URL("execution.source.json", familyDir), "utf8"));
  const idSrc = JSON.parse(readFileSync(new URL("identity.source.json", familyDir), "utf8"));
  const programs = readSelectorProgramSourcesSync(familyDir);
  const ruleHash = await readSelectorDiscoveryRuleHash(familyDir, scriptsDir);
  return normalizeSelectorNativeExecutionDefinition(compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programs));
}

function makePoolId(currency0: string, currency1: string, fee: number, tickSpacing: number, hooks: string): string {
  return keccak256(CODER.encode(["address", "address", "uint24", "int24", "address"], [currency0, currency1, fee, tickSpacing, hooks])).toLowerCase();
}

test("v4-unlock.program.json declares resourceValues.inputs=sqlEdge and poolKeyFallbackTarget constant", async () => {
  const compiled = await loadCompiledV4Definition();
  const execProgram = selectSingleExecution(compiled).program;
  assert.deepEqual(execProgram.resourceValues?.inputs, ["sqlEdge"]);
  assert.equal(execProgram.resourceValues?.constants?.poolKeyFallbackTarget, V4_POSITION_MANAGER);
});

test("issueDirectSelectorSourceIdentity validates verifiedPoolKeyTuple (ERC20, native ETH, preimage, direction, all-zeros)", async () => {
  const def = await loadCompiledV4Definition();
  const tuple: VerifiedV4PoolKeyTuple = { currency0: TOK_A, currency1: TOK_B, fee: 3000, tickSpacing: 60, hooks: HOOK_ADDR };
  const poolId = makePoolId(tuple.currency0, tuple.currency1, 3000, 60, tuple.hooks);
  const baseEdge = {
    chainId: 1 as const,
    selector: "0x48c89491",
    poolAddress: V4_MANAGER,
    poolNamespace: "contract-pool-id",
    poolId,
    tokenIn: TOK_A,
    tokenOut: TOK_B,
    hookData: "0x1234",
    executionParamEvidence: { consensus: "nonuniform" as const },
  };

  // Without verifiedPoolKeyTuple -> missing binding field
  const noTuple = issueDirectSelectorSourceIdentity({ definition: def, edge: baseEdge, source: SOURCE });
  assert.equal(noTuple.matches.length, 0);
  assert(noTuple.issues.some(i => i.includes("missing required binding field: poolKey")));

  // Forward direction (currency0 -> currency1) with numeric fee/tickSpacing
  const okFwd = issueDirectSelectorSourceIdentity({ definition: def, edge: baseEdge, source: SOURCE, verifiedPoolKeyTuple: tuple });
  assert.equal(okFwd.matches.length, 1, okFwd.issues.join("; "));
  assert.deepEqual(okFwd.matches[0]!.binding.poolKey, {
    currency0: TOK_A,
    currency1: TOK_B,
    fee: "3000",
    tickSpacing: "60",
    hooks: HOOK_ADDR,
  });

  // Reverse direction (currency1 -> currency0) with string fee/tickSpacing
  const okRev = issueDirectSelectorSourceIdentity({
    definition: def,
    edge: { ...baseEdge, tokenIn: TOK_B, tokenOut: TOK_A, executionParamEvidence: undefined },
    source: SOURCE,
    verifiedPoolKeyTuple: { ...tuple, fee: "3000", tickSpacing: "60" },
  });
  assert.equal(okRev.matches.length, 1, okRev.issues.join("; "));

  // Native ETH (ZeroAddress) <-> ERC20 in both directions + compiles through route cache
  const nativeTuple: VerifiedV4PoolKeyTuple = { currency0: ZeroAddress, currency1: TOK_B, fee: 500, tickSpacing: 10, hooks: ZeroAddress };
  const nativePoolId = makePoolId(ZeroAddress, TOK_B, 500, 10, ZeroAddress);
  const routeCache = createSelectorCurrentSourceRouteCache();
  for (const [tokenIn, tokenOut] of [[ZeroAddress, TOK_B], [TOK_B, ZeroAddress]] as const) {
    const natEdge = { ...baseEdge, poolId: nativePoolId, tokenIn, tokenOut };
    const natIdentity = issueDirectSelectorSourceIdentity({
      definition: def, edge: natEdge, source: SOURCE, verifiedPoolKeyTuple: nativeTuple,
    });
    assert.equal(natIdentity.matches.length, 1, natIdentity.issues.join("; "));
    assert.equal(natIdentity.matches[0]!.descriptor.allowNativeToken, true);

    // First call without tuple returns 0 alternatives; second call at SAME block with tuple must NOT hit stale cache!
    const existingV4Def = sqlSelectorModules.get("0x48c89491")!.definition as SelectorNativeExecutionDefinition;
    const noRpc = async (): Promise<never> => { throw new Error("unexpected RPC"); };
    const missFirst = await routeCache({
      catalog,
      definition: existingV4Def,
      edge: natEdge,
      source: SOURCE,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      directExecution: true,
      read: noRpc,
      readCode: noRpc,
    });
    assert.equal(missFirst.alternatives.length, 0);

    const hitWithTuple = await routeCache({
      catalog,
      definition: existingV4Def,
      edge: natEdge,
      source: SOURCE,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      directExecution: true,
      verifiedPoolKeyTuple: nativeTuple,
      read: noRpc,
      readCode: noRpc,
    });
    assert.equal(hitWithTuple.alternatives.length, 1, hitWithTuple.issues.join("; "));
    assert(hitWithTuple.alternatives[0]!.program.toLowerCase().includes("1234"));
  }

  // All-zeros unindexed poolKeys(bytes25) response -> strictly rejected
  const allZeros = issueDirectSelectorSourceIdentity({
    definition: def,
    edge: baseEdge,
    source: SOURCE,
    verifiedPoolKeyTuple: { currency0: ZeroAddress, currency1: ZeroAddress, fee: 0, tickSpacing: 0, hooks: ZeroAddress },
  });
  assert.equal(allZeros.matches.length, 0);
  assert.deepEqual(allZeros.issues, ["poolKeys(bytes25) preimage or asset mismatch"]);

  // Wrong token direction -> strictly rejected
  const wrongToken = issueDirectSelectorSourceIdentity({
    definition: def,
    edge: { ...baseEdge, tokenOut: TOK_C },
    source: SOURCE,
    verifiedPoolKeyTuple: tuple,
  });
  assert.equal(wrongToken.matches.length, 0);
  assert.deepEqual(wrongToken.issues, ["poolKeys(bytes25) preimage or asset mismatch"]);

  // Out-of-bounds fee / tickSpacing / reversed currency ordering / tampered fee
  for (const bad of [
    { ...tuple, fee: 500 },
    { ...tuple, fee: 16_777_216 },
    { ...tuple, tickSpacing: 8_388_608 },
    { ...tuple, tickSpacing: -8_388_609 },
    { ...tuple, currency0: TOK_B, currency1: TOK_A },
    { ...tuple, currency0: TOK_A, currency1: TOK_A },
  ]) {
    const res = issueDirectSelectorSourceIdentity({ definition: def, edge: baseEdge, source: SOURCE, verifiedPoolKeyTuple: bad });
    assert.equal(res.matches.length, 0);
    assert.deepEqual(res.issues, ["poolKeys(bytes25) preimage or asset mismatch"]);
  }

  // Uniform evidence WITHOUT poolKey still falls back to verifiedPoolKeyTuple
  const uniformWithoutPoolKey = {
    consensus: "uniform",
    definitionSha256: "0".repeat(64),
    txHash: "0x" + "aa".repeat(32),
    callPath: "0",
    innerSwapPath: "0,0,0",
    recipes: [{ index: 0, observed: [], missing: [] }],
  };
  const okUniformFallback = issueDirectSelectorSourceIdentity({
    definition: def,
    edge: { ...baseEdge, executionParamEvidence: uniformWithoutPoolKey },
    source: SOURCE,
    verifiedPoolKeyTuple: tuple,
  });
  assert.equal(okUniformFallback.matches.length, 1, okUniformFallback.issues.join("; "));
});

test("createSqlSelectedAuthority caches V4 poolKeys(bytes25) across blocks, rejects all-zeros, retries transient RPC errors, and logs funnel stats", async t => {
  const v4Def = sqlSelectorModules.get("0x48c89491")!.definition as SelectorNativeExecutionDefinition;
  const curveDef = sqlSelectorModules.get("0x3df02124")!.definition as SelectorNativeExecutionDefinition;
  const fundPlugin = catalog.listAll().find(f => f.plugin.manifest.domain === "funding")!.plugin.manifest;
  const fundingAssets = [{
    familyId: fundPlugin.familyId,
    asset: TOK_A,
    binding: { chainId: 1, provider: "0x" + "9".repeat(40), asset: TOK_A, selector: "0x12345678", signature: "fixture()" },
  }];

  // Pool 1: valid V4 pool resolved via poolKeys(bytes25) fallback (tested in both directions across 2 blocks -> 1 RPC total!)
  const p1Tuple = [TOK_A, TOK_B, 3000, 60, HOOK_ADDR] as const;
  const p1Id = makePoolId(...p1Tuple);
  // Pool 2: unindexed on PositionManager (all-zeros response -> cached as "unavailable", 0 repeats on block 2!)
  const p2Tuple = [TOK_A, TOK_C, 500, 10, ZeroAddress] as const;
  const p2Id = makePoolId(...p2Tuple);
  // Pool 3: transient RPC error on first attempt, valid on retry!
  const p3Tuple = [ZeroAddress, TOK_B, 100, 1, ZeroAddress] as const;
  const p3Id = makePoolId(...p3Tuple);
  // Curve pool that fails immutable static topology fold (coins() reverts)
  const curvePool = "0x" + "c".repeat(40);

  const makeV4Edge = (poolId: string, tokenIn: string, tokenOut: string): SqlPriceEdge => ({
    candidateInstanceKey: sqlDirectionId({
      chainId: 1, selector: "0x48c89491", poolAddress: V4_MANAGER, poolId, poolNamespace: "contract-pool-id",
      tokenIn, tokenOut, tokenInId: null, tokenOutId: null,
    }),
    chainId: 1,
    selector: "0x48c89491",
    poolAddress: V4_MANAGER,
    poolId,
    poolNamespace: "contract-pool-id",
    tokenIn,
    tokenOut,
    tokenInId: null,
    tokenOutId: null,
    hookData: "0xabcd",
  });
  const makeCurveEdge = (): SqlPriceEdge => ({
    candidateInstanceKey: sqlDirectionId({
      chainId: 1, selector: "0x3df02124", poolAddress: curvePool, poolId: null, poolNamespace: null,
      tokenIn: TOK_A, tokenOut: TOK_B, tokenInId: null, tokenOutId: null,
    }),
    chainId: 1,
    selector: "0x3df02124",
    poolAddress: curvePool,
    poolId: null,
    poolNamespace: null,
    tokenIn: TOK_A,
    tokenOut: TOK_B,
    tokenInId: null,
    tokenOutId: null,
  });

  const e1Fwd = makeV4Edge(p1Id, TOK_A, TOK_B);
  const e1Rev = makeV4Edge(p1Id, TOK_B, TOK_A);
  const e2UnindexedFwd = makeV4Edge(p2Id, TOK_A, TOK_C);
  const e2UnindexedRev = makeV4Edge(p2Id, TOK_C, TOK_A);
  const e3Transient = makeV4Edge(p3Id, ZeroAddress, TOK_B);
  const eCurveStaticFail = makeCurveEdge();
  const allEdges = [e1Fwd, e1Rev, e2UnindexedFwd, e2UnindexedRev, e3Transient, eCurveStaticFail];

  const candidateMarkets = new Map(allEdges.map(e => {
    const def = e.selector === "0x48c89491" ? v4Def : curveDef;
    const variantId = sqlSourceTemplateVariantId(selectExecutionPrograms(def)[0]!.programKey);
    return [e.candidateInstanceKey, {
      graph: {
        tokenIn: e.tokenIn,
        tokenOut: e.tokenOut,
        slotKind: "swap" as const,
        stateResourceKey: selectorExecutionResourceKey({
          chainId: 1,
          target: e.poolAddress,
          ...(e.poolId ? { poolId: e.poolId, poolNamespace: e.poolNamespace! } : {}),
        }),
      },
      variants: new Map([[variantId, "on-touch" as const]]),
    }] as const;
  }));

  let p1RpcCount = 0;
  let p2RpcCount = 0;
  let p3RpcCount = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const batch = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Array<{ id: number; method: string; params: [{ to: string; data: string }, unknown] }>;
    const replies: unknown[] = [];
    for (const q of batch) {
      assert.equal(q.method, "eth_call");
      const to = q.params[0].to.toLowerCase();
      const data = q.params[0].data.toLowerCase();
      if (to === V4_POSITION_MANAGER) {
        const parsed = POOL_KEYS_IFACE.parseTransaction({ data })!;
        const prefix = String(parsed.args[0]).toLowerCase();
        if (prefix === p1Id.slice(0, 52)) {
          p1RpcCount++;
          replies.push({ id: q.id, jsonrpc: "2.0", result: POOL_KEYS_IFACE.encodeFunctionResult("poolKeys", p1Tuple) });
        } else if (prefix === p2Id.slice(0, 52)) {
          p2RpcCount++;
          replies.push({ id: q.id, jsonrpc: "2.0", result: POOL_KEYS_IFACE.encodeFunctionResult("poolKeys", [ZeroAddress, ZeroAddress, 0, 0, ZeroAddress]) });
        } else if (prefix === p3Id.slice(0, 52)) {
          p3RpcCount++;
          if (p3RpcCount === 1) {
            res.writeHead(502, { "content-type": "text/plain" });
            res.end("bad gateway");
            return;
          }
          replies.push({ id: q.id, jsonrpc: "2.0", result: POOL_KEYS_IFACE.encodeFunctionResult("poolKeys", p3Tuple) });
        } else {
          assert.fail(`unexpected poolKeys prefix: ${prefix}`);
        }
      } else if (to === curvePool) {
        assert(CURVE_IFACE.parseTransaction({ data }));
        // Reth returns `{ code: -32003, message: "EVM error: InvalidFEOpcode" }` (no `data`) when Vyper `coins(i)` hits 0xfe INVALID.
        const useRethInvalidOpcode = q.id % 2 === 0;
        replies.push({
          id: q.id,
          jsonrpc: "2.0",
          error: useRethInvalidOpcode
            ? { code: -32003, message: "EVM error: InvalidFEOpcode" }
            : { code: 3, message: "execution reverted", data: "0x" },
        });
      } else {
        assert.fail(`unexpected eth_call target: ${to}`);
      }
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(replies));
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); });
  const addrInfo = server.address();
  assert(addrInfo && typeof addrInfo === "object");
  const rpcUrl = `http://127.0.0.1:${addrInfo.port}`;

  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    const line = args.map(a => String(a)).join(" ");
    if (line.startsWith("[searcher/sql-source-lazy-identity] ")) logs.push(line);
    origLog(...args);
  };
  t.after(() => { console.log = origLog; });

  const authority = createSqlSelectedAuthority({
    edges: allEdges,
    fundingAssets,
    swapTableSha256: sha("swap"),
    fundingTableSha256: sha("fund"),
    executionIdentity: { executor: EXECUTOR, transactionOrigin: ORIGIN },
    rpcUrl,
    scheduler: new RethTransportScheduler({ capacity: 4, producerReserved: 1 }),
    signal: new AbortController().signal,
    candidateMarkets,
  });

  const block1 = { number: 26_517_631, hash: toBeHex(26_517_631, 32), generation: 1 };
  const block2 = { number: 26_517_632, hash: toBeHex(26_517_632, 32), generation: 2 };

  // Wave 1 (block 1): e1Fwd resolves via poolKeys, e2UnindexedFwd fails all-zeros preimage, eCurveStaticFail fails staticFold
  const root1 = await authority({
    purpose: "startup-price",
    source: block1,
    requiredEdgeIds: new Set([e1Fwd.candidateInstanceKey, e2UnindexedFwd.candidateInstanceKey, eCurveStaticFail.candidateInstanceKey]),
  });
  assert(root1);
  assert.equal(p1RpcCount, 1);
  assert.equal(p2RpcCount, 1);
  const log1 = JSON.parse(logs.at(-1)!.slice("[searcher/sql-source-lazy-identity] ".length));
  assert.equal(log1.v4PoolKeysResolved, 1);
  assert.deepEqual(log1.unavailableBySelector["0x48c89491"], { total: 1, staticFold: 0, missingBinding: 1 });
  assert.deepEqual(log1.unavailableBySelector["0x3df02124"], { total: 1, staticFold: 1, missingBinding: 0 });

  // Wave 2 (block 2): opposite directions of Pool 1 and Pool 2 hit immutableV4PoolKeys cache -> ZERO new RPC calls!
  const root2 = await authority({
    purpose: "startup-price",
    source: block2,
    requiredEdgeIds: new Set([e1Rev.candidateInstanceKey, e2UnindexedRev.candidateInstanceKey]),
  });
  assert(root2);
  assert.equal(p1RpcCount, 1, "resolved poolKey must be cached across blocks");
  assert.equal(p2RpcCount, 1, "all-zeros unavailable poolKey must be cached across blocks");
  const log2 = JSON.parse(logs.at(-1)!.slice("[searcher/sql-source-lazy-identity] ".length));
  assert.equal(log2.v4PoolKeysResolved, 1);
  assert.deepEqual(log2.unavailableBySelector["0x48c89491"], { total: 1, staticFold: 0, missingBinding: 1 });

  // Wave 3: transient HTTP 502 error on Pool 3 must NOT poison immutableV4PoolKeys; retrying succeeds!
  await assert.rejects(
    authority({ purpose: "startup-price", source: block1, requiredEdgeIds: new Set([e3Transient.candidateInstanceKey]) }),
  );
  assert.equal(p3RpcCount, 1);
  const root3 = await authority({
    purpose: "startup-price",
    source: block2,
    requiredEdgeIds: new Set([e3Transient.candidateInstanceKey]),
  });
  assert(root3);
  assert.equal(p3RpcCount, 2);
  const log3 = JSON.parse(logs.at(-1)!.slice("[searcher/sql-source-lazy-identity] ".length));
  assert.equal(log3.v4PoolKeysResolved, 1);

  // Feed captured lazy-identity logs into parseLazyIdentityLiveLog + buildSelectorFunnelReport
  const dir = await mkdtemp(join(tmpdir(), "v4-funnel-integration-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = join(dir, "live.log");
  await writeFile(logPath, logs.join("\n") + "\n");
  const parsedLog = parseLazyIdentityLiveLog(logPath);
  assert.equal(parsedLog.v4PoolKeysResolved, 3);
  assert.deepEqual(parsedLog.unavailableBySelector.get("0x48c89491"), { total: 2, staticFold: 0, missingBinding: 2 });
  assert.deepEqual(parsedLog.unavailableBySelector.get("0x3df02124"), { total: 1, staticFold: 1, missingBinding: 0 });

  const v4Var = sqlSourceTemplateVariantId(selectSingleExecution(v4Def).programKey);
  const report = buildSelectorFunnelReport({
    exportDir: dir,
    continuationDir: null,
    liveLogPath: logPath,
    definitions: new Map([["0x48c89491", v4Def], ["0x3df02124", curveDef]]),
    candidateEdges: allEdges,
    continuation: {
      source: block2,
      rows: new Map([
        [e1Fwd.candidateInstanceKey, { status: "quoted", variantId: v4Var }],
        [e1Rev.candidateInstanceKey, { status: "quoted", variantId: v4Var }],
        [e3Transient.candidateInstanceKey, { status: "quote-failed" }],
        [e2UnindexedFwd.candidateInstanceKey, { status: "disabled-for-run" }],
        [e2UnindexedRev.candidateInstanceKey, { status: "disabled-for-run" }],
        [eCurveStaticFail.candidateInstanceKey, { status: "disabled-for-run" }],
      ]),
      poolOriginVariants: new Map([
        [e1Fwd.candidateInstanceKey, v4Var],
        [e1Rev.candidateInstanceKey, v4Var],
      ]),
      disabledEdgeIds: new Set([
        e2UnindexedFwd.candidateInstanceKey,
        e2UnindexedRev.candidateInstanceKey,
        eCurveStaticFail.candidateInstanceKey,
      ]),
    },
  });

  const v4Row = report.rows.find(r => r.selector === "0x48c89491")!;
  assert.equal(v4Row.fundedEdges, 5);
  assert.equal(v4Row.boundEdges, 3);
  assert.equal(v4Row.quotedEdges, 2);
  assert.equal(v4Row.bindRejectGap, 2);
  assert.equal(v4Row.revertOrDisabledGap, 1);

  const curveRow = report.rows.find(r => r.selector === "0x3df02124")!;
  assert.equal(curveRow.fundedEdges, 1);
  assert.equal(curveRow.boundEdges, 0);
  assert.equal(curveRow.quotedEdges, 0);
  assert.equal(curveRow.bindRejectGap, 1);
  assert.equal(curveRow.revertOrDisabledGap, 0);
});
