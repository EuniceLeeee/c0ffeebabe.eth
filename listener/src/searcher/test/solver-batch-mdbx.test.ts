import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { keccak256, toUtf8Bytes } from "ethers";
import { erc20TransferAdapter } from "../../adapters/erc20.js";
import { register } from "../../adapters/registry.js";
import { RuntimeAmountProgram, runtimeAmountFlowAdapter } from "../../adapters/runtime-amount-program.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import { StateCallAbortedError } from "../../shared/state/state-backend.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import { nextBlockBaseFee } from "../ev-evaluator.js";
import type { ResolvedPlan } from "../solver/solver.js";
import { HOP_DIAGNOSTIC_SLOT } from "../simulator/direct-revert-hop.js";
import {
  ethSimulateV1AmountFeeBasis,
  EthSimulateV1Simulator,
  getPreRefundInnerGasUsed,
  isStandaloneTxGasMeasured,
  type EthSimulateV1Context,
  type EthSimulateV1PrefixCall,
} from "../simulator/eth-simulate-v1.js";
import {
  RustRevmStateBridge,
  type MdbxAccountOverride,
  type MdbxDirtyEdgeBatchResult,
  type MdbxDirtyEdgeProbeInput,
  type MdbxR2EnvelopeInput,
  type MdbxR2Result,
  type MdbxTargetBlockEnv,
} from "../simulator/rust-revm-state-bridge.js";
import type { SimulationPhaseTiming } from "../simulator/sim-amount-selector.js";
import { SOLVER_BATCH_ITEM_GAS_CAP } from "../simulator/solver-batch-probe.js";
import {
  compileStartupPrefix,
  STARTUP_RECEIPT_TOPIC,
  type StartupPrefixInput,
} from "../simulator/startup-prefix-program.js";
import { sanitizeExternalStateOverrides } from "../simulator/state-diff-override.js";

register(erc20TransferAdapter);
register(runtimeAmountFlowAdapter);

const OWNER = "0x1111111111111111111111111111111111111111";
const EXECUTOR = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const OTHER_TOKEN = "0x4444444444444444444444444444444444444444";
const POOL = "0x5555555555555555555555555555555555555555";
const FEE_RECIPIENT = "0x6666666666666666666666666666666666666666";
const VICTIM_FROM = "0x7777777777777777777777777777777777777777";
const VICTIM_TO = "0x8888888888888888888888888888888888888888";

const BALANCE_TAG = keccak256(toUtf8Bytes("mev.static-balance-observer.result.v3"));
const SOLVER_BATCH_MAGIC = 0xba7c1001n;
const STARTUP_BATCH_MAGIC = 0xba7c0001n;

const word = (n: bigint): string => `0x${n.toString(16).padStart(64, "0")}`;
const wordRaw = (n: bigint): string => n.toString(16).padStart(64, "0");
const hex = (n: bigint | number): string => `0x${n.toString(16)}`;

const HEADER: BlockScanObservedHeader = {
  number: 22_000_000,
  hash: "0x" + "aa".repeat(32),
  parentHash: "0x" + "bb".repeat(32),
  timestamp: 1_798_000_000,
  baseFeePerGas: 1_000_000_000n,
  gasUsed: 15_000_000n,
  gasLimit: 60_000_000n,
  transactionHashes: [],
};
const SOURCE = { number: HEADER.number, hash: HEADER.hash, generation: 7 };
const TARGET_BASE_FEE = nextBlockBaseFee(HEADER)!;

const RUNTIME_CODE = loadBotVmRuntimeCode(OWNER);

