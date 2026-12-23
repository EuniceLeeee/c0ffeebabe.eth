import assert from "node:assert/strict";
import test from "node:test";
import { ethers } from "ethers";
import { RuntimeAmountProgram, runtimeAmountFlowAdapter } from "../../adapters/runtime-amount-program.js";
import { register } from "../../adapters/registry.js";
import { compilePlan } from "../../shared/compiler/compiler.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { buildExecuteCalldata, loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import { isBotVmV4CompactDynamicScript } from "../../shared/executor/botvm-v4-dynamic-compiler.js";
import { blockScanRouteId } from "../blockscan-route-identity.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { BackrunOverlayGraph, type NativeJointGraphSession } from "../backrun/backrun-overlay-graph.js";
import { verifyRustEnumerationArtifact } from "../detector/blockscan-rust-artifact.js";
import type { BackrunBlockHeader, BackrunPendingTxEvent, BackrunPostVictimEdgeQuote } from "../backrun/types.js";
import {
  extractSingleOverlayBasePath,
  VictimOverlayEvaluator,
  type BackrunRouteCompiler,
} from "../backrun/victim-evaluator.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { SimulationResult } from "../simulator/botvm-simulator.js";
import type { DirectRevertEvidence } from "../simulator/direct-revert-hop.js";
import {
  buildEthSimulateV1ExecutionInput,
  type EthSimulateV1SimulationResult,
  type EthSimulateV1Simulator,
  type ParametricCycleSimulationRequest,
} from "../simulator/eth-simulate-v1.js";
import type { SanitizedStateDiffOverrides } from "../simulator/state-diff-override.js";
import type { ResolvedPlan } from "../solver/solver.js";

register(runtimeAmountFlowAdapter);

const WETH = ADDR.WETH.toLowerCase();
const USDC = ADDR.USDC.toLowerCase();
const DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
const E18 = 10n ** 18n;
const E6 = 10n ** 6n;
const EXECUTOR = "0x9999999999999999999999999999999999999999";
const OWNER = "0x8888888888888888888888888888888888888888";
const FEEDER_ADDR = "0xe844701934d9c6085b292e428f41b911cc0b3872";
const BROKEN_7AC2_POOL = "0x7ac2000000000000000000000000000000007ac2";
const HEALTHY_BASE_POOL = "0xbeef00000000000000000000000000000000beef";
const STATE_DIFF_DEP_ADDR = "0xdead00000000000000000000000000000000d3ad";
const HEAD_HASH_1 = "0x" + "11".repeat(32);
const HEAD_HASH_2 = "0x" + "22".repeat(32);

const mkAddr = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;

function decodeBigUintWords(words: Uint32Array, start: number, end: number): bigint {
  let acc = 0n;
  for (let i = end - 1; i >= start; i--) {
    acc = (acc << 32n) | BigInt(words[i]! >>> 0);
  }
  return acc;
}

function createTsFallbackJointSession(): NativeJointGraphSession {
  interface SlotEdge {
    from: number;
    to: number;
    pool: number;
    hasValue: number;
    num: bigint;
    den: bigint;
  }
  const slots: Array<SlotEdge | undefined> = [];
  return {
    resetAndEnumerate(input: Record<string, unknown>) {
      slots.length = 0;
      const from = input.from as Uint32Array;
      const to = input.to as Uint32Array;
      const pool = input.pool as Uint32Array;
      const hasValue = input.hasValue as Uint8Array;
      const words = input.bigintWords as Uint32Array;
      const offsets = input.bigintOffsets as Uint32Array;
      for (let i = 0; i < from.length; i++) {
        const b = i * 4;
        slots[i] = {
          from: from[i]!,
          to: to[i]!,
          pool: pool[i]!,
          hasValue: hasValue[i]!,
          num: decodeBigUintWords(words, offsets[b]!, offsets[b + 1]!),
          den: decodeBigUintWords(words, offsets[b + 1]!, offsets[b + 2]!) || 1n,
        };
      }
      return {};
    },
    updateAndEnumerate(input: Record<string, unknown>) {
      const indices = input.indices as Uint32Array;
      const from = input.from as Uint32Array;
      const to = input.to as Uint32Array;
      const pool = input.pool as Uint32Array;
      const hasValue = input.hasValue as Uint8Array;
      const words = input.bigintWords as Uint32Array;
      const offsets = input.bigintOffsets as Uint32Array;
      for (let i = 0; i < indices.length; i++) {
        const b = i * 4;
        slots[indices[i]!] = {
          from: from[i]!,
          to: to[i]!,
          pool: pool[i]!,
          hasValue: hasValue[i]!,
          num: decodeBigUintWords(words, offsets[b]!, offsets[b + 1]!) || 1n,
          den: decodeBigUintWords(words, offsets[b + 1]!, offsets[b + 2]!) || 1n,
        };
      }
      return {};
    },
    enumerateWithOverlay(
      input: Record<string, unknown>,
      onCycle: (indices: number[], num: bigint, den: bigint) => void,
    ) {
      const view = slots.map((s) => (s ? { ...s } : undefined));
      const indices = input.indices as Uint32Array;
      const hasValue = input.hasValue as Uint8Array;
      const words = input.bigintWords as Uint32Array;
      const offsets = input.bigintOffsets as Uint32Array;
      const overlaySet = new Set<number>();
      for (let i = 0; i < indices.length; i++) {
        const slot = indices[i]!;
        const cur = view[slot];
        if (!cur) continue;
        const b = i * 4;
        cur.hasValue = hasValue[i]!;
        if (cur.hasValue) {
          cur.num = decodeBigUintWords(words, offsets[b]!, offsets[b + 1]!);
          cur.den = decodeBigUintWords(words, offsets[b + 1]!, offsets[b + 2]!) || 1n;
          overlaySet.add(slot);
        }
      }
      const funding = Array.from((input.fundingTokens as Uint32Array | undefined) ?? []);
      const maxHops = Number(input.maxHops ?? 4);
      const outByTok = new Map<number, number[]>();
      for (let s = 0; s < view.length; s++) {
        const e = view[s];
        if (!e || !e.hasValue || e.num <= 0n || e.den <= 0n) continue;
        let list = outByTok.get(e.from);
        if (!list) {
          list = [];
          outByTok.set(e.from, list);
        }
        list.push(s);
      }
      for (const startTok of funding) {
        const dfs = (
          curTok: number,
          path: number[],
          usedPools: Set<number>,
          visitedToks: Set<number>,
          num: bigint,
          den: bigint,
        ) => {
          if (path.length >= maxHops) return;
          for (const s of outByTok.get(curTok) ?? []) {
            const e = view[s]!;
            if (usedPools.has(e.pool)) continue;
            const nextNum = num * e.num;
            const nextDen = den * e.den;
            const nextPath = [...path, s];
            if (e.to === startTok) {
              if (nextPath.length >= 2 && nextNum > nextDen && nextPath.some((id) => overlaySet.has(id))) {
                onCycle(nextPath, nextNum, nextDen);
              }
              continue;
            }
            if (visitedToks.has(e.to)) continue;
            usedPools.add(e.pool);
            visitedToks.add(e.to);
            dfs(e.to, nextPath, usedPools, visitedToks, nextNum, nextDen);
            visitedToks.delete(e.to);
            usedPools.delete(e.pool);
          }
        };
        dfs(startTok, [], new Set(), new Set([startTok]), 1n, 1n);
      }
      return {};
    },
  };
}

function createOverlayGraph(): BackrunOverlayGraph {
  try {
    verifyRustEnumerationArtifact();
    return new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  } catch {
    return new BackrunOverlayGraph({ hopTokensPerStep: 0, sessionFactory: createTsFallbackJointSession });
  }
}

const makeHead = (number: number, hash: string): BackrunBlockHeader => ({
  number,
  hash,
  parentHash: "0x" + "00".repeat(32),
  timestamp: 1_766_000_000 + number * 12,
  baseFeePerGas: 1_000_000_000n,
  gasLimit: 36_000_000n,
  gasUsed: 15_000_000n,
});

const makeEdge = (
  id: string,
  pool: string,
  tokenIn: string,
  tokenOut: string,
  extra?: Partial<TokenEdge>,
): TokenEdge => ({
  canonicalEdgeId: id as TokenEdge["canonicalEdgeId"],
  adapterId: "univ2-swap",
  instanceKey: pool.toLowerCase(),
  poolId: pool.toLowerCase(),
  target: pool.toLowerCase(),
  tokenIn: tokenIn.toLowerCase(),
  tokenOut: tokenOut.toLowerCase(),
  slotKind: "swap",
  edgeKind: "swap",
  leavesStandingPosition: false,
  stateResourceKey: `pool:${pool.toLowerCase()}`,
  ...extra,
});

const applyEdgesToGraph = (
  graph: BackrunOverlayGraph,
  head: BackrunBlockHeader,
  rows: ReadonlyArray<{ readonly edge: TokenEdge; readonly amountIn?: bigint; readonly amountOut?: bigint }>,
): void => {
  const src = { number: head.number, hash: head.hash, generation: head.number };
  const midRows = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    if (r.amountIn !== undefined && r.amountOut !== undefined) {
      const eid = r.edge.canonicalEdgeId!;
      midRows.set(eid, {
        edgeId: eid,
        status: "quoted",
        effectiveMid: Number(r.amountOut) / Number(r.amountIn),
        amountIn: r.amountIn,
        amountOut: r.amountOut,
        instanceKey: r.edge.instanceKey,
        tokenIn: r.edge.tokenIn,
        tokenOut: r.edge.tokenOut,
      });
    }
  }
  graph.applyPricing({
    sourceBlock: src.number,
    sourceBlockHash: src.hash,
    generation: src.generation,
    graph: { edges: Object.freeze(rows.map((r) => r.edge)) },
    effectiveMids: {
      source: src,
      reference: "default" as const,
      referenceWethInput: 1n,
      complete: true,
      wallMs: 0,
      rows: midRows,
    },
  } as never);
};

const mkRevertFailure = () => ({
  kind: "revert" as const,
  code: "TRANSACTION_REVERTED" as const,
  cause: Object.assign(new Error("final simulation transaction reverted"), {
    kind: "revert",
    code: "TRANSACTION_REVERTED",
  }),
});

const mkDummyPlan = (amount: bigint, templateName = "test-plan"): ResolvedPlan => ({
  root: {
    adapterId: "runtime-amount-flow",
    target: EXECUTOR,
    tokenIn: WETH,
    tokenOut: WETH,
    amount,
    params: {},
    children: [],
  },
  flashAmount: amount,
  profitToken: WETH,
  netProfit: 0n,
  templateName,
});

const validExecCalldata = buildExecuteCalldata(new Uint8Array([0x00]));
// Valid BotVM v4 compact dynamic script (opcode 0x13) for simulateParametricCycles tests
const v4CompactCalldata = buildExecuteCalldata(new Uint8Array([0x13]));
assert.equal(isBotVmV4CompactDynamicScript(v4CompactCalldata), true);

const dummyClassify = () => ({
  triggeredEdgeIds: [] as string[],
  directPhysicalEdgeIds: [] as string[],
  dependencyEdgeIds: [] as string[],
  rawTouchedEdgeIds: [] as string[],
  rawTouchedPoolKeys: [] as string[],
  rawTouchedAddresses: [] as string[],
});

