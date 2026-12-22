import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import test from "node:test";
import { AbiCoder, Interface, MaxUint256, hexlify, toBeHex } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { compilePlan } from "../../shared/compiler/compiler.js";
import { buildLoweredBotVmCandidates } from "../../shared/executor/botvm-execution-optimizer.js";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import {
  collectPlanAllowancePairs,
  lowerResolvedPlanToDirectScript,
  type StaticLoweringSimLog,
} from "../../shared/executor/botvm-static-lowering.js";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import "../../adapters/index.js";
import { BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import { BackrunRouteCompilerImpl } from "../backrun/backrun-route-compiler.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import {
  settleVerifiedExecution,
} from "../execution/execution-settlement.js";
import { compileClaimExitRuntimeLeg } from "../claim/claim-exit-planner.js";
import {
  EXECUTION_LEG_PURPOSE_EXEMPTIONS,
  EXECUTION_LEG_PURPOSE_POLICY,
  resolveExecutionLegOptimization,
  resolveExecutionLegOptimizationWithPolicy,
  type ExecutionLegSessionHandle,
} from "../execution/execution-leg-policy.js";
import {
  compileProductionCandidateLegs,
  ProductionCompilerWiringError,
} from "../execution/production-leg-compiler.js";
import { createNodeStrictSourceSimulation } from "../node-strict-source-simulation.js";
import { createRpcRule43CausalProbers } from "../rule4-causal-precision-replay.js";
import { createNodeFundingCache } from "../simulator/node-input-funding.js";
import { PRODUCTION_BOTVM_ADDRESS, PRODUCTION_BOTVM_OWNER } from "../production-startup-package.mjs";
import { compileSqlTrialLegs } from "../venues/selector-native-sql-trial.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import { isSelfContainedBatchProbeCreditPlugin } from "../venues/declarative-execution.js";
import { sqlExecutionDefinitionForModule } from "../venues/selector-native-credit-definition.js";
import type { SelectorNativeExecutionDefinition } from "../venues/selector-native-definition.js";
import { issueDirectSelectorSourceIdentity, readSelectorSourceIdentity } from "../venues/selector-source-identity.js";
import { sqlSelectorModules } from "../sql-edge-live-producer.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createExecutionLegSessionHandle } from "../execution/execution-leg-session.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import { buildSqlEdgeLiveProducer } from "../sql-edge-live-producer.js";
import type { SqlPriceEdge } from "../sql-edge-price-index.js";
import { createSqlSelectedAuthority } from "../sql-live-selected-authority.js";
import { prepareSqlSourceStartupInputs } from "../sql-startup-price-input.js";
import { createStrictCentralAdapterRuntime } from "../strict-central-adapter-runtime.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";
import { blockScanEdgeKey } from "../venues/blockscan-state-capability.js";
import { edgeInstanceKey } from "../venues/route-instance-identity.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "../venues/production-family-composition.js";
import { PRODUCTION_STRICT_VERIFIED_ACTORS } from "../venues/production-verified-actors.js";
import { executionBoundaryViolations } from "./execution-boundary.js";
import { inspectRuntime } from "./runtime-program-testkit.js";

const ABI = AbiCoder.defaultAbiCoder();
const EXECUTOR = "0xff09d458a414f624ad2b9d6277e8b5f0acb0d4ab";
const ORIGIN = "0xb8578b6de173c8554ff0390db5a7effa567dda3c";
const WETH = ADDR.WETH.toLowerCase();
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const FERMI_POOL = "0x0000000000000000000000000000000000fe0001";
const CURVE_POOL = "0x0000000000000000000000000000000000c00002";
const SOURCE = Object.freeze({
  number: 26_640_000,
  hash: "0x" + "ab".repeat(32),
  generation: 26_640_000,
});

function makeSqlEdge(input: {
  selector: string;
  poolAddress: string;
  tokenIn: string;
  tokenOut: string;
}): SqlPriceEdge {
  const sel = input.selector.toLowerCase();
  const pool = input.poolAddress.toLowerCase();
  const tokenIn = input.tokenIn.toLowerCase();
  const tokenOut = input.tokenOut.toLowerCase();
  const key =
    "candidate-edge:v1:" +
    createHash("sha256")
      .update(JSON.stringify(["1", sel, pool, null, null, tokenIn, null, tokenOut, null]))
      .digest("hex");
  return {
    candidateInstanceKey: key,
    chainId: 1,
    selector: sel,
    poolAddress: pool,
    poolId: null,
    poolNamespace: null,
    tokenIn,
    tokenOut,
    tokenInId: null,
    tokenOutId: null,
    observedTxCount: 100,
    firstBlock: 26_500_000,
    lastBlock: 26_640_000,
    directState: true,
    witnessTxHash: "0x" + "12".repeat(32),
    witnessBlockNumber: 26_639_999,
  } as unknown as SqlPriceEdge;
}

const ERC20_AND_POOL_IFACE = new Interface([
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function coins(uint256) view returns (address)",
  "function coins(int128) view returns (address)",
  "function exchange(int128,int128,uint256,uint256)",
  "function fermiSwapWithAllowances(address,address,int256,uint256,address) returns (uint256,uint256)",
]);

function observeLegProgram(
  programHex: string,
  poolAddress: string,
  tokenIn: string,
  initialAllowance: bigint,
) {
  const approves: bigint[] = [];
  let allowanceReads = 0;
  let balanceReads = 0;
  let coinsReads = 0;
  let swapCalls = 0;
  let walletIn = 10_000n;
  let walletOut = 0n;
  let currentAllowance = initialAllowance;

  const trace = inspectRuntime(programHex, 1_000n, {
    nativeBalance: () => 0n,
    call(c) {
      const target = c.target.toLowerCase();
      if (target === poolAddress.toLowerCase()) {
        if (c.data.startsWith("0xca89d04b")) {
          swapCalls++;
          walletIn -= 1_000n;
          walletOut += 995n;
          return ABI.encode(["uint256", "uint256"], [1_000n, 995n]);
        }
        if (c.data.startsWith("0x3df02124")) {
          swapCalls++;
          walletIn -= 1_000n;
          walletOut += 995n;
          return "0x";
        }
        const parsedPool = ERC20_AND_POOL_IFACE.parseTransaction({ data: c.data });
        if (parsedPool?.name === "coins") {
          coinsReads++;
          const idx = Number(parsedPool.args[0]);
          const coin = idx === 0 ? DAI : idx === 1 ? USDC : USDT;
          return ABI.encode(["address"], [coin]);
        }
      }
      const parsed = ERC20_AND_POOL_IFACE.parseTransaction({ data: c.data })!;
      if (parsed.name === "approve") {
        const amt = BigInt(parsed.args[1]);
        approves.push(amt);
        currentAllowance = amt;
        return toBeHex(1, 32);
      }
      if (parsed.name === "allowance") {
        allowanceReads++;
        return toBeHex(currentAllowance, 32);
      }
      if (parsed.name === "balanceOf") {
        balanceReads++;
        return toBeHex(target === tokenIn.toLowerCase() ? walletIn : walletOut, 32);
      }
      throw new Error(`unexpected runtime call ${target} ${c.data.slice(0, 10)}`);
    },
  });

  return {
    approves,
    allowanceReads,
    balanceReads,
    coinsReads,
    swapCalls,
    ensureAllowances: trace.allowances,
    endingAllowance: currentAllowance,
  };
}

