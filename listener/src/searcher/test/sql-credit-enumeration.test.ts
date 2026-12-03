import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FunctionFragment, Interface, JsonRpcProvider, toBeHex } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import type { StateBackend } from "../../shared/state/state-backend.js";
import { effectiveEnumerationMids } from "../blockscan-effective-mid.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { createBlockScanStartupExecutionPreflight } from "../blockscan-startup-execution-preflight.js";
import type { StartupNodeInvocation, StartupNodeSimulation } from "../blockscan-startup-node-simulation.js";
import { scanBlockStateFromResolvedMids } from "../detector/blockscan-scanner-core.js";
import { createBlockScanPriceRuntime, resolveBlockScanCoreConfig } from "../main.js";
import { TemplatePlanner } from "../planner/planner.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import { AnvilSolver, type SolverProbe } from "../solver/solver.js";
import { sqlSelectorModules } from "../sql-edge-live-producer.js";
import { sqlDirectionId } from "../sql-edge-price-index.js";
import { initializeSqlLiveProducer } from "../sql-live-intake.js";
import { sealSqlLiveInput } from "../sql-live-input-cli.js";
import type { StrictSimulationTransport } from "../strict-central-adapter-runtime.js";
import { FLASH_LEND_SWAP_REPAY, FLASH_SWAP_REPAY } from "../templates/path-template.js";
import { selectorAssetOfferKey } from "../venues/selector-execution-keys.js";
import { compileSqlExecutionParamPlan } from "../venues/selector-native-execution-param-plan.js";
import {
  fundingBindingsFromCall,
  normalizeSelectorNativeFundingDefinition,
  selectorFundingInstanceKey,
} from "../venues/selector-native-funding-definition.js";
import selector5c38449e from "../venues/selector-native/selector-5c38449e-family/selector-5c38449e.json" with { type: "json" };

const a = (n: number) => toBeHex(n, 20).toLowerCase();
const h = (n: number) => toBeHex(n, 32).toLowerCase();
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

const WETH = ADDR.WETH.toLowerCase();
const TOKEN = a(101); // token0 < WETH
const CREDIT_POOL = a(201);
const LIQUIDITY = a(202);
const ORACLE = a(203);
const SWAP_POOL = a(204);
const SWAP_POOL_IN = a(209);
const FUNDING_PROVIDER = a(205);
const FEE_COLLECTOR = a(206);
const EXECUTOR = a(207);
const ORIGIN = a(208);

const BLOCK_NUMBER = 21_000_000;
const BLOCK_HASH = h(21000000);
const PARENT_HASH = h(20999999);
const STATE_ROOT = h(777);

const rpcIface = new Interface([
  "function constantsView() view returns ((address liquidity,address factory,address adminImplementation,address secondaryImplementation,address supplyToken,address borrowToken,uint8 supplyDecimals,uint8 borrowDecimals,uint256 vaultId,bytes32 liquiditySupplyExchangePriceSlot,bytes32 liquidityBorrowExchangePriceSlot,bytes32 liquidityUserSupplySlot,bytes32 liquidityUserBorrowSlot))",
  "function operate(uint256,int256,int256,address) payable returns (uint256,int256,int256)",
  "function readFromStorage(bytes32) view returns (uint256)",
  "function updateExchangePrices(uint256) view returns (uint256,uint256,uint256,uint256)",
  "function getExchangeRateOperate() view returns (uint256)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function swap(address,bool,int256,uint160,bytes) returns (int256,int256)",
  "function balanceOf(address) view returns (uint256)",
  "function getProtocolFeesCollector() view returns (address)",
  "function getFlashLoanFeePercentage() view returns (uint256)",
]);

