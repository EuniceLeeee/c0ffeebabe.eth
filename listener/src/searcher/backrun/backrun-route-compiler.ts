import { createHash } from "node:crypto";
import "../../adapters/index.js";
import { compilePlan } from "../../shared/compiler/compiler.js";
import {
  supportsBotVmNativeCoinbaseSweep,
  supportsBotVmV3FastOpcodes,
  supportsBotVmV4DynamicOpcodes,
} from "../../shared/coinbase-bribe.js";
import { isHop0ExactInFlashCapableProgram } from "../../shared/executor/botvm-v4-dynamic-compiler.js";
import { ADDR } from "../../shared/constants/addresses.js";
import {
  buildExecuteCalldata,
  buildRawExecuteCalldata,
  canUseRawExecuteCalldata,
  loadBotVmRuntimeCode,
} from "../../shared/executor/botvm-executor.js";
import { resolveBlockScanExecutionRounding } from "../../shared/executor/amount-rounding.js";
import {
  lowerResolvedPlanToDirectScript,
  type StaticLoweringSimLog,
} from "../../shared/executor/botvm-static-lowering.js";
import type { ResolvedPlanNode } from "../../shared/types/plan.js";
import type { ExecutionLegSession } from "../execution/execution-leg-policy.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import {
  buildStartupBatchItem,
  encodeStartupBatchCalldata,
  STARTUP_BATCH_ITEM_GAS_CAP,
  type CompiledStartupBatchItem,
} from "../simulator/startup-prefix-batch-probe.js";
import type {
  BackrunRouteCompilerTemplateExports,
  CompileCycleTemplateOnlyInput,
  CompiledCycleTemplateOnly,
  PropAmmR2ProbeSpec,
  R2ProbeRegistrationAudit,
} from "../simulator/state-stream-contracts.js";

export type {
  BackrunRouteCompilerTemplateExports,
  CompileCycleTemplateOnlyInput,
  CompiledCycleTemplateOnly,
  PropAmmR2ProbeSpec,
  R2ProbeRegistrationAudit,
};
import {
  compileStartupPrefix,
  type StartupPrefixInput,
  type StartupPrefixLeg,
} from "../simulator/startup-prefix-program.js";
import type { ResolvedPlan } from "../solver/solver.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { BackrunOverlayGraph } from "./backrun-overlay-graph.js";
import type { BackrunRouteCompiler } from "./victim-evaluator.js";

const WETH_LOWER = ADDR.WETH.toLowerCase();
const DEFAULT_QUOTE_PROBE_WETH = 20_000_000_000_000_000n; // 0.02 WETH reference notional
const MIN_NON_DUST_FLASH_WETH = 10_000_000_000_000_000n; // 0.01 WETH minimum non-dust threshold
const PARAMETRIC_TEMPLATE_CACHE_MAX = 256;
const MAX_UINT128 = (1n << 128n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;
const MASK_64 = 0xffffffffffffffffn;
const PROBE_XOR_MASK = 0x123456789abcdef1n;

const STANDARD_PLAN_NODE_KEYS = new Set([
  "adapterId",
  "target",
  "tokenIn",
  "tokenOut",
  "amount",
  "params",
  "children",
]);

const FEE_GUARD_PARAM_KEYS = new Set(["fee", "feeRate", "feeBps", "premium"]);

type PlanNodePatchKind = "amount" | "minReturn";

interface PlanNodeParamPatch {
  readonly key: string;
  readonly kind: PlanNodePatchKind;
}

interface PlanNodeTemplate {
  readonly base: ResolvedPlanNode;
  readonly amountPatch?: PlanNodePatchKind;
  readonly paramPatches: readonly PlanNodeParamPatch[];
  readonly children: readonly PlanNodeTemplate[];
}

interface BasePlanTemplate {
  readonly rootTemplate: PlanNodeTemplate;
  readonly profitToken: string;
  readonly templateName: string;
}

interface ParametricTemplateEntry {
  readonly nonParametric: false;
  readonly templateBytes: Buffer;
  readonly templateCalldataHex: string;
  readonly amountOffsets: readonly number[];
  readonly minReturnOffsets: readonly number[];
  readonly amountOffsets16: readonly number[];
  readonly maxValidAmount: bigint;
  readonly basePlanTemplate: BasePlanTemplate;
}

interface NonParametricTemplateEntry {
  readonly nonParametric: true;
}

type ParametricTemplateCacheEntry = ParametricTemplateEntry | NonParametricTemplateEntry;

interface PendingTemplateProbe {
  readonly amountIn: bigint;
  readonly executeCalldataHex: string;
  readonly calldataBytes: Buffer;
  readonly root: ResolvedPlanNode;
  readonly plan: ResolvedPlan;
  readonly templateName: string;
}

export interface CompiledParametricTemplate {
  readonly templateCalldataHex: string;
  readonly amountOffsets: readonly number[];
  readonly minReturnOffsets: readonly number[];
  readonly profitToken: string;
  readonly rotatedEdgeIds: readonly string[];
  readonly maxFlashAmount: bigint;
  readonly maxFlashAmountWeth?: bigint;
  readonly fundingId?: string;
  readonly actionAdapterId: string;
  readonly leavesStandingPosition: boolean;
}

function writeUint256BE(buf: Buffer, offset: number, value: bigint): void {
  buf.writeBigUInt64BE((value >> 192n) & MASK_64, offset);
  buf.writeBigUInt64BE((value >> 128n) & MASK_64, offset + 8);
  buf.writeBigUInt64BE((value >> 64n) & MASK_64, offset + 16);
  buf.writeBigUInt64BE(value & MASK_64, offset + 24);
}

function writeUint128BE(buf: Buffer, offset: number, value: bigint): void {
  buf.writeBigUInt64BE((value >> 64n) & MASK_64, offset);
  buf.writeBigUInt64BE(value & MASK_64, offset + 8);
}

function bigintToBe32(value: bigint): Buffer {
  const buf = Buffer.allocUnsafe(32);
  writeUint256BE(buf, 0, value);
  return buf;
}

function bigintToBe16(value: bigint): Buffer {
  const buf = Buffer.allocUnsafe(16);
  writeUint128BE(buf, 0, value);
  return buf;
}

function hexToBuffer(hex: string): Buffer | null {
  if (!hex.startsWith("0x")) return null;
  const body = hex.slice(2);
  if ((body.length & 1) !== 0) return null;
  const buf = Buffer.from(body, "hex");
  if (buf.length * 2 !== body.length) return null;
  return buf;
}

function hashRuntimeLegs(
  legs: ReadonlyArray<{
    readonly tokenIn: string;
    readonly tokenOut: string;
    readonly program: string;
    readonly inputMode?: "maximum";
  }>,
  profitTailLegsJson?: string,
): string {
  const h = createHash("sha256");
  for (const leg of legs) {
    h.update(leg.tokenIn);
    h.update("\u001f");
    h.update(leg.tokenOut);
    h.update("\u001f");
    h.update(leg.program);
    h.update("\u001f");
    if (leg.inputMode !== undefined) h.update(leg.inputMode);
    h.update("\u001e");
  }
  if (profitTailLegsJson !== undefined) {
    h.update("\u001d");
    h.update(profitTailLegsJson);
  }
  return h.digest("hex");
}

function buildParametricTemplateCacheKey(
  sourceBlockHashLower: string,
  fundingId: string | undefined,
  actionAdapterId: string,
  flashToken: string,
  targetEdgeIds: readonly string[],
  legsHash: string,
): string {
  return `${sourceBlockHashLower}|${fundingId ?? ""}|${actionAdapterId}|${flashToken.toLowerCase()}|${targetEdgeIds.join(">")}|${legsHash}`;
}

function deriveProbeAmount(a0: bigint, maxFlashAmount: bigint, preferUint128Cap: boolean): bigint | null {
  const maxCap =
    preferUint128Cap && a0 <= MAX_UINT128 && maxFlashAmount > MAX_UINT128
      ? MAX_UINT128
      : maxFlashAmount;
  if (maxCap < 2n) return null;
  const candidates: bigint[] = [];
  const xored = a0 ^ PROBE_XOR_MASK;
  if (xored >= 1n && xored <= maxCap && xored !== a0) {
    candidates.push(xored);
  }
  if (maxCap > 3n) {
    const bitLen = BigInt(maxCap.toString(2).length);
    const lowMask = (1n << (bitLen - 1n)) - 1n;
    const masked = a0 ^ (PROBE_XOR_MASK & lowMask);
    if (masked >= 1n && masked <= maxCap && masked !== a0) {
      candidates.push(masked);
    }
  }
  if (maxCap !== a0 && maxCap >= 1n) {
    candidates.push(maxCap);
  }
  const flipped = a0 ^ 1n;
  if (flipped >= 1n && flipped <= maxCap && flipped !== a0) {
    candidates.push(flipped);
  }
  if (a0 !== 1n) candidates.push(1n);
  if (a0 !== 2n && 2n <= maxCap) candidates.push(2n);

  for (const c of candidates) {
    const diff = c > a0 ? c - a0 : a0 - c;
    if (diff >= 2n) return c;
  }
  return candidates[0] ?? null;
}

function isNonZeroFeeParam(value: unknown): boolean {
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "" || trimmed === "0" || trimmed === "0x0" || trimmed === "0x00") return false;
    try {
      return BigInt(trimmed) !== 0n;
    } catch {
      return true;
    }
  }
  return false;
}

function extractPlanNodeTemplate(
  n0: ResolvedPlanNode,
  n1: ResolvedPlanNode,
  a0: bigint,
  a1: bigint,
): PlanNodeTemplate | null {
  if (
    n0.adapterId !== n1.adapterId ||
    n0.target !== n1.target ||
    n0.tokenIn !== n1.tokenIn ||
    n0.tokenOut !== n1.tokenOut ||
    n0.children.length !== n1.children.length
  ) {
    return null;
  }
  const keys0 = Object.keys(n0);
  const keys1 = Object.keys(n1);
  if (keys0.length !== keys1.length) return null;
  for (const k of keys0) {
    if (!STANDARD_PLAN_NODE_KEYS.has(k) || !(k in n1)) return null;
  }

  let amountPatch: PlanNodePatchKind | undefined;
  if (n0.amount !== n1.amount) {
    if (n0.amount === a0 && n1.amount === a1) {
      amountPatch = "amount";
    } else if (n0.amount === a0 + 1n && n1.amount === a1 + 1n) {
      amountPatch = "minReturn";
    } else {
      return null;
    }
  }

  const pKeys0 = Object.keys(n0.params);
  const pKeys1 = Object.keys(n1.params);
  if (pKeys0.length !== pKeys1.length) return null;
  const paramPatches: PlanNodeParamPatch[] = [];
  for (const k of pKeys0) {
    if (!Object.prototype.hasOwnProperty.call(n1.params, k)) return null;
    const v0 = n0.params[k];
    const v1 = n1.params[k];
    if (FEE_GUARD_PARAM_KEYS.has(k) && (isNonZeroFeeParam(v0) || isNonZeroFeeParam(v1))) {
      return null;
    }
    if (typeof v0 === "bigint" && typeof v1 === "bigint") {
      if (v0 === v1) continue;
      if (v0 === a0 && v1 === a1) {
        paramPatches.push({ key: k, kind: "amount" });
      } else if (v0 === a0 + 1n && v1 === a1 + 1n) {
        paramPatches.push({ key: k, kind: "minReturn" });
      } else {
        return null;
      }
    } else if (v0 === v1) {
      continue;
    } else if (v0 instanceof Uint8Array && v1 instanceof Uint8Array) {
      if (v0.length !== v1.length) return null;
      for (let i = 0; i < v0.length; i++) {
        if (v0[i] !== v1[i]) return null;
      }
    } else if (Array.isArray(v0) && Array.isArray(v1)) {
      if (v0.length !== v1.length) return null;
      for (let i = 0; i < v0.length; i++) {
        if (v0[i] !== v1[i]) return null;
      }
    } else {
      return null;
    }
  }

  const children: PlanNodeTemplate[] = [];
  for (let i = 0; i < n0.children.length; i++) {
    const childTmpl = extractPlanNodeTemplate(n0.children[i]!, n1.children[i]!, a0, a1);
    if (!childTmpl) return null;
    children.push(childTmpl);
  }

  return {
    base: n0,
    ...(amountPatch !== undefined ? { amountPatch } : {}),
    paramPatches,
    children,
  };
}

function materializePlanNodeFromTemplate(
  tmpl: PlanNodeTemplate,
  amountIn: bigint,
): ResolvedPlanNode {
  const minReturn = amountIn + 1n;
  const amount =
    tmpl.amountPatch === "amount"
      ? amountIn
      : tmpl.amountPatch === "minReturn"
        ? minReturn
        : tmpl.base.amount;
  const params = { ...tmpl.base.params };
  for (const patch of tmpl.paramPatches) {
    params[patch.key] = patch.kind === "amount" ? amountIn : minReturn;
  }
  const children =
    tmpl.children.length === 0
      ? []
      : tmpl.children.map((c) => materializePlanNodeFromTemplate(c, amountIn));
  return {
    adapterId: tmpl.base.adapterId,
    target: tmpl.base.target,
    tokenIn: tmpl.base.tokenIn,
    tokenOut: tmpl.base.tokenOut,
    amount,
    params,
    children,
  };
}

function firstDiffIndex(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return i;
  }
  return -1;
}

function sliceMatchesPair(
  bytes0: Uint8Array,
  bytes1: Uint8Array,
  offset: number,
  expected0: Uint8Array,
  expected1: Uint8Array,
): boolean {
  const len = expected0.length;
  if (offset < 0 || offset + len > bytes0.length) return false;
  for (let k = 0; k < len; k++) {
    if (bytes0[offset + k] !== expected0[k] || bytes1[offset + k] !== expected1[k]) {
      return false;
    }
  }
  return true;
}

function patchTemplateCalldataBytes(
  entry: Pick<ParametricTemplateEntry, "templateBytes" | "amountOffsets" | "minReturnOffsets" | "amountOffsets16">,
  amountIn: bigint,
): Buffer {
  const buf = Buffer.from(entry.templateBytes);
  const minReturn = amountIn + 1n;
  for (let i = 0; i < entry.amountOffsets.length; i++) {
    writeUint256BE(buf, entry.amountOffsets[i]!, amountIn);
  }
  for (let i = 0; i < entry.minReturnOffsets.length; i++) {
    writeUint256BE(buf, entry.minReturnOffsets[i]!, minReturn);
  }
  for (let i = 0; i < entry.amountOffsets16.length; i++) {
    writeUint128BE(buf, entry.amountOffsets16[i]!, amountIn);
  }
  return buf;
}

