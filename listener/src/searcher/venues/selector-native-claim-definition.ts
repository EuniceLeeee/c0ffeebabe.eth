import { FunctionFragment, getAddress, ParamType, ZeroAddress } from "ethers";
import { lineageId, type FamilyId } from "./adapter-family-identifiers.js";
import type {
  ClaimTargetSource,
  DiscoverySemantics,
  FamilyCandidate,
  FamilyManifest,
} from "./adapter-family-plugin.js";
import { hashCanonical, type CanonicalValue } from "./canonical-value.js";
import { assertModuleData } from "./declarative-modules.js";
import { validateDeclarativeReadFlow, type DeclarativeReadFlow } from "./declarative-read-flow.js";
import { compileDeclarativeValues, validateDeclarativeValue, type DeclarativeValuesDocument } from "./declarative-values.js";
import { decodeSelectorAbiArguments, selectorFamilyIdentity } from "./selector-execution-keys.js";
import {
  freezeSelectorNative,
  normalizeSelectorNativeExecutionDefinition,
  selectorNativeFamilyId,
  type SelectorNativeExecutionDefinition,
  type SelectorNativeProgram,
} from "./selector-native-definition.js";

export type ClaimParameterRole = "recipient" | "executor" | "tokenOut" | "poolId" | "bound";

export interface ClaimParameterBinding {
  readonly path: readonly number[];
  readonly role: ClaimParameterRole;
}

export interface ClaimExecutionDeclaration {
  readonly version: 1;
  readonly call: {
    readonly target: unknown;
    readonly signature: string;
    readonly args: readonly unknown[];
  };
}

export interface DeclarativeClaimDomain {
  readonly version: 1;
  readonly targetSource: ClaimTargetSource;
  readonly values?: DeclarativeValuesDocument;
  readonly identity: {
    readonly flow: DeclarativeReadFlow;
  };
  readonly output: {
    readonly tokenOut: unknown;
    readonly sideKey: unknown;
    readonly metadata?: unknown;
  };
  readonly pricing: {
    readonly refreshPolicy: "each-block" | "on-touch";
    readonly flow: DeclarativeReadFlow;
  };
  readonly execution: ClaimExecutionDeclaration;
}

export interface SelectorNativeClaimDefinition
  extends Omit<SelectorNativeExecutionDefinition, "domain" | "unsupportedReason"> {
  readonly domain: "claim";
  readonly parameters: readonly ClaimParameterBinding[];
  readonly claim: DeclarativeClaimDomain;
}

export interface SelectorNativeClaimCandidate extends FamilyCandidate {
  readonly candidateKind: "selector-claim";
  readonly target: string;
  readonly data: string;
}

const POLICY_BINDING = "selectorClaimPolicyFingerprint";
const ALLOWED_CLAIM_ROLES = new Set<string>(["recipient", "executor", "tokenOut", "poolId", "bound"]);
const FORBIDDEN_INPUT_RUNTIME_REFS = new Set<string>(["amountIn", "minimumOut", "tokenIn"]);

function fail(message: string): never {
  throw new Error(`selector-family Claim: ${message}`);
}

function assertRecord(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  ) {
    fail(`${label} fields`);
  }
}

function checkLosslessJson(value: unknown, depth = 0): void {
  if (
    depth > 32 ||
    value === undefined ||
    typeof value === "function" ||
    typeof value === "bigint" ||
    typeof value === "symbol" ||
    (typeof value === "number" && !Number.isSafeInteger(value))
  ) {
    fail("lossless bounded JSON required");
  }
  if (value && typeof value === "object") {
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (
        typeof key !== "string" ||
        ["__proto__", "constructor", "prototype"].includes(key) ||
        !descriptor ||
        !("value" in descriptor)
      ) {
        fail("unsafe JSON property");
      }
      checkLosslessJson(descriptor.value, depth + 1);
    }
  }
}

function assertNoAmountInReference(value: unknown): void {
  if (typeof value === "string") {
    if (
      value === "$amountIn" ||
      value.startsWith("$amountIn.") ||
      value === "$quote.amountIn" ||
      value.startsWith("$quote.amountIn.")
    ) {
      fail("claim execution/pricing cannot reference amountIn");
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(assertNoAmountInReference);
    return;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.runtime === "string" && FORBIDDEN_INPUT_RUNTIME_REFS.has(obj.runtime)) {
      fail(`claim cannot reference runtime ${obj.runtime}`);
    }
    Object.values(obj).forEach(assertNoAmountInReference);
  }
}

function abiPath(path: unknown): asserts path is readonly number[] {
  if (
    !Array.isArray(path) ||
    path.length === 0 ||
    path.length > 16 ||
    path.some((idx) => !Number.isSafeInteger(idx) || idx < 0)
  ) {
    fail("invalid ABI parameter path");
  }
}

