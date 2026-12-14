import { getAddress, ZeroAddress } from "ethers";
import { lineageId, type FamilyId } from "./adapter-family-identifiers.js";
import type {
  DiscoverySemantics,
  FamilyCandidate,
  FamilyManifest,
} from "./adapter-family-plugin.js";
import { decodeSelectorAbiArguments } from "./selector-execution-keys.js";
import {
  freezeSelectorNative,
  normalizeSelectorNativeExecutionDefinition,
  selectorNativeFamilyId,
  type SelectorNativeExecutionDefinition,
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

export function normalizeSelectorNativeClaimDefinitionBasic(raw: unknown): SelectorNativeClaimDefinition {
  const normalized = normalizeSelectorNativeExecutionDefinition(raw);
  if (normalized.domain !== "claim" || !normalized.targetSource) {
    throw new Error("selector-family Claim requires domain='claim' and targetSource");
  }
  return normalized as SelectorNativeClaimDefinition;
}

/**
 * Pure discovery-only compiler for `domain: "claim"` selector-family/v2 JSON.
 * Keeps SQL nomination / browser-realm UDF bundles completely free of execution
 * and pricing code (paralleling `selector-native-discovery.ts`).
 */
export function compileSelectorNativeClaimDiscovery(raw: unknown): {
  readonly manifest: FamilyManifest<"claim">;
  readonly discovery: DiscoverySemantics<SelectorNativeClaimCandidate>;
} {
  const definition = normalizeSelectorNativeClaimDefinitionBasic(raw);
  const id: FamilyId = selectorNativeFamilyId(definition);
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
          throw new Error("selector-family Claim runtime: invalid claim candidate");
        }
        return `claim:${id}:${getAddress(candidate.target).toLowerCase()}`;
      },
    },
  };
}