function extractParametricTemplate(input: {
  readonly a0: bigint;
  readonly bytes0: Buffer;
  readonly root0: ResolvedPlanNode;
  readonly a1: bigint;
  readonly bytes1: Buffer;
  readonly root1: ResolvedPlanNode;
  readonly profitToken: string;
  readonly templateName: string;
  readonly v4DynamicSupported: boolean;
}): ParametricTemplateEntry | null {
  const { a0, bytes0, root0, a1, bytes1, root1, profitToken, templateName, v4DynamicSupported } = input;
  if (a0 <= 0n || a1 <= 0n || a0 === a1) return null;
  if (a0 + 1n > MAX_UINT256 || a1 + 1n > MAX_UINT256) return null;
  if (bytes0.length !== bytes1.length || bytes0.length < 16) return null;

  const rootTemplate = extractPlanNodeTemplate(root0, root1, a0, a1);
  if (!rootTemplate) return null;

  const amt0_32 = bigintToBe32(a0);
  const amt1_32 = bigintToBe32(a1);
  const min0_32 = bigintToBe32(a0 + 1n);
  const min1_32 = bigintToBe32(a1 + 1n);
  const firstDiffAmt32 = firstDiffIndex(amt0_32, amt1_32);
  const firstDiffMin32 = firstDiffIndex(min0_32, min1_32);
  if (firstDiffAmt32 < 0 || firstDiffMin32 < 0) return null;

  const canMatch16 = a0 <= MAX_UINT128 && a1 <= MAX_UINT128;
  const amt0_16 = canMatch16 ? bigintToBe16(a0) : null;
  const amt1_16 = canMatch16 ? bigintToBe16(a1) : null;
  const firstDiffAmt16 = amt0_16 && amt1_16 ? firstDiffIndex(amt0_16, amt1_16) : -1;

  const amountOffsets: number[] = [];
  const minReturnOffsets: number[] = [];
  const amountOffsets16: number[] = [];

  let pos = 0;
  let lastEnd = 0;
  while (pos < bytes0.length) {
    if (bytes0[pos] === bytes1[pos]) {
      pos++;
      continue;
    }

    const candAmt32Off = pos - firstDiffAmt32;
    const matchAmt32 =
      candAmt32Off >= lastEnd &&
      sliceMatchesPair(bytes0, bytes1, candAmt32Off, amt0_32, amt1_32);

    const candMin32Off = pos - firstDiffMin32;
    const matchMin32 =
      candMin32Off >= lastEnd &&
      sliceMatchesPair(bytes0, bytes1, candMin32Off, min0_32, min1_32);

    let candAmt16Off = -1;
    let matchAmt16 = false;
    if (canMatch16 && amt0_16 && amt1_16 && firstDiffAmt16 >= 0) {
      candAmt16Off = pos - firstDiffAmt16;
      // Only accept 16-byte uint128 slots explicitly preceded by BotVM v4 DYN_CONST opcode `0x14 0x04`.
      matchAmt16 =
        candAmt16Off >= lastEnd &&
        candAmt16Off >= 2 &&
        bytes0[candAmt16Off - 2] === 0x14 &&
        bytes0[candAmt16Off - 1] === 0x04 &&
        bytes1[candAmt16Off - 2] === 0x14 &&
        bytes1[candAmt16Off - 1] === 0x04 &&
        sliceMatchesPair(bytes0, bytes1, candAmt16Off, amt0_16, amt1_16);
    }

    const matchCount = (matchAmt32 ? 1 : 0) + (matchMin32 ? 1 : 0) + (matchAmt16 ? 1 : 0);
    if (matchCount !== 1) {
      return null;
    }

    if (matchAmt32) {
      amountOffsets.push(candAmt32Off);
      lastEnd = candAmt32Off + 32;
      pos = lastEnd;
    } else if (matchMin32) {
      minReturnOffsets.push(candMin32Off);
      lastEnd = candMin32Off + 32;
      pos = lastEnd;
    } else {
      amountOffsets16.push(candAmt16Off);
      lastEnd = candAmt16Off + 16;
      pos = lastEnd;
    }
  }

  if (amountOffsets.length === 0 && minReturnOffsets.length === 0 && amountOffsets16.length === 0) {
    return null;
  }

  const templateBytes = Buffer.from(bytes0);
  for (const off of amountOffsets) {
    templateBytes.fill(0, off, off + 32);
  }
  for (const off of minReturnOffsets) {
    templateBytes.fill(0, off, off + 32);
  }
  for (const off of amountOffsets16) {
    templateBytes.fill(0, off, off + 16);
  }

  // Self-verify round-trip exactness at both probe points before admitting to cache.
  const entry: ParametricTemplateEntry = {
    nonParametric: false,
    templateBytes,
    templateCalldataHex: `0x${templateBytes.toString("hex")}`,
    amountOffsets,
    minReturnOffsets,
    amountOffsets16,
    maxValidAmount:
      amountOffsets16.length > 0 || (v4DynamicSupported && a0 <= MAX_UINT128 && a1 <= MAX_UINT128)
        ? MAX_UINT128
        : MAX_UINT256 - 1n,
    basePlanTemplate: {
      rootTemplate,
      profitToken,
      templateName,
    },
  };
  if (
    Buffer.compare(patchTemplateCalldataBytes(entry, a0), bytes0) !== 0 ||
    Buffer.compare(patchTemplateCalldataBytes(entry, a1), bytes1) !== 0
  ) {
    return null;
  }
  return entry;
}

export interface CycleFlashRotationCandidate {
  readonly rotatedEdgeIds: readonly string[];
  readonly flashToken: string;
  readonly maxFlashAmount: bigint;
  readonly maxFlashAmountWeth: bigint;
  readonly hop0FlashSwapCapable?: boolean;
}

export interface BackrunRouteCompilerOptions {
  readonly graph: BackrunOverlayGraph;
  readonly getFundingSession: () => StrictProductionRuntimeSession | undefined;
  readonly getLegSession: (edge: TokenEdge) => ExecutionLegSession | undefined;
  readonly prepareLegIds?: (edgeIds: ReadonlySet<string>, signal?: AbortSignal) => Promise<void>;
  /** True when the edge is already materialized in the active formal ExecutionLegSession. */
  readonly isLegPrepared?: (edgeId: string) => boolean;
  /** True when the edge can be prepared/compiled with 0 RPC (used for fast-path ranking only). */
  readonly isFastLegReady?: (edgeId: string) => boolean;
  /** True when the edge's immutable static topology is already cached in `sql-topology-cache.json` (0-RPC compile). */
  readonly isCachedStaticTopologyReady?: (edgeId: string) => boolean;
  readonly onAdvanceHeadSource?: (source: CanonicalSource) => void;
  readonly simulator?: EthSimulateV1Simulator;
  readonly tokenEdgeById: ReadonlyMap<string, TokenEdge>;
  readonly executorAddress: string;
  readonly ownerAddress: string;
  readonly executorRuntimeCode?: string;
  readonly preferRawEntry?: boolean;
  readonly quoteProbeWeth?: bigint;
  readonly quoteToleranceRawUnits?: bigint;
  readonly supportedFundingTokens?: readonly string[];
}

/**
 * Production BackrunRouteCompiler backed directly by StrictProductionRuntimeRoot +
 * formal ExecutionLegSession (exact-execution authority + isolated execution cache) +
 * shared EthSimulateV1Simulator + BotVM v3 compiler (compilePlan / compileStartupPrefix / static lowering).
 */
