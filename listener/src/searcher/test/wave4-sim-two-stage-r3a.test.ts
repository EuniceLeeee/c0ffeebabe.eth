import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { AbiCoder, concat } from "ethers";
import "../../adapters/index.js";
import { morphoFlashAdapter } from "../../adapters/morpho-flash.js";
import { register } from "../../adapters/registry.js";
import { RuntimeAmountProgram } from "../../adapters/runtime-amount-program.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { loadBotVmV4RuntimeCode } from "../../shared/executor/botvm-executor.js";
import { StateCallAbortedError } from "../../shared/state/state-backend.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import { nextBlockBaseFee } from "../ev-evaluator.js";
import type { TokenEdge } from "../planner/token-graph.js";
import type { ResolvedPlan } from "../solver/solver.js";
import {
  directRevertedRuntimeHop,
  HOP_DIAGNOSTIC_SLOT,
  supportsHopDiagnostics,
} from "../simulator/direct-revert-hop.js";
import {
  ethSimulateV1AmountFeeBasis,
  EthSimulateV1Simulator,
  getPreRefundInnerGasUsed,
  isR3aTwoStageEnabled,
  isStandaloneTxGasMeasured,
  validateEthSimulateV1ExecutionInput,
  type EthSimulateV1Context,
  type EthSimulateV1PrefixCall,
  type ParametricCycleSimulationRequest,
  type ParametricCyclesBatchMetrics,
} from "../simulator/eth-simulate-v1.js";
import type { MdbxWireR3aCycleInput } from "../simulator/hot-wire-codec.js";
import type {
  LocalR2AccountOverride,
  LocalR2Envelope,
  LocalR2TargetEnv,
  StateStreamLocalR2Runner,
} from "../simulator/r2-local.js";
import type {
  MdbxAccountOverride,
  MdbxR2EnvelopeInput,
  MdbxR2Result,
  MdbxR3aResult,
  MdbxR3aTwoStageConfig,
  MdbxTargetBlockEnv,
  RustRevmStateBridge,
} from "../simulator/rust-revm-state-bridge.js";
import type { SimulationPhaseTiming } from "../simulator/sim-amount-selector.js";
import { SOLVER_BATCH_ITEM_GAS_CAP } from "../simulator/solver-batch-probe.js";
import { sanitizeExternalStateOverrides } from "../simulator/state-diff-override.js";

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

const ABI = AbiCoder.defaultAbiCoder();
const OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
const EXECUTOR = "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe";
const WETH = ADDR.WETH;
const USDC = ADDR.USDC;
const POOL_A = "0x1111111111111111111111111111111111111111";
const POOL_B = "0x2222222222222222222222222222222222222222";
const POOL_C = "0x3333333333333333333333333333333333333333";
const POOL_D = "0x4444444444444444444444444444444444444444";
const FEE_RECIPIENT = "0x6666666666666666666666666666666666666666";
const VICTIM_FROM = "0x7777777777777777777777777777777777777777";
const VICTIM_TO = "0x8888888888888888888888888888888888888888";

const SOLVER_PARAMETRIC_MAGIC = 0xba7c2001n;
const V4_CODE = loadBotVmV4RuntimeCode(OWNER);

const word = (n: bigint): string => `0x${n.toString(16).padStart(64, "0")}`;
const hex = (n: bigint | number): string => `0x${n.toString(16)}`;

const HEADER: BlockScanObservedHeader = {
  number: 26_676_500,
  hash: "0x" + "aa".repeat(32),
  parentHash: "0x" + "bb".repeat(32),
  timestamp: 1_798_000_000,
  baseFeePerGas: 1_000_000_000n,
  gasUsed: 15_000_000n,
  gasLimit: 60_000_000n,
  transactionHashes: [],
};
const SOURCE = { number: HEADER.number, hash: HEADER.hash, generation: 9 };
const TARGET_BASE_FEE = nextBlockBaseFee(HEADER)!;

function makeSwapProgram(pool: string): string {
  const calldataTemplate = concat(["0x12345678", ABI.encode(["uint256"], [0n])]);
  return bytesToHex(
    new RuntimeAmountProgram()
      .call(pool, calldataTemplate, { patches: [{ offset: 4, reg: 0 }] })
      .bytes(),
  );
}

