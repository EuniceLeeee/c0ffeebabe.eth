import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { AbiCoder, EventFragment, Interface, ZeroAddress, keccak256, toBeHex, toUtf8Bytes } from "ethers";
import { fastKeccak256Bytes, fastKeccak256Hex, fastKeccak256Utf8, isNativeKeccakActive } from "../fast-keccak.js";
import { runtimeSettlementFlowHash } from "../../adapters/runtime-amount-program.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { prepareSqlSourceStartupInputs } from "../sql-startup-price-input.js";
import { buildSqlEdgeLiveProducer, sqlSelectorModules } from "../sql-edge-live-producer.js";
import { selectExecutionPrograms } from "../venues/selector-program-role.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import { readBlockTouchedStateKeys } from "../blockscan-touched-state.js";
import { PoolLegRefreshIndex, observePoolLegRefresh, padAssetPoolId } from "../pool-leg-refresh.js";
import { productionPoolLogScopes } from "../venues/production-pool-log-scopes.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "../venues/production-family-composition.js";
import { NodeStrictClient } from "../simulator/node-strict-client.js";
import { createNodeFundingCache } from "../simulator/node-input-funding.js";
import { nodeSimulateV1Environment } from "../simulator/node-simulate-v1.js";
import {
  CREDIT_BATCH_MAGIC,
  CREDIT_BATCH_RUN_SELECTOR,
  buildCreditBatchExecutorCode,
  decodeCreditBatchReturnData,
  encodeCreditBatchCalldata,
  partitionCreditBatchItems,
} from "../simulator/credit-batch-probe.js";
import { PinnedRethQuoteBackend } from "../pinned-reth-quote-backend.js";
import { createBlockScanSimAmountSelector } from "../simulator/blockscan-sim-amount-selector.js";
import { RuntimeAmountProgram, runtimeAmountFlowAdapter } from "../../adapters/runtime-amount-program.js";
import { buildDeclarativeExecutionProgram, resolveCreditRuntimeLegBuilder } from "../venues/declarative-execution.js";
import { compileDeclarativeValues } from "../venues/declarative-values.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { StrictSimulateRequest } from "../revm-sim-client.js";
import { buildBlockScanEthView, createIncrementalBlockScanEthViewBuilder, isEthViewBuiltFromEdges } from "../blockscan-eth-view.js";
import { scanBlockStateFromResolvedMids } from "../detector/blockscan-scanner-core.js";
import { selectTopHopQuotes, selectTopHopQuotesWithKept } from "../detector/blockscan-hop-quotes.js";
import { enumerateJointDfs } from "../detector/blockscan-joint-dfs.js";
import { enumerateRustPaired } from "../detector/blockscan-paired-rust.js";
import type { DfsQuote, DirectedPriceSignal } from "../detector/blockscan-paired-dfs.js";
import {
  buildExecuteCalldata,
  buildExecuteCalldataBytes,
  buildRawExecuteCalldata,
  buildRawExecuteCalldataBytes,
} from "../../shared/executor/botvm-executor.js";
import { encodeSelectorFundingCallData, selectorFundingCallArguments, normalizeSelectorNativeFundingDefinition } from "../venues/selector-native-funding-definition.js";
import {
  buildEffectiveMids,
  effectiveAmountReferences,
  effectiveEnumerationMids,
  effectiveHistoricalRankingById,
  effectiveHistoricalRankingDeltaSince,
  effectiveHistoricalRankingHint,
  effectiveMidPairStatistics,
  effectiveMidStatusCounts,
  type EffectiveMidSnapshot,
  type EffectivePricingInput,
} from "../blockscan-effective-mid.js";
import {
  DirectedRateReferenceIndex,
  tokenToWethReferencesFromRates,
  type RawTokenRate,
} from "../blockscan-amount-reference.js";
import { createBlockScanStartupExecutionPreflight } from "../blockscan-startup-execution-preflight.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import type { StartupNodeInvocation, StartupNodeSimulation } from "../blockscan-startup-node-simulation.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";
import {
  StrictCurrentRuntimeCoordinator,
  isTrustedPublishedAtomicRuntimeSnapshot,
} from "../strict-current-runtime-coordinator.js";
import { organizeEffectivePricing } from "../blockscan-eth-view.js";
import {
  assertAtomicBlockScanRuntime,
  detectProductionBlockScanOpportunities,
} from "../detector/blockscan-scanner-production.js";
import {
  blockScanEdgeKey,
  createVerifiedGraphView,
  exactSetHash,
} from "../venues/blockscan-state-capability.js";
import type { TokenEdge } from "../planner/token-graph.js";

const ABI = AbiCoder.defaultAbiCoder();
const addr = (n: number) => toBeHex(n, 20).toLowerCase();
const b32 = (n: number) => toBeHex(n, 32).toLowerCase();
const padAddrTopic = (address: string) => "0x000000000000000000000000" + address.toLowerCase().slice(2);

const WETH = ADDR.WETH.toLowerCase();
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const LINK = "0x514910771af9ca656af840dff83e8264ecf986ca";
const WBTC = "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const NATIVE_ETH = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const MORPHO_BLUE = "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb";
const FLUID_LIQUIDITY = "0x52aa899454998be5b000ad077a46bbe360f4e497";

function makeSqlRow(
  selector: string,
  poolAddress: string,
  tokenIn: string,
  tokenOut: string,
  poolId: string | null = null,
  poolNamespace: string | null = poolId ? "contract-pool-id" : null,
): SqlPriceEdge {
  const row: SqlPriceEdge = {
    candidateInstanceKey: "",
    chainId: 1,
    selector,
    poolAddress: poolAddress.toLowerCase(),
    poolNamespace,
    poolId,
    tokenIn: tokenIn.toLowerCase(),
    tokenOut: tokenOut.toLowerCase(),
    tokenInId: null,
    tokenOutId: null,
  };
  return { ...row, candidateInstanceKey: sqlDirectionId(row) };
}

test("credit families use on-touch refresh and asset/marketId pair scoping without 299-leg fallback", async () => {
  const source10 = { number: 10, hash: b32(10), generation: 1 };
  const aavePool = "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2";
  const cometPool = "0xc3d688b66703497daa19211eedff47f25384cdc3";
  const siloPool = addr(0x7010);
  const fluidVaultA = addr(0x7001);
  const fluidVaultB = addr(0x7002);
  const morphoIdA = b32(0xabc1);
  const morphoIdB = b32(0xabc2);

  const aaveWethUsdc = makeSqlRow("0xa415bcad", aavePool, WETH, USDC);
  const aaveUsdcWeth = makeSqlRow("0xa415bcad", aavePool, USDC, WETH);
  const aaveLinkWeth = makeSqlRow("0xa415bcad", aavePool, LINK, WETH);
  const cometWbtcUsdc = makeSqlRow("0xf3fef3a3", cometPool, WBTC, USDC, padAddrTopic(WBTC), "comet-collateral");
  const cometLinkUsdc = makeSqlRow("0xf3fef3a3", cometPool, LINK, USDC, padAddrTopic(LINK), "comet-collateral");
  const siloLinkUsdc = makeSqlRow("0x4b8a3529", siloPool, LINK, USDC, padAddrTopic(LINK), "silo-v1-collateral");
  const siloWbtcUsdc = makeSqlRow("0x4b8a3529", siloPool, WBTC, USDC, padAddrTopic(WBTC), "silo-v1-collateral");
  const morphoA = makeSqlRow("0x50d8cd4b", MORPHO_BLUE, WETH, USDC, morphoIdA, "morpho-blue-market");
  const morphoB = makeSqlRow("0x50d8cd4b", MORPHO_BLUE, WBTC, USDC, morphoIdB, "morpho-blue-market");
  const fluidEthUsdc = makeSqlRow("0x032d2276", fluidVaultA, NATIVE_ETH, USDC);
  const fluidWbtcUsdc = makeSqlRow("0x032d2276", fluidVaultB, WBTC, USDC);

  const swapAnchor = makeSqlRow(
    "0x48c89491",
    "0x000000000004444c5dc75cb358380d2e3de08a90",
    WETH,
    USDC,
    b32(0x1234),
    "contract-pool-id",
  );

  const sqlRows = [
    swapAnchor,
    aaveWethUsdc,
    aaveUsdcWeth,
    aaveLinkWeth,
    cometWbtcUsdc,
    cometLinkUsdc,
    siloLinkUsdc,
    siloWbtcUsdc,
    morphoA,
    morphoB,
    fluidEthUsdc,
    fluidWbtcUsdc,
  ];

  // Fast 0-RPC topology projection path used by live SQL startup
  const ready = await prepareSqlSourceStartupInputs({
    edges: sqlRows,
    source: source10,
    executor: addr(0x9001),
    transactionOrigin: addr(0x9002),
    concurrency: 16,
  });
  assert.deepEqual(ready.unavailable, []);
  assert.equal(ready.markets.size, sqlRows.length);

  // Verify every credit row received "on-touch" policy in 0-RPC startup projection
  for (const r of sqlRows.slice(1)) {
    const market = ready.markets.get(r.candidateInstanceKey)!;
    assert(market, `missing market for ${r.selector}`);
    for (const policy of market.variants.values()) {
      assert.equal(policy, "on-touch", `credit selector ${r.selector} must default to on-touch`);
    }
  }

  const fundManifest = catalog.listAll().find(f => f.plugin.manifest.domain === "funding")!.plugin.manifest;
  const { runtimeRoot: root, graph } = buildSqlEdgeLiveProducer({
    edges: sqlRows,
    source: source10,
    currentHead: 10,
    swapTableSha256: "a".repeat(64),
    fundingTableSha256: "b".repeat(64),
    fundingAssets: [
      {
        familyId: fundManifest.familyId,
        asset: WETH,
        binding: { chainId: 1, provider: addr(0x5001), asset: WETH, selector: "0x12345678", signature: "offline()" },
      },
    ],
    materialized: ready.materialized,
    trialMarkets: ready.markets,
    admitCandidateSelectors: true,
    unavailable: [],
  });

  // 1. Default credit refresh policy is on-touch (0 per-block credit keys)
  const perBlockSet = new Set(root.pricingIndex().perBlockRefreshStateKeys);
  for (const r of sqlRows.slice(1)) {
    const e = graph.find(x => x.canonicalEdgeId === r.candidateInstanceKey)!;
    assert(e, `missing graph edge for ${r.selector}`);
    assert.equal(perBlockSet.has(e.stateResourceKey!), false);
  }

  const edgeFor = (r: SqlPriceEdge) => graph.find(e => e.canonicalEdgeId === r.candidateInstanceKey)!;

  const evalLogsAt11 = async (logs: readonly { address: string; topics: readonly string[]; data: string }[]) => {
    const header10 = { hash: b32(10), parentHash: b32(9), transactionHashes: [], passiveTouchedAddresses: [] as string[] };
    const header11 = { hash: b32(11), parentHash: b32(10), transactionHashes: [], passiveTouchedAddresses: [] as string[] };
    const provider = {
      async getLogs(filter: { blockHash?: string }) {
        assert.equal(filter.blockHash, b32(11));
        return logs.map(l => ({ ...l, blockHash: b32(11) }));
      },
      async send() {
        throw new Error("unexpected send");
      },
    };
    const touched = await readBlockTouchedStateKeys(
      provider as any,
      11,
      MORPHO_BLUE,
      header11,
      { previousSource: source10, readHeader: async n => (n === 10 ? header10 : header11) },
      root.resolveBlockTouchedStateKeys,
      { mode: "logs" },
    );
    const plan = root.sqlPoolPriceRefreshPlan(touched, source10, { number: 11, hash: b32(11) });
    assert(plan, "expected valid sqlPoolPriceRefreshPlan");
    return plan;
  };

  // 2. Aave Supply(reserve=LINK) dirties ONLY (AavePool, LINK) leg, leaving WETH<->USDC clean
  const aaveSupplyTopic = EventFragment.from(
    "event Supply(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint16 indexed referralCode)",
  ).topicHash;
  const planAaveLink = await evalLogsAt11([
    {
      address: aavePool,
      topics: [aaveSupplyTopic, padAddrTopic(LINK), padAddrTopic(addr(0x111)), b32(0)],
      data: ABI.encode(["address", "uint256"], [addr(0x111), 100n]),
    },
  ]);
  assert.equal(planAaveLink.shouldRefresh(edgeFor(aaveLinkWeth)), true);
  assert.equal(planAaveLink.shouldRefresh(edgeFor(aaveWethUsdc)), false);
  assert.equal(planAaveLink.shouldRefresh(edgeFor(aaveUsdcWeth)), false);

  // 2b. Aave non-price UserEModeSet dirties 0 credit legs
  const aaveEmodeTopic = EventFragment.from("event UserEModeSet(address indexed user, uint8 categoryId)").topicHash;
  const planAaveEmode = await evalLogsAt11([
    { address: aavePool, topics: [aaveEmodeTopic, padAddrTopic(addr(0x111))], data: b32(1) },
  ]);
  assert.equal(planAaveEmode.shouldRefresh(edgeFor(aaveLinkWeth)), false);
  assert.equal(planAaveEmode.shouldRefresh(edgeFor(aaveWethUsdc)), false);

  // 3. Comet SupplyCollateral(asset=WBTC) dirties ONLY WBTC leg; base Supply dirties ALL Comet legs
  const cometColTopic = EventFragment.from(
    "event SupplyCollateral(address indexed from, address indexed dst, address indexed asset, uint256 amount)",
  ).topicHash;
  const planCometWbtc = await evalLogsAt11([
    {
      address: cometPool,
      topics: [cometColTopic, padAddrTopic(addr(0x1)), padAddrTopic(addr(0x2)), padAddrTopic(WBTC)],
      data: b32(50),
    },
  ]);
  assert.equal(planCometWbtc.shouldRefresh(edgeFor(cometWbtcUsdc)), true);
  assert.equal(planCometWbtc.shouldRefresh(edgeFor(cometLinkUsdc)), false);

  const cometBaseSupplyTopic = EventFragment.from(
    "event Supply(address indexed from, address indexed dst, uint256 amount)",
  ).topicHash;
  const planCometBase = await evalLogsAt11([
    {
      address: cometPool,
      topics: [cometBaseSupplyTopic, padAddrTopic(addr(0x1)), padAddrTopic(addr(0x2))],
      data: b32(50),
    },
  ]);
  assert.equal(planCometBase.shouldRefresh(edgeFor(cometWbtcUsdc)), true);
  assert.equal(planCometBase.shouldRefresh(edgeFor(cometLinkUsdc)), true);

  // 3b. Silo Deposit(asset=LINK) dirties ONLY siloLinkUsdc, leaving siloWbtcUsdc clean
  const siloDepositTopic = EventFragment.from(
    "event Deposit(address indexed asset, address indexed depositor, uint256 amount, bool collateralOnly)",
  ).topicHash;
  const planSiloLink = await evalLogsAt11([
    {
      address: siloPool,
      topics: [siloDepositTopic, padAddrTopic(LINK), padAddrTopic(addr(0x1))],
      data: ABI.encode(["uint256", "bool"], [100n, false]),
    },
  ]);
  assert.equal(planSiloLink.shouldRefresh(edgeFor(siloLinkUsdc)), true);
  assert.equal(planSiloLink.shouldRefresh(edgeFor(siloWbtcUsdc)), false);

  // 4. Morpho Blue Borrow(id=morphoIdA) dirties ONLY morphoA with 0 fallback legs; FlashLoan touches 0 legs
  const morphoBorrowTopic = EventFragment.from(
    "event Borrow(bytes32 indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets, uint256 shares)",
  ).topicHash;
  const morphoBorrowLog = {
    address: MORPHO_BLUE,
    topics: [morphoBorrowTopic, morphoIdA, padAddrTopic(addr(0x1)), padAddrTopic(addr(0x2))],
    data: ABI.encode(["address", "uint256", "uint256"], [addr(0x1), 100n, 100n]),
  };
  const directHit = root.sqlPoolTouches({ kind: "log", ...morphoBorrowLog });
  assert.deepEqual(directHit.fallbackLegIds, []);
  const planMorphoA = await evalLogsAt11([morphoBorrowLog]);
  assert.equal(planMorphoA.shouldRefresh(edgeFor(morphoA)), true);
  assert.equal(planMorphoA.shouldRefresh(edgeFor(morphoB)), false);

  const morphoFlashTopic = EventFragment.from(
    "event FlashLoan(address indexed caller, address indexed token, uint256 assets)",
  ).topicHash;
  const planMorphoFlash = await evalLogsAt11([
    {
      address: MORPHO_BLUE,
      topics: [morphoFlashTopic, padAddrTopic(addr(0x1)), padAddrTopic(USDC)],
      data: b32(1000),
    },
  ]);
  assert.equal(planMorphoFlash.shouldRefresh(edgeFor(morphoA)), false);
  assert.equal(planMorphoFlash.shouldRefresh(edgeFor(morphoB)), false);

  // 5. Fluid Liquidity LogOperate(user=fluidVaultA, token=0x0 native ETH) dirties fluidEthUsdc only
  const fluidOperateTopic = EventFragment.from(
    "event LogOperate(address indexed user, address indexed token, int256 supplyAmount, int256 borrowAmount, address withdrawTo, address borrowTo, uint256 totalAmounts, uint256 exchangePricesAndConfig)",
  ).topicHash;
  const planFluidEth = await evalLogsAt11([
    {
      address: FLUID_LIQUIDITY,
      topics: [fluidOperateTopic, padAddrTopic(fluidVaultA), b32(0)],
      data: "0x" + "00".repeat(32 * 6),
    },
  ]);
  assert.equal(planFluidEth.shouldRefresh(edgeFor(fluidEthUsdc)), true);
  assert.equal(planFluidEth.shouldRefresh(edgeFor(fluidWbtcUsdc)), false);

  // 6. Address-only protocol leg and asset-scoped credit leg coexist on same shared pool address
  const scopes = productionPoolLogScopes();
  const mixedIndex = new PoolLegRefreshIndex([
    {
      poolAddress: aavePool,
      legId: "proto-leg",
      stateKey: "state:proto",
      activity: { on: ["log-emitter"], assets: [WETH] },
    },
    {
      poolAddress: aavePool,
      legId: "credit-link",
      stateKey: "state:shared-aave",
      activity: { on: ["asset-scoped-pool"], assets: [LINK, WETH] },
    },
    {
      poolAddress: aavePool,
      legId: "credit-usdc",
      stateKey: "state:shared-aave",
      activity: { on: ["asset-scoped-pool"], assets: [USDC, WETH] },
    },
  ]);
  const obs = observePoolLegRefresh(
    mixedIndex,
    {
      kind: "log",
      address: aavePool,
      topics: [aaveSupplyTopic, padAddrTopic(LINK), padAddrTopic(addr(0x111)), b32(0)],
      data: "0x",
    },
    scopes,
  );
  assert.deepEqual(new Set(obs.legIds), new Set(["proto-leg", "credit-link"]));
  assert(!obs.legIds.includes("credit-usdc"));
  assert.equal(padAssetPoolId(LINK).length, 66);
});