const dummyRpc = {
  postBatch: async () => [],
  postSingle: async () => ({ id: 1, result: [] }),
};

const feederStateDiff: SanitizedStateDiffOverrides = Object.freeze({
  [FEEDER_ADDR]: Object.freeze({
    ["0x" + "01".repeat(32)]: "0x" + "aa".repeat(32),
  }),
});

test("1(a). Level 1 watermark: clone 1 (0x7ac2 + PropAMM A) fails at p (revert OR executed gross<=0) -> clones 2..11 skipped BEFORE selectShortProtectedR3aCycles, freeing seats for real cycles", async () => {
  const head = makeHead(26_700_001, HEAD_HASH_1);
  const graph = createOverlayGraph();

  const propEdges: TokenEdge[] = [];
  for (let i = 1; i <= 11; i++) {
    propEdges.push(makeEdge(`prop-${i}`, mkAddr(0x1000 + i), WETH, USDC));
  }
  const brokenBase = makeEdge("base-7ac2", BROKEN_7AC2_POOL, USDC, WETH);
  const healthyBase = makeEdge("base-healthy", HEALTHY_BASE_POOL, USDC, WETH);

  // Broken base advertises huge fake spread (+600 bps) so [prop-1..11, base-7ac2] crowd all 5 seats;
  // healthy base advertises realistic +80 bps below them.
  applyEdgesToGraph(graph, head, [
    ...propEdges.map((edge) => ({ edge })),
    { edge: brokenBase, amountIn: 3_000n * E6, amountOut: (E18 * 10_600n) / 10_000n },
    { edge: healthyBase, amountIn: 3_000n * E6, amountOut: (E18 * 10_080n) / 10_000n },
  ]);

  const simRejectCache = new BlockScanSimRejectCache();
  const simulatedCyclesByFrame: string[][] = [];

  const mockSim = {
    simulateBatch: async (plans: readonly ResolvedPlan[]) =>
      plans.map((p): EthSimulateV1SimulationResult => {
        simulatedCyclesByFrame[simulatedCyclesByFrame.length - 1]!.push(p.templateName);
        if (p.templateName.includes("base-7ac2")) {
          return {
            success: false,
            profitToken: WETH,
            grossProfit: 0n,
            gasUsed: 0n,
            netProfit: 0n,
            calldata: validExecCalldata,
            scriptHex: "0x00",
            revertReason: "final simulation transaction reverted",
            failure: mkRevertFailure(),
          };
        }
        return {
          success: true,
          profitToken: WETH,
          preProfitTokenBalance: 5n * E18,
          grossProfit: 2_000_000_000_000_000n,
          gasUsed: 150_000n,
          netProfit: 2_000_000_000_000_000n,
          calldata: validExecCalldata,
          scriptHex: "0x00",
        };
      }),
    simulate: async (): Promise<EthSimulateV1SimulationResult> => ({
      success: true,
      profitToken: WETH,
      preProfitTokenBalance: 5n * E18,
      grossProfit: 2_000_000_000_000_000n,
      gasUsed: 150_000n,
      netProfit: 2_000_000_000_000_000n,
      calldata: validExecCalldata,
      scriptHex: "0x00",
    }),
  } as unknown as EthSimulateV1Simulator;

  const compiler: BackrunRouteCompiler = {
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    compileStartupPrefixInput: () => null,
    simulator: mockSim,
    resolveCycleFlashRotations: (edgeIds) => [
      { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
    ],
    compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
      executeCalldataHex: validExecCalldata,
      profitToken: WETH,
      rotatedEdgeIds: edgeIds,
      plan: mkDummyPlan(amountIn ?? amountInWeth, edgeIds.join("->")),
    }),
  };

  const evaluator = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: compiler,
    simRejectCache,
    coarseGridWeth: [10_000_000_000_000_000n], // 0.01 WETH seed p
    stateStreamMaxCyclesToEvaluate: 5,
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  // Frame 1: 2 distinct clones (prop-1, prop-2) revert on base-7ac2 -> 2-strike corroboration promotes
  // cross-overlay Level 1 watermark for base-7ac2 while base-healthy succeeds!
  simulatedCyclesByFrame.push([]);
  const rep1 = await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [
      { edgeId: "prop-1", amountIn: E18, amountOut: 3_000n * E6 },
      { edgeId: "prop-2", amountIn: E18, amountOut: 3_000n * E6 },
    ],
  });
  assert.equal(rep1.outcome, "profitable_opportunity");
  assert.equal(simRejectCache.hasPool(brokenBase), false, "unattributed revert must not ban pool in Level 2");
  assert.equal(
    simRejectCache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: `|${WETH}->${USDC}|base-7ac2`,
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    true,
    "Level 1 watermark must promote cross-overlay after 2 distinct overlays revert on base-7ac2",
  );

  // Frame 2 (same block H1): ALL 11 clones quote <= 3000 USDC/WETH!
  // Without pre-selection filtering, the 11 [prop-i, base-7ac2] cycles (+600 bps) would consume all 5 seats
  // and starve [prop-i, base-healthy] (+80 bps). With Level 1 pre-selection filtering, all 11 clones are
  // O(1) skipped BEFORE selectShortProtectedR3aCycles and base-healthy immediately gets evaluated & wins!
  const frame2Quotes: BackrunPostVictimEdgeQuote[] = propEdges.map((e, idx) => ({
    edgeId: e.canonicalEdgeId!,
    // Mix of exact-equal, half-scale exact-equal, and strictly worse quotes (all <= 3000 USDC/WETH)
    amountIn: idx % 2 === 0 ? E18 : E18 / 2n,
    amountOut: idx % 2 === 0 ? 3_000n * E6 - BigInt(idx) : 1_500n * E6 - BigInt(idx),
  }));
  simulatedCyclesByFrame.push([]);
  const rep2 = await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 2,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: frame2Quotes,
  });

  assert.equal(rep2.outcome, "profitable_opportunity");
  assert.ok(rep2.winningWave?.edgeIds.includes("base-healthy"), "healthy cycle must claim freed R3a seat and win");
  assert.equal(
    rep2.diagnostics?.rejectCacheSkippedOverlayWatermark,
    11,
    "all 11 watermarked clone cycles must be skipped O(1) before selectShortProtectedR3aCycles",
  );
  assert.equal(
    simulatedCyclesByFrame[1]!.some((name) => name.includes("base-7ac2")),
    false,
    "ZERO watermarked base-7ac2 clone cycles may reach R3a simulation",
  );
  assert.ok(
    simulatedCyclesByFrame[1]!.some((name) => name.includes("base-healthy")),
    "real healthy cycle must reach R3a simulation after watermark freed seats",
  );

  // Also prove executed gross<=0n (status 0x1, no revert!) via simulateParametricCycles records Level 1 watermark,
  // while RPC/timeout failures NEVER record a watermark!
  const cacheExecZero = new BlockScanSimRejectCache();
  let paramFailMode: "exec-zero" | "rpc-error" = "rpc-error";
  const v4Simulated: string[] = [];
  const paramSim = {
    simulateParametricCycles: async (reqs: readonly ParametricCycleSimulationRequest<unknown>[]) =>
      reqs.map((req) => {
        const seedPlan = req.coarsePlans[0]!;
        v4Simulated.push(seedPlan.templateName);
        if (paramFailMode === "rpc-error") {
          return {
            bestAmount: seedPlan.flashAmount,
            bestPlan: seedPlan,
            bestResult: {
              success: false,
              profitToken: WETH,
              grossProfit: 0n,
              gasUsed: 0n,
              netProfit: 0n,
              calldata: v4CompactCalldata,
              scriptHex: "0x2005",
              revertReason: "rpc timeout",
              failure: { kind: "timeout", code: "TIMEOUT", cause: new Error("timeout") },
            },
            seedAmount: seedPlan.flashAmount,
            trialsRun: 1,
            fineProbes: [],
            xVertex: null,
          };
        }
        return {
          bestAmount: seedPlan.flashAmount,
          bestPlan: seedPlan,
          bestResult: {
            success: false,
            profitToken: WETH,
            preProfitTokenBalance: 10n * E18,
            grossProfit: 0n,
            gasUsed: 0n,
            netProfit: 0n,
            calldata: v4CompactCalldata,
            scriptHex: "0x2005",
          },
          seedAmount: seedPlan.flashAmount,
          trialsRun: 1,
          fineProbes: [],
          xVertex: null,
        };
      }),
  } as unknown as EthSimulateV1Simulator;

  const evalV4 = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      compileStartupPrefixInput: () => null,
      simulator: paramSim,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
        executeCalldataHex: v4CompactCalldata,
        profitToken: WETH,
        rotatedEdgeIds: edgeIds,
        plan: mkDummyPlan(amountIn ?? amountInWeth, edgeIds.join("->")),
      }),
    },
    simRejectCache: cacheExecZero,
    coarseGridWeth: [10_000_000_000_000_000n],
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  // RPC timeout error must NEVER record watermark (2960 USDC/WETH enumerates only base-7ac2, not base-healthy)
  await evalV4.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 10,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-1", amountIn: E18, amountOut: 2_960n * E6 }],
  });
  assert.equal(
    cacheExecZero.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: `|${WETH}->${USDC}|base-7ac2`,
      overlayAmountIn: E18,
      overlayAmountOut: 2_960n * E6,
    }),
    false,
    "timeout/RPC errors must NEVER record Level 1 watermark",
  );

  // Authentic executed gross<=0n MUST record Level 1 watermark (1-strike!) and skip clone 2 on next frame
  paramFailMode = "exec-zero";
  v4Simulated.length = 0;
  await evalV4.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 11,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-1", amountIn: E18, amountOut: 2_960n * E6 }],
  });
  assert.ok(v4Simulated.length > 0, "simulateParametricCycles must have been invoked for v4 compact script");
  assert.equal(
    cacheExecZero.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: `|${WETH}->${USDC}|base-7ac2`,
      overlayAmountIn: E18,
      overlayAmountOut: 2_960n * E6,
    }),
    true,
    "authentic executed gross<=0n at p MUST record Level 1 watermark",
  );
  v4Simulated.length = 0;
  const repZeroSkip = await evalV4.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 12,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-2", amountIn: E18, amountOut: 2_960n * E6 }],
  });
  assert.equal(repZeroSkip.diagnostics?.rejectCacheSkippedOverlayWatermark, 1);
  assert.equal(v4Simulated.length, 0, "clone 2 at same rate must be skipped before R3a");
});

