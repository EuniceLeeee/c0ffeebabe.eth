import type { SimulationPhaseTiming } from "./sim-amount-selector.js";
import { appendFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getBytes, Interface, keccak256, toUtf8Bytes } from "ethers";
import { fastKeccak256Bytes, fastKeccak256Utf8 } from "../fast-keccak.js";
import { compilePlan, type BotVmV4CompileOptions } from "../../shared/compiler/compiler.js";
import { supportsBotVmV4DynamicOpcodes } from "../../shared/coinbase-bribe.js";
import {
  applyBotVmV4ParametricPatchesHex,
  extractBotVmV4ParametricTemplate,
  isBotVmV4CompactDynamicScript,
  type BotVmV4ParametricTemplate,
} from "../../shared/executor/botvm-v4-dynamic-compiler.js";
import { bytesToHex } from "../../shared/compiler/encoder.js";
import { ADDR } from "../../shared/constants/addresses.js";
import { buildExecuteCalldata, buildRawExecuteCalldata, canUseRawExecuteCalldata, type BotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import {
  buildLoweredBotVmCandidates,
  warmPlanAllowances,
  warmPlanStaticCalls,
} from "../../shared/executor/botvm-execution-optimizer.js";
import type {
  BotVmCallTraceFrame,
  StaticLoweringSimLog,
} from "../../shared/executor/botvm-static-lowering.js";
import { postJsonRpc, StateCallAbortedError } from "../../shared/state/state-backend.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import { nextBlockBaseFee } from "../ev-evaluator.js";
import { isRpcThrottleError, isRpcQuotaExhaustedError } from "../rpc-throttle-guard.js";
import type { ResolvedPlan } from "../solver/solver.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { SimulationResult } from "./botvm-simulator.js";
import {
  getConfiguredRustRevmStateBridge,
  type MdbxAccountOverride,
  type MdbxDirtyEdgeProbeInput,
  type MdbxR2EnvelopeInput,
  type MdbxR3aCycleOutcome,
  type MdbxR3aTwoStageConfig,
  type RustRevmStateBridge,
} from "./rust-revm-state-bridge.js";
import type { MdbxWireR3aCycleInput } from "./hot-wire-codec.js";
import { RevmStrictError, validateInputFundingOverrides, type InputFundingOverrides } from "../revm-sim-client.js";
import type { RevertCallFrame, RevertTraceEvidence } from "./revert-hop.js";
import { HOP_DIAGNOSTIC_SLOT, supportsHopDiagnostics } from "./direct-revert-hop.js";
import { compileStartupPrefix, startupPrefixReceipts, startupPrefixFailure,
  type StartupPrefixInput, type StartupPrefixReceipt } from "./startup-prefix-program.js";
import {
  buildBatchProbeOwnerCode,
  buildBatchRecorderCode,
  buildStartupBatchItem,
  decodeStartupBatchReturnData,
  encodeStartupBatchCalldata,
  STARTUP_BATCH_ITEM_GAS_CAP,
  STARTUP_BATCH_MAX_CALLS_PER_SIM,
  STARTUP_BATCH_MAX_ITEMS_PER_CALL,
  type CompiledStartupBatchItem,
} from "./startup-prefix-batch-probe.js";
import {
  buildSolverBatchItem,
  buildSolverBatchOwnerCode,
  buildSolverParametricItem,
  decodeSolverBatchReturnData,
  decodeSolverParametricBatchReturnData,
  deduplicateSolverBatchItems,
  encodeSolverBatchCalldata,
  encodeSolverParametricBatchCalldata,
  SOLVER_BATCH_ITEM_GAS_CAP,
  SOLVER_BATCH_MAX_CALLS_PER_SIM,
  SOLVER_BATCH_MAX_ITEMS_PER_CALL,
  solverBatchExecutionDedupKey,
  type CompiledSolverBatchItem,
  type CompiledSolverParametricItem,
  type DecodedSolverBatchOutcome,
  type DecodedSolverParametricOutcome,
} from "./solver-batch-probe.js";
import { selectRefinementBatch } from "./sim-amount-search.js";

import {
  computeStateDiffDigest,
  isNonEmptyStateDiffOverrides,
  mergeExternalStateDiffWithInternal,
  toLocalStateDiffAccountOverrides,
  validateSanitizedStateDiffOverrides,
  type SanitizedStateDiffOverrides,
} from "./state-diff-override.js";
import type {
  LocalR2AccountOverride,
  LocalR2Envelope,
  LocalR2EnvelopeOutcome,
  LocalR2TargetEnv,
  R3aShadowExpectedCycle,
  StateStreamLocalR2Runner,
} from "./r2-local.js";

const ERC20 = new Interface([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
]);
interface ProfitableSimMeta {
  readonly input: EthSimulateV1ExecutionInput;
  readonly logs: readonly StaticLoweringSimLog[];
}

export interface EthSimulateV1PrefixCall {
  readonly from: string;
  readonly to: string;
  readonly data: string;
  readonly value?: string;
  readonly gas?: string;
  readonly gasPrice?: string;
  readonly maxFeePerGas?: string;
  readonly maxPriorityFeePerGas?: string;
  readonly type?: string;
  readonly accessList?: readonly { readonly address: string; readonly storageKeys: readonly string[] }[];
  readonly authorizationList?: readonly Record<string, unknown>[];
  readonly blobVersionedHashes?: readonly string[];
}
export interface StaticLoweringSimReceipt {
  readonly mode: string;
  readonly originalBytes: number;
  readonly loweredBytes: number;
  readonly originalGasUsed: bigint;
  readonly loweredGasUsed: bigint;
  readonly savedGas: bigint;
}

export interface ParametricCycleSimulationRequest<TMeta = unknown> {
  readonly profitToken: string;
  readonly maxAmountIn?: bigint;
  readonly fineCount?: number;
  readonly coarsePlans: readonly ResolvedPlan[];
  /**
   * Optional full ascending coarse amount grid (e.g. all 6 amounts) when the caller
   * pre-compiled only 2 seed plans in `coarsePlans` for parametric template extraction.
   * When template extraction succeeds, parametric execution runs over `fullCoarseAmounts`;
   * on non-parametric fallback, any missing amounts are lazily materialized via
   * `materializePlanAtAmount`.
   */
  readonly fullCoarseAmounts?: readonly bigint[];
  readonly coarseMetaByAmount?: ReadonlyMap<bigint, TMeta>;
  readonly materializePlanAtAmount: (amountIn: bigint) => {
    readonly plan: ResolvedPlan;
    readonly meta?: TMeta;
  } | null;
}

export interface ParametricCycleSimulationTrialFact {
  readonly amountInRaw: bigint;
  readonly status: "ok" | "revert" | "not_run" | "unknown";
  /** Present ONLY when `status === "ok"`. NEVER populated for `"not_run"` or `"unknown"`. */
  readonly grossProfitRaw?: bigint;
  /** Present ONLY when executed (`status === "ok" | "revert"`). */
  readonly gasUsed?: bigint;
  readonly phase?: "coarse" | "fine" | "whale";
  readonly reason?: string;
}

export interface ParametricCycleSimulationOutcome<TMeta = unknown> {
  readonly bestAmount: bigint;
  readonly bestPlan: ResolvedPlan;
  readonly bestMeta?: TMeta;
  readonly bestResult: EthSimulateV1SimulationResult;
  readonly seedAmount: bigint;
  readonly seedRevertResult?: EthSimulateV1SimulationResult;
  readonly trialsRun: number;
  readonly fineProbes: readonly bigint[];
  readonly xVertex: bigint | null;
  readonly trialFacts?: readonly ParametricCycleSimulationTrialFact[];
  readonly executionMode?: "parametric" | "upfront_fallback" | "runtime_fallback";
}

const profitableSimMeta = new WeakMap<SimulationResult, ProfitableSimMeta>();
const staticLoweringReceipts = new WeakMap<SimulationResult, StaticLoweringSimReceipt>();

export function getStaticLoweringReceipt(result: SimulationResult): StaticLoweringSimReceipt | undefined {
  return staticLoweringReceipts.get(result);
}
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const TX_GAS = 0x1000000n; // Same original transaction limit as BotVMSimulator.
const OWNER_GAS_BALANCE = 10_000n * 10n ** 18n;
const HEX_DATA_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
function fastHexBytes(hexStr: string): Uint8Array {
  if (
    typeof hexStr === "string" &&
    hexStr.length >= 2 &&
    (hexStr.length & 1) === 0 &&
    hexStr.charCodeAt(0) === 48 &&
    hexStr.charCodeAt(1) === 120
  ) {
    if (hexStr.length === 2) return new Uint8Array(0);
    const body = hexStr.slice(2);
    const buf = Buffer.from(body, "hex");
    if (buf.length * 2 === body.length) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  return getBytes(hexStr);
}
function boundedBatchEnvInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  return raw !== undefined && /^[1-9]\d*$/.test(raw) ? Math.max(min, Math.min(max, Number(raw))) : fallback;
}
/** Rollback switch for native Rust MDBX two-stage R3a sizing (`SEARCHER_R3A_TWO_STAGE=0` disables). */
export function isR3aTwoStageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SEARCHER_R3A_TWO_STAGE?.trim() !== "0";
}

/**
 * Thread budget for hot-path State-Stream MDBX calls (R2 dirty-edge pricing with stateDiff
 * overrides and two-stage R3a sizing). Default `4` (clamped `1..6`) leaves dedicated cores
 * for Node, `joint_dfs`, Reth, and Nimbus on 8-vCPU production hosts.
 */
export function resolveMdbxHotThreads(env: NodeJS.ProcessEnv = process.env): number {
  return boundedBatchEnvInt(env.SEARCHER_MDBX_HOT_THREADS?.trim(), 4, 1, 6);
}

/**
 * Thread budget for cold-start / BlockScan bulk MDBX pricing (`extraStateDiffOverrides === undefined`).
 * Default `6` (clamped `1..8`).
 */
export function resolveMdbxBulkThreads(env: NodeJS.ProcessEnv = process.env): number {
  return boundedBatchEnvInt(env.SEARCHER_MDBX_BULK_THREADS?.trim(), 6, 1, 8);
}

/**
 * Deterministic collision-free content key for `StartupPrefixInput` used to cache both
 * `CompiledStartupBatchItem` and its single-item `encodeStartupBatchCalldata` payload across
 * frames regardless of object reference identity.
 */
export function startupPrefixContentKey(input: StartupPrefixInput): string | undefined {
  const hops = input.maxInputPathHops;
  if (
    (hops !== undefined && !Number.isSafeInteger(hops)) ||
    typeof input.amount !== "bigint" ||
    !Array.isArray(input.legs)
  ) {
    return undefined;
  }
  let raw = `${input.amount.toString(16)}|${hops === undefined ? "u" : hops}|${input.preparatorySeedLeg === true ? "1" : "0"}|${input.legs.length}`;
  for (let i = 0; i < input.legs.length; i++) {
    const leg = input.legs[i];
    if (
      !leg ||
      typeof leg.tokenIn !== "string" ||
      typeof leg.tokenOut !== "string" ||
      typeof leg.program !== "string"
    ) {
      return undefined;
    }
    raw += `|${leg.tokenIn.length}:${leg.tokenIn}|${leg.tokenOut.length}:${leg.tokenOut}|${leg.program.length}:${leg.program}`;
  }
  return raw.length > 4096 ? `h:${raw.length}:${fastKeccak256Utf8(raw)}` : raw;
}

/** Resolve the entire simulation profile once from the runtime's environment. */
export function executionSimulationOptions(env: NodeJS.ProcessEnv) {
  return Object.freeze({
    solverBatchProbe: env.SEARCHER_SOLVER_BATCH_PROBE !== "0",
    staticLowering: env.SEARCHER_BOTVM_STATIC_LOWERING !== "0",
    solverBatchItemsPerCall: boundedBatchEnvInt(env.SEARCHER_SOLVER_BATCH_ITEMS_PER_CALL,
      SOLVER_BATCH_MAX_ITEMS_PER_CALL, 1, SOLVER_BATCH_MAX_ITEMS_PER_CALL),
    solverBatchCallsPerSim: boundedBatchEnvInt(env.SEARCHER_SOLVER_BATCH_CALLS_PER_SIM,
      SOLVER_BATCH_MAX_CALLS_PER_SIM, 1, SOLVER_BATCH_MAX_CALLS_PER_SIM),
  });
}

const HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const hex = (value: bigint | number): string => `0x${value.toString(16)}`;
// Code-only eth_simulateV1 state override: never deployed or sent on chain.
// Neither synthetic infrastructure address may alias a participant.
// Both observations have the same msg.sender (OBSERVER) and tx.origin (sender).
// The sender's transaction nonce advances, but never the owner's/executor's.
const OBSERVER = `0x${keccak256(toUtf8Bytes("mev.static-balance-observer.v3")).slice(-40)}`;
const OBSERVER_SENDER = `0x${keccak256(toUtf8Bytes("mev.static-balance-observer.sender.v3")).slice(-40)}`;
const BALANCE_TAG = keccak256(toUtf8Bytes("mev.static-balance-observer.result.v3"));
const MIN_OBSERVER_GAS = 30_000n;
const OVERLAY_OBSERVER_GAS = 100_000n;

function normalizePrefixCalls(
  prefixCalls: readonly EthSimulateV1PrefixCall[] | undefined,
  defaultGasPriceHex: string,
): readonly Record<string, unknown>[] {
  if (!prefixCalls || prefixCalls.length === 0) return [];
  return prefixCalls.map((raw) => {
    if (!raw || typeof raw.from !== "string" || !ADDRESS.test(raw.from) ||
        typeof raw.to !== "string" || !ADDRESS.test(raw.to) ||
        typeof raw.data !== "string" || !HEX_DATA_RE.test(raw.data)) {
      throw new Error("invalid final simulation prefix call");
    }
    const out: Record<string, unknown> = {
      from: raw.from,
      to: raw.to,
      data: raw.data,
      value: raw.value ?? "0x0",
      gas: raw.gas ?? hex(TX_GAS),
    };
    if (raw.maxFeePerGas !== undefined) {
      out.maxFeePerGas = raw.maxFeePerGas;
      if (raw.maxPriorityFeePerGas !== undefined) out.maxPriorityFeePerGas = raw.maxPriorityFeePerGas;
    } else {
      out.gasPrice = raw.gasPrice ?? defaultGasPriceHex;
    }
    if (raw.type !== undefined) out.type = raw.type;
    if (raw.accessList && raw.accessList.length > 0) {
      out.accessList = JSON.parse(JSON.stringify(raw.accessList));
    }
    if (raw.authorizationList && raw.authorizationList.length > 0) {
      out.authorizationList = JSON.parse(JSON.stringify(raw.authorizationList));
    }
    if (raw.blobVersionedHashes && raw.blobVersionedHashes.length > 0) {
      out.blobVersionedHashes = [...raw.blobVersionedHashes];
    }
    return out;
  });
}

function computePrefixCallsDigest(prefixCalls: readonly EthSimulateV1PrefixCall[] | undefined): string {
  if (!prefixCalls || prefixCalls.length === 0) return "none";
  return fastKeccak256Utf8(JSON.stringify(prefixCalls));
}

function sumPrefixGasLimit(prefixCalls: readonly Record<string, unknown>[]): bigint {
  let sum = 0n;
  for (const c of prefixCalls) {
    if (typeof c.gas === "string" && /^0x[0-9a-fA-F]+$/.test(c.gas)) {
      sum += BigInt(c.gas);
    } else {
      sum += TX_GAS;
    }
  }
  return sum;
}

/**
 * Computes how many batch calls (`<= maxConfiguredCalls`) and per-call gas limit fit inside
 * `blockGasLimit` after `prefixCalls` without triggering Reth/Geth `"gas limit reached"`.
 * When `prefixCalls` is empty (BlockScan mode), preserves historical `Number(blockGasLimit / TX_GAS)`
 * and `TX_GAS` bit-for-bit.
 */
function computeBatchBudgetAfterPrefix(
  blockGasLimit: bigint,
  prefixCalls: readonly Record<string, unknown>[],
  maxConfiguredCalls: number,
): { maxCallsPerSim: number; perCallGas: bigint } {
  if (prefixCalls.length === 0) {
    return {
      maxCallsPerSim: Math.max(1, Math.min(maxConfiguredCalls, Number(blockGasLimit / TX_GAS))),
      perCallGas: TX_GAS,
    };
  }
  const prefixGasSum = sumPrefixGasLimit(prefixCalls);
  const remainingGas = blockGasLimit > prefixGasSum ? blockGasLimit - prefixGasSum : 0n;
  const fullCalls = Number(remainingGas / TX_GAS);
  if (fullCalls >= 1) {
    return {
      maxCallsPerSim: Math.max(1, Math.min(maxConfiguredCalls, fullCalls)),
      perCallGas: TX_GAS,
    };
  }
  return {
    maxCallsPerSim: 1,
    perCallGas: remainingGas >= 2_000_000n ? remainingGas : TX_GAS,
  };
}

/** Canonical single constructor for measured EthSimulateV1SimulationResult across single, batch, and lowered paths.
 * `preProfitTokenBalance` is attached non-enumerably (matching `revertEvidence` / `traceRevert`) so all
 * blind-audit `assert.deepEqual` checks on enumerable SimulationResult keys remain 100% unchanged while
 * guaranteeing `result.preProfitTokenBalance` is never lost across single/batch/lowered construction paths.
 */
function createMeasuredSimResult(input: {
  readonly success: boolean;
  readonly profitToken: string;
  readonly preProfitTokenBalance: bigint;
  readonly preRefundInnerGasUsed?: bigint;
  readonly standaloneTxGasMeasured?: boolean;
  readonly grossProfit: bigint;
  readonly gasUsed: bigint;
  readonly netProfit: bigint;
  readonly calldata: string;
  readonly scriptHex: string;
  readonly codeEvidence?: { readonly counterfactualExecutorCode?: { readonly address: string; readonly keccak256: string } };
  readonly freezeResult?: boolean;
}): EthSimulateV1SimulationResult {
  const obj: EthSimulateV1SimulationResult = {
    ...(input.codeEvidence?.counterfactualExecutorCode
      ? { counterfactualExecutorCode: Object.freeze({ ...input.codeEvidence.counterfactualExecutorCode }) }
      : {}),
    success: input.success,
    profitToken: input.profitToken,
    grossProfit: input.grossProfit,
    gasUsed: input.gasUsed,
    netProfit: input.netProfit,
    calldata: input.calldata,
    scriptHex: input.scriptHex,
  };
  Object.defineProperty(obj, "preProfitTokenBalance", {
    value: input.preProfitTokenBalance,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  if (input.preRefundInnerGasUsed !== undefined && input.preRefundInnerGasUsed > 0n) {
    Object.defineProperty(obj, "preRefundInnerGasUsed", {
      value: input.preRefundInnerGasUsed,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
  if (input.standaloneTxGasMeasured === true) {
    Object.defineProperty(obj, "standaloneTxGasMeasured", {
      value: true,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
  return input.freezeResult ? Object.freeze(obj) : obj;
}

const MAX_PARAMETRIC_U128 = (1n << 128n) - 1n;
const MIN_WHALE_TOP_COARSE_WETH = 32n * 10n ** 18n;
const WETH_ADDR_LOWER = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

function buildWhaleExtrapolationGrid(
  amountToken: string,
  sortedAmounts: readonly bigint[],
  maxAmountIn: bigint | undefined,
  firstOutcome: DecodedSolverParametricOutcome,
): { readonly effCap: bigint; readonly whaleGrid: readonly bigint[] } | null {
  if (sortedAmounts.length < 2) return null;
  if (firstOutcome.status !== "success" || firstOutcome.postBalance <= firstOutcome.preBalance) {
    return null;
  }
  const seedCoarse = sortedAmounts[0]!;
  const topCoarse = sortedAmounts[sortedAmounts.length - 1]!;
  if (seedCoarse <= 0n || topCoarse <= 0n) return null;
  // Whale > 64 WETH extrapolation applies only to full-range whale grids (topCoarse >= 32 WETH
  // when borrow/amountToken is WETH, or >= 500x dynamic range for non-WETH borrow grids scaled
  // from DEFAULT_COARSE_GRID_WETH, even when profitTail converts output to WETH).
  if (amountToken.toLowerCase() === WETH_ADDR_LOWER) {
    if (topCoarse < MIN_WHALE_TOP_COARSE_WETH) return null;
  } else if (topCoarse < seedCoarse * 500n) {
    return null;
  }
  const cap =
    maxAmountIn !== undefined && maxAmountIn > 0n
      ? (maxAmountIn > MAX_PARAMETRIC_U128 ? MAX_PARAMETRIC_U128 : maxAmountIn)
      : 0n;
  // Trigger only when credit/flash cap exceeds 1.25x topCoarse (e.g. > 80 WETH for 64 WETH grid)
  // and first probe winner is near/past topCoarse (>= 0.9x topCoarse), indicating a rising curve.
  if (cap <= (topCoarse * 5n) / 4n) return null;
  if (firstOutcome.bestAmount < (topCoarse * 9n) / 10n) return null;

  const ceiling = topCoarse * 32n > MAX_PARAMETRIC_U128 ? MAX_PARAMETRIC_U128 : topCoarse * 32n;
  const effCap = cap < ceiling ? cap : ceiling;
  if (effCap <= topCoarse) return null;

  const whaleGrid = [
    ...new Set(
      [topCoarse, topCoarse * 4n, topCoarse * 16n]
        .filter((x) => x > 0n && x < effCap && x <= MAX_PARAMETRIC_U128)
        .concat([effCap]),
    ),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (whaleGrid.length < 2) return null;
  return { effCap, whaleGrid };
}

function mergeWhaleParametricOutcome(
  first: DecodedSolverParametricOutcome,
  second: DecodedSolverParametricOutcome,
): DecodedSolverParametricOutcome {
  const firstProfit =
    first.status === "success" && first.postBalance > first.preBalance
      ? first.postBalance - first.preBalance
      : 0n;
  const secondProfit =
    second.status === "success" && second.postBalance > second.preBalance
      ? second.postBalance - second.preBalance
      : 0n;
  if (second.status === "success" && secondProfit > firstProfit) {
    return {
      ...second,
      seedStatus: first.seedStatus,
      trialsRun: first.trialsRun + second.trialsRun,
    };
  }
  return {
    ...first,
    trialsRun: first.trialsRun + second.trialsRun,
  };
}

const MAX_U256 = (1n << 256n) - 1n;

function parseUnsignedBigInt(raw: string | number | bigint | undefined): bigint | null {
  if (typeof raw === "bigint") return raw >= 0n && raw <= MAX_U256 ? raw : null;
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (/^0x[0-9a-fA-F]{1,64}$/.test(s) || /^(?:0|[1-9][0-9]{0,77})$/.test(s)) {
    const v = BigInt(s);
    return v <= MAX_U256 ? v : null;
  }
  return null;
}

function parseSignedBigInt(raw: string | number | bigint | undefined): bigint | null {
  if (typeof raw === "bigint") return raw >= -MAX_U256 && raw <= MAX_U256 ? raw : null;
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) ? BigInt(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (s.startsWith("-")) {
    const abs = parseUnsignedBigInt(s.slice(1));
    return abs === null ? null : -abs;
  }
  return parseUnsignedBigInt(s);
}

/** STATICCALL balanceOf(executor), require success and exactly 32 bytes, then
 * RETURN(tag || balance). Failure always reverts empty; token revert bytes are
 * never forwarded. No SSTORE, transfer, deployment or retained logs are possible.
 * The code-only overlay preserves this synthetic account's balance/storage and
 * avoids creation probes' different pre/post balanceOf callers. */
function observerCode(profitToken: string, executor: string): string {
  const prefix = `6370a0823160e01b60005273${executor.slice(2)}600452` +
    `602060206024600073${profitToken.slice(2)}5afa3d60201416`;
  const successOffset = prefix.length / 2 + 8;
  return `0x${prefix}60${successOffset.toString(16).padStart(2, "0")}5760006000fd` +
    `5b7f${BALANCE_TAG.slice(2)}60005260406000f3`;
}

export interface StartupPrefixBatchMetrics {
  readonly prepareMs: number;
  readonly envelopes: number;
  readonly calls: number;
  readonly rpcCount: number;
  readonly rpcWaves: number;
  readonly retryTailCount: number;
  readonly standaloneCount: number;
  readonly rpcCriticalPathMs: number;
  readonly rpcMaxMs: number;
  readonly localHitEnvelopes?: number;
  readonly localMissEnvelopes?: number;
  readonly localFallbackEnvelopes?: number;
  readonly localExecMs?: number;
}

export interface ParametricCyclesBatchMetrics {
  readonly compileMs: number;
  readonly compileHits: number;
  readonly compileMisses: number;
  readonly templateMs: number;
  readonly decodeMs: number;
  readonly envelopes: number;
  readonly calls: number;
  readonly rpcCount: number;
  readonly rpcWaves: number;
  readonly retryTailCount: number;
  readonly upfrontFallbackCount: number;
  readonly runtimeFallbackCount: number;
  readonly rpcCriticalPathMs: number;
  readonly rpcMaxMs: number;
  readonly localHitCycles?: number;
  readonly localMissCycles?: number;
  readonly localFallbackCycles?: number;
  readonly localExecMs?: number;
  readonly l2MdbxReads?: number;
  readonly trialsRun?: number;
  readonly batchFallbacks?: number;
}

/**
 * Evenly distributes parametric cycle indices across `min(maxCallsPerSim, envItems.length)`
 * calls within each `eth_simulateV1` envelope so every cycle gets maximum EIP-7825 per-tx
 * gas headroom without adding any extra HTTP requests.
 */
export function balanceParametricCallChunks(
  indices: readonly number[],
  maxCallsPerSim: number,
  itemsPerCall: number,
): number[][][] {
  if (indices.length === 0) return [];
  const safeCalls = Math.max(1, Math.floor(maxCallsPerSim));
  const safeItems = Math.max(1, Math.floor(itemsPerCall));
  const envCap = safeCalls * safeItems;
  const numEnvelopes = Math.ceil(indices.length / envCap);
  const envelopes: number[][][] = [];
  let cursor = 0;
  for (let e = 0; e < numEnvelopes; e++) {
    const remaining = indices.length - cursor;
    const remainingEnvs = numEnvelopes - e;
    const envSize = Math.ceil(remaining / remainingEnvs);
    const numCalls = Math.min(safeCalls, envSize);
    const callChunks: number[][] = [];
    let envLeft = envSize;
    for (let c = 0; c < numCalls; c++) {
      const chunkSize = Math.min(safeItems, Math.ceil(envLeft / (numCalls - c)));
      callChunks.push(indices.slice(cursor, cursor + chunkSize));
      cursor += chunkSize;
      envLeft -= chunkSize;
    }
    if (callChunks.length > 0) envelopes.push(callChunks);
  }
  return envelopes;
}

/**
 * Evenly balances startup-prefix probe indices across the minimal number of parallel
 * `eth_simulateV1` envelopes (`ceil(N / (maxCallsPerSim * itemsPerCall))`) and across calls
 * inside each envelope so Alchemy executes balanced sequential EVM work per HTTP request
 * with zero extra envelopes or RPC calls. Preserves standalone routing for single-item remainders.
 */
export function balanceStartupPrefixEnvelopes(
  indices: readonly number[],
  maxCallsPerSim: number,
  itemsPerCall: number,
): { readonly envelopes: number[][][]; readonly standalone: number[] } {
  if (indices.length === 0) return { envelopes: [], standalone: [] };
  if (indices.length === 1) return { envelopes: [], standalone: [indices[0]!] };
  const safeCalls = Math.max(1, Math.floor(maxCallsPerSim));
  const safeItems = Math.max(2, Math.floor(itemsPerCall));
  const envCap = safeCalls * safeItems;
  const numEnvelopes = Math.ceil(indices.length / envCap);
  const envelopes: number[][][] = [];
  const standalone: number[] = [];
  let cursor = 0;
  for (let e = 0; e < numEnvelopes; e++) {
    const remaining = indices.length - cursor;
    const remainingEnvs = numEnvelopes - e;
    const envSize = Math.ceil(remaining / remainingEnvs);
    if (envSize === 1) {
      standalone.push(indices[cursor]!);
      cursor += 1;
      continue;
    }
    const numCalls = Math.max(1, Math.min(safeCalls, Math.ceil(envSize / safeItems)));
    const callChunks: number[][] = [];
    let envLeft = envSize;
    for (let c = 0; c < numCalls; c++) {
      const chunkSize = Math.min(safeItems, Math.ceil(envLeft / (numCalls - c)));
      callChunks.push(indices.slice(cursor, cursor + chunkSize));
      cursor += chunkSize;
      envLeft -= chunkSize;
    }
    envelopes.push(callChunks);
  }
  return { envelopes, standalone };
}

/**
 * Uncompressed JSON-RPC body budget per `eth_simulateV1` startup-prefix envelope.
 * Alchemy enforces a hard ~2.5 MiB post-decompression body cap (HTTP 413 Payload Too Large);
 * capping proactively at 1.5 MiB leaves ~1 MiB headroom while keeping small-script bulk
 * batches packed into a single envelope.
 */
export const DEFAULT_MAX_SIMULATE_ENVELOPE_BYTES = 1_500_000;

/**
 * Partitions startup-prefix probe indices into byte-bounded groups before calling
 * `balanceStartupPrefixEnvelopes` so bulk batches with long multi-hop scripts never
 * exceed upstream RPC uncompressed request limits (HTTP 413). When the full wave fits
 * within `maxEnvelopeBytes` and `maxItemsPerEnvelope`, returns identical envelopes to
 * `balanceStartupPrefixEnvelopes` with zero extra RPCs.
 */
export function partitionStartupPrefixEnvelopesByByteBudget(
  indices: readonly number[],
  getItemBytes: (idx: number) => number,
  maxCallsPerSim: number,
  itemsPerCall: number,
  maxEnvelopeBytes: number = DEFAULT_MAX_SIMULATE_ENVELOPE_BYTES,
  fixedOverheadBytes: number = 0,
  maxItemsPerEnvelope: number = Number.POSITIVE_INFINITY,
): { readonly envelopes: number[][][]; readonly standalone: number[] } {
  if (indices.length === 0) return { envelopes: [], standalone: [] };
  if (indices.length === 1) return { envelopes: [], standalone: [indices[0]!] };
  const safeBudget = Math.max(1, Math.floor(maxEnvelopeBytes));
  const safeMaxItems = Number.isFinite(maxItemsPerEnvelope)
    ? Math.max(1, Math.floor(maxItemsPerEnvelope))
    : Number.POSITIVE_INFINITY;
  const baseOverhead = Math.max(0, Math.floor(fixedOverheadBytes));

  const groups: number[][] = [];
  let cur: number[] = [];
  let curBytes = baseOverhead;
  for (const idx of indices) {
    const itemBytes = Math.max(0, Math.floor(getItemBytes(idx)));
    if (
      cur.length > 0 &&
      (cur.length >= safeMaxItems || curBytes + itemBytes > safeBudget)
    ) {
      groups.push(cur);
      cur = [idx];
      curBytes = baseOverhead + itemBytes;
    } else {
      cur.push(idx);
      curBytes += itemBytes;
    }
  }
  if (cur.length > 0) groups.push(cur);

  if (groups.length === 1) {
    return balanceStartupPrefixEnvelopes(groups[0]!, maxCallsPerSim, itemsPerCall);
  }
  const envelopes: number[][][] = [];
  const standalone: number[] = [];
  for (const g of groups) {
    const part = balanceStartupPrefixEnvelopes(g, maxCallsPerSim, itemsPerCall);
    envelopes.push(...part.envelopes);
    standalone.push(...part.standalone);
  }
  return { envelopes, standalone };
}

export type EthSimulateV1Context = {
  /** Only the live amount search requests an in-process execution receipt. */
  captureAmountEvidence?: boolean;
  /** Optional victim-overlay prefix calls (mode = "victim-overlay" when non-empty; default = "blockscan"). */
  prefixCalls?: readonly EthSimulateV1PrefixCall[];
  /** Optional sanitized external storage-slot diffs (e.g. from builder state stream). */
  extraStateDiffOverrides?: SanitizedStateDiffOverrides;
  /** Optional builder coinbase override for `blockOverrides.feeRecipient` (e.g. Bombora PropAMM simulation). */
  blockFeeRecipient?: string;
  /** Optional per-call local REVM runner override (defaults to simulator's attached runner). */
  localR2Runner?: StateStreamLocalR2Runner;
  /** Optional minimum net profit floor in wei forwarded to native Rust two-stage R3a Step B-2 EV gate. */
  minNetProfitWei?: bigint;
  onSimulationTiming?: (timing: SimulationPhaseTiming) => void;
  onParametricMetrics?: (metrics: ParametricCyclesBatchMetrics) => void;
  source: CanonicalSource;
  header: BlockScanObservedHeader;
  signal: AbortSignal;
  deadlineAtMs: number;
};
type Context = EthSimulateV1Context;

export type StandaloneExecutionResult = Readonly<{
  kind: "success" | "revert";
  returnData: string;
  gasUsed: bigint;
  targetBlock: number;
  calldata: string;
}>;
export type StartupPrefixExecutionResult = Readonly<{
  kind: "success" | "revert";
  returnData: string;
  gasUsed: bigint;
  targetBlock: number;
  scriptHash: string;
  inputFundingMode: "native-prefix";
  receipts: readonly StartupPrefixReceipt[];
  failure?: { hop: number; callTarget: string; reason: string };
  readonly witnessedSlots?: readonly (readonly [string, string])[];
  readonly touchedAccounts?: readonly string[];
  readonly unwitnessedAccountRead?: boolean;
  readonly revertWitnessEligible?: boolean;
}>;
function reportPhase(context: Pick<Context, "onSimulationTiming">, timing: SimulationPhaseTiming): void {
  try { context.onSimulationTiming?.(timing); } catch { /* Diagnostics cannot change execution. */ }
}

type SimulationRpc = (id: number, method: "eth_call" | "eth_simulateV1", params: readonly unknown[]) => Promise<unknown>;

type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;

/** Versioned, endpoint-free snapshot. Source identity retains CanonicalSource's
 * safe integers; all source-header quantities are canonical decimal strings.
 * Schemas 3/4 measure pre/post in N+1, excluding passive N→N+1 yield; 4 adds a
 * failure-only diagnostic slot. Schemas
 * 1/2 retain their original N pre-balance and exact two-request wire replay.
 * 5/6 are the corresponding same-block raw-entry forms (without/with diagnosis).
 * 7/8 diagnose the verified chain executor (ABI/raw) without replacing its code.
 * The schema binds the entry independently of the replay process configuration.
 */
export type EthSimulateV1ExecutionInput = DeepReadonly<ReturnType<typeof prepareExecutionInput> |
  ReturnType<typeof prepareLegacyExecutionInput>>;
export type EthSimulateV1SimulationResult = SimulationResult & {
  readonly counterfactualExecutorCode?: { readonly address: string; readonly keccak256: string };
  readonly preRefundInnerGasUsed?: bigint;
  readonly standaloneTxGasMeasured?: boolean;
};

export function getPreRefundInnerGasUsed(result: SimulationResult | undefined): bigint | undefined {
  const val = (result as EthSimulateV1SimulationResult | undefined)?.preRefundInnerGasUsed;
  return typeof val === "bigint" && val > 0n ? val : undefined;
}

export function isStandaloneTxGasMeasured(result: SimulationResult | undefined): boolean {
  return (result as EthSimulateV1SimulationResult | undefined)?.standaloneTxGasMeasured === true;
}

// Only the real next-block amount execution path mints these weak identity keys.
// An EV consumer may read the pinned fee evidence; only the issuing simulator
// instance may reuse the complete result instead of executing a finalist.
const amountEvidence = new WeakMap<SimulationResult, {
  issuer: EthSimulateV1Simulator;
  input: EthSimulateV1ExecutionInput;
  amount: bigint;
  result: EthSimulateV1SimulationResult;
  batchOnly?: boolean;
}>();

/** Historical/pinned pricing evidence, NOT a fresh canonical head check. The
 * success decoder already checked the RPC response against these wire overrides. */
export function ethSimulateV1AmountFeeBasis(result: SimulationResult | undefined, source: CanonicalSource) {
  const proof = result !== undefined ? amountEvidence.get(result) : undefined;
  if (!proof || !source || typeof source.hash !== "string") return null;
  const { input } = proof;
  if (source.number !== input.source.number || source.generation !== input.source.generation ||
      source.hash.toLowerCase() !== input.source.hash.toLowerCase()) return null;
  const header = input.sourceHeader;
  const target = input.simulateParams[0].blockStateCalls[0].blockOverrides;
  return Object.freeze({ parent: Object.freeze({ number: input.source.number, hash: input.source.hash, timestamp: Number(header.timestamp),
    baseFeePerGas: BigInt(header.baseFeePerGas), gasUsed: BigInt(header.gasUsed), gasLimit: BigInt(header.gasLimit) }),
    targetBlock: Number(BigInt(target.number)), targetBaseFeePerGas: BigInt(target.baseFeePerGas) });
}

/** Pure preparation from an already compiled script: no quote, compilation, I/O
 * or deadline dependency. Every nested object is owned by the frozen snapshot. */
export function buildEthSimulateV1ExecutionInput(input: {
  source: CanonicalSource; header: BlockScanObservedHeader; executor: string;
  owner: string; profitToken: string; scriptHex: string;
  executorRuntimeCode?: BotVmRuntimeCode;
  chainExecutorRuntimeCode?: BotVmRuntimeCode;
  diagnosticKey?: string;
  executionEntry?: "raw";
  prefixCalls?: readonly EthSimulateV1PrefixCall[];
  extraStateDiffOverrides?: SanitizedStateDiffOverrides;
  blockFeeRecipient?: string;
}) {
  const prepared = freezeInput(prepareExecutionInput(input));
  issuedExecutionInputs.add(prepared);
  return prepared;
}

type PreparationInput = {
  source: CanonicalSource; header: BlockScanObservedHeader; executor: string;
  owner: string; profitToken: string; scriptHex: string;
  executorRuntimeCode?: BotVmRuntimeCode;
  chainExecutorRuntimeCode?: BotVmRuntimeCode;
  diagnosticKey?: string;
  executionEntry?: "raw";
  prefixCalls?: readonly EthSimulateV1PrefixCall[];
  extraStateDiffOverrides?: SanitizedStateDiffOverrides;
  blockFeeRecipient?: string;
};

function prepareExecutionInput(input: PreparationInput) {
  const legacy = prepareLegacyExecutionInput(input);
  const { preBalanceParams: _pre, schemaVersion: _version, simulateParams, ...primary } = legacy;
  if ([input.owner, input.executor, input.profitToken].some(address =>
    [OBSERVER, OBSERVER_SENDER].includes(address.toLowerCase()))) {
    throw new Error("invalid final simulation observer collision");
  }
  const block = simulateParams[0].blockStateCalls[0];
  const normalizedPrefix = normalizePrefixCalls(input.prefixCalls, block.blockOverrides.baseFeePerGas);
  const hasPrefix = normalizedPrefix.length > 0;
  let preGas: bigint;
  let postGas: bigint;
  let overlayMainCall = block.calls[0];
  if (hasPrefix) {
    preGas = OVERLAY_OBSERVER_GAS;
    postGas = OVERLAY_OBSERVER_GAS;
    const prefixGasSum = sumPrefixGasLimit(normalizedPrefix);
    const remForBot =
      input.header.gasLimit > prefixGasSum + preGas + postGas
        ? input.header.gasLimit - prefixGasSum - preGas - postGas
        : 0n;
    const clampedBotGas = remForBot >= 2_000_000n && remForBot < TX_GAS ? remForBot : TX_GAS;
    if (clampedBotGas !== TX_GAS) {
      overlayMainCall = { ...block.calls[0], gas: hex(clampedBotGas) };
    }
  } else {
    const remainingGas = input.header.gasLimit - TX_GAS;
    // Also respect the transaction gas ceiling when the block is much larger.
    const half = remainingGas / 2n;
    preGas = half < TX_GAS ? half : TX_GAS;
    const rest = remainingGas - preGas;
    postGas = rest < TX_GAS ? rest : TX_GAS;
  }
  if (preGas < MIN_OBSERVER_GAS || postGas < MIN_OBSERVER_GAS) {
    throw new Error("insufficient final simulation observer gas");
  }
  const observer = { from: OBSERVER_SENDER, to: OBSERVER, data: "0x", value: "0x0", gasPrice: "0x0" };
  const diagnosticKey = input.diagnosticKey?.toLowerCase();
  const chainExecutorRuntimeCode = validateExecutorRuntimeCode(input.chainExecutorRuntimeCode);
  if (chainExecutorRuntimeCode && (input.executorRuntimeCode || diagnosticKey === undefined)) {
    throw new Error("chain executor diagnosis cannot override code or omit its key");
  }
  const diagnosticCode = input.executorRuntimeCode ?? chainExecutorRuntimeCode;
  if (diagnosticKey !== undefined && (!HASH.test(diagnosticKey) || BigInt(diagnosticKey) === 0n ||
      !diagnosticCode || !supportsHopDiagnostics(diagnosticCode.code))) {
    throw new Error("invalid final simulation hop diagnostic key or executor");
  }
  const extraStateDiffOverrides = validateSanitizedStateDiffOverrides(
    input.extraStateDiffOverrides,
    [input.owner, input.executor, OBSERVER, OBSERVER_SENDER],
  );
  const hasStateDiff = isNonEmptyStateDiffOverrides(extraStateDiffOverrides);
  let blockFeeRecipient: string | undefined;
  if (input.blockFeeRecipient !== undefined) {
    if (
      typeof input.blockFeeRecipient !== "string" ||
      !ADDRESS.test(input.blockFeeRecipient) ||
      input.blockFeeRecipient.toLowerCase() === ZERO_ADDRESS
    ) {
      throw new Error("invalid final simulation feeRecipient");
    }
    if (!hasPrefix && !hasStateDiff) {
      throw new Error("blockFeeRecipient override requires overlay or stateDiff schema");
    }
    blockFeeRecipient = input.blockFeeRecipient.toLowerCase();
  }
  const effectiveBlockOverrides = blockFeeRecipient
    ? { ...block.blockOverrides, feeRecipient: blockFeeRecipient }
    : block.blockOverrides;
  const schemaVersion = hasStateDiff
    ? (input.executionEntry === "raw" ? (12 as const) : (11 as const))
    : hasPrefix
      ? (input.executionEntry === "raw" ? (10 as const) : (9 as const))
      : chainExecutorRuntimeCode
        ? (input.executionEntry === "raw" ? (8 as const) : (7 as const))
        : input.executionEntry === "raw"
          ? (diagnosticKey === undefined ? (5 as const) : (6 as const))
          : (diagnosticKey === undefined ? (3 as const) : (4 as const));
  const internalStateOverrides = {
    ...block.stateOverrides,
    ...(diagnosticKey === undefined ? {} : { [input.executor]: {
      ...(input.executorRuntimeCode ? { code: input.executorRuntimeCode.code } : {}),
      stateDiff: { [HOP_DIAGNOSTIC_SLOT]: diagnosticKey },
    } }),
    [OBSERVER]: { code: observerCode(input.profitToken, input.executor) },
  };
  const stateOverrides = hasStateDiff
    ? mergeExternalStateDiffWithInternal(
        extraStateDiffOverrides,
        internalStateOverrides,
        [input.owner, input.executor, OBSERVER, OBSERVER_SENDER],
      )
    : internalStateOverrides;
  return { ...primary, schemaVersion,
    ...(diagnosticKey === undefined ? {} : { diagnosticKey }),
    ...(chainExecutorRuntimeCode === undefined ? {} : { chainExecutorRuntimeCode }),
    ...(hasPrefix ? { prefixCalls: normalizedPrefix as unknown as readonly EthSimulateV1PrefixCall[] } : {}),
    ...(hasStateDiff ? { extraStateDiffOverrides } : {}),
    ...(blockFeeRecipient === undefined ? {} : { blockFeeRecipient }),
    simulateParams: [{ ...simulateParams[0], blockStateCalls: [{ ...block,
      blockOverrides: effectiveBlockOverrides,
      stateOverrides,
      calls: hasPrefix
        ? [...normalizedPrefix, { ...observer, gas: hex(preGas) }, overlayMainCall, { ...observer, gas: hex(postGas) }]
        : ([{ ...observer, gas: hex(preGas) }, block.calls[0], { ...observer, gas: hex(postGas) }] as const),
    }] as const }, simulateParams[1]] as const };
}

// Private reconstruction only: no production mode/configuration switch.
function prepareLegacyExecutionInput({ source, header, executor, owner, profitToken, scriptHex, executorRuntimeCode: codeInput, executionEntry }: PreparationInput) {
  const blockOverrides = targetContext(source, header);
  validateCaller(executor, owner);
  if (typeof profitToken !== "string" || !ADDRESS.test(profitToken) ||
      typeof scriptHex !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(scriptHex)) {
    throw new Error("invalid final simulation profit token or script");
  }
  if (executionEntry !== undefined && executionEntry !== "raw") throw new Error("invalid final simulation execution entry");
  const calldata = executionEntry === "raw" ? buildRawExecuteCalldata(fastHexBytes(scriptHex)) : buildExecuteCalldata(fastHexBytes(scriptHex));
  const pinnedBlock = { blockHash: source.hash, requireCanonical: true as const };
  // Preserve historical direct-call wire semantics exactly (not STATICCALL).
  // Fast canonical ABI encoding for ERC20 balanceOf(address): selector 0x70a08231 + 32B padded address.
  const observer = { from: ZERO_ADDRESS, to: profitToken,
    data: `0x70a08231000000000000000000000000${executor.slice(2).toLowerCase()}`, gasPrice: "0x0" };
  const executorRuntimeCode = validateExecutorRuntimeCode(codeInput);
  const executorOverride = executorRuntimeCode === undefined
    ? undefined : { [executor]: { code: executorRuntimeCode.code } };
  const stateOverrides = { [owner]: { balance: hex(OWNER_GAS_BALANCE) }, ...executorOverride };
  return {
    schemaVersion: executorRuntimeCode === undefined ? 1 as const : 2 as const,
    source: { number: source.number, hash: source.hash, generation: source.generation },
    sourceHeader: { number: String(header.number), hash: header.hash, parentHash: header.parentHash,
      timestamp: String(header.timestamp), baseFeePerGas: header.baseFeePerGas!.toString(),
      gasUsed: header.gasUsed.toString(), gasLimit: header.gasLimit.toString() },
    executor, owner, profitToken, scriptHex, calldata,
    ...(executorRuntimeCode === undefined ? {} : { executorRuntimeCode }),
    preBalanceParams: executorOverride === undefined
      ? [{ ...observer, gas: blockOverrides.gasLimit }, pinnedBlock] as const
      : [{ ...observer, gas: blockOverrides.gasLimit }, pinnedBlock, stateOverrides] as const,
    simulateParams: [{
      blockStateCalls: [{ blockOverrides,
        stateOverrides,
        calls: [
          { from: owner, to: executor, data: calldata, value: "0x0",
            gas: hex(TX_GAS), gasPrice: blockOverrides.baseFeePerGas },
          { ...observer, gas: hex(header.gasLimit - TX_GAS) },
        ] as const,
      }] as const,
      validation: false as const, traceTransfers: false as const, returnFullTransactions: false as const,
    }, pinnedBlock] as const,
  };
}

/** Saved primary fields must rebuild every payload exactly, including all keys.
 * Returns a new frozen canonical snapshot, never caller-owned RPC parameters.
 * This checks consistency/policy, not authenticity of the original recording.
 */
const issuedExecutionInputs = new WeakSet<object>();
export function validateEthSimulateV1ExecutionInput(value: unknown): EthSimulateV1ExecutionInput {
  // Only this module's deeply frozen, owned canonical snapshots are trusted.
  // JSON copies, forged frozen objects and caller-owned payloads still rebuild.
  if (value !== null && typeof value === "object" && issuedExecutionInputs.has(value)) return value as EthSimulateV1ExecutionInput;
  try {
    const saved = record(value), source = record(saved?.source), header = record(saved?.sourceHeader);
    if (!saved || ![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].includes(saved.schemaVersion as number) || !source || !header ||
        typeof source.number !== "number" || typeof source.hash !== "string" ||
        typeof source.generation !== "number" || typeof header.hash !== "string" ||
        typeof header.parentHash !== "string" || typeof saved.executor !== "string" ||
        typeof saved.owner !== "string" || typeof saved.profitToken !== "string" ||
        typeof saved.scriptHex !== "string") throw new Error();
    const decimal = (field: unknown): bigint => {
      if (typeof field !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(field)) throw new Error();
      return BigInt(field);
    };
    const isOverlaySchema = saved.schemaVersion === 9 || saved.schemaVersion === 10;
    const isStateDiffSchema = saved.schemaVersion === 11 || saved.schemaVersion === 12;
    if (isOverlaySchema && (!Array.isArray(saved.prefixCalls) || saved.prefixCalls.length === 0)) {
      throw new Error();
    }
    if (isStateDiffSchema && !isNonEmptyStateDiffOverrides(saved.extraStateDiffOverrides as SanitizedStateDiffOverrides | undefined)) {
      throw new Error();
    }
    const canonical = freezeInput(((saved.schemaVersion as number) >= 3 ? prepareExecutionInput : prepareLegacyExecutionInput)({
      source: { number: source.number, hash: source.hash, generation: source.generation },
      header: { number: Number(decimal(header.number)), hash: header.hash, parentHash: header.parentHash,
        timestamp: Number(decimal(header.timestamp)), baseFeePerGas: decimal(header.baseFeePerGas),
        gasUsed: decimal(header.gasUsed), gasLimit: decimal(header.gasLimit), transactionHashes: [] },
      executor: saved.executor, owner: saved.owner, profitToken: saved.profitToken, scriptHex: saved.scriptHex,
      ...(saved.executorRuntimeCode === undefined ? {} : {
        executorRuntimeCode: validateExecutorRuntimeCode(saved.executorRuntimeCode),
      }),
      ...(saved.schemaVersion === 7 || saved.schemaVersion === 8 || ((isOverlaySchema || isStateDiffSchema) && saved.chainExecutorRuntimeCode !== undefined) ? {
        chainExecutorRuntimeCode: validateExecutorRuntimeCode(saved.chainExecutorRuntimeCode),
      } : {}),
      ...(saved.schemaVersion === 5 || saved.schemaVersion === 6 || saved.schemaVersion === 8 || saved.schemaVersion === 10 || saved.schemaVersion === 12 ? { executionEntry: "raw" as const } : {}),
      ...([4, 6, 7, 8].includes(saved.schemaVersion as number) || ((isOverlaySchema || isStateDiffSchema) && saved.diagnosticKey !== undefined) ? { diagnosticKey: typeof saved.diagnosticKey === "string"
        ? saved.diagnosticKey : "invalid" } : {}),
      ...(isOverlaySchema || (isStateDiffSchema && Array.isArray(saved.prefixCalls) && saved.prefixCalls.length > 0)
        ? { prefixCalls: saved.prefixCalls as readonly EthSimulateV1PrefixCall[] }
        : {}),
      ...(isStateDiffSchema
        ? { extraStateDiffOverrides: saved.extraStateDiffOverrides as SanitizedStateDiffOverrides }
        : {}),
      ...((isOverlaySchema || isStateDiffSchema) && saved.blockFeeRecipient !== undefined
        ? { blockFeeRecipient: typeof saved.blockFeeRecipient === "string" ? saved.blockFeeRecipient : "invalid" }
        : {}),
    }));
    if (!isDeepStrictEqual(value, canonical)) throw new Error();
    issuedExecutionInputs.add(canonical);
    return canonical;
  } catch {
    // Never echo untrusted saved data (or a decoder's unsanitized cause).
    throw new Error("invalid final simulation execution input");
  }
}

function freezeInput<T>(value: T): DeepReadonly<T> {
  if (value !== null && typeof value === "object") {
    if (Object.isFrozen(value)) return value as DeepReadonly<T>;
    for (const child of Object.values(value)) freezeInput(child);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

function validateCaller(executor: string, owner: string): void {
  if (typeof executor !== "string" || typeof owner !== "string" ||
      !ADDRESS.test(executor) || !ADDRESS.test(owner) || owner.toLowerCase() === ZERO_ADDRESS ||
      executor.toLowerCase() === owner.toLowerCase()) {
    throw new Error("invalid final simulation caller");
  }
}

// Only normalized, frozen primitive snapshots issued by this validator qualify.
// External objects (including frozen copies and deserialized saved inputs) must
// authenticate their own bytes. This memo is not a state/price/simulation cache.
const authenticatedExecutorImages = new WeakSet<object>();
function validateExecutorRuntimeCode(value: unknown): BotVmRuntimeCode | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "object" && value !== null && authenticatedExecutorImages.has(value)) return value as BotVmRuntimeCode;
  const code = record(value);
  const bytes = code?.code, digest = code?.keccak256;
  if (!code || Object.keys(code).length !== 2 ||
      !Object.keys(code).every(key => key === "code" || key === "keccak256") ||
      typeof bytes !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(bytes) ||
      typeof digest !== "string" || !HASH.test(digest) ||
      keccak256(bytes) !== digest.toLowerCase()) {
    throw new Error("invalid final simulation executor code");
  }
  const image = Object.freeze({ code: bytes.toLowerCase(), keccak256: digest.toLowerCase() });
  authenticatedExecutorImages.add(image);
  return image;
}

/** Stateless final simulation; the existing scheduler owns generation fencing.
 * Owner gas balance is exactly 10,000 ETH. Optional dry-run executor bytes are
 * fixed at startup; no token/balance/nonce state is overridden for them. Schema 4
 * adds only the reserved diagnostic slot, read on failure, never economic state.
 * Target policy: N+1, timestamp+12, parent gas limit, exact next EIP-1559 fee,
 * zero priority fee. Other target header fields retain endpoint semantics.
 */
export class EthSimulateV1Simulator {
  private readonly revertDiagnosticsPath = process.env.SEARCHER_SIM_REVERT_DIAGNOSTICS_PATH;
  private recordedReverts = 0;
  private readonly executorRuntimeCode: BotVmRuntimeCode | undefined;
  private readonly chainExecutorRuntimeCode: BotVmRuntimeCode | undefined;
  private readonly solverBatchProbeEnabled: boolean;
  private readonly staticLoweringEnabled: boolean;
  private readonly v4DynamicOpcodesEnabled: boolean;
  private readonly warmAllowanceCache = new Set<string>();
  private readonly immutableStaticCallCache = new Map<string, string>();
  private readonly blockStaticCallCache = new Map<string, string>();
  private lastLoweringErrorWarnAtMs = 0;
  private loweringErrorCount = 0;
  private readonly solverBatchItemsPerCall: number;
  private readonly solverBatchCallsPerSim: number;
  private readonly solverBatchOwnerCode: string;
  private readonly batchRecorderCode: string;
  private readonly batchProbeOwnerCode: string;
  private readonly localStartupDiagKey: string;
  private readonly solverCoalescedGroups = new Map<string, {
    readonly items: Array<{
      readonly plan: ResolvedPlan;
      readonly context: Context;
      readonly scriptBytes: Uint8Array;
      readonly scriptHex: string;
      readonly amount: bigint;
      settled: boolean;
      readonly resolve: (value: EthSimulateV1SimulationResult) => void;
      readonly reject: (reason: unknown) => void;
    }>;
    timer: ReturnType<typeof setTimeout> | null;
  }>();
  private cachedStartupTemplate?: { readonly key: string; readonly saved: EthSimulateV1ExecutionInput };
  // This instance owns one executor, recorder policy and execution entry mode.
  // Cache only deterministic bytecode. Every request still constructs its own
  // overrides, simulation, receipt verification and source-bound quote.
  private readonly probePrograms = new Map<
    string,
    { item: CompiledStartupBatchItem; singleCalldataHex: string; bytes: number }
  >();
  private probeProgramBytes = 0;
  private startupProbeCacheHits = 0;
  private startupProbeCacheMisses = 0;
  private totalActualCompiles = 0;
  private totalSeededTemplateReuses = 0;
  private totalParametricTemplateCacheHits = 0;
  readonly #startupItemByInput = new WeakMap<
    StartupPrefixInput,
    { readonly item: CompiledStartupBatchItem; readonly singleCalldataHex: string }
  >();
  readonly #singleProbeCalldataByItem = new WeakMap<CompiledStartupBatchItem, string>();
  readonly #scriptHashByBytes = new WeakMap<Uint8Array, string>();

  #scriptHashFor(scriptBytes: Uint8Array): string {
    let h = this.#scriptHashByBytes.get(scriptBytes);
    if (h === undefined) {
      h = fastKeccak256Bytes(scriptBytes);
      this.#scriptHashByBytes.set(scriptBytes, h);
    }
    return h;
  }
  private readonly parametricCycleItemCache = new Map<
    string,
    {
      readonly template: BotVmV4ParametricTemplate;
      readonly item: CompiledSolverParametricItem;
      readonly singleProbeCalldataHex: string;
    }
  >();
  private readonly forbiddenRecorders: ReadonlySet<string>;
  private localR2Runner: StateStreamLocalR2Runner | undefined;
  private mdbxBridge: RustRevmStateBridge | null | undefined;
  readonly #compiledPlanCache = new WeakMap<
    ResolvedPlan,
    { readonly scriptBytes: Uint8Array; readonly scriptHex: string; readonly calldata: string }
  >();

  get v4DynamicEnabled(): boolean {
    return this.v4DynamicOpcodesEnabled;
  }

  get preferRawEntryEnabled(): boolean {
    return this.preferRawEntry;
  }

  /** Attach or clear the optional Stage 2 local revm-sim State-Stream R2 runner. */
  setLocalR2Runner(runner: StateStreamLocalR2Runner | undefined): void {
    this.localR2Runner = runner;
  }

  #getActiveMdbxBridge(): RustRevmStateBridge | null {
    return this.mdbxBridge !== undefined ? this.mdbxBridge : getConfiguredRustRevmStateBridge();
  }

  /** True when direct in-process Read-Only Reth MDBX pricing is available. */
  isMdbxDirectPricingAvailable(): boolean {
    return this.#getActiveMdbxBridge()?.available === true;
  }

  /** Diagnostics for the content-keyed R2 startup probe & single-calldata LRU cache. */
  getStartupProbeCacheStats(): Readonly<{ hits: number; misses: number; size: number }> {
    return Object.freeze({
      hits: this.startupProbeCacheHits,
      misses: this.startupProbeCacheMisses,
      size: this.probePrograms.size,
    });
  }

  /** Monotonic compile & parametric template reuse counters for diagnostics/recording. */
  getCompileTelemetryCounters(): Readonly<{
    actualCompiles: number;
    seededTemplateReuses: number;
    parametricTemplateCacheHits: number;
  }> {
    return Object.freeze({
      actualCompiles: this.totalActualCompiles,
      seededTemplateReuses: this.totalSeededTemplateReuses,
      parametricTemplateCacheHits: this.totalParametricTemplateCacheHits,
    });
  }

  /** True when native Rust MDBX two-stage R3a sizing is enabled and the MDBX bridge is available. */
  isTwoStageMdbxR3aActive(): boolean {
    return (
      isR3aTwoStageEnabled() &&
      this.v4DynamicOpcodesEnabled &&
      this.#getActiveMdbxBridge()?.available === true
    );
  }

  /**
   * Compiles `plan.root` using this simulator's exact executor, BotVM v4 capability,
   * and raw-entry settings, memoizing the immutable result per `ResolvedPlan` object
   * so caller + `simulateParametricCycles` / `simulateBatch` never double-compile.
   */
  compileResolvedPlan(plan: ResolvedPlan): {
    readonly scriptBytes: Uint8Array;
    readonly scriptHex: string;
    readonly calldata: string;
  } {
    const cached = this.#compiledPlanCache.get(plan);
    if (cached !== undefined) return cached;
    this.totalActualCompiles++;
    const scriptBytes = compilePlan(plan.root, this.executor, this.#v4CompileOptions());
    const scriptHex = bytesToHex(scriptBytes);
    const calldata =
      this.preferRawEntry && canUseRawExecuteCalldata(scriptBytes)
        ? buildRawExecuteCalldata(scriptBytes)
        : buildExecuteCalldata(scriptBytes);
    const entry = Object.freeze({ scriptBytes, scriptHex, calldata });
    this.#compiledPlanCache.set(plan, entry);
    return entry;
  }

  /**
   * Seeds `#compiledPlanCache` for a parametrically materialized `ResolvedPlan` whose exact
   * `executeCalldataHex` was patched from a verified 2-point binary template compiled by this
   * simulator, avoiding 18 redundant `compilePlan` invocations across coarse grids per frame.
   * Re-encodes `scriptBytes` via `buildRawExecuteCalldata` / `buildExecuteCalldata` and verifies
   * byte-for-byte identity with `executeCalldataHex` before admitting to `#compiledPlanCache`.
   */
  seedPrecompiledPlan(plan: ResolvedPlan, executeCalldataHex: string): boolean {
    if (this.#compiledPlanCache.has(plan)) return true;
    if (
      typeof executeCalldataHex !== "string" ||
      executeCalldataHex.length < 10 ||
      (executeCalldataHex.length & 1) !== 0 ||
      executeCalldataHex.charCodeAt(0) !== 48 ||
      executeCalldataHex.charCodeAt(1) !== 120
    ) {
      return false;
    }
    const body = executeCalldataHex.slice(2);
    const calldataBytes = Buffer.from(body, "hex");
    if (calldataBytes.length * 2 !== body.length) return false;

    if (
      this.preferRawEntry &&
      calldataBytes.length >= 4 &&
      calldataBytes[0] === 0x06 &&
      calldataBytes[1] === 0x1c &&
      calldataBytes[2] === 0xf1 &&
      calldataBytes[3] === 0x94
    ) {
      const candidateScript = new Uint8Array(
        calldataBytes.buffer,
        calldataBytes.byteOffset + 4,
        calldataBytes.byteLength - 4,
      );
      if (canUseRawExecuteCalldata(candidateScript)) {
        const lowerBody = body.toLowerCase();
        this.#compiledPlanCache.set(
          plan,
          Object.freeze({
            scriptBytes: candidateScript,
            scriptHex: `0x${lowerBody.slice(8)}`,
            calldata: `0x${lowerBody}`,
          }),
        );
        this.totalSeededTemplateReuses++;
        return true;
      }
    }
    const lowerCalldata = executeCalldataHex.toLowerCase();

    // ABI-wrapped `execute(bytes)`: 4B selector + 32B offset (0x20) + 32B length + scriptBytes + pad.
    if (calldataBytes.length >= 68) {
      let offsetAndLenHighZero = calldataBytes[35] === 0x20;
      for (let i = 4; i < 35 && offsetAndLenHighZero; i++) {
        if (calldataBytes[i] !== 0) offsetAndLenHighZero = false;
      }
      for (let i = 36; i < 64 && offsetAndLenHighZero; i++) {
        if (calldataBytes[i] !== 0) offsetAndLenHighZero = false;
      }
      if (offsetAndLenHighZero) {
        const scriptLen =
          ((calldataBytes[64]! << 24) >>> 0) +
          (calldataBytes[65]! << 16) +
          (calldataBytes[66]! << 8) +
          calldataBytes[67]!;
        if (68 + scriptLen <= calldataBytes.length) {
          const scriptBytes = calldataBytes.slice(68, 68 + scriptLen);
          const expectedAbi =
            this.preferRawEntry && canUseRawExecuteCalldata(scriptBytes)
              ? buildRawExecuteCalldata(scriptBytes)
              : buildExecuteCalldata(scriptBytes);
          if (expectedAbi.toLowerCase() === lowerCalldata) {
            this.#compiledPlanCache.set(
              plan,
              Object.freeze({
                scriptBytes,
                scriptHex: bytesToHex(scriptBytes),
                calldata: expectedAbi,
              }),
            );
            this.totalSeededTemplateReuses++;
            return true;
          }
        }
      }
    }
    return false;
  }

  #compileResolvedPlanTracked(
    plan: ResolvedPlan,
    context: Pick<Context, "onSimulationTiming">,
  ): {
    readonly scriptBytes: Uint8Array;
    readonly scriptHex: string;
    readonly calldata: string;
    readonly cacheHit: boolean;
    readonly wallMs: number;
  } {
    const start = performance.now();
    const cached = this.#compiledPlanCache.get(plan);
    if (cached !== undefined) {
      const wallMs = performance.now() - start;
      reportPhase(context, { phase: "compile", wallMs });
      return { ...cached, cacheHit: true, wallMs };
    }
    const entry = this.compileResolvedPlan(plan);
    const wallMs = performance.now() - start;
    reportPhase(context, { phase: "compile", wallMs });
    return { ...entry, cacheHit: false, wallMs };
  }

  private prepareStartupEntry(
    input: StartupPrefixInput,
  ): { readonly item: CompiledStartupBatchItem; readonly singleCalldataHex: string } | null {
    const refHit = this.#startupItemByInput.get(input);
    if (refHit !== undefined) {
      this.startupProbeCacheHits++;
      return refHit;
    }
    const key = startupPrefixContentKey(input);
    if (key !== undefined) {
      const hit = this.probePrograms.get(key);
      if (hit !== undefined) {
        this.probePrograms.delete(key);
        this.probePrograms.set(key, hit);
        const entry = { item: hit.item, singleCalldataHex: hit.singleCalldataHex };
        this.#startupItemByInput.set(input, entry);
        this.#singleProbeCalldataByItem.set(hit.item, hit.singleCalldataHex);
        this.startupProbeCacheHits++;
        return entry;
      }
    }
    this.startupProbeCacheMisses++;
    const compiled = compileStartupPrefix(input, this.executor);
    if (this.forbiddenRecorders.has(compiled.recorder.toLowerCase())) {
      throw new Error("startup prefix observer collision");
    }
    const item = buildStartupBatchItem(compiled, this.preferRawEntry);
    if (!item) return null;
    const singleCalldataHex = encodeStartupBatchCalldata([item], STARTUP_BATCH_ITEM_GAS_CAP);
    const entry = { item, singleCalldataHex };
    this.#singleProbeCalldataByItem.set(item, singleCalldataHex);
    this.#scriptHashFor(compiled.scriptBytes);
    this.#startupItemByInput.set(input, entry);
    if (key !== undefined) {
      // Bound both entry count (4,096 LRU entries) and retained payload (64 MiB).
      const bytes =
        2 * (key.length + compiled.scriptHex.length + singleCalldataHex.length) +
        compiled.scriptBytes.byteLength +
        item.executeCalldata.byteLength +
        1024;
      while (this.probePrograms.size >= 4096 || this.probeProgramBytes + bytes > 64 * 1024 * 1024) {
        const oldest = this.probePrograms.keys().next();
        if (oldest.done) return entry;
        this.probeProgramBytes -= this.probePrograms.get(oldest.value)!.bytes;
        this.probePrograms.delete(oldest.value);
      }
      this.probePrograms.set(key, { item, singleCalldataHex, bytes });
      this.probeProgramBytes += bytes;
    }
    return entry;
  }

  constructor(
    private readonly rpcUrl: string,
    readonly executor: string,
    readonly owner: string,
    executorRuntimeCode?: BotVmRuntimeCode,
    private readonly preferRawEntry = false,
    // Caller verifies these owner-bound bytes against chain code once at startup.
    // They are evidence, not a code override; no read or trace is added per sim.
    chainExecutorRuntimeCode?: BotVmRuntimeCode,
    options?: {
      readonly solverBatchProbe?: boolean;
      readonly solverBatchItemsPerCall?: number;
      readonly solverBatchCallsPerSim?: number;
      readonly staticLowering?: boolean;
      readonly v4DynamicOpcodes?: boolean;
      readonly localR2Runner?: StateStreamLocalR2Runner;
      readonly mdbxBridge?: RustRevmStateBridge | null;
    },
  ) {
    validateCaller(executor, owner);
    this.localR2Runner = options?.localR2Runner;
    this.mdbxBridge = options?.mdbxBridge;
    this.forbiddenRecorders = new Set([owner, executor, OBSERVER, OBSERVER_SENDER].map(a => a.toLowerCase()));
    this.executorRuntimeCode = validateExecutorRuntimeCode(executorRuntimeCode);
    this.chainExecutorRuntimeCode = validateExecutorRuntimeCode(chainExecutorRuntimeCode);
    if (this.chainExecutorRuntimeCode && (this.executorRuntimeCode || !supportsHopDiagnostics(this.chainExecutorRuntimeCode.code))) {
      throw new Error("invalid verified chain executor diagnostics");
    }
    if (typeof preferRawEntry !== "boolean") throw new Error("invalid final simulation entry preference");
    this.solverBatchProbeEnabled = options?.solverBatchProbe === true;
    this.staticLoweringEnabled = options?.staticLowering ?? (process.env.SEARCHER_BOTVM_STATIC_LOWERING !== "0");
    this.v4DynamicOpcodesEnabled =
      options?.v4DynamicOpcodes ??
      supportsBotVmV4DynamicOpcodes(this.executorRuntimeCode?.code ?? this.chainExecutorRuntimeCode?.code);
    this.solverBatchItemsPerCall = options?.solverBatchItemsPerCall !== undefined
      ? Math.max(1, Math.min(SOLVER_BATCH_MAX_ITEMS_PER_CALL, Math.floor(options.solverBatchItemsPerCall)))
      : boundedBatchEnvInt(process.env.SEARCHER_SOLVER_BATCH_ITEMS_PER_CALL, SOLVER_BATCH_MAX_ITEMS_PER_CALL, 1, SOLVER_BATCH_MAX_ITEMS_PER_CALL);
    this.solverBatchCallsPerSim = options?.solverBatchCallsPerSim !== undefined
      ? Math.max(1, Math.min(SOLVER_BATCH_MAX_CALLS_PER_SIM, Math.floor(options.solverBatchCallsPerSim)))
      : boundedBatchEnvInt(process.env.SEARCHER_SOLVER_BATCH_CALLS_PER_SIM, SOLVER_BATCH_MAX_CALLS_PER_SIM, 1, SOLVER_BATCH_MAX_CALLS_PER_SIM);
    this.solverBatchOwnerCode = buildSolverBatchOwnerCode(executor);
    this.batchRecorderCode = buildBatchRecorderCode(executor, owner);
    this.batchProbeOwnerCode = buildBatchProbeOwnerCode(executor);
    this.localStartupDiagKey = `0x${randomBytes(32).toString("hex")}`;
  }

  /** Opt-in bounded evidence only: exact endpoint-free input and public hex
   * revert bytes. No extra RPC, provider messages, or change to the verdict. */
  private recordRevert(input: EthSimulateV1ExecutionInput, call: Record<string, unknown>): void {
    if (!this.revertDiagnosticsPath || this.recordedReverts >= 64) return;
    this.recordedReverts++;
    const hexEvidence = (value: unknown) => typeof value === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(value)
      ? { data: value.slice(0, 8194), truncated: value.length > 8194 } : null;
    try {
      appendFileSync(this.revertDiagnosticsPath, JSON.stringify({
        schemaVersion: 1, type: "eth_simulateV1_revert", recordedAt: new Date().toISOString(),
        executionInput: input,
        failure: { code: 3, gasUsed: quantity(call.gasUsed).toString(),
          returnData: hexEvidence(call.returnData), errorData: hexEvidence(record(call.error)?.data) },
      }) + "\n", { mode: 0o600 });
    } catch {
      // Diagnostic I/O must not turn an economic revert into a runtime fault.
      this.recordedReverts = 64;
      console.error("[searcher/sim-revert-diagnostic] write failed; recording disabled");
    }
  }

  #v4CompileOptions(): BotVmV4CompileOptions | undefined {
    return this.v4DynamicOpcodesEnabled ? { forceBotVmV4: true } : undefined;
  }

  #preparePlanInput(plan: ResolvedPlan, context: Context, priorDiagnosticKey?: string) {
    const { source, header, signal, deadlineAtMs } = context;
    targetContext(source, header);
    if (!Number.isSafeInteger(deadlineAtMs) || !signal || !ADDRESS.test(plan.profitToken)) {
      throw new Error("invalid final simulation control or profit token");
    }
    const profitToken = plan.profitToken;
    // Keep the original pre-compilation cancellation boundary. Synchronous
    // compilation needs no timer/listener; replay checks the deadline again.
    if (signal.aborted) throw new StateCallAbortedError("final simulation signal aborted", "signal");
    if (Date.now() >= deadlineAtMs) throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
    const { scriptBytes, scriptHex } = this.#compileResolvedPlanTracked(plan, context);
    const prepareStart = performance.now();
    const input = buildEthSimulateV1ExecutionInput({ source, header, executor: this.executor,
      owner: this.owner, profitToken, scriptHex,
      ...(this.preferRawEntry && canUseRawExecuteCalldata(scriptBytes) ? { executionEntry: "raw" as const } : {}),
      ...(this.executorRuntimeCode === undefined ? {} : { executorRuntimeCode: this.executorRuntimeCode }),
      ...(this.chainExecutorRuntimeCode ? { chainExecutorRuntimeCode: this.chainExecutorRuntimeCode } : {}),
      ...((this.executorRuntimeCode && supportsHopDiagnostics(this.executorRuntimeCode.code)) || this.chainExecutorRuntimeCode
        ? { diagnosticKey: priorDiagnosticKey ?? `0x${randomBytes(32).toString("hex")}` } : {}),
      ...(context.prefixCalls && context.prefixCalls.length > 0 ? { prefixCalls: context.prefixCalls } : {}),
      ...(isNonEmptyStateDiffOverrides(context.extraStateDiffOverrides) ? { extraStateDiffOverrides: context.extraStateDiffOverrides } : {}),
      ...(context.blockFeeRecipient ? { blockFeeRecipient: context.blockFeeRecipient } : {}) });
    reportPhase(context, { phase: "prepare", wallMs: performance.now() - prepareStart });
    return input;
  }

  async #raceMdbxPromise<T>(
    promise: Promise<T>,
    signal: AbortSignal,
    deadlineAtMs: number,
    signalMessage: string,
    deadlineMessage: string,
  ): Promise<T> {
    promise.catch(() => {});
    if (signal.aborted) {
      throw new StateCallAbortedError(signalMessage, "signal");
    }
    const initialRemainMs = Math.trunc(deadlineAtMs - Date.now());
    if (initialRemainMs <= 0) {
      throw new StateCallAbortedError(deadlineMessage, "deadline");
    }
    const val = await new Promise<T>((resolvePromise, rejectPromise) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(new StateCallAbortedError(signalMessage, "signal"));
      };
      const armDeadline = () => {
        if (settled) return;
        const remainMs = deadlineAtMs - Date.now();
        if (remainMs <= 0) {
          settled = true;
          cleanup();
          rejectPromise(new StateCallAbortedError(deadlineMessage, "deadline"));
          return;
        }
        timer = setTimeout(armDeadline, Math.min(Math.max(1, Math.trunc(remainMs)), 2_147_483_647));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      armDeadline();
      promise.then(
        (resolved) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolvePromise(resolved);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectPromise(err);
        },
      );
    });
    if (signal.aborted) {
      throw new StateCallAbortedError(signalMessage, "signal");
    }
    if (Date.now() >= deadlineAtMs) {
      throw new StateCallAbortedError(deadlineMessage, "deadline");
    }
    return val;
  }

  async #simulateSinglePlan(
    plan: ResolvedPlan,
    context: Context,
    options?: { readonly skipMdbx?: boolean },
  ): Promise<EthSimulateV1SimulationResult> {
    const { captureAmountEvidence, signal, deadlineAtMs, onSimulationTiming } = context;
    const amount = plan.flashAmount;
    const input = this.#preparePlanInput(plan, context);

    const activeMdbxBridge =
      this.mdbxBridge !== undefined ? this.mdbxBridge : getConfiguredRustRevmStateBridge();
    if (
      !options?.skipMdbx &&
      (!context.prefixCalls || context.prefixCalls.length === 0) &&
      activeMdbxBridge?.available &&
      plan.profitToken.toLowerCase() !== ZERO_ADDRESS &&
      !signal.aborted &&
      Date.now() < deadlineAtMs
    ) {
      const botvmBundleId = this.executorRuntimeCode
        ? activeMdbxBridge.registerCodeBundle(this.executorRuntimeCode.code)
        : null;
      if (!this.executorRuntimeCode || botvmBundleId) {
        const block = input.simulateParams[0].blockStateCalls[0];
        const callGasPrice = Number(BigInt(block.blockOverrides.baseFeePerGas));
        const diagKey = "diagnosticKey" in input ? input.diagnosticKey : undefined;
        const validatedExtra = validateSanitizedStateDiffOverrides(
          context.extraStateDiffOverrides,
          [this.owner, this.executor, OBSERVER, OBSERVER_SENDER],
        );
        const sharedStateOverrides: MdbxAccountOverride[] = [
          { address: this.owner, balance: hex(OWNER_GAS_BALANCE) },
          ...(botvmBundleId || diagKey
            ? [
                {
                  address: this.executor,
                  ...(botvmBundleId ? { codeBundleId: botvmBundleId } : {}),
                  ...(diagKey ? { stateDiff: [[HOP_DIAGNOSTIC_SLOT, diagKey] as const] } : {}),
                },
              ]
            : []),
        ];
        if (validatedExtra) {
          for (const entry of toLocalStateDiffAccountOverrides(validatedExtra)) {
            sharedStateOverrides.push({
              address: entry.address,
              stateDiff: entry.stateDiff,
            });
          }
        }
        const remainMs = Math.trunc(deadlineAtMs - Date.now());
        if (signal.aborted) {
          throw new StateCallAbortedError("final simulation signal aborted", "signal");
        }
        if (remainMs <= 0) {
          throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
        }
        const balCalldata = ERC20.encodeFunctionData("balanceOf", [this.executor]);
        const mdbxRes = await this.#raceMdbxPromise(
          activeMdbxBridge.tryExecuteR2Envelopes({
            chainId: 1,
            parentNumber: context.header.number,
            parentHash: context.header.hash,
            targetEnv: {
              number: Number(BigInt(block.blockOverrides.number)),
              timestamp: Number(BigInt(block.blockOverrides.time)),
              gasLimit: Number(BigInt(block.blockOverrides.gasLimit)),
              baseFeePerGas: callGasPrice,
              feeRecipient: (context.blockFeeRecipient ?? ZERO_ADDRESS).toLowerCase(),
              excessBlobGas: 0,
            },
            requiredCodeBundleIds: botvmBundleId ? [botvmBundleId] : [],
            sharedStateOverrides,
            envelopes: [
              {
                id: "single-plan",
                stateOverrides: [],
                calls: [
                  {
                    from: this.owner,
                    to: input.profitToken,
                    data: balCalldata,
                    value: "0x0",
                    gasLimit: 200_000,
                    gasPrice: callGasPrice,
                  },
                  {
                    from: this.owner,
                    to: this.executor,
                    data: input.calldata,
                    value: "0x0",
                    gasLimit: Number(TX_GAS),
                    gasPrice: callGasPrice,
                  },
                  {
                    from: this.owner,
                    to: input.profitToken,
                    data: balCalldata,
                    value: "0x0",
                    gasLimit: 200_000,
                    gasPrice: callGasPrice,
                  },
                ],
              },
            ],
            maxThreads: 1,
            deadlineMsFromNow: Math.max(1, remainMs),
            signal,
          }),
          signal,
          deadlineAtMs,
          "final simulation signal aborted",
          "final simulation deadline aborted",
        );
        const envOut =
          mdbxRes.kind === "executed" && mdbxRes.outcomes.length === 1
            ? mdbxRes.outcomes[0]
            : undefined;
        if (
          envOut?.ok &&
          !envOut.timedOut &&
          !envOut.evmError &&
          envOut.calls.length === 3
        ) {
          const [preCall, mainCall, postCall] = envOut.calls;
          const codeEvidence =
            this.executorRuntimeCode === undefined
              ? {}
              : {
                  counterfactualExecutorCode: {
                    address: this.executor.toLowerCase(),
                    keccak256: this.executorRuntimeCode.keccak256,
                  },
                };
          const parseHexQuantity = (raw: unknown): bigint | null => {
            if (typeof raw !== "string" || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(raw)) {
              return null;
            }
            return BigInt(raw);
          };
          if (
            preCall?.status === "0x1" &&
            /^0x[0-9a-fA-F]{64}$/.test(preCall.returnData) &&
            mainCall?.status === "0x0" &&
            mainCall.error === "revert" &&
            typeof mainCall.returnData === "string" &&
            HEX_DATA_RE.test(mainCall.returnData)
          ) {
            const mainGasUsed = parseHexQuantity(mainCall.gasUsed);
            if (mainGasUsed !== null && mainGasUsed > 0n && mainGasUsed <= TX_GAS) {
              const mainCallRecord = {
                gasUsed: hex(mainGasUsed),
                returnData: mainCall.returnData,
                error: { code: 3, data: mainCall.returnData },
              };
              this.recordRevert(input, mainCallRecord);
              const revCause = Object.assign(new Error("final simulation transaction reverted"), {
                kind: "revert",
                code: "TRANSACTION_REVERTED",
              });
              const revResult: EthSimulateV1SimulationResult = {
                ...codeEvidence,
                success: false,
                profitToken: input.profitToken,
                grossProfit: 0n,
                gasUsed: 0n,
                netProfit: 0n,
                calldata: input.calldata,
                scriptHex: input.scriptHex,
                revertReason: revCause.message,
                failure: { kind: "revert", code: "TRANSACTION_REVERTED", cause: revCause },
              };
              let lazyEvidence: import("./direct-revert-hop.js").DirectRevertEvidence | undefined;
              Object.defineProperty(revResult, "revertEvidence", {
                get: () => {
                  lazyEvidence ??= Object.freeze({
                    executionInput: input,
                    returnData: mainCall.returnData,
                    ...(mainCall.returnData !== "0x" ? { errorData: mainCall.returnData } : {}),
                    gasUsed: mainGasUsed.toString(),
                  });
                  return lazyEvidence;
                },
              });
              Object.defineProperty(revResult, "traceRevert", {
                value: (work: Pick<Context, "signal" | "deadlineAtMs">) =>
                  this.traceRevert(input, mainCallRecord, work),
              });
              return revResult;
            }
          }
          if (
            preCall?.status === "0x1" &&
            mainCall?.status === "0x1" &&
            postCall?.status === "0x1" &&
            /^0x[0-9a-fA-F]{64}$/.test(preCall.returnData) &&
            /^0x[0-9a-fA-F]{64}$/.test(postCall.returnData)
          ) {
            const gasUsed = parseHexQuantity(mainCall.gasUsed);
            if (gasUsed !== null && gasUsed > 0n && gasUsed <= TX_GAS) {
              const preBal = BigInt(preCall.returnData);
              const postBal = BigInt(postCall.returnData);
              const grossProfit = postBal - preBal;
              const preRefundInner =
                mainCall.preRefundInnerGasUsed !== undefined
                  ? (parseHexQuantity(mainCall.preRefundInnerGasUsed) ?? undefined)
                  : undefined;
              const shouldAttachEvidence =
                captureAmountEvidence === true &&
                !signal.aborted &&
                Date.now() < deadlineAtMs &&
                amount > 0n &&
                grossProfit > 0n &&
                gasUsed > 0n;
              const measured = createMeasuredSimResult({
                success: grossProfit > 0n,
                profitToken: input.profitToken,
                preProfitTokenBalance: preBal,
                preRefundInnerGasUsed: grossProfit > 0n ? preRefundInner : undefined,
                standaloneTxGasMeasured: grossProfit > 0n,
                grossProfit,
                gasUsed: grossProfit > 0n ? gasUsed : 0n,
                netProfit: grossProfit,
                calldata: input.calldata,
                scriptHex: input.scriptHex,
                codeEvidence,
                freezeResult: shouldAttachEvidence,
              });
              if (shouldAttachEvidence) {
                amountEvidence.set(measured, { issuer: this, input, amount, result: measured });
              }
              return measured;
            }
          }
        }
      }
    }

    const result = await this.#executeInput(input, { signal, deadlineAtMs, onSimulationTiming });
    if (captureAmountEvidence !== true || signal.aborted || Date.now() >= deadlineAtMs ||
        !(amount > 0n && result.success && !result.failure && result.netProfit > 0n &&
          result.grossProfit === result.netProfit && result.gasUsed > 0n &&
          result.profitToken === input.profitToken && result.scriptHex === input.scriptHex && result.calldata === input.calldata)) return result;
    // Successful evidence is scalar-only. In particular no revert callback,
    // failure object or mutable side channel can escape into final evidence.
    const measured = createMeasuredSimResult({
      success: true,
      profitToken: result.profitToken,
      preProfitTokenBalance: result.preProfitTokenBalance ?? 0n,
      preRefundInnerGasUsed: result.preRefundInnerGasUsed,
      grossProfit: result.grossProfit,
      netProfit: result.netProfit,
      gasUsed: result.gasUsed,
      scriptHex: input.scriptHex,
      calldata: input.calldata,
      codeEvidence: result,
      freezeResult: true,
    });
    const simMeta = profitableSimMeta.get(result);
    if (simMeta) profitableSimMeta.set(measured, simMeta);
    amountEvidence.set(measured, { issuer: this, input, amount, result: measured });
    return measured;
  }

  async warmAllowancesForPlan(
    planRoot: ResolvedPlan["root"],
    blockHash: string,
    control: { signal: AbortSignal; deadlineAtMs: number },
  ): Promise<number> {
    const pinnedBlock = { blockHash, requireCanonical: true as const };
    return warmPlanAllowances({
      planRoot,
      executor: this.executor,
      warmAllowanceCache: this.warmAllowanceCache,
      signal: control.signal,
      deadlineAtMs: control.deadlineAtMs,
      readAllowance: async (token, callDataHex) => {
        const rawHex = await this.withRpc(control, (request) =>
          request(1, "eth_call", [{ to: token, data: callDataHex }, pinnedBlock]),
        );
        return typeof rawHex === "string" ? rawHex : null;
      },
    });
  }

  #cloneResultForFollower(
    leaderResult: EthSimulateV1SimulationResult,
    follower: { readonly amount: bigint; readonly context: Context; readonly scriptHex: string; readonly calldata: string },
  ): EthSimulateV1SimulationResult {
    const proof = amountEvidence.get(leaderResult);
    if (
      proof &&
      leaderResult.success &&
      leaderResult.netProfit > 0n &&
      !follower.context.signal.aborted &&
      Date.now() < follower.context.deadlineAtMs
    ) {
      const measured = createMeasuredSimResult({
        success: true,
        profitToken: leaderResult.profitToken,
        preProfitTokenBalance: leaderResult.preProfitTokenBalance ?? 0n,
        preRefundInnerGasUsed: leaderResult.preRefundInnerGasUsed,
        ...(leaderResult.standaloneTxGasMeasured ? { standaloneTxGasMeasured: true } : {}),
        grossProfit: leaderResult.grossProfit,
        netProfit: leaderResult.netProfit,
        gasUsed: leaderResult.gasUsed,
        scriptHex: follower.scriptHex,
        calldata: follower.calldata,
        codeEvidence: leaderResult,
        freezeResult: true,
      });
      const simMeta = profitableSimMeta.get(leaderResult);
      if (simMeta) profitableSimMeta.set(measured, simMeta);
      amountEvidence.set(measured, {
        issuer: this,
        input: proof.input,
        amount: follower.amount,
        result: measured,
        ...(proof.batchOnly ? { batchOnly: true } : {}),
      });
      return measured;
    }
    return leaderResult;
  }

  /**
   * Zero-timer-wait batch simulation over `SolverBatchProbe` (`<= 4` items/call × `<= 2` calls/sim,
   * automatically capped to `1` call/sim when `prefixCalls` gas exceeds half the block limit),
   * with shared intra-context deduplication BEFORE envelope chunking across BlockScan, Backrun,
   * and State-Stream, preserving `retryTail`, `nearGasCap`, `observer-failed` standalone fallback,
   * and prefix-revert fail-closed semantics.
   */
  async simulateBatch(plans: readonly ResolvedPlan[], context: Context): Promise<readonly EthSimulateV1SimulationResult[]> {
    if (plans.length === 0) return [];
    if (plans.length === 1) {
      return [await this.#simulateSinglePlan(plans[0]!, context)];
    }
    const { source, header, signal, deadlineAtMs } = context;
    targetContext(source, header);
    if (!Number.isSafeInteger(deadlineAtMs) || !signal) {
      throw new Error("invalid final simulation control or profit token");
    }
    for (const plan of plans) {
      if (!ADDRESS.test(plan.profitToken)) {
        throw new Error("invalid final simulation control or profit token");
      }
      if ([this.owner, this.executor, plan.profitToken].some(address =>
        [OBSERVER, OBSERVER_SENDER].includes(address.toLowerCase()))) {
        throw new Error("invalid final simulation observer collision");
      }
    }
    if (signal.aborted) throw new StateCallAbortedError("final simulation signal aborted", "signal");
    if (Date.now() >= deadlineAtMs) throw new StateCallAbortedError("final simulation deadline aborted", "deadline");

    interface CompiledBatchEntry {
      readonly originalIndex: number;
      readonly plan: ResolvedPlan;
      readonly scriptBytes: Uint8Array;
      readonly scriptHex: string;
      readonly calldata: string;
      readonly dedupKey: string;
    }
    const compiledEntries: CompiledBatchEntry[] = [];
    for (let i = 0; i < plans.length; i++) {
      const plan = plans[i]!;
      const { scriptBytes, scriptHex, calldata } = this.#compileResolvedPlanTracked(plan, context);
      compiledEntries.push({
        originalIndex: i,
        plan,
        scriptBytes,
        scriptHex,
        calldata,
        dedupKey: solverBatchExecutionDedupKey(plan.profitToken, plan.flashAmount, calldata),
      });
    }

    // Deduplicate identical intra-context trials BEFORE envelope chunking so duplicates
    // across envelope boundaries never trigger extra eth_simulateV1 RPCs.
    const dedup = deduplicateSolverBatchItems(compiledEntries, (entry) => entry.dedupKey);
    const uniqueResults = new Array<EthSimulateV1SimulationResult | undefined>(dedup.uniqueItems.length);

    if (dedup.uniqueItems.length === 1) {
      uniqueResults[0] = await this.#simulateSinglePlan(dedup.uniqueItems[0]!.plan, context);
    } else {
      const promises: Promise<void>[] = [];
      const batchItems: Array<{
        readonly plan: ResolvedPlan;
        readonly context: Context;
        readonly scriptBytes: Uint8Array;
        readonly scriptHex: string;
        readonly amount: bigint;
        settled: boolean;
        readonly resolve: (value: EthSimulateV1SimulationResult) => void;
        readonly reject: (reason: unknown) => void;
      }> = [];

      for (let u = 0; u < dedup.uniqueItems.length; u++) {
        const entry = dedup.uniqueItems[u]!;
        promises.push(
          new Promise<void>((resolve, reject) => {
            batchItems.push({
              plan: entry.plan,
              context,
              scriptBytes: entry.scriptBytes,
              scriptHex: entry.scriptHex,
              amount: entry.plan.flashAmount,
              settled: false,
              resolve: (val) => {
                uniqueResults[u] = val;
                resolve();
              },
              reject,
            });
          }),
        );
      }

      const prefixNorm = normalizePrefixCalls(context.prefixCalls, hex(nextBlockBaseFee(header) ?? 1n));
      const { maxCallsPerSim: callsPerSim } = computeBatchBudgetAfterPrefix(
        header.gasLimit,
        prefixNorm,
        this.solverBatchCallsPerSim,
      );
      const envCap = callsPerSim * this.solverBatchItemsPerCall;
      const waveRuns: Promise<void>[] = [];
      for (let i = 0; i < batchItems.length; i += envCap) {
        waveRuns.push(this.#runSolverBatchEnvelope(batchItems.slice(i, i + envCap)));
      }
      await Promise.all([...waveRuns, ...promises]);
    }

    const results = new Array<EthSimulateV1SimulationResult>(plans.length);
    for (let i = 0; i < plans.length; i++) {
      const uIdx = dedup.originalToUnique[i]!;
      const leaderRes = uniqueResults[uIdx];
      if (!leaderRes) throw new Error("missing batch solver simulation result");
      const entry = compiledEntries[i]!;
      if (i === dedup.groupsByUnique[uIdx]![0]) {
        results[i] = leaderRes;
      } else {
        results[i] = this.#cloneResultForFollower(leaderRes, {
          amount: entry.plan.flashAmount,
          context,
          scriptHex: entry.scriptHex,
          calldata: entry.calldata,
        });
      }
    }
    return results;
  }

  /**
   * 1-RTT in-EVM coarse grid + 4-point parabolic fine search (`0xba7c2000` `runParametricBatch`)
   * over parametric BotVM v4 cycle templates. Packs up to `solverBatchItemsPerCall` (`4` in
   * production) candidate cycles into a single `eth_simulateV1` RPC (evaluating 6 coarse + 4
   * parabolic fine trials per profitable cycle, or 6 coarse + 0 fine on unprofitable cycles),
   * and verifies byte-for-byte identity between `compilePlan(bestPlan)` and the patched template.
   */
  async simulateParametricCycles<TMeta = unknown>(
    requests: readonly ParametricCycleSimulationRequest<TMeta>[],
    context: Context,
  ): Promise<readonly ParametricCycleSimulationOutcome<TMeta>[]> {
    if (requests.length === 0) return [];
    const { source, header, signal, deadlineAtMs } = context;
    targetContext(source, header);
    if (!Number.isSafeInteger(deadlineAtMs) || !signal) {
      throw new Error("invalid final simulation control or profit token");
    }
    for (const req of requests) {
      if (!ADDRESS.test(req.profitToken) || req.coarsePlans.length === 0) {
        throw new Error("invalid final simulation control or profit token");
      }
      if ([this.owner, this.executor, req.profitToken].some((address) =>
        [OBSERVER, OBSERVER_SENDER].includes(address.toLowerCase()),
      )) {
        throw new Error("invalid final simulation observer collision");
      }
    }
    if (signal.aborted) throw new StateCallAbortedError("final simulation signal aborted", "signal");
    if (Date.now() >= deadlineAtMs) throw new StateCallAbortedError("final simulation deadline aborted", "deadline");

    let metricCompileMs = 0;
    let metricCompileHits = 0;
    let metricCompileMisses = 0;
    let metricTemplateMs = 0;
    let metricDecodeMs = 0;
    let metricEnvelopes = 0;
    let metricCalls = 0;
    let metricRpcCount = 0;
    let metricRpcWaves = 0;
    let metricRetryTailCount = 0;
    let metricUpfrontFallbackCount = 0;
    let metricRuntimeFallbackCount = 0;
    let metricRpcCriticalPathMs = 0;
    let metricRpcMaxMs = 0;
    let metricLocalHitCycles = 0;
    let metricLocalMissCycles = 0;
    let metricLocalFallbackCycles = 0;
    let metricLocalExecMs = 0;
    let metricL2MdbxReads = 0;
    let metricTrialsRun = 0;
    let metricBatchFallbacks = 0;
    const emitParametricMetrics = () => {
      if (!context.onParametricMetrics) return;
      try {
        context.onParametricMetrics({
          compileMs: metricCompileMs,
          compileHits: metricCompileHits,
          compileMisses: metricCompileMisses,
          templateMs: metricTemplateMs,
          decodeMs: metricDecodeMs,
          envelopes: metricEnvelopes,
          calls: metricCalls,
          rpcCount: metricRpcCount,
          rpcWaves: metricRpcWaves,
          retryTailCount: metricRetryTailCount,
          upfrontFallbackCount: metricUpfrontFallbackCount,
          runtimeFallbackCount: metricRuntimeFallbackCount,
          rpcCriticalPathMs: metricRpcCriticalPathMs,
          rpcMaxMs: metricRpcMaxMs,
          ...(metricLocalHitCycles > 0 ? { localHitCycles: metricLocalHitCycles } : {}),
          ...(metricLocalMissCycles > 0 ? { localMissCycles: metricLocalMissCycles } : {}),
          ...(metricLocalFallbackCycles > 0 ? { localFallbackCycles: metricLocalFallbackCycles } : {}),
          ...(metricLocalExecMs > 0 || metricLocalHitCycles > 0 ? { localExecMs: metricLocalExecMs } : {}),
          ...(metricL2MdbxReads > 0 ? { l2MdbxReads: metricL2MdbxReads } : {}),
          ...(metricTrialsRun > 0 ? { trialsRun: metricTrialsRun } : {}),
          ...(metricBatchFallbacks > 0 ? { batchFallbacks: metricBatchFallbacks } : {}),
        });
      } catch {
        /* Diagnostics cannot change execution. */
      }
    };

    const compilePlanEntry = (plan: ResolvedPlan) => {
      const compiled = this.#compileResolvedPlanTracked(plan, context);
      metricCompileMs += compiled.wallMs;
      if (compiled.cacheHit) metricCompileHits++;
      else metricCompileMisses++;
      return {
        plan,
        scriptBytes: compiled.scriptBytes,
        scriptHex: compiled.scriptHex,
        calldata: compiled.calldata,
      };
    };

    try {
    interface PreparedCycle {
      readonly reqIndex: number;
      readonly req: ParametricCycleSimulationRequest<TMeta>;
      readonly sortedAmounts: readonly bigint[];
      readonly seedAmount: bigint;
      readonly coarseByAmount: Map<
        bigint,
        {
          readonly plan: ResolvedPlan;
          readonly meta?: TMeta;
          readonly scriptBytes: Uint8Array;
          readonly scriptHex: string;
          readonly calldata: string;
        }
      >;
      readonly template?: BotVmV4ParametricTemplate;
      readonly item?: CompiledSolverParametricItem;
      readonly singleProbeCalldataHex?: string;
    }

    const preparedCycles: PreparedCycle[] = [];
    const batchQueue: number[] = [];
    const upfrontFallbackQueue: number[] = [];
    const runtimeFallbackQueue: number[] = [];

    for (let rIdx = 0; rIdx < requests.length; rIdx++) {
      if (signal.aborted) throw new StateCallAbortedError("final simulation signal aborted", "signal");
      if (Date.now() >= deadlineAtMs) throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
      const req = requests[rIdx]!;
      const coarseByAmount = new Map<
        bigint,
        {
          readonly plan: ResolvedPlan;
          readonly meta?: TMeta;
          readonly scriptBytes: Uint8Array;
          readonly scriptHex: string;
          readonly calldata: string;
        }
      >();
      let allV4Dynamic = this.solverBatchProbeEnabled;
      for (const plan of req.coarsePlans) {
        if (plan.flashAmount <= 0n || coarseByAmount.has(plan.flashAmount)) continue;
        const compiled = compilePlanEntry(plan);
        if (!isBotVmV4CompactDynamicScript(compiled.scriptHex)) allV4Dynamic = false;
        const meta = req.coarseMetaByAmount?.get(plan.flashAmount);
        coarseByAmount.set(plan.flashAmount, {
          ...compiled,
          ...(meta !== undefined ? { meta } : {}),
        });
      }
      const compiledSortedAmounts = [...coarseByAmount.keys()].sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      const fullGridAmounts: readonly bigint[] =
        req.fullCoarseAmounts && req.fullCoarseAmounts.length > 0
          ? [
              ...new Set(
                [...compiledSortedAmounts, ...req.fullCoarseAmounts].filter((a) => a > 0n),
              ),
            ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
          : compiledSortedAmounts;
      let seedAmount =
        fullGridAmounts[0] ?? compiledSortedAmounts[0] ?? req.coarsePlans[0]!.flashAmount;
      if (!coarseByAmount.has(seedAmount)) {
        const seedMat = req.materializePlanAtAmount(seedAmount);
        if (seedMat) {
          const compiledSeed = compilePlanEntry(seedMat.plan);
          if (!isBotVmV4CompactDynamicScript(compiledSeed.scriptHex)) allV4Dynamic = false;
          coarseByAmount.set(seedAmount, {
            ...compiledSeed,
            ...(seedMat.meta !== undefined ? { meta: seedMat.meta } : {}),
          });
        } else if (compiledSortedAmounts[0] !== undefined) {
          seedAmount = compiledSortedAmounts[0]!;
        }
      }

      let template: BotVmV4ParametricTemplate | undefined;
      let item: CompiledSolverParametricItem | undefined;
      let singleProbeCalldataHex: string | undefined;
      if (allV4Dynamic && compiledSortedAmounts.length >= 2) {
        const tmplStart = performance.now();
        const fineCount = req.fineCount ?? 4;
        const fullAmountsKey = fullGridAmounts.map((a) => a.toString(16)).join(",");
        const seedFingerprint = compiledSortedAmounts
          .map((a) => `${a.toString(16)}:${coarseByAmount.get(a)!.calldata.toLowerCase()}`)
          .join(",");
        const seedDigest =
          seedFingerprint.length > 512
            ? `h:${seedFingerprint.length}:${createHash("sha256").update(seedFingerprint).digest("hex")}`
            : seedFingerprint;
        const tmplCacheKey = `${req.profitToken.toLowerCase()}|${req.maxAmountIn?.toString(16) ?? ""}|${fineCount}|${fullAmountsKey}|${seedDigest}`;
        const cachedTmpl = this.parametricCycleItemCache.get(tmplCacheKey);
        if (cachedTmpl !== undefined) {
          this.parametricCycleItemCache.delete(tmplCacheKey);
          this.parametricCycleItemCache.set(tmplCacheKey, cachedTmpl);
          this.totalParametricTemplateCacheHits++;
          template = cachedTmpl.template;
          item = cachedTmpl.item;
          singleProbeCalldataHex = cachedTmpl.singleProbeCalldataHex;
        } else {
          const extracted = extractBotVmV4ParametricTemplate({
            maxAmountIn: req.maxAmountIn,
            compileAmountToCalldata: (amt) => {
              const hit = coarseByAmount.get(amt);
              if (hit) return hit.calldata;
              const mat = req.materializePlanAtAmount(amt);
              if (!mat) return null;
              return compilePlanEntry(mat.plan).calldata;
            },
            verifiedTrials: compiledSortedAmounts.map((amt) => ({
              amountIn: amt,
              calldataHex: coarseByAmount.get(amt)!.calldata,
            })),
          });
          if (extracted) {
            const built = buildSolverParametricItem({
              profitToken: req.profitToken,
              maxAmountIn: req.maxAmountIn,
              patchOffsets16: extracted.patchOffsets16,
              coarseAmounts: fullGridAmounts,
              fineCount,
              templateCalldataHex: bytesToHex(extracted.templateCalldata),
            });
            if (built) {
              template = extracted;
              item = built;
              singleProbeCalldataHex = encodeSolverParametricBatchCalldata(
                [built],
                SOLVER_BATCH_ITEM_GAS_CAP,
              );
              while (this.parametricCycleItemCache.size >= 1024) {
                const oldest = this.parametricCycleItemCache.keys().next();
                if (oldest.done) break;
                this.parametricCycleItemCache.delete(oldest.value);
              }
              this.parametricCycleItemCache.set(tmplCacheKey, {
                template: extracted,
                item: built,
                singleProbeCalldataHex,
              });
            }
          }
        }
        metricTemplateMs += performance.now() - tmplStart;
      }

      preparedCycles.push({
        reqIndex: rIdx,
        req,
        sortedAmounts: fullGridAmounts,
        seedAmount,
        coarseByAmount,
        ...(template ? { template } : {}),
        ...(item ? { item } : {}),
        ...(singleProbeCalldataHex ? { singleProbeCalldataHex } : {}),
      });
      if (item && template) batchQueue.push(rIdx);
      else upfrontFallbackQueue.push(rIdx);
    }
    metricUpfrontFallbackCount = upfrontFallbackQueue.length;

    const outcomes = new Array<ParametricCycleSimulationOutcome<TMeta> | undefined>(requests.length);
    const codeEvidence =
      this.executorRuntimeCode === undefined
        ? {}
        : {
            counterfactualExecutorCode: {
              address: this.executor.toLowerCase(),
              keccak256: this.executorRuntimeCode.keccak256,
            },
          };
    const supportsDiag = Boolean(
      (this.executorRuntimeCode && supportsHopDiagnostics(this.executorRuntimeCode.code)) ||
        this.chainExecutorRuntimeCode,
    );
    const batchDiagKey = supportsDiag ? `0x${randomBytes(32).toString("hex")}` : undefined;

    const preValidatedExtraStateDiff = isNonEmptyStateDiffOverrides(context.extraStateDiffOverrides)
      ? validateSanitizedStateDiffOverrides(
          context.extraStateDiffOverrides,
          [this.owner, this.executor, OBSERVER, OBSERVER_SENDER],
        )
      : undefined;

    const buildSavedForEntry = (
      profitToken: string,
      scriptBytes: Uint8Array,
      scriptHex: string,
    ): EthSimulateV1ExecutionInput =>
      buildEthSimulateV1ExecutionInput({
        source,
        header,
        executor: this.executor,
        owner: this.owner,
        profitToken,
        scriptHex,
        ...(this.preferRawEntry && canUseRawExecuteCalldata(scriptBytes) ? { executionEntry: "raw" as const } : {}),
        ...(this.executorRuntimeCode === undefined ? {} : { executorRuntimeCode: this.executorRuntimeCode }),
        ...(this.chainExecutorRuntimeCode ? { chainExecutorRuntimeCode: this.chainExecutorRuntimeCode } : {}),
        ...(batchDiagKey === undefined ? {} : { diagnosticKey: batchDiagKey }),
        ...(context.prefixCalls && context.prefixCalls.length > 0 ? { prefixCalls: context.prefixCalls } : {}),
        ...(preValidatedExtraStateDiff !== undefined
          ? { extraStateDiffOverrides: preValidatedExtraStateDiff }
          : {}),
        ...(context.blockFeeRecipient ? { blockFeeRecipient: context.blockFeeRecipient } : {}),
      });

    const defaultTargetBaseFeeHex = hex(nextBlockBaseFee(header) ?? 1n);
    const normalizedTopPrefix = normalizePrefixCalls(context.prefixCalls, defaultTargetBaseFeeHex);
    const topPrefixLen = normalizedTopPrefix.length;
    const activeLocalRunner = context.localR2Runner ?? this.localR2Runner;
    const activeMdbxBridge = this.#getActiveMdbxBridge();
    const MAX_U128 = (1n << 128n) - 1n;
    const isLocalR3aEligible = (rIdx: number): boolean => {
      const prep = preparedCycles[rIdx]!;
      return Boolean(
        prep.template &&
          prep.item &&
          prep.template.patchOffsets16.length > 0 &&
          prep.sortedAmounts.length >= 1 &&
          prep.sortedAmounts.every((a) => a > 0n && a <= MAX_U128),
      );
    };
    const canUseMdbxTwoStageR3a = Boolean(
      topPrefixLen === 0 &&
        isR3aTwoStageEnabled() &&
        activeMdbxBridge?.available === true &&
        batchQueue.length > 0,
    );
    const canUseLocalR3a = Boolean(
      topPrefixLen === 0 &&
        activeLocalRunner &&
        activeLocalRunner.r3aMode !== "off" &&
        activeLocalRunner.isInProcess &&
        batchQueue.length > 0,
    );

    let localR3aTargetEnv: LocalR2TargetEnv | undefined;
    let localProbeStateOverrides: LocalR2AccountOverride[] | undefined;
    let localStandaloneStateOverrides: LocalR2AccountOverride[] | undefined;
    let validatedLocalExtraStateDiff: SanitizedStateDiffOverrides | undefined;
    let botvmBundleId: string | undefined;
    let requiredR3aBundleIds: string[] = [];
    const shadowEligibleIndices: number[] = [];

    if (canUseMdbxTwoStageR3a || canUseLocalR3a) {
      for (const rIdx of batchQueue) {
        if (isLocalR3aEligible(rIdx)) shadowEligibleIndices.push(rIdx);
      }
      if (shadowEligibleIndices.length > 0) {
        const targetOverrides = targetContext(source, header);
        let normalizedFeeRecipient = ZERO_ADDRESS;
        if (context.blockFeeRecipient !== undefined) {
          if (
            typeof context.blockFeeRecipient !== "string" ||
            !ADDRESS.test(context.blockFeeRecipient) ||
            context.blockFeeRecipient.toLowerCase() === ZERO_ADDRESS
          ) {
            throw new Error("invalid final simulation feeRecipient");
          }
          normalizedFeeRecipient = context.blockFeeRecipient.toLowerCase();
        }
        validatedLocalExtraStateDiff = validateSanitizedStateDiffOverrides(
          context.extraStateDiffOverrides,
          [this.owner, this.executor, OBSERVER, OBSERVER_SENDER],
        );
        localR3aTargetEnv = {
          number: Number(BigInt(targetOverrides.number)),
          timestamp: Number(BigInt(targetOverrides.time)),
          gasLimit: Number(BigInt(targetOverrides.gasLimit)),
          baseFeePerGas: Number(BigInt(targetOverrides.baseFeePerGas)),
          feeRecipient: normalizedFeeRecipient,
          excessBlobGas: 0,
        };
        if (canUseLocalR3a && activeLocalRunner) {
          botvmBundleId = this.executorRuntimeCode
            ? activeLocalRunner.registerCodeBundle(this.executorRuntimeCode.code)
            : undefined;
          const solverProbeBundleId = activeLocalRunner.registerCodeBundle(this.solverBatchOwnerCode);
          requiredR3aBundleIds = botvmBundleId
            ? [botvmBundleId, solverProbeBundleId]
            : [solverProbeBundleId];

          const probeOverrides: LocalR2AccountOverride[] = [
            {
              address: this.owner,
              balance: hex(OWNER_GAS_BALANCE),
              codeBundleId: solverProbeBundleId,
            },
          ];
          if (botvmBundleId || batchDiagKey) {
            probeOverrides.push({
              address: this.executor,
              ...(botvmBundleId ? { codeBundleId: botvmBundleId } : {}),
              ...(batchDiagKey ? { stateDiff: [[HOP_DIAGNOSTIC_SLOT, batchDiagKey]] } : {}),
            });
          }
          const standaloneOverrides: LocalR2AccountOverride[] = [
            {
              address: this.owner,
              balance: hex(OWNER_GAS_BALANCE),
            },
          ];
          if (botvmBundleId) {
            standaloneOverrides.push({
              address: this.executor,
              codeBundleId: botvmBundleId,
            });
          }
          if (validatedLocalExtraStateDiff) {
            for (const entry of toLocalStateDiffAccountOverrides(validatedLocalExtraStateDiff)) {
              const ov: LocalR2AccountOverride = {
                address: entry.address,
                stateDiff: entry.stateDiff as Array<[string, string]>,
              };
              probeOverrides.push(ov);
              standaloneOverrides.push(ov);
            }
          }
          localProbeStateOverrides = probeOverrides;
          localStandaloneStateOverrides = standaloneOverrides;
        }
      }
    }

    interface SeedRevertEvidenceMeta {
      readonly returnData: string;
      readonly gasUsed: bigint;
    }

    interface ResolvedParametricCycleCandidate {
      readonly rIdx: number;
      readonly prep: PreparedCycle;
      readonly seedEntry: NonNullable<ReturnType<PreparedCycle["coarseByAmount"]["get"]>>;
      readonly seedRevertResult?: EthSimulateV1SimulationResult;
      readonly decoded: DecodedSolverParametricOutcome;
      readonly trialFacts?: readonly ParametricCycleSimulationTrialFact[];
      readonly winnerEntry?: NonNullable<ReturnType<PreparedCycle["coarseByAmount"]["get"]>>;
      readonly saved?: EthSimulateV1ExecutionInput;
      readonly grossProfit: bigint;
      measuredGasUsed: bigint;
      preRefundInnerGasUsed?: bigint;
      standaloneTxGasMeasured: boolean;
    }

    const resolveDecodedCycleCandidate = (
      rIdx: number,
      out: DecodedSolverParametricOutcome,
      seedRevertMeta?: SeedRevertEvidenceMeta,
      explicitTrialFacts?: readonly ParametricCycleSimulationTrialFact[],
    ): ResolvedParametricCycleCandidate | null => {
      const prep = preparedCycles[rIdx]!;
      const seedEntry = prep.coarseByAmount.get(prep.seedAmount)!;
      const revCause = Object.assign(new Error("final simulation transaction reverted"), {
        kind: "revert",
        code: "TRANSACTION_REVERTED",
      });
      const seedRevertResult: EthSimulateV1SimulationResult | undefined =
        out.seedStatus === "revert"
          ? {
              ...codeEvidence,
              success: false,
              profitToken: prep.req.profitToken,
              grossProfit: 0n,
              gasUsed: 0n,
              netProfit: 0n,
              calldata: seedEntry.calldata,
              scriptHex: seedEntry.scriptHex,
              revertReason: revCause.message,
              failure: { kind: "revert", code: "TRANSACTION_REVERTED", cause: revCause },
            }
          : undefined;
      if (seedRevertResult && seedRevertMeta) {
        let lazySaved: EthSimulateV1ExecutionInput | undefined;
        const getSeedSaved = (): EthSimulateV1ExecutionInput => {
          lazySaved ??= buildSavedForEntry(
            prep.req.profitToken,
            seedEntry.scriptBytes,
            seedEntry.scriptHex,
          );
          return lazySaved;
        };
        if (this.revertDiagnosticsPath && this.recordedReverts < 64) {
          this.recordRevert(getSeedSaved(), {
            gasUsed: hex(seedRevertMeta.gasUsed),
            returnData: seedRevertMeta.returnData,
            error: { code: 3, data: seedRevertMeta.returnData },
          });
        }
        let lazyEvidence: import("./direct-revert-hop.js").DirectRevertEvidence | undefined;
        Object.defineProperty(seedRevertResult, "revertEvidence", {
          get: () => {
            lazyEvidence ??= Object.freeze({
              executionInput: getSeedSaved(),
              returnData: seedRevertMeta.returnData,
              ...(seedRevertMeta.returnData !== "0x"
                ? { errorData: seedRevertMeta.returnData }
                : {}),
              gasUsed: seedRevertMeta.gasUsed.toString(),
            });
            return lazyEvidence;
          },
        });
        Object.defineProperty(seedRevertResult, "traceRevert", {
          value: (work: Pick<Context, "signal" | "deadlineAtMs">) =>
            this.traceRevert(
              getSeedSaved(),
              {
                gasUsed: hex(seedRevertMeta.gasUsed),
                returnData: seedRevertMeta.returnData,
                error: { code: 3, data: seedRevertMeta.returnData },
              },
              work,
            ),
        });
      }

      if (out.status === "revert") {
        return {
          rIdx,
          prep,
          seedEntry,
          ...(seedRevertResult ? { seedRevertResult } : {}),
          decoded: out,
          ...(explicitTrialFacts ? { trialFacts: explicitTrialFacts } : {}),
          grossProfit: 0n,
          measuredGasUsed: 0n,
          standaloneTxGasMeasured: false,
        };
      }

      let winnerEntry = prep.coarseByAmount.get(out.bestAmount);
      if (!winnerEntry) {
        const mat = prep.req.materializePlanAtAmount(out.bestAmount);
        if (!mat) return null;
        const compiled = compilePlanEntry(mat.plan);
        winnerEntry = {
          ...compiled,
          ...(mat.meta !== undefined ? { meta: mat.meta } : {}),
        };
      }
      const expectedPatchedHex = applyBotVmV4ParametricPatchesHex(
        prep.template!.templateCalldata,
        prep.template!.patchOffsets16,
        out.bestAmount,
      );
      if (winnerEntry.calldata.toLowerCase() !== expectedPatchedHex.toLowerCase()) {
        return null;
      }

      const grossProfit = out.postBalance > out.preBalance ? out.postBalance - out.preBalance : 0n;
      const approxGas = grossProfit > 0n ? out.gasUsed + 21_000n : 0n;
      // Only materialize the frozen `EthSimulateV1ExecutionInput` snapshot when `grossProfit > 0n`
      // (zero-profit non-reverted cycles never enter `amountEvidence` or standalone gas verification).
      const saved =
        grossProfit > 0n
          ? buildSavedForEntry(
              prep.req.profitToken,
              winnerEntry.scriptBytes,
              winnerEntry.scriptHex,
            )
          : undefined;
      return {
        rIdx,
        prep,
        seedEntry,
        ...(seedRevertResult ? { seedRevertResult } : {}),
        decoded: out,
        ...(explicitTrialFacts ? { trialFacts: explicitTrialFacts } : {}),
        winnerEntry,
        ...(saved ? { saved } : {}),
        grossProfit,
        measuredGasUsed: approxGas,
        ...(grossProfit > 0n && out.gasUsed > 0n ? { preRefundInnerGasUsed: out.gasUsed } : {}),
        standaloneTxGasMeasured: false,
      };
    };

    const buildSummaryTrialFacts = (
      cand: ResolvedParametricCycleCandidate,
    ): readonly ParametricCycleSimulationTrialFact[] => {
      if (cand.trialFacts) return cand.trialFacts;
      const { prep, decoded: out } = cand;
      const facts: ParametricCycleSimulationTrialFact[] = [];
      const seen = new Set<bigint>();
      const signedBestGross = out.postBalance - out.preBalance;
      const seedPruned = out.status === "revert" && out.trialsRun <= 1;
      for (let i = 0; i < prep.sortedAmounts.length; i++) {
        const amt = prep.sortedAmounts[i]!;
        seen.add(amt);
        if (i === 0 && out.seedStatus === "revert") {
          facts.push({
            amountInRaw: amt,
            status: "revert",
            ...(out.status === "revert" ? { gasUsed: out.gasUsed } : {}),
            phase: "coarse",
            reason: "revert",
          });
          continue;
        }
        if (out.status === "success" && amt === out.bestAmount) {
          facts.push({
            amountInRaw: amt,
            status: "ok",
            grossProfitRaw: signedBestGross,
            gasUsed: cand.grossProfit > 0n ? cand.measuredGasUsed : out.gasUsed,
            phase: "coarse",
          });
          continue;
        }
        if (seedPruned) {
          facts.push({
            amountInRaw: amt,
            status: "not_run",
            phase: "coarse",
            reason: "stage_a_pruned",
          });
        } else {
          // Legacy SolverBatchProbe summary does not report per-tier outcomes for non-winner tiers;
          // emit explicit `"unknown"` rather than guessing `"ok"` or `"not_run"`.
          facts.push({
            amountInRaw: amt,
            status: "unknown",
            phase: "coarse",
            reason: "summary_unobserved",
          });
        }
      }
      if (out.status === "success" && !seen.has(out.bestAmount)) {
        facts.push({
          amountInRaw: out.bestAmount,
          status: "ok",
          grossProfitRaw: signedBestGross,
          gasUsed: cand.grossProfit > 0n ? cand.measuredGasUsed : out.gasUsed,
          phase: out.fineProbes.includes(out.bestAmount) ? "fine" : "whale",
        });
      }
      return facts;
    };

    const commitResolvedCycleCandidate = (cand: ResolvedParametricCycleCandidate): void => {
      const { rIdx, prep, seedEntry, seedRevertResult, decoded: out } = cand;
      const trialFacts = buildSummaryTrialFacts(cand);
      if (out.status === "revert" || !cand.winnerEntry || (cand.grossProfit > 0n && !cand.saved)) {
        const revCause = Object.assign(new Error("final simulation transaction reverted"), {
          kind: "revert",
          code: "TRANSACTION_REVERTED",
        });
        const bestRev = seedRevertResult ?? {
          ...codeEvidence,
          success: false,
          profitToken: prep.req.profitToken,
          grossProfit: 0n,
          gasUsed: 0n,
          netProfit: 0n,
          calldata: seedEntry.calldata,
          scriptHex: seedEntry.scriptHex,
          revertReason: revCause.message,
          failure: { kind: "revert", code: "TRANSACTION_REVERTED", cause: revCause },
        };
        outcomes[rIdx] = {
          bestAmount: prep.seedAmount,
          bestPlan: seedEntry.plan,
          ...(seedEntry.meta !== undefined ? { bestMeta: seedEntry.meta } : {}),
          bestResult: bestRev,
          seedAmount: prep.seedAmount,
          ...(seedRevertResult ? { seedRevertResult } : {}),
          trialsRun: out.trialsRun,
          fineProbes: out.fineProbes,
          xVertex: out.xVertex,
          trialFacts,
          executionMode: "parametric",
        };
        return;
      }

      const simResult = createMeasuredSimResult({
        success: cand.grossProfit > 0n,
        profitToken: prep.req.profitToken,
        preProfitTokenBalance: out.preBalance,
        preRefundInnerGasUsed: cand.grossProfit > 0n ? cand.preRefundInnerGasUsed : undefined,
        standaloneTxGasMeasured: cand.grossProfit > 0n && cand.standaloneTxGasMeasured,
        grossProfit: cand.grossProfit,
        gasUsed: cand.grossProfit > 0n ? cand.measuredGasUsed : 0n,
        netProfit: cand.grossProfit,
        calldata: cand.saved?.calldata ?? cand.winnerEntry.calldata,
        scriptHex: cand.saved?.scriptHex ?? cand.winnerEntry.scriptHex,
        codeEvidence,
        freezeResult: cand.grossProfit > 0n && context.captureAmountEvidence === true,
      });
      if (cand.grossProfit > 0n && cand.saved && context.captureAmountEvidence === true) {
        amountEvidence.set(simResult, {
          issuer: this,
          input: cand.saved,
          amount: out.bestAmount,
          result: simResult,
          batchOnly: !cand.standaloneTxGasMeasured,
        });
      }
      outcomes[rIdx] = {
        bestAmount: out.bestAmount,
        bestPlan: cand.winnerEntry.plan,
        ...(cand.winnerEntry.meta !== undefined ? { bestMeta: cand.winnerEntry.meta } : {}),
        bestResult: simResult,
        seedAmount: prep.seedAmount,
        ...(seedRevertResult ? { seedRevertResult } : {}),
        trialsRun: out.trialsRun,
        fineProbes: out.fineProbes,
        xVertex: out.xVertex,
        trialFacts,
        executionMode: "parametric",
      };
    };

    let localRunnerEligibleIndices: number[] = shadowEligibleIndices;

    // Wave 4 Fast Path: Native Rust MDBX Two-Stage R3a (`execute_r3a_sizing_bin_async`).
    // Runs Step A (seed screen) -> Step B-1 (coarse grid) -> Step B-2 (concave EV gate) ->
    // Step B-3 (top-K parabolic fine search) inside ONE native MDBX call with 0 SolverBatchProbe
    // wrapper overhead and 0 HTTP RPCs, failing closed per-cycle to SolverBatchProbe / HTTP.
    if (
      canUseMdbxTwoStageR3a &&
      activeMdbxBridge &&
      localR3aTargetEnv &&
      shadowEligibleIndices.length > 0
    ) {
      const mdbxBotvmBundleId = this.executorRuntimeCode
        ? activeMdbxBridge.registerCodeBundle(this.executorRuntimeCode.code)
        : null;
      if (!this.executorRuntimeCode || mdbxBotvmBundleId) {
        const releaseP0Mdbx = activeLocalRunner?.enterPriorityWork("p0");
        try {
          const eligibleSet = new Set<number>(shadowEligibleIndices);
          const nonLocalBatchIndices = batchQueue.filter((rIdx) => !eligibleSet.has(rIdx));
          const remainingBatchQueue: number[] = [];
          let localHitCycles = 0;
          let localFallbackCycles = 0;
          let totalLocalExecMs = 0;
          let totalL2MdbxReads = 0;

          const mdbxR3aStateOverrides: MdbxAccountOverride[] = [
            { address: this.owner, balance: hex(OWNER_GAS_BALANCE) },
            ...(mdbxBotvmBundleId || batchDiagKey
              ? [
                  {
                    address: this.executor,
                    ...(mdbxBotvmBundleId ? { codeBundleId: mdbxBotvmBundleId } : {}),
                    ...(batchDiagKey
                      ? { stateDiff: [[HOP_DIAGNOSTIC_SLOT, batchDiagKey] as const] }
                      : {}),
                  },
                ]
              : []),
          ];
          const mdbxStandaloneStateOverrides: MdbxAccountOverride[] = [
            { address: this.owner, balance: hex(OWNER_GAS_BALANCE) },
            ...(mdbxBotvmBundleId
              ? [{ address: this.executor, codeBundleId: mdbxBotvmBundleId }]
              : []),
          ];
          if (validatedLocalExtraStateDiff) {
            for (const entry of toLocalStateDiffAccountOverrides(validatedLocalExtraStateDiff)) {
              const ov: MdbxAccountOverride = {
                address: entry.address,
                stateDiff: entry.stateDiff,
              };
              mdbxR3aStateOverrides.push(ov);
              mdbxStandaloneStateOverrides.push(ov);
            }
          }
          const mdbxRequiredBundles = mdbxBotvmBundleId ? [mdbxBotvmBundleId] : [];
          const wethAddressLower = ADDR.WETH.toLowerCase();
          const minNetProfitWeiHex =
            context.minNetProfitWei !== undefined && context.minNetProfitWei > 0n
              ? hex(context.minNetProfitWei)
              : "0x0";

          const resolveFineCount = (indices: readonly number[]): number => {
            let maxFine = 0;
            for (const idx of indices) {
              const rawFine = preparedCycles[idx]!.req.fineCount;
              const clamped =
                rawFine === undefined ? 4 : Math.max(0, Math.min(8, Math.trunc(rawFine)));
              if (clamped > maxFine) maxFine = clamped;
            }
            return maxFine;
          };

          const clampMaxAmountHex = (cap: bigint | undefined): string | undefined => {
            if (cap === undefined || cap <= 0n) return undefined;
            return hex(cap > MAX_PARAMETRIC_U128 ? MAX_PARAMETRIC_U128 : cap);
          };

          const decodeMdbxTwoStageCycle = (
            cycOut: MdbxR3aCycleOutcome,
            expectedSeedAmount: bigint,
            expectedCoarseAmounts: readonly bigint[],
            phaseKind: "coarse" | "whale" = "coarse",
          ): {
            readonly decoded: DecodedSolverParametricOutcome;
            readonly seedRevertMeta?: SeedRevertEvidenceMeta;
            readonly trialFacts: readonly ParametricCycleSimulationTrialFact[];
          } | null => {
            if (!cycOut.ok) return null;
            let executedTrialCount = 0;
            let hasNotRunTrial = false;
            const executedTrialStatusByAmount = new Map<bigint, "0x1" | "0x0">();
            for (const tr of cycOut.trials) {
              if (!tr.ok || tr.timedOut || tr.evmError !== undefined) return null;
              const trAmt = parseUnsignedBigInt(tr.amountHex);
              if (trAmt === null) return null;
              const isNotRun = tr.notRun === true || tr.status === "not_run";
              if (isNotRun) {
                hasNotRunTrial = true;
                // Strict fail-closed validation on BOTH binary and JSON paths:
                // a `not_run` trial MUST NOT carry an execution status or any execution fields.
                if (
                  (tr.status !== undefined && tr.status !== "not_run") ||
                  tr.preBalance !== undefined ||
                  tr.postBalance !== undefined ||
                  tr.gasUsed !== undefined ||
                  tr.grossProfit !== undefined ||
                  tr.returnData !== undefined ||
                  tr.preRefundInnerGasUsed !== undefined ||
                  tr.error !== undefined
                ) {
                  return null;
                }
                continue;
              }
              if (tr.status !== "0x1" && tr.status !== "0x0") return null;
              // Non-revert EVM halts (e.g. OutOfGas) or missing error MUST fail closed.
              if (tr.status === "0x0" && tr.error !== "revert") return null;
              executedTrialCount++;
              executedTrialStatusByAmount.set(trAmt, tr.status);
            }

            const trial0 = cycOut.trials[0];
            if (trial0 !== undefined) {
              const trial0Amt = parseUnsignedBigInt(trial0.amountHex);
              if (trial0Amt !== expectedSeedAmount) return null;
            }

            if (executedTrialCount < 1) return null;
            const hasFullTrialVector =
              hasNotRunTrial || cycOut.trials.length >= expectedCoarseAmounts.length;
            if (cycOut.trialsRun !== undefined) {
              if (!Number.isSafeInteger(cycOut.trialsRun) || cycOut.trialsRun < executedTrialCount) {
                return null;
              }
              if (hasFullTrialVector && cycOut.trialsRun !== executedTrialCount) {
                return null;
              }
            }
            const trialsRun = cycOut.trialsRun ?? executedTrialCount;
            if (!Number.isSafeInteger(trialsRun) || trialsRun < 1) return null;

            if (cycOut.bestAmountHex !== undefined) {
              const parsedBestAmt = parseUnsignedBigInt(cycOut.bestAmountHex);
              if (
                parsedBestAmt === null ||
                !executedTrialStatusByAmount.has(parsedBestAmt)
              ) {
                return null;
              }
            }

            const fineProbes: bigint[] = [];
            const fineProbeSet = new Set<bigint>();
            if (cycOut.fineProbes !== undefined) {
              for (const rawP of cycOut.fineProbes) {
                const p = parseUnsignedBigInt(rawP);
                if (p === null || p <= 0n || p > MAX_PARAMETRIC_U128) return null;
                fineProbes.push(p);
                fineProbeSet.add(p);
              }
            }

            // Build exact per-amount recording facts (preserving explicit `not_run` separately
            // from `gross = 0`, and preserving signed negative `grossProfitRaw` on loss executions).
            const trialFacts: ParametricCycleSimulationTrialFact[] = [];
            const seenAmounts = new Set<bigint>();
            const defaultNotRunReason =
              cycOut.prunedStage !== undefined ? `pruned_${cycOut.prunedStage}` : "not_run";
            for (const tr of cycOut.trials) {
              const amt = parseUnsignedBigInt(tr.amountHex);
              if (amt === null) continue;
              seenAmounts.add(amt);
              const isNotRun = tr.notRun === true || tr.status === "not_run";
              const phase: "coarse" | "fine" | "whale" =
                phaseKind === "whale" ? "whale" : fineProbeSet.has(amt) ? "fine" : "coarse";
              if (isNotRun) {
                trialFacts.push({
                  amountInRaw: amt,
                  status: "not_run",
                  phase,
                  reason: defaultNotRunReason,
                });
              } else if (tr.status === "0x0") {
                const tGas = parseUnsignedBigInt(tr.gasUsed);
                trialFacts.push({
                  amountInRaw: amt,
                  status: "revert",
                  ...(tGas !== null ? { gasUsed: tGas } : {}),
                  phase,
                  reason: tr.error ?? "revert",
                });
              } else {
                const tGas = parseUnsignedBigInt(tr.gasUsed);
                let tGross = tr.grossProfit !== undefined ? parseSignedBigInt(tr.grossProfit) : null;
                if (tGross === null && tr.preBalance !== undefined && tr.postBalance !== undefined) {
                  const pre = parseUnsignedBigInt(tr.preBalance);
                  const post = parseUnsignedBigInt(tr.postBalance);
                  if (pre !== null && post !== null) tGross = post - pre;
                }
                trialFacts.push({
                  amountInRaw: amt,
                  status: "ok",
                  ...(tGross !== null ? { grossProfitRaw: tGross } : {}),
                  ...(tGas !== null ? { gasUsed: tGas } : {}),
                  phase,
                });
              }
            }
            const missingTierUnobserved =
              !hasFullTrialVector &&
              cycOut.prunedStage !== "stage_a" &&
              trialsRun > executedTrialCount;
            for (const amt of expectedCoarseAmounts) {
              if (!seenAmounts.has(amt)) {
                trialFacts.push({
                  amountInRaw: amt,
                  status: missingTierUnobserved ? "unknown" : "not_run",
                  phase: phaseKind,
                  reason: missingTierUnobserved ? "summary_unobserved" : defaultNotRunReason,
                });
              }
            }

            let xVertex: bigint | null = null;
            if (cycOut.xVertex !== undefined) {
              const xv = parseUnsignedBigInt(cycOut.xVertex);
              if (xv === null) return null;
              xVertex = xv > 0n ? xv : null;
            }

            const bestGross =
              cycOut.bestGrossProfit !== undefined
                ? parseSignedBigInt(cycOut.bestGrossProfit)
                : null;
            if (cycOut.bestGrossProfit !== undefined && bestGross === null) return null;

            if (cycOut.prunedStage === "stage_a" || bestGross === null || bestGross <= 0n) {
              if (!trial0 || trial0.notRun === true || trial0.status === "not_run") return null;
              if (trial0.status === "0x0") {
                if (typeof trial0.returnData !== "string" || !HEX_DATA_RE.test(trial0.returnData)) {
                  return null;
                }
                const trial0Gas = parseUnsignedBigInt(trial0.gasUsed);
                if (trial0Gas === null || trial0Gas > TX_GAS) return null;
                const trial0Pre =
                  trial0.preBalance !== undefined ? parseUnsignedBigInt(trial0.preBalance) : 0n;
                if (trial0Pre === null) return null;
                return {
                  decoded: {
                    status: "revert",
                    bestAmount: expectedSeedAmount,
                    gasUsed: trial0Gas,
                    preBalance: trial0Pre,
                    postBalance: trial0Pre,
                    trialsRun,
                    seedStatus: "revert",
                    fineProbes: [],
                    xVertex: null,
                  },
                  seedRevertMeta: {
                    returnData: trial0.returnData,
                    gasUsed: trial0Gas,
                  },
                  trialFacts,
                };
              }
              if (trial0.grossProfit !== undefined) {
                const t0Gross = parseSignedBigInt(trial0.grossProfit);
                if (t0Gross === null || t0Gross > 0n) return null;
              }
              const preBal = parseUnsignedBigInt(trial0.preBalance ?? cycOut.bestPreBalance);
              if (preBal === null) return null;
              const postBal = parseUnsignedBigInt(
                trial0.postBalance ??
                  cycOut.bestPostBalance ??
                  trial0.preBalance ??
                  cycOut.bestPreBalance,
              );
              if (postBal === null || postBal > preBal) return null;
              return {
                decoded: {
                  status: "success",
                  bestAmount: expectedSeedAmount,
                  gasUsed: 0n,
                  preBalance: preBal,
                  postBalance: postBal,
                  trialsRun,
                  seedStatus: "success",
                  fineProbes,
                  xVertex,
                },
                trialFacts,
              };
            }

            // Positive bestGrossProfit > 0n
            const bestAmount = parseUnsignedBigInt(cycOut.bestAmountHex);
            if (bestAmount === null || bestAmount <= 0n || bestAmount > MAX_PARAMETRIC_U128) {
              return null;
            }
            const bestTrial = cycOut.trials.find(
              (t) =>
                t.notRun !== true &&
                t.status === "0x1" &&
                parseUnsignedBigInt(t.amountHex) === bestAmount,
            );
            if (!bestTrial) return null;
            const bestGasUsed = parseUnsignedBigInt(cycOut.bestGasUsed ?? bestTrial?.gasUsed);
            if (bestGasUsed === null || bestGasUsed <= 0n || bestGasUsed > TX_GAS) return null;
            const bestPreRefund =
              bestTrial?.preRefundInnerGasUsed !== undefined
                ? parseUnsignedBigInt(bestTrial.preRefundInnerGasUsed)
                : null;
            const preBal = parseUnsignedBigInt(cycOut.bestPreBalance ?? bestTrial?.preBalance);
            if (preBal === null) return null;
            let postBal: bigint;
            const rawPost = cycOut.bestPostBalance ?? bestTrial?.postBalance;
            if (rawPost !== undefined) {
              const parsedPost = parseUnsignedBigInt(rawPost);
              if (parsedPost === null || parsedPost < preBal || parsedPost - preBal !== bestGross) {
                return null;
              }
              postBal = parsedPost;
            } else {
              postBal = preBal + bestGross;
            }

            let seedStatus: DecodedSolverParametricOutcome["seedStatus"] = "success";
            let seedRevertMeta: SeedRevertEvidenceMeta | undefined;
            if (trial0?.status === "0x0") {
              if (typeof trial0.returnData !== "string" || !HEX_DATA_RE.test(trial0.returnData)) {
                return null;
              }
              const trial0Gas = parseUnsignedBigInt(trial0.gasUsed);
              if (trial0Gas === null || trial0Gas > TX_GAS) return null;
              seedStatus = "revert";
              seedRevertMeta = { returnData: trial0.returnData, gasUsed: trial0Gas };
            }

            const decodedGasUsed =
              bestPreRefund !== null && bestPreRefund > 0n ? bestPreRefund : bestGasUsed;
            return {
              decoded: {
                status: "success",
                bestAmount,
                gasUsed: decodedGasUsed,
                preBalance: preBal,
                postBalance: postBal,
                trialsRun,
                seedStatus,
                fineProbes,
                xVertex,
              },
              ...(seedRevertMeta ? { seedRevertMeta } : {}),
              trialFacts,
            };
          };

          if (signal.aborted) {
            throw new StateCallAbortedError("final simulation signal aborted", "signal");
          }
          const initialRemainMs = Math.trunc(deadlineAtMs - Date.now());
          if (initialRemainMs <= 0) {
            throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
          }

          const initialTwoStage: MdbxR3aTwoStageConfig = {
            enabled: true,
            wethAddress: wethAddressLower,
            minNetProfitWei: minNetProfitWeiHex,
            fineTopK: 3,
            fineCount: resolveFineCount(shadowEligibleIndices),
          };
          const initialCycles: MdbxWireR3aCycleInput[] = shadowEligibleIndices.map((rIdx) => {
            const prep = preparedCycles[rIdx]!;
            const maxAmtHex = clampMaxAmountHex(prep.req.maxAmountIn);
            return {
              id: `r3a-2s-c${rIdx}`,
              profitToken: prep.req.profitToken,
              executor: this.executor,
              owner: this.owner,
              patchOffsets16: [...prep.template!.patchOffsets16],
              templateCalldataHex: bytesToHex(prep.template!.templateCalldata),
              amountsHex: prep.sortedAmounts.map(hex),
              ...(maxAmtHex !== undefined ? { maxAmountIn: maxAmtHex } : {}),
              gasLimit: Number(SOLVER_BATCH_ITEM_GAS_CAP),
              gasPrice: localR3aTargetEnv!.baseFeePerGas,
            };
          });

          const r3aHotThreads = resolveMdbxHotThreads();
          const r3aRes = await this.#raceMdbxPromise(
            activeMdbxBridge.tryExecuteR3aBatch({
              chainId: 1,
              parentNumber: header.number,
              parentHash: header.hash,
              targetEnv: localR3aTargetEnv,
              requiredCodeBundleIds: mdbxRequiredBundles,
              stateOverrides: mdbxR3aStateOverrides,
              cycles: initialCycles,
              twoStage: initialTwoStage,
              maxThreads: r3aHotThreads,
              deadlineMsFromNow: Math.max(1, initialRemainMs),
              signal,
            }),
            signal,
            deadlineAtMs,
            "final simulation signal aborted",
            "final simulation deadline aborted",
          );
          if (r3aRes.kind === "executed") {
            totalLocalExecMs += r3aRes.execMs;
            totalL2MdbxReads += r3aRes.l2MdbxReads;
          }

          if (r3aRes.kind !== "executed" || r3aRes.cycles.length !== shadowEligibleIndices.length) {
            metricBatchFallbacks++;
            remainingBatchQueue.push(...shadowEligibleIndices);
            localFallbackCycles += shadowEligibleIndices.length;
          } else {
            const localDecodedEntries: Array<{
              readonly rIdx: number;
              readonly prep: PreparedCycle;
              decoded: DecodedSolverParametricOutcome;
              readonly seedRevertMeta?: SeedRevertEvidenceMeta;
              trialFacts: ParametricCycleSimulationTrialFact[];
            }> = [];

            for (let i = 0; i < shadowEligibleIndices.length; i++) {
              const rIdx = shadowEligibleIndices[i]!;
              const prep = preparedCycles[rIdx]!;
              const cycOut = r3aRes.cycles[i]!;
              const mapped = decodeMdbxTwoStageCycle(cycOut, prep.seedAmount, prep.sortedAmounts, "coarse");
              if (!mapped) {
                localFallbackCycles++;
                remainingBatchQueue.push(rIdx);
                continue;
              }
              localDecodedEntries.push({
                rIdx,
                prep,
                decoded: mapped.decoded,
                ...(mapped.seedRevertMeta ? { seedRevertMeta: mapped.seedRevertMeta } : {}),
                trialFacts: [...mapped.trialFacts],
              });
            }

            // Whale > 64 WETH on-demand 2nd bounded probe inside credit/flash limit.
            const whaleTargets: Array<{
              readonly entryIdx: number;
              readonly effCap: bigint;
              readonly whaleGrid: readonly bigint[];
            }> = [];
            for (let i = 0; i < localDecodedEntries.length; i++) {
              const entry = localDecodedEntries[i]!;
              const whale = buildWhaleExtrapolationGrid(
                entry.prep.req.coarsePlans[0]?.root.tokenIn ?? entry.prep.req.profitToken,
                entry.prep.sortedAmounts,
                entry.prep.req.maxAmountIn,
                entry.decoded,
              );
              if (!whale) continue;
              whaleTargets.push({ entryIdx: i, effCap: whale.effCap, whaleGrid: whale.whaleGrid });
            }

            const failedWhaleEntryIndices = new Set<number>();
            if (whaleTargets.length > 0) {
              if (signal.aborted) {
                throw new StateCallAbortedError("final simulation signal aborted", "signal");
              }
              const whaleRemainMs = Math.trunc(deadlineAtMs - Date.now());
              if (whaleRemainMs <= 0) {
                throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
              }
              const whaleCycles: MdbxWireR3aCycleInput[] = whaleTargets.map(
                ({ entryIdx, effCap, whaleGrid }) => {
                  const entry = localDecodedEntries[entryIdx]!;
                  return {
                    id: `r3a-2s-whale-c${entry.rIdx}`,
                    profitToken: entry.prep.req.profitToken,
                    executor: this.executor,
                    owner: this.owner,
                    patchOffsets16: [...entry.prep.template!.patchOffsets16],
                    templateCalldataHex: bytesToHex(entry.prep.template!.templateCalldata),
                    amountsHex: whaleGrid.map(hex),
                    maxAmountIn: hex(effCap),
                    gasLimit: Number(SOLVER_BATCH_ITEM_GAS_CAP),
                    gasPrice: localR3aTargetEnv!.baseFeePerGas,
                  };
                },
              );
              const whaleTwoStage: MdbxR3aTwoStageConfig = {
                enabled: true,
                wethAddress: wethAddressLower,
                minNetProfitWei: minNetProfitWeiHex,
                fineTopK: 3,
                fineCount: resolveFineCount(
                  whaleTargets.map((w) => localDecodedEntries[w.entryIdx]!.rIdx),
                ),
              };
              const whaleRes = await this.#raceMdbxPromise(
                activeMdbxBridge.tryExecuteR3aBatch({
                  chainId: 1,
                  parentNumber: header.number,
                  parentHash: header.hash,
                  targetEnv: localR3aTargetEnv,
                  requiredCodeBundleIds: mdbxRequiredBundles,
                  stateOverrides: mdbxR3aStateOverrides,
                  cycles: whaleCycles,
                  twoStage: whaleTwoStage,
                  maxThreads: r3aHotThreads,
                  deadlineMsFromNow: Math.max(1, whaleRemainMs),
                  signal,
                }),
                signal,
                deadlineAtMs,
                "final simulation signal aborted",
                "final simulation deadline aborted",
              );
              if (whaleRes.kind === "executed") {
                totalLocalExecMs += whaleRes.execMs;
                totalL2MdbxReads += whaleRes.l2MdbxReads;
              }

              if (whaleRes.kind === "executed" && whaleRes.cycles.length === whaleTargets.length) {
                for (let wIdx = 0; wIdx < whaleTargets.length; wIdx++) {
                  const { entryIdx, whaleGrid } = whaleTargets[wIdx]!;
                  const entry = localDecodedEntries[entryIdx]!;
                  const mappedWhale = decodeMdbxTwoStageCycle(
                    whaleRes.cycles[wIdx]!,
                    whaleGrid[0]!,
                    whaleGrid,
                    "whale",
                  );
                  if (!mappedWhale) {
                    localFallbackCycles++;
                    remainingBatchQueue.push(entry.rIdx);
                    failedWhaleEntryIndices.add(entryIdx);
                    continue;
                  }
                  entry.decoded = mergeWhaleParametricOutcome(entry.decoded, mappedWhale.decoded);
                  entry.trialFacts.push(...mappedWhale.trialFacts);
                }
              } else {
                for (const { entryIdx } of whaleTargets) {
                  const entry = localDecodedEntries[entryIdx]!;
                  localFallbackCycles++;
                  remainingBatchQueue.push(entry.rIdx);
                  failedWhaleEntryIndices.add(entryIdx);
                }
              }
            }

            const resolvedLocalCandidates: ResolvedParametricCycleCandidate[] = [];
            let topWinner: ResolvedParametricCycleCandidate | undefined;
            for (let i = 0; i < localDecodedEntries.length; i++) {
              if (failedWhaleEntryIndices.has(i)) continue;
              const entry = localDecodedEntries[i]!;
              const resolved = resolveDecodedCycleCandidate(
                entry.rIdx,
                entry.decoded,
                entry.seedRevertMeta,
                entry.trialFacts,
              );
              if (!resolved) {
                localFallbackCycles++;
                runtimeFallbackQueue.push(entry.rIdx);
                continue;
              }
              resolvedLocalCandidates.push(resolved);
              if (
                resolved.grossProfit > 0n &&
                resolved.saved &&
                (!topWinner || resolved.grossProfit > topWinner.grossProfit)
              ) {
                topWinner = resolved;
              }
            }

            // Top-1 winning cycle standalone direct tx gas verification via MDBX (real EOA owner, 0 HTTP RPCs).
            const passesPhysicalGasFloor = (() => {
              if (!topWinner?.saved) return false;
              const bf = BigInt(localR3aTargetEnv.baseFeePerGas);
              if (bf <= 0n || topWinner.prep.req.profitToken.toLowerCase() !== WETH_ADDR_LOWER) {
                return true;
              }
              const innerFloor =
                topWinner.decoded.gasUsed > 10_000n ? topWinner.decoded.gasUsed - 10_000n : 0n;
              const minPossibleBilledGas = ((21_000n + innerFloor) * 4n) / 5n;
              return topWinner.grossProfit >= minPossibleBilledGas * bf;
            })();
            if (topWinner?.saved && passesPhysicalGasFloor) {
              if (signal.aborted) {
                throw new StateCallAbortedError("final simulation signal aborted", "signal");
              }
              const gasRemainMs = Math.trunc(deadlineAtMs - Date.now());
              if (gasRemainMs <= 0) {
                throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
              }
              const gasRes = await this.#raceMdbxPromise(
                activeMdbxBridge.tryExecuteR2Envelopes({
                  chainId: 1,
                  parentNumber: header.number,
                  parentHash: header.hash,
                  targetEnv: localR3aTargetEnv,
                  requiredCodeBundleIds: mdbxRequiredBundles,
                  sharedStateOverrides: mdbxStandaloneStateOverrides,
                  envelopes: [
                    {
                      id: `r3a-standalone-gas-c${topWinner.rIdx}`,
                      stateOverrides: [],
                      calls: [
                        {
                          from: this.owner,
                          to: this.executor,
                          data: topWinner.saved.calldata,
                          value: "0x0",
                          gasLimit: Number(TX_GAS),
                          gasPrice: localR3aTargetEnv.baseFeePerGas,
                        },
                      ],
                    },
                  ],
                  maxThreads: 1,
                  deadlineMsFromNow: Math.max(1, gasRemainMs),
                  signal,
                }),
                signal,
                deadlineAtMs,
                "final simulation signal aborted",
                "final simulation deadline aborted",
              );
              if (gasRes.kind === "executed") {
                totalLocalExecMs += gasRes.execMs;
                totalL2MdbxReads += gasRes.l2MdbxReads;
              }
              const gasCall =
                gasRes.kind === "executed" &&
                gasRes.outcomes.length === 1 &&
                gasRes.outcomes[0]?.ok &&
                !gasRes.outcomes[0].timedOut &&
                !gasRes.outcomes[0].evmError &&
                gasRes.outcomes[0].calls.length === 1
                  ? gasRes.outcomes[0].calls[0]
                  : undefined;
              if (gasCall && gasCall.status === "0x1") {
                const parsedGas = parseUnsignedBigInt(gasCall.gasUsed);
                if (parsedGas !== null && parsedGas > 0n && parsedGas <= TX_GAS) {
                  topWinner.measuredGasUsed = parsedGas;
                  if (gasCall.preRefundInnerGasUsed !== undefined) {
                    const parsedPre = parseUnsignedBigInt(gasCall.preRefundInnerGasUsed);
                    if (parsedPre !== null && parsedPre > 0n) {
                      topWinner.preRefundInnerGasUsed = parsedPre;
                    }
                  }
                  topWinner.standaloneTxGasMeasured = true;
                }
              }
            }

            for (const cand of resolvedLocalCandidates) {
              commitResolvedCycleCandidate(cand);
              localHitCycles++;
            }
          }

          batchQueue.splice(0, batchQueue.length, ...nonLocalBatchIndices, ...remainingBatchQueue);
          localRunnerEligibleIndices = remainingBatchQueue;
          metricLocalHitCycles += localHitCycles;
          metricLocalFallbackCycles += localFallbackCycles;
          metricLocalExecMs += totalLocalExecMs;
          metricL2MdbxReads += totalL2MdbxReads;
        } finally {
          releaseP0Mdbx?.();
        }
      }
    }

    // Module C1 ("on" mode): Unified `SolverBatchProbe` (`0xba7c2000`) in-process local R3a execution.
    // Runs 1 independent 1-call `0xba7c2000` envelope per cycle in parallel across 3 threads with
    // `skipWitness: true` (0 `ProbeWitnessLru` evictions, byte-for-byte identical to remote `SolverBatchProbe`),
    // performs on-demand bounded 2nd probe for whale caps (> 80 WETH on rising curves), and verifies exact
    // standalone tx gas once on the single highest-profit winner.
    if (
      canUseLocalR3a &&
      activeLocalRunner?.r3aMode === "on" &&
      localR3aTargetEnv &&
      localProbeStateOverrides &&
      localStandaloneStateOverrides &&
      localRunnerEligibleIndices.length > 0
    ) {
      if (signal.aborted) throw new StateCallAbortedError("final simulation signal aborted", "signal");
      if (Date.now() >= deadlineAtMs) throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
      const releaseP0Local = activeLocalRunner.enterPriorityWork("p0");
      try {
        const eligibleSet = new Set<number>(localRunnerEligibleIndices);
        const nonLocalBatchIndices = batchQueue.filter((rIdx) => !eligibleSet.has(rIdx));
        const remainingBatchQueue: number[] = [];
        let localHitCycles = 0;
        let localMissCycles = 0;
        let localFallbackCycles = 0;
        let totalLocalExecMs = 0;

        const probeEnvelopes: LocalR2Envelope[] = localRunnerEligibleIndices.map((rIdx) => {
          const prep = preparedCycles[rIdx]!;
          return {
            id: `r3a-probe-c${rIdx}`,
            stateOverrides: [],
            calls: [
              {
                from: this.owner,
                to: this.owner,
                data:
                  prep.singleProbeCalldataHex ??
                  encodeSolverParametricBatchCalldata([prep.item!], SOLVER_BATCH_ITEM_GAS_CAP),
                value: "0x0",
                gasLimit: Number(TX_GAS),
                gasPrice: localR3aTargetEnv!.baseFeePerGas,
              },
            ],
          };
        });

        const probeRes = await activeLocalRunner.runEnvelopes({
          header,
          targetEnv: localR3aTargetEnv,
          requiredCodeBundleIds: requiredR3aBundleIds,
          sharedStateOverrides: localProbeStateOverrides,
          envelopes: probeEnvelopes,
          signal,
          deadlineAtMs,
          skipWitness: true,
        });
        totalLocalExecMs += probeRes.execMs;

        if (probeRes.kind !== "executed" || probeRes.outcomes.length !== localRunnerEligibleIndices.length) {
          remainingBatchQueue.push(...localRunnerEligibleIndices);
          localFallbackCycles += localRunnerEligibleIndices.length;
        } else {
          const localDecodedEntries: Array<{
            readonly rIdx: number;
            readonly prep: PreparedCycle;
            decoded: DecodedSolverParametricOutcome;
          }> = [];

          for (let i = 0; i < localRunnerEligibleIndices.length; i++) {
            const rIdx = localRunnerEligibleIndices[i]!;
            const prep = preparedCycles[rIdx]!;
            const envOut = probeRes.outcomes[i]!;
            if (
              !envOut.ok ||
              envOut.timedOut ||
              envOut.cacheMiss ||
              envOut.evmError ||
              envOut.calls.length !== 1 ||
              envOut.calls[0]!.status !== "0x1"
            ) {
              if (envOut.cacheMiss) localMissCycles++;
              localFallbackCycles++;
              remainingBatchQueue.push(rIdx);
              continue;
            }
            const decodeStart = performance.now();
            let decodedList: DecodedSolverParametricOutcome[];
            try {
              decodedList = decodeSolverParametricBatchReturnData(envOut.calls[0]!.returnData, 1);
            } catch {
              metricDecodeMs += performance.now() - decodeStart;
              localFallbackCycles++;
              remainingBatchQueue.push(rIdx);
              continue;
            }
            metricDecodeMs += performance.now() - decodeStart;
            if (decodedList.length !== 1 || decodedList[0]!.status === "observer-failed") {
              localFallbackCycles++;
              remainingBatchQueue.push(rIdx);
              continue;
            }
            localDecodedEntries.push({ rIdx, prep, decoded: decodedList[0]! });
          }

          // Whale > 64 WETH on-demand 2nd bounded probe inside credit/flash limit.
          const whaleTargets: Array<{
            readonly entryIdx: number;
            readonly whaleItem: CompiledSolverParametricItem;
          }> = [];
          for (let i = 0; i < localDecodedEntries.length; i++) {
            const entry = localDecodedEntries[i]!;
            const whale = buildWhaleExtrapolationGrid(
              entry.prep.req.coarsePlans[0]?.root.tokenIn ?? entry.prep.req.profitToken,
              entry.prep.sortedAmounts,
              entry.prep.req.maxAmountIn,
              entry.decoded,
            );
            if (!whale) continue;
            const whaleItem = buildSolverParametricItem({
              profitToken: entry.prep.req.profitToken,
              maxAmountIn: whale.effCap,
              patchOffsets16: entry.prep.template!.patchOffsets16,
              coarseAmounts: whale.whaleGrid,
              fineCount: entry.prep.req.fineCount ?? 4,
              templateCalldataHex: bytesToHex(entry.prep.template!.templateCalldata),
            });
            if (whaleItem) {
              whaleTargets.push({ entryIdx: i, whaleItem });
            }
          }

          const failedWhaleEntryIndices = new Set<number>();
          if (whaleTargets.length > 0) {
            const whaleEnvelopes: LocalR2Envelope[] = whaleTargets.map(({ entryIdx, whaleItem }) => {
              const entry = localDecodedEntries[entryIdx]!;
              return {
                id: `r3a-whale-c${entry.rIdx}`,
                stateOverrides: [],
                calls: [
                  {
                    from: this.owner,
                    to: this.owner,
                    data: encodeSolverParametricBatchCalldata([whaleItem], SOLVER_BATCH_ITEM_GAS_CAP),
                    value: "0x0",
                    gasLimit: Number(TX_GAS),
                    gasPrice: localR3aTargetEnv!.baseFeePerGas,
                  },
                ],
              };
            });
            const whaleRes = await activeLocalRunner.runEnvelopes({
              header,
              targetEnv: localR3aTargetEnv,
              requiredCodeBundleIds: requiredR3aBundleIds,
              sharedStateOverrides: localProbeStateOverrides,
              envelopes: whaleEnvelopes,
              signal,
              deadlineAtMs,
              skipWitness: true,
            });
            totalLocalExecMs += whaleRes.execMs;

            if (whaleRes.kind === "executed" && whaleRes.outcomes.length === whaleTargets.length) {
              for (let wIdx = 0; wIdx < whaleTargets.length; wIdx++) {
                const { entryIdx } = whaleTargets[wIdx]!;
                const entry = localDecodedEntries[entryIdx]!;
                const envOut = whaleRes.outcomes[wIdx]!;
                if (
                  !envOut.ok ||
                  envOut.timedOut ||
                  envOut.cacheMiss ||
                  envOut.evmError ||
                  envOut.calls.length !== 1 ||
                  envOut.calls[0]!.status !== "0x1"
                ) {
                  if (envOut.cacheMiss) localMissCycles++;
                  localFallbackCycles++;
                  remainingBatchQueue.push(entry.rIdx);
                  failedWhaleEntryIndices.add(entryIdx);
                  continue;
                }
                const decodeStart = performance.now();
                let decodedWhale: DecodedSolverParametricOutcome[];
                try {
                  decodedWhale = decodeSolverParametricBatchReturnData(envOut.calls[0]!.returnData, 1);
                } catch {
                  metricDecodeMs += performance.now() - decodeStart;
                  localFallbackCycles++;
                  remainingBatchQueue.push(entry.rIdx);
                  failedWhaleEntryIndices.add(entryIdx);
                  continue;
                }
                metricDecodeMs += performance.now() - decodeStart;
                if (decodedWhale.length !== 1 || decodedWhale[0]!.status === "observer-failed") {
                  localFallbackCycles++;
                  remainingBatchQueue.push(entry.rIdx);
                  failedWhaleEntryIndices.add(entryIdx);
                  continue;
                }
                entry.decoded = mergeWhaleParametricOutcome(entry.decoded, decodedWhale[0]!);
              }
            } else {
              for (const { entryIdx } of whaleTargets) {
                const entry = localDecodedEntries[entryIdx]!;
                localFallbackCycles++;
                remainingBatchQueue.push(entry.rIdx);
                failedWhaleEntryIndices.add(entryIdx);
              }
            }
          }

          const resolvedLocalCandidates: ResolvedParametricCycleCandidate[] = [];
          let topWinner: ResolvedParametricCycleCandidate | undefined;
          for (let i = 0; i < localDecodedEntries.length; i++) {
            if (failedWhaleEntryIndices.has(i)) continue;
            const entry = localDecodedEntries[i]!;
            const resolved = resolveDecodedCycleCandidate(entry.rIdx, entry.decoded);
            if (!resolved) {
              localFallbackCycles++;
              runtimeFallbackQueue.push(entry.rIdx);
              continue;
            }
            resolvedLocalCandidates.push(resolved);
            if (
              resolved.grossProfit > 0n &&
              resolved.saved &&
              (!topWinner || resolved.grossProfit > topWinner.grossProfit)
            ) {
              topWinner = resolved;
            }
          }

          // Top-1 winning cycle standalone direct tx gas verification (real EOA owner, 0ms on unprofitable/dust frames).
          // Under EIP-3529 (refund <= 1/5 of gas used), post-refund standalone tx gas is strictly >= floor(((21000 + innerGas) * 4) / 5).
          // For WETH profitToken with positive baseFee, any grossProfit strictly below that mathematical physical baseFee floor
          // can never achieve positive net profit — skip the 2nd serial N-API round-trip with 0 false negatives.
          const passesPhysicalGasFloor = (() => {
            if (!topWinner?.saved) return false;
            const bf = BigInt(localR3aTargetEnv.baseFeePerGas);
            if (bf <= 0n || topWinner.prep.req.profitToken.toLowerCase() !== WETH_ADDR_LOWER) {
              return true;
            }
            const innerFloor =
              topWinner.decoded.gasUsed > 10_000n ? topWinner.decoded.gasUsed - 10_000n : 0n;
            const minPossibleBilledGas = ((21_000n + innerFloor) * 4n) / 5n;
            return topWinner.grossProfit >= minPossibleBilledGas * bf;
          })();
          if (topWinner?.saved && passesPhysicalGasFloor) {
            const gasRes = await activeLocalRunner.runEnvelopes({
              header,
              targetEnv: localR3aTargetEnv,
              requiredCodeBundleIds: botvmBundleId ? [botvmBundleId] : [],
              sharedStateOverrides: localStandaloneStateOverrides,
              envelopes: [
                {
                  id: `r3a-standalone-gas-c${topWinner.rIdx}`,
                  stateOverrides: [],
                  calls: [
                    {
                      from: this.owner,
                      to: this.executor,
                      data: topWinner.saved.calldata,
                      value: "0x0",
                      gasLimit: Number(TX_GAS),
                      gasPrice: localR3aTargetEnv.baseFeePerGas,
                    },
                  ],
                },
              ],
              signal,
              deadlineAtMs,
              skipWitness: true,
            });
            totalLocalExecMs += gasRes.execMs;
            const gasCall = gasRes.kind === "executed" && gasRes.outcomes[0]?.ok
              ? gasRes.outcomes[0].calls[0]
              : undefined;
            if (gasCall && gasCall.status === "0x1") {
              topWinner.measuredGasUsed = BigInt(gasCall.gasUsed);
              if (gasCall.preRefundInnerGasUsed !== undefined) {
                topWinner.preRefundInnerGasUsed = BigInt(gasCall.preRefundInnerGasUsed);
              }
              topWinner.standaloneTxGasMeasured = true;
            }
          }

          for (const cand of resolvedLocalCandidates) {
            commitResolvedCycleCandidate(cand);
            localHitCycles++;
          }
        }

        batchQueue.splice(0, batchQueue.length, ...nonLocalBatchIndices, ...remainingBatchQueue);
        metricLocalHitCycles += localHitCycles;
        metricLocalMissCycles += localMissCycles;
        metricLocalFallbackCycles += localFallbackCycles;
        metricLocalExecMs += totalLocalExecMs;
        activeLocalRunner.recordR3aLocalStats({
          hitCycles: localHitCycles,
          missCycles: localMissCycles,
          fallbackCycles: localFallbackCycles,
          execMs: totalLocalExecMs,
        });
      } finally {
        releaseP0Local();
      }
    }

    const runFallbackIndices = async (
      indices: readonly number[],
      execContext: Context = context,
      fallbackMode: "upfront_fallback" | "runtime_fallback" = "upfront_fallback",
    ): Promise<void> => {
      if (indices.length === 0) return;
      if (execContext.signal.aborted) {
        throw new StateCallAbortedError("final simulation signal aborted", "signal");
      }
      if (Date.now() >= execContext.deadlineAtMs) {
        throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
      }
      const releaseP0Fb = activeLocalRunner?.enterPriorityWork("p0");
      try {
      const fbStart = performance.now();
      let fbMaxRpc = 0;
      const fbContext: Context = {
        ...execContext,
        onSimulationTiming: (timing) => {
          reportPhase(execContext, timing);
          if (timing.phase === "rpc") {
            metricRpcCount++;
            metricRpcMaxMs = Math.max(metricRpcMaxMs, timing.wallMs);
            fbMaxRpc = Math.max(fbMaxRpc, timing.wallMs);
          }
        },
      };
      await Promise.all(
        indices.map(async (rIdx) => {
          if (execContext.signal.aborted) {
            throw new StateCallAbortedError("final simulation signal aborted", "signal");
          }
          if (Date.now() >= execContext.deadlineAtMs) {
            throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
          }
          const prep = preparedCycles[rIdx]!;
          const fallbackAmounts: bigint[] = [];
          const unmaterializedAmounts: bigint[] = [];
          for (const amt of prep.sortedAmounts) {
            if (execContext.signal.aborted) {
              throw new StateCallAbortedError("final simulation signal aborted", "signal");
            }
            if (Date.now() >= execContext.deadlineAtMs) {
              throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
            }
            if (!prep.coarseByAmount.has(amt)) {
              const mat = prep.req.materializePlanAtAmount(amt);
              if (mat) {
                const compiled = compilePlanEntry(mat.plan);
                prep.coarseByAmount.set(amt, {
                  ...compiled,
                  ...(mat.meta !== undefined ? { meta: mat.meta } : {}),
                });
              }
            }
            if (prep.coarseByAmount.has(amt)) {
              fallbackAmounts.push(amt);
            } else {
              unmaterializedAmounts.push(amt);
            }
          }
          const orderedPlans = fallbackAmounts.map((a) => prep.coarseByAmount.get(a)!.plan);
          const coarseResults = await this.simulateBatch(orderedPlans, fbContext);
          const trialFacts: ParametricCycleSimulationTrialFact[] = [];
          for (let i = 0; i < fallbackAmounts.length; i++) {
            const r = coarseResults[i]!;
            const executedNonRevert =
              r.success || (!r.failure && !r.revertReason && r.preProfitTokenBalance !== undefined);
            trialFacts.push(
              executedNonRevert
                ? {
                    amountInRaw: fallbackAmounts[i]!,
                    status: "ok",
                    grossProfitRaw: r.grossProfit,
                    gasUsed: r.gasUsed,
                    phase: "coarse",
                  }
                : {
                    amountInRaw: fallbackAmounts[i]!,
                    status: "revert",
                    gasUsed: r.gasUsed,
                    phase: "coarse",
                    reason: r.revertReason ?? (r.failure?.code !== undefined ? String(r.failure.code) : "revert"),
                  },
            );
          }
          for (const amt of unmaterializedAmounts) {
            trialFacts.push({
              amountInRaw: amt,
              status: "not_run",
              phase: "coarse",
              reason: "materialize_failed",
            });
          }
          let bestIdx = 0;
          let bestProfit = 0n;
          for (let i = 0; i < coarseResults.length; i++) {
            const res = coarseResults[i]!;
            const prof = res.success && res.grossProfit > 0n ? res.grossProfit : 0n;
            if (prof > bestProfit) {
              bestProfit = prof;
              bestIdx = i;
            }
          }
          let bestAmount = fallbackAmounts[bestIdx]!;
          let bestEntry = prep.coarseByAmount.get(bestAmount)!;
          let bestResult = coarseResults[bestIdx]!;
          const seedRes = coarseResults[0];
          const seedRevertResult =
            seedRes && !seedRes.success && seedRes.failure?.code === "TRANSACTION_REVERTED"
              ? seedRes
              : undefined;
          let trialsRun = coarseResults.length;
          let fineProbes: readonly bigint[] = [];

          const fineCount = prep.req.fineCount ?? 4;
          if (
            bestProfit > 0n &&
            fineCount > 0 &&
            fallbackAmounts.length >= 1 &&
            !execContext.signal.aborted &&
            Date.now() < execContext.deadlineAtMs
          ) {
            const lower = bestIdx > 0 ? fallbackAmounts[bestIdx - 1]! : bestAmount / 3n;
            const rawUpper =
              bestIdx + 1 < fallbackAmounts.length ? fallbackAmounts[bestIdx + 1]! : bestAmount * 3n;
            const upper =
              prep.req.maxAmountIn && prep.req.maxAmountIn > 0n && rawUpper > prep.req.maxAmountIn
                ? prep.req.maxAmountIn
                : rawUpper;
            const ref = selectRefinementBatch({
              curLo: lower,
              curHi: upper,
              curBest: bestAmount,
              count: fineCount,
              evaluated: new Set(fallbackAmounts),
              samples: fallbackAmounts.map((amount, idx) => ({
                amount,
                profit: coarseResults[idx]!.success ? coarseResults[idx]!.grossProfit : 0n,
              })),
            });
            const fineEntries: Array<{
              readonly amount: bigint;
              readonly plan: ResolvedPlan;
              readonly meta?: TMeta;
            }> = [];
            for (const p of ref.points) {
              if (execContext.signal.aborted || Date.now() >= execContext.deadlineAtMs) break;
              const mat = prep.req.materializePlanAtAmount(p);
              if (mat) fineEntries.push({ amount: p, plan: mat.plan, ...(mat.meta !== undefined ? { meta: mat.meta } : {}) });
            }
            fineProbes = fineEntries.map((e) => e.amount);
            if (fineEntries.length > 0 && !execContext.signal.aborted && Date.now() < execContext.deadlineAtMs) {
              const fineResults = await this.simulateBatch(
                fineEntries.map((e) => e.plan),
                fbContext,
              );
              trialsRun += fineResults.length;
              for (let k = 0; k < fineResults.length; k++) {
                const fRes = fineResults[k]!;
                const executedNonRevert =
                  fRes.success ||
                  (!fRes.failure && !fRes.revertReason && fRes.preProfitTokenBalance !== undefined);
                trialFacts.push(
                  executedNonRevert
                    ? {
                        amountInRaw: fineEntries[k]!.amount,
                        status: "ok",
                        grossProfitRaw: fRes.grossProfit,
                        gasUsed: fRes.gasUsed,
                        phase: "fine",
                      }
                    : {
                        amountInRaw: fineEntries[k]!.amount,
                        status: "revert",
                        gasUsed: fRes.gasUsed,
                        phase: "fine",
                        reason: fRes.revertReason ?? (fRes.failure?.code !== undefined ? String(fRes.failure.code) : "revert"),
                      },
                );
                const prof = fRes.success && fRes.grossProfit > 0n ? fRes.grossProfit : 0n;
                if (prof > bestProfit) {
                  bestProfit = prof;
                  bestAmount = fineEntries[k]!.amount;
                  const compiled = compilePlanEntry(fineEntries[k]!.plan);
                  bestEntry = {
                    ...compiled,
                    ...(fineEntries[k]!.meta !== undefined ? { meta: fineEntries[k]!.meta } : {}),
                  };
                  bestResult = fRes;
                }
              }
            }
          }

          outcomes[rIdx] = {
            bestAmount,
            bestPlan: bestEntry.plan,
            ...(bestEntry.meta !== undefined ? { bestMeta: bestEntry.meta } : {}),
            bestResult,
            seedAmount: prep.seedAmount,
            ...(seedRevertResult ? { seedRevertResult } : {}),
            trialsRun,
            fineProbes,
            xVertex: null,
            trialFacts,
            executionMode: fallbackMode,
          };
        }),
      );
      if (fbMaxRpc > 0) {
        metricRpcWaves++;
        metricRpcCriticalPathMs += performance.now() - fbStart;
      }
      } finally {
        releaseP0Fb?.();
      }
    };

    const remoteWhaleItemsByRIdx = new Map<number, CompiledSolverParametricItem>();
    const remoteCompletedParametricIndices = new Set<number>();

    const runBatchWaves = async (waveSignal: AbortSignal = signal): Promise<void> => {
    if (batchQueue.length > 0) {
      const releaseP0Wave = activeLocalRunner?.enterPriorityWork("p0");
      try {
      const normalizedPrefix = normalizedTopPrefix;
      const prefixLen = topPrefixLen;
      const pendingWhaleFirstOut = new Map<number, DecodedSolverParametricOutcome>();
      // Each parametric cycle executes `coarseCount + fineCount` trials inside a single outer call.
      // When cycles carry >= 8 trials (e.g. mainnet 6 coarse + 4 fine = 10 trials, ~5–12M gas/cycle)
      // and the block gas limit supports >= 3 full 16.77M calls per envelope (e.g. 60M mainnet blocks),
      // run 1 heavy cycle per call across up to 3 calls/envelope so 1..3 cycles fit in strictly 1 RPC
      // and 4 cycles run in 1 parallel wave with zero serial Wave-2 retryTail.
      let maxTrialsPerCycle = 0;
      for (const rIdx of batchQueue) {
        const prep = preparedCycles[rIdx]!;
        const trials = prep.sortedAmounts.length + Math.max(0, prep.req.fineCount ?? 4);
        if (trials > maxTrialsPerCycle) maxTrialsPerCycle = trials;
      }
      const heavyParametric = maxTrialsPerCycle >= 8;
      const configuredCallsPerSim = heavyParametric
        ? Math.max(this.solverBatchCallsPerSim, 3)
        : this.solverBatchCallsPerSim;
      const { maxCallsPerSim, perCallGas } = computeBatchBudgetAfterPrefix(
        header.gasLimit,
        normalizedPrefix,
        configuredCallsPerSim,
      );

      let itemsPerCall =
        heavyParametric && maxCallsPerSim >= 3 ? 1 : this.solverBatchItemsPerCall;
      while (batchQueue.length > 0) {
        if (waveSignal.aborted) throw new StateCallAbortedError("final simulation signal aborted", "signal");
        if (Date.now() >= deadlineAtMs) throw new StateCallAbortedError("final simulation deadline aborted", "deadline");

        const waveIndices = batchQueue.splice(0, batchQueue.length);
        const envelopes = balanceParametricCallChunks(waveIndices, maxCallsPerSim, itemsPerCall);
        if (envelopes.length === 0) break;
        metricRpcWaves++;
        metricEnvelopes += envelopes.length;
        let maxActualChunk = 1;
        for (const env of envelopes) {
          metricCalls += env.length;
          for (const ch of env) {
            if (ch.length > maxActualChunk) maxActualChunk = ch.length;
          }
        }

        const firstPrep = preparedCycles[envelopes[0]![0]![0]!]!;
        const firstSeedEntry = firstPrep.coarseByAmount.get(firstPrep.seedAmount)!;
        const templateSaved = buildSavedForEntry(
          firstPrep.req.profitToken,
          firstSeedEntry.scriptBytes,
          firstSeedEntry.scriptHex,
        );
        const block = templateSaved.simulateParams[0].blockStateCalls[0];
        const envPrefix = normalizePrefixCalls(context.prefixCalls, block.blockOverrides.baseFeePerGas);
        const internalStateOverrides: Record<string, unknown> = {
          [this.owner]: {
            balance: hex(OWNER_GAS_BALANCE),
            code: this.solverBatchOwnerCode,
          },
          ...(this.executorRuntimeCode || batchDiagKey
            ? {
                [this.executor]: {
                  ...(this.executorRuntimeCode ? { code: this.executorRuntimeCode.code } : {}),
                  ...(batchDiagKey ? { stateDiff: { [HOP_DIAGNOSTIC_SLOT]: batchDiagKey } } : {}),
                },
              }
            : {}),
        };
        const stateOverrides: Record<string, unknown> = isNonEmptyStateDiffOverrides(context.extraStateDiffOverrides)
          ? mergeExternalStateDiffWithInternal(
              context.extraStateDiffOverrides,
              internalStateOverrides,
              [this.owner, this.executor, OBSERVER, OBSERVER_SENDER],
            )
          : internalStateOverrides;

        let waveMaxRpcMs = 0;
        const whaleFollowupIndices: number[] = [];
        const waveRetryTail: number[][] = await Promise.all(
          envelopes.map(async (callChunks) => {
            const batchCalls = callChunks.map((chunk) => ({
              from: this.owner,
              to: this.owner,
              data: encodeSolverParametricBatchCalldata(
                chunk.map((rIdx) =>
                  pendingWhaleFirstOut.has(rIdx)
                    ? remoteWhaleItemsByRIdx.get(rIdx)!
                    : preparedCycles[rIdx]!.item!,
                ),
                SOLVER_BATCH_ITEM_GAS_CAP,
              ),
              value: "0x0",
              gas: hex(perCallGas),
              gasPrice: block.blockOverrides.baseFeePerGas,
            }));
            const calls = prefixLen > 0 ? [...envPrefix, ...batchCalls] : batchCalls;
            const params = [
              {
                ...templateSaved.simulateParams[0],
                blockStateCalls: [{ ...block, stateOverrides, calls }],
              },
              templateSaved.simulateParams[1],
            ];
            const rpcStartedAt = performance.now();
            metricRpcCount++;
            const simBlock = await this.withRpc(
              { signal: waveSignal, deadlineAtMs },
              async (request) =>
                checkedBlock(
                  await request(1, "eth_simulateV1", params),
                  templateSaved.source.hash,
                  block.blockOverrides,
                  calls.length,
                ),
            );
            const rpcWallMs = performance.now() - rpcStartedAt;
            waveMaxRpcMs = Math.max(waveMaxRpcMs, rpcWallMs);
            metricRpcMaxMs = Math.max(metricRpcMaxMs, rpcWallMs);
            reportPhase(context, { phase: "rpc", wallMs: rpcWallMs });

            if (prefixLen > 0) {
              let prefixReverted = false;
              for (let p = 0; p < prefixLen; p++) {
                const pRec = record(simBlock.calls[p]);
                if (!pRec || (pRec.status !== "0x0" && pRec.status !== "0x1")) {
                  throw new Error("invalid final simulation prefix call result");
                }
                if (pRec.status !== "0x1") {
                  prefixReverted = true;
                  break;
                }
              }
              if (prefixReverted) {
                const cause = Object.assign(new Error("prefix call reverted in simulation"), {
                  kind: "revert",
                  code: "PREFIX_CALL_REVERTED",
                });
                for (const rIdx of callChunks.flat()) {
                  const prep = preparedCycles[rIdx]!;
                  const seedEntry = prep.coarseByAmount.get(prep.seedAmount)!;
                  const failRes: EthSimulateV1SimulationResult = {
                    ...codeEvidence,
                    success: false,
                    profitToken: prep.req.profitToken,
                    grossProfit: 0n,
                    gasUsed: 0n,
                    netProfit: 0n,
                    calldata: seedEntry.calldata,
                    scriptHex: seedEntry.scriptHex,
                    revertReason: "prefix_call_reverted",
                    failure: { kind: "revert", code: "PREFIX_CALL_REVERTED", cause },
                  };
                  outcomes[rIdx] = {
                    bestAmount: prep.seedAmount,
                    bestPlan: seedEntry.plan,
                    ...(seedEntry.meta !== undefined ? { bestMeta: seedEntry.meta } : {}),
                    bestResult: failRes,
                    seedAmount: prep.seedAmount,
                    trialsRun: 0,
                    fineProbes: [],
                    xVertex: null,
                  };
                }
                return [];
              }
            }

            const decodeStart = performance.now();
            const retryTail: number[] = [];
            for (let c = 0; c < callChunks.length; c++) {
              const chunk = callChunks[c]!;
              const main = parseCall(simBlock.calls[prefixLen + c], perCallGas);
              if (main.status !== "0x1") {
                for (const rIdx of chunk) runtimeFallbackQueue.push(rIdx);
                continue;
              }
              const decoded = decodeSolverParametricBatchReturnData(
                main.returnData as string,
                chunk.length,
              );
              for (let j = 0; j < decoded.length; j++) {
                const rIdx = chunk[j]!;
                const prep = preparedCycles[rIdx]!;
                let out = decoded[j]!;
                if (out.status === "observer-failed") {
                  pendingWhaleFirstOut.delete(rIdx);
                  runtimeFallbackQueue.push(rIdx);
                  continue;
                }
                if (pendingWhaleFirstOut.has(rIdx)) {
                  const firstOut = pendingWhaleFirstOut.get(rIdx)!;
                  pendingWhaleFirstOut.delete(rIdx);
                  out = mergeWhaleParametricOutcome(firstOut, out);
                } else if (!remoteWhaleItemsByRIdx.has(rIdx)) {
                  const whale = buildWhaleExtrapolationGrid(
                    prep.req.coarsePlans[0]?.root.tokenIn ?? prep.req.profitToken,
                    prep.sortedAmounts,
                    prep.req.maxAmountIn,
                    out,
                  );
                  if (whale) {
                    const whaleItem = buildSolverParametricItem({
                      profitToken: prep.req.profitToken,
                      maxAmountIn: whale.effCap,
                      patchOffsets16: prep.template!.patchOffsets16,
                      coarseAmounts: whale.whaleGrid,
                      fineCount: prep.req.fineCount ?? 4,
                      templateCalldataHex: bytesToHex(prep.template!.templateCalldata),
                    });
                    if (whaleItem) {
                      remoteWhaleItemsByRIdx.set(rIdx, whaleItem);
                      pendingWhaleFirstOut.set(rIdx, out);
                      whaleFollowupIndices.push(rIdx);
                      continue;
                    }
                  }
                }

                const resolved = resolveDecodedCycleCandidate(rIdx, out);
                if (!resolved) {
                  runtimeFallbackQueue.push(rIdx);
                  continue;
                }
                commitResolvedCycleCandidate(resolved);
                remoteCompletedParametricIndices.add(rIdx);
              }

              if (decoded.length === 0) {
                pendingWhaleFirstOut.delete(chunk[0]!);
                runtimeFallbackQueue.push(chunk[0]!);
                for (let j = 1; j < chunk.length; j++) retryTail.push(chunk[j]!);
              } else if (decoded.length < chunk.length) {
                for (let j = decoded.length; j < chunk.length; j++) retryTail.push(chunk[j]!);
              }
            }
            metricDecodeMs += performance.now() - decodeStart;
            return retryTail;
          }),
        );
        metricRpcCriticalPathMs += waveMaxRpcMs;

        const flatRetry = waveRetryTail.flat();
        if (flatRetry.length > 0) {
          metricRetryTailCount += flatRetry.length;
          itemsPerCall = Math.max(1, Math.floor(Math.min(itemsPerCall, maxActualChunk) / 2));
          batchQueue.push(...flatRetry);
        }
        if (whaleFollowupIndices.length > 0) {
          batchQueue.push(...whaleFollowupIndices);
        }
      }
      } finally {
        releaseP0Wave?.();
      }
    }
    };

    // Run upfront non-parametric fallback cycles concurrently with parametric batch waves
    // instead of serializing an extra RTT behind `batchQueue`. Link both branches to a shared
    // local AbortController so if either branch fails, the sibling cancels immediately and settles
    // before we propagate the first error (zero orphan RPC waves or post-failure refinement).
    const primaryRpcStart = performance.now();
    const critBeforePrimary = metricRpcCriticalPathMs;
    if (batchQueue.length > 0 && upfrontFallbackQueue.length > 0) {
      const parallelCtrl = new AbortController();
      const onParentAbort = () => parallelCtrl.abort(signal.reason);
      if (signal.aborted) {
        parallelCtrl.abort(signal.reason);
      } else {
        signal.addEventListener("abort", onParentAbort, { once: true });
      }
      let firstError: unknown;
      let hasFirstError = false;
      const recordAndAbortSibling = (err: unknown) => {
        if (!hasFirstError) {
          hasFirstError = true;
          firstError = err;
        }
        if (!parallelCtrl.signal.aborted) parallelCtrl.abort(err);
        throw err;
      };
      try {
        const parallelContext: Context = { ...context, signal: parallelCtrl.signal };
        await Promise.allSettled([
          runBatchWaves(parallelCtrl.signal).catch(recordAndAbortSibling),
          runFallbackIndices(upfrontFallbackQueue, parallelContext).catch(recordAndAbortSibling),
        ]);
        if (hasFirstError) throw firstError;
      } finally {
        signal.removeEventListener("abort", onParentAbort);
      }
    } else if (batchQueue.length > 0) {
      await runBatchWaves(signal);
    } else if (upfrontFallbackQueue.length > 0) {
      await runFallbackIndices(upfrontFallbackQueue, context);
    }
    // When both parametric and upfront fallback ran in parallel, cap critical path to actual wall time.
    if (upfrontFallbackQueue.length > 0 && metricEnvelopes > 0) {
      metricRpcCriticalPathMs = critBeforePrimary + (performance.now() - primaryRpcStart);
    }

    if (runtimeFallbackQueue.length > 0) {
      metricRuntimeFallbackCount = runtimeFallbackQueue.length;
      await runFallbackIndices(runtimeFallbackQueue, context, "runtime_fallback");
    }

    const finalOutcomes = outcomes.map((out) => {
      if (!out) throw new Error("missing parametric solver cycle outcome");
      return out;
    });

    // Full-fidelity "shadow" mode: Fire-and-forget independent single-flight verification running
    // the exact same `SolverBatchProbe` (`0xba7c2000`) calldata locally via `runEnvelopes({ skipWitness: true })`
    // and comparing `success`, `bestAmount`, `grossProfit`, `preProfitTokenBalance`, `fineProbes`, and `trialsRun`.
    if (
      canUseLocalR3a &&
      activeLocalRunner?.r3aMode === "shadow" &&
      localR3aTargetEnv &&
      localProbeStateOverrides &&
      shadowEligibleIndices.length > 0
    ) {
      const shadowEnvelopes: LocalR2Envelope[] = [];
      const shadowExpected: R3aShadowExpectedCycle[] = [];
      for (const rIdx of shadowEligibleIndices) {
        if (!remoteCompletedParametricIndices.has(rIdx)) continue;
        const prep = preparedCycles[rIdx]!;
        const remoteOut = finalOutcomes[rIdx]!;
        if (remoteOut.bestAmount <= 0n || remoteOut.bestAmount > MAX_U128) continue;
        const expectedPatchedHex = applyBotVmV4ParametricPatchesHex(
          prep.template!.templateCalldata,
          prep.template!.patchOffsets16,
          remoteOut.bestAmount,
        );
        if (remoteOut.bestResult.calldata.toLowerCase() !== expectedPatchedHex.toLowerCase()) continue;
        const cycleId = `r3a-c${rIdx}`;
        const amountHex = hex(remoteOut.bestAmount);
        const whaleItem = remoteWhaleItemsByRIdx.get(rIdx);
        const probeCalls = [
          {
            from: this.owner,
            to: this.owner,
            data: encodeSolverParametricBatchCalldata([prep.item!], SOLVER_BATCH_ITEM_GAS_CAP),
            value: "0x0",
            gasLimit: Number(TX_GAS),
            gasPrice: localR3aTargetEnv.baseFeePerGas,
          },
          ...(whaleItem
            ? [
                {
                  from: this.owner,
                  to: this.owner,
                  data: encodeSolverParametricBatchCalldata([whaleItem], SOLVER_BATCH_ITEM_GAS_CAP),
                  value: "0x0",
                  gasLimit: Number(TX_GAS),
                  gasPrice: localR3aTargetEnv.baseFeePerGas,
                },
              ]
            : []),
        ];
        shadowEnvelopes.push({
          id: cycleId,
          stateOverrides: localProbeStateOverrides,
          calls: probeCalls,
        });
        shadowExpected.push({
          cycleId,
          amountHex,
          success: remoteOut.bestResult.success,
          grossProfit: remoteOut.bestResult.grossProfit,
          ...(remoteOut.bestResult.preProfitTokenBalance !== undefined
            ? { preProfitTokenBalance: remoteOut.bestResult.preProfitTokenBalance }
            : {}),
          fineProbes: remoteOut.fineProbes,
          trialsRun: remoteOut.trialsRun,
        });
      }
      if (shadowEnvelopes.length > 0) {
        activeLocalRunner.scheduleR3aShadowDiff({
          header,
          targetEnv: localR3aTargetEnv,
          requiredCodeBundleIds: requiredR3aBundleIds,
          ...(validatedLocalExtraStateDiff ? { extraStateDiffOverrides: validatedLocalExtraStateDiff } : {}),
          envelopes: shadowEnvelopes,
          expected: shadowExpected,
        });
      }
    }

    for (const out of finalOutcomes) {
      metricTrialsRun += out.trialsRun;
    }

    return finalOutcomes;
    } finally {
      emitParametricMetrics();
    }
  }

  /**
   * Simulates a pre-compiled BotVM script (such as C4 `0x16` multi-cycle packed script),
   * executing 1 in-process direct REVM envelope (`0` RPCs) when `prefixCalls` is empty and
   * `activeMdbxBridge?.available` (or legacy `localR2Runner.r3aMode === "on"`), or falling back
   * to 1 `eth_simulateV1` RPC otherwise.
   */
  async simulateScriptExecution(
    input: { readonly profitToken: string; readonly scriptHex: string },
    context: Context,
  ): Promise<EthSimulateV1SimulationResult> {
    const { source, header, signal, deadlineAtMs, onSimulationTiming } = context;
    const targetOverrides = targetContext(source, header);
    if (!Number.isSafeInteger(deadlineAtMs) || !signal || !ADDRESS.test(input.profitToken)) {
      throw new Error("invalid final simulation control or profit token");
    }
    if (signal.aborted) throw new StateCallAbortedError("final simulation signal aborted", "signal");
    if (Date.now() >= deadlineAtMs) throw new StateCallAbortedError("final simulation deadline aborted", "deadline");

    const scriptBytes = fastHexBytes(input.scriptHex);
    const supportsDiag = Boolean(
      (this.executorRuntimeCode && supportsHopDiagnostics(this.executorRuntimeCode.code)) ||
        this.chainExecutorRuntimeCode,
    );
    const saved = buildEthSimulateV1ExecutionInput({
      source,
      header,
      executor: this.executor,
      owner: this.owner,
      profitToken: input.profitToken,
      scriptHex: input.scriptHex,
      ...(this.preferRawEntry && canUseRawExecuteCalldata(scriptBytes) ? { executionEntry: "raw" as const } : {}),
      ...(this.executorRuntimeCode === undefined ? {} : { executorRuntimeCode: this.executorRuntimeCode }),
      ...(this.chainExecutorRuntimeCode ? { chainExecutorRuntimeCode: this.chainExecutorRuntimeCode } : {}),
      ...(supportsDiag ? { diagnosticKey: `0x${randomBytes(32).toString("hex")}` } : {}),
      ...(context.prefixCalls && context.prefixCalls.length > 0 ? { prefixCalls: context.prefixCalls } : {}),
      ...(isNonEmptyStateDiffOverrides(context.extraStateDiffOverrides)
        ? { extraStateDiffOverrides: context.extraStateDiffOverrides }
        : {}),
      ...(context.blockFeeRecipient ? { blockFeeRecipient: context.blockFeeRecipient } : {}),
    });

    const hasPrefix = Boolean(context.prefixCalls && context.prefixCalls.length > 0);
    const activeMdbxBridge = this.#getActiveMdbxBridge();
    if (
      !hasPrefix &&
      activeMdbxBridge?.available &&
      input.profitToken.toLowerCase() !== ZERO_ADDRESS &&
      !signal.aborted &&
      Date.now() < deadlineAtMs
    ) {
      const botvmBundleId = this.executorRuntimeCode
        ? activeMdbxBridge.registerCodeBundle(this.executorRuntimeCode.code)
        : null;
      if (!this.executorRuntimeCode || botvmBundleId) {
        const callGasPrice = Number(BigInt(targetOverrides.baseFeePerGas));
        const diagKey = "diagnosticKey" in saved ? saved.diagnosticKey : undefined;
        const validatedExtra = validateSanitizedStateDiffOverrides(
          context.extraStateDiffOverrides,
          [this.owner, this.executor, OBSERVER, OBSERVER_SENDER],
        );
        const sharedStateOverrides: MdbxAccountOverride[] = [
          { address: this.owner, balance: hex(OWNER_GAS_BALANCE) },
          ...(botvmBundleId || diagKey
            ? [
                {
                  address: this.executor,
                  ...(botvmBundleId ? { codeBundleId: botvmBundleId } : {}),
                  ...(diagKey ? { stateDiff: [[HOP_DIAGNOSTIC_SLOT, diagKey] as const] } : {}),
                },
              ]
            : []),
        ];
        if (validatedExtra) {
          for (const entry of toLocalStateDiffAccountOverrides(validatedExtra)) {
            sharedStateOverrides.push({
              address: entry.address,
              stateDiff: entry.stateDiff,
            });
          }
        }
        const remainMs = Math.trunc(deadlineAtMs - Date.now());
        if (signal.aborted) {
          throw new StateCallAbortedError("final simulation signal aborted", "signal");
        }
        if (remainMs <= 0) {
          throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
        }
        const balCalldata = ERC20.encodeFunctionData("balanceOf", [this.executor]);
        const mdbxRes = await this.#raceMdbxPromise(
          activeMdbxBridge.tryExecuteR2Envelopes({
            chainId: 1,
            parentNumber: header.number,
            parentHash: header.hash,
            targetEnv: {
              number: Number(BigInt(targetOverrides.number)),
              timestamp: Number(BigInt(targetOverrides.time)),
              gasLimit: Number(BigInt(targetOverrides.gasLimit)),
              baseFeePerGas: callGasPrice,
              feeRecipient: (context.blockFeeRecipient ?? ZERO_ADDRESS).toLowerCase(),
              excessBlobGas: 0,
            },
            requiredCodeBundleIds: botvmBundleId ? [botvmBundleId] : [],
            sharedStateOverrides,
            envelopes: [
              {
                id: "script-exec-joint",
                stateOverrides: [],
                calls: [
                  {
                    from: this.owner,
                    to: input.profitToken,
                    data: balCalldata,
                    value: "0x0",
                    gasLimit: 200_000,
                    gasPrice: callGasPrice,
                  },
                  {
                    from: this.owner,
                    to: this.executor,
                    data: saved.calldata,
                    value: "0x0",
                    gasLimit: Number(TX_GAS),
                    gasPrice: callGasPrice,
                  },
                  {
                    from: this.owner,
                    to: input.profitToken,
                    data: balCalldata,
                    value: "0x0",
                    gasLimit: 200_000,
                    gasPrice: callGasPrice,
                  },
                ],
              },
            ],
            maxThreads: 1,
            deadlineMsFromNow: Math.max(1, remainMs),
            signal,
          }),
          signal,
          deadlineAtMs,
          "final simulation signal aborted",
          "final simulation deadline aborted",
        );
        const envOut =
          mdbxRes.kind === "executed" && mdbxRes.outcomes.length === 1
            ? mdbxRes.outcomes[0]
            : undefined;
        if (
          envOut?.ok &&
          !envOut.timedOut &&
          !envOut.evmError &&
          envOut.calls.length === 3
        ) {
          const [preCall, mainCall, postCall] = envOut.calls;
          const codeEvidence =
            this.executorRuntimeCode === undefined
              ? {}
              : {
                  counterfactualExecutorCode: {
                    address: this.executor.toLowerCase(),
                    keccak256: this.executorRuntimeCode.keccak256,
                  },
                };
          const parseHexQuantity = (raw: unknown): bigint | null => {
            if (typeof raw !== "string" || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(raw)) {
              return null;
            }
            return BigInt(raw);
          };
          if (
            preCall?.status === "0x1" &&
            /^0x[0-9a-fA-F]{64}$/.test(preCall.returnData) &&
            mainCall?.status === "0x0" &&
            mainCall.error === "revert" &&
            typeof mainCall.returnData === "string" &&
            HEX_DATA_RE.test(mainCall.returnData)
          ) {
            const mainGasUsed = parseHexQuantity(mainCall.gasUsed);
            if (mainGasUsed !== null && mainGasUsed > 0n && mainGasUsed <= TX_GAS) {
              const mainCallRecord = {
                gasUsed: hex(mainGasUsed),
                returnData: mainCall.returnData,
                error: { code: 3, data: mainCall.returnData },
              };
              this.recordRevert(saved, mainCallRecord);
              const revCause = Object.assign(new Error("final simulation transaction reverted"), {
                kind: "revert",
                code: "TRANSACTION_REVERTED",
              });
              const revResult: EthSimulateV1SimulationResult = {
                ...codeEvidence,
                success: false,
                profitToken: input.profitToken,
                grossProfit: 0n,
                gasUsed: 0n,
                netProfit: 0n,
                calldata: saved.calldata,
                scriptHex: saved.scriptHex,
                revertReason: revCause.message,
                failure: { kind: "revert", code: "TRANSACTION_REVERTED", cause: revCause },
              };
              let lazyEvidence: import("./direct-revert-hop.js").DirectRevertEvidence | undefined;
              Object.defineProperty(revResult, "revertEvidence", {
                get: () => {
                  lazyEvidence ??= Object.freeze({
                    executionInput: saved,
                    returnData: mainCall.returnData,
                    ...(mainCall.returnData !== "0x" ? { errorData: mainCall.returnData } : {}),
                    gasUsed: mainGasUsed.toString(),
                  });
                  return lazyEvidence;
                },
              });
              Object.defineProperty(revResult, "traceRevert", {
                value: (work: Pick<Context, "signal" | "deadlineAtMs">) =>
                  this.traceRevert(saved, mainCallRecord, work),
              });
              return revResult;
            }
          }
          if (
            preCall?.status === "0x1" &&
            mainCall?.status === "0x1" &&
            postCall?.status === "0x1" &&
            /^0x[0-9a-fA-F]{64}$/.test(preCall.returnData) &&
            /^0x[0-9a-fA-F]{64}$/.test(postCall.returnData)
          ) {
            const gasUsed = parseHexQuantity(mainCall.gasUsed);
            if (gasUsed !== null && gasUsed > 0n && gasUsed <= TX_GAS) {
              const preBal = BigInt(preCall.returnData);
              const postBal = BigInt(postCall.returnData);
              const grossProfit = postBal > preBal ? postBal - preBal : 0n;
              const preRefundInner =
                mainCall.preRefundInnerGasUsed !== undefined
                  ? (parseHexQuantity(mainCall.preRefundInnerGasUsed) ?? undefined)
                  : undefined;
              return createMeasuredSimResult({
                success: grossProfit > 0n,
                profitToken: input.profitToken,
                preProfitTokenBalance: preBal,
                preRefundInnerGasUsed: grossProfit > 0n ? preRefundInner : undefined,
                standaloneTxGasMeasured: grossProfit > 0n,
                grossProfit,
                gasUsed: grossProfit > 0n ? gasUsed : 0n,
                netProfit: grossProfit,
                calldata: saved.calldata,
                scriptHex: saved.scriptHex,
                codeEvidence,
                freezeResult: grossProfit > 0n && context.captureAmountEvidence === true,
              });
            }
          }
        }
      }
    }

    const activeLocalRunner = context.localR2Runner ?? this.localR2Runner;
    if (
      !hasPrefix &&
      activeLocalRunner &&
      activeLocalRunner.r3aMode === "on" &&
      activeLocalRunner.isInProcess &&
      input.profitToken.toLowerCase() !== ZERO_ADDRESS
    ) {
      const releaseP0 = activeLocalRunner.enterPriorityWork("p0");
      try {
        let normalizedFeeRecipient = ZERO_ADDRESS;
        if (context.blockFeeRecipient !== undefined) {
          normalizedFeeRecipient = context.blockFeeRecipient.toLowerCase();
        }
        const validatedExtra = validateSanitizedStateDiffOverrides(
          context.extraStateDiffOverrides,
          [this.owner, this.executor, OBSERVER, OBSERVER_SENDER],
        );
        const botvmBundleId = this.executorRuntimeCode
          ? activeLocalRunner.registerCodeBundle(this.executorRuntimeCode.code)
          : undefined;
        const overrides: LocalR2AccountOverride[] = [
          { address: this.owner, balance: hex(OWNER_GAS_BALANCE) },
          ...(botvmBundleId ? [{ address: this.executor, codeBundleId: botvmBundleId }] : []),
        ];
        if (validatedExtra) {
          for (const [addr, slotMap] of Object.entries(validatedExtra)) {
            const pairs = Object.entries(slotMap) as Array<[string, string]>;
            if (pairs.length > 0) overrides.push({ address: addr, stateDiff: pairs });
          }
        }
        const targetEnv: LocalR2TargetEnv = {
          number: Number(BigInt(targetOverrides.number)),
          timestamp: Number(BigInt(targetOverrides.time)),
          gasLimit: Number(BigInt(targetOverrides.gasLimit)),
          baseFeePerGas: Number(BigInt(targetOverrides.baseFeePerGas)),
          feeRecipient: normalizedFeeRecipient,
          excessBlobGas: 0,
        };
        const balCalldata = ERC20.encodeFunctionData("balanceOf", [this.executor]);
        const localRes = await activeLocalRunner.runEnvelopes({
          header,
          targetEnv,
          requiredCodeBundleIds: botvmBundleId ? [botvmBundleId] : [],
          envelopes: [
            {
              id: "script-exec-joint",
              stateOverrides: overrides,
              calls: [
                {
                  from: this.owner,
                  to: input.profitToken,
                  data: balCalldata,
                  value: "0x0",
                  gasLimit: 200_000,
                  gasPrice: targetEnv.baseFeePerGas,
                },
                {
                  from: this.owner,
                  to: this.executor,
                  data: saved.calldata,
                  value: "0x0",
                  gasLimit: Number(TX_GAS),
                  gasPrice: targetEnv.baseFeePerGas,
                },
                {
                  from: this.owner,
                  to: input.profitToken,
                  data: balCalldata,
                  value: "0x0",
                  gasLimit: 200_000,
                  gasPrice: targetEnv.baseFeePerGas,
                },
              ],
            },
          ],
          ...(validatedExtra ? { extraStateDiffOverrides: validatedExtra } : {}),
          signal,
          deadlineAtMs,
          skipWitness: true,
        });
        const envOut = localRes.kind === "executed" ? localRes.outcomes[0] : undefined;
        if (
          envOut?.ok &&
          !envOut.cacheMiss &&
          !envOut.timedOut &&
          !envOut.evmError &&
          envOut.calls.length === 3
        ) {
          const [preCall, mainCall, postCall] = envOut.calls;
          if (
            preCall?.status === "0x1" &&
            /^0x[0-9a-fA-F]{64}$/.test(preCall.returnData) &&
            mainCall?.status === "0x0"
          ) {
            const revCause = Object.assign(new Error("final simulation transaction reverted"), {
              kind: "revert",
              code: "TRANSACTION_REVERTED",
            });
            return {
              ...(this.executorRuntimeCode
                ? {
                    counterfactualExecutorCode: {
                      address: this.executor.toLowerCase(),
                      keccak256: this.executorRuntimeCode.keccak256,
                    },
                  }
                : {}),
              success: false,
              profitToken: input.profitToken,
              grossProfit: 0n,
              gasUsed: 0n,
              netProfit: 0n,
              calldata: saved.calldata,
              scriptHex: saved.scriptHex,
              revertReason: revCause.message,
              failure: { kind: "revert", code: "TRANSACTION_REVERTED", cause: revCause },
            };
          }
          if (
            preCall?.status === "0x1" &&
            mainCall?.status === "0x1" &&
            postCall?.status === "0x1" &&
            /^0x[0-9a-fA-F]{64}$/.test(preCall.returnData) &&
            /^0x[0-9a-fA-F]{64}$/.test(postCall.returnData)
          ) {
            const preBal = BigInt(preCall.returnData);
            const postBal = BigInt(postCall.returnData);
            const grossProfit = postBal > preBal ? postBal - preBal : 0n;
            const gasUsed = BigInt(mainCall.gasUsed);
            const preRefundInner =
              mainCall.preRefundInnerGasUsed !== undefined
                ? BigInt(mainCall.preRefundInnerGasUsed)
                : undefined;
            const codeEvidence =
              this.executorRuntimeCode === undefined
                ? {}
                : {
                    counterfactualExecutorCode: {
                      address: this.executor.toLowerCase(),
                      keccak256: this.executorRuntimeCode.keccak256,
                    },
                  };
            return createMeasuredSimResult({
              success: grossProfit > 0n,
              profitToken: input.profitToken,
              preProfitTokenBalance: preBal,
              preRefundInnerGasUsed: grossProfit > 0n ? preRefundInner : undefined,
              standaloneTxGasMeasured: grossProfit > 0n,
              grossProfit,
              gasUsed: grossProfit > 0n ? gasUsed : 0n,
              netProfit: grossProfit,
              calldata: saved.calldata,
              scriptHex: saved.scriptHex,
              codeEvidence,
              freezeResult: grossProfit > 0n && context.captureAmountEvidence === true,
            });
          }
        }
      } finally {
        releaseP0();
      }
    }

    return this.#executeInput(saved, { signal, deadlineAtMs, onSimulationTiming });
  }

  async simulate(plan: ResolvedPlan, context: Context): Promise<EthSimulateV1SimulationResult> {
    if (!this.solverBatchProbeEnabled || context.captureAmountEvidence !== true) {
      return this.#simulateSinglePlan(plan, context);
    }
    const { source, header, signal, deadlineAtMs } = context;
    targetContext(source, header);
    if (!Number.isSafeInteger(deadlineAtMs) || !signal || !ADDRESS.test(plan.profitToken)) {
      throw new Error("invalid final simulation control or profit token");
    }
    if ([this.owner, this.executor, plan.profitToken].some(address =>
      [OBSERVER, OBSERVER_SENDER].includes(address.toLowerCase()))) {
      throw new Error("invalid final simulation observer collision");
    }
    if (signal.aborted) throw new StateCallAbortedError("final simulation signal aborted", "signal");
    if (Date.now() >= deadlineAtMs) throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
    const compileStart = performance.now();
    const scriptBytes = compilePlan(plan.root, this.executor, this.#v4CompileOptions());
    const scriptHex = bytesToHex(scriptBytes);
    reportPhase(context, { phase: "compile", wallMs: performance.now() - compileStart });

    const groupKey = [
      source.number,
      source.hash.toLowerCase(),
      source.generation,
      header.timestamp,
      header.baseFeePerGas!.toString(),
      header.gasUsed.toString(),
      header.gasLimit.toString(),
      header.parentHash.toLowerCase(),
      computePrefixCallsDigest(context.prefixCalls),
      computeStateDiffDigest(context.extraStateDiffOverrides),
      context.blockFeeRecipient?.toLowerCase() ?? "none",
    ].join(":");

    return new Promise<EthSimulateV1SimulationResult>((resolve, reject) => {
      let group = this.solverCoalescedGroups.get(groupKey);
      if (!group) {
        group = { items: [], timer: null };
        this.solverCoalescedGroups.set(groupKey, group);
      }
      group.items.push({
        plan,
        context,
        scriptBytes,
        scriptHex,
        amount: plan.flashAmount,
        settled: false,
        resolve,
        reject,
      });
      const prefixNorm = normalizePrefixCalls(context.prefixCalls, hex(nextBlockBaseFee(header) ?? 1n));
      const { maxCallsPerSim: callsPerSim } = computeBatchBudgetAfterPrefix(
        header.gasLimit,
        prefixNorm,
        this.solverBatchCallsPerSim,
      );
      const envCap = callsPerSim * this.solverBatchItemsPerCall;
      while (group.items.length >= envCap) {
        if (group.timer !== null) {
          clearTimeout(group.timer);
          group.timer = null;
        }
        const batch = group.items.splice(0, envCap);
        if (group.items.length === 0) {
          this.solverCoalescedGroups.delete(groupKey);
        }
        void this.#runSolverBatchEnvelope(batch);
      }
      if (group.items.length > 0 && group.timer === null) {
        group.timer = setTimeout(() => {
          group!.timer = null;
          this.solverCoalescedGroups.delete(groupKey);
          const all = group!.items;
          for (let i = 0; i < all.length; i += envCap) {
            void this.#runSolverBatchEnvelope(all.slice(i, i + envCap));
          }
        }, 2);
      }
    });
  }

  #settleSolverBatchDecodedOutcome(params: {
    readonly leaderIdx: number;
    readonly out: DecodedSolverBatchOutcome;
    readonly live: ReadonlyArray<{
      readonly plan: ResolvedPlan;
      readonly context: Context;
      readonly scriptBytes: Uint8Array;
      readonly scriptHex: string;
      readonly amount: bigint;
      settled: boolean;
      readonly resolve: (value: EthSimulateV1SimulationResult) => void;
      readonly reject: (reason: unknown) => void;
    }>;
    readonly membersByLeader: ReadonlyMap<number, readonly number[]>;
    readonly calldatas: ReadonlyMap<number, string>;
    readonly getSavedInput: (idx: number) => EthSimulateV1ExecutionInput;
    readonly codeEvidence: {
      readonly counterfactualExecutorCode?: { readonly address: string; readonly keccak256: string };
    };
    readonly standaloneIndices: number[];
  }): void {
    const {
      leaderIdx,
      out,
      live,
      membersByLeader,
      calldatas,
      getSavedInput,
      codeEvidence,
      standaloneIndices,
    } = params;
    const groupMembers = membersByLeader.get(leaderIdx) ?? [leaderIdx];
    const unsettledMembers = groupMembers.filter((mIdx) => !live[mIdx]!.settled);
    if (unsettledMembers.length === 0) return;
    if (out.status === "observer-failed" || out.nearGasCap) {
      standaloneIndices.push(leaderIdx);
      return;
    }
    if (out.status === "revert") {
      if (this.revertDiagnosticsPath && this.recordedReverts < 64) {
        this.recordRevert(getSavedInput(leaderIdx), {
          gasUsed: hex(out.gasUsed),
          returnData: out.returnData,
          error: { code: 3, data: out.returnData },
        });
      }
      const cause = Object.assign(new Error("final simulation transaction reverted"), {
        kind: "revert",
        code: "TRANSACTION_REVERTED",
      });
      for (const mIdx of unsettledMembers) {
        const item = live[mIdx]!;
        if (item.settled) continue;
        if (item.context.signal.aborted) {
          item.settled = true;
          item.reject(new StateCallAbortedError("final simulation signal aborted", "signal"));
          continue;
        }
        if (Date.now() >= item.context.deadlineAtMs) {
          item.settled = true;
          item.reject(new StateCallAbortedError("final simulation deadline aborted", "deadline"));
          continue;
        }
        const revResult: EthSimulateV1SimulationResult = {
          ...codeEvidence,
          success: false,
          profitToken: item.plan.profitToken,
          grossProfit: 0n,
          gasUsed: 0n,
          netProfit: 0n,
          calldata: calldatas.get(mIdx)!,
          scriptHex: item.scriptHex,
          revertReason: cause.message,
          failure: { kind: "revert", code: "TRANSACTION_REVERTED", cause },
        };
        let lazyEvidence: import("./direct-revert-hop.js").DirectRevertEvidence | undefined;
        Object.defineProperty(revResult, "revertEvidence", {
          get: () => {
            lazyEvidence ??= Object.freeze({
              executionInput: getSavedInput(mIdx),
              returnData: out.returnData,
              ...(out.returnData !== "0x" ? { errorData: out.returnData } : {}),
              gasUsed: out.gasUsed.toString(),
            });
            return lazyEvidence;
          },
        });
        Object.defineProperty(revResult, "traceRevert", {
          value: (work: Pick<Context, "signal" | "deadlineAtMs">) =>
            this.traceRevert(
              getSavedInput(mIdx),
              { gasUsed: hex(out.gasUsed), returnData: out.returnData, error: { code: 3, data: out.returnData } },
              work,
            ),
        });
        item.settled = true;
        item.resolve(revResult);
      }
      return;
    }
    const grossProfit = out.postBalance - out.preBalance;
    const approxGas = grossProfit > 0n ? out.gasUsed + 21_000n : 0n;
    for (const mIdx of unsettledMembers) {
      const item = live[mIdx]!;
      if (item.settled) continue;
      if (item.context.signal.aborted) {
        item.settled = true;
        item.reject(new StateCallAbortedError("final simulation signal aborted", "signal"));
        continue;
      }
      if (Date.now() >= item.context.deadlineAtMs) {
        item.settled = true;
        item.reject(new StateCallAbortedError("final simulation deadline aborted", "deadline"));
        continue;
      }
      const calldata = calldatas.get(mIdx)!;
      const profitToken = item.plan.profitToken;
      const scriptHex = item.scriptHex;
      const simResult = createMeasuredSimResult({
        success: grossProfit > 0n,
        profitToken,
        preProfitTokenBalance: out.preBalance,
        preRefundInnerGasUsed: grossProfit > 0n ? out.gasUsed : undefined,
        grossProfit,
        gasUsed: approxGas,
        netProfit: grossProfit,
        calldata,
        scriptHex,
        codeEvidence,
      });
      if (
        item.amount > 0n &&
        simResult.success &&
        simResult.netProfit > 0n &&
        !item.context.signal.aborted &&
        Date.now() < item.context.deadlineAtMs
      ) {
        const saved = getSavedInput(mIdx);
        const measured = createMeasuredSimResult({
          success: true,
          profitToken: simResult.profitToken,
          preProfitTokenBalance: out.preBalance,
          preRefundInnerGasUsed: out.gasUsed,
          grossProfit: simResult.grossProfit,
          netProfit: simResult.netProfit,
          gasUsed: simResult.gasUsed,
          scriptHex: saved.scriptHex,
          calldata: saved.calldata,
          codeEvidence: simResult,
          freezeResult: true,
        });
        amountEvidence.set(measured, {
          issuer: this,
          input: saved,
          amount: item.amount,
          result: measured,
          batchOnly: true,
        });
        item.settled = true;
        item.resolve(measured);
      } else {
        item.settled = true;
        item.resolve(simResult);
      }
    }
  }

  async #runSolverBatchEnvelope(items: Array<{
    readonly plan: ResolvedPlan;
    readonly context: Context;
    readonly scriptBytes: Uint8Array;
    readonly scriptHex: string;
    readonly amount: bigint;
    settled: boolean;
    readonly resolve: (value: EthSimulateV1SimulationResult) => void;
    readonly reject: (reason: unknown) => void;
  }>): Promise<void> {
    const now = Date.now();
    const live: typeof items = [];
    for (const item of items) {
      if (item.settled) continue;
      if (item.context.signal.aborted) {
        item.settled = true;
        item.reject(new StateCallAbortedError("final simulation signal aborted", "signal"));
        continue;
      }
      if (now >= item.context.deadlineAtMs) {
        item.settled = true;
        item.reject(new StateCallAbortedError("final simulation deadline aborted", "deadline"));
        continue;
      }
      live.push(item);
    }
    if (live.length === 0) return;
    if (live.length === 1) {
      const single = live[0]!;
      try {
        const res = await this.#simulateSinglePlan(single.plan, single.context);
        if (!single.settled) {
          single.settled = true;
          single.resolve(res);
        }
      } catch (err) {
        if (!single.settled) {
          single.settled = true;
          single.reject(err);
        }
      }
      return;
    }

    const supportsDiag = Boolean(
      (this.executorRuntimeCode && supportsHopDiagnostics(this.executorRuntimeCode.code)) ||
      this.chainExecutorRuntimeCode,
    );
    const savedInputs = new Map<number, EthSimulateV1ExecutionInput>();
    const calldatas = new Map<number, string>();
    const preparedItems = new Map<number, CompiledSolverBatchItem>();
    const standaloneIndices: number[] = [];
    const batchQueue: number[] = [];
    const batchDiagKey = supportsDiag ? `0x${randomBytes(32).toString("hex")}` : undefined;

    const getSavedInput = (idx: number): EthSimulateV1ExecutionInput => {
      let saved = savedInputs.get(idx);
      if (!saved) {
        const it = live[idx]!;
        saved = buildEthSimulateV1ExecutionInput({
          source: it.context.source,
          header: it.context.header,
          executor: this.executor,
          owner: this.owner,
          profitToken: it.plan.profitToken,
          scriptHex: it.scriptHex,
          ...(this.preferRawEntry && canUseRawExecuteCalldata(it.scriptBytes) ? { executionEntry: "raw" as const } : {}),
          ...(this.executorRuntimeCode === undefined ? {} : { executorRuntimeCode: this.executorRuntimeCode }),
          ...(this.chainExecutorRuntimeCode ? { chainExecutorRuntimeCode: this.chainExecutorRuntimeCode } : {}),
          ...(batchDiagKey === undefined ? {} : { diagnosticKey: batchDiagKey }),
          ...(it.context.prefixCalls && it.context.prefixCalls.length > 0 ? { prefixCalls: it.context.prefixCalls } : {}),
          ...(isNonEmptyStateDiffOverrides(it.context.extraStateDiffOverrides)
            ? { extraStateDiffOverrides: it.context.extraStateDiffOverrides }
            : {}),
          ...(it.context.blockFeeRecipient ? { blockFeeRecipient: it.context.blockFeeRecipient } : {}),
        });
        savedInputs.set(idx, saved);
      }
      return saved;
    };

    for (let i = 0; i < live.length; i++) {
      const it = live[i]!;
      const prepareStart = performance.now();
      const calldata = this.preferRawEntry && canUseRawExecuteCalldata(it.scriptBytes)
        ? buildRawExecuteCalldata(it.scriptBytes)
        : buildExecuteCalldata(it.scriptBytes);
      calldatas.set(i, calldata);
      reportPhase(it.context, { phase: "prepare", wallMs: performance.now() - prepareStart });
    }

    // Deduplicate identical intra-envelope items (covers concurrent BlockScan coalesced `simulate()`
    // calls as well as any direct envelope callers). All `live` items share exact source/header/prefix/stateDiff.
    const liveIndices = live.map((_, idx) => idx);
    const envDedup = deduplicateSolverBatchItems(liveIndices, (idx) =>
      solverBatchExecutionDedupKey(live[idx]!.plan.profitToken, live[idx]!.amount, calldatas.get(idx)!),
    );
    const membersByLeader = new Map<number, readonly number[]>();
    for (let u = 0; u < envDedup.uniqueItems.length; u++) {
      const leaderIdx = envDedup.uniqueItems[u]!;
      membersByLeader.set(leaderIdx, envDedup.groupsByUnique[u]!);
    }

    for (const leaderIdx of envDedup.uniqueItems) {
      const it = live[leaderIdx]!;
      const batchItem = buildSolverBatchItem(it.plan.profitToken, calldatas.get(leaderIdx)!);
      if (!batchItem) {
        standaloneIndices.push(leaderIdx);
      } else {
        preparedItems.set(leaderIdx, batchItem);
        batchQueue.push(leaderIdx);
      }
    }

    if (batchQueue.length === 1) {
      standaloneIndices.push(batchQueue.shift()!);
    }

    const envController = new AbortController();
    let activeCount = live.length;
    const detachFns: Array<() => void> = [];
    for (const item of live) {
      const onItemAbort = () => {
        if (!item.settled) {
          item.settled = true;
          item.reject(new StateCallAbortedError("final simulation signal aborted", "signal"));
        }
        activeCount--;
        if (activeCount <= 0 && !envController.signal.aborted) {
          envController.abort(new StateCallAbortedError("final simulation signal aborted", "signal"));
        }
      };
      item.context.signal.addEventListener("abort", onItemAbort, { once: true });
      detachFns.push(() => item.context.signal.removeEventListener("abort", onItemAbort));
    }

    try {
      const firstHeader = live[0]!.context.header;
      const rawPrefixCalls = live[0]!.context.prefixCalls;
      const rawExtraStateDiffOverrides = live[0]!.context.extraStateDiffOverrides;
      const defaultTargetBaseFeeHex = hex(nextBlockBaseFee(firstHeader) ?? 1n);
      const normalizedPrefix = normalizePrefixCalls(rawPrefixCalls, defaultTargetBaseFeeHex);
      const prefixLen = normalizedPrefix.length;
      const { maxCallsPerSim, perCallGas } = computeBatchBudgetAfterPrefix(
        firstHeader.gasLimit,
        normalizedPrefix,
        this.solverBatchCallsPerSim,
      );
      const codeEvidence = this.executorRuntimeCode === undefined
        ? {}
        : { counterfactualExecutorCode: { address: this.executor.toLowerCase(), keccak256: this.executorRuntimeCode.keccak256 } };
      const mdbxFailedLeaders = new Set<number>();

      // Phase 2 MDBX Fast Path (parallel isolated 1-item SolverBatchProbe envelopes):
      // Runs only when prefixLen === 0 and activeMdbxBridge is available; fails closed per-leader
      // back to existing HTTP eth_simulateV1 batch/standalone loop on any fallback or envelope error.
      const activeMdbxBridge =
        this.mdbxBridge !== undefined ? this.mdbxBridge : getConfiguredRustRevmStateBridge();
      if (
        prefixLen === 0 &&
        activeMdbxBridge?.available &&
        batchQueue.length > 0 &&
        !envController.signal.aborted
      ) {
        const ownerBundleId = activeMdbxBridge.registerCodeBundle(this.solverBatchOwnerCode);
        const botvmBundleId = this.executorRuntimeCode
          ? activeMdbxBridge.registerCodeBundle(this.executorRuntimeCode.code)
          : null;
        if (ownerBundleId && (!this.executorRuntimeCode || botvmBundleId)) {
          const candidateLeaders = [...batchQueue];
          const activeLeaders: number[] = [];
          const unsettledDeadlines: number[] = [];
          const nowMdbx = Date.now();
          for (const leaderIdx of candidateLeaders) {
            let leaderHasUnsettled = false;
            for (const mIdx of membersByLeader.get(leaderIdx) ?? [leaderIdx]) {
              const member = live[mIdx]!;
              if (member.settled) continue;
              if (member.context.signal.aborted) {
                member.settled = true;
                member.reject(new StateCallAbortedError("final simulation signal aborted", "signal"));
                continue;
              }
              if (nowMdbx >= member.context.deadlineAtMs) {
                member.settled = true;
                member.reject(new StateCallAbortedError("final simulation deadline aborted", "deadline"));
                continue;
              }
              leaderHasUnsettled = true;
              unsettledDeadlines.push(member.context.deadlineAtMs);
            }
            if (leaderHasUnsettled) activeLeaders.push(leaderIdx);
          }
          if (activeLeaders.length === 0) {
            batchQueue.length = 0;
          } else {
            const maxDeadline = Math.max(...unsettledDeadlines);
            const remainMs = Math.trunc(maxDeadline - Date.now());
            if (envController.signal.aborted) {
              throw new StateCallAbortedError("final simulation signal aborted", "signal");
            }
            if (remainMs <= 0) {
              throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
            }
            const templateSaved = getSavedInput(activeLeaders[0]!);
            const block = templateSaved.simulateParams[0].blockStateCalls[0];
            const callGasPrice = Number(BigInt(block.blockOverrides.baseFeePerGas));
            const validatedExtra = validateSanitizedStateDiffOverrides(
              rawExtraStateDiffOverrides,
              [this.owner, this.executor, OBSERVER, OBSERVER_SENDER],
            );
            const sharedStateOverrides: MdbxAccountOverride[] = [
              {
                address: this.owner,
                balance: hex(OWNER_GAS_BALANCE),
                codeBundleId: ownerBundleId,
              },
              ...(botvmBundleId || batchDiagKey
                ? [
                    {
                      address: this.executor,
                      ...(botvmBundleId ? { codeBundleId: botvmBundleId } : {}),
                      ...(batchDiagKey ? { stateDiff: [[HOP_DIAGNOSTIC_SLOT, batchDiagKey] as const] } : {}),
                    },
                  ]
                : []),
            ];
            if (validatedExtra) {
              for (const entry of toLocalStateDiffAccountOverrides(validatedExtra)) {
                sharedStateOverrides.push({
                  address: entry.address,
                  stateDiff: entry.stateDiff,
                });
              }
            }
            const requiredCodeBundleIds = [
              ownerBundleId,
              ...(botvmBundleId ? [botvmBundleId] : []),
            ];
            const mdbxEnvelopes: MdbxR2EnvelopeInput[] = activeLeaders.map((leaderIdx) => ({
              id: `sb-${leaderIdx}`,
              stateOverrides: [],
              calls: [
                {
                  from: this.owner,
                  to: this.owner,
                  data: encodeSolverBatchCalldata(
                    [preparedItems.get(leaderIdx)!],
                    SOLVER_BATCH_ITEM_GAS_CAP,
                  ),
                  value: "0x0",
                  gasLimit: Number(perCallGas),
                  gasPrice: callGasPrice,
                },
              ],
            }));
            const mdbxRes = await this.#raceMdbxPromise(
              activeMdbxBridge.tryExecuteR2Envelopes({
                chainId: 1,
                parentNumber: firstHeader.number,
                parentHash: firstHeader.hash,
                targetEnv: {
                  number: Number(BigInt(block.blockOverrides.number)),
                  timestamp: Number(BigInt(block.blockOverrides.time)),
                  gasLimit: Number(BigInt(block.blockOverrides.gasLimit)),
                  baseFeePerGas: callGasPrice,
                  feeRecipient: (live[0]!.context.blockFeeRecipient ?? ZERO_ADDRESS).toLowerCase(),
                  excessBlobGas: 0,
                },
                requiredCodeBundleIds,
                sharedStateOverrides,
                envelopes: mdbxEnvelopes,
                maxThreads: 6,
                deadlineMsFromNow: Math.max(1, remainMs),
                signal: envController.signal,
              }),
              envController.signal,
              maxDeadline,
              "final simulation signal aborted",
              "final simulation deadline aborted",
            );
            if (mdbxRes.kind === "executed" && mdbxRes.outcomes.length === activeLeaders.length) {
              const remainingQueue: number[] = [];
              for (let i = 0; i < activeLeaders.length; i++) {
                const leaderIdx = activeLeaders[i]!;
                const out = mdbxRes.outcomes[i]!;
                if (
                  !out.ok ||
                  out.timedOut ||
                  out.evmError ||
                  out.calls.length !== 1 ||
                  out.calls[0]!.status !== "0x1"
                ) {
                  mdbxFailedLeaders.add(leaderIdx);
                  remainingQueue.push(leaderIdx);
                  continue;
                }
                let decoded: DecodedSolverBatchOutcome[];
                try {
                  decoded = decodeSolverBatchReturnData(
                    out.calls[0]!.returnData,
                    1,
                    SOLVER_BATCH_ITEM_GAS_CAP,
                  );
                } catch {
                  mdbxFailedLeaders.add(leaderIdx);
                  remainingQueue.push(leaderIdx);
                  continue;
                }
                if (decoded.length !== 1) {
                  mdbxFailedLeaders.add(leaderIdx);
                  remainingQueue.push(leaderIdx);
                  continue;
                }
                this.#settleSolverBatchDecodedOutcome({
                  leaderIdx,
                  out: decoded[0]!,
                  live,
                  membersByLeader,
                  calldatas,
                  getSavedInput,
                  codeEvidence,
                  standaloneIndices,
                });
              }
              batchQueue.splice(0, batchQueue.length, ...remainingQueue);
            } else {
              for (const leaderIdx of activeLeaders) {
                mdbxFailedLeaders.add(leaderIdx);
              }
              batchQueue.splice(0, batchQueue.length, ...activeLeaders);
            }
          }
        }
      }

      let itemsPerCall = this.solverBatchItemsPerCall;
      while (batchQueue.length > 0) {
        if (batchQueue.length === 1) {
          standaloneIndices.push(batchQueue.shift()!);
          break;
        }
        const envelopes: number[][][] = [];
        while (batchQueue.length > 0) {
          if (batchQueue.length === 1 && envelopes.length === 0) {
            standaloneIndices.push(batchQueue.shift()!);
            break;
          }
          const callChunks: number[][] = [];
          for (let c = 0; c < maxCallsPerSim && batchQueue.length > 0; c++) {
            callChunks.push(batchQueue.splice(0, itemsPerCall));
          }
          if (callChunks.length === 1 && callChunks[0]!.length === 1) {
            standaloneIndices.push(callChunks[0]![0]!);
          } else {
            envelopes.push(callChunks);
          }
        }
        if (envelopes.length === 0) break;

        const templateSaved = getSavedInput(envelopes[0]![0]![0]!);
        const block = templateSaved.simulateParams[0].blockStateCalls[0];
        const envPrefix = normalizePrefixCalls(rawPrefixCalls, block.blockOverrides.baseFeePerGas);
        const internalStateOverrides: Record<string, unknown> = {
          [this.owner]: {
            balance: hex(OWNER_GAS_BALANCE),
            code: this.solverBatchOwnerCode,
          },
          ...(this.executorRuntimeCode || batchDiagKey
            ? {
                [this.executor]: {
                  ...(this.executorRuntimeCode ? { code: this.executorRuntimeCode.code } : {}),
                  ...(batchDiagKey ? { stateDiff: { [HOP_DIAGNOSTIC_SLOT]: batchDiagKey } } : {}),
                },
              }
            : {}),
        };
        const stateOverrides: Record<string, unknown> = isNonEmptyStateDiffOverrides(rawExtraStateDiffOverrides)
          ? mergeExternalStateDiffWithInternal(
              rawExtraStateDiffOverrides,
              internalStateOverrides,
              [this.owner, this.executor, OBSERVER, OBSERVER_SENDER],
            )
          : internalStateOverrides;

        const waveRetryTail: number[][] = await Promise.all(
          envelopes.map(async (callChunks) => {
            const batchCalls = callChunks.map((chunk) => ({
              from: this.owner,
              to: this.owner,
              data: encodeSolverBatchCalldata(
                chunk.map((idx) => preparedItems.get(idx)!),
                SOLVER_BATCH_ITEM_GAS_CAP,
              ),
              value: "0x0",
              gas: hex(perCallGas),
              gasPrice: block.blockOverrides.baseFeePerGas,
            }));
            const calls = prefixLen > 0 ? [...envPrefix, ...batchCalls] : batchCalls;
            const params = [
              {
                ...templateSaved.simulateParams[0],
                blockStateCalls: [{ ...block, stateOverrides, calls }],
              },
              templateSaved.simulateParams[1],
            ];
            const activeChunkDeadlines: number[] = [];
            for (const leaderIdx of callChunks.flat()) {
              for (const memberIdx of membersByLeader.get(leaderIdx) ?? [leaderIdx]) {
                const member = live[memberIdx]!;
                if (!member.settled) activeChunkDeadlines.push(member.context.deadlineAtMs);
              }
            }
            if (activeChunkDeadlines.length === 0) return [];
            const maxDeadline = Math.max(...activeChunkDeadlines);
            const rpcStartedAt = performance.now();
            const simBlock = await this.withRpc(
              { signal: envController.signal, deadlineAtMs: maxDeadline },
              async (request) =>
                checkedBlock(
                  await request(1, "eth_simulateV1", params),
                  templateSaved.source.hash,
                  block.blockOverrides,
                  calls.length,
                ),
            );
            const rpcWallMs = performance.now() - rpcStartedAt;
            for (const leaderIdx of callChunks.flat()) {
              for (const memberIdx of membersByLeader.get(leaderIdx) ?? [leaderIdx]) {
                reportPhase(live[memberIdx]!.context, { phase: "rpc", wallMs: rpcWallMs });
              }
            }

            if (prefixLen > 0) {
              let prefixReverted = false;
              for (let p = 0; p < prefixLen; p++) {
                const pRec = record(simBlock.calls[p]);
                if (!pRec || (pRec.status !== "0x0" && pRec.status !== "0x1")) {
                  throw new Error("invalid final simulation prefix call result");
                }
                if (pRec.status !== "0x1") {
                  prefixReverted = true;
                  break;
                }
              }
              if (prefixReverted) {
                const cause = Object.assign(new Error("prefix call reverted in simulation"), {
                  kind: "revert",
                  code: "PREFIX_CALL_REVERTED",
                });
                for (const leaderIdx of callChunks.flat()) {
                  for (const memberIdx of membersByLeader.get(leaderIdx) ?? [leaderIdx]) {
                    const item = live[memberIdx]!;
                    if (item.settled) continue;
                    item.settled = true;
                    item.resolve({
                      ...codeEvidence,
                      success: false,
                      profitToken: item.plan.profitToken,
                      grossProfit: 0n,
                      gasUsed: 0n,
                      netProfit: 0n,
                      calldata: calldatas.get(memberIdx)!,
                      scriptHex: item.scriptHex,
                      revertReason: "prefix_call_reverted",
                      failure: { kind: "revert", code: "PREFIX_CALL_REVERTED", cause },
                    });
                  }
                }
                return [];
              }
            }

            const retryTail: number[] = [];
            for (let c = 0; c < callChunks.length; c++) {
              const chunk = callChunks[c]!;
              const main = parseCall(simBlock.calls[prefixLen + c], perCallGas);
              if (main.status !== "0x1") {
                for (const idx of chunk) standaloneIndices.push(idx);
                continue;
              }
              const decoded = decodeSolverBatchReturnData(
                main.returnData as string,
                chunk.length,
                SOLVER_BATCH_ITEM_GAS_CAP,
              );
              for (let j = 0; j < decoded.length; j++) {
                this.#settleSolverBatchDecodedOutcome({
                  leaderIdx: chunk[j]!,
                  out: decoded[j]!,
                  live,
                  membersByLeader,
                  calldatas,
                  getSavedInput,
                  codeEvidence,
                  standaloneIndices,
                });
              }
              if (decoded.length === 0) {
                standaloneIndices.push(chunk[0]!);
                for (let j = 1; j < chunk.length; j++) retryTail.push(chunk[j]!);
              } else if (decoded.length < chunk.length) {
                for (let j = decoded.length; j < chunk.length; j++) retryTail.push(chunk[j]!);
              }
            }
            return retryTail;
          }),
        );
        const flatRetry = waveRetryTail.flat();
        if (flatRetry.length > 0) {
          itemsPerCall = Math.max(2, Math.ceil(itemsPerCall / 2));
          batchQueue.push(...flatRetry);
        }
      }

      if (standaloneIndices.length > 0) {
        await Promise.all(
          standaloneIndices.map(async (leaderIdx) => {
            const groupMembers = membersByLeader.get(leaderIdx) ?? [leaderIdx];
            const activeMembers = groupMembers.filter((mIdx) => !live[mIdx]!.settled);
            if (activeMembers.length === 0) return;
            const carrier = live[activeMembers[0]!]!;
            const maxGroupDeadline = Math.max(...activeMembers.map((mIdx) => live[mIdx]!.context.deadlineAtMs));
            const sharedStandaloneCtx: Context =
              activeMembers.length === 1
                ? carrier.context
                : { ...carrier.context, signal: envController.signal, deadlineAtMs: maxGroupDeadline };
            try {
              const res = await this.#simulateSinglePlan(
                carrier.plan,
                sharedStandaloneCtx,
                mdbxFailedLeaders.has(leaderIdx) ? { skipMdbx: true } : undefined,
              );
              for (let k = 0; k < activeMembers.length; k++) {
                const mIdx = activeMembers[k]!;
                const member = live[mIdx]!;
                if (member.settled) continue;
                if (member.context.signal.aborted) {
                  member.settled = true;
                  member.reject(new StateCallAbortedError("final simulation signal aborted", "signal"));
                  continue;
                }
                if (Date.now() >= member.context.deadlineAtMs) {
                  member.settled = true;
                  member.reject(new StateCallAbortedError("final simulation deadline aborted", "deadline"));
                  continue;
                }
                member.settled = true;
                member.resolve(
                  k === 0
                    ? res
                    : this.#cloneResultForFollower(res, {
                        amount: member.amount,
                        context: member.context,
                        scriptHex: member.scriptHex,
                        calldata: calldatas.get(mIdx)!,
                      }),
                );
              }
            } catch (err) {
              for (const mIdx of activeMembers) {
                const member = live[mIdx]!;
                if (member.settled) continue;
                member.settled = true;
                if (member.context.signal.aborted) {
                  member.reject(new StateCallAbortedError("final simulation signal aborted", "signal"));
                } else if (Date.now() >= member.context.deadlineAtMs) {
                  member.reject(new StateCallAbortedError("final simulation deadline aborted", "deadline"));
                } else {
                  member.reject(err);
                }
              }
            }
          }),
        );
      }
    } catch (err) {
      for (const item of live) {
        if (item.settled) continue;
        item.settled = true;
        if (item.context.signal.aborted) {
          item.reject(new StateCallAbortedError("final simulation signal aborted", "signal"));
        } else if (Date.now() >= item.context.deadlineAtMs) {
          item.reject(new StateCallAbortedError("final simulation deadline aborted", "deadline"));
        } else {
          item.reject(err);
        }
      }
    } finally {
      for (const detach of detachFns) detach();
    }
  }

  /** Proves the same whole transaction already ran, not that the head is
   * still current. S5's generation and the post-simulation tip check remain;
   * approved submissions are addressed only to the original target block. */
  reuseAmountSimulation(plan: ResolvedPlan, context: Context, measured: SimulationResult): SimulationResult | null {
    const proof = amountEvidence.get(measured);
    if (!proof || proof.batchOnly === true || proof.issuer !== this || proof.amount !== plan.flashAmount ||
        proof.result.netProfit !== plan.netProfit || proof.result.profitToken !== plan.profitToken) return null;
    // Rebuild from the *current* plan, actor, source, header, code and entry.
    // The diagnostic nonce is part of the exact executed state override: retain
    // that opaque value only; compare the entire resulting request unchanged.
    const request = this.#preparePlanInput(plan, context,
      "diagnosticKey" in proof.input ? proof.input.diagnosticKey : undefined);
    if (!isDeepStrictEqual(proof.input, request)) return null;
    if (context.signal.aborted) throw new StateCallAbortedError("final simulation signal aborted", "signal");
    if (Date.now() >= context.deadlineAtMs) throw new StateCallAbortedError("final simulation deadline aborted", "deadline");
    return proof.result;
  }

  /** Read-only diagnostic replay. Production still owns the latest-head gate. */
  async simulateExecutionInput(input: EthSimulateV1ExecutionInput,
    control: { signal: AbortSignal; deadlineAtMs: number; onSimulationTiming?: Context["onSimulationTiming"] }): Promise<EthSimulateV1SimulationResult> {
    return this.#executeInput(input, control);
  }

  async #executeInput(input: EthSimulateV1ExecutionInput,
    control: { signal: AbortSignal; deadlineAtMs: number; onSimulationTiming?: Context["onSimulationTiming"] }): Promise<EthSimulateV1SimulationResult> {
    const validationStart = performance.now();
    const saved = validateEthSimulateV1ExecutionInput(input);
    if (saved.executor.toLowerCase() !== this.executor.toLowerCase() ||
        saved.owner.toLowerCase() !== this.owner.toLowerCase()) {
      throw new Error("final simulation execution input caller mismatch");
    }
    if (!isDeepStrictEqual(saved.executorRuntimeCode, this.executorRuntimeCode)) {
      throw new Error("final simulation execution input executor code mismatch");
    }
    if ("chainExecutorRuntimeCode" in saved && !isDeepStrictEqual(saved.chainExecutorRuntimeCode, this.chainExecutorRuntimeCode)) {
      throw new Error("final simulation execution input chain executor code mismatch");
    }
    reportPhase(control, { phase: "validate", wallMs: performance.now() - validationStart });
    const { signal, deadlineAtMs } = control;
    if (!Number.isSafeInteger(deadlineAtMs) || !signal) {
      throw new Error("invalid final simulation control or profit token");
    }
    const { profitToken, calldata, scriptHex, simulateParams } = saved;
    const sameBlock = saved.schemaVersion >= 3;
    const codeEvidence = saved.executorRuntimeCode === undefined ? {} : {
      counterfactualExecutorCode: { address: this.executor.toLowerCase(), keccak256: saved.executorRuntimeCode.keccak256 },
    };
    const blockOverrides = simulateParams[0].blockStateCalls[0].blockOverrides;
    const pinnedBlock = simulateParams[1];
    return this.withRpc(control, async request => {
      const legacyPre = "preBalanceParams" in saved
        ? balance(await request(1, "eth_call", saved.preBalanceParams)) : undefined;
      const raw = await request(sameBlock ? 1 : 2, "eth_simulateV1", simulateParams);
      const decodeStart = performance.now();
      try {
      const prefixLen = "prefixCalls" in saved && Array.isArray(saved.prefixCalls) ? saved.prefixCalls.length : 0;
      const block = checkedBlock(raw, pinnedBlock.blockHash, blockOverrides, sameBlock ? prefixLen + 3 : 2);
      if (prefixLen > 0) {
        for (let p = 0; p < prefixLen; p++) {
          const pRec = record(block.calls[p]);
          if (!pRec || (pRec.status !== "0x0" && pRec.status !== "0x1")) {
            throw new Error("invalid final simulation prefix call result");
          }
          if (pRec.status !== "0x1") {
            const cause = Object.assign(new Error("prefix call reverted in simulation"), {
              kind: "revert",
              code: "PREFIX_CALL_REVERTED",
            });
            return {
              ...codeEvidence,
              success: false,
              profitToken,
              grossProfit: 0n,
              gasUsed: 0n,
              netProfit: 0n,
              calldata,
              scriptHex,
              revertReason: "prefix_call_reverted",
              failure: { kind: "revert", code: "PREFIX_CALL_REVERTED", cause },
            };
          }
        }
      }
      const calls = simulateParams[0].blockStateCalls[0].calls;
      const mainIdx = sameBlock ? prefixLen + 1 : 0;
      const main = parseCall(block.calls[mainIdx], quantity(calls[mainIdx]!.gas));
      const pre = sameBlock
        ? observedBalance(parseCall(block.calls[prefixLen], quantity(calls[prefixLen]!.gas))) : legacyPre!;
      const postIndex = sameBlock ? prefixLen + 2 : 1;
      const post = parseCall(block.calls[postIndex], quantity(calls[postIndex]!.gas));
      const postBalance = sameBlock ? observedBalance(post) : (() => {
        if (post.status !== "0x1") throw rpcFailure(post.error);
        return balance(post.returnData);
      })();
      if (main.status === "0x0") {
        const error = record(main.error);
        if (error?.code !== 3) throw rpcFailure(main.error);
        this.recordRevert(saved, main);
        const cause = Object.assign(new Error("final simulation transaction reverted"), {
          kind: "revert", code: "TRANSACTION_REVERTED",
        });
        const result: EthSimulateV1SimulationResult = { ...codeEvidence, success: false, profitToken, grossProfit: 0n, gasUsed: 0n, netProfit: 0n,
          calldata, scriptHex, revertReason: cause.message,
          failure: { kind: "revert", code: "TRANSACTION_REVERTED", cause } };
        Object.defineProperty(result, "revertEvidence", { value: Object.freeze({
          executionInput: saved, returnData: main.returnData as string,
          ...(typeof error.data === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(error.data)
            ? { errorData: error.data } : {}), gasUsed: quantity(main.gasUsed).toString(),
        }) });
        Object.defineProperty(result, "traceRevert", { value: (work: Pick<Context, "signal" | "deadlineAtMs">) =>
          this.traceRevert(saved, main, work) });
        return result;
      }
      const grossProfit = postBalance - pre;
      const simResult = createMeasuredSimResult({
        success: grossProfit > 0n,
        profitToken,
        preProfitTokenBalance: pre,
        grossProfit,
        gasUsed: grossProfit > 0n ? quantity(main.gasUsed) : 0n,
        netProfit: grossProfit,
        calldata,
        scriptHex,
        codeEvidence,
      });
      if (grossProfit > 0n) {
        const rawLogs = Array.isArray(main.logs)
          ? (main.logs as readonly Record<string, unknown>[])
              .filter((l): l is { address: string; topics: string[]; data: string } =>
                typeof l?.address === "string" && Array.isArray(l?.topics) && typeof l?.data === "string")
          : [];
        profitableSimMeta.set(simResult, { input: saved, logs: rawLogs });
      }
      return simResult;
      } finally { reportPhase(control, { phase: "decode", wallMs: performance.now() - decodeStart }); }
    });
  }

  /**
   * Post-final-sim fail-closed static-call lowering for BotVM v2:
   * lowers a verified profitable runtime-amount-flow plan into compact BotVM v2
   * direct opcodes (`0x00`/`0x01`/`0x02`/`0x03`/`0x05`/`0x0a`), verifies the
   * lowered calldata on the exact same pinned block via `eth_simulateV1`, and
   * returns it ONLY if profit >= original and gasUsed < original.
   *
   * Uses a two-tier unified pipeline:
   * 1) Zero-RPC symbolic bytecode lowering (<1ms, works for BlockScan & Backrun)
   * 2) Protocol-agnostic call-tree lowering via debug_traceCall when exotic
   *    callbacks leave unlowered fallback legs (zero hardcoded protocol selectors)
   */
  async tryLowerProfitablePlan(
    plan: ResolvedPlan,
    original: SimulationResult,
    control: { signal: AbortSignal; deadlineAtMs: number },
  ): Promise<SimulationResult> {
    if (
      !this.staticLoweringEnabled ||
      this.v4DynamicOpcodesEnabled ||
      isBotVmV4CompactDynamicScript(original.scriptHex) ||
      !original.success ||
      original.netProfit <= 0n ||
      original.gasUsed <= 0n
    ) {
      return original;
    }
    const meta = profitableSimMeta.get(original);
    if (!meta) return original;
    if (control.signal.aborted || Date.now() >= control.deadlineAtMs) return original;

    try {
      const saved = meta.input;
      const origScriptBytes = fastHexBytes(saved.scriptHex);
      const pinnedBlock = saved.simulateParams[1];
      const prefixCalls = "prefixCalls" in saved && Array.isArray(saved.prefixCalls) && saved.prefixCalls.length > 0
        ? (saved.prefixCalls as readonly EthSimulateV1PrefixCall[])
        : undefined;
      const extraStateDiffOverrides =
        "extraStateDiffOverrides" in saved &&
        isNonEmptyStateDiffOverrides(saved.extraStateDiffOverrides as SanitizedStateDiffOverrides | undefined)
          ? (saved.extraStateDiffOverrides as SanitizedStateDiffOverrides)
          : undefined;
      const blockFeeRecipient =
        "blockFeeRecipient" in saved && typeof saved.blockFeeRecipient === "string"
          ? saved.blockFeeRecipient
          : undefined;

      // Lazily verify & cache warm MaxUint256 allowances AND any zero-patch STATICCALLs
      // needed by legs that would otherwise fall back to 0x0e (0 RPCs when all legs already lower).
      const [, resolvedStaticCalls] = await Promise.all([
        warmPlanAllowances({
          planRoot: plan.root,
          executor: this.executor,
          warmAllowanceCache: this.warmAllowanceCache,
          signal: control.signal,
          deadlineAtMs: control.deadlineAtMs,
          readAllowance: async (token, callDataHex) => {
            const rawHex = await this.withRpc(control, (request) =>
              request(1, "eth_call", [{ to: token, data: callDataHex }, pinnedBlock]),
            );
            return typeof rawHex === "string" ? rawHex : null;
          },
        }),
        warmPlanStaticCalls({
          root: plan.root,
          executor: this.executor,
          netProfit: original.netProfit,
          logs: meta.logs,
          warmAllowances: this.warmAllowanceCache,
          blockKey: saved.source.hash.toLowerCase(),
          immutableCache: this.immutableStaticCallCache,
          blockCache: this.blockStaticCallCache,
          signal: control.signal,
          deadlineAtMs: control.deadlineAtMs,
          readStaticCall: async (target, callDataHex) => {
            const rawHex = await this.withRpc(control, (request) =>
              request(1, "eth_call", [{ to: target, data: callDataHex }, pinnedBlock]),
            );
            return typeof rawHex === "string" ? rawHex : null;
          },
        }),
      ]);

      const effectiveCode =
        saved.executorRuntimeCode?.code ??
        ("chainExecutorRuntimeCode" in saved ? saved.chainExecutorRuntimeCode?.code : undefined);

      const candidates = await buildLoweredBotVmCandidates({
        root: plan.root,
        compiledRootScript: origScriptBytes,
        executor: this.executor,
        netProfit: original.netProfit,
        logs: meta.logs,
        warmAllowances: this.warmAllowanceCache,
        ...(resolvedStaticCalls ? { resolvedStaticCalls } : {}),
        ...(original.preProfitTokenBalance !== undefined
          ? { preProfitTokenBalance: original.preProfitTokenBalance }
          : {}),
        effectiveExecutorCode: effectiveCode,
        preferRawEntry: this.preferRawEntry,
        // Single-tx debug_traceCall cannot replay victim prefixCalls state; Tier-1 symbolic lowering covers overlay mode in <1ms.
        allowTier2CallTree: prefixCalls === undefined,
        fetchCallTrace: async () => {
          if (Date.now() + 250 >= control.deadlineAtMs || control.signal.aborted) return null;
          const remaining = Math.min(2_000, control.deadlineAtMs - Date.now() - 100);
          if (remaining <= 50) return null;
          const block = saved.simulateParams[0].blockStateCalls[0];
          const tx = block.calls[saved.schemaVersion >= 3 ? 1 : 0];
          const traceResp = await postJsonRpc(
            this.rpcUrl,
            {
              jsonrpc: "2.0",
              id: 1,
              method: "debug_traceCall",
              params: [
                tx,
                saved.simulateParams[1],
                {
                  tracer: "callTracer",
                  timeout: "2s",
                  stateOverrides: block.stateOverrides,
                  blockOverrides: block.blockOverrides,
                },
              ],
            },
            AbortSignal.any([control.signal, AbortSignal.timeout(Math.ceil(remaining))]),
          );
          const traceBody = record(traceResp.body);
          const rawTrace = traceResp.statusCode === 200 && !traceBody?.error ? traceBody?.result : null;
          if (rawTrace && typeof rawTrace === "object" && !(rawTrace as Record<string, unknown>).error) {
            return rawTrace as BotVmCallTraceFrame;
          }
          return null;
        },
      });

      if (candidates.length === 0 || control.signal.aborted || Date.now() >= control.deadlineAtMs) {
        return original;
      }

      const header: BlockScanObservedHeader = {
        number: Number(saved.sourceHeader.number),
        hash: saved.sourceHeader.hash,
        parentHash: saved.sourceHeader.parentHash,
        timestamp: Number(saved.sourceHeader.timestamp),
        baseFeePerGas: BigInt(saved.sourceHeader.baseFeePerGas),
        gasUsed: BigInt(saved.sourceHeader.gasUsed),
        gasLimit: BigInt(saved.sourceHeader.gasLimit),
        transactionHashes: [],
      };
      const diagnosticKey =
        "diagnosticKey" in saved && typeof saved.diagnosticKey === "string"
          ? saved.diagnosticKey
          : undefined;

      const buildCandInput = (cand: (typeof candidates)[number]) =>
        buildEthSimulateV1ExecutionInput({
          source: saved.source,
          header,
          executor: this.executor,
          owner: this.owner,
          profitToken: saved.profitToken,
          scriptHex: cand.scriptHex,
          ...(cand.executionEntry === "raw" ? { executionEntry: "raw" as const } : {}),
          ...(saved.executorRuntimeCode ? { executorRuntimeCode: saved.executorRuntimeCode } : {}),
          ...("chainExecutorRuntimeCode" in saved && saved.chainExecutorRuntimeCode
            ? { chainExecutorRuntimeCode: saved.chainExecutorRuntimeCode }
            : {}),
          ...(diagnosticKey ? { diagnosticKey } : {}),
          ...(prefixCalls ? { prefixCalls } : {}),
          ...(extraStateDiffOverrides ? { extraStateDiffOverrides } : {}),
          ...(blockFeeRecipient ? { blockFeeRecipient } : {}),
        });

      const settled = await Promise.allSettled(
        candidates.map(async (cand) => ({
          cand,
          sim: await this.#executeInput(buildCandInput(cand), control),
        })),
      );
      if (control.signal.aborted) {
        throw new StateCallAbortedError("final simulation signal aborted", "signal");
      }

      let best: { readonly cand: (typeof candidates)[number]; readonly sim: EthSimulateV1SimulationResult } | null = null;
      let firstNonAbortErr: unknown;
      for (const entry of settled) {
        if (entry.status === "rejected") {
          if (entry.reason instanceof StateCallAbortedError && Date.now() >= control.deadlineAtMs) {
            throw entry.reason;
          }
          if (firstNonAbortErr === undefined) firstNonAbortErr = entry.reason;
          continue;
        }
        const { cand, sim } = entry.value;
        if (
          sim.success &&
          sim.netProfit >= original.netProfit &&
          sim.gasUsed > 0n &&
          sim.gasUsed < original.gasUsed &&
          (!best || sim.gasUsed < best.sim.gasUsed)
        ) {
          best = { cand, sim };
        }
      }
      if (best) {
        const { cand, sim: loweredSim } = best;
        const origPreRefund = getPreRefundInnerGasUsed(original);
        if (origPreRefund !== undefined && getPreRefundInnerGasUsed(loweredSim) === undefined && !Object.isFrozen(loweredSim)) {
          const loweredUpperBound = (loweredSim.gasUsed * 5n + 3n) / 4n;
          const preservedPreRefund = origPreRefund < loweredUpperBound ? origPreRefund : loweredUpperBound;
          Object.defineProperty(loweredSim, "preRefundInnerGasUsed", {
            value: preservedPreRefund,
            enumerable: false,
            writable: false,
            configurable: false,
          });
        }
        const savedGas = original.gasUsed - loweredSim.gasUsed;
        staticLoweringReceipts.set(loweredSim, Object.freeze({
          mode: cand.label,
          originalBytes: origScriptBytes.length,
          loweredBytes: cand.script.length,
          originalGasUsed: original.gasUsed,
          loweredGasUsed: loweredSim.gasUsed,
          savedGas,
        }));
        console.log(
          `[searcher/static-lowering] block=${saved.source.number} mode=${cand.label} ` +
            `bytes=${origScriptBytes.length}->${cand.script.length} ` +
            `gas=${original.gasUsed}->${loweredSim.gasUsed} saved=${savedGas} ` +
            `profit=${loweredSim.netProfit}`,
        );
        return loweredSim;
      }
      if (firstNonAbortErr !== undefined) {
        throw firstNonAbortErr;
      }
      return original;
    } catch (error) {
      if (control.signal.aborted || error instanceof StateCallAbortedError) throw error;
      this.loweringErrorCount++;
      const now = Date.now();
      if (this.loweringErrorCount <= 5 || now - this.lastLoweringErrorWarnAtMs >= 10_000) {
        this.lastLoweringErrorWarnAtMs = now;
        const msg = error instanceof Error ? error.message : String(error);
        console.warn(`[searcher/static-lowering] error count=${this.loweringErrorCount} reason=${msg}`);
      }
      return original;
    }
  }

  /** Startup observation only: one native seed, one production transaction,
   * and actual per-leg receipts. Intermediate token state is never overridden.
   * This does not change final simulation, profitability or rejection policy. */
  async simulateStartupPrefix(
    input: StartupPrefixInput & {
      source: CanonicalSource;
      header: BlockScanObservedHeader;
      prefixCalls?: readonly EthSimulateV1PrefixCall[];
      extraStateDiffOverrides?: SanitizedStateDiffOverrides;
      blockFeeRecipient?: string;
    },
    control: Pick<Context, "signal" | "deadlineAtMs">,
  ): Promise<StartupPrefixExecutionResult> {
    const compiled = compileStartupPrefix(input, this.executor);
    if ([this.owner, this.executor, OBSERVER, OBSERVER_SENDER].some(address =>
      address.toLowerCase() === compiled.recorder.toLowerCase())) throw new Error("startup prefix observer collision");
    const key = `0x${randomBytes(32).toString("hex")}`;
    const saved = buildEthSimulateV1ExecutionInput({ source: input.source, header: input.header,
      executor: this.executor, owner: this.owner, profitToken: input.legs.at(-1)?.tokenOut ?? this.executor,
      scriptHex: compiled.scriptHex,
      ...(this.executorRuntimeCode ? { executorRuntimeCode: this.executorRuntimeCode } : {}),
      ...(this.preferRawEntry && canUseRawExecuteCalldata(getBytes(compiled.scriptHex)) ? { executionEntry: "raw" as const } : {}) });
    const rawBlock = saved.simulateParams[0].blockStateCalls[0];
    let normalizedFeeRecipient: string | undefined;
    if (input.blockFeeRecipient !== undefined) {
      if (
        typeof input.blockFeeRecipient !== "string" ||
        !ADDRESS.test(input.blockFeeRecipient) ||
        input.blockFeeRecipient.toLowerCase() === ZERO_ADDRESS
      ) {
        throw new Error("invalid final simulation feeRecipient");
      }
      normalizedFeeRecipient = input.blockFeeRecipient.toLowerCase();
    }
    const block = normalizedFeeRecipient
      ? { ...rawBlock, blockOverrides: { ...rawBlock.blockOverrides, feeRecipient: normalizedFeeRecipient } }
      : rawBlock;
    const normalizedPrefix = normalizePrefixCalls(input.prefixCalls, block.blockOverrides.baseFeePerGas);
    const prefixLen = normalizedPrefix.length;
    // The diagnostic slot only changes failure envelopes on supporting
    // production executors. Missing support yields an unattributed revert.
    // No executable code is silently substituted when the caller supplied none.
    const internalOverrides = { [this.owner]: { balance: hex(OWNER_GAS_BALANCE) },
      [this.executor]: { balance: hex(compiled.amount),
        ...(this.executorRuntimeCode ? { code: this.executorRuntimeCode.code } : {}),
        stateDiff: { [HOP_DIAGNOSTIC_SLOT]: key } },
      [compiled.recorder]: { code: compiled.recorderCode } };
    const stateOverrides = isNonEmptyStateDiffOverrides(input.extraStateDiffOverrides)
      ? mergeExternalStateDiffWithInternal(
          input.extraStateDiffOverrides,
          internalOverrides,
          [this.owner, this.executor, OBSERVER, OBSERVER_SENDER, compiled.recorder],
        )
      : internalOverrides;
    const { perCallGas: singleStartupGas } = computeBatchBudgetAfterPrefix(
      input.header.gasLimit,
      normalizedPrefix,
      1,
    );
    const mainStartupCall =
      prefixLen > 0 && singleStartupGas !== TX_GAS
        ? { ...block.calls[1], gas: hex(singleStartupGas) }
        : block.calls[1];
    const calls = prefixLen > 0 ? [...normalizedPrefix, mainStartupCall] : [block.calls[1]];
    const params = [{ ...saved.simulateParams[0], blockStateCalls: [{ ...block, stateOverrides,
      calls,
    }] }, saved.simulateParams[1]];
    return this.withRpc(control, async request => {
      const result = checkedBlock(await request(1, "eth_simulateV1", params), saved.source.hash, block.blockOverrides, prefixLen + 1);
      for (let p = 0; p < prefixLen; p++) {
        const pRec = record(result.calls[p]);
        if (!pRec || (pRec.status !== "0x0" && pRec.status !== "0x1")) {
          throw new Error("invalid final simulation prefix call result");
        }
        if (pRec.status !== "0x1") {
          return Object.freeze({
            kind: "revert" as const,
            returnData: "0x",
            gasUsed: 0n,
            targetBlock: saved.source.number + 1,
            scriptHash: fastKeccak256Bytes(compiled.scriptBytes),
            inputFundingMode: "native-prefix" as const,
            receipts: [],
            failure: { hop: -1, callTarget: ZERO_ADDRESS, reason: "prefix_call_reverted" },
          });
        }
      }
      const main = parseCall(result.calls[prefixLen], singleStartupGas);
      if (main.status === "0x0" && record(main.error)?.code !== 3) throw rpcFailure(main.error);
      const success = main.status === "0x1";
      return Object.freeze({ kind: success ? "success" : "revert", returnData: main.returnData as string,
        gasUsed: quantity(main.gasUsed), targetBlock: saved.source.number + 1,
        scriptHash: fastKeccak256Bytes(compiled.scriptBytes), inputFundingMode: "native-prefix",
        receipts: success ? startupPrefixReceipts(main.logs, compiled) : [],
        ...(success ? {} : { failure: startupPrefixFailure(main.returnData as string, record(main.error)?.data, key, compiled) }) });
    });
  }

  /**
   * Coalesces up to ~90 isolated startup/dirty-pool prefix simulations into a
   * single eth_simulateV1 RPC via child-frame revert-rollback (BatchProbe).
   * Preserves bit-for-bit identical receipts, scriptHashes, and authenticated
   * hop failure attribution as simulateStartupPrefix, with automatic standalone
   * fallback for any oversized or near-gas-cap item.
   */
  async simulateStartupPrefixBatch(
    inputs: readonly StartupPrefixInput[],
    context: {
      source: CanonicalSource;
      header: BlockScanObservedHeader;
      prefixCalls?: readonly EthSimulateV1PrefixCall[];
      extraStateDiffOverrides?: SanitizedStateDiffOverrides;
      blockFeeRecipient?: string;
    },
    control: Pick<Context, "signal" | "deadlineAtMs" | "onSimulationTiming"> & {
      readonly onItemResult?: (index: number, result: StartupPrefixExecutionResult) => void;
      readonly onBatchMetrics?: (metrics: StartupPrefixBatchMetrics) => void;
      readonly localR2Runner?: StateStreamLocalR2Runner;
    },
    initialItemsPerCall = STARTUP_BATCH_MAX_ITEMS_PER_CALL,
  ): Promise<readonly StartupPrefixExecutionResult[]> {
    if (inputs.length === 0) return [];
    const activeLocalRunner = control.localR2Runner ?? this.localR2Runner;
    const activeMdbxBridge =
      this.mdbxBridge !== undefined ? this.mdbxBridge : getConfiguredRustRevmStateBridge();
    let metricPrepareMs = 0;
    let metricEnvelopes = 0;
    let metricCalls = 0;
    let metricRpcCount = 0;
    let metricRpcWaves = 0;
    let metricRetryTailCount = 0;
    let metricStandaloneCount = 0;
    let metricRpcCriticalPathMs = 0;
    let metricRpcMaxMs = 0;
    let metricLocalHitEnvelopes = 0;
    let metricLocalMissEnvelopes = 0;
    let metricLocalFallbackEnvelopes = 0;
    let metricLocalExecMs = 0;
    const emitBatchMetrics = () => {
      if (!control.onBatchMetrics) return;
      try {
        control.onBatchMetrics({
          prepareMs: metricPrepareMs,
          envelopes: metricEnvelopes,
          calls: metricCalls,
          rpcCount: metricRpcCount,
          rpcWaves: metricRpcWaves,
          retryTailCount: metricRetryTailCount,
          standaloneCount: metricStandaloneCount,
          rpcCriticalPathMs: metricRpcCriticalPathMs,
          rpcMaxMs: metricRpcMaxMs,
          ...(metricLocalHitEnvelopes > 0 ? { localHitEnvelopes: metricLocalHitEnvelopes } : {}),
          ...(metricLocalMissEnvelopes > 0 ? { localMissEnvelopes: metricLocalMissEnvelopes } : {}),
          ...(metricLocalFallbackEnvelopes > 0 ? { localFallbackEnvelopes: metricLocalFallbackEnvelopes } : {}),
          ...(metricLocalExecMs > 0 ? { localExecMs: metricLocalExecMs } : {}),
        });
      } catch {
        /* Diagnostics cannot change execution. */
      }
    };
    if (
      inputs.length === 1 &&
      !(
        (!context.prefixCalls || context.prefixCalls.length === 0) &&
        ((activeLocalRunner?.mode === "on" && activeLocalRunner.isInProcess) ||
          Boolean(activeMdbxBridge?.available))
      )
    ) {
      const rpcStart = performance.now();
      const releaseP0 = activeLocalRunner?.enterPriorityWork("p0");
      try {
        const single = await this.simulateStartupPrefix({ ...inputs[0]!, ...context }, control);
        const wallMs = performance.now() - rpcStart;
        metricRpcCount = 1;
        metricRpcWaves = 1;
        metricStandaloneCount = 1;
        metricRpcCriticalPathMs = wallMs;
        metricRpcMaxMs = wallMs;
        control.onItemResult?.(0, single);
        return [single];
      } finally {
        releaseP0?.();
        emitBatchMetrics();
      }
    }
    let parallelCtrl: AbortController | undefined;
    let onParentStartupAbort: (() => void) | undefined;
    let upfrontFirstError: unknown;
    let hasUpfrontError = false;
    let upfrontStandalonePromise: Promise<unknown> | undefined;
    try {
    const prepareStart = performance.now();
    const recordItem = (idx: number, res: StartupPrefixExecutionResult): void => {
      results[idx] = res;
      control.onItemResult?.(idx, res);
    };
    const results = new Array<StartupPrefixExecutionResult | undefined>(inputs.length);
    const prepared = new Map<number, CompiledStartupBatchItem>();
    const preparedSingleCalldata = new Map<number, string>();
    const upfrontStandaloneIndices: number[] = [];
    const standaloneIndices: number[] = [];
    const batchQueue: number[] = [];

    for (let i = 0; i < inputs.length; i++) {
      const entry = this.prepareStartupEntry(inputs[i]!);
      if (!entry) {
        upfrontStandaloneIndices.push(i);
      } else {
        prepared.set(i, entry.item);
        preparedSingleCalldata.set(i, entry.singleCalldataHex);
        batchQueue.push(i);
      }
    }
    metricStandaloneCount += upfrontStandaloneIndices.length;

    parallelCtrl = upfrontStandaloneIndices.length > 0 && batchQueue.length > 0
      ? new AbortController()
      : undefined;
    onParentStartupAbort = parallelCtrl
      ? () => parallelCtrl!.abort(control.signal.reason)
      : undefined;
    if (parallelCtrl && onParentStartupAbort) {
      if (control.signal.aborted) parallelCtrl.abort(control.signal.reason);
      else control.signal.addEventListener("abort", onParentStartupAbort, { once: true });
    }
    const branchControl = parallelCtrl ? { ...control, signal: parallelCtrl.signal } : control;
    upfrontStandalonePromise =
      upfrontStandaloneIndices.length > 0
        ? Promise.all(
            upfrontStandaloneIndices.map(async (idx) => {
              const rpcStart = performance.now();
              metricRpcCount++;
              const res = await this.simulateStartupPrefix({ ...inputs[idx]!, ...context }, branchControl);
              metricRpcMaxMs = Math.max(metricRpcMaxMs, performance.now() - rpcStart);
              recordItem(idx, res);
            }),
          ).catch((err) => {
            if (!hasUpfrontError) {
              hasUpfrontError = true;
              upfrontFirstError = err;
            }
            if (parallelCtrl && !parallelCtrl.signal.aborted) parallelCtrl.abort(err);
            throw err;
          })
        : undefined;
    upfrontStandalonePromise?.catch(() => {});

    let normalizedBatchFeeRecipient: string | undefined;
    if (context.blockFeeRecipient !== undefined) {
      if (
        typeof context.blockFeeRecipient !== "string" ||
        !ADDRESS.test(context.blockFeeRecipient) ||
        context.blockFeeRecipient.toLowerCase() === ZERO_ADDRESS
      ) {
        throw new Error("invalid final simulation feeRecipient");
      }
      normalizedBatchFeeRecipient = context.blockFeeRecipient.toLowerCase();
    }

    let templateSaved: EthSimulateV1ExecutionInput | undefined;
    if (batchQueue.length > 0) {
      // `buildEthSimulateV1ExecutionInput` depends ONLY on `(source, header, executor, owner, executorRuntimeCode)`
      // (NOT per-frame `extraStateDiffOverrides`, `prefixCalls`, or `feeRecipient`), so cache strictly per block
      // to avoid re-validating & copying 48 KiB `executorRuntimeCode` on every 100ms State-Stream frame!
      const templateKey = [
        context.source.number,
        context.source.hash.toLowerCase(),
        context.source.generation,
        context.header.hash.toLowerCase(),
        context.header.parentHash.toLowerCase(),
        context.header.timestamp,
        context.header.baseFeePerGas?.toString() ?? "",
        context.header.gasUsed.toString(),
        context.header.gasLimit.toString(),
      ].join(":");
      if (this.cachedStartupTemplate?.key === templateKey) {
        templateSaved = this.cachedStartupTemplate.saved;
      } else {
        templateSaved = buildEthSimulateV1ExecutionInput({
          source: context.source,
          header: context.header,
          executor: this.executor,
          owner: this.owner,
          profitToken: this.executor,
          scriptHex: "0x05",
          ...(this.executorRuntimeCode ? { executorRuntimeCode: this.executorRuntimeCode } : {}),
        });
        this.cachedStartupTemplate = { key: templateKey, saved: templateSaved };
      }
    }

    const normalizedPrefix = templateSaved
      ? normalizePrefixCalls(context.prefixCalls, templateSaved.simulateParams[0].blockStateCalls[0].blockOverrides.baseFeePerGas)
      : [];
    const prefixLen = normalizedPrefix.length;
    const bulkBatchMode = prefixLen === 0 && process.env.SEARCHER_STARTUP_BATCH_BULK_MODE === "1";
    // Keep full 16.77M per-call EIP-7825 TX_GAS headroom (max 3 calls = 50.3M total) even in bulk
    // mode so heavy multi-hop swaps never starve or trigger Alchemy RPC execution timeouts, while
    // allowing up to 40 items/call (120 items/envelope) for offline CU efficiency.
    const { maxCallsPerSim, perCallGas: startupPerCallGas } = computeBatchBudgetAfterPrefix(
      context.header.gasLimit,
      normalizedPrefix,
      STARTUP_BATCH_MAX_CALLS_PER_SIM,
    );

    const maxItemsCap = bulkBatchMode ? 48 : STARTUP_BATCH_MAX_ITEMS_PER_CALL;
    let itemsPerCall = Math.max(
      2,
      Math.min(maxItemsCap, bulkBatchMode && initialItemsPerCall === STARTUP_BATCH_MAX_ITEMS_PER_CALL ? 40 : initialItemsPerCall),
    );
    const recorderCode = batchQueue.length > 0 ? this.batchRecorderCode : "";
    const ownerProbeCode = batchQueue.length > 0 ? this.batchProbeOwnerCode : "";
    const useLocalR2 = Boolean(
      prefixLen === 0 && activeLocalRunner && activeLocalRunner.mode !== "off" && batchQueue.length > 0,
    );
    const localCodeBundles = useLocalR2 && activeLocalRunner
      ? {
          ownerBundleId: activeLocalRunner.registerCodeBundle(ownerProbeCode),
          recorderBundleId: activeLocalRunner.registerCodeBundle(recorderCode),
          ...(this.executorRuntimeCode
            ? { botvmBundleId: activeLocalRunner.registerCodeBundle(this.executorRuntimeCode.code) }
            : {}),
        }
      : undefined;
    const requiredLocalBundleIds: string[] = localCodeBundles
      ? [
          localCodeBundles.ownerBundleId,
          localCodeBundles.recorderBundleId,
          ...(localCodeBundles.botvmBundleId ? [localCodeBundles.botvmBundleId] : []),
        ]
      : [];
    let shadowCapture:
      | {
          readonly targetEnv: LocalR2TargetEnv;
          readonly localEnvelopes: readonly LocalR2Envelope[];
          readonly waveEnvelopes: readonly number[][][];
          readonly diagKeys: readonly string[];
        }
      | undefined;
    let waveIdx = 0;

    // Phase 2 Fast Path (8-Core Parallel Read-Only Reth MDBX Dirty-Edge Pricing):
    // Gated by SEARCHER_HOT_ENGINE_MODE=mdbx or SEARCHER_MDBX_STATE_DB=1 (or explicit options.mdbxBridge).
    // Fails closed immediately to existing localR2Runner / eth_simulateV1 RPC on stale tip, state masking, or concurrent commit.
    if (
      prefixLen === 0 &&
      activeMdbxBridge?.available &&
      templateSaved &&
      batchQueue.length > 0 &&
      !branchControl.signal.aborted &&
      (branchControl.deadlineAtMs === undefined || Date.now() < branchControl.deadlineAtMs)
    ) {
      const mdbxOwnerBundleId = activeMdbxBridge.registerCodeBundle(ownerProbeCode);
      const mdbxRecorderBundleId = activeMdbxBridge.registerCodeBundle(recorderCode);
      const mdbxBotvmBundleId = this.executorRuntimeCode
        ? activeMdbxBridge.registerCodeBundle(this.executorRuntimeCode.code)
        : null;
      if (
        mdbxOwnerBundleId &&
        mdbxRecorderBundleId &&
        (!this.executorRuntimeCode || mdbxBotvmBundleId)
      ) {
        const rawBlock = templateSaved.simulateParams[0].blockStateCalls[0];
        const callGasPrice = Number(BigInt(rawBlock.blockOverrides.baseFeePerGas));
        const localKey = this.localStartupDiagKey;
        const allRecordersLower = batchQueue.map((idx) => prepared.get(idx)!.compiled.recorder.toLowerCase());
        const validatedExtra = validateSanitizedStateDiffOverrides(
          context.extraStateDiffOverrides,
          [this.owner, this.executor, OBSERVER, OBSERVER_SENDER, ...allRecordersLower],
        );
        const sharedOvs: MdbxAccountOverride[] = [
          {
            address: this.owner,
            balance: hex(OWNER_GAS_BALANCE),
            codeBundleId: mdbxOwnerBundleId,
          },
          {
            address: this.executor,
            balance: "0x0",
            ...(mdbxBotvmBundleId ? { codeBundleId: mdbxBotvmBundleId } : {}),
            stateDiff: [[HOP_DIAGNOSTIC_SLOT, localKey]],
          },
        ];
        if (validatedExtra) {
          for (const entry of toLocalStateDiffAccountOverrides(validatedExtra)) {
            sharedOvs.push({
              address: entry.address,
              stateDiff: entry.stateDiff as Array<[string, string]>,
            });
          }
        }
        const mdbxEdges: MdbxDirtyEdgeProbeInput[] = batchQueue.map((idx) => {
          const item = prepared.get(idx)!;
          return {
            id: `p${idx}`,
            from: this.owner,
            to: this.owner,
            data:
              preparedSingleCalldata.get(idx) ??
              this.#singleProbeCalldataByItem.get(item) ??
              encodeStartupBatchCalldata([item], STARTUP_BATCH_ITEM_GAS_CAP),
            value: "0x0",
            gasLimit: Number(startupPerCallGas),
            gasPrice: callGasPrice,
            recorder: item.compiled.recorder.toLowerCase(),
          };
        });
        const remainMs =
          branchControl.deadlineAtMs !== undefined
            ? Math.trunc(branchControl.deadlineAtMs - Date.now())
            : undefined;
        if (branchControl.signal.aborted) {
          throw new StateCallAbortedError("mdbx dirty-edge pricing aborted", "signal");
        }
        if (remainMs !== undefined && remainMs <= 0) {
          throw new StateCallAbortedError("mdbx dirty-edge pricing deadline exceeded", "deadline");
        }
        const skipWitness = context.extraStateDiffOverrides === undefined;
        const mdbxThreads = skipWitness
          ? resolveMdbxBulkThreads()
          : resolveMdbxHotThreads();
        const mdbxPromise = activeMdbxBridge.tryPriceDirtyEdgesParallel({
          chainId: 1,
          parentNumber: context.header.number,
          parentHash: context.header.hash,
          targetEnv: {
            number: Number(BigInt(rawBlock.blockOverrides.number)),
            timestamp: Number(BigInt(rawBlock.blockOverrides.time)),
            gasLimit: Number(BigInt(rawBlock.blockOverrides.gasLimit)),
            baseFeePerGas: callGasPrice,
            feeRecipient: (normalizedBatchFeeRecipient ?? ZERO_ADDRESS).toLowerCase(),
            excessBlobGas: 0,
          },
          requiredCodeBundleIds: [
            mdbxOwnerBundleId,
            mdbxRecorderBundleId,
            ...(mdbxBotvmBundleId ? [mdbxBotvmBundleId] : []),
          ],
          sharedStateOverrides: sharedOvs,
          defaultRecorderCodeBundleId: mdbxRecorderBundleId,
          harnessAddresses: [this.owner, this.executor],
          edges: mdbxEdges,
          maxThreads: mdbxThreads,
          skipWitness,
          touchedAccountsAware: !skipWitness,
          ...(remainMs !== undefined ? { deadlineMsFromNow: Math.max(1, remainMs) } : {}),
          signal: branchControl.signal,
        });
        mdbxPromise.catch(() => {});
        const mdbxBatch = await new Promise<Awaited<typeof mdbxPromise>>((resolvePromise, rejectPromise) => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const cleanup = () => {
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }
            branchControl.signal.removeEventListener("abort", onAbort);
          };
          const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            rejectPromise(new StateCallAbortedError("mdbx dirty-edge pricing aborted", "signal"));
          };
          if (branchControl.signal.aborted) {
            onAbort();
            return;
          }
          branchControl.signal.addEventListener("abort", onAbort, { once: true });
          if (remainMs !== undefined) {
            timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              cleanup();
              rejectPromise(new StateCallAbortedError("mdbx dirty-edge pricing deadline exceeded", "deadline"));
            }, Math.max(1, remainMs));
          }
          mdbxPromise.then(
            (val) => {
              if (settled) return;
              settled = true;
              cleanup();
              resolvePromise(val);
            },
            (err) => {
              if (settled) return;
              settled = true;
              cleanup();
              rejectPromise(err);
            },
          );
        });
        if (branchControl.signal.aborted) {
          throw new StateCallAbortedError("mdbx dirty-edge pricing aborted", "signal");
        }
        if (branchControl.deadlineAtMs !== undefined && Date.now() >= branchControl.deadlineAtMs) {
          throw new StateCallAbortedError("mdbx dirty-edge pricing deadline exceeded", "deadline");
        }
        metricLocalExecMs += mdbxBatch.kind === "executed" ? mdbxBatch.execMs : 0;
        if (mdbxBatch.kind === "executed" && mdbxBatch.results.length === batchQueue.length) {
          const candidateIndices = batchQueue.splice(0, batchQueue.length);
          const targetBlockNum = templateSaved.source.number + 1;
          for (let i = 0; i < candidateIndices.length; i++) {
            const idx = candidateIndices[i]!;
            const item = prepared.get(idx)!;
            const out = mdbxBatch.results[i]!;
            const witnessOut = out as {
              readonly witnessedSlots?: readonly (readonly [string, string])[];
              readonly touchedAccounts?: readonly string[];
              readonly unwitnessedAccountRead?: boolean;
              readonly revertWitnessEligible?: boolean;
            };
            const hasVerifiedWitness =
              witnessOut.unwitnessedAccountRead !== true &&
              Array.isArray(witnessOut.witnessedSlots) &&
              witnessOut.witnessedSlots.length > 0 &&
              Array.isArray(witnessOut.touchedAccounts) &&
              witnessOut.touchedAccounts.length > 0;
            // Case B (P0-04): Verified deterministic native top-level REVM Revert (status === "0x0",
            // error === "revert", revertWitnessEligible === true, full slot+account witness).
            // Record directly instead of discarding to RPC fallback; Halt/OOG/timeout/unwitnessed
            // status !== "0x1" still falls back cleanly.
            if (
              out.ok &&
              out.status === "0x0" &&
              out.error === "revert" &&
              witnessOut.revertWitnessEligible === true &&
              hasVerifiedWitness
            ) {
              let outerFailure: { hop: number; callTarget: string; reason: string } | undefined;
              try {
                outerFailure = startupPrefixFailure(
                  out.returnData,
                  out.returnData,
                  localKey,
                  item.compiled,
                );
              } catch {
                outerFailure = undefined;
              }
              metricLocalHitEnvelopes++;
              recordItem(
                idx,
                Object.freeze({
                  kind: "revert" as const,
                  returnData: out.returnData,
                  gasUsed: BigInt(out.gasUsed),
                  targetBlock: targetBlockNum,
                  scriptHash: this.#scriptHashFor(item.compiled.scriptBytes),
                  inputFundingMode: "native-prefix" as const,
                  receipts: Object.freeze([]),
                  ...(outerFailure ? { failure: outerFailure } : {}),
                  witnessedSlots: witnessOut.witnessedSlots!,
                  touchedAccounts: witnessOut.touchedAccounts!,
                  unwitnessedAccountRead: false,
                  revertWitnessEligible: true,
                }),
              );
              continue;
            }
            if (!out.ok || out.status !== "0x1") {
              metricLocalFallbackEnvelopes++;
              batchQueue.push(idx);
              continue;
            }
            let decoded: ReturnType<typeof decodeStartupBatchReturnData>;
            try {
              decoded = decodeStartupBatchReturnData(
                out.returnData,
                [item],
                localKey,
                STARTUP_BATCH_ITEM_GAS_CAP,
              );
            } catch {
              metricLocalFallbackEnvelopes++;
              batchQueue.push(idx);
              continue;
            }
            if (decoded.length !== 1) {
              metricLocalFallbackEnvelopes++;
              standaloneIndices.push(idx);
              continue;
            }
            const itemOut = decoded[0]!;
            if (itemOut.nearGasCap) {
              standaloneIndices.push(idx);
              continue;
            }
            // Case A (P0-04): Outer BatchProbe tx succeeded cleanly (out.ok && status === "0x1").
            // When the inner probe reverts (!itemOut.ok), set `revertWitnessEligible` explicitly:
            // true ONLY when !itemOut.nearGasCap AND full slot+account witness is verified (G4).
            const innerRevertEligible =
              !itemOut.ok &&
              !itemOut.nearGasCap &&
              hasVerifiedWitness;
            metricLocalHitEnvelopes++;
            recordItem(
              idx,
              Object.freeze({
                kind: itemOut.ok ? ("success" as const) : ("revert" as const),
                returnData: itemOut.returnData,
                gasUsed: itemOut.gasUsed,
                targetBlock: targetBlockNum,
                scriptHash: this.#scriptHashFor(item.compiled.scriptBytes),
                inputFundingMode: "native-prefix" as const,
                receipts: itemOut.receipts,
                ...(itemOut.ok || !itemOut.failure ? {} : { failure: itemOut.failure }),
                ...(Array.isArray(witnessOut.witnessedSlots)
                  ? { witnessedSlots: witnessOut.witnessedSlots }
                  : {}),
                ...(Array.isArray(witnessOut.touchedAccounts)
                  ? { touchedAccounts: witnessOut.touchedAccounts }
                  : {}),
                ...(typeof witnessOut.unwitnessedAccountRead === "boolean"
                  ? { unwitnessedAccountRead: witnessOut.unwitnessedAccountRead }
                  : {}),
                ...(!itemOut.ok ? { revertWitnessEligible: innerRevertEligible } : {}),
              }),
            );
          }
        }
      }
    }

    // Fast Path (In-Process Local R2 `"on"` mode):
    // Execute 1 isolated 1-probe `LocalR2Envelope` per dirty edge in parallel across 3 Rust threads
    // with a deterministic per-instance `localStartupDiagKey` and top-level `sharedStateOverrides`!
    // Benefits:
    //  1) Each PropAMM edge has an invariant `probe_calls_hash` + `HOP_DIAGNOSTIC_SLOT`, unlocking
    //     ~0.015ms cross-stream (`bombora` <-> `titan-eu`) `ProbeWitnessLru` cache hits!
    //  2) All dirty probes run concurrently across 3 cores instead of serializing 20+ swaps on 1 core.
    //  3) Any cold miss falls back ONLY for that 1 cold edge instead of dragging 20 warm edges to RPC.
    //  4) Zero `JSON.stringify` / remote `stateOverrides` construction on 100% local-hit frames!
    if (
      useLocalR2 &&
      activeLocalRunner?.mode === "on" &&
      activeLocalRunner.isInProcess &&
      localCodeBundles &&
      templateSaved &&
      batchQueue.length > 0
    ) {
      const rawBlock = templateSaved.simulateParams[0].blockStateCalls[0];
      const callGasPrice = Number(BigInt(rawBlock.blockOverrides.baseFeePerGas));
      const localTargetEnv: LocalR2TargetEnv = {
        number: Number(BigInt(rawBlock.blockOverrides.number)),
        timestamp: Number(BigInt(rawBlock.blockOverrides.time)),
        gasLimit: Number(BigInt(rawBlock.blockOverrides.gasLimit)),
        baseFeePerGas: callGasPrice,
        feeRecipient: (normalizedBatchFeeRecipient ?? ZERO_ADDRESS).toLowerCase(),
        excessBlobGas: 0,
      };
      const localKey = this.localStartupDiagKey;
      const allRecordersLower = batchQueue.map((idx) => prepared.get(idx)!.compiled.recorder.toLowerCase());
      const validatedLocalExtra = validateSanitizedStateDiffOverrides(
        context.extraStateDiffOverrides,
        [this.owner, this.executor, OBSERVER, OBSERVER_SENDER, ...allRecordersLower],
      );
      const sharedOverrides: LocalR2AccountOverride[] = [
        {
          address: this.owner,
          balance: hex(OWNER_GAS_BALANCE),
          codeBundleId: localCodeBundles.ownerBundleId,
        },
        {
          address: this.executor,
          balance: "0x0",
          ...(localCodeBundles.botvmBundleId ? { codeBundleId: localCodeBundles.botvmBundleId } : {}),
          stateDiff: [[HOP_DIAGNOSTIC_SLOT, localKey]],
        },
      ];
      if (validatedLocalExtra) {
        for (const entry of toLocalStateDiffAccountOverrides(validatedLocalExtra)) {
          sharedOverrides.push({
            address: entry.address,
            stateDiff: entry.stateDiff as Array<[string, string]>,
          });
        }
      }
      const candidateIndices = batchQueue.splice(0, batchQueue.length);
      const perItemEnvelopes: LocalR2Envelope[] = candidateIndices.map((idx) => {
        const item = prepared.get(idx)!;
        return {
          id: `r2-p${idx}`,
          stateOverrides: [
            {
              address: item.compiled.recorder.toLowerCase(),
              balance: "0x0",
              nonce: 0,
              codeBundleId: localCodeBundles.recorderBundleId,
            },
          ],
          calls: [
            {
              from: this.owner,
              to: this.owner,
              data:
                preparedSingleCalldata.get(idx) ??
                this.#singleProbeCalldataByItem.get(item) ??
                encodeStartupBatchCalldata([item], STARTUP_BATCH_ITEM_GAS_CAP),
              value: "0x0",
              gasLimit: Number(startupPerCallGas),
              gasPrice: callGasPrice,
            },
          ],
        };
      });
      metricPrepareMs = performance.now() - prepareStart;
      const localRes = await activeLocalRunner.runEnvelopes({
        header: context.header,
        targetEnv: localTargetEnv,
        requiredCodeBundleIds: requiredLocalBundleIds,
        sharedStateOverrides: sharedOverrides,
        envelopes: perItemEnvelopes,
        signal: branchControl.signal,
        deadlineAtMs: branchControl.deadlineAtMs,
      });
      metricLocalExecMs += localRes.execMs;
      if (localRes.kind === "executed" && localRes.outcomes.length === candidateIndices.length) {
        const targetBlockNum = templateSaved.source.number + 1;
        for (let i = 0; i < candidateIndices.length; i++) {
          const idx = candidateIndices[i]!;
          const item = prepared.get(idx)!;
          const out = localRes.outcomes[i]!;
          if (!out.ok || out.calls.length !== 1 || out.calls[0]!.status !== "0x1") {
            if (out.cacheMiss) metricLocalMissEnvelopes++;
            metricLocalFallbackEnvelopes++;
            batchQueue.push(idx);
            continue;
          }
          let decoded: ReturnType<typeof decodeStartupBatchReturnData>;
          try {
            decoded = decodeStartupBatchReturnData(
              out.calls[0]!.returnData,
              [item],
              localKey,
              STARTUP_BATCH_ITEM_GAS_CAP,
            );
          } catch {
            metricLocalFallbackEnvelopes++;
            batchQueue.push(idx);
            continue;
          }
          if (decoded.length !== 1) {
            metricLocalFallbackEnvelopes++;
            standaloneIndices.push(idx);
            continue;
          }
          const itemOut = decoded[0]!;
          if (itemOut.nearGasCap) {
            standaloneIndices.push(idx);
            continue;
          }
          metricLocalHitEnvelopes++;
          const comp = item.compiled;
          recordItem(
            idx,
            Object.freeze({
              kind: itemOut.ok ? ("success" as const) : ("revert" as const),
              returnData: itemOut.returnData,
              gasUsed: itemOut.gasUsed,
              targetBlock: targetBlockNum,
              scriptHash: this.#scriptHashFor(comp.scriptBytes),
              inputFundingMode: "native-prefix" as const,
              receipts: itemOut.receipts,
              ...(itemOut.ok || !itemOut.failure ? {} : { failure: itemOut.failure }),
            }),
          );
        }
      } else {
        metricLocalFallbackEnvelopes += candidateIndices.length;
        batchQueue.push(...candidateIndices);
      }
    }

    const fixedEnvelopeOverheadBytes =
      batchQueue.length > 0
        ? (this.executorRuntimeCode?.code.length ?? 0) +
          ownerProbeCode.length +
          (prefixLen > 0 ? JSON.stringify(normalizedPrefix).length : 0) +
          (isNonEmptyStateDiffOverrides(context.extraStateDiffOverrides)
            ? JSON.stringify(context.extraStateDiffOverrides).length
            : 0) +
          4_096
        : 0;
    let activeEnvelopeByteBudget = DEFAULT_MAX_SIMULATE_ENVELOPE_BYTES;
    let activeMaxItemsPerEnvelope = Number.POSITIVE_INFINITY;
    if (metricPrepareMs === 0) {
      metricPrepareMs = performance.now() - prepareStart;
    }
    while (batchQueue.length > 0) {
      if (branchControl.signal.aborted) {
        throw new StateCallAbortedError("startup prefix batch aborted", "signal");
      }
      if (branchControl.deadlineAtMs !== undefined && Date.now() >= branchControl.deadlineAtMs) {
        throw new StateCallAbortedError("startup prefix batch deadline exceeded", "deadline");
      }
      if (batchQueue.length === 1) {
        standaloneIndices.push(batchQueue.shift()!);
        break;
      }
      const waveIndices = batchQueue.splice(0, batchQueue.length);
      const balanced = partitionStartupPrefixEnvelopesByByteBudget(
        waveIndices,
        (idx) => prepared.get(idx)!.compiled.scriptBytes.length * 2 + recorderCode.length + 512,
        maxCallsPerSim,
        itemsPerCall,
        activeEnvelopeByteBudget,
        fixedEnvelopeOverheadBytes,
        activeMaxItemsPerEnvelope,
      );
      if (balanced.standalone.length > 0) {
        standaloneIndices.push(...balanced.standalone);
      }
      const envelopes = balanced.envelopes;
      if (envelopes.length === 0) break;
      const currentWaveIdx = waveIdx++;
      metricRpcWaves++;
      metricEnvelopes += envelopes.length;
      let maxActualChunk = 2;
      for (const env of envelopes) {
        metricCalls += env.length;
        for (const ch of env) {
          if (ch.length > maxActualChunk) maxActualChunk = ch.length;
        }
      }

      const rawBlock = templateSaved!.simulateParams[0].blockStateCalls[0];
      const block = normalizedBatchFeeRecipient
        ? { ...rawBlock, blockOverrides: { ...rawBlock.blockOverrides, feeRecipient: normalizedBatchFeeRecipient } }
        : rawBlock;

      // Build canonical envelope payloads once so local revm-sim and remote Alchemy
      // execute byte-for-byte identical calls, diagnostic keys, and stateDiff overlays.
      const wavePayloads = envelopes.map((callChunks, envIdx) => {
        const key = `0x${randomBytes(32).toString("hex")}`;
        const internalOverrides: Record<string, unknown> = {
          [this.owner]: {
            balance: hex(OWNER_GAS_BALANCE),
            code: ownerProbeCode,
          },
          [this.executor]: {
            balance: "0x0",
            ...(this.executorRuntimeCode ? { code: this.executorRuntimeCode.code } : {}),
            stateDiff: { [HOP_DIAGNOSTIC_SLOT]: key },
          },
        };
        const protectedAddrs: string[] = [this.owner, this.executor, OBSERVER, OBSERVER_SENDER];
        const uniqueRecorders = new Set<string>();
        const batchCalls = callChunks.map((chunk) => {
          const items = chunk.map((idx) => {
            const item = prepared.get(idx)!;
            internalOverrides[item.compiled.recorder] = { code: recorderCode };
            protectedAddrs.push(item.compiled.recorder);
            uniqueRecorders.add(item.compiled.recorder.toLowerCase());
            return item;
          });
          return {
            from: this.owner,
            to: this.owner,
            data: encodeStartupBatchCalldata(items, STARTUP_BATCH_ITEM_GAS_CAP),
            value: "0x0",
            gas: hex(startupPerCallGas),
            gasPrice: block.blockOverrides.baseFeePerGas,
          };
        });
        const stateOverrides = isNonEmptyStateDiffOverrides(context.extraStateDiffOverrides)
          ? mergeExternalStateDiffWithInternal(
              context.extraStateDiffOverrides,
              internalOverrides,
              protectedAddrs,
            )
          : internalOverrides;

        let localEnvelope: LocalR2Envelope | undefined;
        if (localCodeBundles) {
          const protectedSet = new Set(protectedAddrs.map((a) => a.toLowerCase()));
          const localOverrides: LocalR2AccountOverride[] = [
            {
              address: this.owner,
              balance: hex(OWNER_GAS_BALANCE),
              codeBundleId: localCodeBundles.ownerBundleId,
            },
            {
              address: this.executor,
              balance: "0x0",
              ...(localCodeBundles.botvmBundleId ? { codeBundleId: localCodeBundles.botvmBundleId } : {}),
              stateDiff: [[HOP_DIAGNOSTIC_SLOT, key]],
            },
          ];
          for (const rec of uniqueRecorders) {
            // Synthetic counterfactual recorder has zero balance & nonce; setting all 3 fields
            // satisfies strict P0-2 cache-only override validation without inventing real account state.
            localOverrides.push({
              address: rec,
              balance: "0x0",
              nonce: 0,
              codeBundleId: localCodeBundles.recorderBundleId,
            });
          }
          // Derive external stateDiff directly from the already-sanitized `stateOverrides`
          // produced by `mergeExternalStateDiffWithInternal` so WETH/precompile/protected
          // filtering is 100% identical between local revm-sim and remote eth_simulateV1.
          for (const [addr, rawOv] of Object.entries(stateOverrides)) {
            if (protectedSet.has(addr.toLowerCase())) continue;
            const ovRec = rawOv as { stateDiff?: Readonly<Record<string, string>> } | undefined;
            if (!ovRec?.stateDiff) continue;
            const diffPairs = Object.entries(ovRec.stateDiff) as Array<[string, string]>;
            if (diffPairs.length > 0) {
              localOverrides.push({ address: addr, stateDiff: diffPairs });
            }
          }
          const callGasPrice = Number(BigInt(block.blockOverrides.baseFeePerGas));
          localEnvelope = {
            id: `w${currentWaveIdx}-e${envIdx}`,
            stateOverrides: localOverrides,
            calls: batchCalls.map((c) => ({
              from: c.from,
              to: c.to,
              data: c.data,
              value: c.value,
              gasLimit: Number(startupPerCallGas),
              gasPrice: callGasPrice,
            })),
          };
        }
        return { callChunks, key, batchCalls, stateOverrides, localEnvelope };
      });

      const localTargetEnv: LocalR2TargetEnv | undefined = localCodeBundles
        ? {
            number: Number(BigInt(block.blockOverrides.number)),
            timestamp: Number(BigInt(block.blockOverrides.time)),
            gasLimit: Number(BigInt(block.blockOverrides.gasLimit)),
            baseFeePerGas: Number(BigInt(block.blockOverrides.baseFeePerGas)),
            feeRecipient: (normalizedBatchFeeRecipient ?? ZERO_ADDRESS).toLowerCase(),
            excessBlobGas: 0,
          }
        : undefined;

      if (
        useLocalR2 &&
        activeLocalRunner?.mode === "shadow" &&
        currentWaveIdx === 0 &&
        localTargetEnv &&
        wavePayloads.every((p) => p.localEnvelope !== undefined)
      ) {
        shadowCapture = {
          targetEnv: localTargetEnv,
          localEnvelopes: wavePayloads.map((p) => p.localEnvelope!),
          waveEnvelopes: envelopes,
          diagKeys: wavePayloads.map((p) => p.key),
        };
      }

      const waveRetryTail: number[][] = [];
      let remoteEnvelopeIndices = wavePayloads.map((_, i) => i);

      // Stage 2 ("on" mode, non-inproc IPC fallback): attempt cache-only local revm-sim execution;
      // in-process mode already executed 1-item witness envelopes above and pushed only missed items back to `batchQueue`.
      if (
        useLocalR2 &&
        activeLocalRunner?.mode === "on" &&
        !activeLocalRunner.isInProcess &&
        localTargetEnv &&
        wavePayloads.every((p) => p.localEnvelope !== undefined)
      ) {
        const localRes = await activeLocalRunner.runEnvelopes({
          header: context.header,
          targetEnv: localTargetEnv,
          requiredCodeBundleIds: requiredLocalBundleIds,
          envelopes: wavePayloads.map((p) => p.localEnvelope!),
          ...(context.extraStateDiffOverrides ? { extraStateDiffOverrides: context.extraStateDiffOverrides } : {}),
          signal: branchControl.signal,
          deadlineAtMs: branchControl.deadlineAtMs,
        });
        metricLocalExecMs += localRes.execMs;
        if (localRes.kind === "executed" && localRes.outcomes.length === wavePayloads.length) {
          const remainingRemote: number[] = [];
          for (let eIdx = 0; eIdx < wavePayloads.length; eIdx++) {
            const payload = wavePayloads[eIdx]!;
            const out = localRes.outcomes[eIdx]!;
            if (!out.ok || out.calls.length !== payload.callChunks.length) {
              if (out.cacheMiss) metricLocalMissEnvelopes++;
              metricLocalFallbackEnvelopes++;
              remainingRemote.push(eIdx);
              continue;
            }
            // Validate all calls succeeded before committing local results; any unexpected
            // non-0x1 or decode exception falls back fail-closed to remote Alchemy.
            let localDecodeOk = true;
            const decodedChunks: Array<{ chunk: number[]; chunkItems: CompiledStartupBatchItem[]; decoded: ReturnType<typeof decodeStartupBatchReturnData> }> = [];
            for (let c = 0; c < payload.callChunks.length; c++) {
              const callOut = out.calls[c]!;
              if (callOut.status !== "0x1") {
                localDecodeOk = false;
                break;
              }
              const chunk = payload.callChunks[c]!;
              const chunkItems = chunk.map((idx) => prepared.get(idx)!);
              try {
                const decoded = decodeStartupBatchReturnData(
                  callOut.returnData,
                  chunkItems,
                  payload.key,
                  STARTUP_BATCH_ITEM_GAS_CAP,
                );
                decodedChunks.push({ chunk, chunkItems, decoded });
              } catch {
                localDecodeOk = false;
                break;
              }
            }
            if (!localDecodeOk) {
              metricLocalFallbackEnvelopes++;
              remainingRemote.push(eIdx);
              continue;
            }
            metricLocalHitEnvelopes++;
            const envRetry: number[] = [];
            for (const { chunk, chunkItems, decoded } of decodedChunks) {
              for (let j = 0; j < decoded.length; j++) {
                const idx = chunk[j]!;
                const itemOut = decoded[j]!;
                if (itemOut.nearGasCap) {
                  standaloneIndices.push(idx);
                  continue;
                }
                const comp = chunkItems[j]!.compiled;
                recordItem(
                  idx,
                  Object.freeze({
                    kind: itemOut.ok ? ("success" as const) : ("revert" as const),
                    returnData: itemOut.returnData,
                    gasUsed: itemOut.gasUsed,
                    targetBlock: templateSaved!.source.number + 1,
                    scriptHash: this.#scriptHashFor(comp.scriptBytes),
                    inputFundingMode: "native-prefix" as const,
                    receipts: itemOut.receipts,
                    ...(itemOut.ok || !itemOut.failure ? {} : { failure: itemOut.failure }),
                  }),
                );
              }
              if (decoded.length === 0) {
                standaloneIndices.push(chunk[0]!);
                for (let j = 1; j < chunk.length; j++) envRetry.push(chunk[j]!);
              } else if (decoded.length < chunk.length) {
                for (let j = decoded.length; j < chunk.length; j++) envRetry.push(chunk[j]!);
              }
            }
            waveRetryTail.push(envRetry);
          }
          remoteEnvelopeIndices = remainingRemote;
        } else {
          metricLocalFallbackEnvelopes += wavePayloads.length;
        }
      }

      let waveMaxRpcMs = 0;
      let saw413MaxItems = Number.POSITIVE_INFINITY;
      if (remoteEnvelopeIndices.length > 0) {
      const releaseP0 = activeLocalRunner?.enterPriorityWork("p0");
      try {
      const remoteRetryTail = await Promise.all(
        remoteEnvelopeIndices.map(async (envIdx) => {
          const { callChunks, key, batchCalls, stateOverrides } = wavePayloads[envIdx]!;
          const calls = prefixLen > 0 ? [...normalizedPrefix, ...batchCalls] : batchCalls;
          const params = [
            {
              ...templateSaved!.simulateParams[0],
              blockStateCalls: [{ ...block, stateOverrides, calls }],
            },
            templateSaved!.simulateParams[1],
          ];

          const rpcStartedAt = performance.now();
          metricRpcCount++;
          let simBlock;
          try {
            simBlock = await this.withRpc(branchControl, async (request) =>
              checkedBlock(
                await request(1, "eth_simulateV1", params),
                templateSaved!.source.hash,
                block.blockOverrides,
                calls.length,
              ),
            );
          } catch (err) {
            const statusCode = Number((err as { statusCode?: unknown })?.statusCode ?? 0);
            const envItems = callChunks.flat();
            if (statusCode === 413 && envItems.length > 1) {
              if (envItems.length === 2) {
                standaloneIndices.push(envItems[0]!, envItems[1]!);
                return [];
              }
              saw413MaxItems = Math.min(saw413MaxItems, Math.max(2, Math.floor(envItems.length / 2)));
              return envItems;
            }
            throw err;
          }
          const rpcWallMs = performance.now() - rpcStartedAt;
          waveMaxRpcMs = Math.max(waveMaxRpcMs, rpcWallMs);
          metricRpcMaxMs = Math.max(metricRpcMaxMs, rpcWallMs);

          if (prefixLen > 0) {
            let prefixReverted = false;
            for (let p = 0; p < prefixLen; p++) {
              const pRec = record(simBlock.calls[p]);
              if (!pRec || (pRec.status !== "0x0" && pRec.status !== "0x1")) {
                throw new Error("invalid final simulation prefix call result");
              }
              if (pRec.status !== "0x1") {
                prefixReverted = true;
                break;
              }
            }
            if (prefixReverted) {
              for (const idx of callChunks.flat()) {
                const comp = prepared.get(idx)!.compiled;
                recordItem(
                  idx,
                  Object.freeze({
                    kind: "revert" as const,
                    returnData: "0x",
                    gasUsed: 0n,
                    targetBlock: templateSaved!.source.number + 1,
                    scriptHash: this.#scriptHashFor(comp.scriptBytes),
                    inputFundingMode: "native-prefix" as const,
                    receipts: [],
                    failure: { hop: -1, callTarget: ZERO_ADDRESS, reason: "prefix_call_reverted" },
                  }),
                );
              }
              return [];
            }
          }

          const retryTail: number[] = [];
          for (let c = 0; c < callChunks.length; c++) {
            const chunk = callChunks[c]!;
            const main = parseCall(simBlock.calls[prefixLen + c], startupPerCallGas);
            if (main.status !== "0x1") {
              for (const idx of chunk) standaloneIndices.push(idx);
              continue;
            }
            const chunkItems = chunk.map((idx) => prepared.get(idx)!);
            const decoded = decodeStartupBatchReturnData(
              main.returnData as string,
              chunkItems,
              key,
              STARTUP_BATCH_ITEM_GAS_CAP,
            );
            for (let j = 0; j < decoded.length; j++) {
              const idx = chunk[j]!;
              const out = decoded[j]!;
              if (out.nearGasCap) {
                standaloneIndices.push(idx);
                continue;
              }
              const comp = chunkItems[j]!.compiled;
              recordItem(
                idx,
                Object.freeze({
                  kind: out.ok ? ("success" as const) : ("revert" as const),
                  returnData: out.returnData,
                  gasUsed: out.gasUsed,
                  targetBlock: templateSaved!.source.number + 1,
                  scriptHash: this.#scriptHashFor(comp.scriptBytes),
                  inputFundingMode: "native-prefix" as const,
                  receipts: out.receipts,
                  ...(out.ok || !out.failure ? {} : { failure: out.failure }),
                }),
              );
            }
            if (decoded.length === 0) {
              standaloneIndices.push(chunk[0]!);
              for (let j = 1; j < chunk.length; j++) retryTail.push(chunk[j]!);
            } else if (decoded.length < chunk.length) {
              for (let j = decoded.length; j < chunk.length; j++) retryTail.push(chunk[j]!);
            }
          }
          return retryTail;
        }),
      );
      waveRetryTail.push(...remoteRetryTail);
      } finally {
        releaseP0?.();
      }
      }
      metricRpcCriticalPathMs += waveMaxRpcMs;
      const flatRetry = waveRetryTail.flat();
      if (saw413MaxItems < Number.POSITIVE_INFINITY) {
        activeMaxItemsPerEnvelope = Math.min(activeMaxItemsPerEnvelope, saw413MaxItems);
        activeEnvelopeByteBudget = Math.max(256_000, Math.floor(activeEnvelopeByteBudget / 2));
      }
      if (flatRetry.length > 0) {
        metricRetryTailCount += flatRetry.length;
        itemsPerCall = Math.max(
          2,
          Math.min(
            activeMaxItemsPerEnvelope,
            Math.ceil(Math.min(itemsPerCall, maxActualChunk) / 2),
          ),
        );
        batchQueue.push(...flatRetry);
      }
    }

    if (standaloneIndices.length > 0 || upfrontStandalonePromise !== undefined) {
      const soloStart = performance.now();
      if (standaloneIndices.length > 0) {
        metricRpcWaves++;
        metricStandaloneCount += standaloneIndices.length;
      }
      const releaseP0Solo = activeLocalRunner?.enterPriorityWork("p0");
      try {
        await Promise.all([
          ...(upfrontStandalonePromise ? [upfrontStandalonePromise] : []),
          ...standaloneIndices.map(async (idx) => {
            const rpcStart = performance.now();
            metricRpcCount++;
            const res = await this.simulateStartupPrefix({ ...inputs[idx]!, ...context }, control);
            metricRpcMaxMs = Math.max(metricRpcMaxMs, performance.now() - rpcStart);
            recordItem(idx, res);
          }),
        ]);
      } finally {
        releaseP0Solo?.();
      }
      if (standaloneIndices.length > 0) {
        metricRpcCriticalPathMs += performance.now() - soloStart;
      } else if (metricRpcWaves === 0 && upfrontStandaloneIndices.length > 0) {
        metricRpcWaves = 1;
        metricRpcCriticalPathMs = metricRpcMaxMs;
      }
    }
    const finalResults = results.map((r) => {
      if (!r) throw new Error("missing batch startup prefix simulation result");
      return r;
    });
    // Independent pre-cache shadow diffing (`SEARCHER_STATE_STREAM_R2_LOCAL=shadow`):
    // compares raw decoded local vs remote results without delaying or mutating `finalResults`.
    if (
      shadowCapture &&
      activeLocalRunner?.mode === "shadow" &&
      upfrontStandaloneIndices.length === 0 &&
      standaloneIndices.length === 0 &&
      waveIdx === 1
    ) {
      const cap = shadowCapture;
      const targetBlockNum = templateSaved!.source.number + 1;
      activeLocalRunner.scheduleShadowDiff({
        header: context.header,
        targetEnv: cap.targetEnv,
        requiredCodeBundleIds: requiredLocalBundleIds,
        envelopes: cap.localEnvelopes,
        ...(context.extraStateDiffOverrides ? { extraStateDiffOverrides: context.extraStateDiffOverrides } : {}),
        remoteResults: finalResults,
        decodeLocalOutcomes: (outcomes: readonly LocalR2EnvelopeOutcome[]) => {
          const shadowResults = new Array<StartupPrefixExecutionResult | undefined>(inputs.length);
          for (let eIdx = 0; eIdx < cap.waveEnvelopes.length; eIdx++) {
            const callChunks = cap.waveEnvelopes[eIdx]!;
            const out = outcomes[eIdx];
            if (!out?.ok || out.calls.length !== callChunks.length) return null;
            for (let c = 0; c < callChunks.length; c++) {
              const callOut = out.calls[c]!;
              if (callOut.status !== "0x1") return null;
              const chunk = callChunks[c]!;
              const chunkItems = chunk.map((idx) => prepared.get(idx)!);
              const decoded = decodeStartupBatchReturnData(
                callOut.returnData,
                chunkItems,
                cap.diagKeys[eIdx]!,
                STARTUP_BATCH_ITEM_GAS_CAP,
              );
              if (decoded.length !== chunk.length) return null;
              for (let j = 0; j < decoded.length; j++) {
                const idx = chunk[j]!;
                const itemOut = decoded[j]!;
                const comp = chunkItems[j]!.compiled;
                shadowResults[idx] = Object.freeze({
                  kind: itemOut.ok ? ("success" as const) : ("revert" as const),
                  returnData: itemOut.returnData,
                  gasUsed: itemOut.gasUsed,
                  targetBlock: targetBlockNum,
                  scriptHash: this.#scriptHashFor(comp.scriptBytes),
                  inputFundingMode: "native-prefix" as const,
                  receipts: itemOut.receipts,
                  ...(itemOut.ok || !itemOut.failure ? {} : { failure: itemOut.failure }),
                });
              }
            }
          }
          if (shadowResults.some((r) => r === undefined)) return null;
          return shadowResults as StartupPrefixExecutionResult[];
        },
      });
    }
    return finalResults;
    } catch (err) {
      if (parallelCtrl && !parallelCtrl.signal.aborted) parallelCtrl.abort(err);
      if (upfrontStandalonePromise) await Promise.allSettled([upfrontStandalonePromise]);
      throw hasUpfrontError ? upfrontFirstError : err;
    } finally {
      if (onParentStartupAbort) control.signal.removeEventListener("abort", onParentStartupAbort);
      emitBatchMetrics();
    }
  }

  /** Same production transaction entry, source/target check and RPC. No Exact
   * quotation, prefix execution, output balance, trace, or profitability verdict.
   * The input probe shares this one RPC and prevents failed funding from being
   * attributed to the leg. Funding writes come from the source-owned initializer.
   */
  async simulateStandalone(input: { source: CanonicalSource; header: BlockScanObservedHeader;
    scriptHex: string; inputToken: string; inputAmount: bigint; funding: InputFundingOverrides },
    control: Pick<Context, "signal" | "deadlineAtMs">): Promise<StandaloneExecutionResult> {
    if (typeof input.inputAmount !== "bigint" || input.inputAmount <= 0n || input.inputAmount >= 1n << 256n) {
      throw new Error("invalid standalone input amount");
    }
    const inputAmount = input.inputAmount;
    validateInputFundingOverrides(input.funding);
    const saved = buildEthSimulateV1ExecutionInput({ source: input.source, header: input.header,
      executor: this.executor, owner: this.owner, profitToken: input.inputToken, scriptHex: input.scriptHex,
      ...(this.executorRuntimeCode ? { executorRuntimeCode: this.executorRuntimeCode } : {}),
      ...(this.preferRawEntry && canUseRawExecuteCalldata(getBytes(input.scriptHex)) ? { executionEntry: "raw" as const } : {}) });
    const block = saved.simulateParams[0].blockStateCalls[0];
    const protectedAccounts = [this.executor, this.owner, OBSERVER, OBSERVER_SENDER].map(a => a.toLowerCase());
    if (Object.keys(input.funding).some(a => protectedAccounts.includes(a.toLowerCase()))) {
      throw new Error("standalone funding aliases execution infrastructure");
    }
    // Own all caller-supplied writes before yielding, as for saved final inputs.
    const funding = JSON.parse(JSON.stringify(input.funding)) as InputFundingOverrides;
    const params = [{ ...saved.simulateParams[0], blockStateCalls: [{ ...block,
      stateOverrides: { ...block.stateOverrides, ...funding }, calls: block.calls.slice(0, 2),
    }] }, saved.simulateParams[1]];
    return this.withRpc(control, async request => {
      const result = checkedBlock(await request(1, "eth_simulateV1", params),
        saved.source.hash, block.blockOverrides, 2);
      let available: bigint;
      try { available = observedBalance(parseCall(result.calls[0], quantity(block.calls[0].gas))); }
      catch { throw new RevmStrictError("observation", "standalone input balance unavailable"); }
      if (available < inputAmount) throw new RevmStrictError("observation", "standalone input funding insufficient");
      const main = parseCall(result.calls[1], TX_GAS);
      if (main.status === "0x0" && record(main.error)?.code !== 3) throw rpcFailure(main.error);
      return Object.freeze({ kind: main.status === "0x1" ? "success" : "revert",
        returnData: main.returnData as string, gasUsed: quantity(main.gasUsed),
        targetBlock: saved.source.number + 1, calldata: saved.calldata });
    });
  }

  private async withRpc<T>(control: Pick<Context, "signal" | "deadlineAtMs" | "onSimulationTiming">,
    operation: (request: SimulationRpc) => Promise<T>): Promise<T> {
    const { signal, deadlineAtMs } = control;
    if (!signal || !Number.isSafeInteger(deadlineAtMs)) throw new Error("invalid final simulation control");
    const controller = new AbortController();
    const cancel = (kind: "signal" | "deadline"): void => {
      if (!controller.signal.aborted) {
        controller.abort(new StateCallAbortedError(`final simulation ${kind} aborted`, kind));
      }
    };
    const onAbort = (): void => cancel("signal");
    const assertOpen = (): void => {
      if (signal.aborted) cancel("signal");
      if (Date.now() >= deadlineAtMs) cancel("deadline");
      if (controller.signal.aborted) throw controller.signal.reason;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armDeadline = (): void => {
      const remaining = deadlineAtMs - Date.now();
      if (remaining <= 0) { cancel("deadline"); return; }
      timer = setTimeout(armDeadline, Math.min(remaining, 2_147_483_647));
    };
    const request = async (id: number, method: "eth_call" | "eth_simulateV1", params: readonly unknown[]): Promise<unknown> => {
      assertOpen();
      let response;
      try {
        response = await postJsonRpc(this.rpcUrl, { jsonrpc: "2.0", id, method, params }, controller.signal,
          control.onSimulationTiming ? timing => reportPhase(control, { phase: "rpc",
            wallMs: timing.settledAtMs - timing.startedAtMs,
            ...(timing.responseEndedAtMs !== null && timing.requestFlushedAtMs !== null
              ? { wireMs: timing.responseEndedAtMs - timing.requestFlushedAtMs } : {}),
            ...(timing.socketAssignedAtMs !== null ? { socketWaitMs: timing.socketAssignedAtMs - timing.startedAtMs } : {}),
            reusedSocket: timing.reusedSocket }) : undefined);
      } catch (error) {
        assertOpen();
        if (error instanceof SyntaxError) throw new SyntaxError("final simulation response contained invalid JSON");
        throw new Error("final simulation transport failed");
      }
      assertOpen();
      const body = record(response.body);
      const validEnvelope = body?.jsonrpc === "2.0" && body.id === id;
      const error = validEnvelope ? record(body.error) : null;
      const code = error && Number.isSafeInteger(error.code) ? error.code as number : undefined;
      if (response.statusCode < 200 || response.statusCode >= 300) {
        const exhausted = isRpcQuotaExhaustedError({ ...error, statusCode: response.statusCode });
        throw Object.assign(new Error(exhausted ? "final simulation RPC quota exhausted"
          : `final simulation HTTP ${response.statusCode}`), {
          // Keep a revert-shaped RPC code from masking HTTP throttling in policy.
          statusCode: response.statusCode, ...(code === undefined ? {} : { rpcCode: code }),
        });
      }
      if (!validEnvelope || !body || Object.hasOwn(body, "error") === Object.hasOwn(body, "result")) {
        throw new Error("invalid final simulation JSON-RPC envelope");
      }
      if (Object.hasOwn(body, "error")) throw rpcFailure(body.error);
      return body.result;
    };
    try {
      assertOpen();
      signal.addEventListener("abort", onAbort, { once: true });
      armDeadline();
      const result = await operation(request);
      assertOpen();
      return result;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  private async traceRevert(saved: EthSimulateV1ExecutionInput, main: Record<string, unknown>,
    control: Pick<Context, "signal" | "deadlineAtMs">): Promise<RevertTraceEvidence | null> {
    if (saved.schemaVersion >= 9) return null;
    const remaining = Math.min(3000, control.deadlineAtMs - Date.now());
    if (remaining <= 0 || control.signal.aborted) return null;
    const block = saved.simulateParams[0].blockStateCalls[0];
    const tx = block.calls[saved.schemaVersion >= 3 ? 1 : 0];
    try {
      const response = await postJsonRpc(this.rpcUrl, { jsonrpc: "2.0", id: 1, method: "debug_traceCall",
        params: [tx, saved.simulateParams[1], { tracer: "callTracer", timeout: "3s",
          stateOverrides: block.stateOverrides, blockOverrides: block.blockOverrides }] },
        AbortSignal.any([control.signal, AbortSignal.timeout(Math.ceil(remaining))]));
      const body = record(response.body), trace = body?.result as RevertCallFrame | undefined;
      const expected = record(main.error)?.data;
      if (response.statusCode !== 200 || body?.error || trace?.error !== "execution reverted" ||
          trace.from?.toLowerCase() !== saved.owner.toLowerCase() || trace.to?.toLowerCase() !== saved.executor.toLowerCase() ||
          trace.input?.toLowerCase() !== saved.calldata.toLowerCase() ||
          typeof expected !== "string" || trace.output?.toLowerCase() !== expected.toLowerCase() ||
          quantity(trace.gasUsed) !== quantity(main.gasUsed)) return null;
      return { executionInput: saved, trace };
    } catch { return null; }
  }
}

function checkedBlock(raw: unknown, sourceHash: string,
  expected: ReturnType<typeof targetContext>, callCount: number): { calls: unknown[] } {
  if (!Array.isArray(raw) || raw.length !== 1) throw new Error("invalid final simulation block count");
  const block = record(raw[0]);
  if (!block || typeof block.parentHash !== "string" || !HASH.test(block.parentHash) ||
    block.parentHash.toLowerCase() !== sourceHash.toLowerCase() ||
    quantity(block.number) !== quantity(expected.number) || quantity(block.timestamp) !== quantity(expected.time) ||
    quantity(block.gasLimit) !== quantity(expected.gasLimit) || quantity(block.baseFeePerGas) !== quantity(expected.baseFeePerGas)) {
    throw new Error("final simulation source or target header mismatch");
  }
  if (!Array.isArray(block.calls) || block.calls.length !== callCount) throw new Error("invalid final simulation call count");
  return { calls: block.calls };
}

function targetContext(source: CanonicalSource, header: BlockScanObservedHeader) {
  if (!source || !header || !Number.isSafeInteger(source.number) || source.number < 0 ||
      !Number.isSafeInteger(source.number + 1) || typeof source.hash !== "string" || !HASH.test(source.hash) ||
      !Number.isSafeInteger(source.generation) || source.generation < 0 ||
      source.number !== header.number || typeof header.hash !== "string" || !HASH.test(header.hash) ||
      source.hash.toLowerCase() !== header.hash.toLowerCase() ||
      typeof header.parentHash !== "string" || !HASH.test(header.parentHash) ||
      !Number.isSafeInteger(header.timestamp) || header.timestamp < 0 ||
      !Number.isSafeInteger(header.timestamp + 12) || typeof header.baseFeePerGas !== "bigint" ||
      header.baseFeePerGas <= 0n || typeof header.gasLimit !== "bigint" || header.gasLimit <= TX_GAS ||
      typeof header.gasUsed !== "bigint" || header.gasUsed < 0n || header.gasUsed > header.gasLimit) {
    throw new Error("invalid final simulation source header");
  }
  const baseFee = nextBlockBaseFee(header);
  if (baseFee === null || baseFee <= 0n) throw new Error("final simulation next base fee unavailable");
  return { number: hex(source.number + 1), time: hex(header.timestamp + 12),
    gasLimit: hex(header.gasLimit), baseFeePerGas: hex(baseFee) };
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function quantity(value: unknown): bigint {
  if (typeof value !== "string" || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(value)) {
    throw new Error("invalid final simulation quantity");
  }
  return BigInt(value);
}

function balance(value: unknown): bigint {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error("invalid final simulation balance result");
  }
  return BigInt(value);
}

function observedBalance(call: Record<string, unknown>): bigint {
  if (call.status !== "0x1") throw rpcFailure(call.error);
  const data = call.returnData;
  if (typeof data !== "string" ||
      data.length !== 130 || data.slice(0, 66).toLowerCase() !== BALANCE_TAG) {
    throw new Error("invalid final simulation static balance observation");
  }
  return balance(`0x${data.slice(66)}`);
}

function rpcFailure(value: unknown): Error {
  const error = record(value);
  if (!error || !Number.isSafeInteger(error.code) || typeof error.message !== "string") {
    return new Error("invalid final simulation RPC error");
  }
  return Object.assign(new Error(isRpcQuotaExhaustedError(error)
    ? "final simulation RPC quota exhausted"
    : isRpcThrottleError(error)
    ? `final simulation HTTP 429 RPC throttle code ${error.code}`
    : `final simulation RPC error code ${error.code}`), { code: error.code });
}

function parseCall(value: unknown, gasLimit: bigint): Record<string, unknown> {
  const call = record(value);
  if (!call || (call.status !== "0x0" && call.status !== "0x1") ||
      typeof call.returnData !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(call.returnData) ||
      quantity(call.gasUsed) <= 0n || quantity(call.gasUsed) > gasLimit) {
    throw new Error("invalid final simulation call result");
  }
  const error = record(call.error);
  if (call.status === "0x1" ? Object.hasOwn(call, "error") :
      !error || !Number.isSafeInteger(error.code) || typeof error.message !== "string") {
    throw new Error("inconsistent final simulation call status");
  }
  return call;
}

// Shared wire validators. Family acceptance uses the same node response
// checks while choosing its own explicit same-state execution environment.
export { checkedBlock as checkedEthSimulateV1Block, parseCall as checkedEthSimulateV1Call };