function makeV4CyclePlan(
  amount: bigint,
  poolA = POOL_A,
  poolB = POOL_B,
  profitToken: string = WETH,
): ResolvedPlan {
  const midToken = profitToken.toLowerCase() === WETH.toLowerCase() ? USDC : WETH;
  const runtimeLegs = [
    { tokenIn: profitToken, tokenOut: midToken, program: makeSwapProgram(poolA) },
    { tokenIn: midToken, tokenOut: profitToken, program: makeSwapProgram(poolB) },
  ];
  return {
    root: {
      adapterId: "morpho-flash",
      target: ADDR.MORPHO,
      tokenIn: profitToken,
      tokenOut: profitToken,
      amount,
      params: {},
      children: [
        {
          adapterId: "runtime-amount-flow",
          target: EXECUTOR,
          tokenIn: profitToken,
          tokenOut: profitToken,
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
    profitToken,
    flashAmount: amount,
    templateName: `backrun:morpho-flash:${poolA.slice(0, 6)}`,
  };
}

interface CycleMeta {
  readonly label: string;
  readonly amount: bigint;
}

function makeCycleReq(
  sim: EthSimulateV1Simulator,
  opts: {
    readonly label: string;
    readonly poolA: string;
    readonly poolB: string;
    readonly coarseAmounts: readonly bigint[];
    readonly profitToken?: string;
    readonly maxAmountIn?: bigint;
    readonly fineCount?: number;
  },
): ParametricCycleSimulationRequest<CycleMeta> {
  const profitToken = opts.profitToken ?? WETH;
  const coarsePlans = opts.coarseAmounts.map((amt) =>
    makeV4CyclePlan(amt, opts.poolA, opts.poolB, profitToken),
  );
  const coarseMetaByAmount = new Map<bigint, CycleMeta>();
  for (let i = 0; i < coarsePlans.length; i++) {
    sim.compileResolvedPlan(coarsePlans[i]!);
    coarseMetaByAmount.set(opts.coarseAmounts[i]!, {
      label: opts.label,
      amount: opts.coarseAmounts[i]!,
    });
  }
  return {
    profitToken,
    ...(opts.maxAmountIn !== undefined ? { maxAmountIn: opts.maxAmountIn } : {}),
    ...(opts.fineCount !== undefined ? { fineCount: opts.fineCount } : {}),
    coarsePlans,
    coarseMetaByAmount,
    materializePlanAtAmount: (amt) => ({
      plan: makeV4CyclePlan(amt, opts.poolA, opts.poolB, profitToken),
      meta: { label: opts.label, amount: amt },
    }),
  };
}

function makeCtx(overrides: Partial<EthSimulateV1Context> = {}): EthSimulateV1Context {
  return {
    source: SOURCE,
    header: HEADER,
    signal: new AbortController().signal,
    deadlineAtMs: Date.now() + 10_000,
    captureAmountEvidence: true,
    ...overrides,
  };
}

function encodeMockParametricReturnData(
  items: ReadonlyArray<{
    readonly status: 0n | 1n | 2n;
    readonly bestAmount: bigint;
    readonly gasUsed: bigint;
    readonly preBalance: bigint;
    readonly postBalance: bigint;
    readonly trialsRun: bigint;
    readonly seedStatus: 0n | 1n | 2n;
    readonly fineProbes?: readonly bigint[];
    readonly xVertex?: bigint;
  }>,
): string {
  const headerWord = Buffer.from(ABI.encode(["uint256"], [BigInt(items.length)]).slice(2), "hex");
  const recs = items.map((it) => {
    const fp = it.fineProbes ?? [];
    return Buffer.from(
      ABI.encode(
        [
          "uint256",
          "uint256",
          "uint256",
          "uint256",
          "uint256",
          "uint256",
          "uint256",
          "uint256",
          "uint256",
          "uint256",
          "uint256",
          "uint256",
          "uint256",
        ],
        [
          SOLVER_PARAMETRIC_MAGIC,
          it.status,
          it.bestAmount,
          it.gasUsed,
          it.preBalance,
          it.postBalance,
          it.trialsRun,
          it.seedStatus,
          fp[0] ?? 0n,
          fp[1] ?? 0n,
          fp[2] ?? 0n,
          fp[3] ?? 0n,
          it.xVertex ?? 0n,
        ],
      ).slice(2),
      "hex",
    );
  });
  return "0x" + Buffer.concat([headerWord, ...recs]).toString("hex");
}

interface SpyRpcRequest {
  readonly method: string;
  readonly params: readonly unknown[];
}

interface SpyRpcServer {
  readonly url: string;
  readonly calls: SpyRpcRequest[];
  close: () => Promise<void>;
}

async function startSpyRpcServer(
  handler: (req: SpyRpcRequest) => unknown,
): Promise<SpyRpcServer> {
  const calls: SpyRpcRequest[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      id: number;
      method: string;
      params: unknown[];
    };
    const entry: SpyRpcRequest = { method: payload.method, params: payload.params };
    calls.push(entry);
    const result = await handler(entry);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: payload.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    calls,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeCheckedSimBlock(
  params: readonly unknown[],
  callResults: readonly Record<string, unknown>[],
): unknown[] {
  const simReq = params[0] as {
    blockStateCalls: Array<{
      blockOverrides: { number: string; time: string; gasLimit: string; baseFeePerGas: string };
    }>;
  };
  const pinned = params[1] as { blockHash: string };
  const ov = simReq.blockStateCalls[0]!.blockOverrides;
  return [
    {
      parentHash: pinned.blockHash,
      number: ov.number,
      timestamp: ov.time,
      gasLimit: ov.gasLimit,
      baseFeePerGas: ov.baseFeePerGas,
      calls: callResults,
    },
  ];
}

interface R3aCapturedCall {
  readonly chainId?: number;
  readonly parentNumber?: number;
  readonly parentHash: string;
  readonly targetEnv: MdbxTargetBlockEnv;
  readonly requiredCodeBundleIds?: readonly string[];
  readonly stateOverrides?: readonly MdbxAccountOverride[];
  readonly cycles: readonly MdbxWireR3aCycleInput[];
  readonly twoStage?: MdbxR3aTwoStageConfig;
  readonly maxThreads?: number;
  readonly deadlineMsFromNow?: number;
}

interface R2CapturedCall {
  readonly chainId?: number;
  readonly parentNumber?: number;
  readonly parentHash: string;
  readonly targetEnv: MdbxTargetBlockEnv;
  readonly requiredCodeBundleIds?: readonly string[];
  readonly sharedStateOverrides?: readonly MdbxAccountOverride[];
  readonly envelopes: readonly MdbxR2EnvelopeInput[];
  readonly maxThreads?: number;
  readonly deadlineMsFromNow?: number;
}

function createMockMdbxBridge(handlers: {
  readonly available?: boolean;
  readonly onRegisterCodeBundle?: (codeHex: string) => string | null;
  readonly onExecuteR3a?: (input: R3aCapturedCall) => Promise<MdbxR3aResult> | MdbxR3aResult;
  readonly onExecuteR2?: (input: R2CapturedCall) => Promise<MdbxR2Result> | MdbxR2Result;
}) {
  const r3aCalls: R3aCapturedCall[] = [];
  const r2Calls: R2CapturedCall[] = [];
  const registeredBundles = new Map<string, string>();
  let nextBundleId = 1;
  const mock = {
    get available(): boolean {
      return handlers.available ?? true;
    },
    registerCodeBundle(codeHex: string): string | null {
      if (handlers.onRegisterCodeBundle) {
        return handlers.onRegisterCodeBundle(codeHex);
      }
      const existing = registeredBundles.get(codeHex);
      if (existing) return existing;
      const id = `mock_bundle_${nextBundleId++}`;
      registeredBundles.set(codeHex, id);
      return id;
    },
    async tryExecuteR3aBatch(input: R3aCapturedCall): Promise<MdbxR3aResult> {
      r3aCalls.push(input);
      if (!handlers.onExecuteR3a) {
        return { kind: "fallback", reason: "unconfigured-r3a-mock" };
      }
      return await handlers.onExecuteR3a(input);
    },
    async tryExecuteR2Envelopes(input: R2CapturedCall): Promise<MdbxR2Result> {
      r2Calls.push(input);
      if (!handlers.onExecuteR2) {
        return { kind: "fallback", reason: "unconfigured-r2-mock" };
      }
      return await handlers.onExecuteR2(input);
    },
  };
  return {
    bridge: mock as unknown as RustRevmStateBridge,
    r3aCalls,
    r2Calls,
    registeredBundles,
  };
}

interface LocalRunnerCapturedCall {
  readonly targetEnv: LocalR2TargetEnv;
  readonly requiredCodeBundleIds: readonly string[];
  readonly sharedStateOverrides?: readonly LocalR2AccountOverride[];
  readonly envelopes: readonly LocalR2Envelope[];
}

function createSpyLocalR2Runner(handlers: {
  readonly r3aMode?: "off" | "shadow" | "on";
  readonly onRunEnvelopes?: (input: LocalRunnerCapturedCall) => Promise<unknown> | unknown;
}) {
  const calls: LocalRunnerCapturedCall[] = [];
  const statsCalls: unknown[] = [];
  let nextBundle = 1;
  const runner = {
    mode: "off" as const,
    r3aMode: handlers.r3aMode ?? "on",
    isInProcess: true,
    enterPriorityWork(_p: string) {
      return () => {};
    },
    registerCodeBundle(_codeHex: string) {
      return `local_bundle_${nextBundle++}`;
    },
    async runEnvelopes(input: LocalRunnerCapturedCall) {
      calls.push(input);
      if (!handlers.onRunEnvelopes) {
        throw new Error("localR2Runner.runEnvelopes MUST NOT be called");
      }
      return await handlers.onRunEnvelopes(input);
    },
    recordR3aLocalStats(stat: unknown) {
      statsCalls.push(stat);
    },
  };
  return {
    runner: runner as unknown as StateStreamLocalR2Runner,
    calls,
    statsCalls,
  };
}

test("1. isR3aTwoStageEnabled rollback switch and EthSimulateV1Simulator.isTwoStageMdbxR3aActive capability query", () => {
  assert.equal(isR3aTwoStageEnabled({}), true, "defaults true when SEARCHER_R3A_TWO_STAGE unset");
  assert.equal(isR3aTwoStageEnabled({ SEARCHER_R3A_TWO_STAGE: "" }), true);
  assert.equal(isR3aTwoStageEnabled({ SEARCHER_R3A_TWO_STAGE: "1" }), true);
  assert.equal(isR3aTwoStageEnabled({ SEARCHER_R3A_TWO_STAGE: "true" }), true);
  assert.equal(isR3aTwoStageEnabled({ SEARCHER_R3A_TWO_STAGE: "0" }), false);
  assert.equal(isR3aTwoStageEnabled({ SEARCHER_R3A_TWO_STAGE: "  0  " }), false);

  const availBridge = createMockMdbxBridge({ available: true }).bridge;
  const unavailBridge = createMockMdbxBridge({ available: false }).bridge;

  const prevFlag = process.env.SEARCHER_R3A_TWO_STAGE;
  try {
    delete process.env.SEARCHER_R3A_TWO_STAGE;
    const simAvail = new EthSimulateV1Simulator(
      "http://127.0.0.1:1",
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: true, mdbxBridge: availBridge },
    );
    const simUnavail = new EthSimulateV1Simulator(
      "http://127.0.0.1:1",
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: true, mdbxBridge: unavailBridge },
    );
    const simNull = new EthSimulateV1Simulator(
      "http://127.0.0.1:1",
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: true, mdbxBridge: null },
    );

    const simNoV4 = new EthSimulateV1Simulator(
      "http://127.0.0.1:1",
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: false, mdbxBridge: availBridge },
    );

    assert.equal(simAvail.isTwoStageMdbxR3aActive(), true);
    assert.equal(simUnavail.isTwoStageMdbxR3aActive(), false);
    assert.equal(simNull.isTwoStageMdbxR3aActive(), false);
    assert.equal(
      simNoV4.isTwoStageMdbxR3aActive(),
      false,
      "v4DynamicOpcodes: false must return isTwoStageMdbxR3aActive() === false even when MDBX bridge is available",
    );

    process.env.SEARCHER_R3A_TWO_STAGE = "0";
    assert.equal(
      simAvail.isTwoStageMdbxR3aActive(),
      false,
      "SEARCHER_R3A_TWO_STAGE=0 must disable isTwoStageMdbxR3aActive immediately",
    );

    process.env.SEARCHER_R3A_TWO_STAGE = "1";
    assert.equal(simAvail.isTwoStageMdbxR3aActive(), true);
    assert.equal(simUnavail.isTwoStageMdbxR3aActive(), false);
  } finally {
    if (prevFlag === undefined) delete process.env.SEARCHER_R3A_TWO_STAGE;
    else process.env.SEARCHER_R3A_TWO_STAGE = prevFlag;
  }
});

