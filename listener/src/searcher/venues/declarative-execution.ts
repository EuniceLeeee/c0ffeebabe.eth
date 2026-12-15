import { Interface, MaxUint256, ZeroAddress, hexlify, type ParamType } from "ethers";
import { RuntimeAmountProgram, encodeRuntimeAmountNode, runtimeProgramScript } from "../../adapters/runtime-amount-program.js";
import { runtimeExecutor, runtimeLeg } from "./runtime-execution.js";
import { executionNativeSides, runtimeDeferredAssetBoundary } from "../execution-asset-boundary.js";
import { assertPublicRuntimeCaptureName, compiledCallSignature, encodeDeclarativeCall } from "./declarative-call-codec.js";
import {
  FAST_TOTAL_SUPPLY_CALLDATA,
  fastBalanceOfCalldata,
  fastGetAddress,
  fastLowerAddress,
  fastSameAddress,
  isZeroAddressString,
} from "./address-fast.js";
import { isImmutableTopologyStaticCall } from "./declarative-immutable-topology.js";
import type { BoundRuntimeMath, ExpandedRuntimeMathOperation, RuntimeMathOperator } from "./declarative-runtime-math.js";
import { emitDeclarativeCallbackFrame, emitCallbackContinuation, validateDeclarativeCallbackFrame, type DeclarativeCallbackFrame, type CallbackFrameOperation, type FrameValue } from "./declarative-callback-frames.js";
import { emitDeclarativeDeferredExecution, validateDeclarativeDeferredDefinition, type DeclarativeDeferredExecution } from "./declarative-callback.js";
import type { CanonicalSource } from "./adapter-request-program.js";
import { bindFamilyOwnedAction, type FamilyOwnedActionAdapter } from "./family-owned-action.js";

type Value = any;
type Environment = Record<string, Value>;
export interface DeclarationValues {
  evaluate(value: Value, env: Environment): Value;
}
interface SharedConversionExecution {
  readonly settlement: {
    readonly directOutput: boolean;
    /** Optional bound-route restriction; it cannot depend on trial amounts. */
    readonly directOutputWhen?: Value;
    /** Deliver the authenticated callback debt using the trial's fixed input. */
    readonly settleOutput?: { readonly version: 1; readonly steps: readonly Value[] };
  };
  readonly protectedAddresses: Value;
  readonly allowZeroMinimum?: true;
  readonly contextChecks?: readonly { readonly condition: Value; readonly error: string }[];
  readonly requireCanonicalSource?: boolean;
  readonly rejectRuntimeEvidence?: boolean;
  readonly preflight?: readonly Value[];
  /** Optional conservation guards around one shared entry invocation. Bounded
   * groups keep every basket asset without exhausting the VM register bank. */
  readonly envelopes?: Value;
  readonly effects: readonly Value[]; // v2 entries may project bounded descriptor collections.
}
export interface DeclarativeExecutionOptions {
  readonly math?: BoundRuntimeMath;
  readonly foldedStaticCallResults?: ReadonlyMap<string, "reverted" | string>;
  readonly streamlineExactClearApproval?: boolean;
  readonly persistentEnsureAllowance?: boolean;
  readonly elideEnclosingFlowBoundaryChecks?: boolean;
  readonly creditRuntimeRate?: { readonly num: bigint; readonly den: bigint };
}
export type CreditRuntimeLegBuilder = (input: {
  readonly source: CanonicalSource;
  readonly descriptor: any;
  readonly route: any;
  readonly executor: string;
  readonly transactionOrigin?: string;
  readonly runtimeEvidence: readonly any[];
  readonly creditRuntimeRate?: { readonly amountIn: bigint; readonly amountOut: bigint };
  readonly liveState?: unknown;
}) => import("../../adapters/runtime-amount-program.js").RuntimeAmountLeg | null;
const creditRuntimeLegBuilders = new WeakMap<object, CreditRuntimeLegBuilder>();
const selfContainedCreditPlugins = new WeakSet<object>();
export function registerCreditRuntimeLegBuilder(
  plugin: object,
  builder: CreditRuntimeLegBuilder,
  options?: { readonly selfContainedBatchProbe?: boolean },
): void {
  creditRuntimeLegBuilders.set(plugin, builder);
  if (options?.selfContainedBatchProbe) {
    selfContainedCreditPlugins.add(plugin);
  }
}
export function resolveCreditRuntimeLegBuilder(plugin: object): CreditRuntimeLegBuilder | undefined {
  return creditRuntimeLegBuilders.get(plugin);
}
export function isSelfContainedBatchProbeCreditPlugin(plugin: object): boolean {
  return selfContainedCreditPlugins.has(plugin);
}
export interface DeclarativeQuoteOutput {
  readonly version: 1;
  readonly nativeBoundary?: true;
  readonly steps: readonly {
    readonly id: string; readonly call?: Value; readonly static?: true; readonly errorSignature?: string;
    readonly math?: { readonly model: string; readonly inputs: Value; readonly outputs: Record<string, string>; readonly checks?: readonly Check[] };
  }[];
  readonly result: { readonly runtime: string };
  /** Explicit, read-only names exported to execution; captures stay private. */
  readonly exports?: Readonly<Record<string, { readonly runtime: string }>>;
}
export type DeclarativeConversionExecution = SharedConversionExecution & (
  | { readonly version: 1; readonly approval?: Value; readonly call: Value; readonly steps?: never }
  | { readonly version: 2; readonly steps: readonly Value[]; readonly deferred?: Value; readonly framedSettlement?: { readonly version: 1; readonly recipient: "executor" | "target"; readonly debtInput: boolean; readonly expectedOutput?: FrameValue; readonly returnedWords?: { readonly debt: string; readonly negativeOutput: string }; readonly nativeBoundary?: true; readonly frame?: Value }; readonly quoteOutput?: DeclarativeQuoteOutput; readonly call?: never; readonly approval?: never }
);
type RuntimeValue = bigint | number | string | boolean | { runtime: string };
type Check = { left: RuntimeValue; operator: "eq" | "gte"; right: RuntimeValue };
type Call = {
  target: string; signature: string; args: readonly Value[];
  save?: Record<string, number | { arrayIndex: number; length: number }>; checks?: readonly Check[]; value?: RuntimeValue;
};
type Operation =
  | CallbackFrameOperation
  | ({ kind: "math" } & ExpandedRuntimeMathOperation)
  | { kind: "callback"; spec: DeclarativeDeferredExecution; input: Parameters<typeof emitDeclarativeDeferredExecution>[2] }
  | { kind: "call"; call: Call; static: boolean; errorSignature?: string }
  | { kind: "check"; check: Check }
  | { kind: "capture"; name: string; token?: string; account?: string; supply?: boolean; native?: boolean }
  | { kind: "difference"; name: string; left: string; right: string }
  | { kind: "result"; value: RuntimeValue }
  | { kind: "allowance"; token: string; spender: string }
  | { kind: "guarded-program"; executor: string; bytes: Uint8Array; amount?: RuntimeValue };

const EXEC_SUBSCRIPT_IFACE = new Interface(["function execSubscript(bytes)"]);
const forbidden = new Set(["__proto__", "constructor", "prototype"]);
const interfaces = new Map<string, Interface>();
function callInterface(signature: string): Interface {
  let abi = interfaces.get(signature);
  if (!abi) { abi = new Interface([signature]); interfaces.set(signature, abi); }
  return abi;
}
const staticReturnWordsCache = new WeakMap<readonly ParamType[], readonly ParamType[]>();
const validatedDefinitionBaseCache = new WeakMap<object, { readonly hasQuoteRef: boolean }>();
const validatedSettlementCache = new WeakSet<object>();
const reference = (name: string): { runtime: string } => ({ runtime: name });
function keys(value: unknown, allowed: readonly string[], label: string): void {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => forbidden.has(key) || !allowed.includes(key))) {
    throw new Error(`invalid declared ${label}`);
  }
}
function uint(value: RuntimeValue): bigint {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error("unsafe declared integer");
  const n = typeof value === "boolean" ? (value ? 1n : 0n) : BigInt(value as bigint | number | string);
  if (n < 0n || n > MaxUint256) throw new Error("declared runtime word is not uint256");
  return n;
}
function dynamic(value: unknown): value is { runtime: string } {
  return value !== null && typeof value === "object" && Object.hasOwn(value, "runtime");
}
const USDT_MAINNET = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
function evaluateFoldedMathOp(op: RuntimeMathOperator, a: bigint, b: bigint): bigint {
  if (op === "add") return uint(a + b);
  if (op === "sub") return uint(a - b);
  if (op === "mul") return uint(a * b);
  if (op === "div") {
    if (b === 0n) throw new Error("folded math division by zero");
    return a / b;
  }
  if (op === "shr") {
    if (b >= 256n) throw new Error("folded math shift bounds");
    return a >> b;
  }
  if (op === "and") return a & b;
  if (op === "neg") {
    if (a >= (1n << 255n)) throw new Error("folded math signed negation bounds");
    return BigInt.asUintN(256, -a);
  }
  if (op === "eq") return a === b ? 1n : 0n;
  if (op === "min") return a < b ? a : b;
  throw new Error("unsupported folded math operator");
}
function assertFoldedCheck(check: Check): void {
  keys(check, ["left", "operator", "right"], "check");
  const left = uint(check.left), right = uint(check.right);
  if (check.operator === "eq") {
    if (left !== right) throw new Error("folded static check failed");
  } else if (check.operator === "gte") {
    if (left < right) throw new Error("folded static check failed");
  } else {
    throw new Error("unknown declared runtime comparison");
  }
}
function scalarWord(type: ParamType): boolean {
  return /^(uint[0-9]*|int[0-9]*|address|bool|bytes[0-9]+)$/.test(type.type);
}
function isZeroToken(value: unknown): boolean {
  return isZeroAddressString(value);
}
function directNativeSides(route: Value): { input: boolean; output: boolean } | null {
  const legacy = executionNativeSides(route);
  if (legacy) return legacy;
  const input = isZeroToken(route?.tokenIn), output = isZeroToken(route?.tokenOut);
  if (!input && !output) return null;
  if (input && output) throw new Error("declared conversion requires distinct assets");
  return { input, output };
}

/** Return captures address ABI words, including fixed arrays and static tuples.
 * Dynamic offsets cannot be mistaken for scalar data. The bounded flattening
 * keeps the declaration's real return ABI instead of inventing scalar outputs. */
export function declarativeStaticReturnWords(outputs: readonly ParamType[]): readonly ParamType[] {
  const cached = staticReturnWordsCache.get(outputs);
  if (cached !== undefined) return cached;
  const words: ParamType[] = [];
  function append(type: ParamType): void {
    if (scalarWord(type)) words.push(type);
    else if (type.baseType === "tuple") type.components!.forEach(append);
    else if (type.baseType === "array" && type.arrayLength !== null && type.arrayLength >= 0) {
      if (type.arrayLength > 256) throw new Error("declared return word limit");
      for (let index = 0; index < type.arrayLength; index++) append(type.arrayChildren!);
    } else throw new Error("declared return captures require static ABI words");
    if (words.length > 256) throw new Error("declared return word limit");
  }
  outputs.forEach(append);
  staticReturnWordsCache.set(outputs, words);
  return words;
}

/** A quote declaration is data for the shared read-only compiler, never an
 * arbitrary bytecode/script source. Empty module handling belongs to catalog. */