async function startCurveTopologyRpcServer() {
  let coinsRpcCalls = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const reply = items.map((item: { id: unknown; method: string; params?: any[] }) => {
        if (item.method === "eth_call") {
          const tx = item.params?.[0] as { to?: string; data?: string } | undefined;
          const to = tx?.to?.toLowerCase() ?? "";
          const data = tx?.data?.toLowerCase() ?? "";
          if (to === CURVE_POOL) {
            const call = ERC20_AND_POOL_IFACE.parseTransaction({ data });
            if (call?.name === "coins") {
              coinsRpcCalls++;
              const idx = Number(call.args[0]);
              if (idx >= 3) {
                return { jsonrpc: "2.0", id: item.id, error: { code: 3, message: "execution reverted", data: "0x" } };
              }
              const coin = idx === 0 ? DAI : idx === 1 ? USDC : USDT;
              return { jsonrpc: "2.0", id: item.id, result: ABI.encode(["address"], [coin]) };
            }
          }
        }
        return { jsonrpc: "2.0", id: item.id, error: { code: -32601, message: `unexpected rpc ${item.method}` } };
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(parsed) ? reply : reply[0]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    getCoinsRpcCalls: () => coinsRpcCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("Phase A parity: BlockScan, Backrun/State-Stream, and Claim Exit produce byte-identical optimized legs (0-RPC WETH, 0-RPC USDT, Curve topology folding) while isolating QuoteProbe", async () => {
  const rpc = await startCurveTopologyRpcServer();
  const abort = new AbortController();
  const scheduler = new RethTransportScheduler({ capacity: 4, producerReserved: 1 });
  let execHandle: ExecutionLegSessionHandle | undefined;

  try {
    const fermiWethEdge = makeSqlEdge({
      selector: "0xca89d04b",
      poolAddress: FERMI_POOL,
      tokenIn: WETH,
      tokenOut: USDC,
    });
    const fermiUsdtEdge = makeSqlEdge({
      selector: "0xca89d04b",
      poolAddress: FERMI_POOL,
      tokenIn: USDT,
      tokenOut: WETH,
    });
    const curveDaiUsdcEdge = makeSqlEdge({
      selector: "0x3df02124",
      poolAddress: CURVE_POOL,
      tokenIn: DAI,
      tokenOut: USDC,
    });
    const sqlEdges = [fermiWethEdge, fermiUsdtEdge, curveDaiUsdcEdge];

    const prep = await prepareSqlSourceStartupInputs({
      edges: sqlEdges,
      source: SOURCE,
      executor: EXECUTOR,
      transactionOrigin: ORIGIN,
      signal: abort.signal,
      concurrency: 4,
    });
    // Populate trialIds just like live startup preflight does
    await prep.trials.prepareQuote?.(
      new Set(sqlEdges.map((e) => e.candidateInstanceKey)),
      SOURCE,
    );
    assert.equal(prep.trials.ids.has(fermiWethEdge.candidateInstanceKey), true, "0xca89d04b WETH is a 0-RPC direct trial edge");
    assert.equal(prep.trials.ids.has(fermiUsdtEdge.candidateInstanceKey), true, "0xca89d04b USDT is a 0-RPC direct trial edge");
    assert.equal(prep.trials.ids.has(curveDaiUsdcEdge.candidateInstanceKey), false, "0x3df02124 Curve has immutable coins() topology specs");

    const funding = catalog.listAll().find((f) => f.plugin.manifest.domain === "funding")!.plugin.manifest;
    const fundingAssets = [{
      familyId: funding.familyId,
      asset: WETH,
      binding: {
        chainId: 1 as const,
        provider: "0x0000000000000000000000000000000000000701",
        asset: WETH,
        selector: "0x01020304",
        signature: "synthetic()",
      },
    }];

    const producer = buildSqlEdgeLiveProducer({
      source: SOURCE,
      edges: sqlEdges,
      swapTableSha256: "a".repeat(64),
      fundingAssets,
      fundingTableSha256: "b".repeat(64),
      currentHead: SOURCE.number,
      materialized: prep.materialized,
      unavailable: prep.unavailable,
      trialMarkets: prep.markets,
    });
    const graphEdgeById = new Map(producer.graph.map((e) => [blockScanEdgeKey(e), e]));

    const selectedAuthority = createSqlSelectedAuthority({
      edges: sqlEdges,
      fundingAssets,
      swapTableSha256: "a".repeat(64),
      fundingTableSha256: "b".repeat(64),
      executionIdentity: { executor: EXECUTOR, transactionOrigin: ORIGIN },
      rpcUrl: rpc.url,
      scheduler,
      signal: abort.signal,
      candidateMarkets: prep.markets,
    });

    const openStrictSession = async (
      purpose: "startup-price" | "exact-execution",
      requiredEdgeIds: ReadonlySet<string>,
    ): Promise<StrictProductionRuntimeSession> => {
      const root = await selectedAuthority({
        purpose,
        source: SOURCE,
        requiredEdgeIds,
      });
      assert(root, `selectedAuthority must issue root for ${purpose}`);
      return root.createSession({
        source: SOURCE,
        kind: "exact",
        requiredEdgeIds,
        fundingAssets: [],
        runtime: createStrictCentralAdapterRuntime({
          executor: EXECUTOR,
          transactionOrigin: ORIGIN,
          provider: {
            call: async () => { throw new Error("unexpected provider call during 0-RPC leg compile"); },
            getCode: async () => { throw new Error("unexpected provider getCode during 0-RPC leg compile"); },
            getStorage: async () => { throw new Error("unexpected provider getStorage during 0-RPC leg compile"); },
          },
          verifiedActors: PRODUCTION_STRICT_VERIFIED_ACTORS,
          generationFence: { assertCurrent() {} },
        }),
      });
    };

    const allIds = new Set(sqlEdges.map((e) => e.candidateInstanceKey));

    // 1. Run Quote-Probe (`startup-price` + `prep.trials`) FIRST to verify it NEVER contaminates formal `exact-execution` caches!
    const quoteAuthoritySession = await openStrictSession("startup-price", allIds);
    const coinsAfterQuoteProbe = rpc.getCoinsRpcCalls();
    assert(coinsAfterQuoteProbe > 0, "Curve coins() topology must be fetched on first quote-probe issuance");

    const quoteTrialUsdt = prep.trials.atSource(fermiUsdtEdge.candidateInstanceKey, SOURCE);
    const quoteTrialUsdtProg = [...quoteTrialUsdt.programs.values()][0]!.program;
    const quoteAuthorityUsdtProg = quoteAuthoritySession.buildRuntimeAmountLeg({
      edge: graphEdgeById.get(fermiUsdtEdge.candidateInstanceKey)!,
      executor: EXECUTOR,
      runtimeEvidence: [],
    })!.program;
    const quoteUsdtObs = observeLegProgram(quoteTrialUsdtProg, FERMI_POOL, USDT, 0n);
    assert.deepEqual(
      quoteUsdtObs.approves,
      [0n, 1_000n, 0n],
      "Quote-Probe USDT MUST preserve bounded 3x approve(0 -> amt -> 0)",
    );
    assert(quoteUsdtObs.balanceReads >= 4, "Quote-Probe MUST retain per-leg balanceOf boundary checks");
    assert.equal(
      quoteAuthorityUsdtProg,
      quoteTrialUsdtProg,
      "startup-price selectedAuthority and startup trials must share the same quote-probe optimization policy",
    );

    // 2. Lane A — BlockScan formal `exact-execution` session
    const blockScanSession = await openStrictSession("exact-execution", allIds);
    assert.equal(
      rpc.getCoinsRpcCalls(),
      coinsAfterQuoteProbe,
      "immutable Curve coins() topology must be shared across quote-probe and exact-execution with 0 duplicate RPCs",
    );

    const blockScanPrograms = new Map<string, string>();
    for (const id of allIds) {
      const edge = graphEdgeById.get(id)!;
      const variants = blockScanSession.executionVariantIds(edge);
      // For multi-program Curve, pick the matching 3-coin variant deterministically
      const built = variants
        .map((v) =>
          blockScanSession.buildRuntimeAmountLeg({
            edge,
            executor: EXECUTOR,
            runtimeEvidence: [],
            variantId: v,
          }),
        )
        .find((x) => x !== null);
      assert(built, `BlockScan exact-execution must compile ${id}`);
      blockScanPrograms.set(id, built.program);
    }

    // 3. Lane B & C — Unified formal `ExecutionLegSessionHandle` (used by Backrun, State-Stream, Claim Exit, and Replay)
    let openExactCalls = 0;
    execHandle = createExecutionLegSessionHandle({
      source: SOURCE,
      executor: EXECUTOR,
      openExactSession: async (ids) => {
        openExactCalls++;
        return openStrictSession("exact-execution", ids);
      },
    });
    // Prewarm all 3 edges (mirroring refreshAuthority PropAMM + hot-edge prewarm)
    await execHandle.prepareEdges(allIds);
    assert.equal(openExactCalls, 1, "prewarm must coalesce into a single formal exact-execution call");
    assert.equal(execHandle.preparedCount(), 3);
    assert.equal(
      rpc.getCoinsRpcCalls(),
      coinsAfterQuoteProbe,
      "ExecutionLegSessionHandle must reuse cached immutable topology with 0 extra RPCs",
    );

    // Build Backrun / State-Stream compiler bound exclusively to ExecutionLegSession
    const overlay = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
    const rows = new Map();
    for (const [id, edge] of graphEdgeById) {
      const variants = execHandle.sessionFor(edge)!.executionVariantIds(edge);
      rows.set(id, {
        edgeId: id,
        instanceKey: edgeInstanceKey(edge),
        tokenIn: edge.tokenIn,
        tokenOut: edge.tokenOut,
        effectiveMid: 2,
        status: "quoted",
        amountIn: 10n ** 18n,
        amountOut: 2n * 10n ** 18n,
        amountSpent: 10n ** 18n,
        quotedAt: SOURCE.number,
        pricingMethod: "startup-simulation",
        variantId: variants[0],
        executionVerification: {
          status: "verified",
          source: SOURCE,
          variantId: variants[0],
          inputReference: { amountWeth: 20_000_000_000_000_000n, tokenInAmount: 10n ** 18n, hops: 0 },
        },
      });
    }
    overlay.applyPricing({
      graph: { edges: producer.graph },
      sourceBlock: SOURCE.number,
      sourceBlockHash: SOURCE.hash,
      generation: SOURCE.generation,
      effectiveMids: { source: SOURCE, complete: true, wallMs: 0, rows },
    } as unknown as BlockScanStateSnapshot);
    overlay.ensureStandbySlots([...allIds]);

    const mockFundingSession = {
      fundingLiquidityView: () => ({
        borrowable: () => 100n * 10n ** 18n,
        source: () => null,
      }),
      fundingChoices: () => [{ actionAdapterId: "mock-flash", fundingId: "mock-flash-1" }],
      buildFundingRoot: (req: { children: readonly any[] }) => req.children[0],
    } as unknown as StrictProductionRuntimeSession;

    const backrunCompiler = new BackrunRouteCompilerImpl({
      graph: overlay,
      getFundingSession: () => mockFundingSession,
      getLegSession: (edge) => execHandle!.sessionFor(edge),
      prepareLegIds: async (ids) => execHandle!.prepareEdges(ids),
      isLegPrepared: (id) => execHandle!.isPrepared(id),
      isFastLegReady: (id) => execHandle!.isPrepared(id) || prep.trials.ids.has(id),
      tokenEdgeById: new Map(overlay.tokenEdgeIndex()),
      executorAddress: EXECUTOR,
      ownerAddress: ORIGIN,
      supportedFundingTokens: [WETH],
    });

    // Verify synchronous 0-RPC hot path on prewarmed edges (0 openExactSession calls!)
    await backrunCompiler.prepareEdges([...allIds]);
    assert.equal(openExactCalls, 1, "prewarmed ExecutionLegSession edges must incur 0 prepare/authority calls");

    // Compile Backrun/State-Stream cycle legs (via compileStartupPrefixInput + compileCycleExecution)
    const backrunWethProbe = backrunCompiler.compileStartupPrefixInput(fermiWethEdge.candidateInstanceKey);
    assert(backrunWethProbe, "Backrun/State-Stream must compile WETH Fermi edge synchronously");
    const backrunWethProg = backrunWethProbe.legs.at(-1)!.program;

    // Compile Claim Exit legs via unified compileClaimExitRuntimeLeg(ExecutionLegSession)
    for (const [id, edge] of graphEdgeById) {
      const variants = execHandle.sessionFor(edge)!.executionVariantIds(edge);
      const execLeg = execHandle.sessionFor(edge)!.compileExecutionLeg({
        edge,
        executor: EXECUTOR,
        runtimeEvidence: [],
        variantId: variants[0],
      });
      assert(execLeg, `ExecutionLegSession must compile ${id}`);
      const claimLeg = compileClaimExitRuntimeLeg(execHandle.sessionFor(edge), edge, EXECUTOR);
      assert(claimLeg, `Claim Exit must compile ${id}`);
      assert.equal(
        execLeg.program,
        blockScanPrograms.get(id),
        `Backrun/State-Stream ExecutionLeg must match BlockScan exact-execution byte-for-byte (${id})`,
      );
      assert.equal(
        claimLeg.program,
        blockScanPrograms.get(id),
        `Claim Exit leg must match BlockScan exact-execution byte-for-byte (${id})`,
      );
    }
    assert.equal(
      backrunWethProg,
      blockScanPrograms.get(fermiWethEdge.candidateInstanceKey),
      "BackrunRouteCompilerImpl WETH leg must match BlockScan exact-execution byte-for-byte",
    );

    // 4. Verify actual execution bytecode optimizations on ALL 3 legs!
    const execUsdtProg = blockScanPrograms.get(fermiUsdtEdge.candidateInstanceKey)!;
    assert.notEqual(
      execUsdtProg,
      quoteTrialUsdtProg,
      "Formal execution-flow USDT leg MUST NOT fall back to quote-probe bytecode",
    );
    const execUsdtObs = observeLegProgram(execUsdtProg, FERMI_POOL, USDT, 0n);
    assert.equal(execUsdtObs.swapCalls, 1);
    assert.deepEqual(
      execUsdtObs.approves,
      [],
      "Formal execution USDT must emit ZERO raw 3x approve(0 -> amt -> 0) calls",
    );
    assert.equal(execUsdtObs.allowanceReads, 0, "Formal execution USDT must emit ZERO raw allowance() calls");
    assert.equal(
      execUsdtObs.ensureAllowances.length,
      1,
      "Formal execution USDT must emit native BotVM op4 persistentEnsureAllowance",
    );
    assert.equal(execUsdtObs.ensureAllowances[0]!.token.toLowerCase(), USDT);
    assert.equal(execUsdtObs.ensureAllowances[0]!.spender.toLowerCase(), FERMI_POOL);
    assert.equal(execUsdtObs.ensureAllowances[0]!.grant, MaxUint256);
    assert.equal(execUsdtObs.balanceReads, 0, "Formal execution must elide redundant per-leg balanceOf boundary checks");

    const execCurveProg = blockScanPrograms.get(curveDaiUsdcEdge.candidateInstanceKey)!;
    const execCurveObs = observeLegProgram(execCurveProg, CURVE_POOL, DAI, MaxUint256);
    assert.equal(execCurveObs.swapCalls, 1);
    assert.equal(execCurveObs.coinsReads, 0, "Curve coins() immutable static calls must be folded at compile time");
    assert.deepEqual(execCurveObs.approves, [], "Curve execution-flow must emit 0 raw approve() calls");
    assert.equal(execCurveObs.ensureAllowances.length, 1, "Curve execution-flow must emit native op4 ensureAllowance");
    assert.equal(execCurveObs.ensureAllowances[0]!.grant, MaxUint256);
    assert.equal(execCurveObs.balanceReads, 0, "Curve execution-flow must elide redundant per-leg balanceOf checks");

    // 5. Verify second synchronous lookup hits compiledLegCache with 0 authority calls
    const edgeWeth = graphEdgeById.get(fermiWethEdge.candidateInstanceKey)!;
    const leg1 = execHandle.sessionFor(edgeWeth)!.compileExecutionLeg({
      edge: edgeWeth,
      executor: EXECUTOR,
      runtimeEvidence: [],
    });
    const leg2 = execHandle.sessionFor(edgeWeth)!.compileExecutionLeg({
      edge: edgeWeth,
      executor: EXECUTOR,
      runtimeEvidence: [],
    });
    assert.equal(leg1, leg2, "ExecutionLegSession must hit its own isolated compiledLegCache");
    assert.equal(openExactCalls, 1);
  } finally {
    abort.abort();
    await execHandle?.close();
    await rpc.close();
  }
});

test("Phase A negative guards: resolveExecutionLegOptimization and execution-boundary AST linter reject missed wiring regressions", () => {
  // Policy single source of truth
  assert.deepEqual(
    resolveExecutionLegOptimization({ purpose: "quote-probe", isCredit: false }),
    { streamlineExactClearApproval: true },
  );
  assert.equal(resolveExecutionLegOptimization({ purpose: "quote-probe", isCredit: true }), undefined);
  assert.deepEqual(
    resolveExecutionLegOptimization({ purpose: "execution-flow", isCredit: false }),
    {
      streamlineExactClearApproval: true,
      persistentEnsureAllowance: true,
      elideEnclosingFlowBoundaryChecks: true,
    },
  );
  assert.deepEqual(
    resolveExecutionLegOptimization({ purpose: "execution-flow", isCredit: true }),
    {
      streamlineExactClearApproval: true,
      persistentEnsureAllowance: true,
    },
  );

  // Negative case 1: Backrun runtime reverting to openStageBProbeSession
  const backrunProbeLeak = executionBoundaryViolations(
    "src/searcher/runtime/backrun-victim-runtime.ts",
    `
      export async function broken(runtime: any, core: any) {
        const sim = core.createSimulator();
        const legs = await runtime.openStageBProbeSession();
        return { ...core.backrun, sim, legs };
      }
    `,
  );
  assert(
    backrunProbeLeak.some((v) => v.includes("openStageBProbeSession")),
    `must catch openStageBProbeSession in backrun-victim-runtime: ${backrunProbeLeak.join("; ")}`,
  );
  assert(
    backrunProbeLeak.some((v) => v.includes("missing shared execution call openExecutionLegSession")),
    `must require openExecutionLegSession in backrun-victim-runtime: ${backrunProbeLeak.join("; ")}`,
  );

  // Negative case 2: Hand-assembling optimization flags outside execution-leg-policy.ts
  const handAssembledOpt = executionBoundaryViolations(
    "src/searcher/sql-live-selected-authority.ts",
    `
      export function broken() {
        return {
          streamlineExactClearApproval: true,
          persistentEnsureAllowance: true,
          elideEnclosingFlowBoundaryChecks: true,
        };
      }
    `,
  );
  assert(
    handAssembledOpt.some((v) => v.includes("persistentEnsureAllowance")),
    `must forbid hand-assembled optimization flags: ${handAssembledOpt.join("; ")}`,
  );
  assert(
    handAssembledOpt.some((v) => v.includes("missing shared execution call resolveExecutionLegOptimization")),
    `must require resolveExecutionLegOptimization: ${handAssembledOpt.join("; ")}`,
  );

  // Negative case 3: Forging brandExecutionLegSession outside execution-leg-session.ts
  const forgedBrand = executionBoundaryViolations(
    "src/searcher/runtime/live-blockscan-runtime.ts",
    `
      import { brandExecutionLegSession } from "../execution/execution-leg-policy.js";
      export function forge(s: any) { return brandExecutionLegSession(s); }
    `,
  );
  assert(
    forgedBrand.some((v) => v.includes("brandExecutionLegSession")),
    `must forbid forging brandExecutionLegSession outside execution-leg-session.ts: ${forgedBrand.join("; ")}`,
  );

  // Negative case 4: Claim exit planner reverting to unbranded buildRuntimeAmountLeg
  const claimLeak = executionBoundaryViolations(
    "src/searcher/claim/claim-exit-planner.ts",
    `
      export function compileClaimExitRuntimeLeg(session: any, edge: any, executor: string) {
        return session.buildRuntimeAmountLeg({ edge, executor, runtimeEvidence: [] });
      }
    `,
  );
  assert(
    claimLeak.some((v) => v.includes("buildRuntimeAmountLeg")),
    `must forbid buildRuntimeAmountLeg in claim-exit-planner.ts: ${claimLeak.join("; ")}`,
  );
  assert(
    claimLeak.some((v) => v.includes("missing shared execution call compileExecutionLeg")),
    `must require compileExecutionLeg in claim-exit-planner.ts: ${claimLeak.join("; ")}`,
  );

  // Negative case 5: Claim candidate source bypassing runFinalSimWithLowering / settleVerifiedExecution
  const claimSettlementLeak = executionBoundaryViolations(
    "src/searcher/claim/claim-candidate-source.ts",
    `
      export async function evaluateClaimOpportunities(input: any) {
        return input.simulator.simulate(input.plan);
      }
    `,
  );
  assert(
    claimSettlementLeak.some((v) => v.includes("missing shared execution call runFinalSimWithLowering")),
    `must require runFinalSimWithLowering in claim-candidate-source.ts: ${claimSettlementLeak.join("; ")}`,
  );
  assert(
    claimSettlementLeak.some((v) => v.includes("missing shared execution call settleVerifiedExecution")),
    `must require settleVerifiedExecution in claim-candidate-source.ts: ${claimSettlementLeak.join("; ")}`,
  );
});

test("Phase B: BotVM Tier-1 static lowering natively lowers runtime-claim-exit-flow (0-hop, 1-hop, 2-hop, including Victim prefix mode) with atomic 0x08 conservation guard and unified settlement", async () => {
  const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const padTopic = (addr: string) => "0x" + addr.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const transferLog = (token: string, from: string, to: string, amount: bigint): StaticLoweringSimLog => ({
    address: token,
    topics: [TRANSFER_TOPIC, padTopic(from), padTopic(to)],
    data: toBeHex(amount, 32),
  });

  const claimPair = "0x0000000000000000000000000000000000c10001";
  const hopPool1 = "0x0000000000000000000000000000000000c10002";
  const hopPool2 = "0x0000000000000000000000000000000000c10003";
  const skimIface = new Interface(["function skim(address)"]);
  const swapIface = new Interface(["function swapExact(uint256)"]);

  // Build real RuntimeAmountProgram v1 for claim (0-in -> skim) and exit swap legs (op4 allowance + CALL)
  const claimProgHex = hexlify(
    new RuntimeAmountProgram()
      .call(claimPair, skimIface.encodeFunctionData("skim", [EXECUTOR]))
      .bytes(),
  );
  const buildExitLegHex = (tokenIn: string, pool: string) =>
    hexlify(
      new RuntimeAmountProgram()
        .allowance(tokenIn, pool, 0, MaxUint256)
        .call(pool, swapIface.encodeFunctionData("swapExact", [0n]), { patches: [{ offset: 4, reg: 0 }] })
        .bytes(),
    );

  const exitLeg1Hex = buildExitLegHex(DAI, hopPool1);
  const exitLeg2Hex = buildExitLegHex(USDC, hopPool2);
  const botV3Code = loadBotVmRuntimeCode(ORIGIN).code;
  const preBalance = 500_000_000_000_000_000n;

  // Case 1: 0-hop Claim (DAI -> DAI) with allowTier2CallTree: false (Victim-prefix Backrun mode!)
  {
    const root = {
      adapterId: "runtime-claim-exit-flow",
      target: EXECUTOR,
      tokenIn: DAI,
      tokenOut: DAI,
      amount: 0n,
      params: {
        claimProgram: claimProgHex,
        exitLegs: JSON.stringify([]),
        minimumReturn: 1_000n,
        quoteToleranceRawUnits: 0n,
      },
      children: [],
    };
    const origScript = compilePlan(root, EXECUTOR);
    const logs = [transferLog(DAI, claimPair, EXECUTOR, 50_000n)];

    // Fail-closed without preProfitTokenBalance
    assert.equal(
      lowerResolvedPlanToDirectScript({
        root,
        compiledRootScript: origScript,
        executor: EXECUTOR,
        netProfit: 50_000n,
        logs,
      }),
      null,
      "Claim lowering MUST fail closed when preProfitTokenBalance is missing",
    );

    const candidates = await buildLoweredBotVmCandidates({
      root,
      compiledRootScript: origScript,
      executor: EXECUTOR,
      netProfit: 50_000n,
      logs,
      preProfitTokenBalance: preBalance,
      effectiveExecutorCode: botV3Code,
      allowTier2CallTree: false,
    });
    assert(candidates.length >= 1, "0-hop Claim must produce >= 1 lowered candidate even with Victim prefix (allowTier2CallTree=false)");
    assert(candidates[0]!.script.length < origScript.length, "0-hop lowered script must be smaller than unlowered 0x0e wrapper");
    // Trailing opcode MUST be 0x08 ASSERT_BALANCE_GTE(DAI, preBalance + minimumReturn)
    const s = candidates[0]!.script;
    assert.equal(s[s.length - 53], 0x08, "lowered Claim script must terminate with atomic 0x08 ASSERT_BALANCE_GTE");
  }

  // Case 2: 1-hop Claim + Exit (DAI -> WETH) with warm allowance omission
  {
    const root = {
      adapterId: "runtime-claim-exit-flow",
      target: EXECUTOR,
      tokenIn: DAI,
      tokenOut: WETH,
      amount: 0n,
      params: {
        claimProgram: claimProgHex,
        exitLegs: JSON.stringify([{ tokenIn: DAI, tokenOut: WETH, program: exitLeg1Hex }]),
        minimumReturn: 9_000n,
        quoteToleranceRawUnits: 0n,
      },
      children: [],
    };
    const origScript = compilePlan(root, EXECUTOR);
    const allowances = collectPlanAllowancePairs(root);
    assert.equal(allowances.length, 1, "collectPlanAllowancePairs must discover op4 allowances inside Claim exitLegs");
    assert.equal(allowances[0]!.token, DAI);
    assert.equal(allowances[0]!.spender, hopPool1);

    const logs = [
      transferLog(DAI, claimPair, EXECUTOR, 50_000n),
      transferLog(DAI, EXECUTOR, hopPool1, 50_000n),
      transferLog(WETH, hopPool1, EXECUTOR, 10_000n),
    ];
    const lowered = lowerResolvedPlanToDirectScript({
      root,
      compiledRootScript: origScript,
      executor: EXECUTOR,
      netProfit: 10_000n,
      logs,
      warmAllowances: new Set([`${DAI}:${hopPool1}`]),
      preProfitTokenBalance: preBalance,
    });
    assert(lowered, "1-hop Claim + Exit must lower cleanly");
    assert.equal(lowered.loweredLegs, 2);
    assert.equal(lowered.fallbackLegs, 0);
    assert.equal(lowered.omittedAllowances, 1, "warm MaxUint256 allowance on Claim exit leg must be omitted");
    assert(lowered.script.length < origScript.length);
    assert.equal(lowered.script[lowered.script.length - 53], 0x08);
  }

  // Case 3: 2-hop Claim + Exit (DAI -> USDC -> WETH) with allowTier2CallTree: false
  let lowered2HopCalldata = "";
  {
    const root = {
      adapterId: "runtime-claim-exit-flow",
      target: EXECUTOR,
      tokenIn: DAI,
      tokenOut: WETH,
      amount: 0n,
      params: {
        claimProgram: claimProgHex,
        exitLegs: JSON.stringify([
          { tokenIn: DAI, tokenOut: USDC, program: exitLeg1Hex },
          { tokenIn: USDC, tokenOut: WETH, program: exitLeg2Hex },
        ]),
        minimumReturn: 19_000n,
        quoteToleranceRawUnits: 0n,
      },
      children: [],
    };
    const origScript = compilePlan(root, EXECUTOR);
    const logs = [
      transferLog(DAI, claimPair, EXECUTOR, 50_000n),
      transferLog(DAI, EXECUTOR, hopPool1, 50_000n),
      transferLog(USDC, hopPool1, EXECUTOR, 49_500n),
      transferLog(USDC, EXECUTOR, hopPool2, 49_500n),
      transferLog(WETH, hopPool2, EXECUTOR, 20_000n),
    ];
    const candidates = await buildLoweredBotVmCandidates({
      root,
      compiledRootScript: origScript,
      executor: EXECUTOR,
      netProfit: 20_000n,
      logs,
      warmAllowances: new Set([`${DAI}:${hopPool1}`, `${USDC}:${hopPool2}`]),
      preProfitTokenBalance: preBalance,
      effectiveExecutorCode: botV3Code,
      allowTier2CallTree: false,
    });
    assert(candidates.length >= 1, "2-hop Claim + Exit must produce lowered candidate with Victim prefix");
    assert(candidates[0]!.script.length < origScript.length);
    lowered2HopCalldata = candidates[0]!.executeCalldataHex;
  }

  // Case 4: Unified settlement enforces walletFloorWei and selects optimal WETH payment mode on real lowered Claim calldata
  const thinSettlement = settleVerifiedExecution({
    profitToken: WETH,
    rawSwapGasUsed: 182_066n,
    nextBaseFee: 168_254_340n,
    grossProfitWeth: 138_977_657_633_002n,
    simulatedProfitWeth: 138_977_657_633_002n,
    minNetProfitWei: 1_000_000_000_000n,
    bribeBps: 9_900n,
    walletBalance: 500_000_000_000_000_000n,
    walletFloorWei: 100_000_000_000_000_000n,
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: lowered2HopCalldata,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    allowPriorityFeeAutoSelect: true,
    useRawEntry: true,
  });
  assert(thinSettlement, "unified settlement must admit profitable thin WETH trade");
  assert.equal(thinSettlement.bribeMode, "gas-priority-fee");

  // Breaching walletFloorWei MUST be rejected fail-closed
  const floorBlocked = settleVerifiedExecution({
    profitToken: WETH,
    rawSwapGasUsed: 147_000n,
    nextBaseFee: 100_000_000n,
    grossProfitWeth: 144_000_000_000_000n,
    simulatedProfitWeth: 144_000_000_000_000n,
    minNetProfitWei: 1_000_000_000_000n,
    bribeBps: 9_900n,
    walletBalance: 50_000_000_000_000_000n,
    walletFloorWei: 100_000_000_000_000_000n,
    preWethBalance: 1_000_000_000_000_000n,
    executeCalldataHex: lowered2HopCalldata,
    nativeSweepSupported: true,
    fastV3SweepSupported: true,
    allowPriorityFeeAutoSelect: true,
    useRawEntry: true,
  });
  assert.equal(floorBlocked, null, "unified settlement MUST fail closed when wallet balance < floor");
});

test("C01 + C03: purpose-sealed compilation separates quote-probe from execution-flow/acceptance-program-verify, propagates a single shared policy switch, and rejects widening/bypass", () => {
  // 1) Paired adjacent-purpose policy matrix (C01)
  const quoteNonCredit = resolveExecutionLegOptimization({ purpose: "quote-probe", isCredit: false });
  const quoteCredit = resolveExecutionLegOptimization({ purpose: "quote-probe", isCredit: true });
  const flowNonCredit = resolveExecutionLegOptimization({ purpose: "execution-flow", isCredit: false });
  const flowCredit = resolveExecutionLegOptimization({ purpose: "execution-flow", isCredit: true });
  const gate3NonCredit = resolveExecutionLegOptimization({ purpose: "acceptance-program-verify", isCredit: false });
  const gate3Credit = resolveExecutionLegOptimization({ purpose: "acceptance-program-verify", isCredit: true });

  assert.equal(quoteNonCredit?.persistentEnsureAllowance, undefined, "quote-probe must never enable persistentEnsureAllowance");
  assert.equal(quoteNonCredit?.elideEnclosingFlowBoundaryChecks, undefined, "quote-probe must never elide boundary checks");
  assert.equal(quoteCredit, undefined, "credit quote-probe must remain unoptimized");
  assert.deepEqual(gate3NonCredit, flowNonCredit, "acceptance-program-verify must match execution-flow identically");
  assert.deepEqual(gate3Credit, flowCredit, "credit acceptance-program-verify must match credit execution-flow identically");
  assert.equal(flowCredit?.elideEnclosingFlowBoundaryChecks, undefined, "credit execution-flow must preserve boundary checks");

  // Unknown purpose and caller skip/exemption switches must fail closed (C01/D01)
  assert.throws(
    () => resolveExecutionLegOptimization({ purpose: "wildcard-bypass" as any, isCredit: false }),
    /unknown execution leg purpose/i,
  );
  assert.throws(
    () => resolveExecutionLegOptimization({ purpose: "execution-flow", isCredit: false, skip: true } as any),
    /forbidden/i,
  );

  // Module-owned exemptions are strictly fixed by purpose (never file path, protocol, or wildcard)
  assert.ok(EXECUTION_LEG_PURPOSE_EXEMPTIONS.length >= 2);
  for (const ex of EXECUTION_LEG_PURPOSE_EXEMPTIONS) {
    assert.ok(ex.pairedTestIds.length > 0, `exemption for ${ex.purpose} must declare paired test IDs`);
    assert.ok(!ex.rationale.includes("*"), "exemptions must not use wildcards");
  }

  // 2) Real 0-RPC USDT edge compiled via compileSqlTrialLegs across quote-probe vs acceptance-program-verify vs execution-flow
  const fermiDef = sqlSelectorModules.get("0xca89d04b")!.definition;
  const fermiUsdtEdge = makeSqlEdge({
    selector: "0xca89d04b",
    poolAddress: FERMI_POOL,
    tokenIn: USDT,
    tokenOut: WETH,
  });
  const directId = issueDirectSelectorSourceIdentity({
    definition: fermiDef,
    edge: fermiUsdtEdge,
    source: SOURCE,
  });
  assert.equal(directId.matches.length, 1, "0xca89d04b USDT must issue 0-RPC direct identity");
  const baseTrialArgs = {
    definition: fermiDef,
    edge: fermiUsdtEdge,
    source: SOURCE,
    executor: EXECUTOR,
    transactionOrigin: ORIGIN,
    sourceIdentity: directId.matches[0]!,
    ignoreBindingCache: true,
  };
  const quoteTrial = compileSqlTrialLegs({ ...baseTrialArgs, purpose: "quote-probe" });
  const gate3Trial = compileSqlTrialLegs({ ...baseTrialArgs, purpose: "acceptance-program-verify" });
  const flowTrial = compileSqlTrialLegs({ ...baseTrialArgs, purpose: "execution-flow" });

  assert.equal(quoteTrial.complete, true);
  assert.equal(gate3Trial.complete, true);
  assert.equal(flowTrial.complete, true);
  assert.equal(
    gate3Trial.legs[0]!.leg.program,
    flowTrial.legs[0]!.leg.program,
    "C01/C03: acceptance-program-verify and execution-flow must compile byte-identical programs",
  );
  assert.notEqual(
    quoteTrial.legs[0]!.leg.program,
    flowTrial.legs[0]!.leg.program,
    "C01: quote-probe must preserve standalone checks omitted by execution-flow",
  );
  const quoteObs = observeLegProgram(quoteTrial.legs[0]!.leg.program, FERMI_POOL, USDT, 0n);
  const gate3Obs = observeLegProgram(gate3Trial.legs[0]!.leg.program, FERMI_POOL, USDT, 0n);
  assert.deepEqual(quoteObs.approves, [0n, 1_000n, 0n], "C01: quote-probe USDT preserves bounded 3x approve");
  assert(quoteObs.balanceReads >= 4, "C01: quote-probe preserves per-leg balance checks");
  assert.equal(gate3Obs.ensureAllowances.length, 1, "C01: acceptance-program-verify uses persistent ensureAllowance");

  // Negative compileSqlTrialLegs guards: undefined liveOptimization, unknown purpose, caller skip switch
  const undefOpt = compileSqlTrialLegs({ ...baseTrialArgs, liveOptimization: undefined });
  assert.equal(undefOpt.complete, false, "explicit liveOptimization: undefined must fail closed");
  const badPurpose = compileSqlTrialLegs({ ...baseTrialArgs, purpose: "unknown-mode" as any });
  assert.equal(badPurpose.complete, false, "unknown purpose must fail closed");
  const callerSkip = compileSqlTrialLegs({ ...baseTrialArgs, purpose: "acceptance-program-verify", skip: true } as any);
  assert.equal(callerSkip.complete, false, "caller skip flag must fail closed");

  // 3) C03: Switching ONE shared optimization in the policy table propagates to execution-flow & acceptance-program-verify
  // simultaneously while quote-probe remains isolated; widening enclosing-flow elision onto quote-probe MUST throw!
  const toggledRule = Object.freeze({
    ...EXECUTION_LEG_PURPOSE_POLICY["execution-flow"],
    persistentEnsureAllowanceNonCredit: false,
  });
  const toggledPolicy = Object.freeze({
    ...EXECUTION_LEG_PURPOSE_POLICY,
    "execution-flow": toggledRule,
    "acceptance-program-verify": Object.freeze({ ...toggledRule, purpose: "acceptance-program-verify" as const }),
  });
  const switchedFlow = resolveExecutionLegOptimizationWithPolicy(toggledPolicy, { purpose: "execution-flow", isCredit: false });
  const switchedGate3 = resolveExecutionLegOptimizationWithPolicy(toggledPolicy, { purpose: "acceptance-program-verify", isCredit: false });
  const untouchedQuote = resolveExecutionLegOptimizationWithPolicy(toggledPolicy, { purpose: "quote-probe", isCredit: false });
  assert.equal(switchedFlow?.persistentEnsureAllowance, undefined);
  assert.deepEqual(switchedGate3, switchedFlow, "C03: single shared policy change propagates identically to Gate 3 & execution-flow");
  assert.deepEqual(untouchedQuote, quoteNonCredit, "C03: quote-probe remains unaffected and protected");

  // Deliberate disconnect: widening elideEnclosingFlowBoundaryChecks to quote-probe MUST be rejected!
  const widenedQuotePolicy = Object.freeze({
    ...EXECUTION_LEG_PURPOSE_POLICY,
    "quote-probe": Object.freeze({
      ...EXECUTION_LEG_PURPOSE_POLICY["quote-probe"],
      elideEnclosingFlowBoundaryChecksNonCredit: true,
    }),
  });
  assert.throws(
    () => resolveExecutionLegOptimizationWithPolicy(widenedQuotePolicy, { purpose: "quote-probe", isCredit: false }),
    /quote-probe purpose may never enable/i,
    "C03: widening enclosing-flow elision onto quote-probe must fail",
  );

  // Deliberate disconnect on one real Gate 3 call site in protocol-acceptance-test.ts -> fails, restored -> passes!
  const acceptancePath = resolve(import.meta.dirname, "protocol-acceptance-test.ts");
  const acceptanceSrc = readFileSync(acceptancePath, "utf8");
  assert.deepEqual(executionBoundaryViolations("src/searcher/test/protocol-acceptance-test.ts", acceptanceSrc), []);
  const mutatedOneGate3 = acceptanceSrc.replace(
    'purpose: "acceptance-program-verify",',
    "liveOptimization: undefined,",
  );
  assert.notEqual(mutatedOneGate3, acceptanceSrc);
  const gate3Violations = executionBoundaryViolations(
    "src/searcher/test/protocol-acceptance-test.ts",
    mutatedOneGate3,
  );
  assert.ok(
    gate3Violations.length > 0,
    "C03: weakening ONE Gate 3 compileSqlTrialLegs call to liveOptimization: undefined must be caught",
  );
});

test("INHERIT_QUOTE: unified compiler covers all 5 Credit families offline, enforces centralized purpose policy, and blocks AST bypasses", async () => {
  const fixturePath = resolve(import.meta.dirname, "fixtures/credit-rule43-anchor-rpc.json");
  const fix = JSON.parse(readFileSync(fixturePath, "utf8")) as {
    readonly anchorBlock: number;
    readonly parentBlock: number;
    readonly parentHash: string;
    readonly timestamp: string;
    readonly baseFeePerGas: string;
    readonly edges: Record<string, SqlPriceEdge>;
    readonly responses: Record<string, unknown>;
  };

  const RECORDER_SENTINEL = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const EXECUTOR_SENTINEL = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  let fixtureExecutor: string | null = null;
  for (const k of Object.keys(fix.responses)) {
    const [m, p] = JSON.parse(k) as [string, readonly unknown[]];
    if (m === "eth_simulateV1" || m === "debug_traceCall") {
      const ov = m === "eth_simulateV1"
        ? (p[0] as { blockStateCalls?: Array<{ stateOverrides?: Record<string, { code?: string }> }> })?.blockStateCalls?.[0]?.stateOverrides
        : (p[2] as { stateOverrides?: Record<string, { code?: string }> } | undefined)?.stateOverrides;
      if (ov && typeof ov === "object") {
        for (const [addr, val] of Object.entries(ov)) {
          if (typeof val?.code === "string" && val.code.length > 20_000) {
            fixtureExecutor = addr.toLowerCase();
            break;
          }
        }
      }
    }
    if (fixtureExecutor) break;
  }
  const activeExecutor = fixtureExecutor ?? PRODUCTION_BOTVM_ADDRESS.toLowerCase();
  const testExecutor = fixtureExecutor ?? PRODUCTION_BOTVM_ADDRESS;
  const normalizeRpc = (method: string, params: readonly unknown[], knownExecutor: string | null) => {
    let recorder: string | null = null;
    if (method === "eth_simulateV1" || method === "debug_traceCall") {
      const p0 = params[0] as { blockStateCalls?: Array<{ stateOverrides?: Record<string, { code?: string }> }> };
      const p2 = params[2] as { stateOverrides?: Record<string, { code?: string }> } | undefined;
      const ov = method === "eth_simulateV1" ? p0?.blockStateCalls?.[0]?.stateOverrides : p2?.stateOverrides;
      if (ov && typeof ov === "object") {
        for (const [addr, val] of Object.entries(ov)) {
          if (typeof val?.code === "string" && val.code.startsWith("0x3373")) {
            recorder = addr.toLowerCase();
            break;
          }
        }
      }
    }
    const cloned = structuredClone(params) as any[];
    if (method === "eth_simulateV1" || method === "debug_traceCall") {
      const ov = method === "eth_simulateV1" ? cloned[0]?.blockStateCalls?.[0]?.stateOverrides : cloned[2]?.stateOverrides;
      if (ov && typeof ov === "object") {
        for (const [addr, val] of Object.entries(ov) as Array<[string, { code?: string; stateDiff?: Record<string, string> }]>) {
          if (recorder && val?.stateDiff) {
            for (const k of Object.keys(val.stateDiff)) val.stateDiff[k] = "0x__DIAG_KEY__";
          }
          if (knownExecutor && addr.toLowerCase() === knownExecutor && typeof val?.code === "string") {
            val.code = "0x__EXECUTOR_CODE__";
          }
        }
      }
    }
    let key = JSON.stringify([method, cloned]);
    if (recorder) key = key.replace(new RegExp(recorder.slice(2), "gi"), RECORDER_SENTINEL);
    if (knownExecutor) key = key.replace(new RegExp(knownExecutor.slice(2), "gi"), EXECUTOR_SENTINEL);
    return { key, recorder };
  };

  const normalizedResponses = new Map<string, { readonly value: unknown; readonly recorder: string | null }>();
  for (const [k, v] of Object.entries(fix.responses)) {
    const [m, p] = JSON.parse(k) as [string, readonly unknown[]];
    const { key, recorder } = normalizeRpc(m, p, fixtureExecutor);
    normalizedResponses.set(key, { value: v, recorder });
  }

  const offlineRpc = async (method: string, params: readonly unknown[]): Promise<unknown> => {
    const { key, recorder } = normalizeRpc(method, params, activeExecutor);
    const hit = normalizedResponses.get(key);
    if (hit) {
      let serialized = JSON.stringify(hit.value);
      if (hit.recorder && recorder && hit.recorder !== recorder) {
        serialized = serialized.replace(new RegExp(hit.recorder.slice(2), "gi"), recorder.slice(2));
      }
      if (fixtureExecutor && fixtureExecutor !== activeExecutor) {
        serialized = serialized.replace(new RegExp(fixtureExecutor.slice(2), "gi"), activeExecutor.slice(2));
      }
      return JSON.parse(serialized);
    }
    const tag = params[1] as { blockHash?: string } | undefined;
    if (method === "eth_getCode" && typeof params[0] === "string" && tag?.blockHash === fix.parentHash) {
      return "0x";
    }
    throw new Error(`Missing offline RPC mock in INHERIT_QUOTE: ${key.slice(0, 240)}`);
  };

  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("INHERIT_QUOTE forbids live network fetch");
  };

  const defs = new Map<string, SelectorNativeExecutionDefinition>();
  for (const sel of Object.keys(fix.edges)) {
    const mod = sqlSelectorModules.get(sel)!;
    assert.ok(mod, `missing registered module for ${sel}`);
    defs.set(
      sel,
      mod.definition.domain === "credit"
        ? sqlExecutionDefinitionForModule(mod.definition)
        : (mod.definition as SelectorNativeExecutionDefinition),
    );
  }

  const resolveOfflineIdentity = async (
    definition: SelectorNativeExecutionDefinition,
    edge: SqlPriceEdge,
    source: CanonicalSource,
    pinnedBlockHash?: string,
  ) => {
    if (!definition.directState || sqlSelectorModules.get(edge.selector.toLowerCase())?.definition.domain === "credit") {
      return undefined;
    }
    const coords = {
      chainId: 1 as const,
      selector: edge.selector.toLowerCase(),
      poolAddress: edge.poolAddress.toLowerCase(),
      ...(edge.poolId === null ? {} : { poolId: edge.poolId }),
      ...(edge.poolNamespace === null ? {} : { poolNamespace: edge.poolNamespace }),
      tokenIn: edge.tokenIn.toLowerCase(),
      ...(edge.tokenInId === null ? {} : { tokenInId: edge.tokenInId }),
      tokenOut: edge.tokenOut.toLowerCase(),
      ...(edge.tokenOutId === null ? {} : { tokenOutId: edge.tokenOutId }),
      ...(edge.hookData ? { hookData: edge.hookData } : {}),
    };
    if (definition.programs.some((p) => p.type === "independentIdentity")) {
      const rRef = { blockHash: pinnedBlockHash ?? fix.parentHash, requireCanonical: true };
      const rpcId = await readSelectorSourceIdentity({
        definition,
        edge: coords,
        source,
        readRequests: async (reqs) =>
          Promise.all(
            reqs.map(async (r) => {
              try {
                const raw =
                  r.kind === "eth-call"
                    ? await offlineRpc("eth_call", [{ to: r.to, data: r.data }, rRef])
                    : r.kind === "get-storage"
                      ? await offlineRpc("eth_getStorageAt", [r.address, r.slot, rRef])
                      : await offlineRpc("eth_getCode", [r.address, rRef]);
                return {
                  id: r.id,
                  ok: true as const,
                  source,
                  completion: "returned" as const,
                  data: String(raw).toLowerCase(),
                  provenance: { kind: "anvil-fork-rpc" as const, fingerprint: source.hash },
                };
              } catch {
                if (r.kind !== "eth-call") throw new Error("non-call identity read failed offline");
                return {
                  id: r.id,
                  ok: true as const,
                  source,
                  completion: "reverted-as-declared" as const,
                  data: "0x",
                  provenance: { kind: "anvil-fork-rpc" as const, fingerprint: source.hash },
                };
              }
            }),
          ),
      });
      if (rpcId.matches[0]) return rpcId.matches[0];
    }
    return issueDirectSelectorSourceIdentity({ definition, edge: coords, source }).matches[0];
  };

  const preSource: CanonicalSource = { number: fix.parentBlock, hash: fix.parentHash, generation: 1 };
  const ref = { blockHash: fix.parentHash, requireCanonical: true };
  const fundingCache = createNodeFundingCache();
  const sim = createNodeStrictSourceSimulation({
    identity: { source: preSource, chainId: 1, rpcUrl: "http://127.0.0.1:1" },
    executionGasLimit: 0x1000000,
    timeoutMs: 30_000,
    executor: testExecutor,
    executorRuntimeCode: loadBotVmRuntimeCode(PRODUCTION_BOTVM_OWNER),
    allowExecutorCodeOverride: true,
    simulationMethod: "eth_simulateV1",
    tracePolicy: "allow",
    fundingCache,
    rpcSend: offlineRpc,
    onFatal() {},
  });

  try {
    let batchedCredit = 0;
    let exactCredit = 0;
    for (const [sel, edge] of Object.entries(fix.edges)) {
      const mod = sqlSelectorModules.get(sel)!;
      const isCredit = mod.definition.domain === "credit";
      const compiled = await compileProductionCandidateLegs({
        purpose: "quote-probe",
        edge,
        source: preSource,
        amountIn: sel === "0xf3fef3a3" ? 250_000_000n : 100_000_000n,
        executor: testExecutor,
        transactionOrigin: PRODUCTION_BOTVM_OWNER,
        selectorDefinitions: defs,
        pinnedBlockHash: fix.parentHash,
        resolveIdentity: resolveOfflineIdentity,
        readCall: (to, data) => offlineRpc("eth_call", [{ to, data }, ref]).then(String),
        readCode: (addr) => offlineRpc("eth_getCode", [addr, ref]).then(String),
        readStorage: (addr, slot) => offlineRpc("eth_getStorageAt", [addr, slot, ref]).then(String),
        simulationTransport: sim.transport,
      });
      assert.ok(compiled.legs.length >= 1, `${sel} must compile >=1 leg offline: ${compiled.issues.join("; ")}`);
      assert.ok(compiled.legs[0]!.leg.program.startsWith("0x01"), `${sel} must emit valid BotVM program`);
      if (isCredit) {
        if (isSelfContainedBatchProbeCreditPlugin(mod.plugin)) {
          batchedCredit++;
          assert.equal(compiled.isBatchProbeCredit, true);
        } else {
          exactCredit++;
          assert.equal(compiled.isBatchProbeCredit, false);
          assert.equal(typeof compiled.quoteExactCreditAtPrefixState, "function");
          const exactOut = await compiled.quoteExactCreditAtPrefixState!({
            prefixCalls: [],
            lockedBlockOverrides: {
              number: `0x${fix.anchorBlock.toString(16)}`,
              time: fix.timestamp,
              baseFeePerGas: fix.baseFeePerGas,
              gasLimit: "0x10000000",
            },
            parentBlockHash: fix.parentHash,
            fundingCache,
            rpcSend: offlineRpc,
          });
          assert.equal(exactOut.kind, "quoted");
          if (exactOut.kind === "quoted") assert.ok(exactOut.amountOut > 0n);
        }
      }
    }
    assert.equal(batchedCredit, 4, "must cover all 4 BatchProbe Credit families");
    assert.equal(exactCredit, 1, "must cover exact-quote ($creditQuote) Comet family");

    // G04: unregistered selector must fail fast with ProductionCompilerWiringError
    const rogueEdge = makeSqlEdge({
      selector: "0xdeadbeef",
      poolAddress: FERMI_POOL,
      tokenIn: USDC,
      tokenOut: WETH,
    });
    await assert.rejects(
      () =>
        compileProductionCandidateLegs({
          purpose: "quote-probe",
          edge: rogueEdge,
          source: preSource,
          executor: PRODUCTION_BOTVM_ADDRESS,
          transactionOrigin: PRODUCTION_BOTVM_OWNER,
          selectorDefinitions: new Map(),
        }),
      (err) => err instanceof ProductionCompilerWiringError,
      "G04: unregistered selector must throw ProductionCompilerWiringError",
    );

    // G03: untouched tx_k receipt must classify strictly as not_touched (never suppressed)
    const swapEdge = fix.edges["0x022c0d9f"]!;
    const targetAddress = `0x${"6".repeat(40)}`;
    const missedTxHash = `0x${"a".repeat(64)}`;
    const missedTx = {
      hash: missedTxHash,
      blockNumber: fix.anchorBlock,
      transactionIndex: 0,
      nonce: 0,
      from: `0x${"1".repeat(40)}`,
      to: `0x${"2".repeat(40)}`,
      data: "0x",
      value: "0x0",
    };
    const missedReceipt = {
      transactionHash: missedTxHash,
      blockHash: `0x${"b".repeat(64)}`,
      index: 0,
      status: 1,
      blockNumber: fix.anchorBlock,
      logs: [{ address: `0x${"8".repeat(40)}`, topics: [`0x${"4".repeat(64)}`], data: "0x", index: 0 }],
    };
    const slice = {
      selector: swapEdge.selector,
      totalPhysicalPools: 1,
      bindingFingerprint: "fixture",
      boundEdges: [swapEdge],
    };
    const prober = createRpcRule43CausalProbers({
      rpcSend: offlineRpc,
      fetchTx: async () => {
        throw new Error("unexpected fetchTx");
      },
      fetchReceipt: async () => {
        throw new Error("unexpected fetchReceipt");
      },
      fetchFullBlockByNumber: async () => ({
        parentHash: fix.parentHash,
        timestamp: fix.timestamp,
        baseFeePerGas: fix.baseFeePerGas,
        transactions: [missedTx],
      }),
      anchorBlock: fix.anchorBlock,
      activeEdges: [swapEdge],
      edgeProgramKeyByEdgeId: new Map(),
      primaryPoolActivity: new Map([[swapEdge.candidateInstanceKey, { on: ["log-emitter"], assets: [] }]]),
      runtimeExtraPoolTouches: new Map([
        [swapEdge.candidateInstanceKey, [{ poolAddress: targetAddress, activity: { on: ["log-emitter"], assets: [] } }]],
      ]),
      selectorDefinitions: defs,
      continuation: { quotedRows: new Map([[swapEdge.candidateInstanceKey, { amountIn: 100_000_000n }]]) },
      externalContractFacts: new Map(),
      executor: PRODUCTION_BOTVM_ADDRESS,
      transactionOrigin: PRODUCTION_BOTVM_OWNER,
      sourceStore: { tx: missedTx, receipt: missedReceipt, read: () => ({ tx: missedTx, receipt: missedReceipt }) } as any,
      txIndexCache: new Map([[missedTxHash, 0]]),
      fundingCache,
      isRateLimitError: () => false,
      resolveIdentity: (d, edge, src, h) => resolveOfflineIdentity(d, edge, src, h),
    });
    const missedRes = await prober.probeTx({
      target: {
        contractAddress: targetAddress,
        totalPhysicalPools: 1,
        candidateTxHashes: [missedTxHash],
        families: [slice],
      },
      pendingFamilies: [slice],
      txHash: missedTxHash,
    });
    assert.equal(missedRes.validTx, false);
    assert.equal(missedRes.skipCategory, "not_touched", "G03: missing touch must classify as not_touched, not suppressed");

    // B01-B03: direct & aliased compileSqlTrialLegs bypasses rejected across all 3 compiler hosts
    for (const [relPath, purpose] of [
      ["rule4-causal-precision-replay.ts", "quote-probe"],
      ["quoted-edge-funnel-gate.ts", "quote-probe"],
      ["test/protocol-acceptance-test.ts", "acceptance-program-verify"],
    ] as const) {
      const fileRel = `src/searcher/${relPath}`;
      const body = readFileSync(resolve(import.meta.dirname, "..", relPath), "utf8");
      assert.deepEqual(executionBoundaryViolations(fileRel, body), [], `${fileRel} baseline must have 0 boundary violations`);
      const aliasImport = `import { compileSqlTrialLegs as bypassedTrial } from "${relPath.startsWith("test/") ? "../" : "./"}venues/selector-native-sql-trial.js";\nexport function rogue(c: any) { return bypassedTrial({ purpose: "${purpose}", definition: c.d, edge: c.e, source: c.s, executor: c.x, transactionOrigin: c.o }); }\n`;
      const directImport = aliasImport
        .replace("compileSqlTrialLegs as bypassedTrial", "compileSqlTrialLegs")
        .replace("return bypassedTrial(", "return compileSqlTrialLegs(");
      assert.ok(executionBoundaryViolations(fileRel, `${body}\n${aliasImport}`).length > 0, `aliased bypass must fail ${fileRel}`);
      assert.ok(executionBoundaryViolations(fileRel, `${body}\n${directImport}`).length > 0, `direct bypass must fail ${fileRel}`);
    }

    // P01-P03: policy exemption derivation covers both standard and credit quote-probe
    const quoteEx = EXECUTION_LEG_PURPOSE_EXEMPTIONS.find((x) => x.purpose === "quote-probe")!;
    const omitted = new Set<string>(quoteEx.omittedSteps);
    for (const isCredit of [false, true]) {
      const flow = (resolveExecutionLegOptimization({ purpose: "execution-flow", isCredit }) ?? {}) as Record<string, boolean>;
      const qp = (resolveExecutionLegOptimization({ purpose: "quote-probe", isCredit }) ?? {}) as Record<string, boolean>;
      for (const key of Object.keys(flow)) {
        if (flow[key] && !qp[key]) {
          assert.ok(
            omitted.has(key) || omitted.has(`${key}${isCredit ? "Credit" : "NonCredit"}`),
            `P03: ${key} omitted in quote-probe (credit=${isCredit}) must be declared in EXECUTION_LEG_PURPOSE_EXEMPTIONS`,
          );
        }
      }
    }
  } finally {
    globalThis.fetch = prevFetch;
    await sim.closeAndDrain();
  }
});
