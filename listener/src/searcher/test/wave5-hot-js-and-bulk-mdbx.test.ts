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
import { buildExecuteCalldata, loadBotVmV4RuntimeCode } from "../../shared/executor/botvm-executor.js";
import {
  applyBotVmV4ParametricPatchesHex,
  extractBotVmV4ParametricTemplate,
  isBotVmV4CompactDynamicScript,
} from "../../shared/executor/botvm-v4-dynamic-compiler.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import { createStartupNodeSimulation } from "../blockscan-startup-node-simulation.js";
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { BackrunOverlayGraph, type NativeJointGraphSession } from "../backrun/backrun-overlay-graph.js";
import type { BackrunBlockHeader, BackrunPostVictimEdgeQuote } from "../backrun/types.js";
import { VictimOverlayEvaluator, type BackrunRouteCompiler } from "../backrun/victim-evaluator.js";
import { verifyRustEnumerationArtifact } from "../detector/blockscan-rust-artifact.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { RethTransportScheduler } from "../reth-transport-scheduler.js";
import {
  EthSimulateV1Simulator,
  resolveMdbxBulkThreads,
  resolveMdbxHotThreads,
  startupPrefixContentKey,
  type EthSimulateV1Context,
  type EthSimulateV1SimulationResult,
  type ParametricCycleSimulationRequest,
} from "../simulator/eth-simulate-v1.js";
import type { MdbxWireR3aCycleInput } from "../simulator/hot-wire-codec.js";
import type {
  MdbxAccountOverride,
  MdbxDirtyEdgeBatchResult,
  MdbxDirtyEdgeProbeInput,
  MdbxR2EnvelopeInput,
  MdbxR2Result,
  MdbxR3aResult,
  MdbxR3aTwoStageConfig,
  MdbxTargetBlockEnv,
  RustRevmStateBridge,
} from "../simulator/rust-revm-state-bridge.js";
import {
  compileStartupPrefix,
  type StartupPrefixInput,
} from "../simulator/startup-prefix-program.js";
import {
  type SanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";
import type { ResolvedPlan } from "../solver/solver.js";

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
const WETH_LOWER = WETH.toLowerCase();
const USDC_LOWER = USDC.toLowerCase();
const POOL_A = "0x1111111111111111111111111111111111111111";
const POOL_B = "0x2222222222222222222222222222222222222222";
const POOL_C = "0x3333333333333333333333333333333333333333";
const FEEDER_ADDR = "0xe844701934d9c6085b292e428f41b911cc0b3872";
const OTHER_TOKEN = "0x4444444444444444444444444444444444444444";
const E18 = 10n ** 18n;
const E6 = 10n ** 6n;
const V4_CODE = loadBotVmV4RuntimeCode(OWNER);

const STARTUP_BATCH_MAGIC = 0xba7c0001n;
const SOLVER_BATCH_MAGIC = 0xba7c1001n;

const word = (n: bigint): string => `0x${n.toString(16).padStart(64, "0")}`;
const wordRaw = (n: bigint): string => n.toString(16).padStart(64, "0");
const hex = (n: bigint | number): string => `0x${n.toString(16)}`;
const mkAddr = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;

const HEADER: BlockScanObservedHeader = {
  number: 26_701_000,
  hash: "0x" + "aa".repeat(32),
  parentHash: "0x" + "bb".repeat(32),
  timestamp: 1_798_100_000,
  baseFeePerGas: 1_000_000_000n,
  gasUsed: 15_000_000n,
  gasLimit: 60_000_000n,
  transactionHashes: [],
};
const SOURCE = { number: HEADER.number, hash: HEADER.hash, generation: 11 };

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
  const midToken = profitToken.toLowerCase() === WETH_LOWER ? USDC : WETH;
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
    templateName: `wave5:morpho:${poolA.slice(0, 6)}`,
  };
}

function encodeMockStartupBatchReturnData(
  compiled: ReturnType<typeof compileStartupPrefix>,
  amountOut: bigint,
  gasUsed = 120_000n,
): string {
  const rec0 =
    wordRaw(BigInt(compiled.fundingContext)) +
    wordRaw(compiled.amount) +
    wordRaw(compiled.amount) +
    wordRaw(compiled.amount);
  const rec1 =
    wordRaw(0n) +
    wordRaw(compiled.amount) +
    wordRaw(amountOut) +
    wordRaw(compiled.amount);
  const body =
    wordRaw(STARTUP_BATCH_MAGIC) +
    wordRaw(1n) +
    wordRaw(gasUsed) +
    wordRaw(2n) +
    rec0 +
    rec1 +
    wordRaw(0n);
  const bodyLen = BigInt(body.length / 2);
  return "0x" + wordRaw(1n) + wordRaw(bodyLen) + body;
}

function encodeMockSolverBatchReturnData(
  items: ReadonlyArray<{
    readonly status: "success";
    readonly gasUsed: bigint;
    readonly preBalance: bigint;
    readonly postBalance: bigint;
  }>,
): string {
  let out = wordRaw(BigInt(items.length));
  for (const item of items) {
    out += wordRaw(192n);
    out +=
      wordRaw(SOLVER_BATCH_MAGIC) +
      wordRaw(1n) +
      wordRaw(item.gasUsed) +
      wordRaw(item.preBalance) +
      wordRaw(item.postBalance) +
      wordRaw(0n);
  }
  return `0x${out}`;
}

interface SpyRpcReq {
  readonly id: number;
  readonly method: string;
  readonly params: unknown[];
}

async function startSpyRpcServer(
  handler: (req: SpyRpcReq) => unknown,
): Promise<{ readonly url: string; readonly calls: SpyRpcReq[]; close(): Promise<void> }> {
  const calls: SpyRpcReq[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as SpyRpcReq | SpyRpcReq[];
      const handleOne = (r: SpyRpcReq) => {
        calls.push(r);
        try {
          return { jsonrpc: "2.0", id: r.id, result: handler(r) };
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id: r.id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          };
        }
      };
      const body = Array.isArray(parsed) ? parsed.map(handleOne) : handleOne(parsed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeCheckedSimBlock(params: unknown[], callResults: unknown[]) {
  const req0 = params[0] as {
    blockStateCalls: Array<{ blockOverrides: Record<string, string> }>;
  };
  const ov = req0.blockStateCalls[0]!.blockOverrides;
  return [
    {
      number: ov.number,
      hash: "0x" + "cc".repeat(32),
      parentHash: HEADER.hash,
      timestamp: ov.time,
      gasLimit: ov.gasLimit,
      baseFeePerGas: ov.baseFeePerGas,
      calls: callResults,
    },
  ];
}

interface CapturedDirtyCall {
  readonly edges: readonly MdbxDirtyEdgeProbeInput[];
  readonly maxThreads?: number;
  readonly skipWitness?: boolean;
  readonly sharedStateOverrides: readonly MdbxAccountOverride[];
}

interface CapturedR3aCall {
  readonly cycles: readonly MdbxWireR3aCycleInput[];
  readonly twoStage?: MdbxR3aTwoStageConfig;
  readonly maxThreads?: number;
  readonly targetEnv: MdbxTargetBlockEnv;
}

function createMockMdbxBridge(opts: {
  readonly available?: boolean;
  readonly onPriceDirtyEdges?: (input: CapturedDirtyCall) => MdbxDirtyEdgeBatchResult;
  readonly onExecuteR3a?: (input: CapturedR3aCall) => MdbxR3aResult;
  readonly onExecuteR2?: (input: {
    readonly envelopes: readonly MdbxR2EnvelopeInput[];
    readonly maxThreads?: number;
  }) => MdbxR2Result;
} = {}) {
  const dirtyEdgeCalls: CapturedDirtyCall[] = [];
  const r3aCalls: CapturedR3aCall[] = [];
  const r2Calls: Array<{ readonly envelopes: readonly MdbxR2EnvelopeInput[]; readonly maxThreads?: number }> = [];
  let bundleSeq = 0;
  const bundleIds = new Map<string, string>();
  const bridge = {
    get available() {
      return opts.available ?? true;
    },
    registerCodeBundle(codeHex: string): string | null {
      let id = bundleIds.get(codeHex);
      if (!id) {
        id = `b${++bundleSeq}`;
        bundleIds.set(codeHex, id);
      }
      return id;
    },
    async tryPriceDirtyEdgesParallel(input: CapturedDirtyCall): Promise<MdbxDirtyEdgeBatchResult> {
      dirtyEdgeCalls.push(input);
      if (opts.onPriceDirtyEdges) return opts.onPriceDirtyEdges(input);
      return { kind: "fallback", reason: "mock_unconfigured" };
    },
    async tryExecuteR3aBatch(input: CapturedR3aCall): Promise<MdbxR3aResult> {
      r3aCalls.push(input);
      if (opts.onExecuteR3a) return opts.onExecuteR3a(input);
      return { kind: "fallback", reason: "mock_unconfigured" };
    },
    async tryExecuteR2Envelopes(input: {
      readonly envelopes: readonly MdbxR2EnvelopeInput[];
      readonly maxThreads?: number;
    }): Promise<MdbxR2Result> {
      r2Calls.push(input);
      if (opts.onExecuteR2) return opts.onExecuteR2(input);
      return { kind: "fallback", reason: "mock_unconfigured" };
    },
  } as unknown as RustRevmStateBridge;
  return { bridge, dirtyEdgeCalls, r3aCalls, r2Calls };
}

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
  gasLimit: 60_000_000n,
  gasUsed: 15_000_000n,
});