function quoteError(signature: string) {
  const abi = callInterface(signature);
  const fragment = abi.fragments.length === 1 && abi.fragments[0]!.type === "error"
    ? abi.getError(abi.fragments[0]!.format("sighash")) : undefined;
  if (!fragment || fragment.selector === "0x4e487b71" || fragment.selector === "0x08c379a0" ||
      fragment.inputs.length !== 1 || fragment.inputs[0]!.type !== "uint256")
    throw new Error("rollback quote requires a declared custom error containing one uint256");
  return fragment;
}

export function validateDeclarativeQuoteOutput(raw: unknown): asserts raw is DeclarativeQuoteOutput {
  keys(raw, ["version", "steps", "result", "exports", "nativeBoundary"], "quote output");
  const definition = raw as DeclarativeQuoteOutput;
  if (definition.nativeBoundary !== undefined && definition.nativeBoundary !== true) throw new Error("invalid quote native boundary");
  if (definition.version !== 1 || !Array.isArray(definition.steps) || !definition.steps.length || definition.steps.length > 64)
    throw new Error("declared quote output steps");
  if (definition.nativeBoundary && !definition.steps.some(step => step.errorSignature !== undefined))
    throw new Error("native quote boundary requires an explicit rollback quote");
  keys(definition.result, ["runtime"], "quote output result");
  if (typeof definition.result.runtime !== "string" || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(definition.result.runtime) || forbidden.has(definition.result.runtime))
    throw new Error("declared quote output result");
  const ids = new Set<string>(), captures = new Set<string>(["amountIn"]);
  const save = (name: unknown) => {
    if (typeof name !== "string" || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(name) || forbidden.has(name) || captures.has(name))
      throw new Error("duplicate or invalid quote runtime capture");
    captures.add(name);
  };
  const refs = (value: unknown): void => {
    if (dynamic(value)) {
      keys(value, ["runtime"], "quote runtime reference");
      if (!captures.has(value.runtime)) throw new Error("unknown quote runtime capture");
    } else if (value && typeof value === "object") Object.values(value).forEach(refs);
  };
  for (const step of definition.steps) {
    keys(step, ["id", "call", "static", "errorSignature", "math"], "quote output step");
    if (typeof step.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(step.id) || forbidden.has(step.id) || ids.has(step.id))
      throw new Error("duplicate or invalid quote output step id");
    ids.add(step.id);
    if ((step.call !== undefined ? 1 : 0) + (step.math !== undefined ? 1 : 0) !== 1)
      throw new Error("quote output step requires exactly one call or math definition");
    if (step.call !== undefined) {
      if (step.errorSignature === undefined) {
        if (step.static !== true) throw new Error("quote output calls must be static");
      } else {
        if (step.static !== undefined || typeof step.errorSignature !== "string") throw new Error("invalid rollback quote mode");
        quoteError(step.errorSignature);
      }
      keys(step.call, ["target", "signature", "args", "save", "checks"], "quote output call");
      if (!["target", "signature", "args"].every(key => Object.hasOwn(step.call, key))) throw new Error("declared quote output call shape");
      refs(step.call.args);
      if (step.call.save !== undefined) {
        if (!step.call.save || typeof step.call.save !== "object" || Array.isArray(step.call.save)) throw new Error("quote output call captures");
        for (const [name, index] of Object.entries(step.call.save)) {
          save(name);
          if (!Number.isSafeInteger(index) || (index as number) < 0) throw new Error("quote output return index");
        }
      }
      refs(step.call.checks);
    } else {
      if (step.static !== undefined || step.errorSignature !== undefined) throw new Error("quote output math cannot contain call flags");
      keys(step.math, ["model", "inputs", "outputs", "checks"], "quote output math");
      if (!["model", "inputs", "outputs"].every(key => Object.hasOwn(step.math!, key))) throw new Error("declared quote output math shape");
      if (typeof step.math!.model !== "string" || !step.math!.outputs || typeof step.math!.outputs !== "object" || Array.isArray(step.math!.outputs))
        throw new Error("declared quote output math shape");
      refs(step.math!.inputs);
      Object.values(step.math!.outputs).forEach(save);
      refs(step.math!.checks);
    }
  }
  refs(definition.result);
  if (definition.result.runtime === "amountIn") throw new Error("quote output must be a computed result");
  if (definition.exports !== undefined) {
    keys(definition.exports, Object.keys(definition.exports), "quote output exports");
    for (const [name, value] of Object.entries(definition.exports)) {
      assertPublicRuntimeCaptureName(name);
      if (name.startsWith("quoteLocal")) throw new Error("private quote export name");
      keys(value, ["runtime"], "quote output export"); refs(value);
      if (typeof value.runtime !== "string" || value.runtime === "amountIn")
        throw new Error("quote export must identify a computed capture");
    }
  }
}

/** Lower only static calls and whitelisted arithmetic. Names are local to this
 * quote block, including its return value, so direct execution can inline the
 * same operations without clobbering execution captures or invocation r0. */
function quoteOperations(definition: DeclarativeQuoteOutput, resolved: (value: Value) => Value,
  options: DeclarativeExecutionOptions): { operations: Operation[]; result: { runtime: string };
    exports: Readonly<Record<string, { runtime: string }>> } {
  validateDeclarativeQuoteOutput(definition);
  const operations: Operation[] = [];
  const provenance = new Map<string, { read: boolean; input: boolean }>([["amountIn", { read: false, input: true }]]);
  const name = (value: string) => value === "amountIn" ? value : `quoteLocal${value}`;
  const refs = (value: Value): { read: boolean; input: boolean } => {
    if (dynamic(value)) {
      keys(value, ["runtime"], "quote runtime reference");
      const origin = provenance.get(value.runtime);
      if (!origin) throw new Error(`unknown quote runtime capture ${value.runtime}`);
      return origin;
    }
    const origins = value && typeof value === "object" ? Object.values(value).map(refs) : [];
    return { read: origins.some(origin => origin.read), input: origins.some(origin => origin.input) };
  };
  const rename = (value: Value): Value => dynamic(value) ? reference(name(value.runtime)) : Array.isArray(value)
    ? value.map(rename) : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rename(item)])) : value;
  const save = (capture: string, origin: { read: boolean; input: boolean }) => {
    if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(capture) || forbidden.has(capture) || provenance.has(capture))
      throw new Error("duplicate or invalid quote runtime capture");
    provenance.set(capture, origin);
  };
  const checks = (items: Value) => {
    if (items !== undefined && !Array.isArray(items)) throw new Error("quote output checks must be an array");
    for (const item of items ?? []) { refs(item); operations.push({ kind: "check", check: rename(item) }); }
  };
  for (const step of definition.steps) {
    if (step.call !== undefined) {
      const call = resolved(step.call) as Call;
      keys(call, ["target", "signature", "args", "save", "checks"], "quote output call");
      // Runtime references are ABI input words, never targets or signatures.
      if (typeof call.target !== "string" || typeof call.signature !== "string" || !Array.isArray(call.args))
        throw new Error("declared quote output call shape");
      const origin = refs(call.args);
      const saved = Object.entries(call.save ?? {});
      for (const [capture] of saved) save(capture, { read: true, input: origin.input });
      operations.push({ kind: "call", static: step.static === true, errorSignature: step.errorSignature,
        call: { ...call, args: rename(call.args), checks: undefined,
        save: Object.fromEntries(saved.map(([capture, offset]) => [name(capture), offset])) } });
      checks(call.checks);
    } else {
      if (!options.math) throw new Error("runtime math module is undefined");
      const math = resolved(step.math);
      const inputs = Object.fromEntries(Object.entries(math.inputs).map(([key, value]) =>
        [key, dynamic(value) ? value : uint(value as RuntimeValue)]));
      // Even an injected math registry cannot add a CALL/value/approval opcode.
      for (const operation of options.math.expand(math.model, inputs, math.outputs, `Quote${step.id}Math`)) {
        keys(operation, ["name", "op", "left", "right"], "quote runtime math operation");
        if (!["add", "sub", "mul", "div", "shr", "and", "min", "eq"].includes(operation.op))
          throw new Error("quote output arithmetic operation");
        const origin = refs([operation.left, operation.right]);
        save(operation.name, origin);
        operations.push({ kind: "math", name: name(operation.name), op: operation.op,
          left: rename(operation.left), right: rename(operation.right) });
      }
      checks(math.checks);
    }
  }
  const origin = refs(definition.result);
  if (!origin.read || !origin.input) throw new Error("quote output must derive from chain reads and actual input");
  const result = reference(name(definition.result.runtime));
  operations.push({ kind: "check", check: { left: result, operator: "gte", right: 1n } });
  return { operations, result, exports: Object.fromEntries(Object.entries(definition.exports ?? {})
    .map(([key, value]) => [key, reference(name(value.runtime))])) };
}

/** Conditions choose a complete set of calls before bytecode generation. They
 * never branch on an off-chain amount/minimum or on runtime registers. The
 * omitted minimum cannot give quoted and runtime execution different steps. */
function selectExecutionSteps(definition: DeclarativeConversionExecution, input: Environment,
  values?: DeclarationValues): DeclarativeConversionExecution {
  const recipient = input.settlement?.recipient ?? input.recipient ?? input.executor;
  const env = { ...executionContext(input, true), recipient,
    directSettlement: input.settlementRequested === true || input.settlement !== undefined,
    externalRecipient: String(recipient).toLowerCase() !== String(input.executor).toLowerCase(),
    fundedSettlement: input.settlement?.kind !== "deferred-input", deferredSettlement: input.settlement?.kind === "deferred-input" };
  if (definition.settlement.directOutputWhen !== undefined) {
    const { directOutputWhen, ...settlement } = definition.settlement;
    const enabled = typeof directOutputWhen === "boolean" ? directOutputWhen : values?.evaluate(directOutputWhen, env);
    if (typeof enabled !== "boolean" || typeof settlement.directOutput !== "boolean")
      throw new Error("direct output condition must resolve to boolean");
    definition = { ...definition, settlement: { ...settlement, directOutput: settlement.directOutput && enabled } };
  }
  if (definition.version !== 2) return definition;
  // A deferred invocation may have a different terminal call from ordinary
  // funded execution. Only select this frame when its authenticated payer exists.
  if (input.settlement?.kind === "deferred-input" && definition.framedSettlement?.frame) {
    definition = { ...definition, steps: [{ id: "settlementFrame", frame: definition.framedSettlement.frame }] };
  }
  if (!Array.isArray(definition.steps) || definition.steps.length > 64)
    throw new Error("declared execution steps require a bounded list");
  if (!definition.steps.some((step: Value) => step.when !== undefined || step.op !== undefined)) return definition;
  const declarations = definition.steps.flatMap((step: Value) => {
    if (step.op === undefined) return [step];
    if (!values) throw new Error("execution step projection requires the common value evaluator");
    const projected = values.evaluate(step, env);
    if (!Array.isArray(projected)) throw new Error("execution step projection must return a list");
    return projected;
  });
  if (declarations.length > 64) throw new Error("declared execution steps require a bounded list");
  const steps = declarations.filter((step: Value) => {
    if (!step || typeof step !== "object" || Array.isArray(step)) throw new Error("invalid execution step");
    if (step.when === undefined) return true;
    const selected = typeof step.when === "boolean" ? step.when : values?.evaluate(step.when, env);
    if (typeof selected !== "boolean") throw new Error("execution step condition must resolve to boolean");
    return selected;
  }).map(({ when: _when, ...step }: Value) => step);
  if (input.settlement?.kind !== "quote-output" && !steps.some((step: Value) => step.frame !== undefined || step.call !== undefined && step.static !== true))
    throw new Error("selected execution requires a state-changing step");
  return { ...definition, steps };
}

