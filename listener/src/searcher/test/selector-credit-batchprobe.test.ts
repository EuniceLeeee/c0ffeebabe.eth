import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { JsonRpcProvider, getAddress } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  DEFAULT_SEARCHER_EXECUTOR,
  DEFAULT_SEARCHER_OWNER,
  loadBotVmRuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import {
  createLiveStartupExecutionPreflight,
  isBatchProbeCreditEdge,
  LIVE_FIXED_WETH_REFERENCE_INPUT,
  quoteLiveEffectiveDirection,
} from "../live-sql-pricing-admission.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import { sqlSelectorModules } from "../sql-edge-live-producer.js";
import { sqlDirectionId, type SqlPriceEdge } from "../sql-edge-price-index.js";
import { createSqlSelectedAuthority } from "../sql-live-selected-authority.js";
import { prepareSqlSourceStartupInputs } from "../sql-startup-price-input.js";
import { startupPriceSessions } from "../sql-startup-price-sessions.js";
import type { StrictReadyFundingAsset } from "../strict-production-runtime-session.js";
import { createStrictCentralAdapterRuntime } from "../strict-central-adapter-runtime.js";
import { createNodeFundingCache } from "../simulator/node-input-funding.js";
import { createNodeStrictSourceSimulation } from "../node-strict-source-simulation.js";
import { isSelfContainedBatchProbeCreditPlugin } from "../venues/declarative-execution.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "../venues/production-family-composition.js";

const EXECUTOR = DEFAULT_SEARCHER_EXECUTOR;
const ORIGIN = DEFAULT_SEARCHER_OWNER;
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const WSTETH = "0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0";

function makeSqlEdge(input: {
  selector: string;
  poolAddress: string;
  poolId?: string | null;
  poolNamespace?: string | null;
  tokenIn: string;
  tokenOut: string;
}): SqlPriceEdge {
  const base = {
    chainId: 1 as const,
    selector: input.selector.toLowerCase(),
    poolAddress: getAddress(input.poolAddress).toLowerCase(),
    poolId: input.poolId ? input.poolId.toLowerCase() : null,
    poolNamespace: input.poolNamespace ?? null,
    tokenIn: getAddress(input.tokenIn).toLowerCase(),
    tokenOut: getAddress(input.tokenOut).toLowerCase(),
    tokenInId: null,
    tokenOutId: null,
  };
  return Object.freeze({
    ...base,
    candidateInstanceKey: sqlDirectionId(base),
    callTarget: base.poolAddress,
  }) as SqlPriceEdge;
}

test("all 4 PASS credit families register as self-contained 0-RPC BatchProbe legs while legacy credit stays fallback", () => {
  const batchProbeSelectors = ["0x50d8cd4b", "0x4b3fd148", "0xa415bcad", "0x032d2276"];
  const legacyCreditSelectors = ["0x10259f26", "0x4b8a3529", "0xf3fef3a3"];

  for (const selector of batchProbeSelectors) {
    const mod = sqlSelectorModules.get(selector);
    assert(mod, `missing selector module ${selector}`);
    assert.equal(mod.definition.domain, "credit");
    assert.equal(
      isSelfContainedBatchProbeCreditPlugin(mod.plugin),
      true,
      `${selector} must be marked selfContainedBatchProbe`,
    );
    const adapterId = mod.plugin.manifest.ownedActionAdapterIds[0]!;
    assert.equal(
      isBatchProbeCreditEdge({ adapterId, leavesStandingPosition: true }),
      true,
      `${selector} edge must be recognized by isBatchProbeCreditEdge`,
    );
    assert.equal(
      isBatchProbeCreditEdge({ adapterId, leavesStandingPosition: false }),
      false,
    );
  }

  for (const selector of legacyCreditSelectors) {
    const mod = sqlSelectorModules.get(selector);
    assert(mod, `missing legacy selector module ${selector}`);
    assert.equal(mod.definition.domain, "credit");
    assert.equal(
      isSelfContainedBatchProbeCreditPlugin(mod.plugin),
      false,
      `${selector} uses $creditQuote and must keep legacy exact fallback`,
    );
    const adapterId = mod.plugin.manifest.ownedActionAdapterIds[0]!;
    assert.equal(
      isBatchProbeCreditEdge({ adapterId, leavesStandingPosition: true }),
      false,
    );
  }
});