test("2. prefixLen === 0 dispatches ONE tryExecuteR3aBatch with twoStage.enabled=true, InlineTemplate, HOP_DIAGNOSTIC_SLOT, and 0 runEnvelopes/HTTP RPCs", async () => {
  assert.equal(supportsHopDiagnostics(V4_CODE.code), true, "BotVM v4 runtime code must support hop diagnostics");
  const spy = await startSpyRpcServer(() => {
    throw new Error("HTTP RPC MUST NOT be called when native MDBX two-stage R3a settles all cycles");
  });
  const localSpy = createSpyLocalR2Runner({ r3aMode: "on" });
  const prevFlag = process.env.SEARCHER_R3A_TWO_STAGE;
  delete process.env.SEARCHER_R3A_TWO_STAGE;

  try {
    const coarseGrid = [10n ** 16n, 5n * 10n ** 16n, 2n * 10n ** 17n];
    const fineWinnerAmt = 8n * 10n ** 16n;
    const fineProbes = [6n * 10n ** 16n, 8n * 10n ** 16n, 11n * 10n ** 16n, 14n * 10n ** 16n];
    const xVertex = 82n * 10n ** 15n;

    const mock = createMockMdbxBridge({
      onExecuteR3a(input) {
        return {
          kind: "executed",
          l2MdbxReads: 18,
          execMs: 0.65,
          cycles: [
            // Cycle 0: profitable winner with parabolic fine search (gross < baseFee floor? No, 5e15 >> 2e14!)
            {
              id: input.cycles[0]!.id!,
              ok: true,
              bestAmountHex: hex(fineWinnerAmt),
              bestGrossProfit: hex(5_000_000_000_000_000n),
              bestGasUsed: 195_000,
              bestPreBalance: hex(100_000n),
              bestPostBalance: hex(5_000_000_000_100_000n),
              fineProbes: fineProbes.map(hex),
              xVertex: hex(xVertex),
              trialsRun: 7,
              trials: [
                {
                  amountHex: hex(coarseGrid[0]!),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(185_000),
                  preRefundInnerGasUsed: hex(160_000),
                  preBalance: hex(100_000n),
                  postBalance: hex(1_000_000_000_100_000n),
                  grossProfit: hex(1_000_000_000_000_000n),
                  returnData: "0x",
                },
                {
                  amountHex: hex(fineWinnerAmt),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(195_000),
                  preRefundInnerGasUsed: hex(172_000),
                  preBalance: hex(100_000n),
                  postBalance: hex(5_000_000_000_100_000n),
                  grossProfit: hex(5_000_000_000_000_000n),
                  returnData: "0x",
                },
              ],
            },
            // Cycle 1: pruned at stage_b_ev (positive tiny gross profit below EV gas floor, 0 fine probes)
            {
              id: input.cycles[1]!.id!,
              ok: true,
              prunedStage: "stage_b_ev",
              bestAmountHex: hex(coarseGrid[1]!),
              bestGrossProfit: hex(50_000_000_000n),
              bestGasUsed: 180_000,
              bestPreBalance: hex(100_000n),
              bestPostBalance: hex(50_000_100_000n),
              fineProbes: [],
              trialsRun: 3,
              trials: [
                {
                  amountHex: hex(coarseGrid[0]!),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(175_000),
                  preRefundInnerGasUsed: hex(155_000),
                  preBalance: hex(100_000n),
                  postBalance: hex(10_000_100_000n),
                  grossProfit: hex(10_000_000_000n),
                  returnData: "0x",
                },
                {
                  amountHex: hex(coarseGrid[1]!),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(180_000),
                  preRefundInnerGasUsed: hex(158_000),
                  preBalance: hex(100_000n),
                  postBalance: hex(50_000_100_000n),
                  grossProfit: hex(50_000_000_000n),
                  returnData: "0x",
                },
              ],
            },
          ],
        };
      },
      // Leave R2 returning fallback here just to confirm standalone gas skips gracefully with 0 HTTP RPCs
      onExecuteR2() {
        return { kind: "fallback", reason: "mock-skip-standalone" };
      },
    });

    const sim = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      {
        solverBatchProbe: true,
        v4DynamicOpcodes: true,
        localR2Runner: localSpy.runner,
        mdbxBridge: mock.bridge,
      },
    );

    const extraStateDiffOverrides = sanitizeExternalStateOverrides(
      { [POOL_A]: { stateDiff: { [word(3n)]: word(77n) } } },
      [OWNER, EXECUTOR],
    ).stateDiff;
    const timings: SimulationPhaseTiming[] = [];
    let metrics: ParametricCyclesBatchMetrics | undefined;

    const req0 = makeCycleReq(sim, {
      label: "c0",
      poolA: POOL_A,
      poolB: POOL_B,
      coarseAmounts: coarseGrid,
      maxAmountIn: 10n * 10n ** 18n,
      fineCount: 4,
    });
    const req1 = makeCycleReq(sim, {
      label: "c1",
      poolA: POOL_C,
      poolB: POOL_D,
      coarseAmounts: coarseGrid,
      maxAmountIn: 5n * 10n ** 18n,
      fineCount: 4,
    });

    const outcomes = await sim.simulateParametricCycles(
      [req0, req1],
      makeCtx({
        extraStateDiffOverrides,
        blockFeeRecipient: FEE_RECIPIENT,
        minNetProfitWei: 1_000_000_000_000n,
        onSimulationTiming: (t) => timings.push(t),
        onParametricMetrics: (m) => {
          metrics = m;
        },
      }),
    );

    assert.equal(spy.calls.length, 0, "expected 0 HTTP RPC calls");
    assert.equal(localSpy.calls.length, 0, "expected 0 localR2Runner.runEnvelopes calls");
    assert.equal(timings.filter((t) => t.phase === "rpc").length, 0, "must NOT emit rpc timing");
    assert.equal(mock.r3aCalls.length, 1, "expected exactly ONE tryExecuteR3aBatch dispatch");

    const r3aCall = mock.r3aCalls[0]!;
    assert.equal(r3aCall.chainId, 1);
    assert.equal(r3aCall.parentNumber, HEADER.number);
    assert.equal(r3aCall.parentHash, HEADER.hash);
    assert.equal(r3aCall.targetEnv.number, HEADER.number + 1);
    assert.equal(r3aCall.targetEnv.timestamp, HEADER.timestamp + 12);
    assert.equal(r3aCall.targetEnv.baseFeePerGas, Number(TARGET_BASE_FEE));
    assert.equal(r3aCall.targetEnv.feeRecipient, FEE_RECIPIENT.toLowerCase());
    assert.equal(r3aCall.targetEnv.excessBlobGas, 0);

    // Verify twoStage config
    assert.deepEqual(r3aCall.twoStage, {
      enabled: true,
      wethAddress: WETH.toLowerCase(),
      minNetProfitWei: hex(1_000_000_000_000n),
      fineTopK: 3,
      fineCount: 4,
    });

    // Verify stateOverrides: owner balance WITHOUT solverBatchOwnerCode, executor code + HOP_DIAGNOSTIC_SLOT, extraStateDiff
    const ovByAddr = new Map(
      (r3aCall.stateOverrides ?? []).map((o) => [o.address.toLowerCase(), o]),
    );
    const ownerOv = ovByAddr.get(OWNER.toLowerCase());
    assert.ok(ownerOv?.balance, "owner must have OWNER_GAS_BALANCE override");
    assert.equal(ownerOv?.code, undefined, "two-stage R3a must NOT attach inline code on owner");
    assert.equal(
      ownerOv?.codeBundleId,
      undefined,
      "two-stage R3a must NOT attach solverBatchOwnerCode on owner",
    );
    const execOv = ovByAddr.get(EXECUTOR.toLowerCase());
    assert.ok(execOv?.codeBundleId, "executor must have BotVM codeBundleId");
    assert.equal(execOv?.stateDiff?.length, 1);
    assert.equal(execOv?.stateDiff?.[0]?.[0], HOP_DIAGNOSTIC_SLOT);
    assert.match(execOv?.stateDiff?.[0]?.[1] ?? "", /^0x[0-9a-f]{64}$/);
    assert.deepEqual(ovByAddr.get(POOL_A.toLowerCase())?.stateDiff, [[word(3n), word(77n)]]);

    // Verify InlineTemplate cycle payloads
    assert.equal(r3aCall.cycles.length, 2);
    assert.equal(r3aCall.cycles[0]!.id, "r3a-2s-c0");
    assert.equal(r3aCall.cycles[1]!.id, "r3a-2s-c1");
    assert.equal(r3aCall.cycles[0]!.profitToken, WETH);
    assert.equal(r3aCall.cycles[0]!.executor, EXECUTOR);
    assert.equal(r3aCall.cycles[0]!.owner, OWNER);
    assert.ok((r3aCall.cycles[0]!.patchOffsets16?.length ?? 0) > 0);
    assert.match(r3aCall.cycles[0]!.templateCalldataHex ?? "", /^0x[0-9a-f]+$/i);
    assert.deepEqual(r3aCall.cycles[0]!.amountsHex, coarseGrid.map(hex));
    assert.equal(r3aCall.cycles[0]!.maxAmountIn, hex(10n * 10n ** 18n));
    assert.equal(r3aCall.cycles[0]!.gasLimit, Number(SOLVER_BATCH_ITEM_GAS_CAP));

    // Verify mapped outcomes & metrics
    assert.equal(outcomes.length, 2);
    assert.equal(outcomes[0]!.bestAmount, fineWinnerAmt);
    assert.equal(outcomes[0]!.bestMeta?.label, "c0");
    assert.equal(outcomes[0]!.bestMeta?.amount, fineWinnerAmt);
    assert.equal(outcomes[0]!.bestResult.success, true);
    assert.equal(outcomes[0]!.bestResult.grossProfit, 5_000_000_000_000_000n);
    assert.equal(outcomes[0]!.bestResult.preProfitTokenBalance, 100_000n);
    assert.equal(getPreRefundInnerGasUsed(outcomes[0]!.bestResult), 172_000n);
    assert.deepEqual(outcomes[0]!.fineProbes, fineProbes);
    assert.equal(outcomes[0]!.xVertex, xVertex);
    assert.equal(outcomes[0]!.trialsRun, 7);
    assert.ok(ethSimulateV1AmountFeeBasis(outcomes[0]!.bestResult, SOURCE) !== null);

    assert.equal(outcomes[1]!.bestAmount, coarseGrid[1]!);
    assert.equal(outcomes[1]!.bestResult.success, true);
    assert.equal(outcomes[1]!.bestResult.grossProfit, 50_000_000_000n);
    assert.deepEqual(outcomes[1]!.fineProbes, []);
    assert.equal(outcomes[1]!.xVertex, null);
    assert.equal(outcomes[1]!.trialsRun, 3);

    assert.equal(metrics?.localHitCycles, 2);
    assert.equal(metrics?.rpcCount, 0);
    assert.ok((metrics?.localExecMs ?? 0) > 0);

    // Also check fineCount=0 (enableWave2Refine disabled) and omitted minNetProfitWei -> "0x0"
    const reqNoRefine = makeCycleReq(sim, {
      label: "no-refine",
      poolA: POOL_A,
      poolB: POOL_B,
      coarseAmounts: coarseGrid,
      fineCount: 0,
    });
    mock.r3aCalls.length = 0;
    const mockNoRef = createMockMdbxBridge({
      onExecuteR3a(input) {
        return {
          kind: "executed",
          l2MdbxReads: 2,
          execMs: 0.1,
          cycles: [
            {
              id: input.cycles[0]!.id!,
              ok: true,
              prunedStage: "stage_a",
              trialsRun: 1,
              trials: [
                {
                  amountHex: hex(coarseGrid[0]!),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(110_000),
                  preBalance: hex(500n),
                  postBalance: hex(500n),
                  grossProfit: "0x0",
                  returnData: "0x",
                },
              ],
            },
          ],
        };
      },
    });
    const simNoRef = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: true, mdbxBridge: mockNoRef.bridge },
    );
    await simNoRef.simulateParametricCycles([reqNoRefine], makeCtx());
    assert.equal(mockNoRef.r3aCalls[0]!.twoStage?.fineCount, 0);
    assert.equal(mockNoRef.r3aCalls[0]!.twoStage?.minNetProfitWei, "0x0");
  } finally {
    if (prevFlag === undefined) delete process.env.SEARCHER_R3A_TWO_STAGE;
    else process.env.SEARCHER_R3A_TWO_STAGE = prevFlag;
    await spy.close();
  }
});