test("NodeStrictClient executes non-canonical direct protocol calls via eth_simulateV1 with zero trace RPCs", async () => {
  const executor = addr(0x1111);
  const origin = addr(0x5555);
  const target = addr(0x2222);
  const tokenA = addr(0x3333);
  const tokenB = addr(0x4444);
  const blockHash = b32(0xaa);
  const stateRoot = b32(0xcc);
  const header = {
    number: "0x64",
    hash: blockHash,
    parentHash: b32(0xbb),
    stateRoot,
    timestamp: "0x3e8",
    gasLimit: "0x2625a00",
  };
  const env = nodeSimulateV1Environment(header);
  const code = { code: "0x6000", keccak256: keccak256("0x6000") };
  const counts: Record<string, number> = {};

  const rpcServer = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
    });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const replies = items.map((item: any) => {
        const method: string = item.method;
        counts[method] = (counts[method] ?? 0) + 1;
        if (method.startsWith("debug_") || method.startsWith("trace_")) {
          return { jsonrpc: "2.0", id: item.id, error: { code: -32601, message: "trace forbidden" } };
        }
        if (method === "eth_chainId") return { jsonrpc: "2.0", id: item.id, result: "0x1" };
        if (method === "eth_getBlockByHash" || method === "eth_getBlockByNumber") {
          return { jsonrpc: "2.0", id: item.id, result: header };
        }
        if (method === "eth_getCode") {
          const who = item.params[0].toLowerCase();
          return { jsonrpc: "2.0", id: item.id, result: who === executor ? code.code : who === target ? "0x6001" : "0x" };
        }
        if (method === "eth_simulateV1") {
          const calls = item.params[0].blockStateCalls[0].calls;
          // Top-level V1 executes [beforeProbe, targetCall, afterProbe]
          assert.equal(calls.length, 3);
          return {
            jsonrpc: "2.0",
            id: item.id,
            result: [
              {
                parentHash: blockHash,
                number: env.blockOverrides.number,
                timestamp: env.blockOverrides.time,
                gasLimit: header.gasLimit,
                baseFeePerGas: "0x0",
                calls: [
                  { status: "0x1", returnData: ABI.encode(["uint256", "uint256"], [1000n, 0n]), gasUsed: "0x5208", logs: [] },
                  { status: "0x1", returnData: toBeHex(4242n, 32), gasUsed: "0x9000", logs: [] },
                  { status: "0x1", returnData: ABI.encode(["uint256", "uint256"], [900n, 250n]), gasUsed: "0x5208", logs: [] },
                ],
              },
            ],
          };
        }
        throw new Error(`unexpected RPC method: ${method}`);
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
    });
  });

  await new Promise<void>(resolve => rpcServer.listen(0, "127.0.0.1", resolve));
  const port = (rpcServer.address() as { port: number }).port;
  const rpcUrl = `http://127.0.0.1:${port}`;
  const client = new NodeStrictClient({
    timeoutMs: 5_000,
    executor,
    executorRuntimeCode: code,
    simulationMethod: "eth_simulateV1",
    tracePolicy: "forbid",
  });

  try {
    const req: StrictSimulateRequest = {
      rpcUrl,
      blockNumber: 100,
      sourcePin: { blockHash, chainId: 1, stateRoot },
      from: executor,
      to: target,
      data: "0x12345678" + "00".repeat(32),
      callerMode: "impersonated-call-frame",
      transactionOrigin: origin,
      observeTokenBalances: [
        { token: tokenA, account: executor },
        { token: tokenB, account: executor },
      ],
    };
    const res = await client.strictSimulate(req);
    assert.equal(res.success, true);
    assert.equal(res.output, toBeHex(4242n, 32));
    assert.equal(counts.debug_traceCall, undefined);
    assert.equal(counts.eth_simulateV1, 1);
    assert.deepEqual(res.strict?.tokenDeltas, [
      { token: tokenA, account: executor, delta: "-100" },
      { token: tokenB, account: executor, delta: "250" },
    ]);
  } finally {
    await client.closeAndDrain();
    await new Promise<void>(resolve => rpcServer.close(() => resolve()));
  }
});

test("buildEffectiveMids keeps fastPoolCarryIndices with credit state-keys, compacts >4096 overlays losslessly, and preserves immutability across abort/reorg", async () => {
  const edgeCount = 4_250;
  const edgesMutable: TokenEdge[] = [];
  for (let i = 0; i < edgeCount; i++) {
    const tokOut = addr(0x20_000 + i);
    const id = `swap-edge-${i}`;
    edgesMutable.push(
      Object.freeze({
        canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
        instanceKey: id,
        tokenIn: WETH,
        tokenOut: tokOut,
        target: addr(0x40_000 + i),
        adapterId: "fixture-swap",
        slotKind: "swap",
        edgeKind: "swap",
        leavesStandingPosition: false,
        executionVerification: "startup-simulation",
      }),
    );
  }
  // Include standing-position credit edges in both graph and pricingStateKeyByEdgeKey
  for (let c = 0; c < 12; c++) {
    const id = `credit-edge-${c}`;
    edgesMutable.push(
      Object.freeze({
        canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
        instanceKey: id,
        tokenIn: WETH,
        tokenOut: addr(0x20_000 + c),
        target: MORPHO_BLUE,
        adapterId: "fixture-credit",
        slotKind: "lend" as const,
        edgeKind: "lend" as const,
        leavesStandingPosition: true,
        executionVerification: "startup-simulation" as const,
      }) as unknown as TokenEdge,
    );
  }
  const frozenEdges = Object.freeze(edgesMutable);
  const stateKeyMap = Object.freeze(
    new Map(frozenEdges.map(e => [blockScanEdgeKey(e), String(e.canonicalEdgeId)])),
  );

  let multByBlock = new Map<number, bigint>([[100, 3n], [101, 5n], [102, 7n], [103, 9n]]);
  const sim = Object.assign(
    async (q: StartupNodeInvocation) => {
      const m = multByBlock.get(q.source.number) ?? 3n;
      let amt = q.amount;
      const receipts = [{ hop: -1, amountIn: amt, amountSpent: amt, amountOut: amt }];
      q.legs.forEach((_leg, hop) => {
        const out = amt * m;
        receipts.push({ hop, amountIn: amt, amountSpent: amt, amountOut: out });
        amt = out;
      });
      return {
        kind: "success" as const,
        receipts,
        returnData: "0x",
        gasUsed: 21_000n,
        targetBlock: q.source.number + 1,
        scriptHash: b32(0x777),
        inputFundingMode: "native-prefix" as const,
        simulationMs: 0,
        nodeQueueMs: 0,
      };
    },
    { stats: () => ({ requests: 0, retries: 0, simulations: 0, headers: 1, maxCuIn1000Ms: 1 }) },
  ) as StartupNodeSimulation;

  const pre = createBlockScanStartupExecutionPreflight({
    executor: addr(0x1),
    transactionOrigin: addr(0x2),
    simRejects: new BlockScanSimRejectCache(),
    concurrency: 64,
    simulateStandalone: sim,
  });
  const sessionFor = () =>
    ({
      executionVariantIds: (e: TokenEdge) => [`v:${e.canonicalEdgeId}`],
      confirmExecutionVariant() {},
      buildRuntimeAmountLeg: ({ edge }: { edge: TokenEdge }) => ({
        program: "0x" + Buffer.from(String(edge.canonicalEdgeId)).toString("hex").padEnd(8, "0").slice(0, 16),
      }),
    }) as unknown as StrictProductionRuntimeSession;

  const planOwner = Object.freeze({ fixture: "sql-root" });
  const runPass = (
    blockNum: number,
    gen: number,
    hashSeed: number,
    previous?: EffectiveMidSnapshot,
    dirtyIds?: ReadonlySet<string>,
    signal?: AbortSignal,
    reorgAncestor?: number,
  ) => {
    const pricing: EffectivePricingInput = {
      sourceBlock: blockNum,
      sourceBlockHash: b32(hashSeed),
      generation: gen,
      graph: { edges: frozenEdges },
      mids: new Map(),
      coverage: { resolvedEdgeKeys: [] },
      pricingStateKeyByEdgeKey: stateKeyMap,
    };
    return buildEffectiveMids({
      pricing,
      previous,
      ...(previous
        ? {
            touchedStateKeys: dirtyIds ?? new Set(),
            poolPriceRefreshPlan: {
              planOwner,
              shouldRefresh: e => dirtyIds?.has(String(e.canonicalEdgeId)) === true,
              candidateRefreshEdgeIds: () => dirtyIds ?? new Set(),
            },
          }
        : {}),
      ...(reorgAncestor === undefined ? {} : { reorgCommonAncestorNumber: reorgAncestor }),
      weth: WETH,
      fixedWethInput: 1_000n,
      maxInputPathHops: 4,
      gasCostWei: null,
      enumerationSpreadBps: 0,
      concurrency: 64,
      control: signal ? { signal } : {},
      quote: async req => {
        if (req.edge.leavesStandingPosition) {
          const m = multByBlock.get(req.source.number) ?? 3n;
          return {
            source: req.source,
            amountIn: req.amountIn,
            amountSpent: req.amountIn,
            amountOut: req.amountIn * m,
            pricingMethod: "exact" as const,
          };
        }
        const r = await pre.quoteEffective({
          ...req,
          control: req.control ?? {},
          edges: frozenEdges,
          prepareQuote: async () => {},
          sessionFor,
        });
        assert(r);
        return r;
      },
    });
  };

  // Cold bootstrap at block 100
  const snap100 = await runPass(100, 1, 100);
  assert.equal(snap100.complete, true);
  const rank100 = effectiveHistoricalRankingById(snap100, frozenEdges)!;
  assert.equal(rank100.size, 0, "freshly quoted rows live in current rows, not rankOnly");

  // Steady block 101 with 3 dirty swap edges -> fastPoolCarryIndices must fire!
  const dirty101 = new Set(["swap-edge-0", "swap-edge-1", "swap-edge-2", "credit-edge-0"]);
  const snap101 = await runPass(101, 2, 101, snap100, dirty101);
  assert.equal(snap101.complete, true);
  const rank101 = effectiveHistoricalRankingById(snap101, frozenEdges)!;
  assert.equal(rank101.size, edgeCount - 3);

  // Snapshot snap101 state before abort & compaction tests to prove zero mutation
  const snap101RowSample = snap101.rows.get("swap-edge-0");
  const snap101RankSample = rank101.get("swap-edge-10")?.hint;

  // Steady block 102 with 2 dirty edges -> deltaIds must be compact (not undefined!)
  const dirty102 = new Set(["swap-edge-10", "swap-edge-11"]);
  const snap102 = await runPass(102, 3, 102, snap101, dirty102);
  const rank102 = effectiveHistoricalRankingById(snap102, frozenEdges)!;
  const delta101To102 = effectiveHistoricalRankingDeltaSince(snap102, frozenEdges, rank101);
  assert(delta101To102 !== undefined, "fastPoolCarryIndices must preserve O(dirty) ranking deltaIds");
  assert(delta101To102.length < 50, `expected compact deltaIds, got ${delta101To102.length}`);

  // Aborted pass from snap101 must NOT mutate snap101 or its overlays
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  const aborted = await runPass(103, 4, 103, snap101, new Set(["swap-edge-0", "swap-edge-10"]), abortCtrl.signal);
  assert.equal(aborted.complete, false);
  assert.equal(snap101.rows.get("swap-edge-0"), snap101RowSample);
  assert.equal(rank101.get("swap-edge-10")?.hint, snap101RankSample);

  // Exercise >4096 overlay compaction threshold by refreshing 4,150 edges in block 103 from snap102
  const bigDirty = new Set<string>();
  for (let i = 0; i < 4_150; i++) bigDirty.add(`swap-edge-${i}`);
  const snap103Compacted = await runPass(103, 5, 103, snap102, bigDirty);
  assert.equal(snap103Compacted.complete, true);
  const rank103 = effectiveHistoricalRankingById(snap103Compacted, frozenEdges)!;
  assert.equal(rank103.size, edgeCount - 4_150);

  // Reorg from snap102 (102@102) back to ancestor 100 -> new tip 103@903 touching only swap-edge-0..2
  const snap103Reorg = await runPass(
    103,
    6,
    903,
    snap102,
    new Set(["swap-edge-0", "swap-edge-1", "swap-edge-2", "swap-edge-10", "swap-edge-11"]),
    undefined,
    100,
  );
  assert.equal(snap103Reorg.complete, true);
  assert.equal(snap103Reorg.rows.get("swap-edge-0")?.amountOut, 9_000n);
  // Untouched swap-edge-500 retains its block-100 ranking hint without orphaned block-102 data
  assert.equal(effectiveHistoricalRankingHint(snap103Reorg, frozenEdges[500]!)?.quotedAt.number, 100);
});

test("buildEffectiveMids merges independent wave[0] quotes into preparatory wave[-1] with identical results", async () => {
  const entryToken = DAI;
  const ePrep = Object.freeze({
    canonicalEdgeId: "prep-weth-dai" as TokenEdge["canonicalEdgeId"],
    instanceKey: "prep-weth-dai",
    tokenIn: WETH,
    tokenOut: entryToken,
    target: addr(0x601),
    adapterId: "fixture",
    slotKind: "swap" as const,
    edgeKind: "swap" as const,
    leavesStandingPosition: false,
    executionVerification: "startup-simulation" as const,
  });
  const eDaiUsdc = Object.freeze({
    canonicalEdgeId: "entry-dai-usdc" as TokenEdge["canonicalEdgeId"],
    instanceKey: "entry-dai-usdc",
    tokenIn: entryToken,
    tokenOut: USDC,
    target: addr(0x602),
    adapterId: "fixture",
    slotKind: "swap" as const,
    edgeKind: "swap" as const,
    leavesStandingPosition: false,
    executionVerification: "startup-simulation" as const,
  });
  const eWethLink = Object.freeze({
    canonicalEdgeId: "clean-weth-link" as TokenEdge["canonicalEdgeId"],
    instanceKey: "clean-weth-link",
    tokenIn: WETH,
    tokenOut: LINK,
    target: addr(0x603),
    adapterId: "fixture",
    slotKind: "swap" as const,
    edgeKind: "swap" as const,
    leavesStandingPosition: false,
    executionVerification: "startup-simulation" as const,
  });
  const eLinkWbtc = Object.freeze({
    canonicalEdgeId: "dirty-link-wbtc" as TokenEdge["canonicalEdgeId"],
    instanceKey: "dirty-link-wbtc",
    tokenIn: LINK,
    tokenOut: WBTC,
    target: addr(0x604),
    adapterId: "fixture",
    slotKind: "swap" as const,
    edgeKind: "swap" as const,
    leavesStandingPosition: false,
    executionVerification: "startup-simulation" as const,
  });
  const edges = Object.freeze([ePrep, eDaiUsdc, eWethLink, eLinkWbtc]);
  const stateKeys = Object.freeze(new Map(edges.map(e => [blockScanEdgeKey(e), String(e.canonicalEdgeId)])));

  const sim = Object.assign(
    async (q: StartupNodeInvocation) => {
      let amt = q.amount;
      const receipts = [{ hop: -1, amountIn: amt, amountSpent: amt, amountOut: amt }];
      q.legs.forEach((_l, hop) => {
        const out = amt * 2n;
        receipts.push({ hop, amountIn: amt, amountSpent: amt, amountOut: out });
        amt = out;
      });
      return {
        kind: "success" as const,
        receipts,
        returnData: "0x",
        gasUsed: 1n,
        targetBlock: q.source.number + 1,
        scriptHash: b32(0x888),
        inputFundingMode: "native-prefix" as const,
        simulationMs: 0,
        nodeQueueMs: 0,
      };
    },
    { stats: () => ({ requests: 0, retries: 0, simulations: 0, headers: 1, maxCuIn1000Ms: 1 }) },
  ) as StartupNodeSimulation;
  const pre = createBlockScanStartupExecutionPreflight({
    executor: addr(0x1),
    transactionOrigin: addr(0x2),
    simRejects: new BlockScanSimRejectCache(),
    concurrency: 8,
    simulateStandalone: sim,
  });
  const sessionFor = () =>
    ({
      executionVariantIds: (e: TokenEdge) => [`v:${e.canonicalEdgeId}`],
      confirmExecutionVariant() {},
      buildRuntimeAmountLeg: ({ edge }: { edge: TokenEdge }) => ({
        program: "0x" + Buffer.from(String(edge.canonicalEdgeId)).toString("hex").slice(0, 16),
      }),
    }) as unknown as StrictProductionRuntimeSession;

  const base = await buildEffectiveMids({
    pricing: {
      sourceBlock: 50,
      sourceBlockHash: b32(50),
      generation: 1,
      graph: { edges },
      mids: new Map(),
      coverage: { resolvedEdgeKeys: [] },
      pricingStateKeyByEdgeKey: stateKeys,
    },
    entryTokens: new Set([entryToken]),
    weth: WETH,
    fixedWethInput: 100n,
    maxInputPathHops: 4,
    gasCostWei: null,
    enumerationSpreadBps: 0,
    concurrency: 8,
    control: {},
    quote: async req => {
      const r = await pre.quoteEffective({
        ...req,
        control: req.control ?? {},
        edges,
        prepareQuote: async () => {},
        sessionFor,
      });
      assert(r);
      return r;
    },
  });

  // Block 51: dirty prep-weth-dai AND dirty-link-wbtc (which depends ONLY on clean-weth-link, NOT DAI!)
  // Both must dispatch concurrently in wave[-1] without a second serial wave!
  let maxConcurrent = 0;
  let inFlight = 0;
  const dirty = new Set(["prep-weth-dai", "dirty-link-wbtc"]);
  const next = await buildEffectiveMids({
    pricing: {
      sourceBlock: 51,
      sourceBlockHash: b32(51),
      generation: 2,
      graph: { edges },
      mids: new Map(),
      coverage: { resolvedEdgeKeys: [] },
      pricingStateKeyByEdgeKey: stateKeys,
    },
    previous: base,
    touchedStateKeys: dirty,
    poolPriceRefreshPlan: { shouldRefresh: e => dirty.has(String(e.canonicalEdgeId)) },
    entryTokens: new Set([entryToken]),
    weth: WETH,
    fixedWethInput: 100n,
    maxInputPathHops: 4,
    gasCostWei: null,
    enumerationSpreadBps: 0,
    concurrency: 8,
    control: {},
    quote: async req => {
      inFlight++;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight--;
      const r = await pre.quoteEffective({
        ...req,
        control: req.control ?? {},
        edges,
        prepareQuote: async () => {},
        sessionFor,
      });
      assert(r);
      return r;
    },
  });

  assert.equal(maxConcurrent, 2, "independent wave[0] edge must merge into wave[-1] concurrently");
  assert.equal(next.rows.get("prep-weth-dai")?.amountOut, 200n);
  assert.equal(next.rows.get("dirty-link-wbtc")?.amountOut, 400n);
  assert.equal(effectiveAmountReferences(next)?.get(WBTC)?.amountIn, 400n);
});