function resolveMainnetRpcUrl(): string {
  const envUrl = process.env.ETH_RPC_URL?.trim() || process.env.MAINNET_RPC_URL?.trim();
  if (envUrl && envUrl.startsWith("http")) return envUrl;
  const rpcFile = process.env.SEARCHER_TEST_RPC_FILE?.trim() || "/home/eunice/ds-rpc.json";
  if (existsSync(rpcFile)) {
    try {
      const obj = JSON.parse(readFileSync(rpcFile, "utf8")) as Record<string, unknown>;
      const url = obj.MAINNET_RPC_URL ?? obj.rpcUrl ?? obj.url;
      if (typeof url === "string" && url.startsWith("http")) return url;
    } catch {
      // fall through
    }
  }
  return "http://127.0.0.1:8545";
}

test("mainnet Reth BatchProbe end-to-end: all 4 credit families quote via startup-simulation with 0 exact RPC fallback", async (t) => {
  const rpcUrl = resolveMainnetRpcUrl();
  const provider = new JsonRpcProvider(rpcUrl, 1, { staticNetwork: true });
  let latestBlock: { number: number; hash: string | null } | null = null;
  try {
    latestBlock = await Promise.race([
      provider.getBlockNumber().then((n) => provider.getBlock(Math.max(1, n - 5))),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
    ]);
  } catch {
    latestBlock = null;
  }
  if (!latestBlock?.hash) {
    t.skip("mainnet RPC unavailable");
    provider.destroy();
    return;
  }

  const abort = new AbortController();
  const scheduler = new RethTransportScheduler({ capacity: 16, producerReserved: 2 });
  let creditSimObj: ReturnType<typeof createNodeStrictSourceSimulation> | undefined;
  try {
    const source = Object.freeze({
      number: latestBlock.number,
      hash: latestBlock.hash.toLowerCase(),
      generation: 1,
    });

    // 1 DEX prefix edge (UniV3 WETH -> wstETH) + 4 real mainnet credit edges across all 4 families
    const uniV3WethWstEth = makeSqlEdge({
      selector: "0x128acb08",
      poolAddress: "0x109830a1aaad605bbf02a9dfa7b0b92ec2fb7daa",
      tokenIn: ADDR.WETH,
      tokenOut: WSTETH,
    });
    const morphoWethUsds = makeSqlEdge({
      selector: "0x50d8cd4b",
      poolAddress: "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb",
      poolId: "0x12cacbbd1c88513cce13d54927f5f1301335779353817bc5e791e71d200f2199",
      tokenIn: ADDR.WETH,
      tokenOut: "0xdc035d45d973e3ec169d2276ddab16f1e407384f",
    });
    const eulerWethUsdc = makeSqlEdge({
      selector: "0x4b3fd148",
      poolAddress: "0x797dd80692c3b2dadabce8e30c07fde5307d48a9",
      poolId: "0x000000000000000000000000d8b27cf359b7d15710a5be299af6e7bf904984c2",
      tokenIn: ADDR.WETH,
      tokenOut: USDC,
    });
    const aaveWethUsdc = makeSqlEdge({
      selector: "0xa415bcad",
      poolAddress: "0x4e033931ad43597d96d6bcc25c280717730b58b1",
      tokenIn: ADDR.WETH,
      tokenOut: USDC,
    });
    const fluidWstEthUsdc = makeSqlEdge({
      selector: "0x032d2276",
      poolAddress: "0x1982cc7b1570c2503282d0a0b41f69b3b28fdcc3",
      tokenIn: WSTETH,
      tokenOut: USDC,
    });

    const edges: readonly SqlPriceEdge[] = [
      uniV3WethWstEth,
      morphoWethUsds,
      eulerWethUsdc,
      aaveWethUsdc,
      fluidWstEthUsdc,
    ];

    const fundingFamily = catalog
      .listAll()
      .find((f) => f.plugin.manifest.domain === "funding" && f.plugin.manifest.familyId.includes("0x5c38449e"));
    assert(fundingFamily, "missing Balancer V2 flashloan funding family");
    const fundingAssets: readonly StrictReadyFundingAsset[] = [
      Object.freeze({
        familyId: fundingFamily.plugin.manifest.familyId,
        asset: ADDR.WETH.toLowerCase(),
        binding: Object.freeze({
          chainId: 1 as const,
          target: "0xba12222222228d8ba445958a75a0704d566bf2c8",
          asset: ADDR.WETH.toLowerCase(),
        }),
      }),
    ];

    const prepared = await prepareSqlSourceStartupInputs({
      edges,
      source,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      concurrency: 4,
      admitCandidateSelectors: true,
    });
    assert.equal(prepared.unavailable.length, 0, JSON.stringify(prepared.unavailable));

    const botCode = loadBotVmRuntimeCode(ORIGIN);
    const control = { signal: abort.signal, deadlineAtMs: Date.now() + 45_000 };
    const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
    creditSimObj = createNodeStrictSourceSimulation({
      identity: { source, chainId: 1, rpcUrl },
      control,
      executionGasLimit: 0x1000000,
      timeoutMs: 30_000,
      executor: EXECUTOR,
      executorRuntimeCode: botCode,
      allowExecutorCodeOverride: true,
      simulationMethod: "eth_simulateV1",
      tracePolicy: "forbid",
      fundingCache: createNodeFundingCache(),
      scheduler,
      onFatal() {},
    });

    const issueAuthority = createSqlSelectedAuthority({
      edges,
      fundingAssets,
      swapTableSha256: sha("test-swaps"),
      fundingTableSha256: sha("test-funding"),
      executionIdentity: { executor: EXECUTOR, transactionOrigin: ORIGIN },
      rpcUrl,
      scheduler,
      signal: abort.signal,
      candidateMarkets: prepared.markets,
      creditSimulator: creditSimObj.transport,
      admitCandidateSelectors: true,
    });

    const root = await issueAuthority({
      purpose: "startup-price",
      source,
      requiredEdgeIds: new Set(edges.map((e) => e.candidateInstanceKey)),
    });
    assert(root, "selected authority did not build runtimeRoot");
    const runtime = createStrictCentralAdapterRuntime({
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      generationFence: { assertCurrent() {} },
      provider: {
        getCode: (a) => provider.getCode(a, source.number),
        getStorage: (a, s) => provider.getStorage(a, s, source.number),
        call: (tx) => provider.call({ to: tx.to, data: tx.data }, source.number),
      },
      simulator: creditSimObj.transport,
    });
    const exactSession = await root.createSession({
      kind: "exact-execution",
      source,
      runtime,
      fundingAssets: [ADDR.WETH.toLowerCase()],
      requiredEdgeIds: new Set(edges.map((e) => e.candidateInstanceKey)),
    });

    const graphEdges = exactSession.edges;
    assert.equal(graphEdges.length, 5);
    const byId = new Map(graphEdges.map((e) => [e.canonicalEdgeId!, e]));

    const sessions = startupPriceSessions({
      source,
      executor: EXECUTOR,
      trials: prepared.trials,
      strict: {
        async prepareQuote() {},
        sessionFor: () => exactSession,
      },
    });

    const preflight = createLiveStartupExecutionPreflight({
      rpcUrl,
      chainId: 1n,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      executorRuntimeCode: botCode,
      scheduler,
      simRejects: new BlockScanSimRejectCache(),
    });

    let exactFallbackCalls = 0;
    const strictQuotesStub = {
      sessionFor() {
        exactFallbackCalls++;
        throw new Error("BatchProbe credit edge unexpectedly fell back to issueExact!");
      },
    } as any;

    // 1. Quote UniV3 WETH -> USDC prefix leg first so 2-hop Fluid T1 (USDC -> cbBTC) has a live prefix
    const uniEdge = byId.get(uniV3WethWstEth.candidateInstanceKey)!;
    const uniQuote = await quoteLiveEffectiveDirection({
      request: {
        edge: uniEdge,
        amountIn: LIVE_FIXED_WETH_REFERENCE_INPUT,
        reference: { amountIn: LIVE_FIXED_WETH_REFERENCE_INPUT, path: [] },
      } as any,
      source,
      maxInputPathHops: 4,
      entryTokens: undefined,
      quoteEdges: graphEdges,
      control,
      executor: EXECUTOR,
      startupExecutionPreflight: preflight,
      sessions,
      strictQuotes: strictQuotesStub,
    });
    assert.equal(uniQuote.pricingMethod, "startup-simulation");
    assert(uniQuote.amountOut > 0n);

    const uniRow = Object.freeze({
      edgeId: uniEdge.canonicalEdgeId!,
      instanceKey: uniEdge.instanceKey!,
      tokenIn: uniEdge.tokenIn.toLowerCase(),
      tokenOut: uniEdge.tokenOut.toLowerCase(),
      amountIn: uniQuote.amountIn,
      amountOut: uniQuote.amountOut,
      amountSpent: uniQuote.amountSpent,
      effectiveMid: Number(uniQuote.amountOut) / Number(uniQuote.amountIn),
      status: "quoted" as const,
      quotedAt: source,
      pricingMethod: "startup-simulation" as const,
      executionVerification: uniQuote.executionVerification,
    });

    // 2. Batch-quote all 4 credit families simultaneously through BatchProbe (eth_simulateV1)!
    const creditTargets = [
      { label: "Morpho Blue (0x50d8cd4b)", sql: morphoWethUsds, prefix: [] },
      { label: "Euler V2 (0x4b3fd148)", sql: eulerWethUsdc, prefix: [] },
      { label: "Aave V3 (0xa415bcad)", sql: aaveWethUsdc, prefix: [] },
      { label: "Fluid Vault T1 (0x032d2276)", sql: fluidWstEthUsdc, prefix: [uniRow] },
    ];

    const resultKinds: string[] = [];
    const t0 = performance.now();
    const quotes = await Promise.all(
      creditTargets.map(async (item) => {
        const edge = byId.get(item.sql.candidateInstanceKey)!;
        assert.equal(isBatchProbeCreditEdge(edge), true, `${item.label} must be BatchProbe`);
        const amountIn = item.prefix.length === 0 ? LIVE_FIXED_WETH_REFERENCE_INPUT : uniRow.amountOut;
        const q = await quoteLiveEffectiveDirection({
          request: {
            edge,
            amountIn,
            reference: { amountIn, path: item.prefix },
          } as any,
          source,
          maxInputPathHops: 4,
          entryTokens: undefined,
          quoteEdges: graphEdges,
          control,
          executor: EXECUTOR,
          steadyState: true,
          startupExecutionPreflight: preflight,
          sessions,
          strictQuotes: strictQuotesStub,
          onResultKind: (k) => resultKinds.push(k),
        });
        return { label: item.label, amountIn, amountOut: q.amountOut, pricingMethod: q.pricingMethod };
      }),
    );
    const batchMs = performance.now() - t0;

    assert.equal(exactFallbackCalls, 0, "0 exact fallback calls allowed");
    assert.deepEqual(resultKinds, ["simulated", "simulated", "simulated", "simulated"]);
    for (const q of quotes) {
      assert.equal(q.pricingMethod, "startup-simulation");
      assert(q.amountOut > 0n, `${q.label} produced 0 output`);
    }
    console.log(
      `[credit-batchprobe] 4 mainnet families quoted in ${batchMs.toFixed(1)}ms:`,
      quotes.map((q) => `${q.label}: ${q.amountIn} -> ${q.amountOut}`),
    );
  } finally {
    abort.abort();
    await creditSimObj?.closeAndDrain().catch(() => {});
    provider.destroy();
  }
});