test("3. Stage A revert preserves seedRevertResult + DirectRevertEvidence (returnData + diagnosticKey) and Stage A zero-profit / halt parity", async () => {
  const spy = await startSpyRpcServer((req) => {
    // Only the EVM halt cycle (Cycle 2) should fail closed to HTTP!
    const simReq = req.params[0] as { blockStateCalls: Array<{ calls: unknown[] }> };
    assert.equal(simReq.blockStateCalls[0]!.calls.length, 1);
    return makeCheckedSimBlock(req.params, [
      {
        status: "0x1",
        gasUsed: "0x100000",
        returnData: encodeMockParametricReturnData([
          {
            status: 1n,
            bestAmount: 10n ** 16n,
            gasUsed: 150_000n,
            preBalance: 1000n,
            postBalance: 2000n,
            trialsRun: 2n,
            seedStatus: 1n,
          },
        ]),
      },
    ]);
  });

  const prevFlag = process.env.SEARCHER_R3A_TWO_STAGE;
  delete process.env.SEARCHER_R3A_TWO_STAGE;

  try {
    const coarseGrid = [10n ** 16n, 5n * 10n ** 16n];
    const revertReturnData = "0x08c379a0deadbeef";
    let observedDiagKey: string | undefined;

    const mock = createMockMdbxBridge({
      onExecuteR3a(input) {
        const execOv = (input.stateOverrides ?? []).find(
          (o) => o.address.toLowerCase() === EXECUTOR.toLowerCase(),
        );
        observedDiagKey = execOv?.stateDiff?.find(([slot]) => slot === HOP_DIAGNOSTIC_SLOT)?.[1];
        return {
          kind: "executed",
          l2MdbxReads: 6,
          execMs: 0.25,
          cycles: [
            // Cycle 0: Stage A authentic revert with returnData
            {
              id: input.cycles[0]!.id!,
              ok: true,
              prunedStage: "stage_a",
              trialsRun: 1,
              trials: [
                {
                  amountHex: hex(coarseGrid[0]!),
                  ok: true,
                  status: "0x0",
                  gasUsed: hex(92_000),
                  preBalance: hex(1000n),
                  postBalance: hex(1000n),
                  grossProfit: "0x0",
                  returnData: revertReturnData,
                  error: "revert",
                },
              ],
            },
            // Cycle 1: Stage A executed success with gross <= 0 (negative gross profit)
            {
              id: input.cycles[1]!.id!,
              ok: true,
              prunedStage: "stage_a",
              trialsRun: 1,
              trials: [
                {
                  amountHex: hex(coarseGrid[0]!),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(120_000),
                  preBalance: hex(1000n),
                  postBalance: hex(950n),
                  grossProfit: "-50",
                  returnData: "0x",
                },
              ],
            },
            // Cycle 2: Non-revert EVM halt (OutOfGas) MUST fail closed to HTTP, never misclassified as revert!
            {
              id: input.cycles[2]!.id!,
              ok: true,
              prunedStage: "stage_a",
              trialsRun: 1,
              trials: [
                {
                  amountHex: hex(coarseGrid[0]!),
                  ok: true,
                  status: "0x0",
                  gasUsed: hex(SOLVER_BATCH_ITEM_GAS_CAP),
                  preBalance: hex(1000n),
                  postBalance: hex(1000n),
                  grossProfit: "0x0",
                  returnData: "0x",
                  error: "halt: OutOfGas",
                },
              ],
            },
          ],
        };
      },
    });

    const sim = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: true, mdbxBridge: mock.bridge },
    );

    const req0 = makeCycleReq(sim, {
      label: "revert-c0",
      poolA: POOL_A,
      poolB: POOL_B,
      coarseAmounts: coarseGrid,
    });
    const req1 = makeCycleReq(sim, {
      label: "zero-c1",
      poolA: POOL_C,
      poolB: POOL_D,
      coarseAmounts: coarseGrid,
    });
    const req2 = makeCycleReq(sim, {
      label: "halt-c2",
      poolA: "0x5555555555555555555555555555555555555555",
      poolB: POOL_B,
      coarseAmounts: coarseGrid,
    });

    const [out0, out1, out2] = await sim.simulateParametricCycles([req0, req1, req2], makeCtx());

    assert.ok(observedDiagKey && /^0x[0-9a-f]{64}$/.test(observedDiagKey));
    assert.equal(spy.calls.length, 1, "ONLY the EVM halt cycle must fail closed to HTTP");

    // Cycle 0: authentic Stage A revert with full DirectRevertEvidence
    assert.equal(out0!.bestResult.success, false);
    assert.equal(out0!.bestResult.failure?.code, "TRANSACTION_REVERTED");
    assert.ok(out0!.seedRevertResult, "seedRevertResult must be populated on Stage A revert");
    assert.equal(out0!.seedRevertResult, out0!.bestResult);
    assert.equal(out0!.trialsRun, 1);
    assert.equal(out0!.bestAmount, coarseGrid[0]!);
    const ev = out0!.seedRevertResult!.revertEvidence;
    assert.ok(ev, "DirectRevertEvidence must be attached onto seedRevertResult");
    assert.equal(
      Object.prototype.propertyIsEnumerable.call(out0!.seedRevertResult, "revertEvidence"),
      false,
      "revertEvidence must remain non-enumerable",
    );
    assert.equal(ev.returnData, revertReturnData);
    assert.equal(ev.errorData, revertReturnData);
    assert.equal(ev.gasUsed, "92000");
    const validatedInput = validateEthSimulateV1ExecutionInput(ev.executionInput);
    assert.equal(
      "diagnosticKey" in validatedInput ? validatedInput.diagnosticKey : undefined,
      observedDiagKey,
      "DirectRevertEvidence executionInput.diagnosticKey must match HOP_DIAGNOSTIC_SLOT stateDiff",
    );
    assert.equal(typeof out0!.seedRevertResult!.traceRevert, "function");

    // directRevertedRuntimeHop consumes revertEvidence cleanly without throwing (returns null for v4 compact script)
    const dummyEdges = [
      { tokenIn: WETH, tokenOut: USDC, target: POOL_A } as unknown as TokenEdge,
      { tokenIn: USDC, tokenOut: WETH, target: POOL_B } as unknown as TokenEdge,
    ];
    assert.equal(directRevertedRuntimeHop(out0!.bestPlan, dummyEdges, ev), null);

    // Cycle 1: executed gross <= 0 (NOT a revert!)
    assert.equal(out1!.bestResult.success, false);
    assert.equal(out1!.bestResult.failure, undefined);
    const compiledNonPositive = sim.compileResolvedPlan(out1!.bestPlan);
    assert.equal(out1!.bestResult.calldata, compiledNonPositive.calldata);
    assert.equal(out1!.bestResult.scriptHex, compiledNonPositive.scriptHex);
    assert.equal(out1!.bestResult.revertEvidence, undefined);
    assert.equal(out1!.bestResult.grossProfit, 0n);
    assert.equal(out1!.bestResult.gasUsed, 0n);
    assert.equal(out1!.bestResult.preProfitTokenBalance, 1000n);
    assert.equal(out1!.seedRevertResult, undefined);
    assert.equal(out1!.bestAmount, coarseGrid[0]!);
    assert.equal(out1!.trialsRun, 1);

    // Cycle 2: EVM halt fell closed to HTTP and succeeded cleanly
    assert.equal(out2!.bestResult.success, true);
    assert.equal(out2!.bestResult.grossProfit, 1000n);
  } finally {
    if (prevFlag === undefined) delete process.env.SEARCHER_R3A_TWO_STAGE;
    else process.env.SEARCHER_R3A_TWO_STAGE = prevFlag;
    await spy.close();
  }
});

