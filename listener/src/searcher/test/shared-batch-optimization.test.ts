import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { keccak256, toUtf8Bytes } from "ethers";
import "../../adapters/index.js";
import { ADDR } from "../../shared/constants/addresses.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import type { TokenEdge } from "../planner/token-graph.js";
import {
  createBlockScanLiveAmountSelectorFactory,
  selectedBlockScanAmountSimulation,
} from "../simulator/blockscan-sim-amount-selector.js";
import { createSolverSearchSession } from "../execution/solver-search-session.js";
import { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import {
  deduplicateSolverBatchItems,
  SOLVER_BATCH_MAX_ITEMS_PER_CALL,
  solverBatchExecutionDedupKey,
} from "../simulator/solver-batch-probe.js";
import type { SimulationResult } from "../simulator/botvm-simulator.js";
import type { ResolvedPlan } from "../solver/solver.js";
import { executionBoundaryViolations } from "./execution-boundary.js";

const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();
const EXECUTOR = "0x1111111111111111111111111111111111111111";
const OWNER = "0x2222222222222222222222222222222222222222";
const POOL = "0x3333333333333333333333333333333333333333";
const BLOCK_HASH = "0x" + "aa".repeat(32);
const PARENT_HASH = "0x" + "99".repeat(32);

const SOURCE = Object.freeze({ number: 26_645_000, hash: BLOCK_HASH, generation: 1 });
const HEADER: BlockScanObservedHeader = Object.freeze({
  number: 26_645_000,
  hash: BLOCK_HASH,
  parentHash: PARENT_HASH,
  timestamp: 1_765_000_000,
  baseFeePerGas: 1_000_000_000n,
  gasLimit: 36_000_000n,
  gasUsed: 15_000_000n,
  transactionHashes: Object.freeze([]),
});

function makeRawPlan(amount: bigint, tagByte: number, profitToken = WETH): ResolvedPlan {
  // Valid built-in BotVM adapter ("erc20-transfer") with unique compiled calldata per (amount, tagByte).
  const recipient = "0x" + tagByte.toString(16).padStart(40, "0");
  return {
    root: {
      adapterId: "erc20-transfer",
      target: profitToken,
      tokenIn: profitToken,
      tokenOut: profitToken,
      amount,
      params: { to: recipient },
      children: [],
    },
    flashAmount: amount,
    profitToken,
    netProfit: 0n,
    templateName: `test-template-${tagByte}`,
  };
}

function encodeSolverBatchProbeResponse(
  entries: ReadonlyArray<{
    readonly status: "success" | "revert";
    readonly gasUsed: bigint;
    readonly preBalance: bigint;
    readonly postBalance: bigint;
    readonly returnData?: string;
  }>,
): string {
  const MAGIC = 0xba7c1001n;
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  let hex = "0x" + word(BigInt(entries.length));
  for (const e of entries) {
    const retHex = (e.returnData ?? "0x").replace(/^0x/, "");
    const retBytesLen = retHex.length / 2;
    const bodyLen = 192 + retBytesLen;
    hex += word(BigInt(bodyLen));
    hex += word(MAGIC);
    hex += word(e.status === "success" ? 1n : 0n);
    hex += word(e.gasUsed);
    hex += word(e.preBalance);
    hex += word(e.postBalance);
    hex += word(BigInt(retBytesLen));
    hex += retHex;
  }
  return hex;
}

function decodeSolverBatchCallInput(dataHex: string): Array<{ profitToken: string; calldata: string }> {
  // Binary layout from encodeSolverBatchCalldata:
  // [0xba7c1000:4] then repeated [profitToken:32][gasCap:32][len:32][executeCalldata:len]
  const buf = Buffer.from(dataHex.replace(/^0x/, ""), "hex");
  const out: Array<{ profitToken: string; calldata: string }> = [];
  let offset = 4;
  while (offset + 96 <= buf.length) {
    const profitToken = "0x" + buf.subarray(offset + 12, offset + 32).toString("hex");
    const len = Number(BigInt("0x" + buf.subarray(offset + 64, offset + 96).toString("hex")));
    const calldata = "0x" + buf.subarray(offset + 96, offset + 96 + len).toString("hex");
    out.push({ profitToken, calldata });
    offset += 96 + len;
  }
  return out;
}

test("deduplicateSolverBatchItems collapses intra-context duplicates deterministically while preserving 1-to-1 mapping", () => {
  const kA = solverBatchExecutionDedupKey(WETH, 100n, "0xdeadbeef");
  const kB = solverBatchExecutionDedupKey(WETH, 200n, "0xdeadbeef");
  const kC = solverBatchExecutionDedupKey(USDC, 100n, "0xdeadbeef");
  assert.notEqual(kA, kB, "different flashAmount must produce distinct dedup key");
  assert.notEqual(kA, kC, "different profitToken must produce distinct dedup key");

  const items = [
    { id: 0, key: kA },
    { id: 1, key: kB },
    { id: 2, key: kA },
    { id: 3, key: kC },
    { id: 4, key: kB },
    { id: 5, key: kA },
  ];
  const dedup = deduplicateSolverBatchItems(items, (x) => x.key);
  assert.deepEqual(dedup.uniqueItems.map((x) => x.id), [0, 1, 3]);
  assert.deepEqual(dedup.originalToUnique, [0, 1, 0, 2, 1, 0]);
  assert.deepEqual(dedup.groupsByUnique, [[0, 2, 5], [1, 4], [3]]);
  assert.equal(dedup.duplicateCount, 3);
});

test("EthSimulateV1Simulator.simulateBatch deduplicates across envelope boundaries, collapses single-unique batches, and strictly isolates prefix/stateDiff contexts", async () => {
  const rpcCalls: Array<{
    readonly callsCount: number;
    readonly batchItemsPerCall: number[];
    readonly prefixCount: number;
    readonly hasStateDiff: boolean;
  }> = [];

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const parsed = JSON.parse(body) as { id: number; method: string; params: any[] };
      const p0 = parsed.params[0];
      const bsc = p0.blockStateCalls[0];
      const calls = bsc.calls as Array<{ to: string; data: string }>;
      const batchCallIndices: number[] = [];
      const batchItemsPerCall: number[] = [];
      for (let i = 0; i < calls.length; i++) {
        if (calls[i]!.data.toLowerCase().startsWith("0xba7c1000")) {
          batchCallIndices.push(i);
          batchItemsPerCall.push(decodeSolverBatchCallInput(calls[i]!.data).length);
        }
      }
      const prefixCount = batchCallIndices.length > 0 ? batchCallIndices[0]! : Math.max(0, calls.length - 3);
      const hasStateDiff = Boolean(bsc.stateOverrides?.[POOL]?.stateDiff);
      rpcCalls.push({
        callsCount: calls.length,
        batchItemsPerCall,
        prefixCount,
        hasStateDiff,
      });

      const blockHeader = {
        number: bsc.blockOverrides.number,
        hash: "0x" + "bb".repeat(32),
        parentHash: BLOCK_HASH,
        timestamp: bsc.blockOverrides.time,
        gasLimit: bsc.blockOverrides.gasLimit,
        baseFeePerGas: bsc.blockOverrides.baseFeePerGas,
      };

      let result: unknown;
      if (batchCallIndices.length === 0) {
        const balanceTag = keccak256(toUtf8Bytes("mev.static-balance-observer.result.v3"));
        const obsWord = (val: bigint) => balanceTag + val.toString(16).padStart(64, "0");
        const profitBoost = hasStateDiff ? 9_000n : prefixCount > 0 ? 7_000n : 5_000n;
        const outCalls: any[] = [];
        for (let p = 0; p < prefixCount; p++) {
          outCalls.push({ status: "0x1", gasUsed: "0x5208", returnData: "0x", logs: [] });
        }
        outCalls.push({ status: "0x1", gasUsed: "0x5208", returnData: obsWord(1_000n), logs: [] });
        outCalls.push({ status: "0x1", gasUsed: "0x30d40", returnData: "0x", logs: [] });
        outCalls.push({ status: "0x1", gasUsed: "0x5208", returnData: obsWord(1_000n + profitBoost), logs: [] });
        result = [{ ...blockHeader, calls: outCalls }];
      } else {
        const outCalls: any[] = [];
        for (let p = 0; p < prefixCount; p++) {
          outCalls.push({ status: "0x1", gasUsed: "0x5208", returnData: "0x", logs: [] });
        }
        for (const bIdx of batchCallIndices) {
          const decoded = decodeSolverBatchCallInput(calls[bIdx]!.data);
          const ret = encodeSolverBatchProbeResponse(
            decoded.map((item, k) => {
              let fp = 0n;
              for (let b = 2; b < item.calldata.length; b += 2) {
                fp = (fp * 31n + BigInt(parseInt(item.calldata.slice(b, b + 2), 16))) % 10_000n;
              }
              const seed = fp > 0n ? fp : BigInt(k + 1);
              const bonus = hasStateDiff ? 100_000n : prefixCount > 0 ? 50_000n : 0n;
              return {
                status: "success" as const,
                gasUsed: 180_000n,
                preBalance: 1_000n,
                postBalance: 1_000n + seed * 100n + bonus,
              };
            }),
          );
          outCalls.push({ status: "0x1", gasUsed: "0x100000", returnData: ret, logs: [] });
        }
        result = [{ ...blockHeader, calls: outCalls }];
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const rpcUrl = `http://127.0.0.1:${addr.port}`;

  const sim = new EthSimulateV1Simulator(rpcUrl, EXECUTOR, OWNER, undefined, false, undefined, {
    solverBatchProbe: true,
  });

  try {

  const controller = new AbortController();
  const baseCtx = {
    source: SOURCE,
    header: HEADER,
    signal: controller.signal,
    deadlineAtMs: Date.now() + 10_000,
    captureAmountEvidence: true,
  };

  // 1. Cross-envelope dedup: 12 plans with only 6 unique executions (> envCap 8 before dedup, <= 8 after dedup!).
  // Must execute in strictly 1 RPC with 6 total items (NOT 2 RPCs with 12 items)!
  const unique6 = [1n, 2n, 3n, 4n, 5n, 6n].map((n) => makeRawPlan(n * 1_000n, Number(n)));
  const batch12 = [
    unique6[0]!, unique6[1]!, unique6[2]!, unique6[3]!,
    unique6[4]!, unique6[5]!, unique6[0]!, unique6[2]!,
    unique6[4]!, unique6[1]!, unique6[3]!, unique6[5]!,
  ];
  const res12 = await sim.simulateBatch(batch12, baseCtx);
  assert.equal(res12.length, 12);
  assert.equal(rpcCalls.length, 1, "12 plans with 6 unique items must collapse into 1 eth_simulateV1 RPC instead of 2");
  assert.equal(
    rpcCalls[0]!.batchItemsPerCall.reduce((a, b) => a + b, 0),
    6,
    "exact 6 unique items must be executed on EVM",
  );
  // Verify exact 1-to-1 restoration for every duplicate index.
  assert.equal(res12[6]!.grossProfit, res12[0]!.grossProfit);
  assert.equal(res12[7]!.grossProfit, res12[2]!.grossProfit);
  assert.equal(res12[11]!.grossProfit, res12[5]!.grossProfit);
  assert.notEqual(res12[0]!.grossProfit, res12[1]!.grossProfit);

  // 2. Single-unique collapse: 4 identical plans collapse to 1 standalone sim (0 SolverBatchProbe wrapper!).
  rpcCalls.length = 0;
  const dup4 = [unique6[0]!, unique6[0]!, unique6[0]!, unique6[0]!];
  const resDup4 = await sim.simulateBatch(dup4, baseCtx);
  assert.equal(resDup4.length, 4);
  assert.equal(rpcCalls.length, 1);
  assert.deepEqual(rpcCalls[0]!.batchItemsPerCall, [], "1 unique plan must use standalone single-plan fast path");
  for (const r of resDup4) {
    assert.equal(r.success, true);
    assert.equal(r.grossProfit, 5_000n);
  }

  // 3. Strict state isolation: same plans under canonical, Backrun prefix, and State-Stream stateDiff NEVER share results!
  rpcCalls.length = 0;
  const pair = [unique6[0]!, unique6[1]!];
  const [rCanonical, rBackrun, rStateStream] = await Promise.all([
    sim.simulateBatch(pair, baseCtx),
    sim.simulateBatch(pair, {
      ...baseCtx,
      prefixCalls: [{ from: OWNER, to: POOL, data: "0xdeadbeef", value: "0x0", gas: "0x5208" }],
    }),
    sim.simulateBatch(pair, {
      ...baseCtx,
      extraStateDiffOverrides: {
        [POOL]: { ["0x" + "01".repeat(32)]: "0x" + "02".repeat(32) },
      },
    }),
  ]);
  assert.equal(rpcCalls.length, 3, "distinct contexts must execute 3 isolated RPCs");
  assert.notEqual(rCanonical[0]!.grossProfit, rBackrun[0]!.grossProfit);
  assert.notEqual(rBackrun[0]!.grossProfit, rStateStream[0]!.grossProfit);
  assert.equal(rStateStream[0]!.grossProfit - rCanonical[0]!.grossProfit, 100_000n);

  // 4. Coalesced `simulate()` (concurrent BlockScan workers) deduplicates AND isolates per-worker aborts!
  rpcCalls.length = 0;
  const abortWorkerA = new AbortController();
  const activeWorkerB = new AbortController();
  const pA1 = sim.simulate(unique6[0]!, { ...baseCtx, signal: abortWorkerA.signal });
  const pB1 = sim.simulate(unique6[0]!, { ...baseCtx, signal: activeWorkerB.signal }); // exact duplicate of pA1
  const pA2 = sim.simulate(unique6[1]!, { ...baseCtx, signal: activeWorkerB.signal });
  const pB2 = sim.simulate(unique6[1]!, { ...baseCtx, signal: activeWorkerB.signal }); // exact duplicate of pA2
  // Abort worker A immediately before the 2ms coalescing flush; worker B's duplicate MUST STILL succeed!
  abortWorkerA.abort(new Error("worker A cancelled"));
  const [sA1, sB1, sA2, sB2] = await Promise.allSettled([pA1, pB1, pA2, pB2]);
  assert.equal(sA1.status, "rejected");
  assert.equal(sB1.status, "fulfilled");
  assert.equal(sA2.status, "fulfilled");
  assert.equal(sB2.status, "fulfilled");
  assert.equal(rpcCalls.length, 1, "4 coalesced workers with 2 unique plans must send 1 RPC");
  assert.equal(
    rpcCalls[0]!.batchItemsPerCall.reduce((a, b) => a + b, 0),
    2,
    "only 2 unique plans must run on EVM in coalesced envelope",
  );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("BlockScan amount selector routes multi-point coarse & parabolic refine waves directly to simulateBatch while keeping p-point early stop", async () => {
  const singleCalls: bigint[] = [];
  const batchCalls: bigint[][] = [];

  // Concave profit curve peaking around 50n * P (with P = 1_000n -> peak at 50_000n).
  const profitFor = (amt: bigint): bigint => {
    const peak = 50_000n;
    const diff = amt >= peak ? amt - peak : peak - amt;
    const maxP = 10_000n;
    const loss = (diff * diff) / 300_000n;
    return loss < maxP ? maxP - loss : 0n;
  };
  const mockSim = (plan: ResolvedPlan): SimulationResult => {
    const profit = profitFor(plan.flashAmount);
    if (profit <= 0n) {
      return {
        success: false,
        profitToken: plan.profitToken,
        grossProfit: 0n,
        gasUsed: 0n,
        netProfit: 0n,
        calldata: "0x1234",
        scriptHex: "0x1234",
        revertReason: "reverted",
        failure: { kind: "revert", code: "TRANSACTION_REVERTED", cause: new Error("reverted") },
      };
    }
    return {
      success: true,
      profitToken: plan.profitToken,
      grossProfit: profit,
      gasUsed: 150_000n,
      netProfit: profit,
      calldata: "0x1234",
      scriptHex: "0x1234",
    };
  };

  const edge: TokenEdge = Object.freeze({
    canonicalEdgeId: "edge-bs-1" as TokenEdge["canonicalEdgeId"],
    instanceKey: "edge-bs-1",
    adapterId: "fixture",
    target: POOL,
    tokenIn: WETH,
    tokenOut: WETH,
    slotKind: "swap" as const,
    edgeKind: "swap" as const,
    leavesStandingPosition: false,
  });

  const makeStrictSession = () =>
    ({
      source: SOURCE,
      blocksPrefixInversion: () => true,
      buildRuntimeAmountLeg: () => ({
        target: POOL,
        tokenIn: WETH,
        tokenOut: WETH,
        data: "0x12345678",
      }),
      fundingChoices: () => [{ actionAdapterId: "flash-test", fundingId: "f1", amount: 10_000_000n }],
      buildFundingRoot: (req: any) => ({
        adapterId: req.actionAdapterId,
        target: POOL,
        tokenIn: req.asset,
        tokenOut: req.asset,
        amount: req.amount,
        params: { fundingId: req.fundingId },
        children: req.children,
      }),
    }) as any;

  const makePlan = (p: bigint): any => ({
    templateName: "bs-test",
    maxFlashAmount: 10_000_000n,
    tokenPath: { edges: [edge] },
    opportunity: {
      kind: "block-scan-arb",
      flashToken: WETH,
      profitToken: WETH,
      targetNetProfit: 1n,
      seedEdges: ["edge-bs-1"],
      searchSeed: { searchCenter: p },
    },
  });

  // 1. Default mode (parallelCoarseGrid: false): Wave 1 (P) uses single simulate, Wave 2 (10P,100P,1000P) + Wave 3 (refine) use explicit simulateBatch!
  const simRejects = new BlockScanSimRejectCache();
  const factory = createBlockScanLiveAmountSelectorFactory({
    executor: EXECUTOR,
    quoteConcurrency: 4,
    simRejects,
  });
  const solver = factory({
    source: SOURCE,
    workerIndex: 0,
    simulate: async (plan) => {
      singleCalls.push(plan.flashAmount);
      return mockSim(plan);
    },
    simulateBatch: async (plans) => {
      batchCalls.push(plans.map((p) => p.flashAmount));
      return plans.map(mockSim);
    },
  });

  const stubState = {
    call: async () => "0x",
    getStorageAt: async () => "0x" + "00".repeat(32),
    getCode: async () => "0x6000",
    getBalance: async () => 0n,
    getBlockNumber: async () => SOURCE.number,
  } as any;

  const winner = await solver.solve(makePlan(1_000n), stubState, { executor: EXECUTOR } as any, {
    deferPhase2Sim: true,
    strictSession: makeStrictSession(),
    deadlineAtMs: Date.now() + 10_000,
    gssMaxTries: 4,
  });
  assert.ok(winner.netProfit > 0n);
  assert.ok(selectedBlockScanAmountSimulation(winner), "batch winner must retain selectedBlockScanAmountSimulation evidence");
  assert.deepEqual(singleCalls, [1_000n], "ONLY Wave-1 seed P should call single simulate()");
  assert.equal(batchCalls.length, 2, "Wave-2 upper coarse and Wave-3 parabolic refine must each dispatch 1 explicit simulateBatch()");
  assert.deepEqual(batchCalls[0], [10_000n, 100_000n, 1_000_000n]);
  assert.equal(batchCalls[1]!.length, SOLVER_BATCH_MAX_ITEMS_PER_CALL);

  // 2. Seed P early-stop: when P reverts, simulateBatch MUST NOT be called at all and simRejects MUST record the revert!
  singleCalls.length = 0;
  batchCalls.length = 0;
  const solverFail = factory({
    source: SOURCE,
    workerIndex: 0,
    simulate: async (plan) => {
      singleCalls.push(plan.flashAmount);
      return mockSim({ ...plan, flashAmount: 9_999_999n }); // forces revert
    },
    simulateBatch: async (plans) => {
      batchCalls.push(plans.map((p) => p.flashAmount));
      return plans.map(mockSim);
    },
  });
  await assert.rejects(() =>
    solverFail.solve(makePlan(1_000n), stubState, { executor: EXECUTOR } as any, {
      deferPhase2Sim: true,
      strictSession: makeStrictSession(),
      deadlineAtMs: Date.now() + 10_000,
      gssMaxTries: 4,
    }),
  );
  assert.deepEqual(singleCalls, [1_000n]);
  assert.equal(batchCalls.length, 0, "failed seed P must early-stop before launching any upper coarse batch");

  // 3. parallelCoarseGrid: true -> Wave 1 [P, 10P, 100P, 1000P] AND Wave 2 refine BOTH run via explicit simulateBatch (0 single simulate calls)!
  singleCalls.length = 0;
  batchCalls.length = 0;
  const winnerParallel = await solver.solve(makePlan(1_000n), stubState, { executor: EXECUTOR } as any, {
    deferPhase2Sim: true,
    parallelCoarseGrid: true,
    strictSession: makeStrictSession(),
    deadlineAtMs: Date.now() + 10_000,
    gssMaxTries: 4,
  });
  assert.ok(winnerParallel.netProfit > 0n);
  assert.equal(singleCalls.length, 0, "parallelCoarseGrid must execute all waves through explicit simulateBatch");
  assert.equal(batchCalls.length, 2);
  assert.deepEqual(batchCalls[0], [1_000n, 10_000n, 100_000n, 1_000_000n]);
  assert.equal(batchCalls[1]!.length, SOLVER_BATCH_MAX_ITEMS_PER_CALL);
});

test("AST boundary guard blocks removing shared batch dedup or BlockScan simulateBatch wiring", () => {
  const brokenEthSim = `export class EthSimulateV1Simulator { async simulateBatch() {} }`;
  const ethViolations = executionBoundaryViolations("src/searcher/simulator/eth-simulate-v1.ts", brokenEthSim);
  assert.ok(ethViolations.some((v) => v.includes("deduplicateSolverBatchItems")));

  const brokenBlockScanSel = `export function createBlockScanSimAmountSelector() { return createSimAmountSelector({ evaluate() {} }); }`;
  const bsViolations = executionBoundaryViolations(
    "src/searcher/simulator/blockscan-sim-amount-selector.ts",
    brokenBlockScanSel,
  );
  assert.ok(bsViolations.some((v) => v.includes("simulateBatch")));
});

test("Phase E: shared SolverSearchSession is source-invariant and E2 boundary guards block unilateral bypasses & protocol-side direct submission", () => {
  // 1. Source-invariance behavioral check: two independent sessions with identical algorithmic facts
  // produce byte-identical coarse grids, deduplication groups, and parabolic refinement points.
  const grid = [5_000_000_000_000_000n, 20_000_000_000_000_000n, 80_000_000_000_000_000n, 320_000_000_000_000_000n];
  const sessionA = createSolverSearchSession({ coarseGridWeth: grid });
  const sessionB = createSolverSearchSession({ coarseGridWeth: grid });

  const coarseA = sessionA.buildCoarseSchedule({ cycleIndex: 0, flashToken: WETH, maxFlashAmount: 100_000_000_000_000_000n });
  const coarseB = sessionB.buildCoarseSchedule({ cycleIndex: 0, flashToken: WETH, maxFlashAmount: 100_000_000_000_000_000n });
  assert.deepEqual(coarseA, coarseB);
  assert.ok(coarseA.every((p) => p.amountInRaw <= 100_000_000_000_000_000n));

  sessionA.recordEvaluatedCoarseGrid(0, coarseA.map((p) => p.amountInRaw));
  sessionB.recordEvaluatedCoarseGrid(0, coarseB.map((p) => p.amountInRaw));

  const samples = [
    { amount: coarseA[0]!.amountInRaw, profit: 1_000_000_000_000_000n },
    { amount: coarseA[1]!.amountInRaw, profit: 3_500_000_000_000_000n },
    { amount: coarseA[2]!.amountInRaw, profit: 2_800_000_000_000_000n },
  ];
  const refA = sessionA.selectRefinementPoints({
    cycleIndex: 0,
    bestAmountInRaw: coarseA[1]!.amountInRaw,
    maxFlashAmount: 100_000_000_000_000_000n,
    samples,
    count: 4,
  });
  const refB = sessionB.selectRefinementPoints({
    cycleIndex: 0,
    bestAmountInRaw: coarseB[1]!.amountInRaw,
    maxFlashAmount: 100_000_000_000_000_000n,
    samples,
    count: 4,
  });
  assert.deepEqual(refA, refB);
  assert.equal(refA.length, 4);

  const dedupRes = sessionA.deduplicateBatch(["a", "b", "a", "c", "b"], (x) => x);
  assert.deepEqual(dedupRes.uniqueItems, ["a", "b", "c"]);
  assert.deepEqual(dedupRes.originalToUnique, [0, 1, 0, 2, 1]);
  assert.equal(dedupRes.duplicateCount, 2);

  // 2. E2 counterexample: ANY newly created file under claim/ or venues/ holding a router or calling .submit() is BLOCKED!
  const rogueClaimViolations = executionBoundaryViolations(
    "src/searcher/claim/rogue-claim-submitter.ts",
    `export async function rogue(router: any, sub: any) { return await router.submit(sub); }`,
  );
  assert.ok(
    rogueClaimViolations.some((v) => v.includes("submit")),
    `rogue claim submitter must be blocked, got: ${rogueClaimViolations.join("; ")}`,
  );

  const rogueVenueViolations = executionBoundaryViolations(
    "src/searcher/venues/rogue-venue-channel.ts",
    `import { BuilderBundleExecutor } from "../execution/builder-bundle-channel.js";
     export function rogue() { return BuilderBundleExecutor; }`,
  );
  assert.ok(
    rogueVenueViolations.some((v) => v.includes("BuilderBundleExecutor")),
    `rogue venue transport import must be blocked, got: ${rogueVenueViolations.join("; ")}`,
  );

  // 3. E1 counterexample: victim-evaluator.ts calling raw coarseAmounts / selectRefinementBatch directly is BLOCKED!
  const rawEvalBypass = executionBoundaryViolations(
    "src/searcher/backrun/victim-evaluator.ts",
    `import { coarseAmounts, selectRefinementBatch } from "../simulator/sim-amount-search.js";
     export function bad(x: any) { return [coarseAmounts(x, null), selectRefinementBatch(x)]; }`,
  );
  assert.ok(rawEvalBypass.some((v) => v.includes("coarseAmounts")));
  assert.ok(rawEvalBypass.some((v) => v.includes("selectRefinementBatch")));
  assert.ok(rawEvalBypass.some((v) => v.includes("createSolverSearchSession")));

  // 4. E2 counterexample: backrun-targets.ts branching on protocol-specific literal "claim:" is BLOCKED!
  const claimPrefixLeak = executionBoundaryViolations(
    "src/searcher/execution/backrun-targets.ts",
    `export function backrunTargets(wave: any) { return wave.replacementUuid.startsWith("claim:"); }`,
  );
  assert.ok(
    claimPrefixLeak.some((v) => v.includes('"claim:"')),
    `protocol-name literal check in backrun-targets.ts must be blocked, got: ${claimPrefixLeak.join("; ")}`,
  );
});
