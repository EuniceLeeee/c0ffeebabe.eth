import { FunctionFragment, getAddress, getBytes, hexlify, Interface, ZeroAddress } from "ethers";
import { RuntimeAmountProgram, runtimeProgramScript } from "../../adapters/runtime-amount-program.js";
import type { ActionAdapter } from "../../types.js";
import { lineageId, type FamilyId } from "./adapter-family-identifiers.js";
import type {
  ClaimFamilyPlugin,
  ClaimIdentitySide,
  DiscoverySemantics,
  FamilyCandidate,
  FamilyManifest,
} from "./adapter-family-plugin.js";
import type { CanonicalValue } from "./canonical-value.js";
import { createClaimCaptureMaterialization } from "./capture-materialization.js";
import {
  compileDeclarativeReadFlow,
  validateDeclarativeReadFlow,
  type DeclarativeReadFlow,
} from "./declarative-read-flow.js";
import { compileDeclarativeValues, type DeclarativeValuesDocument } from "./declarative-values.js";
import { bindFamilyOwnedAction } from "./family-owned-action.js";
import { decodeSelectorAbiArguments } from "./selector-execution-keys.js";
import {
  freezeSelectorNative,
  normalizeSelectorNativeExecutionDefinition,
  selectorNativeFamilyId,
  type SelectorNativeExecutionDefinition,
  type SelectorNativeProgram,
} from "./selector-native-definition.js";

export interface SelectorNativeClaimCandidate extends FamilyCandidate {
  readonly candidateKind: "selector-claim";
  readonly target: string;
  readonly data: string;
}

export type SelectorNativeClaimDefinition = SelectorNativeExecutionDefinition & {
  readonly domain: "claim";
  readonly targetSource: NonNullable<SelectorNativeExecutionDefinition["targetSource"]>;
};

const ERC20_BALANCE_IFACE = new Interface(["function balanceOf(address) view returns (uint256)"]);
const UINT256_MAX = (1n << 256n) - 1n;

function fail(message: string): never {
  throw new Error(`selector-family Claim runtime: ${message}`);
}

export function normalizeSelectorNativeClaimDefinition(raw: unknown): SelectorNativeClaimDefinition {
  const normalized = normalizeSelectorNativeExecutionDefinition(raw);
  if (normalized.domain !== "claim" || !normalized.targetSource) {
    throw new Error("selector-family Claim requires domain='claim' and targetSource");
  }
  for (const prog of normalized.programs) {
    if (prog.type === "independentIdentity" && prog.binding?.flow) {
      validateDeclarativeReadFlow(prog.binding.flow as unknown as DeclarativeReadFlow);
    } else if (prog.surplusFlow) {
      validateDeclarativeReadFlow(prog.surplusFlow as unknown as DeclarativeReadFlow);
    }
  }
  return normalized as SelectorNativeClaimDefinition;
}

export function validateSelectorNativeClaimDefinition(raw: unknown): void {
  normalizeSelectorNativeClaimDefinition(raw);
}

export function selectorNativeClaimFamilyId(
  raw: Pick<SelectorNativeExecutionDefinition, "signature" | "selector">,
): FamilyId {
  return selectorNativeFamilyId(raw);
}

export function selectorNativeClaimExecutionDefinition(raw: unknown): SelectorNativeExecutionDefinition {
  return normalizeSelectorNativeClaimDefinition(raw);
}