test("1(b). Exact BigInt rational watermark: +1 wei better rate immediately bypasses watermark (zero floats, high-precision BigInt safe)", async () => {
  // 1. Direct exact BigInt precision test beyond IEEE-754 53-bit float mantissa
  const cache = new BlockScanSimRejectCache();
  const baseIn = 10n ** 24n;
  const baseOut = 3n * 10n ** 24n;
  assert.equal(
    cache.recordOverlayBasePathFailure({
      headHash: HEAD_HASH_1,
      basePathKey: "k-bigint",
      overlayAmountIn: baseIn,
      overlayAmountOut: baseOut,
    }),
    true,
  );
  // Same rate and -1 wei are watermarked
  assert.equal(
    cache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: "k-bigint",
      overlayAmountIn: baseIn,
      overlayAmountOut: baseOut,
    }),
    true,
  );
  assert.equal(
    cache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: "k-bigint",
      overlayAmountIn: baseIn,
      overlayAmountOut: baseOut - 1n,
    }),
    true,
  );
  // +1 wei out of 3e24 (invisible to float64!) MUST bypass watermark!
  assert.equal(
    cache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: "k-bigint",
      overlayAmountIn: baseIn,
      overlayAmountOut: baseOut + 1n,
    }),
    false,
    "+1 wei at 10^24 scale must bypass exact BigInt watermark (zero float precision loss)",
  );
  // Invalid <=0 inputs are safely ignored / never watermarked
  assert.equal(
    cache.recordOverlayBasePathFailure({
      headHash: HEAD_HASH_1,
      basePathKey: "k-invalid",
      overlayAmountIn: 0n,
      overlayAmountOut: 100n,
    }),
    false,
  );
  assert.equal(
    cache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: "k-bigint",
      overlayAmountIn: 0n,
      overlayAmountOut: baseOut,
    }),
    false,
  );

  // 2. End-to-end VictimOverlayEvaluator test: +1 wei better PropAMM quote immediately re-evaluates!
  const head = makeHead(26_700_002, HEAD_HASH_1);
  const graph = createOverlayGraph();
  const propA = makeEdge("prop-a", mkAddr(0x2001), WETH, USDC);
  const propB = makeEdge("prop-b", mkAddr(0x2002), WETH, USDC);
  const brokenBase = makeEdge("base-7ac2", BROKEN_7AC2_POOL, USDC, WETH);
  applyEdgesToGraph(graph, head, [
    { edge: propA },
    { edge: propB },
    { edge: brokenBase, amountIn: 3_000n * E6, amountOut: (E18 * 10_500n) / 10_000n },
  ]);

  const simCache = new BlockScanSimRejectCache();
  let simCount = 0;
  let shouldSucceed = false;
  const evalInst = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      compileStartupPrefixInput: () => null,
      simulator: {
        simulateBatch: async (plans: readonly ResolvedPlan[]) => {
          simCount += plans.length;
          return plans.map((): EthSimulateV1SimulationResult =>
            shouldSucceed
              ? {
                  success: true,
                  profitToken: WETH,
                  preProfitTokenBalance: 5n * E18,
                  grossProfit: 3_000_000_000_000_000n,
                  gasUsed: 150_000n,
                  netProfit: 3_000_000_000_000_000n,
                  calldata: validExecCalldata,
                  scriptHex: "0x00",
                }
              : {
                  success: false,
                  profitToken: WETH,
                  preProfitTokenBalance: 5n * E18,
                  grossProfit: 0n,
                  gasUsed: 0n,
                  netProfit: 0n,
                  calldata: validExecCalldata,
                  scriptHex: "0x00",
                },
          );
        },
        simulate: async (): Promise<EthSimulateV1SimulationResult> => ({
          success: true,
          profitToken: WETH,
          preProfitTokenBalance: 5n * E18,
          grossProfit: 3_000_000_000_000_000n,
          gasUsed: 150_000n,
          netProfit: 3_000_000_000_000_000n,
          calldata: validExecCalldata,
          scriptHex: "0x00",
        }),
      } as unknown as EthSimulateV1Simulator,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
        executeCalldataHex: validExecCalldata,
        profitToken: WETH,
        rotatedEdgeIds: edgeIds,
        plan: mkDummyPlan(amountIn ?? amountInWeth, edgeIds.join("->")),
      }),
    },
    simRejectCache: simCache,
    coarseGridWeth: [10_000_000_000_000_000n],
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  // Frame 1: prop-a fails at 3_000_000_000n
  await evalInst.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-a", amountIn: E18, amountOut: 3_000_000_000n }],
  });
  assert.equal(simCount, 1);

  // Frame 2: prop-b at exact same 3_000_000_000n -> skipped!
  const repSame = await evalInst.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 2,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-b", amountIn: E18, amountOut: 3_000_000_000n }],
  });
  assert.equal(simCount, 1, "same rate must be skipped without calling simulator");
  assert.equal(repSame.diagnostics?.rejectCacheSkippedOverlayWatermark, 1);

  // Frame 3: prop-b improves by +1 wei -> 3_000_000_001n -> MUST bypass watermark & re-evaluate!
  shouldSucceed = true;
  const repBetter = await evalInst.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 3,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-b", amountIn: E18, amountOut: 3_000_000_001n }],
  });
  assert.equal(simCount, 2, "+1 wei better quote must bypass watermark and re-evaluate in R3a");
  assert.equal(repBetter.outcome, "profitable_opportunity");
});

test("1(c). Block head change (advanceBlock) clears overlay watermarks & ephemeral routes WITHOUT wiping persistent revertedPools/revertedRoutes/SimRejectContinuation", async () => {
  const head1 = makeHead(26_700_010, HEAD_HASH_1);
  const head2 = makeHead(26_700_011, HEAD_HASH_2);
  const bsPoolEdge = makeEdge("bs-pool-1", mkAddr(0x3001), WETH, USDC);
  const otherPoolEdge = makeEdge("bs-pool-2", mkAddr(0x3002), USDC, WETH);
  const propEdge = makeEdge("prop-1", mkAddr(0x3003), WETH, USDC);
  const base7ac2 = makeEdge("base-7ac2", BROKEN_7AC2_POOL, USDC, WETH);

  const cache = new BlockScanSimRejectCache();
  const revSim: SimulationResult = {
    success: false,
    profitToken: WETH,
    grossProfit: 0n,
    netProfit: 0n,
    gasUsed: 0n,
    calldata: "0x",
    failure: mkRevertFailure(),
  };
  const pArg = { amount: 100n, p: 100n };
  const bsRoute = blockScanRouteId([bsPoolEdge, otherPoolEdge]);

  assert.equal(cache.record(bsRoute, revSim, pArg), true);
  assert.equal(cache.recordPool(bsPoolEdge, revSim, pArg), true);
  const deltaBefore = cache.takeContinuationDelta();
  assert.deepEqual(deltaBefore, { reset: false, routes: [bsRoute], pools: [bsPoolEdge.instanceKey!] });

  // Add block-scoped ephemeral route + overlay watermark for HEAD_HASH_1
  assert.equal(cache.recordEphemeralRoute(HEAD_HASH_1, "eph-route-1", revSim, pArg), true);
  assert.equal(
    cache.recordOverlayBasePathFailure({
      headHash: HEAD_HASH_1,
      basePathKey: `|${WETH}->${USDC}|base-7ac2`,
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    true,
  );
  assert.equal(cache.hasEphemeralRoute(HEAD_HASH_1, "eph-route-1"), true);
  assert.equal(
    cache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: `|${WETH}->${USDC}|base-7ac2`,
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    true,
  );
  // Ephemeral mutations must NEVER leak into SimRejectContinuation or takeContinuationDelta
  assert.deepEqual(cache.exportContinuation(), {
    version: 1,
    routes: [bsRoute],
    pools: [bsPoolEdge.instanceKey!],
  });
  assert.deepEqual(cache.takeContinuationDelta(), { reset: false, routes: [], pools: [] });

  // Run VictimOverlayEvaluator across head1 -> head2; it must call advanceBlock(), NEVER clear()!
  const graph = createOverlayGraph();
  applyEdgesToGraph(graph, head1, [
    { edge: propEdge },
    { edge: base7ac2, amountIn: 3_000n * E6, amountOut: (E18 * 10_500n) / 10_000n },
  ]);
  let simCalls = 0;
  const evaluator = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      compileStartupPrefixInput: () => null,
      simulator: {
        simulateBatch: async (plans: readonly ResolvedPlan[]) => {
          simCalls += plans.length;
          return plans.map((): EthSimulateV1SimulationResult => ({
            success: false,
            profitToken: WETH,
            grossProfit: 0n,
            gasUsed: 0n,
            netProfit: 0n,
            calldata: validExecCalldata,
            scriptHex: "0x00",
            revertReason: "final simulation transaction reverted",
            failure: mkRevertFailure(),
          }));
        },
      } as unknown as EthSimulateV1Simulator,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
        executeCalldataHex: validExecCalldata,
        profitToken: WETH,
        rotatedEdgeIds: edgeIds,
        plan: mkDummyPlan(amountIn ?? amountInWeth, edgeIds.join("->")),
      }),
    },
    simRejectCache: cache,
    coarseGridWeth: [10_000_000_000_000_000n],
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  // On head1, watermark skips prop-1 + base-7ac2
  const r1 = await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head: head1,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-1", amountIn: E18, amountOut: 3_000n * E6 }],
  });
  assert.equal(simCalls, 0);
  assert.equal(r1.diagnostics?.rejectCacheSkippedOverlayWatermark, 1);

  // Advance to head2 via evaluateStateOverride -> ephemeral cleared, persistent preserved!
  applyEdgesToGraph(graph, head2, [
    { edge: propEdge },
    { edge: base7ac2, amountIn: 3_000n * E6, amountOut: (E18 * 10_500n) / 10_000n },
  ]);
  await evaluator.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 2,
    head: head2,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-1", amountIn: E18, amountOut: 3_000n * E6 }],
  });

  assert.equal(simCalls, 1, "new block must clear previous block watermark and re-evaluate prop-1 + base-7ac2");
  assert.equal(cache.hasEphemeralRoute(HEAD_HASH_1, "eph-route-1"), false, "ephemeral route cleared on head change");
  assert.equal(cache.hasEphemeralRoute(HEAD_HASH_2, "eph-route-1"), false);
  assert.equal(cache.has(bsRoute), true, "persistent BlockScan revertedRoutes MUST survive head change");
  assert.equal(cache.hasPool(bsPoolEdge), true, "persistent BlockScan revertedPools MUST survive head change");
  assert.equal(cache.poolPredicate()(bsPoolEdge), true, "shared poolPredicate MUST survive head change");
  assert.deepEqual(cache.exportContinuation(), {
    version: 1,
    routes: [bsRoute],
    pools: [bsPoolEdge.instanceKey!],
  });
  assert.deepEqual(cache.takeContinuationDelta(), { reset: false, routes: [], pools: [] });

  // Explicit clear() resets both persistent and ephemeral state
  cache.clear();
  assert.equal(cache.has(bsRoute), false);
  assert.equal(cache.hasPool(bsPoolEdge), false);
  assert.equal(
    cache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_2,
      basePathKey: `|${WETH}->${USDC}|base-7ac2`,
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    false,
  );
});