test("StrictCurrentRuntimeCoordinator multi-chunk coverage hashes, CoverageOverlayMap, and incremental scanner match cold full scan bit-for-bit", async () => {
  // Build 620 edges (> 2 * 256 chunks) forming valid WETH <-> token cycles so scanner enumerates real candidates
  const pairCount = 310;
  const sqlRows: SqlPriceEdge[] = [];
  const positionManager = "0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e";
  const stateView = "0x7ffe42c4a5deea5b0fec41c94c136cf115597227";
  const v4Manager = "0x000000000004444c5dc75cb358380d2e3de08a90";
  const v4Abi = new Interface([
    "function poolKeys(bytes25) view returns(address,address,uint24,int24,address)",
    "function getSlot0(bytes32) view returns(uint160,int24,uint24,uint24)",
  ]);
  const tupleByPrefix = new Map<string, readonly [string, string, number, number, string]>();

  for (let i = 0; i < pairCount; i++) {
    const tok = addr(0x30_000 + (i % 155)); // 2 distinct pools per token so WETH->tok->WETH cycles exist!
    const fee = i < 155 ? 500 : 3000;
    const [t0, t1] = WETH < tok ? [WETH, tok] : [tok, WETH];
    const tuple = [t0, t1, fee, fee === 500 ? 10 : 60, ZeroAddress] as const;
    const poolId = keccak256(ABI.encode(["address", "address", "uint24", "int24", "address"], tuple));
    tupleByPrefix.set(poolId.slice(0, 52).toLowerCase(), tuple);
    sqlRows.push(makeSqlRow("0x48c89491", v4Manager, WETH, tok, poolId));
    sqlRows.push(makeSqlRow("0x48c89491", v4Manager, tok, WETH, poolId));
  }

  const src10 = { number: 10, hash: b32(10), generation: 1 };
  const ready = await prepareSqlSourceStartupInputs({
    edges: sqlRows,
    source: src10,
    executor: addr(0x8001),
    transactionOrigin: addr(0x8002),
    concurrency: 32,
    readCode: async () => "0x6000",
    read: async (to, data) => {
      const parsed = v4Abi.parseTransaction({ data })!;
      if (to.toLowerCase() === positionManager && parsed.name === "poolKeys") {
        return v4Abi.encodeFunctionResult(parsed.fragment, [...tupleByPrefix.get(String(parsed.args[0]).toLowerCase())!]);
      }
      if (to.toLowerCase() === stateView && parsed.name === "getSlot0") {
        return v4Abi.encodeFunctionResult(parsed.fragment, [1n << 96n, 0, 0, 3000]);
      }
      throw new Error(`unexpected read ${to}`);
    },
  });
  assert.equal(ready.materialized.length, sqlRows.length);

  const fundManifest = catalog.listAll().find(f => f.plugin.manifest.domain === "funding")!.plugin.manifest;
  const { runtimeRoot: root, graph: rawEdges, graphViewCoordinator, topologyKey } = buildSqlEdgeLiveProducer({
    edges: sqlRows,
    source: src10,
    currentHead: 10,
    swapTableSha256: "a".repeat(64),
    fundingTableSha256: "b".repeat(64),
    fundingAssets: [
      {
        familyId: fundManifest.familyId,
        asset: WETH,
        binding: { chainId: 1, provider: addr(0x5001), asset: WETH, selector: "0x12345678", signature: "offline()" },
      },
    ],
    materialized: ready.materialized,
    unavailable: [],
  });

  const graphAt = (s: { number: number; hash: string; generation: number }) =>
    graphViewCoordinator.build({
      id: `coord-opt-${s.number}-${s.generation}`,
      edges: rawEdges,
      topologyKey,
      sourceBlock: s.number,
      sourceBlockHash: s.hash,
      generation: s.generation,
    });

  // Dynamic rate overrides to exercise profitable cycle creation, dust flips, and revert failures
  const customRate = new Map<string, bigint>();
  const revertSet = new Set<string>();
  const sim = Object.assign(
    async (q: StartupNodeInvocation) => {
      let amt = q.amount;
      const receipts = [{ hop: -1, amountIn: amt, amountSpent: amt, amountOut: amt }];
      for (let hop = 0; hop < q.legs.length; hop++) {
        const legId = q.legs[hop]!.program;
        if (revertSet.has(legId)) {
          return {
            kind: "revert" as const,
            failure: { hop, reason: "0xdead" },
            receipts: [],
            returnData: "0xdead",
            gasUsed: 21_000n,
            targetBlock: q.source.number + 1,
            scriptHash: b32(0x999),
            inputFundingMode: "native-prefix" as const,
            simulationMs: 0,
            nodeQueueMs: 0,
          };
        }
        const rateBps = customRate.get(legId) ?? 10_000n;
        const out = (amt * rateBps) / 10_000n;
        receipts.push({ hop, amountIn: amt, amountSpent: amt, amountOut: out });
        amt = out;
      }
      return {
        kind: "success" as const,
        receipts,
        returnData: "0x",
        gasUsed: 21_000n,
        targetBlock: q.source.number + 1,
        scriptHash: b32(0x999),
        inputFundingMode: "native-prefix" as const,
        simulationMs: 0,
        nodeQueueMs: 0,
      };
    },
    { stats: () => ({ requests: 0, retries: 0, simulations: 0, headers: 1, maxCuIn1000Ms: 1 }) },
  ) as StartupNodeSimulation;

  const pre = createBlockScanStartupExecutionPreflight({
    executor: addr(0x8001),
    transactionOrigin: addr(0x8002),
    simRejects: new BlockScanSimRejectCache(),
    concurrency: 64,
    simulateStandalone: sim,
  });

  const progKeyFor = (id: string) => "0x" + Buffer.from(id).toString("hex").slice(0, 40);
  const mockSessionFor = (e: TokenEdge) => progKeyFor(String(e.canonicalEdgeId));
  const strictQuoteShim = () =>
    ({
      executionVariantIds: (e: TokenEdge) => [...ready.markets.get(e.canonicalEdgeId!)!.variants.keys()],
      confirmExecutionVariant() {},
      buildRuntimeAmountLeg: ({ edge }: { edge: TokenEdge }) => ({ program: mockSessionFor(edge) }),
    }) as unknown as StrictProductionRuntimeSession;

  let sessionCreations = 0;
  const coordinator = new StrictCurrentRuntimeCoordinator(
    async req => {
      sessionCreations++;
      return root.createSession({
        source: req.source,
        kind: "exact",
        fundingAssets: [...req.fundingAssets],
        requiredEdgeIds: new Set(),
        runtime: {
          executor: addr(0x8001),
          transactionOrigin: addr(0x8002),
          generationFence: { assertCurrent() {} },
          provider: {
            getCode: async () => "0x6000",
            getStorage: async () => b32(0),
            call: async () => "0x",
          },
        } as any,
      });
    },
    () => {},
    undefined,
    async (snapshot, control, _backend, reuse) => {
      const targetGraph = reuse?.quoteGraph ?? snapshot.graph;
      const plan =
        reuse?.previous && reuse.actualTouchedBeforeForcedRefresh
          ? root.sqlPoolPriceRefreshPlan(
              reuse.actualTouchedBeforeForcedRefresh,
              reuse.previous.source,
              { number: targetGraph.sourceBlock, hash: targetGraph.sourceBlockHash },
            )
          : undefined;
      return buildEffectiveMids({
        pricing: snapshot,
        quoteGraph: targetGraph,
        previous: reuse?.previous,
        touchedStateKeys: reuse?.touchedStateKeys,
        poolPriceRefreshPlan: plan,
        disabledEdgeIds: reuse?.disabledEdgeIds,
        weth: WETH,
        fixedWethInput: 1_000_000_000_000_000_000n,
        maxInputPathHops: 4,
        gasCostWei: null,
        enumerationSpreadBps: 0,
        concurrency: 64,
        control,
        quote: async q => {
          const r = await pre.quoteEffective({
            ...q,
            control: q.control ?? {},
            edges: targetGraph.edges,
            prepareQuote: async () => {},
            sessionFor: strictQuoteShim,
          });
          assert(r);
          return r;
        },
      });
    },
    undefined,
    s => organizeEffectivePricing(s, 5, true),
  );

  const pricedTokens = new Map<string, { maxBorrow: bigint }>([[WETH, { maxBorrow: 10n ** 21n }]]);
  for (const e of rawEdges) {
    pricedTokens.set(e.tokenIn.toLowerCase(), { maxBorrow: 10n ** 21n });
    pricedTokens.set(e.tokenOut.toLowerCase(), { maxBorrow: 10n ** 21n });
  }
  const scanCfg = {
    weth: WETH,
    pricedTokens,
    minSpreadBps: 5,
    maxHops: 3,
    maxCandidates: 30,
    budgetMs: 5_000,
    ethSignalPairsPerToken: 5,
    allowRepeatedPools: false,
  };

  // Block 10: Bootstrap publication
  customRate.set(progKeyFor(sqlRows[0]!.candidateInstanceKey), 10_500n); // 5% spread on pair 0 -> pair 155
  const g10 = graphAt(src10);
  const deadline10 = Date.now() + 30_000;
  const prep10 = coordinator.startFundingPreparation({
    graph: g10,
    fundingTokens: [],
    deadlineAtMs: deadline10,
  });
  const pub10 = await coordinator.prepare({
    graph: g10,
    fundingTokens: [],
    fundingPreparation: prep10,
    deadlineAtMs: deadline10,
  });
  assert.equal(pub10.status, "complete");
  assert(pub10.snapshot);
  assert.equal(isTrustedPublishedAtomicRuntimeSnapshot(pub10.snapshot), true);
  assert.equal(isTrustedPublishedAtomicRuntimeSnapshot({ ...pub10.snapshot }), false);
  assert.doesNotThrow(() => assertAtomicBlockScanRuntime(pub10.snapshot!));

  let timing10: any;
  const out10 = detectProductionBlockScanOpportunities({
    runtime: pub10.snapshot,
    swapTouched: null,
    cfg: scanCfg,
    allowHistoricalRankingHints: true,
    excludeDepletedDustQuotes: true,
    onTiming: t => {
      timing10 = t;
    },
  });
  assert.equal(timing10.pricingValidation.total, 0, "trusted published snapshot uses O(1) header validation");
  assert(out10.opportunities.length >= 1, "expected profitable cycle at block 10");

  // Helper to build a touched set for specific SQL rows via real log resolution
  const swapEvent = new Interface([
    "event Swap(bytes32 indexed id,address indexed sender,int128 amount0,int128 amount1,uint160 sqrtPriceX96,uint128 liquidity,int24 tick,uint24 fee)",
  ]);
  const touchedForPools = async (
    prevSrc: { number: number; hash: string; generation: number },
    nextNum: number,
    poolIds: readonly string[],
  ) => {
    const hPrev = { hash: prevSrc.hash, parentHash: b32(prevSrc.number - 1), transactionHashes: [], passiveTouchedAddresses: [] as string[] };
    const hNext = { hash: b32(nextNum), parentHash: prevSrc.hash, transactionHashes: [], passiveTouchedAddresses: [] as string[] };
    const logs = poolIds.map(pid => ({
      address: v4Manager,
      ...swapEvent.encodeEventLog("Swap", [pid, addr(0x9), -10, 10, 1n << 96n, 1000, 0, 500]),
      blockHash: hNext.hash,
    }));
    return readBlockTouchedStateKeys(
      {
        async getLogs() {
          return logs;
        },
        async send() {
          throw new Error("no send");
        },
      } as any,
      nextNum,
      v4Manager,
      hNext,
      { previousSource: prevSrc, readHeader: async n => (n === prevSrc.number ? hPrev : hNext) },
      root.resolveBlockTouchedStateKeys,
      { mode: "logs" },
    );
  };

  // Block 11: Steady delta across 3 chunks — turn row[2] into dust (1 bps output), make row[400] revert, boost row[320]
  customRate.set(progKeyFor(sqlRows[2]!.candidateInstanceKey), 1n); // < 0.1% of WETH -> dust!
  customRate.set(progKeyFor(sqlRows[320]!.candidateInstanceKey), 10_800n); // +8% spread!
  revertSet.add(progKeyFor(sqlRows[400]!.candidateInstanceKey));

  const src11 = { number: 11, hash: b32(11), generation: 2 };
  const touched11 = await touchedForPools(src10, 11, [
    sqlRows[2]!.poolId!,
    sqlRows[320]!.poolId!,
    sqlRows[400]!.poolId!,
  ]);
  sessionCreations = 0;
  const g11 = graphAt(src11);
  const deadline11 = Date.now() + 30_000;
  const prep11 = coordinator.startFundingPreparation({
    graph: g11,
    fundingTokens: [],
    deadlineAtMs: deadline11,
  });
  const pub11 = await coordinator.prepare({
    graph: g11,
    fundingTokens: [],
    touchedPools: touched11,
    canonicalActivity: {
      source: src11,
      previousSource: { number: src10.number, hash: src10.hash },
      touchedStateKeys: touched11,
      complete: true,
    },
    fundingPreparation: prep11,
    deadlineAtMs: deadline11,
  });
  assert(pub11.snapshot);
  const snap11 = pub11.snapshot;

  // Session reuse optimization: startFundingPreparation + prepare reuses the single session!
  assert.equal(sessionCreations, 1, "steady prepare must reuse prefunding session without creating duplicate session");

  // Multi-chunk SHA-256 coverage hashes must match exactSetHash bit-for-bit!
  const cov11 = snap11.pricing.coverage;
  assert.equal(cov11.expectedEdgeKeyHash, exactSetHash(cov11.expectedEdgeKeys));
  assert.equal(cov11.resolvedEdgeKeyHash, exactSetHash(cov11.resolvedEdgeKeys));
  assert.equal(cov11.carriedEdgeKeyHash, exactSetHash(cov11.carriedEdgeKeys ?? []));
  assert.equal(cov11.refreshedEdgeKeyHash, exactSetHash(cov11.refreshedEdgeKeys ?? []));
  assert.equal(cov11.unresolvedEdgeKeyHash, exactSetHash(cov11.unresolvedEdgeKeys));
  assert.equal(cov11.unavailableEdgeKeyHash, exactSetHash(cov11.unavailableEdgeKeys));
  assert.doesNotThrow(() => assertAtomicBlockScanRuntime(snap11));

  // O(dirty) effectiveMidStatusCounts matches full effectiveMidPairStatistics counts!
  const fastCounts10 = effectiveMidStatusCounts(pub10.snapshot!.pricing.effectiveMids!);
  const fullCounts10 = effectiveMidPairStatistics(pub10.snapshot!.pricing.effectiveMids!);
  assert.equal(fastCounts10.directions, fullCounts10.directions);
  assert.equal(fastCounts10.quoted, fullCounts10.quoted);
  assert.deepEqual(fastCounts10.byStatus, fullCounts10.byStatus);
  const fastCounts11 = effectiveMidStatusCounts(snap11.pricing.effectiveMids!);
  const fullCounts11 = effectiveMidPairStatistics(snap11.pricing.effectiveMids!);
  assert.equal(fastCounts11.directions, fullCounts11.directions);
  assert.equal(fastCounts11.quoted, fullCounts11.quoted);
  assert.deepEqual(fastCounts11.byStatus, fullCounts11.byStatus);

  // Incremental scanner run at block 11
  const inc11 = detectProductionBlockScanOpportunities({
    runtime: snap11,
    swapTouched: null,
    cfg: scanCfg,
    allowHistoricalRankingHints: true,
    excludeDepletedDustQuotes: true,
  });

  // Pass un-frozen edges slice so scanner takes 100% cold createBlockScanHistoricalScreen + full selection + full untrusted validation!
  const uncachedEdges = snap11.graph.edges.slice();
  const fullColdRuntime11 = {
    ...snap11,
    graph: { ...snap11.graph, edges: uncachedEdges },
    pricing: {
      ...snap11.pricing,
      graph: { ...snap11.pricing.graph, edges: uncachedEdges },
    },
  };
  const cold11 = detectProductionBlockScanOpportunities({
    runtime: fullColdRuntime11,
    swapTouched: null,
    cfg: scanCfg,
    allowHistoricalRankingHints: true,
    excludeDepletedDustQuotes: true,
  });

  assert.deepEqual(
    inc11.opportunities,
    cold11.opportunities,
    "incremental scanner opportunities must match cold full scan bit-for-bit",
  );
  assert.deepEqual(inc11.selection, cold11.selection);
  assert.deepEqual(inc11.historicalRankingEdgeIds, cold11.historicalRankingEdgeIds);
  assert.deepEqual(inc11.historicalStartTrialAmounts, cold11.historicalStartTrialAmounts);
  assert.equal(
    effectiveEnumerationMids(snap11.pricing).size,
    cov11.resolvedEdgeKeys.length,
  );
});

