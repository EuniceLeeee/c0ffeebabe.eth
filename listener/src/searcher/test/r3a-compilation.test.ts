import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { gunzipSync } from "node:zlib";
import { AbiCoder, concat, keccak256, toUtf8Bytes } from "ethers";
import "../../adapters/index.js";
import { morphoFlashAdapter } from "../../adapters/morpho-flash.js";
import { register } from "../../adapters/registry.js";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { compilePlan } from "../../shared/compiler/compiler.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  canUseRawExecuteCalldata,
  loadBotVmV4RuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import { ADDR } from "../../shared/constants/addresses.js";
import type { BackrunEdgeRecord, BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import { BackrunRouteCompilerImpl } from "../backrun/backrun-route-compiler.js";

register({
  ...morphoFlashAdapter,
  descriptor: {
    adapterId: "morpho-flash",
    lineage: "erc20-infra",
    edgeKind: null,
    action: "guard",
    canSendValue: false,
    leavesStandingPositionDefault: false,
  },
});
import type { TokenEdge } from "../planner/token-graph.js";
import type { ResolvedPlan } from "../solver/solver.js";
import {
  balanceParametricCallChunks,
  EthSimulateV1Simulator,
  type ParametricCyclesBatchMetrics,
} from "../simulator/eth-simulate-v1.js";
import { encodeSolverParametricBatchCalldata } from "../simulator/solver-batch-probe.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";

const ABI = AbiCoder.defaultAbiCoder();
const OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
const EXECUTOR = "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe";
const WETH = ADDR.WETH;
const USDC = ADDR.USDC;
const POOL_A = "0x1111111111111111111111111111111111111111";
const POOL_B = "0x2222222222222222222222222222222222222222";
const BLOCK_HASH = "0x" + "aa".repeat(32);
const PARENT_HASH = "0x" + "bb".repeat(32);

function makeHeader() {
  return {
    number: 26_676_192,
    hash: BLOCK_HASH,
    parentHash: PARENT_HASH,
    timestamp: 1_797_825_170,
    baseFeePerGas: 1_000_000_000n,
    gasUsed: 15_000_000n,
    gasLimit: 36_000_000n,
    transactionHashes: [] as string[],
  };
}

function makeSwapProgram(pool: string): string {
  const calldataTemplate = concat(["0x12345678", ABI.encode(["uint256"], [0n])]);
  return bytesToHex(
    new RuntimeAmountProgram()
      .call(pool, calldataTemplate, { patches: [{ offset: 4, reg: 0 }] })
      .bytes(),
  );
}

function makePlan(amount: bigint, poolA = POOL_A, poolB = POOL_B): ResolvedPlan {
  const runtimeLegs = [
    { tokenIn: WETH, tokenOut: USDC, program: makeSwapProgram(poolA) },
    { tokenIn: USDC, tokenOut: WETH, program: makeSwapProgram(poolB) },
  ];
  return {
    root: {
      adapterId: "morpho-flash",
      target: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
      tokenIn: WETH,
      tokenOut: WETH,
      amount,
      params: {},
      children: [
        {
          adapterId: "runtime-amount-flow",
          target: EXECUTOR,
          tokenIn: WETH,
          tokenOut: WETH,
          amount,
          params: {
            legs: JSON.stringify(runtimeLegs),
            quoteToleranceRawUnits: 0n,
            minimumReturn: amount + 1n,
          },
          children: [],
        },
      ],
    },
    netProfit: 0n,
    profitToken: WETH,
    flashAmount: amount,
    templateName: "backrun:morpho-flash",
  };
}

test("balanceParametricCallChunks distributes cycles evenly across maxCallsPerSim with 0 extra envelopes", () => {
  assert.deepEqual(balanceParametricCallChunks([], 2, 4), []);
  assert.deepEqual(balanceParametricCallChunks([0], 2, 4), [[[0]]]);
  // 2 cycles across 2 calls -> 1 cycle per 16.77M tx in the SAME 1 envelope!
  assert.deepEqual(balanceParametricCallChunks([0, 1], 2, 4), [[[0], [1]]]);
  // 3 cycles across 2 calls -> [0,1] + [2] in the SAME 1 envelope (never [0,1,2] + empty)!
  assert.deepEqual(balanceParametricCallChunks([0, 1, 2], 2, 4), [[[0, 1], [2]]]);
  // 4 cycles across 2 calls -> [0,1] + [2,3] in the SAME 1 envelope!
  assert.deepEqual(balanceParametricCallChunks([0, 1, 2, 3], 2, 4), [[[0, 1], [2, 3]]]);
  // Single call budget preserves packing
  assert.deepEqual(balanceParametricCallChunks([0, 1, 2], 1, 4), [[[0, 1, 2]]]);
  // Overflow into 2 envelopes balances cleanly across envelopes AND calls
  const multi = balanceParametricCallChunks([0, 1, 2, 3, 4, 5, 6, 7, 8], 2, 4);
  assert.equal(multi.length, 2);
  assert.deepEqual(multi.flat(2), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  for (const env of multi) {
    assert.ok(env.length <= 2);
    for (const chunk of env) {
      assert.ok(chunk.length >= 1 && chunk.length <= 4);
    }
  }
});

test("EthSimulateV1Simulator.compileResolvedPlan produces byte-for-byte identical output and hits WeakMap cache", () => {
  const v4Code = loadBotVmV4RuntimeCode(OWNER);
  const sim = new EthSimulateV1Simulator(
    "http://127.0.0.1:1",
    EXECUTOR,
    OWNER,
    v4Code,
    true,
    undefined,
    { solverBatchProbe: true },
  );

  const plan = makePlan(50_000_000_000_000_000n);
  const first = sim.compileResolvedPlan(plan);
  const second = sim.compileResolvedPlan(plan);
  assert.strictEqual(first, second, "same ResolvedPlan must return memoized entry");

  const directBytes = compilePlan(plan.root, EXECUTOR, { forceBotVmV4: true });
  const directHex = bytesToHex(directBytes);
  const directCalldata = canUseRawExecuteCalldata(directBytes)
    ? buildRawExecuteCalldata(directBytes)
    : buildExecuteCalldata(directBytes);
  assert.equal(first.scriptHex, directHex);
  assert.equal(first.calldata, directCalldata);
});

test("BackrunRouteCompilerImpl.compileCycleExecutionBatch matches compileCycleExecution byte-for-byte while avoiding 6x borrow/leg recomputation", () => {
  const v4Code = loadBotVmV4RuntimeCode(OWNER);
  const sim = new EthSimulateV1Simulator(
    "http://127.0.0.1:1",
    EXECUTOR,
    OWNER,
    v4Code,
    true,
    undefined,
    { solverBatchProbe: true },
  );

  const e1: TokenEdge = {
    id: "edge-1",
    pool: POOL_A,
    poolId: POOL_A,
    adapterId: "uniswap-v2",
    tokenIn: WETH,
    tokenOut: USDC,
    feeBps: 30,
    resources: [POOL_A],
    instanceKey: `v2:${POOL_A}`,
  } as unknown as TokenEdge;
  const e2: TokenEdge = {
    id: "edge-2",
    pool: POOL_B,
    poolId: POOL_B,
    adapterId: "uniswap-v2",
    tokenIn: USDC,
    tokenOut: WETH,
    feeBps: 30,
    resources: [POOL_B],
    instanceKey: `v2:${POOL_B}`,
  } as unknown as TokenEdge;

  const shadowById = new Map<string, BackrunEdgeRecord>([
    [
      e1.id,
      {
        edgeId: e1.id,
        tokenIn: WETH,
        tokenOut: USDC,
        instanceKey: `v2:${POOL_A}`,
        resources: [POOL_A],
        conflictKey: `v2:${POOL_A}`,
        conflictResources: [POOL_A],
        leavesStandingPosition: false,
        conversion: true,
        tokenEdge: e1,
      },
    ],
    [
      e2.id,
      {
        edgeId: e2.id,
        tokenIn: USDC,
        tokenOut: WETH,
        instanceKey: `v2:${POOL_B}`,
        resources: [POOL_B],
        conflictKey: `v2:${POOL_B}`,
        conflictResources: [POOL_B],
        leavesStandingPosition: false,
        conversion: true,
        tokenEdge: e2,
      },
    ],
  ]);
  const quoteById = new Map([
    [e1.id, { amountIn: 10n ** 18n, amountOut: 3000n * 10n ** 6n }],
    [e2.id, { amountIn: 3000n * 10n ** 6n, amountOut: 101n * 10n ** 16n }],
  ]);
  const graph = {
    getEdge: (id: string) => shadowById.get(id),
    getQuote: (id: string) => quoteById.get(id),
    getPublicQuote: () => undefined,
    valueTokenInWeth: (tok: string, amt: bigint) => (tok.toLowerCase() === WETH.toLowerCase() ? amt : undefined),
    wethToTokenAmount: (tok: string, amt: bigint) => (tok.toLowerCase() === WETH.toLowerCase() ? amt : undefined),
  } as unknown as BackrunOverlayGraph;

  let legCompileCount = 0;
  let fundingQueryCount = 0;
  const fakeFundingSession = {
    fundingLiquidityView: () => ({
      borrowable: (asset: string) => (asset.toLowerCase() === WETH.toLowerCase() ? 10n * 10n ** 18n : 0n),
    }),
    fundingChoices: (_asset: string, amount?: bigint) => {
      fundingQueryCount++;
      if (amount !== undefined && amount > 10n * 10n ** 18n) return [];
      return [
        {
          actionAdapterId: "morpho-flash",
          fundingId: "morpho:weth",
          liquidityResourceKey: "0xbbbbbbbbbb9cc5e90e3b3af64bdaf62c37eeffcb",
        },
      ];
    },
    buildFundingRoot: (req: {
      actionAdapterId: string;
      asset: string;
      amount: bigint;
      children: ResolvedPlan["root"]["children"];
    }) => ({
      adapterId: req.actionAdapterId,
      target: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
      tokenIn: req.asset,
      tokenOut: req.asset,
      amount: req.amount,
      params: {},
      children: req.children,
    }),
  } as unknown as StrictProductionRuntimeSession;

  const makeCompiler = () =>
    new BackrunRouteCompilerImpl({
      graph,
      getFundingSession: () => fakeFundingSession,
      getLegSession: () =>
        ({
          compileExecutionLeg: ({ edge }: { edge: TokenEdge }) => {
            legCompileCount++;
            return {
              program: makeSwapProgram(edge.pool),
            };
          },
        }) as never,
      simulator: sim,
      tokenEdgeById: new Map([
        [e1.id, e1],
        [e2.id, e2],
      ]),
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executorRuntimeCode: v4Code.code,
      preferRawEntry: true,
    });

  const amounts = [1n, 2n, 5n, 10n, 20n, 50n].map((n) => ({
    amountInWeth: n * 10n ** 16n,
    amountIn: n * 10n ** 16n,
  }));

  const compilerSingle = makeCompiler();
  fundingQueryCount = 0;
  const singles = amounts.map((a) =>
    compilerSingle.compileCycleExecution({
      edgeIds: [e1.id, e2.id],
      amountInWeth: a.amountInWeth,
      amountIn: a.amountIn,
      sourceBlock: 26_676_192,
      sourceBlockHash: BLOCK_HASH,
      alreadyRotated: true,
    }),
  );
  const singleFundingQueries = fundingQueryCount;

  const compilerBatch = makeCompiler();
  fundingQueryCount = 0;
  const batch = compilerBatch.compileCycleExecutionBatch({
    edgeIds: [e1.id, e2.id],
    amounts,
    sourceBlock: 26_676_192,
    sourceBlockHash: BLOCK_HASH,
    knownMaxFlashAmount: 10n * 10n ** 18n,
    knownMaxFlashAmountWeth: 10n * 10n ** 18n,
  });
  const batchFundingQueries = fundingQueryCount;

  assert.equal(batch.length, singles.length);
  for (let i = 0; i < batch.length; i++) {
    assert.ok(singles[i]);
    assert.equal(batch[i]!.executeCalldataHex, singles[i]!.executeCalldataHex);
    assert.equal(batch[i]!.profitToken, singles[i]!.profitToken);
    assert.equal(batch[i]!.maxFlashAmount, singles[i]!.maxFlashAmount);
    assert.deepEqual(batch[i]!.rotatedEdgeIds, singles[i]!.rotatedEdgeIds);
    assert.deepEqual(batch[i]!.plan.root, singles[i]!.plan.root);
    // Simulator WeakMap must already contain this exact plan -> 0 recompile on sim!
    const simEntry = sim.compileResolvedPlan(batch[i]!.plan);
    assert.equal(simEntry.calldata, batch[i]!.executeCalldataHex);
  }
  assert.ok(
    batchFundingQueries <= 6 && singleFundingQueries >= batchFundingQueries * 3,
    `expected batch funding queries (${batchFundingQueries}) <= 1/3 of uncached single queries (${singleFundingQueries})`,
  );
  assert.ok(legCompileCount >= 2);
});

test("simulateParametricCycles balances 3 cycles across 2 calls in 1 HTTP RPC, overlaps upfront fallback, and halves retryTail strictly", async () => {
  const v4Code = loadBotVmV4RuntimeCode(OWNER);
  const header = makeHeader();
  const source = { number: header.number, hash: header.hash, generation: 1 };

  let truncateTwoItemParametricCalls = false;
  let failFallbackRpcFast = false;
  const observedParametricItemCounts: number[][] = [];
  const rpcSpans: Array<{ kind: "parametric" | "fallback"; start: number; end: number; itemCounts: number[] }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const started = performance.now();
      const raw = Buffer.concat(chunks);
      const bodyStr = req.headers["content-encoding"] === "gzip"
        ? gunzipSync(raw).toString("utf8")
        : raw.toString("utf8");
      const rpc = JSON.parse(bodyStr);
      const bsc = rpc.params[0].blockStateCalls[0];
      const calls: Array<{ to?: string; data: string }> = bsc.calls;
      const isParametric = calls.some((c) => c.data.startsWith("0xba7c2000"));
      const itemCounts: number[] = [];

      if (!isParametric && failFallbackRpcFast) {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32000, message: "simulated fallback rpc failure" },
            }),
          );
        }, 10);
        return;
      }

      setTimeout(() => {
        const callResults = calls.map((call) => {
          if (call.data.startsWith("0xba7c2000")) {
            const buf = Buffer.from(call.data.slice(10), "hex");
            let pos = 0;
            const records: Uint8Array[] = [];
            while (pos + 0xe0 <= buf.length) {
              const patchCount = Number(BigInt("0x" + buf.subarray(pos + 0x60, pos + 0x80).toString("hex")));
              const coarseCount = Number(BigInt("0x" + buf.subarray(pos + 0x80, pos + 0xa0).toString("hex")));
              const tmplLen = Number(BigInt("0x" + buf.subarray(pos + 0xc0, pos + 0xe0).toString("hex")));
              const seedAmt = BigInt(
                "0x" +
                  buf
                    .subarray(pos + 0xe0 + patchCount * 32, pos + 0xe0 + patchCount * 32 + 32)
                    .toString("hex"),
              );
              pos = pos + 0xe0 + (patchCount + coarseCount) * 32 + tmplLen;
              const rec = Buffer.from(
                ABI.encode(
                  ["uint256", "uint256", "uint256", "uint256", "uint256", "uint256", "uint256", "uint256", "uint256", "uint256", "uint256", "uint256", "uint256"],
                  [0xba7c2001n, 0n, seedAmt, 0n, 0n, 0n, BigInt(coarseCount), 0n, 0n, 0n, 0n, 0n, 0n],
                ).slice(2),
                "hex",
              );
              records.push(rec);
            }
            itemCounts.push(records.length);
            const emittedRecords =
              truncateTwoItemParametricCalls && records.length >= 2 ? records.slice(0, 1) : records;
            const headerCount = Buffer.from(ABI.encode(["uint256"], [BigInt(emittedRecords.length)]).slice(2), "hex");
            return {
              status: "0x1",
              gasUsed: "0x100000",
              returnData: "0x" + Buffer.concat([headerCount, ...emittedRecords]).toString("hex"),
              logs: [],
            };
          }
          if (call.data.startsWith("0xba7c1000")) {
            // Standard solverBatchProbe (`0xba7c1000`) for multi-plan upfront fallback
            const buf = Buffer.from(call.data.slice(10), "hex");
            let pos = 0;
            const recs: Buffer[] = [];
            while (pos + 96 <= buf.length) {
              const len = Number(BigInt("0x" + buf.subarray(pos + 64, pos + 96).toString("hex")));
              pos += 96 + len;
              recs.push(
                Buffer.from(
                  ABI.encode(
                    ["uint256", "uint256", "uint256", "uint256", "uint256", "uint256", "uint256"],
                    [192n, 0xba7c1001n, 0n, 100000n, 0n, 0n, 0n],
                  ).slice(2),
                  "hex",
                ),
              );
            }
            itemCounts.push(recs.length);
            const cnt = Buffer.from(ABI.encode(["uint256"], [BigInt(recs.length)]).slice(2), "hex");
            return {
              status: "0x1",
              gasUsed: "0x100000",
              returnData: "0x" + Buffer.concat([cnt, ...recs]).toString("hex"),
              logs: [],
            };
          }
          // Single-plan fallback calls: observer balance reads (`to !== EXECUTOR`) return BALANCE_TAG + 0; executor call reverts
          if ((call.to ?? "").toLowerCase() !== EXECUTOR.toLowerCase()) {
            const balTag = keccak256(toUtf8Bytes("mev.static-balance-observer.result.v3"));
            return {
              status: "0x1",
              gasUsed: "0x5000",
              returnData: balTag + "00".repeat(32),
              logs: [],
            };
          }
          return {
            status: "0x0",
            gasUsed: "0x186a0",
            returnData: "0x",
            logs: [],
            error: { code: 3, message: "execution reverted" },
          };
        });
        if (isParametric) observedParametricItemCounts.push([...itemCounts]);
        rpcSpans.push({ kind: isParametric ? "parametric" : "fallback", start: started, end: performance.now(), itemCounts });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: [
              {
                number: `0x${(header.number + 1).toString(16)}`,
                hash: "0x" + "cc".repeat(32),
                parentHash: header.hash,
                timestamp: `0x${(header.timestamp + 12).toString(16)}`,
                gasLimit: (bsc.blockOverrides as { gasLimit?: string }).gasLimit ?? `0x${header.gasLimit.toString(16)}`,
                baseFeePerGas: bsc.blockOverrides.baseFeePerGas,
                calls: callResults,
              },
            ],
          }),
        );
      }, 45);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const rpcUrl = `http://127.0.0.1:${port}`;

  try {
    const sim = new EthSimulateV1Simulator(rpcUrl, EXECUTOR, OWNER, v4Code, true, undefined, {
      solverBatchProbe: true,
      solverBatchItemsPerCall: 4,
      solverBatchCallsPerSim: 2,
      v4DynamicOpcodes: true,
    });

    const mkCycleReq = (poolA: string, amounts: bigint[]) => {
      const plans = amounts.map((a) => makePlan(a, poolA, POOL_B));
      for (const p of plans) sim.compileResolvedPlan(p);
      return {
        profitToken: WETH,
        maxAmountIn: 10n * 10n ** 18n,
        fineCount: 4,
        coarsePlans: plans,
        materializePlanAtAmount: (amt: bigint) => ({ plan: makePlan(amt, poolA, POOL_B) }),
      };
    };

    // Case A: 3 parametric cycles -> must pack into 1 single HTTP RPC with 2 balanced calls [2, 1]!
    let mA: ParametricCyclesBatchMetrics | undefined;
    const reqsA = [
      mkCycleReq(POOL_A, [10n ** 16n, 5n * 10n ** 16n]),
      mkCycleReq("0x3333333333333333333333333333333333333333", [10n ** 16n, 5n * 10n ** 16n]),
      mkCycleReq("0x4444444444444444444444444444444444444444", [10n ** 16n, 5n * 10n ** 16n]),
    ];
    const outA = await sim.simulateParametricCycles(reqsA, {
      source,
      header,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
      onParametricMetrics: (m) => { mA = m; },
    });
    assert.equal(outA.length, 3);
    assert.ok(mA);
    assert.equal(mA!.compileHits, 6, "all 6 precompiled coarse plans must hit WeakMap cache");
    assert.equal(mA!.compileMisses, 3, "only the 3 random verification trials from extractBotVmV4ParametricTemplate compile fresh");
    assert.equal(mA!.rpcWaves, 1);
    assert.equal(mA!.retryTailCount, 0);
    assert.deepEqual(observedParametricItemCounts, [[2, 1]], "3 cycles must pack as [[0,1],[2]] in 1 RPC");

    // Case B: 2 parametric + 1 upfront fallback cycle (single coarse plan -> upfrontFallbackQueue) must overlap concurrently!
    rpcSpans.length = 0;
    observedParametricItemCounts.length = 0;
    let mB: ParametricCyclesBatchMetrics | undefined;
    const reqsB = [
      mkCycleReq(POOL_A, [10n ** 16n, 5n * 10n ** 16n]),
      mkCycleReq("0x3333333333333333333333333333333333333333", [10n ** 16n, 5n * 10n ** 16n]),
      mkCycleReq("0x5555555555555555555555555555555555555555", [10n ** 16n]),
    ];
    const outB = await sim.simulateParametricCycles(reqsB, {
      source,
      header,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
      onParametricMetrics: (m) => { mB = m; },
    });
    assert.equal(outB.length, 3);
    assert.ok(mB && mB.upfrontFallbackCount >= 1);
    const paramSpan = rpcSpans.find((s) => s.kind === "parametric");
    const fbSpan = rpcSpans.find((s) => s.kind === "fallback");
    assert.ok(paramSpan && fbSpan, "both parametric and fallback RPCs must execute");
    assert.ok(
      Math.max(paramSpan.start, fbSpan.start) < Math.min(paramSpan.end, fbSpan.end),
      `expected parallel overlap between parametric [${paramSpan.start.toFixed(1)}, ${paramSpan.end.toFixed(1)}] and fallback [${fbSpan.start.toFixed(1)}, ${fbSpan.end.toFixed(1)}]`,
    );

    // Case C: retryTail strict halving when 2-item parametric calls partially complete (gas cutoff) ->
    // 4 cycles pack as [2, 2], 2 items go to retryTail, and wave 2 MUST shrink via min(itemsPerCall=4, maxActualChunk=2)/2 = 1 -> [1, 1]!
    observedParametricItemCounts.length = 0;
    truncateTwoItemParametricCalls = true;
    const reqsC = [
      ...reqsA,
      mkCycleReq("0x6666666666666666666666666666666666666666", [10n ** 16n, 5n * 10n ** 16n]),
    ];
    let mC: ParametricCyclesBatchMetrics | undefined;
    const outC = await sim.simulateParametricCycles(reqsC, {
      source,
      header,
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
      onParametricMetrics: (m) => { mC = m; },
    });
    assert.equal(outC.length, 4);
    assert.ok(mC && mC.retryTailCount === 2 && mC.rpcWaves === 2, `expected 2 waves with retryTailCount=2, got ${JSON.stringify(mC)}`);
    assert.deepEqual(
      observedParametricItemCounts,
      [[2, 2], [1, 1]],
      "partially completed 2-item calls must halve strictly to [1, 1] on retry wave (not re-issue [2])",
    );

    // Case D (P0-1 regression): when upfront fallback fails fast while parametric batch is in-flight
    // with retryTail enabled, the parametric sibling MUST be aborted immediately with ZERO orphan wave-2 RPCs!
    observedParametricItemCounts.length = 0;
    truncateTwoItemParametricCalls = true;
    failFallbackRpcFast = true;
    const reqsD = [
      ...reqsC,
      mkCycleReq("0x7777777777777777777777777777777777777777", [10n ** 16n]),
    ];
    await assert.rejects(
      () =>
        sim.simulateParametricCycles(reqsD, {
          source,
          header,
          signal: new AbortController().signal,
          deadlineAtMs: Date.now() + 5000,
        }),
      /final simulation RPC error/i,
    );
    // Wait past the 45ms mock latency to confirm zero orphan retry wave fires after rejection!
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(
      observedParametricItemCounts.length <= 1,
      `expected 0 orphan retry waves after sibling failure, saw ${JSON.stringify(observedParametricItemCounts)}`,
    );

    // Case E: heavy mainnet-sized parametric cycles (6 coarse + 4 fine = 10 trials >= 8) MUST run
    // 1 cycle per outer call and pack up to 3 calls per 60M-gas envelope so Wave 1 completes with
    // zero retryTail (eliminating the 62%-of-frames serial Wave 2 seen on live mainnet).
    observedParametricItemCounts.length = 0;
    truncateTwoItemParametricCalls = true;
    failFallbackRpcFast = false;
    const sixAmounts = [10n ** 15n, 3n * 10n ** 15n, 10n ** 16n, 3n * 10n ** 16n, 5n * 10n ** 16n, 10n ** 17n];
    const reqsE = [
      mkCycleReq(POOL_A, sixAmounts),
      mkCycleReq("0x3333333333333333333333333333333333333333", sixAmounts),
      mkCycleReq("0x4444444444444444444444444444444444444444", sixAmounts),
    ];
    let mE: ParametricCyclesBatchMetrics | undefined;
    const outE = await sim.simulateParametricCycles(reqsE, {
      source,
      header: { ...header, gasLimit: 60_000_000n },
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + 5000,
      onParametricMetrics: (m) => { mE = m; },
    });
    assert.equal(outE.length, 3);
    assert.ok(mE, "Case E metrics must be emitted");
    assert.equal(mE!.rpcWaves, 1, "3 heavy 10-trial cycles on 60M block must complete in 1 wave");
    assert.equal(mE!.retryTailCount, 0, "1 cycle per call must incur 0 retryTail");
    assert.deepEqual(
      observedParametricItemCounts,
      [[1, 1, 1]],
      "3 heavy cycles on 60M block must pack as 3 single-cycle calls in 1 HTTP envelope",
    );
    assert.ok(encodeSolverParametricBatchCalldata.length >= 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