const makeEdge = (
  id: string,
  pool: string,
  tokenIn: string,
  tokenOut: string,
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

const dummyRpc = {
  postSingle: async () => {
    throw new Error("unexpected rpc.postSingle");
  },
  postBatch: async () => {
    throw new Error("unexpected rpc.postBatch");
  },
};

const dummyClassify = () => ({
  triggeredEdgeIds: [] as string[],
  directPhysicalEdgeIds: [] as string[],
  dependencyEdgeIds: [] as string[],
  rawTouchedEdgeIds: [] as string[],
  rawTouchedPoolKeys: [] as string[],
  rawTouchedAddresses: [] as string[],
});

const feederStateDiff: SanitizedStateDiffOverrides = Object.freeze({
  [FEEDER_ADDR]: Object.freeze({
    [word(1n)]: word(42n),
  }),
});

test("1. Content-keyed R2 probe & single-calldata LRU cache hits on fresh identical objects and isolates distinct inputs", async () => {
  const progA = bytesToHex(new RuntimeAmountProgram().call(POOL_A, "0x12345678").bytes());
  const progB = bytesToHex(new RuntimeAmountProgram().call(POOL_B, "0x87654321").bytes());
  const longCalldata = `0x12345678${"ab".repeat(3000)}`;
  const progLong = bytesToHex(new RuntimeAmountProgram().call(POOL_C, longCalldata).bytes());

  const makeInputA = (): StartupPrefixInput => ({
    amount: E18,
    maxInputPathHops: 2,
    legs: [{ tokenIn: WETH, tokenOut: OTHER_TOKEN, program: progA }],
  });
  const makeInputLong = (): StartupPrefixInput => ({
    amount: E18,
    maxInputPathHops: 2,
    legs: [{ tokenIn: WETH, tokenOut: OTHER_TOKEN, program: progLong }],
  });

  // Key determinism & strict isolation across every StartupPrefixInput field
  const keyA1 = startupPrefixContentKey(makeInputA());
  const keyA2 = startupPrefixContentKey(makeInputA());
  assert.ok(keyA1 && keyA1 === keyA2, "identical content across fresh objects must yield identical key");
  assert.notEqual(
    keyA1,
    startupPrefixContentKey({ ...makeInputA(), amount: 2n * E18 }),
    "distinct amount must produce distinct content key",
  );
  assert.notEqual(
    keyA1,
    startupPrefixContentKey({ ...makeInputA(), maxInputPathHops: 3 }),
    "distinct maxInputPathHops must produce distinct content key",
  );
  assert.notEqual(
    keyA1,
    startupPrefixContentKey({ ...makeInputA(), preparatorySeedLeg: true }),
    "distinct preparatorySeedLeg must produce distinct content key",
  );
  assert.notEqual(
    keyA1,
    startupPrefixContentKey({
      amount: E18,
      maxInputPathHops: 2,
      legs: [{ tokenIn: WETH, tokenOut: OTHER_TOKEN, program: progB }],
    }),
    "distinct program must produce distinct content key",
  );
  const keyLong = startupPrefixContentKey(makeInputLong());
  assert.ok(keyLong?.startsWith("h:"), "oversized multi-KB inputs must compact to collision-resistant digest key");

  const compiledA = compileStartupPrefix(makeInputA(), EXECUTOR);
  const compiledB = compileStartupPrefix(
    { amount: E18, maxInputPathHops: 2, legs: [{ tokenIn: WETH, tokenOut: OTHER_TOKEN, program: progB }] },
    EXECUTOR,
  );
  const compiledLong = compileStartupPrefix(makeInputLong(), EXECUTOR);

  const mock = createMockMdbxBridge({
    onPriceDirtyEdges(input) {
      return {
        kind: "executed",
        threadsUsed: input.maxThreads ?? 4,
        l2MdbxReads: 2,
        execMs: 0.2,
        results: input.edges.map((edge, idx) => ({
          id: edge.id,
          ok: true,
          status: "0x1" as const,
          gasUsed: "0x30000",
          returnData: encodeMockStartupBatchReturnData(
            idx === 0 ? compiledA : idx === 1 ? compiledB : compiledLong,
            BigInt(idx + 2) * E18,
          ),
        })),
      };
    },
  });

  const sim = new EthSimulateV1Simulator("http://127.0.0.1:1", EXECUTOR, OWNER, V4_CODE, true, undefined, {
    solverBatchProbe: true,
    v4DynamicOpcodes: true,
    mdbxBridge: mock.bridge,
  });
  assert.equal(sim.isMdbxDirectPricingAvailable(), true);

  // Frame 1: 3 cold probes (including >4KB oversized program) -> 3 misses, 0 hits
  const inputB1: StartupPrefixInput = {
    amount: E18,
    maxInputPathHops: 2,
    legs: [{ tokenIn: WETH, tokenOut: OTHER_TOKEN, program: progB }],
  };
  await sim.simulateStartupPrefixBatch(
    [makeInputA(), inputB1, makeInputLong()],
    { source: SOURCE, header: HEADER, extraStateDiffOverrides: feederStateDiff },
    { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
  );
  assert.deepEqual(sim.getStartupProbeCacheStats(), { hits: 0, misses: 3, size: 3 });

  // Frame 2: BRAND-NEW object references with identical content -> 100% cache hit, 0 new misses, identical calldata!
  const inputB2: StartupPrefixInput = {
    amount: E18,
    maxInputPathHops: 2,
    legs: [{ tokenIn: WETH, tokenOut: OTHER_TOKEN, program: progB }],
  };
  await sim.simulateStartupPrefixBatch(
    [makeInputA(), inputB2, makeInputLong()],
    { source: SOURCE, header: HEADER, extraStateDiffOverrides: feederStateDiff },
    { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
  );
  assert.deepEqual(sim.getStartupProbeCacheStats(), { hits: 3, misses: 3, size: 3 });
  assert.equal(mock.dirtyEdgeCalls.length, 2);
  assert.deepEqual(
    mock.dirtyEdgeCalls[1]!.edges.map((e) => e.data),
    mock.dirtyEdgeCalls[0]!.edges.map((e) => e.data),
    "cached single-probe calldata hex must be byte-for-byte identical across frames",
  );

  // Frame 3: distinct amount -> cache miss (isolated entry)
  const diffAmtInput: StartupPrefixInput = {
    amount: 2n * E18,
    maxInputPathHops: 2,
    legs: [{ tokenIn: WETH, tokenOut: OTHER_TOKEN, program: progA }],
  };
  const compiledDiffAmt = compileStartupPrefix(diffAmtInput, EXECUTOR);
  const mock2 = createMockMdbxBridge({
    onPriceDirtyEdges(input) {
      return {
        kind: "executed",
        threadsUsed: input.maxThreads ?? 4,
        l2MdbxReads: 1,
        execMs: 0.1,
        results: [
          {
            id: input.edges[0]!.id,
            ok: true,
            status: "0x1",
            gasUsed: "0x30000",
            returnData: encodeMockStartupBatchReturnData(compiledDiffAmt, 5n * E18),
          },
        ],
      };
    },
  });
  // Verify distinct amount misses on the same simulator instance
  const origCalldata = mock.dirtyEdgeCalls[0]!.edges[0]!.data;
  const simSame = sim as unknown as { mdbxBridge: RustRevmStateBridge };
  simSame.mdbxBridge = mock2.bridge;
  await sim.simulateStartupPrefixBatch(
    [diffAmtInput],
    { source: SOURCE, header: HEADER, extraStateDiffOverrides: feederStateDiff },
    { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
  );
  assert.deepEqual(sim.getStartupProbeCacheStats(), { hits: 3, misses: 4, size: 4 });
  assert.notEqual(
    mock2.dirtyEdgeCalls[0]!.edges[0]!.data,
    origCalldata,
    "distinct amount must produce distinct encoded probe calldata",
  );
});

test("2 & 3. skipWitness & resolveMdbxHotThreads / resolveMdbxBulkThreads defaults, env clamping, and R2/R3a wiring", async () => {
  // Unit assertions on thread resolvers
  assert.equal(resolveMdbxHotThreads({}), 4);
  assert.equal(resolveMdbxBulkThreads({}), 6);
  assert.equal(resolveMdbxHotThreads({ SEARCHER_MDBX_HOT_THREADS: "2" }), 2);
  assert.equal(resolveMdbxHotThreads({ SEARCHER_MDBX_HOT_THREADS: "99" }), 6, "hot threads clamp at 6");
  assert.equal(resolveMdbxHotThreads({ SEARCHER_MDBX_HOT_THREADS: "0" }), 4, "zero falls back to default 4");
  assert.equal(resolveMdbxHotThreads({ SEARCHER_MDBX_HOT_THREADS: "abc" }), 4);
  assert.equal(resolveMdbxBulkThreads({ SEARCHER_MDBX_BULK_THREADS: "3" }), 3);
  assert.equal(resolveMdbxBulkThreads({ SEARCHER_MDBX_BULK_THREADS: "16" }), 8, "bulk threads clamp at 8");
  assert.equal(resolveMdbxBulkThreads({ SEARCHER_MDBX_BULK_THREADS: "0" }), 6, "zero falls back to default 6");

  const startupInput: StartupPrefixInput = {
    amount: E18,
    legs: [{ tokenIn: WETH, tokenOut: OTHER_TOKEN, program: makeSwapProgram(POOL_A) }],
  };
  const compiled = compileStartupPrefix(startupInput, EXECUTOR);

  const mock = createMockMdbxBridge({
    onPriceDirtyEdges(input) {
      return {
        kind: "executed",
        threadsUsed: input.maxThreads ?? 1,
        l2MdbxReads: 1,
        execMs: 0.1,
        results: input.edges.map((e) => ({
          id: e.id,
          ok: true,
          status: "0x1" as const,
          gasUsed: "0x30000",
          returnData: encodeMockStartupBatchReturnData(compiled, 2n * E18),
        })),
      };
    },
    onExecuteR3a(input) {
      return {
        kind: "executed",
        l2MdbxReads: 2,
        execMs: 0.4,
        cycles: input.cycles.map((c) => {
          const amtsHex = c.amountsHex ?? [];
          const bestAmt = amtsHex[0]!;
          return {
            id: c.id ?? "",
            ok: true,
            bestAmountHex: bestAmt,
            bestGrossProfit: hex(50_000_000_000_000_000n),
            bestGasUsed: "0x30000",
            bestPreBalance: "0x0",
            bestPostBalance: hex(50_000_000_000_000_000n),
            trialsRun: amtsHex.length,
            trials: amtsHex.map((amt) => ({
              amountHex: amt,
              ok: true,
              status: "0x1" as const,
              gasUsed: "0x30000",
              returnData: "0x",
              preBalance: "0x0",
              postBalance: hex(50_000_000_000_000_000n),
              grossProfit: hex(50_000_000_000_000_000n),
            })),
          };
        }),
      };
    },
    onExecuteR2(input) {
      return {
        kind: "executed",
        l2MdbxReads: 1,
        execMs: 0.1,
        outcomes: input.envelopes.map((env) => ({
          id: env.id,
          ok: true,
          calls: [{ status: "0x1", gasUsed: "0x35000", returnData: "0x" }],
        })),
      };
    },
  });

  const sim = new EthSimulateV1Simulator("http://127.0.0.1:1", EXECUTOR, OWNER, V4_CODE, true, undefined, {
    solverBatchProbe: true,
    v4DynamicOpcodes: true,
    mdbxBridge: mock.bridge,
  });

  const prevHot = process.env.SEARCHER_MDBX_HOT_THREADS;
  const prevBulk = process.env.SEARCHER_MDBX_BULK_THREADS;
  delete process.env.SEARCHER_MDBX_HOT_THREADS;
  delete process.env.SEARCHER_MDBX_BULK_THREADS;
  try {
    // Bulk call (extraStateDiffOverrides absent) -> skipWitness: true, maxThreads: 6
    await sim.simulateStartupPrefixBatch(
      [startupInput],
      { source: SOURCE, header: HEADER },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    assert.equal(mock.dirtyEdgeCalls[0]!.skipWitness, true);
    assert.equal(mock.dirtyEdgeCalls[0]!.maxThreads, 6);

    // State-Stream call (extraStateDiffOverrides present) -> skipWitness: false, maxThreads: 4
    await sim.simulateStartupPrefixBatch(
      [startupInput],
      { source: SOURCE, header: HEADER, extraStateDiffOverrides: feederStateDiff },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    assert.equal(mock.dirtyEdgeCalls[1]!.skipWitness, false);
    assert.equal(mock.dirtyEdgeCalls[1]!.maxThreads, 4);

    // Two-stage MDBX R3a -> maxThreads: 4 (not hardcoded 8)
    const amts = [E18 / 10n, E18];
    const req: ParametricCycleSimulationRequest<{ amount: bigint }> = {
      profitToken: WETH,
      maxAmountIn: 10n * E18,
      fineCount: 0,
      coarsePlans: amts.map((a) => makeV4CyclePlan(a)),
      materializePlanAtAmount: (a) => ({ plan: makeV4CyclePlan(a), meta: { amount: a } }),
    };
    await sim.simulateParametricCycles([req], makeCtx());
    assert.equal(mock.r3aCalls.length, 1);
    assert.equal(mock.r3aCalls[0]!.maxThreads, 4, "two-stage MDBX R3a must default to hotThreads=4");

    // Env overrides respected dynamically
    process.env.SEARCHER_MDBX_HOT_THREADS = "3";
    process.env.SEARCHER_MDBX_BULK_THREADS = "5";
    await sim.simulateStartupPrefixBatch(
      [startupInput],
      { source: SOURCE, header: HEADER },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    await sim.simulateStartupPrefixBatch(
      [startupInput],
      { source: SOURCE, header: HEADER, extraStateDiffOverrides: feederStateDiff },
      { signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 },
    );
    await sim.simulateParametricCycles([req], makeCtx());
    assert.equal(mock.dirtyEdgeCalls[2]!.maxThreads, 5);
    assert.equal(mock.dirtyEdgeCalls[3]!.maxThreads, 3);
    assert.equal(mock.r3aCalls[1]!.maxThreads, 3);
  } finally {
    if (prevHot === undefined) delete process.env.SEARCHER_MDBX_HOT_THREADS;
    else process.env.SEARCHER_MDBX_HOT_THREADS = prevHot;
    if (prevBulk === undefined) delete process.env.SEARCHER_MDBX_BULK_THREADS;
    else process.env.SEARCHER_MDBX_BULK_THREADS = prevBulk;
  }
});

test("4(a). 2-seed parametric compile compiles only 2 plans in JS, sends all 6 amountsHex to Rust R3a, and lazily materializes winning grid[3]", async () => {
  const fullGrid = [
    10_000_000_000_000_000n,
    50_000_000_000_000_000n,
    250_000_000_000_000_000n,
    1_000_000_000_000_000_000n, // grid[3] winner!
    5_000_000_000_000_000_000n,
    20_000_000_000_000_000_000n,
  ];
  const winnerAmt = fullGrid[3]!;
  const winProfit = 80_000_000_000_000_000n;

  const mock = createMockMdbxBridge({
    onExecuteR3a(input) {
      return {
        kind: "executed",
        l2MdbxReads: 6,
        execMs: 0.7,
        cycles: input.cycles.map((c) => {
          const amtsHex = c.amountsHex ?? [];
          // Verify Rust receives valid patchOffsets16 and ALL 6 ascending amounts!
          assert.ok((c.patchOffsets16 ?? []).length > 0, "extracted template must have non-empty patchOffsets16");
          assert.deepEqual(amtsHex, fullGrid.map(hex), "Rust must receive all 6 ascending coarse amounts");
          return {
            id: c.id ?? "",
            ok: true,
            bestAmountHex: hex(winnerAmt),
            bestGrossProfit: hex(winProfit),
            bestGasUsed: "0x40000",
            bestPreBalance: "0x0",
            bestPostBalance: hex(winProfit),
            trialsRun: 6,
            trials: amtsHex.map((amtHex) => ({
              amountHex: amtHex,
              ok: true,
              status: "0x1" as const,
              gasUsed: "0x40000",
              returnData: "0x",
              preBalance: "0x0",
              postBalance: amtHex === hex(winnerAmt) ? hex(winProfit) : hex(10_000_000_000_000_000n),
              grossProfit: amtHex === hex(winnerAmt) ? hex(winProfit) : hex(10_000_000_000_000_000n),
            })),
          };
        }),
      };
    },
    onExecuteR2(input) {
      return {
        kind: "executed",
        l2MdbxReads: 1,
        execMs: 0.1,
        outcomes: input.envelopes.map((env) => ({
          id: env.id,
          ok: true,
          calls: [{ status: "0x1", gasUsed: "0x42000", returnData: "0x" }],
        })),
      };
    },
  });

  const sim = new EthSimulateV1Simulator("http://127.0.0.1:1", EXECUTOR, OWNER, V4_CODE, true, undefined, {
    solverBatchProbe: true,
    v4DynamicOpcodes: true,
    mdbxBridge: mock.bridge,
  });
  assert.equal(sim.isTwoStageMdbxR3aActive(), true);

  const head = makeHead(HEADER.number, HEADER.hash);
  const graph = createOverlayGraph();
  const propEdge = makeEdge("prop-2seed", POOL_A, WETH, USDC);
  const baseEdge = makeEdge("base-2seed", POOL_B, USDC, WETH);
  applyEdgesToGraph(graph, head, [
    { edge: propEdge },
    { edge: baseEdge, amountIn: 1000n * E6, amountOut: (E18 * 10_800n) / 10_000n },
  ]);

  const batchCompileAmountsSeen: bigint[][] = [];
  const materializedAmounts: bigint[] = [];
  const cachedTemplateByRoute = new Map<
    string,
    { readonly templateCalldata: Uint8Array; readonly patchOffsets16: readonly number[] }
  >();
  const compiler: BackrunRouteCompiler = {
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    executorRuntimeCode: V4_CODE.code,
    simulator: sim,
    compileStartupPrefixInput: () => null,
    resolveCycleFlashRotations: (edgeIds) => [
      { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 50n * E18, maxFlashAmountWeth: 50n * E18 },
    ],
    compileCycleExecutionBatch: ({ edgeIds, amounts }) => {
      batchCompileAmountsSeen.push(amounts.map((a) => a.amountIn));
      const routeKey = edgeIds.join("->");
      let tmpl = cachedTemplateByRoute.get(routeKey);
      const out = [];
      if (!tmpl && amounts.length >= 2) {
        const p0 = makeV4CyclePlan(amounts[0]!.amountIn, POOL_A, POOL_B, WETH);
        const pLast = makeV4CyclePlan(amounts[amounts.length - 1]!.amountIn, POOL_A, POOL_B, WETH);
        const c0 = sim.compileResolvedPlan(p0);
        const cLast = sim.compileResolvedPlan(pLast);
        const extracted = extractBotVmV4ParametricTemplate({
          maxAmountIn: 50n * E18,
          compileAmountToCalldata: (amt) => sim.compileResolvedPlan(makeV4CyclePlan(amt, POOL_A, POOL_B, WETH)).calldata,
          verifiedTrials: [
            { amountIn: amounts[0]!.amountIn, calldataHex: c0.calldata },
            { amountIn: amounts[amounts.length - 1]!.amountIn, calldataHex: cLast.calldata },
          ],
        });
        if (extracted) {
          tmpl = extracted;
          cachedTemplateByRoute.set(routeKey, extracted);
        }
      }
      for (const { amountIn, amountInWeth } of amounts) {
        const plan = makeV4CyclePlan(amountIn, POOL_A, POOL_B, WETH);
        let calldata: string;
        if (tmpl) {
          calldata = applyBotVmV4ParametricPatchesHex(tmpl.templateCalldata, tmpl.patchOffsets16, amountIn);
          sim.seedPrecompiledPlan(plan, calldata);
        } else {
          calldata = sim.compileResolvedPlan(plan).calldata;
        }
        assert.equal(isBotVmV4CompactDynamicScript(calldata), true);
        out.push({
          amountIn,
          amountInWeth,
          executeCalldataHex: calldata,
          profitToken: WETH,
          rotatedEdgeIds: edgeIds,
          maxFlashAmount: 50n * E18,
          plan,
        });
      }
      return out;
    },
    compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => {
      const amt = amountIn ?? amountInWeth;
      materializedAmounts.push(amt);
      const plan = makeV4CyclePlan(amt, POOL_A, POOL_B, WETH);
      const compiled = sim.compileResolvedPlan(plan);
      return {
        executeCalldataHex: compiled.calldata,
        profitToken: WETH,
        rotatedEdgeIds: edgeIds,
        maxFlashAmount: 50n * E18,
        plan,
      };
    },
  };

  const ev = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: compiler,
    simRejectCache: new BlockScanSimRejectCache(),
    coarseGridWeth: fullGrid,
    enableWave2Refine: false,
    builderChannelLowerFirst: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  const report = await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-2seed", amountIn: E18, amountOut: 1000n * E6 }],
  });

  // 1. compileCycleExecutionBatch receives full grid for funding-group safety while reusing templates!
  assert.equal(batchCompileAmountsSeen.length, 1);
  assert.deepEqual(batchCompileAmountsSeen[0], fullGrid);
  assert.equal(mock.r3aCalls.length, 1);
  assert.equal(report.outcome, "profitable_opportunity");
  assert.equal(report.winningWave?.amountInWeth, winnerAmt);
  assert.ok((report.diagnostics?.templateReuses ?? 0) >= 6, "template reuses must be tracked");
  // P1-2: True native Rust R3a timing, trialsRun, and l2MdbxReads surfaced on timingsMs & diagnostics!
  assert.ok(
    typeof report.timingsMs.round3aLocalExecMs === "number" && report.timingsMs.round3aLocalExecMs >= 0.7,
    `expected round3aLocalExecMs >= 0.7, got ${report.timingsMs.round3aLocalExecMs}`,
  );
  assert.equal(report.timingsMs.round3aTrialsRun, 6);
  assert.equal(report.timingsMs.round3aL2Reads, 7, "6 R3a L2 reads + 1 standalone gas L2 read");
  assert.equal(report.diagnostics?.round3aLocalExecMs, report.timingsMs.round3aLocalExecMs);
  assert.equal(report.diagnostics?.round3aTrialsRun, 6);
  assert.equal(report.diagnostics?.round3aL2Reads, 7);

  // Frame 2 with identical cycle hits both compiler template cache and simulator parametricCycleItemCache -> 0 new actualCompiles!
  materializedAmounts.length = 0;
  const rep2 = await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 2,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-2seed", amountIn: E18, amountOut: 1000n * E6 }],
  });
  assert.equal(rep2.diagnostics?.actualCompiles, 0, "warm frame 2 must perform 0 actual compilePlan calls");
  assert.deepEqual(materializedAmounts, [], "warm frame 2 must not re-materialize probeB");

  // Direct simulateParametricCycles 2-seed API (`coarsePlans.length === 2` + `fullCoarseAmounts` length 6):
  const directMat: bigint[] = [];
  const seedPlans = [makeV4CyclePlan(fullGrid[0]!, POOL_C, POOL_B, WETH), makeV4CyclePlan(fullGrid[1]!, POOL_C, POOL_B, WETH)];
  const [directOut] = await sim.simulateParametricCycles(
    [
      {
        profitToken: WETH,
        maxAmountIn: 50n * E18,
        fineCount: 0,
        coarsePlans: seedPlans,
        fullCoarseAmounts: fullGrid,
        materializePlanAtAmount: (amt) => {
          directMat.push(amt);
          return { plan: makeV4CyclePlan(amt, POOL_C, POOL_B, WETH), meta: { amount: amt } };
        },
      },
    ],
    makeCtx(),
  );
  assert.equal(directOut!.bestAmount, winnerAmt);
  assert.ok(directMat.includes(winnerAmt), "2-seed API must lazily materialize winning grid[3]");
  assert.equal(directMat.includes(fullGrid[2]!), false, "2-seed API must NOT materialize grid[2]");
  assert.equal(directMat.includes(fullGrid[4]!), false, "2-seed API must NOT materialize grid[4]");
  assert.equal(directMat.includes(fullGrid[5]!), false, "2-seed API must NOT materialize grid[5]");
});

test("4(b). Non-parametric cycle in 2-seed mode lazily materializes ALL 6 plans on upfrontFallbackQueue", async () => {
  const fullGrid = [
    10_000_000_000_000_000n,
    50_000_000_000_000_000n,
    250_000_000_000_000_000n,
    1_000_000_000_000_000_000n,
    5_000_000_000_000_000_000n,
    20_000_000_000_000_000_000n,
  ];
  const countSolverBatchItems = (dataHex: string): number => {
    const buf = Buffer.from(dataHex.slice(2), "hex");
    let off = 4;
    let count = 0;
    while (off + 96 <= buf.length) {
      const len = Number(buf.readBigUInt64BE(off + 88));
      off += 96 + len;
      count++;
    }
    return count;
  };
  let seenBatchItemCursor = 0;
  const spy = await startSpyRpcServer((req) => {
    assert.equal(req.method, "eth_simulateV1");
    const simReq = req.params[0] as { blockStateCalls: Array<{ calls: Array<{ data: string }> }> };
    const calls = simReq.blockStateCalls[0]!.calls;
    return makeCheckedSimBlock(
      req.params,
      calls.map((c) => {
        const n = countSolverBatchItems(c.data);
        const items = Array.from({ length: n }, () => {
          const idx = seenBatchItemCursor++;
          return {
            status: "success" as const,
            gasUsed: 40_000n,
            preBalance: 0n,
            postBalance: idx === 3 ? 50_000_000_000_000_000n : 0n,
          };
        });
        return {
          status: "0x1",
          gasUsed: "0x100000",
          returnData: encodeMockSolverBatchReturnData(items),
        };
      }),
    );
  });

  try {
    const sim = new EthSimulateV1Simulator(spy.url, EXECUTOR, OWNER, V4_CODE, true, undefined, {
      mdbxBridge: null,
      solverBatchProbe: true,
      v4DynamicOpcodes: true,
      solverBatchItemsPerCall: 4,
      solverBatchCallsPerSim: 2,
    });

    const materialized: bigint[] = [];
    // Make seed[0] and seed[1] use DIFFERENT pools so extractBotVmV4ParametricTemplate fails closed
    // and forces the cycle into upfrontFallbackQueue!
    const seed0 = makeV4CyclePlan(fullGrid[0]!, POOL_A, POOL_B, WETH);
    const seed1 = makeV4CyclePlan(fullGrid[1]!, POOL_C, POOL_B, WETH);
    const req: ParametricCycleSimulationRequest<{ amount: bigint }> = {
      profitToken: WETH,
      maxAmountIn: 50n * E18,
      fineCount: 0,
      coarsePlans: [seed0, seed1],
      fullCoarseAmounts: fullGrid,
      coarseMetaByAmount: new Map([
        [fullGrid[0]!, { amount: fullGrid[0]! }],
        [fullGrid[1]!, { amount: fullGrid[1]! }],
      ]),
      materializePlanAtAmount: (amt) => {
        materialized.push(amt);
        return { plan: makeV4CyclePlan(amt, POOL_A, POOL_B, WETH), meta: { amount: amt } };
      },
    };

    const [outcome] = await sim.simulateParametricCycles([req], makeCtx());
    assert.ok(outcome);
    // All missing grid[2..5] must have been lazily materialized for upfrontFallbackQueue!
    for (const amt of fullGrid.slice(2)) {
      assert.ok(materialized.includes(amt), `upfrontFallbackQueue must lazily materialize missing amount ${amt}`);
    }
    assert.equal(outcome.trialsRun, 6, "upfrontFallbackQueue must simulate all 6 coarse plans losslessly");
    assert.equal(outcome.bestAmount, fullGrid[3]!, "winner at lazily materialized grid[3] must be returned");
    assert.equal(outcome.bestMeta?.amount, fullGrid[3]!);
  } finally {
    await spy.close();
  }
});

test("4(c). P0-1 & P0-4: Two-stage seats stay 28 (cap 32), enum maxCandidates decoupled at 112 (cap 256), and strictEnumDeadline=true on State-Stream", async () => {
  const head = makeHead(26_701_040, "0x" + "11".repeat(32));
  const graph = createOverlayGraph();
  const totalCycles = 35;
  const rows: Array<{ edge: TokenEdge; amountIn?: bigint; amountOut?: bigint }> = [];
  const quotes: BackrunPostVictimEdgeQuote[] = [];
  for (let i = 1; i <= totalCycles; i++) {
    const tokMid = mkAddr(0x7000 + i);
    const prop = makeEdge(`prop-seat-${i}`, mkAddr(0x6000 + i), WETH, tokMid);
    const base = makeEdge(`base-seat-${i}`, mkAddr(0x6100 + i), tokMid, WETH);
    rows.push({ edge: prop });
    rows.push({
      edge: base,
      amountIn: 1000n * E6,
      amountOut: (E18 * (10_500n - BigInt(i) * 5n)) / 10_000n,
    });
    quotes.push({ edgeId: `prop-seat-${i}`, amountIn: E18, amountOut: 1000n * E6 });
  }
  applyEdgesToGraph(graph, head, rows);

  const observedEnumOpts: Array<{ readonly maxCandidates?: number; readonly strictDeadline?: boolean }> = [];
  const origEnumAsync = graph.enumerateWithPostVictimOverlayAsync.bind(graph);
  graph.enumerateWithPostVictimOverlayAsync = async (q, opts) => {
    observedEnumOpts.push({
      maxCandidates: opts?.maxCandidates,
      strictDeadline: opts?.strictDeadline,
    });
    return origEnumAsync(q, opts);
  };

  const countSelected = async (opts: {
    readonly stateStreamTwoStageMaxCyclesToEvaluate?: number;
    readonly stateStreamEnumMaxCandidates?: number;
    readonly envMax?: string;
    readonly envEnumMax?: string;
  }): Promise<number> => {
    const prev = process.env.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES;
    const prevEnum = process.env.SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES;
    try {
      if (opts.envMax === undefined) delete process.env.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES;
      else process.env.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES = opts.envMax;
      if (opts.envEnumMax === undefined) delete process.env.SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES;
      else process.env.SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES = opts.envEnumMax;
      const seen = new Set<string>();
      const validExec = buildExecuteCalldata(new Uint8Array([0x00]));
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
            isTwoStageMdbxR3aActive: () => true,
            simulateBatch: async (plans: readonly ResolvedPlan[]) =>
              plans.map((p): EthSimulateV1SimulationResult => {
                seen.add(p.templateName);
                return {
                  success: false,
                  profitToken: WETH,
                  grossProfit: 0n,
                  gasUsed: 0n,
                  netProfit: 0n,
                  calldata: validExec,
                  scriptHex: "0x00",
                  revertReason: "reverted",
                  failure: { kind: "revert", code: "TRANSACTION_REVERTED", cause: new Error("reverted") },
                };
              }),
          } as unknown as BackrunRouteCompiler["simulator"],
          resolveCycleFlashRotations: (edgeIds) => [
            { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
          ],
          compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => ({
            executeCalldataHex: validExec,
            profitToken: WETH,
            rotatedEdgeIds: edgeIds,
            plan: {
              root: {
                adapterId: "runtime-amount-flow",
                target: EXECUTOR,
                tokenIn: WETH,
                tokenOut: WETH,
                amount: amountIn ?? amountInWeth,
                params: {},
                children: [],
              },
              flashAmount: amountIn ?? amountInWeth,
              profitToken: WETH,
              netProfit: 0n,
              templateName: edgeIds.join("->"),
            },
          }),
        },
        simRejectCache: new BlockScanSimRejectCache(),
        coarseGridWeth: [10_000_000_000_000_000n],
        enableWave2Refine: false,
        ...(opts.stateStreamTwoStageMaxCyclesToEvaluate !== undefined
          ? { stateStreamTwoStageMaxCyclesToEvaluate: opts.stateStreamTwoStageMaxCyclesToEvaluate }
          : {}),
        ...(opts.stateStreamEnumMaxCandidates !== undefined
          ? { stateStreamEnumMaxCandidates: opts.stateStreamEnumMaxCandidates }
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
      return seen.size;
    } finally {
      if (prev === undefined) delete process.env.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES;
      else process.env.SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES = prev;
      if (prevEnum === undefined) delete process.env.SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES;
      else process.env.SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES = prevEnum;
    }
  };

  // Default: 28 seats (cap 32), decoupled enum maxCandidates=112 (cap 256), strictDeadline=true
  assert.equal(await countSelected({}), 28, "default two-stage seat count must stay 28");
  assert.equal(observedEnumOpts.at(-1)?.maxCandidates, 112, "enum maxCandidates must default to decoupled 112");
  assert.equal(observedEnumOpts.at(-1)?.strictDeadline, true, "State-Stream must pass strictDeadline: true");

  // Clamped seats (cap 32) still keeps enum maxCandidates decoupled at 112 (NOT 32*4=128!)
  assert.equal(
    await countSelected({ stateStreamTwoStageMaxCyclesToEvaluate: 99 }),
    32,
    "two-stage seat count must clamp at 32",
  );
  assert.equal(
    observedEnumOpts.at(-1)?.maxCandidates,
    112,
    "expanding seats to 32 must NOT inflate enum maxCandidates to 128",
  );

  // Env overrides for both seat count (cap 32) and enum candidate cap (cap 256)
  assert.equal(
    await countSelected({ envMax: "20", envEnumMax: "60" }),
    20,
    "SEARCHER_STATE_STREAM_TWO_STAGE_MAX_CYCLES override must work up to 32",
  );
  assert.equal(
    observedEnumOpts.at(-1)?.maxCandidates,
    60,
    "SEARCHER_STATE_STREAM_ENUM_MAX_CANDIDATES override must apply cleanly",
  );
  await countSelected({ stateStreamEnumMaxCandidates: 999 });
  assert.equal(
    observedEnumOpts.at(-1)?.maxCandidates,
    256,
    "stateStreamEnumMaxCandidates must clamp at cap 256",
  );
});

test("5. R2 skips prepareEdges when all targetSlice edges are fast-ready and prepares only cold edges otherwise", async () => {
  const head = makeHead(26_701_050, "0x" + "22".repeat(32));
  const graph = createOverlayGraph();
  const e1 = makeEdge("edge-warm-1", POOL_A, WETH, USDC);
  const e2 = makeEdge("edge-warm-2", POOL_B, WETH, USDC);
  const e3 = makeEdge("edge-cold-3", POOL_C, WETH, USDC);
  applyEdgesToGraph(graph, head, [{ edge: e1 }, { edge: e2 }, { edge: e3 }]);

  const runCase = async (opts: {
    readonly isEdgeFastReady?: (eid: string) => boolean;
    readonly pricedEdgeIds: readonly string[];
  }): Promise<string[][]> => {
    const prepareCalls: string[][] = [];
    const ev = new VictimOverlayEvaluator({
      rpc: dummyRpc,
      graph,
      classifyVictimLogs: dummyClassify,
      standingMarkerPath: "/nonexistent-standing-marker",
      routeCompiler: {
        executorAddress: EXECUTOR,
        ownerAddress: OWNER,
        ...(opts.isEdgeFastReady ? { isEdgeFastReady: opts.isEdgeFastReady } : {}),
        prepareEdges: async (eids) => {
          prepareCalls.push([...eids]);
        },
        compileStartupPrefixInput: () => ({ amount: E18, legs: [] }),
        simulator: {
          simulateStartupPrefixBatch: async (inputs: readonly StartupPrefixInput[]) =>
            inputs.map(() => ({
              kind: "revert" as const,
              returnData: "0x",
              gasUsed: 0n,
              targetBlock: head.number + 1,
              scriptHash: "0x" + "00".repeat(32),
              inputFundingMode: "native-prefix" as const,
              receipts: [],
            })),
        } as unknown as BackrunRouteCompiler["simulator"],
        compileCycleExecution: () => null,
      },
      simRejectCache: new BlockScanSimRejectCache(),
      getOwnerAvailableEthWei: () => 5n * E18,
    });
    await ev.evaluateStateOverride({
      streamName: "bombora",
      snapshotSeq: 1,
      head,
      stateDiff: feederStateDiff,
      pricedEdgeIds: opts.pricedEdgeIds,
    });
    return prepareCalls;
  };

  // All edges warm -> prepareEdges MUST NOT be called!
  const warmCalls = await runCase({
    isEdgeFastReady: () => true,
    pricedEdgeIds: ["edge-warm-1", "edge-warm-2"],
  });
  assert.deepEqual(warmCalls, [], "prepareEdges must be completely skipped when all targetSlice edges are fast-ready");

  // Mixed warm + cold -> prepareEdges MUST be called ONLY with the cold edge!
  const mixedCalls = await runCase({
    isEdgeFastReady: (eid) => eid !== "edge-cold-3",
    pricedEdgeIds: ["edge-warm-1", "edge-warm-2", "edge-cold-3"],
  });
  assert.deepEqual(mixedCalls, [["edge-cold-3"]], "prepareEdges must receive ONLY cold edges");

  // Absent isEdgeFastReady -> preserves full targetSlice call
  const absentCalls = await runCase({
    pricedEdgeIds: ["edge-warm-1", "edge-warm-2"],
  });
  assert.deepEqual(absentCalls, [["edge-warm-1", "edge-warm-2"]]);
});

test("6. blockscan-startup-node-simulation coalesces 128-item MDBX bulk envelopes with cap-2 concurrency and preserves bisection & fallback", async () => {
  const executor = "0x1111111111111111111111111111111111111111";
  const txOrigin = "0x2222222222222222222222222222222222222222";
  const blockHash = "0x" + "dd".repeat(32);
  const header: BlockScanObservedHeader = {
    number: 26_701_200,
    hash: blockHash,
    parentHash: "0x" + "ee".repeat(32),
    timestamp: 1_798_120_000,
    baseFeePerGas: 1_000_000_000n,
    gasLimit: 60_000_000n,
    gasUsed: 15_000_000n,
    transactionHashes: [],
  };
  const source = { number: header.number, hash: blockHash, generation: 1 };

  const origAvail = EthSimulateV1Simulator.prototype.isMdbxDirectPricingAvailable;
  const origBatch = EthSimulateV1Simulator.prototype.simulateStartupPrefixBatch;
  const origSingle = EthSimulateV1Simulator.prototype.simulateStartupPrefix;
  let mdbxAvail = true;
  let inFlight = 0;
  let maxInFlight = 0;
  let poisonAmount: bigint | null = null;
  const observedSizes: number[] = [];

  EthSimulateV1Simulator.prototype.isMdbxDirectPricingAvailable = function () {
    return mdbxAvail;
  };
  EthSimulateV1Simulator.prototype.simulateStartupPrefixBatch = async function (inputs) {
    observedSizes.push(inputs.length);
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      await new Promise((r) => setTimeout(r, 10));
      if (poisonAmount !== null && inputs.some((x) => x.amount === poisonAmount)) {
        throw new Error("stale_tip or simulated poison failure");
      }
      return inputs.map((x) => ({
        kind: "success" as const,
        returnData: "0x01",
        gasUsed: 40_000n,
        targetBlock: header.number + 1,
        scriptHash: `0x${x.amount.toString(16).padStart(64, "0")}`,
        inputFundingMode: "native-prefix" as const,
        receipts: [],
      }));
    } finally {
      inFlight--;
    }
  };
  EthSimulateV1Simulator.prototype.simulateStartupPrefix = async function (inp) {
    if (poisonAmount !== null && inp.amount === poisonAmount) {
      throw new Error("poison single item");
    }
    return {
      kind: "success" as const,
      returnData: "0x01",
      gasUsed: 40_000n,
      targetBlock: header.number + 1,
      scriptHash: `0x${inp.amount.toString(16).padStart(64, "0")}`,
      inputFundingMode: "native-prefix" as const,
      receipts: [],
    };
  };

  try {
    const scheduler = new RethTransportScheduler({ capacity: 32, producerReserved: 16 });
    const nodeSim = createStartupNodeSimulation({
      rpcUrl: "http://127.0.0.1:8545",
      chainId: 1n,
      executor,
      transactionOrigin: txOrigin,
      scheduler,
      getVerifiedHeader: () => header,
    });
    const ac = new AbortController();

    // (a) 512 cold-start probes with MDBX available -> 4 bulk envelopes of 128 items, concurrency capped at 2!
    const bulkResults = await Promise.all(
      Array.from({ length: 512 }, (_, i) =>
        nodeSim({
          source,
          control: { signal: ac.signal, deadlineAtMs: Date.now() + 15_000 },
          callerAuthority: { executor, transactionOrigin: txOrigin },
          amount: BigInt(1000 + i),
          legs: [{ tokenIn: executor, tokenOut: txOrigin, program: "0x05" }],
          maxInputPathHops: 1,
        }),
      ),
    );
    assert.equal(bulkResults.length, 512);
    assert.ok(bulkResults.every((r) => r.kind === "success"));
    assert.deepEqual(
      observedSizes,
      [128, 128, 128, 128],
      "MDBX direct bulk mode must coalesce 512 items into 4x 128-item envelopes",
    );
    assert.equal(maxInFlight, 2, "concurrent bulk MDBX envelopes must be strictly capped at 2");

    // (b) each-block lane is NOT bulk-coalesced to 128
    observedSizes.length = 0;
    const eachBlockRes = await Promise.all(
      Array.from({ length: 32 }, (_, i) =>
        nodeSim({
          source,
          lane: "each-block",
          control: { signal: ac.signal, deadlineAtMs: Date.now() + 15_000 },
          callerAuthority: { executor, transactionOrigin: txOrigin },
          amount: BigInt(2000 + i),
          legs: [{ tokenIn: executor, tokenOut: txOrigin, program: "0x05" }],
          maxInputPathHops: 1,
        }),
      ),
    );
    assert.equal(eachBlockRes.length, 32);
    assert.deepEqual(observedSizes, [16, 16], "each-block lane must keep smaller 16-item envelopes");

    // (c) Bisection on error inside a 128-item MDBX bulk envelope never deadlocks under cap-2 concurrency!
    observedSizes.length = 0;
    poisonAmount = 3077n;
    const bisectSettled = await Promise.allSettled(
      Array.from({ length: 128 }, (_, i) =>
        nodeSim({
          source,
          control: { signal: ac.signal, deadlineAtMs: Date.now() + 15_000 },
          callerAuthority: { executor, transactionOrigin: txOrigin },
          amount: BigInt(3000 + i),
          legs: [{ tokenIn: executor, tokenOut: txOrigin, program: "0x05" }],
          maxInputPathHops: 1,
        }),
      ),
    );
    const okCount = bisectSettled.filter((r) => r.status === "fulfilled").length;
    const failIndices = bisectSettled
      .map((r, i) => (r.status === "rejected" ? i : -1))
      .filter((i) => i >= 0);
    assert.equal(okCount, 127, "all 127 innocent peers must succeed after bulk bisection");
    assert.deepEqual(failIndices, [77], "only the single poison item must reject");
    assert.ok(observedSizes.includes(128) && observedSizes.includes(64), `expected 128->64 bisection, saw ${observedSizes}`);

    // (d) Fail-closed fallback when MDBX is NOT available -> reverts to standard loopback chunking (20/call)
    poisonAmount = null;
    mdbxAvail = false;
    observedSizes.length = 0;
    const fallbackRes = await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        nodeSim({
          source,
          steadyState: true,
          control: { signal: ac.signal, deadlineAtMs: Date.now() + 15_000 },
          callerAuthority: { executor, transactionOrigin: txOrigin },
          amount: BigInt(4000 + i),
          legs: [{ tokenIn: executor, tokenOut: txOrigin, program: "0x05" }],
          maxInputPathHops: 1,
        }),
      ),
    );
    assert.equal(fallbackRes.length, 60);
    assert.ok(fallbackRes.every((r) => r.kind === "success"));
    assert.deepEqual(
      observedSizes.sort((a, b) => a - b),
      [30, 30],
      "when MDBX is unavailable, standard loopback steady-state chunking (not 128-item bulk) must apply",
    );
  } finally {
    EthSimulateV1Simulator.prototype.isMdbxDirectPricingAvailable = origAvail;
    EthSimulateV1Simulator.prototype.simulateStartupPrefixBatch = origBatch;
    EthSimulateV1Simulator.prototype.simulateStartupPrefix = origSingle;
  }
});