test("1(d). Fail-open safety: multi-overlay cycle, stateDiff-touched base edge (direct or dep), and prefixLen > 0 victim backrun never watermarked or skipped", async () => {
  const head = makeHead(26_700_020, HEAD_HASH_1);
  const graph = createOverlayGraph();
  const propA = makeEdge("prop-a", mkAddr(0x4001), WETH, USDC);
  const propB = makeEdge("prop-b", mkAddr(0x4002), USDC, WETH);
  const baseMid1 = makeEdge("base-mid-1", mkAddr(0x4003), USDC, DAI);
  const baseMid2 = makeEdge("base-mid-2", mkAddr(0x4004), DAI, WETH);
  const baseTouchedDirect = makeEdge("base-diff-direct", mkAddr(0x4005), USDC, WETH);
  const baseTouchedDep = makeEdge("base-diff-dep", mkAddr(0x4006), USDC, WETH, {
    stateResourceKeys: [`pool:${mkAddr(0x4006)}`, `oracle:${STATE_DIFF_DEP_ADDR}`],
  });
  const victimEdge = makeEdge("victim-e", mkAddr(0x4007), WETH, USDC);
  const baseStatic = makeEdge("base-static", BROKEN_7AC2_POOL, USDC, WETH);

  applyEdgesToGraph(graph, head, [
    { edge: propA, amountIn: E18, amountOut: 3_000n * E6 },
    { edge: propB, amountIn: 3_000n * E6, amountOut: (E18 * 10_400n) / 10_000n },
    { edge: baseMid1, amountIn: 3_000n * E6, amountOut: 3_000n * E18 },
    { edge: baseMid2, amountIn: 3_000n * E18, amountOut: (E18 * 10_500n) / 10_000n },
    { edge: baseTouchedDirect, amountIn: 3_000n * E6, amountOut: (E18 * 10_500n) / 10_000n },
    { edge: baseTouchedDep, amountIn: 3_000n * E6, amountOut: (E18 * 10_500n) / 10_000n },
    { edge: victimEdge, amountIn: E18, amountOut: 2_900n * E6 },
    { edge: baseStatic, amountIn: 3_000n * E6, amountOut: (E18 * 10_500n) / 10_000n },
  ]);

  const getEdge = (id: string) => graph.getEdge(id);
  const overlayBoth = new Map<string, BackrunPostVictimEdgeQuote>([
    ["prop-a", { edgeId: "prop-a", amountIn: E18, amountOut: 3_000n * E6 }],
    ["prop-b", { edgeId: "prop-b", amountIn: 3_000n * E6, amountOut: (E18 * 10_400n) / 10_000n }],
  ]);
  const overlaySingle = new Map<string, BackrunPostVictimEdgeQuote>([
    ["prop-a", { edgeId: "prop-a", amountIn: E18, amountOut: 3_000n * E6 }],
  ]);

  // 1. Rotation-invariance check on 3-hop single-overlay cycle
  const rot0 = extractSingleOverlayBasePath({
    edgeIds: ["prop-a", "base-mid-1", "base-mid-2"],
    prefixLen: 0,
    overlayQuotes: overlaySingle,
    stateDiffAddresses: new Set([FEEDER_ADDR]),
    impactedInstances: new Set(),
    getEdge,
  });
  const rot1 = extractSingleOverlayBasePath({
    edgeIds: ["base-mid-1", "base-mid-2", "prop-a"],
    prefixLen: 0,
    overlayQuotes: overlaySingle,
    stateDiffAddresses: new Set([FEEDER_ADDR]),
    impactedInstances: new Set(),
    getEdge,
  });
  const rot2 = extractSingleOverlayBasePath({
    edgeIds: ["base-mid-2", "prop-a", "base-mid-1"],
    prefixLen: 0,
    overlayQuotes: overlaySingle,
    stateDiffAddresses: new Set([FEEDER_ADDR]),
    impactedInstances: new Set(),
    getEdge,
  });
  assert.ok(rot0 && rot1 && rot2);
  assert.equal(rot0.basePathKey, `|${WETH}->${USDC}|base-mid-1->base-mid-2`);
  assert.equal(rot1.basePathKey, rot0.basePathKey);
  assert.equal(rot2.basePathKey, rot0.basePathKey);

  // 2. Multi-overlay cycle (>=2 overlay edges) -> fail-open (null)
  assert.equal(
    extractSingleOverlayBasePath({
      edgeIds: ["prop-a", "prop-b"],
      prefixLen: 0,
      overlayQuotes: overlayBoth,
      stateDiffAddresses: new Set([FEEDER_ADDR]),
      impactedInstances: new Set(),
      getEdge,
    }),
    null,
  );

  // 3. stateDiff-touched base edge (direct pool address AND dependency resource address) -> fail-open (null)
  assert.equal(
    extractSingleOverlayBasePath({
      edgeIds: ["prop-a", "base-diff-direct"],
      prefixLen: 0,
      overlayQuotes: overlaySingle,
      stateDiffAddresses: new Set([FEEDER_ADDR, mkAddr(0x4005)]),
      impactedInstances: new Set(),
      getEdge,
    }),
    null,
  );
  assert.equal(
    extractSingleOverlayBasePath({
      edgeIds: ["prop-a", "base-diff-dep"],
      prefixLen: 0,
      overlayQuotes: overlaySingle,
      stateDiffAddresses: new Set([FEEDER_ADDR, STATE_DIFF_DEP_ADDR]),
      impactedInstances: new Set(),
      getEdge,
    }),
    null,
  );

  // 4. prefixLen > 0 victim backrun -> fail-open (null)
  assert.equal(
    extractSingleOverlayBasePath({
      edgeIds: ["prop-a", "base-static"],
      prefixLen: 1,
      overlayQuotes: overlaySingle,
      stateDiffAddresses: new Set(),
      impactedInstances: new Set(),
      getEdge,
    }),
    null,
  );

  // 5. End-to-end VictimOverlayEvaluator: watermarked base-static MUST NOT skip prefixLen > 0 victim backrun!
  const cache = new BlockScanSimRejectCache();
  cache.recordOverlayBasePathFailure({
    headHash: HEAD_HASH_1,
    basePathKey: `|${WETH}->${USDC}|base-static`,
    overlayAmountIn: E18,
    overlayAmountOut: 3_500n * E6, // higher than victim quote 3_100n * E6
  });

  const victimSimCalls: string[] = [];
  const victimEval = new VictimOverlayEvaluator({
    rpc: {
      postBatch: async () => [
        {
          id: 1,
          result: [{ calls: [{ status: "0x1", logs: [{ address: mkAddr(0x4007), topics: [], data: "0x" }] }] }],
        },
        { id: 2, result: "0x0" },
      ],
      postSingle: async () => ({ id: 1, result: [] }),
    },
    graph,
    classifyVictimLogs: () => ({
      triggeredEdgeIds: ["victim-e"],
      directPhysicalEdgeIds: ["victim-e"],
      dependencyEdgeIds: [],
      rawTouchedEdgeIds: ["victim-e"],
      rawTouchedPoolKeys: [mkAddr(0x4007)],
      rawTouchedAddresses: [mkAddr(0x4007)],
    }),
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      compileStartupPrefixInput: () => ({ legs: [], target: mkAddr(0x4007) }) as never,
      simulator: {
        simulateStartupPrefixBatch: async () => [
          {
            kind: "success" as const,
            returnData: "0x",
            gasUsed: 80_000n,
            targetBlock: head.number + 1,
            scriptHash: "0x" + "11".repeat(32),
            inputFundingMode: "native-prefix" as const,
            receipts: [{ amountIn: E18, amountOut: 3_100n * E6 }],
          },
        ],
        simulateBatch: async (plans: readonly ResolvedPlan[]) =>
          plans.map((p): EthSimulateV1SimulationResult => {
            victimSimCalls.push(p.templateName);
            return {
              success: false,
              profitToken: WETH,
              grossProfit: 0n,
              gasUsed: 0n,
              netProfit: 0n,
              calldata: validExecCalldata,
              scriptHex: "0x00",
              revertReason: "final simulation transaction reverted",
              failure: mkRevertFailure(),
            };
          }),
      } as unknown as EthSimulateV1Simulator,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
        executeCalldataHex: validExecCalldata,
        profitToken: WETH,
        rotatedEdgeIds: edgeIds,
        plan: mkDummyPlan(amountIn ?? amountInWeth, edgeIds.join("->")),
      }),
    },
    simRejectCache: cache,
    coarseGridWeth: [10_000_000_000_000_000n],
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  const victimTx: BackrunPendingTxEvent = {
    source: "public-mempool",
    receivedAtMs: Date.now(),
    hash: "0x" + "ab".repeat(32),
    from: mkAddr(0x9001),
    to: mkAddr(0x4007),
    data: "0x128acb08",
    value: "0x0",
    gas: "0x50000",
    nonce: "0x0",
    maxFeePerGas: "0x12a05f200",
    maxPriorityFeePerGas: "0x5f5e100",
    type: "0x2",
  };
  const vReport = await victimEval.evaluate({ tx: victimTx, head });
  assert.equal(vReport.diagnostics?.rejectCacheSkippedOverlayWatermark, undefined);
  assert.ok(
    victimSimCalls.some((name) => name.includes("base-static")),
    "prefixLen > 0 victim backrun must NEVER be skipped by Level 1 watermark",
  );

  // 6. End-to-end stateDiff-touched base edge: even if pool is in revertedPools, stateDiff touching its dep MUST NOT skip it!
  cache.recordPool(baseTouchedDep, {
    success: false,
    profitToken: WETH,
    grossProfit: 0n,
    netProfit: 0n,
    gasUsed: 0n,
    calldata: "0x",
    failure: mkRevertFailure(),
  }, { amount: 100n, p: 100n });
  assert.equal(cache.hasPool(baseTouchedDep), true);

  const depSimCalls: string[] = [];
  const graphDep = createOverlayGraph();
  applyEdgesToGraph(graphDep, head, [
    { edge: propA },
    { edge: baseTouchedDep, amountIn: 3_000n * E6, amountOut: (E18 * 10_500n) / 10_000n },
  ]);
  const depEval = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph: graphDep,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      compileStartupPrefixInput: () => null,
      simulator: {
        simulateBatch: async (plans: readonly ResolvedPlan[]) =>
          plans.map((p): EthSimulateV1SimulationResult => {
            depSimCalls.push(p.templateName);
            return {
              success: false,
              profitToken: WETH,
              grossProfit: 0n,
              gasUsed: 0n,
              netProfit: 0n,
              calldata: validExecCalldata,
              scriptHex: "0x00",
              revertReason: "final simulation transaction reverted",
              failure: mkRevertFailure(),
            };
          }),
      } as unknown as EthSimulateV1Simulator,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
        executeCalldataHex: validExecCalldata,
        profitToken: WETH,
        rotatedEdgeIds: edgeIds,
        plan: mkDummyPlan(amountIn ?? amountInWeth, edgeIds.join("->")),
      }),
    },
    simRejectCache: cache,
    coarseGridWeth: [10_000_000_000_000_000n],
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  await depEval.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head,
    stateDiff: {
      [FEEDER_ADDR]: { ["0x" + "01".repeat(32)]: "0x" + "aa".repeat(32) },
      [STATE_DIFF_DEP_ADDR]: { ["0x" + "02".repeat(32)]: "0x" + "bb".repeat(32) },
    },
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-a", amountIn: E18, amountOut: 3_000n * E6 }],
  });
  assert.ok(
    depSimCalls.some((name) => name.includes("base-diff-dep")),
    "stateDiff-touched base edge (via dep/resource address) must fail-open and NOT be skipped",
  );
  assert.equal(
    cache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: `|${WETH}->${USDC}|base-diff-dep`,
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    false,
    "stateDiff-touched base edge must NEVER be watermarked on revert",
  );
});

