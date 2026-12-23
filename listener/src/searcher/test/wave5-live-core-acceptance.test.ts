import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { AbiCoder, concat, keccak256, toUtf8Bytes } from "ethers";
import "../../adapters/index.js";
import { balancerFlashAdapter } from "../../adapters/balancer-flash.js";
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
import { BlockScanSimRejectCache } from "../blockscan-sim-reject-cache.js";
import { BackrunOverlayGraph, type NativeJointGraphSession } from "../backrun/backrun-overlay-graph.js";
import { BackrunRouteCompilerImpl } from "../backrun/backrun-route-compiler.js";
import type { BackrunBlockHeader, BackrunPostVictimEdgeQuote } from "../backrun/types.js";
import {
  conservativeStandaloneGasFromBatch,
  VictimOverlayEvaluator,
  type BackrunRouteCompiler,
} from "../backrun/victim-evaluator.js";
import { verifyRustEnumerationArtifact } from "../detector/blockscan-rust-artifact.js";
import type { TokenEdge } from "../planner/token-graph.js";
import {
  EthSimulateV1Simulator,
  type EthSimulateV1Context,
  type ParametricCycleSimulationRequest,
} from "../simulator/eth-simulate-v1.js";
import {
  decodeMdbxR3aRespBin,
  encodeMdbxR3aRespBin,
  MDBX_R3A_TRIAL_NOT_RUN,
  type MdbxWireR3aCycleInput,
  type MdbxWireR3aResp,
} from "../simulator/hot-wire-codec.js";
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
import type { SanitizedStateDiffOverrides } from "../simulator/state-diff-override.js";
import type { ResolvedPlan } from "../solver/solver.js";

// Ensure flash adapters are registered safely (ignore if already registered by adapters/index.js)
for (const entry of [
  {
    ...morphoFlashAdapter,
    descriptor: {
      adapterId: "morpho-flash",
      lineage: "erc20-infra",
      edgeKind: null,
      action: "guard" as const,
      canSendValue: false,
      leavesStandingPositionDefault: false,
    },
  },
  {
    ...balancerFlashAdapter,
    descriptor: {
      adapterId: "balancer-flash",
      lineage: "erc20-infra",
      edgeKind: null,
      action: "guard" as const,
      canSendValue: false,
      leavesStandingPositionDefault: false,
    },
  },
]) {
  try {
    register(entry as never);
  } catch {
    /* already registered */
  }
}

const ABI = AbiCoder.defaultAbiCoder();
const OWNER = "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c";
const EXECUTOR = "0x4aF9495C4aC24c5CD3b0C90611550a1996415BCe";
const WETH = ADDR.WETH;
const USDC = ADDR.USDC;
const FEEDER_ADDR = "0xe844701934d9c6085b292e428f41b911cc0b3872";
const FEE_RECIPIENT = "0x6666666666666666666666666666666666666666";
const E18 = 10n ** 18n;
const E6 = 10n ** 6n;
const V4_CODE = loadBotVmV4RuntimeCode(OWNER);

const SOLVER_BATCH_MAGIC = 0xba7c1001n;
const SOLVER_PARAMETRIC_MAGIC = 0xba7c2001n;
const BALANCE_TAG = keccak256(toUtf8Bytes("mev.static-balance-observer.result.v3"));

const word = (n: bigint): string => `0x${n.toString(16).padStart(64, "0")}`;
const wordRaw = (n: bigint): string => n.toString(16).padStart(64, "0");
const hex = (n: bigint | number): string => `0x${n.toString(16)}`;
const mkAddr = (n: number): string => `0x${n.toString(16).padStart(40, "0")}`;

const COARSE_GRID_6 = [
  10_000_000_000_000_000n,
  50_000_000_000_000_000n,
  250_000_000_000_000_000n,
  1_000_000_000_000_000_000n,
  5_000_000_000_000_000_000n,
  20_000_000_000_000_000_000n,
] as const;

const HEADER: BlockScanObservedHeader = {
  number: 26_705_000,
  hash: "0x" + "aa".repeat(32),
  parentHash: "0x" + "bb".repeat(32),
  timestamp: 1_798_500_000,
  baseFeePerGas: 1_000_000_000n,
  gasUsed: 15_000_000n,
  gasLimit: 60_000_000n,
  transactionHashes: [],
};
const SOURCE = { number: HEADER.number, hash: HEADER.hash, generation: 15 };

const feederStateDiff: SanitizedStateDiffOverrides = Object.freeze({
  [FEEDER_ADDR]: Object.freeze({
    [word(1n)]: word(77n),
  }),
});

function makeSwapProgram(pool: string): string {
  const calldataTemplate = concat(["0x12345678", ABI.encode(["uint256"], [0n])]);
  return bytesToHex(
    new RuntimeAmountProgram()
      .call(pool, calldataTemplate, { patches: [{ offset: 4, reg: 0 }] })
      .bytes(),
  );
}

function makeMorphoV4Plan(amount: bigint, poolA: string, poolB: string, label: string): ResolvedPlan {
  const runtimeLegs = [
    { tokenIn: WETH, tokenOut: USDC, program: makeSwapProgram(poolA) },
    { tokenIn: USDC, tokenOut: WETH, program: makeSwapProgram(poolB) },
  ];
  return {
    root: {
      adapterId: "morpho-flash",
      target: ADDR.MORPHO,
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
    templateName: `morpho:${label}`,
  };
}

const BALANCER_VAULT = "0xBA12222222228d8Ba445958a75a0704d566BF2C8";

function makeBalancerV4Plan(amount: bigint, poolA: string, poolB: string, label: string): ResolvedPlan {
  const runtimeLegs = [
    { tokenIn: WETH, tokenOut: USDC, program: makeSwapProgram(poolA) },
    { tokenIn: USDC, tokenOut: WETH, program: makeSwapProgram(poolB) },
  ];
  return {
    root: {
      adapterId: "balancer-flash",
      target: BALANCER_VAULT,
      tokenIn: WETH,
      tokenOut: WETH,
      amount,
      params: { tokens: [WETH], amounts: [amount] },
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
    templateName: `balancer:${label}`,
  };
}

function makeSpecialLegacyPlan(amount: bigint, label: string): ResolvedPlan {
  return {
    root: {
      adapterId: "erc20-transfer",
      target: WETH,
      tokenIn: WETH,
      tokenOut: WETH,
      amount,
      params: { to: OWNER },
      children: [],
    },
    netProfit: 0n,
    profitToken: WETH,
    flashAmount: amount,
    templateName: `legacy-special:${label}`,
  };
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

const makeEdge = (id: string, pool: string, tokenIn: string, tokenOut: string): TokenEdge => ({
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

function applyEdgesToGraph(
  graph: BackrunOverlayGraph,
  head: BackrunBlockHeader,
  rows: ReadonlyArray<{ readonly edge: TokenEdge; readonly amountIn?: bigint; readonly amountOut?: bigint }>,
): void {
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
}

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

interface SpyRpcReq {
  readonly id: number;
  readonly method: string;
  readonly params: unknown[];
}

async function startSpyRpcServer(
  handler: (req: SpyRpcReq) => Promise<unknown> | unknown,
): Promise<{ readonly url: string; readonly calls: SpyRpcReq[]; close(): Promise<void> }> {
  const calls: SpyRpcReq[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as SpyRpcReq | SpyRpcReq[];
      const handleOne = async (r: SpyRpcReq) => {
        calls.push(r);
        try {
          return { jsonrpc: "2.0", id: r.id, result: await handler(r) };
        } catch (err) {
          return {
            jsonrpc: "2.0",
            id: r.id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          };
        }
      };
      const body = Array.isArray(parsed)
        ? await Promise.all(parsed.map(handleOne))
        : await handleOne(parsed);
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

function makeCheckedSimBlock(params: unknown[], callResults: unknown[], parentHash = HEADER.hash) {
  const req0 = params[0] as { blockStateCalls: Array<{ blockOverrides: Record<string, string> }> };
  const ov = req0.blockStateCalls[0]!.blockOverrides;
  return [
    {
      number: ov.number,
      hash: "0x" + "cc".repeat(32),
      parentHash,
      timestamp: ov.time,
      gasLimit: ov.gasLimit,
      baseFeePerGas: ov.baseFeePerGas,
      calls: callResults,
    },
  ];
}

function encodeMockSolverBatchReturnData(
  items: ReadonlyArray<
    | { readonly status: "success"; readonly gasUsed: bigint; readonly preBalance: bigint; readonly postBalance: bigint }
    | { readonly status: "revert"; readonly gasUsed: bigint; readonly preBalance: bigint; readonly returnData: string }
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
    } else {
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
    }
  }
  return `0x${out}`;
}

function encodeMockSolverParametricReturnData(
  items: ReadonlyArray<{
    readonly status: "success" | "revert";
    readonly bestAmount: bigint;
    readonly gasUsed: bigint;
    readonly preBalance: bigint;
    readonly postBalance: bigint;
    readonly trialsRun: number;
    readonly seedStatus: "success" | "revert";
    readonly fineProbes?: readonly bigint[];
    readonly xVertex?: bigint | null;
  }>,
): string {
  let out = wordRaw(BigInt(items.length));
  for (const it of items) {
    const fine = it.fineProbes ?? [];
    out +=
      wordRaw(SOLVER_PARAMETRIC_MAGIC) +
      wordRaw(it.status === "success" ? 1n : 0n) +
      wordRaw(it.bestAmount) +
      wordRaw(it.gasUsed) +
      wordRaw(it.preBalance) +
      wordRaw(it.postBalance) +
      wordRaw(BigInt(it.trialsRun)) +
      wordRaw(it.seedStatus === "success" ? 1n : 0n) +
      wordRaw(fine[0] ?? 0n) +
      wordRaw(fine[1] ?? 0n) +
      wordRaw(fine[2] ?? 0n) +
      wordRaw(fine[3] ?? 0n) +
      wordRaw(it.xVertex ?? 0n);
  }
  return `0x${out}`;
}

function decodeParametricBatchItems(dataHex: string): Array<{
  readonly coarseAmounts: readonly bigint[];
  readonly templateHex: string;
  readonly patchOffsets: readonly number[];
}> {
  const buf = Buffer.from(dataHex.slice(2), "hex");
  let off = 4;
  const out = [];
  while (off + 224 <= buf.length) {
    // [profitToken:32][gasCap:32][maxAmountIn:32][patchCount:32][coarseCount:32][fineCount:32][templateLen:32]
    const patchCount = Number(buf.readBigUInt64BE(off + 120));
    const coarseCount = Number(buf.readBigUInt64BE(off + 152));
    const templateLen = Number(buf.readBigUInt64BE(off + 216));
    off += 224;
    const patchOffsets: number[] = [];
    for (let p = 0; p < patchCount; p++) {
      patchOffsets.push(Number(buf.readBigUInt64BE(off + 24)));
      off += 32;
    }
    const coarseAmounts: bigint[] = [];
    for (let c = 0; c < coarseCount; c++) {
      coarseAmounts.push(BigInt("0x" + buf.subarray(off, off + 32).toString("hex")));
      off += 32;
    }
    const templateHex = "0x" + buf.subarray(off, off + templateLen).toString("hex");
    off += templateLen;
    out.push({ coarseAmounts, templateHex, patchOffsets });
  }
  return out;
}

function countSolverBatchItems(dataHex: string): number {
  const buf = Buffer.from(dataHex.slice(2), "hex");
  let off = 4;
  let count = 0;
  while (off + 96 <= buf.length) {
    const len = Number(buf.readBigUInt64BE(off + 88));
    off += 96 + len;
    count++;
  }
  return count;
}

function createMockMdbxBridge(opts: {
  readonly available?: boolean;
  readonly onPriceDirtyEdges?: (input: {
    readonly edges: readonly MdbxDirtyEdgeProbeInput[];
    readonly deadlineMsFromNow?: number;
    readonly signal?: AbortSignal;
  }) => Promise<MdbxDirtyEdgeBatchResult> | MdbxDirtyEdgeBatchResult;
  readonly onExecuteR3a?: (input: {
    readonly cycles: readonly MdbxWireR3aCycleInput[];
    readonly twoStage?: MdbxR3aTwoStageConfig;
    readonly maxThreads?: number;
    readonly deadlineMsFromNow?: number;
    readonly signal?: AbortSignal;
    readonly targetEnv: MdbxTargetBlockEnv;
    readonly stateOverrides: readonly MdbxAccountOverride[];
  }) => Promise<MdbxR3aResult> | MdbxR3aResult;
  readonly onExecuteR2?: (input: {
    readonly envelopes: readonly MdbxR2EnvelopeInput[];
    readonly maxThreads?: number;
    readonly deadlineMsFromNow?: number;
    readonly signal?: AbortSignal;
  }) => Promise<MdbxR2Result> | MdbxR2Result;
} = {}) {
  const dirtyCalls: Array<{
    readonly edges: readonly MdbxDirtyEdgeProbeInput[];
    readonly deadlineMsFromNow?: number;
    readonly signal?: AbortSignal;
  }> = [];
  const r3aCalls: Array<{
    readonly cycles: readonly MdbxWireR3aCycleInput[];
    readonly deadlineMsFromNow?: number;
    readonly signal?: AbortSignal;
  }> = [];
  const r2Calls: Array<{
    readonly envelopes: readonly MdbxR2EnvelopeInput[];
    readonly deadlineMsFromNow?: number;
    readonly signal?: AbortSignal;
  }> = [];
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
    async tryPriceDirtyEdgesParallel(input: {
      readonly edges: readonly MdbxDirtyEdgeProbeInput[];
      readonly deadlineMsFromNow?: number;
      readonly signal?: AbortSignal;
    }): Promise<MdbxDirtyEdgeBatchResult> {
      dirtyCalls.push(input);
      if (opts.onPriceDirtyEdges) return opts.onPriceDirtyEdges(input);
      return { kind: "fallback", reason: "mock_unconfigured" };
    },
    async tryExecuteR3aBatch(input: {
      readonly cycles: readonly MdbxWireR3aCycleInput[];
      readonly twoStage?: MdbxR3aTwoStageConfig;
      readonly maxThreads?: number;
      readonly deadlineMsFromNow?: number;
      readonly signal?: AbortSignal;
      readonly targetEnv: MdbxTargetBlockEnv;
      readonly stateOverrides: readonly MdbxAccountOverride[];
    }): Promise<MdbxR3aResult> {
      r3aCalls.push(input);
      if (opts.onExecuteR3a) return opts.onExecuteR3a(input);
      return { kind: "fallback", reason: "mock_unconfigured" };
    },
    async tryExecuteR2Envelopes(input: {
      readonly envelopes: readonly MdbxR2EnvelopeInput[];
      readonly maxThreads?: number;
      readonly deadlineMsFromNow?: number;
      readonly signal?: AbortSignal;
    }): Promise<MdbxR2Result> {
      r2Calls.push(input);
      if (opts.onExecuteR2) return opts.onExecuteR2(input);
      return { kind: "fallback", reason: "mock_unconfigured" };
    },
  } as unknown as RustRevmStateBridge;
  return { bridge, dirtyCalls, r3aCalls, r2Calls };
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

// ============================================================================
// CASE 1: Hard Deadlines, Preemption, Zero Post-Expiry Plans, Fallback Budget Preservation
// ============================================================================
test("Case 1: Expiry before enum/dispatch produces 0 plans & 0 dispatches; fallback strictly preserves remaining deadlineAtMs (never resets)", async () => {
  const head = makeHead(HEADER.number, HEADER.hash);
  const graph = createOverlayGraph();
  const propEdge = makeEdge("prop-c1", mkAddr(0x101), WETH, USDC);
  const baseEdge = makeEdge("base-c1", mkAddr(0x102), USDC, WETH);
  applyEdgesToGraph(graph, head, [
    { edge: propEdge },
    { edge: baseEdge, amountIn: 1000n * E6, amountOut: (E18 * 10_600n) / 10_000n },
  ]);

  // 1(a). Preemption/expiry before enum finishes -> 0 plans, 0 dispatches, enum candidates marked deadline_expired
  const origEnumAsync = graph.enumerateWithPostVictimOverlayAsync.bind(graph);
  const preAbort = new AbortController();
  graph.enumerateWithPostVictimOverlayAsync = async (q, opts) => {
    const res = await origEnumAsync(q, opts);
    preAbort.abort(new Error("preempted by newer frame"));
    return res;
  };
  let compileCalls = 0;
  let dispatchCalls = 0;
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
        simulateParametricCycles: async () => {
          dispatchCalls++;
          return [];
        },
        simulateBatch: async () => {
          dispatchCalls++;
          return [];
        },
      } as unknown as BackrunRouteCompiler["simulator"],
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 20n * E18, maxFlashAmountWeth: 20n * E18 },
      ],
      compileCycleExecutionBatch: () => {
        compileCalls++;
        return [];
      },
      compileCycleExecution: () => {
        compileCalls++;
        return null;
      },
    },
    simRejectCache: new BlockScanSimRejectCache(),
    coarseGridWeth: COARSE_GRID_6,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  const repPreempt = await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "prop-c1", amountIn: E18, amountOut: 1000n * E6 }],
    signal: preAbort.signal,
  });
  assert.equal(repPreempt.outcome, "deadline_or_aborted");
  assert.equal(compileCalls, 0, "preempted frame must compile 0 plans");
  assert.equal(dispatchCalls, 0, "preempted frame must make 0 solver dispatches");
  assert.ok(repPreempt.recordingFacts, "recordingFacts must be populated even on deadline_or_aborted");
  assert.ok(
    repPreempt.recordingFacts!.enumCandidates.every((c) => !c.selected && c.filterReason === "deadline_expired"),
    "all enum candidates after post-enum expiry must record filterReason=deadline_expired",
  );

  // 1(b). MDBX -> HTTP fallback MUST propagate remaining deadlineAtMs (NEVER reset a fresh timeout!)
  let rpcArrivals = 0;
  const slowRpc = await startSpyRpcServer(async (req) => {
    rpcArrivals++;
    // Sleep 120ms so a preserved ~35ms remaining deadline MUST abort it, whereas a reset timeout would succeed!
    await new Promise((r) => setTimeout(r, 120));
    return makeCheckedSimBlock(req.params, [{ status: "0x1", gasUsed: "0x50000", returnData: "0x" }]);
  });

  try {
    // Sub-case (i): MDBX consumes 55ms of a 90ms deadline and returns stale_tip fallback -> HTTP fallback inherits <= 35ms remaining and aborts well before 120ms!
    const mockMdbxSlowFb = createMockMdbxBridge({
      async onExecuteR3a() {
        await new Promise((r) => setTimeout(r, 55));
        return { kind: "fallback", reason: "stale_tip", staleTip: true };
      },
    });
    const sim = new EthSimulateV1Simulator(slowRpc.url, EXECUTOR, OWNER, V4_CODE, true, undefined, {
      solverBatchProbe: true,
      v4DynamicOpcodes: true,
      mdbxBridge: mockMdbxSlowFb.bridge,
    });
    const p0 = makeMorphoV4Plan(COARSE_GRID_6[0]!, mkAddr(0x201), mkAddr(0x202), "fb");
    const p1 = makeMorphoV4Plan(COARSE_GRID_6[1]!, mkAddr(0x201), mkAddr(0x202), "fb");
    sim.compileResolvedPlan(p0);
    sim.compileResolvedPlan(p1);
    const req: ParametricCycleSimulationRequest<unknown> = {
      profitToken: WETH,
      maxAmountIn: 20n * E18,
      fineCount: 0,
      coarsePlans: [p0, p1],
      materializePlanAtAmount: (amt) => ({ plan: makeMorphoV4Plan(amt, mkAddr(0x201), mkAddr(0x202), "fb") }),
    };
    const t0 = Date.now();
    const tightDeadline = t0 + 95;
    await assert.rejects(
      sim.simulateParametricCycles([req], makeCtx({ deadlineAtMs: tightDeadline })),
      /deadline/i,
      "HTTP fallback after MDBX stale_tip must abort at original remaining deadlineAtMs (not reset budget)",
    );
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 160, `fallback must honor original 95ms deadline (took ${elapsedMs}ms)`);

    // Sub-case (ii): MDBX consumes the ENTIRE remaining budget -> 0 HTTP fallback RPCs dispatched!
    rpcArrivals = 0;
    const mockMdbxOverBudget = createMockMdbxBridge({
      async onExecuteR3a() {
        await new Promise((r) => setTimeout(r, 45));
        return { kind: "fallback", reason: "stale_tip", staleTip: true };
      },
    });
    const sim2 = new EthSimulateV1Simulator(slowRpc.url, EXECUTOR, OWNER, V4_CODE, true, undefined, {
      solverBatchProbe: true,
      v4DynamicOpcodes: true,
      mdbxBridge: mockMdbxOverBudget.bridge,
    });
    const t1 = Date.now();
    await assert.rejects(
      sim2.simulateParametricCycles([req], makeCtx({ deadlineAtMs: t1 + 35 })),
      /deadline/i,
    );
    assert.equal(rpcArrivals, 0, "when MDBX exhausts remaining deadline, 0 HTTP fallback RPCs may be dispatched");
  } finally {
    await slowRpc.close();
  }
});