test("4. Partial cycle ok:false falls back ONLY that cycle to SolverBatchProbe/HTTP; registerCodeBundle null & abort/deadline fail closed", async () => {
  const observedFallbackCycleCounts: number[] = [];
  const spy = await startSpyRpcServer((req) => {
    const simReq = req.params[0] as {
      blockStateCalls: Array<{ calls: Array<{ data: string }> }>;
    };
    const calls = simReq.blockStateCalls[0]!.calls;
    const callResults = calls.map((call) => {
      assert.ok(call.data.startsWith("0xba7c2000"));
      const buf = Buffer.from(call.data.slice(10), "hex");
      let pos = 0;
      const items: Array<{
        status: 1n;
        bestAmount: bigint;
        gasUsed: bigint;
        preBalance: bigint;
        postBalance: bigint;
        trialsRun: bigint;
        seedStatus: 1n;
      }> = [];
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
        items.push({
          status: 1n,
          bestAmount: seedAmt,
          gasUsed: 160_000n,
          preBalance: 1000n,
          postBalance: 1000n + 777n,
          trialsRun: BigInt(coarseCount),
          seedStatus: 1n,
        });
      }
      observedFallbackCycleCounts.push(items.length);
      return {
        status: "0x1",
        gasUsed: "0x100000",
        returnData: encodeMockParametricReturnData(items),
      };
    });
    return makeCheckedSimBlock(req.params, callResults);
  });

  const prevFlag = process.env.SEARCHER_R3A_TWO_STAGE;
  delete process.env.SEARCHER_R3A_TWO_STAGE;

  try {
    const coarseGrid = [10n ** 16n, 5n * 10n ** 16n];
    // 4a. 3 cycles: c0 succeeds locally, c1 ok:false (concurrent commit), c2 succeeds locally -> ONLY c1 hits HTTP!
    const mockPartial = createMockMdbxBridge({
      onExecuteR3a(input) {
        return {
          kind: "executed",
          l2MdbxReads: 10,
          execMs: 0.4,
          cycles: [
            {
              id: input.cycles[0]!.id!,
              ok: true,
              bestAmountHex: hex(coarseGrid[1]!),
              bestGrossProfit: hex(333n),
              bestGasUsed: 150_000,
              bestPreBalance: hex(100n),
              bestPostBalance: hex(433n),
              trialsRun: 2,
              trials: [
                {
                  amountHex: hex(coarseGrid[0]!),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(140_000),
                  preBalance: hex(100n),
                  postBalance: hex(200n),
                  grossProfit: hex(100n),
                  returnData: "0x",
                },
                {
                  amountHex: hex(coarseGrid[1]!),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(150_000),
                  preBalance: hex(100n),
                  postBalance: hex(433n),
                  grossProfit: hex(333n),
                  returnData: "0x",
                },
              ],
            },
            {
              id: input.cycles[1]!.id!,
              ok: false,
              trials: [
                {
                  amountHex: hex(coarseGrid[0]!),
                  ok: false,
                  evmError: "concurrent_mdbx_commit",
                },
              ],
            },
            {
              id: input.cycles[2]!.id!,
              ok: true,
              bestAmountHex: hex(coarseGrid[1]!),
              bestGrossProfit: hex(444n),
              bestGasUsed: 155_000,
              bestPreBalance: hex(200n),
              bestPostBalance: hex(644n),
              trialsRun: 2,
              trials: [
                {
                  amountHex: hex(coarseGrid[0]!),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(145_000),
                  preBalance: hex(200n),
                  postBalance: hex(300n),
                  grossProfit: hex(100n),
                  returnData: "0x",
                },
                {
                  amountHex: hex(coarseGrid[1]!),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(155_000),
                  preBalance: hex(200n),
                  postBalance: hex(644n),
                  grossProfit: hex(444n),
                  returnData: "0x",
                },
              ],
            },
          ],
        };
      },
    });

    const simPartial = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: true, mdbxBridge: mockPartial.bridge },
    );

    const reqs = [
      makeCycleReq(simPartial, { label: "c0", poolA: POOL_A, poolB: POOL_B, coarseAmounts: coarseGrid }),
      makeCycleReq(simPartial, { label: "c1", poolA: POOL_C, poolB: POOL_D, coarseAmounts: coarseGrid }),
      makeCycleReq(simPartial, {
        label: "c2",
        poolA: "0x5555555555555555555555555555555555555555",
        poolB: POOL_B,
        coarseAmounts: coarseGrid,
      }),
    ];
    let metrics: ParametricCyclesBatchMetrics | undefined;
    const outs = await simPartial.simulateParametricCycles(
      reqs,
      makeCtx({ onParametricMetrics: (m) => { metrics = m; } }),
    );
    assert.equal(mockPartial.r3aCalls.length, 1);
    assert.equal(spy.calls.length, 1, "ONLY the 1 failed cycle must fall back to HTTP");
    assert.deepEqual(observedFallbackCycleCounts, [1], "HTTP fallback envelope must carry ONLY 1 cycle");
    assert.deepEqual(
      outs.map((o) => o.bestResult.grossProfit),
      [333n, 777n, 444n],
    );
    assert.equal(metrics?.localHitCycles, 2);
    assert.equal(metrics?.localFallbackCycles, 1);

    // 4b. If registerCodeBundle returns null for executorRuntimeCode, must skip tryExecuteR3aBatch & fall back cleanly
    spy.calls.length = 0;
    observedFallbackCycleCounts.length = 0;
    const mockBadBundle = createMockMdbxBridge({
      onRegisterCodeBundle() {
        return null;
      },
      onExecuteR3a() {
        throw new Error("tryExecuteR3aBatch MUST NOT run when executorRuntimeCode bundle registration fails");
      },
    });
    const simBadBundle = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: true, mdbxBridge: mockBadBundle.bridge },
    );
    const badBundleOuts = await simBadBundle.simulateParametricCycles(
      [makeCycleReq(simBadBundle, { label: "b0", poolA: POOL_A, poolB: POOL_B, coarseAmounts: coarseGrid })],
      makeCtx(),
    );
    assert.equal(mockBadBundle.r3aCalls.length, 0);
    assert.equal(spy.calls.length, 1);
    assert.equal(badBundleOuts[0]!.bestResult.grossProfit, 777n);

    // 4b-2. Full kind:"fallback" (e.g. state_masking_active / stale_tip) fails closed cleanly to HTTP
    spy.calls.length = 0;
    observedFallbackCycleCounts.length = 0;
    const mockFullFallback = createMockMdbxBridge({
      onExecuteR3a() {
        return { kind: "fallback", reason: "state_masking_active", stateMaskingActive: true };
      },
    });
    const simFullFallback = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: true, mdbxBridge: mockFullFallback.bridge },
    );
    const fullFallbackOuts = await simFullFallback.simulateParametricCycles(
      [
        makeCycleReq(simFullFallback, { label: "fb0", poolA: POOL_A, poolB: POOL_B, coarseAmounts: coarseGrid }),
        makeCycleReq(simFullFallback, { label: "fb1", poolA: POOL_C, poolB: POOL_D, coarseAmounts: coarseGrid }),
      ],
      makeCtx(),
    );
    assert.equal(mockFullFallback.r3aCalls.length, 1);
    assert.equal(spy.calls.length, 1);
    assert.deepEqual(
      fullFallbackOuts.map((o) => o.bestResult.grossProfit),
      [777n, 777n],
    );

    // 4c. Abort signal & deadline cancellation mid-flight reject cleanly with StateCallAbortedError and 0 HTTP calls
    spy.calls.length = 0;
    const mockHanging = createMockMdbxBridge({
      onExecuteR3a() {
        return new Promise<MdbxR3aResult>(() => {});
      },
    });
    const simHanging = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: true, mdbxBridge: mockHanging.bridge },
    );
    const abortReq = makeCycleReq(simHanging, {
      label: "abort",
      poolA: POOL_A,
      poolB: POOL_B,
      coarseAmounts: coarseGrid,
    });
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 15);
    await assert.rejects(
      () =>
        simHanging.simulateParametricCycles(
          [abortReq],
          makeCtx({ signal: ctrl.signal, deadlineAtMs: Date.now() + 5_000 }),
        ),
      (err: unknown) => err instanceof StateCallAbortedError && err.kind === "signal",
    );
    await assert.rejects(
      () =>
        simHanging.simulateParametricCycles(
          [abortReq],
          makeCtx({ deadlineAtMs: Date.now() + 25 }),
        ),
      (err: unknown) => err instanceof StateCallAbortedError && err.kind === "deadline",
    );
    assert.equal(spy.calls.length, 0, "aborted/expired MDBX two-stage calls must issue 0 HTTP RPCs");
  } finally {
    if (prevFlag === undefined) delete process.env.SEARCHER_R3A_TWO_STAGE;
    else process.env.SEARCHER_R3A_TWO_STAGE = prevFlag;
    await spy.close();
  }
});