test("1(e). Level 2 unique hop attribution via authenticated DirectRevertEvidence: records static base pool, shares poolPredicate with BlockScan, auto-reopens via reopenPools, and refuses to ban on ambiguous/overlay/v4/RPC errors", async () => {
  const head1 = makeHead(26_700_030, HEAD_HASH_1);
  const head2 = makeHead(26_700_031, HEAD_HASH_2);
  const propA = makeEdge("prop-a", mkAddr(0x5001), WETH, USDC);
  const propB = makeEdge("prop-b", mkAddr(0x5002), WETH, USDC);
  const brokenBase = makeEdge("base-7ac2", BROKEN_7AC2_POOL, USDC, WETH);
  const graph = createOverlayGraph();
  applyEdgesToGraph(graph, head1, [
    { edge: propA },
    { edge: propB },
    { edge: brokenBase, amountIn: 3_000n * E6, amountOut: (E18 * 10_500n) / 10_000n },
  ]);

  const swapIface = new ethers.Interface(["function exchange(uint256 amount,bytes32 tag)"]);
  const callDataStub = swapIface.encodeFunctionData("exchange", [0n, ethers.ZeroHash]);
  const buildLegProgram = (target: string) =>
    ethers.hexlify(
      new RuntimeAmountProgram()
        .call(target, callDataStub, { patches: [{ offset: 4, reg: 0 }] })
        .bytes(),
    );

  const diagnosticAbi = new ethers.Interface([
    "error RuntimeHopFailed(uint256 hop,address target,bytes32 flowHash,bytes reason,bytes32 proof)",
  ]);
  const runtimeCode = loadBotVmRuntimeCode(OWNER);
  const diagnosticKey = "0x" + "42".repeat(32);
  const seedAmount = 10_000_000_000_000_000n;

  const buildAuthenticatedPlanAndEvidence = (
    edgeList: readonly TokenEdge[],
    revertHopIndex: number,
    headForSource: BackrunBlockHeader,
    tamperProof = false,
  ): { plan: ResolvedPlan; calldata: string; scriptHex: string; evidence: DirectRevertEvidence } => {
    const legs = edgeList.map((e) => ({
      tokenIn: e.tokenIn,
      tokenOut: e.tokenOut,
      program: buildLegProgram(e.target),
    }));
    const flashToken = edgeList[0]!.tokenIn;
    const plan: ResolvedPlan = {
      root: {
        adapterId: "runtime-amount-flow",
        target: EXECUTOR,
        tokenIn: flashToken,
        tokenOut: flashToken,
        amount: seedAmount,
        params: { legs: JSON.stringify(legs), minimumReturn: seedAmount + 1n },
        children: [],
      },
      flashAmount: seedAmount,
      profitToken: flashToken,
      netProfit: 1n,
      templateName: edgeList.map((e) => e.canonicalEdgeId).join("->"),
    };
    const scriptBytes = compilePlan(plan.root, EXECUTOR);
    const scriptHex = ethers.hexlify(scriptBytes);
    const source = {
      number: headForSource.number,
      hash: headForSource.hash,
      generation: headForSource.number,
    };
    const executionInput = buildEthSimulateV1ExecutionInput({
      source,
      owner: OWNER,
      executor: EXECUTOR,
      header: {
        number: headForSource.number,
        hash: headForSource.hash,
        parentHash: headForSource.parentHash,
        timestamp: headForSource.timestamp,
        baseFeePerGas: headForSource.baseFeePerGas,
        gasUsed: headForSource.gasUsed,
        gasLimit: headForSource.gasLimit,
        transactionHashes: [],
      },
      profitToken: flashToken,
      executorRuntimeCode: runtimeCode,
      diagnosticKey,
      scriptHex,
    });
    const flowHash = ethers.keccak256(scriptBytes.slice(4));
    const target = edgeList[revertHopIndex]!.target;
    const reason = "0x08c379a0";
    const proof = tamperProof
      ? "0x" + "ff".repeat(32)
      : ethers.keccak256(
          ethers.AbiCoder.defaultAbiCoder().encode(
            ["bytes32", "uint256", "address", "bytes32", "bytes32"],
            [diagnosticKey, revertHopIndex, target, flowHash, ethers.keccak256(reason)],
          ),
        );
    const returnData = diagnosticAbi.encodeErrorResult("RuntimeHopFailed", [
      revertHopIndex,
      target,
      flowHash,
      reason,
      proof,
    ]);
    return {
      plan,
      calldata: executionInput.calldata,
      scriptHex,
      evidence: Object.freeze({
        executionInput,
        returnData,
        errorData: returnData,
        gasUsed: "123456",
      }),
    };
  };

  type SimScenario =
    | { kind: "hop-revert"; hop: number; tamperProof?: boolean }
    | { kind: "rpc-error" }
    | { kind: "no-evidence" };

  const runLevel2Scenario = async (
    scenario: SimScenario,
    cache: BlockScanSimRejectCache,
    targetHead = head1,
    edgeToQuote = "prop-a",
    rotateBaseFirst = false,
  ) => {
    let batchCalls = 0;
    const ev = new VictimOverlayEvaluator({
      rpc: dummyRpc,
      graph,
      classifyVictimLogs: dummyClassify,
      standingMarkerPath: "/nonexistent-standing-marker",
      routeCompiler: {
        executorAddress: EXECUTOR,
        ownerAddress: OWNER,
        compileStartupPrefixInput: () => null,
        simulator: {
          simulateBatch: async (plans: readonly ResolvedPlan[]) => {
            batchCalls += plans.length;
            return plans.map((p): EthSimulateV1SimulationResult => {
              if (scenario.kind === "rpc-error") {
                return {
                  success: false,
                  profitToken: p.profitToken,
                  grossProfit: 0n,
                  gasUsed: 0n,
                  netProfit: 0n,
                  calldata: validExecCalldata,
                  scriptHex: "0x00",
                  revertReason: "rpc error 429",
                  failure: { kind: "rpc", code: 429, cause: new Error("429") },
                };
              }
              if (scenario.kind === "no-evidence") {
                return {
                  success: false,
                  profitToken: p.profitToken,
                  grossProfit: 0n,
                  gasUsed: 0n,
                  netProfit: 0n,
                  calldata: validExecCalldata,
                  scriptHex: "0x00",
                  revertReason: "reverted without evidence",
                  failure: mkRevertFailure(),
                };
              }
              const ids = p.templateName.split("->");
              const edges = ids.map((id) => graph.getEdge(id)!.tokenEdge);
              const built = buildAuthenticatedPlanAndEvidence(
                edges,
                scenario.hop,
                targetHead,
                scenario.tamperProof === true,
              );
              const rev: EthSimulateV1SimulationResult = {
                success: false,
                profitToken: built.plan.profitToken,
                grossProfit: 0n,
                gasUsed: 0n,
                netProfit: 0n,
                calldata: built.calldata,
                scriptHex: built.scriptHex,
                revertReason: "final simulation transaction reverted",
                failure: mkRevertFailure(),
              };
              Object.defineProperty(rev, "revertEvidence", { value: built.evidence });
              return rev;
            });
          },
        } as unknown as EthSimulateV1Simulator,
        resolveCycleFlashRotations: (edgeIds) => {
          const rotated = rotateBaseFirst ? [edgeIds[1]!, edgeIds[0]!] : edgeIds;
          const flashToken = graph.getEdge(rotated[0]!)!.tokenIn;
          return [
            { rotatedEdgeIds: rotated, flashToken, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
          ];
        },
        compileCycleExecution: ({ edgeIds }) => {
          const edges = edgeIds.map((id) => graph.getEdge(id)!.tokenEdge);
          const built = buildAuthenticatedPlanAndEvidence(edges, 0, targetHead);
          return {
            executeCalldataHex: built.calldata,
            profitToken: built.plan.profitToken,
            rotatedEdgeIds: edgeIds,
            plan: built.plan,
          };
        },
      },
      simRejectCache: cache,
      coarseGridWeth: [seedAmount],
      enableWave2Refine: false,
      getOwnerAvailableEthWei: () => 5n * E18,
    });
    const report = await ev.evaluateStateOverride({
      streamName: "bombora",
      snapshotSeq: 1,
      head: targetHead,
      stateDiff: feederStateDiff,
      pricedEdgeIds: [],
      preCachedQuotes: [{ edgeId: edgeToQuote, amountIn: E18, amountOut: 3_000n * E6 }],
    });
    return { report, batchCalls };
  };

  // Negative safety checks: RPC error, missing evidence, tampered proof, overlay-hop revert,
  // AND downstream static hop 1 when upstream hop 0 is dynamic overlay MUST NOT ban any pool!
  for (const [label, sc, baseFirst] of [
    ["rpc-error", { kind: "rpc-error" } as SimScenario, true],
    ["no-evidence", { kind: "no-evidence" } as SimScenario, true],
    ["tampered-proof", { kind: "hop-revert", hop: 0, tamperProof: true } as SimScenario, true],
    ["overlay-hop-0-revert", { kind: "hop-revert", hop: 0 } as SimScenario, false],
    ["downstream-hop-1-after-upstream-overlay", { kind: "hop-revert", hop: 1 } as SimScenario, false],
  ] as const) {
    const c = new BlockScanSimRejectCache();
    await runLevel2Scenario(sc, c, head1, "prop-a", baseFirst);
    assert.equal(c.hasPool(brokenBase), false, `${label}: must NOT ban brokenBase`);
    assert.equal(c.hasPool(propA), false, `${label}: must NOT ban overlay edge propA`);
  }

  // Positive Level 2 check: base-first rotation [base-7ac2 (hop 0), prop-a (hop 1)] has ZERO upstream
  // dynamic hops -> authenticated hop 0 (brokenBase = 0x7ac2) revert bans persistent pool!
  const sharedCache = new BlockScanSimRejectCache();
  const blockScanPredicate = sharedCache.poolPredicate();
  assert.equal(blockScanPredicate(brokenBase), false);

  await runLevel2Scenario({ kind: "hop-revert", hop: 0 }, sharedCache, head1, "prop-a", true);
  assert.equal(sharedCache.hasPool(brokenBase), true, "Level 2 must ban uniquely attributed static base hop 0");
  assert.equal(blockScanPredicate(brokenBase), true, "BlockScan poolPredicate() must immediately observe Level 2 ban");
  assert.equal(sharedCache.hasPool(propA), false, "overlay edge must not be banned");

  // Also verify SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER=0 disables Level 2 recordPool
  const prevPoolFilterEnv = process.env.SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER;
  try {
    process.env.SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER = "0";
    const disabledCache = new BlockScanSimRejectCache();
    await runLevel2Scenario({ kind: "hop-revert", hop: 0 }, disabledCache, head1, "prop-a", true);
    assert.equal(disabledCache.hasPool(brokenBase), false, "SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER=0 must disable Level 2 ban");
  } finally {
    if (prevPoolFilterEnv === undefined) delete process.env.SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER;
    else process.env.SEARCHER_BLOCKSCAN_POOL_REVERT_FILTER = prevPoolFilterEnv;
  }

  // Advance to head2: Level 1 watermark clears, but Level 2 pool ban persists and skips prop-b + base-7ac2!
  applyEdgesToGraph(graph, head2, [
    { edge: propA },
    { edge: propB },
    { edge: brokenBase, amountIn: 3_000n * E6, amountOut: (E18 * 10_500n) / 10_000n },
  ]);
  const nextBlockRes = await runLevel2Scenario({ kind: "no-evidence" }, sharedCache, head2, "prop-b", true);
  assert.equal(nextBlockRes.batchCalls, 0, "persistent Level 2 pool ban must skip candidate across block boundary");
  assert.equal(nextBlockRes.report.diagnostics?.rejectCacheSkippedPools, 1);

  // On-chain touch calls reopenPools([brokenBase]) -> immediately reopens for both BlockScan and State-Stream!
  assert.equal(sharedCache.reopenPools([brokenBase]), 1);
  assert.equal(sharedCache.hasPool(brokenBase), false);
  assert.equal(blockScanPredicate(brokenBase), false);
  const reopenedRes = await runLevel2Scenario({ kind: "no-evidence" }, sharedCache, head2, "prop-b", true);
  assert.equal(reopenedRes.batchCalls, 1, "after reopenPools(), candidate must immediately re-evaluate");

  // BotVM v4 compact dynamic script revert with attached evidence -> directRevertedRuntimeHop returns null ->
  // ONLY Level 1 watermark runs, NEVER bans pool in Level 2!
  const v4OnlyCache = new BlockScanSimRejectCache();
  let v4ParamCalls = 0;
  const v4Eval = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      compileStartupPrefixInput: () => null,
      simulator: {
        simulateParametricCycles: async (reqs: readonly ParametricCycleSimulationRequest<unknown>[]) =>
          reqs.map((req) => {
            v4ParamCalls++;
            const seedPlan = req.coarsePlans[0]!;
            const v4ExecInput = buildEthSimulateV1ExecutionInput({
              source: { number: head2.number, hash: head2.hash, generation: head2.number },
              owner: OWNER,
              executor: EXECUTOR,
              header: {
                number: head2.number,
                hash: head2.hash,
                parentHash: head2.parentHash,
                timestamp: head2.timestamp,
                baseFeePerGas: head2.baseFeePerGas,
                gasUsed: head2.gasUsed,
                gasLimit: head2.gasLimit,
                transactionHashes: [],
              },
              profitToken: WETH,
              executorRuntimeCode: runtimeCode,
              diagnosticKey,
              scriptHex: "0x13",
            });
            const seedRev: EthSimulateV1SimulationResult = {
              success: false,
              profitToken: WETH,
              grossProfit: 0n,
              gasUsed: 0n,
              netProfit: 0n,
              calldata: v4ExecInput.calldata,
              scriptHex: "0x13",
              revertReason: "final simulation transaction reverted",
              failure: mkRevertFailure(),
            };
            Object.defineProperty(seedRev, "revertEvidence", {
              value: Object.freeze({
                executionInput: v4ExecInput,
                returnData: "0x",
                gasUsed: "123456",
              }),
            });
            return {
              bestAmount: seedPlan.flashAmount,
              bestPlan: seedPlan,
              bestResult: seedRev,
              seedAmount: seedPlan.flashAmount,
              seedRevertResult: seedRev,
              trialsRun: 1,
              fineProbes: [],
              xVertex: null,
            };
          }),
      } as unknown as EthSimulateV1Simulator,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
        executeCalldataHex: v4CompactCalldata,
        profitToken: WETH,
        rotatedEdgeIds: edgeIds,
        plan: mkDummyPlan(amountIn ?? amountInWeth, edgeIds.join("->")),
      }),
    },
    simRejectCache: v4OnlyCache,
    coarseGridWeth: [seedAmount],
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });
  await v4Eval.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 99,
    head: head2,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-a", amountIn: E18, amountOut: 3_000n * E6 }],
  });
  assert.equal(v4ParamCalls, 1);
  assert.equal(v4OnlyCache.hasPool(brokenBase), false, "BotVM v4 compact script revert must NOT guess/ban pool in Level 2");
  // 1-strike unattributed v4 revert sets per-overlay watermark for prop-a ONLY (does NOT cross-poison prop-b!)
  assert.equal(
    v4OnlyCache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_2,
      basePathKey: `|${WETH}->${USDC}|base-7ac2`,
      overlayEdgeId: "prop-a",
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    true,
    "BotVM v4 compact script revert MUST record per-overlay Level 1 watermark on 1st strike",
  );
  assert.equal(
    v4OnlyCache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_2,
      basePathKey: `|${WETH}->${USDC}|base-7ac2`,
      overlayEdgeId: "prop-b",
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    false,
    "1-strike unattributed v4 revert must NOT cross-poison a different overlay edge",
  );
});