export class BackrunRouteCompilerImpl
  implements BackrunRouteCompiler, BackrunRouteCompilerTemplateExports
{
  readonly executorAddress: string;
  readonly ownerAddress: string;
  readonly executorRuntimeCode?: string;
  readonly preferRawEntry: boolean;
  readonly nativeCoinbaseSweepSupported: boolean;
  readonly fastV3SweepSupported: boolean;
  readonly v4DynamicSupported: boolean;
  readonly simulator?: EthSimulateV1Simulator;
  private readonly quoteProbeWeth: bigint;
  private readonly quoteToleranceRawUnits: bigint;
  // Never store permanent `null` entries in `legCache` so transient RPC/authority hiccups cannot poison legs.
  private readonly legCache = new Map<
    string,
    { tokenIn: string; tokenOut: string; program: string; inputMode?: "maximum"; variantId?: string }
  >();
  private readonly legVersionByEdgeId = new Map<string, string>();
  private readonly wethPrefixCache = new Map<string, readonly string[] | null>();
  private wethPrefixIndex: {
    readonly wethToToken: Map<string, Array<{ edgeId: string; instanceKey: string; out: bigint; inp: bigint; fast: boolean }>>;
    readonly inToToken: Map<string, Array<{ edgeId: string; instanceKey: string; tokenIn: string; out: bigint; inp: bigint; fast: boolean }>>;
    readonly tokenToWeth: Map<
      string,
      Array<{
        edgeId: string;
        instanceKey: string;
        resources: readonly string[];
        out: bigint;
        inp: bigint;
        fast: boolean;
        backbone: boolean;
        score: number;
      }>
    >;
  } | null = null;
  private parametricTemplateSessionRef: StrictProductionRuntimeSession | undefined;
  private parametricTemplateSessionEpoch = 0;
  private readonly parametricTemplateCache = new Map<string, ParametricTemplateCacheEntry>();
  private readonly pendingTemplateProbes = new Map<string, PendingTemplateProbe>();
  private startupPrefixBlockKey = "";
  private readonly startupPrefixInputCache = new Map<string, StartupPrefixInput>();
  private compileErrorWarnCount = 0;

  constructor(private readonly opts: BackrunRouteCompilerOptions) {
    this.executorAddress = opts.executorAddress;
    this.ownerAddress = opts.ownerAddress;
    this.executorRuntimeCode = opts.executorRuntimeCode;
    this.preferRawEntry = opts.preferRawEntry ?? true;
    this.quoteProbeWeth = opts.quoteProbeWeth ?? DEFAULT_QUOTE_PROBE_WETH;
    this.quoteToleranceRawUnits = opts.quoteToleranceRawUnits ?? resolveBlockScanExecutionRounding();
    this.nativeCoinbaseSweepSupported = supportsBotVmNativeCoinbaseSweep(opts.executorRuntimeCode);
    this.fastV3SweepSupported = supportsBotVmV3FastOpcodes(opts.executorRuntimeCode);
    this.v4DynamicSupported = supportsBotVmV4DynamicOpcodes(opts.executorRuntimeCode);
    this.simulator = opts.simulator;
  }

  /** Read live: the runtime refreshes its Funding authority after construction. */
  get supportedFundingTokens(): readonly string[] {
    const tokens = this.opts.supportedFundingTokens;
    return tokens && tokens.length > 0 ? tokens : [WETH_LOWER];
  }

  clearCaches(): void {
    this.legCache.clear();
    this.legVersionByEdgeId.clear();
    this.wethPrefixCache.clear();
    this.wethPrefixIndex = null;
    this.parametricTemplateCache.clear();
    this.pendingTemplateProbes.clear();
    this.parametricTemplateSessionRef = undefined;
    this.parametricTemplateSessionEpoch++;
    this.startupPrefixInputCache.clear();
    this.startupPrefixBlockKey = "";
  }

  private ensureParametricCacheBlock(_sourceBlockHash: string): string {
    const curSession = this.opts.getFundingSession();
    if (curSession !== this.parametricTemplateSessionRef) {
      this.parametricTemplateCache.clear();
      this.pendingTemplateProbes.clear();
      this.legVersionByEdgeId.clear();
      this.parametricTemplateSessionRef = curSession;
      this.parametricTemplateSessionEpoch++;
    }
    return `s${this.parametricTemplateSessionEpoch}`;
  }

  /** Monotonic compiler authority epoch; increments on cache clear or funding-session rotation. */
  getCompilerAuthorityEpoch(): number {
    const curSession = this.opts.getFundingSession();
    if (curSession !== this.parametricTemplateSessionRef) {
      this.parametricTemplateCache.clear();
      this.pendingTemplateProbes.clear();
      this.legVersionByEdgeId.clear();
      this.parametricTemplateSessionRef = curSession;
      this.parametricTemplateSessionEpoch++;
    }
    return this.parametricTemplateSessionEpoch;
  }

  private getParametricTemplateCacheEntry(
    sourceBlockHashLower: string,
    cacheKey: string,
  ): ParametricTemplateCacheEntry | undefined {
    this.ensureParametricCacheBlock(sourceBlockHashLower);
    const hit = this.parametricTemplateCache.get(cacheKey);
    if (hit !== undefined) {
      // Refresh LRU recency.
      this.parametricTemplateCache.delete(cacheKey);
      this.parametricTemplateCache.set(cacheKey, hit);
    }
    return hit;
  }

  private setParametricTemplateCacheEntry(
    sourceBlockHashLower: string,
    cacheKey: string,
    entry: ParametricTemplateCacheEntry,
  ): void {
    this.ensureParametricCacheBlock(sourceBlockHashLower);
    if (this.parametricTemplateCache.has(cacheKey)) {
      this.parametricTemplateCache.delete(cacheKey);
    } else {
      while (this.parametricTemplateCache.size >= PARAMETRIC_TEMPLATE_CACHE_MAX) {
        const oldest = this.parametricTemplateCache.keys().next();
        if (oldest.done) break;
        this.parametricTemplateCache.delete(oldest.value);
      }
    }
    this.parametricTemplateCache.set(cacheKey, entry);
    this.pendingTemplateProbes.delete(cacheKey);
  }

  private setPendingTemplateProbe(
    sourceBlockHashLower: string,
    cacheKey: string,
    probe: PendingTemplateProbe,
  ): void {
    this.ensureParametricCacheBlock(sourceBlockHashLower);
    if (this.pendingTemplateProbes.has(cacheKey)) {
      this.pendingTemplateProbes.delete(cacheKey);
    } else {
      while (this.pendingTemplateProbes.size >= PARAMETRIC_TEMPLATE_CACHE_MAX) {
        const oldest = this.pendingTemplateProbes.keys().next();
        if (oldest.done) break;
        this.pendingTemplateProbes.delete(oldest.value);
      }
    }
    this.pendingTemplateProbes.set(cacheKey, probe);
  }

  private materializeFromParametricTemplate(
    entry: ParametricTemplateEntry,
    amountIn: bigint,
  ): { readonly executeCalldataHex: string; readonly plan: ResolvedPlan } {
    const patchedBytes = patchTemplateCalldataBytes(entry, amountIn);
    const executeCalldataHex = `0x${patchedBytes.toString("hex")}`;
    const root = materializePlanNodeFromTemplate(entry.basePlanTemplate.rootTemplate, amountIn);
    const plan: ResolvedPlan = {
      root,
      netProfit: 0n,
      profitToken: entry.basePlanTemplate.profitToken,
      flashAmount: amountIn,
      templateName: entry.basePlanTemplate.templateName,
    };
    return { executeCalldataHex, plan };
  }

  private compileRawAmountForCycle(input: {
    readonly fundingSession: StrictProductionRuntimeSession;
    readonly chosen: { readonly actionAdapterId: string; readonly fundingId?: string };
    readonly flashToken: string;
    readonly effectiveProfitToken?: string;
    readonly amountIn: bigint;
    readonly legsJson: string;
    readonly profitTailLegsJson?: string;
  }): { readonly root: ResolvedPlanNode; readonly plan: ResolvedPlan; readonly executeCalldataHex: string } {
    const {
      fundingSession,
      chosen,
      flashToken,
      effectiveProfitToken = flashToken,
      amountIn,
      legsJson,
      profitTailLegsJson,
    } = input;
    const root = fundingSession.buildFundingRoot({
      actionAdapterId: chosen.actionAdapterId,
      fundingId: chosen.fundingId,
      asset: flashToken,
      amount: amountIn,
      minProfit: 1n,
      children: [
        {
          adapterId: "runtime-amount-flow",
          target: this.executorAddress,
          tokenIn: flashToken,
          tokenOut: flashToken,
          amount: amountIn,
          params: {
            legs: legsJson,
            ...(profitTailLegsJson !== undefined ? { profitTailLegs: profitTailLegsJson } : {}),
            quoteToleranceRawUnits: this.quoteToleranceRawUnits,
            minimumReturn: amountIn + 1n,
          },
          children: [],
        },
      ],
    });
    const plan: ResolvedPlan = {
      root,
      netProfit: 0n,
      profitToken: effectiveProfitToken,
      flashAmount: amountIn,
      templateName: `backrun:${chosen.actionAdapterId}`,
    };
    const executeCalldataHex = this.compilePlanCalldata(plan);
    return { root, plan, executeCalldataHex };
  }

  /** Fast (`0 ms`) per-block source rotation hook; triggers lazy backend rotation & periodic async funding refresh. */
  advanceHeadSource(source: CanonicalSource): void {
    this.opts.onAdvanceHeadSource?.(source);
  }

  /**
   * True if `edgeId` can be compiled without triggering slow multi-RPC wrapper preparation
   * (already prepared in memory, standard `direct-0rpc` pool family, or immutable static
   * topology already cached in `sql-topology-cache.json`).
   */
  isEdgeFastReady(edgeId: string): boolean {
    const shadow = this.opts.graph.getEdge(edgeId);
    if (!shadow) return false;
    if (this.opts.graph.getPublicQuote(edgeId)) return true;
    const isSlowUnprepared = (id: string): boolean => {
      if (this.opts.isCachedStaticTopologyReady?.(id)) return false;
      return this.opts.isFastLegReady ? !this.opts.isFastLegReady(id) : false;
    };
    if (isSlowUnprepared(edgeId)) return false;
    if (shadow.tokenIn !== WETH_LOWER) {
      const prefix = this.findWethPrefix(shadow.tokenIn, shadow.instanceKey);
      if (prefix) {
        for (const pid of prefix) {
          if (isSlowUnprepared(pid)) return false;
        }
      }
    }
    return true;
  }

  /**
   * True if `edgeId` (and any WETH prefix leg needed for R2 quoting) is already materialized
   * in memory (`legSessions`), so R2 can skip `prepareEdges` with zero async overhead.
   * Distinct from `isEdgeFastReady` (which reports whether the edge is 0-RPC direct/cached
   * topology, even before `legSessions` has materialized it).
   */
  isEdgePrepared(edgeId: string): boolean {
    const shadow = this.opts.graph.getEdge(edgeId);
    if (!shadow) return false;
    if (this.opts.graph.getPublicQuote(edgeId)) return true;
    const isPrepared = this.opts.isLegPrepared ?? this.opts.isFastLegReady;
    if (isPrepared && !isPrepared(edgeId)) return false;
    if (shadow.tokenIn !== WETH_LOWER) {
      const prefix = this.findWethPrefix(shadow.tokenIn, shadow.instanceKey);
      if (prefix) {
        for (const pid of prefix) {
          if (isPrepared && !isPrepared(pid)) return false;
        }
      }
    }
    return true;
  }

  /**
   * Collects `edgeIds` plus their WETH prefix hops for background/authority prewarming.
   */
  collectEdgeIdsWithWethPrefixes(edgeIds: Iterable<string>): Set<string> {
    const out = new Set<string>();
    for (const eid of edgeIds) {
      if (!this.opts.tokenEdgeById.has(eid)) continue;
      out.add(eid);
      const shadow = this.opts.graph.getEdge(eid);
      if (shadow && shadow.tokenIn !== WETH_LOWER) {
        const prefix = this.findWethPrefix(shadow.tokenIn, shadow.instanceKey);
        if (prefix) {
          for (const pid of prefix) out.add(pid);
        }
      }
      if (shadow && shadow.tokenOut !== WETH_LOWER && this.v4DynamicSupported && this.nativeCoinbaseSweepSupported) {
        const tailList = this.ensureWethPrefixIndex().tokenToWeth.get(shadow.tokenOut);
        if (tailList && tailList.length > 0) {
          out.add(tailList[0]!.edgeId);
        }
      }
    }
    return out;
  }

  async prepareEdges(edgeIds: readonly string[], signal?: AbortSignal): Promise<void> {
    if (!this.opts.prepareLegIds || edgeIds.length === 0) return;
    if (signal?.aborted) return;
    const isPrepared = this.opts.isLegPrepared ?? this.opts.isFastLegReady;
    const needed = new Set<string>();
    for (const eid of edgeIds) {
      if (!this.opts.tokenEdgeById.has(eid)) continue;
      const shadow = this.opts.graph.getEdge(eid);
      if (!isPrepared?.(eid)) {
        needed.add(eid);
      }
      if (shadow && shadow.tokenIn !== WETH_LOWER) {
        const prefix = this.findWethPrefix(shadow.tokenIn, shadow.instanceKey);
        if (prefix) {
          for (const pid of prefix) {
            if (!isPrepared?.(pid)) {
              needed.add(pid);
            }
          }
        }
      }
      if (shadow && shadow.tokenOut !== WETH_LOWER && this.v4DynamicSupported && this.nativeCoinbaseSweepSupported) {
        const tailList = this.ensureWethPrefixIndex().tokenToWeth.get(shadow.tokenOut);
        if (tailList) {
          for (let t = 0; t < Math.min(2, tailList.length); t++) {
            const tid = tailList[t]!.edgeId;
            if (!isPrepared?.(tid)) needed.add(tid);
          }
        }
      }
    }
    if (needed.size === 0) return;
    try {
      await this.opts.prepareLegIds(needed, signal);
    } catch {
      // Partial preparation failures degrade gracefully per-leg without poisoning legCache.
    }
  }

  /**
   * Pre-warms active execution legs (+ WETH prefix/tail hops) in `legSessions` at block start
   * so hot-frame `r3aPrep` drops toward 0 ms. Returns the number of newly prepared edges.
   */
  async prewarmActiveLegs(
    edgeIds: Iterable<string>,
    opts?: { readonly signal?: AbortSignal; readonly maxEdges?: number; readonly fastOnly?: boolean },
  ): Promise<number> {
    if (!this.opts.prepareLegIds) return 0;
    if (opts?.signal?.aborted) return 0;
    const isPrepared = this.opts.isLegPrepared ?? this.opts.isFastLegReady;
    const maxEdges = Math.max(0, Math.trunc(opts?.maxEdges ?? 512));
    if (maxEdges === 0) return 0;
    const fastOnly = opts?.fastOnly === true;
    const candidates = this.collectEdgeIdsWithWethPrefixes(edgeIds);
    const needed = new Set<string>();
    for (const eid of candidates) {
      if (needed.size >= maxEdges) break;
      if (isPrepared?.(eid)) continue;
      if (fastOnly && this.opts.isFastLegReady && !this.opts.isFastLegReady(eid)) continue;
      needed.add(eid);
    }
    if (needed.size === 0) return 0;
    try {
      await this.opts.prepareLegIds(needed, opts?.signal);
      return needed.size;
    } catch {
      return 0;
    }
  }

  private executionAdapterTag(): string {
    const tier = this.v4DynamicSupported
      ? "v4-dynamic"
      : this.fastV3SweepSupported
        ? "v3-fast"
        : "v2-base";
    return `${tier}-${this.preferRawEntry ? "raw" : "abi"}`;
  }

  getExecutionAdapterTag(): string {
    return this.executionAdapterTag();
  }

  /**
   * Returns exact active per-edge `legVersion` tags (`<edgeId>:<variantId|default>:<progHash12>`)
   * matching `compileCycleTemplateOnly` for strict Rust template validation (`P0-03`).
   */
  getActiveLegVersions(): Readonly<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const [eid, ver] of this.legVersionByEdgeId) {
      out[eid] = ver;
    }
    return out;
  }

  /**
   * Computes an exact positive rational `(num, den)` converting 1 raw unit of `token`
   * into WETH wei (`wethWei = rawUnits * num / den`), or `null` if unvalued.
   */
  resolveTokenToWethRatio(token: string): { readonly num: bigint; readonly den: bigint } | null {
    const tokLower = token.toLowerCase();
    if (tokLower === WETH_LOWER) return { num: 1n, den: 1n };
    const exact = this.opts.graph.resolveValuationRatioToWeth?.(tokLower);
    if (exact && exact.num > 0n && exact.den > 0n) {
      return exact;
    }
    for (const refRaw of [10n ** 18n, 10n ** 12n, 10n ** 8n, 10n ** 6n, 1_000n, 1n]) {
      const valued = this.opts.graph.valueTokenInWeth(tokLower, refRaw);
      if (valued != null && valued > 0n) {
        return { num: valued, den: refRaw };
      }
    }
    return null;
  }

  private isDynamicSignedEdge(edgeId: string): boolean {
    if (this.opts.graph.getPublicQuote(edgeId) !== undefined) return true;
    const te = this.opts.tokenEdgeById.get(edgeId);
    if (!te) return false;
    const adapterLower = typeof te.adapterId === "string" ? te.adapterId.toLowerCase() : "";
    const actionLower = typeof te.protocolAction === "string" ? te.protocolAction.toLowerCase() : "";
    const kindLower = typeof te.edgeKind === "string" ? te.edgeKind.toLowerCase() : "";
    return (
      kindLower === "rfq" ||
      kindLower.includes("rfq") ||
      actionLower === "rfq" ||
      adapterLower.includes("rfq") ||
      adapterLower.includes("signed")
    );
  }

  private compileLegDetailed(
    edgeId: string,
    quoteOverride?: { readonly amountIn: bigint; readonly amountOut: bigint },
  ): {
    tokenIn: string;
    tokenOut: string;
    program: string;
    inputMode?: "maximum";
    instanceKey: string;
    variantId?: string;
    usedRateFallback: boolean;
    isDynamicSigned: boolean;
  } | null {
    const tokenEdge = this.opts.tokenEdgeById.get(edgeId);
    const shadow = this.opts.graph.getEdge(edgeId);
    const dynamic = this.opts.graph.getPublicQuote(edgeId);
    if (dynamic && shadow) {
      // The exact immutable snapshot used for enumeration owns this leg. Never cache its signatures.
      if (dynamic !== quoteOverride || dynamic.expiresAtMs <= Date.now() ||
          dynamic.executor !== this.executorAddress.toLowerCase()) return null;
      return {
        tokenIn: shadow.tokenIn,
        tokenOut: shadow.tokenOut,
        instanceKey: shadow.instanceKey,
        program: dynamic.program,
        usedRateFallback: false,
        isDynamicSigned: true,
      };
    }
    if (!tokenEdge || !shadow) return null;
    const isDynamicSigned = this.isDynamicSignedEdge(edgeId);
    const isCredit = tokenEdge.edgeKind === "credit" || shadow.leavesStandingPosition;
    const baseQuote = this.opts.graph.getQuote(edgeId);
    const effectiveQuote = quoteOverride ?? baseQuote;
    const variantId = baseQuote?.variantId;
    const cacheKey = `${edgeId}\u001f${variantId ?? ""}`;
    if (!isDynamicSigned) {
      const cached = this.legCache.get(cacheKey);
      if (cached !== undefined) {
        const resolvedVariantId = cached.variantId ?? variantId;
        if (!this.legVersionByEdgeId.has(edgeId)) {
          const progHash = createHash("sha256").update(cached.program).digest("hex").slice(0, 12);
          if (this.legVersionByEdgeId.size >= 32_768) this.legVersionByEdgeId.clear();
          this.legVersionByEdgeId.set(edgeId, `${edgeId}:${resolvedVariantId ?? "default"}:${progHash}`);
        }
        return {
          ...cached,
          instanceKey: shadow.instanceKey,
          ...(resolvedVariantId !== undefined ? { variantId: resolvedVariantId } : {}),
          usedRateFallback: false,
          isDynamicSigned: false,
        };
      }
    }

    const legSession = this.opts.getLegSession(tokenEdge);
    if (!legSession) return null;

    const candidates: Array<string | undefined> = [];
    if (variantId) {
      candidates.push(variantId);
    } else {
      let availableVariants: readonly string[] | undefined;
      try {
        availableVariants = legSession.executionVariantIds?.(tokenEdge);
      } catch {
        availableVariants = undefined;
      }
      if (availableVariants && availableVariants.length > 0) {
        const ownedVariants = legSession.ownsExecutionVariant
          ? availableVariants.filter((v) => {
              try {
                return legSession.ownsExecutionVariant!(tokenEdge, v);
              } catch {
                return false;
              }
            })
          : availableVariants;
        // Multi-variant edge without a verified single variantId or offline direction binding:
        // fail closed rather than guessing direction #0 and poisoning legCache before EVM simulation.
        if (ownedVariants.length > 1) {
          return null;
        }
        for (const v of ownedVariants) {
          if (!candidates.includes(v)) candidates.push(v);
        }
      }
    }
    if (candidates.length === 0) candidates.push(undefined);

    for (const vId of candidates) {
      try {
        if (
          vId !== undefined &&
          legSession.ownsExecutionVariant &&
          !legSession.ownsExecutionVariant(tokenEdge, vId)
        ) {
          continue;
        }
        // Self-contained BatchProbe credit legs compile with 0 quote rate dependency and are cacheable;
        // legacy credit legs that still reference $creditQuote return null here and fall back to creditRuntimeRate.
        let built = legSession.compileExecutionLeg({
          edge: tokenEdge,
          executor: this.executorAddress,
          runtimeEvidence: [],
          ...(vId !== undefined ? { variantId: vId } : {}),
        });
        let usedRateFallback = false;
        if (!built && isCredit && effectiveQuote && effectiveQuote.amountIn > 0n && effectiveQuote.amountOut > 0n) {
          usedRateFallback = true;
          built = legSession.compileExecutionLeg({
            edge: tokenEdge,
            executor: this.executorAddress,
            runtimeEvidence: [],
            ...(vId !== undefined ? { variantId: vId } : {}),
            creditRuntimeRate: {
              amountIn: effectiveQuote.amountIn,
              amountOut: effectiveQuote.amountOut,
            },
          });
        }
        if (built) {
          const entry = {
            tokenIn: tokenEdge.tokenIn,
            tokenOut: tokenEdge.tokenOut,
            program: built.program,
            ...(built.inputMode !== undefined ? { inputMode: built.inputMode } : {}),
            ...(vId !== undefined ? { variantId: vId } : {}),
          };
          if (!usedRateFallback && !isDynamicSigned) {
            if (this.legCache.size >= 32_768) this.legCache.clear();
            this.legCache.set(cacheKey, entry);
            const progHash = createHash("sha256").update(entry.program).digest("hex").slice(0, 12);
            if (this.legVersionByEdgeId.size >= 32_768) this.legVersionByEdgeId.clear();
            this.legVersionByEdgeId.set(edgeId, `${edgeId}:${vId ?? "default"}:${progHash}`);
          }
          return {
            ...entry,
            instanceKey: shadow.instanceKey,
            ...(vId !== undefined ? { variantId: vId } : {}),
            usedRateFallback,
            isDynamicSigned,
          };
        }
      } catch {
        // Try next available variant cleanly without negative-caching.
      }
    }

    return null;
  }

  private compileLeg(
    edgeId: string,
    quoteOverride?: { readonly amountIn: bigint; readonly amountOut: bigint },
  ): { tokenIn: string; tokenOut: string; program: string; inputMode?: "maximum"; instanceKey: string } | null {
    const detailed = this.compileLegDetailed(edgeId, quoteOverride);
    if (!detailed) return null;
    return {
      tokenIn: detailed.tokenIn,
      tokenOut: detailed.tokenOut,
      program: detailed.program,
      ...(detailed.inputMode !== undefined ? { inputMode: detailed.inputMode } : {}),
      instanceKey: detailed.instanceKey,
    };
  }

  /**
   * Builds an O(E) one-time top-K index of WETH->token and mid->token quoted edges so every
   * subsequent `findWethPrefix(targetToken, excludedInstanceKey)` runs in O(1) (~0.001 ms)
   * instead of re-scanning all 155k edges per lookup.
   */
  private ensureWethPrefixIndex() {
    if (this.wethPrefixIndex) return this.wethPrefixIndex;
    type WethHop = { edgeId: string; instanceKey: string; out: bigint; inp: bigint; fast: boolean };
    type SecondHop = { edgeId: string; instanceKey: string; tokenIn: string; out: bigint; inp: bigint; fast: boolean };
    type TailWethHop = {
      edgeId: string;
      instanceKey: string;
      resources: readonly string[];
      out: bigint;
      inp: bigint;
      fast: boolean;
      backbone: boolean;
      score: number;
    };

    const wethToToken = new Map<string, WethHop[]>();
    const inToToken = new Map<string, SecondHop[]>();
    const tokenToWeth = new Map<string, TailWethHop[]>();
    const isBetter = (a: { out: bigint; inp: bigint }, b: { out: bigint; inp: bigint }) => a.out * b.inp > b.out * a.inp;
    const cmpTail = (a: TailWethHop, b: TailWethHop): number => {
      if (a.fast !== b.fast) return a.fast ? -1 : 1;
      // Prefer curated/deep backbone pools (>= 25 swaps or pinned backbone) over low-activity dust pools
      // unless the thin pool beats the backbone effective 0.02-WETH rate by > 200 bps.
      if (a.backbone !== b.backbone) {
        if (a.backbone && a.out * b.inp * 100n >= b.out * a.inp * 98n) return -1;
        if (b.backbone && b.out * a.inp * 100n >= a.out * b.inp * 98n) return 1;
      }
      if (isBetter(a, b)) return -1;
      if (isBetter(b, a)) return 1;
      return b.score - a.score;
    };

    const insertTop = <T extends { instanceKey: string; out: bigint; inp: bigint; fast: boolean }>(
      list: T[],
      cand: T,
      maxPerGroup: number,
    ) => {
      const sameInst = list.findIndex((x) => x.instanceKey === cand.instanceKey);
      if (sameInst !== -1) {
        if ((cand.fast && !list[sameInst]!.fast) || (cand.fast === list[sameInst]!.fast && isBetter(cand, list[sameInst]!))) {
          list[sameInst] = cand;
        }
        return;
      }
      list.push(cand);
      if (list.length > maxPerGroup) {
        list.sort((a, b) => {
          if (a.fast !== b.fast) return a.fast ? -1 : 1;
          return isBetter(a, b) ? -1 : isBetter(b, a) ? 1 : 0;
        });
        list.length = maxPerGroup;
      }
    };

    const insertTopTail = (list: TailWethHop[], cand: TailWethHop, maxPerGroup: number) => {
      const sameInst = list.findIndex((x) => x.instanceKey === cand.instanceKey);
      if (sameInst !== -1) {
        if (cmpTail(cand, list[sameInst]!) < 0) {
          list[sameInst] = cand;
        }
        return;
      }
      list.push(cand);
      if (list.length > maxPerGroup) {
        list.sort(cmpTail);
        list.length = maxPerGroup;
      }
    };

    for (const [eid, te] of this.opts.tokenEdgeById) {
      const sh = this.opts.graph.getEdge(eid);
      const q = this.opts.graph.getQuote(eid);
      if (!sh || !q || sh.leavesStandingPosition) continue;
      const tIn = te.tokenIn.toLowerCase();
      const tOut = te.tokenOut.toLowerCase();
      if (tIn === tOut) continue;
      const fast = this.opts.isFastLegReady ? this.opts.isFastLegReady(eid) : true;
      if (tIn === WETH_LOWER) {
        let bucket = wethToToken.get(tOut);
        if (!bucket) {
          bucket = [];
          wethToToken.set(tOut, bucket);
        }
        insertTop(bucket, { edgeId: eid, instanceKey: sh.instanceKey, out: q.amountOut, inp: q.amountIn, fast }, 4);
      } else if (tOut === WETH_LOWER) {
        if (te.edgeKind !== "credit" && q.amountIn > 0n && q.amountOut > 0n) {
          let bucket = tokenToWeth.get(tIn);
          if (!bucket) {
            bucket = [];
            tokenToWeth.set(tIn, bucket);
          }
          insertTopTail(
            bucket,
            {
              edgeId: eid,
              instanceKey: sh.instanceKey,
              resources: sh.resources,
              out: q.amountOut,
              inp: q.amountIn,
              fast,
              backbone: te.score === undefined || te.score >= 25,
              score: te.score ?? 1_000_000,
            },
            6,
          );
        }
      } else {
        let bucket = inToToken.get(tOut);
        if (!bucket) {
          bucket = [];
          inToToken.set(tOut, bucket);
        }
        insertTop(
          bucket,
          { edgeId: eid, instanceKey: sh.instanceKey, tokenIn: tIn, out: q.amountOut, inp: q.amountIn, fast },
          6,
        );
      }
    }

    for (const list of wethToToken.values()) {
      list.sort((a, b) => {
        if (a.fast !== b.fast) return a.fast ? -1 : 1;
        return isBetter(a, b) ? -1 : isBetter(b, a) ? 1 : 0;
      });
    }
    for (const list of tokenToWeth.values()) {
      list.sort(cmpTail);
    }
    this.wethPrefixIndex = { wethToToken, inToToken, tokenToWeth };
    return this.wethPrefixIndex;
  }

  /**
   * Resolves a 1-hop non-conflicting deep `flashToken -> WETH` conversion leg so pure non-WETH
   * cycles convert realized arbitrage profit into WETH in-contract and settle via `0x17` (`priorityFee = 0`).
   */
  private resolveProfitTailToWeth(
    flashToken: string,
    usedInstances: ReadonlySet<string>,
    usedPools: ReadonlySet<string>,
    quoteOverrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>,
  ): {
    readonly edgeId: string;
    readonly instanceKeyLower: string;
    readonly resourcesLower: readonly string[];
    readonly profitTailLegsJson: string;
  } | null {
    const tokLower = flashToken.toLowerCase();
    if (tokLower === WETH_LOWER || !this.v4DynamicSupported || !this.nativeCoinbaseSweepSupported) {
      return null;
    }
    const candidates = this.ensureWethPrefixIndex().tokenToWeth.get(tokLower);
    if (!candidates || candidates.length === 0) return null;
    for (const cand of candidates) {
      if (this.opts.graph.getPublicQuote(cand.edgeId)) continue;
      const instLow = cand.instanceKey.toLowerCase();
      if (usedInstances.has(instLow) || usedPools.has(instLow)) continue;
      const resLow = cand.resources.map((r) => r.toLowerCase());
      if (resLow.some((r) => usedInstances.has(r) || usedPools.has(r))) continue;
      const compiledLeg = this.compileLeg(cand.edgeId, quoteOverrides?.get(cand.edgeId));
      if (!compiledLeg) continue;
      if (
        compiledLeg.tokenIn.toLowerCase() !== tokLower ||
        compiledLeg.tokenOut.toLowerCase() !== WETH_LOWER
      ) {
        continue;
      }
      return {
        edgeId: cand.edgeId,
        instanceKeyLower: instLow,
        resourcesLower: resLow,
        profitTailLegsJson: JSON.stringify([
          {
            tokenIn: compiledLeg.tokenIn,
            tokenOut: ADDR.WETH,
            program: compiledLeg.program,
            ...(compiledLeg.inputMode !== undefined ? { inputMode: compiledLeg.inputMode } : {}),
          },
        ]),
      };
    }
    return null;
  }

  /**
   * Finds a short quoted 1-hop or 2-hop prefix path from WETH to `targetToken`
   * avoiding `excludedInstanceKey` in O(1) time, preferring 0-RPC fast-ready legs.
   */
  private findWethPrefix(targetToken: string, excludedInstanceKey: string): readonly string[] | null {
    const tok = targetToken.toLowerCase();
    if (tok === WETH_LOWER) return [];
    const cacheKey = `${tok}:${excludedInstanceKey}`;
    const cached = this.wethPrefixCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const { wethToToken, inToToken } = this.ensureWethPrefixIndex();
    let result: readonly string[] | null = null;

    const hop1List = wethToToken.get(tok);
    if (hop1List) {
      for (const h1 of hop1List) {
        if (h1.instanceKey !== excludedInstanceKey) {
          result = [h1.edgeId];
          break;
        }
      }
    }

    if (!result) {
      const hop2List = inToToken.get(tok);
      if (hop2List) {
        let best2Hop: { ids: [string, string]; num: bigint; den: bigint; bothFast: boolean } | null = null;
        for (const hop2 of hop2List) {
          if (hop2.instanceKey === excludedInstanceKey) continue;
          const midHop1List = wethToToken.get(hop2.tokenIn);
          if (!midHop1List) continue;
          for (const hop1 of midHop1List) {
            if (hop1.instanceKey === excludedInstanceKey || hop1.instanceKey === hop2.instanceKey) continue;
            const num = hop1.out * hop2.out;
            const den = hop1.inp * hop2.inp;
            const bothFast = hop1.fast && hop2.fast;
            if (
              !best2Hop ||
              (bothFast && !best2Hop.bothFast) ||
              (bothFast === best2Hop.bothFast && num * best2Hop.den > best2Hop.num * den)
            ) {
              best2Hop = { ids: [hop1.edgeId, hop2.edgeId], num, den, bothFast };
            }
            break;
          }
        }
        if (best2Hop) result = best2Hop.ids;
      }
    }

    if (this.wethPrefixCache.size >= 8192) this.wethPrefixCache.clear();
    this.wethPrefixCache.set(cacheKey, result);
    return result;
  }

  compileStartupPrefixInput(edgeId: string): StartupPrefixInput | null {
    const shadow = this.opts.graph.getEdge(edgeId);
    if (!shadow) return null;

    const hasPublicQuote = Boolean(this.opts.graph.getPublicQuote(edgeId));
    const blockKey = `${this.opts.graph.currentSourceBlockHash}:${this.opts.graph.currentSourceGeneration}`;
    if (this.startupPrefixBlockKey !== blockKey) {
      this.startupPrefixInputCache.clear();
      this.startupPrefixBlockKey = blockKey;
    }
    if (!hasPublicQuote) {
      const baseVariant = this.opts.graph.getQuote(edgeId)?.variantId ?? "";
      const mKey = `${edgeId}\u001f${baseVariant}`;
      const hit = this.startupPrefixInputCache.get(mKey);
      if (hit !== undefined) return hit;

      const targetLeg = this.compileLeg(edgeId);
      if (!targetLeg) return null;

      const prefixEdgeIds = this.findWethPrefix(shadow.tokenIn, shadow.instanceKey);
      if (prefixEdgeIds === null) return null;

      let prefixHasPublicQuote = false;
      const legs: StartupPrefixLeg[] = [];
      for (const pid of prefixEdgeIds) {
        if (this.opts.graph.getPublicQuote(pid)) prefixHasPublicQuote = true;
        const pLeg = this.compileLeg(pid);
        if (!pLeg) return null;
        legs.push({ tokenIn: pLeg.tokenIn, tokenOut: pLeg.tokenOut, program: pLeg.program });
      }
      legs.push({ tokenIn: targetLeg.tokenIn, tokenOut: targetLeg.tokenOut, program: targetLeg.program });

      const built: StartupPrefixInput = Object.freeze({
        amount: this.quoteProbeWeth,
        legs: Object.freeze(legs),
      });
      if (!prefixHasPublicQuote) {
        if (this.startupPrefixInputCache.size >= 8192) this.startupPrefixInputCache.clear();
        this.startupPrefixInputCache.set(mKey, built);
      }
      return built;
    }

    const targetLeg = this.compileLeg(edgeId);
    if (!targetLeg) return null;

    const prefixEdgeIds = this.findWethPrefix(shadow.tokenIn, shadow.instanceKey);
    if (prefixEdgeIds === null) return null;

    const legs: StartupPrefixLeg[] = [];
    for (const pid of prefixEdgeIds) {
      const pLeg = this.compileLeg(pid);
      if (!pLeg) return null;
      legs.push({ tokenIn: pLeg.tokenIn, tokenOut: pLeg.tokenOut, program: pLeg.program });
    }
    legs.push({ tokenIn: targetLeg.tokenIn, tokenOut: targetLeg.tokenOut, program: targetLeg.program });

    return {
      amount: this.quoteProbeWeth,
      legs,
    };
  }

  compileQuoteProbeItem(edgeId: string): CompiledStartupBatchItem | null {
    const input = this.compileStartupPrefixInput(edgeId);
    if (!input) return null;
    try {
      const compiled = compileStartupPrefix(input, this.executorAddress);
      return buildStartupBatchItem(compiled, this.preferRawEntry);
    } catch {
      return null;
    }
  }

  private nonConflictingFundingChoices(
    asset: string,
    amount: bigint | undefined,
    usedInstances: ReadonlySet<string>,
    usedPools: ReadonlySet<string>,
  ) {
    const fundingSession = this.opts.getFundingSession();
    if (!fundingSession) return [];
    return fundingSession.fundingChoices(asset, amount).filter((choice) => {
      if (!choice.liquidityResourceKey) return true;
      const rk = choice.liquidityResourceKey.toLowerCase();
      if (usedInstances.has(rk) || usedPools.has(rk)) return false;
      for (const p of usedPools) {
        if (rk.includes(p)) return false;
      }
      return true;
    });
  }

  private resolveMaxNonConflictingBorrow(
    asset: string,
    usedInstances: ReadonlySet<string>,
    usedPools: ReadonlySet<string>,
  ): bigint {
    const fundingSession = this.opts.getFundingSession();
    if (!fundingSession) return 0n;
    const anyChoices = this.nonConflictingFundingChoices(asset, undefined, usedInstances, usedPools);
    if (anyChoices.length === 0) return 0n;
    const topMax = fundingSession.fundingLiquidityView().borrowable(asset);
    if (topMax <= 0n) return 0n;
    if (this.nonConflictingFundingChoices(asset, topMax, usedInstances, usedPools).length > 0) {
      return topMax;
    }
    let lo = 1n;
    let hi = topMax;
    if (this.nonConflictingFundingChoices(asset, 1n, usedInstances, usedPools).length === 0) {
      return 0n;
    }
    while (lo < hi) {
      const mid = (lo + hi + 1n) >> 1n;
      if (this.nonConflictingFundingChoices(asset, mid, usedInstances, usedPools).length > 0) {
        lo = mid;
      } else {
        hi = mid - 1n;
      }
    }
    return lo;
  }

  /** Project each finite leg capacity back through the measured prefix for this rotation.
   * Prefix rates guide sizing only. Actual on-chain amounts are guarded by the leg program. */
  private cappedBorrow(ids: readonly string[], limit: bigint,
    overrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>): bigint {
    let cap: bigint | undefined;
    for (let i = ids.length - 1; i >= 0; --i) {
      const id = ids[i]!;
      if (cap !== undefined) {
        const q = overrides?.get(id) ?? this.opts.graph.getQuote(id);
        if (!q || q.amountIn <= 0n || q.amountOut <= 0n) return 0n;
        cap = cap * q.amountIn / q.amountOut;
      }
      const dynamic = this.opts.graph.getPublicQuote(id);
      if (dynamic && (cap === undefined || dynamic.maxInput < cap)) cap = dynamic.maxInput;
    }
    return cap !== undefined && cap < limit ? cap : limit;
  }

  /**
   * Evaluates all vertices of a closed cycle and returns up to Top-3 non-conflicting
   * flashloan start rotations:
   *   1. Prefers canonical WETH when WETH is on the cycle with non-dust depth (>= 0.01 WETH),
   *      unlocking self-funded BotVM v3 `0x12` Fast WETH Sweep (`priorityFee = 0`).
   *   2. Ranks all remaining borrowable vertices across the 212 `funding.json` assets
   *      descending by live `maxFlashAmountWeth`, filtering out `< 0.01 WETH` dust pools
   *      whenever a deeper vertex exists.
   */
  resolveCycleFlashRotations(
    edgeIds: readonly string[],
    maxRotations = 3,
    overrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>,
  ): readonly CycleFlashRotationCandidate[] {
    if (edgeIds.length < 2) return [];
    const edges = edgeIds.map((eid) => this.opts.graph.getEdge(eid));
    if (edges.some((e) => !e)) return [];
    const usedInstances = new Set<string>();
    const usedPools = new Set<string>();
    for (const e of edges) {
      usedInstances.add(e!.instanceKey.toLowerCase());
      for (const r of e!.resources) usedPools.add(r.toLowerCase());
    }

    for (let i = 0; i < edges.length; i++) {
      const cur = edges[i]!;
      const next = edges[(i + 1) % edges.length]!;
      if (cur.tokenOut.toLowerCase() !== next.tokenIn.toLowerCase()) return [];
    }

    const candidates: CycleFlashRotationCandidate[] = [];
    const seenStartTokens = new Set<string>();
    for (let i = 0; i < edges.length; i++) {
      const tok = edges[i]!.tokenIn.toLowerCase();
      if (seenStartTokens.has(tok)) continue;
      seenStartTokens.add(tok);
      const rotatedEdgeIds = i === 0 ? [...edgeIds] : [...edgeIds.slice(i), ...edgeIds.slice(0, i)];
      const maxFlashAmount = this.cappedBorrow(rotatedEdgeIds,
        this.resolveMaxNonConflictingBorrow(tok, usedInstances, usedPools), overrides);
      if (maxFlashAmount <= 0n) continue;
      const valuedWeth =
        tok === WETH_LOWER
          ? maxFlashAmount
          : this.opts.graph.valueTokenInWeth(tok, maxFlashAmount);
      if (valuedWeth === null || valuedWeth <= 0n) continue;

      let hop0FlashSwapCapable = false;
      if (this.v4DynamicSupported && tok !== "0x0000000000000000000000000000000000000000") {
        const hop0EdgeId = rotatedEdgeIds[0]!;
        const hop0Shadow = edges[i]!;
        const hop0Res = new Set(hop0Shadow.resources.map((r) => r.toLowerCase()));
        let restReusesHop0Pool = false;
        for (let k = 1; k < rotatedEdgeIds.length; k++) {
          const other = this.opts.graph.getEdge(rotatedEdgeIds[k]!);
          if (
            other &&
            (other.instanceKey.toLowerCase() === hop0Shadow.instanceKey.toLowerCase() ||
              other.resources.some((r) => hop0Res.has(r.toLowerCase())))
          ) {
            restReusesHop0Pool = true;
            break;
          }
        }
        if (!restReusesHop0Pool && this.isEdgeFastReady(hop0EdgeId)) {
          const hop0Leg = this.compileLeg(hop0EdgeId, overrides?.get(hop0EdgeId));
          if (
            hop0Leg &&
            (hop0Leg.inputMode === undefined || hop0Leg.inputMode === "maximum") &&
            isHop0ExactInFlashCapableProgram(hop0Leg.program, this.executorAddress, hop0Leg.inputMode)
          ) {
            hop0FlashSwapCapable = true;
          }
        }
      }

      candidates.push({
        rotatedEdgeIds,
        flashToken: tok === WETH_LOWER ? ADDR.WETH : tok,
        maxFlashAmount,
        maxFlashAmountWeth: valuedWeth,
        ...(hop0FlashSwapCapable ? { hop0FlashSwapCapable: true } : {}),
      });
    }

    if (candidates.length === 0) return [];
    const nonDust = candidates.filter((c) => c.maxFlashAmountWeth >= MIN_NON_DUST_FLASH_WETH);
    const pool = nonDust.length > 0 ? nonDust : candidates;

    const tierOf = (c: CycleFlashRotationCandidate): number => {
      const isWeth = c.flashToken.toLowerCase() === WETH_LOWER;
      if (this.v4DynamicSupported) {
        if (isWeth && c.hop0FlashSwapCapable) return 0; // Tier 0: WETH + Hop-0 Flash-Swap (0 Morpho, native WETH)
        if (isWeth) return 1; // Tier 1: WETH + Flashloan (0 tail-swap gas, native WETH -> 0x17)
        if (c.hop0FlashSwapCapable) return 2; // Tier 2: Non-WETH + Hop-0 Flash-Swap
        return 3; // Tier 3: Non-WETH + Flashloan
      }
      return isWeth ? 0 : 1;
    };

    pool.sort((a, b) => {
      const ta = tierOf(a);
      const tb = tierOf(b);
      if (ta !== tb) return ta - tb;
      if (b.maxFlashAmountWeth !== a.maxFlashAmountWeth) {
        return b.maxFlashAmountWeth > a.maxFlashAmountWeth ? 1 : -1;
      }
      return 0;
    });

    return pool.slice(0, Math.max(1, maxRotations));
  }

  resolveCycleFlashRotation(
    edgeIds: readonly string[],
  ): {
    readonly rotatedEdgeIds: readonly string[];
    readonly flashToken: string;
    readonly maxFlashAmount?: bigint;
    readonly maxFlashAmountWeth?: bigint;
  } | null {
    return this.resolveCycleFlashRotations(edgeIds, 1)[0] ?? null;
  }

  private canDelegateCompileToSimulator(): boolean {
    return Boolean(
      this.simulator &&
        this.simulator.v4DynamicEnabled === this.v4DynamicSupported &&
        this.simulator.preferRawEntryEnabled === this.preferRawEntry &&
        this.simulator.executor.toLowerCase() === this.executorAddress.toLowerCase(),
    );
  }

  private compilePlanCalldata(plan: ResolvedPlan): string {
    if (this.canDelegateCompileToSimulator()) {
      return this.simulator!.compileResolvedPlan(plan).calldata;
    }
    const scriptBytes = compilePlan(plan.root, this.executorAddress, {
      executorRuntimeCode: this.executorRuntimeCode,
    });
    return this.preferRawEntry && canUseRawExecuteCalldata(scriptBytes)
      ? buildRawExecuteCalldata(scriptBytes)
      : buildExecuteCalldata(scriptBytes);
  }

  compileCycleExecution(input: {
    readonly edgeIds: readonly string[];
    readonly amountInWeth: bigint;
    readonly amountIn?: bigint;
    readonly sourceBlock: number;
    readonly sourceBlockHash: string;
    readonly alreadyRotated?: boolean;
    readonly knownMaxFlashAmount?: bigint;
    readonly knownMaxFlashAmountWeth?: bigint;
    readonly quoteOverrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>;
  }): {
    readonly executeCalldataHex: string;
    readonly profitToken: string;
    readonly tailConversionEdgeId?: string;
    readonly rotatedEdgeIds: readonly string[];
    readonly maxFlashAmount: bigint;
    readonly maxFlashAmountWeth?: bigint;
    readonly plan: ResolvedPlan;
    readonly leavesStandingPosition: boolean;
  } | null {
    const fundingSession = this.opts.getFundingSession();
    if (!fundingSession || input.edgeIds.length < 2) return null;

    let targetEdgeIds: readonly string[] = input.edgeIds;
    let maxFlashAmount =
      input.alreadyRotated && input.knownMaxFlashAmount !== undefined && input.knownMaxFlashAmount > 0n
        ? input.knownMaxFlashAmount
        : 0n;
    let maxFlashAmountWeth: bigint | undefined =
      maxFlashAmount > 0n ? input.knownMaxFlashAmountWeth : undefined;

    if (!input.alreadyRotated) {
      const rotations = this.resolveCycleFlashRotations(input.edgeIds, 3, input.quoteOverrides);
      if (rotations.length === 0) return null;
      // Pick the first rotation whose maxFlashAmount covers the requested notional (or the deepest rotation).
      let selected = rotations[0]!;
      for (const rot of rotations) {
        const reqAmt =
          input.amountIn !== undefined && rot === rotations[0]
            ? input.amountIn
            : rot.flashToken.toLowerCase() === WETH_LOWER
              ? input.amountInWeth
              : (this.opts.graph.wethToTokenAmount(rot.flashToken, input.amountInWeth) ?? 0n);
        if (reqAmt > 0n && rot.maxFlashAmount >= reqAmt) {
          selected = rot;
          break;
        }
      }
      targetEdgeIds = selected.rotatedEdgeIds;
      maxFlashAmount = selected.maxFlashAmount;
      maxFlashAmountWeth = selected.maxFlashAmountWeth;
    }

    const runtimeLegs: Array<{
      tokenIn: string;
      tokenOut: string;
      program: string;
      inputMode?: "maximum";
    }> = [];
    const usedInstances = new Set<string>();
    const usedPools = new Set<string>();
    let leavesStandingPosition = false;

    for (const eid of targetEdgeIds) {
      const leg = this.compileLeg(eid, input.quoteOverrides?.get(eid));
      const shadow = this.opts.graph.getEdge(eid);
      if (!leg || !shadow) return null;
      if (shadow.leavesStandingPosition) leavesStandingPosition = true;
      runtimeLegs.push({
        tokenIn: leg.tokenIn,
        tokenOut: leg.tokenOut,
        program: leg.program,
        ...(leg.inputMode !== undefined ? { inputMode: leg.inputMode } : {}),
      });
      usedInstances.add(shadow.instanceKey.toLowerCase());
      for (const r of shadow.resources) usedPools.add(r.toLowerCase());
    }

    const flashToken = runtimeLegs[0]!.tokenIn;
    if (runtimeLegs[runtimeLegs.length - 1]!.tokenOut.toLowerCase() !== flashToken.toLowerCase()) {
      return null;
    }

    if (maxFlashAmount <= 0n) {
      maxFlashAmount = this.cappedBorrow(targetEdgeIds,
        this.resolveMaxNonConflictingBorrow(flashToken, usedInstances, usedPools), input.quoteOverrides);
      maxFlashAmountWeth =
        flashToken.toLowerCase() === WETH_LOWER
          ? maxFlashAmount
          : (this.opts.graph.valueTokenInWeth(flashToken, maxFlashAmount) ?? undefined);
    }

    const amountIn =
      input.amountIn ??
      (flashToken.toLowerCase() === WETH_LOWER
        ? input.amountInWeth
        : (this.opts.graph.wethToTokenAmount(flashToken, input.amountInWeth) ?? 0n));
    if (amountIn <= 0n || amountIn > maxFlashAmount) return null;

    let profitTail = this.resolveProfitTailToWeth(flashToken, usedInstances, usedPools, input.quoteOverrides);
    const fundingInstances = new Set(usedInstances);
    const fundingPools = new Set(usedPools);
    if (profitTail) {
      fundingInstances.add(profitTail.instanceKeyLower);
      for (const r of profitTail.resourcesLower) fundingPools.add(r);
    }

    let fundingChoices = this.nonConflictingFundingChoices(
      flashToken,
      amountIn,
      fundingInstances,
      fundingPools,
    );
    if (fundingChoices.length === 0 && profitTail) {
      profitTail = null;
      fundingChoices = this.nonConflictingFundingChoices(flashToken, amountIn, usedInstances, usedPools);
    }
    const chosen = fundingChoices[0];
    if (!chosen) return null;

    const effectiveProfitToken = profitTail ? ADDR.WETH : flashToken;
    const profitTailLegsJson = profitTail?.profitTailLegsJson;
    const tailMeta = profitTail ? { tailConversionEdgeId: profitTail.edgeId } : {};

    const blockHashLower = this.ensureParametricCacheBlock(input.sourceBlockHash);
    const legsHash = hashRuntimeLegs(runtimeLegs, profitTailLegsJson);
    const cacheKey = buildParametricTemplateCacheKey(
      blockHashLower,
      chosen.fundingId,
      chosen.actionAdapterId,
      flashToken,
      targetEdgeIds,
      legsHash,
    );

    const cached = this.getParametricTemplateCacheEntry(blockHashLower, cacheKey);
    if (
      cached &&
      !cached.nonParametric &&
      amountIn <= cached.maxValidAmount &&
      amountIn + 1n <= MAX_UINT256
    ) {
      const { executeCalldataHex, plan } = this.materializeFromParametricTemplate(cached, amountIn);
      return {
        executeCalldataHex,
        profitToken: effectiveProfitToken,
        ...tailMeta,
        rotatedEdgeIds: targetEdgeIds,
        maxFlashAmount,
        ...(maxFlashAmountWeth !== undefined ? { maxFlashAmountWeth } : {}),
        plan,
        leavesStandingPosition,
      };
    }

    const pending = cached === undefined ? this.pendingTemplateProbes.get(cacheKey) : undefined;
    if (pending && pending.amountIn === amountIn) {
      return {
        executeCalldataHex: pending.executeCalldataHex,
        profitToken: effectiveProfitToken,
        ...tailMeta,
        rotatedEdgeIds: targetEdgeIds,
        maxFlashAmount,
        ...(maxFlashAmountWeth !== undefined ? { maxFlashAmountWeth } : {}),
        plan: pending.plan,
        leavesStandingPosition,
      };
    }

    try {
      const legsJson = JSON.stringify(runtimeLegs);
      const compiled = this.compileRawAmountForCycle({
        fundingSession,
        chosen,
        flashToken,
        effectiveProfitToken,
        amountIn,
        legsJson,
        ...(profitTailLegsJson !== undefined ? { profitTailLegsJson } : {}),
      });

      if (cached === undefined) {
        const calldataBytes = hexToBuffer(compiled.executeCalldataHex);
        if (calldataBytes) {
          if (pending && pending.amountIn !== amountIn) {
            const extracted = extractParametricTemplate({
              a0: pending.amountIn,
              bytes0: pending.calldataBytes,
              root0: pending.root,
              a1: amountIn,
              bytes1: calldataBytes,
              root1: compiled.root,
              profitToken: effectiveProfitToken,
              templateName: compiled.plan.templateName,
              v4DynamicSupported: this.v4DynamicSupported,
            });
            this.setParametricTemplateCacheEntry(
              blockHashLower,
              cacheKey,
              extracted ?? { nonParametric: true },
            );
          } else {
            this.setPendingTemplateProbe(blockHashLower, cacheKey, {
              amountIn,
              executeCalldataHex: compiled.executeCalldataHex,
              calldataBytes,
              root: compiled.root,
              plan: compiled.plan,
              templateName: compiled.plan.templateName,
            });
          }
        }
      }

      return {
        executeCalldataHex: compiled.executeCalldataHex,
        profitToken: effectiveProfitToken,
        ...tailMeta,
        rotatedEdgeIds: targetEdgeIds,
        maxFlashAmount,
        ...(maxFlashAmountWeth !== undefined ? { maxFlashAmountWeth } : {}),
        plan: compiled.plan,
        leavesStandingPosition,
      };
    } catch (err) {
      if (this.compileErrorWarnCount < 5) {
        this.compileErrorWarnCount++;
        console.warn(
          `[backrun/compiler] compileCycleExecution failed (flash=${flashToken.slice(0, 10)}): ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return null;
    }
  }

  /**
   * Sole authoritative cycle template compiler (`P0-03`, `B01`/`B03`/`B04`).
   *
   * Compiles legs strictly via `ExecutionLegSession.compileExecutionLeg(...)` and extracts a
   * single raw `Uint8Array` template plus all 3 patch offset lists (`amountOffsets16` uint128,
   * `amountOffsets` uint256, `minReturnOffsets` uint256 `amount + 1`) without cloning `ResolvedPlan`
   * trees or hex-encoding per-amount calldata. Dynamic signed / RFQ / non-parametric payloads are
   * explicitly flagged `dynamicSignedOrUnsupported: true` so Rust `CycleTemplateCache` NEVER caches
   * stale signatures across frames or amounts.
   */
  compileCycleTemplateOnly(input: CompileCycleTemplateOnlyInput): CompiledCycleTemplateOnly | null {
    const fundingSession = this.opts.getFundingSession();
    if (!fundingSession || input.edgeIds.length < 2) return null;
    this.ensureParametricCacheBlock(input.sourceBlockHash);

    const shouldRotate =
      input.alreadyRotated === false ||
      (input.alreadyRotated === undefined &&
        !(input.amounts && input.amounts.length > 0) &&
        !(input.knownMaxFlashAmount !== undefined && input.knownMaxFlashAmount > 0n));

    let targetEdgeIds: readonly string[] = input.edgeIds;
    let maxFlashAmount =
      !shouldRotate && input.knownMaxFlashAmount !== undefined && input.knownMaxFlashAmount > 0n
        ? input.knownMaxFlashAmount
        : 0n;
    let maxFlashAmountWeth: bigint | undefined =
      maxFlashAmount > 0n ? input.knownMaxFlashAmountWeth : undefined;

    if (shouldRotate) {
      const rotations = this.resolveCycleFlashRotations(input.edgeIds, 3, input.quoteOverrides);
      if (rotations.length === 0) return null;
      const selected = rotations[0]!;
      targetEdgeIds = selected.rotatedEdgeIds;
      maxFlashAmount = selected.maxFlashAmount;
      maxFlashAmountWeth = selected.maxFlashAmountWeth;
    }

    const blockIdentity = input.sourceBlockHash.toLowerCase();
    const executionAdapter = this.executionAdapterTag();

    const runtimeLegs: Array<{
      tokenIn: string;
      tokenOut: string;
      program: string;
      inputMode?: "maximum";
    }> = [];
    const legVersions: string[] = [];
    const usedInstances = new Set<string>();
    const usedPools = new Set<string>();
    let leavesStandingPosition = false;
    let hasDynamicSignedLeg = false;
    let hasRateFallbackLeg = false;

    for (const eid of targetEdgeIds) {
      const shadow = this.opts.graph.getEdge(eid);
      if (!shadow) return null;
      if (this.isDynamicSignedEdge(eid)) {
        hasDynamicSignedLeg = true;
      }
      const leg = this.compileLegDetailed(eid, input.quoteOverrides?.get(eid));
      if (!leg) {
        if (hasDynamicSignedLeg) {
          const fallbackTok = this.opts.graph.getEdge(targetEdgeIds[0]!)?.tokenIn ?? ADDR.WETH;
          return Object.freeze({
            templateBytes: new Uint8Array(0),
            profitToken: fallbackTok,
            flashToken: fallbackTok,
            rotatedEdgeIds: targetEdgeIds,
            amountOffsets16: Object.freeze([]),
            amountOffsets: Object.freeze([]),
            minReturnOffsets: Object.freeze([]),
            maxAmountIn: maxFlashAmount,
            maxFlashAmount,
            ...(maxFlashAmountWeth !== undefined ? { maxFlashAmountWeth } : {}),
            fundingSource: "dynamic-fallback",
            actionAdapterId: "dynamic-fallback",
            executionAdapter,
            legVersions: Object.freeze(legVersions),
            blockIdentity,
            leavesStandingPosition,
            dynamicSignedOrUnsupported: true,
            fallbackReason: "dynamic_signed_payload",
          });
        }
        return null;
      }
      if (leg.isDynamicSigned) hasDynamicSignedLeg = true;
      if (leg.usedRateFallback) hasRateFallbackLeg = true;
      if (shadow.leavesStandingPosition) leavesStandingPosition = true;
      runtimeLegs.push({
        tokenIn: leg.tokenIn,
        tokenOut: leg.tokenOut,
        program: leg.program,
        ...(leg.inputMode !== undefined ? { inputMode: leg.inputMode } : {}),
      });
      const progHash = createHash("sha256").update(leg.program).digest("hex").slice(0, 12);
      legVersions.push(`${eid}:${leg.variantId ?? "default"}:${progHash}`);
      usedInstances.add(shadow.instanceKey.toLowerCase());
      for (const r of shadow.resources) usedPools.add(r.toLowerCase());
    }

    const flashToken = runtimeLegs[0]!.tokenIn;
    if (runtimeLegs[runtimeLegs.length - 1]!.tokenOut.toLowerCase() !== flashToken.toLowerCase()) {
      return null;
    }

    if (maxFlashAmount <= 0n) {
      maxFlashAmount = this.cappedBorrow(
        targetEdgeIds,
        this.resolveMaxNonConflictingBorrow(flashToken, usedInstances, usedPools),
        input.quoteOverrides,
      );
      maxFlashAmountWeth =
        flashToken.toLowerCase() === WETH_LOWER
          ? maxFlashAmount
          : (this.opts.graph.valueTokenInWeth(flashToken, maxFlashAmount) ?? undefined);
    }
    if (maxFlashAmount < 1n) return null;

    const validInputAmounts: bigint[] = [];
    if (input.amounts && input.amounts.length > 0) {
      for (const a of input.amounts) {
        if (a.amountIn > 0n && a.amountIn <= maxFlashAmount) {
          validInputAmounts.push(a.amountIn);
        }
      }
    }

    let probe0 = validInputAmounts[0] ?? input.probeAmountIn ?? 0n;
    if (probe0 <= 0n && input.probeAmountInWeth !== undefined && input.probeAmountInWeth > 0n) {
      probe0 =
        flashToken.toLowerCase() === WETH_LOWER
          ? input.probeAmountInWeth
          : (this.opts.graph.wethToTokenAmount(flashToken, input.probeAmountInWeth) ?? 0n);
    }
    if (probe0 <= 0n || probe0 > maxFlashAmount) {
      const defaultProbe =
        flashToken.toLowerCase() === WETH_LOWER
          ? this.quoteProbeWeth
          : (this.opts.graph.wethToTokenAmount(flashToken, this.quoteProbeWeth) ?? 0n);
      if (defaultProbe > 0n && defaultProbe <= maxFlashAmount) {
        probe0 = defaultProbe;
      } else {
        const cap =
          this.v4DynamicSupported && maxFlashAmount > MAX_UINT128 ? MAX_UINT128 : maxFlashAmount;
        probe0 = cap > 2n ? cap >> 1n : 1n;
      }
    }
    if (probe0 <= 0n || probe0 > maxFlashAmount) return null;

    let profitTail = this.resolveProfitTailToWeth(
      flashToken,
      usedInstances,
      usedPools,
      input.quoteOverrides,
    );
    const fundingInstances = new Set(usedInstances);
    const fundingPools = new Set(usedPools);
    if (profitTail) {
      fundingInstances.add(profitTail.instanceKeyLower);
      for (const r of profitTail.resourcesLower) fundingPools.add(r);
    }

    let chosen0 = this.nonConflictingFundingChoices(
      flashToken,
      probe0,
      fundingInstances,
      fundingPools,
    )[0];
    if (!chosen0 && profitTail) {
      profitTail = null;
      chosen0 = this.nonConflictingFundingChoices(flashToken, probe0, usedInstances, usedPools)[0];
    }
    if (!chosen0) return null;

    const effectiveProfitToken = profitTail ? ADDR.WETH : flashToken;
    const profitToWeth = this.resolveTokenToWethRatio(effectiveProfitToken);
    const profitToWethMeta = profitToWeth
      ? { profitToWethNum: profitToWeth.num, profitToWethDen: profitToWeth.den }
      : {};
    const profitTailLegsJson = profitTail?.profitTailLegsJson;
    const tailMeta = profitTail ? { tailConversionEdgeId: profitTail.edgeId } : {};
    const effFundingInstances = profitTail ? fundingInstances : usedInstances;
    const effFundingPools = profitTail ? fundingPools : usedPools;
    const fundingSource = chosen0.fundingId ?? chosen0.actionAdapterId;

    const makeFallbackTemplate = (fallbackReason: string): CompiledCycleTemplateOnly =>
      Object.freeze({
        templateBytes: new Uint8Array(0),
        profitToken: effectiveProfitToken,
        flashToken,
        ...tailMeta,
        ...profitToWethMeta,
        rotatedEdgeIds: targetEdgeIds,
        amountOffsets16: Object.freeze([]),
        amountOffsets: Object.freeze([]),
        minReturnOffsets: Object.freeze([]),
        maxAmountIn: maxFlashAmount,
        maxFlashAmount,
        ...(maxFlashAmountWeth !== undefined ? { maxFlashAmountWeth } : {}),
        fundingSource,
        ...(chosen0!.fundingId !== undefined ? { fundingId: chosen0!.fundingId } : {}),
        actionAdapterId: chosen0!.actionAdapterId,
        executionAdapter,
        legVersions: Object.freeze(legVersions),
        blockIdentity,
        leavesStandingPosition,
        dynamicSignedOrUnsupported: true,
        fallbackReason,
      });

    // B03/P0-03: Dynamic signed / RFQ or runtime-rate-dependent legs MUST NEVER be cached as static templates.
    if (hasDynamicSignedLeg) {
      return makeFallbackTemplate("dynamic_signed_payload");
    }
    if (hasRateFallbackLeg) {
      return makeFallbackTemplate("credit_runtime_rate_dependent");
    }

    // Verify all requested amounts share the same funding choice; otherwise fall back safely.
    if (validInputAmounts.length > 1) {
      for (let i = 1; i < validInputAmounts.length; i++) {
        const amt = validInputAmounts[i]!;
        const c = this.nonConflictingFundingChoices(
          flashToken,
          amt,
          effFundingInstances,
          effFundingPools,
        )[0];
        if (!c || c.actionAdapterId !== chosen0.actionAdapterId || c.fundingId !== chosen0.fundingId) {
          return makeFallbackTemplate("funding_tier_split");
        }
      }
    }

    const blockHashLower = this.ensureParametricCacheBlock(input.sourceBlockHash);
    const legsHash = hashRuntimeLegs(runtimeLegs, profitTailLegsJson);
    const cacheKey = buildParametricTemplateCacheKey(
      blockHashLower,
      chosen0.fundingId,
      chosen0.actionAdapterId,
      flashToken,
      targetEdgeIds,
      legsHash,
    );

    const toTemplateOnly = (entry: ParametricTemplateEntry): CompiledCycleTemplateOnly => {
      const effectiveMaxAmountIn =
        entry.maxValidAmount < maxFlashAmount ? entry.maxValidAmount : maxFlashAmount;
      return Object.freeze({
        templateBytes: new Uint8Array(entry.templateBytes),
        profitToken: effectiveProfitToken,
        flashToken,
        ...tailMeta,
        ...profitToWethMeta,
        rotatedEdgeIds: targetEdgeIds,
        amountOffsets16: Object.freeze([...entry.amountOffsets16]),
        amountOffsets: Object.freeze([...entry.amountOffsets]),
        minReturnOffsets: Object.freeze([...entry.minReturnOffsets]),
        maxAmountIn: effectiveMaxAmountIn,
        maxFlashAmount,
        ...(maxFlashAmountWeth !== undefined ? { maxFlashAmountWeth } : {}),
        fundingSource,
        ...(chosen0!.fundingId !== undefined ? { fundingId: chosen0!.fundingId } : {}),
        actionAdapterId: chosen0!.actionAdapterId,
        executionAdapter,
        legVersions: Object.freeze(legVersions),
        blockIdentity,
        leavesStandingPosition,
        dynamicSignedOrUnsupported: false,
      });
    };

    const cached = this.getParametricTemplateCacheEntry(blockHashLower, cacheKey);
    if (cached) {
      return cached.nonParametric ? makeFallbackTemplate("non_parametric") : toTemplateOnly(cached);
    }

    // Choose a distinct second probe amount spanning the dynamic range (preferring <= MAX_UINT128 on v4).
    let probe1: bigint | null = null;
    if (validInputAmounts.length > 1) {
      for (let i = validInputAmounts.length - 1; i >= 1; i--) {
        const candAmt = validInputAmounts[i]!;
        if (candAmt === probe0) continue;
        if (
          !this.v4DynamicSupported ||
          (probe0 <= MAX_UINT128 && candAmt <= MAX_UINT128) ||
          probe0 > MAX_UINT128
        ) {
          probe1 = candAmt;
          break;
        }
        if (probe1 === null) probe1 = candAmt;
      }
    }
    if (probe1 === null) {
      probe1 = deriveProbeAmount(probe0, maxFlashAmount, this.v4DynamicSupported);
    }
    if (probe1 === null || probe1 === probe0) {
      return makeFallbackTemplate("single_amount_cap");
    }

    const chosen1 = this.nonConflictingFundingChoices(
      flashToken,
      probe1,
      effFundingInstances,
      effFundingPools,
    )[0];
    if (
      !chosen1 ||
      chosen1.actionAdapterId !== chosen0.actionAdapterId ||
      chosen1.fundingId !== chosen0.fundingId
    ) {
      return makeFallbackTemplate("funding_tier_split");
    }

    try {
      const legsJson = JSON.stringify(runtimeLegs);
      const pending = this.pendingTemplateProbes.get(cacheKey);
      const compiled0 =
        pending && pending.amountIn === probe0
          ? {
              root: pending.root,
              plan: pending.plan,
              executeCalldataHex: pending.executeCalldataHex,
            }
          : this.compileRawAmountForCycle({
              fundingSession,
              chosen: chosen0,
              flashToken,
              effectiveProfitToken,
              amountIn: probe0,
              legsJson,
              ...(profitTailLegsJson !== undefined ? { profitTailLegsJson } : {}),
            });
      const compiled1 =
        pending && pending.amountIn === probe1
          ? {
              root: pending.root,
              plan: pending.plan,
              executeCalldataHex: pending.executeCalldataHex,
            }
          : this.compileRawAmountForCycle({
              fundingSession,
              chosen: chosen1,
              flashToken,
              effectiveProfitToken,
              amountIn: probe1,
              legsJson,
              ...(profitTailLegsJson !== undefined ? { profitTailLegsJson } : {}),
            });
      const bytes0 = hexToBuffer(compiled0.executeCalldataHex);
      const bytes1 = hexToBuffer(compiled1.executeCalldataHex);
      if (!bytes0 || !bytes1) {
        return makeFallbackTemplate("invalid_calldata_hex");
      }
      const extracted = extractParametricTemplate({
        a0: probe0,
        bytes0,
        root0: compiled0.root,
        a1: probe1,
        bytes1,
        root1: compiled1.root,
        profitToken: effectiveProfitToken,
        templateName: compiled0.plan.templateName,
        v4DynamicSupported: this.v4DynamicSupported,
      });
      this.setParametricTemplateCacheEntry(
        blockHashLower,
        cacheKey,
        extracted ?? { nonParametric: true },
      );
      return extracted ? toTemplateOnly(extracted) : makeFallbackTemplate("non_parametric");
    } catch {
      return makeFallbackTemplate("compile_error");
    }
  }

  /**
   * Returns (or lazily compiles and caches) the binary parametric calldata template
   * (`templateCalldataHex`, `amountOffsets`, `minReturnOffsets`) for a cycle on `sourceBlockHash`
   * so downstream native/Rust local `r3a` simulation engines can patch amounts in-place without
   * re-running ABI/BotVM compilation. Returns `null` if the cycle is non-parametric or requires
   * compact non-32-byte patch offsets.
   */
  getCompiledParametricTemplate(input: {
    readonly edgeIds: readonly string[];
    readonly sourceBlock: number;
    readonly sourceBlockHash: string;
    readonly probeAmountIn?: bigint;
    readonly probeAmountInWeth?: bigint;
    readonly alreadyRotated?: boolean;
    readonly knownMaxFlashAmount?: bigint;
    readonly knownMaxFlashAmountWeth?: bigint;
    readonly quoteOverrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>;
  }): CompiledParametricTemplate | null {
    const fundingSession = this.opts.getFundingSession();
    if (!fundingSession || input.edgeIds.length < 2) return null;

    let targetEdgeIds: readonly string[] = input.edgeIds;
    let maxFlashAmount =
      input.alreadyRotated && input.knownMaxFlashAmount !== undefined && input.knownMaxFlashAmount > 0n
        ? input.knownMaxFlashAmount
        : 0n;
    let maxFlashAmountWeth: bigint | undefined =
      maxFlashAmount > 0n ? input.knownMaxFlashAmountWeth : undefined;

    if (!input.alreadyRotated) {
      const rotations = this.resolveCycleFlashRotations(input.edgeIds, 3, input.quoteOverrides);
      if (rotations.length === 0) return null;
      const selected = rotations[0]!;
      targetEdgeIds = selected.rotatedEdgeIds;
      maxFlashAmount = selected.maxFlashAmount;
      maxFlashAmountWeth = selected.maxFlashAmountWeth;
    }

    const runtimeLegs: Array<{
      tokenIn: string;
      tokenOut: string;
      program: string;
      inputMode?: "maximum";
    }> = [];
    const usedInstances = new Set<string>();
    const usedPools = new Set<string>();
    let leavesStandingPosition = false;

    for (const eid of targetEdgeIds) {
      const leg = this.compileLeg(eid, input.quoteOverrides?.get(eid));
      const shadow = this.opts.graph.getEdge(eid);
      if (!leg || !shadow) return null;
      if (shadow.leavesStandingPosition) leavesStandingPosition = true;
      runtimeLegs.push({
        tokenIn: leg.tokenIn,
        tokenOut: leg.tokenOut,
        program: leg.program,
        ...(leg.inputMode !== undefined ? { inputMode: leg.inputMode } : {}),
      });
      usedInstances.add(shadow.instanceKey.toLowerCase());
      for (const r of shadow.resources) usedPools.add(r.toLowerCase());
    }

    const flashToken = runtimeLegs[0]!.tokenIn;
    if (runtimeLegs[runtimeLegs.length - 1]!.tokenOut.toLowerCase() !== flashToken.toLowerCase()) {
      return null;
    }

    if (maxFlashAmount <= 0n) {
      maxFlashAmount = this.cappedBorrow(
        targetEdgeIds,
        this.resolveMaxNonConflictingBorrow(flashToken, usedInstances, usedPools),
        input.quoteOverrides,
      );
      maxFlashAmountWeth =
        flashToken.toLowerCase() === WETH_LOWER
          ? maxFlashAmount
          : (this.opts.graph.valueTokenInWeth(flashToken, maxFlashAmount) ?? undefined);
    }
    if (maxFlashAmount < 2n) return null;

    let probe0 = input.probeAmountIn ?? 0n;
    if (probe0 <= 0n && input.probeAmountInWeth !== undefined && input.probeAmountInWeth > 0n) {
      probe0 =
        flashToken.toLowerCase() === WETH_LOWER
          ? input.probeAmountInWeth
          : (this.opts.graph.wethToTokenAmount(flashToken, input.probeAmountInWeth) ?? 0n);
    }
    if (probe0 <= 0n || probe0 > maxFlashAmount) {
      const defaultProbe =
        flashToken.toLowerCase() === WETH_LOWER
          ? this.quoteProbeWeth
          : (this.opts.graph.wethToTokenAmount(flashToken, this.quoteProbeWeth) ?? 0n);
      if (defaultProbe > 0n && defaultProbe <= maxFlashAmount) {
        probe0 = defaultProbe;
      } else {
        const cap = this.v4DynamicSupported && maxFlashAmount > MAX_UINT128 ? MAX_UINT128 : maxFlashAmount;
        probe0 = cap > 2n ? cap >> 1n : 1n;
      }
    }
    if (probe0 <= 0n || probe0 > maxFlashAmount) return null;

    let profitTail = this.resolveProfitTailToWeth(flashToken, usedInstances, usedPools, input.quoteOverrides);
    const fundingInstances = new Set(usedInstances);
    const fundingPools = new Set(usedPools);
    if (profitTail) {
      fundingInstances.add(profitTail.instanceKeyLower);
      for (const r of profitTail.resourcesLower) fundingPools.add(r);
    }

    let chosen0 = this.nonConflictingFundingChoices(flashToken, probe0, fundingInstances, fundingPools)[0];
    if (!chosen0 && profitTail) {
      profitTail = null;
      chosen0 = this.nonConflictingFundingChoices(flashToken, probe0, usedInstances, usedPools)[0];
    }
    if (!chosen0) return null;

    const effectiveProfitToken = profitTail ? ADDR.WETH : flashToken;
    const profitTailLegsJson = profitTail?.profitTailLegsJson;
    const effFundingInstances = profitTail ? fundingInstances : usedInstances;
    const effFundingPools = profitTail ? fundingPools : usedPools;

    const blockHashLower = this.ensureParametricCacheBlock(input.sourceBlockHash);
    const legsHash = hashRuntimeLegs(runtimeLegs, profitTailLegsJson);
    const cacheKey = buildParametricTemplateCacheKey(
      blockHashLower,
      chosen0.fundingId,
      chosen0.actionAdapterId,
      flashToken,
      targetEdgeIds,
      legsHash,
    );

    const toPublicTemplate = (entry: ParametricTemplateEntry): CompiledParametricTemplate | null => {
      // Fail closed if non-32-byte uint128 patches are required so pure-32B callers never mispatch.
      if (entry.amountOffsets16.length > 0) return null;
      return {
        templateCalldataHex: entry.templateCalldataHex,
        amountOffsets: entry.amountOffsets,
        minReturnOffsets: entry.minReturnOffsets,
        profitToken: effectiveProfitToken,
        rotatedEdgeIds: targetEdgeIds,
        maxFlashAmount,
        ...(maxFlashAmountWeth !== undefined ? { maxFlashAmountWeth } : {}),
        ...(chosen0.fundingId !== undefined ? { fundingId: chosen0.fundingId } : {}),
        actionAdapterId: chosen0.actionAdapterId,
        leavesStandingPosition,
      };
    };

    const cached = this.getParametricTemplateCacheEntry(blockHashLower, cacheKey);
    if (cached) {
      return cached.nonParametric ? null : toPublicTemplate(cached);
    }

    const probe1 = deriveProbeAmount(probe0, maxFlashAmount, this.v4DynamicSupported);
    if (probe1 === null || probe1 === probe0) return null;
    const chosen1 = this.nonConflictingFundingChoices(flashToken, probe1, effFundingInstances, effFundingPools)[0];
    if (
      !chosen1 ||
      chosen1.actionAdapterId !== chosen0.actionAdapterId ||
      chosen1.fundingId !== chosen0.fundingId
    ) {
      return null;
    }

    try {
      const legsJson = JSON.stringify(runtimeLegs);
      const pending = this.pendingTemplateProbes.get(cacheKey);
      const compiled0 =
        pending && pending.amountIn === probe0
          ? {
              root: pending.root,
              plan: pending.plan,
              executeCalldataHex: pending.executeCalldataHex,
            }
          : this.compileRawAmountForCycle({
              fundingSession,
              chosen: chosen0,
              flashToken,
              effectiveProfitToken,
              amountIn: probe0,
              legsJson,
              ...(profitTailLegsJson !== undefined ? { profitTailLegsJson } : {}),
            });
      const compiled1 =
        pending && pending.amountIn === probe1
          ? {
              root: pending.root,
              plan: pending.plan,
              executeCalldataHex: pending.executeCalldataHex,
            }
          : this.compileRawAmountForCycle({
              fundingSession,
              chosen: chosen1,
              flashToken,
              effectiveProfitToken,
              amountIn: probe1,
              legsJson,
              ...(profitTailLegsJson !== undefined ? { profitTailLegsJson } : {}),
            });
      const bytes0 = hexToBuffer(compiled0.executeCalldataHex);
      const bytes1 = hexToBuffer(compiled1.executeCalldataHex);
      if (!bytes0 || !bytes1) return null;
      const extracted = extractParametricTemplate({
        a0: probe0,
        bytes0,
        root0: compiled0.root,
        a1: probe1,
        bytes1,
        root1: compiled1.root,
        profitToken: effectiveProfitToken,
        templateName: compiled0.plan.templateName,
        v4DynamicSupported: this.v4DynamicSupported,
      });
      this.setParametricTemplateCacheEntry(
        blockHashLower,
        cacheKey,
        extracted ?? { nonParametric: true },
      );
      return extracted ? toPublicTemplate(extracted) : null;
    } catch {
      return null;
    }
  }

  /**
   * Compiles multiple coarse-grid amounts for a single already-rotated cycle while
   * resolving legs, pool sets, binary parametric templates, and `maxFlashAmount` once instead
   * of repeating identical leg/borrow/BotVM compilation work per amount. Produces byte-for-byte
   * identical `ResolvedPlan` and `executeCalldataHex` outputs to calling `compileCycleExecution`
   * for each amount individually.
   */
  compileCycleExecutionBatch(input: {
    readonly edgeIds: readonly string[];
    readonly amounts: ReadonlyArray<{ readonly amountInWeth: bigint; readonly amountIn: bigint }>;
    readonly sourceBlock: number;
    readonly sourceBlockHash: string;
    readonly knownMaxFlashAmount?: bigint;
    readonly knownMaxFlashAmountWeth?: bigint;
    readonly quoteOverrides?: ReadonlyMap<string, { readonly amountIn: bigint; readonly amountOut: bigint }>;
  }): ReadonlyArray<{
    readonly amountInWeth: bigint;
    readonly amountIn: bigint;
    readonly executeCalldataHex: string;
    readonly profitToken: string;
    readonly tailConversionEdgeId?: string;
    readonly rotatedEdgeIds: readonly string[];
    readonly maxFlashAmount: bigint;
    readonly maxFlashAmountWeth?: bigint;
    readonly plan: ResolvedPlan;
    readonly leavesStandingPosition: boolean;
  }> {
    const fundingSession = this.opts.getFundingSession();
    if (!fundingSession || input.edgeIds.length < 2 || input.amounts.length === 0) return [];

    const targetEdgeIds = input.edgeIds;
    const runtimeLegs: Array<{
      tokenIn: string;
      tokenOut: string;
      program: string;
      inputMode?: "maximum";
    }> = [];
    const usedInstances = new Set<string>();
    const usedPools = new Set<string>();
    let leavesStandingPosition = false;

    for (const eid of targetEdgeIds) {
      const leg = this.compileLeg(eid, input.quoteOverrides?.get(eid));
      const shadow = this.opts.graph.getEdge(eid);
      if (!leg || !shadow) return [];
      if (shadow.leavesStandingPosition) leavesStandingPosition = true;
      runtimeLegs.push({
        tokenIn: leg.tokenIn,
        tokenOut: leg.tokenOut,
        program: leg.program,
        ...(leg.inputMode !== undefined ? { inputMode: leg.inputMode } : {}),
      });
      usedInstances.add(shadow.instanceKey.toLowerCase());
      for (const r of shadow.resources) usedPools.add(r.toLowerCase());
    }

    const flashToken = runtimeLegs[0]!.tokenIn;
    if (runtimeLegs[runtimeLegs.length - 1]!.tokenOut.toLowerCase() !== flashToken.toLowerCase()) {
      return [];
    }

    let maxFlashAmount =
      input.knownMaxFlashAmount !== undefined && input.knownMaxFlashAmount > 0n
        ? input.knownMaxFlashAmount
        : 0n;
    let maxFlashAmountWeth: bigint | undefined =
      maxFlashAmount > 0n ? input.knownMaxFlashAmountWeth : undefined;
    if (maxFlashAmount <= 0n) {
      maxFlashAmount = this.cappedBorrow(
        targetEdgeIds,
        this.resolveMaxNonConflictingBorrow(flashToken, usedInstances, usedPools),
        input.quoteOverrides,
      );
      maxFlashAmountWeth =
        flashToken.toLowerCase() === WETH_LOWER
          ? maxFlashAmount
          : (this.opts.graph.valueTokenInWeth(flashToken, maxFlashAmount) ?? undefined);
    }
    if (maxFlashAmount <= 0n) return [];

    const baseProfitTail = this.resolveProfitTailToWeth(flashToken, usedInstances, usedPools, input.quoteOverrides);
    const tailFundingInstances = baseProfitTail ? new Set(usedInstances) : usedInstances;
    const tailFundingPools = baseProfitTail ? new Set(usedPools) : usedPools;
    if (baseProfitTail) {
      tailFundingInstances.add(baseProfitTail.instanceKeyLower);
      for (const r of baseProfitTail.resourcesLower) tailFundingPools.add(r);
    }

    const blockHashLower = this.ensureParametricCacheBlock(input.sourceBlockHash);

    interface TailVariant {
      readonly useProfitTail: boolean;
      readonly effectiveProfitToken: string;
      readonly profitTailLegsJson?: string;
      readonly tailMeta: { readonly tailConversionEdgeId?: string };
      readonly legsHash: string;
    }
    let withTailVariant: TailVariant | undefined;
    let withoutTailVariant: TailVariant | undefined;
    const getTailVariant = (useProfitTail: boolean): TailVariant => {
      if (useProfitTail && baseProfitTail) {
        if (!withTailVariant) {
          withTailVariant = {
            useProfitTail: true,
            effectiveProfitToken: ADDR.WETH,
            profitTailLegsJson: baseProfitTail.profitTailLegsJson,
            tailMeta: { tailConversionEdgeId: baseProfitTail.edgeId },
            legsHash: hashRuntimeLegs(runtimeLegs, baseProfitTail.profitTailLegsJson),
          };
        }
        return withTailVariant;
      }
      if (!withoutTailVariant) {
        withoutTailVariant = {
          useProfitTail: false,
          effectiveProfitToken: flashToken,
          tailMeta: {},
          legsHash: hashRuntimeLegs(runtimeLegs, undefined),
        };
      }
      return withoutTailVariant;
    };

    type BatchCandidate = {
      readonly index: number;
      readonly amountInWeth: bigint;
      readonly amountIn: bigint;
      readonly chosen: { readonly actionAdapterId: string; readonly fundingId?: string };
      readonly variant: TailVariant;
      readonly cacheKey: string;
    };
    type BatchGroup = {
      readonly cacheKey: string;
      readonly variant: TailVariant;
      readonly candidates: BatchCandidate[];
    };
    type BatchResultItem = {
      readonly amountInWeth: bigint;
      readonly amountIn: bigint;
      readonly executeCalldataHex: string;
      readonly profitToken: string;
      readonly tailConversionEdgeId?: string;
      readonly rotatedEdgeIds: readonly string[];
      readonly maxFlashAmount: bigint;
      readonly maxFlashAmountWeth?: bigint;
      readonly plan: ResolvedPlan;
      readonly leavesStandingPosition: boolean;
    };

    const groups = new Map<string, BatchGroup>();
    let candidateCount = 0;
    for (let i = 0; i < input.amounts.length; i++) {
      const { amountInWeth, amountIn } = input.amounts[i]!;
      if (amountIn <= 0n || amountIn > maxFlashAmount) continue;
      let useProfitTail = baseProfitTail !== null;
      let chosen = useProfitTail
        ? this.nonConflictingFundingChoices(flashToken, amountIn, tailFundingInstances, tailFundingPools)[0]
        : undefined;
      if (!chosen) {
        useProfitTail = false;
        chosen = this.nonConflictingFundingChoices(flashToken, amountIn, usedInstances, usedPools)[0];
      }
      if (!chosen) continue;
      const variant = getTailVariant(useProfitTail);
      const cacheKey = buildParametricTemplateCacheKey(
        blockHashLower,
        chosen.fundingId,
        chosen.actionAdapterId,
        flashToken,
        targetEdgeIds,
        variant.legsHash,
      );
      const groupKey = `${cacheKey}|tail=${variant.useProfitTail ? 1 : 0}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = { cacheKey, variant, candidates: [] };
        groups.set(groupKey, group);
      }
      group.candidates.push({ index: i, amountInWeth, amountIn, chosen, variant, cacheKey });
      candidateCount++;
    }
    if (candidateCount === 0) return [];

    const resultsByIndex = new Map<number, BatchResultItem>();
    let cachedLegsJson: string | undefined;
    const getLegsJson = (): string => {
      if (cachedLegsJson === undefined) {
        cachedLegsJson = JSON.stringify(runtimeLegs);
      }
      return cachedLegsJson;
    };

    const makeResultItem = (
      cand: BatchCandidate,
      executeCalldataHex: string,
      plan: ResolvedPlan,
    ): BatchResultItem => ({
      amountInWeth: cand.amountInWeth,
      amountIn: cand.amountIn,
      executeCalldataHex,
      profitToken: cand.variant.effectiveProfitToken,
      ...cand.variant.tailMeta,
      rotatedEdgeIds: targetEdgeIds,
      maxFlashAmount,
      ...(maxFlashAmountWeth !== undefined ? { maxFlashAmountWeth } : {}),
      plan,
      leavesStandingPosition,
    });

    const compileCandidateDirect = (
      cand: BatchCandidate,
    ): { readonly root: ResolvedPlanNode; readonly plan: ResolvedPlan; readonly executeCalldataHex: string } | null => {
      try {
        const compiled = this.compileRawAmountForCycle({
          fundingSession,
          chosen: cand.chosen,
          flashToken,
          effectiveProfitToken: cand.variant.effectiveProfitToken,
          amountIn: cand.amountIn,
          legsJson: getLegsJson(),
          ...(cand.variant.profitTailLegsJson !== undefined
            ? { profitTailLegsJson: cand.variant.profitTailLegsJson }
            : {}),
        });
        resultsByIndex.set(cand.index, makeResultItem(cand, compiled.executeCalldataHex, compiled.plan));
        return compiled;
      } catch (err) {
        if (this.compileErrorWarnCount < 5) {
          this.compileErrorWarnCount++;
          console.warn(
            `[backrun/compiler] compileCycleExecutionBatch failed (flash=${flashToken.slice(0, 10)}): ` +
              `${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return null;
      }
    };

    const canSeedSimulatorCache =
      this.canDelegateCompileToSimulator() &&
      typeof this.simulator!.seedPrecompiledPlan === "function";

    const materializeOrDirect = (
      cand: BatchCandidate,
      entry: ParametricTemplateEntry,
    ): void => {
      if (cand.amountIn <= entry.maxValidAmount && cand.amountIn + 1n <= MAX_UINT256) {
        const { executeCalldataHex, plan } = this.materializeFromParametricTemplate(entry, cand.amountIn);
        if (canSeedSimulatorCache) {
          this.simulator!.seedPrecompiledPlan(plan, executeCalldataHex);
        }
        resultsByIndex.set(cand.index, makeResultItem(cand, executeCalldataHex, plan));
      } else {
        compileCandidateDirect(cand);
      }
    };

    for (const { cacheKey, variant, candidates: group } of groups.values()) {
      const cached = this.getParametricTemplateCacheEntry(blockHashLower, cacheKey);
      if (cached) {
        if (!cached.nonParametric) {
          for (const cand of group) {
            materializeOrDirect(cand, cached);
          }
        } else {
          for (const cand of group) {
            compileCandidateDirect(cand);
          }
        }
        continue;
      }

      // Cache miss: pick two distinct in-batch probe amounts spanning the group's dynamic range.
      const first = group[0]!;
      let second: BatchCandidate | undefined;
      for (let i = group.length - 1; i >= 1; i--) {
        const cand = group[i]!;
        if (cand.amountIn === first.amountIn) continue;
        if (
          !this.v4DynamicSupported ||
          (first.amountIn <= MAX_UINT128 && cand.amountIn <= MAX_UINT128) ||
          first.amountIn > MAX_UINT128
        ) {
          second = cand;
          break;
        }
        if (second === undefined) {
          second = cand;
        }
      }

      if (second !== undefined) {
        const compiled0 = compileCandidateDirect(first);
        const compiled1 = compileCandidateDirect(second);
        let templateEntry: ParametricTemplateEntry | null = null;
        if (compiled0 && compiled1) {
          const bytes0 = hexToBuffer(compiled0.executeCalldataHex);
          const bytes1 = hexToBuffer(compiled1.executeCalldataHex);
          if (bytes0 && bytes1) {
            templateEntry = extractParametricTemplate({
              a0: first.amountIn,
              bytes0,
              root0: compiled0.root,
              a1: second.amountIn,
              bytes1,
              root1: compiled1.root,
              profitToken: variant.effectiveProfitToken,
              templateName: compiled0.plan.templateName,
              v4DynamicSupported: this.v4DynamicSupported,
            });
            this.setParametricTemplateCacheEntry(
              blockHashLower,
              cacheKey,
              templateEntry ?? { nonParametric: true },
            );
          }
        }

        for (const cand of group) {
          if (cand === first || cand === second) continue;
          if (templateEntry) {
            materializeOrDirect(cand, templateEntry);
          } else {
            compileCandidateDirect(cand);
          }
        }
      } else {
        // Single distinct amount in this batch group; leverage/update pending probe cache.
        const pending = this.pendingTemplateProbes.get(cacheKey);
        if (pending && pending.amountIn === first.amountIn) {
          for (const cand of group) {
            resultsByIndex.set(cand.index, makeResultItem(cand, pending.executeCalldataHex, pending.plan));
          }
          continue;
        }
        const compiled0 = compileCandidateDirect(first);
        if (compiled0) {
          const bytes0 = hexToBuffer(compiled0.executeCalldataHex);
          if (bytes0) {
            if (pending && pending.amountIn !== first.amountIn) {
              const extracted = extractParametricTemplate({
                a0: pending.amountIn,
                bytes0: pending.calldataBytes,
                root0: pending.root,
                a1: first.amountIn,
                bytes1: bytes0,
                root1: compiled0.root,
                profitToken: variant.effectiveProfitToken,
                templateName: compiled0.plan.templateName,
                v4DynamicSupported: this.v4DynamicSupported,
              });
              this.setParametricTemplateCacheEntry(
                blockHashLower,
                cacheKey,
                extracted ?? { nonParametric: true },
              );
            } else {
              this.setPendingTemplateProbe(blockHashLower, cacheKey, {
                amountIn: first.amountIn,
                executeCalldataHex: compiled0.executeCalldataHex,
                calldataBytes: bytes0,
                root: compiled0.root,
                plan: compiled0.plan,
                templateName: compiled0.plan.templateName,
              });
            }
          }
          for (let i = 1; i < group.length; i++) {
            const dup = group[i]!;
            resultsByIndex.set(dup.index, makeResultItem(dup, compiled0.executeCalldataHex, compiled0.plan));
          }
        }
      }
    }

    const out: BatchResultItem[] = [];
    for (let i = 0; i < input.amounts.length; i++) {
      const item = resultsByIndex.get(i);
      if (item !== undefined) out.push(item);
    }
    return out;
  }

  /** Optional post-simulation static lowering using verified execution logs. */
  tryLowerWithLogs(input: {
    readonly root: ResolvedPlanNode;
    readonly compiledRootScript: Uint8Array;
    readonly netProfit: bigint;
    readonly logs: readonly StaticLoweringSimLog[];
    readonly warmAllowances?: ReadonlySet<string>;
  }): string | null {
    const lowered = lowerResolvedPlanToDirectScript({
      root: input.root,
      compiledRootScript: input.compiledRootScript,
      executor: this.executorAddress,
      netProfit: input.netProfit,
      logs: input.logs,
      ...(input.warmAllowances ? { warmAllowances: input.warmAllowances } : {}),
    });
    if (!lowered || lowered.script.length >= input.compiledRootScript.length) return null;
    return this.preferRawEntry && canUseRawExecuteCalldata(lowered.script)
      ? buildRawExecuteCalldata(lowered.script)
      : buildExecuteCalldata(lowered.script);
  }
}

export interface NativeCompiledCycleTemplateEntry {
  readonly cacheable: boolean;
  readonly routeKey: string;
  readonly rotatedEdgeIds: readonly string[];
  readonly templateBytesHex: string;
  /** Exact Rust `CompiledCycleTemplateEntry` serde field names (`hot_pipeline.rs`). */
  readonly amountOffsets16: readonly number[];
  readonly amountOffsets: readonly number[];
  readonly minReturnOffsets: readonly number[];
  readonly maxAmountIn: string;
  readonly maxFlashAmount: string;
  /** Convenience aliases matching TS callers. */
  readonly patchOffsets16: readonly number[];
  readonly patchOffsets32: readonly number[];
  readonly minReturnOffsets32: readonly number[];
  readonly legVersions: readonly string[];
  readonly compilerAuthorityEpoch: number;
  readonly maxAmountInWei: string;
  readonly maxFlashAmountWei: string;
  readonly maxFlashAmountWeth?: string;
  readonly profitToken: string;
  readonly flashToken: string;
  readonly tailConversionEdgeId?: string;
  readonly profitToWethNum?: string;
  readonly profitToWethDen?: string;
  readonly fundingSource: string;
  readonly fundingId?: string;
  readonly actionAdapterId: string;
  readonly adapterTag: string;
  readonly executionAdapter: string;
  readonly blockIdentity: string;
  readonly leavesStandingPosition: boolean;
  readonly dynamicSignedOrUnsupported: boolean;
  readonly fallbackReason?: string;
}

/**
 * Converts a `CompiledCycleTemplateOnly` result into a wire-ready Rust `CompiledCycleTemplateEntry`.
 * Dynamic signed / RFQ / non-parametric routes strictly emit `cacheable: false` and MUST NEVER
 * be inserted into Rust's `CycleTemplateCache`.
 */
export function toNativeCompiledCycleTemplateEntry(
  compiled: CompiledCycleTemplateOnly,
  opts: { readonly compilerAuthorityEpoch: number; readonly routeKey?: string },
): NativeCompiledCycleTemplateEntry {
  const cacheable = !compiled.dynamicSignedOrUnsupported && compiled.templateBytes.length > 0;
  const routeKey = opts.routeKey ?? compiled.rotatedEdgeIds.join("->");
  const templateBytesHex = cacheable
    ? `0x${Buffer.from(compiled.templateBytes).toString("hex")}`
    : "0x";
  const amountOffsets16 = Object.freeze([...compiled.amountOffsets16]);
  const amountOffsets = Object.freeze([...compiled.amountOffsets]);
  const minReturnOffsets = Object.freeze([...compiled.minReturnOffsets]);
  const maxAmountIn = compiled.maxAmountIn.toString();
  const maxFlashAmount = compiled.maxFlashAmount.toString();
  return Object.freeze({
    cacheable,
    routeKey,
    rotatedEdgeIds: Object.freeze([...compiled.rotatedEdgeIds]),
    templateBytesHex,
    amountOffsets16,
    amountOffsets,
    minReturnOffsets,
    maxAmountIn,
    maxFlashAmount,
    patchOffsets16: amountOffsets16,
    patchOffsets32: amountOffsets,
    minReturnOffsets32: minReturnOffsets,
    legVersions: Object.freeze([...compiled.legVersions]),
    compilerAuthorityEpoch: Math.max(0, Math.trunc(opts.compilerAuthorityEpoch)),
    maxAmountInWei: maxAmountIn,
    maxFlashAmountWei: maxFlashAmount,
    ...(compiled.maxFlashAmountWeth !== undefined
      ? { maxFlashAmountWeth: compiled.maxFlashAmountWeth.toString() }
      : {}),
    profitToken: compiled.profitToken.toLowerCase(),
    flashToken: compiled.flashToken.toLowerCase(),
    ...(compiled.tailConversionEdgeId !== undefined
      ? { tailConversionEdgeId: compiled.tailConversionEdgeId }
      : {}),
    ...(compiled.profitToWethNum !== undefined
      ? { profitToWethNum: compiled.profitToWethNum.toString() }
      : {}),
    ...(compiled.profitToWethDen !== undefined
      ? { profitToWethDen: compiled.profitToWethDen.toString() }
      : {}),
    fundingSource: compiled.fundingSource,
    ...(compiled.fundingId !== undefined ? { fundingId: compiled.fundingId } : {}),
    actionAdapterId: compiled.actionAdapterId,
    adapterTag: compiled.executionAdapter,
    executionAdapter: compiled.executionAdapter,
    blockIdentity: compiled.blockIdentity.toLowerCase(),
    leavesStandingPosition: compiled.leavesStandingPosition,
    dynamicSignedOrUnsupported: compiled.dynamicSignedOrUnsupported,
    ...(compiled.fallbackReason !== undefined ? { fallbackReason: compiled.fallbackReason } : {}),
  });
}

export interface BuildPropAmmR2ProbeSpecsInput {
  readonly compiler: Pick<BackrunRouteCompilerImpl, "isEdgePrepared" | "compileQuoteProbeItem">;
  readonly graph: Pick<BackrunOverlayGraph, "getEdge"> & Partial<Pick<BackrunOverlayGraph, "getEdgeSlotMap">>;
  readonly edgeSlotMap?: Readonly<Record<string, number>>;
  readonly targetEdgeIds: Iterable<string>;
  readonly standbyEdgeIds?: ReadonlySet<string>;
  readonly ownerAddress: string;
  readonly diagnosticKeyHex?: string;
  readonly gasLimit?: number;
  readonly maxProbes?: number;
}

export interface BuildPropAmmR2ProbeSpecsResult {
  readonly probes: readonly PropAmmR2ProbeSpec[];
  readonly audit: R2ProbeRegistrationAudit;
}

/**
 * Compiles the full active + standby startup-table PropAMM `PropAmmR2ProbeSpec[]` once per block
 * for atomic registration inside Rust `commitBlockState` (`ARCH-03`, `ARCH-05`, `P0-01`).
 *
 * Guarantees ZERO silent compilation drops: every unique target edge either produces a valid
 * `PropAmmR2ProbeSpec` or records an explicit `[edgeId, reason]` entry in `audit.failedReasons`,
 * preserving `audit.targetEdges === audit.succeededEdges + audit.failedEdges`.
 */
export function buildPropAmmR2ProbeSpecsWithAudit(
  input: BuildPropAmmR2ProbeSpecsInput,
): BuildPropAmmR2ProbeSpecsResult {
  const ownerLower = input.ownerAddress.toLowerCase();
  const gasLimit = Math.max(
    500_000,
    Math.trunc(input.gasLimit ?? Number(STARTUP_BATCH_ITEM_GAS_CAP + 500_000n)),
  );
  const maxProbes = Math.max(1, Math.trunc(input.maxProbes ?? 4_096));
  const resolvedSlotMap = input.edgeSlotMap ?? input.graph.getEdgeSlotMap?.();
  const seen = new Set<string>();
  const probes: PropAmmR2ProbeSpec[] = [];
  const failedReasons: Array<readonly [string, string]> = [];

  for (const rawId of input.targetEdgeIds) {
    if (typeof rawId !== "string" || rawId.length === 0 || seen.has(rawId)) continue;
    seen.add(rawId);

    if (probes.length >= maxProbes) {
      failedReasons.push(Object.freeze([rawId, `probe_cap_exceeded:${maxProbes}`] as const));
      continue;
    }

    const edge = input.graph.getEdge(rawId);
    if (!edge || !edge.conversion) {
      failedReasons.push(Object.freeze([rawId, "edge_not_in_graph"] as const));
      continue;
    }

    if (!input.compiler.isEdgePrepared(rawId)) {
      failedReasons.push(Object.freeze([rawId, "edge_not_prepared"] as const));
      continue;
    }

    let compiledItem: CompiledStartupBatchItem | null;
    try {
      compiledItem = input.compiler.compileQuoteProbeItem(rawId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failedReasons.push(Object.freeze([rawId, `compile_quote_probe_error:${msg.slice(0, 160)}`] as const));
      continue;
    }
    if (!compiledItem) {
      failedReasons.push(Object.freeze([rawId, "compile_quote_probe_null"] as const));
      continue;
    }

    let dataHex: string;
    try {
      dataHex = encodeStartupBatchCalldata([compiledItem], STARTUP_BATCH_ITEM_GAS_CAP);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failedReasons.push(Object.freeze([rawId, `encode_batch_calldata_error:${msg.slice(0, 160)}`] as const));
      continue;
    }
    if (typeof dataHex !== "string" || !dataHex.startsWith("0x") || dataHex.length <= 2) {
      failedReasons.push(Object.freeze([rawId, "encode_batch_calldata_empty"] as const));
      continue;
    }

    const slotIndex = resolvedSlotMap?.[rawId];
    const conflictResources =
      edge.conflictResources.length > 0
        ? edge.conflictResources.map((r) => r.toLowerCase())
        : [edge.instanceKey.toLowerCase(), ...edge.resources.map((r) => r.toLowerCase())];
    probes.push(
      Object.freeze({
        edgeId: rawId,
        protocol: "startup_prefix_batch_probe" as const,
        from: ownerLower,
        to: ownerLower,
        dataHex,
        gasLimit,
        amountInRaw: compiledItem.compiled.amount.toString(),
        poolAddress: edge.tokenEdge.target.toLowerCase(),
        instanceKey: edge.instanceKey.toLowerCase(),
        tokenIn: edge.tokenIn.toLowerCase(),
        tokenOut: edge.tokenOut.toLowerCase(),
        recorderAddress: compiledItem.compiled.recorder.toLowerCase(),
        ...(input.diagnosticKeyHex ? { diagnosticKeyHex: input.diagnosticKeyHex } : {}),
        diagnosticFlowHashes: Object.freeze([...compiledItem.compiled.diagnosticFlowHashes]),
        isStandby: Boolean(input.standbyEdgeIds?.has(rawId)),
        ...(typeof slotIndex === "number" && Number.isInteger(slotIndex) && slotIndex >= 0
          ? { slotIndex }
          : {}),
        conflictResources: Object.freeze(conflictResources),
      }),
    );
  }

  const audit: R2ProbeRegistrationAudit = Object.freeze({
    targetEdges: seen.size,
    succeededEdges: probes.length,
    failedEdges: failedReasons.length,
    failedReasons: Object.freeze(failedReasons),
  });

  return Object.freeze({
    probes: Object.freeze(probes),
    audit,
  });
}