function makePlan(amount: bigint, flashAmount = amount * 10n, profitToken = TOKEN): ResolvedPlan {
  return {
    root: {
      adapterId: "erc20-transfer",
      target: profitToken,
      tokenIn: profitToken,
      tokenOut: profitToken,
      amount,
      params: { to: OWNER },
      children: [],
    },
    flashAmount,
    profitToken,
    templateName: `plan-${amount.toString()}`,
    netProfit: 0n,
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

function encodeMockSolverBatchReturnData(
  items: ReadonlyArray<
    | {
        readonly status: "success";
        readonly gasUsed: bigint;
        readonly preBalance: bigint;
        readonly postBalance: bigint;
      }
    | {
        readonly status: "revert";
        readonly gasUsed: bigint;
        readonly preBalance: bigint;
        readonly returnData: string;
      }
    | { readonly status: "observer-failed" }
  >,
): string {
  let out = wordRaw(BigInt(items.length));
  for (const item of items) {
    if (item.status === "success") {
      out += wordRaw(192n);
      out +=
        wordRaw(SOLVER_BATCH_MAGIC) +
        wordRaw(1n) +
        wordRaw(item.gasUsed) +
        wordRaw(item.preBalance) +
        wordRaw(item.postBalance) +
        wordRaw(0n);
    } else if (item.status === "revert") {
      const errHex = item.returnData.startsWith("0x") ? item.returnData.slice(2) : item.returnData;
      const errBytes = errHex.length / 2;
      out += wordRaw(BigInt(192 + errBytes));
      out +=
        wordRaw(SOLVER_BATCH_MAGIC) +
        wordRaw(0n) +
        wordRaw(item.gasUsed) +
        wordRaw(item.preBalance) +
        wordRaw(0n) +
        wordRaw(BigInt(errBytes)) +
        errHex;
    } else {
      out += wordRaw(192n);
      out +=
        wordRaw(SOLVER_BATCH_MAGIC) +
        wordRaw(2n) +
        wordRaw(0n) +
        wordRaw(0n) +
        wordRaw(0n) +
        wordRaw(0n);
    }
  }
  return `0x${out}`;
}

function encodeMockStartupBatchReturnData(
  compiled: ReturnType<typeof compileStartupPrefix>,
  amountOutHop0: bigint,
  gasUsed = 140_000n,
): string {
  const receiptWords =
    wordRaw(BigInt(compiled.fundingContext)) +
    wordRaw(compiled.amount) +
    wordRaw(compiled.amount) +
    wordRaw(compiled.amount) +
    wordRaw(0n) +
    wordRaw(compiled.amount) +
    wordRaw(amountOutHop0) +
    wordRaw(compiled.amount);
  const bodySize = BigInt(128 + 2 * 128);
  return (
    "0x" +
    wordRaw(1n) +
    wordRaw(bodySize) +
    wordRaw(STARTUP_BATCH_MAGIC) +
    wordRaw(1n) +
    wordRaw(gasUsed) +
    wordRaw(2n) +
    receiptWords
  );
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

interface DirtyEdgeCapturedCall {
  readonly chainId?: number;
  readonly parentNumber?: number;
  readonly parentHash: string;
  readonly targetEnv: MdbxTargetBlockEnv;
  readonly requiredCodeBundleIds?: readonly string[];
  readonly sharedStateOverrides?: readonly MdbxAccountOverride[];
  readonly defaultRecorderCodeBundleId?: string;
  readonly harnessAddresses?: readonly string[];
  readonly edges: readonly MdbxDirtyEdgeProbeInput[];
  readonly maxThreads?: number;
  readonly deadlineMsFromNow?: number;
}

function createMockMdbxBridge(handlers: {
  readonly available?: boolean;
  readonly onRegisterCodeBundle?: (codeHex: string) => string | null;
  readonly onExecuteR2?: (input: R2CapturedCall) => Promise<MdbxR2Result> | MdbxR2Result;
  readonly onPriceDirtyEdges?: (
    input: DirtyEdgeCapturedCall,
  ) => Promise<MdbxDirtyEdgeBatchResult> | MdbxDirtyEdgeBatchResult;
}) {
  const r2Calls: R2CapturedCall[] = [];
  const dirtyEdgeCalls: DirtyEdgeCapturedCall[] = [];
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
    async tryExecuteR2Envelopes(input: R2CapturedCall): Promise<MdbxR2Result> {
      r2Calls.push(input);
      if (!handlers.onExecuteR2) {
        return { kind: "fallback", reason: "unconfigured-mock" };
      }
      return await handlers.onExecuteR2(input);
    },
    async tryPriceDirtyEdgesParallel(
      input: DirtyEdgeCapturedCall,
    ): Promise<MdbxDirtyEdgeBatchResult> {
      dirtyEdgeCalls.push(input);
      if (!handlers.onPriceDirtyEdges) {
        return { kind: "fallback", reason: "unconfigured-mock" };
      }
      return await handlers.onPriceDirtyEdges(input);
    },
  };
  return {
    bridge: mock as unknown as RustRevmStateBridge,
    r2Calls,
    dirtyEdgeCalls,
    registeredBundles,
  };
}

test("1. #runSolverBatchEnvelope (prefixLen === 0) executes via mdbxBridge with 0 HTTP RPCs, exact decode, amountEvidence, dedup followers, and 0 rpc phase telemetry", async () => {
  const spy = await startSpyRpcServer(() => {
    throw new Error("HTTP RPC MUST NOT be called when MDBX handles all envelopes");
  });
  try {
    const revertBytes = "0xdeadbeef";
    const mock = createMockMdbxBridge({
      onExecuteR2(input) {
        return {
          kind: "executed",
          l2MdbxReads: 12,
          execMs: 0.4,
          outcomes: input.envelopes.map((env) => {
            if (env.id === "sb-0") {
              return {
                id: env.id,
                ok: true,
                calls: [
                  {
                    status: "0x1",
                    gasUsed: "0x40000",
                    returnData: encodeMockSolverBatchReturnData([
                      { status: "success", gasUsed: 180_000n, preBalance: 1000n, postBalance: 1075n },
                    ]),
                  },
                ],
              };
            }
            if (env.id === "sb-2") {
              return {
                id: env.id,
                ok: true,
                calls: [
                  {
                    status: "0x1",
                    gasUsed: "0x25000",
                    returnData: encodeMockSolverBatchReturnData([
                      {
                        status: "revert",
                        gasUsed: 95_000n,
                        preBalance: 1000n,
                        returnData: revertBytes,
                      },
                    ]),
                  },
                ],
              };
            }
            return {
              id: env.id,
              ok: true,
              calls: [
                {
                  status: "0x1",
                  gasUsed: "0x30000",
                  returnData: encodeMockSolverBatchReturnData([
                    { status: "success", gasUsed: 150_000n, preBalance: 1000n, postBalance: 1000n },
                  ]),
                },
              ],
            };
          }),
        };
      },
    });

    const sim = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      RUNTIME_CODE,
      false,
      undefined,
      { solverBatchProbe: true, mdbxBridge: mock.bridge },
    );

    const extraStateDiffOverrides = sanitizeExternalStateOverrides(
      { [POOL]: { stateDiff: { [word(1n)]: word(42n) } } },
      [OWNER, EXECUTOR],
    ).stateDiff;
    const timings: SimulationPhaseTiming[] = [];
    const ctx = makeCtx({
      extraStateDiffOverrides,
      blockFeeRecipient: FEE_RECIPIENT,
      onSimulationTiming: (t) => timings.push(t),
    });

    // Coalesce 4 items through sim.simulate() -> hits #runSolverBatchEnvelope directly
    // Item 0 and Item 1 are identical duplicates (dedup leader = 0, follower = 1)
    const planA = makePlan(25n, 250n);
    const planADup = makePlan(25n, 250n);
    const planRevert = makePlan(50n, 500n);
    const planZeroProfit = makePlan(75n, 750n);

    const [r0, r1, r2, r3] = await Promise.all([
      sim.simulate(planA, ctx),
      sim.simulate(planADup, ctx),
      sim.simulate(planRevert, ctx),
      sim.simulate(planZeroProfit, ctx),
    ]);

    assert.equal(spy.calls.length, 0, "expected 0 HTTP RPC calls");
    assert.equal(
      timings.filter((t) => t.phase === "rpc").length,
      0,
      "MDBX envelopes must NOT emit rpc phase telemetry",
    );
    assert.equal(mock.r2Calls.length, 1);

    const call = mock.r2Calls[0]!;
    assert.equal(call.chainId, 1);
    assert.equal(call.parentNumber, HEADER.number);
    assert.equal(call.parentHash, HEADER.hash);
    assert.equal(call.targetEnv.number, HEADER.number + 1);
    assert.equal(call.targetEnv.timestamp, HEADER.timestamp + 12);
    assert.equal(call.targetEnv.gasLimit, Number(HEADER.gasLimit));
    assert.equal(call.targetEnv.baseFeePerGas, Number(TARGET_BASE_FEE));
    assert.equal(call.targetEnv.feeRecipient, FEE_RECIPIENT.toLowerCase());
    assert.equal(call.targetEnv.excessBlobGas, 0);
    assert.equal(call.maxThreads, 6);
    assert.ok((call.deadlineMsFromNow ?? 0) >= 1);

    // 4 items deduped to 3 unique leaders (0, 2, 3) -> 3 isolated 1-item envelopes!
    assert.deepEqual(
      call.envelopes.map((e) => e.id),
      ["sb-0", "sb-2", "sb-3"],
    );
    for (const env of call.envelopes) {
      assert.deepEqual(env.stateOverrides, []);
      assert.equal(env.calls.length, 1);
      assert.equal(env.calls[0]!.from, OWNER);
      assert.equal(env.calls[0]!.to, OWNER);
      assert.equal(env.calls[0]!.value, "0x0");
      assert.equal(env.calls[0]!.gasPrice, Number(TARGET_BASE_FEE));
    }

    // Verify sharedStateOverrides contains owner, executor (code + diag slot), and extraStateDiffOverrides
    const ovByAddr = new Map(
      (call.sharedStateOverrides ?? []).map((o) => [o.address.toLowerCase(), o]),
    );
    assert.ok(ovByAddr.get(OWNER.toLowerCase())?.codeBundleId);
    assert.ok(ovByAddr.get(OWNER.toLowerCase())?.balance);
    assert.ok(ovByAddr.get(EXECUTOR.toLowerCase())?.codeBundleId);
    assert.equal(ovByAddr.get(EXECUTOR.toLowerCase())?.stateDiff?.[0]?.[0], HOP_DIAGNOSTIC_SLOT);
    assert.deepEqual(ovByAddr.get(POOL.toLowerCase())?.stateDiff, [[word(1n), word(42n)]]);

    // Leader & deduped follower BOTH settled with exact profit, gas, codeEvidence & batchOnly amountEvidence
    for (const r of [r0, r1]) {
      assert.equal(r.success, true);
      assert.equal(r.grossProfit, 75n);
      assert.equal(r.netProfit, 75n);
      assert.equal(r.gasUsed, 180_000n + 21_000n);
      assert.equal(r.preProfitTokenBalance, 1000n);
      assert.equal(getPreRefundInnerGasUsed(r), 180_000n);
      assert.equal(r.counterfactualExecutorCode?.keccak256, RUNTIME_CODE.keccak256);
      assert.ok(ethSimulateV1AmountFeeBasis(r, SOURCE) !== null);
      // batchOnly: true => reuseAmountSimulation returns null
      assert.equal(sim.reuseAmountSimulation({ ...planA, netProfit: 75n }, ctx, r), null);
    }

    // Revert outcome preserves TRANSACTION_REVERTED + lazy revertEvidence + traceRevert
    assert.equal(r2.success, false);
    assert.equal(r2.failure?.code, "TRANSACTION_REVERTED");
    assert.equal(r2.revertEvidence?.returnData, revertBytes);
    assert.equal(r2.revertEvidence?.errorData, revertBytes);
    assert.equal(r2.revertEvidence?.gasUsed, "95000");
    assert.equal(typeof r2.traceRevert, "function");

    // Zero profit outcome
    assert.equal(r3.success, false);
    assert.equal(r3.grossProfit, 0n);
    assert.equal(r3.gasUsed, 0n);
  } finally {
    await spy.close();
  }
});

test("2. Partial MDBX failure fails closed ONLY for failed items to HTTP eth_simulateV1 while settling succeeded items locally", async () => {
  // Case 2a: 4 items -> 2 succeed locally via MDBX, 2 fail -> ONLY the 2 failed items hit HTTP batch RPC
  const spy = await startSpyRpcServer((req) => {
    assert.equal(req.method, "eth_simulateV1");
    const simReq = req.params[0] as {
      blockStateCalls: Array<{ calls: Array<{ data: string }> }>;
    };
    const calls = simReq.blockStateCalls[0]!.calls;
    if (calls.length === 1) {
      // HTTP batch SolverBatchProbe fallback for the 2 failed leaders
      return makeCheckedSimBlock(req.params, [
        {
          status: "0x1",
          gasUsed: "0x60000",
          returnData: encodeMockSolverBatchReturnData([
            { status: "success", gasUsed: 160_000n, preBalance: 500n, postBalance: 540n },
            { status: "success", gasUsed: 170_000n, preBalance: 500n, postBalance: 590n },
          ]),
        },
      ]);
    }
    // 3-call standalone #executeInput HTTP fallback (Case 2b: single failed leader)
    assert.equal(calls.length, 3);
    return makeCheckedSimBlock(req.params, [
      { status: "0x1", gasUsed: "0x10000", returnData: BALANCE_TAG + wordRaw(2000n) },
      { status: "0x1", gasUsed: "0x35000", returnData: "0x", logs: [] },
      { status: "0x1", gasUsed: "0x10000", returnData: BALANCE_TAG + wordRaw(2123n) },
    ]);
  });

  try {
    // 2a: 2 succeed, 2 fail (evmError + malformed returnData)
    const mock2a = createMockMdbxBridge({
      onExecuteR2(input) {
        return {
          kind: "executed",
          l2MdbxReads: 5,
          execMs: 0.3,
          outcomes: input.envelopes.map((env) => {
            if (env.id === "sb-0") {
              return {
                id: env.id,
                ok: true,
                calls: [
                  {
                    status: "0x1",
                    gasUsed: "0x30000",
                    returnData: encodeMockSolverBatchReturnData([
                      { status: "success", gasUsed: 120_000n, preBalance: 100n, postBalance: 111n },
                    ]),
                  },
                ],
              };
            }
            if (env.id === "sb-1") {
              return {
                id: env.id,
                ok: true,
                calls: [
                  {
                    status: "0x1",
                    gasUsed: "0x30000",
                    returnData: encodeMockSolverBatchReturnData([
                      { status: "success", gasUsed: 130_000n, preBalance: 100n, postBalance: 122n },
                    ]),
                  },
                ],
              };
            }
            if (env.id === "sb-2") {
              return {
                id: env.id,
                ok: false,
                evmError: "concurrent_mdbx_commit",
                calls: [],
              };
            }
            // sb-3: malformed/corrupted returnData -> decode throws -> fail closed to HTTP
            return {
              id: env.id,
              ok: true,
              calls: [{ status: "0x1", gasUsed: "0x30000", returnData: "0x1234" }],
            };
          }),
        };
      },
    });

    const sim2a = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      RUNTIME_CODE,
      false,
      undefined,
      { solverBatchProbe: true, mdbxBridge: mock2a.bridge },
    );

    const results2a = await sim2a.simulateBatch(
      [makePlan(10n), makePlan(20n), makePlan(30n), makePlan(40n)],
      makeCtx(),
    );
    assert.equal(mock2a.r2Calls.length, 1);
    assert.equal(spy.calls.length, 1, "only the 2 failed items should fall back to 1 HTTP eth_simulateV1");
    assert.deepEqual(
      results2a.map((r) => r.netProfit),
      [11n, 22n, 40n, 90n],
    );

    // 2b: 3 items -> 2 succeed locally, 1 fails (timedOut) -> 1 HTTP standalone fallback, NO redundant MDBX retry!
    spy.calls.length = 0;
    const mock2b = createMockMdbxBridge({
      onExecuteR2(input) {
        return {
          kind: "executed",
          l2MdbxReads: 4,
          execMs: 0.2,
          outcomes: input.envelopes.map((env) => {
            if (env.id === "sb-2") {
              return { id: env.id, ok: false, timedOut: true, calls: [] };
            }
            return {
              id: env.id,
              ok: true,
              calls: [
                {
                  status: "0x1",
                  gasUsed: "0x30000",
                  returnData: encodeMockSolverBatchReturnData([
                    {
                      status: "success",
                      gasUsed: 110_000n,
                      preBalance: 100n,
                      postBalance: env.id === "sb-0" ? 133n : 144n,
                    },
                  ]),
                },
              ],
            };
          }),
        };
      },
    });
    const sim2b = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      RUNTIME_CODE,
      false,
      undefined,
      { solverBatchProbe: true, mdbxBridge: mock2b.bridge },
    );
    const results2b = await sim2b.simulateBatch(
      [makePlan(11n), makePlan(22n), makePlan(33n)],
      makeCtx(),
    );
    assert.equal(mock2b.r2Calls.length, 1, "failed MDBX leader must not be double-retried via MDBX");
    assert.equal(spy.calls.length, 1, "single failed leader must fall back directly to HTTP");
    assert.deepEqual(
      results2b.map((r) => r.netProfit),
      [33n, 44n, 123n],
    );

    // 2c: observer-failed / nearGasCap in batch MDBX -> standaloneIndices -> #simulateSinglePlan runs 3-call MDBX (0 HTTP!)
    spy.calls.length = 0;
    const mock2c = createMockMdbxBridge({
      onExecuteR2(input) {
        if (input.envelopes.length === 2) {
          return {
            kind: "executed",
            l2MdbxReads: 2,
            execMs: 0.2,
            outcomes: [
              {
                id: input.envelopes[0]!.id,
                ok: true,
                calls: [
                  {
                    status: "0x1",
                    gasUsed: "0x30000",
                    returnData: encodeMockSolverBatchReturnData([
                      { status: "success", gasUsed: 110_000n, preBalance: 100n, postBalance: 155n },
                    ]),
                  },
                ],
              },
              {
                id: input.envelopes[1]!.id,
                ok: true,
                calls: [
                  {
                    status: "0x1",
                    gasUsed: "0x30000",
                    returnData: encodeMockSolverBatchReturnData([
                      {
                        status: "revert",
                        gasUsed: SOLVER_BATCH_ITEM_GAS_CAP, // triggers nearGasCap -> standaloneIndices
                        preBalance: 100n,
                        returnData: "0x",
                      },
                    ]),
                  },
                ],
              },
            ],
          };
        }
        // Standalone 3-call MDBX execution for nearGasCap item
        assert.equal(input.envelopes.length, 1);
        assert.equal(input.envelopes[0]!.calls.length, 3);
        return {
          kind: "executed",
          l2MdbxReads: 1,
          execMs: 0.1,
          outcomes: [
            {
              id: input.envelopes[0]!.id,
              ok: true,
              calls: [
                { status: "0x1", gasUsed: "0x8000", returnData: word(100n) },
                {
                  status: "0x1",
                  gasUsed: "0x400000",
                  preRefundInnerGasUsed: "0x3f0000",
                  returnData: "0x",
                },
                { status: "0x1", gasUsed: "0x8000", returnData: word(188n) },
              ],
            },
          ],
        };
      },
    });
    const sim2c = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      RUNTIME_CODE,
      false,
      undefined,
      { solverBatchProbe: true, mdbxBridge: mock2c.bridge },
    );
    const results2c = await sim2c.simulateBatch([makePlan(15n), makePlan(25n)], makeCtx());
    assert.equal(spy.calls.length, 0, "nearGasCap standalone fallback should execute via 3-call MDBX with 0 HTTP calls");
    assert.equal(mock2c.r2Calls.length, 2);
    assert.deepEqual(
      results2c.map((r) => r.netProfit),
      [55n, 88n],
    );
    assert.equal(isStandaloneTxGasMeasured(results2c[1]), true);

    // 2d: Full MDBX fallback (kind: "fallback") -> fails closed seamlessly to HTTP eth_simulateV1
    spy.calls.length = 0;
    const mock2d = createMockMdbxBridge({
      onExecuteR2() {
        return { kind: "fallback", reason: "state_masking_active", stateMaskingActive: true };
      },
    });
    const sim2d = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      RUNTIME_CODE,
      false,
      undefined,
      { solverBatchProbe: true, mdbxBridge: mock2d.bridge },
    );
    const results2d = await sim2d.simulateBatch([makePlan(16n), makePlan(26n)], makeCtx());
    assert.equal(mock2d.r2Calls.length, 1);
    assert.equal(spy.calls.length, 1);
    assert.deepEqual(
      results2d.map((r) => r.netProfit),
      [40n, 90n],
    );
  } finally {
    await spy.close();
  }
});