test("Round-2: DirectedRateReferenceIndex avoids hub shadow-edge removal contagion and BlockScanSimRejectCache tracks poolVersion", () => {
  const weth = ADDR.WETH.toLowerCase();
  const usdt = addr(0xdac17f);
  const edges: TokenEdge[] = [];
  const mkEdge = (from: string, to: string, idx: number): TokenEdge =>
    Object.freeze({
      tokenIn: from,
      tokenOut: to,
      adapterId: `test-adapter-${idx}`,
      target: addr(0x5000 + idx),
      instanceKey: `inst-${idx}`,
      executionVariantKey: `var-${idx}`,
      canonicalEdgeId: `edge-${idx}`,
      slotKind: "swap",
      edgeKind: "swap",
      capitalMechanism: "none",
      leavesStandingPosition: false,
      requiresRuntimeEvidence: false,
    });

  // Best pool on USDT -> WETH (rate 3/1000) and inferior shadow pool (rate 2/1000)
  const bestHubEdge = mkEdge(usdt, weth, 1);
  const inferiorHubEdge = mkEdge(usdt, weth, 2);
  edges.push(bestHubEdge, inferiorHubEdge);

  // 400 upstream tokens feeding into USDT and 2-hop upstream into those
  for (let i = 0; i < 200; i++) {
    const t1 = addr(0x10000 + i);
    const t2 = addr(0x20000 + i);
    edges.push(mkEdge(t1, usdt, 100 + i * 2));
    edges.push(mkEdge(t2, t1, 101 + i * 2));
  }

  const rates = new Map<string, RawTokenRate>();
  for (const e of edges) rates.set(blockScanEdgeKey(e), { num: 1n, den: 1n });
  rates.set(blockScanEdgeKey(bestHubEdge), { num: 3n, den: 1000n });
  rates.set(blockScanEdgeKey(inferiorHubEdge), { num: 2n, den: 1000n });

  const index = new DirectedRateReferenceIndex(edges, (k) => rates.get(k), weth);
  assert.deepEqual(
    [...index.marks].sort(),
    [...tokenToWethReferencesFromRates(edges, (k) => rates.get(k), weth)].sort(),
  );

  // Inferior pool on USDT -> WETH fails/reverts: USDT -> WETH winning rate & order DO NOT change!
  rates.delete(blockScanEdgeKey(inferiorHubEdge));
  const shadowRemoval = index.update(new Map([[blockScanEdgeKey(inferiorHubEdge), undefined]]), "dependencies");
  assert.equal(shadowRemoval.recomputedTokens, 0, "inferior shadow edge removal on hub pair must recompute 0 tokens");
  assert.deepEqual(
    [...index.marks].sort(),
    [...tokenToWethReferencesFromRates(edges, (k) => rates.get(k), weth)].sort(),
  );

  // Winning pool on USDT -> WETH fails/reverts: falls back to 0 (or new rate) and propagates accurately!
  rates.set(blockScanEdgeKey(inferiorHubEdge), { num: 2n, den: 1000n });
  index.update(new Map([[blockScanEdgeKey(inferiorHubEdge), { num: 2n, den: 1000n }]]), "dependencies");
  rates.delete(blockScanEdgeKey(bestHubEdge));
  const winnerRemoval = index.update(new Map([[blockScanEdgeKey(bestHubEdge), undefined]]), "dependencies");
  assert(winnerRemoval.changedTokens.size > 0);
  assert.deepEqual(
    [...index.marks].sort(),
    [...tokenToWethReferencesFromRates(edges, (k) => rates.get(k), weth)].sort(),
  );

  // BlockScanSimRejectCache poolVersion tracking
  const cache = new BlockScanSimRejectCache();
  assert.equal(cache.poolVersion, 0);
  const revertSim: any = {
    success: false,
    failure: { kind: "revert", code: "TRANSACTION_REVERTED" },
  };
  assert.equal(cache.record("route-1", revertSim, { amount: 10n, p: 10n }), true);
  assert.equal(cache.poolVersion, 0, "route-only rejection must not bump poolVersion");
  assert.equal(cache.recordPool(bestHubEdge, revertSim, { amount: 10n, p: 10n }), true);
  assert.equal(cache.poolVersion, 1);
  assert.equal(cache.recordPool(bestHubEdge, revertSim, { amount: 10n, p: 10n }), true);
  assert.equal(cache.poolVersion, 1, "idempotent pool rejection must not bump poolVersion");
  assert.equal(cache.reopenPools([bestHubEdge]), 1);
  assert.equal(cache.poolVersion, 2);
});

test("Iteration-2: prepareSqlSourceStartupInputs caches trials.atSource across blocks and invalidates on program binding", async () => {
  const multiModule = [...sqlSelectorModules.values()].find(
    (m) => m.definition.domain !== "credit" && m.definition.directState && selectExecutionPrograms(m.definition).length > 1,
  );
  // Also test a standard V2 0x022c0d9f direct-source edge
  const v2Edge = {
    candidateInstanceKey: "candidate-edge:v1:000000000000000000000000000000000000000000000000000000000000a001",
    chainId: 1,
    selector: "0x022c0d9f",
    poolAddress: "0x0d4a11d5eeaac28ec3f61d100daf4d40471f1852",
    poolId: null,
    poolNamespace: null,
    tokenIn: ADDR.WETH.toLowerCase(),
    tokenOut: "0xdac17f958d2ee523a2206206994597c13d831ec7",
    tokenInId: null,
    tokenOutId: null,
  };
  const srcA = { number: 26551000, hash: toBeHex(0xa001, 32), generation: 1 };
  const srcB = { number: 26551001, hash: toBeHex(0xa002, 32), generation: 2 };
  const edgesToTest = [v2Edge as any];
  let multiEdgeId: string | undefined;
  let multiWinnerKey: string | undefined;
  let multiSelector: string | undefined;
  if (multiModule && multiModule.definition.domain !== "credit") {
    const programs = selectExecutionPrograms(multiModule.definition);
    const hasNoTopo = programs.every((p) => (p.program.immutableTopologyCalls?.length ?? 0) === 0);
    const usesPoolId = programs.some((p) => Boolean((p.program.projection ?? p.program.binding)?.stateBinding?.poolNamespace));
    if (hasNoTopo && !usesPoolId) {
      multiEdgeId = "candidate-edge:v1:000000000000000000000000000000000000000000000000000000000000a002";
      multiWinnerKey = programs[0]!.programKey;
      multiSelector = multiModule.definition.selector;
      edgesToTest.push({
        candidateInstanceKey: multiEdgeId,
        chainId: 1,
        selector: multiSelector,
        poolAddress: "0x1111111111111111111111111111111111111111",
        poolId: null,
        poolNamespace: null,
        tokenIn: ADDR.WETH.toLowerCase(),
        tokenOut: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
        tokenInId: null,
        tokenOutId: null,
      });
    }
  }
  const prep = await prepareSqlSourceStartupInputs({
    edges: edgesToTest,
    source: srcA,
    executor: addr(0xbeef),
    transactionOrigin: addr(0xcafe),
    concurrency: 4,
    admitCandidateSelectors: true,
  });
  prep.trials.prepareQuote?.(edgesToTest.map((e) => e.candidateInstanceKey), srcA);
  assert(prep.trials.ids.has(v2Edge.candidateInstanceKey));
  const outA = prep.trials.atSource(v2Edge.candidateInstanceKey, srcA);
  const outB = prep.trials.atSource(v2Edge.candidateInstanceKey, srcB);
  assert.equal(outA, outB, "atSource must reuse cached compiled trial template across blocks when binding is unchanged");
  assert.equal(outB.complete, true);
  if (multiEdgeId && multiWinnerKey && multiSelector && prep.trials.ids.has(multiEdgeId)) {
    const beforeBind = prep.trials.atSource(multiEdgeId, srcA);
    assert(beforeBind.programs.size >= 2);
    const { defaultProgramBindingStore } = await import("../venues/selector-program-bindings.js");
    defaultProgramBindingStore.withDeferredFlush(() => {
      defaultProgramBindingStore.bind(multiEdgeId!, multiWinnerKey!, undefined, multiSelector);
    });
    const afterBind = prep.trials.atSource(multiEdgeId, srcB);
    assert.notEqual(afterBind, beforeBind, "binding change must invalidate cached trial template");
    assert.equal(afterBind.programs.size, 1, "recompiled template after binding must narrow to winning program");
  }
});

test("Iteration-4: untouched standing credit edges carry across swap-prefix touches and poolClean blocks, and dirty credit edges dispatch in wave[0]", async () => {
  const WETH = ADDR.WETH.toLowerCase();
  const USDC = addr(0x701);
  const WBTC = addr(0x702);
  const b32 = (n: number) => toBeHex(n, 32).toLowerCase();

  const swapWethUsdc = Object.freeze({
    canonicalEdgeId: "swap-weth-usdc" as TokenEdge["canonicalEdgeId"],
    instanceKey: "swap-weth-usdc",
    tokenIn: WETH,
    tokenOut: USDC,
    target: addr(0x710),
    adapterId: "fixture",
    slotKind: "swap" as const,
    edgeKind: "swap" as const,
    leavesStandingPosition: false,
    executionVerification: "startup-simulation" as const,
  });
  const creditUsdcWbtc = Object.freeze({
    canonicalEdgeId: "credit-usdc-wbtc" as TokenEdge["canonicalEdgeId"],
    instanceKey: "credit-usdc-wbtc",
    tokenIn: USDC,
    tokenOut: WBTC,
    target: addr(0x711),
    adapterId: "fixture-credit",
    slotKind: "lend" as const,
    edgeKind: "credit" as const,
    leavesStandingPosition: true,
    executionVerification: undefined,
  });
  const edges = Object.freeze([swapWethUsdc, creditUsdcWbtc]);
  const stateKeys = Object.freeze(new Map(edges.map((e) => [blockScanEdgeKey(e), String(e.canonicalEdgeId)])));

  const sim = Object.assign(
    async (q: StartupNodeInvocation) => {
      let amt = q.amount;
      const receipts = [{ hop: -1, amountIn: amt, amountSpent: amt, amountOut: amt }];
      q.legs.forEach((_l, hop) => {
        const out = amt * 2n;
        receipts.push({ hop, amountIn: amt, amountSpent: amt, amountOut: out });
        amt = out;
      });
      return {
        kind: "success" as const,
        receipts,
        returnData: "0x",
        gasUsed: 1n,
        targetBlock: q.source.number + 1,
        scriptHash: b32(0x999),
        inputFundingMode: "native-prefix" as const,
        simulationMs: 0,
        nodeQueueMs: 0,
      };
    },
    { stats: () => ({ requests: 0, retries: 0, simulations: 0, headers: 1, maxCuIn1000Ms: 1 }) },
  ) as StartupNodeSimulation;
  const pre = createBlockScanStartupExecutionPreflight({
    executor: addr(0x1),
    transactionOrigin: addr(0x2),
    simRejects: new BlockScanSimRejectCache(),
    concurrency: 8,
    simulateStandalone: sim,
  });
  const sessionFor = () =>
    ({
      executionVariantIds: (e: TokenEdge) => [`v:${e.canonicalEdgeId}`],
      confirmExecutionVariant() {},
      buildRuntimeAmountLeg: ({ edge }: { edge: TokenEdge }) => ({
        program: "0x" + Buffer.from(String(edge.canonicalEdgeId)).toString("hex").slice(0, 16),
      }),
    }) as unknown as StrictProductionRuntimeSession;

  let creditQuotes = 0;
  let maxConcurrentInWave = 0;
  let inFlight = 0;
  const planOwner = {};
  const runBlock = (block: number, generation: number, previous: EffectiveMidSnapshot | undefined, dirty: Set<string>) =>
    buildEffectiveMids({
      pricing: {
        sourceBlock: block,
        sourceBlockHash: b32(block),
        generation,
        graph: { edges },
        mids: new Map(),
        coverage: { resolvedEdgeKeys: [] },
        pricingStateKeyByEdgeKey: stateKeys,
      },
      previous,
      touchedStateKeys: previous ? dirty : undefined,
      ...(previous
        ? {
            poolPriceRefreshPlan: {
              planOwner,
              shouldRefresh: (edge: TokenEdge) => dirty.has(String(edge.canonicalEdgeId)),
              candidateRefreshEdgeIds: () => [...dirty],
            },
          }
        : {}),
      cascadeAmountChanges: false,
      weth: WETH,
      fixedWethInput: 100n,
      maxInputPathHops: 4,
      gasCostWei: null,
      enumerationSpreadBps: 0,
      concurrency: 8,
      control: {},
      quote: async (req) => {
        inFlight++;
        maxConcurrentInWave = Math.max(maxConcurrentInWave, inFlight);
        try {
          await new Promise<void>((r) => setImmediate(r));
          if (req.edge.leavesStandingPosition) {
            creditQuotes++;
            return {
              source: req.source,
              amountIn: req.amountIn,
              amountOut: req.amountIn * 3n,
              pricingMethod: "exact" as const,
            };
          }
          const r = await pre.quoteEffective({
            ...req,
            control: req.control ?? {},
            edges,
            prepareQuote: async () => {},
            sessionFor,
          });
          assert(r);
          return r;
        } finally {
          inFlight--;
        }
      },
    });

  // Cold block 100: both swap and credit quote once
  const snap100 = await runBlock(100, 1, undefined, new Set());
  assert.equal(creditQuotes, 1);
  assert.equal(snap100.rows.get("credit-usdc-wbtc")?.status, "quoted");

  // Block 101: upstream swap-weth-usdc IS touched, credit-usdc-wbtc is NOT touched -> credit carries with 0 new quotes!
  const snap101 = await runBlock(101, 2, snap100, new Set(["swap-weth-usdc"]));
  assert.equal(creditQuotes, 1, "untouched credit edge must carry even when upstream swap prefix is touched");
  assert.strictEqual(snap101.rows.get("credit-usdc-wbtc"), snap100.rows.get("credit-usdc-wbtc"));

  // Blocks 102 & 103: swap-weth-usdc goes into poolClean (quiet for 2 consecutive blocks) -> credit still carries without 2-block ping-pong!
  const snap102 = await runBlock(102, 3, snap101, new Set());
  const snap103 = await runBlock(103, 4, snap102, new Set());
  assert.equal(creditQuotes, 1, "untouched credit edge must not fail verification after upstream swap enters poolClean");
  assert.strictEqual(snap103.rows.get("credit-usdc-wbtc"), snap100.rows.get("credit-usdc-wbtc"));

  // Block 104: BOTH swap-weth-usdc and credit-usdc-wbtc are touched -> both dispatch concurrently in wave[0]!
  maxConcurrentInWave = 0;
  const snap104 = await runBlock(104, 5, snap103, new Set(["swap-weth-usdc", "credit-usdc-wbtc"]));
  assert.equal(creditQuotes, 2, "touched credit edge must refresh immediately");
  assert.equal(maxConcurrentInWave, 2, "dirty swap and dirty credit must execute concurrently in wave[0]");
  assert.equal(snap104.rows.get("credit-usdc-wbtc")?.quotedAt?.number, 104);
});

test("Iteration-7: DirectedRateReferenceIndex skips unquoted incoming/outgoing edges during constructor and dependencies update", () => {
  const weth = ADDR.WETH.toLowerCase();
  const usdc = addr(0x801);
  const wbtc = addr(0x802);
  const dai = addr(0x803);
  const mkEdge = (id: string, tokenIn: string, tokenOut: string, target: string): TokenEdge =>
    Object.freeze({
      canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
      instanceKey: id,
      tokenIn,
      tokenOut,
      target,
      adapterId: "fixture",
      slotKind: "swap" as const,
      edgeKind: "swap" as const,
      leavesStandingPosition: false,
    });

  const activeUsdcWeth = mkEdge("active-usdc-weth", usdc, weth, addr(0x901));
  const activeWbtcUsdc = mkEdge("active-wbtc-usdc", wbtc, usdc, addr(0x902));
  const activeDaiWbtc = mkEdge("active-dai-wbtc", dai, wbtc, addr(0x903));
  const edges: TokenEdge[] = [activeUsdcWeth, activeWbtcUsdc, activeDaiWbtc];
  for (let i = 0; i < 5000; i++) {
    const deadTok = addr(0x10000 + i);
    edges.push(mkEdge(`dead-in-${i}`, deadTok, usdc, addr(0x20000 + i)));
    edges.push(mkEdge(`dead-out-${i}`, usdc, deadTok, addr(0x30000 + i)));
  }

  const rates = new Map<string, { num: bigint; den: bigint }>([
    [blockScanEdgeKey(activeUsdcWeth), { num: 1n, den: 2000n }],
    [blockScanEdgeKey(activeWbtcUsdc), { num: 60000n, den: 1n }],
    [blockScanEdgeKey(activeDaiWbtc), { num: 1n, den: 60000n }],
  ]);

  const idx = new DirectedRateReferenceIndex(edges, (k) => rates.get(k), weth);
  assert.deepEqual(
    [...idx.marks].sort(),
    [...tokenToWethReferencesFromRates(edges, (k) => rates.get(k), weth)].sort(),
  );

  // Reprice USDC -> WETH: 5,000 unquoted deadTok -> USDC edges must NOT be recomputed!
  rates.set(blockScanEdgeKey(activeUsdcWeth), { num: 1n, den: 2100n });
  const upd = idx.update(new Map([[blockScanEdgeKey(activeUsdcWeth), { num: 1n, den: 2100n }]]), "dependencies");
  assert(upd.recomputedTokens <= 15, `expected <= 15 recomputedTokens, got ${upd.recomputedTokens}`);
  assert.deepEqual(
    [...idx.marks].sort(),
    [...tokenToWethReferencesFromRates(edges, (k) => rates.get(k), weth)].sort(),
  );

  // Activate one previously unquoted edge and remove another: exact parity maintained
  const newlyActiveKey = blockScanEdgeKey(edges[3]!);
  rates.set(newlyActiveKey, { num: 5n, den: 1n });
  rates.delete(blockScanEdgeKey(activeDaiWbtc));
  idx.update(
    new Map([
      [newlyActiveKey, { num: 5n, den: 1n }],
      [blockScanEdgeKey(activeDaiWbtc), undefined],
    ]),
    "dependencies",
  );
  assert.deepEqual(
    [...idx.marks].sort(),
    [...tokenToWethReferencesFromRates(edges, (k) => rates.get(k), weth)].sort(),
  );
});