test("1(f). Two-stage seat expansion: stays 5 (cap 6) when isTwoStageMdbxR3aActive is absent/false or rolled back, expands to 28 (cap 32) when active", async () => {
  const head = makeHead(26_700_040, HEAD_HASH_1);
  const graph = createOverlayGraph();
  const totalCycles = 35;
  const rows: Array<{ edge: TokenEdge; amountIn?: bigint; amountOut?: bigint }> = [];
  const quotes: BackrunPostVictimEdgeQuote[] = [];
  for (let i = 1; i <= totalCycles; i++) {
    const tokMid = mkAddr(0x7000 + i);
    const prop = makeEdge(`prop-s-${i}`, mkAddr(0x6000 + i), WETH, tokMid);
    const base = makeEdge(`base-s-${i}`, mkAddr(0x6100 + i), tokMid, WETH);
    rows.push({ edge: prop });
    rows.push({
      edge: base,
      amountIn: 1000n * E6,
      amountOut: (E18 * (10_500n - BigInt(i) * 5n)) / 10_000n,
    });
    quotes.push({ edgeId: `prop-s-${i}`, amountIn: E18, amountOut: 1000n * E6 });
  }
  applyEdgesToGraph(graph, head, rows);

  const countSelectedCycles = async (opts: {
    readonly twoStageActive?: boolean | "absent";
    readonly stateStreamMaxCyclesToEvaluate?: number;
    readonly stateStreamTwoStageMaxCyclesToEvaluate?: number;
    readonly envTwoStageFlag?: string;
    readonly envTwoStageMax?: string;
  }): Promise<number> => {
    const prevFlag = process.env.SEARCHER_R3A_TWO_STAGE;
    const prevMax = process.env.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES;
    try {
      if (opts.envTwoStageFlag === undefined) delete process.env.SEARCHER_R3A_TWO_STAGE;
      else process.env.SEARCHER_R3A_TWO_STAGE = opts.envTwoStageFlag;
      if (opts.envTwoStageMax === undefined) delete process.env.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES;
      else process.env.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES = opts.envTwoStageMax;

      const evaluated = new Set<string>();
      const simObj: Record<string, unknown> = {
        simulateBatch: async (plans: readonly ResolvedPlan[]) =>
          plans.map((p): EthSimulateV1SimulationResult => {
            evaluated.add(p.templateName);
            return {
              success: false,
              profitToken: WETH,
              grossProfit: 0n,
              gasUsed: 0n,
              netProfit: 0n,
              calldata: validExecCalldata,
              scriptHex: "0x00",
              revertReason: "final simulation transaction reverted",
              failure: mkRevertFailure(),
            };
          }),
      };
      if (opts.twoStageActive !== "absent") {
        simObj.isTwoStageMdbxR3aActive = () => opts.twoStageActive === true;
      }

      const ev = new VictimOverlayEvaluator({
        rpc: dummyRpc,
        graph,
        classifyVictimLogs: dummyClassify,
        standingMarkerPath: "/nonexistent-standing-marker",
        routeCompiler: {
          executorAddress: EXECUTOR,
          ownerAddress: OWNER,
          compileStartupPrefixInput: () => null,
          simulator: simObj as unknown as BackrunRouteCompiler["simulator"],
          resolveCycleFlashRotations: (edgeIds) => [
            { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
          ],
          compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
            executeCalldataHex: validExecCalldata,
            profitToken: WETH,
            rotatedEdgeIds: edgeIds,
            plan: mkDummyPlan(amountIn ?? amountInWeth, edgeIds.join("->")),
          }),
        },
        simRejectCache: new BlockScanSimRejectCache(),
        coarseGridWeth: [10_000_000_000_000_000n],
        enableWave2Refine: false,
        ...(opts.stateStreamMaxCyclesToEvaluate !== undefined
          ? { stateStreamMaxCyclesToEvaluate: opts.stateStreamMaxCyclesToEvaluate }
          : {}),
        ...(opts.stateStreamTwoStageMaxCyclesToEvaluate !== undefined
          ? { stateStreamTwoStageMaxCyclesToEvaluate: opts.stateStreamTwoStageMaxCyclesToEvaluate }
          : {}),
        getOwnerAvailableEthWei: () => 5n * E18,
      });

      await ev.evaluateStateOverride({
        streamName: "bombora",
        snapshotSeq: 1,
        head,
        stateDiff: feederStateDiff,
        pricedEdgeIds: [],
        preCachedQuotes: quotes,
      });
      return evaluated.size;
    } finally {
      if (prevFlag === undefined) delete process.env.SEARCHER_R3A_TWO_STAGE;
      else process.env.SEARCHER_R3A_TWO_STAGE = prevFlag;
      if (prevMax === undefined) delete process.env.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES;
      else process.env.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES = prevMax;
    }
  };

  assert.equal(await countSelectedCycles({ twoStageActive: "absent" }), 5, "absent method -> default 5 seats");
  assert.equal(await countSelectedCycles({ twoStageActive: false }), 5, "inactive two-stage -> default 5 seats");
  assert.equal(
    await countSelectedCycles({ twoStageActive: false, stateStreamMaxCyclesToEvaluate: 99 }),
    6,
    "inactive two-stage -> clamps at cap 6",
  );
  assert.equal(await countSelectedCycles({ twoStageActive: true }), 28, "active two-stage -> expands to default 28 seats");
  assert.equal(
    await countSelectedCycles({ twoStageActive: true, stateStreamTwoStageMaxCyclesToEvaluate: 99 }),
    32,
    "active two-stage -> clamps at cap 32",
  );
  assert.equal(
    await countSelectedCycles({ twoStageActive: true, envTwoStageMax: "20" }),
    20,
    "active two-stage respects SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES",
  );
  assert.equal(
    await countSelectedCycles({ twoStageActive: true, envTwoStageFlag: "0" }),
    5,
    "SEARCHER_R3A_TWO_STAGE=0 rollback restores 5 seats",
  );
});