test("3. prefixLen > 0 bypasses MDBX and routes cleanly to HTTP eth_simulateV1 in both batch and single-plan paths", async () => {
  const spy = await startSpyRpcServer((req) => {
    assert.equal(req.method, "eth_simulateV1");
    const simReq = req.params[0] as {
      blockStateCalls: Array<{ calls: unknown[] }>;
    };
    const nCalls = simReq.blockStateCalls[0]!.calls.length;
    if (nCalls === 2) {
      // 1 prefix call + 1 batch SolverBatchProbe call
      return makeCheckedSimBlock(req.params, [
        { status: "0x1", gasUsed: "0x10000", returnData: "0x" },
        {
          status: "0x1",
          gasUsed: "0x50000",
          returnData: encodeMockSolverBatchReturnData([
            { status: "success", gasUsed: 110_000n, preBalance: 100n, postBalance: 170n },
            { status: "success", gasUsed: 120_000n, preBalance: 100n, postBalance: 180n },
          ]),
        },
      ]);
    }
    // 1 prefix call + 3 single-plan calls
    assert.equal(nCalls, 4);
    return makeCheckedSimBlock(req.params, [
      { status: "0x1", gasUsed: "0x10000", returnData: "0x" },
      { status: "0x1", gasUsed: "0x10000", returnData: BALANCE_TAG + wordRaw(100n) },
      { status: "0x1", gasUsed: "0x30000", returnData: "0x", logs: [] },
      { status: "0x1", gasUsed: "0x10000", returnData: BALANCE_TAG + wordRaw(165n) },
    ]);
  });

  try {
    const mock = createMockMdbxBridge({
      onExecuteR2() {
        throw new Error("MDBX MUST NOT be called when prefixCalls is non-empty");
      },
    });
    const sim = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      RUNTIME_CODE,
      false,
      undefined,
      { solverBatchProbe: true, mdbxBridge: mock.bridge },
    );
    const prefixCalls: readonly EthSimulateV1PrefixCall[] = [
      { from: VICTIM_FROM, to: VICTIM_TO, data: "0x12345678", gas: "0x100000" },
    ];

    const batchRes = await sim.simulateBatch(
      [makePlan(10n), makePlan(20n)],
      makeCtx({ prefixCalls }),
    );
    assert.equal(mock.r2Calls.length, 0);
    assert.equal(spy.calls.length, 1);
    assert.deepEqual(
      batchRes.map((r) => r.netProfit),
      [70n, 80n],
    );

    const singleRes = await sim.simulateBatch([makePlan(30n)], makeCtx({ prefixCalls }));
    assert.equal(mock.r2Calls.length, 0);
    assert.equal(spy.calls.length, 2);
    assert.equal(singleRes[0]!.netProfit, 65n);
  } finally {
    await spy.close();
  }
});

