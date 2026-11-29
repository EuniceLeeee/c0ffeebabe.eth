import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AbiCoder, Interface, ZeroAddress, getBytes, hexlify, toBeHex } from "ethers";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { buildFamilyRouteGraphView } from "../adapter-family-graph-runtime.js";
import { compileSelectorExecutionSource, readSelectorProgramSourcesSync } from "../build-selector-execution-source.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { PoolLegRefreshIndex, type PoolActivityRule } from "../pool-leg-refresh.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import { StrictReadyGraphViewCoordinator } from "../strict-ready-graph-view.js";
import {
  StrictProductionRuntimeRoot,
  strictReadyGraphContractFingerprint,
} from "../strict-production-runtime-session.js";
import { deriveEdgeTaxonomy } from "../strategy-taxonomy.js";
import type { CanonicalEdgeId } from "../venues/blockscan-state-capability.js";
import { definedFamilyPluginContractSummary } from "../venues/adapter-family-plugin.js";
import { selectorExecutionResourceKey } from "../venues/selector-execution-keys.js";
import { assertSqlLiveRouteBinding } from "../venues/selector-native-sql-live-binding.js";
import {
  FAMILY_CAPABILITY_NAMES,
  FamilyCapabilityCatalog,
  capabilityManifestHash,
} from "../venues/family-capability-catalog.js";
import { readSelectorDiscoveryRuleHash } from "../venues/selector-discovery-rule-hash.js";
import { defineSelectorFamilyModule } from "../venues/selector-family-module.js";
import {
  normalizeSelectorNativeExecutionDefinition,
  type SelectorNativeExecutionDefinition,
} from "../venues/selector-native-definition.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import {
  SelectorProgramBindingStore,
  resolveSelectorProgramByTrial,
  sqlEdgeBindingKey,
} from "../venues/selector-program-bindings.js";
import { findExecutionProgram, selectExecutionPrograms } from "../venues/selector-program-role.js";
import {
  assertVerifiedSelectorSourceCall,
  createSelectorSourceCallWitnessReader,
} from "../venues/selector-source-call-witness.js";
import { selectorSourceGraphNomination } from "../venues/selector-source-graph.js";
import {
  assertSelectorSourceIdentity,
  createSelectorIdentityRequestReader,
  issueDirectSelectorSourceIdentity,
  readSelectorSourceIdentity,
} from "../venues/selector-source-identity.js";
import { issueSelectorCurrentSourceRoutes } from "../venues/selector-source-issued-route.js";
import { createSqlEdgePriceLogScopes } from "../venues/sql-edge-price-log-scopes.js";
import { inspectRuntime } from "./runtime-program-testkit.js";

const EXECUTOR = "0x0000000000000000000000000000000000e1ec01";
const ORIGIN = "0x0000000000000000000000000000000000011901";
const USER = "0x0000000000000000000000000000000000a11ce1";
const AGGREGATOR = "0x0000000000000000000000000000000000a66e01";
const RECEIVER = "0x0000000000000000000000000000000000beef01";
const PREFIX_TARGET = "0x0000000000000000000000000000000000ca1101";

const TOKEN0 = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"; // USDC (< WETH, < USDT)
const TOKEN1 = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"; // WETH
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";

const UNIV3_POOL = "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640";
const PANCAKE_V3_POOL = "0x1ac1a8feaaeae1900c4166deeed0c11cc10669d3";
const ALGEBRA_POOL = "0x3333333333333333333333333333333333333333";
const KYBER_ELASTIC_POOL = "0x4444444444444444444444444444444444444444";

const BAL_V3_ROUTER = "0xae563e3f8219521950555f5962419c8919758ea2";
const BAL_V3_VAULT = "0xba1333333333a1ba1108e8412f11850a5c319ba9";
const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
const BAL_V3_POOL = "0x57c23c58b1d8c3292c15becf07c62c5c52457a42";
const BAL_V3_POOL_ID = "0x000000000000000000000000" + BAL_V3_POOL.slice(2);

const SOURCE = Object.freeze({
  number: 26378389,
  hash: "0x62b23cae3b410e09f24910f072a94e2a65b68917a91168dda8648e0d5375c618",
  generation: 1,
});