test("2(a). P0 #3a: feeRecipient isolation — stream A coinbase-mismatch revert NEVER poisons stream B", async () => {
  const head = makeHead(26_700_050, HEAD_HASH_1);
  const graph = createOverlayGraph();
  const propA = makeEdge("prop-a", mkAddr(0x8101), WETH, USDC);
  const propB = makeEdge("prop-b", mkAddr(0x8102), WETH, USDC);
  const baseEdge = makeEdge("base-uni", HEALTHY_BASE_POOL, USDC, WETH);
  applyEdgesToGraph(graph, head, [
    { edge: propA },
    { edge: propB },
    { edge: baseEdge, amountIn: 3_000n * E6, amountOut: (E18 * 10_300n) / 10_000n },
  ]);

  const COINBASE_STREAM_A = mkAddr(0xaa01);
  const COINBASE_STREAM_B = mkAddr(0xbb02);
  const sharedCache = new BlockScanSimRejectCache();
  const simulatedCoinbases: Array<string | undefined> = [];

  const ev = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      compileStartupPrefixInput: () => null,
      simulator: {
        simulateBatch: async (plans: readonly ResolvedPlan[], ctx: { blockFeeRecipient?: string }) => {
          simulatedCoinbases.push(ctx.blockFeeRecipient);
          const isStreamA = ctx.blockFeeRecipient?.toLowerCase() === COINBASE_STREAM_A;
          return plans.map((): EthSimulateV1SimulationResult =>
            isStreamA
              ? {
                  success: false,
                  profitToken: WETH,
                  preProfitTokenBalance: 5n * E18,
                  grossProfit: 0n,
                  gasUsed: 0n,
                  netProfit: 0n,
                  calldata: validExecCalldata,
                  scriptHex: "0x00",
                }
              : {
                  success: true,
                  profitToken: WETH,
                  preProfitTokenBalance: 5n * E18,
                  grossProfit: 2_500_000_000_000_000n,
                  gasUsed: 150_000n,
                  netProfit: 2_500_000_000_000_000n,
                  calldata: validExecCalldata,
                  scriptHex: "0x00",
                },
          );
        },
        simulate: async (): Promise<EthSimulateV1SimulationResult> => ({
          success: true,
          profitToken: WETH,
          preProfitTokenBalance: 5n * E18,
          grossProfit: 2_500_000_000_000_000n,
          gasUsed: 150_000n,
          netProfit: 2_500_000_000_000_000n,
          calldata: validExecCalldata,
          scriptHex: "0x00",
        }),
      } as unknown as EthSimulateV1Simulator,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
        executeCalldataHex: validExecCalldata,
        profitToken: WETH,
        rotatedEdgeIds: edgeIds,
        plan: mkDummyPlan(amountIn ?? amountInWeth, edgeIds.join("->")),
      }),
    },
    simRejectCache: sharedCache,
    coarseGridWeth: [10_000_000_000_000_000n],
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  // Stream A fails on base-uni -> watermarks ONLY under COINBASE_STREAM_A
  await ev.evaluateStateOverride({
    streamName: "stream-a",
    snapshotSeq: 1,
    head,
    stateDiff: feederStateDiff,
    blockFeeRecipient: COINBASE_STREAM_A,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-a", amountIn: E18, amountOut: 3_000n * E6 }],
  });
  assert.equal(
    sharedCache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: `${COINBASE_STREAM_A}|${WETH}->${USDC}|base-uni`,
      overlayEdgeId: "prop-b",
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    true,
  );
  assert.equal(
    sharedCache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: `${COINBASE_STREAM_B}|${WETH}->${USDC}|base-uni`,
      overlayEdgeId: "prop-a",
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    false,
    "Stream A watermark must NEVER leak into Stream B feeRecipient scope",
  );

  // Stream B evaluates exact same [prop-a, base-uni] at exact same rate -> MUST NOT be skipped and MUST win!
  const repB = await ev.evaluateStateOverride({
    streamName: "stream-b",
    snapshotSeq: 2,
    head,
    stateDiff: feederStateDiff,
    blockFeeRecipient: COINBASE_STREAM_B,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-a", amountIn: E18, amountOut: 3_000n * E6 }],
  });
  assert.equal(repB.diagnostics?.rejectCacheSkippedOverlayWatermark, undefined);
  assert.equal(repB.outcome, "profitable_opportunity");
  assert.deepEqual(simulatedCoinbases, [COINBASE_STREAM_A, COINBASE_STREAM_B]);
});

test("2(b). P0 #3c: 2-strike corroboration for unattributed reverts — 1 broken PropAMM blocks itself ONLY without poisoning healthy pool, while 2nd distinct revert promotes conservative min(rate1, rate2) blocking clones 3..11", async () => {
  // 1. Direct cache math check for conservative min(r1, r2) and 2nd-highest ratchet on 3rd distinct revert
  const unitCache = new BlockScanSimRejectCache();
  const key = `|${WETH}->${USDC}|base-test`;
  // Strike 1: broken PropAMM A reverts at 3050 -> blocks A at <=3050, does NOT block B
  assert.equal(
    unitCache.recordOverlayBasePathFailure({
      headHash: HEAD_HASH_1,
      basePathKey: key,
      overlayEdgeId: "prop-a",
      overlayAmountIn: E18,
      overlayAmountOut: 3_050n * E6,
      unattributedRevert: true,
    }),
    true,
  );
  assert.equal(
    unitCache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: key,
      overlayEdgeId: "prop-a",
      overlayAmountIn: E18,
      overlayAmountOut: 3_050n * E6,
    }),
    true,
    "1st strike must block the reverting overlay edge itself immediately",
  );
  assert.equal(
    unitCache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: key,
      overlayEdgeId: "prop-b",
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    false,
    "1st strike must NEVER cross-poison a different overlay edge",
  );
  // Same PropAMM A reverting AGAIN at higher 3100 still has only 1 distinct overlay -> MUST NOT corroborate!
  assert.equal(
    unitCache.recordOverlayBasePathFailure({
      headHash: HEAD_HASH_1,
      basePathKey: key,
      overlayEdgeId: "prop-a",
      overlayAmountIn: E18,
      overlayAmountOut: 3_100n * E6,
      unattributedRevert: true,
    }),
    true,
  );
  assert.equal(
    unitCache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: key,
      overlayEdgeId: "prop-b",
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    false,
    "same overlay reverting twice cannot self-corroborate",
  );
  // Strike 2: distinct PropAMM B reverts at 3000 -> cross-overlay watermark promotes to min(3100, 3000) = 3000!
  assert.equal(
    unitCache.recordOverlayBasePathFailure({
      headHash: HEAD_HASH_1,
      basePathKey: key,
      overlayEdgeId: "prop-b",
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
      unattributedRevert: true,
    }),
    true,
  );
  assert.equal(
    unitCache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: key,
      overlayEdgeId: "prop-c",
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    true,
    "2nd distinct strike must block clone C at <= min(3100, 3000) = 3000",
  );
  assert.equal(
    unitCache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: key,
      overlayEdgeId: "prop-c",
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6 + 1n,
    }),
    false,
    "conservative min(rate1, rate2) watermark must allow clone C at 3000 + 1 wei",
  );
  // Strike 3: distinct PropAMM C reverts at 3040 -> 2nd-highest among {3100, 3000, 3040} = 3040!
  assert.equal(
    unitCache.recordOverlayBasePathFailure({
      headHash: HEAD_HASH_1,
      basePathKey: key,
      overlayEdgeId: "prop-c",
      overlayAmountIn: E18,
      overlayAmountOut: 3_040n * E6,
      unattributedRevert: true,
    }),
    true,
  );
  assert.equal(
    unitCache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: key,
      overlayEdgeId: "prop-d",
      overlayAmountIn: E18,
      overlayAmountOut: 3_040n * E6,
    }),
    true,
    "3rd distinct strike at 3040 ratchets corroborated watermark to 2nd-highest = 3040",
  );
  assert.equal(
    unitCache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: key,
      overlayEdgeId: "prop-d",
      overlayAmountIn: E18,
      overlayAmountOut: 3_040n * E6 + 1n,
    }),
    false,
    "broken PropAMM A outlier at 3100 must NOT pull corroborated watermark above 3040",
  );

  // 2. End-to-end VictimOverlayEvaluator:
  //    (i) Broken PropAMM A reverting on healthy base blocks A ONLY; PropAMM B still wins on healthy base!
  //    (ii) PropAMM 1 + PropAMM 2 both reverting on broken 0x7ac2 corroborate and skip Clones 3..11!
  const head = makeHead(26_700_051, HEAD_HASH_1);
  const graph = createOverlayGraph();
  const propEdges: TokenEdge[] = [];
  for (let i = 1; i <= 11; i++) {
    propEdges.push(makeEdge(`prop-${i}`, mkAddr(0x8200 + i), WETH, USDC));
  }
  const broken7ac2 = makeEdge("base-7ac2", BROKEN_7AC2_POOL, USDC, WETH);
  const healthyUni = makeEdge("base-healthy", HEALTHY_BASE_POOL, USDC, WETH);
  applyEdgesToGraph(graph, head, [
    ...propEdges.map((edge) => ({ edge })),
    { edge: broken7ac2, amountIn: 3_000n * E6, amountOut: (E18 * 10_600n) / 10_000n },
    { edge: healthyUni, amountIn: 3_000n * E6, amountOut: (E18 * 10_100n) / 10_000n },
  ]);

  const cache = new BlockScanSimRejectCache();
  const simNames: string[] = [];
  const ev = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      compileStartupPrefixInput: () => null,
      simulator: {
        simulateBatch: async (plans: readonly ResolvedPlan[]) =>
          plans.map((p): EthSimulateV1SimulationResult => {
            simNames.push(p.templateName);
            // prop-1 is broken (reverts on everything); base-7ac2 is broken (reverts for all overlays);
            // prop-2..11 + base-healthy succeed!
            if (p.templateName.includes("prop-1") || p.templateName.includes("base-7ac2")) {
              return {
                success: false,
                profitToken: WETH,
                grossProfit: 0n,
                gasUsed: 0n,
                netProfit: 0n,
                calldata: validExecCalldata,
                scriptHex: "0x00",
                revertReason: "final simulation transaction reverted",
                failure: mkRevertFailure(),
              };
            }
            return {
              success: true,
              profitToken: WETH,
              preProfitTokenBalance: 5n * E18,
              grossProfit: 2_000_000_000_000_000n,
              gasUsed: 150_000n,
              netProfit: 2_000_000_000_000_000n,
              calldata: validExecCalldata,
              scriptHex: "0x00",
            };
          }),
        simulate: async (): Promise<EthSimulateV1SimulationResult> => ({
          success: true,
          profitToken: WETH,
          preProfitTokenBalance: 5n * E18,
          grossProfit: 2_000_000_000_000_000n,
          gasUsed: 150_000n,
          netProfit: 2_000_000_000_000_000n,
          calldata: validExecCalldata,
          scriptHex: "0x00",
        }),
      } as unknown as EthSimulateV1Simulator,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
        executeCalldataHex: validExecCalldata,
        profitToken: WETH,
        rotatedEdgeIds: edgeIds,
        plan: mkDummyPlan(amountIn ?? amountInWeth, edgeIds.join("->")),
      }),
    },
    simRejectCache: cache,
    coarseGridWeth: [10_000_000_000_000_000n],
    stateStreamMaxCyclesToEvaluate: 5,
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  // Frame 1: ONLY broken prop-1 runs -> reverts on BOTH base-7ac2 and base-healthy (1 strike each).
  await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-1", amountIn: E18, amountOut: 3_000n * E6 }],
  });

  // Frame 2: prop-1 (now per-overlay blocked!) + prop-2 arrive!
  //   - [prop-1, base-7ac2] & [prop-1, base-healthy] are BOTH skipped immediately (2 skips)!
  //   - [prop-2, base-healthy] is NOT poisoned -> wins!
  //   - [prop-2, base-7ac2] reverts -> 2nd distinct strike on base-7ac2 -> promotes cross-overlay watermark!
  simNames.length = 0;
  const f2 = await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 2,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [
      { edgeId: "prop-1", amountIn: E18, amountOut: 3_000n * E6 },
      { edgeId: "prop-2", amountIn: E18, amountOut: 3_000n * E6 },
    ],
  });
  assert.equal(f2.outcome, "profitable_opportunity");
  assert.ok(f2.winningWave?.edgeIds.includes("prop-2") && f2.winningWave?.edgeIds.includes("base-healthy"));
  assert.equal(f2.diagnostics?.rejectCacheSkippedOverlayWatermark, 2, "broken prop-1 blocked on both paths while prop-2 untouched");
  assert.equal(simNames.some((n) => n.includes("prop-1")), false);

  // Frame 3: All clones 3..11 arrive -> all 9 [prop-3..11, base-7ac2] cycles are skipped O(1) before selectShortProtectedR3aCycles!
  simNames.length = 0;
  const f3 = await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 3,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: propEdges.slice(2).map((e) => ({
      edgeId: e.canonicalEdgeId!,
      amountIn: E18,
      amountOut: 3_000n * E6,
    })),
  });
  assert.equal(f3.outcome, "profitable_opportunity");
  assert.equal(f3.diagnostics?.rejectCacheSkippedOverlayWatermark, 9, "clones 3..11 on corroborated base-7ac2 all skipped O(1)");
  assert.equal(simNames.some((n) => n.includes("base-7ac2")), false);
  assert.ok(simNames.some((n) => n.includes("base-healthy")));
});