function parameterTypeAt(signature: string, path: readonly number[]): ParamType {
  const fn = FunctionFragment.from(signature);
  let current: ParamType | undefined = fn.inputs[path[0]!];
  for (const index of path.slice(1)) {
    if (current?.baseType === "tuple") current = current.components?.[index];
    else if (current?.baseType === "array" && (current.arrayLength === -1 || index < current.arrayLength!)) {
      current = current.arrayChildren ?? undefined;
    } else {
      current = undefined;
    }
  }
  if (!current) fail("parameter path exceeds ABI");
  return current;
}

function normalizeParameters(signature: string, rawParams: unknown): readonly ClaimParameterBinding[] {
  const fn = FunctionFragment.from(signature);
  if (!Array.isArray(rawParams) || rawParams.length > 256) {
    fail("parameters must be a bounded array");
  }
  if (fn.inputs.length > 0 && rawParams.length === 0) {
    fail("ABI inputs require parameter role declarations");
  }
  const paths: readonly (readonly number[])[] = rawParams.map((entry) => {
    assertRecord(entry, ["path", "role"], [], "parameter");
    abiPath(entry.path);
    if (typeof entry.role !== "string" || !ALLOWED_CLAIM_ROLES.has(entry.role)) {
      fail(`unsupported claim parameter role ${String(entry.role)}`);
    }
    const type = parameterTypeAt(signature, entry.path);
    if (["recipient", "executor", "tokenOut"].includes(entry.role) && type.type !== "address") {
      fail(`parameter role ${entry.role} requires address ABI type`);
    }
    if (entry.role === "poolId" && !/^(?:u?int[0-9]+|bytes(?:[0-9]+)?|address|string)$/.test(type.type)) {
      fail("poolId parameter role ABI mismatch");
    }
    return entry.path;
  });
  const prefix = (a: readonly number[], b: readonly number[]) =>
    a.length <= b.length && a.every((n, i) => b[i] === n);
  for (let i = 0; i < paths.length; i++) {
    for (let j = i + 1; j < paths.length; j++) {
      if (prefix(paths[i]!, paths[j]!) || prefix(paths[j]!, paths[i]!)) {
        fail("parameter paths overlap");
      }
    }
  }
  function covered(type: ParamType, path: readonly number[]): boolean {
    if (paths.some((p) => prefix(p, path))) return true;
    if (type.baseType === "tuple") {
      return type.components!.every((child, index) => covered(child, [...path, index]));
    }
    if (type.baseType === "array" && type.arrayLength !== -1 && type.arrayLength! <= 256) {
      return Array.from({ length: type.arrayLength! }, (_, index) =>
        covered(type.arrayChildren!, [...path, index]),
      ).every(Boolean);
    }
    return false;
  }
  if (!fn.inputs.every((type, index) => covered(type, [index]))) {
    fail("every ABI parameter requires a claim role declaration");
  }
  return (rawParams as readonly ClaimParameterBinding[]).map((p) => ({
    path: [...p.path],
    role: p.role,
  }));
}

function validateValuesDoc(raw: unknown): DeclarativeValuesDocument {
  assertRecord(raw, ["abi", "constants", "expressions"], ["inputs", "programs"], "claim.values");
  validateDeclarativeValue(raw);
  const doc = raw as unknown as DeclarativeValuesDocument;
  if (Object.hasOwn(doc.constants ?? {}, POLICY_BINDING)) {
    fail("policy binding constant is compiler-owned");
  }
  compileDeclarativeValues(doc);
  return JSON.parse(JSON.stringify(doc)) as DeclarativeValuesDocument;
}