test("Iteration-12: process-scoped funding slot binding reuses (slot, mask) across blocks via 1 eth_getStorageAt, auto-refreshes on mid-run slot migration, and reuses observer/sender getCode", async () => {
  const executor = addr(0x1111);
  const origin = addr(0x5555);
  const target = addr(0x2222);
  const tokenIn = addr(0x3333);
  const tokenOut = addr(0x4444);
  const code = { code: "0x6000", keccak256: keccak256("0x6000") };

  const sharedSlot = b32(0x1);
  const slotOld = b32(0x10);
  const slotNew = b32(0x70);
  const witnessSlot = b32(0x20);
  const PACKED_MASK = (1n << 128n) - 1n;
  const HIGH_FLAGS = 0xfeedfacecafebeefn << 128n;

  type BlockState = {
    number: number;
    hash: string;
    parentHash: string;
    stateRoot: string;
    activeSlot: string;
    activeMask: bigint;
    baseBalance: bigint;
    highFlags: bigint;
  };

  const blocks = new Map<number, BlockState>([
    [100, { number: 100, hash: b32(0x100), parentHash: b32(0xff), stateRoot: b32(0x9100), activeSlot: slotOld, activeMask: PACKED_MASK, baseBalance: 50n, highFlags: HIGH_FLAGS }],
    [101, { number: 101, hash: b32(0x101), parentHash: b32(0x100), stateRoot: b32(0x9101), activeSlot: slotOld, activeMask: PACKED_MASK, baseBalance: 120n, highFlags: HIGH_FLAGS }],
    // Block 102 simulates an in-flight proxy upgrade moving balances from slotOld (packed 128-bit) to slotNew (full 256-bit)
    [102, { number: 102, hash: b32(0x102), parentHash: b32(0x101), stateRoot: b32(0x9102), activeSlot: slotNew, activeMask: (1n << 256n) - 1n, baseBalance: 30n, highFlags: 0n }],
    [103, { number: 103, hash: b32(0x103), parentHash: b32(0x102), stateRoot: b32(0x9103), activeSlot: slotNew, activeMask: (1n << 256n) - 1n, baseBalance: 80n, highFlags: 0n }],
  ]);

  const headerFor = (st: BlockState) => ({
    number: `0x${st.number.toString(16)}`,
    hash: st.hash,
    parentHash: st.parentHash,
    stateRoot: st.stateRoot,
    timestamp: `0x${(1000 + st.number * 12).toString(16)}`,
    gasLimit: "0x2625a00",
  });

  const blockBySelector = (sel: any): BlockState => {
    if (typeof sel === "string") {
      if (sel.length === 66) {
        for (const st of blocks.values()) if (st.hash === sel.toLowerCase()) return st;
      } else {
        const st = blocks.get(Number(BigInt(sel)));
        if (st) return st;
      }
    } else if (sel && typeof sel === "object" && typeof sel.blockHash === "string") {
      for (const st of blocks.values()) if (st.hash === sel.blockHash.toLowerCase()) return st;
    }
    throw new Error(`unknown block selector: ${JSON.stringify(sel)}`);
  };

  let counts: Record<string, number> = {};
  const getCodeAddresses: string[] = [];
  const resetCounts = () => {
    counts = {};
    getCodeAddresses.length = 0;
  };

  const readTokenSlot = (st: BlockState, slot: string, stateDiff?: Record<string, string>): bigint => {
    const norm = slot.toLowerCase();
    if (stateDiff && stateDiff[norm] !== undefined) return BigInt(stateDiff[norm]!);
    if (norm === st.activeSlot) return st.highFlags | st.baseBalance;
    if (norm === witnessSlot) return 777n;
    if (norm === sharedSlot) return 999999n;
    return 0n;
  };

  const evalBalanceOf = (st: BlockState, owner: string, stateDiff?: Record<string, string>): bigint => {
    const o = owner.toLowerCase();
    if (o === executor) {
      return readTokenSlot(st, st.activeSlot, stateDiff) & st.activeMask;
    }
    if (o === tokenIn) {
      return readTokenSlot(st, witnessSlot, stateDiff);
    }
    return 0n;
  };

  const rpcServer = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const replies = items.map((item: any) => {
        const method: string = item.method;
        counts[method] = (counts[method] ?? 0) + 1;
        if (method.startsWith("debug_") || method.startsWith("trace_")) {
          return { jsonrpc: "2.0", id: item.id, error: { code: -32601, message: "trace forbidden" } };
        }
        if (method === "eth_chainId") return { jsonrpc: "2.0", id: item.id, result: "0x1" };
        if (method === "eth_getBlockByHash" || method === "eth_getBlockByNumber") {
          return { jsonrpc: "2.0", id: item.id, result: headerFor(blockBySelector(item.params[0])) };
        }
        if (method === "eth_getCode") {
          const who = item.params[0].toLowerCase();
          getCodeAddresses.push(who);
          return { jsonrpc: "2.0", id: item.id, result: who === executor ? code.code : who === target ? "0x6001" : "0x" };
        }
        if (method === "eth_createAccessList") {
          const call = item.params[0];
          const st = blockBySelector(item.params[1]);
          const owner = ("0x" + String(call.data).slice(-40)).toLowerCase();
          const storageKeys = owner === executor ? [sharedSlot, st.activeSlot] : [sharedSlot, witnessSlot];
          return {
            jsonrpc: "2.0",
            id: item.id,
            result: { accessList: [{ address: tokenIn, storageKeys }], gasUsed: "0x5208" },
          };
        }
        if (method === "eth_getStorageAt") {
          const st = blockBySelector(item.params[2]);
          const word = readTokenSlot(st, item.params[1]);
          return { jsonrpc: "2.0", id: item.id, result: toBeHex(word, 32) };
        }
        if (method === "eth_simulateV1") {
          const payload = item.params[0].blockStateCalls[0];
          const st = blockBySelector(item.params[1]);
          const env = nodeSimulateV1Environment(headerFor(st));
          const calls = payload.calls;
          const tokenDiff = payload.stateOverrides?.[tokenIn]?.stateDiff as Record<string, string> | undefined;

          // Single balanceOf proof read
          if (calls.length === 1 && String(calls[0].to).toLowerCase() === tokenIn && String(calls[0].data).startsWith("0x70a08231")) {
            const owner = ("0x" + String(calls[0].data).slice(-40)).toLowerCase();
            const bal = evalBalanceOf(st, owner, tokenDiff);
            return {
              jsonrpc: "2.0",
              id: item.id,
              result: [{
                parentHash: st.hash,
                number: env.blockOverrides.number,
                timestamp: env.blockOverrides.time,
                gasLimit: headerFor(st).gasLimit,
                baseFeePerGas: "0x0",
                calls: [{ status: "0x1", returnData: toBeHex(bal, 32), gasUsed: "0x5208", logs: [] }],
              }],
            };
          }

          // Direct top-level V1 execution: [beforeProbe, targetCall, afterProbe]
          assert.equal(calls.length, 3);
          const beforeIn = evalBalanceOf(st, executor, tokenDiff);
          const requiredAmount = 500n;
          // If funding wrote to a stale slot, high flags on active slot stay intact, beforeIn < requiredAmount, AND main call reverts!
          const mainOk = beforeIn >= requiredAmount;
          // Verify high-bit flags were preserved whenever active slot was patched
          if (st.highFlags > 0n && tokenDiff?.[st.activeSlot] !== undefined) {
            const patchedWord = BigInt(tokenDiff[st.activeSlot]!);
            assert.equal(patchedWord & ~st.activeMask, st.highFlags, "packed high-bit flags must be preserved");
          }
          return {
            jsonrpc: "2.0",
            id: item.id,
            result: [{
              parentHash: st.hash,
              number: env.blockOverrides.number,
              timestamp: env.blockOverrides.time,
              gasLimit: headerFor(st).gasLimit,
              baseFeePerGas: "0x0",
              calls: [
                { status: "0x1", returnData: ABI.encode(["uint256", "uint256"], [beforeIn, 0n]), gasUsed: "0x5208", logs: [] },
                mainOk
                  ? { status: "0x1", returnData: toBeHex(beforeIn * 2n, 32), gasUsed: "0x9000", logs: [] }
                  : { status: "0x0", returnData: "0x08c379a0", gasUsed: "0x6000", logs: [], error: { code: 3, message: "execution reverted", data: "0x08c379a0" } },
                { status: "0x1", returnData: ABI.encode(["uint256", "uint256"], [mainOk ? beforeIn - requiredAmount : beforeIn, mainOk ? 1234n : 0n]), gasUsed: "0x5208", logs: [] },
              ],
            }],
          };
        }
        throw new Error(`unexpected RPC method: ${method}`);
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
    });
  });

  await new Promise<void>(resolve => rpcServer.listen(0, "127.0.0.1", resolve));
  const port = (rpcServer.address() as { port: number }).port;
  const rpcUrl = `http://127.0.0.1:${port}`;
  const fundingCache = createNodeFundingCache({ reuseBindingsAcrossBlocks: true });

  const makeClient = () => new NodeStrictClient({
    timeoutMs: 5_000,
    executor,
    executorRuntimeCode: code,
    simulationMethod: "eth_simulateV1",
    tracePolicy: "forbid",
    fundingCache,
  });

  const makeReq = (blockNumber: number, amount: string): StrictSimulateRequest => {
    const st = blocks.get(blockNumber)!;
    return {
      rpcUrl,
      blockNumber,
      sourcePin: { blockHash: st.hash, chainId: 1, stateRoot: st.stateRoot },
      from: executor,
      to: target,
      data: "0x12345678" + "00".repeat(32),
      callerMode: "impersonated-call-frame",
      transactionOrigin: origin,
      tokenDeals: [{ token: tokenIn, to: executor, amount }],
      observeTokenBalances: [
        { token: tokenIn, account: executor },
        { token: tokenOut, account: executor },
      ],
    };
  };

  try {
    // 1. Block 100 (cold startup): full prove() discovers packed (slotOld, PACKED_MASK) + preserves high flags
    resetCounts();
    const c100 = makeClient();
    const res100a = await c100.strictSimulate(makeReq(100, "500"));
    assert.equal(res100a.success, true);
    assert.equal(res100a.output, toBeHex(550n * 2n, 32));
    assert.equal(counts.eth_createAccessList, 2, "cold startup must run 2 access-list proofs");
    assert.equal(fundingCache.bindings?.get(`${tokenIn}:${executor}`)?.slot, slotOld);
    assert.equal(fundingCache.bindings?.get(`${tokenIn}:${executor}`)?.mask, PACKED_MASK);

    // Second direct call on the SAME block client reuses observer & sender getCode (0 new eth_getCode!)
    const getCodeBeforeSecond = getCodeAddresses.length;
    const res100b = await c100.strictSimulate(makeReq(100, "600"));
    assert.equal(res100b.success, true);
    assert.equal(getCodeAddresses.length, getCodeBeforeSecond, "same-block second top-level call must reuse observer/sender/executor/origin getCode");
    await c100.closeAndDrain();

    // 2. Block 101 (steady state, fresh NodeStrictClient sharing process fundingCache):
    //    0 eth_createAccessList, 1 eth_getStorageAt, 1 eth_simulateV1 (execution only!)
    resetCounts();
    const c101 = makeClient();
    const res101 = await c101.strictSimulate(makeReq(101, "500"));
    assert.equal(res101.success, true);
    assert.equal(res101.output, toBeHex(620n * 2n, 32));
    assert.equal(counts.eth_createAccessList ?? 0, 0, "steady-state block must skip eth_createAccessList");
    assert.equal(counts.eth_getStorageAt, 1, "steady-state block must read only 1 pinned storage word");
    assert.equal(counts.eth_simulateV1, 1, "steady-state block must run only the execution eth_simulateV1");
    await c101.closeAndDrain();

    // 3. Block 102 (mid-run proxy upgrade moves balance from slotOld -> slotNew, causing before mismatch + main revert):
    //    NodeStrictClient catches mismatch BEFORE main revert, invalidates stale slotOld, re-proves slotNew, and succeeds!
    resetCounts();
    const c102 = makeClient();
    const res102 = await c102.strictSimulate(makeReq(102, "500"));
    assert.equal(res102.success, true);
    assert.equal(res102.output, toBeHex(530n * 2n, 32));
    assert.equal(counts.eth_createAccessList, 2, "stale slot mismatch must trigger automatic full re-proof");
    assert.equal(fundingCache.bindings?.get(`${tokenIn}:${executor}`)?.slot, slotNew);
    assert.equal(fundingCache.bindings?.get(`${tokenIn}:${executor}`)?.mask, (1n << 256n) - 1n);
    await c102.closeAndDrain();

    // 4. Block 103 (post-refresh steady state): reuses refreshed slotNew with 0 accessList + 1 getStorageAt + 1 simulateV1!
    resetCounts();
    const c103 = makeClient();
    const res103 = await c103.strictSimulate(makeReq(103, "500"));
    assert.equal(res103.success, true);
    assert.equal(res103.output, toBeHex(580n * 2n, 32));
    assert.equal(counts.eth_createAccessList ?? 0, 0, "post-refresh block must reuse new binding");
    assert.equal(counts.eth_getStorageAt, 1);
    assert.equal(counts.eth_simulateV1, 1);
    await c103.closeAndDrain();
  } finally {
    await new Promise<void>(resolve => rpcServer.close(() => resolve()));
  }
});

test("Iteration-13: Credit runtime-actual leg compiles Fluid v1 & Morpho v2 with linear debt scaling and runs 6-hop Fluid route via runtime-amount-flow with 0 hopExactCalls", async () => {
  const executor = addr(0x1111);
  const vault = addr(0x2222);
  const dola = addr(0x6001);
  const usr = addr(0x6002);
  const usdt = "0xdac17f958d2ee523a2206206994597c13d831ec7";
  const source = { number: 26553833, hash: b32(0x26553833), generation: 1 };

  // 1. Verify production Credit plugins keep execution.buildRuntimeLeg === undefined while registering a credit runtime leg builder
  const creditFamilies = catalog.listAll().filter(f => f.plugin.manifest.domain === "credit");
  assert(creditFamilies.length >= 7, `expected >= 7 credit families, got ${creditFamilies.length}`);
  for (const fam of creditFamilies) {
    assert.equal(fam.plugin.execution.buildRuntimeLeg, undefined, `${fam.plugin.manifest.familyId} must preserve quote-free buildRuntimeLeg === undefined`);
    assert.equal(typeof resolveCreditRuntimeLegBuilder(fam.plugin), "function", `${fam.plugin.manifest.familyId} must register credit runtime leg builder`);
  }

  // 2. Compile real Fluid T1 (v1, 0x032d2276) and Morpho Blue (v2, 0x50d8cd4b) execution JSONs with creditRuntimeRate
  const fluidJson = JSON.parse(
    readFileSync(fileURLToPath(new URL("../venues/selector-native/selector-032d2276-family/selector-032d2276.json", import.meta.url)), "utf8"),
  );
  const fluidValues = compileDeclarativeValues({ abi: {}, constants: {}, expressions: {}, ...(fluidJson.values ?? {}) });
  const fluidProgram = buildDeclarativeExecutionProgram(
    fluidJson.execution,
    {
      source,
      executor,
      recipient: executor,
      settlementRequested: false,
      minAmountOut: 1n,
      descriptor: { vault, supplyToken: usr, borrowToken: usdt },
      route: { target: vault, tokenIn: usr, tokenOut: usdt },
      creditQuote: { amountOut: { runtime: "creditAmountOut" } },
    },
    fluidValues,
    { creditRuntimeRate: { num: 49_450_500n, den: 50n * 10n ** 18n } },
  );
  const fluidHex = Buffer.from(fluidProgram.bytes()).toString("hex");
  assert(fluidHex.startsWith("01"), "Fluid runtime leg must start with RuntimeAmountProgram v1 header");
  assert(fluidHex.includes("032d2276"), "Fluid runtime leg must call operate(uint256,int256,int256,address)");

  const morphoJson = JSON.parse(
    readFileSync(fileURLToPath(new URL("../venues/selector-native/selector-50d8cd4b-family/selector-50d8cd4b.json", import.meta.url)), "utf8"),
  );
  const morphoValues = compileDeclarativeValues({ abi: {}, constants: {}, expressions: {}, ...(morphoJson.values ?? {}) });
  const morphoProgram = buildDeclarativeExecutionProgram(
    morphoJson.execution,
    {
      source,
      executor,
      recipient: executor,
      settlementRequested: false,
      minAmountOut: 1n,
      descriptor: {
        morpho: MORPHO_BLUE,
        tokenIn: usr,
        tokenOut: usdt,
        marketParams: [usdt, usr, addr(0x7771), addr(0x7772), 860000000000000000n],
      },
      route: { target: MORPHO_BLUE, tokenIn: usr, tokenOut: usdt },
      creditQuote: { amountOut: { runtime: "creditAmountOut" } },
    },
    morphoValues,
    { creditRuntimeRate: { num: 85n * 10n ** 6n, den: 100n * 10n ** 18n } },
  );
  const morphoHex = Buffer.from(morphoProgram.bytes()).toString("hex");
  assert(morphoHex.startsWith("01"), "Morpho runtime leg must start with RuntimeAmountProgram v1 header");
  assert(morphoHex.includes("50d8cd4b"), "Morpho runtime leg must call borrow(...)");

  // 3. Drive createBlockScanSimAmountSelector on a 6-hop Fluid credit cycle:
  //    WETH -> DOLA -> USR -> USDT (Fluid#111 credit) -> USDC -> DAI -> WETH
  const mkEdge = (id: string, tokenIn: string, tokenOut: string, target: string, isCredit = false): TokenEdge =>
    Object.freeze({
      canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
      instanceKey: id,
      tokenIn,
      tokenOut,
      target,
      adapterId: isCredit ? "execution:0x032d2276:call" : "execution:swap:call",
      slotKind: isCredit ? ("lend" as const) : ("swap" as const),
      edgeKind: isCredit ? ("credit" as const) : ("swap" as const),
      leavesStandingPosition: isCredit,
    });
  const edges = [
    mkEdge("hop0-weth-dola", WETH, dola, addr(0x8001)),
    mkEdge("hop1-dola-usr", dola, usr, addr(0x8002)),
    mkEdge("hop2-usr-usdt-fluid111", usr, usdt, vault, true),
    mkEdge("hop3-usdt-usdc", usdt, USDC, addr(0x8004)),
    mkEdge("hop4-usdc-dai", USDC, DAI, addr(0x8005)),
    mkEdge("hop5-dai-weth", DAI, WETH, addr(0x8006)),
  ];
  const dummySwapProg = "0x" + Buffer.from(new RuntimeAmountProgram().constant(1, 1n).bytes()).toString("hex");
  const fluidProgHex = "0x" + fluidHex;

  const receivedCreditRates: Array<{ edgeId: string; rate?: { amountIn: bigint; amountOut: bigint } }> = [];
  const recordedEvents: Array<Record<string, unknown>> = [];
  const simulatedRoots: Array<{ flashAmount: bigint; bytecodeHex: string }> = [];

  const mockSession = {
    source,
    blocksPrefixInversion: (edge: TokenEdge) => edge.edgeKind === "credit",
    needsPublishedExecutionVariant: () => false,
    creditDebtBpsCandidates: () => [9990n],
    buildRuntimeAmountLeg(req: {
      edge: TokenEdge;
      creditRuntimeRate?: { amountIn: bigint; amountOut: bigint };
    }) {
      if (req.edge.edgeKind === "credit") {
        receivedCreditRates.push({ edgeId: String(req.edge.canonicalEdgeId), rate: req.creditRuntimeRate });
        if (!req.creditRuntimeRate) return null;
        return { actionAdapterId: "execution:0x032d2276:call", program: fluidProgHex };
      }
      return { actionAdapterId: "execution:swap:call", program: dummySwapProg };
    },
    fundingChoices: () => [{ actionAdapterId: "mock-flash", fundingId: "mock-flash-1" }],
    buildFundingRoot: (req: { amount: bigint; children: readonly any[] }) => ({
      adapterId: "runtime-amount-flow",
      target: executor,
      tokenIn: WETH,
      tokenOut: WETH,
      amount: req.amount,
      params: req.children[0].params,
      children: [],
    }),
    issueExact: async () => {
      throw new Error("issueExact must NOT be called when 6-hop Fluid route runs in runtime-actual mode");
    },
  } as unknown as StrictProductionRuntimeSession;

  const effectiveMids: EffectiveMidSnapshot = {
    source,
    reference: "fixed",
    referenceWethInput: 20_000_000_000_000_000n,
    complete: true,
    rows: new Map([
      [
        "hop2-usr-usdt-fluid111",
        {
          edgeKey: "hop2-usr-usdt-fluid111",
          tokenIn: usr,
          tokenOut: usdt,
          amountIn: 50n * 10n ** 18n,
          amountOut: 49_450_500n,
          effectiveMid: 0.989,
          status: "quoted",
        },
      ],
    ]),
  } as unknown as EffectiveMidSnapshot;

  const selector = createBlockScanSimAmountSelector({
    source,
    effectiveMids,
    executor,
    record: (ev) => recordedEvents.push(ev),
    simulate: async (candidate) => {
      const compiled = runtimeAmountFlowAdapter.encode(candidate.root, executor, new Uint8Array());
      simulatedRoots.push({
        flashAmount: candidate.flashAmount,
        bytecodeHex: "0x" + Buffer.from(compiled).toString("hex"),
      });
      const profit = candidate.flashAmount === 20_000_000_000_000_000n ? 5_000_000_000_000_000n : 2_000_000_000_000_000n;
      return {
        success: true,
        profitToken: WETH,
        grossProfit: profit,
        netProfit: profit,
        gasUsed: 450_000n,
      };
    },
  });

  const timing = { quoteMs: 0, planBuildMs: 0, simMs: 0, amountPoints: 0, gssPoints: 0, hopExactCalls: 0 };
  const plan = {
    templateName: "6hop-fluid-credit",
    maxFlashAmount: 100n * 10n ** 18n,
    tokenPath: { tokens: [WETH, dola, usr, usdt, USDC, DAI, WETH], edges },
    opportunity: {
      kind: "block-scan-arb" as const,
      startToken: WETH,
      flashToken: WETH,
      profitToken: WETH,
      targetNetProfit: 1n,
      leavesStandingPosition: true,
      searchSeed: { searchCenter: 20_000_000_000_000_000n },
    },
  };
  const ac = new AbortController();
  const solved = await selector.solve(
    plan as any,
    { call: async () => "0x", getStorageAt: async () => b32(0), getCode: async () => "0x" } as any,
    { executor } as any,
    {
      strictSession: mockSession,
      deferPhase2Sim: true,
      quoteToleranceRawUnits: 0n,
      timing,
      signal: ac.signal,
      deadlineMs: 5_000,
    } as any,
  );

  assert(solved, "6-hop Fluid route must solve via runtime-actual");
  assert.equal(timing.hopExactCalls, 0, "6-hop Fluid route must execute 0 hopExactCalls (no serial issueExact fallback)");
  assert.equal(receivedCreditRates.length, 1);
  assert.deepEqual(receivedCreditRates[0]!.rate, { amountIn: 50n * 10n ** 18n, amountOut: 49_450_500n });
  assert(simulatedRoots.length >= 1, "must invoke SolverBatchProbe simulate directly");
  assert(simulatedRoots[0]!.bytecodeHex.startsWith("0x0c"), "6-hop Fluid route must compile to 0x0c runtime-amount-flow bytecode");
  const construction = recordedEvents.find(e => e.type === "sim_amount_construction");
  assert.equal(construction?.mode, "runtime-actual", "6-hop Fluid route must construct in runtime-actual mode");
  assert.equal(construction?.unsupportedLegs, 0);
});