test("5. prefixLen > 0 or SEARCHER_R3A_TWO_STAGE=0 bypasses native two-stage MDBX cleanly", async () => {
  const spy = await startSpyRpcServer((req) => {
    const simReq = req.params[0] as {
      blockStateCalls: Array<{ calls: Array<{ data: string }> }>;
    };
    const calls = simReq.blockStateCalls[0]!.calls;
    const results = calls.map((c) => {
      if (c.data.startsWith("0xba7c2000")) {
        return {
          status: "0x1",
          gasUsed: "0x100000",
          returnData: encodeMockParametricReturnData([
            {
              status: 1n,
              bestAmount: 5n * 10n ** 16n,
              gasUsed: 165_000n,
              preBalance: 1000n,
              postBalance: 1555n,
              trialsRun: 2n,
              seedStatus: 1n,
            },
          ]),
        };
      }
      // Prefix call
      return { status: "0x1", gasUsed: "0x10000", returnData: "0x" };
    });
    return makeCheckedSimBlock(req.params, results);
  });

  const prevFlag = process.env.SEARCHER_R3A_TWO_STAGE;
  try {
    const coarseGrid = [10n ** 16n, 5n * 10n ** 16n];
    const mock = createMockMdbxBridge({
      onExecuteR3a() {
        throw new Error("tryExecuteR3aBatch MUST NOT be called when bypassed");
      },
    });
    const localSpy = createSpyLocalR2Runner({
      r3aMode: "on",
      onRunEnvelopes(input) {
        return {
          kind: "executed",
          execMs: 0.2,
          outcomes: input.envelopes.map((env) => ({
            id: env.id,
            ok: true,
            calls: [
              {
                status: "0x1",
                gasUsed: "0x80000",
                returnData: encodeMockParametricReturnData([
                  {
                    status: 1n,
                    bestAmount: 5n * 10n ** 16n,
                    gasUsed: 150_000n,
                    preBalance: 1000n,
                    postBalance: 1888n,
                    trialsRun: 2n,
                    seedStatus: 1n,
                  },
                ]),
              },
            ],
          })),
        };
      },
    });

    const sim = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      {
        solverBatchProbe: true,
        v4DynamicOpcodes: true,
        localR2Runner: localSpy.runner,
        mdbxBridge: mock.bridge,
      },
    );
    const req = makeCycleReq(sim, {
      label: "bypass",
      poolA: POOL_A,
      poolB: POOL_B,
      coarseAmounts: coarseGrid,
    });

    // 5a. prefixLen > 0 bypasses BOTH MDBX two-stage AND localR2Runner -> routes straight to HTTP
    delete process.env.SEARCHER_R3A_TWO_STAGE;
    const prefixCalls: readonly EthSimulateV1PrefixCall[] = [
      { from: VICTIM_FROM, to: VICTIM_TO, data: "0x12345678", gas: "0x100000" },
    ];
    const [prefixOut] = await sim.simulateParametricCycles([req], makeCtx({ prefixCalls }));
    assert.equal(mock.r3aCalls.length, 0);
    assert.equal(localSpy.calls.length, 0);
    assert.equal(spy.calls.length, 1);
    assert.equal(prefixOut!.bestResult.grossProfit, 555n);

    // 5b. SEARCHER_R3A_TWO_STAGE=0 bypasses MDBX two-stage -> falls through cleanly to existing SolverBatchProbe localR2Runner!
    process.env.SEARCHER_R3A_TWO_STAGE = "0";
    assert.equal(sim.isTwoStageMdbxR3aActive(), false);
    const [rollbackOut] = await sim.simulateParametricCycles([req], makeCtx());
    assert.equal(mock.r3aCalls.length, 0);
    assert.equal(localSpy.calls.length, 1, "rollback SEARCHER_R3A_TWO_STAGE=0 must fall through to localR2Runner");
    assert.equal(spy.calls.length, 1, "no extra HTTP RPC when localR2Runner handles rollback");
    assert.equal(rollbackOut!.bestResult.grossProfit, 888n);
  } finally {
    if (prevFlag === undefined) delete process.env.SEARCHER_R3A_TWO_STAGE;
    else process.env.SEARCHER_R3A_TWO_STAGE = prevFlag;
    await spy.close();
  }
});