/** Collections expand only at compilation; the VM still receives bounded
 * concrete operations. Existing static arrays retain their order and bytes. */
function resolveEffects(definition: DeclarativeConversionExecution, resolve: (value: Value) => Value): Value[] {
  if (!Array.isArray(definition.effects) || definition.effects.length > 64)
    throw new Error("declared effects must be a bounded array");
  const effects = definition.effects.flatMap(effect => {
    const value = resolve(effect);
    if (definition.version === 2 && effect?.op !== undefined) {
      if (!Array.isArray(value)) throw new Error("effect projection must return a list");
      return value;
    }
    return [value];
  });
  if (effects.length > 64) throw new Error("declared effects must be a bounded array");
  return effects.filter(effect => {
    if (!effect || typeof effect !== "object" || Array.isArray(effect)) throw new Error("invalid asset effect");
    return effect.when === undefined || effect.when;
  });
}

function scanPrivateAndQuoteReferences(value: Value): boolean {
  if (!value || typeof value !== "object") return false;
  if (dynamic(value) && typeof value.runtime === "string") {
    if (value.runtime.startsWith("quoteLocal")) throw new Error("private quote capture requires an explicit export");
    if (value.runtime.startsWith("guard")) throw new Error("private conservation capture is compiler-owned");
  }
  let hasQuote = Object.hasOwn(value, "quoteOutput");
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (scanPrivateAndQuoteReferences(value[i])) hasQuote = true;
    }
  } else {
    for (const k in value) {
      if (Object.hasOwn(value, k) && scanPrivateAndQuoteReferences(value[k])) hasQuote = true;
    }
  }
  return hasQuote;
}

function rejectQuotedAmounts(value: unknown): void {
  if (typeof value === "string" && /^\$(amountIn|quotedAmountOut|exactEvidence)(\.|$)/.test(value)) {
    throw new Error("execution declarations must use invocation-local runtime amounts");
  }
  if (value && typeof value === "object") {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) rejectQuotedAmounts(value[i]);
    } else {
      for (const k in value) if (Object.hasOwn(value, k)) rejectQuotedAmounts((value as Record<string, unknown>)[k]);
    }
  }
}

export function assertDeclarativeExecutionSource(value: unknown): asserts value is CanonicalSource {
  const source = value as CanonicalSource | undefined;
  if (!source || !Number.isSafeInteger(source.number) || source.number < 0 ||
      !Number.isSafeInteger(source.generation) || source.generation < 0 || !/^0x[0-9a-fA-F]{64}$/.test(source.hash)) {
    throw new Error("declared execution requires canonical source");
  }
}

/** Compile the shared conversion lifecycle, not a Family-provided program.
 * JSON describes calls, permissions and effects. Registers, input patching,
 * allowance sequencing and before/after checks are owned here. */