function validateAndNormalizeClaimDomain(
  rawClaim: unknown,
  selector: string,
): DeclarativeClaimDomain {
  assertRecord(
    rawClaim,
    ["version", "targetSource", "identity", "output", "pricing", "execution"],
    ["values"],
    "claim",
  );
  if (rawClaim.version !== 1) fail("claim.version must be 1");
  assertNoAmountInReference(rawClaim);

  assertRecord(rawClaim.targetSource, ["kind", "selectors"], [], "claim.targetSource");
  if (rawClaim.targetSource.kind !== "ready-edge-pools") {
    fail(`unsupported targetSource kind ${String(rawClaim.targetSource.kind)}`);
  }
  if (!Array.isArray(rawClaim.targetSource.selectors) || rawClaim.targetSource.selectors.length === 0 || rawClaim.targetSource.selectors.length > 64) {
    fail("targetSource selectors must be a non-empty bounded array");
  }
  const normalizedSelectors: string[] = [];
  const seenSelectors = new Set<string>();
  for (const s of rawClaim.targetSource.selectors) {
    if (typeof s !== "string" || !/^0x[0-9a-fA-F]{8}$/.test(s)) {
      fail("targetSource selector must be 4-byte hex");
    }
    const lower = s.toLowerCase();
    if (seenSelectors.has(lower)) fail("duplicate selector in targetSource");
    seenSelectors.add(lower);
    normalizedSelectors.push(lower);
  }

  const values = rawClaim.values !== undefined ? validateValuesDoc(rawClaim.values) : undefined;
  if (values) {
    // Also ensure step references inside read flows validate against compiled values.
    compileDeclarativeValues(values);
  }

  assertRecord(rawClaim.identity, ["flow"], [], "claim.identity");
  validateDeclarativeReadFlow(rawClaim.identity.flow);

  assertRecord(rawClaim.output, ["tokenOut", "sideKey"], ["metadata"], "claim.output");
  validateDeclarativeValue(rawClaim.output);

  assertRecord(rawClaim.pricing, ["refreshPolicy", "flow"], [], "claim.pricing");
  if (rawClaim.pricing.refreshPolicy !== "each-block" && rawClaim.pricing.refreshPolicy !== "on-touch") {
    fail("claim.pricing.refreshPolicy must be each-block or on-touch");
  }
  validateDeclarativeReadFlow(rawClaim.pricing.flow);

  assertRecord(rawClaim.execution, ["version", "call"], [], "claim.execution");
  if (rawClaim.execution.version !== 1) fail("claim.execution.version must be 1");
  assertRecord(rawClaim.execution.call, ["target", "signature", "args"], [], "claim.execution.call");
  if (typeof rawClaim.execution.call.signature !== "string" || !Array.isArray(rawClaim.execution.call.args)) {
    fail("claim.execution.call signature/args invalid");
  }
  const execFn = FunctionFragment.from(rawClaim.execution.call.signature);
  if (execFn.selector.toLowerCase() !== selector.toLowerCase()) {
    fail("claim.execution.call signature selector differs from family selector");
  }
  if (execFn.inputs.length !== rawClaim.execution.call.args.length) {
    fail("claim.execution.call args length differs from ABI");
  }
  validateDeclarativeValue(rawClaim.execution.call);

  return JSON.parse(JSON.stringify({
    version: 1,
    targetSource: { kind: "ready-edge-pools", selectors: normalizedSelectors },
    ...(values === undefined ? {} : { values }),
    identity: { flow: rawClaim.identity.flow },
    output: rawClaim.output,
    pricing: {
      refreshPolicy: rawClaim.pricing.refreshPolicy,
      flow: rawClaim.pricing.flow,
    },
    execution: {
      version: 1,
      call: {
        target: rawClaim.execution.call.target,
        signature: execFn.format("full"),
        args: rawClaim.execution.call.args,
      },
    },
  })) as DeclarativeClaimDomain;
}

function buildWrappedProgram(
  parameters: readonly ClaimParameterBinding[],
  claim: DeclarativeClaimDomain,
  extraConstants?: Readonly<Record<string, unknown>>,
): SelectorNativeProgram {
  return {
    parameters: parameters.map((p) => ({ path: [...p.path], role: p.role })),
    ...(claim.values !== undefined || extraConstants !== undefined
      ? {
          values: {
            abi: claim.values?.abi ?? {},
            constants: { ...(claim.values?.constants ?? {}), ...(extraConstants ?? {}) },
            expressions: claim.values?.expressions ?? {},
            ...(claim.values?.inputs ? { inputs: claim.values.inputs } : {}),
            ...(claim.values?.programs ? { programs: claim.values.programs } : {}),
          },
        }
      : {}),
    execution: {
      version: 2,
      settlement: { directOutput: true },
      protectedAddresses: { op: "concat", args: [] },
      steps: [
        {
          id: "claimCall",
          call: claim.execution.call,
        },
      ],
      effects: [],
    },
  };
}

/** Claim uses zero-input execution: it wraps and normalizes an execution skeleton
 * without amountIn while enforcing its read-only surplus pricing and target source. */
