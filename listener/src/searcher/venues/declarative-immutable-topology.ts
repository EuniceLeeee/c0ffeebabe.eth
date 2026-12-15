import { FunctionFragment } from "ethers";
import { fastGetAddress, fastLowerAddress } from "./address-fast.js";
import { compileDeclarativeValues } from "./declarative-values.js";
import { encodeDeclarativeCall } from "./declarative-call-codec.js";
import { bindSelectorNativeMath } from "./selector-native-math.js";
import { selectExecutionPrograms, findExecutionProgram } from "./selector-program-role.js";
import type { SelectorNativeExecutionDefinition, SelectorNativeProgram } from "./selector-native-definition.js";
import type { SqlLiveEdgeCoordinates } from "./selector-native-sql-live-binding.js";

export interface LiveCandidateExecutionOptimization {
  readonly foldedStaticCallResults?: ReadonlyMap<string, "reverted" | string>;
  readonly streamlineExactClearApproval?: boolean;
  readonly persistentEnsureAllowance?: boolean;
  readonly elideEnclosingFlowBoundaryChecks?: boolean;
}

const candidateOptimizations = new WeakMap<object, LiveCandidateExecutionOptimization>();

export function attachLiveCandidateExecutionOptimization(
  candidate: object,
  optimization: LiveCandidateExecutionOptimization,
): void {
  candidateOptimizations.set(candidate, optimization);
}

export function getLiveCandidateExecutionOptimization(
  candidate: unknown,
): LiveCandidateExecutionOptimization | undefined {
  return candidate && typeof candidate === "object" ? candidateOptimizations.get(candidate) : undefined;
}

const CURVE_METAREGISTRY_ADDRESS = "0xf98b45fa17de75fb1ad0e7afd971b0ca00e379fc";

const IMMUTABLE_POOL_SIGNATURES = new Set([
  "coins(uint256)",
  "coins(int128)",
  "underlying_coins(uint256)",
  "underlying_coins(int128)",
  "base_pool()",
  "to18ConversionFactor()",
  "constantsView()",
  "getImmutables()",
]);

const IMMUTABLE_METAREGISTRY_SIGNATURES = new Set([
  "get_underlying_coins(address)",
  "get_registry_handlers_from_pool(address)",
]);

type StaticSigClass = "none" | "pool" | "metaregistry";
const staticSigClassCache = new Map<string, StaticSigClass>();
const MAX_STATIC_SIG_CACHE = 4096;

function classifyImmutableStaticSignature(signature: string): StaticSigClass {
  const hit = staticSigClassCache.get(signature);
  if (hit !== undefined) return hit;
  let cls: StaticSigClass = "none";
  try {
    const abi = FunctionFragment.from(signature);
    if (abi.stateMutability === "view" || abi.stateMutability === "pure") {
      const sighash = abi.format("sighash");
      if (IMMUTABLE_POOL_SIGNATURES.has(sighash)) cls = "pool";
      else if (IMMUTABLE_METAREGISTRY_SIGNATURES.has(sighash)) cls = "metaregistry";
    }
  } catch {
    cls = "none";
  }
  if (staticSigClassCache.size >= MAX_STATIC_SIG_CACHE) staticSigClassCache.clear();
  staticSigClassCache.set(signature, cls);
  return cls;
}

/** Only immutable pool topology getters whose return values never change with
 * reserves, balances, or fees are eligible for compile-time static folding. */
export function isImmutableTopologyStaticCall(
  callTarget: string,
  routeTarget: string,
  signature: string,
): boolean {
  const cls = classifyImmutableStaticSignature(signature);
  if (cls === "none") return false;
  let target: string;
  let pool: string;
  try {
    target = fastLowerAddress(callTarget);
    pool = fastLowerAddress(routeTarget);
  } catch {
    return false;
  }
  if (cls === "pool") return target === pool;
  return target === CURVE_METAREGISTRY_ADDRESS;
}

function hasRuntimeReference(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Object.hasOwn(value, "runtime")) return true;
  return Object.values(value).some(hasRuntimeReference);
}

type ProgramValues = ReturnType<typeof compileDeclarativeValues>;
const compiledProgramValues = new WeakMap<SelectorNativeProgram, ProgramValues>();
const programEligibleStaticStepsCache = new WeakMap<SelectorNativeProgram, readonly any[]>();
const EMPTY_TOPO_SPECS: readonly ImmutableTopologyCallSpec[] = Object.freeze([]);

function eligibleStaticStepsFor(program: SelectorNativeProgram): readonly any[] {
  const frozen = Object.isFrozen(program);
  if (frozen) {
    const hit = programEligibleStaticStepsCache.get(program);
    if (hit !== undefined) return hit;
  }
  const exec = program.execution as { version?: number; steps?: readonly any[] } | undefined;
  if (!exec || exec.version !== 2 || !Array.isArray(exec.steps)) {
    if (frozen) programEligibleStaticStepsCache.set(program, EMPTY_TOPO_SPECS);
    return EMPTY_TOPO_SPECS;
  }
  const eligible: any[] = [];
  for (const step of exec.steps) {
    if (!step || step.static !== true || !step.call) continue;
    const rawSig = typeof step.call === "object" && !("op" in step.call) ? step.call.signature : undefined;
    if (typeof rawSig === "string" && !rawSig.startsWith("$") && classifyImmutableStaticSignature(rawSig) === "none") {
      continue;
    }
    eligible.push(step);
  }
  const out = eligible.length === 0 ? EMPTY_TOPO_SPECS : eligible;
  if (frozen) programEligibleStaticStepsCache.set(program, out);
  return out;
}