export function buildDeclarativeExecutionProgram(
  definition: DeclarativeConversionExecution,
  input: Environment,
  values: DeclarationValues,
  options: DeclarativeExecutionOptions = {},
): RuntimeAmountProgram {
  const frozenInputDef = Object.isFrozen(definition);
  let cachedBase = frozenInputDef ? validatedDefinitionBaseCache.get(definition) : undefined;
  if (!cachedBase) {
    keys(definition, ["version", "settlement", "protectedAddresses", "allowZeroMinimum", "contextChecks", "requireCanonicalSource", "rejectRuntimeEvidence", "preflight", "envelopes", "approval", "call", "steps", "deferred", "framedSettlement", "quoteOutput", "effects"], "execution definition");
    if (definition.allowZeroMinimum !== undefined && definition.allowZeroMinimum !== true) throw new Error("invalid declared minimum-output policy");
    if (definition.version !== 1 && definition.version !== 2) throw new Error("unsupported declared execution version");
    if (definition.version === 1 && (Object.hasOwn(definition, "steps") || Object.hasOwn(definition, "deferred") || Object.hasOwn(definition, "framedSettlement") || Object.hasOwn(definition, "quoteOutput")) || definition.version === 2 &&
        (Object.hasOwn(definition, "call") || Object.hasOwn(definition, "approval"))) throw new Error("mixed execution versions");
    rejectQuotedAmounts(definition);
    const { quoteOutput: _privateQuote, ...publicDefinition } = definition as DeclarativeConversionExecution & { quoteOutput?: DeclarativeQuoteOutput };
    const hasQuoteRef = scanPrivateAndQuoteReferences(publicDefinition);
    cachedBase = { hasQuoteRef };
    if (frozenInputDef) validatedDefinitionBaseCache.set(definition, cachedBase);
  }
  const originalDefinition = definition;
  definition = selectExecutionSteps(definition, input, values);
  if (definition.version === 2 && (!Array.isArray(definition.steps) || !definition.steps.length && input.settlement?.kind !== "quote-output"))
    throw new Error("declared execution steps must be nonempty");
  keys(definition.settlement, ["directOutput", "settleOutput"], "settlement");
  if (typeof definition.settlement.directOutput !== "boolean") throw new Error("declared settlement capability");
  const request = input.settlement;
  if (!supportsDeclarativeSettlement(definition, input)) throw new Error("unsupported declared settlement request");
  const deferred = request?.kind === "deferred-input";
  const debtDelivery = request?.kind === "settle-output";
  if (debtDelivery) {
    if (definition.version !== 2 || !definition.settlement.settleOutput ||
        typeof request.amountIn !== "bigint" || request.amountIn <= 0n || request.amountIn > MaxUint256)
      throw new Error("invalid fixed input for debt delivery");
    // This invocation consumes an authenticated debt in r0. Its funded input
    // comes from the selected trial; an off-chain quote cannot set either value.
    definition = { ...definition, steps: definition.settlement.settleOutput.steps,
      quoteOutput: undefined, deferred: undefined, framedSettlement: undefined,
      settlement: { directOutput: true } };
  }
  const recipient = request?.recipient ?? input.recipient ?? input.executor;
  const minAmountOut = input.minAmountOut === undefined ? 1n : uint(input.minAmountOut);
  const context = executionContext(input);
  const env = { ...context, recipient, minAmountOut, directSettlement: input.settlementRequested === true || request !== undefined,
    externalRecipient: String(recipient).toLowerCase() !== String(input.executor).toLowerCase(),
    fundedSettlement: !deferred, deferredSettlement: deferred };
  for (const check of definition.contextChecks ?? []) {
    keys(check, ["condition", "error"], "execution context check");
    if (values.evaluate(check.condition, env) !== true) throw new Error(check.error);
  }
  const protectedAddresses = values.evaluate(definition.protectedAddresses, env);
  if (!Array.isArray(protectedAddresses)) throw new Error("declared protected addresses");
  runtimeExecutor(input.executor, ...protectedAddresses);
  runtimeExecutor(recipient, ...protectedAddresses);
  if (definition.requireCanonicalSource) assertDeclarativeExecutionSource(input.source);
  if (definition.rejectRuntimeEvidence && input.runtimeEvidence?.length) throw new Error("declared pending execution unsupported");
  let operations: Operation[] = [];
  let quoteExports: Readonly<Record<string, { runtime: string }>> = {};
  const resolveQuoteReferences = (value: Value): Value => {
    if (!value || typeof value !== "object") return value;
    if (value.when !== undefined && !value.when) return value;
    if (Object.hasOwn(value, "quoteOutput")) {
      keys(value, ["quoteOutput"], "quote output reference");
      if (typeof value.quoteOutput !== "string" || !Object.hasOwn(quoteExports, value.quoteOutput))
        throw new Error("unknown or unavailable quote output export");
      return quoteExports[value.quoteOutput];
    }
    return Array.isArray(value) ? value.map(resolveQuoteReferences)
      : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveQuoteReferences(item)]));
  };
  const foldedConstants = new Map<string, bigint>();
  const substituteFolded = (value: Value): Value => {
    if (foldedConstants.size === 0 || value === null || typeof value !== "object") return value;
    if (dynamic(value)) {
      if (Object.keys(value).length === 1 && typeof value.runtime === "string") {
        const folded = foldedConstants.get(value.runtime);
        if (folded !== undefined) return folded;
      }
      return value;
    }
    if (Array.isArray(value)) return value.map(substituteFolded);
    return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, substituteFolded(item)]));
  };
  const resolved = (value: Value) => {
    const result = values.evaluate(value, env);
    return scanPrivateAndQuoteReferences(result) ? resolveQuoteReferences(result) : result;
  };
  const neededExports = new Set<string>();
  function collectQuoteReferences(value: Value): void {
    if (!value || typeof value !== "object" || value.when !== undefined && !value.when) return;
    if (Object.hasOwn(value, "quoteOutput")) {
      keys(value, ["quoteOutput"], "quote output reference");
      if (typeof value.quoteOutput !== "string") throw new Error("invalid quote output reference");
      neededExports.add(value.quoteOutput); return;
    }
    Object.values(value).forEach(collectQuoteReferences);
  }
  const hasQuoteRefInActive = definition === originalDefinition
    ? cachedBase.hasQuoteRef
    : (() => {
        const { quoteOutput: _q, ...rest } = definition as DeclarativeConversionExecution & { quoteOutput?: DeclarativeQuoteOutput };
        const hasQ = (value: Value): boolean => !!value && typeof value === "object" &&
          (Object.hasOwn(value, "quoteOutput") || Object.values(value).some(hasQ));
        return hasQ(rest);
      })();
  if (hasQuoteRefInActive || definition.version === 2 && definition.quoteOutput?.exports) {
    const { quoteOutput: _quoteDefinition, ...active } = definition as DeclarativeConversionExecution & { quoteOutput?: DeclarativeQuoteOutput };
    // Dormant settlement recipes must not add reads to a normal funded call.
    const activeDefinition = { ...active, settlement: { directOutput: definition.settlement.directOutput },
      ...(definition.version === 2 && definition.framedSettlement?.frame && !deferred && { framedSettlement: undefined }) };
    collectQuoteReferences(values.evaluate(activeDefinition, env));
  }
  const addCall = (call: Call, isStatic: boolean) => {
    const resolvedCall = substituteFolded(call) as Call;
    keys(resolvedCall, ["target", "signature", "args", "save", "checks", "when", ...(definition.version === 2 ? ["value"] : [])], "call");
    if (isStatic && resolvedCall.value !== undefined) throw new Error("static declared calls cannot send value");
    operations.push({ kind: "call", call: resolvedCall, static: isStatic });
    for (const check of resolvedCall.checks ?? []) {
      if (options.foldedStaticCallResults !== undefined && !dynamic(check.left) && !dynamic(check.right)) {
        assertFoldedCheck(check);
      } else {
        operations.push({ kind: "check", check });
      }
    }
  };
  const check = (left: RuntimeValue, operator: Check["operator"], right: RuntimeValue) =>
    operations.push({ kind: "check", check: { left, operator, right } });
  // Zero debit cannot masquerade as a successful conversion, in either mode.
  check(reference("amountIn"), "gte", 1n);
  if (options.creditRuntimeRate !== undefined) {
    const { num, den } = options.creditRuntimeRate;
    if (typeof num !== "bigint" || typeof den !== "bigint" || num <= 0n || den <= 0n || num > MaxUint256 || den > MaxUint256) {
      throw new Error("invalid credit runtime rate");
    }
    if (definition.version === 1) {
      check((1n << 255n) - 1n, "gte", reference("amountIn"));
    }
    operations.push(
      { kind: "math", name: "creditAmountScaled", op: "mul", left: reference("amountIn"), right: num },
      { kind: "math", name: "creditAmountOut", op: "div", left: reference("creditAmountScaled"), right: den },
    );
    check(reference("creditAmountOut"), "gte", 1n);
    if (definition.version === 1) {
      check((1n << 255n) - 1n, "gte", reference("creditAmountOut"));
    }
  }
  if (debtDelivery) check(reference("settlementDebt"), "gte", 1n);
  if (neededExports.size && (definition.version !== 2 || !definition.quoteOutput))
    throw new Error("execution references an undeclared quote output module");
  const quote = definition.version === 2 && definition.quoteOutput &&
    (neededExports.size > 0 || request?.kind === "quote-output" || request?.kind === "direct-output")
    ? quoteOperations(definition.quoteOutput, resolved, options) : undefined;
  quoteExports = quote?.exports ?? {};
  for (const name of neededExports) if (!Object.hasOwn(quoteExports, name)) throw new Error("unknown quote output export");
  if (quote) operations.push(...quote.operations);
  if (request?.kind === "quote-output") {
    if (!quote) throw new Error("declared quote output unavailable");
    operations.push({ kind: "result", value: quote.result });
    return emit(operations, 2);
  }
  for (const declaration of definition.preflight ?? []) {
    const call = resolved(declaration);
    if (call.when === undefined || call.when) addCall(call, true);
  }
  const effects = resolveEffects(definition, resolved);
  const debit = effects.filter(effect => effect.kind === "debit");
  const credits = effects.filter(effect => effect.kind === "credit");
  const multipleOutputs = credits.length > 1;
  const credit = multipleOutputs ? credits.filter(effect => effect.role === "route-output") : credits;
  if (multipleOutputs && (definition.version !== 2 || definition.deferred !== undefined || definition.framedSettlement !== undefined ||
      definition.steps.some((step: Value) => step.frame !== undefined)))
    throw new Error("multiple output effects require plain funded execution");
  const same = fastSameAddress;
  const legacyNative = definition.version === 2 ? executionNativeSides(input.route) : null;
  const native = definition.version === 2 ? directNativeSides(input.route) : null;
  if (multipleOutputs && native) throw new Error("multiple output effects require ERC20 asset boundaries");
  // Sending value is a shared operation; a token-only route cannot subsidize
  // it from native inventory even if the JSON omits an unchanged-native row.
  if (definition.version === 2 && !native && !effects.some(effect => effect.kind === "unchanged-native"))
    effects.push({ kind: "unchanged-native" });
  const bindsAsset = (effect: Value, side: "input" | "output") => {
    const routeToken = side === "input" ? input.route.tokenIn : input.route.tokenOut;
    if (legacyNative?.[side]) return effect.asset === "native" && effect.token === undefined;
    if (isZeroToken(routeToken)) {
      return (effect.asset === "native" && effect.token === undefined) ||
        (effect.asset !== "native" && effect.token !== undefined && same(effect.token, ZeroAddress));
    }
    return effect.asset !== "native" && effect.token !== undefined && same(effect.token, routeToken);
  };
  const fullInput = debit.length === 1 && dynamic(debit[0].equals) && debit[0].equals.runtime === "amountIn";
  const budgetInput = definition.version === 2 && debit.length === 1 && !fullInput &&
    dynamic(debit[0].maximum) && debit[0].maximum.runtime === "amountIn";
  if (debit.length !== 1 || credit.length !== 1 || !bindsAsset(debit[0], "input") ||
      !same(debit[0].account, input.executor) || !(fullInput || budgetInput) ||
      !bindsAsset(credit[0], "output") || !same(credit[0].account, recipient)) {
    throw new Error("declared conversion must bind full debit or bounded budget and fresh receipt to the route");
  }
  if (quote && !fullInput && !budgetInput) throw new Error("quoted direct output requires an authenticated debit policy");
  if (debtDelivery && (!fullInput || multipleOutputs || native))
    throw new Error("debt delivery requires one fully funded ERC20 input and one recipient");
  if (multipleOutputs) {
    const assets = new Set<string>();
    for (const effect of credits) {
      if (effect.asset === "native" || isZeroToken(effect.token) || !["route-output", "side-output"].includes(effect.role) ||
          ![input.executor, recipient].some(account => same(effect.account, account)) ||
          same(effect.token, input.route.tokenIn) || effect !== credit[0] && same(effect.token, input.route.tokenOut) ||
          effect !== credit[0] && effect.equals === undefined && effect.minimum === undefined)
        throw new Error("multiple output effects require unique assets, owners and explicit side receipt bounds");
      const asset = fastGetAddress(effect.token);
      if (assets.has(asset)) throw new Error("duplicate output asset effect");
      assets.add(asset);
    }
    if (env.externalRecipient) {
      // A different receiver cannot be paid with the other party's old assets.
      // Temporary delivery followed by forwarding is fine; only the final
      // balances at the non-receiving party must be unchanged.
      for (const effect of credits) {
        const account = same(effect.account, recipient) ? input.executor : recipient;
        if (!effects.some(row => row.kind === "unchanged-token" && same(row.token, effect.token) && same(row.account, account)))
          effects.push({ kind: "unchanged-token", token: effect.token, account });
      }
      if (!effects.some(row => row.kind === "unchanged-token" && same(row.token, input.route.tokenIn) && same(row.account, recipient)))
        effects.push({ kind: "unchanged-token", token: input.route.tokenIn, account: recipient });
    }
  }
  // The direct path cannot settle a short receipt out of old inventory, or
  // return a cross-asset rebate to either party. These guards are shared and
  // mandatory even if the declaration omitted them.
  if (quote && env.externalRecipient) {
    for (const [token, account] of [[input.route.tokenIn, recipient], [input.route.tokenOut, input.executor]]) {
      if (!isZeroToken(token) && !effects.some(effect => effect.kind === "unchanged-token" && same(effect.token, token) && same(effect.account, account)))
        effects.push({ kind: "unchanged-token", token, account });
    }
  }
  const isEffectNative = (effect: Value): boolean =>
    effect.kind === "unchanged-native" || effect.asset === "native" ||
    (effect.token !== undefined && isZeroToken(effect.token));
  function validateEffect(effect: Value) {
      keys(effect, ["kind", "token", "account", "direction", "equals", "minimum", "when",
        ...(definition.version === 2 ? ["asset", "maximum", "role"] : [])], "effect");
      if (!["debit", "credit", "supply", "unchanged-token", "unchanged-native"].includes(effect.kind)) throw new Error("unknown declared effect");
      if (effect.asset !== undefined && !["erc20", "native"].includes(effect.asset)) throw new Error("declared effect asset");
      if (effect.role !== undefined && (effect.kind !== "credit" || !["route-output", "side-output"].includes(effect.role) ||
          !multipleOutputs && effect.role !== "route-output")) throw new Error("invalid asset effect role");
      if (effect.asset === "native" && (effect.token !== undefined || !same(effect.account, input.executor) ||
          !["debit", "credit", "unchanged-native"].includes(effect.kind))) throw new Error("native effects require executor balance");
      if (effect.token !== undefined && isZeroToken(effect.token) && (effect.asset === "erc20" || !same(effect.account, input.executor) ||
          !["debit", "credit", "unchanged-token"].includes(effect.kind))) throw new Error("native effects require executor balance");
  }
  effects.forEach(validateEffect);
  function captureEffects(items: readonly Value[], prefix: string) {
    for (const [index, effect] of items.entries()) {
      validateEffect(effect);
      operations.push({ kind: "capture", name: `${prefix}${index}Before`, token: effect.token, account: effect.account,
        supply: effect.kind === "supply", native: isEffectNative(effect) });
    }
  }
  function assertEffects(items: readonly Value[], prefix: string, routeEffects: boolean, positiveCredits = true) {
    for (const [index, effect] of items.entries()) {
      const before = `${prefix}${index}Before`, after = `${prefix}${index}After`, delta = `${prefix}${index}Delta`;
      operations.push({ kind: "capture", name: after, token: effect.token, account: effect.account,
        supply: effect.kind === "supply", native: isEffectNative(effect) });
      if (effect.kind.startsWith("unchanged-")) { check(reference(after), "eq", reference(before)); continue; }
      const increase = effect.kind === "credit" || effect.kind === "supply" && effect.direction === "increase";
      if (effect.kind === "supply" && !["increase", "decrease"].includes(effect.direction)) throw new Error("declared supply direction");
      operations.push({ kind: "difference", name: delta, left: increase ? after : before, right: increase ? before : after });
      if (effect.kind === "credit" && positiveCredits) check(reference(delta), "gte", routeEffects && effect === credit[0] && minAmountOut > 0n ? minAmountOut : 1n);
      if (effect.kind === "debit" && definition.version === 2) check(reference(delta), "gte", 1n);
      if (effect.equals !== undefined) check(reference(delta), "eq", substituteFolded(effect.equals));
      if (effect.maximum !== undefined) check(substituteFolded(effect.maximum), "gte", reference(delta));
      if (effect.minimum !== undefined && (!routeEffects || effect !== credit[0] || effect.minimum !== minAmountOut)) check(reference(delta), "gte", substituteFolded(effect.minimum));
    }
  }
  const canElideEnclosingFlowBoundary =
    options.elideEnclosingFlowBoundaryChecks === true &&
    request === undefined &&
    !deferred &&
    !debtDelivery &&
    !quote &&
    !multipleOutputs &&
    !native &&
    !legacyNative &&
    !env.externalRecipient &&
    definition.envelopes === undefined;
  const isFlowSubsumedEffect = (effect: Value): boolean => {
    if (!canElideEnclosingFlowBoundary) return false;
    if (effect.kind === "unchanged-native") return true;
    if (effect === debit[0]) {
      return effect.minimum === undefined && ((fullInput && effect.maximum === undefined) || (budgetInput && effect.equals === undefined));
    }
    if (effect === credit[0]) {
      return effect.equals === undefined && effect.maximum === undefined &&
        (effect.minimum === undefined || (!dynamic(effect.minimum) && uint(effect.minimum) <= 1n));
    }
    return false;
  };
  const measuredEffects = deferred
    ? effects.filter(effect => !["debit", "credit"].includes(effect.kind))
    : canElideEnclosingFlowBoundary
      ? effects.filter(effect => !isFlowSubsumedEffect(effect))
      : effects;
  captureEffects(measuredEffects, "effect");
  function addStep(call: Value, declaredApproval: Value | undefined, isStatic = false, callAlreadyResolved = false) {
    const rawApproval = declaredApproval === undefined ? undefined : resolved(declaredApproval);
    if (rawApproval) keys(rawApproval, ["token", "spender", "mode", "requireBool", "verifyAllowance", "when",
      ...(definition.version === 2 ? ["amount"] : [])], "approval");
    const approval = rawApproval && (rawApproval.when === undefined || rawApproval.when) ? rawApproval : undefined;
    if (isStatic && approval) throw new Error("static declared step cannot approve");
    if (approval && isZeroToken(approval.token)) throw new Error("native ETH cannot use ERC20 approval");
    const approvedAmount = substituteFolded(approval?.amount ?? reference("amountIn"));
    const streamline = options.streamlineExactClearApproval === true && approval?.mode === "exact-clear";
    const usePersistentEnsure =
      options.persistentEnsureAllowance === true &&
      approval?.mode === "exact-clear" &&
      dynamic(approvedAmount) &&
      approvedAmount.runtime === "amountIn" &&
      !approval.requireBool;
    const isUsdtApproval = streamline && fastSameAddress(approval.token, USDT_MAINNET);
    const exactFullSpend = streamline && fullInput && dynamic(approvedAmount) && approvedAmount.runtime === "amountIn";
    const approvalCall = (actual: boolean, verify = Boolean(approval?.verifyAllowance)) => {
      if (!approval) return;
      const amount: RuntimeValue = actual ? approvedAmount : 0n;
      addCall({ target: approval.token, signature: "function approve(address,uint256) returns(bool)",
        args: [approval.spender, amount], ...(approval.requireBool ? { save: { approvalResult: 0 },
          checks: [{ left: reference("approvalResult"), operator: "eq", right: true }] } : {}) }, false);
      if (verify) addCall({ target: approval.token,
        signature: "function allowance(address,address) view returns(uint256)", args: [input.executor, approval.spender],
        save: { allowanceResult: 0 }, checks: [{ left: reference("allowanceResult"), operator: "eq", right: amount }] }, true);
    };
    if (approval) {
      if (approval.mode === "ensure") {
        if (approval.amount !== undefined) throw new Error("explicit approval amount requires exact-clear policy");
        operations.push({ kind: "allowance", token: approval.token, spender: approval.spender });
      } else if (usePersistentEnsure) {
        operations.push({ kind: "allowance", token: approval.token, spender: approval.spender });
      } else if (approval.mode === "exact-clear") {
        if (!streamline) {
          approvalCall(false);
          approvalCall(true);
        } else {
          if (isUsdtApproval) approvalCall(false, false);
          approvalCall(true, false);
        }
      }
      else throw new Error("unknown declared approval mode");
    }
    addCall(callAlreadyResolved ? call : resolved(call), isStatic);
    if (approval?.mode === "exact-clear" && !usePersistentEnsure) {
      if (!streamline) approvalCall(false);
      else if (!exactFullSpend || isUsdtApproval) approvalCall(false, false);
    }
  }
  function wrapConservation(compiled: RuntimeAmountProgram, declared: Value): RuntimeAmountProgram {
    const outerOperations = operations;
    if (definition.version !== 2 || deferred || debtDelivery || definition.framedSettlement)
      throw new Error("conservation envelopes require ordinary funded execution");
    const envelopes = resolved(declared);
    if (!Array.isArray(envelopes) || envelopes.length > 64)
      throw new Error("conservation envelopes require a bounded list");
    for (const envelope of [...envelopes].reverse()) {
      keys(envelope, ["preflight", "steps", "effects"], "conservation envelope");
      if (!Array.isArray(envelope.effects) || !envelope.effects.length || envelope.effects.length > 8 ||
          envelope.preflight !== undefined && (!Array.isArray(envelope.preflight) || envelope.preflight.length > 32) ||
          envelope.steps !== undefined && (!Array.isArray(envelope.steps) || envelope.steps.length > 32))
        throw new Error("conservation envelope group bounds");
      operations = [];
      const localCaptures = new Set<string>();
      const captureName = (name: unknown) => {
        assertPublicRuntimeCaptureName(name);
        if (localCaptures.has(name) || /^(?:effect|stepEffect)[0-9]+/.test(name) || name.startsWith("quoteLocal") ||
            ["approvalResult", "allowanceResult"].includes(name)) throw new Error("duplicate or reserved conservation capture");
        localCaptures.add(name);
      };
      const read = (call: Call) => { Object.keys(call.save ?? {}).forEach(captureName); addCall(call, true); };
      for (const call of envelope.preflight ?? []) read(call);
      for (const step of envelope.steps ?? []) {
        keys(step, ["id", "static", "call", "math"], "conservation preparation");
        if (typeof step.id !== "string" || !/^[A-Za-z][A-Za-z0-9]*$/.test(step.id) ||
            (step.call !== undefined ? 1 : 0) + (step.math !== undefined ? 1 : 0) !== 1)
          throw new Error("conservation preparation shape");
        if (step.call !== undefined) {
          if (step.static !== true) throw new Error("conservation preparation must be read-only");
          read(step.call);
        } else {
          if (step.static !== undefined || !options.math) throw new Error("conservation arithmetic requires an inline model");
          keys(step.math, ["model", "inputs", "outputs", "checks"], "conservation math");
          const inputs = Object.fromEntries(Object.entries(step.math.inputs).map(([name, value]) =>
            [name, dynamic(value) ? value : uint(value as RuntimeValue)]));
          const expanded = options.math.expand(step.math.model, inputs, step.math.outputs, `Guard${step.id}`);
          expanded.forEach(operation => captureName(operation.name));
          operations.push(...expanded.map(operation => ({ kind: "math" as const, ...operation })));
          for (const item of step.math.checks ?? []) operations.push({ kind: "check", check: item });
        }
      }
      const scopedEffects = envelope.effects.filter((effect: Value) => effect.when === undefined || effect.when);
      for (const effect of scopedEffects) {
        validateEffect(effect);
        if (!["credit", "supply", "unchanged-token", "unchanged-native"].includes(effect.kind) ||
            effect.kind === "credit" && effect.minimum === undefined && effect.equals === undefined)
          throw new Error("conservation envelope requires explicit receipt bounds");
      }
      captureEffects(scopedEffects, "guard");
      operations.push({ kind: "guarded-program", executor: fastGetAddress(input.executor), bytes: compiled.bytes() });
      assertEffects(scopedEffects, "guard", false, false);
      compiled = emit(operations, 2);
    }
    operations = outerOperations;
    return compiled;
  }
  if (definition.version === 1) addStep(definition.call, definition.approval);
  else {
    const ids = new Set<string>(), saves = new Set<string>();
    function validateSaves(call: Value, alreadyResolved = false) {
      for (const name of Object.keys((alreadyResolved ? call : resolved(call)).save ?? {})) {
        assertPublicRuntimeCaptureName(name);
        if (saves.has(name) || /^(?:effect|stepEffect)[0-9]+/.test(name) || name.startsWith("quoteLocal") || ["approvalResult", "allowanceResult"].includes(name))
          throw new Error("duplicate or reserved runtime capture");
        saves.add(name);
      }
    }
    const callback = definition.deferred === undefined ? undefined : resolved(definition.deferred) as DeclarativeDeferredExecution;
    if (callback && callback.stepId !== definition.steps[definition.steps.length - 1]?.id)
      throw new Error("deferred callback must replace the terminal step");
    for (const call of definition.preflight ?? []) validateSaves(call);
    for (const [index, step] of definition.steps.entries()) {
      keys(step, ["id", "call", "frame", "math", "static", "approval", "effects", "envelopes", "input"], "execution step");
      if (typeof step.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(step.id) || forbidden.has(step.id) || ids.has(step.id))
        throw new Error("duplicate or invalid execution step id");
      ids.add(step.id);
      if ([step.call, step.frame, step.math].filter(value => value !== undefined).length !== 1)
        throw new Error("execution step requires exactly one call, frame or math definition");
      if (step.envelopes !== undefined && (step.call === undefined || step.static || deferred) ||
          step.input !== undefined && step.envelopes === undefined)
        throw new Error("step conservation envelopes require an ordinary state-changing call");
      if (step.math !== undefined) {
        keys(step.math, ["model", "inputs", "outputs", "checks"], "runtime math step");
        if (step.approval !== undefined || step.effects !== undefined || step.static !== undefined)
          throw new Error("runtime math step cannot contain calls or effects");
        if (!options.math) throw new Error("runtime math module is undefined");
        const math = substituteFolded(resolved(step.math));
        const inputs = Object.fromEntries(Object.entries(math.inputs).map(([key, value]) =>
          [key, dynamic(value) ? value : uint(value as RuntimeValue)]));
        const operationsForStep = options.math.expand(math.model, inputs, math.outputs, `${step.id}Math`);
        for (const operation of operationsForStep) {
          assertPublicRuntimeCaptureName(operation.name);
          if (saves.has(operation.name) || /^(?:effect|stepEffect)[0-9]+/.test(operation.name) || operation.name.startsWith("quoteLocal") ||
              ["amountIn", "approvalResult", "allowanceResult"].includes(operation.name)) throw new Error("duplicate or reserved runtime math capture");
          saves.add(operation.name);
          const left = substituteFolded(operation.left);
          const right = substituteFolded(operation.right);
          if (!deferred && options.foldedStaticCallResults !== undefined && !dynamic(left) && !dynamic(right)) {
            foldedConstants.set(operation.name, evaluateFoldedMathOp(operation.op, uint(left), uint(right)));
          } else {
            operations.push({ kind: "math", name: operation.name, op: operation.op, left, right });
          }
        }
        if (math.checks !== undefined && !Array.isArray(math.checks)) throw new Error("runtime math checks must be an array");
        for (const rawConstraint of math.checks ?? []) {
          const constraint = substituteFolded(rawConstraint);
          if (!deferred && options.foldedStaticCallResults !== undefined && !dynamic(constraint.left) && !dynamic(constraint.right)) {
            assertFoldedCheck(constraint);
          } else {
            operations.push({ kind: "check", check: constraint });
          }
        }
        continue;
      }
      if (step.frame !== undefined) {
        if (deferred && !definition.framedSettlement || step.static !== undefined || step.approval !== undefined)
          throw new Error("callback frame does not declare deferred settlement, static calls or outer approval");
        const spec = resolved(step.frame) as DeclarativeCallbackFrame;
        validateDeclarativeCallbackFrame(spec); validateSaves(spec.call, true);
        if (step.effects !== undefined && !Array.isArray(step.effects)) throw new Error("step effects must be an array");
        const stepEffects = (step.effects ?? []).map(resolved).filter((effect: Value) => effect.when === undefined || effect.when);
        captureEffects(stepEffects, `stepEffect${index}X`);
        // This witness is resolved in the parent before entering the callback.
        // The frame then independently proves the matching gross receipt.
        if (deferred && quote) check(resolved(definition.framedSettlement!.expectedOutput), "eq", quote.result);
        operations.push({ kind: "frame", spec, math: options.math, depth: 0, ...(deferred ? { settlement: {
          request, executor: input.executor, tokenIn: input.route.tokenIn, tokenOut: input.route.tokenOut,
          recipient: definition.framedSettlement!.recipient === "executor" ? input.executor : input.route.target,
          minimum: minAmountOut, fullInput: !budgetInput,
          ...(definition.framedSettlement!.returnedWords ? { returnedWords: definition.framedSettlement!.returnedWords }
            : { expectedOutput: resolved(definition.framedSettlement!.expectedOutput) }), ...(legacyNative ? { native: legacyNative } : {}),
          constraints: ([[debit[0], "debt"], [credit[0], "output"]] as const).flatMap(([effect, actual]) =>
            ([["equals", "eq"], ["minimum", "gte"], ["maximum", "lte"]] as const).flatMap(([field, operator]) =>
              effect[field] === undefined ? [] : [{ actual, operator, value: effect[field] }])),
        } } : {}) });
        spec.call.checks?.forEach(check => operations.push({ kind: "check", check }));
        assertEffects(stepEffects, `stepEffect${index}X`, false);
        continue;
      }
      const activeCall = deferred && callback && callback.stepId === step.id ? callback.call : step.call;
      const callbackCall = deferred && callback && callback.stepId === step.id;
      const resolvedStepCall = callbackCall ? activeCall : resolved(activeCall);
      validateSaves(resolvedStepCall, true);
      if (resolvedStepCall.when !== undefined) throw new Error("execution step calls cannot silently skip on when");
      if (step.static !== undefined && typeof step.static !== "boolean") throw new Error("invalid execution step static flag");
      if (step.effects !== undefined && !Array.isArray(step.effects)) throw new Error("step effects must be an array");
      if (deferred) {
        if (callback && callback.stepId === step.id) {
          if (step.static || step.effects?.length) throw new Error("terminal deferred step requires its dedicated callback invariants");
          // Unknown/future callback-local captures fail during parent emission;
          // a valid parent witness must also equal this invocation's quote.
          if (quote) check(callback.callback.expectedOutput, "eq", quote.result);
          operations.push({ kind: "callback", spec: callback, input: { executor: input.executor, route: input.route,
            settlement: request, fullInput: !budgetInput } });
          // These are gross route effects: the authenticated callback proves
          // exact fresh output and exact paid debt before/after its continuation.
          // Retain every declared bound even though net balances include that
          // continuation's output consumption and input acquisition.
          check(callback.callback.expectedOutput, "gte", minAmountOut > 0n ? minAmountOut : 1n);
          for (const [effect, actual] of [[debit[0], callback.callback.expectedDebt], [credit[0], callback.callback.expectedOutput]] as const) {
            if (effect.equals !== undefined) check(actual, "eq", effect.equals);
            if (effect.minimum !== undefined) check(actual, "gte", effect.minimum);
            if (effect.maximum !== undefined) check(effect.maximum, "gte", actual);
          }
          continue;
        }
        if (step.static !== true || step.approval !== undefined || step.effects?.length)
          throw new Error("deferred preparation must be read-only calls or math");
      }
      const stepEffects = (step.effects ?? []).map(resolved).filter((effect: Value) => effect.when === undefined || effect.when);
      if (!deferred && step.static === true && step.approval === undefined && stepEffects.length === 0 &&
          step.envelopes === undefined && options.foldedStaticCallResults !== undefined) {
        const candidateCall = substituteFolded(resolvedStepCall) as Call;
        keys(candidateCall, ["target", "signature", "args", "save", "checks", "when"], "call");
        if (typeof candidateCall.target === "string" && typeof candidateCall.signature === "string" &&
            Array.isArray(candidateCall.args) &&
            isImmutableTopologyStaticCall(candidateCall.target, input.route.target, candidateCall.signature) &&
            !Object.values(candidateCall.save ?? {}).some(v => typeof v !== "number")) {
          const encoded = encodeDeclarativeCall(candidateCall.signature, candidateCall.args, { checkedIntegers: true });
          if (encoded.patches.length === 0) {
            const cacheKey = `${fastLowerAddress(candidateCall.target)}:${encoded.data.toLowerCase()}`;
            const rawHex = options.foldedStaticCallResults.get(cacheKey);
            if (rawHex !== undefined) {
              if (rawHex === "reverted") throw new Error("immutable static topology call reverted on pool");
              if (!/^0x(?:[0-9a-f]{2})*$/i.test(rawHex)) throw new Error("invalid folded static return data");
              const { abi, fn } = compiledCallSignature(candidateCall.signature);
              const outWords = declarativeStaticReturnWords(fn.outputs);
              const hexBody = rawHex.slice(2);
              if (hexBody.length < outWords.length * 64) throw new Error("short static topology return data");
              abi.decodeFunctionResult(fn, rawHex);
              for (const [saveName, idx] of Object.entries(candidateCall.save ?? {})) {
                if (!Number.isSafeInteger(idx) || (idx as number) < 0 || (idx as number) >= outWords.length) {
                  throw new Error("declared return word");
                }
                foldedConstants.set(saveName, BigInt("0x" + hexBody.slice((idx as number) * 64, ((idx as number) + 1) * 64)));
              }
              for (const rawCheck of candidateCall.checks ?? []) {
                const check = substituteFolded(rawCheck);
                if (!dynamic(check.left) && !dynamic(check.right)) assertFoldedCheck(check);
                else operations.push({ kind: "check", check });
              }
              continue;
            }
          }
        }
      }
      captureEffects(stepEffects, `stepEffect${index}X`);
      if (step.envelopes === undefined) addStep(resolvedStepCall, step.approval, step.static === true, true);
      else {
        const parentOperations = operations;
        operations = [];
        addStep(resolvedStepCall, step.approval, false, true);
        const nested = emit(operations, 2);
        operations = parentOperations;
        const guarded = wrapConservation(nested, step.envelopes);
        operations.push({ kind: "guarded-program", executor: fastGetAddress(input.executor), bytes: guarded.bytes(),
          amount: resolved(step.input ?? reference("amountIn")) });
      }
      assertEffects(stepEffects, `stepEffect${index}X`, false);
    }
  }
  assertEffects(measuredEffects, "effect", true);
  // Deferred emitters prove gross receipt against the parent witness above;
  // their continuation may consume output, so a net delta is not that receipt.
  if (quote && !deferred) check(reference(`effect${effects.indexOf(credit[0])}Delta`), "eq", quote.result);
  if (debtDelivery) check(reference(`effect${effects.indexOf(credit[0])}Delta`), "eq", reference("settlementDebt"));
  let compiled = emit(operations, definition.version, undefined, debtDelivery ? request.amountIn : undefined);
  if (definition.envelopes !== undefined) compiled = wrapConservation(compiled, definition.envelopes);
  return compiled;
}