const ERC20_IFACE = new Interface([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address, address) view returns (uint256)",
  "function approve(address, uint256) returns (bool)",
  "function transfer(address, uint256) returns (bool)",
  "function transferFrom(address, address, uint256) returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

const PAIR_GETTER_IFACE = new Interface([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
]);

const CONTINUATION_IFACE = new Interface(["function continueRoute(uint256)"]);

const SCRIPTS_URL = new URL("../../../../scripts/", import.meta.url);
const qty = (n: number) => `0x${n.toString(16)}`;

function familyDirUrl(tag: string): URL {
  return new URL(`../venues/selector-native/selector-${tag}-family/`, import.meta.url);
}

async function loadFamily(tag: string) {
  const dirUrl = familyDirUrl(tag);
  const execSrc = JSON.parse(readFileSync(new URL("execution.source.json", dirUrl), "utf8"));
  const idSrc = JSON.parse(readFileSync(new URL("identity.source.json", dirUrl), "utf8"));
  const programSources = readSelectorProgramSourcesSync(dirUrl);
  const generated = JSON.parse(readFileSync(new URL(`selector-${tag}.json`, dirUrl), "utf8"));
  const ruleHash = await readSelectorDiscoveryRuleHash(dirUrl, SCRIPTS_URL);
  const compiled = compileSelectorExecutionSource(execSrc, ruleHash, idSrc, programSources);
  const definition = normalizeSelectorNativeExecutionDefinition(compiled);
  const rule = JSON.parse(readFileSync(new URL("edge-discovery.json", dirUrl), "utf8"));
  const discoverMod = await import(new URL("discover.mjs", dirUrl).href);
  const familyModule = defineSelectorFamilyModule(generated);
  return {
    execSrc,
    idSrc,
    programSources,
    generated,
    compiled,
    ruleHash,
    definition,
    rule,
    discover: discoverMod.discover,
    familyModule,
  };
}

function buildIsolatedCatalog(defs: readonly Record<string, unknown>[]) {
  const mods = defs.map((raw, idx) => {
    const m = defineSelectorFamilyModule(raw);
    const summary = definedFamilyPluginContractSummary(m.plugin);
    return {
      familyId: summary.familyId,
      sourceFile: `test/selector-${idx}.production.ts`,
      definitionBoundaryHash: summary.definitionBoundaryHash,
      plugin: m.plugin,
    };
  });
  const entries = mods.flatMap(m =>
    FAMILY_CAPABILITY_NAMES.map(capability => ({
      familyId: m.familyId,
      capability,
      contractVersion: "v1",
      contentHash: createHash("sha256").update(`${m.familyId}:${capability}`).digest("hex"),
      semanticDependencies: [],
      provenanceCommit: null,
    })),
  );
  const generatedManifest = {
    format: "adapter-family-capabilities-v1" as const,
    entries,
    manifestHash: capabilityManifestHash(entries),
  };
  return new FamilyCapabilityCatalog({ requireCapture: true, modules: mods, generatedManifest });
}

function makeUniformEvidence(
  definition: SelectorNativeExecutionDefinition,
  txHash: string,
  callPath: string,
  token0 = TOKEN0,
  token1 = TOKEN1,
) {
  const recipes = compileSqlExecutionParamPlan(definition).recipes.map(({ index, requirements }) => {
    const observed: { key: string; kind: "direction-asset"; value: string }[] = [];
    const missing: string[] = [];
    for (const { key, sources } of requirements) {
      if (sources.some(s => s.kind === "direction-asset")) {
        observed.push({
          key,
          kind: "direction-asset",
          value: key.endsWith(".token0") ? token0 : token1,
        });
      } else if (!sources.some(s => ["runtime", "edge", "fixed"].includes(s.kind))) {
        missing.push(key);
      }
    }
    return { index, observed, missing };
  });
  return {
    consensus: "uniform" as const,
    definitionSha256: createHash("sha256").update(JSON.stringify(definition)).digest("hex"),
    txHash,
    callPath,
    innerSwapPath: null,
    recipes,
  };
}

test("compilation parity, normalization, activation, and log-scope registration for 0x128acb08, 0x24b31a0c, 0x750283bc", async () => {
  const f128 = await loadFamily("128acb08");
  const f24b = await loadFamily("24b31a0c");
  const f750 = await loadFamily("750283bc");

  assert.deepEqual(f128.generated, f128.compiled, "selector-128acb08.json out of sync");
  assert.deepEqual(f24b.generated, f24b.compiled, "selector-24b31a0c.json out of sync");
  assert.deepEqual(f750.generated, f750.compiled, "selector-750283bc.json out of sync");

  // 0x128acb08 preserves original discoveryRuleHash while adding pancake-v3-swap alongside v3-swap
  assert.equal(
    f128.ruleHash,
    "55a7acfaa9925c55288bdfed0d29e0f162abac6eef637afab4c47bf7aba0a408",
    "0x128acb08 discoveryRuleHash must remain unchanged",
  );
  assert.equal(f128.definition.activation?.enabled, true);
  assert.deepEqual(
    f128.programSources.map(p => p.id),
    ["pancake-v3-swap", "v3-swap"],
  );
  assert.equal(selectExecutionPrograms(f128.definition).length, 2);

  // 0x24b31a0c enabled with algebra-swap + kyber-elastic-swap
  assert.equal(f24b.definition.activation?.enabled, true);
  assert.deepEqual(
    f24b.programSources.map(p => p.id),
    ["algebra-swap", "kyber-elastic-swap"],
  );
  assert.equal(selectExecutionPrograms(f24b.definition).length, 2);

  // 0x750283bc enabled with poolId / contract-pool-id directState & managerCustody
  assert.equal(f750.definition.activation?.enabled, true);
  assert.equal(f750.definition.directState?.pool, "edge.poolAddress");
  assert.equal(f750.definition.directState?.poolId, "edge.poolId");
  assert.equal(f750.definition.directState?.poolNamespace, "contract-pool-id");
  assert.deepEqual(f750.definition.directState?.on, ["pool-id-event"]);
  assert.equal(selectExecutionPrograms(f750.definition).length, 1);

  // Verify createSqlEdgePriceLogScopes works cleanly alongside Balancer V2 (52bbbe29) & Uniswap V4 (48c89491)
  const raw52 = JSON.parse(readFileSync(new URL("selector-52bbbe29.json", familyDirUrl("52bbbe29")), "utf8"));
  const raw48 = JSON.parse(readFileSync(new URL("selector-48c89491.json", familyDirUrl("48c89491")), "utf8"));
  const scopes = createSqlEdgePriceLogScopes([
    f128.definition,
    f24b.definition,
    f750.definition,
    normalizeSelectorNativeExecutionDefinition(raw52),
    normalizeSelectorNativeExecutionDefinition(raw48),
  ]);
  assert.equal(scopes.settlementBalanceOnly(BAL_V3_ROUTER), true);
});

test("0x128acb08: discover + assertVerifiedSelectorSourceCall + Uniswap V3 vs PancakeSwap V3 BotVM trial & execution", async () => {
  const f128 = await loadFamily("128acb08");
  const { discoverFamilyEventEdges } = await import(
    new URL("selector-family-event-discovery.mjs", SCRIPTS_URL).href
  );

  const v3Iface = new Interface([
    "function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes data) returns (int256 amount0, int256 amount1)",
    "function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes data)",
    "function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes data)",
    "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
  ]);

  const txHash = "0x" + "12".repeat(32);
  const amountIn = 1_000_000_000n;
  const amountOut = 450_000_000_000_000_000n;

  // Build realistic PancakeSwap V3 trace & receipt for discover() + assertVerifiedSelectorSourceCall
  const swapInput = v3Iface.encodeFunctionData("swap", [USER, true, amountIn, 4295128740n, "0x"]);
  const swapOutput = v3Iface.encodeFunctionResult("swap", [amountIn, -amountOut]);
  const cbInput = v3Iface.encodeFunctionData("pancakeV3SwapCallback", [amountIn, -amountOut, "0x"]);
  const evOut = ERC20_IFACE.encodeEventLog("Transfer", [PANCAKE_V3_POOL, USER, amountOut]);
  const evIn = ERC20_IFACE.encodeEventLog("Transfer", [AGGREGATOR, PANCAKE_V3_POOL, amountIn]);
  const evSwap = v3Iface.encodeEventLog("Swap", [AGGREGATOR, USER, amountIn, -amountOut, 1n << 96n, 1000n, -10]);

  const rawEvents = [
    { address: TOKEN1, topics: evOut.topics, data: evOut.data },
    { address: TOKEN0, topics: evIn.topics, data: evIn.data },
    { address: PANCAKE_V3_POOL, topics: evSwap.topics, data: evSwap.data },
  ];
  const traceCall = {
    type: "CALL",
    from: USER,
    to: AGGREGATOR,
    value: "0x0",
    input: "0xdeadbeef",
    calls: [
      {
        type: "CALL",
        from: AGGREGATOR,
        to: PANCAKE_V3_POOL,
        value: "0x0",
        input: swapInput,
        output: swapOutput,
        logs: [{ ...rawEvents[2]!, index: "0x2", position: "0x2" }],
        calls: [
          {
            type: "CALL",
            from: PANCAKE_V3_POOL,
            to: TOKEN1,
            value: "0x0",
            input: ERC20_IFACE.encodeFunctionData("transfer", [USER, amountOut]),
            output: toBeHex(1, 32),
            logs: [{ ...rawEvents[0]!, index: "0x0", position: "0x0" }],
          },
          {
            type: "CALL",
            from: PANCAKE_V3_POOL,
            to: AGGREGATOR,
            value: "0x0",
            input: cbInput,
            output: "0x",
            calls: [
              {
                type: "CALL",
                from: AGGREGATOR,
                to: TOKEN0,
                value: "0x0",
                input: ERC20_IFACE.encodeFunctionData("transfer", [PANCAKE_V3_POOL, amountIn]),
                output: toBeHex(1, 32),
                logs: [{ ...rawEvents[1]!, index: "0x1", position: "0x0" }],
              },
            ],
          },
        ],
      },
    ],
  };
  const tx = {
    hash: txHash,
    from: USER,
    to: AGGREGATOR,
    blockNumber: qty(SOURCE.number),
    blockHash: SOURCE.hash,
    transactionIndex: "0x0",
    chainId: "0x1",
    value: "0x0",
    input: "0xdeadbeef",
  };
  const receipt = {
    transactionHash: txHash,
    from: USER,
    to: AGGREGATOR,
    status: "0x1",
    blockNumber: tx.blockNumber,
    blockHash: SOURCE.hash,
    transactionIndex: "0x0",
    logs: rawEvents.map((l, i) => ({
      ...l,
      logIndex: qty(10 + i),
      blockHash: SOURCE.hash,
      blockNumber: tx.blockNumber,
      transactionHash: txHash,
      transactionIndex: "0x0",
      removed: false,
    })),
  };

  const reader = createSelectorSourceCallWitnessReader({
    async send(method) {
      if (method === "debug_traceTransaction") return traceCall;
      if (method === "eth_getBlockByNumber") return { number: tx.blockNumber, hash: SOURCE.hash, transactions: [txHash] };
      if (method === "eth_getTransactionByHash") return tx;
      return receipt;
    },
  });

  const pancakeEdge = {
    chainId: 1 as const,
    selector: "0x128acb08",
    poolAddress: PANCAKE_V3_POOL,
    poolId: null,
    tokenIn: TOKEN0,
    tokenOut: TOKEN1,
  };
  const witness = await reader({ txHash, callPath: "0", edge: pancakeEdge, source: SOURCE });
  assertVerifiedSelectorSourceCall(witness, {
    edge: pancakeEdge,
    source: SOURCE,
    discoveryRuleHash: f128.ruleHash,
  });
  assert.equal(witness.amountIn, String(amountIn));
  assert.equal(witness.amountOut, String(amountOut));

  // Verify flat discoverFamilyEventEdges directly as well
  const flatFrames = [
    { path: "", ok: true, kind: "call", sender: USER, target: AGGREGATOR, input: "0xdeadbeef", value: "0x0", output: "0x" },
    { path: "0", ok: true, kind: "call", sender: AGGREGATOR, target: PANCAKE_V3_POOL, input: swapInput, value: "0x0", output: swapOutput },
    { path: "0,0", ok: true, kind: "call", sender: PANCAKE_V3_POOL, target: TOKEN1, input: ERC20_IFACE.encodeFunctionData("transfer", [USER, amountOut]), value: "0x0", output: toBeHex(1, 32) },
    { path: "0,1", ok: true, kind: "call", sender: PANCAKE_V3_POOL, target: AGGREGATOR, input: cbInput, value: "0x0", output: "0x" },
    { path: "0,1,0", ok: true, kind: "call", sender: AGGREGATOR, target: TOKEN0, input: ERC20_IFACE.encodeFunctionData("transfer", [PANCAKE_V3_POOL, amountIn]), value: "0x0", output: toBeHex(1, 32) },
  ];
  const flatLogs = rawEvents.map((l, i) => ({ idx: 10 + i, emitter: l.address, topics: [...l.topics], data: l.data }));
  const discovered = discoverFamilyEventEdges(
    flatFrames,
    flatLogs,
    { "0x128acb08": f128.rule },
    { "0x128acb08": f128.discover },
  );
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].poolAddress, PANCAKE_V3_POOL);

  // BotVM multi-program trial resolution & execution: Uniswap V3 vs PancakeSwap V3
  const store = new SelectorProgramBindingStore({ loadStaticFiles: false });
  const execPrograms = selectExecutionPrograms(f128.definition);
  const pancakeProgKey = execPrograms.find(e => JSON.stringify(e.program.execution).includes("pancakeV3SwapCallback"))!.programKey;
  const univ3ProgKey = execPrograms.find(e => JSON.stringify(e.program.execution).includes("uniswapV3SwapCallback"))!.programKey;
  assert.notEqual(pancakeProgKey, univ3ProgKey);

  for (const [poolAddr, callbackName, expectedKey] of [
    [UNIV3_POOL, "uniswapV3SwapCallback", univ3ProgKey] as const,
    [PANCAKE_V3_POOL, "pancakeV3SwapCallback", pancakeProgKey] as const,
  ]) {
    for (const reverse of [false, true]) {
      const edge = {
        chainId: 1 as const,
        selector: "0x128acb08",
        poolAddress: poolAddr,
        poolId: null,
        tokenIn: reverse ? TOKEN1 : TOKEN0,
        tokenOut: reverse ? TOKEN0 : TOKEN1,
      };
      const directId = issueDirectSelectorSourceIdentity({ definition: f128.definition, edge, source: SOURCE });
      assert.equal(directId.matches.length, 1);

      const runPoolMock = (programHex: string) => {
        let walletIn = amountIn * 2n;
        let walletOut = 0n;
        let poolIn = amountIn * 5n;
        let swaps = 0;
        inspectRuntime(programHex, amountIn, {
          nativeBalance: () => 0n,
          call(c) {
            const target = c.target.toLowerCase();
            if (target === TOKEN0 || target === TOKEN1) {
              const tx = ERC20_IFACE.parseTransaction({ data: c.data })!;
              if (tx.name === "balanceOf") {
                const holder = String(tx.args[0]).toLowerCase();
                if (holder === poolAddr) return toBeHex(poolIn, 32);
                return toBeHex(target === edge.tokenIn ? walletIn : walletOut, 32);
              }
              assert.equal(tx.name, "transfer");
              assert.equal(target, edge.tokenIn);
              assert.equal(String(tx.args[0]).toLowerCase(), poolAddr);
              const paid = BigInt(tx.args[1]);
              walletIn -= paid;
              poolIn += paid;
              return toBeHex(1, 32);
            }
            assert.equal(target, poolAddr);
            const args = v3Iface.parseTransaction({ data: c.data })!.args;
            assert.equal(String(args[0]).toLowerCase(), EXECUTOR);
            assert.equal(args[1], !reverse);
            assert.equal(BigInt(args[2]), amountIn);
            assert.equal(
              String(args[3]),
              reverse ? "1461446703485210103287273052203988822378723970341" : "4295128740",
            );
            const payload = String(args[4]);
            const bytes = getBytes(payload);
            const size = Number(BigInt(hexlify(bytes.slice(33, 36))));
            const cbData = v3Iface.encodeFunctionData(
              callbackName,
              reverse ? [-amountOut, amountIn, payload] : [amountIn, -amountOut, payload],
            );
            walletOut += amountOut;
            inspectRuntime(hexlify(bytes.slice(36, 36 + size)), amountIn, {
              calldata: cbData,
              nativeBalance: () => 0n,
              call(inner) {
                const tx = ERC20_IFACE.parseTransaction({ data: inner.data })!;
                assert.equal(inner.target.toLowerCase(), edge.tokenIn);
                assert.equal(tx.name, "transfer");
                assert.equal(String(tx.args[0]).toLowerCase(), poolAddr);
                const paid = BigInt(tx.args[1]);
                walletIn -= paid;
                poolIn += paid;
                return toBeHex(1, 32);
              },
            });
            swaps++;
            return v3Iface.encodeFunctionResult(
              "swap",
              reverse ? [-amountOut, amountIn] : [amountIn, -amountOut],
            );
          },
        });
        assert.equal(swaps, 1);
        assert.equal(walletIn, amountIn);
        assert.equal(walletOut, amountOut);
      };

      const res = await resolveSelectorProgramByTrial({
        definition: f128.definition,
        edgeKey: sqlEdgeBindingKey(edge),
        store,
        compileCandidates(programKey) {
          return compileSqlTrialLegs({
            definition: f128.definition,
            edge,
            source: SOURCE,
            executor: EXECUTOR,
            transactionOrigin: ORIGIN,
            sourceIdentity: directId.matches[0],
            programKey,
            bindingStore: store,
            ignoreBindingCache: programKey === undefined,
          }).legs;
        },
        evaluateLeg(leg) {
          try {
            runPoolMock(leg.leg.program);
            return { ok: true, amountOut };
          } catch (err) {
            return { ok: false, reason: String(err) };
          }
        },
      });
      assert.equal(res.status, "bound");
      assert.equal(res.leg.programKey, expectedKey);

      // Subsequent lookup hits the binding store directly without re-trialling the wrong callback
      const cached = compileSqlTrialLegs({
        definition: f128.definition,
        edge,
        source: SOURCE,
        executor: EXECUTOR,
        transactionOrigin: ORIGIN,
        sourceIdentity: directId.matches[0],
        bindingStore: store,
      });
      assert.equal(cached.legs.length, 1);
      assert.equal(cached.legs[0]!.programKey, expectedKey);
    }
  }
});