test("Iteration-14a: PinnedRethQuoteBackend Multicall3.aggregate3 chunks <=36 calls in parallel, preserves revert returnData with 0 extra RTTs, bypasses custom from, and falls back losslessly on outer failure", async () => {
  const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
  const mcIface = new Interface([
    "function aggregate3((address target,bool allowFailure,bytes callData)[] calls) view returns ((bool success,bytes returnData)[] returnData)",
  ]);
  const blockHash = b32(0x14a);
  const revertTargetA = addr(0x9a01);
  const revertTargetB = addr(0x9a02);
  const customFrom = addr(0x9f01);
  const revertBytes = "0x08c379a0" + toBeHex(0x20n, 32).slice(2) + toBeHex(4n, 32).slice(2) + "deadbeef".padEnd(64, "0");

  let failOuterMulticall = false;
  const multicallChunkSizes: number[] = [];
  const directCallTargets: string[] = [];

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const replies = items.map((item: any) => {
        assert.equal(item.method, "eth_call");
        const call = item.params[0];
        const to = String(call.to).toLowerCase();
        if (to === MULTICALL3) {
          if (failOuterMulticall) {
            return { jsonrpc: "2.0", id: item.id, error: { code: -32000, message: "out of gas" } };
          }
          const [calls] = mcIface.decodeFunctionData("aggregate3", call.data) as [Array<{ target: string; allowFailure: boolean; callData: string }>];
          multicallChunkSizes.push(calls.length);
          const out = calls.map((sub) => {
            const subTo = sub.target.toLowerCase();
            assert.equal(sub.allowFailure, true);
            if (subTo === revertTargetA || subTo === revertTargetB) {
              return { success: false, returnData: revertBytes };
            }
            return { success: true, returnData: toBeHex(BigInt(subTo) ^ BigInt(sub.callData), 32) };
          });
          return { jsonrpc: "2.0", id: item.id, result: mcIface.encodeFunctionResult("aggregate3", [out]) };
        }
        directCallTargets.push(to);
        if (to === revertTargetA || to === revertTargetB) {
          return { jsonrpc: "2.0", id: item.id, error: { code: 3, message: "execution reverted", data: revertBytes } };
        }
        return { jsonrpc: "2.0", id: item.id, result: toBeHex(BigInt(to) ^ BigInt(call.data), 32) };
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
    });
  });

  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const rpcUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    // 1. 78 eligible calls (2 reverting + 76 ok) + 2 custom-from calls -> 3 Multicall3 chunks (36+36+6) + 1 direct batch of 2!
    const backend = new PinnedRethQuoteBackend(rpcUrl, blockHash, {
      maxBatchSize: 100,
      maxConcurrentBatches: 8,
      transportLane: "producer-bulk",
      allowSingleCallFallback: false,
      multicall3: true,
      multicall3ChunkSize: 36,
    });
    const promises: Promise<any>[] = [];
    for (let i = 0; i < 76; i++) {
      const target = addr(0xa000 + i);
      const data = toBeHex(0x1000n + BigInt(i), 4);
      promises.push(backend.call({ to: target, data }).then(v => ({ kind: "ok", target, data, v })));
    }
    promises.push(
      backend.call({ to: revertTargetA, data: "0x11111111" }).then(
        () => ({ kind: "unexpected-ok" }),
        (err) => ({ kind: "err", code: err.code, data: err.data }),
      ),
      backend.call({ to: revertTargetB, data: "0x22222222" }).then(
        () => ({ kind: "unexpected-ok" }),
        (err) => ({ kind: "err", code: err.code, data: err.data }),
      ),
      backend.call({ to: addr(0xb001), data: "0x33333333", from: customFrom }).then(v => ({ kind: "custom", v })),
      backend.call({ to: addr(0xb002), data: "0x44444444", from: customFrom }).then(v => ({ kind: "custom", v })),
    );
    const results = await Promise.all(promises);
    await backend.closeAndDrain();

    assert.deepEqual([...multicallChunkSizes].sort((a, b) => b - a), [36, 36, 6], "78 eligible calls must chunk into [36, 36, 6]");
    assert.deepEqual([...directCallTargets].sort(), [addr(0xb001), addr(0xb002)], "only custom-from calls must bypass Multicall3 (0 extra RTT for reverted subcalls)");
    for (let i = 0; i < 76; i++) {
      const r = results[i]!;
      assert.equal(r.kind, "ok");
      assert.equal(BigInt(r.v), BigInt(r.target) ^ BigInt(r.data));
    }
    assert.deepEqual(results[76], { kind: "err", code: 3, data: revertBytes });
    assert.deepEqual(results[77], { kind: "err", code: 3, data: revertBytes });
    assert.equal(results[78].kind, "custom");
    assert.equal(results[79].kind, "custom");

    // 2. Outer aggregate3 failure -> lossless automatic fallback to native eth_call batch
    failOuterMulticall = true;
    directCallTargets.length = 0;
    const backend2 = new PinnedRethQuoteBackend(rpcUrl, blockHash, {
      maxBatchSize: 64,
      maxConcurrentBatches: 4,
      transportLane: "producer-bulk",
      allowSingleCallFallback: false,
      multicall3: true,
      multicall3ChunkSize: 36,
    });
    const fallbackOut = await Promise.all([
      backend2.call({ to: addr(0xc001), data: "0x55555555" }),
      backend2.call({ to: addr(0xc002), data: "0x66666666" }),
      backend2.call({ to: addr(0xc003), data: "0x77777777" }),
    ]);
    await backend2.closeAndDrain();
    assert.equal(fallbackOut.length, 3);
    assert.deepEqual([...directCallTargets].sort(), [addr(0xc001), addr(0xc002), addr(0xc003)]);
  } finally {
    await new Promise<void>(r => server.close(() => r()));
  }
});

test("Iteration-14b: CreditBatchProbe partitions conflicting overrides, coalesces concurrent NodeStrictClient direct V1 probes into 1 eth_simulateV1, and falls back only sentinel items", async () => {
  const executor = addr(0x1111);
  const origin = addr(0x5555);
  const targetA = addr(0x2201);
  const targetB = addr(0x2202);
  const targetC = addr(0x2203);
  const tokenIn1 = addr(0x3301);
  const tokenIn2 = addr(0x3302);
  const tokenOut = addr(0x4401);
  const slot1 = b32(0x11);
  const slot2 = b32(0x22);
  const code = { code: "0x6000", keccak256: keccak256("0x6000") };
  const blockHash = b32(0x14b);
  const stateRoot = b32(0x914b);
  const header = {
    number: "0x64",
    hash: blockHash,
    parentHash: b32(0x14a),
    stateRoot,
    timestamp: "0x3e8",
    gasLimit: "0x2625a00",
  };
  const env = nodeSimulateV1Environment(header);

  // 1. Partitioning: compatible overrides merge; conflicting (token, slot) split cleanly
  const parts = partitionCreditBatchItems([
    { id: 1, from: executor, origin, overrides: { [tokenIn1]: { stateDiff: { [slot1]: toBeHex(100n, 32) } } } },
    { id: 2, from: executor, origin, overrides: { [tokenIn1]: { stateDiff: { [slot1]: toBeHex(100n, 32) } } } },
    { id: 3, from: executor, origin, overrides: { [tokenIn2]: { stateDiff: { [slot2]: toBeHex(200n, 32) } } } },
    { id: 4, from: executor, origin, overrides: { [tokenIn1]: { stateDiff: { [slot1]: toBeHex(999n, 32) } } } },
  ], 12);
  assert.equal(parts.length, 2, "compatible items 1,2,3 merge; conflicting item 4 splits");
  assert.deepEqual(parts[0]!.items.map(x => x.id), [1, 2, 3]);
  assert.deepEqual(parts[1]!.items.map(x => x.id), [4]);

  // 2. Encode / decode roundtrip check + valid assembled bytecode
  const harnessCode = buildCreditBatchExecutorCode();
  assert(harnessCode.startsWith("0x") && harnessCode.length > 200);
  const sampleItems = [
    { calls: [{ to: targetA, data: "0x12345678" }], observations: [{ kind: "token" as const, token: tokenIn1, account: executor }] },
  ];
  const encodedCall = encodeCreditBatchCalldata(sampleItems);
  assert(encodedCall.startsWith(toBeHex(CREDIT_BATCH_RUN_SELECTOR, 4)));
  const pkt = Buffer.concat([
    Buffer.from(toBeHex(CREDIT_BATCH_MAGIC, 32).slice(2), "hex"),
    Buffer.from(toBeHex(1n, 32).slice(2), "hex"),
    Buffer.from(toBeHex(0n, 32).slice(2), "hex"),
    Buffer.from(toBeHex(55000n, 32).slice(2), "hex"),
    Buffer.from(toBeHex(1n, 32).slice(2), "hex"),
    Buffer.from(toBeHex(1000n, 32).slice(2), "hex"),
    Buffer.from(toBeHex(900n, 32).slice(2), "hex"),
    Buffer.from(toBeHex(32n, 32).slice(2), "hex"),
    Buffer.from(toBeHex(7777n, 32).slice(2), "hex"),
  ]);
  const fullRet = "0x" + Buffer.concat([
    Buffer.from(toBeHex(1n, 32).slice(2), "hex"),
    Buffer.from(toBeHex(pkt.length, 32).slice(2), "hex"),
    pkt,
  ]).toString("hex");
  const dec = decodeCreditBatchReturnData(fullRet, sampleItems);
  assert.equal(dec[0]!.kind, "ok");
  if (dec[0]!.kind === "ok") {
    assert.deepEqual(dec[0]!.before, [1000n]);
    assert.deepEqual(dec[0]!.after, [900n]);
    assert.equal(dec[0]!.output, toBeHex(7777n, 32));
  }

  // 3. End-to-end NodeStrictClient coalescing: 3 concurrent direct top-level V1 calls -> 1 batched eth_simulateV1
  //    (with item #2 emitting sentinel len=0 so ONLY item #2 falls back to standalone simulateNodeTopLevelV1!)
  let batchedSimCalls = 0;
  let standaloneSimCalls = 0;
  const rpcServer = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const replies = items.map((item: any) => {
        const method: string = item.method;
        if (method === "eth_chainId") return { jsonrpc: "2.0", id: item.id, result: "0x1" };
        if (method === "eth_getBlockByHash" || method === "eth_getBlockByNumber") {
          return { jsonrpc: "2.0", id: item.id, result: header };
        }
        if (method === "eth_getCode") {
          const who = item.params[0].toLowerCase();
          return { jsonrpc: "2.0", id: item.id, result: who === executor ? code.code : "0x" };
        }
        if (method === "eth_getStorageAt") {
          return { jsonrpc: "2.0", id: item.id, result: toBeHex(50n, 32) };
        }
        if (method === "eth_simulateV1") {
          const bsc = item.params[0].blockStateCalls[0];
          const calls = bsc.calls;
          if (calls.length === 1 && String(calls[0].data).startsWith(toBeHex(CREDIT_BATCH_RUN_SELECTOR, 4))) {
            batchedSimCalls++;
            assert.equal(bsc.stateOverrides[executor].code, harnessCode);
            const mkOk = (beforeIn: bigint, outVal: bigint) => Buffer.concat([
              Buffer.from(toBeHex(CREDIT_BATCH_MAGIC, 32).slice(2), "hex"),
              Buffer.from(toBeHex(1n, 32).slice(2), "hex"),
              Buffer.from(toBeHex(0n, 32).slice(2), "hex"),
              Buffer.from(toBeHex(65000n, 32).slice(2), "hex"),
              Buffer.from(toBeHex(2n, 32).slice(2), "hex"),
              Buffer.from(toBeHex(beforeIn, 32).slice(2), "hex"),
              Buffer.from(toBeHex(0n, 32).slice(2), "hex"),
              Buffer.from(toBeHex(beforeIn - 500n, 32).slice(2), "hex"),
              Buffer.from(toBeHex(outVal, 32).slice(2), "hex"),
              Buffer.from(toBeHex(32n, 32).slice(2), "hex"),
              Buffer.from(toBeHex(outVal, 32).slice(2), "hex"),
            ]);
            const p0 = mkOk(550n, 1111n);
            const p2 = mkOk(550n, 3333n);
            const retHex = "0x" + Buffer.concat([
              Buffer.from(toBeHex(3n, 32).slice(2), "hex"),
              Buffer.from(toBeHex(p0.length, 32).slice(2), "hex"), p0,
              Buffer.from(toBeHex(0n, 32).slice(2), "hex"), // sentinel fallback for item #1!
              Buffer.from(toBeHex(p2.length, 32).slice(2), "hex"), p2,
            ]).toString("hex");
            return {
              jsonrpc: "2.0",
              id: item.id,
              result: [{
                parentHash: blockHash,
                number: env.blockOverrides.number,
                timestamp: env.blockOverrides.time,
                gasLimit: header.gasLimit,
                baseFeePerGas: "0x0",
                calls: [{ status: "0x1", returnData: retHex, gasUsed: "0x30000", logs: [] }],
              }],
            };
          }
          // Standalone fallback for item #1
          standaloneSimCalls++;
          assert.equal(calls.length, 3);
          return {
            jsonrpc: "2.0",
            id: item.id,
            result: [{
              parentHash: blockHash,
              number: env.blockOverrides.number,
              timestamp: env.blockOverrides.time,
              gasLimit: header.gasLimit,
              baseFeePerGas: "0x0",
              calls: [
                { status: "0x1", returnData: ABI.encode(["uint256", "uint256"], [550n, 0n]), gasUsed: "0x5208", logs: [] },
                { status: "0x1", returnData: toBeHex(2222n, 32), gasUsed: "0x9000", logs: [] },
                { status: "0x1", returnData: ABI.encode(["uint256", "uint256"], [50n, 2222n]), gasUsed: "0x5208", logs: [] },
              ],
            }],
          };
        }
        throw new Error(`unexpected method ${method}`);
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
    });
  });

  await new Promise<void>(r => rpcServer.listen(0, "127.0.0.1", r));
  const rpcUrl = `http://127.0.0.1:${(rpcServer.address() as { port: number }).port}`;
  const fundingCache = createNodeFundingCache({ reuseBindingsAcrossBlocks: true });
  fundingCache.bindings!.set(`${tokenIn1}:${executor}`, { slot: slot1, mask: (1n << 256n) - 1n });

  const client = new NodeStrictClient({
    timeoutMs: 5_000,
    executor,
    executorRuntimeCode: code,
    simulationMethod: "eth_simulateV1",
    tracePolicy: "forbid",
    fundingCache,
    batchTopLevelV1: true,
  });

  try {
    const mkReq = (target: string): StrictSimulateRequest => ({
      rpcUrl,
      blockNumber: 100,
      sourcePin: { blockHash, chainId: 1, stateRoot },
      from: executor,
      to: target,
      data: "0x12345678",
      callerMode: "impersonated-call-frame",
      transactionOrigin: origin,
      tokenDeals: [{ token: tokenIn1, to: executor, amount: "500" }],
      observeTokenBalances: [
        { token: tokenIn1, account: executor },
        { token: tokenOut, account: executor },
      ],
    });
    const [rA, rB, rC] = await Promise.all([
      client.strictSimulate(mkReq(targetA)),
      client.strictSimulate(mkReq(targetB)),
      client.strictSimulate(mkReq(targetC)),
    ]);
    assert.equal(rA.success, true);
    assert.equal(rA.output, toBeHex(1111n, 32));
    assert.equal(rB.success, true);
    assert.equal(rB.output, toBeHex(2222n, 32));
    assert.equal(rC.success, true);
    assert.equal(rC.output, toBeHex(3333n, 32));
    assert.equal(batchedSimCalls, 1, "all 3 compatible concurrent credit probes must coalesce into 1 batched eth_simulateV1");
    assert.equal(standaloneSimCalls, 1, "only the 1 sentinel item must fall back to standalone simulateNodeTopLevelV1");
  } finally {
    await client.closeAndDrain();
    await new Promise<void>(r => rpcServer.close(() => r()));
  }
});

