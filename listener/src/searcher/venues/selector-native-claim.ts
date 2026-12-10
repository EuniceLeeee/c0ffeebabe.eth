import { FunctionFragment, getAddress, getBytes, hexlify, Interface, ZeroAddress } from "ethers";
import { RuntimeAmountProgram, runtimeProgramScript } from "../../adapters/runtime-amount-program.js";
import type { ActionAdapter } from "../../types.js";
import type { ClaimFamilyPlugin, ClaimIdentitySide } from "./adapter-family-plugin.js";
import type { CanonicalValue } from "./canonical-value.js";
import { createClaimCaptureMaterialization } from "./capture-materialization.js";
import { compileDeclarativeReadFlow } from "./declarative-read-flow.js";
import { compileDeclarativeValues } from "./declarative-values.js";
import { bindFamilyOwnedAction } from "./family-owned-action.js";
import {
  compileSelectorNativeClaimDiscovery,
  normalizeSelectorNativeClaimDefinition,
  selectorNativeClaimFamilyId,
  type SelectorNativeClaimCandidate,
} from "./selector-native-claim-definition.js";

export {
  normalizeSelectorNativeClaimDefinition,
  selectorNativeClaimExecutionDefinition,
  selectorNativeClaimFamilyId,
  validateSelectorNativeClaimDefinition,
} from "./selector-native-claim-definition.js";

const ERC20_BALANCE_IFACE = new Interface(["function balanceOf(address) view returns (uint256)"]);
const UINT256_MAX = (1n << 256n) - 1n;

function fail(message: string): never {
  throw new Error(`selector-family Claim runtime: ${message}`);
}

/**
 * Compiles one selector-native Claim family from v2 JSON. Target resolution,
 * identity decoding, surplus pricing flow, and zero-input calldata encoding
 * are owned by the family declaration; central code stays protocol-neutral.
 */
export function compileSelectorNativeClaimFamily(
  raw: unknown,
): ClaimFamilyPlugin<SelectorNativeClaimCandidate> {
  const definition = normalizeSelectorNativeClaimDefinition(raw);
  const { manifest, discovery } = compileSelectorNativeClaimDiscovery(definition);
  const familyId = selectorNativeClaimFamilyId(definition);
  const actionId = manifest.ownedActionAdapterIds[0]!;
  const values = compileDeclarativeValues(
    definition.claim.values ?? { abi: {}, constants: {}, expressions: {} },
  );
  const identityFlow = compileDeclarativeReadFlow(definition.claim.identity.flow, values);
  const pricingFlow = compileDeclarativeReadFlow(definition.claim.pricing.flow, values);
  const callFn = FunctionFragment.from(definition.claim.execution.call.signature);
  const callAbi = new Interface([callFn]);

  function evaluateTarget(env: Record<string, unknown>): string {
    const rawTarget = values.evaluate(definition.claim.execution.call.target, env);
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
    const callTarget = evaluateTarget(env);
    if (callTarget !== target) fail("execution call target escaped instance target");
    const args = definition.claim.execution.call.args.map((arg) => values.evaluate(arg, env));
    return callAbi.encodeFunctionData(callFn, args);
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
      targetSource: definition.claim.targetSource,
      identity: {
        requirements({ target, source }) {
          return identityFlow.start({ target: getAddress(target).toLowerCase(), source }).requirements;
        },
        buildRequests({ target, source }) {
          return identityFlow.start({ target: getAddress(target).toLowerCase(), source }).requests;
        },
        decode({ target, source, results }): readonly ClaimIdentitySide[] {
          const normalizedTarget = getAddress(target).toLowerCase();
          const completed = identityFlow.complete({ target: normalizedTarget, source }, results, []).decode();
          const rawList = Array.isArray(completed)
            ? completed
            : completed && typeof completed === "object" && Array.isArray((completed as any).sides)
              ? (completed as any).sides
              : [completed];
          if (rawList.length === 0 || rawList.length > 64) {
            fail("identity flow produced empty or oversized claim side list");
          }
          const seenSides = new Set<string>();
          const out: ClaimIdentitySide[] = [];
          for (const rawSide of rawList) {
            const evalEnv = { target: normalizedTarget, source, side: rawSide };
            const rawToken = values.evaluate(definition.claim.output.tokenOut, evalEnv);
            const rawSideKey = values.evaluate(definition.claim.output.sideKey, evalEnv);
            const rawMetadata =
              definition.claim.output.metadata === undefined
                ? undefined
                : values.evaluate(definition.claim.output.metadata, evalEnv);
            if (typeof rawToken !== "string") fail("claim output tokenOut must evaluate to address");
            const tokenChecksum = getAddress(rawToken);
            if (tokenChecksum === ZeroAddress) fail("claim output tokenOut cannot be zero address");
            if (typeof rawSideKey !== "string" || rawSideKey.trim().length === 0) {
              fail("claim output sideKey must be a non-empty string");
            }
            if (seenSides.has(rawSideKey)) fail(`duplicate claim sideKey ${rawSideKey}`);
            seenSides.add(rawSideKey);
            out.push(
              Object.freeze({
                sideKey: rawSideKey,
                tokenOut: tokenChecksum.toLowerCase(),
                ...(rawMetadata === undefined ? {} : { metadata: rawMetadata as CanonicalValue }),
              }),
            );
          }
          return Object.freeze(out);
        },
      },
      pricing: {
        refreshPolicy: definition.claim.pricing.refreshPolicy,
        buildRequests({ target, tokenOut, sideKey, metadata, source }) {
          return pricingFlow.start({
            target: getAddress(target).toLowerCase(),
            tokenOut: getAddress(tokenOut).toLowerCase(),
            sideKey,
            metadata: metadata ?? {},
            source,
          }).requests;
        },
        decodeSurplus({ target, tokenOut, sideKey, metadata, source, results }): bigint {
          const out = pricingFlow.complete(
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