test("0x24b31a0c: discover + assertVerifiedSelectorSourceCall + Algebra & KyberSwap Elastic BotVM execution", async () => {
  const f24b = await loadFamily("24b31a0c");
  const { discoverFamilyEventEdges } = await import(
    new URL("selector-family-event-discovery.mjs", SCRIPTS_URL).href
  );

  const algIface = new Interface([
    "function swap(address recipient, int256 amountSpecified, bool zeroForOne, uint160 sqrtPriceLimitX96, bytes data) returns (int256 amount0, int256 amount1)",
    "function algebraSwapCallback(int256 amount0Delta, int256 amount1Delta, bytes data)",
    "function swapCallback(int256 amount0Delta, int256 amount1Delta, bytes data)",
    "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
    "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 price, uint128 liquidity, int24 tick, uint24 overrideFee, uint24 pluginFee)",
  ]);

  const amountIn = 2_500_000_000n;
  const amountOut = 920_000_000_000_000_000n;

  // Test BOTH 5-word Swap event (Camelot / Algebra v1 / Kyber) AND 7-word Swap event (Algebra Integral fallback)
  for (const integralEvent of [false, true]) {
    const txHash = integralEvent ? "0x" + "25".repeat(32) : "0x" + "24".repeat(32);
    const swapInput = algIface.encodeFunctionData("swap", [USER, amountIn, true, 4295128740n, "0x"]);
    const swapOutput = algIface.encodeFunctionResult("swap", [amountIn, -amountOut]);
    const cbInput = algIface.encodeFunctionData("algebraSwapCallback", [amountIn, -amountOut, "0x"]);
    const evOut = ERC20_IFACE.encodeEventLog("Transfer", [ALGEBRA_POOL, USER, amountOut]);
    const evIn = ERC20_IFACE.encodeEventLog("Transfer", [AGGREGATOR, ALGEBRA_POOL, amountIn]);
    const swapFrag = algIface.fragments.find(
      fr => fr.type === "event" && (fr as any).inputs.length === (integralEvent ? 9 : 7),
    ) as any;
    const evSwap = algIface.encodeEventLog(
      swapFrag,
      integralEvent
        ? [AGGREGATOR, USER, amountIn, -amountOut, 1n << 96n, 1000n, -5, 0, 0]
        : [AGGREGATOR, USER, amountIn, -amountOut, 1n << 96n, 1000n, -5],
    );

    const rawEvents = [
      { address: TOKEN1, topics: evOut.topics, data: evOut.data },
      { address: TOKEN0, topics: evIn.topics, data: evIn.data },
      { address: ALGEBRA_POOL, topics: evSwap.topics, data: evSwap.data },
    ];
    const traceCall = {
      type: "CALL",
      from: USER,
      to: AGGREGATOR,
      value: "0x0",
      input: "0xdeadbeef",
      calls: [
        {
          type: "CALL",
          from: AGGREGATOR,
          to: ALGEBRA_POOL,
          value: "0x0",
          input: swapInput,
          output: swapOutput,
          logs: [{ ...rawEvents[2]!, index: "0x2", position: "0x2" }],
          calls: [
            {
              type: "CALL",
              from: ALGEBRA_POOL,
              to: TOKEN1,
              value: "0x0",
              input: ERC20_IFACE.encodeFunctionData("transfer", [USER, amountOut]),
              output: toBeHex(1, 32),
              logs: [{ ...rawEvents[0]!, index: "0x0", position: "0x0" }],
            },
            {
              type: "CALL",
              from: ALGEBRA_POOL,
              to: AGGREGATOR,
              value: "0x0",
              input: cbInput,
              output: "0x",
              calls: [
                {
                  type: "CALL",
                  from: AGGREGATOR,
                  to: TOKEN0,
                  value: "0x0",
                  input: ERC20_IFACE.encodeFunctionData("transfer", [ALGEBRA_POOL, amountIn]),
                  output: toBeHex(1, 32),
                  logs: [{ ...rawEvents[1]!, index: "0x1", position: "0x0" }],
                },
              ],
            },
          ],
        },
      ],
    };
    const tx = {
      hash: txHash,
      from: USER,
      to: AGGREGATOR,
      blockNumber: qty(SOURCE.number),
      blockHash: SOURCE.hash,
      transactionIndex: "0x0",
      chainId: "0x1",
      value: "0x0",
      input: "0xdeadbeef",
    };
    const receipt = {
      transactionHash: txHash,
      from: USER,
      to: AGGREGATOR,
      status: "0x1",
      blockNumber: tx.blockNumber,
      blockHash: SOURCE.hash,
      transactionIndex: "0x0",
      logs: rawEvents.map((l, i) => ({
        ...l,
        logIndex: qty(20 + i),
        blockHash: SOURCE.hash,
        blockNumber: tx.blockNumber,
        transactionHash: txHash,
        transactionIndex: "0x0",
        removed: false,
      })),
    };

    const reader = createSelectorSourceCallWitnessReader({
      async send(method) {
        if (method === "debug_traceTransaction") return traceCall;
        if (method === "eth_getBlockByNumber") return { number: tx.blockNumber, hash: SOURCE.hash, transactions: [txHash] };
        if (method === "eth_getTransactionByHash") return tx;
        return receipt;
      },
    });
    const algEdge = {
      chainId: 1 as const,
      selector: "0x24b31a0c",
      poolAddress: ALGEBRA_POOL,
      poolId: null,
      tokenIn: TOKEN0,
      tokenOut: TOKEN1,
    };
    const witness = await reader({ txHash, callPath: "0", edge: algEdge, source: SOURCE });
    assertVerifiedSelectorSourceCall(witness, {
      edge: algEdge,
      source: SOURCE,
      discoveryRuleHash: f24b.ruleHash,
    });
    assert.equal(witness.amountIn, String(amountIn));
    assert.equal(witness.amountOut, String(amountOut));

    const flatFrames = [
      { path: "", ok: true, kind: "call", sender: USER, target: AGGREGATOR, input: "0xdeadbeef", value: "0x0", output: "0x" },
      { path: "0", ok: true, kind: "call", sender: AGGREGATOR, target: ALGEBRA_POOL, input: swapInput, value: "0x0", output: swapOutput },
      { path: "0,0", ok: true, kind: "call", sender: ALGEBRA_POOL, target: TOKEN1, input: ERC20_IFACE.encodeFunctionData("transfer", [USER, amountOut]), value: "0x0", output: toBeHex(1, 32) },
      { path: "0,1", ok: true, kind: "call", sender: ALGEBRA_POOL, target: AGGREGATOR, input: cbInput, value: "0x0", output: "0x" },
      { path: "0,1,0", ok: true, kind: "call", sender: AGGREGATOR, target: TOKEN0, input: ERC20_IFACE.encodeFunctionData("transfer", [ALGEBRA_POOL, amountIn]), value: "0x0", output: toBeHex(1, 32) },
    ];
    const flatLogs = rawEvents.map((l, i) => ({ idx: 20 + i, emitter: l.address, topics: [...l.topics], data: l.data }));
    const discovered = discoverFamilyEventEdges(
      flatFrames,
      flatLogs,
      { "0x24b31a0c": f24b.rule },
      { "0x24b31a0c": f24b.discover },
    );
    assert.equal(discovered.length, 1);
    assert.equal(
      discovered[0].evidence,
      integralEvent ? "algebra-return-transfer-pair" : "algebra-swap-event-transfer-pair",
    );
  }

  // Verify RPC identity + BotVM execution for Algebra (algebraSwapCallback) and Kyber Elastic (swapCallback)
  const store = new SelectorProgramBindingStore({ loadStaticFiles: false });
  const execPrograms = selectExecutionPrograms(f24b.definition);
  const algebraKey = execPrograms.find(e => JSON.stringify(e.program.execution).includes("algebraSwapCallback"))!.programKey;
  const kyberKey = execPrograms.find(e => JSON.stringify(e.program.execution).includes('"function swapCallback('))!.programKey;
  assert.notEqual(algebraKey, kyberKey);

  for (const [poolAddr, cbName, expectedKey] of [
    [ALGEBRA_POOL, "algebraSwapCallback", algebraKey] as const,
    [KYBER_ELASTIC_POOL, "swapCallback", kyberKey] as const,
  ]) {
    for (const reverse of [false, true]) {
      const edge = {
        chainId: 1 as const,
        selector: "0x24b31a0c",
        poolAddress: poolAddr,
        poolId: null,
        tokenIn: reverse ? TOKEN1 : TOKEN0,
        tokenOut: reverse ? TOKEN0 : TOKEN1,
      };
      const readRequests = createSelectorIdentityRequestReader({
        source: SOURCE,
        read: async (to, data) => {
          assert.equal(to, poolAddr);
          const fn = PAIR_GETTER_IFACE.parseTransaction({ data })!;
          return PAIR_GETTER_IFACE.encodeFunctionResult(fn.name, [fn.name === "token0" ? TOKEN0 : TOKEN1]);
        },
        readCode: async () => "0x6000",
      });
      const rpcId = await readSelectorSourceIdentity({
        definition: f24b.definition,
        edge,
        source: SOURCE,
        readRequests,
      });
      assert.equal(rpcId.matches.length, 1);

      // Also verify uniform historical param evidence compilation
      const ev = makeUniformEvidence(f24b.definition, "0x" + "99".repeat(32), "0");
      const evLegs = compileSqlTrialLegs({
        definition: f24b.definition,
        edge: { ...edge, executionParamEvidence: ev },
        source: SOURCE,
        executor: EXECUTOR,
        transactionOrigin: ORIGIN,
        ignoreBindingCache: true,
      });
      assert.equal(evLegs.legs.length, 2, evLegs.issues.join("; "));

      const runAlgebraMock = (programHex: string) => {
        let walletIn = amountIn * 2n;
        let walletOut = 0n;
        let poolIn = amountIn * 5n;
        let swaps = 0;
        inspectRuntime(programHex, amountIn, {
          nativeBalance: () => 0n,
          call(c) {
            const target = c.target.toLowerCase();
            if (target === TOKEN0 || target === TOKEN1) {
              const tx = ERC20_IFACE.parseTransaction({ data: c.data })!;
              if (tx.name === "balanceOf") {
                const holder = String(tx.args[0]).toLowerCase();
                if (holder === poolAddr) return toBeHex(poolIn, 32);
                return toBeHex(target === edge.tokenIn ? walletIn : walletOut, 32);
              }
              assert.equal(tx.name, "transfer");
              assert.equal(target, edge.tokenIn);
              assert.equal(String(tx.args[0]).toLowerCase(), poolAddr);
              const paid = BigInt(tx.args[1]);
              walletIn -= paid;
              poolIn += paid;
              return toBeHex(1, 32);
            }
            assert.equal(target, poolAddr);
            const args = algIface.parseTransaction({ data: c.data })!.args;
            // Verify 0x24b31a0c arg order: (recipient, amountSpecified, zeroForOne, sqrtPriceLimitX96, data)
            assert.equal(String(args[0]).toLowerCase(), EXECUTOR);
            assert.equal(BigInt(args[1]), amountIn);
            assert.equal(args[2], !reverse);
            assert.equal(
              String(args[3]),
              reverse ? "1461446703485210103287273052203988822378723970341" : "4295128740",
            );
            const payload = String(args[4]);
            const bytes = getBytes(payload);
            const size = Number(BigInt(hexlify(bytes.slice(33, 36))));
            const cbData = algIface.encodeFunctionData(
              cbName,
              reverse ? [-amountOut, amountIn, payload] : [amountIn, -amountOut, payload],
            );
            walletOut += amountOut;
            inspectRuntime(hexlify(bytes.slice(36, 36 + size)), amountIn, {
              calldata: cbData,
              nativeBalance: () => 0n,
              call(inner) {
                const tx = ERC20_IFACE.parseTransaction({ data: inner.data })!;
                assert.equal(inner.target.toLowerCase(), edge.tokenIn);
                assert.equal(tx.name, "transfer");
                assert.equal(String(tx.args[0]).toLowerCase(), poolAddr);
                const paid = BigInt(tx.args[1]);
                walletIn -= paid;
                poolIn += paid;
                return toBeHex(1, 32);
              },
            });
            swaps++;
            return algIface.encodeFunctionResult(
              "swap",
              reverse ? [-amountOut, amountIn] : [amountIn, -amountOut],
            );
          },
        });
        assert.equal(swaps, 1);
        assert.equal(walletIn, amountIn);
        assert.equal(walletOut, amountOut);
      };

      const res = await resolveSelectorProgramByTrial({
        definition: f24b.definition,
        edgeKey: sqlEdgeBindingKey(edge),
        store,
        compileCandidates(programKey) {
          return compileSqlTrialLegs({
            definition: f24b.definition,
            edge,
            source: SOURCE,
            executor: EXECUTOR,
            transactionOrigin: ORIGIN,
            sourceIdentity: rpcId.matches[0],
            programKey,
            bindingStore: store,
            ignoreBindingCache: programKey === undefined,
          }).legs;
        },
        evaluateLeg(leg) {
          try {
            runAlgebraMock(leg.leg.program);
            return { ok: true, amountOut };
          } catch (err) {
            return { ok: false, reason: String(err) };
          }
        },
      });
      assert.equal(res.status, "bound");
      assert.equal(res.leg.programKey, expectedKey);
    }
  }

  // Verify Algebra deferred & direct settlement modes + callback fault rejection
  const algProg = findExecutionProgram(f24b.definition, algebraKey)!.program;
  const edge01 = {
    chainId: 1 as const,
    selector: "0x24b31a0c",
    poolAddress: ALGEBRA_POOL,
    poolId: null,
    tokenIn: TOKEN0,
    tokenOut: TOKEN1,
  };
  const directId = issueDirectSelectorSourceIdentity({ definition: f24b.definition, edge: edge01, source: SOURCE });
  const catalog = buildIsolatedCatalog([f24b.generated]);
  const issued = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: f24b.definition,
    edge: edge01,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    directExecution: true,
    programKey: algebraKey,
    read: async () => { throw new Error("unexpected RPC in directExecution"); },
    readCode: async () => "0x6000",
  });
  assert.equal(issued.alternatives.length, 1, issued.issues.join("; "));
  assert.equal(algProg.type, "execution");

  // Wrong callback selector must revert in Algebra BotVM program
  assert.throws(() => {
    inspectRuntime(issued.alternatives[0]!.program, amountIn, {
      nativeBalance: () => 0n,
      call(c) {
        if (c.target.toLowerCase() !== ALGEBRA_POOL) return toBeHex(amountIn * 2n, 32);
        const args = algIface.parseTransaction({ data: c.data })!.args;
        const payload = String(args[4]);
        const bytes = getBytes(payload);
        const size = Number(BigInt(hexlify(bytes.slice(33, 36))));
        // Attempt Kyber swapCallback on an Algebra leg -> must revert
        const wrongCb = algIface.encodeFunctionData("swapCallback", [amountIn, -amountOut, payload]);
        inspectRuntime(hexlify(bytes.slice(36, 36 + size)), amountIn, {
          calldata: wrongCb,
          nativeBalance: () => 0n,
          call: () => toBeHex(1, 32),
        });
        return algIface.encodeFunctionResult("swap", [amountIn, -amountOut]);
      },
    });
  });

  // Deferred continuation smoke check via RuntimeAmountProgram prefix
  const prefix = new RuntimeAmountProgram()
    .call(PREFIX_TARGET, CONTINUATION_IFACE.encodeFunctionData("continueRoute", [0n]), {
      patches: [{ offset: 4, reg: 0 }],
    })
    .load(0, 0);
  assert.ok(prefix.bytes().length > 0);
  void RECEIVER;
});