test("7. P0-2: Hard deadline/abort checkpoints build 0 R3a plans after post-Enum expiry and preserve R2 cache commits", async () => {
  const head = makeHead(26_701_300, "0x" + "55".repeat(32));
  const graph = createOverlayGraph();
  const propEdge = makeEdge("prop-exp", POOL_A, WETH, USDC);
  const baseEdge = makeEdge("base-exp", POOL_B, USDC, WETH);
  applyEdgesToGraph(graph, head, [
    { edge: propEdge },
    { edge: baseEdge, amountIn: 1000n * E6, amountOut: (E18 * 10_800n) / 10_000n },
  ]);

  const origEnumAsync = graph.enumerateWithPostVictimOverlayAsync.bind(graph);
  let enumCalled = 0;
  graph.enumerateWithPostVictimOverlayAsync = async (q, opts) => {
    enumCalled++;
    const res = await origEnumAsync(q, opts);
    // Simulate wall-clock deadline expiring during Enum (after R2 already committed)!
    await new Promise((r) => setTimeout(r, 40));
    return res;
  };

  let prepareEdgesCalls = 0;
  let compileBatchCalls = 0;
  let compileSingleCalls = 0;
  let simCalls = 0;
  let r2MeasuredCommitted = false;

  const ev = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    evalBudgetMs: 25,
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      isEdgeFastReady: () => true,
      prepareEdges: async () => {
        prepareEdgesCalls++;
      },
      compileStartupPrefixInput: () => ({ amount: E18, legs: [] }),
      simulator: {
        isTwoStageMdbxR3aActive: () => true,
        simulateStartupPrefixBatch: async () => [
          {
            kind: "success" as const,
            returnData: "0x",
            gasUsed: 50_000n,
            targetBlock: head.number + 1,
            scriptHash: "0x" + "00".repeat(32),
            inputFundingMode: "native-prefix" as const,
            receipts: [{ hop: 0, amountIn: E18, amountSpent: E18, amountOut: 1000n * E6 }],
          },
        ],
        simulateParametricCycles: async () => {
          simCalls++;
          return [];
        },
        simulateBatch: async () => {
          simCalls++;
          return [];
        },
      } as unknown as BackrunRouteCompiler["simulator"],
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecutionBatch: () => {
        compileBatchCalls++;
        return [];
      },
      compileCycleExecution: () => {
        compileSingleCalls++;
        return null;
      },
    },
    simRejectCache: new BlockScanSimRejectCache(),
    coarseGridWeth: [10_000_000_000_000_000n, 50_000_000_000_000_000n, 250_000_000_000_000_000n],
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  const report = await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 99,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: ["prop-exp"],
    onRound2Measured: () => {
      r2MeasuredCommitted = true;
    },
  });

  assert.equal(enumCalled, 1, "Enum must have run");
  assert.equal(r2MeasuredCommitted, true, "already-committed R2 cache measurements must be preserved on post-Enum expiry");
  assert.equal(report.outcome, "deadline_or_aborted");
  assert.equal(compileBatchCalls, 0, "post-Enum expired deadline MUST build 0 R3a plans via compileCycleExecutionBatch");
  assert.equal(compileSingleCalls, 0, "post-Enum expired deadline MUST build 0 R3a plans via compileCycleExecution");
  assert.equal(prepareEdgesCalls, 0, "post-Enum expired deadline MUST skip R3a prepareEdges");
  assert.equal(simCalls, 0, "post-Enum expired deadline MUST dispatch 0 R3a simulations");
  // Also verify Checkpoint (c) mid-loop expiry & Checkpoint (e) inside simulateParametricCycles:
  const sim = new EthSimulateV1Simulator("http://127.0.0.1:1", EXECUTOR, OWNER, V4_CODE, true, undefined, {
    solverBatchProbe: true,
    v4DynamicOpcodes: true,
    mdbxBridge: null,
  });
  const midAbort = new AbortController();
  let matCallsAfterAbort = 0;
  const req1: ParametricCycleSimulationRequest<unknown> = {
    profitToken: WETH,
    maxAmountIn: 10n * E18,
    fineCount: 0,
    coarsePlans: [makeV4CyclePlan(E18 / 10n, POOL_A, POOL_B), makeV4CyclePlan(E18, POOL_A, POOL_B)],
    materializePlanAtAmount: (amt) => {
      // Abort during cycle 0 template extraction -> cycle 1 must NEVER be compiled or extracted!
      midAbort.abort(new Error("mid-prepare abort"));
      return { plan: makeV4CyclePlan(amt, POOL_A, POOL_B) };
    },
  };
  const req2: ParametricCycleSimulationRequest<unknown> = {
    profitToken: WETH,
    maxAmountIn: 10n * E18,
    fineCount: 0,
    coarsePlans: [makeV4CyclePlan(E18 / 10n, POOL_C, POOL_B), makeV4CyclePlan(E18, POOL_C, POOL_B)],
    materializePlanAtAmount: (amt) => {
      matCallsAfterAbort++;
      return { plan: makeV4CyclePlan(amt, POOL_C, POOL_B) };
    },
  };
  await assert.rejects(
    sim.simulateParametricCycles([req1, req2], makeCtx({ signal: midAbort.signal })),
    /signal aborted/i,
  );
  assert.equal(matCallsAfterAbort, 0, "simulateParametricCycles must abort before compiling subsequent cycles");
  void r2MeasuredCommitted;
});