test("2(c). P0 #3b: thin-quote overlayAmountIn < p and tailConversionEdgeId !== undefined strictly fail-open (never watermarked)", async () => {
  const head = makeHead(26_700_052, HEAD_HASH_1);
  const graph = createOverlayGraph();
  const propThin = makeEdge("prop-thin", mkAddr(0x8301), WETH, USDC);
  const propDeep = makeEdge("prop-deep", mkAddr(0x8302), WETH, USDC);
  const baseHealthy = makeEdge("base-healthy", HEALTHY_BASE_POOL, USDC, WETH);
  const tailEdge = makeEdge("tail-usdc-weth", mkAddr(0x8303), USDC, WETH);
  applyEdgesToGraph(graph, head, [
    { edge: propThin },
    { edge: propDeep },
    { edge: baseHealthy, amountIn: 3_000n * E6, amountOut: (E18 * 10_300n) / 10_000n },
    { edge: tailEdge, amountIn: 3_000n * E6, amountOut: E18 },
  ]);

  const seedP = 10_000_000_000_000_000n; // 0.01 WETH
  const cache = new BlockScanSimRejectCache();
  let attachTail = false;
  const ev = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      compileStartupPrefixInput: () => null,
      simulator: {
        simulateBatch: async (plans: readonly ResolvedPlan[]) =>
          plans.map((): EthSimulateV1SimulationResult => ({
            success: false,
            profitToken: WETH,
            preProfitTokenBalance: 5n * E18,
            grossProfit: 0n,
            gasUsed: 0n,
            netProfit: 0n,
            calldata: validExecCalldata,
            scriptHex: "0x00",
          })),
      } as unknown as EthSimulateV1Simulator,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
        executeCalldataHex: validExecCalldata,
        profitToken: WETH,
        ...(attachTail ? { tailConversionEdgeId: "tail-usdc-weth" } : {}),
        rotatedEdgeIds: edgeIds,
        plan: mkDummyPlan(amountIn ?? amountInWeth, edgeIds.join("->")),
      }),
    },
    simRejectCache: cache,
    coarseGridWeth: [seedP],
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  // 1. Thin quote: overlayAmountIn = 0.0001 WETH (< seedP = 0.01 WETH) fails with gross=0n -> MUST NOT watermark!
  await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-thin", amountIn: 100_000_000_000_000n, amountOut: 300_000n }],
  });
  assert.equal(
    cache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: `|${WETH}->${USDC}|base-healthy`,
      overlayEdgeId: "prop-deep",
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    false,
    "thin quote (overlayAmountIn < seed p) must NEVER watermark base-healthy",
  );

  // 2. Deep quote with tailConversionEdgeId !== undefined fails -> MUST NOT watermark!
  attachTail = true;
  await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 2,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-deep", amountIn: E18, amountOut: 3_000n * E6 }],
  });
  assert.equal(
    cache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: `|${WETH}->${USDC}|base-healthy`,
      overlayEdgeId: "prop-deep",
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    false,
    "cycle with tailConversionEdgeId !== undefined must NEVER watermark base-healthy",
  );
});

test("2(d). P1 #8: stale H1 recordEphemeralRoute / recordOverlayBasePathFailure ignored after advanceBlock(H2) without rolling back H2", () => {
  const cache = new BlockScanSimRejectCache();
  const revSim: SimulationResult = {
    success: false,
    profitToken: WETH,
    grossProfit: 0n,
    netProfit: 0n,
    gasUsed: 0n,
    calldata: "0x",
    failure: mkRevertFailure(),
  };
  const pArg = { amount: 100n, p: 100n };

  // Advance to H2 and populate H2 ephemeral route + watermark
  cache.advanceBlock(HEAD_HASH_2);
  assert.equal(cache.recordEphemeralRoute(HEAD_HASH_2, "route-h2", revSim, pArg), true);
  assert.equal(
    cache.recordOverlayBasePathFailure({
      headHash: HEAD_HASH_2,
      basePathKey: "k-h2",
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    true,
  );

  // Late in-flight H1 writes MUST be ignored (return false) and MUST NOT wipe H2 state!
  assert.equal(cache.recordEphemeralRoute(HEAD_HASH_1, "route-h1-stale", revSim, pArg), false);
  assert.equal(
    cache.recordOverlayBasePathFailure({
      headHash: HEAD_HASH_1,
      basePathKey: "k-h1-stale",
      overlayAmountIn: E18,
      overlayAmountOut: 3_500n * E6,
    }),
    false,
  );

  // H2 state must remain 100% intact, and stale H1 entries must NOT exist!
  assert.equal(cache.hasEphemeralRoute(HEAD_HASH_2, "route-h2"), true);
  assert.equal(cache.hasEphemeralRoute(HEAD_HASH_1, "route-h1-stale"), false);
  assert.equal(
    cache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_2,
      basePathKey: "k-h2",
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    true,
  );
  assert.equal(
    cache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: "k-h1-stale",
      overlayAmountIn: E18,
      overlayAmountOut: 3_500n * E6,
    }),
    false,
  );
});

test("2(e). P1 #5: sibling/reverse edge of preCachedQuotes-only overlay pool is NOT treated as untouched static base", async () => {
  const head = makeHead(26_700_053, HEAD_HASH_1);
  const graph = createOverlayGraph();
  const sharedOverlayPool = mkAddr(0x8402);
  const prop1 = makeEdge("prop-1", mkAddr(0x8401), WETH, USDC);
  const prop2Fwd = makeEdge("prop-2-fwd", sharedOverlayPool, WETH, USDC);
  // Reverse edge of prop2 shares the exact same instanceKey (sharedOverlayPool), NOT in pricedEdgeIds/stateDiffAddresses!
  const prop2Rev = makeEdge("prop-2-rev", sharedOverlayPool, USDC, WETH);
  applyEdgesToGraph(graph, head, [
    { edge: prop1 },
    { edge: prop2Fwd },
    { edge: prop2Rev, amountIn: 3_000n * E6, amountOut: (E18 * 10_400n) / 10_000n },
  ]);

  const cache = new BlockScanSimRejectCache();
  // Even if prop2Rev were in revertedPools, because prop2Fwd is active in preCachedQuotes (same pool!),
  // prop2Rev is NOT an untouched static base edge and MUST NOT be skipped or watermarked!
  cache.recordPool(
    prop2Rev,
    {
      success: false,
      profitToken: WETH,
      grossProfit: 0n,
      netProfit: 0n,
      gasUsed: 0n,
      calldata: "0x",
      failure: mkRevertFailure(),
    },
    { amount: 100n, p: 100n },
  );

  const ranCycles: string[] = [];
  const ev = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      compileStartupPrefixInput: () => null,
      simulator: {
        simulateBatch: async (plans: readonly ResolvedPlan[]) =>
          plans.map((p): EthSimulateV1SimulationResult => {
            ranCycles.push(p.templateName);
            return {
              success: false,
              profitToken: WETH,
              preProfitTokenBalance: 5n * E18,
              grossProfit: 0n,
              gasUsed: 0n,
              netProfit: 0n,
              calldata: validExecCalldata,
              scriptHex: "0x00",
            };
          }),
      } as unknown as EthSimulateV1Simulator,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
        executeCalldataHex: validExecCalldata,
        profitToken: WETH,
        rotatedEdgeIds: edgeIds,
        plan: mkDummyPlan(amountIn ?? amountInWeth, edgeIds.join("->")),
      }),
    },
    simRejectCache: cache,
    coarseGridWeth: [10_000_000_000_000_000n],
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head,
    stateDiff: feederStateDiff, // feeder-only stateDiff; sharedOverlayPool is NOT in stateDiff keys or pricedEdgeIds!
    pricedEdgeIds: [],
    preCachedQuotes: [
      { edgeId: "prop-1", amountIn: E18, amountOut: 3_000n * E6 },
      { edgeId: "prop-2-fwd", amountIn: E18, amountOut: 2_950n * E6 },
    ],
  });

  assert.ok(
    ranCycles.some((n) => n.includes("prop-2-rev")),
    "reverse edge of preCachedQuotes-only overlay pool must NOT be skipped as untouched static base",
  );
  assert.equal(
    cache.isOverlayBasePathWatermarked({
      headHash: HEAD_HASH_1,
      basePathKey: `|${WETH}->${USDC}|prop-2-rev`,
      overlayAmountIn: E18,
      overlayAmountOut: 3_000n * E6,
    }),
    false,
    "reverse edge of preCachedQuotes-only overlay pool must NEVER be watermarked as static base",
  );
});

test("2(f). P1 #4: VictimOverlayEvaluator forwards minNetProfitWei into simulateParametricCycles context", async () => {
  const head = makeHead(26_700_054, HEAD_HASH_1);
  const graph = createOverlayGraph();
  const prop1 = makeEdge("prop-1", mkAddr(0x8501), WETH, USDC);
  const base1 = makeEdge("base-1", mkAddr(0x8502), USDC, WETH);
  applyEdgesToGraph(graph, head, [
    { edge: prop1 },
    { edge: base1, amountIn: 3_000n * E6, amountOut: (E18 * 10_500n) / 10_000n },
  ]);

  const expectedFloor = 7_777_000_000_000n;
  let capturedMinNetProfitWei: bigint | undefined;
  const ev = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    minNetProfitWei: expectedFloor,
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      compileStartupPrefixInput: () => null,
      simulator: {
        simulateParametricCycles: async (
          reqs: readonly ParametricCycleSimulationRequest<unknown>[],
          ctx: { readonly minNetProfitWei?: bigint },
        ) => {
          capturedMinNetProfitWei = ctx.minNetProfitWei;
          return reqs.map((req) => {
            const seedPlan = req.coarsePlans[0]!;
            return {
              bestAmount: seedPlan.flashAmount,
              bestPlan: seedPlan,
              bestResult: {
                success: false,
                profitToken: WETH,
                preProfitTokenBalance: 5n * E18,
                grossProfit: 0n,
                gasUsed: 0n,
                netProfit: 0n,
                calldata: v4CompactCalldata,
                scriptHex: "0x13",
              },
              seedAmount: seedPlan.flashAmount,
              trialsRun: 1,
              fineProbes: [],
              xVertex: null,
            };
          });
        },
      } as unknown as EthSimulateV1Simulator,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
        executeCalldataHex: v4CompactCalldata,
        profitToken: WETH,
        rotatedEdgeIds: edgeIds,
        plan: mkDummyPlan(amountIn ?? amountInWeth, edgeIds.join("->")),
      }),
    },
    simRejectCache: new BlockScanSimRejectCache(),
    coarseGridWeth: [10_000_000_000_000_000n],
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-1", amountIn: E18, amountOut: 3_000n * E6 }],
  });
  assert.equal(
    capturedMinNetProfitWei,
    expectedFloor,
    "VictimOverlayEvaluator must forward minNetProfitWei into simulateParametricCycles context",
  );
});