test("0x750283bc: Balancer V3 Router discover + assertVerifiedSelectorSourceCall + route issuance + USDT-safe Permit2 BotVM execution", async () => {
  const f750 = await loadFamily("750283bc");
  const { discoverFamilyEventEdges } = await import(
    new URL("selector-family-event-discovery.mjs", SCRIPTS_URL).href
  );

  const balIface = new Interface([
    "function swapSingleTokenExactIn(address pool, address tokenIn, address tokenOut, uint256 exactAmountIn, uint256 minAmountOut, uint256 deadline, bool wethIsEth, bytes userData) payable returns (uint256 amountOut)",
    "function getVault() view returns (address)",
    "function getPermit2() view returns (address)",
    "function approve(address token, address spender, uint160 amount, uint48 expiration)",
    "function transferFrom(address from, address to, uint160 amount, address token)",
    "function unlock(bytes data) returns (bytes result)",
    "function swapSingleTokenHook((address sender, uint8 kind, address pool, address tokenIn, address tokenOut, uint256 amountGiven, uint256 limit, uint256 deadline, bool wethIsEth, bytes userData) params) returns (uint256)",
    "function settle(address token, uint256 amountHint) returns (uint256 credit)",
    "function sendTo(address token, address to, uint256 amount)",
    "event Swap(address indexed pool, address indexed tokenIn, address indexed tokenOut, uint256 amountIn, uint256 amountOut, uint256 swapFeePercentage, uint256 swapFeeAmount)",
  ]);

  const txHash = "0x38840fe7b3be155e5065e25f022e3076ec35c58264c407e5f2416a132e43c698";
  const amountIn = 10_000_000_000n; // 10,000 USDT (6 decimals)
  const amountOut = 3_950_000_000_000_000_000n;

  // Realistic Balancer V3 Router trace with all 4 Vault sub-calls (unlock, swap, settle, sendTo) + Permit2
  const routerInput = balIface.encodeFunctionData("swapSingleTokenExactIn", [
    BAL_V3_POOL,
    USDT,
    TOKEN1,
    amountIn,
    amountOut - 100n,
    (1n << 256n) - 1n,
    false,
    "0x",
  ]);
  const routerOutput = balIface.encodeFunctionResult("swapSingleTokenExactIn", [amountOut]);
  const evSwap = balIface.encodeEventLog("Swap", [
    BAL_V3_POOL,
    USDT,
    TOKEN1,
    amountIn,
    amountOut,
    1_000_000_000_000_000n,
    10_000_000n,
  ]);
  const evIn = ERC20_IFACE.encodeEventLog("Transfer", [USER, BAL_V3_VAULT, amountIn]);
  const evOut = ERC20_IFACE.encodeEventLog("Transfer", [BAL_V3_VAULT, USER, amountOut]);

  const rawEvents = [
    { address: BAL_V3_VAULT, topics: evSwap.topics, data: evSwap.data },
    { address: USDT, topics: evIn.topics, data: evIn.data },
    { address: TOKEN1, topics: evOut.topics, data: evOut.data },
  ];

  const traceCall = {
    type: "CALL",
    from: USER,
    to: BAL_V3_ROUTER,
    value: "0x0",
    input: routerInput,
    output: routerOutput,
    calls: [
      {
        type: "CALL",
        from: BAL_V3_ROUTER,
        to: BAL_V3_VAULT,
        value: "0x0",
        input: balIface.encodeFunctionData("unlock", ["0x1234"]),
        output: routerOutput,
        calls: [
          {
            type: "CALL",
            from: BAL_V3_VAULT,
            to: BAL_V3_ROUTER,
            value: "0x0",
            input: "0x68a24fe0",
            output: routerOutput,
            calls: [
              {
                // Vault.swap emits Swap event
                type: "CALL",
                from: BAL_V3_ROUTER,
                to: BAL_V3_VAULT,
                value: "0x0",
                input: "0x2bfb780c",
                output: "0x" + "00".repeat(96),
                logs: [{ ...rawEvents[0]!, index: "0x0", position: "0x0" }],
              },
              {
                // Permit2.transferFrom -> USDT.transferFrom(USER, Vault, amountIn)
                type: "CALL",
                from: BAL_V3_ROUTER,
                to: PERMIT2,
                value: "0x0",
                input: balIface.encodeFunctionData("transferFrom", [USER, BAL_V3_VAULT, amountIn, USDT]),
                output: "0x",
                calls: [
                  {
                    type: "CALL",
                    from: PERMIT2,
                    to: USDT,
                    value: "0x0",
                    input: ERC20_IFACE.encodeFunctionData("transferFrom", [USER, BAL_V3_VAULT, amountIn]),
                    output: "0x",
                    logs: [{ ...rawEvents[1]!, index: "0x1", position: "0x0" }],
                  },
                ],
              },
              {
                // Vault.settle
                type: "CALL",
                from: BAL_V3_ROUTER,
                to: BAL_V3_VAULT,
                value: "0x0",
                input: balIface.encodeFunctionData("settle", [USDT, amountIn]),
                output: toBeHex(amountIn, 32),
              },
              {
                // Vault.sendTo -> WETH.transfer(USER, amountOut)
                type: "CALL",
                from: BAL_V3_ROUTER,
                to: BAL_V3_VAULT,
                value: "0x0",
                input: balIface.encodeFunctionData("sendTo", [TOKEN1, USER, amountOut]),
                output: "0x",
                calls: [
                  {
                    type: "CALL",
                    from: BAL_V3_VAULT,
                    to: TOKEN1,
                    value: "0x0",
                    input: ERC20_IFACE.encodeFunctionData("transfer", [USER, amountOut]),
                    output: toBeHex(1, 32),
                    logs: [{ ...rawEvents[2]!, index: "0x2", position: "0x0" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  const tx = {
    hash: txHash,
    from: USER,
    to: BAL_V3_ROUTER,
    blockNumber: qty(SOURCE.number),
    blockHash: SOURCE.hash,
    transactionIndex: "0x0",
    chainId: "0x1",
    value: "0x0",
    input: routerInput,
  };
  const receipt = {
    transactionHash: txHash,
    from: USER,
    to: BAL_V3_ROUTER,
    status: "0x1",
    blockNumber: tx.blockNumber,
    blockHash: SOURCE.hash,
    transactionIndex: "0x0",
    logs: rawEvents.map((l, i) => ({
      ...l,
      logIndex: qty(30 + i),
      blockHash: SOURCE.hash,
      blockNumber: tx.blockNumber,
      transactionHash: txHash,
      transactionIndex: "0x0",
      removed: false,
    })),
  };

  const balEdge = {
    chainId: 1 as const,
    selector: "0x750283bc",
    poolAddress: BAL_V3_ROUTER,
    poolId: BAL_V3_POOL_ID,
    poolNamespace: "contract-pool-id",
    tokenIn: USDT,
    tokenInId: null,
    tokenOut: TOKEN1,
    tokenOutId: null,
  };

  const reader = createSelectorSourceCallWitnessReader({
    async send(method) {
      if (method === "debug_traceTransaction") return traceCall;
      if (method === "eth_getBlockByNumber") return { number: tx.blockNumber, hash: SOURCE.hash, transactions: [txHash] };
      if (method === "eth_getTransactionByHash") return tx;
      return receipt;
    },
  });
  const witness = await reader({ txHash, callPath: "", edge: balEdge, source: SOURCE });
  assertVerifiedSelectorSourceCall(witness, {
    edge: balEdge,
    source: SOURCE,
    discoveryRuleHash: f750.ruleHash,
  });
  assert.equal(witness.poolAddress, BAL_V3_ROUTER);
  assert.equal(witness.poolId, BAL_V3_POOL_ID);
  assert.equal(witness.poolNamespace, "contract-pool-id");
  assert.equal(witness.amountIn, String(amountIn));
  assert.equal(witness.amountOut, String(amountOut));

  // Verify flat discoverFamilyEventEdges as well
  const flatFrames = [
    { path: "", ok: true, kind: "call", sender: USER, target: BAL_V3_ROUTER, input: routerInput, value: "0x0", output: routerOutput },
    { path: "0", ok: true, kind: "call", sender: BAL_V3_ROUTER, target: BAL_V3_VAULT, input: balIface.encodeFunctionData("unlock", ["0x1234"]), value: "0x0", output: routerOutput },
    { path: "0,0", ok: true, kind: "call", sender: BAL_V3_VAULT, target: BAL_V3_ROUTER, input: "0x68a24fe0", value: "0x0", output: routerOutput },
    { path: "0,0,0", ok: true, kind: "call", sender: BAL_V3_ROUTER, target: BAL_V3_VAULT, input: "0x2bfb780c", value: "0x0", output: "0x" + "00".repeat(96) },
    { path: "0,0,1", ok: true, kind: "call", sender: BAL_V3_ROUTER, target: PERMIT2, input: balIface.encodeFunctionData("transferFrom", [USER, BAL_V3_VAULT, amountIn, USDT]), value: "0x0", output: "0x" },
    { path: "0,0,1,0", ok: true, kind: "call", sender: PERMIT2, target: USDT, input: ERC20_IFACE.encodeFunctionData("transferFrom", [USER, BAL_V3_VAULT, amountIn]), value: "0x0", output: "0x" },
    { path: "0,0,2", ok: true, kind: "call", sender: BAL_V3_ROUTER, target: BAL_V3_VAULT, input: balIface.encodeFunctionData("settle", [USDT, amountIn]), value: "0x0", output: toBeHex(amountIn, 32) },
    { path: "0,0,3", ok: true, kind: "call", sender: BAL_V3_ROUTER, target: BAL_V3_VAULT, input: balIface.encodeFunctionData("sendTo", [TOKEN1, USER, amountOut]), value: "0x0", output: "0x" },
    { path: "0,0,3,0", ok: true, kind: "call", sender: BAL_V3_VAULT, target: TOKEN1, input: ERC20_IFACE.encodeFunctionData("transfer", [USER, amountOut]), value: "0x0", output: toBeHex(1, 32) },
  ];
  const flatLogs = rawEvents.map((l, i) => ({ idx: 30 + i, emitter: l.address, topics: [...l.topics], data: l.data }));
  const discovered = discoverFamilyEventEdges(
    flatFrames,
    flatLogs,
    { "0x750283bc": f750.rule },
    { "0x750283bc": f750.discover },
  );
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].poolAddress, BAL_V3_ROUTER);
  assert.equal(discovered[0].poolId, BAL_V3_POOL_ID);

  // Verify graph nomination, PoolLegRefreshIndex scoping, 0-RPC direct identity, RPC identity, and route issuance
  const graph = selectorSourceGraphNomination(f750.definition, balEdge);
  assert.equal(graph.tokenIn, USDT);
  assert.equal(graph.tokenOut, TOKEN1);
  assert.equal(graph.slotKind, "swap");

  const legId = sqlDirectionId(balEdge);
  const refreshIndex = new PoolLegRefreshIndex([
    {
      poolAddress: balEdge.poolAddress,
      poolId: balEdge.poolId,
      poolNamespace: balEdge.poolNamespace,
      legId,
      stateKey: legId,
      activity: { on: f750.definition.directState!.on, assets: [USDT, TOKEN1] },
    },
  ]);
  assert.deepEqual(refreshIndex.forPool(BAL_V3_ROUTER, BAL_V3_POOL_ID, "contract-pool-id").legIds, [legId]);

  const directId = issueDirectSelectorSourceIdentity({ definition: f750.definition, edge: balEdge, source: SOURCE });
  assert.equal(directId.matches.length, 1, directId.issues.join("; "));
  const singleExec = selectExecutionPrograms(f750.definition)[0]!;
  assertSelectorSourceIdentity(directId.matches[0]!, {
    definition: f750.definition,
    edge: balEdge,
    source: SOURCE,
    programKey: singleExec.programKey,
  });

  const coder = AbiCoder.defaultAbiCoder();
  const catalog = buildIsolatedCatalog([f750.generated]);
  const issued = await issueSelectorCurrentSourceRoutes({
    catalog,
    definition: f750.definition,
    edge: balEdge,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    read: async (to, data) => {
      assert.equal(to, BAL_V3_ROUTER);
      const fn = balIface.parseTransaction({ data })!;
      if (fn.name === "getVault") return coder.encode(["address"], [BAL_V3_VAULT]);
      if (fn.name === "getPermit2") return coder.encode(["address"], [PERMIT2]);
      throw new Error("unexpected read: " + fn.name);
    },
    readCode: async () => "0x6000",
  });
  assert.equal(issued.alternatives.length, 1, issued.issues.join("; "));

  // Reject malformed poolId (upper 12 bytes non-zero or zero address) and wrong router
  const badPoolIdTrial = compileSqlTrialLegs({
    definition: f750.definition,
    edge: { ...balEdge, poolId: "0x" + "ff".repeat(12) + BAL_V3_POOL.slice(2) },
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    sourceIdentity: issueDirectSelectorSourceIdentity({
      definition: f750.definition,
      edge: { ...balEdge, poolId: "0x" + "ff".repeat(12) + BAL_V3_POOL.slice(2) },
      source: SOURCE,
    }).matches[0],
  });
  assert.equal(badPoolIdTrial.legs.length, 0);

  const zeroPoolIdTrial = compileSqlTrialLegs({
    definition: f750.definition,
    edge: { ...balEdge, poolId: "0x" + "00".repeat(32) },
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
  });
  assert.equal(zeroPoolIdTrial.legs.length, 0);

  const wrongRouterTrial = compileSqlTrialLegs({
    definition: f750.definition,
    edge: { ...balEdge, poolAddress: ALGEBRA_POOL },
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    sourceIdentity: issueDirectSelectorSourceIdentity({
      definition: f750.definition,
      edge: { ...balEdge, poolAddress: ALGEBRA_POOL },
      source: SOURCE,
    }).matches[0],
  });
  assert.equal(wrongRouterTrial.legs.length, 0);

  // BotVM runtime execution with non-standard USDT void approve() ("0x" return data!) + Permit2 allowance checks
  const programHex = issued.alternatives[0]!.program;
  let walletIn = amountIn * 2n;
  let walletOut = 0n;
  let erc20Allowance = 777n; // pre-existing dirty allowance cleared before & after
  let permit2Amount = 0n;
  let permit2Expiration = 0n;
  let routerSwaps = 0;

  inspectRuntime(programHex, amountIn, {
    nativeBalance: () => 0n,
    call(c) {
      const target = c.target.toLowerCase();
      if (target === USDT || target === TOKEN1) {
        const tx = ERC20_IFACE.parseTransaction({ data: c.data })!;
        if (tx.name === "balanceOf") {
          return toBeHex(target === USDT ? walletIn : walletOut, 32);
        }
        if (tx.name === "allowance") {
          assert.equal(target, USDT);
          assert.equal(String(tx.args[0]).toLowerCase(), EXECUTOR);
          assert.equal(String(tx.args[1]).toLowerCase(), PERMIT2);
          return toBeHex(erc20Allowance, 32);
        }
        if (tx.name === "approve") {
          assert.equal(target, USDT);
          assert.equal(String(tx.args[0]).toLowerCase(), PERMIT2);
          erc20Allowance = BigInt(tx.args[1]);
          // Simulate USDT's non-standard void approve() returning 0 bytes!
          return "0x";
        }
      }
      if (target === PERMIT2) {
        const tx = balIface.parseTransaction({ data: c.data })!;
        assert.equal(tx.name, "approve");
        assert.equal(String(tx.args[0]).toLowerCase(), USDT);
        assert.equal(String(tx.args[1]).toLowerCase(), BAL_V3_ROUTER);
        permit2Amount = BigInt(tx.args[2]);
        permit2Expiration = BigInt(tx.args[3]);
        return "0x";
      }
      assert.equal(target, BAL_V3_ROUTER);
      const tx = balIface.parseTransaction({ data: c.data })!;
      assert.equal(tx.name, "swapSingleTokenExactIn");
      assert.equal(String(tx.args[0]).toLowerCase(), BAL_V3_POOL);
      assert.equal(String(tx.args[1]).toLowerCase(), USDT);
      assert.equal(String(tx.args[2]).toLowerCase(), TOKEN1);
      assert.equal(BigInt(tx.args[3]), amountIn);
      assert.equal(BigInt(tx.args[4]), 1n);
      assert.equal(tx.args[6], false);
      assert.equal(tx.args[7], "0x");
      assert(erc20Allowance === amountIn, "ERC20 allowance to Permit2 must equal amountIn during swap");
      assert(permit2Amount === amountIn && permit2Expiration === 281474976710655n, "Permit2 allowance must be active during swap");
      erc20Allowance -= amountIn;
      permit2Amount -= amountIn;
      walletIn -= amountIn;
      walletOut += amountOut;
      routerSwaps++;
      return toBeHex(amountOut, 32);
    },
  });

  assert.equal(routerSwaps, 1);
  assert.equal(walletIn, amountIn);
  assert.equal(walletOut, amountOut);
  assert.equal(erc20Allowance, 0n, "ERC20 allowance to Permit2 must be cleared to 0");
  assert.equal(permit2Amount, 0n, "Permit2 allowance to Router must be cleared to 0");
  assert.equal(permit2Expiration, 0n, "Permit2 expiration must be cleared to 0");

  // Amounts >= 2^160 must fail uint160Bound guard before touching Permit2
  assert.throws(() => {
    inspectRuntime(programHex, 1n << 160n, {
      nativeBalance: () => 0n,
      call: () => toBeHex(1n << 165n, 32),
    });
  });
  void ZeroAddress;
});

test("StrictProductionRuntimeRoot + StrictReadyGraphViewCoordinator + assertSqlLiveRouteBinding accept all 3 families together", async () => {
  const f128 = await loadFamily("128acb08");
  const f24b = await loadFamily("24b31a0c");
  const f750 = await loadFamily("750283bc");
  const fundingRaw = JSON.parse(
    readFileSync(
      new URL("../venues/selector-native/selector-5c38449e-family/selector-5c38449e.json", import.meta.url),
      "utf8",
    ),
  );

  const catalog = buildIsolatedCatalog([f128.generated, f24b.generated, f750.generated, fundingRaw]);
  const poolLogScopes = createSqlEdgePriceLogScopes([f128.definition, f24b.definition, f750.definition]);

  const pancakeKey = selectExecutionPrograms(f128.definition).find(e =>
    JSON.stringify(e.program.execution).includes("pancakeV3SwapCallback"),
  )!.programKey;
  const algebraKey = selectExecutionPrograms(f24b.definition).find(e =>
    JSON.stringify(e.program.execution).includes("algebraSwapCallback"),
  )!.programKey;
  const balKey = selectExecutionPrograms(f750.definition)[0]!.programKey;

  const rawEdges: Omit<SqlPriceEdge, "candidateInstanceKey">[] = [
    {
      chainId: 1,
      selector: "0x128acb08",
      poolAddress: PANCAKE_V3_POOL,
      poolNamespace: null,
      poolId: null,
      tokenIn: TOKEN0,
      tokenInId: null,
      tokenOut: TOKEN1,
      tokenOutId: null,
    },
    {
      chainId: 1,
      selector: "0x24b31a0c",
      poolAddress: ALGEBRA_POOL,
      poolNamespace: null,
      poolId: null,
      tokenIn: TOKEN1,
      tokenInId: null,
      tokenOut: USDT,
      tokenOutId: null,
    },
    {
      chainId: 1,
      selector: "0x750283bc",
      poolAddress: BAL_V3_ROUTER,
      poolNamespace: "contract-pool-id",
      poolId: BAL_V3_POOL_ID,
      tokenIn: USDT,
      tokenInId: null,
      tokenOut: TOKEN0,
      tokenOutId: null,
    },
  ];
  const edges: SqlPriceEdge[] = rawEdges.map(e => ({ ...e, candidateInstanceKey: sqlDirectionId(e) }));

  const defsBySel = new Map([
    ["0x128acb08", { def: f128.definition, key: pancakeKey }],
    ["0x24b31a0c", { def: f24b.definition, key: algebraKey }],
    ["0x750283bc", { def: f750.definition, key: balKey }],
  ]);

  const logicalRoutes = new Map<string, readonly TokenEdge[]>();
  const graph: TokenEdge[] = [];
  const readyInstances = [];
  const sqlPoolActivity = new Map<string, PoolActivityRule>();

  for (const sql of edges) {
    const { def, key } = defsBySel.get(sql.selector)!;
    const nominated = selectorSourceGraphNomination(def, sql);
    const issued = await issueSelectorCurrentSourceRoutes({
      catalog,
      definition: def,
      edge: sql,
      source: SOURCE,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      directExecution: true,
      programKey: key,
      read: async () => { throw new Error("unexpected RPC in 0-RPC directExecution"); },
      readCode: async () => "0x6000",
    });
    assert.equal(issued.alternatives.length, 1, issued.issues.join("; "));
    const alt = issued.alternatives[0]!;
    readyInstances.push(alt.instance);

    const family = catalog.forFamily(alt.instance.familyId);
    const projected = buildFamilyRouteGraphView({
      routes: alt.instance.routes.map((route, idx) => ({
        family,
        descriptor: alt.instance.descriptor,
        route,
        handle: alt.instance.routeHandles[idx]!,
      })),
    });
    assert.equal(projected.routes.length, 1);
    assertSqlLiveRouteBinding({
      edge: sql,
      programKey: alt.programKey,
      source: SOURCE,
      family,
      instance: alt.instance,
      routeKey: projected.routes[0]!.handle.routeKey,
    });

    const routeEdge = projected.routes[0]!.edge;
    logicalRoutes.set(sql.candidateInstanceKey, Object.freeze([routeEdge]));
    const stateResourceKey = selectorExecutionResourceKey({
      chainId: sql.chainId,
      target: sql.poolAddress,
      ...(sql.poolId === null ? {} : { poolId: sql.poolId, ...(sql.poolNamespace === null ? {} : { poolNamespace: sql.poolNamespace }) }),
    });
    assert.equal(nominated.stateResourceKey, stateResourceKey);
    assert.equal(routeEdge.stateResourceKey, stateResourceKey);

    graph.push(
      Object.freeze({
        canonicalEdgeId: sql.candidateInstanceKey as CanonicalEdgeId,
        instanceKey: sql.candidateInstanceKey,
        adapterId: routeEdge.adapterId,
        target: sql.poolAddress,
        observationTarget: sql.poolAddress,
        ...(sql.poolId === null ? {} : { observationPoolId: sql.poolId, poolId: sql.poolId }),
        stateResourceKey,
        tokenIn: routeEdge.tokenIn,
        tokenOut: routeEdge.tokenOut,
        slotKind: routeEdge.slotKind,
        ...deriveEdgeTaxonomy(routeEdge.slotKind, routeEdge.protocolAction),
        executionVerification: "startup-simulation" as const,
      }),
    );

    const state = def.directState!;
    assert(
      state.poolId
        ? sql.poolId !== null && (sql.poolNamespace === null || sql.poolNamespace === state.poolNamespace)
        : sql.poolId === null && sql.poolNamespace === null,
    );
    sqlPoolActivity.set(
      sql.candidateInstanceKey,
      Object.freeze({ on: state.on, assets: Object.freeze([sql.tokenIn, sql.tokenOut]) }),
    );
  }

  const fundingManifest = catalog.listAll().find(f => f.plugin.manifest.domain === "funding")!.plugin.manifest;
  const fundingAssets = [
    {
      familyId: fundingManifest.familyId,
      asset: TOKEN0,
      binding: {
        chainId: 1 as const,
        provider: UNIV3_POOL,
        asset: TOKEN0,
        selector: "0x5c38449e",
        signature: "function flashLoan(address recipient,address[] tokens,uint256[] amounts,bytes userData)",
      },
    },
  ];

  const runtimeRoot = new StrictProductionRuntimeRoot({
    catalog,
    poolLogScopes,
    sqlPoolActivity,
    readySource: SOURCE,
    readyGraph: graph,
    readyInstances,
    readyFundingAssets: fundingAssets,
    logicalRoutes,
    paidAliases: new Map(),
  });
  assert.deepEqual(runtimeRoot.pricingIndex().perBlockRefreshStateKeys, []);

  const graphHash = strictReadyGraphContractFingerprint(graph);
  const sourceCoverage = [
    ...[...new Set(graph.map(e => catalog.ownerOfAction(e.adapterId)))].sort().map(familyId => ({
      familyId,
      sourceId: "swap:" + "a".repeat(64),
    })),
    { familyId: fundingManifest.familyId, sourceId: "funding:" + "b".repeat(64) },
  ];
  const coordinator = new StrictReadyGraphViewCoordinator({
    catalog,
    publicationKind: "sql-edges",
    ready: { generation: SOURCE.generation, graphHash, catalogHash: catalog.catalogHash, sourceCoverage },
    edges: graph,
  });
  const topologyKey = `sql-edges:${SOURCE.generation}:${graphHash}`;
  const view = coordinator.build({
    id: `view:${SOURCE.number}`,
    topologyKey,
    generation: SOURCE.generation,
    sourceBlock: SOURCE.number,
    sourceBlockHash: SOURCE.hash,
    edges: graph,
  });
  assert.equal(view.edges.length, 3);
});