function handleEthCall(toRaw: string, data: string): string {
  const to = toRaw.toLowerCase();
  const parsed = rpcIface.parseTransaction({ data });
  if (!parsed) throw new Error(`unexpected eth_call to=${to} data=${data.slice(0, 10)}`);
  if (to === CREDIT_POOL && parsed.name === "constantsView") {
    return rpcIface.encodeFunctionResult("constantsView", [[
      LIQUIDITY, a(210), a(211), a(212), WETH, TOKEN, 6, 6, 1n, h(1), h(2), h(3), h(4),
    ]]);
  }
  if ((to === CREDIT_POOL || to === LIQUIDITY) && parsed.name === "readFromStorage") {
    return rpcIface.encodeFunctionResult("readFromStorage", [
      (BigInt(ORACLE) << 96n) | (800n << 32n) | (20n << 82n),
    ]);
  }
  if ((to === CREDIT_POOL || to === LIQUIDITY) && parsed.name === "updateExchangePrices") {
    return rpcIface.encodeFunctionResult("updateExchangePrices", [0n, 0n, 10n ** 12n, 10n ** 12n]);
  }
  if (to === ORACLE && parsed.name === "getExchangeRateOperate") {
    return rpcIface.encodeFunctionResult("getExchangeRateOperate", [10n ** 27n]);
  }
  if ((to === SWAP_POOL || to === SWAP_POOL_IN) && parsed.name === "token0") {
    return rpcIface.encodeFunctionResult("token0", [TOKEN]);
  }
  if ((to === SWAP_POOL || to === SWAP_POOL_IN) && parsed.name === "token1") {
    return rpcIface.encodeFunctionResult("token1", [WETH]);
  }
  if (to === WETH && parsed.name === "balanceOf") {
    return rpcIface.encodeFunctionResult("balanceOf", [10n ** 22n]);
  }
  if (to === FUNDING_PROVIDER && parsed.name === "getProtocolFeesCollector") {
    return rpcIface.encodeFunctionResult("getProtocolFeesCollector", [FEE_COLLECTOR]);
  }
  if (to === FEE_COLLECTOR && parsed.name === "getFlashLoanFeePercentage") {
    return rpcIface.encodeFunctionResult("getFlashLoanFeePercentage", [0n]);
  }
  throw new Error(`unhandled eth_call to=${to} fn=${parsed.name}`);
}