export function normalizeSelectorNativeClaimDefinition(raw: unknown): SelectorNativeClaimDefinition {
  assertModuleData(raw);
  checkLosslessJson(raw);
  assertRecord(
    raw,
    ["selector", "signature", "domain", "parameters", "claim"],
    ["format", "activation", "meta", "programs"],
    "definition",
  );
  if (raw.format !== undefined && raw.format !== "selector-family/v2") {
    fail("retired Family JSON format; expected selector-family/v2");
  }
  if (raw.domain !== "claim") {
    fail("selector-family Claim requires domain='claim'");
  }
  if (raw.meta !== undefined && (!raw.meta || typeof raw.meta !== "object" || Array.isArray(raw.meta))) {
    fail("meta must be a data record");
  }
  const identity = selectorFamilyIdentity(String(raw.signature), String(raw.selector));
  const parameters = normalizeParameters(identity.signature, raw.parameters);
  const claim = validateAndNormalizeClaimDomain(raw.claim, identity.selector);
  const wrappedProgram = buildWrappedProgram(parameters, claim);
  if (raw.programs !== undefined) {
    if (!Array.isArray(raw.programs) || raw.programs.length !== 1) {
      fail("claim programs must match wrapped definition");
    }
    const candidateProg = raw.programs[0] as Record<string, unknown>;
    if (!candidateProg || typeof candidateProg !== "object" || Array.isArray(candidateProg)) {
      fail("invalid claim program entry");
    }
    const { meta: _programMeta, ...withoutMeta } = candidateProg;
    if (Object.hasOwn((withoutMeta.values as Record<string, any>)?.constants ?? {}, POLICY_BINDING)) {
      fail("policy binding is compiler-owned");
    }
    assertNoAmountInReference(withoutMeta);
    if (hashCanonical(withoutMeta as CanonicalValue) !== hashCanonical(wrappedProgram as CanonicalValue)) {
      fail("claim programs diverged from claim declaration");
    }
  }
  const normalizedExec = normalizeSelectorNativeExecutionDefinition({
    format: "selector-family/v2",
    selector: identity.selector,
    signature: identity.signature,
    domain: "protocol",
    ...(raw.activation === undefined ? {} : { activation: raw.activation }),
    programs: [wrappedProgram],
  });
  return freezeSelectorNative(
    JSON.parse(
      JSON.stringify({
        ...normalizedExec,
        domain: "claim",
        parameters,
        claim,
      }),
    ),
  ) as SelectorNativeClaimDefinition;
}

export function validateSelectorNativeClaimDefinition(raw: unknown): void {
  normalizeSelectorNativeClaimDefinition(raw);
}

export function selectorNativeClaimFamilyId(
  raw: Pick<SelectorNativeClaimDefinition, "signature" | "selector">,
): FamilyId {
  return selectorNativeFamilyId(raw);
}

export function selectorNativeClaimExecutionDefinition(raw: unknown): SelectorNativeExecutionDefinition {
  const d = normalizeSelectorNativeClaimDefinition(raw);
  const policyDigest = hashCanonical({ claim: d.claim } as unknown as CanonicalValue);
  return normalizeSelectorNativeExecutionDefinition({
    format: d.format,
    selector: d.selector,
    signature: d.signature,
    domain: "protocol",
    ...(d.activation ? { activation: d.activation } : {}),
    programs: [buildWrappedProgram(d.parameters, d.claim, { [POLICY_BINDING]: policyDigest })],
  });
}

export function compileSelectorNativeClaimDiscovery(raw: unknown): {
  readonly manifest: FamilyManifest<"claim">;
  readonly discovery: DiscoverySemantics<SelectorNativeClaimCandidate>;
} {
  const definition = normalizeSelectorNativeClaimDefinition(raw);
  const id = selectorNativeClaimFamilyId(definition);
  const actionId = `${id}:call`;
  const canonicalSelector = definition.selector.toLowerCase() as `0x${string}`;
  return {
    manifest: {
      familyId: id,
      domain: "claim",
      ownedActionAdapterIds: [actionId],
      requiredInfraActionAdapterIds: ["runtime-claim-exit-flow"],
      allowedTaxonomy: [{ slotKind: "protocol", protocolAction: "convert" }],
      supportedLineages: [lineageId(id)],
    },
    discovery: {
      sources: ["observed-call"],
      evidenceChannel: "tx-evidence",
      callPatterns: [
        {
          id: actionId,
          selector: canonicalSelector,
          signature: definition.signature,
          candidateAddress: { from: "call-target" },
        },
      ],
      decodeCandidate({ observation, matchedPatternId }) {
        try {
          if (observation.kind !== "call" || matchedPatternId !== actionId) return null;
          const targetLower = getAddress(observation.target).toLowerCase();
          if (targetLower === ZeroAddress) return null;
          if (!observation.data || observation.data.slice(0, 10).toLowerCase() !== canonicalSelector) {
            return null;
          }
          decodeSelectorAbiArguments(definition.signature, observation.data);
          return freezeSelectorNative({
            candidateKind: "selector-claim" as const,
            target: targetLower,
            data: observation.data.toLowerCase(),
          });
        } catch {
          return null;
        }
      },
      candidateKey(candidate) {
        if (
          !candidate ||
          candidate.candidateKind !== "selector-claim" ||
          typeof candidate.target !== "string"
        ) {
          fail("invalid claim candidate");
        }
        return `claim:${id}:${getAddress(candidate.target).toLowerCase()}`;
      },
    },
  };
}