function emit(operations: readonly Operation[], version: 1 | 2, frameSeeds?: { offset: number; value: FrameValue }[],
  fixedSettlementInput?: bigint): RuntimeAmountProgram {
  const program = new RuntimeAmountProgram().constant(14, 0n).constant(15, 1n);
  const slots = new Map<string, number>([["amountIn", 0]]);
  const used = new Set<number>([0, 14, 15]);
  if (fixedSettlementInput !== undefined) {
    slots.set("settlementDebt", 0);
    slots.set("amountIn", 1);
    used.add(1);
    program.constant(1, fixedSettlementInput);
  }
  let nativeFrame: { boundary: ReturnType<typeof runtimeDeferredAssetBoundary>; registers: number[] } | undefined;
  function take(): number {
    for (let n = 1; n < 16; n++) if (!used.has(n)) { used.add(n); return n; }
    throw new Error("declared execution exceeds register budget");
  }
  function save(name: string): number {
    if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(name) || name === "amountIn" || name === "settlementDebt" || forbidden.has(name)) throw new Error("invalid runtime capture name");
    const prior = slots.get(name);
    if (prior !== undefined) return prior;
    const reg = take(); slots.set(name, reg); return reg;
  }
  function word(value: RuntimeValue): { reg: number; temporary: boolean } {
    if (dynamic(value)) {
      keys(value, ["runtime"], "runtime reference");
      const reg = slots.get(value.runtime);
      if (reg === undefined) throw new Error(`unknown runtime capture ${value.runtime}`);
      return { reg, temporary: false };
    }
    const n = uint(value);
    if (n === 0n || n === 1n) return { reg: n === 0n ? 14 : 15, temporary: false };
    const reg = take(); program.constant(reg, n); return { reg, temporary: true };
  }
  const release = (item: { reg: number; temporary: boolean }) => { if (item.temporary) used.delete(item.reg); };
  function call(input: Call, isStatic: boolean, extra?: {
    callback: { incomingOffset: number; outgoingOffset: number };
    patches: readonly { offset: number; reg: number }[];
  }, errorSignature?: string): void {
    const rollback = errorSignature === undefined ? undefined : quoteError(errorSignature);
    const { abi, fn } = compiledCallSignature(input.signature);
    if (!Array.isArray(input.args) || fn.inputs.length !== input.args.length) throw new Error("declared call arguments");
    const patches: { offset: number; reg: number }[] = [], temporaries: { reg: number; temporary: boolean }[] = [];
    // v1 retains its original static-word encoding byte for byte. v2 derives
    // nested static/dynamic ABI leaf positions using the shared ABI codec.
    const args = version === 2 ? [] : input.args.map((value, index) => {
      if (!dynamic(value)) return value;
      if (!fn.inputs.every(scalarWord)) throw new Error("dynamic runtime ABI arguments require a declared tuple encoder");
      const item = word(value); temporaries.push(item); patches.push({ offset: 4 + index * 32, reg: item.reg });
      const type = fn.inputs[index]!.type;
      return type === "address" ? "0x0000000000000000000000000000000000000000" : type === "bool" ? false : 0n;
    });
    const encoded = version === 2 ? encodeDeclarativeCall(input.signature, input.args, { checkedIntegers: true }) : undefined;
    for (const patch of encoded?.patches ?? []) {
      // Invocation input is an unsigned exact-input budget. A signed ABI slot
      // must not reinterpret its high bit as an exact-output request. Explicit
      // signed amounts use a separately named, checked math result.
      if (patch.signed && patch.reference === "amountIn")
        emitCheck({ left: (1n << BigInt((patch.bits ?? 256) - 1)) - 1n, operator: "gte", right: reference("amountIn") });
      const item = word(reference(patch.reference));
      if (patch.bits !== undefined) {
        if (!patch.signed) emitCheck({ left: (1n << BigInt(patch.bits)) - 1n, operator: "gte", right: reference(patch.reference) });
        else {
          // Canonical signed ABI words are sign-extended all the way to bit 255.
          // Compare the entire upper word; masking would silently truncate it.
          const upper = take(), sign = take(), shift = word(BigInt(patch.bits - 1));
          program.math("shr", upper, item.reg, shift.reg); release(shift);
          const signShift = word(255n); program.math("shr", sign, item.reg, signShift.reg); release(signShift);
          const mask = word((1n << BigInt(257 - patch.bits)) - 1n);
          program.math("mul", sign, sign, mask.reg).equal(upper, sign); release(mask);
          used.delete(upper); used.delete(sign);
        }
      }
      temporaries.push(item); patches.push({ offset: patch.offset, reg: item.reg });
    }
    const value = input.value === undefined ? undefined : word(input.value);
    if (value) temporaries.push(value);
    program.call(fastGetAddress(input.target), encoded?.data ?? abi.encodeFunctionData(fn, args),
      { static: isStatic, patches: [...patches, ...(extra?.patches ?? [])], ...(value ? { valueReg: value.reg } : {}),
        ...(extra ? { callback: extra.callback } : {}), ...(rollback && { revertBytes: 36 }) });
    temporaries.forEach(release);
    if (rollback) {
      const actual = take(), shift = word(224n), selector = word(BigInt(rollback.selector));
      program.load(actual, 0).math("shr", actual, actual, shift.reg).equal(actual, selector.reg);
      used.delete(actual); release(shift); release(selector);
    }
    const outputs = Object.values(input.save ?? {}).some(value => typeof value === "number")
      ? declarativeStaticReturnWords(rollback ? rollback.inputs : fn.outputs) : [];
    let arrayLength: number | undefined;
    for (const [name, index] of Object.entries(input.save ?? {})) {
      if (name.startsWith("guard") || /^(?:effect[0-9]+|stepEffect[0-9]+X[0-9]+)(?:Before|After|Delta)$/.test(name))
        throw new Error("reserved effect capture name");
      if (typeof index === "number") {
        if (!Number.isSafeInteger(index) || index < 0 || index >= outputs.length) throw new Error("declared return word");
        program.load(save(name), (rollback ? 4 : 0) + index * 32);
      } else {
        keys(index, ["arrayIndex", "length"], "array return capture");
        const output = fn.outputs[0];
        if (rollback || fn.outputs.length !== 1 || output?.baseType !== "array" || output.arrayLength !== -1 ||
            !scalarWord(output.arrayChildren!) || !Number.isSafeInteger(index.length) || index.length < 1 || index.length > 256 ||
            !Number.isSafeInteger(index.arrayIndex) || index.arrayIndex < 0 || index.arrayIndex >= index.length ||
            arrayLength !== undefined && arrayLength !== index.length)
          throw new Error("array return capture requires one bounded scalar array");
        if (arrayLength === undefined) {
          const temporary = take(), offset = word(32n), size = word(BigInt(index.length));
          program.load(temporary, 0).equal(temporary, offset.reg).load(temporary, 32).equal(temporary, size.reg);
          used.delete(temporary); release(offset); release(size); arrayLength = index.length;
        }
        program.load(save(name), 64 + index.arrayIndex * 32);
      }
    }
  }
  function markReferences(value: unknown, lastUsed: Map<string, number>, opIndex: number): void {
    if (!value || typeof value !== "object") return;
    if (dynamic(value)) { lastUsed.set(value.runtime, opIndex); return; }
    if ("kind" in value && (value as Operation).kind === "guarded-program") {
      markReferences((value as { amount?: RuntimeValue }).amount, lastUsed, opIndex);
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) markReferences(value[i], lastUsed, opIndex);
    } else {
      for (const k in value) {
        if (Object.hasOwn(value, k)) markReferences((value as Record<string, unknown>)[k], lastUsed, opIndex);
      }
    }
  }
  const lastUsed = new Map<string, number>();
  for (let i = 0; i < operations.length; i++) {
    const op = operations[i]!;
    markReferences(op, lastUsed, i);
    if (op.kind === "difference") { lastUsed.set(op.left, i); lastUsed.set(op.right, i); }
    else if (op.kind === "native-open") lastUsed.set("frameNativeBefore", i);
    else if (op.kind === "continuation" || op.kind === "continuation-end") {
      lastUsed.set("frameInputBefore", i);
      lastUsed.set("frameOutputBefore", i);
      lastUsed.set("frameRecipientBefore", i);
    }
  }
  function emitCheck(check: Check): void {
    keys(check, ["left", "operator", "right"], "check");
    const left = word(check.left), right = word(check.right);
    if (check.operator === "eq") program.equal(left.reg, right.reg);
    else if (check.operator === "gte") { const reg = take(); program.math("sub", reg, left.reg, right.reg); used.delete(reg); }
    else throw new Error("unknown declared runtime comparison");
    release(left); release(right);
  }
  for (let index = 0; index < operations.length; index++) {
    const operation = operations[index]!;
    if (operation.kind === "seed") {
      if (!frameSeeds) throw new Error("callback seed outside a frame");
      const reg = save(operation.name);
      frameSeeds.push({ offset: program.bytes().length + 2, value: operation.value });
      program.constant(reg, 0n);
    } else if (operation.kind === "argument") {
      if (!frameSeeds) throw new Error("callback argument outside a frame");
      const reg = save(operation.name);
      program.calldata(reg, operation.index === -1 ? 0 : 4 + operation.index * 32);
      if (operation.index === -1) {
        const bits = word(224n); program.math("shr", reg, reg, bits.reg); release(bits);
      } else {
        const signed = /^int/.test(operation.type);
        const bits = Number(operation.type.match(/\d+$/)?.[0] ?? (operation.type === "address" ? 160 : operation.type === "bool" ? 1 : 256));
        if (signed && operation.encoding === "negative") {
          const max = word(MaxUint256);
          program.math("sub", reg, max.reg, reg).math("add", reg, reg, 15); release(max);
        }
        if (signed) emitCheck({ left: { runtime: operation.name }, operator: "gte", right: 1n });
        if (operation.type !== "bytes32") emitCheck({ left: (1n << BigInt(signed ? bits - 1 : bits)) - 1n,
          operator: "gte", right: { runtime: operation.name } });
      }
    } else if (operation.kind === "frame") {
      emitDeclarativeCallbackFrame(operation.spec, { program, word, release, take, check: emitCheck,
        captureNative(name) { program.nativeBalance(save(name)); return reference(name); },
        capture(name, token, account) {
          if (isZeroToken(token)) {
            if (!operation.settlement || !fastSameAddress(account, operation.settlement.executor)) {
              throw new Error("native callback capture requires executor account");
            }
            program.nativeBalance(save(name));
          } else {
            program.call(token, fastBalanceOfCalldata(account), { static: true }).load(save(name), 0);
          }
          return reference(name);
        },
        call: (declaration, extra) => call(declaration, false, extra),
        compile: (body, seeds) => emit(body, 2, seeds),
      }, operation.math, operation.depth, operation.settlement, true);
    } else if (operation.kind === "native-open") {
      if (!frameSeeds || nativeFrame || !operation.context.native) throw new Error("invalid native callback scope");
      const registers = [take(), take(), take(), take()];
      nativeFrame = { registers, boundary: runtimeDeferredAssetBoundary(program, {
        tokenIn: operation.context.tokenIn, tokenOut: operation.context.tokenOut,
        executionAssets: { input: operation.context.native.input ? "native" : "erc20", output: operation.context.native.output ? "native" : "erc20" },
      }, operation.context.executor, { nativeBefore: registers[0]!, wrappedBefore: registers[1]!, scratch: registers[2]!, other: registers[3]! }) };
      // The authenticated parent snapshot includes output sent before callback entry.
      const opening = word(reference("frameNativeBefore"));
      program.math("add", registers[0]!, opening.reg, 14); release(opening);
    } else if (operation.kind === "native-boundary") {
      if (!nativeFrame) throw new Error("native callback operation outside its scope");
      if (operation.spec.kind === "wrap-output") nativeFrame.boundary.wrapOutput();
      else { const debt = word(operation.spec.debt); nativeFrame.boundary.unwrapPayment(debt.reg); release(debt); }
    } else if (operation.kind === "native-close") {
      if (!nativeFrame) throw new Error("native callback scope was not opened");
      nativeFrame.boundary.assertRestored(); nativeFrame.registers.forEach(reg => used.delete(reg)); nativeFrame = undefined;
    } else if (operation.kind === "continuation" || operation.kind === "continuation-end") {
      if (!frameSeeds) throw new Error("continuation outside callback frame");
      emitCallbackContinuation(program, operation.spec, operation.context, { word, release, take }, operation.kind === "continuation-end");
    } else if (operation.kind === "call") {
      const errorSignature = "errorSignature" in operation ? operation.errorSignature : undefined;
      call(operation.call, operation.static, undefined, errorSignature);
    }
    else if (operation.kind === "math") {
      const left = word(operation.left), right = word(operation.right);
      program.math(operation.op, save(operation.name), left.reg, right.reg);
      release(left); release(right);
    } else if (operation.kind === "callback") {
      emitDeclarativeDeferredExecution(program, operation.spec, operation.input,
        { word, release, take, call: (declaration, extra) => call(declaration, false, extra), check: emitCheck });
    }
    else if (operation.kind === "result") {
      const value = word(operation.value);
      program.math("add", 0, value.reg, 14); release(value);
    }
    else if (operation.kind === "allowance") program.allowance(operation.token, operation.spender, 0, MaxUint256);
    else if (operation.kind === "guarded-program") {
      const amount = word(operation.amount ?? reference("amountIn"));
      program.call(operation.executor, EXEC_SUBSCRIPT_IFACE.encodeFunctionData("execSubscript", [runtimeProgramScript(operation.bytes)]),
        { patches: [{ offset: 69, reg: amount.reg }] });
      release(amount);
    }
    else if (operation.kind === "capture") {
      const reg = save(operation.name);
      if (operation.native) program.nativeBalance(reg);
      else {
        const calldata = operation.supply ? FAST_TOTAL_SUPPLY_CALLDATA : fastBalanceOfCalldata(operation.account!);
        program.call(fastGetAddress(operation.token!), calldata, { static: true }).load(reg, 0);
      }
    } else if (operation.kind === "difference") {
      const left = word(reference(operation.left)), right = word(reference(operation.right));
      program.math("sub", save(operation.name), left.reg, right.reg);
    } else if (operation.kind === "check") emitCheck(operation.check);
    else throw new Error("unsupported declared execution operation");
    for (const [name, reg] of slots) {
      if (reg !== 0 && (lastUsed.get(name) ?? -1) <= index) { slots.delete(name); used.delete(reg); }
    }
  }
  return program;
}

