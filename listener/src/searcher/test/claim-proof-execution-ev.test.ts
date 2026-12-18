import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ethers } from "ethers";
import { compilePlan } from "../../compiler.js";
import { ADDR } from "../../shared/constants/addresses.js";
import type { ResolvedBlockScanQuote } from "../detector/blockscan-scanner-core.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { createProfitTokenValuation, DEFAULT_PROFIT_TOKEN_VALUATION } from "../profit-token-valuation.js";
import { DryRunBundleRouter } from "../execution/bundle-router.js";
import { backrunTargets } from "../execution/backrun-targets.js";
import type { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import {
  buildDeclarativeClaimProofRequest,
  runDeclarativeClaimProof,
  verifyDeclarativeClaimProof,
} from "../venues/declarative-claim-proof.js";
import { compileSelectorNativeClaimFamily } from "../venues/selector-native-claim.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { CanonicalEdgeId } from "../venues/blockscan-state-capability.js";
import { CLAIM_EXIT } from "../templates/path-template.js";
import { ClaimRegistry } from "../claim/claim-registry.js";
import { claimInstanceKey } from "../sql-claim-tables.js";
import { evaluateClaimOpportunities } from "../claim/claim-candidate-source.js";
import {
  assembleClaimExecutionPlan,
  buildClaimExitPlan,
  extractExitScreenEdges,
  selectClaimExitPaths,
} from "../claim/claim-exit-planner.js";
import { buildCompiledClaimBotVmCalldata } from "../claim/claim-acceptance-gates.js";
import { executionBoundaryViolations } from "./execution-boundary.js";
import { inspectRuntime } from "./runtime-program-testkit.js";

const WETH = ADDR.WETH.toLowerCase();
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const TOKEN_X = "0x000000000000000000000000000000000000aaaa";
const TOKEN_M = "0x000000000000000000000000000000000000bbbb";
const PAIR = "0x0000000000000000000000000000000000006db0";
const EXECUTOR = "0x00000000000000000000000000000000b07c0de5";
const OWNER = "0x1000000000000000000000000000000000000001";

const SOURCE: CanonicalSource = {
  number: 26_591_514,
  hash: `0x${"cd".repeat(32)}`,
  generation: 1,
};

const HEADER = {
  number: SOURCE.number,
  hash: SOURCE.hash,
  parentHash: `0x${"12".repeat(32)}`,
  transactionHashes: [],
  timestamp: 1_750_000_000,
  baseFeePerGas: 1_000_000_000n,
  gasUsed: 10_000_000n,
  gasLimit: 30_000_000n,
};

const ERC20_IFACE = new ethers.Interface([
  "function balanceOf(address) view returns (uint256)",
]);
const SKIM_IFACE = new ethers.Interface([
  "function skim(address to)",
]);

function loadClaimPlugin() {
  const def = JSON.parse(
    readFileSync(
      new URL(
        "../venues/selector-native/selector-bc25cf77-family/selector-bc25cf77.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  return compileSelectorNativeClaimFamily(def).claim;
}

function makeEdge(
  id: string,
  target: string,
  tokenIn: string,
  tokenOut: string,
  amountIn: bigint,
  amountOut: bigint,
): [string, ResolvedBlockScanQuote] {
  const edge: TokenEdge = {
    canonicalEdgeId: id as CanonicalEdgeId,
    instanceKey: target,
    adapterId: "execution:0x022c0d9f:test",
    target,
    observationTarget: target,
    stateResourceKey: `res:${target}`,
    tokenIn,
    tokenOut,
    slotKind: "swap",
    edgeKind: "swap",
    leavesStandingPosition: false,
  };
  return [
    id,
    {
      kind: "external-swap",
      pool: target,
      edges: [edge],
      mid: Number(amountOut) / Number(amountIn),
      feeBps: 30,
      depthProxy: 100,
      quoteAmountIn: amountIn,
      quoteAmountOut: amountOut,
    },
  ];
}

test("declarative-claim-proof enforces positive surplus, zero side effects, and zero seeded input", async () => {
  const claimSemantics = loadClaimPlugin();
  const quotedSurplus = 203_240_000_000_000n;
  const calldata = claimSemantics.execution.buildCalldata({
    target: PAIR,
    tokenOut: TOKEN_X,
    executor: EXECUTOR,
    recipient: EXECUTOR,
    sideKey: "token0",
    metadata: { reserveIndex: 0, programId: "v2-skim" },
  });
  const request = buildDeclarativeClaimProofRequest({
    id: "proof-1",
    target: PAIR,
    tokenOut: TOKEN_X,
    otherTokens: [WETH],
    calldata,
  });

  assert.equal(request.overrideIntent.tokenBalances?.length, 0);
  assert.equal(request.overrideIntent.nativeBalanceWei, undefined);

  const okResult = {
    id: "proof-1",
    ok: true as const,
    completion: "returned" as const,
    source: SOURCE,
    data: "0x",
    provenance: { kind: "revm-strict" as const, fingerprint: "fp-1" },
    effects: {
      tokenDeltas: [
        { token: TOKEN_X, account: EXECUTOR, delta: quotedSurplus },
        { token: WETH, account: EXECUTOR, delta: 0n },
      ],
      nativeDeltas: [{ account: EXECUTOR, delta: 0n }],
    },
  };
  assert.doesNotThrow(() =>
    verifyDeclarativeClaimProof({
      request,
      result: okResult,
      source: SOURCE,
      tokenOut: TOKEN_X,
      otherTokens: [WETH],
      executor: EXECUTOR,
      quotedSurplus,
    }),
  );

  // Also allows ETH strictly <= 0 (gas-only native change)
  assert.doesNotThrow(() =>
    verifyDeclarativeClaimProof({
      request,
      result: {
        ...okResult,
        effects: {
          ...okResult.effects,
          nativeDeltas: [{ account: EXECUTOR, delta: -21_000n }],
        },
      },
      source: SOURCE,
      tokenOut: TOKEN_X,
      otherTokens: [WETH],
      executor: EXECUTOR,
      quotedSurplus,
    }),
  );

  // Rejection cases:
  assert.throws(
    () =>
      verifyDeclarativeClaimProof({
        request,
        result: okResult,
        source: SOURCE,
        tokenOut: TOKEN_X,
        otherTokens: [WETH],
        executor: EXECUTOR,
        quotedSurplus: 0n,
      }),
    /positive quoted surplus/,
  );

  assert.throws(
    () =>
      verifyDeclarativeClaimProof({
        request,
        result: {
          ...okResult,
          effects: {
            tokenDeltas: [
              { token: TOKEN_X, account: EXECUTOR, delta: quotedSurplus - 1n },
              { token: WETH, account: EXECUTOR, delta: 0n },
            ],
            nativeDeltas: [{ account: EXECUTOR, delta: 0n }],
          },
        },
        source: SOURCE,
        tokenOut: TOKEN_X,
        otherTokens: [WETH],
        executor: EXECUTOR,
        quotedSurplus,
      }),
    /differs from quoted surplus/,
  );

  // Share-based rebasing tokens (e.g. eETH/stETH) may round by 1 raw unit on transfer;
  // executionRoundingRawUnits=1n admits 1n wei discrepancy while rejecting >= 2n wei.
  assert.doesNotThrow(() =>
    verifyDeclarativeClaimProof({
      request,
      result: {
        ...okResult,
        effects: {
          tokenDeltas: [
            { token: TOKEN_X, account: EXECUTOR, delta: quotedSurplus - 1n },
            { token: WETH, account: EXECUTOR, delta: 0n },
          ],
          nativeDeltas: [{ account: EXECUTOR, delta: 0n }],
        },
      },
      source: SOURCE,
      tokenOut: TOKEN_X,
      otherTokens: [WETH],
      executor: EXECUTOR,
      quotedSurplus,
      executionRoundingRawUnits: 1n,
    }),
  );
  assert.throws(
    () =>
      verifyDeclarativeClaimProof({
        request,
        result: {
          ...okResult,
          effects: {
            tokenDeltas: [
              { token: TOKEN_X, account: EXECUTOR, delta: quotedSurplus - 2n },
              { token: WETH, account: EXECUTOR, delta: 0n },
            ],
            nativeDeltas: [{ account: EXECUTOR, delta: 0n }],
          },
        },
        source: SOURCE,
        tokenOut: TOKEN_X,
        otherTokens: [WETH],
        executor: EXECUTOR,
        quotedSurplus,
        executionRoundingRawUnits: 1n,
      }),
    /differs from quoted surplus/,
  );

  assert.throws(
    () =>
      verifyDeclarativeClaimProof({
        request,
        result: {
          ...okResult,
          effects: {
            tokenDeltas: [
              { token: TOKEN_X, account: EXECUTOR, delta: quotedSurplus },
              { token: WETH, account: EXECUTOR, delta: 1n },
            ],
            nativeDeltas: [{ account: EXECUTOR, delta: 0n }],
          },
        },
        source: SOURCE,
        tokenOut: TOKEN_X,
        otherTokens: [WETH],
        executor: EXECUTOR,
        quotedSurplus,
      }),
    /non-zero side effect/,
  );

  assert.throws(
    () =>
      verifyDeclarativeClaimProof({
        request,
        result: {
          ...okResult,
          effects: {
            ...okResult.effects,
            nativeDeltas: [{ account: EXECUTOR, delta: 1n }],
          },
        },
        source: SOURCE,
        tokenOut: TOKEN_X,
        otherTokens: [WETH],
        executor: EXECUTOR,
        quotedSurplus,
      }),
    /positive native ETH side effect/,
  );

  assert.throws(
    () =>
      verifyDeclarativeClaimProof({
        request: {
          ...request,
          overrideIntent: {
            caller: { kind: "executor" },
            tokenBalances: [{ token: WETH, amount: 1n }],
          },
        },
        result: okResult,
        source: SOURCE,
        tokenOut: TOKEN_X,
        otherTokens: [WETH],
        executor: EXECUTOR,
        quotedSurplus,
      }),
    /zero seeded input/,
  );

  // runDeclarativeClaimProof integration against mock StrictSimulationTransport
  let seenTokenBalances = -1;
  await runDeclarativeClaimProof({
    transport: {
      async simulate({ request: simReq }) {
        seenTokenBalances = simReq.overrideIntent.tokenBalances?.length ?? 0;
        return {
          data: "0x",
          effects: okResult.effects,
        };
      },
    },
    claimSemantics,
    source: SOURCE,
    callerAuthority: { executor: EXECUTOR, transactionOrigin: OWNER },
    target: PAIR,
    tokenOut: TOKEN_X,
    otherTokens: [WETH],
    metadata: { programId: "v2-skim" },
    quotedSurplus,
  });
  assert.equal(seenTokenBalances, 0);

  // Missing bound metadata.programId must fail closed (no executionVariants[0] fallback)
  await assert.rejects(
    runDeclarativeClaimProof({
      transport: {
        async simulate() {
          return { data: "0x", effects: okResult.effects };
        },
      },
      claimSemantics,
      source: SOURCE,
      callerAuthority: { executor: EXECUTOR, transactionOrigin: OWNER },
      target: PAIR,
      tokenOut: TOKEN_X,
      otherTokens: [WETH],
      quotedSurplus,
    }),
    /missing bound metadata\.programId/,
  );
});

test("CLAIM_EXIT exit-path selection selects 0-hop when flash-loanable and best 1-2 hop otherwise", () => {
  const screen = new Map<string, ResolvedBlockScanQuote>([
    makeEdge("e-x-m", "0x0000000000000000000000000000000000000101", TOKEN_X, TOKEN_M, 1_000n, 2_000n),
    makeEdge("e-m-weth", "0x0000000000000000000000000000000000000102", TOKEN_M, WETH, 2_000n, 1_900n),
    // Worse direct 1-hop X -> WETH
    makeEdge("e-x-weth-low", "0x0000000000000000000000000000000000000103", TOKEN_X, WETH, 1_000n, 1_500n),
    // Same-pool 2-hop MUST be skipped (resource conflict)
    makeEdge("e-x-m-conflict", "0x0000000000000000000000000000000000000102", TOKEN_X, TOKEN_M, 1_000n, 5_000n),
    // USDC direct swap
    makeEdge("e-usdc-weth", "0x0000000000000000000000000000000000000104", USDC, WETH, 2_000_000n, 990_000_000_000_000n),
  ]);
  const exitEdges = extractExitScreenEdges(screen);
  const settlementTokens = new Set([WETH, USDC]);
  const valuation = createProfitTokenValuation([], );

  // 1. When T = USDC is in flash-loanable set -> primary 0-hop exit selected (plus WETH comparison if coinbase-transfer)
  const forUsdc = selectClaimExitPaths({
    claimToken: USDC,
    surplusAmount: 2_000_000n,
    settlementTokens,
    exitEdges,
    valuation,
    ethUsd: 2000,
    configuredBribeMode: "coinbase-transfer",
  });
  assert.equal(forUsdc[0]!.hops, 0);
  assert.equal(forUsdc[0]!.settlementToken, USDC);
  assert.equal(forUsdc[0]!.effectiveBribeMode, "gas-priority-fee");
  assert.ok(forUsdc.some((c) => c.hops === 1 && c.settlementToken === WETH && c.effectiveBribeMode === "coinbase-transfer"));

  // 2. When T = TOKEN_X is NOT in flash-loanable set -> picks 2-hop (1900n) over 1-hop (1500n), skipping conflicting pool (5000n)
  const forX = selectClaimExitPaths({
    claimToken: TOKEN_X,
    surplusAmount: 1_000n,
    settlementTokens,
    exitEdges,
    valuation,
    ethUsd: 2000,
    configuredBribeMode: "coinbase-transfer",
  });
  assert.equal(forX[0]!.hops, 2);
  assert.equal(forX[0]!.expectedOut, 1_900n);
  assert.deepEqual(forX[0]!.exitEdgeIds, ["e-x-m", "e-m-weth"]);
  assert.equal(forX[0]!.settlementToken, WETH);
  assert.equal(forX[0]!.effectiveBribeMode, "coinbase-transfer");
});

test("Claim pseudo-leg and runtime-claim-exit-flow compile cleanly and execute in RuntimeAmountProgram", async () => {
  await import("../../adapters/index.js");
  const claimSemantics = loadClaimPlugin();
  const keyX = claimInstanceKey({
    chainId: 1,
    selector: "0xbc25cf77",
    target: PAIR,
    poolNamespace: null,
    poolId: null,
    tokenOut: TOKEN_X,
  });
  const registry = await ClaimRegistry.build({
    claimInstances: [
      {
        claimInstanceKey: keyX,
        familyId: "selector-native-0xbc25cf77",
        chainId: 1,
        selector: "0xbc25cf77",
        target: PAIR,
        poolNamespace: null,
        poolId: null,
        tokenOut: TOKEN_X,
        observations: 1,
        witnesses: [],
      },
    ],
    claimBindings: {
      [keyX]: {
        claimInstanceKey: keyX,
        selector: "0xbc25cf77",
        target: PAIR,
        tokenOut: TOKEN_X,
        programKey: "parameters:" + "a".repeat(64),
        programId: "v2-skim",
        programHash: "b".repeat(64),
        sideKey: "token0",
        otherTokens: [WETH],
        metadata: { reserveIndex: 0, programId: "v2-skim" },
        actionGroupKey: `v2-skim:${PAIR}`,
        anchorBlockHash: SOURCE.hash,
      },
    },
  });
  const [instance] = registry.getVerifiedInstances();

  const fakeSwapProg = ethers.hexlify(
    new Uint8Array([
      1, // version 1
      10, ...ethers.getBytes("0x0000000000000000000000000000000000001234"), 0, 0, 0,
    ]),
  );

  const exitCandidate = {
    settlementToken: WETH,
    hops: 1 as const,
    exitEdges: [
      {
        canonicalEdgeId: "exit-1" as CanonicalEdgeId,
        instanceKey: "0x0000000000000000000000000000000000001234",
        adapterId: "execution:0x022c0d9f:test",
        target: "0x0000000000000000000000000000000000001234",
        tokenIn: TOKEN_X,
        tokenOut: WETH,
        slotKind: "swap" as const,
        edgeKind: "swap" as const,
        leavesStandingPosition: false,
      },
    ],
    exitEdgeIds: ["exit-1"],
    expectedOut: 100n,
    expectedEthValue: 100n,
    effectiveBribeMode: "coinbase-transfer" as const,
  };

  const built = buildClaimExitPlan({
    claimQuote: { instance: instance!, amount: 500n, source: SOURCE },
    candidate: exitCandidate,
    executor: EXECUTOR,
    precompiledExitLegs: [{ tokenIn: TOKEN_X, tokenOut: WETH, program: fakeSwapProg }],
    minimumReturn: 90n,
  });
  assert.ok(built);
  assert.equal(built.plan.flashAmount, 0n);
  assert.equal(built.plan.templateName, CLAIM_EXIT.name);
  assert.equal(built.scriptBytes[0], 0x0e);
  // First 32 bytes after 0x0e = amount (0n), followed by 3-byte program length
  assert.equal(BigInt(ethers.hexlify(built.scriptBytes.slice(1, 33))), 0n);

  // Execute the compiled RuntimeAmountProgram bytecode via inspectRuntime!
  const runtimeProgHex = ethers.hexlify(built.scriptBytes.slice(36));
  let execBalX = 0n;
  let execBalWeth = 1_000n;
  const observedCalls: string[] = [];
  const res = inspectRuntime(
    runtimeProgHex,
    0n,
    {
      call(c) {
        observedCalls.push(`${c.static ? "STATIC" : "CALL"}:${c.target.toLowerCase()}:${c.data.slice(0, 10).toLowerCase()}`);
        const sel = c.data.slice(0, 10).toLowerCase();
        if (sel === ERC20_IFACE.getFunction("balanceOf")!.selector.toLowerCase()) {
          const bal = c.target.toLowerCase() === TOKEN_X ? execBalX : execBalWeth;
          return ERC20_IFACE.encodeFunctionResult("balanceOf", [bal]);
        }
        if (sel === SKIM_IFACE.getFunction("skim")!.selector.toLowerCase() && c.target.toLowerCase() === PAIR) {
          const [recip] = SKIM_IFACE.decodeFunctionData("skim", c.data);
          assert.equal(recip.toLowerCase(), EXECUTOR);
          execBalX += 500n; // skim sends 500 TOKEN_X to executor
          return "0x";
        }
        if (c.target.toLowerCase() === "0x0000000000000000000000000000000000001234") {
          execBalX -= 500n; // exit swap consumes exact 500 TOKEN_X
          execBalWeth += 100n; // exit swap delivers 100 WETH (> minimumReturn 90n)
          return "0x";
        }
        return "0x";
      },
    },
    { output: true },
  );
  assert.equal(res.registers[0], 100n);
  assert.ok(observedCalls.includes(`CALL:${PAIR}:0xbc25cf77`));

  // Also ensure compilePlan accepts 0-hop standalone claim cleanly without exit legs.
  const claimOnly = buildClaimExitPlan({
    claimQuote: { instance: instance!, amount: 500n, source: SOURCE },
    candidate: {
      settlementToken: TOKEN_X,
      hops: 0,
      exitEdges: [],
      exitEdgeIds: [],
      expectedOut: 500n,
      expectedEthValue: 500n,
      effectiveBribeMode: "gas-priority-fee",
    },
    executor: EXECUTOR,
  });
  assert.ok(claimOnly);
  const zeroHopProg = ethers.hexlify(compilePlan(claimOnly.plan.root, EXECUTOR).slice(36));
  execBalX = 0n;
  const zeroHopRes = inspectRuntime(
    zeroHopProg,
    0n,
    {
      call(c) {
        const sel = c.data.slice(0, 10).toLowerCase();
        if (sel === ERC20_IFACE.getFunction("balanceOf")!.selector.toLowerCase()) {
          return ERC20_IFACE.encodeFunctionResult("balanceOf", [execBalX]);
        }
        if (sel === SKIM_IFACE.getFunction("skim")!.selector.toLowerCase()) {
          execBalX += 500n;
          return "0x";
        }
        return "0x";
      },
    },
    { output: true },
  );
  assert.equal(zeroHopRes.registers[0], 500n);
  // Suppress unused import notice if claimSemantics check stays explicit
  assert.equal(claimSemantics.version, 1);
});

test("ClaimCandidateSource records dry-run submissions and compares bribe modes by net EV", async () => {
  await import("../../adapters/index.js");
  const keyUsdc = claimInstanceKey({
    chainId: 1,
    selector: "0xbc25cf77",
    target: PAIR,
    poolNamespace: null,
    poolId: null,
    tokenOut: USDC,
  });
  const registry = await ClaimRegistry.build({
    claimInstances: [
      {
        claimInstanceKey: keyUsdc,
        familyId: "selector-native-0xbc25cf77",
        chainId: 1,
        selector: "0xbc25cf77",
        target: PAIR,
        poolNamespace: null,
        poolId: null,
        tokenOut: USDC,
        observations: 1,
        witnesses: [],
      },
    ],
    claimBindings: {
      [keyUsdc]: {
        claimInstanceKey: keyUsdc,
        selector: "0xbc25cf77",
        target: PAIR,
        tokenOut: USDC,
        programKey: "parameters:" + "a".repeat(64),
        programId: "v2-skim",
        programHash: "b".repeat(64),
        sideKey: "token0",
        otherTokens: [WETH],
        metadata: { reserveIndex: 0, programId: "v2-skim" },
        actionGroupKey: `v2-skim:${PAIR}`,
        anchorBlockHash: SOURCE.hash,
      },
    },
  });
  const [usdcInst] = registry.getVerifiedInstances();

  const screen = new Map<string, ResolvedBlockScanQuote>([
    // Exit USDC -> WETH yields 0.005 ETH after swap fee while 0-hop USDC yields 0.006 ETH ($12 at $2000/ETH)
    makeEdge("e-usdc-weth", "0x0000000000000000000000000000000000000999", USDC, WETH, 12_000_000n, 5_000_000_000_000_000n),
  ]);
  const [edgeId, quote] = [...screen.entries()][0]!;
  const pricingSnapshot = {
    sourceBlock: SOURCE.number,
    sourceBlockHash: SOURCE.hash,
    generation: SOURCE.generation,
    graph: { edges: [quote.edges[0]!] },
    coverage: { resolvedEdgeKeys: [edgeId] },
    effectiveMids: {
      complete: true,
      source: SOURCE,
      referenceWethInput: 20_000_000_000_000_000n,
      rows: new Map([
        [
          edgeId,
          {
            status: "quoted" as const,
            edgeId,
            instanceKey: quote.pool,
            tokenIn: USDC,
            tokenOut: WETH,
            amountIn: quote.quoteAmountIn,
            amountOut: quote.quoteAmountOut,
            quotedAt: SOURCE,
          },
        ],
      ]),
    },
  } as unknown as BlockScanStateSnapshot;

  const router = new DryRunBundleRouter(EXECUTOR);
  const mockSim: Pick<EthSimulateV1Simulator, "simulate"> = {
    async simulate(plan) {
      return {
        success: true,
        profitToken: plan.profitToken,
        grossProfit: plan.netProfit,
        gasUsed: 120_000n,
        netProfit: plan.netProfit,
        calldata: "0x09c5eabe",
        scriptHex: "0x01",
      };
    },
  };
  const ethUsdIface = new ethers.Interface([
    "function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)",
  ]);
  const mockProvider = {
    async getBlock() {
      return {
        number: SOURCE.number,
        hash: SOURCE.hash,
        timestamp: HEADER.timestamp,
        baseFeePerGas: 1_000_000_000n,
        gasUsed: HEADER.gasUsed,
        gasLimit: HEADER.gasLimit,
      };
    },
    async call() {
      return ethUsdIface.encodeFunctionResult("latestRoundData", [1n, 2000n * 10n ** 8n, 1n, BigInt(HEADER.timestamp), 1n]);
    },
    async getBalance() {
      return 1_000_000_000_000_000_000n;
    },
  };

  // Both 0-hop USDC (gas-priority-fee -> $12 = 0.006 ETH) and 1-hop WETH (coinbase-transfer -> 0.005 ETH)
  // are simulated; 0-hop USDC nets higher EV and uses gas-priority-fee because profitToken != WETH.
  const report = await evaluateClaimOpportunities({
    registry,
    source: SOURCE,
    header: HEADER,
    pricingSnapshot,
    settlementTokens: new Set([WETH, USDC]),
    executor: EXECUTOR,
    owner: OWNER,
    rpcUrl: "http://127.0.0.1:1",
    provider: mockProvider,
    simulator: mockSim,
    dryRunOnly: true,
    bribeBps: 5_000,
    configuredBribeMode: "coinbase-transfer",
    valuation: DEFAULT_PROFIT_TOKEN_VALUATION,
    preverifiedInstances: [usdcInst!],
    postVictimQuotes: new Map([
      [edgeId, { edge: quote.edges[0]!, amountIn: quote.quoteAmountIn, amountOut: quote.quoteAmountOut }],
    ]),
    surplusTransport: async ({ calls }) =>
      calls.map((c) => {
        const sel = c.data.slice(0, 10).toLowerCase();
        if (sel === "0x0902f1ac") {
          return {
            id: c.id,
            ok: true as const,
            completion: "returned" as const,
            source: SOURCE,
            provenance: { kind: "revm-strict", fingerprint: "test-surplus" },
            data: new ethers.Interface(["function getReserves() view returns (uint112,uint112,uint32)"])
              .encodeFunctionResult("getReserves", [100_000_000n, 100n, 1]),
          };
        }
        return {
          id: c.id,
          ok: true as const,
          completion: "returned" as const,
          source: SOURCE,
          provenance: { kind: "revm-strict", fingerprint: "test-surplus" },
          data: ERC20_IFACE.encodeFunctionResult("balanceOf", [112_000_000n]),
        };
      }),
    verifyClaimProof: async () => {},
    compileExitLeg: (edge) => ({
      tokenIn: edge.tokenIn,
      tokenOut: edge.tokenOut,
      program: ethers.hexlify(new Uint8Array([1, 10, ...ethers.getBytes(edge.target), 0, 0, 0])),
    }),
  });

  assert.equal(report.winner?.effectiveBribeMode, "gas-priority-fee");
  assert.equal(report.winner?.built.plan.profitToken.toLowerCase(), USDC);
  assert.equal(report.diagnostics[0]?.status, "admitted");
  assert.equal(report.diagnostics[0]?.reason, "gas-priority-fee");
  assert.ok(report.settledSubmission, "Claim evaluation must return settledSubmission for host-side dispatch");
  assert.equal(router.submissions.length, 0, "protocol module must NOT hold or invoke bundleRouter directly");
  await router.submit(report.settledSubmission);
  assert.equal(router.submissions.length, 1);
  assert.equal(router.submissions[0]!.mode, "standalone");
  assert.equal(router.submissions[0]!.profitToken?.toLowerCase(), USDC);
  assert.equal(router.submissions[0]!.safety?.leavesStandingPosition, false);

  // Cleanly reports no_exit_path when no exit path to settlement asset exists
  const noExitReport = await evaluateClaimOpportunities({
    registry,
    source: SOURCE,
    header: HEADER,
    pricingSnapshot: {
      ...pricingSnapshot,
      graph: { edges: [] },
      effectiveMids: undefined,
    } as unknown as BlockScanStateSnapshot,
    settlementTokens: new Set([WETH]),
    executor: EXECUTOR,
    owner: OWNER,
    rpcUrl: "http://127.0.0.1:1",
    provider: mockProvider,
    simulator: mockSim,
    dryRunOnly: true,
    bribeBps: 5_000,
    preverifiedInstances: [usdcInst!],
    surplusTransport: async ({ calls }) =>
      calls.map((c) => {
        const sel = c.data.slice(0, 10).toLowerCase();
        if (sel === "0x0902f1ac") {
          return {
            id: c.id,
            ok: true as const,
            completion: "returned" as const,
            source: SOURCE,
            provenance: { kind: "revm-strict", fingerprint: "test-surplus" },
            data: new ethers.Interface(["function getReserves() view returns (uint112,uint112,uint32)"])
              .encodeFunctionResult("getReserves", [100_000_000n, 100n, 1]),
          };
        }
        return {
          id: c.id,
          ok: true as const,
          completion: "returned" as const,
          source: SOURCE,
          provenance: { kind: "revm-strict", fingerprint: "test-surplus" },
          data: ERC20_IFACE.encodeFunctionResult("balanceOf", [112_000_000n]),
        };
      }),
    verifyClaimProof: async () => {},
    compileExitLeg: () => null,
  });
  assert.equal(noExitReport.diagnostics[0]?.status, "no_exit_path");
  assert.equal(noExitReport.winner, null);

  // Fail-closed in live (dryRunOnly=false) if evGate is disabled
  await assert.rejects(
    () =>
      evaluateClaimOpportunities({
        registry,
        source: SOURCE,
        header: HEADER,
        pricingSnapshot,
        settlementTokens: new Set([WETH]),
        executor: EXECUTOR,
        owner: OWNER,
        rpcUrl: "http://127.0.0.1:1",
        provider: mockProvider,
        simulator: mockSim,
        dryRunOnly: false,
        evGate: false,
        onWaveReady: () => {},
        bribeBps: 5_000,
        compileExitLeg: () => null,
      }),
    /requires evGate=true/,
  );

  // Live (dryRunOnly=false) with onWaveReady + evGate=true emits a complete live-ready BackrunEvaluatedWave
  const liveWaves: unknown[] = [];
  const victimHash = `0x${"ab".repeat(32)}`;
  const liveReport = await evaluateClaimOpportunities({
    registry,
    source: SOURCE,
    header: HEADER,
    pricingSnapshot,
    settlementTokens: new Set([WETH, USDC]),
    executor: EXECUTOR,
    owner: OWNER,
    rpcUrl: "http://127.0.0.1:1",
    provider: mockProvider,
    simulator: mockSim,
    dryRunOnly: false,
    evGate: true,
    victimTxHash: victimHash,
    bribeBps: 5_000,
    configuredBribeMode: "coinbase-transfer",
    valuation: DEFAULT_PROFIT_TOKEN_VALUATION,
    preverifiedInstances: [usdcInst!],
    postVictimQuotes: new Map([
      [edgeId, { edge: quote.edges[0]!, amountIn: quote.quoteAmountIn, amountOut: quote.quoteAmountOut }],
    ]),
    surplusTransport: async ({ calls }) =>
      calls.map((c) => {
        const sel = c.data.slice(0, 10).toLowerCase();
        if (sel === "0x0902f1ac") {
          return {
            id: c.id,
            ok: true as const,
            completion: "returned" as const,
            source: SOURCE,
            provenance: { kind: "revm-strict", fingerprint: "test-surplus" },
            data: new ethers.Interface(["function getReserves() view returns (uint112,uint112,uint32)"])
              .encodeFunctionResult("getReserves", [100_000_000n, 100n, 1]),
          };
        }
        return {
          id: c.id,
          ok: true as const,
          completion: "returned" as const,
          source: SOURCE,
          provenance: { kind: "revm-strict", fingerprint: "test-surplus" },
          data: ERC20_IFACE.encodeFunctionResult("balanceOf", [112_000_000n]),
        };
      }),
    verifyClaimProof: async () => {},
    compileExitLeg: (edge) => ({
      tokenIn: edge.tokenIn,
      tokenOut: edge.tokenOut,
      program: ethers.hexlify(new Uint8Array([1, 10, ...ethers.getBytes(edge.target), 0, 0, 0])),
    }),
    onWaveReady: (w) => {
      liveWaves.push(w);
    },
  });
  assert.ok(liveReport.winner);
  assert.equal(liveWaves.length, 1);
  assert.strictEqual(
    liveReport.settledWave,
    liveWaves[0],
    "report.settledWave and onWaveReady must share the exact single canonical wave object",
  );
  const emittedWave = liveWaves[0] as {
    victimTxHash: string;
    parentBlockHash?: string;
    originHeadNumber?: number;
    replacementUuid: string;
    executeCalldataHex: string;
    expectedNetProfitWei: bigint;
  };
  assert.equal(emittedWave.victimTxHash, victimHash);
  assert.equal(emittedWave.parentBlockHash, HEADER.hash.toLowerCase());
  assert.equal(emittedWave.originHeadNumber, HEADER.number);
  assert.ok(emittedWave.replacementUuid.startsWith("claim:"));
  assert.ok(emittedWave.executeCalldataHex.length > 10);
  assert.ok(emittedWave.expectedNetProfitWei > 0n);

  // Lowered WETH Claim parity: report.settledWave === onWaveReady wave, preserving lowered calldata,
  // wethPayment, and victimSource (no stale pre-lowering built.calldata hand-reconstruction).
  const loweredDirectScript = `0x08${WETH.slice(2)}${"00".repeat(31)}01`;
  const loweredCalldata = new ethers.Interface(["function execute(bytes)"]).encodeFunctionData(
    "execute",
    [loweredDirectScript],
  );
  const loweredWaves: unknown[] = [];
  const loweredSim: Pick<EthSimulateV1Simulator, "simulate" | "tryLowerProfitablePlan"> = {
    async simulate(plan) {
      return {
        success: true,
        profitToken: plan.profitToken,
        grossProfit: 5_000_000_000_000_000n,
        gasUsed: 165_000n,
        netProfit: 5_000_000_000_000_000n,
        preProfitTokenBalance: 0n,
        calldata: "0x09c5eabe",
        scriptHex: "0x01",
      };
    },
    async tryLowerProfitablePlan(_plan, sim) {
      return {
        ...sim,
        gasUsed: 98_000n,
        calldata: loweredCalldata,
        scriptHex: loweredDirectScript,
      };
    },
  };
  const loweredReport = await evaluateClaimOpportunities({
    registry,
    source: SOURCE,
    header: HEADER,
    pricingSnapshot,
    settlementTokens: new Set([WETH]),
    executor: EXECUTOR,
    owner: OWNER,
    rpcUrl: "http://127.0.0.1:1",
    provider: mockProvider,
    simulator: loweredSim,
    dryRunOnly: false,
    evGate: true,
    victimTxHash: victimHash,
    victimSource: "mev-blocker",
    bribeBps: 5_000,
    configuredBribeMode: "coinbase-transfer",
    valuation: DEFAULT_PROFIT_TOKEN_VALUATION,
    preverifiedInstances: [usdcInst!],
    postVictimQuotes: new Map([
      [edgeId, { edge: quote.edges[0]!, amountIn: quote.quoteAmountIn, amountOut: quote.quoteAmountOut }],
    ]),
    surplusTransport: async ({ calls }) =>
      calls.map((c) => {
        const sel = c.data.slice(0, 10).toLowerCase();
        if (sel === "0x0902f1ac") {
          return {
            id: c.id,
            ok: true as const,
            completion: "returned" as const,
            source: SOURCE,
            provenance: { kind: "revm-strict", fingerprint: "test-surplus" },
            data: new ethers.Interface(["function getReserves() view returns (uint112,uint112,uint32)"])
              .encodeFunctionResult("getReserves", [100_000_000n, 100n, 1]),
          };
        }
        return {
          id: c.id,
          ok: true as const,
          completion: "returned" as const,
          source: SOURCE,
          provenance: { kind: "revm-strict", fingerprint: "test-surplus" },
          data: ERC20_IFACE.encodeFunctionResult("balanceOf", [112_000_000n]),
        };
      }),
    verifyClaimProof: async () => {},
    compileExitLeg: (edge) => ({
      tokenIn: edge.tokenIn,
      tokenOut: edge.tokenOut,
      program: ethers.hexlify(new Uint8Array([1, 10, ...ethers.getBytes(edge.target), 0, 0, 0])),
    }),
    onWaveReady: (w) => {
      loweredWaves.push(w);
    },
  });
  assert.ok(loweredReport.winner, `expected winner, diagnostics=${JSON.stringify(loweredReport.diagnostics, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  assert.equal(loweredReport.winner.lowered, true);
  assert.equal(loweredReport.winner.executeCalldataHex, loweredCalldata);
  assert.notEqual(loweredReport.winner.executeCalldataHex, loweredReport.winner.built.calldata);
  assert.equal(loweredWaves.length, 1);
  assert.ok(loweredReport.settledWave);
  assert.strictEqual(
    loweredReport.settledWave,
    loweredWaves[0],
    "lowered Claim report.settledWave must be the exact same object emitted to onWaveReady",
  );
  assert.equal(Object.isFrozen(loweredReport.settledWave), true);
  assert.equal(loweredReport.settledWave.executeCalldataHex, loweredCalldata);
  assert.notEqual(loweredReport.settledWave.executeCalldataHex, loweredReport.winner.built.calldata);
  assert.equal(loweredReport.settledWave.victimSource, "mev-blocker");
  assert.equal(loweredReport.settledWave.victimTxHash, victimHash);
  assert.ok(loweredReport.settledWave.wethPayment, "WETH-settled Claim wave must carry wethPayment");
  assert.ok(loweredReport.settledWave.replacementGroupKey?.startsWith("claim:"));
  // Verify multi-block repricing via opaque replacementGroupKey without protocol-name branching in backrun-targets.ts
  const repricedClaimTargets = backrunTargets(loweredReport.settledWave, 2, 1n);
  assert.equal(repricedClaimTargets.length, 2);
  assert.equal(
    repricedClaimTargets[1]!.replacementUuid,
    `${loweredReport.settledWave.replacementGroupKey}:${loweredReport.settledWave.targetBlock + 1}`,
  );
});

test("C02: Claim Gate 3 and production buildClaimExitPlan share canonical assembleClaimExecutionPlan and enforce zero-vs-multi-leg preconditions", () => {
  const def = JSON.parse(
    readFileSync(
      new URL(
        "../venues/selector-native/selector-bc25cf77-family/selector-bc25cf77.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const claimPlugin = compileSelectorNativeClaimFamily(def);
  const metadata = Object.freeze({ reserveIndex: 0, programId: "v2-skim" });
  const key = claimInstanceKey({
    chainId: 1,
    selector: "0xbc25cf77",
    target: PAIR,
    poolNamespace: null,
    poolId: null,
    tokenOut: WETH,
  });

  // 1) Identical zero-exit-leg input -> Gate 3 buildCompiledClaimBotVmCalldata and Live buildClaimExitPlan produce BYTE-IDENTICAL calldata
  const gate3Calldata = buildCompiledClaimBotVmCalldata({
    binding: {
      claimInstanceKey: key,
      selector: "0xbc25cf77",
      target: PAIR,
      tokenOut: WETH,
      programKey: "v2-skim",
      programId: "v2-skim",
      programHash: "0x" + "aa".repeat(32),
      sideKey: "token0",
      otherTokens: [USDC],
      metadata,
      actionGroupKey: `v2-skim:${PAIR}`,
      anchorBlockHash: SOURCE.hash,
      templateCodeHash: "0x" + "bb".repeat(32),
    },
    claimPlugin,
    executor: EXECUTOR,
  });

  const liveBuilt = buildClaimExitPlan({
    claimQuote: {
      instance: {
        claimInstanceKey: key,
        selector: "0xbc25cf77",
        familyId: claimPlugin.manifest.familyId,
        actionAdapterId: claimPlugin.manifest.ownedActionAdapterIds[0]!,
        target: PAIR,
        tokenOut: WETH,
        otherTokens: [USDC],
        sideKey: "token0",
        metadata,
        actionGroupKey: `v2-skim:${PAIR}`,
        claim: claimPlugin.claim,
      },
      amount: 1_000_000_000_000_000n,
      source: SOURCE,
    },
    candidate: {
      settlementToken: WETH,
      hops: 0,
      exitEdges: [],
      exitEdgeIds: [],
      expectedOut: 1_000_000_000_000_000n,
      expectedEthValue: 1_000_000_000_000_000n,
      effectiveBribeMode: "coinbase-transfer",
    },
    executor: EXECUTOR,
    minimumReturn: 1n,
    quoteToleranceRawUnits: 0n,
    preferRawEntry: true,
  });
  assert.ok(liveBuilt, "C02: production buildClaimExitPlan must build zero-exit-leg plan");
  assert.equal(
    gate3Calldata,
    liveBuilt.calldata,
    "C02: Gate 3 and Live buildClaimExitPlan must produce byte-identical calldata from assembleClaimExecutionPlan",
  );

  // 2) Separate zero-exit-leg vs multi-exit-leg preconditions fail closed cleanly
  const pseudoProg = claimPlugin.claim.execution.buildPseudoLegProgram({
    target: PAIR,
    tokenOut: TOKEN_X,
    executor: EXECUTOR,
    recipient: EXECUTOR,
    sideKey: "token0",
    metadata,
  });
  const badZeroHopMismatch = assembleClaimExecutionPlan({
    claimActionAdapterId: claimPlugin.manifest.ownedActionAdapterIds[0]!,
    claimTarget: PAIR,
    claimProgram: pseudoProg,
    claimToken: TOKEN_X,
    settlementToken: WETH,
    exitLegs: [],
    executor: EXECUTOR,
    minimumReturn: 1n,
  });
  assert.equal(badZeroHopMismatch, null, "C02: zero-exit-leg plan with claimToken !== settlementToken must fail closed");

  const badZeroMinReturn = assembleClaimExecutionPlan({
    claimActionAdapterId: claimPlugin.manifest.ownedActionAdapterIds[0]!,
    claimTarget: PAIR,
    claimProgram: pseudoProg,
    claimToken: WETH,
    settlementToken: WETH,
    exitLegs: [],
    executor: EXECUTOR,
    minimumReturn: 0n,
  });
  assert.equal(badZeroMinReturn, null, "C02: minimumReturn < 1n must fail closed");

  const badDisjointMultiHop = assembleClaimExecutionPlan({
    claimActionAdapterId: claimPlugin.manifest.ownedActionAdapterIds[0]!,
    claimTarget: PAIR,
    claimProgram: pseudoProg,
    claimToken: TOKEN_X,
    settlementToken: WETH,
    exitLegs: [
      { tokenIn: TOKEN_X, tokenOut: TOKEN_M, program: "0x0102" },
      { tokenIn: USDC, tokenOut: WETH, program: "0x0103" }, // broken chain: TOKEN_M !== USDC!
    ],
    executor: EXECUTOR,
    minimumReturn: 1n,
  });
  assert.equal(badDisjointMultiHop, null, "C02: non-contiguous multi-hop exitLegs must fail closed");

  // 3) Deliberate disconnect: hand-constructing runtime-claim-exit-flow root inside claim-acceptance-gates.ts MUST fail boundary check!
  const gatesSrc = readFileSync(new URL("../claim/claim-acceptance-gates.ts", import.meta.url), "utf8");
  assert.deepEqual(executionBoundaryViolations("src/searcher/claim/claim-acceptance-gates.ts", gatesSrc), []);
  const dupRootSrc = gatesSrc.replace(
    "const assembled = assembleClaimExecutionPlan({",
    'const dupRoot = { adapterId: "runtime-claim-exit-flow" }; const assembled = assembleClaimExecutionPlan({',
  );
  const dupViolations = executionBoundaryViolations("src/searcher/claim/claim-acceptance-gates.ts", dupRootSrc);
  assert.ok(
    dupViolations.some((v) => v.includes("runtime-claim-exit-flow")),
    `C02/C03: duplicating runtime-claim-exit-flow root in claim-acceptance-gates.ts must be caught, got ${dupViolations.join("; ")}`,
  );
});