// ============================================================================
// CASE 2: 27 Parametric Routes + 1 Special Route + High Amount Crossing Funding Cap
// ============================================================================
test("Case 2: 27 parametric routes + 1 special route + funding-cap crossover preserve byte-identical calldata, zero batch fallback, and exact order", async () => {
  const head = makeHead(HEADER.number, HEADER.hash);
  const graph = createOverlayGraph();
  const rows: Array<{ edge: TokenEdge; amountIn?: bigint; amountOut?: bigint }> = [];
  const quotes: BackrunPostVictimEdgeQuote[] = [];
  const poolPairByRoute = new Map<string, { readonly poolA: string; readonly poolB: string; readonly idx: number }>();

  // Build 28 distinct cycles:
  //  - 0..25: 26 pure Morpho v4 parametric routes
  //  - 26: 27th v4 parametric route where 0.01..1.0 WETH use Morpho (cap 2 WETH) and 5.0..20.0 WETH cross into Balancer!
  //  - 27: 28th special NON-v4 legacy route!
  for (let i = 0; i < 28; i++) {
    const tokMid = mkAddr(0x8000 + i);
    const poolA = mkAddr(0x5000 + i);
    const poolB = mkAddr(0x6000 + i);
    const propId = `prop-m-${i}`;
    const baseId = `base-m-${i}`;
    rows.push({ edge: makeEdge(propId, poolA, WETH, tokMid) });
    rows.push({
      edge: makeEdge(baseId, poolB, tokMid, WETH),
      amountIn: 1000n * E6,
      amountOut: (E18 * (10_800n - BigInt(i) * 10n)) / 10_000n,
    });
    quotes.push({ edgeId: propId, amountIn: E18, amountOut: 1000n * E6 });
    poolPairByRoute.set(`${propId}->${baseId}`, { poolA, poolB, idx: i });
  }
  applyEdgesToGraph(graph, head, rows);

  const r3aDispatchedFundingTemplates = new Map<string, readonly bigint[]>();
  const r2DirectEnvelopesSeen: number[] = [];

  const mockMdbx = createMockMdbxBridge({
    onExecuteR3a(input) {
      return {
        kind: "executed",
        l2MdbxReads: input.cycles.length,
        execMs: 1.1,
        cycles: input.cycles.map((c) => {
          const id = c.id ?? "";
          const amtsHex = c.amountsHex ?? [];
          r3aDispatchedFundingTemplates.set(id, amtsHex.map((a) => BigInt(a)));
          // Make the Balancer crossover group (20 WETH tier) win with highest profit!
          const amts = amtsHex.map((a) => BigInt(a));
          const has20Weth = amts.includes(20n * E18);
          const bestAmt = has20Weth ? 20n * E18 : amts[0]!;
          const profit = has20Weth ? 120_000_000_000_000_000n : 15_000_000_000_000_000n;
          return {
            id,
            ok: true,
            bestAmountHex: hex(bestAmt),
            bestGrossProfit: hex(profit),
            bestGasUsed: "0x38000",
            bestPreBalance: "0x0",
            bestPostBalance: hex(profit),
            trialsRun: amts.length,
            trials: amts.map((amt) => ({
              amountHex: hex(amt),
              ok: true,
              status: "0x1" as const,
              gasUsed: "0x38000",
              returnData: "0x",
              preBalance: "0x0",
              postBalance: amt === bestAmt ? hex(profit) : hex(5_000_000_000_000_000n),
              grossProfit: amt === bestAmt ? hex(profit) : hex(5_000_000_000_000_000n),
            })),
          };
        }),
      };
    },
    onExecuteR2(input) {
      r2DirectEnvelopesSeen.push(input.envelopes.length);
      return {
        kind: "executed",
        l2MdbxReads: input.envelopes.length,
        execMs: 0.3,
        outcomes: input.envelopes.map((env) => {
          // Standalone gas check calls executor directly; SolverBatchProbe calls owner (`0xba7c1000`).
          const call0 = env.calls[0]!;
          if (call0.to.toLowerCase() === OWNER.toLowerCase()) {
            const n = countSolverBatchItems(call0.data);
            return {
              id: env.id,
              ok: true,
              calls: [
                {
                  status: "0x1",
                  gasUsed: "0x90000",
                  returnData: encodeMockSolverBatchReturnData(
                    Array.from({ length: n }, () => ({
                      status: "success" as const,
                      gasUsed: 42_000n,
                      preBalance: 0n,
                      postBalance: 10_000_000_000_000_000n,
                    })),
                  ),
                },
              ],
            };
          }
          return {
            id: env.id,
            ok: true,
            calls: [{ status: "0x1", gasUsed: "0x40000", returnData: "0x" }],
          };
        }),
      };
    },
  });

  const sim = new EthSimulateV1Simulator("http://127.0.0.1:1", EXECUTOR, OWNER, V4_CODE, true, undefined, {
    solverBatchProbe: true,
    v4DynamicOpcodes: true,
    mdbxBridge: mockMdbx.bridge,
  });

  // Faithful funding-group compiler mirroring BackrunRouteCompiler.compileCycleExecutionBatch:
  // Groups amounts by funding source (Morpho <= 2 WETH vs Balancer > 2 WETH on route #26), compiles 2 seeds
  // per funding group on cold miss (0 on warm hit), patches intermediate tiers via template, and seeds simulator cache!
  const MORPHO_CAP_ROUTE_26 = 2n * E18;
  const templateCache = new Map<
    string,
    { readonly templateCalldata: Uint8Array; readonly patchOffsets16: readonly number[] }
  >();
  const batchCallCountByRoute = new Map<string, number>();
  const expectedCalldataByRouteAmt = new Map<string, { readonly adapterId: string; readonly calldata: string }>();

  const buildSinglePlan = (routeKey: string, amount: bigint): ResolvedPlan => {
    const info = poolPairByRoute.get(routeKey)!;
    if (info.idx === 27) return makeSpecialLegacyPlan(amount, routeKey);
    if (info.idx === 26 && amount > MORPHO_CAP_ROUTE_26) {
      return makeBalancerV4Plan(amount, info.poolA, info.poolB, routeKey);
    }
    return makeMorphoV4Plan(amount, info.poolA, info.poolB, routeKey);
  };

  const compileBatchImpl: NonNullable<BackrunRouteCompiler["compileCycleExecutionBatch"]> = ({
    edgeIds,
    amounts,
  }) => {
    const routeKey = edgeIds.join("->");
    batchCallCountByRoute.set(routeKey, (batchCallCountByRoute.get(routeKey) ?? 0) + 1);
    const info = poolPairByRoute.get(routeKey)!;
    if (info.idx === 27) {
      // Special non-v4 legacy route
      return amounts.map(({ amountIn, amountInWeth }) => {
        const plan = makeSpecialLegacyPlan(amountIn, routeKey);
        const c = sim.compileResolvedPlan(plan);
        assert.equal(isBotVmV4CompactDynamicScript(c.calldata), false, "route 27 must be non-v4 special route");
        expectedCalldataByRouteAmt.set(`${routeKey}:${amountIn}`, {
          adapterId: plan.root.adapterId,
          calldata: c.calldata,
        });
        return {
          amountIn,
          amountInWeth,
          executeCalldataHex: c.calldata,
          profitToken: WETH,
          rotatedEdgeIds: edgeIds,
          maxFlashAmount: 25n * E18,
          plan,
        };
      });
    }

    // Group amounts by exact funding source (Morpho vs Balancer when crossing MORPHO_CAP_ROUTE_26)
    const groups = new Map<string, Array<{ amountIn: bigint; amountInWeth: bigint }>>();
    for (const a of amounts) {
      const funding = info.idx === 26 && a.amountIn > MORPHO_CAP_ROUTE_26 ? "balancer-flash" : "morpho-flash";
      let g = groups.get(funding);
      if (!g) {
        g = [];
        groups.set(funding, g);
      }
      g.push(a);
    }

    const results: Array<{
      amountIn: bigint;
      amountInWeth: bigint;
      executeCalldataHex: string;
      profitToken: string;
      rotatedEdgeIds: readonly string[];
      maxFlashAmount: bigint;
      plan: ResolvedPlan;
    }> = [];
    for (const [funding, grp] of groups) {
      const cacheKey = `${routeKey}:${funding}`;
      let tmpl = templateCache.get(cacheKey);
      if (!tmpl && grp.length >= 2) {
        const p0 = buildSinglePlan(routeKey, grp[0]!.amountIn);
        const pLast = buildSinglePlan(routeKey, grp[grp.length - 1]!.amountIn);
        const c0 = sim.compileResolvedPlan(p0);
        const cLast = sim.compileResolvedPlan(pLast);
        const extracted = extractBotVmV4ParametricTemplate({
          maxAmountIn: 25n * E18,
          compileAmountToCalldata: (amt) => sim.compileResolvedPlan(buildSinglePlan(routeKey, amt)).calldata,
          verifiedTrials: [
            { amountIn: grp[0]!.amountIn, calldataHex: c0.calldata },
            { amountIn: grp[grp.length - 1]!.amountIn, calldataHex: cLast.calldata },
          ],
        });
        assert.ok(extracted, `template extraction must succeed within funding group ${cacheKey}`);
        tmpl = extracted;
        templateCache.set(cacheKey, extracted);
      }
      for (const a of grp) {
        const plan = buildSinglePlan(routeKey, a.amountIn);
        let calldata: string;
        if (tmpl) {
          calldata = applyBotVmV4ParametricPatchesHex(tmpl.templateCalldata, tmpl.patchOffsets16, a.amountIn);
          sim.seedPrecompiledPlan(plan, calldata);
        } else {
          calldata = sim.compileResolvedPlan(plan).calldata;
        }
        expectedCalldataByRouteAmt.set(`${routeKey}:${a.amountIn}`, {
          adapterId: plan.root.adapterId,
          calldata,
        });
        results.push({
          amountIn: a.amountIn,
          amountInWeth: a.amountInWeth,
          executeCalldataHex: calldata,
          profitToken: WETH,
          rotatedEdgeIds: edgeIds,
          maxFlashAmount: 25n * E18,
          plan,
        });
      }
    }
    return results.sort((a, b) => (a.amountIn < b.amountIn ? -1 : a.amountIn > b.amountIn ? 1 : 0));
  };

  const compiler: BackrunRouteCompiler = {
    executorAddress: EXECUTOR,
    ownerAddress: OWNER,
    executorRuntimeCode: V4_CODE.code,
    simulator: sim,
    compileStartupPrefixInput: () => null,
    resolveCycleFlashRotations: (edgeIds) => [
      { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 25n * E18, maxFlashAmountWeth: 25n * E18 },
    ],
    compileCycleExecutionBatch: compileBatchImpl,
    compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => {
      const amt = amountIn ?? amountInWeth;
      const plan = buildSinglePlan(edgeIds.join("->"), amt);
      const c = sim.compileResolvedPlan(plan);
      return {
        executeCalldataHex: c.calldata,
        profitToken: WETH,
        rotatedEdgeIds: edgeIds,
        maxFlashAmount: 25n * E18,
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
    coarseGridWeth: COARSE_GRID_6,
    enableWave2Refine: false,
    builderChannelLowerFirst: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });

  // Frame 1 (cold): 27 parametric routes + 1 special route + route #26 crossing Morpho -> Balancer cap!
  const rep1 = await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: quotes,
  });

  assert.equal(rep1.outcome, "profitable_opportunity");
  assert.equal(mockMdbx.r3aCalls.length, 1, "all 27 parametric routes must run in ONE Rust R3a batch");
  // 26 pure Morpho cycles + 2 funding groups for cycle #26 (Morpho [0.01..1.0] + Balancer [5.0, 20.0]) = 28 R3a sub-requests!
  assert.equal(
    mockMdbx.r3aCalls[0]!.cycles.length,
    28,
    "expected 26 pure Morpho + 2 split funding groups (Morpho + Balancer) for cap-crossing cycle #26",
  );
  // Prove NO route was compiled more than once (special route #27 did NOT trigger re-compile of the 27 parametric routes!)
  for (const [routeKey, count] of batchCallCountByRoute) {
    assert.equal(count, 1, `route ${routeKey} must be compiled once, never re-compiled due to special route`);
  }
  // Prove cycle #26's Morpho template was NEVER extrapolated into Balancer's 5/20 WETH amounts, and Balancer group got exact [5, 20] WETH!
  const dispatchedGroups = [...r3aDispatchedFundingTemplates.values()];
  assert.ok(
    dispatchedGroups.some((g) => g.length === 4 && g[0] === COARSE_GRID_6[0] && g[3] === COARSE_GRID_6[3]),
    "route #26 Morpho funding group must contain ONLY [0.01, 0.05, 0.25, 1.0] WETH",
  );
  assert.ok(
    dispatchedGroups.some((g) => g.length === 2 && g[0] === COARSE_GRID_6[4] && g[1] === COARSE_GRID_6[5]),
    "route #26 Balancer funding group must contain exact [5.0, 20.0] WETH",
  );
  // Prove byte-for-byte identity of EVERY tier's calldata & funding source vs direct compilePlan
  for (const [key, expected] of expectedCalldataByRouteAmt) {
    const [routeKey, amtStr] = key.split(":");
    const amt = BigInt(amtStr!);
    const freshPlan = buildSinglePlan(routeKey!, amt);
    const freshCompiled = sim.compileResolvedPlan(freshPlan);
    assert.equal(expected.adapterId, freshPlan.root.adapterId, `funding adapter mismatch for ${key}`);
    assert.equal(
      expected.calldata.toLowerCase(),
      freshCompiled.calldata.toLowerCase(),
      `byte-for-byte calldata mismatch for ${key}`,
    );
  }
  // Prove exact original candidate order preserved in recordingFacts.cycleExecutions (0..27)
  const execFacts = rep1.recordingFacts?.cycleExecutions ?? [];
  assert.equal(execFacts.length, 28);
  assert.deepEqual(
    execFacts.map((f) => f.cycleIndex),
    Array.from({ length: 28 }, (_, i) => i),
    "merged cycleExecutions must preserve exact original candidate order 0..27",
  );
  assert.equal(execFacts[26]!.fundingGroupCount, 2, "cap-crossing cycle #26 must report fundingGroupCount=2");
  assert.equal(execFacts[27]!.mode, "non_parametric_fallback", "special route #27 must report non_parametric_fallback");
  // Prove explicit compilation & fallback counters!
  assert.equal(rep1.diagnostics?.batchFallbacks, 0, "1 special route must cause 0 batchFallbacks");
  assert.equal(rep1.diagnostics?.perCycleFallbacks, 1, "only the 1 special route must count in perCycleFallbacks");
  assert.ok(
    (rep1.diagnostics?.templateReuses ?? 0) >= 26 * 6,
    `expected >= 156 template reuses, got ${rep1.diagnostics?.templateReuses}`,
  );
  assert.deepEqual(rep1.recordingFacts?.compilation, {
    actualCompiles: rep1.diagnostics!.actualCompiles,
    templateReuses: rep1.diagnostics!.templateReuses,
    batchFallbacks: 0,
    perCycleFallbacks: 1,
  });

  // Frame 2 (warm cache): actualCompiles for the 27 parametric routes drops to 0 (only the 1 special route's 6 legacy plans compile)!
  const rep2 = await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 2,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: quotes,
  });
  assert.equal(
    rep2.diagnostics?.actualCompiles,
    6,
    "warm frame 2 must perform 0 compiles across all 27 parametric routes (only 6 legacy compiles on special route #27)",
  );
  assert.equal(rep2.diagnostics?.batchFallbacks, 0);
  assert.equal(rep2.diagnostics?.perCycleFallbacks, 1);
  assert.ok(r2DirectEnvelopesSeen.length >= 2, "special route #27 ran through direct MDBX batch lane");
});