test("4. #simulateSinglePlan executes 3-call envelope via MDBX (direct & live.length === 1), preserves standaloneTxGasMeasured/preRefundInnerGasUsed/amountEvidence/revertEvidence, and fails closed to HTTP", async () => {
  const spy = await startSpyRpcServer((req) => {
    assert.equal(req.method, "eth_simulateV1");
    return makeCheckedSimBlock(req.params, [
      { status: "0x1", gasUsed: "0x10000", returnData: BALANCE_TAG + wordRaw(500n) },
      { status: "0x1", gasUsed: "0x32000", returnData: "0x", logs: [] },
      { status: "0x1", gasUsed: "0x10000", returnData: BALANCE_TAG + wordRaw(555n) },
    ]);
  });

  try {
    let mode:
      | "success"
      | "revert"
      | "empty-revert"
      | "halt-oog"
      | "missing-error"
      | "fallback"
      | "malformed" = "success";
    const mock = createMockMdbxBridge({
      onExecuteR2(input) {
        if (mode === "fallback") {
          return { kind: "fallback", reason: "stale_tip", staleTip: true };
        }
        if (mode === "malformed") {
          return {
            kind: "executed",
            l2MdbxReads: 1,
            execMs: 0.1,
            outcomes: [
              {
                id: input.envelopes[0]!.id,
                ok: true,
                calls: [
                  { status: "0x1", gasUsed: "0x8000", returnData: "0x" }, // not 64-hex!
                  { status: "0x1", gasUsed: "0x30000", returnData: "0x" },
                  { status: "0x1", gasUsed: "0x8000", returnData: word(100n) },
                ],
              },
            ],
          };
        }
        if (mode === "revert" || mode === "empty-revert") {
          return {
            kind: "executed",
            l2MdbxReads: 2,
            execMs: 0.1,
            outcomes: [
              {
                id: input.envelopes[0]!.id,
                ok: true,
                calls: [
                  { status: "0x1", gasUsed: "0x8000", returnData: word(1000n) },
                  {
                    status: "0x0",
                    gasUsed: "0x20000",
                    returnData: mode === "revert" ? "0x08c379a0" : "0x",
                    error: "revert",
                  },
                  { status: "0x1", gasUsed: "0x8000", returnData: word(1000n) },
                ],
              },
            ],
          };
        }
        if (mode === "halt-oog" || mode === "missing-error") {
          return {
            kind: "executed",
            l2MdbxReads: 2,
            execMs: 0.1,
            outcomes: [
              {
                id: input.envelopes[0]!.id,
                ok: true,
                calls: [
                  { status: "0x1", gasUsed: "0x8000", returnData: word(1000n) },
                  {
                    status: "0x0",
                    gasUsed: "0x1000000",
                    returnData: "0x",
                    ...(mode === "halt-oog" ? { error: "halt: OutOfGas" } : {}),
                  },
                  { status: "0x1", gasUsed: "0x8000", returnData: word(1000n) },
                ],
              },
            ],
          };
        }
        return {
          kind: "executed",
          l2MdbxReads: 3,
          execMs: 0.15,
          outcomes: [
            {
              id: input.envelopes[0]!.id,
              ok: true,
              calls: [
                { status: "0x1", gasUsed: "0x8000", returnData: word(1000n) },
                {
                  status: "0x1",
                  gasUsed: "0x30d40",
                  preRefundInnerGasUsed: "0x2bf20",
                  returnData: "0x",
                },
                { status: "0x1", gasUsed: "0x8000", returnData: word(1250n) },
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
      RUNTIME_CODE,
      false,
      undefined,
      { solverBatchProbe: true, mdbxBridge: mock.bridge },
    );

    const extraStateDiffOverrides = sanitizeExternalStateOverrides(
      { [POOL]: { stateDiff: { [word(2n)]: word(99n) } } },
      [OWNER, EXECUTOR],
    ).stateDiff;
    const plan = makePlan(25n, 250n);
    const timings: SimulationPhaseTiming[] = [];
    const ctx = makeCtx({
      extraStateDiffOverrides,
      blockFeeRecipient: FEE_RECIPIENT,
      onSimulationTiming: (t) => timings.push(t),
    });

    // 4a. Direct via simulateBatch([plan]) -> #simulateSinglePlan
    const [directRes] = await sim.simulateBatch([plan], ctx);
    assert.equal(spy.calls.length, 0);
    assert.equal(timings.filter((t) => t.phase === "rpc").length, 0);
    assert.equal(mock.r2Calls.length, 1);

    const singleCall = mock.r2Calls[0]!;
    assert.equal(singleCall.envelopes.length, 1);
    assert.equal(singleCall.envelopes[0]!.calls.length, 3);
    assert.equal(singleCall.envelopes[0]!.calls[0]!.to, TOKEN);
    assert.equal(singleCall.envelopes[0]!.calls[1]!.to, EXECUTOR);
    assert.equal(singleCall.envelopes[0]!.calls[2]!.to, TOKEN);
    assert.equal(singleCall.targetEnv.feeRecipient, FEE_RECIPIENT.toLowerCase());
    const ovMap = new Map(
      (singleCall.sharedStateOverrides ?? []).map((o) => [o.address.toLowerCase(), o]),
    );
    assert.ok(ovMap.get(EXECUTOR.toLowerCase())?.codeBundleId);
    assert.equal(ovMap.get(EXECUTOR.toLowerCase())?.stateDiff?.[0]?.[0], HOP_DIAGNOSTIC_SLOT);
    assert.deepEqual(ovMap.get(POOL.toLowerCase())?.stateDiff, [[word(2n), word(99n)]]);

    assert.equal(directRes!.success, true);
    assert.equal(directRes!.grossProfit, 250n);
    assert.equal(directRes!.netProfit, 250n);
    assert.equal(directRes!.gasUsed, 0x30d40n);
    assert.equal(directRes!.preProfitTokenBalance, 1000n);
    assert.equal(isStandaloneTxGasMeasured(directRes), true);
    assert.equal(getPreRefundInnerGasUsed(directRes), 0x2bf20n);
    assert.equal(directRes!.counterfactualExecutorCode?.keccak256, RUNTIME_CODE.keccak256);
    assert.ok(Object.isFrozen(directRes));
    assert.ok(ethSimulateV1AmountFeeBasis(directRes, SOURCE) !== null);
    // Standalone (NOT batchOnly!) -> reuseAmountSimulation MUST succeed!
    const reused = sim.reuseAmountSimulation({ ...plan, netProfit: 250n }, ctx, directRes!);
    assert.equal(reused, directRes);

    // 4b. Via coalesced sim.simulate(plan, ctx) with live.length === 1 -> #simulateSinglePlan
    const coalescedSingleRes = await sim.simulate(plan, ctx);
    assert.equal(spy.calls.length, 0);
    assert.equal(coalescedSingleRes.netProfit, 250n);
    assert.equal(isStandaloneTxGasMeasured(coalescedSingleRes), true);
    assert.equal(
      sim.reuseAmountSimulation({ ...plan, netProfit: 250n }, ctx, coalescedSingleRes),
      coalescedSingleRes,
    );

    // 4c. Revert via MDBX 3-call envelope (with & without returnData)
    mode = "revert";
    const [revRes] = await sim.simulateBatch([plan], ctx);
    assert.equal(spy.calls.length, 0);
    assert.equal(revRes!.success, false);
    assert.equal(revRes!.failure?.code, "TRANSACTION_REVERTED");
    assert.equal(revRes!.revertEvidence?.returnData, "0x08c379a0");
    assert.equal(revRes!.revertEvidence?.errorData, "0x08c379a0");
    assert.equal(revRes!.revertEvidence?.gasUsed, String(0x20000));
    assert.equal(typeof revRes!.traceRevert, "function");

    mode = "empty-revert";
    const [emptyRevRes] = await sim.simulateBatch([plan], ctx);
    assert.equal(spy.calls.length, 0);
    assert.equal(emptyRevRes!.success, false);
    assert.equal(emptyRevRes!.failure?.code, "TRANSACTION_REVERTED");
    assert.equal(emptyRevRes!.revertEvidence?.returnData, "0x");
    assert.equal(emptyRevRes!.revertEvidence?.errorData, undefined);

    // 4c-2. EVM Halt (e.g. halt: OutOfGas) or missing error MUST NOT be misclassified as revert -> fails closed to HTTP!
    mode = "halt-oog";
    const [haltFbRes] = await sim.simulateBatch([plan], ctx);
    assert.equal(spy.calls.length, 1, "halt: OutOfGas must fail closed to HTTP #executeInput");
    assert.equal(haltFbRes!.success, true);
    assert.equal(haltFbRes!.netProfit, 55n);

    mode = "missing-error";
    const [missingErrFbRes] = await sim.simulateBatch([plan], ctx);
    assert.equal(spy.calls.length, 2, "status 0x0 without error === 'revert' must fail closed to HTTP");
    assert.equal(missingErrFbRes!.success, true);
    assert.equal(missingErrFbRes!.netProfit, 55n);

    // 4d. MDBX fallback -> fails closed to HTTP #executeInput
    mode = "fallback";
    const [fbRes] = await sim.simulateBatch([plan], ctx);
    assert.equal(spy.calls.length, 3);
    assert.equal(fbRes!.success, true);
    assert.equal(fbRes!.netProfit, 55n);

    // 4e. MDBX malformed preCall returnData -> fails closed to HTTP #executeInput
    mode = "malformed";
    const [malRes] = await sim.simulateBatch([plan], ctx);
    assert.equal(spy.calls.length, 4);
    assert.equal(malRes!.success, true);
    assert.equal(malRes!.netProfit, 55n);
  } finally {
    await spy.close();
  }
});

test("5. simulateStartupPrefixBatch with inputs.length === 1 uses MDBX tryPriceDirtyEdgesParallel (0 HTTP RPCs) and forwards witnessedSlots & unwitnessedAccountRead", async () => {
  const startupInput: StartupPrefixInput = {
    amount: 10n ** 18n,
    legs: [
      {
        tokenIn: ADDR.WETH,
        tokenOut: OTHER_TOKEN,
        program: bytesToHex(new RuntimeAmountProgram().call(POOL, "0x12345678").bytes()),
      },
    ],
  };
  const compiled = compileStartupPrefix(startupInput, EXECUTOR);

  const spy = await startSpyRpcServer((req) => {
    assert.equal(req.method, "eth_simulateV1");
    const simReq = req.params[0] as { blockStateCalls: Array<{ calls: unknown[] }> };
    const nCalls = simReq.blockStateCalls[0]!.calls.length;
    const receiptLogs = [
      {
        address: compiled.recorder,
        topics: [STARTUP_RECEIPT_TOPIC],
        data:
          "0x" +
          wordRaw(BigInt(compiled.fundingContext)) +
          wordRaw(compiled.amount) +
          wordRaw(compiled.amount) +
          wordRaw(compiled.amount),
      },
      {
        address: compiled.recorder,
        topics: [STARTUP_RECEIPT_TOPIC],
        data:
          "0x" +
          wordRaw(0n) +
          wordRaw(compiled.amount) +
          wordRaw(2n * 10n ** 18n) +
          wordRaw(compiled.amount),
      },
    ];
    const mainCall = { status: "0x1", gasUsed: "0x30000", returnData: "0x", logs: receiptLogs };
    if (nCalls === 2) {
      return makeCheckedSimBlock(req.params, [
        { status: "0x1", gasUsed: "0x10000", returnData: "0x" },
        mainCall,
      ]);
    }
    return makeCheckedSimBlock(req.params, [mainCall]);
  });

  try {
    const sampleWitness: ReadonlyArray<readonly [string, string]> = [
      [POOL.toLowerCase(), word(5n)],
      [ADDR.WETH.toLowerCase(), word(7n)],
    ];
    let dirtyMode: "witnessed" | "unwitnessed" | "fallback" = "witnessed";
    const mock = createMockMdbxBridge({
      onPriceDirtyEdges(input) {
        if (dirtyMode === "fallback") {
          return { kind: "fallback", reason: "stale_tip", staleTip: true };
        }
        assert.equal(input.edges.length, 1);
        const rawOutcome = {
          id: input.edges[0]!.id,
          ok: true,
          status: "0x1" as const,
          gasUsed: "0x40000",
          returnData: encodeMockStartupBatchReturnData(compiled, 3n * 10n ** 18n),
          ...(dirtyMode === "witnessed"
            ? { witnessedSlots: sampleWitness, unwitnessedAccountRead: false }
            : { unwitnessedAccountRead: true }),
        };
        return {
          kind: "executed",
          threadsUsed: 1,
          l2MdbxReads: 4,
          execMs: 0.25,
          results: [rawOutcome],
        };
      },
    });

    // No localR2Runner attached (off) -> ONLY activeMdbxBridge is enabled!
    const sim = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      RUNTIME_CODE,
      false,
      undefined,
      { mdbxBridge: mock.bridge },
    );

    const resWitnessed = await sim.simulateStartupPrefixBatch(
      [startupInput],
      { source: SOURCE, header: HEADER },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    assert.equal(spy.calls.length, 0, "Hidden Leak B: single-edge batch MUST NOT hit HTTP when MDBX is available");
    assert.equal(mock.dirtyEdgeCalls.length, 1);
    assert.deepEqual(
      mock.dirtyEdgeCalls[0]!.harnessAddresses,
      [OWNER, EXECUTOR],
      "tryPriceDirtyEdgesParallel must pass explicit harnessAddresses: [owner, executor]",
    );
    assert.equal(resWitnessed.length, 1);
    assert.equal(resWitnessed[0]!.kind, "success");
    assert.equal(resWitnessed[0]!.receipts[1]!.amountOut, 3n * 10n ** 18n);
    assert.deepEqual(resWitnessed[0]!.witnessedSlots, sampleWitness);
    assert.equal(resWitnessed[0]!.unwitnessedAccountRead, false);

    // Unwitnessed flag forwarded cleanly
    dirtyMode = "unwitnessed";
    const resUnwitnessed = await sim.simulateStartupPrefixBatch(
      [startupInput],
      { source: SOURCE, header: HEADER },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    assert.equal(spy.calls.length, 0);
    assert.equal(mock.dirtyEdgeCalls.length, 2);
    assert.equal(resUnwitnessed[0]!.unwitnessedAccountRead, true);
    assert.equal(resUnwitnessed[0]!.witnessedSlots, undefined);

    // Fallback on 1-input batch fails closed cleanly to HTTP simulateStartupPrefix
    dirtyMode = "fallback";
    const resFallback = await sim.simulateStartupPrefixBatch(
      [startupInput],
      { source: SOURCE, header: HEADER },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    assert.equal(spy.calls.length, 1);
    assert.equal(resFallback[0]!.kind, "success");
    assert.equal(resFallback[0]!.receipts[1]!.amountOut, 2n * 10n ** 18n);

    // prefixCalls non-empty on 1-input batch still routes directly to HTTP (bypasses MDBX)
    dirtyMode = "witnessed";
    const resPrefix = await sim.simulateStartupPrefixBatch(
      [startupInput],
      {
        source: SOURCE,
        header: HEADER,
        prefixCalls: [{ from: VICTIM_FROM, to: VICTIM_TO, data: "0x12345678", gas: "0x100000" }],
      },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    assert.equal(mock.dirtyEdgeCalls.length, 3, "prefixCalls non-empty must bypass MDBX");
    assert.equal(spy.calls.length, 2);
    assert.equal(resPrefix[0]!.kind, "success");

    // P1 #1c: If registerCodeBundle returns null for counterfactual executorRuntimeCode, must fail closed to HTTP
    const mockMissingBotvm = createMockMdbxBridge({
      onRegisterCodeBundle(codeHex) {
        if (codeHex.toLowerCase() === RUNTIME_CODE.code.toLowerCase()) return null;
        return `bundle_${codeHex.slice(0, 10)}`;
      },
      onPriceDirtyEdges() {
        throw new Error("MDBX must not execute when executorRuntimeCode bundle registration fails");
      },
    });
    const simMissingBotvm = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      RUNTIME_CODE,
      false,
      undefined,
      { mdbxBridge: mockMissingBotvm.bridge },
    );
    const resMissingBotvm = await simMissingBotvm.simulateStartupPrefixBatch(
      [startupInput],
      { source: SOURCE, header: HEADER },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    assert.equal(mockMissingBotvm.dirtyEdgeCalls.length, 0);
    assert.equal(spy.calls.length, 3);
    assert.equal(resMissingBotvm[0]!.kind, "success");
    assert.equal(resMissingBotvm[0]!.receipts[1]!.amountOut, 2n * 10n ** 18n);
  } finally {
    await spy.close();
  }
});

test("6. Abort signal & deadline cancellation during in-flight MDBX calls cleanly reject with StateCallAbortedError and make 0 HTTP calls", async () => {
  const spy = await startSpyRpcServer(() => {
    throw new Error("HTTP RPC MUST NOT be called after abort/deadline");
  });
  try {
    const mock = createMockMdbxBridge({
      onExecuteR2() {
        // Never resolves: simulates a slow in-flight native call while abort/deadline fires
        return new Promise<MdbxR2Result>(() => {});
      },
    });
    const sim = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      RUNTIME_CODE,
      false,
      undefined,
      { solverBatchProbe: true, mdbxBridge: mock.bridge },
    );

    // 6a. Batch signal abort mid-flight
    const batchAbortCtrl = new AbortController();
    setTimeout(() => batchAbortCtrl.abort(), 15);
    await assert.rejects(
      () =>
        sim.simulateBatch(
          [makePlan(10n), makePlan(20n)],
          makeCtx({ signal: batchAbortCtrl.signal, deadlineAtMs: Date.now() + 5_000 }),
        ),
      (err: unknown) => err instanceof StateCallAbortedError && err.kind === "signal",
    );

    // 6b. Batch deadline expiry mid-flight
    await assert.rejects(
      () =>
        sim.simulateBatch(
          [makePlan(10n), makePlan(20n)],
          makeCtx({ deadlineAtMs: Date.now() + 25 }),
        ),
      (err: unknown) => err instanceof StateCallAbortedError && err.kind === "deadline",
    );

    // 6c. Single-plan signal abort mid-flight
    const singleAbortCtrl = new AbortController();
    setTimeout(() => singleAbortCtrl.abort(), 15);
    await assert.rejects(
      () =>
        sim.simulateBatch(
          [makePlan(10n)],
          makeCtx({ signal: singleAbortCtrl.signal, deadlineAtMs: Date.now() + 5_000 }),
        ),
      (err: unknown) => err instanceof StateCallAbortedError && err.kind === "signal",
    );

    // 6d. Single-plan deadline expiry mid-flight
    await assert.rejects(
      () => sim.simulateBatch([makePlan(10n)], makeCtx({ deadlineAtMs: Date.now() + 25 })),
      (err: unknown) => err instanceof StateCallAbortedError && err.kind === "deadline",
    );

    // 6e. Pre-aborted signal / already-expired deadline make 0 MDBX and 0 HTTP calls
    const r2Before = mock.r2Calls.length;
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => sim.simulateBatch([makePlan(10n), makePlan(20n)], makeCtx({ signal: preAborted.signal })),
      (err: unknown) => err instanceof StateCallAbortedError && err.kind === "signal",
    );
    await assert.rejects(
      () => sim.simulateBatch([makePlan(10n)], makeCtx({ deadlineAtMs: Date.now() - 1 })),
      (err: unknown) => err instanceof StateCallAbortedError && err.kind === "deadline",
    );
    assert.equal(mock.r2Calls.length, r2Before, "pre-aborted/expired calls must not dispatch to MDBX");
    assert.equal(spy.calls.length, 0, "0 HTTP calls allowed on aborted/expired MDBX calls");
  } finally {
    await spy.close();
  }
});

test("7. End-to-end real Rust MdbxRevmEngine (in-memory seeded) executes #runSolverBatchEnvelope & #simulateSinglePlan with 0 HTTP RPCs", async (t) => {
  const realBridge = new RustRevmStateBridge({ mdbxPath: null, maxThreads: 2 });
  if (!realBridge.available) {
    t.skip("native Rust MdbxRevmEngine artifact currently stale/unavailable (sibling editing rust-enumerator)");
    return;
  }

  // Same minimal ERC20 test token from solver-batch-probe.test.ts:
  // - balanceOf(address) (0x70a08231): returns slot[0]
  // - transfer(address,uint256): adds arg2 (calldataload(0x24)) to slot[0] and returns true
  const balanceBody = "60005460005260206000f3";
  const transferBody = "60005460243501600055600160005260206000f3";
  const branch = "60003560e01c6370a0823114";
  const dest = branch.length / 2 + 3 + transferBody.length / 2;
  const tokenCode = `0x${branch}60${dest.toString(16).padStart(2, "0")}57${transferBody}5b${balanceBody}`;

  const seeded = realBridge.seedBlockState({
    parentNumber: HEADER.number,
    parentHash: HEADER.hash,
    accounts: [
      { address: TOKEN, nonce: 1, balance: "0x0", code: tokenCode },
      { address: EXECUTOR, nonce: 1, balance: "0x0", code: RUNTIME_CODE.code },
    ],
    storages: [[TOKEN, word(0n), word(1000n)]],
    blockHashes: [[HEADER.number, HEADER.hash]],
  });
  assert.equal(seeded, true);

  const spy = await startSpyRpcServer(() => {
    throw new Error("HTTP RPC MUST NOT be called when real in-memory Rust REVM succeeds");
  });
  try {
    const sim = new EthSimulateV1Simulator(
      spy.url,
      EXECUTOR,
      OWNER,
      RUNTIME_CODE,
      false,
      undefined,
      { solverBatchProbe: true, mdbxBridge: realBridge },
    );

    // Multi-item batch via #runSolverBatchEnvelope -> real SolverBatchProbe EVM execution inside Rust REVM
    const plan25 = makePlan(25n, 100n);
    const plan90 = makePlan(90n, 200n);
    const [b0, b1] = await sim.simulateBatch([plan25, plan90], makeCtx());
    assert.equal(spy.calls.length, 0);
    assert.equal(b0!.success, true);
    assert.equal(b0!.netProfit, 25n);
    assert.equal(b0!.preProfitTokenBalance, 1000n);
    assert.ok(b0!.gasUsed > 21_000n);
    assert.equal(b1!.success, true);
    assert.equal(b1!.netProfit, 90n);
    assert.equal(b1!.preProfitTokenBalance, 1000n);

    // Single-plan via #simulateSinglePlan -> real 3-call EVM execution inside Rust REVM
    const [s0] = await sim.simulateBatch([plan25], makeCtx());
    assert.equal(spy.calls.length, 0);
    assert.equal(s0!.success, true);
    assert.equal(s0!.netProfit, 25n);
    assert.equal(s0!.preProfitTokenBalance, 1000n);
    assert.equal(isStandaloneTxGasMeasured(s0), true);
    assert.ok((getPreRefundInnerGasUsed(s0) ?? 0n) > 0n);
    assert.equal(
      sim.reuseAmountSimulation({ ...plan25, netProfit: 25n }, makeCtx(), s0!),
      s0,
    );
  } finally {
    await spy.close();
  }
});