test("SQL live intake admits enabled credit row into effective-mid, joint-dfs enumeration, and 9990 bps solver", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sql-credit-enum-"));
  const startupCalls: { method: string; to?: string; fn?: string }[] = [];
  let inStartup = true;

  const botVmInfo = loadBotVmRuntimeCode(ORIGIN);
  const botVmCode = botVmInfo.code;
  const q = (n: number | bigint) => "0x" + n.toString(16);
  const blockObj = {
    number: q(BLOCK_NUMBER),
    hash: BLOCK_HASH,
    parentHash: PARENT_HASH,
    stateRoot: STATE_ROOT,
    transactionsRoot: h(778),
    receiptsRoot: h(779),
    sha3Uncles: h(780),
    logsBloom: "0x" + "00".repeat(256),
    miner: a(1),
    difficulty: "0x0",
    totalDifficulty: "0x0",
    extraData: "0x",
    nonce: "0x0000000000000000",
    mixHash: h(781),
    size: "0x400",
    timestamp: q(1_700_000_000),
    gasLimit: q(30_000_000),
    gasUsed: q(1_000_000),
    baseFeePerGas: q(1_000_000_000),
    transactions: [],
    uncles: [],
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const out = list.map((item: { id: unknown; method: string; params?: any[] }) => {
        try {
          let result: unknown;
          if (item.method === "eth_chainId") result = "0x1";
          else if (item.method === "eth_blockNumber") result = q(BLOCK_NUMBER);
          else if (item.method === "eth_getBlockByNumber" || item.method === "eth_getBlockByHash") result = blockObj;
          else if (item.method === "eth_getCode") {
            const target = String(item.params?.[0] ?? "").toLowerCase();
            if (inStartup) startupCalls.push({ method: item.method, to: target });
            result = target === EXECUTOR ? botVmCode : "0x6000";
          } else if (item.method === "eth_call") {
            const call = item.params?.[0] ?? {};
            const fn = rpcIface.parseTransaction({ data: String(call.data ?? "0x") })?.name;
            if (inStartup) startupCalls.push({ method: item.method, to: String(call.to ?? ""), fn });
            result = handleEthCall(String(call.to ?? ""), String(call.data ?? "0x"));
          } else {
            return { jsonrpc: "2.0", id: item.id, error: { code: -32601, message: `unsupported ${item.method}` } };
          }
          return { jsonrpc: "2.0", id: item.id, result };
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id: item.id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          };
        }
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(parsed) ? out : out[0]));
    });
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const rpcUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const provider = new JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });

  t.after(async () => {
    provider.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Seal SQL swap/credit edge table + funding table
  const creditRowBase = {
    chainId: 1 as const,
    selector: "0x032d2276",
    poolAddress: CREDIT_POOL,
    poolNamespace: null,
    poolId: null,
    tokenIn: WETH,
    tokenInId: null,
    tokenOut: TOKEN,
    tokenOutId: null,
  };
  const swapDef = sqlSelectorModules.get("0x128acb08")!.definition;
  assert(swapDef.domain === "swap");
  const swapRecipes = compileSqlExecutionParamPlan(swapDef).recipes.map(({ index, requirements }) => ({
    index,
    observed: requirements
      .filter(r => r.sources.some(s => s.kind === "direction-asset"))
      .map(r => ({
        key: r.key,
        kind: "direction-asset" as const,
        value: r.key === "descriptor.token0" ? TOKEN : WETH,
      })),
    missing: requirements
      .filter(r => !r.sources.some(s => ["runtime", "edge", "fixed", "direction-asset"].includes(s.kind)))
      .map(r => r.key),
  }));
  const swapRowBase = {
    chainId: 1 as const,
    selector: "0x128acb08",
    poolAddress: SWAP_POOL,
    poolNamespace: null,
    poolId: null,
    tokenIn: TOKEN,
    tokenInId: null,
    tokenOut: WETH,
    tokenOutId: null,
    executionParamEvidence: {
      consensus: "uniform" as const,
      definitionSha256: sha(JSON.stringify(swapDef)),
      txHash: h(2),
      callPath: "0",
      innerSwapPath: null,
      recipes: swapRecipes,
    },
  };

  const swapBuyRowBase = {
    chainId: 1 as const,
    selector: "0x128acb08",
    poolAddress: SWAP_POOL_IN,
    poolNamespace: null,
    poolId: null,
    tokenIn: WETH,
    tokenInId: null,
    tokenOut: TOKEN,
    tokenOutId: null,
    executionParamEvidence: {
      consensus: "uniform" as const,
      definitionSha256: sha(JSON.stringify(swapDef)),
      txHash: h(4),
      callPath: "0",
      innerSwapPath: null,
      recipes: swapRecipes,
    },
  };

  const creditRow = { ...creditRowBase, candidateInstanceKey: sqlDirectionId(creditRowBase) };
  const swapRow = { ...swapRowBase, candidateInstanceKey: sqlDirectionId(swapRowBase) };
  const swapBuyRow = { ...swapBuyRowBase, candidateInstanceKey: sqlDirectionId(swapBuyRowBase) };

  const edgeBytes = [JSON.stringify(creditRow), JSON.stringify(swapRow), JSON.stringify(swapBuyRow)].join("\n") + "\n";
  const edgesPath = join(dir, "edges.jsonl");
  const manifestPath = join(dir, "manifest.json");
  const fundingPath = join(dir, "funding.json");
  const sealedPath = join(dir, "live-input.json");
  writeFileSync(edgesPath, edgeBytes);
  writeFileSync(manifestPath, JSON.stringify({
    format: "ready-fixed-edges/v1",
    edgeFile: "edges.jsonl",
    edgeSha256: sha(edgeBytes),
    fromBlock: BLOCK_NUMBER,
    toBlock: BLOCK_NUMBER,
    cutoffHash: BLOCK_HASH,
    rows: 3,
  }));

  const fundingDef = normalizeSelectorNativeFundingDefinition(selector5c38449e);
  const fundingAbi = new Interface([fundingDef.signature]);
  const fundingInput = fundingAbi.encodeFunctionData("flashLoan", [EXECUTOR, [WETH], [10n ** 18n], "0x"]);
  const fundingBinding = fundingBindingsFromCall(fundingDef, 1, { target: FUNDING_PROVIDER, calldata: fundingInput })
    .find(b => b.asset.toLowerCase() === WETH)!;
  const offerKey = selectorAssetOfferKey(selectorFundingInstanceKey(fundingBinding), { address: fundingBinding.asset });
  writeFileSync(fundingPath, JSON.stringify({
    format: "sql-live-funding/v1",
    chainId: 1,
    window: { fromBlock: BLOCK_NUMBER, toBlock: BLOCK_NUMBER, headHash: BLOCK_HASH },
    sourceCoverage: {
      transactions: "1",
      distinctTx: "1",
      firstBlock: String(BLOCK_NUMBER),
      lastBlock: String(BLOCK_NUMBER),
      head: BLOCK_HASH,
      activeHashes: "1",
      missingTraces: "0",
    },
    failures: [],
    rows: [{
      selector: fundingDef.selector,
      provider: FUNDING_PROVIDER,
      asset: WETH,
      block_number: BLOCK_NUMBER,
      block_hash: BLOCK_HASH,
      tx_hash: h(3),
      transaction_index: 0,
      observations: 1,
      trace_address: "0",
      callback_path: "0,0",
      input: fundingInput,
      callback: FunctionFragment.from(fundingDef.execution.callback.signature).selector,
      offerKey,
    }],
  }));
  const sealed = await sealSqlLiveInput({ manifest: manifestPath, funding: fundingPath, out: sealedPath });

  // 2. Startup intake (0 RPC identity calls at startup; both credit & swap admitted)
  const controller = new AbortController();
  const scheduler = new RethTransportScheduler({ capacity: 8, producerReserved: 4 });
  const init = await initializeSqlLiveProducer({
    env: {
      SEARCHER_DRY_RUN: "1",
      SEARCHER_SQL_LIVE_INPUT_PATH: sealedPath,
      SEARCHER_SQL_LIVE_INPUT_SHA256: sealed.sha256,
    },
    provider,
    executionIdentity: { executor: EXECUTOR, transactionOrigin: ORIGIN },
    currentHead: BLOCK_NUMBER,
    expectedHeadHash: BLOCK_HASH,
    rpcUrl,
    scheduler,
    signal: controller.signal,
    configuredRuntimeCode: botVmCode,
  });
  inStartup = false;
  assert.deepEqual(startupCalls, [], "startup intake must perform zero identity eth_call/eth_getCode RPCs");
  assert.deepEqual(init.unavailable, []);
  assert.equal(init.graph.length, 3);

  const creditEdge = init.graph.find(e => e.edgeKind === "credit")!;
  const swapEdge = init.graph.find(e => e.edgeKind === "swap" && e.target.toLowerCase() === SWAP_POOL)!;
  const swapBuyEdge = init.graph.find(e => e.edgeKind === "swap" && e.target.toLowerCase() === SWAP_POOL_IN)!;
  assert.ok(creditEdge, "enabled SQL credit row must be admitted to graph");
  assert.ok(swapEdge, "enabled SQL swap row must be admitted to graph");
  assert.ok(swapBuyEdge, "enabled SQL buy-side swap row must be admitted to graph");
  assert.equal(creditEdge.slotKind, "lend");
  assert.equal(creditEdge.leavesStandingPosition, true);
  assert.equal(creditEdge.executionVerification, undefined);
  assert.equal(swapEdge.slotKind, "swap");
  assert.equal(swapEdge.leavesStandingPosition, false);

  // 3. Pricing runtime + creditSimulator + startup preflight
  let creditSimCount = 0;
  const simulationTransport: StrictSimulationTransport = {
    executorProgramCodeHash: botVmInfo.keccak256,
    async simulate({ request }) {
      const to = request.call.to.toLowerCase();
      if (request.call.executionMode === "executor-program" && to === EXECUTOR) {
        const funded = request.overrideIntent.tokenBalances?.[0];
        assert(funded, "executor-program simulation requires tokenBalances funding");
        const tokenIn = funded.token.toLowerCase();
        const amountIn = funded.amount;
        const isBuyPool = tokenIn === WETH || request.call.data.toLowerCase().includes(SWAP_POOL_IN.slice(2));
        const tokenOut = isBuyPool ? TOKEN : WETH;
        const amountOut = isBuyPool ? (amountIn * 45n) / 100n : amountIn * 2n;
        const tokenDeltas = (request.observeTokenBalances ?? []).map(row => {
          const account = typeof row.account === "string" ? row.account.toLowerCase() : EXECUTOR;
          const tok = row.token.toLowerCase();
          let delta = 0n;
          if (account === EXECUTOR) {
            delta = tok === tokenIn ? -amountIn : tok === tokenOut ? amountOut : 0n;
          } else {
            delta = tok === tokenIn ? amountIn : tok === tokenOut ? -amountOut : 0n;
          }
          return { token: tok, account, delta };
        });
        return {
          data: "0x",
          effects: {
            tokenDeltas,
            nativeDeltas: [{ account: EXECUTOR, delta: 0n }],
          },
        };
      }
      if (to === CREDIT_POOL) {
        creditSimCount++;
        const [, newCol, newDebt] = rpcIface.decodeFunctionData("operate", request.call.data);
        const supply = BigInt(newCol);
        const debt = BigInt(newDebt);
        return {
          data: rpcIface.encodeFunctionResult("operate", [7n, supply, debt]),
          effects: {
            tokenDeltas: [
              { token: WETH, account: EXECUTOR, delta: -supply },
              { token: TOKEN, account: EXECUTOR, delta: debt },
            ],
          },
        };
      }
      if (to === SWAP_POOL || to === SWAP_POOL_IN) {
        const [, zeroForOne, amountSpecified] = rpcIface.decodeFunctionData("swap", request.call.data);
        const isBuyPool = to === SWAP_POOL_IN;
        assert.equal(zeroForOne, !isBuyPool);
        const amountIn = BigInt(amountSpecified);
        const amountOut = isBuyPool ? (amountIn * 45n) / 100n : amountIn * 2n;
        const [d0, d1] = zeroForOne ? [amountIn, -amountOut] : [-amountOut, amountIn];
        return {
          data: rpcIface.encodeFunctionResult("swap", [d0, d1]),
          effects: {
            tokenDeltas: [
              { token: isBuyPool ? WETH : TOKEN, account: EXECUTOR, delta: -amountIn },
              { token: isBuyPool ? TOKEN : WETH, account: EXECUTOR, delta: amountOut },
            ],
          },
        };
      }
      throw new Error(`unexpected simulate call to=${to}`);
    },
    async simulatePrefix(invocation) {
      return this.simulate(invocation);
    },
  };

  let swapStandaloneCount = 0;
  const simulateStandalone = Object.assign(async (req: StartupNodeInvocation) => {
    swapStandaloneCount++;
    let cur = req.amount;
    const receipts = [{ hop: -1, amountIn: cur, amountSpent: cur, amountOut: cur }];
    for (const [idx, leg] of req.legs.entries()) {
      const prog = leg.program.toLowerCase();
      const isBuyPool = prog.includes(SWAP_POOL_IN.slice(2));
      const out = isBuyPool ? (cur * 45n) / 100n : cur * 2n;
      receipts.push({ hop: idx, amountIn: cur, amountSpent: cur, amountOut: out });
      cur = out;
    }
    return {
      kind: "success" as const,
      receipts,
      returnData: "0x",
      gasUsed: 100_000n,
      targetBlock: req.source.number + 1,
      scriptHash: h(5),
      inputFundingMode: "native-prefix" as const,
      simulationMs: 1,
      nodeQueueMs: 0,
    };
  }, {
    stats: () => ({ requests: swapStandaloneCount, retries: 0, simulations: swapStandaloneCount, headers: 1, maxCuIn1000Ms: 1 }),
  }) as StartupNodeSimulation;

  const startupExecutionPreflight = createBlockScanStartupExecutionPreflight({
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    simRejects: new BlockScanSimRejectCache(),
    concurrency: 2,
    simulateStandalone,
  });

  const blockScanCfg = resolveBlockScanCoreConfig({
    SEARCHER_BLOCKSCAN_MAX_HOPS: "4",
    SEARCHER_BLOCKSCAN_MIN_SPREAD_BPS: "1",
  });

  const { currentRuntimeCoordinator, strictSessionFor } = createBlockScanPriceRuntime({
    provider,
    rpcUrl,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    strictRuntimeRoot: init.runtimeRoot,
    sqlStartupTrials: init.trials,
    blockScanRuntimeAbort: controller,
    blockScanCfg,
    isPoolSimRejected: () => false,
    recordPricing: () => {},
    selectedAuthority: init.selectedAuthority,
    checkStartupPrices: () => {},
    startupExecutionPreflight,
    fixedEffectiveWethInput: 1_000_000n,
  });

  const deadlineAtMs = Date.now() + 30_000;
  const source = { number: BLOCK_NUMBER, hash: BLOCK_HASH, generation: BLOCK_NUMBER };
  const graphView = init.graphViewCoordinator.build({
    id: "credit-enum-test",
    generation: source.generation,
    sourceBlock: source.number,
    sourceBlockHash: source.hash,
    topologyKey: init.topologyKey,
    edges: init.graph,
  });
  const pricing = await currentRuntimeCoordinator.prepareCoarsePricing({
    graph: graphView,
    deadlineAtMs,
    simulationTransport,
  });

  assert(pricing.snapshot.effectiveMids);
  assert.equal(pricing.snapshot.effectiveMids.complete, true);

  const creditRowQuoted = pricing.snapshot.effectiveMids.rows.get(creditEdge.canonicalEdgeId!);
  const swapRowQuoted = pricing.snapshot.effectiveMids.rows.get(swapEdge.canonicalEdgeId!);
  const dump = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
  assert.equal(creditRowQuoted?.status, "quoted", `creditRowQuoted=${dump(creditRowQuoted)}`);
  assert.equal(swapRowQuoted?.status, "quoted", `swapRowQuoted=${dump(swapRowQuoted)} coverage=${dump(pricing.coverage)}`);
  assert.equal(pricing.status, "complete", `coverage=${dump(pricing.coverage)}`);
  assert.equal(creditRowQuoted.pricingMethod, "exact");
  // Expected credit quote at cf=800 (80%), feeBps=20, debtBps=9990:
  // maxBorrow(1_000_000) = 800_000, net after 20 bps fee? Verify positive < 800_000 and > 790_000
  assert(creditRowQuoted.amountOut > 790_000n && creditRowQuoted.amountOut <= 800_000n,
    `unexpected credit amountOut=${creditRowQuoted.amountOut}`);
  assert(creditSimCount > 0, "credit quote must exercise StrictSimulationTransport");

  const exactSession = await strictSessionFor({
    purpose: "exact-execution",
    source,
    fundingAssets: [WETH],
    simulationTransport,
    requiredEdgeIds: new Set(init.graph.map(e => e.canonicalEdgeId!)),
  });

  // 4. Enumerate [credit, swap] loop
  const mids = effectiveEnumerationMids({
    sourceBlock: BLOCK_NUMBER,
    sourceBlockHash: BLOCK_HASH,
    generation: source.generation,
    graph: { edges: init.graph },
    effectiveMids: pricing.snapshot.effectiveMids,
  });
  const scan = scanBlockStateFromResolvedMids({
    edges: init.graph,
    mids,
    sourceBlock: BLOCK_NUMBER,
    swapTouched: null,
    cfg: {
      enumerationBackend: "typescript",
      enumerationMethod: "joint-dfs",
      allowRepeatedPools: false,
      allowRepeatedTokens: false,
      deduplicateRotations: true,
      prefixPruningEnabled: false,
      hopPoolsPerPair: 0,
      hopTokensPerStep: 0,
      ethSignalPairsPerToken: 100,
      maxHops: 4,
      minSpreadBps: 1,
      maxCandidates: 100,
      budgetMs: 5000,
      pricedTokens: new Map([[WETH, { maxBorrow: 10n ** 21n }]]),
    },
  });
  assert.equal(scan.opportunities.length, 1);
  const opp = scan.opportunities[0]!;
  assert.equal(opp.seedEdges.length, 2);
  assert.equal(opp.seedEdges[0]!.canonicalEdgeId, creditEdge.canonicalEdgeId);
  assert.equal(opp.seedEdges[1]!.canonicalEdgeId, swapEdge.canonicalEdgeId);

  // 5. Plan & Solve with creditDebtBpsCandidates = [9990n]
  assert.deepEqual(exactSession.creditDebtBpsCandidates({ edges: [creditEdge] }), [9990n]);

  const runtimePrepared = await currentRuntimeCoordinator.prepare({
    graph: graphView,
    fundingTokens: [WETH],
    deadlineAtMs,
    simulationTransport,
  });
  assert.equal(runtimePrepared.status, "complete");
  assert(runtimePrepared.snapshot.funding.borrowable(WETH) > 0n, "runtime funding snapshot must provide WETH liquidity");

  const planner = new TemplatePlanner();
  planner.setGraph(opp.seedEdges);
  planner.setFlashLiquidity(runtimePrepared.snapshot.funding);
  const plans = await planner.planBlockScanFromSeedEdges(opp, [FLASH_LEND_SWAP_REPAY, FLASH_SWAP_REPAY]);
  assert(plans.length >= 1, "FLASH_LEND_SWAP_REPAY must produce a candidate plan");

  const stateBackend = {
    async forkAt() {},
    async forkAfterTx() {},
    async prepareVictimPostState() { throw new Error("unused"); },
    async applyRawTx() { throw new Error("unused"); },
    async queueHistoricalRawTransactions() { return []; },
    async snapshot() { return "0x1"; },
    async revert() {},
    async call(req: { to: string; data: string }) {
      return handleEthCall(req.to, req.data);
    },
    async send() { throw new Error("unused"); },
    async getGasUsed() { return 0n; },
    async getTokenBalance() { return 0n; },
  } as unknown as StateBackend;

  const probe: SolverProbe = {
    executor: EXECUTOR,
    async simulate(plan) {
      return { success: true, netProfit: plan.netProfit > 0n ? plan.netProfit : 1n };
    },
  };

  const resolved = await new AnvilSolver().solve(plans[0]!, stateBackend, probe, {
    strictSession: exactSession,
    signal: controller.signal,
    deadlineAtMs,
    quoteToleranceRawUnits: 0n,
  });

  assert(resolved !== null, "solver must resolve [credit(9990n), swap] opportunity");
  assert.equal(resolved.templateName, FLASH_LEND_SWAP_REPAY.name);
  assert(resolved.flashAmount > 0n);
  assert(resolved.netProfit > 0n);
});