// ============================================================================
// CASE 3: Same-Input Parity (eth_simulateV1/SolverBatchProbe vs Rust MDBX R3a)
//   + MSG 16 `not_run` wire codec round-trip & fail-closed validation
// ============================================================================
test("Case 3: Same-input parity across (a) R2/selection, (b) a0 revert/zero -> higher-tier profit, (c) fine-search overtake, (d) final-sim fail, (e) calldata/gas/net & not_run wire codec", async () => {
  // 3(e-wire): MVW1 MSG 16 `MDBX_R3A_TRIAL_NOT_RUN` round-trip & fail-closed check
  const wireResp: MdbxWireR3aResp = {
    ok: true,
    missingCodeBundleIds: [],
    l2MdbxReads: 12,
    execMs: 0.45,
    cycles: [
      {
        id: "c0",
        ok: true,
        prunedStage: "stage_a",
        trialsRun: 2,
        trials: [
          {
            amountHex: hex(COARSE_GRID_6[0]!),
            ok: true,
            status: "0x0",
            gasUsed: "0x15000",
            preBalance: "0x0",
            postBalance: "0x0",
            grossProfit: "0x0",
            returnData: "0x08c379a0",
            error: "revert",
          },
          {
            amountHex: hex(COARSE_GRID_6[1]!),
            ok: true,
            notRun: true,
            status: "not_run",
          },
          {
            amountHex: hex(COARSE_GRID_6[2]!),
            ok: false,
            timedOut: true,
            notRun: true,
            status: "not_run",
          },
        ],
      },
    ],
  };
  const encoded = encodeMdbxR3aRespBin(wireResp);
  const decoded = decodeMdbxR3aRespBin(encoded);
  assert.equal(decoded.cycles[0]!.trials[0]!.status, "0x0");
  assert.equal(decoded.cycles[0]!.trials[0]!.notRun, undefined);
  assert.equal(decoded.cycles[0]!.trials[1]!.status, "not_run");
  assert.equal(decoded.cycles[0]!.trials[1]!.notRun, true);
  assert.equal(decoded.cycles[0]!.trials[1]!.grossProfit, undefined, "not_run must NEVER carry grossProfit");
  assert.equal(decoded.cycles[0]!.trials[1]!.gasUsed, undefined, "not_run must NEVER carry gasUsed");
  assert.equal(decoded.cycles[0]!.trials[2]!.timedOut, true);
  assert.equal(decoded.cycles[0]!.trials[2]!.notRun, true);
  // Corrupt wire buffer with BOTH NOT_RUN and HAS_EXEC_RESULT set -> must throw fail-closed!
  const corrupted = Buffer.from(encoded);
  const notRunBitLo = MDBX_R3A_TRIAL_NOT_RUN & 0xff;
  const notRunBitHi = (MDBX_R3A_TRIAL_NOT_RUN >> 8) & 0xff;
  let patchedFlag = false;
  for (let i = 8; i + 1 < corrupted.length; i++) {
    if (corrupted[i] === (0x01 | notRunBitLo) && corrupted[i + 1] === notRunBitHi) {
      corrupted[i] = corrupted[i]! | (1 << 3); // set MDBX_R3A_TRIAL_HAS_EXEC_RESULT illegally
      patchedFlag = true;
      break;
    }
  }
  assert.equal(patchedFlag, true);
  assert.throws(() => decodeMdbxR3aRespBin(corrupted), /not_run with exec result/);

  // Deterministic profit model shared identically by BOTH original eth_simulateV1/SolverBatchProbe AND Rust MDBX R3a:
  //  - Cycle 0 (`a0_revert_high_win`): a0 (0.01) REVERTS (minTradeSize), a1 (0.05) gross=0, a3 (1.0) profits 45m wei!
  //  - Cycle 1 (`coarse_leader`): coarse peak at 1.0 WETH = 55m wei (flat curve, no higher fine peak).
  //  - Cycle 2 (`fine_overtake`): coarse peak at 1.0 WETH = 40m wei, concave interior peak at 2.2 WETH = 85m wei!
  //  - Cycle 3 (`dead_stage_a`): a0 reverts, mid/last revert -> pruned at stage_a with explicit `not_run` on skipped tiers!
  const FINE_PEAK_AMT = 2_200_000_000_000_000_000n;
  type EvalPoint = { readonly status: "0x1" | "0x0"; readonly gross: bigint; readonly gas: bigint };
  const evalCurve = (cycleTag: number, amt: bigint): EvalPoint => {
    if (cycleTag === 0) {
      if (amt === COARSE_GRID_6[0]) return { status: "0x0", gross: 0n, gas: 40_000n };
      if (amt === COARSE_GRID_6[1]) return { status: "0x1", gross: 0n, gas: 45_000n };
      if (amt === COARSE_GRID_6[3]) return { status: "0x1", gross: 45_000_000_000_000_000n, gas: 180_000n };
      return { status: "0x1", gross: 10_000_000_000_000_000n, gas: 180_000n };
    }
    if (cycleTag === 1) {
      if (amt === COARSE_GRID_6[3]) return { status: "0x1", gross: 55_000_000_000_000_000n, gas: 180_000n };
      return { status: "0x1", gross: 20_000_000_000_000_000n, gas: 180_000n };
    }
    if (cycleTag === 2) {
      if (amt === FINE_PEAK_AMT) return { status: "0x1", gross: 85_000_000_000_000_000n, gas: 180_000n };
      if (amt === COARSE_GRID_6[3]) return { status: "0x1", gross: 40_000_000_000_000_000n, gas: 180_000n };
      if (amt === COARSE_GRID_6[4]) return { status: "0x1", gross: 38_000_000_000_000_000n, gas: 180_000n };
      return { status: "0x1", gross: 15_000_000_000_000_000n, gas: 180_000n };
    }
    return { status: "0x0", gross: 0n, gas: 35_000n };
  };

  const runScenario = async (
    engine: "legacy-rpc" | "rust-mdbx",
    mode: "a0-revert-high-win" | "fine-overtake" | "final-sim-fail",
  ) => {
    const head = makeHead(HEADER.number, HEADER.hash);
    const graph = createOverlayGraph();
    const cycleDefs =
      mode === "a0-revert-high-win"
        ? [{ tag: 0, spread: 10_600n }, { tag: 3, spread: 10_500n }]
        : [{ tag: 1, spread: 10_700n }, { tag: 2, spread: 10_600n }, { tag: 3, spread: 10_500n }];

    const rows: Array<{ edge: TokenEdge; amountIn?: bigint; amountOut?: bigint }> = [];
    const quotes: BackrunPostVictimEdgeQuote[] = [];
    const routeTagByPoolHex = new Map<string, number>();
    const routePools = new Map<string, { poolA: string; poolB: string; tag: number }>();

    for (const def of cycleDefs) {
      const poolA = mkAddr(0x9000 + def.tag);
      const poolB = mkAddr(0x9100 + def.tag);
      const tokMid = mkAddr(0x9200 + def.tag);
      const pId = `p-${def.tag}`;
      const bId = `b-${def.tag}`;
      rows.push({ edge: makeEdge(pId, poolA, WETH, tokMid) });
      rows.push({
        edge: makeEdge(bId, poolB, tokMid, WETH),
        amountIn: 1000n * E6,
        amountOut: (E18 * def.spread) / 10_000n,
      });
      quotes.push({ edgeId: pId, amountIn: E18, amountOut: 1000n * E6 });
      routeTagByPoolHex.set(poolA.slice(2).toLowerCase(), def.tag);
      routePools.set(`${pId}->${bId}`, { poolA, poolB, tag: def.tag });
    }
    applyEdgesToGraph(graph, head, rows);

    const identifyTagFromHex = (hexStr: string): number => {
      const lower = hexStr.toLowerCase();
      for (const [poolHex, tag] of routeTagByPoolHex) {
        if (lower.includes(poolHex)) return tag;
      }
      return 3;
    };

    const spyRpc = await startSpyRpcServer((req) => {
      assert.equal(req.method, "eth_simulateV1");
      const simReq = req.params[0] as { blockStateCalls: Array<{ calls: Array<{ to: string; data: string }> }> };
      const calls = simReq.blockStateCalls[0]!.calls;
      // 1-call standalone winner gas check (`to === EXECUTOR`)
      if (calls.length === 1 && calls[0]!.to.toLowerCase() === EXECUTOR.toLowerCase()) {
        return makeCheckedSimBlock(
          req.params,
          [{ status: "0x1", gasUsed: hex(180_000n + 21_000n), returnData: "0x", logs: [] }],
          head.hash,
        );
      }
      // 3-call final verification envelope: [preBalance, execute, postBalance]
      if (calls.length === 3 && calls[1]!.to.toLowerCase() === EXECUTOR.toLowerCase()) {
        if (mode === "final-sim-fail") {
          return makeCheckedSimBlock(
            req.params,
            [
              { status: "0x1", gasUsed: "0x7000", returnData: `${BALANCE_TAG}${wordRaw(0n)}`, logs: [] },
              { status: "0x0", gasUsed: "0x30000", returnData: "0x08c379a0", error: { code: 3, message: "execution reverted", data: "0x08c379a0" } },
              { status: "0x1", gasUsed: "0x7000", returnData: `${BALANCE_TAG}${wordRaw(0n)}`, logs: [] },
            ],
            head.hash,
          );
        }
        const tag = identifyTagFromHex(calls[1]!.data);
        const winAmt =
          mode === "a0-revert-high-win" ? COARSE_GRID_6[3]! : FINE_PEAK_AMT;
        const pt = evalCurve(tag, winAmt);
        return makeCheckedSimBlock(
          req.params,
          [
            { status: "0x1", gasUsed: "0x7000", returnData: `${BALANCE_TAG}${wordRaw(0n)}`, logs: [] },
            { status: "0x1", gasUsed: hex(pt.gas + 21_000n), returnData: "0x", logs: [] },
            { status: "0x1", gasUsed: "0x7000", returnData: `${BALANCE_TAG}${wordRaw(pt.gross)}`, logs: [] },
          ],
          head.hash,
        );
      }
      // SolverParametricBatch (`0xba7c2000`)
      return makeCheckedSimBlock(
        req.params,
        calls.map((c) => {
          const decodedItems = decodeParametricBatchItems(c.data);
          return {
            status: "0x1",
            gasUsed: "0x500000",
            returnData: encodeMockSolverParametricReturnData(
              decodedItems.map((it) => {
                const tag = identifyTagFromHex(it.templateHex);
                const candidates = [...it.coarseAmounts, ...(tag === 2 ? [FINE_PEAK_AMT] : [])];
                let bestAmt = it.coarseAmounts[0]!;
                let bestGross = 0n;
                let bestGas = 0n;
                let seedStatus: "success" | "revert" = "success";
                for (let k = 0; k < candidates.length; k++) {
                  const pt = evalCurve(tag, candidates[k]!);
                  if (k === 0 && pt.status === "0x0") seedStatus = "revert";
                  if (pt.status === "0x1" && pt.gross > bestGross) {
                    bestGross = pt.gross;
                    bestAmt = candidates[k]!;
                    bestGas = pt.gas;
                  }
                }
                if (bestGross <= 0n) {
                  return {
                    status: "revert" as const,
                    bestAmount: it.coarseAmounts[0]!,
                    gasUsed: 35_000n,
                    preBalance: 0n,
                    postBalance: 0n,
                    trialsRun: 1,
                    seedStatus: "revert" as const,
                  };
                }
                return {
                  status: "success" as const,
                  bestAmount: bestAmt,
                  gasUsed: bestGas,
                  preBalance: 0n,
                  postBalance: bestGross,
                  trialsRun: candidates.length,
                  seedStatus,
                  ...(tag === 2 ? { fineProbes: [FINE_PEAK_AMT], xVertex: FINE_PEAK_AMT } : {}),
                };
              }),
            ),
          };
        }),
        head.hash,
      );
    });

    const mockMdbx = createMockMdbxBridge({
      available: engine === "rust-mdbx",
      onExecuteR3a(input) {
        return {
          kind: "executed",
          l2MdbxReads: input.cycles.length * 2,
          execMs: 0.6,
          cycles: input.cycles.map((c) => {
            const id = c.id ?? "";
            const tag = identifyTagFromHex(c.templateCalldataHex ?? "");
            const amts = (c.amountsHex ?? []).map((a) => BigInt(a));
            if (tag === 3) {
              // Stage A pruned after a0/mid/last revert -> remaining tiers explicitly `not_run`!
              return {
                id,
                ok: true,
                prunedStage: "stage_a",
                trialsRun: 3,
                trials: amts.map((amt, idx) =>
                  idx === 0 || idx === Math.floor(amts.length / 2) || idx === amts.length - 1
                    ? {
                        amountHex: hex(amt),
                        ok: true,
                        status: "0x0" as const,
                        gasUsed: "0x88b8",
                        preBalance: "0x0",
                        postBalance: "0x0",
                        grossProfit: "0x0",
                        returnData: "0x08c379a0",
                        error: "revert",
                      }
                    : {
                        amountHex: hex(amt),
                        ok: true,
                        notRun: true,
                        status: "not_run" as const,
                      },
                ),
              };
            }
            const evalList = [...amts, ...(tag === 2 ? [FINE_PEAK_AMT] : [])];
            let bestAmt = amts[0]!;
            let bestGross = 0n;
            let bestGas = 0n;
            const trials = evalList.map((amt) => {
              const pt = evalCurve(tag, amt);
              if (pt.status === "0x1" && pt.gross > bestGross) {
                bestGross = pt.gross;
                bestAmt = amt;
                bestGas = pt.gas;
              }
              return pt.status === "0x0"
                ? {
                    amountHex: hex(amt),
                    ok: true,
                    status: "0x0" as const,
                    gasUsed: hex(pt.gas),
                    preBalance: "0x0",
                    postBalance: "0x0",
                    grossProfit: "0x0",
                    returnData: "0x08c379a0",
                    error: "revert",
                  }
                : {
                    amountHex: hex(amt),
                    ok: true,
                    status: "0x1" as const,
                    gasUsed: hex(pt.gas),
                    preBalance: "0x0",
                    postBalance: hex(pt.gross),
                    grossProfit: hex(pt.gross),
                    returnData: "0x",
                  };
            });
            return {
              id,
              ok: true,
              bestAmountHex: hex(bestAmt),
              bestGrossProfit: hex(bestGross),
              bestGasUsed: hex(bestGas),
              bestPreBalance: "0x0",
              bestPostBalance: hex(bestGross),
              trialsRun: trials.length,
              ...(tag === 2 ? { fineProbes: [hex(FINE_PEAK_AMT)], xVertex: hex(FINE_PEAK_AMT) } : {}),
              trials,
            };
          }),
        };
      },
      onExecuteR2(input) {
        return {
          kind: "executed",
          l2MdbxReads: 1,
          execMs: 0.1,
          outcomes: input.envelopes.map((env) => {
            if (env.calls.length === 3) {
              if (mode === "final-sim-fail") {
                return {
                  id: env.id,
                  ok: true,
                  calls: [
                    { status: "0x1" as const, gasUsed: "0x7000", returnData: word(0n) },
                    { status: "0x0" as const, gasUsed: "0x30000", returnData: "0x08c379a0", error: "revert" },
                    { status: "0x1" as const, gasUsed: "0x7000", returnData: word(0n) },
                  ],
                };
              }
              const tag = identifyTagFromHex(env.calls[1]!.data);
              const winAmt = mode === "a0-revert-high-win" ? COARSE_GRID_6[3]! : FINE_PEAK_AMT;
              const pt = evalCurve(tag, winAmt);
              return {
                id: env.id,
                ok: true,
                calls: [
                  { status: "0x1" as const, gasUsed: "0x7000", returnData: word(0n) },
                  { status: "0x1" as const, gasUsed: hex(pt.gas + 21_000n), returnData: "0x" },
                  { status: "0x1" as const, gasUsed: "0x7000", returnData: word(pt.gross) },
                ],
              };
            }
            return {
              id: env.id,
              ok: true,
              calls: [{ status: "0x1" as const, gasUsed: hex(180_000n + 21_000n), returnData: "0x" }],
            };
          }),
        };
      },
    });

    try {
      const sim = new EthSimulateV1Simulator(spyRpc.url, EXECUTOR, OWNER, V4_CODE, true, undefined, {
        solverBatchProbe: true,
        v4DynamicOpcodes: true,
        mdbxBridge: engine === "rust-mdbx" ? mockMdbx.bridge : null,
      });

      const compiler: BackrunRouteCompiler = {
        executorAddress: EXECUTOR,
        ownerAddress: OWNER,
        executorRuntimeCode: V4_CODE.code,
        simulator: sim,
        compileStartupPrefixInput: () => null,
        resolveCycleFlashRotations: (edgeIds) => [
          { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 25n * E18, maxFlashAmountWeth: 25n * E18 },
        ],
        compileCycleExecutionBatch: ({ edgeIds, amounts }) => {
          const info = routePools.get(edgeIds.join("->"))!;
          return amounts.map(({ amountIn, amountInWeth }) => {
            const plan = makeMorphoV4Plan(amountIn, info.poolA, info.poolB, `t${info.tag}`);
            const c = sim.compileResolvedPlan(plan);
            return {
              amountIn,
              amountInWeth,
              executeCalldataHex: c.calldata,
              profitToken: WETH,
              rotatedEdgeIds: edgeIds,
              maxFlashAmount: 25n * E18,
              plan,
            };
          });
        },
        compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => {
          const amt = amountIn ?? amountInWeth;
          const info = routePools.get(edgeIds.join("->"))!;
          const plan = makeMorphoV4Plan(amt, info.poolA, info.poolB, `t${info.tag}`);
          const c = sim.compileResolvedPlan(plan);
          return {
            executeCalldataHex: c.calldata,
            profitToken: WETH,
            rotatedEdgeIds: edgeIds,
            maxFlashAmount: 25n * E18,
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
        coarseGridWeth: COARSE_GRID_6,
        enableWave2Refine: true,
        builderChannelLowerFirst: false,
        getOwnerAvailableEthWei: () => 5n * E18,
      });

      const report = await ev.evaluateStateOverride({
        streamName: "bombora",
        snapshotSeq: 1,
        head,
        stateDiff: feederStateDiff,
        pricedEdgeIds: [],
        preCachedQuotes: quotes,
        blockFeeRecipient: FEE_RECIPIENT,
      });
      // Also run 3-call final verification (`sim.simulate`) directly on the winning plan across BOTH engines!
      const winKey = report.winningWave?.edgeIds.join("->");
      const winInfo = winKey ? routePools.get(winKey) : undefined;
      const finalSim =
        winInfo && report.winningWave
          ? await sim.simulate(
              makeMorphoV4Plan(report.winningWave.amountInWeth, winInfo.poolA, winInfo.poolB, `t${winInfo.tag}`),
              {
                source: { number: head.number, hash: head.hash, generation: 1 },
                header: HEADER,
                signal: new AbortController().signal,
                deadlineAtMs: Date.now() + 5_000,
                extraStateDiffOverrides: feederStateDiff,
                blockFeeRecipient: FEE_RECIPIENT,
              },
            )
          : undefined;
      return { report, finalSim, spyRpcCalls: spyRpc.calls.length };
    } finally {
      await spyRpc.close();
    }
  };

  // (a)+(b) a0 revert / a1 zero-gross -> higher-tier a3 profits identically on BOTH engines!
  const [legBRes, rustBRes] = await Promise.all([
    runScenario("legacy-rpc", "a0-revert-high-win"),
    runScenario("rust-mdbx", "a0-revert-high-win"),
  ]);
  const legB = legBRes.report;
  const rustB = rustBRes.report;
  assert.equal(legB.outcome, "profitable_opportunity");
  assert.equal(rustB.outcome, "profitable_opportunity");
  // (a) R2 quotes & enum selection parity
  assert.ok(rustB.recordingFacts!.enumCandidates.length >= 2, "expected >= 2 enumerated candidates");
  assert.deepEqual(
    rustB.recordingFacts!.enumCandidates.map((c) => c.edgeIds.join("->")),
    legB.recordingFacts!.enumCandidates.map((c) => c.edgeIds.join("->")),
    "both engines must enumerate and select the exact same candidates in order",
  );
  // (b) Winner route, amount, calldata, and gross profit parity
  assert.equal(rustB.winningWave!.amountInWeth, COARSE_GRID_6[3]!);
  assert.equal(rustB.winningWave!.amountInWeth, legB.winningWave!.amountInWeth);
  assert.equal(rustB.winningWave!.executeCalldataHex, legB.winningWave!.executeCalldataHex);
  assert.equal(rustB.winningWave!.expectedGrossProfitRaw, legB.winningWave!.expectedGrossProfitRaw);
  // Rust standalone gas measurement (`standaloneTxGasMeasured=true`) eliminates conservative batch padding cleanly:
  const expectedConservativePad =
    conservativeStandaloneGasFromBatch(180_000n + 21_000n, legB.winningWave!.executeCalldataHex) - (180_000n + 21_000n);
  assert.ok(expectedConservativePad > 0n);
  assert.ok(rustB.winningWave!.expectedNetProfitWei >= legB.winningWave!.expectedNetProfitWei);
  // (e) Final 3-call verification parity: calldata, gasUsed, grossProfit, netProfit bit-identical!
  assert.ok(legBRes.finalSim?.success && rustBRes.finalSim?.success);
  assert.equal(rustBRes.finalSim!.calldata, legBRes.finalSim!.calldata);
  assert.equal(rustBRes.finalSim!.gasUsed, legBRes.finalSim!.gasUsed);
  assert.equal(rustBRes.finalSim!.grossProfit, legBRes.finalSim!.grossProfit);
  assert.equal(rustBRes.finalSim!.netProfit, legBRes.finalSim!.netProfit);
  assert.equal(rustBRes.spyRpcCalls, 0, "Rust MDBX path must make 0 HTTP RPC calls across R3a + 3-call final sim");
  // Dead cycle #3 in Rust path must record explicit `not_run` (NEVER `grossProfitWeth: 0n`)!
  const deadFact = rustB.recordingFacts!.cycleExecutions.find((c) => c.routeId === "p-3->b-3")!;
  assert.ok(deadFact);
  const notRunEntries = deadFact.amounts.filter((a) => a.status === "not_run");
  assert.ok(notRunEntries.length > 0, "pruned dead cycle must record explicit not_run tiers");
  for (const nr of notRunEntries) {
    assert.equal(nr.grossProfitWeth, undefined, "not_run tier must NEVER record grossProfitWeth = 0n");
    assert.equal(nr.gasUsed, undefined, "not_run tier must NEVER record gasUsed");
  }

  // (c) Fine search overtakes coarse winner identically on BOTH engines!
  const [legCRes, rustCRes] = await Promise.all([
    runScenario("legacy-rpc", "fine-overtake"),
    runScenario("rust-mdbx", "fine-overtake"),
  ]);
  const legC = legCRes.report;
  const rustC = rustCRes.report;
  assert.equal(legC.outcome, "profitable_opportunity");
  assert.equal(rustC.outcome, "profitable_opportunity");
  assert.deepEqual(rustC.winningWave!.edgeIds, ["p-2", "b-2"], "fine-search peak cycle 2 must overtake coarse leader cycle 1");
  assert.deepEqual(rustC.winningWave!.edgeIds, legC.winningWave!.edgeIds);
  assert.equal(rustC.winningWave!.amountInWeth, FINE_PEAK_AMT);
  assert.equal(rustC.winningWave!.amountInWeth, legC.winningWave!.amountInWeth);
  assert.equal(rustC.winningWave!.executeCalldataHex, legC.winningWave!.executeCalldataHex);
  assert.equal(rustC.winningWave!.expectedGrossProfitRaw, legC.winningWave!.expectedGrossProfitRaw);
  assert.equal(rustCRes.finalSim!.calldata, legCRes.finalSim!.calldata);
  assert.equal(rustCRes.finalSim!.gasUsed, legCRes.finalSim!.gasUsed);
  assert.equal(rustCRes.finalSim!.netProfit, legCRes.finalSim!.netProfit);

  // (d) Final verification failure fails closed identically on BOTH engines (3-call revert -> success=false, grossProfit=0n)!
  const [legDRes, rustDRes] = await Promise.all([
    runScenario("legacy-rpc", "final-sim-fail"),
    runScenario("rust-mdbx", "final-sim-fail"),
  ]);
  assert.ok(legDRes.finalSim && rustDRes.finalSim);
  assert.equal(legDRes.finalSim!.success, false, "legacy-rpc 3-call final verification must fail closed on revert");
  assert.equal(rustDRes.finalSim!.success, false, "rust-mdbx 3-call final verification must fail closed on revert");
  assert.equal(legDRes.finalSim!.grossProfit, 0n);
  assert.equal(rustDRes.finalSim!.grossProfit, 0n);
  assert.equal(legDRes.finalSim!.failure?.kind, "revert");
  assert.equal(rustDRes.finalSim!.failure?.kind, "revert");
  assert.equal(rustDRes.spyRpcCalls, 0, "rust-mdbx authentic final-sim revert must NOT fall back to HTTP");
});

// ============================================================================
// CASE 6: Same-Input Before/After Dual-Stream Benchmark Harness (112/28, full grid, retains timeouts)
// ============================================================================
test("Case 6: Same-input before/after dual-stream benchmark (112 enum / 28 seats / 6-point grid, retains timeout samples)", async () => {
  const head = makeHead(HEADER.number, HEADER.hash);
  const graph = createOverlayGraph();
  const rows: Array<{ edge: TokenEdge; amountIn?: bigint; amountOut?: bigint }> = [];
  const quotes: BackrunPostVictimEdgeQuote[] = [];
  const poolsByRoute = new Map<string, { poolA: string; poolB: string }>();
  for (let i = 0; i < 32; i++) {
    const tokMid = mkAddr(0xa000 + i);
    const poolA = mkAddr(0xb000 + i);
    const poolB = mkAddr(0xc000 + i);
    const pId = `bp-${i}`;
    const bId = `bb-${i}`;
    rows.push({ edge: makeEdge(pId, poolA, WETH, tokMid) });
    rows.push({
      edge: makeEdge(bId, poolB, tokMid, WETH),
      amountIn: 1000n * E6,
      amountOut: (E18 * (10_800n - BigInt(i) * 5n)) / 10_000n,
    });
    quotes.push({ edgeId: pId, amountIn: E18, amountOut: 1000n * E6 });
    poolsByRoute.set(`${pId}->${bId}`, { poolA, poolB });
  }
  applyEdgesToGraph(graph, head, rows);

  // Fixed dual-stream frame schedule (bombora + titan-eu, 6 frames total including 1 tight-budget timeout sample)
  const frameSchedule: ReadonlyArray<{ readonly stream: "bombora" | "titan-eu"; readonly seq: number; readonly budgetMs: number }> = [
    { stream: "bombora", seq: 1, budgetMs: 300 },
    { stream: "titan-eu", seq: 1, budgetMs: 300 },
    { stream: "bombora", seq: 2, budgetMs: 300 },
    { stream: "titan-eu", seq: 2, budgetMs: 300 },
    { stream: "bombora", seq: 3, budgetMs: 1 }, // forced timeout sample — MUST be retained in sample array!
    { stream: "titan-eu", seq: 3, budgetMs: 300 },
  ];

  const percentile = (sorted: readonly number[], p: number): number => {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx]!;
  };

  const runBench = async (variant: "before-baseline" | "after-wave5b") => {
    const templateCache = new Map<
      string,
      { readonly templateCalldata: Uint8Array; readonly patchOffsets16: readonly number[] }
    >();
    const mockMdbx = createMockMdbxBridge({
      available: variant === "after-wave5b",
      onExecuteR3a(input) {
        return {
          kind: "executed",
          l2MdbxReads: input.cycles.length,
          execMs: 1.5,
          cycles: input.cycles.map((c, idx) => {
            const amts = (c.amountsHex ?? []).map((a) => BigInt(a));
            const profit = idx === 0 ? 70_000_000_000_000_000n : 0n;
            return {
              id: c.id ?? "",
              ok: true,
              ...(profit > 0n ? {} : { prunedStage: "stage_a" as const }),
              bestAmountHex: hex(amts[0]!),
              bestGrossProfit: hex(profit),
              bestGasUsed: "0x38000",
              bestPreBalance: "0x0",
              bestPostBalance: hex(profit),
              trialsRun: profit > 0n ? amts.length : 1,
              trials: amts.map((amt, k) =>
                profit === 0n && k > 0
                  ? { amountHex: hex(amt), ok: true, notRun: true, status: "not_run" as const }
                  : {
                      amountHex: hex(amt),
                      ok: true,
                      status: "0x1" as const,
                      gasUsed: "0x38000",
                      preBalance: "0x0",
                      postBalance: k === 0 ? hex(profit) : "0x0",
                      grossProfit: k === 0 ? hex(profit) : "0x0",
                      returnData: "0x",
                    },
              ),
            };
          }),
        };
      },
      onExecuteR2(input) {
        return {
          kind: "executed",
          l2MdbxReads: 1,
          execMs: 0.2,
          outcomes: input.envelopes.map((env) => ({
            id: env.id,
            ok: true,
            calls: [{ status: "0x1", gasUsed: "0x40000", returnData: "0x" }],
          })),
        };
      },
    });

    const spyRpc = await startSpyRpcServer(async (req) => {
      await new Promise((r) => setTimeout(r, 8)); // baseline HTTP RTT
      const simReq = req.params[0] as { blockStateCalls: Array<{ calls: Array<{ data: string }> }> };
      const calls = simReq.blockStateCalls[0]!.calls;
      return makeCheckedSimBlock(
        req.params,
        calls.map((c, idx) => {
          const n = countSolverBatchItems(c.data);
          return {
            status: "0x1",
            gasUsed: "0x100000",
            returnData: encodeMockSolverBatchReturnData(
              Array.from({ length: n }, (_, k) => ({
                status: "success" as const,
                gasUsed: 40_000n,
                preBalance: 0n,
                postBalance: idx === 0 && k === 0 ? 70_000_000_000_000_000n : 0n,
              })),
            ),
          };
        }),
        head.hash,
      );
    });

    try {
      const sim = new EthSimulateV1Simulator(spyRpc.url, EXECUTOR, OWNER, V4_CODE, true, undefined, {
        solverBatchProbe: variant === "after-wave5b",
        v4DynamicOpcodes: variant === "after-wave5b",
        mdbxBridge: variant === "after-wave5b" ? mockMdbx.bridge : null,
      });

      const compiler: BackrunRouteCompiler = {
        executorAddress: EXECUTOR,
        ownerAddress: OWNER,
        executorRuntimeCode: V4_CODE.code,
        simulator: sim,
        compileStartupPrefixInput: () => null,
        resolveCycleFlashRotations: (edgeIds) => [
          { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 25n * E18, maxFlashAmountWeth: 25n * E18 },
        ],
        compileCycleExecutionBatch: ({ edgeIds, amounts }) => {
          const rk = edgeIds.join("->");
          const info = poolsByRoute.get(rk)!;
          if (variant === "before-baseline") {
            // Baseline: compiles every tier individually without template reuse
            return amounts.map(({ amountIn, amountInWeth }) => {
              const plan = makeMorphoV4Plan(amountIn, info.poolA, info.poolB, rk);
              const c = sim.compileResolvedPlan(plan);
              return {
                amountIn,
                amountInWeth,
                executeCalldataHex: c.calldata,
                profitToken: WETH,
                rotatedEdgeIds: edgeIds,
                maxFlashAmount: 25n * E18,
                plan,
              };
            });
          }
          let tmpl = templateCache.get(rk);
          if (!tmpl && amounts.length >= 2) {
            const c0 = sim.compileResolvedPlan(makeMorphoV4Plan(amounts[0]!.amountIn, info.poolA, info.poolB, rk));
            const cL = sim.compileResolvedPlan(
              makeMorphoV4Plan(amounts[amounts.length - 1]!.amountIn, info.poolA, info.poolB, rk),
            );
            tmpl = extractBotVmV4ParametricTemplate({
              maxAmountIn: 25n * E18,
              compileAmountToCalldata: (amt) =>
                sim.compileResolvedPlan(makeMorphoV4Plan(amt, info.poolA, info.poolB, rk)).calldata,
              verifiedTrials: [
                { amountIn: amounts[0]!.amountIn, calldataHex: c0.calldata },
                { amountIn: amounts[amounts.length - 1]!.amountIn, calldataHex: cL.calldata },
              ],
            })!;
            templateCache.set(rk, tmpl);
          }
          return amounts.map(({ amountIn, amountInWeth }) => {
            const plan = makeMorphoV4Plan(amountIn, info.poolA, info.poolB, rk);
            const calldata = applyBotVmV4ParametricPatchesHex(tmpl!.templateCalldata, tmpl!.patchOffsets16, amountIn);
            sim.seedPrecompiledPlan(plan, calldata);
            return {
              amountIn,
              amountInWeth,
              executeCalldataHex: calldata,
              profitToken: WETH,
              rotatedEdgeIds: edgeIds,
              maxFlashAmount: 25n * E18,
              plan,
            };
          });
        },
        compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => {
          const amt = amountIn ?? amountInWeth;
          const rk = edgeIds.join("->");
          const info = poolsByRoute.get(rk)!;
          const plan = makeMorphoV4Plan(amt, info.poolA, info.poolB, rk);
          const c = sim.compileResolvedPlan(plan);
          return {
            executeCalldataHex: c.calldata,
            profitToken: WETH,
            rotatedEdgeIds: edgeIds,
            maxFlashAmount: 25n * E18,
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
        coarseGridWeth: COARSE_GRID_6,
        stateStreamTwoStageMaxCyclesToEvaluate: 28,
        stateStreamEnumMaxCandidates: 112,
        enableWave2Refine: false,
        builderChannelLowerFirst: false,
        getOwnerAvailableEthWei: () => 5n * E18,
      });

      // Retain ALL samples (including timeout samples!)
      const latenciesMs: number[] = [];
      let completedCount = 0;
      let timeoutCount = 0;
      let totalActualCompiles = 0;
      let recordingOverheadMs = 0;
      let recordingGaps = 0;
      const recordedLines: string[] = [];

      for (const frame of frameSchedule) {
        const tStart = performance.now();
        const rep = await ev.evaluateStateOverride({
          streamName: frame.stream,
          snapshotSeq: frame.seq,
          head,
          stateDiff: feederStateDiff,
          pricedEdgeIds: [],
          preCachedQuotes: quotes,
          evalBudgetMs: frame.budgetMs,
        });
        const wallMs = performance.now() - tStart;
        latenciesMs.push(wallMs);
        totalActualCompiles += rep.diagnostics?.actualCompiles ?? 0;
        if (rep.outcome === "deadline_or_aborted") timeoutCount++;
        else completedCount++;

        // Measure pure serialization overhead of recordingFacts (zero sync disk I/O!)
        const tRec = performance.now();
        if (rep.recordingFacts) {
          recordedLines.push(
            JSON.stringify(rep.recordingFacts, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
          );
        } else {
          recordingGaps++;
        }
        recordingOverheadMs += performance.now() - tRec;
      }

      const sorted = [...latenciesMs].sort((a, b) => a - b);
      return {
        totalSamples: frameSchedule.length,
        retainedSamples: latenciesMs.length,
        completedCount,
        timeoutCount,
        completionRate: completedCount / frameSchedule.length,
        firstSubmittableP50Ms: percentile(sorted, 50),
        firstSubmittableP90Ms: percentile(sorted, 90),
        actualCompiles: totalActualCompiles,
        recordingGaps,
        recordingOverheadMs,
        recordedLinesCount: recordedLines.length,
      };
    } finally {
      await spyRpc.close();
    }
  };

  const before = await runBench("before-baseline");
  const after = await runBench("after-wave5b");

  assert.equal(before.retainedSamples, frameSchedule.length, "baseline must retain all samples including timeouts");
  assert.equal(after.retainedSamples, frameSchedule.length, "wave5b must retain all samples including timeouts");
  assert.ok(after.timeoutCount >= 1, "forced timeout sample must be retained and accounted");
  assert.ok(
    after.completionRate >= before.completionRate,
    `wave5b completionRate (${after.completionRate}) must be >= baseline (${before.completionRate})`,
  );
  assert.ok(
    after.actualCompiles < before.actualCompiles,
    `wave5b actualCompiles (${after.actualCompiles}) must be strictly lower than baseline (${before.actualCompiles})`,
  );
  assert.equal(after.recordingGaps, 0, "wave5b must record every frame with 0 recording gaps");
  assert.equal(after.recordedLinesCount, frameSchedule.length);
  assert.ok(
    after.firstSubmittableP50Ms < before.firstSubmittableP50Ms,
    `wave5b P50 (${after.firstSubmittableP50Ms.toFixed(1)}ms) must beat baseline (${before.firstSubmittableP50Ms.toFixed(1)}ms)`,
  );
  assert.ok(
    after.recordingOverheadMs < 50,
    `in-memory recording overhead must stay tiny (${after.recordingOverheadMs.toFixed(2)}ms)`,
  );
});

// ============================================================================
// POST-ASTRA P0-07: Real BackrunRouteCompiler per-amount funding-source & profit-tail equivalence
// ============================================================================
test("P0-07: Real BackrunRouteCompiler compileCycleExecutionBatch matches per-amount compileCycleExecution across profit-tail conflict crossover (0.5 vs 5) + evaluator defense-in-depth", async () => {
  const DAI = "0x6B175474E89094C44Da98b954EedeAC495271d0F";
  const WETH_LOW = WETH.toLowerCase();
  const USDC_LOW = USDC.toLowerCase();
  const DAI_LOW = DAI.toLowerCase();
  const POOL_1 = mkAddr(0xd101);
  const POOL_2 = mkAddr(0xd102);
  const TAIL_POOL = mkAddr(0xd199);
  const MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
  const CAP_A = 1_000n * E6; // Source A (Morpho): cap 1,000 USDC, NO conflict with tail pool
  const CAP_B = 20_000n * E6; // Source B (Balancer): cap 20,000 USDC, CONFLICTS with tail pool!
  const AMT_LOW = 500n * E6; // 0.5x cap A -> fits Source A WITH profit tail -> profitToken=WETH
  const AMT_HIGH = 5_000n * E6; // 5x cap A -> exceeds A, needs Source B -> drops profit tail -> profitToken=USDC

  const e1 = makeEdge("cyc:usdc->dai", POOL_1, USDC, DAI);
  const e2 = makeEdge("cyc:dai->usdc", POOL_2, DAI, USDC);
  const eTail = makeEdge("tail:usdc->weth", TAIL_POOL, USDC, WETH);
  const edgeMap = new Map<string, TokenEdge>([
    ["cyc:usdc->dai", e1],
    ["cyc:dai->usdc", e2],
    ["tail:usdc->weth", eTail],
  ]);
  const shadows = new Map(
    [e1, e2, eTail].map((e) => [
      e.canonicalEdgeId!,
      {
        edgeId: e.canonicalEdgeId!,
        tokenEdge: e,
        instanceKey: e.instanceKey.toLowerCase(),
        resources: [e.poolId.toLowerCase()],
        tokenIn: e.tokenIn.toLowerCase(),
        tokenOut: e.tokenOut.toLowerCase(),
        leavesStandingPosition: false,
      },
    ]),
  );
  const progByEdge = new Map<string, string>([
    ["cyc:usdc->dai", makeSwapProgram(POOL_1)],
    ["cyc:dai->usdc", makeSwapProgram(POOL_2)],
    ["tail:usdc->weth", makeSwapProgram(TAIL_POOL)],
  ]);

  const makeCompiler = () =>
    new BackrunRouteCompilerImpl({
      graph: {
        getEdge: (id: string) => shadows.get(id),
        getQuote: (id: string) =>
          id === "tail:usdc->weth"
            ? { amountIn: 2_000n * E6, amountOut: E18 }
            : { amountIn: 2_000n * E6, amountOut: 2_040n * E6 },
        getPublicQuote: () => undefined,
        getEdgeQualityScore: () => 50,
        valueTokenInWeth: (tok: string, amt: bigint) => {
          const low = tok.toLowerCase();
          if (low === WETH_LOW) return amt;
          if (low === USDC_LOW) return (amt * E18) / (2_000n * E6);
          if (low === DAI_LOW) return amt / 2_000n;
          return null;
        },
        wethToTokenAmount: (tok: string, weth: bigint) => {
          const low = tok.toLowerCase();
          if (low === WETH_LOW) return weth;
          if (low === USDC_LOW) return (weth * 2_000n * E6) / E18;
          if (low === DAI_LOW) return weth * 2_000n;
          return null;
        },
      } as never,
      getFundingSession: () =>
        ({
          fundingLiquidityView: () => ({
            borrowable: (tok: string) => (tok.toLowerCase() === USDC_LOW ? CAP_B : 0n),
          }),
          fundingChoices: (tok: string, reqAmt?: bigint) => {
            if (tok.toLowerCase() !== USDC_LOW) return [];
            const out: Array<{
              readonly actionAdapterId: string;
              readonly fundingId: string;
              readonly maxBorrow: bigint;
              readonly liquidityResourceKey?: string;
            }> = [];
            if (reqAmt === undefined || reqAmt <= CAP_A) {
              out.push({
                actionAdapterId: "morpho-flash",
                fundingId: "morpho:usdc",
                maxBorrow: CAP_A,
              });
            }
            if (reqAmt === undefined || reqAmt <= CAP_B) {
              out.push({
                actionAdapterId: "balancer-flash",
                fundingId: "balancer:usdc",
                maxBorrow: CAP_B,
                liquidityResourceKey: TAIL_POOL.toLowerCase(),
              });
            }
            return out;
          },
          buildFundingRoot: (req: {
            asset: string;
            amount: bigint;
            preferredFundingId?: string;
            preferredActionAdapterId?: string;
            children: readonly ResolvedPlan["root"][];
          }): ResolvedPlan["root"] => {
            const useBal =
              req.preferredActionAdapterId === "balancer-flash" ||
              req.preferredFundingId === "balancer:usdc" ||
              req.amount > CAP_A;
            if (useBal) {
              return {
                adapterId: "balancer-flash",
                target: BALANCER_VAULT,
                tokenIn: req.asset,
                tokenOut: req.asset,
                amount: req.amount,
                params: { tokens: [req.asset], amounts: [req.amount] },
                children: [...req.children],
              };
            }
            return {
              adapterId: "morpho-flash",
              target: MORPHO,
              tokenIn: req.asset,
              tokenOut: req.asset,
              amount: req.amount,
              params: {},
              children: [...req.children],
            };
          },
        }) as never,
      getLegSession: (edge: TokenEdge) =>
        ({
          compileExecutionLeg: () => ({
            actionAdapterId: "test",
            program: progByEdge.get(edge.canonicalEdgeId!)!,
          }),
        }) as never,
      tokenEdgeById: edgeMap,
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executorRuntimeCode: V4_CODE.code,
      supportedFundingTokens: [WETH_LOW, USDC_LOW],
    });

  // Fresh compiler 1: compileCycleExecutionBatch with [AMT_LOW, AMT_HIGH]
  const batchCompiler = makeCompiler();
  const batchOut = batchCompiler.compileCycleExecutionBatch({
    edgeIds: ["cyc:usdc->dai", "cyc:dai->usdc"],
    amounts: [
      { amountIn: AMT_LOW, amountInWeth: (AMT_LOW * E18) / (2_000n * E6) },
      { amountIn: AMT_HIGH, amountInWeth: (AMT_HIGH * E18) / (2_000n * E6) },
    ],
    sourceBlock: HEADER.number,
    sourceBlockHash: HEADER.hash,
  });
  assert.equal(batchOut.length, 2, "batch compiler MUST emit BOTH 0.5x (with tail) and 5x (without tail) without dropping 5x");

  // Fresh compiler 2: individual per-amount compileCycleExecution for exact equivalence baseline
  const singleCompiler = makeCompiler();
  const singleLow = singleCompiler.compileCycleExecution({
    edgeIds: ["cyc:usdc->dai", "cyc:dai->usdc"],
    amountIn: AMT_LOW,
    amountInWeth: (AMT_LOW * E18) / (2_000n * E6),
    sourceBlock: HEADER.number,
    sourceBlockHash: HEADER.hash,
    alreadyRotated: true,
  });
  const singleHigh = singleCompiler.compileCycleExecution({
    edgeIds: ["cyc:usdc->dai", "cyc:dai->usdc"],
    amountIn: AMT_HIGH,
    amountInWeth: (AMT_HIGH * E18) / (2_000n * E6),
    sourceBlock: HEADER.number,
    sourceBlockHash: HEADER.hash,
    alreadyRotated: true,
  });
  assert.ok(singleLow && singleHigh);

  // Verify low amount kept profitTail (WETH profit + tailConversionEdgeId) and high amount dropped profitTail (USDC profit)
  assert.equal(batchOut[0]!.profitToken.toLowerCase(), WETH_LOW);
  assert.equal(batchOut[0]!.tailConversionEdgeId, "tail:usdc->weth");
  assert.equal(batchOut[1]!.profitToken.toLowerCase(), USDC_LOW);
  assert.equal(batchOut[1]!.tailConversionEdgeId, undefined);

  // Byte-for-byte equivalence vs per-amount compileCycleExecution!
  assert.equal(batchOut[0]!.executeCalldataHex, singleLow.executeCalldataHex);
  assert.equal(batchOut[0]!.profitToken, singleLow.profitToken);
  assert.equal(batchOut[0]!.tailConversionEdgeId, singleLow.tailConversionEdgeId);
  assert.equal(batchOut[1]!.executeCalldataHex, singleHigh.executeCalldataHex);
  assert.equal(batchOut[1]!.profitToken, singleHigh.profitToken);
  assert.equal(batchOut[1]!.tailConversionEdgeId, singleHigh.tailConversionEdgeId);

  // Defense-in-depth in VictimOverlayEvaluator: if a custom batch compiler drops 1 amount within maxFlashAmount,
  // evaluator calls compileCycleExecution ONLY for that 1 missing amount (never re-compiling the batch!).
  const head = makeHead(HEADER.number, HEADER.hash);
  const graph = createOverlayGraph();
  const propE = makeEdge("p-def", mkAddr(0xd201), WETH, USDC);
  const baseE = makeEdge("b-def", mkAddr(0xd202), USDC, WETH);
  applyEdgesToGraph(graph, head, [
    { edge: propE },
    { edge: baseE, amountIn: 1000n * E6, amountOut: (E18 * 10_600n) / 10_000n },
  ]);
  const singleFallbackAmounts: bigint[] = [];
  let batchCalls = 0;
  const mockMdbx = createMockMdbxBridge({
    onExecuteR3a(input) {
      return {
        kind: "executed",
        l2MdbxReads: 1,
        execMs: 0.2,
        cycles: input.cycles.map((c) => {
          const amts = (c.amountsHex ?? []).map((a) => BigInt(a));
          return {
            id: c.id ?? "",
            ok: true,
            bestAmountHex: hex(amts[0]!),
            bestGrossProfit: "0x0",
            bestGasUsed: "0x30000",
            bestPreBalance: "0x0",
            bestPostBalance: "0x0",
            trialsRun: amts.length,
            trials: amts.map((amt) => ({
              amountHex: hex(amt),
              ok: true,
              status: "0x1" as const,
              gasUsed: "0x30000",
              preBalance: "0x0",
              postBalance: "0x0",
              grossProfit: "0x0",
              returnData: "0x",
            })),
          };
        }),
      };
    },
  });
  const sim = new EthSimulateV1Simulator("http://127.0.0.1:1", EXECUTOR, OWNER, V4_CODE, true, undefined, {
    solverBatchProbe: true,
    v4DynamicOpcodes: true,
    mdbxBridge: mockMdbx.bridge,
  });
  const ev = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executorRuntimeCode: V4_CODE.code,
      simulator: sim,
      compileStartupPrefixInput: () => null,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 25n * E18, maxFlashAmountWeth: 25n * E18 },
      ],
      compileCycleExecutionBatch: ({ edgeIds, amounts }) => {
        batchCalls++;
        // Intentionally omit the last amount (simulating an upstream tail/funding omission)
        return amounts.slice(0, amounts.length - 1).map(({ amountIn, amountInWeth }) => {
          const plan = makeMorphoV4Plan(amountIn, mkAddr(0xd201), mkAddr(0xd202), "def");
          return {
            amountIn,
            amountInWeth,
            executeCalldataHex: sim.compileResolvedPlan(plan).calldata,
            profitToken: WETH,
            rotatedEdgeIds: edgeIds,
            maxFlashAmount: 25n * E18,
            plan,
          };
        });
      },
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => {
        const amt = amountIn ?? amountInWeth;
        singleFallbackAmounts.push(amt);
        const plan = makeMorphoV4Plan(amt, mkAddr(0xd201), mkAddr(0xd202), "def");
        return {
          executeCalldataHex: sim.compileResolvedPlan(plan).calldata,
          profitToken: WETH,
          rotatedEdgeIds: edgeIds,
          maxFlashAmount: 25n * E18,
          plan,
        };
      },
    },
    simRejectCache: new BlockScanSimRejectCache(),
    coarseGridWeth: COARSE_GRID_6,
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });
  await ev.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "p-def", amountIn: E18, amountOut: 1000n * E6 }],
  });
  assert.equal(batchCalls, 1, "batch compiler must be called once");
  const gridFallbackAmounts = singleFallbackAmounts.filter((a) => (COARSE_GRID_6 as readonly bigint[]).includes(a));
  assert.deepEqual(
    gridFallbackAmounts,
    [COARSE_GRID_6[5]],
    "defense-in-depth must fall back ONLY for the 1 missing grid amount without re-compiling the rest of the batch",
  );
  assert.equal(
    mockMdbx.r3aCalls[0]!.cycles[0]!.amountsHex!.length,
    6,
    "recovered missing amount must join the parametric R3a grid",
  );
});