test("Iteration-15: blockscan-eth-view lossless composite Top-K pruning and huge-BigInt ratio comparison match naive full sort", () => {
  const weth = ADDR.WETH.toLowerCase();
  const tokA = addr(0x5501);
  const tokB = addr(0x5502);
  const edges: TokenEdge[] = [];
  const mids = new Map<string, any>();

  // 1. Direct WETH <-> tokA bridge so tokA has a WETH mark
  const mkEdge = (
    idx: number,
    tokenIn: string,
    tokenOut: string,
    instanceKey: string,
    resources?: readonly string[],
  ): TokenEdge =>
    Object.freeze({
      tokenIn,
      tokenOut,
      adapterId: `test-adapter-${idx % 4}`,
      target: addr(0x8000 + (idx % 200)),
      instanceKey,
      ...(resources ? { stateResourceKeys: Object.freeze([...resources]) } : {}),
      executionVariantKey: `var-${idx}`,
      canonicalEdgeId: `candidate-edge:v1:${idx.toString(16).padStart(64, "0")}`,
      slotKind: "swap",
      edgeKind: "swap",
      capitalMechanism: "none",
      leavesStandingPosition: false,
      requiresRuntimeEvidence: false,
    });

  // 260 buys (tokA -> tokB) and 260 sells (tokB -> tokA) + composite multi-resource edges
  // exceeding pruneThreshold = signalPairsPerToken * 4 (for K = 10, threshold = 40).
  const bridge1 = mkEdge(1, tokA, weth, "bridge-a-weth");
  const bridge2 = mkEdge(2, weth, tokA, "bridge-weth-a");
  edges.push(bridge1, bridge2);
  const hugeScale = 1n << 360n;
  mids.set(blockScanEdgeKey(bridge1), {
    kind: "external-swap", pool: "bridge-a-weth", edges: [bridge1], mid: 1, feeBps: 0, depthProxy: 0,
    quoteAmountIn: hugeScale, quoteAmountOut: hugeScale,
  });
  mids.set(blockScanEdgeKey(bridge2), {
    kind: "external-swap", pool: "bridge-weth-a", edges: [bridge2], mid: 1, feeBps: 0, depthProxy: 0,
    quoteAmountIn: hugeScale, quoteAmountOut: hugeScale,
  });

  for (let i = 0; i < 120; i++) {
    const inst = i < 5 ? "shared-top-inst" : `inst-${i}`;
    const res = i % 17 === 0 ? [inst, "shared-composite-vault"] : undefined;
    const buyEdge = mkEdge(100 + i, tokA, tokB, inst, res);
    const sellEdge = mkEdge(500 + i, tokB, tokA, inst, res);
    edges.push(buyEdge, sellEdge);
    const buyOut = hugeScale + BigInt(i * 13 + (i % 7)) * (1n << 340n);
    const sellOut = hugeScale + BigInt((120 - i) * 19 + (i % 5)) * (1n << 340n);
    mids.set(blockScanEdgeKey(buyEdge), {
      kind: "external-swap", pool: inst, edges: [buyEdge], mid: Number(buyOut) / Number(hugeScale), feeBps: 0, depthProxy: 0,
      quoteAmountIn: hugeScale, quoteAmountOut: buyOut,
    });
    mids.set(blockScanEdgeKey(sellEdge), {
      kind: "external-swap", pool: inst, edges: [sellEdge], mid: Number(sellOut) / Number(hugeScale), feeBps: 0, depthProxy: 0,
      quoteAmountIn: hugeScale, quoteAmountOut: sellOut,
    });
  }

  const frozenEdges = Object.freeze([...edges]);
  for (const allowRepeatedPools of [false, true]) {
    // Compare K=10 (triggers Top-K pruning: 120 > 40) against K=40 (full sort: 120 <= 160) prefix!
    const pruned = buildBlockScanEthView(frozenEdges, mids, 10, allowRepeatedPools);
    const unpruned = buildBlockScanEthView(frozenEdges, mids, 40, allowRepeatedPools);
    const prunedTokB = pruned.signals.filter((s) => s.token === tokB);
    const unprunedTokB = unpruned.signals.filter((s) => s.token === tokB).slice(0, 10);
    assert.equal(prunedTokB.length, 10, `expected 10 signals on tokB (allowRepeatedPools=${allowRepeatedPools})`);
    assert.deepEqual(
      prunedTokB,
      unprunedTokB,
      `pruned Top-10 must match full-sort Top-10 bit-for-bit (allowRepeatedPools=${allowRepeatedPools})`,
    );
    assert.equal(pruned.comparableTokens, unpruned.comparableTokens);
  }
});

test("Iteration-16 (Wave A): hub-cascade partial-mark EthView, frozen scanner index, and direct funding ABI encoder match exact baselines", () => {
  const weth = ADDR.WETH.toLowerCase();
  const hub = addr(0x7701);
  const tokA = addr(0x7702);
  const tokB = addr(0x7703);

  const mkEdge = (idx: number, tokenIn: string, tokenOut: string, instanceKey: string): TokenEdge =>
    Object.freeze({
      tokenIn,
      tokenOut,
      adapterId: `test-adapter-${idx % 3}`,
      target: addr(0x9000 + idx),
      instanceKey,
      executionVariantKey: `var-${idx}`,
      canonicalEdgeId: `candidate-edge:v1:${(0xaa00 + idx).toString(16).padStart(64, "0")}`,
      slotKind: "swap",
      edgeKind: "swap",
      capitalMechanism: "none",
      leavesStandingPosition: false,
      requiresRuntimeEvidence: false,
    });

  const eWethHub = mkEdge(1, weth, hub, "p-wh");
  const eHubWeth = mkEdge(2, hub, weth, "p-hw");
  const eHubA1 = mkEdge(3, hub, tokA, "p-ha1");
  const eAHub1 = mkEdge(4, tokA, hub, "p-ah1");
  const eWethA = mkEdge(5, weth, tokA, "p-wa");
  const eAWeth = mkEdge(6, tokA, weth, "p-aw");
  const eAB = mkEdge(7, tokA, tokB, "p-ab");
  const eBA = mkEdge(8, tokB, tokA, "p-ba");
  const eWethB = mkEdge(9, weth, tokB, "p-wb");
  const eBWeth = mkEdge(10, tokB, weth, "p-bw");
  const frozenEdges = Object.freeze([eWethHub, eHubWeth, eHubA1, eAHub1, eWethA, eAWeth, eAB, eBA, eWethB, eBWeth]);

  const mkMid = (edge: TokenEdge, amtIn: bigint, amtOut: bigint) => ({
    kind: "external-swap" as const,
    pool: edge.instanceKey!,
    edges: [edge],
    mid: Number(amtOut) / Number(amtIn),
    feeBps: 0,
    depthProxy: 0,
    quoteAmountIn: amtIn,
    quoteAmountOut: amtOut,
  });

  const mids1 = new Map<string, any>([
    [blockScanEdgeKey(eWethHub), mkMid(eWethHub, 1000n, 2000n)],
    [blockScanEdgeKey(eHubWeth), mkMid(eHubWeth, 2000n, 1000n)],
    [blockScanEdgeKey(eHubA1), mkMid(eHubA1, 1000n, 1050n)],
    [blockScanEdgeKey(eAHub1), mkMid(eAHub1, 1000n, 1020n)],
    [blockScanEdgeKey(eWethA), mkMid(eWethA, 1000n, 2050n)],
    [blockScanEdgeKey(eAWeth), mkMid(eAWeth, 2000n, 1010n)],
    [blockScanEdgeKey(eAB), mkMid(eAB, 1000n, 1030n)],
    [blockScanEdgeKey(eBA), mkMid(eBA, 1000n, 1020n)],
    [blockScanEdgeKey(eWethB), mkMid(eWethB, 1000n, 2010n)],
    [blockScanEdgeKey(eBWeth), mkMid(eBWeth, 2000n, 1030n)],
  ]);

  const inc = createIncrementalBlockScanEthViewBuilder();
  const src1 = { number: 100, hash: b32(100), generation: 1 };
  const v1 = inc(src1, frozenEdges, mids1, 10, false);
  assert.equal(isEthViewBuiltFromEdges(v1, frozenEdges), true);

  // Move hub price only (WETH<->hub): exercises sameMarkIn != sameMarkOut partial reuse!
  const mids2 = new Map(mids1);
  mids2.set(blockScanEdgeKey(eWethHub), mkMid(eWethHub, 1000n, 2040n));
  mids2.set(blockScanEdgeKey(eHubWeth), mkMid(eHubWeth, 2040n, 1000n));
  const src2 = { number: 101, hash: b32(101), generation: 2 };
  const v2Inc = inc(src2, frozenEdges, mids2, 10, false);
  const v2Full = buildBlockScanEthView(frozenEdges, mids2, 10, false);
  assert.deepEqual(v2Inc.signals, v2Full.signals);
  assert.deepEqual(v2Inc.quotes, v2Full.quotes);
  assert.equal(v2Inc.comparableTokens, v2Full.comparableTokens);
  assert.equal(v2Inc.missingBuyReference, v2Full.missingBuyReference);
  assert.equal(v2Inc.missingSellReference, v2Full.missingSellReference);

  // Frozen scanner core fast-path must match mutable (non-frozen) edges with and without exclusions
  const scanCfg = {
    maxHops: 4,
    minSpreadBps: 10,
    budgetMs: 2000,
    maxCandidates: 64,
    enumerationBackend: "typescript" as const,
    enumerationMethod: "joint-dfs" as const,
    pricedTokens: new Map<string, { maxBorrow: bigint }>([[weth, { maxBorrow: 10n ** 21n }]]),
  };
  const mutableEdges = [...frozenEdges];
  const outFrozen = scanBlockStateFromResolvedMids({
    edges: frozenEdges as unknown as TokenEdge[],
    sourceBlock: 101,
    swapTouched: null,
    cfg: scanCfg,
    mids: mids2,
    ethView: v2Inc,
  });
  const outMutable = scanBlockStateFromResolvedMids({
    edges: mutableEdges,
    sourceBlock: 101,
    swapTouched: null,
    cfg: scanCfg,
    mids: mids2,
    ethView: v2Inc,
  });
  assert.deepEqual(outFrozen.opportunities.map(o => o.cycleId), outMutable.opportunities.map(o => o.cycleId));
  assert.equal(outFrozen.debug.skippedVenues, outMutable.debug.skippedVenues);

  // With poolRevertExcludedEdge excluding one edge
  const excl = (e: TokenEdge) => e === eHubA1;
  const outFrozenExcl = scanBlockStateFromResolvedMids({
    edges: frozenEdges as unknown as TokenEdge[],
    sourceBlock: 101,
    swapTouched: null,
    cfg: scanCfg,
    mids: mids2,
    ethView: v2Inc,
    poolRevertExcludedEdge: excl,
  });
  const outMutableExcl = scanBlockStateFromResolvedMids({
    edges: mutableEdges,
    sourceBlock: 101,
    swapTouched: null,
    cfg: scanCfg,
    mids: mids2,
    ethView: v2Inc,
    poolRevertExcludedEdge: excl,
  });
  assert.deepEqual(outFrozenExcl.opportunities.map(o => o.cycleId), outMutableExcl.opportunities.map(o => o.cycleId));
  assert.equal(outFrozenExcl.debug.skippedVenues, outMutableExcl.debug.skippedVenues);

  // Direct funding ABI encoder parity against selectorFundingCallArguments + Interface.encodeFunctionData
  const def = normalizeSelectorNativeFundingDefinition({
    format: "selector-family/v2",
    selector: "0x5c38449e",
    signature: "flashLoan(address,address[],uint256[],bytes)",
    domain: "funding",
    parameters: [
      { path: [0], role: "recipient" },
      { path: [1], role: "tokenIn" },
      { path: [2], role: "amountIn" },
      { path: [3], role: "children" },
    ],
    execution: {
      callback: {
        signature: "receiveFlashLoan(address[],uint256[],uint256[],bytes)",
        dataArgument: 3,
        args: [["$tokenIn"], ["$amountIn"], ["$fee"], "$children"],
      },
      repayment: { mode: "transfer" },
    },
    funding: {
      liquidity: { target: "$tokenIn", signature: "balanceOf(address) view returns (uint256)", args: ["$provider"], result: 0 },
      fee: { kind: "constant", amount: "0" },
    },
  });
  const env = {
    provider: addr(0xaaaa),
    tokenIn: addr(0xbbbb),
    executor: addr(0xcccc),
    amountIn: 123456789n,
    children: "0xdeadbeef",
    args: [addr(0x1), [addr(0x2)], ["1"], "0x"],
  };
  const iface = new Interface([def.signature]);
  const expectedData = iface.encodeFunctionData(def.signature, selectorFundingCallArguments(def, env));
  const fastData = encodeSelectorFundingCallData(def, env);
  assert.equal(fastData, expectedData);
});

test("Iteration-17 (Wave B): binary BotVM codecs, incremental selectTopHopQuotesWithKept, and Rust JointGraphSession incremental delta parity", () => {
  // 1. Binary BotVM execute / raw-execute calldata byte parity
  const sampleScript = new Uint8Array(36);
  sampleScript[0] = 15;
  sampleScript[1] = 2;
  sampleScript[2] = 9;
  for (let i = 3; i < 36; i++) sampleScript[i] = i;
  assert.equal(
    `0x${Buffer.from(buildExecuteCalldataBytes(sampleScript)).toString("hex")}`,
    buildExecuteCalldata(sampleScript).toLowerCase(),
  );
  assert.equal(
    `0x${Buffer.from(buildRawExecuteCalldataBytes(sampleScript)).toString("hex")}`,
    buildRawExecuteCalldata(sampleScript).toLowerCase(),
  );

  // 2. Multi-block incremental selectTopHopQuotesWithKept + Rust JointGraphSession parity vs TS oracle
  const tokens = ["t0", "t1", "t2", "t3", "t4", "t5"];
  const mkQ = (id: string, from: number, to: number, num: bigint, den: bigint, inst: string, vnum: bigint | null = num): DfsQuote =>
    Object.freeze({
      id,
      instance: inst,
      tokenIn: tokens[from]!,
      tokenOut: tokens[to]!,
      num,
      den,
      value: vnum === null ? null : Object.freeze({ num: vnum, den }),
    });

  let quotes: DfsQuote[] = [
    mkQ("q0", 0, 1, 105n, 100n, "p0"),
    mkQ("q1", 0, 1, 104n, 100n, "p1"),
    mkQ("q2", 0, 1, 103n, 100n, "p2"),
    mkQ("q3", 0, 1, 101n, 100n, "p3"),
    mkQ("q4", 1, 2, 106n, 100n, "p4"),
    mkQ("q5", 2, 0, 105n, 100n, "p5"),
    mkQ("q6", 0, 3, 102n, 100n, "p6"),
    mkQ("q7", 3, 2, 107n, 100n, "p7"),
    mkQ("q8", 1, 4, 103n, 100n, "p8"),
    mkQ("q9", 4, 0, 109n, 100n, "p9"),
    mkQ("q10", 0, 5, 99n, 100n, "p10"),
    mkQ("q11", 5, 0, 118n, 100n, "p11"),
    mkQ("q12", 2, 3, 101n, 100n, "p12", null),
  ];

  const buildSignals = (qs: readonly DfsQuote[]): DirectedPriceSignal[] => {
    const out: DirectedPriceSignal[] = [];
    for (const tok of tokens) {
      const buys = qs.filter(q => q.tokenOut === tok);
      const sells = qs.filter(q => q.tokenIn === tok);
      for (const b of buys) {
        for (const s of sells) {
          if (b.instance !== s.instance) out.push({ token: tok, buy: b.id, sell: s.id, num: 105n, den: 100n });
        }
      }
    }
    return out;
  };

  const verifyStep = (label: string, qs: readonly DfsQuote[], hopTokensPerStep: number, threads: number) => {
    const { quotes: sel, keptIds } = selectTopHopQuotesWithKept(qs, 2);
    // Force a fresh cold selection on a copy with different length to cross-check keptIds
    const coldSel = selectTopHopQuotes([...qs, mkQ("__dummy__", 4, 5, 1n, 1n, "__pd__", null)], 2);
    assert.deepEqual(sel.map(q => q.id), coldSel.map(q => q.id), `${label}: selectTopHopQuotesWithKept parity`);
    assert.deepEqual([...keptIds].sort(), coldSel.map(q => q.id).sort(), `${label}: keptIds parity`);

    const sigs = buildSignals(sel);
    const tsCalls: { ids: string[]; spreadBps: number }[] = [];
    const tsStats = enumerateJointDfs({
      quotes: sel,
      signals: sigs,
      funding: ["t0", "t1", "t2"],
      minSpreadBps: 10,
      maxHops: 4,
      allowRepeatedPools: false,
      allowRepeatedTokens: true,
      prefixPruningEnabled: true,
      maxPrefixDrawdownBps: 100,
      hopTokensPerStep,
      deadlineAtMs: Date.now() + 60_000,
      onCycle(path, spreadBps) {
        tsCalls.push({ ids: path.map(q => q.id), spreadBps });
      },
    });
    const rsCalls: { ids: string[]; spreadBps: number }[] = [];
    const rsStats = enumerateRustPaired({
      quotes: sel,
      signals: sigs,
      funding: ["t0", "t1", "t2"],
      minSpreadBps: 10,
      maxHops: 4,
      allowRepeatedPools: false,
      allowRepeatedTokens: true,
      prefixPruningEnabled: true,
      maxPrefixDrawdownBps: 100,
      hopTokensPerStep,
      rustThreads: threads,
      deadlineAtMs: Date.now() + 60_000,
      onCycle(path, spreadBps) {
        rsCalls.push({ ids: path.map(q => q.id), spreadBps });
      },
    }, "joint-dfs");
    assert.deepEqual(rsCalls, tsCalls, `${label}: Rust session cycles match TS oracle`);
    assert.deepEqual(rsStats, tsStats, `${label}: Rust session stats match TS oracle`);
  };

  verifyStep("block-0 cold", quotes, 2, 4);

  // Block 1: value-only change (ETH mark move)
  quotes = quotes.map((q, i) => (i === 0 || i === 4 ? mkQ(q.id, tokens.indexOf(q.tokenIn), tokens.indexOf(q.tokenOut), q.num, q.den, q.instance, q.value!.num + 2n) : q));
  verifyStep("block-1 value-only delta", quotes, 2, 4);

  // Block 2: rate promotion (q3 overtakes q1 into top-2!) + null->valued flip on q12
  quotes = quotes.map(q =>
    q.id === "q3" ? mkQ("q3", 0, 1, 112n, 100n, "p3") :
    q.id === "q12" ? mkQ("q12", 2, 3, 108n, 100n, "p12") : q,
  );
  verifyStep("block-2 rank change + null flip", quotes, 2, 4);

  // Block 3: topology endpoint change on q8 + hopTokensPerStep change (2 -> 3)
  quotes = quotes.map(q => (q.id === "q8" ? mkQ("q8", 1, 3, 111n, 100n, "p8") : q));
  verifyStep("block-3 topology + hop change", quotes, 3, 4);

  // Block 4: callback throws mid-search -> subsequent incremental block must still match bit-for-bit!
  const sentinel = new Error("wave-b-session-callback-sentinel");
  const { quotes: sel4 } = selectTopHopQuotesWithKept(quotes, 2);
  assert.throws(() => enumerateRustPaired({
    quotes: sel4,
    signals: buildSignals(sel4),
    funding: ["t0", "t1", "t2"],
    minSpreadBps: 10,
    maxHops: 4,
    allowRepeatedPools: false,
    allowRepeatedTokens: true,
    prefixPruningEnabled: true,
    maxPrefixDrawdownBps: 100,
    hopTokensPerStep: 3,
    rustThreads: 4,
    deadlineAtMs: Date.now() + 60_000,
    onCycle() { throw sentinel; },
  }, "joint-dfs"), err => err === sentinel);

  quotes = quotes.map(q => (q.id === "q5" ? mkQ("q5", 2, 0, 114n, 100n, "p5") : q));
  verifyStep("block-5 post-throw delta recovery", quotes, 3, 4);

  // Block 6: length change (add 1 quote -> clean session reset)
  quotes = [...quotes, mkQ("q13", 3, 0, 115n, 100n, "p13")];
  verifyStep("block-6 length-change reset", quotes, 2, 4);
});