test("6. Whale > 64 WETH rising curve triggers bounded 2nd tryExecuteR3aBatch probe and merges higher whale peak", async () => {
  const spy = await startSpyRpcServer(() => {
    throw new Error("HTTP RPC MUST NOT be called when MDBX handles both coarse and whale probes");
  });
  const prevFlag = process.env.SEARCHER_R3A_TWO_STAGE;
  delete process.env.SEARCHER_R3A_TWO_STAGE;

  try {
    const WETH_1 = 10n ** 18n;
    const coarseGrid = [1n * WETH_1, 8n * WETH_1, 64n * WETH_1];
    const maxCap = 512n * WETH_1;
    const whaleBestAmt = 200n * WETH_1;
    const whaleFineProbes = [160n * WETH_1, 200n * WETH_1, 240n * WETH_1, 320n * WETH_1];

    const mock = createMockMdbxBridge({
      onExecuteR3a(input) {
        if (input.cycles[0]!.id === "r3a-2s-c0") {
          // 1st probe: rising curve peaking at topCoarse = 64 WETH (>= 0.9 * 64 WETH)
          return {
            kind: "executed",
            l2MdbxReads: 12,
            execMs: 0.3,
            cycles: [
              {
                id: "r3a-2s-c0",
                ok: true,
                bestAmountHex: hex(64n * WETH_1),
                bestGrossProfit: hex(2n * WETH_1),
                bestGasUsed: 200_000,
                bestPreBalance: hex(10n * WETH_1),
                bestPostBalance: hex(12n * WETH_1),
                fineProbes: [],
                trialsRun: 3,
                trials: [
                  {
                    amountHex: hex(1n * WETH_1),
                    ok: true,
                    status: "0x1",
                    gasUsed: hex(185_000),
                    preRefundInnerGasUsed: hex(160_000),
                    preBalance: hex(10n * WETH_1),
                    postBalance: hex(10n * WETH_1 + 5n * 10n ** 16n),
                    grossProfit: hex(5n * 10n ** 16n),
                    returnData: "0x",
                  },
                  {
                    amountHex: hex(64n * WETH_1),
                    ok: true,
                    status: "0x1",
                    gasUsed: hex(200_000),
                    preRefundInnerGasUsed: hex(175_000),
                    preBalance: hex(10n * WETH_1),
                    postBalance: hex(12n * WETH_1),
                    grossProfit: hex(2n * WETH_1),
                    returnData: "0x",
                  },
                ],
              },
            ],
          };
        }
        // 2nd bounded whale probe: [64 WETH, 256 WETH, 512 WETH]
        assert.equal(input.cycles[0]!.id, "r3a-2s-whale-c0");
        assert.deepEqual(input.cycles[0]!.amountsHex, [
          hex(64n * WETH_1),
          hex(256n * WETH_1),
          hex(512n * WETH_1),
        ]);
        assert.equal(input.cycles[0]!.maxAmountIn, hex(maxCap));
        assert.equal(input.twoStage?.enabled, true);
        return {
          kind: "executed",
          l2MdbxReads: 8,
          execMs: 0.25,
          cycles: [
            {
              id: "r3a-2s-whale-c0",
              ok: true,
              bestAmountHex: hex(whaleBestAmt),
              bestGrossProfit: hex(5n * WETH_1),
              bestGasUsed: 210_000,
              bestPreBalance: hex(10n * WETH_1),
              bestPostBalance: hex(15n * WETH_1),
              fineProbes: whaleFineProbes.map(hex),
              xVertex: hex(205n * WETH_1),
              trialsRun: 7,
              trials: [
                {
                  amountHex: hex(64n * WETH_1),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(200_000),
                  preRefundInnerGasUsed: hex(175_000),
                  preBalance: hex(10n * WETH_1),
                  postBalance: hex(12n * WETH_1),
                  grossProfit: hex(2n * WETH_1),
                  returnData: "0x",
                },
                {
                  amountHex: hex(whaleBestAmt),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(210_000),
                  preRefundInnerGasUsed: hex(185_000),
                  preBalance: hex(10n * WETH_1),
                  postBalance: hex(15n * WETH_1),
                  grossProfit: hex(5n * WETH_1),
                  returnData: "0x",
                },
              ],
            },
          ],
        };
      },
      onExecuteR2(input) {
        return {
          kind: "executed",
          l2MdbxReads: 2,
          execMs: 0.1,
          outcomes: [
            {
              id: input.envelopes[0]!.id,
              ok: true,
              calls: [
                {
                  status: "0x1",
                  gasUsed: hex(198_765),
                  preRefundInnerGasUsed: hex(184_321),
                  returnData: "0x",
                },
              ],
            },
          ],
        };
      },
    });

    const sim = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: true, mdbxBridge: mock.bridge },
    );

    const req = makeCycleReq(sim, {
      label: "whale",
      poolA: POOL_A,
      poolB: POOL_B,
      coarseAmounts: coarseGrid,
      maxAmountIn: maxCap,
      fineCount: 4,
    });
    const [out] = await sim.simulateParametricCycles([req], makeCtx());

    assert.equal(spy.calls.length, 0);
    assert.equal(mock.r3aCalls.length, 2, "expected initial two-stage probe + 2nd bounded whale probe");
    assert.equal(mock.r2Calls.length, 1, "expected 1 standalone gas verification on whale winner");
    assert.equal(out!.bestAmount, whaleBestAmt);
    assert.equal(out!.bestResult.success, true);
    assert.equal(out!.bestResult.grossProfit, 5n * WETH_1);
    assert.equal(out!.bestResult.gasUsed, 198_765n);
    assert.equal(isStandaloneTxGasMeasured(out!.bestResult), true);
    assert.equal(out!.trialsRun, 10, "trialsRun must sum initial (3) + whale (7) probes");
    assert.deepEqual(out!.fineProbes, whaleFineProbes);
    assert.equal(out!.xVertex, 205n * WETH_1);

    // 6b. If bounded 2nd whale probe fails closed (kind:"fallback"), ONLY that whale cycle falls back to HTTP while sibling settles locally
    const spyWhaleFb = await startSpyRpcServer((rpcReq) => {
      const simReq = rpcReq.params[0] as { blockStateCalls: Array<{ calls: unknown[] }> };
      assert.equal(simReq.blockStateCalls[0]!.calls.length, 1);
      return makeCheckedSimBlock(rpcReq.params, [
        {
          status: "0x1",
          gasUsed: "0x100000",
          returnData: encodeMockParametricReturnData([
            {
              status: 1n,
              bestAmount: 64n * WETH_1,
              gasUsed: 190_000n,
              preBalance: 10n * WETH_1,
              postBalance: 13n * WETH_1,
              trialsRun: 3n,
              seedStatus: 1n,
            },
          ]),
        },
      ]);
    });
    try {
      const mockWhaleFb = createMockMdbxBridge({
        onExecuteR3a(input) {
          if (input.cycles[0]!.id === "r3a-2s-whale-c0") {
            return { kind: "fallback", reason: "concurrent_mdbx_commit" };
          }
          return {
            kind: "executed",
            l2MdbxReads: 10,
            execMs: 0.3,
            cycles: [
              // c0: rising whale curve -> triggers 2nd probe which fails closed
              {
                id: "r3a-2s-c0",
                ok: true,
                bestAmountHex: hex(64n * WETH_1),
                bestGrossProfit: hex(2n * WETH_1),
                bestGasUsed: 200_000,
                bestPreBalance: hex(10n * WETH_1),
                bestPostBalance: hex(12n * WETH_1),
                trialsRun: 3,
                trials: [
                  {
                    amountHex: hex(1n * WETH_1),
                    ok: true,
                    status: "0x1",
                    gasUsed: hex(180_000),
                    preBalance: hex(10n * WETH_1),
                    postBalance: hex(10n * WETH_1 + 10n ** 16n),
                    grossProfit: hex(10n ** 16n),
                    returnData: "0x",
                  },
                  {
                    amountHex: hex(64n * WETH_1),
                    ok: true,
                    status: "0x1",
                    gasUsed: hex(200_000),
                    preBalance: hex(10n * WETH_1),
                    postBalance: hex(12n * WETH_1),
                    grossProfit: hex(2n * WETH_1),
                    returnData: "0x",
                  },
                ],
              },
              // c1: non-whale sibling settles locally with 0 HTTP calls
              {
                id: "r3a-2s-c1",
                ok: true,
                bestAmountHex: hex(8n * WETH_1),
                bestGrossProfit: hex(5n * 10n ** 17n),
                bestGasUsed: 185_000,
                bestPreBalance: hex(10n * WETH_1),
                bestPostBalance: hex(10n * WETH_1 + 5n * 10n ** 17n),
                trialsRun: 3,
                trials: [
                  {
                    amountHex: hex(1n * WETH_1),
                    ok: true,
                    status: "0x1",
                    gasUsed: hex(175_000),
                    preBalance: hex(10n * WETH_1),
                    postBalance: hex(10n * WETH_1 + 10n ** 17n),
                    grossProfit: hex(10n ** 17n),
                    returnData: "0x",
                  },
                  {
                    amountHex: hex(8n * WETH_1),
                    ok: true,
                    status: "0x1",
                    gasUsed: hex(185_000),
                    preBalance: hex(10n * WETH_1),
                    postBalance: hex(10n * WETH_1 + 5n * 10n ** 17n),
                    grossProfit: hex(5n * 10n ** 17n),
                    returnData: "0x",
                  },
                ],
              },
            ],
          };
        },
      });
      const simWhaleFb = new EthSimulateV1Simulator(
        spyWhaleFb.url,
        EXECUTOR,
        OWNER,
        V4_CODE,
        true,
        undefined,
        { solverBatchProbe: true, v4DynamicOpcodes: true, mdbxBridge: mockWhaleFb.bridge },
      );
      const [wOut0, wOut1] = await simWhaleFb.simulateParametricCycles(
        [
          makeCycleReq(simWhaleFb, {
            label: "whale-fb",
            poolA: POOL_A,
            poolB: POOL_B,
            coarseAmounts: coarseGrid,
            maxAmountIn: maxCap,
          }),
          makeCycleReq(simWhaleFb, {
            label: "sibling-local",
            poolA: POOL_C,
            poolB: POOL_D,
            coarseAmounts: coarseGrid,
            maxAmountIn: 16n * WETH_1,
          }),
        ],
        makeCtx(),
      );
      assert.equal(mockWhaleFb.r3aCalls.length, 2);
      // HTTP fallback gets initial + whale? No, HTTP fallback returns bestAmount=64 WETH -> HTTP runs 1st + 2nd whale probe (2 HTTP calls for c0 only, 0 for c1)
      assert.ok(spyWhaleFb.calls.length >= 1, "failed whale cycle must fail closed to HTTP");
      assert.equal(wOut0!.bestResult.grossProfit, 3n * WETH_1);
      assert.equal(wOut1!.bestResult.grossProfit, 5n * 10n ** 17n);
    } finally {
      await spyWhaleFb.close();
    }
  } finally {
    if (prevFlag === undefined) delete process.env.SEARCHER_R3A_TWO_STAGE;
    else process.env.SEARCHER_R3A_TWO_STAGE = prevFlag;
    await spy.close();
  }
});