// ============================================================================
// POST-ASTRA P0-02 + P0-08(C) + P1-01 + P1-02 + P1-03
// ============================================================================
test("P0-02/P0-08(C)/P1-01/P1-02/P1-03: signal forwarding, timeout cycleExecutions preservation, strict not_run/trialsRun/bestAmount validation, unknown summary status, and signed negative gross", async () => {
  // 1. P0-02: Verify `signal` is forwarded into tryExecuteR3aBatch, tryExecuteR2Envelopes, and tryPriceDirtyEdgesParallel
  const sigController = new AbortController();
  const mockSig = createMockMdbxBridge({
    onExecuteR3a(input) {
      assert.equal(input.signal, sigController.signal, "tryExecuteR3aBatch must receive active AbortSignal");
      const c = input.cycles[0]!;
      const amts = (c.amountsHex ?? []).map((a) => BigInt(a));
      return {
        kind: "executed",
        l2MdbxReads: 1,
        execMs: 0.2,
        cycles: [
          {
            id: c.id ?? "",
            ok: true,
            bestAmountHex: hex(amts[0]!),
            bestGrossProfit: hex(50_000_000_000_000_000n),
            bestGasUsed: "0x30000",
            bestPreBalance: "0x0",
            bestPostBalance: hex(50_000_000_000_000_000n),
            trialsRun: amts.length,
            trials: amts.map((amt) => ({
              amountHex: hex(amt),
              ok: true,
              status: "0x1" as const,
              gasUsed: "0x30000",
              preBalance: "0x0",
              postBalance: hex(50_000_000_000_000_000n),
              grossProfit: hex(50_000_000_000_000_000n),
              returnData: "0x",
            })),
          },
        ],
      };
    },
    onExecuteR2(input) {
      assert.ok(input.signal instanceof AbortSignal, "tryExecuteR2Envelopes must receive active AbortSignal");
      return {
        kind: "executed",
        l2MdbxReads: 1,
        execMs: 0.1,
        outcomes: input.envelopes.map((env) =>
          env.calls.length === 3
            ? {
                id: env.id,
                ok: true,
                calls: [
                  { status: "0x1" as const, gasUsed: "0x7000", returnData: word(0n) },
                  { status: "0x1" as const, gasUsed: "0x35000", returnData: "0x" },
                  { status: "0x1" as const, gasUsed: "0x7000", returnData: word(50_000_000_000_000_000n) },
                ],
              }
            : {
                id: env.id,
                ok: true,
                calls: [{ status: "0x1" as const, gasUsed: "0x35000", returnData: "0x" }],
              },
        ),
      };
    },
    onPriceDirtyEdges(input) {
      assert.ok(input.signal instanceof AbortSignal, "tryPriceDirtyEdgesParallel must receive active AbortSignal");
      return {
        kind: "executed",
        l2MdbxReads: 1,
        execMs: 0.1,
        outcomes: input.edges.map((e) => ({
          id: e.id,
          ok: true,
          status: "0x1" as const,
          gasUsed: "0x20000",
          returnData: "0x",
        })),
      };
    },
  });
  const sigSim = new EthSimulateV1Simulator("http://127.0.0.1:1", EXECUTOR, OWNER, V4_CODE, true, undefined, {
    solverBatchProbe: true,
    v4DynamicOpcodes: true,
    mdbxBridge: mockSig.bridge,
  });
  const p0 = makeMorphoV4Plan(COARSE_GRID_6[0]!, mkAddr(0xe101), mkAddr(0xe102), "sig");
  const p1 = makeMorphoV4Plan(COARSE_GRID_6[1]!, mkAddr(0xe101), mkAddr(0xe102), "sig");
  await sigSim.simulateParametricCycles(
    [
      {
        profitToken: WETH,
        maxAmountIn: 10n * E18,
        fineCount: 0,
        coarsePlans: [p0, p1],
        materializePlanAtAmount: (amt) => ({ plan: makeMorphoV4Plan(amt, mkAddr(0xe101), mkAddr(0xe102), "sig") }),
      },
    ],
    makeCtx({ signal: sigController.signal }),
  );
  await sigSim.simulate(p0, makeCtx({ signal: sigController.signal }));
  assert.equal(mockSig.r3aCalls.length, 1);
  assert.equal(mockSig.r3aCalls[0]!.signal, sigController.signal);
  assert.ok(mockSig.r2Calls.length >= 2, "both standalone gas and 3-call simulate must pass signal");
  assert.equal(mockSig.r2Calls[0]!.signal, sigController.signal);
  assert.equal(mockSig.r2Calls[1]!.signal, sigController.signal);

  // 2. P0-08(C): Timeout BEFORE R3a dispatch AND abort WHILE R3a is in-flight MUST preserve cycleExecutions
  const head = makeHead(HEADER.number, HEADER.hash);
  const graph = createOverlayGraph();
  const rows: Array<{ edge: TokenEdge; amountIn?: bigint; amountOut?: bigint }> = [];
  const quotes: BackrunPostVictimEdgeQuote[] = [];
  for (let i = 0; i < 3; i++) {
    const tok = mkAddr(0xe200 + i);
    const pA = mkAddr(0xe300 + i);
    const pB = mkAddr(0xe400 + i);
    rows.push({ edge: makeEdge(`tp-${i}`, pA, WETH, tok) });
    rows.push({ edge: makeEdge(`tb-${i}`, pB, tok, WETH), amountIn: 1000n * E6, amountOut: (E18 * 10_600n) / 10_000n });
    quotes.push({ edgeId: `tp-${i}`, amountIn: E18, amountOut: 1000n * E6 });
  }
  applyEdgesToGraph(graph, head, rows);

  // 2a: Pre-dispatch expiry (aborted during prepareEdges right after candidate selection)
  const preDispatchAbort = new AbortController();
  const evPre = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executorRuntimeCode: V4_CODE.code,
      simulator: sigSim,
      compileStartupPrefixInput: () => null,
      prepareEdges: async () => {
        preDispatchAbort.abort(new Error("preempted before build"));
      },
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => {
        const plan = makeMorphoV4Plan(amountIn ?? amountInWeth, mkAddr(0xe300), mkAddr(0xe400), "pre");
        return {
          executeCalldataHex: sigSim.compileResolvedPlan(plan).calldata,
          profitToken: WETH,
          rotatedEdgeIds: edgeIds,
          maxFlashAmount: 10n * E18,
          plan,
        };
      },
    },
    simRejectCache: new BlockScanSimRejectCache(),
    coarseGridWeth: COARSE_GRID_6,
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });
  const repPre = await evPre.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 1,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: quotes,
    signal: preDispatchAbort.signal,
  });
  assert.equal(repPre.outcome, "deadline_or_aborted");
  assert.equal(repPre.recordingFacts?.cycleExecutions.length, 3, "pre-dispatch abort MUST preserve all 3 selected cycles");
  for (const cyc of repPre.recordingFacts!.cycleExecutions) {
    assert.equal(cyc.mode, "not_run");
    assert.equal(cyc.amounts.length, 6);
    for (const a of cyc.amounts) {
      assert.equal(a.status, "not_run");
      assert.equal(a.grossProfitWeth, undefined);
      assert.equal(a.gasUsed, undefined);
    }
  }

  // 2b: In-flight R3a abort (simulateParametricCycles rejects after dispatch -> amounts marked `"unknown"`)
  const inflightAbort = new AbortController();
  const evInflight = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executorRuntimeCode: V4_CODE.code,
      simulator: {
        isTwoStageMdbxR3aActive: () => true,
        compileResolvedPlan: (plan: ResolvedPlan) => sigSim.compileResolvedPlan(plan),
        simulateParametricCycles: async () => {
          inflightAbort.abort(new Error("r3a inflight preempt"));
          throw new Error("final simulation signal aborted");
        },
      } as unknown as EthSimulateV1Simulator,
      compileStartupPrefixInput: () => null,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => {
        const plan = makeMorphoV4Plan(amountIn ?? amountInWeth, mkAddr(0xe300), mkAddr(0xe400), "inf");
        return {
          executeCalldataHex: sigSim.compileResolvedPlan(plan).calldata,
          profitToken: WETH,
          rotatedEdgeIds: edgeIds,
          maxFlashAmount: 10n * E18,
          plan,
        };
      },
    },
    simRejectCache: new BlockScanSimRejectCache(),
    coarseGridWeth: COARSE_GRID_6,
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });
  const repInf = await evInflight.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 2,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: quotes,
    signal: inflightAbort.signal,
  });
  assert.equal(repInf.outcome, "deadline_or_aborted");
  assert.equal(repInf.recordingFacts?.cycleExecutions.length, 3, "in-flight R3a abort MUST preserve all 3 selected cycles");
  for (const cyc of repInf.recordingFacts!.cycleExecutions) {
    assert.equal(cyc.mode, "not_run");
    assert.equal(cyc.amounts.length, 6);
    for (const a of cyc.amounts) {
      assert.equal(a.status, "unknown", "in-flight R3a abort must record status='unknown' without guessing ok/not_run");
      assert.equal(a.grossProfitWeth, undefined);
      assert.equal(a.gasUsed, undefined);
    }
  }

  // 3. P1-01: Strict fail-closed validation on malformed not_run / trialsRun / bestAmount in decodeMdbxTwoStageCycle
  const spyFb = await startSpyRpcServer((req) => {
    const simReq = req.params[0] as { blockStateCalls: Array<{ calls: Array<{ data: string }> }> };
    const calls = simReq.blockStateCalls[0]!.calls;
    return makeCheckedSimBlock(
      req.params,
      calls.map((c) => {
        const items = decodeParametricBatchItems(c.data);
        return {
          status: "0x1",
          gasUsed: "0x200000",
          returnData: encodeMockSolverParametricReturnData(
            items.map((it) => ({
              status: "success" as const,
              bestAmount: it.coarseAmounts[1]!,
              gasUsed: 150_000n,
              preBalance: 1000n,
              postBalance: 1000n + 20_000_000_000_000_000n,
              trialsRun: it.coarseAmounts.length,
              seedStatus: "success" as const,
            })),
          ),
        };
      }),
      HEADER.hash,
    );
  });
  try {
    const malformedCases: Array<{ readonly label: string; readonly cycle: MdbxR3aResult extends { cycles: (infer C)[] } ? C : never }> = [
      {
        label: "not_run with status=0x1",
        cycle: {
          id: "c0",
          ok: true,
          prunedStage: "stage_a",
          trialsRun: 1,
          trials: [
            { amountHex: hex(COARSE_GRID_6[0]!), ok: true, status: "0x0", gasUsed: "0x8000", returnData: "0x", error: "revert" },
            { amountHex: hex(COARSE_GRID_6[1]!), ok: true, notRun: true, status: "0x1" },
          ],
        },
      },
      {
        label: "not_run with preBalance",
        cycle: {
          id: "c0",
          ok: true,
          prunedStage: "stage_a",
          trialsRun: 1,
          trials: [
            { amountHex: hex(COARSE_GRID_6[0]!), ok: true, status: "0x0", gasUsed: "0x8000", returnData: "0x", error: "revert" },
            { amountHex: hex(COARSE_GRID_6[1]!), ok: true, notRun: true, status: "not_run", preBalance: "0x0" },
          ],
        },
      },
      {
        label: "trialsRun != executedTrialCount on vector with not_run",
        cycle: {
          id: "c0",
          ok: true,
          prunedStage: "stage_a",
          trialsRun: 2,
          trials: [
            { amountHex: hex(COARSE_GRID_6[0]!), ok: true, status: "0x0", gasUsed: "0x8000", returnData: "0x", error: "revert" },
            { amountHex: hex(COARSE_GRID_6[1]!), ok: true, notRun: true, status: "not_run" },
          ],
        },
      },
      {
        label: "bestAmountHex points to not_run trial",
        cycle: {
          id: "c0",
          ok: true,
          bestAmountHex: hex(COARSE_GRID_6[1]!),
          bestGrossProfit: hex(10_000_000_000_000_000n),
          bestGasUsed: "0x30000",
          bestPreBalance: "0x0",
          bestPostBalance: hex(10_000_000_000_000_000n),
          trialsRun: 1,
          trials: [
            { amountHex: hex(COARSE_GRID_6[0]!), ok: true, status: "0x1", gasUsed: "0x30000", preBalance: "0x0", postBalance: "0x0", grossProfit: "0x0", returnData: "0x" },
            { amountHex: hex(COARSE_GRID_6[1]!), ok: true, notRun: true, status: "not_run" },
          ],
        },
      },
    ];
    for (const mc of malformedCases) {
      const beforeRpcCount = spyFb.calls.length;
      const badBridge = createMockMdbxBridge({
        onExecuteR3a: () => ({
          kind: "executed",
          l2MdbxReads: 1,
          execMs: 0.1,
          cycles: [mc.cycle],
        }),
      });
      const badSim = new EthSimulateV1Simulator(spyFb.url, EXECUTOR, OWNER, V4_CODE, true, undefined, {
        solverBatchProbe: true,
        v4DynamicOpcodes: true,
        mdbxBridge: badBridge.bridge,
      });
      const outs = await badSim.simulateParametricCycles(
        [
          {
            profitToken: WETH,
            maxAmountIn: 10n * E18,
            fineCount: 0,
            coarsePlans: [p0, p1],
            materializePlanAtAmount: (amt) => ({ plan: makeMorphoV4Plan(amt, mkAddr(0xe101), mkAddr(0xe102), "sig") }),
          },
        ],
        makeCtx(),
      );
      assert.ok(
        spyFb.calls.length > beforeRpcCount,
        `P1-01 malformed case (${mc.label}) MUST fail closed to SolverBatchProbe/HTTP`,
      );
      // 4. P1-02: Verify legacy SolverBatchProbe fallback marks unobserved non-winner tier as `"unknown"`!
      const fallbackFacts = outs[0]!.trialFacts!;
      const tier0Fact = fallbackFacts.find((f) => f.amountInRaw === COARSE_GRID_6[0]);
      const tier1Fact = fallbackFacts.find((f) => f.amountInRaw === COARSE_GRID_6[1]);
      assert.equal(tier0Fact?.status, "unknown", "legacy summary non-winner tier must be status='unknown'");
      assert.equal(tier0Fact?.grossProfitRaw, undefined);
      assert.equal(tier1Fact?.status, "ok", "legacy summary observed winner tier must be status='ok'");
    }
  } finally {
    await spyFb.close();
  }

  // 5. P1-03: Preserve signed negative grossProfitRaw & grossProfitWeth without triggering profitability/submission
  const NEG_GROSS = -150_000_000_000_000n;
  const negBridge = createMockMdbxBridge({
    onExecuteR3a(input) {
      return {
        kind: "executed",
        l2MdbxReads: 1,
        execMs: 0.2,
        cycles: input.cycles.map((c) => {
          const amts = (c.amountsHex ?? []).map((a) => BigInt(a));
          return {
            id: c.id ?? "",
            ok: true,
            prunedStage: "stage_a" as const,
            trialsRun: 1,
            trials: amts.map((amt, idx) =>
              idx === 0
                ? {
                    amountHex: hex(amt),
                    ok: true,
                    status: "0x1" as const,
                    gasUsed: "0x25000",
                    preBalance: hex(1_000_000_000_000_000n),
                    postBalance: hex(1_000_000_000_000_000n + NEG_GROSS),
                    grossProfit: NEG_GROSS.toString(),
                    returnData: "0x",
                  }
                : { amountHex: hex(amt), ok: true, notRun: true, status: "not_run" as const },
            ),
          };
        }),
      };
    },
  });
  const negSim = new EthSimulateV1Simulator("http://127.0.0.1:1", EXECUTOR, OWNER, V4_CODE, true, undefined, {
    solverBatchProbe: true,
    v4DynamicOpcodes: true,
    mdbxBridge: negBridge.bridge,
  });
  const negGraph = createOverlayGraph();
  applyEdgesToGraph(negGraph, head, [
    { edge: makeEdge("np-0", mkAddr(0xe501), WETH, USDC) },
    { edge: makeEdge("nb-0", mkAddr(0xe502), USDC, WETH), amountIn: 1000n * E6, amountOut: (E18 * 10_600n) / 10_000n },
  ]);
  const negEv = new VictimOverlayEvaluator({
    rpc: dummyRpc,
    graph: negGraph,
    classifyVictimLogs: dummyClassify,
    standingMarkerPath: "/nonexistent-standing-marker",
    routeCompiler: {
      executorAddress: EXECUTOR,
      ownerAddress: OWNER,
      executorRuntimeCode: V4_CODE.code,
      simulator: negSim,
      compileStartupPrefixInput: () => null,
      resolveCycleFlashRotations: (edgeIds) => [
        { rotatedEdgeIds: edgeIds, flashToken: WETH, maxFlashAmount: 10n * E18, maxFlashAmountWeth: 10n * E18 },
      ],
      compileCycleExecution: ({ edgeIds, amountIn, amountInWeth }) => {
        const plan = makeMorphoV4Plan(amountIn ?? amountInWeth, mkAddr(0xe501), mkAddr(0xe502), "neg");
        return {
          executeCalldataHex: negSim.compileResolvedPlan(plan).calldata,
          profitToken: WETH,
          rotatedEdgeIds: edgeIds,
          maxFlashAmount: 10n * E18,
          plan,
        };
      },
    },
    simRejectCache: new BlockScanSimRejectCache(),
    coarseGridWeth: COARSE_GRID_6,
    enableWave2Refine: false,
    getOwnerAvailableEthWei: () => 5n * E18,
  });
  const negRep = await negEv.evaluateStateOverride({
    streamName: "bombora",
    snapshotSeq: 9,
    head,
    stateDiff: feederStateDiff,
    pricedEdgeIds: [],
    preCachedQuotes: [{ edgeId: "np-0", amountIn: E18, amountOut: 1000n * E6 }],
  });
  assert.equal(negRep.outcome, "no_profitable_amount", "negative gross execution must NEVER trigger profitable_opportunity");
  assert.equal(negRep.winningWave, undefined);
  const negTier0 = negRep.recordingFacts!.cycleExecutions[0]!.amounts.find((a) => a.amountInRaw === COARSE_GRID_6[0]);
  assert.equal(negTier0?.status, "ok", "clean negative-gross execution must record status='ok'");
  assert.equal(negTier0?.grossProfitWeth, NEG_GROSS, "signed negative grossProfitWeth MUST be preserved (never clamped to 0n)");
  assert.ok((negTier0?.estNetWei ?? 0n) < NEG_GROSS, "signed estNetWei must reflect loss + gas");
});