function programValuesFor(program: SelectorNativeProgram): ProgramValues {
  const cached = Object.isFrozen(program) ? compiledProgramValues.get(program) : undefined;
  if (cached) return cached;
  const models = program.math ? bindSelectorNativeMath(program.math) : {};
  const doc = {
    abi: { ...(program.values?.abi ?? {}) },
    constants: { ...(program.values?.constants ?? {}) },
    expressions: { ...(program.values?.expressions ?? {}) },
    programs: { ...(program.values?.programs ?? {}) },
    ...(Array.isArray(program.values?.inputs) ? { inputs: [...program.values.inputs] } : {}),
  };
  const compiled = compileDeclarativeValues(doc as any, {}, models);
  if (Object.isFrozen(program)) compiledProgramValues.set(program, compiled);
  return compiled;
}

export interface ImmutableTopologyCallSpec {
  readonly target: string;
  readonly calldata: string;
}

/** Collect deduplicated immutable topology eth_calls needed to constant-fold
 * eligible static prefix steps for one SQL edge. Returns [] for pools with no
 * immutable topology reads (e.g. UniV2, UniV3, UniV4, Balancer, ERC4626). */
export function collectCandidateImmutableTopologyCalls(input: {
  readonly definition: SelectorNativeExecutionDefinition;
  readonly edge: SqlLiveEdgeCoordinates;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly programKey?: string;
}): readonly ImmutableTopologyCallSpec[] {
  const programs = input.programKey !== undefined
    ? (() => {
        const found = findExecutionProgram(input.definition, input.programKey);
        return found ? [found.program] : [];
      })()
    : selectExecutionPrograms(input.definition).map(entry => entry.program);
  if (programs.length === 0) return EMPTY_TOPO_SPECS;

  let hasAnyEligible = false;
  for (let i = 0; i < programs.length; i++) {
    if (eligibleStaticStepsFor(programs[i]!).length > 0) {
      hasAnyEligible = true;
      break;
    }
  }
  if (!hasAnyEligible) return EMPTY_TOPO_SPECS;

  let poolAddress: string;
  let tokenIn: string;
  let tokenOut: string;
  let executor: string;
  try {
    poolAddress = fastGetAddress(input.edge.poolAddress);
    tokenIn = fastGetAddress(input.edge.tokenIn);
    tokenOut = fastGetAddress(input.edge.tokenOut);
    executor = fastGetAddress(input.executor);
  } catch {
    return EMPTY_TOPO_SPECS;
  }

  const collected = new Map<string, ImmutableTopologyCallSpec>();
  for (const program of programs) {
    const steps = eligibleStaticStepsFor(program);
    if (steps.length === 0) continue;
    const values = programValuesFor(program);
    const descriptor = {
      pool: poolAddress,
      target: poolAddress,
      tokenIn,
      tokenOut,
      ...(input.edge.poolId == null ? {} : { poolId: input.edge.poolId }),
      ...(input.edge.poolNamespace == null ? {} : { poolNamespace: input.edge.poolNamespace }),
    };
    const route = {
      target: poolAddress,
      pool: poolAddress,
      tokenIn,
      tokenOut,
      direction: "direct",
    };
    const env = {
      target: poolAddress,
      pool: poolAddress,
      executor,
      recipient: executor,
      minAmountOut: 1n,
      directSettlement: false,
      externalRecipient: false,
      fundedSettlement: true,
      deferredSettlement: false,
      descriptor,
      route,
      sqlEdge: {
        tokenIn: tokenIn.toLowerCase(),
        tokenOut: tokenOut.toLowerCase(),
        hookData: input.edge.hookData?.toLowerCase() ?? "0x",
      },
      sourceParameters: {},
    };
    for (const step of steps) {
      try {
        const call = values.evaluate(step.call, env);
        if (!call || typeof call !== "object" || (call.when !== undefined && !call.when)) continue;
        if (typeof call.target !== "string" || typeof call.signature !== "string" || !Array.isArray(call.args)) continue;
        if (hasRuntimeReference(call.args)) continue;
        if (!isImmutableTopologyStaticCall(call.target, poolAddress, call.signature)) continue;
        const encoded = encodeDeclarativeCall(call.signature, call.args, { checkedIntegers: true });
        if (encoded.patches.length > 0) continue;
        const target = fastLowerAddress(call.target);
        const calldata = encoded.data.toLowerCase();
        const key = `${target}:${calldata}`;
        if (!collected.has(key)) collected.set(key, { target, calldata });
      } catch {
        // Steps depending on dynamic route/binding variables are skipped here
        // and stay un-folded on-chain if not resolvable at nomination time.
      }
    }
  }
  return collected.size === 0 ? EMPTY_TOPO_SPECS : [...collected.values()];
}