function executionContext(input: Environment, runtime = false): Environment {
  const omitted = new Set(["amountIn", "quotedAmountOut", "exactEvidence", ...(runtime ? ["minAmountOut"] : [])]);
  const result: Environment = {};
  for (const key of Object.keys(input)) {
    if (omitted.has(key)) continue;
    const property = Object.getOwnPropertyDescriptor(input, key)!;
    if (!("value" in property)) throw new Error("execution context must contain data fields");
    result[key] = property.value;
  }
  return result;
}

/** Both entry points below call the same compiler. Runtime input stays in r0;
 * quoted execution supplies the fixed input to the exact same program. */
/** The compiler has already checked the corresponding actual balance delta.
 * Expose the same budget declaration to the existing flow composer. */
export function declarativeInputMode(definition: DeclarativeConversionExecution, input: Environment, values: DeclarationValues): "maximum" | undefined {
  if (definition.version !== 2) return undefined;
  const recipient = input.settlement?.recipient ?? input.recipient ?? input.executor;
  const env = { ...executionContext(input, true), recipient, minAmountOut: 1n,
    directSettlement: input.settlementRequested === true || input.settlement !== undefined,
    externalRecipient: String(recipient).toLowerCase() !== String(input.executor).toLowerCase(),
    fundedSettlement: input.settlement?.kind !== "deferred-input", deferredSettlement: input.settlement?.kind === "deferred-input" };
  const effects = resolveEffects(definition, effect => values.evaluate(effect, env));
  const debit = effects.filter(effect => effect.kind === "debit");
  return debit.length === 1 && !(dynamic(debit[0].equals) && debit[0].equals.runtime === "amountIn") && dynamic(debit[0].maximum) &&
    debit[0].maximum.runtime === "amountIn" ? "maximum" : undefined;
}
// Expression frames are validated after resolution by the program compiler.
// Literal objects still receive eager structural checks, including malformed ones.
function literalCallbackFrame(frame: Value): boolean {
  const hasExpression = (value: Value): boolean => value !== null && typeof value === "object" &&
    (Object.hasOwn(value, "op") || Object.values(value).some(hasExpression));
  return frame !== undefined && !(typeof frame === "string" && frame.startsWith("$")) && !hasExpression(frame);
}
function validateSettlementDeclaration(definition: DeclarativeConversionExecution): void {
  const frozen = Object.isFrozen(definition);
  if (frozen && validatedSettlementCache.has(definition)) return;
  const publicName = (name: unknown) => {
    assertPublicRuntimeCaptureName(name);
    if (name.startsWith("quoteLocal")) throw new Error("reserved runtime capture");
  };
  const callNames = (call: Value) => Object.keys(call?.save ?? {}).forEach(publicName);
  const stepNames = (step: Value) => {
    callNames(step.call);
    Object.values(step.math?.outputs ?? {}).forEach(publicName);
    if (literalCallbackFrame(step.frame)) validateDeclarativeCallbackFrame(step.frame);
  };
  (definition.preflight ?? []).forEach(callNames);
  if (definition.version === 1) callNames(definition.call);
  else { definition.steps.forEach(stepNames); definition.quoteOutput?.steps.forEach(stepNames); }
  keys(definition.settlement, ["directOutput", "settleOutput"], "settlement");
  if (typeof definition.settlement.directOutput !== "boolean") throw new Error("declared settlement capability");
  if (definition.version === 2) for (const step of definition.steps) {
    if (literalCallbackFrame(step.frame)) validateDeclarativeCallbackFrame(step.frame);
  }
  const delivery = definition.settlement.settleOutput;
  if (delivery !== undefined) {
    keys(delivery, ["version", "steps"], "debt delivery");
    if (definition.version !== 2 || !definition.settlement.directOutput || delivery.version !== 1 ||
        !Array.isArray(delivery.steps) || !delivery.steps.length || delivery.steps.length > 64)
      throw new Error("invalid declared debt delivery");
    for (const step of delivery.steps) {
      keys(step, ["id", "call"], "debt delivery step");
      if (typeof step.id !== "string" || !step.call) throw new Error("debt delivery requires explicit calls");
      stepNames(step);
    }
  }
  if (definition.version === 2 && definition.framedSettlement === undefined) {
    const needsSettlement = (value: any): boolean => value && typeof value === "object" &&
      (Object.hasOwn(value, "continuation") || Object.hasOwn(value, "nativeBoundary") || Object.values(value).some(needsSettlement));
    if (definition.steps.some((step: Value) => step.frame && needsSettlement(step.frame)))
      throw new Error("callback settlement operations require framedSettlement declaration");
  }
  if (definition.version === 2 && definition.framedSettlement !== undefined) {
    keys(definition.framedSettlement, ["version", "recipient", "debtInput", "expectedOutput", "returnedWords", "nativeBoundary", "frame"], "framed settlement");
    const spec = definition.framedSettlement;
    if (spec.returnedWords !== undefined) {
      keys(spec.returnedWords, ["debt", "negativeOutput"], "settlement returned words");
      assertPublicRuntimeCaptureName(spec.returnedWords.debt);
      assertPublicRuntimeCaptureName(spec.returnedWords.negativeOutput);
      if (spec.returnedWords.debt === spec.returnedWords.negativeOutput || spec.recipient !== "target" ||
          definition.quoteOutput || spec.nativeBoundary)
        throw new Error("invalid signed-return settlement witness");
    }
    const terminal = spec.frame === undefined ? definition.steps.at(-1) : { frame: spec.frame };
    if (spec.frame !== undefined && literalCallbackFrame(spec.frame)) validateDeclarativeCallbackFrame(spec.frame);
    if (spec.version !== 1 || !["executor", "target"].includes(spec.recipient) || typeof spec.debtInput !== "boolean" || (spec.expectedOutput === undefined) === (spec.returnedWords === undefined) ||
        spec.nativeBoundary !== undefined && spec.nativeBoundary !== true ||
        definition.deferred !== undefined || !terminal?.frame || terminal.frame.callback.steps.filter((s: any) => s.continuation !== undefined).length !== 1 ||
        terminal.frame.callback.steps.some((s: any) => s.frame !== undefined) ||
        spec.frame === undefined && definition.steps.slice(0, -1).some((step: Value) => step.math === undefined && (step.static !== true || step.approval || step.effects?.length)))
      throw new Error("framed settlement requires one terminal callback with one continuation and read-only preparation");
  }
  if (definition.version === 2 && definition.deferred !== undefined)
    validateDeclarativeDeferredDefinition(definition.deferred, definition.steps);
  if (definition.version === 2 && definition.quoteOutput !== undefined) validateDeclarativeQuoteOutput(definition.quoteOutput);
  if (frozen) validatedSettlementCache.add(definition);
}
function supportsFramedAssets(definition: DeclarativeConversionExecution, input: Environment): boolean {
  if (definition.version !== 2 || !definition.framedSettlement) return false;
  const legacy = executionNativeSides(input.route);
  if (legacy) {
    const cb = (definition.framedSettlement.frame ?? definition.steps.at(-1)?.frame)?.callback;
    return definition.framedSettlement.nativeBoundary === true &&
      (!legacy.input || definition.framedSettlement.recipient === "executor") &&
      cb?.steps.filter((step: any) => step.nativeBoundary?.kind === (legacy.input ? "unwrap-payment" : "wrap-output")).length === 1;
  }
  const direct = directNativeSides(input.route);
  return !direct?.input || definition.framedSettlement.recipient === "executor";
}
function supportsQuoteAssets(definition: DeclarativeConversionExecution, input: Environment): boolean {
  return !executionNativeSides(input.route) || definition.version === 2 && definition.quoteOutput?.nativeBoundary === true;
}
export function supportsDeclarativeSettlement(definition: DeclarativeConversionExecution, input: Environment, values?: DeclarationValues): boolean {
  definition = selectExecutionSteps(definition, input, values);
  validateSettlementDeclaration(definition);
  if (!input.settlement) return true;
  const native = directNativeSides(input.route);
  if (input.settlement.kind === "settle-output") return definition.version === 2 &&
    definition.settlement.settleOutput !== undefined && !native;
  if (input.settlement.kind === "quote-output") return definition.version === 2 && definition.quoteOutput !== undefined &&
    supportsQuoteAssets(definition, input);
  if (input.settlement.kind === "direct-output") return definition.settlement.directOutput &&
    (!(definition.version === 2 && definition.quoteOutput) || supportsQuoteAssets(definition, input)) &&
    (!native?.output || fastSameAddress(input.settlement.recipient, input.executor));
  if (input.settlement.kind === "deferred-input" && definition.version === 2 && definition.framedSettlement !== undefined)
    return supportsFramedAssets(definition, input) && (input.settlement.paymentInput === undefined ||
      input.settlement.paymentInput === "debt" && definition.framedSettlement.debtInput);
  return input.settlement.kind === "deferred-input" && definition.version === 2 && definition.deferred !== undefined &&
    !native && input.settlement.paymentInput === undefined &&
    fastSameAddress(input.settlement.recipient ?? input.recipient ?? input.executor, input.executor);
}
export function declarativeSettlementCapabilities(definition: DeclarativeConversionExecution, input: Environment, values?: DeclarationValues) {
  definition = selectExecutionSteps(definition, input, values);
  validateSettlementDeclaration(definition);
  const native = directNativeSides(input.route);
  return { ...(definition.version === 2 && definition.settlement.settleOutput && !native
      ? { settleOutput: true as const } : {}),
    ...(definition.settlement.directOutput && (!executionNativeSides(input.route)?.output ||
      definition.version === 2 && definition.quoteOutput?.nativeBoundary === true) &&
      (!(definition.version === 2 && definition.quoteOutput) || supportsQuoteAssets(definition, input)) ? { directOutput: true as const } : {}),
    ...(definition.version === 2 && definition.quoteOutput !== undefined && supportsQuoteAssets(definition, input) ? { quoteOutput: true as const } : {}),
    ...(definition.version === 2 && definition.framedSettlement !== undefined && supportsFramedAssets(definition, input)
      ? { deferredInput: fastGetAddress(definition.framedSettlement.recipient === "executor" ? input.executor : input.route.target),
          ...(definition.framedSettlement.debtInput ? { deferredDebtInput: true as const } : {}) } : {}),
    ...(definition.version === 2 && definition.deferred !== undefined && !native
      ? { deferredInput: fastGetAddress(input.executor) } : {}) };
}
export function buildDeclarativeRuntimeLeg(definition: DeclarativeConversionExecution, input: Environment, values: DeclarationValues,
  options: DeclarativeExecutionOptions = {}) {
  definition = selectExecutionSteps(definition, input, values);
  if (!supportsDeclarativeSettlement(definition, input)) return null;
  const inputMode = input.settlement?.kind === "quote-output" ? undefined : declarativeInputMode(definition, input, values);
  const runtimeOptions: DeclarativeExecutionOptions =
    options.elideEnclosingFlowBoundaryChecks === true && input.settlement !== undefined
      ? { ...options, elideEnclosingFlowBoundaryChecks: false }
      : options;
  return { ...runtimeLeg(input.route.adapterId, buildDeclarativeExecutionProgram(definition, { ...executionContext(input, true), minAmountOut: 1n }, values, runtimeOptions)),
    ...(inputMode ? { inputMode } : {}),
    settlement: declarativeSettlementCapabilities(definition, input),
    ...(input.settlement ? { settlementRequest: input.settlement } : {}) };
}
export function buildDeclarativeQuotedFragment(definition: DeclarativeConversionExecution, input: Environment, values: DeclarationValues,
  options: DeclarativeExecutionOptions = {}) {
  if (input.settlement?.kind === "quote-output") throw new Error("quote output is a runtime preparation, not quoted execution");
  if (input.settlement?.kind === "settle-output") throw new Error("debt delivery requires runtime execution");
  if (uint(input.amountIn) === 0n) throw new Error("declared quoted input must be positive");
  const quotedOptions: DeclarativeExecutionOptions =
    options.elideEnclosingFlowBoundaryChecks === true
      ? { ...options, elideEnclosingFlowBoundaryChecks: false }
      : options;
  const program = buildDeclarativeExecutionProgram(definition, input, values, quotedOptions);
  return { requirements: [], nodes: [{ adapterId: input.route.adapterId, target: input.route.target,
    tokenIn: input.route.tokenIn, tokenOut: input.route.tokenOut, amount: input.amountIn,
    params: { runtimeAmountProgram: hexlify(program.bytes()) }, children: [] }] };
}
export function createDeclarativeProgramAction(
  descriptor: FamilyOwnedActionAdapter["descriptor"],
  traceCalls: readonly { signature: string; target?: string }[],
): FamilyOwnedActionAdapter {
  const traces = traceCalls.map(item => {
    const abi = callInterface(item.signature);
    const fragment = abi.fragments.find(part => part.type === "function");
    if (!fragment) throw new Error("declared trace call function");
    return { target: item.target?.toLowerCase(), selector: abi.getFunction(fragment.format("sighash"))!.selector.toLowerCase() };
  });
  return bindFamilyOwnedAction({ descriptor, action: {
    id: descriptor.adapterId, isWrapper: false, field2Offset: null,
    matchTrace: (target, selector) => traces.some(item => item.selector === selector.toLowerCase() &&
      (item.target === undefined || item.target === target.toLowerCase())),
    encode(node, executor, inner) {
      runtimeExecutor(executor, node.target, node.tokenIn, node.tokenOut);
      if (node.adapterId !== descriptor.adapterId || Object.keys(node.params).length !== 1) throw new Error("declared quoted node adapter mismatch");
      const script = encodeRuntimeAmountNode(node, inner);
      if (script === null) throw new Error("declared quoted node has no program");
      return script;
    },
  } });
}