test("Iteration-19a: native Rust Keccak-256 matches ethers.keccak256 bit-for-bit across UTF-8, hex, rate boundaries, and flowHash scratch", () => {
  assert.equal(isNativeKeccakActive(), true, "native Rust keccak256 bindings must be active");
  const utf8Cases = [
    "",
    "a",
    "abc",
    "StartupPrefixReceipt(uint256,uint256,uint256,uint256)",
    "x".repeat(135),
    "x".repeat(136),
    "x".repeat(137),
    "x".repeat(272),
    "中文🚀keccak-utf8-boundary-".repeat(20),
    JSON.stringify({ kind: "startup-simulation", targetBlock: 26589912, path: ["0x" + "ab".repeat(32)] }),
  ];
  for (const s of utf8Cases) {
    assert.equal(fastKeccak256Utf8(s), keccak256(toUtf8Bytes(s)), `utf8 mismatch len=${s.length}`);
  }
  for (const byteLen of [0, 1, 32, 64, 135, 136, 137, 256, 257, 400]) {
    const buf = new Uint8Array(byteLen);
    for (let i = 0; i < byteLen; i++) buf[i] = (i * 37 + 11) & 0xff;
    const hex = `0x${Buffer.from(buf).toString("hex")}`;
    const expected = keccak256(buf);
    assert.equal(fastKeccak256Bytes(buf), expected, `bytes mismatch len=${byteLen}`);
    assert.equal(fastKeccak256Hex(hex), expected, `hex mismatch len=${byteLen}`);
  }
  const legs = [
    { tokenIn: WETH, tokenOut: USDC, program: "0x01020304" },
    { tokenIn: USDC, tokenOut: DAI, program: "0x010506070809" },
  ];
  for (const amt of [1n, 2_000_000_000_000_000n, (1n << 200n) + 123456789n]) {
    assert.equal(
      runtimeSettlementFlowHash(amt, 0n, legs, fastKeccak256Bytes),
      runtimeSettlementFlowHash(amt, 0n, legs, keccak256),
      "scratch-buffered runtimeSettlementFlowHash must match ethers.keccak256",
    );
  }
});

test("Iteration-19b: selectTopHopQuotesWithKept ±delta incremental membership and Rust slot-based ±delta/valueOnly match cold & TS bit-for-bit", () => {
  const tokens = ["t0", "t1", "t2", "t3", "t4"];
  const mkQ = (
    id: string,
    fi: number,
    ti: number,
    num: bigint,
    den: bigint,
    inst: string,
    valNum = num,
    valDen = den,
  ): DfsQuote => ({
    id,
    instance: inst,
    tokenIn: tokens[fi]!,
    tokenOut: tokens[ti]!,
    num,
    den,
    value: valNum > 0n ? { num: valNum, den: valDen } : null,
  });

  const buildSignals = (qs: readonly DfsQuote[]): DirectedPriceSignal[] => {
    const out: DirectedPriceSignal[] = [];
    for (const buy of qs) {
      for (const sell of qs) {
        if (buy.tokenOut !== sell.tokenIn || buy.instance === sell.instance) continue;
        out.push({ token: buy.tokenOut, buy: buy.id, sell: sell.id, num: 120n, den: 100n });
      }
    }
    return out;
  };

  const coldSelect = (qs: readonly DfsQuote[], limit: number): readonly DfsQuote[] => {
    // Force cold path by toggling limit=0? No, compare against independent pair ranking:
    const byPair = new Map<string, Map<string, DfsQuote>>();
    for (const q of qs) {
      if (q.value === null) continue;
      const pk = `${q.tokenIn}\u0000${q.tokenOut}`;
      let insts = byPair.get(pk);
      if (!insts) { insts = new Map(); byPair.set(pk, insts); }
      const prev = insts.get(q.instance);
      if (!prev || q.num * prev.den > prev.num * q.den || (q.num * prev.den === prev.num * q.den && q.id < prev.id)) {
        insts.set(q.instance, q);
      }
    }
    const kept = new Set<string>();
    for (const insts of byPair.values()) {
      const sorted = [...insts.values()].sort((a, b) => {
        const l = a.num * b.den, r = b.num * a.den;
        if (l !== r) return l > r ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      for (const q of sorted.slice(0, limit)) kept.add(q.id);
    }
    return qs.filter(q => kept.has(q.id));
  };

  const verifyBlock = (label: string, qs: readonly DfsQuote[], hopTokens: number) => {
    const { quotes: sel, keptIds } = selectTopHopQuotesWithKept(qs, 2);
    const expectedSel = coldSelect(qs, 2);
    assert.deepEqual(sel.map(q => q.id), expectedSel.map(q => q.id), `${label}: hopPool selection mismatch`);
    assert.deepEqual([...keptIds].sort(), expectedSel.map(q => q.id).sort(), `${label}: keptIds mismatch`);

    const signals = buildSignals(sel);
    const tsCycles: Array<[string[], number]> = [];
    const rustCycles: Array<[string[], number]> = [];
    const common = {
      quotes: sel,
      signals,
      funding: ["t0", "t1", "t2"],
      minSpreadBps: 10,
      maxHops: 4,
      allowRepeatedPools: false,
      allowRepeatedTokens: true,
      prefixPruningEnabled: true,
      maxPrefixDrawdownBps: 100,
      hopTokensPerStep: hopTokens,
      deadlineAtMs: Date.now() + 60_000,
    };
    const tsStats = enumerateJointDfs({ ...common, onCycle(p, s) { tsCycles.push([p.map(q => q.id), Math.round(s * 1e6)]); } });
    const rustStats = enumerateRustPaired({ ...common, rustThreads: 4, onCycle(p, s) { rustCycles.push([p.map(q => q.id), Math.round(s * 1e6)]); } }, "joint-dfs");
    assert.deepEqual(rustCycles, tsCycles, `${label}: Rust vs TS cycle parity mismatch`);
    assert.equal(rustStats.expanded, tsStats.expanded, `${label}: expanded mismatch`);
    assert.equal(rustStats.closed, tsStats.closed, `${label}: closed mismatch`);
    assert.equal(rustStats.hopTokenForwardQuotes, tsStats.hopTokenForwardQuotes, `${label}: fwd mismatch`);
    assert.equal(rustStats.hopTokenReverseQuotes, tsStats.hopTokenReverseQuotes, `${label}: rev mismatch`);
  };

  let quotes: DfsQuote[] = [
    mkQ("a0", 0, 1, 106n, 100n, "p0"),
    mkQ("a1", 0, 1, 104n, 100n, "p1"),
    mkQ("a2", 0, 1, 102n, 100n, "p2"),
    mkQ("b0", 1, 2, 107n, 100n, "p3"),
    mkQ("b1", 1, 3, 105n, 100n, "p4"),
    mkQ("c0", 2, 0, 108n, 100n, "p5"),
    mkQ("c1", 2, 3, 104n, 100n, "p6"),
    mkQ("d0", 3, 0, 109n, 100n, "p7"),
    mkQ("d1", 3, 1, 103n, 100n, "p8"),
    mkQ("e0", 4, 0, 101n, 100n, "p9", 0n, 1n), // null value
  ];
  verifyBlock("b0-init", quotes, 2);

  // b1: remove 2 quotes + insert 1 new quote in the middle + value-only update on 2 surviving quotes
  quotes = [
    mkQ("a0", 0, 1, 106n, 100n, "p0", 109n, 100n),
    mkQ("a1", 0, 1, 104n, 100n, "p1"),
    mkQ("a_mid", 0, 2, 111n, 100n, "p10"),
    mkQ("b0", 1, 2, 107n, 100n, "p3"),
    mkQ("c0", 2, 0, 108n, 100n, "p5", 112n, 100n),
    mkQ("c1", 2, 3, 104n, 100n, "p6"),
    mkQ("d0", 3, 0, 109n, 100n, "p7"),
    mkQ("d1", 3, 1, 103n, 100n, "p8"),
    mkQ("e0", 4, 0, 101n, 100n, "p9", 0n, 1n),
  ];
  verifyBlock("b1-remove2-add1-valOnly2", quotes, 2);

  // b2: reuse freed slots by inserting 3 new quotes at head, middle, and tail
  quotes = [
    mkQ("a_head", 0, 3, 113n, 100n, "p11"),
    ...quotes.slice(0, 4),
    mkQ("b_mid", 1, 3, 112n, 100n, "p12"),
    ...quotes.slice(4),
    mkQ("z_tail", 3, 2, 114n, 100n, "p13"),
  ];
  verifyBlock("b2-reuse-freed-slots", quotes, 3);

  // b3: duplicate ID must throw cleanly without corrupting session/hop cache
  assert.throws(() => selectTopHopQuotesWithKept([...quotes, quotes[0]!], 2), /duplicate directed quote id/);
  assert.throws(() => enumerateRustPaired({
    quotes: [...quotes, quotes[0]!],
    signals: [],
    funding: ["t0"],
    minSpreadBps: 10,
    maxHops: 4,
    allowRepeatedPools: false,
    allowRepeatedTokens: true,
    hopTokensPerStep: 3,
    deadlineAtMs: Date.now() + 60_000,
    onCycle() {},
  }, "joint-dfs"), /duplicate directed quote id/);

  // b4: reverse surviving order -> clean fallback to resetAndEnumerate, still matches TS bit-for-bit
  quotes = [...quotes].reverse();
  verifyBlock("b4-reversed-order-fallback", quotes, 2);
});

test("Iteration-19c: BlockScanEthView huge asymmetric marks, non-positive-spread early-exit comparable, and poolPredicate O(k) revert filter parity", () => {
  const mkEdge = (id: number, tokenIn: string, tokenOut: string, pool: string, resources?: readonly string[]): TokenEdge => Object.freeze({
    canonicalEdgeId: `candidate-edge:v1:${id.toString(16).padStart(64, "0")}`,
    adapterId: "uni-v2",
    target: pool,
    tokenIn,
    tokenOut,
    instanceKey: `uni-v2:${pool}`,
    executionVariantKey: `var-${id}`,
    slotKind: "swap",
    edgeKind: "swap",
    capitalMechanism: "none",
    ...(resources ? { stateResourceKeys: Object.freeze(resources) } : {}),
    leavesStandingPosition: false,
    requiresRuntimeEvidence: false,
  } as unknown as TokenEdge);

  const p1 = addr(0x501), p2 = addr(0x502), p3 = addr(0x503), p4 = addr(0x504);
  const tA = addr(0x601), tB = addr(0x602), tC = addr(0x603);
  const edges = Object.freeze([
    // WETH <-> tA with huge asymmetric raw scale (>2^1024 product in multi-hop)
    mkEdge(1, WETH, tA, p1),
    mkEdge(2, tA, WETH, p1),
    // tA <-> tB single-pool negative spread (comparable must be false when allowRepeatedPools=false)
    mkEdge(3, tA, tB, p2),
    mkEdge(4, tB, tA, p2),
    // tA <-> tC two-pool negative spread (comparable must be true, signals empty)
    mkEdge(5, tA, tC, p3),
    mkEdge(6, tC, tA, p4),
    // WETH <-> tA second pool with positive spread
    mkEdge(7, WETH, tA, p3),
    mkEdge(8, tA, WETH, p4),
  ]);

  const huge = 1n << 600n;
  const mids = new Map([
    [blockScanEdgeKey(edges[0]!), { kind: "external-swap" as const, pool: p1, edges: [edges[0]!], mid: 1, feeBps: 0, depthProxy: 0, quoteAmountIn: 100n, quoteAmountOut: huge }],
    [blockScanEdgeKey(edges[1]!), { kind: "external-swap" as const, pool: p1, edges: [edges[1]!], mid: 1, feeBps: 0, depthProxy: 0, quoteAmountIn: huge, quoteAmountOut: 95n }],
    [blockScanEdgeKey(edges[2]!), { kind: "external-swap" as const, pool: p2, edges: [edges[2]!], mid: 1, feeBps: 0, depthProxy: 0, quoteAmountIn: huge, quoteAmountOut: 100n }],
    [blockScanEdgeKey(edges[3]!), { kind: "external-swap" as const, pool: p2, edges: [edges[3]!], mid: 1, feeBps: 0, depthProxy: 0, quoteAmountIn: 100n, quoteAmountOut: huge * 9n / 10n }],
    [blockScanEdgeKey(edges[4]!), { kind: "external-swap" as const, pool: p3, edges: [edges[4]!], mid: 1, feeBps: 0, depthProxy: 0, quoteAmountIn: huge, quoteAmountOut: 100n }],
    [blockScanEdgeKey(edges[5]!), { kind: "external-swap" as const, pool: p4, edges: [edges[5]!], mid: 1, feeBps: 0, depthProxy: 0, quoteAmountIn: 100n, quoteAmountOut: huge * 9n / 10n }],
    [blockScanEdgeKey(edges[6]!), { kind: "external-swap" as const, pool: p3, edges: [edges[6]!], mid: 1, feeBps: 0, depthProxy: 0, quoteAmountIn: 100n, quoteAmountOut: huge * 12n / 10n }],
    [blockScanEdgeKey(edges[7]!), { kind: "external-swap" as const, pool: p4, edges: [edges[7]!], mid: 1, feeBps: 0, depthProxy: 0, quoteAmountIn: huge, quoteAmountOut: 110n }],
  ]);

  const viewNoRepeat = buildBlockScanEthView(edges, mids, 4, false);
  // tB has only single-pool p2 (not comparable); WETH, tA, tC are comparable -> 3 comparableTokens.
  assert.equal(viewNoRepeat.comparableTokens, 3);
  assert(viewNoRepeat.signals.length > 0, "positive WETH/tA spread must still produce signals with huge BigInts");
  const viewRepeat = buildBlockScanEthView(edges, mids, 4, true);
  assert.equal(viewRepeat.comparableTokens, 4);

  // Verify BlockScanSimRejectCache.poolPredicate() O(k) path matches closure filter bit-for-bit.
  const cache = new BlockScanSimRejectCache();
  const cfg = {
    maxHops: 4,
    minSpreadBps: 10,
    maxCandidates: 20,
    budgetMs: 5000,
    pricedTokens: new Map([[WETH, { maxBorrow: 10n ** 18n, ethPrice: 1 }]]),
    enumerationMethod: "joint-dfs" as const,
    enumerationBackend: "typescript" as const,
  };
  const runBoth = (label: string) => {
    const fast = scanBlockStateFromResolvedMids({
      edges, sourceBlock: 100, swapTouched: null, cfg, mids, ethView: viewNoRepeat,
      poolRevertExcludedEdge: cache.poolPredicate(),
    });
    const slow = scanBlockStateFromResolvedMids({
      edges: [...edges], sourceBlock: 100, swapTouched: null, cfg, mids, ethView: viewNoRepeat,
      poolRevertExcludedEdge: e => cache.hasPool(e),
    });
    assert.equal(fast.eligibleEdgeCount, slow.eligibleEdgeCount, `${label}: eligibleEdgeCount mismatch`);
    assert.deepEqual(
      fast.opportunities.map(o => o.seedEdges.map(blockScanEdgeKey)),
      slow.opportunities.map(o => o.seedEdges.map(blockScanEdgeKey)),
      `${label}: opportunities mismatch`,
    );
  };
  runBoth("0-reverted");
  cache.recordPool(edges[6]!, { success: false, failure: { kind: "revert", code: "TRANSACTION_REVERTED" } } as any, { amount: 1n, p: 1n });
  runBoth("1-reverted");
  cache.reopenPools([edges[6]!]);
  runBoth("reopened");
});
