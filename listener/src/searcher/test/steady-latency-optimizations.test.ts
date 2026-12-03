import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { AbiCoder, EventFragment, Interface, ZeroAddress, keccak256, toBeHex } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { prepareSqlSourceStartupInputs } from "../sql-startup-price-input.js";
import { buildSqlEdgeLiveProducer } from "../sql-edge-live-producer.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import { readBlockTouchedStateKeys } from "../blockscan-touched-state.js";
import { PoolLegRefreshIndex, observePoolLegRefresh, padAssetPoolId } from "../pool-leg-refresh.js";
import { productionPoolLogScopes } from "../venues/production-pool-log-scopes.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "../venues/production-family-composition.js";
import { NodeStrictClient } from "../simulator/node-strict-client.js";
import { nodeSimulateV1Environment } from "../simulator/node-simulate-v1.js";
import type { StrictSimulateRequest } from "../revm-sim-client.js";
import {
  buildEffectiveMids,
  effectiveAmountReferences,
  effectiveEnumerationMids,
  effectiveHistoricalRankingById,
  effectiveHistoricalRankingDeltaSince,
  effectiveHistoricalRankingHint,
  type EffectiveMidSnapshot,
  type EffectivePricingInput,
} from "../blockscan-effective-mid.js";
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
  assert.equal(cov11.unresolvedEdgeKeyHash, exactSetHash(cov11.unresolvedEdgeKeys));
  assert.equal(cov11.unavailableEdgeKeyHash, exactSetHash(cov11.unavailableEdgeKeys));
  assert.doesNotThrow(() => assertAtomicBlockScanRuntime(snap11));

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