export function compileSelectorNativeClaimDiscovery(raw: unknown): {
  readonly manifest: FamilyManifest<"claim">;
  readonly discovery: DiscoverySemantics<SelectorNativeClaimCandidate>;
} {
  const definition = normalizeSelectorNativeClaimDefinition(raw);
  const id = selectorNativeFamilyId(definition);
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

interface CompiledClaimIdentityOption {
  readonly index: number;
  readonly sideKey: string;
  readonly metadata?: CanonicalValue;
  readonly flow: ReturnType<typeof compileDeclarativeReadFlow>;
}

interface CompiledClaimExecutionVariant {
  readonly id: string;
  readonly refreshPolicy: "each-block" | "on-touch";
  readonly values: ReturnType<typeof compileDeclarativeValues>;
  readonly pricingFlow: ReturnType<typeof compileDeclarativeReadFlow>;
  readonly callTargetExpr: unknown;
  readonly callArgsExprs: readonly unknown[];
  readonly callFn: FunctionFragment;
  readonly callAbi: Interface;
}

function compileIdentityOptions(programs: readonly SelectorNativeProgram[]): CompiledClaimIdentityOption[] {
  const identityPrograms = programs.filter((p) => p.type === "independentIdentity");
  if (identityPrograms.length === 0) {
    fail("claim family requires at least one independentIdentity program");
  }
  return identityPrograms.map((prog, index) => {
    const rawValues = (prog.values ?? { abi: {}, constants: {}, expressions: {} }) as DeclarativeValuesDocument;
    const values = compileDeclarativeValues({
      abi: rawValues.abi ?? {},
      constants: rawValues.constants ?? {},
      expressions: rawValues.expressions ?? {},
      ...(rawValues.inputs ? { inputs: rawValues.inputs } : {}),
      ...(rawValues.programs ? { programs: rawValues.programs } : {}),
    });
    const flow = compileDeclarativeReadFlow(prog.binding!.flow as DeclarativeReadFlow, values);
    const descriptor = (prog.binding?.descriptor ?? {}) as Record<string, unknown>;
    const sideKey =
      typeof descriptor.direction === "string" && descriptor.direction.trim().length > 0
        ? descriptor.direction
        : `side-${index}`;
    const metadata = descriptor.metadata as CanonicalValue | undefined;
    return { index, sideKey, ...(metadata === undefined ? {} : { metadata }), flow };
  });
}

function compileExecutionVariants(programs: readonly SelectorNativeProgram[]): CompiledClaimExecutionVariant[] {
  const execPrograms = programs.filter((p) => p.type !== "independentIdentity");
  if (execPrograms.length === 0) {
    fail("claim family requires at least one execution program");
  }
  return execPrograms.map((prog, index) => {
    const rawValues = (prog.values ?? { abi: {}, constants: {}, expressions: {} }) as DeclarativeValuesDocument;
    const values = compileDeclarativeValues({
      abi: rawValues.abi ?? {},
      constants: rawValues.constants ?? {},
      expressions: rawValues.expressions ?? {},
      ...(rawValues.inputs ? { inputs: rawValues.inputs } : {}),
      ...(rawValues.programs ? { programs: rawValues.programs } : {}),
    });
    const pricingFlow = compileDeclarativeReadFlow(prog.surplusFlow as DeclarativeReadFlow, values);
    const mainCall = (prog.execution?.steps as readonly Record<string, any>[])?.find((s) => s?.call)?.call;
    if (!mainCall) fail("claim execution program missing call step");
    const callFn = FunctionFragment.from(String(mainCall.signature));
    const callAbi = new Interface([callFn]);
    const routeDirs = Array.isArray(prog.routes?.directions) ? (prog.routes!.directions as readonly Record<string, any>[]) : [];
    const id =
      typeof routeDirs[0]?.id === "string" && routeDirs[0]!.id.length > 0
        ? routeDirs[0]!.id
        : `program-${index}`;
    return {
      id,
      refreshPolicy: prog.refreshPolicy ?? "each-block",
      values,
      pricingFlow,
      callTargetExpr: mainCall.target,
      callArgsExprs: mainCall.args as readonly unknown[],
      callFn,
      callAbi,
    };
  });
}

/**
 * Compiles one selector-native Claim family from the unified `selector-family/v2` IR
 * produced by `build-selector-execution-source.ts` (shared 4-file source format +
 * optional `oracle.json` + 1..16 `programs/*.program.json` variants).
 */
export function compileSelectorNativeClaimFamily(
  raw: unknown,
): ClaimFamilyPlugin<SelectorNativeClaimCandidate> {
  const definition = normalizeSelectorNativeClaimDefinition(raw);
  const { manifest, discovery } = compileSelectorNativeClaimDiscovery(definition);
  const familyId = selectorNativeFamilyId(definition);
  const actionId = manifest.ownedActionAdapterIds[0]!;
  const identityOptions = compileIdentityOptions(definition.programs);
  const executionVariants = compileExecutionVariants(definition.programs);
  const variantById = new Map(executionVariants.map((v) => [v.id, v]));

  function selectVariant(metadata?: CanonicalValue): CompiledClaimExecutionVariant {
    if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
      const requested = (metadata as Record<string, unknown>).programId;
      if (typeof requested === "string") {
        const hit = variantById.get(requested);
        if (hit) return hit;
      }
    }
    return executionVariants[0]!;
  }

  function evaluateTarget(variant: CompiledClaimExecutionVariant, env: Record<string, unknown>): string {
    const rawTarget = variant.values.evaluate(variant.callTargetExpr, env);
    if (typeof rawTarget !== "string") fail("execution call target must evaluate to an address");
    const checksumTarget = getAddress(rawTarget);
    if (checksumTarget === ZeroAddress) fail("execution call target cannot be zero address");
    return checksumTarget;
  }

  function buildCalldata(input: {
    readonly target: string;
    readonly tokenOut: string;
    readonly executor: string;
    readonly recipient: string;
    readonly sideKey?: string;
    readonly metadata?: CanonicalValue;
  }): string {
    const variant = selectVariant(input.metadata);
    const target = getAddress(input.target);
    const tokenOut = getAddress(input.tokenOut);
    const executor = getAddress(input.executor);
    const recipient = getAddress(input.recipient);
    const env = {
      target,
      tokenOut,
      executor,
      recipient,
      sideKey: input.sideKey ?? "",
      metadata: input.metadata ?? {},
    };
    const callTarget = evaluateTarget(variant, env);
    if (callTarget !== target) fail("execution call target escaped instance target");
    const args = variant.callArgsExprs.map((arg) => variant.values.evaluate(arg, env));
    return variant.callAbi.encodeFunctionData(variant.callFn, args);
  }

  function buildPseudoLegProgram(input: {
    readonly target: string;
    readonly tokenOut: string;
    readonly executor: string;
    readonly recipient?: string;
    readonly sideKey?: string;
    readonly metadata?: CanonicalValue;
  }): string {
    const executor = getAddress(input.executor);
    const recipient = getAddress(input.recipient ?? executor);
    const tokenOut = getAddress(input.tokenOut);
    const target = getAddress(input.target);
    const calldata = buildCalldata({
      target,
      tokenOut,
      executor,
      recipient,
      sideKey: input.sideKey,
      metadata: input.metadata,
    });
    const program = new RuntimeAmountProgram();
    if (tokenOut === ZeroAddress) {
      program
        .nativeBalance(1)
        .call(target, calldata)
        .nativeBalance(2)
        .math("sub", 3, 2, 1)
        .math("add", 0, 0, 3);
    } else {
      const balCalldata = ERC20_BALANCE_IFACE.encodeFunctionData("balanceOf", [executor]);
      program
        .call(tokenOut, balCalldata, { static: true })
        .load(1, 0)
        .call(target, calldata)
        .call(tokenOut, balCalldata, { static: true })
        .load(2, 0)
        .math("sub", 3, 2, 1)
        .math("add", 0, 0, 3);
    }
    return hexlify(program.bytes());
  }

  const action: ActionAdapter = {
    id: actionId,
    isWrapper: false,
    field2Offset: null,
    encode(node, executor, children) {
      if (children.length > 0) fail("claim action does not accept children");
      if (node.amount < 0n || node.amount > UINT256_MAX) fail("claim amount out of uint256 range");
      if (getAddress(node.tokenIn) !== getAddress(node.tokenOut)) {
        fail("claim pseudo-leg requires tokenIn === tokenOut");
      }
      const pseudoHex = buildPseudoLegProgram({
        target: node.target,
        tokenOut: node.tokenOut,
        executor,
        recipient: typeof node.params.recipient === "string" ? node.params.recipient : executor,
        ...(typeof node.params.sideKey === "string" ? { sideKey: node.params.sideKey } : {}),
        ...(node.params.metadata !== undefined ? { metadata: node.params.metadata as CanonicalValue } : {}),
      });
      return runtimeProgramScript(getBytes(pseudoHex), node.amount);
    },
    matchTrace(_target, selector) {
      return selector.toLowerCase() === definition.selector;
    },
  };

  const primaryRefreshPolicy = executionVariants.some((v) => v.refreshPolicy === "each-block")
    ? "each-block"
    : "on-touch";

  return {
    manifest,
    discovery,
    capture: createClaimCaptureMaterialization({ familyId }),
    actionAdapters: [
      bindFamilyOwnedAction({
        action,
        descriptor: {
          adapterId: actionId,
          lineage: `custom-protocol:${familyId}`,
          edgeKind: "protocol",
          action: "convert",
          canSendValue: false,
          leavesStandingPositionDefault: false,
        },
      }),
    ],
    claim: {
      version: 1,
      targetSource: definition.targetSource,
      identity: {
        requirements({ target, source }) {
          const normalizedTarget = getAddress(target).toLowerCase();
          const transports = new Set<string>();
          for (const opt of identityOptions) {
            const req = opt.flow.start({ target: normalizedTarget, source }).requirements;
            for (const t of req.transports ?? []) transports.add(t);
          }
          return { transports: [...transports] as any };
        },
        buildRequests({ target, source }) {
          const normalizedTarget = getAddress(target).toLowerCase();
          const out = [];
          for (const opt of identityOptions) {
            const prefix = `opt${opt.index}:`;
            const reqs = opt.flow.start({ target: normalizedTarget, source }).requests;
            for (const req of reqs) {
              out.push({ ...req, id: `${prefix}${req.id}` });
            }
          }
          return out;
        },
        decode({ target, source, results }): readonly ClaimIdentitySide[] {
          const normalizedTarget = getAddress(target).toLowerCase();
          const out: ClaimIdentitySide[] = [];
          const seenSides = new Set<string>();
          const seenTokens = new Set<string>();
          for (const opt of identityOptions) {
            const prefix = `opt${opt.index}:`;
            const optResults = results
              .filter((r) => r.id.startsWith(prefix))
              .map((r) => ({ ...r, id: r.id.slice(prefix.length) }));
            const completed = opt.flow.complete({ target: normalizedTarget, source }, optResults, []).decode() as Record<string, unknown>;
            const rawToken = completed?.tokenOut;
            if (typeof rawToken !== "string") fail("claim identity option did not decode tokenOut address");
            const tokenChecksum = getAddress(rawToken);
            if (tokenChecksum === ZeroAddress) fail("claim output tokenOut cannot be zero address");
            const sideKey =
              typeof completed?.direction === "string" && completed.direction.trim().length > 0
                ? completed.direction
                : opt.sideKey;
            if (seenSides.has(sideKey)) fail(`duplicate claim sideKey ${sideKey}`);
            seenSides.add(sideKey);
            const tokenLower = tokenChecksum.toLowerCase();
            if (seenTokens.has(tokenLower)) fail("claim pair tokens must be nonzero and distinct");
            seenTokens.add(tokenLower);
            const metadata = (completed?.metadata ?? opt.metadata) as CanonicalValue | undefined;
            out.push(
              Object.freeze({
                sideKey,
                tokenOut: tokenLower,
                ...(metadata === undefined ? {} : { metadata }),
              }),
            );
          }
          if (out.length === 0 || out.length > 64) {
            fail("identity flow produced empty or oversized claim side list");
          }
          return Object.freeze(out);
        },
      },
      pricing: {
        refreshPolicy: primaryRefreshPolicy,
        buildRequests({ target, tokenOut, sideKey, metadata, source }) {
          const variant = selectVariant(metadata);
          return variant.pricingFlow.start({
            target: getAddress(target).toLowerCase(),
            tokenOut: getAddress(tokenOut).toLowerCase(),
            sideKey,
            metadata: metadata ?? {},
            source,
          }).requests;
        },
        decodeSurplus({ target, tokenOut, sideKey, metadata, source, results }): bigint {
          const variant = selectVariant(metadata);
          const out = variant.pricingFlow.complete(
            {
              target: getAddress(target).toLowerCase(),
              tokenOut: getAddress(tokenOut).toLowerCase(),
              sideKey,
              metadata: metadata ?? {},
              source,
            },
            results,
            [],
          ).decode();
          const surplus =
            typeof out === "bigint"
              ? out
              : out && typeof out === "object"
                ? (out as { readonly surplus?: unknown }).surplus
                : undefined;
          if (typeof surplus !== "bigint" || surplus < 0n || surplus > UINT256_MAX) {
            fail("pricing flow did not decode a valid uint256 surplus");
          }
          return surplus;
        },
      },
      execution: {
        buildCalldata,
        buildPseudoLegProgram,
      },
    },
  };
}