test("7. Standalone winner gas measurement runs ONCE on Top-1 winner with standaloneTxGasMeasured=true and reusable amountEvidence", async () => {
  const spy = await startSpyRpcServer(() => {
    throw new Error("HTTP RPC MUST NOT be called during MDBX two-stage + standalone gas measurement");
  });
  const prevFlag = process.env.SEARCHER_R3A_TWO_STAGE;
  delete process.env.SEARCHER_R3A_TWO_STAGE;

  try {
    const coarseGrid = [10n ** 16n, 5n * 10n ** 16n];
    const mock = createMockMdbxBridge({
      onExecuteR3a(input) {
        return {
          kind: "executed",
          l2MdbxReads: 14,
          execMs: 0.45,
          cycles: [
            // Cycle 0: runner-up (gross = 2e15)
            {
              id: input.cycles[0]!.id!,
              ok: true,
              bestAmountHex: hex(coarseGrid[1]!),
              bestGrossProfit: hex(2_000_000_000_000_000n),
              bestGasUsed: 185_000,
              bestPreBalance: hex(10_000n),
              bestPostBalance: hex(2_000_000_000_010_000n),
              trialsRun: 2,
              trials: [
                {
                  amountHex: hex(coarseGrid[0]!),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(170_000),
                  preRefundInnerGasUsed: hex(150_000),
                  preBalance: hex(10_000n),
                  postBalance: hex(1_000_000_000_010_000n),
                  grossProfit: hex(1_000_000_000_000_000n),
                  returnData: "0x",
                },
                {
                  amountHex: hex(coarseGrid[1]!),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(185_000),
                  preRefundInnerGasUsed: hex(162_000),
                  preBalance: hex(10_000n),
                  postBalance: hex(2_000_000_000_010_000n),
                  grossProfit: hex(2_000_000_000_000_000n),
                  returnData: "0x",
                },
              ],
            },
            // Cycle 1: Top-1 winner (gross = 9e15)
            {
              id: input.cycles[1]!.id!,
              ok: true,
              bestAmountHex: hex(coarseGrid[1]!),
              bestGrossProfit: hex(9_000_000_000_000_000n),
              bestGasUsed: 205_000,
              bestPreBalance: hex(10_000n),
              bestPostBalance: hex(9_000_000_000_010_000n),
              trialsRun: 2,
              trials: [
                {
                  amountHex: hex(coarseGrid[0]!),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(190_000),
                  preRefundInnerGasUsed: hex(170_000),
                  preBalance: hex(10_000n),
                  postBalance: hex(3_000_000_000_010_000n),
                  grossProfit: hex(3_000_000_000_000_000n),
                  returnData: "0x",
                },
                {
                  amountHex: hex(coarseGrid[1]!),
                  ok: true,
                  status: "0x1",
                  gasUsed: hex(205_000),
                  preRefundInnerGasUsed: hex(182_000),
                  preBalance: hex(10_000n),
                  postBalance: hex(9_000_000_000_010_000n),
                  grossProfit: hex(9_000_000_000_000_000n),
                  returnData: "0x",
                },
              ],
            },
          ],
        };
      },
      onExecuteR2(input) {
        assert.equal(input.envelopes.length, 1);
        assert.equal(input.envelopes[0]!.id, "r3a-standalone-gas-c1", "standalone gas must run ONLY on Top-1 winner c1");
        assert.equal(input.envelopes[0]!.calls.length, 1);
        assert.equal(input.envelopes[0]!.calls[0]!.from, OWNER);
        assert.equal(input.envelopes[0]!.calls[0]!.to, EXECUTOR);
        assert.equal(input.envelopes[0]!.calls[0]!.gasLimit, 0x1000000);
        // Standalone overrides MUST NOT carry HOP_DIAGNOSTIC_SLOT or owner code
        const ovMap = new Map(
          (input.sharedStateOverrides ?? []).map((o) => [o.address.toLowerCase(), o]),
        );
        assert.equal(ovMap.get(OWNER.toLowerCase())?.codeBundleId, undefined);
        assert.equal(ovMap.get(EXECUTOR.toLowerCase())?.stateDiff, undefined);
        assert.ok(ovMap.get(EXECUTOR.toLowerCase())?.codeBundleId);
        return {
          kind: "executed",
          l2MdbxReads: 2,
          execMs: 0.12,
          outcomes: [
            {
              id: input.envelopes[0]!.id,
              ok: true,
              calls: [
                {
                  status: "0x1",
                  gasUsed: hex(191_234),
                  preRefundInnerGasUsed: hex(179_500),
                  returnData: "0x",
                },
              ],
            },
          ],
        };
      },
    });

    const sim = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      V4_CODE,
      true,
      undefined,
      { solverBatchProbe: true, v4DynamicOpcodes: true, mdbxBridge: mock.bridge },
    );

    const req0 = makeCycleReq(sim, { label: "runner-up", poolA: POOL_A, poolB: POOL_B, coarseAmounts: coarseGrid });
    const req1 = makeCycleReq(sim, { label: "top-winner", poolA: POOL_C, poolB: POOL_D, coarseAmounts: coarseGrid });
    const ctx = makeCtx();
    const [out0, out1] = await sim.simulateParametricCycles([req0, req1], ctx);

    assert.equal(spy.calls.length, 0);
    assert.equal(mock.r3aCalls.length, 1);
    assert.equal(mock.r2Calls.length, 1, "standalone gas verification must execute ONCE for Top-1 winner only");

    // Runner-up c0: batch-only approx gas (inner 162_000 + 21_000), NOT standaloneTxGasMeasured
    assert.equal(out0!.bestResult.success, true);
    assert.equal(out0!.bestResult.grossProfit, 2_000_000_000_000_000n);
    assert.equal(out0!.bestResult.gasUsed, 162_000n + 21_000n);
    assert.equal(getPreRefundInnerGasUsed(out0!.bestResult), 162_000n);
    assert.equal(isStandaloneTxGasMeasured(out0!.bestResult), false);
    assert.equal(
      sim.reuseAmountSimulation({ ...out0!.bestPlan, netProfit: out0!.bestResult.netProfit }, ctx, out0!.bestResult),
      null,
      "non-Top-1 batchOnly result must not bypass standalone final verification",
    );

    // Top-1 winner c1: exact standalone tx gas measured, reusable without extra RPC!
    assert.equal(out1!.bestResult.success, true);
    assert.equal(out1!.bestResult.grossProfit, 9_000_000_000_000_000n);
    assert.equal(out1!.bestResult.gasUsed, 191_234n);
    assert.equal(getPreRefundInnerGasUsed(out1!.bestResult), 179_500n);
    assert.equal(isStandaloneTxGasMeasured(out1!.bestResult), true);
    assert.equal(
      sim.reuseAmountSimulation({ ...out1!.bestPlan, netProfit: out1!.bestResult.netProfit }, ctx, out1!.bestResult),
      out1!.bestResult,
      "Top-1 winner with standaloneTxGasMeasured=true must be reusable via reuseAmountSimulation",
    );
  } finally {
    if (prevFlag === undefined) delete process.env.SEARCHER_R3A_TWO_STAGE;
    else process.env.SEARCHER_R3A_TWO_STAGE = prevFlag;
    await spy.close();
  }
});
